import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createSpaceAmount } from './types.js';
import type { MeasureOptions, SpaceAmount } from './types.js';
import { debug } from '../../utils/logger.js';
import { isPathMissingError } from '../../utils/fs-utils.js';

const execFileAsync = promisify(execFile);

async function measureAllocated(targetPath: string, timeoutMs: number): Promise<SpaceAmount> {
  const { stdout } = await execFileAsync('du', ['-sk', targetPath], { timeout: timeoutMs });
  const sizeKB = Number.parseInt(stdout.trim().split(/\s+/)[0] ?? '', 10);
  if (!Number.isFinite(sizeKB)) {
    throw new Error(`无法解析 du 输出: ${stdout.trim()}`);
  }
  return createSpaceAmount(sizeKB * 1024, 'allocated', 'exact');
}

async function measureLogical(
  targetPath: string,
  symlinkPolicy: MeasureOptions['symlinkPolicy'],
  visited: Set<string>
): Promise<number> {
  const lstat = await fs.lstat(targetPath);
  if (lstat.isSymbolicLink()) {
    if (symlinkPolicy === 'preserve') return lstat.size;
    const realPath = await fs.realpath(targetPath);
    if (visited.has(realPath)) return 0;
    visited.add(realPath);
    return measureLogical(realPath, symlinkPolicy, visited);
  }
  if (lstat.isFile()) return lstat.size;
  if (!lstat.isDirectory()) return lstat.size;

  const entries = await fs.readdir(targetPath);
  let total = 0;
  for (const entry of entries) {
    total += await measureLogical(path.join(targetPath, entry), symlinkPolicy, visited);
  }
  return total;
}

export async function measureDirectory(
  targetPath: string,
  options: MeasureOptions
): Promise<SpaceAmount> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 30000;
  try {
    await fs.access(targetPath);
  } catch (err) {
    const missing = isPathMissingError(err);
    const amount = createSpaceAmount(
      0,
      options.preferredBasis,
      missing ? 'exact' : 'partial',
      missing ? '目录不存在' : `目录访问失败: ${(err as Error).message}`
    );
    debug(
      `[space] 目录测量完成: target=${targetPath}, basis=${amount.basis}, quality=${amount.quality}, bytes=0, symlinkPolicy=${options.symlinkPolicy}, durationMs=${Date.now() - startedAt}, reason=${missing ? 'missing' : 'unavailable'}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
    );
    return amount;
  }

  if (options.preferredBasis === 'allocated' && options.symlinkPolicy === 'preserve') {
    try {
      const amount = await measureAllocated(targetPath, timeoutMs);
      debug(
        `[space] 目录测量完成: target=${targetPath}, basis=${amount.basis}, quality=${amount.quality}, bytes=${amount.bytes}, symlinkPolicy=${options.symlinkPolicy}, durationMs=${Date.now() - startedAt}`
      );
      return amount;
    } catch (err) {
      const bytes = await measureLogical(targetPath, 'preserve', new Set());
      const amount = createSpaceAmount(
        bytes,
        'logical',
        'approximate',
        `磁盘占用测量失败，使用文件长度估算: ${(err as Error).message}`
      );
      debug(
        `[space] 目录测量回退: target=${targetPath}, preferred=allocated, fallback=logical, quality=${amount.quality}, bytes=${bytes}, symlinkPolicy=preserve, durationMs=${Date.now() - startedAt}, error=${(err as Error).message}`
      );
      return amount;
    }
  }

  try {
    const bytes = await measureLogical(targetPath, options.symlinkPolicy, new Set());
    const amount = createSpaceAmount(bytes, 'logical', 'exact');
    debug(
      `[space] 目录测量完成: target=${targetPath}, basis=logical, quality=exact, bytes=${bytes}, symlinkPolicy=${options.symlinkPolicy}, durationMs=${Date.now() - startedAt}`
    );
    return amount;
  } catch (err) {
    const amount = createSpaceAmount(
      0,
      'logical',
      'partial',
      `目录测量未完成: ${(err as Error).message}`
    );
    debug(
      `[space] 目录测量失败: target=${targetPath}, basis=logical, quality=partial, bytes=0, symlinkPolicy=${options.symlinkPolicy}, durationMs=${Date.now() - startedAt}, error=${(err as Error).message}`
    );
    return amount;
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (err) {
    if (isPathMissingError(err)) return false;
    throw err;
  }
}

export function isPathInsideStore(storePath: string, targetPath: string): boolean {
  const relative = path.relative(path.resolve(storePath), path.resolve(targetPath));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}
