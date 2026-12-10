import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  inspectLinkOnlyRemainder,
  synchronizeLinkOnlyCache,
  type LinkOnlyLibraryAvailability,
  type ResolveLinkOnlyLibraryAvailability,
} from '../../src/core/link/only-cache-sync.js';
import type { LinkOnlyRemainder } from '../../src/core/link/only-selection.js';
import type {
  LinkScopePresentation,
  LinkScopePresentationEvent,
} from '../../src/core/link/types.js';
import type {
  DependencyDiagnostic,
  ProjectDependencyNode,
} from '../../src/core/project-dependency-graph.js';
import { Transaction } from '../../src/core/transaction.js';
import type { DependencyRef, ParsedDependency } from '../../src/types/index.js';

describe('td link --only 的配置快照同步', () => {
  let rootDir: string;
  let projectRoot: string;
  let storePath: string;
  let thirdParty: string;
  let mainConfigPath: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'td-only-cache-')));
    projectRoot = path.join(rootDir, 'project');
    storePath = path.join(rootDir, 'store');
    thirdParty = path.join(projectRoot, '3rdparty');
    mainConfigPath = path.join(thirdParty, 'codepac-dep.json');
    originalHome = process.env.TANMI_DOCK_HOME;
    process.env.TANMI_DOCK_HOME = path.join(rootDir, 'home');
    await fs.mkdir(thirdParty, { recursive: true });
    await fs.mkdir(storePath, { recursive: true });
    await fs.writeFile(mainConfigPath, '{"version":"current"}', 'utf-8');
    availability = {};
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.TANMI_DOCK_HOME;
    else process.env.TANMI_DOCK_HOME = originalHome;
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  function node(
    libName: string,
    commit: string,
    linkedPath: string,
    options: { source?: ProjectDependencyNode['source']; configPath?: string; scope?: string } = {}
  ): ProjectDependencyNode {
    return {
      dependency: { libName, commit } as ParsedDependency,
      source: options.source ?? 'direct',
      configPath: options.configPath ?? mainConfigPath,
      targetDir: path.dirname(path.join(projectRoot, linkedPath)),
      linkedPath,
      ...(options.scope ? { scope: options.scope } : {}),
      effectiveCodepacPlatforms: [],
      effectiveLinkPlatforms: ['macOS'],
      effectiveVars: {},
      effectiveDownloadOptions: { fullGit: false, unshallow: false, disableSparse: false },
    };
  }

  function ref(
    libName: string,
    commit: string,
    platform: string,
    linkedPath: string,
    scope?: string
  ): DependencyRef {
    return { libName, commit, platform, linkedPath, ...(scope ? { scope } : {}) };
  }

  /** 平台库：项目目录是实体目录，平台项是指向 Store 中该版本平台目录的链接。 */
  async function linkPlatformLibrary(
    libName: string,
    commit: string,
    linkedPath: string,
    platforms: string[]
  ): Promise<void> {
    const localPath = path.join(projectRoot, linkedPath);
    await fs.mkdir(localPath, { recursive: true });
    for (const platform of platforms) {
      const storePlatformPath = path.join(storePath, libName, commit, platform);
      await fs.mkdir(storePlatformPath, { recursive: true });
      await fs.symlink(storePlatformPath, path.join(localPath, platform), 'dir');
    }
  }

  /** General 库：项目路径是指向 Store 中该版本 _shared 的链接。 */
  async function linkGeneralLibrary(
    libName: string,
    commit: string,
    linkedPath: string
  ): Promise<void> {
    const sharedPath = path.join(storePath, libName, commit, '_shared');
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.mkdir(path.dirname(path.join(projectRoot, linkedPath)), { recursive: true });
    await fs.symlink(sharedPath, path.join(projectRoot, linkedPath), 'dir');
  }

  async function writeSnapshot(configPath: string, content?: string): Promise<void> {
    const cacheDir = path.join(path.dirname(configPath), '.cache');
    await fs.mkdir(cacheDir, { recursive: true });
    const cachePath = path.join(cacheDir, path.basename(configPath));
    if (content === undefined) await fs.copyFile(configPath, cachePath);
    else await fs.writeFile(cachePath, content, 'utf-8');
  }

  /** 登记中的平台不可用记录；默认没有任何记录。 */
  let availability: Record<string, LinkOnlyLibraryAvailability> = {};
  const resolveAvailability: ResolveLinkOnlyLibraryAvailability = (dependency) =>
    availability[`${dependency.libName}:${dependency.commit}`] ?? {
      unavailablePlatforms: [],
      isGeneral: false,
    };

  function recordingPresentation(): {
    presentation: LinkScopePresentation;
    events: LinkScopePresentationEvent[];
  } {
    const events: LinkScopePresentationEvent[] = [];
    const presentation: LinkScopePresentation = {
      present: (event) => {
        events.push(event);
      },
      forParallelProgress: () => presentation,
    };
    return { presentation, events };
  }

  /** libB（平台库）、libGen（General）、libB 的嵌套依赖 libNested 都已按声明链接。 */
  async function createSyncedRemainder(): Promise<LinkOnlyRemainder> {
    const nestedConfigPath = path.join(thirdParty, 'libB', 'dependencies', 'codepac-dep.json');
    await linkPlatformLibrary('libB', 'b1', '3rdparty/libB', ['macOS']);
    await linkGeneralLibrary('libGen', 'g1', '3rdparty/libGen');
    await fs.mkdir(path.dirname(nestedConfigPath), { recursive: true });
    await fs.writeFile(nestedConfigPath, '{"nested":true}', 'utf-8');
    await writeSnapshot(nestedConfigPath);
    await linkPlatformLibrary('libNested', 'n1', '3rdparty/libB/dependencies/libNested', ['macOS']);
    return {
      nodes: [
        node('libB', 'b1', '3rdparty/libB'),
        node('libGen', 'g1', '3rdparty/libGen'),
        node('libNested', 'n1', '3rdparty/libB/dependencies/libNested', {
          source: 'nested',
          configPath: nestedConfigPath,
        }),
      ],
      diagnostics: [],
      registered: [
        ref('libB', 'b1', 'macOS', '3rdparty/libB'),
        ref('libGen', 'g1', 'general', '3rdparty/libGen'),
        ref('libNested', 'n1', 'macOS', '3rdparty/libB/dependencies/libNested'),
      ],
    };
  }

  describe('其余依赖核对', () => {
    it('平台库、General 库和嵌套依赖都已按声明链接时没有未同步条目', async () => {
      const remainder = await createSyncedRemainder();

      await expect(
        inspectLinkOnlyRemainder({ remainder, projectRoot, storePath, resolveAvailability })
      ).resolves.toEqual([]);
    });

    it('声明的版本没有登记时报告未登记', async () => {
      const remainder = await createSyncedRemainder();
      remainder.nodes[0] = node('libB', 'b2', '3rdparty/libB');

      const unsynced = await inspectLinkOnlyRemainder({
        remainder,
        projectRoot,
        storePath,
        resolveAvailability,
      });

      expect(unsynced).toEqual([
        expect.objectContaining({ name: '3rdparty/libB', reason: 'not-registered' }),
      ]);
    });

    it('登记是声明的版本但磁盘链接指向别的版本时报告未链接', async () => {
      const remainder = await createSyncedRemainder();
      remainder.nodes[0] = node('libB', 'b2', '3rdparty/libB');
      remainder.registered[0] = ref('libB', 'b2', 'macOS', '3rdparty/libB');
      await fs.mkdir(path.join(storePath, 'libB', 'b2', 'macOS'), { recursive: true });

      const unsynced = await inspectLinkOnlyRemainder({
        remainder,
        projectRoot,
        storePath,
        resolveAvailability,
      });

      expect(unsynced).toEqual([
        expect.objectContaining({ name: '3rdparty/libB', reason: 'not-linked' }),
      ]);
    });

    it('登记过的平台链接缺失时报告未链接', async () => {
      const remainder = await createSyncedRemainder();
      remainder.registered.push(ref('libB', 'b1', 'iOS', '3rdparty/libB'));

      const unsynced = await inspectLinkOnlyRemainder({
        remainder,
        projectRoot,
        storePath,
        resolveAvailability,
      });

      expect(unsynced).toEqual([
        expect.objectContaining({
          name: '3rdparty/libB',
          reason: 'not-linked',
          detail: expect.stringContaining('iOS'),
        }),
      ]);
    });

    it('General 库的项目路径被换成普通目录时报告未链接', async () => {
      const remainder = await createSyncedRemainder();
      await fs.rm(path.join(thirdParty, 'libGen'));
      await fs.mkdir(path.join(thirdParty, 'libGen'));

      const unsynced = await inspectLinkOnlyRemainder({
        remainder,
        projectRoot,
        storePath,
        resolveAvailability,
      });

      expect(unsynced).toEqual([
        expect.objectContaining({ name: '3rdparty/libGen', reason: 'not-linked' }),
      ]);
    });

    it('未选中库的嵌套配置快照与配置不一致时报告快照未同步', async () => {
      const remainder = await createSyncedRemainder();
      const nestedConfigPath = remainder.nodes[2].configPath;
      await writeSnapshot(nestedConfigPath, '{"nested":"old"}');

      const unsynced = await inspectLinkOnlyRemainder({
        remainder,
        projectRoot,
        storePath,
        resolveAvailability,
      });

      expect(unsynced).toEqual([
        expect.objectContaining({
          name: '3rdparty/libB/dependencies/codepac-dep.json',
          reason: 'nested-cache-stale',
        }),
      ]);
      await expect(
        fs.readFile(
          path.join(path.dirname(nestedConfigPath), '.cache', 'codepac-dep.json'),
          'utf-8'
        )
      ).resolves.toBe('{"nested":"old"}');
    });

    it('其余依赖的声明解析错误视为未同步', async () => {
      const remainder = await createSyncedRemainder();
      const diagnostic: DependencyDiagnostic = {
        code: 'config-invalid',
        severity: 'error',
        message: '配置格式错误',
        configPath: path.join(thirdParty, 'libB', 'dependencies', 'codepac-dep.json'),
      };
      remainder.diagnostics.push(diagnostic);

      const unsynced = await inspectLinkOnlyRemainder({
        remainder,
        projectRoot,
        storePath,
        resolveAvailability,
      });

      expect(unsynced).toEqual([
        {
          name: '3rdparty/libB/dependencies/codepac-dep.json',
          reason: 'declaration-error',
          detail: '配置格式错误',
        },
      ]);
    });

    it('请求的平台全部已知不可用的嵌套依赖没有登记也算已同步', async () => {
      const remainder = await createSyncedRemainder();
      remainder.nodes.push(
        node('pthreads', 'p1', '3rdparty/libB/dependencies/pthreads', {
          source: 'nested',
          configPath: remainder.nodes[2].configPath,
        })
      );

      await expect(
        inspectLinkOnlyRemainder({ remainder, projectRoot, storePath, resolveAvailability })
      ).resolves.toEqual([
        expect.objectContaining({
          name: '3rdparty/libB/dependencies/pthreads',
          reason: 'not-registered',
        }),
      ]);

      availability['pthreads:p1'] = { unavailablePlatforms: ['macOS'], isGeneral: false };
      await expect(
        inspectLinkOnlyRemainder({ remainder, projectRoot, storePath, resolveAvailability })
      ).resolves.toEqual([]);

      // 只有一部分请求平台不可用，或库在 Store 中是 General 时，完整 link 仍会处理它。
      remainder.nodes[3].effectiveLinkPlatforms = ['macOS', 'iOS'];
      await expect(
        inspectLinkOnlyRemainder({ remainder, projectRoot, storePath, resolveAvailability })
      ).resolves.toHaveLength(1);
      remainder.nodes[3].effectiveLinkPlatforms = ['macOS'];
      availability['pthreads:p1'] = { unavailablePlatforms: ['macOS'], isGeneral: true };
      await expect(
        inspectLinkOnlyRemainder({ remainder, projectRoot, storePath, resolveAvailability })
      ).resolves.toHaveLength(1);
    });

    it('请求的平台全部已知不可用的顶层依赖只有在项目路径不存在时才算已同步', async () => {
      const remainder = await createSyncedRemainder();
      remainder.nodes.push(node('libWinOnly', 'w1', '3rdparty/libWinOnly'));
      availability['libWinOnly:w1'] = { unavailablePlatforms: ['macOS'], isGeneral: false };

      await expect(
        inspectLinkOnlyRemainder({ remainder, projectRoot, storePath, resolveAvailability })
      ).resolves.toEqual([]);

      await fs.mkdir(path.join(thirdParty, 'libWinOnly'));
      await expect(
        inspectLinkOnlyRemainder({ remainder, projectRoot, storePath, resolveAvailability })
      ).resolves.toEqual([
        expect.objectContaining({ name: '3rdparty/libWinOnly', reason: 'not-registered' }),
      ]);
    });

    it('只核对当前 scope 的依赖', async () => {
      const remainder = await createSyncedRemainder();
      remainder.nodes.push(
        node('libSub', 's1', 'sub/module/3rdparty/libSub', { scope: 'sub/module' })
      );

      await expect(
        inspectLinkOnlyRemainder({ remainder, projectRoot, storePath, resolveAvailability })
      ).resolves.toEqual([]);
      await expect(
        inspectLinkOnlyRemainder({
          remainder,
          projectRoot,
          storePath,
          scope: 'sub/module',
          resolveAvailability,
        })
      ).resolves.toEqual([
        expect.objectContaining({ name: 'sub/module/3rdparty/libSub', reason: 'not-registered' }),
      ]);
    });
  });

  describe('快照更新决策', () => {
    const selected = [{ libName: 'libA', commit: 'a2', linkedPath: '3rdparty/libA' }];
    const linkedDeps = [ref('libA', 'a2', 'macOS', '3rdparty/libA')];

    async function synchronize(options: {
      remainder?: LinkOnlyRemainder;
      linkedDeps?: DependencyRef[];
    }) {
      const { presentation, events } = recordingPresentation();
      const transaction = await Transaction.start(projectRoot, storePath);
      const result = await synchronizeLinkOnlyCache({
        scopeName: '主项目',
        configPaths: [mainConfigPath],
        selected,
        linkedDeps: options.linkedDeps ?? linkedDeps,
        remainder: options.remainder,
        platforms: ['macOS'],
        resolveAvailability,
        projectRoot,
        storePath,
        transaction,
        presentation,
      });
      await transaction.commit();
      return { result, events };
    }

    const snapshotPath = () => path.join(thirdParty, '.cache', 'codepac-dep.json');

    it('选中的库和其余依赖都已同步时写入快照', async () => {
      await writeSnapshot(mainConfigPath, '{"version":"old"}');
      const remainder = await createSyncedRemainder();

      const { result, events } = await synchronize({ remainder });

      expect(result).toEqual({ status: 'refreshed', unsynced: [] });
      await expect(fs.readFile(snapshotPath(), 'utf-8')).resolves.toBe('{"version":"current"}');
      expect(events).toEqual([
        {
          kind: 'scope',
          action: 'only-cache-refreshed',
          configPaths: ['3rdparty/codepac-dep.json'],
        },
      ]);
    });

    it('其余依赖有未同步的时保持旧快照并发出提示事件', async () => {
      await writeSnapshot(mainConfigPath, '{"version":"old"}');
      const remainder = await createSyncedRemainder();
      await fs.rm(path.join(thirdParty, 'libB', 'macOS'));

      const { result, events } = await synchronize({ remainder });

      expect(result.status).toBe('skipped');
      await expect(fs.readFile(snapshotPath(), 'utf-8')).resolves.toBe('{"version":"old"}');
      expect(events).toEqual([
        {
          kind: 'scope',
          action: 'only-cache-skipped',
          unsynced: [{ name: '3rdparty/libB', reason: 'not-linked' }],
        },
      ]);
    });

    it('选中的库没有出现在本次已链接依赖中时保持旧快照', async () => {
      const remainder = await createSyncedRemainder();

      const { result, events } = await synchronize({ remainder, linkedDeps: [] });

      expect(result.status).toBe('skipped');
      await expect(fs.access(snapshotPath())).rejects.toThrow();
      expect(events).toEqual([
        {
          kind: 'scope',
          action: 'only-cache-skipped',
          unsynced: [{ name: '3rdparty/libA', reason: 'selected-not-linked' }],
        },
      ]);
    });

    it('选中的库对请求的平台全部已知不可用时不要求它已链接', async () => {
      const remainder = await createSyncedRemainder();
      availability['libA:a2'] = { unavailablePlatforms: ['macOS'], isGeneral: false };

      const { result } = await synchronize({ remainder, linkedDeps: [] });

      expect(result.status).toBe('refreshed');
      await expect(fs.readFile(snapshotPath(), 'utf-8')).resolves.toBe('{"version":"current"}');
    });

    it('没有提供其余依赖声明时无法核对，保持旧快照', async () => {
      await writeSnapshot(mainConfigPath, '{"version":"old"}');

      const { result, events } = await synchronize({});

      expect(result.status).toBe('skipped');
      await expect(fs.readFile(snapshotPath(), 'utf-8')).resolves.toBe('{"version":"old"}');
      expect(events).toEqual([
        {
          kind: 'scope',
          action: 'only-cache-skipped',
          unsynced: [{ name: '其余依赖', reason: 'remainder-unknown' }],
        },
      ]);
    });

    it('快照已与配置一致时不核对也不输出', async () => {
      await writeSnapshot(mainConfigPath);
      const remainder = await createSyncedRemainder();
      await fs.rm(path.join(thirdParty, 'libB', 'macOS'));

      const { result, events } = await synchronize({ remainder });

      expect(result).toEqual({ status: 'current', unsynced: [] });
      expect(events).toEqual([]);
    });
  });
});
