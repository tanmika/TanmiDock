import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CleanupJournal,
  type CleanupJournalData,
} from '../../src/core/space/cleanup-journal.js';
import * as logger from '../../src/utils/logger.js';
import { createSpaceAmount } from '../../src/core/space/types.js';
import type { CleanupPlan } from '../../src/core/space/types.js';

const roots: string[] = [];

async function createJournalDir(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-cleanup-journal-'));
  roots.push(root);
  return path.join(root, 'journals');
}

function createPlan(storePath: string): CleanupPlan {
  const amount = createSpaceAmount(128, 'allocated', 'exact');
  return {
    id: 'journal-plan',
    storePath,
    reason: 'repair',
    allowUnknownIntegrityVersion: false,
    createdAt: Date.now(),
    groups: [
      {
        id: { libName: 'mylib', commit: 'abc123' },
        deleteKind: 'platform',
        platform: 'macOS',
        targetPath: path.join(storePath, 'mylib', 'abc123', 'macOS'),
        storeKeys: ['mylib:abc123:macOS'],
        expectedRelease: amount,
        requireUnreferenced: true,
        preconditions: [],
      },
    ],
    expectedRelease: amount,
    warnings: [],
  };
}

async function writeJournal(
  journalDir: string,
  data: CleanupJournalData,
  fileName = `${data.planId}.json`
): Promise<string> {
  await fs.mkdir(journalDir, { recursive: true });
  const filePath = path.join(journalDir, fileName);
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
  return filePath;
}

function createJournalData(storePath: string): CleanupJournalData {
  return {
    version: 1,
    planId: 'journal-plan',
    storePath,
    reason: 'repair',
    allowUnknownIntegrityVersion: false,
    createdAt: Date.now(),
    groups: [
      {
        index: 0,
        state: 'filesRemoved',
        id: { libName: 'mylib', commit: 'abc123' },
        platform: 'macOS',
        targetPath: path.join(storePath, 'mylib', 'abc123', 'macOS'),
        storeKeys: ['mylib:abc123:macOS'],
        libraryKey: 'mylib:abc123',
      },
    ],
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('CleanupJournal', () => {
  it('持久化组状态并在完成后删除日志', async () => {
    const journalDir = await createJournalDir();
    const plan = createPlan('/store');
    const journal = await CleanupJournal.create(plan, journalDir);
    await journal.updateGroup(0, 'deleting');
    await journal.updateGroup(0, 'filesRemoved');

    const pending = await CleanupJournal.listPending(journalDir);
    expect(pending).toHaveLength(1);
    expect(pending[0].getData().groups[0].state).toBe('filesRemoved');
    expect(pending[0].getData().allowUnknownIntegrityVersion).toBe(false);

    await pending[0].complete();
    expect(await CleanupJournal.listPending(journalDir)).toEqual([]);
  });

  it('保留损坏日志并排除恢复执行', async () => {
    const journalDir = await createJournalDir();
    await fs.mkdir(journalDir, { recursive: true });
    const damagedPath = path.join(journalDir, 'damaged.json');
    await fs.writeFile(damagedPath, '{not-json', 'utf-8');

    expect(await CleanupJournal.listPending(journalDir)).toEqual([]);
    await expect(CleanupJournal.inspectPending(journalDir)).resolves.toMatchObject({
      journals: [],
      corruptedFiles: [damagedPath],
    });
    await expect(fs.readFile(damagedPath, 'utf-8')).resolves.toBe('{not-json');
  });

  it('日志目录读取异常时记录原因并停止恢复', async () => {
    const journalDir = await createJournalDir();
    const readDirSpy = vi.spyOn(fs, 'readdir').mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: 'EACCES' })
    );
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    try {
      await expect(CleanupJournal.inspectPending(journalDir)).rejects.toMatchObject({
        code: 'EACCES',
        message: 'permission denied',
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
        `journalDir=${journalDir}, code=EACCES, message=permission denied, ` +
        'state=blocked, action=stop-before-store-write'
      ));
    } finally {
      readDirSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('拒绝跳过必要阶段的状态更新', async () => {
    const journalDir = await createJournalDir();
    const journal = await CleanupJournal.create(createPlan('/store'), journalDir);

    await expect(journal.updateGroup(0, 'filesRemoved')).rejects.toThrow(
      '清理日志组状态跳转不合法: prepared -> filesRemoved'
    );

    const pending = await CleanupJournal.listPending(journalDir);
    expect(pending[0].getData().groups[0].state).toBe('prepared');
  });

  it.each([
    {
      name: '非法组状态',
      mutate: (data: CleanupJournalData) => {
        data.groups[0].state = 'unknown' as CleanupJournalData['groups'][number]['state'];
      },
    },
    {
      name: '不连续组编号',
      mutate: (data: CleanupJournalData) => {
        data.groups[0].index = 1;
      },
    },
    {
      name: '重复组编号',
      mutate: (data: CleanupJournalData) => {
        data.groups.push({ ...structuredClone(data.groups[0]), index: 0 });
      },
    },
    {
      name: '其他库版本的 Store 键',
      mutate: (data: CleanupJournalData) => {
        data.groups[0].storeKeys = ['otherlib:def456:macOS'];
      },
    },
    {
      name: '其他平台的 Store 键',
      mutate: (data: CleanupJournalData) => {
        data.groups[0].storeKeys = ['mylib:abc123:wasm'];
      },
    },
    {
      name: '错位的库级登记键',
      mutate: (data: CleanupJournalData) => {
        data.groups[0].libraryKey = 'otherlib:def456';
      },
    },
    {
      name: '错位的目标目录',
      mutate: (data: CleanupJournalData) => {
        data.groups[0].targetPath = path.join(data.storePath, 'otherlib', 'def456', 'macOS');
      },
    },
    {
      name: 'Store 目录外的目标',
      mutate: (data: CleanupJournalData) => {
        data.groups[0].targetPath = '/outside/mylib/abc123/macOS';
      },
    },
    {
      name: '普通清理伪造未知版本授权',
      mutate: (data: CleanupJournalData) => {
        data.allowUnknownIntegrityVersion = true;
      },
    },
  ])('将$name识别为损坏日志并保留原文件', async ({ mutate }) => {
    const journalDir = await createJournalDir();
    const data = createJournalData('/store');
    mutate(data);
    const filePath = await writeJournal(journalDir, data);

    const inspection = await CleanupJournal.inspectPending(journalDir);

    expect(inspection.journals).toEqual([]);
    expect(inspection.corruptedFiles).toEqual([filePath]);
    await expect(fs.access(filePath)).resolves.toBeUndefined();
  });

  it('日志文件名与计划编号不一致时保留并报告损坏', async () => {
    const journalDir = await createJournalDir();
    const data = createJournalData('/store');
    const filePath = await writeJournal(journalDir, data, 'other-plan.json');

    const inspection = await CleanupJournal.inspectPending(journalDir);

    expect(inspection.journals).toEqual([]);
    expect(inspection.corruptedFiles).toEqual([filePath]);
    await expect(fs.access(filePath)).resolves.toBeUndefined();
  });

  it('接受 Registry-only 和共享重复登记日志', async () => {
    const journalDir = await createJournalDir();
    const data = createJournalData('/store');
    delete data.groups[0].targetPath;
    data.groups[0].platform = 'general';
    data.groups[0].storeKeys = ['mylib:abc123:general', 'mylib:abc123:_shared'];
    await writeJournal(journalDir, data);

    const inspection = await CleanupJournal.inspectPending(journalDir);

    expect(inspection.corruptedFiles).toEqual([]);
    expect(inspection.journals).toHaveLength(1);
  });
});
