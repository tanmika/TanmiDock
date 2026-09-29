import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { tryDownloadWithGit } from '../../src/core/download/git-lightweight-downloader.js';

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))
  );
});

describe('Git 轻量下载 CodePac cone 语义', () => {
  it('保留根文件、祖先直属文件和选择目录后代，排除同级未选目录', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-cone-download-'));
    roots.push(root);
    const source = path.join(root, 'source');
    const downloadRoot = path.join(root, 'download');
    const libDir = path.join(downloadRoot, 'libDemo');
    await fs.mkdir(path.join(source, 'wasm', 'deep'), { recursive: true });
    await fs.mkdir(path.join(source, 'wasm', 'sibling'), { recursive: true });
    await fs.mkdir(path.join(source, 'macOS'), { recursive: true });
    await fs.writeFile(path.join(source, 'codepac-dep.json'), '{"version":"1.0.0"}');
    await fs.writeFile(path.join(source, 'FindDemo.cmake'), 'set(DEMO 1)');
    await fs.writeFile(path.join(source, 'wasm', 'ancestor.cmake'), 'set(WASM 1)');
    await fs.writeFile(path.join(source, 'wasm', 'deep', 'payload.txt'), 'wasm payload');
    await fs.writeFile(path.join(source, 'wasm', 'sibling', 'ignored.txt'), 'ignored');
    await fs.writeFile(path.join(source, 'macOS', 'ignored.txt'), 'ignored');
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: source });
    await execFileAsync('git', ['add', '.'], { cwd: source });
    await execFileAsync(
      'git',
      ['-c', 'user.name=TanmiDock Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture'],
      { cwd: source }
    );
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: source });
    await fs.mkdir(downloadRoot, { recursive: true });

    await expect(tryDownloadWithGit({
      url: source,
      commit: stdout.trim(),
      branch: 'main',
      platforms: ['wasm'],
      sparse: { wasm: ['wasm/deep'] },
    }, downloadRoot, libDir)).resolves.toBe(true);

    await expect(fs.readFile(path.join(libDir, 'codepac-dep.json'), 'utf-8'))
      .resolves.toBe('{"version":"1.0.0"}');
    await expect(fs.readFile(path.join(libDir, 'FindDemo.cmake'), 'utf-8'))
      .resolves.toBe('set(DEMO 1)');
    await expect(fs.readFile(path.join(libDir, 'wasm', 'ancestor.cmake'), 'utf-8'))
      .resolves.toBe('set(WASM 1)');
    await expect(fs.readFile(path.join(libDir, 'wasm', 'deep', 'payload.txt'), 'utf-8'))
      .resolves.toBe('wasm payload');
    await expect(fs.access(path.join(libDir, 'wasm', 'sibling', 'ignored.txt')))
      .rejects.toThrow();
    await expect(fs.access(path.join(libDir, 'macOS', 'ignored.txt')))
      .rejects.toThrow();
  }, 60_000);

  it('无显式 sparse 时下载 cone 可见的根文件和目标平台 LFS 实体', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-cone-lfs-'));
    roots.push(root);
    const source = path.join(root, 'source');
    const downloadRoot = path.join(root, 'download');
    const libDir = path.join(downloadRoot, 'libLfsDemo');
    await fs.mkdir(path.join(source, 'wasm'), { recursive: true });
    await fs.mkdir(path.join(source, 'macOS'), { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: source });
    // 临时仓库可能继承本机 Git 模板中的 pre-push 钩子；测试只验证
    // LFS 产物，不应因模板钩子已存在而无法初始化 LFS。
    await execFileAsync('git', ['lfs', 'install', '--local', '--force'], { cwd: source });
    await execFileAsync('git', ['lfs', 'track', '*.bin'], { cwd: source });
    await fs.writeFile(path.join(source, 'root.bin'), 'root lfs payload');
    await fs.writeFile(path.join(source, 'wasm', 'payload.bin'), 'wasm lfs payload');
    await fs.writeFile(path.join(source, 'macOS', 'ignored.bin'), 'macOS lfs payload');
    await execFileAsync('git', ['add', '.'], { cwd: source });
    await execFileAsync(
      'git',
      ['-c', 'user.name=TanmiDock Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'lfs fixture'],
      { cwd: source }
    );
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: source });
    await fs.mkdir(downloadRoot, { recursive: true });

    await expect(tryDownloadWithGit({
      url: source,
      commit: stdout.trim(),
      branch: 'main',
      platforms: ['wasm'],
    }, downloadRoot, libDir)).resolves.toBe(true);

    await expect(fs.readFile(path.join(libDir, 'root.bin'), 'utf-8'))
      .resolves.toBe('root lfs payload');
    await expect(fs.readFile(path.join(libDir, 'wasm', 'payload.bin'), 'utf-8'))
      .resolves.toBe('wasm lfs payload');
    await expect(fs.access(path.join(libDir, 'macOS', 'ignored.bin'))).rejects.toThrow();
  }, 60_000);
});
