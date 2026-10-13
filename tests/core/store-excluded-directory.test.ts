import { describe, it } from 'vitest';
import {
  mergeExcludedDirectory,
  resolvePhysicalStoreRoot,
} from '../../src/core/store-mutation-support.js';
import * as logger from '../../src/utils/logger.js';
import {
  createContext,
  seedExcludedDependency,
  fs,
  path,
  expect,
  vi,
} from './store-import-test-fixture.js';

async function createMergeContext(platform = '_shared', libName = 'Lz4') {
  const context = await createContext();
  const nested = await seedExcludedDependency(context, platform, libName);
  const nextPath = path.join(context.root, 'staging', 'dependencies', 'Lz4', '.git');
  const options = {
    previousRoot: await fs.realpath(path.join(context.storePath, 'libA', 'commitA', '_shared')),
    storeRoot: await resolvePhysicalStoreRoot(context.storePath),
    registry: context.registry,
    transactionId: 'excluded-directory-test',
  };
  return { ...context, nested, nextPath, options };
}

describe('受管理保留目录合并', () => {
  it.each([
    { platform: '_shared', libName: 'Lz4' },
    { platform: 'general', libName: 'Lz4' },
    { platform: 'wasm', libName: 'Lz4' },
    { platform: '_shared', libName: 'vendor/Lz4' },
  ])('按登记保留 $libName 的 $platform 跨库链接并记录目标', async ({ platform, libName }) => {
    const context = await createMergeContext(platform, libName);
    const debug = vi.spyOn(logger, 'debug');

    await mergeExcludedDirectory(context.nested.linkPath, context.nextPath, context.options);

    expect((await fs.lstat(context.nextPath)).isSymbolicLink()).toBe(true);
    const resolvedTarget = await fs.realpath(context.nested.targetPath);
    expect(await fs.realpath(context.nextPath)).toBe(resolvedTarget);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining(
      `resolvedTarget=${resolvedTarget}, registryKey=${context.nested.storeKey}, ` +
      `outputTarget=${resolvedTarget}, output=symlink-preserved`
    ));
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('transaction=excluded-directory-test, state=staging'));
  });

  it('保留直接指向受管理平台根目录的链接', async () => {
    const context = await createMergeContext('wasm');
    const platformRoot = path.dirname(context.nested.targetPath);
    await fs.unlink(context.nested.linkPath);
    await fs.symlink(platformRoot, context.nested.linkPath,
      process.platform === 'win32' ? 'junction' : 'dir');

    await mergeExcludedDirectory(context.nested.linkPath, context.nextPath, context.options);

    expect(await fs.realpath(context.nextPath)).toBe(await fs.realpath(platformRoot));
    expect((await fs.lstat(context.nextPath)).isSymbolicLink()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('相对文件链接在暂存目录提升后仍指向原受管理文件', async () => {
    const context = await createMergeContext();
    const targetFile = path.join(context.nested.targetPath, 'commit_hash');
    await fs.unlink(context.nested.linkPath);
    await fs.symlink(path.relative(path.dirname(context.nested.linkPath), targetFile), context.nested.linkPath);

    await mergeExcludedDirectory(context.nested.linkPath, context.nextPath, context.options);
    const promotedPath = path.join(context.root, 'promoted');
    await fs.rename(path.join(context.root, 'staging'), promotedPath);

    const finalLink = path.join(promotedPath, 'dependencies', 'Lz4', '.git');
    expect(await fs.realpath(finalLink)).toBe(await fs.realpath(targetFile));
    expect(await fs.readFile(finalLink, 'utf8')).toBe(await fs.readFile(targetFile, 'utf8'));
  });

  it('父库共享目录内部链接继续保留', async () => {
    const context = await createMergeContext();
    const localTarget = path.join(context.options.previousRoot, 'common');
    await fs.mkdir(localTarget);
    await fs.unlink(context.nested.linkPath);
    await fs.symlink(localTarget, context.nested.linkPath,
      process.platform === 'win32' ? 'junction' : 'dir');

    await mergeExcludedDirectory(context.nested.linkPath, context.nextPath, context.options);

    expect(await fs.realpath(context.nextPath)).toBe(localTarget);
  });

  it('新来源同名内容优先于旧链接，保留其余本地文件', async () => {
    const context = await createMergeContext();
    await fs.rename(context.nested.targetPath, `${context.nested.targetPath}-moved`);
    await fs.writeFile(path.join(path.dirname(context.nested.linkPath), 'local.txt'), 'local-data');
    await fs.mkdir(path.dirname(context.nextPath), { recursive: true });
    await fs.writeFile(context.nextPath, 'new-metadata');

    await mergeExcludedDirectory(path.dirname(context.nested.linkPath), path.dirname(context.nextPath), context.options);

    expect(await fs.readFile(context.nextPath, 'utf8')).toBe('new-metadata');
    expect(await fs.readFile(path.join(path.dirname(context.nextPath), 'local.txt'), 'utf8')).toBe('local-data');
  });

  it('旧链接目标缺失时丢弃失效链接并继续合并', async () => {
    const context = await createMergeContext();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await fs.rename(context.nested.targetPath, `${context.nested.targetPath}-moved`);

    await mergeExcludedDirectory(context.nested.linkPath, context.nextPath, context.options);

    await expect(fs.lstat(context.nextPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('action=drop-stale-link-and-continue'));
  });

  it('父库内部的间接文件链接在目录替换后跟随新来源内容', async () => {
    const context = await createMergeContext();
    const oldFile = path.join(context.options.previousRoot, 'old.txt');
    const currentFile = path.join(context.options.previousRoot, 'current.txt');
    await fs.writeFile(oldFile, 'old-data');
    await fs.symlink(oldFile, currentFile, 'file');
    await fs.unlink(context.nested.linkPath);
    await fs.symlink(currentFile, context.nested.linkPath, 'file');

    await mergeExcludedDirectory(context.nested.linkPath, context.nextPath, context.options);
    const stagingRoot = path.join(context.root, 'staging');
    await fs.writeFile(path.join(stagingRoot, 'current.txt'), 'new-data');
    await fs.rename(context.options.previousRoot, path.join(context.root, 'old-shared-backup'));
    await fs.rename(stagingRoot, context.options.previousRoot);

    expect(await fs.readFile(context.nested.linkPath, 'utf8')).toBe('new-data');
    expect(await fs.realpath(context.nested.linkPath)).toBe(currentFile);
  });

  it('保留目录没有旧来源时使用新下载内容', async () => {
    const context = await createMergeContext();
    await fs.mkdir(path.dirname(context.nextPath), { recursive: true });
    await fs.writeFile(context.nextPath, 'new-metadata');

    await mergeExcludedDirectory(path.join(context.options.previousRoot, 'missing'), context.nextPath, context.options);

    expect(await fs.readFile(context.nextPath, 'utf8')).toBe('new-metadata');
  });

  it('同一 Store 中的跨库链接需要匹配准确的版本和平台登记', async () => {
    const context = await createMergeContext();
    const entry = context.registry.stores.get(context.nested.storeKey)!;
    context.registry.stores.delete(context.nested.storeKey);
    context.registry.stores.set(context.registry.getStoreKey(entry.libName, 'other-commit', entry.platform), {
      ...entry, commit: 'other-commit',
    });
    context.registry.stores.set(context.registry.getStoreKey(entry.libName, entry.commit, 'wasm'), {
      ...entry, platform: 'wasm',
    });
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});

    await expect(mergeExcludedDirectory(context.nested.linkPath, context.nextPath, context.options))
      .rejects.toThrow('目标未匹配受管理 Store');

    expect(error).toHaveBeenCalledWith(expect.stringContaining('registryKey=none'));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('action=rollback'));
  });

  it('登记目录内部的外部转向链接按最终物理边界校验', async () => {
    const context = await createMergeContext();
    const outside = path.join(context.root, 'outside');
    await fs.mkdir(outside);
    await fs.rename(context.nested.targetPath, `${context.nested.targetPath}-old`);
    await fs.symlink(outside, context.nested.targetPath,
      process.platform === 'win32' ? 'junction' : 'dir');

    await expect(mergeExcludedDirectory(context.nested.linkPath, context.nextPath, context.options))
      .rejects.toThrow('目标未匹配受管理 Store');

    expect(await fs.realpath(context.nested.linkPath)).toBe(await fs.realpath(outside));
  });
});
