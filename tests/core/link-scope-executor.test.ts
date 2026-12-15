import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DependencyStatus } from '../../src/types/index.js';
import type { ParsedDependency } from '../../src/types/index.js';
import type {
  LinkScopeExecutionStage,
  LinkScopePresentation,
  LinkScopeProgressFactory,
} from '../../src/core/link/types.js';

const mocks = vi.hoisted(() => ({
  classified: [] as Array<Record<string, unknown>>,
  ensureCompatibleStore: vi.fn(),
  inspect: vi.fn(),
  readdir: vi.fn(),
  stat: vi.fn(),
  syncCodepacCache: vi.fn(),
}));

vi.mock('fs/promises', () => ({
  default: {
    readdir: mocks.readdir,
    stat: mocks.stat,
  },
}));
vi.mock('../../src/core/store.js', () => ({
  ensureCompatibleStore: mocks.ensureCompatibleStore,
}));
vi.mock('../../src/core/codepac-cache.js', () => ({
  syncCodepacCache: mocks.syncCodepacCache,
}));
vi.mock('../../src/core/space/service.js', () => ({
  estimateDownloadSpace: vi.fn(() => ({
    status: 'unknown',
    amount: undefined,
    evidence: [],
    warnings: ['test'],
  })),
}));
vi.mock('../../src/core/link/dependency-classifier.js', () => ({
  LinkDependencyClassifier: class {
    async classify() {
      return mocks.classified;
    }
  },
}));
vi.mock('../../src/core/link/store-coordinator.js', () => ({
  assertNoUnknownLinkStoreIntegrity: vi.fn(),
  assertLinkStoreRegistered: vi.fn(),
  LinkStoreCoordinator: class {
    inspect = mocks.inspect;
  },
}));

import {
  LinkScopeExecutor,
  runParallelDownloadBatch,
} from '../../src/core/link/scope-executor.js';

const dependency: ParsedDependency = {
  libName: 'libA',
  commit: '1234567890abcdef',
  branch: 'main',
  url: 'https://example.invalid/libA.git',
};

function createPresentation(present = vi.fn()): LinkScopePresentation {
  return {
    present,
    forParallelProgress() {
      return this;
    },
  };
}

function createProgress(
  createParallelProgress = vi.fn(() => null)
): LinkScopeProgressFactory {
  return {
    createImportProgress: vi.fn(() => ({
      start: vi.fn(), update: vi.fn(), stop: vi.fn(),
    })),
    createDownloadProgress: vi.fn(() => ({
      start: vi.fn(), heartbeat: vi.fn(), stop: vi.fn(async () => undefined),
    })),
    createParallelProgress,
  };
}

function createRequest(overrides: Record<string, unknown> = {}) {
  const registry = {
    getLibraryKey: vi.fn(() => 'libA@1234567'),
    getLibrary: vi.fn(() => undefined),
    getManualUnavailablePlatforms: vi.fn(() => []),
  };
  return {
    scopeName: '主项目',
    configPath: '/project/3rdparty/codepac-dep.json',
    platforms: ['macOS'],
    finalLinkPlatforms: ['macOS'],
    scanExtraPlatforms: false,
    registry,
    tx: { save: vi.fn(async () => undefined) },
    projectCoordinator: {
      cleanupExtraPlatforms: vi.fn(async () => false),
    },
    projectRoot: '/project',
    storePath: '/store',
    download: false,
    dryRun: false,
    yes: true,
    interactive: false,
    concurrency: 2,
    gitLightweightDownload: true,
    unverifiedLocalStrategy: 'download' as const,
    generalLayoutConversions: { retainsTempDir: vi.fn(() => false) },
    platformLayoutConversions: {
      has: vi.fn(() => false),
      retainsTempDir: vi.fn(() => false),
    },
    dependencyRequests: { registerAll: vi.fn(() => []) },
    planningService: {
      prepareScope: vi.fn(async () => ({
        nodes: [],
        dependencies: [],
        actions: [],
        vars: {},
        configPaths: [],
        diagnostics: [],
        errors: [],
      })),
    },
    interaction: {
      selectExtraPlatforms: vi.fn(async () => ['macOS']),
      confirmDownloads: vi.fn(async () => true),
    },
    presentation: createPresentation(),
    progress: createProgress(),
    ...overrides,
  };
}

describe('LinkScopeExecutor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.classified = [];
    mocks.ensureCompatibleStore.mockResolvedValue(undefined);
    mocks.syncCodepacCache.mockResolvedValue({
      directoryPreparation: { materializedPaths: [] },
    });
    mocks.inspect.mockResolvedValue({
      actualExisting: [],
      registeredMissing: [],
      satisfiedRequested: [],
      missingRequested: ['macOS'],
      physicalPlatforms: [],
      hasSharedDirectory: false,
      integrityStates: {},
      hasSharedContent: false,
      layout: 'empty',
    });
    mocks.stat.mockResolvedValue({ isDirectory: () => true });
    mocks.readdir.mockResolvedValue([]);
  });

  it('按固定顺序报告十一段单作用域执行阶段', async () => {
    const stages: LinkScopeExecutionStage[] = [];
    const result = await new LinkScopeExecutor().execute(createRequest({
      reportStage: (stage: LinkScopeExecutionStage) => stages.push(stage),
    }) as never);

    expect(result.status).toBe('completed');
    expect(stages).toEqual([
      'parsing-scope',
      'classifying-scope',
      'dry-run',
      'checking-download-capacity',
      'selecting-extra-platforms',
      'confirming-downloads',
      'processing-scope-dependencies',
      'downloading-missing-dependencies',
      'processing-nested-actions',
      'synchronizing-project-cache',
      'summarizing-real-registrations',
    ]);
  });

  it('展示端口异常原样传播，并停止后续解析和业务阶段', async () => {
    const failure = new Error('presentation failed');
    const planningService = { prepareScope: vi.fn() };
    const request = createRequest({
      planningService,
      presentation: createPresentation(() => { throw failure; }),
    });

    await expect(new LinkScopeExecutor().execute(request as never)).rejects.toBe(failure);
    expect(planningService.prepareScope).not.toHaveBeenCalled();
  });

  it('额外平台选择取消返回结构化取消结果并停止下载确认', async () => {
    mocks.classified = [{
      dependency,
      status: DependencyStatus.MISSING,
      localPath: '/project/3rdparty/libA',
      storePath: '/store/libA/1234567890abcdef/macOS',
      repairRequiredPlatforms: [],
      legacyIntegrityPlatforms: [],
    }];
    mocks.readdir.mockResolvedValue([{
      name: 'iOS',
      isDirectory: () => true,
    }]);
    const confirmDownloads = vi.fn();
    const request = createRequest({
      scanExtraPlatforms: true,
      yes: false,
      interactive: true,
      planningService: {
        prepareScope: vi.fn(async () => ({
          nodes: [], dependencies: [dependency], actions: [], vars: {},
          configPaths: [], diagnostics: [], errors: [],
        })),
      },
      interaction: {
        selectExtraPlatforms: vi.fn(async () =>
          Symbol.for('tanmi-dock.link-interaction-cancelled')
        ),
        confirmDownloads,
      },
    });

    const result = await new LinkScopeExecutor().execute(request as never);

    expect(result).toEqual({
      status: 'cancelled',
      scopeName: '主项目',
      stage: 'extra-platform-selection',
      reason: 'user-cancelled',
    });
    expect(confirmDownloads).not.toHaveBeenCalled();
  });

  it('下载确认取消后不创建并行进度并继续完成无下载结果', async () => {
    mocks.classified = [{
      dependency,
      status: DependencyStatus.MISSING,
      localPath: '/project/3rdparty/libA',
      storePath: '/store/libA/1234567890abcdef/macOS',
      repairRequiredPlatforms: [],
      legacyIntegrityPlatforms: [],
    }];
    const createParallelProgress = vi.fn(() => null);
    const confirmDownloads = vi.fn(async () => false);
    const result = await new LinkScopeExecutor().execute(createRequest({
      download: true,
      yes: false,
      planningService: {
        prepareScope: vi.fn(async () => ({
          nodes: [], dependencies: [dependency], actions: [], vars: {},
          configPaths: [], diagnostics: [], errors: [],
        })),
      },
      interaction: {
        selectExtraPlatforms: vi.fn(),
        confirmDownloads,
      },
      progress: createProgress(createParallelProgress),
    }) as never);

    expect(result.status).toBe('completed');
    expect(confirmDownloads).toHaveBeenCalledOnce();
    expect(createParallelProgress).not.toHaveBeenCalled();
  });

  it('进度端口异常在并行任务创建前传播', async () => {
    mocks.classified = [{
      dependency,
      status: DependencyStatus.MISSING,
      localPath: '/project/3rdparty/libA',
      storePath: '/store/libA/1234567890abcdef/macOS',
      repairRequiredPlatforms: [],
      legacyIntegrityPlatforms: [],
    }];
    const failure = new Error('progress failed');
    const request = createRequest({
      download: true,
      yes: true,
      planningService: {
        prepareScope: vi.fn(async () => ({
          nodes: [], dependencies: [dependency], actions: [], vars: {},
          configPaths: [], diagnostics: [], errors: [],
        })),
      },
      progress: createProgress(vi.fn(() => { throw failure; })),
    });

    await expect(new LinkScopeExecutor().execute(request as never)).rejects.toBe(failure);
  });

  it('并行批次等待全部任务结束后传播首个原始异常并停止进度一次', async () => {
    const failure = new Error('first task failed');
    const stop = vi.fn();
    let secondCompleted = false;
    let releaseSecond: (() => void) | undefined;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const execution = runParallelDownloadBatch(
      (register) => {
        register(Promise.reject(failure));
        register(secondGate.then(() => {
          secondCompleted = true;
          return 'second';
        }));
      },
      { stop }
    );

    await Promise.resolve();
    expect(secondCompleted).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    releaseSecond?.();
    await expect(execution).rejects.toBe(failure);
    expect(secondCompleted).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('任务创建异常等待已经登记的任务结束后传播并停止进度一次', async () => {
    const failure = new Error('task creation failed');
    const stop = vi.fn();
    let registeredTaskCompleted = false;
    let releaseTask: (() => void) | undefined;
    const taskGate = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });

    const execution = runParallelDownloadBatch(
      (register) => {
        register(taskGate.then(() => {
          registeredTaskCompleted = true;
          return 'completed';
        }));
        throw failure;
      },
      { stop }
    );

    await Promise.resolve();
    expect(registeredTaskCompleted).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    releaseTask?.();
    await expect(execution).rejects.toBe(failure);
    expect(registeredTaskCompleted).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('任务创建抛出空值时仍作为原始异常传播', async () => {
    const stop = vi.fn();

    const execution = runParallelDownloadBatch(
      () => {
        throw undefined;
      },
      { stop }
    );

    await expect(execution).rejects.toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('进度停止异常不会覆盖此前的任务异常', async () => {
    const failure = new Error('task failed');
    const stopFailure = new Error('progress stop failed');

    const execution = runParallelDownloadBatch(
      (register) => register(Promise.reject(failure)),
      { stop: vi.fn(() => { throw stopFailure; }) }
    );

    await expect(execution).rejects.toBe(failure);
  });

  it('并行展示异常等待同批任务结束后按原对象传播', async () => {
    const dependencyB: ParsedDependency = {
      ...dependency,
      libName: 'libB',
      commit: 'abcdef1234567890',
      url: 'https://example.invalid/libB.git',
    };
    mocks.classified = [dependency, dependencyB].map((currentDependency) => ({
      dependency: currentDependency,
      status: DependencyStatus.MISSING,
      localPath: `/project/3rdparty/${currentDependency.libName}`,
      storePath: `/store/${currentDependency.libName}/${currentDependency.commit}/macOS`,
      repairRequiredPlatforms: [],
      legacyIntegrityPlatforms: [],
    }));
    const failure = new Error('parallel presentation failed');
    const secondaryFailure = new Error('secondary presentation failed');
    let secondInspectionCompleted = false;
    let releaseSecond: (() => void) | undefined;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    mocks.inspect.mockImplementation(async (request: { libName: string }) => {
      if (request.libName === 'libB') {
        await secondGate;
        secondInspectionCompleted = true;
      }
      return {
        actualExisting: [],
        registeredMissing: [],
        satisfiedRequested: [],
        missingRequested: ['macOS'],
        physicalPlatforms: [],
        hasSharedDirectory: false,
        integrityStates: {},
        hasSharedContent: false,
        layout: 'empty',
      };
    });
    const stop = vi.fn();
    const presentation = createPresentation((event) => {
      if (event.kind === 'dependency' && event.action === 'batch-download-started') {
        throw event.libName === 'libA' ? failure : secondaryFailure;
      }
    });
    const execution = new LinkScopeExecutor().execute(createRequest({
      download: true,
      yes: true,
      concurrency: 2,
      planningService: {
        prepareScope: vi.fn(async () => ({
          nodes: [], dependencies: [dependency, dependencyB], actions: [], vars: {},
          configPaths: [], diagnostics: [], errors: [],
        })),
      },
      presentation,
      progress: createProgress(vi.fn(() => ({ stop }))),
    }) as never);

    await vi.waitFor(() => {
      expect(mocks.inspect).toHaveBeenCalledWith(expect.objectContaining({ libName: 'libB' }));
    });
    expect(secondInspectionCompleted).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    releaseSecond?.();
    await expect(execution).rejects.toBe(failure);
    expect(secondInspectionCompleted).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('并行展示适配异常仍停止已创建的进度管理器一次', async () => {
    mocks.classified = [{
      dependency,
      status: DependencyStatus.MISSING,
      localPath: '/project/3rdparty/libA',
      storePath: '/store/libA/1234567890abcdef/macOS',
      repairRequiredPlatforms: [],
      legacyIntegrityPlatforms: [],
    }];
    const failure = new Error('parallel presentation adapter failed');
    const stop = vi.fn();
    const present = vi.fn();
    const request = createRequest({
      download: true,
      yes: true,
      planningService: {
        prepareScope: vi.fn(async () => ({
          nodes: [], dependencies: [dependency], actions: [], vars: {},
          configPaths: [], diagnostics: [], errors: [],
        })),
      },
      presentation: {
        present,
        forParallelProgress: vi.fn(() => { throw failure; }),
      },
      progress: createProgress(vi.fn(() => ({ stop }))),
    });

    await expect(new LinkScopeExecutor().execute(request as never)).rejects.toBe(failure);
    expect(stop).toHaveBeenCalledOnce();
    expect(present).not.toHaveBeenCalledWith(expect.objectContaining({
      kind: 'dependency',
      action: 'batch-download-started',
    }));
  });
});
