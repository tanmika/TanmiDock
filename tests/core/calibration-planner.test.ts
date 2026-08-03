import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import { buildCalibrationPlan } from '../../src/core/space/calibration-planner.js';
import { buildStoreSpaceSnapshot } from '../../src/core/space/inventory.js';
import type { LibraryInfo, ProjectInfo, Registry, StoreEntry } from '../../src/types/index.js';

function entry(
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

function registry(data: Registry): RegistryManager {
  return {
    listStores: () => Object.values(data.stores),
    listLibraries: () => Object.values(data.libraries),
    getStoreKey: (libName: string, commit: string, platform: string) =>
      `${libName}:${commit}:${platform}`,
    getRaw: () => data,
  } as unknown as RegistryManager;
}

describe('calibration planner', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  async function tempStore(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-calibration-plan-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    return root;
  }

  it('plans size refresh, missing removal, duplicate merge and protected unregistered content', async () => {
    const root = await tempStore();
    const commitPath = path.join(root, 'libA', 'commit-a');
    for (const platform of ['macOS', 'iOS', 'wasm', '_shared']) {
      await fs.mkdir(path.join(commitPath, platform), { recursive: true });
      await fs.writeFile(path.join(commitPath, platform, 'data.bin'), Buffer.alloc(8192));
    }
    await fs.writeFile(path.join(commitPath, '.DS_Store'), 'metadata');

    const project: ProjectInfo = {
      path: path.join(root, 'project'),
      configPath: 'codepac-dep.json',
      lastLinked: '2026-01-01',
      platforms: ['iOS'],
      dependencies: [
        {
          libName: 'libA',
          commit: 'commit-a',
          platform: 'iOS',
          linkedPath: '3rdparty/libA',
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
        'libA:commit-a:macOS': entry('libA', 'commit-a', 'macOS', 1),
        'libA:commit-a:general': entry('libA', 'commit-a', 'general', 2, ['project-old']),
        'libA:commit-a:_shared': entry('libA', 'commit-a', '_shared', 3, ['project-new']),
        'libMissing:commit-b:android': entry('libMissing', 'commit-b', 'android', 4096),
      },
      manualUnavailablePlatforms: {},
    };

    const snapshot = await buildStoreSpaceSnapshot(registry(data), root, { mode: 'audit' });
    const plan = buildCalibrationPlan(snapshot);

    expect(plan.summary.changedCount).toBe(1);
    expect(plan.summary.missingCount).toBe(1);
    expect(plan.summary.duplicateSharedCount).toBe(1);
    expect(plan.summary.ignoredArtifactCount).toBe(1);
    expect(plan.unregistered.totalCount).toBe(2);
    expect(plan.unregistered.deletableCount).toBe(1);
    expect(plan.unregistered.protectedCount).toBe(1);
    expect(
      plan.unregistered.targets.find((target) => target.platform === 'iOS')?.referenceStatus
    ).toBe('referenced');

    const duplicate = plan.actions.find((action) => action.kind === 'merge-duplicate-shared');
    expect(duplicate).toMatchObject({
      kind: 'merge-duplicate-shared',
      canonicalStoreKey: 'libA:commit-a:_shared',
      removedStoreKeys: ['libA:commit-a:general'],
    });
    if (duplicate?.kind === 'merge-duplicate-shared') {
      expect(duplicate.mergedEntry.usedBy).toEqual(['project-a', 'project-new', 'project-old']);
    }
  });

  it('keeps general as the canonical shared record when disk has no platform directory', async () => {
    const root = await tempStore();
    await fs.mkdir(path.join(root, 'libA', 'commit-a', '_shared'), { recursive: true });
    await fs.writeFile(path.join(root, 'libA', 'commit-a', '_shared', 'data.bin'), 'data');
    const data: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: { 'libA:commit-a': library('libA', 'commit-a') },
      stores: {
        'libA:commit-a:general': entry('libA', 'commit-a', 'general', 1),
        'libA:commit-a:_shared': entry('libA', 'commit-a', '_shared', 1),
      },
      manualUnavailablePlatforms: {},
    };

    const snapshot = await buildStoreSpaceSnapshot(registry(data), root, { mode: 'audit' });
    const plan = buildCalibrationPlan(snapshot);

    expect(plan.actions.find((action) => action.kind === 'merge-duplicate-shared')).toMatchObject({
      canonicalStoreKey: 'libA:commit-a:general',
      removedStoreKeys: ['libA:commit-a:_shared'],
    });
  });

  it('protects every calibration action and unregistered platform for an unknown-version commit', async () => {
    const root = await tempStore();
    const commitPath = path.join(root, 'libA', 'commit-a');
    for (const platform of ['macOS', 'iOS', '_shared']) {
      await fs.mkdir(path.join(commitPath, platform), { recursive: true });
      await fs.writeFile(path.join(commitPath, platform, 'data.bin'), Buffer.alloc(8192));
    }
    const futureEntry = entry('libA', 'commit-a', 'macOS', 1);
    futureEntry.integrityVersion = 99;
    const data: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: { 'libA:commit-a': library('libA', 'commit-a') },
      stores: {
        'libA:commit-a:macOS': futureEntry,
        'libA:commit-a:general': entry('libA', 'commit-a', 'general', 2),
        'libA:commit-a:_shared': entry('libA', 'commit-a', '_shared', 3),
      },
      manualUnavailablePlatforms: {},
    };

    const snapshot = await buildStoreSpaceSnapshot(registry(data), root, { mode: 'audit' });
    const plan = buildCalibrationPlan(snapshot);

    expect(plan.actions).toEqual([]);
    expect(plan.unregistered.targets).toEqual([]);
    expect(plan.protectedIntegrity).toEqual([{
      id: { libName: 'libA', commit: 'commit-a' },
      entries: [{ platform: 'macOS', integrityVersion: 99 }],
    }]);
  });
});
