/**
 * 符号链接操作
 * - macOS: 使用 symlink
 * - Windows: 使用 junction (无需管理员权限)
 */
import fs from 'fs/promises';
import path from 'path';
import { isWindows, KNOWN_PLATFORM_VALUES, isPlatformDir, normalizePlatformValue } from './platform.js';
import { copyDir, isPathMissingError } from '../utils/fs-utils.js';
import * as logger from '../utils/logger.js';
import * as config from './config.js';

const PROJECT_MUTABLE_SHARED_DIRECTORIES = new Set(['.cache']);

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
      const type = isWindows() ? 'junction' : 'dir';

      for (const entry of sharedEntries) {
        const sourcePath = path.join(sharedPath, entry.name);
        const destPath = path.join(localPath, entry.name);

        if (PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name)) {
          let isDirectory = entry.isDirectory();
          if (entry.isSymbolicLink()) {
            const targetStat = await fs.stat(sourcePath);
            isDirectory = targetStat.isDirectory();
          }
          if (!isDirectory) {
            throw new Error(
              `${path.basename(localPath)}: 项目可变共享项必须是目录: ${sourcePath}`
            );
          }
          // `.cache` 会被 CodePac 及构建脚本更新，必须从首次链接开始就是项目物理目录。
          // 复制时展开内部链接，避免项目中的缓存继续间接指向 Store。
          await copyDir(sourcePath, destPath, { preserveSymlinks: false });
          logger.debug(
            `[link-lib] 已复制项目可变共享目录: source=${sourcePath}, destination=${destPath}`
          );
        } else if (entry.name === '.git') {
          if (entry.isDirectory()) {
            // .git 目录：创建符号链接
            await fs.symlink(sourcePath, destPath, type);
          } else if (entry.isFile()) {
            // .git 是文件（worktree/submodule 场景）：复制并警告
            logger.warn(
              `${path.basename(localPath)}: .git 是文件（可能是 worktree/submodule），git 验证可能失败`
            );
            await fs.copyFile(sourcePath, destPath);
          } else if (entry.isSymbolicLink()) {
            // .git 是符号链接（异常情况）：记录并跳过
            logger.debug(`${path.basename(localPath)}: .git 是符号链接，已跳过`);
          }
        } else if (entry.isDirectory()) {
          // 其他目录：根据配置选择符号链接或复制
          if (sharedSymlinkFolders) {
            await trySymlinkOrCopy(
              sourcePath,
              destPath,
              true,
              path.basename(localPath),
              entry.name
            );
          } else {
            await copyDir(sourcePath, destPath, { preserveSymlinks: true });
          }
        } else if (entry.isSymbolicLink()) {
          // 符号链接：保留
          const linkTarget = await fs.readlink(sourcePath);
          await fs.symlink(linkTarget, destPath);
        } else {
          // 普通文件：复制
          await fs.copyFile(sourcePath, destPath);
        }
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

/**
 * 为 General 类型库创建整目录符号链接
 * 将 localPath 整个变为符号链接，指向 Store 的 _shared
 */
export async function linkGeneral(localPath: string, storeSharedPath: string): Promise<void> {
  await fs.rm(localPath, { recursive: true, force: true });
  const type = isWindows() ? 'junction' : 'dir';
  await fs.symlink(storeSharedPath, localPath, type);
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
  cleanupLocalExtraPlatforms,
};
