/**
 * 符号链接操作
 * - macOS: 使用 symlink
 * - Windows: 使用 junction (无需管理员权限)
 */
import fs from 'fs/promises';
import path from 'path';
import type { Dirent } from 'fs';
import {
  GENERAL_PLATFORM,
  SHARED_PLATFORM,
  isWindows,
  KNOWN_PLATFORM_VALUES,
  isPlatformDir,
  normalizePlatformValue,
} from './platform.js';
import { copyDir, isPathMissingError } from '../utils/fs-utils.js';
import * as logger from '../utils/logger.js';
import * as config from './config.js';
import { createManagedGeneralProjectDirectory } from './store-write-protection.js';
import {
  containsNestedDependencyEntries,
  inspectNestedDependencyEntry,
  isManagedActionOutputDirectory,
  sharedEntryMatchesStore,
} from './store-write-protection.js';
import type { Transaction } from './transaction.js';
import { PROJECT_MUTABLE_SHARED_DIRECTORIES } from './project-shared-content.js';

/**
 * 创建符号链接
 * @param target 目标路径（链接指向的位置）
 * @param linkPath 链接路径（创建链接的位置）
 */
export async function link(target: string, linkPath: string): Promise<void> {
  // 确保父目录存在
  const parentDir = path.dirname(linkPath);
  await fs.mkdir(parentDir, { recursive: true });

  // Windows 使用 junction，macOS 使用 dir 类型的 symlink
  const type = isWindows() ? 'junction' : 'dir';
  await fs.symlink(target, linkPath, type);
}

/**
 * 尝试创建符号链接，失败时回退到复制
 * 主要用于处理跨文件系统场景（EXDEV 错误）
 * @param sourcePath 源路径
 * @param destPath 目标路径
 * @param isDirectory 是否为目录
 * @param libName 库名（用于日志）
 * @param entryName 条目名（用于日志）
 */
export async function trySymlinkOrCopy(
  sourcePath: string,
  destPath: string,
  isDirectory: boolean,
  libName: string,
  entryName: string
): Promise<void> {
  try {
    if (isDirectory) {
      // 尝试创建目录符号链接
      const type = isWindows() ? 'junction' : 'dir';
      await fs.symlink(sourcePath, destPath, type);
      logger.debug(`${libName}: 已创建符号链接 ${entryName}`);
    } else {
      // 文件直接复制（不在 _shared 优化范围内）
      await fs.copyFile(sourcePath, destPath);
    }
  } catch (err) {
    const errorCode = (err as NodeJS.ErrnoException).code;

    // EXDEV: 跨文件系统错误，回退到复制
    if (errorCode === 'EXDEV') {
      logger.warn(`${libName}: 跨文件系统，回退到复制 ${entryName}`);
      if (isDirectory) {
        await copyDir(sourcePath, destPath, { preserveSymlinks: true });
      } else {
        await fs.copyFile(sourcePath, destPath);
      }
    } else {
      // 其他错误，记录并抛出
      logger.error(`${libName}: 创建符号链接失败 ${entryName}: ${(err as Error).message}`);
      throw err;
    }
  }
}

/**
 * 检查路径是否为符号链接
 */
export async function isSymlink(linkPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(linkPath);
    return stat.isSymbolicLink();
  } catch (err) {
    if (isPathMissingError(err)) return false;
    throw err;
  }
}

/**
 * 读取符号链接目标
 */
export async function readLink(linkPath: string): Promise<string | null> {
  try {
    return await fs.readlink(linkPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isPathMissingError(err) || code === 'EINVAL') return null;
    throw err;
  }
}

/**
 * 删除符号链接
 */
export async function unlink(linkPath: string): Promise<void> {
  // 在 Windows 上，junction 需要用 rmdir 删除
  // 但 fs.unlink 在 Node.js 中可以处理符号链接
  try {
    const stat = await fs.lstat(linkPath);
    if (stat.isSymbolicLink()) {
      await fs.unlink(linkPath);
    }
  } catch (err) {
    if (!isPathMissingError(err)) throw err;
  }
}

/**
 * 检查符号链接是否有效（目标存在）
 */
export async function isValidLink(linkPath: string): Promise<boolean> {
  try {
    // lstat 检查链接本身是否存在
    const lstat = await fs.lstat(linkPath);
    if (!lstat.isSymbolicLink()) {
      return false;
    }

    // stat 检查链接目标是否存在（会跟随链接）
    await fs.stat(linkPath);
    return true;
  } catch (err) {
    if (isPathMissingError(err)) return false;
    throw err;
  }
}

/**
 * 检查符号链接是否指向正确的目标
 */
export async function isCorrectLink(linkPath: string, expectedTarget: string): Promise<boolean> {
  const actualTarget = await readLink(linkPath);
  if (!actualTarget) {
    return false;
  }

  // 规范化路径后比较
  const normalizedActual = path.resolve(path.dirname(linkPath), actualTarget);
  const normalizedExpected = path.resolve(expectedTarget);

  return normalizedActual === normalizedExpected;
}

/**
 * 将普通目录替换为符号链接
 * @param dirPath 要替换的目录路径
 * @param target 链接目标
 * @param backup 是否备份原目录（默认删除）
 * @returns 备份路径（如果有）
 */
export async function replaceWithLink(
  dirPath: string,
  target: string,
  backup = false
): Promise<string | null> {
  // 检查是否已经是正确的链接
  if (await isCorrectLink(dirPath, target)) {
    return null;
  }

  // 如果是链接但指向错误，先删除
  if (await isSymlink(dirPath)) {
    await unlink(dirPath);
    await link(target, dirPath);
    return null;
  }

  // 检查目录是否存在
  try {
    const stat = await fs.lstat(dirPath);
    if (!stat.isDirectory()) {
      throw new Error(`路径不是目录: ${dirPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      // 目录不存在，直接创建链接
      await link(target, dirPath);
      return null;
    }
    throw err;
  }

  let backupPath: string | null = null;

  if (backup) {
    // 备份目录
    backupPath = `${dirPath}.backup.${Date.now()}`;
    await fs.rename(dirPath, backupPath);
  } else {
    // 删除目录
    await fs.rm(dirPath, { recursive: true, force: true });
  }

  // 创建链接
  await link(target, dirPath);

  return backupPath;
}

/**
 * 将符号链接还原为普通目录（从目标复制内容）
 */
export async function restoreFromLink(linkPath: string): Promise<void> {
  const target = await readLink(linkPath);
  if (!target) {
    throw new Error(`不是符号链接: ${linkPath}`);
  }

  // 获取绝对目标路径
  const absoluteTarget = path.resolve(path.dirname(linkPath), target);

  // 删除链接
  await unlink(linkPath);

  // 复制目标内容（保留符号链接）
  await copyDir(absoluteTarget, linkPath, { preserveSymlinks: true });
}

/**
 * 将多平台链接目录还原为普通目录
 * 遍历目录内容，将符号链接替换为真实目录，保留非链接文件
 */
export async function restoreMultiPlatform(localPath: string): Promise<void> {
  // 遍历目录内容
  const entries = await fs.readdir(localPath, { withFileTypes: true });

  for (const entry of entries) {
    const entryPath = path.join(localPath, entry.name);

    // 检查是否为符号链接
    if (await isSymlink(entryPath)) {
      // 读取链接目标
      const target = await readLink(entryPath);
      if (!target) {
        continue; // 无法读取目标，跳过
      }

      // 获取绝对目标路径
      const absoluteTarget = path.resolve(path.dirname(entryPath), target);

      // 删除符号链接
      await unlink(entryPath);

      // 复制目标内容到原位置（保留符号链接结构，如 macOS framework）
      await copyDir(absoluteTarget, entryPath, { preserveSymlinks: true });
    }
    // 非符号链接的文件/目录保持不变（如 _shared 复制过来的文件）
  }
}

async function materializePlatformSharedEntry(
  sourcePath: string,
  destPath: string,
  entry: Dirent,
  sharedSymlinkFolders: boolean,
  preserveMutableProjectDirectory: boolean
): Promise<void> {
  const libName = path.basename(path.dirname(destPath));
  if (PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name)) {
    if (preserveMutableProjectDirectory) {
      try {
        const existing = await fs.lstat(destPath);
        if (!existing.isDirectory()) {
          throw new Error(`${libName}: 项目可变共享项不是目录: ${destPath}`);
        }
        logger.debug(
          `[link-lib] 保留项目可变共享目录: source=${sourcePath}, destination=${destPath}`
        );
        return;
      } catch (err) {
        if (!isPathMissingError(err)) throw err;
      }
    }
    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      const targetStat = await fs.stat(sourcePath);
      isDirectory = targetStat.isDirectory();
    }
    if (!isDirectory) {
      throw new Error(`${libName}: 项目可变共享项必须是目录: ${sourcePath}`);
    }
    await copyDir(sourcePath, destPath, { preserveSymlinks: false });
    logger.debug(
      `[link-lib] 已复制项目可变共享目录: source=${sourcePath}, destination=${destPath}`
    );
    return;
  }

  const type = isWindows() ? 'junction' : 'dir';
  if (entry.name === '.git') {
    if (entry.isDirectory()) {
      await fs.symlink(sourcePath, destPath, type);
    } else if (entry.isFile()) {
      logger.warn(
        `${libName}: .git 是文件（可能是 worktree/submodule），git 验证可能失败`
      );
      await fs.copyFile(sourcePath, destPath);
    } else if (entry.isSymbolicLink()) {
      logger.debug(`${libName}: .git 是符号链接，已跳过`);
    }
  } else if (entry.isDirectory()) {
    if (sharedSymlinkFolders) {
      await trySymlinkOrCopy(sourcePath, destPath, true, libName, entry.name);
    } else {
      await copyDir(sourcePath, destPath, { preserveSymlinks: true });
    }
  } else if (entry.isSymbolicLink()) {
    await fs.symlink(await fs.readlink(sourcePath), destPath);
  } else {
    await fs.copyFile(sourcePath, destPath);
  }
}

/**
 * 只刷新平台容器中的共享视图。平台链接和项目可变目录保持原位；每个被替换或新增
 * 的共享条目都先进入项目事务，后续 action 失败时能够恢复刷新前状态。
 */
async function copySharedEntry(sourcePath: string, destPath: string): Promise<void> {
  const stat = await fs.lstat(sourcePath);
  if (stat.isSymbolicLink()) {
    await fs.symlink(await fs.readlink(sourcePath), destPath);
  } else if (stat.isDirectory()) {
    await copyDir(sourcePath, destPath, { preserveSymlinks: true });
  } else {
    await fs.copyFile(sourcePath, destPath);
  }
}

/**
 * 按项刷新装有嵌套依赖的共享目录：与 Store 不一致的条目经事务备份后替换，Store 中没有的
 * 嵌套依赖与可变缓存目录保留，避免整目录替换丢掉嵌套依赖（含其本地修改）。
 */
async function refreshSharedDirectoryAroundNested(
  localDir: string,
  storeDir: string,
  ownerStoreCommitPath: string,
  transaction: Pick<Transaction, 'preparePathReplacement' | 'getActiveArtifactPaths'>
): Promise<void> {
  const reserved = new Set(transaction.getActiveArtifactPaths(localDir));
  const [localEntries, storeEntries] = await Promise.all([
    fs.readdir(localDir, { withFileTypes: true }),
    fs.readdir(storeDir, { withFileTypes: true }),
  ]);
  const storeNames = new Set(storeEntries.map((entry) => entry.name));
  const handled = new Set<string>();
  for (const entry of localEntries) {
    const localEntry = path.join(localDir, entry.name);
    const storeEntry = path.join(storeDir, entry.name);
    if (reserved.has(path.resolve(localEntry))) {
      handled.add(entry.name);
      continue;
    }
    if (PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name) && entry.isDirectory()) {
      handled.add(entry.name);
      continue;
    }
    if (!storeNames.has(entry.name)) {
      if ((await inspectNestedDependencyEntry(localEntry, ownerStoreCommitPath)).nested) continue;
      await transaction.preparePathReplacement(localEntry, storeEntry);
      continue;
    }
    handled.add(entry.name);
    if (await containsNestedDependencyEntries(localEntry, storeEntry, ownerStoreCommitPath)) {
      await refreshSharedDirectoryAroundNested(localEntry, storeEntry, ownerStoreCommitPath, transaction);
      continue;
    }
    if (await sharedEntryMatchesStore(localEntry, storeEntry)) continue;
    await transaction.preparePathReplacement(localEntry, storeEntry);
    await copySharedEntry(storeEntry, localEntry);
  }
  for (const entry of storeEntries) {
    if (handled.has(entry.name)) continue;
    const localEntry = path.join(localDir, entry.name);
    if (PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name)) {
      // 项目中没有可变缓存目录时从 Store 展开一份副本（不保留链接），与共享视图创建一致。
      await transaction.preparePathReplacement(localEntry, path.join(storeDir, entry.name));
      await copyDir(path.join(storeDir, entry.name), localEntry, { preserveSymlinks: false });
      continue;
    }
    await transaction.preparePathReplacement(localEntry, path.join(storeDir, entry.name));
    await copySharedEntry(path.join(storeDir, entry.name), localEntry);
  }
  logger.debug(
    `[link-lib] 共享目录按项刷新完成: local=${localDir}, store=${storeDir}, reason=nested-dependency`
  );
}

export async function refreshPlatformSharedContent(
  localPath: string,
  storeCommitPath: string,
  transaction: Pick<Transaction, 'preparePathReplacement' | 'getActiveArtifactPaths'>
): Promise<void> {
  const sharedPath = path.join(storeCommitPath, SHARED_PLATFORM);
  const sharedSymlinkFolders = (await config.get('sharedSymlinkFolders')) ?? true;
  const [localEntries, sharedEntries] = await Promise.all([
    fs.readdir(localPath, { withFileTypes: true }),
    fs.readdir(sharedPath, { withFileTypes: true }).catch(
      (err: NodeJS.ErrnoException) => {
        if (isPathMissingError(err)) return [];
        throw err;
      }
    ),
  ]);
  const localNames = new Set(localEntries.map((entry) => entry.name));
  const reservedArtifacts = new Set(transaction.getActiveArtifactPaths(localPath));
  const prepared = new Set<string>();
  const merged = new Set<string>();
  const localNamesInStore = new Set(
    sharedEntries.map((entry) => entry.name).filter((name) => localNames.has(name))
  );

  logger.debug(
    `[link-lib] 共享视图刷新开始: local=${localPath}, store=${storeCommitPath}, ` +
      `localEntries=${localEntries.length}, sharedEntries=${sharedEntries.length}, ` +
      `mutable=${[...PROJECT_MUTABLE_SHARED_DIRECTORIES].join(',')}`
  );

  for (const entry of localEntries) {
    if (reservedArtifacts.has(path.resolve(localPath, entry.name))) continue;
    if (isPlatformDir(entry.name) || PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name)) {
      continue;
    }
    if (
      entry.isDirectory() &&
      await isManagedActionOutputDirectory(path.join(localPath, entry.name), storeCommitPath)
    ) {
      logger.debug(
        `[link-lib] 保留 action 物化目录: local=${path.join(localPath, entry.name)}, ` +
          `store=${storeCommitPath}, reason=managed-platform-descendant`
      );
      continue;
    }
    const targetPath = path.join(localPath, entry.name);
    const sourcePath = path.join(sharedPath, entry.name);
    if (!localNamesInStore.has(entry.name)) {
      if ((await inspectNestedDependencyEntry(targetPath, storeCommitPath)).nested) {
        logger.debug(
          `[link-lib] 保留嵌套依赖: local=${targetPath}, store=${storeCommitPath}, reason=nested-dependency`
        );
        continue;
      }
    } else if (await containsNestedDependencyEntries(targetPath, sourcePath, storeCommitPath)) {
      // 装有嵌套依赖的共享目录按项刷新，嵌套依赖保持原样，由各自的链接流程处理。
      await refreshSharedDirectoryAroundNested(targetPath, sourcePath, storeCommitPath, transaction);
      merged.add(entry.name);
      continue;
    }
    await transaction.preparePathReplacement(targetPath, sourcePath);
    prepared.add(entry.name);
  }

  for (const entry of sharedEntries) {
    const sourcePath = path.join(sharedPath, entry.name);
    const destPath = path.join(localPath, entry.name);
    if (merged.has(entry.name)) continue;
    if (
      !prepared.has(entry.name) &&
      localNames.has(entry.name) &&
      entry.isDirectory() &&
      await isManagedActionOutputDirectory(destPath, storeCommitPath)
    ) {
      logger.debug(
        `[link-lib] 保留 action 物化目录: local=${destPath}, store=${storeCommitPath}, ` +
          `reason=shared-entry-collision`
      );
      continue;
    }
    if (!prepared.has(entry.name) && !localNames.has(entry.name)) {
      await transaction.preparePathReplacement(destPath, sourcePath);
      prepared.add(entry.name);
    }
    await materializePlatformSharedEntry(
      sourcePath,
      destPath,
      entry,
      sharedSymlinkFolders,
      true
    );
  }

  logger.debug(
    `[link-lib] 共享视图刷新完成: local=${localPath}, store=${storeCommitPath}, ` +
      `replaced=${[...prepared].join(',') || 'none'}, ` +
      `transactionArtifacts=${transaction.getActiveArtifactPaths(localPath).length}, ` +
      `preservedMutable=${localEntries
        .filter((entry) => PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name))
        .map((entry) => entry.name)
        .join(',') || 'none'}, output=managed-platform-container`
  );
}

export interface ProjectLinkRestorationPlan {
  kind: 'top-level' | 'multi-platform' | 'none';
  localPath: string;
  entries: Array<{ linkPath: string; sourcePath: string }>;
}

export interface ManagedProjectLinkRemovalPlan {
  kind: 'top-level' | 'multi-platform' | 'none';
  localPath: string;
  linkPaths: string[];
}

export interface ProjectLinkIdentity {
  libName: string;
  commit: string;
  platforms: string[];
}

function isInsidePath(parentPath: string, childPath: string): boolean {
  const relative = path.relative(parentPath, childPath);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function expectedConcretePlatforms(identity: ProjectLinkIdentity): Set<string> {
  return new Set(identity.platforms.filter((platform) => platform !== GENERAL_PLATFORM));
}

type ManagedSourceIdentity =
  | { kind: 'expected'; segments: string[] }
  | { kind: 'other-store-content' }
  | { kind: 'outside-store' };

function classifyManagedSourcePath(
  storeRoot: string,
  sourcePath: string,
  identity: ProjectLinkIdentity
): ManagedSourceIdentity {
  const relative = path.relative(storeRoot, sourcePath);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return { kind: 'outside-store' };
  }
  const segments = relative.split(path.sep);
  if (segments[0] !== identity.libName || segments[1] !== identity.commit) {
    return { kind: 'other-store-content' };
  }
  return { kind: 'expected', segments: segments.slice(2) };
}

async function inspectManagedSourceForRemoval(
  sourcePath: string,
  storePath: string,
  identity: ProjectLinkIdentity
): Promise<ManagedSourceIdentity> {
  const storeLogicalRoot = path.resolve(storePath);
  const storeRealRoot = await fs.realpath(storePath);
  const logicalIdentity = classifyManagedSourcePath(
    storeLogicalRoot,
    path.resolve(sourcePath),
    identity
  );
  const realRootIdentity = classifyManagedSourcePath(
    storeRealRoot,
    path.resolve(sourcePath),
    identity
  );
  const missingSourceIdentity =
    logicalIdentity.kind === 'expected'
      ? logicalIdentity
      : realRootIdentity.kind === 'expected'
        ? realRootIdentity
        : logicalIdentity.kind === 'other-store-content' ||
            realRootIdentity.kind === 'other-store-content'
          ? { kind: 'other-store-content' as const }
          : { kind: 'outside-store' as const };

  let sourceRealPath: string;
  try {
    sourceRealPath = await fs.realpath(sourcePath);
  } catch (err) {
    if (!isPathMissingError(err)) throw err;
    return missingSourceIdentity;
  }

  if (!isInsidePath(storeRealRoot, sourceRealPath)) {
    if (logicalIdentity.kind === 'outside-store') return logicalIdentity;
    throw new Error(`项目链接来源越出 Store 物理目录: ${sourcePath}`);
  }
  return classifyManagedSourcePath(storeRealRoot, sourceRealPath, identity);
}

function assertTopLevelSourceSegments(
  sourcePath: string,
  segments: string[],
  identity: ProjectLinkIdentity
): void {
  const concretePlatforms = expectedConcretePlatforms(identity);
  // 顶层平台链接仅适用于单平台依赖；多平台布局必须在项目目录内逐个平台链接。
  const isRegisteredPlatform =
    concretePlatforms.size === 1 && segments.length === 1 && concretePlatforms.has(segments[0]);
  const isShared = segments.length === 1 && segments[0] === SHARED_PLATFORM;
  if (!isRegisteredPlatform && !(identity.platforms.includes(GENERAL_PLATFORM) && isShared)) {
    throw new Error(
      `项目顶层链接平台与登记不一致: expected=${identity.platforms.join(',')}, source=${sourcePath}`
    );
  }
}

function assertNestedSourceSegments(
  entryName: string,
  sourcePath: string,
  segments: string[],
  identity: ProjectLinkIdentity
): void {
  const concretePlatforms = expectedConcretePlatforms(identity);

  if (concretePlatforms.has(entryName)) {
    const matchesCurrentLayout = segments.length === 1 && segments[0] === entryName;
    if (matchesCurrentLayout) return;
    throw new Error(
      `项目平台链接与登记依赖不一致: entry=${entryName}, ` +
        `expected=${identity.libName}@${identity.commit}/${entryName}, source=${sourcePath}`
    );
  }

  const matchesSharedLayout =
    segments.length === 2 && segments[0] === SHARED_PLATFORM && segments[1] === entryName;
  if (matchesSharedLayout) return;

  throw new Error(
    `项目目录内链接与登记依赖不一致: entry=${entryName}, expected=${identity.libName}@${identity.commit}[${identity.platforms.join(',')}], source=${sourcePath}`
  );
}

async function inspectRestorationSource(
  sourcePath: string,
  storePath: string,
  identity: ProjectLinkIdentity
): Promise<{ sourceRealPath: string; commitRealPath: string } | null> {
  const storeRealPath = await fs.realpath(storePath);
  const sourceIsLexicallyInStore = isInsidePath(path.resolve(storePath), path.resolve(sourcePath));
  let sourceRealPath: string;
  try {
    sourceRealPath = await fs.realpath(sourcePath);
  } catch (err) {
    if (!sourceIsLexicallyInStore && isPathMissingError(err)) return null;
    throw err;
  }
  if (!isInsidePath(storeRealPath, sourceRealPath)) {
    if (!sourceIsLexicallyInStore) return null;
    throw new Error(`项目链接来源越出 Store 物理目录: ${sourcePath}`);
  }

  const commitPath = path.join(storePath, identity.libName, identity.commit);
  const commitRealPath = await fs.realpath(commitPath);
  const stat = await fs.stat(sourcePath);
  if (
    !stat.isDirectory() ||
    (sourceRealPath !== commitRealPath && !isInsidePath(commitRealPath, sourceRealPath))
  ) {
    throw new Error(
      `项目链接来源与登记依赖不一致: expected=${identity.libName}@${identity.commit}, source=${sourcePath}`
    );
  }
  return { sourceRealPath, commitRealPath };
}

function assertTopLevelRestorationSource(
  sourcePath: string,
  sourceRealPath: string,
  commitRealPath: string,
  identity: ProjectLinkIdentity
): void {
  const relative = path.relative(commitRealPath, sourceRealPath);
  assertTopLevelSourceSegments(sourcePath, relative.split(path.sep), identity);
}

function assertNestedRestorationSource(
  entryName: string,
  sourcePath: string,
  sourceRealPath: string,
  commitRealPath: string,
  identity: ProjectLinkIdentity
): void {
  const relative = path.relative(commitRealPath, sourceRealPath);
  assertNestedSourceSegments(entryName, sourcePath, relative.split(path.sep), identity);
}

/**
 * 检查 reset 可以删除的受管链接。来源内容已经损坏或缺失时仍按登记身份识别，
 * 但指向 Store 外、其他库或其他提交的链接始终保留并报告错误。
 */
export async function inspectManagedProjectLinksForRemoval(
  localPath: string,
  storePath: string,
  identity: ProjectLinkIdentity
): Promise<ManagedProjectLinkRemovalPlan> {
  if (await isSymlink(localPath)) {
    const target = await readLink(localPath);
    if (!target) throw new Error(`无法读取项目链接目标: ${localPath}`);
    const sourcePath = path.resolve(path.dirname(localPath), target);
    const source = await inspectManagedSourceForRemoval(sourcePath, storePath, identity);
    if (source.kind === 'outside-store') {
      throw new Error(`项目顶层链接不属于 Store 登记依赖: ${localPath} -> ${sourcePath}`);
    }
    if (source.kind === 'other-store-content') {
      throw new Error(
        `项目链接来源与登记依赖不一致: expected=${identity.libName}@${identity.commit}, source=${sourcePath}`
      );
    }
    assertTopLevelSourceSegments(sourcePath, source.segments, identity);
    return { kind: 'top-level', localPath, linkPaths: [localPath] };
  }

  let entries;
  try {
    entries = await fs.readdir(localPath, { withFileTypes: true });
  } catch (err) {
    if (isPathMissingError(err)) return { kind: 'none', localPath, linkPaths: [] };
    throw err;
  }

  const linkPaths: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(localPath, entry.name);
    if (!(await isSymlink(entryPath))) continue;
    const target = await readLink(entryPath);
    if (!target) throw new Error(`无法读取多平台项目链接目标: ${entryPath}`);
    const sourcePath = path.resolve(path.dirname(entryPath), target);
    const source = await inspectManagedSourceForRemoval(sourcePath, storePath, identity);
    if (source.kind === 'outside-store') {
      logger.debug(
        `[linker] reset 保留非受管项目链接: local=${localPath}, entry=${entry.name}, source=${sourcePath}`
      );
      continue;
    }
    if (source.kind === 'other-store-content') {
      throw new Error(
        `项目目录内链接与登记依赖不一致: entry=${entry.name}, ` +
          `expected=${identity.libName}@${identity.commit}, source=${sourcePath}`
      );
    }
    assertNestedSourceSegments(entry.name, sourcePath, source.segments, identity);
    linkPaths.push(entryPath);
  }

  return {
    kind: linkPaths.length > 0 ? 'multi-platform' : 'none',
    localPath,
    linkPaths,
  };
}

/**
 * 只读检查待还原项目路径。所有链接来源在事务开始前固定下来，避免多平台目录
 * 执行到一半才发现后续条目不可读取。
 */
export async function inspectProjectLinkRestoration(
  localPath: string,
  storePath: string,
  identity: ProjectLinkIdentity
): Promise<ProjectLinkRestorationPlan> {
  if (await isSymlink(localPath)) {
    const target = await readLink(localPath);
    if (!target) throw new Error(`无法读取项目链接目标: ${localPath}`);
    const sourcePath = path.resolve(path.dirname(localPath), target);
    const source = await inspectRestorationSource(sourcePath, storePath, identity);
    if (!source) {
      throw new Error(`项目顶层链接不属于 Store 登记依赖: ${localPath} -> ${sourcePath}`);
    }
    assertTopLevelRestorationSource(
      sourcePath,
      source.sourceRealPath,
      source.commitRealPath,
      identity
    );
    return {
      kind: 'top-level',
      localPath,
      entries: [
        {
          linkPath: localPath,
          sourcePath,
        },
      ],
    };
  }

  let entries;
  try {
    entries = await fs.readdir(localPath, { withFileTypes: true });
  } catch (err) {
    if (isPathMissingError(err)) return { kind: 'none', localPath, entries: [] };
    throw err;
  }

  const linkedEntries: ProjectLinkRestorationPlan['entries'] = [];
  for (const entry of entries) {
    const entryPath = path.join(localPath, entry.name);
    if (!(await isSymlink(entryPath))) continue;
    const target = await readLink(entryPath);
    if (!target) throw new Error(`无法读取多平台项目链接目标: ${entryPath}`);
    const sourcePath = path.resolve(path.dirname(entryPath), target);
    const source = await inspectRestorationSource(sourcePath, storePath, identity);
    if (!source) {
      logger.debug(
        `[linker] 保留非受管项目链接: local=${localPath}, entry=${entry.name}, source=${sourcePath}`
      );
      continue;
    }
    assertNestedRestorationSource(
      entry.name,
      sourcePath,
      source.sourceRealPath,
      source.commitRealPath,
      identity
    );
    linkedEntries.push({
      linkPath: entryPath,
      sourcePath,
    });
  }

  return {
    kind: linkedEntries.length > 0 ? 'multi-platform' : 'none',
    localPath,
    entries: linkedEntries,
  };
}

/**
 * 按只读检查得到的计划还原项目链接。每个目标在复制前由同一项目事务备份，
 * 任意条目失败后，调用方可以一次回滚全部已处理路径。
 */
export async function restoreProjectLinksTransactionally(
  plan: ProjectLinkRestorationPlan,
  transaction: Transaction
): Promise<boolean> {
  if (plan.kind === 'none') return false;

  for (const entry of plan.entries) {
    await transaction.preparePathReplacement(entry.linkPath, entry.sourcePath);
    logger.debug(
      `[linker] 项目链接还原复制开始: transaction=${transaction.id}, kind=${plan.kind}, ` +
        `source=${entry.sourcePath}, target=${entry.linkPath}, state=copying`
    );
    await copyDir(entry.sourcePath, entry.linkPath, { preserveSymlinks: true });
    logger.debug(
      `[linker] 项目链接还原复制完成: transaction=${transaction.id}, kind=${plan.kind}, ` +
        `source=${entry.sourcePath}, target=${entry.linkPath}, state=restored`
    );
  }
  return true;
}

/**
 * 检查路径状态
 */
export async function getPathStatus(
  localPath: string,
  expectedTarget: string
): Promise<'linked' | 'wrong_link' | 'broken_link' | 'directory' | 'missing'> {
  try {
    const lstat = await fs.lstat(localPath);

    if (lstat.isSymbolicLink()) {
      // 先检查链接目标是否存在（断链检测）
      const isValid = await isValidLink(localPath);
      if (!isValid) {
        return 'broken_link';
      }

      const isCorrect = await isCorrectLink(localPath, expectedTarget);
      return isCorrect ? 'linked' : 'wrong_link';
    }

    if (lstat.isDirectory()) {
      return 'directory';
    }

    // 其他情况视为 missing
    return 'missing';
  } catch (err) {
    if (isPathMissingError(err)) return 'missing';
    throw err;
  }
}

/**
 * 链接库到项目（自动选择单平台/多平台策略）
 * @param localPath 本地路径 (3rdparty/libXxx)
 * @param storePath Store 根路径
 * @param libName 库名
 * @param commit commit hash
 * @param platforms 选择的平台列表
 */
export async function linkLibrary(
  localPath: string,
  storePath: string,
  libName: string,
  commit: string,
  platforms: string[]
): Promise<void> {
  if (platforms.length === 0) {
    throw new Error('至少需要一个平台');
  }

  if (platforms.length === 1) {
    // 单平台：直接链接到平台目录
    const target = path.join(storePath, libName, commit, platforms[0]);
    await replaceWithLink(localPath, target);
  } else {
    // 多平台：调用组合链接（3-2 实现）
    await linkMultiPlatform(localPath, storePath, libName, commit, platforms);
  }
}

/**
 * 多平台组合链接
 * 创建真实目录，内部分别链接各平台内容和共享内容
 * @param localPath 本地路径
 * @param storePath Store 根路径
 * @param libName 库名
 * @param commit commit hash
 * @param platforms 平台列表
 */
export async function linkMultiPlatform(
  localPath: string,
  storePath: string,
  libName: string,
  commit: string,
  platforms: string[]
): Promise<void> {
  // 1. 删除旧链接/目录，创建真实目录
  await fs.rm(localPath, { recursive: true, force: true });
  await fs.mkdir(localPath, { recursive: true });

  // 2. 取第一个平台作为共享内容来源
  const primaryPlatform = platforms[0];
  const primaryPath = path.join(storePath, libName, commit, primaryPlatform);

  // 3. 遍历主平台目录内容
  const entries = await fs.readdir(primaryPath, { withFileTypes: true });

  for (const entry of entries) {
    const linkPath = path.join(localPath, entry.name);

    if (KNOWN_PLATFORM_VALUES.includes(entry.name)) {
      // 平台目录：检查是否在选择列表中
      if (platforms.includes(entry.name)) {
        // 链接到对应 store 平台目录下的平台子目录
        const target = path.join(storePath, libName, commit, entry.name, entry.name);
        await link(target, linkPath);
      }
    } else {
      // 共享内容：链接到主平台
      const target = path.join(primaryPath, entry.name);
      await link(target, linkPath);
    }
  }

  // 4. 链接其他平台的平台目录（如果主平台没有）
  for (const platform of platforms.slice(1)) {
    if (!KNOWN_PLATFORM_VALUES.includes(platform)) continue;

    const linkPath = path.join(localPath, platform);
    // 如果还没链接（主平台可能已处理）
    if (!(await isSymlink(linkPath))) {
      const platformPath = path.join(storePath, libName, commit, platform, platform);
      // 检查目标是否存在
      try {
        await fs.access(platformPath);
        await link(platformPath, linkPath);
      } catch (err) {
        if (isPathMissingError(err)) continue;
        logger.error(
          `[link-multi-platform] Store 平台访问失败: lib=${libName}, commit=${commit}, ` +
          `platform=${platform}, source=${platformPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}`
        );
        throw err;
      }
    }
  }
}

/**
 * 链接库到项目（新版：符号链接平台目录 + 复制共享文件）
 *
 * 目标结构:
 * ```
 * 3rdParty/libName/
 * ├── macOS/      → Store/.../macOS/     (符号链接)
 * ├── android/    → Store/.../android/   (符号链接)
 * ├── codepac-dep.json                   (复制自 _shared)
 * └── *.cmake                            (复制自 _shared)
 * ```
 *
 * @param localPath 本地路径 (3rdParty/libName)
 * @param storeCommitPath Store 中的 commit 路径 (Store/libName/commit)
 * @param platforms 要链接的平台列表
 */
export async function linkLib(
  localPath: string,
  storeCommitPath: string,
  platforms: string[]
): Promise<void> {
  if (platforms.length === 0) {
    throw new Error(
      `${path.basename(localPath)}: 平台库没有可链接的平台，已拒绝创建空链接目录`
    );
  }

  // 0. 读取配置
  const sharedSymlinkFolders = (await config.get('sharedSymlinkFolders')) ?? true;

  logger.debug(
    `[link-lib] 开始链接平台库: localPath=${localPath}, storeCommitPath=${storeCommitPath}, platforms=${platforms.join(', ')}`
  );

  // 1. 清理旧内容
  await fs.rm(localPath, { recursive: true, force: true });

  // 2. 创建目录
  await fs.mkdir(localPath, { recursive: true });

  try {
    let linkedPlatformCount = 0;

    // 3. 链接平台目录
    for (const platform of platforms) {
      const storePlatformPath = path.join(storeCommitPath, platform);

      // 检查 Store 中平台目录是否存在
      try {
        await fs.access(storePlatformPath);
      } catch (err) {
        if (isPathMissingError(err)) {
          logger.debug(
            `[link-lib] Store 平台目录不存在，跳过: local=${localPath}, store=${storeCommitPath}, ` +
            `platform=${platform}, source=${storePlatformPath}`
          );
          continue;
        }
        logger.error(
          `[link-lib] Store 平台访问失败: local=${localPath}, store=${storeCommitPath}, ` +
          `platform=${platform}, source=${storePlatformPath}, ` +
          `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
        );
        throw err;
      }

      const localPlatformPath = path.join(localPath, platform);
      const type = isWindows() ? 'junction' : 'dir';
      await fs.symlink(storePlatformPath, localPlatformPath, type);
      linkedPlatformCount++;
      logger.debug(`[link-lib] 已创建平台链接: ${localPlatformPath} -> ${storePlatformPath}`);
    }

    if (linkedPlatformCount === 0) {
      throw new Error(`${path.basename(localPath)}: Store 中没有任何可链接的平台目录`);
    }

    // 4. 处理共享内容（_shared 目录）
    const sharedPath = path.join(storeCommitPath, '_shared');
    let sharedExists = false;
    try {
      await fs.access(sharedPath);
      sharedExists = true;
    } catch (err) {
      if (!isPathMissingError(err)) {
        logger.error(
          `[link-lib] Store shared 目录访问失败: local=${localPath}, store=${storeCommitPath}, ` +
          `source=${sharedPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}`
        );
        throw err;
      }
    }

    if (sharedExists) {
      const sharedEntries = await fs.readdir(sharedPath, { withFileTypes: true });

      for (const entry of sharedEntries) {
        const sourcePath = path.join(sharedPath, entry.name);
        const destPath = path.join(localPath, entry.name);
        await materializePlatformSharedEntry(
          sourcePath,
          destPath,
          entry,
          sharedSymlinkFolders,
          false
        );
      }
    }
  } catch (err) {
    // 链接失败时清理已创建的内容
    await fs.rm(localPath, { recursive: true, force: true });
    throw err;
  }

  let entries: string[];
  try {
    entries = await fs.readdir(localPath);
  } catch (err) {
    logger.error(
      `[link-lib] 链接结果目录读取失败: local=${localPath}, store=${storeCommitPath}, ` +
      `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
    );
    throw err;
  }
  if (entries.length === 0) {
    await fs.rm(localPath, { recursive: true, force: true }).catch(() => {});
    throw new Error(
      `${path.basename(localPath)}: 链接后没有生成任何文件或目录，已清理空目录`
    );
  }

  logger.debug(`[link-lib] 平台库链接完成: localPath=${localPath}, entries=${entries.join(', ')}`);
}

/**
 * 清理历史版本遗留的空普通目录。
 * 仅当 localPath 是空的普通目录时删除，避免误删符号链接、平台目录或用户本地文件。
 *
 * @returns true 表示已删除空目录，false 表示路径不存在或不是可安全删除的空目录。
 */
export async function cleanupEmptyLocalDirectory(localPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(localPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return false;
    }

    const entries = await fs.readdir(localPath);
    if (entries.length > 0) {
      return false;
    }

    await fs.rm(localPath, { recursive: true, force: true });
    logger.debug(`[link-lib] 已清理空本地目录: ${localPath}`);
    return true;
  } catch (err) {
    if (isPathMissingError(err)) return false;
    logger.error(
      `[link-lib] 空目录检查失败: local=${localPath}, ` +
      `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
    );
    throw err;
  }
}

/** 为 General 类型库创建项目受管物理副本，隔离项目写入与 Store 内容。 */
export async function linkGeneral(localPath: string, storeSharedPath: string): Promise<void> {
  await createManagedGeneralProjectDirectory(localPath, storeSharedPath);
}

/**
 * 为 General 类型库创建指向 Store `_shared` 的符号链接（`--soft`）。调用方必须先用项目事务
 * 移走原路径；目标仍存在时拒绝处理，避免覆盖未备份内容。
 */
export async function linkGeneralSoft(localPath: string, storeSharedPath: string): Promise<void> {
  try {
    await fs.lstat(localPath);
    throw new Error(`General 链接目标仍然存在，需要先由项目事务备份: ${localPath}`);
  } catch (err) {
    if (!isPathMissingError(err)) throw err;
  }
  const sourceStat = await fs.lstat(storeSharedPath);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new Error(`General Store 来源不是实体目录: ${storeSharedPath}`);
  }
  await fs.mkdir(path.dirname(localPath), { recursive: true });
  await fs.symlink(storeSharedPath, localPath, isWindows() ? 'junction' : 'dir');
  logger.debug(
    `[link-general] General 符号链接创建完成: local=${localPath}, source=${storeSharedPath}, ` +
      'output=store-link'
  );
}

/**
 * 清理本地目录中不属于目标平台集合的历史平台残留
 * 包括有效/无效符号链接与普通目录
 */
export async function cleanupLocalExtraPlatforms(
  localPath: string,
  desiredPlatforms: string[],
  beforeRemove?: (entryPath: string) => Promise<void>
): Promise<void> {
  let localStat;
  try {
    localStat = await fs.lstat(localPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }

  if (localStat.isSymbolicLink()) return;

  const entries = await fs.readdir(localPath, { withFileTypes: true });
  const desiredSet = new Set(desiredPlatforms.map(normalizePlatformValue));

  for (const entry of entries) {
    if (!isPlatformDir(entry.name)) continue;

    const normalizedName = normalizePlatformValue(entry.name);
    if (desiredSet.has(normalizedName)) continue;

    const entryPath = path.join(localPath, entry.name);
    logger.debug(
      `[link-lib] 准备清理额外平台: local=${localPath}, platform=${normalizedName}, target=${entryPath}`
    );
    await beforeRemove?.(entryPath);
    await fs.rm(entryPath, { recursive: true, force: true });
    logger.debug(
      `[link-lib] 额外平台清理完成: local=${localPath}, platform=${normalizedName}, target=${entryPath}`
    );
  }
}

export default {
  link,
  isSymlink,
  readLink,
  unlink,
  isValidLink,
  isCorrectLink,
  replaceWithLink,
  restoreFromLink,
  restoreMultiPlatform,
  getPathStatus,
  linkLibrary,
  linkMultiPlatform,
  linkLib,
  linkGeneral,
  linkGeneralSoft,
  cleanupLocalExtraPlatforms,
};
