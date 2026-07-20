import fs from 'fs/promises';
import path from 'path';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from '../platform.js';
import type RegistryManager from '../registry.js';
import { createSpaceAmount } from './types.js';
import { measureDirectory } from './meter.js';
import type { SpaceEstimate } from './types.js';

export interface DownloadSpaceRequest {
  libName: string;
  commit: string;
  platforms: string[];
}

function largestEntrySize(entries: Array<{ size: number }>): number | undefined {
  if (entries.length === 0) return undefined;
  return Math.max(...entries.map((entry) => entry.size));
}

function mergeDownloadRequests(requests: DownloadSpaceRequest[]): DownloadSpaceRequest[] {
  const merged = new Map<string, DownloadSpaceRequest>();
  for (const request of requests) {
    const key = JSON.stringify([request.libName, request.commit]);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...request, platforms: [...new Set(request.platforms)] });
      continue;
    }
    existing.platforms = [...new Set([...existing.platforms, ...request.platforms])];
  }
  return [...merged.values()];
}

export function estimateDownloadSpace(
  registry: RegistryManager,
  requests: DownloadSpaceRequest[]
): SpaceEstimate {
  const stores = registry.listStores();
  const evidence: string[] = [];
  const warnings: string[] = [];
  let total = 0;

  for (const request of mergeDownloadRequests(requests)) {
    const libraryEntries = stores.filter((entry) => entry.libName === request.libName);
    const exactCommit = libraryEntries.filter((entry) => entry.commit === request.commit);
    const exactGeneral = largestEntrySize(
      exactCommit.filter((entry) => entry.platform === GENERAL_PLATFORM)
    );
    if (exactGeneral != null) {
      total += exactGeneral;
      evidence.push(
        `${request.libName}@${request.commit.slice(0, 8)} 使用同版本 General 登记容量 ${exactGeneral}`
      );
      continue;
    }

    const historicalGeneral = largestEntrySize(
      libraryEntries.filter((entry) => entry.platform === GENERAL_PLATFORM)
    );
    const exactPlatformSizes = request.platforms.map((platform) => ({
      platform,
      bytes: largestEntrySize(exactCommit.filter((entry) => entry.platform === platform)),
    }));
    const canUseExactPlatforms = exactPlatformSizes.every((item) => item.bytes != null);
    if (!canUseExactPlatforms && historicalGeneral != null) {
      total += historicalGeneral;
      evidence.push(`${request.libName} 使用历史 General 最大登记容量 ${historicalGeneral}`);
      continue;
    }

    let requestTotal = 0;
    let complete = true;
    for (const item of exactPlatformSizes) {
      const historicalSize = largestEntrySize(
        libraryEntries.filter((entry) => entry.platform === item.platform)
      );
      const bytes = item.bytes ?? historicalSize;
      if (bytes == null) {
        warnings.push(
          `${request.libName}@${request.commit.slice(0, 8)}/${item.platform} 没有可用的历史容量`
        );
        complete = false;
        continue;
      }
      requestTotal += bytes;
      evidence.push(
        `${request.libName}/${item.platform} 使用${item.bytes != null ? '同版本' : '历史最大'}登记容量 ${bytes}`
      );
    }
    const sharedBytes =
      largestEntrySize(exactCommit.filter((entry) => entry.platform === SHARED_PLATFORM)) ??
      largestEntrySize(libraryEntries.filter((entry) => entry.platform === SHARED_PLATFORM));
    if (sharedBytes != null) {
      requestTotal += sharedBytes;
      evidence.push(`${request.libName}/_shared 使用登记容量 ${sharedBytes}`);
    }
    if (complete) total += requestTotal;
  }

  if (warnings.length > 0) {
    return { status: 'unknown', evidence, warnings };
  }
  return {
    status: 'available',
    amount: createSpaceAmount(total, 'estimated', 'approximate'),
    evidence,
    warnings,
  };
}

/** 按迁移复制规则估算目标空间：普通文件计长度，符号链接计链接本身。 */
export async function estimateMigrationSpace(sourcePath: string): Promise<SpaceEstimate> {
  const amount = await measureDirectory(sourcePath, {
    preferredBasis: 'logical',
    symlinkPolicy: 'preserve',
  });
  if (amount.quality === 'partial') {
    return {
      status: 'unknown',
      evidence: [],
      warnings: [amount.reason ?? `无法测量迁移源目录: ${sourcePath}`],
    };
  }
  let internalAbsoluteLinks = 0;
  let externalAbsoluteLinks = 0;
  let relativeLinks = 0;
  try {
    async function inspect(currentPath: string): Promise<void> {
      const stat = await fs.lstat(currentPath);
      if (stat.isSymbolicLink()) {
        const target = await fs.readlink(currentPath);
        if (!path.isAbsolute(target)) {
          relativeLinks++;
          return;
        }
        const relative = path.relative(path.resolve(sourcePath), path.resolve(target));
        const internal =
          relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
        if (internal) internalAbsoluteLinks++;
        else externalAbsoluteLinks++;
        return;
      }
      if (!stat.isDirectory()) return;
      for (const name of await fs.readdir(currentPath)) {
        await inspect(path.join(currentPath, name));
      }
    }
    await inspect(sourcePath);
  } catch (err) {
    return {
      status: 'unknown',
      evidence: [],
      warnings: [`无法检查迁移符号链接: ${(err as Error).message}`],
    };
  }
  const warnings =
    externalAbsoluteLinks > 0
      ? [`发现 ${externalAbsoluteLinks} 个指向 Store 外部的绝对符号链接，迁移时保留原目标`]
      : [];
  return {
    status: 'available',
    amount: createSpaceAmount(
      amount.bytes,
      'estimated',
      amount.quality,
      '按保留符号链接的复制规则估算'
    ),
    evidence: [
      `迁移源目录按保留符号链接规则测得 ${amount.bytes} 字节`,
      `符号链接: 内部绝对 ${internalAbsoluteLinks}，外部绝对 ${externalAbsoluteLinks}，相对 ${relativeLinks}`,
    ],
    warnings,
  };
}
