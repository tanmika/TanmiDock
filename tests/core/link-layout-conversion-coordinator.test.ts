import { describe, expect, it, vi } from 'vitest';
import type { ParsedDependency, ProjectInfo } from '../../src/types/index.js';

const logs = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('../../src/utils/logger.js', () => logs);

import { LinkLayoutConversionCoordinator } from '../../src/core/link/layout-conversion-coordinator.js';
import { StoreImportService } from '../../src/core/store-import.js';
import { LinkDownloadCoordinator } from '../../src/core/link/download-coordinator.js';
import type { PendingPlatformLayoutConversion } from '../../src/core/link/layout-conversion-queue.js';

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

describe('LinkLayoutConversionCoordinator', () => {
  it('统一拥有两类转换队列，并固定按平台转 General、General 转平台的顺序执行', async () => {
    const coordinator = new LinkLayoutConversionCoordinator();
    const events: string[] = [];
    const platformToGeneral = {
      transactionId: 'platform-to-general-tx',
      direction: 'platform-to-general' as const,
      libName: 'libA',
      commit: 'commitA',
      sharedPath: '/store/libA/commitA/_shared',
      added: true,
      nestedLibraries: [],
      finalize: vi.fn(),
      rollback: vi.fn(),
    };
    const generalToPlatform = {
      ...platformToGeneral,
      transactionId: 'general-to-platform-tx',
      direction: 'general-to-platform' as const,
    };
    const mutable = coordinator as unknown as {
      applyPlatformToGeneral: (
        request: unknown,
        currentProject: ProjectInfo,
        conversions: unknown[]
      ) => Promise<ProjectInfo>;
      applyGeneralToPlatform: (
        request: unknown,
        currentProject: ProjectInfo,
        conversions: unknown[]
      ) => Promise<ProjectInfo>;
    };
    mutable.applyPlatformToGeneral = vi.fn(async (_request, currentProject, conversions) => {
      events.push('platform-to-general');
      conversions.push(platformToGeneral);
      return { ...currentProject, lastLinked: 'after-platform-to-general' };
    });
    mutable.applyGeneralToPlatform = vi.fn(async (_request, currentProject, conversions) => {
      events.push('general-to-platform');
      expect(currentProject.lastLinked).toBe('after-platform-to-general');
      conversions.push(generalToPlatform);
      return { ...currentProject, lastLinked: 'after-general-to-platform' };
    });

    const result = await coordinator.apply({
      requestId: 'layout:test',
      registry: {} as never,
      transaction: { id: 'project-tx' } as never,
      projectCoordinator: {} as never,
      projectHash: 'project-hash',
      currentProject: project(),
      storePath: '/store',
    });

    expect(events).toEqual(['platform-to-general', 'general-to-platform']);
    expect(result.directions).toEqual(['platform-to-general', 'general-to-platform']);
    expect(result.project.lastLinked).toBe('after-general-to-platform');
    expect(coordinator.generalQueue.list()).toEqual([]);
    expect(coordinator.platformQueue.list()).toEqual([]);
    expect(platformToGeneral.finalize).not.toHaveBeenCalled();
    expect(generalToPlatform.finalize).not.toHaveBeenCalled();
  });

  it('项目目录全量预检早于 Store 转换，且协调器不创建 Registry 文件快照或 finalize', async () => {
    const events: string[] = [];
    const dependency = {
      libName: 'libA',
      commit: 'commitA',
      branch: 'main',
      url: 'https://example.test/libA.git',
      dir: 'libA',
    } as ParsedDependency;
    const conversion = {
      transactionId: 'conversion-tx',
      direction: 'platform-to-general' as const,
      libName: 'libA',
      commit: 'commitA',
      sharedPath: '/store/libA/commitA/_shared',
      added: true,
      nestedLibraries: [],
      finalize: vi.fn(),
      rollback: vi.fn(),
    };
    const generalQueue = {
      list: vi.fn(() => [{
        dependency,
        downloadResult: {
          tempDir: '/tmp/libA',
          libDir: '/tmp/libA/libA',
          platformDirs: [],
          allPlatformDirs: [],
          cleanedPlatforms: [],
          sharedFiles: ['include/common.h'],
        },
        stages: ['test'],
        requestIdentity: 'request-A',
        contentIdentity: 'content-A',
      }]),
    };
    const platformQueue = { list: vi.fn(() => []) };
    const coordinator = new LinkLayoutConversionCoordinator({
      general: generalQueue as never,
      platform: platformQueue as never,
    });
    const prepareFileSnapshot = vi.fn();
    const registry = {
      getPersistedLibraryStores: vi.fn(() => [{
        libName: 'libA',
        commit: 'commitA',
        platform: 'macOS',
        usedBy: [],
      }]),
      getStoreKey: vi.fn((libName: string, commit: string, platform: string) =>
        `${libName}:${commit}:${platform}`
      ),
      cleanMissingProjectReferences: vi.fn(() => ['orphan-project-hash']),
      save: vi.fn(async () => undefined),
      listProjects: vi.fn(() => []),
      validateStoreLayoutConversionReferences: vi.fn(async () => {
        events.push('validate-registry-references');
      }),
      updateProject: vi.fn(),
      getProject: vi.fn(),
      replaceProjectReferences: vi.fn(),
    };
    const projectCoordinator = {
      prepareBatch: vi.fn(async () => {
        events.push('preflight-project-directories');
        return {
          requestId: 'prepared',
          stage: 'test',
          direction: 'platform-to-general',
          targets: [],
        };
      }),
      applyPreparedBatch: vi.fn(async () => {
        events.push('rebuild-project-directories');
        return {
          status: 'completed',
          requestId: 'prepared',
          direction: 'platform-to-general',
          targets: [],
        };
      }),
    };
    const convert = vi
      .spyOn(StoreImportService.prototype, 'convertPlatformLayoutToGeneral')
      .mockImplementation(async () => {
        events.push('convert-store');
        return conversion;
      });

    const result = await coordinator.apply({
      requestId: 'layout:preflight',
      registry: registry as never,
      transaction: { id: 'project-tx', prepareFileSnapshot } as never,
      projectCoordinator: projectCoordinator as never,
      projectHash: 'project-hash',
      currentProject: project({
        dependencies: [{
          libName: 'libA',
          commit: 'commitA',
          platform: 'macOS',
          linkedPath: '3rdparty/libA',
        }],
      }),
      storePath: '/store',
    });

    expect(events).toEqual([
      'preflight-project-directories',
      'validate-registry-references',
      'convert-store',
      'rebuild-project-directories',
    ]);
    expect(result.conversions).toEqual([conversion]);
    expect(registry.cleanMissingProjectReferences).toHaveBeenCalledWith('libA', 'commitA');
    expect(registry.save).toHaveBeenCalledTimes(1);
    expect(prepareFileSnapshot).not.toHaveBeenCalled();
    expect(conversion.finalize).not.toHaveBeenCalled();
    convert.mockRestore();
  });

  it('历史平台补充下载统一调用 LinkDownloadCoordinator 并更新平台队列来源', async () => {
    const replaceDownloadResult = vi.fn(async () => undefined);
    const coordinator = new LinkLayoutConversionCoordinator({
      general: { list: vi.fn(() => []) } as never,
      platform: {
        list: vi.fn(() => []),
        replaceDownloadResult,
      } as never,
    });
    const request = {
      dependency: {
        libName: 'libA',
        commit: 'commitA',
        branch: 'main',
        url: 'https://example.test/libA.git',
        dir: 'libA',
      },
      downloadResult: {
        tempDir: '/tmp/initial',
        libDir: '/tmp/initial/libA',
        platformDirs: ['macOS'],
        allPlatformDirs: ['macOS'],
        cleanedPlatforms: [],
        sharedFiles: [],
      },
      platforms: ['macOS'],
      requestedPlatforms: ['macOS'],
      stages: ['initial'],
      vars: { FEATURE: 'enabled', API_TOKEN: 'secret-value' },
      useGitLightweightDownload: true,
      fullGit: true,
      unshallow: true,
      disableSparse: true,
      requestIdentity: 'request-A',
    } as PendingPlatformLayoutConversion;
    const expandedDownload = {
      tempDir: '/tmp/expanded',
      libDir: '/tmp/expanded/libA',
      platformDirs: ['macOS', 'iOS'],
      allPlatformDirs: ['macOS', 'iOS'],
      cleanedPlatforms: [],
      sharedFiles: [],
    };
    const execute = vi.spyOn(LinkDownloadCoordinator.prototype, 'execute').mockResolvedValue([{
      status: 'completed',
      requestId: 'layout:test:layout-expansion:libA@commitA',
      result: expandedDownload,
      assessment: {
        downloadedRequested: ['macOS', 'iOS'],
        satisfiedRequested: ['macOS', 'iOS'],
        unavailableRequested: [],
        hasAnyPlatformArtifacts: true,
        isPureGeneral: false,
      },
      ownership: { kind: 'coordinator', tempDir: expandedDownload.tempDir },
    }]);
    const mutable = coordinator as unknown as {
      ensurePlatformDownload: (
        requestId: string,
        conversionRequest: PendingPlatformLayoutConversion,
        requiredPlatforms: string[]
      ) => Promise<void>;
    };

    await mutable.ensurePlatformDownload('layout:test', request, ['macOS', 'iOS']);

    expect(execute).toHaveBeenCalledWith([
      expect.objectContaining({
        stage: 'layout-expansion',
        purpose: 'layout-expansion',
        platforms: ['macOS', 'iOS'],
        gitLightweightDownload: true,
        fullGit: true,
        unshallow: true,
        disableSparse: true,
      }),
    ]);
    expect(replaceDownloadResult).toHaveBeenCalledWith(
      request,
      expandedDownload,
      ['iOS', 'macOS'],
      'historical-project-platform-download'
    );
    const debugOutput = logs.debug.mock.calls.flat().join('\n');
    expect(debugOutput).toContain('varKeys=API_TOKEN,FEATURE');
    expect(debugOutput).not.toContain('secret-value');
    expect(debugOutput).not.toContain('enabled');
    execute.mockRestore();
  });

  it('平台补充下载缺少目标产物时取消 sparse 规则重试完整来源', async () => {
    const replaceDownloadResult = vi.fn(async () => undefined);
    const coordinator = new LinkLayoutConversionCoordinator({
      general: { list: vi.fn(() => []) } as never,
      platform: { list: vi.fn(() => []), replaceDownloadResult } as never,
    });
    const request = {
      dependency: {
        libName: 'libSparse',
        commit: 'commit-sparse',
        branch: 'main',
        url: 'https://example.test/libSparse.git',
        dir: 'libSparse',
        sparse: { mac: ['macOS'], ios: ['iOS'] },
      },
      downloadResult: {
        tempDir: '/tmp/initial-sparse', libDir: '/tmp/initial-sparse/libSparse',
        platformDirs: [], allPlatformDirs: [], cleanedPlatforms: [], sharedFiles: ['common.h'],
      },
      platforms: [], requestedPlatforms: ['macOS'], stages: ['initial'], vars: {},
      useGitLightweightDownload: true, fullGit: false, unshallow: false,
      disableSparse: false, requestIdentity: 'request-sparse',
    } as PendingPlatformLayoutConversion;
    const fullDownload = {
      tempDir: '/tmp/full-sparse', libDir: '/tmp/full-sparse/libSparse',
      platformDirs: ['macOS'], allPlatformDirs: ['macOS'], cleanedPlatforms: [], sharedFiles: ['common.h'],
    };
    const execute = vi.spyOn(LinkDownloadCoordinator.prototype, 'execute')
      .mockResolvedValueOnce([{
        status: 'completed', requestId: 'initial-expansion', result: request.downloadResult,
        assessment: {
          downloadedRequested: [], satisfiedRequested: [], unavailableRequested: [],
          hasAnyPlatformArtifacts: false, isPureGeneral: true,
        }, ownership: { kind: 'coordinator', tempDir: request.downloadResult.tempDir },
      }])
      .mockResolvedValueOnce([{
        status: 'completed', requestId: 'full-expansion', result: fullDownload,
        assessment: {
          downloadedRequested: ['macOS'], satisfiedRequested: ['macOS'], unavailableRequested: [],
          hasAnyPlatformArtifacts: true, isPureGeneral: false,
        }, ownership: { kind: 'coordinator', tempDir: fullDownload.tempDir },
      }]);
    const cleanup = vi.spyOn(
      await import('../../src/core/link/download-coordinator.js'),
      'cleanupLinkDownloadTempDir'
    ).mockResolvedValue(undefined);
    const mutable = coordinator as unknown as {
      ensurePlatformDownload: (
        requestId: string,
        conversionRequest: PendingPlatformLayoutConversion,
        requiredPlatforms: string[]
      ) => Promise<void>;
    };

    await mutable.ensurePlatformDownload('layout:sparse', request, ['macOS']);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1][0][0]).toEqual(expect.objectContaining({
      disableSparse: true,
      requestId: 'layout:sparse:layout-expansion:libSparse@commit-sparse:full-source',
    }));
    expect(replaceDownloadResult).toHaveBeenCalledWith(
      request, fullDownload, ['macOS'], 'historical-project-platform-download'
    );
    expect(cleanup).not.toHaveBeenCalled();
    cleanup.mockRestore();
    execute.mockRestore();
  });
});
