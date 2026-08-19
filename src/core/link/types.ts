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
  vars?: Record<string, string>;
  url: string;
  branch: string;
  gitLightweightDownload: boolean;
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
  | { kind: 'released'; tempDir: string };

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
  'id' | 'allowProjectRoots' | 'preparePathReplacement'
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
