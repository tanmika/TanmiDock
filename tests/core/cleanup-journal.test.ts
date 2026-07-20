import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { CleanupJournal } from '../../src/core/space/cleanup-journal.js';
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

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('CleanupJournal', () => {
  it('持久化组状态并在完成后删除日志', async () => {
    const journalDir = await createJournalDir();
    const plan = createPlan('/store');
    const journal = await CleanupJournal.create(plan, journalDir);
    await journal.updateGroup(0, 'filesRemoved');

    const pending = await CleanupJournal.listPending(journalDir);
    expect(pending).toHaveLength(1);
    expect(pending[0].getData().groups[0].state).toBe('filesRemoved');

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
});
