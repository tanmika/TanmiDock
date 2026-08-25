import * as config from '../config.js';
import { getRegistry } from '../registry.js';
import type RegistryManager from '../registry.js';
import { SpaceService } from '../space/service.js';
import { CleanupExecutionError } from '../space/cleanup-executor.js';
import {
  WriteRecoveryCoordinator,
  WriteRecoveryCoordinatorError,
} from '../write-recovery-coordinator.js';
import type { SpaceSnapshotProgress } from '../space/types.js';
import { withGlobalLock } from '../../utils/global-lock.js';
import { debug } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import { inspectCorruptedStores, inspectIntegrity } from './integrity-inspector.js';
import { inspectStoreChangeJournals } from './recovery-inspector.js';
import type {
  CheckResult,
  CollectOptions,
  IntegrityIssue,
  IntegrityRepairResult,
  RepairCoordinationResult,
  RepairExecutionProgress,
  RepairExecutionStage,
  RepairPreparationResult,
  RepairPreparationInterruption,
  RepairPresentationEvent,
  RepairSelectionOptions,
  RepairCoordinationStage,
} from './types.js';
import { collectCheckResult } from './collector.js';
import {
  createConfirmedRepairPlan,
  integrityRepairCount,
  retainCurrentIssues,
} from './repair-planner.js';
import {
  applyCorruptedStoreFixes,
  executeConfirmedRepairPlan,
  RepairExecutionError,
} from './repair-executor.js';

const logResultSafely = createSafeResultLogger('check');

/** 写入准备在清理恢复阶段停止时，同时保留前序恢复进度和清理执行现场。 */
export class RepairPreparationError extends Error {
  constructor(
    message: string,
    readonly interruption: RepairPreparationInterruption,
    readonly cleanupError?: CleanupExecutionError,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'RepairPreparationError';
  }
}

function debugResultSafely(message: string, context: string): void {
  logResultSafely(() => debug(message), context);
}

export interface RepairCoordinationOptions
  extends RepairSelectionOptions, RepairExecutionProgress {}

export interface CheckCollectionCoordinationOptions extends CollectOptions {
  readOnly: boolean;
}

function addPresentationError(
  presentation: RepairPresentationEvent[],
  message: string
): void {
  if (presentation.some((event) => event.level === 'error' && event.message === message)) return;
  presentation.push({ level: 'error', message });
}

/** 展示写入准备中已经确认的恢复数量，避免命令层重新解释协调结果。 */
function addPreparationRecoveryPresentation(
  presentation: RepairPresentationEvent[],
  preparation: RepairPreparationResult
): void {
  const recovered = [
    preparation.recoveredProjectTransactions > 0
      ? `项目事务 ${preparation.recoveredProjectTransactions}`
      : undefined,
    preparation.recoveredStoreChanges > 0
      ? `Store 变更 ${preparation.recoveredStoreChanges}`
      : undefined,
    preparation.recoveredCleanupGroups > 0
      ? `清理组 ${preparation.recoveredCleanupGroups}`
      : undefined,
    preparation.recoveredStoreMigrations > 0
      ? `Store 迁移 ${preparation.recoveredStoreMigrations}`
      : undefined,
  ].filter((item): item is string => item !== undefined);
  if (recovered.length === 0) return;
  presentation.push({
    level: 'info',
    message: `写入准备恢复: ${recovered.join('，')}`,
  });
}

/** 展示写入准备中断前可确认的恢复进度和清理日志现场。 */
function addPreparationInterruptionPresentation(
  presentation: RepairPresentationEvent[],
  interruption: RepairPreparationInterruption
): void {
  const progress = interruption.preparationProgress;
  const projectTransactions =
    interruption.recoveredProjectTransactions ?? progress?.projectTransactions ?? 'unknown';
  const storeChanges =
    interruption.recoveredStoreChanges ?? progress?.storeChanges ?? 'unknown';
  const cleanupGroups =
    interruption.recoveredCleanupGroups ??
    interruption.cleanupExecution?.recovery?.recoveredGroups ??
    progress?.cleanupGroups ??
    'unknown';
  presentation.push({
    level: 'info',
    message:
      `写入准备恢复: 项目事务 ${projectTransactions}，Store 变更 ${storeChanges}，` +
      `清理组 ${cleanupGroups}，Store 迁移 ${interruption.recoveredStoreMigrations ?? 'unknown'}`,
  });
  const cleanup = interruption.cleanupExecution;
  if (!cleanup) return;
  presentation.push({
    level: 'error',
    message:
      `清理恢复中断: 计划 ${cleanup.result.planId}，` +
      `阶段 ${cleanup.interruption.stage}/${cleanup.interruption.state}，` +
      `组编号 ${cleanup.interruption.groupIndex ?? 'unknown'}，` +
      `Registry 状态 ${cleanup.registryState}，` +
      `恢复日志${cleanup.journalRetained ? '已保留' : '未保留'}，` +
      `本次恢复 ${cleanup.recovery?.recoveredGroups ?? 0} 组`,
  });
}

/**
 * 普通扫描在锁内完成全部写入型准备；只读扫描完整跳过该阶段。
 * 损坏的 Store 变更日志只展示并保留，此时仅恢复独立的项目事务。
 */
export async function prepareCheckState(readOnly: boolean): Promise<void> {
  if (readOnly) {
    debugResultSafely('[check] dry-run 跳过写入型前置恢复', 'check-preparation-read-only');
    return;
  }
  await withGlobalLock(async () => {
    const storeChangeLogs = await inspectStoreChangeJournals();
    if (storeChangeLogs.corrupted.length > 0) {
      const { Transaction } = await import('../transaction.js');
      const recoveredProjects = await Transaction.recoverPendingTransactions();
      const registry = getRegistry();
      await registry.reload();
      debugResultSafely(
        `[check] 前置恢复保留损坏 Store 变更日志: recoveredProjects=${recoveredProjects}, ` +
          'registryReloaded=true, ' +
          `corrupted=${storeChangeLogs.corrupted
            .map((item) => `${item.kind}:${item.file}:${item.message}`)
            .join('|')}`,
        'check-preparation-corrupted-store-journals'
      );
      return;
    }
    await config.load();
    const preparation = await new WriteRecoveryCoordinator().prepare({
      command: 'check-scan-preparation',
    });
    debugResultSafely(
      `[check] 写入型前置恢复完成: pendingStoreChanges=${storeChangeLogs.pending.length}, ` +
        `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
        `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
        `recoveredCleanupGroups=${preparation.recoveredCleanupGroups}, ` +
        `recoveredStoreMigrations=${preparation.recoveredStoreMigrations}, ` +
        `initialStore=${preparation.initialStorePath}, store=${preparation.storePath}, ` +
        `registryMigrated=${preparation.registryMigration.changed}, configMigration=completed`,
      'check-preparation-complete'
    );
  });
}

/** 统一保持“写入型准备完成后再只读收集”的扫描顺序。 */
export async function coordinateCheckCollection(
  options: CheckCollectionCoordinationOptions
): Promise<CheckResult> {
  await prepareCheckState(options.readOnly);
  return collectCheckResult({
    integrity: options.integrity,
    onProgress: options.onProgress,
    onNotice: options.onNotice,
  });
}

/** 空间复核进度只用于展示，异常不得把成功的空间扫描误报为失败。 */
function notifySpaceProgressSafely(
  callback: RepairSelectionOptions['onSpaceProgress']
): RepairSelectionOptions['onSpaceProgress'] {
  if (!callback) return undefined;
  return (progress) => {
    try {
      callback(progress);
    } catch (err) {
      logResultSafely(
        () =>
          debug(
            `[check] 空间复核进度回调异常: phase=${progress.phase}, ` +
              `completedCommits=${progress.completedCommits}, totalCommits=${progress.totalCommits}, ` +
              `message=${(err as Error).message}, output=business-result-preserved`
          ),
        `space-revalidation-progress:${progress.phase}`
      );
    }
  };
}

interface PreparedRepairState {
  preparation: RepairPreparationResult;
  registry: RegistryManager;
  storeRoot: string;
}

/** 修复链统一写入准备：全部历史恢复完成后，返回最终 Store 与 Registry。 */
async function prepareRepairState(
  command: 'check-fix' | 'check-fix-corrupted-stores'
): Promise<PreparedRepairState> {
  let preparation: Awaited<ReturnType<WriteRecoveryCoordinator['prepare']>>;
  try {
    preparation = await new WriteRecoveryCoordinator().prepare({ command });
  } catch (err) {
    const progress = err instanceof WriteRecoveryCoordinatorError ? err.progress : undefined;
    const recoveryCause = err instanceof WriteRecoveryCoordinatorError ? (err.cause ?? err) : err;
    const cleanupError = recoveryCause instanceof CleanupExecutionError ? recoveryCause : undefined;
    const cause = cleanupError ? (cleanupError.cause ?? cleanupError) : recoveryCause;
    const storeRecoveryNotStarted =
      progress?.stage === 'read-initial-store' ||
      progress?.stage === 'recover-project-transactions' ||
      progress?.stage === 'reload-registry-after-project-recovery';
    const interruption: RepairPreparationInterruption = {
      stage: 'registry-preparation',
      ...(progress?.recoveredProjectTransactions === undefined
        ? {}
        : { recoveredProjectTransactions: progress.recoveredProjectTransactions }),
      ...(storeRecoveryNotStarted
        ? { recoveredStoreChanges: 0 }
        : progress?.recoveredStoreChanges === undefined
          ? {}
          : { recoveredStoreChanges: progress.recoveredStoreChanges }),
      ...(progress?.recoveredCleanupGroups === undefined
        ? {}
        : { recoveredCleanupGroups: progress.recoveredCleanupGroups }),
      ...(progress?.recoveredStoreMigrations === undefined
        ? {}
        : { recoveredStoreMigrations: progress.recoveredStoreMigrations }),
      ...(progress && progress.stage !== 'migrate-registry-history'
        ? { registryMigrated: false }
        : {}),
      registryState:
        cleanupError?.execution.registryState ??
        (progress?.stage === 'recover-project-transactions' ? 'unknown' : 'uncertain'),
      ...(cleanupError ? { cleanupExecution: cleanupError.execution } : {}),
      cause,
      preparationProgress: {
        projectTransactions: progress?.recoveredProjectTransactions ?? 'unknown',
        storeChanges: storeRecoveryNotStarted
          ? 0
          : (progress?.recoveredStoreChanges ?? 'unknown'),
        migration:
          progress?.stage === 'migrate-registry-history' ? 'unknown' : 'not-started',
        cleanupGroups: progress?.recoveredCleanupGroups ?? 'unknown',
      },
    };
    debugResultSafely(
      `[check] 修复写入准备中断: command=${command}, ` +
        `initialStore=${progress?.initialStorePath ?? 'unknown'}, store=${progress?.storePath ?? 'unknown'}, ` +
        `stage=registry-preparation, recoveryStage=${progress?.stage ?? 'unknown'}, ` +
        `recoveredProjectTransactions=${interruption.preparationProgress?.projectTransactions ?? 'unknown'}, ` +
        `recoveredStoreChanges=${interruption.preparationProgress?.storeChanges ?? 'unknown'}, ` +
        `recoveredCleanupGroups=${interruption.preparationProgress?.cleanupGroups ?? 'unknown'}, ` +
        `recoveredStoreMigrations=${interruption.recoveredStoreMigrations ?? 'unknown'}, ` +
        `registryState=${interruption.registryState}, message=${(err as Error).message}, ` +
        'next=stop-before-revalidation',
      `repair-registry-preparation-interrupted:${command}`
    );
    throw new RepairPreparationError(
      (err as Error).message,
      interruption,
      cleanupError,
      { cause }
    );
  }
  const result: RepairPreparationResult = {
    recoveredProjectTransactions: preparation.recoveredProjectTransactions,
    recoveredStoreChanges: preparation.recoveredStoreChanges,
    recoveredCleanupGroups: preparation.recoveredCleanupGroups,
    recoveredStoreMigrations: preparation.recoveredStoreMigrations,
    registryMigrated: preparation.registryMigration.changed,
  };
  debugResultSafely(
    `[check] 修复写入准备完成: command=${command}, initialStore=${preparation.initialStorePath}, ` +
      `store=${preparation.storePath}, ` +
      `recoveredProjectTransactions=${result.recoveredProjectTransactions}, ` +
      `recoveredStoreChanges=${result.recoveredStoreChanges}, ` +
      `recoveredCleanupGroups=${result.recoveredCleanupGroups}, ` +
      `recoveredStoreMigrations=${result.recoveredStoreMigrations}, ` +
      `registryMigrated=${result.registryMigrated}, registryReloaded=true, ` +
      'next=integrity-revalidation',
    `repair-preparation-complete:${command}`
  );
  return {
    preparation: result,
    registry: preparation.registry,
    storeRoot: preparation.storePath,
  };
}

function preparationChanged(preparation: RepairPreparationResult | undefined): boolean {
  return Boolean(
    preparation &&
    (preparation.recoveredProjectTransactions > 0 ||
      preparation.recoveredStoreChanges > 0 ||
      preparation.recoveredCleanupGroups > 0 ||
      preparation.recoveredStoreMigrations > 0 ||
      preparation.registryMigrated)
  );
}

/**
 * 锁内按“准备、数据复核、空间复核、空间执行、引用执行、数据执行”推进。
 * 确认计划生成后不再恢复、迁移或执行其他准备动作。
 */
export async function coordinateConfirmedRepair(
  selectedIntegrity: IntegrityIssue,
  sourceSpace: CheckResult['space'],
  options: RepairCoordinationOptions
): Promise<RepairCoordinationResult> {
  const presentation: RepairPresentationEvent[] = [];
  let outcome: RepairCoordinationResult = {
    status: 'failed',
    stage: 'preparation',
    presentation,
  };
  await withGlobalLock(async () => {
    let preparedState: PreparedRepairState;
    try {
      preparedState = await prepareRepairState('check-fix');
      addPreparationRecoveryPresentation(presentation, preparedState.preparation);
    } catch (err) {
      const message = (err as Error).message;
      if (err instanceof RepairPreparationError) {
        addPreparationInterruptionPresentation(presentation, err.interruption);
      }
      addPresentationError(presentation, `修复写入准备失败: ${message}`);
      debugResultSafely(
        `[check] 修复协调失败: stage=preparation, store=unknown, message=${message}, ` +
          'output=preserve-preparation-state',
        'repair-coordination-preparation-failure'
      );
      outcome = {
        status: 'failed',
        stage: 'preparation',
        message,
        presentation,
        ...(err instanceof RepairPreparationError
          ? {
              preparationInterruption: err.interruption,
              ...(err.interruption.cleanupExecution
                ? { cleanupInterruption: err.interruption.cleanupExecution }
                : {}),
            }
          : err instanceof CleanupExecutionError
            ? { cleanupInterruption: err.execution }
            : {}),
      };
      return;
    }
    const { preparation, registry, storeRoot } = preparedState;

    let currentIntegrity: IntegrityIssue;
    try {
      debugResultSafely(
        `[check] 数据复核调用: module=inspectIntegrity, store=${storeRoot}, ` +
          `selected=${integrityRepairCount(selectedIntegrity)}, ` +
          `verifyStoreIntegrity=${options.verifyStoreIntegrity}`,
        'repair-coordination-integrity-revalidation-call'
      );
      currentIntegrity = await inspectIntegrity({
        verifyStoreIntegrity: options.verifyStoreIntegrity,
        storePath: storeRoot,
        throwOnRegistryError: true,
      });
      debugResultSafely(
        `[check] 数据复核完成: current=${integrityRepairCount(currentIntegrity)}, ` +
          `selected=${integrityRepairCount(selectedIntegrity)}, next=space-revalidation`,
        'repair-coordination-integrity-revalidation-complete'
      );
    } catch (err) {
      const message = (err as Error).message;
      addPresentationError(presentation, `数据复核失败: ${message}`);
      debugResultSafely(
        `[check] 修复协调失败: stage=integrity-revalidation, store=${storeRoot}, ` +
          `message=${message}, preparationChanged=${preparationChanged(preparation)}, ` +
          'repairActionsStarted=false',
        'repair-coordination-integrity-revalidation-failure'
      );
      outcome = {
        status: 'failed',
        stage: 'integrity-revalidation',
        preparation,
        message,
        presentation,
      };
      return;
    }

    let currentSnapshot;
    let currentSpacePlan;
    if (options.calibrateSpace) {
      try {
        if (!sourceSpace.calibrationPlan) {
          throw new Error('缺少用户确认的空间校准计划，请重新运行 td check');
        }
        const service = new SpaceService(registry, storeRoot);
        debugResultSafely(
          `[check] 空间复核调用: module=SpaceService.buildSnapshot, store=${storeRoot}, ` +
            `sourceSnapshot=${sourceSpace.snapshotId ?? 'none'}, ` +
            `deleteUnregistered=${options.deleteUnregistered}`,
          'repair-coordination-space-revalidation-call'
        );
        currentSnapshot = await service.buildSnapshot(
          'audit',
          undefined,
          notifySpaceProgressSafely(options.onSpaceProgress)
        );
        currentSpacePlan = service.buildCalibrationPlan(currentSnapshot);
        debugResultSafely(
          `[check] 空间复核扫描完成: snapshot=${currentSnapshot.id}, plan=${currentSpacePlan.id}, ` +
            `actions=${currentSpacePlan.actions.length}, ` +
            `unregistered=${currentSpacePlan.unregistered.targets.length}, ` +
            `referenceMismatches=${currentSnapshot.issues.filter((issue) => issue.kind === 'reference-mismatch').length}`,
          'repair-coordination-space-revalidation-complete'
        );
      } catch (err) {
        const message = (err as Error).message;
        addPresentationError(presentation, `空间复核失败: ${message}`);
        debugResultSafely(
          `[check] 修复协调失败: stage=space-revalidation, store=${storeRoot}, ` +
            `message=${message}, preparationChanged=${preparationChanged(preparation)}, ` +
            'repairActionsStarted=false',
          'repair-coordination-space-revalidation-failure'
        );
        outcome = {
          status: 'failed',
          stage: 'space-revalidation',
          preparation,
          message,
          presentation,
        };
        return;
      }
    }

    let confirmedPlan;
    try {
      confirmedPlan = createConfirmedRepairPlan({
        selectedIntegrity,
        currentIntegrity,
        sourceSpace,
        currentSnapshot,
        currentSpacePlan,
        storeRoot,
        calibrateSpace: options.calibrateSpace,
        deleteUnregistered: options.deleteUnregistered,
      });
    } catch (err) {
      const message = (err as Error).message;
      const stage: RepairCoordinationStage = options.calibrateSpace
        ? 'space-revalidation'
        : 'integrity-revalidation';
      addPresentationError(
        presentation,
        `${options.calibrateSpace ? '空间' : '数据'}复核失败: ${message}`
      );
      debugResultSafely(
        `[check] 修复协调失败: stage=${stage}, store=${storeRoot}, message=${message}, ` +
          `preparationChanged=${preparationChanged(preparation)}, repairActionsStarted=false`,
        `repair-coordination-plan-failure:${stage}`
      );
      outcome = { status: 'failed', stage, preparation, message, presentation };
      return;
    }

    let executionStage: RepairExecutionStage = confirmedPlan.space
      ? 'space-execution'
      : 'integrity-execution';
    try {
      const execution = await executeConfirmedRepairPlan(
        confirmedPlan,
        {
          onCalibrationProgress: options.onCalibrationProgress,
          onStage: (stage) => {
            executionStage = stage;
            logResultSafely(
              () =>
                debug(
                  `[check] 修复协调阶段通知调用: stage=${stage}, ` +
                    `plan=${confirmedPlan.space?.plan.id ?? 'integrity-only'}`
                ),
              `repair-coordination-stage:${stage}:call`
            );
            try {
              options.onStage?.(stage);
              logResultSafely(
                () =>
                  debug(
                    `[check] 修复协调阶段通知返回: stage=${stage}, ` +
                      'result=ignored, output=business-result-preserved'
                  ),
                `repair-coordination-stage:${stage}:return`
              );
            } catch (err) {
              logResultSafely(
                () =>
                  debug(
                    `[check] 修复协调阶段通知异常: stage=${stage}, ` +
                      `message=${(err as Error).message}, output=business-result-preserved`
                  ),
                `repair-coordination-stage:${stage}:error`
              );
            }
          },
        },
        presentation
      );
      const status = execution.status;
      outcome = { status, stage: 'completed', preparation, execution, presentation };
      logResultSafely(
        () =>
          debug(
            `[check] 修复协调${status === 'partial' ? '部分完成' : '完成'}: stage=completed, ` +
              `integrityFixed=${execution.integrity.fixed}, integrityFailed=${execution.integrity.failed}, ` +
              `spaceStatus=${execution.space?.status ?? 'skipped'}, ` +
              `preparationChanged=${preparationChanged(preparation)}`
          ),
        `repair-coordination-complete:${status}`
      );
    } catch (err) {
      const message = (err as Error).message;
      if (err instanceof RepairExecutionError) {
        const stageLabels: Record<RepairExecutionError['stage'], string> = {
          'space-execution': '空间校准',
          'reference-execution': '引用登记校准',
          'integrity-execution': '数据修复',
          'final-space-audit': '最终空间审计',
        };
        outcome = {
          status: 'partial',
          stage: err.stage,
          preparation,
          execution: err.execution,
          message,
          presentation,
        };
        addPresentationError(
          presentation,
          `修复部分完成，${stageLabels[err.stage]}失败: ${message}`
        );
        logResultSafely(
          () =>
            debug(
              `[check] 修复协调部分完成: stage=${err.stage}, ` +
                `spaceStatus=${err.execution.space?.status ?? 'skipped'}, ` +
                `integrityExecuted=${err.execution.integrityExecuted}, ` +
                `integrityFixed=${err.execution.integrity.fixed}, ` +
                `integrityFailed=${err.execution.integrity.failed}, ` +
                `finalSpaceAuditCompleted=${err.execution.finalSpaceAuditCompleted}, ` +
                `message=${message}, output=structured-partial-result`
            ),
          `repair-coordination-partial-debug:${err.stage}`
        );
        return;
      }
      addPresentationError(presentation, `修复执行失败: ${message}`);
      debugResultSafely(
        `[check] 修复协调失败: stage=${executionStage}, plan=${confirmedPlan.space?.plan.id ?? 'none'}, ` +
          `message=${message}, repairActionsStarted=true, output=partial-state-preserved`,
        `repair-coordination-execution-failure:${executionStage}`
      );
      outcome = {
        status: 'failed',
        stage: executionStage,
        preparation,
        message,
        presentation,
      };
    }
  });
  return outcome;
}

/** 旧公开入口的锁内准备、复核与执行协调。 */
export async function coordinateCorruptedStoreRepair(
  requested: IntegrityIssue['corruptedStores']
): Promise<{
  retained: number;
  result: IntegrityRepairResult;
  presentation: RepairPresentationEvent[];
}> {
  const presentation: RepairPresentationEvent[] = [];
  if (requested.length === 0) {
    return {
      retained: 0,
      result: { fixed: 0, failed: 0, protected: 0 },
      presentation,
    };
  }
  let outcome = {
    retained: 0,
    result: { fixed: 0, failed: 0, protected: 0 },
    presentation,
  };
  await withGlobalLock(async () => {
    const preparedState = await prepareRepairState('check-fix-corrupted-stores');
    const { preparation, storeRoot } = preparedState;
    debugResultSafely(
      `[check] 损坏 Store 数据复核调用: module=inspectCorruptedStores, store=${storeRoot}, ` +
        `requested=${requested.length}, recoveredCleanupGroups=${preparation.recoveredCleanupGroups}`,
      'corrupted-store-revalidation-call'
    );
    const current = await inspectCorruptedStores({
      storePath: storeRoot,
      throwOnRegistryError: true,
    });
    const retained = retainCurrentIssues(requested, current, (item) =>
      JSON.stringify([item.libName, item.commit, item.platform, item.kind ?? 'integrity'])
    );
    debugResultSafely(
      `[check] 损坏 Store 数据复核完成: requested=${requested.length}, ` +
        `current=${current.length}, retained=${retained.length}, ` +
        `targets=${retained.map((item) => `${item.libName}:${item.commit}:${item.platform}`).join(',') || 'none'}, ` +
        `output=${retained.length > 0 ? 'repair' : 'unchanged'}`,
      'corrupted-store-revalidation-complete'
    );
    if (retained.length === 0) {
      outcome = { ...outcome, retained: 0 };
      return;
    }
    const result = await applyCorruptedStoreFixes(retained, storeRoot, presentation);
    outcome = { retained: retained.length, result, presentation };
    debugResultSafely(
      `[check] 损坏 Store 修复执行完成: store=${storeRoot}, retained=${retained.length}, ` +
        `fixed=${result.fixed}, failed=${result.failed}, protected=${result.protected}, ` +
        `cleanupInterruptions=${result.cleanupInterruptions ?? 0}, ` +
        `registrySaved=${result.registrySaved !== false}, ` +
        `output=${result.failed > 0 || (result.cleanupInterruptions ?? 0) > 0 ? 'partial' : 'completed'}`,
      'corrupted-store-repair-complete'
    );
  });
  return outcome;
}

export type { SpaceSnapshotProgress };
