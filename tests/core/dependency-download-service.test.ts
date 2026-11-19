import { beforeEach, describe, expect, it, vi } from 'vitest';

const git = vi.hoisted(() => ({ tryDownloadWithGit: vi.fn(), generateTempDirName: vi.fn(() => 'tanmi-service-test') }));
const client = vi.hoisted(() => ({ install: vi.fn() }));
const analyzer = vi.hoisted(() => ({ analyzeDownloadedArtifact: vi.fn() }));

vi.mock('../../src/core/download/git-lightweight-downloader.js', () => git);
vi.mock('../../src/core/download/codepac-client.js', () => client);
vi.mock('../../src/core/download/downloaded-artifact-analyzer.js', () => analyzer);

import {
  cleanupActiveDownloadTempDirs,
  downloadDependency,
  DependencyDownloadError,
} from '../../src/core/download/dependency-download-service.js';
import { ProcessExecutionError } from '../../src/core/download/process-runner.js';

const request = () => ({
  url: 'https://example.invalid/repo.git', commit: 'abcdef1234567890', branch: 'main', libName: `service-${Date.now()}`,
  platforms: ['macOS'], useGitLightweightDownload: true,
});

describe('dependency download service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    git.tryDownloadWithGit.mockResolvedValue(true);
    analyzer.analyzeDownloadedArtifact.mockImplementation(async ({ tempDir, libDir }: { tempDir: string; libDir: string }) => ({
      tempDir, libDir, allPlatformDirs: ['macOS'], platformDirs: ['macOS'], sharedFiles: [], cleanedPlatforms: [],
    }));
  });

  it('Git 下载和后续 CodePac 下载使用同一份清理后的仓库地址', async () => {
    const url = 'git@example.com:team/repo.git';
    const options = { ...request(), url: ` \t${url}\n` };
    let configUrl = '';
    git.tryDownloadWithGit.mockRejectedValue(new Error('git failed'));
    client.install.mockImplementationOnce(async ({ configPath }: { configPath: string }) => {
      const content = await (await import('fs/promises')).default.readFile(configPath, 'utf8');
      configUrl = JSON.parse(content).repos.common[0].url;
    });

    await downloadDependency(options);

    expect(git.tryDownloadWithGit).toHaveBeenCalledWith(
      expect.objectContaining({ url }), expect.any(String), expect.any(String)
    );
    expect(configUrl).toBe(url);
    expect(options.url).toBe(` \t${url}\n`);
  });

  it('Git 成功后直接分析产物，不调用 CodePac', async () => {
    const result = await downloadDependency(request());
    expect(result.platformDirs).toEqual(['macOS']);
    expect(client.install).not.toHaveBeenCalled();
    expect(analyzer.analyzeDownloadedArtifact).toHaveBeenCalledOnce();
  });

  it('明确关闭轻量 Git 时直接使用 CodePac', async () => {
    git.tryDownloadWithGit.mockResolvedValue(false);
    await downloadDependency({ ...request(), useGitLightweightDownload: false });
    expect(git.tryDownloadWithGit).not.toHaveBeenCalled();
    expect(client.install).toHaveBeenCalledOnce();
  });

  it('将 exclude_delete_dir 写入临时 CodePac 配置', async () => {
    git.tryDownloadWithGit.mockResolvedValue(false);
    let configText = '';
    client.install.mockImplementation(async ({ configPath }: { configPath: string }) => {
      configText = await (await import('fs/promises')).default.readFile(configPath, 'utf8');
    });
    await downloadDependency({ ...request(), excludeDeleteDirs: ['dependencies'] });
    expect(JSON.parse(configText).repos.common[0].exclude_delete_dir).toEqual(['dependencies']);
  });

  it('任一完整 Git 行为参数存在时跳过轻量 Git并传给 CodePac', async () => {
    await downloadDependency({ ...request(), fullGit: true, unshallow: true, disableSparse: true });
    expect(git.tryDownloadWithGit).not.toHaveBeenCalled();
    expect(client.install).toHaveBeenCalledWith(expect.objectContaining({
      fullGit: true, unshallow: true, disableSparse: true,
    }));
  });

  it('Git 失败后清理半成品再切换 CodePac', async () => {
    git.tryDownloadWithGit.mockRejectedValue(new Error('git failed'));
    await downloadDependency(request());
    expect(client.install).toHaveBeenCalledOnce();
  });

  it('Git 超时后清理半成品并切换 CodePac', async () => {
    git.tryDownloadWithGit.mockRejectedValue(new ProcessExecutionError('git timeout', {
      started: true,
      exitCode: null,
      signal: null,
      timedOut: true,
      durationMs: 600000,
      stdoutTail: '',
      stderrTail: '',
    }));

    await downloadDependency(request());

    expect(client.install).toHaveBeenCalledOnce();
  });

  it('Git 被用户信号中断时不切换 CodePac', async () => {
    git.tryDownloadWithGit.mockRejectedValue(new ProcessExecutionError('git interrupted', {
      started: true,
      exitCode: null,
      signal: 'SIGINT',
      durationMs: 100,
      stdoutTail: '',
      stderrTail: '',
    }));

    await expect(downloadDependency(request())).rejects.toMatchObject({
      stage: 'git',
      backend: 'git',
    });
    expect(client.install).not.toHaveBeenCalled();
  });

  it('Git 半成品删除失败但可隔离时继续 CodePac 下载', async () => {
    git.tryDownloadWithGit.mockRejectedValue(new Error('git failed'));
    const fs = await import('fs/promises');
    const tempDirCreated = vi.fn(async (_tempDir: string, libDir: string) => {
      await fs.default.mkdir(libDir, { recursive: true });
      await fs.default.writeFile(`${libDir}/partial.txt`, 'partial');
    });
    const rm = vi.spyOn(fs.default, 'rm').mockRejectedValueOnce(new Error('cannot clean'));
    await expect(downloadDependency({ ...request(), onTempDirCreated: tempDirCreated })).resolves.toMatchObject({
      platformDirs: ['macOS'],
    });
    expect(client.install).toHaveBeenCalledOnce();
    rm.mockRestore();
  });

  it('Git 半成品清理和隔离都失败时停止切换并保留错误原因', async () => {
    git.tryDownloadWithGit.mockRejectedValue(new Error('git failed'));
    const fs = await import('fs/promises');
    const rm = vi.spyOn(fs.default, 'rm').mockRejectedValueOnce(new Error('cannot clean'));
    const rename = vi.spyOn(fs.default, 'rename').mockRejectedValueOnce(new Error('cannot quarantine'));
    await expect(downloadDependency(request())).rejects.toMatchObject({ stage: 'fallback-cleanup' });
    expect(client.install).not.toHaveBeenCalled();
    rename.mockRestore();
    rm.mockRestore();
  });

  it('产物分析失败会返回结构化错误并清理临时目录', async () => {
    analyzer.analyzeDownloadedArtifact.mockRejectedValue(new Error('empty artifact'));
    await expect(downloadDependency(request())).rejects.toBeInstanceOf(DependencyDownloadError);
    expect(client.install).not.toHaveBeenCalled();
  });

  it('下载观察回调异常不会改变下载结果', async () => {
    git.tryDownloadWithGit.mockImplementation(async (options: { onProgress?: (message: string) => void }) => {
      options.onProgress?.('progress');
      return true;
    });
    await expect(downloadDependency({
      ...request(),
      onTempDirCreated: () => { throw new Error('temp callback'); },
      onProgress: () => { throw new Error('progress callback'); },
    })).resolves.toMatchObject({ platformDirs: ['macOS'] });
  });

  it('收到退出信号时删除仍在下载的临时目录', async () => {
    const fsModule = (await import('fs/promises')).default;
    const pathModule = (await import('path')).default;
    const osModule = (await import('os')).default;
    const tempName = `tanmi-service-shutdown-${Date.now()}`;
    git.generateTempDirName.mockReturnValueOnce(tempName);
    const tempDir = pathModule.join(osModule.tmpdir(), tempName);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    // 模拟下载进程仍在写入：主流程停在 git 阶段，入口在 process.exit 前执行清理。
    git.tryDownloadWithGit.mockImplementationOnce(async (_options: unknown, _temp: string, libDir: string) => {
      await fsModule.mkdir(libDir, { recursive: true });
      await fsModule.writeFile(pathModule.join(libDir, 'partial.bin'), 'partial');
      markStarted();
      return new Promise<boolean>(() => undefined);
    });

    void downloadDependency(request());
    await started;
    await expect(fsModule.access(tempDir)).resolves.toBeUndefined();

    const result = await cleanupActiveDownloadTempDirs();

    expect(result.removed).toContain(tempDir);
    expect(result.failed).toEqual([]);
    await expect(fsModule.access(tempDir)).rejects.toThrow();
  });
});
