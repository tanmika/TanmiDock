import crypto from 'crypto';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from '../platform.js';
import { hasUnknownIntegrityVersion } from '../store-integrity.js';
import { isPathInsideStore } from './meter.js';
import { createSpaceAmount } from './types.js';
import type {
  BuildCleanupPlanRequest,
  CleanupGroupPlan,
  CleanupPlan,
  SpaceAmount,
  StoreCommitSpace,
  StoreSegmentSpace,
  StoreSpaceSnapshot,
} from './types.js';

function sameCommit(commit: StoreCommitSpace, id: { libName: string; commit: string }): boolean {
  return commit.id.libName === id.libName && commit.id.commit === id.commit;
}

export function combineAmounts(amounts: SpaceAmount[]): SpaceAmount {
  const bytes = amounts.reduce((sum, amount) => sum + amount.bytes, 0);
  const quality = amounts.some((amount) => amount.quality === 'partial')
    ? 'partial'
    : amounts.some((amount) => amount.quality !== 'exact')
      ? 'approximate'
      : 'exact';
  const basis = amounts.every((amount) => amount.basis === 'allocated') ? 'allocated' : 'logical';
  return createSpaceAmount(bytes, basis, quality);
}

function selectedPlatformSegments(
  commit: StoreCommitSpace,
  platforms: string[] | 'all'
): StoreSegmentSpace[] {
  if (commit.layout === 'general') {
    return platforms === 'all' || platforms.includes(GENERAL_PLATFORM)
      ? commit.segments.filter((segment) => segment.kind === 'shared')
      : [];
  }
  const platformSet = platforms === 'all' ? null : new Set(platforms);
  return commit.segments.filter(
    (segment) => segment.kind === 'platform' && (!platformSet || platformSet.has(segment.platform!))
  );
}

function measurementUnavailable(amount: SpaceAmount | undefined): boolean {
  return !amount || amount.quality === 'partial';
}

function measurementWarning(
  commit: StoreCommitSpace,
  segment?: StoreSegmentSpace
): string {
  const platform = segment?.platform ?? (segment?.kind === 'shared' ? SHARED_PLATFORM : 'all');
  const reason = segment?.measured?.reason ?? commit.measured?.reason ?? '测量未完成';
  return `${commit.id.libName}/${commit.id.commit}/${platform} 空间测量未完成，已跳过；reason=${reason}`;
}

function protectedReferenceWarning(commit: StoreCommitSpace, segment: StoreSegmentSpace): string {
  const platform = segment.platform ?? SHARED_PLATFORM;
  const evidence = segment.referenceEvidence
    .filter((item) => segment.projectRefs.includes(item.projectHash))
    .map(
      (item) =>
        `${item.source}:project=${item.projectHash}${item.path ? `:path=${item.path}` : ''}`
    )
    .join(',');
  if (segment.referenceStatus === 'uncertain') {
    return (
      `${commit.id.libName}/${commit.id.commit}/${platform} 引用状态无法确认，已跳过；` +
      `warnings=${segment.referenceWarnings.join(' | ') || 'unknown'}`
    );
  }
  return `${commit.id.libName}/${commit.id.commit}/${platform} 仍被项目引用，已跳过；` +
    `projects=${segment.projectRefs.join(',')}; evidence=${evidence || 'registry'}`;
}

function buildCommitGroup(
  snapshot: StoreSpaceSnapshot,
  commit: StoreCommitSpace,
  requireUnreferenced: boolean
): CleanupGroupPlan {
  if (!isPathInsideStore(snapshot.storePath, commit.commitPath)) {
    throw new Error(`清理目标超出 Store 目录: ${commit.commitPath}`);
  }
  const expectedRelease =
    commit.measured ?? createSpaceAmount(0, 'recorded', 'partial', '目标版本未测量');
  return {
    id: commit.id,
    deleteKind: commit.measured?.reason === '目录不存在' ? 'registry-only' : 'commit',
    ...(commit.measured?.reason === '目录不存在' ? {} : { targetPath: commit.commitPath }),
    storeKeys: commit.segments.flatMap((segment) => segment.registryKeys),
    libraryKey: `${commit.id.libName}:${commit.id.commit}`,
    expectedRelease,
    requireUnreferenced,
    preconditions: [
      { kind: 'inside-store', description: '目标必须位于当前 Store 目录内' },
      { kind: 'snapshot-path', description: '执行时目标目录必须与计划一致' },
      ...(requireUnreferenced
        ? [{ kind: 'unreferenced' as const, description: '执行时仍需保持无引用' }]
        : []),
    ],
  };
}

function buildSegmentGroup(
  snapshot: StoreSpaceSnapshot,
  commit: StoreCommitSpace,
  segment: StoreSegmentSpace,
  requireUnreferenced: boolean
): CleanupGroupPlan {
  if (!isPathInsideStore(snapshot.storePath, segment.physicalPath)) {
    throw new Error(`清理目标超出 Store 目录: ${segment.physicalPath}`);
  }
  return {
    id: commit.id,
    deleteKind:
      segment.measured?.reason === '目录不存在'
        ? 'registry-only'
        : segment.kind === 'shared'
          ? 'shared'
          : 'platform',
    platform:
      segment.kind === 'shared'
        ? commit.layout === 'general'
          ? GENERAL_PLATFORM
          : SHARED_PLATFORM
        : segment.platform,
    ...(segment.measured?.reason === '目录不存在' ? {} : { targetPath: segment.physicalPath }),
    storeKeys: segment.registryKeys,
    expectedRelease:
      segment.measured ?? createSpaceAmount(0, 'recorded', 'partial', '目标平台未测量'),
    requireUnreferenced,
    preconditions: [
      { kind: 'inside-store', description: '目标必须位于当前 Store 目录内' },
      { kind: 'snapshot-path', description: '执行时目标目录必须与计划一致' },
      ...(requireUnreferenced
        ? [{ kind: 'unreferenced' as const, description: '执行时仍需保持无引用' }]
        : []),
    ],
  };
}

export function buildCleanupPlan(
  request: BuildCleanupPlanRequest,
  snapshot: StoreSpaceSnapshot
): CleanupPlan {
  if (snapshot.mode !== 'targeted' && snapshot.mode !== 'audit') {
    throw new Error('清理计划需要 targeted 或 audit 空间快照');
  }
  const groups: CleanupGroupPlan[] = [];
  let protectedByReference = 0;
  const warnings: string[] = [];
  for (const selection of request.selections) {
    const commit = snapshot.commits.find((item) => sameCommit(item, selection.id));
    if (!commit) throw new Error(`找不到清理目标: ${selection.id.libName}/${selection.id.commit}`);
    const unknownIntegrityEntries = commit.segments
      .flatMap((segment) => segment.entries)
      .filter(hasUnknownIntegrityVersion);
    const canRemoveUnknownIntegrity =
      request.reason === 'reset' && request.allowUnknownIntegrityVersion === true;
    if (unknownIntegrityEntries.length > 0 && !canRemoveUnknownIntegrity) {
      warnings.push(
        `${commit.id.libName}/${commit.id.commit.slice(0, 8)} 使用未知完整性版本，` +
        `整个库版本已保留；entries=${unknownIntegrityEntries
          .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
          .join(',')}`
      );
      continue;
    }
    if (commit.segments.length === 0) {
      if (measurementUnavailable(commit.measured)) {
        warnings.push(measurementWarning(commit));
        continue;
      }
      if (commit.unknownChildren.length > 0 && !request.allowUnknownContent) {
        warnings.push(
          `${commit.id.libName}/${commit.id.commit.slice(0, 8)} 只有未登记内容，自动清理已跳过`
        );
        continue;
      }
      groups.push(buildCommitGroup(snapshot, commit, request.requireUnreferenced));
      continue;
    }
    let selected = selectedPlatformSegments(commit, selection.platforms);
    if (selected.length === 0 && commit.segments.length > 0) continue;

    const platformSegments = commit.segments.filter((segment) => segment.kind === 'platform');
    const requestedWholeCommit =
      commit.layout === 'general' ||
      (platformSegments.length > 0 && selected.length === platformSegments.length);
    if (selection.includeShared && !requestedWholeCommit) {
      throw new Error('shared 段只能与整版本平台选择一起清理');
    }
    const sharedSegment = commit.segments.find((segment) => segment.kind === 'shared');
    if (selection.includeShared && sharedSegment && !selected.includes(sharedSegment)) {
      selected.push(sharedSegment);
    }
    const unmeasuredSegments = selected.filter((segment) =>
      measurementUnavailable(segment.measured)
    );
    warnings.push(...unmeasuredSegments.map((segment) => measurementWarning(commit, segment)));
    if (requestedWholeCommit) {
      const unselectedUnmeasuredSegments = commit.segments.filter(
        (segment) =>
          !selected.includes(segment) && measurementUnavailable(segment.measured)
      );
      warnings.push(
        ...unselectedUnmeasuredSegments.map((segment) => measurementWarning(commit, segment))
      );
    }
    selected = selected.filter((segment) => !measurementUnavailable(segment.measured));
    if (request.requireUnreferenced) {
      const protectedSegments = selected.filter(
        (segment) => segment.referenceStatus !== 'unreferenced'
      );
      warnings.push(
        ...protectedSegments.map((segment) => protectedReferenceWarning(commit, segment))
      );
      if (request.reason === 'repair' && protectedSegments.length) {
        protectedByReference += selection.platforms === 'all' ? 1 : protectedSegments.length;
        warnings.push(`${commit.id.libName}/${commit.id.commit.slice(0, 8)} 请在引用项目中运行 td link 修复缓存`);
        // 共享内容损坏时，单独移除其余平台既无法修复共享目录，也会丢失健康的平台内容。
        if (selection.includeShared) continue;
      }
      selected = selected.filter((segment) => segment.referenceStatus === 'unreferenced');
    }
    if (selected.length === 0) continue;
    const selectedPlatformCount = selected.filter((segment) => segment.kind === 'platform').length;
    const selectsWholeCommit =
      commit.layout === 'general' ||
      (platformSegments.length > 0 && selectedPlatformCount === platformSegments.length);
    if (
      selectsWholeCommit &&
      !measurementUnavailable(commit.measured) &&
      commit.segments.every((segment) => !measurementUnavailable(segment.measured)) &&
      commit.unknownChildren.length === 0 &&
      !request.preservePlatformBoundaries
    ) {
      groups.push(buildCommitGroup(snapshot, commit, request.requireUnreferenced));
      continue;
    }
    if (
      selectsWholeCommit &&
      (commit.unknownChildren.length > 0 ||
        measurementUnavailable(commit.measured) ||
        commit.segments.some((segment) => measurementUnavailable(segment.measured)))
    ) {
      if (measurementUnavailable(commit.measured)) {
        warnings.push(measurementWarning(commit));
      }
      warnings.push(
        `${commit.id.libName}/${commit.id.commit.slice(0, 8)} 无法安全执行整版本删除，保留 shared 与未登记内容`
      );
      if (
        request.allowUnknownContent &&
        !measurementUnavailable(commit.measured) &&
        commit.segments.every((segment) => !measurementUnavailable(segment.measured)) &&
        !request.preservePlatformBoundaries
      ) {
        groups.push(buildCommitGroup(snapshot, commit, request.requireUnreferenced));
        continue;
      }
    }
    const segmentGroups = selected.map((segment) =>
      buildSegmentGroup(snapshot, commit, segment, request.requireUnreferenced)
    );
    groups.push(...segmentGroups);
  }
  return {
    id: crypto.randomBytes(8).toString('hex'),
    storePath: snapshot.storePath,
    reason: request.reason,
    allowUnknownIntegrityVersion:
      request.reason === 'reset' && request.allowUnknownIntegrityVersion === true,
    createdAt: Date.now(),
    groups,
    ...(protectedByReference ? { protectedByReference } : {}),
    expectedRelease: combineAmounts(groups.map((group) => group.expectedRelease)),
    warnings,
  };
}

export function selectHalfByAge(
  candidates: Array<{
    selection: { id: StoreCommitSpace['id']; platforms: string[] };
    bytes: number;
    timestamp: number;
  }>
): Array<{ id: StoreCommitSpace['id']; platforms: string[] }> {
  const target = candidates.reduce((sum, item) => sum + item.bytes, 0) / 2;
  const sorted = [...candidates].sort((a, b) => a.timestamp - b.timestamp);
  const selected: Array<{ id: StoreCommitSpace['id']; platforms: string[] }> = [];
  let accumulated = 0;
  for (const candidate of sorted) {
    selected.push(candidate.selection);
    accumulated += candidate.bytes;
    if (accumulated >= target) break;
  }
  return selected;
}
