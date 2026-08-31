import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GENERAL_PLATFORM } from '../../src/core/platform.js';
import {
  DependencyRequestTracker,
  type DependencyScopeAction,
  type ProjectDependencyNode,
} from '../../src/core/project-dependency-graph.js';
import {
  NestedDependencyCoordinator,
  type NestedDependencyCoordinatorRequest,
  type NestedDependencyOperations,
} from '../../src/core/link/nested-dependency-coordinator.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';
import type { LinkScopePresentationEvent } from '../../src/core/link/types.js';
import * as logger from '../../src/utils/logger.js';

function actionCandidate(name: string): DependencyScopeAction {
  return {
    action: { name, command: `codepac install ${name}` },
    parentConfigPath: '/project/3rdparty/codepac-dep.json',
    parentTargetDir: '/project/3rdparty',
    source: 'direct',
  };
}

type NestedOperationOverrides = Partial<
  NestedDependencyOperations['filesystem'] &
  NestedDependencyOperations['identity'] &
  NestedDependencyOperations['store'] &
  NestedDependencyOperations['registry'] &
  NestedDependencyOperations['download']
>;

function createOperations(overrides: NestedOperationOverrides = {}): NestedDependencyOperations {
  const unexpected = (name: string) => vi.fn(() => {
    throw new Error(`测试调用了未配置的嵌套 operation: ${name}`);
  });
  return {
    filesystem: {
      prepareWritableDirectory: overrides.prepareWritableDirectory ?? unexpected('prepareWritableDirectory'),
      assertPathOutsideStore: overrides.assertPathOutsideStore ?? unexpected('assertPathOutsideStore'),
      syncCodepacCache: overrides.syncCodepacCache ?? unexpected('syncCodepacCache'),
    },
    identity: {
      verifyLocalCommit: overrides.verifyLocalCommit ?? unexpected('verifyLocalCommit'),
      dependencyIdentityKey: overrides.dependencyIdentityKey ?? unexpected('dependencyIdentityKey'),
      implicitReferenceOwner: overrides.implicitReferenceOwner ?? unexpected('implicitReferenceOwner'),
    },
    store: {
      assertNoUnknownIntegrityVersionsBeforeRepair: overrides.assertNoUnknownIntegrityVersionsBeforeRepair ?? unexpected('assertNoUnknownIntegrityVersionsBeforeRepair'),
      prepareGeneralStoreRepair: overrides.prepareGeneralStoreRepair ?? unexpected('prepareGeneralStoreRepair'),
      prepareSharedStoreRepair: overrides.prepareSharedStoreRepair ?? unexpected('prepareSharedStoreRepair'),
      resolveLibraryGeneralState: overrides.resolveLibraryGeneralState ?? unexpected('resolveLibraryGeneralState'),
      resolveRequestedStoreState: overrides.resolveRequestedStoreState ?? unexpected('resolveRequestedStoreState'),
      requiresDownloadedStoreRepair: overrides.requiresDownloadedStoreRepair ?? unexpected('requiresDownloadedStoreRepair'),
    },
    registry: {
      getBlockedRequestedPlatforms: overrides.getBlockedRequestedPlatforms ?? unexpected('getBlockedRequestedPlatforms'),
      registerNestedLibraryReferences: overrides.registerNestedLibraryReferences ?? unexpected('registerNestedLibraryReferences'),
      clearSatisfiedAutoUnavailablePlatforms: overrides.clearSatisfiedAutoUnavailablePlatforms ?? unexpected('clearSatisfiedAutoUnavailablePlatforms'),
      upsertLibraryAvailability: overrides.upsertLibraryAvailability ?? unexpected('upsertLibraryAvailability'),
      recordLinkedDependency: overrides.recordLinkedDependency ?? unexpected('recordLinkedDependency'),
    },
    download: {
      assessDownloadResult: overrides.assessDownloadResult ?? unexpected('assessDownloadResult'),
      logDownloadAssessment: overrides.logDownloadAssessment ?? unexpected('logDownloadAssessment'),
      resolveGeneralDownloadCompatibility: overrides.resolveGeneralDownloadCompatibility ?? unexpected('resolveGeneralDownloadCompatibility'),
      queuePlatformLayoutConversionIfNeeded: overrides.queuePlatformLayoutConversionIfNeeded ?? unexpected('queuePlatformLayoutConversionIfNeeded'),
      cleanupDownloadTempDir: overrides.cleanupDownloadTempDir ?? unexpected('cleanupDownloadTempDir'),
    },
  } as NestedDependencyOperations;
}

function createRequest(
  actions: DependencyScopeAction[],
  expandAction: ReturnType<typeof vi.fn>,
  events: LinkScopePresentationEvent[],
  overrides: Partial<NestedDependencyCoordinatorRequest> = {}
): NestedDependencyCoordinatorRequest {
  return {
    actions,
    context: {
      depth: 0,
      platforms: ['macOS'],
      codepacPlatforms: ['mac'],
      vars: { feature: 'enabled' },
    },
    tx: {} as NestedDependencyCoordinatorRequest['tx'],
    platformSupplementCoordinator: {
      execute: vi.fn(() => {
        throw new Error('测试调用了未配置的平台补充协调器');
      }),
    } as unknown as NestedDependencyCoordinatorRequest['platformSupplementCoordinator'],
    projectCoordinator: {
      apply: vi.fn(),
      cleanupExtraPlatforms: vi.fn(),
      removeProjectPath: vi.fn(),
    } as unknown as NestedDependencyCoordinatorRequest['projectCoordinator'],
    storeCoordinator: {
      apply: vi.fn(),
      assertRegistered: vi.fn(),
      verifyPlatforms: vi.fn(async () => ({ valid: [], corrupted: [], repairRequired: [], legacy: [] })),
      backfill: vi.fn(),
    } as unknown as NestedDependencyCoordinatorRequest['storeCoordinator'],
    downloadCoordinator: {
      download: vi.fn(() => {
        throw new Error('测试调用了未配置的下载协调器');
      }),
    } as unknown as NestedDependencyCoordinatorRequest['downloadCoordinator'],
    registry: {
      getLibraryKey: vi.fn((libName, commit) => `${libName}:${commit}`),
      getLibrary: vi.fn(),
    } as unknown as NestedDependencyCoordinatorRequest['registry'],
    projectRoot: '/project',
    storePath: '/store',
    dryRun: false,
    download: false,
    gitLightweightDownload: true,
    unverifiedLocalStrategy: 'download',
    progress: { createDownloadProgress: vi.fn() } as unknown as NestedDependencyCoordinatorRequest['progress'],
    skipActions: new Set(),
    generalDependencyKeys: new Set(),
    implicitStoreReferences: new Map(),
    downloadedLibs: [],
    generalLayoutConversions: {} as NestedDependencyCoordinatorRequest['generalLayoutConversions'],
    platformLayoutConversions: {} as NestedDependencyCoordinatorRequest['platformLayoutConversions'],
    dependencyRequests: new DependencyRequestTracker(),
    planningService: { expandAction } as unknown as NestedDependencyCoordinatorRequest['planningService'],
    presentation: { present: (event) => events.push(event) },
    ...overrides,
  };
}

describe('NestedDependencyCoordinator', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it('向 action 计划传递平台和变量，并展示跳过结果', async () => {
    const candidate = actionCandidate('skip-me');
    const events: LinkScopePresentationEvent[] = [];
    const expandAction = vi.fn().mockResolvedValue({
      status: 'skipped',
      nodes: [],
      actions: [],
      vars: {},
      effectiveLinkPlatforms: [],
      ancestry: new Set(),
      diagnostics: [],
    });

    const linked = await new NestedDependencyCoordinator(createOperations()).execute(
      createRequest([candidate], expandAction, events, {
        skipActions: new Set(['skip-me']),
      })
    );

    expect(expandAction).toHaveBeenCalledWith(expect.objectContaining({
      candidate,
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      inheritedVars: { feature: 'enabled' },
      skipActionNames: new Set(['skip-me']),
    }));
    expect(events).toEqual([
      { kind: 'scope', action: 'blank-line' },
      { kind: 'scope', action: 'section-break' },
      { kind: 'scope', action: 'nested-actions-found', dependencyCount: 1 },
      { kind: 'nested-action', action: 'skipped-by-name', actionName: 'skip-me', indent: '' },
    ]);
    expect(linked).toEqual([]);
  });

  it('传播 action cycle 诊断并保留明确退出码', async () => {
    const events: LinkScopePresentationEvent[] = [];
    const expandAction = vi.fn().mockResolvedValue({
      status: 'diagnostic',
      nodes: [],
      actions: [],
      vars: {},
      effectiveLinkPlatforms: [],
      ancestry: new Set(),
      diagnostics: [{
        code: 'action-cycle',
        severity: 'error',
        message: '检测到嵌套 action 循环',
      }],
    });

    const execution = new NestedDependencyCoordinator(createOperations()).execute(
      createRequest([actionCandidate('cycle')], expandAction, events)
    );

    await expect(execution).rejects.toMatchObject<Partial<CommandFailure>>({
      exitCode: EXIT_CODES.DATAERR,
      message: '检测到嵌套 action 循环',
    });
    expect(events.slice(0, 3)).toEqual([
      { kind: 'scope', action: 'blank-line' },
      { kind: 'scope', action: 'section-break' },
      { kind: 'scope', action: 'nested-actions-found', dependencyCount: 1 },
    ]);
  });

  it('链接嵌套 General 依赖并累计实际登记结果', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-nested-coordinator-'));
    tempDirs.push(tempRoot);
    const projectRoot = path.join(tempRoot, 'project');
    const targetDir = path.join(projectRoot, '3rdparty', 'nested');
    const configPath = path.join(targetDir, 'codepac-dep.json');
    const storePath = path.join(tempRoot, 'store');
    await fs.mkdir(targetDir, { recursive: true });
    await fs.mkdir(storePath, { recursive: true });

    const dependency = {
      libName: 'nested-general',
      commit: 'nested-general-commit',
      branch: 'main',
      url: 'https://example.com/nested-general.git',
    };
    const node: ProjectDependencyNode = {
      dependency,
      source: 'action',
      configPath,
      targetDir,
      linkedPath: path.join('3rdparty', 'nested', dependency.libName),
      effectiveCodepacPlatforms: ['mac'],
      effectiveLinkPlatforms: ['macOS'],
      effectiveVars: { feature: 'enabled' },
    };
    const childAction = actionCandidate('child-action');
    const expandAction = vi.fn().mockResolvedValueOnce({
      status: 'resolved',
      plan: {
        actionName: 'install-nested-general',
        command: 'codepac install nested-general',
        parsed: {
          libraries: ['nested-general'],
          configDir: '.',
          targetDir: '.',
          disableAction: false,
          hasExplicitPlatform: false,
          platforms: [],
          hasExplicitFullGit: false,
          hasExplicitUnshallow: false,
          hasExplicitDisableSparse: false,
        },
        configDir: '.',
        targetDir: '.',
        nestedConfigPath: configPath,
        nestedTargetDir: targetDir,
        inheritedPlatforms: ['mac'],
        effectiveCodepacPlatforms: ['mac'],
        libraries: ['nested-general'],
      },
      nodes: [node],
      actions: [childAction],
      vars: { feature: 'merged', child: 'enabled' },
      effectiveLinkPlatforms: ['iOS'],
      ancestry: new Set([configPath]),
      diagnostics: [],
    }).mockResolvedValueOnce({
      status: 'skipped',
      nodes: [],
      actions: [],
      vars: {},
      effectiveLinkPlatforms: [],
      ancestry: new Set(),
      diagnostics: [],
    });
    const events: LinkScopePresentationEvent[] = [];
    const apply = vi.fn();
    const operations = createOperations({
      prepareWritableDirectory: vi.fn(async (requestedPath) => ({
        requestedPath,
        status: 'safe' as const,
        materializedPaths: [],
      })),
      syncCodepacCache: vi.fn(async () => ({
        cachePath: path.join(targetDir, '.cache', 'codepac-dep.json'),
        directoryPreparation: {
          requestedPath: targetDir,
          status: 'safe' as const,
          materializedPaths: [],
        },
      })),
      assertPathOutsideStore: vi.fn(),
      implicitReferenceOwner: vi.fn(() => ({
        libName: dependency.libName,
        commit: dependency.commit,
        linkedPath: node.linkedPath,
      })),
      assertNoUnknownIntegrityVersionsBeforeRepair: vi.fn(),
      getBlockedRequestedPlatforms: vi.fn(() => []),
      resolveRequestedStoreState: vi.fn(async () => ({
        actualExisting: [],
        registeredMissing: [],
        satisfiedRequested: [],
        missingRequested: ['macOS'],
        physicalPlatforms: [],
        hasSharedDirectory: false,
        hasSharedContent: false,
        layout: 'empty' as const,
      })),
      prepareGeneralStoreRepair: vi.fn(async () => false),
      resolveLibraryGeneralState: vi.fn(async () => true),
      dependencyIdentityKey: vi.fn(() => 'nested-general-identity'),
      recordLinkedDependency: vi.fn(async (dependencies, currentDependency, localPath) => {
        dependencies.push({
          libName: currentDependency.libName,
          commit: currentDependency.commit,
          platform: GENERAL_PLATFORM,
          linkedPath: path.relative(projectRoot, localPath),
        });
      }),
    });

    const linked = await new NestedDependencyCoordinator(operations).execute(
      createRequest([actionCandidate('install-nested-general')], expandAction, events, {
        projectRoot,
        storePath,
        projectCoordinator: {
          apply,
          cleanupExtraPlatforms: vi.fn(),
          removeProjectPath: vi.fn(),
        } as unknown as NestedDependencyCoordinatorRequest['projectCoordinator'],
        registry: {
          getLibraryKey: vi.fn((libName, commit) => `${libName}:${commit}`),
          getLibrary: vi.fn(() => ({ isGeneral: true })),
        } as unknown as NestedDependencyCoordinatorRequest['registry'],
      })
    );

    expect(apply).toHaveBeenCalledWith(expect.objectContaining({
      libName: dependency.libName,
      layout: 'general',
      targetPath: path.join(targetDir, dependency.libName),
    }));
    expect(linked).toEqual([{
      libName: dependency.libName,
      commit: dependency.commit,
      platform: GENERAL_PLATFORM,
      linkedPath: path.join('3rdparty', 'nested', dependency.libName),
    }]);
    expect(expandAction).toHaveBeenNthCalledWith(2, expect.objectContaining({
      candidate: childAction,
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['iOS'],
      inheritedVars: { feature: 'merged', child: 'enabled' },
      ancestry: new Set([configPath]),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'nested-action',
      action: 'linked-general',
      libName: dependency.libName,
    }));
  });

  it('嵌套普通下载失败时传播异常并阻止继续登记', async () => {
    const dependency = {
      libName: 'nested-download-failure',
      commit: 'nested-download-failure-commit',
      branch: 'main',
      url: 'https://example.invalid/nested-download-failure.git',
    };
    const targetDir = '/project/3rdparty/nested-download-failure';
    const configPath = `${targetDir}/codepac-dep.json`;
    const node: ProjectDependencyNode = {
      dependency,
      source: 'action',
      configPath,
      targetDir,
      linkedPath: '3rdparty/nested-download-failure/nested-download-failure',
      effectiveCodepacPlatforms: ['mac'],
      effectiveLinkPlatforms: ['macOS'],
      effectiveVars: {},
    };
    const expandAction = vi.fn().mockResolvedValue({
      status: 'resolved',
      plan: {
        actionName: 'nested-download-failure',
        command: 'codepac install nested-download-failure',
        parsed: {
          libraries: ['nested-download-failure'],
          configDir: '.',
          targetDir: '.',
          disableAction: false,
          hasExplicitPlatform: false,
          platforms: [],
          hasExplicitFullGit: false,
          hasExplicitUnshallow: false,
          hasExplicitDisableSparse: false,
        },
        configDir: '.',
        targetDir: '.',
        nestedConfigPath: configPath,
        nestedTargetDir: targetDir,
        inheritedPlatforms: ['mac'],
        effectiveCodepacPlatforms: ['mac'],
        libraries: ['nested-download-failure'],
      },
      nodes: [node],
      actions: [],
      vars: {},
      effectiveLinkPlatforms: ['macOS'],
      ancestry: new Set(),
      diagnostics: [],
    });
    const events: LinkScopePresentationEvent[] = [];
    const failure = new Error('nested network failure');
    const operations = createOperations({
      prepareWritableDirectory: vi.fn(async (requestedPath) => ({
        requestedPath,
        status: 'safe' as const,
        materializedPaths: [],
      })),
      assertPathOutsideStore: vi.fn(),
      implicitReferenceOwner: vi.fn(() => ({
        libName: dependency.libName,
        commit: dependency.commit,
        linkedPath: node.linkedPath,
      })),
      assertNoUnknownIntegrityVersionsBeforeRepair: vi.fn(),
      getBlockedRequestedPlatforms: vi.fn(() => []),
      resolveRequestedStoreState: vi.fn(async () => ({
        actualExisting: [],
        registeredMissing: [],
        satisfiedRequested: [],
        missingRequested: ['macOS'],
        physicalPlatforms: [],
        hasSharedDirectory: false,
        hasSharedContent: false,
        layout: 'empty' as const,
      })),
      resolveLibraryGeneralState: vi.fn(async () => false),
      requiresDownloadedStoreRepair: vi.fn(() => false),
    });
    const request = createRequest([actionCandidate('nested-download-failure')], expandAction, events, {
      download: true,
      progress: {
        createDownloadProgress: vi.fn(() => ({
          start: vi.fn(),
          stop: vi.fn(),
          heartbeat: vi.fn(),
        })),
      } as unknown as NestedDependencyCoordinatorRequest['progress'],
      downloadCoordinator: {
        download: vi.fn(async () => { throw failure; }),
      } as unknown as NestedDependencyCoordinatorRequest['downloadCoordinator'],
    });

    await expect(new NestedDependencyCoordinator(operations).execute(request))
      .rejects.toBe(failure);
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'nested-action', action: 'download-failed',
      libName: dependency.libName, error: failure,
    }));
    expect(request.projectCoordinator.apply).not.toHaveBeenCalled();
  });

  it('请求平台全部不可用时忽略其他平台历史缓存并继续外层事务', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-nested-unavailable-'));
    tempDirs.push(tempRoot);
    const projectRoot = path.join(tempRoot, 'project');
    const targetDir = path.join(projectRoot, '3rdparty', 'libPixCook', 'dependencies');
    const configPath = path.join(targetDir, 'codepac-dep.json');
    const storePath = path.join(tempRoot, 'store');
    await fs.mkdir(targetDir, { recursive: true });
    await fs.mkdir(storePath, { recursive: true });

    const dependency = {
      libName: 'vmprotect',
      commit: '7a96a8e4451c239869becea4acd85b14da5f82bd',
      branch: 'master',
      url: 'https://example.invalid/vmprotect.git',
      sparse: { wasm: ['wasm'], mac: ['macOS'] },
    };
    const node: ProjectDependencyNode = {
      dependency,
      source: 'action',
      configPath,
      targetDir,
      linkedPath: path.relative(projectRoot, path.join(targetDir, dependency.libName)),
      effectiveCodepacPlatforms: ['wasm'],
      effectiveLinkPlatforms: ['wasm'],
      effectiveVars: {},
    };
    const expandAction = vi.fn().mockResolvedValue({
      status: 'resolved',
      plan: {
        actionName: 'install-pixcook-dependencies',
        command: 'codepac install --configdir libPixCook/dependencies',
        parsed: {
          libraries: [], configDir: 'libPixCook/dependencies', targetDir: '',
          disableAction: false, hasExplicitPlatform: false, platforms: [],
          hasExplicitFullGit: false, hasExplicitUnshallow: false,
          hasExplicitDisableSparse: false,
        },
        configDir: 'libPixCook/dependencies', targetDir: '', nestedConfigPath: configPath,
        nestedTargetDir: targetDir, inheritedPlatforms: ['wasm'],
        effectiveCodepacPlatforms: ['wasm'], libraries: [],
      },
      nodes: [node], actions: [], vars: {}, effectiveLinkPlatforms: ['wasm'],
      ancestry: new Set(), diagnostics: [],
    });
    const events: LinkScopePresentationEvent[] = [];
    const resolveRequestedStoreState = vi.fn(async () => ({
      actualExisting: [], registeredMissing: [], satisfiedRequested: [], missingRequested: [],
      physicalPlatforms: ['macOS'], hasSharedDirectory: true, hasSharedContent: false,
      layout: 'platforms' as const,
    }));
    const backfill = vi.fn();
    const assertRegistered = vi.fn();
    const download = vi.fn();
    const apply = vi.fn();
    const debugSpy = vi.spyOn(logger, 'debug');
    const operations = createOperations({
      prepareWritableDirectory: vi.fn(async (requestedPath) => ({
        requestedPath, status: 'safe' as const, materializedPaths: [],
      })),
      syncCodepacCache: vi.fn(async () => ({
        cachePath: path.join(targetDir, '.cache', 'codepac-dep.json'),
        directoryPreparation: {
          requestedPath: targetDir, status: 'safe' as const, materializedPaths: [],
        },
      })),
      assertPathOutsideStore: vi.fn(),
      implicitReferenceOwner: vi.fn(() => ({
        libName: dependency.libName, commit: dependency.commit, linkedPath: node.linkedPath,
      })),
      assertNoUnknownIntegrityVersionsBeforeRepair: vi.fn(),
      getBlockedRequestedPlatforms: vi.fn(() => ['wasm']),
      resolveRequestedStoreState,
      resolveLibraryGeneralState: vi.fn(async () => false),
    });
    const request = createRequest(
      [actionCandidate('install-pixcook-dependencies')],
      expandAction,
      events,
      {
        projectRoot,
        storePath,
        context: { depth: 0, platforms: ['wasm'], codepacPlatforms: ['wasm'], vars: {} },
        storeCoordinator: {
          ...createRequest([], vi.fn(), []).storeCoordinator,
          backfill,
          assertRegistered,
        } as unknown as NestedDependencyCoordinatorRequest['storeCoordinator'],
        downloadCoordinator: { download } as unknown as NestedDependencyCoordinatorRequest['downloadCoordinator'],
        projectCoordinator: {
          apply, cleanupExtraPlatforms: vi.fn(), removeProjectPath: vi.fn(),
        } as unknown as NestedDependencyCoordinatorRequest['projectCoordinator'],
      }
    );

    await expect(new NestedDependencyCoordinator(operations).execute(request)).resolves.toEqual([]);
    expect(resolveRequestedStoreState).toHaveBeenCalledWith(
      request.registry,
      storePath,
      dependency,
      [],
      'nested-existing',
      {}
    );
    expect(backfill).not.toHaveBeenCalled();
    expect(assertRegistered).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'nested-action', action: 'platforms-skipped',
      libName: dependency.libName, platforms: ['wasm'],
    }));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(
      'decision=skip-unavailable, projectState=unchanged, registryState=unchanged'
    ));
  });

  it('嵌套 General 补平台下载失败时传播异常并阻止继续登记', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-nested-general-supplement-'));
    tempDirs.push(tempRoot);
    const projectRoot = path.join(tempRoot, 'project');
    const targetDir = path.join(projectRoot, '3rdparty', 'nested-general-supplement');
    await fs.mkdir(targetDir, { recursive: true });
    // 提供一个未登记的本地库目录，使流程先按 General 吸收，再进入补平台下载分支。
    await fs.mkdir(path.join(targetDir, 'nested-general-supplement', '_shared'), { recursive: true });
    const dependency = {
      libName: 'nested-general-supplement',
      commit: 'nested-general-supplement-commit',
      branch: 'main',
      url: 'https://example.invalid/nested-general-supplement.git',
      sparse: { macOS: ['macOS'], common: ['resources'] },
    };
    const configPath = path.join(targetDir, 'codepac-dep.json');
    const node: ProjectDependencyNode = {
      dependency,
      source: 'action',
      configPath,
      targetDir,
      linkedPath: path.relative(projectRoot, path.join(targetDir, dependency.libName)),
      effectiveCodepacPlatforms: ['mac'],
      effectiveLinkPlatforms: ['macOS'],
      effectiveVars: {},
    };
    const expandAction = vi.fn().mockResolvedValue({
      status: 'resolved',
      plan: {
        actionName: 'nested-general-supplement',
        command: 'codepac install nested-general-supplement',
        parsed: {
          libraries: [dependency.libName],
          configDir: '.',
          targetDir: '.',
          disableAction: false,
          hasExplicitPlatform: false,
          platforms: [],
          hasExplicitFullGit: false,
          hasExplicitUnshallow: false,
          hasExplicitDisableSparse: false,
        },
        configDir: '.',
        targetDir: '.',
        nestedConfigPath: configPath,
        nestedTargetDir: targetDir,
        inheritedPlatforms: ['mac'],
        effectiveCodepacPlatforms: ['mac'],
        libraries: [dependency.libName],
      },
      nodes: [node],
      actions: [],
      vars: {},
      effectiveLinkPlatforms: ['macOS'],
      ancestry: new Set(),
      diagnostics: [],
    });
    const events: LinkScopePresentationEvent[] = [];
    const failure = new Error('nested General supplement network failure');
    const operations = createOperations({
      prepareWritableDirectory: vi.fn(async (requestedPath) => ({
        requestedPath,
        status: 'safe' as const,
        materializedPaths: [],
      })),
      assertPathOutsideStore: vi.fn(),
      implicitReferenceOwner: vi.fn(() => ({
        libName: dependency.libName,
        commit: dependency.commit,
        linkedPath: node.linkedPath,
      })),
      verifyLocalCommit: vi.fn(async () => ({ reason: 'no_git' as const })),
      assertNoUnknownIntegrityVersionsBeforeRepair: vi.fn(),
      getBlockedRequestedPlatforms: vi.fn(() => []),
      resolveRequestedStoreState: vi.fn(async () => ({
        actualExisting: [],
        registeredMissing: [],
        satisfiedRequested: [],
        missingRequested: ['macOS'],
        physicalPlatforms: [],
        hasSharedDirectory: false,
        hasSharedContent: false,
        layout: 'empty' as const,
      })),
      resolveLibraryGeneralState: vi.fn(async () => false),
      requiresDownloadedStoreRepair: vi.fn(() => false),
    });
    const request = createRequest([actionCandidate('nested-general-supplement')], expandAction, events, {
      projectRoot,
      storePath: path.join(tempRoot, 'store'),
      download: true,
      unverifiedLocalStrategy: 'absorb',
      progress: {
        createDownloadProgress: vi.fn(() => ({
          start: vi.fn(),
          stop: vi.fn(),
          heartbeat: vi.fn(),
        })),
      } as unknown as NestedDependencyCoordinatorRequest['progress'],
      storeCoordinator: {
        ...createRequest([], vi.fn(), []).storeCoordinator,
        apply: vi.fn(async () => ({ platforms: [], isGeneral: true, nestedLibraries: [] })),
        assertRegistered: vi.fn(),
        verifyPlatforms: vi.fn(async () => ({ valid: [], corrupted: [], repairRequired: [], legacy: [] })),
        backfill: vi.fn(),
      } as unknown as NestedDependencyCoordinatorRequest['storeCoordinator'],
      downloadCoordinator: {
        download: vi.fn(async () => { throw failure; }),
      } as unknown as NestedDependencyCoordinatorRequest['downloadCoordinator'],
    });

    await expect(new NestedDependencyCoordinator(operations).execute(request))
      .rejects.toBe(failure);
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'nested-action', action: 'platform-download-failed',
      libName: dependency.libName, error: failure,
    }));
    expect(request.projectCoordinator.apply).not.toHaveBeenCalled();
  });

  it('已有平台子链接且缺失请求平台时不误吸收为 General', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-nested-platform-layout-'));
    tempDirs.push(tempRoot);
    const projectRoot = path.join(tempRoot, 'project');
    const targetDir = path.join(projectRoot, '3rdparty');
    const localPath = path.join(targetDir, 'libpng');
    const storePlatform = path.join(tempRoot, 'store', 'libpng', 'commit', 'macOS');
    await fs.mkdir(storePlatform, { recursive: true });
    await fs.mkdir(localPath, { recursive: true });
    await fs.symlink(storePlatform, path.join(localPath, 'macOS'));

    const dependency = {
      libName: 'libpng',
      commit: 'commit',
      branch: 'develop',
      url: 'https://example.invalid/libpng.git',
      sparse: { macOS: ['macOS'], android: ['android'] },
    };
    const node: ProjectDependencyNode = {
      dependency,
      source: 'action',
      configPath: path.join(targetDir, 'libImageCodec', 'codepac-dep.json'),
      targetDir,
      linkedPath: path.relative(projectRoot, localPath),
      effectiveCodepacPlatforms: ['android'],
      effectiveLinkPlatforms: ['android'],
      effectiveVars: {},
    };
    const expandAction = vi.fn().mockResolvedValue({
      status: 'resolved',
      plan: {
        actionName: undefined,
        command: 'codepac install libpng',
        parsed: {
          libraries: ['libpng'], configDir: '.', targetDir: '.', disableAction: false,
          hasExplicitPlatform: false, platforms: [], hasExplicitFullGit: false,
          hasExplicitUnshallow: false, hasExplicitDisableSparse: false,
        },
        configDir: '.', targetDir: '.', nestedConfigPath: node.configPath,
        nestedTargetDir: targetDir, inheritedPlatforms: ['android'],
        effectiveCodepacPlatforms: ['android'], libraries: ['libpng'],
      },
      nodes: [node], actions: [], vars: {}, effectiveLinkPlatforms: ['android'],
      ancestry: new Set(), diagnostics: [],
    });
    const events: LinkScopePresentationEvent[] = [];
    const operations = createOperations({
      prepareWritableDirectory: vi.fn(async (requestedPath) => ({ requestedPath, status: 'safe' as const, materializedPaths: [] })),
      assertPathOutsideStore: vi.fn(),
      syncCodepacCache: vi.fn(async () => ({
        cachePath: path.join(targetDir, '.cache', 'codepac-dep.json'),
        directoryPreparation: {
          requestedPath: targetDir,
          status: 'safe' as const,
          materializedPaths: [],
        },
      })),
      implicitReferenceOwner: vi.fn(() => ({ libName: dependency.libName, commit: dependency.commit, linkedPath: node.linkedPath })),
      assertNoUnknownIntegrityVersionsBeforeRepair: vi.fn(),
      getBlockedRequestedPlatforms: vi.fn(() => []),
      resolveRequestedStoreState: vi.fn(async () => ({
        actualExisting: [], registeredMissing: [], satisfiedRequested: [], missingRequested: ['android'],
        physicalPlatforms: ['macOS'], hasSharedDirectory: true, hasSharedContent: true,
        layout: 'platforms' as const,
      })),
      resolveLibraryGeneralState: vi.fn(async () => false),
      requiresDownloadedStoreRepair: vi.fn(() => false),
    });
    const request = createRequest([actionCandidate('platform-layout')], expandAction, events, {
      projectRoot,
      storePath: path.join(tempRoot, 'store'),
      download: false,
      context: {
        depth: 0, platforms: ['android'], codepacPlatforms: ['android'], vars: {},
      },
    });

    await expect(new NestedDependencyCoordinator(operations).execute(request)).resolves.toEqual([]);
    expect(operations.identity.verifyLocalCommit).not.toHaveBeenCalled();
    expect(request.projectCoordinator.removeProjectPath).not.toHaveBeenCalled();
    expect(request.projectCoordinator.apply).not.toHaveBeenCalled();
    expect(events).not.toContainEqual(expect.objectContaining({ action: 'download-failed' }));
  });
});
