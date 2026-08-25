import fs from 'fs/promises';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkProject } from '../../src/commands/link.js';
import { migrateStore } from '../../src/commands/migrate.js';
import * as config from '../../src/core/config.js';
import { resetRegistry } from '../../src/core/registry.js';
import { CleanupExecutor } from '../../src/core/space/cleanup-executor.js';
import { CleanupJournal } from '../../src/core/space/cleanup-journal.js';
import { createSpaceAmount, type CleanupPlan } from '../../src/core/space/types.js';
import { MigrationJournal } from '../../src/core/space/migration-journal.js';
import { StoreMigrationCoordinator } from '../../src/core/store-migration-coordinator.js';
import { Transaction } from '../../src/core/transaction.js';
import {
  createMockStoreDataV2,
  createTestEnv,
  hashPath,
  loadRegistry,
  saveRegistry,
  type TestEnv,
} from './setup.js';
import { advanceMigrationJournal } from './helpers/migration-journal.js';

function createCleanupPlan(input: {
  id: string;
  storePath: string;
  targetPath: string;
  libName: string;
  commit: string;
  storeKeys: string[];
}): CleanupPlan {
  const expectedRelease = createSpaceAmount(0, 'allocated', 'exact');
  return {
    id: input.id,
    storePath: input.storePath,
    reason: 'repair',
    allowUnknownIntegrityVersion: false,
    createdAt: Date.now(),
    expectedRelease,
    warnings: [],
    groups: [
      {
        id: { libName: input.libName, commit: input.commit },
        deleteKind: 'commit',
        targetPath: input.targetPath,
        storeKeys: input.storeKeys,
        libraryKey: `${input.libName}:${input.commit}`,
        expectedRelease,
        requireUnreferenced: true,
        preconditions: [
          { kind: 'inside-store', description: '目标必须位于 Store 内' },
          { kind: 'unreferenced', description: '目标必须保持无引用' },
        ],
      },
    ],
  };
}

async function createEmptyProjectConfig(projectPath: string): Promise<string> {
  const configPath = path.join(projectPath, 'codepac-dep.json');
  const content = JSON.stringify(
    {
      version: '1.0.0',
      vars: {},
      repos: { common: [] },
    },
    null,
    2
  );
  await fs.writeFile(configPath, content, 'utf-8');
  return content;
}

async function createProjectConfig(
  projectPath: string,
  dependency: { libName: string; commit: string }
): Promise<void> {
  const thirdPartyPath = path.join(projectPath, '3rdparty');
  await fs.mkdir(thirdPartyPath, { recursive: true });
  await fs.writeFile(
    path.join(thirdPartyPath, 'codepac-dep.json'),
    JSON.stringify(
      {
        version: '1.0.0',
        vars: {},
        repos: {
          common: [
            {
              url: `https://github.com/test/${dependency.libName}.git`,
              commit: dependency.commit,
              branch: 'main',
              dir: dependency.libName,
            },
          ],
        },
      },
      null,
      2
    ),
    'utf-8'
  );
}

async function runLinkExpectingFailure(env: TestEnv, message: string): Promise<void> {
  await expect(
    linkProject(env.projectDir, {
      platform: ['macOS'],
      yes: true,
      download: false,
      dryRun: false,
      submodules: false,
    })
  ).rejects.toThrow(message);
}

describe('写命令统一恢复交叉编排', () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await createTestEnv();
    resetRegistry();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRegistry();
    await env.cleanup();
  });

  it('先完成 filesRemoved 清理恢复，再开始新的 Store 迁移', async () => {
    const libName = 'libCleanupBeforeMigration';
    const commit = 'cleanupbeforemigration123456789012345';
    const libraryKey = `${libName}:${commit}`;
    const targetPath = path.join(env.storeDir, libName, commit);
    await createMockStoreDataV2(env, {
      libName,
      commit,
      platforms: ['macOS'],
      referencedBy: [],
    });
    const plan = createCleanupPlan({
      id: 'cleanup-before-migration',
      storePath: env.storeDir,
      targetPath,
      libName,
      commit,
      storeKeys: [`${libraryKey}:_shared`, `${libraryKey}:macOS`],
    });
    const journal = await CleanupJournal.create(plan);
    await journal.updateGroup(0, 'deleting');
    await fs.rm(targetPath, { recursive: true, force: true });
    await journal.updateGroup(0, 'filesRemoved');

    // macOS 的 os.tmpdir() 通过 /var 暴露，迁移命令会按安全规则拒绝该逻辑地址；
    // /private/var 指向同一测试目录，仍由 env.cleanup() 统一删除。
    const physicalTempDir = env.tempDir.startsWith('/private/')
      ? env.tempDir
      : `/private${env.tempDir}`;
    const destinationPath = path.join(physicalTempDir, 'migrated-store');
    const start = vi
      .spyOn(StoreMigrationCoordinator.prototype, 'start')
      .mockImplementation(async (request) => {
        const registryAtStart = await loadRegistry(env);
        expect(registryAtStart.libraries[libraryKey]).toBeUndefined();
        expect(registryAtStart.stores[`${libraryKey}:_shared`]).toBeUndefined();
        expect(registryAtStart.stores[`${libraryKey}:macOS`]).toBeUndefined();
        await expect(CleanupJournal.listPending()).resolves.toEqual([]);
        return {
          migrationId: 'observed-after-cleanup',
          sourcePath: request.sourcePath,
          destinationPath: request.destinationPath,
          keepOld: request.keepOld,
          updatedLinkCount: 0,
          sourceResult: request.keepOld ? 'preserved' : 'removed',
        };
      });

    await migrateStore(destinationPath, { force: true, keepOld: true });

    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        sourcePath: env.storeDir,
        destinationPath,
        keepOld: true,
      })
    );
    await expect(CleanupJournal.listPending()).resolves.toEqual([]);
  });

  it('Cleanup 所有权与配置 Store 不一致时在 link 业务写入前停止并保留现场', async () => {
    const recordedStorePath = path.join(env.tempDir, 'recorded-store');
    const configuredStorePath = path.join(env.tempDir, 'configured-store');
    const libName = 'libOwnedByRecordedStore';
    const commit = 'ownedbyrecordedstore1234567890123456';
    const targetPath = path.join(recordedStorePath, libName, commit);
    await fs.mkdir(targetPath, { recursive: true });
    await fs.mkdir(configuredStorePath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'recorded.bin'), 'recorded-store-content');
    await fs.writeFile(path.join(configuredStorePath, 'configured.bin'), 'configured-store-content');
    await config.setStorePath(configuredStorePath);
    const projectConfig = await createEmptyProjectConfig(env.projectDir);
    const plan = createCleanupPlan({
      id: 'cross-store-ownership',
      storePath: recordedStorePath,
      targetPath,
      libName,
      commit,
      storeKeys: [`${libName}:${commit}:macOS`],
    });
    await CleanupJournal.create(plan);

    const registryPath = path.join(env.homeDir, 'registry.json');
    const cleanupPath = path.join(env.homeDir, 'space-cleanups', `${plan.id}.json`);
    const registryBefore = await fs.readFile(registryPath, 'utf-8');
    const cleanupBefore = await fs.readFile(cleanupPath, 'utf-8');
    const transactionBegin = vi.spyOn(Transaction.prototype, 'begin');

    await runLinkExpectingFailure(env, '清理日志属于其他 Store，已停止写入');

    expect(transactionBegin).not.toHaveBeenCalled();
    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readFile(cleanupPath, 'utf-8')).resolves.toBe(cleanupBefore);
    await expect(fs.readFile(path.join(targetPath, 'recorded.bin'), 'utf-8')).resolves.toBe(
      'recorded-store-content'
    );
    await expect(
      fs.readFile(path.join(configuredStorePath, 'configured.bin'), 'utf-8')
    ).resolves.toBe('configured-store-content');
    await expect(
      fs.readFile(path.join(env.projectDir, 'codepac-dep.json'), 'utf-8')
    ).resolves.toBe(projectConfig);
  });

  it('损坏 Cleanup 日志时停止后续迁移恢复和 link 业务写入并保留原文', async () => {
    const projectConfig = await createEmptyProjectConfig(env.projectDir);
    const storeSentinel = path.join(env.storeDir, 'store-sentinel.bin');
    await fs.writeFile(storeSentinel, 'store-before-cleanup-corruption');
    const corruptedPath = path.join(env.homeDir, 'space-cleanups', 'broken.json');
    await fs.mkdir(path.dirname(corruptedPath), { recursive: true });
    const corruptedContent = '{"version":1';
    await fs.writeFile(corruptedPath, corruptedContent, 'utf-8');
    const registryPath = path.join(env.homeDir, 'registry.json');
    const registryBefore = await fs.readFile(registryPath, 'utf-8');
    const cleanupRecovery = vi.spyOn(CleanupExecutor.prototype, 'recoverPending');
    const migrationRecovery = vi.spyOn(StoreMigrationCoordinator.prototype, 'recoverPending');
    const transactionBegin = vi.spyOn(Transaction.prototype, 'begin');

    await runLinkExpectingFailure(env, '清理日志损坏');

    expect(cleanupRecovery).toHaveBeenCalledOnce();
    expect(migrationRecovery).not.toHaveBeenCalled();
    expect(transactionBegin).not.toHaveBeenCalled();
    await expect(fs.readFile(corruptedPath, 'utf-8')).resolves.toBe(corruptedContent);
    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readFile(storeSentinel, 'utf-8')).resolves.toBe(
      'store-before-cleanup-corruption'
    );
    await expect(
      fs.readFile(path.join(env.projectDir, 'codepac-dep.json'), 'utf-8')
    ).resolves.toBe(projectConfig);
  });

  it('损坏 Migration 日志时停止 link 业务写入并保留原文', async () => {
    const projectConfig = await createEmptyProjectConfig(env.projectDir);
    const storeSentinel = path.join(env.storeDir, 'store-sentinel.bin');
    await fs.writeFile(storeSentinel, 'store-before-migration-corruption');
    const corruptedPath = path.join(env.homeDir, 'space-migrations', 'broken.json');
    await fs.mkdir(path.dirname(corruptedPath), { recursive: true });
    const corruptedContent = '{"version":1';
    await fs.writeFile(corruptedPath, corruptedContent, 'utf-8');
    const registryPath = path.join(env.homeDir, 'registry.json');
    const registryBefore = await fs.readFile(registryPath, 'utf-8');
    const cleanupRecovery = vi.spyOn(CleanupExecutor.prototype, 'recoverPending');
    const migrationRecovery = vi.spyOn(StoreMigrationCoordinator.prototype, 'recoverPending');
    const transactionBegin = vi.spyOn(Transaction.prototype, 'begin');

    await runLinkExpectingFailure(env, '迁移日志损坏');

    expect(cleanupRecovery).toHaveBeenCalledOnce();
    expect(migrationRecovery).toHaveBeenCalledOnce();
    expect(transactionBegin).not.toHaveBeenCalled();
    await expect(fs.readFile(corruptedPath, 'utf-8')).resolves.toBe(corruptedContent);
    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await expect(fs.readFile(storeSentinel, 'utf-8')).resolves.toBe(
      'store-before-migration-corruption'
    );
    await expect(
      fs.readFile(path.join(env.projectDir, 'codepac-dep.json'), 'utf-8')
    ).resolves.toBe(projectConfig);
  });

  it('从 configSwitched 恢复 A 到 B 后，历史链接、Registry 迁移和当前 link 统一使用 B', async () => {
    const sourceStore = env.storeDir;
    const destinationStore = path.join(env.tempDir, 'migrated-store');
    const libName = 'libRecoveredStoreOwner';
    const commit = 'recoveredstoreowner123456789012345';
    const libraryKey = `${libName}:${commit}`;
    const platformKey = `${libraryKey}:macOS`;
    const sharedKey = `${libraryKey}:_shared`;
    const historicalProject = path.join(env.tempDir, 'historical-project');
    const historicalLink = path.join(historicalProject, '3rdparty', libName, 'macOS');
    const currentLink = path.join(env.projectDir, '3rdparty', libName, 'macOS');

    await createMockStoreDataV2(env, {
      libName,
      commit,
      platforms: ['macOS'],
      referencedBy: [],
    });
    await createProjectConfig(env.projectDir, { libName, commit });
    await fs.mkdir(path.dirname(historicalLink), { recursive: true });
    await fs.symlink(path.join(sourceStore, libName, commit, 'macOS'), historicalLink);

    const historicalProjectHash = hashPath(historicalProject);
    const registry = await loadRegistry(env);
    delete registry.stores[sharedKey];
    registry.projects[historicalProjectHash] = {
      path: historicalProject,
      configPath: '3rdparty/codepac-dep.json',
      lastLinked: new Date().toISOString(),
      platforms: ['macOS'],
      dependencies: [
        {
          libName,
          commit,
          platform: 'macOS',
          linkedPath: path.relative(historicalProject, path.dirname(historicalLink)),
        },
      ],
    };
    registry.libraries[libraryKey].referencedBy = [historicalProjectHash];
    registry.stores[platformKey].usedBy = [];
    await saveRegistry(env, registry);

    const journal = await MigrationJournal.create(sourceStore, destinationStore, false);
    await fs.cp(sourceStore, destinationStore, { recursive: true });
    await config.setStorePath(destinationStore);
    await advanceMigrationJournal(journal, 'configSwitched');

    const transactionStoreRoots: string[] = [];
    const beginTransaction = Transaction.prototype.begin;
    vi.spyOn(Transaction.prototype, 'begin').mockImplementation(async function () {
      await beginTransaction.call(this);
      const pending = await Transaction.getPendingTransactions();
      const current = pending.find((entry) => entry.id === this.id);
      if (!current) throw new Error(`事务开始后缺少持久日志: ${this.id}`);
      transactionStoreRoots.push(current.storeRoot);
    });

    await linkProject(env.projectDir, {
      platform: ['macOS'],
      yes: true,
      download: false,
      dryRun: false,
      submodules: false,
    });

    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
    expect(await fs.readlink(historicalLink)).toBe(
      path.join(destinationStore, libName, commit, 'macOS')
    );
    expect(await fs.readlink(currentLink)).toBe(
      path.join(destinationStore, libName, commit, 'macOS')
    );
    await expect(fs.access(sourceStore)).rejects.toThrow();
    await expect(fs.access(destinationStore)).resolves.toBeUndefined();
    expect(transactionStoreRoots).toEqual([destinationStore]);

    const migratedRegistry = await loadRegistry(env);
    expect(migratedRegistry.stores[sharedKey]).toEqual(
      expect.objectContaining({
        libName,
        commit,
        platform: '_shared',
      })
    );
    expect(migratedRegistry.stores[sharedKey].size).toBeGreaterThan(0);
    expect(migratedRegistry.stores[platformKey].usedBy).toContain(historicalProjectHash);
    expect(migratedRegistry.projects[hashPath(env.projectDir)]).toBeDefined();
  });
});
