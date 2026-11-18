/**
 * TC-027: td cache prune
 *
 * - 项目引用核对：项目目录被删除、依赖被删除或替换、依赖全部失效、嵌套引用随父依赖移除
 * - Store 未登记内容：孤儿版本目录、已登记版本中的未登记平台目录
 * - 无引用的库（不受 cleanStrategy 影响）
 * - 本地修改备份：只删除 td 命名的目录
 * - --dry-run 不产生写入；非交互且未加 --force 时停止
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { resetRegistry } from '../../src/core/registry.js';
import { runCachePrune } from '../../src/commands/cache.js';
import { preparePrune } from '../../src/core/prune/coordinator.js';
import { collectCheckResult } from '../../src/core/check/collector.js';
import {
  createMockStoreDataV2,
  createTestEnv,
  hashPath,
  loadRegistry,
  saveRegistry,
  type TestEnv,
} from './setup.js';
import type { DependencyRef, ImplicitStoreReference } from '../../src/types/index.js';

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function registerProject(
  env: TestEnv,
  projectPath: string,
  dependencies: DependencyRef[],
  implicitStoreReferences?: ImplicitStoreReference[]
): Promise<string> {
  const registry = await loadRegistry(env);
  const hash = hashPath(projectPath);
  registry.projects[hash] = {
    path: projectPath,
    configPath: path.join(projectPath, '3rdparty', 'codepac-dep.json'),
    lastLinked: new Date().toISOString(),
    platforms: ['macOS'],
    dependencies,
    ...(implicitStoreReferences ? { implicitStoreReferences } : {}),
  };
  for (const key of [
    ...dependencies.map((dep) => `${dep.libName}:${dep.commit}:${dep.platform}`),
    ...(implicitStoreReferences ?? []).flatMap((reference) => reference.storeKeys),
  ]) {
    const entry = registry.stores[key];
    if (entry && !entry.usedBy.includes(hash)) entry.usedBy.push(hash);
  }
  await saveRegistry(env, registry);
  return hash;
}

/** 按平台容器形态链接：项目目录为实体目录，平台目录链接到 Store。 */
async function linkContainer(
  env: TestEnv,
  projectPath: string,
  dep: Pick<DependencyRef, 'libName' | 'commit' | 'linkedPath'>
): Promise<void> {
  const container = path.join(projectPath, dep.linkedPath);
  await fs.mkdir(container, { recursive: true });
  await fs.symlink(
    path.join(env.storeDir, dep.libName, dep.commit, 'macOS'),
    path.join(container, 'macOS')
  );
}

function dep(libName: string, commit: string, linkedPath = `3rdparty/${libName}`): DependencyRef {
  return { libName, commit, platform: 'macOS', linkedPath };
}

describe('TC-027: td cache prune', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    resetRegistry();
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('移除已删除项目，并清理它独占的库', async () => {
    env = await createTestEnv();
    const goneProject = path.join(env.tempDir, 'gone-project');
    await createMockStoreDataV2(env, { libName: 'libGone', commit: 'c1', platforms: ['macOS'] });
    await createMockStoreDataV2(env, { libName: 'libKept', commit: 'c2', platforms: ['macOS'] });
    await registerProject(env, goneProject, [dep('libGone', 'c1')]);
    await linkContainer(env, env.projectDir, dep('libKept', 'c2'));
    await registerProject(env, env.projectDir, [dep('libKept', 'c2')]);

    resetRegistry();
    await runCachePrune({ force: true });

    const registry = await loadRegistry(env);
    expect(registry.projects[hashPath(goneProject)]).toBeUndefined();
    expect(registry.projects[hashPath(env.projectDir)]).toBeDefined();
    expect(await exists(path.join(env.storeDir, 'libGone', 'c1'))).toBe(false);
    expect(await exists(path.join(env.storeDir, 'libKept', 'c2', 'macOS'))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('移除被删除或替换的依赖登记，保留仍有效的依赖', async () => {
    env = await createTestEnv();
    for (const libName of ['libValid', 'libDeleted', 'libReplaced']) {
      await createMockStoreDataV2(env, { libName, commit: 'c1', platforms: ['macOS'] });
    }
    await linkContainer(env, env.projectDir, dep('libValid', 'c1'));
    // libDeleted 没有在项目中创建；libReplaced 被替换成实体检出
    await fs.mkdir(path.join(env.projectDir, '3rdparty', 'libReplaced', 'macOS'), { recursive: true });
    await fs.writeFile(path.join(env.projectDir, '3rdparty', 'libReplaced', 'macOS', 'lib.a'), 'x');
    const hash = await registerProject(env, env.projectDir, [
      dep('libValid', 'c1'),
      dep('libDeleted', 'c1'),
      dep('libReplaced', 'c1'),
    ]);

    resetRegistry();
    await runCachePrune({ force: true });

    const registry = await loadRegistry(env);
    expect(registry.projects[hash].dependencies.map((item) => item.libName)).toEqual(['libValid']);
    expect(registry.stores['libValid:c1:macOS'].usedBy).toEqual([hash]);
    expect(await exists(path.join(env.storeDir, 'libValid', 'c1', 'macOS'))).toBe(true);
    expect(await exists(path.join(env.storeDir, 'libDeleted', 'c1'))).toBe(false);
    expect(await exists(path.join(env.storeDir, 'libReplaced', 'c1'))).toBe(false);
    // 项目目录中的实体检出不受影响
    expect(await exists(path.join(env.projectDir, '3rdparty', 'libReplaced', 'macOS', 'lib.a'))).toBe(true);
  });

  it('父依赖失效时一并移除它带出的嵌套引用', async () => {
    env = await createTestEnv();
    await createMockStoreDataV2(env, { libName: 'libValid', commit: 'c1', platforms: ['macOS'] });
    await createMockStoreDataV2(env, { libName: 'libParent', commit: 'p1', platforms: ['macOS'] });
    await createMockStoreDataV2(env, { libName: 'libNested', commit: 'n1', platforms: ['macOS'] });
    await createMockStoreDataV2(env, { libName: 'libLegacyNested', commit: 'l1', platforms: ['macOS'] });
    await linkContainer(env, env.projectDir, dep('libValid', 'c1'));
    const parent = dep('libParent', 'p1');
    const hash = await registerProject(env, env.projectDir, [dep('libValid', 'c1'), parent], [
      {
        owner: { libName: parent.libName, commit: parent.commit, linkedPath: parent.linkedPath },
        storeKeys: ['libNested:n1:macOS'],
      },
      { storeKeys: ['libLegacyNested:l1:macOS'] },
    ]);

    resetRegistry();
    await runCachePrune({ force: true });

    const registry = await loadRegistry(env);
    expect(registry.projects[hash].implicitStoreReferences).toEqual([
      { storeKeys: ['libLegacyNested:l1:macOS'] },
    ]);
    expect(await exists(path.join(env.storeDir, 'libNested', 'n1'))).toBe(false);
    expect(await exists(path.join(env.storeDir, 'libParent', 'p1'))).toBe(false);
    expect(await exists(path.join(env.storeDir, 'libLegacyNested', 'l1', 'macOS'))).toBe(true);
  });

  it('依赖全部失效的项目整条登记移除', async () => {
    env = await createTestEnv();
    await createMockStoreDataV2(env, { libName: 'libA', commit: 'c1', platforms: ['macOS'] });
    const hash = await registerProject(env, env.projectDir, [dep('libA', 'c1')]);

    resetRegistry();
    await runCachePrune({ force: true });

    const registry = await loadRegistry(env);
    expect(registry.projects[hash]).toBeUndefined();
    expect(await exists(path.join(env.storeDir, 'libA', 'c1'))).toBe(false);
    expect(await exists(env.projectDir)).toBe(true);
  });

  it('删除未登记的版本目录和平台目录，不受 cleanStrategy 影响', async () => {
    env = await createTestEnv();
    const configPath = path.join(env.homeDir, 'config.json');
    const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
    await fs.writeFile(configPath, JSON.stringify({ ...config, cleanStrategy: 'manual' }));
    await createMockStoreDataV2(env, { libName: 'libUsed', commit: 'c1', platforms: ['macOS'] });
    await linkContainer(env, env.projectDir, dep('libUsed', 'c1'));
    await registerProject(env, env.projectDir, [dep('libUsed', 'c1')]);
    // 已登记版本中多出的未登记平台
    await fs.mkdir(path.join(env.storeDir, 'libUsed', 'c1', 'iOS'), { recursive: true });
    await fs.writeFile(path.join(env.storeDir, 'libUsed', 'c1', 'iOS', 'lib.a'), 'ios');
    // 完全没有登记的版本目录
    await fs.mkdir(path.join(env.storeDir, 'libOrphan', 'o1', 'macOS'), { recursive: true });
    await fs.writeFile(path.join(env.storeDir, 'libOrphan', 'o1', 'macOS', 'lib.a'), 'orphan');
    await createMockStoreDataV2(env, { libName: 'libIdle', commit: 'i1', platforms: ['macOS'] });

    resetRegistry();
    await runCachePrune({ force: true });

    expect(await exists(path.join(env.storeDir, 'libOrphan', 'o1'))).toBe(false);
    expect(await exists(path.join(env.storeDir, 'libUsed', 'c1', 'iOS'))).toBe(false);
    expect(await exists(path.join(env.storeDir, 'libUsed', 'c1', 'macOS'))).toBe(true);
    expect(await exists(path.join(env.storeDir, 'libIdle', 'i1'))).toBe(false);
  });

  it('只删除 td 命名的本地修改备份', async () => {
    env = await createTestEnv();
    const backupRoot = path.join(env.homeDir, 'backups');
    const managed = path.join(backupRoot, '2026-11-17T13-54-36-949Z-tx_abc123', 'Project');
    await fs.mkdir(managed, { recursive: true });
    await fs.writeFile(path.join(managed, 'file.h'), 'local');
    await fs.writeFile(path.join(backupRoot, 'notes.txt'), 'keep');
    await fs.mkdir(path.join(backupRoot, 'manual-copy'), { recursive: true });

    resetRegistry();
    await runCachePrune({ force: true });

    expect(await fs.readdir(backupRoot)).toEqual(expect.arrayContaining(['notes.txt', 'manual-copy']));
    expect(await exists(path.join(backupRoot, '2026-11-17T13-54-36-949Z-tx_abc123'))).toBe(false);
  });

  it('--dry-run 不修改 Registry、Store 和备份', async () => {
    env = await createTestEnv();
    const goneProject = path.join(env.tempDir, 'gone-project');
    await createMockStoreDataV2(env, { libName: 'libGone', commit: 'c1', platforms: ['macOS'] });
    await registerProject(env, goneProject, [dep('libGone', 'c1')]);
    const backup = path.join(env.homeDir, 'backups', '2026-11-17T13-54-36-949Z-tx_abc123');
    await fs.mkdir(backup, { recursive: true });
    const registryBefore = await fs.readFile(path.join(env.homeDir, 'registry.json'), 'utf8');

    resetRegistry();
    await runCachePrune({ dryRun: true });

    expect(await fs.readFile(path.join(env.homeDir, 'registry.json'), 'utf8')).toBe(registryBefore);
    expect(await exists(path.join(env.storeDir, 'libGone', 'c1', 'macOS'))).toBe(true);
    expect(await exists(backup)).toBe(true);
  });

  it('非交互环境未加 --force 时停止且不写入', async () => {
    env = await createTestEnv();
    await createMockStoreDataV2(env, { libName: 'libIdle', commit: 'i1', platforms: ['macOS'] });
    const registryBefore = await fs.readFile(path.join(env.homeDir, 'registry.json'), 'utf8');

    resetRegistry();
    await runCachePrune({});

    expect(process.exitCode).toBe(1);
    expect(await fs.readFile(path.join(env.homeDir, 'registry.json'), 'utf8')).toBe(registryBefore);
    expect(await exists(path.join(env.storeDir, 'libIdle', 'i1', 'macOS'))).toBe(true);
  });

  it('td check 与 prune 对失效依赖的判定一致', async () => {
    env = await createTestEnv();
    for (const libName of ['libValid', 'libDeleted', 'libReplaced']) {
      await createMockStoreDataV2(env, { libName, commit: 'c1', platforms: ['macOS'] });
    }
    await linkContainer(env, env.projectDir, dep('libValid', 'c1'));
    await fs.mkdir(path.join(env.projectDir, '3rdparty', 'libReplaced'), { recursive: true });
    const hash = await registerProject(env, env.projectDir, [
      dep('libValid', 'c1'),
      dep('libDeleted', 'c1'),
      dep('libReplaced', 'c1'),
    ]);

    resetRegistry();
    const check = await collectCheckResult();
    const checkStale = check.integrity.staleReferences
      .filter((item) => item.projectHash === hash)
      .map((item) => item.libKey)
      .sort();

    resetRegistry();
    const plan = await preparePrune({ dryRun: true });
    const prunePruned = plan.references.prunedProjects
      .flatMap((item) => item.dependencies)
      .map((item) => `${item.libName}:${item.commit}`)
      .sort();

    expect(checkStale).toEqual(['libDeleted:c1', 'libReplaced:c1']);
    expect(prunePruned).toEqual(checkStale);
  });
});
