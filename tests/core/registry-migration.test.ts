import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Registry } from '../../src/types/index.js';

const testState = vi.hoisted(() => ({ registryPath: '' }));

vi.mock('../../src/core/platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/platform.js')>();
  return { ...actual, getRegistryPath: () => testState.registryPath };
});

vi.mock('../../src/core/config.js', () => ({
  ensureConfigDir: vi.fn(async () =>
    fs.mkdir(path.dirname(testState.registryPath), { recursive: true })
  ),
}));

vi.mock('../../src/utils/lock.js', () => ({
  withFileLock: vi.fn(async (_target: string, operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../src/utils/atomic-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/atomic-file.js')>();
  return { ...actual, writeTextFileAtomic: vi.fn(actual.writeTextFileAtomic) };
});

function createRegistry(overrides: Partial<Registry> = {}): Registry {
  return {
    version: '1.0.0',
    projects: {},
    libraries: {},
    stores: {},
    manualUnavailablePlatforms: {},
    ...overrides,
  };
}

function platformStore(overrides: Partial<Registry['stores'][string]> = {}) {
  return {
    libName: 'mylib',
    commit: 'commit1',
    platform: 'macOS',
    branch: 'main',
    url: 'https://example.com/mylib.git',
    size: 100,
    integrityVersion: 2,
    usedBy: [] as string[],
    createdAt: '2026-01-01',
    lastAccess: '2026-01-02',
    ...overrides,
  };
}

function legacyLibrary(referencedBy: string[]) {
  return {
    libName: 'mylib',
    commit: 'commit1',
    branch: 'main',
    url: 'https://example.com/mylib.git',
    platforms: ['macOS'],
    size: 100,
    isGeneral: false,
    referencedBy,
    createdAt: '2026-01-01',
    lastAccess: '2026-01-02',
  };
}

describe('migrateLegacyRegistry', () => {
  let testRoot: string;
  let storeRoot: string;

  beforeEach(async () => {
    vi.resetModules();
    testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-registry-migration-'));
    storeRoot = path.join(testRoot, 'store');
    testState.registryPath = path.join(testRoot, 'registry.json');
    await fs.mkdir(storeRoot, { recursive: true });
    const atomic = await import('../../src/utils/atomic-file.js');
    vi.mocked(atomic.writeTextFileAtomic).mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(testRoot, { recursive: true, force: true });
  });

  async function loadRegistry(document: Registry) {
    await fs.writeFile(testState.registryPath, JSON.stringify(document, null, 2));
    const { getRegistry } = await import('../../src/core/registry.js');
    const registry = getRegistry();
    await registry.load();
    return registry;
  }

  it('migrates valid legacy references and clears unlinked state atomically', async () => {
    const registry = await loadRegistry(
      createRegistry({
        projects: {
          project1: {
            path: '/project',
            configPath: 'codepac-dep.json',
            lastLinked: '2026-01-01',
            platforms: ['macOS'],
            dependencies: [],
          },
        },
        libraries: { 'mylib:commit1': legacyLibrary(['project1', 'missing-project']) },
        stores: {
          'mylib:commit1:macOS': platformStore({ unlinkedAt: 123 }),
        },
      })
    );
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    const result = await migrateLegacyRegistry(registry, storeRoot);

    expect(result).toEqual({
      referencesAdded: 1,
      referenceFieldsCleared: 1,
      sharedStoresAdded: 0,
      changed: true,
    });
    expect(registry.getStore('mylib:commit1:macOS')).toMatchObject({ usedBy: ['project1'] });
    expect(registry.getStore('mylib:commit1:macOS')).not.toHaveProperty('unlinkedAt');
    expect(registry.getLibrary('mylib:commit1')?.referencedBy).toEqual([]);
  });

  it('preserves legacy references when the Store registration is missing', async () => {
    const document = createRegistry({
      libraries: { 'mylib:commit1': legacyLibrary(['missing-project']) },
    });
    const registry = await loadRegistry(document);
    const atomic = await import('../../src/utils/atomic-file.js');
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    await expect(migrateLegacyRegistry(registry, storeRoot)).resolves.toEqual({
      referencesAdded: 0,
      referenceFieldsCleared: 0,
      sharedStoresAdded: 0,
      changed: false,
    });
    expect(registry.getRaw()).toEqual(document);
    expect(atomic.writeTextFileAtomic).not.toHaveBeenCalled();
  });

  it('persists a migration that only clears an obsolete reference field', async () => {
    const registry = await loadRegistry(
      createRegistry({
        libraries: { 'mylib:commit1': legacyLibrary(['missing-project']) },
        stores: { 'mylib:commit1:macOS': platformStore() },
      })
    );
    const atomic = await import('../../src/utils/atomic-file.js');
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    const result = await migrateLegacyRegistry(registry, storeRoot);

    expect(result).toMatchObject({
      referencesAdded: 0,
      referenceFieldsCleared: 1,
      changed: true,
    });
    expect(registry.getLibrary('mylib:commit1')?.referencedBy).toEqual([]);
    expect(atomic.writeTextFileAtomic).toHaveBeenCalledTimes(1);
  });

  it('preserves a whole commit that uses an unknown integrity version', async () => {
    const sharedPath = path.join(storeRoot, 'mylib', 'commit1', '_shared');
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'payload.bin'), 'payload');
    const document = createRegistry({
      projects: {
        project1: {
          path: '/project',
          configPath: 'codepac-dep.json',
          lastLinked: '2026-01-01',
          platforms: ['macOS'],
          dependencies: [],
        },
      },
      libraries: { 'mylib:commit1': legacyLibrary(['project1']) },
      stores: {
        'mylib:commit1:macOS': platformStore({ integrityVersion: 99 }),
      },
    });
    const registry = await loadRegistry(document);
    const atomic = await import('../../src/utils/atomic-file.js');
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    const result = await migrateLegacyRegistry(registry, storeRoot);

    expect(result.changed).toBe(false);
    expect(registry.getRaw()).toEqual(document);
    expect(atomic.writeTextFileAtomic).not.toHaveBeenCalled();
  });

  it('registers a non-empty shared directory and reconciles library capacity', async () => {
    const sharedPath = path.join(storeRoot, 'mylib', 'commit1', '_shared');
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'payload.bin'), 'payload');
    const registry = await loadRegistry(
      createRegistry({
        libraries: { 'mylib:commit1': legacyLibrary([]) },
        stores: { 'mylib:commit1:macOS': platformStore() },
      })
    );
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    const result = await migrateLegacyRegistry(registry, storeRoot);

    expect(result).toMatchObject({ sharedStoresAdded: 1, changed: true });
    expect(registry.getStore('mylib:commit1:_shared')).toMatchObject({
      platform: '_shared',
      branch: 'main',
      usedBy: [],
    });
    expect(registry.getStore('mylib:commit1:_shared')!.size).toBeGreaterThan(0);
    expect(registry.getLibrary('mylib:commit1')!.size).toBeGreaterThan(100);
  });

  it('keeps memory and disk unchanged when shared directory scanning fails', async () => {
    const document = createRegistry({
      libraries: { 'mylib:commit1': legacyLibrary([]) },
      stores: { 'mylib:commit1:macOS': platformStore() },
    });
    const registry = await loadRegistry(document);
    const diskBefore = await fs.readFile(testState.registryPath, 'utf-8');
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: 'EACCES' })
    );
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    await expect(migrateLegacyRegistry(registry, storeRoot)).rejects.toThrow('permission denied');

    expect(registry.getRaw()).toEqual(document);
    expect(await fs.readFile(testState.registryPath, 'utf-8')).toBe(diskBefore);
  });

  it('discards earlier draft changes when a later shared candidate scan fails', async () => {
    const firstLibrary = legacyLibrary(['project1']);
    const secondLibrary = {
      ...legacyLibrary([]),
      libName: 'secondlib',
      commit: 'commit2',
    };
    const firstStore = platformStore();
    const secondStore = platformStore({
      libName: 'secondlib',
      commit: 'commit2',
    });
    const document = createRegistry({
      projects: {
        project1: {
          path: '/project',
          configPath: 'codepac-dep.json',
          lastLinked: '2026-01-01',
          platforms: ['macOS'],
          dependencies: [],
        },
      },
      libraries: {
        'mylib:commit1': firstLibrary,
        'secondlib:commit2': secondLibrary,
      },
      stores: {
        'mylib:commit1:macOS': firstStore,
        'secondlib:commit2:macOS': secondStore,
      },
    });
    const firstShared = path.join(storeRoot, 'mylib', 'commit1', '_shared');
    const secondShared = path.join(storeRoot, 'secondlib', 'commit2', '_shared');
    await fs.mkdir(firstShared, { recursive: true });
    await fs.mkdir(secondShared, { recursive: true });
    await fs.writeFile(path.join(firstShared, 'payload.bin'), 'first');
    await fs.writeFile(path.join(secondShared, 'payload.bin'), 'second');
    const registry = await loadRegistry(document);
    const diskBefore = await fs.readFile(testState.registryPath, 'utf-8');
    const stat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
      if (String(target) === secondShared) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return stat(target);
    });
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    await expect(migrateLegacyRegistry(registry, storeRoot)).rejects.toThrow('permission denied');

    expect(registry.getRaw()).toEqual(document);
    expect(await fs.readFile(testState.registryPath, 'utf-8')).toBe(diskBefore);
  });

  it('keeps memory and disk unchanged when atomic saving fails', async () => {
    const document = createRegistry({
      projects: {
        project1: {
          path: '/project',
          configPath: 'codepac-dep.json',
          lastLinked: '2026-01-01',
          platforms: ['macOS'],
          dependencies: [],
        },
      },
      libraries: { 'mylib:commit1': legacyLibrary(['project1']) },
      stores: { 'mylib:commit1:macOS': platformStore() },
    });
    const registry = await loadRegistry(document);
    const diskBefore = await fs.readFile(testState.registryPath, 'utf-8');
    const atomic = await import('../../src/utils/atomic-file.js');
    vi.mocked(atomic.writeTextFileAtomic).mockRejectedValueOnce(new Error('save failed'));
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    await expect(migrateLegacyRegistry(registry, storeRoot)).rejects.toThrow('save failed');

    expect(registry.getRaw()).toEqual(document);
    expect(await fs.readFile(testState.registryPath, 'utf-8')).toBe(diskBefore);
  });

  it('is idempotent after references and shared registration are migrated', async () => {
    const sharedPath = path.join(storeRoot, 'mylib', 'commit1', '_shared');
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'payload.bin'), 'payload');
    const registry = await loadRegistry(
      createRegistry({
        projects: {
          project1: {
            path: '/project',
            configPath: 'codepac-dep.json',
            lastLinked: '2026-01-01',
            platforms: ['macOS'],
            dependencies: [],
          },
        },
        libraries: { 'mylib:commit1': legacyLibrary(['project1']) },
        stores: { 'mylib:commit1:macOS': platformStore() },
      })
    );
    const atomic = await import('../../src/utils/atomic-file.js');
    const { migrateLegacyRegistry } = await import('../../src/core/registry-migration.js');

    const first = await migrateLegacyRegistry(registry, storeRoot);
    const second = await migrateLegacyRegistry(registry, storeRoot);

    expect(first).toMatchObject({
      referencesAdded: 1,
      referenceFieldsCleared: 1,
      sharedStoresAdded: 1,
      changed: true,
    });
    expect(second).toEqual({
      referencesAdded: 0,
      referenceFieldsCleared: 0,
      sharedStoresAdded: 0,
      changed: false,
    });
    expect(atomic.writeTextFileAtomic).toHaveBeenCalledTimes(1);
  });
});
