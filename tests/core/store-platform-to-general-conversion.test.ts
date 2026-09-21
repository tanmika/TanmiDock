import { describe, it } from 'vitest';
import { StorePlatformToGeneralConversion } from '../../src/core/store-platform-to-general-conversion.js';
import {
  crypto,
  fs,
  path,
  expect,
  vi,
  StoreImportService,
  StoreLayoutConversionJournal,
  getDirectoryIntegrity,
  createContext,
  writeGeneralWithNestedPlatform,
  expectNestedImportAbsent,
  seedLegacyEntry,
  seedExcludedDependency,
  createLibrarySnapshot,
} from './store-import-test-fixture.js';
import type {
  RegistryManager,
} from './store-import-test-fixture.js';

describe('StorePlatformToGeneralConversion', () => {
  it('将旧平台布局转换为 General，并在外层事务提交前保留备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    await seedLegacyEntry(context, '_shared', 'old-shared', { usedBy: [] });
    const nested = await seedExcludedDependency(context);
    context.registry.libraries.set('libA:commitA', createLibrarySnapshot(1));
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    const result = await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        branch: 'main',
        url: 'https://example.test/libA.git',
        sourceKind: 'download',
        excludeDeleteDirs: ['dependencies'],
      },
      []
    );

    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(false);
    expect(context.registry.stores.get('libA:commitA:general')).toMatchObject({
      platform: 'general',
      integrityVersion: 2,
      usedBy: [],
    });
    await expect(fs.readFile(path.join(result.sharedPath, 'general.txt'), 'utf-8')).resolves.toBe(
      'new-general'
    );
    expect(
      (await fs.readdir(path.join(context.storePath, 'libA', 'commitA'))).some((entry) =>
        entry.includes('-backup')
      )
    ).toBe(true);

    await result.finalize();
    expect(await fs.readdir(path.join(context.storePath, 'libA', 'commitA'))).toEqual(['_shared']);
    expect((await fs.lstat(nested.linkPath)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(nested.linkPath)).toBe(await fs.realpath(nested.targetPath));
    await expect(
      fs.access(path.join(context.journalDir, 'layout-conversions'))
    ).rejects.toThrow();
  });

  it('平台转 General 提交清理前旧备份变化时保留 General、备份和日志', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');
    const result = await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );
    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const backupName = (await fs.readdir(commitRoot)).find((entry) => entry.endsWith('-0-backup'));
    expect(backupName).toBeDefined();
    const backupPath = path.join(commitRoot, backupName!);
    await fs.writeFile(path.join(backupPath, 'external.txt'), 'external-backup');

    await expect(result.finalize()).rejects.toThrow('旧备份身份不匹配');

    await expect(fs.readFile(path.join(commitRoot, '_shared', 'general.txt'), 'utf8'))
      .resolves.toBe('new-general');
    await expect(fs.readFile(path.join(backupPath, 'external.txt'), 'utf8'))
      .resolves.toBe('external-backup');
    await expect(fs.readdir(path.join(context.journalDir, 'layout-conversions')))
      .resolves.toHaveLength(1);
  });

  it('平台转 General 提交清理前暂存位置出现外部内容时保留全部现场', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');
    const result = await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );
    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const stagingPath = path.join(
      commitRoot,
      `.tanmi-dock-layout-conversion-${result.transactionId}`
    );
    await fs.mkdir(stagingPath);
    await fs.writeFile(path.join(stagingPath, 'external.txt'), 'external-staging');

    await expect(result.finalize()).rejects.toThrow('暂存位置出现外部内容');

    await expect(fs.readFile(path.join(stagingPath, 'external.txt'), 'utf8'))
      .resolves.toBe('external-staging');
    expect((await fs.readdir(commitRoot)).some((entry) => entry.endsWith('-0-backup'))).toBe(true);
    await expect(fs.readdir(path.join(context.journalDir, 'layout-conversions')))
      .resolves.toHaveLength(1);
  });

  it('外层项目事务恢复旧 Registry 后恢复旧平台布局', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const oldLibrary = createLibrarySnapshot(1);
    context.registry.libraries.set('libA:commitA', oldLibrary);
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    const result = await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );
    context.registry.stores.delete('libA:commitA:general');
    context.registry.stores.set('libA:commitA:macOS', oldEntry);
    context.registry.libraries.set('libA:commitA', oldLibrary);

    await result.rollback();

    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'), 'utf-8')
    ).resolves.toBe('old-platform');
    await expect(
      fs.access(path.join(context.storePath, 'libA', 'commitA', '_shared'))
    ).rejects.toThrow();
  });

  it('回滚时恢复没有 StoreEntry 的历史 shared 目录', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const oldSharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await fs.mkdir(oldSharedPath);
    await fs.writeFile(path.join(oldSharedPath, 'common.txt'), 'old-shared');
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    const result = await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );
    context.registry.stores.delete('libA:commitA:general');
    context.registry.stores.set('libA:commitA:macOS', oldEntry);
    context.registry.libraries.delete('libA:commitA');

    await result.rollback();

    await expect(fs.readFile(path.join(oldSharedPath, 'common.txt'), 'utf-8')).resolves.toBe(
      'old-shared'
    );
    expect(context.registry.stores.has('libA:commitA:_shared')).toBe(false);
  });

  it('平台转 General 日志尚无新内容身份时保留外部 shared 和恢复日志', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    const journal = await StoreLayoutConversionJournal.create({
      libName: 'libA',
      commit: 'commitA',
      storePath: context.storePath,
      sourcePath: context.sourcePath,
      targets: [{
        platform: 'macOS',
        targetPath,
        backupPath: '',
        oldIntegrity: await getDirectoryIntegrity(targetPath),
        state: 'planned',
      }],
      oldEntries: [oldEntry],
      oldLibrary: null,
      migratedProjectHashes: [],
    }, path.join(context.journalDir, 'layout-conversions'));
    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await fs.mkdir(sharedPath);
    await fs.writeFile(path.join(sharedPath, 'external.txt'), 'external-content');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('无法确认 General 目录属于本事务');

    await expect(fs.readFile(path.join(sharedPath, 'external.txt'), 'utf-8'))
      .resolves.toBe('external-content');
    expect(await fs.readdir(path.join(context.journalDir, 'layout-conversions')))
      .toEqual([`${journal.getData().id}.json`]);
  });

  it('平台转 General 旧平台备份后原位置出现外部内容时保留两份现场', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    const originalUpdate = StoreLayoutConversionJournal.prototype.updateTarget;
    vi.spyOn(StoreLayoutConversionJournal.prototype, 'updateTarget')
      .mockImplementationOnce(async function () {
        await fs.mkdir(targetPath);
        await fs.writeFile(path.join(targetPath, 'external.txt'), 'external-content');
        throw new Error('simulated backup marker interruption');
      })
      .mockImplementation(function (...args) {
        return originalUpdate.apply(this, args);
      });

    await expect(context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    )).rejects.toThrow('恢复位置出现外部内容');

    await expect(fs.readFile(path.join(targetPath, 'external.txt'), 'utf-8'))
      .resolves.toBe('external-content');
    const commitEntries = await fs.readdir(path.dirname(targetPath));
    const backupName = commitEntries.find((entry) => entry.endsWith('-0-backup'));
    expect(backupName).toBeDefined();
    await expect(
      fs.readFile(path.join(path.dirname(targetPath), backupName!, 'old.txt'), 'utf-8')
    ).resolves.toBe('old-platform');
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(true);
    await expect(fs.readdir(path.join(context.journalDir, 'layout-conversions')))
      .resolves.toHaveLength(1);
  });

  it('平台转 General 恢复遇到旧快照之外的额外登记时保留现场', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    const journal = await StoreLayoutConversionJournal.create({
      libName: 'libA',
      commit: 'commitA',
      storePath: context.storePath,
      sourcePath: context.sourcePath,
      targets: [{
        platform: 'macOS',
        targetPath,
        backupPath: '',
        oldIntegrity: await getDirectoryIntegrity(targetPath),
        state: 'planned',
      }],
      oldEntries: [oldEntry],
      oldLibrary: null,
      migratedProjectHashes: [],
    }, path.join(context.journalDir, 'layout-conversions'));
    context.registry.stores.set('libA:commitA:iOS', {
      ...structuredClone(oldEntry),
      platform: 'iOS',
    });

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('Registry 状态与事务快照不一致');

    await expect(fs.readFile(path.join(targetPath, 'old.txt'), 'utf-8'))
      .resolves.toBe('old-platform');
    expect(await fs.readdir(path.join(context.journalDir, 'layout-conversions')))
      .toEqual([`${journal.getData().id}.json`]);
  });

  it('平台转 General 在队列等待期间出现 General 登记时停止转换', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');
    const validateReferences = context.registry.validateStoreLayoutConversionReferences.bind(
      context.registry
    );
    let checks = 0;
    vi.spyOn(context.registry, 'validateStoreLayoutConversionReferences')
      .mockImplementation(async (...args) => {
        await validateReferences(...args);
        checks++;
        if (checks === 1) {
          const oldEntry = context.registry.stores.get('libA:commitA:macOS')!;
          context.registry.stores.set('libA:commitA:general', {
            ...structuredClone(oldEntry),
            platform: 'general',
          });
          context.registry.capturePersistedState();
        }
      });

    await expect(context.service.convertPlatformLayoutToGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
    }, [])).rejects.toThrow('要求现有具体平台登记');

    expect(checks).toBe(1);
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'),
      'utf-8'
    )).resolves.toBe('old-platform');
    await expect(fs.access(path.join(context.journalDir, 'layout-conversions')))
      .rejects.toThrow();
  });

  it('中断恢复根据 General Registry 前向清理旧布局备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    context.registry.libraries.set('libA:commitA', createLibrarySnapshot(1));
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');
    await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).resolves.toBe(1);
    expect(await fs.readdir(path.join(context.storePath, 'libA', 'commitA'))).toEqual(['_shared']);
  });

  it('平台转 General 恢复时旧 LibraryInfo 变化则保留日志和备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    const oldLibrary = createLibrarySnapshot(oldEntry.size);
    context.registry.libraries.set('libA:commitA', oldLibrary);
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );
    context.registry.stores.delete('libA:commitA:general');
    context.registry.stores.set('libA:commitA:macOS', oldEntry);
    context.registry.libraries.set('libA:commitA', {
      ...oldLibrary,
      referencedBy: ['unexpected-project'],
    });

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('Store 布局转换 Registry 状态与事务快照不一致');
    const commitEntries = await fs.readdir(path.join(context.storePath, 'libA', 'commitA'));
    const backupName = commitEntries.find((entry) => entry.endsWith('-0-backup'));
    expect(backupName).toBeDefined();
    await expect(
      fs.readFile(
        path.join(context.storePath, 'libA', 'commitA', backupName!, 'old.txt'),
        'utf-8'
      )
    ).resolves.toBe('old-platform');
    expect(await fs.readdir(path.join(context.journalDir, 'layout-conversions'))).toHaveLength(1);
  });

  it('平台转 General 前向完成时新 LibraryInfo 变化则保留日志和备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    context.registry.libraries.set('libA:commitA', createLibrarySnapshot(oldEntry.size));
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );
    const convertedLibrary = context.registry.libraries.get('libA:commitA')!;
    context.registry.libraries.set('libA:commitA', {
      ...convertedLibrary,
      lastAccess: '2030-01-01T00:00:00.000Z',
    });

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('Store 布局转换 Registry 状态与事务快照不一致');
    await expect(
      fs.readFile(
        path.join(context.storePath, 'libA', 'commitA', '_shared', 'general.txt'),
        'utf-8'
      )
    ).resolves.toBe('new-general');
    const commitEntries = await fs.readdir(path.join(context.storePath, 'libA', 'commitA'));
    expect(commitEntries.some((entry) => entry.endsWith('-0-backup'))).toBe(true);
    expect(await fs.readdir(path.join(context.journalDir, 'layout-conversions'))).toHaveLength(1);
  });

  it('平台转 General 前向完成时无新增引用的 unlinkedAt 变化则保留现场', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    context.registry.libraries.set('libA:commitA', createLibrarySnapshot(oldEntry.size));
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );
    const generalEntry = context.registry.stores.get('libA:commitA:general')!;
    context.registry.stores.set('libA:commitA:general', {
      ...generalEntry,
      unlinkedAt: 123456,
    });

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('Store 布局转换 Registry 状态与事务快照不一致');
    const commitEntries = await fs.readdir(path.join(context.storePath, 'libA', 'commitA'));
    expect(commitEntries.some((entry) => entry.endsWith('-0-backup'))).toBe(true);
    expect(await fs.readdir(path.join(context.journalDir, 'layout-conversions'))).toHaveLength(1);
  });

  it('平台转 General 前向完成时重复 usedBy 引用则保留现场', async () => {
    const context = await createContext();
    const projectPath = path.join(context.root, 'project-a');
    await fs.mkdir(projectPath, { recursive: true });
    const projectHash = crypto.createHash('md5').update(projectPath).digest('hex').slice(0, 12);
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [projectHash] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(oldEntry.size, { referencedBy: [projectHash] })
    );
    context.registry.projects.set(projectHash, {
      path: projectPath,
      configPath: path.join(projectPath, 'codepac-dep.json'),
      lastLinked: '2026-01-01T00:00:00.000Z',
      platforms: ['macOS'],
      dependencies: [{
        libName: 'libA',
        commit: 'commitA',
        platform: 'macOS',
        linkedPath: path.join(projectPath, '3rdparty/libA'),
      }],
    });
    context.registry.capturePersistedState();
    context.registry.projects.set(projectHash, {
      ...context.registry.projects.get(projectHash)!,
      dependencies: [{
        libName: 'libA',
        commit: 'commitA',
        platform: 'general',
        linkedPath: path.join(projectPath, '3rdparty/libA'),
      }],
    });
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      [projectHash]
    );
    const generalEntry = context.registry.stores.get('libA:commitA:general')!;
    context.registry.stores.set('libA:commitA:general', {
      ...generalEntry,
      usedBy: [projectHash, projectHash],
    });

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('Store 布局转换 Registry 状态与事务快照不一致');
    const commitEntries = await fs.readdir(path.join(context.storePath, 'libA', 'commitA'));
    expect(commitEntries.some((entry) => entry.endsWith('-0-backup'))).toBe(true);
    expect(await fs.readdir(path.join(context.journalDir, 'layout-conversions'))).toHaveLength(1);
  });

  it('未登记物理平台存在时保持原布局并停止转换', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    await fs.mkdir(path.join(context.storePath, 'libA', 'commitA', 'iOS'));
    await fs.writeFile(path.join(context.storePath, 'libA', 'commitA', 'iOS', 'lib.a'), 'orphan');
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    await expect(
      context.service.convertPlatformLayoutToGeneral(
        {
          libDir: context.sourcePath,
          libName: 'libA',
          commit: 'commitA',
          sourceKind: 'download',
        },
        []
      )
    ).rejects.toThrow('未登记物理平台');
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'), 'utf-8')
    ).resolves.toBe('old-platform');
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(true);
  });

  it('主库转换预检失败时不导入其嵌套依赖', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    await fs.mkdir(path.join(context.storePath, 'libA', 'commitA', 'iOS'));
    await fs.writeFile(path.join(context.storePath, 'libA', 'commitA', 'iOS', 'lib.a'), 'orphan');
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    await expect(
      context.service.convertPlatformLayoutToGeneral(
        {
          libDir: context.sourcePath,
          libName: 'libA',
          commit: 'commitA',
          sourceKind: 'download',
        },
        []
      )
    ).rejects.toThrow('未登记物理平台');
    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('布局转换只更新父库并固定不重复导入嵌套依赖', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    const result = await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      []
    );

    expect(result.nestedLibraries).toEqual([]);
    await expectNestedImportAbsent(context, nestedCommit);
    await result.finalize();
  });

  it('未登记平台名称被符号链接占用时停止转换', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    const external = path.join(context.root, 'external-ios');
    await fs.mkdir(external);
    await fs.symlink(external, path.join(context.storePath, 'libA', 'commitA', 'iOS'), 'dir');
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    await expect(
      context.service.convertPlatformLayoutToGeneral(
        {
          libDir: context.sourcePath,
          libName: 'libA',
          commit: 'commitA',
          sourceKind: 'download',
        },
        []
      )
    ).rejects.toThrow('未登记物理平台');
    expect(await fs.readdir(external)).toEqual([]);
  });

  it('布局转换日志损坏时停止恢复并保留原文件', async () => {
    const context = await createContext();
    const layoutJournalDir = path.join(context.journalDir, 'layout-conversions');
    const corruptedPath = path.join(layoutJournalDir, 'corrupted.json');
    await fs.mkdir(layoutJournalDir, { recursive: true });
    await fs.writeFile(corruptedPath, '{"version":1', 'utf-8');

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('Store 变更日志损坏: platformToGeneral=');
    await expect(fs.readFile(corruptedPath, 'utf-8')).resolves.toBe('{"version":1');
  });

  it('只读验证后 Registry 再次变化时执行恢复会重新验证并停止', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');
    await context.service.convertPlatformLayoutToGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
    }, []);
    const operation = new StorePlatformToGeneralConversion(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    );
    const inspection = await operation.inspectPending();
    await expect(operation.validatePending(inspection)).resolves.toBeUndefined();

    const general = context.registry.stores.get('libA:commitA:general')!;
    context.registry.stores.set('libA:commitA:iOS', {
      ...structuredClone(general),
      platform: 'iOS',
    });

    await expect(operation.recoverPending(inspection)).rejects.toThrow(
      'Registry 状态与事务快照不一致'
    );
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', '_shared', 'general.txt'),
      'utf-8'
    )).resolves.toBe('new-general');
    await expect(fs.readdir(path.join(context.journalDir, 'layout-conversions')))
      .resolves.toHaveLength(1);
  });

});
