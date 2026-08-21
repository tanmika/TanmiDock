import { describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as codepac from '../../src/core/codepac.js';
import {
  LinkDownloadCoordinator,
  releaseLinkDownloadTempDir,
} from '../../src/core/link/download-coordinator.js';

const request = () => ({
  requestId: 'test-1', stage: 'missing-batch' as const, purpose: 'normal' as const, libName: 'demo', commit: 'abc',
  branch: 'main', url: 'https://example.invalid/demo.git', platforms: ['mac'],
  gitLightweightDownload: true,
});

describe('LinkDownloadCoordinator', () => {
  it('在 Store 消费前保留临时目录，并由调用方释放', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-download-test-'));
    vi.spyOn(codepac, 'downloadToTemp').mockResolvedValue({
      tempDir, libDir: `${tempDir}/demo`, allPlatformDirs: ['macOS'],
      platformDirs: ['macOS'], sharedFiles: [], cleanedPlatforms: [],
    });
    const coordinator = new LinkDownloadCoordinator();
    const [outcome] = await coordinator.execute([request()]);
    expect(outcome.status).toBe('completed');
    expect(outcome.status === 'completed' && outcome.ownership.kind).toBe('coordinator');
    expect(await fs.stat(tempDir)).toBeTruthy();
    await releaseLinkDownloadTempDir(request(), outcome as never);
    await expect(fs.stat(tempDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('明确声明布局转换持有时转移给转换队列', async () => {
    vi.spyOn(codepac, 'downloadToTemp').mockResolvedValue({
      tempDir: '/tmp/tanmi-download-conversion', libDir: '/tmp/tanmi-download-conversion/demo',
      allPlatformDirs: ['macOS'], platformDirs: ['macOS'], sharedFiles: [], cleanedPlatforms: [],
    });
    const conversionRequest = { ...request(), requestId: 'conversion-1', purpose: 'layout-expansion' as const, retainTempDir: () => true };
    const [outcome] = await new LinkDownloadCoordinator().execute([conversionRequest]);
    expect(outcome.status).toBe('completed');
    expect(outcome.status === 'completed' && outcome.ownership.kind).toBe('conversion-queue');
  });

  it('普通下载失败可跳过，完整性修复与布局扩展失败为致命', async () => {
    vi.spyOn(codepac, 'downloadToTemp').mockRejectedValue(new Error('network'));
    const coordinator = new LinkDownloadCoordinator();
    const [normal, repair, layout, platformRepair] = await coordinator.execute([
      request(), { ...request(), requestId: 'repair', purpose: 'integrity-repair' },
      { ...request(), requestId: 'layout', purpose: 'layout-expansion' },
      { ...request(), requestId: 'platform-repair', purpose: 'platform-repair' },
    ]);
    expect(normal.status === 'failed' && normal.fatal).toBe(false);
    expect(repair.status === 'failed' && repair.fatal).toBe(true);
    expect(layout.status === 'failed' && layout.fatal).toBe(true);
    expect(platformRepair.status === 'failed' && platformRepair.fatal).toBe(true);
  });

  it('批次首项失败仍等待后续任务完成', async () => {
    let finished = false;
    vi.spyOn(codepac, 'downloadToTemp')
      .mockRejectedValueOnce(new Error('first'))
      .mockImplementationOnce(async (_options) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        finished = true;
        return { tempDir: '/tmp/batch', libDir: '/tmp/batch/demo', allPlatformDirs: [], platformDirs: [], sharedFiles: ['README'], cleanedPlatforms: [] };
      });
    const outcomes = await new LinkDownloadCoordinator().execute([request(), { ...request(), requestId: 'second' }]);
    expect(outcomes[0].status).toBe('failed');
    expect(finished).toBe(true);
  });

  it('按 sparse 映射判定平台产物，纯 shared 内容判定为 General', async () => {
    vi.spyOn(codepac, 'downloadToTemp').mockResolvedValueOnce({
      tempDir: '/tmp/sparse', libDir: '/tmp/sparse/demo', allPlatformDirs: ['macOS'], platformDirs: ['macOS'], sharedFiles: [], cleanedPlatforms: [],
    }).mockResolvedValueOnce({
      tempDir: '/tmp/general', libDir: '/tmp/general/demo', allPlatformDirs: [], platformDirs: [], sharedFiles: ['README'], cleanedPlatforms: [],
    });
    const [platform, general] = await new LinkDownloadCoordinator().execute([
      { ...request(), sparse: { mac: ['macOS'] } }, { ...request(), requestId: 'general', platforms: [] },
    ]);
    expect(platform.status === 'completed' && platform.assessment.downloadedRequested).toEqual(['macOS']);
    expect(general.status === 'completed' && general.assessment.isPureGeneral).toBe(true);
  });

  it('进度回调异常不会改变下载结果', async () => {
    vi.spyOn(codepac, 'downloadToTemp').mockImplementationOnce(async (options) => {
      options.onHeartbeat?.('heartbeat');
      options.onProgress?.('progress');
      return { tempDir: '/tmp/callback', libDir: '/tmp/callback/demo', allPlatformDirs: [], platformDirs: [], sharedFiles: ['README'], cleanedPlatforms: [] };
    });
    const result = await new LinkDownloadCoordinator().execute([{ ...request(), onHeartbeat: () => { throw new Error('heartbeat callback'); }, onProgress: () => { throw new Error('progress callback'); } }]);
    expect(result[0].status).toBe('completed');
  });

  it('临时目录回调异常不会中断下载', async () => {
    vi.spyOn(codepac, 'downloadToTemp').mockImplementationOnce(async (options) => {
      options.onTempDirCreated?.('/tmp/callback-temp', '/tmp/callback-temp/demo');
      return { tempDir: '/tmp/callback-temp', libDir: '/tmp/callback-temp/demo', allPlatformDirs: [], platformDirs: [], sharedFiles: ['README'], cleanedPlatforms: [] };
    });
    const result = await new LinkDownloadCoordinator().execute([{ ...request(), onTempDirCreated: () => { throw new Error('callback'); } }]);
    expect(result[0].status).toBe('completed');
  });

  it('严格清理失败返回失败结果且不阻断同批其他请求', async () => {
    const tempDir = '/tmp/cleanup-failed';
    vi.spyOn(codepac, 'downloadToTemp').mockImplementation(async (options) => {
      options.onTempDirCreated?.(tempDir, `${tempDir}/demo`);
      throw new Error('download-failed');
    });
    const rm = vi.spyOn(fs, 'rm').mockRejectedValue(new Error('cleanup-failed'));
    const outcomes = await new LinkDownloadCoordinator().execute([
      { ...request(), purpose: 'layout-expansion' },
      { ...request(), requestId: 'second', purpose: 'normal' },
    ]);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0].status === 'failed' && outcomes[0].ownership?.kind).toBe('retained-after-cleanup-failure');
    expect(outcomes[1].status).toBe('failed');
    expect(outcomes[1].status === 'failed' && outcomes[1].ownership?.kind).toBe('retained-after-cleanup-failure');
    rm.mockRestore();
  });
});
