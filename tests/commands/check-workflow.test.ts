import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  registry: {
    load: vi.fn(),
    listProjects: vi.fn(),
    listLibraries: vi.fn(),
    listStores: vi.fn(),
    hashPath: vi.fn((value: string) => `hash:${value}`),
    getLibraryKey: vi.fn((libName: string, commit: string) => `${libName}:${commit}`),
    getLibrary: vi.fn(),
    getLibraryStoreKeys: vi.fn(),
    getStore: vi.fn(),
    getProject: vi.fn(),
    updateProject: vi.fn(),
    save: vi.fn(),
  },
  buildSnapshot: vi.fn(),
  buildCalibrationPlan: vi.fn(),
  executeCalibration: vi.fn(),
  recoverPending: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  hint: vi.fn(),
  debug: vi.fn(),
  selectWithCancel: vi.fn(),
  checkboxWithCancel: vi.fn(),
  confirmWithCancel: vi.fn(),
  storeExists: vi.fn(),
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
    git: { ok: true, command: 'git --version', minimumVersion: '2.22.0', version: '2.40.0', message: '可用' },
    gitLfs: { ok: true, commands: {}, message: '可用' },
    codepacVersion: { ok: true, command: 'codepac --version', version: 'Version 2.0.58', message: '可用' },
  }),
}));

vi.mock('../../src/utils/disk.js', () => ({
  getDiskInfo: vi.fn().mockResolvedValue([
    { path: '/', total: 1_000_000, free: 500_000, isSystem: true },
  ]),
  formatSize: vi.fn((bytes: number) => `${bytes}B`),
}));

vi.mock('../../src/core/config.js', () => ({
  load: vi.fn().mockResolvedValue({ storePath: '/store' }),
  checkConfigVersion: vi.fn().mockReturnValue('current'),
}));

vi.mock('../../src/core/registry.js', () => ({
  getRegistry: vi.fn(() => mocks.registry),
}));

vi.mock('../../src/core/store.js', () => ({
  getStorePath: vi.fn().mockResolvedValue('/store'),
  exists: mocks.storeExists,
  fullVerify: vi.fn(),
}));

vi.mock('../../src/core/space/service.js', () => ({
  SpaceService: class {
    buildSnapshot = mocks.buildSnapshot;
    buildCalibrationPlan = mocks.buildCalibrationPlan;

    createCleanupExecutor() {
      return { recoverPending: mocks.recoverPending };
    }

    createCalibrationExecutor() {
      return { execute: mocks.executeCalibration };
    }
  },
}));

vi.mock('../../src/core/space/cleanup-journal.js', () => ({
  CleanupJournal: {
    inspectPending: vi.fn().mockResolvedValue({ journals: [], corruptedFiles: [] }),
  },
}));

vi.mock('../../src/core/space/migration-journal.js', () => ({
  MigrationJournal: {
    listPending: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('../../src/utils/global-lock.js', () => ({
  withGlobalLock: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../src/utils/logger.js', () => ({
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
  withStdoutLogsSuppressed: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../src/utils/prompt.js', () => ({
  selectWithCancel: mocks.selectWithCancel,
  checkboxWithCancel: mocks.checkboxWithCancel,
  confirmWithCancel: mocks.confirmWithCancel,
  PROMPT_CANCELLED: Symbol('PROMPT_CANCELLED'),
}));

import fs from 'fs/promises';
import {
  collectCheckResultForTest,
  interactiveCheckForTest,
  runCheckForTest,
} from '../../src/commands/check.js';

type CheckResult = Parameters<typeof interactiveCheckForTest>[0];

function amount(bytes: number) {
  return {
    bytes,
    basis: 'allocated' as const,
    quality: 'exact' as const,
    observedAt: 1,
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

describe('check workflow', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.registry.load.mockResolvedValue(undefined);
    mocks.registry.listProjects.mockReturnValue([]);
    mocks.registry.listLibraries.mockReturnValue([]);
    mocks.registry.listStores.mockReturnValue([]);
    mocks.registry.getLibrary.mockReturnValue(undefined);
    mocks.registry.getLibraryStoreKeys.mockReturnValue([]);
    mocks.registry.getStore.mockReturnValue(undefined);
    mocks.registry.getProject.mockReturnValue(undefined);
    mocks.registry.updateProject.mockReset();
    mocks.registry.save.mockResolvedValue(undefined);
    mocks.storeExists.mockResolvedValue(false);
    vi.mocked(fs.access).mockResolvedValue(undefined);
    vi.mocked(fs.readdir).mockResolvedValue([]);
    vi.mocked(fs.lstat).mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    mocks.recoverPending.mockResolvedValue(0);

    const snapshot = createSnapshot();
    const plan = createPlan();
    plan.actions = [];
    plan.unregistered.targets = [];
    plan.unregistered.totalCount = 0;
    plan.unregistered.totalBytes = 0;
    plan.unregistered.deletableCount = 0;
    plan.unregistered.deletableBytes = 0;
    mocks.buildSnapshot.mockImplementation(async (
      _mode: string,
      _targets: unknown,
      onProgress?: (progress: unknown) => void
    ) => {
      onProgress?.({ phase: 'inspect-commits', completedCommits: 0, totalCommits: 2 });
      onProgress?.({ phase: 'inspect-commits', completedCommits: 2, totalCommits: 2 });
      onProgress?.({ phase: 'measure-store', completedCommits: 2, totalCommits: 2 });
      onProgress?.({ phase: 'completed', completedCommits: 2, totalCommits: 2 });
      return snapshot;
    });
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.executeCalibration.mockImplementation(async (calibrationPlan) => ({
      planId: calibrationPlan.id,
      metadataActionCount: calibrationPlan.actions.length,
      finalSnapshot: snapshot,
    }));
    process.exitCode = undefined;
  });

  it('reports stage and commit progress during collection', async () => {
    const progress: Array<{ stage: string; state: string }> = [];

    await collectCheckResultForTest({ onProgress: (event) => progress.push(event) });

    expect(progress).toContainEqual({ stage: 'environment', state: 'started' });
    expect(progress).toContainEqual({ stage: 'integrity', state: 'completed' });
    expect(progress).toContainEqual(expect.objectContaining({
      stage: 'space',
      state: 'progress',
      progress: expect.objectContaining({ completedCommits: 2, totalCommits: 2 }),
    }));
    expect(progress.at(-1)).toEqual({ stage: 'space', state: 'completed' });
  });

  it('keeps JSON stdout free of progress messages', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await runCheckForTest({ ...checkOptions, json: true });
      expect(consoleLog).toHaveBeenCalledOnce();
      expect(() => JSON.parse(String(consoleLog.mock.calls[0][0]))).not.toThrow();
      expect(mocks.info).not.toHaveBeenCalled();
    } finally {
      consoleLog.mockRestore();
    }
  });

  it('treats a locally uncached dependency as a warning without opening repair actions', async () => {
    mocks.registry.listProjects.mockReturnValue([
      {
        path: '/project',
        platforms: ['macOS'],
        dependencies: [
          { libName: 'libMissing', commit: 'commit-missing', platform: 'macOS', linkedPath: '3rdparty/libMissing' },
        ],
      },
    ]);
    vi.mocked(fs.lstat).mockResolvedValue({
      isSymbolicLink: () => true,
    } as Awaited<ReturnType<typeof fs.lstat>>);
    vi.mocked(fs.readlink).mockResolvedValue('/store/libMissing/commit-missing/macOS');

    const result = await collectCheckResultForTest();
    expect(result.summary.integrityIssues).toBe(0);
    expect(result.summary.uncachedDependencies).toBe(1);
    expect(result.integrity.danglingLinks).toHaveLength(0);

    await runCheckForTest(checkOptions);
    expect(mocks.selectWithCancel).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('本地未缓存依赖')
    );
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
          { libName: 'libMissing', commit: 'commit-missing', platform: 'macOS', linkedPath: '3rdparty/libMissing' },
        ],
      },
    ]);
    mocks.storeExists.mockResolvedValue(false);
    mocks.selectWithCancel.mockResolvedValue('fix-all');

    await interactiveCheckForTest(result, checkOptions);

    expect(fs.unlink).not.toHaveBeenCalled();
    expect(mocks.success).toHaveBeenCalledWith(
      expect.stringContaining('状态已变化')
    );
  });

  it('detects historical General registrations without requiring isGeneral', async () => {
    mocks.registry.listProjects.mockReturnValue([
      {
        path: '/project',
        platforms: ['macOS'],
        dependencies: [
          { libName: 'libGeneral', commit: 'commit-general', platform: 'macOS', linkedPath: '3rdparty/libGeneral' },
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
    mocks.storeExists.mockImplementation(async (_libName, _commit, platform) => platform === 'general');

    const result = await collectCheckResultForTest();

    expect(result.integrity.missingLibraries).toHaveLength(0);
    expect(mocks.storeExists).toHaveBeenCalledWith(
      'libGeneral',
      'commit-general',
      'general'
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
      if (String(targetPath) === '/broken-target') throw new Error('missing');
    });
    vi.mocked(fs.unlink).mockResolvedValue(undefined);
    mocks.selectWithCancel.mockResolvedValue('fix-all');

    await interactiveCheckForTest(result, checkOptions);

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
    mocks.selectWithCancel
      .mockResolvedValueOnce('select')
      .mockResolvedValueOnce('keep');
    mocks.checkboxWithCancel.mockResolvedValue(['spaceCalibration']);

    await interactiveCheckForTest(result, checkOptions);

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

  it('preserves unregistered platforms when fixing all repairable issues', async () => {
    const result = createCheckResult();
    const plan = result.space.calibrationPlan!;
    mocks.buildCalibrationPlan.mockReturnValue(plan);
    mocks.executeCalibration.mockResolvedValue({
      planId: plan.id,
      metadataActionCount: plan.actions.length,
      finalSnapshot: createSnapshot(),
    });
    mocks.selectWithCancel.mockResolvedValue('fix-all');

    await interactiveCheckForTest(result, checkOptions);

    expect(mocks.executeCalibration).toHaveBeenCalledWith(
      plan,
      expect.objectContaining({ deleteUnregistered: false })
    );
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
    mocks.selectWithCancel.mockResolvedValue('fix-all');

    await interactiveCheckForTest(result, checkOptions);

    expect(process.exitCode).toBe(1);
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('部分完成'));
  });

  it('shows space categories without printing library versions', async () => {
    const result = createCheckResult();
    mocks.selectWithCancel
      .mockResolvedValueOnce('detail')
      .mockResolvedValueOnce('exit');

    await interactiveCheckForTest(result, checkOptions);

    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('登记容量变化'));
    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('未登记平台'));
    expect(mocks.info.mock.calls.flat().join('\n')).not.toContain('sensitive-version');
  });
});
