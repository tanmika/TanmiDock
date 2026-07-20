import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import {
  buildCleanupCandidates,
  buildProjectSpaceReport,
  buildSharingSpaceReport,
  buildStoreSpaceSnapshot,
} from '../../src/core/space/inventory.js';
import type { LibraryInfo, ProjectInfo, StoreEntry } from '../../src/types/index.js';
import type { SpaceSnapshotProgress } from '../../src/core/space/types.js';

function createRegistry(params: {
  stores: StoreEntry[];
  libraries?: LibraryInfo[];
  projects?: Record<string, ProjectInfo>;
}): RegistryManager {
  const libraries = params.libraries ?? [];
  const projects = params.projects ?? {};
  return {
    listStores: () => params.stores,
    listLibraries: () => libraries,
    getStoreKey: (libName: string, commit: string, platform: string) =>
      `${libName}:${commit}:${platform}`,
    getProject: (hash: string) => projects[hash],
    getRaw: () => ({ projects }),
  } as unknown as RegistryManager;
}

function storeEntry(platform: string, size: number, usedBy: string[] = []): StoreEntry {
  return {
    libName: 'libA',
    commit: 'commit-a',
    platform,
    branch: 'main',
    url: 'https://example.com/libA.git',
    size,
    usedBy,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAccess: '2026-01-01T00:00:00.000Z',
  };
}

describe('space inventory', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  async function createStore(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-space-inventory-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'libA', 'commit-a', 'macOS'), { recursive: true });
    await fs.mkdir(path.join(root, 'libA', 'commit-a', '_shared'), { recursive: true });
    await fs.writeFile(path.join(root, 'libA', 'commit-a', 'macOS', 'lib.a'), Buffer.alloc(4096));
    await fs.writeFile(
      path.join(root, 'libA', 'commit-a', '_shared', 'common.a'),
      Buffer.alloc(8192)
    );
    return root;
  }

  it('includes shared bytes when the complete version is reclaimable', async () => {
    const root = await createStore();
    const registry = createRegistry({
      stores: [storeEntry('macOS', 100), storeEntry('_shared', 300)],
    });

    const snapshot = await buildStoreSpaceSnapshot(registry, root, { mode: 'summary' });
    const candidates = buildCleanupCandidates(snapshot);

    expect(snapshot.totals.registered.bytes).toBe(400);
    expect(snapshot.totals.reclaimable.bytes).toBe(400);
    expect(candidates[0].sharedBytes).toBe(300);
  });

  it('reports audit progress for every inspected commit and final measurement', async () => {
    const root = await createStore();
    const registry = createRegistry({
      stores: [storeEntry('macOS', 100), storeEntry('_shared', 300)],
    });
    const progress: SpaceSnapshotProgress[] = [];

    await buildStoreSpaceSnapshot(registry, root, {
      mode: 'audit',
      onProgress: (event) => progress.push(event),
    });

    expect(progress[0]).toMatchObject({
      phase: 'inspect-commits',
      completedCommits: 0,
      totalCommits: 1,
    });
    expect(progress).toContainEqual(expect.objectContaining({
      phase: 'inspect-commits',
      completedCommits: 1,
      totalCommits: 1,
      current: { libName: 'libA', commit: 'commit-a' },
    }));
    expect(progress.at(-2)?.phase).toBe('measure-store');
    expect(progress.at(-1)).toMatchObject({
      phase: 'completed',
      completedCommits: 1,
      totalCommits: 1,
    });
  });

  it('attributes shared content once per project and includes it in sharing savings', async () => {
    const root = await createStore();
    const project: ProjectInfo = {
      path: '/project-a',
      configPath: '/project-a/3rdparty/codepac-dep.json',
      lastLinked: '2026-01-01T00:00:00.000Z',
      platforms: ['macOS'],
      dependencies: [
        { libName: 'libA', commit: 'commit-a', platform: 'macOS', linkedPath: '3rdparty/libA' },
        { libName: 'libA', commit: 'commit-a', platform: 'macOS', linkedPath: 'nested/libA' },
      ],
    };
    const registry = createRegistry({
      stores: [storeEntry('macOS', 100, ['project-a', 'project-b']), storeEntry('_shared', 300)],
      projects: { 'project-a': project },
    });
    const snapshot = await buildStoreSpaceSnapshot(registry, root, { mode: 'summary' });

    const report = buildProjectSpaceReport(registry, snapshot, 'project-a');
    const sharing = buildSharingSpaceReport(snapshot);

    expect(report.total.bytes).toBe(400);
    expect(report.sharedBytes).toBe(300);
    expect(report.segmentCount).toBe(2);
    expect(sharing.saved.bytes).toBe(400);
  });

  it('protects an unregistered platform when a project symlink points to it', async () => {
    const root = await createStore();
    const iosPath = path.join(root, 'libA', 'commit-a', 'iOS');
    await fs.mkdir(iosPath);
    await fs.writeFile(path.join(iosPath, 'lib.a'), Buffer.alloc(4096));
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'td-space-project-'));
    cleanups.push(() => fs.rm(projectRoot, { recursive: true, force: true }));
    const linkedRoot = path.join(projectRoot, '3rdparty', 'libA');
    await fs.mkdir(linkedRoot, { recursive: true });
    await fs.symlink(iosPath, path.join(linkedRoot, 'iOS'));
    const project: ProjectInfo = {
      path: projectRoot,
      configPath: path.join(projectRoot, 'codepac-dep.json'),
      lastLinked: '2026-01-01',
      platforms: ['macOS'],
      dependencies: [
        { libName: 'libA', commit: 'commit-a', platform: 'macOS', linkedPath: '3rdparty/libA' },
      ],
    };
    const registry = createRegistry({
      stores: [storeEntry('macOS', 100)],
      projects: { 'project-a': project },
    });

    const snapshot = await buildStoreSpaceSnapshot(registry, root, { mode: 'audit' });
    const ios = snapshot.commits[0].segments.find((segment) => segment.platform === 'iOS');

    expect(ios?.referenceStatus).toBe('referenced');
    expect(ios?.projectRefs).toEqual(['project-a']);
    expect(ios?.referenceEvidence).toContainEqual({
      source: 'symbolic-link',
      projectHash: 'project-a',
      path: path.join(linkedRoot, 'iOS'),
    });
  });

  it('marks unregistered platforms uncertain when project links cannot be inspected', async () => {
    const root = await createStore();
    const wasmPath = path.join(root, 'libA', 'commit-a', 'wasm');
    await fs.mkdir(wasmPath);
    await fs.writeFile(path.join(wasmPath, 'lib.a'), Buffer.alloc(4096));
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'td-space-project-'));
    cleanups.push(() => fs.rm(projectRoot, { recursive: true, force: true }));
    const linkedRoot = path.join(projectRoot, '3rdparty', 'libA');
    await fs.mkdir(linkedRoot, { recursive: true });
    const project: ProjectInfo = {
      path: projectRoot,
      configPath: path.join(projectRoot, 'codepac-dep.json'),
      lastLinked: '2026-01-01',
      platforms: ['macOS'],
      dependencies: [
        { libName: 'libA', commit: 'commit-a', platform: 'macOS', linkedPath: '3rdparty/libA' },
      ],
    };
    const originalReaddir = fs.readdir.bind(fs);
    const readdir = vi.spyOn(fs, 'readdir').mockImplementation((target, options) => {
      if (String(target) === linkedRoot) {
        return Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
      }
      return originalReaddir(target, options as never) as never;
    });
    const registry = createRegistry({
      stores: [storeEntry('macOS', 100)],
      projects: { 'project-a': project },
    });

    try {
      const snapshot = await buildStoreSpaceSnapshot(registry, root, { mode: 'audit' });
      const wasm = snapshot.commits[0].segments.find((segment) => segment.platform === 'wasm');
      expect(wasm?.referenceStatus).toBe('uncertain');
      expect(wasm?.referenceWarnings[0]).toContain('无法检查项目链接');
    } finally {
      readdir.mockRestore();
    }
  });
});
