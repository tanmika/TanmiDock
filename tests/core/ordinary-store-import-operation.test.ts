import { describe, it } from 'vitest';
import { OrdinaryStoreImportOperation } from '../../src/core/store-import-operation.js';
import { storeImportContentsEqual } from '../../src/core/store-mutation-support.js';
import {
  fs,
  path,
  expect,
  vi,
  StoreImportService,
  StoreImportJournal,
  createContext,
  writePlatform,
  seedLegacyEntry,
  createPromotedRecoveryJournal,
  getDirectoryIntegrity,
} from './store-import-test-fixture.js';
import type {
  RegistryManager,
  StoreEntry,
} from './store-import-test-fixture.js';

describe('OrdinaryStoreImportOperation', () => {
  it('多个删除目标中后项仍有引用时保持全部登记不变', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { usedBy: [] });
    await seedLegacyEntry(context, 'iOS', 'old-ios', { usedBy: ['project-a'] });
    const before = structuredClone([...context.registry.stores]);

    await expect(
      context.registry.mergeImportedStoresAtomically(
        [],
        [],
        ['libA:commitA:macOS', 'libA:commitA:iOS']
      )
    ).rejects.toThrow('referenced: libA:commitA:iOS');

    expect([...context.registry.stores]).toEqual(before);
  });

  it('跨文件系统目录分配容量不同但内容相同时通过验证', () => {
    expect(
      storeImportContentsEqual(
        { kind: 'directory', size: 4096, fileCount: 2, contentHash: 'same-content' },
        { kind: 'directory', size: 8192, fileCount: 2, contentHash: 'same-content' }
      )
    ).toBe(true);
  });

  it('下载来源跨文件系统时复制到暂存区并完成提升', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath);
    const sourcePlatform = path.join(context.sourcePath, 'macOS');
    const originalRename = fs.rename.bind(fs);
    let exdevRaised = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (
        !exdevRaised &&
        String(source) === sourcePlatform &&
        String(target).includes('.tanmi-dock-import-')
      ) {
        exdevRaised = true;
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      }
      return originalRename(source, target);
    });

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'download',
    });

    expect(exdevRaised).toBe(true);
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf-8')
    ).resolves.toBe('library-data');
    await expect(fs.readFile(path.join(sourcePlatform, 'lib.a'), 'utf-8')).resolves.toBe(
      'library-data'
    );
    expect(await StoreImportJournal.listPending(context.journalDir)).toEqual([]);
  });

  it('跨文件系统复制中断时清理暂存和日志并保留来源', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath);
    const sourcePlatform = path.join(context.sourcePath, 'macOS');
    const targetPlatform = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    const originalRename = fs.rename.bind(fs);
    const originalCopyFile = fs.copyFile.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (String(source) === sourcePlatform && String(target).includes('.tanmi-dock-import-')) {
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      }
      return originalRename(source, target);
    });
    vi.spyOn(fs, 'copyFile').mockImplementation(async (source, target, mode) => {
      if (
        String(source) === path.join(sourcePlatform, 'lib.a') &&
        String(target).includes('.tanmi-dock-import-')
      ) {
        throw new Error('simulated copy interruption');
      }
      return originalCopyFile(source, target, mode);
    });

    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'download',
      })
    ).rejects.toThrow('simulated copy interruption');

    await expect(fs.access(targetPlatform)).rejects.toThrow();
    await expect(fs.readFile(path.join(sourcePlatform, 'lib.a'), 'utf-8')).resolves.toBe(
      'library-data'
    );
    expect(await StoreImportJournal.listPending(context.journalDir)).toEqual([]);
    const commitEntries = await fs
      .readdir(path.join(context.storePath, 'libA', 'commitA'))
      .catch(() => []);
    expect(commitEntries.filter((name) => name.includes('.tanmi-dock-import-'))).toEqual([]);
  });

  it('本地来源保持不变，并保留无法识别 commit 的嵌套目录', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath);
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'shared-data', 'utf-8');
    const opaqueDir = path.join(context.sourcePath, 'dependencies', 'opaque');
    await fs.mkdir(opaqueDir, { recursive: true });
    await fs.writeFile(path.join(opaqueDir, 'payload.bin'), 'opaque-data', 'utf-8');

    const result = await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      branch: 'main',
      url: 'https://example.test/libA.git',
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    expect(result.platformPaths.macOS).toBe(
      path.join(context.storePath, 'libA', 'commitA', 'macOS')
    );
    await expect(fs.readFile(path.join(context.sourcePath, 'macOS', 'lib.a'), 'utf-8')).resolves.toBe(
      'library-data'
    );
    await expect(
      fs.readFile(
        path.join(
          context.storePath,
          'libA',
          'commitA',
          '_shared',
          'dependencies',
          'opaque',
          'payload.bin'
        ),
        'utf-8'
      )
    ).resolves.toBe('opaque-data');
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(true);
    expect(context.registry.stores.has('libA:commitA:_shared')).toBe(true);
    expect(context.registry.libraries.get('libA:commitA')).toMatchObject({
      platforms: ['macOS'],
      isGeneral: false,
      referencedBy: [],
    });
    expect(await StoreImportJournal.listPending(context.journalDir)).toEqual([]);
  });

  it('Registry 保存失败后保留已验证缓存，并由恢复器完成登记', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath);
    context.registry.failMerges = 1;

    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('simulated registry failure');

    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf-8')
    ).resolves.toBe('library-data');
    expect(await StoreImportJournal.listPending(context.journalDir)).toHaveLength(1);

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).resolves.toBe(1);
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(true);
    expect(context.registry.libraries.has('libA:commitA')).toBe(true);
    expect(await StoreImportJournal.listPending(context.journalDir)).toEqual([]);
  });

  it('普通导入恢复发现同版本其他平台为未知完整性版本时保留现场', async () => {
    const context = await createContext();
    const journalPath = await createPromotedRecoveryJournal(context, 'new-mac');
    await seedLegacyEntry(context, 'iOS', 'future-ios', { integrityVersion: 99 });
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('未知完整性版本');

    await expect(fs.readFile(path.join(targetPath, 'lib.a'), 'utf8')).resolves.toBe('new-mac');
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'iOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('future-ios');
    await expect(fs.access(journalPath)).resolves.toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:iOS')?.integrityVersion).toBe(99);
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(false);
  });

  it.each([
    ['目标被删除', async (targetPath: string) => fs.rm(targetPath, { recursive: true })],
    [
      '目标内容变化',
      async (targetPath: string) => fs.writeFile(path.join(targetPath, 'lib.a'), 'changed', 'utf-8'),
    ],
  ])('恢复 promoted 日志时发现%s会停止并保留日志', async (_caseName, mutateTarget) => {
    const context = await createContext();
    await createPromotedRecoveryJournal(context, 'original');
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    await mutateTarget(targetPath);

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow(/已提升目标(不存在|内容发生变化)/);

    expect(await StoreImportJournal.listPending(context.journalDir)).toHaveLength(1);
    expect(context.registry.stores.size).toBe(0);
  });

  it('恢复随包登记过系统文件的导入事务时，按日志核对原始登记', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath);
    await fs.writeFile(path.join(context.sourcePath, 'macOS', '.DS_Store'), 'metadata');
    const journalPath = await createPromotedRecoveryJournal(context);
    const data = JSON.parse(await fs.readFile(journalPath, 'utf8'));
    const platform = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    const original = await getDirectoryIntegrity(platform);
    Object.assign(data.storeEntries[0], original);
    await fs.writeFile(journalPath, JSON.stringify(data));
    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).resolves.toBe(1);
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject(original);
  });

  it('恢复时拒绝采用被篡改的登记快照', async () => {
    const context = await createContext();
    const journalPath = await createPromotedRecoveryJournal(context);
    const data = JSON.parse(await fs.readFile(journalPath, 'utf-8')) as {
      storeEntries: StoreEntry[];
    };
    data.storeEntries[0].size += 4096;
    data.storeEntries[0].contentHash = 'tampered-hash';
    await fs.writeFile(journalPath, JSON.stringify(data, null, 2), 'utf-8');

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('登记快照与磁盘不一致');

    expect(context.registry.stores.size).toBe(0);
    expect(await StoreImportJournal.listPending(context.journalDir)).toHaveLength(1);
  });

  it('恢复 registry-saved 日志时确认 Registry 登记仍与磁盘一致', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath);
    const completeSpy = vi
      .spyOn(StoreImportJournal.prototype, 'complete')
      .mockRejectedValueOnce(new Error('simulated cleanup interruption'));

    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('simulated cleanup interruption');
    completeSpy.mockRestore();
    const registered = context.registry.stores.get('libA:commitA:macOS');
    expect(registered).toBeDefined();
    registered!.size += 4096;

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('Store 登记与磁盘不一致');
    expect(await StoreImportJournal.listPending(context.journalDir)).toHaveLength(1);
  });

  it('提升时出现不同内容的同目标竞争会保留对方目标和恢复日志', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'our-data');
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    const originalUpdatePhase = StoreImportJournal.prototype.updatePhase;
    let conflictCreated = false;
    vi.spyOn(StoreImportJournal.prototype, 'updatePhase').mockImplementation(async function (phase) {
      await originalUpdatePhase.call(this, phase);
      if (phase === 'promoting' && !conflictCreated) {
        conflictCreated = true;
        await fs.mkdir(targetPath, { recursive: true });
        await fs.writeFile(path.join(targetPath, 'lib.a'), 'other-data', 'utf-8');
      }
    });

    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('目标冲突');

    await expect(fs.readFile(path.join(targetPath, 'lib.a'), 'utf-8')).resolves.toBe('other-data');
    expect(await StoreImportJournal.listPending(context.journalDir)).toHaveLength(1);
    expect(context.registry.stores.size).toBe(0);
  });

  it('只读验证后目标内容再次变化时执行恢复会重新验证并停止', async () => {
    const context = await createContext();
    const journalPath = await createPromotedRecoveryJournal(context);
    const operation = new OrdinaryStoreImportOperation(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    );
    const inspection = await operation.inspectPending();
    await expect(operation.validatePending(inspection)).resolves.toBeUndefined();

    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a');
    await fs.writeFile(targetPath, 'external-after-validation', 'utf-8');

    await expect(operation.recoverPending(inspection)).rejects.toThrow(
      'Store 已提升目标内容发生变化'
    );
    await expect(fs.readFile(targetPath, 'utf-8')).resolves.toBe('external-after-validation');
    await expect(fs.access(journalPath)).resolves.toBeUndefined();
    expect(context.registry.stores.size).toBe(0);
  });

});
