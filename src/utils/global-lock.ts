/**
 * 全局操作锁
 * 防止多个 tanmi-dock 命令同时执行导致 Store 或 Registry 冲突。
 *
 * proper-lockfile 创建的锁目录是唯一的所有权依据；主体文件中的 PID
 * 仅用于诊断。进程存活状态不能用于删除锁目录，否则旧 PID 会误删
 * 另一个进程刚取得的有效锁。
 */
import lockfile from 'proper-lockfile';
import fs from 'fs/promises';
import path from 'path';
import { getConfigDir } from '../core/platform.js';
import * as logger from './logger.js';
import { CommandFailure, EXIT_CODES } from './exit-codes.js';

const LOCK_FILE = 'tanmi-dock.lock';
const LOCK_STALE_MS = 30000;
const LOCK_UPDATE_MS = LOCK_STALE_MS / 2;

interface ActiveGlobalLock {
  lockPath: string;
  pid: number;
  release: () => Promise<void>;
}

type ProcessState = 'alive' | 'dead' | 'unknown';

interface LockSnapshot {
  holderPid: number | null;
  holderState: ProcessState;
  lockAgeMs: number | null;
  staleByAge: boolean | null;
}

let activeGlobalLock: ActiveGlobalLock | null = null;

/**
 * 获取锁文件路径
 */
function getLockPath(): string {
  return path.join(getConfigDir(), LOCK_FILE);
}

/**
 * PID 状态只用于诊断，不参与锁所有权或过期判断。
 */
function getProcessState(pid: number): ProcessState {
  try {
    process.kill(pid, 0); // 信号 0 不发送信号，仅检查进程是否存在
    return 'alive';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown';
  }
}

/**
 * 从锁主体文件读取持有者 PID。该信息可能因进程异常退出而滞后，
 * 因此只用于错误提示和调试日志。
 */
async function readHolderPid(lockPath: string): Promise<number | null> {
  try {
    const content = await fs.readFile(lockPath, 'utf-8');
    const pid = Number.parseInt(content.trim(), 10);
    return Number.isNaN(pid) || pid <= 0 ? null : pid;
  } catch {
    return null;
  }
}

async function readLockSnapshot(lockPath: string): Promise<LockSnapshot> {
  const holderPid = await readHolderPid(lockPath);
  let lockAgeMs: number | null = null;

  try {
    const stat = await fs.stat(`${lockPath}.lock`);
    lockAgeMs = Math.max(0, Date.now() - stat.mtimeMs);
  } catch {
    // 锁目录可能在读取诊断信息期间被正常释放。
  }

  return {
    holderPid,
    holderState: holderPid === null ? 'unknown' : getProcessState(holderPid),
    lockAgeMs,
    staleByAge: lockAgeMs === null ? null : lockAgeMs > LOCK_STALE_MS,
  };
}

function formatSnapshot(snapshot: LockSnapshot): string {
  return [
    `holderPid=${snapshot.holderPid ?? 'unknown'}`,
    `holderState=${snapshot.holderState}`,
    `lockAgeMs=${snapshot.lockAgeMs ?? 'unknown'}`,
    `staleByAge=${snapshot.staleByAge ?? 'unknown'}`,
  ].join(', ');
}

function getErrorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'unknown';
}

async function ensureLockTargetExists(lockPath: string): Promise<void> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  // 追加模式只负责原子创建，不会在并发初始化时截断现有持有者记录。
  const handle = await fs.open(lockPath, 'a');
  await handle.close();
}

/**
 * 获取全局锁
 * @returns 是否成功获取锁
 */
export async function acquireGlobalLock(): Promise<boolean> {
  const lockPath = getLockPath();
  await ensureLockTargetExists(lockPath);
  logger.debug(
    `[global-lock] 获取请求: path=${lockPath}, pid=${process.pid}, ` +
      `staleMs=${LOCK_STALE_MS}, updateMs=${LOCK_UPDATE_MS}`
  );

  try {
    const release = await lockfile.lock(lockPath, {
      retries: 0,
      stale: LOCK_STALE_MS,
      update: LOCK_UPDATE_MS,
      onCompromised: (error) => {
        logger.error(
          `[global-lock] 活动锁失效: path=${lockPath}, pid=${process.pid}, ` +
            `code=${getErrorCode(error)}, error=${error.message}`
        );
        throw error;
      },
    });

    activeGlobalLock = { lockPath, pid: process.pid, release };
    try {
      await fs.writeFile(lockPath, String(process.pid), 'utf-8');
      logger.debug(
        `[global-lock] 持有者记录完成: path=${lockPath}, pid=${process.pid}, state=written`
      );
    } catch (error) {
      // PID 是辅助诊断信息，写入失败不能使已经取得的有效锁失去管理。
      logger.debug(
        `[global-lock] 持有者记录失败: path=${lockPath}, pid=${process.pid}, ` +
          `code=${getErrorCode(error)}, error=${(error as Error).message}`
      );
    }

    logger.debug(`[global-lock] 获取完成: path=${lockPath}, pid=${process.pid}, state=acquired`);
    return true;
  } catch (error) {
    const snapshot = await readLockSnapshot(lockPath);
    const code = getErrorCode(error);
    logger.debug(
      `[global-lock] 获取失败: path=${lockPath}, pid=${process.pid}, ` +
        `code=${code}, ${formatSnapshot(snapshot)}, ` +
        `libraryDecision=not-acquired, error=${(error as Error).message}`
    );
    if (code === 'ELOCKED') return false;
    logger.error(
      `[global-lock] 获取异常: path=${lockPath}, pid=${process.pid}, code=${code}, ` +
      `message=${(error as Error).message}, state=failed, action=propagate-original-error`
    );
    throw error;
  }
}

/**
 * 释放全局锁。先清除本进程的辅助记录，再由 proper-lockfile 释放锁目录，
 * 避免释放后覆盖下一位持有者写入的 PID。
 */
export async function releaseGlobalLock(): Promise<void> {
  const active = activeGlobalLock;
  if (!active) {
    logger.debug('[global-lock] 释放跳过: state=not-held');
    return;
  }
  activeGlobalLock = null;

  logger.debug(`[global-lock] 释放请求: path=${active.lockPath}, pid=${active.pid}`);
  try {
    const recordedPid = await readHolderPid(active.lockPath);
    if (recordedPid === active.pid) {
      await fs.writeFile(active.lockPath, '', 'utf-8');
      logger.debug(
        `[global-lock] 持有者记录清除完成: path=${active.lockPath}, pid=${active.pid}, state=cleared`
      );
    } else {
      logger.debug(
        `[global-lock] 持有者记录清除跳过: path=${active.lockPath}, pid=${active.pid}, ` +
          `recordedPid=${recordedPid ?? 'unknown'}, state=owner-mismatch`
      );
    }
  } catch (error) {
    logger.debug(
      `[global-lock] 持有者记录清除失败: path=${active.lockPath}, pid=${active.pid}, ` +
        `code=${getErrorCode(error)}, error=${(error as Error).message}`
    );
  }

  try {
    await active.release();
    logger.debug(
      `[global-lock] 释放完成: path=${active.lockPath}, pid=${active.pid}, state=released`
    );
  } catch (error) {
    logger.warn(
      `[global-lock] 释放失败: path=${active.lockPath}, pid=${active.pid}, ` +
        `error=${(error as Error).message}; 锁停止刷新后将在 ${LOCK_STALE_MS / 1000} 秒自动过期`
    );
    logger.debug(
      `[global-lock] 释放失败: path=${active.lockPath}, pid=${active.pid}, ` +
        `code=${getErrorCode(error)}, error=${(error as Error).message}, ` +
        `state=release-failed, staleMs=${LOCK_STALE_MS}`
    );
  }
}

/**
 * 检查全局锁状态。PID 状态仅写入诊断日志，返回值完全采用锁库基于
 * 锁目录更新时间和 stale 配置给出的结果。
 */
export async function isGlobalLocked(): Promise<boolean> {
  const lockPath = getLockPath();
  logger.debug(`[global-lock] 状态检查请求: path=${lockPath}, staleMs=${LOCK_STALE_MS}`);
  try {
    await fs.access(lockPath);
    const locked = await lockfile.check(lockPath, { stale: LOCK_STALE_MS });
    const snapshot = await readLockSnapshot(lockPath);
    logger.debug(
      `[global-lock] 状态检查完成: path=${lockPath}, locked=${locked}, ${formatSnapshot(snapshot)}`
    );
    return locked;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.error(
        `[global-lock] 状态检查异常: path=${lockPath}, code=${getErrorCode(error)}, ` +
        `message=${(error as Error).message}, state=failed, action=propagate-original-error`
      );
      throw error;
    }
    logger.debug(
      `[global-lock] 状态检查失败: path=${lockPath}, code=${getErrorCode(error)}, ` +
        `error=${(error as Error).message}, locked=false`
    );
    return false;
  }
}

/**
 * 获取锁的持有者信息（用于错误提示）。
 */
async function getLockHolderInfo(): Promise<string> {
  const snapshot = await readLockSnapshot(getLockPath());
  if (snapshot.holderPid === null) return '';

  const stateText: Record<ProcessState, string> = {
    alive: '运行中',
    dead: '已退出',
    unknown: '状态未知',
  };
  return `（记录 PID: ${snapshot.holderPid}，${stateText[snapshot.holderState]}）`;
}

/**
 * 使用全局锁执行操作
 * @param fn 要执行的操作
 * @returns 操作返回值
 * @throws 如果无法获取锁
 */
export async function withGlobalLock<T>(fn: () => Promise<T>): Promise<T> {
  const acquired = await acquireGlobalLock();
  if (!acquired) {
    const holderInfo = await getLockHolderInfo();
    throw new CommandFailure({
      exitCode: EXIT_CODES.LOCK_HELD,
      message:
        `另一个 tanmi-dock 命令正在执行${holderInfo}，请稍后重试\n` +
        `[hint] 异常终止的锁会在 ${LOCK_STALE_MS / 1000} 秒后自动过期`,
    });
  }
  try {
    return await fn();
  } finally {
    await releaseGlobalLock();
  }
}

export default {
  acquireGlobalLock,
  releaseGlobalLock,
  isGlobalLocked,
  withGlobalLock,
};
