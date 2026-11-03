import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../../src/core/download/process-runner.js', () => ({
  processRunner: { run },
  getDownloadProcessTimeoutMs: () => 600_000,
  describeDownloadTimeout: (timeoutMs: number | undefined) => `下载超时：执行超过时限（${timeoutMs}ms）`,
  sanitizeProcessLogText: (value: string) => value,
}));
vi.mock('../../src/core/download/codepac-environment.js', () => ({
  isCodepacInstalled: vi.fn(async () => true),
}));

import { getVersion, install, installSingle, update } from '../../src/core/download/codepac-client.js';

function successfulResult(stdoutTail = '', stderrTail = '') {
  return {
    started: true,
    exitCode: 0,
    signal: null,
    durationMs: 1,
    stdoutTail,
    stderrTail,
  };
}

describe('CodepacClient', () => {
  beforeEach(() => {
    run.mockReset();
    run.mockResolvedValue(successfulResult());
  });

  it('通过统一执行器运行安装并保留参数和工作目录', async () => {
    const progress = vi.fn();
    await install({
      configPath: '/tmp/config/codepac-dep.json',
      targetDir: '/tmp/project/3rdparty',
      platform: 'macOS',
      onProgress: progress,
    });

    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: 'codepac',
      args: ['install', '--configdir', '/tmp/config', '--configfile', 'codepac-dep.json', '--targetdir', '/tmp/project/3rdparty', '-p', 'macOS'],
      cwd: '/tmp/config',
      mode: 'argv',
      stdio: 'pipe',
      timeoutMs: expect.any(Number),
      onProgress: progress,
    }));
  });

  it('静默安装不注册进度回调并使用 ignore 输出', async () => {
    await install({
      configPath: '/tmp/config.json',
      targetDir: '/tmp/output',
      silent: true,
      onProgress: vi.fn(),
    });

    expect(run).toHaveBeenCalledWith(expect.objectContaining({ stdio: 'ignore', onProgress: undefined }));
  });

  it('把完整 Git、取消浅克隆和禁用稀疏参数传给 CodePac', async () => {
    await install({
      configPath: '/tmp/config.json',
      targetDir: '/tmp/output',
      fullGit: true,
      unshallow: true,
      disableSparse: true,
    });
    expect((run.mock.calls[0]?.[0] as { args: string[] }).args).toEqual([
      'install', '--configdir', '/tmp', '--configfile', 'config.json', '--targetdir', '/tmp/output',
      '--fullgit', '--unshallow', '--disable_sparse',
    ]);
  });

  it('版本读取只接受成功命令的标准输出', async () => {
    run.mockResolvedValueOnce(successfulResult('Version 2.0.58\n'));
    await expect(getVersion()).resolves.toBe('Version 2.0.58');
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: 'codepac',
      args: ['--version'],
      mode: 'argv',
    }));

    run.mockResolvedValueOnce({ ...successfulResult(), exitCode: 1 });
    await expect(getVersion()).resolves.toBeNull();
  });

  it('非零退出和启动失败保留可判断的错误', async () => {
    run.mockResolvedValueOnce({ ...successfulResult('', 'download failed'), exitCode: 7 });
    await expect(install({ configPath: '/tmp/config.json', targetDir: '/tmp/output' }))
      .rejects.toThrow('download failed');

    run.mockResolvedValueOnce({
      started: false,
      exitCode: null,
      signal: null,
      durationMs: 1,
      stdoutTail: '',
      stderrTail: '',
      startError: new Error('spawn ENOENT'),
    });
    await expect(install({ configPath: '/tmp/config.json', targetDir: '/tmp/output' }))
      .rejects.toThrow('无法执行 codepac 命令');

    run.mockResolvedValueOnce({ ...successfulResult(), exitCode: null, signal: 'SIGTERM' });
    await expect(install({ configPath: '/tmp/config.json', targetDir: '/tmp/output' }))
      .rejects.toThrow('SIGTERM');

    run.mockResolvedValueOnce({ ...successfulResult(), timedOut: true });
    await expect(install({ configPath: '/tmp/config.json', targetDir: '/tmp/output' }))
      .rejects.toThrow('执行超过');
  });

  it('单库安装写入临时配置并在完成后删除', async () => {
    const targetDir = path.join(os.tmpdir(), `tanmi-dock-codepac-client-${Date.now()}`, 'libDemo');
    await installSingle({
      url: 'https://example.invalid/demo.git',
      commit: 'abcdef1',
      branch: 'main',
      targetDir,
      platform: 'wasm',
      sparse: { common: ['include'] },
    });

    const call = run.mock.calls[0]?.[0] as { args: string[] };
    const configPath = call.args[call.args.indexOf('--configfile') + 1];
    await expect(fs.stat(configPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('并行单库安装使用不同的临时配置文件', async () => {
    await Promise.all([
      installSingle({ url: 'https://example.invalid/a.git', commit: 'aaaaaaa', branch: 'main', targetDir: '/tmp/a' }),
      installSingle({ url: 'https://example.invalid/b.git', commit: 'bbbbbbb', branch: 'main', targetDir: '/tmp/b' }),
    ]);

    const configPaths = run.mock.calls
      .map(([request]) => (request as { args: string[] }).args)
      .map((args) => args[args.indexOf('--configfile') + 1]);
    expect(new Set(configPaths).size).toBe(2);
  });

  it('更新命令按库名决定参数位置', async () => {
    await update({
      configPath: '/tmp/config/codepac-dep.json',
      targetDir: '/tmp/project/3rdparty',
      libName: 'libDemo',
    });

    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      args: ['update', 'libDemo', '--configdir', '/tmp/config', '--configfile', 'codepac-dep.json', '--targetdir', '/tmp/project/3rdparty'],
      cwd: '/tmp/config',
      mode: 'argv',
    }));
  });
});
