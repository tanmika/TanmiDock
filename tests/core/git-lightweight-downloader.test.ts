import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { run, debug, warn } = vi.hoisted(() => ({
  run: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../../src/core/download/process-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/download/process-runner.js')>()),
  processRunner: { run },
}));
vi.mock('../../src/utils/logger.js', () => ({ debug, warn }));
vi.mock('../../src/core/download/downloaded-artifact-analyzer.js', () => ({
  inspectDownloadedArtifact: vi.fn(async () => ({
    entries: [],
    downloadedPlatforms: [{ actualName: 'macOS', normalizedName: 'macOS' }],
    sharedFiles: [],
    hasBusinessContent: true,
  })),
}));

import { tryDownloadWithGit, lightweightDownloaderInternals } from '../../src/core/download/git-lightweight-downloader.js';

function success(stdoutTail = '', stderrTail = '') {
  return { started: true, exitCode: 0, signal: null, durationMs: 1, stdoutTail, stderrTail };
}

describe('GitLightweightDownloader', () => {
  beforeEach(() => {
    run.mockReset();
    run.mockResolvedValue(success());
    debug.mockReset();
    warn.mockReset();
  });

  it('在成功下载后按顺序执行 sparse、提交核验、LFS、子模块和 minisize 收尾', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-git-test-'));
    const libDir = path.join(root, 'libDemo');
    run.mockImplementation(async (request: { args: string[] }) => {
      const args = request.args;
      if (args[0] === 'clone') {
        await fs.mkdir(path.join(libDir, 'macOS'), { recursive: true });
        await fs.mkdir(path.join(libDir, '.git', 'objects'), { recursive: true });
      }
      if (args.includes('ls-tree')) return success('macOS\ninclude\n');
      if (args.includes('ls-files')) {
        return success('root.bin\nmacOS/bin/demo\nWin/ignored.bin\n');
      }
      if (args.includes('rev-parse')) return success('abcdef1234567890\n');
      if (args.includes('log')) return success('commit message\n');
      return success();
    });

    const progress: string[] = [];
    await expect(tryDownloadWithGit({
      url: 'https://example.invalid/demo.git', commit: 'abcdef1', branch: 'main', platforms: ['macOS'],
      onProgress: (message) => progress.push(message),
    }, root, libDir)).resolves.toBe(true);

    const commands = run.mock.calls.map(([request]) => (request as { args: string[] }).args);
    expect(commands.some((args) => args[0] === 'clone' && !args.includes('--filter=blob:none') && args.includes('--depth'))).toBe(true);
    expect(commands.some((args) =>
      args.includes('sparse-checkout') && args.includes('init') && args.includes('--cone')
    )).toBe(true);
    expect(commands.some((args) => args.includes('--no-cone'))).toBe(false);
    expect(commands.some((args) => args.includes('submodule') && args.includes('--recursive'))).toBe(true);
    expect(commands.some((args) => args.includes('lfs') && args.includes('pull'))).toBe(true);
    const lfsPull = commands.find((args) => args.includes('lfs') && args.includes('pull'));
    expect(lfsPull).toContain('root.bin,macOS/bin/demo');
    expect(lfsPull).not.toContain('Win/ignored.bin');
    expect(progress.some((message) => message.includes('minisize 收尾完成'))).toBe(true);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('checkout 失败时只补拉目标提交后重试', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-git-fetch-'));
    const libDir = path.join(root, 'libDemo');
    let checkoutCount = 0;
    run.mockImplementation(async (request: { args: string[] }) => {
      const args = request.args;
      if (args[0] === 'clone') await fs.mkdir(path.join(libDir, 'macOS'), { recursive: true });
      if (args.includes('ls-tree')) return success('macOS\n');
      if (args.includes('checkout') && checkoutCount++ === 0) return { ...success(''), exitCode: 1, stderrTail: 'missing commit' };
      if (args.includes('ls-files')) return success('');
      if (args.includes('rev-parse')) return success('abcdef1234567890\n');
      if (args.includes('log')) return success('commit\n');
      return success();
    });
    await expect(tryDownloadWithGit({ url: 'https://example.invalid/demo.git', commit: 'abcdef1', branch: 'main', platforms: ['macOS'] }, root, libDir)).resolves.toBe(true);
    const commands = run.mock.calls.map(([request]) => (request as { args: string[] }).args);
    expect(commands.filter((args) => args.includes('checkout'))).toHaveLength(2);
    expect(commands.some((args) => args.includes('fetch') && args.includes('abcdef1'))).toBe(true);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('checkout 被信号中断时立即失败，不继续 fetch 重试', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-git-interrupted-'));
    const libDir = path.join(root, 'libDemo');
    run.mockImplementation(async (request: { args: string[] }) => {
      const args = request.args;
      if (args[0] === 'clone') await fs.mkdir(path.join(libDir, 'macOS'), { recursive: true });
      if (args.includes('ls-tree')) return success('macOS\n');
      if (args.includes('checkout')) return { ...success(), exitCode: null, signal: 'SIGINT' as const };
      return success();
    });

    await expect(tryDownloadWithGit({
      url: 'https://example.invalid/demo.git', commit: 'abcdef1', branch: 'main', platforms: ['macOS'],
    }, root, libDir)).rejects.toThrow('信号终止');
    const commands = run.mock.calls.map(([request]) => (request as { args: string[] }).args);
    expect(commands.some((args) => args.includes('fetch'))).toBe(false);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('checkout 超时即使退出码为零也立即失败，不继续 fetch 重试', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-git-timeout-'));
    const libDir = path.join(root, 'libDemo');
    run.mockImplementation(async (request: { args: string[] }) => {
      const args = request.args;
      if (args[0] === 'clone') await fs.mkdir(path.join(libDir, 'macOS'), { recursive: true });
      if (args.includes('ls-tree')) return success('macOS\n');
      if (args.includes('checkout')) return { ...success(), timedOut: true };
      return success();
    });

    await expect(tryDownloadWithGit({
      url: 'https://example.invalid/demo.git', commit: 'abcdef1', branch: 'main', platforms: ['macOS'],
    }, root, libDir)).rejects.toThrow('超时');
    const commands = run.mock.calls.map(([request]) => (request as { args: string[] }).args);
    expect(commands.some((args) => args.includes('fetch'))).toBe(false);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('调试日志净化带凭据的仓库地址', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-git-log-'));
    const libDir = path.join(root, 'libDemo');
    run.mockImplementation(async (request: { args: string[] }) => {
      const args = request.args;
      if (args[0] === 'clone') await fs.mkdir(path.join(libDir, 'macOS'), { recursive: true });
      if (args.includes('ls-tree')) return success('macOS\n');
      if (args.includes('ls-files')) return success('');
      if (args.includes('rev-parse')) return success('abcdef1234567890\n');
      if (args.includes('log')) return success('commit\n');
      return success();
    });

    await expect(tryDownloadWithGit({
      url: 'https://token-user:super-secret@example.invalid/demo.git',
      commit: 'abcdef1',
      branch: 'main',
      platforms: ['macOS'],
    }, root, libDir)).resolves.toBe(true);

    const debugOutput = debug.mock.calls.flat().join('\n');
    expect(debugOutput).toContain('[git-lightweight] 开始: repository=[url]');
    expect(debugOutput).not.toContain('token-user');
    expect(debugOutput).not.toContain('super-secret');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('拒绝危险 sparse 路径和不完整提交输入', async () => {
    expect(lightweightDownloaderInternals.normalizeGitPath('../outside')).toBeNull();
    expect(lightweightDownloaderInternals.normalizeGitPath('/absolute')).toBeNull();
    expect(lightweightDownloaderInternals.normalizeGitPath('--unsafe-option')).toBeNull();
    expect(lightweightDownloaderInternals.isCommitHash('main')).toBe(false);
    await expect(tryDownloadWithGit({ url: 'x', commit: 'main', branch: 'main', platforms: ['macOS'] }, '/tmp', '/tmp/lib')).resolves.toBe(false);
  });

  it('按 CodePac 字符规则过滤 sparse 条目并保留合法条目', () => {
    expect(lightweightDownloaderInternals.normalizeCodepacSparsePath('wasm/resources')).toBe('wasm/resources');
    expect(lightweightDownloaderInternals.normalizeCodepacSparsePath('wasm resources')).toBeNull();
    expect(lightweightDownloaderInternals.normalizeCodepacSparsePath('wasm/**')).toBeNull();

    expect(lightweightDownloaderInternals.buildSparseCheckoutPaths(
      ['wasm'],
      { common: ['include', 'bad path', 123], wasm: ['wasm', '../outside'] }
    )).toEqual(['include', '123', 'wasm']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('source=codepac-path-rule'));
  });

  it('LFS 范围保持 CodePac 的显式 sparse 条目边界', () => {
    expect(lightweightDownloaderInternals.selectPathsInsideSelections(
      [
        'root.bin',
        'wasm/ancestor.bin',
        'wasm/nested/payload.bin',
        'wasm/sibling/payload.bin',
      ],
      ['wasm/nested']
    )).toEqual(['wasm/nested/payload.bin']);
  });

  it('无显式 sparse 时核验 cone 展示的根文件和选中目录 LFS', () => {
    expect(lightweightDownloaderInternals.selectPathsVisibleInCone(
      [
        'root.bin',
        'wasm/ancestor.bin',
        'wasm/deep/payload.bin',
        'wasm/sibling/ignored.bin',
        'macOS/ignored.bin',
      ],
      ['wasm/deep']
    )).toEqual(['root.bin', 'wasm/ancestor.bin', 'wasm/deep/payload.bin']);
  });

  it('按 CodePac 规则选择 submodule 的全部、部分或跳过 LFS', () => {
    expect(lightweightDownloaderInternals.resolveSubmoduleLfsSelection(
      'deps/libA',
      undefined
    )).toEqual({ mode: 'all' });
    expect(lightweightDownloaderInternals.resolveSubmoduleLfsSelection(
      'deps/libA',
      ['deps']
    )).toEqual({ mode: 'all' });
    expect(lightweightDownloaderInternals.resolveSubmoduleLfsSelection(
      'deps/libA',
      ['deps/libA/resources', 'deps/libA/models']
    )).toEqual({ mode: 'sparse', paths: ['resources', 'models'] });
    expect(lightweightDownloaderInternals.resolveSubmoduleLfsSelection(
      'deps/libA',
      ['wasm']
    )).toEqual({ mode: 'skip' });
  });
});
