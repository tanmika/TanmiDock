/**
 * TC-030: td link --only 只处理指定的库
 *
 * 测试场景:
 * - 只重新链接选中的库（版本变化时切换到新版本），其他库的链接、本地内容与登记不变
 * - 未选中的缺失库不会触发下载
 * - --dry-run 不写任何内容
 * - 指定的库不在依赖声明中时报错并列出可选库，嵌套依赖提示父库
 * - action 只保留配置目录位于选中库内的条目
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
import { linkProject } from '../../src/commands/link.js';
import { resetRegistry } from '../../src/core/registry.js';
import { LinkDownloadCoordinator } from '../../src/core/link/download-coordinator.js';
import { selectOnlyLibraries } from '../../src/core/link/scope-executor.js';
import { resolveLinkOnlySelection, isWithinLinkOnlySelection } from '../../src/core/link/only-selection.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';
import type { ProjectDependencyNode, DependencyScopeAction } from '../../src/core/project-dependency-graph.js';
import type { ParsedDependency } from '../../src/types/index.js';

const LIB_A = { libName: 'libA', commit: 'a1111111111111111111' };
const LIB_A_NEW = { libName: 'libA', commit: 'a2222222222222222222' };
const LIB_B = { libName: 'libB', commit: 'b1111111111111111111' };
const LIB_GEN = { libName: 'libGen', commit: 'g1111111111111111111' };
const LIB_MISSING = { libName: 'libMissing', commit: 'm1111111111111111111' };

async function writeConfig(env: TestEnv, libs: Array<{ libName: string; commit: string }>): Promise<void> {
  const thirdPartyDir = path.join(env.projectDir, '3rdparty');
  await fs.mkdir(thirdPartyDir, { recursive: true });
  await fs.writeFile(
    path.join(thirdPartyDir, 'codepac-dep.json'),
    JSON.stringify({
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
    }, null, 2),
    'utf-8'
  );
}

async function linkOnly(
  env: TestEnv,
  only: string[],
  options: { dryRun?: boolean; download?: boolean } = {}
): Promise<void> {
  process.env.TANMI_DOCK_HOME = env.homeDir;
  resetRegistry();
  await linkProject(env.projectDir, {
    platform: ['macOS'],
    yes: true,
    download: options.download ?? false,
    dryRun: options.dryRun ?? false,
    submodules: true,
    only,
  });
}

/** 全量链接 libA、libB、libGen 后，把配置中的 libA 升级到新版本。 */
async function createProject(env: TestEnv): Promise<void> {
  await createMockStoreDataV2(env, { ...LIB_A, platforms: ['macOS'] });
  await createMockStoreDataV2(env, { ...LIB_A_NEW, platforms: ['macOS'] });
  await createMockStoreDataV2(env, { ...LIB_B, platforms: ['macOS'] });
  await createMockGeneralStoreData(env, LIB_GEN.libName, LIB_GEN.commit, { registerInRegistry: true });
  await writeConfig(env, [LIB_A, LIB_B, LIB_GEN]);
  await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
  await writeConfig(env, [LIB_A_NEW, LIB_B, LIB_GEN]);
}

describe('TC-030: td link --only', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('只切换选中库，其他库的链接、本地内容与登记保持不变', async () => {
    env = await createTestEnv();
    await createProject(env);
    const projectHash = hashPath(env.projectDir);
    const thirdParty = path.join(env.projectDir, '3rdparty');

    // 制造未选中库的异常状态：全量 link 会修复它们，--only 必须原样保留。
    await fs.rm(path.join(thirdParty, 'libB', 'macOS'));
    await fs.writeFile(path.join(thirdParty, 'libGen', 'config.h'), '// local edit', 'utf-8');
    const registry = await loadRegistry(env);
    registry.projects.otherproject1 = {
      path: path.join(env.tempDir, 'other-project'),
      configPath: '3rdparty/codepac-dep.json',
      lastLinked: '2026-01-01T00:00:00.000Z',
      platforms: ['iOS'],
      dependencies: [],
    };
    await saveRegistry(env, registry);
    const before = await loadRegistry(env);
    const beforeOtherDeps = before.projects[projectHash].dependencies.filter(
      (dep: { libName: string }) => dep.libName !== 'libA'
    );

    await linkOnly(env, ['libA']);

    expect(await fs.readlink(path.join(thirdParty, 'libA', 'macOS'))).toBe(
      path.join(env.storeDir, LIB_A_NEW.libName, LIB_A_NEW.commit, 'macOS')
    );
    await expect(fs.lstat(path.join(thirdParty, 'libB', 'macOS'))).rejects.toThrow();
    await expect(fs.readFile(path.join(thirdParty, 'libGen', 'config.h'), 'utf-8')).resolves.toBe('// local edit');

    const after = await loadRegistry(env);
    const project = after.projects[projectHash];
    expect(project.dependencies.filter((dep: { libName: string }) => dep.libName === 'libA')).toEqual([
      expect.objectContaining({ commit: LIB_A_NEW.commit, platform: 'macOS', linkedPath: '3rdparty/libA' }),
    ]);
    expect(project.dependencies.filter((dep: { libName: string }) => dep.libName !== 'libA')).toEqual(beforeOtherDeps);
    expect(project.platforms).toEqual(before.projects[projectHash].platforms);
    expect(after.projects.otherproject1).toEqual(before.projects.otherproject1);

    expect(after.stores[`libA:${LIB_A.commit}:macOS`].usedBy).not.toContain(projectHash);
    expect(after.stores[`libA:${LIB_A.commit}:macOS`].unlinkedAt).toBeTypeOf('number');
    expect(after.stores[`libA:${LIB_A_NEW.commit}:macOS`].usedBy).toContain(projectHash);
    expect(after.stores[`libB:${LIB_B.commit}:macOS`].usedBy).toContain(projectHash);
    expect(after.stores[`libGen:${LIB_GEN.commit}:general`].usedBy).toContain(projectHash);
  });

  it('未选中的缺失库不会触发下载', async () => {
    env = await createTestEnv();
    await createProject(env);
    await writeConfig(env, [LIB_A_NEW, LIB_B, LIB_GEN, LIB_MISSING]);
    const downloadSpy = vi
      .spyOn(LinkDownloadCoordinator.prototype, 'download')
      .mockRejectedValue(new Error('unexpected download'));
    const executeSpy = vi
      .spyOn(LinkDownloadCoordinator.prototype, 'execute')
      .mockRejectedValue(new Error('unexpected download'));

    await linkOnly(env, ['libA'], { download: true });

    expect(downloadSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
    const registry = await loadRegistry(env);
    const deps = registry.projects[hashPath(env.projectDir)].dependencies;
    expect(deps.some((dep: { libName: string }) => dep.libName === 'libMissing')).toBe(false);
  });

  it('--dry-run 不修改项目与登记', async () => {
    env = await createTestEnv();
    await createProject(env);
    const registryPath = path.join(env.homeDir, 'registry.json');
    const registryBefore = await fs.readFile(registryPath, 'utf-8');

    await linkOnly(env, ['libA'], { dryRun: true });

    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
    expect(await fs.readlink(path.join(env.projectDir, '3rdparty', 'libA', 'macOS'))).toBe(
      path.join(env.storeDir, LIB_A.libName, LIB_A.commit, 'macOS')
    );
  });

  it('指定的库不在依赖声明中时报错并列出可选库', async () => {
    env = await createTestEnv();
    await createProject(env);
    const registryPath = path.join(env.homeDir, 'registry.json');
    const registryBefore = await fs.readFile(registryPath, 'utf-8');

    const failure = await linkOnly(env, ['libA,libNope']).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(CommandFailure);
    expect(failure).toMatchObject({ exitCode: EXIT_CODES.MISUSE });
    expect((failure as Error).message).toContain('libNope');
    expect((failure as Error).message).toContain('可选库: libA, libB, libGen');
    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
  });
});

describe('--only 选择规则', () => {
  const node = (
    libName: string,
    linkedPath: string,
    source: ProjectDependencyNode['source']
  ): ProjectDependencyNode => ({
    dependency: { libName } as ParsedDependency,
    source,
    configPath: '/p/3rdparty/codepac-dep.json',
    targetDir: '/p/3rdparty',
    linkedPath,
    effectiveCodepacPlatforms: [],
    effectiveLinkPlatforms: [],
    effectiveVars: {},
    effectiveDownloadOptions: { fullGit: false, unshallow: false, disableSparse: false },
  });
  const nodes = [
    node('libPixPie', '3rdparty/libPixPie', 'direct'),
    node('eigen', '3rdparty/libPixPie/dependencies/eigen', 'nested'),
    node('libcurl', '3rdparty/libcurl', 'direct'),
  ];

  it('嵌套依赖不能单独指定，提示父库', () => {
    let failure: unknown;
    try {
      resolveLinkOnlySelection(['eigen'], nodes);
    } catch (err) {
      failure = err;
    }
    expect(failure).toMatchObject({ exitCode: EXIT_CODES.MISUSE });
    expect((failure as Error).message).toContain('libPixPie 的嵌套依赖，请指定 libPixPie');
    expect((failure as Error).message).toContain('可选库: libPixPie, libcurl');
  });

  it('选中库的目录范围包含其嵌套依赖', () => {
    const selection = resolveLinkOnlySelection(['libPixPie'], nodes)!;
    expect([...selection.libs]).toEqual(['libPixPie']);
    expect(isWithinLinkOnlySelection(selection, { linkedPath: '3rdparty/libPixPie/dependencies/eigen' })).toBe(true);
    expect(isWithinLinkOnlySelection(selection, { linkedPath: '3rdparty/libPixPieExtra' })).toBe(false);
    expect(isWithinLinkOnlySelection(selection, { linkedPath: '3rdparty/libcurl' })).toBe(false);
    expect(
      isWithinLinkOnlySelection(selection, { linkedPath: '3rdparty/libPixPie', scope: 'sub/module' })
    ).toBe(false);
  });

  it('只保留配置目录位于选中库内的 action', () => {
    const configPath = '/p/3rdparty/codepac-dep.json';
    const action = (name: string, configDir: string): DependencyScopeAction => ({
      action: { name, command: `codepac install eigen --configdir ${configDir} --targetdir ${configDir}/dependencies` },
      parentConfigPath: configPath,
      parentTargetDir: '/p/3rdparty',
      source: 'direct',
    });
    const dependencies = [
      { libName: 'libPixPie' },
      { libName: 'libcurl' },
    ] as ParsedDependency[];
    const result = selectOnlyLibraries(new Set(['libPixPie']), configPath, dependencies, [
      action('pixpie-nested', 'libPixPie'),
      action('curl-nested', 'libcurl'),
    ]);
    expect(result.dependencies.map((item) => item.libName)).toEqual(['libPixPie']);
    expect(result.actions.map((item) => item.action.name)).toEqual(['pixpie-nested']);
    expect(result.skippedActions).toEqual(['curl-nested']);
  });
});
