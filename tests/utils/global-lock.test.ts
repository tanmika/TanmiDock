import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fork, type ChildProcess } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import lockfile from 'proper-lockfile';
import {
  acquireGlobalLock,
  isGlobalLocked,
  releaseGlobalLock,
  withGlobalLock,
} from '../../src/utils/global-lock.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';

interface ChildMessage {
  event: 'ready' | 'acquired' | 'released' | 'error';
  pid: number;
  acquired?: boolean;
  message?: string;
}

interface LockChild {
  process: ChildProcess;
  output: () => string;
}

const CHILD_HELPER = fileURLToPath(new URL('../fixtures/global-lock-child.ts', import.meta.url));

describe.sequential('global lock', () => {
  let rootDir: string;
  let originalHome: string | undefined;
  const children = new Set<ChildProcess>();

  function waitForChildEvent(
    child: LockChild,
    event: ChildMessage['event'],
    timeoutMs = 5000
  ): Promise<ChildMessage> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`等待子进程事件超时: event=${event}${child.output()}`));
      }, timeoutMs);

      const onMessage = (message: ChildMessage) => {
        if (message.event !== event && message.event !== 'error') return;
        cleanup();
        if (message.event === 'error') {
          reject(new Error(`子进程执行失败: ${message.message ?? '未知错误'}${child.output()}`));
        } else {
          resolve(message);
        }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        reject(
          new Error(
            `子进程在 ${event} 前退出: code=${code}, signal=${signal ?? 'none'}${child.output()}`
          )
        );
      };
      const cleanup = () => {
        clearTimeout(timeout);
        child.process.off('message', onMessage);
        child.process.off('exit', onExit);
      };

      child.process.on('message', onMessage);
      child.process.once('exit', onExit);
    });
  }

  async function startLockChild(): Promise<LockChild> {
    let stdout = '';
    let stderr = '';
    const child = fork(CHILD_HELPER, [], {
      env: { ...process.env, TANMI_DOCK_HOME: rootDir },
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.add(child);
    child.once('exit', () => children.delete(child));
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const lockChild: LockChild = {
      process: child,
      output: () => `\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    };
    await waitForChildEvent(lockChild, 'ready');
    return lockChild;
  }

  async function acquireInChild(child: LockChild): Promise<ChildMessage> {
    const result = waitForChildEvent(child, 'acquired');
    child.process.send?.({ command: 'acquire' });
    return result;
  }

  async function releaseChild(child: LockChild): Promise<void> {
    const released = waitForChildEvent(child, 'released');
    child.process.send?.({ command: 'release' });
    await released;
  }

  async function stopRemainingChildren(): Promise<void> {
    const running = [...children].filter(
      (child) => child.exitCode === null && child.signalCode === null
    );
    for (const child of running) child.kill('SIGTERM');
    await Promise.all(
      running.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve();
              return;
            }
            const timeout = setTimeout(() => {
              child.kill('SIGKILL');
              resolve();
            }, 2000);
            child.once('exit', () => {
              clearTimeout(timeout);
              resolve();
            });
          })
      )
    );
  }

  async function waitForLockRefresh(
    lockDir: string,
    previousMtimeMs: number,
    timeoutMs = 30000
  ): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const currentMtimeMs = (await fs.stat(lockDir)).mtimeMs;
      if (currentMtimeMs > previousMtimeMs) return currentMtimeMs;
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`等待活动锁续期超时: lockDir=${lockDir}, previousMtimeMs=${previousMtimeMs}`);
  }

  beforeEach(async () => {
    originalHome = process.env.TANMI_DOCK_HOME;
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'td-global-lock-'));
    process.env.TANMI_DOCK_HOME = rootDir;
  });

  afterEach(async () => {
    await releaseGlobalLock();
    await stopRemainingChildren();
    if (originalHome === undefined) delete process.env.TANMI_DOCK_HOME;
    else process.env.TANMI_DOCK_HOME = originalHome;
    await fs.rm(rootDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('should allow an immediate retry after a clean release', async () => {
    await expect(acquireGlobalLock()).resolves.toBe(true);
    await expect(isGlobalLocked()).resolves.toBe(true);
    await releaseGlobalLock();

    await expect(acquireGlobalLock()).resolves.toBe(true);
    await expect(isGlobalLocked()).resolves.toBe(true);
  });

  it('should grant exactly one process ownership during concurrent initialization', async () => {
    const [first, second] = await Promise.all([startLockChild(), startLockChild()]);
    const results = await Promise.all([acquireInChild(first), acquireInChild(second)]);
    const owners = results.filter((result) => result.acquired);

    expect(owners).toHaveLength(1);
    const owner = owners[0];
    const ownerChild = owner.pid === first.process.pid ? first : second;
    await expect(fs.readFile(path.join(rootDir, 'tanmi-dock.lock'), 'utf-8')).resolves.toBe(
      String(owner.pid)
    );
    await expect(isGlobalLocked()).resolves.toBe(true);
    await releaseChild(ownerChild);
  });

  it('should preserve and refresh an active process lock when the PID record is stale', async () => {
    const lockPath = path.join(rootDir, 'tanmi-dock.lock');
    const lockDir = `${lockPath}.lock`;
    const holder = await startLockChild();
    const holderResult = await acquireInChild(holder);
    expect(holderResult.acquired).toBe(true);

    // 模拟第二个进程在新持有者写入 PID 前读到上一个进程留下的旧记录。
    await fs.writeFile(lockPath, '2147483647', 'utf-8');
    const mtimeBefore = (await fs.stat(lockDir)).mtimeMs;
    const contender = await startLockChild();
    expect((await acquireInChild(contender)).acquired).toBe(false);

    // 等待真实续期事件，避免固定睡眠与全量并行调度叠加后耗尽测试时限。
    await expect(waitForLockRefresh(lockDir, mtimeBefore)).resolves.toBeGreaterThan(mtimeBefore);
    await releaseChild(holder);
    await expect(fs.access(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 45000);

  it('should reject takeover before 30 seconds and accept it after an abandoned lock expires', async () => {
    const lockPath = path.join(rootDir, 'tanmi-dock.lock');
    const lockDir = `${lockPath}.lock`;
    const holder = await startLockChild();
    expect((await acquireInChild(holder)).acquired).toBe(true);

    const holderExit = new Promise<void>((resolve) => holder.process.once('exit', () => resolve()));
    holder.process.kill('SIGKILL');
    await holderExit;

    const immediateContender = await startLockChild();
    expect((await acquireInChild(immediateContender)).acquired).toBe(false);
    await expect(fs.access(lockDir)).resolves.toBeUndefined();

    // 保持生产 stale=30s，仅调整已终止锁的 mtime 模拟时间经过。
    const expiredTime = new Date(Date.now() - 31000);
    await fs.utimes(lockDir, expiredTime, expiredTime);

    const takeover = await startLockChild();
    const takeoverResult = await acquireInChild(takeover);
    expect(takeoverResult.acquired).toBe(true);
    await expect(fs.readFile(lockPath, 'utf-8')).resolves.toBe(String(takeoverResult.pid));
    await releaseChild(takeover);
    await expect(fs.access(lockDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('should report a release failure and leave the caller able to continue', async () => {
    const lockDir = path.join(rootDir, 'tanmi-dock.lock.lock');
    const logger = await import('../../src/utils/logger.js');
    const debugSpy = vi.spyOn(logger, 'debug');
    const warnSpy = vi.spyOn(logger, 'warn');
    await expect(acquireGlobalLock()).resolves.toBe(true);

    await fs.rm(lockDir, { recursive: true });
    await fs.writeFile(lockDir, 'invalid-lock-entry', 'utf-8');
    await expect(releaseGlobalLock()).resolves.toBeUndefined();

    expect(
      debugSpy.mock.calls.some(([message]) =>
        String(message).includes('[global-lock] 释放失败:')
      )
    ).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `[global-lock] 释放失败: path=${path.join(rootDir, 'tanmi-dock.lock')}, pid=${process.pid}`
      )
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('30 秒自动过期'));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('state=release-failed, staleMs=30000'));
  });

  it('should report a rejected contender without suggesting manual lock deletion', async () => {
    await expect(acquireGlobalLock()).resolves.toBe(true);

    const error = await withGlobalLock(async () => undefined).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(CommandFailure);
    expect(error).toMatchObject({ exitCode: EXIT_CODES.LOCK_HELD });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('异常终止的锁会在 30 秒后自动过期');
    expect((error as Error).message).not.toContain('rm -rf');
  });

  it('should preserve a non-contention acquisition error', async () => {
    const failure = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    vi.spyOn(lockfile, 'lock').mockRejectedValueOnce(failure);

    await expect(withGlobalLock(async () => undefined)).rejects.toBe(failure);
  });

  it('should preserve a non-missing status check error', async () => {
    const lockPath = path.join(rootDir, 'tanmi-dock.lock');
    await fs.writeFile(lockPath, '', 'utf8');
    const failure = Object.assign(new Error('filesystem unavailable'), { code: 'EIO' });
    vi.spyOn(lockfile, 'check').mockRejectedValueOnce(failure);

    await expect(isGlobalLocked()).rejects.toBe(failure);
  });
});
