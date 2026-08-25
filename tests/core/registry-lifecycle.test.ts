import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const order: string[] = [];
  const registry = {
    load: vi.fn(async () => {
      order.push('registry.load');
    }),
    reload: vi.fn(async () => {
      order.push('registry.reload');
    }),
    listProjects: vi.fn(() => []),
    listStores: vi.fn(() => []),
  };
  return {
    order,
    registry,
    assertNoPendingTransactions: vi.fn(async () => {
      order.push('transaction.assert');
    }),
    recoverPendingTransactions: vi.fn(async () => {
      order.push('transaction.recover');
      return 2;
    }),
    recoverStoreChanges: vi.fn(async () => {
      order.push('store.recover');
      return 3;
    }),
    migrateRegistry: vi.fn(async () => {
      order.push('registry.migrate');
      return {
        referencesAdded: 4,
        referenceFieldsCleared: 5,
        sharedStoresAdded: 6,
        changed: true,
      };
    }),
    debugLog: vi.fn(),
    errorLog: vi.fn(),
  };
});

vi.mock('../../src/core/registry.js', () => ({
  getRegistry: vi.fn(() => mocks.registry),
}));

vi.mock('../../src/core/transaction.js', () => ({
  Transaction: class {
    static assertNoPendingTransactions = mocks.assertNoPendingTransactions;
    static recoverPendingTransactions = mocks.recoverPendingTransactions;
  },
}));

vi.mock('../../src/core/store-import.js', () => ({
  StoreImportService: class {
    static recoverPending = mocks.recoverStoreChanges;
  },
}));

vi.mock('../../src/core/registry-migration.js', () => ({
  migrateLegacyRegistry: mocks.migrateRegistry,
}));

vi.mock('../../src/core/platform.js', () => ({
  getRegistryPath: vi.fn(() => '/config/registry.json'),
}));

vi.mock('../../src/utils/logger.js', () => ({
  debug: mocks.debugLog,
  error: mocks.errorLog,
}));

describe('Registry 生命周期', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.debugLog.mockReset();
    mocks.errorLog.mockReset();
    mocks.order.length = 0;
  });

  it('成功结果日志异常不改变只读打开和写入准备结果', async () => {
    mocks.debugLog.mockImplementation(() => {
      throw new Error('debug logger failed');
    });
    const fallbackLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { openRegistryReadOnly, prepareRegistryForWrite } =
      await import('../../src/core/registry-lifecycle.js');

    const readRegistry = await openRegistryReadOnly({ command: 'dashboard' });
    const writeResult = await prepareRegistryForWrite({ command: 'link', storeRoot: '/store' });

    expect(readRegistry).toBe(mocks.registry);
    expect(writeResult).toMatchObject({
      registry: mocks.registry,
      recoveredProjectTransactions: 2,
      recoveredStoreChanges: 3,
      migration: { changed: true },
    });
    expect(mocks.order).toEqual([
      'transaction.assert',
      'registry.load',
      'transaction.recover',
      'registry.reload',
      'store.recover',
      'registry.migrate',
    ]);
    expect(fallbackLog).toHaveBeenCalled();
  });

  it('失败结果日志异常不覆盖只读异常和写入准备阶段异常', async () => {
    const readFailure = new Error('transaction journal corrupted');
    mocks.assertNoPendingTransactions.mockRejectedValueOnce(readFailure);
    mocks.debugLog.mockImplementation(() => {
      throw new Error('debug logger failed');
    });
    mocks.errorLog.mockImplementation(() => {
      throw new Error('error logger failed');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { openRegistryReadOnly, prepareRegistryForWrite, RegistryWritePreparationError } =
      await import('../../src/core/registry-lifecycle.js');

    await expect(openRegistryReadOnly({ command: 'status' })).rejects.toBe(readFailure);

    const writeFailure = new Error('store recovery failed');
    mocks.recoverStoreChanges.mockRejectedValueOnce(writeFailure);
    const thrown = await prepareRegistryForWrite({ command: 'clean', storeRoot: '/store' }).catch(
      (err: unknown) => err
    );

    expect(thrown).toBeInstanceOf(RegistryWritePreparationError);
    expect((thrown as InstanceType<typeof RegistryWritePreparationError>).cause).toBe(writeFailure);
    expect((thrown as InstanceType<typeof RegistryWritePreparationError>).progress).toEqual({
      stage: 'recover-store-changes',
      recoveredProjectTransactions: 2,
      migrationState: 'not-started',
    });
    expect(mocks.migrateRegistry).not.toHaveBeenCalled();
  });

  it('只读打开先检查项目事务，再纯读取 Registry', async () => {
    const { openRegistryReadOnly } = await import('../../src/core/registry-lifecycle.js');

    const registry = await openRegistryReadOnly({ command: 'dashboard' });

    expect(registry).toBe(mocks.registry);
    expect(mocks.order).toEqual(['transaction.assert', 'registry.load']);
    expect(mocks.recoverPendingTransactions).not.toHaveBeenCalled();
    expect(mocks.recoverStoreChanges).not.toHaveBeenCalled();
    expect(mocks.migrateRegistry).not.toHaveBeenCalled();
  });

  it('只读项目事务检查失败时不读取 Registry', async () => {
    mocks.assertNoPendingTransactions.mockImplementationOnce(async () => {
      mocks.order.push('transaction.assert');
      throw new Error('transaction journal corrupted');
    });
    const { openRegistryReadOnly } = await import('../../src/core/registry-lifecycle.js');

    await expect(openRegistryReadOnly({ command: 'status' })).rejects.toThrow(
      'transaction journal corrupted'
    );

    expect(mocks.order).toEqual(['transaction.assert']);
    expect(mocks.registry.load).not.toHaveBeenCalled();
  });

  it('写入准备按照项目事务、重新读取、Store 恢复、历史迁移的固定顺序执行', async () => {
    const recoveryOptions = { onRecoveryStart: vi.fn() };
    const { prepareRegistryForWrite } = await import('../../src/core/registry-lifecycle.js');

    const result = await prepareRegistryForWrite({
      command: 'link',
      storeRoot: '/store',
      transactionRecovery: recoveryOptions,
    });

    expect(mocks.order).toEqual([
      'transaction.recover',
      'registry.reload',
      'store.recover',
      'registry.migrate',
    ]);
    expect(mocks.recoverPendingTransactions).toHaveBeenCalledWith(recoveryOptions);
    expect(mocks.recoverStoreChanges).toHaveBeenCalledWith(mocks.registry, '/store');
    expect(mocks.migrateRegistry).toHaveBeenCalledWith(mocks.registry, '/store');
    expect(result).toEqual({
      registry: mocks.registry,
      recoveredProjectTransactions: 2,
      recoveredStoreChanges: 3,
      migration: {
        referencesAdded: 4,
        referenceFieldsCleared: 5,
        sharedStoresAdded: 6,
        changed: true,
      },
    });
  });

  it('项目事务恢复后始终强制重新读取 Registry', async () => {
    const { prepareRegistryForWrite } = await import('../../src/core/registry-lifecycle.js');

    await prepareRegistryForWrite({ command: 'clean', storeRoot: '/store' });

    expect(mocks.registry.reload).toHaveBeenCalledOnce();
    expect(mocks.registry.load).not.toHaveBeenCalled();
    expect(mocks.order.slice(0, 2)).toEqual(['transaction.recover', 'registry.reload']);
  });

  it.each([
    {
      stage: '项目事务恢复',
      reject: () =>
        mocks.recoverPendingTransactions.mockImplementationOnce(async () => {
          mocks.order.push('transaction.recover');
          throw new Error('tx failed');
        }),
      expectedOrder: ['transaction.recover'],
    },
    {
      stage: 'Registry 重新读取',
      reject: () =>
        mocks.registry.reload.mockImplementationOnce(async () => {
          mocks.order.push('registry.reload');
          throw new Error('reload failed');
        }),
      expectedOrder: ['transaction.recover', 'registry.reload'],
    },
    {
      stage: 'Store 变更恢复',
      reject: () =>
        mocks.recoverStoreChanges.mockImplementationOnce(async () => {
          mocks.order.push('store.recover');
          throw new Error('store failed');
        }),
      expectedOrder: ['transaction.recover', 'registry.reload', 'store.recover'],
    },
    {
      stage: '历史迁移',
      reject: () =>
        mocks.migrateRegistry.mockImplementationOnce(async () => {
          mocks.order.push('registry.migrate');
          throw new Error('migration failed');
        }),
      expectedOrder: [
        'transaction.recover',
        'registry.reload',
        'store.recover',
        'registry.migrate',
      ],
    },
  ])('$stage 失败后立即停止后续步骤', async ({ reject, expectedOrder }) => {
    reject();
    const { prepareRegistryForWrite } = await import('../../src/core/registry-lifecycle.js');

    await expect(
      prepareRegistryForWrite({ command: 'check', storeRoot: '/store' })
    ).rejects.toThrow();

    expect(mocks.order).toEqual(expectedOrder);
  });

  it('Store 恢复失败时不执行历史迁移', async () => {
    mocks.recoverStoreChanges.mockRejectedValueOnce(new Error('store failed'));
    const { prepareRegistryForWrite } = await import('../../src/core/registry-lifecycle.js');

    await expect(
      prepareRegistryForWrite({ command: 'migrate', storeRoot: '/store' })
    ).rejects.toThrow('store failed');

    expect(mocks.migrateRegistry).not.toHaveBeenCalled();
  });

  it('Store 恢复部分完成后在写入准备错误中保留完成数量', async () => {
    const { StoreRecoveryCoordinatorError } =
      await import('../../src/core/store-recovery-coordinator.js');
    mocks.recoverStoreChanges.mockRejectedValueOnce(
      new StoreRecoveryCoordinatorError(
        'general to platform failed',
        { failedType: 'generalToPlatform', recoveredStoreChanges: 2 }
      )
    );
    const { prepareRegistryForWrite, RegistryWritePreparationError } =
      await import('../../src/core/registry-lifecycle.js');

    const thrown = await prepareRegistryForWrite({
      command: 'link',
      storeRoot: '/store',
    }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RegistryWritePreparationError);
    expect((thrown as InstanceType<typeof RegistryWritePreparationError>).progress).toEqual({
      stage: 'recover-store-changes',
      recoveredProjectTransactions: 2,
      recoveredStoreChanges: 2,
      migrationState: 'not-started',
    });
    expect(mocks.migrateRegistry).not.toHaveBeenCalled();
  });

  it('同一 Registry 实例可先只读打开，再执行完整写入准备', async () => {
    const { openRegistryReadOnly, prepareRegistryForWrite } =
      await import('../../src/core/registry-lifecycle.js');

    const readRegistry = await openRegistryReadOnly({ command: 'dashboard' });
    const writeResult = await prepareRegistryForWrite({ command: 'link', storeRoot: '/store' });

    expect(readRegistry).toBe(mocks.registry);
    expect(writeResult.registry).toBe(mocks.registry);
    expect(mocks.order).toEqual([
      'transaction.assert',
      'registry.load',
      'transaction.recover',
      'registry.reload',
      'store.recover',
      'registry.migrate',
    ]);
  });
});
