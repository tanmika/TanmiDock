import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { isCodepacCacheCurrent, syncCodepacCache } from '../../src/core/codepac-cache.js';
import { Transaction } from '../../src/core/transaction.js';
import { getDirectoryIntegrity } from '../../src/utils/fs-utils.js';

describe('CodePac cache synchronization', () => {
  let rootDir: string;
  let projectRoot: string;
  let storePath: string;
  let configPath: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'td-codepac-cache-'));
    projectRoot = path.join(rootDir, 'project');
    storePath = path.join(rootDir, 'store');
    configPath = path.join(projectRoot, '3rdparty', 'libImageCodec', 'codepac-dep.json');
    originalHome = process.env.TANMI_DOCK_HOME;
    process.env.TANMI_DOCK_HOME = path.join(rootDir, 'home');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.mkdir(storePath, { recursive: true });
    await fs.writeFile(configPath, '{"version":"current"}', 'utf-8');
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.TANMI_DOCK_HOME;
    else process.env.TANMI_DOCK_HOME = originalHome;
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  function syncOptions(transaction: Transaction, dryRun = false) {
    return {
      projectRoot,
      storePath,
      transaction,
      reason: 'test-codepac-cache',
      dryRun,
    };
  }

  it('materializes a Store-backed cache directory and keeps Store content unchanged', async () => {
    const storeCacheDir = path.join(
      storePath,
      'libImageCodec',
      'commit',
      '_shared',
      '.cache'
    );
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    const linkedDirectorySource = path.join(path.dirname(storeCacheDir), 'cache-directory-source');
    await fs.mkdir(storeCacheDir, { recursive: true });
    await fs.mkdir(linkedDirectorySource, { recursive: true });
    await fs.writeFile(path.join(storeCacheDir, 'codepac-dep.json'), '{"version":"old"}', 'utf-8');
    await fs.writeFile(path.join(linkedDirectorySource, 'nested.json'), '{"source":"store"}', 'utf-8');
    await fs.symlink(linkedDirectorySource, path.join(storeCacheDir, 'linked-directory'), 'dir');
    await fs.symlink(storeCacheDir, projectCacheDir, 'dir');
    const storeIntegrityBefore = await getDirectoryIntegrity(storeCacheDir);
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await syncCodepacCache(configPath, syncOptions(tx));

    expect(result.status).toBe('written');
    expect(result.directoryPreparation.materializedPaths).toEqual([projectCacheDir]);
    expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(false);
    expect((await fs.lstat(result.cachePath)).isSymbolicLink()).toBe(false);
    expect(
      (await fs.lstat(path.join(projectCacheDir, 'linked-directory'))).isSymbolicLink()
    ).toBe(false);
    await expect(
      fs.readFile(path.join(projectCacheDir, 'linked-directory', 'nested.json'), 'utf-8')
    ).resolves.toBe('{"source":"store"}');
    await expect(fs.readFile(result.cachePath, 'utf-8')).resolves.toBe('{"version":"current"}');
    await expect(
      fs.readFile(path.join(storeCacheDir, 'codepac-dep.json'), 'utf-8')
    ).resolves.toBe('{"version":"old"}');
    expect(await getDirectoryIntegrity(storeCacheDir)).toEqual(storeIntegrityBefore);

    await tx.commit();
  });

  it('converts a dangling Store cache link into an empty project directory before syncing', async () => {
    const storeCacheDir = path.join(
      storePath,
      'libImageCodec',
      'commit',
      '_shared',
      '.cache'
    );
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    await fs.mkdir(path.dirname(storeCacheDir), { recursive: true });
    await fs.symlink(storeCacheDir, projectCacheDir, 'dir');
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await syncCodepacCache(configPath, syncOptions(tx));

    expect(result.status).toBe('written');
    expect((await fs.lstat(projectCacheDir)).isDirectory()).toBe(true);
    expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(false);
    await expect(fs.readFile(result.cachePath, 'utf-8')).resolves.toBe('{"version":"current"}');
    await expect(fs.access(storeCacheDir)).rejects.toThrow();
    await tx.commit();
  });

  it('restores a dangling Store cache link when the surrounding transaction rolls back', async () => {
    const storeCacheDir = path.join(storePath, 'libImageCodec', 'commit', '_shared', '.cache');
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    await fs.mkdir(path.dirname(storeCacheDir), { recursive: true });
    await fs.symlink(storeCacheDir, projectCacheDir, 'dir');
    const tx = await Transaction.start(projectRoot, storePath);

    await syncCodepacCache(configPath, syncOptions(tx));
    await expect(tx.rollback()).resolves.toEqual([]);

    expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(true);
    await expect(fs.realpath(projectCacheDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readlink(projectCacheDir)).resolves.toBe(storeCacheDir);
  });

  it('treats a broken Store cache source link as missing at the source boundary', async () => {
    const sharedDir = path.join(storePath, 'libImageCodec', 'commit', '_shared');
    const storeCacheDir = path.join(sharedDir, '.cache');
    const missingCacheTarget = path.join(sharedDir, 'removed-cache');
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    await fs.mkdir(sharedDir, { recursive: true });
    await fs.symlink(missingCacheTarget, storeCacheDir, 'dir');
    await fs.symlink(storeCacheDir, projectCacheDir, 'dir');
    const tx = await Transaction.start(projectRoot, storePath);

    await expect(syncCodepacCache(configPath, syncOptions(tx))).resolves.toMatchObject({
      status: 'written',
    });
    expect((await fs.lstat(projectCacheDir)).isDirectory()).toBe(true);
    expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(false);
    await tx.commit();
  });

  it('restores an existing cache file link when the link transaction rolls back', async () => {
    const storeCacheFile = path.join(
      storePath,
      'libImageCodec',
      'commit',
      '_shared',
      '.cache',
      'codepac-dep.json'
    );
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    const projectCacheFile = path.join(projectCacheDir, 'codepac-dep.json');
    await fs.mkdir(path.dirname(storeCacheFile), { recursive: true });
    await fs.mkdir(projectCacheDir, { recursive: true });
    await fs.writeFile(storeCacheFile, '{"version":"store"}', 'utf-8');
    await fs.symlink(storeCacheFile, projectCacheFile);
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await syncCodepacCache(configPath, syncOptions(tx));
    expect(result.status).toBe('written');
    expect((await fs.lstat(projectCacheFile)).isSymbolicLink()).toBe(false);

    await expect(tx.rollback()).resolves.toEqual([]);
    expect((await fs.lstat(projectCacheFile)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(projectCacheFile)).toBe(await fs.realpath(storeCacheFile));
    await expect(fs.readFile(storeCacheFile, 'utf-8')).resolves.toBe('{"version":"store"}');
  });

  it('replaces an identical cache file link with a physical project file', async () => {
    const storeCacheFile = path.join(
      storePath,
      'libImageCodec',
      'commit',
      '_shared',
      '.cache',
      'codepac-dep.json'
    );
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    const projectCacheFile = path.join(projectCacheDir, 'codepac-dep.json');
    await fs.mkdir(path.dirname(storeCacheFile), { recursive: true });
    await fs.mkdir(projectCacheDir, { recursive: true });
    await fs.copyFile(configPath, storeCacheFile);
    await fs.symlink(storeCacheFile, projectCacheFile);
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await syncCodepacCache(configPath, syncOptions(tx));

    expect(result.status).toBe('written');
    expect((await fs.lstat(projectCacheFile)).isSymbolicLink()).toBe(false);
    await expect(fs.readFile(projectCacheFile)).resolves.toEqual(await fs.readFile(configPath));
    await tx.commit();
  });

  it('removes a newly created cache file when the link transaction rolls back', async () => {
    const projectCacheFile = path.join(path.dirname(configPath), '.cache', 'codepac-dep.json');
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await syncCodepacCache(configPath, syncOptions(tx));
    expect(result.status).toBe('written');
    await expect(fs.access(projectCacheFile)).resolves.toBeUndefined();

    await expect(tx.rollback()).resolves.toEqual([]);
    await expect(fs.access(projectCacheFile)).rejects.toThrow();
  });

  it('does not modify a Store-backed cache directory during dry-run', async () => {
    const storeCacheDir = path.join(storePath, 'lib', 'commit', '_shared', '.cache');
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    await fs.mkdir(storeCacheDir, { recursive: true });
    await fs.writeFile(path.join(storeCacheDir, 'codepac-dep.json'), '{"version":"old"}', 'utf-8');
    await fs.symlink(storeCacheDir, projectCacheDir, 'dir');
    const tx = new Transaction(projectRoot, storePath);

    const result = await syncCodepacCache(configPath, syncOptions(tx, true));

    expect(result.status).toBe('planned');
    expect(result.directoryPreparation.status).toBe('planned');
    expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(true);
    await expect(
      fs.readFile(path.join(storeCacheDir, 'codepac-dep.json'), 'utf-8')
    ).resolves.toBe('{"version":"old"}');
    await expect(
      fs.access(path.join(process.env.TANMI_DOCK_HOME!, 'transactions'))
    ).rejects.toThrow();
  });

  it('restores a Store-backed cache directory after cache validation fails', async () => {
    const storeCacheDir = path.join(storePath, 'lib', 'commit', '_shared', '.cache');
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    const invalidCacheTarget = path.join(storeCacheDir, 'codepac-dep.json');
    await fs.mkdir(invalidCacheTarget, { recursive: true });
    await fs.symlink(storeCacheDir, projectCacheDir, 'dir');
    const tx = await Transaction.start(projectRoot, storePath);

    await expect(syncCodepacCache(configPath, syncOptions(tx))).rejects.toThrow(
      'cache 目标是目录'
    );
    await expect(tx.rollback()).resolves.toEqual([]);

    expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(projectCacheDir)).toBe(await fs.realpath(storeCacheDir));
    expect((await fs.lstat(invalidCacheTarget)).isDirectory()).toBe(true);
  });

  it('recovers a materialized cache directory and replaced file from the persisted transaction', async () => {
    const storeCacheDir = path.join(storePath, 'lib', 'commit', '_shared', '.cache');
    const projectCacheDir = path.join(path.dirname(configPath), '.cache');
    await fs.mkdir(storeCacheDir, { recursive: true });
    await fs.writeFile(
      path.join(storeCacheDir, 'codepac-dep.json'),
      '{"version":"store-before-recovery"}',
      'utf-8'
    );
    await fs.symlink(storeCacheDir, projectCacheDir, 'dir');
    const tx = await Transaction.start(projectRoot, storePath);
    await syncCodepacCache(configPath, syncOptions(tx));

    const recovered = await Transaction.recover(tx.id);
    expect(recovered).not.toBeNull();
    await expect(recovered!.rollback()).resolves.toEqual([]);

    expect((await fs.lstat(projectCacheDir)).isSymbolicLink()).toBe(true);
    expect(await fs.realpath(projectCacheDir)).toBe(await fs.realpath(storeCacheDir));
    await expect(
      fs.readFile(path.join(storeCacheDir, 'codepac-dep.json'), 'utf-8')
    ).resolves.toBe('{"version":"store-before-recovery"}');
  });

  it('skips replacing an identical physical cache file', async () => {
    const cacheDir = path.join(path.dirname(configPath), '.cache');
    const cachePath = path.join(cacheDir, 'codepac-dep.json');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.copyFile(configPath, cachePath);
    const tx = await Transaction.start(projectRoot, storePath);

    const result = await syncCodepacCache(configPath, syncOptions(tx));

    expect(result.status).toBe('unchanged');
    await tx.commit();
  });

  it('reports whether the cache snapshot already matches the config without writing', async () => {
    const cacheDir = path.join(path.dirname(configPath), '.cache');
    const cachePath = path.join(cacheDir, 'codepac-dep.json');

    await expect(isCodepacCacheCurrent(configPath)).resolves.toBe(false);
    await expect(fs.access(cacheDir)).rejects.toThrow();

    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(cachePath, '{"version":"old"}', 'utf-8');
    await expect(isCodepacCacheCurrent(configPath)).resolves.toBe(false);
    await expect(fs.readFile(cachePath, 'utf-8')).resolves.toBe('{"version":"old"}');

    await fs.copyFile(configPath, cachePath);
    await expect(isCodepacCacheCurrent(configPath)).resolves.toBe(true);

    // 快照是指向配置的链接时，完整 link 仍会把它换成实体文件，因此不算已同步。
    await fs.rm(cachePath);
    await fs.symlink(configPath, cachePath);
    await expect(isCodepacCacheCurrent(configPath)).resolves.toBe(false);
  });
});
