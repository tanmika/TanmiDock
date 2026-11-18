/**
 * td cache prune：一次性回收可以安全删除的缓存内容。
 *
 * 规划与执行分两步，命令层在两者之间确认。规划阶段只修改内存中的 Registry
 * （项目引用核对），并基于同一个 Registry 生成 Store 清理计划；dry-run 与取消时
 * 不保存，确认后先保存 Registry，再依次删除未登记内容、无引用的库和本地修改备份。
 *
 * 不处理的内容：项目内指向不存在内容的链接、Store 内容损坏、空间登记校准（td check）、
 * 版本目录中无法识别的条目、未知完整性版本。
 */
import type RegistryManager from '../registry.js';
import { openRegistryReadOnly } from '../registry-lifecycle.js';
import { WriteRecoveryCoordinator } from '../write-recovery-coordinator.js';
import * as config from '../config.js';
import { SpaceService } from '../space/service.js';
import { buildCleanupPlan, combineAmounts } from '../space/cleanup-planner.js';
import {
  buildUnregisteredSelections,
  validateUnregisteredGroup,
} from '../space/calibration-executor.js';
import { buildUnreferencedSelectionSummary } from '../space/cleanup-selection.js';
import type {
  CleanupExecutionResult,
  CleanupPlan,
  CleanupSelection,
  SpaceAmount,
  SpaceSnapshotProgress,
  StoreSpaceSnapshot,
} from '../space/types.js';
import { createSpaceAmount } from '../space/types.js';
import { hasUnknownIntegrityVersion } from '../store-integrity.js';
import { debug } from '../../utils/logger.js';
import {
  reconcileProjectReferences,
  type ProjectReferenceReconciliation,
} from './reference-reconciler.js';
import {
  removeBackups,
  scanBackups,
  type PruneBackupResult,
  type PruneBackupScan,
} from './backups.js';

export interface PrunePlan {
  dryRun: boolean;
  storePath: string;
  recoveredCleanupGroups: number;
  references: ProjectReferenceReconciliation;
  /** Registry 中没有任何记录的整个版本目录。 */
  orphanPlan: CleanupPlan;
  /** 已登记版本中没有登记的平台目录。 */
  unregisteredPlan: CleanupPlan;
  /** 被项目链接引用而保留的未登记平台目录数量。 */
  protectedUnregisteredCount: number;
  unreferencedPlan: CleanupPlan;
  backups: PruneBackupScan;
  protectedIntegrityCommits: number;
  unknownContentCommits: number;
  expectedRelease: SpaceAmount;
}

export interface PruneExecutionResult {
  registrySaved: boolean;
  orphan?: CleanupExecutionResult;
  unregistered?: CleanupExecutionResult;
  unreferenced?: CleanupExecutionResult;
  backups: PruneBackupResult;
  /** Store 步骤失败时停止后续 Store 步骤，此处记录原因。 */
  stoppedAt?: { stage: 'orphan' | 'unregistered' | 'unreferenced'; message: string };
  released: SpaceAmount;
}

interface PrunePreparationContext {
  registry: RegistryManager;
  spaceService: SpaceService;
}

const preparedContexts = new WeakMap<PrunePlan, PrunePreparationContext>();

function commitKey(libName: string, commit: string): string {
  return JSON.stringify([libName, commit]);
}

function isOrphanCommit(commit: StoreSpaceSnapshot['commits'][number]): boolean {
  return (
    !commit.libraryRecordPresent &&
    commit.segments.every((segment) => segment.entries.length === 0) &&
    (commit.segments.length > 0 || commit.unknownChildren.length > 0)
  );
}

export function planOrphanSelections(snapshot: StoreSpaceSnapshot): CleanupSelection[] {
  return snapshot.commits
    .filter(isOrphanCommit)
    .map((commit) => ({ id: commit.id, platforms: 'all' as const }));
}

/** 调用方必须持有全局锁（dry-run 除外）。 */
export async function preparePrune(options: {
  dryRun: boolean;
  onProgress?: (progress: SpaceSnapshotProgress) => void;
}): Promise<PrunePlan> {
  const cfg = await config.load({ migrate: !options.dryRun });
  if (!cfg) throw new Error('配置文件不存在，请先运行 tanmi-dock init');
  if (options.dryRun && config.checkConfigVersion(cfg) === 'migrate') {
    throw new Error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
  }
  const preparation = options.dryRun
    ? undefined
    : await new WriteRecoveryCoordinator().prepare({ command: 'cache-prune' });
  const storePath = preparation?.storePath ?? cfg.storePath;
  const registry =
    preparation?.registry ?? (await openRegistryReadOnly({ command: 'cache-prune-dry-run' }));
  const spaceService = new SpaceService(registry, storePath);

  // 第 2 步：项目引用核对，只改内存，后续规划基于核对后的引用。
  const references = await reconcileProjectReferences(registry, storePath);

  // 第 3、4 步共用一次 audit 快照。
  const snapshot = await spaceService.buildSnapshot('audit', undefined, options.onProgress);

  const unreferencedSelections = buildUnreferencedSelectionSummary(
    spaceService.getCleanupCandidates(snapshot)
  ).selections;
  const unreferencedPlan = buildCleanupPlan(
    {
      reason: 'unreferenced',
      selections: unreferencedSelections,
      requireUnreferenced: true,
      allowUnknownContent: false,
    },
    snapshot
  );

  const orphanPlan = buildCleanupPlan(
    {
      reason: 'repair',
      selections: planOrphanSelections(snapshot),
      requireUnreferenced: true,
      allowUnknownContent: true,
    },
    snapshot
  );

  // 未登记平台：排除孤儿版本（整版本已处理）和已被无引用清理整版本删除的版本。
  const orphanKeys = new Set(
    snapshot.commits.filter(isOrphanCommit).map((commit) => commitKey(commit.id.libName, commit.id.commit))
  );
  const wholeCommitKeys = new Set(
    unreferencedPlan.groups
      .filter((group) => group.deleteKind === 'commit')
      .map((group) => commitKey(group.id.libName, group.id.commit))
  );
  const calibrationPlan = spaceService.buildCalibrationPlan(snapshot);
  const unregisteredTargets = calibrationPlan.unregistered.targets.filter(
    (target) =>
      !orphanKeys.has(commitKey(target.id.libName, target.id.commit)) &&
      !wholeCommitKeys.has(commitKey(target.id.libName, target.id.commit))
  );
  const unregisteredPlan = buildCleanupPlan(
    {
      reason: 'repair',
      selections: buildUnregisteredSelections({
        ...calibrationPlan,
        unregistered: { ...calibrationPlan.unregistered, targets: unregisteredTargets },
      }),
      requireUnreferenced: true,
      preservePlatformBoundaries: true,
    },
    snapshot
  );
  const protectedUnregisteredCount = unregisteredTargets.filter(
    (target) => target.referenceStatus !== 'unreferenced'
  ).length;

  const backups = await scanBackups();

  const protectedIntegrityCommits = new Set(
    snapshot.commits
      .filter((commit) =>
        commit.segments.some((segment) => segment.entries.some(hasUnknownIntegrityVersion))
      )
      .map((commit) => commitKey(commit.id.libName, commit.id.commit))
  ).size;
  const unknownContentCommits = snapshot.commits.filter(
    (commit) => !isOrphanCommit(commit) && commit.unknownChildren.length > 0
  ).length;

  const backupBytes = backups.targets.reduce((sum, target) => sum + target.bytes, 0);
  const expectedRelease = combineAmounts([
    orphanPlan.expectedRelease,
    unregisteredPlan.expectedRelease,
    unreferencedPlan.expectedRelease,
    createSpaceAmount(backupBytes, 'logical', 'exact'),
  ]);

  const plan: PrunePlan = {
    dryRun: options.dryRun,
    storePath,
    recoveredCleanupGroups: preparation?.recoveredCleanupGroups ?? 0,
    references,
    orphanPlan,
    unregisteredPlan,
    protectedUnregisteredCount,
    unreferencedPlan,
    backups,
    protectedIntegrityCommits,
    unknownContentCommits,
    expectedRelease,
  };
  preparedContexts.set(plan, { registry, spaceService });
  debug(
    `[prune] 清理计划: dryRun=${options.dryRun}, referencesChanged=${references.changed}, ` +
      `orphan=${orphanPlan.groups.length}, unregistered=${unregisteredPlan.groups.length}, ` +
      `protectedUnregistered=${protectedUnregisteredCount}, ` +
      `unreferenced=${unreferencedPlan.groups.length}, backups=${backups.targets.length}, ` +
      `expected=${expectedRelease.bytes}, quality=${expectedRelease.quality}`
  );
  return plan;
}

export function isPrunePlanEmpty(plan: PrunePlan): boolean {
  return (
    !plan.references.changed &&
    plan.orphanPlan.groups.length === 0 &&
    plan.unregisteredPlan.groups.length === 0 &&
    plan.unreferencedPlan.groups.length === 0 &&
    plan.backups.targets.length === 0
  );
}

/** 调用方必须持有 preparePrune 时的全局锁。 */
export async function executePrune(plan: PrunePlan): Promise<PruneExecutionResult> {
  if (plan.dryRun) throw new Error('dry-run 计划不能执行');
  const context = preparedContexts.get(plan);
  if (!context) throw new Error('清理计划不是由当前进程生成，请重新运行 td cache prune');
  const { registry, spaceService } = context;
  const executor = spaceService.createCleanupExecutor();
  const result: PruneExecutionResult = {
    registrySaved: false,
    backups: { removed: [], failed: [] },
    released: createSpaceAmount(0, 'logical', 'exact'),
  };

  if (plan.references.changed) {
    await registry.save();
    result.registrySaved = true;
  }

  const stages: Array<{
    stage: 'orphan' | 'unregistered' | 'unreferenced';
    plan: CleanupPlan;
    run: () => Promise<CleanupExecutionResult>;
  }> = [
    { stage: 'orphan', plan: plan.orphanPlan, run: () => executor.execute(plan.orphanPlan) },
    {
      stage: 'unregistered',
      plan: plan.unregisteredPlan,
      run: () =>
        executor.execute(plan.unregisteredPlan, {
          validateGroup: (group) => validateUnregisteredGroup(registry, plan.storePath, group),
        }),
    },
    {
      stage: 'unreferenced',
      plan: plan.unreferencedPlan,
      run: () => executor.execute(plan.unreferencedPlan),
    },
  ];
  for (const stage of stages) {
    if (stage.plan.groups.length === 0) continue;
    try {
      const executed = await stage.run();
      result[stage.stage] = executed;
      debug(
        `[prune] Store 清理步骤完成: stage=${stage.stage}, status=${executed.status}, ` +
          `succeeded=${executed.succeeded.length}, failed=${executed.failed.length}, ` +
          `released=${executed.released.bytes}`
      );
      if (executed.status !== 'completed') {
        result.stoppedAt = {
          stage: stage.stage,
          message: `${executed.failed.length} 项清理失败`,
        };
        break;
      }
    } catch (err) {
      result.stoppedAt = { stage: stage.stage, message: (err as Error).message };
      debug(`[prune] Store 清理步骤中断: stage=${stage.stage}, message=${(err as Error).message}`);
      break;
    }
  }

  result.backups = await removeBackups(plan.backups.targets);
  result.released = combineAmounts([
    ...[result.orphan, result.unregistered, result.unreferenced]
      .filter((item): item is CleanupExecutionResult => item !== undefined)
      .map((item) => item.released),
    createSpaceAmount(
      result.backups.removed.reduce((sum, target) => sum + target.bytes, 0),
      'logical',
      'exact'
    ),
  ]);
  return result;
}
