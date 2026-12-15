import path from 'path';
import fs from 'fs/promises';
import * as store from '../store.js';
import * as codepac from '../codepac.js';
import {
  GENERAL_PLATFORM,
  SHARED_PLATFORM,
  isSparseOnlyCommon,
  getRequestedPlatformTargets,
  resolveSparseConfig,
  getBaseKeyForCodepac,
} from '../platform.js';
import { buildActionExecutionPlan, type OptionalConfigInfo } from '../parser.js';
import {
  DependencyRequestTracker,
  type DependencyScopeAction,
} from '../project-dependency-graph.js';
import type RegistryManager from '../registry.js';
import { Transaction } from '../transaction.js';
import { syncCodepacCache } from '../codepac-cache.js';
import type { AbsorbResult, NestedAbsorbInfo } from '../store.js';
import { formatSize, checkDiskSpace } from '../../utils/disk.js';
import { getDirSize, isPathMissingError } from '../../utils/fs-utils.js';
import { debug, warn } from '../../utils/logger.js';
import { DependencyStatus } from '../../types/index.js';
import type {
  ParsedDependency,
  ClassifiedDependency,
  StoreEntry,
  DependencyRef,
  ImplicitStoreReference,
} from '../../types/index.js';
import pLimit from 'p-limit';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import { LinkPlanningService } from './planning-service.js';
import type {
  LinkStoreStage,
  LinkScopeExecutionResult,
  ImplicitStoreReferenceAccumulator,
  LinkScopeExecutionStage,
  LinkScopeParallelProgress,
  LinkScopePresentation,
  LinkScopeProgressFactory,
  LinkScopeStatistics,
} from './types.js';
import {
  assessLinkDownloadResult,
  cleanupLinkDownloadTempDir,
  LinkDownloadCoordinator,
} from './download-coordinator.js';
import {
  assertNoUnknownLinkStoreIntegrity,
  assertLinkStoreRegistered,
  LinkStoreCoordinator,
} from './store-coordinator.js';
import {
  LinkProjectCoordinator,
  resolveLinkedDependencyPlatforms,
} from './project-coordinator.js';
import {
  GeneralLayoutConversionQueue,
  PlatformLayoutConversionQueue,
} from './layout-conversion-queue.js';
import {
  LINK_INTERACTION_CANCELLED,
  type LinkInteraction,
} from './interaction.js';
import { estimateDownloadSpace } from '../space/service.js';
import {
  LinkDependencyClassifier,
  type RequestedPlatformStoreState,
} from './dependency-classifier.js';
import type { GeneralLayoutPolicy } from './general-layout-policy.js';
import { NestedDependencyCoordinator } from './nested-dependency-coordinator.js';
import { synchronizeLinkOnlyCache } from './only-cache-sync.js';
import type { LinkOnlyRemainder } from './only-selection.js';
import {
  LinkPlatformSupplementCoordinator,
  type PlatformSupplementAssessment,
  type PlatformSupplementGeneralCompatibility,
} from './platform-supplement-coordinator.js';
import {
  assertPathOutsideStore,
  prepareWritableDirectory,
} from '../store-write-protection.js';
import { verifyLocalCommit } from '../../utils/git.js';

interface DownloadTempCleanupContext {
  libName: string;
  commit: string;
  stage: string;
  failureMode?: 'warn' | 'throw';
}

/**
 * 下载产物完成导入后清理临时目录。默认只告警并保留已经登记的 Store；取消恢复
 * 使用严格模式传播失败，以便保留待清理状态并返回明确退出码。
 */
export async function cleanupDownloadTempDir(
  tempDir: string,
  context: DownloadTempCleanupContext
): Promise<void> {
  debug(`[link-download] 临时目录清理开始: stage=${context.stage}, lib=${context.libName}, commit=${context.commit}, temp=${tempDir}`);
  await cleanupLinkDownloadTempDir({ requestId: `legacy-${context.stage}`, stage: 'integrity-repair', cleanupStage: context.stage, purpose: context.failureMode === 'throw' ? 'integrity-repair' : 'normal', libName: context.libName, commit: context.commit, platforms: [], url: '', branch: '', gitLightweightDownload: true }, tempDir, context.failureMode === 'throw');
}

// ============ linkScope 接口定义 ============

export interface LinkScopeRequest {
  scopeName: string;
  configPath: string;
  platforms: string[];
  finalLinkPlatforms: string[];
  scanExtraPlatforms: boolean;
  registry: RegistryManager;
  // 预演在分类结果返回前不创建事务；实际执行必须同时提供这两个上下文。
  tx?: Transaction;
  projectCoordinator?: LinkProjectCoordinator;
  projectRoot: string;
  storePath: string;
  download: boolean;
  dryRun: boolean;
  yes: boolean;
  interactive: boolean;
  concurrency: number;
  gitLightweightDownload: boolean;
  unverifiedLocalStrategy: 'download' | 'absorb';
  optionalConfigs?: OptionalConfigInfo[];
  scope?: string;
  skipActions?: string[];
  /** 本次命令的 General 布局策略（--soft/--hard/--force）；省略时保持已有形态。 */
  generalLayoutPolicy?: GeneralLayoutPolicy;
  /**
   * `--only` 选中的顶层库名。设置后本 scope 只处理这些库及其目录内 action 展开的嵌套依赖，
   * 其他库保持不变；scope 级 CodePac 缓存快照只在其余依赖也都已同步时更新。
   */
  onlyLibs?: ReadonlySet<string>;
  /** `--only` 未处理的依赖声明，用于核对其余依赖是否已同步；省略时不更新缓存快照。 */
  onlyRemainder?: LinkOnlyRemainder;
  generalLayoutConversions: GeneralLayoutConversionQueue;
  platformLayoutConversions: PlatformLayoutConversionQueue;
  dependencyRequests: DependencyRequestTracker;
  planningService: LinkPlanningService;
  interaction: Pick<LinkInteraction, 'selectExtraPlatforms' | 'confirmDownloads'>;
  presentation: LinkScopePresentation;
  progress: LinkScopeProgressFactory;
  reportStage?: (stage: LinkScopeExecutionStage, operation: string) => void;
}

function dependencyIdentityKey(
  dependency: Pick<DependencyRef, 'libName' | 'commit'>,
  localPath: string
): string {
  return JSON.stringify([dependency.libName, dependency.commit, path.resolve(localPath)]);
}

function implicitReferenceOwner(
  dependency: Pick<DependencyRef, 'libName' | 'commit'>,
  projectRoot: string,
  localPath: string,
  scope?: string
): NonNullable<ImplicitStoreReference['owner']> {
  return {
    libName: dependency.libName,
    commit: dependency.commit,
    linkedPath: path.relative(projectRoot, localPath),
    scope,
  };
}

function implicitReferenceOwnerKey(
  owner: NonNullable<ImplicitStoreReference['owner']>
): string {
  return JSON.stringify([
    owner.libName,
    owner.commit,
    owner.linkedPath,
    owner.scope ?? '',
  ]);
}

function serializeImplicitStoreReferences(
  references: ImplicitStoreReferenceAccumulator
): ImplicitStoreReference[] {
  return [...references.values()].map(({ owner, storeKeys }) => ({
    owner,
    storeKeys: [...storeKeys],
  }));
}

function addImplicitStoreReference(
  references: ImplicitStoreReferenceAccumulator,
  owner: NonNullable<ImplicitStoreReference['owner']>,
  storeKey: string
): void {
  const ownerKey = implicitReferenceOwnerKey(owner);
  let entry = references.get(ownerKey);
  if (!entry) {
    entry = { owner, storeKeys: new Set() };
    references.set(ownerKey, entry);
  }
  entry.storeKeys.add(storeKey);
}

function buildDependencyRefs(
  dependency: Omit<DependencyRef, 'platform'>,
  platforms: string[]
): DependencyRef[] {
  return [...new Set(platforms)].map((platform) => ({ ...dependency, platform }));
}

/** 并行下载批次统一管理进度组件生命周期，任务创建或汇总失败时同样恢复终端状态。 */
export async function runParallelDownloadBatch<T>(
  createTasks: (register: (task: Promise<T>) => void) => void,
  manager: Pick<LinkScopeParallelProgress, 'stop'> | null
): Promise<T[]> {
  let completedValues: T[] | undefined;
  let executionFailed = false;
  let executionError: unknown;
  try {
    const tasks: Array<Promise<T>> = [];
    let creationFailed = false;
    let creationError: unknown;
    try {
      createTasks((task) => tasks.push(task));
    } catch (error) {
      creationFailed = true;
      creationError = error;
    }
    const settled = await Promise.allSettled(tasks);
    if (creationFailed) throw creationError;
    const rejected = settled.find(
      (item): item is PromiseRejectedResult => item.status === 'rejected'
    );
    if (rejected) throw rejected.reason;
    completedValues = settled.map(
      (item) => (item as PromiseFulfilledResult<T>).value
    );
  } catch (error) {
    executionFailed = true;
    executionError = error;
  }

  try {
    manager?.stop();
  } catch (stopError) {
    const primaryMessage = executionError instanceof Error
      ? executionError.message
      : String(executionError);
    const stopMessage = stopError instanceof Error ? stopError.message : String(stopError);
    debug(
      `[link] 并行批次进度停止失败: batchState=${executionFailed ? 'failed' : 'completed'}, ` +
        `primaryError=${executionFailed ? primaryMessage : 'none'}, stopError=${stopMessage}, ` +
        `output=${executionFailed ? 'propagate-primary-error' : 'propagate-stop-error'}`
    );
    if (!executionFailed) throw stopError;
  }

  if (executionFailed) throw executionError;
  return completedValues ?? [];
}

function trackPresentationFailures(
  presentation: LinkScopePresentation,
  failures: Set<unknown>
): LinkScopePresentation {
  return {
    present(event) {
      try {
        presentation.present(event);
      } catch (presentationError) {
        failures.add(presentationError);
        throw presentationError;
      }
    },
    forParallelProgress(manager) {
      return trackPresentationFailures(
        presentation.forParallelProgress(manager),
        failures
      );
    },
  };
}

interface MissingDependencyBatchResult {
  success: boolean;
  name: string;
  downloadedPlatforms?: string[];
  skippedPlatforms?: string[];
  skipped?: boolean;
  unsupported?: boolean;
  error?: string;
  fatal?: boolean;
  repairFailure?: boolean;
}

function hasSingleGeneralStoreLayout(
  registry: RegistryManager,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>
): boolean {
  const entries = registry.getPersistedLibraryStores(dependency.libName, dependency.commit);
  return entries.length === 1 && entries[0].platform === GENERAL_PLATFORM;
}

async function queuePlatformLayoutConversionIfNeeded(
  queue: PlatformLayoutConversionQueue,
  registry: RegistryManager,
  dependency: ParsedDependency,
  downloadResult: codepac.DownloadResult,
  platforms: string[],
  stage: string,
  vars: Record<string, string> | undefined,
  useGitLightweightDownload: boolean,
  presentation: LinkScopePresentation,
  downloadOptions?: { fullGit?: boolean; unshallow?: boolean; disableSparse?: boolean }
): Promise<boolean> {
  if (!hasSingleGeneralStoreLayout(registry, dependency)) return false;
  if (platforms.length === 0) return false;
  await queue.register(
    dependency,
    downloadResult,
    platforms,
    stage,
    vars,
    useGitLightweightDownload,
    downloadOptions?.fullGit, downloadOptions?.unshallow, downloadOptions?.disableSparse,
    platforms
  );
  presentation.present({
    kind: 'dependency',
    action: 'platform-layout-conversion-pending',
    libName: dependency.libName,
    commit: dependency.commit,
    platforms,
  });
  return true;
}

function resolveRequestedPlatformsByActual(
  requestedPlatforms: string[],
  sparse: ParsedDependency['sparse'],
  actualPlatforms: string[],
  vars?: Record<string, string>
): RequestedPlatformStoreState {
  const actualExisting = [...new Set(actualPlatforms)];
  const actualPlatformSet = new Set(actualExisting);
  const satisfiedRequested = requestedPlatforms.filter((requestedPlatform) => {
    const targets = getRequestedPlatformTargets(requestedPlatform, sparse, vars);
    return targets.some((target) => actualPlatformSet.has(target));
  });

  return {
    actualExisting,
    registeredMissing: [],
    satisfiedRequested,
    missingRequested: requestedPlatforms.filter((platform) => !satisfiedRequested.includes(platform)),
    physicalPlatforms: actualExisting,
    hasSharedDirectory: false,
    hasSharedContent: false,
    layout: actualExisting.length > 0 ? 'platforms' : 'empty',
  };
}

async function verifyGeneralStoreState(
  registry: RegistryManager,
  storePath: string,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  stage: LinkStoreStage,
  storeCoordinator = new LinkStoreCoordinator(registry, storePath)
): Promise<{ valid: boolean; repairRequired: boolean; corrupted: boolean; legacy: boolean }> {
  const result = await verifyExistingPlatforms(
    registry,
    storePath,
    dependency.libName,
    dependency.commit,
    [GENERAL_PLATFORM],
    stage,
    storeCoordinator
  );
  return {
    valid: result.valid.length > 0,
    repairRequired: result.repairRequired.length > 0,
    corrupted: result.corrupted.length > 0,
    legacy: result.legacy.length > 0,
  };
}

/**
 * 未知完整性版本可能管理同一 commit 的共享内容。
 * 所有 Store 状态修复必须先停止，避免当前客户端删除无法理解的数据。


 */
export function assertNoUnknownIntegrityVersionsBeforeRepair(
  registry: RegistryManager,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  stage: string
): void {
  assertNoUnknownLinkStoreIntegrity(registry, {
    stage,
    libName: dependency.libName,
    commit: dependency.commit,
  }, 'stop-before-repair');
}

async function prepareGeneralStoreRepair(
  registry: RegistryManager,
  storePath: string,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  repairRequiredPlatforms: string[],
  upgradeLegacy: boolean,
  stage: LinkStoreStage,
  verifiedState?: Awaited<ReturnType<typeof verifyGeneralStoreState>>,
  storeCoordinator = new LinkStoreCoordinator(registry, storePath)
): Promise<boolean> {
  const generalState = verifiedState ?? await verifyGeneralStoreState(
    registry,
    storePath,
    dependency,
    stage,
    storeCoordinator
  );
  if (generalState.legacy) {
    if (!upgradeLegacy) return false;
    if (!repairRequiredPlatforms.includes(GENERAL_PLATFORM)) {
      repairRequiredPlatforms.push(GENERAL_PLATFORM);
    }
    debug(
      `[link-integrity] General 历史记录延期替换: stage=${stage}, ` +
      `lib=${dependency.libName}, commit=${dependency.commit}, ` +
      'platform=general, action=download-then-replace'
    );
    return true;
  }
  if (!generalState.valid && (generalState.corrupted || generalState.repairRequired)) {
    if (!repairRequiredPlatforms.includes(GENERAL_PLATFORM)) {
      repairRequiredPlatforms.push(GENERAL_PLATFORM);
    }
    debug(
      `[link-integrity] General v2 损坏内容延期替换: stage=${stage}, ` +
      `lib=${dependency.libName}, commit=${dependency.commit}, ` +
      'platform=general, action=download-then-replace'
    );
    return true;
  }
  return false;
}

async function prepareSharedStoreRepair(
  registry: RegistryManager,
  storePath: string,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  requestedPlatforms: string[],
  repairRequiredPlatforms: string[],
  upgradeLegacy: boolean,
  stage: LinkStoreStage,
  storeCoordinator = new LinkStoreCoordinator(registry, storePath)
): Promise<string[]> {
  const sharedKey = registry.getStoreKey(
    dependency.libName,
    dependency.commit,
    SHARED_PLATFORM
  );
  const sharedEntry = registry.getStore(sharedKey);
  const inspection = await storeCoordinator.inspect({
    stage,
    libName: dependency.libName,
    commit: dependency.commit,
    requestedPlatforms: [SHARED_PLATFORM],
  });
  const sharedExists = inspection.hasSharedDirectory;

  const usage = await storeCoordinator.inspectSharedLinks(dependency);
  if (usage.missing.length) {
    warn(`${dependency.libName}@${dependency.commit.slice(0, 8)} 共享目录缺失 ${usage.missing.join(', ')}，` +
      (upgradeLegacy ? '将从同一提交恢复' : '请启用下载后运行 td link 恢复'));
  }
  // 没有物理目录也没有登记时，只有可补取的项目断链才能触发共享内容恢复。
  if (!sharedExists && !sharedEntry && (!upgradeLegacy || !usage.missing.length)) return [];

  const sharedRoot = sharedExists
    ? await storeCoordinator.inspectSharedRoot({
        stage,
        libName: dependency.libName,
        commit: dependency.commit,
      })
    : undefined;
  const sharedRootRepairRequired = sharedRoot?.status === 'repair-required' || (upgradeLegacy && usage.missing.length > 0);

  const result = {
    valid: inspection.validPlatforms.filter((platform) => platform === SHARED_PLATFORM),
    corrupted: inspection.corruptedPlatforms.filter((platform) => platform === SHARED_PLATFORM),
    repairRequired: inspection.repairRequiredPlatforms.filter(
      (platform) => platform === SHARED_PLATFORM
    ),
    legacy: inspection.legacyPlatforms.filter((platform) => platform === SHARED_PLATFORM),
  };
  if (!sharedExists) {
    debug(
      `[link-integrity] shared 登记内容缺失: stage=${stage}, lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, integrityVersion=${sharedEntry?.integrityVersion ?? 1}, ` +
      `action=download-then-import-without-predelete`
    );
  }

  if (
    result.valid.length > 0 &&
    result.corrupted.length === 0 &&
    result.repairRequired.length === 0 &&
    result.legacy.length === 0 &&
    !sharedRootRepairRequired
  ) {
    return [];
  }
  if (
    result.legacy.length > 0 &&
    !upgradeLegacy &&
    sharedExists &&
    !sharedRootRepairRequired
  ) return [];

  const repairPlatforms: string[] = [];
  for (const platform of requestedPlatforms) {
    repairPlatforms.push(platform);
  }
  if (!repairRequiredPlatforms.includes(SHARED_PLATFORM)) {
    repairRequiredPlatforms.push(SHARED_PLATFORM);
  }

  debug(
    `[link-integrity] shared 修复已安排: stage=${stage}, ` +
    `lib=${dependency.libName}, commit=${dependency.commit}, ` +
    `requested=${requestedPlatforms.join(',') || 'none'}, sharedExists=${sharedExists}, ` +
    `registeredVersion=${sharedEntry?.integrityVersion ?? 'missing'}, ` +
    `rootStatus=${sharedRoot?.status ?? 'not-inspected'}, ` +
    `missingRootFiles=${sharedRoot?.missingFiles.join(',') || 'none'}, ` +
    `mode=${sharedExists ? 'atomic-replacement' : 'missing-content-import'}, ` +
    'action=download-current-platform-and-shared'
  );
  return repairPlatforms;
}

export function assessDownloadResult(
  requestedPlatforms: string[],
  sparse: ParsedDependency['sparse'],
  downloadResult: codepac.DownloadResult,
  vars?: Record<string, string>
): PlatformSupplementAssessment {
  return assessLinkDownloadResult({ requestId: 'legacy-assessment', stage: 'missing-batch', purpose: 'normal', libName: 'unknown', commit: 'unknown', platforms: requestedPlatforms, sparse, vars, url: '', branch: '', gitLightweightDownload: true }, downloadResult);
}

function logDownloadAssessment(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  requestedPlatforms: string[],
  downloadResult: codepac.DownloadResult,
  assessment: PlatformSupplementAssessment,
  stage: string
): void {
  debug(
    `[link-download] 下载内容判定: stage=${stage}, lib=${dependency.libName}, ` +
    `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
    `downloadedRequested=${assessment.downloadedRequested.join(',') || 'none'}, ` +
    `satisfiedRequested=${assessment.satisfiedRequested.join(',') || 'none'}, ` +
    `unavailableRequested=${assessment.unavailableRequested.join(',') || 'none'}, ` +
    `platformDirs=${downloadResult.platformDirs.join(',') || 'none'}, ` +
    `allPlatformDirs=${downloadResult.allPlatformDirs.join(',') || 'none'}, ` +
    `sharedFiles=${downloadResult.sharedFiles.length}, ` +
    `result=${assessment.isPureGeneral ? 'general' : 'platform-or-unavailable'}`
  );
}

/**
 * 已登记 Store 内容需要更新时，本地项目目录只能用于识别旧链接，不能作为更新来源。
 * 本地目录可能是 CodePac 展开的单平台结果，仅凭一级目录形态无法区分平台库与 General。
 */
function requiresDownloadedStoreRepair(
  registry: RegistryManager,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  localPath: string,
  repairRequiredPlatforms: string[],
  stage: string
): boolean {
  if (repairRequiredPlatforms.length === 0) return false;

  const registered = registry
    .getLibraryStoreKeys(dependency.libName, dependency.commit)
    .map((key) => registry.getStore(key))
    .filter((entry): entry is StoreEntry => entry !== undefined)
    .map((entry) => `${entry.platform}:v${entry.integrityVersion ?? 1}`);
  debug(
    `[link-integrity] 本地吸收决策: stage=${stage}, lib=${dependency.libName}, ` +
    `commit=${dependency.commit}, source=${localPath}, sourceState=directory, ` +
    `registered=${registered.join(',') || 'none'}, ` +
    `repairTargets=${repairRequiredPlatforms.join(',')}, ` +
    'result=skip-local-absorb, action=download-then-replace'
  );
  return true;
}

/** 下载确认当前提交属于 General 时，核对旧平台布局能否进入统一转换流程。 */
async function resolveGeneralDownloadCompatibility(
  registry: RegistryManager,
  storePath: string,
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  downloadResult: codepac.DownloadResult & { requestId?: string },
  stage: LinkStoreStage,
  vars?: Record<string, string>,
  storeCoordinator = new LinkStoreCoordinator(registry, storePath)
): Promise<PlatformSupplementGeneralCompatibility> {
  const inspection = await storeCoordinator.inspect({
    requestId: downloadResult.requestId,
    stage,
    libName: dependency.libName,
    commit: dependency.commit,
    requestedPlatforms,
    sparse: dependency.sparse,
    vars,
    verifyIntegrity: false,
  });
  const registeredConcretePlatforms = inspection.registeredPlatforms.filter(
    (platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM
  );
  const physicalConcretePlatforms = inspection.physicalPlatforms;

  if (registeredConcretePlatforms.length === 0 && physicalConcretePlatforms.length === 0) {
    debug(
      `[link-download] 下载类型判定: stage=${stage}, lib=${dependency.libName}, ` +
      `requestId=${downloadResult.requestId ?? 'none'}, ` +
      `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
      `downloadedPlatforms=${downloadResult.platformDirs.join(',') || 'none'}, ` +
      `allPlatformDirs=${downloadResult.allPlatformDirs.join(',') || 'none'}, ` +
      `sharedFiles=${downloadResult.sharedFiles.length}, registeredPlatforms=none, ` +
      'result=import-general'
    );
    return { mode: 'import-general', platforms: [] };
  }

  const registeredSet = new Set(registeredConcretePlatforms);
  const unregisteredPhysical = physicalConcretePlatforms.filter(
    (platform) => !registeredSet.has(platform)
  );
  const missingPhysical = registeredConcretePlatforms.filter(
    (platform) => !physicalConcretePlatforms.includes(platform)
  );
  const temporaryPlatforms = [...new Set(registeredConcretePlatforms)];
  const completeGeneralDownload = downloadResult.sharedFiles.length > 0;
  if (
    unregisteredPhysical.length === 0 &&
    temporaryPlatforms.length > 0 &&
    (missingPhysical.length === 0 || completeGeneralDownload)
  ) {
    debug(
      `[link-download] 下载类型冲突待转换: stage=${stage}, lib=${dependency.libName}, ` +
      `requestId=${downloadResult.requestId ?? 'none'}, ` +
      `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
      `downloadedPlatforms=${downloadResult.platformDirs.join(',') || 'none'}, ` +
      `allPlatformDirs=${downloadResult.allPlatformDirs.join(',') || 'none'}, ` +
      `sharedFiles=${downloadResult.sharedFiles.length}, ` +
      `registeredPlatforms=${registeredConcretePlatforms.join(',')}, ` +
      `physicalPlatforms=${physicalConcretePlatforms.join(',') || 'none'}, ` +
      `result=convert-platform-layout, temporaryPlatforms=${temporaryPlatforms.join(',')}, ` +
      `temporarilyUnsatisfied=${inspection.missingRequested.join(',') || 'none'}, ` +
      `missingRegisteredPlatforms=${missingPhysical.join(',') || 'none'}, ` +
      `completeGeneralDownload=${completeGeneralDownload}, ` +
      'storeMutation=pending, registryMutation=pending'
    );
    return {
      mode: 'convert-platform-layout',
      platforms: temporaryPlatforms,
      deferProjectLink: completeGeneralDownload && missingPhysical.length > 0,
    };
  }

  debug(
    `[link-download] 下载类型冲突无法恢复: stage=${stage}, lib=${dependency.libName}, ` +
    `requestId=${downloadResult.requestId ?? 'none'}, ` +
    `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +


    `downloadedPlatforms=${downloadResult.platformDirs.join(',') || 'none'}, ` +
    `allPlatformDirs=${downloadResult.allPlatformDirs.join(',') || 'none'}, ` +
    `registeredPlatforms=${registeredConcretePlatforms.join(',')}, ` +
    `physicalPlatforms=${physicalConcretePlatforms.join(',') || 'none'}, ` +
    `unregisteredPhysical=${unregisteredPhysical.join(',') || 'none'}, ` +
    `missingPhysical=${missingPhysical.join(',') || 'none'}, ` +
    `missingRequested=${inspection.missingRequested.join(',') || 'none'}, ` +
    'result=stop, storeMutation=none, registryMutation=none'
  );
  throw new Error(
    `下载内容为 General，但 Store 旧平台布局无法安全转换: ` +
    `${dependency.libName}@${dependency.commit}`
  );
}

async function resolveRequestedStoreState(
  registry: RegistryManager,
  storePath: string,
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[] | undefined,
  stage: LinkStoreStage,
  vars?: Record<string, string>,
  storeCoordinator = new LinkStoreCoordinator(registry, storePath)
): Promise<RequestedPlatformStoreState> {
  const inspection = await storeCoordinator.inspect({
    stage,
    libName: dependency.libName,
    commit: dependency.commit,
    requestedPlatforms,
    sparse: dependency.sparse,
    vars,
    verifyIntegrity: false,
  });
  return {
    actualExisting: inspection.actualExisting,
    registeredMissing: inspection.registeredMissing,
    satisfiedRequested: inspection.satisfiedRequested,
    missingRequested: inspection.missingRequested,
    physicalPlatforms: inspection.physicalPlatforms,
    hasSharedDirectory: inspection.hasSharedDirectory,
    hasSharedContent: inspection.hasSharedContent,
    legacyShared: inspection.integrityStates[SHARED_PLATFORM] === 'legacy',
    legacyGeneral: inspection.integrityStates[GENERAL_PLATFORM] === 'legacy',
    layout: inspection.layout,
  };
}

function getBlockedRequestedPlatforms(
  registry: RegistryManager,
  dependency: ParsedDependency,
  requestedPlatforms: string[],
  vars?: Record<string, string>
): string[] {
  const { manualPlatforms, autoPlatforms } = resolveUnavailablePlatforms(registry, dependency);
  const manualBlocked = requestedPlatforms.filter((platform) => manualPlatforms.includes(platform));
  const autoBlocked = requestedPlatforms.filter((platform) => {
    if (!autoPlatforms.includes(platform)) return false;
    const targets = getRequestedPlatformTargets(platform, dependency.sparse, vars);
    return targets.length === 1 && targets[0] === platform;
  });
  const blocked = [...new Set([...manualBlocked, ...autoBlocked])];
  debug(
    `[link-platforms] ${dependency.libName}@${dependency.commit.slice(0, 7)} 请求平台=${requestedPlatforms.join(', ') || '空'}, 手动跳过=${manualBlocked.join(', ') || '无'}, 自动跳过=${autoBlocked.join(', ') || '无'}, 最终跳过=${blocked.join(', ') || '无'}`
  );
  return blocked;
}

function clearSatisfiedAutoUnavailablePlatforms(
  registry: RegistryManager,
  dependency: ParsedDependency,
  satisfiedRequested: string[]
): void {
  if (satisfiedRequested.length === 0) return;

  const libKey = registry.getLibraryKey(dependency.libName, dependency.commit);
  const unavailablePlatforms = registry.getLibrary(libKey)?.unavailablePlatforms ?? [];
  if (unavailablePlatforms.length === 0) return;

  const nextUnavailable = unavailablePlatforms.filter(
    (platform) => !satisfiedRequested.includes(platform)
  );

  if (nextUnavailable.length === unavailablePlatforms.length) {
    return;
  }

  registry.setLibraryAvailability(dependency, nextUnavailable);
}

function upsertLibraryAvailability(
  registry: RegistryManager,
  dependency: ParsedDependency,
  unavailablePlatforms: string[]
): void {
  registry.setLibraryAvailability(dependency, unavailablePlatforms);
}

export async function resolveLibraryGeneralState(
  registry: RegistryManager,
  storePath: string,
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  stage: LinkStoreStage,
  vars?: Record<string, string>,
  storeCoordinator = new LinkStoreCoordinator(registry, storePath)
): Promise<boolean> {
  const libKey = registry.getLibraryKey(dependency.libName, dependency.commit);
  const library = registry.getLibrary(libKey);
  const sparseConfig = resolveSparseConfig(dependency.sparse, vars);
  const hasPlatformSparse = sparseConfig
    ? Object.keys(sparseConfig).some((key) => key !== 'common')
    : Boolean(dependency.sparse && !isSparseOnlyCommon(dependency.sparse));
  const hasPlatformLibraryHistory = requestedPlatforms.length > 0
    && library !== undefined
    && library.isGeneral !== true
    && library.platforms.some((platform) => platform !== GENERAL_PLATFORM);

  const requestedState = requestedPlatforms.length > 0
    ? await resolveRequestedStoreState(
      registry,
      storePath,
      dependency,
      requestedPlatforms,
      stage,
      vars,
      storeCoordinator
    )
    : undefined;
  if (requestedState) {
    if (requestedState.actualExisting.length > 0) {
      const registeredExisting = requestedState.actualExisting.filter((platform) => {
        const storeKey = registry.getStoreKey(
          dependency.libName,
          dependency.commit,
          platform
        );
        return registry.getStore(storeKey) !== undefined;
      });
      if (registeredExisting.length > 0 && library) {
        debug(
          `[link-store-state] 平台内容和登记均可用，后续由 Store 协调器刷新库级登记: ` +
          `stage=${stage}, lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, actual=${requestedState.actualExisting.join(',')}, ` +
          `registered=${registeredExisting.join(',')}, action=backfill-before-project-link`
        );
      } else if (library?.isGeneral === true) {
        debug(
          `[link-store-state] 平台物理内容尚无 StoreEntry，延期协调库级登记: ` +
          `stage=${stage}, lib=${dependency.libName}, commit=${dependency.commit}, ` +
          `actual=${requestedState.actualExisting.join(',')}, registered=none, ` +
          'action=wait-for-store-import'
        );
      }
      return false;
    }
  }

  if (requestedPlatforms.length > 0 && hasPlatformSparse) {
    return false;
  }

  if (hasPlatformLibraryHistory) {
    return false;
  }

  const physicalState = requestedState ?? await resolveRequestedStoreState(
    registry,
    storePath,
    dependency,
    undefined,
    stage,
    vars,
    storeCoordinator
  );

  if (typeof library?.isGeneral === 'boolean') {
    if (library.isGeneral) {
      const generalState = await verifyGeneralStoreState(
        registry,
        storePath,
        dependency,
        stage,
        storeCoordinator
      );
      if (generalState.legacy) {
        const actualGeneral = physicalState.layout === 'general';
        debug(
          `[link-integrity] General 历史缓存物理核对: lib=${dependency.libName}, commit=${dependency.commit}, ` +
          `usable=${actualGeneral}, action=${actualGeneral ? 'caller-decides-upgrade' : 'keep-registry-without-link'}`
        );
        return actualGeneral;
      }
      if (!generalState.valid) {
        debug(
          `[link-integrity] General 缓存不可用: lib=${dependency.libName}, commit=${dependency.commit}, ` +
          `corrupted=${generalState.corrupted}, repairRequired=${generalState.repairRequired}, ` +
          'action=keep-cache-and-registry-until-replacement'
        );
        return false;
      }

      return physicalState.layout === 'general';
    }

    return physicalState.layout === 'general';
  }

  return physicalState.layout === 'general' ||
    (physicalState.layout === 'shared-only' &&
      physicalState.hasSharedContent &&
      physicalState.physicalPlatforms.length === 0);
}

interface UnavailableResolution {
  platforms: string[];
  manualPlatforms: string[];
  autoPlatforms: string[];
}

export function resolveUnavailablePlatforms(
  registry: RegistryManager,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>
): UnavailableResolution {
  const libKey = registry.getLibraryKey(dependency.libName, dependency.commit);
  const autoPlatforms = registry.getLibrary(libKey)?.unavailablePlatforms ?? [];
  const manualPlatforms = registry.getManualUnavailablePlatforms(dependency.libName, dependency.commit);
  return {
    platforms: [...new Set([...manualPlatforms, ...autoPlatforms])],
    manualPlatforms,
    autoPlatforms,
  };
}

// ============ --only 范围筛选 ============

/**
 * 只保留选中的顶层库，以及配置目录位于这些库目录内的 action（即这些库自身的嵌套依赖）。
 * 无法解析的 action 不属于任何选中库，按跳过处理，完整 link 时仍由原流程报告。
 */
export function selectOnlyLibraries(
  onlyLibs: ReadonlySet<string>,
  configPath: string,
  dependencies: ParsedDependency[],
  actions: DependencyScopeAction[]
): { dependencies: ParsedDependency[]; actions: DependencyScopeAction[]; skippedActions: string[] } {
  const selected = dependencies.filter((dependency) => onlyLibs.has(dependency.libName));
  const thirdPartyDir = path.dirname(configPath);
  const selectedRoots = selected.map((dependency) => path.join(thirdPartyDir, dependency.libName));
  const keptActions: DependencyScopeAction[] = [];
  const skippedActions: string[] = [];
  for (const candidate of actions) {
    let nestedConfigDir: string | null = null;
    try {
      nestedConfigDir = path.dirname(
        buildActionExecutionPlan(candidate.action, {
          parentConfigPath: candidate.parentConfigPath,
          parentTargetDir: candidate.parentTargetDir,
        })
          .nestedConfigPath
      );
    } catch {
      nestedConfigDir = null;
    }
    const owned = nestedConfigDir !== null && selectedRoots.some((root) => {
      const relative = path.relative(root, nestedConfigDir!);
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    });
    if (owned) keptActions.push(candidate);
    else skippedActions.push(candidate.action.name ?? candidate.action.command);
  }
  return { dependencies: selected, actions: keptActions, skippedActions };
}

// ============ SubmoduleConfig 扩展（带选择的可选配置） ============



/**
 * 单个 scope（主项目或 submodule）的链接处理
 *
 * 包含：解析依赖、分类、预扫描平台、下载确认、逐个处理、并行下载、嵌套 actions
 */
async function executeLinkScope(params: LinkScopeRequest): Promise<LinkScopeExecutionResult> {
  const {
    scopeName, configPath, platforms,
    scanExtraPlatforms,
    registry, tx, projectCoordinator, projectRoot, storePath,
    download, dryRun, yes, interactive, concurrency,
    gitLightweightDownload,
    unverifiedLocalStrategy,
    optionalConfigs,
    scope,
    generalLayoutConversions,
    platformLayoutConversions,
    dependencyRequests,
    planningService,
    interaction,
    presentation,
    progress,
  } = params;

  let finalLinkPlatforms = [...params.finalLinkPlatforms];
  const allowLegacyIntegrityUpgrade = download && !dryRun;
  const codepacPlatforms = [...new Set(platforms.map((platform) => getBaseKeyForCodepac(platform)))];
  const storeCoordinator = new LinkStoreCoordinator(registry, storePath);
  const downloadCoordinator = new LinkDownloadCoordinator(
    async request => (await storeCoordinator.inspectSharedLinks(request)).missing
  );
  const downloadThroughCoordinator = downloadCoordinator.download.bind(downloadCoordinator);
  const inspectRequestedStoreState = (
    dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
    requestedPlatforms: string[],
    stage: LinkStoreStage,
    vars?: Record<string, string>
  ) => resolveRequestedStoreState(
    registry,
    storePath,
    dependency,
    requestedPlatforms,
    stage,
    vars,
    storeCoordinator
  );
  const resolveGeneralStoreState = (
    dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
    requestedPlatforms: string[],
    stage: LinkStoreStage,
    vars?: Record<string, string>
  ) => resolveLibraryGeneralState(
    registry,
    storePath,
    dependency,
    requestedPlatforms,
    stage,
    vars,
    storeCoordinator
  );
  const backfillStoreState = (
    dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'branch' | 'url'>,
    platforms: string[],
    isGeneral: boolean,
    stage: LinkStoreStage
  ) => backfillExistingStoreRegistryState(
    registry,
    storePath,
    dependency.libName,
    dependency.commit,
    dependency.branch,
    dependency.url,
    platforms,
    isGeneral,
    allowLegacyIntegrityUpgrade,
    stage,
    storeCoordinator
  );
  const platformSupplementCoordinator = new LinkPlatformSupplementCoordinator({
    resolveBlockedPlatforms: getBlockedRequestedPlatforms,
    resolveRequestedStoreState: (...args) =>
      resolveRequestedStoreState(...args, storeCoordinator),
    resolveRequestedPlatforms: resolveRequestedPlatformsByActual,
    clearSatisfiedUnavailablePlatforms: clearSatisfiedAutoUnavailablePlatforms,
    download: downloadThroughCoordinator,
    assessDownload: assessDownloadResult,
    logAssessment: logDownloadAssessment,
    resolveGeneralCompatibility: (...args) =>
      resolveGeneralDownloadCompatibility(...args, storeCoordinator),
    updateUnavailablePlatforms: upsertLibraryAvailability,
    queuePlatformConversion: queuePlatformLayoutConversionIfNeeded,
    assertStoreState: assertStoreRegistryState,
    cleanupDownload: cleanupDownloadTempDir,
  });

  // General 身份包含版本和项目位置，避免同名的其他依赖被误判为 General。
  const generalDependencyKeys = new Set<string>();
  // 吸收过程中发现、但项目配置没有显式 dependency 的嵌套库仍需保留项目引用。
  const implicitStoreReferences: ImplicitStoreReferenceAccumulator = new Map();
  const downloadedLibs: string[] = [];
  const linkedMissingDependencyKeys = new Set<string>();
  let savedBytes = 0;

  // 1. 解析依赖
  params.reportStage?.('parsing-scope', `parse-dependencies:${scopeName}`);
  presentation.present({ kind: 'scope', action: 'analysis-started', scopeName, configPath });
  let dependencies: ParsedDependency[];
  let configVars: Record<string, string> | undefined;
  let selectedActions: DependencyScopeAction[] = [];
  let cacheConfigPaths = [configPath];
  // --only 时本 scope 的配置快照延后处理：选中的库处理完并核对其余依赖后再决定是否更新。
  let onlyCacheConfigPaths: string[] = [];

  try {
    const scopeResult = await planningService.prepareScope({
      projectRoot,
      configPath,
      optionalConfigs,
      linkPlatforms: platforms,
      codepacPlatforms,
      scope,
      source: scope ? 'submodule' : 'direct',
    });
    const graphErrors = scopeResult.errors;
    if (graphErrors.length > 0) {
      debug(
        `[link] 范围依赖图解析失败: project=${projectRoot}, scope=${scopeName}, ` +
          `config=${configPath}, diagnostics=${scopeResult.diagnostics.length}, ` +
          `errors=${graphErrors.length}, action=stop-before-scope-processing, ` +
          `messages=${graphErrors.map((item) => item.message).join(' | ')}`
      );
      throw new Error(graphErrors.map((item) => item.message).join('; '));
    }
    const requestConflicts = dependencyRequests.registerAll(scopeResult.nodes);
    for (const conflict of requestConflicts) {
      if (
        conflict.severity === 'warning' &&
        conflict.code === 'dependency-path-conflict' &&
        conflict.targetPath &&
        conflict.libName &&
        conflict.previousCommit &&
        conflict.previousConfigPath &&
        conflict.currentCommit &&
        conflict.configPath
      ) {
        presentation.present({
          kind: 'scope',
          action: 'dependency-overridden',
          libName: conflict.libName,
          targetPath: conflict.targetPath,
          previousCommit: conflict.previousCommit,
          previousConfigPath: conflict.previousConfigPath,
          currentCommit: conflict.currentCommit,
          currentConfigPath: conflict.configPath,
        });
      }
    }
    const blockingConflicts = requestConflicts.filter(
      (conflict) => conflict.severity === 'error'
    );
    if (blockingConflicts.length > 0) {
      debug(
        `[link] Store 内容请求冲突: project=${projectRoot}, scope=${scopeName}, ` +
          `config=${configPath}, conflicts=${blockingConflicts.length}, ` +
          `action=stop-before-scope-processing, ` +
          `messages=${blockingConflicts.map((item) => item.message).join(' | ')}`
      );
      throw new Error(blockingConflicts.map((item) => item.message).join('; '));
    }
    dependencies = scopeResult.dependencies;
    configVars = scopeResult.vars;
    selectedActions = scopeResult.actions;
    cacheConfigPaths = scopeResult.configPaths;
    if (params.onlyLibs) {
      const selection = selectOnlyLibraries(
        params.onlyLibs,
        configPath,
        dependencies,
        selectedActions
      );
      debug(
        `[link] --only 范围筛选: project=${projectRoot}, scope=${scopeName}, ` +
          `only=${[...params.onlyLibs].join(',')}, dependencies=${dependencies.length}->${selection.dependencies.length}, ` +
          `actions=${selectedActions.length}->${selection.actions.length}, ` +
          `skippedActions=${selection.skippedActions.join(',') || 'none'}, ` +
          'cacheSync=deferred-until-remainder-verified'
      );
      dependencies = selection.dependencies;
      selectedActions = selection.actions;
      // 缓存快照描述整份配置；只处理部分库时直接写入会让未处理的库显示为已同步，
      // 因此改为处理完成后核对其余依赖，全部同步才写入。
      onlyCacheConfigPaths = cacheConfigPaths;
      cacheConfigPaths = [];
    }
    for (const optionalConfig of optionalConfigs ?? []) {
      const count = scopeResult.nodes.filter(
        (node) => node.configPath === optionalConfig.path
      ).length;
      presentation.present({
        kind: 'scope',
        action: 'optional-config-resolved',
        optionalConfigName: optionalConfig.name,
        dependencyCount: count,
      });
    }
  } catch (err) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: (err as Error).message,
      cause: err,
    });
  }

  presentation.present({
    kind: 'scope',
    action: 'dependencies-found',
    dependencyCount: dependencies.length,
    platforms,
  });
  presentation.present({ kind: 'scope', action: 'blank-line' });

  // 2. 分类依赖
  params.reportStage?.('classifying-scope', `classify-dependencies:${scopeName}`);
  const classified = await new LinkDependencyClassifier().classify({
    registry,
    storePath,
    unverifiedLocalStrategy,
    dependencies,
    configPath,
    platforms,
    vars: configVars,
    repairStore: !dryRun,
    upgradeLegacy: download && !dryRun,
    presentation,
    generalLayoutPolicy: params.generalLayoutPolicy,
    operations: {
      assertRepairAllowed: (dependency, stage) =>
        assertNoUnknownIntegrityVersionsBeforeRepair(registry, dependency, stage),
      resolveBlockedPlatforms: (dependency, requestedPlatforms, vars) =>
        getBlockedRequestedPlatforms(registry, dependency, requestedPlatforms, vars),
      resolveRequestedStoreState: (dependency, requestedPlatforms, stage, vars) =>
        resolveRequestedStoreState(
          registry,
          storePath,
          dependency,
          requestedPlatforms,
          stage,
          vars,
          storeCoordinator
        ),
      verifyExistingPlatforms: (dependency, existingPlatforms, stage) =>
        verifyExistingPlatforms(
          registry,
          storePath,
          dependency.libName,
          dependency.commit,
          existingPlatforms,
          stage,
          storeCoordinator
        ),
      verifyGeneralStoreState: (dependency, stage) =>
        verifyGeneralStoreState(
          registry,
          storePath,
          dependency,
          stage,
          storeCoordinator
        ),
      prepareGeneralStoreRepair: (
        dependency,
        repairRequiredPlatforms,
        upgradeLegacy,
        stage,
        verifiedState
      ) => prepareGeneralStoreRepair(
        registry,
        storePath,
        dependency,
        repairRequiredPlatforms,
        upgradeLegacy,
        stage,
        verifiedState,
        storeCoordinator
      ),
      prepareSharedStoreRepair: (
        dependency,
        requestedPlatforms,
        repairRequiredPlatforms,
        upgradeLegacy,
        stage
      ) => prepareSharedStoreRepair(
        registry,
        storePath,
        dependency,
        requestedPlatforms,
        repairRequiredPlatforms,
        upgradeLegacy,
        stage,
        storeCoordinator
      ),
      resolveGeneralState: (dependency, requestedPlatforms, stage, vars) =>
        resolveLibraryGeneralState(
          registry,
          storePath,
          dependency,
          requestedPlatforms,
          stage,
          vars,
          storeCoordinator
        ),
      clearSatisfiedUnavailablePlatforms: (dependency, satisfiedRequested) =>
        clearSatisfiedAutoUnavailablePlatforms(
          registry,
          dependency,
          satisfiedRequested
        ),
      requiresDownloadedRepair: (
        dependency,
        localPath,
        repairRequiredPlatforms,
        stage
      ) => requiresDownloadedStoreRepair(
        registry,
        dependency,
        localPath,
        repairRequiredPlatforms,
        stage
      ),
    },
  });

  const legacyItems = classified.filter(
    (item) => (item.legacyIntegrityPlatforms?.length ?? 0) > 0
  );
  if (download && legacyItems.length > 0) {
    const projects = new Set<string>();
    const libraries = legacyItems.map(({ dependency, legacyIntegrityPlatforms }) => {
      const { libName, commit } = dependency;
      for (const { projectHash } of registry.getProjectsReferencingLibrary(libName, commit)) projects.add(projectHash);
      return `${libName} [${legacyIntegrityPlatforms!.join(', ')}]`;
    });
    presentation.present({ kind: 'scope', action: 'legacy-integrity-plan', libraries, projects: projects.size, dryRun });
    debug(`[link-integrity] 历史缓存升级计划: scope=${scopeName}, libraries=${libraries.join(';')}, projects=${projects.size}, dryRun=${dryRun}, yes=${yes}`);
  }
  if (!download && legacyItems.length > 0) {
    for (const item of legacyItems) {
      presentation.present({
        kind: 'scope', action: 'legacy-integrity-deferred',
        libName: item.dependency.libName,
        commit: item.dependency.commit,
        platforms: item.legacyIntegrityPlatforms,
      });
      debug(
        `[link-integrity] 升级延期: lib=${item.dependency.libName}, commit=${item.dependency.commit}, ` +
        `platforms=${item.legacyIntegrityPlatforms!.join(',')}, reason=download-disabled, output=legacy-cache-kept`
      );
    }
  }

  const stats = {
    linked: 0, relink: 0, replace: 0, absorb: 0, missing: 0, linkNew: 0,
  };
  for (const item of classified) {
    stats[getStatusKey(item.status)]++;
  }

  // 3. dry-run
  params.reportStage?.('dry-run', `evaluate-dry-run:${scopeName}`);
  if (dryRun) {
    showDryRunInfo(classified, stats, presentation);
    return {
      status: 'completed',
      linkedDeps: [], nestedLinkedDeps: [], implicitStoreReferences: [], downloadedLibs,
      savedBytes: 0, finalLinkPlatforms, stats,
    };
  }

  if (!tx || !projectCoordinator) {
    throw new Error(`非预演作用域缺少项目事务上下文: scope=${scopeName}`);
  }

  // 4. 磁盘空间预检
  params.reportStage?.('checking-download-capacity', `check-download-capacity:${scopeName}`);
  if (stats.missing > 0 && download) {
    const downloadRequests = classified
      .filter((item) => item.status === DependencyStatus.MISSING)
      .map((item) => ({
        libName: item.dependency.libName,
        commit: item.dependency.commit,
        platforms: platforms.filter((platform) =>
          !getBlockedRequestedPlatforms(
            registry,
            item.dependency,
            platforms,
            configVars
          ).includes(platform)
        ),
      }))
      .filter((request) => request.platforms.length > 0);
    const estimate = estimateDownloadSpace(registry, downloadRequests);
    for (const evidence of estimate.evidence) debug(`[space] 下载容量依据: ${evidence}`);
    if (estimate.status === 'unknown' || !estimate.amount) {
      presentation.present({
        kind: 'scope', action: 'download-capacity-unknown', warnings: estimate.warnings,
      });
      debug(
        `[space] 下载容量预检跳过: requests=${downloadRequests.length}, status=${estimate.status}, warnings=${estimate.warnings.length}`
      );
    } else if (downloadRequests.length > 0) {
      const spaceCheck = await checkDiskSpace(storePath, estimate.amount.bytes);
      debug(
        `[space] 下载容量预检: requests=${downloadRequests.length}, estimated=${estimate.amount.bytes}, available=${spaceCheck.available}, required=${spaceCheck.required}, sufficient=${spaceCheck.sufficient}`
      );
      if (!spaceCheck.sufficient) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.IOERR,
          message: `磁盘空间不足: 预计需要 ${formatSize(spaceCheck.required)}，可用 ${formatSize(spaceCheck.available)}（含 1GB 安全余量）`,
        });
      }
      if (spaceCheck.available === 0) {
        presentation.present({ kind: 'scope', action: 'disk-space-unavailable' });
      }
    }
  }

  // 5. 预扫描额外平台（仅主项目 scope）
  params.reportStage?.('selecting-extra-platforms', `select-extra-platforms:${scopeName}`);
  if (scanExtraPlatforms && !yes && interactive) {
    const { KNOWN_PLATFORM_VALUES } = await import('../platform.js');
    const allLocalPlatforms = new Set<string>();
    for (const item of classified) {
      try {
        const stat = await fs.stat(item.localPath);
        if (!stat.isDirectory()) continue;
        const entries = await fs.readdir(item.localPath, { withFileTypes: true });
        entries
          .filter(e => e.isDirectory() && KNOWN_PLATFORM_VALUES.includes(e.name))
          .forEach(e => allLocalPlatforms.add(e.name));
      } catch (err) {
        if (isPathMissingError(err)) continue;
        presentation.present({
          kind: 'scope', action: 'extra-platform-scan-failed',
          reason:
            `[link] 本地平台预扫描失败: lib=${item.dependency.libName}, ` +
            `commit=${item.dependency.commit}, path=${item.localPath}, ` +
            `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
            `message=${(err as Error).message}`,
        });
        throw err;
      }
    }

    const extraPlatforms = [...allLocalPlatforms].filter(p => !platforms.includes(p));
    if (extraPlatforms.length > 0) {
      presentation.present({ kind: 'scope', action: 'extra-platforms-found', extraPlatforms });
      presentation.present({ kind: 'scope', action: 'blank-line' });

      const selectedPlatforms = await interaction.selectExtraPlatforms({
        requestId: `link:${projectRoot}:extra-platforms:${scopeName}`,
        projectRoot,
        scopeName,
        stage: 'extra-platform-selection',
        requestedPlatforms: platforms,
        extraPlatforms,
      });

      if (selectedPlatforms === LINK_INTERACTION_CANCELLED) {
        presentation.present({ kind: 'scope', action: 'cancelled' });
        return {
          status: 'cancelled',
          scopeName,
          stage: 'extra-platform-selection',
          reason: 'user-cancelled',
        };
      }

      finalLinkPlatforms = selectedPlatforms as string[];
      if (finalLinkPlatforms.length === 0) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.MISUSE,
          message: '至少需要选择一个平台',
        });
      }
      presentation.present({ kind: 'scope', action: 'blank-line' });
    }
  }

  // 6. 预扫描下载确认
  params.reportStage?.('confirming-downloads', `confirm-downloads:${scopeName}`);
  const downloadConfirmedLibs = new Set<string>();
  let skipAllDownloads = false;

  if (download && !yes) {
    const needDownloadItems: Array<{ libName: string; commit: string; reason: string }> = [];
    for (const item of classified) {
      const { dependency, status } = item;
      const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, configVars);
      const requestedPlatforms = platforms.filter(
        (platform) => !blockedPlatforms.includes(platform)
      );
      if (status === DependencyStatus.MISSING) {
        if (requestedPlatforms.length > 0) {
          const { missingRequested } = await inspectRequestedStoreState(
            dependency, requestedPlatforms, 'missing-batch', configVars
          );
          if (!missingRequested.length && !item.repairRequiredPlatforms?.length) continue;
          const reason = item.legacyIntegrityPlatforms?.length ? '升级历史缓存' :
            item.repairRequiredPlatforms?.length ? '修复缓存' : '缺失';
          needDownloadItems.push({
            libName: dependency.libName, commit: dependency.commit, reason,
          });
        }
      } else if (status === DependencyStatus.ABSORB) {
        const { missingRequested: missing } = await inspectRequestedStoreState(
          dependency, requestedPlatforms, 'top-level-local', configVars
        );
        if (missing.length > 0) {
          needDownloadItems.push({
            libName: dependency.libName, commit: dependency.commit,
            reason: `补充平台 [${missing.join(', ')}]`,
          });
        }
      } else if (status === DependencyStatus.LINK_NEW) {
        const { missingRequested: missing } = await inspectRequestedStoreState(
          dependency, requestedPlatforms, 'link-new', configVars
        );
        if (missing.length > 0) {
          needDownloadItems.push({
            libName: dependency.libName, commit: dependency.commit,
            reason: `补充平台 [${missing.join(', ')}]`,
          });
        }
      }
    }

    if (needDownloadItems.length > 0) {
      presentation.present({
        kind: 'scope', action: 'download-plan-found', dependencyCount: needDownloadItems.length,
      });
      for (const item of needDownloadItems) {
        presentation.present({ kind: 'scope', action: 'download-plan-item', ...item });
      }
      presentation.present({ kind: 'scope', action: 'blank-line' });

      const confirmed = await interaction.confirmDownloads({
        requestId: `link:${projectRoot}:download-confirmation:${scopeName}`,
        projectRoot,
        scopeName,
        stage: 'download-confirmation',
        items: needDownloadItems,
        defaultValue: true,
      });

      if (confirmed === LINK_INTERACTION_CANCELLED || !confirmed) {


        presentation.present({ kind: 'scope', action: 'downloads-skipped' });
        skipAllDownloads = true;
      } else {
        for (const item of needDownloadItems) {
          downloadConfirmedLibs.add(`${item.libName}@${item.commit}`);
        }
      }
      presentation.present({ kind: 'scope', action: 'blank-line' });
    }
  } else if (download && yes) {
    for (const item of classified) {
      downloadConfirmedLibs.add(`${item.dependency.libName}@${item.dependency.commit}`);
    }
  }

  // 7. 逐个处理依赖（LINKED/RELINK/REPLACE/ABSORB/LINK_NEW）
  params.reportStage?.('processing-scope-dependencies', `process-dependencies:${scopeName}`);
  for (const item of classified) {
      const { dependency, status, localPath, repairRequiredPlatforms } = item;
      const implicitOwner = implicitReferenceOwner(
        dependency,
        projectRoot,
        localPath,
        scope
      );

      await store.ensureCompatibleStore(storePath, dependency.libName, dependency.commit);

      switch (status) {
        case DependencyStatus.LINKED: {
          const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, configVars);
          const requestedPlatforms = platforms.filter(
            (platform) => !blockedPlatforms.includes(platform)
          );
          const isLinkedGeneral = await resolveGeneralStoreState(
            dependency, requestedPlatforms, 'top-level-existing', configVars
          );
          const linkedInitialPlatforms = isLinkedGeneral
            ? [GENERAL_PLATFORM]
            : (await inspectRequestedStoreState(
                dependency,
                requestedPlatforms,
                'top-level-existing',
                configVars
              )).actualExisting;
          if (linkedInitialPlatforms.length > 0) {
            await backfillStoreState(
              dependency,
              linkedInitialPlatforms,
              isLinkedGeneral,
              'top-level-existing'
            );
          }
          let linkedSupplementedPlatforms: string[] = [];
          if (!isLinkedGeneral) {
            const supplementResult = await platformSupplementCoordinator.execute({
              dependency,
              platforms,
              registry,
              storePath,
              storeCoordinator,
              stage: 'supplement',
              allowDownload: download && !dryRun,
              vars: configVars,
              useGitLightweightDownload: gitLightweightDownload,
              repairRequiredPlatforms,
              allowLegacyIntegrityUpgrade,
              generalLayoutConversions,
              platformLayoutConversions,
              presentation,
            });
            await registerNestedLibraryReferences(registry,
              supplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner,
              'supplement'
            );
            if (supplementResult.pendingPlatformConversion) {
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              break;
            }

            if (supplementResult.downloaded.length > 0) {
              linkedSupplementedPlatforms = supplementResult.downloaded;
            }
          }
          const { actualExisting: linkedExisting, satisfiedRequested } = await inspectRequestedStoreState(
            dependency, requestedPlatforms, 'top-level-existing', configVars
          );
          clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
          assertStoreRegistryState(
            registry,
            dependency.libName,
            dependency.commit,
            isLinkedGeneral ? [GENERAL_PLATFORM] : linkedExisting,
            isLinkedGeneral,
            'top-level-existing'
          );
          if (linkedSupplementedPlatforms.length > 0) {
            const linkedCommitPath = path.join(storePath, dependency.libName, dependency.commit);
            await projectCoordinator.apply({
              requestId: `top-level-existing:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'top-level-existing',
              libName: dependency.libName,
              commit: dependency.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'platform',
              storeCommitPath: linkedCommitPath,
              platforms: linkedExisting,
            });
            presentation.present({ kind: 'dependency', action: 'linked-supplemented',
              libName: dependency.libName, commit: dependency.commit,
              platforms: linkedSupplementedPlatforms });
          }
        if (isLinkedGeneral) {
          generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
        }
          break;
        }

        case DependencyStatus.RELINK: {
          const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, configVars);
          const requestedPlatforms = platforms.filter(
            (platform) => !blockedPlatforms.includes(platform)
          );
          const relinkCommitPath = path.join(storePath, dependency.libName, dependency.commit);
          const isRelinkGeneral = await resolveGeneralStoreState(
            dependency, requestedPlatforms, 'top-level-existing', configVars
          );
          const relinkInitialPlatforms = isRelinkGeneral
            ? [GENERAL_PLATFORM]
            : (await inspectRequestedStoreState(
                dependency,
                requestedPlatforms,
                'top-level-existing',
                configVars
              )).actualExisting;
          if (relinkInitialPlatforms.length > 0) {
            await backfillStoreState(
              dependency,
              relinkInitialPlatforms,
              isRelinkGeneral,
              'top-level-existing'
            );
          }

          if (isRelinkGeneral) {
            const sharedPath = path.join(relinkCommitPath, '_shared');
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              [GENERAL_PLATFORM],
              true,
              'top-level-existing'
            );
            await projectCoordinator.apply({
              requestId: `top-level-relink:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'top-level-existing',
              libName: dependency.libName,
              commit: dependency.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'general',
              storeSharedPath: sharedPath,
            });
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            presentation.present({ kind: 'dependency', action: 'general-relinked',
              libName: dependency.libName, commit: dependency.commit });
          } else {
            const relinkSupplementResult = await platformSupplementCoordinator.execute({
              dependency,
              platforms,
              registry,
              storePath,
              storeCoordinator,
              stage: 'supplement',
              allowDownload: download && !dryRun,
              vars: configVars,
              useGitLightweightDownload: gitLightweightDownload,
              repairRequiredPlatforms,
              allowLegacyIntegrityUpgrade,
              generalLayoutConversions,
              platformLayoutConversions,
              presentation,
            });
            await registerNestedLibraryReferences(registry,
              relinkSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner,
              'supplement'
            );
            if (relinkSupplementResult.pendingPlatformConversion) {
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              break;
            }

            const relinkState = await inspectRequestedStoreState(
              dependency, requestedPlatforms, 'top-level-existing', configVars
            );
            const {
              actualExisting: relinkExisting,
              satisfiedRequested,
            } = relinkState;
            clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);

            if (relinkExisting.length === 0) {
              const relinkAvailablePlatforms = relinkState.physicalPlatforms;
              presentation.present({ kind: 'dependency', action: 'platforms-skipped',
                libName: dependency.libName, commit: dependency.commit,
                requestedPlatforms: platforms, availablePlatforms: relinkAvailablePlatforms });
              const relinkLibKey = registry.getLibraryKey(
                dependency.libName,
                dependency.commit
              );
              const unavailable = registry.getLibrary(relinkLibKey)?.unavailablePlatforms ?? [];
              upsertLibraryAvailability(registry,
                dependency,
                [...unavailable, ...relinkState.missingRequested]
              );
              break;
            }

            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              relinkExisting,
              false,
              'top-level-existing'
            );
            await projectCoordinator.apply({
              requestId: `top-level-relink:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'top-level-existing',
              libName: dependency.libName,
              commit: dependency.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'platform',
              storeCommitPath: relinkCommitPath,
              platforms: relinkExisting,
            });

            if (relinkSupplementResult.downloaded.length > 0) {
              presentation.present({ kind: 'dependency', action: 'relinked-supplemented',
                libName: dependency.libName, commit: dependency.commit, platforms: relinkExisting });
            } else {
              presentation.present({ kind: 'dependency', action: 'relinked',
                libName: dependency.libName, commit: dependency.commit, platforms: relinkExisting });
            }
          }
          break;
        }

        case DependencyStatus.REPLACE: {
          const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, configVars);
          const requestedPlatforms = platforms.filter(
            (platform) => !blockedPlatforms.includes(platform)
          );
          const replaceSize = await getDirSize(localPath);
          const replaceCommitPath = path.join(storePath, dependency.libName, dependency.commit);
          const isReplaceGeneral = await resolveGeneralStoreState(
            dependency, requestedPlatforms, 'top-level-existing', configVars
          );
          const replaceInitialPlatforms = isReplaceGeneral
            ? [GENERAL_PLATFORM]
            : (await inspectRequestedStoreState(
                dependency,
                requestedPlatforms,
                'top-level-existing',
                configVars
              )).actualExisting;
          if (replaceInitialPlatforms.length > 0) {
            await backfillStoreState(
              dependency,
              replaceInitialPlatforms,
              isReplaceGeneral,
              'top-level-existing'
            );
          }

          if (isReplaceGeneral) {
            const sharedPath = path.join(replaceCommitPath, '_shared');
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              [GENERAL_PLATFORM],
              true,
              'top-level-existing'
            );
            await projectCoordinator.apply({
              requestId: `top-level-replace:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'top-level-existing',
              libName: dependency.libName,
              commit: dependency.commit,


              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'general',
              storeSharedPath: sharedPath,
            });
            savedBytes += replaceSize;
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            presentation.present({ kind: 'dependency', action: 'general-linked',
              libName: dependency.libName, commit: dependency.commit });
          } else {
            const replaceSupplementResult = await platformSupplementCoordinator.execute({
              dependency,
              platforms,
              registry,
              storePath,
              storeCoordinator,
              stage: 'supplement',
              allowDownload: download && !dryRun,
              vars: configVars,
              useGitLightweightDownload: gitLightweightDownload,
              repairRequiredPlatforms,
              allowLegacyIntegrityUpgrade,
              generalLayoutConversions,
              platformLayoutConversions,
              presentation,
            });
            await registerNestedLibraryReferences(registry,
              replaceSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner,
              'supplement'
            );
            if (replaceSupplementResult.pendingPlatformConversion) {
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              break;
            }

            const replaceState = await inspectRequestedStoreState(
              dependency, requestedPlatforms, 'top-level-existing', configVars
            );
            const {
              actualExisting: replaceExisting,
              satisfiedRequested,
            } = replaceState;
            clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);

            if (replaceExisting.length === 0) {
              const replaceAvailablePlatforms = replaceState.physicalPlatforms;
              presentation.present({ kind: 'dependency', action: 'platforms-skipped',
                libName: dependency.libName, commit: dependency.commit,
                requestedPlatforms: platforms, availablePlatforms: replaceAvailablePlatforms });
              const replaceLibKey = registry.getLibraryKey(
                dependency.libName,
                dependency.commit
              );
              const unavailable = registry.getLibrary(replaceLibKey)?.unavailablePlatforms ?? [];
              upsertLibraryAvailability(registry,
                dependency,
                [...unavailable, ...replaceState.missingRequested]
              );
              break;
            }

            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              replaceExisting,
              false,
              'top-level-existing'
            );
            await projectCoordinator.apply({
              requestId: `top-level-replace:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'top-level-existing',
              libName: dependency.libName,
              commit: dependency.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'platform',
              storeCommitPath: replaceCommitPath,
              platforms: replaceExisting,
            });
            savedBytes += replaceSize;

            if (replaceSupplementResult.downloaded.length > 0) {
              presentation.present({ kind: 'dependency', action: 'replaced-supplemented',
                libName: dependency.libName, commit: dependency.commit, platforms: replaceExisting });
            } else {
              presentation.present({ kind: 'dependency', action: 'replaced',
                libName: dependency.libName, commit: dependency.commit, platforms: replaceExisting });
            }
          }
          break;
        }

        case DependencyStatus.ABSORB: {
          const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, configVars);
          const requestedPlatforms = platforms.filter(
            (platform) => !blockedPlatforms.includes(platform)
          );
          const storeCommitPath = path.join(storePath, dependency.libName, dependency.commit);
          const { KNOWN_PLATFORM_VALUES } = await import('../platform.js');
          const localDirEntries = await fs.readdir(localPath, { withFileTypes: true });
          const localPlatforms = localDirEntries
            .filter(entry => entry.isDirectory() && KNOWN_PLATFORM_VALUES.includes(entry.name))
            .map(entry => entry.name);

          const requestedTargets = [...new Set(
            requestedPlatforms.flatMap((platform) =>
              getRequestedPlatformTargets(platform, dependency.sparse, configVars)
            )
          )];
          const finalPlatforms = localPlatforms.filter(
            (platform) => requestedTargets.includes(platform)
          );

          if (finalPlatforms.length === 0 && localPlatforms.length > 0) {
            presentation.present({ kind: 'dependency', action: 'local-platforms-skipped',
              libName: dependency.libName, commit: dependency.commit,
              requestedPlatforms: platforms, platforms: localPlatforms });
            const absorbLibKey = registry.getLibraryKey(
              dependency.libName,
              dependency.commit
            );
            const unavailable = registry.getLibrary(absorbLibKey)?.unavailablePlatforms ?? [];
            const missingRequested = resolveRequestedPlatformsByActual(
              requestedPlatforms,
              dependency.sparse,
              localPlatforms,
              configVars
            ).missingRequested;
            upsertLibraryAvailability(registry, dependency, [...unavailable, ...missingRequested]);
            break;
          }

          presentation.present({ kind: 'dependency', action: 'local-analysis-started',
            libName: dependency.libName, commit: dependency.commit });
          const absorbSize = await getDirSize(localPath);

          const progressTracker = progress.createImportProgress({
            name: `  移入 Store`, total: absorbSize, showSpeed: true,
          });

          let progressStarted = false;
          let absorbResult: AbsorbResult;
          try {
            const importOptions = {
              libDir: localPath,
              libName: dependency.libName,
              commit: dependency.commit,
              branch: dependency.branch,
              url: dependency.url,
              excludeDeleteDirs: dependency.excludeDeleteDirs,
              sourceKind: 'local' as const,
              allowLegacyIntegrityUpgrade,
              totalSize: absorbSize,
              onProgress: (copied: number, _total: number) => {
                if (!progressStarted) {
                  progressStarted = true;
                  progressTracker.start();
                }
                progressTracker.update(copied);
              },
            };
            if (localPlatforms.length === 0) {
              const generalResult = await storeCoordinator.apply({
                mode: 'general',
                stage: 'top-level-local',
                ...importOptions,
                replaceIntegrityTargets: (repairRequiredPlatforms ?? []).filter(
                  (target) => target === GENERAL_PLATFORM
                ),
              });
              absorbResult = {
                platformPaths: {},
                sharedPath: generalResult.sharedPath,
                skippedPlatforms: [],
                nestedLibraries: generalResult.nestedLibraries,
              };
            } else {
              absorbResult = await storeCoordinator.apply({
                mode: 'platforms',
                stage: 'top-level-local',
                ...importOptions,
                platforms: finalPlatforms,
                replaceIntegrityTargets: (repairRequiredPlatforms ?? []).filter(
                  (target) => target !== GENERAL_PLATFORM
                ),
              });
            }
          } finally {
            if (progressStarted) progressTracker.stop();
          }

          await registerNestedLibraryReferences(registry,
            absorbResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner,
            'top-level-local'
          );

          let absorbLinkPlatforms = [...Object.keys(absorbResult.platformPaths), ...absorbResult.skippedPlatforms];

          if (absorbLinkPlatforms.length > 0) {
            const absorbSupplementResult = await platformSupplementCoordinator.execute({
              dependency,
              platforms,
              registry,
              storePath,
              storeCoordinator,
              stage: 'supplement',
              allowDownload: download && !dryRun,
              vars: configVars,
              useGitLightweightDownload: gitLightweightDownload,
              repairRequiredPlatforms,
              allowLegacyIntegrityUpgrade,
              generalLayoutConversions,
              platformLayoutConversions,
              presentation,
            });
            await registerNestedLibraryReferences(registry,
              absorbSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner,
              'supplement'
            );
            if (absorbSupplementResult.pendingPlatformConversion) {
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              break;
            }

            if (absorbSupplementResult.downloaded.length > 0) {
              absorbLinkPlatforms = [...absorbLinkPlatforms, ...absorbSupplementResult.downloaded];
            }

            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              absorbLinkPlatforms,
              false,
              'top-level-local'
            );
            await projectCoordinator.apply({
              requestId: `top-level-local:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'top-level-local',
              libName: dependency.libName,
              commit: dependency.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'platform',
              storeCommitPath,
              platforms: absorbLinkPlatforms,
            });

            if (absorbSupplementResult.downloaded.length > 0) {
              presentation.present({ kind: 'dependency', action: 'absorbed-supplemented',
                libName: dependency.libName, commit: dependency.commit, platforms: absorbLinkPlatforms });
            } else {
              presentation.present({ kind: 'dependency', action: 'absorbed',
                libName: dependency.libName, commit: dependency.commit, platforms: absorbLinkPlatforms });
            }
          } else {
            const sharedPath = path.join(storeCommitPath, '_shared');
            // General 导入已经由 Store 协调器确认物理内容和登记一致，此处只消费结果创建项目副本。
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              [GENERAL_PLATFORM],
              true,
              'top-level-local'
            );
            await projectCoordinator.apply({
              requestId: `top-level-local:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'top-level-local',
              libName: dependency.libName,
              commit: dependency.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'general',
              storeSharedPath: sharedPath,
              replacementAuthorization: 'verified-local-absorb',
            });
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            presentation.present({ kind: 'dependency', action: 'general-absorbed',
              libName: dependency.libName, commit: dependency.commit });
          }
          break;
        }

        case DependencyStatus.MISSING:
          break;

        case DependencyStatus.LINK_NEW: {
          const linkNewCommitPath = path.join(storePath, dependency.libName, dependency.commit);
          const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, configVars);
          const requestedPlatforms = platforms.filter(
            (platform) => !blockedPlatforms.includes(platform)
          );
          const linkNewInitialState = await inspectRequestedStoreState(
            dependency, requestedPlatforms, 'link-new', configVars
          );
          const missing = linkNewInitialState.missingRequested;
          const linkNewInitialGeneral = await resolveGeneralStoreState(
            dependency,
            requestedPlatforms,
            'link-new',
            configVars
          );
          const linkNewInitialPlatforms = linkNewInitialGeneral
            ? [GENERAL_PLATFORM]
            : linkNewInitialState.actualExisting;
          if (linkNewInitialPlatforms.length > 0) {
            await backfillStoreState(
              dependency,
              linkNewInitialPlatforms,
              linkNewInitialGeneral,
              'link-new'
            );
          }
          const repairRequiredSet = new Set(repairRequiredPlatforms ?? []);
          const repairDownloadTargets = missing.filter((platform) => repairRequiredSet.has(platform));
          const isRepairingGeneral = repairRequiredSet.has(GENERAL_PLATFORM);

          const linkNewLibId = `${dependency.libName}@${dependency.commit}`;
          if (missing.length > 0 && !skipAllDownloads && downloadConfirmedLibs.has(linkNewLibId)) {
            if (repairDownloadTargets.length > 0 || isRepairingGeneral) {
              const repairTargetText = repairDownloadTargets.length > 0
                ? repairDownloadTargets.join(', ')
                : GENERAL_PLATFORM;
              debug(`${dependency.libName} ${repairTargetText} 本地缓存不完整，开始重新下载`);
            } else {
              presentation.present({ kind: 'dependency', action: 'download-started',
                libName: dependency.libName, commit: dependency.commit, platforms: missing });
            }
            const linkNewLibKey = registry.getLibraryKey(dependency.libName, dependency.commit);
            const linkNewHistoryLib = registry.getLibrary(linkNewLibKey);

            const linkNewMonitor = progress.createDownloadProgress({
              name: `  ${dependency.libName}`, estimatedSize: linkNewHistoryLib?.size,
            });

            let downloadResult: Awaited<ReturnType<typeof downloadThroughCoordinator>>;
            try {
              downloadResult = await downloadThroughCoordinator({
                url: dependency.url, commit: dependency.commit, branch: dependency.branch,
                libName: dependency.libName, platforms: missing, sparse: dependency.sparse, vars: configVars,
                excludeDeleteDirs: dependency.excludeDeleteDirs,
                useGitLightweightDownload: gitLightweightDownload,
                onTempDirCreated: (_tempDir, libDir) => { linkNewMonitor.start(libDir); },
                onHeartbeat: (message) => { linkNewMonitor.heartbeat(message); },
              }, 'link-new', repairDownloadTargets.length > 0 || isRepairingGeneral ? 'integrity-repair' : 'normal');
            } catch (err) {
              if (repairDownloadTargets.length > 0 || isRepairingGeneral) {
                const repairTargetText = repairDownloadTargets.length > 0
                  ? repairDownloadTargets.join(', ')
                  : GENERAL_PLATFORM;
                presentation.present({ kind: 'dependency', action: 'integrity-repair-failed',
                  libName: dependency.libName, commit: dependency.commit,
                  platforms: [repairTargetText] });
                presentation.present({ kind: 'dependency', action: 'reset-hint',
                  libName: dependency.libName });
                debug(`${dependency.libName} 下载失败: ${(err as Error).message}`);
              }
              throw err;
            } finally {
              await linkNewMonitor.stop();
            }

            if (downloadResult.cleanedPlatforms.length > 0) {
              presentation.present({ kind: 'dependency', action: 'download-filtered',
                libName: dependency.libName, platforms: downloadResult.cleanedPlatforms });
            }

            try {
              const assessment = assessDownloadResult(
                missing,
                dependency.sparse,
                downloadResult,
                configVars
              );
              clearSatisfiedAutoUnavailablePlatforms(registry, dependency, assessment.satisfiedRequested);
              const filteredDownloaded = assessment.downloadedRequested;
              if (filteredDownloaded.length > 0) {
                if (await queuePlatformLayoutConversionIfNeeded(
                  platformLayoutConversions,
                  registry,
                  dependency,
                  downloadResult,
                  filteredDownloaded,
                  'link-new-download',
                  configVars,
                  gitLightweightDownload,
                  presentation
                )) {
                  generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
                } else {
                const linkNewAbsorbResult = await storeCoordinator.apply({
                  mode: 'platforms',
                  requestId: downloadResult.requestId,
                  stage: 'link-new',
                  libDir: downloadResult.libDir,
                  platforms: filteredDownloaded,
                  libName: dependency.libName,
                  commit: dependency.commit,
                  branch: dependency.branch,
                  url: dependency.url,
                  excludeDeleteDirs: dependency.excludeDeleteDirs,
                  sourceKind: 'download',
                  allowLegacyIntegrityUpgrade,
                  replaceIntegrityTargets: (repairRequiredPlatforms ?? []).filter(
                    (target) => target !== GENERAL_PLATFORM
                  ),
                });
                assertStoreRegistryState(
                  registry,
                  dependency.libName,
                  dependency.commit,
                  filteredDownloaded,
                  false,
                  'link-new'
                );
                await registerNestedLibraryReferences(registry,
                  linkNewAbsorbResult.nestedLibraries,
                  implicitStoreReferences,
                  implicitOwner,
                  'link-new'
                );
                const repaired = [
                  ...filteredDownloaded.filter((platform) => repairRequiredSet.has(platform)),
                  ...(repairRequiredSet.has(SHARED_PLATFORM) ? [SHARED_PLATFORM] : []),
                ];
                if (repaired.length > 0) {
                  presentation.present({ kind: 'dependency', action: 'integrity-repaired',
                    libName: dependency.libName, commit: dependency.commit, platforms: repaired });
                }
                }
              }
            } finally {
              if (!platformLayoutConversions.retainsTempDir(downloadResult.tempDir)) {
                await cleanupDownloadTempDir(downloadResult.tempDir, {
                  libName: dependency.libName,
                  commit: dependency.commit,
                  stage: 'link-new-import',
                });
              }
            }
          }

          const linkNewState = await inspectRequestedStoreState(
            dependency, requestedPlatforms, 'link-new', configVars
          );
          const {
            actualExisting: linkNewExisting,
            satisfiedRequested,
          } = linkNewState;
          clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
          const isLinkNewGeneral = await resolveGeneralStoreState(
            dependency, requestedPlatforms, 'link-new', configVars
          );

          if (isLinkNewGeneral) {
            const sharedPath = path.join(linkNewCommitPath, '_shared');
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              [GENERAL_PLATFORM],
              true,
              'link-new'
            );
            await projectCoordinator.apply({
              requestId: `link-new:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'link-new',
              libName: dependency.libName,
              commit: dependency.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'general',
              storeSharedPath: sharedPath,
            });
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            if (isRepairingGeneral) {
              presentation.present({ kind: 'dependency', action: 'integrity-repaired',
                libName: dependency.libName, commit: dependency.commit,
                platforms: [GENERAL_PLATFORM] });
            } else {
              presentation.present({ kind: 'dependency', action: 'general-created',
                libName: dependency.libName, commit: dependency.commit });
            }
          } else if (linkNewExisting.length === 0) {
            const availablePlatforms = linkNewState.physicalPlatforms;
            presentation.present({ kind: 'dependency', action: 'unsupported-platforms',
              libName: dependency.libName, commit: dependency.commit,
              requestedPlatforms: platforms, availablePlatforms });
            const linkNewLibKey = registry.getLibraryKey(
              dependency.libName,
              dependency.commit
            );
            const unavailable = registry.getLibrary(linkNewLibKey)?.unavailablePlatforms ?? [];
            upsertLibraryAvailability(registry,
              dependency,
              [...unavailable, ...linkNewState.missingRequested]
            );
            break;
          } else {
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              linkNewExisting,
              false,
              'link-new'
            );
            await projectCoordinator.apply({
              requestId: `link-new:${dependency.libName}@${dependency.commit}:${localPath}`,
              stage: 'link-new',
              libName: dependency.libName,
              commit: dependency.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'platform',
              storeCommitPath: linkNewCommitPath,
              platforms: linkNewExisting,
            });
            presentation.present({ kind: 'dependency', action: 'linked',
              libName: dependency.libName, commit: dependency.commit, platforms: linkNewExisting });
          }
          break;
        }
      }

      // 本地链接集合由本次请求及 sparse 映射决定，不能使用 Store 中全部可用平台。
      const { actualExisting: desiredLocalPlatforms } = await inspectRequestedStoreState(
        dependency,
        finalLinkPlatforms,
        status === DependencyStatus.ABSORB
          ? 'top-level-local'
          : status === DependencyStatus.LINK_NEW
            ? 'link-new'
            : status === DependencyStatus.MISSING
              ? 'missing-batch'
              : 'top-level-existing',
        configVars
      );
      debug(
        `[link-registry] 本地平台清理准备: lib=${dependency.libName}, commit=${dependency.commit}, ` +
        `requested=${finalLinkPlatforms.join(',')}, desired=${desiredLocalPlatforms.join(',')}, local=${localPath}`
      );
      await projectCoordinator.cleanupExtraPlatforms({
        requestId: `top-level-extra-platforms:${dependency.libName}@${dependency.commit}:${localPath}`,
        stage: 'top-level-extra-platform-cleanup',
        libName: dependency.libName,
        commit: dependency.commit,
        projectRoot,
        targetPath: localPath,
        desiredPlatforms: desiredLocalPlatforms,
      });
      await tx.save();
    }

    // 8. 并行处理 MISSING 依赖
    params.reportStage?.(
      'downloading-missing-dependencies',
      `download-missing-dependencies:${scopeName}`
    );
    const missingItems = classified.filter((c) => c.status === DependencyStatus.MISSING);

    if (missingItems.length > 0 && download && !skipAllDownloads) {
      const toDownload = missingItems.filter((item) => {
        const libId = `${item.dependency.libName}@${item.dependency.commit}`;
        return downloadConfirmedLibs.has(libId);
      });

      if (toDownload.length > 0) {
        params.reportStage?.(
          'downloading-missing-dependencies',
          `download-and-import-dependencies:${scopeName}`
        );
        presentation.present({
          kind: 'scope',
          action: 'parallel-download-started',
          requested: toDownload.length,
          concurrency,
        });
        presentation.present({ kind: 'scope', action: 'blank-line' });

        const multiBarManager = progress.createParallelProgress(interactive);
        const presentationFailures = new Set<unknown>();
        const downloadLimit = pLimit(concurrency);

        const results = await runParallelDownloadBatch<MissingDependencyBatchResult>(
          (register) => {
            const parallelPresentation = trackPresentationFailures(
              multiBarManager
                ? presentation.forParallelProgress(multiBarManager)
                : presentation,
              presentationFailures
            );
            for (const item of toDownload) {
              register(downloadLimit(async () => {
            const {
              dependency,
              localPath,
              repairRequiredPlatforms = [],
            } = item;
            const implicitOwner = implicitReferenceOwner(
              dependency,
              projectRoot,
              localPath,
              scope
            );
            const repairRequiredSet = new Set(repairRequiredPlatforms);
            let downloadCompleted = false;

            try {
              const storeCommitPath = path.join(storePath, dependency.libName, dependency.commit);
              const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, configVars);
              const requestedPlatforms = platforms.filter(
                (platform) => !blockedPlatforms.includes(platform)
              );
              if (requestedPlatforms.length === 0) {
                parallelPresentation.present({
                  kind: 'dependency', action: 'requested-platforms-skipped',
                  libName: dependency.libName, commit: dependency.commit, platforms,
                });
                if (await projectCoordinator.cleanupEmptyDirectory({
                  requestId: `missing-empty:${dependency.libName}@${dependency.commit}:${localPath}`,
                  stage: 'missing-batch',
                  libName: dependency.libName,
                  commit: dependency.commit,
                  projectRoot,
                  targetPath: localPath,


                  reason: 'missing-no-requested-platforms',
                })) {
                  parallelPresentation.present({
                    kind: 'dependency', action: 'empty-directory-removed',
                    libName: dependency.libName, commit: dependency.commit,
                  });
                }
                return {
                  success: false,
                  name: dependency.libName,
                  skipped: true,
                  skippedPlatforms: blockedPlatforms,
                  unsupported: true,
                };
              }
              const requestedState = await inspectRequestedStoreState(
                dependency,
                requestedPlatforms,
                'missing-batch',
                configVars
              );
              const sharedRepairRequired = repairRequiredSet.has(SHARED_PLATFORM);
              // `_shared` 修复需要重新下载当前平台以取得同一提交的完整根内容。
              // 平台目录本身继续保留，下载产物只授权替换 `_shared`。
              const existing = sharedRepairRequired
                ? []
                : requestedState.actualExisting.filter(
                    (platform) => !repairRequiredSet.has(platform)
                  );
              debug(
                `[link] 批量 Store 修复状态: lib=${dependency.libName}, ` +
                  `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
                  `physical=${requestedState.actualExisting.join(',') || 'none'}, ` +
                  `repairTargets=${[...repairRequiredSet].join(',') || 'none'}, ` +
                  `sharedRepair=${sharedRepairRequired}, ` +
                  `linkableBeforeDownload=${existing.join(',') || 'none'}, ` +
                  `decision=${sharedRepairRequired ? 'download-for-shared-replacement' : 'use-platform-state'}`
              );
              if (existing.length > 0) {
                await backfillStoreState(
                  dependency,
                  existing,
                  false,
                  'missing-batch'
                );
              }
              const {
                missingRequested: missing,
                satisfiedRequested,
              } = resolveRequestedPlatformsByActual(
                requestedPlatforms,
                dependency.sparse,
                existing,
                configVars
              );
              clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);

              if (missing.length === 0) {
                if (existing.length === 0) {
                  parallelPresentation.present({
                    kind: 'dependency', action: 'no-linkable-artifacts',
                    libName: dependency.libName, commit: dependency.commit,
                    requestedPlatforms,
                  });
                  if (await projectCoordinator.cleanupEmptyDirectory({
                    requestId: `missing-empty:${dependency.libName}@${dependency.commit}:${localPath}`,
                    stage: 'missing-batch',
                    libName: dependency.libName,
                    commit: dependency.commit,
                    projectRoot,
                    targetPath: localPath,
                    reason: 'missing-no-store-platforms',
                  })) {
                    parallelPresentation.present({
                      kind: 'dependency', action: 'empty-directory-removed',
                      libName: dependency.libName, commit: dependency.commit,
                    });
                  }
                  return {
                    success: false,
                    name: dependency.libName,
                    skipped: true,
                    skippedPlatforms: requestedPlatforms,
                  };
                }
                parallelPresentation.present({
                  kind: 'dependency', action: 'existing-link-started',
                  libName: dependency.libName, commit: dependency.commit,
                });
                assertStoreRegistryState(
                  registry,
                  dependency.libName,
                  dependency.commit,
                  existing,
                  false,
                  'missing-batch'
                );
                await projectCoordinator.apply({
                  requestId: `missing-existing:${dependency.libName}@${dependency.commit}:${localPath}`,
                  stage: 'missing-batch',
                  libName: dependency.libName,
                  commit: dependency.commit,
                  projectRoot,
                  linkedPath: path.relative(projectRoot, localPath),
                  targetPath: localPath,
                  layout: 'platform',
                  storeCommitPath,
                  platforms: existing,
                });
                parallelPresentation.present({
                  kind: 'dependency', action: 'batch-existing-linked', libName: dependency.libName,
                  commit: dependency.commit, platforms: existing,
                });
                linkedMissingDependencyKeys.add(
                  dependencyIdentityKey(dependency, localPath)
                );
                return { success: true, name: dependency.libName, downloadedPlatforms: existing, skippedPlatforms: [] };
              }

              const dlLibKey = registry.getLibraryKey(dependency.libName, dependency.commit);
              const historyLib = registry.getLibrary(dlLibKey);
              const unavailablePlatforms = blockedPlatforms;
              const dlToDownload = missing.filter(p => !unavailablePlatforms.includes(p));
              const knownUnavailable = missing.filter(p => unavailablePlatforms.includes(p));

              if (dlToDownload.length === 0) {
                if (knownUnavailable.length > 0) {
                  parallelPresentation.present({
                    kind: 'dependency', action: 'supplement-skipped',
                    libName: dependency.libName, commit: dependency.commit,
                    platforms: knownUnavailable,
                  });
                }
                if (await projectCoordinator.cleanupEmptyDirectory({
                  requestId: `missing-empty:${dependency.libName}@${dependency.commit}:${localPath}`,
                  stage: 'missing-batch',
                  libName: dependency.libName,
                  commit: dependency.commit,
                  projectRoot,
                  targetPath: localPath,
                  reason: 'missing-no-download-targets',
                })) {
                  parallelPresentation.present({
                    kind: 'dependency', action: 'empty-directory-removed',
                    libName: dependency.libName, commit: dependency.commit,
                  });
                }
                return { success: false, name: dependency.libName, skipped: true, skippedPlatforms: missing, unsupported: true };
              }

              const repairDownloadTargets = dlToDownload.filter((platform) => repairRequiredSet.has(platform));
              const isRepairingGeneral = repairRequiredSet.has(GENERAL_PLATFORM);
              if (repairDownloadTargets.length === 0 && !isRepairingGeneral) {
                parallelPresentation.present({
                  kind: 'dependency', action: 'batch-download-started',
                  libName: dependency.libName, commit: dependency.commit,
                  platforms: dlToDownload,
                });
              } else {
                const repairTargetText = repairDownloadTargets.length > 0
                  ? repairDownloadTargets.join(', ')
                  : GENERAL_PLATFORM;
                debug(`${dependency.libName} ${repairTargetText} 本地缓存不完整，开始重新下载`);
              }
              const estimatedSize = historyLib?.size;

              const downloadMonitor = progress.createDownloadProgress({
                name: `  ${dependency.libName}`, estimatedSize,
                manager: multiBarManager ?? undefined,
              });

              let downloadResult: Awaited<ReturnType<typeof downloadThroughCoordinator>>;
              try {
                downloadResult = await downloadThroughCoordinator({
                  url: dependency.url, commit: dependency.commit, branch: dependency.branch,
                  libName: dependency.libName, platforms: dlToDownload, sparse: dependency.sparse,
                  excludeDeleteDirs: dependency.excludeDeleteDirs,
                  vars: configVars,
                  useGitLightweightDownload: gitLightweightDownload,
                  onTempDirCreated: (_tempDir, libDir) => { downloadMonitor.start(libDir); },
                  onHeartbeat: (message) => { downloadMonitor.heartbeat(message); },
                }, 'missing-batch', repairDownloadTargets.length > 0 || isRepairingGeneral ? 'integrity-repair' : 'normal');
              } finally {
                await downloadMonitor.stop();
              }
              downloadCompleted = true;

              if (downloadResult.cleanedPlatforms.length > 0) {
                parallelPresentation.present({
                  kind: 'dependency', action: 'download-filtered',
                  libName: dependency.libName, commit: dependency.commit,
                  platforms: downloadResult.cleanedPlatforms,
                });
              }

              try {
                const assessment = assessDownloadResult(
                  dlToDownload,
                  dependency.sparse,
                  downloadResult,
                  configVars
                );
                logDownloadAssessment(
                  dependency,
                  dlToDownload,
                  downloadResult,
                  assessment,
                  'parallel-download'
                );
                clearSatisfiedAutoUnavailablePlatforms(registry, dependency, assessment.satisfiedRequested);

                if (assessment.isPureGeneral) {
                  const compatibility = await resolveGeneralDownloadCompatibility(registry, storePath,
                    dependency,
                    requestedPlatforms,
                    downloadResult,
                    'missing-batch',
                    configVars,
                    storeCoordinator
                  );
                  if (compatibility.mode === 'convert-platform-layout') {
                    await generalLayoutConversions.register(
                      dependency,
                      downloadResult,
                      'parallel-download',
                      configVars,
                      codepacPlatforms,
                      { disableSparse: false }
                    );
                    assertStoreRegistryState(
                      registry,
                      dependency.libName,
                      dependency.commit,
                      compatibility.platforms,
                      false,
                      'missing-batch'
                    );
                    if (compatibility.deferProjectLink) {
                      debug(
                        `[link-layout] 旧平台目录缺失，项目链接等待统一转换: ` +
                          `lib=${dependency.libName}, commit=${dependency.commit}, ` +
                          `path=${localPath}, platforms=${compatibility.platforms.join(',')}, ` +
                          'action=defer-project-link-to-layout-conversion'
                      );
                    } else {
                      await projectCoordinator.apply({
                        requestId: `missing-layout-pending:${dependency.libName}@${dependency.commit}:${localPath}`,
                        stage: 'missing-batch',
                        libName: dependency.libName,
                        commit: dependency.commit,
                        projectRoot,
                        linkedPath: path.relative(projectRoot, localPath),
                        targetPath: localPath,
                        layout: 'platform',
                        storeCommitPath,
                        platforms: compatibility.platforms,
                      });
                    }
                    parallelPresentation.present({
                      kind: 'dependency', action: 'general-conversion-pending',
                      libName: dependency.libName, commit: dependency.commit,
                      platforms: compatibility.platforms,
                    });
                    generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
                    linkedMissingDependencyKeys.add(
                      dependencyIdentityKey(dependency, localPath)
                    );
                    return {
                      success: true,
                      name: dependency.libName,
                      downloadedPlatforms: compatibility.platforms,
                      skippedPlatforms: [],
                    };
                  }
                  await storeCoordinator.apply({
                    mode: 'general',
                    requestId: downloadResult.requestId,
                    stage: 'missing-batch',
                    libDir: downloadResult.libDir,
                    libName: dependency.libName,
                    commit: dependency.commit,
                    branch: dependency.branch,
                    url: dependency.url,
                    excludeDeleteDirs: dependency.excludeDeleteDirs,
                    sourceKind: 'download',
                    allowLegacyIntegrityUpgrade,
                    replaceIntegrityTargets: (repairRequiredPlatforms ?? []).filter(
                      (platform) => platform === GENERAL_PLATFORM
                    ),
                  });
                  assertStoreRegistryState(
                    registry,
                    dependency.libName,
                    dependency.commit,
                    [GENERAL_PLATFORM],
                    true,
                    'missing-batch'
                  );
                  const sharedPath = path.join(storeCommitPath, '_shared');
                  await projectCoordinator.apply({
                    requestId: `missing-general:${dependency.libName}@${dependency.commit}:${localPath}`,
                    stage: 'missing-batch',
                    libName: dependency.libName,
                    commit: dependency.commit,
                    projectRoot,
                    linkedPath: path.relative(projectRoot, localPath),
                    targetPath: localPath,
                    layout: 'general',
                    storeSharedPath: sharedPath,
                  });
                  generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
                  if (isRepairingGeneral) {
                    parallelPresentation.present({
                      kind: 'dependency', action: 'integrity-repaired',
                      libName: dependency.libName, commit: dependency.commit,
                      platforms: [GENERAL_PLATFORM],
                    });
                  } else if (repairDownloadTargets.length > 0) {
                    parallelPresentation.present({
                      kind: 'dependency', action: 'integrity-repaired',
                      libName: dependency.libName, commit: dependency.commit,
                      platforms: repairDownloadTargets,
                    });
                  } else {
                    parallelPresentation.present({
                      kind: 'dependency', action: 'downloaded-general',
                      libName: dependency.libName, commit: dependency.commit,
                    });
                  }
                  linkedMissingDependencyKeys.add(
                    dependencyIdentityKey(dependency, localPath)
                  );
                  return { success: true, name: dependency.libName, downloadedPlatforms: [GENERAL_PLATFORM], skippedPlatforms: [], isGeneral: true };
                }

                const filteredDownloaded = assessment.downloadedRequested;
                const newUnavailable = assessment.unavailableRequested;
                if (newUnavailable.length > 0) {
                  const updatedUnavailable = [...new Set([...unavailablePlatforms, ...newUnavailable])];
                  upsertLibraryAvailability(registry, dependency, updatedUnavailable);
                  parallelPresentation.present({
                    kind: 'dependency', action: 'unavailable-recorded',
                    libName: dependency.libName, commit: dependency.commit,
                    platforms: newUnavailable,
                  });
                }

                if (filteredDownloaded.length > 0) {
                  if (await queuePlatformLayoutConversionIfNeeded(
                    platformLayoutConversions,
                    registry,
                    dependency,
                    downloadResult,
                    filteredDownloaded,
                    'parallel-download',
                    configVars,
                    gitLightweightDownload,
                    parallelPresentation
                  )) {
                    generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
                    linkedMissingDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
                    return {
                      success: true,
                      name: dependency.libName,
                      downloadedPlatforms: [GENERAL_PLATFORM],
                      skippedPlatforms: [],
                      isGeneral: true,
                    };
                  }
                  const downloadAbsorbResult = await storeCoordinator.apply({
                    mode: 'platforms',
                    requestId: downloadResult.requestId,
                    stage: 'missing-batch',
                    libDir: downloadResult.libDir,
                    platforms: filteredDownloaded,
                    libName: dependency.libName,
                    commit: dependency.commit,
                    branch: dependency.branch,
                    url: dependency.url,
                    excludeDeleteDirs: dependency.excludeDeleteDirs,
                    sourceKind: 'download',
                    allowLegacyIntegrityUpgrade,
                    replaceIntegrityTargets: repairRequiredPlatforms.filter(
                      (target) => target !== GENERAL_PLATFORM
                    ),
                  });
                  assertStoreRegistryState(
                    registry,
                    dependency.libName,
                    dependency.commit,
                    filteredDownloaded,
                    false,
                    'missing-batch'
                  );
                  await registerNestedLibraryReferences(registry,
                    downloadAbsorbResult.nestedLibraries,
                    implicitStoreReferences,
                    implicitOwner,
                    'missing-batch'
                  );
                }

                const linkPlatforms = [...existing, ...filteredDownloaded];
                if (linkPlatforms.length === 0) {
                  parallelPresentation.present({
                    kind: 'dependency', action: 'downloaded-no-platforms',
                    libName: dependency.libName, commit: dependency.commit,
                    requestedPlatforms,
                  });
                  if (await projectCoordinator.cleanupEmptyDirectory({
                    requestId: `missing-empty:${dependency.libName}@${dependency.commit}:${localPath}`,
                    stage: 'missing-batch',
                    libName: dependency.libName,
                    commit: dependency.commit,
                    projectRoot,
                    targetPath: localPath,
                    reason: 'missing-download-produced-no-platforms',
                  })) {
                    parallelPresentation.present({
                      kind: 'dependency', action: 'empty-directory-removed',
                      libName: dependency.libName, commit: dependency.commit,
                    });
                  }
                  return {
                    success: false,
                    name: dependency.libName,
                    skipped: true,
                    skippedPlatforms: requestedPlatforms,
                  };
                }

                assertStoreRegistryState(
                  registry,
                  dependency.libName,
                  dependency.commit,
                  linkPlatforms,
                  false,
                  'missing-batch'
                );
                await projectCoordinator.apply({
                  requestId: `missing-platform:${dependency.libName}@${dependency.commit}:${localPath}`,
                  stage: 'missing-batch',
                  libName: dependency.libName,
                  commit: dependency.commit,
                  projectRoot,
                  linkedPath: path.relative(projectRoot, localPath),
                  targetPath: localPath,
                  layout: 'platform',
                  storeCommitPath,
                  platforms: linkPlatforms,
                  refreshSharedContent: repairRequiredSet.has(SHARED_PLATFORM),
                });

                const notLinkedPlatforms = resolveRequestedPlatformsByActual(
                  requestedPlatforms,
                  dependency.sparse,
                  linkPlatforms,
                  configVars
                ).missingRequested;
                const repaired = [
                  ...filteredDownloaded.filter((platform) => repairRequiredSet.has(platform)),
                  ...(repairRequiredSet.has(SHARED_PLATFORM) ? [SHARED_PLATFORM] : []),
                ];
                if (repaired.length > 0) {
                  parallelPresentation.present({
                    kind: 'dependency', action: 'integrity-repaired',
                    libName: dependency.libName, commit: dependency.commit,
                    platforms: repaired,
                  });
                } else {
                  parallelPresentation.present({
                    kind: 'dependency', action: 'downloaded',
                    libName: dependency.libName, commit: dependency.commit,
                    platforms: linkPlatforms,
                  });
                }
                linkedMissingDependencyKeys.add(
                  dependencyIdentityKey(dependency, localPath)
                );
                return { success: true, name: dependency.libName, downloadedPlatforms: linkPlatforms, skippedPlatforms: notLinkedPlatforms };
              } finally {
                if (
                  !generalLayoutConversions.retainsTempDir(downloadResult.tempDir) &&
                  !platformLayoutConversions.retainsTempDir(downloadResult.tempDir)
                ) {
                  await cleanupDownloadTempDir(downloadResult.tempDir, {
                    libName: dependency.libName,
                    commit: dependency.commit,
                    stage: 'parallel-download-import',
                  });
                }
              }
            } catch (err) {
              if (presentationFailures.has(err)) throw err;
              if (downloadCompleted) {
                parallelPresentation.present({
                  kind: 'dependency', action: 'download-import-failed',
                  libName: dependency.libName, commit: dependency.commit, error: err,
                });
                return {
                  success: false,
                  name: dependency.libName,
                  error: (err as Error).message,
                  fatal: true,
                };
              }
              const repairTargets = repairRequiredPlatforms.filter(
                (platform) =>
                  platforms.includes(platform) ||
                  platform === GENERAL_PLATFORM ||
                  platform === SHARED_PLATFORM
              );
              const repairFailure = repairTargets.length > 0;
              if (repairTargets.length > 0) {
                parallelPresentation.present({
                  kind: 'dependency', action: 'integrity-repair-failed',
                  libName: dependency.libName, commit: dependency.commit,
                  platforms: repairTargets,
                });
                parallelPresentation.present({
                  kind: 'dependency', action: 'reset-hint',
                  libName: dependency.libName, commit: dependency.commit,
                });
                debug(`${dependency.libName} 下载失败: ${(err as Error).message}`);
              } else {
                parallelPresentation.present({
                  kind: 'dependency', action: 'batch-download-failed',
                  libName: dependency.libName, commit: dependency.commit, error: err,
                });
              }
              return {
                success: false,
                name: dependency.libName,
                error: (err as Error).message,
                // 请求了下载但下载阶段未返回结果时，项目状态无法证明完整。
                // 将该结果标记为致命，阻止空依赖登记提交；显式 --no-download
                // 不会进入此批次，成功下载但没有请求平台产物仍按既有不可用语义处理。
                fatal: !downloadCompleted,
                repairFailure,
              };
            }
              }));
            }
          },
          multiBarManager
        );

        const fatalResults = results.filter(
          (result) => 'fatal' in result && result.fatal
        );
        if (fatalResults.length > 0) {
          const details = fatalResults
            .map((result) => `${result.name}: ${'error' in result ? result.error : '未知错误'}`)
            .join(' | ');
          debug(`[link] 并行任务全部结束后中止项目事务: failures=${details}`);
          throw new Error(`Store 导入或项目处理失败: ${details}`);
        }

        const succeeded = results.filter((r) => r.success);
        const failed = results.filter((r) => !r.success && !('skipped' in r && r.skipped));

        presentation.present({ kind: 'scope', action: 'blank-line' });
        presentation.present({
          kind: 'scope', action: 'parallel-download-completed',
          requested: toDownload.length, succeeded: succeeded.length, failed: failed.length,
        });

        const failedRepairs = failed.filter(
          (result) => 'repairFailure' in result && result.repairFailure
        );
        if (failedRepairs.length > 0) {
          const names = failedRepairs.map((result) => result.name).join(', ');
          debug(`[link] 缓存修复下载失败，终止链接: libraries=${names}`);
          throw new Error(`缓存修复下载失败: ${names}`);
        }

        const allSkipped: { name: string; platforms: string[] }[] = [];
        for (const r of results) {
          if ('skippedPlatforms' in r && r.skippedPlatforms && r.skippedPlatforms.length > 0) {
            allSkipped.push({ name: r.name, platforms: r.skippedPlatforms });
          }
        }
        if (allSkipped.length > 0) {
          presentation.present({ kind: 'scope', action: 'blank-line' });
          presentation.present({ kind: 'scope', action: 'unavailable-list-started' });
          for (const item of allSkipped) {
            presentation.present({
              kind: 'scope', action: 'unavailable-list-item',
              libName: item.name, platforms: item.platforms,
            });
          }
        }

        for (const r of succeeded) downloadedLibs.push(r.name);
      }
    } else if (missingItems.length > 0 && !download) {
      for (const item of missingItems) {
        presentation.present({
          kind: 'scope', action: 'missing-download-disabled',
          libName: item.dependency.libName, commit: item.dependency.commit,
        });
      }
    }

    // 9. 处理嵌套依赖 (actions)
    params.reportStage?.('processing-nested-actions', `process-nested-actions:${scopeName}`);
    const actions = selectedActions;

    const nestedLinkedDeps = await new NestedDependencyCoordinator({
      filesystem: {
        prepareWritableDirectory,
        assertPathOutsideStore,
        syncCodepacCache,
      },
      identity: {
        verifyLocalCommit,
        dependencyIdentityKey,
        implicitReferenceOwner,
      },
      store: {
        assertNoUnknownIntegrityVersionsBeforeRepair,
        prepareGeneralStoreRepair: (...args) =>
          prepareGeneralStoreRepair(...args, undefined, storeCoordinator),
        prepareSharedStoreRepair: (...args) =>
          prepareSharedStoreRepair(...args, storeCoordinator),
        resolveLibraryGeneralState: (...args) =>
          resolveLibraryGeneralState(...args, storeCoordinator),
        resolveRequestedStoreState: (...args) =>
          resolveRequestedStoreState(...args, storeCoordinator),
        requiresDownloadedStoreRepair,
      },
      registry: {
        getBlockedRequestedPlatforms,
        registerNestedLibraryReferences,
        clearSatisfiedAutoUnavailablePlatforms,
        upsertLibraryAvailability,
        recordLinkedDependency,
      },
      download: {
        assessDownloadResult,
        logDownloadAssessment,
        resolveGeneralDownloadCompatibility: (...args) =>
          resolveGeneralDownloadCompatibility(...args, storeCoordinator),
        queuePlatformLayoutConversionIfNeeded,
        cleanupDownloadTempDir,
      },
    }).execute({
      actions,
      context: {
        depth: 0,
        platforms,
        codepacPlatforms,
        vars: configVars,
        // CodePac 将顶层的完整 Git 模式追加到每个嵌套 install action。
        // td 的配置以 gitLightweightDownload 表达同一选择，因此根 action
        // 必须带上对应下载选项，后续 action 才能继续继承该模式。
        downloadOptions: {
          fullGit: !gitLightweightDownload,
          unshallow: false,
          disableSparse: false,
        },
      },
      tx,
      platformSupplementCoordinator,
      projectCoordinator,
      storeCoordinator,
      downloadCoordinator,
      registry,
      projectRoot,
      storePath,
      dryRun,
      download,
      gitLightweightDownload,
      unverifiedLocalStrategy,
      progress,
      skipActions: new Set(params.skipActions ?? []),
      scope,
      generalDependencyKeys,
      implicitStoreReferences,
      downloadedLibs,
      generalLayoutConversions,
      platformLayoutConversions,
      dependencyRequests,
      planningService,
      presentation,
      generalLayoutPolicy: params.generalLayoutPolicy,
    });

    // 10. 同步 cache 文件
    params.reportStage?.('synchronizing-project-cache', `sync-project-cache:${scopeName}`);
    for (const cacheConfigPath of cacheConfigPaths) {
      await syncCodepacCache(cacheConfigPath, {
        projectRoot,
        storePath,
        transaction: tx,
        reason: `scope-cache:${scopeName}:${path.basename(cacheConfigPath)}`,
        dryRun,
      });
    }

    // 11. 构建返回结果
    params.reportStage?.(
      'summarizing-real-registrations',
      `summarize-real-registrations:${scopeName}`
    );
    const linkedDeps: DependencyRef[] = [];
    for (const item of classified) {
      if (
        item.status === DependencyStatus.MISSING &&
        !linkedMissingDependencyKeys.has(
          dependencyIdentityKey(item.dependency, item.localPath)
        )
      ) {
        continue;
      }

      // 同一项目目录被后续 action 覆盖后，旧版本已不在该目录，
      // 不能再核对或登记，否则会用旧提交的 Store 路径校验新版本的链接。
      const finalCommit = dependencyRequests.getFinalCommit(item.localPath);
      if (finalCommit !== undefined && finalCommit !== item.dependency.commit) {
        debug(
          `[link-registry] 跳过已被覆盖的依赖: lib=${item.dependency.libName}, ` +
            `overriddenCommit=${item.dependency.commit}, finalCommit=${finalCommit}, ` +
            `local=${item.localPath}, scope=${scope ?? 'main'}, ` +
            'action=skip-verification-and-registration'
        );
        continue;
      }

      const storeCommitPath = path.join(
        storePath,
        item.dependency.libName,
        item.dependency.commit
      );
      const identityKey = dependencyIdentityKey(item.dependency, item.localPath);
      const hasGeneralLayoutConversion = generalLayoutConversions
        .list()
        .some((conversion) =>
          conversion.dependency.libName === item.dependency.libName &&
          conversion.dependency.commit === item.dependency.commit
        );
      if (
        generalDependencyKeys.has(identityKey) &&
        (hasGeneralLayoutConversion || platformLayoutConversions.has(item.dependency))
      ) {
        linkedDeps.push({
          libName: item.dependency.libName,
          commit: item.dependency.commit,
          platform: GENERAL_PLATFORM,
          linkedPath: path.relative(projectRoot, item.localPath),
          scope,
        });
        debug(
          `[link-registry] 当前依赖等待平台布局转换: lib=${item.dependency.libName}, ` +
          `commit=${item.dependency.commit}, local=${item.localPath}, scope=${scope ?? 'main'}, ` +
          'source=pending-platform-layout-conversion, action=defer-link-verification, ' +
          `next=convert-general-to-platform`
        );
        continue;
      }
      await recordLinkedDependency(
        linkedDeps,
        item.dependency,
        item.localPath,
        storeCommitPath,
        projectRoot,
        generalDependencyKeys.has(identityKey),
        scope
      );
    }

    // 12. --only：其余依赖也都已同步时才更新配置快照
    if (params.onlyLibs) {
      params.reportStage?.('synchronizing-project-cache', `sync-only-project-cache:${scopeName}`);
      await synchronizeLinkOnlyCache({
        scopeName,
        scope,
        configPaths: onlyCacheConfigPaths,
        selected: classified.map((item) => ({
          libName: item.dependency.libName,
          commit: item.dependency.commit,
          linkedPath: path.relative(projectRoot, item.localPath),
        })),
        linkedDeps,
        remainder: params.onlyRemainder,
        platforms,
        resolveAvailability: (dependency) => ({
          unavailablePlatforms: resolveUnavailablePlatforms(registry, dependency).platforms,
          isGeneral:
            registry.getLibrary(registry.getLibraryKey(dependency.libName, dependency.commit))
              ?.isGeneral === true,
        }),
        projectRoot,
        storePath,
        transaction: tx,
        presentation,
      });
    }

    return {
      status: 'completed',
      linkedDeps,
      nestedLinkedDeps,
      implicitStoreReferences: serializeImplicitStoreReferences(implicitStoreReferences),
      downloadedLibs,
      savedBytes,
      finalLinkPlatforms,
      stats,
    };
}


async function recordLinkedDependency(
  dependencies: DependencyRef[],
  dependency: Pick<DependencyRef, 'libName' | 'commit'>,
  localPath: string,
  storeCommitPath: string,
  projectRoot: string,
  isGeneral: boolean,
  scope?: string
): Promise<void> {
  const actualPlatforms = await resolveLinkedDependencyPlatforms({
    libName: dependency.libName,
    commit: dependency.commit,
    localPath,
    storeCommitPath,
    isGeneral,
  });
  dependencies.push(
    ...buildDependencyRefs(
      {
        libName: dependency.libName,
        commit: dependency.commit,
        linkedPath: path.relative(projectRoot, localPath),
        scope,
      },
      actualPlatforms
    )
  );
  debug(
    `[link-registry] dependency 登记完成: lib=${dependency.libName}, commit=${dependency.commit}, ` +
    `local=${localPath}, scope=${scope ?? 'main'}, platforms=${actualPlatforms.join(',')}`
  );
}

async function backfillExistingStoreRegistryState(
  registry: RegistryManager,
  storePath: string,
  libName: string,
  commit: string,
  branch: string,
  url: string,
  platforms: string[],
  isGeneral: boolean,
  allowLegacyIntegrityUpgrade: boolean,
  stage: LinkStoreStage,
  storeCoordinator = new LinkStoreCoordinator(registry, storePath)
): Promise<void> {
  await storeCoordinator.backfill({
    stage,
    libName,
    commit,
    branch,
    url,
    platforms,
    isGeneral,
    allowLegacyIntegrityUpgrade,
  });
}

/** 命令层只确认 Store 与 Registry 已一致，不在链接完成后重新采集磁盘内容。 */
function assertStoreRegistryState(
  registry: RegistryManager,
  libName: string,
  commit: string,
  platforms: string[],
  isGeneral: boolean,
  stage: LinkStoreStage
): void {
  assertLinkStoreRegistered(
    registry,
    { stage, libName, commit },
    platforms,
    isGeneral
  );
}

/**
 * 验证导入服务已经提交的嵌套库登记，并收集项目隐式引用。
 * StoreEntry 与 LibraryInfo 始终由导入服务提交，此处不重新采集磁盘内容。
 */
async function registerNestedLibraryReferences(
  registry: RegistryManager,
  nestedLibraries: NestedAbsorbInfo[],
  references: ImplicitStoreReferenceAccumulator,
  owner: NonNullable<ImplicitStoreReference['owner']>,
  stage: LinkStoreStage
): Promise<void> {
  if (nestedLibraries.length === 0) return;

  debug(`注册 ${nestedLibraries.length} 个嵌套依赖: ${nestedLibraries.map(n => n.libName).join(', ')}`);

  for (const nested of nestedLibraries) {
    if (!nested.isGeneral && nested.platforms.length === 0) {
      debug(
        `[link-registry] 跳过不可用嵌套库登记: lib=${nested.libName}, ` +
        `commit=${nested.commit}, platforms=none, isGeneral=false, ` +
        `owner=${implicitReferenceOwnerKey(owner)}, action=keep-registry-unchanged`
      );
      continue;
    }
    assertStoreRegistryState(
      registry,
      nested.libName,
      nested.commit,
      nested.platforms,
      nested.isGeneral,
      stage
    );
    if (nested.isGeneral) {
      const storeKey = registry.getStoreKey(nested.libName, nested.commit, GENERAL_PLATFORM);
      addImplicitStoreReference(references, owner, storeKey);
    } else {
      for (const platform of nested.platforms) {
        const storeKey = registry.getStoreKey(nested.libName, nested.commit, platform);
        addImplicitStoreReference(references, owner, storeKey);
      }
    }
  }
  debug(
    `[link-registry] 隐式嵌套库登记完成: libraries=${nestedLibraries.length}, ` +
    `owner=${implicitReferenceOwnerKey(owner)}, ` +
    `storeKeys=${serializeImplicitStoreReferences(references)
      .flatMap((reference) => reference.storeKeys)
      .join(',') || 'none'}`
  );
}

function showDryRunInfo(
  classified: ClassifiedDependency[],
  stats: LinkScopeStatistics,
  presentation: LinkScopePresentation
): void {
  presentation.present({ kind: 'dry-run', action: 'started' });
  presentation.present({ kind: 'scope', action: 'blank-line' });

  for (const item of classified) {
    const { dependency, status } = item;
    if ((item.legacyIntegrityPlatforms?.length ?? 0) > 0) {
      presentation.present({
        kind: 'dry-run', action: 'legacy-integrity',
        libName: dependency.libName, commit: dependency.commit,
        platforms: item.legacyIntegrityPlatforms,
      });
    }
    presentation.present({
      kind: 'dry-run', action: 'dependency',
      libName: dependency.libName, commit: dependency.commit,
      status: ({
        [DependencyStatus.LINKED]: 'linked',
        [DependencyStatus.RELINK]: 'relink',
        [DependencyStatus.REPLACE]: 'replace',
        [DependencyStatus.ABSORB]: 'absorb',
        [DependencyStatus.MISSING]: 'missing',
        [DependencyStatus.LINK_NEW]: 'link-new',
      } as const)[status],
    });
  }
  presentation.present({ kind: 'scope', action: 'blank-line' });
  presentation.present({ kind: 'scope', action: 'section-break' });
  presentation.present({ kind: 'dry-run', action: 'summary', stats });
  presentation.present({ kind: 'dry-run', action: 'execution-hint' });
}

/**
 * 获取状态键
 */
type StatsKey = 'linked' | 'relink' | 'replace' | 'absorb' | 'missing' | 'linkNew';

function getStatusKey(status: DependencyStatus): StatsKey {
  const map: Record<DependencyStatus, StatsKey> = {
    [DependencyStatus.LINKED]: 'linked',
    [DependencyStatus.RELINK]: 'relink',
    [DependencyStatus.REPLACE]: 'replace',
    [DependencyStatus.ABSORB]: 'absorb',
    [DependencyStatus.MISSING]: 'missing',
    [DependencyStatus.LINK_NEW]: 'linkNew',
  };
  return map[status];
}

/**
 * 校验已有平台的完整性。
 * 只有带 fileCount 和 contentHash 的 StoreEntry 才被视为可验证缓存。
 * 缺失完整性记录的旧缓存不能证明自身完整，会被标记为需要重新下载。
 *
 * @param libName 库名
 * @param commit commit hash
 * @param existingPlatforms Store 中已有的平台列表
 * @returns { valid: string[]; corrupted: string[]; repairRequired: string[] } 合法、损坏和需要重下的平台列表
 */
export async function verifyExistingPlatforms(
  registry: RegistryManager,
  storePath: string,
  libName: string,
  commit: string,
  existingPlatforms: string[],
  stage: LinkStoreStage,
  storeCoordinator = new LinkStoreCoordinator(registry, storePath)
): Promise<{
  valid: string[];
  corrupted: string[];
  repairRequired: string[];
  legacy: string[];
}> {
  return storeCoordinator.verifyPlatforms(
    { stage, libName, commit },
    existingPlatforms
  );
}


export class LinkScopeExecutor {
  async execute(request: LinkScopeRequest): Promise<LinkScopeExecutionResult> {
    return executeLinkScope(request);
  }
}
