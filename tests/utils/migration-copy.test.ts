import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { estimateMigrationSpace } from '../../src/core/space/estimator.js';
import {
  copyDirWithProgress,
  rewriteInternalSymlinks,
  verifyCopiedDirectory,
} from '../../src/utils/fs-utils.js';

const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-migration-copy-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('Store 迁移复制规则', () => {
  it('保留符号链接并改写 Store 内部绝对目标', async () => {
    const root = await createRoot();
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    const external = path.join(root, 'external');
    await fs.mkdir(path.join(source, 'content'), { recursive: true });
    await fs.mkdir(external, { recursive: true });
    await fs.writeFile(path.join(source, 'root.txt'), 'root-content');
    await fs.writeFile(path.join(source, 'content', 'nested.txt'), 'nested-content');
    await fs.symlink(path.join(source, 'content'), path.join(source, 'internal-link'));
    await fs.symlink(external, path.join(source, 'external-link'));
    await fs.symlink('root.txt', path.join(source, 'relative-link'));

    const estimate = await estimateMigrationSpace(source);
    expect(estimate.status).toBe('available');
    expect(estimate.warnings).toContainEqual(expect.stringContaining('Store 外部'));
    const onProgress = vi.fn();
    const options = {
      preserveSymlinks: true,
      rewriteInternalAbsoluteSymlinks: {
        sourceRoot: source,
        destinationRoot: destination,
      },
    };
    await copyDirWithProgress(source, destination, estimate.amount!.bytes, onProgress, options);

    expect(await fs.readlink(path.join(destination, 'internal-link'))).toBe(
      path.join(destination, 'content')
    );
    expect(await fs.readlink(path.join(destination, 'external-link'))).toBe(external);
    expect(await fs.readlink(path.join(destination, 'relative-link'))).toBe('root.txt');
    expect(onProgress).toHaveBeenLastCalledWith(estimate.amount!.bytes, estimate.amount!.bytes);
    await expect(verifyCopiedDirectory(source, destination, options)).resolves.toEqual({
      valid: true,
    });
  });

  it('更新项目目录中的顶层和内部 Store 链接并保留外部链接', async () => {
    const root = await createRoot();
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    const project = path.join(root, 'project-lib');
    const external = path.join(root, 'external');
    await fs.mkdir(path.join(source, 'lib', 'commit', 'macOS'), { recursive: true });
    await fs.mkdir(path.join(destination, 'lib', 'commit', 'macOS'), { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(external, { recursive: true });
    await fs.symlink(path.join(source, 'lib', 'commit', 'macOS'), path.join(project, 'macOS'));
    await fs.symlink(path.join(source, 'lib', 'commit'), path.join(project, 'shared'));
    await fs.symlink(external, path.join(project, 'external'));

    const updated = await rewriteInternalSymlinks(project, source, destination);

    expect(updated).toBe(2);
    expect(await fs.readlink(path.join(project, 'macOS'))).toBe(
      path.join(destination, 'lib', 'commit', 'macOS')
    );
    expect(await fs.readlink(path.join(project, 'shared'))).toBe(
      path.join(destination, 'lib', 'commit')
    );
    expect(await fs.readlink(path.join(project, 'external'))).toBe(external);
  });

  it('复制结构缺失时验证失败', async () => {
    const root = await createRoot();
    const source = path.join(root, 'source');
    const destination = path.join(root, 'destination');
    await fs.mkdir(source);
    await fs.mkdir(destination);
    await fs.writeFile(path.join(source, 'missing.txt'), 'content');

    const result = await verifyCopiedDirectory(source, destination, { preserveSymlinks: true });

    expect(result.valid).toBe(false);
    expect(result.error).toContain('目录内容不一致');
  });
});
