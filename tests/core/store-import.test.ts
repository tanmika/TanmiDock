import { describe, it } from 'vitest';
import {
  fs,
  os,
  path,
  expect,
  vi,
  StoreImportService,
  StoreImportJournal,
  TestRegistry,
  roots,
  createContext,
  writePlatform,
  writeGeneralWithNestedPlatform,
  expectNestedImportAbsent,
  seedLegacyEntry,
} from './store-import-test-fixture.js';
import type {
  RegistryManager,
} from './store-import-test-fixture.js';

describe('StoreImportService', () => {
  it('同一库版本的重复升级在进程内串行执行', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    await writePlatform(context.sourcePath, 'new-content');
    const options = {
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local' as const,
    };

    await expect(Promise.all([
      context.service.importLibrary(options),
      context.service.importLibrary(options),
    ])).resolves.toHaveLength(2);
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBe(2);
  });

  it('交叉嵌套的并行导入不会形成跨库等待环', async () => {
    const context = await createContext();
    const sourceA = context.sourcePath;
    const sourceB = path.join(context.root, 'source', 'libB');
    const commitA = 'aaaaaaaa';
    const commitB = 'bbbbbbbb';
    await Promise.all([
      writePlatform(sourceA, 'content-a'),
      writePlatform(sourceB, 'content-b'),
    ]);

    const nestedB = path.join(sourceA, 'dependencies', 'libB');
    const nestedA = path.join(sourceB, 'dependencies', 'libA');
    await Promise.all([
      fs.mkdir(path.join(nestedB, '.git'), { recursive: true }),
      fs.mkdir(path.join(nestedA, '.git'), { recursive: true }),
      writePlatform(nestedB, 'content-b'),
      writePlatform(nestedA, 'content-a'),
    ]);
    await Promise.all([
      fs.writeFile(path.join(nestedB, '.git', 'commit_hash'), commitB),
      fs.writeFile(path.join(nestedA, '.git', 'commit_hash'), commitA),
    ]);

    const [resultA, resultB] = await Promise.all([
      context.service.importLibrary({
        libDir: sourceA,
        libName: 'libA',
        commit: commitA,
        platforms: ['macOS'],
        sourceKind: 'local',
      }),
      context.service.importLibrary({
        libDir: sourceB,
        libName: 'libB',
        commit: commitB,
        platforms: ['macOS'],
        sourceKind: 'local',
      }),
    ]);

    expect(resultA.nestedLibraries).toContainEqual(
      expect.objectContaining({ libName: 'libB', commit: commitB })
    );
    expect(resultB.nestedLibraries).toContainEqual(
      expect.objectContaining({ libName: 'libA', commit: commitA })
    );
    expect(context.registry.stores.get(`libA:${commitA}:macOS`)?.integrityVersion).toBe(2);
    expect(context.registry.stores.get(`libB:${commitB}:macOS`)?.integrityVersion).toBe(2);
  });

  it('General 导入与平台导入使用相同的嵌套依赖处理和结果返回', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    const result = await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
    });

    expect(result.nestedLibraries).toEqual([{
      libName: 'nestedLib',
      commit: nestedCommit,
      platforms: ['macOS'],
      isGeneral: false,
      size: expect.any(Number),
    }]);
    expect(context.registry.stores.get('libA:commitA:general')?.integrityVersion).toBe(2);
    expect(context.registry.stores.get(`nestedLib:${nestedCommit}:macOS`)?.integrityVersion).toBe(2);
  });

  it('General 父库存在未知完整性版本时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await seedLegacyEntry(context, 'general', 'protected-parent', { integrityVersion: 99 });

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
    })).rejects.toThrow('general=v99');

    await expectNestedImportAbsent(context, nestedCommit);
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'), 'utf8')
    ).resolves.toBe('protected-parent');
  });

  it('General 父库已有平台登记时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await seedLegacyEntry(context, 'macOS', 'platform-parent', { integrityVersion: 2 });

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
    })).rejects.toThrow('Store 已登记平台内容');

    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('General 父库替换目标不合法时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      replaceIntegrityTargets: ['macOS'],
    })).rejects.toThrow('General Store 替换目标不属于本次导入');

    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('General 父库关闭更新权限仍请求替换时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
      replaceIntegrityTargets: ['general'],
    })).rejects.toThrow('下载更新权限关闭时不能替换 General 完整性目标');

    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('General 父库历史内容不可用且更新关闭时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await seedLegacyEntry(context, 'general', 'legacy-parent');
    await fs.rm(path.join(context.storePath, 'libA', 'commitA', '_shared'), {
      recursive: true,
      force: true,
    });

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow('历史 General 内容缺失或为空');

    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('General 嵌套导入期间父库状态变化时由队列内预检停止父库写入', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    const mergeImportedStores = context.registry.mergeImportedStoresAtomically.bind(
      context.registry
    );
    vi.spyOn(context.registry, 'mergeImportedStoresAtomically').mockImplementation(
      async (entries, libraries, removeStoreKeys) => {
        await mergeImportedStores(entries, libraries, removeStoreKeys);
        const nestedEntry = entries.find(
          (entry) => entry.libName === 'nestedLib' && entry.commit === nestedCommit
        );
        if (nestedEntry) {
          context.registry.stores.set('libA:commitA:macOS', {
            ...structuredClone(nestedEntry),
            libName: 'libA',
            commit: 'commitA',
            platform: 'macOS',
          });
        }
      }
    );

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
    })).rejects.toThrow('Store 已登记平台内容');

    expect(context.registry.stores.get(`nestedLib:${nestedCommit}:macOS`)).toBeDefined();
    expect(context.registry.libraries.get(`nestedLib:${nestedCommit}`)).toBeDefined();
    expect(context.registry.stores.has('libA:commitA:general')).toBe(false);
    expect(context.registry.libraries.has('libA:commitA')).toBe(false);
    await expect(
      fs.access(path.join(context.storePath, 'libA', 'commitA', '_shared'))
    ).rejects.toThrow();
  });

  it('平台嵌套导入期间父库状态变化时由队列内预检停止父库写入', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'parent-platform');
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await fs.rm(path.join(context.sourcePath, 'general.txt'));
    const mergeImportedStores = context.registry.mergeImportedStoresAtomically.bind(
      context.registry
    );
    vi.spyOn(context.registry, 'mergeImportedStoresAtomically').mockImplementation(
      async (entries, libraries, removeStoreKeys) => {
        await mergeImportedStores(entries, libraries, removeStoreKeys);
        const nestedEntry = entries.find(
          (entry) => entry.libName === 'nestedLib' && entry.commit === nestedCommit
        );
        if (nestedEntry) {
          context.registry.stores.set('libA:commitA:macOS', {
            ...structuredClone(nestedEntry),
            libName: 'libA',
            commit: 'commitA',
            platform: 'macOS',
            integrityVersion: 999,
          });
        }
      }
    );

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
    })).rejects.toThrow('存在未知完整性版本');

    expect(context.registry.stores.get(`nestedLib:${nestedCommit}:macOS`)).toBeDefined();
    expect(context.registry.libraries.get(`nestedLib:${nestedCommit}`)).toBeDefined();
    expect(context.registry.libraries.has('libA:commitA')).toBe(false);
    await expect(
      fs.access(path.join(context.storePath, 'libA', 'commitA', 'macOS'))
    ).rejects.toThrow();
  });

  it('嵌套依赖声明父库同一版本时在进入串行队列前停止', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'parent-content');
    const nested = path.join(context.sourcePath, 'dependencies', 'libA');
    await fs.mkdir(path.join(nested, '.git'), { recursive: true });
    await fs.writeFile(path.join(nested, '.git', 'commit_hash'), 'aaaaaaaa');
    await fs.mkdir(path.join(nested, 'macOS'), { recursive: true });
    await fs.writeFile(path.join(nested, 'macOS', 'lib.a'), 'nested-content');

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'aaaaaaaa',
      platforms: ['macOS'],
      sourceKind: 'local',
    })).rejects.toThrow('Store 嵌套依赖形成循环');

    expect(context.registry.stores.size).toBe(0);
  });

  it('关闭 v1 更新权限时复用分支仍会识别嵌套循环', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-parent');
    const commit = 'aaaaaaaa';
    const legacyEntry = context.registry.stores.get('libA:commitA:macOS')!;
    context.registry.stores.delete('libA:commitA:macOS');
    context.registry.stores.set(`libA:${commit}:macOS`, { ...legacyEntry, commit });
    await fs.rename(
      path.join(context.storePath, 'libA', 'commitA'),
      path.join(context.storePath, 'libA', commit)
    );
    await writePlatform(context.sourcePath, 'parent-content');
    const nested = path.join(context.sourcePath, 'dependencies', 'libA');
    await fs.mkdir(path.join(nested, '.git'), { recursive: true });
    await fs.writeFile(path.join(nested, '.git', 'commit_hash'), commit);

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow('Store 嵌套依赖形成循环');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-parent');
    expect(context.registry.stores.get(`libA:${commit}:macOS`)?.integrityVersion).toBeUndefined();
  });

  it('关闭 v1 更新权限时递归导入复用已有嵌套缓存', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'parent-content');
    const nestedSource = path.join(context.sourcePath, 'dependencies', 'nestedLib');
    await fs.mkdir(path.join(nestedSource, '.git'), { recursive: true });
    const nestedCommit = 'bbbbbbbb';
    await fs.writeFile(path.join(nestedSource, '.git', 'commit_hash'), nestedCommit);
    await fs.mkdir(path.join(nestedSource, 'macOS'), { recursive: true });
    await fs.writeFile(path.join(nestedSource, 'macOS', 'lib.a'), 'new-nested');
    const nestedStorePath = path.join(
      context.storePath,
      'nestedLib',
      nestedCommit,
      'macOS'
    );
    await fs.mkdir(nestedStorePath, { recursive: true });
    await fs.writeFile(path.join(nestedStorePath, 'old.txt'), 'old-nested');
    context.registry.stores.set(`nestedLib:${nestedCommit}:macOS`, {
      libName: 'nestedLib',
      commit: nestedCommit,
      platform: 'macOS',
      branch: 'main',
      url: '',
      size: 1,
      fileCount: 1,
      contentHash: 'legacy-v1-hash',
      usedBy: [],
      createdAt: '2025-01-01T00:00:00.000Z',
      lastAccess: '2025-01-02T00:00:00.000Z',
    });

    const result = await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result.nestedLibraries).toEqual([{
      libName: 'nestedLib',
      commit: nestedCommit,
      platforms: ['macOS'],
      isGeneral: false,
      size: 1,
    }]);
    await expect(fs.readFile(path.join(nestedStorePath, 'old.txt'), 'utf8'))
      .resolves.toBe('old-nested');
    await expect(fs.access(path.join(nestedStorePath, 'lib.a'))).rejects.toThrow();
    expect(context.registry.stores.get(`nestedLib:${nestedCommit}:macOS`)?.integrityVersion)
      .toBeUndefined();
  });

  it('关闭 v1 更新权限时本地复用不报告物理缺失的平台', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { size: 11 });
    await fs.rm(
      path.join(context.storePath, 'libA', 'commitA', 'macOS'),
      { recursive: true, force: true }
    );

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result).toMatchObject({ isGeneral: false, platforms: [], size: 0 });
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      size: 11,
      contentHash: 'legacy-v1-hash',
    });
  });

  it('关闭 v1 更新权限时本地复用不报告物理缺失的 General', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { size: 13 });
    await fs.rm(
      path.join(context.storePath, 'libA', 'commitA', '_shared'),
      { recursive: true, force: true }
    );

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result).toMatchObject({ isGeneral: false, platforms: [], size: 0 });
    expect(context.registry.stores.get('libA:commitA:general')).toMatchObject({
      size: 13,
      contentHash: 'legacy-v1-hash',
    });
  });

  it.each([
    ['macOS', false],
    ['macOS', true],
    ['general', false],
    ['general', true],
  ] as const)('关闭 v1 更新权限时本地复用不报告空内容: platform=%s, hidden=%s', async (platform, hidden) => {
    const context = await createContext();
    await seedLegacyEntry(context, platform, 'old-content', { size: 19 });
    const contentPath = path.join(
      context.storePath,
      'libA',
      'commitA',
      platform === 'general' ? '_shared' : platform
    );
    await fs.rm(path.join(contentPath, 'old.txt'));
    if (hidden) await fs.writeFile(path.join(contentPath, '.DS_Store'), 'hidden');

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result).toMatchObject({ isGeneral: false, platforms: [], size: 0 });
    expect(context.registry.stores.get(`libA:commitA:${platform}`)).toMatchObject({
      size: 19,
      contentHash: 'legacy-v1-hash',
    });
  });

  it.each([
    ['悬空符号链接', 'dangling'],
    ['指向 Store 外部的符号链接', 'external'],
    ['普通文件', 'file'],
  ] as const)('关闭 v1 更新权限时拒绝复用%s平台目标', async (_label, targetKind) => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { size: 11 });
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    await fs.rm(targetPath, { recursive: true, force: true });

    if (targetKind === 'file') {
      await fs.writeFile(targetPath, 'not-a-directory');
    } else {
      const linkTarget = targetKind === 'dangling'
        ? path.join(context.root, 'missing-target')
        : path.join(context.root, 'outside-target');
      if (targetKind === 'external') {
        await fs.mkdir(linkTarget, { recursive: true });
        await fs.writeFile(path.join(linkTarget, 'outside.txt'), 'outside');
      }
      await fs.symlink(linkTarget, targetPath);
    }

    await expect(context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow(/Store 写入父级(包含符号链接|不是目录)/);

    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      size: 11,
      contentHash: 'legacy-v1-hash',
    });
    if (targetKind === 'external') {
      await expect(fs.readFile(path.join(context.root, 'outside-target', 'outside.txt'), 'utf8'))
        .resolves.toBe('outside');
    }
  });

  it('关闭 v1 更新权限时平台库返回容量不重复计算 shared', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { size: 17 });
    await seedLegacyEntry(context, '_shared', 'old-shared', { size: 23 });

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result).toMatchObject({ isGeneral: false, platforms: ['macOS'], size: 17 });
  });

  it('关闭 v1 更新权限时本地导入保留历史平台并导入新增平台', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    await writePlatform(context.sourcePath, 'new-mac');
    await fs.mkdir(path.join(context.sourcePath, 'iOS'), { recursive: true });
    await fs.writeFile(path.join(context.sourcePath, 'iOS', 'lib.a'), 'new-ios');

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect([...result.platforms].sort()).toEqual(['iOS', 'macOS']);
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-mac');
    await expect(fs.access(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a')
    )).rejects.toThrow();
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'iOS', 'lib.a'),
      'utf8'
    )).resolves.toBe('new-ios');
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:iOS')?.integrityVersion).toBe(2);
  });

  it('本地导入在 v1 与未知版本并存时保护整个库版本', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    await seedLegacyEntry(context, 'iOS', 'future-ios', { integrityVersion: 99 });
    await writePlatform(context.sourcePath, 'new-mac');

    await expect(context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow('iOS=v99');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-mac');
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:iOS')?.integrityVersion).toBe(99);
  });

  it('General 转平台时原子移除无引用 general 登记', async () => {
    const context = await createContext();
    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'common.txt'), 'shared-data', 'utf-8');
    await writePlatform(context.sourcePath);
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'shared-data', 'utf-8');
    context.registry.stores.set('libA:commitA:general', {
      libName: 'libA',
      commit: 'commitA',
      platform: 'general',
      branch: 'main',
      url: '',
      size: 11,
      usedBy: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      lastAccess: '2026-01-01T00:00:00.000Z',
    });

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    expect(context.registry.stores.has('libA:commitA:general')).toBe(false);
    expect(context.registry.stores.has('libA:commitA:_shared')).toBe(true);
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(true);
    expect(context.registry.libraries.get('libA:commitA')).toMatchObject({
      platforms: ['macOS'],
      isGeneral: false,
    });
  });

  it('读取来源前拒绝越出 Store 的身份和未知平台', async () => {
    const context = await createContext();
    const readdirSpy = vi.spyOn(fs, 'readdir');

    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: '../outside',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('目标版本目录超出 Store');
    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: '../outside',
        platforms: ['macOS'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('commit 必须是单个路径段');
    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['../outside'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('未知平台');

    expect(readdirSpy).not.toHaveBeenCalledWith(context.sourcePath, { withFileTypes: true });
    await expect(fs.access(path.join(context.root, 'outside'))).rejects.toThrow();
    expect(await StoreImportJournal.listPending(context.journalDir)).toEqual([]);
  });

  it('允许位于 Store 内的多层库名', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'nested-library-data');

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'group/libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    await expect(
      fs.readFile(
        path.join(context.storePath, 'group', 'libA', 'commitA', 'macOS', 'lib.a'),
        'utf-8'
      )
    ).resolves.toBe('nested-library-data');
    expect(context.registry.stores.has('group/libA:commitA:macOS')).toBe(true);
  });

  it('允许 Store 配置目录本身是符号链接', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-store-import-symlink-root-'));
    roots.push(root);
    const physicalStore = path.join(root, 'physical-store');
    const linkedStore = path.join(root, 'linked-store');
    const sourcePath = path.join(root, 'source');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(physicalStore, { recursive: true });
    await fs.mkdir(sourcePath, { recursive: true });
    await fs.symlink(physicalStore, linkedStore, 'dir');
    await writePlatform(sourcePath, 'through-store-link');
    const registry = new TestRegistry();
    const service = new StoreImportService(registry as unknown as RegistryManager, linkedStore, {
      journalDir,
    });

    await service.importLibrary({
      libDir: sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    await expect(
      fs.readFile(path.join(physicalStore, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf-8')
    ).resolves.toBe('through-store-link');
    expect(registry.stores.has('libA:commitA:macOS')).toBe(true);
  });

  it.each(['commit', '_shared', 'platform', 'staging'])(
    '拒绝通过 Store 内 %s 符号链接祖先写到外部',
    async (symlinkKind) => {
      const context = await createContext();
      const externalPath = path.join(context.root, `external-${symlinkKind}`);
      const commitRoot = path.join(context.storePath, 'libA', 'commitA');
      await fs.mkdir(externalPath, { recursive: true });

      if (symlinkKind === 'staging') {
        const stagingRoot = path.join(commitRoot, '.tanmi-dock-import-staging-link');
        await fs.mkdir(commitRoot, { recursive: true });
        const journal = await StoreImportJournal.create(
          {
            id: 'staging-link',
            libName: 'libA',
            commit: 'commitA',
            branch: '',
            url: '',
            sourceKind: 'local',
            sourcePath: context.sourcePath,
            storePath: context.storePath,
            stagingRoot,
            registryPlatforms: ['macOS'],
            removeStoreKeys: [],
            targets: [
              {
                kind: 'platform',
                platform: 'macOS',
                sourcePath: path.join(context.sourcePath, 'macOS'),
                stagingPath: path.join(stagingRoot, '0-macOS'),
                targetPath: path.join(commitRoot, 'macOS'),
                state: 'planned',
              },
            ],
          },
          context.journalDir
        );
        expect(journal.getData().phase).toBe('prepared');
        await fs.symlink(externalPath, stagingRoot, 'dir');
      } else {
        await writePlatform(context.sourcePath);
        if (symlinkKind === 'commit') {
          await fs.mkdir(path.dirname(commitRoot), { recursive: true });
          await fs.symlink(externalPath, commitRoot, 'dir');
        } else if (symlinkKind === '_shared') {
          await fs.mkdir(commitRoot, { recursive: true });
          await fs.symlink(externalPath, path.join(commitRoot, '_shared'), 'dir');
          await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'shared', 'utf-8');
        } else {
          await fs.mkdir(commitRoot, { recursive: true });
          await fs.writeFile(path.join(externalPath, 'lib.a'), 'library-data', 'utf-8');
          await fs.symlink(externalPath, path.join(commitRoot, 'macOS'), 'dir');
        }
      }

      const recover = symlinkKind === 'staging';
      const operation = recover
        ? StoreImportService.recoverPending(
            context.registry as unknown as RegistryManager,
            context.storePath,
            { journalDir: context.journalDir }
          )
        : context.service.importLibrary({
            libDir: context.sourcePath,
            libName: 'libA',
            commit: 'commitA',
            platforms: ['macOS'],
            sourceKind: 'local',
          });
      await expect(operation).rejects.toThrow('Store 写入父级包含符号链接');
      expect(await fs.readdir(externalPath)).toEqual(
        symlinkKind === 'platform' ? ['lib.a'] : []
      );
    }
  );

});
