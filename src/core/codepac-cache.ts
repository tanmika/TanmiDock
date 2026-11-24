import fs from 'fs/promises';
import path from 'path';
import { debug, error } from '../utils/logger.js';
import {
  assertPathOutsideStore,
  prepareWritableDirectory,
  type WritablePreparationResult,
} from './store-write-protection.js';
import type { Transaction } from './transaction.js';

export interface SyncCodepacCacheOptions {
  projectRoot: string;
  storePath: string;
  transaction: Transaction;
  reason: string;
  dryRun?: boolean;
}

export interface CodepacCacheSyncResult {
  status: 'planned' | 'unchanged' | 'written';
  cachePath: string;
  directoryPreparation: WritablePreparationResult;
}

type CacheTargetKind = 'missing' | 'file' | 'symbolic-link';

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function inspectCacheTarget(cachePath: string): Promise<{
  kind: CacheTargetKind;
  linkTarget?: string;
}> {
  try {
    const stat = await fs.lstat(cachePath);
    if (stat.isDirectory()) {
      throw new Error(`cache 目标是目录: ${cachePath}`);
    }
    if (stat.isSymbolicLink()) {
      return {
        kind: 'symbolic-link',
        linkTarget: await fs.readlink(cachePath).catch(() => '(unreadable)'),
      };
    }
    if (!stat.isFile()) {
      throw new Error(`cache 目标不是普通文件: ${cachePath}`);
    }
    return { kind: 'file' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw err;
  }
}

async function filesEqual(leftPath: string, rightPath: string): Promise<boolean> {
  const [left, right] = await Promise.all([fs.readFile(leftPath), fs.readFile(rightPath)]);
  return left.equals(right);
}

/**
 * 配置在 `.cache` 中的快照是否已与配置逐字节一致。
 *
 * 只读判断：快照缺失、不是普通文件或无法读取时都按"未同步"返回 false。
 */
export async function isCodepacCacheCurrent(configPath: string): Promise<boolean> {
  const resolvedConfigPath = path.resolve(configPath);
  const cachePath = path.join(
    path.dirname(resolvedConfigPath),
    '.cache',
    path.basename(resolvedConfigPath)
  );
  try {
    const stat = await fs.lstat(cachePath);
    if (!stat.isFile()) return false;
    return await filesEqual(resolvedConfigPath, cachePath);
  } catch (err) {
    debug(
      `[link-cache] 快照状态读取失败，按未同步处理: config=${resolvedConfigPath}, cache=${cachePath}, ` +
        `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}`
    );
    return false;
  }
}

/**
 * 将 CodePac 配置同步到项目 `.cache`。
 *
 * 目录级 Store 链接先转换为事务管理的项目副本；文件替换同样记录到事务，
 * 使进程中断、写入失败或后续 link 失败时能够恢复原文件或原符号链接。
 */
export async function syncCodepacCache(
  configPath: string,
  options: SyncCodepacCacheOptions
): Promise<CodepacCacheSyncResult> {
  const resolvedConfigPath = path.resolve(configPath);
  const configDir = path.dirname(resolvedConfigPath);
  const cacheDir = path.join(configDir, '.cache');
  const cachePath = path.join(cacheDir, path.basename(resolvedConfigPath));
  const artifactPrefix = `.${path.basename(resolvedConfigPath)}.tanmi-dock-${options.transaction.id}`;
  const tempPath = path.join(cacheDir, `${artifactPrefix}-cache-writing`);
  const backupPath = path.join(cacheDir, `${artifactPrefix}-cache-backup`);
  let stage = 'prepare-directory';

  debug(
    `[link-cache] 同步开始: reason=${options.reason}, config=${resolvedConfigPath}, cache=${cachePath}, projectRoot=${options.projectRoot}, store=${options.storePath}, transaction=${options.transaction.id}, dryRun=${options.dryRun ?? false}`
  );

  try {
    const directoryPreparation = await prepareWritableDirectory(cacheDir, {
      projectRoot: options.projectRoot,
      storePath: options.storePath,
      reason: options.reason,
      transaction: options.transaction,
      dryRun: options.dryRun,
      preserveMaterializedSymlinks: false,
      allowMissingStoreSource: true,
    });
    debug(
      `[link-cache] 目录准备完成: reason=${options.reason}, cacheDir=${cacheDir}, status=${directoryPreparation.status}, materialized=${directoryPreparation.materializedPaths.join(',') || 'none'}`
    );

    if (options.dryRun) {
      debug(`[link-cache] 预演完成: config=${resolvedConfigPath}, cache=${cachePath}, state=planned`);
      return { status: 'planned', cachePath, directoryPreparation };
    }

    stage = 'validate-directory';
    await assertPathOutsideStore(cacheDir, options.storePath, 'sync-codepac-cache-directory');
    await fs.mkdir(cacheDir, { recursive: true });

    stage = 'inspect-target';
    const target = await inspectCacheTarget(cachePath);
    debug(
      `[link-cache] 目标检查完成: cache=${cachePath}, type=${target.kind}, linkTarget=${target.linkTarget ?? 'none'}`
    );
    if (target.kind === 'file' && (await filesEqual(resolvedConfigPath, cachePath))) {
      debug(`[link-cache] 内容未变化: config=${resolvedConfigPath}, cache=${cachePath}, state=unchanged`);
      return { status: 'unchanged', cachePath, directoryPreparation };
    }

    stage = 'validate-artifacts';
    await assertPathOutsideStore(tempPath, options.storePath, 'sync-codepac-cache-temp');
    await assertPathOutsideStore(backupPath, options.storePath, 'sync-codepac-cache-backup');
    if ((await pathExists(tempPath)) || (await pathExists(backupPath))) {
      throw new Error(`缓存事务专属文件已经存在，拒绝覆盖: ${artifactPrefix}`);
    }

    stage = 'record-operation';
    const operationIndex = await options.transaction.recordOperation({
      type: 'replace-file',
      target: cachePath,
      source: resolvedConfigPath,
      backup: backupPath,
      temp: tempPath,
      targetExisted: target.kind !== 'missing',
    });
    debug(
      `[link-cache] 文件替换事务记录完成: transaction=${options.transaction.id}, operation=${operationIndex}, cache=${cachePath}, targetExisted=${target.kind !== 'missing'}, state=prepared`
    );

    stage = 'write-temp';
    const tempHandle = await fs.open(tempPath, 'wx');
    await tempHandle.close();
    await fs.copyFile(resolvedConfigPath, tempPath);
    debug(
      `[link-cache] 临时文件写入完成: transaction=${options.transaction.id}, operation=${operationIndex}, source=${resolvedConfigPath}, temp=${tempPath}`
    );

    if (target.kind !== 'missing') {
      stage = 'backup-target';
      await fs.rename(cachePath, backupPath);
      debug(
        `[link-cache] 原缓存已备份: transaction=${options.transaction.id}, operation=${operationIndex}, cache=${cachePath}, backup=${backupPath}, previousType=${target.kind}`
      );
    }

    stage = 'install-target';
    await fs.rename(tempPath, cachePath);
    debug(
      `[link-cache] 新缓存已安装: transaction=${options.transaction.id}, operation=${operationIndex}, cache=${cachePath}, state=installed`
    );

    stage = 'complete-operation';
    await options.transaction.markCompleted(operationIndex);
    debug(
      `[link-cache] 同步完成: transaction=${options.transaction.id}, operation=${operationIndex}, config=${resolvedConfigPath}, cache=${cachePath}, state=written`
    );
    return { status: 'written', cachePath, directoryPreparation };
  } catch (err) {
    error(
      `[link-cache] 同步失败: reason=${options.reason}, stage=${stage}, config=${resolvedConfigPath}, cache=${cachePath}, transaction=${options.transaction.id}, message=${(err as Error).message}`
    );
    throw err;
  }
}
