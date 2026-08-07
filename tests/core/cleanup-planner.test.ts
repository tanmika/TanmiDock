import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import { buildCleanupPlan } from '../../src/core/space/cleanup-planner.js';
import { buildStoreSpaceSnapshot } from '../../src/core/space/inventory.js';
import { SpaceService } from '../../src/core/space/service.js';
import type { StoreEntry } from '../../src/types/index.js';

function entry(platform: string, size: number): StoreEntry {
  return {
    libName: 'libA',
    commit: 'commit-a',
    platform,
    branch: 'main',
    url: 'https://example.com/libA.git',
    size,
    usedBy: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAccess: '2026-01-01T00:00:00.000Z',
  };
}

function registry(stores: StoreEntry[]): RegistryManager {
  const storeMap = new Map(
    stores.map((store) => [`${store.libName}:${store.commit}:${store.platform}`, store])
  );
  return {
    listStores: () => stores,
    listLibraries: () => [],
    getStoreKey: (libName: string, commit: string, platform: string) =>
      `${libName}:${commit}:${platform}`,
    getLibraryStoreKeys: (libName: string, commit: string) =>
      [...storeMap.keys()].filter((key) => key.startsWith(`${libName}:${commit}:`)),
    getStore: (key: string) => storeMap.get(key),
    getRaw: () => ({ projects: {} }),
  } as unknown as RegistryManager;
}

describe('cleanup planner', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  async function createStore(extra = false): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-cleanup-plan-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    for (const platform of ['macOS', 'iOS', '_shared']) {
      await fs.mkdir(path.join(root, 'libA', 'commit-a', platform), { recursive: true });
      await fs.writeFile(
        path.join(root, 'libA', 'commit-a', platform, 'data.bin'),
        Buffer.alloc(4096)
      );
    }
    if (extra) {
      await fs.mkdir(path.join(root, 'libA', 'commit-a', 'manual-data'));
    }
    return root;
  }

  it('creates one commit deletion for all platforms and shared content', async () => {
    const root = await createStore();
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );

    const plan = buildCleanupPlan(
      {
        reason: 'unreferenced',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
        requireUnreferenced: true,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0].deleteKind).toBe('commit');
    expect(plan.groups[0].storeKeys).toHaveLength(3);
    expect(plan.expectedRelease.bytes).toBe(snapshot.commits[0].measured?.bytes);
  });

  it('protects the whole commit when any platform uses an unknown integrity version', async () => {
    const root = await createStore();
    const futureEntry = entry('iOS', 200);
    futureEntry.integrityVersion = 99;
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), futureEntry, entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );

    const plan = buildCleanupPlan(
      {
        reason: 'repair',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: ['macOS'] }],
        requireUnreferenced: false,
      },
      snapshot
    );

    expect(plan.groups).toEqual([]);
    expect(plan.warnings).toContainEqual(expect.stringContaining(
      'libA/commit-a 使用未知完整性版本，整个库版本已保留；entries=iOS:v99'
    ));
  });

  it('protects an unknown integrity version from automatic cleanup', async () => {
    const root = await createStore();
    const unknown = { ...entry('macOS', 100), integrityVersion: 99 };
    const service = new SpaceService(registry([unknown]), root);

    const protectedPlan = await service.buildCleanupPlan({
      reason: 'unreferenced',
      selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
      requireUnreferenced: true,
    });
    expect(protectedPlan.groups).toEqual([]);
    expect(protectedPlan.warnings).toContainEqual(
      expect.stringContaining('未知完整性版本')
    );

    const resetPlan = await service.buildCleanupPlan({
      reason: 'reset',
      selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
      requireUnreferenced: false,
      allowUnknownContent: true,
      allowUnknownIntegrityVersion: true,
    });
    expect(resetPlan.groups).toHaveLength(1);
    expect(resetPlan.allowUnknownIntegrityVersion).toBe(true);

    const manualPlan = await service.buildCleanupPlan({
      reason: 'manual',
      selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
      requireUnreferenced: false,
      allowUnknownContent: true,
      allowUnknownIntegrityVersion: true,
    });
    expect(manualPlan.groups).toEqual([]);
    expect(manualPlan.allowUnknownIntegrityVersion).toBe(false);
    expect(manualPlan.warnings).toContainEqual(expect.stringContaining('未知完整性版本'));
  });

  it('keeps shared content when only one platform is selected', async () => {
    const root = await createStore();
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );

    const plan = buildCleanupPlan(
      {
        reason: 'manual',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: ['macOS'] }],
        requireUnreferenced: false,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0].deleteKind).toBe('platform');
    expect(plan.groups[0].platform).toBe('macOS');
    expect(plan.groups[0].storeKeys).toEqual(['libA:commit-a:macOS']);
  });

  it('creates a registry-only group when the registered Store directory is missing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-cleanup-plan-missing-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const snapshot = await buildStoreSpaceSnapshot(registry([entry('macOS', 100)]), root, {
      mode: 'targeted',
      targets: [{ libName: 'libA', commit: 'commit-a' }],
    });

    const plan = buildCleanupPlan(
      {
        reason: 'repair',
        selections: [
          { id: { libName: 'libA', commit: 'commit-a' }, platforms: ['macOS'] },
        ],
        requireUnreferenced: false,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0]).toMatchObject({
      deleteKind: 'registry-only',
      expectedRelease: {
        bytes: 0,
        quality: 'exact',
        reason: '目录不存在',
      },
    });
    expect(plan.groups[0].targetPath).toBeUndefined();
  });

  it('skips a newly referenced platform with complete evidence and keeps other cleanup groups', async () => {
    const root = await createStore();
    const macOS = entry('macOS', 100);
    macOS.usedBy = ['project-a'];
    const snapshot = await buildStoreSpaceSnapshot(
      registry([macOS, entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );

    const plan = buildCleanupPlan(
      {
        reason: 'unreferenced',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
        requireUnreferenced: true,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0]).toMatchObject({ deleteKind: 'platform', platform: 'iOS' });
    expect(plan.warnings).toContainEqual(expect.stringContaining(
      'libA/commit-a/macOS 仍被项目引用，已跳过'
    ));
    expect(plan.warnings[0]).toContain('projects=project-a');
    expect(plan.warnings[0]).toContain('store-entry:project=project-a');
  });

  it('keeps platform boundaries when every platform is selected for calibration', async () => {
    const root = await createStore();
    const snapshot = await buildStoreSpaceSnapshot(registry([entry('_shared', 300)]), root, {
      mode: 'audit',
    });

    const plan = buildCleanupPlan(
      {
        reason: 'repair',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: ['macOS', 'iOS'] }],
        requireUnreferenced: true,
        preservePlatformBoundaries: true,
      },
      snapshot
    );

    expect(plan.groups.map((group) => group.deleteKind)).toEqual(['platform', 'platform']);
    expect(plan.groups.some((group) => group.targetPath?.endsWith('_shared'))).toBe(false);
  });

  it('does not silently remove unknown content with automatic cleanup', async () => {
    const root = await createStore(true);
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );

    const plan = buildCleanupPlan(
      {
        reason: 'unreferenced',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
        requireUnreferenced: true,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(2);
    expect(plan.groups.every((group) => group.deleteKind === 'platform')).toBe(true);
    expect(plan.warnings[0]).toContain('未登记内容');
  });

  it('does not promote a partial commit measurement to a whole commit deletion', async () => {
    const root = await createStore();
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );
    snapshot.commits[0].measured = {
      ...snapshot.commits[0].measured!,
      quality: 'partial',
      reason: 'permission denied',
    };

    const plan = buildCleanupPlan(
      {
        reason: 'unreferenced',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
        requireUnreferenced: true,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(2);
    expect(plan.groups.every((group) => group.deleteKind === 'platform')).toBe(true);
    expect(plan.warnings).toContainEqual(expect.stringContaining(
      'libA/commit-a/all 空间测量未完成，已跳过'
    ));
  });

  it('skips a partial platform measurement and keeps exact platform cleanup groups', async () => {
    const root = await createStore();
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );
    const macOS = snapshot.commits[0].segments.find((segment) => segment.platform === 'macOS')!;
    macOS.measured = {
      ...macOS.measured!,
      quality: 'partial',
      reason: 'input/output error',
    };

    const plan = buildCleanupPlan(
      {
        reason: 'unreferenced',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
        requireUnreferenced: true,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0]).toMatchObject({ deleteKind: 'platform', platform: 'iOS' });
    expect(plan.warnings).toContainEqual(expect.stringContaining(
      'libA/commit-a/macOS 空间测量未完成，已跳过'
    ));
  });

  it('does not promote exact platforms when the shared segment measurement is partial', async () => {
    const root = await createStore();
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );
    const shared = snapshot.commits[0].segments.find((segment) => segment.kind === 'shared')!;
    shared.measured = {
      ...shared.measured!,
      quality: 'partial',
      reason: 'shared permission denied',
    };

    const plan = buildCleanupPlan(
      {
        reason: 'unreferenced',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
        requireUnreferenced: true,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(2);
    expect(plan.groups.every((group) => group.deleteKind === 'platform')).toBe(true);
    expect(plan.warnings).toContainEqual(expect.stringContaining(
      'libA/commit-a/_shared 空间测量未完成，已跳过'
    ));
  });

  it('includes shared segment during explicit shared repair while preserving unknown content', async () => {
    const root = await createStore(true);
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );

    const plan = buildCleanupPlan(
      {
        reason: 'repair',
        selections: [
          {
            id: { libName: 'libA', commit: 'commit-a' },
            platforms: 'all',
            includeShared: true,
          },
        ],
        requireUnreferenced: false,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(3);
    expect(plan.groups.map((group) => group.deleteKind)).toEqual([
      'platform',
      'platform',
      'shared',
    ]);
    expect(plan.groups.every((group) => group.libraryKey === undefined)).toBe(true);
    expect(plan.groups.some((group) => group.targetPath?.includes('manual-data'))).toBe(false);
  });

  it('rejects shared deletion with a partial platform selection', async () => {
    const root = await createStore();
    const snapshot = await buildStoreSpaceSnapshot(
      registry([entry('macOS', 100), entry('iOS', 200), entry('_shared', 300)]),
      root,
      { mode: 'targeted', targets: [{ libName: 'libA', commit: 'commit-a' }] }
    );

    expect(() =>
      buildCleanupPlan(
        {
          reason: 'repair',
          selections: [
            {
              id: { libName: 'libA', commit: 'commit-a' },
              platforms: ['macOS'],
              includeShared: true,
            },
          ],
          requireUnreferenced: false,
        },
        snapshot
      )
    ).toThrow('shared 段只能与整版本平台选择一起清理');
  });

  it('removes registered General content but preserves unknown children', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-cleanup-plan-general-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'libA', 'commit-a', '_shared'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'libA', 'commit-a', '_shared', 'data.bin'),
      Buffer.alloc(4096)
    );
    await fs.mkdir(path.join(root, 'libA', 'commit-a', 'manual-data'));
    const snapshot = await buildStoreSpaceSnapshot(registry([entry('general', 300)]), root, {
      mode: 'targeted',
      targets: [{ libName: 'libA', commit: 'commit-a' }],
    });

    const plan = buildCleanupPlan(
      {
        reason: 'repair',
        selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: 'all' }],
        requireUnreferenced: false,
      },
      snapshot
    );

    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0].deleteKind).toBe('shared');
    expect(plan.groups[0].platform).toBe('general');
    expect(plan.groups[0].targetPath).toContain('_shared');
  });
});
