import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPathInsideStore, measureDirectory, pathExists } from '../../src/core/space/meter.js';

describe('space meter', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('measures allocated directory space', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-space-meter-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, 'data.bin'), Buffer.alloc(8192, 1));

    const result = await measureDirectory(root, {
      preferredBasis: 'allocated',
      symlinkPolicy: 'preserve',
    });

    expect(result.bytes).toBeGreaterThan(0);
    expect(['allocated', 'logical']).toContain(result.basis);
    expect(['exact', 'approximate']).toContain(result.quality);
  });

  it('keeps missing directory distinct from an estimate', async () => {
    const result = await measureDirectory('/tmp/td-space-meter-does-not-exist', {
      preferredBasis: 'allocated',
      symlinkPolicy: 'preserve',
    });

    expect(result.bytes).toBe(0);
    expect(result.quality).toBe('exact');
    expect(result.reason).toBe('目录不存在');
  });

  it('keeps access failures distinct from a missing directory', async () => {
    const access = vi.spyOn(fs, 'access').mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: 'EACCES' })
    );
    try {
      const result = await measureDirectory('/restricted/store-entry', {
        preferredBasis: 'allocated',
        symlinkPolicy: 'preserve',
      });

      expect(result.bytes).toBe(0);
      expect(result.quality).toBe('partial');
      expect(result.reason).toBe('目录访问失败: permission denied');
    } finally {
      access.mockRestore();
    }
  });

  it('propagates access failures while checking path existence', async () => {
    const lstat = vi.spyOn(fs, 'lstat').mockRejectedValueOnce(
      Object.assign(new Error('input output error'), { code: 'EIO' })
    );
    try {
      await expect(pathExists('/offline/store-entry')).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      lstat.mockRestore();
    }
  });

  it('rejects targets outside the Store directory', () => {
    expect(isPathInsideStore('/tmp/store', '/tmp/store/lib/commit')).toBe(true);
    expect(isPathInsideStore('/tmp/store', '/tmp/outside')).toBe(false);
    expect(isPathInsideStore('/tmp/store', '/tmp/store')).toBe(false);
  });
});
