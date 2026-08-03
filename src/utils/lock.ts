/**
 * 文件锁工具
 * 防止多进程并发写入导致数据损坏
 */
import lockfile from 'proper-lockfile';
import fs from 'fs/promises';
import path from 'path';
import * as logger from './logger.js';

export interface LockOptions {
  /** 获取锁失败时的重试次数 (默认 3) */
  retries?: number;
  /** 锁过期时间 ms (默认 10000) */
  stale?: number;
  /** 重试间隔 ms (默认 100) */
  retryWait?: number;
}

const DEFAULT_OPTIONS: Required<LockOptions> = {
  retries: 3,
  stale: 10000,
  retryWait: 100,
};

/**
 * 使用文件锁执行操作
 * @param filePath 要锁定的文件路径
 * @param fn 要执行的操作
 * @param options 锁配置选项
 * @returns 操作返回值
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  options?: LockOptions
): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  // realpath: false 允许首次保存时直接锁定尚不存在的目标文件。
  // 只创建父目录，避免锁工具先生成零字节业务文件并被读取方误判为损坏数据。
  await ensureLockParentExists(filePath);

  const release = await lockfile.lock(filePath, {
    realpath: false,
    retries: {
      retries: opts.retries,
      minTimeout: opts.retryWait,
      maxTimeout: opts.retryWait * 2,
    },
    stale: opts.stale,
  });

  try {
    return await fn();
  } finally {
    try {
      await release();
    } catch (err) {
      // 只忽略 ENOENT（锁文件已删除），其他错误记录警告
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        logger.debug(`锁释放失败: ${(err as Error).message}`);
      }
    }
  }
}

/**
 * 检查文件是否被锁定
 */
export async function isLocked(filePath: string): Promise<boolean> {
  try {
    return await lockfile.check(filePath, { realpath: false });
  } catch {
    return false;
  }
}

/**
 * 确保锁目录存在，目标文件由受保护操作自身原子创建。
 */
async function ensureLockParentExists(filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
}

export default {
  withFileLock,
  isLocked,
};
