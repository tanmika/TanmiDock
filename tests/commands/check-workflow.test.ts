import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  registry: {
    load: vi.fn(),
    reload: vi.fn(),
    listProjects: vi.fn(),
    listLibraries: vi.fn(),
    listStores: vi.fn(),
    hashPath: vi.fn((value: string) => `hash:${value}`),
    getLibraryKey: vi.fn((libName: string, commit: string) => `${libName}:${commit}`),
    getLibrary: vi.fn(),
    getLibraryStoreKeys: vi.fn(),
    getStore: vi.fn(),
    getProject: vi.fn(),
    removeProject: vi.fn(),
    findStaleProjects: vi.fn(),
    updateProject: vi.fn(),
    save: vi.fn(),
  },
  buildSnapshot: vi.fn(),
  buildCalibrationPlan: vi.fn(),
  executeCalibration: vi.fn(),
  recoverPending: vi.fn(),
  repairProjectReferences: vi.fn(),
  inspectStoreImports: vi.fn(),
  inspectStoreLayoutConversions: vi.fn(),
  inspectStorePlatformLayoutConversions: vi.fn(),
  inspectStoreReplacements: vi.fn(),
  recoverProjectTransactions: vi.fn(),
  getPendingProjectTransactions: vi.fn(),
  prepareWriteRecovery: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  hint: vi.fn(),
  debug: vi.fn(),
  clearLine: vi.fn(),
  cursorTo: vi.fn(),
  selectWithCancel: vi.fn(),
  checkboxWithCancel: vi.fn(),
  confirmWithCancel: vi.fn(),
  storeExists: vi.fn(),
  isMaterializedStoreDirectory: vi.fn(),
  fullVerify: vi.fn(),
  buildCleanupPlan: vi.fn(),
  executeCleanup: vi.fn(),
  inspectCleanupLogs: vi.fn(),
  listPendingMigrations: vi.fn(),
}));

vi.mock('node:readline', () => ({
  clearLine: mocks.clearLine,
  cursorTo: mocks.cursorTo,
}));

vi.mock('fs/promises', () => ({
  default: {
    access: vi.fn(),
    readdir: vi.fn(),
    stat: vi.fn(),
    lstat: vi.fn(),
    readlink: vi.fn(),
    unlink: vi.fn(),
  },
}));

vi.mock('../../src/core/codepac.js', () => ({
  checkCodepacEnvironment: vi.fn().mockResolvedValue({
    ok: true,
    codepacCommand: { ok: true, command: 'command -v codepac', message: '可用' },
    git: {
      ok: true,
      command: 'git --version',
      minimumVersion: '2.22.0',
      version: '2.40.0',
      message: '可用',
    },
    gitLfs: { ok: true, commands: {}, message: '可用' },
    codepacVersion: {
      ok: true,
      command: 'codepac --version',
      version: 'Version 2.0.58',
      message: '可用',
    },
  }),
}));

vi.mock('../../src/utils/disk.js', () => ({
  getDiskInfo: vi
    .fn()
    .mockResolvedValue([{ path: '/', total: 1_000_000, free: 500_000, isSystem: true }]),
  formatSize: vi.fn((bytes: number) => `${bytes}B`),
  formatSignedSize: vi.fn((bytes: number) => `${bytes > 0 ? '+' : ''}${bytes}B`),
}));

vi.mock('../../src/core/config.js', () => ({
  load: vi.fn().mockResolvedValue({ storePath: '/store' }),
  checkConfigVersion: vi.fn().mockReturnValue('current'),
}));

vi.mock('../../src/core/registry.js', () => ({
  getRegistry: vi.fn(() => mocks.registry),
}));

vi.mock('../../src/core/write-recovery-coordinator.js', () => {
  class WriteRecoveryCoordinatorError extends Error {
    constructor(
      message: string,
      readonly progress: {
        stage: string;
        initialStorePath?: string;
        storePath?: string;
        recoveredProjectTransactions?: number;
        recoveredStoreChanges?: number;
        recoveredCleanupGroups?: number;
        recoveredStoreMigrations?: number;
      },
      options?: ErrorOptions
    ) {
      super(message, options);
      this.name = 'WriteRecoveryCoordinatorError';
    }
  }
  return {
    WriteRecoveryCoordinator: class WriteRecoveryCoordinator {
      prepare(options: { command: string }) {
        return mocks.prepareWriteRecovery(options);
      }
    },
    WriteRecoveryCoordinatorError,
  };
});

vi.mock('../../src/core/store.js', () => ({
  getStorePath: vi.fn().mockResolvedValue('/store'),
  existsAt: mocks.storeExists,
  fullVerifyAt: mocks.fullVerify,
}));

vi.mock('../../src/core/store-write-protection.js', () => ({
  isMaterializedStoreDirectory: mocks.isMaterializedStoreDirectory,
}));

vi.mock('../../src/core/space/service.js', () => ({
  SpaceService: class {
    buildSnapshot = mocks.buildSnapshot;
    buildCalibrationPlan = mocks.buildCalibrationPlan;

    createCleanupExecutor() {
      return { recoverPending: mocks.recoverPending, execute: mocks.executeCleanup };
    }

    buildCleanupPlan = mocks.buildCleanupPlan;

    repairProjectReferences = mocks.repairProjectReferences;

    createCalibrationExecutor() {
      return { execute: mocks.executeCalibration };
    }
  },
}));

vi.mock('../../src/core/space/cleanup-journal.js', () => ({
  CleanupJournal: {
    inspectPending: mocks.inspectCleanupLogs,
  },
}));

vi.mock('../../src/core/space/migration-journal.js', () => ({
  MigrationJournal: {
    listPending: mocks.listPendingMigrations,
  },
}));

vi.mock('../../src/core/store-import-journal.js', () => ({
  StoreImportJournal: {
    inspectPending: mocks.inspectStoreImports,
  },
}));

vi.mock('../../src/core/store-layout-conversion-journal.js', () => ({
  StoreLayoutConversionJournal: {
    inspect: mocks.inspectStoreLayoutConversions,
  },
}));

vi.mock('../../src/core/store-platform-layout-conversion-journal.js', () => ({
  StorePlatformLayoutConversionJournal: {
    inspect: mocks.inspectStorePlatformLayoutConversions,
  },
}));

vi.mock('../../src/core/store-replacement-journal.js', () => ({
  StoreReplacementJournal: {
    inspect: mocks.inspectStoreReplacements,
  },
}));

vi.mock('../../src/core/transaction.js', () => ({
  Transaction: {
    recoverPendingTransactions: mocks.recoverProjectTransactions,
    getPendingTransactions: mocks.getPendingProjectTransactions,
  },
}));

vi.mock('../../src/utils/global-lock.js', () => ({
  withGlobalLock: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../src/utils/logger.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/utils/logger.js')>(
    '../../src/utils/logger.js'
  );
  return {
    info: mocks.info,
    warn: mocks.warn,
    success: mocks.success,
    error: mocks.error,
    hint: mocks.hint,
    blank: vi.fn(),
    title: vi.fn(),
    separator: vi.fn(),
    colorize: vi.fn((value: string) => value),
    debug: mocks.debug,
    withStdoutLogsSuppressed: actual.withStdoutLogsSuppressed,
  };
});

vi.mock('../../src/utils/prompt.js', () => ({
  selectWithCancel: mocks.selectWithCancel,
  checkboxWithCancel: mocks.checkboxWithCancel,
  confirmWithCancel: mocks.confirmWithCancel,
  PROMPT_CANCELLED: Symbol('PROMPT_CANCELLED'),
}));

import fs from 'fs/promises';
import { collectCheckResult } from '../../src/core/check/collector.js';
import { calibrationPlanSignature } from '../../src/core/space/calibration-planner.js';
import { CalibrationExecutionError } from '../../src/core/space/calibration-executor.js';
import { CleanupExecutionError } from '../../src/core/space/cleanup-executor.js';
import { WriteRecoveryCoordinatorError } from '../../src/core/write-recovery-coordinator.js';
import {
  renderRepairCoordinationResult,
  requestInteractiveRepairSelection,
} from '../../src/commands/check-presentation.js';
import type { CheckResult } from '../../src/core/check/types.js';
import {
  coordinateCheckCollection,
  coordinateConfirmedRepair,
  prepareCheckState,
  RepairPreparationError,
} from '../../src/core/check/coordinator.js';
import { PROMPT_CANCELLED } from '../../src/utils/prompt.js';
import {
  createCheckCommand,
  fixCorruptedStores,
  checkStoreIntegrity,
} from '../../src/commands/check.js';

function amount(bytes: number) {
  return {
    bytes,
    basis: 'allocated' as const,
    quality: 'exact' as const,
    observedAt: 1,
  };
}

function writeRecoveryResult(overrides: Record<string, unknown> = {}) {
  return {
    registry: mocks.registry,
    initialStorePath: '/store',
    storePath: '/store',
    recoveredProjectTransactions: 0,
    recoveredStoreChanges: 0,
    recoveredCleanupGroups: 0,
    recoveredStoreMigrations: 0,
    registryMigration: {
      changed: false,
      referencesAdded: 0,
      referenceFieldsCleared: 0,
      sharedStoresAdded: 0,
    },
    ...overrides,
  };
}

function createSnapshot(issues: CheckResult['space']['issues'] = []) {
  return {
    id: 'snapshot-a',
    storePath: '/store',
    mode: 'audit' as const,
    createdAt: 1,
    commits: [],
    totals: {
      physical: amount(200),
      registered: amount(100),
      differenceBytes: 100,
      reclaimable: amount(0),
    },
    issues,
    ignoredArtifacts: [],
  };
}

function createPlan() {
  return {
    id: 'plan-a',
    snapshotId: 'snapshot-a',
    createdAt: 1,
    actions: [
      {
        kind: 'refresh-size' as const,
        storeKey: 'libA:commit-a:macOS',
        previousBytes: 100,
        measuredBytes: 200,
      },
    ],
    protectedIntegrity: [],
    unregistered: {
      targets: [
        {
          id: { libName: 'libB', commit: 'commit-b' },
          platform: 'wasm',
          physicalPath: '/store/libB/commit-b/wasm',
          measured: amount(50),
          referenceStatus: 'unreferenced' as const,
          projectRefs: [],
          referenceWarnings: [],
        },
      ],
      totalCount: 1,
      totalBytes: 50,
      deletableCount: 1,
      deletableBytes: 50,
      protectedCount: 0,
    },
    summary: {
      changedCount: 1,
      changedDifferenceBytes: 100,
      missingCount: 0,
      missingRegisteredBytes: 0,
      duplicateSharedCount: 0,
      ignoredArtifactCount: 0,
    },
  };
}

function createCheckResult(): CheckResult {
  const issue = {
    kind: 'changed' as const,
    id: { libName: 'libA', commit: 'sensitive-version' },
    platform: 'macOS',
    message: '容量变化',
    registeredBytes: 100,
    measuredBytes: 200,
  };
  const snapshot = createSnapshot([issue]);
  const plan = createPlan();
  return {
    environment: {
      codepac: { ok: true, message: '可用', details: {} },
      config: { ok: true, message: '可用' },
      store: { ok: true, path: '/store', message: '/store' },
      disk: { ok: true, free: 500_000, warn: false, message: '可用' },
    },
    integrity: {
      invalidProjects: [],
      danglingLinks: [],
      orphanLibraries: [],
      missingLibraries: [],
      staleReferences: [],
      corruptedStores: [],
      legacyIntegrityStores: [],
      unknownIntegrityStores: [],
    },
    space: {
      snapshotId: snapshot.id,
      totals: snapshot.totals,
      issues: snapshot.issues,
      calibrationPlan: plan,
    },
    summary: {
      envErrors: 0,
      envWarnings: 0,
      integrityIssues: 0,
      uncachedDependencies: 0,
      reclaimableSize: 0,
      spaceIssues: 1,
    },
  } as CheckResult;
}

const checkOptions = {
  fix: false,
  dryRun: false,
  json: false,
  force: true,
  integrity: false,
};

async function runCheckCommand(options: typeof checkOptions): Promise<void> {
  const args = [
    ...(options.fix ? ['--fix'] : []),
    ...(options.dryRun ? ['--dry-run'] : []),
    ...(options.json ? ['--json'] : []),
    ...(options.force ? ['--force'] : []),
    ...(options.integrity ? ['--integrity'] : []),
  ];
  await createCheckCommand().parseAsync(args, { from: 'user' });
}

describe('check workflow', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.debug.mockReset();
    mocks.registry.load.mockResolvedValue(undefined);
    mocks.registry.reload.mockResolvedValue(undefined);
    mocks.registry.listProjects.mockReturnValue([]);
    mocks.registry.listLibraries.mockReturnValue([]);
    mocks.registry.listStores.mockReturnValue([]);
    mocks.registry.getLibrary.mockReturnValue(undefined);
    mocks.registry.getLibraryStoreKeys.mockReturnValue([]);
    mocks.registry.getStore.mockReturnValue(undefined);
    mocks.registry.getProject.mockReturnValue(undefined);
    mocks.registry.findStaleProjects.mockResolvedValue([]);
    mocks.registry.updateProject.mockReset();
    mocks.registry.save.mockResolvedValue(undefined);
    mocks.storeExists.mockResolvedValue(false);
    mocks.isMaterializedStoreDirectory.mockResolvedValue(false);
    vi.mocked(fs.access).mockResolvedValue(undefined);
    vi.mocked(fs.readdir).mockResolvedValue([]);
    vi.mocked(fs.lstat).mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    mocks.recoverPending.mockResolvedValue(0);
    mocks.inspectStoreImports.mockResolvedValue({ journals: [], corruptedFiles: [] });
    mocks.inspectStoreLayoutConversions.mockResolvedValue({ journals: [], corruptedFiles: [] });
    mocks.inspectStorePlatformLayoutConversions.mockResolvedValue({
      journals: [],
      corruptedFiles: [],
    });
    mocks.inspectStoreReplacements.mockResolvedValue({ journals: [], corruptedFiles: [] });
    mocks.inspectCleanupLogs.mockResolvedValue({ journals: [], corruptedFiles: [] });
    mocks.listPendingMigrations.mockResolvedValue([]);
    mocks.recoverProjectTransactions.mockResolvedValue(0);
    mocks.getPendingProjectTransactions.mockResolvedValue([]);
    mocks.prepareWriteRecovery.mockResolvedValue(writeRecoveryResult());
    mocks.fullVerify.mockResolvedValue({ valid: true });
    mocks.buildCleanupPlan.mockResolvedValue({
      id: 'cleanup-plan',
      groups: [],
      warnings: [],
      expectedRelease: amount(0),
    });
    mocks.executeCleanup.mockResolvedValue({
      planId: 'cleanup-plan',
      status: 'completed',
      released: amount(0),
      succeeded: [],
      failed: [],
    });
    mocks.repairProjectReferences.mockResolvedValue({
      projectsUpdated: 0,
      dependenciesAdded: 0,
      storeReferencesAdded: 0,
      repairedTargets: [],
      details: [],
    });

    const snapshot = createSnapshot();
    const plan = createPlan();
    plan.actions = [];
    plan.unregistered.targets = [];
    plan.unregistered.totalCount = 0;
    plan.unregistered.totalBytes = 0;
    plan.unregistered.deletableCount = 0;
    plan.unregistered.deletableBytes = 0;
    mocks.buildSnapshot.mockImplementation(
      async (_mode: string, _targets: unknown, onProgress?: (progress: unknown) => void) => {
        onProgress?.({ phase: 'inspect-commits', completedCommits: 0, totalCommits: 2 });
        onProgress?.({ phase: 'inspect-commits', completedCommits: 2, totalCommits: 2 });
        onProgress?.({ phase: 'measure-store', completedCommits: 2, totalCommits: 2 });
        onProgress?.({ phase: 'completed', completedCommits: 2, totalCommits: 2 });
        return snapshot;
      }
    );
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.executeCalibration.mockImplementation(async (calibrationPlan) => {
      // 与生产 CalibrationExecutor 一致：执行前重新审计并拒绝已经失效的计划。
      const validationSnapshot = await mocks.buildSnapshot('audit');
      const validationPlan = mocks.buildCalibrationPlan(validationSnapshot);
      if (calibrationPlanSignature(validationPlan) !== calibrationPlanSignature(calibrationPlan)) {
        throw new Error('扫描后 Store 目录、容量或项目引用发生变化，请重新运行 td calibrate');
      }
      const finalSnapshot = await mocks.buildSnapshot('audit');
      return {
        planId: calibrationPlan.id,
        metadataActionCount: calibrationPlan.actions.length,
        finalSnapshot,
      };
    });
    process.exitCode = undefined;
  });

  it('reports stage and commit progress during collection', async () => {
    const progress: Array<{ stage: string; state: string }> = [];

    await collectCheckResult({ onProgress: (event) => progress.push(event) });

    expect(progress).toContainEqual({ stage: 'environment', state: 'started' });
    expect(progress).toContainEqual({ stage: 'integrity', state: 'completed' });
    expect(progress).toContainEqual(
      expect.objectContaining({
        stage: 'space',
        state: 'progress',
        progress: expect.objectContaining({ completedCommits: 2, totalCommits: 2 }),
      })
    );
    expect(progress.at(-1)).toEqual({ stage: 'space', state: 'completed' });
  });

  it('keeps collection and space audit results when every progress notification throws', async () => {
    const onProgress = vi.fn(() => {
      throw new Error('collection display failed');
    });

    const result = await collectCheckResult({ onProgress });

    expect(onProgress).toHaveBeenCalled();
    expect(result.space.error).toBeUndefined();
    expect(result.space.snapshotId).toBe('snapshot-a');
    expect(result.summary.spaceIssues).toBe(result.space.issues.length);
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('检查进度回调异常: stage=space')
    );
  });

  it('keeps the completed collection when result logs fail across inspectors and the collector', async () => {
    mocks.debug.mockImplementation((message) => {
      if (
        message.includes('环境检测完成') ||
        message.includes('完整性检查器调用') ||
        message.includes('数据一致性检查完成') ||
        message.includes('完整性检查器返回') ||
        message.includes('Store 变更日志分类检查开始') ||
        message.includes('Store 变更日志分类检查完成') ||
        message.includes('Store 变更日志检查完成') ||
        message.includes('项目事务日志检查完成') ||
        message.includes('恢复日志汇总检查完成') ||
        message.includes('恢复日志检查器调用') ||
        message.includes('恢复日志检查器返回') ||
        message.includes('audit 开始') ||
        message.includes('audit 完成') ||
        message.includes('健康检查完成')
      ) {
        throw new Error('collection result logger failed');
      }
    });

    const result = await collectCheckResult({ integrity: true });

    expect(result.space.error).toBeUndefined();
    expect(result.space.snapshotId).toBe('snapshot-a');
    expect(result.summary.spaceIssues).toBe(result.space.issues.length);
  });

  it('keeps prepareCheckState successful when its completion log fails', async () => {
    mocks.debug.mockImplementation((message) => {
      if (message.includes('写入型前置恢复完成')) {
        throw new Error('prepare check result logger failed');
      }
    });

    await expect(prepareCheckState(false)).resolves.toBeUndefined();

    expect(mocks.prepareWriteRecovery).toHaveBeenCalledOnce();
  });

  it('keeps prepareRepairState successful when its completion log fails', async () => {
    const result = createCheckResult();
    mocks.debug.mockImplementation((message) => {
      if (
        message.includes('修复写入准备调用') ||
        message.includes('修复写入准备完成')
      ) {
        throw new Error('prepare repair result logger failed');
      }
    });

    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.stage).toBe('completed');
    expect(outcome.preparation).toEqual({
      recoveredProjectTransactions: 0,
      recoveredStoreChanges: 0,
      recoveredCleanupGroups: 0,
      recoveredStoreMigrations: 0,
      registryMigrated: false,
    });
    expect(outcome.presentation).not.toContainEqual(
      expect.objectContaining({ message: expect.stringContaining('写入准备恢复:') })
    );
  });

  it('成功准备时展示四类实际恢复数量', async () => {
    const result = createCheckResult();
    mocks.prepareWriteRecovery.mockResolvedValueOnce(writeRecoveryResult({
      recoveredProjectTransactions: 2,
      recoveredStoreChanges: 3,
      recoveredCleanupGroups: 4,
      recoveredStoreMigrations: 5,
    }));

    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(outcome.presentation).toContainEqual({
      level: 'info',
      message: '写入准备恢复: 项目事务 2，Store 变更 3，清理组 4，Store 迁移 5',
    });
    renderRepairCoordinationResult(outcome);
    expect(mocks.info).toHaveBeenCalledWith(
      '写入准备恢复: 项目事务 2，Store 变更 3，清理组 4，Store 迁移 5'
    );
  });

  it.each([
    {
      stage: 'recover-project-transactions',
      recoveredProjectTransactions: undefined,
      expectedProjectTransactions: 'unknown',
      expectedStoreChanges: 0,
    },
    {
      stage: 'reload-registry-after-project-recovery',
      recoveredProjectTransactions: 2,
      expectedProjectTransactions: 2,
      expectedStoreChanges: 0,
    },
    {
      stage: 'recover-store-changes',
      recoveredProjectTransactions: 2,
      expectedProjectTransactions: 2,
      expectedStoreChanges: 'unknown',
    },
  ] as const)(
    '写入准备在 $stage 失败时准确报告 Store 变更恢复状态',
    async ({
      stage,
      recoveredProjectTransactions,
      expectedProjectTransactions,
      expectedStoreChanges,
    }) => {
      const result = createCheckResult();
      mocks.prepareWriteRecovery.mockRejectedValueOnce(
        new WriteRecoveryCoordinatorError('preparation failed', {
          stage,
          initialStorePath: '/store',
          ...(recoveredProjectTransactions === undefined
            ? {}
            : { recoveredProjectTransactions }),
        })
      );

      const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
        calibrateSpace: false,
        deleteUnregistered: false,
        verifyStoreIntegrity: false,
      });

      expect(outcome.preparationInterruption?.preparationProgress).toMatchObject({
        projectTransactions: expectedProjectTransactions,
        storeChanges: expectedStoreChanges,
        cleanupGroups: 'unknown',
      });
      if (expectedStoreChanges === 0) {
        expect(outcome.preparationInterruption?.recoveredStoreChanges).toBe(0);
      } else {
        expect(outcome.preparationInterruption).not.toHaveProperty('recoveredStoreChanges');
      }
      expect(outcome.presentation).toContainEqual({
        level: 'info',
        message:
          `写入准备恢复: 项目事务 ${expectedProjectTransactions}，` +
          `Store 变更 ${expectedStoreChanges}，清理组 unknown，Store 迁移 unknown`,
      });
      expect(mocks.prepareWriteRecovery).toHaveBeenCalledOnce();
      expect(mocks.buildSnapshot).not.toHaveBeenCalled();
    }
  );

  it('coordinates write preparation before read-only collection', async () => {
    const order: string[] = [];
    mocks.prepareWriteRecovery.mockImplementationOnce(async () => {
      order.push('prepared');
      return writeRecoveryResult();
    });
    mocks.buildSnapshot.mockImplementationOnce(async () => {
      order.push('collected');
      return createSnapshot();
    });

    await coordinateCheckCollection({ readOnly: false });

    expect(order).toEqual(['prepared', 'collected']);
  });

  it('keeps the core collector free of preparation, recovery, and registry writes', async () => {
    const configModule = await import('../../src/core/config.js');
    await collectCheckResult({ integrity: true });

    expect(configModule.load).toHaveBeenCalledOnce();
    expect(configModule.load).toHaveBeenCalledWith({ migrate: false });
    expect(mocks.prepareWriteRecovery).not.toHaveBeenCalled();
    expect(mocks.recoverProjectTransactions).not.toHaveBeenCalled();
    expect(mocks.recoverPending).not.toHaveBeenCalled();
    expect(mocks.registry.save).not.toHaveBeenCalled();
  });

  it('keeps the empty Store integrity compatibility entry independent of config', async () => {
    const configModule = await import('../../src/core/config.js');
    mocks.registry.listStores.mockReturnValue([]);
    vi.mocked(configModule.load).mockResolvedValueOnce(null);

    await expect(checkStoreIntegrity()).resolves.toEqual([]);
  });

  it('clears the whole TTY line while rendering Chinese space progress', async () => {
    const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });

    try {
      await runCheckCommand(checkOptions);

      expect(mocks.clearLine).toHaveBeenCalledWith(process.stdout, 0);
      expect(mocks.cursorTo).toHaveBeenCalledWith(process.stdout, 0);
      expect(write).toHaveBeenCalledWith(expect.stringContaining('正在汇总 Store 总占用'));
    } finally {
      write.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdout, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
    }
  });

  it('renders unregistered-only space differences as a warning', async () => {
    const issue = {
      kind: 'unregistered' as const,
      id: { libName: 'libB', commit: 'commit-b' },
      platform: 'wasm',
      message: '磁盘内容没有对应的 StoreEntry',
    };
    const snapshot = createSnapshot([issue]);
    const plan = createPlan();
    plan.actions = [];
    mocks.buildSnapshot.mockResolvedValue(snapshot);
    mocks.buildCalibrationPlan.mockReturnValue(plan);

    await runCheckCommand({ ...checkOptions, dryRun: true });

    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('[!] 空间审计'));
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('1 个未登记平台待处理'));
    expect(mocks.error).not.toHaveBeenCalledWith(expect.stringContaining('[✗] 空间审计'));
  });

  it('保留暂时无法访问的项目链接和引用', async () => {
    const projectPath = '/Volumes/offline/project';
    const linkPath = `${projectPath}/3rdparty/libA`;
    mocks.registry.listProjects.mockReturnValue([
      {
        path: projectPath,
        dependencies: [
          {
            libName: 'libA',
            commit: 'commit-a',
            platform: 'wasm',
            linkedPath: '3rdparty/libA',
          },
        ],
      },
    ]);
    mocks.registry.getLibrary.mockReturnValue({ platforms: ['wasm'], isGeneral: false });
    mocks.registry.getLibraryStoreKeys.mockReturnValue(['libA:commit-a:wasm']);
    mocks.registry.getStore.mockReturnValue({ platform: 'wasm' });
    mocks.storeExists.mockResolvedValue(true);
    vi.mocked(fs.lstat).mockImplementation(async (target) => {
      if (String(target) === linkPath) {
        return { isSymbolicLink: () => true } as never;
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    vi.mocked(fs.readlink).mockResolvedValue('/store/libA/commit-a/wasm');
    vi.mocked(fs.access).mockImplementation(async (target) => {
      if (String(target) === '/store/libA/commit-a/wasm') {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
    });

    const notices: string[] = [];
    const result = await collectCheckResult({
      integrity: true,
      onNotice: (notice) => {
        notices.push(notice.message);
        throw new Error('notice display failed');
      },
    });

    expect(result.integrity.invalidProjects).toEqual([]);
    expect(result.integrity.danglingLinks).toEqual([]);
    expect(notices).toContainEqual(
      expect.stringContaining(
        `project=hash:${projectPath}, link=${linkPath}, target=/store/libA/commit-a/wasm, code=EACCES`
      )
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('检查提示回调异常: context=link-target')
    );
  });

  it('keeps JSON stdout free of progress messages', async () => {
    const actualLogger = await vi.importActual<typeof import('../../src/utils/logger.js')>(
      '../../src/utils/logger.js'
    );
    const previousDebug = process.env.DEBUG;
    const previousDebugImplementation = mocks.debug.getMockImplementation();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env.DEBUG = '1';
    mocks.debug.mockImplementation(actualLogger.debug);
    try {
      await runCheckCommand({ ...checkOptions, json: true });
      expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('[check] 命令输入'));
      expect(consoleLog).toHaveBeenCalledOnce();
      const output = JSON.parse(String(consoleLog.mock.calls[0][0])) as Record<string, unknown>;
      expect(Object.keys(output)).toEqual(['environment', 'integrity', 'space', 'summary']);
      expect(Object.keys(output.environment as object)).toEqual([
        'codepac',
        'config',
        'store',
        'disk',
      ]);
      expect(Object.keys(output.integrity as object)).toEqual([
        'invalidProjects',
        'danglingLinks',
        'orphanLibraries',
        'missingLibraries',
        'staleReferences',
        'corruptedStores',
        'legacyIntegrityStores',
        'unknownIntegrityStores',
      ]);
      expect(Object.keys(output.summary as object)).toEqual([
        'envErrors',
        'envWarnings',
        'integrityIssues',
        'uncachedDependencies',
        'reclaimableSize',
        'spaceIssues',
      ]);
      expect(mocks.info).not.toHaveBeenCalled();
    } finally {
      if (previousDebug === undefined) {
        delete process.env.DEBUG;
      } else {
        process.env.DEBUG = previousDebug;
      }
      if (previousDebugImplementation) {
        mocks.debug.mockImplementation(previousDebugImplementation);
      } else {
        mocks.debug.mockReset();
      }
      consoleLog.mockRestore();
    }
  });

  it('returns JSON without entering repair when --json and --fix are combined', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runCheckCommand({ ...checkOptions, json: true, fix: true });

      expect(consoleLog).toHaveBeenCalledOnce();
      expect(mocks.prepareWriteRecovery).toHaveBeenCalledOnce();
      expect(mocks.executeCalibration).not.toHaveBeenCalled();
      expect(mocks.executeCleanup).not.toHaveBeenCalled();
      expect(mocks.selectWithCancel).not.toHaveBeenCalled();
    } finally {
      consoleLog.mockRestore();
    }
  });

  it('keeps --dry-run read-only when combined with --fix and --json', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runCheckCommand({
        ...checkOptions,
        dryRun: true,
        fix: true,
        json: true,
      });

      expect(consoleLog).toHaveBeenCalledOnce();
      expect(mocks.prepareWriteRecovery).not.toHaveBeenCalled();
      expect(mocks.recoverProjectTransactions).not.toHaveBeenCalled();
      expect(mocks.executeCalibration).not.toHaveBeenCalled();
      expect(mocks.executeCleanup).not.toHaveBeenCalled();
    } finally {
      consoleLog.mockRestore();
    }
  });

  it('completes write preparation inside the lock before a normal read-only scan', async () => {
    await runCheckCommand(checkOptions);

    expect(mocks.prepareWriteRecovery).toHaveBeenCalledWith({
      command: 'check-scan-preparation',
    });
    expect(mocks.registry.load).toHaveBeenCalledWith();
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('写入型前置恢复完成'));
  });

  it('completes a repair through the real interactive command and preserves uncached dependencies', async () => {
    const issue = {
      kind: 'changed' as const,
      id: { libName: 'libA', commit: 'commit-a' },
      platform: 'macOS',
      message: '容量变化',
      registeredBytes: 100,
      measuredBytes: 200,
    };
    const sourceSnapshot = createSnapshot([issue]);
    const finalSnapshot = createSnapshot();
    finalSnapshot.id = 'snapshot-final';
    const sourcePlan = createPlan();
    sourcePlan.unregistered.targets = [];
    sourcePlan.unregistered.totalCount = 0;
    sourcePlan.unregistered.totalBytes = 0;
    sourcePlan.unregistered.deletableCount = 0;
    sourcePlan.unregistered.deletableBytes = 0;
    const finalPlan = createPlan();
    finalPlan.id = 'plan-final';
    finalPlan.snapshotId = finalSnapshot.id;
    finalPlan.actions = [];
    finalPlan.unregistered.targets = [];
    finalPlan.unregistered.totalCount = 0;
    finalPlan.unregistered.totalBytes = 0;
    finalPlan.unregistered.deletableCount = 0;
    finalPlan.unregistered.deletableBytes = 0;
    finalPlan.summary.changedCount = 0;
    finalPlan.summary.changedDifferenceBytes = 0;
    mocks.registry.listProjects.mockReturnValue([
      {
        path: '/project',
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libMissing',
            commit: 'commit-missing',
            platform: 'macOS',
            linkedPath: '3rdparty/libMissing',
          },
        ],
      },
    ]);
    mocks.registry.listStores.mockReturnValue([
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'macOS',
        branch: 'main',
        url: 'git@example.com:libA.git',
        size: 100,
        fileCount: 1,
        nodeCount: 1,
        contentHash: 'hash-a',
        integrityVersion: 2,
        usedBy: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        lastAccess: '2026-01-01T00:00:00.000Z',
      },
    ]);
    vi.mocked(fs.lstat).mockResolvedValue({
      isSymbolicLink: () => true,
    } as Awaited<ReturnType<typeof fs.lstat>>);
    vi.mocked(fs.readlink).mockResolvedValue('/store/libMissing/commit-missing/macOS');
    mocks.buildSnapshot
      .mockResolvedValueOnce(sourceSnapshot)
      .mockResolvedValueOnce(sourceSnapshot)
      .mockResolvedValueOnce(finalSnapshot);
    mocks.buildCalibrationPlan
      .mockReturnValueOnce(sourcePlan)
      .mockReturnValueOnce(sourcePlan)
      .mockReturnValueOnce(finalPlan);
    mocks.executeCalibration.mockResolvedValue({
      planId: sourcePlan.id,
      metadataActionCount: sourcePlan.actions.length,
      finalSnapshot,
    });
    mocks.selectWithCancel.mockResolvedValueOnce('fix-all');

    await runCheckCommand({ ...checkOptions, integrity: true });

    expect(mocks.selectWithCancel).toHaveBeenCalledOnce();
    expect(mocks.executeCalibration).toHaveBeenCalledOnce();
    expect(mocks.fullVerify).toHaveBeenCalledTimes(2);
    expect(mocks.success).toHaveBeenCalledWith(expect.stringContaining('空间校准完成'));
    expect(mocks.hint).toHaveBeenCalledWith(expect.stringContaining('本地未缓存依赖已保留'));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('integrity=true'));
    expect(process.exitCode).toBeUndefined();
  });

  it('leaves the real interactive command without repair when the user cancels', async () => {
    const snapshot = createSnapshot([
      {
        kind: 'changed',
        id: { libName: 'libA', commit: 'commit-a' },
        platform: 'macOS',
        message: '容量变化',
        registeredBytes: 100,
        measuredBytes: 200,
      },
    ]);
    const plan = createPlan();
    plan.unregistered.targets = [];
    plan.unregistered.totalCount = 0;
    plan.unregistered.totalBytes = 0;
    plan.unregistered.deletableCount = 0;
    plan.unregistered.deletableBytes = 0;
    mocks.buildSnapshot.mockResolvedValue(snapshot);
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.selectWithCancel.mockResolvedValueOnce(PROMPT_CANCELLED);

    await runCheckCommand(checkOptions);

    expect(mocks.info).toHaveBeenCalledWith('已取消');
    expect(mocks.prepareWriteRecovery).toHaveBeenCalledOnce();
    expect(mocks.executeCalibration).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('renders a failed repair and sets the exit code through the real interactive command', async () => {
    const snapshot = createSnapshot([
      {
        kind: 'changed',
        id: { libName: 'libA', commit: 'commit-a' },
        platform: 'macOS',
        message: '容量变化',
        registeredBytes: 100,
        measuredBytes: 200,
      },
    ]);
    const plan = createPlan();
    plan.unregistered.targets = [];
    plan.unregistered.totalCount = 0;
    plan.unregistered.totalBytes = 0;
    plan.unregistered.deletableCount = 0;
    plan.unregistered.deletableBytes = 0;
    const preparation = writeRecoveryResult();
    mocks.buildSnapshot.mockResolvedValue(snapshot);
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.prepareWriteRecovery
      .mockResolvedValueOnce(preparation)
      .mockRejectedValueOnce(
        new WriteRecoveryCoordinatorError('repair preparation failed', {
          stage: 'reload-registry-after-project-recovery',
          initialStorePath: '/store',
          recoveredProjectTransactions: 0,
        })
      );
    mocks.selectWithCancel.mockResolvedValueOnce('fix-all');

    await runCheckCommand(checkOptions);

    expect(mocks.error).toHaveBeenCalledWith(
      expect.stringContaining('修复写入准备失败: repair preparation failed')
    );
    expect(mocks.executeCalibration).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('sets a failing process exit code when the real interactive repair result is partial', async () => {
    const snapshot = createSnapshot([
      {
        kind: 'changed',
        id: { libName: 'libA', commit: 'commit-a' },
        platform: 'macOS',
        message: '容量变化',
        registeredBytes: 100,
        measuredBytes: 200,
      },
    ]);
    const plan = createPlan();
    mocks.buildSnapshot.mockResolvedValue(snapshot);
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.selectWithCancel
      .mockResolvedValueOnce('fix-all')
      .mockResolvedValueOnce('keep');

    await runCheckCommand(checkOptions);

    expect(process.exitCode).toBe(1);
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('修复协调部分完成: stage=completed')
    );
  });

  it('reports pending and corrupted Store import journals as space issues', async () => {
    mocks.inspectStoreImports.mockResolvedValue({
      journals: [
        {
          getData: () => ({
            id: 'import-a',
            libName: 'libA',
            commit: 'commit-a',
            phase: 'promoted',
            sourcePath: '/tmp/libA',
            storePath: '/store',
            registryPlatforms: ['wasm'],
          }),
        },
      ],
      corruptedFiles: ['/config/store-imports/broken.json'],
    });

    const result = await collectCheckResult();

    expect(result.space.issues).toContainEqual(
      expect.objectContaining({
        kind: 'recovery-log',
        id: { libName: 'libA', commit: 'commit-a' },
      })
    );
    expect(result.space.issues).toContainEqual(
      expect.objectContaining({
        kind: 'recovery-log',
        id: { libName: 'store-import-journal', commit: 'broken.json' },
      })
    );
  });

  it('reports pending and corrupted cleanup journals as space issues', async () => {
    mocks.inspectCleanupLogs.mockResolvedValue({
      journals: [
        {
          getData: () => ({
            planId: 'cleanup-a',
            groups: [{ index: 0, state: 'deleting' }],
          }),
        },
      ],
      corruptedFiles: ['/config/cleanup-plans/broken.json'],
    });

    const result = await collectCheckResult();

    expect(result.space.issues).toContainEqual({
      kind: 'recovery-log',
      id: { libName: 'cleanup-journal', commit: 'cleanup-a' },
      message: '存在待恢复清理日志，组状态: 0:deleting',
    });
    expect(result.space.issues).toContainEqual({
      kind: 'recovery-log',
      id: { libName: 'cleanup-journal', commit: 'broken.json' },
      message: '清理日志损坏，已保留原文件: /config/cleanup-plans/broken.json',
    });
  });

  it.each([
    {
      kind: 'store-layout-conversion',
      inspect: mocks.inspectStoreLayoutConversions,
      directory: 'store-layout-conversions',
    },
    {
      kind: 'store-platform-layout-conversion',
      inspect: mocks.inspectStorePlatformLayoutConversions,
      directory: 'store-platform-layout-conversions',
    },
    {
      kind: 'store-replacement',
      inspect: mocks.inspectStoreReplacements,
      directory: 'store-replacements',
    },
  ])('reports pending and corrupted $kind journals', async ({ kind, inspect, directory }) => {
    inspect.mockResolvedValue({
      journals: [
        {
          getData: () => ({
            id: `${kind}-a`,
            libName: 'libA',
            commit: 'commit-a',
            phase: 'prepared',
          }),
        },
      ],
      corruptedFiles: [`/config/${directory}/broken.json`],
    });

    const result = await collectCheckResult();

    expect(result.space.issues).toContainEqual(
      expect.objectContaining({
        kind: 'recovery-log',
        id: { libName: 'libA', commit: 'commit-a' },
        message: expect.stringContaining(`type=${kind}`),
      })
    );
    expect(result.space.issues).toContainEqual(
      expect.objectContaining({
        kind: 'recovery-log',
        id: { libName: `${kind}-journal`, commit: 'broken.json' },
        message: expect.stringContaining(`type=${kind}`),
      })
    );
  });

  it('continues other Store journal groups when one inspection call fails', async () => {
    mocks.inspectStoreImports.mockRejectedValue(new Error('store import journal directory failed'));
    mocks.inspectStoreLayoutConversions.mockResolvedValue({
      journals: [
        {
          getData: () => ({
            id: 'layout-a',
            libName: 'libA',
            commit: 'commit-a',
            phase: 'prepared',
          }),
        },
      ],
      corruptedFiles: [],
    });

    const result = await collectCheckResult();

    expect(result.space.issues).toContainEqual(
      expect.objectContaining({
        kind: 'recovery-log',
        id: { libName: 'libA', commit: 'commit-a' },
      })
    );
    expect(result.space.issues).toContainEqual(
      expect.objectContaining({
        kind: 'recovery-log',
        id: { libName: 'store-import-journal', commit: 'inspection-failed' },
        message: expect.stringContaining('store import journal directory failed'),
      })
    );
  });

  it('keeps a corrupted Store import journal and only recovers project transactions', async () => {
    mocks.inspectStoreImports.mockResolvedValue({
      journals: [],
      corruptedFiles: ['/config/store-imports/broken.json'],
    });

    await runCheckCommand(checkOptions);

    expect(mocks.recoverProjectTransactions).toHaveBeenCalledOnce();
    expect(mocks.registry.reload).toHaveBeenCalledOnce();
    expect(mocks.prepareWriteRecovery).not.toHaveBeenCalled();
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('保留损坏 Store 变更日志'));
  });

  it('reports pending project transactions during dry-run without recovering them', async () => {
    mocks.getPendingProjectTransactions.mockResolvedValue([
      {
        id: 'transaction-a',
        projectRoot: '/project-a',
        startTime: '2026-08-05T01:00:00.000Z',
        status: 'pending',
      },
    ]);

    await runCheckCommand({ ...checkOptions, dryRun: true });

    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('1 个空间差异'));
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('项目事务日志检查完成: state=read-only, pending=1')
    );
    expect(mocks.recoverProjectTransactions).not.toHaveBeenCalled();
    expect(mocks.prepareWriteRecovery).not.toHaveBeenCalled();
  });

  it('reports pending Store migrations as recovery-log space issues', async () => {
    mocks.listPendingMigrations.mockResolvedValue([
      {
        getData: () => ({
          id: 'migration-a',
          sourcePath: '/old-store',
          destinationPath: '/new-store',
          phase: 'linksUpdating',
          keepOld: true,
        }),
      },
    ]);

    const result = await collectCheckResult();

    expect(result.space.issues).toContainEqual({
      kind: 'recovery-log',
      id: { libName: 'migration-journal', commit: 'migration-a' },
      message: '存在待恢复迁移: /old-store -> /new-store，阶段 linksUpdating',
    });
  });

  it('reports a corrupted Store migration journal without modifying it', async () => {
    mocks.listPendingMigrations.mockRejectedValue(
      new Error('迁移日志损坏: /config/space-migrations/broken.json')
    );

    const result = await collectCheckResult();

    expect(result.space.issues).toContainEqual({
      kind: 'recovery-log',
      id: { libName: 'migration-journal', commit: 'corrupted' },
      message: '迁移日志损坏: /config/space-migrations/broken.json',
    });
    expect(mocks.recoverProjectTransactions).not.toHaveBeenCalled();
  });

  it('reports a corrupted project transaction during dry-run and preserves it', async () => {
    mocks.getPendingProjectTransactions.mockRejectedValue(
      new Error('事务日志损坏或不可安全恢复: /config/transactions/broken.json')
    );

    const result = await collectCheckResult();

    expect(result.space.issues).toContainEqual(
      expect.objectContaining({
        kind: 'recovery-log',
        id: { libName: 'project-transaction-journal', commit: 'corrupted' },
        message: expect.stringContaining('/config/transactions/broken.json'),
      })
    );
    expect(mocks.recoverProjectTransactions).not.toHaveBeenCalled();
  });

  it('revalidates corrupted Store targets after write preparation and skips stale targets', async () => {
    mocks.registry.listStores.mockReturnValue([]);

    await fixCorruptedStores([
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'wasm',
        reason: 'contentHash mismatch',
        expected: { fileCount: 1, size: 10, contentHash: 'old' },
        actual: { fileCount: 1, size: 10, contentHash: 'new' },
      },
    ]);

    expect(mocks.prepareWriteRecovery).toHaveBeenCalledWith({
      command: 'check-fix-corrupted-stores',
    });
    expect(mocks.buildCleanupPlan).not.toHaveBeenCalled();
    expect(mocks.success).toHaveBeenCalledWith('损坏 Store 条目状态已变化，本次无需处理');
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('requested=1, current=0, retained=0')
    );
  });

  it('stops corrupted Store repair preparation when cleanup recovery is structurally interrupted', async () => {
    const originalCause = new Error('target exists after filesRemoved');
    const cleanupError = new CleanupExecutionError(
      '清理恢复发现目标重新出现，已停止恢复',
      {
        result: {
          planId: 'pending-cleanup',
          status: 'failed',
          released: amount(0),
          succeeded: [],
          failed: [
            {
              id: { libName: 'libA', commit: 'commit-a' },
              platform: 'wasm',
              state: 'filesRemoved',
              message: '清理恢复发现目标重新出现，已停止恢复',
            },
          ],
        },
        registryState: 'unchanged',
        interruption: {
          stage: 'recovery-group',
          state: 'filesRemoved',
          message: '清理恢复发现目标重新出现，已停止恢复',
          groupIndex: 0,
        },
        journalRetained: true,
        recovery: { recoveredGroups: 0, completedPlanIds: [] },
      },
      { cause: originalCause }
    );
    mocks.prepareWriteRecovery.mockRejectedValueOnce(
      new WriteRecoveryCoordinatorError(
        cleanupError.message,
        {
          stage: 'recover-cleanup',
          initialStorePath: '/store',
          recoveredProjectTransactions: 2,
          recoveredStoreChanges: 3,
          recoveredCleanupGroups: 0,
        },
        { cause: cleanupError }
      )
    );

    const thrown = await fixCorruptedStores([
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'wasm',
        reason: 'contentHash mismatch',
        expected: { fileCount: 1, size: 10, contentHash: 'old' },
        actual: { fileCount: 1, size: 10, contentHash: 'new' },
      },
    ]).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairPreparationError);
    const preparationError = thrown as RepairPreparationError;
    expect(preparationError.interruption).toMatchObject({
      recoveredProjectTransactions: 2,
      recoveredStoreChanges: 3,
      recoveredCleanupGroups: 0,
      registryMigrated: false,
      cleanupExecution: cleanupError.execution,
      cause: originalCause,
    });
    expect(preparationError.cleanupError).toBe(cleanupError);
    expect(preparationError.cause).toBe(originalCause);
    expect(mocks.registry.reload).not.toHaveBeenCalled();
    expect(mocks.registry.listStores).not.toHaveBeenCalled();
    expect(mocks.fullVerify).not.toHaveBeenCalled();
    expect(mocks.buildCleanupPlan).not.toHaveBeenCalled();
    expect(mocks.executeCleanup).not.toHaveBeenCalled();
  });

  it('repairs only a requested Store target that remains corrupted after preparation', async () => {
    mocks.debug.mockImplementation((message) => {
      if (
        message.includes('损坏 Store 数据复核完成') ||
        message.includes('损坏 Store 数据复核调用') ||
        message.includes('Store 检查开始') ||
        message.includes('Store 内容校验调用') ||
        message.includes('清理计划调用') ||
        message.includes('损坏 Store 修复执行完成: store=/store')
      ) {
        throw new Error('corrupted repair result logger failed');
      }
    });
    mocks.registry.listStores.mockReturnValue([
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'wasm',
        size: 10,
        fileCount: 1,
        nodeCount: 1,
        contentHash: 'old',
        integrityVersion: 2,
      },
    ]);
    mocks.fullVerify.mockResolvedValue({
      valid: false,
      reason: 'contentHash mismatch',
      actual: { fileCount: 1, size: 10, contentHash: 'new' },
    });
    mocks.buildCleanupPlan.mockResolvedValue({
      id: 'cleanup-plan',
      groups: [{ id: { libName: 'libA', commit: 'commit-a' }, platform: 'wasm' }],
      warnings: [],
      expectedRelease: amount(10),
    });
    mocks.executeCleanup.mockResolvedValue({
      planId: 'cleanup-plan',
      status: 'completed',
      released: amount(10),
      succeeded: [{ id: { libName: 'libA', commit: 'commit-a' }, platform: 'wasm' }],
      failed: [],
    });

    await fixCorruptedStores([
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'wasm',
        reason: 'contentHash mismatch',
        expected: { fileCount: 1, size: 10, contentHash: 'old' },
        actual: { fileCount: 1, size: 10, contentHash: 'new' },
      },
    ]);

    expect(mocks.fullVerify).toHaveBeenCalledWith(
      '/store',
      'libA',
      'commit-a',
      'wasm',
      expect.objectContaining({ integrityVersion: 2 })
    );
    expect(mocks.buildCleanupPlan).toHaveBeenCalledWith({
      reason: 'repair',
      selections: [{ id: { libName: 'libA', commit: 'commit-a' }, platforms: ['wasm'] }],
      requireUnreferenced: false,
      allowUnknownContent: false,
    });
    expect(mocks.executeCleanup).toHaveBeenCalledOnce();
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('requested=1, current=1, retained=1')
    );
  });

  it('propagates compatibility revalidation failures instead of reporting target disappearance', async () => {
    mocks.registry.load.mockRejectedValueOnce(new Error('registry unavailable'));
    const requested = [
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'wasm',
        reason: 'contentHash mismatch',
        expected: { fileCount: 1, size: 10, contentHash: 'old' },
        actual: { fileCount: 1, size: 10, contentHash: 'new' },
      },
    ];

    await expect(fixCorruptedStores(requested)).rejects.toThrow('registry unavailable');

    expect(mocks.success).not.toHaveBeenCalledWith(
      '损坏 Store 条目状态已变化，本次无需处理'
    );
    expect(mocks.buildCleanupPlan).not.toHaveBeenCalled();
  });

  it('reports the real partial result from the compatibility cleanup entry', async () => {
    mocks.registry.listStores.mockReturnValue([
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'wasm',
        size: 10,
        fileCount: 1,
        nodeCount: 1,
        contentHash: 'old',
        integrityVersion: 2,
      },
    ]);
    mocks.fullVerify.mockResolvedValue({
      valid: false,
      reason: 'contentHash mismatch',
      actual: { fileCount: 1, size: 10, contentHash: 'new' },
    });
    mocks.buildCleanupPlan.mockResolvedValue({
      id: 'cleanup-plan',
      groups: [{ id: { libName: 'libA', commit: 'commit-a' }, platform: 'wasm' }],
      warnings: [],
      expectedRelease: amount(10),
    });
    mocks.executeCleanup.mockResolvedValue({
      planId: 'cleanup-plan',
      status: 'failed',
      released: amount(0),
      succeeded: [],
      failed: [
        {
          id: { libName: 'libA', commit: 'commit-a' },
          platform: 'wasm',
          state: 'prepared',
          message: 'changed before delete',
        },
      ],
    });

    await fixCorruptedStores([
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'wasm',
        reason: 'contentHash mismatch',
        expected: { fileCount: 1, size: 10, contentHash: 'old' },
        actual: { fileCount: 1, size: 10, contentHash: 'new' },
      },
    ]);

    expect(process.exitCode).toBe(1);
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('retained=1, fixed=0, failed=1')
    );
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('output=partial'));
  });

  it('merges successful and failed groups from a compatibility cleanup interruption', async () => {
    const stores = ['wasm', 'macOS'].map((platform) => ({
      libName: 'libA',
      commit: 'commit-a',
      platform,
      size: 10,
      fileCount: 1,
      nodeCount: 1,
      contentHash: 'old',
      integrityVersion: 2,
    }));
    mocks.registry.listStores.mockReturnValue(stores);
    mocks.fullVerify.mockResolvedValue({
      valid: false,
      reason: 'contentHash mismatch',
      actual: { fileCount: 1, size: 10, contentHash: 'new' },
    });
    mocks.buildCleanupPlan.mockResolvedValue({
      id: 'cleanup-plan',
      groups: stores.map((entry) => ({
        id: { libName: entry.libName, commit: entry.commit },
        platform: entry.platform,
      })),
      warnings: [],
      expectedRelease: amount(20),
    });
    mocks.executeCleanup.mockRejectedValue(
      new CleanupExecutionError('second delete interrupted', {
        result: {
          planId: 'cleanup-plan',
          status: 'partial',
          released: amount(10),
          succeeded: [
            {
              id: { libName: 'libA', commit: 'commit-a' },
              platform: 'wasm',
              released: amount(10),
              removedStoreKeys: ['libA:commit-a:wasm'],
            },
          ],
          failed: [
            {
              id: { libName: 'libA', commit: 'commit-a' },
              platform: 'macOS',
              state: 'deleting',
              message: 'second delete interrupted',
            },
          ],
        },
        registryState: 'unchanged',
        interruption: {
          stage: 'group-execution',
          state: 'deleting',
          message: 'second delete interrupted',
          groupIndex: 1,
        },
        journalRetained: true,
      })
    );

    await fixCorruptedStores(
      stores.map((entry) => ({
        libName: entry.libName,
        commit: entry.commit,
        platform: entry.platform,
        reason: 'contentHash mismatch',
        expected: { fileCount: 1, size: 10, contentHash: 'old' },
        actual: { fileCount: 1, size: 10, contentHash: 'new' },
      }))
    );

    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('stage=group-execution')
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('retained=2, fixed=1, failed=1')
    );
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('cleanupInterruptions=1'));
    expect(process.exitCode).toBe(1);
  });

  it('treats a locally uncached dependency as a warning without opening repair actions', async () => {
    mocks.registry.listProjects.mockReturnValue([
      {
        path: '/project',
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libMissing',
            commit: 'commit-missing',
            platform: 'macOS',
            linkedPath: '3rdparty/libMissing',
          },
        ],
      },
    ]);
    vi.mocked(fs.lstat).mockResolvedValue({
      isSymbolicLink: () => true,
    } as Awaited<ReturnType<typeof fs.lstat>>);
    vi.mocked(fs.readlink).mockResolvedValue('/store/libMissing/commit-missing/macOS');

    const result = await collectCheckResult();
    expect(result.summary.integrityIssues).toBe(0);
    expect(result.summary.uncachedDependencies).toBe(1);
    expect(result.integrity.danglingLinks).toHaveLength(0);

    await runCheckCommand(checkOptions);
    expect(mocks.selectWithCancel).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('本地未缓存依赖'));
  });

  it('rechecks integrity inside the lock and preserves dependencies reclassified as uncached', async () => {
    const result = createCheckResult();
    result.space.issues = [];
    result.space.calibrationPlan = undefined;
    result.summary.spaceIssues = 0;
    result.summary.integrityIssues = 1;
    result.integrity.danglingLinks = [
      {
        path: '/project/3rdparty/libMissing',
        projectHash: 'hash:/project',
        dep: {
          libName: 'libMissing',
          commit: 'commit-missing',
          platform: 'macOS',
          linkedPath: '3rdparty/libMissing',
        },
      },
    ];
    mocks.registry.listProjects.mockReturnValue([
      {
        path: '/project',
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libMissing',
            commit: 'commit-missing',
            platform: 'macOS',
            linkedPath: '3rdparty/libMissing',
          },
        ],
      },
    ]);
    mocks.storeExists.mockResolvedValue(false);
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(fs.unlink).not.toHaveBeenCalled();
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({ level: 'success', message: expect.stringContaining('状态已变化') })
    );
  });

  it('detects historical General registrations without requiring isGeneral', async () => {
    mocks.registry.listProjects.mockReturnValue([
      {
        path: '/project',
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libGeneral',
            commit: 'commit-general',
            platform: 'macOS',
            linkedPath: '3rdparty/libGeneral',
          },
        ],
      },
    ]);
    mocks.registry.getLibrary.mockReturnValue({
      libName: 'libGeneral',
      commit: 'commit-general',
      platforms: ['general'],
    });
    mocks.registry.getLibraryStoreKeys.mockReturnValue(['libGeneral:commit-general:general']);
    mocks.registry.getStore.mockReturnValue({ platform: 'general' });
    mocks.storeExists.mockImplementation(
      async (_storePath, _libName, _commit, platform) => platform === 'general'
    );

    const result = await collectCheckResult();

    expect(result.integrity.missingLibraries).toHaveLength(0);
    expect(mocks.storeExists).toHaveBeenCalledWith(
      '/store',
      'libGeneral',
      'commit-general',
      'general'
    );
  });

  it('keeps a historical General reference when the project uses a managed copy', async () => {
    const project = {
      path: '/project',
      platforms: ['macOS'],
      dependencies: [
        {
          libName: 'libGeneral',
          commit: 'commit-general',
          platform: 'general',
          linkedPath: '3rdparty/libGeneral',
        },
      ],
    };
    mocks.registry.listProjects.mockReturnValue([project]);
    mocks.registry.listLibraries.mockReturnValue([
      {
        libName: 'libGeneral',
        commit: 'commit-general',
        platforms: ['general'],
        isGeneral: true,
        referencedBy: ['hash:/project'],
      },
    ]);
    mocks.registry.getProject.mockReturnValue(project);
    mocks.registry.getLibrary.mockReturnValue({
      libName: 'libGeneral',
      commit: 'commit-general',
      platforms: ['general'],
      isGeneral: true,
    });
    mocks.registry.getLibraryStoreKeys.mockReturnValue(['libGeneral:commit-general:general']);
    mocks.registry.getStore.mockReturnValue({ platform: 'general' });
    mocks.storeExists.mockResolvedValue(true);
    mocks.isMaterializedStoreDirectory.mockResolvedValue(true);
    vi.mocked(fs.lstat).mockResolvedValue({
      isSymbolicLink: () => false,
      isDirectory: () => true,
    } as Awaited<ReturnType<typeof fs.lstat>>);

    const result = await collectCheckResult();

    expect(result.integrity.staleReferences).toEqual([]);
    expect(mocks.isMaterializedStoreDirectory).toHaveBeenCalledWith(
      '/project/3rdparty/libGeneral',
      '/store/libGeneral/commit-general/_shared'
    );
  });

  it('removes only the confirmed dangling dependency when the same commit has multiple links', async () => {
    const project = {
      path: '/project',
      platforms: ['macOS', 'iOS'],
      dependencies: [
        {
          libName: 'libA',
          commit: 'commit-a',
          platform: 'macOS',
          linkedPath: '3rdparty/libA/macOS',
          scope: 'main',
        },
        {
          libName: 'libA',
          commit: 'commit-a',
          platform: 'iOS',
          linkedPath: '3rdparty/libA/iOS',
          scope: 'main',
        },
      ],
    };
    const result = createCheckResult();
    result.space.issues = [];
    result.space.calibrationPlan = undefined;
    result.summary.spaceIssues = 0;
    result.summary.integrityIssues = 1;
    result.integrity.danglingLinks = [
      {
        path: '/project/3rdparty/libA/macOS',
        projectHash: 'hash:/project',
        dep: { ...project.dependencies[0] },
      },
    ];
    mocks.registry.listProjects.mockReturnValue([project]);
    mocks.registry.getProject.mockReturnValue(project);
    mocks.registry.updateProject.mockImplementation((_hash, update) => {
      project.dependencies = update.dependencies;
    });
    mocks.storeExists.mockResolvedValue(true);
    vi.mocked(fs.lstat).mockResolvedValue({
      isSymbolicLink: () => true,
    } as Awaited<ReturnType<typeof fs.lstat>>);
    vi.mocked(fs.readlink).mockImplementation(async (linkPath) =>
      String(linkPath).endsWith('/macOS') ? '/broken-target' : '/store/libA/commit-a/iOS'
    );
    vi.mocked(fs.access).mockImplementation(async (targetPath) => {
      if (String(targetPath) === '/broken-target') {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
    });
    vi.mocked(fs.unlink).mockResolvedValue(undefined);
    await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(project.dependencies).toEqual([
      expect.objectContaining({ platform: 'iOS', linkedPath: '3rdparty/libA/iOS' }),
    ]);
    expect(mocks.registry.updateProject).toHaveBeenCalledOnce();
  });

  it('calibrates space from selective repair and offers only aggregate unregistered actions', async () => {
    const result = createCheckResult();
    const plan = result.space.calibrationPlan!;
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.executeCalibration.mockResolvedValue({
      planId: plan.id,
      metadataActionCount: plan.actions.length,
      finalSnapshot: createSnapshot(),
    });
    mocks.selectWithCancel.mockResolvedValueOnce('select').mockResolvedValueOnce('keep');
    mocks.checkboxWithCancel.mockResolvedValue(['spaceCalibration']);

    const selection = await requestInteractiveRepairSelection(result);
    expect(selection).not.toBeNull();
    await coordinateConfirmedRepair(selection!.integrity, result.space, {
      calibrateSpace: selection!.calibrateSpace,
      deleteUnregistered: selection!.deleteUnregistered,
      verifyStoreIntegrity: false,
    });

    const unregisteredPrompt = mocks.selectWithCancel.mock.calls[1][0];
    expect(unregisteredPrompt.choices.map((choice: { value: string }) => choice.value)).toEqual([
      'keep',
      'delete-unreferenced',
    ]);
    expect(mocks.executeCalibration).toHaveBeenCalledWith(
      plan,
      expect.objectContaining({ deleteUnregistered: false })
    );
  });

  it('offers aggregate unregistered actions and preserves them from fix-all', async () => {
    const result = createCheckResult();
    const plan = result.space.calibrationPlan!;
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.executeCalibration.mockResolvedValue({
      planId: plan.id,
      metadataActionCount: plan.actions.length,
      finalSnapshot: createSnapshot(),
    });
    mocks.selectWithCancel.mockResolvedValueOnce('fix-all').mockResolvedValueOnce('keep');

    const selection = await requestInteractiveRepairSelection(result);
    expect(selection).not.toBeNull();
    await coordinateConfirmedRepair(selection!.integrity, result.space, {
      calibrateSpace: selection!.calibrateSpace,
      deleteUnregistered: selection!.deleteUnregistered,
      verifyStoreIntegrity: false,
    });

    const unregisteredPrompt = mocks.selectWithCancel.mock.calls[1][0];
    expect(unregisteredPrompt.choices.map((choice: { value: string }) => choice.value)).toEqual([
      'keep',
      'delete-unreferenced',
    ]);
    expect(mocks.executeCalibration).toHaveBeenCalledWith(
      plan,
      expect.objectContaining({ deleteUnregistered: false })
    );
  });

  it('deletes only unreferenced unregistered platforms selected from fix-all', async () => {
    const result = createCheckResult();
    const plan = result.space.calibrationPlan!;
    plan.unregistered.protectedCount = 1;
    plan.unregistered.totalCount = 2;
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.executeCalibration.mockResolvedValue({
      planId: plan.id,
      metadataActionCount: plan.actions.length,
      finalSnapshot: createSnapshot(),
    });
    mocks.selectWithCancel
      .mockResolvedValueOnce('fix-all')
      .mockResolvedValueOnce('delete-unreferenced');

    const selection = await requestInteractiveRepairSelection(result);
    expect(selection).not.toBeNull();
    await coordinateConfirmedRepair(selection!.integrity, result.space, {
      calibrateSpace: selection!.calibrateSpace,
      deleteUnregistered: selection!.deleteUnregistered,
      verifyStoreIntegrity: false,
    });

    expect(mocks.executeCalibration).toHaveBeenCalledWith(
      plan,
      expect.objectContaining({ deleteUnregistered: true })
    );
    const deleteChoice = mocks.selectWithCancel.mock.calls[1][0].choices[1];
    expect(deleteChoice.description).toContain('删除 1 项，保留 1 项');
  });

  it.each([
    {
      name: '登记动作',
      extendPlan: (plan: ReturnType<typeof createPlan>) => {
        plan.actions.push({
          kind: 'refresh-size',
          storeKey: 'libNew:commit-new:macOS',
          previousBytes: 10,
          measuredBytes: 20,
        });
      },
    },
    {
      name: '未登记平台',
      extendPlan: (plan: ReturnType<typeof createPlan>) => {
        plan.unregistered.targets.push({
          id: { libName: 'libNew', commit: 'commit-new' },
          platform: 'android',
          physicalPath: '/store/libNew/commit-new/android',
          measured: amount(75),
          referenceStatus: 'unreferenced',
          projectRefs: [],
          referenceWarnings: [],
        });
        plan.unregistered.totalCount += 1;
        plan.unregistered.totalBytes += 75;
        plan.unregistered.deletableCount += 1;
        plan.unregistered.deletableBytes += 75;
      },
    },
    {
      name: '未登记平台容量变化',
      extendPlan: (plan: ReturnType<typeof createPlan>) => {
        plan.unregistered.targets[0].measured.bytes += 1;
        plan.unregistered.totalBytes += 1;
        plan.unregistered.deletableBytes += 1;
      },
    },
  ])(
    'stops calibration when an unconfirmed $name appears after confirmation',
    async ({ extendPlan }) => {
      const result = createCheckResult();
      const currentPlan = structuredClone(result.space.calibrationPlan!);
      currentPlan.id = 'plan-after-confirmation';
      extendPlan(currentPlan);
      mocks.buildCalibrationPlan.mockReturnValue(currentPlan);
      const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
        calibrateSpace: true,
        deleteUnregistered: true,
        verifyStoreIntegrity: false,
      });

      expect(mocks.executeCalibration).not.toHaveBeenCalled();
      expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
      expect(mocks.registry.save).not.toHaveBeenCalled();
      expect(outcome.presentation).toContainEqual(
        expect.objectContaining({
          level: 'error',
          message: expect.stringContaining('确认后空间状态出现新增或变化项'),
        })
      );
      expect(outcome).toMatchObject({ status: 'failed', stage: 'space-revalidation' });
    }
  );

  it('stops all repair when kept unregistered content changes', async () => {
    const result = createCheckResult();
    const currentPlan = structuredClone(result.space.calibrationPlan!);
    currentPlan.id = 'plan-with-kept-unregistered-change';
    currentPlan.unregistered.targets.push({
      id: { libName: 'libKept', commit: 'commit-kept' },
      platform: 'android',
      physicalPath: '/store/libKept/commit-kept/android',
      measured: amount(75),
      referenceStatus: 'unreferenced',
      projectRefs: [],
      referenceWarnings: [],
    });
    currentPlan.unregistered.totalCount += 1;
    currentPlan.unregistered.totalBytes += 75;
    currentPlan.unregistered.deletableCount += 1;
    currentPlan.unregistered.deletableBytes += 75;
    mocks.buildCalibrationPlan.mockReturnValue(currentPlan);
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.executeCalibration).not.toHaveBeenCalled();
    expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining('确认后空间状态出现新增或变化项'),
      })
    );
  });

  it('executes the unchanged remainder when confirmed calibration actions disappear', async () => {
    const result = createCheckResult();
    result.space.calibrationPlan!.actions.push({
      kind: 'refresh-size',
      storeKey: 'libGone:commit-gone:macOS',
      previousBytes: 10,
      measuredBytes: 20,
    });
    const currentPlan = structuredClone(result.space.calibrationPlan!);
    currentPlan.id = 'plan-subset';
    currentPlan.actions = [currentPlan.actions[0]];
    mocks.buildCalibrationPlan.mockReturnValue(currentPlan);
    mocks.executeCalibration.mockResolvedValue({
      planId: currentPlan.id,
      metadataActionCount: currentPlan.actions.length,
      finalSnapshot: createSnapshot(),
    });
    await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.executeCalibration).toHaveBeenCalledWith(
      currentPlan,
      expect.objectContaining({ deleteUnregistered: false })
    );
  });

  it('stops before reference repair when the confirmed calibration plan is missing', async () => {
    const result = createCheckResult();
    result.space.calibrationPlan = undefined;
    result.space.issues = [
      {
        kind: 'reference-mismatch',
        id: { libName: 'libA', commit: 'commit-a' },
        platform: 'wasm',
        projectHash: 'project-a',
        evidencePath: '/project/3rdparty/libA/wasm',
        message: '真实链接未完整登记',
      },
    ];
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.buildSnapshot).not.toHaveBeenCalled();
    expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
    expect(mocks.registry.save).not.toHaveBeenCalled();
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining('缺少用户确认的空间校准计划'),
      })
    );
    expect(outcome).toMatchObject({ status: 'failed', stage: 'space-revalidation' });
  });

  it('stops without Registry changes when a reference target lacks its link identity', async () => {
    const result = createCheckResult();
    result.space.issues = [
      {
        kind: 'reference-mismatch',
        id: { libName: 'libA', commit: 'commit-a' },
        platform: 'wasm',
        projectHash: 'project-a',
        message: '真实链接未完整登记',
      },
    ];
    mocks.buildCalibrationPlan.mockReturnValue(result.space.calibrationPlan!);
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
    expect(mocks.registry.save).not.toHaveBeenCalled();
    expect(mocks.executeCalibration).not.toHaveBeenCalled();
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining('引用差异缺少可安全修复的目标信息'),
      })
    );
    expect(outcome).toMatchObject({ status: 'failed', stage: 'space-revalidation' });
  });

  it('cancels fix-all without calibration when unregistered action is cancelled', async () => {
    const result = createCheckResult();
    mocks.selectWithCancel.mockResolvedValueOnce('fix-all').mockResolvedValueOnce(PROMPT_CANCELLED);

    const selection = await requestInteractiveRepairSelection(result);

    expect(selection).toBeNull();
    expect(mocks.executeCalibration).not.toHaveBeenCalled();
    expect(mocks.info).toHaveBeenCalledWith('已取消');
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('未登记平台处理取消: source=fix-all')
    );
  });

  it('repairs historical multi-platform references during space calibration', async () => {
    const result = createCheckResult();
    const referenceIssue = {
      kind: 'reference-mismatch',
      id: { libName: 'libTSCoreBase', commit: 'commit-a' },
      platform: 'wasm',
      projectHash: 'project-a',
      evidencePath: '/project/3rdparty/libTSCoreBase/wasm',
      message: '真实链接未完整登记',
    } as const;
    result.space.issues = [referenceIssue];
    result.space.calibrationPlan!.actions = [];
    result.space.calibrationPlan!.unregistered.deletableCount = 0;
    mocks.buildSnapshot.mockResolvedValue(createSnapshot([referenceIssue]));
    mocks.executeCalibration.mockResolvedValue({
      planId: result.space.calibrationPlan!.id,
      metadataActionCount: 0,
      finalSnapshot: createSnapshot([referenceIssue]),
    });
    mocks.repairProjectReferences.mockResolvedValue({
      projectsUpdated: 1,
      dependenciesAdded: 1,
      storeReferencesAdded: 1,
      repairedTargets: [
        {
          id: { libName: 'libTSCoreBase', commit: 'commit-a' },
          platform: 'wasm',
          projectHash: 'project-a',
          evidencePath: '/project/3rdparty/libTSCoreBase/wasm',
        },
      ],
      details: ['project=project-a, lib=libTSCoreBase, commit=commit-a, platform=wasm'],
    });
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.repairProjectReferences).toHaveBeenCalledWith([
      {
        id: { libName: 'libTSCoreBase', commit: 'commit-a' },
        platform: 'wasm',
        projectHash: 'project-a',
        evidencePath: '/project/3rdparty/libTSCoreBase/wasm',
      },
    ]);
    expect(mocks.registry.save).toHaveBeenCalledOnce();
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({ level: 'info', message: expect.stringContaining('补充 1 项平台依赖') })
    );
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('platform=wasm'));
    expect(mocks.buildCalibrationPlan.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.repairProjectReferences.mock.invocationCallOrder[0]
    );
  });

  it('keeps all business data unchanged when space scope changes after confirmation', async () => {
    const project = {
      path: '/project',
      platforms: ['macOS'],
      dependencies: [
        {
          libName: 'libA',
          commit: 'commit-a',
          platform: 'macOS',
          linkedPath: '3rdparty/libA',
        },
      ],
    };
    const result = createCheckResult();
    result.summary.integrityIssues = 1;
    result.integrity.danglingLinks = [
      {
        path: '/project/3rdparty/libA',
        projectHash: 'hash:/project',
        dep: project.dependencies[0],
      },
    ];
    mocks.registry.listProjects.mockReturnValue([project]);
    mocks.registry.getProject.mockReturnValue(project);
    mocks.storeExists.mockResolvedValue(true);
    vi.mocked(fs.lstat).mockResolvedValue({ isSymbolicLink: () => true } as Awaited<
      ReturnType<typeof fs.lstat>
    >);
    vi.mocked(fs.readlink).mockResolvedValue('/broken-target');
    vi.mocked(fs.access).mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const changedPlan = structuredClone(result.space.calibrationPlan!);
    changedPlan.actions[0] = {
      kind: 'refresh-size',
      storeKey: 'libA:commit-a:macOS',
      previousBytes: 100,
      measuredBytes: 201,
    };
    mocks.buildCalibrationPlan.mockReturnValue(changedPlan);
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(fs.unlink).not.toHaveBeenCalled();
    expect(mocks.registry.updateProject).not.toHaveBeenCalled();
    expect(mocks.executeCleanup).not.toHaveBeenCalled();
    expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
    expect(mocks.executeCalibration).not.toHaveBeenCalled();
    expect(mocks.registry.save).not.toHaveBeenCalled();
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining('确认后空间状态出现新增或变化项'),
      })
    );
  });

  it('ignores newly appeared data issues and executes only the confirmed target', async () => {
    const dependencies = [
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'macOS',
        linkedPath: '3rdparty/libA',
      },
      {
        libName: 'libNew',
        commit: 'commit-new',
        platform: 'macOS',
        linkedPath: '3rdparty/libNew',
      },
    ];
    const project = { path: '/project', platforms: ['macOS'], dependencies };
    const result = createCheckResult();
    result.space.issues = [];
    result.space.calibrationPlan = undefined;
    result.summary.spaceIssues = 0;
    result.summary.integrityIssues = 1;
    result.integrity.danglingLinks = [
      {
        path: '/project/3rdparty/libA',
        projectHash: 'hash:/project',
        dep: dependencies[0],
      },
    ];
    mocks.registry.listProjects.mockReturnValue([project]);
    mocks.registry.getProject.mockReturnValue(project);
    mocks.storeExists.mockResolvedValue(true);
    vi.mocked(fs.lstat).mockResolvedValue({ isSymbolicLink: () => true } as Awaited<
      ReturnType<typeof fs.lstat>
    >);
    vi.mocked(fs.readlink).mockResolvedValue('/broken-target');
    vi.mocked(fs.access).mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    vi.mocked(fs.unlink).mockResolvedValue(undefined);
    await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(fs.unlink).toHaveBeenCalledOnce();
    expect(fs.unlink).toHaveBeenCalledWith('/project/3rdparty/libA');
    expect(fs.unlink).not.toHaveBeenCalledWith('/project/3rdparty/libNew');
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('锁内数据目标复核完成'));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('修复计划执行完成'));
  });

  it('returns a failing exit status when calibration cleanup is incomplete', async () => {
    const result = createCheckResult();
    const plan = result.space.calibrationPlan!;
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.executeCalibration.mockResolvedValue({
      planId: plan.id,
      metadataActionCount: plan.actions.length,
      cleanup: {
        planId: 'cleanup-plan',
        status: 'partial',
        released: amount(0),
        succeeded: [],
        failed: [
          {
            id: { libName: 'libB', commit: 'commit-b' },
            platform: 'wasm',
            state: 'deleting',
            message: '删除前状态变化',
          },
        ],
      },
      finalSnapshot: createSnapshot(),
    });
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: true,
      verifyStoreIntegrity: false,
    });

    expect(outcome).toMatchObject({ status: 'partial', stage: 'space-execution' });
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({ level: 'warn', message: expect.stringContaining('部分完成') })
    );
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('修复协调部分完成'));
    expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
    expect(fs.unlink).not.toHaveBeenCalled();
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('skipped=reference-execution,integrity-execution,final-space-audit')
    );
  });

  it('stops after calibration when a new reference identity appears in its result snapshot', async () => {
    const result = createCheckResult();
    const confirmedReference = {
      kind: 'reference-mismatch' as const,
      id: { libName: 'libA', commit: 'commit-a' },
      platform: 'wasm',
      projectHash: 'project-a',
      evidencePath: '/project/3rdparty/libA/wasm',
      message: '真实链接未完整登记',
    };
    const addedReference = {
      ...confirmedReference,
      projectHash: 'project-new',
      evidencePath: '/project-new/3rdparty/libA/wasm',
    };
    result.space.issues = [confirmedReference];
    const beforeSnapshot = createSnapshot([confirmedReference]);
    const afterSnapshot = createSnapshot([confirmedReference, addedReference]);
    mocks.buildSnapshot.mockResolvedValue(beforeSnapshot);
    mocks.buildCalibrationPlan.mockReturnValue(result.space.calibrationPlan!);
    mocks.executeCalibration.mockResolvedValue({
      planId: result.space.calibrationPlan!.id,
      metadataActionCount: result.space.calibrationPlan!.actions.length,
      finalSnapshot: afterSnapshot,
    });
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('addedOrChanged=1')
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('skipped=reference-repair,integrity-execution,final-space-audit')
    );
    expect(outcome).toMatchObject({ status: 'partial', stage: 'reference-execution' });
  });

  it('preserves metadata and cleanup journal state when calibration throws after deletion starts', async () => {
    const result = createCheckResult();
    const snapshot = createSnapshot();
    const cleanupResult = {
      planId: 'cleanup-interrupted',
      status: 'failed' as const,
      released: amount(0),
      succeeded: [],
      failed: [
        {
          id: { libName: 'libB', commit: 'commit-b' },
          platform: 'wasm',
          state: 'deleting',
          message: 'delete interrupted',
        },
      ],
    };
    mocks.buildCalibrationPlan.mockReturnValue(result.space.calibrationPlan!);
    mocks.executeCalibration.mockRejectedValue(
      new CalibrationExecutionError('delete interrupted', {
        planId: result.space.calibrationPlan!.id,
        metadataActionCount: 1,
        cleanup: cleanupResult,
        lastSnapshot: snapshot,
        finalSnapshot: snapshot,
        journalRetained: true,
      })
    );
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: true,
      verifyStoreIntegrity: false,
    });

    expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('metadataActions=1'));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('journalRetained=true'));
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('skipped=reference-execution,integrity-execution,final-space-audit')
    );
    expect(outcome).toMatchObject({ status: 'partial', stage: 'space-execution' });
  });

  it('classifies final space audit failure and preserves the last successful snapshot', async () => {
    const result = createCheckResult();
    const plan = result.space.calibrationPlan!;
    const snapshot = createSnapshot();
    mocks.buildSnapshot.mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error('final audit failed'));
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.executeCalibration.mockResolvedValue({
      planId: plan.id,
      metadataActionCount: plan.actions.length,
      finalSnapshot: snapshot,
    });
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('stage=final-space-audit'));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('lastSnapshot=snapshot-a'));
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('finalSpaceAuditCompleted=false')
    );
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: '修复部分完成，最终空间审计失败: final audit failed',
      })
    );
    expect(outcome).toMatchObject({ status: 'partial', stage: 'final-space-audit' });
  });

  it('reports only persisted data repairs when the final Registry save fails', async () => {
    const result = createCheckResult();
    result.space.issues = [];
    result.space.calibrationPlan = undefined;
    result.summary.spaceIssues = 0;
    result.summary.integrityIssues = 1;
    result.integrity.invalidProjects = [
      { hash: 'hash:/missing/project-a', path: '/missing/project-a' },
    ];
    mocks.registry.findStaleProjects.mockResolvedValue(['hash:/missing/project-a']);
    mocks.registry.listProjects.mockReturnValue([
      { path: '/missing/project-a', platforms: ['macOS'], dependencies: [] },
    ]);
    mocks.registry.save.mockRejectedValueOnce(new Error('registry save failed'));
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('数据修复 Registry 保存失败: stage=final-integrity-save')
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('registryTargetsReverted=project=hash:/missing/project-a')
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('registrySaved=false')
    );
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('stage=integrity-execution'));
    expect(outcome).toMatchObject({ status: 'partial', stage: 'integrity-execution' });
  });

  it('marks delete selection partial when the final audit finds a new deletable platform', async () => {
    const result = createCheckResult();
    const initialPlan = result.space.calibrationPlan!;
    const finalPlan = structuredClone(initialPlan);
    finalPlan.unregistered.targets.push({
      id: { libName: 'libNew', commit: 'commit-new' },
      platform: 'wasm',
      physicalPath: '/store/libNew/commit-new/wasm',
      measured: amount(50),
      referenceStatus: 'unreferenced',
      projectRefs: [],
      referenceWarnings: [],
    });
    finalPlan.unregistered.totalCount += 1;
    finalPlan.unregistered.deletableCount += 1;
    const snapshot = createSnapshot();
    mocks.buildSnapshot.mockResolvedValue(snapshot);
    mocks.buildCalibrationPlan
      .mockReturnValueOnce(initialPlan)
      .mockReturnValueOnce(initialPlan)
      .mockReturnValueOnce(finalPlan);
    mocks.executeCalibration.mockResolvedValue({
      planId: initialPlan.id,
      metadataActionCount: initialPlan.actions.length,
      finalSnapshot: snapshot,
    });
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: true,
      verifyStoreIntegrity: false,
    });

    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({ level: 'warn', message: expect.stringContaining('仍可删除') })
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('remainingDeletableUnregistered=2')
    );
    expect(outcome).toMatchObject({ status: 'partial', stage: 'completed' });
  });

  it('does not print a data-state message for a space-only repair', async () => {
    const result = createCheckResult();
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(outcome.presentation).not.toContainEqual(
      expect.objectContaining({ message: expect.stringContaining('数据问题状态已变化') })
    );
  });

  it('completes unified write recovery before any repair target revalidation', async () => {
    const result = createCheckResult();
    await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.prepareWriteRecovery).toHaveBeenCalledOnce();
    expect(mocks.prepareWriteRecovery.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.buildSnapshot.mock.invocationCallOrder[0]
    );
    expect(mocks.recoverPending).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: '目标越出 Store',
      state: 'prepared',
      message: '清理恢复目标越出 Store，已停止恢复',
    },
    {
      name: '删除结果无法确认',
      state: 'deleting',
      message: '清理恢复无法确认删除结果，已停止恢复',
    },
    {
      name: '目标重新出现',
      state: 'filesRemoved',
      message: '清理恢复发现目标重新出现，已停止恢复',
    },
  ] as const)('清理恢复在$name时停止普通修复的全部后续写入', async ({ state, message }) => {
    const result = createCheckResult();
    mocks.debug.mockImplementation((debugMessage) => {
      if (debugMessage.includes('修复协调失败: stage=preparation')) {
        throw new Error('preparation result logger failed');
      }
    });
    const originalCause = new Error(`cleanup recovery cause: ${state}`);
    const cleanupError = new CleanupExecutionError(
      message,
      {
        result: {
        planId: 'pending-cleanup',
        status: 'failed',
        released: amount(0),
        succeeded: [],
        failed: [
          {
            id: { libName: 'libA', commit: 'commit-a' },
            platform: 'wasm',
            state,
            message,
          },
        ],
      },
      registryState: 'unchanged',
      interruption: {
        stage: 'recovery-group',
        state,
        message,
        groupIndex: 0,
      },
      journalRetained: true,
        recovery: { recoveredGroups: 4, completedPlanIds: ['completed-plan'] },
      },
      { cause: originalCause }
    );
    mocks.prepareWriteRecovery.mockRejectedValueOnce(
      new WriteRecoveryCoordinatorError(
        cleanupError.message,
        {
          stage: 'recover-cleanup',
          initialStorePath: '/store',
          recoveredProjectTransactions: 2,
          recoveredStoreChanges: 3,
          recoveredCleanupGroups: 4,
        },
        { cause: cleanupError }
      )
    );

    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: true,
      verifyStoreIntegrity: true,
    });

    expect(outcome).toMatchObject({
      status: 'failed',
      stage: 'preparation',
      message,
      cleanupInterruption: cleanupError.execution,
      preparationInterruption: {
        recoveredProjectTransactions: 2,
        recoveredStoreChanges: 3,
        recoveredCleanupGroups: 4,
        registryMigrated: false,
        cleanupExecution: cleanupError.execution,
        cause: originalCause,
      },
    });
    expect(outcome.presentation).toEqual(
      expect.arrayContaining([
        {
          level: 'info',
          message:
            '写入准备恢复: 项目事务 2，Store 变更 3，' +
            '清理组 4，Store 迁移 unknown',
        },
        {
          level: 'error',
          message:
            `清理恢复中断: 计划 pending-cleanup，阶段 recovery-group/${state}，` +
            '组编号 0，Registry 状态 unchanged，恢复日志已保留，本次恢复 4 组',
        },
      ])
    );
    renderRepairCoordinationResult(outcome);
    expect(mocks.error).toHaveBeenCalledWith(
      `清理恢复中断: 计划 pending-cleanup，阶段 recovery-group/${state}，` +
        '组编号 0，Registry 状态 unchanged，恢复日志已保留，本次恢复 4 组'
    );
    expect(mocks.registry.reload).not.toHaveBeenCalled();
    expect(mocks.registry.listProjects).not.toHaveBeenCalled();
    expect(mocks.registry.listLibraries).not.toHaveBeenCalled();
    expect(mocks.registry.listStores).not.toHaveBeenCalled();
    expect(mocks.buildSnapshot).not.toHaveBeenCalled();
    expect(mocks.buildCalibrationPlan).not.toHaveBeenCalled();
    expect(mocks.executeCalibration).not.toHaveBeenCalled();
    expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
    expect(mocks.fullVerify).not.toHaveBeenCalled();
    expect(mocks.buildCleanupPlan).not.toHaveBeenCalled();
    expect(mocks.executeCleanup).not.toHaveBeenCalled();
    expect(mocks.registry.save).not.toHaveBeenCalled();
  });

  it('executes space calibration before confirmed data repair in a combined repair', async () => {
    const dependency = {
      libName: 'libA',
      commit: 'commit-a',
      platform: 'macOS',
      linkedPath: '3rdparty/libA',
    };
    const project = { path: '/project', platforms: ['macOS'], dependencies: [dependency] };
    const result = createCheckResult();
    result.summary.integrityIssues = 1;
    result.integrity.danglingLinks = [
      { path: '/project/3rdparty/libA', projectHash: 'hash:/project', dep: dependency },
    ];
    mocks.registry.listProjects.mockReturnValue([project]);
    mocks.registry.getProject.mockReturnValue(project);
    mocks.storeExists.mockResolvedValue(true);
    vi.mocked(fs.lstat).mockResolvedValue({ isSymbolicLink: () => true } as Awaited<
      ReturnType<typeof fs.lstat>
    >);
    vi.mocked(fs.readlink).mockResolvedValue('/broken-target');
    vi.mocked(fs.access).mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    vi.mocked(fs.unlink).mockResolvedValue(undefined);
    await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.executeCalibration).toHaveBeenCalledOnce();
    expect(fs.unlink).toHaveBeenCalledWith('/project/3rdparty/libA');
    expect(mocks.executeCalibration.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fs.unlink).mock.invocationCallOrder[0]
    );
  });

  it('executes registration calibration before a still-matching reference repair', async () => {
    const result = createCheckResult();
    const referenceIssue = {
      kind: 'reference-mismatch' as const,
      id: { libName: 'libA', commit: 'commit-a' },
      platform: 'wasm',
      projectHash: 'project-a',
      evidencePath: '/project/3rdparty/libA/wasm',
      message: '真实链接未完整登记',
    };
    result.space.issues = [referenceIssue];
    mocks.buildSnapshot.mockResolvedValue(createSnapshot([referenceIssue]));
    mocks.buildCalibrationPlan.mockReturnValue(result.space.calibrationPlan!);
    mocks.executeCalibration.mockResolvedValue({
      planId: result.space.calibrationPlan!.id,
      metadataActionCount: result.space.calibrationPlan!.actions.length,
      finalSnapshot: createSnapshot([referenceIssue]),
    });
    await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.executeCalibration).toHaveBeenCalledOnce();
    expect(mocks.repairProjectReferences).toHaveBeenCalledWith([
      {
        id: { libName: 'libA', commit: 'commit-a' },
        platform: 'wasm',
        projectHash: 'project-a',
        evidencePath: '/project/3rdparty/libA/wasm',
      },
    ]);
    expect(mocks.executeCalibration.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.repairProjectReferences.mock.invocationCallOrder[0]
    );
  });

  it('preserves reference repair counts when its Registry save fails', async () => {
    const result = createCheckResult();
    const referenceIssue = {
      kind: 'reference-mismatch' as const,
      id: { libName: 'libA', commit: 'commit-a' },
      platform: 'wasm',
      projectHash: 'project-a',
      evidencePath: '/project/3rdparty/libA/wasm',
      message: '真实链接未完整登记',
    };
    result.space.issues = [referenceIssue];
    mocks.buildSnapshot.mockResolvedValue(createSnapshot([referenceIssue]));
    mocks.buildCalibrationPlan.mockReturnValue(result.space.calibrationPlan!);
    mocks.executeCalibration.mockResolvedValue({
      planId: result.space.calibrationPlan!.id,
      metadataActionCount: result.space.calibrationPlan!.actions.length,
      finalSnapshot: createSnapshot([referenceIssue]),
    });
    mocks.repairProjectReferences.mockResolvedValue({
      projectsUpdated: 1,
      dependenciesAdded: 1,
      storeReferencesAdded: 1,
      repairedTargets: [
        {
          id: referenceIssue.id,
          platform: referenceIssue.platform,
          projectHash: referenceIssue.projectHash,
          evidencePath: referenceIssue.evidencePath,
        },
      ],
      details: ['reference repaired'],
    });
    mocks.registry.save.mockRejectedValueOnce(new Error('reference save failed'));
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('引用 Registry 保存调用')
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('引用 Registry 保存失败: repaired=1')
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('stage=reference-execution')
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('finalSpaceAuditCompleted=false')
    );
    expect(outcome).toMatchObject({ status: 'partial', stage: 'reference-execution' });
  });

  it.each([
    {
      name: '新增目标',
      change: (plan: ReturnType<typeof createPlan>) => {
        plan.unregistered.targets.push({
          id: { libName: 'libNew', commit: 'commit-new' },
          platform: 'android',
          physicalPath: '/store/libNew/commit-new/android',
          measured: amount(75),
          referenceStatus: 'unreferenced',
          projectRefs: [],
          referenceWarnings: [],
        });
      },
    },
    {
      name: '容量变化',
      change: (plan: ReturnType<typeof createPlan>) => {
        plan.unregistered.targets[0].measured.bytes += 1;
      },
    },
    {
      name: '引用状态变化',
      change: (plan: ReturnType<typeof createPlan>) => {
        plan.unregistered.targets[0].referenceStatus = 'referenced';
        plan.unregistered.targets[0].projectRefs = ['project-new'];
      },
    },
  ])('stops when kept unregistered content has $name', async ({ change }) => {
    const result = createCheckResult();
    const currentPlan = structuredClone(result.space.calibrationPlan!);
    change(currentPlan);
    mocks.buildCalibrationPlan.mockReturnValue(currentPlan);
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(mocks.executeCalibration).not.toHaveBeenCalled();
    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining('确认后空间状态出现新增或变化项'),
      })
    );
  });

  it.each(['new', 'identity-change'] as const)(
    'stops all repair when a reference target has %s after confirmation',
    async (change) => {
      const result = createCheckResult();
      const confirmed = {
        kind: 'reference-mismatch' as const,
        id: { libName: 'libA', commit: 'commit-a' },
        platform: 'wasm',
        projectHash: 'project-a',
        evidencePath: '/project/3rdparty/libA/wasm',
        message: '真实链接未完整登记',
      };
      result.space.issues = [confirmed];
      const current =
        change === 'new'
          ? [
              confirmed,
              {
                ...confirmed,
                id: { libName: 'libNew', commit: 'commit-new' },
                evidencePath: '/project/3rdparty/libNew/wasm',
              },
            ]
          : [{ ...confirmed, evidencePath: '/project/renamed/libA/wasm' }];
      mocks.buildSnapshot.mockResolvedValue(createSnapshot(current));
      mocks.buildCalibrationPlan.mockReturnValue(result.space.calibrationPlan!);
      const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
        calibrateSpace: true,
        deleteUnregistered: false,
        verifyStoreIntegrity: false,
      });

      expect(mocks.executeCalibration).not.toHaveBeenCalled();
      expect(mocks.repairProjectReferences).not.toHaveBeenCalled();
      expect(outcome.presentation).toContainEqual(
        expect.objectContaining({
          level: 'error',
          message: expect.stringContaining('确认后引用目标出现新增或身份变化'),
        })
      );
    }
  );

  it('consumes confirmed duplicate data keys by quantity', async () => {
    const { retainCurrentIssues } = await import('../../src/core/check/repair-planner.js');
    const selected = [{ key: 'same', marker: 'confirmed' }];
    const current = [
      { key: 'same', marker: 'first-current' },
      { key: 'same', marker: 'new-duplicate' },
    ];

    expect(retainCurrentIssues(selected, current, (item) => item.key)).toEqual([current[0]]);
  });

  it('creates a deeply frozen serializable plan without service instances', async () => {
    const { createConfirmedRepairPlan } = await import('../../src/core/check/repair-planner.js');
    const result = createCheckResult();
    const snapshot = createSnapshot(result.space.issues);
    const plan = createConfirmedRepairPlan({
      selectedIntegrity: result.integrity,
      currentIntegrity: result.integrity,
      sourceSpace: result.space,
      currentSnapshot: snapshot,
      currentSpacePlan: result.space.calibrationPlan!,
      storeRoot: '/store',
      calibrateSpace: true,
      deleteUnregistered: false,
    });

    expect(() => JSON.stringify(plan)).not.toThrow();
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.space)).toBe(true);
    expect(Object.isFrozen(plan.space!.plan.actions)).toBe(true);
    expect('service' in plan.space!).toBe(false);
    expect('registry' in plan.space!).toBe(false);
    expect(() => ((plan as { storeRoot: string }).storeRoot = '/changed')).toThrow();
  });

  it('classifies integrity revalidation failures separately from space failures', async () => {
    const result = createCheckResult();
    result.space.issues = [];
    result.space.calibrationPlan = undefined;
    result.integrity.invalidProjects = [{ hash: 'project-a', path: '/missing/project-a' }];
    result.summary.integrityIssues = 1;
    result.summary.spaceIssues = 0;
    mocks.registry.load.mockRejectedValueOnce(new Error('Registry data unavailable'));
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining('数据复核失败: Registry data unavailable'),
      })
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('stage=integrity-revalidation')
    );
  });

  it('classifies space revalidation failures after successful data revalidation', async () => {
    const result = createCheckResult();
    mocks.buildSnapshot.mockRejectedValueOnce(new Error('space audit unavailable'));
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(outcome.presentation).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: expect.stringContaining('空间复核失败: space audit unavailable'),
      })
    );
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('stage=space-revalidation'));
  });

  it('keeps a successful space revalidation when its display callback throws', async () => {
    const result = createCheckResult();
    const onSpaceProgress = vi.fn(() => {
      throw new Error('space display failed');
    });

    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
      onSpaceProgress,
    });

    expect(onSpaceProgress).toHaveBeenCalled();
    expect(outcome.stage).toBe('completed');
    expect(outcome.status).toBe('completed');
    expect(outcome.presentation).not.toContainEqual(
      expect.objectContaining({ level: 'error', message: expect.stringContaining('空间复核失败') })
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('空间复核进度回调异常')
    );
  });

  it('records data partial failure without claiming full completion', async () => {
    const dependency = {
      libName: 'libA',
      commit: 'commit-a',
      platform: 'macOS',
      linkedPath: '3rdparty/libA',
    };
    const project = { path: '/project', platforms: ['macOS'], dependencies: [dependency] };
    const result = createCheckResult();
    result.space.issues = [];
    result.space.calibrationPlan = undefined;
    result.summary.spaceIssues = 0;
    result.summary.integrityIssues = 1;
    result.integrity.danglingLinks = [
      { path: '/project/3rdparty/libA', projectHash: 'hash:/project', dep: dependency },
    ];
    mocks.registry.listProjects.mockReturnValue([project]);
    mocks.registry.getProject.mockReturnValue(project);
    mocks.storeExists.mockResolvedValue(true);
    vi.mocked(fs.lstat).mockResolvedValue({ isSymbolicLink: () => true } as Awaited<
      ReturnType<typeof fs.lstat>
    >);
    vi.mocked(fs.readlink).mockResolvedValue('/broken-target');
    vi.mocked(fs.access).mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    vi.mocked(fs.unlink).mockRejectedValue(new Error('unlink denied'));
    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(outcome).toMatchObject({ status: 'partial', stage: 'completed' });
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('修复计划执行部分完成'));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining('修复协调部分完成'));
  });

  it('returns the completed outcome when the coordination completion log fails', async () => {
    const result = createCheckResult();
    result.space.issues = [];
    result.space.calibrationPlan = undefined;
    mocks.debug.mockImplementation((message) => {
      if (message.includes('修复协调完成')) throw new Error('coordination debug failed');
    });

    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.stage).toBe('completed');
    expect(outcome.execution?.status).toBe('completed');
  });

  it('returns the complete execution when the stage observer and coordination stage logs fail', async () => {
    const result = createCheckResult();
    result.space.issues = [];
    result.space.calibrationPlan = undefined;
    const onStage = vi.fn(() => {
      throw new Error('stage observer failed');
    });
    mocks.debug.mockImplementation((message) => {
      if (message.includes('修复协调阶段通知')) {
        throw new Error('coordination stage debug failed');
      }
    });

    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: false,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
      onStage,
    });

    expect(onStage).toHaveBeenCalledWith('integrity-execution');
    expect(outcome).toMatchObject({
      status: 'completed',
      stage: 'completed',
      execution: {
        status: 'completed',
        integrityExecuted: false,
        finalSpaceAuditCompleted: false,
      },
    });
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('修复协调阶段通知调用: stage=integrity-execution')
    );
    expect(mocks.debug).toHaveBeenCalledWith(
      expect.stringContaining('修复协调阶段通知异常: stage=integrity-execution')
    );
  });

  it('preserves the structured partial outcome when its error and debug logs fail', async () => {
    const result = createCheckResult();
    const snapshot = createSnapshot(result.space.issues);
    mocks.buildSnapshot
      .mockReset()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(new Error('final audit failed'));
    mocks.buildCalibrationPlan.mockReturnValue(result.space.calibrationPlan!);
    mocks.error.mockImplementation((message) => {
      if (message.includes('修复部分完成')) throw new Error('coordination error failed');
    });
    mocks.debug.mockImplementation((message) => {
      if (message.includes('修复协调部分完成')) throw new Error('coordination debug failed');
    });

    const outcome = await coordinateConfirmedRepair(result.integrity, result.space, {
      calibrateSpace: true,
      deleteUnregistered: false,
      verifyStoreIntegrity: false,
    });

    expect(outcome.status).toBe('partial');
    expect(outcome.stage).toBe('final-space-audit');
    expect(outcome.execution?.status).toBe('partial');
    expect(outcome.execution?.space?.stopStage).toBe('final-space-audit');
    expect(outcome.execution?.finalSpaceAuditCompleted).toBe(false);
    expect(outcome.message).toBe('final audit failed');
  });

  it('shows space categories without printing library versions', async () => {
    const result = createCheckResult();
    mocks.selectWithCancel.mockResolvedValueOnce('detail').mockResolvedValueOnce('exit');

    const selection = await requestInteractiveRepairSelection(result);

    expect(selection).toBeNull();
    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('登记容量变化'));
    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('未登记平台'));
    expect(mocks.info.mock.calls.flat().join('\n')).not.toContain('sensitive-version');
  });
});
