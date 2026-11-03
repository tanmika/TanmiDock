import { describe, expect, it, vi } from 'vitest';
import {
  getDownloadProcessTimeoutMs,
  processRunner,
  setDownloadTimeoutMinutes,
} from '../../src/core/download/process-runner.js';
import { setProxyConfig } from '../../src/core/download/proxy-environment.js';
import * as logger from '../../src/utils/logger.js';

describe('ProcessRunner', () => {
  it('returns segmented stdout and non-zero stderr as structured facts', async () => {
    const lines: string[] = [];
    const result = await processRunner.run({
      command: process.execPath,
      args: ['-e', "process.stdout.write('one\\n'); process.stdout.write('two\\n'); process.stderr.write('failure')"],
      cwd: process.cwd(),
      mode: 'argv',
      onStdoutLine: (line) => lines.push(line),
    });

    expect(result.started).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdoutTail).toContain('one');
    expect(lines).toEqual(['one', 'two']);
    expect(result.stderrTail).toBe('failure');
  });

  it('reports a failed executable without throwing', async () => {
    const result = await processRunner.run({ command: 'tanmi-dock-command-does-not-exist', args: [], cwd: process.cwd(), mode: 'argv' });
    expect(result.started).toBe(false);
    expect(result.startError).toBeInstanceOf(Error);
  });

  it('preserves non-zero exit facts and signals', async () => {
    const failed = await processRunner.run({
      command: process.execPath,
      args: ['-e', "process.stderr.write('failure'); process.exit(7)"],
      cwd: process.cwd(),
      mode: 'argv',
    });
    expect(failed.started).toBe(true);
    expect(failed.exitCode).toBe(7);
    expect(failed.stderrTail).toBe('failure');

    const signalled = await processRunner.run({
      command: process.execPath,
      args: ['-e', "process.kill(process.pid, 'SIGTERM')"],
      cwd: process.cwd(),
      mode: 'argv',
    });
    expect(signalled.started).toBe(true);
    expect(signalled.signal).toBe('SIGTERM');
  });

  it('terminates a timed-out external process and reports the timeout', async () => {
    const result = await processRunner.run({
      command: process.execPath,
      args: ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
      mode: 'argv',
      timeoutMs: 50,
    });

    expect(result.started).toBe(true);
    expect(result.timedOut).toBe(true);
    expect(result.signal === 'SIGTERM' || result.signal === 'SIGKILL').toBe(true);
  });

  it('主进程中断时终止活动进程并等待其退出', async () => {
    const pending = processRunner.run({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      mode: 'argv',
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await processRunner.shutdown('SIGINT');
    const result = await pending;

    expect(result.started).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.signal).toBe('SIGINT');
  });

  it('keeps only a bounded output tail', async () => {
    const result = await processRunner.run({
      command: process.execPath,
      args: ['-e', "process.stdout.write('x'.repeat(70 * 1024))"],
      cwd: process.cwd(),
      mode: 'argv',
    });
    expect(result.stdoutTail.length).toBeLessThanOrEqual(64 * 1024);
    expect(result.stdoutTail).toMatch(/^x+$/);
  });

  it('keeps heartbeat timers independent for parallel commands', async () => {
    vi.useFakeTimers();
    try {
      const firstHeartbeat: string[] = [];
      const secondHeartbeat: string[] = [];
      const first = processRunner.run({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 100)'],
        cwd: process.cwd(),
        mode: 'argv',
        onHeartbeat: (message) => firstHeartbeat.push(message),
      });
      const second = processRunner.run({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 100)'],
        cwd: process.cwd(),
        mode: 'argv',
        onHeartbeat: (message) => secondHeartbeat.push(message),
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(firstHeartbeat).toHaveLength(1);
      expect(secondHeartbeat).toHaveLength(1);
      await Promise.all([first, second]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates proxy configuration snapshots and clears it explicitly', async () => {
    setProxyConfig({ http: 'http://user:secret@proxy.invalid:1' });
    const configured = await processRunner.run({ command: process.execPath, args: ['-e', "process.stdout.write(process.env.HTTP_PROXY ?? '')"], cwd: process.cwd(), mode: 'argv' });
    setProxyConfig(undefined);
    const cleared = await processRunner.run({ command: process.execPath, args: ['-e', "process.stdout.write(process.env.HTTP_PROXY ?? '')"], cwd: process.cwd(), mode: 'argv', env: { HTTP_PROXY: '' } });
    expect(configured.stdoutTail).toContain('proxy.invalid');
    expect(cleared.stdoutTail).toBe('');
  });

  it('does not let callback exceptions alter the command result', async () => {
    const debug = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const result = await processRunner.run({
      command: process.execPath,
      args: ['-e', "process.stdout.write('ok')"],
      cwd: process.cwd(),
      mode: 'argv',
      onProgress: () => { throw new Error('observer failed'); },
      onStdoutChunk: () => { throw new Error('binary observer failed'); },
    });
    expect(result.exitCode).toBe(0);
    debug.mockRestore();
  });

  it('redacts repository credentials and sensitive command arguments from logs', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    await processRunner.run({
      command: process.execPath,
      args: ['--url', 'ssh://user:secret@example.invalid/repo.git', '--password', 'very-secret', '-e', "process.stderr.write('Authorization: Bearer hidden-token token super-secret password another-secret')"],
      cwd: process.cwd(),
      mode: 'argv',
    });
    const output = debug.mock.calls.flat().join('\n');
    expect(output).not.toContain('user:secret');
    expect(output).not.toContain('very-secret');
    expect(output).not.toContain('hidden-token');
    expect(output).not.toContain('super-secret');
    expect(output).not.toContain('another-secret');
    debug.mockRestore();
  });

  it('applies configured download timeout minutes and unlimited', () => {
    setDownloadTimeoutMinutes(30);
    expect(getDownloadProcessTimeoutMs()).toBe(30 * 60_000);
    setDownloadTimeoutMinutes(0);
    expect(getDownloadProcessTimeoutMs()).toBeUndefined();
    setDownloadTimeoutMinutes(10);
  });
});
