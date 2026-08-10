/**
 * link 命令 - 链接项目依赖
 */
import path from 'path';
import fs from 'fs/promises';
import crypto from 'crypto';
import { createReadStream } from 'node:fs';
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
  dependencyRequestIdentity,
  hasGraphErrors,
  resolveProjectDependencyGraph,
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
  getRegistryPath,
} from '../core/platform.js';
import { Transaction } from '../core/transaction.js';
import { syncCodepacCache } from '../core/codepac-cache.js';
import {
  StoreImportService,
  type StoreLayoutConversionResult,
} from '../core/store-import.js';
import {
  classifyIntegrityVersion,
  findUnknownIntegrityStores,
} from '../core/store-integrity.js';
import { formatSize, checkDiskSpace } from '../utils/disk.js';
import { getDirectoryContentIdentity, getDirSize, isPathMissingError } from '../utils/fs-utils.js';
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
  ProjectInfo,
} from '../types/index.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { selectPlatforms, parsePlatformArgs, selectOption, selectOptionalConfigs, PROMPT_CANCELLED } from '../utils/prompt.js';
import type { SelectOptionalConfigsOptions } from '../utils/prompt.js';
import pLimit from 'p-limit';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import {
  assertPathOutsideStore,
  inspectGeneralProjectDirectory,
  inspectMaterializedStoreReference,
  inspectPlatformProjectDirectory,
  prepareWritableDirectory,
} from '../core/store-write-protection.js';
import { LinkPlanningService } from '../core/link/planning-service.js';
import {
  StaleLinkedDependencyError,
  type LinkScopeCancelledResult,
  type LinkScopeCompletedResult,
  type LinkScopeExecutionResult,
} from '../core/link/types.js';
import {
  assessLinkDownloadResult,
  cleanupLinkDownloadTempDir,
  LinkDownloadCoordinator,
} from '../core/link/download-coordinator.js';
import { recoverCancelledLink } from '../core/link/cancellation-coordinator.js';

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
): Promise<codepac.DownloadResult> {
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
  return outcome.result;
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

function errorCauseHasCode(errorValue: unknown, codes: Set<string>): boolean {
  let current: unknown = errorValue;
  while (current instanceof Error) {
    const code = (current as NodeJS.ErrnoException).code;
    if (code && codes.has(code)) return true;
    current = current.cause;
  }
  return false;
}

function errorCauseCode(errorValue: unknown): string | undefined {
  let current: unknown = errorValue;
  while (current instanceof Error) {
    const code = (current as NodeJS.ErrnoException).code;
    if (code) return code;
    current = current.cause;
  }
  return undefined;
}

function classifyLinkedReferenceFailure(errorValue: unknown): {
  code?: string;
  classification: 'permission-error' | 'io-error' | 'program-error';
  exitCode: number;
} {
  const code = errorCauseCode(errorValue);
  if (code === 'EACCES' || code === 'EPERM') {
    return { code, classification: 'permission-error', exitCode: EXIT_CODES.NOPERM };
  }
  if (code === 'EIO') {
    return { code, classification: 'io-error', exitCode: EXIT_CODES.IOERR };
  }
  return { code, classification: 'program-error', exitCode: EXIT_CODES.SOFTWARE };
}

function linkedReferenceCommandFailure(message: string, cause: unknown): CommandFailure {
  const classification = classifyLinkedReferenceFailure(cause);
  return new CommandFailure({
    exitCode: classification.exitCode,
    message,
    cause,
  });
}

async function retainExistingLinkedDependencies(
  project: ProjectInfo | undefined,
  currentDependencies: DependencyRef[],
  projectRoot: string,
  storePath: string
): Promise<DependencyRef[]> {
  if (!project) return [];
  const currentOwners = new Set(
    currentDependencies.map((dependency) =>
      implicitReferenceOwnerKey({
        libName: dependency.libName,
        commit: dependency.commit,
        linkedPath: dependency.linkedPath,
        scope: dependency.scope,
      })
    )
  );
  const groups = new Map<string, DependencyRef[]>();
  for (const dependency of project.dependencies) {
    const ownerKey = implicitReferenceOwnerKey({
      libName: dependency.libName,
      commit: dependency.commit,
      linkedPath: dependency.linkedPath,
      scope: dependency.scope,
    });
    if (currentOwners.has(ownerKey)) continue;
    const group = groups.get(ownerKey) ?? [];
    group.push(dependency);
    groups.set(ownerKey, group);
  }

  const retained: DependencyRef[] = [];
  for (const dependencies of groups.values()) {
    const template = dependencies[0];
    const localPath = path.resolve(projectRoot, template.linkedPath);
    const storeCommitPath = path.join(storePath, template.libName, template.commit);
    const isGeneral =
      dependencies.some((dependency) => dependency.platform === GENERAL_PLATFORM) &&
      dependencies.every((dependency) => dependency.platform === GENERAL_PLATFORM);
    try {
      await recordLinkedDependency(
        retained,
        template,
        localPath,
        storeCommitPath,
        projectRoot,
        isGeneral,
        template.scope
      );
      debug(
        `[link-registry] 保留现有真实链接: lib=${template.libName}, commit=${template.commit}, ` +
        `local=${localPath}, source=previous-project`
      );
    } catch (err) {
      if (!(err instanceof StaleLinkedDependencyError)) {
        const failure = classifyLinkedReferenceFailure(err);
        debug(
          `[link-registry] 现有依赖核对异常，停止登记提交: lib=${template.libName}, ` +
          `commit=${template.commit}, local=${localPath}, ` +
          `classification=${failure.classification}, code=${failure.code ?? 'none'}, ` +
          `finalExitCode=${failure.exitCode}, detail=${(err as Error).message}, ` +
          'action=abort-project-registry-commit'
        );
        throw err;
      }
      debug(
        `[link-registry] 现有依赖不再指向当前 Store，移除登记: lib=${template.libName}, ` +
        `commit=${template.commit}, local=${localPath}, detail=${(err as Error).message}, ` +
        'action=remove-previous-reference-and-continue'
      );
    }
  }
  return retained;
}

function mergeProjectImplicitStoreReferences(
  project: ProjectInfo | undefined,
  projectHash: string,
  activeDependencies: DependencyRef[],
  discovered: ImplicitStoreReference[],
  registry: ReturnType<typeof getRegistry>
): ImplicitStoreReference[] {
  const activeOwners = new Set(
    activeDependencies.map((dependency) =>
      implicitReferenceOwnerKey({
        libName: dependency.libName,
        commit: dependency.commit,
        linkedPath: dependency.linkedPath,
        scope: dependency.scope,
      })
    )
  );
  const merged: ImplicitStoreReferenceAccumulator = new Map();
  const legacyStoreKeys = new Set<string>();
  const knownPreviousImplicitKeys = new Set(
    (project?.implicitStoreReferences ?? []).flatMap((reference) => reference.storeKeys)
  );

  const previousDependencyKeys = new Set(
    (project?.dependencies ?? []).map((dependency) =>
      registry.getStoreKey(dependency.libName, dependency.commit, dependency.platform)
    )
  );
  if (project) {
    for (const storeKey of registry.getProjectStoreKeys(projectHash)) {
      if (!previousDependencyKeys.has(storeKey) && !knownPreviousImplicitKeys.has(storeKey)) {
        legacyStoreKeys.add(storeKey);
      }
    }
  }

  for (const reference of project?.implicitStoreReferences ?? []) {
    if (!reference.owner) {
      for (const storeKey of reference.storeKeys) legacyStoreKeys.add(storeKey);
      continue;
    }
    if (!activeOwners.has(implicitReferenceOwnerKey(reference.owner))) continue;
    for (const storeKey of reference.storeKeys) {
      if (registry.getStore(storeKey)) addImplicitStoreReference(merged, reference.owner, storeKey);
    }
  }
  for (const reference of discovered) {
    if (!reference.owner || !activeOwners.has(implicitReferenceOwnerKey(reference.owner))) continue;
    for (const storeKey of reference.storeKeys) {
      if (registry.getStore(storeKey)) addImplicitStoreReference(merged, reference.owner, storeKey);
    }
  }

  const result = serializeImplicitStoreReferences(merged);
  const validLegacyKeys = [...legacyStoreKeys].filter((storeKey) => registry.getStore(storeKey));
  if (validLegacyKeys.length > 0) result.push({ storeKeys: validLegacyKeys });
  debug(
    `[link-registry] 隐式引用合并完成: project=${projectHash}, activeOwners=${activeOwners.size}, ` +
    `discovered=${discovered.length}, previous=${project?.implicitStoreReferences?.length ?? 0}, ` +
    `legacy=${validLegacyKeys.length}, groups=${result.length}`
  );
  return result;
}

function buildDependencyRefs(
  dependency: Omit<DependencyRef, 'platform'>,
  platforms: string[]
): DependencyRef[] {
  return [...new Set(platforms)].map((platform) => ({ ...dependency, platform }));
}

function deduplicateDependencyRefs(dependencies: DependencyRef[]): DependencyRef[] {
  const seen = new Set<string>();
  return dependencies.filter((dependency) => {
    const key = JSON.stringify([
      dependency.libName,
      dependency.commit,
      dependency.platform,
      dependency.linkedPath,
      dependency.scope ?? '',
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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

interface PendingGeneralLayoutConversion {
  dependency: ParsedDependency;
  downloadResult: codepac.DownloadResult;
  stages: string[];
  requestIdentity: string;
  contentIdentity: string;
}

class GeneralLayoutConversionQueue {
  private readonly requests = new Map<string, PendingGeneralLayoutConversion>();
  private readonly retainedTempDirs = new Set<string>();

  async register(
    dependency: ParsedDependency,
    downloadResult: codepac.DownloadResult,
    stage: string,
    vars?: Record<string, string>
  ): Promise<boolean> {
    const key = JSON.stringify([dependency.libName, dependency.commit]);
    const requestIdentity = dependencyRequestIdentity(dependency, vars);
    const sourceSharedPath = path.join(downloadResult.libDir, SHARED_PLATFORM);
    let identitySource = downloadResult.libDir;
    try {
      const stat = await fs.lstat(sourceSharedPath);
      if (stat.isDirectory() && !stat.isSymbolicLink()) identitySource = sourceSharedPath;
    } catch (err) {
      if (!isPathMissingError(err)) throw err;
    }
    const content = await getDirectoryContentIdentity(identitySource);
    const contentIdentity = JSON.stringify([
      content.integrityVersion,
      content.nodeCount,
      content.fileCount,
      content.contentHash,
    ]);
    const existing = this.requests.get(key);
    if (existing) {
      if (
        existing.requestIdentity !== requestIdentity ||
        existing.contentIdentity !== contentIdentity
      ) {
        error(
          `[link-layout] General 转换请求冲突: lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, firstStages=${existing.stages.join(',')}, ` +
          `currentStage=${stage}, firstRequest=${existing.requestIdentity}, ` +
          `currentRequest=${requestIdentity}, firstContent=${existing.contentIdentity}, ` +
          `currentContent=${contentIdentity}, action=keep-store-and-stop`
        );
        throw new Error(
          `同一库版本的 General 下载内容或下载配置不一致，拒绝转换: ` +
          `${dependency.libName}@${dependency.commit}`
        );
      }
      if (!existing.stages.includes(stage)) existing.stages.push(stage);
      debug(
        `[link-layout] General 转换请求合并: lib=${dependency.libName}, ` +
        `commit=${dependency.commit}, stage=${stage}, retainedTemp=${existing.downloadResult.tempDir}, ` +
        `discardedTemp=${downloadResult.tempDir}, result=reuse-pending-request`
      );
      return false;
    }

    this.requests.set(key, {
      dependency: structuredClone(dependency),
      downloadResult,
      stages: [stage],
      requestIdentity,
      contentIdentity,
    });
    this.retainedTempDirs.add(downloadResult.tempDir);
    debug(
      `[link-layout] General 转换请求登记: lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, stage=${stage}, source=${downloadResult.libDir}, ` +
      `temp=${downloadResult.tempDir}, state=pending`
    );
    return true;
  }

  retainsTempDir(tempDir: string): boolean {
    return this.retainedTempDirs.has(tempDir);
  }

  list(): PendingGeneralLayoutConversion[] {
    return [...this.requests.values()];
  }

  async cleanup(options: { strict?: boolean } = {}): Promise<void> {
    const failures: Error[] = [];
    for (const request of this.requests.values()) {
      const tempDir = request.downloadResult.tempDir;
      if (!this.retainedTempDirs.has(tempDir)) continue;
      try {
        await cleanupDownloadTempDir(tempDir, {
          libName: request.dependency.libName,
          commit: request.dependency.commit,
          stage: 'layout-conversion-pending',
          failureMode: options.strict ? 'throw' : 'warn',
        });
        this.retainedTempDirs.delete(tempDir);
      } catch (err) {
        failures.push(err as Error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `General 转换临时目录清理失败: ${failures.length} 项`);
    }
  }
}

interface PendingPlatformLayoutConversion {
  dependency: ParsedDependency;
  downloadResult: codepac.DownloadResult;
  /** 当前保留下载来源中实际存在的平台。 */
  platforms: string[];
  /** 各处理阶段提出的平台需求，用于诊断；最终需求以项目配置解析结果为准。 */
  requestedPlatforms: string[];
  stages: string[];
  vars: Record<string, string>;
  useGitLightweightDownload: boolean;
  requestIdentity: string;
}

async function layoutDownloadEntryIdentity(targetPath: string): Promise<string> {
  const stat = await fs.lstat(targetPath);
  if (stat.isSymbolicLink()) {
    return stableJson({ kind: 'symlink', target: await fs.readlink(targetPath) });
  }
  if (stat.isDirectory()) {
    return stableJson({ kind: 'directory', ...(await getDirectoryContentIdentity(targetPath)) });
  }
  if (!stat.isFile()) throw new Error(`下载内容包含不支持的节点类型: ${targetPath}`);

  const contentHash = await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(targetPath);
    let bytesRead = 0;
    stream.on('data', (chunk: Buffer | string) => {
      bytesRead += Buffer.byteLength(chunk);
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => {
      if (bytesRead !== stat.size) {
        reject(
          new Error(
            `下载内容核对期间文件长度发生变化: path=${targetPath}, ` +
            `expected=${stat.size}, actual=${bytesRead}`
          )
        );
        return;
      }
      resolve(hash.digest('hex'));
    });
  });
  return stableJson({ kind: 'file', size: stat.size, contentHash });
}

async function assertPlatformDownloadOverlapMatches(
  previous: codepac.DownloadResult,
  current: codepac.DownloadResult,
  requireAllPreviousPlatforms: boolean
): Promise<void> {
  const previousShared = [...new Set(previous.sharedFiles)].sort();
  const currentShared = [...new Set(current.sharedFiles)].sort();
  if (stableJson(previousShared) !== stableJson(currentShared)) {
    throw new Error(
      `平台下载的共享内容集合发生变化: ` +
      `previous=${previousShared.join(',') || 'none'}, current=${currentShared.join(',') || 'none'}`
    );
  }

  const previousPlatforms = [...new Set(previous.platformDirs)].sort();
  const currentPlatformSet = new Set(current.platformDirs);
  if (requireAllPreviousPlatforms) {
    const missing = previousPlatforms.filter((platform) => !currentPlatformSet.has(platform));
    if (missing.length > 0) {
      throw new Error(`平台补充下载缺少首次下载平台: ${missing.join(',')}`);
    }
  }
  const overlappingPlatforms = previousPlatforms.filter((platform) => currentPlatformSet.has(platform));
  const overlappingEntries = [...new Set([
    ...overlappingPlatforms,
    ...previousShared,
  ])].sort();
  for (const entry of overlappingEntries) {
    const [previousIdentity, expandedIdentity] = await Promise.all([
      layoutDownloadEntryIdentity(path.join(previous.libDir, entry)),
      layoutDownloadEntryIdentity(path.join(current.libDir, entry)),
    ]);
    if (previousIdentity !== expandedIdentity) {
      throw new Error(`平台下载的重叠内容发生变化: entry=${entry}`);
    }
  }
}

/**
 * General 转具体平台必须等待全部引用项目都完成解析和预检，因此下载阶段只登记来源，
 * 并保留临时目录到项目事务的统一转换阶段。
 */
export class PlatformLayoutConversionQueue {
  private readonly requests = new Map<string, PendingPlatformLayoutConversion>();
  private readonly retainedTempDirs = new Set<string>();
  private readonly retainedTempContexts = new Map<
    string,
    Pick<ParsedDependency, 'libName' | 'commit'>
  >();

  async register(
    dependency: ParsedDependency,
    downloadResult: codepac.DownloadResult,
    platforms: string[],
    stage: string,
    vars: Record<string, string> | undefined,
    useGitLightweightDownload: boolean
  ): Promise<boolean> {
    const key = JSON.stringify([dependency.libName, dependency.commit]);
    const normalizedPlatforms = [...new Set(downloadResult.platformDirs)].sort();
    const normalizedRequestedPlatforms = [...new Set(platforms)].sort();
    const requestIdentity = dependencyRequestIdentity(dependency, vars);
    const existing = this.requests.get(key);
    if (existing) {
      if (existing.requestIdentity !== requestIdentity) {
        error(
          `[link-platform-layout] 转换请求冲突: lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, firstStages=${existing.stages.join(',')}, ` +
          `currentStage=${stage}, firstRequest=${existing.requestIdentity}, ` +
          `currentRequest=${requestIdentity}, action=keep-general-and-stop`
        );
        throw new Error(
          `同一库版本的平台下载配置不一致，拒绝转换: ` +
          `${dependency.libName}@${dependency.commit}`
        );
      }
      try {
        await assertPlatformDownloadOverlapMatches(
          existing.downloadResult,
          downloadResult,
          false
        );
      } catch (err) {
        error(
          `[link-platform-layout] 转换请求内容冲突: lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, firstStages=${existing.stages.join(',')}, ` +
          `currentStage=${stage}, firstPlatforms=${existing.platforms.join(',')}, ` +
          `currentPlatforms=${normalizedPlatforms.join(',')}, message=${(err as Error).message}, ` +
          'action=keep-general-and-stop'
        );
        throw new Error(
          `同一库版本的平台下载内容不一致，拒绝转换: ` +
          `${dependency.libName}@${dependency.commit}`,
          { cause: err }
        );
      }
      existing.requestedPlatforms = [...new Set([
        ...existing.requestedPlatforms,
        ...normalizedRequestedPlatforms,
      ])].sort();
      if (!existing.stages.includes(stage)) existing.stages.push(stage);
      debug(
        `[link-platform-layout] 转换请求合并: lib=${dependency.libName}, ` +
        `commit=${dependency.commit}, stage=${stage}, retainedPlatforms=${existing.platforms.join(',')}, ` +
        `incomingPlatforms=${normalizedPlatforms.join(',')}, ` +
        `requestedPlatforms=${existing.requestedPlatforms.join(',')}, ` +
        `retainedTemp=${existing.downloadResult.tempDir}, discardedTemp=${downloadResult.tempDir}`
      );
      return false;
    }

    this.requests.set(key, {
      dependency: structuredClone(dependency),
      downloadResult,
      platforms: normalizedPlatforms,
      requestedPlatforms: normalizedRequestedPlatforms,
      stages: [stage],
      vars: structuredClone(vars ?? {}),
      useGitLightweightDownload,
      requestIdentity,
    });
    this.retainedTempDirs.add(downloadResult.tempDir);
    this.retainedTempContexts.set(downloadResult.tempDir, {
      libName: dependency.libName,
      commit: dependency.commit,
    });
    debug(
      `[link-platform-layout] 转换请求登记: lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, stage=${stage}, platforms=${normalizedPlatforms.join(',')}, ` +
      `source=${downloadResult.libDir}, temp=${downloadResult.tempDir}, state=pending`
    );
    return true;
  }

  async replaceDownloadResult(
    request: PendingPlatformLayoutConversion,
    downloadResult: codepac.DownloadResult,
    platforms: string[],
    stage: string
  ): Promise<void> {
    const previous = request.downloadResult;
    try {
      await assertPlatformDownloadOverlapMatches(
        previous,
        downloadResult,
        true
      );
    } catch (err) {
      error(
        `[link-platform-layout] 补充下载内容冲突: lib=${request.dependency.libName}, ` +
        `commit=${request.dependency.commit}, previous=${previous.libDir}, ` +
        `current=${downloadResult.libDir}, message=${(err as Error).message}, ` +
        'action=keep-general-and-stop'
      );
      await cleanupDownloadTempDir(downloadResult.tempDir, {
        libName: request.dependency.libName,
        commit: request.dependency.commit,
        stage: 'platform-layout-conversion-expanded-download-conflict',
      });
      throw new Error(
        `同一库版本的补充下载内容不一致，拒绝转换: ` +
        `${request.dependency.libName}@${request.dependency.commit}`,
        { cause: err }
      );
    }
    request.downloadResult = downloadResult;
    request.platforms = [...new Set([...platforms, ...downloadResult.platformDirs])].sort();
    if (!request.stages.includes(stage)) request.stages.push(stage);
    this.retainedTempDirs.add(downloadResult.tempDir);
    this.retainedTempContexts.set(downloadResult.tempDir, {
      libName: request.dependency.libName,
      commit: request.dependency.commit,
    });
    try {
      await cleanupDownloadTempDir(previous.tempDir, {
        libName: request.dependency.libName,
        commit: request.dependency.commit,
        stage: 'platform-layout-conversion-expanded-download-replaced',
        failureMode: 'throw',
      });
      this.retainedTempDirs.delete(previous.tempDir);
      this.retainedTempContexts.delete(previous.tempDir);
    } catch {
      debug(
        `[link-platform-layout] 旧转换下载清理延期: lib=${request.dependency.libName}, ` +
        `commit=${request.dependency.commit}, temp=${previous.tempDir}, ` +
        'state=retained-for-final-cleanup'
      );
    }
    debug(
      `[link-platform-layout] 转换下载来源更新: lib=${request.dependency.libName}, ` +
      `commit=${request.dependency.commit}, platforms=${request.platforms.join(',')}, ` +
      `previous=${previous.tempDir}, current=${downloadResult.tempDir}, state=pending`
    );
  }

  retainsTempDir(tempDir: string): boolean {
    return this.retainedTempDirs.has(tempDir);
  }

  has(dependency: Pick<ParsedDependency, 'libName' | 'commit'>): boolean {
    return this.requests.has(JSON.stringify([dependency.libName, dependency.commit]));
  }

  list(): PendingPlatformLayoutConversion[] {
    return [...this.requests.values()];
  }

  async cleanup(options: { strict?: boolean } = {}): Promise<void> {
    const failures: Error[] = [];
    for (const [tempDir, context] of this.retainedTempContexts) {
      try {
        await cleanupDownloadTempDir(tempDir, {
          libName: context.libName,
          commit: context.commit,
          stage: 'platform-layout-conversion-pending',
          failureMode: options.strict ? 'throw' : 'warn',
        });
        this.retainedTempDirs.delete(tempDir);
        this.retainedTempContexts.delete(tempDir);
      } catch (err) {
        failures.push(err as Error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `平台转换临时目录清理失败: ${failures.length} 项`);
    }
  }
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

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

interface MigratedProjectLayout {
  project: ProjectInfo;
  owners: Array<NonNullable<ImplicitStoreReference['owner']> | undefined>;
  linkedPaths: string[];
}

interface AppliedGeneralLayoutConversions {
  dependencies: DependencyRef[];
  implicitStoreReferences: ImplicitStoreReference[];
  registryFilePrepared: boolean;
}

interface AppliedPlatformLayoutConversions {
  dependencies: DependencyRef[];
  implicitStoreReferences: ImplicitStoreReference[];
  registryFilePrepared: boolean;
}

interface ResolvedProjectLayoutDependency {
  dependency: ParsedDependency;
  linkedPath: string;
  scope?: string;
  platforms: string[];
  vars: Record<string, string>;
  requestIdentity: string;
  source: string;
}

interface MigratedPlatformProjectLayout {
  project: ProjectInfo;
  linkTargets: Map<string, string[]>;
  owners: Array<NonNullable<ImplicitStoreReference['owner']>>;
  requiredPlatforms: string[];
}

interface PreparedGeneralProjectTarget {
  target: string;
  projectHash: string;
  linkedPath: string;
  action: 'retain-managed-copy' | 'create-managed-copy';
  inputState: string;
}

function referenceOwnerKey(
  owner: NonNullable<ImplicitStoreReference['owner']> | undefined
): string {
  return owner ? implicitReferenceOwnerKey(owner) : 'legacy';
}

function addImplicitKeysForOwners(
  references: ImplicitStoreReference[],
  owners: Array<NonNullable<ImplicitStoreReference['owner']> | undefined>,
  storeKeys: string[]
): ImplicitStoreReference[] {
  if (storeKeys.length === 0 || owners.length === 0) return references;
  const merged = new Map<string, ImplicitStoreReference>();
  for (const reference of references) {
    const key = referenceOwnerKey(reference.owner);
    const existing = merged.get(key);
    if (existing) {
      existing.storeKeys = [...new Set([...existing.storeKeys, ...reference.storeKeys])];
    } else {
      merged.set(key, structuredClone(reference));
    }
  }
  for (const owner of owners) {
    const key = referenceOwnerKey(owner);
    const existing = merged.get(key);
    if (existing) {
      existing.storeKeys = [...new Set([...existing.storeKeys, ...storeKeys])];
    } else {
      merged.set(key, {
        ...(owner ? { owner: structuredClone(owner) } : {}),
        storeKeys: [...new Set(storeKeys)],
      });
    }
  }
  return [...merged.values()];
}

function migrateProjectLayoutToGeneral(
  project: ProjectInfo,
  libName: string,
  commit: string,
  oldStoreKeys: Set<string>,
  generalStoreKey: string
): MigratedProjectLayout {
  const matchingDependencies = project.dependencies.filter(
    (dependency) => dependency.libName === libName && dependency.commit === commit
  );
  const owners = new Map<
    string,
    NonNullable<ImplicitStoreReference['owner']> | undefined
  >();
  const linkedPaths = new Set<string>();
  for (const dependency of matchingDependencies) {
    const owner = {
      libName: dependency.libName,
      commit: dependency.commit,
      linkedPath: dependency.linkedPath,
      scope: dependency.scope,
    };
    owners.set(referenceOwnerKey(owner), owner);
    linkedPaths.add(dependency.linkedPath);
  }

  const implicitStoreReferences = (project.implicitStoreReferences ?? []).map((reference) => {
    const referencesOldLayout = reference.storeKeys.some((key) => oldStoreKeys.has(key));
    if (referencesOldLayout) {
      if (!reference.owner) {
        error(
          `[link-layout] 项目引用来源核对失败: project=${project.path}, lib=${libName}, ` +
          `commit=${commit}, storeKeys=${reference.storeKeys.join(',')}, ` +
          'reason=implicit-reference-owner-missing, action=keep-store-and-stop'
        );
        throw new Error(
          `项目隐式引用来源无法确认，拒绝转换 Store 布局: project=${project.path}, ` +
          `lib=${libName}, commit=${commit}`
        );
      }
      owners.set(referenceOwnerKey(reference.owner), reference.owner);
    }
    return {
      ...(reference.owner ? { owner: structuredClone(reference.owner) } : {}),
      storeKeys: [...new Set(reference.storeKeys.map((key) =>
        oldStoreKeys.has(key) ? generalStoreKey : key
      ))],
    };
  });

  if (owners.size === 0) {
    throw new Error(
      `项目引用来源无法确认，拒绝转换 Store 布局: project=${project.path}, ` +
      `lib=${libName}, commit=${commit}`
    );
  }

  const otherDependencies = project.dependencies.filter(
    (dependency) => dependency.libName !== libName || dependency.commit !== commit
  );
  const generalDependencies = deduplicateDependencyRefs(
    matchingDependencies.map((dependency) => ({
      ...dependency,
      platform: GENERAL_PLATFORM,
    }))
  );
  return {
    project: {
      ...project,
      dependencies: [...otherDependencies, ...generalDependencies],
      implicitStoreReferences:
        implicitStoreReferences.length > 0 ? implicitStoreReferences : undefined,
    },
    owners: [...owners.values()],
    linkedPaths: [...linkedPaths],
  };
}

function resolveProjectDependencyPath(projectRoot: string, linkedPath: string): string {
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, linkedPath);
  const relative = path.relative(root, target);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `项目依赖路径超出项目目录，拒绝修复链接: project=${root}, linkedPath=${linkedPath}`
    );
  }
  return target;
}

function nestedStoreKeys(
  registry: ReturnType<typeof getRegistry>,
  libraries: NestedAbsorbInfo[]
): string[] {
  return [...new Set(libraries.flatMap((library) =>
    (library.isGeneral ? [GENERAL_PLATFORM] : library.platforms).map((platform) =>
      registry.getStoreKey(library.libName, library.commit, platform)
    )
  ))];
}

async function applyPendingGeneralLayoutConversions(
  queue: GeneralLayoutConversionQueue,
  registry: ReturnType<typeof getRegistry>,
  tx: Transaction,
  currentProjectHash: string,
  currentProjectPath: string,
  currentDependencies: DependencyRef[],
  currentImplicitStoreReferences: ImplicitStoreReference[],
  storePath: string,
  completedConversions: StoreLayoutConversionResult[],
  registryFileAlreadyPrepared: boolean
): Promise<AppliedGeneralLayoutConversions> {
  const requests = queue.list();
  if (requests.length === 0) {
    return {
      dependencies: currentDependencies,
      implicitStoreReferences: currentImplicitStoreReferences,
      registryFilePrepared: registryFileAlreadyPrepared,
    };
  }

  if (!registryFileAlreadyPrepared) {
    await tx.prepareFileSnapshot(getRegistryPath(), 'registry-save');
  }
  let nextCurrentDependencies = currentDependencies;
  let nextCurrentImplicitReferences = currentImplicitStoreReferences;

  for (const request of requests) {
    const { dependency, downloadResult, stages } = request;
    const oldEntries = registry.getPersistedLibraryStores(
      dependency.libName,
      dependency.commit
    );
    const oldStoreKeys = new Set(oldEntries.map((entry) =>
      registry.getStoreKey(entry.libName, entry.commit, entry.platform)
    ));
    const generalStoreKey = registry.getStoreKey(
      dependency.libName,
      dependency.commit,
      GENERAL_PLATFORM
    );
    const referencedHashes = new Set(oldEntries.flatMap((entry) => entry.usedBy));
    for (const project of registry.listProjects()) {
      if (
        project.dependencies.some((item) =>
          item.libName === dependency.libName && item.commit === dependency.commit
        ) ||
        project.implicitStoreReferences?.some((reference) =>
          reference.storeKeys.some((key) => oldStoreKeys.has(key))
        )
      ) {
        referencedHashes.add(registry.hashPath(project.path));
      }
    }

    const migratedProjects = new Map<string, MigratedProjectLayout>();
    for (const projectHash of [...referencedHashes].sort()) {
      const project = registry.getProject(projectHash);
      if (!project) {
        throw new Error(
          `Store 布局转换引用了不存在的项目登记: project=${projectHash}, ` +
          `lib=${dependency.libName}, commit=${dependency.commit}`
        );
      }
      migratedProjects.set(
        projectHash,
        migrateProjectLayoutToGeneral(
          project,
          dependency.libName,
          dependency.commit,
          oldStoreKeys,
          generalStoreKey
        )
      );
    }

    const currentDraft = migrateProjectLayoutToGeneral(
      {
        path: currentProjectPath,
        configPath: '',
        lastLinked: '',
        platforms: [],
        dependencies: nextCurrentDependencies,
        implicitStoreReferences:
          nextCurrentImplicitReferences.length > 0 ? nextCurrentImplicitReferences : undefined,
      },
      dependency.libName,
      dependency.commit,
      oldStoreKeys,
      generalStoreKey
    );
    nextCurrentDependencies = currentDraft.project.dependencies;
    nextCurrentImplicitReferences = currentDraft.project.implicitStoreReferences ?? [];

    const projectRoots = [...migratedProjects.values()].map(({ project }) => project.path);
    await tx.allowProjectRoots([...projectRoots, currentProjectPath]);
    const linkTargets = new Map<string, { projectHash: string; linkedPath: string }>();
    for (const [projectHash, migration] of migratedProjects) {
      for (const linkedPath of migration.linkedPaths) {
        const target = resolveProjectDependencyPath(migration.project.path, linkedPath);
        linkTargets.set(target, { projectHash, linkedPath });
      }
    }
    for (const linkedPath of currentDraft.linkedPaths) {
      const target = resolveProjectDependencyPath(currentProjectPath, linkedPath);
      linkTargets.set(target, { projectHash: currentProjectHash, linkedPath });
    }

    const sharedPath = path.join(
      storePath,
      dependency.libName,
      dependency.commit,
      SHARED_PLATFORM
    );
    const storeCommitPath = path.dirname(sharedPath);
    const oldConcretePlatforms = oldEntries
      .map((entry) => entry.platform)
      .filter((platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM);
    const preparedTargets: PreparedGeneralProjectTarget[] = [];
    debug(
      `[link-layout] 全项目目录预检开始: lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, stages=${stages.join(',')}, ` +
      `projects=${[...migratedProjects.keys()].join(',') || 'none'}, ` +
      `links=${linkTargets.size}, source=${downloadResult.libDir}, target=${sharedPath}, ` +
      'state=preflighting'
    );
    for (const [target, context] of linkTargets) {
      const generalInspection = await inspectGeneralProjectDirectory(target, sharedPath);
      let inputState: string = generalInspection.state;
      let action: PreparedGeneralProjectTarget['action'];
      if (generalInspection.state === 'managed-copy') {
        action = 'retain-managed-copy';
      } else if (generalInspection.state === 'physical-directory') {
        const platformInspection = await inspectPlatformProjectDirectory(
          target,
          storeCommitPath,
          oldConcretePlatforms
        );
        inputState = platformInspection.state;
        if (platformInspection.state !== 'managed-platform-container') {
          error(
            `[link-layout] 项目目录预检失败: project=${context.projectHash}, ` +
            `linkedPath=${context.linkedPath}, local=${target}, generalState=${generalInspection.state}, ` +
            `platformState=${platformInspection.state}, reason=${platformInspection.reason ?? 'unmanaged-content'}, ` +
            'action=keep-project-and-stop'
          );
          throw new Error(`项目依赖路径包含未受管内容，已保留并停止 Store 布局转换: ${target}`);
        }
        action = 'create-managed-copy';
      } else if (generalInspection.state === 'other-node') {
        error(
          `[link-layout] 项目目录预检失败: project=${context.projectHash}, ` +
          `linkedPath=${context.linkedPath}, local=${target}, state=${generalInspection.state}, ` +
          'reason=ordinary-file, action=keep-project-and-stop'
        );
        throw new Error(`项目依赖路径包含未受管内容，已保留并停止 Store 布局转换: ${target}`);
      } else {
        action = 'create-managed-copy';
      }
      preparedTargets.push({ target, ...context, action, inputState });
      debug(
        `[link-layout] 项目目录预检完成: project=${context.projectHash}, ` +
        `linkedPath=${context.linkedPath}, local=${target}, source=${sharedPath}, ` +
        `inputState=${inputState}, action=${action}`
      );
    }
    for (const target of preparedTargets) {
      if (target.action === 'retain-managed-copy') continue;
      await tx.preparePathReplacement(target.target, sharedPath);
      debug(
        `[link-layout] 项目目录备份完成: project=${target.projectHash}, ` +
        `linkedPath=${target.linkedPath}, local=${target.target}, inputState=${target.inputState}, ` +
        `transaction=${tx.id}, state=backed-up`
      );
    }
    for (const [projectHash, migration] of migratedProjects) {
      registry.updateProject(projectHash, migration.project);
    }
    await registry.validateStoreLayoutConversionReferences(
      dependency.libName,
      dependency.commit,
      oldEntries,
      [...migratedProjects.keys()]
    );

    const conversion = await new StoreImportService(registry, storePath)
      .convertPlatformLayoutToGeneral(
        {
          libDir: downloadResult.libDir,
          libName: dependency.libName,
          commit: dependency.commit,
          branch: dependency.branch,
          url: dependency.url,
          sourceKind: 'download',
          allowLegacyIntegrityUpgrade: true,
        },
        [...migratedProjects.keys()]
      );
    completedConversions.push(conversion);

    for (const target of preparedTargets) {
      if (target.action === 'retain-managed-copy') continue;
      await linker.linkGeneral(target.target, conversion.sharedPath);
      debug(
        `[link-layout] 项目副本创建完成: project=${target.projectHash}, ` +
        `linkedPath=${target.linkedPath}, local=${target.target}, source=${conversion.sharedPath}, ` +
        `inputState=${target.inputState}, output=managed-copy`
      );
    }

    const importedNestedKeys = nestedStoreKeys(registry, conversion.nestedLibraries);
    for (const [projectHash, migration] of migratedProjects) {
      const project = registry.getProject(projectHash)!;
      const implicitReferences = addImplicitKeysForOwners(
        project.implicitStoreReferences ?? [],
        migration.owners,
        importedNestedKeys
      );
      const updatedProject = {
        ...project,
        implicitStoreReferences:
          implicitReferences.length > 0 ? implicitReferences : undefined,
      };
      registry.updateProject(projectHash, updatedProject);
      const storeKeys = new Set([
        ...updatedProject.dependencies.map((item) =>
          registry.getStoreKey(item.libName, item.commit, item.platform)
        ),
        ...implicitReferences.flatMap((reference) => reference.storeKeys),
      ]);
      registry.replaceProjectReferences(projectHash, storeKeys);
      debug(
        `[link-layout] 项目登记修复完成: project=${projectHash}, ` +
        `lib=${dependency.libName}, commit=${dependency.commit}, ` +
        `links=${migration.linkedPaths.length}, nestedKeys=${importedNestedKeys.join(',') || 'none'}, ` +
        'output=general'
      );
    }
    nextCurrentImplicitReferences = addImplicitKeysForOwners(
      nextCurrentImplicitReferences,
      currentDraft.owners,
      importedNestedKeys
    );
    debug(
      `[link-layout] 全项目链接修复完成: lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, projects=${migratedProjects.size}, links=${linkTargets.size}, ` +
      `nestedKeys=${importedNestedKeys.join(',') || 'none'}, output=general`
    );
  }

  return {
    dependencies: nextCurrentDependencies,
    implicitStoreReferences: nextCurrentImplicitReferences,
    registryFilePrepared: true,
  };
}

function assertProjectRelativePath(projectRoot: string, target: string, label: string): string {
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(target);
  const relative = path.relative(root, resolved);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`${label} 超出项目目录: project=${root}, target=${resolved}`);
  }
  return resolved;
}

async function resolveProjectLayoutDependencies(
  project: ProjectInfo
): Promise<ResolvedProjectLayoutDependency[]> {
  const mainConfigPath = assertProjectRelativePath(
    project.path,
    path.resolve(project.path, project.configPath),
    '项目配置路径'
  );
  const graph = await resolveProjectDependencyGraph({
    projectRoot: project.path,
    configPath: mainConfigPath,
    platforms: project.platforms,
    selection: {
      optionalConfigs: project.optionalConfigs ?? [],
      submodules: (project.submodules ?? []).map((relativePath) => ({
        relativePath,
        optionalConfigs: project.submoduleOptionalConfigs?.[relativePath] ?? [],
      })),
    },
  });
  if (hasGraphErrors(graph)) {
    const messages = graph.diagnostics
      .filter((diagnostic) => diagnostic.severity === 'error')
      .map((diagnostic) => diagnostic.message);
    debug(
      `[link-layout] 项目声明图解析失败: project=${project.path}, config=${mainConfigPath}, ` +
        `nodes=${graph.nodes.length}, diagnostics=${graph.diagnostics.length}, ` +
        `errors=${messages.length}, action=stop-layout-conversion, messages=${messages.join(' | ')}`
    );
    throw new Error(`项目配置无法确认依赖布局: ${messages.join('; ')}`);
  }
  const results = graph.nodes.map((node) => {
    const localPath = assertProjectRelativePath(
      project.path,
      path.resolve(project.path, node.linkedPath),
      '项目依赖路径'
    );
    return {
      dependency: node.dependency,
      linkedPath: path.relative(project.path, localPath),
      scope: node.scope,
      platforms: node.effectiveLinkPlatforms,
      vars: structuredClone(node.effectiveVars),
      requestIdentity: dependencyRequestIdentity(
        node.dependency,
        node.effectiveVars
      ),
      source: `${node.source}:${node.configPath}`,
    };
  });
  debug(
    `[link-layout] 项目声明图解析完成: project=${project.path}, config=${mainConfigPath}, ` +
      `nodes=${graph.nodes.length}, diagnostics=${graph.diagnostics.length}, output=${results.length}`
  );
  return results;
}

function candidateMatchesOwner(
  candidate: ResolvedProjectLayoutDependency,
  owner: NonNullable<ImplicitStoreReference['owner']>
): boolean {
  return candidate.dependency.libName === owner.libName &&
    candidate.dependency.commit === owner.commit &&
    candidate.linkedPath === owner.linkedPath &&
    candidate.scope === owner.scope;
}

async function migrateProjectLayoutToPlatforms(
  project: ProjectInfo,
  request: PendingPlatformLayoutConversion,
  generalStoreKey: string,
  registry: ReturnType<typeof getRegistry>
): Promise<MigratedPlatformProjectLayout> {
  const candidates = await resolveProjectLayoutDependencies(project);
  const matchingDependencies = project.dependencies.filter(
    (dependency) =>
      dependency.libName === request.dependency.libName &&
      dependency.commit === request.dependency.commit &&
      dependency.platform === GENERAL_PLATFORM
  );
  const owners = new Map<string, NonNullable<ImplicitStoreReference['owner']>>();
  const requiredPlatforms = new Set<string>();
  const linkTargets = new Map<string, string[]>();
  const replacementDependencies: DependencyRef[] = [];
  const hadMatchingImplicitReference = (project.implicitStoreReferences ?? []).some(
    (reference) => reference.storeKeys.includes(generalStoreKey)
  );

  const resolveOwner = (
    owner: NonNullable<ImplicitStoreReference['owner']>,
    requireMatchingDownloadIdentity: boolean
  ) => {
    const matches = candidates.filter((candidate) => candidateMatchesOwner(candidate, owner));
    if (matches.length === 0) {
      throw new Error(
        `项目配置无法确认依赖平台: project=${project.path}, ` +
        `owner=${owner.libName}@${owner.commit}:${owner.linkedPath}`
      );
    }
    for (const candidate of matches) {
      if (!requireMatchingDownloadIdentity) continue;
      if (candidate.requestIdentity !== request.requestIdentity) {
        throw new Error(
          `项目依赖下载配置与转换来源不一致: project=${project.path}, ` +
          `lib=${request.dependency.libName}, commit=${request.dependency.commit}, ` +
          `source=${candidate.source}`
        );
      }
    }
    const platforms = [...new Set(matches.flatMap((candidate) => candidate.platforms))].sort();
    if (platforms.length === 0) {
      throw new Error(`项目依赖没有可确认的平台: project=${project.path}, linkedPath=${owner.linkedPath}`);
    }
    for (const platform of platforms) requiredPlatforms.add(platform);
    owners.set(referenceOwnerKey(owner), owner);
    return platforms;
  };

  for (const dependency of matchingDependencies) {
    const owner = {
      libName: dependency.libName,
      commit: dependency.commit,
      linkedPath: dependency.linkedPath,
      scope: dependency.scope,
    };
    const platforms = resolveOwner(owner, true);
    linkTargets.set(dependency.linkedPath, platforms);
    replacementDependencies.push(...platforms.map((platform) => ({ ...dependency, platform })));
  }

  const implicitStoreReferences = (project.implicitStoreReferences ?? []).map((reference) => {
    if (!reference.storeKeys.includes(generalStoreKey)) return structuredClone(reference);
    if (!reference.owner) {
      throw new Error(
        `项目 General 隐式引用缺少来源: project=${project.path}, ` +
        `lib=${request.dependency.libName}, commit=${request.dependency.commit}`
      );
    }
    const platforms = resolveOwner(
      reference.owner,
      reference.owner.libName === request.dependency.libName &&
        reference.owner.commit === request.dependency.commit
    );
    const replacementKeys = platforms.map((platform) => registry.getStoreKey(
      request.dependency.libName,
      request.dependency.commit,
      platform
    ));
    return {
      owner: structuredClone(reference.owner),
      storeKeys: [...new Set(reference.storeKeys.flatMap((key) =>
        key === generalStoreKey ? replacementKeys : [key]
      ))],
    };
  });

  if (matchingDependencies.length === 0 && !hadMatchingImplicitReference) {
    throw new Error(
      `项目登记没有可迁移的 General 引用: project=${project.path}, ` +
      `lib=${request.dependency.libName}, commit=${request.dependency.commit}`
    );
  }

  return {
    project: {
      ...project,
      dependencies: deduplicateDependencyRefs([
        ...project.dependencies.filter((dependency) =>
          dependency.libName !== request.dependency.libName ||
          dependency.commit !== request.dependency.commit ||
          dependency.platform !== GENERAL_PLATFORM
        ),
        ...replacementDependencies,
      ]),
      implicitStoreReferences:
        implicitStoreReferences.length > 0 ? implicitStoreReferences : undefined,
    },
    linkTargets,
    owners: [...owners.values()],
    requiredPlatforms: [...requiredPlatforms].sort(),
  };
}

async function applyPendingPlatformLayoutConversions(
  queue: PlatformLayoutConversionQueue,
  registry: ReturnType<typeof getRegistry>,
  tx: Transaction,
  currentProjectHash: string,
  currentProject: ProjectInfo,
  storePath: string,
  completedConversions: StoreLayoutConversionResult[],
  registryFileAlreadyPrepared: boolean
): Promise<AppliedPlatformLayoutConversions> {
  const requests = queue.list();
  if (requests.length === 0) {
    return {
      dependencies: currentProject.dependencies,
      implicitStoreReferences: currentProject.implicitStoreReferences ?? [],
      registryFilePrepared: registryFileAlreadyPrepared,
    };
  }

  if (!registryFileAlreadyPrepared) {
    await tx.prepareFileSnapshot(getRegistryPath(), 'registry-save');
  }
  let nextCurrentProject = structuredClone(currentProject);
  for (const request of requests) {
    const generalStoreKey = registry.getStoreKey(
      request.dependency.libName,
      request.dependency.commit,
      GENERAL_PLATFORM
    );
    const generalEntry = registry.getStore(generalStoreKey);
    if (!generalEntry || !hasSingleGeneralStoreLayout(registry, request.dependency)) {
      throw new Error(
        `Store 不再是单一 General 布局，拒绝平台转换: ` +
        `${request.dependency.libName}@${request.dependency.commit}`
      );
    }
    const referencedHashes = new Set(generalEntry.usedBy);
    for (const project of registry.listProjects()) {
      if (
        project.dependencies.some((dependency) =>
          dependency.libName === request.dependency.libName &&
          dependency.commit === request.dependency.commit &&
          dependency.platform === GENERAL_PLATFORM
        ) ||
        project.implicitStoreReferences?.some((reference) =>
          reference.storeKeys.includes(generalStoreKey)
        )
      ) referencedHashes.add(registry.hashPath(project.path));
    }

    const migrations = new Map<string, MigratedPlatformProjectLayout>();
    for (const projectHash of [...referencedHashes].sort()) {
      const project = registry.getProject(projectHash);
      if (!project) {
        throw new Error(`Store General 引用了不存在的项目登记: project=${projectHash}`);
      }
      const migration = await migrateProjectLayoutToPlatforms(
        project,
        request,
        generalStoreKey,
        registry
      );
      migrations.set(projectHash, migration);
      debug(
        `[link-platform-layout] 项目平台解析完成: project=${projectHash}, ` +
        `lib=${request.dependency.libName}, commit=${request.dependency.commit}, ` +
        `platforms=${migration.requiredPlatforms.join(',')}, links=${migration.linkTargets.size}`
      );
    }
    const currentMigration = await migrateProjectLayoutToPlatforms(
      nextCurrentProject,
      request,
      generalStoreKey,
      registry
    );
    nextCurrentProject = currentMigration.project;

    const requiredPlatforms = [...new Set([
      ...[...migrations.values()].flatMap((migration) => migration.requiredPlatforms),
      ...currentMigration.requiredPlatforms,
    ])].sort();
    let missingPlatforms = requiredPlatforms.filter(
      (platform) => !request.platforms.includes(platform)
    );
    if (missingPlatforms.length > 0) {
      info(
        `${request.dependency.libName} 还需历史项目平台 ` +
        `[${missingPlatforms.join(', ')}]，正在补充转换下载...`
      );
      debug(
        `[link-platform-layout] 历史项目平台补充下载开始: lib=${request.dependency.libName}, ` +
        `commit=${request.dependency.commit}, requested=${requiredPlatforms.join(',')}, ` +
        `current=${request.platforms.join(',')}, missing=${missingPlatforms.join(',')}, ` +
        `sparse=${JSON.stringify(request.dependency.sparse ?? null)}, ` +
        `vars=${JSON.stringify(request.vars)}, ` +
        `gitLightweightDownload=${request.useGitLightweightDownload}`
      );
      const expandedDownload = await downloadThroughCoordinator({
        url: request.dependency.url,
        commit: request.dependency.commit,
        branch: request.dependency.branch,
        libName: request.dependency.libName,
        platforms: requiredPlatforms,
        sparse: request.dependency.sparse,
        vars: request.vars,
        useGitLightweightDownload: request.useGitLightweightDownload,
      }, 'layout-expansion', 'layout-expansion');
      const expandedPlatforms = [...new Set(expandedDownload.platformDirs)].sort();
      missingPlatforms = requiredPlatforms.filter(
        (platform) => !expandedPlatforms.includes(platform)
      );
      if (missingPlatforms.length > 0) {
        await cleanupDownloadTempDir(expandedDownload.tempDir, {
          libName: request.dependency.libName,
          commit: request.dependency.commit,
          stage: 'platform-layout-conversion-expanded-download-incomplete',
        });
        error(
          `[link-platform-layout] 历史项目平台补充下载不完整: lib=${request.dependency.libName}, ` +
          `commit=${request.dependency.commit}, requested=${requiredPlatforms.join(',')}, ` +
          `returned=${expandedPlatforms.join(',') || 'none'}, missing=${missingPlatforms.join(',')}, ` +
          'action=keep-general-and-stop'
        );
        throw new Error(
          `平台布局转换下载结果不足: lib=${request.dependency.libName}, ` +
          `commit=${request.dependency.commit}, missing=${missingPlatforms.join(',')}`
        );
      }
      await queue.replaceDownloadResult(
        request,
        expandedDownload,
        expandedPlatforms,
        'historical-project-platform-download'
      );
      debug(
        `[link-platform-layout] 历史项目平台补充下载完成: lib=${request.dependency.libName}, ` +
        `commit=${request.dependency.commit}, requested=${requiredPlatforms.join(',')}, ` +
        `returned=${expandedPlatforms.join(',')}, output=complete-platform-source`
      );
    }

    const oldSharedPath = path.join(
      storePath,
      request.dependency.libName,
      request.dependency.commit,
      SHARED_PLATFORM
    );
    const storeCommitPath = path.dirname(oldSharedPath);
    await tx.allowProjectRoots([
      ...[...migrations.values()].map((migration) => migration.project.path),
      nextCurrentProject.path,
    ]);
    const projectTargets = new Map<string, { projectHash: string; platforms: string[] }>();
    for (const [projectHash, migration] of migrations) {
      for (const [linkedPath, platforms] of migration.linkTargets) {
        projectTargets.set(resolveProjectDependencyPath(migration.project.path, linkedPath), {
          projectHash,
          platforms,
        });
      }
    }
    for (const [linkedPath, platforms] of currentMigration.linkTargets) {
      projectTargets.set(resolveProjectDependencyPath(nextCurrentProject.path, linkedPath), {
        projectHash: currentProjectHash,
        platforms,
      });
    }

    debug(
      `[link-platform-layout] 全项目目录预检开始: lib=${request.dependency.libName}, ` +
      `commit=${request.dependency.commit}, stages=${request.stages.join(',')}, ` +
      `projects=${[...migrations.keys()].join(',') || 'none'}, links=${projectTargets.size}, ` +
      `source=${request.downloadResult.libDir}, platforms=${requiredPlatforms.join(',')}`
    );
    for (const [target, context] of projectTargets) {
      const inspection = await inspectGeneralProjectDirectory(target, oldSharedPath);
      if (
        inspection.state !== 'managed-copy' &&
        inspection.state !== 'legacy-store-link' &&
        inspection.state !== 'missing'
      ) {
        error(
          `[link-platform-layout] 项目目录预检失败: project=${context.projectHash}, ` +
          `local=${target}, state=${inspection.state}, ` +
          `actualSource=${inspection.actualSourcePath ?? 'none'}, action=keep-general-and-stop`
        );
        throw new Error(`项目依赖路径包含未受管内容，已保留并停止平台布局转换: ${target}`);
      }
      await tx.preparePathReplacement(target, oldSharedPath);
      debug(
        `[link-platform-layout] 项目目录备份完成: project=${context.projectHash}, ` +
        `local=${target}, inputState=${inspection.state}, transaction=${tx.id}`
      );
    }

    for (const [projectHash, migration] of migrations) {
      registry.updateProject(projectHash, migration.project);
    }
    debug(
      `[link-platform-layout] 调用 Store 转换: lib=${request.dependency.libName}, ` +
      `commit=${request.dependency.commit}, platforms=${requiredPlatforms.join(',')}, ` +
      `migratedProjects=${[...migrations.keys()].join(',') || 'none'}`
    );
    const conversion = await new StoreImportService(registry, storePath)
      .convertGeneralLayoutToPlatforms({
        libDir: request.downloadResult.libDir,
        platforms: requiredPlatforms,
        libName: request.dependency.libName,
        commit: request.dependency.commit,
        branch: request.dependency.branch,
        url: request.dependency.url,
        sourceKind: 'download',
        allowLegacyIntegrityUpgrade: true,
      }, [...migrations.keys()]);
    completedConversions.push(conversion);

    for (const [target, context] of projectTargets) {
      await linker.linkLib(target, storeCommitPath, context.platforms);
      debug(
        `[link-platform-layout] 项目平台链接创建完成: project=${context.projectHash}, ` +
        `local=${target}, platforms=${context.platforms.join(',')}, output=managed-platform-container`
      );
    }

    const importedNestedKeys = nestedStoreKeys(registry, conversion.nestedLibraries);
    for (const [projectHash, migration] of migrations) {
      const project = registry.getProject(projectHash)!;
      const references = importedNestedKeys.length > 0
        ? addImplicitKeysForOwners(
            project.implicitStoreReferences ?? [],
            migration.owners,
            importedNestedKeys
          )
        : project.implicitStoreReferences ?? [];
      const updatedProject = {
        ...project,
        implicitStoreReferences: references.length > 0 ? references : undefined,
      };
      registry.updateProject(projectHash, updatedProject);
      const storeKeys = new Set([
        ...updatedProject.dependencies.map((dependency) => registry.getStoreKey(
          dependency.libName,
          dependency.commit,
          dependency.platform
        )),
        ...references.flatMap((reference) => reference.storeKeys),
      ]);
      const referenceUpdate = registry.replaceProjectReferences(projectHash, storeKeys);
      debug(
        `[link-platform-layout] 项目登记提交完成: project=${projectHash}, ` +
        `lib=${request.dependency.libName}, commit=${request.dependency.commit}, ` +
        `added=${referenceUpdate.added.join(',') || 'none'}, ` +
        `removed=${referenceUpdate.removed.join(',') || 'none'}, ` +
        `retained=${referenceUpdate.retained.join(',') || 'none'}`
      );
    }
    if (importedNestedKeys.length > 0) {
      nextCurrentProject.implicitStoreReferences = addImplicitKeysForOwners(
        nextCurrentProject.implicitStoreReferences ?? [],
        currentMigration.owners,
        importedNestedKeys
      );
    }
    debug(
      `[link-platform-layout] 全项目平台转换完成: lib=${request.dependency.libName}, ` +
      `commit=${request.dependency.commit}, projects=${migrations.size}, ` +
      `links=${projectTargets.size}, platforms=${requiredPlatforms.join(',')}, output=platform-layout`
    );
  }

  return {
    dependencies: nextCurrentProject.dependencies,
    implicitStoreReferences: nextCurrentProject.implicitStoreReferences ?? [],
    registryFilePrepared: true,
  };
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
  };
}

async function verifyGeneralStoreState(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>
): Promise<{ valid: boolean; repairRequired: boolean; corrupted: boolean; legacy: boolean }> {
  const result = await verifyExistingPlatforms(
    dependency.libName,
    dependency.commit,
    [GENERAL_PLATFORM]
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
  const unknown = findUnknownIntegrityStores(
    getRegistry(),
    dependency.libName,
    dependency.commit
  );
  if (unknown.length === 0) return;

  const entries = unknown
    .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
    .join(',');
  error(
    `[link-integrity] 未知完整性版本阻止 Store 处理: stage=${stage}, ` +
    `lib=${dependency.libName}, commit=${dependency.commit}, entries=${entries}, ` +
    'action=stop-before-repair'
  );
  throw new Error(
    `Store ${dependency.libName}@${dependency.commit.slice(0, 7)} 存在未知完整性版本: ${entries}`
  );
}

async function prepareGeneralStoreRepair(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  repairRequiredPlatforms: string[],
  upgradeLegacy = true,
  verifiedState?: Awaited<ReturnType<typeof verifyGeneralStoreState>>
): Promise<boolean> {
  const generalState = verifiedState ?? await verifyGeneralStoreState(dependency);
  if (generalState.legacy) {
    if (!upgradeLegacy) return false;
    if (!repairRequiredPlatforms.includes(GENERAL_PLATFORM)) {
      repairRequiredPlatforms.push(GENERAL_PLATFORM);
    }
    debug(
      `[link-integrity] General 历史记录延期替换: lib=${dependency.libName}, commit=${dependency.commit}, ` +
      'platform=general, action=download-then-replace'
    );
    return true;
  }
  if (!generalState.valid && (generalState.corrupted || generalState.repairRequired)) {
    if (!repairRequiredPlatforms.includes(GENERAL_PLATFORM)) {
      repairRequiredPlatforms.push(GENERAL_PLATFORM);
    }
    debug(
      `[link-integrity] General v2 损坏内容延期替换: lib=${dependency.libName}, commit=${dependency.commit}, ` +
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
  upgradeLegacy = true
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
  const sharedPath = path.join(storePath, dependency.libName, dependency.commit, '_shared');
  let sharedExists = true;
  try {
    await fs.access(sharedPath);
  } catch (err) {
    if (isPathMissingError(err)) {
      sharedExists = false;
    } else {
      error(
        `[link-store] shared 目录访问失败: lib=${dependency.libName}, commit=${dependency.commit}, ` +
        `path=${sharedPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
      );
      throw err;
    }
  }

  // 没有物理目录也没有登记，表示该平台库本来就不含共享内容。
  if (!sharedExists && !sharedEntry) return [];

  let result: Awaited<ReturnType<typeof verifyExistingPlatforms>>;
  if (sharedExists) {
    result = await verifyExistingPlatforms(
      dependency.libName,
      dependency.commit,
      [SHARED_PLATFORM]
    );
  } else {
    result = {
      valid: [],
      corrupted: [],
      repairRequired: [SHARED_PLATFORM],
      legacy: classifyIntegrityVersion(sharedEntry?.integrityVersion) === 'legacy'
        ? [SHARED_PLATFORM]
        : [],
    };
    debug(
      `[link-integrity] shared 登记内容缺失: lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, integrityVersion=${sharedEntry?.integrityVersion ?? 1}, ` +
      `path=${sharedPath}, action=download-then-import-without-predelete`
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
    `[link-integrity] shared 修复已安排: lib=${dependency.libName}, commit=${dependency.commit}, ` +
    `requested=${requestedPlatforms.join(',') || 'none'}, sharedExists=${sharedExists}, ` +
    `registeredVersion=${sharedEntry?.integrityVersion ?? 'missing'}, ` +
    `mode=${sharedExists ? 'atomic-replacement' : 'missing-content-import'}, ` +
    'action=download-current-platform-and-shared'
  );
  return repairPlatforms;
}

async function hasRequestedPlatformContent(
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  vars?: Record<string, string>
): Promise<boolean> {
  if (requestedPlatforms.length === 0) return false;

  const requestedTargets = [...new Set(
    requestedPlatforms.flatMap((platform) =>
      getRequestedPlatformTargets(platform, dependency.sparse, vars)
    )
  )];
  const storePath = await store.getStorePath();
  const commitPath = path.join(storePath, dependency.libName, dependency.commit);
  try {
    const entries = await fs.readdir(commitPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !requestedTargets.includes(entry.name)) continue;
      if (await store.exists(dependency.libName, dependency.commit, entry.name)) {
        return true;
      }
    }
  } catch (err) {
    if (!isPathMissingError(err)) {
      error(
        `[link-store] 请求平台目录读取失败: lib=${dependency.libName}, commit=${dependency.commit}, ` +
        `path=${commitPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
      );
      throw err;
    }
  }
  return false;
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
  downloadResult: codepac.DownloadResult,
  stage: string,
  vars?: Record<string, string>
): Promise<GeneralDownloadCompatibility> {
  const registry = getRegistry();
  const registeredConcretePlatforms = registry
    .getLibraryStoreKeys(dependency.libName, dependency.commit)
    .map((key) => registry.getStore(key))
    .filter(
      (entry): entry is StoreEntry =>
        entry !== undefined &&
        entry.platform !== GENERAL_PLATFORM &&
        entry.platform !== SHARED_PLATFORM
    )
    .map((entry) => entry.platform);

  const storePath = await store.getStorePath();
  const commitPath = path.join(storePath, dependency.libName, dependency.commit);
  let physicalConcretePlatforms: string[] = [];
  try {
    physicalConcretePlatforms = (await fs.readdir(commitPath, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && KNOWN_PLATFORM_VALUES.includes(entry.name))
      .map((entry) => entry.name);
  } catch (err) {
    if (!isPathMissingError(err)) throw err;
  }

  if (registeredConcretePlatforms.length === 0 && physicalConcretePlatforms.length === 0) {
    debug(
      `[link-download] 下载类型判定: stage=${stage}, lib=${dependency.libName}, ` +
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
  const missingPhysical: string[] = [];
  for (const platform of registeredConcretePlatforms) {
    if (!(await store.exists(dependency.libName, dependency.commit, platform))) {
      missingPhysical.push(platform);
    }
  }
  const reusableState = resolveRequestedPlatformsByActual(
    requestedPlatforms,
    dependency.sparse,
    registeredConcretePlatforms.filter((platform) => !missingPhysical.includes(platform)),
    vars
  );
  const temporaryPlatforms = [...new Set(registeredConcretePlatforms)];
  if (
    unregisteredPhysical.length === 0 &&
    missingPhysical.length === 0 &&
    temporaryPlatforms.length > 0
  ) {
    debug(
      `[link-download] 下载类型冲突待转换: stage=${stage}, lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
      `downloadedPlatforms=${downloadResult.platformDirs.join(',') || 'none'}, ` +
      `allPlatformDirs=${downloadResult.allPlatformDirs.join(',') || 'none'}, ` +
      `sharedFiles=${downloadResult.sharedFiles.length}, ` +
      `registeredPlatforms=${registeredConcretePlatforms.join(',')}, ` +
      `physicalPlatforms=${physicalConcretePlatforms.join(',') || 'none'}, ` +
      `result=convert-platform-layout, temporaryPlatforms=${temporaryPlatforms.join(',')}, ` +
      `temporarilyUnsatisfied=${reusableState.missingRequested.join(',') || 'none'}, ` +
      'storeMutation=pending, registryMutation=pending'
    );
    return { mode: 'convert-platform-layout', platforms: temporaryPlatforms };
  }

  error(
    `[link-download] 下载类型冲突无法恢复: stage=${stage}, lib=${dependency.libName}, ` +
    `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
    `downloadedPlatforms=${downloadResult.platformDirs.join(',') || 'none'}, ` +
    `allPlatformDirs=${downloadResult.allPlatformDirs.join(',') || 'none'}, ` +
    `registeredPlatforms=${registeredConcretePlatforms.join(',')}, ` +
    `physicalPlatforms=${physicalConcretePlatforms.join(',') || 'none'}, ` +
    `unregisteredPhysical=${unregisteredPhysical.join(',') || 'none'}, ` +
    `missingPhysical=${missingPhysical.join(',') || 'none'}, ` +
    `missingRequested=${reusableState.missingRequested.join(',') || 'none'}, ` +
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
}

async function resolveRequestedStoreState(
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  vars?: Record<string, string>
): Promise<RequestedPlatformStoreState> {
  const resolvedExisting: string[] = [];
  const stalePlatforms: string[] = [];
  const candidatePlatforms = [...new Set(
    requestedPlatforms.flatMap((platform) =>
      getRequestedPlatformTargets(platform, dependency.sparse, vars)
    )
  )];

  for (const platform of candidatePlatforms) {
    if (await store.exists(dependency.libName, dependency.commit, platform)) {
      resolvedExisting.push(platform);
    } else {
      const registry = getRegistry();
      const storeKey = registry.getStoreKey(dependency.libName, dependency.commit, platform);
      if (registry.getStore(storeKey)) {
        stalePlatforms.push(platform);
      }
    }
  }
  if (stalePlatforms.length > 0) {
    debug(
      `[link-store-state] 已登记平台缺少可用物理内容: lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, platforms=${stalePlatforms.join(',')}, ` +
      'action=keep-registry-until-import-commit'
    );
  }

  const result = resolveRequestedPlatformsByActual(
    requestedPlatforms,
    dependency.sparse,
    resolvedExisting,
    vars
  );
  result.registeredMissing = stalePlatforms;
  debug(
    `[link-store-state] ${dependency.libName}@${dependency.commit.slice(0, 7)} 请求平台=${requestedPlatforms.join(', ') || '空'}, Store候选=${candidatePlatforms.join(', ') || '空'}, 实际存在=${result.actualExisting.join(', ') || '无'}, 登记存在但物理缺失=${result.registeredMissing.join(', ') || '无'}, 满足请求=${result.satisfiedRequested.join(', ') || '无'}, 缺失请求=${result.missingRequested.join(', ') || '无'}`
  );
  return result;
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
  requestedPlatforms: string[] = [],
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

  if (requestedPlatforms.length > 0) {
    const requestedState = await resolveRequestedStoreState(
      dependency,
      requestedPlatforms,
      vars
    );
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
        const rebuilt = registry.syncLibraryFromStores(library);
        debug(
          `[link-store-state] 已按 StoreEntry 协调库级登记: lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, actual=${requestedState.actualExisting.join(',')}, ` +
          `registered=${registeredExisting.join(',')}, outputPlatforms=${rebuilt.platforms.join(',')}, ` +
          `outputIsGeneral=${rebuilt.isGeneral}, outputSize=${rebuilt.size}`
        );
      } else if (library?.isGeneral === true) {
        debug(
          `[link-store-state] 平台物理内容尚无 StoreEntry，延期协调库级登记: ` +
          `lib=${dependency.libName}, commit=${dependency.commit}, ` +
          `actual=${requestedState.actualExisting.join(',')}, registered=none, ` +
          'action=wait-for-store-import'
        );
      }
      return false;
    }
  }

  if (requestedPlatforms.length > 0 && library?.isGeneral === true) {
    if (await hasRequestedPlatformContent(dependency, requestedPlatforms, vars)) {
      return false;
    }
  }

  if (requestedPlatforms.length > 0 && hasPlatformSparse) {
    return false;
  }

  if (hasPlatformLibraryHistory) {
    return false;
  }

  if (typeof library?.isGeneral === 'boolean') {
    if (library.isGeneral) {
      const generalState = await verifyGeneralStoreState(dependency);
      if (generalState.legacy) {
        const actualGeneral = await store.isGeneralLib(dependency.libName, dependency.commit);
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

      const actualGeneral = await store.isGeneralLib(dependency.libName, dependency.commit);
      return actualGeneral;
    }

    return store.isGeneralLib(dependency.libName, dependency.commit);
  }

  return store.isGeneralLib(dependency.libName, dependency.commit);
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

async function linkPlatformDirectory(
  tx: Transaction,
  localPath: string,
  storeCommitPath: string,
  platforms: string[]
): Promise<void> {
  await tx.preparePathReplacement(localPath, storeCommitPath);
  await linker.linkLib(localPath, storeCommitPath, platforms);
}

async function linkGeneralDirectory(
  tx: Transaction,
  localPath: string,
  storeSharedPath: string,
  options: { replaceAbsorbedDirectory?: boolean } = {}
): Promise<void> {
  const inspection = await inspectGeneralProjectDirectory(localPath, storeSharedPath);
  debug(
    `[link-general] 项目目录准备: transaction=${tx.id}, local=${localPath}, ` +
      `source=${storeSharedPath}, state=${inspection.state}, ` +
      `actualSource=${inspection.actualSourcePath ?? 'none'}`
  );
  if (inspection.state === 'managed-copy') {
    debug(
      `[link-general] 项目目录保持不变: transaction=${tx.id}, local=${localPath}, ` +
        `source=${storeSharedPath}, output=managed-copy`
    );
    return;
  }
  if (
    (inspection.state === 'physical-directory' || inspection.state === 'other-node') &&
    !options.replaceAbsorbedDirectory
  ) {
    error(
      `[link-general] 项目目录冲突: transaction=${tx.id}, local=${localPath}, ` +
        `source=${storeSharedPath}, state=${inspection.state}, action=keep-and-stop`
    );
    throw new Error(`项目依赖路径包含未受管内容，已保留并停止 General 链接: ${localPath}`);
  }
  if (inspection.state === 'other-node') {
    throw new Error(`本地吸收结果不是目录，拒绝创建 General 项目副本: ${localPath}`);
  }
  await tx.preparePathReplacement(localPath, storeSharedPath);
  await linker.linkGeneral(localPath, storeSharedPath);
  debug(
    `[link-general] 项目目录创建完成: transaction=${tx.id}, local=${localPath}, ` +
      `source=${storeSharedPath}, previousState=${inspection.state}, output=managed-copy`
  );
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
    registry, tx, projectRoot, storePath,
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

      const { checkboxWithCancel, PROMPT_CANCELLED } = await import('../utils/prompt.js');
      const allAvailable = [...platforms, ...extraPlatforms];

      const selectedPlatforms = await checkboxWithCancel({
        message: '选择要链接的平台 (未选择的将被删除):',
        choices: allAvailable.map(p => ({
          name: p, value: p, checked: platforms.includes(p),
        })),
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
          const { missingRequested } = await resolveRequestedStoreState(dependency, requestedPlatforms, configVars);
          if (missingRequested.length === 0) {
            continue;
          }
          needDownloadItems.push({
            libName: dependency.libName, commit: dependency.commit, reason: '缺失',
          });
        }
      } else if (status === DependencyStatus.ABSORB) {
        const { missingRequested: missing } = await resolveRequestedStoreState(
          dependency, requestedPlatforms, configVars
        );
        if (missing.length > 0) {
          needDownloadItems.push({
            libName: dependency.libName, commit: dependency.commit,
            reason: `补充平台 [${missing.join(', ')}]`,
          });
        }
      } else if (status === DependencyStatus.LINK_NEW) {
        const { missingRequested: missing } = await resolveRequestedStoreState(
          dependency, requestedPlatforms, configVars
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

      const { confirmAction, PROMPT_CANCELLED } = await import('../utils/prompt.js');
      const confirmed = await confirmAction(
        `是否下载以上 ${needDownloadItems.length} 个库?`, true
      );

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
          const isLinkedGeneral = await resolveLibraryGeneralState(dependency, requestedPlatforms, configVars);
          const linkedInitialPlatforms = isLinkedGeneral
            ? [GENERAL_PLATFORM]
            : (await resolveRequestedStoreState(
                dependency,
                requestedPlatforms,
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
              allowLegacyIntegrityUpgrade
            );
          }
          let linkedSupplementedPlatforms: string[] = [];
          if (!isLinkedGeneral) {
            const supplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                allowDownload: download && !dryRun,
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
                generalLayoutConversions,
                platformLayoutConversions,
              }
            );
            await registerNestedLibraryReferences(
              supplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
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
            dependency, requestedPlatforms, configVars
          );
          clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
          assertStoreRegistryState(
            registry,
            dependency.libName,
            dependency.commit,
            isLinkedGeneral ? [GENERAL_PLATFORM] : linkedExisting,
            isLinkedGeneral
          );
          if (linkedSupplementedPlatforms.length > 0) {
            const linkedCommitPath = path.join(storePath, dependency.libName, dependency.commit);
            await linkPlatformDirectory(tx, localPath, linkedCommitPath, linkedExisting);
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
          const isRelinkGeneral = await resolveLibraryGeneralState(dependency, requestedPlatforms, configVars);
          const relinkInitialPlatforms = isRelinkGeneral
            ? [GENERAL_PLATFORM]
            : (await resolveRequestedStoreState(
                dependency,
                requestedPlatforms,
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
              allowLegacyIntegrityUpgrade
            );
          }

          if (isRelinkGeneral) {
            const sharedPath = path.join(relinkCommitPath, '_shared');
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              [GENERAL_PLATFORM],
              true
            );
            await linkGeneralDirectory(tx, localPath, sharedPath);
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，重建链接`);
          } else {
            const relinkSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                allowDownload: download && !dryRun,
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
                generalLayoutConversions,
                platformLayoutConversions,
              }
            );
            await registerNestedLibraryReferences(
              relinkSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
            );
            if (relinkSupplementResult.pendingPlatformConversion) {
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              break;
            }

            const {
              actualExisting: relinkExisting,
              satisfiedRequested,
            } = await resolveRequestedStoreState(dependency, requestedPlatforms, configVars);
            clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);

            if (relinkExisting.length === 0) {
              const { KNOWN_PLATFORM_VALUES } = await import('../core/platform.js');
              const relinkCommitEntries = await fs.readdir(relinkCommitPath, { withFileTypes: true });
              const relinkAvailablePlatforms = relinkCommitEntries
                .filter(e => e.isDirectory() && e.name !== '_shared' && KNOWN_PLATFORM_VALUES.includes(e.name))
                .map(e => e.name);
              warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 已按规则跳过平台 [${platforms.join('/')}], 可用平台 [${relinkAvailablePlatforms.join(', ')}]`);
              const relinkLibKey = registry.getLibraryKey(
                dependency.libName,
                dependency.commit
              );
              const unavailable = registry.getLibrary(relinkLibKey)?.unavailablePlatforms ?? [];
              const missingRequested = resolveRequestedPlatformsByActual(
                requestedPlatforms,
                dependency.sparse,
                relinkAvailablePlatforms,
                configVars
              ).missingRequested;
              upsertLibraryAvailability(dependency, [...unavailable, ...missingRequested]);
              break;
            }

            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              relinkExisting,
              false
            );
            await linkPlatformDirectory(tx, localPath, relinkCommitPath, relinkExisting);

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
          const isReplaceGeneral = await resolveLibraryGeneralState(dependency, requestedPlatforms, configVars);
          const replaceInitialPlatforms = isReplaceGeneral
            ? [GENERAL_PLATFORM]
            : (await resolveRequestedStoreState(
                dependency,
                requestedPlatforms,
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
              allowLegacyIntegrityUpgrade
            );
          }

          if (isReplaceGeneral) {
            const sharedPath = path.join(replaceCommitPath, '_shared');
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              [GENERAL_PLATFORM],
              true
            );
            await linkGeneralDirectory(tx, localPath, sharedPath);
            savedBytes += replaceSize;
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，创建链接`);
          } else {
            const replaceSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                allowDownload: download && !dryRun,
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
                generalLayoutConversions,
                platformLayoutConversions,
              }
            );
            await registerNestedLibraryReferences(
              replaceSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
            );
            if (replaceSupplementResult.pendingPlatformConversion) {
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              break;
            }

            const {
              actualExisting: replaceExisting,
              satisfiedRequested,
            } = await resolveRequestedStoreState(dependency, requestedPlatforms, configVars);
            clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);

            if (replaceExisting.length === 0) {
              const { KNOWN_PLATFORM_VALUES } = await import('../core/platform.js');
              const replaceCommitEntries = await fs.readdir(replaceCommitPath, { withFileTypes: true });
              const replaceAvailablePlatforms = replaceCommitEntries
                .filter(e => e.isDirectory() && e.name !== '_shared' && KNOWN_PLATFORM_VALUES.includes(e.name))
                .map(e => e.name);
              warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 已按规则跳过平台 [${platforms.join('/')}], 可用平台 [${replaceAvailablePlatforms.join(', ')}]`);
              const replaceLibKey = registry.getLibraryKey(
                dependency.libName,
                dependency.commit
              );
              const unavailable = registry.getLibrary(replaceLibKey)?.unavailablePlatforms ?? [];
              const missingRequested = resolveRequestedPlatformsByActual(
                requestedPlatforms,
                dependency.sparse,
                replaceAvailablePlatforms,
                configVars
              ).missingRequested;
              upsertLibraryAvailability(dependency, [...unavailable, ...missingRequested]);
              break;
            }

            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              replaceExisting,
              false
            );
            await linkPlatformDirectory(tx, localPath, replaceCommitPath, replaceExisting);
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
            const importService = new StoreImportService(registry, storePath);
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
              const generalResult = await importService.importGeneral({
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
              absorbResult = await importService.importLibrary({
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
            implicitOwner
          );

          let absorbLinkPlatforms = [...Object.keys(absorbResult.platformPaths), ...absorbResult.skippedPlatforms];

          if (absorbLinkPlatforms.length > 0) {
            const absorbSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                allowDownload: download && !dryRun,
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
                generalLayoutConversions,
                platformLayoutConversions,
              }
            );
            await registerNestedLibraryReferences(
              absorbSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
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
              false
            );
            await linkPlatformDirectory(tx, localPath, storeCommitPath, absorbLinkPlatforms);

            if (absorbSupplementResult.downloaded.length > 0) {
              hint(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 本地已有，移入 Store 并补充平台 [${absorbLinkPlatforms.join(', ')}]`);
            } else {
              hint(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 本地已有，移入 Store [${absorbLinkPlatforms.join(', ')}]`);
            }
          } else {
            const sharedPath = path.join(storeCommitPath, '_shared');
            try {
              await fs.access(sharedPath);
            } catch (err) {
              if (!isPathMissingError(err)) throw err;
              warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 本地目录不含任何内容，跳过`);
              break;
            }
            const sharedEntries = await fs.readdir(sharedPath);
            if (sharedEntries.length === 0) {
              warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - _shared 目录为空，请重新下载源文件后再 link`);
              break;
            }
            const { GENERAL_PLATFORM } = await import('../core/platform.js');
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              [GENERAL_PLATFORM],
              true
            );
            await linkGeneralDirectory(tx, localPath, sharedPath, {
              replaceAbsorbedDirectory: true,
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
            dependency, requestedPlatforms, configVars
          );
          const missing = linkNewInitialState.missingRequested;
          const linkNewInitialGeneral = await resolveLibraryGeneralState(
            dependency,
            requestedPlatforms,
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
              allowLegacyIntegrityUpgrade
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

            let downloadResult: codepac.DownloadResult;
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
                const linkNewAbsorbResult = await new StoreImportService(
                  registry,
                  storePath
                ).importLibrary({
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
                  false
                );
                await registerNestedLibraryReferences(
                  linkNewAbsorbResult.nestedLibraries,
                  implicitStoreReferences,
                  implicitOwner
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

          const {
            actualExisting: linkNewExisting,
            satisfiedRequested,
          } = await resolveRequestedStoreState(dependency, requestedPlatforms, configVars);
          clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
          const isLinkNewGeneral = await resolveLibraryGeneralState(dependency, requestedPlatforms, configVars);

          if (isLinkNewGeneral) {
            const sharedPath = path.join(linkNewCommitPath, '_shared');
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              [GENERAL_PLATFORM],
              true
            );
            await linkGeneralDirectory(tx, localPath, sharedPath);
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            if (isRepairingGeneral) {
              warn(`${dependency.libName} ${GENERAL_PLATFORM} 本地缓存不完整，已重新下载`);
            } else {
              success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，创建链接`);
            }
          } else if (linkNewExisting.length === 0) {
            const { KNOWN_PLATFORM_VALUES } = await import('../core/platform.js');
            const commitEntries = await fs.readdir(linkNewCommitPath, { withFileTypes: true });
            const availablePlatforms = commitEntries
              .filter(e => e.isDirectory() && e.name !== '_shared' && KNOWN_PLATFORM_VALUES.includes(e.name))
              .map(e => e.name);
            warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 不支持 ${platforms.join('/')} 平台 [可用: ${availablePlatforms.join(', ')}]`);
            const linkNewLibKey = registry.getLibraryKey(
              dependency.libName,
              dependency.commit
            );
            const unavailable = registry.getLibrary(linkNewLibKey)?.unavailablePlatforms ?? [];
            const missingRequested = resolveRequestedPlatformsByActual(
              requestedPlatforms,
              dependency.sparse,
              availablePlatforms,
              configVars
            ).missingRequested;
            upsertLibraryAvailability(dependency, [...unavailable, ...missingRequested]);
            break;
          } else {
            assertStoreRegistryState(
              registry,
              dependency.libName,
              dependency.commit,
              linkNewExisting,
              false
            );
            await linkPlatformDirectory(tx, localPath, linkNewCommitPath, linkNewExisting);
            success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 创建链接 [${linkNewExisting.join(', ')}]`);
          }
          break;
        }
      }

      // 本地链接集合由本次请求及 sparse 映射决定，不能使用 Store 中全部可用平台。
      const { actualExisting: desiredLocalPlatforms } = await resolveRequestedStoreState(
        dependency,
        finalLinkPlatforms,
        configVars
      );
      debug(
        `[link-registry] 本地平台清理准备: lib=${dependency.libName}, commit=${dependency.commit}, ` +
        `requested=${finalLinkPlatforms.join(',')}, desired=${desiredLocalPlatforms.join(',')}, local=${localPath}`
      );
      await linker.cleanupLocalExtraPlatforms(
        localPath,
        desiredLocalPlatforms,
        (entryPath) => tx.preparePathReplacement(entryPath, 'extra-platform-cleanup')
      );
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
                if (await linker.cleanupEmptyLocalDirectory(localPath)) {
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
                  allowLegacyIntegrityUpgrade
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
                  if (await linker.cleanupEmptyLocalDirectory(localPath)) {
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
                  false
                );
                await linkPlatformDirectory(tx, localPath, storeCommitPath, existing);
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
                if (await linker.cleanupEmptyLocalDirectory(localPath)) {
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

              let downloadResult: codepac.DownloadResult;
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
                    'parallel-download',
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
                      false
                    );
                    await linkPlatformDirectory(
                      tx,
                      localPath,
                      storeCommitPath,
                      compatibility.platforms
                    );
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
                  await new StoreImportService(registry, storePath).importGeneral({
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
                    true
                  );
                  const sharedPath = path.join(storeCommitPath, '_shared');
                  await linkGeneralDirectory(tx, localPath, sharedPath);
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
                  const downloadAbsorbResult = await new StoreImportService(
                    registry,
                    storePath
                  ).importLibrary({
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
                    false
                  );
                  await registerNestedLibraryReferences(
                    downloadAbsorbResult.nestedLibraries,
                    implicitStoreReferences,
                    implicitOwner
                  );
                }

                const linkPlatforms = [...existing, ...filteredDownloaded];
                if (linkPlatforms.length === 0) {
                  pLog.warn(
                    `${dependency.libName} 下载后没有生成请求平台 [${requestedPlatforms.join(', ')}] 的可链接产物，已拒绝创建空目录`
                  );
                  if (await linker.cleanupEmptyLocalDirectory(localPath)) {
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
                  false
                );
                await linkPlatformDirectory(tx, localPath, storeCommitPath, linkPlatforms);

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
          tx, registry, projectRoot, storePath, dryRun, download, yes,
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
    const selectedPlatforms = await selectPlatforms(rememberedPlatforms);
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
      const selected = await selectOptionalConfigs(configDiscovery.optionalConfigs, selectOptions);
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
          const selected = await selectOptionalConfigs(
            sub.optionalConfigs,
            { isTTY: true, specifiedConfigs: rememberedConfigs }
          );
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
  let projectRegistrySnapshot: ReturnType<typeof registry.snapshotState> | undefined;
  let projectRegistryStage = 'linking';
  let currentOperation = 'initialize-link-scope';
  let projectRegistryState = 'unchanged';
  let storeRecoveryState = 'not-run';
  let postCommitOperation = 'none';
  let postCommitStoreState = 'project-and-store-committed';
  const generalLayoutConversions = new GeneralLayoutConversionQueue();
  const platformLayoutConversions = new PlatformLayoutConversionQueue();
  const completedLayoutConversions: StoreLayoutConversionResult[] = [];
  let registryFilePrepared = false;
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
      registry, tx,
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
          registry, tx,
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
        registry, tx,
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
    projectRegistrySnapshot = registry.snapshotPersistedState();
    projectRegistryStage = 'preparing-registry-transaction';
    currentOperation = 'prepare-project-registry-snapshot';
    await tx.prepareFileSnapshot(getRegistryPath(), 'registry-save');
    registryFilePrepared = true;
    projectRegistryStage = 'replacing-project-registrations';
    currentOperation = 'replace-project-registrations';
    for (const [hash, registration] of projectRegistrationsToReplace) {
      registry.removeProject(hash);
      projectRegistryState = 'modified-in-memory';
      debug(
        `[link-registry] 旧项目登记移除: project=${hash}, path=${registration.path}, ` +
          `reason=${registration.reason}, state=modified-in-memory`
      );
    }
    projectRegistryStage = 'assembling-project-references';
    currentOperation = 'assemble-project-references';
    // 合并所有依赖
    const currentLinkedDeps = deduplicateDependencyRefs([
      ...mainResult.linkedDeps,
      ...mainResult.nestedLinkedDeps,
      ...subResults.flatMap(r => [...r.linkedDeps, ...r.nestedLinkedDeps]),
    ]);
    const retainedLinkedDeps = await retainExistingLinkedDependencies(
      existingProject,
      currentLinkedDeps,
      finalPath,
      storePath
    );
    let allLinkedDeps = deduplicateDependencyRefs([
      ...currentLinkedDeps,
      ...retainedLinkedDeps,
    ]);
    let implicitStoreReferences = mergeProjectImplicitStoreReferences(
      existingProject,
      projectHash,
      allLinkedDeps,
      [
        ...mainResult.implicitStoreReferences,
        ...subResults.flatMap((result) => result.implicitStoreReferences),
      ],
      registry
    );

    projectRegistryStage = 'converting-general-layouts';
    currentOperation = 'convert-platform-layout-to-general';
    const conversionResult = await applyPendingGeneralLayoutConversions(
      generalLayoutConversions,
      registry,
      tx,
      projectHash,
      finalPath,
      allLinkedDeps,
      implicitStoreReferences,
      storePath,
      completedLayoutConversions,
      registryFilePrepared
    );
    allLinkedDeps = conversionResult.dependencies;
    implicitStoreReferences = conversionResult.implicitStoreReferences;
    registryFilePrepared = conversionResult.registryFilePrepared;

    // 更新项目信息
    const relConfigPath = getRelativeConfigPath(finalPath, mainConfigPath);

    projectRegistryStage = 'converting-platform-layouts';
    currentOperation = 'convert-general-layout-to-platforms';
    const platformConversionResult = await applyPendingPlatformLayoutConversions(
      platformLayoutConversions,
      registry,
      tx,
      projectHash,
      {
        path: finalPath,
        configPath: relConfigPath,
        lastLinked: new Date().toISOString(),
        platforms: finalLinkPlatforms,
        dependencies: allLinkedDeps,
        optionalConfigs: selectedOptionalConfigs.length > 0
          ? selectedOptionalConfigs.map((configInfo) => configInfo.name) : undefined,
        submodules: selectedSubmodules.length > 0
          ? selectedSubmodules.map((submodule) => submodule.relativePath) : undefined,
        submoduleOptionalConfigs: buildSubmoduleOptionalConfigState(selectedSubmodules),
        implicitStoreReferences:
          implicitStoreReferences.length > 0 ? implicitStoreReferences : undefined,
      },
      storePath,
      completedLayoutConversions,
      registryFilePrepared
    );
    allLinkedDeps = platformConversionResult.dependencies;
    implicitStoreReferences = platformConversionResult.implicitStoreReferences;
    registryFilePrepared = registryFilePrepared || platformConversionResult.registryFilePrepared;

    registry.addProject({
      path: finalPath,
      configPath: relConfigPath,
      lastLinked: new Date().toISOString(),
      platforms: finalLinkPlatforms,
      dependencies: allLinkedDeps,
      optionalConfigs: selectedOptionalConfigs.length > 0
        ? selectedOptionalConfigs.map(c => c.name) : undefined,
      submodules: selectedSubmodules.length > 0
        ? selectedSubmodules.map(s => s.relativePath) : undefined,
      submoduleOptionalConfigs: buildSubmoduleOptionalConfigState(selectedSubmodules),
      implicitStoreReferences:
        implicitStoreReferences.length > 0 ? implicitStoreReferences : undefined,
    });
    projectRegistryState = 'modified-in-memory';

    // dependency 和 usedBy 使用同一份真实链接结果；隐式嵌套库由吸收结果补充。
    const newStoreKeys = new Set([
      ...allLinkedDeps.map((dependency) =>
        registry.getStoreKey(dependency.libName, dependency.commit, dependency.platform)
      ),
      ...implicitStoreReferences.flatMap((reference) => reference.storeKeys),
    ]);
    debug(
      `[link-registry] 项目引用提交准备: project=${projectHash}, dependencies=${allLinkedDeps.length}, ` +
      `retainedDependencies=${retainedLinkedDeps.length}, implicit=${implicitStoreReferences.length}, ` +
      `storeKeys=${[...newStoreKeys].join(',') || 'none'}`
    );
    const referenceUpdate = registry.replaceProjectReferences(projectHash, newStoreKeys);
    debug(
      `[link-registry] 项目引用提交结果: project=${projectHash}, ` +
      `added=${referenceUpdate.added.length}, removed=${referenceUpdate.removed.length}, ` +
      `retained=${referenceUpdate.retained.length}`
    );

    if (!registryFilePrepared) {
      await tx.prepareFileReplacement(getRegistryPath(), 'registry-save');
      registryFilePrepared = true;
    }
    projectRegistryStage = 'saving-registry';
    currentOperation = 'save-project-registry';
    await registry.save();
    projectRegistryState = 'written';
    projectRegistryStage = 'committing-project-transaction';
    currentOperation = 'commit-project-transaction';
    await tx.commit();
    transactionCommitted = true;
    projectRegistryState = 'committed';
    for (const conversion of completedLayoutConversions) {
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

            const action = await selectOption<'skip' | 'half' | 'all'>('选择清理方式:', [
              { name: '跳过本次', value: 'skip' },
              {
                name: `清理最久未引用的 (释放约 ${formatSize(halfCleanup.registeredBytes)})`,
                value: 'half',
              },
              { name: `全部清理 (释放约 ${formatSize(allCleanup.registeredBytes)})`, value: 'all' },
            ]);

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
    if (projectRegistrySnapshot) {
      debug(
        `[link-registry] 项目登记失败: transaction=${tx.id}, stage=${projectRegistryStage}, ` +
          `project=${projectHash}, message=${(err as Error).message}`
      );
    }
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
    if (projectRegistrySnapshot) {
      registry.restoreState(projectRegistrySnapshot);
      projectRegistryState = projectRollbackComplete
        ? 'restored-to-persisted-state'
        : 'memory-restored-disk-recovery-required';
      debug(
        `[link-registry] 项目登记内存恢复完成: transaction=${tx.id}, project=${projectHash}, ` +
        `stage=${projectRegistryStage}`
      );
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

/**
 * 注册 _shared 目录的 StoreEntry（如果存在）
 * 用于追踪平台库的共享内容大小
 *
 * @param libName 库名
 * @param commit commit hash
 * @param branch 分支名（可选，嵌套依赖可能没有）
 * @param url Git URL（可选，嵌套依赖可能没有）
 * @returns 是否成功注册（_shared 目录存在且有内容）
 */
async function registerSharedStore(
  libName: string,
  commit: string,
  branch: string = '',
  url: string = '',
  allowLegacyIntegrityUpgrade = true
): Promise<boolean> {
  const registry = getRegistry();
  const storeKey = registry.getStoreKey(libName, commit, SHARED_PLATFORM);
  const existingEntry = registry.getStore(storeKey);

  // 检查 _shared 目录是否存在
  const storePath = await config.getStorePath();
  if (!storePath) return false;

  const sharedPath = path.join(storePath, libName, commit, '_shared');
  try {
    await fs.access(sharedPath);
    const entries = await fs.readdir(sharedPath);
    if (entries.length === 0) {
      return false; // 空目录不注册
    }
  } catch (err) {
    if (isPathMissingError(err)) return false;
    error(
      `[link-registry] shared 登记读取失败: lib=${libName}, commit=${commit}, path=${sharedPath}, ` +
      `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
    );
    throw err;
  }

  if (existingEntry) {
    registry.updateStore(storeKey, {
      branch: existingEntry.branch || branch,
      url: existingEntry.url || url,
      lastAccess: new Date().toISOString(),
    });
    debug(
      `[link-registry] shared 已登记内容保持不变: lib=${libName}, commit=${commit}, ` +
      `integrityVersion=${existingEntry.integrityVersion ?? 1}, ` +
      `allowLegacyIntegrityUpgrade=${allowLegacyIntegrityUpgrade}, action=keep-verified-entry`
    );
    return true;
  }

  // 仅为历史物理缓存补登记；导入服务提交后的内容已有 StoreEntry。
  const integrity = await store.captureIntegrity(libName, commit, SHARED_PLATFORM);
  registry.addStore({
    libName,
    commit,
    platform: SHARED_PLATFORM,
    branch,
    url,
    ...integrity,
    usedBy: [], // _shared 不追踪引用，生命周期跟随平台
    createdAt: new Date().toISOString(),
    lastAccess: new Date().toISOString(),
  });

  debug(`注册 _shared: ${libName}:${commit.slice(0, 8)} (${formatSize(integrity.size)})`);
  return true;
}

async function ensureStoreInfo(
  libName: string,
  commit: string,
  platform: string,
  branch: string,
  url: string
): Promise<void> {
  const registry = getRegistry();
  const storeKey = registry.getStoreKey(libName, commit, platform);
  const existingEntry = registry.getStore(storeKey);

  if (!existingEntry) {
    const integrity = await store.captureIntegrity(libName, commit, platform);
    registry.addStore({
      libName,
      commit,
      platform,
      branch,
      url,
      ...integrity,
      usedBy: [],
      createdAt: new Date().toISOString(),
      lastAccess: new Date().toISOString(),
    });
  }

  const currentEntry = registry.getStore(storeKey);
  if (currentEntry && ((!currentEntry.branch && branch) || (!currentEntry.url && url))) {
    registry.updateStore(storeKey, {
      branch: currentEntry.branch || branch,
      url: currentEntry.url || url,
      lastAccess: new Date().toISOString(),
    });
  }
}

interface LinkedPlatformResolutionInput {
  libName: string;
  commit: string;
  localPath: string;
  storeCommitPath: string;
}

/**
 * 项目引用登记以当前项目中的真实链接为准。任何无法证明的目录形态都会终止项目事务，
 * 避免根据请求平台写入推测的 dependency 和 Store usedBy。
 */
export async function resolveLinkedPlatforms(
  input: LinkedPlatformResolutionInput
): Promise<string[]> {
  const { libName, commit, localPath, storeCommitPath } = input;
  debug(
    `[link-registry] 真实平台核对开始: lib=${libName}, commit=${commit}, local=${localPath}, store=${storeCommitPath}`
  );
  try {
    const stat = await fs.lstat(localPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new StaleLinkedDependencyError(
        `项目库应为包含平台链接的物理目录: isDirectory=${stat.isDirectory()}, isSymbolicLink=${stat.isSymbolicLink()}`
      );
    }
    const entries = await fs.readdir(localPath, { withFileTypes: true });
    const linkedPlatforms: string[] = [];
    for (const entry of entries) {
      if (!KNOWN_PLATFORM_VALUES.includes(entry.name)) continue;
      const entryPath = path.join(localPath, entry.name);
      if (!entry.isSymbolicLink()) {
        throw new StaleLinkedDependencyError(
          `平台项不是符号链接: platform=${entry.name}, path=${entryPath}`
        );
      }
      const rawTarget = await fs.readlink(entryPath);
      const target = path.resolve(localPath, rawTarget);
      const expectedTarget = path.join(storeCommitPath, entry.name);
      const expectedTargetStat = await fs.lstat(expectedTarget);
      if (!expectedTargetStat.isDirectory() || expectedTargetStat.isSymbolicLink()) {
        throw new StaleLinkedDependencyError(
          `Store 平台目标不是实体目录: platform=${entry.name}, expected=${expectedTarget}, ` +
          `isDirectory=${expectedTargetStat.isDirectory()}, ` +
          `isSymbolicLink=${expectedTargetStat.isSymbolicLink()}`
        );
      }
      if (!pathsEqual(target, expectedTarget)) {
        throw new StaleLinkedDependencyError(
          `平台链接目标不属于当前 Store 版本: platform=${entry.name}, path=${entryPath}, target=${target}, expected=${expectedTarget}`
        );
      }
      linkedPlatforms.push(entry.name);
      debug(
        `[link-registry] 真实平台链接确认: lib=${libName}, commit=${commit}, ` +
        `platform=${entry.name}, path=${entryPath}, target=${target}, ` +
        `storeTargetState=physical-directory`
      );
    }
    if (linkedPlatforms.length === 0) {
      throw new StaleLinkedDependencyError('项目目录中没有指向当前 Store 版本的平台链接');
    }
    const resolved = [...new Set(linkedPlatforms)];
    debug(
      `[link-registry] 真实平台核对完成: lib=${libName}, commit=${commit}, platforms=${resolved.join(',')}`
    );
    return resolved;
  } catch (err) {
    const message =
      `无法确认项目真实平台: lib=${libName}, commit=${commit}, local=${localPath}, ` +
      `store=${storeCommitPath}, detail=${(err as Error).message}`;
    const stale = err instanceof StaleLinkedDependencyError ||
      errorCauseHasCode(err, new Set(['ENOENT', 'ENOTDIR']));
    const failure = classifyLinkedReferenceFailure(err);
    const classification = stale
      ? 'stale-link'
      : failure.classification;
    debug(
      `[link-registry] 真实平台核对未通过: ${message}, ` +
      `classification=${classification}, code=${failure.code ?? 'none'}, ` +
      `action=${stale ? 'let-caller-remove-previous-reference-or-stop' : 'propagate-and-stop'}`
    );
    if (stale) throw new StaleLinkedDependencyError(message, { cause: err });
    throw linkedReferenceCommandFailure(message, err);
  }
}

async function resolveLinkedDependencyPlatforms(
  input: LinkedPlatformResolutionInput & { isGeneral: boolean }
): Promise<string[]> {
  if (!input.isGeneral) return resolveLinkedPlatforms(input);

  const expectedTarget = path.join(input.storeCommitPath, SHARED_PLATFORM);
  debug(
    `[link-registry] General 链接核对开始: lib=${input.libName}, commit=${input.commit}, ` +
    `local=${input.localPath}, expected=${expectedTarget}`
  );
  let status: Awaited<ReturnType<typeof linker.getPathStatus>> | 'unresolved' = 'unresolved';
  let materializedInspection:
    | Awaited<ReturnType<typeof inspectMaterializedStoreReference>>
    | undefined;
  try {
    status = await linker.getPathStatus(input.localPath, expectedTarget);
    materializedInspection = status === 'directory'
      ? await inspectMaterializedStoreReference(input.localPath, expectedTarget)
      : undefined;
  } catch (err) {
    const failure = classifyLinkedReferenceFailure(err);
    debug(
      `[link-registry] General 链接核对异常: lib=${input.libName}, commit=${input.commit}, ` +
      `local=${input.localPath}, expected=${expectedTarget}, status=${status}, ` +
      `classification=${failure.classification}, code=${failure.code ?? 'none'}, ` +
      `finalExitCode=${failure.exitCode}, ` +
      `detail=${(err as Error).message}, action=propagate-and-stop`
    );
    throw linkedReferenceCommandFailure(
      `无法核对项目 General 引用: lib=${input.libName}, commit=${input.commit}, ` +
      `local=${input.localPath}, expected=${expectedTarget}, detail=${(err as Error).message}`,
      err
    );
  }
  const materialized = materializedInspection?.state === 'managed-copy';
  if (status !== 'linked' && !materialized) {
    const message =
      `无法确认项目 General 引用: lib=${input.libName}, commit=${input.commit}, ` +
      `local=${input.localPath}, expected=${expectedTarget}, status=${status}, ` +
      `reason=${materializedInspection?.state === 'stale' ? materializedInspection.reason : 'path-status'}`;
    debug(
      `[link-registry] General 链接核对未通过: ${message}, ` +
      'classification=stale-link, action=let-caller-remove-previous-reference-or-stop'
    );
    throw new StaleLinkedDependencyError(message);
  }
  debug(
    `[link-registry] General 链接核对完成: lib=${input.libName}, commit=${input.commit}, ` +
    `local=${input.localPath}, status=${status}, materialized=${materialized}, platform=${GENERAL_PLATFORM}`
  );
  return [GENERAL_PLATFORM];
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
  allowLegacyIntegrityUpgrade = true
): Promise<void> {
  const registry = getRegistry();
  const linkedPlatforms = isGeneral ? [GENERAL_PLATFORM] : [...new Set(platforms)];
  const beforeStoreKeys = new Set(registry.getLibraryStoreKeys(libName, commit));
  const libraryKey = registry.getLibraryKey(libName, commit);
  const libraryWasMissing = registry.getLibrary(libraryKey) === undefined;

  for (const platform of linkedPlatforms) {
    await ensureStoreInfo(libName, commit, platform, branch, url);
  }

  if (!isGeneral) {
    await registerSharedStore(
      libName,
      commit,
      branch,
      url,
      allowLegacyIntegrityUpgrade
    );
  }

  const storeKeysChanged = registry
    .getLibraryStoreKeys(libName, commit)
    .some((key) => !beforeStoreKeys.has(key));
  if (libraryWasMissing || storeKeysChanged) {
    registry.syncLibraryFromStores({ libName, commit, branch, url });
  }
}

/** 命令层只确认 Store 与 Registry 已一致，不在链接完成后重新采集磁盘内容。 */
function assertStoreRegistryState(
  registry: ReturnType<typeof getRegistry>,
  libName: string,
  commit: string,
  platforms: string[],
  isGeneral: boolean
): void {
  const expectedPlatforms = isGeneral ? [GENERAL_PLATFORM] : [...new Set(platforms)];
  const missingStoreKeys = expectedPlatforms
    .map((platform) => registry.getStoreKey(libName, commit, platform))
    .filter((key) => registry.getStore(key) === undefined);
  const libraryKey = registry.getLibraryKey(libName, commit);
  const library = registry.getLibrary(libraryKey);
  const missingLibraryPlatforms = expectedPlatforms.filter(
    (platform) => !library?.platforms.includes(platform)
  );
  if (!library || missingStoreKeys.length > 0 || missingLibraryPlatforms.length > 0) {
    const message =
      `Store 与 Registry 状态不一致: lib=${libName}, commit=${commit}, ` +
      `expected=${expectedPlatforms.join(',') || 'none'}, ` +
      `missingStores=${missingStoreKeys.join(',') || 'none'}, ` +
      `library=${library ? 'present' : 'missing'}, ` +
      `missingLibraryPlatforms=${missingLibraryPlatforms.join(',') || 'none'}`;
    error(`[link-registry] ${message}`);
    throw new Error(message);
  }
  debug(
    `[link-registry] Store 登记确认完成: lib=${libName}, commit=${commit}, ` +
    `platforms=${expectedPlatforms.join(',')}, librarySize=${library.size}, ` +
    'action=keep-registered-state'
  );
}

/**
 * 验证导入服务已经提交的嵌套库登记，并收集项目隐式引用。
 * StoreEntry 与 LibraryInfo 始终由导入服务提交，此处不重新采集磁盘内容。
 */
async function registerNestedLibraryReferences(
  nestedLibraries: NestedAbsorbInfo[],
  references: ImplicitStoreReferenceAccumulator,
  owner: NonNullable<ImplicitStoreReference['owner']>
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
      nested.isGeneral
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
 * 分类依赖的链接状态
 *
 * 统一检查逻辑，用于顶层 classifyDependencies 和嵌套依赖处理。
 * - General 库：检查根目录是否为指向 _shared 的正确符号链接
 * - 平台库：检查各平台子目录的符号链接状态
 */
export async function classifyLinkStatus(
  localPath: string,
  storeCommitPath: string,
  isGeneral: boolean,
  existingPlatforms: string[],
): Promise<'linked' | 'relink' | 'replace' | 'link_new'> {
  if (isGeneral) {
    const expectedTarget = path.join(storeCommitPath, '_shared');
    const inspection = await inspectGeneralProjectDirectory(localPath, expectedTarget);
    debug(
      `[link-general] 项目目录分类: local=${localPath}, source=${expectedTarget}, ` +
        `state=${inspection.state}, actualSource=${inspection.actualSourcePath ?? 'none'}`
    );
    switch (inspection.state) {
      case 'managed-copy': return 'linked';
      case 'managed-copy-other-source':
      case 'legacy-store-link':
      case 'foreign-link': return 'relink';
      case 'missing': return 'link_new';
      case 'physical-directory':
      case 'other-node':
        error(
          `[link-general] 项目目录分类冲突: local=${localPath}, source=${expectedTarget}, ` +
            `state=${inspection.state}, action=keep-and-stop`
        );
        throw new Error(
          `项目依赖路径包含未受管内容，已保留并停止 General 链接: ${localPath}`
        );
    }
  }

  // 平台库：检查各平台子目录的链接状态
  let allLinked = true;
  let hasBrokenOrWrong = false;
  let checkedCount = 0;

  for (const platform of existingPlatforms) {
    const platformLocalPath = path.join(localPath, platform);
    const platformStorePath = path.join(storeCommitPath, platform);
    const status = await linker.getPathStatus(platformLocalPath, platformStorePath);
    checkedCount++;
    if (status !== 'linked') {
      allLinked = false;
      if (status === 'wrong_link' || status === 'broken_link') {
        hasBrokenOrWrong = true;
      }
    }
  }

  if (checkedCount > 0 && allLinked) return 'linked';
  if (hasBrokenOrWrong) return 'relink';

  // Fallback：根据根路径是否存在判断
  try {
    await fs.lstat(localPath);
    return 'replace';
  } catch (err) {
    if (isPathMissingError(err)) return 'link_new';
    throw err;
  }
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
    } = await resolveRequestedStoreState(dep, requestedPlatforms, vars);
    const registry = getRegistry();
    const libKey = registry.getLibraryKey(dep.libName, dep.commit);
    const library = registry.getLibrary(libKey);

    // 完整性校验：验证 existing 平台的文件完整性
    const { valid: verifiedExisting, corrupted, repairRequired, legacy } = await verifyExistingPlatforms(dep.libName, dep.commit, rawExisting);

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
      !(await hasRequestedPlatformContent(dep, requestedPlatforms, vars))
    ) {
      const generalState = await verifyGeneralStoreState(dep);
      generalLegacy = generalState.legacy;
      generalNeedsRefresh = repairStore
        ? await prepareGeneralStoreRepair(
            dep,
            repairRequiredPlatforms,
            upgradeLegacy,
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
        upgradeLegacy
      );
      if (sharedRepairPlatforms.length > 0) {
        existing = existing.filter((platform) => !sharedRepairPlatforms.includes(platform));
      }
    }
    // 也检查是否为 General 库（有 _shared 且有内容）
    const isGeneral = generalNeedsRefresh
      ? false
      : await resolveLibraryGeneralState(dep, requestedPlatforms, vars);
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
  forceDownload?: boolean;
  /** 当前命令是否允许发起下载；关闭时仅使用现有 Store 内容。 */
  allowDownload: boolean;
  /** codepac 变量定义（用于解析 sparse 中的变量引用） */
  vars?: Record<string, string>;
  /** 是否使用 Git 非完整拉取以降低下载空间消耗 */
  useGitLightweightDownload?: boolean;
  /** 因缺少可信完整性记录而触发的自动修复平台 */
  repairRequiredPlatforms?: string[];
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
    }, 'supplement', repairDownloadTargets.length > 0 ? 'platform-repair' : 'normal');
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
        'supplement-download'
      );
      if (assessment.isPureGeneral) {
        const compatibility = await resolveGeneralDownloadCompatibility(
          dependency,
          requestedPlatforms,
          downloadResult,
          'supplement-download',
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
          'supplement-download',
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
          'supplement-download',
          options.vars,
          options.useGitLightweightDownload ?? true
        )) {
          result.pendingPlatformConversion = true;
          return result;
        }

        const supplementAbsorbResult = await new StoreImportService(
          registry,
          storePath
        ).importLibrary({
          libDir: downloadResult.libDir,
          platforms: downloaded,
          libName: dependency.libName,
          commit: dependency.commit,
          branch: dependency.branch,
          url: dependency.url,
          sourceKind: 'download',
          allowLegacyIntegrityUpgrade: true,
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
          false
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
    storeImporter: StoreImportService;
    branch: string;
    url: string;
    allowLegacyIntegrityUpgrade: boolean;
    onMismatch?: (actualCommit?: string) => void | Promise<void>;
    onDelete?: () => void | Promise<void>;
  }
): Promise<ResolveLocalResult> {
  const { unverifiedStrategy, dryRun, indent } = options;

  const verifyResult = await verifyLocalCommit(localPath, commit);

  switch (verifyResult.reason) {
    case 'match': {
      info(`${indent}  ${libName} - 本地 commit 匹配，吸收到 Store`);
      if (!dryRun) {
        const absorbResult = await options.storeImporter.importLocalLibrary({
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
          absorbResult.isGeneral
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
        await options.onDelete?.();
        await fs.rm(localPath, { recursive: true, force: true });
      }
      return { action: 'deleted' };
    }
    case 'no_git': {
      if (unverifiedStrategy === 'absorb') {
        info(`${indent}  ${libName}: 本地无 .git 目录，按配置直接吸收`);
        if (!dryRun) {
          const absorbResult = await options.storeImporter.importLocalLibrary({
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
            absorbResult.isGeneral
          );
          return { action: 'absorbed', isGeneral: absorbResult.isGeneral, absorbResult };
        }
        return { action: 'absorbed' };
      } else {
        warn(`${indent}  ${libName}: 本地无 .git 目录，无法验证 commit，将重新下载`);
        if (!dryRun) {
          await options.onDelete?.();
          await fs.rm(localPath, { recursive: true, force: true });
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
    const initialStoreState = await resolveRequestedStoreState(dep, availablePlatforms, vars);
    existingPlatforms.push(...initialStoreState.actualExisting);
    repairRequiredPlatforms.push(...initialStoreState.registeredMissing);
    if (initialStoreState.satisfiedRequested.length > 0) {
      clearSatisfiedAutoUnavailablePlatforms(registry, dep, initialStoreState.satisfiedRequested);
    }
    storeHas = existingPlatforms.length > 0;

    // 完整性校验：验证 existing 平台的文件完整性（与 classifyDependencies 同逻辑）
    if (existingPlatforms.length > 0) {
      const { valid: verifiedPlatforms, corrupted, repairRequired, legacy } = await verifyExistingPlatforms(
        dep.libName, dep.commit, existingPlatforms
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
      !(await hasRequestedPlatformContent(dep, availablePlatforms, vars))
    ) {
      const generalNeedsRepair = await prepareGeneralStoreRepair(
        dep,
        repairRequiredPlatforms,
        download && !dryRun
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
        download && !dryRun
      );
      if (sharedRepairPlatforms.length > 0) {
        existingPlatforms = existingPlatforms.filter((platform) => !sharedRepairPlatforms.includes(platform));
      }
      storeHas = existingPlatforms.length > 0;
    }

    let isGeneral = nestedGeneralNeedsRefresh
      ? false
      : await resolveLibraryGeneralState(dep, availablePlatforms, vars);
    const initiallyLinkablePlatforms = isGeneral ? [GENERAL_PLATFORM] : existingPlatforms;
    if (!dryRun && initiallyLinkablePlatforms.length > 0) {
      await backfillExistingStoreRegistryState(
        dep.libName,
        dep.commit,
        dep.branch,
        dep.url,
        initiallyLinkablePlatforms,
        isGeneral,
        allowLegacyIntegrityUpgrade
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
        storeImporter: new StoreImportService(registry, storePath),
        branch: dep.branch,
        url: dep.url,
        allowLegacyIntegrityUpgrade,
        onDelete: () => tx.preparePathReplacement(localPath, storeCommitPath),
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
            implicitOwner
          );
        }
        storeHas = isGeneral || existingPlatforms.length > 0;

        // 吸收为 General 后，检查是否实际需要平台内容
        // 本地可能只有部分文件（如只有 _shared 内容），被误分类为 General
        if (resolveResult.isGeneral && download) {
          const hasPlatformSparse = dep.sparse && !isSparseOnlyCommon(dep.sparse);
          if (hasPlatformSparse && availablePlatforms.length > 0) {
            let platformDownload: codepac.DownloadResult | undefined;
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
                  const nestedAbsorbResult = await new StoreImportService(
                    registry,
                    storePath
                  ).importLibrary({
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
                    false
                  );
                  await registerNestedLibraryReferences(
                    nestedAbsorbResult.nestedLibraries,
                    implicitStoreReferences,
                    implicitOwner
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
              allowDownload: download && !dryRun,
              vars,
              useGitLightweightDownload: options.gitLightweightDownload,
              repairRequiredPlatforms,
              generalLayoutConversions: options.generalLayoutConversions,
              platformLayoutConversions: options.platformLayoutConversions,
            }
          );

          // 注册嵌套依赖
          if (supplementResult.nestedLibraries.length > 0) {
            await registerNestedLibraryReferences(
              supplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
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
          isGeneral
        );
        if (supplementedPlatforms.length > 0 && !dryRun) {
          await linkPlatformDirectory(tx, localPath, storeCommitPath, linkedPlatforms);
          success(`${indent}  ${dep.libName} - 重新链接完成 [${linkedPlatforms.join(', ')}]`);
        }

        if (!isGeneral) {
          const { actualExisting: desiredNestedPlatforms } = await resolveRequestedStoreState(
            dep,
            platforms,
            vars
          );
          debug(
            `[link-registry] 嵌套平台清理准备: lib=${dep.libName}, commit=${dep.commit}, ` +
            `requested=${platforms.join(',')}, desired=${desiredNestedPlatforms.join(',')}, local=${localPath}`
          );
          await linker.cleanupLocalExtraPlatforms(
            localPath,
            desiredNestedPlatforms,
            (entryPath) => tx.preparePathReplacement(entryPath, 'nested-extra-platform-cleanup')
          );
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
          true
        );
        await linkGeneralDirectory(tx, localPath, sharedPath, {
          replaceAbsorbedDirectory: replaceAbsorbedGeneralDirectory,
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
            allowDownload: download && !dryRun,
            vars,
            useGitLightweightDownload: options.gitLightweightDownload,
            repairRequiredPlatforms,
            generalLayoutConversions: options.generalLayoutConversions,
            platformLayoutConversions: options.platformLayoutConversions,
          }
        );

        // 注册嵌套依赖
        if (supplementResult.nestedLibraries.length > 0) {
          await registerNestedLibraryReferences(
            supplementResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner
          );
        }

        if (supplementResult.pendingPlatformConversion) {
          const sharedPath = path.join(storeCommitPath, SHARED_PLATFORM);
          await linkGeneralDirectory(tx, localPath, sharedPath);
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
          false
        );
        await linkPlatformDirectory(tx, localPath, storeCommitPath, allPlatforms);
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

      let downloadResult: codepac.DownloadResult | undefined;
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
            'nested-download',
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
              false
            );
            await linkPlatformDirectory(
              tx,
              localPath,
              storeCommitPath,
              compatibility.platforms
            );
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
          await new StoreImportService(registry, storePath).importGeneral({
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
            true
          );

          const sharedPath = path.join(storeCommitPath, '_shared');
          await linkGeneralDirectory(tx, localPath, sharedPath);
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
            await linkGeneralDirectory(tx, localPath, sharedPath);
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
          const nestedAbsorbResult = await new StoreImportService(
            registry,
            storePath
          ).importLibrary({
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
            false
          );
          await registerNestedLibraryReferences(
            nestedAbsorbResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner
          );

          await linkPlatformDirectory(
            tx,
            localPath,
            storeCommitPath,
            assessment.downloadedRequested
          );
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
  existingPlatforms: string[]
): Promise<{
  valid: string[];
  corrupted: string[];
  repairRequired: string[];
  legacy: string[];
}> {
  const valid: string[] = [];
  const corrupted: string[] = [];
  const repairRequired: string[] = [];
  const legacy: string[] = [];
  const registry = getRegistry();

  for (const platform of existingPlatforms) {
    const storeKey = registry.getStoreKey(libName, commit, platform);
    const entry = registry.getStore(storeKey);
    const visiblePlatform = platform === GENERAL_PLATFORM ? '_shared' : platform;

    if (!entry) {
      repairRequired.push(platform);
      debug(
        `[link-integrity] 检查结束: lib=${libName}, commit=${commit}, platform=${visiblePlatform}, ` +
        'registered=missing, result=repair-required, action=redownload'
      );
      continue;
    }

    const integrityVersion = entry.integrityVersion ?? 1;
    const integrityState = classifyIntegrityVersion(entry.integrityVersion);
    if (integrityState === 'legacy') {
      legacy.push(platform);
      const physicallyUsable = await store.exists(libName, commit, platform);
      if (!physicallyUsable) {
        repairRequired.push(platform);
      }
      debug(
        `[link-integrity] 历史记录识别: lib=${libName}, commit=${commit}, platform=${visiblePlatform}, ` +
        `integrityVersion=1, physicalContent=${physicallyUsable ? 'usable' : 'missing-or-empty'}, ` +
        `result=${physicallyUsable ? 'upgrade-required' : 'unavailable'}, ` +
        `action=${physicallyUsable ? 'replace-on-use' : 'keep-registry-without-link'}`
      );
      continue;
    }
    if (integrityState === 'unknown') {
      error(
        `[link-integrity] 未知完整性版本: lib=${libName}, commit=${commit}, platform=${visiblePlatform}, ` +
        `integrityVersion=${integrityVersion}, action=stop`
      );
      throw new Error(
        `${libName} (${commit.slice(0, 7)}) ${visiblePlatform} 使用未知完整性版本 ${integrityVersion}`
      );
    }

    if (entry.fileCount == null || entry.nodeCount == null || !entry.contentHash) {
      repairRequired.push(platform);
      debug(
        `[link-integrity] 检查结束: lib=${libName}, commit=${commit}, platform=${visiblePlatform}, ` +
        `registeredSize=${entry.size}, registeredFileCount=${entry.fileCount ?? 'missing'}, ` +
        `registeredNodeCount=${entry.nodeCount ?? 'missing'}, ` +
        `registeredHash=${entry.contentHash || 'missing'}, result=repair-required, action=redownload`
      );
      continue;
    }

    debug(
      `[link-integrity] 检查开始: lib=${libName}, commit=${commit}, platform=${visiblePlatform}, ` +
      `registeredSize=${entry.size}, registeredFileCount=${entry.fileCount}, registeredHash=${entry.contentHash}`
    );
    const result = await store.fullVerify(libName, commit, platform, {
      size: entry.size,
      fileCount: entry.fileCount,
      nodeCount: entry.nodeCount,
      contentHash: entry.contentHash,
      integrityVersion,
    });

    if (result.valid) {
      valid.push(platform);
      debug(
        `[link-integrity] 检查结束: lib=${libName}, commit=${commit}, platform=${visiblePlatform}, ` +
        `actualSize=${result.actual?.size ?? 'unknown'}, actualFileCount=${result.actual?.fileCount ?? 'unknown'}, ` +
        `actualHash=${result.actual?.contentHash ?? 'unknown'}, result=valid, action=keep`
      );
    } else {
      corrupted.push(platform);
      warn(
        `${libName} (${commit.slice(0, 7)}) ${visiblePlatform}: 完整性校验失败 - ${result.reason} ` +
        `[registeredSize=${entry.size}, actualSize=${result.actual?.size ?? 'unknown'}, ` +
        `registeredFileCount=${entry.fileCount}, actualFileCount=${result.actual?.fileCount ?? 'unknown'}, ` +
        'action=redownload]'
      );
    }
  }

  return { valid, corrupted, repairRequired, legacy };
}

/**
 * 创建带完整性信息的 StoreEntry
 * 在 addStore 时自动采集 fileCount 和 contentHash
 * @param params StoreEntry 基础参数（不含 fileCount/contentHash）
 * @returns 包含完整性信息的 StoreEntry
 */
export async function createStoreEntryWithIntegrity(params: {
  libName: string;
  commit: string;
  platform: string;
  branch: string;
  url: string;
  size: number;
}): Promise<StoreEntry> {
  const integrity = await store.captureIntegrity(params.libName, params.commit, params.platform);
  return {
    ...params,
    ...integrity,
    usedBy: [],
    createdAt: new Date().toISOString(),
    lastAccess: new Date().toISOString(),
  };
}

export default createLinkCommand;
