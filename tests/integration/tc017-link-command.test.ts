/**
 * TC-017: link 命令测试
 *
 * 测试场景:
 * - S-2.1.1: ABSORB - 本地目录吸收到 Store
 * - S-2.1.2: REPLACE - Store 已有时替换本地目录
 * - S-2.1.3: LINK_NEW - Store 有本地无，创建链接
 * - S-2.1.4: LINKED - 已正确链接，跳过
 * - S-2.2.1: 多平台链接结构验证
 * - S-2.2.2: General 类型库的整目录链接
 * - S-2.2.3: Registry 记录正确更新
 * - S-2.2.4: _shared 文件正确复制
 * - S-2.3.1: --dry-run 模式
 *
 * v2.0: 调用 linkProject() 入口函数，不手动模拟
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as codepac from '../../src/core/codepac.js';
import * as logger from '../../src/utils/logger.js';
import { getDirectoryIntegrity } from '../../src/utils/fs-utils.js';
import { Transaction } from '../../src/core/transaction.js';
import RegistryManager, { getRegistry, resetRegistry } from '../../src/core/registry.js';
import { SpaceService } from '../../src/core/space/service.js';
import { CleanupExecutor } from '../../src/core/space/cleanup-executor.js';
import { createSpaceAmount } from '../../src/core/space/types.js';
import { StoreImportService } from '../../src/core/store-import.js';
import { ProgressTracker } from '../../src/utils/progress.js';
import {
  createTestEnv,
  createMockStoreDataV2,
  createMockGeneralStoreData,
  loadRegistry,
  saveRegistry,
  runCommand,
  verifySymlink,
  verifyDirectoryExists,
  verifyFileExists,
  hashPath,
  type TestEnv,
} from './setup.js';
import { isSymlink, readLink } from '../../src/core/linker.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';
import { createLinkCommand } from '../../src/commands/link.js';
import { LinkPostCommitCommandPresentation } from '../../src/commands/link-post-commit-presentation.js';
import * as prompt from '../../src/utils/prompt.js';
import type { LinkPostCommitPresentationEvent } from '../../src/core/link/post-commit-coordinator.js';
import {
  acquireGlobalLock,
  isGlobalLocked,
  releaseGlobalLock,
} from '../../src/utils/global-lock.js';

const execFileAsync = promisify(execFile);

/**
 * 创建测试项目结构
 * - 创建 3rdparty/codepac-dep.json
 * - 可选创建本地库目录
 */
async function createTestProject(
  env: TestEnv,
  deps: Array<{
    libName: string;
    commit: string;
    branch?: string;
    url?: string;
    sparse?: string[];
    /** 是否创建本地目录 */
    createLocal?: boolean;
    /** 本地目录的平台列表 */
    localPlatforms?: string[];
  }>
): Promise<string> {
  const thirdPartyDir = path.join(env.projectDir, '3rdparty');
  await fs.mkdir(thirdPartyDir, { recursive: true });

  // 创建 codepac-dep.json
  const codepacDep = {
    version: '1.0.0',
    vars: {},
    repos: {
      common: deps.map(d => ({
        url: d.url ?? `https://github.com/test/${d.libName}.git`,
        commit: d.commit,
        branch: d.branch ?? 'main',
        dir: d.libName,
        sparse: d.sparse,
      })),
    },
  };
  const configPath = path.join(thirdPartyDir, 'codepac-dep.json');
  await fs.writeFile(configPath, JSON.stringify(codepacDep, null, 2), 'utf-8');

  // 创建本地库目录
  for (const dep of deps) {
    if (dep.createLocal && dep.localPlatforms) {
      const libDir = path.join(thirdPartyDir, dep.libName);
      for (const platform of dep.localPlatforms) {
        const platformDir = path.join(libDir, platform);
        await fs.mkdir(platformDir, { recursive: true });
        await fs.writeFile(
          path.join(platformDir, 'lib.a'),
          `Local library for ${platform}`,
          'utf-8'
        );
        await fs.writeFile(
          path.join(platformDir, 'include.h'),
          `// Local header for ${platform}`,
          'utf-8'
        );
      }
    }
  }

  return configPath;
}

/**
 * 验证链接结果
 */
async function verifyLinkResult(
  env: TestEnv,
  libName: string,
  commit: string,
  platforms: string[]
): Promise<void> {
  const localPath = path.join(env.projectDir, '3rdparty', libName);
  const storeCommitPath = path.join(env.storeDir, libName, commit);

  // 本地应该是普通目录（多平台结构）
  const stat = await fs.lstat(localPath);
  expect(stat.isDirectory()).toBe(true);
  expect(stat.isSymbolicLink()).toBe(false);

  // 各平台子目录应该是符号链接
  for (const platform of platforms) {
    const platformPath = path.join(localPath, platform);
    await verifySymlink(platformPath, path.join(storeCommitPath, platform));
  }
}

/**
 * 验证 Registry 项目记录
 */
async function verifyProjectRegistry(
  env: TestEnv,
  libName: string,
  commit: string,
  platforms: string[]
): Promise<void> {
  const registry = await loadRegistry(env);
  const projectHash = hashPath(env.projectDir);

  // 检查项目记录
  expect(registry.projects[projectHash]).toBeDefined();
  const project = registry.projects[projectHash];
  expect(project.path).toBe(env.projectDir);

  // 检查依赖记录
  const dep = project.dependencies?.find((d: { libName: string }) => d.libName === libName);
  expect(dep).toBeDefined();
  expect(dep.commit).toBe(commit);

  // 检查 libraries 记录
  const libKey = `${libName}:${commit}`;
  expect(registry.libraries[libKey]).toBeDefined();

  // 检查 stores 记录（引用通过 usedBy 追踪）
  for (const platform of platforms) {
    const storeKey = `${libName}:${commit}:${platform}`;
    expect(registry.stores[storeKey]).toBeDefined();
    expect(registry.stores[storeKey].usedBy).toContain(projectHash);
  }
}

async function createLocalCodepacLibrary(
  libDir: string,
  commit: string,
  platforms: string[]
): Promise<void> {
  await fs.mkdir(path.join(libDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(libDir, '.git', 'commit_hash'), commit, 'utf-8');

  for (const platform of platforms) {
    const platformDir = path.join(libDir, platform);
    await fs.mkdir(path.join(platformDir, 'lib'), { recursive: true });
    await fs.writeFile(
      path.join(platformDir, 'lib', `lib${path.basename(libDir)}.a`),
      `Local nested library for ${platform}`,
      'utf-8'
    );
  }
}

async function prepareCapacityCleanupScenario(env: TestEnv): Promise<void> {
  await createTestProject(env, []);
  await createMockStoreDataV2(env, {
    libName: 'libCapacityCleanup',
    commit: 'capacitycleanup123456789012345678901',
    platforms: ['macOS'],
  });
  const configPath = path.join(env.homeDir, 'config.json');
  const runtimeConfig = JSON.parse(
    await fs.readFile(configPath, 'utf-8')
  ) as Record<string, unknown>;
  runtimeConfig.cleanStrategy = 'capacity';
  runtimeConfig.unreferencedThreshold = 1;
  await fs.writeFile(configPath, JSON.stringify(runtimeConfig, null, 2), 'utf-8');
}

function forceInteractiveStdout(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  return () => {
    if (descriptor) {
      Object.defineProperty(process.stdout, 'isTTY', descriptor);
    } else {
      delete (process.stdout as NodeJS.WriteStream & { isTTY?: boolean }).isTTY;
    }
  };
}

describe('TC-017: link 命令测试', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('命令入口在锁内失败时只输出一次最终错误并释放全局锁', async () => {
    env = await createTestEnv();
    process.env.TANMI_DOCK_HOME = env.homeDir;
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await createLinkCommand().parseAsync([env.projectDir], { from: 'user' });

      expect(errorSpy).toHaveBeenCalledOnce();
      expect(errorSpy).toHaveBeenCalledWith('非交互模式下必须使用 -p 指定平台');
      expect(process.exitCode).toBe(EXIT_CODES.MISUSE);
      await expect(isGlobalLocked()).resolves.toBe(false);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('命令入口在未初始化时设置 NOT_INITIALIZED 且不终止进程', async () => {
    env = await createTestEnv();
    await fs.rm(path.join(env.homeDir, 'config.json'));
    const exitSpy = vi.spyOn(process, 'exit');
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await createLinkCommand().parseAsync([env.projectDir, '-p', 'mac'], { from: 'user' });

      expect(exitSpy).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(EXIT_CODES.NOT_INITIALIZED);
      await expect(isGlobalLocked()).resolves.toBe(false);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('命令入口将锁竞争映射为 LOCK_HELD 且不释放其他进程持有的锁', async () => {
    env = await createTestEnv();
    expect(await acquireGlobalLock()).toBe(true);
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await createLinkCommand().parseAsync([env.projectDir, '-p', 'mac'], { from: 'user' });

      expect(errorSpy).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(EXIT_CODES.LOCK_HELD);
      await expect(isGlobalLocked()).resolves.toBe(true);
    } finally {
      await releaseGlobalLock();
      process.exitCode = previousExitCode;
    }
    await expect(isGlobalLocked()).resolves.toBe(false);
  });

  describe('命令错误传播', () => {
    it('should return MISUSE without terminating the process when platform is missing', async () => {
      env = await createTestEnv();
      const exitSpy = vi.spyOn(process, 'exit');
      const debugSpy = vi.spyOn(logger, 'debug');

      const failure = await runCommand(
        'link',
        { yes: true, download: false },
        env,
        env.projectDir
      ).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(CommandFailure);
      expect(failure).toMatchObject({ exitCode: EXIT_CODES.MISUSE });
      expect(exitSpy).not.toHaveBeenCalled();
      expect(
        debugSpy.mock.calls.some(
          ([message]) =>
            String(message).includes('命令执行开始') &&
            String(message).includes(`inputProject=${env?.projectDir}`) &&
            String(message).includes('platforms=interactive')
        )
      ).toBe(true);
      expect(
        debugSpy.mock.calls.some(
          ([message]) =>
            String(message).includes('命令执行失败') &&
            String(message).includes('stage=select-platforms') &&
            String(message).includes('failedOperation=resolve-requested-platforms') &&
            String(message).includes(`finalExitCode=${EXIT_CODES.MISUSE}`)
        )
      ).toBe(true);
    });

    it('should roll back when deep configuration parsing fails after transaction start', async () => {
      env = await createTestEnv();
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(path.join(thirdPartyDir, 'codepac-dep.json'), '{ invalid json', 'utf-8');
      const rollbackSpy = vi.spyOn(Transaction.prototype, 'rollback');
      const storeRecoverySpy = vi.spyOn(StoreImportService, 'recoverPending');
      const debugSpy = vi.spyOn(logger, 'debug');

      const failure = await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      ).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(CommandFailure);
      expect(failure).toMatchObject({ exitCode: EXIT_CODES.DATAERR });
      expect(rollbackSpy).toHaveBeenCalledTimes(1);
      expect(storeRecoverySpy).toHaveBeenCalled();
      expect(
        debugSpy.mock.calls.some(
          ([message]) =>
            String(message).includes('stage=parsing-scope') &&
            String(message).includes('failedOperation=parse-dependencies:主项目') &&
            String(message).includes('transactionStatus=rolledback') &&
            String(message).includes('projectRegistration=not-started') &&
            String(message).includes('storeRecovery=completed-no-pending') &&
            String(message).includes('rollback=completed')
        )
      ).toBe(true);
      const registry = await loadRegistry(env);
      expect(registry.projects).toEqual({});
      const remainingTransactions = await fs
        .readdir(path.join(env.homeDir, 'transactions'))
        .catch(() => []);
      expect(remainingTransactions).toEqual([]);
    });

    it('should report an incomplete rollback summary once', async () => {
      env = await createTestEnv();
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(path.join(thirdPartyDir, 'codepac-dep.json'), '{ invalid json', 'utf-8');
      vi.spyOn(Transaction.prototype, 'rollback').mockResolvedValue([
        'simulated rollback failure',
      ]);
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

      const failure = await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      ).catch((err: unknown) => err);

      expect(failure).toMatchObject({ exitCode: EXIT_CODES.DATAERR });
      expect(
        errorSpy.mock.calls.filter(([message]) =>
          String(message).startsWith('事务回滚未完成:')
        )
      ).toHaveLength(1);
    });

    it('should preserve old and duplicate project registrations when failure occurs after Store import', async () => {
      env = await createTestEnv();
      const libName = 'libImportedBeforeProjectFailure';
      const commit = 'importedbeforeprojectfailure12345678901234';
      const configPath = await createTestProject(env, [
        { libName, commit, createLocal: true, localPlatforms: ['macOS'] },
      ]);
      const thirdPartyPath = path.dirname(configPath);
      const duplicateProjectPath = path.join(env.tempDir, 'duplicate-project-record');
      await fs.mkdir(duplicateProjectPath, { recursive: true });
      const oldProjectHash = hashPath(thirdPartyPath);
      const duplicateProjectHash = hashPath(duplicateProjectPath);
      const registry = await loadRegistry(env);
      registry.projects[oldProjectHash] = {
        path: thirdPartyPath,
        configPath: 'codepac-dep.json',
        lastLinked: '2026-08-01T00:00:00.000Z',
        platforms: ['macOS'],
        dependencies: [],
      };
      registry.projects[duplicateProjectHash] = {
        path: duplicateProjectPath,
        configPath: path.relative(duplicateProjectPath, configPath),
        lastLinked: '2026-08-02T00:00:00.000Z',
        platforms: ['macOS'],
        dependencies: [],
      };
      await saveRegistry(env, registry);
      const projectsBefore = (await loadRegistry(env)).projects;
      const prepareFileSnapshot = Transaction.prototype.prepareFileSnapshot;
      vi.spyOn(Transaction.prototype, 'prepareFileSnapshot').mockImplementation(
        async function (target, source) {
          if (target === path.join(env!.homeDir, 'registry.json')) {
            throw new Error('simulated project Registry transaction preparation failure');
          }
          return prepareFileSnapshot.call(this, target, source);
        }
      );

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          thirdPartyPath
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      const registryAfter = await loadRegistry(env);
      expect(registryAfter.projects).toEqual(projectsBefore);
      expect(getRegistry().getRaw().projects).toEqual(projectsBefore);
      expect(registryAfter.stores[`${libName}:${commit}:macOS`]).toMatchObject({
        libName,
        commit,
        usedBy: [],
      });
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'macOS', 'lib.a'), 'utf-8')
      ).resolves.toBe('Local library for macOS');
    });

    it('容量清理计划持久化失败时保留已提交的项目登记', async () => {
      env = await createTestEnv();
      await prepareCapacityCleanupScenario(env);
      const restoreTTY = forceInteractiveStdout();
      vi.spyOn(prompt, 'selectOption').mockResolvedValue('all');
      vi.spyOn(CleanupExecutor.prototype, 'prepare').mockRejectedValueOnce(
        new Error('simulated capacity cleanup journal failure')
      );
      const rollbackSpy = vi.spyOn(Transaction.prototype, 'rollback');
      const debugSpy = vi.spyOn(logger, 'debug');

      try {
        const failure = await runCommand(
          'link',
          { platform: ['macOS'], yes: false, download: false },
          env,
          env.projectDir
        ).catch((err: unknown) => err);

        expect(failure).toMatchObject({ exitCode: EXIT_CODES.GENERAL_ERROR });
        expect(rollbackSpy).not.toHaveBeenCalled();
        expect((await loadRegistry(env)).projects[hashPath(env.projectDir)]).toBeDefined();
        expect(
          debugSpy.mock.calls.some(
            ([message]) =>
              String(message).includes('failedOperation=persist-capacity-cleanup-plan') &&
              String(message).includes('projectTransaction=committed') &&
              String(message).includes('storeState=layout:completed,capacity:plan-persisting')
          )
        ).toBe(true);
      } finally {
        restoreTTY();
      }
    });

    it('容量清理执行中断时保留日志和已提交的项目登记', async () => {
      env = await createTestEnv();
      await prepareCapacityCleanupScenario(env);
      const restoreTTY = forceInteractiveStdout();
      vi.spyOn(prompt, 'selectOption').mockResolvedValue('all');
      vi.spyOn(CleanupExecutor.prototype, 'executePrepared').mockRejectedValueOnce(
        new Error('simulated capacity cleanup interruption')
      );
      const rollbackSpy = vi.spyOn(Transaction.prototype, 'rollback');
      const debugSpy = vi.spyOn(logger, 'debug');

      try {
        await expect(
          runCommand(
            'link',
            { platform: ['macOS'], yes: false, download: false },
            env,
            env.projectDir
          )
        ).rejects.toBeInstanceOf(CommandFailure);

        expect(rollbackSpy).not.toHaveBeenCalled();
        expect((await loadRegistry(env)).projects[hashPath(env.projectDir)]).toBeDefined();
        expect(
          await fs.readdir(path.join(env.homeDir, 'space-cleanups'))
        ).toHaveLength(1);
        expect(
          debugSpy.mock.calls.some(
            ([message]) =>
              String(message).includes('stage=execute-capacity-cleanup') &&
              String(message).includes('projectTransaction=committed') &&
              String(message).includes('capacityState=recovery-required')
          )
        ).toBe(true);
      } finally {
        restoreTTY();
      }
    });

    it('容量清理返回部分完成时报告 IOERR 并保留已提交的项目登记', async () => {
      env = await createTestEnv();
      await prepareCapacityCleanupScenario(env);
      const restoreTTY = forceInteractiveStdout();
      vi.spyOn(prompt, 'selectOption').mockResolvedValue('all');
      vi.spyOn(CleanupExecutor.prototype, 'executePrepared').mockImplementationOnce(
        async ({ plan }) => ({
          planId: plan.id,
          status: 'partial',
          released: createSpaceAmount(0, 'allocated', 'exact'),
          succeeded: [],
          failed: [
            {
              id: plan.groups[0].id,
              platform: plan.groups[0].platform,
              state: 'prepared',
              message: 'simulated capacity cleanup partial result',
            },
          ],
        })
      );
      const rollbackSpy = vi.spyOn(Transaction.prototype, 'rollback');
      const debugSpy = vi.spyOn(logger, 'debug');

      try {
        const failure = await runCommand(
          'link',
          { platform: ['macOS'], yes: false, download: false },
          env,
          env.projectDir
        ).catch((err: unknown) => err);

        expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
        expect(rollbackSpy).not.toHaveBeenCalled();
        expect((await loadRegistry(env)).projects[hashPath(env.projectDir)]).toBeDefined();
        expect(
          debugSpy.mock.calls.some(
            ([message]) =>
              String(message).includes('stage=execute-capacity-cleanup') &&
              String(message).includes('projectTransaction=committed') &&
              String(message).includes('capacityState=partial')
          )
        ).toBe(true);
      } finally {
        restoreTTY();
      }
    });

    it('容量清理完成后的展示失败不提示恢复清理日志', async () => {
      env = await createTestEnv();
      await prepareCapacityCleanupScenario(env);
      const restoreTTY = forceInteractiveStdout();
      vi.spyOn(prompt, 'selectOption').mockResolvedValue('all');
      const originalPresent = LinkPostCommitCommandPresentation.prototype.present;
      vi.spyOn(LinkPostCommitCommandPresentation.prototype, 'present').mockImplementation(
        async function (event: LinkPostCommitPresentationEvent) {
          if (event.type === 'cleanup-completed') {
            throw new Error('simulated cleanup completed presentation failure');
          }
          return originalPresent.call(this, event);
        }
      );
      const rollbackSpy = vi.spyOn(Transaction.prototype, 'rollback');
      const hintSpy = vi.spyOn(logger, 'hint');
      const debugSpy = vi.spyOn(logger, 'debug');

      try {
        await expect(
          runCommand(
            'link',
            { platform: ['macOS'], yes: false, download: false },
            env,
            env.projectDir
          )
        ).rejects.toBeInstanceOf(CommandFailure);

        expect(rollbackSpy).not.toHaveBeenCalled();
        expect((await loadRegistry(env)).projects[hashPath(env.projectDir)]).toBeDefined();
        expect(
          debugSpy.mock.calls.some(
            ([message]) =>
              String(message).includes('failedOperation=present-cleanup-completed') &&
              String(message).includes('storeState=layout:completed,capacity:completed')
          )
        ).toBe(true);
        expect(
          hintSpy.mock.calls.some(([message]) =>
            String(message).includes('容量清理日志已保留')
          )
        ).toBe(false);
      } finally {
        restoreTTY();
      }
    });
  });

  describe('S-2.1.1: ABSORB - 本地目录吸收到 Store', () => {
    it('should absorb local directory to Store', async () => {
      env = await createTestEnv();
      const debugSpy = vi.spyOn(logger, 'debug');

      const libName = 'libAbsorb';
      const commit = 'absorb123456789';

      // 创建测试项目，带有本地库目录
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: true,
          localPlatforms: ['macOS'],
        },
      ]);

      // 验证本地目录存在且不是链接
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      const localPlatformPath = path.join(localPath, 'macOS');
      await verifyDirectoryExists(localPlatformPath);
      expect(await isSymlink(localPlatformPath)).toBe(false);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 验证 Store 目录已创建
      const storeCommitPath = path.join(env.storeDir, libName, commit);
      await verifyDirectoryExists(path.join(storeCommitPath, 'macOS'));

      // 验证本地变为链接结构
      await verifyLinkResult(env, libName, commit, ['macOS']);

      // 验证 Registry 记录
      await verifyProjectRegistry(env, libName, commit, ['macOS']);
      expect(
        debugSpy.mock.calls.some(
          ([message]) =>
            String(message).includes('命令执行完成') &&
            String(message).includes('stage=completed') &&
            String(message).includes('operation=link-project-completed') &&
            String(message).includes('finalExitCode=0')
        )
      ).toBe(true);
    });

    it('should absorb multiple platforms from local directory', async () => {
      env = await createTestEnv();

      const libName = 'libMultiAbsorb';
      const commit = 'multiabsorb123456';

      // 创建包含多平台的本地目录
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: true,
          localPlatforms: ['macOS', 'iOS'],
        },
      ]);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS', 'iOS'], yes: true }, env, env.projectDir);

      // 验证两个平台都被吸收并链接
      await verifyLinkResult(env, libName, commit, ['macOS', 'iOS']);
      await verifyProjectRegistry(env, libName, commit, ['macOS', 'iOS']);
    });
  });

  describe('S-2.1.2: REPLACE - Store 已有时替换本地目录', () => {
    it('should replace local directory with Store link', async () => {
      env = await createTestEnv();

      const libName = 'libReplace';
      const commit = 'replace123456789';

      // 先在 Store 创建库（无 registry 引用）
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      // 创建测试项目，本地有普通目录
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: true,
          localPlatforms: ['macOS'],
        },
      ]);

      // 验证本地是普通目录
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      expect(await isSymlink(path.join(localPath, 'macOS'))).toBe(false);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 验证本地变为链接
      await verifyLinkResult(env, libName, commit, ['macOS']);
      await verifyProjectRegistry(env, libName, commit, ['macOS']);
    });

    it('should backfill library metadata when replace links to existing Store', async () => {
      env = await createTestEnv();

      const libName = 'libReplaceBackfill';
      const commit = 'replacebackfill123';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const registryBefore = await loadRegistry(env);
      delete registryBefore.libraries[`${libName}:${commit}`];
      await saveRegistry(env, registryBefore);

      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: true,
          localPlatforms: ['macOS'],
        },
      ]);

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const registryAfter = await loadRegistry(env);
      expect(registryAfter.libraries[`${libName}:${commit}`]).toBeDefined();
      expect(registryAfter.libraries[`${libName}:${commit}`].platforms).toContain('macOS');
    });
  });

  describe('S-2.1.3: LINK_NEW - Store 有本地无', () => {
    it('should create link when Store has library but local does not', async () => {
      env = await createTestEnv();

      const libName = 'libLinkNew';
      const commit = 'linknew123456789';

      // Store 已有库
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        referencedBy: [],
      });

      // 创建测试项目（不创建本地目录）
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS', 'iOS'], yes: true }, env, env.projectDir);

      // 验证链接创建
      await verifyLinkResult(env, libName, commit, ['macOS', 'iOS']);
      await verifyProjectRegistry(env, libName, commit, ['macOS', 'iOS']);
    });

    it('should backfill library metadata when store exists but library record is missing', async () => {
      env = await createTestEnv();

      const libName = 'libLinkNewBackfill';
      const commit = 'linknewbackfill123';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const registryBefore = await loadRegistry(env);
      delete registryBefore.libraries[`${libName}:${commit}`];
      await saveRegistry(env, registryBefore);

      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const registryAfter = await loadRegistry(env);
      expect(registryAfter.libraries[`${libName}:${commit}`]).toBeDefined();
      expect(registryAfter.libraries[`${libName}:${commit}`].platforms).toContain('macOS');
    });

    it('should register project under root when invoked from 3rdparty path', async () => {
      env = await createTestEnv();

      const libName = 'libLinkFromThirdparty';
      const commit = 'linkfromthirdparty123';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true },
        env,
        path.join(env.projectDir, '3rdparty')
      );

      const registry = await loadRegistry(env);
      const rootHash = hashPath(env.projectDir);
      const thirdpartyHash = hashPath(path.join(env.projectDir, '3rdparty'));

      expect(registry.projects[rootHash]).toBeDefined();
      expect(registry.projects[rootHash].path).toBe(env.projectDir);
      expect(registry.projects[thirdpartyHash]).toBeUndefined();
    });
  });

  describe('S-2.1.4: LINKED - 已正确链接', () => {
    it('should skip when already correctly linked', async () => {
      env = await createTestEnv();

      const libName = 'libLinked';
      const commit = 'linked123456789';

      // Store 已有库
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      // 创建测试项目
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      // 第一次 link
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 记录链接信息
      const localPath = path.join(env.projectDir, '3rdparty', libName, 'macOS');
      const targetBefore = await readLink(localPath);

      // 第二次 link（应该跳过）
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 验证链接未改变
      const targetAfter = await readLink(localPath);
      expect(targetAfter).toBe(targetBefore);
    });

    it('should preserve full store platform metadata when backfilling linked library record', async () => {
      env = await createTestEnv();

      const libName = 'libLinkedBackfill';
      const commit = 'linkedbackfill123';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        referencedBy: [],
      });

      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const registryBefore = await loadRegistry(env);
      delete registryBefore.libraries[`${libName}:${commit}`];
      await saveRegistry(env, registryBefore);

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const registryAfter = await loadRegistry(env);
      expect(registryAfter.libraries[`${libName}:${commit}`].platforms.sort()).toEqual(['iOS', 'macOS']);
      expect(registryAfter.stores[`${libName}:${commit}:macOS`].usedBy).toContain(hashPath(env.projectDir));
    });
  });

  describe('S-2.2.1: 多平台链接结构验证', () => {
    it('should create correct multi-platform link structure', async () => {
      env = await createTestEnv();

      const libName = 'libMultiPlatform';
      const commit = 'multiplatform123456';

      // Store 已有多平台库
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS', 'android'],
        referencedBy: [],
        sharedFiles: {
          'common.cmake': '# CMake config',
          'version.h': '#define VERSION "1.0.0"',
        },
      });

      // 创建测试项目
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      // 执行 link 命令
      await runCommand(
        'link',
        { platform: ['macOS', 'iOS', 'android'], yes: true },
        env,
        env.projectDir
      );

      const localPath = path.join(env.projectDir, '3rdparty', libName);

      // 验证顶层是普通目录
      const stat = await fs.lstat(localPath);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isDirectory()).toBe(true);

      // 验证各平台子目录是符号链接
      for (const platform of ['macOS', 'iOS', 'android']) {
        const platformPath = path.join(localPath, platform);
        expect(await isSymlink(platformPath)).toBe(true);
      }

      // 验证 _shared 文件被复制（不是链接）
      const commonCmakePath = path.join(localPath, 'common.cmake');
      await verifyFileExists(commonCmakePath);
      expect(await isSymlink(commonCmakePath)).toBe(false);

      const versionHPath = path.join(localPath, 'version.h');
      await verifyFileExists(versionHPath);
    });
  });

  describe('S-2.2.2: General 类型库', () => {
    it('should absorb and link General library with only _shared directory', async () => {
      env = await createTestEnv();

      const libName = 'libGeneral';
      const commit = 'general123456789';

      // 创建测试项目（不创建 Store 数据）
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      // 手动创建本地 General 库目录（只有 _shared 内容，无平台目录）
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      const localSharedPath = path.join(localPath, '_shared');
      await fs.mkdir(localSharedPath, { recursive: true });
      await fs.writeFile(path.join(localSharedPath, 'config.cmake'), '# CMake config', 'utf-8');
      await fs.writeFile(path.join(localSharedPath, 'codepac-dep.json'), '{}', 'utf-8');

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const storeSharedPath = path.join(env.storeDir, libName, commit, '_shared');

      // General 库使用项目受管副本，项目写入不会修改 Store。
      expect(await isSymlink(localPath)).toBe(false);
      await expect(
        fs.readFile(path.join(localPath, '.tanmi-dock-materialized.json'), 'utf-8')
      ).resolves.toContain(storeSharedPath);
      await expect(fs.readFile(path.join(localPath, 'config.cmake'), 'utf-8'))
        .resolves.toBe('# CMake config');

      // Store 中应该有 _shared 目录
      await verifyDirectoryExists(storeSharedPath);
    });

    it('should link existing General library from Store', async () => {
      env = await createTestEnv();

      const libName = 'libGeneralExist';
      const commit = 'generalexist123456';

      // 先在 Store 创建 General 库
      await createMockGeneralStoreData(env, libName, commit);

      // 创建测试项目，本地路径缺失时直接从 Store 创建项目受管副本。
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      const localPath = path.join(env.projectDir, '3rdparty', libName);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // General 库应该创建项目受管副本
      const storeSharedPath = path.join(env.storeDir, libName, commit, '_shared');
      expect(await isSymlink(localPath)).toBe(false);
      await expect(
        fs.readFile(path.join(localPath, '.tanmi-dock-materialized.json'), 'utf-8')
      ).resolves.toContain(storeSharedPath);
    });

    it('should keep General linking independent from an unavailable concrete platform record', async () => {
      env = await createTestEnv();

      const libName = 'libGeneralUnavailableWasm';
      const commit = 'generalunavailablewasm';
      await createMockGeneralStoreData(env, libName, commit, { registerInRegistry: true });
      const registryBefore = await loadRegistry(env);
      registryBefore.libraries[`${libName}:${commit}`].unavailablePlatforms = ['wasm'];
      await saveRegistry(env, registryBefore);
      await createTestProject(env, [{ libName, commit, createLocal: false }]);

      await runCommand('link', { platform: ['wasm'], yes: true }, env, env.projectDir);

      const localPath = path.join(env.projectDir, '3rdparty', libName);
      const storeSharedPath = path.join(env.storeDir, libName, commit, '_shared');
      expect(await isSymlink(localPath)).toBe(false);
      await expect(
        fs.readFile(path.join(localPath, '.tanmi-dock-materialized.json'), 'utf-8')
      ).resolves.toContain(storeSharedPath);
      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.projects[projectHash].dependencies).toContainEqual(
        expect.objectContaining({ libName, commit, platform: 'general' })
      );
    });

    it('should backfill general library metadata and references from Store link', async () => {
      env = await createTestEnv();

      const libName = 'libGeneralBackfill';
      const commit = 'generalbackfill123';

      await createMockGeneralStoreData(env, libName, commit);

      const registryBefore = await loadRegistry(env);
      delete registryBefore.libraries[`${libName}:${commit}`];
      await saveRegistry(env, registryBefore);

      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.libraries[`${libName}:${commit}`]).toBeDefined();
      expect(registryAfter.libraries[`${libName}:${commit}`].platforms).toEqual(['general']);
      expect(registryAfter.stores[`${libName}:${commit}:general`].usedBy).toContain(projectHash);
    });

    it('should prefer real requested platform over stale General metadata', async () => {
      env = await createTestEnv();

      const libName = 'libOpenCvWasm';
      const commit = '42fa7acff61d98db0271ac23a8bfd34a489870e9';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['wasm'],
        sharedFiles: {
          'codepac-dep.json': '{}',
        },
      });
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      const registryBefore = await loadRegistry(env);
      registryBefore.libraries[`${libName}:${commit}`].platforms = ['general'];
      registryBefore.libraries[`${libName}:${commit}`].isGeneral = true;
      registryBefore.stores[`${libName}:${commit}:general`] = {
        libName,
        commit,
        platform: 'general',
        branch: 'main',
        url: `https://github.com/test/${libName}.git`,
        size: 0,
        fileCount: 0,
        usedBy: [hashPath(env.projectDir)],
        createdAt: new Date().toISOString(),
        lastAccess: new Date().toISOString(),
      };
      await saveRegistry(env, registryBefore);

      await runCommand('link', { platform: ['wasm'], yes: true }, env, env.projectDir);

      const localWasmPath = path.join(env.projectDir, '3rdparty', libName, 'wasm');
      await verifySymlink(localWasmPath, path.join(env.storeDir, libName, commit, 'wasm'));

      const registryAfter = await loadRegistry(env);
      expect(registryAfter.libraries[`${libName}:${commit}`].isGeneral).toBe(false);
      expect(registryAfter.libraries[`${libName}:${commit}`].platforms).toEqual(['wasm']);
      expect(registryAfter.stores[`${libName}:${commit}:wasm`].usedBy).toContain(hashPath(env.projectDir));
      expect(registryAfter.stores[`${libName}:${commit}:general`].usedBy).not.toContain(
        hashPath(env.projectDir)
      );
    });
  });

  describe('S-2.2.3: Registry 记录正确更新', () => {
    it('should update Registry libraries and stores correctly', async () => {
      env = await createTestEnv();

      const libName = 'libRegistryUpdate';
      const commit = 'registryupdate123456';

      // Store 已有库
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS'],
        referencedBy: [],
      });

      // 创建测试项目
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS', 'iOS'], yes: true }, env, env.projectDir);

      // 验证 Registry
      const registry = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);

      // libraries 记录应存在
      const libKey = `${libName}:${commit}`;
      expect(registry.libraries[libKey]).toBeDefined();

      // stores 记录应包含引用（引用通过 usedBy 追踪）
      expect(registry.stores[`${libName}:${commit}:macOS`].usedBy).toContain(projectHash);
      expect(registry.stores[`${libName}:${commit}:iOS`].usedBy).toContain(projectHash);

      // projects 记录应存在
      expect(registry.projects[projectHash]).toBeDefined();
      expect(registry.projects[projectHash].dependencies).toHaveLength(2);
    });

    it('should update references when re-linking with different platforms', async () => {
      env = await createTestEnv();

      const libName = 'libRelinkPlatforms';
      const commit = 'relinkplatforms123456';

      // Store 已有多平台库
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'iOS', 'android'],
        referencedBy: [],
      });

      // 创建测试项目
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      // 第一次 link - macOS
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 验证 macOS 引用
      let registry = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registry.stores[`${libName}:${commit}:macOS`].usedBy).toContain(projectHash);

      // 第二次 link - iOS + macOS（iOS 作为主平台）
      await runCommand('link', { platform: ['iOS', 'macOS'], yes: true }, env, env.projectDir);

      // 验证链接结构正确（两个平台目录都是链接）
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      expect(await isSymlink(path.join(localPath, 'macOS'))).toBe(true);
      expect(await isSymlink(path.join(localPath, 'iOS'))).toBe(true);

      // 验证 Registry 项目记录的平台列表
      registry = await loadRegistry(env);
      expect(registry.projects[projectHash].platforms).toContain('iOS');
      expect(registry.projects[projectHash].platforms).toContain('macOS');
      expect(
        registry.projects[projectHash].dependencies
          .filter((dependency) => dependency.libName === libName && dependency.commit === commit)
          .map((dependency) => dependency.platform)
          .sort()
      ).toEqual(['iOS', 'macOS']);
      expect(registry.stores[`${libName}:${commit}:iOS`].usedBy).toContain(projectHash);
      expect(registry.stores[`${libName}:${commit}:macOS`].usedBy).toContain(projectHash);

      // 第三次只链接 iOS，最终提交应清除 macOS 的历史引用。
      await runCommand('link', { platform: ['iOS'], yes: true }, env, env.projectDir);
      registry = await loadRegistry(env);
      expect(
        registry.projects[projectHash].dependencies
          .filter((dependency) => dependency.libName === libName && dependency.commit === commit)
          .map((dependency) => dependency.platform)
      ).toEqual(['iOS']);
      expect(registry.stores[`${libName}:${commit}:iOS`].usedBy).toContain(projectHash);
      expect(registry.stores[`${libName}:${commit}:macOS`].usedBy).not.toContain(projectHash);
    });

    it('should roll back the project transaction when real platform links cannot be inspected', async () => {
      env = await createTestEnv();
      const libName = 'libUnreadableLinkedPlatforms';
      const commit = 'unreadablelinkedplatforms123456789';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createTestProject(env, [{ libName, commit, createLocal: false }]);

      const localPath = path.join(env.projectDir, '3rdparty', libName);
      const localPlatformPath = path.join(localPath, 'macOS');
      const originalReadlink = fs.readlink.bind(fs);
      const errorSpy = vi.spyOn(logger, 'error');
      const debugSpy = vi.spyOn(logger, 'debug');
      vi.spyOn(fs, 'readlink').mockImplementation(async (target, options) => {
        if (String(target) === localPlatformPath) {
          throw Object.assign(new Error('simulated permission denied'), { code: 'EACCES' });
        }
        return originalReadlink(target, options as never) as never;
      });

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      await expect(fs.lstat(localPath)).rejects.toMatchObject({ code: 'ENOENT' });
      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.projects[projectHash]).toBeUndefined();
      expect(registryAfter.stores[`${libName}:${commit}:macOS`].usedBy).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `无法确认项目真实平台: lib=${libName}, commit=${commit}, local=${localPath}, store=${path.join(env.storeDir, libName, commit)}, detail=simulated permission denied`
        )
      );
      process.env.TANMI_DOCK_HOME = env.homeDir;
      expect(await Transaction.getPendingTransactions()).toEqual([]);
    });

    it('should register every real platform linked inside a submodule scope', async () => {
      env = await createTestEnv();
      const libName = 'libSubmoduleMultiPlatform';
      const commit = 'submodulemultiplatform1234567890';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS', 'wasm'],
        referencedBy: [],
      });
      await createTestProject(env, []);

      const submodulePath = path.join(env.projectDir, 'modules', 'SubMulti');
      const submoduleConfigDir = path.join(submodulePath, '3rdparty');
      await fs.mkdir(submoduleConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(env.projectDir, '.gitmodules'),
        [
          '[submodule "SubMulti"]',
          '  path = modules/SubMulti',
          '  url = https://github.com/test/SubMulti.git',
        ].join('\n'),
        'utf-8'
      );
      await fs.writeFile(
        path.join(submoduleConfigDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${libName}.git`,
                  commit,
                  branch: 'main',
                  dir: libName,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      await runCommand(
        'link',
        { platform: ['macOS', 'wasm'], yes: true, download: false },
        env,
        env.projectDir
      );

      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      const dependencies = registryAfter.projects[projectHash].dependencies.filter(
        (dependency) => dependency.libName === libName
      );
      expect(dependencies.map((dependency) => dependency.platform).sort()).toEqual([
        'macOS',
        'wasm',
      ]);
      expect(dependencies.every((dependency) => dependency.scope === 'modules/SubMulti')).toBe(true);
      expect(registryAfter.stores[`${libName}:${commit}:macOS`].usedBy).toContain(projectHash);
      expect(registryAfter.stores[`${libName}:${commit}:wasm`].usedBy).toContain(projectHash);
    });

    it('should clean stale extra platform links even when requested platform is already linked', async () => {
      env = await createTestEnv();

      const libName = 'libCleanExtraPlatforms';
      const commit = 'cleanextraplatform123';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.mkdir(localPath, { recursive: true });
      await fs.symlink(path.join(env.storeDir, libName, commit, 'macOS'), path.join(localPath, 'macOS'));
      await fs.symlink(path.join(env.storeDir, libName, commit, 'android'), path.join(localPath, 'android'));

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      expect(await isSymlink(path.join(localPath, 'macOS'))).toBe(true);
      await expect(fs.lstat(path.join(localPath, 'android'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('额外平台选择取消时回滚整个 link 且不保存项目登记', async () => {
      env = await createTestEnv();
      const libName = 'libCancelExtraPlatforms';
      const commit = 'cancelextraplatform123456789012345678';
      await createTestProject(env, [{
        libName,
        commit,
        createLocal: true,
        localPlatforms: ['macOS', 'android'],
      }]);

      const submodulePath = path.join(env.projectDir, 'modules', 'CancelSubmodule');
      const submoduleConfigPath = path.join(submodulePath, '3rdparty', 'codepac-dep.json');
      await fs.mkdir(path.dirname(submoduleConfigPath), { recursive: true });
      await fs.writeFile(submoduleConfigPath, JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: { common: [] },
      }));
      await fs.writeFile(path.join(env.projectDir, '.gitmodules'), [
        '[submodule "CancelSubmodule"]',
        '\tpath = modules/CancelSubmodule',
        '\turl = https://example.test/CancelSubmodule.git',
        '',
      ].join('\n'));

      const registryWithUnavailable = await loadRegistry(env);
      registryWithUnavailable.libraries[`${libName}:${commit}`] = {
        libName,
        commit,
        branch: 'main',
        url: `https://github.com/test/${libName}.git`,
        platforms: [],
        size: 0,
        isGeneral: false,
        referencedBy: [],
        unavailablePlatforms: ['android'],
        createdAt: new Date().toISOString(),
        lastAccess: new Date().toISOString(),
      };
      await saveRegistry(env, registryWithUnavailable);

      const registryBefore = structuredClone(await loadRegistry(env));
      process.env.TANMI_DOCK_HOME = env.homeDir;
      resetRegistry();
      await getRegistry().load();
      const registryMemoryBefore = getRegistry().getRaw();
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      const restoreTTY = forceInteractiveStdout();
      const promptSpy = vi
        .spyOn(prompt, 'checkboxWithCancel')
        .mockResolvedValueOnce(['modules/CancelSubmodule'])
        .mockResolvedValueOnce(prompt.PROMPT_CANCELLED);
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const infoSpy = vi.spyOn(logger, 'info');
      const debugSpy = vi.spyOn(logger, 'debug');
      try {
        await runCommand(
          'link',
          { platform: ['macOS'], yes: false, download: false },
          env,
          env.projectDir
        );
      } finally {
        restoreTTY();
      }

      expect(promptSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(infoSpy.mock.calls.some(([message]) =>
        String(message).includes('链接子模块: CancelSubmodule')
      )).toBe(false);
      expect(await loadRegistry(env)).toEqual(registryBefore);
      expect(getRegistry().getRaw()).toEqual(registryMemoryBefore);
      expect(getRegistry().getRaw().libraries[`${libName}:${commit}`].unavailablePlatforms)
        .toEqual(['android']);
      expect((await fs.lstat(path.join(localPath, 'macOS'))).isDirectory()).toBe(true);
      expect((await fs.lstat(path.join(localPath, 'android'))).isDirectory()).toBe(true);
      await expect(fs.access(path.join(env.storeDir, libName, commit))).rejects.toThrow();
      await expect(Transaction.getPendingTransactions()).resolves.toEqual([]);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes('命令执行完成') &&
        String(message).includes('output=cancelled') &&
        String(message).includes('finalExitCode=0')
      )).toBe(true);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes('[link-scope] 整体链接取消完成') &&
        String(message).includes('remainingScopes=skipped') &&
        String(message).includes('registryCommit=skipped') &&
        String(message).includes('output=cancelled')
      )).toBe(true);
    });

    it('额外平台取消时回滚直接抛出异常仍恢复 Registry 并返回 IOERR', async () => {
      env = await createTestEnv();
      const libName = 'libCancelRollbackThrows';
      const commit = 'cancelrollbackthrows123456789012345678';
      await createTestProject(env, [{
        libName,
        commit,
        createLocal: true,
        localPlatforms: ['macOS', 'android'],
      }]);
      const registryBefore = await loadRegistry(env);
      const restoreTTY = forceInteractiveStdout();
      vi.spyOn(prompt, 'checkboxWithCancel').mockResolvedValue(prompt.PROMPT_CANCELLED);
      const rollbackSpy = vi.spyOn(Transaction.prototype, 'rollback').mockRejectedValue(
        new Error('simulated cancellation rollback throw')
      );
      const debugSpy = vi.spyOn(logger, 'debug');
      let failure: unknown;
      try {
        failure = await runCommand(
          'link',
          { platform: ['macOS'], yes: false, download: false },
          env,
          env.projectDir
        ).catch((err: unknown) => err);
      } finally {
        restoreTTY();
      }

      expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
      expect(rollbackSpy).toHaveBeenCalledOnce();
      expect(await loadRegistry(env)).toEqual(registryBefore);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes('项目事务回滚异常') &&
        String(message).includes('detail=simulated cancellation rollback throw') &&
        String(message).includes('action=preserve-transaction-log-and-continue-recovery')
      )).toBe(true);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes('Registry 内存恢复完成') &&
        String(message).includes('registrySaved=false')
      )).toBe(true);
    });
  });

  describe('S-2.2.4: _shared 文件正确复制', () => {
    it('should copy _shared files to local directory', async () => {
      env = await createTestEnv();

      const libName = 'libSharedCopy';
      const commit = 'sharedcopy123456789';

      // Store 已有库，包含 _shared 文件
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        sharedFiles: {
          'config.cmake': '# CMake configuration',
          'codepac-dep.json': JSON.stringify({ version: '1.0.0', repos: { common: [] } }),
        },
        referencedBy: [],
      });

      // 创建测试项目
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const localPath = path.join(env.projectDir, '3rdparty', libName);

      // _shared 中的文件应该被复制（不是链接）
      const cmakePath = path.join(localPath, 'config.cmake');
      await verifyFileExists(cmakePath);
      expect(await isSymlink(cmakePath)).toBe(false);

      // 验证文件内容
      const content = await fs.readFile(cmakePath, 'utf-8');
      expect(content).toBe('# CMake configuration');
    });

    it('历史 no-cone 缓存缺少根文件时只替换 shared 并继续嵌套 action', async () => {
      env = await createTestEnv();
      const parent = {
        libName: 'libHistoricalSparseParent',
        commit: '7978328a808286696dc9ee5ffc58468b4828e5a9',
      };
      const child = {
        libName: 'libHistoricalSparseChild',
        commit: '1234567890abcdef1234567890abcdef12345678',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedPath = path.join(
        env.storeDir,
        parent.libName,
        parent.commit,
        '_shared'
      );
      const parentConfig = JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: {
          common: [{
            url: `https://github.com/test/${child.libName}.git`,
            commit: child.commit,
            branch: 'main',
            dir: child.libName,
          }],
        },
      }, null, 2);

      await createMockStoreDataV2(env, {
        ...parent,
        platforms: ['wasm'],
        sharedFiles: {
          'codepac-dep.json': parentConfig,
          'FindHistoricalSparseParent.cmake': 'set(HISTORICAL_PARENT 1)',
        },
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        ...child,
        platforms: ['wasm'],
        referencedBy: [],
      });
      await execFileAsync('git', ['init'], { cwd: parentSharedPath });
      await execFileAsync('git', ['add', '.'], { cwd: parentSharedPath });
      await fs.writeFile(
        path.join(parentSharedPath, '.git', 'commit_hash'),
        parent.commit
      );

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [{
              url: `https://github.com/test/${parent.libName}.git`,
              commit: parent.commit,
              branch: 'main',
              dir: parent.libName,
              sparse: { wasm: ['wasm'] },
            }],
          },
          actions: {
            common: [{
              name: 'installHistoricalSparseChild',
              command:
                `codepac install ${child.libName} ` +
                `--configdir ${parent.libName} ` +
                `--targetdir ${parent.libName}/dependencies`,
            }],
          },
        }, null, 2)
      );
      const registryBeforeInitialLink = await loadRegistry(env);
      registryBeforeInitialLink.stores[`${parent.libName}:${parent.commit}:_shared`] = {
        ...registryBeforeInitialLink.stores[`${parent.libName}:${parent.commit}:_shared`],
        ...(await getDirectoryIntegrity(parentSharedPath)),
      };
      await saveRegistry(env, registryBeforeInitialLink);

      await runCommand(
        'link',
        { platform: ['wasm'], yes: true, download: false },
        env,
        env.projectDir
      );

      const parentProjectPath = path.join(thirdPartyDir, parent.libName);
      const childProjectPath = path.join(
        parentProjectPath,
        'dependencies',
        child.libName
      );
      await verifySymlink(
        path.join(childProjectPath, 'wasm'),
        path.join(env.storeDir, child.libName, child.commit, 'wasm')
      );

      const missingRootFiles = [
        'codepac-dep.json',
        'FindHistoricalSparseParent.cmake',
      ];
      for (const fileName of missingRootFiles) {
        await fs.rm(path.join(parentSharedPath, fileName));
        await fs.rm(path.join(parentProjectPath, fileName));
      }
      const parentPlatformPath = path.join(
        env.storeDir,
        parent.libName,
        parent.commit,
        'wasm'
      );
      const parentPlatformIntegrity = await getDirectoryIntegrity(parentPlatformPath);
      const registryBeforeRepair = await loadRegistry(env);
      registryBeforeRepair.stores[`${parent.libName}:${parent.commit}:_shared`] = {
        ...registryBeforeRepair.stores[`${parent.libName}:${parent.commit}:_shared`],
        ...(await getDirectoryIntegrity(parentSharedPath)),
      };
      await saveRegistry(env, registryBeforeRepair);

      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp').mockImplementation(
        async (options) => {
          expect(options.libName).toBe(parent.libName);
          expect(options.platforms).toContain('wasm');
          const tempDir = await fs.mkdtemp(path.join(env!.tempDir, 'shared-root-repair-'));
          const libDir = path.join(tempDir, parent.libName);
          await fs.mkdir(path.join(libDir, 'wasm'), { recursive: true });
          await fs.mkdir(path.join(libDir, '.git'), { recursive: true });
          await fs.writeFile(path.join(libDir, 'wasm', 'lib.a'), 'downloaded wasm');
          await fs.writeFile(path.join(libDir, 'codepac-dep.json'), parentConfig);
          await fs.writeFile(
            path.join(libDir, 'FindHistoricalSparseParent.cmake'),
            'set(HISTORICAL_PARENT 1)'
          );
          await fs.writeFile(
            path.join(libDir, 'common.h'),
            `// Common header for ${parent.libName}`
          );
          await fs.writeFile(path.join(libDir, '.git', 'commit_hash'), parent.commit);
          return {
            tempDir,
            libDir,
            allPlatformDirs: ['wasm'],
            platformDirs: ['wasm'],
            sharedFiles: [
              '.git',
              'codepac-dep.json',
              'FindHistoricalSparseParent.cmake',
              'common.h',
            ],
            cleanedPlatforms: [],
          };
        }
      );

      await runCommand(
        'link',
        { platform: ['wasm'], yes: true, download: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      await expect(
        fs.readFile(path.join(parentSharedPath, 'codepac-dep.json'), 'utf-8')
      ).resolves.toBe(parentConfig);
      await expect(
        fs.readFile(path.join(parentProjectPath, 'codepac-dep.json'), 'utf-8')
      ).resolves.toBe(parentConfig);
      await verifySymlink(
        path.join(parentProjectPath, 'wasm'),
        parentPlatformPath
      );
      await verifySymlink(
        path.join(childProjectPath, 'wasm'),
        path.join(env.storeDir, child.libName, child.commit, 'wasm')
      );
      expect(await getDirectoryIntegrity(parentPlatformPath)).toEqual(parentPlatformIntegrity);

      await runCommand(
        'link',
        { platform: ['wasm'], yes: true, download: true },
        env,
        env.projectDir
      );
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('S-2.2.5: action 嵌套依赖损坏 Store', () => {
    it('should keep parent shared Store immutable when nested action writes through a shared folder', async () => {
      env = await createTestEnv();
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const config = await import('../../src/core/config.js');
      await config.set('sharedSymlinkFolders', true);

      const parentLib = {
        libName: 'libParentWithNestedAction',
        commit: 'parentnestedaction1234567890123456789012',
      };
      const nestedLib = {
        libName: 'libChildFromSharedFolder',
        commit: 'childsharedfolder123456789012345678901',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const parentDependenciesDir = path.join(parentSharedDir, 'dependencies');

      await createMockStoreDataV2(env, {
        ...parentLib,
        platforms: ['macOS'],
      });
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
        sharedFiles: {
          'child-shared.h': '// child shared header',
        },
      });

      await fs.mkdir(parentDependenciesDir, { recursive: true });
      const nestedConfigPath = path.join(parentDependenciesDir, 'codepac-dep.json');
      const nestedConfigContent = JSON.stringify(
        {
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${nestedLib.libName}.git`,
                commit: nestedLib.commit,
                branch: 'main',
                dir: nestedLib.libName,
              },
            ],
          },
        },
        null,
        2
      );
      await fs.writeFile(nestedConfigPath, nestedConfigContent, 'utf-8');
      const sourceCacheDir = path.join(parentDependenciesDir, '.cache');
      const sourceCachePath = path.join(sourceCacheDir, 'codepac-dep.json');
      await fs.mkdir(sourceCacheDir, { recursive: true });
      await fs.symlink(nestedConfigPath, sourceCachePath);

      const parentIntegrityBefore = await getDirectoryIntegrity(parentSharedDir);
      const registryBefore = await loadRegistry(env);
      registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`] = {
        ...registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`],
        ...parentIntegrityBefore,
      };
      await saveRegistry(env, registryBefore);

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${parentLib.libName}.git`,
                  commit: parentLib.commit,
                  branch: 'main',
                  dir: parentLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'installChildFromSharedFolder',
                  command: `codepac install ${nestedLib.libName} --configdir ${parentLib.libName}/dependencies`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      const warnSpy = vi.spyOn(logger, 'warn');

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      const projectDependenciesDir = path.join(thirdPartyDir, parentLib.libName, 'dependencies');
      expect((await fs.lstat(projectDependenciesDir)).isSymbolicLink()).toBe(false);
      await verifySymlink(
        path.join(projectDependenciesDir, nestedLib.libName, 'macOS'),
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS')
      );
      await expect(
        fs.access(path.join(projectDependenciesDir, nestedLib.libName, 'child-shared.h'))
      ).resolves.toBeUndefined();
      await expect(
        fs.access(path.join(projectDependenciesDir, '.cache', 'codepac-dep.json'))
      ).resolves.toBeUndefined();
      expect(
        (
          await fs.lstat(path.join(projectDependenciesDir, '.cache', 'codepac-dep.json'))
        ).isSymbolicLink()
      ).toBe(false);
      await expect(
        fs.access(path.join(parentDependenciesDir, nestedLib.libName))
      ).rejects.toThrow();
      expect((await fs.lstat(sourceCachePath)).isSymbolicLink()).toBe(true);
      await expect(fs.readFile(nestedConfigPath, 'utf-8')).resolves.toBe(nestedConfigContent);
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);
      await expect(
        fs.access(path.join(env.storeDir, parentLib.libName, parentLib.commit, 'macOS'))
      ).resolves.toBeUndefined();
      expect(
        warnSpy.mock.calls.some(([message]) => String(message).includes('完整性校验失败'))
      ).toBe(false);

      const registryAfter = await loadRegistry(env);
      expect(
        registryAfter.stores[`${parentLib.libName}:${parentLib.commit}:_shared`]
      ).toMatchObject(parentIntegrityBefore);
    });

    it('嵌套 action 覆盖顶层依赖同一目录的版本后只核对并登记最终版本', async () => {
      env = await createTestEnv();
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const libName = 'libOverriddenByAction';
      const topCommit = 'overridetop1234567890123456789012345678';
      const finalCommit = 'overridefinal12345678901234567890123456';
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await createMockStoreDataV2(env, { libName, commit: topCommit, platforms: ['macOS'] });
      await createMockStoreDataV2(env, { libName, commit: finalCommit, platforms: ['macOS'] });

      const repo = (commit: string) => ({
        url: `https://github.com/test/${libName}.git`,
        commit,
        branch: 'main',
        dir: libName,
      });
      await fs.mkdir(path.join(thirdPartyDir, 'nested'), { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'nested', 'codepac-dep.json'),
        JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: [repo(finalCommit)] } }),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [repo(topCommit)] },
          actions: {
            common: [
              {
                name: 'overrideByNested',
                command: `codepac install ${libName} --configdir nested --targetdir .`,
              },
            ],
          },
        }),
        'utf-8'
      );

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      await verifySymlink(
        path.join(thirdPartyDir, libName, 'macOS'),
        path.join(env.storeDir, libName, finalCommit, 'macOS')
      );
      const registry = await loadRegistry(env);
      const linkedCommits = Object.values(registry.projects)
        .flatMap((project) => project.dependencies)
        .filter((dependency) => dependency.libName === libName)
        .map((dependency) => dependency.commit);
      expect(linkedCommits).toEqual([finalCommit]);
    });

    it('should preserve copied shared folders when sharedSymlinkFolders is disabled', async () => {
      env = await createTestEnv();
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const config = await import('../../src/core/config.js');
      await config.set('sharedSymlinkFolders', false);

      const parentLib = {
        libName: 'libParentWithCopiedSharedFolder',
        commit: 'parentcopiedshared123456789012345678901',
      };
      const nestedLib = {
        libName: 'libChildFromCopiedSharedFolder',
        commit: 'childcopiedshared1234567890123456789012',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const parentDependenciesDir = path.join(parentSharedDir, 'dependencies');

      await createMockStoreDataV2(env, { ...parentLib, platforms: ['macOS'] });
      await createMockStoreDataV2(env, { ...nestedLib, platforms: ['macOS'] });
      await fs.mkdir(parentDependenciesDir, { recursive: true });
      await fs.writeFile(
        path.join(parentDependenciesDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${nestedLib.libName}.git`,
                  commit: nestedLib.commit,
                  branch: 'main',
                  dir: nestedLib.libName,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );
      const parentIntegrityBefore = await getDirectoryIntegrity(parentSharedDir);
      const registryBefore = await loadRegistry(env);
      registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`] = {
        ...registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`],
        ...parentIntegrityBefore,
      };
      await saveRegistry(env, registryBefore);

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${parentLib.libName}.git`,
                  commit: parentLib.commit,
                  branch: 'main',
                  dir: parentLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'installChildFromCopiedFolder',
                  command: `codepac install ${nestedLib.libName} --configdir ${parentLib.libName}/dependencies`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      for (let run = 0; run < 2; run++) {
        await runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        );
      }

      const projectDependenciesDir = path.join(thirdPartyDir, parentLib.libName, 'dependencies');
      expect((await fs.lstat(projectDependenciesDir)).isSymbolicLink()).toBe(false);
      await verifySymlink(
        path.join(projectDependenciesDir, nestedLib.libName, 'macOS'),
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS')
      );
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);
      await expect(
        fs.access(path.join(parentDependenciesDir, nestedLib.libName))
      ).rejects.toThrow();
    });

    it('should protect separate action config and target directories backed by parent Store', async () => {
      env = await createTestEnv();

      const parentLib = {
        libName: 'libParentWithSplitActionDirs',
        commit: 'parentsplitaction12345678901234567890123',
      };
      const nestedLib = {
        libName: 'libChildFromSplitActionDirs',
        commit: 'childsplitaction123456789012345678901234',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const storeConfigDir = path.join(parentSharedDir, 'action-config');
      const storeTargetDir = path.join(parentSharedDir, 'action-output');

      await createMockStoreDataV2(env, {
        ...parentLib,
        platforms: ['macOS'],
      });
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
      });
      await fs.mkdir(storeConfigDir, { recursive: true });
      await fs.mkdir(storeTargetDir, { recursive: true });
      await fs.writeFile(path.join(storeTargetDir, 'seed.txt'), 'source seed', 'utf-8');
      await fs.writeFile(
        path.join(storeConfigDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${nestedLib.libName}.git`,
                  commit: nestedLib.commit,
                  branch: 'main',
                  dir: nestedLib.libName,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      const parentIntegrityBefore = await getDirectoryIntegrity(parentSharedDir);
      const registryBefore = await loadRegistry(env);
      registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`] = {
        ...registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`],
        ...parentIntegrityBefore,
      };
      await saveRegistry(env, registryBefore);

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${parentLib.libName}.git`,
                  commit: parentLib.commit,
                  branch: 'main',
                  dir: parentLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'installChildIntoSeparateTarget',
                  command: `codepac install ${nestedLib.libName} --configdir ${parentLib.libName}/action-config --targetdir ${parentLib.libName}/action-output`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      const projectParentDir = path.join(thirdPartyDir, parentLib.libName);
      const projectConfigDir = path.join(projectParentDir, 'action-config');
      const projectTargetDir = path.join(projectParentDir, 'action-output');
      expect((await fs.lstat(projectConfigDir)).isSymbolicLink()).toBe(false);
      expect((await fs.lstat(projectTargetDir)).isSymbolicLink()).toBe(false);
      await expect(
        fs.access(path.join(projectConfigDir, '.cache', 'codepac-dep.json'))
      ).resolves.toBeUndefined();
      await verifySymlink(
        path.join(projectTargetDir, nestedLib.libName, 'macOS'),
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS')
      );
      await expect(fs.readFile(path.join(projectTargetDir, 'seed.txt'), 'utf-8')).resolves.toBe(
        'source seed'
      );
      await expect(fs.access(path.join(storeConfigDir, '.cache'))).rejects.toThrow();
      await expect(fs.access(path.join(storeTargetDir, nestedLib.libName))).rejects.toThrow();
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);
    });

    it('should keep a General parent Store immutable across repeated nested actions', async () => {
      env = await createTestEnv();

      const parentLib = {
        libName: 'libGeneralParentWithAction',
        commit: 'generalparentaction123456789012345678901',
      };
      const nestedLib = {
        libName: 'libChildFromGeneralParent',
        commit: 'childgeneralparent1234567890123456789012',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const parentDependenciesDir = path.join(parentSharedDir, 'dependencies');

      await createMockGeneralStoreData(env, parentLib.libName, parentLib.commit, {
        registerInRegistry: true,
      });
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
      });
      await fs.mkdir(parentDependenciesDir, { recursive: true });
      await fs.writeFile(
        path.join(parentDependenciesDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${nestedLib.libName}.git`,
                  commit: nestedLib.commit,
                  branch: 'main',
                  dir: nestedLib.libName,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      const parentIntegrityBefore = await getDirectoryIntegrity(parentSharedDir);
      const registryBefore = await loadRegistry(env);
      registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:general`] = {
        ...registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:general`],
        ...parentIntegrityBefore,
      };
      await saveRegistry(env, registryBefore);

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${parentLib.libName}.git`,
                  commit: parentLib.commit,
                  branch: 'main',
                  dir: parentLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'installChildFromGeneralParent',
                  command: `codepac install ${nestedLib.libName} --configdir ${parentLib.libName}/dependencies`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      const projectParentDir = path.join(thirdPartyDir, parentLib.libName);
      const nestedPlatformLink = path.join(
        projectParentDir,
        'dependencies',
        nestedLib.libName,
        'macOS'
      );
      expect((await fs.lstat(projectParentDir)).isSymbolicLink()).toBe(false);
      await expect(
        fs.access(path.join(projectParentDir, '.tanmi-dock-materialized.json'))
      ).resolves.toBeUndefined();
      await verifySymlink(
        nestedPlatformLink,
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS')
      );

      await runCommand(
        'link',
        {
          platform: ['macOS'],
          yes: true,
          download: false,
          skipAction: ['installChildFromGeneralParent'],
        },
        env,
        env.projectDir
      );

      expect((await fs.lstat(projectParentDir)).isSymbolicLink()).toBe(false);
      await verifySymlink(
        nestedPlatformLink,
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS')
      );
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);

      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      const projectAfter = registryAfter.projects[projectHash];
      expect(
        projectAfter.dependencies.find((dep) => dep.libName === parentLib.libName)?.platform
      ).toBe('general');
      expect(
        registryAfter.stores[`${parentLib.libName}:${parentLib.commit}:general`].usedBy
      ).toContain(projectHash);
      expect(
        registryAfter.stores[`${parentLib.libName}:${parentLib.commit}:macOS`]
      ).toBeUndefined();

      const statusOutput: string[] = [];
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation((message) => {
        statusOutput.push(String(message));
      });
      await runCommand('status', { json: true }, env, env.projectDir);
      consoleSpy.mockRestore();
      const statusJson = JSON.parse(statusOutput.at(-1)!);
      expect(statusJson.dependencies).toMatchObject({ broken: 0, unlinked: 0 });
      expect(statusJson.dependencies.linked).toBe(statusJson.dependencies.total);

      expect(downloadSpy).not.toHaveBeenCalled();
      await expect(
        fs.access(path.join(parentDependenciesDir, nestedLib.libName))
      ).rejects.toThrow();

      await runCommand('unlink', { remove: false }, env, env.projectDir);
      await expect(
        fs.access(path.join(projectParentDir, '.tanmi-dock-materialized.json'))
      ).rejects.toThrow();
      expect((await fs.lstat(projectParentDir)).isDirectory()).toBe(true);
    });

    it('should isolate Store-backed directories at every recursive action level', async () => {
      env = await createTestEnv();
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const config = await import('../../src/core/config.js');
      await config.set('sharedSymlinkFolders', true);

      const parentLib = {
        libName: 'libRecursiveParent',
        commit: 'recursiveparent123456789012345678901234',
      };
      const middleLib = {
        libName: 'libRecursiveMiddle',
        commit: 'recursivemiddle123456789012345678901234',
      };
      const leafLib = {
        libName: 'libRecursiveLeaf',
        commit: 'recursiveleaf12345678901234567890123456',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const middleSharedDir = path.join(
        env.storeDir,
        middleLib.libName,
        middleLib.commit,
        '_shared'
      );
      const levelOneDir = path.join(parentSharedDir, 'level-one');
      const levelTwoDir = path.join(middleSharedDir, 'level-two');

      await createMockStoreDataV2(env, { ...parentLib, platforms: ['macOS'] });
      await createMockStoreDataV2(env, { ...middleLib, platforms: ['macOS'] });
      await createMockStoreDataV2(env, { ...leafLib, platforms: ['macOS'] });
      await fs.mkdir(levelOneDir, { recursive: true });
      await fs.mkdir(levelTwoDir, { recursive: true });
      await fs.writeFile(
        path.join(levelOneDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${middleLib.libName}.git`,
                  commit: middleLib.commit,
                  branch: 'main',
                  dir: middleLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'installRecursiveLeaf',
                  command: `codepac install ${leafLib.libName} --configdir ${middleLib.libName}/level-two`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );
      await fs.writeFile(
        path.join(levelTwoDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${leafLib.libName}.git`,
                  commit: leafLib.commit,
                  branch: 'main',
                  dir: leafLib.libName,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      const parentIntegrityBefore = await getDirectoryIntegrity(parentSharedDir);
      const middleIntegrityBefore = await getDirectoryIntegrity(middleSharedDir);
      const registryBefore = await loadRegistry(env);
      registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`] = {
        ...registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`],
        ...parentIntegrityBefore,
      };
      registryBefore.stores[`${middleLib.libName}:${middleLib.commit}:_shared`] = {
        ...registryBefore.stores[`${middleLib.libName}:${middleLib.commit}:_shared`],
        ...middleIntegrityBefore,
      };
      await saveRegistry(env, registryBefore);

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${parentLib.libName}.git`,
                  commit: parentLib.commit,
                  branch: 'main',
                  dir: parentLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'installRecursiveMiddle',
                  command: `codepac install ${middleLib.libName} --configdir ${parentLib.libName}/level-one`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      for (let run = 0; run < 2; run++) {
        await runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        );
      }

      const projectLevelOne = path.join(thirdPartyDir, parentLib.libName, 'level-one');
      const projectLevelTwo = path.join(projectLevelOne, middleLib.libName, 'level-two');
      expect((await fs.lstat(projectLevelOne)).isSymbolicLink()).toBe(false);
      expect((await fs.lstat(projectLevelTwo)).isSymbolicLink()).toBe(false);
      await verifySymlink(
        path.join(projectLevelTwo, leafLib.libName, 'macOS'),
        path.join(env.storeDir, leafLib.libName, leafLib.commit, 'macOS')
      );
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);
      expect(await getDirectoryIntegrity(middleSharedDir)).toEqual(middleIntegrityBefore);
      await expect(fs.access(path.join(levelTwoDir, leafLib.libName))).rejects.toThrow();
    });

    it('should isolate a historical Store-backed cache directory used by a recursive action', async () => {
      env = await createTestEnv();
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const config = await import('../../src/core/config.js');
      await config.set('sharedSymlinkFolders', true);

      const parentLib = {
        libName: 'libCacheParent',
        commit: 'cacheparent1234567890123456789012345678',
      };
      const middleLib = {
        libName: 'libImageCodec',
        commit: 'imagecodeccache123456789012345678901234',
      };
      const leafLib = {
        libName: 'libJxlFromCacheAction',
        commit: 'jxlcacheaction1234567890123456789012345',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const parentDependenciesDir = path.join(parentSharedDir, 'dependencies');
      const middleSharedDir = path.join(
        env.storeDir,
        middleLib.libName,
        middleLib.commit,
        '_shared'
      );
      const middleCacheDir = path.join(middleSharedDir, '.cache');
      const middleConfigPath = path.join(middleSharedDir, 'codepac-dep.json');

      await createMockStoreDataV2(env, { ...parentLib, platforms: ['macOS'] });
      await createMockStoreDataV2(env, { ...middleLib, platforms: ['macOS'] });
      await createMockStoreDataV2(env, { ...leafLib, platforms: ['macOS'] });

      const middleConfigContent = JSON.stringify(
        {
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${leafLib.libName}.git`,
                commit: leafLib.commit,
                branch: 'main',
                dir: leafLib.libName,
              },
            ],
          },
        },
        null,
        2
      );
      await fs.writeFile(middleConfigPath, middleConfigContent, 'utf-8');
      await fs.mkdir(middleCacheDir, { recursive: true });
      await fs.writeFile(
        path.join(middleCacheDir, 'codepac-dep.json'),
        '{"version":"historical-store-cache"}',
        'utf-8'
      );
      const linkedCacheSource = path.join(middleSharedDir, 'historical-cache-source.json');
      const linkedCacheEntry = path.join(middleCacheDir, 'linked-entry.json');
      await fs.writeFile(linkedCacheSource, '{"source":"store"}', 'utf-8');
      await fs.symlink(linkedCacheSource, linkedCacheEntry);

      await fs.mkdir(parentDependenciesDir, { recursive: true });
      await fs.writeFile(
        path.join(parentDependenciesDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${middleLib.libName}.git`,
                  commit: middleLib.commit,
                  branch: 'main',
                  dir: middleLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'installLeafFromImageCodec',
                  command: `codepac install ${leafLib.libName} --configdir ${middleLib.libName} --targetdir .`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      const registryBefore = await loadRegistry(env);
      const parentIntegrityBefore = await getDirectoryIntegrity(parentSharedDir);
      const middleIntegrityBefore = await getDirectoryIntegrity(middleSharedDir);
      const leafSharedDir = path.join(
        env.storeDir,
        leafLib.libName,
        leafLib.commit,
        '_shared'
      );
      const leafIntegrityBefore = await getDirectoryIntegrity(leafSharedDir);
      registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`] = {
        ...registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`],
        ...parentIntegrityBefore,
      };
      registryBefore.stores[`${middleLib.libName}:${middleLib.commit}:_shared`] = {
        ...registryBefore.stores[`${middleLib.libName}:${middleLib.commit}:_shared`],
        ...middleIntegrityBefore,
      };
      await saveRegistry(env, registryBefore);

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${parentLib.libName}.git`,
                  commit: parentLib.commit,
                  branch: 'main',
                  dir: parentLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'installImageCodecFromParent',
                  command: `codepac install ${middleLib.libName} --configdir ${parentLib.libName}/dependencies`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      const errorSpy = vi.spyOn(logger, 'error');
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      const projectMiddleDir = path.join(
        thirdPartyDir,
        parentLib.libName,
        'dependencies',
        middleLib.libName
      );
      const projectCacheDir = path.join(projectMiddleDir, '.cache');
      const projectCachePath = path.join(projectCacheDir, 'codepac-dep.json');

      // 新创建的平台库从首次链接开始就应复制 `.cache`，避免生成新的 Store 缓存链接。
      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );
      expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(false);
      expect((await fs.lstat(path.join(projectCacheDir, 'linked-entry.json'))).isSymbolicLink()).toBe(
        false
      );

      // 再模拟旧版本已经留下的目录链接，验证重复 link 会事务化转换历史状态。
      await fs.rm(projectCacheDir, { recursive: true, force: true });
      await fs.symlink(middleCacheDir, projectCacheDir, 'dir');
      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(false);
      expect((await fs.lstat(projectCachePath)).isSymbolicLink()).toBe(false);
      expect((await fs.lstat(path.join(projectCacheDir, 'linked-entry.json'))).isSymbolicLink()).toBe(
        false
      );
      await expect(fs.readFile(projectCachePath, 'utf-8')).resolves.toBe(middleConfigContent);
      await expect(
        fs.readFile(path.join(middleCacheDir, 'codepac-dep.json'), 'utf-8')
      ).resolves.toBe('{"version":"historical-store-cache"}');
      expect((await fs.lstat(linkedCacheEntry)).isSymbolicLink()).toBe(true);
      await expect(fs.readFile(linkedCacheSource, 'utf-8')).resolves.toBe('{"source":"store"}');
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);
      expect(await getDirectoryIntegrity(middleSharedDir)).toEqual(middleIntegrityBefore);
      expect(await getDirectoryIntegrity(leafSharedDir)).toEqual(leafIntegrityBefore);
      expect(
        errorSpy.mock.calls.some(([message]) => String(message).includes('[link-cache] 同步失败'))
      ).toBe(false);
      expect(downloadSpy).not.toHaveBeenCalled();

      const statusOutput: string[] = [];
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation((message) => {
        statusOutput.push(String(message));
      });
      await runCommand('status', { json: true }, env, env.projectDir);
      consoleSpy.mockRestore();
      const statusJson = JSON.parse(statusOutput.at(-1)!);
      expect(statusJson.dependencies).toMatchObject({ broken: 0, unlinked: 0 });
      expect(statusJson.dependencies.linked).toBe(statusJson.dependencies.total);

      const { coordinateCheckCollection } = await import('../../src/core/check/coordinator.js');
      const checkResult = await coordinateCheckCollection({ integrity: true, readOnly: true });
      expect(checkResult.summary.integrityIssues).toBe(0);
      expect(checkResult.summary.uncachedDependencies).toBe(0);
      expect(checkResult.summary.spaceIssues).toBe(0);

      await runCommand('unlink', { remove: false }, env, env.projectDir);
      await expect(fs.readFile(projectCachePath, 'utf-8')).resolves.toBe(middleConfigContent);
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);
      expect(await getDirectoryIntegrity(middleSharedDir)).toEqual(middleIntegrityBefore);
      expect(await getDirectoryIntegrity(leafSharedDir)).toEqual(leafIntegrityBefore);
      const registryAfterUnlink = await loadRegistry(env);
      expect(Object.keys(registryAfterUnlink.projects)).toHaveLength(0);
    });

    it('should fail and roll back when a required cache file cannot be synchronized', async () => {
      env = await createTestEnv();
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const configPath = path.join(thirdPartyDir, 'codepac-dep.json');
      await fs.mkdir(path.join(thirdPartyDir, '.cache', 'codepac-dep.json'), {
        recursive: true,
      });
      await fs.writeFile(
        configPath,
        JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: [] } }, null, 2),
        'utf-8'
      );
      const successSpy = vi.spyOn(logger, 'success');

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      expect(successSpy).toHaveBeenCalledWith('事务已回滚');
      const registry = await loadRegistry(env);
      expect(Object.keys(registry.projects)).toHaveLength(0);
      const transactionDir = path.join(env.homeDir, 'transactions');
      const remainingTransactions = await fs.readdir(transactionDir).catch(() => []);
      expect(remainingTransactions).toEqual([]);
    });

    it('should restore an existing library directory when a later cache synchronization fails', async () => {
      env = await createTestEnv();
      const libName = 'libReplaceBeforeCacheFailure';
      const commit = 'replacebeforecachefailure123456789012345';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createTestProject(env, [{ libName, commit, createLocal: false }]);

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const localLibDir = path.join(thirdPartyDir, libName);
      const localWorkFile = path.join(localLibDir, 'local-work.txt');
      await fs.mkdir(localLibDir, { recursive: true });
      await fs.writeFile(localWorkFile, 'must survive cache failure', 'utf-8');
      await fs.mkdir(path.join(thirdPartyDir, '.cache', 'codepac-dep.json'), {
        recursive: true,
      });

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      await expect(fs.readFile(localWorkFile, 'utf-8')).resolves.toBe(
        'must survive cache failure'
      );
      expect((await fs.lstat(localLibDir)).isSymbolicLink()).toBe(false);
      await expect(fs.access(path.join(localLibDir, 'macOS'))).rejects.toThrow();
      const registry = await loadRegistry(env);
      expect(Object.keys(registry.projects)).toHaveLength(0);
      const remainingTransactions = await fs
        .readdir(path.join(env.homeDir, 'transactions'))
        .catch(() => []);
      expect(remainingTransactions).toEqual([]);
    });

    it('should restore an extra local platform removed before cache synchronization fails', async () => {
      env = await createTestEnv();
      const libName = 'libExtraPlatformRollback';
      const commit = 'extraplatformrollback123456789012345678';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createTestProject(env, [{ libName, commit, createLocal: false }]);

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const localLibDir = path.join(thirdPartyDir, libName);
      const extraPlatformFile = path.join(localLibDir, 'iOS', 'local-only.txt');
      await fs.mkdir(path.dirname(extraPlatformFile), { recursive: true });
      await fs.writeFile(extraPlatformFile, 'restore this platform', 'utf-8');
      await fs.symlink(
        path.join(env.storeDir, libName, commit, 'macOS'),
        path.join(localLibDir, 'macOS'),
        'dir'
      );
      await fs.mkdir(path.join(thirdPartyDir, '.cache', 'codepac-dep.json'), {
        recursive: true,
      });

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      await expect(fs.readFile(extraPlatformFile, 'utf-8')).resolves.toBe(
        'restore this platform'
      );
      const remainingTransactions = await fs
        .readdir(path.join(env.homeDir, 'transactions'))
        .catch(() => []);
      expect(remainingTransactions).toEqual([]);
    });

    it('should keep the pending transaction and stop when cache rollback cannot finish', async () => {
      env = await createTestEnv();
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const configPath = path.join(thirdPartyDir, 'codepac-dep.json');
      const projectCacheDir = path.join(thirdPartyDir, '.cache');
      const storeCacheDir = path.join(
        env.storeDir,
        'libRollbackFailure',
        'rollbackfailurecommit',
        '_shared',
        '.cache'
      );
      await fs.mkdir(path.join(storeCacheDir, 'codepac-dep.json'), { recursive: true });
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        configPath,
        JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: [] } }, null, 2),
        'utf-8'
      );
      await fs.symlink(storeCacheDir, projectCacheDir, 'dir');

      const realRename = fs.rename.bind(fs);
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
        if (
          String(source).includes('.cache.tanmi-dock-') &&
          String(source).endsWith('-link-backup') &&
          destination === projectCacheDir
        ) {
          throw new Error('simulated cache link restore failure');
        }
        return realRename(source, destination);
      });
      const errorSpy = vi.spyOn(logger, 'error');
      const hintSpy = vi.spyOn(logger, 'hint');
      const successSpy = vi.spyOn(logger, 'success');

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      expect(successSpy).not.toHaveBeenCalledWith('事务已回滚');
      expect(
        errorSpy.mock.calls.some(([message]) =>
          String(message).includes('当前事务恢复失败')
        )
      ).toBe(true);
      const transactionDir = path.join(env.homeDir, 'transactions');
      const pendingAfterFailure = await fs.readdir(transactionDir);
      expect(pendingAfterFailure).toHaveLength(1);

      // 下一次 link 必须停在历史事务恢复阶段，不能创建第二个事务继续修改项目。
      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toThrow(/仍有 1 项未恢复/);
      expect(await fs.readdir(transactionDir)).toEqual(pendingAfterFailure);
      expect(
        errorSpy.mock.calls.some(([message]) =>
          String(message).includes('历史事务恢复失败')
        )
      ).toBe(true);
      expect(
        errorSpy.mock.calls.some(([message]) => String(message).includes('回滚失败'))
      ).toBe(true);
      expect(
        hintSpy.mock.calls.some(([message]) =>
          String(message).includes('请手动检查 Store 和项目目录状态')
        )
      ).toBe(true);

      renameSpy.mockRestore();
      hintSpy.mockRestore();
    });

    it('should recover every pending transaction before starting a new link', async () => {
      env = await createTestEnv();
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: [] } }, null, 2),
        'utf-8'
      );
      process.env.TANMI_DOCK_HOME = env.homeDir;
      const stateDir = path.join(thirdPartyDir, 'transaction-state');
      const stateFile = path.join(stateDir, 'state.txt');
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(stateFile, 'original', 'utf-8');

      const olderTx = await Transaction.start(env.projectDir, env.storeDir);
      await olderTx.preparePathReplacement(stateDir, 'middle-state');
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(stateFile, 'middle', 'utf-8');

      const newerTx = await Transaction.start(env.projectDir, env.storeDir);
      await newerTx.preparePathReplacement(stateDir, 'latest-state');
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(stateFile, 'latest', 'utf-8');

      const transactionDir = path.join(env.homeDir, 'transactions');
      for (const [tx, startTime] of [
        [olderTx, '2026-07-24T00:00:00.000Z'],
        [newerTx, '2026-07-24T00:00:01.000Z'],
      ] as const) {
        const logPath = path.join(transactionDir, `${tx.id}.json`);
        const log = JSON.parse(await fs.readFile(logPath, 'utf-8'));
        log.startTime = startTime;
        await fs.writeFile(logPath, JSON.stringify(log, null, 2), 'utf-8');
      }

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      await expect(fs.readFile(stateFile, 'utf-8')).resolves.toBe('original');
      const remainingTransactions = await fs.readdir(transactionDir).catch(() => []);
      expect(remainingTransactions).toEqual([]);
    });

    it('should not roll back a committed link when post-link space reporting fails', async () => {
      env = await createTestEnv();
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: [] } }, null, 2),
        'utf-8'
      );
      vi.spyOn(SpaceService.prototype, 'buildSnapshot').mockRejectedValueOnce(
        new Error('simulated post-link space report failure')
      );
      const debugSpy = vi.spyOn(logger, 'debug');
      const successSpy = vi.spyOn(logger, 'success');

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      expect(successSpy).not.toHaveBeenCalledWith('事务已回滚');
      expect(
        debugSpy.mock.calls.some(
          ([message]) =>
            String(message).includes('stage=building-link-report') &&
            String(message).includes('failedOperation=build-link-report') &&
            String(message).includes('projectTransaction=committed')
        )
      ).toBe(true);
      const registry = await loadRegistry(env);
      expect(Object.keys(registry.projects)).toHaveLength(1);
    });

    it('should restore Registry and project paths when transaction commit fails', async () => {
      env = await createTestEnv();
      const libName = 'libCommitFailure';
      const commit = 'commitfailure1234567890123456789012345';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createTestProject(env, [{ libName, commit, createLocal: false }]);
      vi.spyOn(Transaction.prototype, 'commit').mockRejectedValueOnce(
        new Error('simulated transaction commit failure')
      );

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      const localLibDir = path.join(env.projectDir, '3rdparty', libName);
      await expect(fs.access(localLibDir)).rejects.toThrow();
      const inMemoryRegistry = getRegistry();
      const projectHash = hashPath(env.projectDir);
      expect(inMemoryRegistry.getProject(projectHash)).toBeUndefined();
      expect(
        inMemoryRegistry.getStore(`${libName}:${commit}:macOS`)?.usedBy
      ).toEqual([]);
      const registry = await loadRegistry(env);
      expect(Object.keys(registry.projects)).toHaveLength(0);
      expect(
        Object.values(registry.stores).every((entry) => entry.usedBy.length === 0)
      ).toBe(true);
      const remainingTransactions = await fs
        .readdir(path.join(env.homeDir, 'transactions'))
        .catch(() => []);
      expect(remainingTransactions).toEqual([]);
    });

    it('should restore Registry and project paths when Registry save fails', async () => {
      env = await createTestEnv();
      const libName = 'libRegistrySaveFailure';
      const commit = 'registrysavefailure12345678901234567890';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createTestProject(env, [{ libName, commit, createLocal: false }]);
      vi.spyOn(RegistryManager.prototype, 'save').mockRejectedValueOnce(
        new Error('simulated Registry save failure')
      );

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      const localLibDir = path.join(env.projectDir, '3rdparty', libName);
      await expect(fs.access(localLibDir)).rejects.toThrow();
      const inMemoryRegistry = getRegistry();
      const projectHash = hashPath(env.projectDir);
      expect(inMemoryRegistry.getProject(projectHash)).toBeUndefined();
      expect(
        inMemoryRegistry.getStore(`${libName}:${commit}:macOS`)?.usedBy
      ).toEqual([]);
      const registry = await loadRegistry(env);
      expect(Object.keys(registry.projects)).toHaveLength(0);
      expect(
        Object.values(registry.stores).every((entry) => entry.usedBy.length === 0)
      ).toBe(true);
      const remainingTransactions = await fs
        .readdir(path.join(env.homeDir, 'transactions'))
        .catch(() => []);
      expect(remainingTransactions).toEqual([]);
    });

    it('should stop and restore the project when an action config is invalid', async () => {
      env = await createTestEnv();

      const parentLib = {
        libName: 'libParentWithInvalidActionConfig',
        commit: 'parentinvalidaction12345678901234567890',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const invalidConfigDir = path.join(parentSharedDir, 'invalid-action');

      await createMockStoreDataV2(env, {
        ...parentLib,
        platforms: ['macOS'],
      });
      await fs.mkdir(invalidConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(invalidConfigDir, 'codepac-dep.json'),
        '{ invalid-json',
        'utf-8'
      );

      const parentIntegrityBefore = await getDirectoryIntegrity(parentSharedDir);
      const registryBefore = await loadRegistry(env);
      registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`] = {
        ...registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`],
        ...parentIntegrityBefore,
      };
      await saveRegistry(env, registryBefore);

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${parentLib.libName}.git`,
                  commit: parentLib.commit,
                  branch: 'main',
                  dir: parentLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'readInvalidConfig',
                  command: `codepac install --configdir ${parentLib.libName}/invalid-action`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );
      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toMatchObject({ exitCode: EXIT_CODES.DATAERR });

      const projectConfigDir = path.join(thirdPartyDir, parentLib.libName, 'invalid-action');
      await expect(fs.lstat(projectConfigDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);
      const registryAfter = await loadRegistry(env);
      expect(registryAfter.projects[hashPath(env.projectDir)]).toBeUndefined();
    });

    it('should restore the original project state when a later action target is rejected', async () => {
      env = await createTestEnv();

      const parentLib = {
        libName: 'libParentWithRejectedPlatformTarget',
        commit: 'parentrejectedtarget1234567890123456789',
      };
      const nestedLib = {
        libName: 'libChildForRejectedTarget',
        commit: 'childrejectedtarget123456789012345678901',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const actionConfigDir = path.join(parentSharedDir, 'action-config');

      await createMockStoreDataV2(env, {
        ...parentLib,
        platforms: ['macOS'],
      });
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
      });
      await fs.mkdir(actionConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(actionConfigDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${nestedLib.libName}.git`,
                  commit: nestedLib.commit,
                  branch: 'main',
                  dir: nestedLib.libName,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      const parentIntegrityBefore = await getDirectoryIntegrity(parentSharedDir);
      const registryBefore = await loadRegistry(env);
      registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`] = {
        ...registryBefore.stores[`${parentLib.libName}:${parentLib.commit}:_shared`],
        ...parentIntegrityBefore,
      };
      await saveRegistry(env, registryBefore);

      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${parentLib.libName}.git`,
                  commit: parentLib.commit,
                  branch: 'main',
                  dir: parentLib.libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'rejectPlatformTarget',
                  command: `codepac install ${nestedLib.libName} --configdir ${parentLib.libName}/action-config --targetdir ${parentLib.libName}/macOS`,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      await expect(
        runCommand('link', { platform: ['macOS'], yes: true, download: false }, env, env.projectDir)
      ).rejects.toThrow();

      const projectParentDir = path.join(thirdPartyDir, parentLib.libName);
      await expect(fs.lstat(projectParentDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrityBefore);

      process.env.TANMI_DOCK_HOME = env.homeDir;
      const { Transaction } = await import('../../src/core/transaction.js');
      expect(await Transaction.getPendingTransactions()).toEqual([]);
      const registryAfter = await loadRegistry(env);
      expect(registryAfter.projects[hashPath(env.projectDir)]).toBeUndefined();
    });

    it('should link nested local platform library after absorbing matched commit', async () => {
      env = await createTestEnv();

      const nestedLib = {
        libName: 'libNestedLocalRocks',
        commit: '174b25b12221de748fbb96c6aca6db6584fd482e',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const nestedConfigDir = path.join(thirdPartyDir, 'NestedLocalConfig');
      const localLibDir = path.join(nestedConfigDir, nestedLib.libName);

      await fs.mkdir(nestedConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              {
                name: 'prepareNestedLocal',
                command: 'codepac install libNestedLocalRocks --configdir NestedLocalConfig --targetdir NestedLocalConfig',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(nestedConfigDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${nestedLib.libName}.git`,
                commit: nestedLib.commit,
                branch: 'main',
                dir: nestedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await createLocalCodepacLibrary(localLibDir, nestedLib.commit, ['iOS']);

      await runCommand('link', { platform: ['iOS'], yes: true }, env, env.projectDir);

      const storePlatformPath = path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'iOS');
      await verifyDirectoryExists(storePlatformPath);
      await verifySymlink(path.join(localLibDir, 'iOS'), storePlatformPath);

      const registry = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      const storeKey = `${nestedLib.libName}:${nestedLib.commit}:iOS`;
      expect(registry.stores[storeKey]).toBeDefined();
      expect(registry.stores[storeKey].usedBy).toContain(projectHash);
    });

    it('嵌套平台 v1 更新下载为 General 时统一转换并重建链接', async () => {
      env = await createTestEnv();
      const nestedLib = {
        libName: 'glew',
        commit: 'b261c7f020044008f13624f60a96e1d2b7a1d386',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const nestedConfigDir = path.join(thirdPartyDir, 'NestedLegacyConfig');
      const localLibDir = path.join(nestedConfigDir, nestedLib.libName);
      await fs.mkdir(path.join(localLibDir, '.git'), { recursive: true });
      await fs.writeFile(
        path.join(localLibDir, '.git', 'commit_hash'),
        nestedLib.commit,
        'utf-8'
      );
      await fs.writeFile(
        path.join(localLibDir, 'expanded-local.h'),
        'legacy expanded local content',
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [{
              command: 'codepac install glew --configdir NestedLegacyConfig --targetdir NestedLegacyConfig',
            }],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(nestedConfigDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [{
              url: 'https://github.com/test/glew.git',
              commit: nestedLib.commit,
              branch: 'feature/2.2.0',
              dir: nestedLib.libName,
            }],
          },
        }, null, 2),
        'utf-8'
      );
      await createMockStoreDataV2(env, {
        libName: nestedLib.libName,
        commit: nestedLib.commit,
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp').mockImplementation(async () => {
        const tempDir = await fs.mkdtemp(path.join(env!.tempDir, 'nested-legacy-download-'));
        const libDir = path.join(tempDir, nestedLib.libName);
        await fs.mkdir(libDir, { recursive: true });
        await fs.writeFile(
          path.join(libDir, 'general.h'),
          'fresh nested general content',
          'utf-8'
        );
        return {
          tempDir,
          libDir,
          allPlatformDirs: [],
          platformDirs: [],
          sharedFiles: ['general.h'],
          cleanedPlatforms: [],
        };
      });
      const debugSpy = vi.spyOn(logger, 'debug');

      await runCommand(
        'link',
        { platform: ['macOS'], download: true, yes: true },
        env,
        env.projectDir
      );

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes('stage=nested-dependency') &&
        String(message).includes('result=skip-local-absorb')
      )).toBe(true);
      await expect(
        fs.readFile(
          path.join(env.storeDir, nestedLib.libName, nestedLib.commit, '_shared', 'general.h'),
          'utf-8'
        )
      ).resolves.toBe('fresh nested general content');
      expect((await fs.lstat(localLibDir)).isSymbolicLink()).toBe(false);
      await expect(
        fs.readFile(path.join(localLibDir, '.tanmi-dock-materialized.json'), 'utf-8')
      ).resolves.toContain(
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, '_shared')
      );
      await expect(
        fs.access(path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS'))
      ).rejects.toThrow();
      const registry = await loadRegistry(env);
      expect(registry.stores[`${nestedLib.libName}:${nestedLib.commit}:general`])
        .toMatchObject({ integrityVersion: 2, platform: 'general' });
      expect(registry.stores[`${nestedLib.libName}:${nestedLib.commit}:macOS`])
        .toBeUndefined();
      expect(registry.projects[hashPath(env.projectDir)].dependencies).toContainEqual(
        expect.objectContaining({
          libName: nestedLib.libName,
          commit: nestedLib.commit,
          platform: 'general',
        })
      );
    });

    it('关闭下载时保留物理目录缺失的嵌套 v1 平台登记', async () => {
      env = await createTestEnv();
      const nestedLib = {
        libName: 'libNestedMissingLegacy',
        commit: 'b174b25b12221de748fbb96c6aca6db6584fd4',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const nestedConfigDir = path.join(thirdPartyDir, 'NestedMissingLegacyConfig');
      await fs.mkdir(nestedConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [{
              name: 'keepNestedMissingLegacy',
              command: `codepac install ${nestedLib.libName} --configdir NestedMissingLegacyConfig --targetdir NestedMissingLegacyConfig`,
            }],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(nestedConfigDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [{
              url: `https://github.com/test/${nestedLib.libName}.git`,
              commit: nestedLib.commit,
              branch: 'main',
              dir: nestedLib.libName,
            }],
          },
        }, null, 2),
        'utf-8'
      );
      await createMockStoreDataV2(env, {
        libName: nestedLib.libName,
        commit: nestedLib.commit,
        platforms: ['macOS'],
        includeIntegrity: false,
      });
      const storeKey = `${nestedLib.libName}:${nestedLib.commit}:macOS`;
      const registryBefore = await loadRegistry(env);
      const entryBefore = structuredClone(registryBefore.stores[storeKey]);
      await fs.rm(
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS'),
        { recursive: true, force: true }
      );
      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      expect(downloadSpy).not.toHaveBeenCalled();
      expect((await loadRegistry(env)).stores[storeKey]).toEqual(entryBefore);
      await expect(
        fs.lstat(path.join(nestedConfigDir, nestedLib.libName))
      ).rejects.toThrow();
      await expect(
        fs.lstat(path.join(nestedConfigDir, nestedLib.libName, 'macOS'))
      ).rejects.toThrow();
    });

    it('should redownload nested General library when integrity record is missing', async () => {
      env = await createTestEnv();

      const nestedLib = {
        libName: 'libNestedGeneralRepair',
        commit: 'a174b25b12221de748fbb96c6aca6db6584fd4',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const nestedConfigDir = path.join(thirdPartyDir, 'NestedGeneralRepairConfig');

      await fs.mkdir(nestedConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              {
                name: 'repairNestedGeneral',
                command: 'codepac install libNestedGeneralRepair --configdir NestedGeneralRepairConfig --targetdir NestedGeneralRepairConfig',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(nestedConfigDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${nestedLib.libName}.git`,
                commit: nestedLib.commit,
                branch: 'main',
                dir: nestedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await createMockGeneralStoreData(env, nestedLib.libName, nestedLib.commit, {
        registerInRegistry: true,
        includeIntegrity: false,
      });
      await fs.writeFile(
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, '_shared', 'stale-only.txt'),
        'old nested general cache',
        'utf-8'
      );

      vi.spyOn(codepac, 'downloadToTemp').mockImplementation(async () => {
        const tempDir = await fs.mkdtemp(path.join(env!.tempDir, 'download-'));
        const libDir = path.join(tempDir, nestedLib.libName);
        await fs.mkdir(libDir, { recursive: true });
        await fs.writeFile(path.join(libDir, 'fresh-general.h'), '// fresh nested general', 'utf-8');
        return {
          tempDir,
          libDir,
          allPlatformDirs: [],
          platformDirs: [],
          sharedFiles: ['fresh-general.h'],
          cleanedPlatforms: [],
        };
      });
      const warnSpy = vi.spyOn(logger, 'warn');

      await runCommand('link', { platform: ['macOS'], download: true, yes: true }, env, env.projectDir);

      expect(warnSpy).toHaveBeenCalledWith('  libNestedGeneralRepair general 本地缓存不完整，已重新下载');
      await expect(
        fs.access(path.join(env.storeDir, nestedLib.libName, nestedLib.commit, '_shared', 'stale-only.txt'))
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(env.storeDir, nestedLib.libName, nestedLib.commit, '_shared', 'fresh-general.h'))
      ).resolves.toBeUndefined();
      const localNestedPath = path.join(nestedConfigDir, nestedLib.libName);
      expect((await fs.lstat(localNestedPath)).isSymbolicLink()).toBe(false);
      await expect(
        fs.readFile(path.join(localNestedPath, '.tanmi-dock-materialized.json'), 'utf-8')
      ).resolves.toContain(
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, '_shared')
      );
    });

    it('外层版本切换遇到不可用嵌套平台时提交整个事务', async () => {
      env = await createTestEnv();

      const parentLibName = 'libPixCook';
      const oldParentCommit = 'e6914e3400000000000000000000000000000000';
      const newParentCommit = '7978328a808286696dc9ee5ffc58468b4828e5a9';
      const nestedLib = {
        libName: 'vmprotect',
        commit: '7a96a8e4451c239869becea4acd85b14da5f82bd',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const projectHash = hashPath(env.projectDir);

      await createMockStoreDataV2(env, {
        libName: parentLibName,
        commit: oldParentCommit,
        platforms: ['wasm'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        libName: parentLibName,
        commit: newParentCommit,
        platforms: ['wasm'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
        referencedBy: [],
      });

      await createTestProject(env, [{
        libName: parentLibName,
        commit: oldParentCommit,
        createLocal: false,
      }]);
      await runCommand(
        'link',
        { platform: ['wasm'], yes: true, download: false },
        env,
        env.projectDir
      );

      const newParentSharedDir = path.join(
        env.storeDir,
        parentLibName,
        newParentCommit,
        '_shared'
      );
      const nestedConfigDir = path.join(newParentSharedDir, 'dependencies');
      await fs.mkdir(nestedConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(nestedConfigDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [{
              url: `https://github.com/test/${nestedLib.libName}.git`,
              commit: nestedLib.commit,
              branch: 'main',
              dir: nestedLib.libName,
            }],
          },
        }, null, 2),
        'utf-8'
      );

      const parentSharedIntegrity = await getDirectoryIntegrity(newParentSharedDir);
      const registryBeforeSwitch = await loadRegistry(env);
      registryBeforeSwitch.stores[`${parentLibName}:${newParentCommit}:_shared`] = {
        ...registryBeforeSwitch.stores[`${parentLibName}:${newParentCommit}:_shared`],
        ...parentSharedIntegrity,
      };
      registryBeforeSwitch.libraries[`${nestedLib.libName}:${nestedLib.commit}`]
        .unavailablePlatforms = ['wasm'];
      await saveRegistry(env, registryBeforeSwitch);

      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [{
              url: `https://github.com/test/${parentLibName}.git`,
              commit: newParentCommit,
              branch: 'main',
              dir: parentLibName,
            }],
          },
          actions: {
            common: [{
              name: 'installPixCookDependencies',
              command:
                `codepac install ${nestedLib.libName} ` +
                `--configdir ${parentLibName}/dependencies ` +
                `--targetdir ${parentLibName}/dependencies`,
            }],
          },
        }, null, 2),
        'utf-8'
      );

      const downloadSpy = vi.spyOn(codepac, 'downloadToTemp');
      const warnSpy = vi.spyOn(logger, 'warn');
      const debugSpy = vi.spyOn(logger, 'debug');

      await runCommand(
        'link',
        { platform: ['wasm'], yes: true, download: true },
        env,
        env.projectDir
      );

      await verifySymlink(
        path.join(thirdPartyDir, parentLibName, 'wasm'),
        path.join(env.storeDir, parentLibName, newParentCommit, 'wasm')
      );
      await expect(
        fs.access(path.join(thirdPartyDir, parentLibName, 'dependencies', nestedLib.libName))
      ).rejects.toThrow();
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls.some(([message]) =>
        String(message).includes('正在回滚事务')
      )).toBe(false);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes(`lib=${nestedLib.libName}`) &&
        String(message).includes('decision=skip-unavailable')
      )).toBe(true);

      const registryAfter = await loadRegistry(env);
      const projectDependencies = registryAfter.projects[projectHash].dependencies;
      expect(projectDependencies).toContainEqual(expect.objectContaining({
        libName: parentLibName,
        commit: newParentCommit,
        platform: 'wasm',
      }));
      expect(projectDependencies.some((dependency) =>
        dependency.libName === parentLibName && dependency.commit === oldParentCommit
      )).toBe(false);
      expect(projectDependencies.some((dependency) =>
        dependency.libName === nestedLib.libName
      )).toBe(false);
      expect(
        registryAfter.stores[`${parentLibName}:${oldParentCommit}:wasm`].usedBy
      ).not.toContain(projectHash);
      expect(
        registryAfter.stores[`${parentLibName}:${newParentCommit}:wasm`].usedBy
      ).toContain(projectHash);
      expect(
        registryAfter.stores[`${nestedLib.libName}:${nestedLib.commit}:macOS`].usedBy
      ).not.toContain(projectHash);
      expect(
        registryAfter.stores[`${nestedLib.libName}:${nestedLib.commit}:_shared`].usedBy
      ).not.toContain(projectHash);
      expect(
        registryAfter.libraries[`${nestedLib.libName}:${nestedLib.commit}`]
          .unavailablePlatforms
      ).toEqual(['wasm']);

      process.env.TANMI_DOCK_HOME = env.homeDir;
      await expect(Transaction.getPendingTransactions()).resolves.toEqual([]);
    });

    it('should remove stale nested action platforms when a later link narrows the selection', async () => {
      env = await createTestEnv();

      const nestedLib = {
        libName: 'libNestedLocalMulti',
        commit: '274b25b12221de748fbb96c6aca6db6584fd482e',
      };
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const nestedConfigDir = path.join(thirdPartyDir, 'NestedLocalMultiConfig');
      const localLibDir = path.join(nestedConfigDir, nestedLib.libName);

      await fs.mkdir(nestedConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              {
                name: 'prepareNestedLocalMulti',
                command: 'codepac install libNestedLocalMulti --configdir NestedLocalMultiConfig --targetdir NestedLocalMultiConfig',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(nestedConfigDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${nestedLib.libName}.git`,
                commit: nestedLib.commit,
                branch: 'main',
                dir: nestedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await createLocalCodepacLibrary(localLibDir, nestedLib.commit, ['macOS', 'iOS']);

      const storeCommitPath = path.join(env.storeDir, nestedLib.libName, nestedLib.commit);
      await runCommand(
        'link',
        { platform: ['macOS', 'iOS'], yes: true },
        env,
        env.projectDir
      );
      await verifySymlink(path.join(localLibDir, 'macOS'), path.join(storeCommitPath, 'macOS'));
      await verifySymlink(path.join(localLibDir, 'iOS'), path.join(storeCommitPath, 'iOS'));

      await runCommand('link', { platform: ['iOS'], yes: true }, env, env.projectDir);

      await verifyDirectoryExists(path.join(storeCommitPath, 'macOS'));
      await verifyDirectoryExists(path.join(storeCommitPath, 'iOS'));
      await verifySymlink(path.join(localLibDir, 'iOS'), path.join(storeCommitPath, 'iOS'));
      await expect(fs.lstat(path.join(localLibDir, 'macOS'))).rejects.toThrow();

      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(
        registryAfter.projects[projectHash].dependencies
          .filter((dependency) => dependency.libName === nestedLib.libName)
          .map((dependency) => dependency.platform)
      ).toEqual(['iOS']);
      expect(
        registryAfter.stores[`${nestedLib.libName}:${nestedLib.commit}:iOS`].usedBy
      ).toContain(projectHash);
      expect(
        registryAfter.stores[`${nestedLib.libName}:${nestedLib.commit}:macOS`].usedBy
      ).not.toContain(projectHash);
    });

    it('should isolate same-name platform and General dependencies by commit and project location', async () => {
      env = await createTestEnv();

      const libName = 'libSameNameIdentity';
      const platformCommit = 'samenameplatform1234567890';
      const generalCommit = 'samenamegeneral1234567890';
      await createMockStoreDataV2(env, {
        libName,
        commit: platformCommit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockGeneralStoreData(env, libName, generalCommit);

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const nestedDir = path.join(thirdPartyDir, 'NestedIdentity');
      await fs.mkdir(nestedDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${libName}.git`,
                  commit: platformCommit,
                  branch: 'main',
                  dir: libName,
                },
              ],
            },
            actions: {
              common: [
                {
                  name: 'prepareSameNameGeneral',
                  command:
                    `codepac install ${libName} --configdir NestedIdentity ` +
                    '--targetdir NestedIdentity',
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );
      await fs.writeFile(
        path.join(nestedDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${libName}.git`,
                  commit: generalCommit,
                  branch: 'main',
                  dir: libName,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      const dependencies = registryAfter.projects[projectHash].dependencies.filter(
        (dependency) => dependency.libName === libName
      );
      expect(dependencies).toContainEqual(
        expect.objectContaining({
          commit: platformCommit,
          platform: 'macOS',
          linkedPath: path.join('3rdparty', libName),
        })
      );
      expect(dependencies).toContainEqual(
        expect.objectContaining({
          commit: generalCommit,
          platform: 'general',
          linkedPath: path.join('3rdparty', 'NestedIdentity', libName),
        })
      );
      expect(registryAfter.stores[`${libName}:${platformCommit}:macOS`].usedBy).toContain(
        projectHash
      );
      expect(registryAfter.stores[`${libName}:${generalCommit}:general`].usedBy).toContain(
        projectHash
      );
    });

    it('should skip nested action by action name', async () => {
      env = await createTestEnv();

      const nestedLib = { libName: 'libSkipActionNested', commit: 'skipactionnested1' };
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(path.join(thirdPartyDir, 'NestedSkipConfig'), { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              {
                name: 'prepareNested',
                command: 'codepac install libSkipActionNested --configdir NestedSkipConfig --targetdir .',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'NestedSkipConfig', 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${nestedLib.libName}.git`,
                commit: nestedLib.commit,
                branch: 'main',
                dir: nestedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, skipAction: ['prepareNested'] },
        env,
        env.projectDir
      );

      await expect(fs.lstat(path.join(thirdPartyDir, nestedLib.libName))).rejects.toThrow();
    });

    it('should preserve real nested links when an action is skipped or its config is unavailable', async () => {
      env = await createTestEnv();

      const nestedLib = { libName: 'libRetainedAction', commit: 'retainedaction123' };
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
        referencedBy: [],
      });
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const nestedConfigDir = path.join(thirdPartyDir, 'RetainedActionConfig');
      const nestedConfigPath = path.join(nestedConfigDir, 'codepac-dep.json');
      await fs.mkdir(nestedConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: { common: [] },
            actions: {
              common: [
                {
                  name: 'prepareRetainedAction',
                  command:
                    `codepac install ${nestedLib.libName} ` +
                    '--configdir RetainedActionConfig --targetdir .',
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );
      await fs.writeFile(
        nestedConfigPath,
        JSON.stringify(
          {
            version: '1.0.0',
            vars: {},
            repos: {
              common: [
                {
                  url: `https://github.com/test/${nestedLib.libName}.git`,
                  commit: nestedLib.commit,
                  branch: 'main',
                  dir: nestedLib.libName,
                },
              ],
            },
          },
          null,
          2
        ),
        'utf-8'
      );

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
      const projectHash = hashPath(env.projectDir);
      const storeKey = `${nestedLib.libName}:${nestedLib.commit}:macOS`;

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, skipAction: ['prepareRetainedAction'] },
        env,
        env.projectDir
      );
      let registryAfter = await loadRegistry(env);
      expect(registryAfter.stores[storeKey].usedBy).toContain(projectHash);
      expect(
        registryAfter.projects[projectHash].dependencies.some(
          (dependency) =>
            dependency.libName === nestedLib.libName && dependency.platform === 'macOS'
        )
      ).toBe(true);

      await fs.rm(nestedConfigPath);
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
      registryAfter = await loadRegistry(env);
      expect(registryAfter.stores[storeKey].usedBy).toContain(projectHash);
    });

    it('should not skip nested action by command text or unnamed action', async () => {
      env = await createTestEnv();

      const commandMatchedLib = { libName: 'libCommandTextAction', commit: 'cmdtextaction1' };
      const unnamedLib = { libName: 'libUnnamedAction', commit: 'unnamedaction1' };
      await createMockStoreDataV2(env, {
        ...commandMatchedLib,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        ...unnamedLib,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(path.join(thirdPartyDir, 'CommandTextConfig'), { recursive: true });
      await fs.mkdir(path.join(thirdPartyDir, 'UnnamedConfig'), { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              {
                name: 'realActionName',
                command: 'codepac install libCommandTextAction --configdir CommandTextConfig --targetdir .',
              },
              {
                command: 'codepac install libUnnamedAction --configdir UnnamedConfig --targetdir .',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'CommandTextConfig', 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${commandMatchedLib.libName}.git`,
                commit: commandMatchedLib.commit,
                branch: 'main',
                dir: commandMatchedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'UnnamedConfig', 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${unnamedLib.libName}.git`,
                commit: unnamedLib.commit,
                branch: 'main',
                dir: unnamedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, skipAction: ['libCommandTextAction', 'libUnnamedAction'] },
        env,
        env.projectDir
      );

      await verifySymlink(
        path.join(thirdPartyDir, commandMatchedLib.libName, 'macOS'),
        path.join(env.storeDir, commandMatchedLib.libName, commandMatchedLib.commit, 'macOS')
      );
      await verifySymlink(
        path.join(thirdPartyDir, unnamedLib.libName, 'macOS'),
        path.join(env.storeDir, unnamedLib.libName, unnamedLib.commit, 'macOS')
      );
    });

    it('should link nested action dependencies into non-dot targetdir', async () => {
      env = await createTestEnv();

      const nestedLib = { libName: 'libNestedTargetDir', commit: 'nestedtargetdir1' };
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(path.join(thirdPartyDir, 'NestedTargetConfig'), { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              {
                name: 'installTargeted',
                command: 'codepac install libNestedTargetDir --configdir NestedTargetConfig --targetdir Generated',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'NestedTargetConfig', 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${nestedLib.libName}.git`,
                commit: nestedLib.commit,
                branch: 'main',
                dir: nestedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      await verifySymlink(
        path.join(thirdPartyDir, 'Generated', nestedLib.libName, 'macOS'),
        path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS')
      );
      await expect(fs.access(path.join(thirdPartyDir, 'NestedTargetConfig', '.cache', 'codepac-dep.json'))).resolves.toBeUndefined();
    });

    it('should stop conflicting Store content requests before starting the project transaction', async () => {
      env = await createTestEnv();

      const libName = 'libConflictingRequests';
      const commit = 'conflictingrequests1111111111111111111111';
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(path.join(thirdPartyDir, 'RequestA'), { recursive: true });
      await fs.mkdir(path.join(thirdPartyDir, 'RequestB'), { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              { command: `codepac install ${libName} --configdir RequestA --targetdir OutputA` },
              { command: `codepac install ${libName} --configdir RequestB --targetdir OutputB` },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      for (const [configDir, flavor] of [['RequestA', 'A'], ['RequestB', 'B']] as const) {
        await fs.writeFile(
          path.join(thirdPartyDir, configDir, 'codepac-dep.json'),
          JSON.stringify({
            version: '1.0.0',
            vars: { FLAVOR: flavor },
            repos: {
              common: [
                {
                  url: `https://github.com/test/\${FLAVOR}/${libName}.git`,
                  commit,
                  branch: 'main',
                  dir: libName,
                },
              ],
            },
          }, null, 2),
          'utf-8'
        );
      }

      const registryBefore = await loadRegistry(env);
      const transactionBeginSpy = vi.spyOn(Transaction.prototype, 'begin');

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      )).rejects.toMatchObject({
        exitCode: EXIT_CODES.DATAERR,
        message: expect.stringContaining('同一 Store 库版本存在不同下载内容配置'),
      });

      expect(transactionBeginSpy).not.toHaveBeenCalled();
      expect(await loadRegistry(env)).toEqual(registryBefore);
      await expect(fs.access(path.join(env.storeDir, libName, commit))).rejects.toThrow();
      await expect(fs.access(path.join(thirdPartyDir, 'OutputA', libName))).rejects.toThrow();
      await expect(fs.access(path.join(thirdPartyDir, 'OutputB', libName))).rejects.toThrow();
    });

    it('should roll back when a materialized action config introduces a conflicting Store request', async () => {
      env = await createTestEnv();

      const sharedLib = {
        libName: 'libLateConflictingRequest',
        commit: 'lateconflictingrequest11111111111111111111',
      };
      const parentLib = {
        libName: 'libLateConflictParent',
        commit: 'lateconflictparent2222222222222222222222',
      };
      await createMockStoreDataV2(env, {
        ...sharedLib,
        platforms: ['macOS'],
      });
      await createMockGeneralStoreData(env, parentLib.libName, parentLib.commit, {
        registerInRegistry: true,
      });

      const parentSharedDir = path.join(
        env.storeDir,
        parentLib.libName,
        parentLib.commit,
        '_shared'
      );
      const actionConfigDir = path.join(parentSharedDir, 'action-config');
      await fs.mkdir(actionConfigDir, { recursive: true });
      await fs.writeFile(
        path.join(actionConfigDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: { FLAVOR: 'B' },
          repos: {
            common: [
              {
                url: `https://github.com/test/\${FLAVOR}/${sharedLib.libName}.git`,
                commit: sharedLib.commit,
                branch: 'main',
                dir: sharedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      const parentIntegrity = await getDirectoryIntegrity(parentSharedDir);
      const registryWithParent = await loadRegistry(env);
      registryWithParent.stores[`${parentLib.libName}:${parentLib.commit}:general`] = {
        ...registryWithParent.stores[`${parentLib.libName}:${parentLib.commit}:general`],
        ...parentIntegrity,
      };
      await saveRegistry(env, registryWithParent);

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: { FLAVOR: 'A' },
          repos: {
            common: [
              {
                url: `https://github.com/test/\${FLAVOR}/${sharedLib.libName}.git`,
                commit: sharedLib.commit,
                branch: 'main',
                dir: sharedLib.libName,
              },
              {
                url: `https://github.com/test/${parentLib.libName}.git`,
                commit: parentLib.commit,
                branch: 'main',
                dir: parentLib.libName,
              },
            ],
          },
          actions: {
            common: [
              {
                command:
                  `codepac install ${sharedLib.libName} ` +
                  `--configdir ${parentLib.libName}/action-config --targetdir Generated`,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      const registryBefore = await loadRegistry(env);
      const sharedIntegrityBefore = await getDirectoryIntegrity(
        path.join(env.storeDir, sharedLib.libName, sharedLib.commit)
      );

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      )).rejects.toMatchObject({
        exitCode: EXIT_CODES.DATAERR,
        message: expect.stringContaining('同一 Store 库版本存在不同下载内容配置'),
      });

      expect(await loadRegistry(env)).toEqual(registryBefore);
      expect(await getDirectoryIntegrity(
        path.join(env.storeDir, sharedLib.libName, sharedLib.commit)
      )).toEqual(sharedIntegrityBefore);
      expect(await getDirectoryIntegrity(parentSharedDir)).toEqual(parentIntegrity);
      await expect(fs.access(path.join(thirdPartyDir, sharedLib.libName))).rejects.toThrow();
      await expect(fs.access(path.join(thirdPartyDir, parentLib.libName))).rejects.toThrow();
      await expect(fs.access(path.join(thirdPartyDir, 'Generated', sharedLib.libName))).rejects.toThrow();
    });

    it('should process an action cycle inside the project transaction and roll back', async () => {
      env = await createTestEnv();

      const loopLib = {
        libName: 'libRecursiveActionCycle',
        commit: 'recursiveactioncycle111111111111111111111',
      };
      await createMockStoreDataV2(env, {
        ...loopLib,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const recursiveDir = path.join(thirdPartyDir, 'recursive');
      await fs.mkdir(recursiveDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [{
              command:
                `codepac install ${loopLib.libName} ` +
                '--configdir recursive --targetdir recursive',
            }],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(recursiveDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [{
              url: `https://github.com/test/${loopLib.libName}.git`,
              commit: loopLib.commit,
              branch: 'main',
              dir: loopLib.libName,
            }],
          },
          actions: {
            common: [{
              command: `codepac install ${loopLib.libName} --configdir . --targetdir .`,
            }],
          },
        }, null, 2),
        'utf-8'
      );

      const registryBefore = await loadRegistry(env);
      const storeIntegrityBefore = await getDirectoryIntegrity(
        path.join(env.storeDir, loopLib.libName, loopLib.commit)
      );
      const transactionBeginSpy = vi.spyOn(Transaction.prototype, 'begin');
      const transactionRollbackSpy = vi.spyOn(Transaction.prototype, 'rollback');
      const debugSpy = vi.spyOn(logger, 'debug');

      await expect(runCommand(
        'link',
        { platform: ['macOS'], download: false, yes: true },
        env,
        env.projectDir
      )).rejects.toMatchObject({
        exitCode: EXIT_CODES.DATAERR,
        message: expect.stringContaining('检测到循环嵌套 action'),
      });

      expect(transactionBeginSpy).toHaveBeenCalledTimes(1);
      expect(transactionRollbackSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes('action 循环终止')
      )).toBe(true);
      expect(debugSpy.mock.calls.some(([message]) =>
        String(message).includes('嵌套依赖图解析失败') &&
        String(message).includes('action=stop-and-rollback')
      )).toBe(true);
      expect(await loadRegistry(env)).toEqual(registryBefore);
      expect(await getDirectoryIntegrity(
        path.join(env.storeDir, loopLib.libName, loopLib.commit)
      )).toEqual(storeIntegrityBefore);
      await expect(fs.access(path.join(recursiveDir, loopLib.libName))).rejects.toThrow();
      await expect(fs.access(path.join(recursiveDir, 'codepac-dep.json'))).resolves.toBeUndefined();
    });

    it('should resolve multi-level action configdir and targetdir from each parent', async () => {
      env = await createTestEnv();

      const firstLib = { libName: 'libFirstNestedAction', commit: 'firstnestedact1' };
      const secondLib = { libName: 'libSecondNestedAction', commit: 'secondnestedact' };
      await createMockStoreDataV2(env, {
        ...firstLib,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        ...secondLib,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(path.join(thirdPartyDir, 'NestedLevelOne'), { recursive: true });
      await fs.mkdir(path.join(thirdPartyDir, 'Generated', 'NestedLevelTwo'), { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
          actions: {
            common: [
              {
                name: 'levelOne',
                // CodePac 会把当前 install 的库名传给子进程；只有父 action
                // 同时声明二级 action 使用的库，子进程才会继续执行该 action。
                command: 'codepac install libFirstNestedAction libSecondNestedAction --configdir NestedLevelOne --targetdir Generated',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'NestedLevelOne', 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${firstLib.libName}.git`,
                commit: firstLib.commit,
                branch: 'main',
                dir: firstLib.libName,
              },
            ],
          },
          actions: {
            common: [
              {
                name: 'levelTwo',
                command: 'codepac install libSecondNestedAction --configdir NestedLevelTwo --targetdir SecondGenerated',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'Generated', 'NestedLevelTwo', 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${secondLib.libName}.git`,
                commit: secondLib.commit,
                branch: 'main',
                dir: secondLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      await verifySymlink(
        path.join(thirdPartyDir, 'Generated', firstLib.libName, 'macOS'),
        path.join(env.storeDir, firstLib.libName, firstLib.commit, 'macOS')
      );
      await verifySymlink(
        path.join(thirdPartyDir, 'Generated', 'SecondGenerated', secondLib.libName, 'macOS'),
        path.join(env.storeDir, secondLib.libName, secondLib.commit, 'macOS')
      );
      await expect(fs.access(path.join(thirdPartyDir, 'NestedLevelOne', '.cache', 'codepac-dep.json'))).resolves.toBeUndefined();
      await expect(fs.access(path.join(thirdPartyDir, 'Generated', 'NestedLevelTwo', '.cache', 'codepac-dep.json'))).resolves.toBeUndefined();
    });

    it('关闭下载时不重建空平台链接并保留 v2 登记等待后续修复', async () => {
      env = await createTestEnv();

      const mainLib = { libName: 'libImageCodecMain', commit: 'imagecodecmain1' };
      const nestedLib = { libName: 'libjxl', commit: 'libjxlcommit123' };

      await createMockStoreDataV2(env, {
        ...mainLib,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        ...nestedLib,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(path.join(thirdPartyDir, 'libImageCodec'), { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${mainLib.libName}.git`,
                commit: mainLib.commit,
                branch: 'main',
                dir: mainLib.libName,
              },
            ],
          },
          actions: {
            common: [
              {
                command: 'codepac install libjxl --configdir libImageCodec --targetdir .',
                dir: '',
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'libImageCodec', 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: {
            common: [
              {
                url: `https://github.com/test/${nestedLib.libName}.git`,
                commit: nestedLib.commit,
                branch: 'main',
                dir: nestedLib.libName,
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const mainCachePath = path.join(thirdPartyDir, '.cache', 'codepac-dep.json');
      const nestedCachePath = path.join(thirdPartyDir, 'libImageCodec', '.cache', 'codepac-dep.json');

      await expect(fs.access(mainCachePath)).resolves.toBeUndefined();
      await expect(fs.access(nestedCachePath)).resolves.toBeUndefined();

      const nestedCacheConfig = JSON.parse(await fs.readFile(nestedCachePath, 'utf-8'));
      expect(nestedCacheConfig.repos.common[0].dir).toBe(nestedLib.libName);

      const nestedLocalPath = path.join(thirdPartyDir, nestedLib.libName);
      await fs.rm(nestedLocalPath, { recursive: true, force: true });
      await fs.rm(path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS'), { recursive: true, force: true });
      await fs.mkdir(path.join(env.storeDir, nestedLib.libName, nestedLib.commit, 'macOS'), { recursive: true });

      await runCommand('link', { platform: ['macOS'], yes: true, download: false }, env, env.projectDir);

      const registry = await loadRegistry(env);
      expect(registry.stores[`${nestedLib.libName}:${nestedLib.commit}:macOS`])
        .toMatchObject({ integrityVersion: 2 });
      await expect(fs.lstat(path.join(nestedLocalPath, 'macOS'))).rejects.toThrow();
    });
  });

  describe('S-2.3.1: --dry-run 模式', () => {
    it('should not create links in dry-run mode', async () => {
      env = await createTestEnv();
      resetRegistry();

      const libName = 'libDryRun';
      const commit = 'dryrun123456789';

      // Store 已有库
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      // 创建测试项目
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);
      const registryBefore = await fs.readFile(path.join(env.homeDir, 'registry.json'), 'utf-8');

      // 从真实命令入口执行，覆盖 dry-run 的锁分支。
      await createLinkCommand().parseAsync(
        [env.projectDir, '-p', 'mac', '-y', '--dry-run'],
        { from: 'user' }
      );

      // 本地目录不应该被创建
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      const exists = await fs
        .access(localPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);

      // Registry 不应该有项目记录
      const registry = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registry.projects[projectHash]).toBeUndefined();

      // 预演不能创建事务或清理恢复日志目录。
      await expect(fs.access(path.join(env.homeDir, 'tanmi-dock.lock'))).rejects.toThrow();
      await expect(fs.access(path.join(env.homeDir, 'transactions'))).rejects.toThrow();
      await expect(fs.access(path.join(env.homeDir, 'space-cleanups'))).rejects.toThrow();
      await expect(fs.readFile(path.join(env.homeDir, 'registry.json'), 'utf-8'))
        .resolves.toBe(registryBefore);
    });
  });

  describe('S-2.4: 边界情况', () => {
    it('should handle multiple libraries in single project', async () => {
      env = await createTestEnv();

      // Store 有两个库
      await createMockStoreDataV2(env, {
        libName: 'libFirst',
        commit: 'first123456789',
        platforms: ['macOS'],
        referencedBy: [],
      });

      await createMockStoreDataV2(env, {
        libName: 'libSecond',
        commit: 'second123456789',
        platforms: ['macOS', 'iOS'],
        referencedBy: [],
      });

      // 创建包含两个依赖的项目
      await createTestProject(env, [
        { libName: 'libFirst', commit: 'first123456789', createLocal: false },
        { libName: 'libSecond', commit: 'second123456789', createLocal: false },
      ]);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 验证两个库都被链接
      await verifyLinkResult(env, 'libFirst', 'first123456789', ['macOS']);
      await verifyLinkResult(env, 'libSecond', 'second123456789', ['macOS']);

      // 验证 Registry
      const registry = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(
        new Set(
          registry.projects[projectHash].dependencies.map(
            (dependency) => `${dependency.libName}:${dependency.platform}`
          )
        )
      ).toEqual(new Set(['libFirst:macOS', 'libSecond:macOS']));
    });

    it('should not create empty local directory when requested platform is marked unavailable', async () => {
      env = await createTestEnv();

      const libName = 'libUnavailableOnly';
      const commit = 'unavailable123456';
      await createTestProject(env, [
        {
          libName,
          commit,
          createLocal: false,
        },
      ]);

      const registryBefore = await loadRegistry(env);
      registryBefore.libraries[`${libName}:${commit}`] = {
        libName,
        commit,
        branch: 'main',
        url: `https://github.com/test/${libName}.git`,
        platforms: [],
        size: 0,
        isGeneral: false,
        referencedBy: [],
        unavailablePlatforms: ['android'],
        createdAt: new Date().toISOString(),
        lastAccess: new Date().toISOString(),
      };
      await saveRegistry(env, registryBefore);

      await runCommand('link', { platform: ['android'], yes: true, download: true }, env, env.projectDir);

      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await expect(fs.access(localPath)).rejects.toThrow();

      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.projects[projectHash]?.dependencies ?? []).toHaveLength(0);
      expect(registryAfter.libraries[`${libName}:${commit}`].platforms).toEqual([]);
      expect(registryAfter.libraries[`${libName}:${commit}`].unavailablePlatforms).toEqual(['android']);
    });

    it('should not treat another platform and shared history as linkable when requested platform is unavailable', async () => {
      env = await createTestEnv();

      const libName = 'vmprotect';
      const commit = '7a96a8e4451c239869becea4acd85b14da5f82bd';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      const registryBefore = await loadRegistry(env);
      registryBefore.libraries[`${libName}:${commit}`].unavailablePlatforms = ['wasm'];
      await saveRegistry(env, registryBefore);
      await createTestProject(env, [{ libName, commit, createLocal: false }]);

      await runCommand(
        'link',
        { platform: ['wasm'], yes: true, download: true },
        env,
        env.projectDir
      );

      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await expect(fs.access(localPath)).rejects.toThrow();
      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.projects[projectHash]?.dependencies ?? []).toHaveLength(0);
      expect(registryAfter.libraries[`${libName}:${commit}`].platforms).toEqual(['macOS']);
      expect(registryAfter.libraries[`${libName}:${commit}`].unavailablePlatforms).toEqual(['wasm']);
      expect(registryAfter.stores[`${libName}:${commit}:_shared`]).toBeDefined();
      expect(registryAfter.stores[`${libName}:${commit}:macOS`]).toBeDefined();
    });

    it('should remove stale empty local directory when unavailable platform is skipped', async () => {
      env = await createTestEnv();

      const libName = 'libPixCookStaleEmpty';
      const commit = '89f579fd342937514121b03423d435072436d4f7';
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const configPath = path.join(env.homeDir, 'config.json');
      const cfg = JSON.parse(await fs.readFile(configPath, 'utf-8')) as Record<string, unknown>;
      cfg.unverifiedLocalStrategy = 'download';
      await fs.writeFile(configPath, JSON.stringify(cfg, null, 2), 'utf-8');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          repos: {
            common: [],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep-inner.json'),
        JSON.stringify({
          version: '1.0.0',
          repos: {
            common: [
              {
                url: `https://github.com/test/${libName}.git`,
                commit,
                branch: 'evoto_instant/cloud/feature710-instant',
                dir: libName,
                sparse: {
                  android: ['android'],
                  common: ['dependencies', 'resources'],
                },
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      const localPath = path.join(thirdPartyDir, libName);
      await fs.mkdir(localPath, { recursive: true });

      const registryBefore = await loadRegistry(env);
      registryBefore.libraries[`${libName}:${commit}`] = {
        libName,
        commit,
        branch: 'main',
        url: `https://github.com/test/${libName}.git`,
        platforms: [],
        size: 0,
        isGeneral: false,
        referencedBy: [],
        unavailablePlatforms: ['android'],
        createdAt: new Date().toISOString(),
        lastAccess: new Date().toISOString(),
      };
      await saveRegistry(env, registryBefore);

      await runCommand(
        'link',
        { platform: ['android'], yes: true, download: true, config: ['inner'] },
        env,
        env.projectDir
      );

      await expect(fs.access(localPath)).rejects.toThrow();
    });

    it('should keep non-empty local directory when unavailable platform is skipped', async () => {
      env = await createTestEnv();

      const libName = 'libPixCookLocalWork';
      const commit = '89f579fd342937514121b03423d435072436d4f7';
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      const configPath = path.join(env.homeDir, 'config.json');
      const cfg = JSON.parse(await fs.readFile(configPath, 'utf-8')) as Record<string, unknown>;
      cfg.unverifiedLocalStrategy = 'download';
      await fs.writeFile(configPath, JSON.stringify(cfg, null, 2), 'utf-8');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          repos: {
            common: [],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep-inner.json'),
        JSON.stringify({
          version: '1.0.0',
          repos: {
            common: [
              {
                url: `https://github.com/test/${libName}.git`,
                commit,
                branch: 'evoto_instant/cloud/feature710-instant',
                dir: libName,
                sparse: {
                  android: ['android'],
                  common: ['dependencies', 'resources'],
                },
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      const localPath = path.join(thirdPartyDir, libName);
      await fs.mkdir(localPath, { recursive: true });
      await fs.writeFile(path.join(localPath, 'README.txt'), 'local work', 'utf-8');

      const registryBefore = await loadRegistry(env);
      registryBefore.libraries[`${libName}:${commit}`] = {
        libName,
        commit,
        branch: 'main',
        url: `https://github.com/test/${libName}.git`,
        platforms: [],
        size: 0,
        isGeneral: false,
        referencedBy: [],
        unavailablePlatforms: ['android'],
        createdAt: new Date().toISOString(),
        lastAccess: new Date().toISOString(),
      };
      await saveRegistry(env, registryBefore);

      await runCommand(
        'link',
        { platform: ['android'], yes: true, download: true, config: ['inner'] },
        env,
        env.projectDir
      );

      await expect(fs.access(path.join(localPath, 'README.txt'))).resolves.toBeUndefined();
    });

    it('should not create empty local directory for unavailable platform from selected inner config', async () => {
      env = await createTestEnv();

      const libName = 'libPixCookLike';
      const commit = '89f579fd342937514121b03423d435072436d4f7';
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep.json'),
        JSON.stringify({
          version: '1.0.0',
          repos: {
            common: [],
          },
        }, null, 2),
        'utf-8'
      );
      await fs.writeFile(
        path.join(thirdPartyDir, 'codepac-dep-inner.json'),
        JSON.stringify({
          version: '1.0.0',
          repos: {
            common: [
              {
                url: `https://github.com/test/${libName}.git`,
                commit,
                branch: 'evoto_instant/cloud/feature710-instant',
                dir: libName,
                sparse: {
                  android: ['android'],
                  common: ['dependencies', 'resources'],
                },
              },
            ],
          },
        }, null, 2),
        'utf-8'
      );

      const registryBefore = await loadRegistry(env);
      registryBefore.libraries[`${libName}:${commit}`] = {
        libName,
        commit,
        branch: 'evoto_instant/cloud/feature710-instant',
        url: `https://github.com/test/${libName}.git`,
        platforms: [],
        size: 0,
        isGeneral: false,
        referencedBy: [],
        unavailablePlatforms: ['android'],
        createdAt: new Date().toISOString(),
        lastAccess: new Date().toISOString(),
      };
      await saveRegistry(env, registryBefore);

      await runCommand(
        'link',
        { platform: ['android'], yes: true, download: true, config: ['inner'] },
        env,
        env.projectDir
      );

      const localPath = path.join(thirdPartyDir, libName);
      await expect(fs.access(localPath)).rejects.toThrow();

      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.projects[projectHash]?.dependencies ?? []).toHaveLength(0);
      expect(registryAfter.libraries[`${libName}:${commit}`].platforms).toEqual([]);
      expect(registryAfter.libraries[`${libName}:${commit}`].unavailablePlatforms).toEqual(['android']);
    });

    it('should handle RELINK when link points to wrong commit', async () => {
      env = await createTestEnv();

      const libName = 'libRelink';
      const oldCommit = 'oldcommit123456';
      const newCommit = 'newcommit123456';

      // Store 有两个版本
      await createMockStoreDataV2(env, {
        libName,
        commit: oldCommit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      await createMockStoreDataV2(env, {
        libName,
        commit: newCommit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      // 创建指向旧版本的链接结构
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.mkdir(localPath, { recursive: true });
      const oldTarget = path.join(env.storeDir, libName, oldCommit, 'macOS');
      await fs.symlink(oldTarget, path.join(localPath, 'macOS'));

      // 创建指向新版本的 codepac-dep.json
      await createTestProject(env, [
        {
          libName,
          commit: newCommit,
          createLocal: false,
        },
      ]);

      // 执行 link 命令
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 验证链接指向新版本
      const newTarget = path.join(env.storeDir, libName, newCommit, 'macOS');
      await verifySymlink(path.join(localPath, 'macOS'), newTarget);
    });

    it('项目切换 Store 版本时移除旧引用且不输出错误信息', async () => {
      env = await createTestEnv();
      const libName = 'libVersionSwitchWithoutError';
      const oldCommit = 'oldversionswitch12345678901234567890';
      const newCommit = 'newversionswitch12345678901234567890';
      await createMockStoreDataV2(env, {
        libName,
        commit: oldCommit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createMockStoreDataV2(env, {
        libName,
        commit: newCommit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createTestProject(env, [{ libName, commit: oldCommit, createLocal: false }]);
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      await createTestProject(env, [{ libName, commit: newCommit, createLocal: false }]);
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      expect(errorSpy).not.toHaveBeenCalled();
      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.projects[projectHash].dependencies).toContainEqual(
        expect.objectContaining({ libName, commit: newCommit, platform: 'macOS' })
      );
      expect(registryAfter.stores[`${libName}:${oldCommit}:macOS`].usedBy).toEqual([]);
      expect(registryAfter.stores[`${libName}:${newCommit}:macOS`].usedBy).toContain(projectHash);
    });

    it('General 项目切换 Store 版本时移除旧引用且不输出错误信息', async () => {
      env = await createTestEnv();
      const libName = 'libGeneralVersionSwitchWithoutError';
      const oldCommit = '1111111111111111111111111111111111111111';
      const newCommit = '2222222222222222222222222222222222222222';
      await createMockGeneralStoreData(env, libName, oldCommit, { registerInRegistry: true });
      await createMockGeneralStoreData(env, libName, newCommit, { registerInRegistry: true });
      await createTestProject(env, [{ libName, commit: oldCommit, createLocal: false }]);
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      await createTestProject(env, [{ libName, commit: newCommit, createLocal: false }]);
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      expect(errorSpy).not.toHaveBeenCalled();
      const registryAfter = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registryAfter.projects[projectHash].dependencies).toContainEqual(
        expect.objectContaining({ libName, commit: newCommit, platform: 'general' })
      );
      expect(registryAfter.stores[`${libName}:${oldCommit}:general`].usedBy).toEqual([]);
      expect(registryAfter.stores[`${libName}:${newCommit}:general`].usedBy).toContain(projectHash);
    });

    it.each([
      { code: 'EACCES', exitCode: EXIT_CODES.NOPERM, classification: 'permission-error' },
      { code: 'EPERM', exitCode: EXIT_CODES.NOPERM, classification: 'permission-error' },
      { code: 'EIO', exitCode: EXIT_CODES.IOERR, classification: 'io-error' },
      { code: undefined, exitCode: EXIT_CODES.SOFTWARE, classification: 'program-error' },
    ])(
      '平台历史引用核对发生 $classification 时停止提交并保留旧引用',
      async ({ code, exitCode, classification }) => {
        env = await createTestEnv();
        const libName = `libPlatformReferenceFailure${classification}`;
        const commit = '3333333333333333333333333333333333333333';
        await createMockStoreDataV2(env, {
          libName,
          commit,
          platforms: ['macOS'],
          referencedBy: [],
        });
        const configPath = await createTestProject(env, [{
          libName,
          commit,
          createLocal: false,
        }]);
        await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
        const registryBefore = await loadRegistry(env);
        await fs.writeFile(configPath, JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
        }));

        const localPlatformPath = path.join(env.projectDir, '3rdparty', libName, 'macOS');
        const originalReadlink = fs.readlink.bind(fs);
        vi.spyOn(fs, 'readlink').mockImplementation(async (target, options) => {
          if (String(target) === localPlatformPath) {
            const failure = new Error(`simulated ${classification}`) as NodeJS.ErrnoException;
            if (code) failure.code = code;
            throw failure;
          }
          return originalReadlink(target, options as never) as never;
        });
        const errorSpy = vi.spyOn(logger, 'error');
        const debugSpy = vi.spyOn(logger, 'debug');

        const failure = await runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        ).catch((err: unknown) => err);

        expect(failure).toMatchObject({ exitCode });
        expect(errorSpy).not.toHaveBeenCalled();
        expect(await loadRegistry(env)).toEqual(registryBefore);
        expect(getRegistry().getRaw()).toEqual(registryBefore);
        expect(debugSpy.mock.calls.some(([message]) =>
          String(message).includes('真实平台核对未通过') &&
          String(message).includes(`classification=${classification}`) &&
          String(message).includes(`code=${code ?? 'none'}`) &&
          String(message).includes('action=propagate-and-stop')
        )).toBe(true);
      }
    );

    it.each([
      { code: 'EACCES', exitCode: EXIT_CODES.NOPERM, classification: 'permission-error' },
      { code: 'EPERM', exitCode: EXIT_CODES.NOPERM, classification: 'permission-error' },
      { code: 'EIO', exitCode: EXIT_CODES.IOERR, classification: 'io-error' },
      { code: undefined, exitCode: EXIT_CODES.SOFTWARE, classification: 'program-error' },
    ])(
      'General 历史引用核对发生 $classification 时停止提交并保留旧引用',
      async ({ code, exitCode, classification }) => {
        env = await createTestEnv();
        const libName = `libGeneralReferenceFailure${classification}`;
        const commit = '4444444444444444444444444444444444444444';
        await createMockGeneralStoreData(env, libName, commit, { registerInRegistry: true });
        const configPath = await createTestProject(env, [{
          libName,
          commit,
          createLocal: false,
        }]);
        await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
        const registryBefore = await loadRegistry(env);
        await fs.writeFile(configPath, JSON.stringify({
          version: '1.0.0',
          vars: {},
          repos: { common: [] },
        }));

        const markerPath = path.join(
          env.projectDir,
          '3rdparty',
          libName,
          '.tanmi-dock-materialized.json'
        );
        const originalReadFile = fs.readFile.bind(fs);
        vi.spyOn(fs, 'readFile').mockImplementation(async (target, options) => {
          if (String(target) === markerPath) {
            const failure = new Error(`simulated ${classification}`) as NodeJS.ErrnoException;
            if (code) failure.code = code;
            throw failure;
          }
          return originalReadFile(target, options as never) as never;
        });
        const errorSpy = vi.spyOn(logger, 'error');
        const debugSpy = vi.spyOn(logger, 'debug');

        const failure = await runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        ).catch((err: unknown) => err);

        expect(failure).toMatchObject({ exitCode });
        expect(errorSpy).not.toHaveBeenCalled();
        expect(await loadRegistry(env)).toEqual(registryBefore);
        expect(getRegistry().getRaw()).toEqual(registryBefore);
        expect(debugSpy.mock.calls.some(([message]) =>
          String(message).includes('General 链接核对异常') &&
          String(message).includes(`classification=${classification}`) &&
          String(message).includes(`code=${code ?? 'none'}`) &&
          String(message).includes(`finalExitCode=${exitCode}`) &&
          String(message).includes('action=propagate-and-stop')
        )).toBe(true);
      }
    );

    it('命令入口只输出一次 General 历史引用核对的最终错误', async () => {
      env = await createTestEnv();
      const libName = 'libGeneralReferenceEntryFailure';
      const commit = '5555555555555555555555555555555555555555';
      await createMockGeneralStoreData(env, libName, commit, { registerInRegistry: true });
      const configPath = await createTestProject(env, [{
        libName,
        commit,
        createLocal: false,
      }]);
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
      await fs.writeFile(configPath, JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: { common: [] },
      }));

      const markerPath = path.join(
        env.projectDir,
        '3rdparty',
        libName,
        '.tanmi-dock-materialized.json'
      );
      const originalReadFile = fs.readFile.bind(fs);
      vi.spyOn(fs, 'readFile').mockImplementation(async (target, options) => {
        if (String(target) === markerPath) {
          throw Object.assign(new Error('simulated command entry permission failure'), {
            code: 'EACCES',
          });
        }
        return originalReadFile(target, options as never) as never;
      });
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const previousExitCode = process.exitCode;
      process.exitCode = undefined;
      try {
        await createLinkCommand().parseAsync(
          [env.projectDir, '-p', 'mac'],
          { from: 'user' }
        );
        expect(process.exitCode).toBe(EXIT_CODES.NOPERM);
        expect(errorSpy).toHaveBeenCalledOnce();
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('simulated command entry permission failure')
        );
      } finally {
        process.exitCode = previousExitCode;
      }
    });

    it('should backfill library metadata when relink repairs wrong commit link', async () => {
      env = await createTestEnv();

      const libName = 'libRelinkBackfill';
      const oldCommit = 'oldrelinkback123';
      const newCommit = 'newrelinkback123';

      await createMockStoreDataV2(env, {
        libName,
        commit: oldCommit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      await createMockStoreDataV2(env, {
        libName,
        commit: newCommit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      const registryBefore = await loadRegistry(env);
      delete registryBefore.libraries[`${libName}:${newCommit}`];
      await saveRegistry(env, registryBefore);

      const localPath = path.join(env.projectDir, '3rdparty', libName);
      await fs.mkdir(localPath, { recursive: true });
      await fs.symlink(
        path.join(env.storeDir, libName, oldCommit, 'macOS'),
        path.join(localPath, 'macOS')
      );

      await createTestProject(env, [
        {
          libName,
          commit: newCommit,
          createLocal: false,
        },
      ]);

      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const registryAfter = await loadRegistry(env);
      expect(registryAfter.libraries[`${libName}:${newCommit}`]).toBeDefined();
      expect(registryAfter.libraries[`${libName}:${newCommit}`].platforms).toContain('macOS');
    });
  });

  describe('Store 导入事务集成', () => {
    it('普通依赖下载失败时终止链接并回滚项目登记', async () => {
      env = await createTestEnv();
      const libName = 'libNormalDownloadFailure';
      const commit = 'normaldownloadfailure123456789012345678';
      await createTestProject(env, [{ libName, commit, createLocal: false }]);
      const failure = new Error('simulated network failure');
      vi.spyOn(codepac, 'downloadToTemp').mockRejectedValueOnce(failure);

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: true },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      const registryData = await loadRegistry(env);
      expect(registryData.projects).toEqual({});
      expect(registryData.libraries[`${libName}:${commit}`]).toBeUndefined();
      await expect(
        fs.access(path.join(env.projectDir, '3rdparty', libName))
      ).rejects.toThrow();
    });

    it('本地导入失败时停止已启动的进度显示', async () => {
      env = await createTestEnv();
      const libName = 'libImportProgressFailure';
      const commit = 'importprogressfailure123456789012345';
      await createTestProject(env, [
        { libName, commit, createLocal: true, localPlatforms: ['macOS'] },
      ]);
      vi.spyOn(StoreImportService.prototype, 'importLibrary').mockImplementationOnce(
        async (options) => {
          options.onProgress?.(1, 1, 'macOS');
          throw new Error('simulated Store import failure after progress');
        }
      );
      const startSpy = vi.spyOn(ProgressTracker.prototype, 'start');
      const stopSpy = vi.spyOn(ProgressTracker.prototype, 'stop');

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledTimes(1);
    });

    it('项目缓存同步失败后保留合法无引用缓存且没有孤立库', async () => {
      env = await createTestEnv();
      const libName = 'libImportedBeforeProjectFailure';
      const commit = 'importedbeforeprojectfailure1234567890';
      await createTestProject(env, [
        { libName, commit, createLocal: true, localPlatforms: ['macOS'] },
      ]);
      const localPath = path.join(env.projectDir, '3rdparty', libName);
      const invalidCacheTarget = path.join(
        env.projectDir,
        '3rdparty',
        '.cache',
        'codepac-dep.json'
      );
      await fs.mkdir(invalidCacheTarget, { recursive: true });

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      await expect(fs.readFile(path.join(localPath, 'macOS', 'lib.a'), 'utf-8')).resolves.toBe(
        'Local library for macOS'
      );
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'macOS', 'lib.a'), 'utf-8')
      ).resolves.toBe('Local library for macOS');
      const registryData = await loadRegistry(env);
      expect(registryData.projects).toEqual({});
      expect(registryData.stores[`${libName}:${commit}:macOS`]).toMatchObject({ usedBy: [] });
      expect(registryData.libraries[`${libName}:${commit}`]).toMatchObject({
        platforms: ['macOS'],
        referencedBy: [],
      });

      resetRegistry();
      const { coordinateCheckCollection } = await import('../../src/core/check/coordinator.js');
      const checkResult = await coordinateCheckCollection({ integrity: true, readOnly: true });
      expect(checkResult.integrity.orphanLibraries).toEqual([]);
      expect(checkResult.summary.spaceIssues).toBe(0);
      resetRegistry();
    });

    it('新下载缓存在项目缓存同步失败后保留且健康检查一致', async () => {
      env = await createTestEnv();
      const libName = 'libDownloadedBeforeProjectFailure';
      const commit = 'downloadedbeforeprojectfailure12345678';
      await createTestProject(env, [{ libName, commit, createLocal: false }]);
      const invalidCacheTarget = path.join(
        env.projectDir,
        '3rdparty',
        '.cache',
        'codepac-dep.json'
      );
      await fs.mkdir(invalidCacheTarget, { recursive: true });
      let downloadTempDir = '';
      vi.spyOn(codepac, 'downloadToTemp').mockImplementation(async () => {
        downloadTempDir = await fs.mkdtemp(path.join(env!.tempDir, 'new-download-'));
        const libDir = path.join(downloadTempDir, libName);
        await fs.mkdir(path.join(libDir, 'macOS'), { recursive: true });
        await fs.writeFile(path.join(libDir, 'macOS', 'lib.a'), 'downloaded cache', 'utf-8');
        return {
          tempDir: downloadTempDir,
          libDir,
          allPlatformDirs: ['macOS'],
          platformDirs: ['macOS'],
          sharedFiles: [],
          cleanedPlatforms: [],
        };
      });

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: true },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      await expect(
        fs.access(path.join(env.projectDir, '3rdparty', libName))
      ).rejects.toThrow();
      await expect(fs.access(downloadTempDir)).rejects.toThrow();
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'macOS', 'lib.a'), 'utf-8')
      ).resolves.toBe('downloaded cache');
      const registryData = await loadRegistry(env);
      expect(registryData.projects).toEqual({});
      expect(registryData.stores[`${libName}:${commit}:macOS`]).toMatchObject({ usedBy: [] });
      expect(registryData.libraries[`${libName}:${commit}`]).toMatchObject({
        platforms: ['macOS'],
        referencedBy: [],
      });

      resetRegistry();
      const { coordinateCheckCollection } = await import('../../src/core/check/coordinator.js');
      const checkResult = await coordinateCheckCollection({ integrity: true, readOnly: true });
      expect(checkResult.integrity.orphanLibraries).toEqual([]);
      expect(checkResult.summary.spaceIssues).toBe(0);
      resetRegistry();
    });

    it('补充平台后项目失败时保留原平台和新平台的无引用登记', async () => {
      env = await createTestEnv();
      const libName = 'libSupplementBeforeProjectFailure';
      const commit = 'abababababababababababababababababababab';
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      const storeGitPath = path.join(env.storeDir, libName, commit, '_shared', '.git');
      await fs.mkdir(storeGitPath, { recursive: true });
      await fs.writeFile(path.join(storeGitPath, 'commit_hash'), commit);
      await fs.writeFile(path.join(storeGitPath, 'config'), 'platform=macOS');
      const registryWithGitMetadata = await loadRegistry(env);
      Object.assign(
        registryWithGitMetadata.stores[`${libName}:${commit}:_shared`],
        await getDirectoryIntegrity(path.dirname(storeGitPath))
      );
      await saveRegistry(env, registryWithGitMetadata);
      await createTestProject(env, [{ libName, commit, createLocal: false }]);
      const invalidCacheTarget = path.join(
        env.projectDir,
        '3rdparty',
        '.cache',
        'codepac-dep.json'
      );
      await fs.mkdir(invalidCacheTarget, { recursive: true });
      let downloadTempDir = '';
      vi.spyOn(codepac, 'downloadToTemp').mockImplementation(async () => {
        downloadTempDir = await fs.mkdtemp(path.join(env!.tempDir, 'supplement-download-'));
        const libDir = path.join(downloadTempDir, libName);
        await fs.mkdir(path.join(libDir, 'iOS'), { recursive: true });
        await fs.writeFile(path.join(libDir, 'iOS', 'lib.a'), 'iOS cache', 'utf-8');
        await fs.mkdir(path.join(libDir, '.git'), { recursive: true });
        await fs.writeFile(path.join(libDir, '.git', 'commit_hash'), commit);
        await fs.writeFile(path.join(libDir, '.git', 'config'), 'platform=iOS');
        return {
          tempDir: downloadTempDir,
          libDir,
          allPlatformDirs: ['iOS'],
          platformDirs: ['iOS'],
          sharedFiles: ['.git'],
          cleanedPlatforms: [],
        };
      });

      await expect(
        runCommand(
          'link',
          { platform: ['macOS', 'iOS'], yes: true, download: true },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      await expect(
        fs.access(path.join(env.storeDir, libName, commit, 'macOS'))
      ).resolves.toBeUndefined();
      await expect(
        fs.readFile(path.join(env.storeDir, libName, commit, 'iOS', 'lib.a'), 'utf-8')
      ).resolves.toBe('iOS cache');
      await expect(fs.readFile(path.join(storeGitPath, 'config'), 'utf-8')).resolves.toBe(
        'platform=macOS'
      );
      await expect(fs.access(downloadTempDir)).rejects.toThrow();
      const registryData = await loadRegistry(env);
      expect(registryData.projects).toEqual({});
      expect(registryData.stores[`${libName}:${commit}:macOS`].usedBy).toEqual([]);
      expect(registryData.stores[`${libName}:${commit}:iOS`].usedBy).toEqual([]);
      expect(registryData.libraries[`${libName}:${commit}`].platforms).toEqual(
        expect.arrayContaining(['macOS', 'iOS'])
      );
    });

    it('并行导入出现致命错误时等待其他任务结束后再回滚项目', async () => {
      env = await createTestEnv();
      const failingLib = 'libParallelFatal';
      const delayedLib = 'libParallelDelayed';
      const failingCommit = 'parallelfatal1234567890123456789012';
      const delayedCommit = 'paralleldelayed12345678901234567890';
      await createTestProject(env, [
        { libName: failingLib, commit: failingCommit, createLocal: false },
        { libName: delayedLib, commit: delayedCommit, createLocal: false },
      ]);
      const tempDirs: string[] = [];
      vi.spyOn(codepac, 'downloadToTemp').mockImplementation(async (options) => {
        const tempDir = await fs.mkdtemp(path.join(env!.tempDir, 'parallel-download-'));
        tempDirs.push(tempDir);
        const libDir = path.join(tempDir, options.libName);
        await fs.mkdir(path.join(libDir, 'macOS'), { recursive: true });
        await fs.writeFile(
          path.join(libDir, 'macOS', 'lib.a'),
          `${options.libName} cache`,
          'utf-8'
        );
        return {
          tempDir,
          libDir,
          allPlatformDirs: ['macOS'],
          platformDirs: ['macOS'],
          sharedFiles: [],
          cleanedPlatforms: [],
        };
      });
      const originalImport = StoreImportService.prototype.importLibrary;
      let delayedCompleted = false;
      vi.spyOn(StoreImportService.prototype, 'importLibrary').mockImplementation(async function (options) {
        if (options.libName === delayedLib) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const result = await originalImport.call(this, options);
          delayedCompleted = true;
          return result;
        }
        const result = await originalImport.call(this, options);
        if (options.libName === failingLib) {
          throw new Error('simulated post-import failure');
        }
        return result;
      });
      const originalRollback = Transaction.prototype.rollback;
      let rollbackObservedDelayedCompletion = false;
      vi.spyOn(Transaction.prototype, 'rollback').mockImplementation(async function () {
        rollbackObservedDelayedCompletion = delayedCompleted;
        return originalRollback.call(this);
      });

      await expect(
        runCommand(
          'link',
          { platform: ['macOS'], yes: true, download: true },
          env,
          env.projectDir
        )
      ).rejects.toBeInstanceOf(CommandFailure);

      expect(rollbackObservedDelayedCompletion).toBe(true);
      await Promise.all(tempDirs.map((tempDir) => expect(fs.access(tempDir)).rejects.toThrow()));
      const registryData = await loadRegistry(env);
      expect(registryData.projects).toEqual({});
      for (const [libName, commit] of [
        [failingLib, failingCommit],
        [delayedLib, delayedCommit],
      ]) {
        expect(registryData.stores[`${libName}:${commit}:macOS`]).toMatchObject({ usedBy: [] });
        expect(registryData.libraries[`${libName}:${commit}`]).toBeDefined();
      }
    });
  });
});
