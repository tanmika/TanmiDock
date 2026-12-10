/**
 * TC-031: td cache prune --json
 *
 * - --dry-run --json 输出项目引用核对、未登记内容、无引用库、本地修改备份的明细与预计释放
 * - --force --json 输出执行结果
 * - --json 必须配合 --dry-run 或 --force
 * - unlink --release 之后 prune 把释放出的库列为无引用，release 不在 backups 中留下内容
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import { resetRegistry } from '../../src/core/registry.js';
import { createCacheCommand, runCachePrune } from '../../src/commands/cache.js';
import { releaseProject } from '../../src/commands/unlink.js';
import * as logger from '../../src/utils/logger.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';
import {
  createMockStoreDataV2,
  createTestEnv,
  hashPath,
  loadRegistry,
  runCommand,
  saveRegistry,
  type TestEnv,
} from './setup.js';
import type { DependencyRef } from '../../src/types/index.js';

interface PlanJson {
  groups: Array<{ libName: string; commit: string; storeKeys: string[] }>;
  expectedRelease: { bytes: number; quality: string };
}

interface PruneJson {
  [key: string]: unknown;
  status: string;
  plan: {
    references: {
      removedProjects: Array<{ hash: string; path: string }>;
      staleReferenceCount: number;
    };
    unregistered: { commits: PlanJson; platforms: PlanJson };
    unreferenced: PlanJson;
    backups: { targets: Array<{ name: string; bytes: number }>; expectedRelease: { bytes: number } };
    expectedRelease: { bytes: number; quality: string };
  };
  result: null | {
    registrySaved: boolean;
    unreferenced: { status: string; succeeded: unknown[] } | null;
    backups: { removed: Array<{ name: string }> };
    released: { bytes: number };
  };
}

const BACKUP_NAME = '2026-11-18T01-02-03-004Z-abc123';

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

function dep(libName: string, commit: string): DependencyRef {
  return { libName, commit, platform: 'macOS', linkedPath: `3rdparty/${libName}` };
}

/** 已删除项目独占 libGone；当前项目使用 libKept；libFree 无引用；libOrphan 未登记；一份本地修改备份。 */
async function createFixture(env: TestEnv): Promise<{ goneProject: string }> {
  const goneProject = path.join(env.tempDir, 'gone-project');
  await createMockStoreDataV2(env, { libName: 'libGone', commit: 'c1', platforms: ['macOS'] });
  await createMockStoreDataV2(env, { libName: 'libKept', commit: 'c2', platforms: ['macOS'] });
  await createMockStoreDataV2(env, { libName: 'libFree', commit: 'c3', platforms: ['macOS'] });
  await createMockStoreDataV2(env, {
    libName: 'libOrphan',
    commit: 'c9',
    platforms: ['macOS'],
    registerInRegistry: false,
  });
  const container = path.join(env.projectDir, '3rdparty', 'libKept');
  await fs.mkdir(container, { recursive: true });
  await fs.symlink(path.join(env.storeDir, 'libKept', 'c2', 'macOS'), path.join(container, 'macOS'));

  const registry = await loadRegistry(env);
  for (const [projectPath, dependency] of [
    [goneProject, dep('libGone', 'c1')],
    [env.projectDir, dep('libKept', 'c2')],
  ] as const) {
    const hash = hashPath(projectPath);
    registry.projects[hash] = {
      path: projectPath,
      configPath: path.join(projectPath, '3rdparty', 'codepac-dep.json'),
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [dependency],
    };
    registry.stores[`${dependency.libName}:${dependency.commit}:macOS`].usedBy.push(hash);
  }
  await saveRegistry(env, registry);

  const backup = path.join(env.homeDir, 'backups', BACKUP_NAME);
  await fs.mkdir(backup, { recursive: true });
  await fs.writeFile(path.join(backup, 'config.h'), '// local edit', 'utf-8');
  return { goneProject };
}

async function capturePruneJson(options: { dryRun?: boolean; force?: boolean }): Promise<PruneJson> {
  resetRegistry();
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await runCachePrune({ ...options, json: true });
  } finally {
    logSpy.mockRestore();
  }
  return JSON.parse(lines.join('\n')) as PruneJson;
}

const keysOf = (plan: PlanJson): string[] => plan.groups.flatMap((group) => group.storeKeys);

describe('TC-031: td cache prune --json', () => {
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

  it('--dry-run --json 输出各分类明细且不写入', async () => {
    env = await createTestEnv();
    const { goneProject } = await createFixture(env);
    const registryPath = path.join(env.homeDir, 'registry.json');
    const registryBefore = await fs.readFile(registryPath, 'utf-8');

    const output = await capturePruneJson({ dryRun: true });

    expect(output).toMatchObject({ command: 'cache prune', dryRun: true, status: 'planned', result: null });
    expect(output.plan.references.removedProjects).toEqual([
      { hash: hashPath(goneProject), path: goneProject },
    ]);
    expect(output.plan.unregistered.commits.groups.map((group) => group.libName)).toEqual(['libOrphan']);
    expect(keysOf(output.plan.unreferenced)).toEqual(
      expect.arrayContaining(['libGone:c1:macOS', 'libFree:c3:macOS'])
    );
    expect(keysOf(output.plan.unreferenced)).not.toContain('libKept:c2:macOS');
    expect(output.plan.backups.targets).toEqual([expect.objectContaining({ name: BACKUP_NAME })]);
    // 备份按磁盘分配块统计（du -sk），至少为写入内容的大小。
    expect(output.plan.backups.targets[0].bytes).toBeGreaterThanOrEqual('// local edit'.length);
    expect(output.plan.backups.expectedRelease.bytes).toBe(output.plan.backups.targets[0].bytes);
    expect(output.plan.expectedRelease.bytes).toBeGreaterThan(output.plan.backups.expectedRelease.bytes);
    expect(output.plan.expectedRelease.quality).toBeTypeOf('string');

    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
    expect(await exists(path.join(env.storeDir, 'libOrphan', 'c9'))).toBe(true);
    expect(await exists(path.join(env.homeDir, 'backups', BACKUP_NAME))).toBe(true);
  });

  it('--force --json 输出执行结果', async () => {
    env = await createTestEnv();
    const { goneProject } = await createFixture(env);

    const output = await capturePruneJson({ force: true });

    expect(output.status).toBe('completed');
    expect(output.result).toMatchObject({
      registrySaved: true,
      unreferenced: { status: 'completed' },
      backups: { removed: [expect.objectContaining({ name: BACKUP_NAME })] },
    });
    expect(output.result!.released.bytes).toBeGreaterThan(0);
    const registry = await loadRegistry(env);
    expect(registry.projects[hashPath(goneProject)]).toBeUndefined();
    expect(registry.stores['libKept:c2:macOS']).toBeDefined();
    expect(await exists(path.join(env.storeDir, 'libFree', 'c3'))).toBe(false);
    expect(await exists(path.join(env.storeDir, 'libOrphan', 'c9'))).toBe(false);
    expect(await exists(path.join(env.homeDir, 'backups', BACKUP_NAME))).toBe(false);
  });

  it('没有可清理内容时状态为 nothing-to-prune', async () => {
    env = await createTestEnv();

    const output = await capturePruneJson({ dryRun: true });

    expect(output.status).toBe('nothing-to-prune');
    expect(output.plan.expectedRelease.bytes).toBe(0);
  });

  it('--json 未配合 --dry-run 或 --force 时返回 MISUSE', async () => {
    env = await createTestEnv();
    const failure = await runCachePrune({ json: true }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(CommandFailure);
    expect(failure).toMatchObject({ exitCode: EXIT_CODES.MISUSE });

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await createCacheCommand().parseAsync(['prune', '--json'], { from: 'user' });
    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODES.MISUSE);
  });

  it('unlink --release 释放的库在 prune 中列为无引用，release 不留下本地修改备份', async () => {
    env = await createTestEnv();
    await createMockStoreDataV2(env, { libName: 'libRel', commit: 'r1234567890', platforms: ['macOS'] });
    await fs.mkdir(path.join(env.projectDir, '3rdparty'), { recursive: true });
    await fs.writeFile(
      path.join(env.projectDir, '3rdparty', 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        repos: {
          common: [{ url: 'https://github.com/test/libRel.git', commit: 'r1234567890', branch: 'main', dir: 'libRel' }],
        },
      }),
      'utf-8'
    );
    await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
    resetRegistry();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await releaseProject(env.projectDir, { dryRun: false });
    vi.mocked(console.log).mockRestore();

    const output = await capturePruneJson({ dryRun: true });

    expect(keysOf(output.plan.unreferenced)).toContain('libRel:r1234567890:macOS');
    expect(output.plan.backups.targets).toEqual([]);
    expect(output.plan.references.removedProjects).toEqual([]);
  });
});
