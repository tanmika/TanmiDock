import { describe, expect, it, vi } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import type { Transaction } from '../../src/core/transaction.js';
import type { SpaceService } from '../../src/core/space/service.js';
import type { CleanupExecutor, PreparedCleanupExecution } from '../../src/core/space/cleanup-executor.js';
import type { CleanupPlan } from '../../src/core/space/types.js';
import type { ProjectLinkRestorationPlan } from '../../src/core/linker.js';
import {
  UnlinkCoordinator,
  type UnlinkCoordinatorOperations,
  type UnlinkCoordinatorRequest,
} from '../../src/core/unlink/coordinator.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';

const dependency = {
  libName: 'libUnlink',
  commit: 'commit-unlink',
  platforms: ['macOS'],
  localPath: '/project/3rdparty/libUnlink',
  restoration: { kind: 'top-level' } as ProjectLinkRestorationPlan,
};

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
    id: 'unlink-plan',
    storePath: '/store-b',
    reason: 'unlink',
    allowUnknownIntegrityVersion: false,
    createdAt: 1,
    groups: [
      {
        id: { libName: dependency.libName, commit: dependency.commit },
        deleteKind: 'commit',
        targetPath: '/store-b/libUnlink/commit-unlink',
        storeKeys: ['libUnlink:commit-unlink:macOS'],
        libraryKey: 'libUnlink:commit-unlink',
        expectedRelease: amount(10),
        requireUnreferenced: true,
        preconditions: [],
      },
    ],
    expectedRelease: amount(10),
    warnings: [],
  };
}

function createRegistry(events: string[], saveFailure?: Error): RegistryManager {
  return {
    snapshotState: vi.fn(() => {
      events.push('registry-snapshot');
      return { snapshot: true };
    }),
    restoreState: vi.fn(() => {
      events.push('registry-restore');
    }),
    removeProject: vi.fn(() => {
      events.push('registry-remove-project');
    }),
    save: vi.fn(async () => {
      events.push('registry-save');
      if (saveFailure) throw saveFailure;
    }),
  } as unknown as RegistryManager;
}

function createTransaction(
  events: string[],
  commitFailure?: Error,
  commitStatus: 'pending' | 'committed' | 'rolledback' = 'committed'
): Transaction {
  return {
    id: 'unlink-transaction',
    prepareFileSnapshot: vi.fn(async () => {
      events.push('transaction-registry-snapshot');
    }),
    prepareProjectFileRemoval: vi.fn(async () => {
      events.push('materialization-marker-snapshot');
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
    executePrepared: vi.fn(async () => {
      events.push('cleanup-execute');
      if (executionFailure) throw executionFailure;
      return {
        planId: plan.id,
        status: 'completed' as const,
        released: amount(10),
        succeeded: [
          {
            id: { libName: dependency.libName, commit: dependency.commit },
            released: amount(10),
            removedStoreKeys: ['libUnlink:commit-unlink:macOS'],
          },
        ],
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
  restorationFailure?: Error;
  registrySaveFailure?: Error;
  commitFailure?: Error;
  commitStatus?: 'pending' | 'committed' | 'rolledback';
  cleanupExecutionFailure?: Error;
} = {}) {
  const events: string[] = [];
  const registry = createRegistry(events, options.registrySaveFailure);
  const transaction = createTransaction(
    events,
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
    buildSnapshot: vi.fn(async () => {
      events.push('space-snapshot');
      return { id: 'snapshot' };
    }),
    getCleanupCandidates: vi.fn(() => [
      {
        id: { libName: dependency.libName, commit: dependency.commit },
        platforms: [{ platform: 'macOS', referencedBy: [] }],
      },
    ]),
    buildCleanupPlan: vi.fn(async () => {
      events.push('cleanup-plan');
      return plan;
    }),
  } as unknown as SpaceService;
  const operations: UnlinkCoordinatorOperations = {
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
    resolveProjectRegistration: vi.fn(async () => {
      events.push('project-registration');
      if (options.preTransactionFailure) throw options.preTransactionFailure;
      return {
        absolutePath: '/project',
        normalizedPath: '/project',
        projectHash: 'project-hash',
        dependencies: [],
      };
    }),
    inspectProjectLinks: vi.fn(async (_registration, storePath) => {
      events.push('project-link-inspection');
      expect(storePath).toBe('/store-b');
      return {
        absolutePath: '/project',
        normalizedPath: '/project',
        projectHash: 'project-hash',
        dependencies: [dependency],
      };
    }),
    startTransaction: vi.fn(async (projectRoot, storePath) => {
      events.push('transaction-start');
      expect(projectRoot).toBe('/project');
      expect(storePath).toBe('/store-b');
      return transaction;
    }),
    getRegistryPath: vi.fn(() => '/home/registry.json'),
    restoreProjectLinks: vi.fn(async () => {
      events.push('project-restore');
      if (options.restorationFailure) throw options.restorationFailure;
      return true;
    }),
    removeMaterializationMarker: vi.fn(async () => {
      events.push('materialization-marker-remove');
      return false;
    }),
  };
  const presentation = { present: vi.fn() };
  const request: UnlinkCoordinatorRequest = {
    projectPath: '/request',
    remove: true,
    presentation,
  };
  return {
    events,
    registry,
    transaction,
    cleanupExecutor,
    operations,
    presentation,
    request,
  };
}

describe('UnlinkCoordinator', () => {
  it('成功时按预检、项目还原、Registry 提交和 Cleanup 执行顺序完成', async () => {
    const harness = createHarness();

    await expect(
      new UnlinkCoordinator(harness.operations).execute(harness.request)
    ).resolves.toEqual({ status: 'completed', restored: 1, removed: 1 });

    expect(harness.events).toEqual([
      'config-load',
      'write-recovery',
      'project-registration',
      'project-link-inspection',
      'transaction-start',
      'registry-snapshot',
      'transaction-registry-snapshot',
      'project-restore',
      'materialization-marker-snapshot',
      'materialization-marker-remove',
      'registry-remove-project',
      'space-snapshot',
      'cleanup-plan',
      'cleanup-prepare',
      'registry-save',
      'transaction-commit',
      'cleanup-execute',
    ]);
    expect(harness.transaction.rollback).not.toHaveBeenCalled();
    expect(harness.cleanupExecutor.discardPrepared).not.toHaveBeenCalled();
    expect(harness.presentation.present).toHaveBeenCalledWith({
      type: 'completed',
      restored: 1,
      removed: 1,
      removeRequested: true,
    });
  });

  it('事务前失败时停止且不创建事务或修改 Registry', async () => {
    const harness = createHarness({
      preTransactionFailure: new Error('project preflight failed'),
    });

    const thrown = await new UnlinkCoordinator(harness.operations)
      .execute(harness.request)
      .catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(CommandFailure);
    expect((thrown as CommandFailure).exitCode).toBe(EXIT_CODES.IOERR);
    expect(harness.operations.startTransaction).not.toHaveBeenCalled();
    expect(harness.registry.removeProject).not.toHaveBeenCalled();
    expect(harness.registry.save).not.toHaveBeenCalled();
  });

  it('项目还原失败时回滚事务并恢复 Registry 内存', async () => {
    const harness = createHarness({
      restorationFailure: new Error('project restore failed'),
    });

    await expect(
      new UnlinkCoordinator(harness.operations).execute(harness.request)
    ).rejects.toBeInstanceOf(CommandFailure);

    expect(harness.transaction.rollback).toHaveBeenCalledOnce();
    expect(harness.registry.restoreState).toHaveBeenCalledOnce();
    expect(harness.registry.removeProject).not.toHaveBeenCalled();
    expect(harness.registry.save).not.toHaveBeenCalled();
    expect(harness.cleanupExecutor.prepare).not.toHaveBeenCalled();
  });

  it('Registry 保存失败时回滚项目、恢复 Registry 内存并取消 Cleanup', async () => {
    const harness = createHarness({
      registrySaveFailure: new Error('registry save failed'),
    });

    await expect(
      new UnlinkCoordinator(harness.operations).execute(harness.request)
    ).rejects.toBeInstanceOf(CommandFailure);

    expect(harness.registry.removeProject).toHaveBeenCalledOnce();
    expect(harness.registry.save).toHaveBeenCalledOnce();
    expect(harness.transaction.rollback).toHaveBeenCalledOnce();
    expect(harness.registry.restoreState).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.discardPrepared).toHaveBeenCalledOnce();
    expect(harness.transaction.commit).not.toHaveBeenCalled();
  });

  it('Cleanup 执行失败时保留已提交项目与 Registry 及恢复日志', async () => {
    const harness = createHarness({
      cleanupExecutionFailure: new Error('cleanup execution failed'),
    });

    await expect(
      new UnlinkCoordinator(harness.operations).execute(harness.request)
    ).rejects.toBeInstanceOf(CommandFailure);

    expect(harness.registry.save).toHaveBeenCalledOnce();
    expect(harness.transaction.commit).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.executePrepared).toHaveBeenCalledOnce();
    expect(harness.transaction.rollback).not.toHaveBeenCalled();
    expect(harness.registry.restoreState).not.toHaveBeenCalled();
    expect(harness.cleanupExecutor.discardPrepared).not.toHaveBeenCalled();
  });

  it('项目事务提交调用抛出但状态为 committed 时继续执行 Cleanup', async () => {
    const harness = createHarness({
      commitFailure: new Error('commit cleanup failed'),
      commitStatus: 'committed',
    });

    await expect(
      new UnlinkCoordinator(harness.operations).execute(harness.request)
    ).resolves.toEqual({ status: 'completed', restored: 1, removed: 1 });

    expect(harness.transaction.rollback).not.toHaveBeenCalled();
    expect(harness.registry.restoreState).not.toHaveBeenCalled();
    expect(harness.cleanupExecutor.executePrepared).toHaveBeenCalledOnce();
  });

  it('提交与 Store 清理完成后展示异常仍返回真实业务结果', async () => {
    const harness = createHarness();
    harness.presentation.present.mockImplementation((event) => {
      if (event.type === 'store-removed' || event.type === 'completed') {
        throw new Error('completion output failed');
      }
    });

    await expect(
      new UnlinkCoordinator(harness.operations).execute(harness.request)
    ).resolves.toEqual({ status: 'completed', restored: 1, removed: 1 });

    expect(harness.transaction.commit).toHaveBeenCalledOnce();
    expect(harness.cleanupExecutor.executePrepared).toHaveBeenCalledOnce();
    expect(harness.transaction.rollback).not.toHaveBeenCalled();
  });
});
