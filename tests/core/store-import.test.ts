import { describe, it } from 'vitest';
import {
  fs,
  os,
  path,
  expect,
  vi,
  StoreImportService,
  StoreImportJournal,
  TestRegistry,
  roots,
  createContext,
  writePlatform,
  writeGeneralWithNestedPlatform,
  expectNestedImportAbsent,
  seedLegacyEntry,
} from './store-import-test-fixture.js';
import type {
  RegistryManager,
} from './store-import-test-fixture.js';
import * as logger from '../../src/utils/logger.js';

async function writeGitMetadata(
  libraryRoot: string,
  commit: string,
  configContent: string
): Promise<void> {
  await fs.mkdir(path.join(libraryRoot, '.git'), { recursive: true });
  await fs.writeFile(path.join(libraryRoot, '.git', 'commit_hash'), commit);
  await fs.writeFile(path.join(libraryRoot, '.git', 'config'), configContent);
}

describe('StoreImportService', () => {
  it('补充平台时保留同一 Store 版本已有的 Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'shared-content');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const supplementSource = path.join(context.root, 'source', 'libA-android');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await fs.writeFile(path.join(supplementSource, 'shared.txt'), 'shared-content');
    await writeGitMetadata(supplementSource, commit, 'platform=android');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'local',
    })).resolves.toMatchObject({ skippedPlatforms: [] });

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, 'android', 'lib.a'),
      'utf8'
    )).resolves.toBe('android-content');
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', '.git', 'config'),
      'utf8'
    )).resolves.toBe('platform=macOS');
    expect(context.registry.stores.get(`libA:${commit}:android`)).toBeDefined();
  });

  it('补充平台时拒绝复用提交身份不一致的来源 Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const supplementSource = path.join(context.root, 'source', 'libA-android-mismatch');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await writeGitMetadata(supplementSource, 'bbbbbbbb', 'platform=android');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'local',
    })).rejects.toThrow('Store Git 元数据提交身份不一致');

    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, 'android')
    )).rejects.toThrow();
    expect(context.registry.stores.has(`libA:${commit}:android`)).toBe(false);
  });

  it('补充平台时拒绝复用提交身份不一致的 Store Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });
    await fs.writeFile(
      path.join(context.storePath, 'libA', commit, '_shared', '.git', 'commit_hash'),
      'bbbbbbbb'
    );

    const supplementSource = path.join(context.root, 'source', 'libA-store-mismatch');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await writeGitMetadata(supplementSource, commit, 'platform=android');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'local',
    })).rejects.toThrow('Store Git 元数据提交身份不一致');

    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, 'android')
    )).rejects.toThrow();
    expect(context.registry.stores.has(`libA:${commit}:android`)).toBe(false);
  });

  it('补充平台来源缺少 Git 元数据时仍拒绝错误的 Store Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });
    await fs.writeFile(
      path.join(context.storePath, 'libA', commit, '_shared', '.git', 'commit_hash'),
      'bbbbbbbb'
    );

    const supplementSource = path.join(context.root, 'source', 'libA-android-without-git');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    })).rejects.toThrow('Store Git 元数据提交身份不一致');

    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, 'android')
    )).rejects.toThrow();
    expect(context.registry.stores.has(`libA:${commit}:android`)).toBe(false);
  });

  it('补充平台来源缺少 Git 元数据时核对并保留正确的 Store Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const supplementSource = path.join(context.root, 'source', 'libA-android-without-git');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    })).resolves.toMatchObject({ skippedPlatforms: [] });

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', '.git', 'config'),
      'utf8'
    )).resolves.toBe('platform=macOS');
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, 'android', 'lib.a'),
      'utf8'
    )).resolves.toBe('android-content');
  });

  it('补充平台时仍拒绝覆盖内容不同的共享业务文件', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'original-shared');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const supplementSource = path.join(context.root, 'source', 'libA-shared-conflict');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await fs.writeFile(path.join(supplementSource, 'shared.txt'), 'changed-shared');
    await writeGitMetadata(supplementSource, commit, 'platform=android');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'local',
    })).rejects.toThrow('Store 目标已存在且内容不同');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', 'shared.txt'),
      'utf8'
    )).resolves.toBe('original-shared');
  });

  it('补充平台时保留首次导入缺失 Git 元数据的状态', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'shared-content');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const supplementSource = path.join(context.root, 'source', 'libA-android-source-git');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await fs.writeFile(path.join(supplementSource, 'shared.txt'), 'shared-content');
    await writeGitMetadata(supplementSource, commit, 'platform=android');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    })).resolves.toMatchObject({ skippedPlatforms: [] });

    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, '_shared', '.git')
    )).rejects.toThrow();
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, 'android', 'lib.a'),
      'utf8'
    )).resolves.toBe('android-content');
  });

  it('首次导入没有共享内容和 Git 元数据时补充平台仍保持元数据缺失', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });
    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, '_shared')
    )).rejects.toThrow();
    expect(context.registry.stores.has(`libA:${commit}:_shared`)).toBe(false);

    const supplementSource = path.join(context.root, 'source', 'libA-android-source-git-only');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await writeGitMetadata(supplementSource, commit, 'platform=android');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    })).resolves.toMatchObject({ skippedPlatforms: [] });

    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, '_shared', '.git')
    )).rejects.toThrow();
    expect(context.registry.stores.has(`libA:${commit}:_shared`)).toBe(false);
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, 'android', 'lib.a'),
      'utf8'
    )).resolves.toBe('android-content');
  });

  it('仅 Registry 记录能够保持首次导入的 Git 元数据缺失状态', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });
    await fs.rm(path.join(context.storePath, 'libA', commit, 'macOS'), {
      recursive: true,
      force: true,
    });

    const supplementSource = path.join(context.root, 'source', 'libA-registry-only');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await writeGitMetadata(supplementSource, commit, 'platform=android');

    await context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    });

    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, '_shared', '.git')
    )).rejects.toThrow();
  });

  it('仅物理平台目录能够保持首次导入的 Git 元数据缺失状态', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });
    context.registry.stores.delete(`libA:${commit}:macOS`);
    context.registry.libraries.delete(`libA:${commit}`);

    const supplementSource = path.join(context.root, 'source', 'libA-physical-only');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await writeGitMetadata(supplementSource, commit, 'platform=android');

    await context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    });

    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, '_shared', '.git')
    )).rejects.toThrow();
  });

  it('平台父库 Git 身份错误时在任何嵌套 Store 或 Registry 写入前停止', async () => {
    const context = await createContext();
    const parentCommit = 'aaaaaaaa';
    const errorSpy = vi.spyOn(logger, 'error');
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await writePlatform(context.sourcePath, 'parent-platform');
    await writeGitMetadata(context.sourcePath, 'bbbbbbbb', 'platform=macOS');

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: parentCommit,
      platforms: ['macOS'],
      sourceKind: 'download',
    })).rejects.toThrow('Store Git 元数据提交身份不一致');

    await expectNestedImportAbsent(context, nestedCommit);
    expect(context.registry.stores.size).toBe(0);
    await expect(fs.access(
      path.join(context.storePath, 'libA', parentCommit)
    )).rejects.toThrow();
    expect(errorSpy.mock.calls.some(([message]) =>
      String(message).includes('round=before-nested') &&
      String(message).includes('action=stop-before-nested-import')
    )).toBe(true);
  });

  it('整体替换 shared 时按来源增加、替换并删除根 Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'shared-v1');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const replaceShared = async (
      sourceName: string,
      sharedContent: string,
      gitConfig?: string
    ): Promise<void> => {
      const source = path.join(context.root, 'source', sourceName);
      await fs.mkdir(path.join(source, 'macOS'), { recursive: true });
      await fs.writeFile(path.join(source, 'macOS', 'lib.a'), 'mac-content');
      await fs.writeFile(path.join(source, 'shared.txt'), sharedContent);
      if (gitConfig !== undefined) await writeGitMetadata(source, commit, gitConfig);
      await context.service.importLibrary({
        libDir: source,
        libName: 'libA',
        commit,
        platforms: ['macOS'],
        sourceKind: 'download',
        replaceIntegrityTargets: ['_shared'],
      });
    };

    const storeGit = path.join(context.storePath, 'libA', commit, '_shared', '.git');
    await replaceShared('libA-shared-add-git', 'shared-v2', 'config-v2');
    await expect(fs.readFile(path.join(storeGit, 'config'), 'utf8')).resolves.toBe('config-v2');
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', 'shared.txt'),
      'utf8'
    )).resolves.toBe('shared-v2');

    await replaceShared('libA-shared-replace-git', 'shared-v3', 'config-v3');
    await expect(fs.readFile(path.join(storeGit, 'config'), 'utf8')).resolves.toBe('config-v3');

    await replaceShared('libA-shared-delete-git', 'shared-v4');
    await expect(fs.access(storeGit)).rejects.toThrow();
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', 'shared.txt'),
      'utf8'
    )).resolves.toBe('shared-v4');
    expect(context.registry.stores.get(`libA:${commit}:_shared`)).toMatchObject({
      integrityVersion: 2,
    });
  });

  it('Store 缺少 Git 元数据时仍核对补充平台的来源提交', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'shared-content');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const supplementSource = path.join(context.root, 'source', 'libA-android-wrong-source-git');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await fs.writeFile(path.join(supplementSource, 'shared.txt'), 'shared-content');
    await writeGitMetadata(supplementSource, 'bbbbbbbb', 'platform=android');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    })).rejects.toThrow('Store Git 元数据提交身份不一致');
    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, 'android')
    )).rejects.toThrow();
  });

  it('补充平台时仍严格比较 dependencies 下名为 .git 的普通共享目录', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');
    await fs.mkdir(path.join(context.sourcePath, 'dependencies', '.git'), { recursive: true });
    await fs.writeFile(
      path.join(context.sourcePath, 'dependencies', '.git', 'config'),
      'original-nested-content'
    );
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const supplementSource = path.join(context.root, 'source', 'libA-nested-dot-git-conflict');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await writeGitMetadata(supplementSource, commit, 'platform=android');
    await fs.mkdir(path.join(supplementSource, 'dependencies', '.git'), { recursive: true });
    await fs.writeFile(
      path.join(supplementSource, 'dependencies', '.git', 'config'),
      'changed-nested-content'
    );

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    })).rejects.toThrow('Store 目标已存在且内容不同');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', 'dependencies', '.git', 'config'),
      'utf8'
    )).resolves.toBe('original-nested-content');
  });

  it('短请求提交不能让两个不同的完整提交身份互相复用', async () => {
    const context = await createContext();
    const commit = 'abcdef0';
    const firstFullCommit = `${commit}${'1'.repeat(33)}`;
    const secondFullCommit = `${commit}${'2'.repeat(33)}`;
    await writePlatform(context.sourcePath, 'mac-content');
    await writeGitMetadata(context.sourcePath, firstFullCommit, 'platform=macOS');
    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    const supplementSource = path.join(context.root, 'source', 'libA-ambiguous-short-commit');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await writeGitMetadata(supplementSource, secondFullCommit, 'platform=android');

    await expect(context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    })).rejects.toThrow('Store Git 元数据提交身份不一致');
  });

  it('导入根 Git 元数据时拒绝无效的请求提交标识', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'mac-content');
    await writeGitMetadata(context.sourcePath, 'aaaaaaaa', 'platform=macOS');

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'a',
      platforms: ['macOS'],
      sourceKind: 'local',
    })).rejects.toThrow('Store Git 元数据提交身份不一致');
  });

  it('同一库版本的重复升级在进程内串行执行', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-content');
    await writePlatform(context.sourcePath, 'new-content');
    const options = {
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local' as const,
    };

    await expect(Promise.all([
      context.service.importLibrary(options),
      context.service.importLibrary(options),
    ])).resolves.toHaveLength(2);
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBe(2);
  });

  it('排队期间形成 Store 版本时第二轮改为保留首次 Git 元数据状态', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await writePlatform(context.sourcePath, 'mac-content');
    const supplementSource = path.join(context.root, 'source', 'libA-android-queued');
    await fs.mkdir(path.join(supplementSource, 'android'), { recursive: true });
    await fs.writeFile(path.join(supplementSource, 'android', 'lib.a'), 'android-content');
    await writeGitMetadata(supplementSource, commit, 'platform=android');

    const platformTarget = path.join(context.storePath, 'libA', commit, 'macOS');
    const originalRename = fs.rename.bind(fs);
    let releasePromotion!: () => void;
    const promotionReleased = new Promise<void>((resolve) => { releasePromotion = resolve; });
    let notifyPromotionBlocked!: () => void;
    const promotionBlocked = new Promise<void>((resolve) => { notifyPromotionBlocked = resolve; });
    vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (String(target) === platformTarget) {
        notifyPromotionBlocked();
        await promotionReleased;
      }
      return originalRename(source, target);
    });

    let notifySecondQueued!: () => void;
    const secondQueued = new Promise<void>((resolve) => { notifySecondQueued = resolve; });
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (
        message.includes(`source=${supplementSource}`) &&
        message.includes('queuedBehindPrevious=true')
      ) notifySecondQueued();
    });

    const firstImport = context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
    });
    await promotionBlocked;
    const secondImport = context.service.importLibrary({
      libDir: supplementSource,
      libName: 'libA',
      commit,
      platforms: ['android'],
      sourceKind: 'download',
    });
    await secondQueued;
    releasePromotion();
    await Promise.all([firstImport, secondImport]);

    const supplementValidationLogs = debugSpy.mock.calls
      .map(([message]) => message)
      .filter((message) => message.includes(`source=${supplementSource}`));
    expect(supplementValidationLogs.some((message) =>
      message.includes('round=before-nested') && message.includes('metadataMode=import')
    )).toBe(true);
    expect(supplementValidationLogs.some((message) =>
      message.includes('round=after-queue') && message.includes('metadataMode=preserve')
    )).toBe(true);
    await expect(fs.access(
      path.join(context.storePath, 'libA', commit, '_shared', '.git')
    )).rejects.toThrow();
    expect(context.registry.stores.has(`libA:${commit}:_shared`)).toBe(false);
    expect(context.registry.stores.has(`libA:${commit}:android`)).toBe(true);
  });

  it('交叉嵌套的并行导入不会形成跨库等待环', async () => {
    const context = await createContext();
    const sourceA = context.sourcePath;
    const sourceB = path.join(context.root, 'source', 'libB');
    const commitA = 'aaaaaaaa';
    const commitB = 'bbbbbbbb';
    await Promise.all([
      writePlatform(sourceA, 'content-a'),
      writePlatform(sourceB, 'content-b'),
    ]);

    const nestedB = path.join(sourceA, 'dependencies', 'libB');
    const nestedA = path.join(sourceB, 'dependencies', 'libA');
    await Promise.all([
      fs.mkdir(path.join(nestedB, '.git'), { recursive: true }),
      fs.mkdir(path.join(nestedA, '.git'), { recursive: true }),
      writePlatform(nestedB, 'content-b'),
      writePlatform(nestedA, 'content-a'),
    ]);
    await Promise.all([
      fs.writeFile(path.join(nestedB, '.git', 'commit_hash'), commitB),
      fs.writeFile(path.join(nestedA, '.git', 'commit_hash'), commitA),
    ]);

    const [resultA, resultB] = await Promise.all([
      context.service.importLibrary({
        libDir: sourceA,
        libName: 'libA',
        commit: commitA,
        platforms: ['macOS'],
        sourceKind: 'local',
      }),
      context.service.importLibrary({
        libDir: sourceB,
        libName: 'libB',
        commit: commitB,
        platforms: ['macOS'],
        sourceKind: 'local',
      }),
    ]);

    expect(resultA.nestedLibraries).toContainEqual(
      expect.objectContaining({ libName: 'libB', commit: commitB })
    );
    expect(resultB.nestedLibraries).toContainEqual(
      expect.objectContaining({ libName: 'libA', commit: commitA })
    );
    expect(context.registry.stores.get(`libA:${commitA}:macOS`)?.integrityVersion).toBe(2);
    expect(context.registry.stores.get(`libB:${commitB}:macOS`)?.integrityVersion).toBe(2);
  });

  it('General 导入与平台导入使用相同的嵌套依赖处理和结果返回', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    const result = await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
    });

    expect(result.nestedLibraries).toEqual([{
      libName: 'nestedLib',
      commit: nestedCommit,
      platforms: ['macOS'],
      isGeneral: false,
      size: expect.any(Number),
    }]);
    expect(context.registry.stores.get('libA:commitA:general')?.integrityVersion).toBe(2);
    expect(context.registry.stores.get(`nestedLib:${nestedCommit}:macOS`)?.integrityVersion).toBe(2);
  });

  it('重复导入 General 时按提交身份复用已有 Git 元数据', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'shared-content');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');

    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      sourceKind: 'local',
    });

    const repeatedSource = path.join(context.root, 'source', 'libA-general-repeat');
    await fs.mkdir(repeatedSource, { recursive: true });
    await fs.writeFile(path.join(repeatedSource, 'shared.txt'), 'shared-content');
    await writeGitMetadata(repeatedSource, commit, 'platform=iOS');

    await expect(context.service.importGeneral({
      libDir: repeatedSource,
      libName: 'libA',
      commit,
      sourceKind: 'download',
    })).resolves.toMatchObject({ added: false });

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', '.git', 'config'),
      'utf8'
    )).resolves.toBe('platform=macOS');
  });

  it('General 首次导入时拒绝来源 Git 元数据与请求提交不一致', async () => {
    const context = await createContext();
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'shared-content');
    await writeGitMetadata(context.sourcePath, 'bbbbbbbb', 'platform=macOS');

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'aaaaaaaa',
      sourceKind: 'download',
    })).rejects.toThrow('Store Git 元数据提交身份不一致');

    await expect(fs.access(
      path.join(context.storePath, 'libA', 'aaaaaaaa', '_shared')
    )).rejects.toThrow();
    expect(context.registry.stores.has('libA:aaaaaaaa:general')).toBe(false);
  });

  it('General 整体替换前拒绝来源 Git 元数据与请求提交不一致', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'old-content');
    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      sourceKind: 'local',
    });

    const replacementSource = path.join(context.root, 'source', 'libA-general-wrong-replacement');
    await fs.mkdir(replacementSource, { recursive: true });
    await fs.writeFile(path.join(replacementSource, 'shared.txt'), 'new-content');
    await writeGitMetadata(replacementSource, 'bbbbbbbb', 'platform=iOS');

    await expect(context.service.importGeneral({
      libDir: replacementSource,
      libName: 'libA',
      commit,
      sourceKind: 'download',
      replaceIntegrityTargets: ['general'],
    })).rejects.toThrow('Store Git 元数据提交身份不一致');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', 'shared.txt'),
      'utf8'
    )).resolves.toBe('old-content');
  });

  it('重复导入 General 时仍拒绝内容不同的共享业务文件', async () => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'original-shared');
    await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');
    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      sourceKind: 'local',
    });

    const repeatedSource = path.join(context.root, 'source', 'libA-general-conflict');
    await fs.mkdir(repeatedSource, { recursive: true });
    await fs.writeFile(path.join(repeatedSource, 'shared.txt'), 'changed-shared');
    await writeGitMetadata(repeatedSource, commit, 'platform=iOS');

    await expect(context.service.importGeneral({
      libDir: repeatedSource,
      libName: 'libA',
      commit,
      sourceKind: 'download',
    })).rejects.toThrow('Store 目标已存在且内容不同');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, '_shared', 'shared.txt'),
      'utf8'
    )).resolves.toBe('original-shared');
  });

  it.each([
    ['来源缺少 Git 元数据', true, false],
    ['Store 缺少 Git 元数据', false, true],
  ])('重复导入 General 时保留既有 Store 元数据状态：%s', async (
    _caseName,
    targetHasGit,
    sourceHasGit
  ) => {
    const context = await createContext();
    const commit = 'aaaaaaaa';
    await fs.writeFile(path.join(context.sourcePath, 'shared.txt'), 'shared-content');
    if (targetHasGit) {
      await writeGitMetadata(context.sourcePath, commit, 'platform=macOS');
    }
    await context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      sourceKind: 'local',
    });

    const repeatedSource = path.join(context.root, 'source', 'libA-general-metadata-mismatch');
    await fs.mkdir(repeatedSource, { recursive: true });
    await fs.writeFile(path.join(repeatedSource, 'shared.txt'), 'shared-content');
    if (sourceHasGit) {
      await writeGitMetadata(repeatedSource, commit, 'platform=iOS');
    }

    await expect(context.service.importGeneral({
      libDir: repeatedSource,
      libName: 'libA',
      commit,
      sourceKind: 'download',
    })).resolves.toMatchObject({ added: false });

    const storeGitPath = path.join(
      context.storePath,
      'libA',
      commit,
      '_shared',
      '.git'
    );
    if (targetHasGit) {
      await expect(fs.readFile(path.join(storeGitPath, 'config'), 'utf8')).resolves.toBe(
        'platform=macOS'
      );
    } else {
      await expect(fs.access(storeGitPath)).rejects.toThrow();
    }
  });

  it('General 父库存在未知完整性版本时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await seedLegacyEntry(context, 'general', 'protected-parent', { integrityVersion: 99 });

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
    })).rejects.toThrow('general=v99');

    await expectNestedImportAbsent(context, nestedCommit);
    await expect(
      fs.readFile(path.join(context.storePath, 'libA', 'commitA', '_shared', 'old.txt'), 'utf8')
    ).resolves.toBe('protected-parent');
  });

  it('General 父库已有平台登记时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await seedLegacyEntry(context, 'macOS', 'platform-parent', { integrityVersion: 2 });

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
    })).rejects.toThrow('Store 已登记平台内容');

    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('General 父库替换目标不合法时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      replaceIntegrityTargets: ['macOS'],
    })).rejects.toThrow('General Store 替换目标不属于本次导入');

    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('General 父库关闭更新权限仍请求替换时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
      replaceIntegrityTargets: ['general'],
    })).rejects.toThrow('下载更新权限关闭时不能替换 General 完整性目标');

    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('General 父库历史内容不可用且更新关闭时在嵌套导入前停止', async () => {
    const context = await createContext();
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await seedLegacyEntry(context, 'general', 'legacy-parent');
    await fs.rm(path.join(context.storePath, 'libA', 'commitA', '_shared'), {
      recursive: true,
      force: true,
    });

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow('历史 General 内容缺失或为空');

    await expectNestedImportAbsent(context, nestedCommit);
  });

  it('General 嵌套导入期间父库状态变化时由队列内预检停止父库写入', async () => {
    const context = await createContext();
    const errorSpy = vi.spyOn(logger, 'error');
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    const mergeImportedStores = context.registry.mergeImportedStoresAtomically.bind(
      context.registry
    );
    vi.spyOn(context.registry, 'mergeImportedStoresAtomically').mockImplementation(
      async (entries, libraries, removeStoreKeys) => {
        await mergeImportedStores(entries, libraries, removeStoreKeys);
        const nestedEntry = entries.find(
          (entry) => entry.libName === 'nestedLib' && entry.commit === nestedCommit
        );
        if (nestedEntry) {
          context.registry.stores.set('libA:commitA:macOS', {
            ...structuredClone(nestedEntry),
            libName: 'libA',
            commit: 'commitA',
            platform: 'macOS',
          });
        }
      }
    );

    await expect(context.service.importGeneral({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
    })).rejects.toThrow('Store 已登记平台内容');

    expect(context.registry.stores.get(`nestedLib:${nestedCommit}:macOS`)).toBeDefined();
    expect(context.registry.libraries.get(`nestedLib:${nestedCommit}`)).toBeDefined();
    expect(context.registry.stores.has('libA:commitA:general')).toBe(false);
    expect(context.registry.libraries.has('libA:commitA')).toBe(false);
    await expect(
      fs.access(path.join(context.storePath, 'libA', 'commitA', '_shared'))
    ).rejects.toThrow();
    expect(errorSpy.mock.calls.some(([message]) =>
      String(message).includes('round=after-queue') &&
      String(message).includes('action=stop-before-parent-write')
    )).toBe(true);
  });

  it('平台嵌套导入期间父库状态变化时由队列内预检停止父库写入', async () => {
    const context = await createContext();
    const errorSpy = vi.spyOn(logger, 'error');
    await writePlatform(context.sourcePath, 'parent-platform');
    const nestedCommit = await writeGeneralWithNestedPlatform(context);
    await fs.rm(path.join(context.sourcePath, 'general.txt'));
    const mergeImportedStores = context.registry.mergeImportedStoresAtomically.bind(
      context.registry
    );
    vi.spyOn(context.registry, 'mergeImportedStoresAtomically').mockImplementation(
      async (entries, libraries, removeStoreKeys) => {
        await mergeImportedStores(entries, libraries, removeStoreKeys);
        const nestedEntry = entries.find(
          (entry) => entry.libName === 'nestedLib' && entry.commit === nestedCommit
        );
        if (nestedEntry) {
          context.registry.stores.set('libA:commitA:macOS', {
            ...structuredClone(nestedEntry),
            libName: 'libA',
            commit: 'commitA',
            platform: 'macOS',
            integrityVersion: 999,
          });
        }
      }
    );

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
    })).rejects.toThrow('存在未知完整性版本');

    expect(context.registry.stores.get(`nestedLib:${nestedCommit}:macOS`)).toBeDefined();
    expect(context.registry.libraries.get(`nestedLib:${nestedCommit}`)).toBeDefined();
    expect(context.registry.libraries.has('libA:commitA')).toBe(false);
    await expect(
      fs.access(path.join(context.storePath, 'libA', 'commitA', 'macOS'))
    ).rejects.toThrow();
    expect(errorSpy.mock.calls.some(([message]) =>
      String(message).includes('round=after-queue') &&
      String(message).includes('action=stop-before-parent-write')
    )).toBe(true);
  });

  it('嵌套依赖声明父库同一版本时在进入串行队列前停止', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'parent-content');
    const nested = path.join(context.sourcePath, 'dependencies', 'libA');
    await fs.mkdir(path.join(nested, '.git'), { recursive: true });
    await fs.writeFile(path.join(nested, '.git', 'commit_hash'), 'aaaaaaaa');
    await fs.mkdir(path.join(nested, 'macOS'), { recursive: true });
    await fs.writeFile(path.join(nested, 'macOS', 'lib.a'), 'nested-content');

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'aaaaaaaa',
      platforms: ['macOS'],
      sourceKind: 'local',
    })).rejects.toThrow('Store 嵌套依赖形成循环');

    expect(context.registry.stores.size).toBe(0);
  });

  it('关闭 v1 更新权限时复用分支仍会识别嵌套循环', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-parent');
    const commit = 'aaaaaaaa';
    const legacyEntry = context.registry.stores.get('libA:commitA:macOS')!;
    context.registry.stores.delete('libA:commitA:macOS');
    context.registry.stores.set(`libA:${commit}:macOS`, { ...legacyEntry, commit });
    await fs.rename(
      path.join(context.storePath, 'libA', 'commitA'),
      path.join(context.storePath, 'libA', commit)
    );
    await writePlatform(context.sourcePath, 'parent-content');
    const nested = path.join(context.sourcePath, 'dependencies', 'libA');
    await fs.mkdir(path.join(nested, '.git'), { recursive: true });
    await fs.writeFile(path.join(nested, '.git', 'commit_hash'), commit);

    await expect(context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit,
      platforms: ['macOS'],
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow('Store 嵌套依赖形成循环');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', commit, 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-parent');
    expect(context.registry.stores.get(`libA:${commit}:macOS`)?.integrityVersion).toBeUndefined();
  });

  it('关闭 v1 更新权限时递归导入复用已有嵌套缓存', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'parent-content');
    const nestedSource = path.join(context.sourcePath, 'dependencies', 'nestedLib');
    await fs.mkdir(path.join(nestedSource, '.git'), { recursive: true });
    const nestedCommit = 'bbbbbbbb';
    await fs.writeFile(path.join(nestedSource, '.git', 'commit_hash'), nestedCommit);
    await fs.mkdir(path.join(nestedSource, 'macOS'), { recursive: true });
    await fs.writeFile(path.join(nestedSource, 'macOS', 'lib.a'), 'new-nested');
    const nestedStorePath = path.join(
      context.storePath,
      'nestedLib',
      nestedCommit,
      'macOS'
    );
    await fs.mkdir(nestedStorePath, { recursive: true });
    await fs.writeFile(path.join(nestedStorePath, 'old.txt'), 'old-nested');
    context.registry.stores.set(`nestedLib:${nestedCommit}:macOS`, {
      libName: 'nestedLib',
      commit: nestedCommit,
      platform: 'macOS',
      branch: 'main',
      url: '',
      size: 1,
      fileCount: 1,
      contentHash: 'legacy-v1-hash',
      usedBy: [],
      createdAt: '2025-01-01T00:00:00.000Z',
      lastAccess: '2025-01-02T00:00:00.000Z',
    });

    const result = await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result.nestedLibraries).toEqual([{
      libName: 'nestedLib',
      commit: nestedCommit,
      platforms: ['macOS'],
      isGeneral: false,
      size: 1,
    }]);
    await expect(fs.readFile(path.join(nestedStorePath, 'old.txt'), 'utf8'))
      .resolves.toBe('old-nested');
    await expect(fs.access(path.join(nestedStorePath, 'lib.a'))).rejects.toThrow();
    expect(context.registry.stores.get(`nestedLib:${nestedCommit}:macOS`)?.integrityVersion)
      .toBeUndefined();
  });

  it('关闭 v1 更新权限时本地复用不报告物理缺失的平台', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { size: 11 });
    await fs.rm(
      path.join(context.storePath, 'libA', 'commitA', 'macOS'),
      { recursive: true, force: true }
    );

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result).toMatchObject({ isGeneral: false, platforms: [], size: 0 });
    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      size: 11,
      contentHash: 'legacy-v1-hash',
    });
  });

  it('关闭 v1 更新权限时本地复用不报告物理缺失的 General', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'general', 'old-general', { size: 13 });
    await fs.rm(
      path.join(context.storePath, 'libA', 'commitA', '_shared'),
      { recursive: true, force: true }
    );

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result).toMatchObject({ isGeneral: false, platforms: [], size: 0 });
    expect(context.registry.stores.get('libA:commitA:general')).toMatchObject({
      size: 13,
      contentHash: 'legacy-v1-hash',
    });
  });

  it.each([
    ['macOS', false],
    ['macOS', true],
    ['general', false],
    ['general', true],
  ] as const)('关闭 v1 更新权限时本地复用不报告空内容: platform=%s, hidden=%s', async (platform, hidden) => {
    const context = await createContext();
    await seedLegacyEntry(context, platform, 'old-content', { size: 19 });
    const contentPath = path.join(
      context.storePath,
      'libA',
      'commitA',
      platform === 'general' ? '_shared' : platform
    );
    await fs.rm(path.join(contentPath, 'old.txt'));
    if (hidden) await fs.writeFile(path.join(contentPath, '.DS_Store'), 'hidden');

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result).toMatchObject({ isGeneral: false, platforms: [], size: 0 });
    expect(context.registry.stores.get(`libA:commitA:${platform}`)).toMatchObject({
      size: 19,
      contentHash: 'legacy-v1-hash',
    });
  });

  it.each([
    ['悬空符号链接', 'dangling'],
    ['指向 Store 外部的符号链接', 'external'],
    ['普通文件', 'file'],
  ] as const)('关闭 v1 更新权限时拒绝复用%s平台目标', async (_label, targetKind) => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { size: 11 });
    const targetPath = path.join(context.storePath, 'libA', 'commitA', 'macOS');
    await fs.rm(targetPath, { recursive: true, force: true });

    if (targetKind === 'file') {
      await fs.writeFile(targetPath, 'not-a-directory');
    } else {
      const linkTarget = targetKind === 'dangling'
        ? path.join(context.root, 'missing-target')
        : path.join(context.root, 'outside-target');
      if (targetKind === 'external') {
        await fs.mkdir(linkTarget, { recursive: true });
        await fs.writeFile(path.join(linkTarget, 'outside.txt'), 'outside');
      }
      await fs.symlink(linkTarget, targetPath);
    }

    await expect(context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow(/Store 写入父级(包含符号链接|不是目录)/);

    expect(context.registry.stores.get('libA:commitA:macOS')).toMatchObject({
      size: 11,
      contentHash: 'legacy-v1-hash',
    });
    if (targetKind === 'external') {
      await expect(fs.readFile(path.join(context.root, 'outside-target', 'outside.txt'), 'utf8'))
        .resolves.toBe('outside');
    }
  });

  it('关闭 v1 更新权限时平台库返回容量不重复计算 shared', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac', { size: 17 });
    await seedLegacyEntry(context, '_shared', 'old-shared', { size: 23 });

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect(result).toMatchObject({ isGeneral: false, platforms: ['macOS'], size: 17 });
  });

  it('关闭 v1 更新权限时本地导入保留历史平台并导入新增平台', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    await writePlatform(context.sourcePath, 'new-mac');
    await fs.mkdir(path.join(context.sourcePath, 'iOS'), { recursive: true });
    await fs.writeFile(path.join(context.sourcePath, 'iOS', 'lib.a'), 'new-ios');

    const result = await context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    });

    expect([...result.platforms].sort()).toEqual(['iOS', 'macOS']);
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-mac');
    await expect(fs.access(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'lib.a')
    )).rejects.toThrow();
    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'iOS', 'lib.a'),
      'utf8'
    )).resolves.toBe('new-ios');
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:iOS')?.integrityVersion).toBe(2);
  });

  it('本地导入在 v1 与未知版本并存时保护整个库版本', async () => {
    const context = await createContext();
    await seedLegacyEntry(context, 'macOS', 'old-mac');
    await seedLegacyEntry(context, 'iOS', 'future-ios', { integrityVersion: 99 });
    await writePlatform(context.sourcePath, 'new-mac');

    await expect(context.service.importLocalLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      sourceKind: 'local',
      allowLegacyIntegrityUpgrade: false,
    })).rejects.toThrow('iOS=v99');

    await expect(fs.readFile(
      path.join(context.storePath, 'libA', 'commitA', 'macOS', 'old.txt'),
      'utf8'
    )).resolves.toBe('old-mac');
    expect(context.registry.stores.get('libA:commitA:macOS')?.integrityVersion).toBeUndefined();
    expect(context.registry.stores.get('libA:commitA:iOS')?.integrityVersion).toBe(99);
  });

  it('General 转平台时原子移除无引用 general 登记', async () => {
    const context = await createContext();
    const sharedPath = path.join(context.storePath, 'libA', 'commitA', '_shared');
    await fs.mkdir(sharedPath, { recursive: true });
    await fs.writeFile(path.join(sharedPath, 'common.txt'), 'shared-data', 'utf-8');
    await writePlatform(context.sourcePath);
    await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'shared-data', 'utf-8');
    context.registry.stores.set('libA:commitA:general', {
      libName: 'libA',
      commit: 'commitA',
      platform: 'general',
      branch: 'main',
      url: '',
      size: 11,
      usedBy: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      lastAccess: '2026-01-01T00:00:00.000Z',
    });

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    expect(context.registry.stores.has('libA:commitA:general')).toBe(false);
    expect(context.registry.stores.has('libA:commitA:_shared')).toBe(true);
    expect(context.registry.stores.has('libA:commitA:macOS')).toBe(true);
    expect(context.registry.libraries.get('libA:commitA')).toMatchObject({
      platforms: ['macOS'],
      isGeneral: false,
    });
  });

  it('读取来源前拒绝越出 Store 的身份和未知平台', async () => {
    const context = await createContext();
    const readdirSpy = vi.spyOn(fs, 'readdir');

    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: '../outside',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('目标版本目录超出 Store');
    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: '../outside',
        platforms: ['macOS'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('commit 必须是单个路径段');
    await expect(
      context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['../outside'],
        sourceKind: 'local',
      })
    ).rejects.toThrow('未知平台');

    expect(readdirSpy).not.toHaveBeenCalledWith(context.sourcePath, { withFileTypes: true });
    await expect(fs.access(path.join(context.root, 'outside'))).rejects.toThrow();
    expect(await StoreImportJournal.listPending(context.journalDir)).toEqual([]);
  });

  it('允许位于 Store 内的多层库名', async () => {
    const context = await createContext();
    await writePlatform(context.sourcePath, 'nested-library-data');

    await context.service.importLibrary({
      libDir: context.sourcePath,
      libName: 'group/libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    await expect(
      fs.readFile(
        path.join(context.storePath, 'group', 'libA', 'commitA', 'macOS', 'lib.a'),
        'utf-8'
      )
    ).resolves.toBe('nested-library-data');
    expect(context.registry.stores.has('group/libA:commitA:macOS')).toBe(true);
  });

  it('允许 Store 配置目录本身是符号链接', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-store-import-symlink-root-'));
    roots.push(root);
    const physicalStore = path.join(root, 'physical-store');
    const linkedStore = path.join(root, 'linked-store');
    const sourcePath = path.join(root, 'source');
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(physicalStore, { recursive: true });
    await fs.mkdir(sourcePath, { recursive: true });
    await fs.symlink(physicalStore, linkedStore, 'dir');
    await writePlatform(sourcePath, 'through-store-link');
    const registry = new TestRegistry();
    const service = new StoreImportService(registry as unknown as RegistryManager, linkedStore, {
      journalDir,
    });

    await service.importLibrary({
      libDir: sourcePath,
      libName: 'libA',
      commit: 'commitA',
      platforms: ['macOS'],
      sourceKind: 'local',
    });

    await expect(
      fs.readFile(path.join(physicalStore, 'libA', 'commitA', 'macOS', 'lib.a'), 'utf-8')
    ).resolves.toBe('through-store-link');
    expect(registry.stores.has('libA:commitA:macOS')).toBe(true);
  });

  it.each(['commit', '_shared', 'platform', 'staging'])(
    '拒绝通过 Store 内 %s 符号链接祖先写到外部',
    async (symlinkKind) => {
      const context = await createContext();
      const externalPath = path.join(context.root, `external-${symlinkKind}`);
      const commitRoot = path.join(context.storePath, 'libA', 'commitA');
      await fs.mkdir(externalPath, { recursive: true });

      if (symlinkKind === 'staging') {
        const stagingRoot = path.join(commitRoot, '.tanmi-dock-import-staging-link');
        await fs.mkdir(commitRoot, { recursive: true });
        const journal = await StoreImportJournal.create(
          {
            id: 'staging-link',
            libName: 'libA',
            commit: 'commitA',
            branch: '',
            url: '',
            sourceKind: 'local',
            sourcePath: context.sourcePath,
            storePath: context.storePath,
            stagingRoot,
            registryPlatforms: ['macOS'],
            removeStoreKeys: [],
            targets: [
              {
                kind: 'platform',
                platform: 'macOS',
                sourcePath: path.join(context.sourcePath, 'macOS'),
                stagingPath: path.join(stagingRoot, '0-macOS'),
                targetPath: path.join(commitRoot, 'macOS'),
                state: 'planned',
              },
            ],
          },
          context.journalDir
        );
        expect(journal.getData().phase).toBe('prepared');
        await fs.symlink(externalPath, stagingRoot, 'dir');
      } else {
        await writePlatform(context.sourcePath);
        if (symlinkKind === 'commit') {
          await fs.mkdir(path.dirname(commitRoot), { recursive: true });
          await fs.symlink(externalPath, commitRoot, 'dir');
        } else if (symlinkKind === '_shared') {
          await fs.mkdir(commitRoot, { recursive: true });
          await fs.symlink(externalPath, path.join(commitRoot, '_shared'), 'dir');
          await fs.writeFile(path.join(context.sourcePath, 'common.txt'), 'shared', 'utf-8');
        } else {
          await fs.mkdir(commitRoot, { recursive: true });
          await fs.writeFile(path.join(externalPath, 'lib.a'), 'library-data', 'utf-8');
          await fs.symlink(externalPath, path.join(commitRoot, 'macOS'), 'dir');
        }
      }

      const recover = symlinkKind === 'staging';
      const operation = recover
        ? StoreImportService.recoverPending(
            context.registry as unknown as RegistryManager,
            context.storePath,
            { journalDir: context.journalDir }
          )
        : context.service.importLibrary({
            libDir: context.sourcePath,
            libName: 'libA',
            commit: 'commitA',
            platforms: ['macOS'],
            sourceKind: 'local',
          });
      await expect(operation).rejects.toThrow('Store 写入父级包含符号链接');
      expect(await fs.readdir(externalPath)).toEqual(
        symlinkKind === 'platform' ? ['lib.a'] : []
      );
    }
  );


  describe('父库 dependencies 下保留 td 链接出的平台容器', () => {
    const nestedCommit = 'b261c7f020044008f13624f60a96e1d2b7a1d386';

    async function seedNestedStore(
      context: Awaited<ReturnType<typeof createContext>>,
      commit = nestedCommit
    ): Promise<string> {
      const commitRoot = path.join(context.storePath, 'glew', commit);
      await fs.mkdir(path.join(commitRoot, 'macOS'), { recursive: true });
      await fs.writeFile(path.join(commitRoot, 'macOS', 'libGLEW.a'), 'store-glew');
      await writeGitMetadata(path.join(commitRoot, '_shared'), commit, '[core]\n');
      await fs.writeFile(path.join(commitRoot, '_shared', 'glew-config.cmake'), 'cmake');
      context.registry.stores.set(`glew:${commit}:macOS`, {
        libName: 'glew',
        commit,
        platform: 'macOS',
        branch: '',
        url: '',
        size: 42,
        fileCount: 1,
        usedBy: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        lastAccess: '2026-01-01T00:00:00.000Z',
      });
      return commitRoot;
    }

    async function writeLinkedContainer(
      context: Awaited<ReturnType<typeof createContext>>,
      commitRoot: string
    ): Promise<string> {
      const container = path.join(context.sourcePath, 'dependencies', 'glew');
      await fs.mkdir(container, { recursive: true });
      await fs.symlink(path.join(commitRoot, '_shared', '.git'), path.join(container, '.git'));
      await fs.symlink(path.join(commitRoot, 'macOS'), path.join(container, 'macOS'));
      await fs.writeFile(path.join(container, 'glew-config.cmake'), 'cmake');
      return container;
    }

    it('复用已登记的 Store 内容，不把容器误判为 General', async () => {
      const context = await createContext();
      await writePlatform(context.sourcePath, 'parent-content');
      const commitRoot = await seedNestedStore(context);
      await writeLinkedContainer(context, commitRoot);
      const storesBefore = structuredClone([...context.registry.stores.entries()]);

      const result = await context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'local',
      });

      expect(result.nestedLibraries).toEqual([{
        libName: 'glew',
        commit: nestedCommit,
        platforms: ['macOS'],
        isGeneral: false,
        size: 42,
      }]);
      expect(context.registry.stores.get(`glew:${nestedCommit}:general`)).toBeUndefined();
      expect(context.registry.stores.get(`glew:${nestedCommit}:macOS`))
        .toEqual(new Map(storesBefore).get(`glew:${nestedCommit}:macOS`));
      await expect(fs.readFile(path.join(commitRoot, 'macOS', 'libGLEW.a'), 'utf8'))
        .resolves.toBe('store-glew');
      await expect(fs.access(
        path.join(context.storePath, 'libA', 'commitA', '_shared', 'dependencies', 'glew')
      )).rejects.toThrow();
      expect(context.registry.stores.has('libA:commitA:macOS')).toBe(true);
    });

    it('平台链接指向 Store 中其它版本时停止且不写入父库', async () => {
      const context = await createContext();
      await writePlatform(context.sourcePath, 'parent-content');
      await seedNestedStore(context);
      const otherRoot = await seedNestedStore(context, 'cccccccc');
      await writeLinkedContainer(context, otherRoot);
      const container = path.join(context.sourcePath, 'dependencies', 'glew');
      await fs.rm(path.join(container, '.git'));
      await writeGitMetadata(container, nestedCommit, '[core]\n');

      await expect(context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'local',
      })).rejects.toThrow('嵌套依赖的平台链接与 Store 登记不一致');
      expect(context.registry.stores.has('libA:commitA:macOS')).toBe(false);
    });

    it('同时含实体平台目录和 Store 链接时停止', async () => {
      const context = await createContext();
      await writePlatform(context.sourcePath, 'parent-content');
      const commitRoot = await seedNestedStore(context);
      const container = await writeLinkedContainer(context, commitRoot);
      await fs.mkdir(path.join(container, 'Win'), { recursive: true });
      await fs.writeFile(path.join(container, 'Win', 'glew.lib'), 'win');

      await expect(context.service.importLibrary({
        libDir: context.sourcePath,
        libName: 'libA',
        commit: 'commitA',
        platforms: ['macOS'],
        sourceKind: 'local',
      })).rejects.toThrow('嵌套依赖同时包含实体平台目录和指向 Store 的平台链接');
      expect(context.registry.stores.has('libA:commitA:macOS')).toBe(false);
    });
  });
});
