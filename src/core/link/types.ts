import type {
  DependencyActionResult,
  DependencyDiagnostic,
  DependencyScopeAction,
  ProjectDependencyNode,
} from '../project-dependency-graph.js';
import type {
  DependencyRef,
  ImplicitStoreReference,
  ParsedDependency,
} from '../../types/index.js';
import type { DownloadResult, DownloadOptions } from '../codepac.js';
import type {
  AbsorbLocalResult,
  AbsorbProgressOptions,
  AbsorbResult,
  NestedAbsorbInfo,
} from '../store.js';
import type { GeneralImportResult } from '../store-import.js';
import type { IntegrityVersionState } from '../store-integrity.js';
import type { Transaction } from '../transaction.js';

export interface LinkProjectPlan {
  projectRoot: string;
  nodes: ProjectDependencyNode[];
  diagnostics: DependencyDiagnostic[];
  requestConflicts: DependencyDiagnostic[];
  deferredDiagnostics: DependencyDiagnostic[];
}

export interface LinkScopePlan {
  nodes: ProjectDependencyNode[];
  dependencies: ParsedDependency[];
  actions: DependencyScopeAction[];
  vars: Record<string, string>;
  configPaths: string[];
  diagnostics: DependencyDiagnostic[];
  errors: DependencyDiagnostic[];
}

export type LinkActionPlan = DependencyActionResult;

export interface LinkScopeStatistics {
  linked: number;
  relink: number;
  replace: number;
  absorb: number;
  missing: number;
  linkNew: number;
}

export interface LinkScopeCompletedResult {
  status: 'completed';
  linkedDeps: DependencyRef[];
  nestedLinkedDeps: DependencyRef[];
  implicitStoreReferences: ImplicitStoreReference[];
  downloadedLibs: string[];
  savedBytes: number;
  finalLinkPlatforms: string[];
  stats: LinkScopeStatistics;
}

export interface LinkScopeCancelledResult {
  status: 'cancelled';
  scopeName: string;
  stage: 'extra-platform-selection';
  reason: 'user-cancelled';
}

export type LinkScopeExecutionResult =
  | LinkScopeCompletedResult
  | LinkScopeCancelledResult;

/** 单次作用域执行期间累计的隐式 Store 引用；主作用域与嵌套 action 共用同一容器。 */
export interface ImplicitStoreReferenceAccumulatorEntry {
  owner: NonNullable<ImplicitStoreReference['owner']>;
  storeKeys: Set<string>;
}

export type ImplicitStoreReferenceAccumulator = Map<
  string,
  ImplicitStoreReferenceAccumulatorEntry
>;

/** 单个主项目或子模块作用域的固定业务阶段。 */
export type LinkScopeExecutionStage =
  | 'parsing-scope'
  | 'classifying-scope'
  | 'dry-run'
  | 'checking-download-capacity'
  | 'selecting-extra-platforms'
  | 'confirming-downloads'
  | 'processing-scope-dependencies'
  | 'downloading-missing-dependencies'
  | 'processing-nested-actions'
  | 'synchronizing-project-cache'
  | 'summarizing-real-registrations';

/** `--only` 之后配置快照不能更新的原因：选中的库或其余依赖没有按声明同步。 */
export type LinkOnlyUnsyncedReason =
  | 'selected-not-linked'
  | 'remainder-unknown'
  | 'declaration-error'
  | 'not-registered'
  | 'not-linked'
  | 'nested-cache-stale';

type ScopePresentationEvent<Action extends string, Fields = object> =
  Action extends unknown ? { kind: 'scope'; action: Action } & Fields : never;
type DependencyPresentationEvent<Action extends string, Fields = object> =
  Action extends unknown
    ? { kind: 'dependency'; action: Action; libName: string } & Fields
    : never;
type NestedPresentationEvent<Action extends string, Fields = object> =
  Action extends unknown
    ? { kind: 'nested-action'; action: Action; indent: string } & Fields
    : never;
type DryRunPresentationEvent<Action extends string, Fields = object> =
  Action extends unknown ? { kind: 'dry-run'; action: Action } & Fields : never;

type DependencyOverridePresentationFields = {
  libName: string;
  targetPath: string;
  previousCommit: string;
  previousConfigPath: string;
  currentCommit: string;
  currentConfigPath: string;
};

type LinkScopeEvent =
  | ScopePresentationEvent<'analysis-started', { scopeName: string; configPath: string }>
  | ScopePresentationEvent<'optional-config-resolved', {
      optionalConfigName: string;
      dependencyCount: number;
    }>
  | ScopePresentationEvent<'dependencies-found', {
      dependencyCount: number;
      platforms: string[];
    }>
  | ScopePresentationEvent<'legacy-integrity-plan', { libraries: string[]; projects: number; dryRun: boolean }>
  | ScopePresentationEvent<'legacy-integrity-deferred', {
      libName: string;
      commit: string;
      platforms: string[] | undefined;
    }>
  | ScopePresentationEvent<'download-capacity-unknown', { warnings: string[] }>
  | ScopePresentationEvent<'disk-space-unavailable'>
  | ScopePresentationEvent<'extra-platform-scan-failed', { reason: string }>
  | ScopePresentationEvent<'extra-platforms-found', { extraPlatforms: string[] }>
  | ScopePresentationEvent<'cancelled'>
  | ScopePresentationEvent<'download-plan-found', { dependencyCount: number }>
  | ScopePresentationEvent<'download-plan-item', {
      libName: string;
      commit: string;
      reason: string;
    }>
  | ScopePresentationEvent<'downloads-skipped'>
  | ScopePresentationEvent<'parallel-download-started', {
      requested: number;
      concurrency: number;
    }>
  | ScopePresentationEvent<'parallel-download-completed', {
      requested: number;
      succeeded: number;
      failed: number;
    }>
  | ScopePresentationEvent<'unavailable-list-started'>
  | ScopePresentationEvent<'unavailable-list-item', { libName: string; platforms: string[] }>
  | ScopePresentationEvent<'missing-download-disabled', { libName: string; commit: string }>
  | ScopePresentationEvent<'dependency-overridden', DependencyOverridePresentationFields>
  | ScopePresentationEvent<'nested-actions-found', { dependencyCount: number }>
  | ScopePresentationEvent<'only-cache-refreshed', { configPaths: string[] }>
  | ScopePresentationEvent<'only-cache-skipped', {
      unsynced: Array<{ name: string; reason: LinkOnlyUnsyncedReason }>;
    }>
  | ScopePresentationEvent<'section-break' | 'blank-line'>;

type LinkDependencyEvent =
  | DependencyPresentationEvent<'platform-layout-conversion-pending', {
      commit: string;
      platforms: string[];
    }>
  | DependencyPresentationEvent<'general-layout-conflict', { commit: string }>
  | DependencyPresentationEvent<
      | 'linked-supplemented'
      | 'relinked-supplemented'
      | 'relinked'
      | 'replaced-supplemented'
      | 'replaced'
      | 'absorbed-supplemented'
      | 'absorbed'
      | 'linked'
      | 'downloaded'
      | 'batch-existing-linked',
      { commit: string; platforms: string[] }
    >
  | DependencyPresentationEvent<
      | 'general-relinked'
      | 'general-linked'
      | 'local-analysis-started'
      | 'general-absorbed'
      | 'general-created'
      | 'downloaded-general',
      { commit: string }
    >
  | DependencyPresentationEvent<'platforms-skipped', {
      commit: string;
      requestedPlatforms: string[];
      availablePlatforms: string[];
    }>
  | DependencyPresentationEvent<'local-platforms-skipped', {
      commit: string;
      requestedPlatforms: string[];
      platforms: string[];
    }>
  | DependencyPresentationEvent<
      | 'download-started'
      | 'integrity-repair-failed'
      | 'download-filtered'
      | 'integrity-repaired'
      | 'supplement-disabled'
      | 'supplement-skipped'
      | 'supplement-started'
      | 'unavailable-recorded'
      | 'supplemented'
      | 'requested-platforms-skipped'
      | 'batch-download-started',
      { commit?: string; platforms: string[] }
    >
  | DependencyPresentationEvent<'reset-hint', { commit?: string }>
  | DependencyPresentationEvent<'unsupported-platforms', {
      commit: string;
      requestedPlatforms: string[];
      availablePlatforms: string[];
    }>
  | DependencyPresentationEvent<'local-commit-mismatch', {
      commit: string;
      actualCommit: string | undefined;
    }>
  | DependencyPresentationEvent<'local-unverified-absorbed' | 'local-unverified-download', {
      commit?: string;
    }>
  | DependencyPresentationEvent<'general-conversion-pending', {
      commit?: string;
      platforms?: string[];
    }>
  | DependencyPresentationEvent<
      'download-failed' | 'download-import-failed' | 'batch-download-failed',
      { commit?: string; error: unknown }
    >
  | DependencyPresentationEvent<'downloaded-no-platforms' | 'no-linkable-artifacts', {
      commit?: string;
      requestedPlatforms: string[];
    }>
  | DependencyPresentationEvent<'empty-directory-removed' | 'existing-link-started', {
      commit?: string;
    }>;

type LinkNestedActionEvent =
  | NestedPresentationEvent<'skipped-by-name', { actionName: string | undefined }>
  | NestedPresentationEvent<'missing-config', {
      actionName: string | undefined;
      configPath: string;
    }>
  | NestedPresentationEvent<'missing-config-hint', { configDir: string }>
  | NestedPresentationEvent<'started', {
      actionName: string | undefined;
      configPath: string;
      targetPath: string;
      libs: string[] | undefined;
    }>
  | NestedPresentationEvent<'empty', {
      actionName: string | undefined;
      configPath: string;
      libs: string[] | undefined;
    }>
  | NestedPresentationEvent<'dependencies-found', {
      actionName: string | undefined;
      dependencyCount: number;
      inheritedPlatforms: string[];
      effectivePlatforms: string[];
    }>
  | NestedPresentationEvent<'disabled-recursion', { actionName: string | undefined }>
  | NestedPresentationEvent<'dependency-overridden', DependencyOverridePresentationFields>
  | NestedPresentationEvent<
      | 'local-commit-matched'
      | 'local-unverified-absorbed'
      | 'local-unverified-download'
      | 'linked'
      | 'relink-required'
      | 'would-link'
      | 'linked-general'
      | 'general-conversion-pending'
      | 'download-started'
      | 'would-download'
      | 'downloaded-general'
      | 'reset-hint'
      | 'missing-download-disabled'
      | 'general-layout-conflict',
      { libName: string; commit: string }
    >
  | NestedPresentationEvent<'platform-download-failed', {
      libName: string;
      commit: string;
      error: unknown;
    }>
  | NestedPresentationEvent<'local-commit-mismatch', {
      libName: string;
      commit: string;
      actualCommit: string | undefined;
    }>
  | NestedPresentationEvent<
      | 'platforms-skipped'
      | 'platform-supplement-started'
      | 'platform-download-filtered'
      | 'supplemented'
      | 'relinked'
      | 'integrity-repaired'
      | 'unavailable-recorded'
      | 'downloaded'
      | 'downloaded-no-platforms'
      | 'integrity-repair-failed'
      | 'linked-platforms'
      | 'general-download-conversion-pending',
      { libName: string; commit: string; platforms: string[] }
    >
  | NestedPresentationEvent<'download-failed', {
      libName: string;
      commit: string;
      error: unknown;
    }>
  | NestedPresentationEvent<'local-state-read-failed' | 'local-state-recheck-failed', {
      libName: string;
      commit: string;
      localPath: string;
      error: unknown;
    }>;

type LinkDryRunEvent =
  | DryRunPresentationEvent<'started' | 'execution-hint'>
  | DryRunPresentationEvent<'legacy-integrity', {
      libName: string;
      commit: string;
      platforms: string[] | undefined;
    }>
  | DryRunPresentationEvent<'dependency', {
      libName: string;
      commit: string;
      status: 'linked' | 'relink' | 'replace' | 'absorb' | 'missing' | 'link-new';
    }>
  | DryRunPresentationEvent<'summary', { stats: LinkScopeStatistics }>;

/** 命令展示只接收业务语义事件，每个 action 明确声明形成文案所需的数据。 */
export type LinkScopePresentationEvent =
  | LinkScopeEvent
  | LinkDependencyEvent
  | LinkNestedActionEvent
  | LinkDryRunEvent;

export interface LinkScopePresentation {
  present(event: LinkScopePresentationEvent): void;
  forParallelProgress(manager: LinkScopeParallelProgress): LinkScopePresentation;
}
export interface LinkScopeProgressTracker {
  start(): void;
  update(currentBytes: number): void;
  stop(): void;
}

export interface LinkScopeDownloadProgress {
  start(libDir: string): void;
  heartbeat(message: string): void;
  stop(): Promise<void>;
}

export interface LinkScopeParallelProgress {
  log(message: string): void;
  stop(): void;
}

export interface LinkScopeProgressFactory {
  createImportProgress(options: {
    name: string;
    total: number;
    showSpeed: boolean;
  }): LinkScopeProgressTracker;
  createDownloadProgress(options: {
    name: string;
    estimatedSize?: number;
    manager?: LinkScopeParallelProgress;
  }): LinkScopeDownloadProgress;
  createParallelProgress(enabled: boolean): LinkScopeParallelProgress | null;
}

/** 历史项目登记对应的链接已经消失或指向其他 Store 版本，可以安全移除旧引用。 */
export class StaleLinkedDependencyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StaleLinkedDependencyError';
  }
}

export type LinkDownloadPurpose =
  | 'normal'
  | 'integrity-repair'
  | 'layout-expansion'
  | 'platform-repair';
export type LinkDownloadStage =
  | 'layout-expansion' | 'link-new' | 'missing-batch' | 'supplement'
  | 'nested-supplement' | 'nested-general-supplement' | 'nested-missing'
  | 'integrity-repair';

export interface LinkDownloadRequest {
  requestId: string;
  purpose: LinkDownloadPurpose;
  stage: LinkDownloadStage;
  cleanupStage?: string;
  libName: string;
  commit: string;
  platforms: string[];
  sparse?: DownloadOptions['sparse'];
  excludeDeleteDirs?: string[];
  vars?: Record<string, string>;
  url: string;
  branch: string;
  gitLightweightDownload: boolean;
  fullGit?: boolean;
  unshallow?: boolean;
  disableSparse?: boolean;
  estimatedSize?: number;
  retainTempDir?: (tempDir: string) => boolean;
  onTempDirCreated?: (tempDir: string, libDir: string) => void;
  onHeartbeat?: (message: string) => void;
  onProgress?: (message: string) => void;
}

export interface LinkDownloadAssessment {
  downloadedRequested: string[];
  satisfiedRequested: string[];
  unavailableRequested: string[];
  hasAnyPlatformArtifacts: boolean;
  isPureGeneral: boolean;
}

export type LinkDownloadTempDirOwnership =
  | { kind: 'coordinator'; tempDir: string }
  | { kind: 'conversion-queue'; tempDir: string }
  | { kind: 'released'; tempDir: string }
  | { kind: 'retained-after-cleanup-failure'; tempDir: string; error: unknown };

export interface LinkDownloadCompletedOutcome {
  status: 'completed';
  requestId: string;
  result: DownloadResult;
  assessment: LinkDownloadAssessment;
  ownership: LinkDownloadTempDirOwnership;
}

export interface LinkDownloadFailedOutcome {
  status: 'failed';
  requestId: string;
  error: unknown;
  fatal: boolean;
  ownership: LinkDownloadTempDirOwnership | undefined;
}

export type LinkDownloadOutcome = LinkDownloadCompletedOutcome | LinkDownloadFailedOutcome;

export type LinkStoreStage =
  | 'top-level-existing'
  | 'top-level-local'
  | 'link-new'
  | 'missing-batch'
  | 'supplement'
  | 'nested-supplement'
  | 'nested-existing'
  | 'nested-local'
  | 'nested-general-supplement'
  | 'nested-missing';

export interface LinkStoreIdentity {
  /** 同一次 Store 检查或导入的日志关联标识；未传入时由阶段与库身份生成。 */
  requestId?: string;
  stage: LinkStoreStage;
  libName: string;
  commit: string;
  branch?: string;
  url?: string;
  requestedPlatforms?: string[];
  sparse?: ParsedDependency['sparse'];
  excludeDeleteDirs?: string[];
  vars?: Record<string, string>;
  allowLegacyIntegrityUpgrade?: boolean;
  verifyIntegrity?: boolean;
}

export interface LinkStoreInspection extends LinkStoreIdentity {
  physicalPlatforms: string[];
  /** `_shared` 目录本身存在；其中可能仅包含用于提交身份核对的隐藏元数据。 */
  hasSharedDirectory: boolean;
  /** `_shared` 含可参与 General 或共享业务链接的递归可见内容。 */
  hasSharedContent: boolean;
  layout: 'general' | 'platforms' | 'shared-only' | 'empty';
  registeredPlatforms: string[];
  missingStorePlatforms: string[];
  missingLibraryPlatforms: string[];
  integrityStates: Record<string, IntegrityVersionState | 'unregistered'>;
  actualExisting: string[];
  registeredMissing: string[];
  satisfiedRequested: string[];
  missingRequested: string[];
  validPlatforms: string[];
  corruptedPlatforms: string[];
  legacyPlatforms: string[];
  repairRequiredPlatforms: string[];
}

export interface LinkStoreVerification {
  valid: string[];
  corrupted: string[];
  repairRequired: string[];
  legacy: string[];
}

export interface LinkStoreBackfillRequest extends LinkStoreIdentity {
  platforms: string[];
  isGeneral: boolean;
  allowLegacyIntegrityUpgrade?: boolean;
}

interface LinkStoreApplyBase extends LinkStoreIdentity, AbsorbProgressOptions {
  libDir: string;
  sourceKind: 'download' | 'local';
  allowLegacyIntegrityUpgrade?: boolean;
  replaceIntegrityTargets?: string[];
}

export interface LinkStoreGeneralApplyRequest extends LinkStoreApplyBase {
  mode: 'general';
}

export interface LinkStorePlatformApplyRequest extends LinkStoreApplyBase {
  mode: 'platforms';
  platforms: string[];
}

export interface LinkStoreAutoApplyRequest extends LinkStoreApplyBase {
  mode: 'auto';
}

export type LinkStoreApplyRequest =
  | LinkStoreGeneralApplyRequest
  | LinkStorePlatformApplyRequest
  | LinkStoreAutoApplyRequest;

export interface LinkStoreGeneralApplyResult extends GeneralImportResult {
  layout: 'general';
  platforms: ['general'];
}

export interface LinkStorePlatformApplyResult extends AbsorbResult {
  layout: 'platforms';
  platforms: string[];
}

export interface LinkStoreAutoApplyResult extends AbsorbLocalResult {
  layout: 'general' | 'platforms';
  nestedLibraries: NestedAbsorbInfo[];
}

/** 项目目录协调只依赖事务的目录保护能力，不负责事务开始、提交或恢复。 */
export type LinkProjectTransaction = Pick<
  Transaction,
  'id' | 'allowProjectRoots' | 'preparePathReplacement' | 'getActiveArtifactPaths'
>;

export interface LinkedPlatformResolutionInput {
  libName: string;
  commit: string;
  localPath: string;
  storeCommitPath: string;
}

export type LinkProjectDirectoryStatus = 'linked' | 'relink' | 'replace' | 'link_new';

interface LinkProjectApplyBase {
  requestId: string;
  stage: string;
  libName: string;
  commit: string;
  projectRoot: string;
  projectHash?: string;
  linkedPath?: string;
  targetPath: string;
}

export interface LinkPlatformProjectApplyRequest extends LinkProjectApplyBase {
  layout: 'platform';
  storeCommitPath: string;
  platforms: string[];
  /** Store `_shared` 已在本次事务中替换，需要重建项目中的共享文件视图。 */
  refreshSharedContent?: boolean;
}

export interface LinkGeneralProjectApplyRequest extends LinkProjectApplyBase {
  layout: 'general';
  storeSharedPath: string;
  /** 仅用于本地内容已经成功吸收到 Store 后替换原目录。 */
  replacementAuthorization?: 'verified-local-absorb';
}

export type LinkProjectApplyRequest =
  | LinkPlatformProjectApplyRequest
  | LinkGeneralProjectApplyRequest;

export interface LinkProjectApplyOutcome {
  status: 'completed';
  requestId: string;
  layout: 'platform' | 'general';
  targetPath: string;
  linkedPlatforms: string[];
  previousState: string;
  changed: boolean;
}

interface LinkProjectBatchTargetBase {
  libName: string;
  commit: string;
  projectRoot: string;
  projectHash: string;
  linkedPath: string;
  targetPath: string;
}

export interface LinkPlatformToGeneralBatchTarget extends LinkProjectBatchTargetBase {
  direction: 'platform-to-general';
  storeCommitPath: string;
  expectedSharedPath: string;
  oldPlatforms: string[];
}

export interface LinkGeneralToPlatformBatchTarget extends LinkProjectBatchTargetBase {
  direction: 'general-to-platform';
  oldSharedPath: string;
  platforms: string[];
}

export type LinkProjectBatchTarget =
  | LinkPlatformToGeneralBatchTarget
  | LinkGeneralToPlatformBatchTarget;

export interface LinkProjectBatchPrepareRequest {
  requestId: string;
  stage: string;
  direction: LinkProjectBatchTarget['direction'];
  targets: LinkProjectBatchTarget[];
}

export interface LinkProjectPreparedTarget {
  libName: string;
  commit: string;
  projectRoot: string;
  projectHash: string;
  linkedPath: string;
  targetPath: string;
  action: 'retain-managed-copy' | 'replace';
  inputState: string;
  transactionSource: string;
  platforms: string[];
}

export interface LinkProjectPreparedBatch {
  requestId: string;
  stage: string;
  direction: LinkProjectBatchTarget['direction'];
  targets: LinkProjectPreparedTarget[];
}

export interface LinkProjectBatchApplyRequest {
  prepared: LinkProjectPreparedBatch;
  /** 转换完成后的 General `_shared` 或平台 Store 版本目录。 */
  sourcePath: string;
}

export interface LinkProjectBatchOutcome {
  status: 'completed';
  requestId: string;
  direction: LinkProjectBatchTarget['direction'];
  targets: Array<{
    projectHash: string;
    linkedPath: string;
    targetPath: string;
    linkedPlatforms: string[];
    changed: boolean;
  }>;
}

export interface LinkProjectExtraPlatformCleanupRequest {
  requestId: string;
  stage: string;
  libName: string;
  commit: string;
  projectRoot: string;
  targetPath: string;
  desiredPlatforms: string[];
}

export interface LinkProjectPathCleanupRequest {
  requestId: string;
  stage: string;
  libName: string;
  commit: string;
  projectRoot: string;
  targetPath: string;
  reason: string;
}
