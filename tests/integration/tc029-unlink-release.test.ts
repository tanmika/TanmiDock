/**
 * TC-029: unlink --release 释放项目链接
 *
 * 测试场景:
 * - 删除指向 Store 的链接和与 Store 一致的 General 受管副本，不复制任何内容
 * - 注销项目引用并为变成无引用的 StoreEntry 记录 unlinkedAt
 * - --dry-run 与 JSON 输出不修改任何文件
 * - 有本地修改或非 td 管理内容的依赖整体保留，项目只保留这些依赖的引用
 * - 嵌套依赖随父路径一次删除；嵌套依赖被保留时父依赖一并保留
 * - 释放后重新 td link 能完整恢复
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import {
  createTestEnv,
  createMockStoreDataV2,
  createMockGeneralStoreData,
  loadRegistry,
  saveRegistry,
  runCommand,
  hashPath,
  type TestEnv,
} from './setup.js';
import { releaseProject, createUnlinkCommand } from '../../src/commands/unlink.js';
import { resetRegistry } from '../../src/core/registry.js';
import { isGlobalLocked } from '../../src/utils/global-lock.js';
import * as logger from '../../src/utils/logger.js';
import { EXIT_CODES } from '../../src/utils/exit-codes.js';
import type { DependencyRef } from '../../src/types/index.js';

const PLATFORM_LIB = { libName: 'libPlat', commit: 'plat1234567890abcdef' };
const GENERAL_LIB = { libName: 'libGen', commit: 'gen1234567890abcdef0' };

async function writeCodepacConfig(env: TestEnv, libs: Array<{ libName: string; commit: string }>) {
  const thirdPartyDir = path.join(env.projectDir, '3rdparty');
  await fs.mkdir(thirdPartyDir, { recursive: true });
  await fs.writeFile(
    path.join(thirdPartyDir, 'codepac-dep.json'),
    JSON.stringify(
      {
        version: '1.0.0',
        vars: {},
        repos: {
          common: libs.map((lib) => ({
            url: `https://github.com/test/${lib.libName}.git`,
            commit: lib.commit,
            branch: 'main',
            dir: lib.libName,
          })),
        },
      },
      null,
      2
    ),
    'utf-8'
  );
}

/** 链接一个平台库和一个 General 库，返回两者在项目中的路径。 */
async function createLinkedProject(env: TestEnv): Promise<{ platformPath: string; generalPath: string }> {
  await createMockStoreDataV2(env, { ...PLATFORM_LIB, platforms: ['macOS'] });
  await createMockGeneralStoreData(env, GENERAL_LIB.libName, GENERAL_LIB.commit, {
    registerInRegistry: true,
  });
  await writeCodepacConfig(env, [PLATFORM_LIB, GENERAL_LIB]);
  await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
  return {
    platformPath: path.join(env.projectDir, '3rdparty', PLATFORM_LIB.libName),
    generalPath: path.join(env.projectDir, '3rdparty', GENERAL_LIB.libName),
  };
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** 断言用到的 unlink --release JSON 字段；其余字段通过 toMatchObject 核对。 */
interface ReleaseJson {
  [key: string]: unknown;
  removedPaths: string[];
  storeReferences: { released: string[]; retained: string[]; unreferenced: string[] };
  dependencies: Array<{
    libName: string;
    path: string;
    action: string;
    layout: string;
    reason?: string;
    rebuildablePaths: string[];
  }>;
}

async function captureReleaseJson(
  env: TestEnv,
  options: { dryRun?: boolean },
  projectPath = env.projectDir
): Promise<ReleaseJson> {
  process.env.TANMI_DOCK_HOME = env.homeDir;
  resetRegistry();
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await logger.withStdoutLogsSuppressed(() =>
      releaseProject(projectPath, { dryRun: options.dryRun ?? false, json: true })
    );
  } finally {
    logSpy.mockRestore();
  }
  return JSON.parse(lines.join('\n'));
}

describe('TC-029: unlink --release', () => {
  let env: TestEnv | null = null;
  let previousExitCode: typeof process.exitCode;

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = previousExitCode;
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('删除链接与受管副本、注销引用并记录 unlinkedAt，不复制内容；重新 link 可恢复', async () => {
    previousExitCode = process.exitCode;
    env = await createTestEnv();
    const { platformPath, generalPath } = await createLinkedProject(env);
    const projectHash = hashPath(env.projectDir);
    expect(await fs.readlink(path.join(platformPath, 'macOS'))).toBe(
      path.join(env.storeDir, PLATFORM_LIB.libName, PLATFORM_LIB.commit, 'macOS')
    );
    await expect(fs.access(path.join(generalPath, '.tanmi-dock-materialized.json'))).resolves.toBeUndefined();
    const userFile = path.join(env.projectDir, 'src', 'main.cpp');
    await fs.mkdir(path.dirname(userFile), { recursive: true });
    await fs.writeFile(userFile, 'int main() {}', 'utf-8');

    const before = await loadRegistry(env);
    const platformKey = `${PLATFORM_LIB.libName}:${PLATFORM_LIB.commit}:macOS`;
    const generalKey = `${GENERAL_LIB.libName}:${GENERAL_LIB.commit}:general`;
    expect(before.stores[platformKey].usedBy).toContain(projectHash);
    expect(before.stores[generalKey].usedBy).toContain(projectHash);

    const copySpy = vi.spyOn(fs, 'copyFile');
    const cpSpy = vi.spyOn(fs, 'cp');
    const startedAt = Date.now();
    const output = await captureReleaseJson(env, {});

    expect(output).toMatchObject({
      command: 'unlink --release',
      dryRun: false,
      status: 'completed',
      project: env.projectDir,
      projectHash,
      projectRegistration: 'removed',
      summary: { dependencies: 2, release: 2, skip: 0, removedPaths: 2 },
    });
    expect(output.removedPaths.sort()).toEqual(['3rdparty/libGen', '3rdparty/libPlat']);
    expect(output.storeReferences.released).toEqual(expect.arrayContaining([platformKey, generalKey]));
    expect(output.storeReferences.unreferenced).toEqual(expect.arrayContaining([platformKey, generalKey]));

    // 只有 Registry 快照会复制文件；项目和 Store 内容都没有被复制。
    const storeCopies = copySpy.mock.calls.filter(([source]) =>
      String(source).startsWith(env!.storeDir)
    );
    expect(storeCopies).toEqual([]);
    expect(cpSpy).not.toHaveBeenCalled();

    expect(await exists(platformPath)).toBe(false);
    expect(await exists(generalPath)).toBe(false);
    await expect(fs.readFile(userFile, 'utf-8')).resolves.toBe('int main() {}');
    await expect(fs.access(path.join(env.projectDir, '3rdparty', 'codepac-dep.json'))).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(env.storeDir, PLATFORM_LIB.libName, PLATFORM_LIB.commit, 'macOS', 'lib.a'))
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(env.storeDir, GENERAL_LIB.libName, GENERAL_LIB.commit, '_shared', 'config.h'))
    ).resolves.toBeUndefined();
    const leftovers = (await fs.readdir(path.join(env.projectDir, '3rdparty'))).filter((name) =>
      name.includes('tanmi-dock')
    );
    expect(leftovers).toEqual([]);

    const after = await loadRegistry(env);
    expect(after.projects[projectHash]).toBeUndefined();
    for (const key of [platformKey, generalKey]) {
      expect(after.stores[key].usedBy).not.toContain(projectHash);
      expect(after.stores[key].unlinkedAt).toBeGreaterThanOrEqual(startedAt);
    }

    // 重新链接恢复链接、副本和引用。
    await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
    expect(await fs.readlink(path.join(platformPath, 'macOS'))).toBe(
      path.join(env.storeDir, PLATFORM_LIB.libName, PLATFORM_LIB.commit, 'macOS')
    );
    await expect(fs.readFile(path.join(generalPath, 'config.h'), 'utf-8')).resolves.toContain(
      GENERAL_LIB.libName
    );
    await expect(fs.access(path.join(generalPath, '.tanmi-dock-materialized.json'))).resolves.toBeUndefined();
    const relinked = await loadRegistry(env);
    expect(relinked.projects[projectHash]).toBeDefined();
    expect(relinked.stores[platformKey].usedBy).toContain(projectHash);
    expect(relinked.stores[platformKey].unlinkedAt).toBeUndefined();
    expect(relinked.stores[generalKey].usedBy).toContain(projectHash);
  });

  it('--dry-run 输出计划，不修改项目、Registry，也不获取全局锁', async () => {
    previousExitCode = process.exitCode;
    env = await createTestEnv();
    const { platformPath, generalPath } = await createLinkedProject(env);
    const registryPath = path.join(env.homeDir, 'registry.json');
    const registryBefore = await fs.readFile(registryPath, 'utf-8');

    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    process.exitCode = undefined;
    await createUnlinkCommand().parseAsync(['--release', '--dry-run', '--json', env.projectDir], {
      from: 'user',
    });
    vi.mocked(console.log).mockRestore();

    expect(process.exitCode).toBeUndefined();
    const output = JSON.parse(lines.join('\n'));
    expect(output).toMatchObject({
      dryRun: true,
      status: 'planned',
      projectRegistration: 'removed',
      summary: { release: 2, skip: 0, removedPaths: 2 },
    });
    expect(output.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ libName: 'libPlat', path: '3rdparty/libPlat', action: 'release', layout: 'directory' }),
        expect.objectContaining({ libName: 'libGen', path: '3rdparty/libGen', action: 'release', layout: 'directory' }),
      ])
    );
    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
    expect(await exists(path.join(platformPath, 'macOS'))).toBe(true);
    expect(await exists(generalPath)).toBe(true);
    await expect(isGlobalLocked()).resolves.toBe(false);
  });

  it('跳过被修改的 General 副本与含非 td 文件的平台目录，只注销可释放依赖的引用', async () => {
    previousExitCode = process.exitCode;
    env = await createTestEnv();
    const { platformPath, generalPath } = await createLinkedProject(env);
    const projectHash = hashPath(env.projectDir);
    await fs.writeFile(path.join(generalPath, 'config.h'), '// locally modified', 'utf-8');

    process.exitCode = undefined;
    const output = await captureReleaseJson(env, {});

    expect(process.exitCode).toBe(EXIT_CODES.GENERAL_ERROR);
    expect(output).toMatchObject({
      status: 'partial',
      projectRegistration: 'retained',
      summary: { release: 1, skip: 1, removedPaths: 1 },
      removedPaths: ['3rdparty/libPlat'],
    });
    const skipped = output.dependencies.find((item: { libName: string }) => item.libName === 'libGen');
    expect(skipped).toMatchObject({ action: 'skip', layout: 'directory' });
    expect(skipped.reason).toContain('config.h');

    expect(await exists(platformPath)).toBe(false);
    await expect(fs.readFile(path.join(generalPath, 'config.h'), 'utf-8')).resolves.toBe('// locally modified');
    await expect(fs.access(path.join(generalPath, '.tanmi-dock-materialized.json'))).resolves.toBeUndefined();

    const registry = await loadRegistry(env);
    const project = registry.projects[projectHash];
    expect(project.dependencies.map((dep: DependencyRef) => dep.libName)).toEqual(['libGen']);
    expect(registry.stores[`${GENERAL_LIB.libName}:${GENERAL_LIB.commit}:general`].usedBy).toContain(projectHash);
    const platformEntry = registry.stores[`${PLATFORM_LIB.libName}:${PLATFORM_LIB.commit}:macOS`];
    expect(platformEntry.usedBy).not.toContain(projectHash);
    expect(platformEntry.unlinkedAt).toBeTypeOf('number');

    // 恢复本地修改后可以继续释放剩余依赖。
    await fs.writeFile(
      path.join(generalPath, 'config.h'),
      await fs.readFile(path.join(env.storeDir, GENERAL_LIB.libName, GENERAL_LIB.commit, '_shared', 'config.h'))
    );
    process.exitCode = undefined;
    const second = await captureReleaseJson(env, {});
    expect(second).toMatchObject({ status: 'completed', projectRegistration: 'removed' });
    expect(process.exitCode).toBeUndefined();
    expect(await exists(generalPath)).toBe(false);
  });

  it('平台目录中有非 td 管理的文件时保留整个依赖', async () => {
    previousExitCode = process.exitCode;
    env = await createTestEnv();
    const { platformPath } = await createLinkedProject(env);
    await fs.writeFile(path.join(platformPath, 'notes.txt'), 'keep me', 'utf-8');

    process.exitCode = undefined;
    const output = await captureReleaseJson(env, { dryRun: true });

    const plan = output.dependencies.find((item: { libName: string }) => item.libName === 'libPlat');
    expect(plan).toMatchObject({ action: 'skip' });
    expect(plan.reason).toContain('notes.txt');
    expect(output.removedPaths).toEqual(['3rdparty/libGen']);
    expect(process.exitCode).toBeUndefined();
  });

  it('依赖路径是指向 Store 外的链接时保留并报告', async () => {
    previousExitCode = process.exitCode;
    env = await createTestEnv();
    const { generalPath } = await createLinkedProject(env);
    const external = path.join(env.tempDir, 'external-gen');
    await fs.mkdir(external, { recursive: true });
    await fs.rm(generalPath, { recursive: true, force: true });
    await fs.symlink(external, generalPath, 'dir');

    const output = await captureReleaseJson(env, { dryRun: true });

    const plan = output.dependencies.find((item: { libName: string }) => item.libName === 'libGen');
    expect(plan).toMatchObject({ action: 'skip', layout: 'other' });
    expect(plan.reason).toContain('不指向 Store');
  });

  describe('嵌套依赖', () => {
    const PARENT = { libName: 'libParent', commit: 'parent1234567890abcd' };
    const NESTED = { libName: 'libNested', commit: 'nested1234567890abcd' };

    /** 按 td link 的落盘形态手工构造父平台库与 dependencies 下的嵌套 General 副本。 */
    async function createNestedProject(env: TestEnv): Promise<{ parentPath: string; nestedPath: string }> {
      await createMockStoreDataV2(env, { ...PARENT, platforms: ['macOS'] });
      await createMockGeneralStoreData(env, NESTED.libName, NESTED.commit, { registerInRegistry: true });
      const parentStore = path.join(env.storeDir, PARENT.libName, PARENT.commit);
      const nestedShared = path.join(env.storeDir, NESTED.libName, NESTED.commit, '_shared');
      const parentPath = path.join(env.projectDir, '3rdparty', PARENT.libName);
      const nestedPath = path.join(parentPath, 'dependencies', NESTED.libName);

      await fs.mkdir(path.join(parentPath, 'dependencies', '.cache'), { recursive: true });
      await fs.symlink(path.join(parentStore, 'macOS'), path.join(parentPath, 'macOS'), 'dir');
      for (const name of ['codepac-dep.json', 'common.h']) {
        await fs.copyFile(path.join(parentStore, '_shared', name), path.join(parentPath, name));
      }
      await fs.writeFile(path.join(parentPath, 'dependencies', '.cache', 'state.json'), '{"installed":true}');
      await fs.cp(nestedShared, nestedPath, { recursive: true });
      await fs.writeFile(
        path.join(nestedPath, '.tanmi-dock-materialized.json'),
        JSON.stringify({ version: 1, kind: 'store-shared-root', sourcePath: nestedShared }, null, 2)
      );

      const projectHash = hashPath(env.projectDir);
      const registry = await loadRegistry(env);
      registry.projects[projectHash] = {
        path: env.projectDir,
        configPath: path.join(env.projectDir, '3rdparty', 'codepac-dep.json'),
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [
          { ...PARENT, platform: 'macOS', linkedPath: '3rdparty/libParent' },
          { ...NESTED, platform: 'general', linkedPath: '3rdparty/libParent/dependencies/libNested' },
        ],
      };
      for (const key of [
        `${PARENT.libName}:${PARENT.commit}:macOS`,
        `${PARENT.libName}:${PARENT.commit}:_shared`,
        `${NESTED.libName}:${NESTED.commit}:general`,
      ]) {
        registry.stores[key].usedBy = [projectHash];
      }
      await saveRegistry(env, registry);
      return { parentPath, nestedPath };
    }

    it('父路径一次删除，嵌套依赖随之释放，可变缓存按可重建内容报告', async () => {
      previousExitCode = process.exitCode;
      env = await createTestEnv();
      const { parentPath } = await createNestedProject(env);
      const projectHash = hashPath(env.projectDir);

      const output = await captureReleaseJson(env, {});

      expect(output).toMatchObject({
        status: 'completed',
        projectRegistration: 'removed',
        removedPaths: ['3rdparty/libParent'],
        summary: { release: 2, skip: 0, removedPaths: 1 },
      });
      const parent = output.dependencies.find((item: { libName: string }) => item.libName === 'libParent');
      expect(parent.rebuildablePaths).toEqual(['3rdparty/libParent/dependencies/.cache']);
      expect(await exists(parentPath)).toBe(false);
      const registry = await loadRegistry(env);
      expect(registry.projects[projectHash]).toBeUndefined();
      expect(registry.stores[`${NESTED.libName}:${NESTED.commit}:general`].usedBy).toEqual([]);
    });

    it('嵌套依赖有本地修改时父依赖一并保留，不删除任何路径', async () => {
      previousExitCode = process.exitCode;
      env = await createTestEnv();
      const { parentPath, nestedPath } = await createNestedProject(env);
      await fs.writeFile(path.join(nestedPath, 'extra.h'), '// user header', 'utf-8');
      const projectHash = hashPath(env.projectDir);

      process.exitCode = undefined;
      const output = await captureReleaseJson(env, {});

      expect(output).toMatchObject({
        status: 'partial',
        projectRegistration: 'retained',
        removedPaths: [],
        summary: { release: 0, skip: 2 },
      });
      const parent = output.dependencies.find((item: { libName: string }) => item.libName === 'libParent');
      expect(parent.reason).toContain('嵌套依赖已跳过');
      expect(await exists(path.join(parentPath, 'macOS'))).toBe(true);
      await expect(fs.readFile(path.join(nestedPath, 'extra.h'), 'utf-8')).resolves.toBe('// user header');
      const registry = await loadRegistry(env);
      expect(registry.projects[projectHash].dependencies).toHaveLength(2);
      expect(registry.stores[`${PARENT.libName}:${PARENT.commit}:macOS`].usedBy).toEqual([projectHash]);
      expect(output.storeReferences.released).toEqual([]);
    });

    /** 旧版布局：父库的 dependencies 整体是指向 Store 中父库 _shared/dependencies 的链接。 */
    async function createLegacyLinkedDependenciesProject(
      env: TestEnv
    ): Promise<{ parentPath: string; parentStore: string; projectHash: string }> {
      await createMockStoreDataV2(env, { ...PARENT, platforms: ['macOS'] });
      await createMockGeneralStoreData(env, NESTED.libName, NESTED.commit, { registerInRegistry: true });
      const parentStore = path.join(env.storeDir, PARENT.libName, PARENT.commit);
      const parentPath = path.join(env.projectDir, '3rdparty', PARENT.libName);
      await fs.mkdir(path.join(parentStore, '_shared', 'dependencies', NESTED.libName), { recursive: true });
      await fs.mkdir(parentPath, { recursive: true });
      await fs.symlink(path.join(parentStore, 'macOS'), path.join(parentPath, 'macOS'), 'dir');
      await fs.symlink(
        path.join(parentStore, '_shared', 'dependencies'),
        path.join(parentPath, 'dependencies'),
        'dir'
      );
      for (const name of ['codepac-dep.json', 'common.h']) {
        await fs.copyFile(path.join(parentStore, '_shared', name), path.join(parentPath, name));
      }

      const projectHash = hashPath(env.projectDir);
      const registry = await loadRegistry(env);
      registry.projects[projectHash] = {
        path: env.projectDir,
        configPath: path.join(env.projectDir, '3rdparty', 'codepac-dep.json'),
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [
          { ...PARENT, platform: 'macOS', linkedPath: '3rdparty/libParent' },
          { ...NESTED, platform: 'general', linkedPath: '3rdparty/libParent/dependencies/libNested' },
        ],
      };
      for (const key of [
        `${PARENT.libName}:${PARENT.commit}:macOS`,
        `${PARENT.libName}:${PARENT.commit}:_shared`,
        `${NESTED.libName}:${NESTED.commit}:general`,
      ]) {
        registry.stores[key].usedBy = [projectHash];
      }
      await saveRegistry(env, registry);
      return { parentPath, parentStore, projectHash };
    }

    it('父库 dependencies 是指向 Store 的链接时，父库释放后嵌套依赖一并注销', async () => {
      previousExitCode = process.exitCode;
      env = await createTestEnv();
      const { parentPath, parentStore, projectHash } = await createLegacyLinkedDependenciesProject(env);

      const output = await captureReleaseJson(env, {});

      expect(output).toMatchObject({
        status: 'completed',
        projectRegistration: 'removed',
        removedPaths: ['3rdparty/libParent'],
        summary: { release: 1, missing: 1, skip: 0, removedPaths: 1 },
      });
      const nested = output.dependencies.find((item) => item.libName === NESTED.libName)!;
      expect(nested).toMatchObject({ action: 'missing', layout: 'missing' });
      expect(await exists(parentPath)).toBe(false);
      await expect(fs.access(path.join(parentStore, '_shared', 'dependencies', NESTED.libName))).resolves.toBeUndefined();
      const registry = await loadRegistry(env);
      expect(registry.projects[projectHash]).toBeUndefined();
      expect(registry.stores[`${NESTED.libName}:${NESTED.commit}:general`].usedBy).toEqual([]);
    });

    it('Store 中已没有父库版本时保留父库及嵌套依赖，并说明原因', async () => {
      previousExitCode = process.exitCode;
      env = await createTestEnv();
      const { parentPath, parentStore, projectHash } = await createLegacyLinkedDependenciesProject(env);
      await fs.rm(parentStore, { recursive: true, force: true });
      const registry = await loadRegistry(env);
      for (const key of Object.keys(registry.stores)) {
        if (key.startsWith(`${PARENT.libName}:`)) delete registry.stores[key];
      }
      for (const key of Object.keys(registry.libraries)) {
        if (key.startsWith(`${PARENT.libName}:`)) delete registry.libraries[key];
      }
      await saveRegistry(env, registry);

      process.exitCode = undefined;
      const output = await captureReleaseJson(env, {});

      expect(output).toMatchObject({
        status: 'partial',
        projectRegistration: 'retained',
        removedPaths: [],
        summary: { release: 0, skip: 2 },
      });
      const parent = output.dependencies.find((item) => item.libName === PARENT.libName)!;
      expect(parent.reason).toContain('Store 中已没有该版本 (libParent parent1)');
      expect(parent.reason).toContain('td link');
      const nested = output.dependencies.find((item) => item.libName === NESTED.libName)!;
      expect(nested.reason).toContain('所在父依赖已跳过: 3rdparty/libParent');
      expect(await exists(path.join(parentPath, 'dependencies'))).toBe(true);
      await expect(fs.readFile(path.join(parentPath, 'common.h'))).resolves.toBeDefined();
      const after = await loadRegistry(env);
      expect(after.projects[projectHash].dependencies).toHaveLength(2);
      expect(after.stores[`${NESTED.libName}:${NESTED.commit}:general`].usedBy).toEqual([projectHash]);
    });
  });

  it('--release 与 --remove 同时使用、或 --dry-run 未配合 --release 时返回 MISUSE', async () => {
    previousExitCode = process.exitCode;
    env = await createTestEnv();
    process.env.TANMI_DOCK_HOME = env.homeDir;
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    process.exitCode = undefined;
    await createUnlinkCommand().parseAsync(['--release', '--remove', env.projectDir], { from: 'user' });
    expect(process.exitCode).toBe(EXIT_CODES.MISUSE);

    process.exitCode = undefined;
    await createUnlinkCommand().parseAsync(['--dry-run', env.projectDir], { from: 'user' });
    expect(process.exitCode).toBe(EXIT_CODES.MISUSE);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    await expect(isGlobalLocked()).resolves.toBe(false);
  });
});
