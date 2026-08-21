import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeDownloadedArtifact } from '../../src/core/download/downloaded-artifact-analyzer.js';

const temporaryDirectories: string[] = [];

async function createArtifact(entries: Record<string, string | null>): Promise<{ tempDir: string; libDir: string }> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-artifact-'));
  temporaryDirectories.push(tempDir);
  const libDir = path.join(tempDir, 'demo');
  await fs.mkdir(libDir, { recursive: true });
  for (const [relativePath, content] of Object.entries(entries)) {
    const target = path.join(libDir, relativePath);
    if (content === null) {
      await fs.mkdir(target, { recursive: true });
    } else {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
    }
  }
  return { tempDir, libDir };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe('DownloadedArtifactAnalyzer', () => {
  it('识别普通平台、共享文件和未请求平台', async () => {
    const artifact = await createArtifact({
      'macOS/libdemo.dylib': 'binary',
      'macOS-asan/libdemo.dylib': 'asan',
      'README.md': 'demo',
      'include/demo.h': 'header',
    });

    const result = await analyzeDownloadedArtifact({
      ...artifact,
      platforms: ['macOS'],
    });

    expect(result.allPlatformDirs).toEqual(['macOS', 'macOS-asan']);
    expect(result.platformDirs).toEqual(['macOS']);
    expect(result.cleanedPlatforms).toEqual(['macOS-asan']);
    expect(result.sharedFiles).toEqual(['README.md', 'include']);
    await expect(fs.stat(path.join(artifact.libDir, 'macOS-asan'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('按大小写不敏感识别平台并保留实际目录内容', async () => {
    const artifact = await createArtifact({
      'macos/libdemo.dylib': 'binary',
      '.hidden-config': 'config',
    });

    const result = await analyzeDownloadedArtifact({
      ...artifact,
      platforms: ['macOS'],
    });

    expect(result.allPlatformDirs).toEqual(['macOS']);
    expect(result.platformDirs).toEqual(['macOS']);
    expect(result.sharedFiles).toEqual(['.hidden-config']);
  });

  it('识别纯 General 产物', async () => {
    const artifact = await createArtifact({
      'include/demo.h': 'header',
      '.gitignore': '*.tmp',
    });

    const result = await analyzeDownloadedArtifact({
      ...artifact,
      platforms: ['wasm'],
      sparse: { common: ['include'] },
    });

    expect(result.allPlatformDirs).toEqual([]);
    expect(result.platformDirs).toEqual([]);
    expect(result.sharedFiles).toEqual(expect.arrayContaining(['include', '.gitignore']));
    expect(result.cleanedPlatforms).toEqual([]);
  });

  it('空平台目录不能伪装成平台产物', async () => {
    const artifact = await createArtifact({
      macOS: null,
      'README.md': 'demo',
    });

    const result = await analyzeDownloadedArtifact({
      ...artifact,
      platforms: ['macOS'],
    });

    expect(result.allPlatformDirs).toEqual([]);
    expect(result.sharedFiles).toEqual(expect.arrayContaining(['macOS', 'README.md']));
  });

  it('隐藏业务文件可以使平台目录成为有效产物', async () => {
    const artifact = await createArtifact({
      'wasm/.keep': 'marker',
    });

    const result = await analyzeDownloadedArtifact({
      ...artifact,
      platforms: ['wasm'],
    });

    expect(result.platformDirs).toEqual(['wasm']);
  });

  it('只有 Git 元数据时拒绝空业务产物', async () => {
    const artifact = await createArtifact({
      '.git/HEAD': 'ref: refs/heads/main',
      '.gitmodules': '[submodule]',
    });

    await expect(analyzeDownloadedArtifact({ ...artifact, platforms: ['macOS'] }))
      .rejects.toThrow('没有业务内容');
  });

  it('空共享目录和仅元数据共享目录不能构成有效产物', async () => {
    const artifact = await createArtifact({
      _shared: null,
      'include/.git/HEAD': 'ref: refs/heads/main',
    });

    await expect(analyzeDownloadedArtifact({ ...artifact, platforms: ['macOS'] }))
      .rejects.toThrow('没有业务内容');
  });

  it('缺失产物目录时返回可定位的读取错误', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-artifact-missing-'));
    temporaryDirectories.push(tempDir);
    await expect(analyzeDownloadedArtifact({
      tempDir,
      libDir: path.join(tempDir, 'missing'),
      platforms: ['macOS'],
    })).rejects.toThrow('不可读取');
  });

  it('产物路径不是目录时返回读取错误', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-artifact-file-'));
    temporaryDirectories.push(tempDir);
    const libPath = path.join(tempDir, 'demo');
    await fs.writeFile(libPath, 'not-a-directory', 'utf8');

    await expect(analyzeDownloadedArtifact({
      tempDir,
      libDir: libPath,
      platforms: ['macOS'],
    })).rejects.toThrow('不可读取');
  });
});
