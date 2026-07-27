/**
 * 文件系统工具函数
 * 提取自 core/store.ts, core/linker.ts, commands/link.ts, commands/migrate.ts
 */
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { createReadStream } from 'node:fs';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** 只有这两类错误可以证明目标目录不存在。 */
export function isPathMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export interface CopyDirOptions {
  /** 是否保留符号链接 (默认 false，复制链接目标内容) */
  preserveSymlinks?: boolean;
  /** 迁移目录时，将指向 sourceRoot 内部的绝对链接改写到 destinationRoot。 */
  rewriteInternalAbsoluteSymlinks?: {
    sourceRoot: string;
    destinationRoot: string;
  };
}

function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function rewriteSymlinkTarget(linkTarget: string, options: CopyDirOptions): string {
  const rewrite = options.rewriteInternalAbsoluteSymlinks;
  if (!rewrite || !path.isAbsolute(linkTarget) || !isPathInside(rewrite.sourceRoot, linkTarget)) {
    return linkTarget;
  }
  const relative = path.relative(path.resolve(rewrite.sourceRoot), path.resolve(linkTarget));
  return path.join(path.resolve(rewrite.destinationRoot), relative);
}

interface PreservedSymlinkSpec {
  target: string;
  type?: 'junction' | 'file';
}

async function getPreservedSymlinkSpec(
  sourcePath: string,
  options: CopyDirOptions,
  originalTarget?: string
): Promise<PreservedSymlinkSpec> {
  const linkTarget = originalTarget ?? (await fs.readlink(sourcePath));
  const rewrittenTarget = rewriteSymlinkTarget(linkTarget, options);

  if (process.platform !== 'win32') {
    return { target: rewrittenTarget };
  }

  let targetStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    targetStat = await fs.stat(sourcePath);
  } catch (err) {
    // 断开的链接无法判断目录类型，保留旧行为并交给系统创建。
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { target: rewrittenTarget };
    }
    throw err;
  }
  if (targetStat.isDirectory()) {
    // Windows 的目录链接使用 junction，避免依赖开发者模式或管理员权限。
    const junctionTarget = path.isAbsolute(rewrittenTarget)
      ? rewrittenTarget
      : path.resolve(path.dirname(sourcePath), rewrittenTarget);
    return { target: junctionTarget, type: 'junction' };
  }

  return { target: rewrittenTarget, type: 'file' };
}

async function copyPreservedSymlink(
  sourcePath: string,
  destinationPath: string,
  options: CopyDirOptions
): Promise<void> {
  const spec = await getPreservedSymlinkSpec(sourcePath, options);
  if (spec.type) {
    await fs.symlink(spec.target, destinationPath, spec.type);
  } else {
    await fs.symlink(spec.target, destinationPath);
  }
}

function fileType(stat: Awaited<ReturnType<typeof fs.lstat>>): string {
  if (stat.isSymbolicLink()) return 'symbolic-link';
  if (stat.isDirectory()) return 'directory';
  if (stat.isFile()) return 'file';
  return 'other';
}

/**
 * 递归复制目录
 * @param src 源目录
 * @param dest 目标目录
 * @param options 复制选项
 */
export async function copyDir(
  src: string,
  dest: string,
  options: CopyDirOptions = {}
): Promise<void> {
  await copyDirRecursive(src, dest, options, new Set());
}

async function copyDirRecursive(
  src: string,
  dest: string,
  options: CopyDirOptions,
  activeSources: Set<string>
): Promise<void> {
  const { preserveSymlinks = false } = options;
  let resolvedSource: string | undefined;

  if (!preserveSymlinks) {
    resolvedSource = await fs.realpath(src);
    if (activeSources.has(resolvedSource)) {
      throw new Error(`复制目录时检测到循环链接: ${src} -> ${resolvedSource}`);
    }
    activeSources.add(resolvedSource);
  }

  try {
    await fs.mkdir(dest, { recursive: true });
    const entries = await fs.readdir(src, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        await copyDirRecursive(srcPath, destPath, options, activeSources);
      } else if (preserveSymlinks && entry.isSymbolicLink()) {
        // 保持符号链接
        await copyPreservedSymlink(srcPath, destPath, options);
      } else if (entry.isSymbolicLink()) {
        // 展开链接时需要区分文件和目录；目录链接不能交给 copyFile 处理。
        const targetStat = await fs.stat(srcPath);
        if (targetStat.isDirectory()) {
          await copyDirRecursive(srcPath, destPath, options, activeSources);
        } else {
          await fs.copyFile(srcPath, destPath);
        }
      } else {
        await fs.copyFile(srcPath, destPath);
      }
    }
  } finally {
    if (resolvedSource) activeSources.delete(resolvedSource);
  }
}

/**
 * 带进度回调的目录复制
 * @param src 源目录
 * @param dest 目标目录
 * @param totalSize 预计总大小 (bytes)
 * @param onProgress 进度回调 (copiedBytes, totalBytes) => void
 */
export async function copyDirWithProgress(
  src: string,
  dest: string,
  totalSize: number,
  onProgress?: (copiedBytes: number, totalBytes: number) => void,
  options: CopyDirOptions = {}
): Promise<void> {
  let copiedBytes = 0;

  async function copyRecursive(srcDir: string, destDir: string): Promise<void> {
    await fs.mkdir(destDir, { recursive: true });
    const entries = await fs.readdir(srcDir, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);

      if (entry.isDirectory()) {
        await copyRecursive(srcPath, destPath);
      } else if (options.preserveSymlinks && entry.isSymbolicLink()) {
        const linkStat = await fs.lstat(srcPath);
        await copyPreservedSymlink(srcPath, destPath, options);
        copiedBytes += linkStat.size;
        onProgress?.(copiedBytes, totalSize);
      } else {
        const stat = await fs.stat(srcPath);
        await fs.copyFile(srcPath, destPath);
        copiedBytes += stat.size;
        onProgress?.(copiedBytes, totalSize);
      }
    }
  }

  await copyRecursive(src, dest);
}

/**
 * 验证复制后的目录结构、文件长度和符号链接目标。
 * 该检查避免读取全部文件内容，适合大型 Store 迁移后的即时验证。
 */
export async function verifyCopiedDirectory(
  source: string,
  destination: string,
  options: CopyDirOptions = {}
): Promise<{ valid: boolean; error?: string }> {
  async function verifyEntry(sourcePath: string, destinationPath: string): Promise<string | null> {
    let sourceStat: Awaited<ReturnType<typeof fs.lstat>>;
    let destinationStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      [sourceStat, destinationStat] = await Promise.all([
        options.preserveSymlinks ? fs.lstat(sourcePath) : fs.stat(sourcePath),
        fs.lstat(destinationPath),
      ]);
    } catch (err) {
      return `无法读取复制项: ${destinationPath} - ${(err as Error).message}`;
    }
    if (fileType(sourceStat) !== fileType(destinationStat)) {
      return `复制项类型不一致: ${destinationPath}`;
    }
    if (sourceStat.isSymbolicLink()) {
      const [sourceTarget, destinationTarget] = await Promise.all([
        fs.readlink(sourcePath),
        fs.readlink(destinationPath),
      ]);
      const expectedTarget = options.preserveSymlinks
        ? (await getPreservedSymlinkSpec(sourcePath, options, sourceTarget)).target
        : sourceTarget;
      const comparableDestination = process.platform === 'win32'
        ? path.toNamespacedPath(path.resolve(destinationTarget)).toLowerCase()
        : destinationTarget;
      const comparableExpected = process.platform === 'win32'
        ? path.toNamespacedPath(path.resolve(expectedTarget)).toLowerCase()
        : expectedTarget;
      return comparableDestination === comparableExpected
        ? null
        : `符号链接目标不一致: ${destinationPath}`;
    }
    if (sourceStat.isFile()) {
      return sourceStat.size === destinationStat.size
        ? null
        : `文件长度不一致: ${destinationPath}`;
    }
    if (!sourceStat.isDirectory()) return null;

    const [sourceEntries, destinationEntries] = await Promise.all([
      fs.readdir(sourcePath),
      fs.readdir(destinationPath),
    ]);
    const sourceNames = [...sourceEntries].sort();
    const destinationNames = [...destinationEntries].sort();
    if (JSON.stringify(sourceNames) !== JSON.stringify(destinationNames)) {
      return `目录内容不一致: ${destinationPath}`;
    }
    for (const name of sourceNames) {
      const error = await verifyEntry(path.join(sourcePath, name), path.join(destinationPath, name));
      if (error) return error;
    }
    return null;
  }

  const error = await verifyEntry(source, destination);
  return error ? { valid: false, error } : { valid: true };
}

/** 将目录树中指向旧根目录的符号链接更新到新根目录。 */
export async function rewriteInternalSymlinks(
  rootPath: string,
  sourceRoot: string,
  destinationRoot: string
): Promise<number> {
  const updatedPaths: string[] = [];
  try {
    await fs.lstat(rootPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  async function visit(currentPath: string): Promise<number> {
    const stat = await fs.lstat(currentPath);
    if (stat.isSymbolicLink()) {
      const linkTarget = await fs.readlink(currentPath);
      const absoluteTarget = path.isAbsolute(linkTarget)
        ? path.resolve(linkTarget)
        : path.resolve(path.dirname(currentPath), linkTarget);
      if (!isPathInside(sourceRoot, absoluteTarget)) return 0;
      const relative = path.relative(path.resolve(sourceRoot), absoluteTarget);
      const replacement = path.join(path.resolve(destinationRoot), relative);
      await fs.unlink(currentPath);
      await fs.symlink(replacement, currentPath);
      updatedPaths.push(currentPath);
      return 1;
    }
    if (!stat.isDirectory()) return 0;
    const names = await fs.readdir(currentPath);
    let updated = 0;
    for (const name of names) updated += await visit(path.join(currentPath, name));
    return updated;
  }

  try {
    return await visit(rootPath);
  } catch (err) {
    // 单个目录树更新失败时恢复本次已经改写的链接，避免留下半迁移状态。
    for (const updatedPath of updatedPaths.reverse()) {
      try {
        const currentTarget = await fs.readlink(updatedPath);
        const absoluteTarget = path.isAbsolute(currentTarget)
          ? path.resolve(currentTarget)
          : path.resolve(path.dirname(updatedPath), currentTarget);
        const relative = path.relative(path.resolve(destinationRoot), absoluteTarget);
        const originalTarget = path.join(path.resolve(sourceRoot), relative);
        await fs.unlink(updatedPath);
        await fs.symlink(originalTarget, updatedPath);
      } catch {
        // 上层迁移流程会记录原始异常；失败链接保留现场供 check 检查。
      }
    }
    throw err;
  }
}

/**
 * 计算目录大小（使用系统命令 du 加速）
 * @param dirPath 目录路径
 * @returns 目录大小 (bytes)
 */
export async function getDirSize(dirPath: string): Promise<number> {
  try {
    // 使用 du -sk 获取目录大小（KB），比递归遍历快很多
    // -s: 汇总, -k: 以 KB 为单位
    const { stdout } = await execFileAsync('du', ['-sk', dirPath], {
      timeout: 30000, // 30 秒超时
    });
    // 输出格式: "12345\t/path/to/dir"
    const sizeKB = parseInt(stdout.split('\t')[0], 10);
    if (!Number.isNaN(sizeKB)) {
      return sizeKB * 1024;
    }
  } catch {
    // du 命令失败，回退到递归方式
  }

  // 回退：递归遍历（Windows 或 du 失败时）
  return getDirSizeFallback(dirPath);
}

/**
 * 递归计算目录大小（回退方案）
 */
async function getDirSizeFallback(dirPath: string): Promise<number> {
  let size = 0;

  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);

      if (entry.isDirectory()) {
        size += await getDirSizeFallback(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        size += stat.size;
      }
    }
  } catch {
    // 目录不存在或无法访问
  }

  return size;
}

/**
 * 确保目录存在
 * @param dirPath 目录路径
 */
export async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

/**
 * 安全删除目录
 * @param dirPath 目录路径
 */
export async function removeDir(dirPath: string): Promise<void> {
  await fs.rm(dirPath, { recursive: true, force: true });
}

/**
 * 递归统计目录下的文件总数
 * @param dirPath 目录路径
 * @returns 文件总数，目录不存在返回 0
 */
export async function countFiles(dirPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('find', [dirPath, '-type', 'f'], {
      timeout: 30000,
    });
    // find 输出每行一个文件路径，空输出表示 0 个文件
    const trimmed = stdout.trim();
    if (trimmed === '') return 0;
    return trimmed.split('\n').length;
  } catch {
    // find 命令失败，回退到递归方式
  }

  return countFilesFallback(dirPath);
}

/**
 * 递归统计文件数（回退方案）
 */
async function countFilesFallback(dirPath: string): Promise<number> {
  let count = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        count += await countFilesFallback(fullPath);
      } else if (entry.isFile()) {
        count++;
      }
    }
  } catch {
    // 目录不存在或无法访问
  }
  return count;
}

/**
 * 计算目录内容的 MD5 哈希
 * 基于排序后的相对路径和文件内容，保证确定性
 * @param dirPath 目录路径
 * @returns MD5 哈希字符串
 */
export async function hashDirectory(dirPath: string): Promise<string> {
  // 收集所有文件的相对路径
  const files = await collectFilePaths(dirPath);
  files.sort();

  const hash = crypto.createHash('md5');

  for (const relPath of files) {
    hash.update(relPath);
    const absPath = path.join(dirPath, relPath);
    // 流式读取文件内容
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(absPath);
      stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
      stream.on('end', resolve);
      stream.on('error', reject);
    });
  }

  return hash.digest('hex');
}

/**
 * 递归收集目录下所有文件的相对路径
 */
async function collectFilePaths(dirPath: string): Promise<string[]> {
  const files: string[] = [];
  try {
    const { stdout } = await execFileAsync('find', [dirPath, '-type', 'f'], {
      timeout: 30000,
    });
    const trimmed = stdout.trim();
    if (trimmed === '') return files;
    for (const line of trimmed.split('\n')) {
      files.push(path.relative(dirPath, line));
    }
  } catch {
    // find 命令失败，回退到递归方式
    await collectFilePathsFallback(dirPath, dirPath, files);
  }
  return files;
}

/**
 * 递归收集文件路径（回退方案）
 */
async function collectFilePathsFallback(
  basePath: string,
  currentPath: string,
  files: string[]
): Promise<void> {
  try {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await collectFilePathsFallback(basePath, fullPath, files);
      } else if (entry.isFile()) {
        files.push(path.relative(basePath, fullPath));
      }
    }
  } catch {
    // 目录不存在或无法访问
  }
}

/**
 * 获取目录完整性信息（size + fileCount + contentHash）
 * @param dirPath 目录路径
 * @returns 完整性信息对象
 */
export async function getDirectoryIntegrity(dirPath: string): Promise<{
  size: number; fileCount: number; contentHash: string;
}> {
  const [size, fileCount, contentHash] = await Promise.all([
    getDirSize(dirPath),
    countFiles(dirPath),
    hashDirectory(dirPath),
  ]);
  return { size, fileCount, contentHash };
}

export default {
  copyDir,
  copyDirWithProgress,
  verifyCopiedDirectory,
  rewriteInternalSymlinks,
  getDirSize,
  ensureDir,
  removeDir,
  countFiles,
  hashDirectory,
  getDirectoryIntegrity,
};
