import crypto from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import {
  copyDirWithProgress,
  getDirSize,
  getDirectoryIntegrity,
  verifyCopiedDirectory,
} from '../utils/fs-utils.js';
import { debug, error, warn } from '../utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../types/index.js';
import {
  GENERAL_PLATFORM,
  KNOWN_PLATFORM_VALUES,
  SHARED_PLATFORM,
} from './platform.js';
import type RegistryManager from './registry.js';
import { hasVisibleContent } from './store.js';
import type {
  StoreImportJournalData,
  StoreImportTargetIntegrity,
} from './store-import-journal.js';
import { findUnknownIntegrityStores } from './store-integrity.js';
import { commitHashesIdentifySameRevision, detectLocalCommit } from '../utils/git.js';

export interface StoreMutationRequest {
  libDir: string;
  libName: string;
  commit: string;
  /** CodePac 更新时需要保留的相对目录。 */
  excludeDeleteDirs?: string[];
}

export interface PhysicalStoreRoot {
  logicalPath: string;
  physicalPath: string;
}

export interface DirectoryContentIdentity {
  integrityVersion: number;
  fileCount: number;
  nodeCount: number;
  contentHash: string;
}

const KNOWN_IMPORT_PLATFORMS = new Set(KNOWN_PLATFORM_VALUES);
export const STORE_REPOSITORY_METADATA_ENTRY = '.git';

export interface RepositoryMetadataIdentity {
  sourcePresent: boolean;
  targetPresent: boolean;
  sourceCommit?: string;
  targetCommit?: string;
}

export function sameStringMembers(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  if (new Set(left).size !== left.length || new Set(right).size !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

export function isPathInside(root: string, target: string, allowEqual = true): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const comparableRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const comparableTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const relative = path.relative(comparableRoot, comparableTarget);
  if (relative === '') return allowEqual;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

export interface ExcludedDirectoryMergeContext {
  previousRoot: string;
  storeRoot: PhysicalStoreRoot;
  registry: Pick<RegistryManager, 'getStore' | 'getStoreKey'>;
  transactionId: string;
}

/** 根据物理目标逐层匹配登记项，同时支持带目录层级的库名及 General 的 _shared 布局。 */
function findExcludedLinkStoreKey(
  resolvedTarget: string,
  context: ExcludedDirectoryMergeContext
): string | undefined {
  if (!isPathInside(context.storeRoot.physicalPath, resolvedTarget, false)) return;
  const segments = path.relative(context.storeRoot.physicalPath, resolvedTarget).split(path.sep);
  for (let platformIndex = 2; platformIndex < segments.length; platformIndex++) {
    const directory = segments[platformIndex];
    const platforms = directory === SHARED_PLATFORM
      ? [SHARED_PLATFORM, GENERAL_PLATFORM]
      : KNOWN_IMPORT_PLATFORMS.has(directory) ? [directory] : [];
    const nativeLibName = segments.slice(0, platformIndex - 1).join(path.sep);
    const libNames = [...new Set([nativeLibName, segments.slice(0, platformIndex - 1).join('/')])];
    const commit = segments[platformIndex - 1];
    for (const platform of platforms) {
      for (const libName of libNames) {
        const key = context.registry.getStoreKey(libName, commit, platform);
        const entry = context.registry.getStore(key);
        if (entry?.libName === libName && entry.commit === commit && entry.platform === platform) {
          return key;
        }
      }
    }
  }
}

/** 将旧目录中未被新来源覆盖的内容合并到新目录，保持 CodePac exclude_delete_dir 语义。 */
export async function mergeExcludedDirectory(
  previousPath: string,
  nextPath: string,
  context: ExcludedDirectoryMergeContext
): Promise<void> {
  const logContext = `transaction=${context.transactionId}, state=staging, source=${previousPath}, ` +
    `destination=${nextPath}, previousRoot=${context.previousRoot}, store=${context.storeRoot.physicalPath}`;
  let previousStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    previousStat = await fs.lstat(previousPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      debug(`[store-excluded-merge] 保留来源不存在: ${logContext}, output=source-missing`);
      return;
    }
    throw cause;
  }
  let nextStat: Awaited<ReturnType<typeof fs.lstat>> | undefined;
  try {
    nextStat = await fs.lstat(nextPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (nextStat && (!previousStat.isDirectory() || !nextStat.isDirectory() || nextStat.isSymbolicLink())) {
    debug(`[store-excluded-merge] 使用新来源条目: ${logContext}, output=new-source-kept`);
    return;
  }
  if (previousStat.isSymbolicLink()) {
    let linkTarget: string | undefined;
    let resolvedTarget: string | undefined;
    let storeKey: string | undefined;
    try {
      linkTarget = await fs.readlink(previousPath);
      debug(`[store-excluded-merge] 核对保留链接: ${logContext}, inputTarget=${linkTarget}, action=resolve-and-check-registry`);
      try {
        resolvedTarget = await fs.realpath(previousPath);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
        warn(
          `[store-excluded-merge] 丢弃失效保留链接: ${logContext}, inputTarget=${linkTarget}, ` +
            'code=ENOENT, action=drop-stale-link-and-continue'
        );
        return;
      }
      const insidePreviousRoot = isPathInside(context.previousRoot, resolvedTarget, false);
      if (!insidePreviousRoot) {
        storeKey = findExcludedLinkStoreKey(resolvedTarget, context);
        if (!storeKey) {
          throw new Error(`exclude_delete_dir 符号链接越出 Store shared 目录且目标未匹配受管理 Store: ${previousPath}`);
        }
      }
      let targetStat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        targetStat = await fs.stat(resolvedTarget);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
        warn(
          `[store-excluded-merge] 丢弃失效保留链接: ${logContext}, inputTarget=${linkTarget}, ` +
            `resolvedTarget=${resolvedTarget}, code=ENOENT, action=drop-stale-link-and-continue`
        );
        return;
      }
      const preservedTarget = insidePreviousRoot
        ? path.resolve(path.dirname(previousPath), linkTarget)
        : resolvedTarget;
      await fs.mkdir(path.dirname(nextPath), { recursive: true });
      // 父库内部保留原目标关系以跟随新内容；跨库链接使用核验后的物理目标。
      await fs.symlink(preservedTarget, nextPath, targetStat.isDirectory()
        ? process.platform === 'win32' ? 'junction' : 'dir'
        : 'file');
      debug(
        `[store-excluded-merge] 保留链接完成: ${logContext}, inputTarget=${linkTarget}, ` +
        `resolvedTarget=${resolvedTarget}, registryKey=${storeKey ?? 'same-shared'}, ` +
        `outputTarget=${preservedTarget}, output=symlink-preserved`
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      error(
        `[store-excluded-merge] 保留链接失败: ${logContext}, inputTarget=${linkTarget ?? 'unknown'}, ` +
        `resolvedTarget=${resolvedTarget ?? 'unknown'}, registryKey=${storeKey ?? 'none'}, ` +
        `code=${(cause as NodeJS.ErrnoException).code ?? 'unknown'}, message=${message}, action=rollback`
      );
      throw new Error(`exclude_delete_dir 链接保留失败: ${previousPath}: ${message}`, { cause });
    }
    return;
  }
  if (!previousStat.isDirectory()) {
    await fs.mkdir(path.dirname(nextPath), { recursive: true });
    await fs.cp(previousPath, nextPath, { recursive: true, dereference: false });
    return;
  }
  if (!nextStat) await fs.mkdir(nextPath, { recursive: true });
  for (const entry of await fs.readdir(previousPath)) {
    await mergeExcludedDirectory(
      path.join(previousPath, entry),
      path.join(nextPath, entry),
      context
    );
  }
}

export function pathsEqual(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

export async function resolvePhysicalStoreRoot(storePath: string): Promise<PhysicalStoreRoot> {
  const logicalPath = path.resolve(storePath);
  const physicalPath = await fs.realpath(logicalPath);
  const stat = await fs.lstat(physicalPath);
  if (!stat.isDirectory()) throw new Error(`Store 根目录不是目录: ${storePath}`);
  return { logicalPath, physicalPath: path.resolve(physicalPath) };
}

/**
 * Store 配置目录本身可以是符号链接；进入其物理目录后，所有待写入的父级都必须是实体目录。
 * 这样可避免删除、备份或提升操作被中途符号链接导向 Store 外部。
 */
export async function assertSafeWritablePath(
  root: PhysicalStoreRoot,
  candidatePath: string,
  includeLeaf: boolean,
  context: string
): Promise<void> {
  const reject = (reason: string): never => {
    error(
      `[store-import] 写入边界验证失败: context=${context}, store=${root.logicalPath}, ` +
      `physicalStore=${root.physicalPath}, candidate=${candidatePath}, reason=${reason}`
    );
    throw new Error(reason);
  };
  if (!isPathInside(root.logicalPath, candidatePath)) {
    reject(`Store 写入路径超出根目录: ${candidatePath}`);
  }
  const relative = path.relative(root.logicalPath, path.resolve(candidatePath));
  const segments = relative.split(path.sep).filter(Boolean);
  const checkedSegments = includeLeaf ? segments : segments.slice(0, -1);
  let current = root.physicalPath;
  for (const segment of checkedSegments) {
    current = path.join(current, segment);
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (stat.isSymbolicLink()) reject(`Store 写入父级包含符号链接: ${current}`);
    if (!stat.isDirectory()) reject(`Store 写入父级不是目录: ${current}`);
  }
  debug(
    `[store-import] 写入边界验证完成: context=${context}, store=${root.logicalPath}, ` +
    `physicalStore=${root.physicalPath}, candidate=${candidatePath}`
  );
}

export function assertSafeImportRequest(
  storePath: string,
  options: StoreMutationRequest,
  platforms: string[] = []
): void {
  const reject = (reason: string): never => {
    error(
      `[store-import] 导入请求被拒绝: lib=${options.libName || 'empty'}, ` +
      `commit=${options.commit || 'empty'}, source=${options.libDir}, store=${storePath}, ` +
      `platforms=${platforms.join(',') || 'general'}, reason=${reason}`
    );
    throw new Error(`Store 导入请求不合法: ${reason}`);
  };

  if (!options.libName || path.isAbsolute(options.libName) || path.win32.isAbsolute(options.libName)) {
    reject('库名必须是 Store 内的相对路径');
  }
  if (
    !options.commit ||
    options.commit === '.' ||
    options.commit === '..' ||
    path.isAbsolute(options.commit) ||
    path.win32.isAbsolute(options.commit) ||
    options.commit.includes('/') ||
    options.commit.includes('\\')
  ) {
    reject('commit 必须是单个路径段');
  }

  const resolvedStore = path.resolve(storePath);
  const libraryRoot = path.resolve(resolvedStore, options.libName);
  const commitRoot = path.resolve(libraryRoot, options.commit);
  if (!isPathInside(resolvedStore, libraryRoot, false) || !isPathInside(resolvedStore, commitRoot, false)) {
    reject('目标版本目录超出 Store');
  }
  const invalidPlatform = platforms.find((platform) => !KNOWN_IMPORT_PLATFORMS.has(platform));
  if (invalidPlatform) reject(`未知平台 ${invalidPlatform}`);
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export function directoryIntegrityMatches(
  actual: Awaited<ReturnType<typeof getDirectoryIntegrity>>,
  expected: DirectoryContentIdentity
): boolean {
  return actual.integrityVersion === expected.integrityVersion &&
    actual.fileCount === expected.fileCount &&
    actual.nodeCount === expected.nodeCount &&
    actual.contentHash === expected.contentHash;
}

/** 事务结束时仅允许删除已经为空的专用暂存目录。 */
export async function assertEmptyDirectoryOrMissing(
  targetPath: string,
  context: string
): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Store 事务暂存位置不是实体目录: context=${context}, path=${targetPath}`);
  }
  const entries = await fs.readdir(targetPath);
  if (entries.length > 0) {
    throw new Error(
      `Store 事务暂存位置出现外部内容: context=${context}, path=${targetPath}, ` +
      `entries=${entries.join(',')}`
    );
  }
}

/** 查询库版本是否已经包含共享内容，供导入编排和 Store 操作共同使用。 */
export async function storeHasSharedContent(
  storePath: string,
  libName: string,
  commit: string
): Promise<boolean> {
  const sharedPath = path.join(storePath, libName, commit, SHARED_PLATFORM);
  try {
    return (await fs.readdir(sharedPath)).length > 0;
  } catch {
    return false;
  }
}

export async function directoryHasVisibleContent(targetPath: string): Promise<boolean> {
  try {
    if (!(await fs.lstat(targetPath)).isDirectory()) return false;
    return await hasVisibleContent(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function inspectStorePath(targetPath: string): Promise<StoreImportTargetIntegrity> {
  const stat = await fs.lstat(targetPath);
  if (stat.isSymbolicLink()) {
    const linkTarget = await fs.readlink(targetPath);
    return {
      kind: 'symlink',
      size: stat.size,
      contentHash: crypto.createHash('sha256').update(linkTarget).digest('hex'),
    };
  }
  if (stat.isDirectory()) {
    const integrity = await getDirectoryIntegrity(targetPath);
    return { kind: 'directory', ...integrity };
  }
  if (!stat.isFile()) throw new Error(`Store 导入不支持的文件类型: ${targetPath}`);
  return { kind: 'file', size: stat.size, contentHash: await hashFile(targetPath) };
}

export function storeImportContentsEqual(
  left: StoreImportTargetIntegrity,
  right: StoreImportTargetIntegrity
): boolean {
  if (left.kind !== right.kind || left.contentHash !== right.contentHash) return false;
  if (left.kind === 'directory') return left.fileCount === right.fileCount;
  if (left.kind === 'file') return left.size === right.size;
  return true;
}

export function storeEntryMatchesDisk(recorded: StoreEntry, actual: StoreEntry): boolean {
  return (
    recorded.libName === actual.libName &&
    recorded.commit === actual.commit &&
    recorded.platform === actual.platform &&
    recorded.branch === actual.branch &&
    recorded.url === actual.url &&
    recorded.size === actual.size &&
    recorded.fileCount === actual.fileCount &&
    recorded.nodeCount === actual.nodeCount &&
    recorded.contentHash === actual.contentHash &&
    recorded.integrityVersion === actual.integrityVersion
  );
}

export function assertJournalEntriesMatchDisk(
  data: StoreImportJournalData,
  actualEntries: StoreEntry[]
): void {
  const recordedByPlatform = new Map(data.storeEntries.map((entry) => [entry.platform, entry]));
  const actualByPlatform = new Map(actualEntries.map((entry) => [entry.platform, entry]));
  if (
    recordedByPlatform.size !== data.storeEntries.length ||
    actualByPlatform.size !== actualEntries.length ||
    recordedByPlatform.size !== actualByPlatform.size
  ) {
    error(
      `[store-import] 登记快照平台集合异常: transaction=${data.id}, ` +
      `recorded=${[...recordedByPlatform.keys()].join(',')}, ` +
      `actual=${[...actualByPlatform.keys()].join(',')}`
    );
    throw new Error(`Store 导入登记快照与磁盘平台集合不一致: transaction=${data.id}`);
  }
  for (const [platform, actual] of actualByPlatform) {
    const recorded = recordedByPlatform.get(platform);
    if (!recorded || !storeEntryMatchesDisk(recorded, actual)) {
      error(
        `[store-import] 登记快照核验失败: transaction=${data.id}, platform=${platform}, ` +
        `recordedSize=${recorded?.size ?? 'missing'}, actualSize=${actual.size}, ` +
        `recordedHash=${recorded?.contentHash ?? 'missing'}, actualHash=${actual.contentHash ?? 'missing'}`
      );
      throw new Error(`Store 导入登记快照与磁盘不一致: transaction=${data.id}, platform=${platform}`);
    }
  }
}

export async function assertSameContent(sourcePath: string, targetPath: string): Promise<void> {
  const [sourceIntegrity, targetIntegrity] = await Promise.all([
    inspectStorePath(sourcePath),
    inspectStorePath(targetPath),
  ]);
  if (!storeImportContentsEqual(sourceIntegrity, targetIntegrity)) {
    throw new Error(`Store 目标已存在且内容不同，拒绝覆盖: ${targetPath}`);
  }
}

/**
 * 共享业务内容必须完全一致；Git 工作区元数据只用于证明来源版本，不属于共享业务内容。
 * 同一 Store 版本补充平台时保留首次导入的元数据，避免稀疏平台改变 Git 配置后触发冲突。
 */
export async function assertSameSharedContent(
  sourcePath: string,
  targetPath: string,
  expectedCommit: string
): Promise<{
  repositoryMetadata:
    | 'verified-and-preserved'
    | 'source-only-ignored'
    | 'target-only-preserved'
    | 'absent';
}> {
  const [sourceEntries, targetEntries] = await Promise.all([
    fs.readdir(sourcePath),
    fs.readdir(targetPath),
  ]);
  const sourceBusinessEntries = sourceEntries
    .filter((entry) => entry !== STORE_REPOSITORY_METADATA_ENTRY)
    .sort();
  const targetBusinessEntries = targetEntries
    .filter((entry) => entry !== STORE_REPOSITORY_METADATA_ENTRY)
    .sort();
  const sourceHasRepositoryMetadata = sourceEntries.includes(
    STORE_REPOSITORY_METADATA_ENTRY
  );
  const targetHasRepositoryMetadata = targetEntries.includes(
    STORE_REPOSITORY_METADATA_ENTRY
  );
  await assertRepositoryMetadataIdentity(sourcePath, targetPath, expectedCommit);
  if (!sameStringMembers(sourceBusinessEntries, targetBusinessEntries)) {
    throw new Error(`Store 目标已存在且共享业务内容不同，拒绝覆盖: ${targetPath}`);
  }
  for (const entry of sourceBusinessEntries) {
    await assertSameContent(path.join(sourcePath, entry), path.join(targetPath, entry));
  }
  const repositoryMetadata = sourceHasRepositoryMetadata
    ? targetHasRepositoryMetadata
      ? 'verified-and-preserved'
      : 'source-only-ignored'
    : targetHasRepositoryMetadata
      ? 'target-only-preserved'
      : 'absent';
  return { repositoryMetadata };
}

/** 同一 Store 版本只复用提交身份一致的 Git 元数据，Git 配置、索引和日志差异不参与比较。 */
export async function assertMatchingRepositoryMetadata(
  sourceRoot: string,
  targetRoot: string,
  expectedCommit: string
): Promise<{ sourceCommit: string; targetCommit: string }> {
  const [sourceCommit, targetCommit] = await Promise.all([
    assertRepositoryMetadataCommit(sourceRoot, expectedCommit, 'source'),
    assertRepositoryMetadataCommit(targetRoot, expectedCommit, 'target'),
  ]);
  if (!commitHashesIdentifySameRevision(sourceCommit, targetCommit)) {
    throw new Error(
      `Store Git 元数据提交身份不一致: expected=${expectedCommit}, ` +
      `sourceCommit=${sourceCommit}, targetCommit=${targetCommit}`
    );
  }
  return { sourceCommit, targetCommit };
}

/**
 * 独立核对来源和 Store 两侧的根 Git 元数据。任一侧存在时都必须能够表示请求提交；
 * 两侧同时存在时还必须表示同一个完整提交，避免短提交前缀掩盖身份冲突。
 */
export async function assertRepositoryMetadataIdentity(
  sourceRoot: string,
  targetRoot: string,
  expectedCommit: string
): Promise<RepositoryMetadataIdentity> {
  const [sourcePresent, targetPresent] = await Promise.all([
    pathExists(path.join(sourceRoot, STORE_REPOSITORY_METADATA_ENTRY)),
    pathExists(path.join(targetRoot, STORE_REPOSITORY_METADATA_ENTRY)),
  ]);
  if (sourcePresent && targetPresent) {
    const { sourceCommit, targetCommit } = await assertMatchingRepositoryMetadata(
      sourceRoot,
      targetRoot,
      expectedCommit
    );
    return { sourcePresent, targetPresent, sourceCommit, targetCommit };
  }
  if (sourcePresent) {
    const sourceCommit = await assertRepositoryMetadataCommit(
      sourceRoot,
      expectedCommit,
      'source'
    );
    return { sourcePresent, targetPresent, sourceCommit };
  }
  if (targetPresent) {
    const targetCommit = await assertRepositoryMetadataCommit(
      targetRoot,
      expectedCommit,
      'target'
    );
    return { sourcePresent, targetPresent, targetCommit };
  }
  return { sourcePresent, targetPresent };
}

/** 读取一侧 Git 元数据并确认其提交能够表示请求版本。 */
export async function assertRepositoryMetadataCommit(
  repositoryRoot: string,
  expectedCommit: string,
  role: 'source' | 'target'
): Promise<string> {
  const actualCommit = await detectLocalCommit(repositoryRoot);
  if (!actualCommit) {
    throw new Error(
      `无法确认 Store Git 元数据提交身份: role=${role}, expected=${expectedCommit}, ` +
      `root=${repositoryRoot}, actual=unknown`
    );
  }
  if (!commitHashesIdentifySameRevision(actualCommit, expectedCommit)) {
    throw new Error(
      `Store Git 元数据提交身份不一致: role=${role}, expected=${expectedCommit}, ` +
      `actual=${actualCommit}`
    );
  }
  return actualCommit;
}

/** 复制单个 Store 来源节点并以内容身份复核，布局转换和内容替换共用该能力。 */
export async function copyStoreSourceWithVerification(
  sourcePath: string,
  targetPath: string
): Promise<void> {
  const sourceIntegrity = await inspectStorePath(sourcePath);
  const stat = await fs.lstat(sourcePath);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  if (stat.isDirectory()) {
    const total = await getDirSize(sourcePath);
    await copyDirWithProgress(sourcePath, targetPath, total, undefined, { preserveSymlinks: true });
    const result = await verifyCopiedDirectory(sourcePath, targetPath, { preserveSymlinks: true });
    if (!result.valid) throw new Error(`Store 替换暂存复制验证失败: ${sourcePath}`);
  } else if (stat.isSymbolicLink()) {
    await fs.symlink(await fs.readlink(sourcePath), targetPath);
  } else if (stat.isFile()) {
    await fs.copyFile(sourcePath, targetPath);
  } else {
    throw new Error(`Store 替换不支持的来源节点: ${sourcePath}`);
  }
  const targetIntegrity = await inspectStorePath(targetPath);
  if (!storeImportContentsEqual(sourceIntegrity, targetIntegrity)) {
    throw new Error(`Store 替换暂存内容与来源不一致: ${sourcePath}`);
  }
}

export async function removeEmptyAncestors(startPath: string, stopPath: string): Promise<void> {
  let current = path.resolve(startPath);
  const stop = path.resolve(stopPath);
  while (current !== stop && current.startsWith(`${stop}${path.sep}`)) {
    try {
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

export function replacementEntryMatches(left: StoreEntry, right: StoreEntry): boolean {
  if (new Set(left.usedBy).size !== left.usedBy.length) return false;
  if (new Set(right.usedBy).size !== right.usedBy.length) return false;
  return left.libName === right.libName &&
    left.commit === right.commit &&
    left.platform === right.platform &&
    left.branch === right.branch &&
    left.url === right.url &&
    left.size === right.size &&
    left.fileCount === right.fileCount &&
    left.nodeCount === right.nodeCount &&
    left.contentHash === right.contentHash &&
    left.integrityVersion === right.integrityVersion &&
    left.createdAt === right.createdAt &&
    left.lastAccess === right.lastAccess &&
    left.unlinkedAt === right.unlinkedAt &&
    left.usedBy.length === right.usedBy.length &&
    left.usedBy.every((project, index) => project === right.usedBy[index]);
}

function describeSnapshotDifferences(
  actual: Record<string, unknown> | undefined,
  expected: Record<string, unknown>,
  fields: string[],
  setFields: Set<string> = new Set()
): string {
  if (!actual) return JSON.stringify({ state: { expected: 'present', actual: 'missing' } });
  const differences: Record<string, { expected: unknown; actual: unknown }> = {};
  for (const field of fields) {
    const expectedValue = expected[field];
    const actualValue = actual[field];
    const matches = setFields.has(field)
      ? sameStringMembers(
          Array.isArray(actualValue) ? actualValue as string[] : [],
          Array.isArray(expectedValue) ? expectedValue as string[] : []
        )
      : JSON.stringify(actualValue) === JSON.stringify(expectedValue);
    if (!matches) differences[field] = { expected: expectedValue, actual: actualValue };
  }
  return JSON.stringify(differences);
}

/** 输出与完整 StoreEntry 身份判断一致的字段差异，供事务恢复日志定位现场变化。 */
export function describeReplacementEntryDifferences(
  actual: StoreEntry | undefined,
  expected: StoreEntry
): string {
  const normalizedActual = actual
    ? { ...actual, usedByUnique: new Set(actual.usedBy).size === actual.usedBy.length }
    : undefined;
  const normalizedExpected = {
    ...expected,
    usedByUnique: true,
  };
  return describeSnapshotDifferences(
    normalizedActual,
    normalizedExpected,
    [
      'libName', 'commit', 'platform', 'branch', 'url', 'size', 'fileCount', 'nodeCount',
      'contentHash', 'integrityVersion', 'createdAt', 'lastAccess', 'unlinkedAt', 'usedBy',
      'usedByUnique',
    ]
  );
}

export function replacementLibraryMatches(left: LibraryInfo, right: LibraryInfo): boolean {
  return left.libName === right.libName &&
    left.commit === right.commit &&
    left.branch === right.branch &&
    left.url === right.url &&
    left.size === right.size &&
    (left.isGeneral === true) === (right.isGeneral === true) &&
    left.createdAt === right.createdAt &&
    left.lastAccess === right.lastAccess &&
    sameStringMembers(left.platforms, right.platforms) &&
    sameStringMembers(left.referencedBy, right.referencedBy) &&
    sameStringMembers(left.unavailablePlatforms ?? [], right.unavailablePlatforms ?? []);
}

/** 输出与完整 LibraryInfo 身份判断一致的字段差异，数组字段按成员集合比较。 */
export function describeReplacementLibraryDifferences(
  actual: LibraryInfo | undefined,
  expected: LibraryInfo
): string {
  return describeSnapshotDifferences(
    actual
      ? { ...actual, isGeneral: actual.isGeneral === true }
      : undefined,
    { ...expected, isGeneral: expected.isGeneral === true },
    [
      'libName', 'commit', 'branch', 'url', 'size', 'isGeneral', 'createdAt', 'lastAccess',
      'platforms', 'referencedBy', 'unavailablePlatforms',
    ],
    new Set(['platforms', 'referencedBy', 'unavailablePlatforms'])
  );
}

/** 未知版本可能共享同一 _shared，任何导入、替换或布局转换都必须按整个库版本停止。 */
export function assertNoUnknownIntegrityVersions(
  registry: RegistryManager,
  libName: string,
  commit: string
): void {
  const unknown = findUnknownIntegrityStores(registry, libName, commit);
  if (unknown.length === 0) return;
  error(
    `[store-import] 未知完整性版本阻止导入: lib=${libName}, commit=${commit}, ` +
    `entries=${unknown.map((entry) => `${entry.platform}:v${entry.integrityVersion}`).join(',')}, action=stop`
  );
  throw new Error(
    `Store ${libName}@${commit} 存在未知完整性版本: ` +
    unknown.map((entry) => `${entry.platform}=v${entry.integrityVersion}`).join(', ')
  );
}

/** 布局转换提交后允许外层项目事务补入可验证引用，其余 Store 字段必须保持不变。 */
export function layoutEntryMatchesCommittedReferences(
  registry: RegistryManager,
  actual: StoreEntry,
  expected: StoreEntry
): boolean {
  if (replacementEntryMatches(actual, expected)) return true;
  if (actual.usedBy.length <= expected.usedBy.length || actual.unlinkedAt !== undefined) {
    return false;
  }
  const expectedWithActualReferences = {
    ...expected,
    usedBy: [...actual.usedBy],
    unlinkedAt: undefined,
  };
  if (
    !replacementEntryMatches(actual, expectedWithActualReferences) ||
    !expected.usedBy.every((projectHash) => actual.usedBy.includes(projectHash))
  ) return false;
  const storeKey = registry.getStoreKey(actual.libName, actual.commit, actual.platform);
  return actual.usedBy.every((projectHash) => {
    const project = registry.getProject(projectHash);
    return project !== undefined && (
      project.dependencies.some((dependency) =>
        registry.getStoreKey(
          dependency.libName,
          dependency.commit,
          dependency.platform
        ) === storeKey
      ) ||
      project.implicitStoreReferences?.some((reference) =>
        reference.storeKeys.includes(storeKey)
      ) === true
    );
  });
}

/** 中断恢复绕过正常导入入口，因此必须重新保护整个库版本的未来完整性记录。 */
export function assertRecoveryIntegrityVersion(
  registry: RegistryManager,
  libName: string,
  commit: string,
  transactionId: string,
  logScope:
    | 'store-import'
    | 'store-replacement'
    | 'store-layout-conversion'
    | 'store-platform-layout-conversion'
): void {
  const unknown = findUnknownIntegrityStores(registry, libName, commit);
  if (unknown.length === 0) return;
  error(
    `[${logScope}] 未知完整性版本阻止恢复: transaction=${transactionId}, ` +
    `lib=${libName}, commit=${commit}, entries=${unknown
      .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
      .join(',')}, action=keep-content-registry-and-journal`
  );
  throw new Error(
    `Store 恢复目标包含未知完整性版本，整个库版本已保留: ${libName}/${commit}; ` +
    `entries=${unknown.map((entry) => `${entry.platform}=v${entry.integrityVersion}`).join(',')}`
  );
}

export async function assertImportDestination(
  storePath: string,
  options: StoreMutationRequest,
  platforms: string[],
  includeShared: boolean
): Promise<void> {
  const root = await resolvePhysicalStoreRoot(storePath);
  const commitRoot = path.join(storePath, options.libName, options.commit);
  await assertSafeWritablePath(root, commitRoot, true, 'import-commit-root');
  for (const platform of platforms) {
    await assertSafeWritablePath(
      root,
      path.join(commitRoot, platform),
      true,
      `import-platform-${platform}`
    );
  }
  if (includeShared) {
    await assertSafeWritablePath(root, path.join(commitRoot, SHARED_PLATFORM), true, 'import-shared-root');
  }
}
