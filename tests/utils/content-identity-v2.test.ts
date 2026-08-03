import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { getDirectoryContentIdentity } from '../../src/utils/fs-utils.js';

describe('directory content identity v2', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-content-v2-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('separates path and content fields that collided in v1', async () => {
    const left = path.join(root, 'left');
    const right = path.join(root, 'right');
    await fs.mkdir(left);
    await fs.mkdir(right);
    await fs.writeFile(path.join(left, 'ab'), 'c');
    await fs.writeFile(path.join(right, 'a'), 'bc');

    expect((await getDirectoryContentIdentity(left)).contentHash)
      .not.toBe((await getDirectoryContentIdentity(right)).contentHash);
  });

  it('includes empty directories and returns node count separately from file count', async () => {
    const before = await getDirectoryContentIdentity(root);
    await fs.mkdir(path.join(root, 'empty'));
    const after = await getDirectoryContentIdentity(root);

    expect(before.fileCount).toBe(0);
    expect(before.nodeCount).toBe(0);
    expect(after.fileCount).toBe(0);
    expect(after.nodeCount).toBe(1);
    expect(after.contentHash).not.toBe(before.contentHash);
  });

  it('detects symlink addition, deletion and target changes', async () => {
    await fs.writeFile(path.join(root, 'a.txt'), 'same');
    await fs.writeFile(path.join(root, 'b.txt'), 'same');
    const withoutLink = await getDirectoryContentIdentity(root);
    const linkPath = path.join(root, 'current');
    await fs.symlink('a.txt', linkPath);
    const targetA = await getDirectoryContentIdentity(root);
    await fs.unlink(linkPath);
    const deleted = await getDirectoryContentIdentity(root);
    await fs.symlink('b.txt', linkPath);
    const targetB = await getDirectoryContentIdentity(root);

    expect(targetA.contentHash).not.toBe(withoutLink.contentHash);
    expect(deleted.contentHash).toBe(withoutLink.contentHash);
    expect(targetB.contentHash).not.toBe(targetA.contentHash);
  });

  it('reads each symlink target once while building one identity snapshot', async () => {
    await fs.writeFile(path.join(root, 'target.txt'), 'content');
    await fs.symlink('target.txt', path.join(root, 'current'));
    const readlink = vi.spyOn(fs, 'readlink');

    const identity = await getDirectoryContentIdentity(root);

    expect(identity.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(readlink).toHaveBeenCalledOnce();
  });

  it('is stable regardless of directory entry creation order', async () => {
    const left = path.join(root, 'left');
    const right = path.join(root, 'right');
    await fs.mkdir(left);
    await fs.mkdir(right);
    await fs.writeFile(path.join(left, 'b'), 'two');
    await fs.writeFile(path.join(left, 'a'), 'one');
    await fs.writeFile(path.join(right, 'a'), 'one');
    await fs.writeFile(path.join(right, 'b'), 'two');

    expect(await getDirectoryContentIdentity(left)).toEqual(
      await getDirectoryContentIdentity(right)
    );
  });
});
