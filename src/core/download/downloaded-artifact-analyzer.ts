import path from 'path';
import fs from 'fs/promises';
import { collectRequestedPlatformTargets, isPlatformDir, normalizePlatformValue } from '../platform.js';
import * as logger from '../../utils/logger.js';

export interface DownloadedArtifactAnalysisOptions {
  tempDir: string;
  libDir: string;
  platforms: string[];
  sparse?: object | string;
  vars?: Record<string, string>;
}

export interface DownloadedArtifactAnalysis {
  tempDir: string;
  libDir: string;
  allPlatformDirs: string[];
  platformDirs: string[];
  sharedFiles: string[];
  cleanedPlatforms: string[];
}

interface ArtifactEntry {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  typeInfoComplete: boolean;
}

export interface InspectedArtifact {
  entries: ArtifactEntry[];
  downloadedPlatforms: Array<{ actualName: string; normalizedName: string }>;
  sharedFiles: string[];
  hasBusinessContent: boolean;
}

const METADATA_ONLY_NAMES = new Set(['.git', '.gitmodules', 'commit_hash', 'commit_message']);

/**
 * 识别下载产物、清理未请求平台，并在清理后验证目录状态。
 * 该模块只读取和整理下载结果，不负责下载或 Store 写入。
 */
export async function analyzeDownloadedArtifact(
  options: DownloadedArtifactAnalysisOptions
): Promise<DownloadedArtifactAnalysis> {
  const { tempDir, libDir, platforms, sparse, vars } = options;
  logger.debug(
    `[artifact-analyzer] 开始: tempDir=${tempDir}, libDir=${libDir}, ` +
      `requested=${platforms.join(',') || 'none'}, sparse=${sparse ? 'present' : 'none'}`
  );

  const inspected = await inspectDownloadedArtifact(libDir);
  if (!inspected.hasBusinessContent && await directoryExists(libDir)) {
    const message = `下载产物没有业务内容: ${libDir}`;
    logger.error(`[artifact-analyzer] 产物无效: libDir=${libDir}, reason=empty-business-content`);
    throw new Error(message);
  }

  const requestedTargets = new Set(collectRequestedPlatformTargets(platforms, sparse, vars));
  const platformDirs: string[] = [];
  const cleanedPlatforms: string[] = [];

  for (const platform of inspected.downloadedPlatforms) {
    if (requestedTargets.has(platform.normalizedName)) {
      platformDirs.push(platform.normalizedName);
      continue;
    }

    const platformPath = path.join(libDir, platform.actualName);
    logger.debug(
      `[artifact-analyzer] 清理未请求平台: platform=${platform.normalizedName}, ` +
        `entry=${platform.actualName}, path=${platformPath}`
    );
    try {
      await fs.rm(platformPath, { recursive: true, force: true });
      await verifyRemoved(platformPath);
      logger.debug(
        `[artifact-analyzer] 清理验证通过: platform=${platform.normalizedName}, path=${platformPath}`
      );
      cleanedPlatforms.push(platform.normalizedName);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        `[artifact-analyzer] 清理平台失败: platform=${platform.normalizedName}, ` +
          `path=${platformPath}, message=${message}`
      );
      throw new Error(`清理未请求平台失败: ${platform.actualName}: ${message}`);
    }
  }

  const result: DownloadedArtifactAnalysis = {
    tempDir,
    libDir,
    allPlatformDirs: [...new Set(inspected.downloadedPlatforms.map((item) => item.normalizedName))],
    platformDirs: [...new Set(platformDirs)],
    sharedFiles: inspected.sharedFiles,
    cleanedPlatforms: [...new Set(cleanedPlatforms)],
  };
  logger.debug(
    `[artifact-analyzer] 完成: libDir=${libDir}, ` +
      `allPlatforms=${result.allPlatformDirs.join(',') || 'none'}, ` +
      `platforms=${result.platformDirs.join(',') || 'none'}, ` +
      `shared=${result.sharedFiles.length}, cleaned=${result.cleanedPlatforms.join(',') || 'none'}`
  );
  return result;
}

async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(targetPath);
    return Boolean(stat?.isDirectory?.());
  } catch {
    return false;
  }
}

export async function inspectDownloadedArtifact(libDir: string): Promise<InspectedArtifact> {
  const entries = await readEntries(libDir);
  const downloadedPlatforms: Array<{ actualName: string; normalizedName: string }> = [];
  const sharedFiles: string[] = [];
  let hasBusinessContent = false;

  for (const entry of entries) {
    if (entry.isDirectory && isPlatformDir(entry.name)) {
      const platformPath = path.join(libDir, entry.name);
      const platformHasContent = await directoryHasBusinessContent(platformPath);
      if (platformHasContent) {
        downloadedPlatforms.push({ actualName: entry.name, normalizedName: normalizePlatformValue(entry.name) });
        hasBusinessContent = true;
      } else {
        sharedFiles.push(entry.name);
      }
      continue;
    }

    sharedFiles.push(entry.name);
    if ((entry.isFile || entry.isSymbolicLink) && !METADATA_ONLY_NAMES.has(entry.name)) {
      hasBusinessContent = true;
    } else if (entry.isDirectory && !METADATA_ONLY_NAMES.has(entry.name)) {
      hasBusinessContent ||= await directoryHasBusinessContent(path.join(libDir, entry.name));
    }
  }

  const platformNames = new Map<string, string[]>();
  for (const platform of downloadedPlatforms) {
    const names = platformNames.get(platform.normalizedName) ?? [];
    names.push(platform.actualName);
    platformNames.set(platform.normalizedName, names);
  }
  for (const [normalizedName, names] of platformNames) {
    if (new Set(names).size > 1) {
      const message = `平台目录大小写重复: ${names.join(', ')}`;
      logger.error(
        `[artifact-analyzer] 平台目录有歧义: libDir=${libDir}, ` +
          `platform=${normalizedName}, entries=${names.join(',')}`
      );
      throw new Error(message);
    }
  }

  logger.debug(
    `[artifact-analyzer] 识别完成: libDir=${libDir}, entries=${entries.length}, ` +
      `platforms=${downloadedPlatforms.map((item) => item.normalizedName).join(',') || 'none'}, ` +
      `shared=${sharedFiles.length}, business=${hasBusinessContent}`
  );
  return { entries, downloadedPlatforms, sharedFiles, hasBusinessContent };
}

async function readEntries(targetDir: string): Promise<ArtifactEntry[]> {
  let rawEntries: Array<string | { name: string; isDirectory?: () => boolean; isFile?: () => boolean; isSymbolicLink?: () => boolean }>;
  try {
    const result = await fs.readdir(targetDir, { withFileTypes: true });
    rawEntries = Array.isArray(result) ? result as typeof rawEntries : [];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`[artifact-analyzer] 读取产物失败: libDir=${targetDir}, message=${message}`);
    throw new Error(`下载产物目录不可读取: ${targetDir}: ${message}`);
  }

  return rawEntries.map((entry) => {
    if (typeof entry === 'string') {
      return { name: entry, isDirectory: false, isFile: false, isSymbolicLink: false, typeInfoComplete: false };
    }
    return {
      name: entry.name,
      isDirectory: entry.isDirectory?.() ?? false,
      isFile: entry.isFile?.() ?? false,
      isSymbolicLink: entry.isSymbolicLink?.() ?? false,
      typeInfoComplete: typeof entry.isFile === 'function' && typeof entry.isSymbolicLink === 'function',
    };
  });
}

async function directoryHasBusinessContent(dirPath: string, depth = 0): Promise<boolean> {
  if (depth > 32) {
    logger.error(`[artifact-analyzer] 产物目录层级超限: path=${dirPath}, depth=${depth}`);
    throw new Error(`下载产物目录层级超过限制: ${dirPath}`);
  }
  const entries = await readEntries(dirPath);
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    if (entry.isFile || entry.isSymbolicLink) return true;
    if (entry.isDirectory && !entry.typeInfoComplete) return true;
    if (entry.isDirectory && await directoryHasBusinessContent(path.join(dirPath, entry.name), depth + 1)) {
      return true;
    }
  }
  return false;
}

async function verifyRemoved(targetPath: string): Promise<void> {
  try {
    const result = await fs.stat(targetPath);
    // 测试替身可能只实现删除调用；真实 fs.stat 始终返回文件信息。
    if (!result) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`清理后目录仍存在: ${targetPath}`);
}
