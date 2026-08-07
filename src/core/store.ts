/**
 * Store 存储操作
 * Store 目录结构: {storePath}/{libName}/{commit}/{platform}/
 */
import fs from 'fs/promises';
import path from 'path';
import * as config from './config.js';
import { withFileLock } from '../utils/lock.js';
import {
  CURRENT_INTEGRITY_VERSION,
  copyDir,
  getDirSize,
  copyDirWithProgress,
  removeDir,
  countFiles,
  hashDirectoryV1,
  getDirectoryContentIdentity,
  getDirectoryIntegrity,
} from '../utils/fs-utils.js';
import { KNOWN_PLATFORM_VALUES, GENERAL_PLATFORM, isPlatformDir, normalizePlatformValue } from './platform.js';
import * as logger from '../utils/logger.js';
import { createSafeResultLogger } from '../utils/result-logger.js';
import { detectLocalCommit } from '../utils/git.js';
import { classifyIntegrityVersion } from './store-integrity.js';

const logResultSafely = createSafeResultLogger('space');
const debugResultSafely = (message: string, context = 'store-result-log'): void =>
  logResultSafely(() => logger.debug(message), context);

/**
 * Store 版本类型
 * - v0.5: 旧版结构，双层平台目录
 * - v0.6: 新版结构，单层平台目录 + _shared
 * - unknown: 未知或空目录
 */
export type StoreVersion = 'v0.5' | 'v0.6' | 'unknown';

/**
 * 嵌套依赖吸收信息
 */
export interface NestedAbsorbInfo {
  libName: string;
  commit: string;
  platforms: string[];      // 吸收的平台列表
  isGeneral: boolean;       // 是否为 General 库
  size: number;             // 吸收后的大小
}

/**
 * absorbLib 返回结果
 */
export interface AbsorbResult {
  platformPaths: Record<string, string>;  // { macOS: "Store/.../macOS", android: "..." } 新增的平台
  sharedPath: string;                     // Store/.../_shared
  skippedPlatforms: string[];             // 已存在而跳过的平台
  nestedLibraries: NestedAbsorbInfo[];    // 嵌套依赖吸收信息
}

/**
 * absorbLib 进度回调选项
 */
export interface AbsorbProgressOptions {
  /** 进度回调 (copiedBytes, totalBytes, currentItem) => void */
  onProgress?: (copiedBytes: number, totalBytes: number, currentItem: string) => void;
  /** 预计总大小 (bytes)，用于计算进度百分比 */
  totalSize?: number;
}

/**
 * 平台完整性检查结果
 */
export interface PlatformCompletenessResult {
  existing: string[];   // Store 中已有的平台
  missing: string[];    // Store 中缺失的平台
}

/**
 * 获取库在 Store 中的路径
 */
export function getLibraryPath(storePath: string, libName: string, commit: string, platform: string): string {
  return path.join(storePath, libName, commit, platform);
}

function getStoreContentPath(storePath: string, libName: string, commit: string, platform: string): string {
  if (platform === GENERAL_PLATFORM) {
    return path.join(storePath, libName, commit, '_shared');
  }
  return getLibraryPath(storePath, libName, commit, platform);
}

/**
 * 获取当前配置的 Store 路径
 */
export async function getStorePath(): Promise<string> {
  const storePath = await config.getStorePath();
  if (!storePath) {
    throw new Error('Store 路径未配置，请先运行 tanmi-dock init');
  }
  return storePath;
}

/**
 * 检查库是否存在于 Store 中
 * 当 platform 为 'general' 时，检查 _shared 目录是否存在且有内容
 */
export async function exists(libName: string, commit: string, platform: string): Promise<boolean> {
  try {
    const storePath = await getStorePath();
    return await existsAt(storePath, libName, commit, platform);
  } catch {
    return false;
  }
}

/** 使用调用方提供的 Store 根目录检查内容，全程不读取或迁移配置。 */
export async function existsAt(
  storePath: string,
  libName: string,
  commit: string,
  platform: string
): Promise<boolean> {
  try {
    if (platform === GENERAL_PLATFORM) {
      // General 库检查 _shared 目录是否存在且有内容
      const sharedPath = path.join(storePath, libName, commit, '_shared');
      await fs.access(sharedPath);
      return await hasVisibleContent(sharedPath);
    }

    const libPath = getLibraryPath(storePath, libName, commit, platform);
    await fs.access(libPath);
    return await hasVisibleContent(libPath);
  } catch {
    return false;
  }
}

export async function hasVisibleContent(dirPath: string): Promise<boolean> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (name.startsWith('.')) continue;
    if (typeof entry === 'string') return true;
    if (typeof entry.isFile === 'function' && entry.isFile()) return true;
    if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) return true;
    if (entry.isDirectory() && await hasVisibleContent(path.join(dirPath, name))) {
      return true;
    }
  }
  return false;
}

/**
 * 获取库的完整路径
 */
export async function getPath(libName: string, commit: string, platform: string): Promise<string | null> {
  const storePath = await getStorePath();
  const libPath = getLibraryPath(storePath, libName, commit, platform);
  try {
    await fs.access(libPath);
    return libPath;
  } catch {
    return null;
  }
}

/**
 * @deprecated 使用 absorbLib 替代
 * 将本地库目录移入 Store (absorb)
 * 使用原子重命名 + 错误处理，避免 TOCTOU 竞态条件
 * @param sourcePath 源目录路径
 * @param libName 库名
 * @param commit commit hash
 * @param platform 平台名
 * @returns Store 中的库路径
 */
export async function absorb(sourcePath: string, libName: string, commit: string, platform: string): Promise<string> {
  const storePath = await getStorePath();
  const targetPath = getLibraryPath(storePath, libName, commit, platform);

  // 确保目标父目录存在
  const parentDir = path.dirname(targetPath);
  await fs.mkdir(parentDir, { recursive: true });

  // 直接尝试重命名，让文件系统保证原子性
  // 如果目标已存在，rename 会失败并返回 ENOTEMPTY 或 EEXIST
  try {
    await fs.rename(sourcePath, targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') {
      throw new Error(`库已存在于 Store 中: ${libName}@${commit.slice(0, 7)}/${platform}`);
    }
    throw err;
  }

  return targetPath;
}

/**
 * 跨文件系统安全移动目录（延迟删除模式）
 * 先尝试 rename，失败时回退到 copy（不删除源目录）
 *
 * @param sourcePath 源路径
 * @param targetPath 目标路径
 * @param progressOptions 进度回调选项（用于跨文件系统复制时）
 * @returns { crossFs: boolean, sourcePath?: string } - crossFs 表示是否跨文件系统，sourcePath 是需要后续删除的源路径
 */
async function safeMoveDir(
  sourcePath: string,
  targetPath: string,
  progressOptions?: {
    onProgress?: (copiedBytes: number, totalBytes: number) => void;
    totalSize?: number;
  }
): Promise<{ crossFs: boolean; sourcePath?: string }> {
  try {
    await fs.rename(sourcePath, targetPath);
    return { crossFs: false }; // 使用 rename，非跨文件系统
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EXDEV') {
      // 跨文件系统，只复制不删除（延迟删除以保证可回滚）
      const totalSize = progressOptions?.totalSize ?? 0;
      if (progressOptions?.onProgress && totalSize > 0) {
        await copyDirWithProgress(
          sourcePath,
          targetPath,
          totalSize,
          progressOptions.onProgress,
          { preserveSymlinks: true }
        );
      } else {
        await copyDir(sourcePath, targetPath, { preserveSymlinks: true });
      }
      // 返回源路径，由调用方在全部成功后统一删除
      return { crossFs: true, sourcePath };
    }
    throw err;
  }
}

/**
 * 将库目录吸收到 Store 中（新版多平台支持）
 *
 * 遍历 libDir 内容，根据 KNOWN_PLATFORM_VALUES 判断:
 * - 平台目录 → 移动到 Store/.../平台名/
 * - 共享内容 → 移动到 Store/.../_shared/
 *
 * 当源和目标跨文件系统时（EXDEV），自动回退到复制+删除模式。
 *
 * @param libDir 源库目录路径 (tempDir/libName 或 3rdParty/libXxx)
 * @param platforms 要吸收的平台目录名列表
 * @param libName 库名
 * @param commit commit hash
 * @param progressOptions 进度回调选项（可选）
 * @returns AbsorbResult 包含 platformPaths 和 sharedPath
 */
export async function absorbLib(
  libDir: string,
  platforms: string[],
  libName: string,
  commit: string,
  progressOptions?: AbsorbProgressOptions
): Promise<AbsorbResult> {
  const storePath = await getStorePath();
  const baseDir = path.join(storePath, libName, commit);
  const sharedPath = path.join(baseDir, '_shared');

  // 确保基础目录和 _shared 目录存在
  await fs.mkdir(baseDir, { recursive: true });
  await fs.mkdir(sharedPath, { recursive: true });

  const platformPaths: Record<string, string> = {};
  const skippedPlatforms: string[] = [];
  const nestedLibraries: NestedAbsorbInfo[] = [];

  // 跟踪已移动的文件，用于失败时回滚
  // crossFs: true 表示跨文件系统复制（源还在，回滚只需删除目标）
  // crossFs: false 表示 rename（源已移走，回滚需要 rename 回去）
  const movedFiles: Array<{ source: string; target: string; crossFs: boolean }> = [];

  // 跨文件系统复制的源路径，成功后统一删除
  const crossFsSources: string[] = [];

  // 回滚函数
  const rollbackMoves = async () => {
    for (const { source, target, crossFs } of movedFiles.reverse()) {
      try {
        if (crossFs) {
          // 跨文件系统复制：源还在，只需删除目标
          await removeDir(target);
        } else {
          // rename：需要移回去
          await fs.rename(target, source);
        }
      } catch {
        // 回滚失败时忽略，尽力而为
      }
    }
  };

  // 读取 libDir 内容
  const entries = await fs.readdir(libDir, { withFileTypes: true });

  try {
    for (const entry of entries) {
      const sourcePath = path.join(libDir, entry.name);

      if (entry.isDirectory() && isPlatformDir(entry.name)) {
        // 平台目录: 标准化名称后检查是否在用户选择的平台列表中
        const normalizedName = normalizePlatformValue(entry.name);
        if (platforms.includes(normalizedName)) {
          // 目标目录使用标准化名称（如 "macOS" 而非 "macos"）
          const targetPath = path.join(baseDir, normalizedName);

          // 检查目标目录是否已存在
          try {
            await fs.access(targetPath);
            // 已存在，跳过移动
            skippedPlatforms.push(normalizedName);
            continue;
          } catch {
            // 不存在，继续移动
          }

          try {
            // 使用 safeMoveDir 处理跨文件系统情况
            const result = await safeMoveDir(sourcePath, targetPath, {
              onProgress: progressOptions?.onProgress
                ? (copied, total) => progressOptions.onProgress!(copied, total, normalizedName)
                : undefined,
              totalSize: progressOptions?.totalSize,
            });
            platformPaths[normalizedName] = targetPath;
            movedFiles.push({ source: sourcePath, target: targetPath, crossFs: result.crossFs });
            if (result.crossFs && result.sourcePath) {
              crossFsSources.push(result.sourcePath);
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOTEMPTY' || code === 'EEXIST') {
              // 竞态条件：检查时不存在，移动时已存在，跳过
              skippedPlatforms.push(normalizedName);
              continue;
            }
            throw err;
          }
        }
        // 非选中的平台目录：跳过，不吸收（会随本地目录删除而消失）
      } else {
        // 非平台目录/文件: 移动到 _shared
        const targetPath = path.join(sharedPath, entry.name);

        // 特殊处理 dependencies 目录：先吸收子目录（嵌套依赖），再保留配置文件
        if (entry.isDirectory() && entry.name === 'dependencies') {
          // 确保 _shared/dependencies 目录存在
          await fs.mkdir(targetPath, { recursive: true });

          // 遍历 dependencies 目录
          const depEntries = await fs.readdir(sourcePath, { withFileTypes: true });
          for (const depEntry of depEntries) {
            const depSourcePath = path.join(sourcePath, depEntry.name);
            const depTargetPath = path.join(targetPath, depEntry.name);

            if (depEntry.isDirectory()) {
              // 子目录是嵌套依赖库，尝试吸收到各自的 Store 位置
              try {
                const nestedCommit = await detectLocalCommit(depSourcePath);

                if (nestedCommit) {
                  const result = await absorbLocalLib(depSourcePath, depEntry.name, nestedCommit);
                  nestedLibraries.push({
                    libName: depEntry.name,
                    commit: nestedCommit,
                    platforms: result.platforms,
                    isGeneral: result.isGeneral,
                    size: result.size,
                  });
                  // 递归收集嵌套的嵌套依赖
                  nestedLibraries.push(...result.nestedLibraries);
                } else {
                  logger.warn(`嵌套依赖 ${depEntry.name} 无法检测 commit，保留原始内容到 _shared/dependencies/`);
                }
              } catch (err) {
                // 吸收失败，记录警告并继续
                logger.warn(`嵌套依赖 ${depEntry.name} 吸收失败: ${(err as Error).message}`);
              }
            } else {
              // 配置文件，移动到 _shared/dependencies/
              try {
                await fs.access(depTargetPath);
                continue; // 已存在，跳过
              } catch {
                // 不存在，继续移动
              }

              let fileCrossFs = false;
              try {
                await fs.rename(depSourcePath, depTargetPath);
              } catch (renameErr) {
                if ((renameErr as NodeJS.ErrnoException).code === 'EXDEV') {
                  await fs.copyFile(depSourcePath, depTargetPath);
                  fileCrossFs = true;
                  crossFsSources.push(depSourcePath);
                } else {
                  throw renameErr;
                }
              }
              movedFiles.push({ source: depSourcePath, target: depTargetPath, crossFs: fileCrossFs });
            }
          }
          continue;
        }

        // 检查目标是否已存在
        try {
          await fs.access(targetPath);
          // 已存在，跳过移动
          continue;
        } catch {
          // 不存在，继续移动
        }

        try {
          // 使用 safeMoveDir 处理跨文件系统情况（共享内容不传进度回调）
          if (entry.isDirectory()) {
            const result = await safeMoveDir(sourcePath, targetPath);
            movedFiles.push({ source: sourcePath, target: targetPath, crossFs: result.crossFs });
            if (result.crossFs && result.sourcePath) {
              crossFsSources.push(result.sourcePath);
            }
          } else {
            // 文件直接 rename，失败时复制（延迟删除）
            let fileCrossFs = false;
            try {
              await fs.rename(sourcePath, targetPath);
            } catch (renameErr) {
              if ((renameErr as NodeJS.ErrnoException).code === 'EXDEV') {
                await fs.copyFile(sourcePath, targetPath);
                fileCrossFs = true;
                crossFsSources.push(sourcePath);
              } else {
                throw renameErr;
              }
            }
            movedFiles.push({ source: sourcePath, target: targetPath, crossFs: fileCrossFs });
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOTEMPTY' || code === 'EEXIST') {
            // 竞态条件：检查时不存在，移动时已存在，跳过
            continue;
          }
          throw err;
        }
      }
    }

    // 全部成功，删除跨文件系统复制的源
    for (const src of crossFsSources) {
      try {
        const stat = await fs.lstat(src);
        if (stat.isDirectory()) {
          await removeDir(src);
        } else {
          await fs.unlink(src);
        }
      } catch {
        // 忽略删除失败（源可能已被其他操作删除）
      }
    }
  } catch (err) {
    // 发生错误时回滚已移动的文件
    await rollbackMoves();
    throw err;
  }

  return {
    platformPaths,
    sharedPath,
    skippedPlatforms,
    nestedLibraries,
  };
}

/**
 * 吸收 General 库到 Store（整个内容移到 _shared）
 * 用于没有 sparse 配置的源码库
 * @param libDir 下载的库目录
 * @param libName 库名
 * @param commit commit hash
 */
export async function absorbGeneral(
  libDir: string,
  libName: string,
  commit: string
): Promise<string> {
  const storePath = await getStorePath();
  const baseDir = path.join(storePath, libName, commit);
  const sharedPath = path.join(baseDir, '_shared');

  // 确保基础目录存在
  await fs.mkdir(baseDir, { recursive: true });

  // 检查 _shared 是否已存在
  try {
    await fs.access(sharedPath);
    // 已存在，跳过
    return sharedPath;
  } catch {
    // 不存在，继续
  }

  // 防止嵌套：检查 libDir 是否已包含 _shared 子目录
  const nestedSharedPath = path.join(libDir, '_shared');
  let hasNestedShared = false;
  try {
    const stat = await fs.lstat(nestedSharedPath);
    hasNestedShared = stat.isDirectory();
  } catch {
    // 不存在
  }

  if (hasNestedShared) {
    // 源目录已有 _shared 子目录，直接移动内层 _shared 到目标位置
    // 这防止了 _shared/_shared 嵌套问题
    logger.warn(`${libName}: 检测到源目录包含 _shared 子目录，自动修正嵌套结构`);
    try {
      await fs.rename(nestedSharedPath, sharedPath);
    } catch (renameErr) {
      if ((renameErr as NodeJS.ErrnoException).code === 'EXDEV') {
        await safeMoveDir(nestedSharedPath, sharedPath);
      } else {
        throw renameErr;
      }
    }
    // 清理残留的空 libDir
    try {
      await fs.rm(libDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      logger.debug(`清理残留目录失败 ${libDir}: ${(cleanupErr as Error).message}`);
    }
  } else {
    // 正常情况：直接把整个 libDir 移动到 _shared
    try {
      await fs.rename(libDir, sharedPath);
    } catch (renameErr) {
      if ((renameErr as NodeJS.ErrnoException).code === 'EXDEV') {
        await safeMoveDir(libDir, sharedPath);
      } else {
        throw renameErr;
      }
    }
  }

  return sharedPath;
}

/**
 * absorbLocalLib 返回结果
 */
export interface AbsorbLocalResult {
  isGeneral: boolean;
  platforms: string[];
  size: number;
  nestedLibraries: NestedAbsorbInfo[];
}

/**
 * 统一的本地库吸收函数
 *
 * 扫描本地目录的平台结构，自动选择 absorbLib 或 absorbGeneral，
 * 消除了 store.ts 嵌套依赖处理和 link.ts linkNestedDependencies 中的重复逻辑。
 *
 * @param localPath 本地库目录路径
 * @param libName 库名
 * @param commit commit hash
 * @param progressOptions 进度回调选项（可选）
 * @returns AbsorbLocalResult
 */
export async function absorbLocalLib(
  localPath: string,
  libName: string,
  commit: string,
  progressOptions?: AbsorbProgressOptions
): Promise<AbsorbLocalResult> {
  const localEntries = await fs.readdir(localPath, { withFileTypes: true });
  const platformDirs = localEntries
    .filter((e) => e.isDirectory() && isPlatformDir(e.name))
    .map((e) => normalizePlatformValue(e.name));

  if (platformDirs.length > 0) {
    // 有平台目录 → absorbLib
    const result = await absorbLib(localPath, platformDirs, libName, commit, progressOptions);

    // 计算吸收后的大小
    let size = 0;
    for (const platform of platformDirs) {
      try {
        size += await getSize(libName, commit, platform);
      } catch {
        // 获取大小失败，忽略
      }
    }

    return {
      isGeneral: false,
      platforms: platformDirs,
      size,
      nestedLibraries: result.nestedLibraries,
    };
  } else {
    // 无平台目录 → absorbGeneral
    await absorbGeneral(localPath, libName, commit);

    const storePath = await getStorePath();
    const sharedPath = path.join(storePath, libName, commit, '_shared');
    const size = await getDirSize(sharedPath).catch(() => 0);

    return {
      isGeneral: true,
      platforms: [GENERAL_PLATFORM],
      size,
      nestedLibraries: [],
    };
  }
}

/**
 * @deprecated 不再需要，使用 absorbLib 替代
 * 复制库到 Store（不删除源目录）
 * 使用文件锁保护检查-创建操作，避免 TOCTOU 竞态条件
 */
export async function copy(sourcePath: string, libName: string, commit: string, platform: string): Promise<string> {
  const storePath = await getStorePath();
  const targetPath = getLibraryPath(storePath, libName, commit, platform);

  // 确保目标父目录存在
  const parentDir = path.dirname(targetPath);
  await fs.mkdir(parentDir, { recursive: true });

  // 使用文件锁保护检查和复制操作
  // 锁定父目录，防止并发复制同一库
  await withFileLock(parentDir, async () => {
    // 检查目标是否已存在（在锁内检查，安全）
    try {
      await fs.access(targetPath);
      throw new Error(`库已存在于 Store 中: ${libName}@${commit.slice(0, 7)}/${platform}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    // 递归复制目录（在锁内执行，安全）
    await copyDir(sourcePath, targetPath);
  });

  return targetPath;
}

/**
 * 从 Store 中删除库
 * 当 platform 为 'general' 时，删除整个 commit 目录（包含 _shared）
 */
export async function remove(libName: string, commit: string, platform: string): Promise<void> {
  const storePath = await getStorePath();
  const commitDir = path.join(storePath, libName, commit);

  if (platform === GENERAL_PLATFORM) {
    // General 库：直接删除整个 commit 目录
    await fs.rm(commitDir, { recursive: true, force: true });
  } else {
    // 平台库：只删除平台目录
    const libPath = getLibraryPath(storePath, libName, commit, platform);
    await fs.rm(libPath, { recursive: true, force: true });

    // 检查 commit 目录是否可以清理
    try {
      const remaining = await fs.readdir(commitDir);
      // 如果只剩 _shared 或完全为空，删除整个 commit 目录
      const hasOnlyShared = remaining.length === 1 && remaining[0] === '_shared';
      if (remaining.length === 0 || hasOnlyShared) {
        await fs.rm(commitDir, { recursive: true, force: true });
      }
    } catch {
      // 目录可能已不存在
    }
  }

  // 如果 lib 目录为空，也删除
  const libDir = path.join(storePath, libName);
  try {
    const libRemaining = await fs.readdir(libDir);
    if (libRemaining.length === 0) {
      await fs.rmdir(libDir);
    }
  } catch {
    // 目录可能已不存在
  }
}

/**
 * 获取库占用空间 (bytes)
 */
export async function getSize(libName: string, commit: string, platform: string): Promise<number> {
  const storePath = await getStorePath();
  const libPath = getStoreContentPath(storePath, libName, commit, platform);

  return getDirSize(libPath);
}

/**
 * 获取 Store 总大小
 */
export async function getTotalSize(): Promise<number> {
  const storePath = await getStorePath();
  return getDirSize(storePath);
}

/**
 * 列出 Store 中所有库
 */
export async function listLibraries(): Promise<
  Array<{ libName: string; commit: string; platform: string; path: string }>
> {
  const storePath = await getStorePath();
  const libraries: Array<{ libName: string; commit: string; platform: string; path: string }> = [];

  try {
    const libDirs = await fs.readdir(storePath, { withFileTypes: true });

    for (const libDir of libDirs) {
      if (!libDir.isDirectory()) continue;

      const libPath = path.join(storePath, libDir.name);
      const commits = await fs.readdir(libPath, { withFileTypes: true });

      for (const commitDir of commits) {
        if (!commitDir.isDirectory()) continue;

        const commitPath = path.join(libPath, commitDir.name);
        const platforms = await fs.readdir(commitPath, { withFileTypes: true });

        for (const platformDir of platforms) {
          if (!platformDir.isDirectory()) continue;

          libraries.push({
            libName: libDir.name,
            commit: commitDir.name,
            platform: platformDir.name,
            path: path.join(commitPath, platformDir.name),
          });
        }
      }
    }
  } catch {
    // Store 目录不存在
  }

  return libraries;
}

/**
 * 验证平台目录是否有有效内容
 * @returns true 有内容，false 为空或只有隐藏文件
 */
export async function validatePlatform(
  libName: string,
  commit: string,
  platform: string
): Promise<boolean> {
  const platformPath = await getPath(libName, commit, platform);
  if (!platformPath) return false;

  try {
    const entries = await fs.readdir(platformPath);
    // 过滤隐藏文件
    const visible = entries.filter(e => !e.startsWith('.'));
    return visible.length > 0;
  } catch {
    return false;
  }
}

/**
 * 确保 Store 目录存在
 */
export async function ensureStoreDir(): Promise<void> {
  const storePath = await getStorePath();
  await fs.mkdir(storePath, { recursive: true });
}

/**
 * 获取 commit 路径（辅助函数）
 * @param storePath Store 根目录路径
 * @param libName 库名
 * @param commit commit hash
 * @returns commit 目录路径
 */
export function getCommitPath(storePath: string, libName: string, commit: string): string {
  return path.join(storePath, libName, commit);
}

/**
 * 检测 Store 版本
 *
 * 检测逻辑:
 * - 存在 _shared 目录 → v0.6
 * - 存在双层平台目录 (platform/platform) → v0.5
 * - 其他情况 → unknown
 *
 * @param commitPath commit 目录路径
 * @returns Store 版本
 */
export async function detectStoreVersion(commitPath: string): Promise<StoreVersion> {
  // 检查目录是否存在
  try {
    await fs.access(commitPath);
  } catch {
    return 'unknown';
  }

  // 检查 _shared 目录 → v0.6
  const sharedPath = path.join(commitPath, '_shared');
  try {
    await fs.access(sharedPath);
    return 'v0.6';
  } catch {
    // _shared 不存在，继续检查
  }

  // 检查是否有双层平台目录 → v0.5
  for (const platform of KNOWN_PLATFORM_VALUES) {
    const innerPath = path.join(commitPath, platform, platform);
    try {
      await fs.access(innerPath);
      return 'v0.5';
    } catch {
      // 继续检查下一个平台
    }
  }

  return 'unknown';
}

/**
 * 确保 Store 兼容性
 *
 * 检测指定库的 Store 版本，如果是 v0.5 旧版结构则抛出错误，
 * 提示用户删除后重新 link。
 *
 * @param storePath Store 根目录路径
 * @param libName 库名
 * @param commit commit hash
 * @throws Error 当检测到 v0.5 旧版结构时
 */
export async function ensureCompatibleStore(
  storePath: string,
  libName: string,
  commit: string
): Promise<void> {
  const commitPath = getCommitPath(storePath, libName, commit);

  // 检查目录是否存在
  try {
    await fs.access(commitPath);
  } catch {
    // 目录不存在，新库无需检测
    return;
  }

  const version = await detectStoreVersion(commitPath);

  if (version === 'v0.5') {
    throw new Error(
      `Store 结构不兼容 (v0.5)\n` +
      `库: ${libName}@${commit.slice(0, 7)}\n` +
      `请删除后重新 link:\n` +
      `  rm -rf "${commitPath}"\n` +
      `  tanmi-dock link`
    );
  }
}

/**
 * 检查 Store 中指定 lib/commit 的平台完整性
 *
 * 遍历请求的平台数组，检查每个平台目录是否存在于 Store 中，
 * 返回已存在和缺失的平台列表。
 *
 * @param libName 库名
 * @param commit commit hash
 * @param platforms 要检查的平台列表
 * @returns PlatformCompletenessResult 包含 existing 和 missing 数组
 */
export async function checkPlatformCompleteness(
  libName: string,
  commit: string,
  platforms: string[]
): Promise<PlatformCompletenessResult> {
  // 空数组直接返回
  if (platforms.length === 0) {
    return { existing: [], missing: [] };
  }

  const storePath = await getStorePath();
  const commitPath = getCommitPath(storePath, libName, commit);

  const existing: string[] = [];
  const missing: string[] = [];

  for (const platform of platforms) {
    const platformPath = path.join(commitPath, platform);
    try {
      await fs.access(platformPath);
      existing.push(platform);
    } catch {
      missing.push(platform);
    }
  }

  return { existing, missing };
}

/**
 * 检测 Store 中的库是否为 General 类型
 * 条件：有 _shared 目录（且有内容）且 无任何已知平台目录
 */
export async function isGeneralLib(libName: string, commit: string): Promise<boolean> {
  const storePath = await getStorePath();
  const commitPath = path.join(storePath, libName, commit);

  try {
    const entries = await fs.readdir(commitPath, { withFileTypes: true });
    const hasShared = entries.some(e => e.isDirectory() && e.name === '_shared');
    if (!hasShared) return false;

    // 检查 _shared 目录是否有内容（空目录不算 General 库）
    const sharedPath = path.join(commitPath, '_shared');
    if (!await hasVisibleContent(sharedPath)) return false;

    // KNOWN_PLATFORM_VALUES 已在文件顶部静态导入
    let hasPlatform = false;
    for (const entry of entries) {
      if (!entry.isDirectory() || !KNOWN_PLATFORM_VALUES.includes(entry.name)) continue;
      const platformPath = path.join(commitPath, entry.name);
      if (await hasVisibleContent(platformPath)) {
        hasPlatform = true;
        break;
      }
    }

    return !hasPlatform;
  } catch {
    return false;
  }
}

/**
 * 采集平台目录的内容身份与空间占用快照。
 * size 是文件系统实际分配空间，仅服务空间统计；fileCount 和 contentHash 用于内容完整性判断。
 * @param libName 库名
 * @param commit commit hash
 * @param platform 平台名
 * @returns 完整性信息
 */
export async function captureIntegrity(
  libName: string, commit: string, platform: string
): Promise<{
  size: number;
  fileCount: number;
  nodeCount: number;
  contentHash: string;
  integrityVersion: typeof CURRENT_INTEGRITY_VERSION;
}> {
  const storePath = await getStorePath();
  const platformPath = getStoreContentPath(storePath, libName, commit, platform);
  const integrity = await getDirectoryIntegrity(platformPath);
  debugResultSafely(
    `[store-integrity] 采集完成: lib=${libName}, commit=${commit}, platform=${platform}, ` +
      `path=${platformPath}, allocatedSize=${integrity.size}, fileCount=${integrity.fileCount}, ` +
      `nodeCount=${integrity.nodeCount}, integrityVersion=${integrity.integrityVersion}, ` +
      `contentHash=${integrity.contentHash}`,
    `store-integrity-capture:${libName}:${commit}:${platform}`
  );
  return integrity;
}

/**
 * 快速校验：比较文件数量，同时采集当前空间占用供诊断。
 * 相同内容在不同文件系统或复制方式下可能占用不同空间，因此 size 不参与完整性判断。
 * @param libName 库名
 * @param commit commit hash
 * @param platform 平台名
 * @param expected 期望值
 * @returns 校验结果
 */
export async function quickVerify(
  libName: string, commit: string, platform: string,
  expected: { size: number; fileCount?: number }
): Promise<{ valid: boolean; reason?: string; actual?: { fileCount: number; size: number } }> {
  let platformPath = 'unresolved';
  try {
    const storePath = await getStorePath();
    platformPath = getStoreContentPath(storePath, libName, commit, platform);
    debugResultSafely(
      `[store-integrity] 快速检查开始: lib=${libName}, commit=${commit}, platform=${platform}, ` +
      `path=${platformPath}, registeredSize=${expected.size}, ` +
      `registeredFileCount=${expected.fileCount ?? 'missing'}`
    );

    if (expected.fileCount == null) {
      debugResultSafely(
        `[store-integrity] 快速检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
        `path=${platformPath}, result=valid, reason=file-count-not-registered, action=defer-to-caller`
      );
      return { valid: true };
    }

    const [actualFileCount, actualSize] = await Promise.all([
      countFiles(platformPath),
      getDirSize(platformPath),
    ]);

    const actual = { fileCount: actualFileCount, size: actualSize };
    debugResultSafely(
      `[store-integrity] 快速检查测量: lib=${libName}, commit=${commit}, platform=${platform}, ` +
      `path=${platformPath}, actualSize=${actualSize}, actualFileCount=${actualFileCount}`
    );

    if (actualFileCount !== expected.fileCount) {
      const reason = `fileCount mismatch: expected ${expected.fileCount}, got ${actualFileCount}`;
      debugResultSafely(
        `[store-integrity] 快速检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
        `path=${platformPath}, result=invalid, reason=${reason}, action=report-corruption`
      );
      return { valid: false, reason, actual };
    }
    debugResultSafely(
      `[store-integrity] 快速检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
      `path=${platformPath}, result=valid, reason=file-count-match, action=keep`
    );
    return { valid: true, actual };
  } catch (err) {
    logResultSafely(
      () =>
        logger.error(
          `[store-integrity] 快速检查异常: lib=${libName}, commit=${commit}, platform=${platform}, ` +
            `path=${platformPath}, registeredSize=${expected.size}, ` +
            `registeredFileCount=${expected.fileCount}, error=${(err as Error).message}, action=propagate`
        ),
      `store-quick-verify-failure:${libName}:${commit}:${platform}`
    );
    throw err;
  }
}

/**
 * 完整校验：比较文件数量和内容哈希，size 仅作为空间占用快照返回。
 * @param libName 库名
 * @param commit commit hash
 * @param platform 平台名
 * @param expected 期望值
 * @returns 校验结果
 */
export async function fullVerify(
  libName: string, commit: string, platform: string,
  expected: {
    size: number;
    fileCount?: number;
    nodeCount?: number;
    contentHash?: string;
    integrityVersion?: number;
  }
): Promise<{
  valid: boolean;
  reason?: string;
  actual?: { fileCount: number; nodeCount?: number; size: number; contentHash?: string };
}> {
  let storePath: string;
  try {
    storePath = await getStorePath();
  } catch (err) {
    logResultSafely(
      () =>
        logger.error(
          `[store-integrity] 完整检查异常: lib=${libName}, commit=${commit}, platform=${platform}, ` +
            `path=unresolved, registeredSize=${expected.size}, ` +
            `registeredFileCount=${expected.fileCount ?? 'missing'}, ` +
            `registeredNodeCount=${expected.nodeCount ?? 'missing'}, ` +
            `integrityVersion=${expected.integrityVersion ?? 1}, ` +
            `registeredHash=${expected.contentHash ?? 'missing'}, error=${(err as Error).message}, action=propagate`
        ),
      `store-full-verify-unresolved:${libName}:${commit}:${platform}`
    );
    throw err;
  }
  return fullVerifyAt(storePath, libName, commit, platform, expected);
}

/** 使用调用方提供的 Store 根目录执行完整校验，全程不读取或迁移配置。 */
export async function fullVerifyAt(
  storePath: string,
  libName: string,
  commit: string,
  platform: string,
  expected: {
    size: number;
    fileCount?: number;
    nodeCount?: number;
    contentHash?: string;
    integrityVersion?: number;
  }
): Promise<{
  valid: boolean;
  reason?: string;
  actual?: { fileCount: number; nodeCount?: number; size: number; contentHash?: string };
}> {
  let platformPath = 'unresolved';
  try {
    platformPath = getStoreContentPath(storePath, libName, commit, platform);
    debugResultSafely(
      `[store-integrity] 完整检查开始: lib=${libName}, commit=${commit}, platform=${platform}, ` +
      `path=${platformPath}, registeredSize=${expected.size}, ` +
      `registeredFileCount=${expected.fileCount ?? 'missing'}, ` +
      `registeredNodeCount=${expected.nodeCount ?? 'missing'}, ` +
      `integrityVersion=${expected.integrityVersion ?? 1}, ` +
      `registeredHash=${expected.contentHash ?? 'missing'}`
    );

    const integrityVersion = expected.integrityVersion ?? 1;
    const integrityState = classifyIntegrityVersion(expected.integrityVersion);
    if (integrityState === 'unknown') {
      throw new Error(`不支持的完整性版本: ${integrityVersion}`);
    }

    if (expected.fileCount == null && expected.contentHash == null) {
      debugResultSafely(
        `[store-integrity] 完整检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
        `path=${platformPath}, result=valid, reason=integrity-not-registered, action=defer-to-caller`
      );
      return { valid: true };
    }

    const [actualSize, identity] = await Promise.all([
      getDirSize(platformPath),
      integrityState === 'current'
        ? getDirectoryContentIdentity(platformPath)
        : Promise.resolve(undefined),
    ]);
    const actualFileCount = identity?.fileCount ?? (await countFiles(platformPath));
    const quickActual = {
      fileCount: actualFileCount,
      ...(identity ? { nodeCount: identity.nodeCount } : {}),
      size: actualSize,
    };
    debugResultSafely(
      `[store-integrity] 完整检查测量: lib=${libName}, commit=${commit}, platform=${platform}, ` +
      `path=${platformPath}, actualSize=${actualSize}, actualFileCount=${actualFileCount}, ` +
      `actualNodeCount=${identity?.nodeCount ?? 'not-applicable'}, ` +
      'actualHash=pending'
    );

    if (expected.fileCount != null && actualFileCount !== expected.fileCount) {
      const reason = `fileCount mismatch: expected ${expected.fileCount}, got ${actualFileCount}`;
      debugResultSafely(
        `[store-integrity] 完整检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
        `path=${platformPath}, result=invalid, reason=${reason}, action=report-corruption`
      );
      return { valid: false, reason, actual: quickActual };
    }

    if (expected.contentHash == null) {
      debugResultSafely(
        `[store-integrity] 完整检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
        `path=${platformPath}, result=valid, reason=content-hash-not-registered, action=defer-to-caller`
      );
      return { valid: true, actual: quickActual };
    }

    if (
      integrityState === 'current' &&
      (expected.nodeCount == null || identity?.nodeCount !== expected.nodeCount)
    ) {
      const reason = expected.nodeCount == null
        ? 'nodeCount missing for integrity v2'
        : `nodeCount mismatch: expected ${expected.nodeCount}, got ${identity?.nodeCount ?? 'unknown'}`;
      debugResultSafely(
        `[store-integrity] 完整检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
        `path=${platformPath}, result=invalid, reason=${reason}, action=report-corruption`
      );
      return { valid: false, reason, actual: quickActual };
    }

    const actualHash = identity?.contentHash ?? (await hashDirectoryV1(platformPath));
    const actual = { ...quickActual, contentHash: actualHash };
    debugResultSafely(
      `[store-integrity] 完整检查测量: lib=${libName}, commit=${commit}, platform=${platform}, ` +
      `path=${platformPath}, actualSize=${actualSize}, actualFileCount=${actualFileCount}, ` +
      `actualHash=${actualHash}`
    );

    if (actualHash !== expected.contentHash) {
      const reason = `contentHash mismatch: expected ${expected.contentHash}, got ${actualHash}`;
      debugResultSafely(
        `[store-integrity] 完整检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
        `path=${platformPath}, result=invalid, reason=${reason}, action=report-corruption`
      );
      return { valid: false, reason, actual };
    }

    debugResultSafely(
      `[store-integrity] 完整检查结束: lib=${libName}, commit=${commit}, platform=${platform}, ` +
      `path=${platformPath}, result=valid, reason=content-identity-match, action=keep`
    );
    return { valid: true, actual };
  } catch (err) {
    logResultSafely(
      () =>
        logger.error(
          `[store-integrity] 完整检查异常: lib=${libName}, commit=${commit}, platform=${platform}, ` +
            `path=${platformPath}, registeredSize=${expected.size}, ` +
            `registeredFileCount=${expected.fileCount ?? 'missing'}, ` +
            `registeredNodeCount=${expected.nodeCount ?? 'missing'}, ` +
            `integrityVersion=${expected.integrityVersion ?? 1}, ` +
            `registeredHash=${expected.contentHash ?? 'missing'}, error=${(err as Error).message}, action=propagate`
        ),
      `store-full-verify-failure:${libName}:${commit}:${platform}`
    );
    throw err;
  }
}

export default {
  getLibraryPath,
  getStorePath,
  exists,
  getPath,
  absorb,
  absorbLib,
  absorbLocalLib,
  copy,
  remove,
  getSize,
  getTotalSize,
  listLibraries,
  validatePlatform,
  ensureStoreDir,
  getCommitPath,
  detectStoreVersion,
  ensureCompatibleStore,
  checkPlatformCompleteness,
  isGeneralLib,
  captureIntegrity,
  hasVisibleContent,
  quickVerify,
  fullVerify,
};
