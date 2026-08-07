import fs from 'fs/promises';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestEnv, type TestEnv } from './setup.js';
import { getRegistry, resetRegistry } from '../../src/core/registry.js';
import { SpaceService } from '../../src/core/space/service.js';
import { CleanupJournal } from '../../src/core/space/cleanup-journal.js';
import { CleanupExecutionError } from '../../src/core/space/cleanup-executor.js';
import type { CleanupPlan } from '../../src/core/space/types.js';
import { createSpaceAmount } from '../../src/core/space/types.js';
import * as logger from '../../src/utils/logger.js';
import { createConfirmedRepairPlan } from '../../src/core/check/repair-planner.js';
import {
  coordinateConfirmedRepair,
} from '../../src/core/check/coordinator.js';
import {
  executeConfirmedRepairPlan,
  RepairExecutionError,
} from '../../src/core/check/repair-executor.js';
import type { IntegrityIssue } from '../../src/core/check/types.js';
import type { Registry } from '../../src/types/index.js';

function emptyIntegrity(): IntegrityIssue {
  return {
    invalidProjects: [],
    danglingLinks: [],
    orphanLibraries: [],
    missingLibraries: [],
    staleReferences: [],
    corruptedStores: [],
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };
}

async function prepareCorruptedStoreRepair(
  env: TestEnv,
  targets: Array<{ libName: string; commit: string; platform: string }>
) {
  for (const target of targets) {
    const platformPath = path.join(env.storeDir, target.libName, target.commit, target.platform);
    await fs.mkdir(platformPath, { recursive: true });
    await fs.writeFile(path.join(platformPath, `${target.platform}.txt`), target.platform);
  }
  const now = '2026-08-06T00:00:00.000Z';
  const registryData: Registry = {
    version: '1.0.0',
    projects: {},
    libraries: Object.fromEntries(
      targets.map((target) => [
        `${target.libName}:${target.commit}`,
        {
          libName: target.libName,
          commit: target.commit,
          branch: 'main',
          url: '',
          platforms: [target.platform],
          size: 1,
          referencedBy: [],
          createdAt: now,
          lastAccess: now,
        },
      ])
    ),
    stores: Object.fromEntries(
      targets.map((target) => [
        `${target.libName}:${target.commit}:${target.platform}`,
        {
          libName: target.libName,
          commit: target.commit,
          platform: target.platform,
          branch: 'main',
          url: '',
          size: 1,
          integrityVersion: 2,
          fileCount: 1,
          nodeCount: 1,
          contentHash: `${target.platform}-hash`,
          usedBy: [],
          createdAt: now,
          lastAccess: now,
        },
      ])
    ),
  };
  await fs.writeFile(
    path.join(env.homeDir, 'registry.json'),
    JSON.stringify(registryData, null, 2)
  );

  resetRegistry();
  const registry = getRegistry();
  await registry.load();
  const service = new SpaceService(registry, env.storeDir);
  const snapshot = await service.buildSnapshot('audit');
  const calibrationPlan = service.buildCalibrationPlan(snapshot);
  const integrity = emptyIntegrity();
  integrity.corruptedStores = targets.map((target) => ({
    libName: target.libName,
    commit: target.commit,
    platform: target.platform,
    reason: 'contentHash mismatch',
    expected: { fileCount: 1, size: 1, contentHash: `${target.platform}-hash` },
    actual: { fileCount: 1, size: 1, contentHash: `${target.platform}-changed` },
  }));
  const confirmed = createConfirmedRepairPlan({
    selectedIntegrity: integrity,
    currentIntegrity: integrity,
    sourceSpace: {
      snapshotId: snapshot.id,
      totals: snapshot.totals,
      issues: snapshot.issues,
      calibrationPlan,
    },
    storeRoot: env.storeDir,
    calibrateSpace: false,
    deleteUnregistered: false,
  });
  return { registry, confirmed };
}

async function prepareReferenceRepair(env: TestEnv) {
  const commitRoot = path.join(env.storeDir, 'libA', 'commit-a');
  const linkRoot = path.join(env.projectDir, '3rdparty', 'libA');
  for (const platform of ['macOS', 'wasm']) {
    const platformPath = path.join(commitRoot, platform);
    await fs.mkdir(platformPath, { recursive: true });
    await fs.writeFile(path.join(platformPath, `${platform}.txt`), platform);
  }
  await fs.mkdir(linkRoot, { recursive: true });
  await fs.symlink(path.join(commitRoot, 'macOS'), path.join(linkRoot, 'macOS'));
  await fs.symlink(path.join(commitRoot, 'wasm'), path.join(linkRoot, 'wasm'));

  const now = '2026-08-06T00:00:00.000Z';
  const registryData: Registry = {
    version: '1.0.0',
    projects: {
      'project-a': {
        path: env.projectDir,
        configPath: path.join(env.projectDir, 'codepac-dep.json'),
        lastLinked: now,
        platforms: ['macOS', 'wasm'],
        dependencies: [
          {
            libName: 'libA',
            commit: 'commit-a',
            platform: 'macOS',
            linkedPath: '3rdparty/libA',
          },
        ],
      },
    },
    libraries: {
      'libA:commit-a': {
        libName: 'libA',
        commit: 'commit-a',
        branch: 'main',
        url: '',
        platforms: ['macOS', 'wasm'],
        size: 2,
        referencedBy: ['project-a'],
        createdAt: now,
        lastAccess: now,
      },
    },
    stores: Object.fromEntries(
      ['macOS', 'wasm'].map((platform) => [
        `libA:commit-a:${platform}`,
        {
          libName: 'libA',
          commit: 'commit-a',
          platform,
          branch: 'main',
          url: '',
          size: 1,
          usedBy: platform === 'macOS' ? ['project-a'] : [],
          createdAt: now,
          lastAccess: now,
        },
      ])
    ),
  };
  await fs.writeFile(
    path.join(env.homeDir, 'registry.json'),
    JSON.stringify(registryData, null, 2)
  );

  resetRegistry();
  const registry = getRegistry();
  await registry.load();
  const service = new SpaceService(registry, env.storeDir);
  const snapshot = await service.buildSnapshot('audit');
  const calibrationPlan = service.buildCalibrationPlan(snapshot);
  const confirmed = createConfirmedRepairPlan({
    selectedIntegrity: emptyIntegrity(),
    currentIntegrity: emptyIntegrity(),
    sourceSpace: {
      snapshotId: snapshot.id,
      totals: snapshot.totals,
      issues: snapshot.issues,
      calibrationPlan,
    },
    currentSnapshot: snapshot,
    currentSpacePlan: calibrationPlan,
    storeRoot: env.storeDir,
    calibrateSpace: true,
    deleteUnregistered: false,
  });
  return { registry, confirmed };
}

describe('check repair execution with real Registry and calibration executor', () => {
  let env: TestEnv | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRegistry();
    await env?.cleanup();
    env = undefined;
  });

  it('propagates a real cleanup journal interruption through repair preparation', async () => {
    env = await createTestEnv();
    const target = { libName: 'libA', commit: 'commit-a', platform: 'wasm' };
    await prepareCorruptedStoreRepair(env, [target]);
    const targetPath = path.join(env.storeDir, target.libName, target.commit, target.platform);
    const storeKey = `${target.libName}:${target.commit}:${target.platform}`;
    const plan: CleanupPlan = {
      id: 'pending-check-preparation-cleanup',
      storePath: env.storeDir,
      reason: 'repair',
      allowUnknownIntegrityVersion: false,
      createdAt: Date.now(),
      expectedRelease: createSpaceAmount(1, 'allocated', 'exact'),
      warnings: [],
      groups: [
        {
          id: { libName: target.libName, commit: target.commit },
          deleteKind: 'platform',
          platform: target.platform,
          targetPath,
          storeKeys: [storeKey],
          libraryKey: `${target.libName}:${target.commit}`,
          expectedRelease: createSpaceAmount(1, 'allocated', 'exact'),
          requireUnreferenced: true,
          preconditions: [
            { kind: 'inside-store', description: '目标必须位于 Store 内' },
            { kind: 'unreferenced', description: '目标必须保持无引用' },
          ],
        },
      ],
    };
    const journal = await CleanupJournal.create(plan);
    await journal.updateGroup(0, 'deleting');
    await journal.updateGroup(0, 'filesRemoved');

    const coordination = await coordinateConfirmedRepair(
      emptyIntegrity(),
      { issues: [] },
      {
        calibrateSpace: false,
        deleteUnregistered: false,
        verifyStoreIntegrity: false,
      }
    );

    expect(coordination).toMatchObject({
      status: 'failed',
      stage: 'preparation',
      preparationInterruption: {
        recoveredProjectTransactions: 0,
        recoveredStoreChanges: 0,
        registryMigrated: false,
        cleanupExecution: {
          result: {
            planId: plan.id,
            failed: [
              {
                id: { libName: target.libName, commit: target.commit },
                platform: target.platform,
                state: 'filesRemoved',
                message: `清理恢复发现目标重新出现，已停止恢复: ${targetPath}`,
              },
            ],
          },
          interruption: {
            stage: 'recovery-group',
            state: 'filesRemoved',
            groupIndex: 0,
          },
        },
      },
    });
    expect(coordination.preparationInterruption?.cause).toBeInstanceOf(Error);
    expect((coordination.preparationInterruption?.cause as Error).message).toBe(
      `清理恢复发现目标重新出现，已停止恢复: ${targetPath}`
    );
    expect(await fs.readdir(path.join(env.homeDir, 'space-cleanups'))).toEqual([
      `${plan.id}.json`,
    ]);
  });

  it('persists calibration, cleanup, reference repair, and final audit in production order', async () => {
    env = await createTestEnv();
    const commitRoot = path.join(env.storeDir, 'libA', 'commit-a');
    for (const platform of ['macOS', 'wasm', 'android']) {
      const platformPath = path.join(commitRoot, platform);
      await fs.mkdir(platformPath, { recursive: true });
      await fs.writeFile(path.join(platformPath, `${platform}.txt`), platform);
    }

    const linkRoot = path.join(env.projectDir, '3rdparty', 'libA');
    await fs.mkdir(linkRoot, { recursive: true });
    await fs.symlink(path.join(commitRoot, 'macOS'), path.join(linkRoot, 'macOS'));
    await fs.symlink(path.join(commitRoot, 'wasm'), path.join(linkRoot, 'wasm'));

    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {
        'project-a': {
          path: env.projectDir,
          configPath: path.join(env.projectDir, 'codepac-dep.json'),
          lastLinked: now,
          platforms: ['macOS', 'wasm'],
          dependencies: [
            {
              libName: 'libA',
              commit: 'commit-a',
              platform: 'macOS',
              linkedPath: '3rdparty/libA',
            },
          ],
        },
        'project-stale': {
          path: `${env.projectDir}-stale`,
          configPath: path.join(`${env.projectDir}-stale`, 'codepac-dep.json'),
          lastLinked: now,
          platforms: [],
          dependencies: [],
        },
      },
      libraries: {
        'libA:commit-a': {
          libName: 'libA',
          commit: 'commit-a',
          branch: 'main',
          url: '',
          platforms: ['macOS', 'wasm'],
          size: 2,
          referencedBy: ['project-a'],
          createdAt: now,
          lastAccess: now,
        },
      },
      stores: Object.fromEntries(
        ['macOS', 'wasm'].map((platform) => [
          `libA:commit-a:${platform}`,
          {
            libName: 'libA',
            commit: 'commit-a',
            platform,
            branch: 'main',
            url: '',
            size: 1,
            usedBy: platform === 'macOS' ? ['project-a'] : [],
            createdAt: now,
            lastAccess: now,
          },
        ])
      ),
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const service = new SpaceService(registry, env.storeDir);
    const snapshot = await service.buildSnapshot('audit');
    const calibrationPlan = service.buildCalibrationPlan(snapshot);
    const referenceIssue = snapshot.issues.find(
      (issue) => issue.kind === 'reference-mismatch' && issue.platform === 'wasm'
    );
    expect(referenceIssue).toBeDefined();
    expect(calibrationPlan.unregistered.deletableCount).toBe(1);
    expect(calibrationPlan.actions.length).toBeGreaterThan(0);

    const integrity = emptyIntegrity();
    integrity.invalidProjects = [
      { hash: 'project-stale', path: `${env.projectDir}-stale` },
    ];
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: integrity,
      currentIntegrity: integrity,
      sourceSpace: {
        snapshotId: snapshot.id,
        totals: snapshot.totals,
        issues: snapshot.issues,
        calibrationPlan,
      },
      currentSnapshot: snapshot,
      currentSpacePlan: calibrationPlan,
      storeRoot: env.storeDir,
      calibrateSpace: true,
      deleteUnregistered: true,
    });
    const save = vi.spyOn(registry, 'save');
    const reload = vi.spyOn(registry, 'reload');
    const debugLog = vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (
        message.includes('校准登记保存完成') ||
        message.includes('校准执行完成') ||
        message.includes('空间执行返回') ||
        message.includes('引用修复完成') ||
        message.includes('引用执行调用') ||
        message.includes('引用修复返回') ||
        message.includes('引用 Registry 保存返回') ||
        message.includes('空间与引用执行完成') ||
        message.includes('最终空间审计调用') ||
        message.includes('最终空间结果') ||
        message.includes('修复计划执行完成')
      ) {
        throw new Error('result debug logger failed');
      }
    });
    vi.spyOn(logger, 'info').mockImplementation((message) => {
      if (message.includes('未登记平台清理') || message.includes('引用登记校准')) {
        throw new Error('result info logger failed');
      }
    });
    vi.spyOn(logger, 'success').mockImplementation((message) => {
      if (message.includes('空间校准完成')) throw new Error('result success logger failed');
    });

    const result = await executeConfirmedRepairPlan(confirmed, {
      onStage: () => {
        throw new Error('stage display failed');
      },
      onCalibrationProgress: () => {
        throw new Error('calibration progress display failed');
      },
    });

    expect(result.status).toBe('completed');
    expect(result.integrity).toEqual({ fixed: 1, failed: 0, protected: 0 });
    expect(result.integrityExecuted).toBe(true);
    expect(result.finalSpaceAuditCompleted).toBe(true);
    expect(result.space?.calibration.metadataActionCount).toBeGreaterThan(0);
    expect(result.space?.calibration.cleanup?.succeeded).toHaveLength(1);
    expect(result.space?.references.dependenciesAdded).toBe(1);
    expect(result.space?.references.storeReferencesAdded).toBe(1);
    expect(result.space?.references.registrySaved).toBe(true);
    expect(debugLog).toHaveBeenCalledWith(expect.stringContaining('引用修复完成'));
    expect(debugLog).toHaveBeenCalledWith(
      expect.stringContaining(
        '校准进度通知异常: stage=validate-plan, phase=inspect-commits'
      )
    );
    expect(
      debugLog.mock.calls.some(([message]) => message.includes('校准进度通知调用'))
    ).toBe(false);
    expect(
      debugLog.mock.calls.some(([message]) => message.includes('校准进度通知返回'))
    ).toBe(false);
    expect(save).toHaveBeenCalledTimes(3);
    expect(reload).not.toHaveBeenCalled();
    expect(result.space?.finalPlan.actions).toHaveLength(0);
    expect(result.space?.finalPlan.unregistered.deletableCount).toBe(0);
    expect(
      result.space?.finalSnapshot.issues.filter((issue) => issue.kind === 'reference-mismatch')
    ).toHaveLength(0);
    await expect(fs.access(path.join(commitRoot, 'android'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    resetRegistry();
    const persisted = getRegistry();
    await persisted.load();
    expect(
      persisted
        .getProject('project-a')
        ?.dependencies.some((dependency) => dependency.platform === 'wasm')
    ).toBe(true);
    expect(persisted.getStore('libA:commit-a:wasm')?.usedBy).toContain('project-a');
    expect(persisted.getProject('project-stale')).toBeUndefined();
  });

  it('preserves the reference RepairExecutionError and cause when failure logging throws', async () => {
    env = await createTestEnv();
    const commitRoot = path.join(env.storeDir, 'libA', 'commit-a');
    const linkRoot = path.join(env.projectDir, '3rdparty', 'libA');
    for (const platform of ['macOS', 'wasm']) {
      const platformPath = path.join(commitRoot, platform);
      await fs.mkdir(platformPath, { recursive: true });
      await fs.writeFile(path.join(platformPath, `${platform}.txt`), platform);
    }
    await fs.mkdir(linkRoot, { recursive: true });
    await fs.symlink(path.join(commitRoot, 'macOS'), path.join(linkRoot, 'macOS'));
    await fs.symlink(path.join(commitRoot, 'wasm'), path.join(linkRoot, 'wasm'));

    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {
        'project-a': {
          path: env.projectDir,
          configPath: path.join(env.projectDir, 'codepac-dep.json'),
          lastLinked: now,
          platforms: ['macOS', 'wasm'],
          dependencies: [
            {
              libName: 'libA',
              commit: 'commit-a',
              platform: 'macOS',
              linkedPath: '3rdparty/libA',
            },
          ],
        },
      },
      libraries: {
        'libA:commit-a': {
          libName: 'libA',
          commit: 'commit-a',
          branch: 'main',
          url: '',
          platforms: ['macOS', 'wasm'],
          size: 2,
          referencedBy: ['project-a'],
          createdAt: now,
          lastAccess: now,
        },
      },
      stores: Object.fromEntries(
        ['macOS', 'wasm'].map((platform) => [
          `libA:commit-a:${platform}`,
          {
            libName: 'libA',
            commit: 'commit-a',
            platform,
            branch: 'main',
            url: '',
            size: 1,
            usedBy: platform === 'macOS' ? ['project-a'] : [],
            createdAt: now,
            lastAccess: now,
          },
        ])
      ),
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const service = new SpaceService(registry, env.storeDir);
    const snapshot = await service.buildSnapshot('audit');
    const calibrationPlan = service.buildCalibrationPlan(snapshot);
    expect(snapshot.issues.filter((issue) => issue.kind === 'reference-mismatch')).toHaveLength(1);
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: emptyIntegrity(),
      currentIntegrity: emptyIntegrity(),
      sourceSpace: {
        snapshotId: snapshot.id,
        totals: snapshot.totals,
        issues: snapshot.issues,
        calibrationPlan,
      },
      currentSnapshot: snapshot,
      currentSpacePlan: calibrationPlan,
      storeRoot: env.storeDir,
      calibrateSpace: true,
      deleteUnregistered: false,
    });
    const referenceCause = new Error('reference repair failed');
    const loggerCause = new Error('reference failure logger failed');
    vi.spyOn(SpaceService.prototype, 'repairProjectReferences').mockRejectedValueOnce(
      referenceCause
    );
    vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (message.includes('引用修复调用失败')) throw loggerCause;
    });

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.stage).toBe('reference-execution');
    expect(repairError.message).toBe('reference repair failed');
    expect(repairError.cause).toBe(referenceCause);
    expect(repairError.cause).not.toBe(loggerCause);
    expect(repairError.execution).toMatchObject({
      integrity: { fixed: 0, failed: 0, protected: 0 },
      integrityExecuted: false,
      finalSpaceAuditCompleted: false,
      status: 'partial',
      space: {
        status: 'partial',
        stopStage: 'reference-execution',
        stopReason: 'reference repair failed',
        references: {
          requested: 1,
          retained: 0,
          repaired: 0,
          projectsUpdated: 0,
          dependenciesAdded: 0,
          storeReferencesAdded: 0,
          registrySaved: false,
        },
      },
    });
  });

  it('preserves final audit results and cause when failure debug logging throws', async () => {
    env = await createTestEnv();
    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: {
        'libA:commit-a': {
          libName: 'libA',
          commit: 'commit-a',
          branch: 'main',
          url: '',
          platforms: ['macOS'],
          size: 1,
          referencedBy: [],
          createdAt: now,
          lastAccess: now,
        },
      },
      stores: {
        'libA:commit-a:macOS': {
          libName: 'libA',
          commit: 'commit-a',
          platform: 'macOS',
          branch: 'main',
          url: '',
          size: 1,
          usedBy: [],
          createdAt: now,
          lastAccess: now,
        },
      },
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const service = new SpaceService(registry, env.storeDir);
    const snapshot = await service.buildSnapshot('audit');
    const calibrationPlan = service.buildCalibrationPlan(snapshot);
    expect(calibrationPlan.actions).toHaveLength(1);
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: emptyIntegrity(),
      currentIntegrity: emptyIntegrity(),
      sourceSpace: {
        snapshotId: snapshot.id,
        totals: snapshot.totals,
        issues: snapshot.issues,
        calibrationPlan,
      },
      currentSnapshot: snapshot,
      currentSpacePlan: calibrationPlan,
      storeRoot: env.storeDir,
      calibrateSpace: true,
      deleteUnregistered: false,
    });
    const auditCause = new Error('final audit failed');
    const debugCause = new Error('final audit debug failed');
    vi.spyOn(SpaceService.prototype, 'buildSnapshot').mockRejectedValueOnce(auditCause);
    const debugLog = vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (message.includes('最终空间审计失败')) throw debugCause;
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.stage).toBe('final-space-audit');
    expect(repairError.execution.space).toMatchObject({
      status: 'partial',
      stopStage: 'final-space-audit',
      stopReason: 'final audit failed',
      calibration: {
        planId: calibrationPlan.id,
        metadataActionCount: calibrationPlan.actions.length,
      },
    });
    expect(repairError.execution.integrity).toEqual({ fixed: 0, failed: 0, protected: 0 });
    expect(repairError.execution.integrityExecuted).toBe(false);
    expect(repairError.execution.finalSpaceAuditCompleted).toBe(false);
    expect(repairError.execution.status).toBe('partial');
    expect(repairError.cause).toBe(auditCause);
    expect(repairError.cause).not.toBe(debugCause);
    expect(debugLog).toHaveBeenCalledWith(expect.stringContaining('最终空间审计失败'));
  });

  it('reloads Registry after a reference save failure and reports the restored memory state', async () => {
    env = await createTestEnv();
    const { registry, confirmed } = await prepareReferenceRepair(env);
    const saveCause = new Error('reference registry save failed');
    const save = vi.spyOn(registry, 'save').mockRejectedValueOnce(saveCause);
    const reload = vi.spyOn(registry, 'reload');

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.stage).toBe('reference-execution');
    expect(repairError.execution.space?.references).toMatchObject({
      repaired: 1,
      dependenciesAdded: 1,
      storeReferencesAdded: 1,
      registrySaved: false,
      registryState: 'reloaded',
    });
    expect(repairError.cause).toBe(saveCause);
    expect(save).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(
      registry
        .getProject('project-a')
        ?.dependencies.some((dependency) => dependency.platform === 'wasm')
    ).toBe(false);
    expect(registry.getStore('libA:commit-a:wasm')?.usedBy).toEqual([]);
  });

  it('reports uncertain reference state and preserves save and reload failures in the cause chain', async () => {
    env = await createTestEnv();
    const { registry, confirmed } = await prepareReferenceRepair(env);
    const saveCause = new Error('reference registry save failed');
    const reloadCause = new Error('reference registry reload failed');
    vi.spyOn(registry, 'save').mockRejectedValueOnce(saveCause);
    const reload = vi.spyOn(registry, 'reload').mockRejectedValueOnce(reloadCause);

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.execution.space?.references).toMatchObject({
      repaired: 1,
      registrySaved: false,
      registryState: 'uncertain',
    });
    expect(repairError.message).toContain('reference registry reload failed');
    expect(repairError.cause).toBeInstanceOf(Error);
    const recoveryError = repairError.cause as Error;
    expect(recoveryError.message).toContain('reference registry reload failed');
    expect(recoveryError.cause).toBeInstanceOf(Error);
    const reloadError = recoveryError.cause as Error;
    expect(reloadError.message).toBe(reloadCause.message);
    expect(reloadError.cause).toBe(saveCause);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('reloads the persisted Registry and stops after an ordinary data save failure', async () => {
    env = await createTestEnv();
    const missingProjectPath = path.join(env.projectDir, 'missing-project');
    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {
        'project-stale': {
          path: missingProjectPath,
          configPath: path.join(missingProjectPath, 'codepac-dep.json'),
          lastLinked: now,
          platforms: ['macOS'],
          dependencies: [],
        },
      },
      libraries: {},
      stores: {},
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const service = new SpaceService(registry, env.storeDir);
    const snapshot = await service.buildSnapshot('audit');
    const calibrationPlan = service.buildCalibrationPlan(snapshot);
    const integrity = emptyIntegrity();
    integrity.invalidProjects = [{ hash: 'project-stale', path: missingProjectPath }];
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: integrity,
      currentIntegrity: integrity,
      sourceSpace: {
        snapshotId: snapshot.id,
        totals: snapshot.totals,
        issues: snapshot.issues,
        calibrationPlan,
      },
      storeRoot: env.storeDir,
      calibrateSpace: false,
      deleteUnregistered: false,
    });
    const saveCause = new Error('registry save failed');
    const save = vi.spyOn(registry, 'save').mockRejectedValueOnce(saveCause);
    const reload = vi.spyOn(registry, 'reload');
    vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (
        message.includes('数据修复 Registry 保存失败') ||
        message.includes('数据 Registry 保存失败后重新读取调用') ||
        message.includes('数据 Registry 保存失败后重新读取返回')
      ) {
        throw new Error('reload result logger failed');
      }
    });

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.stage).toBe('integrity-execution');
    expect(repairError.execution.integrity).toEqual({
      fixed: 0,
      failed: 1,
      protected: 0,
      registrySaved: false,
      stop: {
        phase: 'registry-save',
        operationStage: 'final-integrity-save',
        message: '数据修复 Registry 保存失败: registry save failed',
        registryState: 'reloaded',
      },
    });
    expect(repairError.execution.finalSpaceAuditCompleted).toBe(false);
    expect((repairError.cause as Error).cause).toBe(saveCause);
    expect(save).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(registry.getProject('project-stale')).toBeDefined();

    resetRegistry();
    const persisted = getRegistry();
    await persisted.load();
    expect(persisted.getProject('project-stale')).toBeDefined();
  });

  it('reports Registry reload as the stop phase when save and reload both fail', async () => {
    env = await createTestEnv();
    const missingProjectPath = path.join(env.projectDir, 'missing-project');
    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {
        'project-stale': {
          path: missingProjectPath,
          configPath: path.join(missingProjectPath, 'codepac-dep.json'),
          lastLinked: now,
          platforms: ['macOS'],
          dependencies: [],
        },
      },
      libraries: {},
      stores: {},
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const integrity = emptyIntegrity();
    integrity.invalidProjects = [{ hash: 'project-stale', path: missingProjectPath }];
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: integrity,
      currentIntegrity: integrity,
      storeRoot: env.storeDir,
      calibrateSpace: false,
      deleteUnregistered: false,
    });
    const saveCause = new Error('registry save failed');
    const reloadCause = new Error('registry reload failed');
    const save = vi.spyOn(registry, 'save').mockRejectedValueOnce(saveCause);
    const reload = vi.spyOn(registry, 'reload').mockRejectedValueOnce(reloadCause);

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.execution.integrity).toEqual({
      fixed: 0,
      failed: 1,
      protected: 0,
      registrySaved: false,
      stop: {
        phase: 'registry-reload',
        operationStage: 'final-integrity-save',
        message: '数据修复 Registry 保存失败，重新读取也失败: registry reload failed',
        registryState: 'uncertain',
      },
    });
    expect(repairError.message).toContain('重新读取也失败');
    expect(repairError.cause).toBeInstanceOf(Error);
    const integrityError = repairError.cause as Error;
    expect(integrityError.cause).toBeInstanceOf(Error);
    const recoveryError = integrityError.cause as Error;
    expect(recoveryError.message).toContain(reloadCause.message);
    expect(recoveryError.cause).toBeInstanceOf(Error);
    const reloadError = recoveryError.cause as Error;
    expect(reloadError.message).toBe(reloadCause.message);
    expect(reloadError.cause).toBe(saveCause);
    expect(save).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();

    resetRegistry();
    const persisted = getRegistry();
    await persisted.load();
    expect(persisted.getProject('project-stale')).toBeDefined();
  });

  it('keeps deleted link files separate when a pre-cleanup Registry batch save fails', async () => {
    env = await createTestEnv();
    const missingProjectPath = path.join(env.projectDir, 'missing-project');
    const danglingLinkPath = path.join(env.projectDir, '3rdparty', 'libA');
    const orphanPath = path.join(env.storeDir, 'libOrphan', 'commit-orphan', 'macOS');
    await fs.mkdir(path.dirname(danglingLinkPath), { recursive: true });
    await fs.symlink(path.join(env.storeDir, 'missing-target'), danglingLinkPath);
    await fs.mkdir(orphanPath, { recursive: true });
    await fs.writeFile(path.join(orphanPath, 'orphan.txt'), 'orphan');

    const now = '2026-08-06T00:00:00.000Z';
    const danglingDependency = {
      libName: 'libA',
      commit: 'commit-a',
      platform: 'macOS',
      linkedPath: '3rdparty/libA',
    };
    const registryData: Registry = {
      version: '1.0.0',
      projects: {
        'project-invalid': {
          path: missingProjectPath,
          configPath: path.join(missingProjectPath, 'codepac-dep.json'),
          lastLinked: now,
          platforms: ['macOS'],
          dependencies: [],
        },
        'project-dangling': {
          path: env.projectDir,
          configPath: path.join(env.projectDir, 'codepac-dep.json'),
          lastLinked: now,
          platforms: ['macOS'],
          dependencies: [danglingDependency],
        },
      },
      libraries: {},
      stores: {},
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const integrity = emptyIntegrity();
    integrity.invalidProjects = [{ hash: 'project-invalid', path: missingProjectPath }];
    integrity.danglingLinks = [
      {
        path: danglingLinkPath,
        projectHash: 'project-dangling',
        dep: danglingDependency,
      },
    ];
    integrity.orphanLibraries = [
      {
        libName: 'libOrphan',
        commit: 'commit-orphan',
        size: 6,
        path: path.dirname(orphanPath),
      },
    ];
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: integrity,
      currentIntegrity: integrity,
      storeRoot: env.storeDir,
      calibrateSpace: false,
      deleteUnregistered: false,
    });
    const save = vi
      .spyOn(registry, 'save')
      .mockRejectedValueOnce(new Error('registry save failed'));
    const reload = vi.spyOn(registry, 'reload');

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.execution.integrity).toEqual({
      fixed: 0,
      failed: 2,
      protected: 0,
      registrySaved: false,
      stop: {
        phase: 'registry-save',
        operationStage: 'before-orphan-cleanup',
        message: '数据修复 Registry 保存失败: registry save failed',
        registryState: 'reloaded',
      },
    });
    expect(save).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(registry.getProject('project-invalid')).toBeDefined();
    expect(registry.getProject('project-dangling')?.dependencies).toEqual([danglingDependency]);
    await expect(fs.lstat(danglingLinkPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(orphanPath)).resolves.toBeUndefined();
  });

  it('preserves an earlier cleanup and rolls back a stale-reference batch before corruption cleanup', async () => {
    env = await createTestEnv();
    const orphanPath = path.join(env.storeDir, 'libOrphan', 'commit-orphan', 'macOS');
    const registeredPath = path.join(env.storeDir, 'libA', 'commit-a', 'macOS');
    await fs.mkdir(orphanPath, { recursive: true });
    await fs.writeFile(path.join(orphanPath, 'orphan.txt'), 'orphan');
    await fs.mkdir(registeredPath, { recursive: true });
    await fs.writeFile(path.join(registeredPath, 'registered.txt'), 'registered');

    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {
        'project-a': {
          path: env.projectDir,
          configPath: path.join(env.projectDir, 'codepac-dep.json'),
          lastLinked: now,
          platforms: ['macOS'],
          dependencies: [],
        },
      },
      libraries: {
        'libA:commit-a': {
          libName: 'libA',
          commit: 'commit-a',
          branch: 'main',
          url: '',
          platforms: ['macOS'],
          size: 10,
          referencedBy: [],
          createdAt: now,
          lastAccess: now,
        },
      },
      stores: {
        'libA:commit-a:macOS': {
          libName: 'libA',
          commit: 'commit-a',
          platform: 'macOS',
          branch: 'main',
          url: '',
          size: 10,
          usedBy: ['project-a'],
          createdAt: now,
          lastAccess: now,
          integrityVersion: 2,
        },
      },
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const integrity = emptyIntegrity();
    integrity.orphanLibraries = [
      {
        libName: 'libOrphan',
        commit: 'commit-orphan',
        size: 6,
        path: path.dirname(orphanPath),
      },
    ];
    integrity.staleReferences = [
      {
        libKey: 'libA:commit-a',
        projectHash: 'project-a',
        projectPath: env.projectDir,
      },
    ];
    integrity.corruptedStores = [
      {
        libName: 'libA',
        commit: 'commit-a',
        platform: 'macOS',
        reason: 'size mismatch',
        expected: { size: 20 },
        actual: { fileCount: 1, size: 10 },
      },
    ];
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: integrity,
      currentIntegrity: integrity,
      storeRoot: env.storeDir,
      calibrateSpace: false,
      deleteUnregistered: false,
    });
    const originalSave = registry.save.bind(registry);
    const save = vi
      .spyOn(registry, 'save')
      .mockImplementationOnce(() => originalSave())
      .mockRejectedValueOnce(new Error('registry save failed'));

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.execution.integrity).toEqual({
      fixed: 1,
      failed: 1,
      protected: 0,
      registrySaved: false,
      stop: {
        phase: 'registry-save',
        operationStage: 'before-corrupted-platform',
        message: '数据修复 Registry 保存失败: registry save failed',
        registryState: 'reloaded',
      },
    });
    expect(save).toHaveBeenCalledTimes(2);
    await expect(fs.access(orphanPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(registeredPath)).resolves.toBeUndefined();
    expect(registry.getStore('libA:commit-a:macOS')?.usedBy).toContain('project-a');
  });

  it('persists stale-reference repair for an availability-only Library record', async () => {
    env = await createTestEnv();
    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: {
        'libUnavailable:commit-a': {
          libName: 'libUnavailable',
          commit: 'commit-a',
          branch: 'main',
          url: '',
          platforms: [],
          size: 0,
          referencedBy: ['missing-project'],
          createdAt: now,
          lastAccess: now,
        },
      },
      stores: {},
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const integrity = emptyIntegrity();
    integrity.staleReferences = [
      {
        libKey: 'libUnavailable:commit-a',
        projectHash: 'missing-project',
        projectPath: '(项目已删除)',
      },
    ];
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: integrity,
      currentIntegrity: integrity,
      storeRoot: env.storeDir,
      calibrateSpace: false,
      deleteUnregistered: false,
    });
    const save = vi.spyOn(registry, 'save');

    const result = await executeConfirmedRepairPlan(confirmed);

    expect(result.integrity).toEqual({ fixed: 1, failed: 0, protected: 0 });
    expect(save).toHaveBeenCalledOnce();
    expect(registry.getLibraryReferences('libUnavailable:commit-a')).toEqual([]);

    resetRegistry();
    const persisted = getRegistry();
    await persisted.load();
    expect(persisted.getLibraryReferences('libUnavailable:commit-a')).toEqual([]);
  });

  it('reloads an availability-only stale reference when its Registry save fails', async () => {
    env = await createTestEnv();
    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: {
        'libUnavailable:commit-a': {
          libName: 'libUnavailable',
          commit: 'commit-a',
          branch: 'main',
          url: '',
          platforms: [],
          size: 0,
          referencedBy: ['missing-project'],
          createdAt: now,
          lastAccess: now,
        },
      },
      stores: {},
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const integrity = emptyIntegrity();
    integrity.staleReferences = [
      {
        libKey: 'libUnavailable:commit-a',
        projectHash: 'missing-project',
        projectPath: '(项目已删除)',
      },
    ];
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: integrity,
      currentIntegrity: integrity,
      storeRoot: env.storeDir,
      calibrateSpace: false,
      deleteUnregistered: false,
    });
    const save = vi
      .spyOn(registry, 'save')
      .mockRejectedValueOnce(new Error('registry save failed'));
    const reload = vi.spyOn(registry, 'reload');

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.execution.integrity).toMatchObject({
      fixed: 0,
      failed: 1,
      protected: 0,
      registrySaved: false,
      stop: {
        phase: 'registry-save',
        operationStage: 'final-integrity-save',
        registryState: 'reloaded',
      },
    });
    expect(save).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(registry.getLibraryReferences('libUnavailable:commit-a')).toEqual(['missing-project']);

    resetRegistry();
    const persisted = getRegistry();
    await persisted.load();
    expect(persisted.getLibraryReferences('libUnavailable:commit-a')).toEqual(['missing-project']);
  });

  it('keeps one committed Registry result while returning presentation events', async () => {
    env = await createTestEnv();
    const now = '2026-08-06T00:00:00.000Z';
    const registryData: Registry = {
      version: '1.0.0',
      projects: {},
      libraries: {
        'libUnavailable:commit-a': {
          libName: 'libUnavailable',
          commit: 'commit-a',
          branch: 'main',
          url: '',
          platforms: [],
          size: 0,
          referencedBy: ['missing-project'],
          createdAt: now,
          lastAccess: now,
        },
      },
      stores: {},
    };
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registryData, null, 2)
    );

    resetRegistry();
    const registry = getRegistry();
    await registry.load();
    const integrity = emptyIntegrity();
    integrity.staleReferences = [
      {
        libKey: 'libUnavailable:commit-a',
        projectHash: 'missing-project',
        projectPath: '(项目已删除)',
      },
    ];
    const confirmed = createConfirmedRepairPlan({
      selectedIntegrity: integrity,
      currentIntegrity: integrity,
      storeRoot: env.storeDir,
      calibrateSpace: false,
      deleteUnregistered: false,
    });
    const save = vi.spyOn(registry, 'save');
    const reload = vi.spyOn(registry, 'reload');
    vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (message.includes('数据 Registry 待保存批次增加')) {
        throw new Error('queue logger failed');
      }
    });
    const successLog = vi.spyOn(logger, 'success');
    const presentation: Array<{
      level: 'info' | 'success' | 'warn' | 'error' | 'blank' | 'separator';
      message?: string;
    }> = [];

    const result = await executeConfirmedRepairPlan(confirmed, {}, presentation);

    expect(result.integrity).toEqual({ fixed: 1, failed: 0, protected: 0 });
    expect(save).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(successLog).not.toHaveBeenCalled();
    expect(presentation).toContainEqual(
      expect.objectContaining({
        level: 'success',
        message: '[ok] 移除引用: libUnavailable:commit-a <- (项目已删除)',
      })
    );
    expect(registry.getLibraryReferences('libUnavailable:commit-a')).toEqual([]);

    resetRegistry();
    const persisted = getRegistry();
    await persisted.load();
    expect(persisted.getLibraryReferences('libUnavailable:commit-a')).toEqual([]);
  });

  it('stops data repair and reloads Registry when a cleanup group save fails', async () => {
    env = await createTestEnv();
    const targets = [
      { libName: 'libA', commit: 'commit-a', platform: 'macOS' },
      { libName: 'libB', commit: 'commit-b', platform: 'wasm' },
    ];
    const { registry, confirmed } = await prepareCorruptedStoreRepair(env, targets);
    const save = vi.spyOn(registry, 'save').mockRejectedValueOnce(new Error('group save failed'));
    const reload = vi.spyOn(registry, 'reload');
    vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (
        message.includes('数据清理结构化中断') ||
        message.includes('数据清理中断后 Registry 重新读取返回') ||
        message.includes('数据执行停止')
      ) {
        throw new Error('cleanup reload result logger failed');
      }
    });

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.stage).toBe('integrity-execution');
    expect(repairError.execution.integrity).toEqual({
      fixed: 0,
      failed: 1,
      protected: 0,
      cleanupInterruptions: 1,
      stop: {
        phase: 'cleanup-execution',
        operationStage: 'corrupted-platform:group-execution',
        message: '数据清理中断: group save failed',
        registryState: 'reloaded',
      },
    });
    expect(repairError.execution.finalSpaceAuditCompleted).toBe(false);
    expect(repairError.cause).toBeInstanceOf(Error);
    const integrityStopError = repairError.cause as Error;
    expect(integrityStopError.cause).toBeInstanceOf(Error);
    const cleanupError = integrityStopError.cause as Error & {
      execution: { journalRetained: boolean; interruption: { stage: string } };
    };
    expect(cleanupError.name).toBe('CleanupExecutionError');
    expect(cleanupError.execution.journalRetained).toBe(true);
    expect(cleanupError.execution.interruption.stage).toBe('group-execution');
    expect(cleanupError.cause).toBeInstanceOf(Error);
    expect((cleanupError.cause as Error).message).toBe('group save failed');
    expect(save).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(registry.getStore('libA:commit-a:macOS')).toBeDefined();
    expect(registry.getStore('libB:commit-b:wasm')).toBeDefined();
    await expect(
      fs.access(path.join(env.storeDir, 'libA', 'commit-a', 'macOS'))
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.access(path.join(env.storeDir, 'libB', 'commit-b', 'wasm'))
    ).resolves.toBeUndefined();

    resetRegistry();
    const persisted = getRegistry();
    await persisted.load();
    expect(persisted.getStore('libA:commit-a:macOS')).toBeDefined();
    expect(persisted.getStore('libB:commit-b:wasm')).toBeDefined();
  });

  it('preserves a successful cleanup group when a later interruption reload fails', async () => {
    env = await createTestEnv();
    const targets = [
      { libName: 'libA', commit: 'commit-a', platform: 'macOS' },
      { libName: 'libB', commit: 'commit-b', platform: 'wasm' },
    ];
    const { registry, confirmed } = await prepareCorruptedStoreRepair(env, targets);
    const originalSave = registry.save.bind(registry);
    const save = vi
      .spyOn(registry, 'save')
      .mockImplementationOnce(() => originalSave())
      .mockRejectedValueOnce(new Error('second group save failed'));
    const reload = vi
      .spyOn(registry, 'reload')
      .mockRejectedValueOnce(new Error('cleanup reload failed'));

    const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(RepairExecutionError);
    const repairError = thrown as RepairExecutionError;
    expect(repairError.stage).toBe('integrity-execution');
    expect(repairError.execution.integrity).toEqual({
      fixed: 1,
      failed: 1,
      protected: 0,
      cleanupInterruptions: 1,
      stop: {
        phase: 'cleanup-reload',
        operationStage: 'corrupted-platform:group-execution',
        message:
          '数据清理中断后 Registry 状态无法确认: Registry 保存失败且重新读取失败: ' +
          'save=second group save failed; reload=cleanup reload failed',
        registryState: 'uncertain',
      },
    });
    expect(repairError.message).toContain('重新读取失败');
    expect(repairError.execution.finalSpaceAuditCompleted).toBe(false);
    expect(repairError.cause).toBeInstanceOf(Error);
    const integrityError = repairError.cause as Error;
    expect(integrityError.cause).toBeInstanceOf(Error);
    const recoveryError = integrityError.cause as Error;
    expect(recoveryError.message).toContain('cleanup reload failed');
    expect(recoveryError).toBeInstanceOf(CleanupExecutionError);
    expect(recoveryError.cause).toBeInstanceOf(Error);
    const synchronizationError = recoveryError.cause as Error & {
      saveError: Error;
      reloadError: Error;
    };
    expect(synchronizationError.name).toBe('CleanupRegistrySynchronizationError');
    expect(synchronizationError.saveError.message).toBe('second group save failed');
    expect(synchronizationError.reloadError.message).toBe('cleanup reload failed');
    expect(synchronizationError.cause).toBe(synchronizationError.saveError);
    expect(save).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();
    await expect(
      fs.access(path.join(env.storeDir, 'libA', 'commit-a', 'macOS'))
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.access(path.join(env.storeDir, 'libB', 'commit-b', 'wasm'))
    ).rejects.toMatchObject({ code: 'ENOENT' });

    resetRegistry();
    const persisted = getRegistry();
    await persisted.load();
    expect(persisted.getStore('libA:commit-a:macOS')).toBeUndefined();
    expect(persisted.getStore('libB:commit-b:wasm')).toBeDefined();
  });

  it.each([
    { failure: 'group-journal' as const, expectedStage: 'group-journal' },
    { failure: 'complete-journal' as const, expectedStage: 'complete-journal' },
  ])(
    'propagates a real $failure failure through cleanup, calibration, and repair execution',
    async ({ failure, expectedStage }) => {
      env = await createTestEnv();
      const commitRoot = path.join(env.storeDir, 'libA', 'commit-a');
      for (const platform of ['macOS', 'android']) {
        const platformPath = path.join(commitRoot, platform);
        await fs.mkdir(platformPath, { recursive: true });
        await fs.writeFile(path.join(platformPath, `${platform}.txt`), platform);
      }

      const now = '2026-08-06T00:00:00.000Z';
      const registryData: Registry = {
        version: '1.0.0',
        projects: {},
        libraries: {
          'libA:commit-a': {
            libName: 'libA',
            commit: 'commit-a',
            branch: 'main',
            url: '',
            platforms: ['macOS'],
            size: 1,
            referencedBy: [],
            createdAt: now,
            lastAccess: now,
          },
        },
        stores: {
          'libA:commit-a:macOS': {
            libName: 'libA',
            commit: 'commit-a',
            platform: 'macOS',
            branch: 'main',
            url: '',
            size: 1,
            integrityVersion: 2,
            fileCount: 1,
            nodeCount: 1,
            contentHash: 'macOS-hash',
            usedBy: [],
            createdAt: now,
            lastAccess: now,
          },
        },
      };
      await fs.writeFile(
        path.join(env.homeDir, 'registry.json'),
        JSON.stringify(registryData, null, 2)
      );

      resetRegistry();
      const registry = getRegistry();
      await registry.load();
      const service = new SpaceService(registry, env.storeDir);
      const snapshot = await service.buildSnapshot('audit');
      const calibrationPlan = service.buildCalibrationPlan(snapshot);
      expect(calibrationPlan.unregistered.deletableCount).toBe(1);
      const integrity = emptyIntegrity();
      const confirmed = createConfirmedRepairPlan({
        selectedIntegrity: integrity,
        currentIntegrity: integrity,
        sourceSpace: {
          snapshotId: snapshot.id,
          totals: snapshot.totals,
          issues: snapshot.issues,
          calibrationPlan,
        },
        currentSnapshot: snapshot,
        currentSpacePlan: calibrationPlan,
        storeRoot: env.storeDir,
        calibrateSpace: true,
        deleteUnregistered: true,
      });

      if (failure === 'complete-journal') {
        vi.spyOn(CleanupJournal.prototype, 'complete').mockImplementationOnce(async () => {
          vi.spyOn(fs, 'readdir').mockRejectedValueOnce(
            new Error('interrupted snapshot failed')
          );
          throw new Error('journal complete failed');
        });
      } else {
        const updateGroup = CleanupJournal.prototype.updateGroup;
        vi.spyOn(CleanupJournal.prototype, 'updateGroup').mockImplementation(
          function (index, state, message) {
            if (state === 'registrySaved') {
              vi.spyOn(fs, 'readdir').mockRejectedValueOnce(
                new Error('interrupted snapshot failed')
              );
              return Promise.reject(new Error('journal update failed'));
            }
            return updateGroup.call(this, index, state, message);
          }
        );
      }

      vi.spyOn(logger, 'debug').mockImplementation((message) => {
        if (
          message.includes('校准异常后快照失败') ||
          message.includes('校准执行中断') ||
          message.includes('空间执行停止后续阶段')
        ) {
          throw new Error('interruption result logger failed');
        }
      });

      const thrown = await executeConfirmedRepairPlan(confirmed).catch((err: unknown) => err);

      expect(thrown).toBeInstanceOf(RepairExecutionError);
      const repairError = thrown as RepairExecutionError;
      expect(repairError.stage).toBe('space-execution');
      expect(repairError.execution.space?.calibration.cleanup?.succeeded).toHaveLength(1);
      expect(repairError.execution.space?.calibration.cleanup?.failed).toHaveLength(0);
      expect(repairError.execution.space?.calibration.cleanupInterruption?.stage).toBe(
        expectedStage
      );
      expect(repairError.execution.space?.calibration.journalRetained).toBe(true);
      expect(repairError.execution.integrityExecuted).toBe(false);
      expect(repairError.execution.finalSpaceAuditCompleted).toBe(false);
      expect(repairError.cause).toBeInstanceOf(Error);
      const calibrationError = repairError.cause as Error;
      expect(calibrationError.name).toBe('CalibrationExecutionError');
      expect(calibrationError.cause).toBeInstanceOf(Error);
      const cleanupError = calibrationError.cause as Error;
      expect(cleanupError.name).toBe('CleanupExecutionError');
      expect(cleanupError.cause).toBeInstanceOf(Error);
      expect((cleanupError.cause as Error).message).toBe(
        failure === 'complete-journal' ? 'journal complete failed' : 'journal update failed'
      );
      await expect(fs.access(path.join(commitRoot, 'android'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  );
});
