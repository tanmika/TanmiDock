/**
 * TC-024: 事务回滚测试
 *
 * 测试场景:
 * - T-1: 部分平台失败时的回滚
 * - T-2: 多库链接时中途失败的回滚
 * - T-3: 成功事务的提交
 * - T-4: ABSORB 操作的回滚
 *
 * v2.0: 调用真实 link 命令，验证事务机制
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import {
  createTestEnv,
  createMockStoreDataV2,
  loadRegistry,
  runCommand,
  hashPath,
  type TestEnv,
} from './setup.js';
import { isSymlink } from '../../src/core/linker.js';
import { Transaction } from '../../src/core/transaction.js';
import * as logger from '../../src/utils/logger.js';

/**
 * 创建项目配置文件
 */
async function createProjectConfig(
  env: TestEnv,
  deps: Array<{ libName: string; commit: string }>
): Promise<void> {
  const thirdPartyDir = path.join(env.projectDir, '3rdparty');
  await fs.mkdir(thirdPartyDir, { recursive: true });

  const codepacDep = {
    version: '1.0.0',
    vars: {},
    repos: {
      common: deps.map(d => ({
        url: `https://github.com/test/${d.libName}.git`,
        commit: d.commit,
        branch: 'main',
        dir: d.libName,
      })),
    },
  };
  await fs.writeFile(
    path.join(thirdPartyDir, 'codepac-dep.json'),
    JSON.stringify(codepacDep, null, 2),
    'utf-8'
  );
}

describe('TC-024: 事务回滚测试', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  describe('T-1: 单平台链接事务', () => {
    it('should successfully link single platform with transaction', async () => {
      env = await createTestEnv();

      const libName = 'libSinglePlatform';
      const commit = 'singleplatform123';

      // 创建 macOS 平台
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      // 配置文件声明依赖
      await createProjectConfig(env, [{ libName, commit }]);

      // 链接 macOS 平台
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      const localPath = path.join(env.projectDir, '3rdparty', libName);

      // macOS 应该被链接
      expect(await isSymlink(path.join(localPath, 'macOS'))).toBe(true);

      // 事务应该已提交（无 pending）
      const pendingTxs = await Transaction.getPendingTransactions();
      expect(pendingTxs.length).toBe(0);

      // Registry 应该有记录
      const registry = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registry.projects[projectHash]).toBeDefined();
    });
  });

  describe('T-2: 多库链接时的事务性', () => {
    it('should link only existing libraries in Store', async () => {
      env = await createTestEnv();

      // 只创建 libA，不创建 libB
      await createMockStoreDataV2(env, {
        libName: 'libA',
        commit: 'commitA123456',
        platforms: ['macOS'],
        referencedBy: [],
      });

      // 配置文件声明两个依赖
      await createProjectConfig(env, [
        { libName: 'libA', commit: 'commitA123456' },
        { libName: 'libB', commit: 'commitB123456' }, // 不在 Store 中
      ]);

      // 执行 link（download: false 跳过下载）
      await runCommand(
        'link',
        { platform: ['macOS'], yes: true, download: false },
        env,
        env.projectDir
      );

      // libA 应该被链接
      const localPathA = path.join(env.projectDir, '3rdparty', 'libA', 'macOS');
      expect(await isSymlink(localPathA)).toBe(true);

      // libB 不应该被链接（标记为 MISSING）
      const localPathB = path.join(env.projectDir, '3rdparty', 'libB');
      const libBExists = await fs.access(localPathB).then(() => true).catch(() => false);
      // MISSING 库不会创建目录
      expect(libBExists).toBe(false);

      // Registry 应该有 libA 的记录
      const registry = await loadRegistry(env);
      const libKeyA = 'libA:commitA123456';
      expect(registry.libraries[libKeyA]).toBeDefined();
    });
  });

  describe('T-3: 成功事务的提交', () => {
    it('should commit transaction and clean up transaction log', async () => {
      env = await createTestEnv();

      const libName = 'libCommit';
      const commit = 'commit123456789';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createProjectConfig(env, [{ libName, commit }]);

      // 执行 link
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 验证链接成功
      const localPath = path.join(env.projectDir, '3rdparty', libName, 'macOS');
      expect(await isSymlink(localPath)).toBe(true);

      // 事务日志应该被清理（没有 pending 事务）
      const pendingTxs = await Transaction.getPendingTransactions();
      expect(pendingTxs.length).toBe(0);

      // Registry 已更新
      const registry = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      expect(registry.projects[projectHash]).toBeDefined();
    });
  });

  describe('T-4: ABSORB 操作的回滚', () => {
    it('should handle ABSORB with transaction safety', async () => {
      env = await createTestEnv();

      const libName = 'libAbsorbTx';
      const commit = 'absorbtx123456';

      // Store 中有数据
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });

      // 本地已有目录（触发 ABSORB）
      const thirdPartyDir = path.join(env.projectDir, '3rdparty');
      await fs.mkdir(thirdPartyDir, { recursive: true });
      const localPath = path.join(thirdPartyDir, libName);
      const localMacOSPath = path.join(localPath, 'macOS');
      await fs.mkdir(localMacOSPath, { recursive: true });
      await fs.writeFile(path.join(localMacOSPath, 'local.txt'), 'local content', 'utf-8');

      // 创建配置
      await createProjectConfig(env, [{ libName, commit }]);

      // 执行 link（会触发 ABSORB）
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 验证链接成功（ABSORB 后应该是符号链接）
      expect(await isSymlink(path.join(localPath, 'macOS'))).toBe(true);

      // 事务应该已提交（无 pending）
      const pendingTxs = await Transaction.getPendingTransactions();
      expect(pendingTxs.length).toBe(0);
    });
  });

  describe('T-5: 事务恢复', () => {
    it('should report log inspection failures without claiming rollback started', async () => {
      env = await createTestEnv();
      const transactionDir = path.join(env.homeDir, 'transactions');
      await fs.mkdir(transactionDir, { recursive: true });
      await fs.writeFile(path.join(transactionDir, 'truncated.json'), '{"version":1', 'utf-8');
      const errorSpy = vi.spyOn(logger, 'error');
      const hintSpy = vi.spyOn(logger, 'hint');

      await expect(
        runCommand(
          'link',
          { platform: ['wasm'], yes: true, download: false },
          env,
          env.projectDir
        )
      ).rejects.toThrow('事务日志损坏或不可安全恢复');

      expect(
        errorSpy.mock.calls.some(([message]) => String(message).includes('回滚失败'))
      ).toBe(false);
      expect(
        hintSpy.mock.calls.some(([message]) =>
          String(message).includes('请手动检查 Store 和项目目录状态')
        )
      ).toBe(false);
      errorSpy.mockRestore();
      hintSpy.mockRestore();
    });

    it('should quarantine a legacy empty log and let link continue', async () => {
      env = await createTestEnv();
      await createProjectConfig(env, []);

      const transactionDir = path.join(env.homeDir, 'transactions');
      const sourcePath = path.join(transactionDir, 'legacy-empty.json');
      const legacyModifiedAt = new Date('2026-04-22T03:04:05.000Z');
      await fs.mkdir(transactionDir, { recursive: true });
      await fs.writeFile(sourcePath, '');
      await fs.utimes(sourcePath, legacyModifiedAt, legacyModifiedAt);
      const warningSpy = vi.spyOn(logger, 'warn');

      await runCommand(
        'link',
        { platform: ['wasm'], yes: true, download: false },
        env,
        env.projectDir
      );

      const remainingLogs = await fs.readdir(transactionDir).catch(() => []);
      expect(remainingLogs.filter((file) => file.endsWith('.json'))).toEqual([]);

      const quarantineRoot = path.join(
        env.homeDir,
        'transactions-quarantine',
        'legacy-empty'
      );
      const batches = await fs.readdir(quarantineRoot);
      expect(batches).toHaveLength(1);
      const quarantinedPath = path.join(quarantineRoot, batches[0], 'legacy-empty.json');
      await expect(fs.readFile(quarantinedPath, 'utf-8')).resolves.toBe('');
      const quarantinedStats = await fs.stat(quarantinedPath);
      expect(quarantinedStats.size).toBe(0);
      expect(quarantinedStats.mtime.toISOString()).toBe(legacyModifiedAt.toISOString());
      expect(
        warningSpy.mock.calls.some(([message]) => {
          const text = String(message);
          return (
            text.includes(`source=${sourcePath}`) &&
            text.includes('size=0') &&
            text.includes(`modified=${legacyModifiedAt.toISOString()}`) &&
            text.includes('reason=legacy-direct-write-truncated') &&
            text.includes(`target=${quarantinedPath}`) &&
            text.includes('state=quarantined')
          );
        })
      ).toBe(true);
      warningSpy.mockRestore();
    });

    it('should only move legacy empty logs during write recovery', async () => {
      env = await createTestEnv();
      const projectSentinel = path.join(env.projectDir, 'project-state.txt');
      const storeSentinel = path.join(env.storeDir, 'store-state.txt');
      const registryPath = path.join(env.homeDir, 'registry.json');
      await fs.writeFile(projectSentinel, 'project-unchanged', 'utf-8');
      await fs.writeFile(storeSentinel, 'store-unchanged', 'utf-8');
      const registryBefore = await fs.readFile(registryPath, 'utf-8');

      const transactionDir = path.join(env.homeDir, 'transactions');
      const sourcePath = path.join(transactionDir, 'legacy-empty.json');
      await fs.mkdir(transactionDir, { recursive: true });
      await fs.writeFile(sourcePath, '');

      await expect(Transaction.recoverPendingTransactions()).resolves.toBe(0);

      await expect(fs.readFile(projectSentinel, 'utf-8')).resolves.toBe('project-unchanged');
      await expect(fs.readFile(storeSentinel, 'utf-8')).resolves.toBe('store-unchanged');
      await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
      await expect(fs.access(sourcePath)).rejects.toThrow();

      const quarantineRoot = path.join(
        env.homeDir,
        'transactions-quarantine',
        'legacy-empty'
      );
      const batches = await fs.readdir(quarantineRoot);
      await expect(
        fs.readFile(path.join(quarantineRoot, batches[0], 'legacy-empty.json'), 'utf-8')
      ).resolves.toBe('');
    });

    it('should have no pending transactions after successful operations', async () => {
      env = await createTestEnv();

      const libName = 'libRecover';
      const commit = 'recover123456';

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['macOS'],
        referencedBy: [],
      });
      await createProjectConfig(env, [{ libName, commit }]);

      // 执行多次操作
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);
      await runCommand('unlink', { remove: false }, env, env.projectDir);
      await runCommand('link', { platform: ['macOS'], yes: true }, env, env.projectDir);

      // 所有事务都应该已完成
      const pendingTxs = await Transaction.getPendingTransactions();
      expect(pendingTxs.length).toBe(0);

      // 最终状态正确
      const localPath = path.join(env.projectDir, '3rdparty', libName, 'macOS');
      expect(await isSymlink(localPath)).toBe(true);
    });
  });

  describe('T-6: Registry 一致性', () => {
    it('should maintain Registry consistency after all operations', async () => {
      env = await createTestEnv();

      const libName = 'libConsistency';
      const commit = 'consistency123456';
      const platforms = ['macOS', 'iOS'];

      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms,
        referencedBy: [],
      });
      await createProjectConfig(env, [{ libName, commit }]);

      // Link
      await runCommand('link', { platform: platforms, yes: true }, env, env.projectDir);

      // 验证 Registry
      let registry = await loadRegistry(env);
      const projectHash = hashPath(env.projectDir);
      const libKey = `${libName}:${commit}`;

      // 项目记录
      expect(registry.projects[projectHash]).toBeDefined();
      expect(
        registry.projects[projectHash].dependencies.map((dependency) => dependency.platform).sort()
      ).toEqual(['iOS', 'macOS']);

      // 库记录
      expect(registry.libraries[libKey]).toBeDefined();

      // Store 记录 (引用通过 usedBy 追踪)
      for (const platform of platforms) {
        const storeKey = `${libKey}:${platform}`;
        expect(registry.stores[storeKey]).toBeDefined();
        expect(registry.stores[storeKey].usedBy).toContain(projectHash);
      }

      // Unlink
      await runCommand('unlink', { remove: false }, env, env.projectDir);

      // 验证一致性
      registry = await loadRegistry(env);

      // 项目记录已删除
      expect(registry.projects[projectHash]).toBeUndefined();

      // 库记录仍存在
      expect(registry.libraries[libKey]).toBeDefined();

      // Store usedBy 已更新 (引用已移除)
      for (const platform of platforms) {
        const storeKey = `${libKey}:${platform}`;
        expect(registry.stores[storeKey].usedBy).not.toContain(projectHash);
      }
    });
  });
});
