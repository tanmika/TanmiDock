import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  createManagedGeneralProjectDirectory,
  hasMaterializationMarkerForSource,
  inspectGeneralProjectDirectory,
  inspectMaterializedStoreReference,
  inspectPlatformProjectDirectory,
  isMaterializedStoreDirectory,
  prepareWritableDirectory,
  removeMaterializationMarker,
} from '../../src/core/store-write-protection.js';
import { Transaction } from '../../src/core/transaction.js';
import { getDirectoryIntegrity } from '../../src/utils/fs-utils.js';

describe('Store action write protection', () => {
  let rootDir: string;
  let projectRoot: string;
  let storePath: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'td-store-write-guard-'));
    projectRoot = path.join(rootDir, 'project');
    storePath = path.join(rootDir, 'store');
    originalHome = process.env.TANMI_DOCK_HOME;
    process.env.TANMI_DOCK_HOME = path.join(rootDir, 'home');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(storePath, { recursive: true });
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.TANMI_DOCK_HOME;
    else process.env.TANMI_DOCK_HOME = originalHome;
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  async function createSharedDirectoryLink(): Promise<{
    linkPath: string;
    sourcePath: string;
  }> {
    const sourcePath = path.join(storePath, 'libParent', 'parentCommit', '_shared', 'dependencies');
    const linkPath = path.join(projectRoot, 'libParent', 'dependencies');
    await fs.mkdir(sourcePath, { recursive: true });
    await fs.writeFile(path.join(sourcePath, 'codepac-dep.json'), '{}', 'utf-8');
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.symlink(sourcePath, linkPath, 'dir');
    return { linkPath, sourcePath };
  }

  it('materializes a project link to a Store shared subdirectory without changing Store', async () => {
    const { linkPath, sourcePath } = await createSharedDirectoryLink();
    const integrityBefore = await getDirectoryIntegrity(sourcePath);
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await prepareWritableDirectory(linkPath, {
      projectRoot,
      storePath,
      reason: 'test-action-target',
      transaction: tx,
    });

    expect(result.status).toBe('materialized');
    expect(result.materializedPaths).toEqual([linkPath]);
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(false);
    await expect(fs.readFile(path.join(linkPath, 'codepac-dep.json'), 'utf-8')).resolves.toBe('{}');
    await fs.writeFile(path.join(linkPath, 'generated.txt'), 'project output', 'utf-8');
    await expect(fs.access(path.join(sourcePath, 'generated.txt'))).rejects.toThrow();
    expect(await getDirectoryIntegrity(sourcePath)).toEqual(integrityBefore);

    await tx.commit();
    await expect(
      fs.access(path.join(path.dirname(linkPath), '.dependencies.tanmi-dock-link-backup'))
    ).rejects.toThrow();
  });

  it('restores the original Store link when the link transaction rolls back', async () => {
    const { linkPath, sourcePath } = await createSharedDirectoryLink();
    const tx = await Transaction.start(projectRoot, storePath);

    await prepareWritableDirectory(linkPath, {
      projectRoot,
      storePath,
      reason: 'test-action-target',
      transaction: tx,
    });
    await fs.writeFile(path.join(linkPath, 'generated.txt'), 'temporary output', 'utf-8');

    const errors = await tx.rollback();

    expect(errors).toEqual([]);
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(linkPath)).toBe(await fs.realpath(sourcePath));
    await expect(fs.access(path.join(sourcePath, 'generated.txt'))).rejects.toThrow();
  });

  it('materializes every Store-backed link ancestor before allowing a nested write', async () => {
    const { linkPath, sourcePath } = await createSharedDirectoryLink();
    const nestedSourcePath = path.join(
      storePath,
      'libParent',
      'parentCommit',
      '_shared',
      'nested-output'
    );
    await fs.mkdir(nestedSourcePath, { recursive: true });
    await fs.writeFile(path.join(nestedSourcePath, 'seed.txt'), 'nested seed', 'utf-8');
    await fs.symlink(nestedSourcePath, path.join(sourcePath, 'nested'), 'dir');
    const sourceIntegrityBefore = await getDirectoryIntegrity(sourcePath);
    const nestedIntegrityBefore = await getDirectoryIntegrity(nestedSourcePath);
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await prepareWritableDirectory(path.join(linkPath, 'nested'), {
      projectRoot,
      storePath,
      reason: 'test-recursive-target',
      transaction: tx,
    });

    expect(result.materializedPaths).toEqual([linkPath, path.join(linkPath, 'nested')]);
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(false);
    expect((await fs.lstat(path.join(linkPath, 'nested'))).isSymbolicLink()).toBe(false);
    await fs.writeFile(path.join(linkPath, 'nested', 'generated.txt'), 'nested output', 'utf-8');
    await expect(fs.access(path.join(nestedSourcePath, 'generated.txt'))).rejects.toThrow();
    expect(await getDirectoryIntegrity(sourcePath)).toEqual(sourceIntegrityBefore);
    expect(await getDirectoryIntegrity(nestedSourcePath)).toEqual(nestedIntegrityBefore);

    await tx.commit();
  });

  it('keeps unrelated legacy-named directories and uses transaction-specific artifacts', async () => {
    const { linkPath } = await createSharedDirectoryLink();
    const parentDir = path.dirname(linkPath);
    const legacyTemp = path.join(parentDir, '.dependencies.tanmi-dock-materializing');
    const legacyBackup = path.join(parentDir, '.dependencies.tanmi-dock-link-backup');
    await fs.mkdir(legacyTemp, { recursive: true });
    await fs.mkdir(legacyBackup, { recursive: true });
    await fs.writeFile(path.join(legacyTemp, 'owner.txt'), 'project data', 'utf-8');
    await fs.writeFile(path.join(legacyBackup, 'owner.txt'), 'project backup', 'utf-8');
    const tx = await Transaction.start(projectRoot, storePath);

    await prepareWritableDirectory(linkPath, {
      projectRoot,
      storePath,
      reason: 'test-unique-artifacts',
      transaction: tx,
    });
    await tx.commit();

    await expect(fs.readFile(path.join(legacyTemp, 'owner.txt'), 'utf-8')).resolves.toBe(
      'project data'
    );
    await expect(fs.readFile(path.join(legacyBackup, 'owner.txt'), 'utf-8')).resolves.toBe(
      'project backup'
    );
  });

  it('keeps a dangling shared link rejected unless missing-source handling is explicitly enabled', async () => {
    const sourcePath = path.join(storePath, 'libParent', 'parentCommit', '_shared', '.cache');
    const linkPath = path.join(projectRoot, 'libParent', '.cache');
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.symlink(sourcePath, linkPath, 'dir');
    const tx = await Transaction.start(projectRoot, storePath);

    await expect(
      prepareWritableDirectory(linkPath, {
        projectRoot,
        storePath,
        reason: 'test-dangling-shared-link',
        transaction: tx,
      })
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
    await tx.rollback();
  });

  it('refuses to overwrite an existing artifact owned by the same transaction', async () => {
    const { linkPath } = await createSharedDirectoryLink();
    const tx = await Transaction.start(projectRoot, storePath);
    const transactionTemp = path.join(
      path.dirname(linkPath),
      `.dependencies.tanmi-dock-${tx.id}-materializing`
    );
    await fs.mkdir(transactionTemp, { recursive: true });
    await fs.writeFile(path.join(transactionTemp, 'owner.txt'), 'existing content', 'utf-8');

    await expect(
      prepareWritableDirectory(linkPath, {
        projectRoot,
        storePath,
        reason: 'test-artifact-collision',
        transaction: tx,
      })
    ).rejects.toThrow('事务专属目录已经存在');

    await expect(fs.readFile(path.join(transactionTemp, 'owner.txt'), 'utf-8')).resolves.toBe(
      'existing content'
    );
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
    await tx.rollback();
  });

  it('reports planned materialization without modifying files during dry-run', async () => {
    const { linkPath, sourcePath } = await createSharedDirectoryLink();
    const sourceIntegrityBefore = await getDirectoryIntegrity(sourcePath);
    const tx = new Transaction(projectRoot, storePath);

    const result = await prepareWritableDirectory(linkPath, {
      projectRoot,
      storePath,
      reason: 'test-dry-run',
      transaction: tx,
      dryRun: true,
    });

    expect(result.status).toBe('planned');
    expect(result.materializedPaths).toEqual([linkPath]);
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(await getDirectoryIntegrity(sourcePath)).toEqual(sourceIntegrityBefore);
    await expect(
      fs.access(path.join(process.env.TANMI_DOCK_HOME!, 'transactions'))
    ).rejects.toThrow();
  });

  it('rejects project links that point to Store platform directories', async () => {
    const platformPath = path.join(storePath, 'libParent', 'parentCommit', 'macOS');
    const linkPath = path.join(projectRoot, 'libParent', 'macOS');
    await fs.mkdir(platformPath, { recursive: true });
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    await fs.symlink(platformPath, linkPath, 'dir');
    const tx = await Transaction.start(projectRoot, storePath);

    await expect(
      prepareWritableDirectory(linkPath, {
        projectRoot,
        storePath,
        reason: 'test-platform-target',
        transaction: tx,
      })
    ).rejects.toThrow('拒绝物化非共享子目录链接');

    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
    await tx.commit();
  });

  it('materializes a General Store shared root into a project copy', async () => {
    const generalPath = path.join(storePath, 'libGeneral', 'generalCommit', '_shared');
    const linkPath = path.join(projectRoot, 'libGeneral');
    await fs.mkdir(generalPath, { recursive: true });
    await fs.writeFile(path.join(generalPath, 'codepac-dep.json'), '{}', 'utf-8');
    await fs.symlink(generalPath, linkPath, 'dir');
    const integrityBefore = await getDirectoryIntegrity(generalPath);
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await prepareWritableDirectory(linkPath, {
      projectRoot,
      storePath,
      reason: 'test-general-target',
      transaction: tx,
    });

    expect(result.status).toBe('materialized');
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(false);
    await expect(isMaterializedStoreDirectory(linkPath, generalPath)).resolves.toBe(true);
    await fs.writeFile(path.join(linkPath, 'generated.txt'), 'project output', 'utf-8');
    await expect(fs.access(path.join(generalPath, 'generated.txt'))).rejects.toThrow();
    expect(await getDirectoryIntegrity(generalPath)).toEqual(integrityBefore);
    await tx.commit();

    await expect(removeMaterializationMarker(linkPath)).resolves.toBe(true);
    await expect(isMaterializedStoreDirectory(linkPath, generalPath)).resolves.toBe(false);
  });

  it('does not treat a General project copy as valid after its Store source is removed', async () => {
    const generalPath = path.join(storePath, 'libGeneral', 'generalCommit', '_shared');
    const linkPath = path.join(projectRoot, 'libGeneral');
    await fs.mkdir(generalPath, { recursive: true });
    await fs.writeFile(path.join(generalPath, 'codepac-dep.json'), '{}', 'utf-8');
    await fs.symlink(generalPath, linkPath, 'dir');
    const tx = await Transaction.start(projectRoot, storePath);

    await prepareWritableDirectory(linkPath, {
      projectRoot,
      storePath,
      reason: 'test-general-source-removal',
      transaction: tx,
    });
    await tx.commit();
    await fs.rm(generalPath, { recursive: true, force: true });

    await expect(isMaterializedStoreDirectory(linkPath, generalPath)).resolves.toBe(false);
  });

  it('creates an isolated General project copy and records its Store source', async () => {
    const generalPath = path.join(storePath, 'libGeneral', 'generalCommit', '_shared');
    const projectPath = path.join(projectRoot, 'libGeneral');
    const linkedSource = path.join(storePath, 'linked-source');
    await fs.mkdir(generalPath, { recursive: true });
    await fs.mkdir(linkedSource, { recursive: true });
    await fs.writeFile(path.join(generalPath, 'seed.txt'), 'seed', 'utf-8');
    await fs.writeFile(path.join(linkedSource, 'linked.txt'), 'linked', 'utf-8');
    await fs.symlink(linkedSource, path.join(generalPath, 'linked-dir'), 'dir');

    await expect(
      createManagedGeneralProjectDirectory(projectPath, generalPath)
    ).resolves.toBe('created');

    expect((await fs.lstat(projectPath)).isSymbolicLink()).toBe(false);
    expect((await fs.lstat(path.join(projectPath, 'linked-dir'))).isSymbolicLink()).toBe(false);
    await expect(isMaterializedStoreDirectory(projectPath, generalPath)).resolves.toBe(true);
    await fs.writeFile(path.join(projectPath, 'linked-dir', 'generated.txt'), 'project', 'utf-8');
    await expect(fs.access(path.join(linkedSource, 'generated.txt'))).rejects.toThrow();
  });

  it('retains an existing managed General copy from the same Store source', async () => {
    const generalPath = path.join(storePath, 'libGeneral', 'generalCommit', '_shared');
    const projectPath = path.join(projectRoot, 'libGeneral');
    await fs.mkdir(generalPath, { recursive: true });
    await fs.writeFile(path.join(generalPath, 'seed.txt'), 'seed', 'utf-8');
    await createManagedGeneralProjectDirectory(projectPath, generalPath);
    await fs.writeFile(path.join(projectPath, 'generated.txt'), 'keep', 'utf-8');

    await expect(
      createManagedGeneralProjectDirectory(projectPath, generalPath)
    ).resolves.toBe('retained');

    await expect(fs.readFile(path.join(projectPath, 'generated.txt'), 'utf-8')).resolves.toBe(
      'keep'
    );
  });

  it('严格核对 General 项目副本时区分有效来源与陈旧来源', async () => {
    const oldSource = path.join(storePath, 'libGeneral', 'oldCommit', '_shared');
    const newSource = path.join(storePath, 'libGeneral', 'newCommit', '_shared');
    const projectPath = path.join(projectRoot, 'libGeneral');
    await fs.mkdir(oldSource, { recursive: true });
    await fs.mkdir(newSource, { recursive: true });
    await fs.writeFile(path.join(oldSource, 'seed.txt'), 'old');
    await fs.writeFile(path.join(newSource, 'seed.txt'), 'new');
    await createManagedGeneralProjectDirectory(projectPath, oldSource);

    await expect(
      inspectMaterializedStoreReference(projectPath, oldSource)
    ).resolves.toMatchObject({ state: 'managed-copy' });
    await expect(
      inspectMaterializedStoreReference(projectPath, newSource)
    ).resolves.toMatchObject({ state: 'stale', reason: 'source-mismatch' });

    await fs.rm(oldSource, { recursive: true, force: true });
    await expect(
      inspectMaterializedStoreReference(projectPath, oldSource)
    ).resolves.toMatchObject({ state: 'stale', reason: 'recorded-source-missing' });
  });

  it('严格核对 General 项目副本时传播读取异常，布尔检查保持原有保护语义', async () => {
    const sourcePath = path.join(storePath, 'libGeneral', 'generalCommit', '_shared');
    const projectPath = path.join(projectRoot, 'libGeneral');
    await fs.mkdir(sourcePath, { recursive: true });
    await fs.writeFile(path.join(sourcePath, 'seed.txt'), 'seed');
    await createManagedGeneralProjectDirectory(projectPath, sourcePath);
    const markerPath = path.join(projectPath, '.tanmi-dock-materialized.json');
    const originalReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation(async (target, options) => {
      if (String(target) === markerPath) {
        throw Object.assign(new Error('simulated permission denied'), { code: 'EACCES' });
      }
      return originalReadFile(target, options as never);
    });

    await expect(
      inspectMaterializedStoreReference(projectPath, sourcePath)
    ).rejects.toMatchObject({ code: 'EACCES' });
    await expect(isMaterializedStoreDirectory(projectPath, sourcePath)).resolves.toBe(false);
    readSpy.mockRestore();
  });

  it('migrates a legacy General Store link to a managed project copy', async () => {
    const generalPath = path.join(storePath, 'libGeneral', 'generalCommit', '_shared');
    const projectPath = path.join(projectRoot, 'libGeneral');
    await fs.mkdir(generalPath, { recursive: true });
    await fs.writeFile(path.join(generalPath, 'seed.txt'), 'seed', 'utf-8');
    await fs.symlink(generalPath, projectPath, 'dir');

    await expect(inspectGeneralProjectDirectory(projectPath, generalPath)).resolves.toMatchObject({
      state: 'legacy-store-link',
    });
    await createManagedGeneralProjectDirectory(projectPath, generalPath);

    await expect(inspectGeneralProjectDirectory(projectPath, generalPath)).resolves.toEqual({
      state: 'managed-copy',
    });
  });

  it('preserves an unmanaged physical directory when General linking stops', async () => {
    const generalPath = path.join(storePath, 'libGeneral', 'generalCommit', '_shared');
    const projectPath = path.join(projectRoot, 'libGeneral');
    await fs.mkdir(generalPath, { recursive: true });
    await fs.mkdir(projectPath, { recursive: true });
    await fs.writeFile(path.join(projectPath, 'manual.txt'), 'keep', 'utf-8');

    await expect(
      createManagedGeneralProjectDirectory(projectPath, generalPath)
    ).rejects.toThrow('未受管内容');
    await expect(fs.readFile(path.join(projectPath, 'manual.txt'), 'utf-8')).resolves.toBe(
      'keep'
    );
  });

  describe('unmarked General directories checked out by other tools', () => {
    const commit = '8cbe8df1d8f5c4d7dde2a528841c77ab381468ce';
    let sharedPath: string;
    let projectPath: string;

    /** 模拟 codepac 检出：Store 与项目各有一份浅克隆，git 运行时文件不同。 */
    async function writeCheckout(dir: string, gitCommit: string, index: string): Promise<void> {
      await fs.mkdir(path.join(dir, '.git', 'logs'), { recursive: true });
      await fs.mkdir(path.join(dir, 'include'), { recursive: true });
      await fs.writeFile(path.join(dir, '.git', 'HEAD'), `${gitCommit}\n`, 'utf-8');
      await fs.writeFile(path.join(dir, '.git', 'commit_hash'), `${gitCommit}\n`, 'utf-8');
      await fs.writeFile(path.join(dir, '.git', 'index'), index, 'utf-8');
      await fs.writeFile(path.join(dir, '.git', 'logs', 'HEAD'), index, 'utf-8');
      await fs.writeFile(path.join(dir, 'FindNvapi.cmake'), 'find_path(NVAPI)', 'utf-8');
      await fs.writeFile(path.join(dir, 'include', 'nvapi.h'), '#pragma once', 'utf-8');
    }

    beforeEach(async () => {
      sharedPath = path.join(storePath, 'libnvapi', commit, '_shared');
      projectPath = path.join(projectRoot, '3rdparty', 'libnvapi');
      await writeCheckout(sharedPath, commit, 'store-index');
      await writeCheckout(projectPath, commit, 'project-index');
    });

    it('accepts a matching commit and content even when git runtime files differ', async () => {
      await expect(inspectGeneralProjectDirectory(projectPath, sharedPath)).resolves.toEqual({
        state: 'unmanaged-identical-copy',
      });
    });

    it('ignores the project-only mutable cache directory', async () => {
      await fs.mkdir(path.join(projectPath, '.cache'), { recursive: true });
      await fs.writeFile(path.join(projectPath, '.cache', 'build.log'), 'local', 'utf-8');

      await expect(inspectGeneralProjectDirectory(projectPath, sharedPath)).resolves.toEqual({
        state: 'unmanaged-identical-copy',
      });
    });

    it('keeps a directory whose file content changed', async () => {
      await fs.writeFile(path.join(projectPath, 'include', 'nvapi.h'), '// edited', 'utf-8');

      await expect(inspectGeneralProjectDirectory(projectPath, sharedPath)).resolves.toEqual({
        state: 'physical-directory',
        reason: '共享项内容不匹配: include',
      });
    });

    it('keeps a directory with extra entries', async () => {
      await fs.writeFile(path.join(projectPath, 'notes.txt'), 'mine', 'utf-8');

      await expect(inspectGeneralProjectDirectory(projectPath, sharedPath)).resolves.toEqual({
        state: 'physical-directory',
        reason: '项目目录多出条目: notes.txt',
      });
    });

    it('keeps a directory with missing entries', async () => {
      await fs.rm(path.join(projectPath, 'FindNvapi.cmake'));

      await expect(inspectGeneralProjectDirectory(projectPath, sharedPath)).resolves.toEqual({
        state: 'physical-directory',
        reason: '项目目录缺少条目: FindNvapi.cmake',
      });
    });

    it('keeps a checkout at a different commit', async () => {
      const otherCommit = '0123456789abcdef0123456789abcdef01234567';
      await fs.writeFile(path.join(projectPath, '.git', 'commit_hash'), otherCommit, 'utf-8');

      await expect(inspectGeneralProjectDirectory(projectPath, sharedPath)).resolves.toEqual({
        state: 'physical-directory',
        reason: `.git commit 不匹配: expected=${commit}, actual=${otherCommit}`,
      });
    });

    it('requires a transaction backup before creating the managed copy', async () => {
      await expect(
        createManagedGeneralProjectDirectory(projectPath, sharedPath)
      ).rejects.toThrow('需要先由项目事务备份后接管');
      await expect(
        fs.readFile(path.join(projectPath, '.git', 'index'), 'utf-8')
      ).resolves.toBe('project-index');
    });
  });

  it('recognizes a platform link container whose shared entries still match Store', async () => {
    const commitPath = path.join(storePath, 'libPlatform', 'platformCommit');
    const platformPath = path.join(commitPath, 'macOS');
    const sharedPath = path.join(commitPath, '_shared');
    const projectPath = path.join(projectRoot, 'libPlatform');
    await fs.mkdir(platformPath, { recursive: true });
    await fs.mkdir(path.join(sharedPath, 'headers'), { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'config.cmake'), 'config', 'utf-8');
    await fs.writeFile(path.join(sharedPath, 'headers', 'api.h'), 'header', 'utf-8');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.symlink(platformPath, path.join(projectPath, 'macOS'), 'dir');
    await fs.copyFile(
      path.join(sharedPath, 'config.cmake'),
      path.join(projectPath, 'config.cmake')
    );
    await fs.symlink(
      path.join(sharedPath, 'headers'),
      path.join(projectPath, 'headers'),
      'dir'
    );

    await expect(
      inspectPlatformProjectDirectory(projectPath, commitPath, ['macOS'])
    ).resolves.toEqual({ state: 'managed-platform-container' });
  });

  it('recognizes locally changed shared content as a stale managed view', async () => {
    const commitPath = path.join(storePath, 'libPlatform', 'platformCommit');
    const platformPath = path.join(commitPath, 'macOS');
    const sharedPath = path.join(commitPath, '_shared');
    const projectPath = path.join(projectRoot, 'libPlatform');
    await fs.mkdir(platformPath, { recursive: true });
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'config.cmake'), 'store', 'utf-8');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.symlink(platformPath, path.join(projectPath, 'macOS'), 'dir');
    await fs.writeFile(path.join(projectPath, 'config.cmake'), 'project', 'utf-8');

    await expect(
      inspectPlatformProjectDirectory(projectPath, commitPath, ['macOS'])
    ).resolves.toEqual({
      state: 'managed-platform-container-stale',
      reason: '共享项内容不匹配: config.cmake',
    });
    await expect(fs.readFile(path.join(projectPath, 'config.cmake'), 'utf-8')).resolves.toBe(
      'project'
    );
  });

  it('preserves a platform container with an extra local file', async () => {
    const commitPath = path.join(storePath, 'libPlatform', 'platformCommit');
    const platformPath = path.join(commitPath, 'macOS');
    const projectPath = path.join(projectRoot, 'libPlatform');
    await fs.mkdir(platformPath, { recursive: true });
    await fs.mkdir(projectPath, { recursive: true });
    await fs.symlink(platformPath, path.join(projectPath, 'macOS'), 'dir');
    await fs.writeFile(path.join(projectPath, 'generated.txt'), 'keep', 'utf-8');

    await expect(
      inspectPlatformProjectDirectory(projectPath, commitPath, ['macOS'])
    ).resolves.toEqual({
      state: 'physical-directory',
      reason: '共享项无法对应 Store: generated.txt',
    });
  });

  it('recognizes an action output directory by managed descendant links', async () => {
    const commitPath = path.join(storePath, 'libAction', 'actionCommit');
    const platformPath = path.join(commitPath, 'wasm');
    const sharedPath = path.join(commitPath, '_shared', 'dependencies');
    const projectPath = path.join(projectRoot, 'libAction');
    const actionOutput = path.join(projectPath, 'dependencies');
    const nestedOutput = path.join(actionOutput, 'libNested');
    await fs.mkdir(platformPath, { recursive: true });
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'codepac-dep.json'), '{}', 'utf-8');
    await fs.mkdir(nestedOutput, { recursive: true });
    await fs.symlink(platformPath, path.join(nestedOutput, 'wasm'), 'dir');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.symlink(platformPath, path.join(projectPath, 'wasm'), 'dir');

    await expect(
      inspectPlatformProjectDirectory(projectPath, commitPath, ['wasm'])
    ).resolves.toEqual({ state: 'managed-platform-container' });
  });

  it('recognizes a managed marker for reset after the Store source disappears', async () => {
    const generalPath = path.join(storePath, 'libGeneral', 'generalCommit', '_shared');
    const projectPath = path.join(projectRoot, 'libGeneral');
    await fs.mkdir(generalPath, { recursive: true });
    await fs.writeFile(path.join(generalPath, 'seed.txt'), 'seed', 'utf-8');
    await createManagedGeneralProjectDirectory(projectPath, generalPath);
    await fs.rm(generalPath, { recursive: true, force: true });

    await expect(hasMaterializationMarkerForSource(projectPath, generalPath)).resolves.toBe(true);
    await expect(isMaterializedStoreDirectory(projectPath, generalPath)).resolves.toBe(false);
  });

  it('rejects direct action targets inside Store', async () => {
    const directTarget = path.join(
      storePath,
      'libParent',
      'parentCommit',
      '_shared',
      'dependencies'
    );
    await fs.mkdir(directTarget, { recursive: true });
    const tx = await Transaction.start(projectRoot, storePath);

    await expect(
      prepareWritableDirectory(directTarget, {
        projectRoot,
        storePath,
        reason: 'test-direct-store-target',
        transaction: tx,
      })
    ).rejects.toThrow('拒绝直接写入 Store');

    await tx.commit();
  });
});
