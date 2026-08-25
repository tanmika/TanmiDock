import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  configLoad: vi.fn(),
  registry: {},
  openRegistryReadOnly: vi.fn(),
  prepareWriteRecovery: vi.fn(),
  recoverPending: vi.fn(),
  execute: vi.fn(),
  buildSnapshot: vi.fn(),
  buildCalibrationPlan: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
}));

vi.mock('../../src/core/config.js', () => ({
  load: mocks.configLoad,
  checkConfigVersion: vi.fn(() => 'current'),
}));

vi.mock('../../src/core/registry-lifecycle.js', () => ({
  openRegistryReadOnly: mocks.openRegistryReadOnly,
}));

vi.mock('../../src/core/write-recovery-coordinator.js', () => ({
  WriteRecoveryCoordinator: class {
    prepare = mocks.prepareWriteRecovery;
  },
}));

vi.mock('../../src/core/space/service.js', () => ({
  SpaceService: class {
    buildSnapshot = mocks.buildSnapshot;
    buildCalibrationPlan = mocks.buildCalibrationPlan;
    createCleanupExecutor() {
      return { recoverPending: mocks.recoverPending };
    }
    createCalibrationExecutor() {
      return { execute: mocks.execute };
    }
  },
}));

vi.mock('../../src/utils/logger.js', () => ({
  blank: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  hint: vi.fn(),
  info: vi.fn(),
  separator: vi.fn(),
  success: mocks.success,
  title: vi.fn(),
  verboseJson: vi.fn(),
  warn: mocks.warn,
}));

vi.mock('../../src/utils/prompt.js', () => ({
  PROMPT_CANCELLED: Symbol('PROMPT_CANCELLED'),
  confirmAction: vi.fn(),
  selectOption: vi.fn(),
}));

describe('calibrate command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.configLoad.mockResolvedValue({ storePath: '/store' });
    mocks.openRegistryReadOnly.mockResolvedValue(mocks.registry);
    mocks.prepareWriteRecovery.mockResolvedValue({
      registry: mocks.registry,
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
    });
    mocks.recoverPending.mockResolvedValue(0);
    mocks.buildSnapshot.mockResolvedValue({ id: 'snapshot-a' });
    mocks.buildCalibrationPlan.mockReturnValue({
      id: 'plan-a',
      snapshotId: 'snapshot-a',
      createdAt: 1,
      actions: [],
      protectedIntegrity: [],
      unregistered: {
        targets: [],
        totalCount: 0,
        totalBytes: 0,
        deletableCount: 0,
        deletableBytes: 0,
        protectedCount: 0,
      },
      summary: {
        changedCount: 0,
        changedDifferenceBytes: 0,
        missingCount: 0,
        missingRegisteredBytes: 0,
        duplicateSharedCount: 0,
        ignoredArtifactCount: 0,
      },
    });
  });

  it('keeps dry-run read-only', async () => {
    const { calibrateStore } = await import('../../src/commands/calibrate.js');

    await calibrateStore({ dryRun: true, yes: false });

    expect(mocks.configLoad).toHaveBeenCalledWith({ migrate: false });
    expect(mocks.openRegistryReadOnly).toHaveBeenCalledWith({ command: 'calibrate-dry-run' });
    expect(mocks.prepareWriteRecovery).not.toHaveBeenCalled();
    expect(mocks.recoverPending).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('reports partial cleanup without claiming complete success', async () => {
    const initialPlan = mocks.buildCalibrationPlan();
    mocks.buildCalibrationPlan
      .mockReturnValueOnce({ ...initialPlan, actions: [{ kind: 'refresh-size' }] })
      .mockReturnValueOnce(initialPlan);
    mocks.execute.mockResolvedValue({
      metadataActionCount: 1,
      cleanup: {
        status: 'partial',
        succeeded: [{ id: { libName: 'libA', commit: 'a' } }],
        failed: [{ id: { libName: 'libB', commit: 'b' }, message: 'delete failed' }],
        released: { bytes: 4096 },
      },
      finalSnapshot: { id: 'snapshot-final', totals: { differenceBytes: 0 } },
    });
    const { calibrateStore } = await import('../../src/commands/calibrate.js');

    await calibrateStore({ dryRun: false, yes: true });

    expect(mocks.configLoad).toHaveBeenCalledWith({ migrate: true });
    expect(mocks.prepareWriteRecovery).toHaveBeenCalledWith({ command: 'calibrate' });
    expect(mocks.openRegistryReadOnly).not.toHaveBeenCalled();
    expect(mocks.recoverPending).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('空间校准部分完成'));
    expect(mocks.success).not.toHaveBeenCalledWith(expect.stringContaining('空间校准完成'));
  });
});
