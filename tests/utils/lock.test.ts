import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { isLocked, withFileLock } from '../../src/utils/lock.js';

describe('file lock', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) =>
      fs.rm(root, { recursive: true, force: true })
    ));
  });

  it('首次锁定不存在的业务文件时只创建父目录', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-file-lock-'));
    roots.push(root);
    const target = path.join(root, 'nested', 'registry.json');

    await withFileLock(target, async () => {
      await expect(fs.access(path.dirname(target))).resolves.toBeUndefined();
      await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('检查不存在的目标时不创建业务文件', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-file-lock-'));
    roots.push(root);
    const target = path.join(root, 'registry.json');

    await expect(isLocked(target)).resolves.toBe(false);
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
