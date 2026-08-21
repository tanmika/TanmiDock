import { describe, expect, it, vi } from 'vitest';
import { LinkScopeCoordinator } from '../../src/core/link/scope-coordinator.js';
import type {
  LinkScopeCancelledResult,
  LinkScopeCompletedResult,
} from '../../src/core/link/types.js';

function completed(
  finalLinkPlatforms: string[],
  identity = 'scope'
): LinkScopeCompletedResult {
  return {
    status: 'completed',
    linkedDeps: [],
    nestedLinkedDeps: [],
    implicitStoreReferences: [],
    downloadedLibs: [identity],
    savedBytes: 0,
    finalLinkPlatforms,
    stats: { linked: 0, relink: 0, replace: 0, absorb: 0, missing: 0, linkNew: 0 },
  };
}

const cancelled: LinkScopeCancelledResult = {
  status: 'cancelled',
  scopeName: '主项目',
  stage: 'extra-platform-selection',
  reason: 'user-cancelled',
};

describe('LinkScopeCoordinator', () => {
  it('主项目取消后返回完整上下文并停止子模块', async () => {
    const executeScope = vi.fn().mockResolvedValue(cancelled);
    const createSubRequest = vi.fn(() => 'sub-request');

    const result = await new LinkScopeCoordinator<string>().execute({
      requestId: 'link:project:tx:scopes',
      projectRoot: '/project',
      transactionId: 'tx',
      dryRun: false,
      mainRequest: 'main-request',
      submodules: [{
        scopeName: '子模块',
        scopePath: 'modules/demo',
        createRequest: createSubRequest,
      }],
      executeScope,
      presentation: { present: vi.fn() },
    });

    expect(result).toEqual({
      status: 'cancelled',
      cancellation: {
        result: cancelled,
        scopePath: 'main',
        completedSubmodules: [],
        remainingSubmodules: ['modules/demo'],
      },
    });
    expect(executeScope).toHaveBeenCalledTimes(1);
    expect(executeScope).toHaveBeenCalledWith('main-request');
    expect(createSubRequest).not.toHaveBeenCalled();
  });

  it('主项目选择的最终平台传给每个子模块并按顺序汇总结果', async () => {
    const calls: string[] = [];
    const executeScope = vi.fn(async (request: string) => {
      calls.push(request);
      return completed(['mac', 'ios'], request);
    });
    const presentSubmodule = vi.fn();

    const result = await new LinkScopeCoordinator<string>().execute({
      requestId: 'link:project:tx:scopes',
      projectRoot: '/project',
      transactionId: 'tx',
      dryRun: false,
      mainRequest: 'main',
      submodules: [
        {
          scopeName: 'A',
          scopePath: 'A',
          createRequest: (platforms) => `A:${platforms.join(',')}`,
        },
        {
          scopeName: 'B',
          scopePath: 'B',
          createRequest: (platforms) => `B:${platforms.join(',')}`,
        },
      ],
      executeScope,
      presentation: { present: presentSubmodule },
    });

    expect(result.status).toBe('completed');
    expect(calls).toEqual(['main', 'A:mac,ios', 'B:mac,ios']);
    expect(presentSubmodule.mock.calls.map(([event]) => event.scopePath)).toEqual(['A', 'B']);
    expect(presentSubmodule).toHaveBeenNthCalledWith(1, {
      kind: 'submodule-scope',
      action: 'started',
      requestId: 'link:project:tx:scopes',
      projectRoot: '/project',
      transactionId: 'tx',
      scopeName: 'A',
      scopePath: 'A',
      dryRun: false,
    });
    if (result.status !== 'completed') throw new Error('预期完成结果');
    expect(result.mainResult.downloadedLibs).toEqual(['main']);
    expect(result.subResults.map((item) => item.downloadedLibs[0]))
      .toEqual(['A:mac,ios', 'B:mac,ios']);
  });

  it('子模块取消时传递准确进度并停止剩余子模块', async () => {
    const subCancelled: LinkScopeCancelledResult = {
      ...cancelled,
      scopeName: 'B',
    };
    const executeScope = vi.fn(async (request: string) => {
      if (request === 'B') return subCancelled;
      return completed(['mac'], request);
    });
    const createC = vi.fn(() => 'C');

    const result = await new LinkScopeCoordinator<string>().execute({
      requestId: 'link:project:tx:scopes',
      projectRoot: '/project',
      transactionId: 'tx',
      dryRun: false,
      mainRequest: 'main',
      submodules: [
        { scopeName: 'A', scopePath: 'A', createRequest: () => 'A' },
        { scopeName: 'B', scopePath: 'B', createRequest: () => 'B' },
        { scopeName: 'C', scopePath: 'C', createRequest: createC },
      ],
      executeScope,
      presentation: { present: vi.fn() },
    });

    expect(result).toEqual({
      status: 'cancelled',
      cancellation: {
        result: subCancelled,
        scopePath: 'B',
        completedSubmodules: ['A'],
        remainingSubmodules: ['C'],
      },
    });
    expect(executeScope.mock.calls.map(([request]) => request)).toEqual(['main', 'A', 'B']);
    expect(createC).not.toHaveBeenCalled();
  });

  it('预览执行全部作用域后返回预览完成并保持最终平台', async () => {
    const executeScope = vi.fn(async () => completed(['wasm']));
    const createRequest = vi.fn((platforms: string[], dryRun: boolean) =>
      `sub:${platforms.join(',')}:${dryRun}`
    );

    const result = await new LinkScopeCoordinator<string>().execute({
      requestId: 'link:project:dry-run:scopes',
      projectRoot: '/project',
      transactionId: 'dry-run',
      dryRun: true,
      mainRequest: 'main',
      submodules: [{ scopeName: 'Sub', scopePath: 'Sub', createRequest }],
      executeScope,
      presentation: { present: vi.fn() },
    });

    expect(result.status).toBe('dry-run-completed');
    expect(createRequest).toHaveBeenCalledWith(['wasm'], true);
    expect(executeScope).toHaveBeenNthCalledWith(2, 'sub:wasm:true');
  });

  it('预演中的子模块取消返回准确进度并停止剩余子模块', async () => {
    const subCancelled: LinkScopeCancelledResult = {
      ...cancelled,
      scopeName: 'Preview-B',
    };
    const executeScope = vi.fn(async (request: string) => {
      if (request === 'B') return subCancelled;
      return completed(['wasm'], request);
    });
    const createC = vi.fn(() => 'C');

    const result = await new LinkScopeCoordinator<string>().execute({
      requestId: 'link:project:dry-run:scopes',
      projectRoot: '/project',
      transactionId: 'dry-run',
      dryRun: true,
      mainRequest: 'main',
      submodules: [
        { scopeName: 'A', scopePath: 'A', createRequest: () => 'A' },
        { scopeName: 'B', scopePath: 'B', createRequest: () => 'B' },
        { scopeName: 'C', scopePath: 'C', createRequest: createC },
      ],
      executeScope,
      presentation: { present: vi.fn() },
    });

    expect(result).toEqual({
      status: 'cancelled',
      cancellation: {
        result: subCancelled,
        scopePath: 'B',
        completedSubmodules: ['A'],
        remainingSubmodules: ['C'],
      },
    });
    expect(createC).not.toHaveBeenCalled();
  });

  it('主作用域异常原样传播且不执行取消恢复', async () => {
    const failure = new Error('scope failed');

    await expect(new LinkScopeCoordinator<string>().execute({
      requestId: 'link:project:tx:scopes',
      projectRoot: '/project',
      transactionId: 'tx',
      dryRun: false,
      mainRequest: 'main',
      submodules: [],
      executeScope: async () => { throw failure; },
      presentation: { present: vi.fn() },
    })).rejects.toBe(failure);
  });

  it('子模块作用域异常原样传播且不执行取消恢复', async () => {
    const failure = new Error('submodule failed');

    await expect(new LinkScopeCoordinator<string>().execute({
      requestId: 'link:project:tx:scopes',
      projectRoot: '/project',
      transactionId: 'tx',
      dryRun: false,
      mainRequest: 'main',
      submodules: [{ scopeName: 'Sub', scopePath: 'Sub', createRequest: () => 'sub' }],
      executeScope: async (request) => {
        if (request === 'sub') throw failure;
        return completed(['mac']);
      },
      presentation: { present: vi.fn() },
    })).rejects.toBe(failure);
  });

  it('子模块展示异常原样传播且不执行该子模块', async () => {
    const failure = new Error('presentation failed');
    const executeScope = vi.fn(async () => completed(['mac']));

    await expect(new LinkScopeCoordinator<string>().execute({
      requestId: 'link:project:tx:scopes',
      projectRoot: '/project',
      transactionId: 'tx',
      dryRun: false,
      mainRequest: 'main',
      submodules: [{ scopeName: 'Sub', scopePath: 'Sub', createRequest: () => 'sub' }],
      executeScope,
      presentation: { present: () => { throw failure; } },
    })).rejects.toBe(failure);
    expect(executeScope).toHaveBeenCalledTimes(1);
    expect(executeScope).toHaveBeenCalledWith('main');
  });
});
