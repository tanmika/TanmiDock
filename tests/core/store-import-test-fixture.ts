import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, expect, vi } from 'vitest';
import { StoreImportService } from '../../src/core/store-import.js';
import { StoreImportJournal } from '../../src/core/store-import-journal.js';
import { StoreReplacementJournal } from '../../src/core/store-replacement-journal.js';
import { StoreLayoutConversionJournal } from '../../src/core/store-layout-conversion-journal.js';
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
import type { LibraryInfo, ProjectInfo, StoreEntry } from '../../src/types/index.js';

class TestRegistry {
  readonly stores = new Map<string, StoreEntry>();
  readonly libraries = new Map<string, LibraryInfo>();
  readonly projects = new Map<string, ProjectInfo>();
  private persistedStores: Map<string, StoreEntry> | undefined;
  private persistedLibraries: Map<string, LibraryInfo> | undefined;
  private persistedProjects: Map<string, ProjectInfo> | undefined;
  failMerges = 0;

  getProjectsReferencingLibrary(libName: string, commit: string) {
    return [...this.projects].map(([projectHash, project]) => ({
      projectHash, project,
      dependencies: project.dependencies.filter(dep => dep.libName === libName && dep.commit === commit),
    })).filter(item => item.dependencies.length > 0);
  }

  getStoreKey(libName: string, commit: string, platform: string): string {
    return `${libName}:${commit}:${platform}`;
  }

  getLibraryKey(libName: string, commit: string): string {
    return `${libName}:${commit}`;
  }

  hashPath(projectPath: string): string {
    return crypto.createHash('md5').update(projectPath).digest('hex').slice(0, 12);
  }

  private replaceMap<T>(target: Map<string, T>, source: Map<string, T>): void {
    target.clear();
    for (const [key, value] of source) target.set(key, structuredClone(value));
  }

  private cloneMap<T>(source: Map<string, T>): Map<string, T> {
    return new Map(
      [...source].map(([key, value]) => [key, structuredClone(value)] as const)
    );
  }

  capturePersistedState(): void {
    this.persistedStores = this.cloneMap(this.stores);
    this.persistedLibraries = this.cloneMap(this.libraries);
    this.persistedProjects = this.cloneMap(this.projects);
  }

  private ensurePersistedState(): void {
    if (!this.persistedStores || !this.persistedLibraries || !this.persistedProjects) {
      this.capturePersistedState();
    }
  }

  private referencedProjects(
    libName: string,
    commit: string,
    oldEntries: StoreEntry[]
  ): string[] {
    const oldKeys = new Set(
      oldEntries.map((entry) => this.getStoreKey(entry.libName, entry.commit, entry.platform))
    );
    const persistedStores = this.persistedStores ?? this.stores;
    const persistedProjects = this.persistedProjects ?? this.projects;
    const referenced = new Set(
      [...oldKeys].flatMap((key) => persistedStores.get(key)?.usedBy ?? [])
    );
    for (const [projectHash, project] of persistedProjects) {
      if (
        project.dependencies.some(
          (dependency) => dependency.libName === libName && dependency.commit === commit
        ) ||
        project.implicitStoreReferences?.some((reference) =>
          reference.storeKeys.some((key) => oldKeys.has(key))
        )
      ) referenced.add(projectHash);
    }
    return [...referenced].sort();
  }

  private assertEntries(target: Map<string, StoreEntry>, oldEntries: StoreEntry[]): void {
    const { libName, commit } = oldEntries[0];
    const expected = new Map(
      oldEntries.map((entry) => [
        this.getStoreKey(entry.libName, entry.commit, entry.platform),
        entry,
      ])
    );
    const actual = new Map(
      [...target].filter(
        ([, entry]) => entry.libName === libName && entry.commit === commit
      )
    );
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
    for (const [key, entry] of expected) expect(actual.get(key)).toEqual(entry);
  }

  private async validateGeneralMigrationReferences(
    libName: string,
    commit: string,
    oldEntries: StoreEntry[],
    migratedProjectHashes: string[]
  ): Promise<string[]> {
    this.ensurePersistedState();
    this.assertEntries(this.persistedStores!, oldEntries);
    const expectedProjects = this.referencedProjects(libName, commit, oldEntries);
    expect([...new Set(migratedProjectHashes)].sort()).toEqual(expectedProjects);
    const oldKeys = new Set(
      oldEntries.map((entry) => this.getStoreKey(entry.libName, entry.commit, entry.platform))
    );
    const generalKey = this.getStoreKey(libName, commit, 'general');
    for (const projectHash of expectedProjects) {
      const project = await this.requireProject(projectHash);
      const persistedProject = this.persistedProjects!.get(projectHash);
      if (!persistedProject || this.hashPath(persistedProject.path) !== projectHash) {
        throw new Error(`invalid persisted project: ${projectHash}`);
      }
      const matching = project.dependencies.filter(
        (dependency) => dependency.libName === libName && dependency.commit === commit
      );
      const implicitKeys = project.implicitStoreReferences?.flatMap(
        (reference) => reference.storeKeys
      ) ?? [];
      if (implicitKeys.some((key) => oldKeys.has(key))) throw new Error(`old implicit: ${projectHash}`);
      const directMigrated = matching.length > 0 &&
        matching.every((dependency) => dependency.platform === 'general');
      if (!directMigrated && !implicitKeys.includes(generalKey)) {
        throw new Error(`missing general reference: ${projectHash}`);
      }
    }
    return expectedProjects;
  }

  private async requireProject(projectHash: string): Promise<ProjectInfo> {
    const project = this.projects.get(projectHash);
    if (!project || this.hashPath(project.path) !== projectHash) {
      throw new Error(`invalid project: ${projectHash}`);
    }
    await fs.access(project.path);
    return project;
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
    return [...(this.persistedStores ?? this.stores).values()]
      .filter((entry) => entry.libName === libName && entry.commit === commit)
      .map((entry) => structuredClone(entry));
  }

  getPersistedLibrary(libName: string, commit: string): LibraryInfo | undefined {
    const library = (this.persistedLibraries ?? this.libraries).get(
      this.getLibraryKey(libName, commit)
    );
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
    this.ensurePersistedState();
    const now = Date.now();
    const mergeState = (
      sourceStores: Map<string, StoreEntry>,
      sourceLibraries: Map<string, LibraryInfo>
    ): { stores: Map<string, StoreEntry>; libraries: Map<string, LibraryInfo> } => {
      const nextStores = this.cloneMap(sourceStores);
      const nextLibraries = this.cloneMap(sourceLibraries);
      const metadataByCommit = new Map<string, LibraryInfoMetadata>();
      const rememberMetadata = (metadata: LibraryInfoMetadata): void => {
        metadataByCommit.set(this.getLibraryKey(metadata.libName, metadata.commit), metadata);
      };
      for (const key of removeStoreKeys) {
        const existing = nextStores.get(key);
        if (existing && (existing.usedBy ?? []).length > 0) throw new Error(`referenced: ${key}`);
      }
      for (const key of removeStoreKeys) {
        const existing = nextStores.get(key);
        if (existing) rememberMetadata(existing);
        nextStores.delete(key);
      }
      for (const entry of entries) {
        rememberMetadata(entry);
        const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
        const existing = nextStores.get(key);
        const merged = {
          ...entry,
          usedBy: [...(existing?.usedBy ?? entry.usedBy ?? [])],
          createdAt: existing?.createdAt ?? entry.createdAt,
          lastAccess: entry.lastAccess,
        };
        if (merged.usedBy.length > 0) delete merged.unlinkedAt;
        else merged.unlinkedAt = existing?.unlinkedAt ?? entry.unlinkedAt ?? now;
        nextStores.set(key, merged);
      }
      for (const library of libraries) rememberMetadata(library);
      for (const [key, metadata] of metadataByCommit) {
        const derived = deriveLibraryInfoFromStores(
          nextStores.values(),
          { ...metadata, lastAccess: metadata.lastAccess ?? new Date().toISOString() },
          nextLibraries.get(key)
        );
        if (derived) nextLibraries.set(key, derived);
        else nextLibraries.delete(key);
      }
      return { stores: nextStores, libraries: nextLibraries };
    };
    const current = mergeState(this.stores, this.libraries);
    const persisted = mergeState(this.persistedStores!, this.persistedLibraries!);
    this.replaceMap(this.stores, current.stores);
    this.replaceMap(this.libraries, current.libraries);
    this.persistedStores = persisted.stores;
    this.persistedLibraries = persisted.libraries;
  }

  async convertStoreLayoutToGeneralAtomically(
    newEntry: StoreEntry,
    oldEntries: StoreEntry[],
    migratedProjectHashes: string[]
  ): Promise<LibraryInfo> {
    const expectedProjects = await this.validateGeneralMigrationReferences(
      newEntry.libName,
      newEntry.commit,
      oldEntries,
      migratedProjectHashes
    );
    const diskStores = this.cloneMap(this.persistedStores!);
    const diskLibraries = this.cloneMap(this.persistedLibraries!);
    const diskProjects = this.cloneMap(this.persistedProjects!);
    for (const entry of oldEntries) {
      diskStores.delete(this.getStoreKey(entry.libName, entry.commit, entry.platform));
    }
    const convertedEntry = {
      ...structuredClone(newEntry),
      usedBy: [...expectedProjects],
      ...(expectedProjects.length > 0 ? { unlinkedAt: undefined } : {}),
    };
    diskStores.set(
      this.getStoreKey(newEntry.libName, newEntry.commit, newEntry.platform),
      convertedEntry
    );
    const library = deriveLibraryInfoFromStores(
      diskStores.values(),
      { ...newEntry, lastAccess: newEntry.lastAccess },
      diskLibraries.get(this.getLibraryKey(newEntry.libName, newEntry.commit))
    );
    if (!library) throw new Error('missing converted library');
    const libraryKey = this.getLibraryKey(library.libName, library.commit);
    diskLibraries.set(libraryKey, library);
    for (const projectHash of expectedProjects) {
      diskProjects.set(projectHash, structuredClone(this.projects.get(projectHash)!));
    }

    const currentStores = this.cloneMap(this.stores);
    for (const entry of oldEntries) {
      currentStores.delete(this.getStoreKey(entry.libName, entry.commit, entry.platform));
    }
    currentStores.set(
      this.getStoreKey(newEntry.libName, newEntry.commit, newEntry.platform),
      structuredClone(convertedEntry)
    );
    const currentLibraries = this.cloneMap(this.libraries);
    currentLibraries.set(libraryKey, structuredClone(library));
    this.replaceMap(this.stores, currentStores);
    this.replaceMap(this.libraries, currentLibraries);
    this.persistedStores = diskStores;
    this.persistedLibraries = diskLibraries;
    this.persistedProjects = diskProjects;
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
    this.ensurePersistedState();
    this.assertEntries(this.stores, [oldGeneralEntry]);
    this.assertEntries(this.persistedStores!, [oldGeneralEntry]);
    const expectedProjects = this.referencedProjects(
      oldGeneralEntry.libName,
      oldGeneralEntry.commit,
      [oldGeneralEntry]
    );
    expect([...new Set(migratedProjectHashes)].sort()).toEqual(expectedProjects);
    const concreteKeys = new Set(
      newEntries
        .filter((entry) => entry.platform !== '_shared' && entry.platform !== 'general')
        .map((entry) => this.getStoreKey(entry.libName, entry.commit, entry.platform))
    );
    const usedByByKey = new Map([...concreteKeys].map((key) => [key, [] as string[]]));
    const generalKey = this.getStoreKey(
      oldGeneralEntry.libName,
      oldGeneralEntry.commit,
      oldGeneralEntry.platform
    );
    for (const projectHash of expectedProjects) {
      const project = await this.requireProject(projectHash);
      const persistedProject = this.persistedProjects!.get(projectHash);
      if (!persistedProject || this.hashPath(persistedProject.path) !== projectHash) {
        throw new Error(`invalid persisted project: ${projectHash}`);
      }
      const matching = project.dependencies.filter(
        (dependency) =>
          dependency.libName === oldGeneralEntry.libName &&
          dependency.commit === oldGeneralEntry.commit
      );
      const implicitKeys = project.implicitStoreReferences?.flatMap(
        (reference) => reference.storeKeys
      ) ?? [];
      if (matching.some((dependency) => dependency.platform === 'general') ||
          implicitKeys.includes(generalKey)) {
        throw new Error(`general reference remains: ${projectHash}`);
      }
      const projectKeys = new Set([
        ...matching.map((dependency) =>
          this.getStoreKey(dependency.libName, dependency.commit, dependency.platform)
        ),
        ...implicitKeys.filter((key) => concreteKeys.has(key)),
      ]);
      if (projectKeys.size === 0 || [...projectKeys].some((key) => !concreteKeys.has(key))) {
        throw new Error(`missing platform reference: ${projectHash}`);
      }
      for (const key of projectKeys) usedByByKey.get(key)!.push(projectHash);
    }
    const convertedEntries = newEntries.map((entry) => {
      const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
      const usedBy = entry.platform === '_shared'
        ? []
        : [...new Set(usedByByKey.get(key) ?? [])].sort();
      return {
        ...structuredClone(entry),
        usedBy,
        ...(usedBy.length > 0 ? { unlinkedAt: undefined } : {}),
      };
    });
    const diskStores = this.cloneMap(this.persistedStores!);
    const diskLibraries = this.cloneMap(this.persistedLibraries!);
    const diskProjects = this.cloneMap(this.persistedProjects!);
    diskStores.delete(generalKey);
    for (const entry of convertedEntries) {
      diskStores.set(
        this.getStoreKey(entry.libName, entry.commit, entry.platform),
        structuredClone(entry)
      );
    }
    const library = deriveLibraryInfoFromStores(
      diskStores.values(),
      { ...convertedEntries[0], lastAccess: convertedEntries[0].lastAccess },
      diskLibraries.get(this.getLibraryKey(oldGeneralEntry.libName, oldGeneralEntry.commit))
    );
    if (!library) throw new Error('missing platform library');
    await beforeRegistryWrite?.({
      entries: structuredClone(convertedEntries),
      library: structuredClone(library),
    });
    const libraryKey = this.getLibraryKey(library.libName, library.commit);
    diskLibraries.set(libraryKey, library);
    for (const projectHash of expectedProjects) {
      diskProjects.set(projectHash, structuredClone(this.projects.get(projectHash)!));
    }

    const currentStores = this.cloneMap(this.stores);
    currentStores.delete(generalKey);
    for (const entry of convertedEntries) {
      currentStores.set(
        this.getStoreKey(entry.libName, entry.commit, entry.platform),
        structuredClone(entry)
      );
    }
    const currentLibraries = this.cloneMap(this.libraries);
    currentLibraries.set(libraryKey, structuredClone(library));
    this.replaceMap(this.stores, currentStores);
    this.replaceMap(this.libraries, currentLibraries);
    this.persistedStores = diskStores;
    this.persistedLibraries = diskLibraries;
    this.persistedProjects = diskProjects;
    return structuredClone(library);
  }

  async validateStoreLayoutConversionReferences(
    libName: string,
    commit: string,
    oldEntries: StoreEntry[],
    migratedProjectHashes: string[]
  ): Promise<void> {
    await this.validateGeneralMigrationReferences(
      libName,
      commit,
      oldEntries,
      migratedProjectHashes
    );
  }

  async restoreStoreReplacementAtomically(
    entries: StoreEntry[],
    library: LibraryInfo | null
  ): Promise<void> {
    this.ensurePersistedState();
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
    for (const entry of entries) {
      this.persistedStores!.set(
        this.getStoreKey(entry.libName, entry.commit, entry.platform),
        structuredClone(entry)
      );
    }
    if (library) this.persistedLibraries!.set(libraryKey, structuredClone(library));
    else this.persistedLibraries!.delete(libraryKey);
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

async function seedExcludedDependency(
  context: TestContext,
  platform = '_shared',
  libName = 'Lz4'
): Promise<{ linkPath: string; targetPath: string; storeKey: string }> {
  const commit = 'dc1bce25f43c2c888bd1133c3555b443559d523a';
  const storeDirectory = path.join(context.storePath, libName, commit,
    platform === 'general' ? '_shared' : platform);
  const targetPath = path.join(storeDirectory, '.git');
  await fs.mkdir(targetPath, { recursive: true });
  await fs.writeFile(path.join(targetPath, 'commit_hash'), commit);
  const storeKey = context.registry.getStoreKey(libName, commit, platform);
  context.registry.stores.set(storeKey, {
    libName,
    commit,
    platform,
    branch: 'main',
    url: 'https://example.test/nested.git',
    ...await getDirectoryIntegrity(storeDirectory),
    usedBy: ['project-a'],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAccess: '2026-01-01T00:00:00.000Z',
  });
  const linkPath = path.join(context.storePath, 'libA', 'commitA', '_shared',
    'dependencies', 'Lz4', '.git');
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  await fs.symlink(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  return { linkPath, targetPath, storeKey };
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


export {
  crypto,
  fs,
  os,
  path,
  expect,
  vi,
  StoreImportService,
  StoreImportJournal,
  StoreReplacementJournal,
  StoreLayoutConversionJournal,
  StorePlatformLayoutConversionJournal,
  getDirectoryIntegrity,
  TestRegistry,
  createContext,
  writePlatform,
  writeGeneralWithNestedPlatform,
  expectNestedImportAbsent,
  seedLegacyEntry,
  seedExcludedDependency,
  upgradeSeedToV2,
  createLibrarySnapshot,
  createPromotedReplacement,
  createPromotedRecoveryJournal,
  roots,
};
export type {
  StorePlatformLayoutConversionJournalData,
  StorePlatformLayoutConversionPhase,
  RegistryManager,
  LibraryInfo,
  StoreEntry,
  TestContext,
};
