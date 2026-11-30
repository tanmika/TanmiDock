import fs from 'fs/promises';
import path from 'path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  createTestEnv,
  createMockStoreDataV2,
  createMockGeneralStoreData,
  createMockProjectData,
  loadRegistry,
  saveRegistry,
  hashPath,
  runCommand,
  verifyDirectoryDeleted,
} from './setup.js';
import { createManagedGeneralProjectDirectory } from '../../src/core/store-write-protection.js';
import { CleanupExecutor, SpaceService } from '../../src/core/space/service.js';
import {
  deriveLibraryInfoFromStores,
  getRegistry,
  resetRegistry,
} from '../../src/core/registry.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';
import * as logger from '../../src/utils/logger.js';
import RegistryManager from '../../src/core/registry.js';
import { createResetCommand } from '../../src/commands/reset.js';
import { isGlobalLocked } from '../../src/utils/global-lock.js';
import { Transaction } from '../../src/core/transaction.js';
import { CleanupJournal } from '../../src/core/space/cleanup-journal.js';

function registerCurrentStoreReferences(
  registry: Awaited<ReturnType<typeof loadRegistry>>,
  libName: string,
  commit: string,
  projectHashes: string[]
): void {
  const libraryKey = `${libName}:${commit}`;
  const currentLibrary = registry.libraries[libraryKey];
  if (!currentLibrary) throw new Error(`测试夹具缺少 LibraryInfo: ${libraryKey}`);

  const commitStores = Object.values(registry.stores).filter(
    (entry) => entry.libName === libName && entry.commit === commit
  );
  for (const entry of commitStores) {
    entry.usedBy = [...projectHashes];
    delete entry.unlinkedAt;
  }

  const derivedLibrary = deriveLibraryInfoFromStores(
    commitStores,
    { ...currentLibrary, referencedBy: [] },
    { ...currentLibrary, referencedBy: [] }
  );
  if (!derivedLibrary) throw new Error(`测试夹具无法推导 LibraryInfo: ${libraryKey}`);
  registry.libraries[libraryKey] = derivedLibrary;
}

async function registerResetProjectLinks(
  env: Awaited<ReturnType<typeof createTestEnv>>,
  libName: string,
  commit: string,
  projectDirs: string[]
): Promise<{ registryPath: string; storePath: string; localPaths: string[] }> {
  await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS'] });
  const storePath = path.join(env.storeDir, libName, commit, 'macOS');
  const registry = await loadRegistry(env);
  const projectHashes: string[] = [];
  const localPaths: string[] = [];

  for (const projectDir of projectDirs) {
    const localPath = path.join(projectDir, '3rdparty', libName);
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    await fs.symlink(storePath, localPath);
    const projectHash = hashPath(projectDir);
    projectHashes.push(projectHash);
    localPaths.push(localPath);
    registry.projects[projectHash] = {
      path: projectDir,
      configPath: 'codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [
        {
          libName,
          commit,
          platform: 'macOS',
          linkedPath: path.join('3rdparty', libName),
        },
      ],
    };
  }
  registerCurrentStoreReferences(registry, libName, commit, projectHashes);
  await saveRegistry(env, registry);
  return {
    registryPath: path.join(env.homeDir, 'registry.json'),
    storePath,
    localPaths,
  };
}

describe('tc025 reset command', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop();
      if (cleanup) {
        await cleanup();
      }
    }
  });

  it('命令入口在锁内失败时只输出一次最终错误并释放全局锁', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    process.env.TANMI_DOCK_HOME = env.homeDir;
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await createResetCommand().parseAsync(['libResetBoundary', 'commit-boundary', '--global'], {
        from: 'user',
      });

      expect(errorSpy).toHaveBeenCalledOnce();
      expect(errorSpy).toHaveBeenCalledWith('`-g` 与 `<commit>` 不能同时使用');
      expect(process.exitCode).toBe(EXIT_CODES.MISUSE);
      await expect(isGlobalLocked()).resolves.toBe(false);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('命令入口在未初始化时设置 NOT_INITIALIZED 且不终止进程', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    await fs.rm(path.join(env.homeDir, 'config.json'));
    const exitSpy = vi.spyOn(process, 'exit');
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await createResetCommand().parseAsync(['libResetUninitialized'], { from: 'user' });

      expect(exitSpy).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(EXIT_CODES.NOT_INITIALIZED);
      await expect(isGlobalLocked()).resolves.toBe(false);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('should preserve Registry and Store when project link cleanup fails', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const libName = 'libResetCleanupFailure';
    const commit = 'resetcleanupfailure12345678901234567890';
    await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS'] });

    const storePlatformPath = path.join(env.storeDir, libName, commit, 'macOS');
    await createMockProjectData(env, [{ libName, linkedPath: storePlatformPath }]);
    const localPath = path.join(env.projectDir, '3rdparty', libName);
    const projectHash = hashPath(env.projectDir);
    const registry = await loadRegistry(env);
    registry.projects[projectHash] = {
      path: env.projectDir,
      configPath: 'codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [
        {
          libName,
          commit,
          platform: 'macOS',
          linkedPath: path.join('3rdparty', libName),
        },
      ],
    };
    registerCurrentStoreReferences(registry, libName, commit, [projectHash]);
    await saveRegistry(env, registry);

    const registryPath = path.join(env.homeDir, 'registry.json');
    const registryBefore = await fs.readFile(registryPath, 'utf-8');
    const storeFile = path.join(storePlatformPath, 'lib.a');
    const storeContentBefore = await fs.readFile(storeFile, 'utf-8');
    const createExecutorSpy = vi.spyOn(SpaceService.prototype, 'createCleanupExecutor');
    const debugSpy = vi.spyOn(logger, 'debug');
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (String(source) === localPath) {
        throw Object.assign(new Error('simulated project link cleanup failure'), {
          code: 'EACCES',
        });
      }
      return realRename(source, destination);
    });

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(CommandFailure);
    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    expect(createExecutorSpy).toHaveBeenCalledOnce();
    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readFile(storeFile, 'utf-8')).resolves.toBe(storeContentBefore);
    expect(await fs.readlink(localPath)).toBe(storePlatformPath);
    expect(
      debugSpy.mock.calls.some(
        ([message]) =>
          String(message).includes('rollback=completed') &&
          String(message).includes('registryState=restored-on-disk+memory-restored') &&
          String(message).includes('storeState=plan-discarded-after-rollback')
      )
    ).toBe(true);
  });

  it('should remove a managed dangling link when its Store platform is already missing', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetDanglingManagedLink';
    const commit = 'resetdanglingmanagedlink1234567890123456';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const projectHash = hashPath(env.projectDir);

    await fs.rm(setup.storePath, { recursive: true, force: true });
    expect((await fs.lstat(setup.localPaths[0])).isSymbolicLink()).toBe(true);
    await expect(fs.realpath(setup.localPaths[0])).rejects.toMatchObject({ code: 'ENOENT' });

    await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    );

    await expect(fs.lstat(setup.localPaths[0])).rejects.toMatchObject({ code: 'ENOENT' });
    const registryAfter = await loadRegistry(env);
    expect(registryAfter.projects[projectHash]?.dependencies).toEqual([]);
    expect(registryAfter.stores[`${libName}:${commit}:macOS`]).toBeUndefined();
    expect(registryAfter.libraries[`${libName}:${commit}`]).toBeUndefined();
  });

  it('should roll back before project changes when the Store cleanup journal cannot be created', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetCleanupJournalFailure';
    const commit = 'resetcleanupjournalfailure12345678901234';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const registryBefore = await fs.readFile(setup.registryPath, 'utf-8');
    vi.spyOn(CleanupJournal, 'create').mockRejectedValueOnce(
      new Error('simulated cleanup journal creation failure')
    );

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    await expect(fs.readFile(setup.registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readlink(setup.localPaths[0])).resolves.toBe(setup.storePath);
    await expect(fs.access(setup.storePath)).resolves.toBeUndefined();
  });

  it('should restore every project when the second project path fails', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetSecondProjectFailure';
    const commit = 'resetsecondprojectfailure123456789012345';
    const secondProject = path.join(env.tempDir, 'second-project');
    await fs.mkdir(secondProject, { recursive: true });
    const setup = await registerResetProjectLinks(env, libName, commit, [
      env.projectDir,
      secondProject,
    ]);
    const registryBefore = await fs.readFile(setup.registryPath, 'utf-8');
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (String(source) === setup.localPaths[1]) {
        throw Object.assign(new Error('simulated second project failure'), { code: 'EIO' });
      }
      return realRename(source, destination);
    });

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    await expect(fs.readFile(setup.registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readlink(setup.localPaths[0])).resolves.toBe(setup.storePath);
    await expect(fs.readlink(setup.localPaths[1])).resolves.toBe(setup.storePath);
    await expect(fs.access(setup.storePath)).resolves.toBeUndefined();
  });

  it('should restore project paths and Registry memory when Registry save fails', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetRegistryFailure';
    const commit = 'resetregistryfailure12345678901234567890';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const registryBefore = await fs.readFile(setup.registryPath, 'utf-8');
    vi.spyOn(RegistryManager.prototype, 'save').mockRejectedValueOnce(
      new Error('simulated reset Registry save failure')
    );

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    await expect(fs.readFile(setup.registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readlink(setup.localPaths[0])).resolves.toBe(setup.storePath);
    const inMemory = getRegistry();
    expect(inMemory.getProject(hashPath(env.projectDir))?.dependencies).toHaveLength(1);
  });

  it('should stop before current changes when historical cleanup recovery fails', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetHistoricalCleanupFailure';
    const commit = 'resethistoricalcleanupfailure12345678901';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const registryBefore = await fs.readFile(setup.registryPath, 'utf-8');
    const journalDir = path.join(env.homeDir, 'space-cleanups');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(path.join(journalDir, 'broken.json'), '{broken', 'utf-8');

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    await expect(fs.readFile(setup.registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readlink(setup.localPaths[0])).resolves.toBe(setup.storePath);
    await expect(fs.access(setup.storePath)).resolves.toBeUndefined();
    await expect(fs.access(path.join(journalDir, 'broken.json'))).resolves.toBeUndefined();
  });

  it('should stop before the project transaction when the Store cleanup plan is incomplete', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetIncompletePlan';
    const commit = 'resetincompleteplan123456789012345678901';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const registryBefore = await fs.readFile(setup.registryPath, 'utf-8');
    const storeFile = path.join(setup.storePath, 'lib.a');
    const storeBefore = await fs.readFile(storeFile, 'utf-8');
    const originalBuildCleanupPlan = SpaceService.prototype.buildCleanupPlan;
    vi.spyOn(SpaceService.prototype, 'buildCleanupPlan').mockImplementation(async function (request) {
      const plan = await originalBuildCleanupPlan.call(this, request);
      return { ...plan, groups: [], warnings: ['simulated incomplete cleanup plan'] };
    });
    const transactionSpy = vi.spyOn(Transaction, 'start');
    const warnSpy = vi.spyOn(logger, 'warn');

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    expect(transactionSpy).not.toHaveBeenCalled();
    expect(
      warnSpy.mock.calls.some(([message]) =>
        String(message).includes('simulated incomplete cleanup plan')
      )
    ).toBe(true);
    await expect(fs.readFile(setup.registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readFile(storeFile, 'utf-8')).resolves.toBe(storeBefore);
    await expect(fs.readlink(setup.localPaths[0])).resolves.toBe(setup.storePath);
  });

  it('should preserve a top-level link to a user directory and stop before transaction start', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetUserLink';
    const commit = 'resetuserlink1234567890123456789012345';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const userDirectory = path.join(env.tempDir, 'user-owned-library');
    await fs.mkdir(userDirectory, { recursive: true });
    await fs.writeFile(path.join(userDirectory, 'keep.txt'), 'keep', 'utf-8');
    await fs.rm(setup.localPaths[0], { recursive: true, force: true });
    await fs.symlink(userDirectory, setup.localPaths[0]);
    const registryBefore = await fs.readFile(setup.registryPath, 'utf-8');
    const transactionSpy = vi.spyOn(Transaction, 'start');

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    expect(transactionSpy).not.toHaveBeenCalled();
    await expect(fs.readFile(setup.registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readlink(setup.localPaths[0])).resolves.toBe(userDirectory);
    await expect(fs.readFile(path.join(userDirectory, 'keep.txt'), 'utf-8')).resolves.toBe('keep');
    await expect(fs.access(setup.storePath)).resolves.toBeUndefined();
  });

  it('should remove managed platform links while preserving project files and unmanaged links', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetManagedPlatforms';
    const commit = 'resetmanagedplatforms123456789012345678';
    await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS', 'iOS'] });
    const projectHash = hashPath(env.projectDir);
    const localPath = path.join(env.projectDir, '3rdparty', libName);
    await fs.mkdir(path.join(localPath, '.cache'), { recursive: true });
    await fs.writeFile(path.join(localPath, 'project.cmake'), 'project file', 'utf-8');
    await fs.writeFile(path.join(localPath, '.cache', 'state'), 'cache', 'utf-8');
    await fs.symlink(path.join(env.storeDir, libName, commit, 'macOS'), path.join(localPath, 'macOS'));
    await fs.symlink(path.join(env.storeDir, libName, commit, 'iOS'), path.join(localPath, 'iOS'));
    const userDirectory = path.join(env.tempDir, 'user-shared');
    await fs.mkdir(userDirectory, { recursive: true });
    await fs.symlink(userDirectory, path.join(localPath, 'user-shared'));
    const registry = await loadRegistry(env);
    registry.projects[projectHash] = {
      path: env.projectDir,
      configPath: 'codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS', 'iOS'],
      dependencies: ['macOS', 'iOS'].map((platform) => ({
        libName,
        commit,
        platform,
        linkedPath: path.join('3rdparty', libName),
      })),
    };
    registry.libraries[`${libName}:${commit}`].referencedBy = [projectHash];
    registry.stores[`${libName}:${commit}:macOS`].usedBy = [projectHash];
    registry.stores[`${libName}:${commit}:iOS`].usedBy = [projectHash];
    await saveRegistry(env, registry);

    await runCommand('reset', { libName, commit, yes: true }, env, env.tempDir);

    await expect(fs.lstat(path.join(localPath, 'macOS'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.join(localPath, 'iOS'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(path.join(localPath, 'project.cmake'), 'utf-8')).resolves.toBe(
      'project file'
    );
    await expect(fs.readFile(path.join(localPath, '.cache', 'state'), 'utf-8')).resolves.toBe(
      'cache'
    );
    await expect(fs.readlink(path.join(localPath, 'user-shared'))).resolves.toBe(userDirectory);
    await expect(fs.access(path.join(env.storeDir, libName, commit))).rejects.toThrow();
    expect((await loadRegistry(env)).projects[projectHash]?.dependencies).toEqual([]);
  });

  it('should keep the committed project reset and recover a partial Store cleanup', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetPartialCleanup';
    const firstCommit = 'resetpartialcleanupfirst12345678901234567';
    const secondCommit = 'resetpartialcleanupsecond123456789012345';
    await createMockStoreDataV2(env, { libName, commit: firstCommit, platforms: ['macOS'] });
    await createMockStoreDataV2(env, { libName, commit: secondCommit, platforms: ['macOS'] });
    const firstStore = path.join(env.storeDir, libName, firstCommit, 'macOS');
    const secondStore = path.join(env.storeDir, libName, secondCommit, 'macOS');
    await createMockProjectData(env, [{ libName, linkedPath: firstStore }]);
    const secondLocal = path.join(env.projectDir, '3rdparty', `${libName}-second`);
    await fs.symlink(secondStore, secondLocal);
    const projectHash = hashPath(env.projectDir);
    const registry = await loadRegistry(env);
    registry.projects[projectHash] = {
      path: env.projectDir,
      configPath: 'codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [
        {
          libName,
          commit: firstCommit,
          platform: 'macOS',
          linkedPath: path.join('3rdparty', libName),
        },
        {
          libName,
          commit: secondCommit,
          platform: 'macOS',
          linkedPath: path.join('3rdparty', `${libName}-second`),
        },
      ],
    };
    registry.stores[`${libName}:${firstCommit}:macOS`].usedBy = [projectHash];
    registry.stores[`${libName}:${secondCommit}:macOS`].usedBy = [projectHash];
    registry.libraries[`${libName}:${firstCommit}`].referencedBy = [projectHash];
    registry.libraries[`${libName}:${secondCommit}`].referencedBy = [projectHash];
    await saveRegistry(env, registry);

    const secondCommitPath = path.join(env.storeDir, libName, secondCommit);
    const debugSpy = vi.spyOn(logger, 'debug');
    const realRm = fs.rm.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === secondCommitPath) {
        throw Object.assign(new Error('simulated second Store group failure'), { code: 'EIO' });
      }
      return realRm(target, options);
    });

    const failure = await runCommand('reset', { libName, yes: true }, env, env.projectDir).catch(
      (err: unknown) => err
    );
    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    const committedRegistry = await loadRegistry(env);
    expect(committedRegistry.projects[projectHash]?.dependencies).toEqual([]);
    await expect(fs.lstat(path.join(env.projectDir, '3rdparty', libName))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.lstat(secondLocal)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(secondCommitPath)).resolves.toBeUndefined();
    expect(await fs.readdir(path.join(env.homeDir, 'space-cleanups'))).toHaveLength(1);
    expect(
      debugSpy.mock.calls.some(
        ([message]) =>
          String(message).includes('stage=store-cleanup') &&
          String(message).includes('projectTransaction=committed') &&
          String(message).includes('storeState=execution-interrupted-recovery-required')
      )
    ).toBe(true);

    rmSpy.mockRestore();
    await runCommand('reset', { libName, commit: secondCommit, yes: true }, env, env.tempDir);
    await expect(fs.access(secondCommitPath)).rejects.toThrow();
    expect(await fs.readdir(path.join(env.homeDir, 'space-cleanups'))).toEqual([]);
  });

  it('should recover a persisted cleanup plan when execution stops after project commit', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetPreparedCleanupRecovery';
    const commit = 'resetpreparedcleanuprecovery123456789012';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const projectHash = hashPath(env.projectDir);
    const executeSpy = vi
      .spyOn(CleanupExecutor.prototype, 'executePrepared')
      .mockRejectedValueOnce(new Error('simulated stop before prepared cleanup execution'));

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    expect((await loadRegistry(env)).projects[projectHash]?.dependencies).toEqual([]);
    await expect(fs.lstat(setup.localPaths[0])).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(setup.storePath)).resolves.toBeUndefined();
    expect(await fs.readdir(path.join(env.homeDir, 'space-cleanups'))).toHaveLength(1);

    executeSpy.mockRestore();
    const activeRegistry = getRegistry();
    const recovered = await new CleanupExecutor(activeRegistry, env.storeDir).recoverPending();

    expect(recovered).toBe(1);
    await expect(fs.access(setup.storePath)).rejects.toThrow();
    expect(await fs.readdir(path.join(env.homeDir, 'space-cleanups'))).toEqual([]);
  });

  it('should stop before any project change when an unrelated owner still implicitly references the target', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetImplicitReference';
    const commit = 'resetimplicitreference123456789012345678';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const projectHash = hashPath(env.projectDir);
    const storeKey = `${libName}:${commit}:macOS`;
    const registry = await loadRegistry(env);
    registry.projects[projectHash].implicitStoreReferences = [
      {
        owner: {
          libName: 'libImplicitOwner',
          commit: 'implicitowner1234567890123456789012345',
          linkedPath: path.join('3rdparty', 'libImplicitOwner'),
        },
        storeKeys: [storeKey],
      },
    ];
    await saveRegistry(env, registry);
    resetRegistry();

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    expect((failure as Error).message).toContain('未修改项目');
    const registryAfter = await loadRegistry(env);
    expect(registryAfter.projects[projectHash]?.dependencies).toEqual(
      registry.projects[projectHash].dependencies
    );
    expect(registryAfter.projects[projectHash]?.implicitStoreReferences).toEqual(
      registry.projects[projectHash].implicitStoreReferences
    );
    expect(registryAfter.stores[storeKey]).toBeDefined();
    await expect(fs.access(setup.storePath)).resolves.toBeUndefined();
    await expect(fs.readlink(setup.localPaths[0])).resolves.toBe(setup.storePath);
    expect(await fs.readdir(path.join(env.homeDir, 'space-cleanups')).catch(() => [])).toEqual([]);
  });

  it('should finish a reset left half-done by an older version: leftover copies and orphaned implicit reference', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetResidual';
    const commit = 'resetresidual12345678901234567890123456';
    await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS'] });
    const storeCommitPath = path.join(env.storeDir, libName, commit);
    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    const ownerDependencies = path.join(thirdPartyDir, 'libResidualOwner', 'dependencies');
    const localPath = path.join(ownerDependencies, libName);
    await fs.mkdir(localPath, { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        repos: {},
        actions: { common: [{ command: 'codepac install --configdir libResidualOwner/dependencies' }] },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(ownerDependencies, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        repos: {
          common: [{ url: `https://github.com/test/${libName}.git`, commit, branch: 'main', dir: libName }],
        },
      }, null, 2),
      'utf-8'
    );
    // 旧版 reset 只删了平台链接，留下与 Store 一致的共享副本，并且已删除依赖登记。
    for (const name of await fs.readdir(path.join(storeCommitPath, '_shared'))) {
      await fs.copyFile(path.join(storeCommitPath, '_shared', name), path.join(localPath, name));
    }
    const projectHash = hashPath(env.projectDir);
    const storeKey = `${libName}:${commit}:macOS`;
    const registry = await loadRegistry(env);
    registry.projects[projectHash] = {
      path: env.projectDir,
      configPath: path.join('3rdparty', 'codepac-dep.json'),
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [],
      implicitStoreReferences: [
        {
          owner: {
            libName: 'libResidualOwner',
            commit: 'residualowner123456789012345678901234',
            linkedPath: path.join('3rdparty', 'libResidualOwner'),
          },
          storeKeys: [storeKey],
        },
      ],
    };
    registerCurrentStoreReferences(registry, libName, commit, [projectHash]);
    await saveRegistry(env, registry);
    resetRegistry();

    await runCommand('reset', { libName, yes: true }, env, env.projectDir);

    await expect(fs.lstat(localPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(path.join(ownerDependencies, 'codepac-dep.json'))).resolves.toBeUndefined();
    await verifyDirectoryDeleted(storeCommitPath);
    const registryAfter = await loadRegistry(env);
    expect(registryAfter.projects[projectHash]?.implicitStoreReferences).toBeUndefined();
    expect(registryAfter.stores[storeKey]).toBeUndefined();
  });

  it('should reset a nested platform container and drop the owner implicit reference covering it', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetNestedContainer';
    const commit = 'resetnestedcontainer1234567890123456789';
    await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS'] });
    const storeCommitPath = path.join(env.storeDir, libName, commit);
    const projectHash = hashPath(env.projectDir);
    const ownerPath = path.join(env.projectDir, '3rdparty', 'libNestedOwner');
    const localPath = path.join(ownerPath, 'dependencies', libName);
    await fs.mkdir(localPath, { recursive: true });
    await fs.writeFile(path.join(ownerPath, 'owner.cmake'), 'owner file', 'utf-8');
    for (const name of await fs.readdir(path.join(storeCommitPath, '_shared'))) {
      await fs.copyFile(path.join(storeCommitPath, '_shared', name), path.join(localPath, name));
    }
    await fs.symlink(path.join(storeCommitPath, 'macOS'), path.join(localPath, 'macOS'));
    const storeKey = `${libName}:${commit}:macOS`;
    const unrelatedKey = 'libOtherNested:othernested12345678901234567890123:macOS';
    const owner = {
      libName: 'libNestedOwner',
      commit: 'nestedowner12345678901234567890123456',
      linkedPath: path.join('3rdparty', 'libNestedOwner'),
    };
    const registry = await loadRegistry(env);
    registry.projects[projectHash] = {
      path: env.projectDir,
      configPath: 'codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [
        {
          libName,
          commit,
          platform: 'macOS',
          linkedPath: path.join('3rdparty', 'libNestedOwner', 'dependencies', libName),
        },
      ],
      implicitStoreReferences: [{ owner, storeKeys: [storeKey, unrelatedKey] }],
    };
    registerCurrentStoreReferences(registry, libName, commit, [projectHash]);
    await saveRegistry(env, registry);
    resetRegistry();

    await runCommand('reset', { libName, commit, yes: true }, env, env.tempDir);

    await expect(fs.lstat(localPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(path.join(ownerPath, 'owner.cmake'), 'utf-8')).resolves.toBe('owner file');
    await expect(fs.access(storeCommitPath)).rejects.toThrow();
    const registryAfter = await loadRegistry(env);
    expect(registryAfter.projects[projectHash]?.dependencies).toEqual([]);
    expect(registryAfter.projects[projectHash]?.implicitStoreReferences).toEqual([
      { owner, storeKeys: [unrelatedKey] },
    ]);
    expect(registryAfter.stores[storeKey]).toBeUndefined();
  });

  it('should report a returned partial cleanup as finished but incomplete', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);
    const libName = 'libResetReturnedPartial';
    const commit = 'resetreturnedpartial1234567890123456789';
    const setup = await registerResetProjectLinks(env, libName, commit, [env.projectDir]);
    const debugSpy = vi.spyOn(logger, 'debug');
    vi.spyOn(SpaceService.prototype, 'createCleanupExecutor').mockReturnValue({
      recoverPending: vi.fn().mockResolvedValue(0),
      prepare: vi.fn().mockImplementation(async (plan) => ({ plan, journal: {} })),
      discardPrepared: vi.fn().mockResolvedValue(undefined),
      executePrepared: vi.fn().mockResolvedValue({
        planId: 'simulated-partial-plan',
        status: 'partial',
        released: { bytes: 0, basis: 'allocated', quality: 'exact' },
        succeeded: [],
        failed: [
          {
            id: { libName, commit },
            state: 'prepared',
            message: 'simulated pre-execution validation failure',
          },
        ],
      }),
    } as ReturnType<SpaceService['createCleanupExecutor']>);

    const failure = await runCommand(
      'reset',
      { libName, commit, yes: true },
      env,
      env.tempDir
    ).catch((err: unknown) => err);

    expect(failure).toMatchObject({ exitCode: EXIT_CODES.IOERR });
    expect(
      debugSpy.mock.calls.some(
        ([message]) =>
          String(message).includes('status=partial') &&
          String(message).includes('storeState=execution-finished-incomplete')
      )
    ).toBe(true);
    expect(getRegistry().getProject(hashPath(env.projectDir))?.dependencies).toEqual([]);
    await expect(fs.lstat(setup.localPaths[0])).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(setup.storePath)).resolves.toBeUndefined();
    expect(await fs.readdir(path.join(env.homeDir, 'space-cleanups')).catch(() => [])).toEqual([]);
  });

  it('should reset project-scoped matched commits and keep unrelated commits', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const libName = 'librocksdb';
    const commitA = '174b25b12221de748fbb96c6aca6db6584fd482e';
    const commitB = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    await createMockStoreDataV2(env, { libName, commit: commitA, platforms: ['macOS'] });
    await createMockStoreDataV2(env, { libName, commit: commitB, platforms: ['macOS'] });

    const linkedTargetA = path.join(env.storeDir, libName, commitA, 'macOS');
    const linkedTargetB = path.join(env.storeDir, libName, commitB, 'macOS');
    await createMockProjectData(env, [
      { libName, linkedPath: linkedTargetA },
      { libName: `${libName}-alt`, linkedPath: '' },
    ]);

    const registry = await loadRegistry(env);
    const projectHash = hashPath(env.projectDir);
    registry.projects[projectHash] = {
      path: env.projectDir,
      configPath: path.join(env.projectDir, 'codepac-dep.json'),
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [
        {
          libName,
          commit: commitA,
          platform: 'macOS',
          linkedPath: path.join('3rdparty', libName),
        },
        {
          libName,
          commit: commitB,
          platform: 'macOS',
          linkedPath: path.join('3rdparty', `${libName}-nested`),
        },
      ],
    };
    registry.libraries[`${libName}:${commitA}`].referencedBy = [projectHash];
    registry.libraries[`${libName}:${commitB}`].referencedBy = [projectHash];
    registry.stores[`${libName}:${commitA}:macOS`].usedBy = [projectHash];
    registry.stores[`${libName}:${commitB}:macOS`].usedBy = [projectHash];

    const nestedPath = path.join(env.projectDir, '3rdparty', `${libName}-nested`);
    await fs.mkdir(path.dirname(nestedPath), { recursive: true });
    await fs.symlink(linkedTargetB, nestedPath);
    await saveRegistry(env, registry);

    await runCommand('reset', { libName, yes: true }, env, env.projectDir);

    const nextRegistry = await loadRegistry(env);
    expect(nextRegistry.libraries[`${libName}:${commitA}`]).toBeUndefined();
    expect(nextRegistry.libraries[`${libName}:${commitB}`]).toBeUndefined();
    expect(nextRegistry.stores[`${libName}:${commitA}:macOS`]).toBeUndefined();
    expect(nextRegistry.stores[`${libName}:${commitB}:macOS`]).toBeUndefined();
    expect(nextRegistry.projects[projectHash]?.dependencies).toEqual([]);

    await verifyDirectoryDeleted(path.join(env.storeDir, libName, commitA));
    await verifyDirectoryDeleted(path.join(env.storeDir, libName, commitB));

    await expect(fs.lstat(path.join(env.projectDir, '3rdparty', libName))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(nestedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('should reset global single commit and keep regular directories untouched', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const libName = 'librocksdb';
    const commit = '174b25b12221de748fbb96c6aca6db6584fd482e';
    await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS'] });

    const project2Dir = path.join(env.tempDir, 'project-2');
    await fs.mkdir(project2Dir, { recursive: true });
    await createMockProjectData(env, [{ libName, linkedPath: path.join(env.storeDir, libName, commit, 'macOS') }]);
    await fs.writeFile(path.join(project2Dir, 'codepac-dep.json'), JSON.stringify({
      version: '1.0.0',
      repos: { common: [{ url: 'https://github.com/test/librocksdb.git', commit, branch: 'main', dir: libName }] },
    }, null, 2), 'utf-8');
    await fs.mkdir(path.join(project2Dir, '3rdparty', libName), { recursive: true });
    await fs.writeFile(path.join(project2Dir, '3rdparty', libName, 'manual.txt'), 'keep', 'utf-8');

    const registry = await loadRegistry(env);
    const projectHash1 = hashPath(env.projectDir);
    const projectHash2 = hashPath(project2Dir);
    registry.projects[projectHash1] = {
      path: env.projectDir,
      configPath: path.join(env.projectDir, 'codepac-dep.json'),
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [
        { libName, commit, platform: 'macOS', linkedPath: path.join('3rdparty', libName) },
      ],
    };
    registry.projects[projectHash2] = {
      path: project2Dir,
      configPath: path.join(project2Dir, 'codepac-dep.json'),
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [
        { libName, commit, platform: 'macOS', linkedPath: path.join('3rdparty', libName) },
      ],
    };
    registry.libraries[`${libName}:${commit}`].referencedBy = [projectHash1, projectHash2];
    registry.stores[`${libName}:${commit}:macOS`].usedBy = [projectHash1, projectHash2];
    await saveRegistry(env, registry);

    await runCommand('reset', { libName, commit, yes: true }, env, env.tempDir);

    const nextRegistry = await loadRegistry(env);
    expect(nextRegistry.libraries[`${libName}:${commit}`]).toBeUndefined();
    expect(nextRegistry.stores[`${libName}:${commit}:macOS`]).toBeUndefined();
    expect(nextRegistry.projects[projectHash1]?.dependencies).toEqual([]);
    expect(nextRegistry.projects[projectHash2]?.dependencies).toEqual([]);

    await verifyDirectoryDeleted(path.join(env.storeDir, libName, commit));
    await expect(fs.lstat(path.join(env.projectDir, '3rdparty', libName))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(path.join(project2Dir, '3rdparty', libName, 'manual.txt'), 'utf-8')).resolves.toBe('keep');
  });

  it('should remove a managed General project copy while preserving unmanaged directories', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const libName = 'libGeneralReset';
    const commit = 'generalreset1234567890123456789012345678';
    await createMockGeneralStoreData(env, libName, commit, { registerInRegistry: true });
    const sharedPath = path.join(env.storeDir, libName, commit, '_shared');
    const managedPath = path.join(env.projectDir, '3rdparty', libName);
    await createManagedGeneralProjectDirectory(managedPath, sharedPath);

    const unmanagedProject = path.join(env.tempDir, 'unmanaged-project');
    const unmanagedPath = path.join(unmanagedProject, '3rdparty', libName);
    await fs.mkdir(unmanagedPath, { recursive: true });
    await fs.writeFile(path.join(unmanagedPath, 'manual.txt'), 'keep', 'utf-8');

    const registry = await loadRegistry(env);
    const managedHash = hashPath(env.projectDir);
    const unmanagedHash = hashPath(unmanagedProject);
    const dependency = {
      libName,
      commit,
      platform: 'general',
      linkedPath: path.join('3rdparty', libName),
    };
    registry.projects[managedHash] = {
      path: env.projectDir,
      configPath: '3rdparty/codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [dependency],
    };
    registry.projects[unmanagedHash] = {
      path: unmanagedProject,
      configPath: '3rdparty/codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [dependency],
    };
    registry.stores[`${libName}:${commit}:general`].usedBy = [managedHash, unmanagedHash];
    await saveRegistry(env, registry);

    await runCommand('reset', { libName, commit, yes: true }, env, env.tempDir);

    await expect(fs.lstat(managedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(path.join(unmanagedPath, 'manual.txt'), 'utf-8')).resolves.toBe(
      'keep'
    );
    await verifyDirectoryDeleted(path.join(env.storeDir, libName, commit));
  });

  it('should reset project-scoped dependency discovered from second-level action targetdir', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const libName = 'libResetLevelTwo';
    const commit = 'resetleveltwo222222222222222222222222222';
    await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS'] });

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    await fs.mkdir(path.join(thirdPartyDir, 'LevelOneCfg'), { recursive: true });
    await fs.mkdir(path.join(thirdPartyDir, 'GeneratedResetRoot', 'LevelTwoCfg'), { recursive: true });

    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        repos: {},
        actions: {
          common: [
            {
              command: 'codepac install libResetLevelOne --configdir LevelOneCfg --targetdir GeneratedResetRoot',
            },
          ],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(thirdPartyDir, 'LevelOneCfg', 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        repos: {
          common: [
            {
              url: 'https://github.com/test/libResetLevelOne.git',
              commit: 'resetlevelone111111111111111111111111111',
              branch: 'main',
              dir: 'libResetLevelOne',
            },
          ],
        },
        actions: {
          common: [
            {
              command: 'codepac install libResetLevelTwo --configdir LevelTwoCfg --targetdir SecondResetRoot',
            },
          ],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(thirdPartyDir, 'GeneratedResetRoot', 'LevelTwoCfg', 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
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
      }, null, 2),
      'utf-8'
    );

    await runCommand('reset', { libName, yes: true }, env, env.projectDir);

    const nextRegistry = await loadRegistry(env);
    expect(nextRegistry.libraries[`${libName}:${commit}`]).toBeUndefined();
    expect(nextRegistry.stores[`${libName}:${commit}:macOS`]).toBeUndefined();
    await verifyDirectoryDeleted(path.join(env.storeDir, libName, commit));
  });

  it('does not expand an action selection to sibling dependencies during project target discovery', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const selectedLib = 'libResetSelected';
    const siblingLib = 'libResetSibling';
    const selectedCommit = 'resetselected1111111111111111111111111';
    const siblingCommit = 'resetsibling2222222222222222222222222';
    await createMockStoreDataV2(env, {
      libName: siblingLib,
      commit: siblingCommit,
      platforms: ['macOS'],
    });

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    const nestedConfigDir = path.join(thirdPartyDir, 'NestedResetConfig');
    await fs.mkdir(nestedConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        repos: { common: [] },
        actions: {
          common: [
            {
              command: `codepac install ${selectedLib} --configdir NestedResetConfig --targetdir .`,
            },
          ],
        },
      }),
      'utf-8'
    );
    await fs.writeFile(
      path.join(nestedConfigDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        repos: {
          common: [
            {
              url: `https://github.com/test/${selectedLib}.git`,
              commit: selectedCommit,
              branch: 'main',
              dir: selectedLib,
            },
            {
              url: `https://github.com/test/${siblingLib}.git`,
              commit: siblingCommit,
              branch: 'main',
              dir: siblingLib,
            },
          ],
        },
      }),
      'utf-8'
    );

    await expect(
      runCommand('reset', { libName: siblingLib, yes: true }, env, env.projectDir)
    ).rejects.toMatchObject({ exitCode: EXIT_CODES.NOINPUT });

    const registry = await loadRegistry(env);
    expect(registry.stores[`${siblingLib}:${siblingCommit}:macOS`]).toBeDefined();
    await expect(
      fs.stat(path.join(env.storeDir, siblingLib, siblingCommit, 'macOS'))
    ).resolves.toBeDefined();
  });

  it('uses the registered optional-config selection when Registry has no linked target', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const libName = 'libResetOptional';
    const commit = 'resetoptional333333333333333333333333';
    await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS'] });

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    await fs.mkdir(thirdPartyDir, { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({ version: '1.0.0', repos: { common: [] } }),
      'utf-8'
    );
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep-reset-optional.json'),
      JSON.stringify({
        version: '1.0.0',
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
      }),
      'utf-8'
    );
    const registry = await loadRegistry(env);
    registry.projects[hashPath(env.projectDir)] = {
      path: env.projectDir,
      configPath: '3rdparty/codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [],
      optionalConfigs: ['reset-optional'],
      submodules: [],
    };
    await saveRegistry(env, registry);

    await runCommand('reset', { libName, yes: true }, env, env.projectDir);

    const nextRegistry = await loadRegistry(env);
    expect(nextRegistry.stores[`${libName}:${commit}:macOS`]).toBeUndefined();
    await verifyDirectoryDeleted(path.join(env.storeDir, libName, commit));
  });

  it('stops before reset when the selected declaration graph has an error', async () => {
    const env = await createTestEnv();
    cleanups.push(env.cleanup);

    const libName = 'libResetGraphError';
    const commit = 'resetgrapherror4444444444444444444444';
    await createMockStoreDataV2(env, { libName, commit, platforms: ['macOS'] });

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    await fs.mkdir(thirdPartyDir, { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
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
        actions: {
          common: [
            {
              command: 'codepac install libMissing --configdir MissingConfig --targetdir .',
            },
          ],
        },
      }),
      'utf-8'
    );

    await expect(
      runCommand('reset', { libName, yes: true }, env, env.projectDir)
    ).rejects.toMatchObject({ exitCode: EXIT_CODES.DATAERR });

    const registry = await loadRegistry(env);
    expect(registry.stores[`${libName}:${commit}:macOS`]).toBeDefined();
    await expect(
      fs.stat(path.join(env.storeDir, libName, commit, 'macOS'))
    ).resolves.toBeDefined();
  });
});
