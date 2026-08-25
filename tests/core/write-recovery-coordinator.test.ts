import { beforeEach, describe, expect, it, vi } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import { CleanupExecutionError } from '../../src/core/space/cleanup-executor.js';
import {
  StoreRecoveryCoordinatorError,
} from '../../src/core/store-recovery-coordinator.js';
import {
  WriteRecoveryCoordinator,
  WriteRecoveryCoordinatorError,
  type WriteRecoveryCoordinatorOperations,
  type WriteRecoveryProgress,
} from '../../src/core/write-recovery-coordinator.js';

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../src/utils/logger.js', () => loggerMocks);

const registryMigration = {
  referencesAdded: 4,
  referenceFieldsCleared: 5,
  sharedStoresAdded: 6,
  changed: true,
};

function createFixture(storePaths: Array<string | null> = ['/store-old', '/store-new']) {
  const events: string[] = [];
  let configRead = 0;
  const registry = {} as RegistryManager;
  const operations: WriteRecoveryCoordinatorOperations = {
    loadConfig: vi.fn(async (options) => {
      events.push(`config.load:${options.migrate}`);
      const storePath = storePaths[configRead++];
      return storePath === null ? null : { initialized: true, storePath };
    }),
    recoverProjectTransactions: vi.fn(async () => {
      events.push('project.recover');
      return 1;
    }),
    getRegistry: vi.fn(() => {
      events.push('registry.get');
      return registry;
    }),
    reloadRegistry: vi.fn(async () => {
      events.push('registry.reload');
    }),
    recoverStoreChanges: vi.fn(async (_registry, storePath) => {
      events.push(`store.recover:${storePath}`);
      return 2;
    }),
    recoverCleanup: vi.fn(async (_registry, storePath) => {
      events.push(`cleanup.recover:${storePath}`);
      return 3;
    }),
    recoverStoreMigrations: vi.fn(async () => {
      events.push('migration.recover');
      return 1;
    }),
    migrateRegistry: vi.fn(async (_registry, storePath) => {
      events.push(`registry.migrate:${storePath}`);
      return registryMigration;
    }),
  };
  return {
    coordinator: new WriteRecoveryCoordinator(operations),
    events,
    operations,
    registry,
  };
}

type Fixture = ReturnType<typeof createFixture>;
type OperationCallCounts = Record<keyof WriteRecoveryCoordinatorOperations, number>;

function expectOperationCallCounts(
  fixture: Fixture,
  expected: OperationCallCounts
): void {
  for (const [operation, count] of Object.entries(expected) as Array<
    [keyof WriteRecoveryCoordinatorOperations, number]
  >) {
    expect(fixture.operations[operation]).toHaveBeenCalledTimes(count);
  }
}

describe('WriteRecoveryCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('按固定顺序完成全部恢复，并以迁移后的 Store 执行历史 Registry 迁移', async () => {
    const { coordinator, events, operations, registry } = createFixture();
    const transactionRecovery = { onRecoveryStart: vi.fn() };
    const onMigrationProgress = vi.fn();

    const result = await coordinator.prepare({
      command: 'check-fix',
      transactionRecovery,
      onMigrationProgress,
    });

    expect(events).toEqual([
      'config.load:false',
      'project.recover',
      'registry.get',
      'registry.reload',
      'store.recover:/store-old',
      'cleanup.recover:/store-old',
      'migration.recover',
      'config.load:false',
      'registry.reload',
      'registry.migrate:/store-new',
    ]);
    expect(operations.recoverProjectTransactions).toHaveBeenCalledWith(transactionRecovery);
    expect(operations.recoverStoreMigrations).toHaveBeenCalledWith(registry, {
      source: 'write-recovery:check-fix',
      onProgress: onMigrationProgress,
    });
    expect(result).toEqual({
      registry,
      initialStorePath: '/store-old',
      storePath: '/store-new',
      recoveredProjectTransactions: 1,
      recoveredStoreChanges: 2,
      recoveredCleanupGroups: 3,
      recoveredStoreMigrations: 1,
      registryMigration,
    });
  });

  it('Store 未切换时仍在全部恢复后重新读取 Registry', async () => {
    const { coordinator, events } = createFixture(['/store', '/store']);

    const result = await coordinator.prepare({ command: 'link' });

    expect(result.initialStorePath).toBe('/store');
    expect(result.storePath).toBe('/store');
    expect(events.filter((event) => event === 'registry.reload')).toHaveLength(2);
    expect(events.at(-1)).toBe('registry.migrate:/store');
  });

  it('读取配置始终关闭配置迁移，并展开初始与最终 Store 中的主目录', async () => {
    const { coordinator, operations } = createFixture(['~/Dock-A', '~/Dock-B']);

    const result = await coordinator.prepare({ command: 'reset' });

    expect(operations.loadConfig).toHaveBeenNthCalledWith(1, { migrate: false });
    expect(operations.loadConfig).toHaveBeenNthCalledWith(2, { migrate: false });
    expect(result.initialStorePath).toMatch(/\/Dock-A$/);
    expect(result.storePath).toMatch(/\/Dock-B$/);
  });

  it('Store 分类恢复部分完成后保留完成数量并停止后续恢复', async () => {
    const { coordinator, events, operations } = createFixture();
    vi.mocked(operations.recoverStoreChanges).mockRejectedValueOnce(
      new StoreRecoveryCoordinatorError('general 恢复失败', {
        failedType: 'generalToPlatform',
        recoveredStoreChanges: 7,
      })
    );

    const thrown = await coordinator.prepare({ command: 'clean' }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(WriteRecoveryCoordinatorError);
    expect((thrown as WriteRecoveryCoordinatorError).cause).toBeInstanceOf(
      StoreRecoveryCoordinatorError
    );
    expect((thrown as WriteRecoveryCoordinatorError).progress).toEqual({
      stage: 'recover-store-changes',
      initialStorePath: '/store-old',
      recoveredProjectTransactions: 1,
      recoveredStoreChanges: 7,
    });
    expect(events).toEqual([
      'config.load:false',
      'project.recover',
      'registry.get',
      'registry.reload',
    ]);
  });

  it('Store 迁移后无法读取最终配置时保留此前全部恢复数量并停止 Registry 迁移', async () => {
    const { coordinator, operations } = createFixture(['/store-old', null]);

    const thrown = await coordinator.prepare({ command: 'migrate' }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(WriteRecoveryCoordinatorError);
    expect((thrown as WriteRecoveryCoordinatorError).progress).toEqual({
      stage: 'read-final-store',
      initialStorePath: '/store-old',
      recoveredProjectTransactions: 1,
      recoveredStoreChanges: 2,
      recoveredCleanupGroups: 3,
      recoveredStoreMigrations: 1,
    });
    expect(operations.reloadRegistry).toHaveBeenCalledOnce();
    expect(operations.migrateRegistry).not.toHaveBeenCalled();
  });

  it('Cleanup 恢复部分完成后保留完成组数并停止 Store 迁移', async () => {
    const { coordinator, operations } = createFixture();
    vi.mocked(operations.recoverCleanup).mockRejectedValueOnce(
      new CleanupExecutionError(
        'cleanup recovery interrupted',
        {
          recovery: { recoveredGroups: 5, completedPlanIds: ['plan-a'] },
        } as never
      )
    );

    const thrown = await coordinator.prepare({ command: 'reset' }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(WriteRecoveryCoordinatorError);
    expect((thrown as WriteRecoveryCoordinatorError).progress).toEqual({
      stage: 'recover-cleanup',
      initialStorePath: '/store-old',
      recoveredProjectTransactions: 1,
      recoveredStoreChanges: 2,
      recoveredCleanupGroups: 5,
    });
    expect(operations.recoverStoreMigrations).not.toHaveBeenCalled();
    expect(operations.migrateRegistry).not.toHaveBeenCalled();
  });

  it('最终 Registry 重读失败时停止历史登记迁移并保留全部恢复数量', async () => {
    const { coordinator, operations } = createFixture();
    vi.mocked(operations.reloadRegistry)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('final reload denied'));

    const thrown = await coordinator.prepare({ command: 'check-fix' }).catch(
      (err: unknown) => err
    );

    expect(thrown).toBeInstanceOf(WriteRecoveryCoordinatorError);
    expect((thrown as WriteRecoveryCoordinatorError).progress).toEqual({
      stage: 'reload-registry-after-recovery',
      initialStorePath: '/store-old',
      storePath: '/store-new',
      recoveredProjectTransactions: 1,
      recoveredStoreChanges: 2,
      recoveredCleanupGroups: 3,
      recoveredStoreMigrations: 1,
    });
    expect(operations.migrateRegistry).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    setup: () => { fixture: Fixture; failure: Error };
    expectedProgress: WriteRecoveryProgress;
    expectedCalls: OperationCallCounts;
  }>([
    {
      name: '项目事务恢复失败',
      setup: () => {
        const fixture = createFixture();
        const failure = new Error('project recovery denied');
        vi.mocked(fixture.operations.recoverProjectTransactions).mockRejectedValueOnce(failure);
        return { fixture, failure };
      },
      expectedProgress: {
        stage: 'recover-project-transactions',
        initialStorePath: '/store-old',
      },
      expectedCalls: {
        loadConfig: 1,
        recoverProjectTransactions: 1,
        getRegistry: 0,
        reloadRegistry: 0,
        recoverStoreChanges: 0,
        recoverCleanup: 0,
        recoverStoreMigrations: 0,
        migrateRegistry: 0,
      },
    },
    {
      name: 'Store 变更恢复失败',
      setup: () => {
        const fixture = createFixture();
        const failure = new Error('store recovery denied');
        vi.mocked(fixture.operations.recoverStoreChanges).mockRejectedValueOnce(failure);
        return { fixture, failure };
      },
      expectedProgress: {
        stage: 'recover-store-changes',
        initialStorePath: '/store-old',
        recoveredProjectTransactions: 1,
      },
      expectedCalls: {
        loadConfig: 1,
        recoverProjectTransactions: 1,
        getRegistry: 1,
        reloadRegistry: 1,
        recoverStoreChanges: 1,
        recoverCleanup: 0,
        recoverStoreMigrations: 0,
        migrateRegistry: 0,
      },
    },
    {
      name: 'Cleanup 恢复失败',
      setup: () => {
        const fixture = createFixture();
        const failure = new Error('cleanup recovery denied');
        vi.mocked(fixture.operations.recoverCleanup).mockRejectedValueOnce(failure);
        return { fixture, failure };
      },
      expectedProgress: {
        stage: 'recover-cleanup',
        initialStorePath: '/store-old',
        recoveredProjectTransactions: 1,
        recoveredStoreChanges: 2,
      },
      expectedCalls: {
        loadConfig: 1,
        recoverProjectTransactions: 1,
        getRegistry: 1,
        reloadRegistry: 1,
        recoverStoreChanges: 1,
        recoverCleanup: 1,
        recoverStoreMigrations: 0,
        migrateRegistry: 0,
      },
    },
    {
      name: 'Store 迁移恢复失败',
      setup: () => {
        const fixture = createFixture();
        const failure = new Error('store migration denied');
        vi.mocked(fixture.operations.recoverStoreMigrations).mockRejectedValueOnce(failure);
        return { fixture, failure };
      },
      expectedProgress: {
        stage: 'recover-store-migrations',
        initialStorePath: '/store-old',
        recoveredProjectTransactions: 1,
        recoveredStoreChanges: 2,
        recoveredCleanupGroups: 3,
      },
      expectedCalls: {
        loadConfig: 1,
        recoverProjectTransactions: 1,
        getRegistry: 1,
        reloadRegistry: 1,
        recoverStoreChanges: 1,
        recoverCleanup: 1,
        recoverStoreMigrations: 1,
        migrateRegistry: 0,
      },
    },
    {
      name: '最终配置读取失败',
      setup: () => {
        const fixture = createFixture();
        const failure = new Error('final config denied');
        vi.mocked(fixture.operations.loadConfig)
          .mockResolvedValueOnce({ initialized: true, storePath: '/store-old' })
          .mockRejectedValueOnce(failure);
        return { fixture, failure };
      },
      expectedProgress: {
        stage: 'read-final-store',
        initialStorePath: '/store-old',
        recoveredProjectTransactions: 1,
        recoveredStoreChanges: 2,
        recoveredCleanupGroups: 3,
        recoveredStoreMigrations: 1,
      },
      expectedCalls: {
        loadConfig: 2,
        recoverProjectTransactions: 1,
        getRegistry: 1,
        reloadRegistry: 1,
        recoverStoreChanges: 1,
        recoverCleanup: 1,
        recoverStoreMigrations: 1,
        migrateRegistry: 0,
      },
    },
    {
      name: '最终 Registry 重读失败',
      setup: () => {
        const fixture = createFixture();
        const failure = new Error('final registry reload denied');
        vi.mocked(fixture.operations.reloadRegistry)
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(failure);
        return { fixture, failure };
      },
      expectedProgress: {
        stage: 'reload-registry-after-recovery',
        initialStorePath: '/store-old',
        storePath: '/store-new',
        recoveredProjectTransactions: 1,
        recoveredStoreChanges: 2,
        recoveredCleanupGroups: 3,
        recoveredStoreMigrations: 1,
      },
      expectedCalls: {
        loadConfig: 2,
        recoverProjectTransactions: 1,
        getRegistry: 1,
        reloadRegistry: 2,
        recoverStoreChanges: 1,
        recoverCleanup: 1,
        recoverStoreMigrations: 1,
        migrateRegistry: 0,
      },
    },
    {
      name: '历史 Registry 迁移失败',
      setup: () => {
        const fixture = createFixture();
        const failure = new Error('registry migration denied');
        vi.mocked(fixture.operations.migrateRegistry).mockRejectedValueOnce(failure);
        return { fixture, failure };
      },
      expectedProgress: {
        stage: 'migrate-registry-history',
        initialStorePath: '/store-old',
        storePath: '/store-new',
        recoveredProjectTransactions: 1,
        recoveredStoreChanges: 2,
        recoveredCleanupGroups: 3,
        recoveredStoreMigrations: 1,
      },
      expectedCalls: {
        loadConfig: 2,
        recoverProjectTransactions: 1,
        getRegistry: 1,
        reloadRegistry: 2,
        recoverStoreChanges: 1,
        recoverCleanup: 1,
        recoverStoreMigrations: 1,
        migrateRegistry: 1,
      },
    },
  ])('$name 时保留此前进度并停止后续阶段', async ({ setup, expectedProgress, expectedCalls }) => {
    const { fixture, failure } = setup();

    const thrown = await fixture.coordinator
      .prepare({ command: 'stage-failure-test' })
      .catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(WriteRecoveryCoordinatorError);
    expect((thrown as WriteRecoveryCoordinatorError).cause).toBe(failure);
    expect((thrown as WriteRecoveryCoordinatorError).progress).toEqual(expectedProgress);
    expectOperationCallCounts(fixture, expectedCalls);
  });

  it('缺少命令来源时在读取配置前拒绝执行', async () => {
    const { coordinator, operations } = createFixture();

    await expect(coordinator.prepare({ command: '  ' })).rejects.toThrow(
      '写入恢复协调器缺少命令来源'
    );

    expect(operations.loadConfig).not.toHaveBeenCalled();
    expect(operations.recoverProjectTransactions).not.toHaveBeenCalled();
  });

  it('日志包含 Store 切换、各恢复数量、失败阶段和原始异常', async () => {
    const { coordinator } = createFixture();
    await coordinator.prepare({ command: 'unlink' });

    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        'initialStore=/store-old, store=/store-new, storeSwitched=true, recoveredProjectTransactions=1'
      )
    );

    loggerMocks.debug.mockClear();
    const failedFixture = createFixture();
    vi.mocked(failedFixture.operations.recoverCleanup).mockRejectedValueOnce(
      new Error('cleanup denied')
    );
    const failedCoordinator = failedFixture.coordinator;
    await expect(failedCoordinator.prepare({ command: 'unlink' })).rejects.toThrow(
      'cleanup denied'
    );
    expect(loggerMocks.error).toHaveBeenCalledWith(
      expect.stringContaining(
        'stage=recover-cleanup, initialStore=/store-old, store=unknown'
      )
    );
    expect(loggerMocks.error).toHaveBeenCalledWith(expect.stringContaining('message=cleanup denied'));
  });
});
