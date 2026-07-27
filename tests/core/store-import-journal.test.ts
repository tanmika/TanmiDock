import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { StoreImportJournal } from '../../src/core/store-import-journal.js';

const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-store-import-journal-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('StoreImportJournal', () => {
  it('持久化导入阶段、目标状态和登记数据', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const stagingRoot = path.join(
      root,
      'store',
      'libA',
      'commitA',
      '.tanmi-dock-import-import-one'
    );
    const journal = await StoreImportJournal.create(
      {
        id: 'import-one',
        libName: 'libA',
        commit: 'commitA',
        branch: 'main',
        url: 'https://example.test/libA.git',
        sourceKind: 'download',
        sourcePath: path.join(root, 'source'),
        storePath: path.join(root, 'store'),
        stagingRoot,
        registryPlatforms: ['macOS'],
        removeStoreKeys: [],
        targets: [
          {
            kind: 'platform',
            platform: 'macOS',
            sourcePath: path.join(root, 'source', 'macOS'),
            stagingPath: path.join(stagingRoot, 'macOS'),
            targetPath: path.join(root, 'store', 'libA', 'commitA', 'macOS'),
            state: 'planned',
          },
        ],
      },
      journalDir
    );

    await journal.updatePhase('staging');
    await journal.updateTarget(0, 'staged', {
      kind: 'directory',
      size: 10,
      fileCount: 1,
      contentHash: 'hash-one',
    });
    await journal.updatePhase('staged');
    await journal.updatePhase('promoting');
    await journal.updateTarget(0, 'promoting');
    await journal.updateTarget(0, 'promoted');
    await journal.markPromoted([
      {
        libName: 'libA',
        commit: 'commitA',
        platform: 'macOS',
        branch: 'main',
        url: 'https://example.test/libA.git',
        size: 10,
        fileCount: 1,
        contentHash: 'hash-one',
        usedBy: [],
        unlinkedAt: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastAccess: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const pending = await StoreImportJournal.listPending(journalDir);
    expect(pending).toHaveLength(1);
    expect(pending[0].getData()).toMatchObject({
      phase: 'promoted',
      registryPlatforms: ['macOS'],
      targets: [{ state: 'promoted', integrity: { contentHash: 'hash-one' } }],
      storeEntries: [{ platform: 'macOS', usedBy: [] }],
    });

    await pending[0].complete();
    expect(await StoreImportJournal.listPending(journalDir)).toEqual([]);
  });

  it('拒绝越级阶段、异常目标状态和未全部提升时完成事务', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const storePath = path.join(root, 'store');
    const stagingRoot = path.join(storePath, 'libA', 'commitA', '.tanmi-dock-import-state-one');
    const journal = await StoreImportJournal.create(
      {
        id: 'state-one',
        libName: 'libA',
        commit: 'commitA',
        branch: '',
        url: '',
        sourceKind: 'local',
        sourcePath: path.join(root, 'source'),
        storePath,
        stagingRoot,
        registryPlatforms: ['macOS'],
        removeStoreKeys: [],
        targets: [
          {
            kind: 'platform',
            platform: 'macOS',
            sourcePath: path.join(root, 'source', 'macOS'),
            stagingPath: path.join(stagingRoot, 'macOS'),
            targetPath: path.join(storePath, 'libA', 'commitA', 'macOS'),
            state: 'planned',
          },
        ],
      },
      journalDir
    );

    await expect(journal.updatePhase('staged')).rejects.toThrow('阶段转换不合法');
    await journal.updatePhase('staging');
    await expect(journal.updateTarget(0, 'promoting')).rejects.toThrow('目标状态转换不合法');
    await expect(journal.updatePhase('staged')).rejects.toThrow('阶段与目标状态不一致');
    await journal.updateTarget(0, 'staged', {
      kind: 'directory',
      size: 10,
      fileCount: 1,
      contentHash: 'hash-one',
    });
    await journal.updatePhase('staged');
    await journal.updatePhase('promoting');
    await expect(journal.markPromoted([])).rejects.toThrow('尚未完成全部目标提升');
  });

  it('将文件名与事务 id 不一致的日志列为损坏', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const storePath = path.join(root, 'store');
    await fs.mkdir(journalDir, { recursive: true });
    const mismatchedPath = path.join(journalDir, 'other-name.json');
    await fs.writeFile(
      mismatchedPath,
      JSON.stringify({
        version: 1,
        id: 'actual-id',
        libName: 'libA',
        commit: 'commitA',
        branch: '',
        url: '',
        sourceKind: 'local',
        sourcePath: path.join(root, 'source'),
        storePath,
        stagingRoot: path.join(storePath, 'libA', 'commitA', '.tanmi-dock-import-actual-id'),
        registryPlatforms: ['macOS'],
        removeStoreKeys: [],
        phase: 'prepared',
        targets: [],
        storeEntries: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      'utf-8'
    );

    const inspection = await StoreImportJournal.inspectPending(journalDir);
    expect(inspection.journals).toEqual([]);
    expect(inspection.corruptedFiles).toEqual([mismatchedPath]);
  });

  it('将阶段与目标状态不匹配的日志列为损坏', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const storePath = path.join(root, 'store');
    const stagingRoot = path.join(storePath, 'libA', 'commitA', '.tanmi-dock-import-bad-state');
    await fs.mkdir(journalDir, { recursive: true });
    const badStatePath = path.join(journalDir, 'bad-state.json');
    await fs.writeFile(
      badStatePath,
      JSON.stringify({
        version: 1,
        id: 'bad-state',
        libName: 'libA',
        commit: 'commitA',
        branch: '',
        url: '',
        sourceKind: 'local',
        sourcePath: path.join(root, 'source'),
        storePath,
        stagingRoot,
        registryPlatforms: ['macOS'],
        removeStoreKeys: [],
        phase: 'promoted',
        targets: [
          {
            kind: 'platform',
            platform: 'macOS',
            sourcePath: path.join(root, 'source', 'macOS'),
            stagingPath: path.join(stagingRoot, 'macOS'),
            targetPath: path.join(storePath, 'libA', 'commitA', 'macOS'),
            state: 'staged',
            integrity: {
              kind: 'directory',
              size: 10,
              fileCount: 1,
              contentHash: 'hash-one',
            },
          },
        ],
        storeEntries: [
          {
            libName: 'libA',
            commit: 'commitA',
            platform: 'macOS',
            branch: '',
            url: '',
            size: 10,
            usedBy: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            lastAccess: '2026-01-01T00:00:00.000Z',
          },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      'utf-8'
    );

    const inspection = await StoreImportJournal.inspectPending(journalDir);
    expect(inspection.journals).toEqual([]);
    expect(inspection.corruptedFiles).toEqual([badStatePath]);
  });

  it('保留损坏日志并阻止恢复器猜测状态', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    await fs.mkdir(journalDir, { recursive: true });
    const damagedPath = path.join(journalDir, 'damaged.json');
    await fs.writeFile(damagedPath, '{invalid-json', 'utf-8');

    const inspection = await StoreImportJournal.inspectPending(journalDir);
    expect(inspection.journals).toEqual([]);
    expect(inspection.corruptedFiles).toEqual([damagedPath]);
    await expect(fs.readFile(damagedPath, 'utf-8')).resolves.toBe('{invalid-json');
  });

  it('将指向 Store 外部的篡改日志列为损坏且不触碰外部文件', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const storePath = path.join(root, 'store');
    const externalPath = path.join(root, 'external.txt');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(externalPath, 'keep-me', 'utf-8');
    const tamperedPath = path.join(journalDir, 'tampered.json');
    await fs.writeFile(
      tamperedPath,
      JSON.stringify({
        version: 1,
        id: 'tampered',
        libName: 'libA',
        commit: 'commitA',
        branch: '',
        url: '',
        sourceKind: 'download',
        sourcePath: path.join(root, 'source'),
        storePath,
        stagingRoot: path.join(
          storePath,
          'libA',
          'commitA',
          '.tanmi-dock-import-tampered'
        ),
        registryPlatforms: ['macOS'],
        removeStoreKeys: [],
        phase: 'staged',
        targets: [
          {
            kind: 'platform',
            platform: 'macOS',
            sourcePath: path.join(root, 'source', 'macOS'),
            stagingPath: externalPath,
            targetPath: externalPath,
            state: 'staged',
            integrity: {
              kind: 'file',
              size: 7,
              contentHash: 'tampered-hash',
            },
          },
        ],
        storeEntries: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      'utf-8'
    );

    const inspection = await StoreImportJournal.inspectPending(journalDir);
    expect(inspection.journals).toEqual([]);
    expect(inspection.corruptedFiles).toEqual([tamperedPath]);
    await expect(fs.readFile(externalPath, 'utf-8')).resolves.toBe('keep-me');
  });

  it('拒绝把已有平台目录伪装成事务暂存目录', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const storePath = path.join(root, 'store');
    const platformPath = path.join(storePath, 'libA', 'commitA', 'macOS');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.mkdir(platformPath, { recursive: true });
    await fs.writeFile(path.join(platformPath, 'keep.txt'), 'keep-me', 'utf-8');
    const tamperedPath = path.join(journalDir, 'staging-root-tampered.json');
    await fs.writeFile(
      tamperedPath,
      JSON.stringify({
        version: 1,
        id: 'staging-root-tampered',
        libName: 'libA',
        commit: 'commitA',
        branch: '',
        url: '',
        sourceKind: 'download',
        sourcePath: path.join(root, 'source'),
        storePath,
        stagingRoot: platformPath,
        registryPlatforms: ['macOS'],
        removeStoreKeys: [],
        phase: 'staging',
        targets: [],
        storeEntries: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      'utf-8'
    );

    const inspection = await StoreImportJournal.inspectPending(journalDir);
    expect(inspection.journals).toEqual([]);
    expect(inspection.corruptedFiles).toEqual([tamperedPath]);
    await expect(fs.readFile(path.join(platformPath, 'keep.txt'), 'utf-8')).resolves.toBe(
      'keep-me'
    );
  });

  it('拒绝能够越过版本目录的伪造平台名', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const storePath = path.join(root, 'store');
    const commitRoot = path.join(storePath, 'libA', 'commitA');
    const externalPath = path.join(storePath, 'libA', 'outside');
    const stagingRoot = path.join(commitRoot, '.tanmi-dock-import-platform-tampered');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.mkdir(externalPath, { recursive: true });
    await fs.writeFile(path.join(externalPath, 'keep.txt'), 'keep-me', 'utf-8');
    const tamperedPath = path.join(journalDir, 'platform-tampered.json');
    await fs.writeFile(
      tamperedPath,
      JSON.stringify({
        version: 1,
        id: 'platform-tampered',
        libName: 'libA',
        commit: 'commitA',
        branch: '',
        url: '',
        sourceKind: 'download',
        sourcePath: path.join(root, 'source'),
        storePath,
        stagingRoot,
        registryPlatforms: ['../outside'],
        removeStoreKeys: [],
        phase: 'staging',
        targets: [
          {
            kind: 'platform',
            platform: '../outside',
            sourcePath: path.join(root, 'source', 'outside'),
            stagingPath: path.join(stagingRoot, '0-outside'),
            targetPath: externalPath,
            state: 'planned',
          },
        ],
        storeEntries: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      'utf-8'
    );

    const inspection = await StoreImportJournal.inspectPending(journalDir);
    expect(inspection.journals).toEqual([]);
    expect(inspection.corruptedFiles).toEqual([tamperedPath]);
    await expect(fs.readFile(path.join(externalPath, 'keep.txt'), 'utf-8')).resolves.toBe(
      'keep-me'
    );
  });

  it('创建阶段拒绝非法计划且不生成日志', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const storePath = path.join(root, 'store');
    const stagingRoot = path.join(
      storePath,
      'libA',
      'commitA',
      '.tanmi-dock-import-invalid-plan'
    );

    await expect(
      StoreImportJournal.create(
        {
          id: 'invalid-plan',
          libName: 'libA',
          commit: 'commitA',
          branch: '',
          url: '',
          sourceKind: 'local',
          sourcePath: path.join(root, 'source'),
          storePath,
          stagingRoot,
          registryPlatforms: ['../outside'],
          removeStoreKeys: [],
          targets: [],
        },
        journalDir
      )
    ).rejects.toThrow('Store 导入计划不合法');
    await expect(fs.access(journalDir)).rejects.toThrow();
    await expect(fs.access(stagingRoot)).rejects.toThrow();
  });
});
