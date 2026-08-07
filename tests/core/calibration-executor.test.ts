import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import { deriveLibraryInfoFromStores } from '../../src/core/registry.js';
import {
  CalibrationExecutionError,
  CalibrationExecutor,
} from '../../src/core/space/calibration-executor.js';
import { buildCalibrationPlan } from '../../src/core/space/calibration-planner.js';
import { CleanupExecutor } from '../../src/core/space/cleanup-executor.js';
import { buildStoreSpaceSnapshot } from '../../src/core/space/inventory.js';
import * as inventory from '../../src/core/space/inventory.js';
import * as logger from '../../src/utils/logger.js';
import type { LibraryInfo, ProjectInfo, Registry, StoreEntry } from '../../src/types/index.js';

function storeEntry(
  libName: string,
  commit: string,
  platform: string,
  size: number,
  usedBy: string[] = []
): StoreEntry {
  return {
    libName,
    commit,
    platform,
    branch: 'main',
    url: '',
    size,
    usedBy,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAccess: '2026-01-02T00:00:00.000Z',
  };
}

function library(libName: string, commit: string): LibraryInfo {
  return {
    libName,
    commit,
    branch: 'main',
    url: '',
    platforms: [],
    size: 0,
    referencedBy: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAccess: '2026-01-02T00:00:00.000Z',
  };
}

class MemoryRegistry {
  readonly mutateCalls = vi.fn();
  beforeMutation?: () => void;
  afterMutation?: () => void;

  constructor(readonly data: Registry) {}

  listStores(): StoreEntry[] {
    return Object.values(this.data.stores);
  }

  listLibraries(): LibraryInfo[] {
    return Object.values(this.data.libraries);
  }

  getStoreKey(libName: string, commit: string, platform: string): string {
    return `${libName}:${commit}:${platform}`;
  }

  getLibraryKey(libName: string, commit: string): string {
    return `${libName}:${commit}`;
  }

  getLibraryStoreKeys(libName: string, commit: string): string[] {
    const prefix = `${libName}:${commit}:`;
    return Object.keys(this.data.stores).filter((key) => key.startsWith(prefix));
  }

  getRaw(): Registry {
    return this.data;
  }

  getStore(key: string): StoreEntry | undefined {
    return this.data.stores[key];
  }

  removeStore(key: string): void {
    delete this.data.stores[key];
  }

  getLibrary(key: string): LibraryInfo | undefined {
    return this.data.libraries[key];
  }

  removeLibrary(key: string): void {
    delete this.data.libraries[key];
  }

  reconcileLibraryFromStores(metadata: LibraryInfo): LibraryInfo | null {
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const derived = deriveLibraryInfoFromStores(
      Object.values(this.data.stores),
      { ...metadata, lastAccess: metadata.lastAccess },
      this.data.libraries[key]
    );
    if (derived) this.data.libraries[key] = derived;
    else delete this.data.libraries[key];
    return derived;
  }

  async save(): Promise<void> {}

  async mutateAtomically(mutator: (draft: Registry) => void): Promise<void> {
    this.mutateCalls();
    this.beforeMutation?.();
    const draft = structuredClone(this.data);
    mutator(draft);
    Object.assign(this.data, draft);
    this.afterMutation?.();
  }
}

describe('calibration executor', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  async function createRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-calibration-executor-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    return root;
  }

  function createExecutor(registry: MemoryRegistry, root: string): CalibrationExecutor {
    return new CalibrationExecutor(
      registry as unknown as RegistryManager,
      root,
      new CleanupExecutor(registry as unknown as RegistryManager, root, {
        journalDir: path.join(root, '.journals'),
      })
    );
  }

  it('updates metadata atomically while retaining project dependencies', async () => {
    const root = await createRoot();
    for (const platform of ['macOS', '_shared']) {
      const platformPath = path.join(root, 'libA', 'commit-a', platform);
      await fs.mkdir(platformPath, { recursive: true });
      await fs.writeFile(path.join(platformPath, 'data.bin'), Buffer.alloc(8192));
    }
    const project: ProjectInfo = {
      path: '/project-a',
      configPath: 'codepac-dep.json',
      lastLinked: '2026-01-01',
      platforms: ['macOS'],
      dependencies: [
        {
          libName: 'libMissing',
          commit: 'commit-b',
          platform: 'android',
          linkedPath: '3rdparty/libMissing',
        },
      ],
    };
    const data: Registry = {
      version: '1.0.0',
      projects: { 'project-a': project },
      libraries: {
        'libA:commit-a': library('libA', 'commit-a'),
        'libMissing:commit-b': library('libMissing', 'commit-b'),
      },
      stores: {
        'libA:commit-a:macOS': storeEntry('libA', 'commit-a', 'macOS', 1),
        'libA:commit-a:general': storeEntry('libA', 'commit-a', 'general', 2, ['project-old']),
        'libA:commit-a:_shared': storeEntry('libA', 'commit-a', '_shared', 3, ['project-new']),
        'libMissing:commit-b:android': storeEntry('libMissing', 'commit-b', 'android', 4096, [
          'project-a',
        ]),
      },
      manualUnavailablePlatforms: {},
    };
    const registry = new MemoryRegistry(data);
    const snapshot = await buildStoreSpaceSnapshot(registry as unknown as RegistryManager, root, {
      mode: 'audit',
    });
    const plan = buildCalibrationPlan(snapshot);

    const result = await createExecutor(registry, root).execute(plan, {
      deleteUnregistered: false,
    });

    expect(result.metadataActionCount).toBe(3);
    expect(data.stores['libA:commit-a:macOS'].size).toBeGreaterThan(1);
    expect(data.stores['libA:commit-a:general']).toBeUndefined();
    expect(data.stores['libA:commit-a:_shared'].usedBy).toEqual(['project-new', 'project-old']);
    expect(data.libraries['libA:commit-a']).toMatchObject({
      platforms: ['macOS'],
      isGeneral: false,
      size:
        data.stores['libA:commit-a:macOS'].size +
        data.stores['libA:commit-a:_shared'].size,
    });
    expect(data.stores['libMissing:commit-b:android']).toBeUndefined();
    expect(data.libraries['libMissing:commit-b']).toBeUndefined();
    expect(data.projects['project-a'].dependencies).toHaveLength(1);
    expect(buildCalibrationPlan(result.finalSnapshot).actions).toHaveLength(0);
  });

  it('keeps validation and result verification independent from progress observer failures', async () => {
    const root = await createRoot();
    const data: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: {},
      stores: {},
      manualUnavailablePlatforms: {},
    };
    const registry = new MemoryRegistry(data);
    const snapshot = await buildStoreSpaceSnapshot(registry as unknown as RegistryManager, root, {
      mode: 'audit',
    });
    const plan = buildCalibrationPlan(snapshot);
    const stages: Array<'validate-plan' | 'verify-result'> = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(inventory, 'buildStoreSpaceSnapshot').mockImplementation(
      async (_registry, _storePath, options) => {
        options.onProgress?.({
          phase: 'completed',
          completedCommits: 0,
          totalCommits: 0,
        });
        return snapshot;
      }
    );

    const result = await createExecutor(registry, root).execute(plan, {
      deleteUnregistered: false,
      onProgress: (stage) => {
        stages.push(stage);
        throw new Error(`calibration display failed: ${stage}`);
      },
    });

    expect(result.finalSnapshot).toBe(snapshot);
    expect(stages).toEqual(['validate-plan', 'verify-result']);
  });

  it('preserves the structured calibration failure when final snapshot debug logging throws', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'libA', 'commit-a', 'macOS');
    await fs.mkdir(platformPath, { recursive: true });
    await fs.writeFile(path.join(platformPath, 'data.bin'), Buffer.alloc(8192));
    const data: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: { 'libA:commit-a': library('libA', 'commit-a') },
      stores: {
        'libA:commit-a:macOS': storeEntry('libA', 'commit-a', 'macOS', 1),
      },
      manualUnavailablePlatforms: {},
    };
    const registry = new MemoryRegistry(data);
    const snapshot = await buildStoreSpaceSnapshot(registry as unknown as RegistryManager, root, {
      mode: 'audit',
    });
    const plan = buildCalibrationPlan(snapshot);
    const snapshotCause = new Error('final snapshot failed');
    const debugCause = new Error('final snapshot debug failed');
    vi.spyOn(inventory, 'buildStoreSpaceSnapshot')
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(snapshotCause);
    const debugLog = vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (message.includes('校准结果快照失败')) throw debugCause;
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const thrown = await createExecutor(registry, root)
      .execute(plan, { deleteUnregistered: false })
      .catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CalibrationExecutionError);
    const calibrationError = thrown as CalibrationExecutionError;
    expect(calibrationError.execution).toEqual({
      planId: plan.id,
      metadataActionCount: plan.actions.length,
      lastSnapshot: snapshot,
      journalRetained: false,
    });
    expect(calibrationError.execution.cleanup).toBeUndefined();
    expect(calibrationError.cause).toBe(snapshotCause);
    expect(calibrationError.cause).not.toBe(debugCause);
    expect(debugLog).toHaveBeenCalledWith(expect.stringContaining('校准结果快照失败'));
  });

  it('rejects execution when project references change after the scan', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'libA', 'commit-a', 'wasm');
    await fs.mkdir(platformPath, { recursive: true });
    await fs.writeFile(path.join(platformPath, 'data.bin'), Buffer.alloc(8192));
    const data: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: {},
      stores: {},
      manualUnavailablePlatforms: {},
    };
    const registry = new MemoryRegistry(data);
    const snapshot = await buildStoreSpaceSnapshot(registry as unknown as RegistryManager, root, {
      mode: 'audit',
    });
    const plan = buildCalibrationPlan(snapshot);
    data.projects['project-a'] = {
      path: '/project-a',
      configPath: 'codepac-dep.json',
      lastLinked: '2026-01-01',
      platforms: ['wasm'],
      dependencies: [
        {
          libName: 'libA',
          commit: 'commit-a',
          platform: 'wasm',
          linkedPath: '3rdparty/libA',
        },
      ],
    };

    await expect(
      createExecutor(registry, root).execute(plan, { deleteUnregistered: true })
    ).rejects.toThrow('发生变化');
    expect(registry.mutateCalls).not.toHaveBeenCalled();
    await expect(fs.access(platformPath)).resolves.toBeUndefined();
  });

  it('stops metadata updates when an unknown integrity version appears before registry save', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'libA', 'commit-a', 'macOS');
    await fs.mkdir(platformPath, { recursive: true });
    await fs.writeFile(path.join(platformPath, 'data.bin'), Buffer.alloc(8192));
    const data: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: { 'libA:commit-a': library('libA', 'commit-a') },
      stores: {
        'libA:commit-a:macOS': storeEntry('libA', 'commit-a', 'macOS', 1),
      },
      manualUnavailablePlatforms: {},
    };
    const registry = new MemoryRegistry(data);
    const snapshot = await buildStoreSpaceSnapshot(registry as unknown as RegistryManager, root, {
      mode: 'audit',
    });
    const plan = buildCalibrationPlan(snapshot);
    registry.beforeMutation = () => {
      data.stores['libA:commit-a:macOS'].integrityVersion = 99;
    };

    await expect(
      createExecutor(registry, root).execute(plan, { deleteUnregistered: false })
    ).rejects.toThrow('登记保存前出现未知完整性版本');

    expect(data.stores['libA:commit-a:macOS'].size).toBe(1);
    expect(data.stores['libA:commit-a:macOS'].integrityVersion).toBe(99);
  });

  it('deletes only unreferenced platform directories and preserves shared content', async () => {
    const root = await createRoot();
    for (const platform of ['macOS', 'wasm', '_shared']) {
      const platformPath = path.join(root, 'libA', 'commit-a', platform);
      await fs.mkdir(platformPath, { recursive: true });
      await fs.writeFile(path.join(platformPath, 'data.bin'), Buffer.alloc(8192));
    }
    const data: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: { 'libA:commit-a': library('libA', 'commit-a') },
      stores: {
        'libA:commit-a:_shared': storeEntry('libA', 'commit-a', '_shared', 1),
      },
      manualUnavailablePlatforms: {},
    };
    const registry = new MemoryRegistry(data);
    const snapshot = await buildStoreSpaceSnapshot(registry as unknown as RegistryManager, root, {
      mode: 'audit',
    });
    const plan = buildCalibrationPlan(snapshot);

    const result = await createExecutor(registry, root).execute(plan, {
      deleteUnregistered: true,
    });

    expect(result.cleanup?.succeeded).toHaveLength(2);
    await expect(fs.access(path.join(root, 'libA', 'commit-a', 'macOS'))).rejects.toThrow();
    await expect(fs.access(path.join(root, 'libA', 'commit-a', 'wasm'))).rejects.toThrow();
    await expect(
      fs.access(path.join(root, 'libA', 'commit-a', '_shared'))
    ).resolves.toBeUndefined();
    expect(data.stores['libA:commit-a:_shared']).toBeDefined();
  });

  it('rechecks project dependencies inside the cleanup executor before deletion', async () => {
    const root = await createRoot();
    for (const platform of ['macOS', '_shared']) {
      const platformPath = path.join(root, 'libA', 'commit-a', platform);
      await fs.mkdir(platformPath, { recursive: true });
      await fs.writeFile(path.join(platformPath, 'data.bin'), Buffer.alloc(8192));
    }
    const data: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: { 'libA:commit-a': library('libA', 'commit-a') },
      stores: {
        'libA:commit-a:_shared': storeEntry('libA', 'commit-a', '_shared', 1),
      },
      manualUnavailablePlatforms: {},
    };
    const registry = new MemoryRegistry(data);
    const snapshot = await buildStoreSpaceSnapshot(registry as unknown as RegistryManager, root, {
      mode: 'audit',
    });
    const plan = buildCalibrationPlan(snapshot);
    registry.afterMutation = () => {
      data.projects['project-a'] = {
        path: '/project-a',
        configPath: 'codepac-dep.json',
        lastLinked: '2026-01-01',
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libA',
            commit: 'commit-a',
            platform: 'macOS',
            linkedPath: '3rdparty/libA',
          },
        ],
      };
    };

    const result = await createExecutor(registry, root).execute(plan, {
      deleteUnregistered: true,
    });

    expect(result.cleanup?.status).toBe('failed');
    expect(result.cleanup?.failed[0].message).toContain('删除前发生变化');
    await expect(fs.access(path.join(root, 'libA', 'commit-a', 'macOS'))).resolves.toBeUndefined();
  });
});
