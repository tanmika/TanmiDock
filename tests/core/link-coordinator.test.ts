import { describe, expect, it, vi } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import {
  WriteRecoveryCoordinatorError,
  type WriteRecoveryPreparationResult,
} from '../../src/core/write-recovery-coordinator.js';
import type { Transaction } from '../../src/core/transaction.js';
import { LinkLayoutConversionCoordinator } from '../../src/core/link/layout-conversion-coordinator.js';
import {
  LinkCoordinator,
  LinkCoordinatorError,
  defaultLinkCoordinatorOperations,
  type LinkCoordinatorOperations,
  type LinkCoordinatorRequest,
} from '../../src/core/link/coordinator.js';
import { LinkRegistryCommitError } from '../../src/core/link/registry-committer.js';
import { LinkPostCommitError } from '../../src/core/link/post-commit-coordinator.js';
import type { LinkScopeCompletedResult } from '../../src/core/link/types.js';

function preparedWriteRecovery(
  registry: RegistryManager,
  overrides: Partial<WriteRecoveryPreparationResult> = {}
): WriteRecoveryPreparationResult {
  return {
    registry,
    initialStorePath: '/store',
    storePath: '/store',
    recoveredProjectTransactions: 0,
    recoveredStoreChanges: 0,
    recoveredCleanupGroups: 0,
    recoveredStoreMigrations: 0,
    registryMigration: {
      referencesAdded: 0,
      referenceFieldsCleared: 0,
      sharedStoresAdded: 0,
      changed: false,
    },
    ...overrides,
  };
}

function completed(platforms = ['macOS']): LinkScopeCompletedResult {
  return {
    status: 'completed',
    linkedDeps: [],
    nestedLinkedDeps: [],
    implicitStoreReferences: [],
    downloadedLibs: [],
    savedBytes: 0,
    finalLinkPlatforms: platforms,
    stats: { linked: 0, relink: 0, replace: 0, absorb: 0, missing: 0, linkNew: 0 },
  };
}

function createTransaction(events: string[]) {
  let status: 'pending' | 'committed' | 'rolledback' = 'pending';
  return {
    id: 'tx-1',
    begin: vi.fn(async () => { events.push('transaction-begin'); }),
    commit: vi.fn(async () => { status = 'committed'; }),
    rollback: vi.fn(async () => { events.push('transaction-rollback'); status = 'rolledback'; return []; }),
    getStatus: vi.fn(() => status),
  } as unknown as Transaction;
}

function createRegistry(events: string[]) {
  return {
    getProjectByPath: vi.fn(() => undefined),
    listProjects: vi.fn(() => []),
    hashPath: vi.fn(() => 'project-hash'),
    getProject: vi.fn(() => undefined),
    snapshotPersistedState: vi.fn(() => {
      events.push('registry-snapshot');
      return { version: '1', projects: {}, libraries: {}, stores: {}, manualUnavailablePlatforms: {} };
    }),
    restoreState: vi.fn(() => { events.push('registry-restore'); }),
  } as unknown as RegistryManager;
}

function createLayoutCoordinator(
  generalCleanup = vi.fn(async () => undefined),
  platformCleanup = vi.fn(async () => undefined)
) {
  return {
    generalQueue: { list: vi.fn(() => []), cleanup: generalCleanup },
    platformQueue: { list: vi.fn(() => []), cleanup: platformCleanup },
  } as unknown as LinkLayoutConversionCoordinator;
}

function registryCommitError(originalError: Error) {
  return new LinkRegistryCommitError({
    requestId: 'commit-1',
    stage: 'save-registry',
    operation: 'save-project-registry',
    registryMemoryState: 'restored-from-persisted-snapshot',
    registryFileState: 'restored-by-transaction',
    transactionStatus: 'rolledback',
    rollback: { attempted: true, errors: [], finalStatus: 'rolledback' },
    storeRecovery: 'completed-no-pending',
    originalError,
  });
}

function request(dryRun = false): LinkCoordinatorRequest {
  return {
    requestId: 'request-1',
    projectPath: '/project',
    options: {
      platform: ['macOS'],
      yes: true,
      download: false,
      dryRun,
      submodules: true,
      interactive: false,
    },
    interaction: {} as LinkCoordinatorRequest['interaction'],
    presentation: { present: vi.fn() },
    scopeCoordinatorPresentation: { present: vi.fn() },
    scopePresentation: { present: vi.fn() },
    scopeProgress: {} as LinkCoordinatorRequest['scopeProgress'],
    postCommitPresentation: { present: vi.fn() },
    createRegistryRecoveryPresentation: () => ({ observe: vi.fn(), presentFailure: vi.fn() }),
    checkForUpdates: vi.fn(),
  };
}

function operations(
  events: string[],
  tx: Transaction,
  registry: RegistryManager,
  overrides: Partial<LinkCoordinatorOperations> = {}
): LinkCoordinatorOperations {
  const scopeResult = completed();
  return {
    ...defaultLinkCoordinatorOperations,
    resolveProjectRoot: vi.fn(async () => ({
      absolutePath: '/project',
      normalizedPath: '/project',
      configPath: '/project/codepac-dep.json',
    })),
    loadConfig: vi.fn(async () => ({ concurrency: 2, gitLightweightDownload: true })),
    checkConfigVersion: vi.fn(() => 'current'),
    getStorePath: vi.fn(async () => '/store'),
    prepareWriteRecovery: vi.fn(async () => {
      events.push('registry-prepare');
      return preparedWriteRecovery(registry);
    }),
    openRegistryReadOnly: vi.fn(async () => {
      events.push('registry-read-only');
      return registry;
    }),
    listPendingTransactions: vi.fn(async () => []),
    stat: vi.fn(async () => ({ isDirectory: () => true })),
    discoverProjectConfigs: vi.fn(async () => ({
      mainConfig: '/project/codepac-dep.json',
      optionalConfigs: [],
    })) as LinkCoordinatorOperations['discoverProjectConfigs'],
    discoverSubmodules: vi.fn(async () => []),
    createPlanningService: vi.fn(() => ({
      prepare: vi.fn(async () => {
        events.push('dependency-preflight');
        return {
          projectRoot: '/project',
          nodes: [],
          diagnostics: [],
          requestConflicts: [],
          deferredDiagnostics: [],
        };
      }),
    })) as LinkCoordinatorOperations['createPlanningService'],
    createSpaceService: vi.fn(
      () => ({} as ReturnType<LinkCoordinatorOperations['createSpaceService']>)
    ),
    createTransaction: vi.fn(() => tx),
    createProjectCoordinator: vi.fn(() => ({})) as LinkCoordinatorOperations['createProjectCoordinator'],
    createLayoutCoordinator: vi.fn(() => new LinkLayoutConversionCoordinator()),
    createScopeExecutor: vi.fn(() => ({ execute: vi.fn() })) as LinkCoordinatorOperations['createScopeExecutor'],
    executeScopes: vi.fn(async () => {
      events.push('scope-execution');
      return { status: 'completed', mainResult: scopeResult, subResults: [] };
    }),
    commitRegistry: vi.fn(async () => {
      events.push('registry-commit');
      await tx.commit();
      return {
        status: 'committed',
        requestId: 'commit-1',
        project: {} as never,
        references: { added: [], removed: [], retained: [] },
        retainedHistoricalDependencies: 0,
        conversions: [],
        commitCall: 'completed',
      };
    }),
    executePostCommit: vi.fn(async () => {
      events.push('post-commit');
      return {
        status: 'completed',
        completion: {
          main: { scopeName: '主项目', scopePath: 'main', topLevelCount: 0, nestedCount: 0, totalCount: 0 },
          submodules: [],
          totalLinked: 0,
          savedBytes: 0,
        },
        space: { physicalBytes: 0, unreferencedCount: 0, unreferencedBytes: 0 },
        capacityCleanup: { status: 'not-applicable' },
      };
    }),
    recoverStoreImports: vi.fn(async () => 0),
    now: () => new Date('2026-08-21T00:00:00.000Z'),
    ...overrides,
  };
}

describe('LinkCoordinator', () => {
  it('按事务前准备、事务、作用域、登记提交和提交后处理的唯一顺序执行', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const ops = operations(events, tx, registry);

    const result = await new LinkCoordinator(ops).execute(request());

    expect(result.status).toBe('completed');
    expect(events).toEqual([
      'registry-prepare',
      'dependency-preflight',
      'transaction-begin',
      'registry-snapshot',
      'scope-execution',
      'registry-commit',
      'post-commit',
    ]);
    expect(tx.getStatus()).toBe('committed');
  });

  it('统一准备切换 Store 后全部后续业务只使用最终 Store', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const spaceService = {} as ReturnType<LinkCoordinatorOperations['createSpaceService']>;
    const ops = operations(events, tx, registry, {
      getStorePath: vi.fn(async () => '/store-a'),
      prepareWriteRecovery: vi.fn(async () => preparedWriteRecovery(registry, {
        initialStorePath: '/store-a',
        storePath: '/store-b',
        recoveredStoreMigrations: 1,
      })),
      createTransaction: vi.fn((projectRoot, storePath) => {
        expect(projectRoot).toBe('/project');
        expect(storePath).toBe('/store-b');
        return tx;
      }),
      executeScopes: vi.fn(async (input) => {
        expect(input.mainRequest.storePath).toBe('/store-b');
        return { status: 'completed', mainResult: completed(), subResults: [] };
      }),
      commitRegistry: vi.fn(async (input) => {
        expect(input.storePath).toBe('/store-b');
        await tx.commit();
        return {
          status: 'committed',
          requestId: 'commit-1',
          project: {} as never,
          references: { added: [], removed: [], retained: [] },
          retainedHistoricalDependencies: 0,
          conversions: [],
          commitCall: 'completed',
        };
      }),
      createSpaceService: vi.fn((receivedRegistry, storePath) => {
        expect(receivedRegistry).toBe(registry);
        expect(storePath).toBe('/store-b');
        return spaceService;
      }),
      executePostCommit: vi.fn(async (input) => {
        expect(input.storePath).toBe('/store-b');
        expect(input.spaceService).toBe(spaceService);
        return {
          status: 'completed',
          completion: {
            main: {
              scopeName: '主项目',
              scopePath: 'main',
              topLevelCount: 0,
              nestedCount: 0,
              totalCount: 0,
            },
            submodules: [],
            totalLinked: 0,
            savedBytes: 0,
          },
          space: { physicalBytes: 0, unreferencedCount: 0, unreferencedBytes: 0 },
          capacityCleanup: { status: 'not-applicable' },
        };
      }),
    });

    await expect(new LinkCoordinator(ops).execute(request())).resolves.toMatchObject({
      status: 'completed',
    });

    expect(ops.prepareWriteRecovery).toHaveBeenCalledOnce();
    expect(ops.createTransaction).toHaveBeenCalledWith('/project', '/store-b');
    expect(ops.createSpaceService).toHaveBeenCalledWith(registry, '/store-b');
    expect(ops.commitRegistry).toHaveBeenCalledOnce();
    expect(ops.executePostCommit).toHaveBeenCalledOnce();
  });

  it('dry-run 使用只读 Registry、执行作用域且跳过所有写入阶段', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const ops = operations(events, tx, registry, {
      executeScopes: vi.fn(async () => {
        events.push('scope-execution');
        return { status: 'dry-run-completed', mainResult: completed() };
      }),
    });

    const result = await new LinkCoordinator(ops).execute(request(true));

    expect(result.status).toBe('dry-run-completed');
    expect(events).toEqual(['registry-read-only', 'dependency-preflight', 'scope-execution']);
    expect(ops.loadConfig).toHaveBeenCalledWith({ migrate: false });
    expect(ops.prepareWriteRecovery).not.toHaveBeenCalled();
    expect(ops.createTransaction).not.toHaveBeenCalled();
    expect(ops.createProjectCoordinator).not.toHaveBeenCalled();
    expect(ops.commitRegistry).not.toHaveBeenCalled();
    expect(ops.executePostCommit).not.toHaveBeenCalled();
  });

  it('事务前平台选择取消直接返回且不创建事务', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const ops = operations(events, tx, registry);
    const input = request();
    input.options.platform = undefined;
    input.options.yes = false;
    input.options.interactive = true;
    input.interaction = {
      selectPlatforms: vi.fn(async () => Symbol.for('tanmi-dock.link-interaction-cancelled')),
    } as unknown as LinkCoordinatorRequest['interaction'];

    const result = await new LinkCoordinator(ops).execute(input);

    expect(result.status).toBe('cancelled');
    expect(ops.createTransaction).not.toHaveBeenCalled();
    expect(ops.executeScopes).not.toHaveBeenCalled();
    expect(ops.commitRegistry).not.toHaveBeenCalled();
  });

  it('历史事务恢复展示异常不阻止准备完成后的链接流程', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const input = request();
    vi.mocked(input.presentation.present).mockImplementation((event) => {
      if (event.type.startsWith('historical-transaction-recovery-')) {
        throw new Error(`presentation failed: ${event.type}`);
      }
    });
    const ops = operations(events, tx, registry, {
      prepareWriteRecovery: vi.fn(async (options) => {
        options.transactionRecovery?.onRecoveryStart?.(tx);
        options.transactionRecovery?.onRecoveryComplete?.(tx);
        return preparedWriteRecovery(registry, { recoveredProjectTransactions: 1 });
      }),
    });

    await expect(new LinkCoordinator(ops).execute(input)).resolves.toMatchObject({
      status: 'completed',
    });
  });

  it('历史事务恢复中断展示异常不替代准备阶段主要异常', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const primary = new Error('historical recovery failed');
    const input = request();
    vi.mocked(input.presentation.present).mockImplementation((event) => {
      if (event.type.startsWith('historical-transaction-recovery-')) {
        throw new Error(`presentation failed: ${event.type}`);
      }
    });
    const ops = operations(events, tx, registry, {
      prepareWriteRecovery: vi.fn(async (options) => {
        options.transactionRecovery?.onRecoveryStart?.(tx);
        throw primary;
      }),
    });

    const result = await new LinkCoordinator(ops).execute(input).catch((error) => error);

    expect(result).toBeInstanceOf(LinkCoordinatorError);
    expect(result.originalError).toBe(primary);
    expect(result.transactionId).toBe('not-created');
    expect(ops.createTransaction).not.toHaveBeenCalled();
  });

  it('作用域取消只执行一次整体恢复并跳过登记提交和提交后处理', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const ops = operations(events, tx, registry, {
      executeScopes: vi.fn(async () => {
        events.push('scope-execution');
        return {
          status: 'cancelled',
          cancellation: {
            result: {
              status: 'cancelled',
              scopeName: '主项目',
              stage: 'extra-platform-selection',
              reason: 'user-cancelled',
            },
            scopePath: 'main',
            completedSubmodules: [],
            remainingSubmodules: ['modules/a'],
          },
        };
      }),
    });

    const result = await new LinkCoordinator(ops).execute(request());

    expect(result.status).toBe('cancelled');
    expect(tx.rollback).toHaveBeenCalledOnce();
    expect(events.filter((event) => event === 'registry-restore')).toHaveLength(1);
    expect(ops.commitRegistry).not.toHaveBeenCalled();
    expect(ops.executePostCommit).not.toHaveBeenCalled();
  });

  it('提交器报告提交调用异常但事务真实状态 committed 时继续提交后处理', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const ops = operations(events, tx, registry, {
      commitRegistry: vi.fn(async () => {
        events.push('registry-commit');
        await tx.commit();
        return {
          status: 'committed',
          requestId: 'commit-1',
          project: {} as never,
          references: { added: [], removed: [], retained: [] },
          retainedHistoricalDependencies: 0,
          conversions: [],
          commitCall: 'threw-after-commit',
          deferredIssue: new Error('commit cleanup failed'),
        };
      }),
    });

    const result = await new LinkCoordinator(ops).execute(request());

    expect(result.status).toBe('completed');
    expect(events.slice(-2)).toEqual(['registry-commit', 'post-commit']);
    expect(tx.rollback).not.toHaveBeenCalled();
  });

  it('普通失败在项目回滚完整后恢复 Store', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const failure = new Error('scope failed');
    const ops = operations(events, tx, registry, {
      executeScopes: vi.fn(async () => { throw failure; }),
    });

    const result = await new LinkCoordinator(ops).execute(request()).catch((error) => error);

    expect(result).toBeInstanceOf(LinkCoordinatorError);
    expect(result.originalError).toBe(failure);
    expect(tx.rollback).toHaveBeenCalledOnce();
    expect(ops.recoverStoreImports).toHaveBeenCalledOnce();
  });

  it('普通失败的项目回滚不完整时保留 Store 现场', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    vi.mocked(tx.rollback).mockResolvedValueOnce(['restore failed']);
    const registry = createRegistry(events);
    const ops = operations(events, tx, registry, {
      executeScopes: vi.fn(async () => { throw new Error('scope failed'); }),
    });

    await expect(new LinkCoordinator(ops).execute(request())).rejects.toBeInstanceOf(
      LinkCoordinatorError
    );

    expect(tx.rollback).toHaveBeenCalledOnce();
    expect(ops.recoverStoreImports).not.toHaveBeenCalled();
  });

  it('LinkRegistryCommitError 使用提交器恢复结果且不重复回滚', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const primary = new Error('registry save failed');
    const commitFailure = registryCommitError(primary);
    const ops = operations(events, tx, registry, {
      commitRegistry: vi.fn(async () => {
        await tx.rollback();
        throw commitFailure;
      }),
    });

    const result = await new LinkCoordinator(ops).execute(request()).catch((error) => error);

    expect(result).toMatchObject({
      originalError: primary,
      transactionStatus: 'rolledback',
      projectRegistrationState: 'restored',
      registryCommitRecovery: {
        memoryState: 'restored-from-persisted-snapshot',
        fileState: 'restored-by-transaction',
      },
      storeRecoveryState: 'completed-no-pending',
    });
    expect(tx.rollback).toHaveBeenCalledOnce();
    expect(ops.recoverStoreImports).not.toHaveBeenCalled();
  });

  it('Registry 两个失败展示参与者互不阻断且不影响下载清理', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const failure = registryCommitError(new Error('registry save failed'));
    const generalCleanup = vi.fn(async () => undefined);
    const platformCleanup = vi.fn(async () => undefined);
    const recoveryFailurePresentation = vi.fn(() => { throw new Error('recovery presentation failed'); });
    const input = request();
    vi.mocked(input.presentation.present).mockImplementation((event) => {
      if (event.type === 'registry-commit-failed') throw new Error('command presentation failed');
    });
    input.createRegistryRecoveryPresentation = () => ({
      observe: vi.fn(),
      presentFailure: recoveryFailurePresentation,
    });
    const ops = operations(events, tx, registry, {
      createLayoutCoordinator: vi.fn(() => createLayoutCoordinator(generalCleanup, platformCleanup)),
      commitRegistry: vi.fn(async () => {
        await tx.rollback();
        throw failure;
      }),
    });

    const result = await new LinkCoordinator(ops).execute(input).catch((error) => error);

    expect(result.originalError).toBe(failure.originalError);
    expect(recoveryFailurePresentation).toHaveBeenCalledOnce();
    expect(generalCleanup).toHaveBeenCalledOnce();
    expect(platformCleanup).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: 'LinkPostCommitError',
      expectedCleanupCalls: 0,
      failure: new LinkPostCommitError(
        'post-1',
        'build-space-summary',
        'build-link-report',
        'completed',
        'not-started',
        new Error('space failed')
      ),
    },
    {
      name: '已提交通用异常',
      expectedCleanupCalls: 1,
      failure: new Error('update adapter failed'),
    },
  ])('$name 保留已提交项目且不回滚', async ({ failure, expectedCleanupCalls }) => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const generalCleanup = vi.fn(async () => undefined);
    const platformCleanup = vi.fn(async () => undefined);
    const ops = operations(events, tx, registry, {
      createLayoutCoordinator: vi.fn(() => createLayoutCoordinator(generalCleanup, platformCleanup)),
      executePostCommit: vi.fn(async () => { throw failure; }),
    });

    await expect(new LinkCoordinator(ops).execute(request())).rejects.toBeInstanceOf(
      LinkCoordinatorError
    );

    expect(tx.getStatus()).toBe('committed');
    expect(tx.rollback).not.toHaveBeenCalled();
    expect(ops.recoverStoreImports).not.toHaveBeenCalled();
    expect(generalCleanup).toHaveBeenCalledTimes(expectedCleanupCalls);
    expect(platformCleanup).toHaveBeenCalledTimes(expectedCleanupCalls);
  });

  it('取消恢复的参与者失败后继续其余清理且不重复回滚', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    vi.mocked(tx.rollback).mockRejectedValueOnce(new Error('rollback failed'));
    const registry = createRegistry(events);
    const generalCleanup = vi.fn(async () => { throw new Error('general cleanup failed'); });
    const platformCleanup = vi.fn(async () => undefined);
    const layout = createLayoutCoordinator(generalCleanup, platformCleanup);
    const ops = operations(events, tx, registry, {
      createLayoutCoordinator: vi.fn(() => layout),
      executeScopes: vi.fn(async () => ({
        status: 'cancelled',
        cancellation: {
          result: {
            status: 'cancelled',
            scopeName: '主项目',
            stage: 'extra-platform-selection',
            reason: 'user-cancelled',
          },
          scopePath: 'main',
          completedSubmodules: [],
          remainingSubmodules: [],
        },
      })),
    });

    await expect(new LinkCoordinator(ops).execute(request())).rejects.toBeInstanceOf(
      LinkCoordinatorError
    );

    expect(tx.rollback).toHaveBeenCalledOnce();
    expect(registry.restoreState).toHaveBeenCalledOnce();
    expect(generalCleanup).toHaveBeenCalledOnce();
    expect(platformCleanup).toHaveBeenCalledOnce();
    expect(ops.commitRegistry).not.toHaveBeenCalled();
  });

  it('取消恢复队列状态读取异常时仍恢复 Registry 并清理两个队列', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const generalCleanup = vi.fn(async () => undefined);
    const platformCleanup = vi.fn(async () => undefined);
    const layout = createLayoutCoordinator(generalCleanup, platformCleanup);
    vi.mocked(layout.generalQueue.list).mockImplementationOnce(() => {
      throw new Error('general list failed');
    });
    const ops = operations(events, tx, registry, {
      createLayoutCoordinator: vi.fn(() => layout),
      executeScopes: vi.fn(async () => ({
        status: 'cancelled',
        cancellation: {
          result: {
            status: 'cancelled',
            scopeName: '主项目',
            stage: 'extra-platform-selection',
            reason: 'user-cancelled',
          },
          scopePath: 'main',
          completedSubmodules: [],
          remainingSubmodules: [],
        },
      })),
    });

    const result = await new LinkCoordinator(ops).execute(request());

    expect(result.status).toBe('cancelled');
    expect(tx.rollback).toHaveBeenCalledOnce();
    expect(registry.restoreState).toHaveBeenCalledOnce();
    expect(generalCleanup).toHaveBeenCalledOnce();
    expect(platformCleanup).toHaveBeenCalledOnce();
  });

  it('失败收尾首个布局队列清理失败仍执行第二个并保留主要异常', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const primary = new Error('scope failed');
    const generalCleanup = vi.fn(async () => { throw new Error('general cleanup failed'); });
    const platformCleanup = vi.fn(async () => undefined);
    const ops = operations(events, tx, registry, {
      createLayoutCoordinator: vi.fn(() => createLayoutCoordinator(generalCleanup, platformCleanup)),
      executeScopes: vi.fn(async () => { throw primary; }),
    });

    const result = await new LinkCoordinator(ops).execute(request()).catch((error) => error);

    expect(result.originalError).toBe(primary);
    expect(generalCleanup).toHaveBeenCalledOnce();
    expect(platformCleanup).toHaveBeenCalledOnce();
  });

  it('回滚与 Store 恢复展示异常不阻止恢复、双队列清理或替代主要异常', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const primary = new Error('scope failed');
    const generalCleanup = vi.fn(async () => { throw new Error('general cleanup failed'); });
    const platformCleanup = vi.fn(async () => undefined);
    const input = request();
    vi.mocked(input.presentation.present).mockImplementation((event) => {
      if (event.type === 'transaction-rollback-started' || event.type === 'store-recovery-failed') {
        throw new Error(`presentation failed: ${event.type}`);
      }
    });
    const ops = operations(events, tx, registry, {
      createLayoutCoordinator: vi.fn(() => createLayoutCoordinator(generalCleanup, platformCleanup)),
      executeScopes: vi.fn(async () => { throw primary; }),
      recoverStoreImports: vi.fn(async () => { throw new Error('store recovery failed'); }),
    });

    const result = await new LinkCoordinator(ops).execute(input).catch((error) => error);

    expect(result).toBeInstanceOf(LinkCoordinatorError);
    expect(result.originalError).toBe(primary);
    expect(result.projectRegistrationState).toBe('not-started');
    expect(result.storeRegistryChanges).toBe('possible-persisted');
    expect(tx.rollback).toHaveBeenCalledOnce();
    expect(ops.recoverStoreImports).toHaveBeenCalledOnce();
    expect(generalCleanup).toHaveBeenCalledOnce();
    expect(platformCleanup).toHaveBeenCalledOnce();
  });

  it('Registry 迁移后事务前失败保留准备事实且项目登记尚未提交', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const ops = operations(events, tx, registry, {
      prepareWriteRecovery: vi.fn(async () => preparedWriteRecovery(registry, {
        recoveredProjectTransactions: 2,
        recoveredStoreChanges: 1,
        registryMigration: {
          referencesAdded: 1,
          referenceFieldsCleared: 0,
          sharedStoresAdded: 0,
          changed: true,
        },
      })),
      createPlanningService: vi.fn(() => ({
        prepare: vi.fn(async () => { throw new Error('preflight failed'); }),
      })) as LinkCoordinatorOperations['createPlanningService'],
    });

    const result = await new LinkCoordinator(ops).execute(request()).catch((error) => error);

    expect(result).toMatchObject({
      registryPreparation: {
        status: 'prepared',
        recoveredProjectTransactions: 2,
        recoveredStoreChanges: 1,
        migrationChanged: true,
      },
      projectRegistrationState: 'not-started',
      storeRegistryChanges: 'possible-persisted',
      transactionId: 'not-created',
    });
  });

  it('Store 恢复阶段状态未知时报告可能存在独立持久化登记', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const failure = new WriteRecoveryCoordinatorError(
      'store recovery failed',
      {
        stage: 'recover-store-changes',
        initialStorePath: '/store',
        recoveredProjectTransactions: 1,
      }
    );
    const ops = operations(events, tx, registry, {
      prepareWriteRecovery: vi.fn(async () => { throw failure; }),
    });

    const result = await new LinkCoordinator(ops).execute(request()).catch((error) => error);

    expect(result).toMatchObject({
      registryPreparation: {
        status: 'failed',
        recoveredProjectTransactions: 1,
        recoveredStoreChanges: 'unknown',
        migrationChanged: false,
      },
      projectRegistrationState: 'not-started',
      storeRegistryChanges: 'possible-persisted',
      transactionId: 'not-created',
    });
  });

  it('主项目与多个子模块按顺序执行并映射到登记作用域', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const scopeA = completed(['macOS']);
    const scopeB = completed(['macOS']);
    const main = completed(['macOS']);
    const commitRegistry = vi.fn(async (input: Parameters<LinkCoordinatorOperations['commitRegistry']>[0]) => {
      events.push('registry-commit');
      expect(input.project.submodules).toEqual(['modules/a', 'modules/b']);
      expect(input.scopes.map((scope) => scope.scopeName)).toEqual(['主项目', 'Module A', 'Module B']);
      await tx.commit();
      return {
        status: 'committed' as const,
        requestId: 'commit-1',
        project: {} as never,
        references: { added: [], removed: [], retained: [] },
        retainedHistoricalDependencies: 0,
        conversions: [],
        commitCall: 'completed' as const,
      };
    });
    const ops = operations(events, tx, registry, {
      discoverSubmodules: vi.fn(async () => [
        {
          name: 'Module A', relativePath: 'modules/a', absolutePath: '/project/modules/a',
          configPath: '/project/modules/a/codepac-dep.json', depCount: 1, optionalConfigs: [],
        },
        {
          name: 'Module B', relativePath: 'modules/b', absolutePath: '/project/modules/b',
          configPath: '/project/modules/b/codepac-dep.json', depCount: 1, optionalConfigs: [],
        },
      ]),
      executeScopes: vi.fn(async (input) => {
        events.push('scope-execution');
        expect(input.submodules.map((scope) => scope.scopePath)).toEqual(['modules/a', 'modules/b']);
        return { status: 'completed', mainResult: main, subResults: [scopeA, scopeB] };
      }),
      commitRegistry,
    });

    await expect(new LinkCoordinator(ops).execute(request())).resolves.toMatchObject({
      status: 'completed',
    });
    expect(commitRegistry).toHaveBeenCalledOnce();
  });

  it('子模块选择取消按空选择继续，子模块可选配置取消按空配置继续', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const submodule = {
      name: 'Module A', relativePath: 'modules/a', absolutePath: '/project/modules/a',
      configPath: '/project/modules/a/codepac-dep.json', depCount: 1,
      optionalConfigs: [{ name: 'inner.json', path: '/project/modules/a/inner.json' }],
    };
    const input = request();
    input.options.yes = false;
    input.options.interactive = true;
    const selectSubmodules = vi.fn();
    const selectOptionalConfigs = vi.fn();
    input.interaction = { selectSubmodules, selectOptionalConfigs } as unknown as LinkCoordinatorRequest['interaction'];

    selectSubmodules.mockResolvedValueOnce(Symbol.for('tanmi-dock.link-interaction-cancelled'));
    const firstOps = operations(events, tx, registry, {
      discoverSubmodules: vi.fn(async () => [submodule]),
    });
    await new LinkCoordinator(firstOps).execute(input);
    const firstScopeRequest = vi.mocked(firstOps.executeScopes).mock.calls[0][0];
    expect(firstScopeRequest.submodules).toEqual([]);

    const secondEvents: string[] = [];
    const secondTx = createTransaction(secondEvents);
    const secondRegistry = createRegistry(secondEvents);
    selectSubmodules.mockResolvedValueOnce(['modules/a']);
    selectOptionalConfigs.mockResolvedValueOnce(Symbol.for('tanmi-dock.link-interaction-cancelled'));
    const secondOps = operations(secondEvents, secondTx, secondRegistry, {
      discoverSubmodules: vi.fn(async () => [submodule]),
    });
    await new LinkCoordinator(secondOps).execute(input);
    const secondScopeRequest = vi.mocked(secondOps.executeScopes).mock.calls[0][0];
    expect(secondScopeRequest.submodules).toHaveLength(1);
    expect(secondScopeRequest.submodules[0].createRequest(['macOS'], false).optionalConfigs)
      .toBeUndefined();
    expect(input.presentation.present).toHaveBeenCalledWith({ type: 'submodule-selection-started' });
    expect(input.presentation.present).toHaveBeenCalledWith({
      type: 'submodule-optional-config-selection-started',
      submoduleName: 'Module A',
    });
  });

  it('指定的可选配置名称不存在时返回名称错误并展示可用名称', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const input = request();
    input.options.config = ['missing'];
    const ops = operations(events, tx, registry, {
      discoverProjectConfigs: vi.fn(async () => ({
        mainConfig: '/project/codepac-dep.json',
        optionalConfigs: [{ name: 'inner', path: '/project/codepac-dep-inner.json' }],
      })),
    });

    await expect(new LinkCoordinator(ops).execute(input)).rejects.toMatchObject({
      message: '找不到指定的配置名称: missing',
      originalError: {
        exitCode: 2,
        message: '找不到指定的配置名称: missing',
      },
    });
    expect(input.presentation.present).toHaveBeenCalledWith({
      type: 'available-configs',
      names: ['inner'],
    });
  });

  it('非交互模式未选择可选配置时明确提示配置名称参数', async () => {
    const events: string[] = [];
    const tx = createTransaction(events);
    const registry = createRegistry(events);
    const input = request();
    input.options.yes = false;
    const ops = operations(events, tx, registry, {
      discoverProjectConfigs: vi.fn(async () => ({
        mainConfig: '/project/codepac-dep.json',
        optionalConfigs: [{ name: 'inner', path: '/project/codepac-dep-inner.json' }],
      })),
    });

    await expect(new LinkCoordinator(ops).execute(input)).rejects.toMatchObject({
      message: '发现可选配置，非交互模式下必须使用 --config 指定配置名称，或使用 --yes 跳过可选配置',
      originalError: {
        exitCode: 2,
        message: '发现可选配置，非交互模式下必须使用 --config 指定配置名称，或使用 --yes 跳过可选配置',
      },
    });
    expect(input.presentation.present).toHaveBeenCalledWith({
      type: 'available-configs',
      names: ['inner'],
      example: 'inner',
    });
    expect(input.presentation.present).toHaveBeenCalledWith({
      type: 'optional-config-required-hint',
    });
  });
});
