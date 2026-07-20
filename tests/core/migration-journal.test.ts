import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { MigrationJournal } from '../../src/core/space/migration-journal.js';

const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-migration-journal-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('MigrationJournal', () => {
  it('persists phase updates and removes completed journal', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    await fs.mkdir(source);
    const journal = await MigrationJournal.create(source, destination, false, journalDir);

    await journal.update('copying');
    const pending = await MigrationJournal.listPending(journalDir);

    expect(pending).toHaveLength(1);
    expect(pending[0].getData()).toMatchObject({
      sourcePath: source,
      destinationPath: destination,
      keepOld: false,
      phase: 'copying',
    });
    expect(pending[0].getData().stagingPath).toContain('.new-store.tanmi-dock-migrate-');

    await pending[0].complete();
    await expect(MigrationJournal.listPending(journalDir)).resolves.toEqual([]);
  });

  it('preserves and reports corrupted journal files', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const filePath = path.join(journalDir, 'broken.json');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.writeFile(filePath, '{broken');

    await expect(MigrationJournal.listPending(journalDir)).rejects.toThrow('迁移日志损坏');
    await expect(fs.access(filePath)).resolves.toBeUndefined();
  });

  it('persists destination identity together with the promoted phase', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    await fs.mkdir(source);
    await fs.mkdir(destination);
    const journal = await MigrationJournal.create(source, destination, false, journalDir);
    const destinationStat = await fs.stat(destination);

    await journal.markPromoted(destinationStat.dev, destinationStat.ino);

    const [pending] = await MigrationJournal.listPending(journalDir);
    expect(pending.getData()).toMatchObject({
      phase: 'promoted',
      destinationDevice: destinationStat.dev,
      destinationInode: destinationStat.ino,
    });
  });
});
