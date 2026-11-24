/**
 * TC-030: td link --only 只处理指定的库
 *
 * 测试场景:
 * - 只重新链接选中的库（版本变化时切换到新版本），其他库的链接、本地内容与登记不变
 * - 未选中的缺失库不会触发下载
 * - --dry-run 不写任何内容
 * - 指定的库不在依赖声明中时报错并列出可选库，嵌套依赖提示父库
 * - action 只保留配置目录位于选中库内的条目
 * - .cache 配置快照：其余依赖也都已按声明链接时更新；有未同步的保持旧快照并提示完整 td link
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
import {
  resolveLinkOnlySelection,
  resolveLinkOnlyRemainder,
  isWithinLinkOnlySelection,
} from '../../src/core/link/only-selection.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';
import type {
  DependencyDiagnostic,
  ProjectDependencyNode,
  DependencyScopeAction,
} from '../../src/core/project-dependency-graph.js';
import type { ParsedDependency } from '../../src/types/index.js';

const LIB_A = { libName: 'libA', commit: 'a1111111111111111111' };
const LIB_A_NEW = { libName: 'libA', commit: 'a2222222222222222222' };
const LIB_A_ABSENT = { libName: 'libA', commit: 'a9999999999999999999' };
const LIB_B = { libName: 'libB', commit: 'b1111111111111111111' };
const LIB_B_NEW = { libName: 'libB', commit: 'b2222222222222222222' };
const LIB_PARENT = { libName: 'libParent', commit: 'c1111111111111111111' };
const LIB_NESTED = { libName: 'libNested', commit: 'd1111111111111111111' };
const LIB_OSS = { libName: 'libOss', commit: 'e1111111111111111111' };
const LIB_OSS_NEW = { libName: 'libOss', commit: 'e2222222222222222222' };
const LIB_CURL = { libName: 'libCurlX', commit: 'f1111111111111111111' };
const LIB_CURL_NEW = { libName: 'libCurlX', commit: 'f2222222222222222222' };
const SKIPPED_HINT = '.cache 配置快照未更新';
const REFRESHED_HINT = '已更新 .cache 配置快照';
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

function configFile(env: TestEnv): string {
  return path.join(env.projectDir, '3rdparty', 'codepac-dep.json');
}

function cacheFile(env: TestEnv): string {
  return path.join(env.projectDir, '3rdparty', '.cache', 'codepac-dep.json');
}

async function readText(file: string): Promise<string | null> {
  return fs.readFile(file, 'utf-8').catch(() => null);
}

/** 执行并收集命令输出的文本行。 */
async function captureOutput(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await run();
  } finally {
    logSpy.mockRestore();
  }
  return lines;
}

/**
 * 父库 libParent 的共享内容里带嵌套配置 dependencies/codepac-dep.json（声明 libNested），
 * 主配置通过 action 安装它；全量链接 libA、libParent 后把配置中的 libA 升级到新版本。
 */
async function createNestedProject(env: TestEnv): Promise<{ nestedDir: string }> {
  const parentShared = path.join(env.storeDir, LIB_PARENT.libName, LIB_PARENT.commit, '_shared');
  await fs.mkdir(path.join(parentShared, 'dependencies'), { recursive: true });
  await fs.writeFile(
    path.join(parentShared, 'dependencies', 'codepac-dep.json'),
    JSON.stringify({
      version: '1.0.0',
      vars: {},
      repos: {
        common: [{
          url: `https://github.com/test/${LIB_NESTED.libName}.git`,
          commit: LIB_NESTED.commit,
          branch: 'main',
          dir: LIB_NESTED.libName,
        }],
      },
    }, null, 2),
    'utf-8'
  );
  await createMockStoreDataV2(env, { ...LIB_PARENT, platforms: ['macOS'] });
  await createMockStoreDataV2(env, { ...LIB_A, platforms: ['macOS'] });
  await createMockStoreDataV2(env, { ...LIB_A_NEW, platforms: ['macOS'] });
  await createMockGeneralStoreData(env, LIB_NESTED.libName, LIB_NESTED.commit, { registerInRegistry: true });

  const writeNestedConfig = async (libA: { libName: string; commit: string }): Promise<void> => {
    await fs.mkdir(path.join(env.projectDir, '3rdparty'), { recursive: true });
    await fs.writeFile(
      configFile(env),
      JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: {
          common: [libA, LIB_PARENT].map((lib) => ({
            url: `https://github.com/test/${lib.libName}.git`,
            commit: lib.commit,
            branch: 'main',
            dir: lib.libName,
          })),
        },
        actions: {
          common: [{
            name: 'installNested',
            command: `codepac install ${LIB_NESTED.libName} --configdir ${LIB_PARENT.libName}/dependencies`,
          }],
        },
      }, null, 2),
      'utf-8'
    );
  };
  await writeNestedConfig(LIB_A);
  await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
  await writeNestedConfig(LIB_A_NEW);
  const nestedDir = path.join(env.projectDir, '3rdparty', LIB_PARENT.libName, 'dependencies');
  // 夹具自检：全量 link 已装好嵌套依赖并写入嵌套配置快照。
  await fs.access(path.join(nestedDir, LIB_NESTED.libName));
  const nestedConfig = await fs.readFile(path.join(nestedDir, 'codepac-dep.json'), 'utf-8');
  expect(await fs.readFile(path.join(nestedDir, '.cache', 'codepac-dep.json'), 'utf-8')).toBe(nestedConfig);
  return { nestedDir };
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

describe('TC-030: td link --only 与 .cache 配置快照', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('其余库都已按声明链接时更新配置快照', async () => {
    env = await createTestEnv();
    await createProject(env);
    const config = await readText(configFile(env));
    // 全量 link 写入的是 libA 升级前的配置。
    expect(await readText(cacheFile(env))).not.toBe(config);

    const lines = await captureOutput(() => linkOnly(env!, ['libA']));

    expect(await readText(cacheFile(env))).toBe(config);
    expect(lines.some((line) => line.includes(REFRESHED_HINT))).toBe(true);
    expect(lines.some((line) => line.includes(SKIPPED_HINT))).toBe(false);
  });

  it('其余库声明的版本尚未链接时保持旧快照并提示完整 td link，逐个补齐后更新', async () => {
    env = await createTestEnv();
    await createProject(env);
    await createMockStoreDataV2(env, { ...LIB_B_NEW, platforms: ['macOS'] });
    await writeConfig(env, [LIB_A_NEW, LIB_B_NEW, LIB_GEN]);
    const config = await readText(configFile(env));
    const cacheBefore = await readText(cacheFile(env));

    const lines = await captureOutput(() => linkOnly(env!, ['libA']));

    expect(await readText(cacheFile(env))).toBe(cacheBefore);
    const hint = lines.find((line) => line.includes(SKIPPED_HINT));
    expect(hint).toContain('3rdparty/libB');
    expect(hint).not.toContain('3rdparty/libGen');
    expect(hint).toContain('完整的 td link');
    expect(lines.some((line) => line.includes(REFRESHED_HINT))).toBe(false);
    // libB 仍停在旧版本：--only 没有碰它。
    expect(await fs.readlink(path.join(env.projectDir, '3rdparty', 'libB', 'macOS'))).toBe(
      path.join(env.storeDir, LIB_B.libName, LIB_B.commit, 'macOS')
    );

    const linesAfter = await captureOutput(() => linkOnly(env!, ['libB']));

    expect(await readText(cacheFile(env))).toBe(config);
    expect(linesAfter.some((line) => line.includes(REFRESHED_HINT))).toBe(true);
  });

  it('其余库的平台链接被删除时保持旧快照', async () => {
    env = await createTestEnv();
    await createProject(env);
    const cacheBefore = await readText(cacheFile(env));
    await fs.rm(path.join(env.projectDir, '3rdparty', 'libB', 'macOS'));

    const lines = await captureOutput(() => linkOnly(env!, ['libA']));

    expect(await readText(cacheFile(env))).toBe(cacheBefore);
    expect(lines.find((line) => line.includes(SKIPPED_HINT))).toContain('3rdparty/libB');
  });

  it('选中的库本次没有链接成功时保持旧快照', async () => {
    env = await createTestEnv();
    await createProject(env);
    await writeConfig(env, [LIB_A_ABSENT, LIB_B, LIB_GEN]);
    const cacheBefore = await readText(cacheFile(env));

    const lines = await captureOutput(() => linkOnly(env!, ['libA'], { download: false }));

    expect(await readText(cacheFile(env))).toBe(cacheBefore);
    const hint = lines.find((line) => line.includes(SKIPPED_HINT));
    expect(hint).toContain('3rdparty/libA');
    expect(hint).toContain('本次未链接成功');
  });

  it('快照本来就与配置一致时不核对其余库，也不提示', async () => {
    env = await createTestEnv();
    await createProject(env);
    await writeConfig(env, [LIB_A, LIB_B, LIB_GEN]);
    const config = await readText(configFile(env));
    expect(await readText(cacheFile(env))).toBe(config);
    await fs.rm(path.join(env.projectDir, '3rdparty', 'libB', 'macOS'));

    const lines = await captureOutput(() => linkOnly(env!, ['libA']));

    expect(await readText(cacheFile(env))).toBe(config);
    expect(lines.some((line) => line.includes(SKIPPED_HINT))).toBe(false);
    expect(lines.some((line) => line.includes(REFRESHED_HINT))).toBe(false);
  });

  it('--dry-run 不更新配置快照', async () => {
    env = await createTestEnv();
    await createProject(env);
    const cacheBefore = await readText(cacheFile(env));

    await linkOnly(env, ['libA'], { dryRun: true });

    expect(await readText(cacheFile(env))).toBe(cacheBefore);
  });

  it('不带 --only 的完整 link 仍然直接写入配置快照，不做其余依赖核对', async () => {
    env = await createTestEnv();
    await createProject(env);
    // 完整 link 的既有行为：有库缺失且不下载时也写入快照。
    await writeConfig(env, [LIB_A_NEW, LIB_B, LIB_GEN, LIB_MISSING]);
    const config = await readText(configFile(env));

    const lines = await captureOutput(() =>
      runCommand('link', { platform: ['macOS'], yes: true, download: false }, env!, env!.projectDir)
    );

    expect(await readText(cacheFile(env))).toBe(config);
    expect(lines.some((line) => line.includes(SKIPPED_HINT))).toBe(false);
    expect(lines.some((line) => line.includes(REFRESHED_HINT))).toBe(false);
  });

  it('未选中父库的嵌套依赖和嵌套配置快照都已同步时更新配置快照，且不改动父库目录', async () => {
    env = await createTestEnv();
    const { nestedDir } = await createNestedProject(env);
    const config = await readText(configFile(env));
    const nestedStatBefore = await fs.stat(path.join(nestedDir, '.cache', 'codepac-dep.json'));

    const lines = await captureOutput(() => linkOnly(env!, ['libA']));

    expect(await readText(cacheFile(env))).toBe(config);
    expect(lines.some((line) => line.includes(REFRESHED_HINT))).toBe(true);
    const nestedStatAfter = await fs.stat(path.join(nestedDir, '.cache', 'codepac-dep.json'));
    expect(nestedStatAfter.mtimeMs).toBe(nestedStatBefore.mtimeMs);
    expect(nestedStatAfter.ino).toBe(nestedStatBefore.ino);
  });

  it('未选中父库的嵌套依赖不在时保持旧快照', async () => {
    env = await createTestEnv();
    const { nestedDir } = await createNestedProject(env);
    const cacheBefore = await readText(cacheFile(env));
    await fs.rm(path.join(nestedDir, LIB_NESTED.libName), { recursive: true, force: true });

    const lines = await captureOutput(() => linkOnly(env!, ['libA']));

    expect(await readText(cacheFile(env))).toBe(cacheBefore);
    expect(lines.find((line) => line.includes(SKIPPED_HINT))).toContain(
      `3rdparty/${LIB_PARENT.libName}/dependencies/${LIB_NESTED.libName}`
    );
    // --only 不修复未选中父库的嵌套依赖。
    await expect(fs.lstat(path.join(nestedDir, LIB_NESTED.libName))).rejects.toThrow();
  });

  it('未选中父库的嵌套配置快照未同步时保持旧快照，且不代为写入', async () => {
    env = await createTestEnv();
    const { nestedDir } = await createNestedProject(env);
    const cacheBefore = await readText(cacheFile(env));
    await fs.rm(path.join(nestedDir, '.cache', 'codepac-dep.json'));

    const lines = await captureOutput(() => linkOnly(env!, ['libA']));

    expect(await readText(cacheFile(env))).toBe(cacheBefore);
    const hint = lines.find((line) => line.includes(SKIPPED_HINT));
    expect(hint).toContain(`3rdparty/${LIB_PARENT.libName}/dependencies/codepac-dep.json`);
    expect(hint).toContain('嵌套配置快照未同步');
    await expect(fs.lstat(path.join(nestedDir, '.cache', 'codepac-dep.json'))).rejects.toThrow();
  });

  it('选中库的嵌套配置把依赖装到库目录之外时，该依赖随选中库处理，不按旧声明核对', async () => {
    env = await createTestEnv();
    const thirdParty = path.join(env.projectDir, '3rdparty');
    // 与 PixSoda 的 libAliyunOSS 相同：库自带的配置声明 libCurlX，由主配置的 action 装到 3rdparty 顶层。
    const ossConfig = (curl: { libName: string; commit: string }): string =>
      JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: {
          common: [{
            url: `https://github.com/test/${curl.libName}.git`,
            commit: curl.commit,
            branch: 'main',
            dir: curl.libName,
          }],
        },
      }, null, 2);
    await createMockStoreDataV2(env, {
      ...LIB_OSS, platforms: ['macOS'], sharedFiles: { 'codepac-dep.json': ossConfig(LIB_CURL) },
    });
    await createMockStoreDataV2(env, {
      ...LIB_OSS_NEW, platforms: ['macOS'], sharedFiles: { 'codepac-dep.json': ossConfig(LIB_CURL_NEW) },
    });
    await createMockStoreDataV2(env, { ...LIB_CURL, platforms: ['macOS'] });
    await createMockStoreDataV2(env, { ...LIB_CURL_NEW, platforms: ['macOS'] });
    await createMockStoreDataV2(env, { ...LIB_B, platforms: ['macOS'] });
    const writeMainConfig = async (oss: { libName: string; commit: string }): Promise<void> => {
      await fs.mkdir(thirdParty, { recursive: true });
      await fs.writeFile(
        configFile(env!),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [oss, LIB_B].map((lib) => ({
              url: `https://github.com/test/${lib.libName}.git`,
              commit: lib.commit,
              branch: 'main',
              dir: lib.libName,
            })),
          },
          actions: {
            common: [{
              name: LIB_OSS.libName,
              command: `codepac install ${LIB_CURL.libName} --configdir ${LIB_OSS.libName} --targetdir .`,
            }],
          },
        }, null, 2),
        'utf-8'
      );
    };
    await writeMainConfig(LIB_OSS);
    await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
    expect(await fs.readlink(path.join(thirdParty, LIB_CURL.libName, 'macOS'))).toBe(
      path.join(env.storeDir, LIB_CURL.libName, LIB_CURL.commit, 'macOS')
    );
    await writeMainConfig(LIB_OSS_NEW);
    const config = await readText(configFile(env));

    const lines = await captureOutput(() => linkOnly(env!, [LIB_OSS.libName]));

    expect(await fs.readlink(path.join(thirdParty, LIB_OSS.libName, 'macOS'))).toBe(
      path.join(env.storeDir, LIB_OSS_NEW.libName, LIB_OSS_NEW.commit, 'macOS')
    );
    expect(await fs.readlink(path.join(thirdParty, LIB_CURL.libName, 'macOS'))).toBe(
      path.join(env.storeDir, LIB_CURL_NEW.libName, LIB_CURL_NEW.commit, 'macOS')
    );
    expect(await readText(cacheFile(env))).toBe(config);
    expect(lines.some((line) => line.includes(REFRESHED_HINT))).toBe(true);
    expect(lines.some((line) => line.includes(SKIPPED_HINT))).toBe(false);
  });

  it('选中父库时其嵌套配置快照随父库一起同步，其余库已同步则更新配置快照', async () => {
    env = await createTestEnv();
    const { nestedDir } = await createNestedProject(env);
    const config = await readText(configFile(env));
    await fs.rm(path.join(nestedDir, '.cache', 'codepac-dep.json'));
    // 让 libA 回到已链接的版本，只剩父库的嵌套配置快照需要补。
    await linkOnly(env, ['libA']);
    expect(await readText(cacheFile(env))).not.toBe(config);

    const lines = await captureOutput(() => linkOnly(env!, [LIB_PARENT.libName]));

    expect(await readText(path.join(nestedDir, '.cache', 'codepac-dep.json'))).toBe(
      await readText(path.join(nestedDir, 'codepac-dep.json'))
    );
    expect(await readText(cacheFile(env))).toBe(config);
    expect(lines.some((line) => line.includes(REFRESHED_HINT))).toBe(true);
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

  it('其余依赖不含选中库目录内的依赖，也不含选中库嵌套配置声明的依赖和解析错误', () => {
    const nested = (libName: string, linkedPath: string, configPath: string): ProjectDependencyNode => ({
      ...node(libName, linkedPath, 'nested'),
      configPath,
    });
    const diagnostic = (
      code: DependencyDiagnostic['code'],
      configPath: string,
      severity: DependencyDiagnostic['severity'] = 'error'
    ): DependencyDiagnostic => ({ code, severity, message: code, configPath });
    const registered = [
      { libName: 'libcurl', commit: 'c1', platform: 'macOS', linkedPath: '3rdparty/libcurl' },
    ];
    const allNodes = [
      ...nodes,
      // 选中库的嵌套配置把依赖装到了自己目录之外。
      nested('zlib', '3rdparty/zlib', '/p/3rdparty/libPixPie/dependencies/codepac-dep.json'),
      nested('openssl', '3rdparty/libcurl/dependencies/openssl', '/p/3rdparty/libcurl/dependencies/codepac-dep.json'),
    ];
    const selection = resolveLinkOnlySelection(['libPixPie'], allNodes)!;

    const remainder = resolveLinkOnlyRemainder(selection, {
      projectRoot: '/p',
      nodes: allNodes,
      diagnostics: [
        diagnostic('config-invalid', '/p/3rdparty/libPixPie/dependencies/codepac-dep.json'),
        diagnostic('config-invalid', '/p/3rdparty/libcurl/dependencies/codepac-dep.json'),
        diagnostic('action-config-missing', '/p/3rdparty/libcurl/extra/codepac-dep.json'),
        diagnostic('dependency-path-conflict', '/p/3rdparty/codepac-dep.json', 'warning'),
        diagnostic('action-invalid', '/p/3rdparty/codepac-dep.json'),
      ],
      registered,
    });

    expect(remainder.nodes.map((item) => item.linkedPath)).toEqual([
      '3rdparty/libcurl',
      '3rdparty/libcurl/dependencies/openssl',
    ]);
    expect(remainder.diagnostics.map((item) => `${item.code}:${item.configPath}`)).toEqual([
      'config-invalid:/p/3rdparty/libcurl/dependencies/codepac-dep.json',
      'action-invalid:/p/3rdparty/codepac-dep.json',
    ]);
    expect(remainder.registered).toBe(registered);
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
