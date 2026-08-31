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
import { journalFileRepository } from '../../src/core/journal-file-repository.js';
import * as logger from '../../src/utils/logger.js';
import { LinkProjectCoordinator } from '../../src/core/link/project-coordinator.js';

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
    vi.restoreAllMocks();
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
            text.includes('identity=device=') &&
            text.includes('inode=') &&
            text.includes('size=0') &&
            text.includes('mtimeMs=') &&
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

  describe('T-7: 事务日志仓库接入', () => {
    it('并发保存与提交、回滚按调用顺序完成且保留事务目录', async () => {
      env = await createTestEnv();
      const transactionDir = path.join(env.homeDir, 'transactions');

      const committed = await Transaction.start(env.projectDir, env.storeDir);
      await Promise.all([committed.save(), committed.commit()]);
      await expect(fs.access(path.join(transactionDir, `${committed.id}.json`))).rejects.toThrow();
      await expect(fs.access(transactionDir)).resolves.toBeUndefined();

      const rolledBack = await Transaction.start(env.projectDir, env.storeDir);
      const [, rollbackErrors] = await Promise.all([rolledBack.save(), rolledBack.rollback()]);
      expect(rollbackErrors).toEqual([]);
      await expect(fs.access(path.join(transactionDir, `${rolledBack.id}.json`))).rejects.toThrow();
      await expect(fs.access(transactionDir)).resolves.toBeUndefined();
    });

    it('完整检查全部日志后才隔离零字节历史日志', async () => {
      env = await createTestEnv();
      const transactionDir = path.join(env.homeDir, 'transactions');
      const emptyPath = path.join(transactionDir, 'legacy-empty.json');
      const brokenPath = path.join(transactionDir, 'broken.json');
      await fs.mkdir(transactionDir, { recursive: true });
      await fs.writeFile(emptyPath, '');
      await fs.writeFile(brokenPath, '{broken');

      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow(
        '事务日志损坏或不可安全恢复'
      );
      await expect(fs.access(emptyPath)).resolves.toBeUndefined();

      await fs.unlink(brokenPath);
      await expect(Transaction.recoverPendingTransactions()).resolves.toBe(0);
      await expect(fs.access(emptyPath)).rejects.toThrow();
      await expect(fs.access(transactionDir)).resolves.toBeUndefined();
    });

    it.each(['symlink', 'directory'] as const)('拒绝把 %s 日志作为事务恢复输入', async (kind) => {
      env = await createTestEnv();
      const transactionDir = path.join(env.homeDir, 'transactions');
      const unsafePath = path.join(transactionDir, 'unsafe.json');
      await fs.mkdir(transactionDir, { recursive: true });
      if (kind === 'symlink') {
        const external = path.join(env.tempDir, 'external.json');
        await fs.writeFile(external, '{}');
        await fs.symlink(external, unsafePath);
      } else {
        await fs.mkdir(unsafePath);
      }

      await expect(Transaction.getPendingTransactions()).rejects.toThrow(
        '事务日志损坏或不可安全恢复'
      );
      const stat = await fs.lstat(unsafePath);
      expect(kind === 'symlink' ? stat.isSymbolicLink() : stat.isDirectory()).toBe(true);
    });

    it('空日志读取后被有效事务替换时保留新文件并停止恢复', async () => {
      env = await createTestEnv();
      const transactionDir = path.join(env.homeDir, 'transactions');
      const sourcePath = path.join(transactionDir, 'legacy-empty.json');
      await fs.mkdir(transactionDir, { recursive: true });
      await fs.writeFile(sourcePath, '');
      const originalMove = journalFileRepository.moveIfIdentityMatches.bind(journalFileRepository);
      vi.spyOn(journalFileRepository, 'moveIfIdentityMatches').mockImplementationOnce(
        async (source, destination, identity) => {
          const replacementPath = path.join(env!.tempDir, 'replacement-transaction.json');
          await fs.writeFile(replacementPath, JSON.stringify({
            version: 1,
            id: 'legacy-empty',
            startTime: '2026-08-24T00:00:00.000Z',
            projectRoot: env!.projectDir,
            projectRealRoot: env!.projectDir,
            storeRoot: env!.storeDir,
            storeRealRoot: env!.storeDir,
            allowedProjectRoots: [env!.projectDir],
            allowedProjectRealRoots: [env!.projectDir],
            operations: [],
            status: 'pending',
          }));
          await fs.rename(replacementPath, source);
          return originalMove(source, destination, identity);
        }
      );
      const warningSpy = vi.spyOn(logger, 'warn');

      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow('旧版空事务日志隔离失败');

      await expect(fs.readFile(sourcePath, 'utf8').then(JSON.parse)).resolves.toMatchObject({
        id: 'legacy-empty',
        status: 'pending',
      });
      const warnings = warningSpy.mock.calls.flat().join('\n');
      expect(warnings).toContain('expected=device=');
      expect(warnings).toContain('actual=device=');
      expect(warnings).toContain('state=blocked');
    });

    it('损坏日志内容不进入异常消息和运行日志', async () => {
      env = await createTestEnv();
      const transactionDir = path.join(env.homeDir, 'transactions');
      const brokenPath = path.join(transactionDir, 'broken.json');
      await fs.mkdir(transactionDir, { recursive: true });
      await fs.writeFile(brokenPath, '{"secret-token":');
      const warningSpy = vi.spyOn(logger, 'warn');
      const debugSpy = vi.spyOn(logger, 'debug');

      let message = '';
      try {
        await Transaction.getPendingTransactions();
      } catch (err) {
        message = (err as Error).message;
      }

      expect(message).toContain('持久日志 JSON 格式无效');
      expect(message).not.toContain('secret-token');
      expect(warningSpy.mock.calls.flat().join('\n')).not.toContain('secret-token');
      expect(debugSpy.mock.calls.flat().join('\n')).not.toContain('secret-token');
      await expect(fs.readFile(brokenPath, 'utf8')).resolves.toBe('{"secret-token":');
    });

    it('项目路径准备仍在保存日志时拒绝提交并保持可回滚状态', async () => {
      env = await createTestEnv();
      const target = path.join(env.projectDir, 'replace-target');
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, 'sentinel.txt'), 'original');
      const transaction = await Transaction.start(env.projectDir, env.storeDir);
      const originalWrite = journalFileRepository.writeJson.bind(journalFileRepository);
      let releaseWrite!: () => void;
      let notifyWriteStarted!: () => void;
      const writeBlocked = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const writeStarted = new Promise<void>((resolve) => {
        notifyWriteStarted = resolve;
      });
      vi.spyOn(journalFileRepository, 'writeJson').mockImplementationOnce(async (...args) => {
        notifyWriteStarted();
        await writeBlocked;
        return originalWrite(...args);
      });

      const preparation = transaction.preparePathReplacement(target, 'layout-repair');
      await writeStarted;

      await expect(transaction.commit()).rejects.toThrow('仍有进行中的结构修改');
      expect(transaction.getStatus()).toBe('pending');
      await expect(fs.readFile(path.join(target, 'sentinel.txt'), 'utf8')).resolves.toBe('original');

      releaseWrite();
      await preparation;
      await expect(fs.access(target)).rejects.toThrow();
      await expect(transaction.rollback()).resolves.toEqual([]);
      await expect(fs.readFile(path.join(target, 'sentinel.txt'), 'utf8')).resolves.toBe('original');
    });

    it('并发准备两个项目路径时分配独立备份并保持日志可恢复', async () => {
      env = await createTestEnv();
      const firstTarget = path.join(env.projectDir, 'first-target');
      const secondTarget = path.join(env.projectDir, 'second-target');
      await fs.mkdir(firstTarget);
      await fs.mkdir(secondTarget);
      await fs.writeFile(path.join(firstTarget, 'sentinel.txt'), 'first');
      await fs.writeFile(path.join(secondTarget, 'sentinel.txt'), 'second');
      const transaction = await Transaction.start(env.projectDir, env.storeDir);

      await Promise.all([
        transaction.preparePathReplacement(firstTarget, 'layout-repair'),
        transaction.preparePathReplacement(secondTarget, 'layout-repair'),
      ]);

      const transactionDir = path.join(env.homeDir, 'transactions');
      const logPath = path.join(transactionDir, `${transaction.id}.json`);
      const stored = JSON.parse(await fs.readFile(logPath, 'utf8')) as {
        operations: Array<{ backup?: string; completed: boolean }>;
      };
      expect(stored.operations).toHaveLength(2);
      expect(stored.operations.map((operation) => operation.backup)).toEqual([
        path.join(
          env.projectDir,
          `.first-target.tanmi-dock-${transaction.id}-0-path-backup`
        ),
        path.join(
          env.projectDir,
          `.second-target.tanmi-dock-${transaction.id}-1-path-backup`
        ),
      ]);
      expect(stored.operations.every((operation) => operation.completed)).toBe(true);

      const recovered = await Transaction.recover(transaction.id);
      expect(recovered).not.toBeNull();
      await expect(recovered?.rollback()).resolves.toEqual([]);
      await expect(fs.readFile(path.join(firstTarget, 'sentinel.txt'), 'utf8')).resolves.toBe('first');
      await expect(fs.readFile(path.join(secondTarget, 'sentinel.txt'), 'utf8')).resolves.toBe('second');
    });

    it('Store 共享修复后项目事务失败时回滚项目并由下一次链接自行刷新', async () => {
      env = await createTestEnv();
      const libName = 'libSharedRepairRetry';
      const commit = 'sharedrepairretry123456789012345678901';
      const commitPath = path.join(env.storeDir, libName, commit);
      const targetPath = path.join(env.projectDir, '3rdparty', libName);
      await createMockStoreDataV2(env, {
        libName,
        commit,
        platforms: ['wasm'],
        referencedBy: [],
      });

      const initialTransaction = await Transaction.start(env.projectDir, env.storeDir);
      await new LinkProjectCoordinator(initialTransaction).apply({
        requestId: 'shared-repair-initial',
        stage: 'link-new',
        libName,
        commit,
        projectRoot: env.projectDir,
        targetPath,
        layout: 'platform',
        storeCommitPath: commitPath,
        platforms: ['wasm'],
      });
      await initialTransaction.commit();

      const repairedRootFile = path.join(commitPath, '_shared', 'FindRetry.cmake');
      await fs.writeFile(repairedRootFile, 'set(RETRY 1)');
      const repairedExistingFile = path.join(commitPath, '_shared', 'common.h');
      await fs.writeFile(repairedExistingFile, '// repaired common content');
      const failedProjectTransaction = await Transaction.start(env.projectDir, env.storeDir);
      await new LinkProjectCoordinator(failedProjectTransaction).apply({
        requestId: 'shared-repair-project-failure',
        stage: 'missing-batch',
        libName,
        commit,
        projectRoot: env.projectDir,
        targetPath,
        layout: 'platform',
        storeCommitPath: commitPath,
        platforms: ['wasm'],
        refreshSharedContent: true,
      });
      expect(failedProjectTransaction.getActiveArtifactPaths(targetPath).length)
        .toBeGreaterThan(0);
      await failedProjectTransaction.rollback();

      await expect(fs.readFile(repairedRootFile, 'utf8')).resolves.toBe('set(RETRY 1)');
      await expect(fs.access(path.join(targetPath, 'FindRetry.cmake'))).rejects.toThrow();
      await expect(fs.readFile(path.join(targetPath, 'common.h'), 'utf8'))
        .resolves.toContain(`// Common header for ${libName}`);

      const retryTransaction = await Transaction.start(env.projectDir, env.storeDir);
      const retryResult = await new LinkProjectCoordinator(retryTransaction).apply({
        requestId: 'shared-repair-project-retry',
        stage: 'top-level-existing',
        libName,
        commit,
        projectRoot: env.projectDir,
        targetPath,
        layout: 'platform',
        storeCommitPath: commitPath,
        platforms: ['wasm'],
      });
      await retryTransaction.commit();

      expect(retryResult).toMatchObject({ previousState: 'relink', changed: true });
      await expect(fs.readFile(path.join(targetPath, 'FindRetry.cmake'), 'utf8'))
        .resolves.toBe('set(RETRY 1)');
      await expect(fs.readFile(path.join(targetPath, 'common.h'), 'utf8'))
        .resolves.toBe('// repaired common content');
      expect(await isSymlink(path.join(targetPath, 'wasm'))).toBe(true);
    });

    it('文件快照仍在复制时拒绝回滚并在完成后恢复原文件', async () => {
      env = await createTestEnv();
      const target = path.join(env.homeDir, 'registry.json');
      await fs.writeFile(target, '{"state":"original"}');
      const transaction = await Transaction.start(env.projectDir, env.storeDir);
      const originalCopyFile = fs.copyFile.bind(fs);
      let releaseCopy!: () => void;
      let notifyCopyStarted!: () => void;
      const copyBlocked = new Promise<void>((resolve) => {
        releaseCopy = resolve;
      });
      const copyStarted = new Promise<void>((resolve) => {
        notifyCopyStarted = resolve;
      });
      vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (...args) => {
        notifyCopyStarted();
        await copyBlocked;
        return originalCopyFile(...args);
      });

      const preparation = transaction.prepareFileSnapshot(target, 'registry-save');
      await copyStarted;

      await expect(transaction.rollback()).rejects.toThrow('仍有进行中的结构修改');
      expect(transaction.getStatus()).toBe('pending');

      releaseCopy();
      await preparation;
      await fs.writeFile(target, '{"state":"changed"}');
      await expect(transaction.rollback()).resolves.toEqual([]);
      await expect(fs.readFile(target, 'utf8')).resolves.toBe('{"state":"original"}');
    });

    it('活动结构修改失败后释放登记并允许回滚已有操作', async () => {
      env = await createTestEnv();
      const target = path.join(env.projectDir, 'failed-replacement');
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, 'sentinel.txt'), 'original');
      const transaction = await Transaction.start(env.projectDir, env.storeDir);
      const originalRename = fs.rename.bind(fs);
      vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
        if (source === target && String(destination).includes(`tanmi-dock-${transaction.id}`)) {
          throw Object.assign(new Error('simulated replacement failure'), { code: 'EIO' });
        }
        return originalRename(source, destination);
      });

      await expect(
        transaction.preparePathReplacement(target, 'layout-repair')
      ).rejects.toThrow('simulated replacement failure');
      expect(transaction.getStatus()).toBe('pending');

      await expect(transaction.rollback()).resolves.toEqual([]);
      await expect(fs.readFile(path.join(target, 'sentinel.txt'), 'utf8')).resolves.toBe('original');
    });

    it('提交日志删除开始后拒绝保存且不重建日志', async () => {
      env = await createTestEnv();
      const transaction = await Transaction.start(env.projectDir, env.storeDir);
      const logPath = path.join(env.homeDir, 'transactions', `${transaction.id}.json`);
      const originalRemove = journalFileRepository.remove.bind(journalFileRepository);
      let releaseDelete!: () => void;
      const deleteBlocked = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      vi.spyOn(journalFileRepository, 'remove').mockImplementationOnce(async (...args) => {
        await deleteBlocked;
        return originalRemove(...args);
      });

      const commit = transaction.commit();
      await vi.waitFor(() => expect(journalFileRepository.remove).toHaveBeenCalledOnce());
      await expect(transaction.save()).rejects.toThrow('正在提交');
      await expect(transaction.rollback()).rejects.toThrow('已提交，拒绝回滚项目内容');

      releaseDelete();
      await commit;
      await expect(fs.access(logPath)).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await expect(fs.access(logPath)).rejects.toThrow();
    });
  });
});
