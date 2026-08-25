import { describe, expect, it, vi } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import type { Transaction } from '../../src/core/transaction.js';
import type { SpaceService } from '../../src/core/space/service.js';
import type { CleanupExecutor, PreparedCleanupExecution } from '../../src/core/space/cleanup-executor.js';
import type { CleanupPlan } from '../../src/core/space/types.js';
import {
  ResetCoordinator,
  type ResetCoordinatorOperations,
  type ResetCoordinatorRequest,
} from '../../src/core/reset/coordinator.js';
import type { ProjectInfo } from '../../src/types/index.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';

const target = { libName: 'libReset', commit: 'commit-reset' };

function amount(bytes = 0) {
  return {
    bytes,
    basis: 'allocated' as const,
    quality: 'exact' as const,
    observedAt: 1,
  };
}

function cleanupPlan(): CleanupPlan {
  return {
    id: 'reset-plan',
    storePath: '/store-b',
    reason: 'reset',
    allowUnknownIntegrityVersion: true,
    createdAt: 1,
    groups: [
      {
        id: target,
        deleteKind: 'commit',
        targetPath: '/store-b/libReset/commit-reset',
        storeKeys: ['libReset:commit-reset:macOS'],
        libraryKey: 'libReset:commit-reset',
        expectedRelease: amount(10),
        requireUnreferenced: false,
        preconditions: [],
      },
    ],
    expectedRelease: amount(10),
    warnings: [],
  };
}

function project(): ProjectInfo {
  return {
    path: '/project',
    configPath: 'codepac-dep.json',
    lastLinked: '2026-08-25T00:00:00.000Z',
    platforms: ['macOS'],
    dependencies: [
      {
        ...target,
        platform: 'macOS',
        linkedPath: '3rdparty/libReset',
      },
    ],
  };
}

function createRegistry(events: string[], saveFailure?: Error): RegistryManager {
  let currentProject = project();
  const registry = {
    getRaw: vi.fn(() => ({ projects: { projectHash: currentProject } })),
    listProjects: vi.fn(() => [currentProject]),
    listLibraries: vi.fn(() => []),
    listStores: vi.fn(() => []),
    snapshotState: vi.fn(() => {
      events.push('registry-snapshot');
      return { snapshot: true };
    }),
    restoreState: vi.fn(() => {
      events.push('registry-restore');
    }),
    updateProject: vi.fn((_hash: string, updates: Partial<ProjectInfo>) => {
      events.push('registry-update');
      currentProject = { ...currentProject, ...updates };
    }),
    save: vi.fn(async () => {
      events.push('registry-save');
      if (saveFailure) throw saveFailure;
    }),
  };
  return registry as unknown as RegistryManager;
}

function createTransaction(
  events: string[],
  pathReplacementFailure?: Error,
  commitFailure?: Error,
  commitStatus: 'pending' | 'committed' | 'rolledback' = 'committed'
): Transaction {
  return {
    id: 'reset-transaction',
    prepareFileSnapshot: vi.fn(async () => {
      events.push('transaction-registry-snapshot');
    }),
    preparePathReplacement: vi.fn(async () => {
      events.push('project-path-replacement');
      if (pathReplacementFailure) throw pathReplacementFailure;
    }),
    commit: vi.fn(async () => {
      events.push('transaction-commit');
      if (commitFailure) throw commitFailure;
    }),
    getStatus: vi.fn(() => commitStatus),
    rollback: vi.fn(async () => {
      events.push('transaction-rollback');
      return [];
    }),
  } as unknown as Transaction;
}

function createCleanupExecutor(
  events: string[],
  plan: CleanupPlan,
  executionFailure?: Error
) {
  const prepared = { plan, journal: {} } as PreparedCleanupExecution;
  return {
    prepare: vi.fn(async () => {
      events.push('cleanup-prepare');
      return prepared;
    }),
    executePrepared: vi.fn(async (
      _prepared: PreparedCleanupExecution,
      options?: { validateGroup?: (group: CleanupPlan['groups'][number]) => Promise<void> }
    ) => {
      events.push('cleanup-execute');
      if (executionFailure) throw executionFailure;
      await options?.validateGroup?.(plan.groups[0]);
      return {
        planId: plan.id,
        status: 'completed' as const,
        released: amount(10),
        succeeded: [],
        failed: [],
      };
    }),
    discardPrepared: vi.fn(async () => {
      events.push('cleanup-discard');
    }),
  } as unknown as CleanupExecutor;
}

function createHarness(options: {
  preTransactionFailure?: Error;
  pathReplacementFailure?: Error;
  registrySaveFailure?: Error;
  commitFailure?: Error;
  commitStatus?: 'pending' | 'committed' | 'rolledback';
  cleanupExecutionFailure?: Error;
} = {}) {
  const events: string[] = [];
  const registry = createRegistry(events, options.registrySaveFailure);
  const transaction = createTransaction(
    events,
    options.pathReplacementFailure,
    options.commitFailure,
    options.commitStatus
  );
  const plan = cleanupPlan();
  const cleanupExecutor = createCleanupExecutor(
    events,
    plan,
    options.cleanupExecutionFailure
  );
  const spaceService = {
    createCleanupExecutor: vi.fn(() => cleanupExecutor),
    buildCleanupPlan: vi.fn(async () => {
      events.push('cleanup-plan');
      if (options.preTransactionFailure) throw options.preTransactionFailure;
      return plan;
    }),
  } as unknown as SpaceService;
  const operations: ResetCoordinatorOperations = {
    loadConfig: vi.fn(async () => {
      events.push('config-load');
    }),
    prepareWriteRecovery: vi.fn(async () => {
      events.push('write-recovery');
      return {
        registry,
        initialStorePath: '/store-a',
        storePath: '/store-b',
        recoveredProjectTransactions: 0,
        recoveredStoreChanges: 0,
        recoveredCleanupGroups: 0,
        recoveredStoreMigrations: 1,
        registryMigration: {
          referencesAdded: 0,
          referenceFieldsCleared: 0,
          sharedStoresAdded: 0,
          changed: false,
        },
      };
    }),
    createSpaceService: vi.fn(() => spaceService),
    inspectProjectPaths: vi.fn(async (_matches, storePath) => {
      events.push('project-path-inspection');
      expect(storePath).toBe('/store-b');
      return [
        {
          projectPath: '/project',
          localPath: '/project/3rdparty/libReset',
          kind: 'linked-path',
        },
      ];
    }),
    startTransaction: vi.fn(async (projectRoot, storePath, allowedProjectRoots) => {
      events.push('transaction-start');
      expect(projectRoot).toBe('/project');
      expect(storePath).toBe('/store-b');
      expect(allowedProjectRoots).toEqual(['/project']);
      return transaction;
    }),
    getRegistryPath: vi.fn(() => '/home/registry.json'),
  };
  const presentation = { present: vi.fn() };
  const interaction = { confirm: vi.fn(async () => true) };
  const request: ResetCoordinatorRequest = {
    libName: target.libName,
    commit: target.commit,
    currentPath: '/request',
    interaction,
    presentation,
  };
  return {
    events,
    registry,
    transaction,
    cleanupExecutor,
    operations,
    presentation,
    interaction,
    request,
  };
}

describe('ResetCoordinator', () => {
  it('成功时按统一准备、事务、Registry 提交和 Cleanup 执行顺序完成', async () => {
    const harness = createHarness();

    await expect(new ResetCoordinator(harness.operations).execute(harness.request)).resolves.toEqual({
      status: 'completed',
      targetCount: 1,
    });

    expect(harness.events).toEqual([
      'config-load',
      'write-recovery',
      'project-path-inspection',
      'cleanup-plan',
      'transaction-start',
      'registry-snapshot',
      'transaction-registry-snapshot',
      'cleanup-prepare',
      'project-path-replacement',
      'registry-update',
      'registry-save',
      'transaction-commit',
      'cleanup-execute',
    ]);
    expect(harness.transaction.rollback).not.toHaveBeenCalled();
    expect(harness.cleanupExecutor.discardPrepared).not.toHaveBeenCalled();
    expect(harness.presentation.present).toHaveBeenCalledWith({
      type: 'completed',
      targetCount: 1,
    });
  });

  it('事务前失败时停止且不创建事务或修改 Registry', async () => {
    const failure = new Error('cleanup plan failed');
    const harness = createHarness({ preTransactionFailure: failure });

    const thrown = await new ResetCoordinator(harness.operations)
      .execute(harness.request)
      .catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(CommandFailure);
    expect((thrown as CommandFailure).exitCode).toBe(EXIT_CODES.IOERR);
    expect(harness.operations.startTransaction).not.toHaveBeenCalled();
    expect(harness.registry.updateProject).not.toHaveBeenCalled();
    expect(harness.registry.save).not.toHaveBeenCalled();
    expect(harness.cleanupExecutor.prepare).not.toHaveBeenCalled();
  });

  it('项目修改失败时回滚事务、恢复 Registry 内存并取消已准备 Cleanup', async () => {
    const harness = createHarness({
      pathReplacementFailure: new Error('project replacement failed'),
    });

    await expect(
      new ResetCoordinator(harness.operations).execute(harness.request)
    ).rejects.toBeInstanceOf(CommandFailure);

    expect(harness.transaction.rollback).toHaveBeenCalledOnce();
    expect(harness.registry.restoreState).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.discardPrepared).toHaveBeenCalledOnce();
    expect(harness.registry.save).not.toHaveBeenCalled();
    expect(harness.transaction.commit).not.toHaveBeenCalled();
  });

  it('Registry 保存失败时回滚项目、恢复 Registry 内存并取消 Cleanup', async () => {
    const harness = createHarness({
      registrySaveFailure: new Error('registry save failed'),
    });

    await expect(
      new ResetCoordinator(harness.operations).execute(harness.request)
    ).rejects.toBeInstanceOf(CommandFailure);

    expect(harness.registry.updateProject).toHaveBeenCalledOnce();
    expect(harness.registry.save).toHaveBeenCalledOnce();
    expect(harness.transaction.rollback).toHaveBeenCalledOnce();
    expect(harness.registry.restoreState).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.discardPrepared).toHaveBeenCalledOnce();
    expect(harness.transaction.commit).not.toHaveBeenCalled();
  });

  it('Cleanup 执行失败时保留已提交项目与 Registry 并保留恢复日志', async () => {
    const harness = createHarness({
      cleanupExecutionFailure: new Error('cleanup execution failed'),
    });

    await expect(
      new ResetCoordinator(harness.operations).execute(harness.request)
    ).rejects.toBeInstanceOf(CommandFailure);

    expect(harness.registry.save).toHaveBeenCalledOnce();
    expect(harness.transaction.commit).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.executePrepared).toHaveBeenCalledOnce();
    expect(harness.transaction.rollback).not.toHaveBeenCalled();
    expect(harness.registry.restoreState).not.toHaveBeenCalled();
    expect(harness.cleanupExecutor.discardPrepared).not.toHaveBeenCalled();
  });

  it('项目事务提交失败且状态仍为 pending 时执行回滚', async () => {
    const harness = createHarness({
      commitFailure: new Error('commit persist failed'),
      commitStatus: 'pending',
    });

    await expect(
      new ResetCoordinator(harness.operations).execute(harness.request)
    ).rejects.toBeInstanceOf(CommandFailure);

    expect(harness.transaction.rollback).toHaveBeenCalledOnce();
    expect(harness.registry.restoreState).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.discardPrepared).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.executePrepared).not.toHaveBeenCalled();
  });

  it('提交与 Store 清理完成后展示异常仍返回真实业务结果', async () => {
    const harness = createHarness();
    harness.presentation.present.mockImplementation((event) => {
      if (event.type === 'completed') throw new Error('completion output failed');
    });

    await expect(
      new ResetCoordinator(harness.operations).execute(harness.request)
    ).resolves.toEqual({ status: 'completed', targetCount: 1 });

    expect(harness.transaction.commit).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.executePrepared).toHaveBeenCalledOnce();
    expect(harness.transaction.rollback).not.toHaveBeenCalled();
  });
});
