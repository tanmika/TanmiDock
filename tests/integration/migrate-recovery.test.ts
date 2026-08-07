import fs from 'fs/promises';
import { renameSync, unlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '../../src/core/config.js';
import type RegistryManager from '../../src/core/registry.js';
import { MigrationJournal } from '../../src/core/space/migration-journal.js';
import { StoreMigrationCoordinator } from '../../src/core/store-migration-coordinator.js';
import { recoverPendingMigrations } from '../../src/commands/migrate.js';
import * as logger from '../../src/utils/logger.js';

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
  it('returns zero when there is no pending migration', async () => {
    await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(0);
  });

  it('completes migration when every presentation progress callback throws', async () => {
    const source = path.join(root, 'old-store-progress-observer');
    const destination = path.join(root, 'new-store-progress-observer');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await initializeConfig(source);
    await MigrationJournal.create(source, destination, true);
    const progress = vi.fn(() => {
      throw new Error('migration display failed');
    });
    const coordinator = new StoreMigrationCoordinator(createRegistry(), {
      source: 'migrate-progress-observer-test',
      onProgress: progress,
    });

    await expect(coordinator.recoverPending()).resolves.toBe(1);

    expect(progress.mock.calls.map(([event]) => event.type)).toEqual(
      expect.arrayContaining([
        'recovery-found',
        'copy-started',
        'copy-progress',
        'project-links-started',
        'source-handling',
        'completed',
      ])
    );
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(fs.access(destination)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it('preserves the original migration failure when failure debug output throws', async () => {
    const source = path.join(root, 'old-store-failure-log');
    const destination = path.join(root, 'new-store-failure-log');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.mkdir(destination, { recursive: true });
    await fs.writeFile(path.join(destination, 'conflict.bin'), 'conflict');
    await initializeConfig(source);
    const journal = await MigrationJournal.create(source, destination, true);
    await fs.cp(source, journal.getData().stagingPath, { recursive: true });
    await journal.update('copied');
    const debugLog = vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (message.includes('迁移执行失败')) throw new Error('failure logger failed');
    });

    try {
      await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
        '迁移目标包含非本次复制内容'
      );
    } finally {
      debugLog.mockRestore();
    }

    expect((await MigrationJournal.listPending())[0].getData().phase).toBe('promoting');
  });

  it('completes migration when diagnostic logging fails after persisted phase changes', async () => {
    const source = path.join(root, 'old-store-result-log');
    const destination = path.join(root, 'new-store-result-log');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await initializeConfig(source);
    await MigrationJournal.create(source, destination, true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const debugLog = vi.spyOn(logger, 'debug').mockImplementation((message) => {
      if (message.includes('阶段切换完成')) throw new Error('result logger failed');
    });
    const coordinator = new StoreMigrationCoordinator(createRegistry(), {
      source: 'migrate-result-log-test',
    });

    await expect(coordinator.recoverPending()).resolves.toBe(1);

    expect(debugLog).toHaveBeenCalledWith(expect.stringContaining('阶段切换完成'));
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(fs.access(destination)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it('inspects pending migrations without exposing mutable journal state', async () => {
    const source = path.join(root, 'old-store-inspection');
    const destination = path.join(root, 'new-store-inspection');
    await fs.mkdir(source, { recursive: true });
    await initializeConfig(source);
    const journal = await MigrationJournal.create(source, destination, true);
    const coordinator = new StoreMigrationCoordinator(createRegistry(), {
      source: 'migrate-inspection-test',
    });

    const inspection = await coordinator.inspectPending();

    expect(inspection).toEqual({
      count: 1,
      migrations: [
        {
          migrationId: journal.getData().id,
          phase: 'prepared',
          sourcePath: source,
          destinationPath: destination,
          keepOld: true,
        },
      ],
    });
    (inspection.migrations[0] as { phase: string }).phase = 'sourceRemoved';
    const [pending] = await MigrationJournal.listPending();
    expect(pending.getData().phase).toBe('prepared');
  });

  it('refuses to choose between multiple pending migrations', async () => {
    const firstSource = path.join(root, 'first-old-store');
    const firstDestination = path.join(root, 'first-new-store');
    const secondSource = path.join(root, 'second-old-store');
    const secondDestination = path.join(root, 'second-new-store');
    await fs.mkdir(firstSource, { recursive: true });
    await fs.mkdir(secondSource, { recursive: true });
    await initializeConfig(firstSource);
    await MigrationJournal.create(firstSource, firstDestination, true);
    await MigrationJournal.create(secondSource, secondDestination, true);

    await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
      '发现 2 个待恢复迁移，拒绝猜测执行顺序'
    );
    await expect(MigrationJournal.listPending()).resolves.toHaveLength(2);
  });

  it.each(['prepared', 'copying'] as const)(
    'restarts the complete copy from the %s phase',
    async (phase) => {
      const source = path.join(root, `old-store-${phase}`);
      const destination = path.join(root, `new-store-${phase}`);
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, 'data.bin'), Buffer.alloc(4096));
      await initializeConfig(source);

      const journal = await MigrationJournal.create(source, destination, true);
      if (phase === 'copying') await journal.update('copying');
      const stagingPath = journal.getData().stagingPath;
      await fs.mkdir(stagingPath, { recursive: true });
      await fs.writeFile(path.join(stagingPath, 'partial.bin'), 'partial');

      await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);

      await expect(fs.readFile(path.join(destination, 'data.bin'))).resolves.toHaveLength(4096);
      await expect(fs.access(path.join(stagingPath, 'partial.bin'))).rejects.toThrow();
      await expect(fs.access(source)).resolves.toBeUndefined();
      await expect(MigrationJournal.listPending()).resolves.toEqual([]);
    }
  );

  it.each(['copied', 'promoting'] as const)(
    'promotes the verified staging directory from the %s phase',
    async (phase) => {
      const source = path.join(root, `old-store-${phase}`);
      const destination = path.join(root, `new-store-${phase}`);
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, 'data.bin'), 'source');
      await initializeConfig(source);

      const journal = await MigrationJournal.create(source, destination, true);
      const stagingPath = journal.getData().stagingPath;
      await fs.cp(source, stagingPath, { recursive: true });
      await journal.update(phase);

      await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);

      await expect(fs.readFile(path.join(destination, 'data.bin'), 'utf-8')).resolves.toBe(
        'source'
      );
      await expect(fs.access(stagingPath)).rejects.toThrow();
      await expect(config.getStorePath()).resolves.toBe(destination);
      await expect(MigrationJournal.listPending()).resolves.toEqual([]);
    }
  );

  it('switches the configuration and completes from the promoted phase', async () => {
    const source = path.join(root, 'old-store-promoted');
    const destination = path.join(root, 'new-store-promoted');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(source);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);

    await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);

    await expect(config.getStorePath()).resolves.toBe(destination);
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it('keeps the promoted journal when switching the configuration fails', async () => {
    const source = path.join(root, 'old-store-config-failure');
    const destination = path.join(root, 'new-store-config-failure');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(source);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    const setStorePath = vi
      .spyOn(config, 'setStorePath')
      .mockRejectedValueOnce(new Error('config write failed'));

    try {
      await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
        'config write failed'
      );
    } finally {
      setStorePath.mockRestore();
    }

    const [pending] = await MigrationJournal.listPending();
    expect(pending.getData().phase).toBe('promoted');
    await expect(config.getStorePath()).resolves.toBe(source);
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(fs.access(destination)).resolves.toBeUndefined();
  });

  it.each(['configSwitched', 'linksUpdating'] as const)(
    'replays project link updates from the %s phase',
    async (phase) => {
      const source = path.join(root, `old-store-${phase}`);
      const destination = path.join(root, `new-store-${phase}`);
      const projectPath = path.join(root, `project-${phase}`);
      const linkedPath = path.join(projectPath, '3rdparty', 'libA');
      await fs.mkdir(path.join(source, 'libA'), { recursive: true });
      await fs.cp(source, destination, { recursive: true });
      await fs.mkdir(path.dirname(linkedPath), { recursive: true });
      await fs.symlink(path.join(source, 'libA'), linkedPath);
      await initializeConfig(destination);

      const journal = await MigrationJournal.create(source, destination, true);
      const destinationStat = await fs.stat(destination);
      await journal.markPromoted(destinationStat.dev, destinationStat.ino);
      await journal.update(phase);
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
              linkedPath: path.relative(projectPath, linkedPath),
            },
          ],
        },
      ]);

      await expect(recoverPendingMigrations(registry)).resolves.toBe(1);

      expect(await fs.readlink(linkedPath)).toBe(path.join(destination, 'libA'));
      await expect(MigrationJournal.listPending()).resolves.toEqual([]);
    }
  );

  it('keeps forward recovery state when project link rewriting fails after config switch', async () => {
    const source = path.join(root, 'old-store-link-failure');
    const destination = path.join(root, 'new-store-link-failure');
    const invalidProjectRoot = path.join(root, 'project-file');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await fs.writeFile(invalidProjectRoot, 'not a directory');
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('configSwitched');
    const registry = createRegistry([
      {
        path: invalidProjectRoot,
        configPath: 'codepac-dep.json',
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libA',
            commit: 'commit',
            platform: 'macOS',
            linkedPath: 'libA',
          },
        ],
      },
    ]);

    await expect(recoverPendingMigrations(registry)).rejects.toThrow();

    const [pending] = await MigrationJournal.listPending();
    expect(pending.getData().phase).toBe('linksUpdating');
    await expect(config.getStorePath()).resolves.toBe(destination);
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(fs.access(destination)).resolves.toBeUndefined();
  });

  it('completes a keep-old migration from the linksUpdated phase', async () => {
    const source = path.join(root, 'old-store-links-updated');
    const destination = path.join(root, 'new-store-links-updated');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('linksUpdated');

    await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);

    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(fs.access(destination)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it.each(['sourcePreserved', 'sourceRemoved'] as const)(
    'validates final state and completes from the %s phase',
    async (phase) => {
      const source = path.join(root, `old-store-${phase}`);
      const destination = path.join(root, `new-store-${phase}`);
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, 'data.bin'), 'source');
      await fs.cp(source, destination, { recursive: true });
      await initializeConfig(destination);

      const keepOld = phase === 'sourcePreserved';
      const journal = await MigrationJournal.create(source, destination, keepOld);
      const destinationStat = await fs.stat(destination);
      await journal.markPromoted(destinationStat.dev, destinationStat.ino);
      await journal.update(phase);
      if (!keepOld) await fs.rm(source, { recursive: true, force: true });

      await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);

      if (keepOld) await expect(fs.access(source)).resolves.toBeUndefined();
      else await expect(fs.access(source)).rejects.toThrow();
      await expect(MigrationJournal.listPending()).resolves.toEqual([]);
    }
  );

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

  it('keeps the copying phase and partial staging directory when copying fails', async () => {
    const source = path.join(root, 'old-store-copy-failure');
    const destination = path.join(root, 'new-store-copy-failure');
    const parkedSource = path.join(root, 'old-store-copy-failure-parked');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await initializeConfig(source);

    const journal = await MigrationJournal.create(source, destination, true);
    const stagingPath = journal.getData().stagingPath;
    const coordinator = new StoreMigrationCoordinator(createRegistry(), {
      source: 'migrate-copy-failure-test',
      onProgress(event) {
        if (event.type !== 'copy-started') return;
        renameSync(source, parkedSource);
        writeFileSync(source, 'not a directory');
      },
    });
    try {
      await expect(coordinator.recoverPending()).rejects.toThrow();
    } finally {
      unlinkSync(source);
      renameSync(parkedSource, source);
    }

    const [pending] = await MigrationJournal.listPending();
    expect(pending.getData().phase).toBe('copying');
    await expect(fs.access(stagingPath)).resolves.toBeUndefined();
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(fs.access(destination)).rejects.toThrow();
  });

  it('keeps the promoting phase and both directories when the destination conflicts', async () => {
    const source = path.join(root, 'old-store-promote-conflict');
    const destination = path.join(root, 'new-store-promote-conflict');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.mkdir(destination, { recursive: true });
    await fs.writeFile(path.join(destination, 'other.bin'), 'conflict');
    await initializeConfig(source);

    const journal = await MigrationJournal.create(source, destination, true);
    const stagingPath = journal.getData().stagingPath;
    await fs.cp(source, stagingPath, { recursive: true });
    await journal.update('copied');

    await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
      '迁移目标包含非本次复制内容'
    );

    const [pending] = await MigrationJournal.listPending();
    expect(pending.getData().phase).toBe('promoting');
    await expect(fs.readFile(path.join(stagingPath, 'data.bin'), 'utf-8')).resolves.toBe('source');
    await expect(fs.readFile(path.join(destination, 'other.bin'), 'utf-8')).resolves.toBe(
      'conflict'
    );
    await expect(config.getStorePath()).resolves.toBe(source);
  });

  it('continues when the configuration already points to the promoted destination', async () => {
    const source = path.join(root, 'old-store-promoted-config-switched');
    const destination = path.join(root, 'new-store-promoted-config-switched');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);

    await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);

    await expect(config.getStorePath()).resolves.toBe(destination);
    await expect(fs.access(source)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it('reports attempted and persisted phases when saving configSwitched fails', async () => {
    const source = path.join(root, 'old-store-config-phase-save-failure');
    const destination = path.join(root, 'new-store-config-phase-save-failure');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(source);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    const originalUpdate = MigrationJournal.prototype.update;
    const updateSpy = vi
      .spyOn(MigrationJournal.prototype, 'update')
      .mockImplementation(async function (phase) {
        if (phase === 'configSwitched') {
          (this as unknown as { data: { phase: string } }).data.phase = phase;
          throw new Error('journal save failed');
        }
        return originalUpdate.call(this, phase);
      });
    const debugSpy = vi.spyOn(logger, 'debug');

    try {
      await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
        'journal save failed'
      );
    } finally {
      updateSpy.mockRestore();
    }

    await expect(config.getStorePath()).resolves.toBe(destination);
    const [pending] = await MigrationJournal.listPending();
    expect(pending.getData().phase).toBe('promoted');
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'persistedPhase=promoted, attemptedPhase=configSwitched, persisted=false'
      )
    );
    debugSpy.mockRestore();
  });

  it('revisits completed projects when a later project link update is retried', async () => {
    const source = path.join(root, 'old-store-partial-link-retry');
    const destination = path.join(root, 'new-store-partial-link-retry');
    const firstProject = path.join(root, 'first-project');
    const firstLink = path.join(firstProject, '3rdparty', 'libA');
    const secondProject = path.join(root, 'second-project');
    const secondLink = path.join(secondProject, 'libB');
    await fs.mkdir(path.join(source, 'libA'), { recursive: true });
    await fs.mkdir(path.join(source, 'libB'), { recursive: true });
    await fs.cp(source, destination, { recursive: true });
    await fs.mkdir(path.dirname(firstLink), { recursive: true });
    await fs.symlink(path.join(source, 'libA'), firstLink);
    await fs.writeFile(secondProject, 'not a directory');
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, true);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('configSwitched');
    const registry = createRegistry([
      {
        path: firstProject,
        configPath: '3rdparty/codepac-dep.json',
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libA',
            commit: 'commit',
            platform: 'macOS',
            linkedPath: path.relative(firstProject, firstLink),
          },
        ],
      },
      {
        path: secondProject,
        configPath: 'codepac-dep.json',
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [
          {
            libName: 'libB',
            commit: 'commit',
            platform: 'macOS',
            linkedPath: 'libB',
          },
        ],
      },
    ]);

    await expect(recoverPendingMigrations(registry)).rejects.toThrow();
    expect(await fs.readlink(firstLink)).toBe(path.join(destination, 'libA'));
    const [pendingAfterFailure] = await MigrationJournal.listPending();
    expect(pendingAfterFailure.getData().phase).toBe('linksUpdating');

    await fs.rm(secondProject);
    await fs.mkdir(secondProject, { recursive: true });
    await fs.symlink(path.join(source, 'libB'), secondLink);
    const progressEvents: Array<{
      type: 'project-links-updated';
      projectPath: string;
      updatedCount: number;
    }> = [];
    const coordinator = new StoreMigrationCoordinator(registry, {
      source: 'migrate-recovery-test',
      onProgress(event) {
        if (event.type === 'project-links-updated') progressEvents.push(event);
      },
    });

    await expect(coordinator.recoverPending()).resolves.toBe(1);

    expect(progressEvents).toEqual([
      { type: 'project-links-updated', projectPath: firstProject, updatedCount: 0 },
      { type: 'project-links-updated', projectPath: secondProject, updatedCount: 1 },
    ]);
    expect(await fs.readlink(secondLink)).toBe(path.join(destination, 'libB'));
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it('records sourceRemoved when the source is gone and the destination is still valid', async () => {
    const source = path.join(root, 'old-store-source-removal-window');
    const destination = path.join(root, 'new-store-source-removal-window');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, false);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('linksUpdated');
    await fs.rm(source, { recursive: true, force: true });

    await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);

    await expect(fs.access(source)).rejects.toThrow();
    await expect(fs.access(destination)).resolves.toBeUndefined();
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });

  it('reports the persisted phase when sourceRemoved cannot be saved', async () => {
    const source = path.join(root, 'old-store-source-phase-save-failure');
    const destination = path.join(root, 'new-store-source-phase-save-failure');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'data.bin'), 'source');
    await fs.cp(source, destination, { recursive: true });
    await initializeConfig(destination);

    const journal = await MigrationJournal.create(source, destination, false);
    const destinationStat = await fs.stat(destination);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    await journal.update('linksUpdated');
    const originalUpdate = MigrationJournal.prototype.update;
    const updateSpy = vi
      .spyOn(MigrationJournal.prototype, 'update')
      .mockImplementation(async function (phase) {
        if (phase === 'sourceRemoved') {
          (this as unknown as { data: { phase: string } }).data.phase = phase;
          throw new Error('journal save failed');
        }
        return originalUpdate.call(this, phase);
      });
    const debugSpy = vi.spyOn(logger, 'debug');

    try {
      await expect(recoverPendingMigrations(createRegistry())).rejects.toThrow(
        'journal save failed'
      );
    } finally {
      updateSpy.mockRestore();
    }

    await expect(fs.access(source)).rejects.toThrow();
    const [pending] = await MigrationJournal.listPending();
    expect(pending.getData().phase).toBe('linksUpdated');
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'persistedPhase=linksUpdated, attemptedPhase=sourceRemoved, persisted=false'
      )
    );
    debugSpy.mockRestore();

    await expect(recoverPendingMigrations(createRegistry())).resolves.toBe(1);
    await expect(MigrationJournal.listPending()).resolves.toEqual([]);
  });
});
