import { describe, expect, it, vi } from 'vitest';
import {
  LinkPostCommitCoordinator,
  LinkPostCommitError,
  buildLinkCompletionSummary,
  type LinkCompletedScope,
  type LinkPostCommitRequest,
} from '../../src/core/link/post-commit-coordinator.js';
import type { LinkScopeCompletedResult } from '../../src/core/link/types.js';
import type { SpaceService } from '../../src/core/space/service.js';
import type { LinkLayoutConversionCoordinator } from '../../src/core/link/layout-conversion-coordinator.js';
import type { StoreLayoutConversionResult } from '../../src/core/store-import.js';
import type { CleanupCandidate, CleanupPlan, StoreSpaceSnapshot } from '../../src/core/space/types.js';
import { createSpaceAmount } from '../../src/core/space/types.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';
import { LINK_INTERACTION_CANCELLED } from '../../src/core/link/interaction.js';
import * as logger from '../../src/utils/logger.js';

function completed(identity: string, savedBytes = 0): LinkScopeCompletedResult {
  return {
    status: 'completed',
    linkedDeps: [],
    nestedLinkedDeps: [
      { libName: `${identity}-nested`, commit: 'nested', platform: 'macOS', linkedPath: 'nested' },
    ],
    implicitStoreReferences: [],
    downloadedLibs: [`${identity}-downloaded`],
    savedBytes,
    finalLinkPlatforms: ['macOS'],
    stats: { linked: 1, relink: 1, replace: 1, absorb: 1, missing: 0, linkNew: 1 },
  };
}

function scope(scopeName: string, scopePath: string, savedBytes = 0): LinkCompletedScope {
  return { scopeName, scopePath, result: completed(scopePath, savedBytes) };
}

function snapshot(physicalBytes = 4096): StoreSpaceSnapshot {
  const amount = createSpaceAmount(physicalBytes, 'allocated', 'exact');
  return {
    id: 'snapshot',
    storePath: '/store',
    mode: 'summary',
    createdAt: 1,
    commits: [],
    totals: {
      physical: amount,
      registered: amount,
      differenceBytes: 0,
      reclaimable: createSpaceAmount(0, 'allocated', 'exact'),
    },
    issues: [],
    ignoredArtifacts: [],
  };
}

function candidate(
  registeredBytes = 2048,
  libName = 'lib-unused',
  unlinkedAt = 1
): CleanupCandidate {
  return {
    id: { libName, commit: 'unused-commit' },
    layout: 'platformed',
    platforms: [
      {
        platform: 'macOS',
        storeKey: `${libName}:unused-commit:macOS`,
        registeredBytes,
        referencedBy: [],
        referenceStatus: 'unreferenced',
        unlinkedAt,
      },
    ],
    sharedBytes: 0,
    registeredBytes,
    unknownChildren: [],
    libraryRecordPresent: true,
    state: 'consistent',
  };
}

function cleanupPlan(): CleanupPlan {
  return {
    id: 'cleanup-plan',
    storePath: '/store',
    reason: 'capacity',
    allowUnknownIntegrityVersion: false,
    createdAt: 1,
    groups: [],
    expectedRelease: createSpaceAmount(2048, 'recorded', 'exact'),
    warnings: ['计划提示'],
  };
}

function conversion(finalize = vi.fn().mockResolvedValue(undefined)): StoreLayoutConversionResult {
  return {
    transactionId: 'conversion-tx',
    direction: 'platform-to-general',
    libName: 'lib-layout',
    commit: 'layout-commit',
    sharedPath: '/store/lib-layout/layout-commit/_shared',
    added: true,
    nestedLibraries: [],
    finalize,
    rollback: vi.fn(),
  };
}

function createContext(options: {
  candidates?: CleanupCandidate[];
  cleanStrategy?: 'capacity' | 'manual';
  interactive?: boolean;
  yes?: boolean;
  capacityAction?: string | typeof LINK_INTERACTION_CANCELLED;
  conversion?: StoreLayoutConversionResult;
  executePrepared?: ReturnType<typeof vi.fn>;
} = {}) {
  const order: string[] = [];
  const generalCleanup = vi.fn(async () => { order.push('cleanup-general'); });
  const platformCleanup = vi.fn(async () => { order.push('cleanup-platform'); });
  const generalList = vi.fn(() => []);
  const platformList = vi.fn(() => []);
  const layoutCoordinator = {
    generalQueue: { list: generalList, cleanup: generalCleanup },
    platformQueue: { list: platformList, cleanup: platformCleanup },
  } as unknown as LinkLayoutConversionCoordinator;
  const candidates = options.candidates ?? [];
  const plan = cleanupPlan();
  const prepare = vi.fn(async () => {
    order.push('prepare-cleanup');
    return { plan, journal: {} };
  });
  const executePrepared = options.executePrepared ?? vi.fn(async () => {
    order.push('execute-cleanup');
    return {
      planId: plan.id,
      status: 'completed',
      released: createSpaceAmount(2048, 'allocated', 'exact'),
      succeeded: [{
        id: { libName: 'lib-unused', commit: 'unused-commit' },
        platform: 'macOS',
        released: createSpaceAmount(2048, 'allocated', 'exact'),
        removedStoreKeys: ['lib-unused:unused-commit:macOS'],
      }],
      failed: [],
    };
  });
  const spaceService = {
    buildSnapshot: vi.fn(async () => {
      order.push('snapshot');
      return snapshot();
    }),
    getCleanupCandidates: vi.fn(() => {
      order.push('cleanup-candidates');
      return candidates;
    }),
    buildCleanupPlan: vi.fn(async () => {
      order.push('build-cleanup-plan');
      return plan;
    }),
    createCleanupExecutor: vi.fn(() => ({ prepare, executePrepared })),
  } as unknown as SpaceService;
  const presentation = {
    present: vi.fn(async (event: { type: string }) => { order.push(`present:${event.type}`); }),
  };
  const interaction = {
    selectCapacityCleanup: vi.fn(async () => options.capacityAction ?? 'all'),
  };
  const updateChecker = {
    check: vi.fn(async () => { order.push('update'); }),
  };
  const selectedConversion = options.conversion ?? conversion(vi.fn(async () => {
    order.push('finalize');
  }));
  const request = {
    requestId: 'post-commit-request',
    projectRoot: '/project',
    projectHash: 'project-hash',
    transactionId: 'project-tx',
    mainScope: scope('主项目', 'main', 100),
    submodules: [scope('模块一', 'modules/one', 200)],
    conversions: [selectedConversion],
    layoutCoordinator,
    storePath: '/store',
    spaceService,
    interaction: interaction as unknown as LinkPostCommitRequest['interaction'],
    presentation,
    settings: {
      getCleanStrategy: vi.fn(async () => options.cleanStrategy ?? 'manual'),
      getUnreferencedThreshold: vi.fn(async () => 1),
      isInteractive: () => options.interactive ?? true,
      assumeYes: () => options.yes ?? false,
    },
    updateChecker,
  } satisfies LinkPostCommitRequest;
  return {
    request,
    order,
    presentation,
    interaction,
    updateChecker,
    settings: request.settings,
    spaceService,
    prepare,
    executePrepared,
    generalCleanup,
    platformCleanup,
    generalList,
    platformList,
  };
}

describe('LinkPostCommitCoordinator', () => {
  it('按作用域顺序形成完成统计', () => {
    const summary = buildLinkCompletionSummary(
      scope('主项目', 'main', 100),
      [scope('模块一', 'modules/one', 200)]
    );

    expect(summary).toMatchObject({
      totalLinked: 14,
      savedBytes: 300,
      main: { scopeName: '主项目', topLevelCount: 6, nestedCount: 1, totalCount: 7 },
      submodules: [
        { scopeName: '模块一', scopePath: 'modules/one', totalCount: 7 },
      ],
    });
  });

  it('在项目事务提交后依次完成布局、报告、容量清理和更新检查', async () => {
    const context = createContext({
      candidates: [candidate()],
      cleanStrategy: 'capacity',
      capacityAction: 'all',
    });

    const result = await new LinkPostCommitCoordinator().execute(context.request);

    expect(result).toMatchObject({
      status: 'completed',
      capacityCleanup: { status: 'completed', removedCount: 1, releasedBytes: 2048 },
    });
    expect(context.order).toEqual([
      'finalize',
      'cleanup-general',
      'cleanup-platform',
      'present:completion-summary',
      'snapshot',
      'present:space-summary',
      'cleanup-candidates',
      'present:unreferenced-summary',
      'present:capacity-threshold-exceeded',
      'build-cleanup-plan',
      'present:cleanup-plan-warning',
      'present:cleanup-started',
      'prepare-cleanup',
      'execute-cleanup',
      'present:cleanup-completed',
      'update',
    ]);
    expect(context.interaction.selectCapacityCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ halfBytes: 2048, allBytes: 2048 })
    );
  });

  it('ESC 取消容量选择时视为跳过并继续更新检查', async () => {
    const context = createContext({
      candidates: [candidate()],
      cleanStrategy: 'capacity',
      capacityAction: LINK_INTERACTION_CANCELLED,
    });

    const result = await new LinkPostCommitCoordinator().execute(context.request);

    expect(result.capacityCleanup).toEqual({ status: 'skipped', threshold: 1 });
    expect(context.prepare).not.toHaveBeenCalled();
    expect(context.updateChecker.check).toHaveBeenCalledOnce();
  });

  it('yes 或非交互模式超过阈值时只展示手动清理提示', async () => {
    const context = createContext({
      candidates: [candidate()],
      cleanStrategy: 'capacity',
      yes: true,
    });

    const result = await new LinkPostCommitCoordinator().execute(context.request);

    expect(result.capacityCleanup).toEqual({ status: 'manual', threshold: 1 });
    expect(context.interaction.selectCapacityCleanup).not.toHaveBeenCalled();
    expect(context.presentation.present).toHaveBeenCalledWith({ type: 'capacity-manual-hint' });
  });

  it('非交互模式超过阈值时继续只展示手动清理提示', async () => {
    const context = createContext({
      candidates: [candidate()],
      cleanStrategy: 'capacity',
      interactive: false,
    });

    const result = await new LinkPostCommitCoordinator().execute(context.request);

    expect(result.capacityCleanup).toEqual({ status: 'manual', threshold: 1 });
    expect(context.interaction.selectCapacityCleanup).not.toHaveBeenCalled();
    expect(context.presentation.present).toHaveBeenCalledWith({ type: 'capacity-manual-hint' });
  });

  it('半量选择使用按未引用时间形成的半量候选', async () => {
    const older = candidate(2048, 'lib-older', 1);
    const newer = candidate(2048, 'lib-newer', 2);
    const context = createContext({
      candidates: [older, newer],
      cleanStrategy: 'capacity',
      capacityAction: 'half',
    });

    await new LinkPostCommitCoordinator().execute(context.request);

    expect(context.interaction.selectCapacityCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ halfBytes: 2048, allBytes: 4096 })
    );
    expect(context.spaceService.buildCleanupPlan).toHaveBeenCalledWith({
      reason: 'capacity',
      selections: [
        { id: older.id, platforms: 'all' },
      ],
      requireUnreferenced: true,
    });
  });

  it('保持清理策略与容量阈值的条件读取时点', async () => {
    const noCandidates = createContext();
    await new LinkPostCommitCoordinator().execute(noCandidates.request);
    expect(noCandidates.settings.getCleanStrategy).not.toHaveBeenCalled();
    expect(noCandidates.settings.getUnreferencedThreshold).not.toHaveBeenCalled();

    const manualStrategy = createContext({
      candidates: [candidate()],
      cleanStrategy: 'manual',
    });
    await new LinkPostCommitCoordinator().execute(manualStrategy.request);
    expect(manualStrategy.settings.getCleanStrategy).toHaveBeenCalledOnce();
    expect(manualStrategy.settings.getUnreferencedThreshold).not.toHaveBeenCalled();
  });

  it('布局结束处理失败时报告已提交状态和恢复要求', async () => {
    const finalizeFailure = new Error('finalize failed');
    const context = createContext({
      conversion: conversion(vi.fn().mockRejectedValue(finalizeFailure)),
    });

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause);

    expect(error).toBeInstanceOf(LinkPostCommitError);
    expect(error).toMatchObject({
      projectTransaction: 'committed',
      stage: 'finalize-layout-conversions',
      operation: 'finalize-store-layout:platform-to-general',
      layoutState: 'recovery-required',
      originalError: finalizeFailure,
    });
    expect(context.generalCleanup).toHaveBeenCalledOnce();
    expect(context.platformCleanup).toHaveBeenCalledOnce();
  });

  it.each([
    { queue: 'general' as const, operation: 'cleanup-general-layout-downloads' },
    { queue: 'platform' as const, operation: 'cleanup-platform-layout-downloads' },
  ])('$queue 布局下载队列失败时报告准确队列并保持提交状态', async ({ queue, operation }) => {
    const context = createContext();
    const cleanupFailure = new Error(`${queue} cleanup failed`);
    const cleanup = queue === 'general' ? context.generalCleanup : context.platformCleanup;
    cleanup.mockRejectedValue(cleanupFailure);

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause);

    expect(error).toMatchObject({
      projectTransaction: 'committed',
      stage: 'cleanup-layout-downloads',
      operation,
      originalError: cleanupFailure,
    });
    if (queue === 'general') {
      expect(context.generalCleanup).toHaveBeenCalledTimes(2);
      expect(context.platformCleanup).toHaveBeenCalledOnce();
    } else {
      expect(context.generalCleanup).toHaveBeenCalledTimes(2);
      expect(context.platformCleanup).toHaveBeenCalledTimes(2);
    }
  });

  it('主要异常发生后两类下载清理全部执行且清理异常不替代主要异常', async () => {
    const primaryFailure = new Error('completion presentation failed');
    const generalCleanupFailure = new Error('general cleanup failed');
    const context = createContext();
    context.presentation.present.mockRejectedValueOnce(primaryFailure);
    context.generalCleanup
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(generalCleanupFailure);

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause);

    expect(error).toMatchObject({
      stage: 'build-completion-summary',
      operation: 'present-completion-summary',
      originalError: primaryFailure,
    });
    expect(context.generalCleanup).toHaveBeenCalledTimes(2);
    expect(context.platformCleanup).toHaveBeenCalledTimes(2);
  });

  it('失败收尾读取队列状态异常时仍清理两类队列并保留主要异常', async () => {
    const primaryFailure = new Error('finalize failed');
    const context = createContext({
      conversion: conversion(vi.fn().mockRejectedValue(primaryFailure)),
    });
    context.generalList.mockImplementationOnce(() => { throw new Error('list failed'); });

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause);

    expect(error.originalError).toBe(primaryFailure);
    expect(context.generalCleanup).toHaveBeenCalledOnce();
    expect(context.platformCleanup).toHaveBeenCalledOnce();
  });

  it('结构化展示失败时报告对应展示操作且保持已完成的清理状态', async () => {
    const context = createContext({
      candidates: [candidate()],
      cleanStrategy: 'capacity',
    });
    const presentationFailure = new Error('cleanup completed presentation failed');
    const debugSpy = vi.spyOn(logger, 'debug');
    context.presentation.present.mockImplementation(async (event: { type: string }) => {
      if (event.type === 'cleanup-completed') throw presentationFailure;
    });

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause);

    expect(error).toMatchObject({
      projectTransaction: 'committed',
      stage: 'execute-capacity-cleanup',
      operation: 'present-cleanup-completed',
      capacityState: 'completed',
      originalError: presentationFailure,
    });
    expect(
      debugSpy.mock.calls.some(
        ([message]) =>
          String(message).includes('event=cleanup-completed') &&
          String(message).includes('cleanup completed presentation failed')
      )
    ).toBe(true);
  });

  it('清理计划形成失败时报告准备阶段且不开始持久化', async () => {
    const context = createContext({
      candidates: [candidate()],
      cleanStrategy: 'capacity',
    });
    const planFailure = new Error('cleanup plan failed');
    vi.mocked(context.spaceService.buildCleanupPlan).mockRejectedValueOnce(planFailure);

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause);

    expect(error).toMatchObject({
      projectTransaction: 'committed',
      stage: 'prepare-capacity-cleanup',
      operation: 'build-capacity-cleanup-plan',
      capacityState: 'not-started',
      originalError: planFailure,
    });
    expect(context.prepare).not.toHaveBeenCalled();
  });

  it('更新检查异常时报告更新阶段并保持提交状态', async () => {
    const context = createContext();
    const updateFailure = new Error('update failed');
    context.updateChecker.check.mockRejectedValueOnce(updateFailure);

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause);

    expect(error).toMatchObject({
      projectTransaction: 'committed',
      stage: 'check-updates',
      operation: 'check-for-updates',
      originalError: updateFailure,
    });
  });

  it('容量清理执行中断时报告恢复要求', async () => {
    const executeFailure = new Error('cleanup interrupted');
    const context = createContext({
      candidates: [candidate()],
      cleanStrategy: 'capacity',
      executePrepared: vi.fn().mockRejectedValue(executeFailure),
    });

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause);

    expect(error).toMatchObject({
      projectTransaction: 'committed',
      stage: 'execute-capacity-cleanup',
      operation: 'execute-capacity-cleanup',
      capacityState: 'recovery-required',
      originalError: executeFailure,
    });
  });

  it('容量清理部分完成时保留 IOERR 和部分完成状态', async () => {
    const context = createContext({
      candidates: [candidate()],
      cleanStrategy: 'capacity',
      executePrepared: vi.fn().mockResolvedValue({
        planId: 'cleanup-plan',
        status: 'partial',
        released: createSpaceAmount(0, 'allocated', 'exact'),
        succeeded: [],
        failed: [{
          id: { libName: 'lib-unused', commit: 'unused-commit' },
          platform: 'macOS',
          state: 'prepared',
          message: 'partial cleanup',
        }],
      }),
    });

    const error = await new LinkPostCommitCoordinator()
      .execute(context.request)
      .catch((cause) => cause) as LinkPostCommitError;

    expect(error.capacityState).toBe('partial');
    expect(error.originalError).toBeInstanceOf(CommandFailure);
    expect((error.originalError as CommandFailure).exitCode).toBe(EXIT_CODES.IOERR);
  });
});
