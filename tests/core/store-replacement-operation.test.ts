import { describe, it } from 'vitest';
import { exchangeDirectories } from '../../src/utils/directory-exchange.js';
import * as platform from '../../src/core/platform.js';
import { StoreReplacementOperation } from '../../src/core/store-replacement-operation.js';
import { replacementEntryMatches } from '../../src/core/store-mutation-support.js';
import {
  fs,
  path,
  expect,
  vi,
  StoreImportService,
  StoreReplacementJournal,
  getDirectoryIntegrity,
  createContext,
  writePlatform,
  seedLegacyEntry,
  seedExcludedDependency,
  upgradeSeedToV2,
  createLibrarySnapshot,
  createPromotedReplacement,
} from './store-import-test-fixture.js';
import type {
  RegistryManager,
} from './store-import-test-fixture.js';

describe('StoreReplacementOperation', () => {
  it.skipIf(process.platform === 'win32')('共享目录替换及登记失败回滚期间，其他项目始终可以通过软链接读取文件', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old');
    await writePlatform(context.sourcePath, 'new');
    await fs.writeFile(path.join(context.sourcePath, 'macOS', 'old.txt'), 'new');
    const link = path.join(context.root, 'other-project');
    await fs.symlink(path.join(context.storePath, 'libA', 'commitA', 'macOS'), link);
    context.registry.failMerges = 1;

    const observed = new Set<string>();
    let reading = true;
    const reader = (async () => {
      while (reading) {
        observed.add(await fs.readFile(path.join(link, 'old.txt'), 'utf8'));
      }
    })().catch((err) => observed.add(err.code));
    try {
      await expect(context.service.importLibrary({
        libDir: context.sourcePath, libName: 'libA', commit: 'commitA',
        platforms: ['macOS'], sourceKind: 'download',
      })).rejects.toThrow('simulated registry failure');
    } finally {
      reading = false;
      await reader;
    }
    expect(observed).toEqual(new Set(['old', 'new']));
    expect(await fs.readFile(path.join(link, 'old.txt'), 'utf8')).toBe('old');
  });

  it.each(['direct', 'store-alias'])('平台缓存替换保留嵌套依赖 .git 链接（%s）', async (storeMode) => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform');
    await seedLegacyEntry(context, '_shared', 'old-shared');
    const nested = await seedExcludedDependency(context);
    const nestedEntry = structuredClone(context.registry.stores.get(nested.storeKey));
    const nestedIntegrity = await getDirectoryIntegrity(path.dirname(nested.targetPath));
    await writePlatform(context.sourcePath, 'new-platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');
    if (storeMode === 'store-alias') {
      const aliasPath = path.join(context.root, 'store-alias');
      await fs.symlink(context.storePath, aliasPath, process.platform === 'win32' ? 'junction' : 'dir');
      context.service = new StoreImportService(context.registry as unknown as RegistryManager, aliasPath, {
        journalDir: context.journalDir,
      });
    }

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
      excludeDeleteDirs: ['dependencies'],
    });

    expect((await fs.lstat(nested.linkPath)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(nested.linkPath)).toBe(await fs.realpath(nested.targetPath));
    expect(await getDirectoryIntegrity(path.dirname(nested.targetPath))).toEqual(nestedIntegrity);
    expect(context.registry.stores.get(nested.storeKey)).toEqual(nestedEntry);
    expect(context.registry.stores.get('libA:commitA:_shared')).toMatchObject({
      ...await getDirectoryIntegrity(path.join(context.storePath, 'libA', 'commitA', '_shared')),
      integrityVersion: 2,
    });
    await expect(fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf8'))
      .resolves.toBe('new-platform');
    expect((await fs.readdir(path.join(context.storePath, 'libA', 'commitA'))).sort())
      .toEqual(['_shared', 'macOS']);
  });

  it('跨库链接合并后 Registry 提交失败时恢复完整旧目录和登记', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-shared');
    const nested = await seedExcludedDependency(context);
    await upgradeSeedToV2(context, 'general');
    const oldEntries = structuredClone([...context.registry.stores]);
    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    const oldIntegrity = await getDirectoryIntegrity(sharedPath);
    const oldLink = await fs.readlink(nested.linkPath);
    await fs.writeFile(path.join(context.sourcePath, 'new.txt'), 'new-content');
    context.registry.failMerges = 1;

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
      excludeDeleteDirs: ['dependencies'],
      replaceIntegrityTargets: ['general'],
    })).rejects.toThrow('simulated registry failure');

    expect(await getDirectoryIntegrity(sharedPath)).toEqual(oldIntegrity);
    expect([...context.registry.stores]).toEqual(oldEntries);
    expect(await fs.readlink(nested.linkPath)).toBe(oldLink);
    expect(await fs.realpath(nested.linkPath)).toBe(await fs.realpath(nested.targetPath));
  });

  it('保留目录中的失效链接时自动丢弃失效链接并完成替换', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-shared');
    const nested = await seedExcludedDependency(context);
    await fs.rename(nested.targetPath, `${nested.targetPath}-moved`);
    await upgradeSeedToV2(context, 'general');
    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await fs.writeFile(path.join(context.sourcePath, 'new.txt'), 'new-content');

    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
      excludeDeleteDirs: ['dependencies'],
      replaceIntegrityTargets: ['general'],
    });

    await expect(fs.readFile(path.join(sharedPath, 'new.txt'), 'utf8')).resolves.toBe('new-content');
    await expect(fs.lstat(nested.linkPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(context.registry.stores.get('libA:commitA:general')).toMatchObject({
      integrityVersion: 2,
    });
  });

  it('shared 替换时保留缺失的 exclude_delete_dir，并更新其他内容', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-shared');
    await upgradeSeedToV2(context, 'general');
    const oldDependencies = path.join(context.storePath, 'libA', 'commitA', '_shared', 'dependencies');
    await fs.mkdir(oldDependencies, { recursive: true });
    await fs.writeFile(path.join(oldDependencies, 'nested.json'), 'keep-old');
    await fs.writeFile(path.join(oldDependencies, 'local-only.json'), 'keep-local');
    await fs.mkdir(path.join(context.sourcePath, 'dependencies'), { recursive: true });
    await fs.writeFile(path.join(context.sourcePath, 'dependencies', 'nested.json'), 'new-managed');
    await fs.writeFile(path.join(context.sourcePath, 'new.txt'), 'new-content');

    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
      excludeDeleteDirs: ['dependencies'],
      replaceIntegrityTargets: ['general'],
    });

    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await expect(fs.readFile(path.join(sharedPath, 'dependencies', 'nested.json'), 'utf8')).resolves.toBe('new-managed');
    await expect(fs.readFile(path.join(sharedPath, 'dependencies', 'local-only.json'), 'utf8')).resolves.toBe('keep-local');
    await expect(fs.readFile(path.join(sharedPath, 'new.txt'), 'utf8')).resolves.toBe('new-content');
    await expect(fs.readFile(path.join(sharedPath, 'old.txt'), 'utf8')).rejects.toThrow();
  });

  it('按使用替换当前平台并保留其他平台与登记元数据', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    await seedLegacyEntry(context, 'iOS', 'old-ios');
    await writePlatform(context.sourcePath, 'new-mac');

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    });

    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf8')
    ).resolves.toBe('new-mac');
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'iOS', 'old.txt'), 'utf8')
    ).resolves.toBe('old-ios');
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      integrityVersion: 2,
      usedBy: ['project-a'],
      createdAt: '2025-01-01T00:00:00.000Z',
      branch: 'legacy-branch',
    });
    expect(context.registry.stores.get('libA:commitA:iOS')?.integrityVersion).toBeUndefined();
    expect(context.registry.libraries.get('libA:commitA')?.size).toBe(
      context.registry.stores.get('libA:commitA:macOS')!.size +
      context.registry.stores.get('libA:commitA:iOS')!.size
    );
  });

  it('排除目录指向 Store 外部符号链接时拒绝替换', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-shared');
    const outside = path.join(context.root, 'outside-dependencies');
    await fs.mkdir(outside, { recursive: true });
    const oldDependencies = path.join(context.storePath, 'libA', 'commitA', '_shared', 'dependencies');
    await fs.symlink(outside, oldDependencies);
    await upgradeSeedToV2(context, 'general');
    await fs.writeFile(path.join(context.sourcePath, 'new.txt'), 'new-content');

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
      excludeDeleteDirs: ['dependencies'],
      replaceIntegrityTargets: ['general'],
    })).rejects.toThrow('符号链接越出 Store shared 目录');
  });

  it('无引用旧条目缺少 unlinkedAt 时日志快照与最终登记使用同一值', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { usedBy: [], unlinkedAt: undefined });
    await writePlatform(context.sourcePath, 'new-mac');
    const merge = context.registry.mergeImportedStoresAtomically.bind(context.registry);
    const mergeSpy = vi.spyOn(context.registry, 'mergeImportedStoresAtomically').mockImplementation(
      (entries, libraries, removeStoreKeys) => merge(entries, libraries, removeStoreKeys)
    );

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    });

    const journalSnapshot = mergeSpy.mock.calls[0][0][0];
    const registered = context.registry.stores.get('libA:commitA:macOS');
    expect(typeof journalSnapshot.unlinkedAt).toBe('number');
    expect(registered?.unlinkedAt).toBe(journalSnapshot.unlinkedAt);
    expect(registered && replacementEntryMatches(registered, journalSnapshot)).toBe(true);
  });

  it('显式 v1 记录按历史记录升级为 v2', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { integrityVersion: 1 });
    await writePlatform(context.sourcePath, 'new-mac');

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    });

    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBe(2);
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf8')
    ).resolves.toBe('new-mac');
  });

  it('关闭 v1 更新权限时保留历史平台和 shared，仅导入缺失平台', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    await seedLegacyEntry(context, '_shared', 'old-shared');
    await writePlatform(context.sourcePath, 'new-mac');
    const iosPath = path.join(context.sourcePath, 'iOS');
    await fs.mkdir(iosPath, { recursive: true });
    await fs.writeFile(path.join(iosPath, 'lib.a'), 'new-ios');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS', 'iOS'],
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'), 'utf8')
    ).resolves.toBe('old-mac');
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'), 'utf8')
    ).resolves.toBe('old-shared');
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'iOS', 'lib.a'), 'utf8')
    ).resolves.toBe('new-ios');
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:_shared')?.integrityVersion).toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:iOS')?.integrityVersion).toBe(2);
  });

  it('关闭 v1 更新权限时历史平台目录缺失也不提升新内容', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    await fs.rm(targetPath, { recursive: true, force: true });
    await writePlatform(context.sourcePath, 'new-mac');

    const result = await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    await expect(fs.access(targetPath)).rejects.toThrow();
    expect(result.platformPaths).toEqual({});
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      contentHash: 'legacy-v1-hash',
      usedBy: ['project-a'],
    });
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
  });

  it('关闭 v1 更新权限时复用历史 General 内容', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general');
    await fs.writeFile(path.join(context.sourcePath, 'new.txt'), 'new-general');

    const result = await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result.added).toBe(false);
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'), 'utf8')
    ).resolves.toBe('old-general');
    await expect(
      fs.access(path.join(context.storePath, 'libA', 'commitA', '_shared', 'new.txt'))
    ).rejects.toThrow();
    expect(context.registry.stores.get('libA:commitA:general')?.integrityVersion).toBeUndefined();
  });

  it('关闭 v1 更新权限时拒绝把缺失的历史 General 内容报告为可用', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general');
    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await fs.rm(sharedPath, { recursive: true, force: true });

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow('历史 General 内容缺失或为空且更新权限关闭');

    expect(context.registry.stores.get('libA:commitA:general')?.integrityVersion).toBeUndefined();
    await expect(fs.access(sharedPath)).rejects.toThrow();
  });

  it.each([
    ['空目录', false],
    ['仅含隐藏文件的目录', true],
  ] as const)('关闭 v1 更新权限时拒绝把%s General 内容报告为可用', async (_label, hidden) => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general');
    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await fs.rm(path.join(sharedPath, 'old.txt'));
    if (hidden) await fs.writeFile(path.join(sharedPath, '.DS_Store'), 'hidden');

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow('历史 General 内容缺失或为空');

    expect(context.registry.stores.get('libA:commitA:general')?.integrityVersion).toBeUndefined();
  });

  it('显式 v1 General 记录按历史记录升级为 v2', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { integrityVersion: 1 });
    await fs.writeFile(path.join(context.sourcePath, 'new.txt'), 'new-general');

    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
    });

    expect(context.registry.stores.get('libA:commitA:general')?.integrityVersion).toBe(2);
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'new.txt'), 'utf8')
    ).resolves.toBe('new-general');
  });

  it('完整替换 shared 内容且不保留旧文件', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, '_shared', 'obsolete');
    await writePlatform(context.sourcePath, 'platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'fresh');

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    });

    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await expect(fs.readFile(path.join(sharedPath, 'common.txt'), 'utf8')).resolves.toBe('fresh');
    await expect(fs.access(path.join(sharedPath, 'old.txt'))).rejects.toThrow();
    expect(context.registry.stores.get('libA:commitA:_shared')?.integrityVersion).toBe(2);
    const commitEntries = await fs.readdir(path.dirname(sharedPath));
    expect(commitEntries.some((entry) => entry.includes('replacement') || entry.includes('backup')))
      .toBe(false);
  });

  it('其他平台使用未知完整性版本时保护整个版本及 shared 内容', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    await seedLegacyEntry(context, 'iOS', 'old-ios', { integrityVersion: 99 });
    await seedLegacyEntry(context, '_shared', 'old-shared');
    await writePlatform(context.sourcePath, 'new-mac');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    })).rejects.toThrow('iOS=v99');

    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'), 'utf8')
    ).resolves.toBe('old-shared');
    expect(context.registry.stores.get('libA:commitA:_shared')?.integrityVersion).toBeUndefined();
  });

  it.each(['本机', 'Windows'])('%s Registry 保存失败时恢复旧内容和旧完整性记录', async (host) => {
    if (host === 'Windows') vi.spyOn(platform, 'isWindows').mockReturnValue(true);
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    await writePlatform(context.sourcePath, 'new-content');
    context.registry.failMerges = 1;

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    })).rejects.toThrow('simulated registry failure');

    const platformPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    await expect(fs.readFile(path.join(platformPath, 'old.txt'), 'utf8')).resolves.toBe('old-content');
    await expect(fs.access(path.join(platformPath, 'lib.a'))).rejects.toThrow();
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      contentHash: 'legacy-v1-hash',
      usedBy: ['project-a'],
    });
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
  });

  it('v2 当前平台与 shared 替换失败时恢复原内容并保留其他平台', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    await seedLegacyEntry(context, 'iOS', 'old-ios');
    await seedLegacyEntry(context, '_shared', 'old-shared');
    await upgradeSeedToV2(context, 'macOS');
    await upgradeSeedToV2(context, 'iOS');
    await upgradeSeedToV2(context, '_shared');
    context.registry.libraries.set('libA:commitA', createLibrarySnapshot(3, {
      platforms: ['macOS', 'iOS'],
    }));
    const macEntryBefore = structuredClone(context.registry.stores.get('libA:commitA:macOS'));
    const iOSEntryBefore = structuredClone(context.registry.stores.get('libA:commitA:iOS'));
    const sharedEntryBefore = structuredClone(context.registry.stores.get('libA:commitA:_shared'));
    await writePlatform(context.sourcePath, 'new-mac');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');
    context.registry.failMerges = 1;

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
      replaceIntegrityTargets: ['macOS', '_shared'],
    })).rejects.toThrow('simulated registry failure');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-mac');
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-shared');
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'iOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-ios');
    expect(context.registry.stores.get('libA:commitA:macOS')).toEqual(macEntryBefore);
    expect(context.registry.stores.get('libA:commitA:iOS')).toEqual(iOSEntryBefore);
    expect(context.registry.stores.get('libA:commitA:_shared')).toEqual(sharedEntryBefore);
  });

  it('同批缺失平台登记失败时尚未替换原有 v1 平台', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    await writePlatform(context.sourcePath, 'new-mac');
    await fs.mkdir(path.join(context.sourcePath, 'iOS'), { recursive: true });
    await fs.writeFile(path.join(context.sourcePath, 'iOS', 'lib.a'), 'new-ios');
    const originalMerge = context.registry.mergeImportedStoresAtomically.bind(context.registry);
    vi.spyOn(context.registry, 'mergeImportedStoresAtomically').mockImplementation(
      async (entries, libraries, removeStoreKeys) => {
        if (entries.some((entry) => entry.platform === 'iOS')) {
          throw new Error('simulated missing platform registry failure');
        }
        return originalMerge(entries, libraries, removeStoreKeys);
      }
    );

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS', 'iOS'],
      sourceKind: 'download',
    })).rejects.toThrow('simulated missing platform registry failure');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-content');
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
  });

  it('替换暂存内容与下载来源不一致时保留旧缓存', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    await writePlatform(context.sourcePath, 'new-content');
    const originalCopyFile = fs.copyFile.bind(fs);
    vi.spyOn(fs, 'copyFile').mockImplementation(async (source, target, mode) => {
      if (
        String(source).endsWith(path.join('macOS', 'lib.a')) &&
        String(target).includes('.tanmi-dock-replacement-')
      ) {
        await fs.writeFile(target, 'bad-content');
        return;
      }
      return originalCopyFile(source, target, mode);
    });

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    })).rejects.toThrow('暂存内容与来源不一致');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-content');
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
  });

  it('替换前旧目标发生变化时停止并保留变化后的旧目录', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    await writePlatform(context.sourcePath, 'new-content');
    const oldFile = path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt');
    const originalUpdatePhase = StoreReplacementJournal.prototype.updatePhase;
    vi.spyOn(StoreReplacementJournal.prototype, 'updatePhase').mockImplementation(
      async function (this: StoreReplacementJournal, phase) {
        await originalUpdatePhase.call(this, phase);
        if (phase === 'replacing') await fs.writeFile(oldFile, 'changed-old');
      }
    );

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    })).rejects.toThrow('替换前旧目标发生变化');

    await expect(fs.readFile(oldFile, 'utf8')).resolves.toBe('changed-old');
    await expect(fs.access(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a')
    )).rejects.toThrow();
  });

  it('新旧目录都带有缓存时，编译更新缓存仍可完成替换和备份清理', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    const target = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    const cache = path.join(target, '__pycache__');
    await fs.mkdir(cache);
    await fs.writeFile(path.join(cache, 'port.pyc'), 'old');
    await writePlatform(context.sourcePath, 'new-content');
    await fs.writeFile(path.join(context.sourcePath, 'macOS', '.DS_Store'), 'metadata');
    const updatePhase = StoreReplacementJournal.prototype.updatePhase;
    vi.spyOn(StoreReplacementJournal.prototype, 'updatePhase').mockImplementation(
      async function (this: StoreReplacementJournal, phase) {
        await updatePhase.call(this, phase);
        if (phase === 'replacing') await fs.writeFile(path.join(cache, 'port.pyc'), 'rebuilt');
        if (phase === 'promoted') {
          await fs.mkdir(cache);
          await fs.writeFile(path.join(cache, 'port.pyc'), 'new');
        }
      }
    );
    await context.service.importLibrary({
      libDir: context.sourcePath, libName: 'libA', commit: 'commitA',
      platforms: ['macOS'], sourceKind: 'download',
    });
    expect(await fs.readFile(path.join(target, 'lib.a'), 'utf8')).toBe('new-content');
    expect(await fs.readdir(path.dirname(target))).toEqual(['macOS']);
    expect(context.registry.stores.get('libA:commitA:macOS')?.fileCount).toBe(1);
  });

  it('Registry 已提交后日志阶段保存失败时保留 v2 并完成清理', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    await writePlatform(context.sourcePath, 'new-content');
    const originalUpdatePhase = StoreReplacementJournal.prototype.updatePhase;
    vi.spyOn(StoreReplacementJournal.prototype, 'updatePhase').mockImplementation(
      async function (this: StoreReplacementJournal, phase) {
        if (phase === 'registry-saved') throw new Error('simulated phase save failure');
        return originalUpdatePhase.call(this, phase);
      }
    );

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    })).resolves.toBeDefined();

    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBe(2);
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf8')
    ).resolves.toBe('new-content');
    await expect(fs.readdir(path.join(context.journalDir, 'replacements')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('Registry 已提交后首次备份清理失败时重试清理且不回滚', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    await writePlatform(context.sourcePath, 'new-content');
    const originalRm = fs.rm.bind(fs);
    let backupFailureInjected = false;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (!backupFailureInjected && String(target).includes('-backup')) {
        backupFailureInjected = true;
        throw new Error('simulated backup cleanup failure');
      }
      return originalRm(target, options);
    });

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    })).resolves.toBeDefined();

    expect(backupFailureInjected).toBe(true);
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBe(2);
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf8')
    ).resolves.toBe('new-content');
  });

  it('替换日志拒绝跳阶段和与阶段不一致的目标状态', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    const id = '1111222233334444';
    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const targetPath = path.join(commitRoot, 'macOS');
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const journal = await StoreReplacementJournal.create({
      id,
      libName: 'libA',
      commit: 'commitA',
      storePath: context.storePath,
      stagingRoot,
      oldLibrary: structuredClone(context.registry.libraries.get('libA:commitA') ?? null),
      targets: [{
        platform: 'macOS',
        sourcePath: context.sourcePath,
        stagingPath: path.join(stagingRoot, '0-macOS'),
        targetPath,
        backupPath: path.join(commitRoot, `.tanmi-dock-replacement-${id}-0-backup`),
        state: 'planned',
        oldIntegrity: await getDirectoryIntegrity(targetPath),
        oldEntry,
      }],
    }, path.join(context.journalDir, 'replacements'));

    await expect(journal.updatePhase('promoted')).rejects.toThrow('阶段跳转不合法');
    await expect(journal.updateTarget(0, { state: 'promoted' }))
      .rejects.toThrow('状态跳转不合法');
    expect(journal.getData()).toMatchObject({
      phase: 'staging',
      targets: [{ state: 'planned' }],
    });
  });

  const interruptPoints = process.platform === 'win32'
    ? ['提升后']
    : ['提升后', '交换前', '交换后', '回滚交换后'];
  it.each(interruptPoints)('%s中断且 Registry 尚未保存时恢复旧目录和旧登记', async (point) => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const id = '1234567890abcdef';
    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const targetPath = path.join(commitRoot, 'macOS');
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const stagingPath = path.join(stagingRoot, '0-macOS');
    const backupPath = path.join(commitRoot, `.tanmi-dock-replacement-${id}-0-backup`);
    const oldIntegrity = await getDirectoryIntegrity(targetPath);
    await fs.mkdir(stagingPath, { recursive: true });
    await fs.writeFile(path.join(stagingPath, 'new.txt'), 'new-content');
    const integrity = await getDirectoryIntegrity(stagingPath);
    const newEntry = { ...oldEntry, ...integrity };
    const journal = await StoreReplacementJournal.create({
      id,
      libName: 'libA',
      commit: 'commitA',
      storePath: context.storePath,
      stagingRoot,
      oldLibrary: structuredClone(context.registry.libraries.get('libA:commitA') ?? null),
      targets: [{
        platform: 'macOS',
        sourcePath: context.sourcePath,
        stagingPath,
        targetPath,
        backupPath,
        state: 'planned',
        oldIntegrity,
        oldEntry,
      }],
    }, path.join(context.journalDir, 'replacements'));
    await journal.updateTarget(0, { state: 'staged', integrity, newEntry });
    await journal.updatePhase('staged');
    await journal.updatePhase('replacing');
    if (point === '提升后') {
      await fs.rename(targetPath, backupPath);
      await journal.updateTarget(0, { state: 'backed-up' });
      await fs.rename(stagingPath, targetPath);
      await journal.updateTarget(0, { state: 'promoted' });
      await journal.updateNewLibrary(createLibrarySnapshot(newEntry.size));
      await journal.updatePhase('promoted');
    } else {
      await journal.updateTarget(0, { state: 'exchanging' });
      await fs.rename(stagingPath, backupPath);
      if (point !== '交换前') {
        await exchangeDirectories(targetPath, backupPath);
        await fs.mkdir(path.join(targetPath, '__pycache__'));
        await fs.writeFile(path.join(targetPath, '__pycache__', 'port.cpython-313.pyc'), 'cache');
      }
      if (point === '回滚交换后') {
        await journal.updateTarget(0, { state: 'restoring' });
        await exchangeDirectories(targetPath, backupPath);
      }
    }

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).resolves.toBe(1);

    await expect(fs.readFile(path.join(targetPath, 'old.txt'), 'utf8')).resolves.toBe('old-content');
    expect(await fs.readdir(commitRoot)).toEqual(['macOS']);
    await expect(fs.access(path.join(targetPath, 'new.txt'))).rejects.toThrow();
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
  });

  it('Registry 保存后正式目录出现外部内容时保留正式目录、备份和登记', async () => {
    const context = await createContext();
    const oldLibrary = createLibrarySnapshot(131, {
      referencedBy: ['project-a'],
      lastAccess: '2025-01-02T00:00:00.000Z',
    });
    const replacement = await createPromotedReplacement(context, oldLibrary);
    context.registry.stores.set('libA:commitA:macOS', structuredClone(replacement.newEntry));
    context.registry.libraries.set('libA:commitA', structuredClone(replacement.newLibrary));
    await replacement.journal.updatePhase('registry-saved');
    await fs.writeFile(path.join(replacement.targetPath, 'unexpected.txt'), 'changed-after-save');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('恢复位置出现外部内容');

    await expect(fs.readFile(path.join(replacement.targetPath, 'unexpected.txt'), 'utf8'))
      .resolves.toBe('changed-after-save');
    await expect(fs.readFile(path.join(replacement.backupPath, 'old.txt'), 'utf8'))
      .resolves.toBe('old-content');
    expect(context.registry.stores.get('libA:commitA:macOS')).toEqual(replacement.newEntry);
    expect(context.registry.libraries.get('libA:commitA')).toEqual(replacement.newLibrary);
    await expect(fs.access(replacement.journalPath)).resolves.toBeUndefined();
  });

  it('旧库级登记缺失且正式目录出现外部内容时保留现场和新登记', async () => {
    const context = await createContext();
    const replacement = await createPromotedReplacement(context, null);
    context.registry.stores.set('libA:commitA:macOS', structuredClone(replacement.newEntry));
    context.registry.libraries.set('libA:commitA', structuredClone(replacement.newLibrary));
    await replacement.journal.updatePhase('registry-saved');
    await fs.writeFile(path.join(replacement.targetPath, 'unexpected.txt'), 'changed-after-save');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('恢复位置出现外部内容');

    await expect(fs.readFile(path.join(replacement.targetPath, 'unexpected.txt'), 'utf8'))
      .resolves.toBe('changed-after-save');
    await expect(fs.readFile(path.join(replacement.backupPath, 'old.txt'), 'utf8'))
      .resolves.toBe('old-content');
    expect(context.registry.stores.get('libA:commitA:macOS')).toEqual(replacement.newEntry);
    expect(context.registry.libraries.get('libA:commitA')).toEqual(replacement.newLibrary);
    await expect(fs.access(replacement.journalPath)).resolves.toBeUndefined();
  });

  it('替换回滚前旧备份内容变化时保留正式目录、备份和日志', async () => {
    const context = await createContext();
    const replacement = await createPromotedReplacement(
      context,
      createLibrarySnapshot(131)
    );
    await fs.writeFile(path.join(replacement.backupPath, 'external.txt'), 'external-backup');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('旧备份身份不匹配');

    await expect(fs.readFile(path.join(replacement.targetPath, 'new.txt'), 'utf8'))
      .resolves.toBe('new-content');
    await expect(fs.readFile(path.join(replacement.backupPath, 'external.txt'), 'utf8'))
      .resolves.toBe('external-backup');
    await expect(fs.access(replacement.journalPath)).resolves.toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:macOS')).toEqual(replacement.oldEntry);
  });

  it('替换提交清理前旧备份内容变化时保留 v2、备份和日志', async () => {
    const context = await createContext();
    const replacement = await createPromotedReplacement(
      context,
      createLibrarySnapshot(131)
    );
    context.registry.stores.set('libA:commitA:macOS', structuredClone(replacement.newEntry));
    context.registry.libraries.set('libA:commitA', structuredClone(replacement.newLibrary));
    await replacement.journal.updatePhase('registry-saved');
    await fs.writeFile(path.join(replacement.backupPath, 'external.txt'), 'external-backup');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('旧备份身份不匹配');

    await expect(fs.readFile(path.join(replacement.targetPath, 'new.txt'), 'utf8'))
      .resolves.toBe('new-content');
    await expect(fs.readFile(path.join(replacement.backupPath, 'external.txt'), 'utf8'))
      .resolves.toBe('external-backup');
    await expect(fs.access(replacement.journalPath)).resolves.toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:macOS')).toEqual(replacement.newEntry);
  });

  it('Registry 已提交多平台登记时忽略平台集合顺序并完成备份清理', async () => {
    const context = await createContext();
    const oldLibrary = createLibrarySnapshot(131);
    const replacement = await createPromotedReplacement(context, oldLibrary, {
      platforms: ['macOS', 'iOS'],
    });
    context.registry.stores.set('libA:commitA:macOS', structuredClone(replacement.newEntry));
    context.registry.libraries.set('libA:commitA', {
      ...structuredClone(replacement.newLibrary),
      platforms: ['iOS', 'macOS'],
    });
    await replacement.journal.updatePhase('registry-saved');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).resolves.toBe(1);

    await expect(fs.readFile(path.join(replacement.targetPath, 'new.txt'), 'utf8'))
      .resolves.toBe('new-content');
    await expect(fs.access(replacement.backupPath)).rejects.toThrow();
    await expect(fs.access(replacement.journalPath)).rejects.toThrow();
  });

  it('替换恢复前拒绝被符号链接替换的 commit 目录', async () => {
    const context = await createContext();
    const replacement = await createPromotedReplacement(
      context,
      createLibrarySnapshot(131)
    );
    const commitRoot = path.dirname(replacement.targetPath);
    const preservedCommit = path.join(context.root, 'preserved-commit');
    const externalTarget = path.join(context.root, 'external-target');
    await fs.rename(commitRoot, preservedCommit);
    await fs.mkdir(externalTarget, { recursive: true });
    const marker = path.join(externalTarget, 'marker.txt');
    await fs.writeFile(marker, 'must remain');
    await fs.symlink(externalTarget, commitRoot, 'dir');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('Store 写入父级包含符号链接');

    await expect(fs.readFile(marker, 'utf8')).resolves.toBe('must remain');
    await expect(fs.access(replacement.journalPath)).resolves.toBeUndefined();
    await expect(fs.access(path.join(preservedCommit, path.basename(replacement.backupPath))))
      .resolves.toBeUndefined();
  });

  it('库级容量被外部修改时不把替换事务误判为已完成', async () => {
    const context = await createContext();
    const oldLibrary = createLibrarySnapshot(131);
    const replacement = await createPromotedReplacement(context, oldLibrary);
    context.registry.stores.set('libA:commitA:macOS', structuredClone(replacement.newEntry));
    context.registry.libraries.set('libA:commitA', {
      ...structuredClone(replacement.newLibrary),
      size: replacement.newLibrary.size + 4096,
    });
    await replacement.journal.updatePhase('registry-saved');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('库级登记与事务快照不一致');

    await expect(fs.readFile(path.join(replacement.targetPath, 'new.txt'), 'utf8'))
      .resolves.toBe('new-content');
    await expect(fs.readFile(path.join(replacement.backupPath, 'old.txt'), 'utf8'))
      .resolves.toBe('old-content');
    await expect(fs.access(replacement.journalPath)).resolves.toBeUndefined();
    expect(context.registry.libraries.get('libA:commitA')?.size)
      .toBe(replacement.newLibrary.size + 4096);
  });

  it('替换恢复前发现 Registry 与新旧快照均不一致时保留现场', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const id = '234567890abcdef1';
    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const targetPath = path.join(commitRoot, 'macOS');
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const stagingPath = path.join(stagingRoot, '0-macOS');
    const backupPath = path.join(commitRoot, `.tanmi-dock-replacement-${id}-0-backup`);
    const journalPath = path.join(context.journalDir, 'replacements', `${id}.json`);
    const oldIntegrity = await getDirectoryIntegrity(targetPath);
    await fs.mkdir(stagingPath, { recursive: true });
    await fs.writeFile(path.join(stagingPath, 'new.txt'), 'new-content');
    const integrity = await getDirectoryIntegrity(stagingPath);
    const newEntry = { ...oldEntry, ...integrity };
    const journal = await StoreReplacementJournal.create({
      id,
      libName: 'libA',
      commit: 'commitA',
      storePath: context.storePath,
      stagingRoot,
      oldLibrary: structuredClone(context.registry.libraries.get('libA:commitA') ?? null),
      targets: [{
        platform: 'macOS',
        sourcePath: context.sourcePath,
        stagingPath,
        targetPath,
        backupPath,
        state: 'planned',
        oldIntegrity,
        oldEntry,
      }],
    }, path.join(context.journalDir, 'replacements'));
    await journal.updateTarget(0, { state: 'staged', integrity, newEntry });
    await journal.updatePhase('staged');
    await journal.updatePhase('replacing');
    await fs.rename(targetPath, backupPath);
    await journal.updateTarget(0, { state: 'backed-up' });
    await fs.rename(stagingPath, targetPath);
    await journal.updateTarget(0, { state: 'promoted' });
    await journal.updateNewLibrary(createLibrarySnapshot(newEntry.size));
    await journal.updatePhase('promoted');
    context.registry.stores.set('libA:commitA:macOS', {
      ...oldEntry,
      integrityVersion: 2,
      contentHash: 'external-registry-change',
    });

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('当前登记与事务快照不一致');

    await expect(fs.readFile(path.join(targetPath, 'new.txt'), 'utf8')).resolves.toBe('new-content');
    await expect(fs.readFile(path.join(backupPath, 'old.txt'), 'utf8')).resolves.toBe('old-content');
    await expect(fs.access(journalPath)).resolves.toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      integrityVersion: 2,
      contentHash: 'external-registry-change',
    });
  });

  it('替换恢复发现同版本其他平台为未知完整性版本时保留现场', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const id = '34567890abcdef12';
    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const targetPath = path.join(commitRoot, 'macOS');
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const stagingPath = path.join(stagingRoot, '0-macOS');
    const backupPath = path.join(commitRoot, `.tanmi-dock-replacement-${id}-0-backup`);
    const journalPath = path.join(context.journalDir, 'replacements', `${id}.json`);
    const oldIntegrity = await getDirectoryIntegrity(targetPath);
    await fs.mkdir(stagingPath, { recursive: true });
    await fs.writeFile(path.join(stagingPath, 'new.txt'), 'new-content');
    const integrity = await getDirectoryIntegrity(stagingPath);
    const newEntry = { ...oldEntry, ...integrity };
    const journal = await StoreReplacementJournal.create({
      id,
      libName: 'libA',
      commit: 'commitA',
      storePath: context.storePath,
      stagingRoot,
      oldLibrary: structuredClone(context.registry.libraries.get('libA:commitA') ?? null),
      targets: [{
        platform: 'macOS',
        sourcePath: context.sourcePath,
        stagingPath,
        targetPath,
        backupPath,
        state: 'planned',
        oldIntegrity,
        oldEntry,
      }],
    }, path.join(context.journalDir, 'replacements'));
    await journal.updateTarget(0, { state: 'staged', integrity, newEntry });
    await journal.updatePhase('staged');
    await journal.updatePhase('replacing');
    await fs.rename(targetPath, backupPath);
    await journal.updateTarget(0, { state: 'backed-up' });
    await fs.rename(stagingPath, targetPath);
    await journal.updateTarget(0, { state: 'promoted' });
    await journal.updateNewLibrary(createLibrarySnapshot(newEntry.size));
    await journal.updatePhase('promoted');
    await seedLegacyEntry(context, 'iOS', 'future-ios', { integrityVersion: 99 });

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('未知完整性版本');

    await expect(fs.readFile(path.join(targetPath, 'new.txt'), 'utf8')).resolves.toBe('new-content');
    await expect(fs.readFile(path.join(backupPath, 'old.txt'), 'utf8')).resolves.toBe('old-content');
    await expect(fs.access(journalPath)).resolves.toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:iOS')?.integrityVersion).toBe(99);
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject(oldEntry);
  });

  it('回滚在目录恢复后再次中断时继续恢复 Registry', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const id = 'abcdef1234567890';
    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const targetPath = path.join(commitRoot, 'macOS');
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const stagingPath = path.join(stagingRoot, '0-macOS');
    const backupPath = path.join(commitRoot, `.tanmi-dock-replacement-${id}-0-backup`);
    const oldIntegrity = await getDirectoryIntegrity(targetPath);
    await fs.mkdir(stagingPath, { recursive: true });
    await fs.writeFile(path.join(stagingPath, 'new.txt'), 'new-content');
    const integrity = await getDirectoryIntegrity(stagingPath);
    const newEntry = { ...oldEntry, ...integrity };
    const journal = await StoreReplacementJournal.create({
      id,
      libName: 'libA',
      commit: 'commitA',
      storePath: context.storePath,
      stagingRoot,
      oldLibrary: structuredClone(context.registry.libraries.get('libA:commitA') ?? null),
      targets: [{
        platform: 'macOS',
        sourcePath: context.sourcePath,
        stagingPath,
        targetPath,
        backupPath,
        state: 'planned',
        oldIntegrity,
        oldEntry,
      }],
    }, path.join(context.journalDir, 'replacements'));
    await journal.updateTarget(0, { state: 'staged', integrity, newEntry });
    await journal.updatePhase('staged');
    await journal.updatePhase('replacing');
    await fs.rename(targetPath, backupPath);
    await journal.updateTarget(0, { state: 'backed-up' });
    await fs.rename(stagingPath, targetPath);
    await journal.updateTarget(0, { state: 'promoted' });
    await journal.updateNewLibrary(createLibrarySnapshot(newEntry.size));
    await journal.updatePhase('promoted');

    // 模拟回滚已经恢复目录，但还没更新日志状态和 Registry 时进程退出。
    await fs.rm(targetPath, { recursive: true, force: true });
    await fs.rename(backupPath, targetPath);
    context.registry.stores.set('libA:commitA:macOS', newEntry);

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).resolves.toBe(1);

    await expect(fs.readFile(path.join(targetPath, 'old.txt'), 'utf8')).resolves.toBe('old-content');
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject(oldEntry);
    await expect(fs.access(path.join(context.journalDir, 'replacements', `${id}.json`)))
      .rejects.toThrow();
  });

  it('替换日志属于其他 Store 时停止恢复且保留原内容和日志', async () => {
    const recorded = await createContext();
    const current = await createContext();
    await seedLegacyEntry(recorded, 'macOS', 'recorded-store-content');
    const oldEntry = structuredClone(recorded.registry.stores.get('libA:commitA:macOS')!);
    const id = 'fedcba0987654321';
    const commitRoot = path.join(recorded.storePath, 'libA', 'commitA');
    const targetPath = path.join(commitRoot, 'macOS');
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const journalPath = path.join(recorded.journalDir, 'replacements', `${id}.json`);
    await StoreReplacementJournal.create({
      id,
      libName: 'libA',
      commit: 'commitA',
      storePath: recorded.storePath,
      stagingRoot,
      oldLibrary: structuredClone(recorded.registry.libraries.get('libA:commitA') ?? null),
      targets: [{
        platform: 'macOS',
        sourcePath: recorded.sourcePath,
        stagingPath: path.join(stagingRoot, '0-macOS'),
        targetPath,
        backupPath: path.join(commitRoot, `.tanmi-dock-replacement-${id}-0-backup`),
        state: 'planned',
        oldIntegrity: await getDirectoryIntegrity(targetPath),
        oldEntry,
      }],
    }, path.join(recorded.journalDir, 'replacements'));

    await expect(StoreImportService.recoverPending(
      current.registry as unknown as RegistryManager,
      current.storePath,
      { journalDir: recorded.journalDir }
    )).rejects.toThrow('Store 替换日志目标不一致');

    await expect(fs.readFile(path.join(targetPath, 'old.txt'), 'utf8'))
      .resolves.toBe('recorded-store-content');
    await expect(fs.access(journalPath)).resolves.toBeUndefined();
    expect(current.registry.stores.size).toBe(0);
  });

  it('只读验证后 Registry 再次变化时执行恢复会重新验证并停止', async () => {
    const context = await createContext();
    const replacement = await createPromotedReplacement(
      context,
      createLibrarySnapshot(131)
    );
    const operation = new StoreReplacementOperation(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    );
    const inspection = await operation.inspectPending();
    await expect(operation.validatePending(inspection)).resolves.toBeUndefined();

    context.registry.stores.set('libA:commitA:macOS', {
      ...structuredClone(replacement.oldEntry),
      contentHash: 'external-after-validation',
    });

    await expect(operation.recoverPending(inspection)).rejects.toThrow(
      '当前登记与事务快照不一致'
    );
    await expect(fs.readFile(path.join(replacement.targetPath, 'new.txt'), 'utf-8'))
      .resolves.toBe('new-content');
    await expect(fs.readFile(path.join(replacement.backupPath, 'old.txt'), 'utf-8'))
      .resolves.toBe('old-content');
    await expect(fs.access(replacement.journalPath)).resolves.toBeUndefined();
  });

});
