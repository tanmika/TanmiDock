import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StoreImportService,
  storeImportContentsEqual,
} from '../../src/core/store-import.js';
import { StoreImportJournal } from '../../src/core/store-import-journal.js';
import type RegistryManager from '../../src/core/registry.js';
import type { LibraryInfo, StoreEntry } from '../../src/types/index.js';

class TestRegistry {
  readonly stores = new Map<string, StoreEntry>();
  readonly libraries = new Map<string, LibraryInfo>();
  failMerges = 0;

  getStoreKey(libName: string, commit: string, platform: string): string {
    return `${libName}:${commit}:${platform}`;
  }

  getLibraryKey(libName: string, commit: string): string {
    return `${libName}:${commit}`;
  }

  getStore(key: string): StoreEntry | undefined {
    return this.stores.get(key);
  }

  getLibrary(key: string): LibraryInfo | undefined {
    return this.libraries.get(key);
  }

  getLibraryStoreKeys(libName: string, commit: string): string[] {
    const prefix = `${libName}:${commit}:`;
    return [...this.stores.keys()].filter((key) => key.startsWith(prefix));
  }

  async mergeImportedStoresAtomically(
    entries: StoreEntry[],
    libraries: LibraryInfo[],
    removeStoreKeys: string[] = []
  ): Promise<void> {
    if (this.failMerges > 0) {
      this.failMerges--;
      throw new Error('simulated registry failure');
    }
    for (const key of removeStoreKeys) {
      const existing = this.stores.get(key);
      if (existing && existing.usedBy.length > 0) throw new Error(`referenced: ${key}`);
      this.stores.delete(key);
    }
    for (const entry of entries) {
      const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
      const existing = this.stores.get(key);
      this.stores.set(key, {
        ...entry,
        usedBy: existing ? [...existing.usedBy] : [],
        unlinkedAt: existing?.unlinkedAt ?? entry.unlinkedAt,
      });
    }
    for (const library of libraries) {
      this.libraries.set(this.getLibraryKey(library.libName, library.commit), library);
    }
  }
}

interface TestContext {
  root: string;
  storePath: string;
  journalDir: string;
  sourcePath: string;
  registry: TestRegistry;
  service: StoreImportService;
}

const roots: string[] = [];

async function createContext(): Promise<TestContext> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-store-import-'));
  roots.push(root);
  const storePath = path.join(root, 'store');
  const sourcePath = path.join(root, 'source', 'libA');
  const journalDir = path.join(root, 'journals');
  await fs.mkdir(storePath, { recursive: true });
  await fs.mkdir(sourcePath, { recursive: true });
  const registry = new TestRegistry();
  return {
    root,
    storePath,
    sourcePath,
    journalDir,
    registry,
    service: new StoreImportService(registry as unknown as RegistryManager, storePath, {
      journalDir,
    }),
  };
}

async function writePlatform(sourcePath: string, content = 'library-data'): Promise<void> {
  const platformPath = path.join(sourcePath, 'macOS');
  await fs.mkdir(platformPath, { recursive: true });
  await fs.writeFile(path.join(platformPath, 'lib.a'), content, 'utf-8');
}

async function createPromotedRecoveryJournal(
  context: TestContext,
  content = 'library-data'
): Promise<string> {
  await writePlatform(context.sourcePath, content);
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
  const files = await fs.readdir(context.journalDir);
  expect(files).toHaveLength(1);
  return path.join(context.journalDir, files[0]);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('StoreImportService', () => {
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
