import crypto from 'crypto';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from '../platform.js';
import type { StoreEntry } from '../../types/index.js';
import { hasUnknownIntegrityVersion } from '../store-integrity.js';
import type {
  CalibrationAction,
  CalibrationUnregisteredTarget,
  MergeDuplicateSharedAction,
  SpaceCalibrationPlan,
  StoreCommitSpace,
  StoreSegmentSpace,
  StoreSpaceSnapshot,
} from './types.js';

function storeKey(entry: StoreEntry): string {
  return `${entry.libName}:${entry.commit}:${entry.platform}`;
}

function buildMergedSharedAction(
  commit: StoreCommitSpace,
  segment: StoreSegmentSpace
): MergeDuplicateSharedAction {
  const canonicalPlatform = commit.layout === 'platformed' ? SHARED_PLATFORM : GENERAL_PLATFORM;
  const canonical =
    segment.entries.find((entry) => entry.platform === canonicalPlatform) ?? segment.entries[0];
  const projectRefs = [
    ...new Set([...segment.entries.flatMap((entry) => entry.usedBy), ...segment.projectRefs]),
  ].sort();
  const mergedEntry: StoreEntry = {
    ...canonical,
    platform: canonicalPlatform,
    size: segment.measured?.bytes ?? segment.registered?.bytes ?? canonical.size,
    usedBy: projectRefs,
    createdAt: segment.entries.map((entry) => entry.createdAt).sort()[0] ?? canonical.createdAt,
    lastAccess:
      segment.entries
        .map((entry) => entry.lastAccess)
        .sort()
        .at(-1) ?? canonical.lastAccess,
  };
  if (projectRefs.length > 0) delete mergedEntry.unlinkedAt;
  else {
    const latestUnlinkedAt = Math.max(...segment.entries.map((entry) => entry.unlinkedAt ?? 0));
    if (latestUnlinkedAt > 0) mergedEntry.unlinkedAt = latestUnlinkedAt;
  }

  const canonicalStoreKey = `${commit.id.libName}:${commit.id.commit}:${canonicalPlatform}`;
  return {
    kind: 'merge-duplicate-shared',
    canonicalStoreKey,
    removedStoreKeys: segment.entries
      .map(storeKey)
      .filter((key) => key !== canonicalStoreKey)
      .sort(),
    mergedEntry,
  };
}

function buildCommitActions(commit: StoreCommitSpace): CalibrationAction[] {
  const actions: CalibrationAction[] = [];
  const registeredSegments = commit.segments.filter((segment) => segment.registryKeys.length > 0);
  const missingSegments = registeredSegments.filter((segment) => segment.state === 'missing');
  const missingKeys = new Set(missingSegments.flatMap((segment) => segment.registryKeys));
  const allRegisteredKeys = registeredSegments.flatMap((segment) => segment.registryKeys);

  if (missingKeys.size > 0) {
    actions.push({
      kind: 'remove-missing-record',
      storeKeys: [...missingKeys].sort(),
      registeredBytes: missingSegments.reduce(
        (total, segment) => total + segment.entries.reduce((sum, entry) => sum + entry.size, 0),
        0
      ),
      ...(missingKeys.size === allRegisteredKeys.length && commit.libraryRecordPresent
        ? { libraryKey: `${commit.id.libName}:${commit.id.commit}` }
        : {}),
    });
  }

  for (const segment of registeredSegments) {
    if (segment.state === 'missing') continue;
    const isDuplicateShared = segment.kind === 'shared' && segment.entries.length > 1;
    if (isDuplicateShared) {
      actions.push(buildMergedSharedAction(commit, segment));
      continue;
    }
    if (segment.state !== 'changed' || !segment.measured) continue;
    for (const entry of segment.entries) {
      actions.push({
        kind: 'refresh-size',
        storeKey: storeKey(entry),
        previousBytes: entry.size,
        measuredBytes: segment.measured.bytes,
      });
    }
  }
  return actions;
}

function buildUnregisteredTargets(snapshot: StoreSpaceSnapshot): CalibrationUnregisteredTarget[] {
  return snapshot.commits
    .filter((commit) => !commit.segments.some((segment) =>
      segment.entries.some(hasUnknownIntegrityVersion)
    ))
    .flatMap((commit) =>
      commit.segments
        .filter(
          (segment) =>
            segment.kind === 'platform' &&
            segment.state === 'unregistered' &&
            segment.measured != null
        )
        .map((segment) => ({
          id: commit.id,
          platform: segment.platform!,
          physicalPath: segment.physicalPath,
          measured: segment.measured!,
          referenceStatus: segment.referenceStatus,
          projectRefs: [...segment.projectRefs].sort(),
          referenceWarnings: [...segment.referenceWarnings].sort(),
        }))
    )
    .sort((a, b) =>
      `${a.id.libName}\0${a.id.commit}\0${a.platform}`.localeCompare(
        `${b.id.libName}\0${b.id.commit}\0${b.platform}`
      )
    );
}

export function buildCalibrationPlan(snapshot: StoreSpaceSnapshot): SpaceCalibrationPlan {
  if (snapshot.mode !== 'audit') throw new Error('空间校准需要 audit 快照');
  const protectedIntegrity = snapshot.commits.flatMap((commit) => {
    const entries = commit.segments
      .flatMap((segment) => segment.entries)
      .filter(hasUnknownIntegrityVersion)
      .map((entry) => ({
        platform: entry.platform,
        integrityVersion: entry.integrityVersion,
      }));
    return entries.length > 0 ? [{
      id: { libName: commit.id.libName, commit: commit.id.commit },
      entries,
    }] : [];
  });
  const protectedKeys = new Set(
    protectedIntegrity.map((item) => JSON.stringify([item.id.libName, item.id.commit]))
  );
  const actions = snapshot.commits
    .filter((commit) => !protectedKeys.has(JSON.stringify([commit.id.libName, commit.id.commit])))
    .flatMap(buildCommitActions);
  const targets = buildUnregisteredTargets(snapshot);
  const deletable = targets.filter((target) => target.referenceStatus === 'unreferenced');
  const refreshActions = actions.filter((action) => action.kind === 'refresh-size');
  const missingActions = actions.filter((action) => action.kind === 'remove-missing-record');
  const duplicateActions = actions.filter((action) => action.kind === 'merge-duplicate-shared');

  return {
    id: crypto.randomBytes(8).toString('hex'),
    snapshotId: snapshot.id,
    createdAt: Date.now(),
    actions,
    protectedIntegrity,
    unregistered: {
      targets,
      totalCount: targets.length,
      totalBytes: targets.reduce((sum, target) => sum + target.measured.bytes, 0),
      deletableCount: deletable.length,
      deletableBytes: deletable.reduce((sum, target) => sum + target.measured.bytes, 0),
      protectedCount: targets.length - deletable.length,
    },
    summary: {
      changedCount: refreshActions.length,
      changedDifferenceBytes: refreshActions.reduce(
        (sum, action) => sum + action.measuredBytes - action.previousBytes,
        0
      ),
      missingCount: missingActions.reduce((sum, action) => sum + action.storeKeys.length, 0),
      missingRegisteredBytes: missingActions.reduce(
        (sum, action) => sum + action.registeredBytes,
        0
      ),
      duplicateSharedCount: duplicateActions.length,
      ignoredArtifactCount: snapshot.ignoredArtifacts.length,
    },
  };
}

function comparableAction(action: CalibrationAction): unknown {
  if (action.kind === 'merge-duplicate-shared') {
    return {
      ...action,
      mergedEntry: {
        ...action.mergedEntry,
        usedBy: [...action.mergedEntry.usedBy].sort(),
      },
    };
  }
  return action;
}

function comparableUnregisteredTarget(target: CalibrationUnregisteredTarget): unknown {
  return {
    id: target.id,
    platform: target.platform,
    physicalPath: target.physicalPath,
    measuredBytes: target.measured.bytes,
    measuredBasis: target.measured.basis,
    measuredQuality: target.measured.quality,
    measuredReason: target.measured.reason,
    referenceStatus: target.referenceStatus,
    projectRefs: [...target.projectRefs].sort(),
    referenceWarnings: [...target.referenceWarnings].sort(),
  };
}

function findItemsOutsideAuthorizedScope<T>(
  authorized: T[],
  current: T[],
  signature: (item: T) => string
): T[] {
  const remaining = new Map<string, number>();
  for (const item of authorized) {
    const key = signature(item);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }

  const outside: T[] = [];
  for (const item of current) {
    const key = signature(item);
    const count = remaining.get(key) ?? 0;
    if (count === 0) outside.push(item);
    else remaining.set(key, count - 1);
  }
  return outside;
}

export interface CalibrationPlanScopeComparison {
  allowed: boolean;
  unauthorizedActions: CalibrationAction[];
  unauthorizedTargets: CalibrationUnregisteredTarget[];
}

/**
 * 检查重新扫描后的计划是否仍处于用户确认的范围内。
 * 已确认项目可以因并发变化而减少；新增项目或任一关键属性变化都需要重新确认。
 */
export function compareCalibrationPlanScope(
  authorized: SpaceCalibrationPlan,
  current: SpaceCalibrationPlan,
  options: { includeUnregisteredTargets: boolean }
): CalibrationPlanScopeComparison {
  const unauthorizedActions = findItemsOutsideAuthorizedScope(
    authorized.actions,
    current.actions,
    (action) => JSON.stringify(comparableAction(action))
  );
  const unauthorizedTargets = options.includeUnregisteredTargets
    ? findItemsOutsideAuthorizedScope(
        authorized.unregistered.targets,
        current.unregistered.targets,
        (target) => JSON.stringify(comparableUnregisteredTarget(target))
      )
    : [];
  return {
    allowed: unauthorizedActions.length === 0 && unauthorizedTargets.length === 0,
    unauthorizedActions,
    unauthorizedTargets,
  };
}

/** 用于执行前确认目录、容量和引用状态没有在交互期间发生变化。 */
export function calibrationPlanSignature(plan: SpaceCalibrationPlan): string {
  return JSON.stringify({
    actions: plan.actions.map(comparableAction),
    protectedIntegrity: plan.protectedIntegrity.map((item) => ({
      id: item.id,
      entries: item.entries.map((entry) => ({ ...entry })).sort((a, b) =>
        a.platform.localeCompare(b.platform)
      ),
    })),
    unregistered: plan.unregistered.targets.map(comparableUnregisteredTarget),
    ignoredArtifactCount: plan.summary.ignoredArtifactCount,
  });
}
