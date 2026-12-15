import fs from 'fs/promises';
import { getRegistry } from '../registry.js';
import * as store from '../store.js';
import { SHARED_PLATFORM } from '../platform.js';
import { getUnknownIntegrityCommitKeys } from '../store-integrity.js';
import { SpaceService } from '../space/service.js';
import type {
  CalibrationExecutionResult,
  CleanupExecutionResult,
  CleanupSelection,
  SpaceIssue,
  SpaceCalibrationPlan,
} from '../space/types.js';
import { formatSize } from '../../utils/disk.js';
import { debug } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import type {
  ConfirmedRepairExecutionResult,
  ConfirmedRepairPlan,
  IntegrityIssue,
  IntegrityRepairResult,
  PlannedSpaceRepair,
  RepairExecutionStage,
  RepairExecutionProgress,
  RepairPresentationEvent,
  SpaceRepairExecutionResult,
} from './types.js';
import { CalibrationExecutionError } from '../space/calibration-executor.js';
import { CleanupExecutionError } from '../space/cleanup-executor.js';
import { compareReferenceTargetScope } from './repair-planner.js';

const logResultSafely = createSafeResultLogger('check');
const integrityStopCause = Symbol('integrityStopCause');

function recordPresentation(
  presentation: RepairPresentationEvent[],
  level: RepairPresentationEvent['level'],
  message?: string
): void {
  presentation.push({ level, ...(message === undefined ? {} : { message }) });
}

type InterruptedCleanupProgress = {
  fixed: number;
  failed: number;
  interruptions: number;
};

type IntegrityRepairResultWithCause = IntegrityRepairResult & {
  [integrityStopCause]?: Error;
};

export class RepairExecutionError extends Error {
  constructor(
    message: string,
    readonly stage: RepairExecutionStage,
    readonly execution: ConfirmedRepairExecutionResult,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'RepairExecutionError';
  }
}

function commitKey(libName: string, commit: string): string {
  return JSON.stringify([libName, commit]);
}

function parseLibraryKey(libKey: string): { libName: string; commit: string } | null {
  const colonIndex = libKey.lastIndexOf(':');
  if (colonIndex === -1) return null;
  return { libName: libKey.slice(0, colonIndex), commit: libKey.slice(colonIndex + 1) };
}

function buildCorruptedSelections(
  corrupted: IntegrityIssue['corruptedStores'],
  includeShared: boolean
): CleanupSelection[] {
  const grouped = new Map<
    string,
    { id: { libName: string; commit: string }; platforms: Set<string> }
  >();
  for (const item of corrupted) {
    const key = commitKey(item.libName, item.commit);
    const group = grouped.get(key) ?? {
      id: { libName: item.libName, commit: item.commit },
      platforms: new Set<string>(),
    };
    if (!includeShared) group.platforms.add(item.platform);
    grouped.set(key, group);
  }
  return [...grouped.values()].map((group) => ({
    id: group.id,
    platforms: includeShared ? 'all' : [...group.platforms],
    ...(includeShared ? { includeShared: true } : {}),
  }));
}

async function executeCleanupPlan(
  spaceService: SpaceService,
  executor: ReturnType<SpaceService['createCleanupExecutor']>,
  selections: CleanupSelection[],
  options: { requireUnreferenced: boolean; allowUnknownContent: boolean; category: string },
  presentation: RepairPresentationEvent[]
): Promise<{ result: CleanupExecutionResult | null; retained: number }> {
  if (selections.length === 0) return { result: null, retained: 0 };
  logResultSafely(
    () =>
      debug(
        `[check] 清理计划调用: module=SpaceService.buildCleanupPlan, ` +
          `category=${options.category}, selections=${selections.length}, ` +
          `requireUnreferenced=${options.requireUnreferenced}, ` +
          `allowUnknownContent=${options.allowUnknownContent}`
      ),
    `integrity-cleanup-plan-call:${options.category}`
  );
  const plan = await spaceService.buildCleanupPlan({
    reason: 'repair',
    selections,
    requireUnreferenced: options.requireUnreferenced,
    allowUnknownContent: options.allowUnknownContent,
  });
  for (const warningMessage of plan.warnings) {
    recordPresentation(presentation, 'warn', `[space] ${warningMessage}`);
  }
  logResultSafely(
    () =>
      debug(
        `[check] 清理计划返回: category=${options.category}, plan=${plan.id}, ` +
          `groups=${plan.groups.length}, expected=${plan.expectedRelease.bytes}`
      ),
    `integrity-cleanup-plan-result:${options.category}:${plan.id}`
  );
  const retained = plan.protectedByReference ?? 0;
  if (plan.groups.length === 0) return { result: null, retained };
  const result = await executor.execute(plan);
  logResultSafely(
    () =>
      debug(
        `[check] 清理执行返回: category=${options.category}, plan=${plan.id}, ` +
          `status=${result.status}, succeeded=${result.succeeded.length}, ` +
          `failed=${result.failed.length}, released=${result.released.bytes}`
      ),
    `integrity-cleanup-result:${options.category}:${plan.id}`
  );
  return { result, retained };
}

function resolvedIssueCount(
  result: CleanupExecutionResult | null,
  issues: Array<{ libName: string; commit: string; platform?: string }>
): number {
  if (!result) return 0;
  return issues.filter((issue) =>
    result.succeeded.some(
      (group) =>
        group.id.libName === issue.libName &&
        group.id.commit === issue.commit &&
        (group.platform == null || issue.platform == null || group.platform === issue.platform)
    )
  ).length;
}

function interruptedCleanupProgress(
  err: unknown,
  issues: Array<{ libName: string; commit: string; platform?: string }>,
  category: string
): InterruptedCleanupProgress | null {
  if (!(err instanceof CleanupExecutionError)) return null;
  const execution = err.execution;
  const progress = {
    fixed: resolvedIssueCount(execution.result, issues),
    failed: execution.result.failed.length,
    interruptions: 1,
  };
  logResultSafely(
    () =>
      debug(
        `[check] 数据清理结构化中断: category=${category}, plan=${execution.result.planId}, ` +
          `stage=${execution.interruption.stage}, state=${execution.interruption.state}, ` +
          `succeeded=${execution.result.succeeded.length}, failed=${execution.result.failed.length}, ` +
          `released=${execution.result.released.bytes}, journalRetained=${execution.journalRetained}, ` +
          `message=${execution.interruption.message}`
      ),
    `integrity-cleanup-interruption:${category}:${execution.result.planId}`
  );
  return progress;
}

type PendingRegistryRepairCategory =
  | 'invalid-project'
  | 'dangling-link-registry'
  | 'stale-reference';

interface PendingRegistryRepair {
  category: PendingRegistryRepairCategory;
  target: string;
  successMessage: string;
  /** Registry 回滚不会还原的文件变化，用于保存失败后准确描述最终状态。 */
  retainedFileChanges: string[];
}

/** 执行已经在锁内复核过的数据修复目标。 */
export async function applyAllIssueFixes(
  issues: IntegrityIssue,
  preparedStoreRoot?: string,
  presentation: RepairPresentationEvent[] = []
): Promise<IntegrityRepairResult> {
  const registry = getRegistry();
  const storePath = preparedStoreRoot ?? (await store.getStorePath());
  const spaceService = new SpaceService(registry, storePath);
  const executor = spaceService.createCleanupExecutor();
  const currentStores = registry.listStores();
  const unknownIntegrityCommits = getUnknownIntegrityCommitKeys(currentStores);
  const protectedOrphans = issues.orphanLibraries.filter((item) =>
    unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  const protectedCorruptions = issues.corruptedStores.filter((item) =>
    unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  const repairableOrphans = issues.orphanLibraries.filter(
    (item) => !unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  const repairableCorruptions = issues.corruptedStores.filter(
    (item) => !unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  debug(
    `[check] 数据修复开始: store=${storePath}, invalidProjects=${issues.invalidProjects.length}, ` +
      `danglingLinks=${issues.danglingLinks.length}, orphanLibraries=${issues.orphanLibraries.length}, ` +
      `staleReferences=${issues.staleReferences.length}, corruptedStores=${issues.corruptedStores.length}, ` +
      `protectedUnknown=${protectedOrphans.length + protectedCorruptions.length}, ` +
      'preparation=coordinator-completed'
  );
  for (const item of [...protectedOrphans, ...protectedCorruptions]) {
    recordPresentation(
      presentation,
      'warn',
      `[check] Store 修复已停止: lib=${item.libName}, commit=${item.commit}, ` +
        `platform=${'platform' in item ? (item.platform ?? 'all') : 'all'}, ` +
        'reason=unknown-integrity-version, action=protect-entire-commit'
    );
  }

  let fixed = 0;
  let failed = 0;
  let protectedCount = protectedOrphans.length + protectedCorruptions.length;
  let cleanupInterruptions = 0;
  let pendingRegistryRepairs: PendingRegistryRepair[] = [];
  let integrityFailureCause: Error | undefined;

  type IntegrityRepairStop = NonNullable<IntegrityRepairResult['stop']>;

  const stoppedRegistryResult = (stop: IntegrityRepairStop): IntegrityRepairResult => {
    const result: IntegrityRepairResultWithCause = {
      fixed,
      failed,
      protected: protectedCount,
      registrySaved: false,
      stop,
    };
    if (integrityFailureCause) {
      Object.defineProperty(result, integrityStopCause, { value: integrityFailureCause });
    }
    return result;
  };

  const queueRegistryRepair = (repair: PendingRegistryRepair): void => {
    pendingRegistryRepairs.push(repair);
    // 批次成员已经成为后续 Registry.save 的业务输入，结果日志失败不能让外层误记失败或重复处理。
    logResultSafely(
      () =>
        debug(
          `[check] 数据 Registry 待保存批次增加: category=${repair.category}, ` +
            `target=${repair.target}, pending=${pendingRegistryRepairs.length}, ` +
            `retainedFileChanges=${repair.retainedFileChanges.join(',') || 'none'}`
        ),
      `integrity-registry-batch-queued:${repair.category}:${pendingRegistryRepairs.length}`
    );
  };

  const reportCommittedRegistryBatch = (
    stage: string,
    batch: PendingRegistryRepair[],
    categories: PendingRegistryRepairCategory[]
  ): void => {
    for (const repair of batch) {
      recordPresentation(presentation, 'success', repair.successMessage);
    }
    logResultSafely(
      () =>
        debug(
          `[check] 数据 Registry 保存返回: module=Registry.save, stage=${stage}, ` +
            `saved=true, committed=${batch.length}, categories=${categories.join(',')}, ` +
            `targets=${batch.map((repair) => repair.target).join(';')}, fixed=${fixed}, ` +
            `failed=${failed}`
        ),
      `integrity-registry-save:${stage}:${batch.length}`
    );
  };

  const savePendingRegistryChanges = async (stage: string): Promise<IntegrityRepairStop | null> => {
    if (pendingRegistryRepairs.length === 0) return null;
    const batch = pendingRegistryRepairs;
    const categories = [...new Set(batch.map((repair) => repair.category))];
    logResultSafely(
      () =>
        debug(
          `[check] 数据 Registry 保存调用: module=Registry.save, stage=${stage}, ` +
            `categories=${categories.join(',')}, pending=${batch.length}, ` +
            `targets=${batch.map((repair) => repair.target).join(';')}, fixed=${fixed}, ` +
            `failed=${failed}, protected=${protectedCount}`
        ),
      `integrity-registry-save-call:${stage}`
    );
    let saveFailure: { error: unknown } | null = null;
    try {
      await registry.save();
    } catch (err) {
      saveFailure = { error: err };
    }
    if (saveFailure === null) {
      pendingRegistryRepairs = [];
      fixed += batch.length;
      reportCommittedRegistryBatch(stage, batch, categories);
      return null;
    }

    const saveMessage =
      saveFailure.error instanceof Error ? saveFailure.error.message : String(saveFailure.error);
    const saveCause =
      saveFailure.error instanceof Error ? saveFailure.error : new Error(String(saveFailure.error));
    integrityFailureCause = saveCause;
    failed += batch.length;
    // 保存异常和批次失败数已经确定；后续重新读取是恢复动作，任何结果日志都不能阻断它。
    logResultSafely(
      () =>
        debug(
          `[check] 数据修复 Registry 保存失败: stage=${stage}, saved=false, ` +
            `categories=${categories.join(',')}, pending=${batch.length}, ` +
            `targets=${batch.map((repair) => repair.target).join(';')}, fixed=${fixed}, ` +
            `failed=${failed}, protected=${protectedCount}, message=${saveMessage}, ` +
            'output=reload-registry-and-stop'
        ),
      `integrity-registry-save-failure:${stage}`
    );
    logResultSafely(
      () =>
        debug(
          `[check] 数据 Registry 保存失败后重新读取调用: module=Registry.reload, ` +
            `stage=${stage}, rollbackTargets=${batch.map((repair) => repair.target).join(';')}`
        ),
      `integrity-registry-reload-call:${stage}`
    );
    let reloadFailure: { error: unknown } | null = null;
    try {
      await registry.reload();
    } catch (reloadError) {
      reloadFailure = { error: reloadError };
    }
    if (reloadFailure === null) {
      pendingRegistryRepairs = [];
      const retainedFileChanges = batch.flatMap((repair) => repair.retainedFileChanges);
      const stop: IntegrityRepairStop = {
        phase: 'registry-save',
        operationStage: stage,
        message: `数据修复 Registry 保存失败: ${saveMessage}`,
        registryState: 'reloaded',
      };
      logResultSafely(
        () =>
          debug(
            `[check] 数据 Registry 保存失败后重新读取返回: module=Registry.reload, ` +
              `stage=${stage}, loaded=true, registryTargetsReverted=${batch
                .map((repair) => repair.target)
                .join(';')}, retainedFileChanges=${retainedFileChanges.join(';') || 'none'}, ` +
              `fixed=${fixed}, failed=${failed}, output=stop-after-registry-save-failure`
          ),
        `integrity-registry-reload-result:${stage}`
      );
      return stop;
    }
    const stop: IntegrityRepairStop = {
      phase: 'registry-reload',
      operationStage: stage,
      message: `数据修复 Registry 保存失败，重新读取也失败: ${(reloadFailure.error as Error).message}`,
      registryState: 'uncertain',
    };
    const reloadCause =
      reloadFailure.error instanceof Error
        ? reloadFailure.error
        : new Error(String(reloadFailure.error));
    const reloadCauseWithSaveCause = new Error(reloadCause.message, { cause: saveCause });
    integrityFailureCause = new Error(stop.message, { cause: reloadCauseWithSaveCause });
    recordPresentation(
      presentation,
      'error',
      `数据 Registry 保存失败后重新读取失败: ${(reloadFailure.error as Error).message}`
    );
    logResultSafely(
      () =>
        debug(
          `[check] 数据 Registry 保存失败后重新读取失败: module=Registry.reload, ` +
            `stage=${stage}, registryTargetsUncertain=${batch
              .map((repair) => repair.target)
              .join(';')}, retainedFileChanges=${
              batch.flatMap((repair) => repair.retainedFileChanges).join(';') || 'none'
            }, saveMessage=${saveMessage}, ` +
            `reloadMessage=${(reloadFailure.error as Error).message}, output=stop-with-uncertain-registry`
        ),
      `integrity-registry-reload-failure:${stage}`
    );
    return stop;
  };

  const stopAfterCleanupInterruption = async (
    err: CleanupExecutionError,
    category: string,
    interrupted: InterruptedCleanupProgress
  ): Promise<IntegrityRepairResult> => {
    fixed += interrupted.fixed;
    failed += interrupted.failed;
    cleanupInterruptions += interrupted.interruptions;
    let registryState = err.execution.registryState;
    let stop: IntegrityRepairStop = {
      phase: registryState === 'uncertain' ? 'cleanup-reload' : 'cleanup-execution',
      operationStage: `${category}:${err.execution.interruption.stage}`,
      message:
        registryState === 'uncertain'
          ? `数据清理中断后 Registry 状态无法确认: ${err.execution.interruption.message}`
          : `数据清理中断: ${err.execution.interruption.message}`,
      registryState,
    };
    let reloadFailure: { error: unknown } | null = null;
    if (registryState === 'unchanged') {
      logResultSafely(
        () =>
          debug(
            `[check] 数据清理中断后 Registry 重新读取调用: module=Registry.reload, ` +
              `category=${category}, stage=${err.execution.interruption.stage}, ` +
              `state=${err.execution.interruption.state}, reason=discard-pending-repairs`
          ),
        `cleanup-interruption-reload-call:${category}`
      );
      try {
        await registry.reload();
        registryState = 'reloaded';
        stop = { ...stop, registryState };
      } catch (reloadError) {
        reloadFailure = { error: reloadError };
        registryState = 'uncertain';
      }
    }
    if (registryState === 'reloaded' || registryState === 'committed') {
      pendingRegistryRepairs = [];
    } else if (reloadFailure !== null) {
      stop = {
        phase: 'cleanup-reload',
        operationStage: `${category}:${err.execution.interruption.stage}`,
        message: `数据清理中断后 Registry 重新读取失败: ${(reloadFailure.error as Error).message}`,
        registryState: 'uncertain',
      };
    }
    const result: IntegrityRepairResultWithCause = {
      fixed,
      failed,
      protected: protectedCount,
      cleanupInterruptions,
      stop,
    };
    const stopCause =
      reloadFailure === null
        ? err
        : new Error(stop.message, {
            cause: new Error(
              reloadFailure.error instanceof Error
                ? reloadFailure.error.message
                : String(reloadFailure.error),
              { cause: err }
            ),
          });
    Object.defineProperty(result, integrityStopCause, { value: stopCause });
    if (reloadFailure === null && registryState === 'reloaded') {
      logResultSafely(
        () =>
          debug(
            `[check] 数据清理中断后 Registry 重新读取返回: module=Registry.reload, ` +
              `category=${category}, loaded=true, skipped=remaining-integrity-actions,final-registry-save`
        ),
        `cleanup-interruption-reload-result:${category}`
      );
    } else if (reloadFailure !== null) {
      recordPresentation(
        presentation,
        'error',
        `数据清理中断后 Registry 重新读取失败: ${(reloadFailure.error as Error).message}`
      );
      logResultSafely(
        () =>
          debug(
            `[check] 数据清理中断后 Registry 重新读取失败: module=Registry.reload, ` +
              `category=${category}, message=${(reloadFailure.error as Error).message}, ` +
              `registryState=uncertain, skipped=remaining-integrity-actions,final-registry-save`
          ),
        `cleanup-interruption-reload-failure:${category}`
      );
    } else {
      logResultSafely(
        () =>
          debug(
            `[check] 数据清理中断采用执行器 Registry 状态: category=${category}, ` +
              `stage=${err.execution.interruption.stage}, registryState=${registryState}, ` +
              'reload=skipped, skipped=remaining-integrity-actions,final-registry-save'
          ),
        `cleanup-interruption-registry-state:${category}:${registryState}`
      );
    }
    return result;
  };

  for (const project of issues.invalidProjects) {
    try {
      const protectedReferences = currentStores.filter(
        (entry) =>
          unknownIntegrityCommits.has(commitKey(entry.libName, entry.commit)) &&
          entry.usedBy.includes(project.hash)
      );
      registry.removeProject(project.hash, { preserveStoreCommits: unknownIntegrityCommits });
      queueRegistryRepair({
        category: 'invalid-project',
        target: `project=${project.hash}`,
        successMessage: `清理项目: ${project.path}`,
        retainedFileChanges: [],
      });
      if (protectedReferences.length > 0) {
        recordPresentation(
          presentation,
          'warn',
          `[check] 无效项目登记清理保留未知版本引用: project=${project.hash}, ` +
            `path=${project.path}, entries=${protectedReferences
              .map(
                (entry) =>
                  `${entry.libName}/${entry.commit}/${entry.platform}:v${entry.integrityVersion}`
              )
              .join(',')}, action=keep-store-registry`
        );
      }
      logResultSafely(
        () =>
          debug(
            `[check] 数据修复写入: category=invalid-project, project=${project.hash}, ` +
              'result=pending-registry-save'
          ),
        `invalid-project-pending-save:${project.hash}`
      );
    } catch (err) {
      failed++;
      recordPresentation(
        presentation,
        'error',
        `[err] 清理项目失败: ${project.path} - ${(err as Error).message}`
      );
      logResultSafely(
        () =>
          debug(
            `[check] 数据修复异常: category=invalid-project, project=${project.hash}, ` +
              `message=${(err as Error).message}`
          ),
        `invalid-project-failure-detail:${project.hash}`
      );
    }
  }

  for (const link of issues.danglingLinks) {
    try {
      await fs.unlink(link.path);
      const project = registry.getProject(link.projectHash);
      let registryChanged = false;
      if (project) {
        const dependencies = project.dependencies.filter(
          (dependency) =>
            !(
              dependency.libName === link.dep.libName &&
              dependency.commit === link.dep.commit &&
              dependency.platform === link.dep.platform &&
              dependency.linkedPath === link.dep.linkedPath &&
              (dependency.scope ?? '') === (link.dep.scope ?? '')
            )
        );
        if (dependencies.length !== project.dependencies.length) {
          registry.updateProject(link.projectHash, { dependencies });
          registryChanged = true;
        }
      }
      const target =
        `project=${link.projectHash},lib=${link.dep.libName},commit=${link.dep.commit},` +
        `platform=${link.dep.platform ?? 'all'},path=${link.path}`;
      if (registryChanged) {
        queueRegistryRepair({
          category: 'dangling-link-registry',
          target,
          successMessage: `[ok] 移除链接: ${link.path}`,
          retainedFileChanges: [`unlink=${link.path}`],
        });
        logResultSafely(
          () =>
            debug(
              `[check] 数据修复写入: category=dangling-link, ${target}, ` +
                'fileResult=deleted, registryResult=pending-save'
            ),
          `dangling-link-pending-save:${link.path}`
        );
      } else {
        fixed++;
        recordPresentation(presentation, 'success', `[ok] 移除链接: ${link.path}`);
        logResultSafely(
          () =>
            debug(
              `[check] 数据修复写入: category=dangling-link, ${target}, ` +
                `fileResult=deleted, registryResult=no-change, result=fixed, fixed=${fixed}`
            ),
          `dangling-link-result:${link.path}`
        );
      }
    } catch (err) {
      failed++;
      recordPresentation(
        presentation,
        'error',
        `[err] 移除链接失败: ${link.path} - ${(err as Error).message}`
      );
      logResultSafely(
        () =>
          debug(
            `[check] 数据修复异常: category=dangling-link, project=${link.projectHash}, ` +
              `message=${(err as Error).message}`
          ),
        `dangling-link-failure-detail:${link.path}`
      );
    }
  }

  const orphanSelections = [
    ...new Map(
      repairableOrphans.map((library) => [
        commitKey(library.libName, library.commit),
        { id: { libName: library.libName, commit: library.commit }, platforms: 'all' as const },
      ])
    ).values(),
  ];
  const beforeOrphanStop =
    orphanSelections.length > 0 ? await savePendingRegistryChanges('before-orphan-cleanup') : null;
  if (beforeOrphanStop) {
    return stoppedRegistryResult(beforeOrphanStop);
  }
  try {
    const { result, retained } = await executeCleanupPlan(
      spaceService,
      executor,
      orphanSelections,
      {
        requireUnreferenced: true,
        allowUnknownContent: true,
        category: 'orphan-library',
      },
      presentation
    );
    fixed += resolvedIssueCount(result, repairableOrphans);
    protectedCount += retained;
    failed += result?.failed.length ?? (orphanSelections.length > retained ? 1 : 0);
    for (const group of result?.succeeded ?? []) {
      recordPresentation(
        presentation,
        'success',
        `[ok] 删除孤立库: ${group.id.libName}/${group.id.commit.slice(0, 7)}`
      );
    }
    for (const failure of result?.failed ?? []) {
      recordPresentation(
        presentation,
        'error',
        `[err] 删除孤立库失败: ${failure.id.libName}/${failure.id.commit.slice(0, 7)} - ${failure.message}`
      );
    }
  } catch (err) {
    const interrupted = interruptedCleanupProgress(err, repairableOrphans, 'orphan-library');
    if (interrupted) {
      return stopAfterCleanupInterruption(
        err as CleanupExecutionError,
        'orphan-library',
        interrupted
      );
    } else {
      failed++;
      recordPresentation(
        presentation,
        'error',
        `[err] 删除孤立库失败: ${(err as Error).message}`
      );
      logResultSafely(
        () =>
          debug(
            `[check] 数据修复异常: category=orphan-library, message=${(err as Error).message}`
          ),
        'orphan-library-failure-detail'
      );
    }
  }

  for (const reference of issues.staleReferences) {
    try {
      const parsed = parseLibraryKey(reference.libKey);
      if (!parsed) {
        failed++;
        recordPresentation(presentation, 'error', `[err] 无效的 libKey: ${reference.libKey}`);
        continue;
      }
      if (unknownIntegrityCommits.has(commitKey(parsed.libName, parsed.commit))) {
        protectedCount++;
        recordPresentation(
          presentation,
          'warn',
          `[check] 失效引用修复已停止: lib=${parsed.libName}, commit=${parsed.commit}, ` +
            `project=${reference.projectHash}, path=${reference.projectPath}, ` +
            'reason=unknown-integrity-version, action=keep-store-registry'
        );
        continue;
      }
      const storeKeys = registry.getLibraryStoreKeys(parsed.libName, parsed.commit);
      const referencedStoreKeys = storeKeys.filter((storeKey) =>
        registry.getStore(storeKey)?.usedBy.includes(reference.projectHash)
      );
      const library = registry.getLibrary(reference.libKey);
      if (storeKeys.length === 0 && library?.referencedBy.includes(reference.projectHash)) {
        registry.updateLibrary(reference.libKey, {
          referencedBy: library.referencedBy.filter(
            (projectHash) => projectHash !== reference.projectHash
          ),
        });
        queueRegistryRepair({
          category: 'stale-reference',
          target:
            `lib=${parsed.libName},commit=${parsed.commit},project=${reference.projectHash},` +
            'source=library-availability',
          successMessage: `[ok] 移除引用: ${reference.libKey} <- ${reference.projectPath}`,
          retainedFileChanges: [],
        });
        logResultSafely(
          () =>
            debug(
              `[check] 数据修复写入: category=stale-reference, lib=${parsed.libName}, ` +
                `commit=${parsed.commit}, project=${reference.projectHash}, ` +
                'source=library-availability, result=pending-registry-save'
            ),
          `stale-reference-pending-save:${reference.libKey}:${reference.projectHash}`
        );
        continue;
      }
      if (referencedStoreKeys.length === 0) {
        failed++;
        recordPresentation(
          presentation,
          'warn',
          `[check] 失效引用没有匹配的 Store 登记目标，本次未完成: ` +
            `lib=${parsed.libName}, commit=${parsed.commit}, project=${reference.projectHash}`
        );
        logResultSafely(
          () =>
            debug(
              `[check] 数据修复未执行: category=stale-reference, lib=${parsed.libName}, ` +
                `commit=${parsed.commit}, project=${reference.projectHash}, ` +
                `availableStoreKeys=${storeKeys.length}, referencedStoreKeys=0, ` +
                `result=no-target, fixed=${fixed}, failed=${failed}`
            ),
          `stale-reference-no-target-detail:${reference.libKey}:${reference.projectHash}`
        );
        continue;
      }
      for (const storeKey of referencedStoreKeys) {
        registry.removeStoreReference(storeKey, reference.projectHash);
      }
      queueRegistryRepair({
        category: 'stale-reference',
        target:
          `lib=${parsed.libName},commit=${parsed.commit},project=${reference.projectHash},` +
          `storeKeys=${referencedStoreKeys.join(',')}`,
        successMessage: `[ok] 移除引用: ${reference.libKey} <- ${reference.projectPath}`,
        retainedFileChanges: [],
      });
      logResultSafely(
        () =>
          debug(
            `[check] 数据修复写入: category=stale-reference, lib=${parsed.libName}, ` +
              `commit=${parsed.commit}, project=${reference.projectHash}, ` +
              `storeKeys=${referencedStoreKeys.length}, ` +
              'result=pending-registry-save'
          ),
        `stale-reference-pending-save:${reference.libKey}:${reference.projectHash}`
      );
    } catch (err) {
      failed++;
      recordPresentation(
        presentation,
        'error',
        `[err] 移除引用失败: ${reference.libKey} - ${(err as Error).message}`
      );
      logResultSafely(
        () =>
          debug(
            `[check] 数据修复异常: category=stale-reference, libKey=${reference.libKey}, ` +
              `message=${(err as Error).message}`
          ),
        `stale-reference-failure-detail:${reference.libKey}:${reference.projectHash}`
      );
    }
  }

  const orphanKeys = new Set(repairableOrphans.map((item) => commitKey(item.libName, item.commit)));
  const sharedCorruptions = repairableCorruptions.filter(
    (item) =>
      (item.kind === 'shared_platform_conflict' || item.platform === SHARED_PLATFORM) &&
      !orphanKeys.has(commitKey(item.libName, item.commit))
  );
  const sharedCorruptionKeys = new Set(
    sharedCorruptions.map((item) => commitKey(item.libName, item.commit))
  );
  const platformCorruptions = repairableCorruptions.filter(
    (item) =>
      !orphanKeys.has(commitKey(item.libName, item.commit)) &&
      !sharedCorruptionKeys.has(commitKey(item.libName, item.commit))
  );
  for (const cleanup of [
    {
      items: repairableCorruptions.filter((item) =>
        sharedCorruptionKeys.has(commitKey(item.libName, item.commit))
      ),
      selections: buildCorruptedSelections(sharedCorruptions, true),
      category: 'shared-corruption',
    },
    {
      items: platformCorruptions,
      selections: buildCorruptedSelections(platformCorruptions, false),
      category: 'corrupted-platform',
    },
  ]) {
    const beforeCleanupStop =
      cleanup.selections.length > 0
        ? await savePendingRegistryChanges(`before-${cleanup.category}`)
        : null;
    if (beforeCleanupStop) {
      return stoppedRegistryResult(beforeCleanupStop);
    }
    try {
      const { result, retained } = await executeCleanupPlan(
        spaceService,
        executor,
        cleanup.selections,
        {
          requireUnreferenced: true,
          allowUnknownContent: false,
          category: cleanup.category,
        },
        presentation
      );
      fixed += resolvedIssueCount(result, cleanup.items);
      protectedCount += retained;
      failed += result?.failed.length ?? (cleanup.selections.length > retained ? 1 : 0);
      for (const group of result?.succeeded ?? []) {
        const suffix = group.platform ? `/${group.platform}` : ' (移除整个 commit 缓存)';
        recordPresentation(
          presentation,
          'success',
          `清理损坏 Store: ${group.id.libName}/${group.id.commit.slice(0, 7)}${suffix}`
        );
      }
      for (const failure of result?.failed ?? []) {
        recordPresentation(
          presentation,
          'error',
          `清理损坏 Store 失败: ${failure.id.libName}/${failure.id.commit.slice(0, 7)}/${failure.platform ?? 'all'} - ${failure.message}`
        );
      }
    } catch (err) {
      const interrupted = interruptedCleanupProgress(err, cleanup.items, cleanup.category);
      if (interrupted) {
        return stopAfterCleanupInterruption(
          err as CleanupExecutionError,
          cleanup.category,
          interrupted
        );
      }
      failed++;
      recordPresentation(
        presentation,
        'error',
        `清理损坏 Store 失败: category=${cleanup.category} - ${(err as Error).message}`
      );
      logResultSafely(
        () =>
          debug(
            `[check] 数据修复异常: category=${cleanup.category}, message=${(err as Error).message}`
          ),
        `corrupted-cleanup-failure-detail:${cleanup.category}`
      );
    }
  }

  const finalSaveStop = await savePendingRegistryChanges('final-integrity-save');
  if (finalSaveStop) {
    return stoppedRegistryResult(finalSaveStop);
  }
  const result: IntegrityRepairResult = {
    fixed,
    failed,
    protected: protectedCount,
    ...(cleanupInterruptions > 0 ? { cleanupInterruptions } : {}),
  };
  recordPresentation(presentation, 'blank');
  recordPresentation(presentation, 'separator');
  if (failed > 0 || cleanupInterruptions > 0) {
    recordPresentation(
      presentation,
      'warn',
      `修复部分完成: 解决 ${fixed} 个问题，失败 ${failed} 项操作，` +
        `保留 ${cleanupInterruptions} 份中断清理日志`
    );
  } else {
    recordPresentation(presentation, 'success', `修复完成: ${fixed} 个问题已解决`);
  }
  if (protectedCount > 0) {
    recordPresentation(
      presentation,
      'warn',
      `因项目引用或未知完整性版本保留 ${protectedCount} 项登记或缓存`
    );
  }
  logResultSafely(
    () =>
      debug(
        `[check] 数据修复完成: fixed=${fixed}, failed=${failed}, protected=${protectedCount}, ` +
          `cleanupInterruptions=${cleanupInterruptions}`
      ),
    'integrity-summary-result'
  );
  return result;
}

function reportRemainingReferenceMismatches(
  issues: SpaceIssue[],
  presentation: RepairPresentationEvent[]
): void {
  if (issues.length === 0) return;
  recordPresentation(
    presentation,
    'warn',
    `仍有 ${issues.length} 项真实链接未能补充登记，请查看详细日志`
  );
  for (const [index, issue] of issues.entries()) {
    logResultSafely(
      () =>
        debug(
          `[check] 引用登记校准未完成: stage=final-space-audit, lib=${issue.id.libName}, ` +
            `commit=${issue.id.commit}, platform=${issue.platform ?? 'all'}, ` +
            `project=${issue.projectHash ?? 'unknown'}, path=${issue.evidencePath ?? 'unknown'}, ` +
            `message=${issue.message}`
        ),
      `final-space-reference-detail:${index}`
    );
  }
}

function emptyIntegrityResult(): IntegrityRepairResult {
  return { fixed: 0, failed: 0, protected: 0 };
}

function emptyReferenceResult(requested: number): SpaceRepairExecutionResult['references'] {
  return {
    requested,
    retained: 0,
    repaired: 0,
    projectsUpdated: 0,
    dependenciesAdded: 0,
    storeReferencesAdded: 0,
    registrySaved: true,
  };
}

function stoppedExecution(
  space: SpaceRepairExecutionResult,
  stage: 'space-execution' | 'reference-execution' | 'final-space-audit'
): ConfirmedRepairExecutionResult {
  return {
    space: { ...space, status: 'partial', stopStage: stage, stopReason: space.stopReason },
    integrity: emptyIntegrityResult(),
    integrityExecuted: false,
    finalSpaceAuditCompleted: false,
    status: 'partial',
  };
}

/** 展示回调只负责通知外部界面，异常不得改变已经形成的业务结果。 */
function notifyStageSafely(
  progress: RepairExecutionProgress,
  stage: RepairExecutionStage,
  context: string
): void {
  logResultSafely(
    () => debug(`[check] 修复阶段通知调用: stage=${stage}, context=${context}`),
    `${context}:call`
  );
  try {
    progress.onStage?.(stage);
    logResultSafely(
      () =>
        debug(`[check] 修复阶段通知返回: stage=${stage}, context=${context}, result=ignored`),
      `${context}:return`
    );
  } catch (err) {
    logResultSafely(
      () =>
        debug(
          `[check] 修复阶段通知异常: stage=${stage}, context=${context}, ` +
            `message=${(err as Error).message}, output=business-result-preserved`
        ),
      `${context}:error`
    );
  }
}

function notifyCalibrationProgressSafely(
  callback: RepairExecutionProgress['onCalibrationProgress']
): NonNullable<RepairExecutionProgress['onCalibrationProgress']> {
  return (stage, snapshotProgress) => {
    try {
      callback?.(stage, snapshotProgress);
    } catch (err) {
      logResultSafely(
        () =>
          debug(
            `[check] 校准进度通知异常: stage=${stage}, phase=${snapshotProgress.phase}, ` +
              `completedCommits=${snapshotProgress.completedCommits}, ` +
              `totalCommits=${snapshotProgress.totalCommits}, ` +
              `message=${(err as Error).message}, output=business-result-preserved`
          ),
        `calibration-progress:${stage}:error`
      );
    }
  };
}

async function applySpaceCalibration(
  planned: PlannedSpaceRepair,
  storeRoot: string,
  progress: RepairExecutionProgress,
  presentation: RepairPresentationEvent[]
): Promise<SpaceRepairExecutionResult> {
  const registry = getRegistry();
  const service = new SpaceService(registry, storeRoot);
  debug(
    `[check] 空间修复执行开始: plan=${planned.plan.id}, snapshot=${planned.snapshot.id}, ` +
      `actions=${planned.plan.actions.length}, referenceTargets=${planned.referenceTargets.length}, ` +
      `deleteUnregistered=${planned.deleteUnregistered}, store=${storeRoot}, ` +
      'preparation=coordinator-completed'
  );

  notifyStageSafely(progress, 'space-execution', `space-plan:${planned.plan.id}`);
  debug(
    `[check] 空间执行调用: module=CalibrationExecutor.execute, plan=${planned.plan.id}, ` +
      `store=${storeRoot}, metadataActions=${planned.plan.actions.length}, ` +
      `deleteUnregistered=${planned.deleteUnregistered}`
  );
  let calibrationResult: CalibrationExecutionResult;
  try {
    calibrationResult = await service
      .createCalibrationExecutor()
      .execute(structuredClone(planned.plan) as SpaceCalibrationPlan, {
        deleteUnregistered: planned.deleteUnregistered,
        onProgress: notifyCalibrationProgressSafely(progress.onCalibrationProgress),
      });
  } catch (err) {
    const interrupted = err instanceof CalibrationExecutionError ? err.execution : undefined;
    const lastSnapshot =
      interrupted?.lastSnapshot ??
      (structuredClone(planned.snapshot) as unknown as SpaceRepairExecutionResult['finalSnapshot']);
    const partialResult: SpaceRepairExecutionResult = {
      calibration: interrupted ?? {
        planId: planned.plan.id,
        metadataActionCount: 0,
        lastSnapshot,
        journalRetained: false,
      },
      references: emptyReferenceResult(planned.referenceTargets.length),
      finalSnapshot: lastSnapshot,
      finalPlan: service.buildCalibrationPlan(lastSnapshot),
      status: 'partial',
      stopStage: 'space-execution',
      stopReason: (err as Error).message,
    };
    const executionError = new RepairExecutionError(
      (err as Error).message,
      'space-execution',
      stoppedExecution(partialResult, 'space-execution'),
      { cause: err }
    );
    logResultSafely(
      () =>
        debug(
          `[check] 空间执行停止后续阶段: plan=${planned.plan.id}, ` +
            `metadataActions=${interrupted?.metadataActionCount ?? 0}, ` +
            `cleanupStatus=${interrupted?.cleanup?.status ?? 'unknown'}, ` +
            `cleanupSucceeded=${interrupted?.cleanup?.succeeded.length ?? 0}, ` +
            `cleanupFailed=${interrupted?.cleanup?.failed.length ?? 0}, ` +
            `cleanupInterruption=${interrupted?.cleanupInterruption?.stage ?? 'unknown'}, ` +
            `cleanupRegistryState=${interrupted?.cleanupRegistryState ?? 'unknown'}, ` +
            `journalRetained=${interrupted?.journalRetained ?? false}, ` +
            `reason=${(err as Error).message}, skipped=reference-execution,integrity-execution,final-space-audit`
        ),
      `space-execution-interrupted:${planned.plan.id}`
    );
    throw executionError;
  }
  const cleanupFailed =
    calibrationResult.cleanup != null && calibrationResult.cleanup.status !== 'completed';
  logResultSafely(
    () =>
      debug(
        `[check] 空间执行返回: plan=${planned.plan.id}, finalSnapshot=${calibrationResult.finalSnapshot.id}, ` +
          `metadataActions=${calibrationResult.metadataActionCount}, ` +
          `cleanupStatus=${calibrationResult.cleanup?.status ?? 'skipped'}, ` +
          `cleanupSucceeded=${calibrationResult.cleanup?.succeeded.length ?? 0}, ` +
          `cleanupFailed=${calibrationResult.cleanup?.failed.length ?? 0}`
      ),
    `space-execution-return:${planned.plan.id}`
  );
  if (cleanupFailed) {
    const partialResult: SpaceRepairExecutionResult = {
      calibration: calibrationResult,
      references: emptyReferenceResult(planned.referenceTargets.length),
      finalSnapshot: calibrationResult.finalSnapshot,
      finalPlan: service.buildCalibrationPlan(calibrationResult.finalSnapshot),
      status: 'partial',
      stopStage: 'space-execution',
      stopReason: `未登记平台清理状态为 ${calibrationResult.cleanup!.status}`,
    };
    const executionError = new RepairExecutionError(
      partialResult.stopReason!,
      'space-execution',
      stoppedExecution(partialResult, 'space-execution')
    );
    recordPresentation(
      presentation,
      'warn',
      `空间校准部分完成: 更新 ${calibrationResult.metadataActionCount} 项登记数据，` +
        `未登记平台删除成功 ${calibrationResult.cleanup!.succeeded.length} 项、` +
        `失败 ${calibrationResult.cleanup!.failed.length} 项`
    );
    for (const failure of calibrationResult.cleanup!.failed) {
      recordPresentation(
        presentation,
        'error',
        `未登记平台删除失败: ${failure.id.libName}/${failure.id.commit.slice(0, 7)}/${failure.platform ?? 'all'} - ${failure.message}`
      );
    }
    logResultSafely(
      () =>
        debug(
          `[check] 空间清理未完成，停止后续阶段: plan=${planned.plan.id}, ` +
            `cleanupStatus=${calibrationResult.cleanup!.status}, ` +
            `succeeded=${calibrationResult.cleanup!.succeeded.length}, ` +
            `failed=${calibrationResult.cleanup!.failed.length}, ` +
            'skipped=reference-execution,integrity-execution,final-space-audit'
        ),
      `space-cleanup-stop:${planned.plan.id}`
    );
    throw executionError;
  } else {
    recordPresentation(
      presentation,
      'success',
      `空间校准完成: 更新 ${calibrationResult.metadataActionCount} 项登记数据`
    );
  }
  if (calibrationResult.cleanup && !cleanupFailed) {
    recordPresentation(
      presentation,
      'info',
      `未登记平台清理: 删除 ${calibrationResult.cleanup!.succeeded.length} 项，` +
        `释放 ${formatSize(calibrationResult.cleanup!.released.bytes)}`
    );
  }

  const currentReferenceTargets = calibrationResult.finalSnapshot.issues
    .filter((issue) => issue.kind === 'reference-mismatch')
    .map((issue) => {
      if (!issue.platform || !issue.projectHash || !issue.evidencePath) {
        const message = '空间执行后引用差异缺少完整身份，请重新运行 td check';
        const partialResult: SpaceRepairExecutionResult = {
          calibration: calibrationResult,
          references: emptyReferenceResult(planned.referenceTargets.length),
          finalSnapshot: calibrationResult.finalSnapshot,
          finalPlan: service.buildCalibrationPlan(calibrationResult.finalSnapshot),
          status: 'partial',
          stopStage: 'reference-execution',
          stopReason: message,
        };
        const executionError = new RepairExecutionError(
          message,
          'reference-execution',
          stoppedExecution(partialResult, 'reference-execution')
        );
        logResultSafely(
          () =>
            debug(
              `[check] 空间执行后引用身份不完整: lib=${issue.id.libName}, ` +
                `commit=${issue.id.commit}, platform=${issue.platform ?? 'missing'}, ` +
                `project=${issue.projectHash ?? 'missing'}, path=${issue.evidencePath ?? 'missing'}, ` +
                'skipped=reference-repair,integrity-execution,final-space-audit'
            ),
          `reference-identity-incomplete:${planned.plan.id}`
        );
        throw executionError;
      }
      return {
        id: issue.id,
        platform: issue.platform,
        projectHash: issue.projectHash,
        evidencePath: issue.evidencePath,
      };
    });
  const referenceComparison = compareReferenceTargetScope(
    planned.referenceTargets,
    currentReferenceTargets
  );
  const retainedReferenceTargets = referenceComparison.retained;
  if (referenceComparison.addedOrChanged.length > 0) {
    const message = '空间执行后引用目标出现新增或身份变化，请重新运行 td check';
    const partialResult: SpaceRepairExecutionResult = {
      calibration: calibrationResult,
      references: emptyReferenceResult(planned.referenceTargets.length),
      finalSnapshot: calibrationResult.finalSnapshot,
      finalPlan: service.buildCalibrationPlan(calibrationResult.finalSnapshot),
      status: 'partial',
      stopStage: 'reference-execution',
      stopReason: message,
    };
    const executionError = new RepairExecutionError(
      message,
      'reference-execution',
      stoppedExecution(partialResult, 'reference-execution')
    );
    for (const [index, target] of referenceComparison.addedOrChanged.entries()) {
      logResultSafely(
        () =>
          debug(
            `[check] 空间执行后引用范围变化: lib=${target.id.libName}, commit=${target.id.commit}, ` +
              `platform=${target.platform}, project=${target.projectHash}, path=${target.evidencePath}`
          ),
        `reference-scope-changed:${planned.plan.id}:${index}`
      );
    }
    logResultSafely(
      () =>
        debug(
          `[check] 引用复核停止后续阶段: planned=${planned.referenceTargets.length}, ` +
            `current=${currentReferenceTargets.length}, retained=${retainedReferenceTargets.length}, ` +
            `addedOrChanged=${referenceComparison.addedOrChanged.length}, ` +
            `disappeared=${referenceComparison.disappearedCount}, ` +
            'skipped=reference-repair,integrity-execution,final-space-audit'
        ),
      `reference-scope-stop:${planned.plan.id}`
    );
    throw executionError;
  }
  notifyStageSafely(progress, 'reference-execution', `reference-plan:${planned.plan.id}`);
  logResultSafely(
    () =>
      debug(
        `[check] 引用执行调用: module=SpaceService.repairProjectReferences, ` +
          `planned=${planned.referenceTargets.length}, retained=${retainedReferenceTargets.length}, ` +
          `disappeared=${referenceComparison.disappearedCount}`
      ),
    `reference-repair-call:${planned.plan.id}`
  );
  let referenceRepair;
  try {
    referenceRepair = await service.repairProjectReferences(
      structuredClone(retainedReferenceTargets)
    );
  } catch (err) {
    const message = (err as Error).message;
    const partialResult: SpaceRepairExecutionResult = {
      calibration: calibrationResult,
      references: {
        ...emptyReferenceResult(planned.referenceTargets.length),
        registrySaved: false,
      },
      finalSnapshot: calibrationResult.finalSnapshot,
      finalPlan: service.buildCalibrationPlan(calibrationResult.finalSnapshot),
      status: 'partial',
      stopStage: 'reference-execution',
      stopReason: message,
    };
    const executionError = new RepairExecutionError(
      message,
      'reference-execution',
      stoppedExecution(partialResult, 'reference-execution'),
      { cause: err }
    );
    logResultSafely(
      () =>
        debug(
          `[check] 引用修复调用失败: retained=${retainedReferenceTargets.length}, message=${message}, ` +
            'skipped=integrity-execution,final-space-audit'
        ),
      `reference-repair-failure:${planned.plan.id}`
    );
    throw executionError;
  }
  logResultSafely(
    () =>
      debug(
        `[check] 引用修复返回: module=SpaceService.repairProjectReferences, ` +
          `authorizedTargets=${retainedReferenceTargets.length}, ` +
          `repairedTargets=${referenceRepair.repairedTargets.length}, ` +
          `projectsUpdated=${referenceRepair.projectsUpdated}, ` +
          `dependenciesAdded=${referenceRepair.dependenciesAdded}, ` +
          `storeReferencesAdded=${referenceRepair.storeReferencesAdded}`
      ),
    `reference-repair-result:${planned.plan.id}`
  );
  if (referenceRepair.dependenciesAdded > 0 || referenceRepair.storeReferencesAdded > 0) {
    logResultSafely(
      () =>
        debug(
          `[check] 引用 Registry 保存调用: module=Registry.save, ` +
            `projectsUpdated=${referenceRepair.projectsUpdated}, ` +
            `dependenciesAdded=${referenceRepair.dependenciesAdded}, ` +
            `storeReferencesAdded=${referenceRepair.storeReferencesAdded}`
        ),
      `reference-registry-save-call:${planned.plan.id}`
    );
    let saveFailure: { error: unknown } | null = null;
    try {
      await registry.save();
    } catch (err) {
      saveFailure = { error: err };
    }
    if (saveFailure !== null) {
      const saveCause =
        saveFailure.error instanceof Error
          ? saveFailure.error
          : new Error(String(saveFailure.error));
      const saveMessage = saveCause.message;
      logResultSafely(
        () =>
          debug(
            `[check] 引用 Registry 保存失败: repaired=${referenceRepair.repairedTargets.length}, ` +
              `projectsUpdated=${referenceRepair.projectsUpdated}, message=${saveMessage}, ` +
              'output=reload-registry-and-stop'
          ),
        `reference-registry-save-failure:${planned.plan.id}`
      );
      logResultSafely(
        () =>
          debug(
            `[check] 引用 Registry 保存失败后重新读取调用: module=Registry.reload, ` +
              `plan=${planned.plan.id}, repaired=${referenceRepair.repairedTargets.length}`
          ),
        `reference-registry-reload-call:${planned.plan.id}`
      );
      let reloadFailure: { error: unknown } | null = null;
      try {
        await registry.reload();
      } catch (reloadError) {
        reloadFailure = { error: reloadError };
      }
      const registryState = reloadFailure === null ? 'reloaded' : 'uncertain';
      const reloadCause =
        reloadFailure === null
          ? undefined
          : reloadFailure.error instanceof Error
            ? reloadFailure.error
            : new Error(String(reloadFailure.error));
      const message = reloadCause
        ? `引用 Registry 保存失败，重新读取也失败: ${reloadCause.message}`
        : `引用 Registry 保存失败: ${saveMessage}`;
      const partialResult: SpaceRepairExecutionResult = {
        calibration: calibrationResult,
        references: {
          requested: planned.referenceTargets.length,
          retained: retainedReferenceTargets.length,
          repaired: referenceRepair.repairedTargets.length,
          projectsUpdated: referenceRepair.projectsUpdated,
          dependenciesAdded: referenceRepair.dependenciesAdded,
          storeReferencesAdded: referenceRepair.storeReferencesAdded,
          registrySaved: false,
          registryState,
        },
        finalSnapshot: calibrationResult.finalSnapshot,
        finalPlan: service.buildCalibrationPlan(calibrationResult.finalSnapshot),
        status: 'partial',
        stopStage: 'reference-execution',
        stopReason: message,
      };
      const executionError = new RepairExecutionError(
        message,
        'reference-execution',
        stoppedExecution(partialResult, 'reference-execution'),
        {
          cause: reloadCause
            ? new Error(message, {
                cause: new Error(reloadCause.message, { cause: saveCause }),
              })
            : saveCause,
        }
      );
      if (reloadCause) {
        recordPresentation(
          presentation,
          'error',
          `[check] 引用 Registry 保存失败后重新读取失败: ${reloadCause.message}`
        );
        logResultSafely(
          () =>
            debug(
              `[check] 引用 Registry 保存失败后重新读取失败: module=Registry.reload, ` +
                `plan=${planned.plan.id}, registrySaved=false, registryState=uncertain, ` +
                `saveMessage=${saveMessage}, reloadMessage=${reloadCause.message}, ` +
                'skipped=integrity-execution,final-space-audit'
            ),
          `reference-registry-reload-failure:${planned.plan.id}`
        );
      } else {
        logResultSafely(
          () =>
            debug(
              `[check] 引用 Registry 保存失败后重新读取返回: module=Registry.reload, ` +
                `plan=${planned.plan.id}, loaded=true, registrySaved=false, ` +
                'registryState=reloaded, skipped=integrity-execution,final-space-audit'
            ),
          `reference-registry-reload-result:${planned.plan.id}`
        );
      }
      throw executionError;
    }
  }
  const references: SpaceRepairExecutionResult['references'] = {
    requested: planned.referenceTargets.length,
    retained: retainedReferenceTargets.length,
    repaired: referenceRepair.repairedTargets.length,
    projectsUpdated: referenceRepair.projectsUpdated,
    dependenciesAdded: referenceRepair.dependenciesAdded,
    storeReferencesAdded: referenceRepair.storeReferencesAdded,
    registrySaved: true,
  };
  if (referenceRepair.dependenciesAdded > 0 || referenceRepair.storeReferencesAdded > 0) {
    logResultSafely(
      () =>
        debug(
          `[check] 引用 Registry 保存返回: module=Registry.save, saved=true, ` +
            `projectsUpdated=${referenceRepair.projectsUpdated}, ` +
            `dependenciesAdded=${referenceRepair.dependenciesAdded}, ` +
            `storeReferencesAdded=${referenceRepair.storeReferencesAdded}`
        ),
      `reference-registry-save:${planned.plan.id}`
    );
    recordPresentation(
      presentation,
      'info',
      `引用登记校准: 更新 ${referenceRepair.projectsUpdated} 个项目，` +
        `补充 ${referenceRepair.dependenciesAdded} 项平台依赖和 ` +
        `${referenceRepair.storeReferencesAdded} 项 Store 引用`
    );
    for (const detail of referenceRepair.details) {
      logResultSafely(
        () => debug(`[check] 引用登记校准明细: ${detail}`),
        `reference-repair-detail:${planned.plan.id}`
      );
    }
  }

  const result: SpaceRepairExecutionResult = {
    calibration: calibrationResult,
    references,
    finalSnapshot: calibrationResult.finalSnapshot,
    finalPlan: service.buildCalibrationPlan(calibrationResult.finalSnapshot),
    status: 'completed',
  };
  // 空间与引用的完整返回先形成，结果日志异常不会丢失快照、引用或 Registry 状态。
  logResultSafely(
    () =>
      debug(
        `[check] 空间与引用执行完成: plan=${planned.plan.id}, ` +
          `lastSnapshot=${calibrationResult.finalSnapshot.id}, ` +
          `metadataActions=${calibrationResult.metadataActionCount}, ` +
          `cleanupStatus=${calibrationResult.cleanup?.status ?? 'skipped'}, ` +
          `cleanupSucceeded=${calibrationResult.cleanup?.succeeded.length ?? 0}, ` +
          `cleanupFailed=${calibrationResult.cleanup?.failed.length ?? 0}, ` +
          `referencesRetained=${retainedReferenceTargets.length}, ` +
          `referencesRepaired=${referenceRepair.repairedTargets.length}, next=integrity-execution`
      ),
    `space-reference-complete:${planned.plan.id}`
  );
  return result;
}

/** 数据与空间复核均完成后，按确认计划执行所有业务修改。 */
export async function executeConfirmedRepairPlan(
  plan: ConfirmedRepairPlan,
  progress: RepairExecutionProgress = {},
  presentation: RepairPresentationEvent[] = []
): Promise<ConfirmedRepairExecutionResult> {
  debug(
    `[check] 修复计划执行开始: integrity=${
      plan.integrity.invalidProjects.length +
      plan.integrity.danglingLinks.length +
      plan.integrity.orphanLibraries.length +
      plan.integrity.staleReferences.length +
      plan.integrity.corruptedStores.length
    }, spacePlan=${plan.space?.plan.id ?? 'none'}`
  );
  let spaceResult: SpaceRepairExecutionResult | undefined;
  if (plan.space) {
    spaceResult = await applySpaceCalibration(plan.space, plan.storeRoot, progress, presentation);
  }
  notifyStageSafely(progress, 'integrity-execution', 'integrity-plan');
  let integrityResult = emptyIntegrityResult();
  const selectedIntegrityCount =
    plan.integrity.invalidProjects.length +
    plan.integrity.danglingLinks.length +
    plan.integrity.orphanLibraries.length +
    plan.integrity.staleReferences.length +
    plan.integrity.corruptedStores.length;
  let integrityExecuted = false;
  if (selectedIntegrityCount > 0) {
    integrityExecuted = true;
    try {
      integrityResult = await applyAllIssueFixes(
        structuredClone(plan.integrity) as IntegrityIssue,
        plan.storeRoot,
        presentation
      );
      if (integrityResult.stop) {
        const cleanupCause = (integrityResult as IntegrityRepairResultWithCause)[
          integrityStopCause
        ];
        throw Object.assign(
          new Error(integrityResult.stop.message, cleanupCause ? { cause: cleanupCause } : undefined),
          { integrityResult }
        );
      }
    } catch (err) {
      const carried = (err as Error & { integrityResult?: IntegrityRepairResult }).integrityResult;
      integrityResult = carried ?? { fixed: 0, failed: 1, protected: 0 };
      const execution: ConfirmedRepairExecutionResult = {
        ...(spaceResult ? { space: spaceResult } : {}),
        integrity: integrityResult,
        integrityExecuted: true,
        finalSpaceAuditCompleted: false,
        status: 'partial',
      };
      const executionError = new RepairExecutionError(
        (err as Error).message,
        'integrity-execution',
        execution,
        { cause: err }
      );
      logResultSafely(
        () =>
          debug(
            `[check] 数据执行停止: fixed=${integrityResult.fixed}, failed=${integrityResult.failed}, ` +
              `protected=${integrityResult.protected}, ` +
              `cleanupInterruptions=${integrityResult.cleanupInterruptions ?? 0}, ` +
              `registrySaved=${integrityResult.registrySaved !== false}, ` +
              `stopPhase=${integrityResult.stop?.phase ?? 'unexpected-error'}, ` +
              `operationStage=${integrityResult.stop?.operationStage ?? 'apply-all-issue-fixes'}, ` +
              `registryState=${integrityResult.stop?.registryState ?? 'uncertain'}, ` +
              `message=${(err as Error).message}, ` +
              'skipped=final-space-audit'
          ),
        'integrity-execution-stop'
      );
      throw executionError;
    }
  } else if (plan.selectedIntegrityCount > 0) {
    recordPresentation(
      presentation,
      'success',
      '待修复的数据问题状态已变化，本次无需处理'
    );
  }
  let finalAuditReport:
    | {
        snapshotId: string;
        issueCount: number;
        metadataActionCount: number;
        unregisteredCount: number;
        remainingDeletableUnregistered: number;
        referenceIssues: SpaceIssue[];
        deleteUnregistered: boolean;
      }
    | undefined;
  if (spaceResult) {
    const registry = getRegistry();
    const service = new SpaceService(registry, plan.storeRoot);
    const finalAuditPlanId = spaceResult.calibration.planId;
    const finalAuditSourceSnapshotId = spaceResult.finalSnapshot.id;
    notifyStageSafely(progress, 'final-space-audit', 'final-space-audit');
    logResultSafely(
      () =>
        debug(
          `[check] 最终空间审计调用: module=SpaceService.buildSnapshot, store=${plan.storeRoot}, ` +
            `lastSnapshot=${finalAuditSourceSnapshotId}, integrityExecuted=${integrityExecuted}`
        ),
      `final-space-audit-call:${finalAuditPlanId}`
    );
    let finalSnapshot;
    let finalPlan;
    try {
      finalSnapshot = await service.buildSnapshot('audit');
      finalPlan = service.buildCalibrationPlan(finalSnapshot);
    } catch (err) {
      const message = (err as Error).message;
      const stoppedSpace = {
        ...spaceResult,
        status: 'partial' as const,
        stopStage: 'final-space-audit' as const,
        stopReason: message,
      };
      const execution: ConfirmedRepairExecutionResult = {
        space: stoppedSpace,
        integrity: integrityResult,
        integrityExecuted,
        finalSpaceAuditCompleted: false,
        status: 'partial',
      };
      const executionError = new RepairExecutionError(
        message,
        'final-space-audit',
        execution,
        { cause: err }
      );
      logResultSafely(
        () =>
          debug(
            `[check] 最终空间审计失败: store=${plan.storeRoot}, ` +
              `lastSnapshot=${stoppedSpace.finalSnapshot.id}, integrityFixed=${integrityResult.fixed}, ` +
              `integrityFailed=${integrityResult.failed}, finalSpaceAuditCompleted=false, ` +
              `message=${message}, output=last-snapshot-preserved`
          ),
        `repair-final-space-audit-failure:${stoppedSpace.calibration.planId}`
      );
      throw executionError;
    }
    const finalReferenceCount = finalSnapshot.issues.filter(
      (issue) => issue.kind === 'reference-mismatch'
    ).length;
    const remainingDeletableUnregistered = plannedDeleteRemaining(
      plan.space?.deleteUnregistered ?? false,
      finalPlan
    );
    const referenceIssues = finalSnapshot.issues.filter(
      (issue) => issue.kind === 'reference-mismatch'
    );
    spaceResult = {
      ...spaceResult,
      finalSnapshot,
      finalPlan,
      status:
        spaceResult.status === 'partial' ||
        finalPlan.actions.length > 0 ||
        finalReferenceCount > 0 ||
        remainingDeletableUnregistered > 0
          ? 'partial'
          : 'completed',
    };
    finalAuditReport = {
      snapshotId: finalSnapshot.id,
      issueCount: finalSnapshot.issues.length,
      metadataActionCount: finalPlan.actions.length,
      unregisteredCount: finalPlan.unregistered.totalCount,
      remainingDeletableUnregistered,
      referenceIssues,
      deleteUnregistered: plan.space?.deleteUnregistered ?? false,
    };
  }
  const partial = integrityResult.failed > 0 || spaceResult?.status === 'partial';
  const result: ConfirmedRepairExecutionResult = {
    ...(spaceResult ? { space: spaceResult } : {}),
    integrity: integrityResult,
    integrityExecuted,
    finalSpaceAuditCompleted: Boolean(spaceResult),
    status: partial ? 'partial' : 'completed',
  };
  // 最终审计和执行结果均已确定，以下回调只展示结果，日志通道异常不能截断返回。
  if (finalAuditReport) {
    if (
      finalAuditReport.deleteUnregistered &&
      finalAuditReport.remainingDeletableUnregistered > 0
    ) {
      recordPresentation(
        presentation,
        'warn',
        `重新检查发现 ${finalAuditReport.remainingDeletableUnregistered} 项未登记内容仍可删除，请重新运行 td check`
      );
    } else if (!finalAuditReport.deleteUnregistered && finalAuditReport.unregisteredCount > 0) {
      recordPresentation(
        presentation,
        'info',
        `保留未登记平台: ${finalAuditReport.unregisteredCount} 项`
      );
    }
    if (finalAuditReport.metadataActionCount > 0) {
      recordPresentation(
        presentation,
        'warn',
        `重新检查仍发现 ${finalAuditReport.metadataActionCount} 项登记差异，请查看详细日志`
      );
    }
    reportRemainingReferenceMismatches(finalAuditReport.referenceIssues, presentation);
    logResultSafely(
      () =>
        debug(
          `[check] 最终空间结果: snapshot=${finalAuditReport!.snapshotId}, ` +
            `issues=${finalAuditReport!.issueCount}, ` +
            `metadataActions=${finalAuditReport!.metadataActionCount}, ` +
            `unregistered=${finalAuditReport!.unregisteredCount}, ` +
            `referenceMismatches=${finalAuditReport!.referenceIssues.length}, ` +
            `remainingDeletableUnregistered=${finalAuditReport!.remainingDeletableUnregistered}`
        ),
      'final-space-result'
    );
  }
  logResultSafely(
    () =>
      debug(
        `[check] 修复计划执行${partial ? '部分完成' : '完成'}: ` +
          `integrityFixed=${integrityResult.fixed}, integrityFailed=${integrityResult.failed}, ` +
          `spaceStatus=${spaceResult?.status ?? 'skipped'}, status=${result.status}`
      ),
    'repair-plan-result'
  );
  return result;
}

function plannedDeleteRemaining(deleteUnregistered: boolean, plan: SpaceCalibrationPlan): number {
  return deleteUnregistered ? plan.unregistered.deletableCount : 0;
}

/** 兼容入口使用的损坏 Store 执行逻辑。调用方负责锁和目标复核。 */
export async function applyCorruptedStoreFixes(
  corrupted: IntegrityIssue['corruptedStores'],
  storeRoot: string,
  presentation: RepairPresentationEvent[] = []
): Promise<IntegrityRepairResult> {
  const issues: IntegrityIssue = {
    invalidProjects: [],
    danglingLinks: [],
    orphanLibraries: [],
    missingLibraries: [],
    staleReferences: [],
    corruptedStores: corrupted,
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };
  return applyAllIssueFixes(issues, storeRoot, presentation);
}
