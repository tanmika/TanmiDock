import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StoreImportService,
  storeImportContentsEqual,
} from '../../src/core/store-import.js';
import { StoreImportJournal } from '../../src/core/store-import-journal.js';
import { StoreReplacementJournal } from '../../src/core/store-replacement-journal.js';
import {
  StorePlatformLayoutConversionJournal,
  type StorePlatformLayoutConversionJournalData,
  type StorePlatformLayoutConversionPhase,
} from '../../src/core/store-platform-layout-conversion-journal.js';
import { getDirectoryIntegrity } from '../../src/utils/fs-utils.js';
import {
  deriveLibraryInfoFromStores,
  type LibraryInfoMetadata,
} from '../../src/core/registry.js';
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

  getPersistedLibraryStores(libName: string, commit: string): StoreEntry[] {
    return [...this.stores.values()]
      .filter((entry) => entry.libName === libName && entry.commit === commit)
      .map((entry) => structuredClone(entry));
  }

  getPersistedLibrary(libName: string, commit: string): LibraryInfo | undefined {
    const library = this.libraries.get(this.getLibraryKey(libName, commit));
    return library ? structuredClone(library) : undefined;
  }

  previewLibraryFromStores(
    metadata: LibraryInfoMetadata,
    importedEntries: StoreEntry[] = [],
    removeStoreKeys: string[] = []
  ): LibraryInfo | null {
    const stores = new Map(this.stores);
    for (const key of removeStoreKeys) stores.delete(key);
    for (const entry of importedEntries) {
      stores.set(this.getStoreKey(entry.libName, entry.commit, entry.platform), entry);
    }
    return deriveLibraryInfoFromStores(
      stores.values(),
      {
        ...metadata,
        lastAccess: metadata.lastAccess ?? new Date().toISOString(),
      },
      this.libraries.get(this.getLibraryKey(metadata.libName, metadata.commit))
    );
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

  async convertStoreLayoutToGeneralAtomically(
    newEntry: StoreEntry,
    oldEntries: StoreEntry[],
    migratedProjectHashes: string[]
  ): Promise<LibraryInfo> {
    const expectedProjects = [...new Set(oldEntries.flatMap((entry) => entry.usedBy))].sort();
    expect([...new Set(migratedProjectHashes)].sort()).toEqual(expectedProjects);
    for (const entry of oldEntries) {
      this.stores.delete(this.getStoreKey(entry.libName, entry.commit, entry.platform));
    }
    const convertedEntry = { ...newEntry, usedBy: [...migratedProjectHashes] };
    this.stores.set(
      this.getStoreKey(newEntry.libName, newEntry.commit, newEntry.platform),
      convertedEntry
    );
    const library = deriveLibraryInfoFromStores(
      this.stores.values(),
      { ...newEntry, lastAccess: newEntry.lastAccess },
      this.libraries.get(this.getLibraryKey(newEntry.libName, newEntry.commit))
    );
    if (!library) throw new Error('missing converted library');
    this.libraries.set(this.getLibraryKey(library.libName, library.commit), library);
    return structuredClone(library);
  }

  async convertStoreLayoutToPlatformsAtomically(
    newEntries: StoreEntry[],
    oldGeneralEntry: StoreEntry,
    migratedProjectHashes: string[],
    beforeRegistryWrite?: (snapshot: {
      entries: StoreEntry[];
      library: LibraryInfo;
    }) => Promise<void>
  ): Promise<LibraryInfo> {
    expect([...new Set(migratedProjectHashes)].sort()).toEqual(
      [...new Set(oldGeneralEntry.usedBy)].sort()
    );
    this.stores.delete(
      this.getStoreKey(oldGeneralEntry.libName, oldGeneralEntry.commit, oldGeneralEntry.platform)
    );
    for (const entry of newEntries) {
      this.stores.set(
        this.getStoreKey(entry.libName, entry.commit, entry.platform),
        { ...structuredClone(entry), usedBy: [] }
      );
    }
    const library = deriveLibraryInfoFromStores(
      this.stores.values(),
      { ...newEntries[0], lastAccess: newEntries[0].lastAccess },
      this.libraries.get(this.getLibraryKey(oldGeneralEntry.libName, oldGeneralEntry.commit))
    );
    if (!library) throw new Error('missing platform library');
    await beforeRegistryWrite?.({
      entries: structuredClone(newEntries),
      library: structuredClone(library),
    });
    this.libraries.set(this.getLibraryKey(library.libName, library.commit), library);
    return structuredClone(library);
  }

  async validateStoreLayoutConversionReferences(
    _libName: string,
    _commit: string,
    oldEntries: StoreEntry[],
    migratedProjectHashes: string[]
  ): Promise<void> {
    const expectedProjects = [...new Set(oldEntries.flatMap((entry) => entry.usedBy))].sort();
    expect([...new Set(migratedProjectHashes)].sort()).toEqual(expectedProjects);
  }

  async restoreStoreReplacementAtomically(
    entries: StoreEntry[],
    library: LibraryInfo | null
  ): Promise<void> {
    for (const entry of entries) {
      this.stores.set(
        this.getStoreKey(entry.libName, entry.commit, entry.platform),
        structuredClone(entry)
      );
    }
    const { libName, commit } = entries[0];
    const libraryKey = this.getLibraryKey(libName, commit);
    if (library) this.libraries.set(libraryKey, structuredClone(library));
    else this.libraries.delete(libraryKey);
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

async function writeGeneralWithNestedPlatform(context: TestContext): Promise<string> {
  await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'parent-general');
  const nestedCommit = 'bbbbbbbb';
  const nestedSource = path.join(context.sourcePath, 'dependencies', 'nestedLib');
  await fs.mkdir(path.join(nestedSource, '.git'), { recursive: true });
  await fs.writeFile(path.join(nestedSource, '.git', 'commit_hash'), nestedCommit);
  await writePlatform(nestedSource, 'nested-platform');
  return nestedCommit;
}

async function expectNestedImportAbsent(
  context: TestContext,
  nestedCommit: string
): Promise<void> {
  expect(
    [...context.registry.stores.keys()].some((key) =>
      key.startsWith(`nestedLib:${nestedCommit}:`)
    )
  ).toBe(false);
  expect(context.registry.libraries.has(`nestedLib:${nestedCommit}`)).toBe(false);
  await expect(
    fs.access(path.join(context.storePath, 'nestedLib', nestedCommit))
  ).rejects.toThrow();
}

async function seedLegacyEntry(
  context: TestContext,
  platform: string,
  content: string,
  metadata: Partial<StoreEntry> = {}
): Promise<void> {
  const contentPath = path.join(
    context.storePath,
    'libA',
    'commitA',
    platform === 'general' || platform === '_shared' ? '_shared' : platform
  );
  await fs.mkdir(contentPath, { recursive: true });
  await fs.writeFile(path.join(contentPath, 'old.txt'), content);
  context.registry.stores.set(`libA:commitA:${platform}`, {
    libName: 'libA',
    commit: 'commitA',
    platform,
    branch: 'legacy-branch',
    url: 'https://legacy.test/libA.git',
    size: 1,
    fileCount: 1,
    contentHash: 'legacy-v1-hash',
    usedBy: ['project-a'],
    createdAt: '2025-01-01T00:00:00.000Z',
    lastAccess: '2025-01-02T00:00:00.000Z',
    ...metadata,
  });
}

async function upgradeSeedToV2(context: TestContext, platform: string): Promise<void> {
  const contentPath = path.join(
    context.storePath,
    'libA',
    'commitA',
    platform === 'general' || platform === '_shared' ? '_shared' : platform
  );
  const integrity = await getDirectoryIntegrity(contentPath);
  const key = `libA:commitA:${platform}`;
  context.registry.stores.set(key, {
    ...context.registry.stores.get(key)!,
    ...integrity,
  });
}

function createLibrarySnapshot(
  size: number,
  overrides: Partial<LibraryInfo> = {}
): LibraryInfo {
  return {
    libName: 'libA',
    commit: 'commitA',
    branch: 'legacy-branch',
    url: 'https://legacy.test/libA.git',
    platforms: ['macOS'],
    size,
    isGeneral: false,
    referencedBy: [],
    createdAt: '2025-01-01T00:00:00.000Z',
    lastAccess: '2025-01-02T00:00:00.000Z',
    ...overrides,
  };
}

async function createPromotedReplacement(
  context: TestContext,
  oldLibrary: LibraryInfo | null,
  newLibraryOverrides: Partial<LibraryInfo> = {}
): Promise<{
  journal: StoreReplacementJournal;
  oldEntry: StoreEntry;
  newEntry: StoreEntry;
  newLibrary: LibraryInfo;
  targetPath: string;
  backupPath: string;
  journalPath: string;
}> {
  await seedLegacyEntry(context, 'macOS', 'old-content');
  if (oldLibrary) context.registry.libraries.set('libA:commitA', structuredClone(oldLibrary));
  const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
  const id = crypto.randomBytes(8).toString('hex');
  const commitRoot = path.join(context.storePath, 'libA', 'commitA');
  const targetPath = path.join(commitRoot, 'macOS');
  const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
  const stagingPath = path.join(stagingRoot, '0-macOS');
  const backupPath = path.join(commitRoot, `.tanmi-dock-replacement-${id}-0-backup`);
  await fs.mkdir(stagingPath, { recursive: true });
  await fs.writeFile(path.join(stagingPath, 'new.txt'), 'new-content');
  const integrity = await getDirectoryIntegrity(stagingPath);
  const newEntry = { ...oldEntry, ...integrity };
  const newLibrary = createLibrarySnapshot(integrity.size, {
    referencedBy: [...(oldLibrary?.referencedBy ?? [])],
    createdAt: oldLibrary?.createdAt ?? '2025-01-01T00:00:00.000Z',
    lastAccess: '2026-01-01T00:00:00.000Z',
    ...newLibraryOverrides,
  });
  const journal = await StoreReplacementJournal.create({
    id,
    libName: 'libA',
    commit: 'commitA',
    storePath: context.storePath,
    stagingRoot,
    oldLibrary: structuredClone(oldLibrary),
    targets: [{
      platform: 'macOS',
      sourcePath: context.sourcePath,
      stagingPath,
      targetPath,
      backupPath,
      state: 'planned',
      oldIntegrity: await getDirectoryIntegrity(targetPath),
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
  await journal.updateNewLibrary(newLibrary);
  await journal.updatePhase('promoted');
  return {
    journal,
    oldEntry,
    newEntry,
    newLibrary,
    targetPath,
    backupPath,
    journalPath: path.join(context.journalDir, 'replacements', `${id}.json`),
  };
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

  it('Registry 保存失败时恢复旧内容和旧完整性记录', async () => {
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

  it('中断发生在提升后、Registry 保存前时恢复旧目录和旧登记', async () => {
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
    await fs.rename(targetPath, backupPath);
    await journal.updateTarget(0, { state: 'backed-up' });
    await fs.rename(stagingPath, targetPath);
    await journal.updateTarget(0, { state: 'promoted' });
    await journal.updateNewLibrary(createLibrarySnapshot(newEntry.size));
    await journal.updatePhase('promoted');

    await expect(StoreImportService.recoverPending(
      context.registry as unknown as RegistryManager,
      context.storePath,
      { journalDir: context.journalDir }
    )).resolves.toBe(1);

    await expect(fs.readFile(path.join(targetPath, 'old.txt'), 'utf8')).resolves.toBe('old-content');
    await expect(fs.access(path.join(targetPath, 'new.txt'))).rejects.toThrow();
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
  });

  it('Registry 保存后目标异常时同时恢复旧目录、平台登记和库级容量', async () => {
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
    )).resolves.toBe(1);

    await expect(fs.readFile(path.join(replacement.targetPath, 'old.txt'), 'utf8'))
      .resolves.toBe('old-content');
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject(
      replacement.oldEntry
    );
    expect(context.registry.libraries.get('libA:commitA')).toEqual(oldLibrary);
    await expect(fs.access(replacement.journalPath)).rejects.toThrow();
  });

  it('替换回滚会恢复旧平台登记并保持旧库级登记缺失', async () => {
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
    )).resolves.toBe(1);

    expect(context.registry.stores.get('libA:commitA:macOS')).toEqual(replacement.oldEntry);
    expect(context.registry.libraries.get('libA:commitA')).toBeUndefined();
    await expect(fs.access(replacement.journalPath)).rejects.toThrow();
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

  it('将旧平台布局转换为 General，并在外层事务提交前保留备份', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: [] });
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
    await expect(
      fs.access(path.join(context.journalDir, 'layout-conversions'))
    ).rejects.toThrow();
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
    await seedLegacyEntry(context, 'macOS', 'old-platform', { usedBy: ['project-a'] });
    const oldEntry = structuredClone(context.registry.stores.get('libA:commitA:macOS')!);
    context.registry.libraries.set(
      'libA:commitA',
      createLibrarySnapshot(oldEntry.size, { referencedBy: ['project-a'] })
    );
    await fs.writeFile(path.join(context.sourcePath, 'general.txt'), 'new-general');

    await context.service.convertPlatformLayoutToGeneral(
      {
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        sourceKind: 'download',
      },
      ['project-a']
    );
    const generalEntry = context.registry.stores.get('libA:commitA:general')!;
    context.registry.stores.set('libA:commitA:general', {
      ...generalEntry,
      usedBy: ['project-a', 'project-a'],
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
    ).rejects.toThrow('Store 布局转换日志损坏');
    await expect(fs.readFile(corruptedPath, 'utf-8')).resolves.toBe('{"version":1');
  });

  it('将 General 布局转换为具体平台，并在外层事务提交前保留旧共享备份', async () => {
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
        branch: 'main',
        url: 'https://example.test/libA.git',
        sourceKind: 'download',
        platforms: ['macOS'],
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
});
