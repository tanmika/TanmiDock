/**
 * TC-032: Store 中已没有父库版本时，td link 修复工作区
 *
 * 结论：现有 td link（不加 --force）即可自愈；--force、--only 结果相同。
 *
 * 现场（与 InstantApp2 一致）:
 * - 项目 3rdparty/libPixCook 是普通目录：.git、平台目录、resources_core、dependencies（旧版布局）
 *   都是指向 Store 中该版本的链接，但该版本目录已被删除，链接全部悬空
 * - 顶层文件 .gitattributes、README.md 是从 _shared 复制来的，内容与原版一致
 * - Registry 的 stores/libraries 中没有该版本，项目 dependencies 仍登记它及其嵌套依赖
 * - 该版本可以重新下载（下载替身）
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import * as codepac from '../../src/core/codepac.js';
import { linkProject } from '../../src/commands/link.js';
import { resetRegistry } from '../../src/core/registry.js';
import { Transaction } from '../../src/core/transaction.js';
import { releaseProject } from '../../src/commands/unlink.js';
import * as logger from '../../src/utils/logger.js';
import {
  createTestEnv,
  createMockGeneralStoreData,
  loadRegistry,
  saveRegistry,
  hashPath,
  type TestEnv,
} from './setup.js';

const PARENT = { libName: 'libPixCook', commit: '4024f934ebddf7feb350e49e55a67462e94a6ee3' };
const NESTED = { libName: 'libNested', commit: '9df21dc8b4b576a7aa5c0094daa8d7e8b8be60f0' };
const GITATTRIBUTES = '*.a filter=lfs diff=lfs merge=lfs -text\n';
const README = '# libPixCook\n';
const NESTED_CONFIG = JSON.stringify(
  {
    version: '1.0.0',
    vars: {},
    repos: {
      common: [
        {
          url: `https://github.com/test/${NESTED.libName}.git`,
          commit: NESTED.commit,
          branch: 'main',
          dir: NESTED.libName,
        },
      ],
    },
  },
  null,
  2
);

interface Scene {
  parentPath: string;
  parentStore: string;
  projectHash: string;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function createBrokenScene(env: TestEnv): Promise<Scene> {
  await createMockGeneralStoreData(env, NESTED.libName, NESTED.commit, { registerInRegistry: true });
  const thirdParty = path.join(env.projectDir, '3rdparty');
  const parentPath = path.join(thirdParty, PARENT.libName);
  const parentStore = path.join(env.storeDir, PARENT.libName, PARENT.commit);
  await fs.mkdir(parentPath, { recursive: true });
  await fs.writeFile(
    path.join(thirdParty, 'codepac-dep.json'),
    JSON.stringify(
      {
        version: '1.0.0',
        vars: {},
        repos: {
          common: [
            {
              url: `https://github.com/test/${PARENT.libName}.git`,
              commit: PARENT.commit,
              branch: 'main',
              dir: PARENT.libName,
            },
          ],
        },
        actions: {
          common: [
            {
              name: 'installNested',
              command: `codepac install ${NESTED.libName} --configdir ${PARENT.libName}/dependencies`,
            },
          ],
        },
      },
      null,
      2
    )
  );
  // 悬空链接：Store 中该版本已不存在。
  await fs.symlink(path.join(parentStore, '_shared', '.git'), path.join(parentPath, '.git'), 'dir');
  await fs.symlink(path.join(parentStore, 'macOS'), path.join(parentPath, 'macOS'), 'dir');
  await fs.symlink(
    path.join(parentStore, '_shared', 'resources_core'),
    path.join(parentPath, 'resources_core'),
    'dir'
  );
  await fs.symlink(
    path.join(parentStore, '_shared', 'dependencies'),
    path.join(parentPath, 'dependencies'),
    'dir'
  );
  // 从 _shared 复制来的顶层文件，内容与原版一致。
  await fs.writeFile(path.join(parentPath, '.gitattributes'), GITATTRIBUTES);
  await fs.writeFile(path.join(parentPath, 'README.md'), README);

  const projectHash = hashPath(env.projectDir);
  const registry = await loadRegistry(env);
  registry.projects[projectHash] = {
    path: env.projectDir,
    configPath: path.join(thirdParty, 'codepac-dep.json'),
    lastLinked: new Date('2026-04-27T00:00:00Z').toISOString(),
    platforms: ['macOS'],
    dependencies: [
      { ...PARENT, platform: 'macOS', linkedPath: '3rdparty/libPixCook' },
      { ...NESTED, platform: 'general', linkedPath: '3rdparty/libPixCook/dependencies/libNested' },
    ],
  };
  registry.stores[`${NESTED.libName}:${NESTED.commit}:general`].usedBy = [projectHash];
  await saveRegistry(env, registry);
  return { parentPath, parentStore, projectHash };
}

function mockParentDownload(env: TestEnv) {
  return vi.spyOn(codepac, 'downloadToTemp').mockImplementation(async (options) => {
    if (options.libName !== PARENT.libName) {
      throw new Error(`unexpected download: ${options.libName}`);
    }
    const tempDir = await fs.mkdtemp(path.join(env.tempDir, 'pixcook-download-'));
    const libDir = path.join(tempDir, PARENT.libName);
    await fs.mkdir(path.join(libDir, 'macOS'), { recursive: true });
    await fs.mkdir(path.join(libDir, '.git'), { recursive: true });
    await fs.mkdir(path.join(libDir, 'resources_core'), { recursive: true });
    await fs.mkdir(path.join(libDir, 'dependencies'), { recursive: true });
    await fs.writeFile(path.join(libDir, 'macOS', 'lib.a'), 'downloaded macOS');
    await fs.writeFile(path.join(libDir, '.git', 'commit_hash'), PARENT.commit);
    await fs.writeFile(path.join(libDir, 'resources_core', 'model.bin'), 'model');
    await fs.writeFile(path.join(libDir, 'dependencies', 'codepac-dep.json'), NESTED_CONFIG);
    await fs.writeFile(path.join(libDir, '.gitattributes'), GITATTRIBUTES);
    await fs.writeFile(path.join(libDir, 'README.md'), README);
    return {
      tempDir,
      libDir,
      allPlatformDirs: ['macOS'],
      platformDirs: ['macOS'],
      sharedFiles: ['.git', '.gitattributes', 'README.md', 'resources_core', 'dependencies'],
      cleanedPlatforms: [],
    };
  });
}

async function runLink(env: TestEnv, extra: { force?: boolean; only?: string[] }): Promise<unknown> {
  process.env.TANMI_DOCK_HOME = env.homeDir;
  resetRegistry();
  try {
    await linkProject(env.projectDir, {
      platform: ['macOS'],
      yes: true,
      download: true,
      dryRun: false,
      submodules: true,
      ...extra,
    });
    return null;
  } catch (err) {
    return err;
  }
}

async function describeOutcome(env: TestEnv, scene: Scene) {
  const parentEntries = (await exists(scene.parentPath)) ? await fs.readdir(scene.parentPath) : [];
  const registry = await loadRegistry(env);
  return {
    parentEntries: parentEntries.sort(),
    macOSResolves: await exists(path.join(scene.parentPath, 'macOS', 'lib.a')),
    dependenciesIsLink: (await fs.lstat(path.join(scene.parentPath, 'dependencies')).catch(() => null))
      ?.isSymbolicLink(),
    nestedPresent: await exists(path.join(scene.parentPath, 'dependencies', NESTED.libName, 'common.cmake')),
    nestedConfigPresent: await exists(path.join(scene.parentPath, 'dependencies', 'codepac-dep.json')),
    gitResolves: await exists(path.join(scene.parentPath, '.git', 'commit_hash')),
    readme: await fs.readFile(path.join(scene.parentPath, 'README.md'), 'utf-8').catch(() => null),
    projectBackups: (await fs.readdir(path.dirname(scene.parentPath))).filter((name) => name.startsWith('.')),
    storeVersionPresent: await exists(path.join(scene.parentStore, 'macOS', 'lib.a')),
    storeKeys: Object.keys(registry.stores).sort(),
    projectDeps: registry.projects[scene.projectHash]?.dependencies.map((d) => d.linkedPath),
    pendingTransactions: (await Transaction.getPendingTransactions()).length,
    backups: (await fs.readdir(path.join(env.homeDir, 'backups')).catch(() => [])).length,
  };
}

async function releasePlan(env: TestEnv): Promise<{ status: string; summary: Record<string, number> }> {
  process.env.TANMI_DOCK_HOME = env.homeDir;
  resetRegistry();
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await logger.withStdoutLogsSuppressed(() =>
      releaseProject(env.projectDir, { dryRun: true, json: true })
    );
  } finally {
    logSpy.mockRestore();
  }
  return JSON.parse(lines.join('\n'));
}

describe('TC-032: Store 中已没有父库版本时 td link 修复工作区', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  for (const [label, extra] of [
    ['td link -y', {}],
    ['td link -y --force', { force: true }],
    ['td link -y --only libPixCook', { only: [PARENT.libName] }],
  ] as const) {
    it(`${label}: 重新下载父库版本，重建链接与嵌套依赖，事务完整提交`, async () => {
      env = await createTestEnv();
      const scene = await createBrokenScene(env);
      const download = mockParentDownload(env);

      expect(await runLink(env, extra)).toBeNull();

      expect(download.mock.calls.map((call) => call[0].libName)).toEqual([PARENT.libName]);
      const outcome = await describeOutcome(env, scene);
      expect(outcome).toMatchObject({
        macOSResolves: true,
        gitResolves: true,
        dependenciesIsLink: false,
        nestedPresent: true,
        nestedConfigPresent: true,
        readme: README,
        storeVersionPresent: true,
        projectDeps: ['3rdparty/libPixCook', '3rdparty/libPixCook/dependencies/libNested'],
        pendingTransactions: 0,
        backups: 0,
      });
      expect(outcome.storeKeys).toEqual(
        expect.arrayContaining([
          `${PARENT.libName}:${PARENT.commit}:macOS`,
          `${PARENT.libName}:${PARENT.commit}:_shared`,
        ])
      );
      expect(outcome.projectBackups.filter((name) => name.includes('tanmi-dock'))).toEqual([]);
      await expect(fs.readdir(path.join(env.homeDir, 'transactions'))).resolves.toEqual([]);

      // 修复后释放模式可以完整释放该项目。
      const plan = await releasePlan(env);
      expect(plan).toMatchObject({ status: 'planned', summary: { skip: 0, release: 2 } });
    });
  }
});
