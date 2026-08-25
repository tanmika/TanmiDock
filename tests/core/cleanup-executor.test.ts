import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import {
  CleanupExecutionError,
  CleanupExecutor,
  CleanupStoreOwnershipError,
} from '../../src/core/space/cleanup-executor.js';
import { CleanupJournal } from '../../src/core/space/cleanup-journal.js';
import { createSpaceAmount } from '../../src/core/space/types.js';
import type { CleanupPlan } from '../../src/core/space/types.js';
import * as logger from '../../src/utils/logger.js';

interface FakeRegistryState {
  stores: Set<string>;
  usedBy: Map<string, string[]>;
  projects: Set<string>;
  integrityVersions: Map<string, number | undefined>;
  libraries: Set<string>;
  save: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
  reconcile: ReturnType<typeof vi.fn>;
}

const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-cleanup-executor-'));
  roots.push(root);
  return root;
}

function createRegistry(
  storeKey: string,
  libraryKey: string,
  integrityVersion?: number,
  usedBy: string[] = []
): {
  registry: RegistryManager;
  state: FakeRegistryState;
} {
  let persistedStores = new Set([storeKey]);
  let persistedLibraries = new Set([libraryKey]);
  const save = vi.fn(async () => {
    persistedStores = new Set(state.stores);
    persistedLibraries = new Set(state.libraries);
  });
  const reload = vi.fn(async () => {
    state.stores = new Set(persistedStores);
    state.libraries = new Set(persistedLibraries);
  });
  const state: FakeRegistryState = {
    stores: new Set([storeKey]),
    usedBy: new Map([[storeKey, [...usedBy]]]),
    projects: new Set(usedBy),
    integrityVersions: new Map([[storeKey, integrityVersion]]),
    libraries: new Set([libraryKey]),
    save,
    reload,
    reconcile: vi.fn(),
  };
  const registry = {
    getStore: (key: string) =>
      state.stores.has(key)
        ? {
            libName: 'mylib',
            commit: 'abc123',
            platform: key.slice(key.lastIndexOf(':') + 1),
            integrityVersion: state.integrityVersions.get(key),
            usedBy: state.usedBy.get(key) ?? [],
          }
        : undefined,
    getLibraryStoreKeys: (libName: string, commit: string) =>
      [...state.stores].filter((key) => key.startsWith(`${libName}:${commit}:`)),
    listProjects: () =>
      [...state.projects].map((projectPath) => ({
        path: projectPath,
        configPath: 'codepac-dep.json',
        lastLinked: new Date(0).toISOString(),
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'mylib',
            commit: 'abc123',
            platform: 'macOS',
            linkedPath: '3rdparty/mylib',
          },
        ],
      })),
    removeStore: (key: string) => state.stores.delete(key),
    getLibrary: (key: string) => (state.libraries.has(key) ? {} : undefined),
    getLibraryKey: (libName: string, commit: string) => `${libName}:${commit}`,
    reconcileLibraryFromStores: state.reconcile,
    removeLibrary: (key: string) => state.libraries.delete(key),
    save: state.save,
    reload: state.reload,
  } as unknown as RegistryManager;
  return { registry, state };
}

function createPlan(
  storePath: string,
  targetPath: string,
  storeKey: string,
  libraryKey: string
): CleanupPlan {
  return {
    id: `plan-${Date.now()}-${Math.random()}`,
    storePath,
    reason: 'repair',
    allowUnknownIntegrityVersion: false,
    createdAt: Date.now(),
    expectedRelease: createSpaceAmount(4096, 'allocated', 'exact'),
    warnings: [],
    groups: [
      {
        id: { libName: 'mylib', commit: 'abc123' },
        deleteKind: 'commit',
        targetPath,
        storeKeys: [storeKey],
        libraryKey,
        expectedRelease: createSpaceAmount(4096, 'allocated', 'exact'),
        requireUnreferenced: true,
        preconditions: [
          { kind: 'inside-store', description: '目标必须位于 Store 内' },
          { kind: 'unreferenced', description: '目标必须保持无引用' },
        ],
      },
    ],
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('CleanupExecutor', () => {
  it('清理日志属于其他 Store 且仍有未完成组时在写入前停止', async () => {
    const root = await createRoot();
    const recordedStorePath = path.join(root, 'recorded-store');
    const currentStorePath = path.join(root, 'current-store');
    const targetPath = path.join(recordedStorePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.mkdir(currentStorePath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const plan = createPlan(recordedStorePath, targetPath, storeKey, libraryKey);
    await new CleanupExecutor(registry, recordedStorePath, { journalDir }).prepare(plan);

    const thrown = await new CleanupExecutor(
      registry,
      currentStorePath,
      { journalDir }
    ).recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupStoreOwnershipError);
    expect((thrown as CleanupStoreOwnershipError).ownership).toEqual({
      planId: plan.id,
      recordedStorePath,
      currentStorePath,
      groups: [{ index: 0, state: 'prepared', targetPath }],
    });
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('清理日志属于其他 Store 且全部组已终止时只结束日志', async () => {
    const root = await createRoot();
    const recordedStorePath = path.join(root, 'recorded-store');
    const currentStorePath = path.join(root, 'current-store');
    const targetPath = path.join(recordedStorePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(recordedStorePath, { recursive: true });
    await fs.mkdir(currentStorePath, { recursive: true });
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const plan = createPlan(recordedStorePath, targetPath, storeKey, libraryKey);
    const prepared = await new CleanupExecutor(
      registry,
      recordedStorePath,
      { journalDir }
    ).prepare(plan);
    await prepared.journal.updateGroup(0, 'failed', '历史操作已经终止');

    await expect(new CleanupExecutor(
      registry,
      currentStorePath,
      { journalDir }
    ).recoverPending()).resolves.toBe(0);

    expect(state.save).not.toHaveBeenCalled();
    expect(await fs.readdir(journalDir).catch(() => [])).toEqual([]);
  });

  it('整份计划预检返回第二个失败组的真实编号', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const macPath = path.join(storePath, 'mylib', 'abc123', 'macOS');
    const wasmPath = path.join(storePath, 'mylib', 'abc123', 'wasm');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(macPath, { recursive: true });
    await fs.mkdir(wasmPath, { recursive: true });
    await fs.writeFile(path.join(macPath, 'content.bin'), 'mac');
    await fs.writeFile(path.join(wasmPath, 'content.bin'), 'wasm');
    const macKey = 'mylib:abc123:macOS';
    const wasmKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(macKey, libraryKey);
    state.stores.add(wasmKey);
    state.usedBy.set(wasmKey, []);
    state.integrityVersions.set(wasmKey, undefined);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, macPath, macKey, libraryKey);
    plan.groups = [
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'macOS',
        targetPath: macPath,
        libraryKey: undefined,
      },
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'wasm',
        targetPath: wasmPath,
        storeKeys: [wasmKey],
        libraryKey: undefined,
      },
    ];
    const validationFailure = new Error('second group validation failed');
    const executionOptions = {
      validateGroup: vi.fn(async (group: CleanupPlan['groups'][number]) => {
        if (group.platform === 'wasm') throw validationFailure;
      }),
    };
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    const result = await executor.execute(plan, executionOptions);

    expect(result).toMatchObject({
      status: 'failed',
      succeeded: [],
      failed: [{ platform: 'wasm', state: 'prepared' }],
    });
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('index=1'));
    await expect(fs.access(macPath)).resolves.toBeUndefined();
    await expect(fs.access(wasmPath)).resolves.toBeUndefined();
    expect(state.save).not.toHaveBeenCalled();

    const prepared = await executor.prepare(plan);
    const thrown = await executor
      .executePrepared(prepared, executionOptions)
      .catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    expect((thrown as CleanupExecutionError).cause).toBe(validationFailure);
    expect((thrown as CleanupExecutionError).execution.interruption).toMatchObject({
      stage: 'group-execution',
      state: 'prepared',
      groupIndex: 1,
    });
    expect((thrown as CleanupExecutionError).execution.result.failed).toEqual([
      expect.objectContaining({ platform: 'wasm', state: 'prepared' }),
    ]);
    expect(errorLog).toHaveBeenLastCalledWith(expect.stringContaining('index=1'));
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('延期计划预检失败时保留全部目标并结束已确认无法执行的日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.reason = 'reset';
    const prepared = await executor.prepare(plan, {
      deferredUntilProjectReferencesRemoved: true,
    });
    const validationFailure = new Error('target remains referenced');

    const result = await executor.executePrepared(prepared, {
      validateGroup: async () => {
        throw validationFailure;
      },
    });

    expect(result).toMatchObject({
      status: 'failed',
      succeeded: [],
      failed: [{ state: 'prepared', message: validationFailure.message }],
    });
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(state.save).not.toHaveBeenCalled();
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('保留 prepared 组的日志更新失败时保留原始异常和累计恢复进度', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const commitPath = path.join(storePath, 'mylib', 'abc123');
    const macPath = path.join(commitPath, 'macOS');
    const wasmPath = path.join(commitPath, 'wasm');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(wasmPath, { recursive: true });
    await fs.writeFile(path.join(wasmPath, 'content.bin'), 'wasm');
    const macKey = 'mylib:abc123:macOS';
    const wasmKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(macKey, libraryKey);
    state.stores.add(wasmKey);
    state.usedBy.set(macKey, []);
    state.usedBy.set(wasmKey, ['project-a']);
    state.projects.add('project-a');
    state.integrityVersions.set(wasmKey, undefined);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const completedPlan = createPlan(storePath, macPath, macKey, libraryKey);
    completedPlan.id = 'a-recovered-plan';
    completedPlan.groups[0] = {
      ...completedPlan.groups[0],
      deleteKind: 'platform',
      platform: 'macOS',
      targetPath: macPath,
      libraryKey: undefined,
    };
    const completedPrepared = await executor.prepare(completedPlan);
    await completedPrepared.journal.updateGroup(0, 'deleting');
    await completedPrepared.journal.updateGroup(0, 'filesRemoved');

    const preservedPlan = createPlan(storePath, wasmPath, wasmKey, libraryKey);
    preservedPlan.id = 'b-preserved-plan';
    preservedPlan.reason = 'reset';
    preservedPlan.groups[0] = {
      ...preservedPlan.groups[0],
      deleteKind: 'platform',
      platform: 'wasm',
      targetPath: wasmPath,
      storeKeys: [wasmKey],
      libraryKey: undefined,
    };
    await executor.prepare(preservedPlan, { deferredUntilProjectReferencesRemoved: true });
    const updateGroup = CleanupJournal.prototype.updateGroup;
    const journalFailure = new Error('preserved group journal update failed');
    vi.spyOn(CleanupJournal.prototype, 'updateGroup').mockImplementation(
      async function (index, next, message) {
        if (this.getData().planId === preservedPlan.id && next === 'failed') {
          throw journalFailure;
        }
        return updateGroup.call(this, index, next, message);
      }
    );

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.cause).toBe(journalFailure);
    expect(cleanupError.execution).toMatchObject({
      registryState: 'committed',
      journalRetained: true,
      interruption: {
        stage: 'recovery-journal',
        state: 'prepared',
        groupIndex: 0,
        message: journalFailure.message,
      },
      recovery: {
        recoveredGroups: 1,
        completedPlanIds: [completedPlan.id],
      },
      result: {
        status: 'failed',
        succeeded: [],
        failed: [
          {
            id: { libName: 'mylib', commit: 'abc123' },
            platform: 'wasm',
            state: 'prepared',
            message: journalFailure.message,
          },
        ],
      },
    });
    expect(state.stores.has(macKey)).toBe(false);
    expect(state.stores.has(wasmKey)).toBe(true);
    await expect(fs.access(wasmPath)).resolves.toBeUndefined();
    expect(await fs.readdir(journalDir)).toEqual([`${preservedPlan.id}.json`]);
  });

  it('Registry 保存成功后结果日志持续异常仍完成清理且不重复保存', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (
        message.includes('清理执行开始') ||
        message.includes('清理组状态') ||
        message.includes('文件删除返回') ||
        message.includes('注册更新准备') ||
        message.includes('注册保存完成') ||
        message.includes('清理执行完成')
      ) {
        throw new Error('debug logger failed');
      }
    });
    vi.spyOn(logger, 'info').mockImplementation(() => {
      throw new Error('info logger failed');
    });

    const result = await executor.execute(plan);

    expect(result.status).toBe('completed');
    expect(result.succeeded).toHaveLength(1);
    expect(result.failed).toHaveLength(0);
    expect(state.save).toHaveBeenCalledOnce();
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.libraries.has(libraryKey)).toBe(false);
    await expect(fs.access(targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('删除条件复核的结果日志异常不改变未知版本授权、测量和 Registry-only 判断', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const first = createRegistry(storeKey, libraryKey, 99);
    const firstExecutor = new CleanupExecutor(first.registry, storePath, { journalDir });
    const resetPlan = createPlan(storePath, targetPath, storeKey, libraryKey);
    resetPlan.reason = 'reset';
    resetPlan.allowUnknownIntegrityVersion = true;
    vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (
        message.includes('reset 显式覆盖未知完整性保护') ||
        message.includes('删除前目标复核') ||
        message.includes('Registry-only 目标复核')
      ) {
        throw new Error('validation result logger failed');
      }
    });

    await expect(firstExecutor.execute(resetPlan)).resolves.toMatchObject({ status: 'completed' });

    const registryOnlyKey = 'mylib:abc123:wasm';
    const second = createRegistry(registryOnlyKey, libraryKey);
    const registryOnlyPlan = createPlan(
      storePath,
      path.join(storePath, 'mylib', 'abc123', 'wasm'),
      registryOnlyKey,
      libraryKey
    );
    registryOnlyPlan.expectedRelease = createSpaceAmount(0, 'allocated', 'exact');
    registryOnlyPlan.groups[0] = {
      ...registryOnlyPlan.groups[0],
      deleteKind: 'registry-only',
      platform: 'wasm',
      targetPath: undefined,
      expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
    };
    const secondExecutor = new CleanupExecutor(second.registry, storePath, { journalDir });

    await expect(secondExecutor.execute(registryOnlyPlan)).resolves.toMatchObject({
      status: 'completed',
    });
    expect(second.state.stores.has(registryOnlyKey)).toBe(false);
  });

  it('准备、取消和恢复期间的结果日志异常不改变持久状态与返回结果', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey, undefined, ['project-a']);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (
        message.includes('清理计划已持久化') ||
        message.includes('未执行清理计划已取消') ||
        message.includes('清理恢复扫描完成') ||
        message.includes('清理恢复开始') ||
        message.includes('清理恢复确认项目提交') ||
        message.includes('清理恢复继续删除') ||
        message.includes('清理恢复删除返回') ||
        message.includes('清理恢复状态推进') ||
        message.includes('清理日志删除开始') ||
        message.includes('清理日志删除完成')
      ) {
        throw new Error('cleanup lifecycle debug failed');
      }
    });
    vi.spyOn(logger, 'info').mockImplementation(() => {
      throw new Error('cleanup lifecycle info failed');
    });

    const cancelled = await executor.prepare(
      createPlan(storePath, targetPath, storeKey, libraryKey)
    );
    await expect(executor.discardPrepared(cancelled)).resolves.toBeUndefined();
    expect(await fs.readdir(journalDir)).toEqual([]);

    const recoveryPlan = createPlan(storePath, targetPath, storeKey, libraryKey);
    recoveryPlan.reason = 'reset';
    await executor.prepare(recoveryPlan, { deferredUntilProjectReferencesRemoved: true });
    state.projects.clear();
    state.usedBy.set(storeKey, []);

    await expect(executor.recoverPending()).resolves.toBe(1);
    await expect(fs.access(targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.libraries.has(libraryKey)).toBe(false);
    expect(state.save).toHaveBeenCalledOnce();
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('执行旧计划前发现未知完整性版本时保留整个库版本', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey, 99);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const result = await executor.execute(createPlan(storePath, targetPath, storeKey, libraryKey));

    expect(result.status).toBe('failed');
    expect(result.failed[0].message).toContain('未知完整性版本');
    expect(result.failed[0].state).toBe('prepared');
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
  });

  it('reset 计划明确删除未知完整性版本', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey, 99);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.reason = 'reset';
    plan.allowUnknownIntegrityVersion = true;

    const result = await executor.execute(plan);

    expect(result.status).toBe('completed');
    await expect(fs.access(targetPath)).rejects.toThrow();
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.libraries.has(libraryKey)).toBe(false);
    expect(state.save).toHaveBeenCalledOnce();
  });

  it('只有 reset 原因但缺少明确授权时保留未知完整性版本', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey, 99);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.reason = 'reset';

    const result = await executor.execute(plan);

    expect(result.status).toBe('failed');
    expect(result.failed[0].message).toContain('未知完整性版本');
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
  });

  it('删除文件后同步移除注册记录并返回实际计划容量', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const result = await executor.execute(createPlan(storePath, targetPath, storeKey, libraryKey));

    await expect(fs.access(targetPath)).rejects.toThrow();
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.libraries.has(libraryKey)).toBe(false);
    expect(state.save).toHaveBeenCalledOnce();
    expect(result.status).toBe('completed');
    expect(result.released.bytes).toBe(4096);
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('项目提交后从预先持久化的计划恢复 Store 清理', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey, undefined, ['project-a']);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.reason = 'reset';

    await executor.prepare(plan, { deferredUntilProjectReferencesRemoved: true });
    state.projects.clear();
    state.usedBy.set(storeKey, []);
    const recovered = await executor.recoverPending();

    expect(recovered).toBe(1);
    await expect(fs.access(targetPath)).rejects.toThrow();
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.libraries.has(libraryKey)).toBe(false);
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('恢复数量只包含本次调用实际补齐的组', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journalDir = path.join(root, 'journals');
    const firstKey = 'mylib:abc123:macOS';
    const secondKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const firstPath = path.join(storePath, 'mylib', 'abc123', 'macOS');
    const secondPath = path.join(storePath, 'mylib', 'abc123', 'wasm');
    const { registry, state } = createRegistry(secondKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, firstPath, firstKey, libraryKey);
    plan.groups = [
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'macOS',
        libraryKey: undefined,
        expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
      },
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'wasm',
        targetPath: secondPath,
        storeKeys: [secondKey],
        libraryKey: undefined,
        expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
      },
    ];
    plan.expectedRelease = createSpaceAmount(0, 'allocated', 'exact');
    const prepared = await executor.prepare(plan);
    await prepared.journal.updateGroup(0, 'deleting');
    await prepared.journal.updateGroup(0, 'filesRemoved');
    await prepared.journal.updateGroup(0, 'registrySaved');
    await prepared.journal.updateGroup(1, 'deleting');
    await prepared.journal.updateGroup(1, 'filesRemoved');

    const recovered = await executor.recoverPending();

    expect(recovered).toBe(1);
    expect(state.stores.has(secondKey)).toBe(false);
    expect(state.save).toHaveBeenCalledOnce();
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('项目事务未提交时取消预先持久化的 Store 清理', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey, undefined, ['project-a']);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.reason = 'reset';

    await executor.prepare(plan, {
      deferredUntilProjectReferencesRemoved: true,
    });
    const recovered = await executor.recoverPending();

    expect(recovered).toBe(0);
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('拒绝执行与持久日志内容不同的清理计划', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const otherTarget = path.join(storePath, 'mylib', 'other');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.mkdir(otherTarget, { recursive: true });
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const prepared = await executor.prepare(
      createPlan(storePath, targetPath, storeKey, libraryKey)
    );
    const changedPlan = structuredClone(prepared.plan);
    changedPlan.groups[0].targetPath = otherTarget;

    await expect(
      executor.executePrepared({ plan: changedPlan, journal: prepared.journal })
    ).rejects.toThrow('清理计划与持久日志不一致');

    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    await expect(fs.access(otherTarget)).resolves.toBeUndefined();
    expect(state.stores.has(storeKey)).toBe(true);
  });

  it.each([
    [
      'deleteKind',
      (plan: CleanupPlan) => {
        plan.groups[0].deleteKind = 'platform';
      },
    ],
    [
      'requireUnreferenced',
      (plan: CleanupPlan) => {
        plan.groups[0].requireUnreferenced = false;
      },
    ],
    [
      'expectedRelease',
      (plan: CleanupPlan) => {
        plan.groups[0].expectedRelease.bytes += 1;
      },
    ],
  ] as const)('拒绝执行删除条件变更的已持久计划: %s', async (_field, mutate) => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const prepared = await executor.prepare(
      createPlan(storePath, targetPath, storeKey, libraryKey)
    );
    const changedPlan = structuredClone(prepared.plan);
    mutate(changedPlan);

    await expect(
      executor.executePrepared({ plan: changedPlan, journal: prepared.journal })
    ).rejects.toThrow('清理计划与持久日志不一致');

    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
  });

  it('删除部分平台后协调剩余库级登记', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123', 'macOS');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    state.stores.add('mylib:abc123:iOS');
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.groups[0].deleteKind = 'platform';
    plan.groups[0].platform = 'macOS';
    delete plan.groups[0].libraryKey;
    state.reconcile.mockReturnValue({ platforms: ['iOS'], size: 2048 });
    const debugLog = vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (message.includes('清理后库级登记协调')) {
        throw new Error('reconcile result logger failed');
      }
    });

    const result = await new CleanupExecutor(registry, storePath, { journalDir }).execute(plan);

    expect(result.status).toBe('completed');
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.stores.has('mylib:abc123:iOS')).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.reconcile).toHaveBeenCalledOnce();
    expect(state.save).toHaveBeenCalledOnce();
    expect(debugLog).toHaveBeenCalledWith(expect.stringContaining('platforms=iOS'));
  });

  it('创建恢复日志前拒绝 Store 目录外的目标并保留文件和注册记录', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(root, 'outside');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    await expect(
      executor.execute(createPlan(storePath, targetPath, storeKey, libraryKey))
    ).rejects.toThrow('清理日志计划不合法');

    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    await expect(fs.access(journalDir)).rejects.toThrow();
  });

  it('执行前复测不完整时保留文件和注册记录', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const realAccess = fs.access.bind(fs);
    vi.spyOn(fs, 'access').mockImplementation(async (target, mode) => {
      if (path.resolve(String(target)) === path.resolve(targetPath)) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realAccess(target, mode);
    });

    const result = await executor.execute(createPlan(storePath, targetPath, storeKey, libraryKey));

    await expect(fs.lstat(targetPath)).resolves.toBeDefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.failed[0].message).toContain('删除前空间测量未完成');
    expect(result.failed[0].state).toBe('prepared');
  });

  it('执行前容量变化时保留文件和注册记录', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.groups[0].expectedRelease.bytes = 1;

    const result = await executor.execute(plan);

    await expect(fs.lstat(targetPath)).resolves.toBeDefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(result.failed[0].message).toContain('计划后发生变化');
  });

  it('Registry-only 目标重新出现时保留目录和注册记录', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.groups[0].deleteKind = 'registry-only';
    delete plan.groups[0].targetPath;
    plan.groups[0].expectedRelease = createSpaceAmount(0, 'allocated', 'exact', '目录不存在');

    const result = await executor.execute(plan);

    await expect(fs.lstat(targetPath)).resolves.toBeDefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(result.failed[0].message).toContain('Registry-only 目标重新出现');
  });

  it('删除返回后存在性检查异常时保留恢复日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const realRm = fs.rm.bind(fs);
    const realLstat = fs.lstat.bind(fs);
    let targetRemoved = false;
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      await realRm(target, options);
      if (path.resolve(String(target)) === path.resolve(targetPath)) targetRemoved = true;
    });
    vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      if (targetRemoved && path.resolve(String(target)) === path.resolve(targetPath)) {
        throw Object.assign(new Error('post-delete I/O error'), { code: 'EIO' });
      }
      return realLstat(target, options);
    });

    await expect(executor.execute(plan)).rejects.toThrow('post-delete I/O error');
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('注册保存失败后保留日志并通过前向恢复补齐注册更新', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    state.save.mockRejectedValueOnce(new Error('registry save failed'));
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);

    const interrupted = await executor.execute(plan).catch((err: unknown) => err);

    expect(interrupted).toBeInstanceOf(CleanupExecutionError);
    expect((interrupted as CleanupExecutionError).execution.registryState).toBe('reloaded');
    await expect(fs.access(targetPath)).rejects.toThrow();
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
    expect(state.reload).toHaveBeenCalledOnce();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);

    state.save.mockResolvedValue(undefined);
    const recovered = await executor.recoverPending();

    expect(recovered).toBe(1);
    expect(state.save).toHaveBeenCalledTimes(2);
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('Registry 保存和重新读取同时失败时保留两段异常原因与清理日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    state.save.mockRejectedValueOnce(new Error('registry save failed'));
    state.reload.mockRejectedValueOnce(new Error('registry reload failed'));
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);

    const thrown = await executor.execute(plan).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.message).toContain('Registry 保存失败且重新读取失败');
    expect(cleanupError.cause).toMatchObject({
      saveError: expect.objectContaining({ message: 'registry save failed' }),
      reloadError: expect.objectContaining({ message: 'registry reload failed' }),
      cause: expect.objectContaining({ message: 'registry save failed' }),
    });
    expect(cleanupError.execution.interruption).toMatchObject({
      stage: 'group-execution',
      state: 'filesRemoved',
    });
    expect(cleanupError.execution.registryState).toBe('uncertain');
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('恢复阶段 Registry 保存失败时恢复内存并返回结构化恢复进度', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const prepared = await executor.prepare(plan);
    await prepared.journal.updateGroup(0, 'deleting');
    await prepared.journal.updateGroup(0, 'filesRemoved');
    state.save.mockRejectedValueOnce(new Error('recovery registry save failed'));

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.interruption).toMatchObject({
      stage: 'recovery-group',
      state: 'filesRemoved',
      groupIndex: 0,
    });
    expect(cleanupError.execution.recovery).toEqual({
      recoveredGroups: 0,
      completedPlanIds: [],
    });
    expect(cleanupError.execution.registryState).toBe('reloaded');
    expect(cleanupError.execution.result.failed).toHaveLength(1);
    expect(state.reload).toHaveBeenCalledOnce();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('恢复日志目标越出 Store 时结构化中断并保留 Registry 与日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    await executor.prepare(plan);
    const journalPath = path.join(journalDir, `${plan.id}.json`);
    const journalData = JSON.parse(await fs.readFile(journalPath, 'utf-8')) as {
      groups: Array<{ targetPath?: string }>;
    };
    journalData.groups[0].targetPath = path.join(root, 'outside', 'mylib');
    await fs.writeFile(journalPath, JSON.stringify(journalData, null, 2), 'utf-8');

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution).toMatchObject({
      registryState: 'unchanged',
      interruption: {
        stage: 'recovery-group',
        state: 'prepared',
        groupIndex: 0,
      },
      journalRetained: true,
      recovery: { recoveredGroups: 0, completedPlanIds: [] },
      result: {
        status: 'failed',
        succeeded: [],
        failed: [expect.objectContaining({ state: 'prepared' })],
      },
    });
    expect(cleanupError.message).toContain('目标越出 Store');
    expect(cleanupError.execution.result.failed).toEqual([
      {
        id: { libName: 'mylib', commit: 'abc123' },
        platform: undefined,
        state: 'prepared',
        message: `清理恢复目标越出 Store，已停止恢复: ${journalData.groups[0].targetPath}`,
      },
    ]);
    expect(cleanupError.cause).toBeInstanceOf(Error);
    expect((cleanupError.cause as Error).message).toBe(
      `清理恢复目标越出 Store，已停止恢复: ${journalData.groups[0].targetPath}`
    );
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('多组历史日志在任何写入前识别后续越界目标', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journalDir = path.join(root, 'journals');
    const firstKey = 'mylib:abc123:macOS';
    const secondKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(firstKey, libraryKey);
    state.stores.add(secondKey);
    state.usedBy.set(secondKey, []);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(
      storePath,
      path.join(storePath, 'mylib', 'abc123', 'macOS'),
      firstKey,
      libraryKey
    );
    plan.expectedRelease = createSpaceAmount(0, 'allocated', 'exact');
    plan.groups[0] = {
      ...plan.groups[0],
      deleteKind: 'platform',
      platform: 'macOS',
      libraryKey: undefined,
      expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
    };
    plan.groups.push({
      ...plan.groups[0],
      id: { ...plan.groups[0].id },
      platform: 'wasm',
      targetPath: path.join(storePath, 'mylib', 'abc123', 'wasm'),
      storeKeys: [secondKey],
      expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
    });
    const prepared = await executor.prepare(plan);
    await prepared.journal.updateGroup(0, 'deleting');
    await prepared.journal.updateGroup(0, 'filesRemoved');
    const journalPath = path.join(journalDir, `${plan.id}.json`);
    const journalData = JSON.parse(await fs.readFile(journalPath, 'utf-8')) as {
      groups: Array<{ targetPath?: string; state: string }>;
    };
    journalData.groups[1].targetPath = path.join(root, 'outside', 'wasm');
    await fs.writeFile(journalPath, JSON.stringify(journalData, null, 2), 'utf-8');

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution).toMatchObject({
      registryState: 'unchanged',
      interruption: {
        stage: 'recovery-group',
        state: 'prepared',
        groupIndex: 1,
      },
      recovery: { recoveredGroups: 0, completedPlanIds: [] },
      result: {
        status: 'failed',
        succeeded: [],
        failed: [expect.objectContaining({ platform: 'wasm', state: 'prepared' })],
      },
    });
    expect(state.stores.has(firstKey)).toBe(true);
    expect(state.stores.has(secondKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    const retained = JSON.parse(await fs.readFile(journalPath, 'utf-8')) as {
      groups: Array<{ state: string }>;
    };
    expect(retained.groups.map((group) => group.state)).toEqual(['filesRemoved', 'prepared']);
  });

  it('同一日志前序组恢复后后续组停止时报告已提交的累计状态', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journalDir = path.join(root, 'journals');
    const firstKey = 'mylib:abc123:macOS';
    const secondKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(firstKey, libraryKey);
    state.stores.add(secondKey);
    state.usedBy.set(secondKey, []);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const firstTarget = path.join(storePath, 'mylib', 'abc123', 'macOS');
    const secondTarget = path.join(storePath, 'mylib', 'abc123', 'wasm');
    const plan = createPlan(storePath, firstTarget, firstKey, libraryKey);
    plan.expectedRelease = createSpaceAmount(0, 'allocated', 'exact');
    plan.groups[0] = {
      ...plan.groups[0],
      deleteKind: 'platform',
      platform: 'macOS',
      libraryKey: undefined,
      expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
    };
    plan.groups.push({
      ...plan.groups[0],
      id: { ...plan.groups[0].id },
      platform: 'wasm',
      targetPath: secondTarget,
      storeKeys: [secondKey],
      expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
    });
    const prepared = await executor.prepare(plan);
    await prepared.journal.updateGroup(0, 'deleting');
    await prepared.journal.updateGroup(0, 'filesRemoved');
    await prepared.journal.updateGroup(1, 'deleting');
    await prepared.journal.updateGroup(1, 'filesRemoved');
    await fs.mkdir(secondTarget, { recursive: true });
    await fs.writeFile(path.join(secondTarget, 'content.bin'), 'content');

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution).toMatchObject({
      registryState: 'unchanged',
      interruption: {
        stage: 'recovery-group',
        state: 'filesRemoved',
        groupIndex: 1,
      },
      recovery: { recoveredGroups: 0, completedPlanIds: [] },
      result: {
        status: 'failed',
        succeeded: [],
        failed: [expect.objectContaining({ platform: 'wasm', state: 'filesRemoved' })],
      },
    });
    expect(state.stores.has(firstKey)).toBe(true);
    expect(state.stores.has(secondKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    const retained = JSON.parse(
      await fs.readFile(path.join(journalDir, `${plan.id}.json`), 'utf-8')
    ) as { groups: Array<{ state: string }> };
    expect(retained.groups.map((group) => group.state)).toEqual(['filesRemoved', 'filesRemoved']);
  });

  it('恢复前一组后后一组保存失败并重新读取时报告 committed 累计状态', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journalDir = path.join(root, 'journals');
    const firstKey = 'mylib:abc123:macOS';
    const secondKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(firstKey, libraryKey);
    state.stores.add(secondKey);
    state.usedBy.set(secondKey, []);
    const persist = state.save.getMockImplementation()!;
    state.save.mockImplementation(async () => {
      if (state.save.mock.calls.length === 2) throw new Error('second recovery save failed');
      await persist();
    });
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(
      storePath,
      path.join(storePath, 'mylib', 'abc123', 'macOS'),
      firstKey,
      libraryKey
    );
    plan.groups[0] = {
      ...plan.groups[0],
      deleteKind: 'platform',
      platform: 'macOS',
      libraryKey: undefined,
    };
    plan.groups.push({
      ...plan.groups[0],
      id: { ...plan.groups[0].id },
      platform: 'wasm',
      targetPath: path.join(storePath, 'mylib', 'abc123', 'wasm'),
      storeKeys: [secondKey],
    });
    const prepared = await executor.prepare(plan);
    for (const index of [0, 1]) {
      await prepared.journal.updateGroup(index, 'deleting');
      await prepared.journal.updateGroup(index, 'filesRemoved');
    }

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.registryState).toBe('committed');
    expect(cleanupError.execution.recovery).toEqual({
      recoveredGroups: 1,
      completedPlanIds: [],
    });
    expect(cleanupError.execution.result.succeeded).toEqual([
      expect.objectContaining({ platform: 'macOS' }),
    ]);
    expect(cleanupError.execution.result.failed).toEqual([
      expect.objectContaining({ platform: 'wasm', state: 'filesRemoved' }),
    ]);
    expect(state.reload).toHaveBeenCalledOnce();
    expect(state.stores.has(firstKey)).toBe(false);
    expect(state.stores.has(secondKey)).toBe(true);
  });

  it('恢复 deleting 状态无法确认删除结果时结构化中断并保留 Registry 与日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const prepared = await executor.prepare(plan);
    await prepared.journal.updateGroup(0, 'deleting');
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(targetPath)) return;
      return fs.rm(target, options);
    });

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution).toMatchObject({
      registryState: 'unchanged',
      interruption: {
        stage: 'recovery-group',
        state: 'deleting',
        groupIndex: 0,
      },
      journalRetained: true,
      recovery: { recoveredGroups: 0, completedPlanIds: [] },
      result: {
        status: 'failed',
        succeeded: [],
        failed: [expect.objectContaining({ state: 'deleting' })],
      },
    });
    expect(cleanupError.message).toContain('无法确认文件删除');
    expect(cleanupError.execution.result.failed).toEqual([
      {
        id: { libName: 'mylib', commit: 'abc123' },
        platform: undefined,
        state: 'deleting',
        message: `清理恢复无法确认文件删除，已停止恢复: ${targetPath}`,
      },
    ]);
    expect(cleanupError.cause).toBeInstanceOf(Error);
    expect((cleanupError.cause as Error).message).toBe(
      `清理恢复无法确认文件删除，已停止恢复: ${targetPath}`
    );
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('恢复 filesRemoved 状态发现目标重新出现时结构化中断并保留 Registry 与日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const prepared = await executor.prepare(plan);
    await prepared.journal.updateGroup(0, 'deleting');
    await prepared.journal.updateGroup(0, 'filesRemoved');

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution).toMatchObject({
      registryState: 'unchanged',
      interruption: {
        stage: 'recovery-group',
        state: 'filesRemoved',
        groupIndex: 0,
      },
      journalRetained: true,
      recovery: { recoveredGroups: 0, completedPlanIds: [] },
      result: {
        status: 'failed',
        succeeded: [],
        failed: [expect.objectContaining({ state: 'filesRemoved' })],
      },
    });
    expect(cleanupError.message).toContain('目标重新出现');
    expect(cleanupError.execution.result.failed).toEqual([
      {
        id: { libName: 'mylib', commit: 'abc123' },
        platform: undefined,
        state: 'filesRemoved',
        message: `清理恢复发现目标重新出现，已停止恢复: ${targetPath}`,
      },
    ]);
    expect(cleanupError.cause).toBeInstanceOf(Error);
    expect((cleanupError.cause as Error).message).toBe(
      `清理恢复发现目标重新出现，已停止恢复: ${targetPath}`
    );
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('完成历史恢复后遇到目标重新出现时保留累计进度并报告 Registry 已提交', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journalDir = path.join(root, 'journals');
    const firstKey = 'mylib:abc123:macOS';
    const secondKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(firstKey, libraryKey);
    state.stores.add(secondKey);
    state.usedBy.set(secondKey, []);
    state.integrityVersions.set(secondKey, undefined);
    await state.save();
    state.save.mockClear();
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const firstPlan = createPlan(
      storePath,
      path.join(storePath, 'mylib', 'abc123', 'macOS'),
      firstKey,
      libraryKey
    );
    firstPlan.id = 'a-completed-recovery';
    firstPlan.expectedRelease = createSpaceAmount(0, 'allocated', 'exact');
    firstPlan.groups[0] = {
      ...firstPlan.groups[0],
      deleteKind: 'platform',
      platform: 'macOS',
      libraryKey: undefined,
      expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
    };
    const firstPrepared = await executor.prepare(firstPlan);
    await firstPrepared.journal.updateGroup(0, 'deleting');
    await firstPrepared.journal.updateGroup(0, 'filesRemoved');

    const reappearedPath = path.join(storePath, 'mylib', 'abc123', 'wasm');
    await fs.mkdir(reappearedPath, { recursive: true });
    await fs.writeFile(path.join(reappearedPath, 'content.bin'), 'content');
    const secondPlan = createPlan(storePath, reappearedPath, secondKey, libraryKey);
    secondPlan.id = 'b-interrupted-recovery';
    secondPlan.groups[0] = {
      ...secondPlan.groups[0],
      deleteKind: 'platform',
      platform: 'wasm',
    };
    const secondPrepared = await executor.prepare(secondPlan);
    await secondPrepared.journal.updateGroup(0, 'deleting');
    await secondPrepared.journal.updateGroup(0, 'filesRemoved');

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.registryState).toBe('committed');
    expect(cleanupError.execution.recovery).toEqual({
      recoveredGroups: 1,
      completedPlanIds: ['a-completed-recovery'],
    });
    expect(cleanupError.execution.result).toMatchObject({
      planId: 'b-interrupted-recovery',
      status: 'failed',
      succeeded: [],
      failed: [expect.objectContaining({ state: 'filesRemoved' })],
    });
    expect(state.stores.has(firstKey)).toBe(false);
    expect(state.stores.has(secondKey)).toBe(true);
    expect(await fs.readdir(journalDir)).toEqual(['b-interrupted-recovery.json']);
  });

  it('恢复中断时报告此前成功组、完成计划和当前失败阶段', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journalDir = path.join(root, 'journals');
    const firstKey = 'mylib:abc123:macOS';
    const secondKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(firstKey, libraryKey);
    state.stores.add(secondKey);
    state.usedBy.set(secondKey, []);
    state.integrityVersions.set(secondKey, undefined);
    await state.save();
    state.save.mockClear();
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const firstPlan = createPlan(
      storePath,
      path.join(storePath, 'mylib', 'abc123', 'macOS'),
      firstKey,
      libraryKey
    );
    firstPlan.id = 'a-recovery-plan';
    firstPlan.expectedRelease = createSpaceAmount(0, 'allocated', 'exact');
    firstPlan.groups[0] = {
      ...firstPlan.groups[0],
      deleteKind: 'platform',
      platform: 'macOS',
      libraryKey: undefined,
      expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
    };
    const firstPrepared = await executor.prepare(firstPlan);
    await firstPrepared.journal.updateGroup(0, 'deleting');
    await firstPrepared.journal.updateGroup(0, 'filesRemoved');

    const secondPlan = createPlan(
      storePath,
      path.join(storePath, 'mylib', 'abc123', 'wasm'),
      secondKey,
      libraryKey
    );
    secondPlan.id = 'b-recovery-plan';
    secondPlan.expectedRelease = createSpaceAmount(0, 'allocated', 'exact');
    secondPlan.groups[0] = {
      ...secondPlan.groups[0],
      deleteKind: 'platform',
      platform: 'wasm',
      libraryKey: undefined,
      expectedRelease: createSpaceAmount(0, 'allocated', 'exact'),
    };
    const secondPrepared = await executor.prepare(secondPlan);
    await secondPrepared.journal.updateGroup(0, 'deleting');
    await secondPrepared.journal.updateGroup(0, 'filesRemoved');
    const defaultSave = state.save.getMockImplementation();
    state.save.mockImplementation(async (...args: unknown[]) => {
      if (state.save.mock.calls.length === 2) throw new Error('second recovery save failed');
      await defaultSave?.(...args);
    });

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.recovery).toEqual({
      recoveredGroups: 1,
      completedPlanIds: ['a-recovery-plan'],
    });
    expect(cleanupError.execution.result.planId).toBe('b-recovery-plan');
    expect(cleanupError.execution.result.status).toBe('failed');
    expect(cleanupError.execution.result.failed).toEqual([
      expect.objectContaining({ message: 'second recovery save failed', state: 'filesRemoved' }),
    ]);
    expect(state.stores.has(firstKey)).toBe(false);
    expect(state.stores.has(secondKey)).toBe(true);
    expect(await fs.readdir(journalDir)).toEqual(['b-recovery-plan.json']);
  });

  it('恢复时 Registry 已保存但日志状态失败仍报告成功组并保留日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const prepared = await executor.prepare(plan);
    await prepared.journal.updateGroup(0, 'deleting');
    await prepared.journal.updateGroup(0, 'filesRemoved');
    const updateGroup = CleanupJournal.prototype.updateGroup;
    vi.spyOn(CleanupJournal.prototype, 'updateGroup').mockImplementation(
      async function (index, state, message) {
        if (state === 'registrySaved') throw new Error('recovery journal state failed');
        return updateGroup.call(this, index, state, message);
      }
    );

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.interruption).toMatchObject({
      stage: 'recovery-journal',
      state: 'filesRemoved',
      groupIndex: 0,
    });
    expect(cleanupError.execution.result.status).toBe('completed');
    expect(cleanupError.execution.result.succeeded).toHaveLength(1);
    expect(cleanupError.execution.result.failed).toHaveLength(0);
    expect(cleanupError.execution.recovery).toEqual({
      recoveredGroups: 1,
      completedPlanIds: [],
    });
    expect(state.stores.has(storeKey)).toBe(false);
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('恢复日志结束失败时保留成功组、恢复数量与原始异常', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const prepared = await executor.prepare(plan);
    await prepared.journal.updateGroup(0, 'deleting');
    await prepared.journal.updateGroup(0, 'filesRemoved');
    vi.spyOn(CleanupJournal.prototype, 'complete').mockRejectedValue(
      new Error('recovery journal remove failed')
    );

    const thrown = await executor.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.interruption).toMatchObject({
      stage: 'recovery-complete-journal',
      state: 'complete',
    });
    expect(cleanupError.execution.result.succeeded).toHaveLength(1);
    expect(cleanupError.execution.recovery).toEqual({
      recoveredGroups: 1,
      completedPlanIds: [],
    });
    expect(cleanupError.cause).toMatchObject({ message: 'recovery journal remove failed' });
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('恢复旧清理日志前发现未知完整性版本时保留登记和日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    state.save.mockRejectedValueOnce(new Error('registry save failed'));
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);

    await expect(executor.execute(plan)).rejects.toThrow('registry save failed');
    state.stores.add(storeKey);
    state.integrityVersions.set(storeKey, 99);
    state.save.mockResolvedValue(undefined);

    const recovered = await executor.recoverPending();

    expect(recovered).toBe(0);
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.save).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('恢复时发现损坏清理日志会保留文件并停止写入', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(storePath, { recursive: true });
    await fs.mkdir(journalDir, { recursive: true });
    const corruptedPath = path.join(journalDir, 'broken.json');
    await fs.writeFile(corruptedPath, '{"version":1', 'utf8');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    await expect(executor.recoverPending()).rejects.toThrow(`清理日志损坏: ${corruptedPath}`);

    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    await expect(fs.readFile(corruptedPath, 'utf8')).resolves.toBe('{"version":1');
  });

  it('字段错位日志不得借普通版本身份删除未知版本登记', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(journalDir, { recursive: true });
    const planId = 'mismatched-identity';
    const corruptedPath = path.join(journalDir, `${planId}.json`);
    const protectedStoreKey = 'futurelib:def456:macOS';
    const protectedLibraryKey = 'futurelib:def456';
    await fs.writeFile(
      corruptedPath,
      JSON.stringify(
        {
          version: 1,
          planId,
          storePath,
          reason: 'repair',
          allowUnknownIntegrityVersion: false,
          createdAt: Date.now(),
          groups: [
            {
              index: 0,
              state: 'filesRemoved',
              id: { libName: 'mylib', commit: 'abc123' },
              storeKeys: [protectedStoreKey],
              libraryKey: protectedLibraryKey,
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
    const { registry, state } = createRegistry(protectedStoreKey, protectedLibraryKey, 99);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    await expect(executor.recoverPending()).rejects.toThrow(`清理日志损坏: ${corruptedPath}`);

    expect(state.stores.has(protectedStoreKey)).toBe(true);
    expect(state.libraries.has(protectedLibraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    await expect(fs.access(corruptedPath)).resolves.toBeUndefined();
  });

  it('恢复 prepared 状态时保留登记并结束该日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(
      path.join(journalDir, `${plan.id}.json`),
      JSON.stringify(
        {
          version: 1,
          planId: plan.id,
          storePath,
          reason: plan.reason,
          allowUnknownIntegrityVersion: false,
          createdAt: Date.now(),
          groups: [
            {
              index: 0,
              state: 'prepared',
              id: plan.groups[0].id,
              deleteKind: plan.groups[0].deleteKind,
              requireUnreferenced: plan.groups[0].requireUnreferenced,
              expectedRelease: plan.groups[0].expectedRelease,
              targetPath,
              storeKeys: [storeKey],
              libraryKey,
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const recovered = await executor.recoverPending();

    expect(recovered).toBe(0);
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('历史 prepared 日志缺少完整删除条件时保留 Store 与登记并结束日志', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(
      path.join(journalDir, `${plan.id}.json`),
      JSON.stringify(
        {
          version: 1,
          planId: plan.id,
          storePath,
          reason: plan.reason,
          allowUnknownIntegrityVersion: false,
          createdAt: Date.now(),
          groups: [
            {
              index: 0,
              state: 'prepared',
              id: plan.groups[0].id,
              targetPath,
              storeKeys: [storeKey],
              libraryKey,
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const recovered = await executor.recoverPending();

    expect(recovered).toBe(0);
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('恢复 deleting 状态时按阶段补齐登记更新', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(
      path.join(journalDir, `${plan.id}.json`),
      JSON.stringify(
        {
          version: 1,
          planId: plan.id,
          storePath,
          reason: plan.reason,
          allowUnknownIntegrityVersion: false,
          createdAt: Date.now(),
          groups: [
            {
              index: 0,
              state: 'deleting',
              id: plan.groups[0].id,
              deleteKind: plan.groups[0].deleteKind,
              requireUnreferenced: plan.groups[0].requireUnreferenced,
              expectedRelease: plan.groups[0].expectedRelease,
              targetPath,
              storeKeys: [storeKey],
              libraryKey,
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const recovered = await executor.recoverPending();

    expect(recovered).toBe(1);
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.libraries.has(libraryKey)).toBe(false);
    expect(state.save).toHaveBeenCalledOnce();
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('恢复 reset 清理日志时继续移除未知版本登记', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey, 99);
    state.save.mockRejectedValueOnce(new Error('registry save failed'));
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    plan.reason = 'reset';
    plan.allowUnknownIntegrityVersion = true;

    await expect(executor.execute(plan)).rejects.toThrow('registry save failed');
    state.stores.add(storeKey);
    state.save.mockResolvedValue(undefined);

    const recovered = await executor.recoverPending();

    expect(recovered).toBe(1);
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.libraries.has(libraryKey)).toBe(false);
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('文件部分删除后失败时保留日志并在恢复阶段继续完成清理', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const realRm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(targetPath)) {
        await fs.unlink(path.join(targetPath, 'content.bin'));
        throw new Error('delete failed after partial removal');
      }
      return realRm(target, options);
    });
    vi.spyOn(logger, 'error').mockImplementation((message) => {
      if (message.includes('清理组失败')) throw new Error('error logger failed');
    });
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const execution = executor.execute(createPlan(storePath, targetPath, storeKey, libraryKey));
    await expect(execution).rejects.toThrow('delete failed after partial removal');
    await execution.catch((err: unknown) => {
      expect(err).toBeInstanceOf(CleanupExecutionError);
      const cleanupError = err as CleanupExecutionError;
      expect(cleanupError.execution.result.status).toBe('failed');
      expect(cleanupError.execution.result.succeeded).toHaveLength(0);
      expect(cleanupError.execution.result.failed).toEqual([
        expect.objectContaining({
          state: 'deleting',
          message: 'delete failed after partial removal',
        }),
      ]);
      expect(cleanupError.execution.journalRetained).toBe(true);
      expect(cleanupError.cause).toBeInstanceOf(Error);
      expect((cleanupError.cause as Error).message).toBe('delete failed after partial removal');
    });

    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(await fs.readdir(targetPath)).toEqual([]);
    expect(await fs.readdir(journalDir)).toHaveLength(1);

    vi.restoreAllMocks();
    await expect(executor.recoverPending()).resolves.toBe(1);

    await expect(fs.access(targetPath)).rejects.toThrow();
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.libraries.has(libraryKey)).toBe(false);
    expect(state.save).toHaveBeenCalledOnce();
    expect(await fs.readdir(journalDir)).toEqual([]);
  });

  it('清理日志结束失败时携带全部业务完成组和保留日志状态', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const prepared = await executor.prepare(plan);
    vi.spyOn(prepared.journal, 'complete').mockRejectedValue(new Error('journal remove failed'));
    vi.spyOn(logger, 'error').mockImplementation((message) => {
      if (message.includes('清理日志结束失败')) throw new Error('error logger failed');
    });

    const error = await executor.executePrepared(prepared).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = error as CleanupExecutionError;
    expect(cleanupError.execution.result.status).toBe('completed');
    expect(cleanupError.execution.result.succeeded).toHaveLength(1);
    expect(cleanupError.execution.result.failed).toHaveLength(0);
    expect(cleanupError.execution.interruption).toEqual(
      expect.objectContaining({ stage: 'complete-journal', state: 'complete' })
    );
    expect(cleanupError.execution.journalRetained).toBe(true);
    expect(cleanupError.execution.registryState).toBe('committed');
    expect(cleanupError.cause).toBeInstanceOf(Error);
    expect((cleanupError.cause as Error).message).toBe('journal remove failed');
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('清理日志进入 deleting 前失败且失败日志异常时保留结构化中断', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const prepared = await executor.prepare(plan);
    vi.spyOn(prepared.journal, 'updateGroup').mockRejectedValueOnce(
      new Error('journal deleting state failed')
    );
    vi.spyOn(logger, 'error').mockImplementation((message) => {
      if (message.includes('清理组失败')) throw new Error('error logger failed');
    });

    const thrown = await executor.executePrepared(prepared).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.result.status).toBe('failed');
    expect(cleanupError.execution.result.succeeded).toHaveLength(0);
    expect(cleanupError.execution.result.failed).toEqual([
      expect.objectContaining({
        id: { libName: 'mylib', commit: 'abc123' },
        state: 'prepared',
        message: 'journal deleting state failed',
      }),
    ]);
    expect(cleanupError.execution.interruption).toEqual(
      expect.objectContaining({ stage: 'group-journal', state: 'prepared', groupIndex: 0 })
    );
    expect(cleanupError.execution.journalRetained).toBe(true);
    expect(cleanupError.cause).toBeInstanceOf(Error);
    expect((cleanupError.cause as Error).message).toBe('journal deleting state failed');
    expect(state.save).not.toHaveBeenCalled();
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);
  });

  it('前一组已经保存而后一组写入 deleting 失败时返回整次执行的 committed 状态', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const commitPath = path.join(storePath, 'mylib', 'abc123');
    const macPath = path.join(commitPath, 'macOS');
    const wasmPath = path.join(commitPath, 'wasm');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(macPath, { recursive: true });
    await fs.mkdir(wasmPath, { recursive: true });
    await fs.writeFile(path.join(macPath, 'content.bin'), 'mac');
    await fs.writeFile(path.join(wasmPath, 'content.bin'), 'wasm');
    const macKey = 'mylib:abc123:macOS';
    const wasmKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(macKey, libraryKey);
    state.stores.add(wasmKey);
    state.usedBy.set(wasmKey, []);
    state.integrityVersions.set(wasmKey, undefined);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, macPath, macKey, libraryKey);
    plan.groups = [
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'macOS',
        targetPath: macPath,
        libraryKey: undefined,
      },
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'wasm',
        targetPath: wasmPath,
        storeKeys: [wasmKey],
      },
    ];
    const prepared = await executor.prepare(plan);
    const updateGroup = prepared.journal.updateGroup.bind(prepared.journal);
    vi.spyOn(prepared.journal, 'updateGroup').mockImplementation(async (index, next, message) => {
      if (index === 1 && next === 'deleting') {
        throw new Error('second group journal failed');
      }
      return updateGroup(index, next, message);
    });

    const thrown = await executor.executePrepared(prepared).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.registryState).toBe('committed');
    expect(cleanupError.execution.result).toMatchObject({
      status: 'partial',
      succeeded: [{ id: { libName: 'mylib', commit: 'abc123' }, platform: 'macOS' }],
      failed: [
        {
          id: { libName: 'mylib', commit: 'abc123' },
          platform: 'wasm',
          state: 'prepared',
          message: 'second group journal failed',
        },
      ],
    });
    expect(cleanupError.execution.interruption).toMatchObject({
      stage: 'group-journal',
      state: 'prepared',
      groupIndex: 1,
    });
    expect(state.save).toHaveBeenCalledOnce();
    expect(state.stores.has(macKey)).toBe(false);
    expect(state.stores.has(wasmKey)).toBe(true);
    await expect(fs.access(macPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(wasmPath)).resolves.toBeUndefined();
  });

  it('前一组已经保存而后一组删除失败时仍返回整次执行的 committed 状态', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const commitPath = path.join(storePath, 'mylib', 'abc123');
    const macPath = path.join(commitPath, 'macOS');
    const wasmPath = path.join(commitPath, 'wasm');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(macPath, { recursive: true });
    await fs.mkdir(wasmPath, { recursive: true });
    await fs.writeFile(path.join(macPath, 'content.bin'), 'mac');
    await fs.writeFile(path.join(wasmPath, 'content.bin'), 'wasm');
    const macKey = 'mylib:abc123:macOS';
    const wasmKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(macKey, libraryKey);
    state.stores.add(wasmKey);
    state.usedBy.set(wasmKey, []);
    state.integrityVersions.set(wasmKey, undefined);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, macPath, macKey, libraryKey);
    plan.groups = [
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'macOS',
        targetPath: macPath,
        libraryKey: undefined,
      },
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'wasm',
        targetPath: wasmPath,
        storeKeys: [wasmKey],
      },
    ];
    const realRm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(wasmPath)) {
        throw new Error('second group delete failed');
      }
      return realRm(target, options);
    });

    const thrown = await executor.execute(plan).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.registryState).toBe('committed');
    expect(cleanupError.execution.result.succeeded).toHaveLength(1);
    expect(cleanupError.execution.result.failed).toEqual([
      expect.objectContaining({
        platform: 'wasm',
        state: 'deleting',
        message: 'second group delete failed',
      }),
    ]);
    expect(state.save).toHaveBeenCalledOnce();
  });

  it('前一组已经保存而后一组保存失败并重新读取时返回 committed 状态', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const commitPath = path.join(storePath, 'mylib', 'abc123');
    const macPath = path.join(commitPath, 'macOS');
    const wasmPath = path.join(commitPath, 'wasm');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(macPath, { recursive: true });
    await fs.mkdir(wasmPath, { recursive: true });
    await fs.writeFile(path.join(macPath, 'content.bin'), 'mac');
    await fs.writeFile(path.join(wasmPath, 'content.bin'), 'wasm');
    const macKey = 'mylib:abc123:macOS';
    const wasmKey = 'mylib:abc123:wasm';
    const libraryKey = 'mylib:abc123';
    const { registry, state } = createRegistry(macKey, libraryKey);
    state.stores.add(wasmKey);
    state.usedBy.set(wasmKey, []);
    state.integrityVersions.set(wasmKey, undefined);
    const persist = state.save.getMockImplementation()!;
    state.save.mockImplementation(async () => {
      if (state.save.mock.calls.length === 2) throw new Error('second group save failed');
      await persist();
    });
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, macPath, macKey, libraryKey);
    plan.groups = [
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'macOS',
        targetPath: macPath,
        libraryKey: undefined,
      },
      {
        ...plan.groups[0],
        deleteKind: 'platform',
        platform: 'wasm',
        targetPath: wasmPath,
        storeKeys: [wasmKey],
      },
    ];

    const thrown = await executor.execute(plan).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = thrown as CleanupExecutionError;
    expect(cleanupError.execution.registryState).toBe('committed');
    expect(cleanupError.execution.result.succeeded).toHaveLength(1);
    expect(cleanupError.execution.result.failed).toEqual([
      expect.objectContaining({ platform: 'wasm', state: 'filesRemoved' }),
    ]);
    expect(state.reload).toHaveBeenCalledOnce();
    expect(state.stores.has(macKey)).toBe(false);
    expect(state.stores.has(wasmKey)).toBe(true);
  });

  it('Registry 已保存但日志状态失败时业务成功组与失败组互斥', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'mylib', 'abc123');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'content.bin'), 'content');
    const storeKey = 'mylib:abc123:macOS';
    const libraryKey = 'mylib:abc123';
    const { registry } = createRegistry(storeKey, libraryKey);
    const executor = new CleanupExecutor(registry, storePath, { journalDir });
    const plan = createPlan(storePath, targetPath, storeKey, libraryKey);
    const prepared = await executor.prepare(plan);
    const updateGroup = prepared.journal.updateGroup.bind(prepared.journal);
    vi.spyOn(prepared.journal, 'updateGroup').mockImplementation(async (index, state, message) => {
      if (state === 'registrySaved') throw new Error('journal state failed');
      return updateGroup(index, state, message);
    });

    const error = await executor.executePrepared(prepared).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(CleanupExecutionError);
    const cleanupError = error as CleanupExecutionError;
    expect(cleanupError.execution.result.succeeded).toHaveLength(1);
    expect(cleanupError.execution.result.failed).toHaveLength(0);
    expect(cleanupError.execution.interruption).toEqual(
      expect.objectContaining({ stage: 'group-journal', state: 'registrySaved', groupIndex: 0 })
    );
    expect(cleanupError.execution.journalRetained).toBe(true);
  });
});
