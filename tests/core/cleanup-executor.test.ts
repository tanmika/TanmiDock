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
  libraries: Set<string>;
  save: ReturnType<typeof vi.fn>;
}

const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-cleanup-executor-'));
  roots.push(root);
  return root;
}

function createRegistry(
  storeKey: string,
  libraryKey: string
): {
  registry: RegistryManager;
  state: FakeRegistryState;
} {
  const state: FakeRegistryState = {
    stores: new Set([storeKey]),
    libraries: new Set([libraryKey]),
    save: vi.fn().mockResolvedValue(undefined),
  };
  const registry = {
    getStore: (key: string) => (state.stores.has(key) ? { usedBy: [] } : undefined),
    removeStore: (key: string) => state.stores.delete(key),
    getLibrary: (key: string) => (state.libraries.has(key) ? {} : undefined),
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

  it('拒绝 Store 目录外的目标并保留文件和注册记录', async () => {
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

    const result = await executor.execute(createPlan(storePath, targetPath, storeKey, libraryKey));

    await expect(fs.access(targetPath)).resolves.toBeUndefined();
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.failed[0].message).toContain('Store 目录外');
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

  it('文件删除失败时保留注册记录并报告失败', async () => {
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
        throw new Error('delete failed');
      }
      return realRm(target, options);
    });
    const executor = new CleanupExecutor(registry, storePath, { journalDir });

    const result = await executor.execute(createPlan(storePath, targetPath, storeKey, libraryKey));

    expect(result.status).toBe('failed');
    expect(result.failed[0].message).toBe('delete failed');
    expect(state.stores.has(storeKey)).toBe(true);
    expect(state.libraries.has(libraryKey)).toBe(true);
    expect(state.save).not.toHaveBeenCalled();
    await expect(fs.access(targetPath)).resolves.toBeUndefined();
  });
});
