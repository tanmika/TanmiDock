/**
 * link 命令 - 链接项目依赖
 */
import path from 'path';
import fs from 'fs/promises';
import { Command } from 'commander';
import { ensureInitialized } from '../core/guard.js';
import * as config from '../core/config.js';
import { setLogLevel } from '../utils/logger.js';
import {
  parseProjectDependencies,
  getRelativeConfigPath,
  parseCodepacDep,
  extractActions,
  buildActionExecutionPlan,
  extractNestedDependencies,
  findAllCodepacConfigs,
  extractDependencies,
  resolveProjectRootPath,
} from '../core/parser.js';
import type { OptionalConfigInfo } from '../core/parser.js';
import { getRegistry } from '../core/registry.js';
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
  ActionConfig,
  NestedContext,
  StoreEntry,
  ActionExecutionPlan,
  DependencyRef,
  ImplicitStoreReference,
  ProjectInfo,
} from '../types/index.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { selectPlatforms, parsePlatformArgs, selectOption, selectOptionalConfigs, PROMPT_CANCELLED } from '../utils/prompt.js';
import type { SelectOptionalConfigsOptions } from '../utils/prompt.js';
import pLimit from 'p-limit';
import { EXIT_CODES } from '../utils/exit-codes.js';
import {
  assertPathOutsideStore,
  isMaterializedStoreDirectory,
  prepareWritableDirectory,
} from '../core/store-write-protection.js';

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
      await ensureInitialized();
      try {
        await withGlobalLock(() => linkProject(projectPath, options));
      } catch (err) {
        error((err as Error).message);
        process.exit(1);
      }
    });
}

interface DownloadTempCleanupContext {
  libName: string;
  commit: string;
  stage: string;
}

/** 下载产物完成导入后仅清理临时目录；清理失败不会撤销已经验证并登记的 Store。 */
export async function cleanupDownloadTempDir(
  tempDir: string,
  context: DownloadTempCleanupContext
): Promise<void> {
  debug(
    `[link-download] 临时目录清理开始: stage=${context.stage}, lib=${context.libName}, commit=${context.commit}, temp=${tempDir}`
  );
  try {
    await fs.rm(tempDir, { recursive: true, force: true });
    debug(
      `[link-download] 临时目录清理完成: stage=${context.stage}, lib=${context.libName}, commit=${context.commit}, temp=${tempDir}, output=removed`
    );
  } catch (err) {
    warn(
      `[link-download] 临时目录清理失败，Store 缓存保持有效: stage=${context.stage}, lib=${context.libName}, commit=${context.commit}, temp=${tempDir}, message=${(err as Error).message}`
    );
  }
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
}

interface LinkScopeResult {
  linkedDeps: DependencyRef[];
  nestedLinkedDeps: NestedLinkedDep[];
  implicitStoreReferences: ImplicitStoreReference[];
  downloadedLibs: string[];
  savedBytes: number;
  finalLinkPlatforms: string[];
  stats: {
    linked: number;
    relink: number;
    replace: number;
    absorb: number;
    missing: number;
    linkNew: number;
  };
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
      if (errorCauseHasCode(err, new Set(['EACCES', 'EPERM', 'EIO']))) throw err;
      debug(
        `[link-registry] 现有依赖不再指向当前 Store，移除登记: lib=${template.libName}, ` +
        `commit=${template.commit}, local=${localPath}, detail=${(err as Error).message}`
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
    satisfiedRequested,
    missingRequested: requestedPlatforms.filter((platform) => !satisfiedRequested.includes(platform)),
  };
}

async function verifyGeneralStoreState(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>
): Promise<{ valid: boolean; repairRequired: boolean; corrupted: boolean }> {
  const result = await verifyExistingPlatforms(
    dependency.libName,
    dependency.commit,
    [GENERAL_PLATFORM]
  );
  return {
    valid: result.valid.length > 0,
    repairRequired: result.repairRequired.length > 0,
    corrupted: result.corrupted.length > 0,
  };
}

async function executeLinkStoreRepair(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  platforms: string[] | 'all',
  options: { includeShared?: boolean; category: string }
): Promise<void> {
  const registry = getRegistry();
  const storePath = await store.getStorePath();
  const spaceService = new SpaceService(registry, storePath);
  const plan = await spaceService.buildCleanupPlan({
    reason: 'repair',
    selections: [{
      id: { libName: dependency.libName, commit: dependency.commit },
      platforms,
      includeShared: options.includeShared,
    }],
    requireUnreferenced: false,
    allowUnknownContent: false,
  });
  for (const warningMessage of plan.warnings) warn(`[space] ${warningMessage}`);
  debug(
    `[link] 调用统一清理执行器: category=${options.category}, plan=${plan.id}, lib=${dependency.libName}, commit=${dependency.commit}, platforms=${platforms === 'all' ? 'all' : platforms.join(',')}, includeShared=${Boolean(options.includeShared)}, groups=${plan.groups.length}, expected=${plan.expectedRelease.bytes}`
  );
  if (plan.groups.length === 0) return;
  const result = await spaceService.createCleanupExecutor().execute(plan);
  debug(
    `[link] 清理执行返回: category=${options.category}, plan=${plan.id}, status=${result.status}, succeeded=${result.succeeded.length}, failed=${result.failed.length}, released=${result.released.bytes}`
  );
  if (result.status !== 'completed') {
    throw new Error(
      `${dependency.libName}@${dependency.commit.slice(0, 8)} 缓存修复未完整完成: ${result.failed.map((item) => item.message).join('; ')}`
    );
  }
}

async function prepareGeneralStoreRepair(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  repairRequiredPlatforms: string[]
): Promise<boolean> {
  const generalState = await verifyGeneralStoreState(dependency);
  if (!generalState.valid && (generalState.corrupted || generalState.repairRequired)) {
    await executeLinkStoreRepair(dependency, 'all', { category: 'general-corruption' });
    if (!repairRequiredPlatforms.includes(GENERAL_PLATFORM)) {
      repairRequiredPlatforms.push(GENERAL_PLATFORM);
    }
    return true;
  }
  return false;
}

async function prepareSharedStoreRepair(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  requestedPlatforms: string[],
  repairRequiredPlatforms: string[]
): Promise<string[]> {
  const storePath = await config.getStorePath();
  if (!storePath) return [];

  const sharedPath = path.join(storePath, dependency.libName, dependency.commit, '_shared');
  try {
    await fs.access(sharedPath);
  } catch (err) {
    if (isPathMissingError(err)) return [];
    error(
      `[link-store] shared 目录访问失败: lib=${dependency.libName}, commit=${dependency.commit}, ` +
      `path=${sharedPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
    );
    throw err;
  }

  const result = await verifyExistingPlatforms(
    dependency.libName,
    dependency.commit,
    [SHARED_PLATFORM]
  );
  if (result.valid.length > 0 && result.corrupted.length === 0 && result.repairRequired.length === 0) {
    return [];
  }

  const removedPlatforms: string[] = [];
  for (const platform of requestedPlatforms) {
    if (!repairRequiredPlatforms.includes(platform)) {
      repairRequiredPlatforms.push(platform);
    }
    removedPlatforms.push(platform);
  }
  await executeLinkStoreRepair(dependency, 'all', {
    includeShared: true,
    category: 'shared-corruption',
  });

  debug(
    `${dependency.libName} _shared 本地缓存不完整，准备随平台 [${requestedPlatforms.join(', ') || '无'}] 重新下载`
  );
  return removedPlatforms;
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
  const downloadedActual = new Set(downloadResult.platformDirs);
  const {
    satisfiedRequested,
    missingRequested,
  } = resolveRequestedPlatformsByActual(requestedPlatforms, sparse, downloadResult.platformDirs, vars);
  const downloadedRequested = [...new Set(
    satisfiedRequested.flatMap((requestedPlatform) =>
      getRequestedPlatformTargets(requestedPlatform, sparse, vars)
        .filter((target) => downloadedActual.has(target))
    )
  )];
  const unavailableRequested = missingRequested;
  const hasAnyPlatformArtifacts = downloadResult.allPlatformDirs.length > 0;
  const isPureGeneral = Boolean(
    (!sparse || isSparseOnlyCommon(sparse)) &&
    !hasAnyPlatformArtifacts
  );

  return {
    downloadedRequested,
    satisfiedRequested,
    unavailableRequested,
    hasAnyPlatformArtifacts,
    isPureGeneral,
  };
}

interface RequestedPlatformStoreState {
  actualExisting: string[];
  satisfiedRequested: string[];
  missingRequested: string[];
}

async function resolveRequestedStoreState(
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  vars?: Record<string, string>,
  repairMissingRecords = true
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
  if (repairMissingRecords && stalePlatforms.length > 0) {
    await executeLinkStoreRepair(dependency, stalePlatforms, { category: 'missing-platform-path' });
  }

  const result = resolveRequestedPlatformsByActual(
    requestedPlatforms,
    dependency.sparse,
    resolvedExisting,
    vars
  );
  debug(
    `[link-store-state] ${dependency.libName}@${dependency.commit.slice(0, 7)} 请求平台=${requestedPlatforms.join(', ') || '空'}, Store候选=${candidatePlatforms.join(', ') || '空'}, 实际存在=${result.actualExisting.join(', ') || '无'}, 满足请求=${result.satisfiedRequested.join(', ') || '无'}, 缺失请求=${result.missingRequested.join(', ') || '无'}`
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
  const library = registry.getLibrary(libKey);
  if (!library?.unavailablePlatforms || library.unavailablePlatforms.length === 0) return;

  const nextUnavailable = library.unavailablePlatforms.filter(
    (platform) => !satisfiedRequested.includes(platform)
  );

  if (nextUnavailable.length === library.unavailablePlatforms.length) {
    return;
  }

  registry.updateLibrary(libKey, {
    unavailablePlatforms: nextUnavailable,
    lastAccess: new Date().toISOString(),
  });
}

function upsertLibraryAvailability(
  dependency: ParsedDependency,
  updates: {
    unavailablePlatforms?: string[];
    platforms?: string[];
    isGeneral?: boolean;
  }
): void {
  const registry = getRegistry();
  const libKey = registry.getLibraryKey(dependency.libName, dependency.commit);
  const existing = registry.getLibrary(libKey);

  if (existing) {
    registry.updateLibrary(libKey, {
      unavailablePlatforms: updates.unavailablePlatforms ?? existing.unavailablePlatforms,
      platforms: updates.platforms ?? existing.platforms,
      isGeneral: updates.isGeneral ?? existing.isGeneral,
      lastAccess: new Date().toISOString(),
    });
    return;
  }

  registry.addLibrary({
    libName: dependency.libName,
    commit: dependency.commit,
    branch: dependency.branch,
    url: dependency.url,
    platforms: updates.platforms ?? [],
    size: 0,
    isGeneral: updates.isGeneral,
    referencedBy: [],
    unavailablePlatforms: updates.unavailablePlatforms,
    createdAt: new Date().toISOString(),
    lastAccess: new Date().toISOString(),
  });
}

export async function resolveLibraryGeneralState(
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[] = [],
  vars?: Record<string, string>,
  updateRegistry = true
): Promise<boolean> {
  const registry = getRegistry();
  const libKey = registry.getLibraryKey(dependency.libName, dependency.commit);
  const library = registry.getLibrary(libKey);
  const sparseConfig = resolveSparseConfig(dependency.sparse, vars);
  const hasPlatformSparse = sparseConfig
    ? Object.keys(sparseConfig).some((key) => key !== 'common')
    : Boolean(dependency.sparse && !isSparseOnlyCommon(dependency.sparse));
  const hasPlatformLibraryHistory = requestedPlatforms.length > 0
    && library?.isGeneral === false
    && library.platforms.some((platform) => platform !== GENERAL_PLATFORM);

  if (requestedPlatforms.length > 0) {
    const requestedState = await resolveRequestedStoreState(
      dependency,
      requestedPlatforms,
      vars,
      updateRegistry
    );
    if (requestedState.actualExisting.length > 0) {
      if (updateRegistry && library?.isGeneral === true) {
        registry.updateLibrary(libKey, {
          platforms: requestedState.actualExisting,
          isGeneral: false,
          lastAccess: new Date().toISOString(),
        });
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
    if (updateRegistry && library?.isGeneral === true) {
      registry.updateLibrary(libKey, {
        isGeneral: false,
        lastAccess: new Date().toISOString(),
      });
    }
    return false;
  }

  if (hasPlatformLibraryHistory) {
    return false;
  }

  if (typeof library?.isGeneral === 'boolean') {
    if (library.isGeneral) {
      const generalState = await verifyGeneralStoreState(dependency);
      if (!generalState.valid) {
        if (updateRegistry && (generalState.corrupted || generalState.repairRequired)) {
          await executeLinkStoreRepair(dependency, 'all', { category: 'general-state-repair' });
        }
        if (updateRegistry) {
          registry.updateLibrary(libKey, {
            isGeneral: false,
            lastAccess: new Date().toISOString(),
          });
        }
        return false;
      }

      const actualGeneral = await store.isGeneralLib(dependency.libName, dependency.commit);
      if (updateRegistry && !actualGeneral) {
        registry.updateLibrary(libKey, {
          isGeneral: false,
          lastAccess: new Date().toISOString(),
        });
      }
      return actualGeneral;
    }

    const actualGeneral = await store.isGeneralLib(dependency.libName, dependency.commit);
    if (updateRegistry && actualGeneral) {
      registry.updateLibrary(libKey, {
        platforms: [GENERAL_PLATFORM],
        isGeneral: true,
        lastAccess: new Date().toISOString(),
      });
    }
    return actualGeneral;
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
  const autoPlatforms = registry.getLibrary(libKey)?.unavailablePlatforms || [];
  const manualPlatforms = registry.getManualUnavailablePlatforms(dependency.libName, dependency.commit);
  return {
    platforms: [...new Set([...manualPlatforms, ...autoPlatforms])],
    manualPlatforms,
    autoPlatforms,
  };
}

export interface ProjectDependencyCandidate {
  libName: string;
  commit: string;
  branch: string;
  url: string;
  scope?: string;
  source: 'direct' | 'nested' | 'submodule';
}

export async function collectProjectDependencyGraph(
  projectRoot: string,
  codepacPlatforms: string[] = []
): Promise<ProjectDependencyCandidate[]> {
  const { normalizedPath, configPath } = await resolveProjectRootPath(projectRoot);
  if (!configPath) {
    throw new Error('只能在项目目录下使用');
  }

  const results: ProjectDependencyCandidate[] = [];
  const seenDeps = new Set<string>();
  const visitedConfigs = new Set<string>();
  const queue: Array<{
    configPath: string;
    targetDir: string;
    codepacPlatforms: string[];
    scope?: string;
    source: 'direct' | 'nested' | 'submodule';
  }> = [
    { configPath, targetDir: path.dirname(configPath), codepacPlatforms, source: 'direct' },
  ];

  const submodules = await findSubmoduleConfigs(normalizedPath, '', 0, codepacPlatforms);
  for (const submodule of submodules) {
    queue.push({
      configPath: submodule.configPath,
      targetDir: path.dirname(submodule.configPath),
      codepacPlatforms,
      scope: submodule.relativePath,
      source: 'submodule',
    });
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visitedConfigs.has(current.configPath)) continue;
    visitedConfigs.add(current.configPath);

    let parsedConfig;
    try {
      parsedConfig = await parseCodepacDep(current.configPath);
    } catch {
      continue;
    }

    const extractOptions = { platforms: current.codepacPlatforms, configPath: current.configPath };

    for (const dependency of extractDependencies(parsedConfig, extractOptions)) {
      const key = `${dependency.libName}:${dependency.commit}:${current.scope ?? ''}`;
      if (!seenDeps.has(key)) {
        seenDeps.add(key);
        results.push({ ...dependency, scope: current.scope, source: current.source });
      }
    }

    for (const action of extractActions(parsedConfig, extractOptions)) {
      let plan;
      try {
        plan = buildActionExecutionPlan(action, {
          parentConfigPath: current.configPath,
          parentTargetDir: current.targetDir,
          inheritedCodepacPlatforms: current.codepacPlatforms,
        });
      } catch {
        continue;
      }

      let nested;
      try {
        nested = await extractNestedDependencies(plan.nestedConfigPath, plan.libraries, {
          platforms: plan.effectiveCodepacPlatforms,
          configPath: plan.nestedConfigPath,
        });
      } catch {
        continue;
      }

      for (const dependency of nested.dependencies) {
        const key = `${dependency.libName}:${dependency.commit}:${current.scope ?? ''}`;
        if (!seenDeps.has(key)) {
          seenDeps.add(key);
          results.push({ ...dependency, scope: current.scope, source: 'nested' });
        }
      }

      if (!plan.parsed.disableAction) {
        queue.push({
          configPath: plan.nestedConfigPath,
          targetDir: plan.nestedTargetDir,
          codepacPlatforms: plan.effectiveCodepacPlatforms,
          scope: current.scope,
          source: 'nested',
        });
      }
    }
  }

  return results;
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
    error('发现 git submodule 依赖，非交互模式下必须使用 --yes 或 --no-submodules');
    hint(`检测到子模块: ${configs.map(c => c.name).join(', ')}`);
    hint('示例: td link --yes -p mac  (包含所有子模块)');
    hint('      td link --no-submodules -p mac  (跳过子模块)');
    process.exit(EXIT_CODES.MISUSE);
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
  storeSharedPath: string
): Promise<void> {
  await tx.preparePathReplacement(localPath, storeSharedPath);
  await linker.linkGeneral(localPath, storeSharedPath);
}

/**
 * 单个 scope（主项目或 submodule）的链接处理
 *
 * 包含：解析依赖、分类、预扫描平台、下载确认、逐个处理、并行下载、嵌套 actions
 */
async function linkScope(params: LinkScopeParams): Promise<LinkScopeResult> {
  const {
    scopeName, configPath, platforms,
    scanExtraPlatforms,
    registry, tx, projectRoot, storePath,
    download, dryRun, yes, concurrency,
    gitLightweightDownload,
    optionalConfigs,
    scope,
  } = params;

  let finalLinkPlatforms = [...params.finalLinkPlatforms];
  const codepacPlatforms = [...new Set(platforms.map((platform) => getBaseKeyForCodepac(platform)))];

  // General 身份包含版本和项目位置，避免同名的其他依赖被误判为 General。
  const generalDependencyKeys = new Set<string>();
  // 吸收过程中发现、但项目配置没有显式 dependency 的嵌套库仍需保留项目引用。
  const implicitStoreReferences: ImplicitStoreReferenceAccumulator = new Map();
  const downloadedLibs: string[] = [];
  const linkedMissingDependencyKeys = new Set<string>();
  let savedBytes = 0;

  // 1. 解析依赖
  info(`分析 ${scopeName}: ${configPath}`);
  let dependencies: ParsedDependency[];
  let configVars: Record<string, string> | undefined;
  const selectedActions: ActionConfig[] = [];
  const cacheConfigPaths = [configPath];

  try {
    const result = await parseProjectDependencies(path.dirname(path.dirname(configPath)), {
      platforms: codepacPlatforms,
    });
    dependencies = result.dependencies;
    configVars = result.vars;
    const topLevelConfig = await parseCodepacDep(configPath);
    selectedActions.push(...extractActions(topLevelConfig, { platforms: codepacPlatforms, configPath }));

    // 合并可选配置依赖
    if (optionalConfigs && optionalConfigs.length > 0) {
      for (const optionalConfig of optionalConfigs) {
        try {
          const optionalResult = await parseCodepacDep(optionalConfig.path);
          const optionalDeps = extractDependencies(optionalResult, {
            platforms: codepacPlatforms,
            configPath: optionalConfig.path,
          });
          dependencies = mergeDepLists(dependencies, optionalDeps);
          configVars = { ...configVars, ...optionalResult.vars };
          selectedActions.push(...extractActions(optionalResult, {
            platforms: codepacPlatforms,
            configPath: optionalConfig.path,
          }));
          cacheConfigPaths.push(optionalConfig.path);
          info(`  + ${optionalConfig.name}: ${optionalDeps.length} 个依赖`);
        } catch (optErr) {
          warn(`无法解析可选配置 ${optionalConfig.name}: ${(optErr as Error).message}`);
        }
      }
    }
  } catch (err) {
    error((err as Error).message);
    process.exit(EXIT_CODES.DATAERR);
  }

  info(`找到 ${dependencies.length} 个依赖，平台: ${platforms.join(', ')}`);
  blank();

  // 2. 分类依赖
  const scopePath = path.dirname(path.dirname(configPath));
  const classified = await classifyDependencies(
    dependencies,
    scopePath,
    configPath,
    platforms,
    configVars,
    !dryRun
  );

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
        error(
          `磁盘空间不足: 预计需要 ${formatSize(spaceCheck.required)}，可用 ${formatSize(spaceCheck.available)}（含 1GB 安全余量）`
        );
        process.exit(EXIT_CODES.IOERR);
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
          linkedDeps: [], nestedLinkedDeps: [], implicitStoreReferences: [], downloadedLibs,
          savedBytes: 0, finalLinkPlatforms, stats,
        };
      }

      finalLinkPlatforms = selectedPlatforms as string[];
      if (finalLinkPlatforms.length === 0) {
        error('至少需要选择一个平台');
        process.exit(1);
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
          if (!isLinkedGeneral) {
            const supplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
              }
            );
            await registerNestedLibraries(
              supplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
            );

            if (supplementResult.downloaded.length > 0) {
              const linkedCommitPath = path.join(storePath, dependency.libName, dependency.commit);
              const { actualExisting: allExisting, satisfiedRequested } = await resolveRequestedStoreState(
                dependency, requestedPlatforms, configVars
              );
              clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
              await linkPlatformDirectory(tx, localPath, linkedCommitPath, allExisting);
              await ensureLinkedRegistryState(
                dependency.libName,
                dependency.commit,
                dependency.branch,
                dependency.url,
                allExisting,
                false
              );
              success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 已补充平台 [${supplementResult.downloaded.join(', ')}]`);
            }
          }
          const { actualExisting: linkedExisting, satisfiedRequested } = await resolveRequestedStoreState(
            dependency, requestedPlatforms, configVars
          );
          clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
          await ensureLinkedRegistryState(
            dependency.libName,
            dependency.commit,
            dependency.branch,
            dependency.url,
            isLinkedGeneral ? [GENERAL_PLATFORM] : linkedExisting,
            isLinkedGeneral
          );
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

          if (isRelinkGeneral) {
            const sharedPath = path.join(relinkCommitPath, '_shared');
            await linkGeneralDirectory(tx, localPath, sharedPath);
            await ensureLinkedRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              [GENERAL_PLATFORM],
              true
            );
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，重建链接`);
          } else {
            const relinkSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
              }
            );
            await registerNestedLibraries(
              relinkSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
            );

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
              const relinkLibKey = registry.getLibraryKey(dependency.libName, dependency.commit);
              const relinkLib = registry.getLibrary(relinkLibKey);
              if (relinkLib) {
                const unavailable = relinkLib.unavailablePlatforms || [];
                const missingRequested = resolveRequestedPlatformsByActual(
                  requestedPlatforms,
                  dependency.sparse,
                  relinkAvailablePlatforms,
                  configVars
                ).missingRequested;
                for (const requestedPlatform of missingRequested) {
                  if (!unavailable.includes(requestedPlatform)) unavailable.push(requestedPlatform);
                }
                registry.updateLibrary(relinkLibKey, { unavailablePlatforms: unavailable });
              }
              break;
            }

            await linkPlatformDirectory(tx, localPath, relinkCommitPath, relinkExisting);
            await ensureLinkedRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              relinkExisting,
              false
            );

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

          if (isReplaceGeneral) {
            const sharedPath = path.join(replaceCommitPath, '_shared');
            await linkGeneralDirectory(tx, localPath, sharedPath);
            savedBytes += replaceSize;
            await ensureLinkedRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              [GENERAL_PLATFORM],
              true
            );
            generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
            success(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，创建链接`);
          } else {
            const replaceSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
              }
            );
            await registerNestedLibraries(
              replaceSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
            );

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
              const replaceLibKey = registry.getLibraryKey(dependency.libName, dependency.commit);
              const replaceLib = registry.getLibrary(replaceLibKey);
              if (replaceLib) {
                const unavailable = replaceLib.unavailablePlatforms || [];
                const missingRequested = resolveRequestedPlatformsByActual(
                  requestedPlatforms,
                  dependency.sparse,
                  replaceAvailablePlatforms,
                  configVars
                ).missingRequested;
                for (const requestedPlatform of missingRequested) {
                  if (!unavailable.includes(requestedPlatform)) unavailable.push(requestedPlatform);
                }
                registry.updateLibrary(replaceLibKey, { unavailablePlatforms: unavailable });
              }
              break;
            }

            await linkPlatformDirectory(tx, localPath, replaceCommitPath, replaceExisting);
            savedBytes += replaceSize;
            await ensureLinkedRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              replaceExisting,
              false
            );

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
            const absorbLibKey = registry.getLibraryKey(dependency.libName, dependency.commit);
            const absorbLib = registry.getLibrary(absorbLibKey);
            if (absorbLib) {
              const unavailable = absorbLib.unavailablePlatforms || [];
              const missingRequested = resolveRequestedPlatformsByActual(
                requestedPlatforms,
                dependency.sparse,
                localPlatforms,
                configVars
              ).missingRequested;
              for (const requestedPlatform of missingRequested) {
                if (!unavailable.includes(requestedPlatform)) unavailable.push(requestedPlatform);
              }
              registry.updateLibrary(absorbLibKey, { unavailablePlatforms: unavailable });
            }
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
            absorbResult = await new StoreImportService(registry, storePath).importLibrary({
              libDir: localPath,
              platforms: finalPlatforms,
              libName: dependency.libName,
              commit: dependency.commit,
              branch: dependency.branch,
              url: dependency.url,
              sourceKind: 'local',
              totalSize: absorbSize,
              onProgress: (copied, _total) => {
                if (!progressStarted) {
                  progressStarted = true;
                  progressTracker.start();
                }
                progressTracker.update(copied);
              },
            });
          } finally {
            if (progressStarted) progressTracker.stop();
          }

          let absorbLinkPlatforms = [...Object.keys(absorbResult.platformPaths), ...absorbResult.skippedPlatforms];

          const absorbLibKey = registry.getLibraryKey(dependency.libName, dependency.commit);
          if (!registry.getLibrary(absorbLibKey)) {
            registry.addLibrary({
              libName: dependency.libName, commit: dependency.commit, branch: dependency.branch,
              url: dependency.url, platforms: absorbLinkPlatforms, size: absorbSize,
              isGeneral: false,
              referencedBy: [], createdAt: new Date().toISOString(), lastAccess: new Date().toISOString(),
            });
          }

          if (absorbLinkPlatforms.length > 0) {
            for (const platform of absorbLinkPlatforms) {
              const storeKey = registry.getStoreKey(dependency.libName, dependency.commit, platform);
              if (!registry.getStore(storeKey)) {
                const integrity = await store.captureIntegrity(dependency.libName, dependency.commit, platform);
                registry.addStore({
                  libName: dependency.libName, commit: dependency.commit, platform,
                  branch: dependency.branch, url: dependency.url, ...integrity,
                  usedBy: [], createdAt: new Date().toISOString(), lastAccess: new Date().toISOString(),
                });
              }
            }
            await registerSharedStore(dependency.libName, dependency.commit, dependency.branch, dependency.url);
            await registerNestedLibraries(
              absorbResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
            );

            const absorbSupplementResult = await supplementMissingPlatforms(
              dependency, platforms, registry, tx, {
                vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                repairRequiredPlatforms,
              }
            );
            await registerNestedLibraries(
              absorbSupplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
            );

            if (absorbSupplementResult.downloaded.length > 0) {
              absorbLinkPlatforms = [...absorbLinkPlatforms, ...absorbSupplementResult.downloaded];
            }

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
              const sharedEntries = await fs.readdir(sharedPath);
              if (sharedEntries.length === 0) {
                warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - _shared 目录为空，请重新下载源文件后再 link`);
                break;
              }
              const { GENERAL_PLATFORM } = await import('../core/platform.js');
              await linkGeneralDirectory(tx, localPath, sharedPath);

              const storeKey = registry.getStoreKey(dependency.libName, dependency.commit, GENERAL_PLATFORM);
              if (!registry.getStore(storeKey)) {
                const integrity = await store.captureIntegrity(dependency.libName, dependency.commit, GENERAL_PLATFORM);
                registry.addStore({
                  libName: dependency.libName, commit: dependency.commit, platform: GENERAL_PLATFORM,
                  branch: dependency.branch, url: dependency.url, ...integrity,
                  usedBy: [], createdAt: new Date().toISOString(), lastAccess: new Date().toISOString(),
                });
              }
              const libKeyGen = registry.getLibraryKey(dependency.libName, dependency.commit);
              if (!registry.getLibrary(libKeyGen)) {
                const sharedSize = await getDirSize(sharedPath);
                registry.addLibrary({
                  libName: dependency.libName, commit: dependency.commit, branch: dependency.branch,
                  url: dependency.url, platforms: [GENERAL_PLATFORM], size: sharedSize,
                  isGeneral: true,
                  referencedBy: [], createdAt: new Date().toISOString(), lastAccess: new Date().toISOString(),
                });
              }
              generalDependencyKeys.add(dependencyIdentityKey(dependency, localPath));
              hint(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - General 库，整目录链接`);
            } catch {
              warn(`${dependency.libName} (${dependency.commit.slice(0, 7)}) - 本地目录不含任何内容，跳过`);
            }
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
          const { missingRequested: missing } = await resolveRequestedStoreState(
            dependency, requestedPlatforms, configVars
          );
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
              downloadResult = await codepac.downloadToTemp({
                url: dependency.url, commit: dependency.commit, branch: dependency.branch,
                libName: dependency.libName, platforms: missing, sparse: dependency.sparse, vars: configVars,
                useGitLightweightDownload: gitLightweightDownload,
                onTempDirCreated: (_tempDir, libDir) => { linkNewMonitor.start(libDir); },
                onHeartbeat: (message) => { linkNewMonitor.heartbeat(message); },
              });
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
                });
                await registerNestedLibraries(
                  linkNewAbsorbResult.nestedLibraries,
                  implicitStoreReferences,
                  implicitOwner
                );
                const repaired = filteredDownloaded.filter((platform) => repairRequiredSet.has(platform));
                if (repaired.length > 0) {
                  warn(`${dependency.libName} ${repaired.join(', ')} 本地缓存不完整，已重新下载`);
                }
              }
            } finally {
              await cleanupDownloadTempDir(downloadResult.tempDir, {
                libName: dependency.libName,
                commit: dependency.commit,
                stage: 'link-new-import',
              });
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
            await linkGeneralDirectory(tx, localPath, sharedPath);
            await ensureLinkedRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              [GENERAL_PLATFORM],
              true
            );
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
            const lnLibKey = registry.getLibraryKey(dependency.libName, dependency.commit);
            const lnLib = registry.getLibrary(lnLibKey);
            if (lnLib) {
              const unavailable = lnLib.unavailablePlatforms || [];
              const missingRequested = resolveRequestedPlatformsByActual(
                requestedPlatforms,
                dependency.sparse,
                availablePlatforms,
                configVars
              ).missingRequested;
              for (const requestedPlatform of missingRequested) {
                if (!unavailable.includes(requestedPlatform)) unavailable.push(requestedPlatform);
              }
              registry.updateLibrary(lnLibKey, { unavailablePlatforms: unavailable });
            }
            break;
          } else {
            await linkPlatformDirectory(tx, localPath, linkNewCommitPath, linkNewExisting);
            await ensureLinkedRegistryState(
              dependency.libName,
              dependency.commit,
              dependency.branch,
              dependency.url,
              linkNewExisting,
              false
            );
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
        info(`开始并行下载 ${toDownload.length} 个库 (最多 ${concurrency} 个并发)...`);
        blank();

        const isTTY = process.stdout.isTTY ?? false;
        const multiBarManager = isTTY ? new MultiBarManager() : null;
        const downloadLimit = pLimit(concurrency);

        const results = await runParallelDownloadBatch(
          () => toDownload.map((item) =>
            downloadLimit(async () => {
            const { dependency, localPath, repairRequiredPlatforms = [] } = item;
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
              const {
                actualExisting: existing,
                missingRequested: missing,
                satisfiedRequested,
              } = await resolveRequestedStoreState(dependency, requestedPlatforms, configVars);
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
                await linkPlatformDirectory(tx, localPath, storeCommitPath, existing);
                await ensureLinkedRegistryState(
                  dependency.libName,
                  dependency.commit,
                  dependency.branch,
                  dependency.url,
                  existing,
                  false
                );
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
                downloadResult = await codepac.downloadToTemp({
                  url: dependency.url, commit: dependency.commit, branch: dependency.branch,
                  libName: dependency.libName, platforms: dlToDownload, sparse: dependency.sparse,
                  vars: configVars,
                  useGitLightweightDownload: gitLightweightDownload,
                  onTempDirCreated: (_tempDir, libDir) => { downloadMonitor.start(libDir); },
                  onHeartbeat: (message) => { downloadMonitor.heartbeat(message); },
                });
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
                clearSatisfiedAutoUnavailablePlatforms(registry, dependency, assessment.satisfiedRequested);

                if (assessment.isPureGeneral) {
                  upsertLibraryAvailability(dependency, {
                    platforms: [GENERAL_PLATFORM],
                    isGeneral: true,
                  });
                  await new StoreImportService(registry, storePath).importGeneral({
                    libDir: downloadResult.libDir,
                    libName: dependency.libName,
                    commit: dependency.commit,
                    branch: dependency.branch,
                    url: dependency.url,
                    sourceKind: 'download',
                  });
                  const sharedPath = path.join(storeCommitPath, '_shared');
                  await linkGeneralDirectory(tx, localPath, sharedPath);
                  await ensureLinkedRegistryState(
                    dependency.libName,
                    dependency.commit,
                    dependency.branch,
                    dependency.url,
                    [GENERAL_PLATFORM],
                    true
                  );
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
                  upsertLibraryAvailability(dependency, {
                    unavailablePlatforms: updatedUnavailable,
                    isGeneral: false,
                  });
                  pLog.warn(`${dependency.libName} 平台 [${newUnavailable.join(', ')}] 远程不存在，已记录`);
                }

                if (filteredDownloaded.length > 0) {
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
                  });
                  await registerNestedLibraries(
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

                await linkPlatformDirectory(tx, localPath, storeCommitPath, linkPlatforms);
                await ensureLinkedRegistryState(
                  dependency.libName,
                  dependency.commit,
                  dependency.branch,
                  dependency.url,
                  linkPlatforms,
                  false
                );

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
                await cleanupDownloadTempDir(downloadResult.tempDir, {
                  libName: dependency.libName,
                  commit: dependency.commit,
                  stage: 'parallel-download-import',
                });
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
    const actions = selectedActions;

    const nestedLinkedDeps: NestedLinkedDep[] = [];

    if (actions.length > 0) {
      blank();
      separator();
      info(`发现 ${actions.length} 个嵌套依赖配置`);

      const nestedContext: NestedContext = {
        depth: 0,
        processedConfigs: new Set([buildActionVisitKey(configPath, path.dirname(configPath))]),
        platforms,
        codepacPlatforms,
        vars: configVars,
      };
      const thirdPartyDir = path.dirname(configPath);

      for (const action of actions) {
        await processAction(action, nestedContext, configPath, thirdPartyDir, {
          tx, registry, projectRoot, storePath, dryRun, download, yes,
          gitLightweightDownload, skipActions: new Set(params.skipActions ?? []),
          scope, generalDependencyKeys, implicitStoreReferences, downloadedLibs, nestedLinkedDeps,
        });
      }
    }

    // 10. 同步 cache 文件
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
    const linkedDeps: LinkScopeResult['linkedDeps'] = [];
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
      await recordLinkedDependency(
        linkedDeps,
        item.dependency,
        item.localPath,
        storeCommitPath,
        projectRoot,
        generalDependencyKeys.has(dependencyIdentityKey(item.dependency, item.localPath)),
        scope
      );
    }

    return {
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
  const {
    absolutePath,
    normalizedPath,
    configPath: discoveredConfigPath,
  } = await resolveProjectRootPath(projectPath);

  // === 阶段 1: 初始化 ===
  const cfg = await config.load({ migrate: !options.dryRun });
  if (options.dryRun && cfg && config.checkConfigVersion(cfg) === 'migrate') {
    throw new Error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
  }
  if (cfg?.logLevel) setLogLevel(cfg.logLevel);
  if (cfg?.proxy) setProxyConfig(cfg.proxy);
  const concurrency = cfg?.concurrency ?? 5;
  const gitLightweightDownload = cfg?.gitLightweightDownload ?? true;

  // 必须先恢复 Registry 文件和项目目录，再加载内存登记并据此选择平台与配置。
  if (!options.dryRun) {
    while (true) {
      const pendingTx = await Transaction.findPending();
      if (!pendingTx) break;
      warn(`发现未完成的事务 (${pendingTx.id.slice(0, 8)})`);
      info('正在尝试回滚...');
      try {
        const rollbackErrors = await pendingTx.rollback();
        if (rollbackErrors.length > 0) {
          for (const rollbackError of rollbackErrors) {
            error(`[transaction] 历史事务恢复失败: transaction=${pendingTx.id}, detail=${rollbackError}`);
          }
          throw new Error(`未完成事务 ${pendingTx.id.slice(0, 8)} 仍有 ${rollbackErrors.length} 项未恢复`);
        }
        success('事务回滚完成');
      } catch (err) {
        error(`回滚失败: ${(err as Error).message}`);
        hint('请手动检查 Store 和项目目录状态');
        throw err;
      }
    }
  } else {
    const pendingTransactions = await Transaction.getPendingTransactions();
    debug(
      `[link] dry-run 跳过事务恢复与事务日志创建: pending=${pendingTransactions.length}`
    );
  }

  const registry = getRegistry();
  await registry.load({ migrate: !options.dryRun });
  const existingProject = registry.getProjectByPath(normalizedPath);
  const rememberedPlatforms = existingProject?.platforms;

  // 确定平台列表
  let platforms: string[];
  if (options.platform && options.platform.length > 0) {
    platforms = parsePlatformArgs(options.platform);
  } else if (!options.yes && process.stdout.isTTY) {
    const selectedPlatforms = await selectPlatforms(rememberedPlatforms);
    if (selectedPlatforms === PROMPT_CANCELLED) {
      info('已取消');
      return;
    }
    platforms = selectedPlatforms;
    if (platforms.length === 0) {
      error('至少需要选择一个平台');
      process.exit(EXIT_CODES.MISUSE);
    }
  } else {
    error('非交互模式下必须使用 -p 指定平台');
    hint('示例: tanmi-dock link -p mac ios');
    process.exit(EXIT_CODES.MISUSE);
  }

  // 检查项目路径
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isDirectory()) {
      error(`路径不是目录: ${absolutePath}`);
      process.exit(EXIT_CODES.NOINPUT);
    }
  } catch (err) {
    if (isPathMissingError(err)) error(`路径不存在: ${absolutePath}`);
    else {
      error(
        `项目路径无法访问: path=${absolutePath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
        `message=${(err as Error).message}`
      );
    }
    process.exit(EXIT_CODES.NOINPUT);
  }

  // 发现可选配置文件，扫描位置跟随实际主配置所在目录。
  const configDiscovery = discoveredConfigPath
    ? await findAllCodepacConfigs(path.dirname(discoveredConfigPath))
    : null;
  let selectedOptionalConfigs: OptionalConfigInfo[] = [];

  if (configDiscovery && configDiscovery.optionalConfigs.length > 0) {
    if (options.config && options.config.length > 0) {
      for (const configName of options.config) {
        const found = configDiscovery.optionalConfigs.find(c => c.name === configName);
        if (!found) {
          error(`找不到指定的配置: ${configName}`);
          hint(`可用配置: ${configDiscovery.optionalConfigs.map(c => c.name).join(', ')}`);
          process.exit(EXIT_CODES.MISUSE);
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
        info('已取消');
        return;
      }
      selectedOptionalConfigs = selected;
    } else {
      error('发现可选配置文件，非交互模式下必须使用 --config 或 --yes 参数');
      hint(`可用配置: ${configDiscovery.optionalConfigs.map(c => c.name).join(', ')}`);
      hint(`示例: td link --config ${configDiscovery.optionalConfigs[0].name}`);
      hint('或使用 --yes 跳过可选配置');
      process.exit(EXIT_CODES.MISUSE);
    }
  }

  // 查找主配置文件
  const mainConfigPath = discoveredConfigPath;
  if (!mainConfigPath) {
    error(`找不到 codepac-dep.json 配置文件，已搜索: 3rdparty, .`);
    process.exit(EXIT_CODES.DATAERR);
  }

  // === 阶段 2: Submodule 检测 ===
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

  // === 阶段 3: 规范化 + 事务准备 ===
  const normalizedRoot = normalizedPath;
  const wasNormalized = normalizedRoot !== absolutePath;

  if (wasNormalized) {
    info(`项目根目录规范化: ${absolutePath} → ${normalizedRoot}`);
    const oldHash = registry.hashPath(absolutePath);
    const oldProject = registry.getProject(oldHash);
    if (oldProject) {
      info('迁移旧的项目登记...');
      registry.removeProject(oldHash);
    }
  }

  const absConfigPath = path.resolve(normalizedRoot, getRelativeConfigPath(normalizedRoot, mainConfigPath));
  const allProjects = registry.listProjects();
  for (const proj of allProjects) {
    if (pathsEqual(proj.path, normalizedRoot)) continue;
    const projAbsConfig = path.resolve(proj.path, proj.configPath);
    if (pathsEqual(projAbsConfig, absConfigPath)) {
      info(`清理重复登记: ${proj.path}`);
      registry.removeProject(registry.hashPath(proj.path));
    }
  }

  const finalPath = normalizedRoot;

  const storePath = await store.getStorePath();
  if (!options.dryRun) {
    const recovered = await new SpaceService(registry, storePath)
      .createCleanupExecutor()
      .recoverPending();
    debug(`[link] 清理日志恢复完成: recovered=${recovered}, store=${storePath}`);
  }
  const projectHash = registry.hashPath(finalPath);
  const tx = new Transaction(finalPath, storePath);
  if (!options.dryRun) await tx.begin();
  let transactionCommitted = false;
  let projectRegistrySnapshot: ReturnType<typeof registry.snapshotState> | undefined;
  let projectRegistryStage = 'linking';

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
    });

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
        });
      }
      return;
    }

    // Submodule scopes
    const subResults: LinkScopeResult[] = [];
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
      });
      subResults.push(subResult);
    }

    // === 阶段 5: 合并结果、注册项目 ===
    projectRegistrySnapshot = registry.snapshotState();
    projectRegistryStage = 'assembling-project-references';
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
    const allLinkedDeps = deduplicateDependencyRefs([
      ...currentLinkedDeps,
      ...retainedLinkedDeps,
    ]);
    const implicitStoreReferences = mergeProjectImplicitStoreReferences(
      existingProject,
      projectHash,
      allLinkedDeps,
      [
        ...mainResult.implicitStoreReferences,
        ...subResults.flatMap((result) => result.implicitStoreReferences),
      ],
      registry
    );

    // 更新项目信息
    const relConfigPath = getRelativeConfigPath(finalPath, mainConfigPath);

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

    await tx.prepareFileReplacement(getRegistryPath(), 'registry-save');
    projectRegistryStage = 'saving-registry';
    await registry.save();
    projectRegistryStage = 'committing-project-transaction';
    await tx.commit();
    transactionCommitted = true;

    // === 阶段 6: 统计报告 ===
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
              const plan = await spaceService.buildCleanupPlan({
                reason: 'capacity',
                selections: cleanup.selections,
                requireUnreferenced: true,
              });
              for (const planWarning of plan.warnings) warn(`[space] ${planWarning}`);
              blank();
              info(`正在执行清理计划 ${plan.id}...`);
              const cleanupResult = await spaceService.createCleanupExecutor().execute(plan);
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
    await checkForUpdates();
  } catch (err) {
    if (transactionCommitted) {
      error(
        `[link] 链接事务提交后的处理失败: transaction=${tx.id}, state=committed, message=${(err as Error).message}`
      );
      hint('依赖链接和项目登记已经完成，本次不会回滚；后续运行会继续清理事务产物');
      process.exit(1);
    }
    // 链接过程出错，回滚事务
    error(`链接失败: ${(err as Error).message}`);
    if (projectRegistrySnapshot) {
      error(
        `[link-registry] 项目登记失败: transaction=${tx.id}, stage=${projectRegistryStage}, ` +
        `project=${projectHash}, message=${(err as Error).message}`
      );
    }
    hintStoreRepairCommand(err as Error);
    if (!options.dryRun) {
      warn('正在回滚事务...');
      try {
        const rollbackErrors = await tx.rollback();
        if (rollbackErrors.length === 0) {
          success('事务已回滚');
        } else {
          error(`事务回滚未完成: transaction=${tx.id}, failedOperations=${rollbackErrors.length}`);
          for (const rollbackError of rollbackErrors) {
            error(`[transaction] 当前事务恢复失败: transaction=${tx.id}, detail=${rollbackError}`);
          }
          hint('事务日志已保留，请停止修改项目并重新运行 td link 触发恢复');
        }
      } catch (rollbackErr) {
        error(`回滚失败: ${(rollbackErr as Error).message}`);
        hint('请手动检查 Store 和项目目录状态');
      }
    }
    if (projectRegistrySnapshot) {
      registry.restoreState(projectRegistrySnapshot);
      debug(
        `[link-registry] 项目登记内存恢复完成: transaction=${tx.id}, project=${projectHash}, ` +
        `stage=${projectRegistryStage}`
      );
    }
    process.exit(1);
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
  url: string = ''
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

  // 计算 _shared 完整性信息并注册
  const integrity = await store.captureIntegrity(libName, commit, SHARED_PLATFORM);
  if (existingEntry) {
    registry.updateStore(storeKey, {
      branch: existingEntry.branch || branch,
      url: existingEntry.url || url,
      ...integrity,
      lastAccess: new Date().toISOString(),
    });
  } else {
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
  }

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

async function syncLibraryInfo(
  libName: string,
  commit: string,
  branch: string,
  url: string,
  platforms: string[],
  isGeneral: boolean
): Promise<void> {
  const registry = getRegistry();
  const libKey = registry.getLibraryKey(libName, commit);
  const existingLibrary = registry.getLibrary(libKey);
  const normalizedPlatforms = [...new Set(platforms)];

  let totalSize = 0;
  for (const platform of normalizedPlatforms) {
    totalSize += await store.getSize(libName, commit, platform);
  }

  if (!existingLibrary) {
    registry.addLibrary({
      libName,
      commit,
      branch,
      url,
      platforms: normalizedPlatforms,
      size: totalSize,
      isGeneral,
      referencedBy: [],
      createdAt: new Date().toISOString(),
      lastAccess: new Date().toISOString(),
    });
    return;
  }

  registry.updateLibrary(libKey, {
    branch: branch || existingLibrary.branch,
    url: url || existingLibrary.url,
    platforms: normalizedPlatforms,
    size: totalSize,
    isGeneral,
    lastAccess: new Date().toISOString(),
  });
}

async function resolveStoredPlatforms(
  libName: string,
  commit: string,
  fallbackPlatforms: string[]
): Promise<string[]> {
  const storePath = await config.getStorePath();
  if (!storePath) {
    return [...new Set(fallbackPlatforms)];
  }

  const commitPath = path.join(storePath, libName, commit);
  try {
    const entries = await fs.readdir(commitPath, { withFileTypes: true });
    const storedPlatforms = entries
      .filter(entry => entry.isDirectory() && KNOWN_PLATFORM_VALUES.includes(entry.name))
      .map(entry => entry.name);

    return storedPlatforms.length > 0 ? storedPlatforms : [...new Set(fallbackPlatforms)];
  } catch (err) {
    if (isPathMissingError(err)) return [...new Set(fallbackPlatforms)];
    error(
      `[link-registry] Store 平台枚举失败: lib=${libName}, commit=${commit}, path=${commitPath}, ` +
      `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
    );
    throw err;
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
      throw new Error(
        `项目库应为包含平台链接的物理目录: isDirectory=${stat.isDirectory()}, isSymbolicLink=${stat.isSymbolicLink()}`
      );
    }
    const entries = await fs.readdir(localPath, { withFileTypes: true });
    const linkedPlatforms: string[] = [];
    for (const entry of entries) {
      if (!KNOWN_PLATFORM_VALUES.includes(entry.name)) continue;
      const entryPath = path.join(localPath, entry.name);
      if (!entry.isSymbolicLink()) {
        throw new Error(`平台项不是符号链接: platform=${entry.name}, path=${entryPath}`);
      }
      const rawTarget = await fs.readlink(entryPath);
      const target = path.resolve(localPath, rawTarget);
      const expectedTarget = path.join(storeCommitPath, entry.name);
      if (!pathsEqual(target, expectedTarget)) {
        throw new Error(
          `平台链接目标不属于当前 Store 版本: platform=${entry.name}, path=${entryPath}, target=${target}, expected=${expectedTarget}`
        );
      }
      linkedPlatforms.push(entry.name);
      debug(
        `[link-registry] 真实平台链接确认: lib=${libName}, commit=${commit}, platform=${entry.name}, path=${entryPath}, target=${target}`
      );
    }
    if (linkedPlatforms.length === 0) {
      throw new Error('项目目录中没有指向当前 Store 版本的平台链接');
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
    error(`[link-registry] 真实平台核对失败: ${message}`);
    throw new Error(message, { cause: err });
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
  const status = await linker.getPathStatus(input.localPath, expectedTarget);
  const materialized =
    status === 'directory' &&
    (await isMaterializedStoreDirectory(input.localPath, expectedTarget));
  if (status !== 'linked' && !materialized) {
    const message =
      `无法确认项目 General 引用: lib=${input.libName}, commit=${input.commit}, ` +
      `local=${input.localPath}, expected=${expectedTarget}, status=${status}`;
    error(`[link-registry] General 链接核对失败: ${message}`);
    throw new Error(message);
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

async function ensureLinkedRegistryState(
  libName: string,
  commit: string,
  branch: string,
  url: string,
  platforms: string[],
  isGeneral: boolean
): Promise<void> {
  const linkedPlatforms = isGeneral ? [GENERAL_PLATFORM] : [...new Set(platforms)];
  const libraryPlatforms = isGeneral
    ? [GENERAL_PLATFORM]
    : await resolveStoredPlatforms(libName, commit, linkedPlatforms);

  for (const platform of linkedPlatforms) {
    await ensureStoreInfo(libName, commit, platform, branch, url);
  }

  if (!isGeneral) {
    await registerSharedStore(libName, commit, branch, url);
  }

  await syncLibraryInfo(libName, commit, branch, url, libraryPlatforms, isGeneral);
}

/**
 * 注册嵌套依赖到 Registry
 * absorbLib 递归吸收嵌套依赖时只做文件操作，此函数负责 Registry 注册
 */
async function registerNestedLibraries(
  nestedLibraries: NestedAbsorbInfo[],
  references: ImplicitStoreReferenceAccumulator,
  owner: NonNullable<ImplicitStoreReference['owner']>
): Promise<void> {
  if (nestedLibraries.length === 0) return;

  debug(`注册 ${nestedLibraries.length} 个嵌套依赖: ${nestedLibraries.map(n => n.libName).join(', ')}`);
  const registry = getRegistry();

  // 注意：嵌套依赖从父库的 dependencies/ 目录递归发现，无法获取原始的 branch/url 信息
  // 使用空字符串作为占位符，代码中使用 if (entry.branch) 检查时会正确返回 false
  for (const nested of nestedLibraries) {
    if (nested.isGeneral) {
      // General 库：单个 StoreEntry
      const storeKey = registry.getStoreKey(nested.libName, nested.commit, GENERAL_PLATFORM);
      if (!registry.getStore(storeKey)) {
        const integrity = await store.captureIntegrity(nested.libName, nested.commit, GENERAL_PLATFORM);
        registry.addStore({
          libName: nested.libName,
          commit: nested.commit,
          platform: GENERAL_PLATFORM,
          branch: '',
          url: '',
          ...integrity,
          usedBy: [],
          createdAt: new Date().toISOString(),
          lastAccess: new Date().toISOString(),
        });
      }
      addImplicitStoreReference(references, owner, storeKey);

      // 兼容旧结构：LibraryInfo
      const libKey = registry.getLibraryKey(nested.libName, nested.commit);
      if (!registry.getLibrary(libKey)) {
        registry.addLibrary({
          libName: nested.libName,
          commit: nested.commit,
          branch: '',
          url: '',
          platforms: [GENERAL_PLATFORM],
          size: nested.size,
          isGeneral: true,
          referencedBy: [],
          createdAt: new Date().toISOString(),
          lastAccess: new Date().toISOString(),
        });
      }
    } else {
      // 平台库：每个平台一个 StoreEntry
      for (const platform of nested.platforms) {
        const storeKey = registry.getStoreKey(nested.libName, nested.commit, platform);
        if (!registry.getStore(storeKey)) {
          const integrity = await store.captureIntegrity(nested.libName, nested.commit, platform);
          registry.addStore({
            libName: nested.libName,
            commit: nested.commit,
            platform,
            branch: '',
            url: '',
            ...integrity,
            usedBy: [],
            createdAt: new Date().toISOString(),
            lastAccess: new Date().toISOString(),
          });
        }
        addImplicitStoreReference(references, owner, storeKey);
      }

      // 注册 _shared 目录（如果存在）
      await registerSharedStore(nested.libName, nested.commit, '', '');

      // 兼容旧结构：LibraryInfo
      const libKey = registry.getLibraryKey(nested.libName, nested.commit);
      if (!registry.getLibrary(libKey)) {
        registry.addLibrary({
          libName: nested.libName,
          commit: nested.commit,
          branch: '',
          url: '',
          platforms: nested.platforms,
          size: nested.size,
          isGeneral: false,
          referencedBy: [],
          createdAt: new Date().toISOString(),
          lastAccess: new Date().toISOString(),
        });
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
    const status = await linker.getPathStatus(localPath, expectedTarget);
    switch (status) {
      case 'linked': return 'linked';
      case 'wrong_link':
      case 'broken_link': return 'relink';
      case 'directory':
        return (await isMaterializedStoreDirectory(localPath, expectedTarget))
          ? 'linked'
          : 'replace';
      case 'missing':
      default: return 'link_new';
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
  repairStore = true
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

    // 检查 Store 中是否有任意请求的平台（支持 sparse 承载目录）
    const {
      actualExisting: rawExisting,
      satisfiedRequested,
    } = await resolveRequestedStoreState(dep, requestedPlatforms, vars, repairStore);
    const registry = getRegistry();
    const libKey = registry.getLibraryKey(dep.libName, dep.commit);
    const library = registry.getLibrary(libKey);

    // 完整性校验：验证 existing 平台的文件完整性
    const { valid: verifiedExisting, corrupted, repairRequired } = await verifyExistingPlatforms(dep.libName, dep.commit, rawExisting);

    // 清除损坏的平台数据
    if (repairStore && (corrupted.length > 0 || repairRequired.length > 0)) {
      await executeLinkStoreRepair(
        dep,
        [...new Set([...corrupted, ...repairRequired])],
        { category: 'classified-platform-corruption' }
      );
    }

    let existing = verifiedExisting;
    const repairRequiredPlatforms = [...repairRequired];
    if (
      library?.isGeneral === true &&
      !(await hasRequestedPlatformContent(dep, requestedPlatforms, vars))
    ) {
      if (repairStore) await prepareGeneralStoreRepair(dep, repairRequiredPlatforms);
    }
    if (repairStore && existing.length > 0) {
      const sharedRepairPlatforms = await prepareSharedStoreRepair(dep, existing, repairRequiredPlatforms);
      if (sharedRepairPlatforms.length > 0) {
        existing = existing.filter((platform) => !sharedRepairPlatforms.includes(platform));
      }
    }
    // 也检查是否为 General 库（有 _shared 且有内容）
    const isGeneral = await resolveLibraryGeneralState(dep, requestedPlatforms, vars, repairStore);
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

          if (platformSymlinks.length > 0) {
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
  /** codepac 变量定义（用于解析 sparse 中的变量引用） */
  vars?: Record<string, string>;
  /** 是否使用 Git 非完整拉取以降低下载空间消耗 */
  useGitLightweightDownload?: boolean;
  /** 因缺少可信完整性记录而触发的自动修复平台 */
  repairRequiredPlatforms?: string[];
}

interface SupplementResult {
  downloaded: string[];
  unavailable: string[];
  nestedLibraries: NestedAbsorbInfo[];
}

async function supplementMissingPlatforms(
  dependency: ParsedDependency,
  platforms: string[],
  registry: ReturnType<typeof getRegistry>,
  tx: Transaction,
  options: SupplementOptions = {}
): Promise<SupplementResult> {
  const result: SupplementResult = { downloaded: [], unavailable: [], nestedLibraries: [] };
  const blockedPlatforms = getBlockedRequestedPlatforms(registry, dependency, platforms, options.vars);
  const requestedPlatforms = platforms.filter(
    (platform) => !blockedPlatforms.includes(platform)
  );
  const repairRequiredPlatforms = new Set(options.repairRequiredPlatforms ?? []);

  // 1. 检查平台完整性
  const { missingRequested, satisfiedRequested } = await resolveRequestedStoreState(
    dependency,
    requestedPlatforms,
    options.vars
  );
  const missing = missingRequested;

  if (missing.length === 0) {
    clearSatisfiedAutoUnavailablePlatforms(registry, dependency, satisfiedRequested);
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
    const downloadResult = await codepac.downloadToTemp({
      url: dependency.url,
      commit: dependency.commit,
      branch: dependency.branch,
      libName: dependency.libName,
      platforms: toDownload,
      sparse: dependency.sparse,
      vars: options.vars,
      useGitLightweightDownload: options.useGitLightweightDownload,
    });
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
        upsertLibraryAvailability(dependency, {
          unavailablePlatforms: newUnavailable,
          isGeneral: false,
        });
        warn(`${dependency.libName} 平台 [${notFound.join(', ')}] 远程不存在，已记录`);
      }

      // 7. 吸收下载的内容到 Store（不做链接，由调用者负责）
      if (downloaded.length > 0) {
        const storePath = await store.getStorePath();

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
        });

        // 收集嵌套依赖（由调用者负责注册）
        result.nestedLibraries.push(...supplementAbsorbResult.nestedLibraries);

        // 8. 更新 Registry StoreEntry
        for (const platform of downloaded) {
          const storeKey = registry.getStoreKey(dependency.libName, dependency.commit, platform);
          if (!registry.getStore(storeKey)) {
            const integrity = await store.captureIntegrity(dependency.libName, dependency.commit, platform);
            registry.addStore({
              libName: dependency.libName,
              commit: dependency.commit,
              platform,
              branch: dependency.branch,
              url: dependency.url,
              ...integrity,
              usedBy: [],
              createdAt: new Date().toISOString(),
              lastAccess: new Date().toISOString(),
            });
          }
        }

        // 注册 _shared 目录（如果存在）
        await registerSharedStore(dependency.libName, dependency.commit, dependency.branch, dependency.url);

        if (repaired.length === 0) {
          success(`${dependency.libName} 已补充平台 [${downloaded.join(', ')}]`);
        }
      }
    } finally {
      await cleanupDownloadTempDir(downloadResult.tempDir, {
        libName: dependency.libName,
        commit: dependency.commit,
        stage: 'supplement-import',
      });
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
}

/**
 * 处理单个 action（嵌套依赖）
 * @param action action 配置
 * @param context 嵌套上下文
 * @param thirdPartyDir 3rdparty 目录路径
 * @param options 处理选项
 */
async function processAction(
  action: ActionConfig,
  context: NestedContext,
  parentConfigPath: string,
  parentTargetDir: string,
  options: ProcessActionOptions
): Promise<void> {
  const indent = '  '.repeat(context.depth);

  if (action.name && options.skipActions.has(action.name)) {
    info(`${indent}跳过嵌套 action: name=${action.name}, 原因=skip-action`);
    debug(
      `${indent}CodePac action 跳过: name=${action.name}, command=${action.command}, skipActions=${Array.from(options.skipActions).join(',')}`
    );
    return;
  }

  // 1. 解析 action 命令和执行计划
  let plan: ActionExecutionPlan;
  try {
    plan = buildActionExecutionPlan(action, {
      parentConfigPath,
      parentTargetDir,
      inheritedCodepacPlatforms: context.codepacPlatforms ?? context.platforms,
    });
  } catch (err) {
    warn(`${indent}跳过嵌套 action: name=${action.name ?? '(未命名)'}, 原因=无法解析命令, message=${(err as Error).message}`);
    debug(`${indent}CodePac action 解析失败: command=${action.command}`);
    return;
  }

  const libsDisplay = plan.libraries.length > 0 ? plan.libraries.join(', ') : '全部依赖';
  info(`${indent}处理嵌套 action: name=${plan.actionName ?? '(未命名)'}, config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}, libs=[${libsDisplay}]`);
  debug(
    `${indent}CodePac action 执行计划: command=${plan.command}, parentConfig=${parentConfigPath}, parentTarget=${parentTargetDir}, parsedConfigDir=${plan.configDir}, parsedTargetDir=${plan.targetDir}, resolvedConfig=${plan.nestedConfigPath}, resolvedTarget=${plan.nestedTargetDir}, inheritedPlatforms=${formatActionPlatforms(plan.inheritedPlatforms)}, effectivePlatforms=${formatActionPlatforms(plan.effectiveCodepacPlatforms)}, explicitPlatform=${plan.parsed.hasExplicitPlatform}, fullgit=${plan.parsed.hasExplicitFullGit}, unshallow=${plan.parsed.hasExplicitUnshallow}, disable_sparse=${plan.parsed.hasExplicitDisableSparse}`
  );

  // 2. 循环检测
  const visitKey = buildActionVisitKey(plan.nestedConfigPath, plan.nestedTargetDir);
  if (context.processedConfigs.has(visitKey)) {
    warn(`${indent}  跳过嵌套 action: name=${plan.actionName ?? '(未命名)'}, 原因=循环配置, config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}`);
    return;
  }
  context.processedConfigs.add(visitKey);

  // 3. 检查配置文件是否存在
  try {
    await fs.access(plan.nestedConfigPath);
  } catch (err) {
    if (isPathMissingError(err)) {
      warn(`${indent}  跳过嵌套 action: name=${plan.actionName ?? '(未命名)'}, 原因=配置不存在, config=${plan.nestedConfigPath}`);
      hint(`${indent}  请确保 ${plan.configDir} 库已被下载`);
      return;
    }
    error(
      `${indent}嵌套 action 配置访问失败: name=${plan.actionName ?? '(未命名)'}, ` +
      `config=${plan.nestedConfigPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
      `message=${(err as Error).message}`
    );
    throw err;
  }

  // 4. 提取指定库的依赖
  let nestedResult;
  try {
    nestedResult = await extractNestedDependencies(plan.nestedConfigPath, plan.libraries, {
      platforms: plan.effectiveCodepacPlatforms,
      configPath: plan.nestedConfigPath,
    });
  } catch (err) {
    warn(`${indent}  跳过嵌套 action: name=${plan.actionName ?? '(未命名)'}, 原因=解析配置失败, message=${(err as Error).message}`);
    return;
  }

  const { dependencies, vars, nestedActions } = nestedResult;

  if (dependencies.length === 0) {
    warn(`${indent}  跳过嵌套 action: name=${plan.actionName ?? '(未命名)'}, 原因=未找到依赖, libs=[${libsDisplay}], config=${plan.nestedConfigPath}`);
    return;
  }

  info(`${indent}  嵌套 action 命中 ${dependencies.length} 个依赖，继承平台: ${formatActionPlatforms(plan.inheritedPlatforms)}, 生效平台: ${formatActionPlatforms(plan.effectiveCodepacPlatforms)}`);

  // 5. 合并变量
  const mergedVars = { ...context.vars, ...vars };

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
    context: { ...context, codepacPlatforms: plan.effectiveCodepacPlatforms, vars: mergedVars },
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
      processedConfigs: context.processedConfigs,
      platforms: context.platforms,
      codepacPlatforms: plan.effectiveCodepacPlatforms,
      vars: mergedVars,
    };

    for (const nestedAction of nestedActions) {
      await processAction(nestedAction, nestedContext, plan.nestedConfigPath, plan.nestedTargetDir, options);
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

function buildActionVisitKey(configPath: string, targetDir: string): string {
  return `${configPath}::${targetDir}`;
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
        });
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
          });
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

    // 检查本地状态
    let localExists = false;
    let localIsSymlink = false;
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
    if (initialStoreState.satisfiedRequested.length > 0) {
      clearSatisfiedAutoUnavailablePlatforms(registry, dep, initialStoreState.satisfiedRequested);
    }
    storeHas = existingPlatforms.length > 0;

    // 完整性校验：验证 existing 平台的文件完整性（与 classifyDependencies 同逻辑）
    if (existingPlatforms.length > 0) {
      const { valid: verifiedPlatforms, corrupted, repairRequired } = await verifyExistingPlatforms(
        dep.libName, dep.commit, existingPlatforms
      );
      existingPlatforms = verifiedPlatforms;
      repairRequiredPlatforms = repairRequired;
      if (corrupted.length > 0 || repairRequired.length > 0) {
        await executeLinkStoreRepair(
          dep,
          [...new Set([...corrupted, ...repairRequired])],
          { category: 'nested-platform-corruption' }
        );
      }
      storeHas = existingPlatforms.length > 0;
    }

    const nestedLibKey = registry.getLibraryKey(dep.libName, dep.commit);
    const nestedLibrary = registry.getLibrary(nestedLibKey);
    if (
      nestedLibrary?.isGeneral === true &&
      !(await hasRequestedPlatformContent(dep, availablePlatforms, vars))
    ) {
      const generalNeedsRepair = await prepareGeneralStoreRepair(dep, repairRequiredPlatforms);
      if (generalNeedsRepair) {
        storeHas = existingPlatforms.length > 0;
      }
    }
    if (existingPlatforms.length > 0) {
      const sharedRepairPlatforms = await prepareSharedStoreRepair(dep, existingPlatforms, repairRequiredPlatforms);
      if (sharedRepairPlatforms.length > 0) {
        existingPlatforms = existingPlatforms.filter((platform) => !sharedRepairPlatforms.includes(platform));
      }
      storeHas = existingPlatforms.length > 0;
    }

    let isGeneral = await resolveLibraryGeneralState(dep, availablePlatforms, vars);

    // 如果所有平台都已知不可用，跳过
    if (availablePlatforms.length === 0 && knownUnavailable.length > 0 && !isGeneral) {
      warn(`${indent}  ${dep.libName} - 平台 [${knownUnavailable.join(', ')}] 已按规则跳过`);
      continue;
    }

    // Store 没有，但本地是目录时，验证 commit 并尝试 absorb
    if (!storeHas && !isGeneral && localExists && !localIsSymlink) {
      const cfg = await config.load();
      const strategy = (cfg?.unverifiedLocalStrategy ?? 'download') as 'absorb' | 'download';

      const resolveResult = await resolveLocalAndAbsorb(localPath, dep.libName, dep.commit, {
        unverifiedStrategy: strategy,
        dryRun,
        indent,
        storeImporter: new StoreImportService(registry, storePath),
        branch: dep.branch,
        url: dep.url,
        onDelete: () => tx.preparePathReplacement(localPath, storeCommitPath),
      });

      if (resolveResult.action === 'absorbed' && !dryRun) {
        if (resolveResult.isGeneral) {
          isGeneral = true;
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
          await registerNestedLibraries(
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
              platformDownload = await codepac.downloadToTemp({
                url: dep.url,
                commit: dep.commit,
                branch: dep.branch,
                libName: dep.libName,
                platforms: availablePlatforms,
                sparse: dep.sparse,
                vars,
                useGitLightweightDownload: options.gitLightweightDownload,
              });

              const assessment = assessDownloadResult(
                availablePlatforms,
                dep.sparse,
                platformDownload,
                vars
              );
              clearSatisfiedAutoUnavailablePlatforms(registry, dep, assessment.satisfiedRequested);

              if (assessment.downloadedRequested.length > 0) {
                // 有平台内容 → 吸收平台目录，重新分类为平台库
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
                });
                await registerNestedLibraries(
                  nestedAbsorbResult.nestedLibraries,
                  implicitStoreReferences,
                  implicitOwner
                );
                existingPlatforms.push(...assessment.downloadedRequested);
                isGeneral = false;
                info(`${indent}  ${dep.libName} - 补充平台内容 [${assessment.downloadedRequested.join(', ')}]`);
              }
              if (platformDownload.cleanedPlatforms.length > 0) {
                hint(`${indent}  已过滤: ${platformDownload.cleanedPlatforms.join(', ')}`);
              }
            } catch (err) {
              if (platformDownload) throw err;
              // 下载失败，保持 General 分类
              warn(`${indent}  ${dep.libName} - 平台内容下载失败，保持 General 分类`);
            } finally {
              if (platformDownload) {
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
    }

    // 链接状态检查（与顶层 classifyDependencies 共享 classifyLinkStatus 逻辑）
    if (localExists && (storeHas || isGeneral)) {
      const linkStatus = await classifyLinkStatus(localPath, storeCommitPath, isGeneral, existingPlatforms);

      if (linkStatus === 'linked') {
        let linkedPlatforms = isGeneral ? [GENERAL_PLATFORM] : [...existingPlatforms];
        // 已链接，但需要检查是否需要补充缺失平台（与顶层依赖逻辑一致）
        if (!isGeneral) {
          const supplementResult = await supplementMissingPlatforms(
            dep,
            platforms,
            registry,
            tx,
            { vars, useGitLightweightDownload: options.gitLightweightDownload, repairRequiredPlatforms }
          );

          // 注册嵌套依赖
          if (supplementResult.nestedLibraries.length > 0) {
            await registerNestedLibraries(
              supplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner
            );
          }

          // 如果补充了新平台，需要重新链接
          if (supplementResult.downloaded.length > 0) {
            success(`${indent}  ${dep.libName} - 补充平台 [${supplementResult.downloaded.join(', ')}]`);

            // 合并所有平台并重新链接
            const allPlatforms = [...existingPlatforms, ...supplementResult.downloaded];
            linkedPlatforms = allPlatforms;
            if (!dryRun) {
              await linkPlatformDirectory(tx, localPath, storeCommitPath, allPlatforms);
            }

            success(`${indent}  ${dep.libName} - 重新链接完成 [${allPlatforms.join(', ')}]`);
          }
        }

        await ensureLinkedRegistryState(
          dep.libName,
          dep.commit,
          dep.branch,
          dep.url,
          linkedPlatforms,
          isGeneral
        );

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
        await linkGeneralDirectory(tx, localPath, sharedPath);
        await ensureLinkedRegistryState(
          dep.libName,
          dep.commit,
          dep.branch,
          dep.url,
          [GENERAL_PLATFORM],
          true
        );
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
          { vars, useGitLightweightDownload: options.gitLightweightDownload, repairRequiredPlatforms }
        );

        // 注册嵌套依赖
        if (supplementResult.nestedLibraries.length > 0) {
          await registerNestedLibraries(
            supplementResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner
          );
        }

        // 合并所有可链接的平台（已有 + 新下载）
        const allPlatforms = [...existingPlatforms, ...supplementResult.downloaded];

        // 如果补充了新平台，提示用户
        if (supplementResult.downloaded.length > 0) {
          success(`${indent}  ${dep.libName} - 补充平台 [${supplementResult.downloaded.join(', ')}]`);
        }

        await linkPlatformDirectory(tx, localPath, storeCommitPath, allPlatforms);
        await ensureLinkedRegistryState(
          dep.libName,
          dep.commit,
          dep.branch,
          dep.url,
          allPlatforms,
          false
        );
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
        (platform) => availablePlatforms.includes(platform) || platform === GENERAL_PLATFORM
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
          downloadResult = await codepac.downloadToTemp({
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
          });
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
        clearSatisfiedAutoUnavailablePlatforms(registry, dep, assessment.satisfiedRequested);

        if (assessment.isPureGeneral) {
          // General 库处理
          upsertLibraryAvailability(dep, {
            platforms: [GENERAL_PLATFORM],
            isGeneral: true,
          });
          await new StoreImportService(registry, storePath).importGeneral({
            libDir: downloadResult.libDir,
            libName: dep.libName,
            commit: dep.commit,
            branch: dep.branch,
            url: dep.url,
            sourceKind: 'download',
          });

          const sharedPath = path.join(storeCommitPath, '_shared');
          await linkGeneralDirectory(tx, localPath, sharedPath);
          await ensureLinkedRegistryState(
            dep.libName,
            dep.commit,
            dep.branch,
            dep.url,
            [GENERAL_PLATFORM],
            true
          );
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
          });
          await registerNestedLibraries(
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
          await ensureLinkedRegistryState(
            dep.libName,
            dep.commit,
            dep.branch,
            dep.url,
            assessment.downloadedRequested,
            false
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
            upsertLibraryAvailability(dep, {
              unavailablePlatforms: updatedUnavailable,
              platforms: assessment.downloadedRequested,
              isGeneral: false,
            });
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
          upsertLibraryAvailability(dep, {
            unavailablePlatforms: newUnavailable,
            isGeneral: false,
          });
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
        if (tempDir) {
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
 * 合并多个配置的依赖列表，去重（后者覆盖前者）
 * @param main 主配置的依赖列表
 * @param optional 可选配置的依赖列表
 * @returns 合并后的依赖列表
 */
function mergeDepLists(main: ParsedDependency[], optional: ParsedDependency[]): ParsedDependency[] {
  // 使用 Map 按 libName 去重，后者覆盖前者
  const depMap = new Map<string, ParsedDependency>();

  for (const dep of main) {
    depMap.set(dep.libName, dep);
  }

  for (const dep of optional) {
    const existing = depMap.get(dep.libName);
    if (existing && existing.commit !== dep.commit) {
      // 同名库但 commit 不同，警告用户可选配置覆盖了主配置
      warn(`${dep.libName}: 可选配置 commit (${dep.commit.slice(0, 7)}) 覆盖主配置 (${existing.commit.slice(0, 7)})`);
    }
    depMap.set(dep.libName, dep);
  }

  return Array.from(depMap.values());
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
): Promise<{ valid: string[]; corrupted: string[]; repairRequired: string[] }> {
  const valid: string[] = [];
  const corrupted: string[] = [];
  const repairRequired: string[] = [];
  const registry = getRegistry();

  for (const platform of existingPlatforms) {
    const storeKey = registry.getStoreKey(libName, commit, platform);
    const entry = registry.getStore(storeKey);
    const visiblePlatform = platform === GENERAL_PLATFORM ? '_shared' : platform;

    if (!entry) {
      repairRequired.push(platform);
      debug(`${libName} (${commit.slice(0, 7)}) ${visiblePlatform}: Store 缺少 Registry 记录，准备重新下载`);
      continue;
    }

    if (entry.fileCount === 0) {
      corrupted.push(platform);
      warn(`${libName} (${commit.slice(0, 7)}) ${visiblePlatform}: Store 记录为空`);
      continue;
    }

    if (entry.fileCount == null || !entry.contentHash) {
      repairRequired.push(platform);
      debug(
        `${libName} (${commit.slice(0, 7)}) ${visiblePlatform}: Store 缺少完整性记录，准备重新下载`
      );
      continue;
    }

    const result = await store.fullVerify(libName, commit, platform, {
      size: entry.size,
      fileCount: entry.fileCount,
      contentHash: entry.contentHash,
    });

    if (result.valid) {
      valid.push(platform);
    } else {
      corrupted.push(platform);
      warn(`${libName} (${commit.slice(0, 7)}) ${visiblePlatform}: 完整性校验失败 - ${result.reason}`);
    }
  }

  return { valid, corrupted, repairRequired };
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
