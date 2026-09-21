import { describe, it } from 'vitest';
import { StoreGeneralToPlatformConversion } from '../../src/core/store-general-to-platform-conversion.js';
import {
  fs,
  crypto,
  path,
  expect,
  vi,
  StoreImportService,
  StorePlatformLayoutConversionJournal,
  createContext,
  writePlatform,
  writeGeneralWithNestedPlatform,
  expectNestedImportAbsent,
  seedLegacyEntry,
  seedExcludedDependency,
  upgradeSeedToV2,
  createLibrarySnapshot,
} from './store-import-test-fixture.js';
import type {
  StorePlatformLayoutConversionJournalData,
  StorePlatformLayoutConversionPhase,
  RegistryManager,
} from './store-import-test-fixture.js';

async function writeGitMetadata(
  libraryRoot: string,
  commit: string,
  configContent: string
): Promise<void> {
  await fs.mkdir(path.join(libraryRoot, '.git'), { recursive: true });
  await fs.writeFile(path.join(libraryRoot, '.git', 'commit_hash'), commit);
  await fs.writeFile(path.join(libraryRoot, '.git', 'config'), configContent);
}

describe('StoreGeneralToPlatformConversion', () => {
  it('来源缺少 Git 元数据时仍拒绝错误的旧 General Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'old-general');
    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      sourceKind: 'local',
    });
    await writeGitMetadata(
      path.join(context.storePath, 'libA', commit, '_shared'),
      'bbbbbbbb',
      'wrong-store-metadata'
    );
    await writePlatform(context.sourcePath, 'new-platform');

    await expect(context.service.convertGeneralLayoutToPlatforms({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      sourceKind: 'download',
      platforms: ['macOS'],
    }, [])).rejects.toThrow('Store Git 元数据提交身份不一致');

    expect(context.registry.stores.has(`libA:${commit}:general`)).toBe(true);
    expect(context.registry.stores.has(`libA:${commit}:macOS`)).toBe(false);
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', 'general.txt'),
      'utf8'
    )).resolves.toBe('old-general');
  });

  it('拒绝 _shared 包装来源中的错误 Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'old-general');
    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      sourceKind: 'local',
    });

    const wrappedSource = path.join(context.root, 'source', 'libA-wrapped-platform');
    await fs.mkdir(path.join(wrappedSource, 'macOS'), { recursive: true });
    await fs.writeFile(path.join(wrappedSource, 'macOS', 'lib.a'), 'new-platform');
    await writeGitMetadata(
      path.join(wrappedSource, '_shared'),
      'bbbbbbbb',
      'wrong-wrapped-source-metadata'
    );

    await expect(context.service.convertGeneralLayoutToPlatforms({
      libDir: wrappedSource,
      libName: 'libA',
      commit,
      sourceKind: 'download',
      platforms: ['macOS'],
    }, [])).rejects.toThrow('Store Git 元数据提交身份不一致');

    expect(context.registry.stores.has(`libA:${commit}:general`)).toBe(true);
    expect(context.registry.stores.has(`libA:${commit}:macOS`)).toBe(false);
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', 'general.txt'),
      'utf8'
    )).resolves.toBe('old-general');
  });

  it('将 General 布局转换为具体平台，并在外层事务提交前保留旧共享备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    const nested = await seedExcludedDependency(context);
    await upgradeSeedToV2(context, 'general');
    const oldDependencies = path.join(context.storePath, 'libA', 'commitA', '_shared', 'dependencies');
    await fs.mkdir(oldDependencies, { recursive: true });
    await fs.writeFile(path.join(oldDependencies, 'local-only.txt'), 'keep-local');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');
    await fs.mkdir(path.join(context.sourcePath, 'dependencies'), { recursive: true });
    await fs.writeFile(path.join(context.sourcePath, 'dependencies', 'managed.txt'), 'new-managed');

    const result = await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        branch: 'main',
        url: 'https://example.test/libA.git',
        sourceKind: 'download',
        platforms: ['macOS'],
        excludeDeleteDirs: ['dependencies'],
      },
      []
    );

    expect(context.registry.stores.has('libA:commitA:general')).toBe(false);
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      platform: 'macOS',
      integrityVersion: 2,
      usedBy: [],
    });
    expect(context.registry.stores.get('libA:commitA:_shared')).toMatchObject({
      platform: '_shared',
      integrityVersion: 2,
      usedBy: [],
    });
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf-8')
    ).resolves.toBe('new-platform');
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'dependencies', 'local-only.txt'), 'utf-8')
    ).resolves.toBe('keep-local');
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'dependencies', 'managed.txt'), 'utf-8')
    ).resolves.toBe('new-managed');
    await expect(
      fs.readFile(path.join(result.sharedPath, 'common.txt'), 'utf-8')
    ).resolves.toBe('new-shared');
    expect(
      (await fs.readdir(path.join(context.storePath, 'libA', 'commitA'))).some((entry) =>
        entry.endsWith('-shared-backup')
      )
    ).toBe(true);

    await result.finalize();
    expect(
      (await fs.readdir(path.join(context.storePath, 'libA', 'commitA'))).sort()
    ).toEqual(['_shared', 'macOS']);
    expect((await fs.lstat(nested.linkPath)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(nested.linkPath)).toBe(await fs.realpath(nested.targetPath));
  });

  it('Registry 快照回调失败时保持旧 General 登记完整不变', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:general')!);
    const oldLibrary = createLibrarySnapshot(oldEntry.size, {
      platforms: ['general'],
      isGeneral: true,
    });
    context.registry.libraries.set('libA:commitA', oldLibrary);
    const newEntry = {
      ...oldEntry,
      platform: 'macOS',
      contentHash: 'new-platform-hash',
      usedBy: [],
    };

    await expect(
      context.registry.convertStoreLayoutToPlatformsAtomically(
        [newEntry],
        oldEntry,
        [],
        async () => {
          throw new Error('simulated snapshot failure');
        }
      )
    ).rejects.toThrow('simulated snapshot failure');

    expect(context.registry.stores.get('libA:commitA:general')).toEqual(oldEntry);
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(false);
    expect(context.registry.libraries.get('libA:commitA')).toEqual(oldLibrary);
  });

  it('测试 Registry 按项目实际平台为转换后的条目分配引用', async () => {
    const context = await createContext();
    const projectPath = path.join(context.root, 'project-a');
    await fs.mkdir(projectPath, { recursive: true });
    const projectHash = crypto.createHash('md5').update(projectPath).digest('hex').slice(0, 12);
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [projectHash] });
    await upgradeSeedToV2(context, 'general');
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:general')!);
    context.registry.projects.set(projectHash, {
      path: projectPath,
      configPath: path.join(projectPath, 'codepac-dep.json'),
      lastLinked: '2026-01-01T00:00:00.000Z',
      platforms: ['macOS'],
      dependencies: [{
        libName: 'libA',
        commit: 'commitA',
        platform: 'general',
        linkedPath: path.join(projectPath, '3rdparty/libA'),
      }],
    });
    context.registry.capturePersistedState();
    context.registry.projects.set(projectHash, {
      ...context.registry.projects.get(projectHash)!,
      dependencies: [{
        libName: 'libA',
        commit: 'commitA',
        platform: 'macOS',
        linkedPath: path.join(projectPath, '3rdparty/libA'),
      }],
    });
    const entry = (platform: string) => ({
      ...oldEntry,
      platform,
      contentHash: `${platform}-hash`,
      usedBy: [],
    });

    await context.registry.convertStoreLayoutToPlatformsAtomically(
      [entry('macOS'), entry('iOS'), entry('_shared')],
      oldEntry,
      [projectHash]
    );

    expect(context.registry.stores.get('libA:commitA:macOS')?.usedBy).toEqual([projectHash]);
    expect(context.registry.stores.get('libA:commitA:iOS')?.usedBy).toEqual([]);
    expect(context.registry.stores.get('libA:commitA:_shared')?.usedBy).toEqual([]);
  });

  it('General 转平台提交清理前旧备份变化时保留平台内容、备份和日志', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');
    const result = await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
        platforms: ['macOS'],
      },
      []
    );
    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const backupName = (await fs.readdir(commitRoot))
      .find((entry) => entry.endsWith('-shared-backup'));
    expect(backupName).toBeDefined();
    const backupPath = path.join(commitRoot, backupName!);
    await fs.writeFile(path.join(backupPath, 'external.txt'), 'external-backup');

    await expect(result.finalize()).rejects.toThrow('General 备份身份不匹配');

    await expect(fs.readFile(path.join(commitRoot, 'macOS', 'lib.a'), 'utf8'))
      .resolves.toBe('new-platform');
    await expect(fs.readFile(path.join(backupPath, 'external.txt'), 'utf8'))
      .resolves.toBe('external-backup');
    await expect(fs.readdir(path.join(context.journalDir, 'platform-layout-conversions')))
      .resolves.toHaveLength(1);
  });

  it('General 转平台在队列等待期间出现额外平台登记时停止转换', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    const getPersisted = context.registry.getPersistedLibraryStores.bind(context.registry);
    let reads = 0;
    vi.spyOn(context.registry, 'getPersistedLibraryStores')
      .mockImplementation((libName, commit) => {
        const result = getPersisted(libName, commit);
        reads++;
        if (reads === 1) {
          const general = context.registry.stores.get('libA:commitA:general')!;
          context.registry.stores.set('libA:commitA:iOS', {
            ...structuredClone(general),
            platform: 'iOS',
          });
          context.registry.capturePersistedState();
        }
        return result;
      });

    await expect(context.service.convertGeneralLayoutToPlatforms({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
      platforms: ['macOS'],
    }, [])).rejects.toThrow('要求现有单一 General 登记');

    expect(reads).toBe(2);
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'),
      'utf-8'
    )).resolves.toBe('old-general');
    await expect(fs.access(path.join(context.journalDir, 'platform-layout-conversions')))
      .rejects.toThrow();
  });

  it('General 转平台恢复遇到新快照之外的额外登记时保留现场', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    await context.service.convertGeneralLayoutToPlatforms({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
      platforms: ['macOS'],
    }, []);
    const macOS = context.registry.stores.get('libA:commitA:macOS')!;
    context.registry.stores.set('libA:commitA:iOS', {
      ...structuredClone(macOS),
      platform: 'iOS',
    });

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).rejects.toThrow('Registry 状态与事务快照不一致');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'),
      'utf-8'
    )).resolves.toBe('new-platform');
    expect(
      (await fs.readdir(path.join(context.storePath, 'libA', 'commitA')))
        .some((entry) => entry.endsWith('-shared-backup'))
    ).toBe(true);
    expect(await fs.readdir(path.join(context.journalDir, 'platform-layout-conversions')))
      .toHaveLength(1);
  });

  it('General 转平台日志阶段与目标状态组合损坏时保留日志并停止恢复', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');

    const result = await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
        platforms: ['macOS'],
      },
      []
    );
    const journalDir = path.join(context.journalDir, 'platform-layout-conversions');
    const [journalFile] = await fs.readdir(journalDir);
    const journalPath = path.join(journalDir, journalFile);
    const baseline = JSON.parse(
      await fs.readFile(journalPath, 'utf-8')
    ) as StorePlatformLayoutConversionJournalData;
    expect(baseline.targets).toHaveLength(2);

    const validPhaseState = (
      phase: StorePlatformLayoutConversionPhase
    ): StorePlatformLayoutConversionJournalData => {
      const data = structuredClone(baseline);
      data.phase = phase;
      delete data.newLibrary;
      if (phase === 'staging') {
        data.oldSharedBackedUp = false;
        data.targets[0].state = 'staged';
        data.targets[1].state = 'planned';
        delete data.targets[1].entry;
      } else if (phase === 'staged' || phase === 'replacing') {
        data.oldSharedBackedUp = false;
        for (const target of data.targets) target.state = 'staged';
      } else if (phase === 'promoted') {
        data.oldSharedBackedUp = true;
        for (const target of data.targets) target.state = 'promoted';
      } else {
        data.oldSharedBackedUp = true;
        data.newLibrary = structuredClone(baseline.newLibrary!);
        for (const target of data.targets) target.state = 'promoted';
      }
      return data;
    };

    const corruptedCases: Array<[
      string,
      () => StorePlatformLayoutConversionJournalData,
    ]> = [
      ['staging 包含 promoted 目标', () => {
        const data = validPhaseState('staging');
        data.targets[0].state = 'promoted';
        return data;
      }],
      ['staging 已标记 General 备份', () => {
        const data = validPhaseState('staging');
        data.oldSharedBackedUp = true;
        return data;
      }],
      ['staged 包含 planned 目标', () => {
        const data = validPhaseState('staged');
        data.targets[1].state = 'planned';
        delete data.targets[1].entry;
        return data;
      }],
      ['staged 已标记 General 备份', () => {
        const data = validPhaseState('staged');
        data.oldSharedBackedUp = true;
        return data;
      }],
      ['replacing 在备份前包含 promoted 目标', () => {
        const data = validPhaseState('replacing');
        data.targets[0].state = 'promoted';
        return data;
      }],
      ['replacing 包含 planned 目标', () => {
        const data = validPhaseState('replacing');
        data.targets[1].state = 'planned';
        delete data.targets[1].entry;
        return data;
      }],
      ['promoted 仍包含 staged 目标', () => {
        const data = validPhaseState('promoted');
        data.targets[0].state = 'staged';
        return data;
      }],
      ['promoted 尚未标记 General 备份', () => {
        const data = validPhaseState('promoted');
        data.oldSharedBackedUp = false;
        return data;
      }],
      ['registry-saved 缺少新 LibraryInfo', () => {
        const data = validPhaseState('registry-saved');
        delete data.newLibrary;
        return data;
      }],
      ['planned 目标带有 StoreEntry', () => {
        const data = validPhaseState('staging');
        data.targets[1].entry = structuredClone(baseline.targets[1].entry!);
        return data;
      }],
      ['staged 目标缺少 StoreEntry', () => {
        const data = validPhaseState('staged');
        delete data.targets[0].entry;
        return data;
      }],
    ];

    for (const [caseName, createCorrupted] of corruptedCases) {
      const serialized = JSON.stringify(createCorrupted(), null, 2);
      await fs.writeFile(journalPath, serialized, 'utf-8');
      const inspected = await StorePlatformLayoutConversionJournal.inspect(journalDir);
      expect(inspected.journals, caseName).toEqual([]);
      expect(inspected.corruptedFiles, caseName).toEqual([journalPath]);
      await expect(fs.readFile(journalPath, 'utf-8')).resolves.toBe(serialized);
    }

    await fs.writeFile(journalPath, JSON.stringify(baseline, null, 2), 'utf-8');
    await result.finalize();
  });

  it('外层项目事务恢复旧 Registry 后恢复 General 布局', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:general')!);
    const oldLibrary = createLibrarySnapshot(oldEntry.size, {
      platforms: ['general'],
      isGeneral: true,
    });
    context.registry.libraries.set('libA:commitA', oldLibrary);
    await writePlatform(context.sourcePath, 'new-platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');

    const result = await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
        platforms: ['macOS'],
      },
      []
    );
    context.registry.stores.delete('libA:commitA:macOS');
    context.registry.stores.delete('libA:commitA:_shared');
    context.registry.stores.set('libA:commitA:general', oldEntry);
    context.registry.libraries.set('libA:commitA', oldLibrary);

    await result.rollback();

    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'), 'utf-8')
    ).resolves.toBe('old-general');
    await expect(
      fs.access(path.join(context.storePath, 'libA', 'commitA', 'macOS'))
    ).rejects.toThrow();
  });

  it('反向转换暂存 shared 失败时保留原 General 内容和登记', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');
    const originalUpdate = StorePlatformLayoutConversionJournal.prototype.updateTarget;
    let updates = 0;
    vi.spyOn(StorePlatformLayoutConversionJournal.prototype, 'updateTarget')
      .mockImplementation(async function (...args) {
        updates++;
        if (updates === 2) throw new Error('simulated shared staging journal failure');
        return originalUpdate.apply(this, args);
      });

    await expect(
      context.service.convertGeneralLayoutToPlatforms(
        {
          libDir: context.sourcePath,
          libName: 'libA',
          commit: 'commitA',
          sourceKind: 'download',
          platforms: ['macOS'],
        },
        []
      )
    ).rejects.toThrow('simulated shared staging journal failure');

    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'), 'utf-8')
    ).resolves.toBe('old-general');
    expect(context.registry.stores.has('libA:commitA:general')).toBe(true);
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(false);
  });

  it('General 备份标记中断后原位置出现外部内容时保留两份现场', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');
    const oldSharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    vi.spyOn(StorePlatformLayoutConversionJournal.prototype, 'markOldSharedBackedUp')
      .mockImplementationOnce(async () => {
        await fs.mkdir(oldSharedPath);
        await fs.writeFile(path.join(oldSharedPath, 'external.txt'), 'external-change');
        throw new Error('simulated backup marker interruption');
      });

    await expect(
      context.service.convertGeneralLayoutToPlatforms(
        {
          libDir: context.sourcePath,
          libName: 'libA',
          commit: 'commitA',
          sourceKind: 'download',
          platforms: ['macOS'],
        },
        []
      )
    ).rejects.toThrow('恢复位置出现外部内容');

    await expect(fs.readFile(path.join(oldSharedPath, 'external.txt'), 'utf-8')).resolves.toBe(
      'external-change'
    );
    const commitEntries = await fs.readdir(path.dirname(oldSharedPath));
    const backupName = commitEntries.find((entry) => entry.endsWith('-shared-backup'));
    expect(backupName).toBeDefined();
    await expect(
      fs.readFile(path.join(path.dirname(oldSharedPath), backupName!, 'old.txt'), 'utf-8')
    ).resolves.toBe('old-general');
    expect(context.registry.stores.has('libA:commitA:general')).toBe(true);
  });

  it('中断恢复根据平台 Registry 清理旧 General 备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'new-shared');
    await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
        platforms: ['macOS'],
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
    expect(
      (await fs.readdir(path.join(context.storePath, 'libA', 'commitA'))).sort()
    ).toEqual(['_shared', 'macOS']);
  });

  it('General 转平台恢复时旧 LibraryInfo 变化则保留日志和备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:general')!);
    const oldLibrary = createLibrarySnapshot(oldEntry.size, {
      platforms: ['general'],
      isGeneral: true,
    });
    context.registry.libraries.set('libA:commitA', oldLibrary);
    await writePlatform(context.sourcePath, 'new-platform');

    await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
        platforms: ['macOS'],
      },
      []
    );
    context.registry.stores.delete('libA:commitA:macOS');
    context.registry.stores.set('libA:commitA:general', oldEntry);
    context.registry.libraries.set('libA:commitA', {
      ...oldLibrary,
      createdAt: '2030-01-01T00:00:00.000Z',
    });

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('Store 平台布局转换 Registry 状态与事务快照不一致');
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf-8')
    ).resolves.toBe('new-platform');
    const commitEntries = await fs.readdir(path.join(context.storePath, 'libA', 'commitA'));
    expect(commitEntries.some((entry) => entry.endsWith('-shared-backup'))).toBe(true);
    expect(
      await fs.readdir(path.join(context.journalDir, 'platform-layout-conversions'))
    ).toHaveLength(1);
  });

  it('General 转平台前向完成时新 LibraryInfo 变化则保留日志和备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    const oldEntry = context.registry.stores.get('libA:commitA:general')!;
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(oldEntry.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');

    await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
        platforms: ['macOS'],
      },
      []
    );
    const convertedLibrary = context.registry.libraries.get('libA:commitA')!;
    context.registry.libraries.set('libA:commitA', {
      ...convertedLibrary,
      platforms: [...convertedLibrary.platforms, 'iOS'],
    });

    await expect(
      StoreImportService.recoverPending(
        context.registry as unknown as RegistryManager,
        context.storePath,
        { journalDir: context.journalDir }
      )
    ).rejects.toThrow('Store 平台布局转换 Registry 状态与事务快照不一致');
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf-8')
    ).resolves.toBe('new-platform');
    const commitEntries = await fs.readdir(path.join(context.storePath, 'libA', 'commitA'));
    expect(commitEntries.some((entry) => entry.endsWith('-shared-backup'))).toBe(true);
    expect(
      await fs.readdir(path.join(context.journalDir, 'platform-layout-conversions'))
    ).toHaveLength(1);
  });

  it('General 转平台只转换父库且不重复提交嵌套依赖', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    const result = await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
        platforms: ['macOS'],
      },
      []
    );

    expect(result.nestedLibraries).toEqual([]);
    await expectNestedImportAbsent(context, nestedCommit);
    await result.finalize();
  });

  it('使用独立内容身份转换历史 v1 General 登记', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(1, { platforms: ['general'], isGeneral: true })
    );
    await writePlatform(context.sourcePath, 'new-platform');

    const result = await context.service.convertGeneralLayoutToPlatforms(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
        platforms: ['macOS'],
      },
      []
    );

    expect(context.registry.stores.has('libA:commitA:general')).toBe(false);
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBe(2);
    await result.finalize();
  });

  it('只读验证后旧备份再次变化时执行恢复会重新验证并停止', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { usedBy: [] });
    await upgradeSeedToV2(context, 'general');
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(context.registry.stores.get('libA:commitA:general')!.size, {
        platforms: ['general'],
        isGeneral: true,
      })
    );
    await writePlatform(context.sourcePath, 'new-platform');
    await context.service.convertGeneralLayoutToPlatforms({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'download',
      platforms: ['macOS'],
    }, []);
    const operation = new StoreGeneralToPlatformConversion(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    );
    const inspection = await operation.inspectPending();
    await expect(operation.validatePending(inspection)).resolves.toBeUndefined();

    const commitRoot = path.join(context.storePath, 'libA', 'commitA');
    const backupName = (await fs.readdir(commitRoot))
      .find((entry) => entry.endsWith('-shared-backup'));
    expect(backupName).toBeDefined();
    const backupPath = path.join(commitRoot, backupName!);
    await fs.writeFile(path.join(backupPath, 'external.txt'), 'external-after-validation');

    await expect(operation.recoverPending(inspection)).rejects.toThrow(
      'General 备份身份不匹配'
    );
    await expect(fs.readFile(path.join(commitRoot, 'macOS', 'lib.a'), 'utf-8'))
      .resolves.toBe('new-platform');
    await expect(fs.readFile(path.join(backupPath, 'external.txt'), 'utf-8'))
      .resolves.toBe('external-after-validation');
    await expect(fs.readdir(path.join(context.journalDir, 'platform-layout-conversions')))
      .resolves.toHaveLength(1);
  });
});
