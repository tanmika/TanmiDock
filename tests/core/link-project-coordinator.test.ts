import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as linker from '../../src/core/linker.js';
import {
  isMaterializedStoreDirectory,
} from '../../src/core/store-write-protection.js';
import {
  LinkProjectCoordinator,
  classifyLinkStatus,
  resolveLinkedDependencyPlatforms,
  resolveLinkedPlatforms,
} from '../../src/core/link/project-coordinator.js';
import {
  StaleLinkedDependencyError,
  type LinkProjectTransaction,
} from '../../src/core/link/types.js';
import { setLogLevel } from '../../src/utils/logger.js';
import { createGeneralLayoutPolicy } from '../../src/core/link/general-layout-policy.js';
import { EXIT_CODES } from '../../src/utils/exit-codes.js';

class RecordingTransaction implements LinkProjectTransaction {
  readonly id = 'project-coordinator-test';
  readonly allowedRoots: string[][] = [];
  readonly prepared: Array<{ target: string; source?: string }> = [];
  activePreparations = 0;
  maxActivePreparations = 0;
  preparationDelay = 0;
  preparationError?: Error;

  async allowProjectRoots(projectRoots: string[]): Promise<void> {
    this.allowedRoots.push([...projectRoots]);
  }

  async preparePathReplacement(target: string, source?: string): Promise<void> {
    this.activePreparations++;
    this.maxActivePreparations = Math.max(
      this.maxActivePreparations,
      this.activePreparations
    );
    try {
      if (this.preparationDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.preparationDelay));
      }
      if (this.preparationError) throw this.preparationError;
      this.prepared.push({ target, source });
      await fs.rm(target, { recursive: true, force: true });
    } finally {
      this.activePreparations--;
    }
  }

  getActiveArtifactPaths(): string[] {
    return [];
  }
}

describe('LinkProjectCoordinator', () => {
  let root: string;
  let projectRoot: string;
  let storeRoot: string;
  let transaction: RecordingTransaction;
  let coordinator: LinkProjectCoordinator;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'link-project-coordinator-'));
    projectRoot = path.join(root, 'project');
    storeRoot = path.join(root, 'store');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(storeRoot, { recursive: true });
    transaction = new RecordingTransaction();
    coordinator = new LinkProjectCoordinator(transaction);
  });

  afterEach(async () => {
    setLogLevel('info');
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function createPlatformStore(
    libName: string,
    commit: string,
    platforms: string[] = ['macOS']
  ): Promise<string> {
    const commitPath = path.join(storeRoot, libName, commit);
    for (const platform of platforms) {
      await fs.mkdir(path.join(commitPath, platform), { recursive: true });
      await fs.writeFile(path.join(commitPath, platform, 'library.a'), platform);
    }
    await fs.mkdir(path.join(commitPath, '_shared'), { recursive: true });
    await fs.writeFile(path.join(commitPath, '_shared', 'config.h'), commit);
    return commitPath;
  }

  async function createGeneralStore(libName: string, commit: string): Promise<string> {
    const sharedPath = path.join(storeRoot, libName, commit, '_shared');
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'config.h'), commit);
    return sharedPath;
  }

  it('事务准备后创建平台链接并返回真实平台', async () => {
    const commitPath = await createPlatformStore('platform-lib', 'commit-a', [
      'macOS',
      'android',
    ]);
    const targetPath = path.join(projectRoot, '3rdparty', 'platform-lib');

    const result = await coordinator.apply({
      requestId: 'single-platform',
      stage: 'top-level-existing',
      libName: 'platform-lib',
      commit: 'commit-a',
      projectRoot,
      projectHash: 'project-a',
      linkedPath: '3rdparty/platform-lib',
      targetPath,
      layout: 'platform',
      storeCommitPath: commitPath,
      platforms: ['macOS', 'android'],
    });
    const retained = await coordinator.apply({
      requestId: 'single-platform-repeat',
      stage: 'top-level-existing',
      libName: 'platform-lib',
      commit: 'commit-a',
      projectRoot,
      targetPath,
      layout: 'platform',
      storeCommitPath: commitPath,
      platforms: ['macOS', 'android'],
    });

    expect(transaction.prepared).toEqual([{ target: targetPath, source: commitPath }]);
    expect(result).toMatchObject({
      status: 'completed',
      layout: 'platform',
      linkedPlatforms: ['android', 'macOS'],
      previousState: 'link_new',
      changed: true,
    });
    expect(retained).toMatchObject({ previousState: 'linked', changed: false });
    await expect(
      resolveLinkedPlatforms({
        libName: 'platform-lib',
        commit: 'commit-a',
        localPath: targetPath,
        storeCommitPath: commitPath,
      })
    ).resolves.toEqual(['android', 'macOS']);
  });

  it('平台请求缺少目标平台时在目录分类和事务写入前停止', async () => {
    const commitPath = await createPlatformStore('empty-platform-lib', 'commit-empty');
    const targetPath = path.join(projectRoot, '3rdparty', 'empty-platform-lib');
    const lstat = vi.spyOn(fs, 'lstat');
    const linkLib = vi.spyOn(linker, 'linkLib');

    await expect(
      coordinator.apply({
        requestId: 'empty-platform-request',
        stage: 'link-new',
        libName: 'empty-platform-lib',
        commit: 'commit-empty',
        projectRoot,
        targetPath,
        layout: 'platform',
        storeCommitPath: commitPath,
        platforms: [],
      })
    ).rejects.toThrow('平台链接请求缺少目标平台');

    expect(transaction.prepared).toEqual([]);
    expect(lstat).not.toHaveBeenCalled();
    expect(linkLib).not.toHaveBeenCalled();
    await expect(fs.access(targetPath)).rejects.toThrow();
  });

  it('事务准备失败时保留原异常并且不调用平台链接器', async () => {
    setLogLevel('debug');
    const commitPath = await createPlatformStore('prepare-failure-lib', 'commit-prepare');
    const targetPath = path.join(projectRoot, '3rdparty', 'prepare-failure-lib');
    const preparationError = Object.assign(new Error('prepare permission denied'), {
      code: 'EACCES',
    });
    transaction.preparationError = preparationError;
    const linkLib = vi.spyOn(linker, 'linkLib');
    const debugLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      coordinator.apply({
        requestId: 'prepare-failure',
        stage: 'link-new',
        libName: 'prepare-failure-lib',
        commit: 'commit-prepare',
        projectRoot,
        targetPath,
        layout: 'platform',
        storeCommitPath: commitPath,
        platforms: ['macOS'],
      })
    ).rejects.toBe(preparationError);

    expect(transaction.prepared).toEqual([]);
    expect(linkLib).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
    const output = debugLog.mock.calls.flat().join('\n');
    expect(output).toContain('单目标处理失败');
    expect(output).toContain(`source=${commitPath}`);
    expect(output).toContain('platforms=macOS');
    expect(output).toContain('code=EACCES');
  });

  it('平台链接器失败时保留事务准备状态并向上传递异常', async () => {
    const commitPath = await createPlatformStore('platform-failure-lib', 'commit-platform');
    const targetPath = path.join(projectRoot, '3rdparty', 'platform-failure-lib');
    const linkerError = Object.assign(new Error('platform linker failed'), { code: 'EIO' });
    vi.spyOn(linker, 'linkLib').mockRejectedValueOnce(linkerError);

    await expect(
      coordinator.apply({
        requestId: 'platform-linker-failure',
        stage: 'link-new',
        libName: 'platform-failure-lib',
        commit: 'commit-platform',
        projectRoot,
        targetPath,
        layout: 'platform',
        storeCommitPath: commitPath,
        platforms: ['macOS'],
      })
    ).rejects.toBe(linkerError);

    expect(transaction.prepared).toEqual([{ target: targetPath, source: commitPath }]);
  });

  it('General 链接器失败时保留事务准备状态并向上传递异常', async () => {
    const sharedPath = await createGeneralStore('general-failure-lib', 'commit-general');
    const targetPath = path.join(projectRoot, '3rdparty', 'general-failure-lib');
    const linkerError = Object.assign(new Error('general linker failed'), { code: 'EIO' });
    vi.spyOn(linker, 'linkGeneral').mockRejectedValueOnce(linkerError);

    await expect(
      coordinator.apply({
        requestId: 'general-linker-failure',
        stage: 'link-new',
        libName: 'general-failure-lib',
        commit: 'commit-general',
        projectRoot,
        targetPath,
        layout: 'general',
        storeSharedPath: sharedPath,
      })
    ).rejects.toBe(linkerError);

    expect(transaction.prepared).toEqual([{ target: targetPath, source: sharedPath }]);
  });

  it('创建 General 受管副本并在重复请求时保持目录不变', async () => {
    const sharedPath = await createGeneralStore('general-lib', 'commit-b');
    const targetPath = path.join(projectRoot, '3rdparty', 'general-lib');
    const request = {
      requestId: 'single-general',
      stage: 'link-new',
      libName: 'general-lib',
      commit: 'commit-b',
      projectRoot,
      targetPath,
      layout: 'general' as const,
      storeSharedPath: sharedPath,
    };

    const created = await coordinator.apply(request);
    const retained = await coordinator.apply({ ...request, requestId: 'single-general-repeat' });

    expect(created.changed).toBe(true);
    expect(retained).toMatchObject({
      linkedPlatforms: ['general'],
      previousState: 'managed-copy',
      changed: false,
    });
    expect(transaction.prepared).toHaveLength(1);
    await expect(isMaterializedStoreDirectory(targetPath, sharedPath)).resolves.toBe(true);
  });

  it('保留未受管 General 目录并停止处理', async () => {
    const sharedPath = await createGeneralStore('general-lib', 'commit-c');
    const targetPath = path.join(projectRoot, '3rdparty', 'general-lib');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'user.txt'), 'keep');

    await expect(
      coordinator.apply({
        requestId: 'general-conflict',
        stage: 'top-level-existing',
        libName: 'general-lib',
        commit: 'commit-c',
        projectRoot,
        targetPath,
        layout: 'general',
        storeSharedPath: sharedPath,
      })
    ).rejects.toThrow('未受管内容');

    expect(transaction.prepared).toEqual([]);
    await expect(fs.readFile(path.join(targetPath, 'user.txt'), 'utf8')).resolves.toBe('keep');
  });

  it('接管内容与 Store 一致但缺少标记的 General 目录', async () => {
    const sharedPath = await createGeneralStore('general-lib', 'commit-e');
    const targetPath = path.join(projectRoot, '3rdparty', 'general-lib');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.copyFile(path.join(sharedPath, 'config.h'), path.join(targetPath, 'config.h'));

    await expect(
      classifyLinkStatus(targetPath, path.dirname(sharedPath), true, [])
    ).resolves.toBe('relink');
    const result = await coordinator.apply({
      requestId: 'general-adopt',
      stage: 'top-level-existing',
      libName: 'general-lib',
      commit: 'commit-e',
      projectRoot,
      targetPath,
      layout: 'general',
      storeSharedPath: sharedPath,
    });

    expect(result).toMatchObject({
      status: 'completed',
      previousState: 'unmanaged-identical-copy',
      changed: true,
    });
    expect(transaction.prepared).toEqual([{ target: targetPath, source: sharedPath }]);
    await expect(isMaterializedStoreDirectory(targetPath, sharedPath)).resolves.toBe(true);
  });

  it('未受管 General 目录内容不一致时报告原因', async () => {
    const sharedPath = await createGeneralStore('general-lib', 'commit-f');
    const targetPath = path.join(projectRoot, '3rdparty', 'general-lib');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'config.h'), 'edited');

    await expect(
      classifyLinkStatus(targetPath, path.dirname(sharedPath), true, [])
    ).rejects.toThrow(`General 链接: ${targetPath}（共享项内容不匹配: config.h）`);
    await expect(fs.readFile(path.join(targetPath, 'config.h'), 'utf8')).resolves.toBe('edited');
  });

  describe('General 布局 --soft/--hard/--force', () => {
    const generalRequest = (
      libName: string,
      commit: string,
      sharedPath: string,
      targetPath: string
    ) => ({
      requestId: `layout:${libName}`,
      stage: 'top-level-existing' as const,
      libName,
      commit,
      projectRoot,
      targetPath,
      layout: 'general' as const,
      storeSharedPath: sharedPath,
    });

    it('--soft 把受管副本换成指向 Store 的符号链接', async () => {
      const sharedPath = await createGeneralStore('soft-lib', 'commit-s1');
      const targetPath = path.join(projectRoot, '3rdparty', 'soft-lib');
      await coordinator.apply(generalRequest('soft-lib', 'commit-s1', sharedPath, targetPath));
      await expect(isMaterializedStoreDirectory(targetPath, sharedPath)).resolves.toBe(true);

      const soft = new LinkProjectCoordinator(
        transaction,
        createGeneralLayoutPolicy({ soft: ['soft-lib'] })
      );
      const result = await soft.apply(
        generalRequest('soft-lib', 'commit-s1', sharedPath, targetPath)
      );

      expect(result).toMatchObject({ previousState: 'managed-copy', changed: true });
      expect((await fs.lstat(targetPath)).isSymbolicLink()).toBe(true);
      expect(await fs.realpath(targetPath)).toBe(await fs.realpath(sharedPath));
    });

    it('--soft 新建时直接创建符号链接，再次执行保持不变', async () => {
      const sharedPath = await createGeneralStore('soft-new', 'commit-s2');
      const targetPath = path.join(projectRoot, '3rdparty', 'soft-new');
      const soft = new LinkProjectCoordinator(
        transaction,
        createGeneralLayoutPolicy({ soft: ['all'] })
      );

      await soft.apply(generalRequest('soft-new', 'commit-s2', sharedPath, targetPath));
      expect((await fs.lstat(targetPath)).isSymbolicLink()).toBe(true);

      const again = await soft.apply(
        generalRequest('soft-new', 'commit-s2', sharedPath, targetPath)
      );
      expect(again).toMatchObject({ previousState: 'legacy-store-link', changed: false });
    });

    it('不带参数时保留已有符号链接，--hard 时换成受管副本', async () => {
      const sharedPath = await createGeneralStore('hard-lib', 'commit-h1');
      const targetPath = path.join(projectRoot, '3rdparty', 'hard-lib');
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.symlink(sharedPath, targetPath, 'dir');

      const kept = await coordinator.apply(
        generalRequest('hard-lib', 'commit-h1', sharedPath, targetPath)
      );
      expect(kept).toMatchObject({ previousState: 'legacy-store-link', changed: false });
      expect((await fs.lstat(targetPath)).isSymbolicLink()).toBe(true);

      const hard = new LinkProjectCoordinator(
        transaction,
        createGeneralLayoutPolicy({ hard: ['hard-lib'] })
      );
      const converted = await hard.apply(
        generalRequest('hard-lib', 'commit-h1', sharedPath, targetPath)
      );
      expect(converted).toMatchObject({ previousState: 'legacy-store-link', changed: true });
      expect((await fs.lstat(targetPath)).isSymbolicLink()).toBe(false);
      await expect(isMaterializedStoreDirectory(targetPath, sharedPath)).resolves.toBe(true);
    });

    it('--force 先把有本地修改的目录备份到 backups 再覆盖', async () => {
      const home = path.join(root, 'home');
      const originalHome = process.env.TANMI_DOCK_HOME;
      process.env.TANMI_DOCK_HOME = home;
      try {
        const sharedPath = await createGeneralStore('forced-lib', 'commit-f1');
        const targetPath = path.join(projectRoot, '3rdparty', 'forced-lib');
        await fs.mkdir(targetPath, { recursive: true });
        await fs.writeFile(path.join(targetPath, 'config.h'), 'edited');
        const policy = createGeneralLayoutPolicy({ soft: ['forced-lib'], force: true, yes: true });

        await expect(
          classifyLinkStatus(targetPath, path.dirname(sharedPath), true, [], policy)
        ).resolves.toBe('relink');
        const forced = new LinkProjectCoordinator(transaction, policy);
        const result = await forced.apply(
          generalRequest('forced-lib', 'commit-f1', sharedPath, targetPath)
        );

        expect(result).toMatchObject({ previousState: 'physical-directory', changed: true });
        expect((await fs.lstat(targetPath)).isSymbolicLink()).toBe(true);
        const [backupRun] = await fs.readdir(path.join(home, 'backups'));
        const backupFile = path.join(
          home, 'backups', backupRun, path.basename(projectRoot),
          '3rdparty', 'forced-lib', 'config.h'
        );
        await expect(fs.readFile(backupFile, 'utf8')).resolves.toBe('edited');
      } finally {
        if (originalHome === undefined) delete process.env.TANMI_DOCK_HOME;
        else process.env.TANMI_DOCK_HOME = originalHome;
      }
    });

    it('未获授权时 --soft 也不会覆盖有本地修改的目录，并提示 --force', async () => {
      const sharedPath = await createGeneralStore('kept-lib', 'commit-k1');
      const targetPath = path.join(projectRoot, '3rdparty', 'kept-lib');
      await fs.mkdir(targetPath, { recursive: true });
      await fs.writeFile(path.join(targetPath, 'config.h'), 'edited');
      const policy = createGeneralLayoutPolicy({ soft: ['kept-lib'], yes: true });

      await expect(
        classifyLinkStatus(targetPath, path.dirname(sharedPath), true, [], policy)
      ).rejects.toThrow('可加 --force 备份原目录并覆盖');
      await expect(
        new LinkProjectCoordinator(transaction, policy).apply(
          generalRequest('kept-lib', 'commit-k1', sharedPath, targetPath)
        )
      ).rejects.toThrow('未受管内容');
      expect(transaction.prepared).toEqual([]);
      await expect(fs.readFile(path.join(targetPath, 'config.h'), 'utf8')).resolves.toBe('edited');
    });
  });

  it('本地 General 吸收完成后可以事务化替换原目录', async () => {
    const sharedPath = await createGeneralStore('absorbed-general', 'commit-d');
    const targetPath = path.join(projectRoot, '3rdparty', 'absorbed-general');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.writeFile(path.join(targetPath, 'local.txt'), 'absorbed');

    const result = await coordinator.apply({
      requestId: 'absorbed-general',
      stage: 'top-level-local',
      libName: 'absorbed-general',
      commit: 'commit-d',
      projectRoot,
      targetPath,
      layout: 'general',
      storeSharedPath: sharedPath,
      replacementAuthorization: 'verified-local-absorb',
    });

    expect(result.changed).toBe(true);
    expect(transaction.prepared).toEqual([{ target: targetPath, source: sharedPath }]);
    await expect(isMaterializedStoreDirectory(targetPath, sharedPath)).resolves.toBe(true);
  });

  it('General 转平台批次缺少目标平台时在目录检查和事务写入前停止', async () => {
    const sharedPath = await createGeneralStore('empty-batch-lib', 'commit-empty-batch');
    const targetPath = path.join(projectRoot, '3rdparty', 'empty-batch-lib');
    const lstat = vi.spyOn(fs, 'lstat');
    const linkLib = vi.spyOn(linker, 'linkLib');

    await expect(
      coordinator.prepareBatch({
        requestId: 'empty-platform-batch',
        stage: 'layout-conversion',
        direction: 'general-to-platform',
        targets: [{
          direction: 'general-to-platform',
          libName: 'empty-batch-lib',
          commit: 'commit-empty-batch',
          projectRoot,
          projectHash: 'project-empty-batch',
          linkedPath: '3rdparty/empty-batch-lib',
          targetPath,
          oldSharedPath: sharedPath,
          platforms: [],
        }],
      })
    ).rejects.toThrow('平台布局转换目标缺少平台');

    expect(lstat).not.toHaveBeenCalled();
    expect(transaction.allowedRoots).toEqual([]);
    expect(transaction.prepared).toEqual([]);
    expect(linkLib).not.toHaveBeenCalled();
  });

  it('平台转 General 先检查全部目标，再授权项目范围和统一备份', async () => {
    const commitPath = await createPlatformStore('layout-lib', 'commit-e');
    const sharedPath = path.join(commitPath, '_shared');
    const firstTarget = path.join(projectRoot, '3rdparty', 'layout-lib');
    const otherProject = path.join(root, 'other-project');
    const secondTarget = path.join(otherProject, 'vendor', 'layout-lib');
    await linker.linkLib(firstTarget, commitPath, ['macOS']);
    await fs.mkdir(secondTarget, { recursive: true });
    await fs.writeFile(path.join(secondTarget, 'unmanaged.txt'), 'keep');

    await expect(
      coordinator.prepareBatch({
        requestId: 'platform-to-general-conflict',
        stage: 'layout-conversion',
        direction: 'platform-to-general',
        targets: [
          {
            direction: 'platform-to-general',
            libName: 'layout-lib',
            commit: 'commit-e',
            projectRoot,
            projectHash: 'project-a',
            linkedPath: '3rdparty/layout-lib',
            targetPath: firstTarget,
            storeCommitPath: commitPath,
            expectedSharedPath: sharedPath,
            oldPlatforms: ['macOS'],
          },
          {
            direction: 'platform-to-general',
            libName: 'layout-lib',
            commit: 'commit-e',
            projectRoot: otherProject,
            projectHash: 'project-b',
            linkedPath: 'vendor/layout-lib',
            targetPath: secondTarget,
            storeCommitPath: commitPath,
            expectedSharedPath: sharedPath,
            oldPlatforms: ['macOS'],
          },
        ],
      })
    ).rejects.toThrow('未受管内容');

    expect(transaction.allowedRoots).toEqual([]);
    expect(transaction.prepared).toEqual([]);
    await expect(resolveLinkedPlatforms({
      libName: 'layout-lib', commit: 'commit-e', localPath: firstTarget,
      storeCommitPath: commitPath,
    })).resolves.toEqual(['macOS']);
  });

  it('在批量准备和 Store 转换之间保持清晰边界，再创建 General 副本', async () => {
    const commitPath = await createPlatformStore('layout-lib', 'commit-f');
    const sharedPath = path.join(commitPath, '_shared');
    const firstTarget = path.join(projectRoot, '3rdparty', 'layout-lib');
    const secondProject = path.join(root, 'second-project');
    const secondTarget = path.join(secondProject, '3rdparty', 'layout-lib');
    await linker.linkLib(firstTarget, commitPath, ['macOS']);
    await linker.linkLib(secondTarget, commitPath, ['macOS']);

    const prepared = await coordinator.prepareBatch({
      requestId: 'platform-to-general',
      stage: 'layout-conversion',
      direction: 'platform-to-general',
      targets: [firstTarget, secondTarget].map((targetPath, index) => ({
        direction: 'platform-to-general' as const,
        libName: 'layout-lib',
        commit: 'commit-f',
        projectRoot: index === 0 ? projectRoot : secondProject,
        projectHash: `project-${index}`,
        linkedPath: '3rdparty/layout-lib',
        targetPath,
        storeCommitPath: commitPath,
        expectedSharedPath: sharedPath,
        oldPlatforms: ['macOS'],
      })),
    });

    expect(transaction.allowedRoots).toEqual([[projectRoot, secondProject]]);
    expect(transaction.prepared.map((item) => item.target)).toEqual([
      firstTarget,
      secondTarget,
    ]);
    await expect(fs.access(firstTarget)).rejects.toThrow();

    // 此处代表调用方在两个协调器阶段之间完成 Store 布局转换。
    const outcome = await coordinator.applyPreparedBatch({ prepared, sourcePath: sharedPath });

    expect(outcome.targets.map((item) => item.linkedPlatforms)).toEqual([
      ['general'],
      ['general'],
    ]);
    await expect(isMaterializedStoreDirectory(firstTarget, sharedPath)).resolves.toBe(true);
    await expect(isMaterializedStoreDirectory(secondTarget, sharedPath)).resolves.toBe(true);
  });

  it('平台转 General 批次拒绝与预检身份不同的 Store 来源', async () => {
    const commitPath = await createPlatformStore('layout-source-lib', 'commit-source-a');
    const sharedPath = path.join(commitPath, '_shared');
    const targetPath = path.join(projectRoot, '3rdparty', 'layout-source-lib');
    await linker.linkLib(targetPath, commitPath, ['macOS']);
    const prepared = await coordinator.prepareBatch({
      requestId: 'platform-to-general-source-mismatch',
      stage: 'layout-conversion',
      direction: 'platform-to-general',
      targets: [{
        direction: 'platform-to-general',
        libName: 'layout-source-lib',
        commit: 'commit-source-a',
        projectRoot,
        projectHash: 'project-source-a',
        linkedPath: '3rdparty/layout-source-lib',
        targetPath,
        storeCommitPath: commitPath,
        expectedSharedPath: sharedPath,
        oldPlatforms: ['macOS'],
      }],
    });
    const otherSharedPath = await createGeneralStore(
      'layout-source-lib',
      'commit-source-other'
    );
    const linkGeneral = vi.spyOn(linker, 'linkGeneral');

    await expect(
      coordinator.applyPreparedBatch({ prepared, sourcePath: otherSharedPath })
    ).rejects.toThrow('批次来源与预检不一致');
    expect(linkGeneral).not.toHaveBeenCalled();
  });

  it('General 转平台接受受管副本和缺失目录并按项目平台重建', async () => {
    const sharedPath = await createGeneralStore('reverse-layout', 'commit-g');
    const commitPath = path.dirname(sharedPath);
    const firstTarget = path.join(projectRoot, '3rdparty', 'reverse-layout');
    const secondProject = path.join(root, 'second-project');
    const secondTarget = path.join(secondProject, '3rdparty', 'reverse-layout');
    await linker.linkGeneral(firstTarget, sharedPath);

    const prepared = await coordinator.prepareBatch({
      requestId: 'general-to-platform',
      stage: 'layout-conversion',
      direction: 'general-to-platform',
      targets: [
        {
          direction: 'general-to-platform',
          libName: 'reverse-layout',
          commit: 'commit-g',
          projectRoot,
          projectHash: 'project-a',
          linkedPath: '3rdparty/reverse-layout',
          targetPath: firstTarget,
          oldSharedPath: sharedPath,
          platforms: ['macOS'],
        },
        {
          direction: 'general-to-platform',
          libName: 'reverse-layout',
          commit: 'commit-g',
          projectRoot: secondProject,
          projectHash: 'project-b',
          linkedPath: '3rdparty/reverse-layout',
          targetPath: secondTarget,
          oldSharedPath: sharedPath,
          platforms: ['android'],
        },
      ],
    });
    await fs.mkdir(path.join(commitPath, 'macOS'), { recursive: true });
    await fs.mkdir(path.join(commitPath, 'android'), { recursive: true });
    await fs.writeFile(path.join(commitPath, 'macOS', 'library.a'), 'macOS');
    await fs.writeFile(path.join(commitPath, 'android', 'library.a'), 'android');

    const result = await coordinator.applyPreparedBatch({ prepared, sourcePath: commitPath });

    expect(result.targets.map((item) => item.linkedPlatforms)).toEqual([
      ['macOS'],
      ['android'],
    ]);
  });

  it('General 转平台批次拒绝与预检身份不同的 Store 版本目录', async () => {
    const sharedPath = await createGeneralStore('reverse-source-lib', 'commit-source-b');
    const targetPath = path.join(projectRoot, '3rdparty', 'reverse-source-lib');
    await linker.linkGeneral(targetPath, sharedPath);
    const prepared = await coordinator.prepareBatch({
      requestId: 'general-to-platform-source-mismatch',
      stage: 'layout-conversion',
      direction: 'general-to-platform',
      targets: [{
        direction: 'general-to-platform',
        libName: 'reverse-source-lib',
        commit: 'commit-source-b',
        projectRoot,
        projectHash: 'project-source-b',
        linkedPath: '3rdparty/reverse-source-lib',
        targetPath,
        oldSharedPath: sharedPath,
        platforms: ['macOS'],
      }],
    });
    const otherCommitPath = await createPlatformStore(
      'reverse-source-lib',
      'commit-source-other',
      ['macOS']
    );
    const linkLib = vi.spyOn(linker, 'linkLib');

    await expect(
      coordinator.applyPreparedBatch({ prepared, sourcePath: otherCommitPath })
    ).rejects.toThrow('批次来源与预检不一致');
    expect(linkLib).not.toHaveBeenCalled();
  });

  it('真实来源不匹配时保留 StaleLinkedDependencyError', async () => {
    const expectedCommit = await createPlatformStore('stale-lib', 'commit-h');
    const otherCommit = await createPlatformStore('stale-lib', 'commit-other');
    const targetPath = path.join(projectRoot, '3rdparty', 'stale-lib');
    await linker.linkLib(targetPath, otherCommit, ['macOS']);

    await expect(
      resolveLinkedPlatforms({
        libName: 'stale-lib',
        commit: 'commit-h',
        localPath: targetPath,
        storeCommitPath: expectedCommit,
      })
    ).rejects.toBeInstanceOf(StaleLinkedDependencyError);
  });

  it.each([
    { code: 'EACCES', exitCode: EXIT_CODES.NOPERM },
    { code: 'EPERM', exitCode: EXIT_CODES.NOPERM },
    { code: 'EIO', exitCode: EXIT_CODES.IOERR },
    { code: undefined, exitCode: EXIT_CODES.SOFTWARE },
  ])('真实平台读取发生 $code 时保留对应命令退出码', async ({ code, exitCode }) => {
    const commitPath = await createPlatformStore('read-failure-lib', 'commit-read');
    const targetPath = path.join(projectRoot, '3rdparty', 'read-failure-lib');
    await linker.linkLib(targetPath, commitPath, ['macOS']);
    const failure = new Error('simulated read failure') as NodeJS.ErrnoException;
    if (code) failure.code = code;
    vi.spyOn(fs, 'readlink').mockRejectedValueOnce(failure);

    await expect(resolveLinkedPlatforms({
      libName: 'read-failure-lib',
      commit: 'commit-read',
      localPath: targetPath,
      storeCommitPath: commitPath,
    })).rejects.toMatchObject({ exitCode });
  });

  it('General 来源核对接受受管副本并拒绝来源已经变化的副本', async () => {
    const expectedShared = await createGeneralStore('general-source', 'commit-i');
    const otherShared = await createGeneralStore('general-source', 'commit-other');
    const targetPath = path.join(projectRoot, '3rdparty', 'general-source');
    await linker.linkGeneral(targetPath, expectedShared);

    await expect(resolveLinkedDependencyPlatforms({
      libName: 'general-source', commit: 'commit-i', localPath: targetPath,
      storeCommitPath: path.dirname(expectedShared), isGeneral: true,
    })).resolves.toEqual(['general']);
    await expect(resolveLinkedDependencyPlatforms({
      libName: 'general-source', commit: 'commit-other', localPath: targetPath,
      storeCommitPath: path.dirname(otherShared), isGeneral: true,
    })).rejects.toBeInstanceOf(StaleLinkedDependencyError);
  });

  it('事务化清理额外平台、空目录和指定项目路径', async () => {
    const commitPath = await createPlatformStore('cleanup-lib', 'commit-j', [
      'macOS',
      'android',
    ]);
    const targetPath = path.join(projectRoot, '3rdparty', 'cleanup-lib');
    await linker.linkLib(targetPath, commitPath, ['macOS', 'android']);
    await coordinator.cleanupExtraPlatforms({
      requestId: 'extra-cleanup', stage: 'top-level-existing',
      libName: 'cleanup-lib', commit: 'commit-j', projectRoot, targetPath,
      desiredPlatforms: ['macOS'],
    });
    await expect(fs.access(path.join(targetPath, 'android'))).rejects.toThrow();
    await expect(fs.access(path.join(targetPath, 'macOS'))).resolves.toBeUndefined();

    const emptyPath = path.join(projectRoot, '3rdparty', 'empty-lib');
    await fs.mkdir(emptyPath, { recursive: true });
    await expect(coordinator.cleanupEmptyDirectory({
      requestId: 'empty-cleanup', stage: 'unavailable',
      libName: 'empty-lib', commit: 'commit-empty', projectRoot,
      targetPath: emptyPath, reason: 'empty-directory-cleanup',
    })).resolves.toBe(true);

    const removePath = path.join(projectRoot, 'generated', 'remove-me');
    await fs.mkdir(removePath, { recursive: true });
    await fs.writeFile(path.join(removePath, 'file.txt'), 'content');
    await expect(coordinator.removeProjectPath({
      requestId: 'path-remove', stage: 'nested-action',
      libName: 'cleanup-lib', commit: 'commit-j', projectRoot,
      targetPath: removePath, reason: 'nested-path-cleanup',
    })).resolves.toBe(true);

    expect(transaction.prepared.map((item) => item.target)).toEqual([
      path.join(targetPath, 'android'),
      emptyPath,
      removePath,
    ]);
  });

  it('协调器内部串行执行并发写请求', async () => {
    transaction.preparationDelay = 20;
    const first = path.join(projectRoot, 'first-empty');
    const second = path.join(projectRoot, 'second-empty');
    await fs.mkdir(first, { recursive: true });
    await fs.mkdir(second, { recursive: true });
    const requestBase = {
      stage: 'cleanup', libName: 'serial-lib', commit: 'commit-k', projectRoot,
      reason: 'empty-directory-cleanup',
    };

    await Promise.all([
      coordinator.cleanupEmptyDirectory({
        ...requestBase, requestId: 'serial-first', targetPath: first,
      }),
      coordinator.cleanupEmptyDirectory({
        ...requestBase, requestId: 'serial-second', targetPath: second,
      }),
    ]);

    expect(transaction.maxActivePreparations).toBe(1);
    expect(transaction.prepared.map((item) => item.target)).toEqual([first, second]);
  });

  it('日志包含请求、依赖、项目、事务、状态和最终输出', async () => {
    setLogLevel('debug');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sharedPath = await createGeneralStore('logged-lib', 'commit-l');
    const targetPath = path.join(projectRoot, '3rdparty', 'logged-lib');

    await coordinator.apply({
      requestId: 'logged-request', stage: 'link-new',
      libName: 'logged-lib', commit: 'commit-l', projectRoot,
      projectHash: 'logged-project', linkedPath: '3rdparty/logged-lib', targetPath,
      layout: 'general', storeSharedPath: sharedPath,
    });

    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain('request=logged-request');
    expect(output).toContain('lib=logged-lib');
    expect(output).toContain('commit=commit-l');
    expect(output).toContain('project=logged-project');
    expect(output).toContain('transaction=project-coordinator-test');
    expect(output).toContain(`source=${sharedPath}`);
    expect(output).toContain('platforms=general');
    expect(output).toContain('output=managed-copy');
  });

  it('分类函数保持平台和 General 的既有状态语义', async () => {
    const platformCommit = await createPlatformStore('classify-platform', 'commit-m');
    const platformTarget = path.join(projectRoot, '3rdparty', 'classify-platform');
    expect(await classifyLinkStatus(
      platformTarget, platformCommit, false, ['macOS']
    )).toBe('link_new');
    await linker.linkLib(platformTarget, platformCommit, ['macOS']);
    expect(await classifyLinkStatus(
      platformTarget, platformCommit, false, ['macOS']
    )).toBe('linked');

    const generalShared = await createGeneralStore('classify-general', 'commit-n');
    const generalTarget = path.join(projectRoot, '3rdparty', 'classify-general');
    await linker.linkGeneral(generalTarget, generalShared);
    expect(await classifyLinkStatus(
      generalTarget, path.dirname(generalShared), true, ['general']
    )).toBe('linked');
  });

  it('Store 共享内容替换后只刷新共享视图并保留项目可变缓存', async () => {
    const commitPath = await createPlatformStore('shared-refresh', 'commit-o');
    const targetPath = path.join(projectRoot, '3rdparty', 'shared-refresh');
    await fs.mkdir(path.join(commitPath, '_shared', '.cache'), { recursive: true });
    await fs.writeFile(path.join(commitPath, '_shared', '.cache', 'store.cache'), 'store');
    await coordinator.apply({
      requestId: 'shared-refresh-initial', stage: 'link-new',
      libName: 'shared-refresh', commit: 'commit-o', projectRoot, targetPath,
      layout: 'platform', storeCommitPath: commitPath, platforms: ['macOS'],
    });
    expect(await fs.readFile(path.join(targetPath, 'config.h'), 'utf-8')).toBe('commit-o');
    const platformTargetBefore = await fs.readlink(path.join(targetPath, 'macOS'));
    await fs.writeFile(path.join(targetPath, '.cache', 'project.cache'), 'project');

    await fs.writeFile(path.join(commitPath, '_shared', 'config.h'), 'commit-o-repaired');
    const result = await coordinator.apply({
      requestId: 'shared-refresh-repair', stage: 'missing-batch',
      libName: 'shared-refresh', commit: 'commit-o', projectRoot, targetPath,
      layout: 'platform', storeCommitPath: commitPath, platforms: ['macOS'],
      refreshSharedContent: true,
    });

    expect(result.changed).toBe(true);
    expect(result.previousState).toBe('relink');
    expect(await fs.readFile(path.join(targetPath, 'config.h'), 'utf-8'))
      .toBe('commit-o-repaired');
    expect(await fs.readFile(path.join(targetPath, '.cache', 'project.cache'), 'utf-8'))
      .toBe('project');
    expect(await fs.readlink(path.join(targetPath, 'macOS'))).toBe(platformTargetBefore);
    expect(transaction.prepared.map((item) => item.target)).toEqual([
      targetPath,
      path.join(targetPath, 'config.h'),
    ]);
  });

  it('项目共享视图缺少 Store 条目时后续链接自行刷新且重复执行保持不变', async () => {
    const commitPath = await createPlatformStore('shared-stale', 'commit-p');
    const targetPath = path.join(projectRoot, '3rdparty', 'shared-stale');
    await coordinator.apply({
      requestId: 'shared-stale-initial', stage: 'link-new',
      libName: 'shared-stale', commit: 'commit-p', projectRoot, targetPath,
      layout: 'platform', storeCommitPath: commitPath, platforms: ['macOS'],
    });

    await fs.writeFile(
      path.join(commitPath, '_shared', 'codepac-dep.json'),
      '{"dependencies":[]}'
    );
    const refreshed = await coordinator.apply({
      requestId: 'shared-stale-retry', stage: 'top-level-existing',
      libName: 'shared-stale', commit: 'commit-p', projectRoot, targetPath,
      layout: 'platform', storeCommitPath: commitPath, platforms: ['macOS'],
    });
    const retained = await coordinator.apply({
      requestId: 'shared-stale-repeat', stage: 'top-level-existing',
      libName: 'shared-stale', commit: 'commit-p', projectRoot, targetPath,
      layout: 'platform', storeCommitPath: commitPath, platforms: ['macOS'],
    });

    expect(refreshed).toMatchObject({ previousState: 'relink', changed: true });
    expect(retained).toMatchObject({ previousState: 'linked', changed: false });
    expect(await fs.readFile(path.join(targetPath, 'codepac-dep.json'), 'utf-8'))
      .toBe('{"dependencies":[]}');
    expect(transaction.prepared.map((item) => item.target)).toEqual([
      targetPath,
      path.join(targetPath, 'config.h'),
      path.join(targetPath, 'codepac-dep.json'),
    ]);
  });

  it('刷新共享视图时保留动态 action 输出目录及其嵌套平台链接', async () => {
    const commitPath = await createPlatformStore('action-output-refresh', 'commit-q', ['wasm']);
    const sharedDependencies = path.join(commitPath, '_shared', 'dependencies');
    const targetPath = path.join(projectRoot, '3rdparty', 'action-output-refresh');
    const actionOutput = path.join(targetPath, 'dependencies');
    const nestedLibrary = path.join(actionOutput, 'libNested');
    await fs.mkdir(sharedDependencies, { recursive: true });
    await fs.writeFile(path.join(sharedDependencies, 'codepac-dep.json'), '{}');
    await fs.mkdir(nestedLibrary, { recursive: true });
    await fs.symlink(path.join(commitPath, 'wasm'), path.join(nestedLibrary, 'wasm'), 'dir');
    await fs.mkdir(targetPath, { recursive: true });
    await fs.symlink(path.join(commitPath, 'wasm'), path.join(targetPath, 'wasm'), 'dir');
    await fs.writeFile(path.join(targetPath, 'config.h'), 'config');
    await fs.writeFile(path.join(actionOutput, 'generated.txt'), 'keep');

    await linker.refreshPlatformSharedContent(targetPath, commitPath, transaction);

    await expect(fs.readFile(path.join(actionOutput, 'generated.txt'), 'utf8')).resolves.toBe('keep');
    await expect(fs.readlink(path.join(nestedLibrary, 'wasm'))).resolves.toBe(path.join(commitPath, 'wasm'));
    expect(transaction.prepared.map((item) => item.target)).toEqual([
      path.join(targetPath, 'config.h'),
    ]);
  });
});
