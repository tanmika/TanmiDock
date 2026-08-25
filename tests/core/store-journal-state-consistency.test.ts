import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { journalFileRepository } from '../../src/core/journal-file-repository.js';
import { StoreImportJournal } from '../../src/core/store-import-journal.js';
import {
  StoreLayoutConversionJournal,
  type StoreLayoutConversionIdentity,
} from '../../src/core/store-layout-conversion-journal.js';
import { StoreReplacementJournal } from '../../src/core/store-replacement-journal.js';
import { StorePlatformLayoutConversionJournal } from '../../src/core/store-platform-layout-conversion-journal.js';
import type { StoreEntry } from '../../src/types/index.js';
import * as logger from '../../src/utils/logger.js';

const HASH = 'a'.repeat(64);
const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-store-journal-state-'));
  roots.push(root);
  return root;
}

function identity(): StoreLayoutConversionIdentity {
  return {
    size: 10,
    fileCount: 1,
    nodeCount: 1,
    contentHash: HASH,
    integrityVersion: 2,
  };
}

function entry(platform: string): StoreEntry {
  return {
    libName: 'libA',
    commit: 'commitA',
    platform,
    branch: 'main',
    url: 'https://example.test/libA.git',
    ...identity(),
    usedBy: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAccess: '2026-01-01T00:00:00.000Z',
  };
}

function loggedMessage(
  spy: ReturnType<typeof vi.spyOn>,
  category: string,
  event: '状态写入失败' | '状态写入完成'
): string {
  return spy.mock.calls
    .map((call) => String(call[0]))
    .find((message) => message.includes(`[${category}] ${event}`)) ?? '';
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('Store Journal 持久化状态一致性', () => {
  it('Store 导入日志保存失败时保留原阶段', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const stagingRoot = path.join(storePath, 'libA', 'commitA', '.tanmi-dock-import-state-one');
    const journal = await StoreImportJournal.create({
      id: 'state-one',
      libName: 'libA',
      commit: 'commitA',
      branch: 'main',
      url: 'https://example.test/libA.git',
      sourceKind: 'download',
      sourcePath: path.join(root, 'source'),
      storePath,
      stagingRoot,
      registryPlatforms: ['macOS'],
      removeStoreKeys: [],
      targets: [{
        kind: 'platform',
        platform: 'macOS',
        sourcePath: path.join(root, 'source', 'macOS'),
        stagingPath: path.join(stagingRoot, 'macOS'),
        targetPath: path.join(storePath, 'libA', 'commitA', 'macOS'),
        state: 'planned',
      }],
    }, path.join(root, 'journals'));
    const writeSpy = vi.spyOn(journalFileRepository, 'writeJson')
      .mockRejectedValueOnce(new Error('save failed'));
    const warnSpy = vi.spyOn(logger, 'warn');
    const debugSpy = vi.spyOn(logger, 'debug');

    await expect(journal.updatePhase('staging')).rejects.toThrow('save failed');

    expect(journal.getData().phase).toBe('prepared');
    expect(loggedMessage(warnSpy, 'store-import-journal', '状态写入失败')).toContain(
      'transaction=state-one, operation=phase'
    );
    expect(loggedMessage(warnSpy, 'store-import-journal', '状态写入失败')).toContain(
      'from=prepared, to=staging, target=none, repositoryResult=failed, memoryState=prepared'
    );
    expect(loggedMessage(warnSpy, 'store-import-journal', '状态写入失败')).toContain(
      'finalAction=keep-file-and-memory'
    );

    await journal.updatePhase('staging');
    expect(loggedMessage(debugSpy, 'store-import-journal', '状态写入完成')).toContain(
      'from=prepared, to=staging, target=none, repositoryResult=persisted, memoryState=staging'
    );
    writeSpy.mockRejectedValueOnce(new Error('target save failed'));
    await expect(journal.updateTarget(0, 'staged', {
      kind: 'directory',
      size: 10,
      fileCount: 1,
      nodeCount: 1,
      contentHash: HASH,
      integrityVersion: 2,
    })).rejects.toThrow('target save failed');
    expect(journal.getData().targets[0].state).toBe('planned');
    expect(journal.getData().targets[0]).not.toHaveProperty('integrity');
  });

  it('Store 导入日志输出异常不改变持久化结果或覆盖原始写入错误', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const stagingRoot = path.join(storePath, 'libA', 'commitA', '.tanmi-dock-import-log-safety');
    const journal = await StoreImportJournal.create({
      id: 'log-safety',
      libName: 'libA',
      commit: 'commitA',
      branch: 'main',
      url: 'https://example.test/libA.git',
      sourceKind: 'download',
      sourcePath: path.join(root, 'source'),
      storePath,
      stagingRoot,
      registryPlatforms: ['macOS'],
      removeStoreKeys: [],
      targets: [{
        kind: 'platform',
        platform: 'macOS',
        sourcePath: path.join(root, 'source', 'macOS'),
        stagingPath: path.join(stagingRoot, 'macOS'),
        targetPath: path.join(storePath, 'libA', 'commitA', 'macOS'),
        state: 'planned',
      }],
    }, path.join(root, 'journals'));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (message.includes('[store-import-journal] 状态写入完成')) {
        throw new Error('debug output failed');
      }
    });

    await expect(journal.updatePhase('staging')).resolves.toBeUndefined();
    expect(journal.getData().phase).toBe('staging');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[store] 业务结果日志输出失败')
    );

    debugSpy.mockRestore();
    vi.spyOn(logger, 'warn').mockImplementation((message) => {
      if (message.includes('[store-import-journal] 状态写入失败')) {
        throw new Error('warn output failed');
      }
    });
    vi.spyOn(journalFileRepository, 'writeJson')
      .mockRejectedValueOnce(new Error('original persistence failure'));

    await expect(journal.updateTarget(0, 'staged', {
      kind: 'directory',
      size: 10,
      fileCount: 1,
      nodeCount: 1,
      contentHash: HASH,
      integrityVersion: 2,
    })).rejects.toThrow('original persistence failure');
    expect(journal.getData().targets[0].state).toBe('planned');
  });

  it('Store 替换日志保存失败时保留原目标状态', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const commitRoot = path.join(storePath, 'libA', 'commitA');
    const id = '0123456789abcdef';
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const oldEntry = entry('macOS');
    const journal = await StoreReplacementJournal.create({
      id,
      libName: 'libA',
      commit: 'commitA',
      storePath,
      stagingRoot,
      targets: [{
        platform: 'macOS',
        sourcePath: path.join(root, 'source', 'macOS'),
        stagingPath: path.join(stagingRoot, '0-macOS'),
        targetPath: path.join(commitRoot, 'macOS'),
        backupPath: path.join(commitRoot, `.tanmi-dock-replacement-${id}-0-backup`),
        state: 'planned',
        oldIntegrity: identity(),
        oldEntry,
      }],
      oldLibrary: null,
    }, path.join(root, 'journals'));
    const writeSpy = vi.spyOn(journalFileRepository, 'writeJson')
      .mockRejectedValueOnce(new Error('save failed'));
    const warnSpy = vi.spyOn(logger, 'warn');
    const debugSpy = vi.spyOn(logger, 'debug');

    await expect(journal.updateTarget(0, {
      state: 'staged',
      integrity: identity(),
      newEntry: oldEntry,
    })).rejects.toThrow('save failed');

    expect(journal.getData().targets[0].state).toBe('planned');
    expect(journal.getData().targets[0]).not.toHaveProperty('integrity');
    expect(loggedMessage(warnSpy, 'store-replacement-journal', '状态写入失败')).toContain(
      `transaction=${id}, operation=target`
    );
    expect(loggedMessage(warnSpy, 'store-replacement-journal', '状态写入失败')).toContain(
      'from=staging, to=staging, target=0:macOS:planned->staged, repositoryResult=failed, memoryState=staging'
    );

    await journal.updateTarget(0, {
      state: 'staged',
      integrity: identity(),
      newEntry: oldEntry,
    });
    expect(loggedMessage(debugSpy, 'store-replacement-journal', '状态写入完成')).toContain(
      'target=0:macOS:planned->staged, repositoryResult=persisted, memoryState=staging'
    );
    writeSpy.mockRejectedValueOnce(new Error('phase save failed'));
    await expect(journal.updatePhase('staged')).rejects.toThrow('phase save failed');
    expect(journal.getData().phase).toBe('staging');
  });

  it('平台转 General 日志保存失败时保留原阶段', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const targetPath = path.join(storePath, 'libA', 'commitA', 'macOS');
    const journal = await StoreLayoutConversionJournal.create({
      libName: 'libA',
      commit: 'commitA',
      storePath,
      sourcePath: path.join(root, 'source'),
      targets: [{
        platform: 'macOS',
        targetPath,
        backupPath: '',
        oldIntegrity: identity(),
        state: 'planned',
      }],
      oldEntries: [entry('macOS')],
      oldLibrary: null,
      migratedProjectHashes: [],
    }, path.join(root, 'journals'));
    const writeSpy = vi.spyOn(journalFileRepository, 'writeJson')
      .mockRejectedValueOnce(new Error('save failed'));
    const warnSpy = vi.spyOn(logger, 'warn');
    const debugSpy = vi.spyOn(logger, 'debug');
    const transactionId = journal.getData().id;

    await expect(journal.updatePhase('staged')).rejects.toThrow('save failed');

    expect(journal.getData().phase).toBe('staging');
    expect(loggedMessage(warnSpy, 'store-layout-conversion-journal', '状态写入失败')).toContain(
      `transaction=${transactionId}, operation=phase`
    );
    expect(loggedMessage(warnSpy, 'store-layout-conversion-journal', '状态写入失败')).toContain(
      'from=staging, to=staged, target=none, repositoryResult=failed, memoryState=staging'
    );

    await journal.updatePhase('staged');
    expect(loggedMessage(debugSpy, 'store-layout-conversion-journal', '状态写入完成')).toContain(
      'from=staging, to=staged, target=none, repositoryResult=persisted, memoryState=staged'
    );
    await journal.updatePhase('replacing');
    writeSpy.mockRejectedValueOnce(new Error('target save failed'));
    await expect(journal.updateTarget(0, 'backed-up')).rejects.toThrow('target save failed');
    expect(journal.getData().targets[0].state).toBe('planned');
  });

  it('General 转平台日志保存失败时保留原目标状态', async () => {
    const root = await createRoot();
    const storePath = path.join(root, 'store');
    const journal = await StorePlatformLayoutConversionJournal.create({
      libName: 'libA',
      commit: 'commitA',
      storePath,
      sourcePath: path.join(root, 'source'),
      oldGeneralEntry: entry('general'),
      oldGeneralIntegrity: identity(),
      oldLibrary: null,
      migratedProjectHashes: [],
      targets: [{
        platform: 'macOS',
        stagingPath: '',
        targetPath: '',
        state: 'planned',
      }],
    }, path.join(root, 'journals'));
    const writeSpy = vi.spyOn(journalFileRepository, 'writeJson')
      .mockRejectedValueOnce(new Error('save failed'));
    const warnSpy = vi.spyOn(logger, 'warn');
    const debugSpy = vi.spyOn(logger, 'debug');
    const transactionId = journal.getData().id;

    await expect(journal.updateTarget(0, 'staged', entry('macOS'))).rejects.toThrow('save failed');

    expect(journal.getData().targets[0].state).toBe('planned');
    expect(journal.getData().targets[0]).not.toHaveProperty('entry');
    expect(loggedMessage(warnSpy, 'store-platform-layout-journal', '状态写入失败')).toContain(
      `transaction=${transactionId}, operation=target`
    );
    expect(loggedMessage(warnSpy, 'store-platform-layout-journal', '状态写入失败')).toContain(
      'from=staging, to=staging, target=0:macOS:planned->staged, repositoryResult=failed, memoryState=staging'
    );

    await journal.updateTarget(0, 'staged', entry('macOS'));
    expect(loggedMessage(debugSpy, 'store-platform-layout-journal', '状态写入完成')).toContain(
      'target=0:macOS:planned->staged, repositoryResult=persisted, memoryState=staging'
    );
    writeSpy.mockRejectedValueOnce(new Error('phase save failed'));
    await expect(journal.updatePhase('staged')).rejects.toThrow('phase save failed');
    expect(journal.getData().phase).toBe('staging');
  });
});
