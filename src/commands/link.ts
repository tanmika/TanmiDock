/**
 * link 命令 - 链接项目依赖
 */
import path from 'path';
import fs from 'fs/promises';
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import * as config from '../core/config.js';
import { setLogLevel } from '../utils/logger.js';
import {
  getRelativeConfigPath,
  findAllCodepacConfigs,
  resolveProjectRootPath,
} from '../core/parser.js';
import type { OptionalConfigInfo } from '../core/parser.js';
import {
  DependencyRequestTracker,
  type DependencyScopeAction,
} from '../core/project-dependency-graph.js';
import { getRegistry } from '../core/registry.js';
import type RegistryManager from '../core/registry.js';
import {
  openRegistryReadOnly,
  prepareRegistryForWrite,
} from '../core/registry-lifecycle.js';
import * as store from '../core/store.js';
import type { NestedAbsorbInfo, AbsorbLocalResult, AbsorbResult } from '../core/store.js';
import * as linker from '../core/linker.js';
import * as codepac from '../core/codepac.js';
import { setProxyConfig } from '../core/codepac.js';
import {
  getPlatformHelpText,
  GENERAL_PLATFORM,
  SHARED_PLATFORM,
  pathsEqual,
  isSparseOnlyCommon,
  KNOWN_PLATFORM_VALUES,
  getRequestedPlatformTargets,
  resolveSparseConfig,
  getBaseKeyForCodepac,
} from '../core/platform.js';
import { Transaction } from '../core/transaction.js';
import { syncCodepacCache } from '../core/codepac-cache.js';
import { StoreImportService } from '../core/store-import.js';
import { formatSize, checkDiskSpace } from '../utils/disk.js';
import { getDirSize, isPathMissingError } from '../utils/fs-utils.js';
import { ProgressTracker, DownloadMonitor, MultiBarManager } from '../utils/progress.js';
import { success, warn, error, info, hint, blank, separator, debug } from '../utils/logger.js';
import { verifyLocalCommit, findSubmoduleConfigs } from '../utils/git.js';
import type { SubmoduleConfig } from '../utils/git.js';
import { DependencyStatus } from '../types/index.js';
import {
  SpaceService,
  buildHalfCleanupSelectionSummary,
  buildUnreferencedSelectionSummary,
  estimateDownloadSpace,
} from '../core/space/service.js';
import type {
  ParsedDependency,
  ClassifiedDependency,
  NestedContext,
  StoreEntry,
  DependencyRef,
  ImplicitStoreReference,
} from '../types/index.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { parsePlatformArgs, PROMPT_CANCELLED } from '../utils/prompt.js';
import type { SelectOptionalConfigsOptions } from '../utils/prompt.js';
import pLimit from 'p-limit';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import { createSafeResultLogger } from '../utils/result-logger.js';
import {
  assertPathOutsideStore,
  prepareWritableDirectory,
} from '../core/store-write-protection.js';
import { LinkPlanningService } from '../core/link/planning-service.js';
import {
  type LinkStoreStage,
  type LinkScopeCancelledResult,
  type LinkScopeCompletedResult,
  type LinkScopeExecutionResult,
} from '../core/link/types.js';
import {
  assessLinkDownloadResult,
  cleanupLinkDownloadTempDir,
  LinkDownloadCoordinator,
} from '../core/link/download-coordinator.js';
import {
  assertNoUnknownLinkStoreIntegrity,
  assertLinkStoreRegistered,
  LinkStoreCoordinator,
} from '../core/link/store-coordinator.js';
import {
  classifyLinkStatus,
  LinkProjectCoordinator,
  resolveLinkedDependencyPlatforms,
} from '../core/link/project-coordinator.js';
import { recoverCancelledLink } from '../core/link/cancellation-coordinator.js';
import {
  GeneralLayoutConversionQueue,
  PlatformLayoutConversionQueue,
} from '../core/link/layout-conversion-queue.js';
import { LinkLayoutConversionCoordinator } from '../core/link/layout-conversion-coordinator.js';
import {
  LinkRegistryCommitError,
  LinkRegistryCommitter,
} from '../core/link/registry-committer.js';
import { LinkRegistryRecoveryPresentation } from './link-registry-recovery-presentation.js';
import { defaultLinkPresentation } from './link-presentation.js';

// 阶段七再统一整理历史测试入口；阶段五仅迁移实现归属。
export { classifyLinkStatus, resolveLinkedPlatforms } from '../core/link/project-coordinator.js';
export { PlatformLayoutConversionQueue } from '../core/link/layout-conversion-queue.js';

const logLinkRegistryResultSafely = createSafeResultLogger('registry');

/**
 * 创建 link 命令
 */
export function createLinkCommand(): Command {
  return new Command('link')
    .description('链接项目依赖到中央存储')
    .argument('[path]', '项目路径', '.')
    .option('-p, --platform <platforms...>', '指定平台 (mac/ios/android/win/linux/wasm/ohos，可多选)')
    .option('-y, --yes', '跳过确认提示')
    .option('--no-download', '不自动下载缺失库')
    .option('--dry-run', '只显示将要执行的操作')
    .option('--config <configs...>', '指定可选配置文件 (如 codepac-dep-inner.json)')
    .option('--skip-action, --skip_action, -sa <names...>', '按 action.name 跳过指定嵌套 action')
    .option('--no-submodules', '不检测 git submodule 依赖')
    .addHelpText(
      'after',
      `${getPlatformHelpText()}

示例:
  td link                       链接当前目录项目
  td link ~/MyProject           链接指定路径项目
  td link -p mac                只链接 macOS 平台
  td link -p mac android        链接多个平台
  td link --dry-run             预览操作，不实际执行
  td link -y                    跳过确认，自动执行
  td link --config codepac-dep-inner.json   使用指定的可选配置
  td link --skip-action prepareNested       跳过指定 action.name
  td link --no-submodules       跳过 git submodule 检测`
    )
    .action(async (projectPath: string, options) => {
      try {
        await assertInitialized();
        if (options.dryRun) await linkProject(projectPath, options);
        else await withGlobalLock(() => linkProject(projectPath, options));
      } catch (err) {
        const failure = toCommandFailure(err);
        error(failure.message);
        debug(
          `[link] 命令入口失败: command=link, project=${path.resolve(projectPath)}, ` +
            `stage=${failure.exitCode === EXIT_CODES.NOT_INITIALIZED ? 'initialization' : 'command-execution'}, ` +
            `finalExitCode=${failure.exitCode}`
        );
        process.exitCode = failure.exitCode;
      }
    });
}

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

/**
 * 命令选项
 */
interface LinkOptions {
  platform?: string[];
  yes: boolean;
  download: boolean;
  dryRun: boolean;
  config?: string[];
  skipAction?: string[];
  submodules: boolean; // commander --no-xxx 自动为 boolean，默认 true
}

/** 命令层保留用户文案与失败处理，下载调用统一交给核心协调器。 */
async function downloadThroughCoordinator(
  options: codepac.DownloadOptions,
  stage: import('../core/link/types.js').LinkDownloadStage,
  purpose: import('../core/link/types.js').LinkDownloadPurpose = 'normal'
): Promise<codepac.DownloadResult & { requestId: string }> {
  const [outcome] = await new LinkDownloadCoordinator().execute([{
    requestId: `${options.libName}@${options.commit}:${purpose}:${options.platforms.join(',')}`,
    stage,
    purpose,
    libName: options.libName,
    commit: options.commit,
    platforms: options.platforms,
    sparse: options.sparse,
    vars: options.vars,
    url: options.url,
    branch: options.branch,
    gitLightweightDownload: options.useGitLightweightDownload ?? true,
    onTempDirCreated: options.onTempDirCreated,
    onHeartbeat: options.onHeartbeat,
    onProgress: options.onProgress,
  }]);
  if (outcome.status === 'failed') throw outcome.error;
  return { ...outcome.result, requestId: outcome.requestId };
}

// ============ linkScope 接口定义 ============

interface LinkScopeParams {
  scopeName: string;
  configPath: string;
  platforms: string[];
  finalLinkPlatforms: string[];
  scanExtraPlatforms: boolean;
  registry: ReturnType<typeof getRegistry>;
  tx: Transaction;
  projectCoordinator: LinkProjectCoordinator;
  projectRoot: string;
  storePath: string;
  download: boolean;
  dryRun: boolean;
  yes: boolean;
  concurrency: number;
  gitLightweightDownload: boolean;
  optionalConfigs?: OptionalConfigInfo[];
  scope?: string;
  skipActions?: string[];
  generalLayoutConversions: GeneralLayoutConversionQueue;
  platformLayoutConversions: PlatformLayoutConversionQueue;
  dependencyRequests: DependencyRequestTracker;
  planningService: LinkPlanningService;
  reportStage?: (stage: string, operation: string) => void;
}

interface ImplicitStoreReferenceAccumulatorEntry {
  owner: NonNullable<ImplicitStoreReference['owner']>;
  storeKeys: Set<string>;
}

type ImplicitStoreReferenceAccumulator = Map<
  string,
  ImplicitStoreReferenceAccumulatorEntry
>;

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
  createTasks: () => Array<Promise<T>>,
  manager: Pick<MultiBarManager, 'stop'> | null
): Promise<T[]> {
  try {
    return await Promise.all(createTasks());
  } finally {
    manager?.stop();
  }
}

interface DownloadAssessment {
  downloadedRequested: string[];
  satisfiedRequested: string[];
  unavailableRequested: string[];
  hasAnyPlatformArtifacts: boolean;
  isPureGeneral: boolean;
}

interface GeneralDownloadCompatibility {
  mode: 'import-general' | 'convert-platform-layout';
  platforms: string[];
}

function hasSingleGeneralStoreLayout(
  registry: ReturnType<typeof getRegistry>,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>
): boolean {
  const entries = registry.getPersistedLibraryStores(dependency.libName, dependency.commit);
  return entries.length === 1 && entries[0].platform === GENERAL_PLATFORM;
}

async function queuePlatformLayoutConversionIfNeeded(
  queue: PlatformLayoutConversionQueue,
  registry: ReturnType<typeof getRegistry>,
  dependency: ParsedDependency,
  downloadResult: codepac.DownloadResult,
  platforms: string[],
  stage: string,
  vars: Record<string, string> | undefined,
  useGitLightweightDownload: boolean
): Promise<boolean> {
  if (!hasSingleGeneralStoreLayout(registry, dependency)) return false;
  if (platforms.length === 0) return false;
  await queue.register(
    dependency,
    downloadResult,
    platforms,
    stage,
    vars,
    useGitLightweightDownload
  );
  warn(
    `${dependency.libName} 远端内容已变为具体平台，` +
    `将在依赖处理完成后统一修复全部项目链接 [${platforms.join(', ')}]`
  );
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
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  stage: LinkStoreStage
): Promise<{ valid: boolean; repairRequired: boolean; corrupted: boolean; legacy: boolean }> {
  const result = await verifyExistingPlatforms(
    dependency.libName,
    dependency.commit,
    [GENERAL_PLATFORM],
    stage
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
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  stage: string
): void {
  assertNoUnknownLinkStoreIntegrity(getRegistry(), {
    stage,
    libName: dependency.libName,
    commit: dependency.commit,
  }, 'stop-before-repair');
}

async function prepareGeneralStoreRepair(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  repairRequiredPlatforms: string[],
  upgradeLegacy: boolean,
  stage: LinkStoreStage,
  verifiedState?: Awaited<ReturnType<typeof verifyGeneralStoreState>>
): Promise<boolean> {
  const generalState = verifiedState ?? await verifyGeneralStoreState(dependency, stage);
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
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  requestedPlatforms: string[],
  repairRequiredPlatforms: string[],
  upgradeLegacy: boolean,
  stage: LinkStoreStage
): Promise<string[]> {
  const storePath = await config.getStorePath();
  if (!storePath) return [];

  const registry = getRegistry();
  const sharedKey = registry.getStoreKey(
    dependency.libName,
    dependency.commit,
    SHARED_PLATFORM
  );
  const sharedEntry = registry.getStore(sharedKey);
  const inspection = await new LinkStoreCoordinator(registry, storePath).inspect({
    stage,
    libName: dependency.libName,
    commit: dependency.commit,
    requestedPlatforms: [SHARED_PLATFORM],
  });
  const sharedExists = inspection.hasSharedDirectory;

  // 没有物理目录也没有登记，表示该平台库本来就不含共享内容。
  if (!sharedExists && !sharedEntry) return [];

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
    result.legacy.length === 0
  ) {
    return [];
  }
  if (result.legacy.length > 0 && !upgradeLegacy && sharedExists) return [];

  const repairPlatforms: string[] = [];
  for (const platform of requestedPlatforms) {
    if (!repairRequiredPlatforms.includes(platform)) {
      repairRequiredPlatforms.push(platform);
    }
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
): DownloadAssessment {
  return assessLinkDownloadResult({ requestId: 'legacy-assessment', stage: 'missing-batch', purpose: 'normal', libName: 'unknown', commit: 'unknown', platforms: requestedPlatforms, sparse, vars, url: '', branch: '', gitLightweightDownload: true }, downloadResult);
}

function logDownloadAssessment(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  requestedPlatforms: string[],
  downloadResult: codepac.DownloadResult,
  assessment: DownloadAssessment,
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
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  localPath: string,
  repairRequiredPlatforms: string[],
  stage: string
): boolean {
  if (repairRequiredPlatforms.length === 0) return false;

  const registry = getRegistry();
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
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  downloadResult: codepac.DownloadResult & { requestId?: string },
  stage: LinkStoreStage,
  vars?: Record<string, string>
): Promise<GeneralDownloadCompatibility> {
  const registry = getRegistry();
  const storePath = await store.getStorePath();
  const inspection = await new LinkStoreCoordinator(registry, storePath).inspect({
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
  if (
    unregisteredPhysical.length === 0 &&
    missingPhysical.length === 0 &&
    temporaryPlatforms.length > 0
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
      'storeMutation=pending, registryMutation=pending'
    );
    return { mode: 'convert-platform-layout', platforms: temporaryPlatforms };
  }

  error(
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

interface RequestedPlatformStoreState {
  actualExisting: string[];
  registeredMissing: string[];
  satisfiedRequested: string[];
  missingRequested: string[];
  physicalPlatforms: string[];
  hasSharedDirectory: boolean;
  hasSharedContent: boolean;
  layout: 'general' | 'platforms' | 'shared-only' | 'empty';
}

async function resolveRequestedStoreState(
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  stage: LinkStoreStage,
  vars?: Record<string, string>
): Promise<RequestedPlatformStoreState> {
  const registry = getRegistry();
  const storePath = await store.getStorePath();
  const inspection = await new LinkStoreCoordinator(registry, storePath).inspect({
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
    layout: inspection.layout,
  };
}

function getBlockedRequestedPlatforms(
  registry: ReturnType<typeof getRegistry>,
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
  registry: ReturnType<typeof getRegistry>,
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
  dependency: ParsedDependency,
  unavailablePlatforms: string[]
): void {
  const registry = getRegistry();
  registry.setLibraryAvailability(dependency, unavailablePlatforms);
}

export async function resolveLibraryGeneralState(
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  stage: LinkStoreStage,
  vars?: Record<string, string>
): Promise<boolean> {
  const registry = getRegistry();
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
      dependency,
      requestedPlatforms,
      stage,
      vars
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
    dependency,
    [],
    stage,
    vars
  );

  if (typeof library?.isGeneral === 'boolean') {
    if (library.isGeneral) {
      const generalState = await verifyGeneralStoreState(dependency, stage);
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
  registry: ReturnType<typeof getRegistry>,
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

// ============ SubmoduleConfig 扩展（带选择的可选配置） ============

interface SubmoduleConfigWithSelection extends SubmoduleConfig {
  selectedOptionalConfigs?: OptionalConfigInfo[];
}

/**
 * 选择要链接的 submodule
 */
async function selectSubmodules(
  configs: SubmoduleConfig[],
  options: LinkOptions,
  remembered?: string[]
): Promise<SubmoduleConfigWithSelection[]> {
  if (configs.length === 0) return [];

  let selected: SubmoduleConfig[];

  if (options.yes) {
    // --yes 模式：自动包含所有
    selected = configs;
  } else if (process.stdout.isTTY) {
    // 交互模式：checkbox 选择
    info('检测到 git submodule 包含依赖配置:');
    blank();

    const { checkboxWithCancel, PROMPT_CANCELLED } = await import('../utils/prompt.js');

    const choices = configs.map(c => ({
      name: `${c.name} (${c.depCount} 个库)`,
      value: c.relativePath,
      // 首次全选，之后使用记忆的选择
      checked: remembered ? remembered.includes(c.relativePath) : true,
    }));

    const selectedPaths = await checkboxWithCancel({
      message: '选择要一并链接的子模块:',
      choices,
    });

    if (selectedPaths === PROMPT_CANCELLED) {
      return [];
    }

    selected = configs.filter(c => (selectedPaths as string[]).includes(c.relativePath));
  } else {
    // 非 TTY 且没有 --yes
    hint(`检测到子模块: ${configs.map(c => c.name).join(', ')}`);
    hint('示例: td link --yes -p mac  (包含所有子模块)');
    hint('      td link --no-submodules -p mac  (跳过子模块)');
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: '发现 git submodule 依赖，非交互模式下必须使用 --yes 或 --no-submodules',
    });
  }

  return selected.map(s => ({ ...s }));
}

function buildSubmoduleOptionalConfigState(
  submodules: SubmoduleConfigWithSelection[]
): Record<string, string[]> | undefined {
  const state: Record<string, string[]> = {};

  for (const submodule of submodules) {
    const names = submodule.selectedOptionalConfigs?.map((config) => config.name) ?? [];
    if (names.length > 0) {
      state[submodule.relativePath] = names;
    }
  }

  return Object.keys(state).length > 0 ? state : undefined;
}

/**
 * 单个 scope（主项目或 submodule）的链接处理
 *
 * 包含：解析依赖、分类、预扫描平台、下载确认、逐个处理、并行下载、嵌套 actions
 */
async function linkScope(params: LinkScopeParams): Promise<LinkScopeExecutionResult> {
  const {
    scopeName, configPath, platforms,
    scanExtraPlatforms,
    registry, tx, projectCoordinator, projectRoot, storePath,
    download, dryRun, yes, concurrency,
    gitLightweightDownload,
    optionalConfigs,
    scope,
    generalLayoutConversions,
    platformLayoutConversions,
    dependencyRequests,
    planningService,
  } = params;

  let finalLinkPlatforms = [...params.finalLinkPlatforms];
  const allowLegacyIntegrityUpgrade = download && !dryRun;
  const codepacPlatforms = [...new Set(platforms.map((platform) => getBaseKeyForCodepac(platform)))];

  // General 身份包含版本和项目位置，避免同名的其他依赖被误判为 General。
  const generalDependencyKeys = new Set<string>();
  // 吸收过程中发现、但项目配置没有显式 dependency 的嵌套库仍需保留项目引用。
  const implicitStoreReferences: ImplicitStoreReferenceAccumulator = new Map();
  const downloadedLibs: string[] = [];
  const linkedMissingDependencyKeys = new Set<string>();
  let savedBytes = 0;

  // 1. 解析依赖
  params.reportStage?.('parsing-scope', `parse-dependencies:${scopeName}`);
  info(`分析 ${scopeName}: ${configPath}`);
  let dependencies: ParsedDependency[];
  let configVars: Record<string, string> | undefined;
  let selectedActions: DependencyScopeAction[] = [];
  let cacheConfigPaths = [configPath];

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
    if (requestConflicts.length > 0) {
      debug(
        `[link] Store 内容请求冲突: project=${projectRoot}, scope=${scopeName}, ` +
          `config=${configPath}, conflicts=${requestConflicts.length}, ` +
          `action=stop-before-scope-processing, ` +
          `messages=${requestConflicts.map((item) => item.message).join(' | ')}`
      );
      throw new Error(requestConflicts.map((item) => item.message).join('; '));
    }
    dependencies = scopeResult.dependencies;
    configVars = scopeResult.vars;
    selectedActions = scopeResult.actions;
    cacheConfigPaths = scopeResult.configPaths;
    for (const optionalConfig of optionalConfigs ?? []) {
      const count = scopeResult.nodes.filter(
        (node) => node.configPath === optionalConfig.path
      ).length;
      info(`  + ${optionalConfig.name}: ${count} 个依赖`);
    }
  } catch (err) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: (err as Error).message,
      cause: err,
    });
  }

  info(`找到 ${dependencies.length} 个依赖，平台: ${platforms.join(', ')}`);
  blank();

  // 2. 分类依赖
  params.reportStage?.('classifying-scope', `classify-dependencies:${scopeName}`);
  const scopePath = path.dirname(path.dirname(configPath));
  const classified = await classifyDependencies(
    dependencies,
    scopePath,
    configPath,
    platforms,
    configVars,
    !dryRun,
    download && !dryRun
  );

  const deferredLegacy = classified.filter(
    (item) => (item.legacyIntegrityPlatforms?.length ?? 0) > 0
  );
  if (!download && deferredLegacy.length > 0) {
    for (const item of deferredLegacy) {
      warn(
        `${item.dependency.libName} (${item.dependency.commit.slice(0, 7)}) ` +
        `[${item.legacyIntegrityPlatforms!.join(', ')}] 使用历史完整性记录；下载已关闭，本次保留旧缓存并延期更新`
      );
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
  if (dryRun) {
    showDryRunInfo(classified, stats);
    return {
      status: 'completed',
      linkedDeps: [], nestedLinkedDeps: [], implicitStoreReferences: [], downloadedLibs,
      savedBytes: 0, finalLinkPlatforms, stats,
    };
  }

  // 4. 磁盘空间预检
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
      warn(`下载容量未知: ${estimate.warnings.join('; ')}`);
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
        warn('无法获取磁盘空间信息，继续执行');
      }
    }
  }

  // 5. 预扫描额外平台（仅主项目 scope）
  if (scanExtraPlatforms && !yes && process.stdout.isTTY) {
    const { KNOWN_PLATFORM_VALUES } = await import('../core/platform.js');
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
        error(
          `[link] 本地平台预扫描失败: lib=${item.dependency.libName}, commit=${item.dependency.commit}, ` +
          `path=${item.localPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
        );
        throw err;
      }
    }

    const extraPlatforms = [...allLocalPlatforms].filter(p => !platforms.includes(p));
    if (extraPlatforms.length > 0) {
      info(`本地检测到额外平台: ${extraPlatforms.join(', ')}`);
      blank();

      const selectedPlatforms = await defaultLinkPresentation.selectExtraPlatforms({
        requestId: `link:${projectRoot}:extra-platforms:${scopeName}`,
        projectRoot,
        scopeName,
        stage: 'extra-platform-selection',
        requestedPlatforms: platforms,
        extraPlatforms,
      });

      if (selectedPlatforms === PROMPT_CANCELLED) {
        info('已取消');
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
      blank();
    }
  }

  // 6. 预扫描下载确认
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
          const { missingRequested } = await resolveRequestedStoreState(
            dependency, requestedPlatforms, 'missing-batch', configVars
          );
          if (missingRequested.length === 0) {
            continue;
          }
          needDownloadItems.push({
            libName: dependency.libName, commit: dependency.commit, reason: '缺失',
          });
        }
      } else if (status === DependencyStatus.ABSORB) {
        const { missingRequested: missing } = await resolveRequestedStoreState(
          dependency, requestedPlatforms, 'top-level-local', configVars
        );
        if (missing.length > 0) {
          needDownloadItems.push({
            libName: dependency.libName, commit: dependency.commit,
            reason: `补充平台 [${missing.join(', ')}]`,
          });
        }
      } else if (status === DependencyStatus.LINK_NEW) {
        const { missingRequested: missing } = await resolveRequestedStoreState(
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
      info(`发现 ${needDownloadItems.length} 个库需要下载:`);
      for (const item of needDownloadItems) {
        info(`  - ${item.libName} (${item.commit.slice(0, 7)}) - ${item.reason}`);
      }
      blank();

      const confirmed = await defaultLinkPresentation.confirmDownloads({
        requestId: `link:${projectRoot}:download-confirmation:${scopeName}`,
        projectRoot,
        scopeName,
        stage: 'download-confirmation',
        items: needDownloadItems,
        defaultValue: true,
      });

      if (confirmed === PROMPT_CANCELLED || !confirmed) {
        warn('跳过所有下载');
        skipAllDownloads = true;
      } else {
        for (const item of needDownloadItems) {
          downloadConfirmedLibs.add(`${item.libName}@${item.commit}`);
        }
      }
      blank();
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
          const isLinkedGeneral = await resolveLibraryGeneralState(
            dependency, requestedPlatforms, 'top-level-existing', configVars
          );
          const linkedInitialPlatforms = isLinkedGeneral
            ? [GENERAL_PLATFORM]
            : (await resolveRequestedStoreState(
                dependency,
                requestedPlatforms,
                'top-level-existing',
                configVars
              )).actualExisting;
          if (linkedInitialPlatforms.length > 0) {
            await backfillExistingStoreRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              linkedInitialPlatforms,
              isLinkedGeneral,
              allowLegacyIntegrityUpgrade,
              'top-level-existing'
            );
          }
          let linkedSupplementedPlatforms: string[] = [];
          if (!isLinkedGeneral) {
            const supplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                stage: 'supplement',
                allowDownload: download && !dryRun,
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
                allowLegacyIntegrityUpgrade,
                generalLayoutConversions,
                platformLayoutConversions,
              }
            );
            await registerNestedLibraryReferences(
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
          const { actualExisting: linkedExisting, satisfiedRequested } = await resolveRequestedStoreState(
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
            success(
              `${dependency.libName} (${dependency.commit.slice(0, 7)}) - ` +
              `已补充平台 [${linkedSupplementedPlatforms.join(', ')}]`
            );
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
          const isRelinkGeneral = await resolveLibraryGeneralState(
            dependency, requestedPlatforms, 'top-level-existing', configVars
          );
          const relinkInitialPlatforms = isRelinkGeneral
            ? [GENERAL_PLATFORM]
            : (await resolveRequestedStoreState(
                dependency,
                requestedPlatforms,
                'top-level-existing',
                configVars
              )).actualExisting;
          if (relinkInitialPlatforms.length > 0) {
            await backfillExistingStoreRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              relinkInitialPlatforms,
              isRelinkGeneral,
              allowLegacyIntegrityUpgrade,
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
            success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，重建链接`);
          } else {
            const relinkSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                stage: 'supplement',
                allowDownload: download && !dryRun,
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
                allowLegacyIntegrityUpgrade,
                generalLayoutConversions,
                platformLayoutConversions,
              }
            );
            await registerNestedLibraryReferences(
              relinkSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner,
              'supplement'
            );
            if (relinkSupplementResult.pendingPlatformConversion) {
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              break;
            }

            const relinkState = await resolveRequestedStoreState(
              dependency, requestedPlatforms, 'top-level-existing', configVars
            );
            const {
              actualExisting: relinkExisting,
              satisfiedRequested,
            } = relinkState;
            clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);

            if (relinkExisting.length === 0) {
              const relinkAvailablePlatforms = relinkState.physicalPlatforms;
              warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 已按规则跳过平台 [${platforms.join('/')}], 可用平台 [${relinkAvailablePlatforms.join(', ')}]`);
              const relinkLibKey = registry.getLibraryKey(
                dependency.libName,
                dependency.commit
              );
              const unavailable = registry.getLibrary(relinkLibKey)?.unavailablePlatforms ?? [];
              upsertLibraryAvailability(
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
              success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 重建链接并补充平台 [${relinkExisting.join(', ')}]`);
            } else {
              success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 重建链接 [${relinkExisting.join(', ')}]`);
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
          const isReplaceGeneral = await resolveLibraryGeneralState(
            dependency, requestedPlatforms, 'top-level-existing', configVars
          );
          const replaceInitialPlatforms = isReplaceGeneral
            ? [GENERAL_PLATFORM]
            : (await resolveRequestedStoreState(
                dependency,
                requestedPlatforms,
                'top-level-existing',
                configVars
              )).actualExisting;
          if (replaceInitialPlatforms.length > 0) {
            await backfillExistingStoreRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              replaceInitialPlatforms,
              isReplaceGeneral,
              allowLegacyIntegrityUpgrade,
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
            success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，创建链接`);
          } else {
            const replaceSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                stage: 'supplement',
                allowDownload: download && !dryRun,
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
                allowLegacyIntegrityUpgrade,
                generalLayoutConversions,
                platformLayoutConversions,
              }
            );
            await registerNestedLibraryReferences(
              replaceSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner,
              'supplement'
            );
            if (replaceSupplementResult.pendingPlatformConversion) {
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              break;
            }

            const replaceState = await resolveRequestedStoreState(
              dependency, requestedPlatforms, 'top-level-existing', configVars
            );
            const {
              actualExisting: replaceExisting,
              satisfiedRequested,
            } = replaceState;
            clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);

            if (replaceExisting.length === 0) {
              const replaceAvailablePlatforms = replaceState.physicalPlatforms;
              warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 已按规则跳过平台 [${platforms.join('/')}], 可用平台 [${replaceAvailablePlatforms.join(', ')}]`);
              const replaceLibKey = registry.getLibraryKey(
                dependency.libName,
                dependency.commit
              );
              const unavailable = registry.getLibrary(replaceLibKey)?.unavailablePlatforms ?? [];
              upsertLibraryAvailability(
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
              success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - Store 已有，创建链接并补充平台 [${replaceExisting.join(', ')}]`);
            } else {
              success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - Store 已有，创建链接 [${replaceExisting.join(', ')}]`);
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
          const { KNOWN_PLATFORM_VALUES } = await import('../core/platform.js');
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
            warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 已按规则跳过平台 [${platforms.join('/')}], 本地有 [${localPlatforms.join(', ')}]`);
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
            upsertLibraryAvailability(dependency, [...unavailable, ...missingRequested]);
            break;
          }

          info(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 正在分析...`);
          const absorbSize = await getDirSize(localPath);

          const progressTracker = new ProgressTracker({
            name: `  移入 Store`, total: absorbSize, showSpeed: true,
          });

          let progressStarted = false;
          let absorbResult: AbsorbResult;
          try {
            const storeCoordinator = new LinkStoreCoordinator(registry, storePath);
            const importOptions = {
              libDir: localPath,
              libName: dependency.libName,
              commit: dependency.commit,
              branch: dependency.branch,
              url: dependency.url,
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

          await registerNestedLibraryReferences(
            absorbResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner,
            'top-level-local'
          );

          let absorbLinkPlatforms = [...Object.keys(absorbResult.platformPaths), ...absorbResult.skippedPlatforms];

          if (absorbLinkPlatforms.length > 0) {
            const absorbSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                stage: 'supplement',
                allowDownload: download && !dryRun,
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
                allowLegacyIntegrityUpgrade,
                generalLayoutConversions,
                platformLayoutConversions,
              }
            );
            await registerNestedLibraryReferences(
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
              hint(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 本地已有，移入 Store 并补充平台 [${absorbLinkPlatforms.join(', ')}]`);
            } else {
              hint(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 本地已有，移入 Store [${absorbLinkPlatforms.join(', ')}]`);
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
            hint(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，项目副本已创建`);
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
          const linkNewInitialState = await resolveRequestedStoreState(
            dependency, requestedPlatforms, 'link-new', configVars
          );
          const missing = linkNewInitialState.missingRequested;
          const linkNewInitialGeneral = await resolveLibraryGeneralState(
            dependency,
            requestedPlatforms,
            'link-new',
            configVars
          );
          const linkNewInitialPlatforms = linkNewInitialGeneral
            ? [GENERAL_PLATFORM]
            : linkNewInitialState.actualExisting;
          if (linkNewInitialPlatforms.length > 0) {
            await backfillExistingStoreRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              linkNewInitialPlatforms,
              linkNewInitialGeneral,
              allowLegacyIntegrityUpgrade,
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
              info(`${dependency.libName} 缺少平台 [${missing.join(', ')}]，开始下载...`);
            }
            const linkNewLibKey = registry.getLibraryKey(dependency.libName, dependency.commit);
            const linkNewHistoryLib = registry.getLibrary(linkNewLibKey);

            const linkNewMonitor = new DownloadMonitor({
              name: `  ${dependency.libName}`, estimatedSize: linkNewHistoryLib?.size, getDirSize,
            });

            let downloadResult: Awaited<ReturnType<typeof downloadThroughCoordinator>>;
            try {
              downloadResult = await downloadThroughCoordinator({
                url: dependency.url, commit: dependency.commit, branch: dependency.branch,
                libName: dependency.libName, platforms: missing, sparse: dependency.sparse, vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                onTempDirCreated: (_tempDir, libDir) => { linkNewMonitor.start(libDir); },
                onHeartbeat: (message) => { linkNewMonitor.heartbeat(message); },
              }, 'link-new', repairDownloadTargets.length > 0 || isRepairingGeneral ? 'integrity-repair' : 'normal');
            } catch (err) {
              if (repairDownloadTargets.length > 0 || isRepairingGeneral) {
                const repairTargetText = repairDownloadTargets.length > 0
                  ? repairDownloadTargets.join(', ')
                  : GENERAL_PLATFORM;
                error(`${dependency.libName} ${repairTargetText} 本地缓存不完整，自动重新下载失败`);
                hint(`可运行 td reset ${dependency.libName} 后重试`);
                debug(`${dependency.libName} 下载失败: ${(err as Error).message}`);
              }
              throw err;
            } finally {
              await linkNewMonitor.stop();
            }

            if (downloadResult.cleanedPlatforms.length > 0) {
              hint(`  已过滤: ${downloadResult.cleanedPlatforms.join(', ')}`);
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
                  gitLightweightDownload
                )) {
                  generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
                } else {
                const linkNewAbsorbResult = await new LinkStoreCoordinator(
                  registry,
                  storePath
                ).apply({
                  mode: 'platforms',
                  requestId: downloadResult.requestId,
                  stage: 'link-new',
                  libDir: downloadResult.libDir,
                  platforms: filteredDownloaded,
                  libName: dependency.libName,
                  commit: dependency.commit,
                  branch: dependency.branch,
                  url: dependency.url,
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
                await registerNestedLibraryReferences(
                  linkNewAbsorbResult.nestedLibraries,
                  implicitStoreReferences,
                  implicitOwner,
                  'link-new'
                );
                const repaired = filteredDownloaded.filter((platform) => repairRequiredSet.has(platform));
                if (repaired.length > 0) {
                  warn(`${dependency.libName} ${repaired.join(', ')} 本地缓存不完整，已重新下载`);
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

          const linkNewState = await resolveRequestedStoreState(
            dependency, requestedPlatforms, 'link-new', configVars
          );
          const {
            actualExisting: linkNewExisting,
            satisfiedRequested,
          } = linkNewState;
          clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
          const isLinkNewGeneral = await resolveLibraryGeneralState(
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
              warn(`${dependency.libName} ${GENERAL_PLATFORM} 本地缓存不完整，已重新下载`);
            } else {
              success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，创建链接`);
            }
          } else if (linkNewExisting.length === 0) {
            const availablePlatforms = linkNewState.physicalPlatforms;
            warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 不支持 ${platforms.join('/')} 平台 [可用: ${availablePlatforms.join(', ')}]`);
            const linkNewLibKey = registry.getLibraryKey(
              dependency.libName,
              dependency.commit
            );
            const unavailable = registry.getLibrary(linkNewLibKey)?.unavailablePlatforms ?? [];
            upsertLibraryAvailability(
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
            success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 创建链接 [${linkNewExisting.join(', ')}]`);
          }
          break;
        }
      }

      // 本地链接集合由本次请求及 sparse 映射决定，不能使用 Store 中全部可用平台。
      const { actualExisting: desiredLocalPlatforms } = await resolveRequestedStoreState(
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
    const missingItems = classified.filter((c) => c.status === DependencyStatus.MISSING);

    if (missingItems.length > 0 && download && !skipAllDownloads) {
      const toDownload = missingItems.filter((item) => {
        const libId = `${item.dependency.libName}@${item.dependency.commit}`;
        return downloadConfirmedLibs.has(libId);
      });

      if (toDownload.length > 0) {
        params.reportStage?.(
          'downloading-and-importing-scope',
          `download-and-import-dependencies:${scopeName}`
        );
        info(`开始并行下载 ${toDownload.length} 个库 (最多 ${concurrency} 个并发)...`);
        blank();

        const isTTY = process.stdout.isTTY ?? false;
        const multiBarManager = isTTY ? new MultiBarManager() : null;
        const downloadLimit = pLimit(concurrency);

        const results = await runParallelDownloadBatch(
          () => toDownload.map((item) =>
            downloadLimit(async () => {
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
            const pLog = {
              info: (msg: string) => multiBarManager ? multiBarManager.log(`[info] ${msg}`) : info(msg),
              success: (msg: string) => multiBarManager ? multiBarManager.log(`[ok] ${msg}`) : success(msg),
              hint: (msg: string) => multiBarManager ? multiBarManager.log(`[hint] ${msg}`) : hint(msg),
              warn: (msg: string) => multiBarManager ? multiBarManager.log(`[warn] ${msg}`) : warn(msg),
              error: (msg: string) => multiBarManager ? multiBarManager.log(`[err] ${msg}`) : error(msg),
            };
            let downloadCompleted = false;

            try {
              const storeCommitPath = path.join(storePath, dependency.libName, dependency.commit);
              const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, configVars);
              const requestedPlatforms = platforms.filter(
                (platform) => !blockedPlatforms.includes(platform)
              );
              if (requestedPlatforms.length === 0) {
                pLog.warn(
                  `${dependency.libName} 请求平台 [${platforms.join(', ')}] 均已按规则跳过，没有可链接产物`
                );
                if (await projectCoordinator.cleanupEmptyDirectory({
                  requestId: `missing-empty:${dependency.libName}@${dependency.commit}:${localPath}`,
                  stage: 'missing-batch',
                  libName: dependency.libName,
                  commit: dependency.commit,
                  projectRoot,
                  targetPath: localPath,
                  reason: 'missing-no-requested-platforms',
                })) {
                  pLog.warn(`${dependency.libName} 已清理历史遗留的空本地目录`);
                }
                return {
                  success: false,
                  name: dependency.libName,
                  skipped: true,
                  skippedPlatforms: blockedPlatforms,
                  unsupported: true,
                };
              }
              const requestedState = await resolveRequestedStoreState(
                dependency,
                requestedPlatforms,
                'missing-batch',
                configVars
              );
              const existing = requestedState.actualExisting.filter(
                (platform) => !repairRequiredSet.has(platform)
              );
              if (existing.length > 0) {
                await backfillExistingStoreRegistryState(
                  dependency.libName,
                  dependency.commit,
                  dependency.branch,
                  dependency.url,
                  existing,
                  false,
                  allowLegacyIntegrityUpgrade,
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
                  pLog.warn(
                    `${dependency.libName} 请求平台 [${requestedPlatforms.join(', ')}] 在 Store 中没有可链接产物，已拒绝创建空目录`
                  );
                  if (await projectCoordinator.cleanupEmptyDirectory({
                    requestId: `missing-empty:${dependency.libName}@${dependency.commit}:${localPath}`,
                    stage: 'missing-batch',
                    libName: dependency.libName,
                    commit: dependency.commit,
                    projectRoot,
                    targetPath: localPath,
                    reason: 'missing-no-store-platforms',
                  })) {
                    pLog.warn(`${dependency.libName} 已清理历史遗留的空本地目录`);
                  }
                  return {
                    success: false,
                    name: dependency.libName,
                    skipped: true,
                    skippedPlatforms: requestedPlatforms,
                  };
                }
                pLog.info(`${dependency.libName} 所有平台已存在，直接链接...`);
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
                pLog.success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 链接完成 [${existing.join(', ')}]`);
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
                  pLog.warn(`${dependency.libName} 平台 [${knownUnavailable.join(', ')}] 已按规则跳过`);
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
                  pLog.warn(`${dependency.libName} 已清理历史遗留的空本地目录`);
                }
                return { success: false, name: dependency.libName, skipped: true, skippedPlatforms: missing, unsupported: true };
              }

              const repairDownloadTargets = dlToDownload.filter((platform) => repairRequiredSet.has(platform));
              const isRepairingGeneral = repairRequiredSet.has(GENERAL_PLATFORM);
              if (repairDownloadTargets.length === 0 && !isRepairingGeneral) {
                pLog.info(`下载 ${dependency.libName} [${dlToDownload.join(', ')}]...`);
              } else {
                const repairTargetText = repairDownloadTargets.length > 0
                  ? repairDownloadTargets.join(', ')
                  : GENERAL_PLATFORM;
                debug(`${dependency.libName} ${repairTargetText} 本地缓存不完整，开始重新下载`);
              }
              const estimatedSize = historyLib?.size;

              const downloadMonitor = new DownloadMonitor({
                name: `  ${dependency.libName}`, estimatedSize, getDirSize,
                manager: multiBarManager ?? undefined,
              });

              let downloadResult: Awaited<ReturnType<typeof downloadThroughCoordinator>>;
              try {
                downloadResult = await downloadThroughCoordinator({
                  url: dependency.url, commit: dependency.commit, branch: dependency.branch,
                  libName: dependency.libName, platforms: dlToDownload, sparse: dependency.sparse,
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
                pLog.hint(`  已过滤: ${downloadResult.cleanedPlatforms.join(', ')}`);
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
                  const compatibility = await resolveGeneralDownloadCompatibility(
                    dependency,
                    requestedPlatforms,
                    downloadResult,
                    'missing-batch',
                    configVars
                  );
                  if (compatibility.mode === 'convert-platform-layout') {
                    await generalLayoutConversions.register(
                      dependency,
                      downloadResult,
                      'parallel-download',
                      configVars
                    );
                    assertStoreRegistryState(
                      registry,
                      dependency.libName,
                      dependency.commit,
                      compatibility.platforms,
                      false,
                      'missing-batch'
                    );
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
                    pLog.warn(
                      `${dependency.libName} 已确认属于 General，` +
                      `将在依赖处理完成后统一修复旧平台链接 [${compatibility.platforms.join(', ')}]`
                    );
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
                  await new LinkStoreCoordinator(registry, storePath).apply({
                    mode: 'general',
                    requestId: downloadResult.requestId,
                    stage: 'missing-batch',
                    libDir: downloadResult.libDir,
                    libName: dependency.libName,
                    commit: dependency.commit,
                    branch: dependency.branch,
                    url: dependency.url,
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
                    pLog.warn(`${dependency.libName} ${GENERAL_PLATFORM} 本地缓存不完整，已重新下载`);
                  } else if (repairDownloadTargets.length > 0) {
                    pLog.warn(`${dependency.libName} ${repairDownloadTargets.join(', ')} 本地缓存不完整，已重新下载`);
                  } else {
                    pLog.success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，下载完成`);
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
                  upsertLibraryAvailability(dependency, updatedUnavailable);
                  pLog.warn(`${dependency.libName} 平台 [${newUnavailable.join(', ')}] 远程不存在，已记录`);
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
                    gitLightweightDownload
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
                  const downloadAbsorbResult = await new LinkStoreCoordinator(
                    registry,
                    storePath
                  ).apply({
                    mode: 'platforms',
                    requestId: downloadResult.requestId,
                    stage: 'missing-batch',
                    libDir: downloadResult.libDir,
                    platforms: filteredDownloaded,
                    libName: dependency.libName,
                    commit: dependency.commit,
                    branch: dependency.branch,
                    url: dependency.url,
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
                  await registerNestedLibraryReferences(
                    downloadAbsorbResult.nestedLibraries,
                    implicitStoreReferences,
                    implicitOwner,
                    'missing-batch'
                  );
                }

                const linkPlatforms = [...existing, ...filteredDownloaded];
                if (linkPlatforms.length === 0) {
                  pLog.warn(
                    `${dependency.libName} 下载后没有生成请求平台 [${requestedPlatforms.join(', ')}] 的可链接产物，已拒绝创建空目录`
                  );
                  if (await projectCoordinator.cleanupEmptyDirectory({
                    requestId: `missing-empty:${dependency.libName}@${dependency.commit}:${localPath}`,
                    stage: 'missing-batch',
                    libName: dependency.libName,
                    commit: dependency.commit,
                    projectRoot,
                    targetPath: localPath,
                    reason: 'missing-download-produced-no-platforms',
                  })) {
                    pLog.warn(`${dependency.libName} 已清理历史遗留的空本地目录`);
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
                });

                const notLinkedPlatforms = resolveRequestedPlatformsByActual(
                  requestedPlatforms,
                  dependency.sparse,
                  linkPlatforms,
                  configVars
                ).missingRequested;
                const repaired = filteredDownloaded.filter((platform) => repairRequiredSet.has(platform));
                if (repaired.length > 0) {
                  pLog.warn(`${dependency.libName} ${repaired.join(', ')} 本地缓存不完整，已重新下载`);
                } else {
                  pLog.success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 下载完成 [${linkPlatforms.join(', ')}]`);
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
              if (downloadCompleted) {
                pLog.error(`${dependency.libName} Store 导入或项目处理失败: ${(err as Error).message}`);
                return {
                  success: false,
                  name: dependency.libName,
                  error: (err as Error).message,
                  fatal: true,
                };
              }
              const repairTargets = repairRequiredPlatforms.filter(
                (platform) => platforms.includes(platform) || platform === GENERAL_PLATFORM
              );
              const repairFailure = repairTargets.length > 0;
              if (repairTargets.length > 0) {
                pLog.error(`${dependency.libName} ${repairTargets.join(', ')} 本地缓存不完整，自动重新下载失败`);
                pLog.hint(`可运行 td reset ${dependency.libName} 后重试`);
                debug(`${dependency.libName} 下载失败: ${(err as Error).message}`);
              } else {
                pLog.error(`${dependency.libName} 下载失败: ${(err as Error).message}`);
              }
              return {
                success: false,
                name: dependency.libName,
                error: (err as Error).message,
                repairFailure,
              };
            }
            })
          ),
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

        blank();
        info(`下载完成: ${succeeded.length}/${toDownload.length} 个库`);
        if (failed.length > 0) warn(`${failed.length} 个库下载失败`);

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
          blank();
          warn('以下库/平台组合不可用（已跳过）:');
          for (const item of allSkipped) {
            warn(`  - ${item.name} / ${item.platforms.join(', ')}`);
          }
        }

        for (const r of succeeded) downloadedLibs.push(r.name);
      }
    } else if (missingItems.length > 0 && !download) {
      for (const item of missingItems) {
        warn(`${item.dependency.libName} (${item.dependency.commit.slice(0, 7)}) - 缺失 (跳过下载)`);
      }
    }

    // 9. 处理嵌套依赖 (actions)
    params.reportStage?.('processing-nested-actions', `process-nested-actions:${scopeName}`);
    const actions = selectedActions;

    const nestedLinkedDeps: NestedLinkedDep[] = [];

    if (actions.length > 0) {
      blank();
      separator();
      info(`发现 ${actions.length} 个嵌套依赖配置`);

      const nestedContext: NestedContext = {
        depth: 0,
        platforms,
        codepacPlatforms,
        vars: configVars,
      };

      for (const action of actions) {
        await processAction(action, nestedContext, new Set(), {
          tx, projectCoordinator, registry, projectRoot, storePath, dryRun, download, yes,
          gitLightweightDownload, skipActions: new Set(params.skipActions ?? []),
          scope, generalDependencyKeys, implicitStoreReferences, downloadedLibs, nestedLinkedDeps,
          generalLayoutConversions,
          platformLayoutConversions,
          dependencyRequests,
          planningService,
        });
      }
    }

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

      const storeCommitPath = path.join(
        storePath,
        item.dependency.libName,
        item.dependency.commit
      );
      const identityKey = dependencyIdentityKey(item.dependency, item.localPath);
      if (
        generalDependencyKeys.has(identityKey) &&
        platformLayoutConversions.has(item.dependency)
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

/**
 * 执行链接操作
 */
export async function linkProject(projectPath: string, options: LinkOptions): Promise<void> {
  try {
    await executeLinkProject(projectPath, options);
  } catch (err) {
    throw toCommandFailure(err);
  }
}

interface LinkExecutionTrace {
  stage: string;
  operation: string;
  project: string;
}

async function executeLinkProject(projectPath: string, options: LinkOptions): Promise<void> {
  const trace: LinkExecutionTrace = {
    stage: 'resolve-project-root',
    operation: 'resolve-project-root',
    project: path.resolve(projectPath),
  };
  const reportTrace = (stage: string, operation: string, project?: string): void => {
    trace.stage = stage;
    trace.operation = operation;
    if (project) trace.project = project;
    debug(
      `[link] 阶段切换: command=link, project=${trace.project}, ` +
        `stage=${stage}, operation=${operation}`
    );
  };
  debug(
    `[link] 命令执行开始: command=link, inputProject=${projectPath}, ` +
      `resolvedInput=${trace.project}, platforms=${options.platform?.join(',') ?? 'interactive'}, ` +
      `configs=${options.config?.join(',') ?? 'interactive'}, ` +
      `download=${options.download !== false}, dryRun=${options.dryRun === true}, ` +
      `yes=${options.yes === true}, submodules=${options.submodules !== false}, ` +
      `skipActions=${options.skipAction?.join(',') ?? 'none'}`
  );
  try {
    await executeLinkProjectFlow(projectPath, options, reportTrace);
    debug(
      `[link] 命令执行完成: command=link, project=${trace.project}, ` +
        `stage=${trace.stage}, operation=${trace.operation}, ` +
        `output=${trace.stage === 'cancelled' ? 'cancelled' : 'completed'}, finalExitCode=0`
    );
  } catch (err) {
    const failure = toCommandFailure(err);
    debug(
      `[link] 命令执行失败: command=link, project=${trace.project}, ` +
        `stage=${trace.stage}, failedOperation=${trace.operation}, output=failed, ` +
        `finalExitCode=${failure.exitCode}, message=${failure.message}`
    );
    throw failure;
  }
}

async function executeLinkProjectFlow(
  projectPath: string,
  options: LinkOptions,
  reportTrace: (stage: string, operation: string, project?: string) => void
): Promise<void> {
  const {
    absolutePath,
    normalizedPath,
    configPath: discoveredConfigPath,
  } = await resolveProjectRootPath(projectPath);
  reportTrace('load-config', 'load-runtime-config', normalizedPath);

  // === 阶段 1: 初始化 ===
  const cfg = await config.load({ migrate: !options.dryRun });
  if (options.dryRun && cfg && config.checkConfigVersion(cfg) === 'migrate') {
    throw new Error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
  }
  if (cfg?.logLevel) setLogLevel(cfg.logLevel);
  if (cfg?.proxy) setProxyConfig(cfg.proxy);
  const concurrency = cfg?.concurrency ?? 5;
  const gitLightweightDownload = cfg?.gitLightweightDownload ?? true;
  debug(
    `[link] 运行配置加载完成: command=link, project=${normalizedPath}, stage=load-config, ` +
      `config=${cfg ? 'loaded' : 'missing'}, migrate=${!options.dryRun}, ` +
      `concurrency=${concurrency}, gitLightweightDownload=${gitLightweightDownload}, ` +
      `proxy=${cfg?.proxy ? 'configured' : 'none'}`
  );

  reportTrace('resolve-store', 'load-store-path', normalizedPath);
  const storePath = await store.getStorePath();

  // 必须先恢复 Registry 文件和项目目录，再加载内存登记并据此选择平台与配置。
  let registry: RegistryManager;
  if (!options.dryRun) {
    reportTrace('recover-project-transactions', 'recover-project-transactions', normalizedPath);
    let recoveryInProgress = false;
    try {
      const preparation = await prepareRegistryForWrite({
        command: 'link',
        storeRoot: storePath,
        transactionRecovery: {
          onRecoveryStart: (transaction) => {
            recoveryInProgress = true;
            warn(`发现未完成的事务 (${transaction.id.slice(0, 8)})`);
            info('正在尝试回滚...');
          },
          onRecoveryComplete: () => {
            recoveryInProgress = false;
            success('事务回滚完成');
          },
          onRecoveryFailure: (transaction, rollbackErrors) => {
            for (const rollbackError of rollbackErrors) {
              error(
                `[transaction] 历史事务恢复失败: transaction=${transaction.id}, ` +
                  `detail=${rollbackError}`
              );
            }
          },
        },
      });
      registry = preparation.registry;
      debug(
        `[link] Registry 写入准备完成: command=link, project=${normalizedPath}, ` +
          `stage=recover-project-transactions, ` +
          `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
          `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
          `registryMigrated=${preparation.migration.changed}, output=continue`
      );
    } catch (err) {
      if (recoveryInProgress) {
        error(`回滚失败: ${(err as Error).message}`);
        hint('请手动检查 Store 和项目目录状态');
      }
      throw err;
    }
  } else {
    reportTrace('inspect-project-transactions', 'list-pending-project-transactions', normalizedPath);
    const pendingTransactions = await Transaction.getPendingTransactions();
    debug(
      `[link] dry-run 跳过事务恢复与事务日志创建: pending=${pendingTransactions.length}`
    );
    registry = await openRegistryReadOnly({ command: 'link-dry-run' });
  }

  reportTrace('load-registry', 'load-registry', normalizedPath);
  const existingProject = registry.getProjectByPath(normalizedPath);
  const rememberedPlatforms = existingProject?.platforms;
  debug(
    `[link] Registry 加载完成: command=link, project=${normalizedPath}, stage=load-registry, ` +
      `projects=${registry.listProjects().length}, existingProject=${existingProject ? 'found' : 'none'}, ` +
      `rememberedPlatforms=${rememberedPlatforms?.join(',') ?? 'none'}`
  );

  // 确定平台列表
  reportTrace('select-platforms', 'resolve-requested-platforms', normalizedPath);
  let platforms: string[];
  if (options.platform && options.platform.length > 0) {
    platforms = parsePlatformArgs(options.platform);
  } else if (!options.yes && process.stdout.isTTY) {
    const selectedPlatforms = await defaultLinkPresentation.selectPlatforms({
      requestId: `link:${normalizedPath}:platforms`,
      projectRoot: normalizedPath,
      stage: 'select-platforms',
      remembered: rememberedPlatforms,
    });
    if (selectedPlatforms === PROMPT_CANCELLED) {
      reportTrace('cancelled', 'platform-selection-cancelled', normalizedPath);
      info('已取消');
      return;
    }
    platforms = selectedPlatforms;
    if (platforms.length === 0) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: '至少需要选择一个平台',
      });
    }
  } else {
    hint('示例: tanmi-dock link -p mac ios');
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: '非交互模式下必须使用 -p 指定平台',
    });
  }
  debug(
    `[link] 平台选择完成: command=link, project=${normalizedPath}, ` +
      `stage=select-platforms, source=${options.platform?.length ? 'arguments' : 'interactive'}, ` +
      `platforms=${platforms.join(',')}`
  );

  // 检查项目路径
  reportTrace('validate-project-path', 'inspect-project-directory', normalizedPath);
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isDirectory()) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.NOINPUT,
        message: `路径不是目录: ${absolutePath}`,
      });
    }
  } catch (err) {
    if (err instanceof CommandFailure) throw err;
    const message = isPathMissingError(err)
      ? `路径不存在: ${absolutePath}`
      : `项目路径无法访问: path=${absolutePath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
        `message=${(err as Error).message}`;
    throw new CommandFailure({
      exitCode: EXIT_CODES.NOINPUT,
      message,
      cause: err,
    });
  }
  debug(
    `[link] 项目目录检查完成: command=link, project=${normalizedPath}, ` +
      'stage=validate-project-path, result=directory-accessible'
  );

  // 发现可选配置文件，扫描位置跟随实际主配置所在目录。
  reportTrace('discover-configs', 'discover-project-configs', normalizedPath);
  const configDiscovery = discoveredConfigPath
    ? await findAllCodepacConfigs(path.dirname(discoveredConfigPath))
    : null;
  let selectedOptionalConfigs: OptionalConfigInfo[] = [];

  if (configDiscovery && configDiscovery.optionalConfigs.length > 0) {
    if (options.config && options.config.length > 0) {
      for (const configName of options.config) {
        const found = configDiscovery.optionalConfigs.find(c => c.name === configName);
        if (!found) {
          hint(`可用配置: ${configDiscovery.optionalConfigs.map(c => c.name).join(', ')}`);
          throw new CommandFailure({
            exitCode: EXIT_CODES.MISUSE,
            message: `找不到指定的配置: ${configName}`,
          });
        }
        selectedOptionalConfigs.push(found);
      }
    } else if (options.yes) {
      // --yes 模式：跳过可选配置选择
    } else if (process.stdout.isTTY) {
      const rememberedConfigs = existingProject?.optionalConfigs ?? [];
      const selectOptions: SelectOptionalConfigsOptions = {
        isTTY: true,
        specifiedConfigs: rememberedConfigs,
      };
      const selected = await defaultLinkPresentation.selectOptionalConfigs({
        requestId: `link:${normalizedPath}:optional-configs`,
        projectRoot: normalizedPath,
        stage: 'select-optional-configs',
        configs: configDiscovery.optionalConfigs,
        options: selectOptions,
      });
      if (selected === PROMPT_CANCELLED) {
        reportTrace('cancelled', 'optional-config-selection-cancelled', normalizedPath);
        info('已取消');
        return;
      }
      selectedOptionalConfigs = selected;
    } else {
      hint(`可用配置: ${configDiscovery.optionalConfigs.map(c => c.name).join(', ')}`);
      hint(`示例: td link --config ${configDiscovery.optionalConfigs[0].name}`);
      hint('或使用 --yes 跳过可选配置');
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: '发现可选配置文件，非交互模式下必须使用 --config 或 --yes 参数',
      });
    }
  }

  // 查找主配置文件
  const mainConfigPath = discoveredConfigPath;
  if (!mainConfigPath) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: '找不到 codepac-dep.json 配置文件，已搜索: 3rdparty, .',
    });
  }
  debug(
    `[link] 项目配置发现完成: command=link, project=${normalizedPath}, ` +
      `stage=discover-configs, mainConfig=${mainConfigPath}, ` +
      `optionalAvailable=${configDiscovery?.optionalConfigs.length ?? 0}, ` +
      `optionalSelected=${selectedOptionalConfigs.map((item) => item.name).join(',') || 'none'}`
  );

  // === 阶段 2: Submodule 检测 ===
  reportTrace('discover-submodules', 'discover-submodule-configs', normalizedPath);
  let selectedSubmodules: SubmoduleConfigWithSelection[] = [];
  if (options.submodules !== false) {
    const codepacPlatforms = [...new Set(platforms.map((platform) => getBaseKeyForCodepac(platform)))];
    const submoduleConfigs = await findSubmoduleConfigs(normalizedPath, '', 0, codepacPlatforms);
    if (submoduleConfigs.length > 0) {
      selectedSubmodules = await selectSubmodules(submoduleConfigs, options, existingProject?.submodules);

      // 为选中的 submodule 处理可选配置
      for (const sub of selectedSubmodules) {
        if (sub.optionalConfigs.length === 0) continue;

        const rememberedConfigs = existingProject?.submoduleOptionalConfigs?.[sub.relativePath] ?? [];
        if (options.yes) {
          sub.selectedOptionalConfigs = sub.optionalConfigs.filter((configInfo) =>
            rememberedConfigs.includes(configInfo.name)
          );
        } else if (process.stdout.isTTY) {
          info(`${sub.name} 发现可选配置:`);
          const selected = await defaultLinkPresentation.selectOptionalConfigs({
            requestId: `link:${normalizedPath}:submodule:${sub.relativePath}:optional-configs`,
            projectRoot: normalizedPath,
            scopeName: sub.relativePath,
            stage: 'select-submodule-optional-configs',
            configs: sub.optionalConfigs,
            options: { isTTY: true, specifiedConfigs: rememberedConfigs },
          });
          if (selected !== PROMPT_CANCELLED) {
            sub.selectedOptionalConfigs = selected;
          }
        }
      }
    }
  }
  debug(
    `[link] 子模块配置检测完成: command=link, project=${normalizedPath}, ` +
      `stage=discover-submodules, enabled=${options.submodules !== false}, ` +
      `selected=${selectedSubmodules.map((item) => item.relativePath).join(',') || 'none'}`
  );

  // 当前可访问配置先完成全项目内容身份预检；运行中才生成的嵌套配置继续由分步跟踪器核对。
  reportTrace('preflight-dependency-graph', 'validate-store-content-requests', normalizedPath);
  const planningService = new LinkPlanningService();
  const dependencyPreflight = await planningService.prepare({
    projectRoot: normalizedPath,
    configPath: mainConfigPath,
    platforms,
    selection: {
      optionalConfigs: selectedOptionalConfigs.map((item) => item.name),
      submodules: selectedSubmodules.map((submodule) => ({
        relativePath: submodule.relativePath,
        optionalConfigs:
          submodule.selectedOptionalConfigs?.map((item) => item.name) ?? [],
      })),
      skipActionNames: options.skipAction ?? [],
    },
  });
  const preflightErrors = dependencyPreflight.requestConflicts;
  debug(
    `[link] 依赖图预检完成: command=link, project=${normalizedPath}, ` +
      `stage=preflight-dependency-graph, nodes=${dependencyPreflight.nodes.length}, ` +
      `diagnostics=${dependencyPreflight.diagnostics.length}, ` +
      `deferredMissingConfigs=${dependencyPreflight.diagnostics.filter((item) => item.code === 'action-config-missing').length}, ` +
      `requestConflicts=${preflightErrors.length}, ` +
      `deferredDiagnostics=${dependencyPreflight.deferredDiagnostics.length}, ` +
      `output=${preflightErrors.length > 0 ? 'stop-before-transaction' : 'continue'}`
  );
  if (preflightErrors.length > 0) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: preflightErrors.map((item) => item.message).join('; '),
    });
  }
  const dependencyRequests = new DependencyRequestTracker();
  const preflightRequestConflicts = dependencyRequests.registerAll(dependencyPreflight.nodes);
  if (preflightRequestConflicts.length > 0) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: preflightRequestConflicts.map((item) => item.message).join('; '),
    });
  }

  // === 阶段 3: 规范化 + 事务准备 ===
  const normalizedRoot = normalizedPath;
  const wasNormalized = normalizedRoot !== absolutePath;
  const projectRegistrationsToReplace = new Map<
    string,
    { path: string; reason: 'normalized-path' | 'duplicate-config' }
  >();

  if (wasNormalized) {
    info(`项目根目录规范化: ${absolutePath} → ${normalizedRoot}`);
    const oldHash = registry.hashPath(absolutePath);
    const oldProject = registry.getProject(oldHash);
    if (oldProject) {
      info('迁移旧的项目登记...');
      projectRegistrationsToReplace.set(oldHash, {
        path: oldProject.path,
        reason: 'normalized-path',
      });
    }
  }

  const absConfigPath = path.resolve(normalizedRoot, getRelativeConfigPath(normalizedRoot, mainConfigPath));
  const allProjects = registry.listProjects();
  for (const proj of allProjects) {
    if (pathsEqual(proj.path, normalizedRoot)) continue;
    const projAbsConfig = path.resolve(proj.path, proj.configPath);
    if (pathsEqual(projAbsConfig, absConfigPath)) {
      info(`清理重复登记: ${proj.path}`);
      projectRegistrationsToReplace.set(registry.hashPath(proj.path), {
        path: proj.path,
        reason: 'duplicate-config',
      });
    }
  }

  const finalPath = normalizedRoot;

  if (!options.dryRun) {
    reportTrace('recover-store-cleanup', 'recover-store-cleanup', finalPath);
    const recovered = await new SpaceService(registry, storePath)
      .createCleanupExecutor()
      .recoverPending();
    debug(`[link] 清理日志恢复完成: recovered=${recovered}, store=${storePath}`);
  }
  const projectHash = registry.hashPath(finalPath);
  const tx = new Transaction(finalPath, storePath);
  const projectCoordinator = new LinkProjectCoordinator(tx);
  if (!options.dryRun) {
    reportTrace('start-project-transaction', 'begin-project-transaction', finalPath);
    await tx.begin();
    debug(
      `[link] 项目事务开始: command=link, project=${finalPath}, transaction=${tx.id}, ` +
      'stage=start-project-transaction, state=active'
    );
  }
  const cancellationRegistrySnapshot = options.dryRun
    ? undefined
    : registry.snapshotPersistedState();
  if (cancellationRegistrySnapshot) {
    debug(
      `[link-registry] 取消恢复快照创建完成: project=${finalPath}, transaction=${tx.id}, ` +
      `projects=${Object.keys(cancellationRegistrySnapshot.projects).length}, ` +
      `libraries=${Object.keys(cancellationRegistrySnapshot.libraries).length}, ` +
      `stores=${Object.keys(cancellationRegistrySnapshot.stores).length}, source=persisted-state`
    );
  }
  let transactionCommitted = false;
  let projectRegistryStage = 'linking';
  let currentOperation = 'initialize-link-scope';
  let projectRegistryState = 'unchanged';
  let storeRecoveryState = 'not-run';
  let registryRecoveryPresentation: LinkRegistryRecoveryPresentation | undefined;
  let postCommitOperation = 'none';
  let postCommitStoreState = 'project-and-store-committed';
  const layoutCoordinator = new LinkLayoutConversionCoordinator();
  const generalLayoutConversions = layoutCoordinator.generalQueue;
  const platformLayoutConversions = layoutCoordinator.platformQueue;
  let cancellationRecoveryHandled = false;
  const reportLinkStage = (stage: string, operation: string): void => {
    projectRegistryStage = stage;
    currentOperation = operation;
    reportTrace(stage, operation, finalPath);
    debug(
      `[link] 阶段切换: command=link, project=${finalPath}, transaction=${tx.id}, ` +
        `stage=${stage}, operation=${operation}, projectRegistryState=${projectRegistryState}`
    );
  };
  const cancelLinkExecution = async (
    result: LinkScopeCancelledResult
  ): Promise<void> => {
    reportLinkStage('cancelling', `cancel-link:${result.stage}`);
    debug(
      `[link] 收到取消结果: command=link, project=${finalPath}, transaction=${tx.id}, ` +
      `scope=${result.scopeName}, stage=${result.stage}, reason=${result.reason}, ` +
      `generalConversions=${generalLayoutConversions.list().length}, ` +
      `platformConversions=${platformLayoutConversions.list().length}, ` +
      'projectRegistryState=in-memory-may-change, action=rollback-and-restore'
    );
    currentOperation = 'rollback-cancelled-project-transaction';
    const recovery = await recoverCancelledLink({
      project: finalPath,
      transactionId: tx.id,
      scopeName: result.scopeName,
      stage: result.stage,
      reason: result.reason,
      rollback: options.dryRun ? async () => [] : () => tx.rollback(),
      restoreRegistry: () => {
        if (options.dryRun) return;
        if (!cancellationRegistrySnapshot) throw new Error('取消恢复快照不存在');
        registry.restoreState(cancellationRegistrySnapshot);
      },
      cleanups: [
        {
          name: 'general-layout-downloads',
          pendingCount: generalLayoutConversions.list().length,
          cleanup: () => generalLayoutConversions.cleanup({ strict: true }),
        },
        {
          name: 'platform-layout-downloads',
          pendingCount: platformLayoutConversions.list().length,
          cleanup: () => platformLayoutConversions.cleanup({ strict: true }),
        },
      ],
    });
    cancellationRecoveryHandled = true;
    if (recovery.failures.length > 0) {
      const detail = recovery.failures.map((failure) =>
        `${failure.operation}${failure.participant ? `:${failure.participant}` : ''}=${failure.message}`
      ).join('; ');
      throw new CommandFailure({
        exitCode: EXIT_CODES.IOERR,
        message:
          `取消链接时恢复未完成: transaction=${tx.id}, ` +
          `failures=${recovery.failures.length}, detail=${detail}`,
      });
    }
    reportTrace('cancelled', `link-cancelled:${result.stage}`, finalPath);
    debug(
      `[link] 取消处理完成: command=link, project=${finalPath}, transaction=${tx.id}, ` +
      `scope=${result.scopeName}, stage=${result.stage}, rollback=completed, ` +
      'registryMemoryRestored=true, registrySaved=false, projectCommitted=false, ' +
      'submoduleLinkScopesStarted=false, output=cancelled'
    );
  };

  // === 阶段 4: 依次执行 linkScope ===
  try {
    // 主项目
    const mainResult = await linkScope({
      scopeName: '主项目',
      configPath: mainConfigPath,
      platforms,
      finalLinkPlatforms: platforms,
      scanExtraPlatforms: true,
      registry, tx, projectCoordinator,
      projectRoot: finalPath,
      storePath,
      download: options.download,
      dryRun: options.dryRun,
      yes: options.yes,
      concurrency,
      gitLightweightDownload,
      optionalConfigs: selectedOptionalConfigs,
      skipActions: options.skipAction ?? [],
      generalLayoutConversions,
      platformLayoutConversions,
      dependencyRequests,
      planningService,
      reportStage: reportLinkStage,
    });

    if (mainResult.status === 'cancelled') {
      await cancelLinkExecution(mainResult);
      return;
    }

    const finalLinkPlatforms = mainResult.finalLinkPlatforms;

    // 如果 dry-run 模式，linkScope 内已显示信息
    if (options.dryRun) {
      // submodule 也需要 dry-run 显示
      for (const sub of selectedSubmodules) {
        blank();
        separator();
        info(`子模块: ${sub.name}`);
        await linkScope({
          scopeName: sub.name,
          configPath: sub.configPath,
          platforms,
          finalLinkPlatforms,
          scanExtraPlatforms: false,
          registry, tx, projectCoordinator,
          projectRoot: finalPath,
          storePath,
          download: options.download,
          dryRun: true,
          yes: options.yes,
          concurrency,
          gitLightweightDownload,
          optionalConfigs: sub.selectedOptionalConfigs,
          scope: sub.relativePath,
          skipActions: options.skipAction ?? [],
          generalLayoutConversions,
          platformLayoutConversions,
          dependencyRequests,
          planningService,
          reportStage: reportLinkStage,
        });
      }
      reportTrace('dry-run-completed', 'render-dry-run-result', finalPath);
      return;
    }

    // Submodule scopes
    const subResults: LinkScopeCompletedResult[] = [];
    for (const sub of selectedSubmodules) {
      blank();
      separator();
      info(`链接子模块: ${sub.name}`);
      const subResult = await linkScope({
        scopeName: sub.name,
        configPath: sub.configPath,
        platforms,
        finalLinkPlatforms,
        scanExtraPlatforms: false,
        registry, tx, projectCoordinator,
        projectRoot: finalPath,
        storePath,
        download: options.download,
        dryRun: options.dryRun,
        yes: options.yes,
        concurrency,
        gitLightweightDownload,
        optionalConfigs: sub.selectedOptionalConfigs,
        scope: sub.relativePath,
        skipActions: options.skipAction ?? [],
        generalLayoutConversions,
        platformLayoutConversions,
        dependencyRequests,
        planningService,
        reportStage: reportLinkStage,
      });
      if (subResult.status === 'cancelled') {
        await cancelLinkExecution(subResult);
        return;
      }
      subResults.push(subResult);
    }

    // === 阶段 5: 合并结果、注册项目 ===
    projectRegistryStage = 'committing-project-registry';
    currentOperation = 'commit-project-registry';
    const relConfigPath = getRelativeConfigPath(finalPath, mainConfigPath);
    registryRecoveryPresentation = new LinkRegistryRecoveryPresentation(tx.id);
    const commitResult = await new LinkRegistryCommitter().commit({
      requestId: `link:${projectHash}:${tx.id}`,
      projectHash,
      project: {
        path: finalPath,
        configPath: relConfigPath,
        lastLinked: new Date().toISOString(),
        platforms: finalLinkPlatforms,
        optionalConfigs:
          selectedOptionalConfigs.length > 0
            ? selectedOptionalConfigs.map((configInfo) => configInfo.name)
            : undefined,
        submodules:
          selectedSubmodules.length > 0
            ? selectedSubmodules.map((submodule) => submodule.relativePath)
            : undefined,
        submoduleOptionalConfigs: buildSubmoduleOptionalConfigState(selectedSubmodules),
      },
      existingProject,
      replacements: [...projectRegistrationsToReplace].map(([registrationHash, registration]) => ({
        projectHash: registrationHash,
        path: registration.path,
        reason: registration.reason,
      })),
      scopes: [
        {
          scopeName: '主项目',
          linkedDependencies: mainResult.linkedDeps,
          nestedLinkedDependencies: mainResult.nestedLinkedDeps,
          implicitStoreReferences: mainResult.implicitStoreReferences,
        },
        ...subResults.map((result, index) => ({
          scopeName: selectedSubmodules[index].name,
          linkedDependencies: result.linkedDeps,
          nestedLinkedDependencies: result.nestedLinkedDeps,
          implicitStoreReferences: result.implicitStoreReferences,
        })),
      ],
      storePath,
      registry,
      transaction: tx,
      projectCoordinator,
      layoutCoordinator,
      observeRecovery: registryRecoveryPresentation.observe,
    });
    transactionCommitted = true;
    projectRegistryState = 'committed';
    if (commitResult.commitCall === 'threw-after-commit') {
      logLinkRegistryResultSafely(
        () => debug(
          `[link-registry] 项目事务提交结束处理延期: requestId=${commitResult.requestId}, ` +
            `project=${projectHash}, transaction=${tx.id}, status=${tx.getStatus()}, ` +
            `message=${commitResult.deferredIssue instanceof Error
              ? commitResult.deferredIssue.message
              : String(commitResult.deferredIssue)}`
        ),
        `link-command-commit-deferred:${commitResult.requestId}`
      );
    }
    for (const conversion of commitResult.conversions) {
      projectRegistryStage = `finalizing-${conversion.direction}`;
      postCommitOperation = `finalize-store-layout:${conversion.direction}`;
      postCommitStoreState = 'layout-finalize-in-progress';
      debug(
        `[link-layout] 转换提交清理开始: projectTransaction=${tx.id}, ` +
        `conversionTransaction=${conversion.transactionId}, direction=${conversion.direction}, ` +
        `lib=${conversion.libName}, commit=${conversion.commit}, state=finalizing`
      );
      await conversion.finalize();
      postCommitStoreState = 'project-and-store-committed';
      debug(
        `[link-layout] 转换提交清理完成: projectTransaction=${tx.id}, ` +
        `conversionTransaction=${conversion.transactionId}, direction=${conversion.direction}, ` +
        `lib=${conversion.libName}, commit=${conversion.commit}, output=completed`
      );
    }
    projectRegistryStage = 'cleaning-layout-downloads';
    postCommitOperation = 'cleanup-layout-downloads';
    await generalLayoutConversions.cleanup();
    await platformLayoutConversions.cleanup();

    // === 阶段 6: 统计报告 ===
    projectRegistryStage = 'building-link-report';
    postCommitOperation = 'build-link-report';
    const allSavedBytes = mainResult.savedBytes + subResults.reduce((sum, r) => sum + r.savedBytes, 0);

    blank();
    separator();

    if (selectedSubmodules.length > 0) {
      // 分组显示
      const mainLinked = mainResult.stats.linked + mainResult.stats.relink + mainResult.stats.replace +
        mainResult.stats.absorb + mainResult.stats.linkNew + mainResult.downloadedLibs.length;
      const mainNested = mainResult.nestedLinkedDeps.length;
      info(`主项目: ${mainLinked + mainNested} 个库` +
        (mainNested > 0 ? ` (顶层 ${mainLinked}, 嵌套 ${mainNested})` : ''));

      let totalLinked = mainLinked + mainNested;
      for (let i = 0; i < subResults.length; i++) {
        const subR = subResults[i];
        const subLinked = subR.stats.linked + subR.stats.relink + subR.stats.replace +
          subR.stats.absorb + subR.stats.linkNew + subR.downloadedLibs.length;
        const subNested = subR.nestedLinkedDeps.length;
        info(`${selectedSubmodules[i].name}: ${subLinked + subNested} 个库` +
          (subNested > 0 ? ` (顶层 ${subLinked}, 嵌套 ${subNested})` : ''));
        totalLinked += subLinked + subNested;
      }
      info(`完成: 共链接 ${totalLinked} 个库`);
    } else {
      const mainLinked = mainResult.stats.linked + mainResult.stats.relink + mainResult.stats.replace +
        mainResult.stats.absorb + mainResult.stats.linkNew + mainResult.downloadedLibs.length;
      const mainNested = mainResult.nestedLinkedDeps.length;
      const totalLinked = mainLinked + mainNested;
      if (mainNested > 0) {
        info(`完成: 链接 ${totalLinked} 个库 (顶层 ${mainLinked}, 嵌套 ${mainNested})`);
      } else {
        info(`完成: 链接 ${totalLinked} 个库`);
      }
    }

    if (allSavedBytes > 0) {
      info(`本次节省: ${formatSize(allSavedBytes)}`);
    }

    const spaceService = new SpaceService(registry, storePath);
    const spaceSnapshot = await spaceService.buildSnapshot('summary');
    info(`Store 总计: ${formatSize(spaceSnapshot.totals.physical.bytes)}`);
    const cleanupCandidates = spaceService.getCleanupCandidates(spaceSnapshot);
    const allCleanup = buildUnreferencedSelectionSummary(cleanupCandidates);
    if (allCleanup.platformCount > 0) {
      hint(`无引用: ${allCleanup.platformCount} 个 (约 ${formatSize(allCleanup.registeredBytes)}) - 可用 td clean 清理`);

      // capacity 策略：检查是否超过阈值
      const cleanStrategy = await config.get('cleanStrategy');
      if (cleanStrategy === 'capacity') {
        const threshold = (await config.get('unreferencedThreshold')) ?? 10 * 1024 * 1024 * 1024;
        if (allCleanup.registeredBytes > threshold) {
          blank();
          warn(`无引用库容量 (约 ${formatSize(allCleanup.registeredBytes)}) 已超过阈值 (${formatSize(threshold)})`);

          if (!options.yes && process.stdout.isTTY) {
            const halfCleanup = buildHalfCleanupSelectionSummary(cleanupCandidates);

            const action = await defaultLinkPresentation.selectCapacityCleanup({
              requestId: `link:${normalizedPath}:capacity-cleanup`,
              projectRoot: normalizedPath,
              stage: 'capacity-cleanup-selection',
              choices: [
              { name: '跳过本次', value: 'skip' },
              {
                name: `清理最久未引用的 (释放约 ${formatSize(halfCleanup.registeredBytes)})`,
                value: 'half',
              },
              { name: `全部清理 (释放约 ${formatSize(allCleanup.registeredBytes)})`, value: 'all' },
              ],
            });

            // ESC 取消视为跳过
            if (action !== PROMPT_CANCELLED && action !== 'skip') {
              const cleanup = action === 'half' ? halfCleanup : allCleanup;
              projectRegistryStage = 'capacity-cleanup';
              postCommitOperation = 'build-capacity-cleanup-plan';
              const plan = await spaceService.buildCleanupPlan({
                reason: 'capacity',
                selections: cleanup.selections,
                requireUnreferenced: true,
              });
              for (const planWarning of plan.warnings) warn(`[space] ${planWarning}`);
              blank();
              info(`正在执行清理计划 ${plan.id}...`);
              const cleanupExecutor = spaceService.createCleanupExecutor();
              postCommitOperation = 'persist-capacity-cleanup-plan';
              postCommitStoreState = 'capacity-cleanup-plan-persisting';
              const preparedCleanup = await cleanupExecutor.prepare(plan);
              postCommitOperation = 'execute-capacity-cleanup';
              postCommitStoreState = 'capacity-cleanup-executing';
              const cleanupResult = await cleanupExecutor.executePrepared(preparedCleanup);
              postCommitStoreState = cleanupResult.status === 'completed'
                ? 'capacity-cleanup-completed'
                : 'capacity-cleanup-finished-incomplete';
              if (cleanupResult.status !== 'completed') {
                throw new CommandFailure({
                  exitCode: EXIT_CODES.IOERR,
                  message:
                    `容量清理未完整完成: ${cleanupResult.failed
                      .map((item) => item.message)
                      .join('; ')}`,
                });
              }
              success(
                `清理完成: 删除 ${cleanupResult.succeeded.length} 项，释放 ${formatSize(cleanupResult.released.bytes)}`
              );
            }
          } else {
            // 非交互模式：仅警告
            hint('使用 td clean 手动清理');
          }
        }
      }
    }

    // 检查更新
    const { checkForUpdates } = await import('../utils/update-check.js');
    projectRegistryStage = 'checking-updates';
    postCommitOperation = 'check-for-updates';
    await checkForUpdates();
    reportTrace('completed', 'link-project-completed', finalPath);
  } catch (err) {
    if (cancellationRecoveryHandled) throw toCommandFailure(err);
    if (err instanceof LinkRegistryCommitError) {
      const failure = toCommandFailure(err.originalError);
      projectRegistryState = err.registryMemoryState;
      storeRecoveryState = err.storeRecovery;
      logLinkRegistryResultSafely(
        () => debug(
          `[link] 项目登记提交失败: command=link, project=${finalPath}, transaction=${tx.id}, ` +
            `stage=${err.stage}, failedOperation=${err.operation}, ` +
            `transactionStatus=${err.transactionStatus}, ` +
            `rollbackAttempted=${err.rollback.attempted}, ` +
            `rollbackErrors=${err.rollback.errors.length}, ` +
            `registryMemory=${err.registryMemoryState}, registryFile=${err.registryFileState}, ` +
            `storeRecovery=${err.storeRecovery}, ` +
            `recoveryError=${err.recoveryError instanceof Error ? err.recoveryError.message : 'none'}, ` +
            `finalExitCode=${failure.exitCode}, message=${failure.message}`
        ),
        `link-command-registry-recovery:${tx.id}:${err.transactionStatus}`
      );
      hintStoreRepairCommand(
        err.originalError instanceof Error
          ? err.originalError
          : new Error(String(err.originalError))
      );
      (registryRecoveryPresentation ?? new LinkRegistryRecoveryPresentation(tx.id))
        .presentFailure(err);
      await generalLayoutConversions.cleanup();
      await platformLayoutConversions.cleanup();
      throw failure;
    }
    if (transactionCommitted) {
      if (projectRegistryStage.startsWith('finalizing-')) {
        postCommitStoreState = 'layout-finalize-recovery-required';
      } else if (
        projectRegistryStage === 'capacity-cleanup' &&
        postCommitStoreState === 'capacity-cleanup-executing'
      ) {
        postCommitStoreState = 'capacity-cleanup-interrupted-recovery-required';
      }
      debug(
        `[link] 链接事务提交后的处理失败: command=link, project=${finalPath}, ` +
          `transaction=${tx.id}, stage=${projectRegistryStage}, ` +
          `failedOperation=${postCommitOperation}, projectTransaction=committed, ` +
          `projectRegistryState=${projectRegistryState}, storeState=${postCommitStoreState}, ` +
          `finalExitCode=${err instanceof CommandFailure ? err.exitCode : EXIT_CODES.GENERAL_ERROR}, ` +
          `message=${(err as Error).message}`
      );
      hint('依赖链接和项目登记已经完成，本次不会回滚');
      if (projectRegistryStage.startsWith('finalizing-')) {
        hint('Store 布局清理日志已保留，后续命令会继续完成清理');
      } else if (postCommitStoreState === 'capacity-cleanup-interrupted-recovery-required') {
        hint('容量清理日志已保留，后续写命令会继续完成清理');
      }
      await generalLayoutConversions.cleanup();
      await platformLayoutConversions.cleanup();
      throw toCommandFailure(err);
    }
    // 链接过程出错，回滚事务
    const failure = toCommandFailure(err);
    debug(
      `[link] 事务失败: command=link, project=${finalPath}, transaction=${tx.id}, ` +
        `stage=${projectRegistryStage}, failedOperation=${currentOperation}, ` +
        `projectRegistryState=${projectRegistryState}, storeRecovery=${storeRecoveryState}, ` +
        `finalExitCode=${failure.exitCode}, message=${failure.message}`
    );
    hintStoreRepairCommand(err as Error);
    let projectRollbackComplete = options.dryRun;
    if (!options.dryRun) {
      warn('正在回滚事务...');
      try {
        const rollbackErrors = await tx.rollback();
        if (rollbackErrors.length === 0) {
          projectRollbackComplete = true;
          success('事务已回滚');
          debug(
            `[link] 事务回滚结果: command=link, project=${finalPath}, transaction=${tx.id}, ` +
              `stage=${projectRegistryStage}, rollback=completed, failedOperations=0`
          );
        } else {
          error(`事务回滚未完成: transaction=${tx.id}, failedOperations=${rollbackErrors.length}`);
          for (const rollbackError of rollbackErrors) {
            error(`[transaction] 当前事务恢复失败: transaction=${tx.id}, detail=${rollbackError}`);
          }
          hint('事务日志已保留，请停止修改项目并重新运行 td link 触发恢复');
        }
      } catch (rollbackErr) {
        error(`回滚失败: ${(rollbackErr as Error).message}`);
        error(
          `[link] 事务回滚结果: command=link, project=${finalPath}, transaction=${tx.id}, ` +
            `rollback=failed, failedOperation=rollback, message=${(rollbackErr as Error).message}`
        );
        hint('请手动检查 Store 和项目目录状态');
      }
    }
    if (projectRollbackComplete && !options.dryRun) {
      try {
        const recovered = await StoreImportService.recoverPending(registry, storePath);
        storeRecoveryState = recovered > 0 ? `completed:${recovered}` : 'completed:no-pending';
        debug(
          `[link-layout] Store 事务恢复完成: transaction=${tx.id}, ` +
          `stage=${projectRegistryStage}, recovered=${recovered}, output=restored`
        );
      } catch (rollbackErr) {
        storeRecoveryState = 'failed-recovery-required';
        error(
          `[link-layout] Store 事务恢复失败: transaction=${tx.id}, ` +
          `stage=${projectRegistryStage}, message=${(rollbackErr as Error).message}`
        );
        hint('转换日志已保留，请停止修改 Store 并重新运行 td link 触发恢复');
      }
    }
    await generalLayoutConversions.cleanup();
    await platformLayoutConversions.cleanup();
    debug(
      `[link] 事务失败完成: command=link, project=${finalPath}, transaction=${tx.id}, ` +
        `stage=${projectRegistryStage}, failedOperation=${currentOperation}, ` +
        `rollback=${projectRollbackComplete ? 'completed' : 'incomplete'}, ` +
        `projectRegistryState=${projectRegistryState}, storeRecovery=${storeRecoveryState}, ` +
        `finalExitCode=${failure.exitCode}`
    );
    throw failure;
  }
}

function hintStoreRepairCommand(err: Error): void {
  const message = err.message;
  const isSharedPlatformConflict =
    message.includes('EEXIST') &&
    message.includes('_shared') &&
    KNOWN_PLATFORM_VALUES.some((platform) => message.includes(`${path.sep}_shared${path.sep}${platform}`) || message.includes(`/_shared/${platform}`));

  if (!isSharedPlatformConflict) {
    return;
  }

  hint('检测到 Store 结构冲突，可能是 _shared 中混入了平台目录。');
  hint('请运行 `td check --fix` 清理损坏的 Store 条目后再重试。');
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
  libName: string,
  commit: string,
  branch: string,
  url: string,
  platforms: string[],
  isGeneral: boolean,
  allowLegacyIntegrityUpgrade: boolean,
  stage: LinkStoreStage
): Promise<void> {
  const registry = getRegistry();
  const storePath = await config.getStorePath();
  if (!storePath) throw new Error('Store 路径未配置，请先运行 tanmi-dock init');
  await new LinkStoreCoordinator(registry, storePath).backfill({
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
  registry: ReturnType<typeof getRegistry>,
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
  nestedLibraries: NestedAbsorbInfo[],
  references: ImplicitStoreReferenceAccumulator,
  owner: NonNullable<ImplicitStoreReference['owner']>,
  stage: LinkStoreStage
): Promise<void> {
  if (nestedLibraries.length === 0) return;

  debug(`注册 ${nestedLibraries.length} 个嵌套依赖: ${nestedLibraries.map(n => n.libName).join(', ')}`);
  const registry = getRegistry();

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

/**
 * 分类依赖状态
 * @param dependencies 依赖列表
 * @param projectPath 项目路径
 * @param configPath 配置文件路径
 * @param platforms 请求的平台列表
 */
async function classifyDependencies(
  dependencies: ParsedDependency[],
  projectPath: string,
  configPath: string,
  platforms: string[],
  vars?: Record<string, string>,
  repairStore = true,
  upgradeLegacy = true
): Promise<ClassifiedDependency[]> {
  const result: ClassifiedDependency[] = [];
  const thirdPartyDir = path.dirname(configPath);
  const storePath = await store.getStorePath();
  const primaryPlatform = platforms[0];
  // 预加载配置，避免在循环中重复加载
  const cfg = await config.load();
  const unverifiedStrategy = cfg?.unverifiedLocalStrategy ?? 'download';

  for (const dep of dependencies) {
    const localPath = path.join(thirdPartyDir, dep.libName);
    const storeLibPath = store.getLibraryPath(storePath, dep.libName, dep.commit, primaryPlatform);
    const blockedPlatforms = getBlockedRequestedPlatforms(getRegistry(), dep, platforms, vars);
    const requestedPlatforms = platforms.filter(
      (platform) => !blockedPlatforms.includes(platform)
    );

    assertNoUnknownIntegrityVersionsBeforeRepair(dep, 'classify-dependency');

    // 检查 Store 中是否有任意请求的平台（支持 sparse 承载目录）
    const {
      actualExisting: rawExisting,
      registeredMissing,
      satisfiedRequested,
    } = await resolveRequestedStoreState(
      dep, requestedPlatforms, 'top-level-existing', vars
    );
    const registry = getRegistry();
    const libKey = registry.getLibraryKey(dep.libName, dep.commit);
    const library = registry.getLibrary(libKey);

    // 完整性校验：验证 existing 平台的文件完整性
    const { valid: verifiedExisting, corrupted, repairRequired, legacy } = await verifyExistingPlatforms(
      dep.libName, dep.commit, rawExisting, 'top-level-existing'
    );

    let existing = upgradeLegacy
      ? verifiedExisting
      : [...new Set([...verifiedExisting, ...legacy])];
    const repairRequiredPlatforms = [
      ...new Set([
        ...registeredMissing,
        ...corrupted,
        ...repairRequired,
        ...(upgradeLegacy ? legacy : []),
      ]),
    ];
    if (repairStore && (corrupted.length > 0 || repairRequired.length > 0)) {
      debug(
        `[link-integrity] 平台损坏内容延期替换: lib=${dep.libName}, commit=${dep.commit}, ` +
        `platforms=${[...new Set([...corrupted, ...repairRequired])].join(',')}, ` +
        'action=download-then-replace'
      );
    }
    let generalNeedsRefresh = false;
    let generalLegacy = false;
    if (
      library?.isGeneral === true &&
      rawExisting.length === 0
    ) {
      const generalState = await verifyGeneralStoreState(dep, 'top-level-existing');
      generalLegacy = generalState.legacy;
      generalNeedsRefresh = repairStore
        ? await prepareGeneralStoreRepair(
            dep,
            repairRequiredPlatforms,
            upgradeLegacy,
            'top-level-existing',
            generalState
          )
        : false;
    }
    const sharedRepairCandidates = [...new Set([...rawExisting, ...registeredMissing])];
    if (repairStore && sharedRepairCandidates.length > 0) {
      const sharedRepairPlatforms = await prepareSharedStoreRepair(
        dep,
        sharedRepairCandidates,
        repairRequiredPlatforms,
        upgradeLegacy,
        'top-level-existing'
      );
      if (sharedRepairPlatforms.length > 0) {
        existing = existing.filter((platform) => !sharedRepairPlatforms.includes(platform));
      }
    }
    // 也检查是否为 General 库（有 _shared 且有内容）
    const isGeneral = generalNeedsRefresh
      ? false
      : await resolveLibraryGeneralState(
        dep, requestedPlatforms, 'top-level-existing', vars
      );
    const inStore = existing.length > 0 || isGeneral;

    if (repairStore && satisfiedRequested.length > 0) {
      clearSatisfiedAutoUnavailablePlatforms(getRegistry(), dep, satisfiedRequested);
    }

    // 用于非 inStore 情况的本地路径状态检查
    const expectedTarget = isGeneral
      ? path.join(storePath, dep.libName, dep.commit, '_shared')
      : storeLibPath;
    const pathStatus = await linker.getPathStatus(localPath, expectedTarget);

    let status: DependencyStatus;

    if (inStore) {
      const storeCommitPath = path.join(storePath, dep.libName, dep.commit);
      const linkStatus = await classifyLinkStatus(localPath, storeCommitPath, isGeneral, existing);
      switch (linkStatus) {
        case 'linked': status = DependencyStatus.LINKED; break;
        case 'relink': status = DependencyStatus.RELINK; break;
        case 'replace': status = DependencyStatus.REPLACE; break;
        case 'link_new': status = DependencyStatus.LINK_NEW; break;
      }
    } else {
      switch (pathStatus) {
        case 'directory': {
          // 检查本地目录是否是"之前链接的残留"（平台子目录是符号链接指向旧 commit）
          // 如果是，应该走 MISSING 而不是 ABSORB，因为本地没有新 commit 的实际内容
          const { KNOWN_PLATFORM_VALUES } = await import('../core/platform.js');
          const localEntries = await fs.readdir(localPath, { withFileTypes: true });
          const platformSymlinks = localEntries.filter(
            (entry) => entry.isSymbolicLink() && KNOWN_PLATFORM_VALUES.includes(entry.name)
          );

          if (requiresDownloadedStoreRepair(
            dep,
            localPath,
            repairRequiredPlatforms,
            'classify-dependency'
          )) {
            status = DependencyStatus.MISSING;
          } else if (platformSymlinks.length > 0) {
            // 本地平台目录是符号链接，说明是之前链接过的，新 commit 需要下载
            status = DependencyStatus.MISSING;
          } else {
            // 验证本地库的 commit 是否与预期一致
            const verifyResult = await verifyLocalCommit(localPath, dep.commit);

            switch (verifyResult.reason) {
              case 'match':
                // commit 匹配，正常吸收
                status = DependencyStatus.ABSORB;
                break;
              case 'mismatch':
                // commit 不匹配，输出警告并走下载流程
                warn(
                  `${dep.libName}: 本地 commit (${verifyResult.actualCommit?.slice(0, 7)}) 与预期 (${dep.commit.slice(0, 7)}) 不匹配，将重新下载`
                );
                status = DependencyStatus.MISSING;
                break;
              case 'no_git':
                // 无 .git 目录，根据配置决定策略
                if (unverifiedStrategy === 'absorb') {
                  // 配置为 absorb，继续吸收
                  info(`${dep.libName}: 本地无 .git 目录，按配置直接吸收`);
                  status = DependencyStatus.ABSORB;
                } else {
                  // 配置为 download（默认），走下载流程
                  warn(`${dep.libName}: 本地无 .git 目录，无法验证 commit，将重新下载`);
                  status = DependencyStatus.MISSING;
                }
                break;
            }
          }
          break;
        }
        default:
          status = DependencyStatus.MISSING;
      }
    }

    result.push({
      dependency: dep,
      status,
      localPath,
      storePath: storeLibPath,
      repairRequiredPlatforms,
      legacyIntegrityPlatforms: [
        ...new Set([...legacy, ...(generalLegacy ? [GENERAL_PLATFORM] : [])]),
      ],
    });
  }

  return result;
}

/**
 * 补充缺失平台
 * 检查 Store 是否缺少用户需要的平台，如果缺少则尝试下载
 */
interface SupplementOptions {
  /** 区分顶层与嵌套补平台，使检查、下载、导入和异常日志使用同一阶段。 */
  stage: 'supplement' | 'nested-supplement';
  forceDownload?: boolean;
  /** 当前命令是否允许发起下载；关闭时仅使用现有 Store 内容。 */
  allowDownload: boolean;
  /** codepac 变量定义（用于解析 sparse 中的变量引用） */
  vars?: Record<string, string>;
  /** 是否使用 Git 非完整拉取以降低下载空间消耗 */
  useGitLightweightDownload?: boolean;
  /** 因缺少可信完整性记录而触发的自动修复平台 */
  repairRequiredPlatforms?: string[];
  allowLegacyIntegrityUpgrade: boolean;
  generalLayoutConversions: GeneralLayoutConversionQueue;
  platformLayoutConversions: PlatformLayoutConversionQueue;
}

interface SupplementResult {
  downloaded: string[];
  unavailable: string[];
  nestedLibraries: NestedAbsorbInfo[];
  pendingPlatformConversion?: boolean;
}

async function supplementMissingPlatforms(
  dependency: ParsedDependency,
  platforms: string[],
  registry: ReturnType<typeof getRegistry>,
  tx: Transaction,
  options: SupplementOptions
): Promise<SupplementResult> {
  const result: SupplementResult = { downloaded: [], unavailable: [], nestedLibraries: [] };
  const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, options.vars);
  const requestedPlatforms = platforms.filter(
    (platform) => !blockedPlatforms.includes(platform)
  );
  const repairRequiredPlatforms = new Set(options.repairRequiredPlatforms ?? []);

  // 1. 检查平台完整性
  const requestedState = await resolveRequestedStoreState(
    dependency,
    requestedPlatforms,
    options.stage,
    options.vars
  );
  const usableExisting = requestedState.actualExisting.filter(
    (platform) => !repairRequiredPlatforms.has(platform)
  );
  const { missingRequested: missing, satisfiedRequested } = resolveRequestedPlatformsByActual(
    requestedPlatforms,
    dependency.sparse,
    usableExisting,
    options.vars
  );

  if (missing.length === 0) {
    clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
    return result;
  }

  if (!options.allowDownload) {
    warn(`${dependency.libName} 缺少平台 [${missing.join(', ')}]，下载已关闭，本次保留现有缓存`);
    debug(
      `[link-download] 补平台已跳过: lib=${dependency.libName}, commit=${dependency.commit}, ` +
      `requested=${requestedPlatforms.join(',')}, missing=${missing.join(',')}, ` +
      'reason=download-disabled, output=existing-store-kept'
    );
    return result;
  }

  // 2. 获取已知不可用平台
  const unavailablePlatforms = blockedPlatforms;

  // 3. 计算需要下载的平台（排除已知不可用的，除非强制下载）
  const toDownload = options.forceDownload
    ? missing
    : missing.filter((p) => !unavailablePlatforms.includes(p));
  const repairDownloadTargets = toDownload.filter((platform) => repairRequiredPlatforms.has(platform));

  if (toDownload.length === 0) {
    // 所有缺失平台都是已知不可用的
    if (missing.length > 0) {
      hint(`${dependency.libName} 平台 [${missing.join(', ')}] 已按规则跳过`);
    }
    result.unavailable = missing.filter((p) => unavailablePlatforms.includes(p));
    return result;
  }

  // 4. 尝试下载
  if (repairDownloadTargets.length > 0) {
    debug(`${dependency.libName} ${repairDownloadTargets.join(', ')} 本地缓存不完整，开始重新下载`);
  } else {
    info(`${dependency.libName} 缺少平台 [${toDownload.join(', ')}]，尝试下载...`);
  }

  let downloadCompleted = false;
  try {
    const downloadResult = await downloadThroughCoordinator({
      url: dependency.url,
      commit: dependency.commit,
      branch: dependency.branch,
      libName: dependency.libName,
      platforms: toDownload,
      sparse: dependency.sparse,
      vars: options.vars,
      useGitLightweightDownload: options.useGitLightweightDownload,
    }, options.stage, repairDownloadTargets.length > 0 ? 'platform-repair' : 'normal');
    downloadCompleted = true;

    // 提示清理的平台（如果有）
    if (downloadResult.cleanedPlatforms.length > 0) {
      hint(`  已过滤: ${downloadResult.cleanedPlatforms.join(', ')}`);
    }

    try {
      // 5. 解释下载结果
      const assessment = assessDownloadResult(
        toDownload,
        dependency.sparse,
        downloadResult,
        options.vars
      );
      logDownloadAssessment(
        dependency,
        toDownload,
        downloadResult,
        assessment,
        options.stage
      );
      if (assessment.isPureGeneral) {
        const compatibility = await resolveGeneralDownloadCompatibility(
          dependency,
          requestedPlatforms,
          downloadResult,
          options.stage,
          options.vars
        );
        if (compatibility.mode !== 'convert-platform-layout') {
          throw new Error(
            `补平台下载返回 General，但当前 Store 没有可转换的旧平台布局: ` +
            `${dependency.libName}@${dependency.commit}`
          );
        }
        await options.generalLayoutConversions.register(
          dependency,
          downloadResult,
          options.stage,
          options.vars
        );
        clearSatisfiedAutoUnavailablePlatforms(registry, dependency, requestedPlatforms);
        warn(
          `${dependency.libName} 已确认属于 General，` +
          `将在依赖处理完成后统一修复旧平台链接`
        );
        return result;
      }
      const downloaded = assessment.downloadedRequested;
      result.downloaded = downloaded;

      clearSatisfiedAutoUnavailablePlatforms(registry, dependency, assessment.satisfiedRequested);
      const repaired = downloaded.filter((platform) => repairRequiredPlatforms.has(platform));
      if (repaired.length > 0) {
        warn(`${dependency.libName} ${repaired.join(', ')} 本地缓存不完整，已重新下载`);
      }

      // 6. 记录新发现的不可用平台
      const notFound = assessment.unavailableRequested;
      if (notFound.length > 0) {
        result.unavailable = notFound;
        const newUnavailable = [...new Set([...unavailablePlatforms, ...notFound])];
        upsertLibraryAvailability(dependency, newUnavailable);
        warn(`${dependency.libName} 平台 [${notFound.join(', ')}] 远程不存在，已记录`);
      }

      // 7. 吸收下载的内容到 Store（不做链接，由调用者负责）
      if (downloaded.length > 0) {
        const storePath = await store.getStorePath();

        if (await queuePlatformLayoutConversionIfNeeded(
          options.platformLayoutConversions,
          registry,
          dependency,
          downloadResult,
          downloaded,
          options.stage,
          options.vars,
          options.useGitLightweightDownload ?? true
        )) {
          result.pendingPlatformConversion = true;
          return result;
        }

        const supplementAbsorbResult = await new LinkStoreCoordinator(
          registry,
          storePath
        ).apply({
          mode: 'platforms',
          requestId: downloadResult.requestId,
          stage: options.stage,
          libDir: downloadResult.libDir,
          platforms: downloaded,
          libName: dependency.libName,
          commit: dependency.commit,
          branch: dependency.branch,
          url: dependency.url,
          sourceKind: 'download',
          allowLegacyIntegrityUpgrade: options.allowLegacyIntegrityUpgrade,
          replaceIntegrityTargets: [...repairRequiredPlatforms].filter(
            (target) => target !== GENERAL_PLATFORM
          ),
        });

        // 收集嵌套依赖（由调用者负责注册）
        result.nestedLibraries.push(...supplementAbsorbResult.nestedLibraries);
        assertStoreRegistryState(
          registry,
          dependency.libName,
          dependency.commit,
          downloaded,
          false,
          options.stage
        );

        if (repaired.length === 0) {
          success(`${dependency.libName} 已补充平台 [${downloaded.join(', ')}]`);
        }
      }
    } finally {
      if (
        !options.generalLayoutConversions.retainsTempDir(downloadResult.tempDir) &&
        !options.platformLayoutConversions.retainsTempDir(downloadResult.tempDir)
      ) {
        await cleanupDownloadTempDir(downloadResult.tempDir, {
          libName: dependency.libName,
          commit: dependency.commit,
          stage: 'supplement-import',
        });
      }
    }
  } catch (err) {
    if (downloadCompleted) {
      throw err;
    }
    const repairTargets = toDownload.filter((platform) => repairRequiredPlatforms.has(platform));
    if (repairTargets.length > 0) {
      error(`${dependency.libName} ${repairTargets.join(', ')} 本地缓存不完整，自动重新下载失败`);
      hint(`可运行 td reset ${dependency.libName} 后重试`);
      debug(`${dependency.libName} 下载失败: ${(err as Error).message}`);
      throw err;
    } else {
      warn(`${dependency.libName} 下载失败: ${(err as Error).message}`);
    }
  }

  return result;
}

/**
 * 显示 dry-run 信息
 */
function showDryRunInfo(classified: ClassifiedDependency[], stats: Record<string, number>): void {
  info('[dry-run] 以下操作将被执行:');
  blank();

  for (const item of classified) {
    const { dependency, status } = item;
    const shortCommit = dependency.commit.slice(0, 7);

    if ((item.legacyIntegrityPlatforms?.length ?? 0) > 0) {
      info(
        `  [计划] ${dependency.libName} (${shortCommit}) - 更新完整性记录 ` +
        `[${item.legacyIntegrityPlatforms!.join(', ')}]`
      );
    }

    switch (status) {
      case DependencyStatus.LINKED:
        info(`  [跳过] ${dependency.libName} (${shortCommit}) - 已链接`);
        break;
      case DependencyStatus.RELINK:
        info(`  [重建] ${dependency.libName} (${shortCommit}) - 链接错误`);
        break;
      case DependencyStatus.REPLACE:
        info(`  [替换] ${dependency.libName} (${shortCommit}) - Store 已有`);
        break;
      case DependencyStatus.ABSORB:
        info(`  [吸收] ${dependency.libName} (${shortCommit}) - 移入 Store`);
        break;
      case DependencyStatus.MISSING:
        warn(`  [缺失] ${dependency.libName} (${shortCommit}) - 需要下载`);
        break;
      case DependencyStatus.LINK_NEW:
        info(`  [链接] ${dependency.libName} (${shortCommit}) - 新建链接`);
        break;
    }
  }

  blank();
  separator();
  info(
    `统计: 跳过 ${stats.linked}, 重建 ${stats.relink}, 替换 ${stats.replace}, 吸收 ${stats.absorb}, 缺失 ${stats.missing}, 新建 ${stats.linkNew}`
  );
  hint('移除 --dry-run 选项以执行实际操作');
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

// ============ 嵌套依赖处理 ============

/**
 * processAction 的选项
 */
/**
 * 嵌套依赖记录
 */
type NestedLinkedDep = DependencyRef;

interface ProcessActionOptions {
  tx: Transaction;
  projectCoordinator: LinkProjectCoordinator;
  registry: ReturnType<typeof getRegistry>;
  projectRoot: string;  // 项目根目录，用于计算 linkedPath
  storePath: string;
  dryRun: boolean;
  download: boolean;
  yes: boolean;
  gitLightweightDownload: boolean;
  skipActions: Set<string>;
  scope?: string;
  generalDependencyKeys: Set<string>;
  implicitStoreReferences: ImplicitStoreReferenceAccumulator;
  downloadedLibs: string[];
  nestedLinkedDeps: NestedLinkedDep[];
  generalLayoutConversions: GeneralLayoutConversionQueue;
  platformLayoutConversions: PlatformLayoutConversionQueue;
  dependencyRequests: DependencyRequestTracker;
  planningService: LinkPlanningService;
}

/**
 * 处理单个 action（嵌套依赖）
 * @param action action 配置
 * @param context 嵌套上下文
 * @param thirdPartyDir 3rdparty 目录路径
 * @param options 处理选项
 */
async function processAction(
  candidate: DependencyScopeAction,
  context: NestedContext,
  ancestry: ReadonlySet<string>,
  options: ProcessActionOptions
): Promise<void> {
  const indent = '  '.repeat(context.depth);
  const action = candidate.action;
  const result = await options.planningService.expandAction({
    projectRoot: options.projectRoot,
    candidate,
    inheritedCodepacPlatforms: context.codepacPlatforms ?? context.platforms,
    inheritedLinkPlatforms: context.platforms,
    inheritedVars: context.vars,
    ancestry,
    skipActionNames: options.skipActions,
  });

  if (result.status === 'skipped') {
    info(`${indent}跳过嵌套 action: name=${action.name}, 原因=skip-action`);
    return;
  }

  if (result.status === 'diagnostic' || !result.plan) {
    const messages = result.diagnostics.map((diagnostic) => diagnostic.message);
    const missingConfig = result.diagnostics.some(
      (diagnostic) => diagnostic.code === 'action-config-missing'
    );
    debug(
      `[link] 嵌套依赖图解析失败: project=${options.projectRoot}, ` +
        `scope=${options.scope ?? 'main'}, depth=${context.depth}, ` +
        `parentConfig=${candidate.parentConfigPath}, ` +
        `action=${action.name ?? 'unnamed'}, diagnostics=${result.diagnostics.length}, ` +
        `action=${missingConfig ? 'keep-existing-links-and-continue' : 'stop-and-rollback'}, ` +
        `messages=${messages.join(' | ')}`
    );
    if (missingConfig && result.plan) {
      warn(
        `${indent}跳过嵌套 action: name=${action.name ?? '(未命名)'}, ` +
          `原因=配置不存在, config=${result.plan.nestedConfigPath}`
      );
      hint(`${indent}请确保 ${result.plan.configDir} 库已被下载`);
      return;
    }
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: messages.join('; ') || `嵌套 action 解析失败: ${action.name ?? '(未命名)'}`,
    });
  }

  const plan = result.plan;

  const libsDisplay = plan.libraries.length > 0 ? plan.libraries.join(', ') : '全部依赖';
  info(`${indent}处理嵌套 action: name=${plan.actionName ?? '(未命名)'}, config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}, libs=[${libsDisplay}]`);
  debug(
    `${indent}CodePac action 执行计划: command=${plan.command}, parentConfig=${candidate.parentConfigPath}, parentTarget=${candidate.parentTargetDir}, parsedConfigDir=${plan.configDir}, parsedTargetDir=${plan.targetDir}, resolvedConfig=${plan.nestedConfigPath}, resolvedTarget=${plan.nestedTargetDir}, inheritedPlatforms=${formatActionPlatforms(plan.inheritedPlatforms)}, effectivePlatforms=${formatActionPlatforms(plan.effectiveCodepacPlatforms)}, explicitPlatform=${plan.parsed.hasExplicitPlatform}, fullgit=${plan.parsed.hasExplicitFullGit}, unshallow=${plan.parsed.hasExplicitUnshallow}, disable_sparse=${plan.parsed.hasExplicitDisableSparse}`
  );

  const dependencies = result.nodes.map((node) => node.dependency);
  const nestedActions = result.actions;

  const requestConflicts = options.dependencyRequests.registerAll(result.nodes);
  if (requestConflicts.length > 0) {
    debug(
      `[link] 嵌套 Store 内容请求冲突: project=${options.projectRoot}, ` +
        `scope=${options.scope ?? 'main'}, depth=${context.depth}, ` +
        `config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}, ` +
        `conflicts=${requestConflicts.length}, action=stop-and-rollback, ` +
        `messages=${requestConflicts.map((item) => item.message).join(' | ')}`
    );
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: requestConflicts.map((item) => item.message).join('; '),
    });
  }

  if (dependencies.length === 0) {
    warn(`${indent}  跳过嵌套 action: name=${plan.actionName ?? '(未命名)'}, 原因=未找到依赖, libs=[${libsDisplay}], config=${plan.nestedConfigPath}`);
    return;
  }

  info(`${indent}  嵌套 action 命中 ${dependencies.length} 个依赖，继承平台: ${formatActionPlatforms(plan.inheritedPlatforms)}, 生效平台: ${formatActionPlatforms(plan.effectiveCodepacPlatforms)}`);

  // 5. 合并变量
  const mergedVars = result.vars;
  const effectiveLinkPlatforms = result.effectiveLinkPlatforms;
  debug(
    `${indent}CodePac action 平台转换: name=${plan.actionName ?? '(未命名)'}, ` +
    `codepacPlatforms=${formatActionPlatforms(plan.effectiveCodepacPlatforms)}, ` +
    `linkPlatforms=${formatActionPlatforms(effectiveLinkPlatforms)}`
  );

  // 6. 写入前分别保护配置目录和目标目录。
  const configPreparation = await prepareWritableDirectory(path.dirname(plan.nestedConfigPath), {
    projectRoot: options.projectRoot,
    storePath: options.storePath,
    reason: `action-config:${plan.actionName ?? 'unnamed'}:depth-${context.depth}`,
    transaction: options.tx,
    dryRun: options.dryRun,
  });
  const targetPreparation = await prepareWritableDirectory(plan.nestedTargetDir, {
    projectRoot: options.projectRoot,
    storePath: options.storePath,
    reason: `action-target:${plan.actionName ?? 'unnamed'}:depth-${context.depth}`,
    transaction: options.tx,
    dryRun: options.dryRun,
  });
  await linkNestedDependencies(dependencies, {
    targetDir: plan.nestedTargetDir,
    nestedConfigPath: plan.nestedConfigPath,
    context: {
      ...context,
      platforms: effectiveLinkPlatforms,
      codepacPlatforms: plan.effectiveCodepacPlatforms,
      vars: mergedVars,
    },
    options,
    indent,
  });

  // 同步嵌套配置文件的 cache（兼容 checkValid.js 检测）
  const cacheSync = await syncCodepacCache(plan.nestedConfigPath, {
    projectRoot: options.projectRoot,
    storePath: options.storePath,
    transaction: options.tx,
    reason: `action-cache:${plan.actionName ?? 'unnamed'}:depth-${context.depth}`,
    dryRun: options.dryRun,
  });

  // 7. 递归处理嵌套 actions（如果没有 disable_action）
  if (!plan.parsed.disableAction && nestedActions.length > 0) {
    const nestedContext: NestedContext = {
      depth: context.depth + 1,
      platforms: effectiveLinkPlatforms,
      codepacPlatforms: plan.effectiveCodepacPlatforms,
      vars: mergedVars,
    };

    for (const nestedAction of nestedActions) {
      await processAction(nestedAction, nestedContext, result.ancestry, options);
    }
  } else if (plan.parsed.disableAction && nestedActions.length > 0) {
    info(`${indent}  跳过后续嵌套 action: name=${plan.actionName ?? '(未命名)'}, 原因=disable_action`);
  }

  const materializedPaths = [
    ...new Set([
      ...configPreparation.materializedPaths,
      ...targetPreparation.materializedPaths,
      ...cacheSync.directoryPreparation.materializedPaths,
    ]),
  ];
  debug(
    `${indent}CodePac action 完成: name=${plan.actionName ?? '(未命名)'}, dependencies=${dependencies.length}, nestedActions=${nestedActions.length}, materialized=${materializedPaths.join(',') || 'none'}, output=${plan.nestedTargetDir}`
  );
}

function formatActionPlatforms(platforms: string[] | undefined): string {
  return platforms && platforms.length > 0 ? platforms.join(',') : 'all';
}

/**
 * resolveLocalAndAbsorb 返回结果
 */
interface ResolveLocalResult {
  action: 'absorbed' | 'deleted' | 'skipped';
  isGeneral?: boolean;
  absorbResult?: AbsorbLocalResult;
}

/**
 * 统一的本地目录验证+吸收流程
 *
 * 对本地目录执行 verifyLocalCommit → 根据结果决定 absorb / delete / skip。
 * 消除了 linkNestedDependencies 中重复的 verifyLocalCommit + 平台检测 + absorb 逻辑。
 *
 * @param localPath 本地库目录路径
 * @param libName 库名
 * @param commit 预期 commit hash
 * @param options 策略选项
 */
async function resolveLocalAndAbsorb(
  localPath: string,
  libName: string,
  commit: string,
  options: {
    unverifiedStrategy: 'absorb' | 'download';
    dryRun: boolean;
    indent: string;
    storeCoordinator: LinkStoreCoordinator;
    branch: string;
    url: string;
    allowLegacyIntegrityUpgrade: boolean;
    onMismatch?: (actualCommit?: string) => void | Promise<void>;
    deleteLocalPath?: () => void | Promise<void>;
  }
): Promise<ResolveLocalResult> {
  const { unverifiedStrategy, dryRun, indent } = options;

  const verifyResult = await verifyLocalCommit(localPath, commit);

  switch (verifyResult.reason) {
    case 'match': {
      info(`${indent}  ${libName} - 本地 commit 匹配，吸收到 Store`);
      if (!dryRun) {
        const absorbResult = await options.storeCoordinator.apply({
          mode: 'auto',
          stage: 'nested-local',
          libDir: localPath,
          libName,
          commit,
          branch: options.branch,
          url: options.url,
          sourceKind: 'local',
          allowLegacyIntegrityUpgrade: options.allowLegacyIntegrityUpgrade,
        });
        assertStoreRegistryState(
          getRegistry(),
          libName,
          commit,
          absorbResult.platforms,
          absorbResult.isGeneral,
          'nested-local'
        );
        return { action: 'absorbed', isGeneral: absorbResult.isGeneral, absorbResult };
      }
      return { action: 'absorbed' };
    }
    case 'mismatch': {
      warn(
        `${indent}  ${libName}: 本地 commit (${verifyResult.actualCommit?.slice(0, 7)}) 与预期 (${commit.slice(0, 7)}) 不匹配，将重新下载`
      );
      if (!dryRun) {
        await options.onMismatch?.(verifyResult.actualCommit);
        await options.deleteLocalPath?.();
      }
      return { action: 'deleted' };
    }
    case 'no_git': {
      if (unverifiedStrategy === 'absorb') {
        info(`${indent}  ${libName}: 本地无 .git 目录，按配置直接吸收`);
        if (!dryRun) {
          const absorbResult = await options.storeCoordinator.apply({
            mode: 'auto',
            stage: 'nested-local',
            libDir: localPath,
            libName,
            commit,
            branch: options.branch,
            url: options.url,
            sourceKind: 'local',
            allowLegacyIntegrityUpgrade: options.allowLegacyIntegrityUpgrade,
          });
          assertStoreRegistryState(
            getRegistry(),
            libName,
            commit,
            absorbResult.platforms,
            absorbResult.isGeneral,
            'nested-local'
          );
          return { action: 'absorbed', isGeneral: absorbResult.isGeneral, absorbResult };
        }
        return { action: 'absorbed' };
      } else {
        warn(`${indent}  ${libName}: 本地无 .git 目录，无法验证 commit，将重新下载`);
        if (!dryRun) {
          await options.deleteLocalPath?.();
        }
        return { action: 'deleted' };
      }
    }
  }

}

/**
 * 链接嵌套依赖
 */
async function linkNestedDependencies(
  dependencies: ParsedDependency[],
  params: {
    targetDir: string;
    nestedConfigPath: string;
    context: NestedContext;
    options: ProcessActionOptions;
    indent: string;
  }
): Promise<void> {
  const { targetDir: nestedTargetDir, context, options, indent } = params;
  const {
    tx,
    registry,
    projectRoot,
    dryRun,
    download,
    generalDependencyKeys,
    implicitStoreReferences,
    downloadedLibs,
    nestedLinkedDeps,
  } = options;
  const { platforms, vars } = context;
  const allowLegacyIntegrityUpgrade = download && !dryRun;

  if (!dryRun) {
    await assertPathOutsideStore(nestedTargetDir, options.storePath, 'link-nested-dependencies');
  }

  for (const dep of dependencies) {
    const localPath = path.join(nestedTargetDir, dep.libName);
    const storePath = await store.getStorePath();
    const storeCommitPath = path.join(storePath, dep.libName, dep.commit);
    const implicitOwner = implicitReferenceOwner(
      dep,
      projectRoot,
      localPath,
      options.scope
    );
    assertNoUnknownIntegrityVersionsBeforeRepair(dep, 'nested-dependency');

    // 检查本地状态
    let localExists = false;
    let localIsSymlink = false;
    let replaceAbsorbedGeneralDirectory = false;
    try {
      const stat = await fs.lstat(localPath);
      localExists = true;
      localIsSymlink = stat.isSymbolicLink();
    } catch (err) {
      if (!isPathMissingError(err)) {
        error(
          `[link-action] 本地依赖状态读取失败: lib=${dep.libName}, commit=${dep.commit}, ` +
          `path=${localPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
        );
        throw err;
      }
    }

    // 检查 Store 状态和历史记录
    const unavailablePlatforms = getBlockedRequestedPlatforms(registry, dep, platforms, vars);

    // 过滤掉已知不可用的平台
    const availablePlatforms = platforms.filter(p => !unavailablePlatforms.includes(p));
    const knownUnavailable = platforms.filter(p => unavailablePlatforms.includes(p));

    let storeHas = false;
    let existingPlatforms: string[] = [];
    let repairRequiredPlatforms: string[] = [];
    const initialStoreState = await resolveRequestedStoreState(
      dep,
      availablePlatforms,
      'nested-existing',
      vars
    );
    existingPlatforms.push(...initialStoreState.actualExisting);
    repairRequiredPlatforms.push(...initialStoreState.registeredMissing);
    if (initialStoreState.satisfiedRequested.length > 0) {
      clearSatisfiedAutoUnavailablePlatforms(registry, dep, initialStoreState.satisfiedRequested);
    }
    storeHas = existingPlatforms.length > 0;

    // 完整性校验：验证 existing 平台的文件完整性（与 classifyDependencies 同逻辑）
    if (existingPlatforms.length > 0) {
      const { valid: verifiedPlatforms, corrupted, repairRequired, legacy } = await verifyExistingPlatforms(
        dep.libName, dep.commit, existingPlatforms, 'nested-existing'
      );
      const canUpgradeLegacy = download && !dryRun;
      existingPlatforms = canUpgradeLegacy
        ? verifiedPlatforms
        : [...new Set([...verifiedPlatforms, ...legacy])];
      repairRequiredPlatforms = [
        ...new Set([
          ...repairRequiredPlatforms,
          ...corrupted,
          ...repairRequired,
          ...(canUpgradeLegacy ? legacy : []),
        ]),
      ];
      if (corrupted.length > 0 || repairRequired.length > 0) {
        debug(
          `[link-integrity] 嵌套平台损坏内容延期替换: lib=${dep.libName}, commit=${dep.commit}, ` +
          `platforms=${[...new Set([...corrupted, ...repairRequired])].join(',')}, ` +
          'action=download-then-replace'
        );
      }
      storeHas = existingPlatforms.length > 0;
    }

    const nestedLibKey = registry.getLibraryKey(dep.libName, dep.commit);
    const nestedLibrary = registry.getLibrary(nestedLibKey);
    let nestedGeneralNeedsRefresh = false;
    if (
      nestedLibrary?.isGeneral === true &&
      initialStoreState.actualExisting.length === 0
    ) {
      const generalNeedsRepair = await prepareGeneralStoreRepair(
        dep,
        repairRequiredPlatforms,
        download && !dryRun,
        'nested-existing'
      );
      nestedGeneralNeedsRefresh = generalNeedsRepair;
      if (generalNeedsRepair) {
        storeHas = existingPlatforms.length > 0;
      }
    }
    const sharedRepairCandidates = [...new Set([
      ...initialStoreState.actualExisting,
      ...initialStoreState.registeredMissing,
    ])];
    if (sharedRepairCandidates.length > 0) {
      const sharedRepairPlatforms = await prepareSharedStoreRepair(
        dep,
        sharedRepairCandidates,
        repairRequiredPlatforms,
        download && !dryRun,
        'nested-existing'
      );
      if (sharedRepairPlatforms.length > 0) {
        existingPlatforms = existingPlatforms.filter((platform) => !sharedRepairPlatforms.includes(platform));
      }
      storeHas = existingPlatforms.length > 0;
    }

    let isGeneral = nestedGeneralNeedsRefresh
      ? false
      : await resolveLibraryGeneralState(dep, availablePlatforms, 'nested-existing', vars);
    const initiallyLinkablePlatforms = isGeneral ? [GENERAL_PLATFORM] : existingPlatforms;
    if (!dryRun && initiallyLinkablePlatforms.length > 0) {
      await backfillExistingStoreRegistryState(
        dep.libName,
        dep.commit,
        dep.branch,
        dep.url,
        initiallyLinkablePlatforms,
        isGeneral,
        allowLegacyIntegrityUpgrade,
        'nested-existing'
      );
    }

    // 如果所有平台都已知不可用，跳过
    if (availablePlatforms.length === 0 && knownUnavailable.length > 0 && !isGeneral) {
      warn(`${indent}  ${dep.libName} - 平台 [${knownUnavailable.join(', ')}] 已按规则跳过`);
      continue;
    }

    // Store 没有，但本地是目录时，验证 commit 并尝试 absorb
    const localAbsorbCandidate = !storeHas && !isGeneral && localExists && !localIsSymlink;
    const skipLocalAbsorb = localAbsorbCandidate && requiresDownloadedStoreRepair(
      dep,
      localPath,
      repairRequiredPlatforms,
      'nested-dependency'
    );
    if (localAbsorbCandidate && !skipLocalAbsorb) {
      const cfg = await config.load();
      const strategy = (cfg?.unverifiedLocalStrategy ?? 'download') as 'absorb' | 'download';

      const resolveResult = await resolveLocalAndAbsorb(localPath, dep.libName, dep.commit, {
        unverifiedStrategy: strategy,
        dryRun,
        indent,
        storeCoordinator: new LinkStoreCoordinator(registry, storePath),
        branch: dep.branch,
        url: dep.url,
        allowLegacyIntegrityUpgrade,
        deleteLocalPath: async () => {
          await options.projectCoordinator.removeProjectPath({
            requestId: `nested-local-delete:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-local',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            targetPath: localPath,
            reason: storeCommitPath,
          });
        },
      });

      if (resolveResult.action === 'absorbed' && !dryRun) {
        if (resolveResult.isGeneral) {
          isGeneral = true;
          replaceAbsorbedGeneralDirectory = true;
        } else if (resolveResult.absorbResult) {
          const absorbedPlatforms = resolveResult.absorbResult.platforms;
          const absorbedPlatformSet = new Set(absorbedPlatforms);
          const linkableAbsorbedPlatforms = [...new Set(
            availablePlatforms.flatMap((platform) =>
              getRequestedPlatformTargets(platform, dep.sparse, vars)
                .filter((target) => absorbedPlatformSet.has(target))
            )
          )];
          existingPlatforms = [...new Set([
            ...existingPlatforms,
            ...linkableAbsorbedPlatforms,
          ])];
          debug(
            `${indent}  ${dep.libName} - 本地吸收后平台回填: requested=${availablePlatforms.join(', ') || '无'}, absorbed=${absorbedPlatforms.join(', ') || '无'}, linkable=${existingPlatforms.join(', ') || '无'}`
          );
        }
        if (resolveResult.absorbResult?.nestedLibraries.length) {
          await registerNestedLibraryReferences(
            resolveResult.absorbResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner,
            'nested-local'
          );
        }
        storeHas = isGeneral || existingPlatforms.length > 0;

        // 吸收为 General 后，检查是否实际需要平台内容
        // 本地可能只有部分文件（如只有 _shared 内容），被误分类为 General
        if (resolveResult.isGeneral && download) {
          const hasPlatformSparse = dep.sparse && !isSparseOnlyCommon(dep.sparse);
          if (hasPlatformSparse && availablePlatforms.length > 0) {
            let platformDownload: Awaited<ReturnType<typeof downloadThroughCoordinator>> | undefined;
            try {
              platformDownload = await downloadThroughCoordinator({
                url: dep.url,
                commit: dep.commit,
                branch: dep.branch,
                libName: dep.libName,
                platforms: availablePlatforms,
                sparse: dep.sparse,
                vars,
                useGitLightweightDownload: options.gitLightweightDownload,
              }, 'nested-general-supplement', repairRequiredPlatforms.some((platform) => availablePlatforms.includes(platform)) ? 'platform-repair' : 'normal');

              const assessment = assessDownloadResult(
                availablePlatforms,
                dep.sparse,
                platformDownload,
                vars
              );
              clearSatisfiedAutoUnavailablePlatforms(registry, dep, assessment.satisfiedRequested);

              if (assessment.downloadedRequested.length > 0) {
                if (await queuePlatformLayoutConversionIfNeeded(
                  options.platformLayoutConversions,
                  registry,
                  dep,
                  platformDownload,
                  assessment.downloadedRequested,
                  'nested-general-platform-download',
                  vars,
                  options.gitLightweightDownload
                )) {
                  generalDependencyKeys.add(dependencyIdentityKey(dep, localPath));
                } else {
                  // Store 尚无旧 General 布局时按普通平台导入处理。
                  const nestedAbsorbResult = await new LinkStoreCoordinator(
                    registry,
                    storePath
                  ).apply({
                    mode: 'platforms',
                    requestId: platformDownload.requestId,
                    stage: 'nested-general-supplement',
                    libDir: platformDownload.libDir,
                    platforms: assessment.downloadedRequested,
                    libName: dep.libName,
                    commit: dep.commit,
                    branch: dep.branch,
                    url: dep.url,
                    sourceKind: 'download',
                    allowLegacyIntegrityUpgrade,
                  });
                  assertStoreRegistryState(
                    registry,
                    dep.libName,
                    dep.commit,
                    assessment.downloadedRequested,
                    false,
                    'nested-general-supplement'
                  );
                  await registerNestedLibraryReferences(
                    nestedAbsorbResult.nestedLibraries,
                    implicitStoreReferences,
                    implicitOwner,
                    'nested-general-supplement'
                  );
                  existingPlatforms.push(...assessment.downloadedRequested);
                  isGeneral = false;
                  info(`${indent}  ${dep.libName} - 补充平台内容 [${assessment.downloadedRequested.join(', ')}]`);
                }
              }
              if (platformDownload.cleanedPlatforms.length > 0) {
                hint(`${indent}  已过滤: ${platformDownload.cleanedPlatforms.join(', ')}`);
              }
            } catch (err) {
              if (platformDownload) throw err;
              // 下载失败，保持 General 分类
              warn(`${indent}  ${dep.libName} - 平台内容下载失败，保持 General 分类`);
            } finally {
              if (
                platformDownload &&
                !options.platformLayoutConversions.retainsTempDir(platformDownload.tempDir)
              ) {
                await cleanupDownloadTempDir(platformDownload.tempDir, {
                  libName: dep.libName,
                  commit: dep.commit,
                  stage: 'nested-general-platform-import',
                });
              }
            }
          }
        }
      }

      // 更新 localExists 状态（可能已被删除或 absorb）
      try {
        await fs.lstat(localPath);
        localExists = true;
      } catch (err) {
        if (!isPathMissingError(err)) {
          error(
            `[link-action] 本地依赖更新后状态读取失败: lib=${dep.libName}, commit=${dep.commit}, ` +
            `path=${localPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
          );
          throw err;
        }
        localExists = false;
      }
      if (replaceAbsorbedGeneralDirectory) {
        // 本目录刚由当前命令验证并吸收到 Store，交由受管副本创建流程原子替换。
        localExists = false;
      }
    }

    // 链接状态检查（与顶层 classifyDependencies 共享 classifyLinkStatus 逻辑）
    if (localExists && (storeHas || isGeneral)) {
      const linkStatus = await classifyLinkStatus(localPath, storeCommitPath, isGeneral, existingPlatforms);

      if (linkStatus === 'linked') {
        let linkedPlatforms = isGeneral ? [GENERAL_PLATFORM] : [...existingPlatforms];
        let supplementedPlatforms: string[] = [];
        // 已链接，但需要检查是否需要补充缺失平台（与顶层依赖逻辑一致）
        if (!isGeneral) {
          const supplementResult = await supplementMissingPlatforms(
            dep,
            platforms,
            registry,
            tx,
            {
              stage: 'nested-supplement',
              allowDownload: download && !dryRun,
              vars,
              useGitLightweightDownload: options.gitLightweightDownload,
              repairRequiredPlatforms,
              allowLegacyIntegrityUpgrade,
              generalLayoutConversions: options.generalLayoutConversions,
              platformLayoutConversions: options.platformLayoutConversions,
            }
          );

          // 注册嵌套依赖
          if (supplementResult.nestedLibraries.length > 0) {
            await registerNestedLibraryReferences(
              supplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner,
              'nested-supplement'
            );
          }

          if (supplementResult.pendingPlatformConversion) {
            linkedPlatforms = [GENERAL_PLATFORM];
            isGeneral = true;
            generalDependencyKeys.add(dependencyIdentityKey(dep, localPath));
          }

          // 如果补充了新平台，需要重新链接
          if (!supplementResult.pendingPlatformConversion && supplementResult.downloaded.length > 0) {
            supplementedPlatforms = supplementResult.downloaded;
            success(`${indent}  ${dep.libName} - 补充平台 [${supplementResult.downloaded.join(', ')}]`);

            // 合并所有平台并重新链接
            const allPlatforms = [...existingPlatforms, ...supplementResult.downloaded];
            linkedPlatforms = allPlatforms;
          }
        }

        assertStoreRegistryState(
          registry,
          dep.libName,
          dep.commit,
          linkedPlatforms,
          isGeneral,
          'nested-existing'
        );
        if (supplementedPlatforms.length > 0 && !dryRun) {
          await options.projectCoordinator.apply({
            requestId: `nested-supplement:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-supplement',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            linkedPath: path.relative(projectRoot, localPath),
            targetPath: localPath,
            layout: 'platform',
            storeCommitPath,
            platforms: linkedPlatforms,
          });
          success(`${indent}  ${dep.libName} - 重新链接完成 [${linkedPlatforms.join(', ')}]`);
        }

        if (!isGeneral) {
          const { actualExisting: desiredNestedPlatforms } = await resolveRequestedStoreState(
            dep,
            platforms,
            'nested-existing',
            vars
          );
          debug(
            `[link-registry] 嵌套平台清理准备: lib=${dep.libName}, commit=${dep.commit}, ` +
            `requested=${platforms.join(',')}, desired=${desiredNestedPlatforms.join(',')}, local=${localPath}`
          );
          await options.projectCoordinator.cleanupExtraPlatforms({
            requestId: `nested-extra-platforms:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-extra-platform-cleanup',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            targetPath: localPath,
            desiredPlatforms: desiredNestedPlatforms,
          });
          await tx.save();
        }
        if (isGeneral) {
          generalDependencyKeys.add(dependencyIdentityKey(dep, localPath));
        }
        await recordLinkedDependency(
          nestedLinkedDeps,
          dep,
          localPath,
          storeCommitPath,
          projectRoot,
          isGeneral
        );

        if (!isGeneral) {
          success(`${indent}  ${dep.libName} - 已链接`);
        }
        continue;
      }
      if (linkStatus === 'relink') {
        warn(`${indent}  ${dep.libName} - 链接异常（断链或指向错误），将重新链接`);
        localExists = false;
        localIsSymlink = false;
      }
      // 'replace' / 'link_new' 交由下方逻辑处理
    }

    if (storeHas || isGeneral) {
      // Store 有，创建链接
      if (dryRun) {
        info(`${indent}  ${dep.libName} - 将链接到 Store`);
        continue;
      }

      if (isGeneral) {
        const sharedPath = path.join(storeCommitPath, '_shared');
        assertStoreRegistryState(
          registry,
          dep.libName,
          dep.commit,
          [GENERAL_PLATFORM],
          true,
          'nested-existing'
        );
        await options.projectCoordinator.apply({
          requestId: `nested-existing:${dep.libName}@${dep.commit}:${localPath}`,
          stage: 'nested-existing',
          libName: dep.libName,
          commit: dep.commit,
          projectRoot,
          linkedPath: path.relative(projectRoot, localPath),
          targetPath: localPath,
          layout: 'general',
          storeSharedPath: sharedPath,
          replacementAuthorization: replaceAbsorbedGeneralDirectory
            ? 'verified-local-absorb'
            : undefined,
        });
        generalDependencyKeys.add(dependencyIdentityKey(dep, localPath));
        await recordLinkedDependency(
          nestedLinkedDeps,
          dep,
          localPath,
          storeCommitPath,
          projectRoot,
          true
        );
        success(`${indent}  ${dep.libName} - 链接完成 (General)`);
      } else {
        // 平台库：先补充缺失平台（与顶层依赖逻辑一致）
        const supplementResult = await supplementMissingPlatforms(
          dep,
          platforms,
          registry,
          tx,
          {
            stage: 'nested-supplement',
            allowDownload: download && !dryRun,
            vars,
            useGitLightweightDownload: options.gitLightweightDownload,
            repairRequiredPlatforms,
            allowLegacyIntegrityUpgrade,
            generalLayoutConversions: options.generalLayoutConversions,
            platformLayoutConversions: options.platformLayoutConversions,
          }
        );

        // 注册嵌套依赖
        if (supplementResult.nestedLibraries.length > 0) {
          await registerNestedLibraryReferences(
            supplementResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner,
            'nested-supplement'
          );
        }

        if (supplementResult.pendingPlatformConversion) {
          const sharedPath = path.join(storeCommitPath, SHARED_PLATFORM);
          await options.projectCoordinator.apply({
            requestId: `nested-platform-conversion:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-existing',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            linkedPath: path.relative(projectRoot, localPath),
            targetPath: localPath,
            layout: 'general',
            storeSharedPath: sharedPath,
          });
          generalDependencyKeys.add(dependencyIdentityKey(dep, localPath));
          await recordLinkedDependency(
            nestedLinkedDeps,
            dep,
            localPath,
            storeCommitPath,
            projectRoot,
            true
          );
          success(`${indent}  ${dep.libName} - 保持 General，等待统一平台转换`);
          continue;
        }

        // 合并所有可链接的平台（已有 + 新下载）
        const allPlatforms = [...existingPlatforms, ...supplementResult.downloaded];

        // 如果补充了新平台，提示用户
        if (supplementResult.downloaded.length > 0) {
          success(`${indent}  ${dep.libName} - 补充平台 [${supplementResult.downloaded.join(', ')}]`);
        }

        assertStoreRegistryState(
          registry,
          dep.libName,
          dep.commit,
          allPlatforms,
          false,
          'nested-existing'
        );
        await options.projectCoordinator.apply({
          requestId: `nested-existing:${dep.libName}@${dep.commit}:${localPath}`,
          stage: 'nested-existing',
          libName: dep.libName,
          commit: dep.commit,
          projectRoot,
          linkedPath: path.relative(projectRoot, localPath),
          targetPath: localPath,
          layout: 'platform',
          storeCommitPath,
          platforms: allPlatforms,
        });
        await recordLinkedDependency(
          nestedLinkedDeps,
          dep,
          localPath,
          storeCommitPath,
          projectRoot,
          false
        );
        success(`${indent}  ${dep.libName} - 链接完成 [${allPlatforms.join(', ')}]`);
      }
    } else if (download) {
      // Store 没有，需要下载
      const repairTargets = repairRequiredPlatforms.filter(
        (platform) =>
          availablePlatforms.includes(platform) ||
          platform === GENERAL_PLATFORM ||
          platform === SHARED_PLATFORM
      );
      if (repairTargets.length > 0) {
        debug(`${indent}  ${dep.libName} ${repairTargets.join(', ')} 本地缓存不完整，开始重新下载`);
      } else {
        info(`${indent}  ${dep.libName} - 下载中...`);
      }

      if (dryRun) {
        info(`${indent}  ${dep.libName} - 将下载`);
        continue;
      }

      let downloadResult: Awaited<ReturnType<typeof downloadThroughCoordinator>> | undefined;
      let downloadTempDir: string | undefined;
      try {
        const nestedLibKey = registry.getLibraryKey(dep.libName, dep.commit);
        const nestedHistoryLib = registry.getLibrary(nestedLibKey);
        const downloadMonitor = new DownloadMonitor({
          name: `${indent}  ${dep.libName}`,
          estimatedSize: nestedHistoryLib?.size,
          getDirSize,
        });

        try {
          downloadResult = await downloadThroughCoordinator({
            url: dep.url,
            commit: dep.commit,
            branch: dep.branch,
            libName: dep.libName,
            platforms: availablePlatforms,
            sparse: dep.sparse,
            vars,
            useGitLightweightDownload: options.gitLightweightDownload,
            onTempDirCreated: (tempDir, libDir) => {
              downloadTempDir = tempDir;
              downloadMonitor.start(libDir);
            },
            onHeartbeat: (message) => { downloadMonitor.heartbeat(message); },
          }, 'nested-missing', repairTargets.length > 0 ? 'integrity-repair' : 'normal');
        } finally {
          await downloadMonitor.stop();
        }
        if (!downloadResult) throw new Error(`${dep.libName} 下载未返回结果`);

        // 提示清理的平台（如果有）
        if (downloadResult.cleanedPlatforms.length > 0) {
          hint(`${indent}  已过滤: ${downloadResult.cleanedPlatforms.join(', ')}`);
        }

        const assessment = assessDownloadResult(
          availablePlatforms,
          dep.sparse,
          downloadResult,
          vars
        );
        logDownloadAssessment(
          dep,
          availablePlatforms,
          downloadResult,
          assessment,
          'nested-download'
        );
        clearSatisfiedAutoUnavailablePlatforms(registry, dep, assessment.satisfiedRequested);

        if (assessment.isPureGeneral) {
          const compatibility = await resolveGeneralDownloadCompatibility(
            dep,
            availablePlatforms,
            downloadResult,
            'nested-missing',
            vars
          );
          if (compatibility.mode === 'convert-platform-layout') {
            await options.generalLayoutConversions.register(
              dep,
              downloadResult,
              'nested-download',
              vars
            );
            assertStoreRegistryState(
              registry,
              dep.libName,
              dep.commit,
              compatibility.platforms,
              false,
              'nested-missing'
            );
            await options.projectCoordinator.apply({
              requestId: `nested-layout-pending:${dep.libName}@${dep.commit}:${localPath}`,
              stage: 'nested-missing',
              libName: dep.libName,
              commit: dep.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'platform',
              storeCommitPath,
              platforms: compatibility.platforms,
            });
            await recordLinkedDependency(
              nestedLinkedDeps,
              dep,
              localPath,
              storeCommitPath,
              projectRoot,
              false
            );
            warn(
              `${indent}  ${dep.libName} 已确认属于 General，` +
              `将在依赖处理完成后统一修复旧平台链接 [${compatibility.platforms.join(', ')}]`
            );
            continue;
          }
          // General 库处理
          await new LinkStoreCoordinator(registry, storePath).apply({
            mode: 'general',
            requestId: downloadResult.requestId,
            stage: 'nested-missing',
            libDir: downloadResult.libDir,
            libName: dep.libName,
            commit: dep.commit,
            branch: dep.branch,
            url: dep.url,
            sourceKind: 'download',
            allowLegacyIntegrityUpgrade,
            replaceIntegrityTargets: repairRequiredPlatforms.filter(
              (platform) => platform === GENERAL_PLATFORM
            ),
          });
          assertStoreRegistryState(
            registry,
            dep.libName,
            dep.commit,
            [GENERAL_PLATFORM],
            true,
            'nested-missing'
          );

          const sharedPath = path.join(storeCommitPath, '_shared');
          await options.projectCoordinator.apply({
            requestId: `nested-missing:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-missing',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            linkedPath: path.relative(projectRoot, localPath),
            targetPath: localPath,
            layout: 'general',
            storeSharedPath: sharedPath,
          });
          generalDependencyKeys.add(dependencyIdentityKey(dep, localPath));
          downloadedLibs.push(dep.libName);
          await recordLinkedDependency(
            nestedLinkedDeps,
            dep,
            localPath,
            storeCommitPath,
            projectRoot,
            true
          );
          if (repairTargets.includes(GENERAL_PLATFORM)) {
            warn(`${indent}  ${dep.libName} ${GENERAL_PLATFORM} 本地缓存不完整，已重新下载`);
          } else {
            success(`${indent}  ${dep.libName} - 下载完成 (General)`);
          }
        } else if (assessment.downloadedRequested.length > 0) {
          // 平台库处理
          if (await queuePlatformLayoutConversionIfNeeded(
            options.platformLayoutConversions,
            registry,
            dep,
            downloadResult,
            assessment.downloadedRequested,
            'nested-download',
            vars,
            options.gitLightweightDownload
          )) {
            const sharedPath = path.join(storeCommitPath, SHARED_PLATFORM);
            await options.projectCoordinator.apply({
              requestId: `nested-platform-conversion:${dep.libName}@${dep.commit}:${localPath}`,
              stage: 'nested-missing',
              libName: dep.libName,
              commit: dep.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'general',
              storeSharedPath: sharedPath,
            });
            generalDependencyKeys.add(dependencyIdentityKey(dep, localPath));
            await recordLinkedDependency(
              nestedLinkedDeps,
              dep,
              localPath,
              storeCommitPath,
              projectRoot,
              true
            );
            continue;
          }
          const nestedAbsorbResult = await new LinkStoreCoordinator(
            registry,
            storePath
          ).apply({
            mode: 'platforms',
            requestId: downloadResult.requestId,
            stage: 'nested-missing',
            libDir: downloadResult.libDir,
            platforms: assessment.downloadedRequested,
            libName: dep.libName,
            commit: dep.commit,
            branch: dep.branch,
            url: dep.url,
            sourceKind: 'download',
            allowLegacyIntegrityUpgrade,
            replaceIntegrityTargets: repairRequiredPlatforms.filter(
              (target) => target !== GENERAL_PLATFORM
            ),
          });
          assertStoreRegistryState(
            registry,
            dep.libName,
            dep.commit,
            assessment.downloadedRequested,
            false,
            'nested-missing'
          );
          await registerNestedLibraryReferences(
            nestedAbsorbResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner,
            'nested-missing'
          );

          await options.projectCoordinator.apply({
            requestId: `nested-missing:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-missing',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            linkedPath: path.relative(projectRoot, localPath),
            targetPath: localPath,
            layout: 'platform',
            storeCommitPath,
            platforms: assessment.downloadedRequested,
          });
          downloadedLibs.push(dep.libName);
          await recordLinkedDependency(
            nestedLinkedDeps,
            dep,
            localPath,
            storeCommitPath,
            projectRoot,
            false
          );

          // 检查并记录新发现的不可用平台
          const newUnavailable = assessment.unavailableRequested;
          if (newUnavailable.length > 0) {
            const updatedUnavailable = [...new Set([...unavailablePlatforms, ...newUnavailable])];
            upsertLibraryAvailability(dep, updatedUnavailable);
            warn(`${indent}  ${dep.libName} 平台 [${newUnavailable.join(', ')}] 远程不存在，已记录`);
          }

          const repaired = assessment.downloadedRequested.filter((platform) =>
            repairRequiredPlatforms.includes(platform)
          );
          if (repaired.length > 0) {
            warn(`${indent}  ${dep.libName} ${repaired.join(', ')} 本地缓存不完整，已重新下载`);
          } else {
            success(`${indent}  ${dep.libName} - 下载完成 [${assessment.downloadedRequested.join(', ')}]`);
          }
        } else {
          // 所有请求的平台都不可用，记录到 registry
          const newUnavailable = [...new Set([...unavailablePlatforms, ...availablePlatforms])];
          upsertLibraryAvailability(dep, newUnavailable);
          warn(`${indent}  ${dep.libName} - 下载成功但平台 [${availablePlatforms.join(', ')}] 不可用，已记录`);
        }

      } catch (err) {
        if (downloadResult) {
          throw err;
        }
        if (repairTargets.length > 0) {
          error(`${indent}  ${dep.libName} ${repairTargets.join(', ')} 本地缓存不完整，自动重新下载失败`);
          hint(`${indent}  可运行 td reset ${dep.libName} 后重试`);
          debug(`${indent}  ${dep.libName} 下载失败: ${(err as Error).message}`);
          throw err;
        } else {
          warn(`${indent}  ${dep.libName} - 下载失败: ${(err as Error).message}`);
        }
      } finally {
        const tempDir = downloadResult?.tempDir ?? downloadTempDir;
        if (
          tempDir &&
          !options.generalLayoutConversions.retainsTempDir(tempDir) &&
          !options.platformLayoutConversions.retainsTempDir(tempDir)
        ) {
          await cleanupDownloadTempDir(tempDir, {
            libName: dep.libName,
            commit: dep.commit,
            stage: 'nested-download-import',
          });
        }
      }
    } else {
      warn(`${indent}  ${dep.libName} - 缺失 (跳过下载)`);
    }
  }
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
  libName: string,
  commit: string,
  existingPlatforms: string[],
  stage: LinkStoreStage
): Promise<{
  valid: string[];
  corrupted: string[];
  repairRequired: string[];
  legacy: string[];
}> {
  const registry = getRegistry();
  const storePath = await store.getStorePath();
  return new LinkStoreCoordinator(registry, storePath).verifyPlatforms(
    { stage, libName, commit },
    existingPlatforms
  );
}

export default createLinkCommand;
