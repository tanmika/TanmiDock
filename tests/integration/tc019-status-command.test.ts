/**
 * TC-019: status 命令测试
 *
 * 测试场景:
 * - S-4.1.1: 已链接项目的状态显示
 * - S-4.1.2: 未链接项目的状态显示
 * - S-4.1.3: 链接失效检测
 * - S-4.2.1: --json 选项输出
 * - S-4.2.2: 多库状态统计
 *
 * v2.0: 调用 showStatus() 入口函数
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import {
  createTestEnv,
  createMockStoreDataV2,
  loadRegistry,
  saveRegistry,
  runCommand,
  hashPath,
  type TestEnv,
} from './setup.js';
import { isSymlink } from '../../src/core/linker.js';
import { StatusCollectionService } from '../../src/core/status-collection-service.js';
import { createStatusCommand } from '../../src/commands/status.js';
import { EXIT_CODES } from '../../src/utils/exit-codes.js';

/**
 * 创建测试项目配置文件
 */
async function createProjectConfig(
  env: TestEnv,
  deps: Array<{ libName: string; commit: string }>
): Promise<void> {
  const thirdPartyDir = path.join(env.projectDir, '3rdparty');
  await fs.mkdir(thirdPartyDir, { recursive: true });

  const codepacDep = {
    version: '1.0.0',
    vars: {},
    repos: {
      common: deps.map(d => ({
        url: `https://github.com/test/${d.libName}.git`,
        commit: d.commit,
        branch: 'main',
        dir: d.libName,
      })),
    },
  };
  await fs.writeFile(
    path.join(thirdPartyDir, 'codepac-dep.json'),
    JSON.stringify(codepacDep, null, 2),
    'utf-8'
  );
}

async function writeConfig(
  configPath: string,
  deps: Array<{ libName: string; commit: string }>,
  actions?: Array<{ command: string; dir?: string }>
): Promise<void> {
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(
    configPath,
    JSON.stringify({
      version: '1.0.0',
      vars: {},
      repos: {
        common: deps.map(d => ({
          url: `https://github.com/test/${d.libName}.git`,
          commit: d.commit,
          branch: 'main',
          dir: d.libName,
        })),
      },
      ...(actions ? { actions: { common: actions.map(action => ({ command: action.command, dir: action.dir ?? '' })) } } : {}),
    }, null, 2),
    'utf-8'
  );
}

/**
 * 创建已链接的测试项目
 */
async function createLinkedProject(
  env: TestEnv,
  deps: Array<{ libName: string; commit: string; platforms: string[] }>,
  linkPlatforms: string[]
): Promise<void> {
  // 创建 Store 数据
  for (const dep of deps) {
    await createMockStoreDataV2(env, {
      libName: dep.libName,
      commit: dep.commit,
      platforms: dep.platforms,
      referencedBy: [],
    });
  }

  // 创建配置文件
  await createProjectConfig(
    env,
    deps.map(d => ({ libName: d.libName, commit: d.commit }))
  );

  // 执行 link 命令
  await runCommand('link', { platform: linkPlatforms, yes: true }, env, env.projectDir);
}

/**
 * 运行 status 命令并捕获 JSON 输出
 */
async function runStatusAndGetJson(
  env: TestEnv,
  projectPath?: string,
  all = false
): Promise<unknown> {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await runCommand('status', { json: true, all }, env, projectPath ?? env.projectDir);
    expect(spy).toHaveBeenCalledTimes(1);
    return JSON.parse(String(spy.mock.calls[0][0]));
  } finally {
    spy.mockRestore();
  }
}

async function runStatusCommandEntry(
  env: TestEnv,
  args: string[]
): Promise<{ stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  process.env.TANMI_DOCK_HOME = env.homeDir;
  const { resetRegistry } = await import('../../src/core/registry.js');
  resetRegistry();

  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const stdoutSpy = vi.spyOn(console, 'log').mockImplementation((value?: unknown) => {
    stdout.push(String(value ?? ''));
  });
  const stderrSpy = vi.spyOn(console, 'error').mockImplementation((value?: unknown) => {
    stderr.push(String(value ?? ''));
  });

  try {
    await createStatusCommand().parseAsync(['node', 'td', ...args]);
    return { stdout, stderr, exitCode: process.exitCode };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = previousExitCode;
  }
}

async function replaceWithLegacyConfig(env: TestEnv): Promise<{
  configPath: string;
  content: string;
  mtimeMs: number;
}> {
  const configPath = path.join(env.homeDir, 'config.json');
  const cfg = JSON.parse(await fs.readFile(configPath, 'utf-8')) as Record<string, unknown>;
  cfg.version = '1.1.0';
  delete cfg.gitLightweightDownload;
  await fs.writeFile(configPath, JSON.stringify(cfg, null, 2), 'utf-8');
  const fixedTime = new Date('2001-02-03T04:05:06.000Z');
  await fs.utimes(configPath, fixedTime, fixedTime);
  return {
    configPath,
    content: await fs.readFile(configPath, 'utf-8'),
    mtimeMs: (await fs.stat(configPath)).mtimeMs,
  };
}

describe('TC-019: status 命令测试', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  describe('S-4.0: 核心只读状态收集', () => {
    it('单项目与全项目通过同一核心服务返回完整展示数据', async () => {
      env = await createTestEnv();
      await createLinkedProject(
        env,
        [
          {
            libName: 'libStatusCollection',
            commit: 'statuscollection1',
            platforms: ['macOS'],
          },
        ],
        ['macOS']
      );
      const service = new StatusCollectionService();

      const project = await service.collectProject(env.projectDir);
      const all = await service.collectAllProjects();

      expect(project).toMatchObject({
        absolutePath: env.projectDir,
        normalizedPath: env.projectDir,
        dependencies: { total: 1, linked: 1, broken: 0, unlinked: 0 },
        diagnostics: [],
      });
      expect(project.configPath).toBe(
        path.join(env.projectDir, '3rdparty', 'codepac-dep.json')
      );
      expect(all.projects).toHaveLength(1);
      expect(all.items).toEqual([
        expect.objectContaining({
          projectHash: hashPath(env.projectDir),
          pathExists: true,
          report: expect.objectContaining({ total: expect.any(Object) }),
        }),
      ]);
      expect(all.projectReports[hashPath(env.projectDir)]).toBe(all.items[0].report);
      expect(all.projectPathsByHash[hashPath(env.projectDir)]).toBe(env.projectDir);
      expect(all.snapshot.id).toEqual(expect.any(String));
    });

    it('名称中间包含 @ 的结构化通用规则保持唯一身份和完整业务字段', async () => {
      env = await createTestEnv();
      await createProjectConfig(env, [
        { libName: 'foo@bar', commit: 'named-status-commit' },
      ]);
      const registry = await loadRegistry(env);
      registry.manualUnavailableRules = [{ libName: 'foo@bar', platforms: ['wasm'] }];
      await saveRegistry(env, registry);
      const { resetRegistry } = await import('../../src/core/registry.js');
      resetRegistry();

      const status = await new StatusCollectionService().collectProject(env.projectDir);

      expect(status.manualRules).toEqual([
        {
          key: '["foo@bar",null]',
          libName: 'foo@bar',
          platforms: ['wasm'],
        },
      ]);
    });

    it('全项目状态在登记目录访问失败时停止并记录文件系统返回', async () => {
      env = await createTestEnv();
      await createLinkedProject(
        env,
        [{ libName: 'libStatusAccessFailure', commit: 'status-access', platforms: ['macOS'] }],
        ['macOS']
      );
      const originalAccess = fs.access.bind(fs);
      const accessError = Object.assign(new Error('permission denied'), {
        code: 'EACCES',
        errno: -13,
        syscall: 'access',
      });
      const accessSpy = vi.spyOn(fs, 'access').mockImplementation(async (targetPath, mode) => {
        if (String(targetPath) === env!.projectDir) throw accessError;
        return originalAccess(targetPath, mode);
      });
      const logger = await import('../../src/utils/logger.js');
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});

      try {
        const thrown = await new StatusCollectionService()
          .collectAllProjects()
          .catch((error: unknown) => error);

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).toMatchObject({ kind: 'filesystem' });
        expect((thrown as Error).message).toContain('无法访问目录');
        expect(debugSpy).toHaveBeenCalledWith(
          expect.stringContaining('stage=inspect-registered-project')
        );
        expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('code=EACCES'));
      } finally {
        accessSpy.mockRestore();
        debugSpy.mockRestore();
      }
    });

    it('依赖目录读取失败时停止并记录检查环节', async () => {
      env = await createTestEnv();
      const libName = 'libStatusReadFailure';
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await createProjectConfig(env, [{ libName, commit: 'status-read-failure' }]);
      await fs.mkdir(localPath, { recursive: true });
      const originalReaddir = fs.readdir.bind(fs);
      const readError = Object.assign(new Error('operation not permitted'), {
        code: 'EPERM',
        errno: -1,
        syscall: 'scandir',
      });
      const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(async (targetPath, options) => {
        if (String(targetPath) === localPath) throw readError;
        return originalReaddir(targetPath, options as never);
      });
      const logger = await import('../../src/utils/logger.js');
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});

      try {
        const thrown = await new StatusCollectionService()
          .collectProject(env.projectDir)
          .catch((error: unknown) => error);

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).toMatchObject({ kind: 'filesystem' });
        expect((thrown as Error).message).toContain('无法检查依赖目录');
        expect(debugSpy).toHaveBeenCalledWith(
          expect.stringContaining('链接状态检查失败')
        );
        expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('code=EPERM'));
      } finally {
        readdirSpy.mockRestore();
        debugSpy.mockRestore();
      }
    });

    it('依赖检查中的普通程序异常返回内部错误而非文件系统错误', async () => {
      env = await createTestEnv();
      const libName = 'libStatusProgramFailure';
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await createProjectConfig(env, [{ libName, commit: 'status-program-failure' }]);
      await fs.mkdir(localPath, { recursive: true });
      const originalReaddir = fs.readdir.bind(fs);
      const programError = Object.assign(
        new TypeError('unexpected status classifier failure'),
        { code: 'ERR_INVALID_ARG_TYPE' }
      );
      const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(async (targetPath, options) => {
        if (String(targetPath) === localPath) throw programError;
        return originalReaddir(targetPath, options as never);
      });

      try {
        const serviceError = await new StatusCollectionService()
          .collectProject(env.projectDir)
          .catch((error: unknown) => error);
        expect(serviceError).toMatchObject({ kind: 'internal' });

        const commandResult = await runStatusCommandEntry(env, [env.projectDir, '--json']);
        expect(commandResult.stdout).toEqual([]);
        expect(commandResult.stderr).toEqual([
          expect.stringContaining('unexpected status classifier failure'),
        ]);
        expect(commandResult.exitCode).toBe(EXIT_CODES.SOFTWARE);
      } finally {
        readdirSpy.mockRestore();
      }
    });
  });

  describe('S-4.1.1: 已链接项目的状态显示', () => {
    it('should show linked status for linked project', async () => {
      env = await createTestEnv();

      const libName = 'libStatusLinked';
      const commit = 'statuslinked123456';

      // 创建并链接
      await createLinkedProject(
        env,
        [{ libName, commit, platforms: ['macOS'] }],
        ['macOS']
      );

      // 验证已链接
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      expect(await isSymlink(path.join(localPath, 'macOS'))).toBe(true);

      // 执行 status 命令并获取 JSON 输出
      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { linked: number; broken: number; unlinked: number };
      };

      expect(jsonOutput.dependencies.linked).toBe(1);
      expect(jsonOutput.dependencies.broken).toBe(0);
      expect(jsonOutput.dependencies.unlinked).toBe(0);
    });

    it('should show project platforms and last linked time', async () => {
      env = await createTestEnv();

      const libName = 'libStatusInfo';
      const commit = 'statusinfo123456';

      // 创建并链接
      await createLinkedProject(
        env,
        [{ libName, commit, platforms: ['macOS', 'iOS'] }],
        ['macOS', 'iOS']
      );

      // 执行 status 命令
      const jsonOutput = (await runStatusAndGetJson(env)) as {
        platforms: string[];
        lastLinked: string | null;
      };

      expect(jsonOutput.platforms).toContain('macOS');
      expect(jsonOutput.platforms).toContain('iOS');
      expect(jsonOutput.lastLinked).not.toBeNull();
    });

    it('should resolve 3rdparty path to linked project root', async () => {
      env = await createTestEnv();

      const libName = 'libStatusRootNormalized';
      const commit = 'statusrootnorm123';

      await createLinkedProject(
        env,
        [{ libName, commit, platforms: ['macOS'] }],
        ['macOS']
      );

      const jsonOutput = (await runStatusAndGetJson(env, path.join(env.projectDir, '3rdparty'))) as {
        lastLinked: string | null;
        dependencies: { linked: number; broken: number; unlinked: number };
      };

      expect(jsonOutput.lastLinked).not.toBeNull();
      expect(jsonOutput.dependencies.linked).toBe(1);
      expect(jsonOutput.dependencies.broken).toBe(0);
      expect(jsonOutput.dependencies.unlinked).toBe(0);
    });

    it('should include current-project manual unavailable rules in json output', async () => {
      env = await createTestEnv();

      const libName = 'libStatusManualRule';
      const commit = 'statusmanual1234';

      await createLinkedProject(
        env,
        [{ libName, commit, platforms: ['macOS'] }],
        ['macOS']
      );

      const registry = await loadRegistry(env);
      registry.manualUnavailablePlatforms[libName] = ['wasm'];
      await saveRegistry(env, registry);

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        manualUnavailableRules: Array<{ key: string; platforms: string[] }>;
      };

      expect(jsonOutput.manualUnavailableRules).toEqual([
        { key: JSON.stringify([libName, null]), libName, platforms: ['wasm'] },
      ]);
    });
  });

  describe('S-4.1.2: 未链接项目的状态显示', () => {
    it('should show unlinked status for new project', async () => {
      env = await createTestEnv();

      const libName = 'libStatusUnlinked';
      const commit = 'statusunlinked123456';

      // 只创建配置文件，不执行 link
      await createProjectConfig(env, [{ libName, commit }]);

      // 执行 status 命令
      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { linked: number; unlinked: number };
        lastLinked: string | null;
        unlinkedList: string[];
      };

      expect(jsonOutput.dependencies.linked).toBe(0);
      expect(jsonOutput.dependencies.unlinked).toBe(1);
      expect(jsonOutput.lastLinked).toBeNull();
      expect(jsonOutput.unlinkedList.length).toBe(1);
    });
  });

  describe('S-4.1.3: 链接失效检测', () => {
    it('should detect broken links when Store is removed', async () => {
      env = await createTestEnv();

      const libName = 'libStatusBroken';
      const commit = 'statusbroken123456';

      // 创建并链接
      await createLinkedProject(
        env,
        [{ libName, commit, platforms: ['macOS'] }],
        ['macOS']
      );

      // 删除 Store 中的目录（模拟链接失效）
      const storePlatformPath = path.join(env.storeDir, libName, commit, 'macOS');
      await fs.rm(storePlatformPath, { recursive: true, force: true });

      // 执行 status 命令
      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { broken: number };
        brokenList: string[];
      };

      expect(jsonOutput.dependencies.broken).toBe(1);
      expect(jsonOutput.brokenList.length).toBe(1);
    });
  });

  describe('S-4.2.1: --json 选项输出', () => {
    it('should output valid JSON with --json option', async () => {
      env = await createTestEnv();

      const libName = 'libStatusJson';
      const commit = 'statusjson123456';

      // 创建并链接
      await createLinkedProject(
        env,
        [{ libName, commit, platforms: ['macOS'] }],
        ['macOS']
      );

      // 执行 status 命令
      const jsonOutput = (await runStatusAndGetJson(env)) as Record<string, unknown>;

      // 验证 JSON 结构
      expect(jsonOutput).toHaveProperty('project');
      expect(jsonOutput).toHaveProperty('lastLinked');
      expect(jsonOutput).toHaveProperty('platforms');
      expect(jsonOutput).toHaveProperty('dependencies');
      expect(jsonOutput.dependencies).toHaveProperty('total');
      expect((jsonOutput.dependencies as Record<string, unknown>)).toHaveProperty('linked');
      expect((jsonOutput.dependencies as Record<string, unknown>)).toHaveProperty('broken');
      expect((jsonOutput.dependencies as Record<string, unknown>)).toHaveProperty('unlinked');
      expect(jsonOutput).toHaveProperty('brokenList');
      expect(jsonOutput).toHaveProperty('unlinkedList');
    });

    it('should expose unified space amounts in --all --json output', async () => {
      env = await createTestEnv();
      await createLinkedProject(
        env,
        [{ libName: 'libStatusSpace', commit: 'statusspace123456', platforms: ['macOS'] }],
        ['macOS']
      );

      const jsonOutput = (await runStatusAndGetJson(env, undefined, true)) as {
        space: {
          totals: {
            physical: { bytes: number; basis: string; quality: string };
            registered: { bytes: number; basis: string };
          };
          projectReports: Record<string, { total: { bytes: number; basis: string } }>;
          sharing: { saved: { bytes: number; basis: string } };
        };
      };

      expect(jsonOutput.space.totals.physical).toMatchObject({
        basis: 'allocated',
        quality: 'exact',
      });
      expect(jsonOutput.space.totals.registered.basis).toBe('recorded');
      expect(jsonOutput.space.totals.physical.bytes).toBeGreaterThan(0);
      expect(Object.values(jsonOutput.space.projectReports)[0].total.bytes).toBeGreaterThan(0);
      expect(Object.values(jsonOutput.space.projectReports)[0].total.basis).toBe('recorded');
      expect(jsonOutput.space.sharing.saved.basis).toBe('estimated');
    });

    it('should keep single-project and all-project JSON clean when debug logging is enabled', async () => {
      env = await createTestEnv();
      await createLinkedProject(
        env,
        [{ libName: 'libStatusDebugJson', commit: 'statusdebugjson1', platforms: ['macOS'] }],
        ['macOS']
      );
      const originalDebug = process.env.DEBUG;
      process.env.DEBUG = '1';
      try {
        await expect(runStatusAndGetJson(env)).resolves.toMatchObject({
          dependencies: { total: 1, linked: 1 },
        });
        await expect(runStatusAndGetJson(env, undefined, true)).resolves.toMatchObject({
          projects: expect.any(Array),
          space: expect.any(Object),
        });
      } finally {
        if (originalDebug === undefined) delete process.env.DEBUG;
        else process.env.DEBUG = originalDebug;
      }
    });
  });

  describe('S-4.2.2: 多库状态统计', () => {
    it('should correctly count multiple libraries status', async () => {
      env = await createTestEnv();

      // 创建多个库的 Store 数据
      await createMockStoreDataV2(env, {
        libName: 'libA',
        commit: 'commitA123456789',
        platforms: ['macOS'],
        referencedBy: [],
      });

      await createMockStoreDataV2(env, {
        libName: 'libB',
        commit: 'commitB123456789',
        platforms: ['macOS'],
        referencedBy: [],
      });

      // 创建配置文件（3 个库，但只有 2 个在 Store 中）
      await createProjectConfig(env, [
        { libName: 'libA', commit: 'commitA123456789' },
        { libName: 'libB', commit: 'commitB123456789' },
        { libName: 'libC', commit: 'commitC123456789' }, // 不在 Store 中
      ]);

      // 执行 link 命令（libC 会被标记为 MISSING 但跳过下载）
      await runCommand('link', { platform: ['macOS'], yes: true, download: false }, env, env.projectDir);

      // 删除 libA 的 Store 目录（模拟链接失效）
      const storePathA = path.join(env.storeDir, 'libA', 'commitA123456789', 'macOS');
      await fs.rm(storePathA, { recursive: true, force: true });

      // 执行 status 命令
      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; linked: number; broken: number; unlinked: number };
      };

      expect(jsonOutput.dependencies.total).toBe(3);
      expect(jsonOutput.dependencies.linked).toBe(1); // libB
      expect(jsonOutput.dependencies.broken).toBe(1); // libA
      expect(jsonOutput.dependencies.unlinked).toBe(1); // libC
    });
  });

  describe('S-4.2.3: 扩展依赖统计', () => {
    it('should include action nested dependencies with targetdir in project status', async () => {
      env = await createTestEnv();

      await createMockStoreDataV2(env, {
        libName: 'libMainAction',
        commit: 'mainaction123456',
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        libName: 'libNestedAction',
        commit: 'nestedaction123',
        platforms: ['macOS'],
        referencedBy: [],
      });

      await writeConfig(
        path.join(env.projectDir, '3rdparty', 'codepac-dep.json'),
        [{ libName: 'libMainAction', commit: 'mainaction123456' }],
        [{ command: 'codepac install libNestedAction --configdir nestedCfg --targetdir .' }]
      );
      await writeConfig(
        path.join(env.projectDir, '3rdparty', 'nestedCfg', 'codepac-dep.json'),
        [{ libName: 'libNestedAction', commit: 'nestedaction123' }]
      );

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; linked: number; broken: number; unlinked: number };
      };

      expect(jsonOutput.dependencies.total).toBe(2);
      expect(jsonOutput.dependencies.linked).toBe(2);
      expect(await isSymlink(path.join(env.projectDir, '3rdparty', 'libNestedAction', 'macOS'))).toBe(true);
    });

    it('should resolve action targetdir from parent target directory in project status', async () => {
      env = await createTestEnv();

      await createMockStoreDataV2(env, {
        libName: 'libStatusTargetDir',
        commit: 'statustargetdir1',
        platforms: ['macOS'],
        referencedBy: [],
      });

      await writeConfig(
        path.join(env.projectDir, '3rdparty', 'codepac-dep.json'),
        [],
        [{ command: 'codepac install libStatusTargetDir --configdir statusNestedCfg --targetdir GeneratedStatus' }]
      );
      await writeConfig(
        path.join(env.projectDir, '3rdparty', 'statusNestedCfg', 'codepac-dep.json'),
        [{ libName: 'libStatusTargetDir', commit: 'statustargetdir1' }]
      );

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; linked: number };
      };

      expect(jsonOutput.dependencies.total).toBe(1);
      expect(jsonOutput.dependencies.linked).toBe(1);
      expect(await isSymlink(path.join(env.projectDir, '3rdparty', 'GeneratedStatus', 'libStatusTargetDir', 'macOS'))).toBe(true);
    });

    it('should report an explicitly empty targetdir dependency from the parent target directory', async () => {
      env = await createTestEnv();

      const libName = 'libStatusEmptyTargetDir';
      const commit = 'statusemptytarget1';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await writeConfig(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        [],
        [{ command: `codepac install ${libName} --configdir StatusEmptyTargetCfg --targetdir ` }]
      );
      await writeConfig(
        path.join(thirdPartyDir, 'StatusEmptyTargetCfg', 'codepac-dep.json'),
        [{ libName, commit }]
      );

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; linked: number; broken: number; unlinked: number };
      };

      expect(jsonOutput.dependencies).toMatchObject({ total: 1, linked: 1, broken: 0, unlinked: 0 });
      expect(await isSymlink(path.join(thirdPartyDir, libName, 'macOS'))).toBe(true);
      await expect(fs.lstat(path.join(thirdPartyDir, 'StatusEmptyTargetCfg', libName))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('should resolve second-level action configdir from previous targetdir in project status', async () => {
      env = await createTestEnv();

      await createMockStoreDataV2(env, {
        libName: 'libStatusLevelOne',
        commit: 'statuslevelone1',
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        libName: 'libStatusLevelTwo',
        commit: 'statusleveltwo2',
        platforms: ['macOS'],
        referencedBy: [],
      });

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await writeConfig(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        [],
        [{ command: 'codepac install libStatusLevelOne --configdir StatusLevelOneCfg --targetdir GeneratedStatusRoot' }]
      );
      await writeConfig(
        path.join(thirdPartyDir, 'StatusLevelOneCfg', 'codepac-dep.json'),
        [{ libName: 'libStatusLevelOne', commit: 'statuslevelone1' }],
        [{ command: 'codepac install libStatusLevelTwo --configdir StatusLevelTwoCfg --targetdir SecondStatusRoot' }]
      );
      await writeConfig(
        path.join(thirdPartyDir, 'GeneratedStatusRoot', 'StatusLevelTwoCfg', 'codepac-dep.json'),
        [{ libName: 'libStatusLevelTwo', commit: 'statusleveltwo2' }]
      );

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; linked: number };
      };

      // CodePac 将当前 action 的 install 库名传给子配置；子配置中的
      // libStatusLevelTwo action 不包含 libStatusLevelOne，因此不会执行。
      expect(jsonOutput.dependencies.total).toBe(1);
      expect(jsonOutput.dependencies.linked).toBe(1);
      expect(await isSymlink(path.join(thirdPartyDir, 'GeneratedStatusRoot', 'libStatusLevelOne', 'macOS'))).toBe(true);
      expect(await isSymlink(path.join(thirdPartyDir, 'GeneratedStatusRoot', 'SecondStatusRoot', 'libStatusLevelTwo', 'macOS'))).toBe(false);
    });

    it('should include actions from remembered optional configs', async () => {
      env = await createTestEnv();

      await createMockStoreDataV2(env, {
        libName: 'libMainOptionalAction',
        commit: 'mainoptaction12',
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        libName: 'libOptionalNested',
        commit: 'optnested123456',
        platforms: ['macOS'],
        referencedBy: [],
      });

      await writeConfig(
        path.join(env.projectDir, '3rdparty', 'codepac-dep.json'),
        [{ libName: 'libMainOptionalAction', commit: 'mainoptaction12' }]
      );
      await writeConfig(
        path.join(env.projectDir, '3rdparty', 'codepac-dep-inner.json'),
        [],
        [{ command: 'codepac install libOptionalNested --configdir optionalNested --targetdir .' }]
      );
      await writeConfig(
        path.join(env.projectDir, '3rdparty', 'optionalNested', 'codepac-dep.json'),
        [{ libName: 'libOptionalNested', commit: 'optnested123456' }]
      );

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, config: ['inner'] },
        env,
        env.projectDir
      );

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; linked: number };
      };

      expect(jsonOutput.dependencies.total).toBe(2);
      expect(jsonOutput.dependencies.linked).toBe(2);
    });

    it('should include remembered submodule optional configs in submodule status', async () => {
      env = await createTestEnv();

      await createMockStoreDataV2(env, {
        libName: 'libSubMainStatus',
        commit: 'submainstatus12',
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        libName: 'libSubInnerStatus',
        commit: 'subinnerstatus',
        platforms: ['macOS'],
        referencedBy: [],
      });

      await writeConfig(path.join(env.projectDir, '3rdparty', 'codepac-dep.json'), []);
      await fs.writeFile(
        path.join(env.projectDir, '.gitmodules'),
        [
          '[submodule "SubStatus"]',
          '  path = modules/SubStatus',
          '  url = https://github.com/test/SubStatus.git',
        ].join('\n'),
        'utf-8'
      );
      await writeConfig(
        path.join(env.projectDir, 'modules', 'SubStatus', '3rdparty', 'codepac-dep.json'),
        [{ libName: 'libSubMainStatus', commit: 'submainstatus12' }]
      );
      await writeConfig(
        path.join(env.projectDir, 'modules', 'SubStatus', '3rdparty', 'codepac-dep-inner.json'),
        [{ libName: 'libSubInnerStatus', commit: 'subinnerstatus' }]
      );

      const registry = await loadRegistry(env);
      registry.projects[hashPath(env.projectDir)] = {
        path: env.projectDir,
        configPath: '3rdparty/codepac-dep.json',
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [],
        submodules: ['modules/SubStatus'],
        submoduleOptionalConfigs: {
          'modules/SubStatus': ['inner'],
        },
      };
      await saveRegistry(env, registry);

      await runCommand('link', { platform: ['macOS'], yes: true, config: [] }, env, env.projectDir);

      const jsonOutput = (await runStatusAndGetJson(
        env,
        path.join(env.projectDir, '3rdparty')
      )) as {
        submodules: Array<{ dependencies: { total: number; linked: number } }>;
      };

      expect(jsonOutput.submodules[0].dependencies.total).toBe(2);
      expect(jsonOutput.submodules[0].dependencies.linked).toBe(2);
    });

    it('should apply remembered optional config overrides to current declarations', async () => {
      env = await createTestEnv();

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await writeConfig(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        [{ libName: 'libStatusOverride', commit: 'oldstatuscommit' }]
      );
      await writeConfig(
        path.join(thirdPartyDir, 'codepac-dep-inner.json'),
        [{ libName: 'libStatusOverride', commit: 'newstatuscommit' }]
      );

      const registry = await loadRegistry(env);
      registry.projects[hashPath(env.projectDir)] = {
        path: env.projectDir,
        configPath: '3rdparty/codepac-dep.json',
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libHistoricalStatusOnly',
            commit: 'historicalcommit',
            platform: 'macOS',
            linkedPath: '3rdparty/libHistoricalStatusOnly',
          },
        ],
        optionalConfigs: ['inner'],
        submodules: [],
      };
      await saveRegistry(env, registry);

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; unlinked: number };
        unlinkedList: string[];
        diagnostics: unknown[];
      };

      expect(jsonOutput.dependencies).toMatchObject({ total: 1, unlinked: 1 });
      expect(jsonOutput.unlinkedList[0]).toContain('newstat');
      expect(jsonOutput.unlinkedList[0]).not.toContain('oldstat');
      expect(jsonOutput.unlinkedList[0]).not.toContain('HistoricalStatusOnly');
      expect(jsonOutput.diagnostics).toEqual([]);
    });
  });

  describe('S-4.3: 边界情况', () => {
    it('正式单项目入口读取旧版手动规则时保持 Registry 文件不变', async () => {
      env = await createTestEnv();
      const libName = 'libStatusLegacyManualRule';
      await createProjectConfig(env, [{ libName, commit: 'statuslegacymanual' }]);
      const registry = await loadRegistry(env);
      registry.manualUnavailablePlatforms = { [libName]: ['wasm'] };
      await saveRegistry(env, registry);
      const registryPath = path.join(env.homeDir, 'registry.json');
      const fixedTime = new Date('2002-03-04T05:06:07.000Z');
      await fs.utimes(registryPath, fixedTime, fixedTime);
      const beforeContent = await fs.readFile(registryPath, 'utf-8');
      const beforeMtime = (await fs.stat(registryPath)).mtimeMs;

      const result = await runStatusCommandEntry(env, [env.projectDir, '--json']);

      expect(result.exitCode).toBeUndefined();
      expect(result.stderr).toEqual([]);
      expect(JSON.parse(result.stdout[0])).toMatchObject({
        manualUnavailableRules: [
          {
            key: JSON.stringify([libName, null]),
            libName,
            platforms: ['wasm'],
          },
        ],
      });
      expect(await fs.readFile(registryPath, 'utf-8')).toBe(beforeContent);
      expect((await fs.stat(registryPath)).mtimeMs).toBe(beforeMtime);
    });

    it('正式单项目入口读取旧配置时保持配置文件不变', async () => {
      env = await createTestEnv();
      await createProjectConfig(env, [
        { libName: 'libStatusLegacyProject', commit: 'statuslegacyproject' },
      ]);
      const before = await replaceWithLegacyConfig(env);

      const result = await runStatusCommandEntry(env, [env.projectDir, '--json']);

      expect(result.exitCode).toBeUndefined();
      expect(result.stderr).toEqual([]);
      expect(result.stdout).toHaveLength(1);
      expect(JSON.parse(result.stdout[0])).toMatchObject({
        project: env.projectDir,
        dependencies: { total: 1 },
      });
      expect(await fs.readFile(before.configPath, 'utf-8')).toBe(before.content);
      expect((await fs.stat(before.configPath)).mtimeMs).toBe(before.mtimeMs);
    });

    it('正式全项目入口读取旧配置时保持配置文件不变', async () => {
      env = await createTestEnv();
      const before = await replaceWithLegacyConfig(env);

      const result = await runStatusCommandEntry(env, ['--all', '--json']);

      expect(result.exitCode).toBeUndefined();
      expect(result.stderr).toEqual([]);
      expect(result.stdout).toHaveLength(1);
      expect(JSON.parse(result.stdout[0])).toMatchObject({
        projects: [],
        libraries: [],
        space: expect.any(Object),
      });
      expect(await fs.readFile(before.configPath, 'utf-8')).toBe(before.content);
      expect((await fs.stat(before.configPath)).mtimeMs).toBe(before.mtimeMs);
    });

    it('正式 JSON 入口在调试日志开启时仍只输出一个 JSON 文档', async () => {
      env = await createTestEnv();
      await createProjectConfig(env, [
        { libName: 'libStatusEntryDebug', commit: 'statusentrydebug' },
      ]);
      const previousDebug = process.env.DEBUG;
      process.env.DEBUG = '1';
      try {
        const projectResult = await runStatusCommandEntry(env, [env.projectDir, '--json']);
        const allResult = await runStatusCommandEntry(env, ['--all', '--json']);

        expect(projectResult.stdout).toHaveLength(1);
        expect(() => JSON.parse(projectResult.stdout[0])).not.toThrow();
        expect(allResult.stdout).toHaveLength(1);
        expect(() => JSON.parse(allResult.stdout[0])).not.toThrow();
      } finally {
        if (previousDebug === undefined) delete process.env.DEBUG;
        else process.env.DEBUG = previousDebug;
      }
    });

    it('正式入口在项目路径无效时输出错误并设置输入退出码', async () => {
      env = await createTestEnv();
      const missingPath = path.join(env.tempDir, 'missing-project');

      const result = await runStatusCommandEntry(env, [missingPath, '--json']);

      expect(result.stdout).toEqual([]);
      expect(result.stderr).toEqual([expect.stringContaining(`路径不存在: ${missingPath}`)]);
      expect(result.exitCode).toBe(EXIT_CODES.NOINPUT);
    });

    it('正式入口在 Store 配置缺失时输出错误并设置配置退出码', async () => {
      env = await createTestEnv();
      await fs.writeFile(
        path.join(env.homeDir, 'config.json'),
        JSON.stringify({ version: '1.2.0', initialized: true }, null, 2),
        'utf-8'
      );

      const result = await runStatusCommandEntry(env, ['--all', '--json']);

      expect(result.stdout).toEqual([]);
      expect(result.stderr).toEqual([
        expect.stringContaining('Store 路径未配置，请先运行 tanmi-dock init'),
      ]);
      expect(result.exitCode).toBe(EXIT_CODES.CONFIG);
    });

    it('should handle project with no dependencies', async () => {
      env = await createTestEnv();

      // 创建空的配置文件
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      const codepacDep = {
        version: '1.0.0',
        vars: {},
        repos: { common: [] },
      };
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(codepacDep, null, 2),
        'utf-8'
      );

      // 执行 status 命令
      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number };
      };

      expect(jsonOutput.dependencies.total).toBe(0);
    });

    it('should handle multi-platform links correctly', async () => {
      env = await createTestEnv();

      const libName = 'libStatusMulti';
      const commit = 'statusmulti123456';

      // 创建并链接多平台
      await createLinkedProject(
        env,
        [{ libName, commit, platforms: ['macOS', 'iOS', 'android'] }],
        ['macOS', 'iOS']
      );

      // 执行 status 命令
      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { linked: number; broken: number };
      };

      expect(jsonOutput.dependencies.linked).toBe(1);
      expect(jsonOutput.dependencies.broken).toBe(0);
    });

    it('should expose dependency graph diagnostics while preserving readable nodes', async () => {
      env = await createTestEnv();

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await writeConfig(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        [{ libName: 'libStatusReadable', commit: 'readablecommit1' }],
        [{ command: 'codepac install libMissing --configdir missingConfig --targetdir .' }]
      );

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; unlinked: number };
        diagnostics: Array<{ code: string; severity: string; configPath?: string }>;
      };

      expect(jsonOutput.dependencies).toMatchObject({ total: 1, unlinked: 1 });
      expect(jsonOutput.diagnostics).toEqual([
        expect.objectContaining({
          code: 'action-config-missing',
          severity: 'error',
          configPath: path.join(thirdPartyDir, 'missingConfig', 'codepac-dep.json'),
        }),
      ]);
    });

    it('should not show descendants of an action that selects no parent dependency', async () => {
      env = await createTestEnv();

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await writeConfig(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        [],
        [{
          command: 'codepac install missing-parent --configdir parent --targetdir generated',
        }]
      );
      await writeConfig(
        path.join(thirdPartyDir, 'parent', 'codepac-dep.json'),
        [{ libName: 'available-parent', commit: 'available-parent-commit' }],
        [{
          command: 'codepac install child-lib --configdir child --targetdir child-output',
        }]
      );
      await writeConfig(
        path.join(thirdPartyDir, 'generated', 'child', 'codepac-dep.json'),
        [{ libName: 'child-lib', commit: 'child-lib-commit' }]
      );

      const jsonOutput = (await runStatusAndGetJson(env)) as {
        dependencies: { total: number; unlinked: number };
        diagnostics: unknown[];
      };

      expect(jsonOutput.dependencies).toEqual({
        total: 0,
        linked: 0,
        broken: 0,
        unlinked: 0,
      });
      expect(jsonOutput.diagnostics).toEqual([]);
    });
  });
});
