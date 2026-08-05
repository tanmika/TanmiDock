import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import { CleanupExecutor } from '../../src/core/space/cleanup-executor.js';
import { createSpaceAmount } from '../../src/core/space/types.js';
import type { CleanupPlan } from '../../src/core/space/types.js';

interface FakeRegistryState {
  stores: Set<string>;
  usedBy: Map<string, string[]>;
  projects: Set<string>;
  integrityVersions: Map<string, number | undefined>;
  libraries: Set<string>;
  save: ReturnType<typeof vi.fn>;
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
  const state: FakeRegistryState = {
    stores: new Set([storeKey]),
    usedBy: new Map([[storeKey, [...usedBy]]]),
    projects: new Set(usedBy),
    integrityVersions: new Map([[storeKey, integrityVersion]]),
    libraries: new Set([libraryKey]),
    save: vi.fn().mockResolvedValue(undefined),
    reconcile: vi.fn(),
  };
  const registry = {
    getStore: (key: string) => (state.stores.has(key) ? {
      libName: 'mylib',
      commit: 'abc123',
      platform: key.slice(key.lastIndexOf(':') + 1),
      integrityVersion: state.integrityVersions.get(key),
      usedBy: state.usedBy.get(key) ?? [],
    } : undefined),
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
    ['deleteKind', (plan: CleanupPlan) => { plan.groups[0].deleteKind = 'platform'; }],
    ['requireUnreferenced', (plan: CleanupPlan) => { plan.groups[0].requireUnreferenced = false; }],
    ['expectedRelease', (plan: CleanupPlan) => { plan.groups[0].expectedRelease.bytes += 1; }],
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

    const result = await new CleanupExecutor(registry, storePath, { journalDir }).execute(plan);

    expect(result.status).toBe('completed');
    expect(state.stores.has(storeKey)).toBe(false);
    expect(state.stores.has('mylib:abc123:iOS')).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.reconcile).toHaveBeenCalledOnce();
    expect(state.save).toHaveBeenCalledOnce();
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

    await expect(executor.execute(plan)).rejects.toThrow('registry save failed');
    await expect(fs.access(targetPath)).rejects.toThrow();
    expect(await fs.readdir(journalDir)).toEqual([`${plan.id}.json`]);

    state.save.mockResolvedValue(undefined);
    const recovered = await executor.recoverPending();

    expect(recovered).toBe(1);
    expect(state.save).toHaveBeenCalledTimes(2);
    expect(await fs.readdir(journalDir)).toEqual([]);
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
    await fs.writeFile(corruptedPath, JSON.stringify({
      version: 1,
      planId,
      storePath,
      reason: 'repair',
      allowUnknownIntegrityVersion: false,
      createdAt: Date.now(),
      groups: [{
        index: 0,
        state: 'filesRemoved',
        id: { libName: 'mylib', commit: 'abc123' },
        storeKeys: [protectedStoreKey],
        libraryKey: protectedLibraryKey,
      }],
    }, null, 2), 'utf8');
    const { registry, state } = createRegistry(
      protectedStoreKey,
      protectedLibraryKey,
      99
    );
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    await expect(executor.recoverPending()).rejects.toThrow(
      `清理日志损坏: ${corruptedPath}`
    );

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
    await fs.writeFile(path.join(journalDir, `${plan.id}.json`), JSON.stringify({
      version: 1,
      planId: plan.id,
      storePath,
      reason: plan.reason,
      allowUnknownIntegrityVersion: false,
      createdAt: Date.now(),
      groups: [{
        index: 0,
        state: 'prepared',
        id: plan.groups[0].id,
        targetPath,
        storeKeys: [storeKey],
        libraryKey,
      }],
    }, null, 2), 'utf8');
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const recovered = await executor.recoverPending();

    expect(recovered).toBe(0);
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
    await fs.writeFile(path.join(journalDir, `${plan.id}.json`), JSON.stringify({
      version: 1,
      planId: plan.id,
      storePath,
      reason: plan.reason,
      allowUnknownIntegrityVersion: false,
      createdAt: Date.now(),
      groups: [{
        index: 0,
        state: 'deleting',
        id: plan.groups[0].id,
        targetPath,
        storeKeys: [storeKey],
        libraryKey,
      }],
    }, null, 2), 'utf8');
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
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    await expect(
      executor.execute(createPlan(storePath, targetPath, storeKey, libraryKey))
    ).rejects.toThrow('delete failed after partial removal');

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
});
