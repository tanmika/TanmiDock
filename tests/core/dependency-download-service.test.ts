import { beforeEach, describe, expect, it, vi } from 'vitest';

const git = vi.hoisted(() => ({ tryDownloadWithGit: vi.fn(), generateTempDirName: vi.fn(() => 'tanmi-service-test') }));
const client = vi.hoisted(() => ({ install: vi.fn() }));
const analyzer = vi.hoisted(() => ({ analyzeDownloadedArtifact: vi.fn() }));

vi.mock('../../src/core/download/git-lightweight-downloader.js', () => git);
vi.mock('../../src/core/download/codepac-client.js', () => client);
vi.mock('../../src/core/download/downloaded-artifact-analyzer.js', () => analyzer);

import { downloadDependency, DependencyDownloadError } from '../../src/core/download/dependency-download-service.js';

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

  it('Git 半成品清理失败时停止切换并保留错误原因', async () => {
    git.tryDownloadWithGit.mockRejectedValue(new Error('git failed'));
    const fs = await import('fs/promises');
    const rm = vi.spyOn(fs.default, 'rm').mockRejectedValueOnce(new Error('cannot clean'));
    await expect(downloadDependency(request())).rejects.toMatchObject({ stage: 'fallback-cleanup' });
    expect(client.install).not.toHaveBeenCalled();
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
});
