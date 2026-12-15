/**
 * TC-022: Store 完整性校验场景模拟测试
 *
 * 测试场景：
 * S-1: 升级场景 - 旧版 StoreEntry 无 fileCount/contentHash
 * S-2: 新增库 - absorb 后 StoreEntry 包含完整性元数据
 * S-3: 损坏检测 - link 时检测到 Store 文件丢失
 * S-4: check --integrity 报告缺完整性记录
 * S-5: check --integrity 检测损坏
 * S-6: check --integrity 修复损坏
 * S-7: 混合场景 - 新旧数据并存
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import * as codepac from '../../src/core/codepac.js';
import * as logger from '../../src/utils/logger.js';
import RegistryManager from '../../src/core/registry.js';
import { StoreLayoutConversionJournal } from '../../src/core/store-layout-conversion-journal.js';
import { CommandFailure } from '../../src/utils/exit-codes.js';
import {
  createTestEnv,
  createMockStoreDataV2,
  createMockGeneralStoreData,
  loadRegistry,
  saveRegistry,
  hashPath,
  runCommand,
  type TestEnv,
} from './setup.js';

describe('TC-022: Store 完整性校验', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  // ============ 辅助函数 ============

  /**
   * 创建项目 codepac-dep.json 配置
   */
  async function createProjectConfig(
    testEnv: TestEnv,
    deps: Array<{ libName: string; commit: string; branch?: string; url?: string; sparse?: object }>,
    projectPath?: string
  ): Promise<void> {
    const targetPath = projectPath ?? testEnv.projectDir;
    const thirdPartyDir = path.join(targetPath, '3rdparty');
    await fs.mkdir(thirdPartyDir, { recursive: true });

    const codepacDep = {
      version: '1.0.0',
      vars: {},
      repos: {
        common: deps.map((d) => ({
          url: d.url ?? `https://github.com/test/${d.libName}.git`,
          commit: d.commit,
          branch: d.branch ?? 'main',
          dir: d.libName,
          sparse: d.sparse,
        })),
      },
    };
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify(codepacDep, null, 2),
      'utf-8'
    );
  }

  /**
   * 获取 StoreEntry（从 registry.json 文件）
   */
  async function getStoreEntry(
    testEnv: TestEnv,
    libName: string,
    commit: string,
    platform: string
  ): Promise<Record<string, unknown> | undefined> {
    const registry = await loadRegistry(testEnv);
    const storeKey = `${libName}:${commit}:${platform}`;
    return registry.stores[storeKey] as Record<string, unknown> | undefined;
  }

  function mockDownloadFailure(message: string): ReturnType<typeof vi.spyOn> {
    const spy = vi.spyOn(codepac, 'downloadToTemp');
    spy.mockRejectedValue(new Error(message));
    return spy;
  }

  async function mockDownloadToTemp(
    testEnv: TestEnv,
    libName: string,
    platforms: string[],
    files?: Record<string, Record<string, string>>,
    sharedFiles?: Record<string, string>
  ): Promise<ReturnType<typeof vi.spyOn>> {
    const spy = vi.spyOn(codepac, 'downloadToTemp');
    spy.mockImplementation(async () => {
      const tempDir = await fs.mkdtemp(path.join(testEnv.tempDir, 'download-'));
      const libDir = path.join(tempDir, libName);
      await fs.mkdir(libDir, { recursive: true });

      for (const platform of platforms) {
        const platformDir = path.join(libDir, platform);
        await fs.mkdir(platformDir, { recursive: true });
        const platformFiles = files?.[platform] ?? {
          'lib.a': `downloaded ${libName} ${platform}`,
          'include.h': `// downloaded ${libName} ${platform}`,
        };
        for (const [fileName, content] of Object.entries(platformFiles)) {
          await fs.writeFile(path.join(platformDir, fileName), content, 'utf-8');
        }
      }

      for (const [fileName, content] of Object.entries(sharedFiles ?? {})) {
        await fs.mkdir(path.dirname(path.join(libDir, fileName)), { recursive: true });
        await fs.writeFile(path.join(libDir, fileName), content, 'utf-8');
      }

      return {
        tempDir,
        libDir,
        allPlatformDirs: platforms,
        platformDirs: platforms,
        sharedFiles: Object.keys(sharedFiles ?? {}),
        cleanedPlatforms: [],
      };
    });
    return spy;
  }

  async function mockGeneralDownloadToTemp(
    testEnv: TestEnv,
    libName: string,
    files: Record<string, string>
  ): Promise<ReturnType<typeof vi.spyOn>> {
    const spy = vi.spyOn(codepac, 'downloadToTemp');
    spy.mockImplementation(async () => {
      const tempDir = await fs.mkdtemp(path.join(testEnv.tempDir, 'download-'));
      const libDir = path.join(tempDir, libName);
      await fs.mkdir(libDir, { recursive: true });

      for (const [fileName, content] of Object.entries(files)) {
        await fs.writeFile(path.join(libDir, fileName), content, 'utf-8');
      }

      return {
        tempDir,
        libDir,
        allPlatformDirs: [],
        platformDirs: [],
        sharedFiles: Object.keys(files),
        cleanedPlatforms: [],
      };
    });
    return spy;
  }

  // ============ S-1: 升级场景 ============

  describe('S-1: 升级场景 - 旧版 StoreEntry 无完整性字段', () => {
    it('关闭下载时保留 v1 缓存并延期更新', async () => {
      env = await createTestEnv();
      const commit = 'defer12345678901234567890123456789012345';
      await createMockStoreDataV2(env, {
        libName: 'deferred-lib',
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName: 'deferred-lib', commit }]);
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      const warnSpy = vi.spyOn(logger, 'warn');

      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls.some(([message]) =>
        String(message).includes('下载已关闭，本次保留旧缓存并延期更新')
      )).toBe(true);
      expect((await getStoreEntry(env, 'deferred-lib', commit, 'macOS'))?.integrityVersion)
        .toBeUndefined();
      expect((await getStoreEntry(env, 'deferred-lib', commit, '_shared'))?.integrityVersion)
        .toBeUndefined();
      await expect(
        fs.lstat(path.join(env.projectDir, '3rdparty', 'deferred-lib', 'macOS'))
      ).resolves.toMatchObject({});
    });

    it('关闭下载且请求缺失平台时不下载并保留 v1', async () => {
      env = await createTestEnv();
      const commit = 'defermissing1234567890123456789012345678';
      await createMockStoreDataV2(env, {
        libName: 'deferred-missing-lib',
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName: 'deferred-missing-lib', commit }]);
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');

      await runCommand(
        'link',
        { platform: ['macOS', 'iOS'], download: false, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      expect((await getStoreEntry(env, 'deferred-missing-lib', commit, 'macOS'))?.integrityVersion)
        .toBeUndefined();
      expect((await getStoreEntry(env, 'deferred-missing-lib', commit, '_shared'))?.integrityVersion)
        .toBeUndefined();
      expect(await getStoreEntry(env, 'deferred-missing-lib', commit, 'iOS')).toBeUndefined();
    });

    it('关闭下载时保留物理目录缺失的 v1 平台登记', async () => {
      env = await createTestEnv();
      const libName = 'deferred-missing-content-lib';
      const commit = 'defercontent123456789012345678901234567';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const storeKey = `${libName}:${commit}:macOS`;
      const registryBefore = await loadRegistry(env);
      const entryBefore = structuredClone(registryBefore.stores[storeKey]);
      await fs.rm(
        path.join(env.storeDir, libName, commit, 'macOS'),
        { recursive: true, force: true }
      );
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');

      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      expect(await getStoreEntry(env, libName, commit, 'macOS')).toEqual(entryBefore);
      await expect(
        fs.lstat(path.join(env.projectDir, '3rdparty', libName))
      ).rejects.toThrow();
      await expect(
        fs.lstat(path.join(env.projectDir, '3rdparty', libName, 'macOS'))
      ).rejects.toThrow();
    });

    it('关闭下载时保留并链接内容有效的 v1 General 缓存', async () => {
      env = await createTestEnv();
      const commit = 'defergeneral123456789012345678901234567890';
      await createMockGeneralStoreData(env, 'deferred-general-lib', commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName: 'deferred-general-lib', commit }]);
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      const warnSpy = vi.spyOn(logger, 'warn');

      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls.some(([message]) =>
        String(message).includes('[general]') &&
        String(message).includes('下载已关闭，本次保留旧缓存并延期更新')
      )).toBe(true);
      expect((await getStoreEntry(env, 'deferred-general-lib', commit, 'general'))
        ?.integrityVersion).toBeUndefined();
      await expect(
        fs.lstat(path.join(env.projectDir, '3rdparty', 'deferred-general-lib'))
      ).resolves.toMatchObject({});
    });

    it.each(['missing', 'empty'] as const)(
      '关闭下载时不链接物理内容不可用的 v1 General: %s',
      async (contentState) => {
        env = await createTestEnv();
        const commit = `invalidgeneral${contentState}1234567890123456789012`;
        await createMockGeneralStoreData(env, 'invalid-general-lib', commit, {
          registerInRegistry: true,
          includeIntegrity: false,
        });
        const sharedPath = path.join(env.storeDir, 'invalid-general-lib', commit, '_shared');
        await fs.rm(sharedPath, { recursive: true, force: true });
        if (contentState === 'empty') await fs.mkdir(sharedPath, { recursive: true });
        await createProjectConfig(env, [{ libName: 'invalid-general-lib', commit }]);
        const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');

        await runCommand(
          'link',
          { platform: ['macOS'], download: false, yes: true },
          env,
          env.projectDir
        );

        expect(downloadSpy).not.toHaveBeenCalled();
        await expect(
          fs.lstat(path.join(env.projectDir, '3rdparty', 'invalid-general-lib'))
        ).rejects.toThrow();
        expect((await getStoreEntry(env, 'invalid-general-lib', commit, 'general'))
          ?.integrityVersion).toBeUndefined();
      }
    );

    it('dry-run 只展示 v1 更新计划且不下载或修改登记', async () => {
      env = await createTestEnv();
      const commit = 'dryrun1234567890123456789012345678901234';
      await createMockStoreDataV2(env, {
        libName: 'dryrun-lib',
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName: 'dryrun-lib', commit }]);
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, dryRun: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      expect((await getStoreEntry(env, 'dryrun-lib', commit, 'macOS'))?.integrityVersion)
        .toBeUndefined();
      expect((await getStoreEntry(env, 'dryrun-lib', commit, '_shared'))?.integrityVersion)
        .toBeUndefined();
    });

    it('dry-run 展示 v1 General 完整性更新计划', async () => {
      env = await createTestEnv();
      const commit = 'dryrungeneral123456789012345678901234567890';
      await createMockGeneralStoreData(env, 'dryrun-general-lib', commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName: 'dryrun-general-lib', commit }]);
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      const infoSpy = vi.spyOn(logger, 'info');

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, dryRun: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      expect(infoSpy.mock.calls.some(([message]) =>
        String(message).includes('更新完整性记录 [general]')
      )).toBe(true);
      expect((await getStoreEntry(env, 'dryrun-general-lib', commit, 'general'))
        ?.integrityVersion).toBeUndefined();
    });

    it('link 时发现旧缓存缺完整性记录应重新下载并补齐记录', async () => {
      env = await createTestEnv();

      // 1. 创建 Store 数据（createMockStoreDataV2 默认不写 fileCount/contentHash）
      await createMockStoreDataV2(env, {
        libName: 'zlib',
        commit: 'abc1234567890123456789012345678901234567',
        platforms: ['macOS'],
        includeIntegrity: false,
        referencedBy: [],
      });

      // 2. 确认 Registry 中无 fileCount/contentHash
      const entryBefore = await getStoreEntry(
        env,
        'zlib',
        'abc1234567890123456789012345678901234567',
        'macOS'
      );
      expect(entryBefore).toBeDefined();
      expect(entryBefore!.fileCount).toBeUndefined();
      expect(entryBefore!.contentHash).toBeUndefined();

      // 3. 创建项目配置
      await createProjectConfig(env, [
        { libName: 'zlib', commit: 'abc1234567890123456789012345678901234567' },
      ]);

      const oldPlatformDir = path.join(
        env.storeDir,
        'zlib',
        'abc1234567890123456789012345678901234567',
        'macOS'
      );
      await fs.writeFile(path.join(oldPlatformDir, 'stale-only.txt'), 'old incomplete cache', 'utf-8');
      const downloadSpy = await mockDownloadToTemp(env, 'zlib', ['macOS'], {
        macOS: {
          'lib.a': 'fresh zlib library',
          'include.h': '// fresh zlib header',
          'bin-tool': 'fresh binary',
        },
      });
      const warnSpy = vi.spyOn(logger, 'warn');

      // 4. 运行 link
      await runCommand('link', { platform: ['macOS'], download: true, yes: true }, env, env.projectDir);
      expect(downloadSpy).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith('zlib macOS, _shared 本地缓存不完整，已重新下载');

      // 5. 验证：link 成功（项目目录下有平台符号链接或根符号链接）
      const linkPath = path.join(env.projectDir, '3rdparty', 'zlib');
      const linkStat = await fs.lstat(linkPath);
      if (linkStat.isSymbolicLink()) {
        // General 库：根目录是符号链接
        expect(linkStat.isSymbolicLink()).toBe(true);
      } else {
        // 平台库：子目录是符号链接
        const platformLink = path.join(linkPath, 'macOS');
        const platformStat = await fs.lstat(platformLink);
        expect(platformStat.isSymbolicLink()).toBe(true);
      }

      // 6. 验证：link 重新生成 StoreEntry 的完整性数据
      const entryAfter = await getStoreEntry(
        env,
        'zlib',
        'abc1234567890123456789012345678901234567',
        'macOS'
      );
      expect(entryAfter).toBeDefined();
      expect(entryAfter!.fileCount).toBeTypeOf('number');
      expect(entryAfter!.contentHash).toBeTypeOf('string');
      expect(entryAfter!.fileCount).toBe(3);
      await expect(fs.access(path.join(oldPlatformDir, 'stale-only.txt'))).rejects.toThrow();
      await expect(fs.access(path.join(oldPlatformDir, 'bin-tool'))).resolves.toBeUndefined();
    });

    it('平台 v1 更新时跳过匹配 commit 的普通本地目录并使用下载产物', async () => {
      env = await createTestEnv();
      const libName = 'legacy-local-source-lib';
      const commit = 'a261c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.mkdir(path.join(localPath, '.git'), { recursive: true });
      await fs.writeFile(path.join(localPath, '.git', 'commit_hash'), commit, 'utf-8');
      await fs.writeFile(path.join(localPath, 'local-expanded-file.h'), 'old local content', 'utf-8');
      const downloadSpy = await mockDownloadToTemp(env, libName, ['macOS'], {
        macOS: { 'lib.a': 'fresh platform content' },
      }, {
        'common.cmake': 'fresh shared content',
      });
      const debugSpy = vi.spyOn(logger, 'debug');

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes('result=skip-local-absorb') &&
        String(message).includes(`lib=${libName}`)
      )).toBe(true);
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'macOS', 'lib.a'), 'utf-8')
      ).resolves.toBe('fresh platform content');
      await expect(fs.access(path.join(localPath, 'local-expanded-file.h'))).rejects.toThrow();
      expect((await fs.lstat(path.join(localPath, 'macOS'))).isSymbolicLink()).toBe(true);
      expect((await getStoreEntry(env, libName, commit, 'macOS'))?.integrityVersion).toBe(2);
    });

    it('平台 v1 更新下载为 General 时转换 Store 并修复项目链接', async () => {
      env = await createTestEnv();
      const libName = 'legacy-general-conflict-lib';
      const commit = 'b261c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
        platformFiles: { 'legacy-only.a': 'legacy platform content' },
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.mkdir(path.join(localPath, '.git'), { recursive: true });
      await fs.writeFile(path.join(localPath, '.git', 'commit_hash'), commit, 'utf-8');
      await fs.writeFile(path.join(localPath, 'expanded.h'), 'expanded local content', 'utf-8');
      const downloadSpy = await mockGeneralDownloadToTemp(env, libName, {
        'general-only.h': 'downloaded general content',
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      await expect(
        fs.access(path.join(env.storeDir, libName, commit, 'macOS'))
      ).rejects.toThrow();
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, '_shared', 'general-only.h'), 'utf-8')
      ).resolves.toBe('downloaded general content');
      expect((await fs.lstat(localPath)).isSymbolicLink()).toBe(false);
      await expect(fs.readFile(path.join(localPath, 'general-only.h'), 'utf-8')).resolves.toBe(
        'downloaded general content'
      );
      await expect(
        fs.readFile(path.join(localPath, '.tanmi-dock-materialized.json'), 'utf-8')
      ).resolves.toContain('"kind": "store-shared-root"');
      expect(await getStoreEntry(env, libName, commit, 'macOS')).toBeUndefined();
      expect(await getStoreEntry(env, libName, commit, '_shared')).toBeUndefined();
      expect(await getStoreEntry(env, libName, commit, 'general')).toMatchObject({
        integrityVersion: 2,
        platform: 'general',
      });
      const registryAfter = await loadRegistry(env);
      expect(registryAfter.projects[hashPath(env.projectDir)].dependencies).toEqual([
        expect.objectContaining({ libName, commit, platform: 'general' }),
      ]);

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    });

    it('布局提交后的 finalize 失败记录真实阶段和操作', async () => {
      env = await createTestEnv();
      const libName = 'legacy-general-finalize-log-lib';
      const commit = 'b361c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
        platformFiles: { 'legacy-only.a': 'legacy platform content' },
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.mkdir(path.join(localPath, '.git'), { recursive: true });
      await fs.writeFile(path.join(localPath, '.git', 'commit_hash'), commit, 'utf-8');
      await fs.writeFile(path.join(localPath, 'expanded.h'), 'expanded local content', 'utf-8');
      await mockGeneralDownloadToTemp(env, libName, {
        'general-only.h': 'downloaded general content',
      });
      const debugSpy = vi.spyOn(logger, 'debug');
      vi.spyOn(StoreLayoutConversionJournal.prototype, 'complete').mockRejectedValueOnce(
        new Error('simulated layout finalize failure')
      );

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], download: true, yes: true },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      expect(
        debugSpy.mock.calls.some(
          ([message]) =>
            String(message).includes('stage=finalizing-platform-to-general') &&
            String(message).includes(
              'failedOperation=finalize-store-layout:platform-to-general'
            ) &&
            String(message).includes('projectTransaction=committed')
        )
      ).toBe(true);
    });

    it('平台布局转换时一次修复所有登记项目的旧链接', async () => {
      env = await createTestEnv();
      const libName = 'legacy-general-multi-project-lib';
      const commit = 'd261c7f020044008f13624f60a96e1d2b7a1d386';
      const otherProject = path.join(env.tempDir, 'other-project');
      await fs.mkdir(otherProject, { recursive: true });
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
        platformFiles: { 'legacy-only.a': 'legacy platform content' },
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await createProjectConfig(env, [{ libName, commit }], otherProject);

      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );
      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        otherProject
      );
      const downloadSpy = await mockGeneralDownloadToTemp(env, libName, {
        'general-only.h': 'downloaded general content',
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      const sharedPath = path.join(env.storeDir, libName, commit, '_shared');
      for (const projectPath of [env.projectDir, otherProject]) {
        const localPath = path.join(projectPath, '3rdparty', libName);
        expect((await fs.lstat(localPath)).isSymbolicLink()).toBe(false);
        await expect(fs.readFile(path.join(localPath, 'general-only.h'), 'utf-8')).resolves.toBe(
          'downloaded general content'
        );
        await expect(
          fs.readFile(path.join(localPath, '.tanmi-dock-materialized.json'), 'utf-8')
        ).resolves.toContain(sharedPath);
      }
      const registryAfter = await loadRegistry(env);
      const projectHashes = [hashPath(env.projectDir), hashPath(otherProject)];
      for (const projectHash of projectHashes) {
        expect(registryAfter.projects[projectHash].dependencies).toEqual([
          expect.objectContaining({ libName, commit, platform: 'general' }),
        ]);
      }
      expect(registryAfter.stores[`${libName}:${commit}:general`].usedBy.sort())
        .toEqual(projectHashes.sort());
      expect(registryAfter.stores[`${libName}:${commit}:macOS`]).toBeUndefined();
      expect(registryAfter.stores[`${libName}:${commit}:_shared`]).toBeUndefined();
    });

    it('项目隐式引用缺少来源时停止转换并保持全部旧链接', async () => {
      env = await createTestEnv();
      const libName = 'legacy-general-unknown-owner-lib';
      const commit = 'd361c7f020044008f13624f60a96e1d2b7a1d386';
      const otherProject = path.join(env.tempDir, 'other-project');
      await fs.mkdir(otherProject, { recursive: true });
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
        platformFiles: { 'legacy-only.a': 'legacy platform content' },
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await createProjectConfig(env, [{ libName, commit }], otherProject);
      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );
      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        otherProject
      );
      const registryWithUnknownOwner = await loadRegistry(env);
      const otherProjectHash = hashPath(otherProject);
      registryWithUnknownOwner.projects[otherProjectHash].dependencies = [];
      registryWithUnknownOwner.projects[otherProjectHash].implicitStoreReferences = [{
        storeKeys: [`${libName}:${commit}:macOS`],
      }];
      await saveRegistry(env, registryWithUnknownOwner);
      const registryBefore = await loadRegistry(env);
      const downloadSpy = await mockGeneralDownloadToTemp(env, libName, {
        'general-only.h': 'downloaded general content',
      });

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toBeInstanceOf(CommandFailure);

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      expect(await loadRegistry(env)).toEqual(registryBefore);
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'macOS', 'legacy-only.a'), 'utf-8')
      ).resolves.toBe('legacy platform content');
      await expect(
        fs.access(path.join(env.storeDir, libName, commit, '_shared', 'general-only.h'))
      ).rejects.toThrow();
      for (const projectPath of [env.projectDir, otherProject]) {
        const localPlatform = path.join(projectPath, '3rdparty', libName, 'macOS');
        expect((await fs.lstat(localPlatform)).isSymbolicLink()).toBe(true);
        expect(await fs.realpath(localPlatform)).toBe(
          await fs.realpath(path.join(env.storeDir, libName, commit, 'macOS'))
        );
      }
    });

    it('平台布局转换后的项目登记保存失败时完整恢复旧布局和项目目录', async () => {
      env = await createTestEnv();
      const libName = 'legacy-general-rollback-lib';
      const commit = 'e261c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
        platformFiles: { 'legacy-only.a': 'legacy platform content' },
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.mkdir(path.join(localPath, '.git'), { recursive: true });
      await fs.writeFile(path.join(localPath, '.git', 'commit_hash'), commit, 'utf-8');
      await fs.writeFile(path.join(localPath, 'expanded.h'), 'original project content', 'utf-8');
      const registryBefore = await loadRegistry(env);
      await mockGeneralDownloadToTemp(env, libName, {
        'general-only.h': 'downloaded general content',
      });
      vi.spyOn(RegistryManager.prototype, 'save').mockRejectedValueOnce(
        new Error('simulated final Registry save failure')
      );

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toBeInstanceOf(CommandFailure);

      expect(await loadRegistry(env)).toEqual(registryBefore);
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'macOS', 'legacy-only.a'), 'utf-8')
      ).resolves.toBe('legacy platform content');
      await expect(
        fs.access(path.join(env.storeDir, libName, commit, '_shared', 'general-only.h'))
      ).rejects.toThrow();
      expect((await fs.lstat(localPath)).isSymbolicLink()).toBe(false);
      await expect(fs.readFile(path.join(localPath, 'expanded.h'), 'utf-8'))
        .resolves.toBe('original project content');
      const transactionFiles = await fs.readdir(path.join(env.homeDir, 'transactions')).catch(() => []);
      const layoutFiles = await fs
        .readdir(path.join(env.homeDir, 'store-layout-conversions'))
        .catch(() => []);
      expect(transactionFiles).toEqual([]);
      expect(layoutFiles).toEqual([]);
    });

    it('布局转换已保存 General 后日志写入失败时立即恢复旧布局和项目目录', async () => {
      env = await createTestEnv();
      const libName = 'legacy-general-journal-failure-lib';
      const commit = 'e361c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
        platformFiles: { 'legacy-only.a': 'legacy platform content' },
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.mkdir(path.join(localPath, '.git'), { recursive: true });
      await fs.writeFile(path.join(localPath, '.git', 'commit_hash'), commit, 'utf-8');
      await fs.writeFile(path.join(localPath, 'expanded.h'), 'original project content', 'utf-8');
      const registryBefore = await loadRegistry(env);
      await mockGeneralDownloadToTemp(env, libName, {
        'general-only.h': 'downloaded general content',
      });
      const updatePhase = StoreLayoutConversionJournal.prototype.updatePhase;
      vi.spyOn(StoreLayoutConversionJournal.prototype, 'updatePhase').mockImplementation(
        async function (phase) {
          if (phase === 'registry-saved') {
            throw new Error('simulated layout journal save failure');
          }
          return updatePhase.call(this, phase);
        }
      );

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toBeInstanceOf(CommandFailure);

      expect(await loadRegistry(env)).toEqual(registryBefore);
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'macOS', 'legacy-only.a'), 'utf-8')
      ).resolves.toBe('legacy platform content');
      await expect(
        fs.access(path.join(env.storeDir, libName, commit, '_shared', 'general-only.h'))
      ).rejects.toThrow();
      expect((await fs.lstat(localPath)).isSymbolicLink()).toBe(false);
      await expect(fs.readFile(path.join(localPath, 'expanded.h'), 'utf-8'))
        .resolves.toBe('original project content');
      const transactionFiles = await fs.readdir(path.join(env.homeDir, 'transactions')).catch(() => []);
      const layoutFiles = await fs
        .readdir(path.join(env.homeDir, 'store-layout-conversions'))
        .catch(() => []);
      expect(transactionFiles).toEqual([]);
      expect(layoutFiles).toEqual([]);
    });

    it('同一次 link 的第二个布局转换失败时恢复前一个转换和全部项目目录', async () => {
      env = await createTestEnv();
      const dependencies = [
        {
          libName: 'legacy-general-first-lib',
          commit: 'e461c7f020044008f13624f60a96e1d2b7a1d386',
        },
        {
          libName: 'legacy-general-second-lib',
          commit: 'e561c7f020044008f13624f60a96e1d2b7a1d386',
        },
      ];
      for (const dependency of dependencies) {
        await createMockStoreDataV2(env, {
          ...dependency,
          platforms: ['macOS'],
          includeIntegrity: false,
          platformFiles: {
            'legacy-only.a': `${dependency.libName} legacy platform content`,
          },
        });
        const localPath = path.join(env.projectDir, '3rdparty', dependency.libName);
        await fs.mkdir(path.join(localPath, '.git'), { recursive: true });
        await fs.writeFile(
          path.join(localPath, '.git', 'commit_hash'),
          dependency.commit,
          'utf-8'
        );
        await fs.writeFile(
          path.join(localPath, 'expanded.h'),
          `${dependency.libName} original project content`,
          'utf-8'
        );
      }
      await createProjectConfig(env, dependencies);
      const registryBefore = await loadRegistry(env);
      const storeEntriesBefore = new Map<string, string[]>();
      const projectEntriesBefore = new Map<string, string[]>();
      for (const dependency of dependencies) {
        storeEntriesBefore.set(
          dependency.libName,
          (await fs.readdir(
            path.join(env.storeDir, dependency.libName, dependency.commit)
          )).sort()
        );
        projectEntriesBefore.set(
          dependency.libName,
          (await fs.readdir(
            path.join(env.projectDir, '3rdparty', dependency.libName)
          )).sort()
        );
      }
      vi.spyOn(codepac, 'downloadToTemp').mockImplementation(async (options) => {
        const tempDir = await fs.mkdtemp(path.join(env!.tempDir, 'download-'));
        const libDir = path.join(tempDir, options.libName);
        await fs.mkdir(libDir, { recursive: true });
        await fs.writeFile(
          path.join(libDir, 'general-only.h'),
          `${options.libName} downloaded general content`,
          'utf-8'
        );
        return {
          tempDir,
          libDir,
          allPlatformDirs: [],
          platformDirs: [],
          sharedFiles: ['general-only.h'],
          cleanedPlatforms: [],
        };
      });
      const updatePhase = StoreLayoutConversionJournal.prototype.updatePhase;
      let savedConversions = 0;
      vi.spyOn(StoreLayoutConversionJournal.prototype, 'updatePhase').mockImplementation(
        async function (phase) {
          if (phase === 'registry-saved' && ++savedConversions === 2) {
            throw new Error('simulated second layout conversion failure');
          }
          return updatePhase.call(this, phase);
        }
      );

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toBeInstanceOf(CommandFailure);

      expect(savedConversions).toBe(2);
      expect(await loadRegistry(env)).toEqual(registryBefore);
      for (const dependency of dependencies) {
        expect(
          (await fs.readdir(
            path.join(env.storeDir, dependency.libName, dependency.commit)
          )).sort()
        ).toEqual(storeEntriesBefore.get(dependency.libName));
        await expect(
          fs.readFile(
            path.join(
              env.storeDir,
              dependency.libName,
              dependency.commit,
              'macOS',
              'legacy-only.a'
            ),
            'utf-8'
          )
        ).resolves.toBe(`${dependency.libName} legacy platform content`);
        await expect(
          fs.readFile(
            path.join(
              env.storeDir,
              dependency.libName,
              dependency.commit,
              '_shared',
              'common.h'
            ),
            'utf-8'
          )
        ).resolves.toBe(`// Common header for ${dependency.libName}`);
        await expect(
          fs.access(
            path.join(
              env.storeDir,
              dependency.libName,
              dependency.commit,
              '_shared',
              'general-only.h'
            )
          )
        ).rejects.toThrow();
        const localPath = path.join(env.projectDir, '3rdparty', dependency.libName);
        expect((await fs.lstat(localPath)).isSymbolicLink()).toBe(false);
        expect((await fs.readdir(localPath)).sort()).toEqual(
          projectEntriesBefore.get(dependency.libName)
        );
        await expect(fs.readFile(path.join(localPath, 'expanded.h'), 'utf-8'))
          .resolves.toBe(`${dependency.libName} original project content`);
      }
      const transactionFiles = await fs.readdir(path.join(env.homeDir, 'transactions')).catch(() => []);
      const layoutFiles = await fs
        .readdir(path.join(env.homeDir, 'store-layout-conversions'))
        .catch(() => []);
      expect(transactionFiles).toEqual([]);
      expect(layoutFiles).toEqual([]);
    });

    it('补充缺失平台时下载为 General 也执行统一布局转换', async () => {
      env = await createTestEnv();
      const libName = 'supplement-general-layout-lib';
      const commit = 'f261c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );
      const downloadSpy = await mockGeneralDownloadToTemp(env, libName, {
        'general-only.h': 'downloaded general content',
      });

      await runCommand(
        'link',
        { platform: ['macOS', 'iOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      const sharedPath = path.join(env.storeDir, libName, commit, '_shared');
      expect((await fs.lstat(localPath)).isSymbolicLink()).toBe(false);
      await expect(fs.readFile(path.join(localPath, 'general-only.h'), 'utf-8')).resolves.toBe(
        'downloaded general content'
      );
      await expect(
        fs.readFile(path.join(localPath, '.tanmi-dock-materialized.json'), 'utf-8')
      ).resolves.toContain(sharedPath);
      const registryAfter = await loadRegistry(env);
      expect(registryAfter.projects[hashPath(env.projectDir)].dependencies).toEqual([
        expect.objectContaining({ libName, commit, platform: 'general' }),
      ]);
      expect(registryAfter.stores[`${libName}:${commit}:general`]).toBeDefined();
      expect(registryAfter.stores[`${libName}:${commit}:macOS`]).toBeUndefined();
    });

    it('平台 v1 物理内容缺失且下载为 General 时继续转换', async () => {
      env = await createTestEnv();
      const libName = 'legacy-general-unusable-lib';
      const commit = 'c261c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const storePlatformPath = path.join(env.storeDir, libName, commit, 'macOS');
      await fs.rm(storePlatformPath, { recursive: true, force: true });
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.symlink(storePlatformPath, localPath, 'dir');
      await mockGeneralDownloadToTemp(env, libName, {
        'general-only.h': 'downloaded general content',
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(await getStoreEntry(env, libName, commit, 'macOS')).toBeUndefined();
      await expect(fs.access(storePlatformPath)).rejects.toThrow();
      expect((await fs.lstat(localPath)).isSymbolicLink()).toBe(false);
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, '_shared', 'general-only.h'), 'utf-8')
      ).resolves.toBe('downloaded general content');
      await expect(fs.readFile(path.join(localPath, 'general-only.h'), 'utf-8'))
        .resolves.toBe('downloaded general content');
    });

    it('link 重新下载失败时应输出修复失败提示', async () => {
      env = await createTestEnv();

      await createMockStoreDataV2(env, {
        libName: 'protobuf',
        commit: 'fail1234567890123456789012345678901234567',
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      await createProjectConfig(env, [
        { libName: 'protobuf', commit: 'fail1234567890123456789012345678901234567' },
      ]);

      const downloadSpy = mockDownloadFailure('network unavailable');
      const errorSpy = vi.spyOn(logger, 'error');
      const hintSpy = vi.spyOn(logger, 'hint');

      await expect(
        runCommand('link', { platform: ['macOS'], download: true, yes: true }, env, env.projectDir)
      ).rejects.toThrow();

      expect(downloadSpy).toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith('protobuf macOS, _shared 本地缓存不完整，自动重新下载失败');
      expect(hintSpy).toHaveBeenCalledWith('可运行 td reset protobuf 后重试');
    });

    it('General 库缺完整性记录时应重新下载 _shared 并补齐记录', async () => {
      env = await createTestEnv();
      const commit = 'gen1234567890123456789012345678901234567';

      await createMockGeneralStoreData(env, 'libGeneralOld', commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await fs.writeFile(
        path.join(env.storeDir, 'libGeneralOld', commit, '_shared', 'stale-only.txt'),
        'old incomplete general cache',
        'utf-8'
      );
      await createProjectConfig(env, [
        { libName: 'libGeneralOld', commit },
      ]);

      const downloadSpy = await mockGeneralDownloadToTemp(env, 'libGeneralOld', {
        'common.cmake': '# fresh general cmake',
        'config.h': '// fresh general header',
      });
      const warnSpy = vi.spyOn(logger, 'warn');

      await runCommand('link', { platform: ['macOS'], download: true, yes: true }, env, env.projectDir);

      expect(downloadSpy).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith('libGeneralOld general 本地缓存不完整，已重新下载');
      const linkPath = path.join(env.projectDir, '3rdparty', 'libGeneralOld');
      expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(false);
      await expect(
        fs.readFile(path.join(linkPath, '.tanmi-dock-materialized.json'), 'utf-8')
      ).resolves.toContain('"kind": "store-shared-root"');
      await expect(
        fs.access(path.join(env.storeDir, 'libGeneralOld', commit, '_shared', 'stale-only.txt'))
      ).rejects.toThrow();

      const entryAfter = await getStoreEntry(env, 'libGeneralOld', commit, 'general');
      expect(entryAfter).toBeDefined();
      expect(entryAfter!.fileCount).toBe(2);
      expect(entryAfter!.contentHash).toBeTypeOf('string');
    });

    it('General 下载变为具体平台时转换 Store 并修复全部登记项目', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-lib';
      const commit = 'g261c7f020044008f13624f60a96e1d2b7a1d386';
      const otherProject = path.join(env.tempDir, 'other-project');
      await fs.mkdir(otherProject, { recursive: true });
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await createProjectConfig(env, [{ libName, commit }], otherProject);

      await runCommand('link', { platform: ['macOS'], download: false, yes: true }, env, env.projectDir);
      await runCommand('link', { platform: ['macOS'], download: false, yes: true }, env, otherProject);
      const downloadSpy = await mockDownloadToTemp(
        env,
        libName,
        ['macOS'],
        { macOS: { 'lib.a': 'platform content' } },
        { 'common.cmake': 'platform shared content' }
      );

      await runCommand('link', { platform: ['macOS'], download: true, yes: true }, env, env.projectDir);

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'macOS', 'lib.a'), 'utf-8')
      ).resolves.toBe('platform content');
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, '_shared', 'common.cmake'), 'utf-8')
      ).resolves.toBe('platform shared content');
      expect(await getStoreEntry(env, libName, commit, 'general')).toBeUndefined();
      expect(await getStoreEntry(env, libName, commit, 'macOS')).toMatchObject({
        platform: 'macOS',
        integrityVersion: 2,
      });
      for (const projectPath of [env.projectDir, otherProject]) {
        const localPath = path.join(projectPath, '3rdparty', libName);
        expect((await fs.lstat(localPath)).isDirectory()).toBe(true);
        expect((await fs.lstat(path.join(localPath, 'macOS'))).isSymbolicLink()).toBe(true);
      }
      const registryAfter = await loadRegistry(env);
      for (const projectPath of [env.projectDir, otherProject]) {
        expect(registryAfter.projects[hashPath(projectPath)].dependencies).toEqual([
          expect.objectContaining({ libName, commit, platform: 'macOS' }),
        ]);
      }
    });

    it('General 转平台时其他项目配置无法确认则保持原布局', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-config-guard-lib';
      const commit = 'g361c7f020044008f13624f60a96e1d2b7a1d386';
      const otherProject = path.join(env.tempDir, 'other-project');
      await fs.mkdir(otherProject, { recursive: true });
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await createProjectConfig(env, [{ libName, commit }], otherProject);
      await runCommand('link', { platform: ['macOS'], download: false, yes: true }, env, env.projectDir);
      await runCommand('link', { platform: ['macOS'], download: false, yes: true }, env, otherProject);
      await createProjectConfig(env, [], otherProject);
      const registryBefore = await loadRegistry(env);
      await mockDownloadToTemp(env, libName, ['macOS']);

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toBeInstanceOf(CommandFailure);

      expect(await loadRegistry(env)).toEqual(registryBefore);
      await expect(fs.access(path.join(env.storeDir, libName, commit, 'macOS'))).rejects.toThrow();
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, '_shared', 'config.h'), 'utf-8')
      ).resolves.toContain(libName);
      for (const projectPath of [env.projectDir, otherProject]) {
        await expect(
          fs.readFile(
            path.join(projectPath, '3rdparty', libName, '.tanmi-dock-materialized.json'),
            'utf-8'
          )
        ).resolves.toContain('store-shared-root');
      }
    });

    it('General 转平台时同一项目依赖存在不同内容请求则保持原布局', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-request-conflict-lib';
      const commit = 'g371c7f020044008f13624f60a96e1d2b7a1d386';
      const otherProject = path.join(env.tempDir, 'request-conflict-project');
      const otherThirdParty = path.join(otherProject, '3rdparty');
      await fs.mkdir(otherThirdParty, { recursive: true });
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);

      const nestedDependency = {
        url: `https://github.com/test/\${FLAVOR}/${libName}.git`,
        commit,
        branch: 'main',
        dir: libName,
      };
      await fs.writeFile(
        path.join(otherThirdParty, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              { command: `codepac install ${libName} --configdir request-a --targetdir generated-a` },
              { command: `codepac install ${libName} --configdir request-b --targetdir generated-b` },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      for (const requestDir of ['request-a', 'request-b']) {
        const configDir = path.join(otherThirdParty, requestDir);
        await fs.mkdir(configDir, { recursive: true });
        await fs.writeFile(
          path.join(configDir, 'codepac-dep.json'),
          JSON.stringify({
            version: '1.0.0',
            vars: { FLAVOR: 'A' },
            repos: { common: [nestedDependency] },
          }, null, 2),
          'utf-8'
        );
      }

      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );
      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        otherProject
      );
      await fs.writeFile(
        path.join(otherThirdParty, 'request-b', 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: { FLAVOR: 'B' },
          repos: { common: [nestedDependency] },
        }, null, 2),
        'utf-8'
      );
      const registryBefore = await loadRegistry(env);
      await mockDownloadToTemp(env, libName, ['macOS']);

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toMatchObject({
        message: expect.stringContaining('同一 Store 库版本存在不同下载内容配置'),
      });

      expect(await loadRegistry(env)).toEqual(registryBefore);
      await expect(fs.access(path.join(env.storeDir, libName, commit, 'macOS'))).rejects.toThrow();
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, '_shared', 'config.h'), 'utf-8')
      ).resolves.toContain(libName);
      for (const localPath of [
        path.join(env.projectDir, '3rdparty', libName),
        path.join(otherThirdParty, 'generated-a', libName),
        path.join(otherThirdParty, 'generated-b', libName),
      ]) {
        await expect(
          fs.readFile(path.join(localPath, '.tanmi-dock-materialized.json'), 'utf-8')
        ).resolves.toContain('store-shared-root');
      }
    });

    it('General 转平台时同步迁移仅通过隐式引用使用该库的项目', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-implicit-lib';
      const commit = 'g461c7f020044008f13624f60a96e1d2b7a1d386';
      const parentLib = 'implicit-owner-lib';
      const parentCommit = 'p461c7f020044008f13624f60a96e1d2b7a1d386';
      const otherProject = path.join(env.tempDir, 'implicit-project');
      await fs.mkdir(otherProject, { recursive: true });
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createMockStoreDataV2(env, {
        libName: parentLib,
        commit: parentCommit,
        platforms: ['macOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await createProjectConfig(
        env,
        [{ libName: parentLib, commit: parentCommit }],
        otherProject
      );
      await runCommand('link', { platform: ['macOS'], download: false, yes: true }, env, env.projectDir);
      await runCommand('link', { platform: ['macOS'], download: false, yes: true }, env, otherProject);

      const registryWithImplicitReference = await loadRegistry(env);
      const currentHash = hashPath(env.projectDir);
      const otherHash = hashPath(otherProject);
      const generalKey = `${libName}:${commit}:general`;
      registryWithImplicitReference.projects[otherHash].implicitStoreReferences = [{
        owner: {
          libName: parentLib,
          commit: parentCommit,
          linkedPath: `3rdparty/${parentLib}`,
        },
        storeKeys: [generalKey],
      }];
      registryWithImplicitReference.stores[generalKey].usedBy = [currentHash, otherHash].sort();
      registryWithImplicitReference.libraries[`${libName}:${commit}`].referencedBy =
        [currentHash, otherHash].sort();
      await saveRegistry(env, registryWithImplicitReference);
      await mockDownloadToTemp(env, libName, ['macOS']);

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      const registryAfter = await loadRegistry(env);
      const platformKey = `${libName}:${commit}:macOS`;
      expect(registryAfter.projects[otherHash].dependencies).toEqual([
        expect.objectContaining({ libName: parentLib, commit: parentCommit, platform: 'macOS' }),
      ]);
      expect(registryAfter.projects[otherHash].implicitStoreReferences).toEqual([{
        owner: {
          libName: parentLib,
          commit: parentCommit,
          linkedPath: `3rdparty/${parentLib}`,
        },
        storeKeys: [platformKey],
      }]);
      expect(registryAfter.stores[platformKey].usedBy.sort()).toEqual([currentHash, otherHash].sort());
      expect(registryAfter.stores[generalKey]).toBeUndefined();
    });

    it('全新项目首次 link 转为平台布局后登记当前项目引用', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-first-link-lib';
      const commit = 'g481c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await mockDownloadToTemp(env, libName, ['macOS']);

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.projects[projectHash].dependencies).toEqual([
        expect.objectContaining({ libName, commit, platform: 'macOS' }),
      ]);
      expect(registryAfter.stores[`${libName}:${commit}:macOS`].usedBy).toEqual([projectHash]);
      expect(registryAfter.stores[`${libName}:${commit}:general`]).toBeUndefined();
    });

    it('General 转平台按已选择的可选配置恢复同名依赖下载身份', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-optional-lib';
      const commit = 'g561c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      const dependency = (identity: string) => ({
        url: `https://github.com/test/${libName}.git`,
        commit,
        branch: 'main',
        dir: libName,
        sparse: { common: [identity] },
      });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: [dependency('main-layout')] } }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep-inner.json'),
        JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: [dependency('selected-layout')] } }, null, 2),
        'utf-8'
      );
      await runCommand(
        'link',
        { platform: ['macOS'], config: ['inner'], download: false, yes: true },
        env,
        env.projectDir
      );
      await mockDownloadToTemp(env, libName, ['macOS']);

      await runCommand(
        'link',
        { platform: ['macOS'], config: ['inner'], download: true, yes: true },
        env,
        env.projectDir
      );

      const registryAfter = await loadRegistry(env);
      expect(registryAfter.projects[hashPath(env.projectDir)].optionalConfigs).toEqual(['inner']);
      expect(registryAfter.projects[hashPath(env.projectDir)].dependencies).toEqual([
        expect.objectContaining({ libName, commit, platform: 'macOS' }),
      ]);
      expect(registryAfter.stores[`${libName}:${commit}:general`]).toBeUndefined();
      expect(registryAfter.stores[`${libName}:${commit}:macOS`]).toBeDefined();
    });

    it('General 转平台按各项目登记的平台集合重建不同链接', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-project-platforms-lib';
      const commit = 'g661c7f020044008f13624f60a96e1d2b7a1d386';
      const iosProject = path.join(env.tempDir, 'ios-project');
      await fs.mkdir(iosProject, { recursive: true });
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await createProjectConfig(env, [{ libName, commit }], iosProject);
      await runCommand('link', { platform: ['macOS'], download: false, yes: true }, env, env.projectDir);
      await runCommand('link', { platform: ['iOS'], download: false, yes: true }, env, iosProject);
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      downloadSpy.mockImplementation(async (options) => {
        const requestedPlatforms = [...options.platforms];
        const tempDir = await fs.mkdtemp(path.join(env!.tempDir, 'download-'));
        const libDir = path.join(tempDir, libName);
        await fs.mkdir(libDir, { recursive: true });
        for (const platform of requestedPlatforms) {
          const platformDir = path.join(libDir, platform);
          await fs.mkdir(platformDir, { recursive: true });
          await fs.writeFile(
            path.join(platformDir, 'lib.a'),
            `downloaded ${libName} ${platform}`,
            'utf-8'
          );
        }
        return {
          tempDir,
          libDir,
          allPlatformDirs: requestedPlatforms,
          platformDirs: requestedPlatforms,
          sharedFiles: [],
          cleanedPlatforms: [],
        };
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledTimes(2);
      expect(downloadSpy.mock.calls[0][0]).toMatchObject({
        platforms: ['macOS'],
        useGitLightweightDownload: true,
      });
      expect(downloadSpy.mock.calls[1][0]).toMatchObject({
        platforms: ['iOS', 'macOS'],
        useGitLightweightDownload: true,
      });

      const registryAfter = await loadRegistry(env);
      const currentHash = hashPath(env.projectDir);
      const iosHash = hashPath(iosProject);
      expect(registryAfter.projects[currentHash].dependencies).toEqual([
        expect.objectContaining({ libName, commit, platform: 'macOS' }),
      ]);
      expect(registryAfter.projects[iosHash].dependencies).toEqual([
        expect.objectContaining({ libName, commit, platform: 'iOS' }),
      ]);
      expect(registryAfter.stores[`${libName}:${commit}:macOS`].usedBy).toEqual([currentHash]);
      expect(registryAfter.stores[`${libName}:${commit}:iOS`].usedBy).toEqual([iosHash]);
      expect((await fs.lstat(path.join(env.projectDir, '3rdparty', libName, 'macOS'))).isSymbolicLink())
        .toBe(true);
      expect((await fs.lstat(path.join(iosProject, '3rdparty', libName, 'iOS'))).isSymbolicLink())
        .toBe(true);
    });

    it('同一次 link 的不同作用域返回不同平台来源时统一补全转换来源', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-scope-platforms-lib';
      const commit = 'g681c7f020044008f13624f60a96e1d2b7a1d386';
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const nestedConfigDir = path.join(thirdPartyDir, 'nested-config');
      await fs.mkdir(nestedConfigDir, { recursive: true });
      const dependency = {
        url: `https://github.com/test/${libName}.git`,
        commit,
        branch: 'main',
        dir: libName,
      };
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [dependency] },
          actions: {
            common: [{
              name: 'installIOSScope',
              command: `codepac install ${libName} --configdir nested-config ` +
                '--targetdir nested-target --platform ios',
            }],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(nestedConfigDir, 'codepac-dep.json'),
        JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: [dependency] } }, null, 2),
        'utf-8'
      );
      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );

      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      downloadSpy.mockImplementation(async (options) => {
        const requestedPlatforms = [...options.platforms];
        const tempDir = await fs.mkdtemp(path.join(env!.tempDir, 'download-'));
        const libDir = path.join(tempDir, libName);
        await fs.mkdir(libDir, { recursive: true });
        for (const platform of requestedPlatforms) {
          const platformDir = path.join(libDir, platform);
          await fs.mkdir(platformDir, { recursive: true });
          await fs.writeFile(path.join(platformDir, 'lib.a'), `${platform} content`, 'utf-8');
        }
        return {
          tempDir,
          libDir,
          allPlatformDirs: requestedPlatforms,
          platformDirs: requestedPlatforms,
          sharedFiles: [],
          cleanedPlatforms: [],
        };
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledTimes(3);
      expect(downloadSpy.mock.calls.map((call) => call[0].platforms)).toEqual([
        ['macOS'],
        ['iOS'],
        ['iOS', 'macOS'],
      ]);
      const mainPath = path.join(thirdPartyDir, libName);
      const nestedPath = path.join(thirdPartyDir, 'nested-target', libName);
      expect((await fs.lstat(path.join(mainPath, 'macOS'))).isSymbolicLink()).toBe(true);
      expect((await fs.lstat(path.join(nestedPath, 'iOS'))).isSymbolicLink()).toBe(true);
      await expect(fs.access(path.join(mainPath, 'iOS'))).rejects.toThrow();
      await expect(fs.access(path.join(nestedPath, 'macOS'))).rejects.toThrow();
      const project = (await loadRegistry(env)).projects[hashPath(env.projectDir)];
      expect(project.dependencies).toEqual(expect.arrayContaining([
        expect.objectContaining({ libName, commit, linkedPath: `3rdparty/${libName}`, platform: 'macOS' }),
        expect.objectContaining({
          libName,
          commit,
          linkedPath: `3rdparty/nested-target/${libName}`,
          platform: 'iOS',
        }),
      ]));
      expect(project.dependencies).toHaveLength(2);
    });

    it('General 转平台补充历史平台时重叠下载内容变化则保持原布局', async () => {
      env = await createTestEnv();
      const libName = 'general-to-platform-overlap-conflict-lib';
      const commit = 'g761c7f020044008f13624f60a96e1d2b7a1d386';
      const iosProject = path.join(env.tempDir, 'ios-project');
      await fs.mkdir(iosProject, { recursive: true });
      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      await createProjectConfig(env, [{ libName, commit }], iosProject);
      await runCommand('link', { platform: ['macOS'], download: false, yes: true }, env, env.projectDir);
      await runCommand('link', { platform: ['iOS'], download: false, yes: true }, env, iosProject);
      const registryBefore = await loadRegistry(env);
      let downloadIndex = 0;
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      downloadSpy.mockImplementation(async (options) => {
        downloadIndex++;
        const requestedPlatforms = [...options.platforms];
        const tempDir = await fs.mkdtemp(path.join(env!.tempDir, 'download-'));
        const libDir = path.join(tempDir, libName);
        await fs.mkdir(libDir, { recursive: true });
        for (const platform of requestedPlatforms) {
          const platformDir = path.join(libDir, platform);
          await fs.mkdir(platformDir, { recursive: true });
          await fs.writeFile(
            path.join(platformDir, 'lib.a'),
            `${platform} download ${downloadIndex}`,
            'utf-8'
          );
        }
        return {
          tempDir,
          libDir,
          allPlatformDirs: requestedPlatforms,
          platformDirs: requestedPlatforms,
          sharedFiles: [],
          cleanedPlatforms: [],
        };
      });

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toBeInstanceOf(CommandFailure);

      expect(downloadSpy).toHaveBeenCalledTimes(2);
      expect(await loadRegistry(env)).toEqual(registryBefore);
      await expect(fs.access(path.join(env.storeDir, libName, commit, 'macOS'))).rejects.toThrow();
      for (const projectPath of [env.projectDir, iosProject]) {
        const localPath = path.join(projectPath, '3rdparty', libName);
        expect((await fs.lstat(localPath)).isDirectory()).toBe(true);
        await expect(
          fs.readFile(path.join(localPath, '.tanmi-dock-materialized.json'), 'utf-8')
        ).resolves.toContain('store-shared-root');
      }
    });

    it('平台库 _shared 缺完整性记录时应随平台重新下载', async () => {
      env = await createTestEnv();
      const commit = 'shr1234567890123456789012345678901234567';

      await createMockStoreDataV2(env, {
        libName: 'libSharedOld',
        commit,
        platforms: ['macOS'],
        includeIntegrity: true,
      });
      const registry = await loadRegistry(env);
      const sharedKey = `libSharedOld:${commit}:_shared`;
      registry.stores[sharedKey] = {
        ...registry.stores[sharedKey],
        fileCount: undefined,
        contentHash: undefined,
      };
      await saveRegistry(env, registry);
      await fs.writeFile(
        path.join(env.storeDir, 'libSharedOld', commit, '_shared', 'stale-shared.txt'),
        'old shared cache',
        'utf-8'
      );
      await createProjectConfig(env, [
        { libName: 'libSharedOld', commit },
      ]);

      const downloadSpy = await mockDownloadToTemp(env, 'libSharedOld', ['macOS'], {
        macOS: {
          'lib.a': 'fresh shared platform library',
          'include.h': '// fresh shared platform header',
        },
      }, {
        'fresh-shared.h': '// fresh shared header',
      });
      const warnSpy = vi.spyOn(logger, 'warn');

      await runCommand('link', { platform: ['macOS'], download: true, yes: true }, env, env.projectDir);

      expect(downloadSpy).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith('libSharedOld _shared 本地缓存不完整，已重新下载');
      await expect(
        fs.access(path.join(env.storeDir, 'libSharedOld', commit, '_shared', 'stale-shared.txt'))
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(env.storeDir, 'libSharedOld', commit, 'macOS', 'lib.a'))
      ).resolves.toBeUndefined();

      const sharedEntryAfter = await getStoreEntry(env, 'libSharedOld', commit, '_shared');
      expect(sharedEntryAfter).toBeDefined();
      expect(sharedEntryAfter!.fileCount).toBeTypeOf('number');
      expect(sharedEntryAfter!.contentHash).toBeTypeOf('string');
    });

    it('旧数据 verifyExistingPlatforms 应标记为需要重新下载', async () => {
      env = await createTestEnv();

      // 导入被测函数
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry, getRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      // 创建 Store 数据（无 fileCount）
      await createMockStoreDataV2(env, {
        libName: 'curl',
        commit: 'def1234567890123456789012345678901234567',
        platforms: ['macOS', 'iOS'],
        includeIntegrity: false,
      });

      // 加载 registry
      const registry = getRegistry();
      await registry.load();

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        registry,
        env.storeDir,
        'curl',
        'def1234567890123456789012345678901234567',
        ['macOS', 'iOS'],
        'top-level-existing'
      );

      // 缺失版本表示 v1，保留目录并交由 link 按使用替换
      expect(result.valid).toEqual([]);
      expect(result.corrupted).toEqual([]);
      expect(result.repairRequired).toEqual([]);
      expect(result.legacy).toEqual(['macOS', 'iOS']);

      // 验证没有把旧目录状态写成可信记录
      const storeKey = registry.getStoreKey('curl', 'def1234567890123456789012345678901234567', 'macOS');
      const entry = registry.getStore(storeKey);
      expect(entry).toBeDefined();
      expect(entry!.fileCount).toBeUndefined();
      expect(entry!.contentHash).toBeUndefined();
    });

    it('StoreEntry 缺 contentHash 时应标记为需要重新下载', async () => {
      env = await createTestEnv();

      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry, getRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      await createMockStoreDataV2(env, {
        libName: 'brotli',
        commit: 'hash123456789012345678901234567890123456',
        platforms: ['macOS'],
        includeIntegrity: false,
      });

      const registryData = await loadRegistry(env);
      registryData.stores['brotli:hash123456789012345678901234567890123456:macOS'] = {
        ...registryData.stores['brotli:hash123456789012345678901234567890123456:macOS'],
        fileCount: 2,
      };
      await saveRegistry(env, registryData);

      const registry = getRegistry();
      await registry.load();
      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        registry,
        env.storeDir,
        'brotli',
        'hash123456789012345678901234567890123456',
        ['macOS'],
        'top-level-existing'
      );

      expect(result.valid).toEqual([]);
      expect(result.corrupted).toEqual([]);
      expect(result.repairRequired).toEqual([]);
      expect(result.legacy).toEqual(['macOS']);
    });
  });

  // ============ S-2: 新增库带完整性数据 ============

  describe('S-2: 新增库 - absorb 后包含完整性数据', () => {
    it('absorb 本地目录后 StoreEntry 应包含 fileCount + contentHash', async () => {
      env = await createTestEnv();

      // 1. 创建项目配置
      await createProjectConfig(env, [
        { libName: 'openssl', commit: 'aaa1234567890123456789012345678901234567' },
      ]);

      // 2. 在项目 3rdparty 下创建本地目录（模拟 absorb 场景）
      const localLibDir = path.join(env.projectDir, '3rdparty', 'openssl');
      // 确保是目录而非链接
      await fs.rm(localLibDir, { recursive: true, force: true });
      const macOSDir = path.join(localLibDir, 'macOS');
      await fs.mkdir(macOSDir, { recursive: true });
      await fs.writeFile(path.join(macOSDir, 'libssl.a'), 'fake ssl library content');
      await fs.writeFile(path.join(macOSDir, 'libcrypto.a'), 'fake crypto library content');
      await fs.writeFile(path.join(macOSDir, 'openssl.h'), '#include <openssl/ssl.h>');

      // 创建 _shared 目录
      const sharedDir = path.join(localLibDir, '_shared');
      await fs.mkdir(sharedDir, { recursive: true });
      await fs.writeFile(
        path.join(sharedDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [{
              url: 'https://github.com/test/openssl.git',
              commit: 'aaa1234567890123456789012345678901234567',
              branch: 'main',
              dir: 'openssl',
            }],
          },
        }, null, 2)
      );

      // 3. 运行 link（unverifiedLocalStrategy=absorb，本地目录会被吸收到 Store）
      await runCommand('link', { platform: ['macOS'] }, env, env.projectDir);

      // 4. 检查 Registry 中 StoreEntry
      const entry = await getStoreEntry(
        env,
        'openssl',
        'aaa1234567890123456789012345678901234567',
        'macOS'
      );
      expect(entry).toBeDefined();
      expect(typeof entry!.fileCount).toBe('number');
      expect(typeof entry!.contentHash).toBe('string');
      expect((entry!.fileCount as number)).toBe(3); // libssl.a + libcrypto.a + openssl.h
      expect(entry!.integrityVersion).toBe(2);
      expect(typeof entry!.nodeCount).toBe('number');
      expect((entry!.contentHash as string).length).toBe(64); // SHA-256 hex
    });
  });

  // ============ S-3: 损坏检测 ============

  describe('S-3: link 时检测到 Store 数据损坏', () => {
    it('通过项目软链接生成 Python 和系统缓存后复用原库，仍能发现正式文件变化', async () => {
      env = await createTestEnv();
      const libName = 'emdawnwebgpu';
      const commit = '486702d3b1691054fd0a0240db14622fec9b43b0';
      await createMockStoreDataV2(env, {
        libName, commit, platforms: ['wasm'], platformFiles: { 'emdawnwebgpu.port.py': 'port' },
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const options = { platform: ['wasm'], download: true, yes: true };
      await runCommand('link', options, env, env.projectDir);
      const platform = path.join(env.projectDir, '3rdparty', libName, 'wasm');
      const original = await fs.stat(platform);
      const cache = path.join(platform, '__pycache__');
      await fs.mkdir(cache);
      await fs.writeFile(path.join(cache, 'emdawnwebgpu.port.cpython-313.pyc'), 'bytecode');
      await fs.writeFile(path.join(platform, '.DS_Store'), 'metadata');

      await runCommand('link', options, env, env.projectDir);
      expect((await fs.stat(platform)).ino).toBe(original.ino);
      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      expect(await checkStoreIntegrity()).toEqual([]);
      await fs.writeFile(path.join(platform, 'emdawnwebgpu.port.py'), 'edit');
      expect(await checkStoreIntegrity()).toContainEqual(expect.objectContaining({
        libName, platform: 'wasm', reason: expect.stringContaining('contentHash mismatch'),
      }));
    });

    it('fileCount 不匹配时应标记为 corrupted', async () => {
      env = await createTestEnv();

      // 1. 创建 Store 数据
      await createMockStoreDataV2(env, {
        libName: 'zlib',
        commit: 'bbb1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      // 2. 手动给 StoreEntry 加上 fileCount（模拟之前的正常 link）
      const registry = await loadRegistry(env);
      const storeKey = 'zlib:bbb1234567890123456789012345678901234567:macOS';
      registry.stores[storeKey] = {
        ...registry.stores[storeKey],
        fileCount: 10,  // 实际只有 2 个文件（lib.a + include.h），故意设为 10
        contentHash: 'fake_hash_that_wont_match',
      };
      await saveRegistry(env, registry);

      // 3. 运行 verifyExistingPlatforms
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry, getRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      // 加载 registry
      const reg = getRegistry();
      await reg.load();

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        reg,
        env.storeDir,
        'zlib',
        'bbb1234567890123456789012345678901234567',
        ['macOS'],
        'top-level-existing'
      );

      // fileCount 不匹配 → corrupted
      expect(result.corrupted).toContain('macOS');
      expect(result.valid).not.toContain('macOS');
    });

    it('Store 文件被删除后 link 应检测到并重新处理', async () => {
      env = await createTestEnv();

      // 1. 创建 Store 数据
      await createMockStoreDataV2(env, {
        libName: 'jpeg',
        commit: 'ccc1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      // 2. 设置正确的 fileCount（通过实际计算）
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const storeMod = await import('../../src/core/store.js');
      const integrity = await storeMod.captureIntegrity(
        'jpeg',
        'ccc1234567890123456789012345678901234567',
        'macOS'
      );

      const registry = await loadRegistry(env);
      const storeKey = 'jpeg:ccc1234567890123456789012345678901234567:macOS';
      registry.stores[storeKey] = {
        ...registry.stores[storeKey],
        ...integrity,
      };
      await saveRegistry(env, registry);

      // 3. 删除 Store 中的一个文件（模拟损坏）
      const platformDir = path.join(
        env.storeDir,
        'jpeg',
        'ccc1234567890123456789012345678901234567',
        'macOS'
      );
      await fs.unlink(path.join(platformDir, 'lib.a'));

      // 4. 运行 verifyExistingPlatforms
      resetRegistry();
      const { getRegistry } = await import('../../src/core/registry.js');
      const reg = getRegistry();
      await reg.load();

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        reg,
        env.storeDir,
        'jpeg',
        'ccc1234567890123456789012345678901234567',
        ['macOS'],
        'top-level-existing'
      );

      // fileCount 不匹配 → corrupted
      expect(result.corrupted).toContain('macOS');
      expect(result.valid).toHaveLength(0);
    });

    it('仅升级 wasm 时保留其他项目链接的共享目录，并提前提示升级范围', async () => {
      env = await createTestEnv();
      const libName = 'libSharedLegacy';
      const commit = 'acfeff2012345678901234567890123456789012';
      const mac = path.join(env.tempDir, 'mac-project');
      const shared = path.join(env.storeDir, libName, commit, '_shared');
      await fs.mkdir(path.join(shared, 'Converter'), { recursive: true });
      await fs.writeFile(path.join(shared, 'Converter', 'convert.h'), 'mac');
      await fs.mkdir(path.join(shared, 'resource'), { recursive: true });
      await fs.writeFile(path.join(shared, 'resource', 'mac.txt'), 'mac');
      await fs.writeFile(path.join(shared, 'resource', 'common.txt'), 'old');
      await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS', 'wasm'], includeIntegrity: false });
      await createProjectConfig(env, [{ libName, commit }], mac);
      await runCommand('link', { platform: ['macOS'], download: false }, env, mac);
      const link = path.join(mac, '3rdparty', libName, 'Converter');
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
      await createProjectConfig(env, [{ libName, commit, sparse: { wasm: ['wasm'] } }]);
      const spy = await mockDownloadToTemp(env, libName, ['wasm'], undefined, {
        'common.h': 'new', 'resource/common.txt': 'updated',
      });
      const warnings = vi.spyOn(logger, 'warn');
      await runCommand('link', { platform: ['wasm'], download: true }, env);
      const notice = warnings.mock.calls.findIndex(([line]) => String(line).includes('升级 1 个库'));
      expect(warnings.mock.calls[notice]?.[0]).toContain('1 个登记项目');
      expect(warnings.mock.invocationCallOrder[notice]).toBeLessThan(spy.mock.invocationCallOrder[0]);
      expect(await fs.readFile(path.join(link, 'convert.h'), 'utf8')).toBe('mac');
      expect(await fs.readFile(path.join(shared, 'resource', 'mac.txt'), 'utf8')).toBe('mac');
      expect(await fs.readFile(path.join(shared, 'resource', 'common.txt'), 'utf8')).toBe('updated');
      expect(await fs.readFile(path.join(shared, 'common.h'), 'utf8')).toBe('new');
      expect(await getStoreEntry(env, libName, commit, '_shared')).toMatchObject({ integrityVersion: 2 });
    });

    it('共享缓存登记正常时根据另一项目的断链补取目录，下载不全保留现场，恢复后复用', async () => {
      env = await createTestEnv();
      const libName = 'libSharedRepair';
      const commit = 'c50b091612345678901234567890123456789012';
      const mac = path.join(env.tempDir, 'mac-project');
      const shared = path.join(env.storeDir, libName, commit, '_shared');
      await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS', 'wasm'] });
      await createProjectConfig(env, [{ libName, commit }], mac);
      await runCommand('link', { platform: ['macOS'] }, env, mac);
      const link = path.join(mac, '3rdparty', libName, 'resource');
      await fs.symlink(path.relative(path.dirname(link), path.join(shared, 'resource')), link, 'dir');
      const { inspectIntegrity } = await import('../../src/core/check/integrity-inspector.js');
      expect((await inspectIntegrity()).missingLibraries).toContainEqual({
        libName, commit, project: mac, sharedDirectory: 'resource',
      });
      await createProjectConfig(env, [{ libName, commit, sparse: { common: ['include'], wasm: ['wasm'] } }]);
      await runCommand('link', { platform: ['wasm'], download: false }, env);
      await fs.access(path.join(env.projectDir, '3rdparty', libName, 'wasm', 'lib.a'));
      const options = { platform: ['wasm'], download: true };
      const incomplete = await mockDownloadToTemp(env, libName, ['wasm'], undefined, { 'common.h': 'incomplete' });
      await expect(runCommand('link', options, env)).rejects.toThrow();
      expect(await fs.readFile(path.join(shared, 'common.h'), 'utf8')).toContain('Common header');
      incomplete.mockRestore();
      const spy = await mockDownloadToTemp(env, libName, ['wasm'], undefined, { 'resource/data': 'restored' });
      await runCommand('link', options, env);
      expect(spy.mock.calls[0][0]).toMatchObject({ commit, sparse: { common: ['include', 'resource'], wasm: ['wasm'] } });
      expect(await fs.readFile(path.join(link, 'data'), 'utf8')).toBe('restored');
      await runCommand('link', options, env);
      expect(spy).toHaveBeenCalledOnce();
      expect((await inspectIntegrity()).missingLibraries).toEqual([]);
    });

    it('共享目录和登记同时丢失时离线链接健康平台，启用下载后恢复其他项目的断链', async () => {
      env = await createTestEnv();
      const libName = 'libLostShared';
      const commit = 'acfeff2012345678901234567890123456789012';
      const mac = path.join(env.tempDir, 'mac-project');
      await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS', 'wasm'], createShared: false });
      await createProjectConfig(env, [{ libName, commit }], mac);
      await runCommand('link', { platform: ['macOS'] }, env, mac);
      const link = path.join(mac, '3rdparty', libName, 'Converter');
      await fs.symlink(path.join(env.storeDir, libName, commit, '_shared', 'Converter'), link, 'dir');
      await createProjectConfig(env, [{ libName, commit, sparse: { wasm: ['wasm'] } }]);
      await runCommand('link', { platform: ['wasm'], download: false }, env);
      await fs.access(path.join(env.projectDir, '3rdparty', libName, 'wasm', 'lib.a'));
      await mockDownloadToTemp(env, libName, ['wasm'], undefined, { 'Converter/data': 'restored' });
      await runCommand('link', { platform: ['wasm'], download: true }, env);
      expect(await fs.readFile(path.join(link, 'data'), 'utf8')).toBe('restored');
    });

    it('真实修改平台库 _shared 后只替换当前平台与共享内容', async () => {
      env = await createTestEnv();
      const libName = 'libSharedActuallyCorrupted';
      const commit = 'sharedcorrupted1234567890123456789012345';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);

      const sharedDir = path.join(env.storeDir, libName, commit, '_shared');
      const iOSFile = path.join(env.storeDir, libName, commit, 'iOS', 'lib.a');
      const iOSContentBefore = await fs.readFile(iOSFile, 'utf-8');
      const registryBefore = await loadRegistry(env);
      const iOSEntryBefore = structuredClone(registryBefore.stores[`${libName}:${commit}:iOS`]);
      await fs.writeFile(
        path.join(sharedDir, 'tampered.txt'),
        'unexpected Store modification',
        'utf-8'
      );
      const downloadSpy = await mockDownloadToTemp(env, libName, ['macOS'], undefined, {
        'fresh-shared.h': '// fresh shared header',
      });
      const warnSpy = vi.spyOn(logger, 'warn');

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledOnce();
      await expect(fs.access(path.join(sharedDir, 'tampered.txt'))).rejects.toThrow();
      await expect(fs.access(path.join(sharedDir, 'fresh-shared.h'))).resolves.toBeUndefined();
      expect(
        warnSpy.mock.calls.some(([message]) => String(message).includes('_shared: 完整性校验失败'))
      ).toBe(true);

      process.env.TANMI_DOCK_HOME = env.homeDir;
      const storeMod = await import('../../src/core/store.js');
      const actualIntegrity = await storeMod.captureIntegrity(libName, commit, '_shared');
      const sharedEntry = await getStoreEntry(env, libName, commit, '_shared');
      expect(sharedEntry).toMatchObject(actualIntegrity);
      await expect(fs.readFile(iOSFile, 'utf-8')).resolves.toBe(iOSContentBefore);
      expect(await getStoreEntry(env, libName, commit, 'iOS')).toEqual(iOSEntryBefore);

      const registryAfter = await loadRegistry(env);
      const macEntry = registryAfter.stores[`${libName}:${commit}:macOS`];
      const iOSEntry = registryAfter.stores[`${libName}:${commit}:iOS`];
      const sharedStoreEntry = registryAfter.stores[`${libName}:${commit}:_shared`];
      expect(registryAfter.libraries[`${libName}:${commit}`]).toMatchObject({
        platforms: ['iOS', 'macOS'],
        size: macEntry.size + iOSEntry.size + sharedStoreEntry.size,
        isGeneral: false,
      });
    });

    it('当前平台与 shared 同时损坏时原子替换二者并保留其他平台', async () => {
      env = await createTestEnv();
      const libName = 'libPlatformAndSharedCorrupted';
      const commit = 'platformsharedcorrupt123456789012345678901';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const macDir = path.join(env.storeDir, libName, commit, 'macOS');
      const sharedDir = path.join(env.storeDir, libName, commit, '_shared');
      const macTampered = path.join(macDir, 'tampered-platform.txt');
      const sharedTampered = path.join(sharedDir, 'tampered-shared.txt');
      const iOSFile = path.join(env.storeDir, libName, commit, 'iOS', 'lib.a');
      const iOSContentBefore = await fs.readFile(iOSFile, 'utf-8');
      const registryBefore = await loadRegistry(env);
      const iOSEntryBefore = structuredClone(registryBefore.stores[`${libName}:${commit}:iOS`]);
      await fs.writeFile(macTampered, 'damaged platform', 'utf-8');
      await fs.writeFile(sharedTampered, 'damaged shared', 'utf-8');
      await mockDownloadToTemp(env, libName, ['macOS'], {
        macOS: { 'fresh-platform.a': 'fresh platform' },
      }, {
        'fresh-shared.h': '// fresh shared',
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      await expect(fs.access(macTampered)).rejects.toThrow();
      await expect(fs.access(sharedTampered)).rejects.toThrow();
      await expect(fs.access(path.join(macDir, 'fresh-platform.a'))).resolves.toBeUndefined();
      await expect(fs.access(path.join(sharedDir, 'fresh-shared.h'))).resolves.toBeUndefined();
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const storeMod = await import('../../src/core/store.js');
      expect(await getStoreEntry(env, libName, commit, 'macOS')).toMatchObject(
        await storeMod.captureIntegrity(libName, commit, 'macOS')
      );
      expect(await getStoreEntry(env, libName, commit, '_shared')).toMatchObject(
        await storeMod.captureIntegrity(libName, commit, '_shared')
      );
      await expect(fs.readFile(iOSFile, 'utf-8')).resolves.toBe(iOSContentBefore);
      expect(await getStoreEntry(env, libName, commit, 'iOS')).toEqual(iOSEntryBefore);
    });

    it('当前平台目录缺失且 shared 损坏时恢复二者并保留其他平台', async () => {
      env = await createTestEnv();
      const libName = 'libMissingPlatformDamagedShared';
      const commit = 'missingplatformshared1234567890123456789012';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const macDir = path.join(env.storeDir, libName, commit, 'macOS');
      const sharedDir = path.join(env.storeDir, libName, commit, '_shared');
      const sharedTampered = path.join(sharedDir, 'tampered-shared.txt');
      const iOSFile = path.join(env.storeDir, libName, commit, 'iOS', 'lib.a');
      const iOSContentBefore = await fs.readFile(iOSFile, 'utf-8');
      const registryBefore = await loadRegistry(env);
      const iOSEntryBefore = structuredClone(registryBefore.stores[`${libName}:${commit}:iOS`]);
      await fs.rm(macDir, { recursive: true, force: true });
      await fs.writeFile(sharedTampered, 'damaged shared', 'utf-8');
      await mockDownloadToTemp(env, libName, ['macOS'], {
        macOS: { 'restored-platform.a': 'restored platform' },
      }, {
        'restored-shared.h': '// restored shared',
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      await expect(fs.access(path.join(macDir, 'restored-platform.a'))).resolves.toBeUndefined();
      await expect(fs.access(sharedTampered)).rejects.toThrow();
      await expect(fs.access(path.join(sharedDir, 'restored-shared.h'))).resolves.toBeUndefined();
      await expect(fs.readFile(iOSFile, 'utf-8')).resolves.toBe(iOSContentBefore);
      expect(await getStoreEntry(env, libName, commit, 'iOS')).toEqual(iOSEntryBefore);
    });

    it('当前平台目录缺失且 shared 损坏时下载失败保留原登记与共享内容', async () => {
      env = await createTestEnv();
      const libName = 'libMissingPlatformSharedFailure';
      const commit = 'missingplatformfailure123456789012345678901';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const macDir = path.join(env.storeDir, libName, commit, 'macOS');
      const sharedTampered = path.join(
        env.storeDir,
        libName,
        commit,
        '_shared',
        'tampered-shared.txt'
      );
      await fs.rm(macDir, { recursive: true, force: true });
      await fs.writeFile(sharedTampered, 'keep damaged shared after failure', 'utf-8');
      const registryBefore = await loadRegistry(env);
      mockDownloadFailure('simulated missing platform and shared repair failure');

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toThrow();

      await expect(fs.access(macDir)).rejects.toThrow();
      await expect(fs.readFile(sharedTampered, 'utf-8'))
        .resolves.toBe('keep damaged shared after failure');
      expect(await loadRegistry(env)).toEqual(registryBefore);
    });

    it('shared 已登记但目录缺失时恢复共享内容并保留未请求平台', async () => {
      env = await createTestEnv();
      const libName = 'libSharedMissingDirectory';
      const commit = 'sharedmissing123456789012345678901234567';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);

      const sharedDir = path.join(env.storeDir, libName, commit, '_shared');
      const iOSFile = path.join(env.storeDir, libName, commit, 'iOS', 'lib.a');
      const iOSContentBefore = await fs.readFile(iOSFile, 'utf-8');
      const registryBefore = await loadRegistry(env);
      const iOSEntryBefore = structuredClone(registryBefore.stores[`${libName}:${commit}:iOS`]);
      await fs.rm(sharedDir, { recursive: true, force: true });
      const downloadSpy = await mockDownloadToTemp(env, libName, ['macOS'], undefined, {
        'restored-shared.h': '// restored shared header',
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledOnce();
      await expect(fs.access(path.join(sharedDir, 'restored-shared.h'))).resolves.toBeUndefined();
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const storeMod = await import('../../src/core/store.js');
      const actualIntegrity = await storeMod.captureIntegrity(libName, commit, '_shared');
      expect(await getStoreEntry(env, libName, commit, '_shared')).toMatchObject(actualIntegrity);
      await expect(fs.readFile(iOSFile, 'utf-8')).resolves.toBe(iOSContentBefore);
      expect(await getStoreEntry(env, libName, commit, 'iOS')).toEqual(iOSEntryBefore);
    });

    it('shared 损坏后的下载失败保留全部原缓存与登记', async () => {
      env = await createTestEnv();
      const libName = 'libSharedRepairDownloadFailure';
      const commit = 'sharedfailure123456789012345678901234567';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const sharedFile = path.join(env.storeDir, libName, commit, '_shared', 'tampered.txt');
      const macFile = path.join(env.storeDir, libName, commit, 'macOS', 'lib.a');
      const iOSFile = path.join(env.storeDir, libName, commit, 'iOS', 'lib.a');
      await fs.writeFile(sharedFile, 'keep after failed download', 'utf-8');
      const macContentBefore = await fs.readFile(macFile, 'utf-8');
      const iOSContentBefore = await fs.readFile(iOSFile, 'utf-8');
      const registryBefore = await loadRegistry(env);
      mockDownloadFailure('simulated shared repair download failure');
      const errorSpy = vi.spyOn(logger, 'error');

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toThrow();

      await expect(fs.readFile(sharedFile, 'utf-8')).resolves.toBe('keep after failed download');
      await expect(fs.readFile(macFile, 'utf-8')).resolves.toBe(macContentBefore);
      await expect(fs.readFile(iOSFile, 'utf-8')).resolves.toBe(iOSContentBefore);
      expect(await loadRegistry(env)).toEqual(registryBefore);
      expect(
        errorSpy.mock.calls.some(([message]) =>
          String(message).includes('本地缓存不完整，自动重新下载失败')
        )
      ).toBe(true);
    });

    it('普通平台 v2 损坏后的下载失败保留旧缓存与登记', async () => {
      env = await createTestEnv();
      const libName = 'libPlatformRepairDownloadFailure';
      const commit = 'platformfailure1234567890123456789012345';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const platformDir = path.join(env.storeDir, libName, commit, 'macOS');
      const originalFile = path.join(platformDir, 'lib.a');
      const tamperedFile = path.join(platformDir, 'tampered.txt');
      await fs.writeFile(tamperedFile, 'keep after failed download', 'utf-8');
      const originalContent = await fs.readFile(originalFile, 'utf-8');
      const registryBefore = await loadRegistry(env);
      mockDownloadFailure('simulated platform repair download failure');

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toThrow();

      await expect(fs.readFile(originalFile, 'utf-8')).resolves.toBe(originalContent);
      await expect(fs.readFile(tamperedFile, 'utf-8'))
        .resolves.toBe('keep after failed download');
      expect(await loadRegistry(env)).toEqual(registryBefore);
    });

    it('General v2 损坏后的下载失败保留旧共享缓存与登记', async () => {
      env = await createTestEnv();
      const libName = 'libGeneralRepairDownloadFailure';
      const commit = 'generalfailure12345678901234567890123456';

      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const sharedDir = path.join(env.storeDir, libName, commit, '_shared');
      const originalFile = path.join(sharedDir, 'common.cmake');
      const tamperedFile = path.join(sharedDir, 'tampered.txt');
      await fs.writeFile(tamperedFile, 'keep after failed download', 'utf-8');
      const originalContent = await fs.readFile(originalFile, 'utf-8');
      const registryBefore = await loadRegistry(env);
      mockDownloadFailure('simulated general repair download failure');

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      )).rejects.toThrow();

      await expect(fs.readFile(originalFile, 'utf-8')).resolves.toBe(originalContent);
      await expect(fs.readFile(tamperedFile, 'utf-8'))
        .resolves.toBe('keep after failed download');
      expect(await loadRegistry(env)).toEqual(registryBefore);
    });

    it('General v2 损坏后使用替换事务更新共享缓存与登记', async () => {
      env = await createTestEnv();
      const libName = 'libGeneralV2AtomicRepair';
      const commit = 'generalatomic123456789012345678901234567';

      await createMockGeneralStoreData(env, libName, commit, {
        registerInRegistry: true,
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const sharedDir = path.join(env.storeDir, libName, commit, '_shared');
      const tamperedFile = path.join(sharedDir, 'tampered.txt');
      await fs.writeFile(tamperedFile, 'replace this content', 'utf-8');
      const downloadSpy = await mockGeneralDownloadToTemp(env, libName, {
        'fresh-general.h': '// repaired General v2 content',
      });

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledOnce();
      await expect(fs.access(tamperedFile)).rejects.toThrow();
      await expect(fs.access(path.join(sharedDir, 'fresh-general.h'))).resolves.toBeUndefined();
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const storeMod = await import('../../src/core/store.js');
      const actualIntegrity = await storeMod.captureIntegrity(libName, commit, 'general');
      expect(await getStoreEntry(env, libName, commit, 'general')).toMatchObject(actualIntegrity);
    });

    it('同版本其他平台使用未知完整性版本时应在清理前停止', async () => {
      env = await createTestEnv();
      const libName = 'libFutureIntegrity';
      const commit = 'futureprotect123456789012345678901234567';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);
      const registryData = await loadRegistry(env);
      registryData.stores[`${libName}:${commit}:iOS`].integrityVersion = 99;
      await saveRegistry(env, registryData);
      const macOSDir = path.join(env.storeDir, libName, commit, 'macOS');
      await fs.writeFile(path.join(macOSDir, 'tampered.txt'), 'must remain untouched', 'utf-8');
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');

      const failure = await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      ).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(CommandFailure);
      expect(failure).toMatchObject({
        message: expect.stringContaining('存在未知完整性版本: iOS:v99'),
      });
      expect(downloadSpy).not.toHaveBeenCalled();
      await expect(fs.access(path.join(macOSDir, 'tampered.txt'))).resolves.toBeUndefined();
      expect((await getStoreEntry(env, libName, commit, 'iOS'))?.integrityVersion).toBe(99);
    });

    it('重新链接移除旧依赖时保留未知版本的 Registry 引用', async () => {
      env = await createTestEnv();
      const libName = 'future-removed-dependency';
      const commit = 'futureremoved123456789012345678901234567';
      const projectHash = hashPath(env.projectDir);
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [env.projectDir],
      });
      const registryData = await loadRegistry(env);
      registryData.stores[`${libName}:${commit}:macOS`].integrityVersion = 99;
      registryData.projects[projectHash] = {
        path: env.projectDir,
        configPath: '3rdparty/codepac-dep.json',
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [{
          libName,
          commit,
          platform: 'macOS',
          linkedPath: `3rdparty/${libName}`,
        }],
      };
      await saveRegistry(env, registryData);
      await createProjectConfig(env, []);

      await runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      );

      const entry = await getStoreEntry(env, libName, commit, 'macOS');
      expect(entry?.integrityVersion).toBe(99);
      expect(entry?.usedBy).toEqual([projectHash]);
      expect(entry?.unlinkedAt).toBeUndefined();
    });
  });

  // ============ S-4: check --integrity 报告缺记录 ============

  describe('S-4: check --integrity 报告缺完整性记录', () => {
    it('未知完整性版本独立报告且不进入损坏项', async () => {
      env = await createTestEnv();
      const commit = 'future1234567890123456789012345678901234';
      await createMockStoreDataV2(env, {
        libName: 'future-lib',
        commit,
        platforms: ['macOS'],
      });
      const registryData = await loadRegistry(env);
      registryData.stores[`future-lib:${commit}:macOS`].integrityVersion = 99;
      await saveRegistry(env, registryData);
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();
      const { coordinateCheckCollection } = await import('../../src/core/check/coordinator.js');

      const result = await coordinateCheckCollection({ integrity: true, readOnly: true });

      expect(result.integrity.unknownIntegrityStores).toEqual([{
        libName: 'future-lib',
        commit,
        platform: 'macOS',
        integrityVersion: 99,
      }]);
      expect(result.integrity.corruptedStores).toEqual([]);
    });

    it('未知版本保护同一 commit 的共享冲突和其他平台损坏', async () => {
      env = await createTestEnv();
      const libName = 'future-shared-lib';
      const commit = 'futureshared1234567890123456789012345678';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        includeIntegrity: true,
      });
      const registryData = await loadRegistry(env);
      registryData.stores[`${libName}:${commit}:iOS`].integrityVersion = 99;
      await saveRegistry(env, registryData);
      await fs.mkdir(path.join(env.storeDir, libName, commit, '_shared', 'wasm'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(env.storeDir, libName, commit, 'macOS', 'tampered.txt'),
        'must not be classified for repair',
        'utf-8'
      );
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();
      const { coordinateCheckCollection } = await import('../../src/core/check/coordinator.js');

      const result = await coordinateCheckCollection({ integrity: true, readOnly: true });

      expect(result.integrity.unknownIntegrityStores).toEqual([{
        libName,
        commit,
        platform: 'iOS',
        integrityVersion: 99,
      }]);
      expect(result.integrity.corruptedStores).toEqual([]);
      await expect(
        fs.access(path.join(env.storeDir, libName, commit, '_shared', 'wasm'))
      ).resolves.toBeUndefined();
      await expect(
        fs.access(path.join(env.storeDir, libName, commit, 'macOS', 'tampered.txt'))
      ).resolves.toBeUndefined();
    });

    it('未知完整性版本在 LibraryInfo 缺失时保护整个版本且计入健康汇总', async () => {
      env = await createTestEnv();
      const commit = 'futureorphan1234567890123456789012345678';
      await createMockStoreDataV2(env, {
        libName: 'future-orphan-lib',
        commit,
        platforms: ['macOS'],
      });
      const registryData = await loadRegistry(env);
      registryData.stores[`future-orphan-lib:${commit}:macOS`].integrityVersion = 99;
      delete registryData.libraries[`future-orphan-lib:${commit}`];
      await saveRegistry(env, registryData);
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();
      const { coordinateCheckCollection } = await import('../../src/core/check/coordinator.js');

      const result = await coordinateCheckCollection({ integrity: false, readOnly: true });

      expect(result.integrity.unknownIntegrityStores).toEqual([{
        libName: 'future-orphan-lib',
        commit,
        platform: 'macOS',
        integrityVersion: 99,
      }]);
      expect(result.integrity.orphanLibraries).toEqual([]);
      expect(result.summary.integrityIssues).toBe(1);
      await expect(
        fs.access(path.join(env.storeDir, 'future-orphan-lib', commit, 'macOS'))
      ).resolves.toBeUndefined();
    });

    it('旧 StoreEntry 无 fileCount 时应报告为使用时更新', async () => {
      env = await createTestEnv();

      // 1. 创建 Store 数据（无 fileCount/contentHash）
      await createMockStoreDataV2(env, {
        libName: 'png',
        commit: 'ddd1234567890123456789012345678901234567',
        platforms: ['macOS'],
        includeIntegrity: false,
      });

      // 确认无 fileCount
      let entry = await getStoreEntry(
        env,
        'png',
        'ddd1234567890123456789012345678901234567',
        'macOS'
      );
      expect(entry!.fileCount).toBeUndefined();

      // 2. 运行完整健康检查
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const { coordinateCheckCollection } = await import('../../src/core/check/coordinator.js');
      const result = await coordinateCheckCollection({ integrity: true, readOnly: true });

      // 3. 独立报告 v1，且不进入损坏项
      const pngIssue = result.integrity.legacyIntegrityStores.find(
        (item) => item.libName === 'png' && item.platform === 'macOS'
      );
      expect(pngIssue).toMatchObject({
        libName: 'png',
        commit: 'ddd1234567890123456789012345678901234567',
        platform: 'macOS',
      });
      expect(result.integrity.corruptedStores).toEqual([]);
      expect(result.summary.integrityIssues).toBe(0);

      // 4. 验证没有回填旧 StoreEntry
      entry = await getStoreEntry(
        env,
        'png',
        'ddd1234567890123456789012345678901234567',
        'macOS'
      );
      expect(entry!.fileCount).toBeUndefined();
      expect(entry!.contentHash).toBeUndefined();
    });
  });

  // ============ S-5: check --integrity 检测损坏 ============

  describe('S-5: check --integrity 检测损坏数据', () => {
    it('文件被删除后应报告 corrupted', async () => {
      env = await createTestEnv();

      // 1. 创建 Store 数据并设置正确的完整性元数据
      await createMockStoreDataV2(env, {
        libName: 'tiff',
        commit: 'eee1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      // 计算正确的完整性数据
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const storeMod = await import('../../src/core/store.js');
      const integrity = await storeMod.captureIntegrity(
        'tiff',
        'eee1234567890123456789012345678901234567',
        'macOS'
      );

      // 写入完整性数据到 registry
      const registry = await loadRegistry(env);
      const storeKey = 'tiff:eee1234567890123456789012345678901234567:macOS';
      registry.stores[storeKey] = {
        ...registry.stores[storeKey],
        ...integrity,
      };
      await saveRegistry(env, registry);

      // 2. 删除 Store 中的文件（模拟损坏）
      const platformDir = path.join(
        env.storeDir,
        'tiff',
        'eee1234567890123456789012345678901234567',
        'macOS'
      );
      await fs.unlink(path.join(platformDir, 'lib.a'));

      // 3. 运行 checkStoreIntegrity
      resetRegistry();
      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();

      // 4. 应报告平台目录损坏
      const tiffIssue = corrupted.find((item) => item.libName === 'tiff' && item.platform === 'macOS');
      expect(tiffIssue).toBeDefined();
      expect(tiffIssue!.reason).toContain('fileCount');
    });

    it('文件内容被篡改应报告 contentHash mismatch', async () => {
      env = await createTestEnv();

      // 1. 创建并设置完整性数据
      await createMockStoreDataV2(env, {
        libName: 'xml',
        commit: 'fff1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const storeMod = await import('../../src/core/store.js');
      const integrity = await storeMod.captureIntegrity(
        'xml',
        'fff1234567890123456789012345678901234567',
        'macOS'
      );

      const registry = await loadRegistry(env);
      const storeKey = 'xml:fff1234567890123456789012345678901234567:macOS';
      registry.stores[storeKey] = {
        ...registry.stores[storeKey],
        ...integrity,
      };
      await saveRegistry(env, registry);

      // 2. 修改文件内容（但不改变文件数量）
      const platformDir = path.join(
        env.storeDir,
        'xml',
        'fff1234567890123456789012345678901234567',
        'macOS'
      );
      // 用相同长度的内容覆盖（保持 size 一致，但 hash 不同）
      const originalContent = await fs.readFile(path.join(platformDir, 'lib.a'), 'utf-8');
      await fs.writeFile(
        path.join(platformDir, 'lib.a'),
        'X'.repeat(originalContent.length),
        'utf-8'
      );

      // 3. 运行 checkStoreIntegrity
      resetRegistry();
      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();

      // 4. 应报告 contentHash mismatch（fileCount 和 size 一致但内容变了）
      const xmlIssue = corrupted.find((item) => item.libName === 'xml' && item.platform === 'macOS');
      expect(xmlIssue).toBeDefined();
      expect(xmlIssue!.reason).toContain('contentHash');
    });
  });

  // ============ S-6: fixCorruptedStores ============

  describe('S-6: fixCorruptedStores 修复损坏', () => {
    it('共享内容损坏时保留引用项目及同一提交的所有平台，交给 link 修复', async () => {
      env = await createTestEnv();
      const libName = 'libReferenced';
      const commit = 'acfeff2012345678901234567890123456789012';
      await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS', 'wasm'] });
      await createProjectConfig(env, [{ libName, commit }]);
      await runCommand('link', { platform: ['macOS'] }, env);
      const root = path.join(env.storeDir, libName, commit);
      await fs.writeFile(path.join(root, '_shared', 'common.h'), 'broken');
      const { checkStoreIntegrity, fixCorruptedStores } = await import('../../src/commands/check.js');
      const issues = await checkStoreIntegrity();
      expect(issues).toContainEqual(expect.objectContaining({ libName, platform: '_shared' }));
      const warnings = vi.spyOn(logger, 'warn');
      await fixCorruptedStores(issues);
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining('运行 td link 修复缓存'));
      await fs.access(path.join(env.projectDir, '3rdparty', libName, 'macOS', 'lib.a'));
      await fs.access(path.join(root, 'wasm', 'lib.a'));
      await fs.access(path.join(root, '_shared', 'common.h'));
    });

    it('应清除损坏的 Store 目录和 Registry 记录', async () => {
      env = await createTestEnv();

      // 1. 创建 Store 数据
      await createMockStoreDataV2(env, {
        libName: 'bz2',
        commit: 'ggg1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      // 确认 Store 目录存在
      const platformDir = path.join(
        env.storeDir,
        'bz2',
        'ggg1234567890123456789012345678901234567',
        'macOS'
      );
      const existsBefore = await fs.access(platformDir).then(() => true).catch(() => false);
      expect(existsBefore).toBe(true);

      // 2. 真实破坏 Store，并使用完整性检查产生当前修复目标
      await fs.writeFile(path.join(platformDir, 'unexpected.bin'), 'corrupted');
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const { checkStoreIntegrity, fixCorruptedStores } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();
      const bz2Issue = corrupted.find(
        (item) => item.libName === 'bz2' && item.platform === 'macOS'
      );
      expect(bz2Issue).toBeDefined();
      await fixCorruptedStores([bz2Issue!]);

      // 3. 验证：Store 目录被清除
      const existsAfter = await fs.access(platformDir).then(() => true).catch(() => false);
      expect(existsAfter).toBe(false);

      // 4. 验证：Registry 中记录被删除
      const entry = await getStoreEntry(
        env,
        'bz2',
        'ggg1234567890123456789012345678901234567',
        'macOS'
      );
      expect(entry).toBeUndefined();
    });
  });

  // ============ S-7: 混合场景 ============

  describe('S-7: 新旧数据混合场景', () => {
    it('多个库中缺记录和损坏的都被标记，正常数据不受影响', async () => {
      env = await createTestEnv();

      // 1. 创建 3 个库
      // 库 A: 旧版无 fileCount
      await createMockStoreDataV2(env, {
        libName: 'libA',
        commit: 'hhh1234567890123456789012345678901234567',
        platforms: ['macOS'],
        includeIntegrity: false,
      });

      // 库 B: 有 fileCount 且完好
      await createMockStoreDataV2(env, {
        libName: 'libB',
        commit: 'iii1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      // 库 C: 有 fileCount 但被损坏
      await createMockStoreDataV2(env, {
        libName: 'libC',
        commit: 'jjj1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      // 2. 给 B 和 C 设置正确的完整性数据
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const storeMod = await import('../../src/core/store.js');

      const integrityB = await storeMod.captureIntegrity(
        'libB',
        'iii1234567890123456789012345678901234567',
        'macOS'
      );
      const integrityC = await storeMod.captureIntegrity(
        'libC',
        'jjj1234567890123456789012345678901234567',
        'macOS'
      );

      const registry = await loadRegistry(env);
      registry.stores['libB:iii1234567890123456789012345678901234567:macOS'] = {
        ...registry.stores['libB:iii1234567890123456789012345678901234567:macOS'],
        ...integrityB,
      };
      registry.stores['libC:jjj1234567890123456789012345678901234567:macOS'] = {
        ...registry.stores['libC:jjj1234567890123456789012345678901234567:macOS'],
        ...integrityC,
      };
      await saveRegistry(env, registry);

      // 3. 损坏库 C 的文件
      const libCDir = path.join(
        env.storeDir,
        'libC',
        'jjj1234567890123456789012345678901234567',
        'macOS'
      );
      await fs.unlink(path.join(libCDir, 'lib.a'));

      // 4. 运行完整健康检查
      resetRegistry();
      const { coordinateCheckCollection } = await import('../../src/core/check/coordinator.js');
      const result = await coordinateCheckCollection({ integrity: true, readOnly: true });
      const corrupted = result.integrity.corruptedStores;

      // 5. 验证：A 独立报告为 v1，C 被报告损坏
      expect(result.integrity.legacyIntegrityStores.some(
        (item) => item.libName === 'libA' && item.platform === 'macOS'
      )).toBe(true);
      expect(corrupted.some((item) => item.libName === 'libC' && item.platform === 'macOS')).toBe(true);
      expect(corrupted.some((item) => item.libName === 'libA')).toBe(false);

      // 6. 验证：A 没有被回填为可信记录
      const updatedEntry = await getStoreEntry(
        env,
        'libA',
        'hhh1234567890123456789012345678901234567',
        'macOS'
      );
      expect(updatedEntry!.fileCount).toBeUndefined();
      expect(updatedEntry!.contentHash).toBeUndefined();

      // 7. 验证：B 不受影响
      const entryB = await getStoreEntry(
        env,
        'libB',
        'iii1234567890123456789012345678901234567',
        'macOS'
      );
      expect(entryB!.fileCount).toBe(integrityB.fileCount);
      expect(entryB!.contentHash).toBe(integrityB.contentHash);
    });
  });

  // ============ S-8: quickVerify vs fullVerify 行为差异 ============

  describe('S-8: quickVerify 和 fullVerify 行为验证', () => {
    it('link 遇到纯空间占用变化时应保留缓存且不重新下载', async () => {
      env = await createTestEnv();
      const libName = 'allocated-size-change';
      const commit = 'size1234567890123456789012345678901234567';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        includeIntegrity: true,
      });
      await createProjectConfig(env, [{ libName, commit }]);

      const registry = await loadRegistry(env);
      const storeKey = `${libName}:${commit}:macOS`;
      const recordedSize = Number(registry.stores[storeKey].size);
      registry.stores[storeKey] = {
        ...registry.stores[storeKey],
        size: recordedSize + 64 * 1024 * 1024,
      };
      await saveRegistry(env, registry);

      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      const warningSpy = vi.spyOn(logger, 'warn');
      const debugSpy = vi.spyOn(logger, 'debug');

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      await expect(
        fs.access(path.join(env.storeDir, libName, commit, 'macOS', 'lib.a'))
      ).resolves.toBeUndefined();
      expect(
        warningSpy.mock.calls.some(([message]) => String(message).includes('完整性校验失败'))
      ).toBe(false);
      expect(
        debugSpy.mock.calls.some(([message]) => {
          const text = String(message);
          return (
            text.includes('[link-integrity] 检查结束:') &&
            text.includes(`lib=${libName}`) &&
            text.includes('stage=top-level-existing') &&
            text.includes('result=valid, action=keep')
          );
        })
      ).toBe(true);
    });

    it('quickVerify 不检查 contentHash', async () => {
      env = await createTestEnv();

      // 创建 Store 数据
      await createMockStoreDataV2(env, {
        libName: 'quicktest',
        commit: 'kkk1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const storeMod = await import('../../src/core/store.js');
      const integrity = await storeMod.captureIntegrity(
        'quicktest',
        'kkk1234567890123456789012345678901234567',
        'macOS'
      );

      // 修改文件内容但不改变文件数量（保持 size 和 fileCount 相同）
      const platformDir = path.join(
        env.storeDir,
        'quicktest',
        'kkk1234567890123456789012345678901234567',
        'macOS'
      );
      const original = await fs.readFile(path.join(platformDir, 'lib.a'), 'utf-8');
      await fs.writeFile(path.join(platformDir, 'lib.a'), 'Z'.repeat(original.length));

      // quickVerify 应该通过（不检查 hash）
      const quickResult = await storeMod.quickVerify(
        'quicktest',
        'kkk1234567890123456789012345678901234567',
        'macOS',
        { size: integrity.size, fileCount: integrity.fileCount }
      );
      expect(quickResult.valid).toBe(true);

      // fullVerify 应该失败（检查 hash）
      const fullResult = await storeMod.fullVerify(
        'quicktest',
        'kkk1234567890123456789012345678901234567',
        'macOS',
        { size: integrity.size, fileCount: integrity.fileCount, contentHash: integrity.contentHash }
      );
      expect(fullResult.valid).toBe(false);
      expect(fullResult.reason).toContain('contentHash');
    });
  });

  // ============ S-9: Store 目录完全清空 ============

  describe('S-9: Store 平台目录完全清空', () => {
    it('所有文件被删除后 quickVerify 应检测到 fileCount=0', async () => {
      env = await createTestEnv();

      await createMockStoreDataV2(env, {
        libName: 'empty',
        commit: 'lll1234567890123456789012345678901234567',
        platforms: ['macOS'],
      });

      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const storeMod = await import('../../src/core/store.js');
      const integrity = await storeMod.captureIntegrity(
        'empty',
        'lll1234567890123456789012345678901234567',
        'macOS'
      );

      // 删除所有平台文件
      const platformDir = path.join(
        env.storeDir,
        'empty',
        'lll1234567890123456789012345678901234567',
        'macOS'
      );
      const files = await fs.readdir(platformDir);
      for (const file of files) {
        await fs.unlink(path.join(platformDir, file));
      }

      // quickVerify 应失败
      const result = await storeMod.quickVerify(
        'empty',
        'lll1234567890123456789012345678901234567',
        'macOS',
        { size: integrity.size, fileCount: integrity.fileCount }
      );
      expect(result.valid).toBe(false);
      expect(result.reason).toContain('fileCount');
    });
  });
});
