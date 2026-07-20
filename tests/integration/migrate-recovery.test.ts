import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as config from '../../src/core/config.js';
import type RegistryManager from '../../src/core/registry.js';
import { MigrationJournal } from '../../src/core/space/migration-journal.js';
import { recoverPendingMigrations } from '../../src/commands/migrate.js';

let root: string;
let originalHome: string | undefined;

function createRegistry(
  projects: ReturnType<RegistryManager['listProjects']> = []
): RegistryManager {
  return { listProjects: () => projects } as unknown as RegistryManager;
}

beforeEach(async () => {
  originalHome = process.env.TANMI_DOCK_HOME;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-migrate-recovery-'));
  process.env.TANMI_DOCK_HOME = path.join(root, 'home');
  await fs.mkdir(process.env.TANMI_DOCK_HOME, { recursive: true });
});

afterEach(async () => {
  if (originalHome == null) delete process.env.TANMI_DOCK_HOME;
  else process.env.TANMI_DOCK_HOME = originalHome;
  await fs.rm(root, { recursive: true, force: true });
});

async function initializeConfig(storePath: string): Promise<void> {
  await fs.writeFile(
    path.join(process.env.TANMI_DOCK_HOME!, 'config.json'),
    JSON.stringify(config.getDefaultConfig(storePath), null, 2)
  );
}

describe('Store 迁移恢复', () => {
  it('restarts an interrupted staging copy and completes forward recovery', async () => {
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    await fs.mkdir(path.join(source, 'lib', 'commit'), { recursive: true });
    await fs.writeFile(path.join(source, 'lib', 'commit', 'data.bin'), Buffer.alloc(8192));
    await initializeConfig(source);

    const journal = await MigrationJournal.create(source, destination, true);
    await journal.update('copying');
    const stagingPath = journal.getData().stagingPath;
    await fs.mkdir(stagingPath, { recursive: true });
    await fs.writeFile(path.join(stagingPath, 'partial.bin'), 'partial');

    await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);

    await expect(
      fs.access(path.join(destination, 'lib', 'commit', 'data.bin'))
    ).resolves.toBeUndefined();
    await expect(fs.access(path.join(stagingPath, 'partial.bin'))).rejects.toThrow();
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(config.getStorePath()).resolves.toBe(destination);
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it('continues project link updates after the configuration switch', async () => {
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    const projectPath = path.join(root, 'project');
    const linkedPath = path.join(projectPath, '3rdparty', 'libA');
    const relativeLinkedPath = path.relative(projectPath, linkedPath);
    await fs.mkdir(path.join(source, 'libA', 'commit', 'macOS'), { recursive: true });
    await fs.mkdir(path.join(destination, 'libA', 'commit', 'macOS'), { recursive: true });
    await fs.mkdir(path.dirname(linkedPath), { recursive: true });
    await fs.symlink(path.join(source, 'libA', 'commit', 'macOS'), linkedPath);
    await initializeConfig(source);
    await config.setStorePath(destination);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('configSwitched');
    const registry = createRegistry([
      {
        path: projectPath,
        configPath: '3rdparty/codepac-dep.json',
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libA',
            commit: 'commit',
            platform: 'macOS',
            linkedPath: relativeLinkedPath,
          },
        ],
      },
    ]);

    await expect(recoverPendingMigrations(registry)).resolves.toBe(1);

    expect(await fs.readlink(linkedPath)).toBe(path.join(destination, 'libA', 'commit', 'macOS'));
    await expect(config.getStorePath()).resolves.toBe(destination);
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it('stops recovery when the promoted destination is missing', async () => {
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(source);

    const journal = await MigrationJournal.create(source, destination, false);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await fs.rm(destination, { recursive: true, force: true });

    await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
      '迁移目标目录身份已变化'
    );
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(config.getStorePath()).resolves.toBe(source);
    await expect(MigrationJournal.listPending()).resolves.toHaveLength(1);
  });

  it('refuses to delete a replacement at the old Store path', async () => {
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, false);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('linksUpdated');
    await fs.rm(source, { recursive: true, force: true });
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');

    await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
      '旧 Store 路径内容来源已变化'
    );
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(fs.access(destination)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toHaveLength(1);
  });

  it('keeps the journal when source was removed but config still points to source', async () => {
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(source);

    const journal = await MigrationJournal.create(source, destination, false);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('linksUpdated');
    await fs.rm(source, { recursive: true, force: true });

    await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
      '迁移配置未指向目标 Store'
    );
    await expect(config.getStorePath()).resolves.toBe(source);
    await expect(fs.access(destination)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toHaveLength(1);
  });

  it('does not complete keep-old migration after the preserved source disappears', async () => {
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('sourcePreserved');
    await fs.rm(source, { recursive: true, force: true });

    await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
      '迁移要求保留旧 Store'
    );
    await expect(fs.access(destination)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toHaveLength(1);
  });

  it('does not complete after the promoted destination is replaced', async () => {
    const source = path.join(root, 'old-store');
    const destination = path.join(root, 'new-store');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, false);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('sourceRemoved');
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(destination, { recursive: true, force: true });
    await fs.mkdir(destination, { recursive: true });

    await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
      '迁移目标目录身份已变化'
    );
    await expect(fs.access(destination)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toHaveLength(1);
  });
});
