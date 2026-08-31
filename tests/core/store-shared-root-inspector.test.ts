import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  inspectSharedRootArtifacts,
  sharedRootInspectorInternals,
} from '../../src/core/store-shared-root-inspector.js';
import { processRunner } from '../../src/core/download/process-runner.js';

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function createStoreRepository(): Promise<{
  storePath: string;
  sharedPath: string;
}> {
  const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-shared-root-'));
  roots.push(storePath);
  const sharedPath = path.join(storePath, 'demo', 'abc', '_shared');
  await fs.mkdir(path.join(sharedPath, 'wasm'), { recursive: true });
  await execFileAsync('git', ['init'], { cwd: sharedPath });
  await fs.writeFile(path.join(sharedPath, 'codepac-dep.json'), '{}');
  await fs.writeFile(path.join(sharedPath, 'FindDemo.cmake'), 'set(DEMO 1)');
  await fs.writeFile(path.join(sharedPath, 'wasm', 'codepac-dep.json'), '{}');
  await execFileAsync('git', ['add', '.'], { cwd: sharedPath });
  return { storePath, sharedPath };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))
  );
});

describe('StoreSharedRootInspector', () => {
  it('解析普通文件、可执行文件、符号链接和 Git 子模块模式', () => {
    const output = [
      '100644 aaaaaaaa 0\tcodepac-dep.json',
      '100755 bbbbbbbb 0\tscript.sh',
      '120000 cccccccc 0\tcurrent',
      '160000 dddddddd 0\troot-module',
      '100644 eeeeeeee 0\twasm/codepac-dep.json',
      '',
    ].join('\0');

    expect(sharedRootInspectorInternals.parseGitIndexEntries(output)).toEqual([
      { mode: '100644', stage: '0', filePath: 'codepac-dep.json' },
      { mode: '100755', stage: '0', filePath: 'script.sh' },
      { mode: '120000', stage: '0', filePath: 'current' },
      { mode: '160000', stage: '0', filePath: 'root-module' },
      { mode: '100644', stage: '0', filePath: 'wasm/codepac-dep.json' },
    ]);
    expect(sharedRootInspectorInternals.isSafeRootIndexFile('codepac-dep.json')).toBe(true);
    expect(sharedRootInspectorInternals.isSafeRootIndexFile('..')).toBe(false);
    expect(sharedRootInspectorInternals.isSafeRootIndexFile('wasm/config.json')).toBe(false);
  });

  it('根直属文件完整时返回健康，并排除平台子目录文件', async () => {
    const { storePath } = await createStoreRepository();

    const result = await inspectSharedRootArtifacts(storePath, {
      stage: 'top-level-existing',
      libName: 'demo',
      commit: 'abc',
    });

    expect(result).toEqual({
      status: 'healthy',
      expectedFiles: ['FindDemo.cmake', 'codepac-dep.json'],
      missingFiles: [],
      evidence: 'git-index',
    });
  });

  it('Git 索引登记的多个根文件缺失时要求修复', async () => {
    const { storePath, sharedPath } = await createStoreRepository();
    await fs.rm(path.join(sharedPath, 'codepac-dep.json'));
    await fs.rm(path.join(sharedPath, 'FindDemo.cmake'));

    const result = await inspectSharedRootArtifacts(storePath, {
      stage: 'nested-existing',
      libName: 'demo',
      commit: 'abc',
    });

    expect(result.status).toBe('repair-required');
    expect(result.expectedFiles).toEqual(['FindDemo.cmake', 'codepac-dep.json']);
    expect(result.missingFiles).toEqual(['FindDemo.cmake', 'codepac-dep.json']);
  });

  it('Git 索引不存在时保留当前状态', async () => {
    const storePath = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-shared-root-'));
    roots.push(storePath);
    await fs.mkdir(path.join(storePath, 'demo', 'abc', '_shared'), { recursive: true });

    await expect(inspectSharedRootArtifacts(storePath, {
      stage: 'top-level-existing',
      libName: 'demo',
      commit: 'abc',
    })).resolves.toEqual({
      status: 'unknown',
      expectedFiles: [],
      missingFiles: [],
      evidence: 'unavailable',
      reason: 'git-index-missing',
    });
  });

  it('Git 索引损坏时返回未知状态，不把检查异常当作内容损坏', async () => {
    const { storePath, sharedPath } = await createStoreRepository();
    await fs.writeFile(path.join(sharedPath, '.git', 'index'), 'broken-index');

    const result = await inspectSharedRootArtifacts(storePath, {
      stage: 'top-level-existing',
      libName: 'demo',
      commit: 'abc',
    });

    expect(result.status).toBe('unknown');
    expect(result.evidence).toBe('unavailable');
    expect(result.reason).toMatch(/^git-index-unreadable:/);
  });

  it('Git 索引检查超时时返回未知状态并保留现有共享内容', async () => {
    const { storePath } = await createStoreRepository();
    vi.spyOn(processRunner, 'run').mockResolvedValue({
      started: true,
      exitCode: null,
      signal: 'SIGTERM',
      durationMs: 5000,
      stdoutTail: '',
      stderrTail: '',
      timedOut: true,
    });

    await expect(inspectSharedRootArtifacts(storePath, {
      stage: 'top-level-existing',
      libName: 'demo',
      commit: 'abc',
    })).resolves.toMatchObject({
      status: 'unknown',
      evidence: 'unavailable',
      reason: 'git-index-unreadable:timeout',
    });
  });
});
