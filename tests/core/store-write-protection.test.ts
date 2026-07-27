import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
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
