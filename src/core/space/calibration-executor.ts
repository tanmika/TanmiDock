import type { Registry } from '../../types/index.js';
import { deriveLibraryInfoFromStores } from '../registry.js';
import type RegistryManager from '../registry.js';
import { debug, info } from '../../utils/logger.js';
import { hasUnknownIntegrityVersion } from '../store-integrity.js';
import { buildCleanupPlan } from './cleanup-planner.js';
import { buildCalibrationPlan, calibrationPlanSignature } from './calibration-planner.js';
import { buildStoreSpaceSnapshot, revalidateUnregisteredPlatform } from './inventory.js';
import type {
  CalibrationExecutionResult,
  CleanupGroupPlan,
  CleanupSelection,
  SpaceCalibrationPlan,
  SpaceSnapshotProgress,
} from './types.js';
import { CleanupExecutor } from './cleanup-executor.js';

function applyMetadataActions(draft: Registry, plan: SpaceCalibrationPlan): void {
  const affectedLibraries = new Set<string>();
  const markAffected = (libName: string, commit: string): void => {
    affectedLibraries.add(`${libName}:${commit}`);
  };
  const assertCommitIsSupported = (libName: string, commit: string): void => {
    const unknown = Object.values(draft.stores).filter(
      (entry) =>
        entry.libName === libName &&
        entry.commit === commit &&
        hasUnknownIntegrityVersion(entry)
    );
    if (unknown.length > 0) {
      throw new Error(
        `校准目标在登记保存前出现未知完整性版本: ${libName}/${commit}; entries=${unknown
          .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
          .join(',')}`
      );
    }
  };

  for (const action of plan.actions) {
    if (action.kind === 'refresh-size') {
      const entry = draft.stores[action.storeKey];
      if (!entry || entry.size !== action.previousBytes) {
        throw new Error(`登记容量在校准期间发生变化: ${action.storeKey}`);
      }
      assertCommitIsSupported(entry.libName, entry.commit);
      markAffected(entry.libName, entry.commit);
      entry.size = action.measuredBytes;
      continue;
    }

    if (action.kind === 'remove-missing-record') {
      for (const storeKey of action.storeKeys) {
        const entry = draft.stores[storeKey];
        if (entry) {
          assertCommitIsSupported(entry.libName, entry.commit);
          markAffected(entry.libName, entry.commit);
        }
      }
      for (const storeKey of action.storeKeys) delete draft.stores[storeKey];
      if (action.libraryKey) delete draft.libraries[action.libraryKey];
      continue;
    }

    assertCommitIsSupported(action.mergedEntry.libName, action.mergedEntry.commit);
    markAffected(action.mergedEntry.libName, action.mergedEntry.commit);
    draft.stores[action.canonicalStoreKey] = structuredClone(action.mergedEntry);
    for (const storeKey of action.removedStoreKeys) delete draft.stores[storeKey];
  }

  for (const libraryKey of affectedLibraries) {
    const existing = draft.libraries[libraryKey];
    if (!existing) continue;
    const derived = deriveLibraryInfoFromStores(
      Object.values(draft.stores),
      { ...existing, lastAccess: existing.lastAccess },
      existing
    );
    if (derived) draft.libraries[libraryKey] = derived;
    else delete draft.libraries[libraryKey];
    debug(
      `[space] 校准库级登记协调: key=${libraryKey}, ` +
      `platforms=${derived?.platforms.join(',') || 'none'}, ` +
      `isGeneral=${derived?.isGeneral ?? 'none'}, size=${derived?.size ?? 'none'}`
    );
  }
}

function buildUnregisteredSelections(plan: SpaceCalibrationPlan): CleanupSelection[] {
  const grouped = new Map<string, CleanupSelection>();
  for (const target of plan.unregistered.targets) {
    if (target.referenceStatus !== 'unreferenced') continue;
    const key = JSON.stringify([target.id.libName, target.id.commit]);
    const existing = grouped.get(key);
    if (existing && existing.platforms !== 'all') {
      existing.platforms.push(target.platform);
      continue;
    }
    grouped.set(key, { id: target.id, platforms: [target.platform] });
  }
  return [...grouped.values()];
}

async function validateUnregisteredGroup(
  registry: RegistryManager,
  storePath: string,
  group: CleanupGroupPlan
): Promise<void> {
  if (group.deleteKind !== 'platform' || !group.platform || !group.targetPath) {
    throw new Error('校准未登记内容只能按明确的平台目录删除');
  }
  const segment = await revalidateUnregisteredPlatform(
    registry,
    storePath,
    group.id,
    group.platform
  );
  const samePath = segment?.physicalPath === group.targetPath;
  const sameCapacity = segment?.measured?.bytes === group.expectedRelease.bytes;
  const confirmedUnreferenced =
    segment?.state === 'unregistered' &&
    segment.referenceStatus === 'unreferenced' &&
    segment.projectRefs.length === 0 &&
    segment.referenceWarnings.length === 0;
  debug(
    `[space] 校准删除前验证: lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform}, target=${group.targetPath}, state=${segment?.state ?? 'missing'}, reference=${segment?.referenceStatus ?? 'unknown'}, projects=${segment?.projectRefs.join(',') || 'none'}, warnings=${segment?.referenceWarnings.join(' | ') || 'none'}, measured=${segment?.measured?.bytes ?? 'unknown'}, expected=${group.expectedRelease.bytes}, samePath=${samePath}, sameCapacity=${sameCapacity}`
  );
  if (!samePath || !sameCapacity || !confirmedUnreferenced) {
    throw new Error(
      `未登记平台在删除前发生变化，已保留: ${group.id.libName}/${group.id.commit}/${group.platform}`
    );
  }
}

export class CalibrationExecutor {
  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly cleanupExecutor = new CleanupExecutor(registry, storePath)
  ) {}

  /**
   * 调用方必须持有全局锁。执行前重新审计，任何目录、容量或引用变化都会使原计划失效。
   */
  async execute(
    plan: SpaceCalibrationPlan,
    options: {
      deleteUnregistered: boolean;
      onProgress?: (
        stage: 'validate-plan' | 'verify-result',
        progress: SpaceSnapshotProgress
      ) => void;
    }
  ): Promise<CalibrationExecutionResult> {
    debug(
      `[space] 校准执行开始: plan=${plan.id}, snapshot=${plan.snapshotId}, metadataActions=${plan.actions.length}, unregisteredChoice=${options.deleteUnregistered ? 'delete-unreferenced' : 'keep'}`
    );
    const currentSnapshot = await buildStoreSpaceSnapshot(this.registry, this.storePath, {
      mode: 'audit',
      onProgress: (progress) => options.onProgress?.('validate-plan', progress),
    });
    const currentPlan = buildCalibrationPlan(currentSnapshot);
    if (calibrationPlanSignature(currentPlan) !== calibrationPlanSignature(plan)) {
      debug(
        `[space] 校准计划失效: plan=${plan.id}, originalSnapshot=${plan.snapshotId}, currentSnapshot=${currentSnapshot.id}`
      );
      throw new Error('扫描后 Store 目录、容量或项目引用发生变化，请重新运行 td calibrate');
    }

    for (const action of currentPlan.actions) {
      if (action.kind === 'refresh-size') {
        debug(
          `[space] 校准登记容量: key=${action.storeKey}, previous=${action.previousBytes}, measured=${action.measuredBytes}`
        );
      } else if (action.kind === 'remove-missing-record') {
        debug(
          `[space] 校准缺失登记: keys=${action.storeKeys.join(',')}, registered=${action.registeredBytes}, libraryKey=${action.libraryKey ?? 'keep'}`
        );
      } else {
        debug(
          `[space] 校准重复共享: canonical=${action.canonicalStoreKey}, removed=${action.removedStoreKeys.join(',') || 'none'}, projects=${action.mergedEntry.usedBy.join(',') || 'none'}, measured=${action.mergedEntry.size}`
        );
      }
    }

    if (currentPlan.actions.length > 0) {
      try {
        await this.registry.mutateAtomically((draft) => applyMetadataActions(draft, currentPlan));
        debug(`[space] 校准登记保存完成: plan=${plan.id}, actions=${currentPlan.actions.length}`);
      } catch (err) {
        debug(
          `[space] 校准登记保存失败: plan=${plan.id}, actions=${currentPlan.actions.length}, error=${(err as Error).message}`
        );
        throw err;
      }
    }

    let cleanup: CalibrationExecutionResult['cleanup'];
    if (options.deleteUnregistered) {
      const selections = buildUnregisteredSelections(currentPlan);
      if (selections.length > 0) {
        const cleanupPlan = buildCleanupPlan(
          {
            reason: 'repair',
            selections,
            requireUnreferenced: true,
            preservePlatformBoundaries: true,
          },
          currentSnapshot
        );
        debug(
          `[space] 校准未登记平台清理计划: calibrationPlan=${plan.id}, cleanupPlan=${cleanupPlan.id}, targets=${cleanupPlan.groups.length}, expected=${cleanupPlan.expectedRelease.bytes}`
        );
        cleanup = await this.cleanupExecutor.execute(cleanupPlan, {
          validateGroup: (group) => validateUnregisteredGroup(this.registry, this.storePath, group),
        });
        info(
          `[space] 校准未登记平台清理完成: plan=${cleanupPlan.id}, status=${cleanup.status}, succeeded=${cleanup.succeeded.length}, failed=${cleanup.failed.length}, released=${cleanup.released.bytes}`
        );
      }
    }

    const finalSnapshot = await buildStoreSpaceSnapshot(this.registry, this.storePath, {
      mode: 'audit',
      onProgress: (progress) => options.onProgress?.('verify-result', progress),
    });
    debug(
      `[space] 校准执行完成: plan=${plan.id}, finalSnapshot=${finalSnapshot.id}, issues=${finalSnapshot.issues.length}, difference=${finalSnapshot.totals.differenceBytes}, metadataActions=${currentPlan.actions.length}, cleanupStatus=${cleanup?.status ?? 'skipped'}`
    );
    return {
      planId: plan.id,
      metadataActionCount: currentPlan.actions.length,
      cleanup,
      finalSnapshot,
    };
  }
}
