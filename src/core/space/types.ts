import type { StoreEntry } from '../../types/index.js';

export type SpaceBasis = 'allocated' | 'logical' | 'recorded' | 'estimated';
export type SpaceQuality = 'exact' | 'approximate' | 'partial' | 'stale';

export interface SpaceAmount {
  bytes: number;
  basis: SpaceBasis;
  quality: SpaceQuality;
  observedAt: number;
  capturedAt?: number;
  reason?: string;
}

export interface StoreCommitId {
  libName: string;
  commit: string;
}

export type StoreLayout = 'platformed' | 'general' | 'unknown';
export type SegmentState = 'consistent' | 'unregistered' | 'missing' | 'changed';
export type CommitState = SegmentState | 'partial';
export type SegmentReferenceStatus = 'referenced' | 'unreferenced' | 'uncertain';

export interface SegmentReferenceEvidence {
  source: 'store-entry' | 'project-dependency' | 'symbolic-link';
  projectHash: string;
  path?: string;
}

export interface StoreSegmentSpace {
  kind: 'platform' | 'shared';
  platform?: string;
  physicalPath: string;
  registryKeys: string[];
  entries: StoreEntry[];
  registered?: SpaceAmount;
  measured?: SpaceAmount;
  projectRefs: string[];
  referenceStatus: SegmentReferenceStatus;
  referenceEvidence: SegmentReferenceEvidence[];
  referenceWarnings: string[];
  unlinkedAt?: number;
  createdAt?: string;
  state: SegmentState;
}

export interface StoreCommitSpace {
  id: StoreCommitId;
  layout: StoreLayout;
  commitPath: string;
  segments: StoreSegmentSpace[];
  libraryRecordPresent: boolean;
  measured?: SpaceAmount;
  unknownChildren: string[];
  state: CommitState;
}

export type SpaceIssueKind =
  | 'unregistered'
  | 'missing'
  | 'changed'
  | 'duplicate-record'
  | 'reference-mismatch'
  | 'unknown-content'
  | 'measurement-failed'
  | 'recovery-log';

export interface SpaceIssue {
  kind: SpaceIssueKind;
  id: StoreCommitId;
  platform?: string;
  /** 仅 reference-mismatch 使用，用于限定用户确认后的引用修复目标。 */
  projectHash?: string;
  /** 仅 reference-mismatch 使用，指向发现真实链接的项目路径。 */
  evidencePath?: string;
  message: string;
  registeredBytes?: number;
  measuredBytes?: number;
}

export interface ProjectReferenceRepairTarget {
  id: StoreCommitId;
  platform: string;
  projectHash: string;
  evidencePath: string;
}

export interface StoreSpaceTotals {
  physical: SpaceAmount;
  registered: SpaceAmount;
  differenceBytes: number;
  reclaimable: SpaceAmount;
}

export interface StoreSpaceSnapshot {
  id: string;
  storePath: string;
  mode: 'summary' | 'targeted' | 'audit';
  createdAt: number;
  commits: StoreCommitSpace[];
  totals: StoreSpaceTotals;
  issues: SpaceIssue[];
  ignoredArtifacts: Array<{
    kind: 'ds-store';
    physicalPath: string;
  }>;
}

/** Store 快照扫描进度。命令层可据此展示进度，空间模块不直接操作终端。 */
export interface SpaceSnapshotProgress {
  phase: 'inspect-commits' | 'measure-store' | 'completed';
  completedCommits: number;
  totalCommits: number;
  current?: StoreCommitId;
}

export interface ProjectSpaceReport {
  projectHash: string;
  total: SpaceAmount;
  platformBytes: number;
  sharedBytes: number;
  segmentCount: number;
  missingSegments: string[];
}

export interface SharingSpaceReport {
  actual: SpaceAmount;
  theoretical: SpaceAmount;
  saved: SpaceAmount;
}

export interface MeasureOptions {
  preferredBasis: 'allocated' | 'logical';
  symlinkPolicy: 'preserve' | 'follow';
  timeoutMs?: number;
}

export interface CleanupCandidatePlatform {
  platform: string;
  storeKey: string;
  registeredBytes: number;
  referencedBy: string[];
  referenceStatus: SegmentReferenceStatus;
  unlinkedAt?: number;
  createdAt?: string;
}

export interface CleanupCandidate {
  id: StoreCommitId;
  layout: StoreLayout;
  platforms: CleanupCandidatePlatform[];
  sharedBytes: number;
  registeredBytes: number;
  unknownChildren: string[];
  libraryRecordPresent: boolean;
  state: CommitState;
}

export type CleanupReason =
  | 'unreferenced'
  | 'unused'
  | 'capacity'
  | 'manual'
  | 'reset'
  | 'unlink'
  | 'repair';

export interface CleanupSelection {
  id: StoreCommitId;
  platforms: string[] | 'all';
  /** 共享内容损坏时显式选择 shared 段；仅允许与整版本平台选择一起使用。 */
  includeShared?: boolean;
}

export interface BuildCleanupPlanRequest {
  reason: CleanupReason;
  selections: CleanupSelection[];
  requireUnreferenced: boolean;
  allowUnknownContent?: boolean;
  /** 仅 reset 的显式整版本重置可删除未知完整性版本。 */
  allowUnknownIntegrityVersion?: boolean;
  /** 保持所选平台的目录边界，不将全部平台自动提升为整版本删除。 */
  preservePlatformBoundaries?: boolean;
}

export interface CleanupPrecondition {
  kind: 'inside-store' | 'unreferenced' | 'snapshot-path';
  description: string;
}

export interface CleanupGroupPlan {
  id: StoreCommitId;
  deleteKind: 'commit' | 'platform' | 'shared' | 'registry-only';
  platform?: string;
  targetPath?: string;
  storeKeys: string[];
  libraryKey?: string;
  expectedRelease: SpaceAmount;
  requireUnreferenced: boolean;
  preconditions: CleanupPrecondition[];
}

export interface CleanupPlan {
  id: string;
  storePath: string;
  reason: CleanupReason;
  /** 仅 reset 在用户明确确认后可携带，用于执行和中断恢复时复核删除授权。 */
  allowUnknownIntegrityVersion: boolean;
  createdAt: number;
  groups: CleanupGroupPlan[];
  /** 修复时因其他项目引用而保留的目标数。 */
  protectedByReference?: number;
  expectedRelease: SpaceAmount;
  warnings: string[];
}

export interface CleanupGroupResult {
  id: StoreCommitId;
  platform?: string;
  released: SpaceAmount;
  removedStoreKeys: string[];
  removedLibraryKey?: string;
}

export interface CleanupGroupFailure {
  id: StoreCommitId;
  platform?: string;
  state: string;
  message: string;
}

export interface CleanupExecutionResult {
  planId: string;
  status: 'completed' | 'partial' | 'failed';
  released: SpaceAmount;
  succeeded: CleanupGroupResult[];
  failed: CleanupGroupFailure[];
}

/** 清理在文件操作已经开始后中断时保留的真实执行进度。 */
export interface CleanupInterruptedExecution {
  result: CleanupExecutionResult;
  /** 中断返回时当前进程内 Registry 相对磁盘状态的可确认结果。 */
  registryState: 'unchanged' | 'committed' | 'reloaded' | 'uncertain';
  interruption: {
    stage:
      | 'group-execution'
      | 'group-journal'
      | 'complete-journal'
      | 'recovery-group'
      | 'recovery-journal'
      | 'recovery-complete-journal';
    state: string;
    message: string;
    groupIndex?: number;
  };
  journalRetained: true;
  /** 恢复中断时记录本次调用已经确认完成的组，供调用方准确展示恢复进度。 */
  recovery?: {
    recoveredGroups: number;
    completedPlanIds: string[];
  };
}

export interface CleanupExecutionOptions {
  /** 在每个删除组真正移除文件前执行调用方的最新状态检查。 */
  validateGroup?: (group: CleanupGroupPlan) => Promise<void>;
}

export interface RefreshSizeAction {
  kind: 'refresh-size';
  storeKey: string;
  previousBytes: number;
  measuredBytes: number;
}

export interface RemoveMissingRecordAction {
  kind: 'remove-missing-record';
  storeKeys: string[];
  registeredBytes: number;
  libraryKey?: string;
}

export interface MergeDuplicateSharedAction {
  kind: 'merge-duplicate-shared';
  canonicalStoreKey: string;
  removedStoreKeys: string[];
  mergedEntry: StoreEntry;
}

export type CalibrationAction =
  | RefreshSizeAction
  | RemoveMissingRecordAction
  | MergeDuplicateSharedAction;

export interface CalibrationUnregisteredTarget {
  id: StoreCommitId;
  platform: string;
  physicalPath: string;
  measured: SpaceAmount;
  referenceStatus: SegmentReferenceStatus;
  projectRefs: string[];
  referenceWarnings: string[];
}

export interface SpaceCalibrationPlan {
  id: string;
  snapshotId: string;
  createdAt: number;
  actions: CalibrationAction[];
  /** 当前客户端无法理解其完整性记录，整个库版本保持只读。 */
  protectedIntegrity: Array<{
    id: StoreCommitId;
    entries: Array<{ platform: string; integrityVersion: number }>;
  }>;
  unregistered: {
    targets: CalibrationUnregisteredTarget[];
    totalCount: number;
    totalBytes: number;
    deletableCount: number;
    deletableBytes: number;
    protectedCount: number;
  };
  summary: {
    changedCount: number;
    changedDifferenceBytes: number;
    missingCount: number;
    missingRegisteredBytes: number;
    duplicateSharedCount: number;
    ignoredArtifactCount: number;
  };
}

export interface CalibrationExecutionResult {
  planId: string;
  metadataActionCount: number;
  cleanup?: CleanupExecutionResult;
  finalSnapshot: StoreSpaceSnapshot;
}

/** 校准发生异常时供协调层报告已经完成的登记和清理进度。 */
export interface CalibrationInterruptedExecution {
  planId: string;
  metadataActionCount: number;
  cleanup?: CleanupExecutionResult;
  cleanupInterruption?: CleanupInterruptedExecution['interruption'];
  cleanupRegistryState?: CleanupInterruptedExecution['registryState'];
  lastSnapshot: StoreSpaceSnapshot;
  finalSnapshot?: StoreSpaceSnapshot;
  journalRetained: boolean;
}

export interface SpaceEstimate {
  amount?: SpaceAmount;
  status: 'available' | 'unknown';
  evidence: string[];
  warnings: string[];
}

export function createSpaceAmount(
  bytes: number,
  basis: SpaceBasis,
  quality: SpaceQuality,
  reason?: string
): SpaceAmount {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new Error(`无效空间容量: ${bytes}`);
  }
  return {
    bytes: Math.floor(bytes),
    basis,
    quality,
    observedAt: Date.now(),
    ...(reason ? { reason } : {}),
  };
}
