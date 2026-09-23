import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParsedDependency } from '../../src/types/index.js';
import {
  LinkPlatformSupplementCoordinator,
  type PlatformSupplementOperations,
} from '../../src/core/link/platform-supplement-coordinator.js';
import type { LinkScopePresentationEvent } from '../../src/core/link/types.js';

const mocks = vi.hoisted(() => ({
  apply: vi.fn(),
}));

vi.mock('../../src/core/link/store-coordinator.js', () => ({
  LinkStoreCoordinator: class {
    apply = mocks.apply;
  },
}));

const dependency: ParsedDependency = {
  libName: 'libA',
  commit: '1234567890abcdef',
  branch: 'main',
  url: 'https://example.invalid/libA.git',
};

const downloadResult = {
  requestId: 'supplement:libA',
  tempDir: '/tmp/libA',
  libDir: '/tmp/libA/libA',
  allPlatformDirs: ['macOS'],
  platformDirs: ['macOS'],
  sharedFiles: [],
  cleanedPlatforms: [],
};

function createOperations(
  overrides: Partial<PlatformSupplementOperations> = {}
): PlatformSupplementOperations {
  return {
    resolveBlockedPlatforms: vi.fn(() => []),
    resolveRequestedStoreState: vi.fn(async () => ({
      actualExisting: [],
      registeredMissing: [],
      satisfiedRequested: [],
      missingRequested: ['macOS'],
      physicalPlatforms: [],
      hasSharedDirectory: false,
      hasSharedContent: false,
      layout: 'empty',
    })),
    resolveRequestedPlatforms: vi.fn((requested, _sparse, actual) => ({
      missingRequested: requested.filter((platform) => !actual.includes(platform)),
      satisfiedRequested: requested.filter((platform) => actual.includes(platform)),
    })),
    clearSatisfiedUnavailablePlatforms: vi.fn(),
    download: vi.fn(async () => downloadResult),
    assessDownload: vi.fn(() => ({
      downloadedRequested: ['macOS'],
      satisfiedRequested: ['macOS'],
      unavailableRequested: [],
      hasAnyPlatformArtifacts: true,
      isPureGeneral: false,
    })),
    logAssessment: vi.fn(),
    resolveGeneralCompatibility: vi.fn(async () => ({
      mode: 'convert-platform-layout',
      platforms: ['macOS'],
    })),
    updateUnavailablePlatforms: vi.fn(),
    queuePlatformConversion: vi.fn(async () => false),
    assertStoreState: vi.fn(),
    cleanupDownload: vi.fn(),
    ...overrides,
  };
}

function createRequest(events: LinkScopePresentationEvent[] = []) {
  return {
    dependency,
    platforms: ['macOS'],
    registry: {} as never,
    storePath: '/store',
    storeCoordinator: { apply: mocks.apply } as never,
    stage: 'supplement' as const,
    allowDownload: true,
    allowLegacyIntegrityUpgrade: true,
    generalLayoutConversions: {
      register: vi.fn(),
      retainsTempDir: vi.fn(() => false),
    },
    platformLayoutConversions: {
      retainsTempDir: vi.fn(() => false),
    },
    presentation: {
      present: (event: LinkScopePresentationEvent) => events.push(event),
    },
  };
}

describe('LinkPlatformSupplementCoordinator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.apply.mockResolvedValue({ nestedLibraries: [] });
  });

  it('Store 已满足请求时清理旧不可用登记且不下载', async () => {
    const operations = createOperations({
      resolveRequestedStoreState: vi.fn(async () => ({
        actualExisting: ['macOS'],
        registeredMissing: [],
        satisfiedRequested: ['macOS'],
        missingRequested: [],
        physicalPlatforms: ['macOS'],
        hasSharedDirectory: false,
        hasSharedContent: false,
        layout: 'platforms',
      })),
    });

    const result = await new LinkPlatformSupplementCoordinator(operations).execute(
      createRequest()
    );

    expect(result).toEqual({ downloaded: [], unavailable: [], nestedLibraries: [] });
    expect(operations.clearSatisfiedUnavailablePlatforms).toHaveBeenCalledWith(
      expect.anything(), dependency, ['macOS']
    );
    expect(operations.download).not.toHaveBeenCalled();
  });

  it('下载关闭时展示缺失平台并保留现有状态', async () => {
    const events: LinkScopePresentationEvent[] = [];
    const operations = createOperations();

    const result = await new LinkPlatformSupplementCoordinator(operations).execute({
      ...createRequest(events),
      allowDownload: false,
    });

    expect(result.downloaded).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'dependency', action: 'supplement-disabled', platforms: ['macOS'],
    }));
    expect(operations.download).not.toHaveBeenCalled();
  });

  it('平台下载统一完成评估、不可用登记、Store 导入及临时目录释放', async () => {
    const events: LinkScopePresentationEvent[] = [];
    const nestedLibrary = { libName: 'nested', commit: 'nested-commit' } as never;
    mocks.apply.mockResolvedValue({ nestedLibraries: [nestedLibrary] });
    const operations = createOperations({
      assessDownload: vi.fn(() => ({
        downloadedRequested: ['macOS'],
        satisfiedRequested: ['macOS'],
        unavailableRequested: ['iOS'],
        hasAnyPlatformArtifacts: true,
        isPureGeneral: false,
      })),
    });

    const result = await new LinkPlatformSupplementCoordinator(operations).execute({
      ...createRequest(events),
      platforms: ['macOS', 'iOS'],
    });

    expect(result).toEqual({
      downloaded: ['macOS'],
      unavailable: ['iOS'],
      nestedLibraries: [nestedLibrary],
    });
    expect(operations.updateUnavailablePlatforms).toHaveBeenCalledWith(
      expect.anything(), dependency, ['iOS']
    );
    expect(mocks.apply).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'platforms',
      requestId: downloadResult.requestId,
      platforms: ['macOS'],
    }));
    expect(operations.assertStoreState).toHaveBeenCalledWith(
      expect.anything(), dependency.libName, dependency.commit, ['macOS'], false, 'supplement'
    );
    expect(operations.cleanupDownload).toHaveBeenCalledWith(
      downloadResult.tempDir,
      expect.objectContaining({ stage: 'supplement-import' })
    );
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'dependency', action: 'supplemented', platforms: ['macOS'],
    }));
  });

  it('General 下载登记布局转换并由队列继续持有临时目录', async () => {
    const events: LinkScopePresentationEvent[] = [];
    const operations = createOperations({
      assessDownload: vi.fn(() => ({
        downloadedRequested: [],
        satisfiedRequested: ['macOS'],
        unavailableRequested: [],
        hasAnyPlatformArtifacts: false,
        isPureGeneral: true,
      })),
    });
    const request = createRequest(events);
    request.generalLayoutConversions.retainsTempDir.mockReturnValue(true);

    await new LinkPlatformSupplementCoordinator(operations).execute(request);

    expect(request.generalLayoutConversions.register).toHaveBeenCalledWith(
      dependency,
      downloadResult,
      'supplement',
      undefined,
      ['macOS'],
      { disableSparse: undefined }
    );
    expect(operations.cleanupDownload).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'dependency', action: 'general-conversion-pending',
    }));
  });

  it('普通下载失败形成展示结果并传播异常以回滚调用方事务', async () => {
    const events: LinkScopePresentationEvent[] = [];
    const failure = new Error('download failed');
    const operations = createOperations({
      download: vi.fn(async () => { throw failure; }),
    });

    await expect(new LinkPlatformSupplementCoordinator(operations).execute(
      createRequest(events)
    )).rejects.toBe(failure);
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'dependency', action: 'download-failed', error: failure,
    }));
  });

  it('完整性修复下载失败展示修复现场并传播原始异常', async () => {
    const events: LinkScopePresentationEvent[] = [];
    const failure = new Error('repair download failed');
    const operations = createOperations({
      download: vi.fn(async () => { throw failure; }),
    });

    await expect(new LinkPlatformSupplementCoordinator(operations).execute({
      ...createRequest(events),
      repairRequiredPlatforms: ['macOS'],
    })).rejects.toBe(failure);
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'dependency', action: 'integrity-repair-failed', platforms: ['macOS'],
    }));
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'dependency', action: 'reset-hint',
    }));
  });

  it('展示端口异常按原对象传播且不会开始下载', async () => {
    const failure = new Error('presentation failed');
    const operations = createOperations();
    const request = createRequest();
    request.presentation.present = () => { throw failure; };

    await expect(new LinkPlatformSupplementCoordinator(operations).execute(request))
      .rejects.toBe(failure);
    expect(operations.download).not.toHaveBeenCalled();
  });

  it('下载完成后的展示异常按原对象传播并释放临时目录', async () => {
    const failure = new Error('download result presentation failed');
    const operations = createOperations({
      download: vi.fn(async () => ({
        ...downloadResult,
        cleanedPlatforms: ['iOS'],
      })),
    });
    const request = createRequest();
    request.presentation.present = (event) => {
      if (event.kind === 'dependency' && event.action === 'download-filtered') {
        throw failure;
      }
    };

    await expect(new LinkPlatformSupplementCoordinator(operations).execute(request))
      .rejects.toBe(failure);
    expect(operations.cleanupDownload).toHaveBeenCalledWith(
      downloadResult.tempDir,
      expect.objectContaining({ stage: 'supplement-import' })
    );
  });
});
