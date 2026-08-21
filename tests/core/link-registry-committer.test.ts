import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectInfo, Registry } from '../../src/types/index.js';

const mocks = vi.hoisted(() => ({
  resolveLinkedDependencyPlatforms: vi.fn(),
  recoverPending: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../../src/utils/logger.js', () => ({
  debug: mocks.debug,
}));

vi.mock('../../src/core/link/project-coordinator.js', () => ({
  resolveLinkedDependencyPlatforms: mocks.resolveLinkedDependencyPlatforms,
}));

vi.mock('../../src/core/store-import.js', () => ({
  StoreImportService: class StoreImportService {
    static recoverPending = mocks.recoverPending;
  },
}));

import {
  LinkRegistryCommitError,
  LinkRegistryCommitter,
  type LinkRegistryCommitRequest,
} from '../../src/core/link/registry-committer.js';

const emptyRegistry = (): Registry => ({
  version: '1',
  projects: {},
  libraries: {},
  stores: {},
  manualUnavailablePlatforms: {},
});

function project(overrides: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    path: '/project',
    configPath: '3rdparty/codepac-dep.json',
    lastLinked: '2026-08-19T00:00:00.000Z',
    platforms: ['macOS'],
    dependencies: [],
    ...overrides,
  };
}

function createRequest(options: {
  saveError?: Error;
  commit?: (state: { status: 'pending' | 'committed' | 'rolledback' }) => Promise<void>;
  rollback?: (state: { status: 'pending' | 'committed' | 'rolledback' }) => Promise<string[]>;
  reloadError?: Error;
  restoreError?: Error;
  existingProject?: ProjectInfo;
} = {}) {
  const events: string[] = [];
  const state = { status: 'pending' as 'pending' | 'committed' | 'rolledback' };
  const persisted = emptyRegistry();
  const currentProjectStoreKeys: string[] = [];
  const stores = new Map([
    ['libA:commitA:macOS', { libName: 'libA', commit: 'commitA', platform: 'macOS', usedBy: [] }],
    ['legacy:commitL:macOS', { libName: 'legacy', commit: 'commitL', platform: 'macOS', usedBy: ['project-hash'] }],
  ]);
  const registry = {
    snapshotPersistedState: vi.fn(() => {
      events.push('snapshot-state');
      return structuredClone(persisted);
    }),
    removeProject: vi.fn(),
    getStoreKey: vi.fn((libName: string, commit: string, platform: string) =>
      `${libName}:${commit}:${platform}`
    ),
    getProjectStoreKeys: vi.fn(() => currentProjectStoreKeys),
    getStore: vi.fn((key: string) => stores.get(key)),
    addProject: vi.fn(() => events.push('add-project')),
    replaceProjectReferences: vi.fn(() => {
      events.push('replace-references');
      return { added: ['libA:commitA:macOS'], removed: [], retained: [] };
    }),
    save: vi.fn(async () => {
      events.push('save');
      if (options.saveError) throw options.saveError;
    }),
    restoreState: vi.fn(() => {
      events.push('restore-state');
      if (options.restoreError) throw options.restoreError;
    }),
    reload: vi.fn(async () => {
      events.push('reload');
      if (options.reloadError) throw options.reloadError;
    }),
  };
  const transaction = {
    id: 'tx-registry',
    prepareFileSnapshot: vi.fn(async () => {
      events.push('snapshot-file');
    }),
    commit: vi.fn(async () => {
      events.push('commit');
      if (options.commit) return options.commit(state);
      state.status = 'committed';
    }),
    rollback: vi.fn(async () => {
      events.push('rollback');
      if (options.rollback) return options.rollback(state);
      state.status = 'rolledback';
      return [];
    }),
    getStatus: vi.fn(() => state.status),
  };
  const layoutCoordinator = {
    apply: vi.fn(async (input: { currentProject: ProjectInfo }) => {
      events.push('layout');
      return { project: input.currentProject, conversions: [], directions: [] };
    }),
  };
  const request: LinkRegistryCommitRequest = {
    requestId: 'link:test',
    projectHash: 'project-hash',
    project: {
      path: '/project',
      configPath: '3rdparty/codepac-dep.json',
      lastLinked: '2026-08-19T00:00:00.000Z',
      platforms: ['macOS'],
    },
    existingProject: options.existingProject,
    replacements: [],
    scopes: [{
      scopeName: 'main',
      linkedDependencies: [{
        libName: 'libA',
        commit: 'commitA',
        platform: 'macOS',
        linkedPath: '3rdparty/libA',
      }],
      nestedLinkedDependencies: [{
        libName: 'libA',
        commit: 'commitA',
        platform: 'macOS',
        linkedPath: '3rdparty/libA',
      }],
      implicitStoreReferences: [],
    }],
    storePath: '/store',
    registry: registry as never,
    transaction: transaction as never,
    projectCoordinator: {} as never,
    layoutCoordinator: layoutCoordinator as never,
  };
  return { request, events, state, registry, transaction, layoutCoordinator };
}

describe('LinkRegistryCommitter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.recoverPending.mockResolvedValue(0);
    mocks.resolveLinkedDependencyPlatforms.mockResolvedValue(['macOS']);
    mocks.debug.mockReset();
  });

  it('在任何 Registry 修改前创建持久状态快照和文件快照，并成功提交唯一依赖', async () => {
    const context = createRequest();

    const result = await new LinkRegistryCommitter().commit(context.request);

    expect(result.status).toBe('committed');
    expect(result.commitCall).toBe('completed');
    expect(result.project.dependencies).toHaveLength(1);
    expect(context.events).toEqual([
      'snapshot-state',
      'snapshot-file',
      'layout',
      'add-project',
      'replace-references',
      'save',
      'commit',
    ]);
  });

  it('核对并保留仍然指向真实 Store 的历史依赖', async () => {
    const existingProject = project({
      dependencies: [{
        libName: 'legacy',
        commit: 'commitL',
        platform: 'macOS',
        linkedPath: '3rdparty/legacy',
      }],
    });
    const context = createRequest({ existingProject });

    const result = await new LinkRegistryCommitter().commit(context.request);

    expect(mocks.resolveLinkedDependencyPlatforms).toHaveBeenCalledWith(
      expect.objectContaining({
        libName: 'legacy',
        commit: 'commitL',
        localPath: '/project/3rdparty/legacy',
      })
    );
    expect(result.retainedHistoricalDependencies).toBe(1);
    expect(result.project.dependencies).toContainEqual(existingProject.dependencies[0]);
  });

  it('Registry 保存失败时回滚项目，恢复持久快照，再恢复 Store 转换', async () => {
    const saveError = new Error('registry save failed');
    const context = createRequest({ saveError });

    const error = await new LinkRegistryCommitter().commit(context.request).catch((cause) => cause);

    expect(error).toBeInstanceOf(LinkRegistryCommitError);
    expect(error).toMatchObject({
      stage: 'save-registry',
      transactionStatus: 'rolledback',
      registryMemoryState: 'restored-from-persisted-snapshot',
      registryFileState: 'restored-by-transaction',
      storeRecovery: 'completed-no-pending',
    });
    expect(context.events).toContain('rollback');
    expect(context.registry.restoreState).toHaveBeenCalledOnce();
    expect(mocks.recoverPending).toHaveBeenCalledOnce();
  });

  it('commit 调用抛出但真实状态已经 committed 时返回已提交结果且禁止回滚', async () => {
    const deferredIssue = new Error('transaction cleanup failed');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.debug.mockImplementation((message: string) => {
      if (message.includes('项目事务提交调用抛出')) {
        throw new Error('commit result logger failed');
      }
    });
    const context = createRequest({
      commit: async (state) => {
        state.status = 'committed';
        throw deferredIssue;
      },
    });

    const result = await new LinkRegistryCommitter().commit(context.request);

    expect(result).toMatchObject({
      status: 'committed',
      commitCall: 'threw-after-commit',
      deferredIssue,
    });
    expect(context.transaction.rollback).not.toHaveBeenCalled();
    expect(context.registry.restoreState).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('业务结果日志输出失败')
    );
    consoleError.mockRestore();
  });

  it('commit 保持 pending 并抛出时完成回滚、恢复 Registry 与 Store', async () => {
    const context = createRequest({
      commit: async () => {
        throw new Error('commit status write failed');
      },
    });

    const error = await new LinkRegistryCommitter().commit(context.request).catch((cause) => cause);

    expect(error).toMatchObject({
      stage: 'commit-project-transaction',
      transactionStatus: 'rolledback',
      registryMemoryState: 'restored-from-persisted-snapshot',
      registryFileState: 'restored-by-transaction',
      storeRecovery: 'completed-no-pending',
    });
    expect(context.transaction.rollback).toHaveBeenCalledOnce();
    expect(context.registry.restoreState).toHaveBeenCalledOnce();
    expect(mocks.recoverPending).toHaveBeenCalledOnce();
  });

  it('commit 正常返回但状态仍为 pending 时拒绝成功并执行恢复', async () => {
    const context = createRequest({
      commit: async () => undefined,
    });

    const error = await new LinkRegistryCommitter().commit(context.request).catch((cause) => cause);

    expect(error).toMatchObject({
      stage: 'commit-project-transaction',
      transactionStatus: 'rolledback',
      registryMemoryState: 'restored-from-persisted-snapshot',
    });
    expect(error.originalError).toEqual(
      expect.objectContaining({ message: expect.stringContaining('状态无效') })
    );
    expect(context.transaction.rollback).toHaveBeenCalledOnce();
  });

  it('提交状态确定后的结果日志异常不改变提交结果且不调用 rollback', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.debug.mockImplementation((message: string) => {
      if (message.includes('[link-registry] 提交完成')) {
        throw new Error('result logger failed');
      }
    });
    const context = createRequest();

    const result = await new LinkRegistryCommitter().commit(context.request);

    expect(result).toMatchObject({ status: 'committed', commitCall: 'completed' });
    expect(context.transaction.rollback).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('业务结果日志输出失败')
    );
    consoleError.mockRestore();
  });

  it('commit 失败且回滚部分失败时保持 pending、重读磁盘且不恢复 Store', async () => {
    const context = createRequest({
      commit: async () => {
        throw new Error('commit status write failed');
      },
      rollback: async () => ['project path restore denied'],
    });

    const error = await new LinkRegistryCommitter().commit(context.request).catch((cause) => cause);

    expect(error).toMatchObject({
      transactionStatus: 'pending',
      registryMemoryState: 'reloaded-from-disk',
      registryFileState: 'pending-transaction-recovery',
      storeRecovery: 'deferred-until-project-rollback',
    });
    expect(error.rollback.errors).toEqual(['project path restore denied']);
    expect(context.registry.reload).toHaveBeenCalledOnce();
    expect(context.registry.restoreState).not.toHaveBeenCalled();
    expect(mocks.recoverPending).not.toHaveBeenCalled();
  });

  it('pending 回滚后 Registry 磁盘重读失败时标记状态无法确认', async () => {
    const context = createRequest({
      saveError: new Error('registry save failed'),
      rollback: async () => ['registry snapshot restore denied'],
      reloadError: new Error('registry unreadable'),
    });

    const error = await new LinkRegistryCommitter().commit(context.request).catch((cause) => cause);

    expect(error).toMatchObject({
      transactionStatus: 'pending',
      registryMemoryState: 'uncertain',
      registryFileState: 'uncertain',
      storeRecovery: 'deferred-until-project-rollback',
    });
    expect(error.recoveryError).toEqual(new Error('registry unreadable'));
    expect(mocks.recoverPending).not.toHaveBeenCalled();
  });

  it('回滚完成后内存快照恢复失败时改从磁盘重新同步并保留恢复异常', async () => {
    const context = createRequest({
      saveError: new Error('registry save failed'),
      restoreError: new Error('snapshot rejected'),
    });

    const error = await new LinkRegistryCommitter().commit(context.request).catch((cause) => cause);

    expect(error).toMatchObject({
      transactionStatus: 'rolledback',
      registryMemoryState: 'reloaded-from-disk',
      registryFileState: 'restored-by-transaction',
      storeRecovery: 'completed-no-pending',
    });
    expect(context.registry.reload).toHaveBeenCalledOnce();
    expect(error.recoveryError).toEqual(new Error('snapshot rejected'));
  });
});
