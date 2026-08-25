import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MigrationJournal } from '../../src/core/space/migration-journal.js';
import * as logger from '../../src/utils/logger.js';

const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-migration-journal-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function journalFile(journalDir: string): Promise<string> {
  const files = (await fs.readdir(journalDir)).filter((file) => file.endsWith('.json'));
  expect(files).toHaveLength(1);
  return path.join(journalDir, files[0]);
}

async function advanceToPromoting(journal: MigrationJournal): Promise<void> {
  await journal.update('copying');
  await journal.update('copied');
  await journal.update('promoting');
}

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
    await expect(fs.access(journalDir)).rejects.toThrow();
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

    await advanceToPromoting(journal);
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);

    const [pending] = await MigrationJournal.listPending(journalDir);
    expect(pending.getData()).toMatchObject({
      phase: 'promoted',
      destinationDevice: destinationStat.dev,
      destinationInode: destinationStat.ino,
    });
  });

  it('只将缺失目录视为无待恢复日志', async () => {
    const root = await createRoot();
    const missingDir = path.join(root, 'missing');
    await expect(MigrationJournal.listPending(missingDir)).resolves.toEqual([]);

    const notDirectory = path.join(root, 'not-directory');
    await fs.writeFile(notDirectory, 'content');
    const errorSpy = vi.spyOn(logger, 'error');

    await expect(MigrationJournal.listPending(notDirectory)).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('stage=list'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('code=ENOTDIR'));
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('action=stop-before-migration-recovery')
    );
  });

  it('目录权限错误记录结构化诊断并保留原始异常', async () => {
    const root = await createRoot();
    const failure = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(logger, 'error');

    const thrown = await MigrationJournal.listPending(path.join(root, 'journals')).catch(
      (err: unknown) => err
    );

    expect(thrown).toBe(failure);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('code=EACCES'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('state=blocked'));
  });

  it('文件名与迁移编号不一致时保留日志并停止恢复', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    await MigrationJournal.create(source, path.join(root, 'destination'), true, journalDir);
    const originalFile = await journalFile(journalDir);
    const mismatchedFile = path.join(journalDir, '0000000000000000.json');
    await fs.rename(originalFile, mismatchedFile);

    await expect(MigrationJournal.listPending(journalDir)).rejects.toThrow('file-name-id');
    await expect(fs.access(mismatchedFile)).resolves.toBeUndefined();
  });

  it('读取旧版相对暂存路径并归一化为目标旁的绝对路径', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    const destination = path.join(root, 'relative-parent', 'destination');
    await fs.mkdir(source);
    await MigrationJournal.create(source, destination, true, journalDir);
    const filePath = await journalFile(journalDir);
    const data = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
    const absoluteStagingPath = data.stagingPath as string;
    data.stagingPath = path.join('relative-parent', path.basename(absoluteStagingPath));
    await fs.writeFile(filePath, JSON.stringify(data));

    const [pending] = await MigrationJournal.listPending(journalDir);

    expect(pending.getData().stagingPath).toBe(absoluteStagingPath);
  });

  it('拒绝错位的旧版相对暂存路径并报告具体失败项', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    await MigrationJournal.create(source, path.join(root, 'destination'), true, journalDir);
    const filePath = await journalFile(journalDir);
    const data = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
    data.stagingPath = path.join('other-parent', path.basename(data.stagingPath as string));
    await fs.writeFile(filePath, JSON.stringify(data));
    const errorSpy = vi.spyOn(logger, 'error');

    await expect(MigrationJournal.listPending(journalDir)).rejects.toThrow('staging-path');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('failures=staging-path'));
  });

  it('读取旧版包含父级跳转且从当前工作目录可严格解析的暂存路径', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    const destination = path.join(root, 'destination');
    await fs.mkdir(source);
    await MigrationJournal.create(source, destination, true, journalDir);
    const filePath = await journalFile(journalDir);
    const data = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
    const absoluteStagingPath = data.stagingPath as string;
    const relativeStagingPath = path.relative(process.cwd(), absoluteStagingPath);
    expect(relativeStagingPath.split(path.sep)).toContain('..');
    data.stagingPath = relativeStagingPath;
    await fs.writeFile(filePath, JSON.stringify(data));

    const [pending] = await MigrationJournal.listPending(journalDir);

    expect(pending.getData().stagingPath).toBe(absoluteStagingPath);
  });

  it('拒绝无法从当前工作目录解析到预期位置的父级跳转暂存路径', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    await MigrationJournal.create(source, path.join(root, 'destination'), true, journalDir);
    const filePath = await journalFile(journalDir);
    const data = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
    data.stagingPath = path.join('..', path.basename(data.stagingPath as string));
    await fs.writeFile(filePath, JSON.stringify(data));

    await expect(MigrationJournal.listPending(journalDir)).rejects.toThrow('staging-path');
  });

  it('前置字段无效时只报告字段自身错误，不生成关系错误', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    await MigrationJournal.create(source, path.join(root, 'destination'), true, journalDir);
    const filePath = await journalFile(journalDir);
    const data = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
    data.id = 'invalid';
    data.phase = 'invalid';
    data.keepOld = 'invalid';
    data.destinationDevice = 1;
    data.destinationInode = 2;
    await fs.writeFile(filePath, JSON.stringify(data));

    const thrown = await MigrationJournal.listPending(journalDir).catch((error: unknown) => error);
    expect((thrown as Error).message).toContain('失败项: id,source-policy,phase');
    expect((thrown as Error).message).not.toContain('file-name-id');
    expect((thrown as Error).message).not.toContain('destination-identity');
  });

  it.each(['symlink', 'directory'] as const)(
    '将单个 JSON %s 识别为损坏日志并保留现场',
    async (kind) => {
      const root = await createRoot();
      const journalDir = path.join(root, 'journals');
      const unsafePath = path.join(journalDir, '0000000000000000.json');
      await fs.mkdir(journalDir);
      if (kind === 'symlink') {
        const externalPath = path.join(root, 'external.json');
        await fs.writeFile(externalPath, '{}');
        await fs.symlink(externalPath, unsafePath);
      } else {
        await fs.mkdir(unsafePath);
      }

      await expect(MigrationJournal.listPending(journalDir)).rejects.toThrow('迁移日志损坏');
      const stat = await fs.lstat(unsafePath);
      expect(kind === 'symlink' ? stat.isSymbolicLink() : stat.isDirectory()).toBe(true);
    }
  );

  it('原子保存失败时保持内存与旧文件阶段', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    const journal = await MigrationJournal.create(
      source,
      path.join(root, 'destination'),
      true,
      journalDir
    );
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'));

    await expect(journal.update('copying')).rejects.toThrow('rename failed');

    expect(journal.getData().phase).toBe('prepared');
    expect((await MigrationJournal.listPending(journalDir))[0].getData().phase).toBe('prepared');
  });

  it('按创建时间排序待恢复迁移', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const firstSource = path.join(root, 'first-source');
    const secondSource = path.join(root, 'second-source');
    await fs.mkdir(firstSource);
    await fs.mkdir(secondSource);
    const first = await MigrationJournal.create(
      firstSource,
      path.join(root, 'first-destination'),
      true,
      journalDir
    );
    const second = await MigrationJournal.create(
      secondSource,
      path.join(root, 'second-destination'),
      true,
      journalDir
    );
    const files = await fs.readdir(journalDir);
    for (const file of files) {
      const filePath = path.join(journalDir, file);
      const data = JSON.parse(await fs.readFile(filePath, 'utf8')) as {
        id: string;
        createdAt: number;
      };
      data.createdAt = data.id === first.getData().id ? 20 : 10;
      await fs.writeFile(filePath, JSON.stringify(data));
    }

    const pending = await MigrationJournal.listPending(journalDir);

    expect(pending.map((journal) => journal.getData().id)).toEqual([
      second.getData().id,
      first.getData().id,
    ]);
  });

  it('拒绝跳过必要阶段和缺失目标身份的恢复快照', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    const journal = await MigrationJournal.create(
      source,
      path.join(root, 'destination'),
      true,
      journalDir
    );
    await expect(journal.update('copied')).rejects.toThrow('prepared -> copied');

    const filePath = await journalFile(journalDir);
    const data = JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
    data.phase = 'promoted';
    await fs.writeFile(filePath, JSON.stringify(data));

    await expect(MigrationJournal.listPending(journalDir)).rejects.toThrow('迁移日志格式无效');
  });

  it('系统时钟回拨不阻止合法阶段更新', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    const journal = await MigrationJournal.create(
      source,
      path.join(root, 'destination'),
      true,
      journalDir
    );
    const createdAt = journal.getData().createdAt;
    vi.spyOn(Date, 'now').mockReturnValue(Math.max(0, createdAt - 1));

    await journal.update('copying');

    expect(journal.getData()).toMatchObject({ phase: 'copying', updatedAt: createdAt - 1 });
    expect((await MigrationJournal.listPending(journalDir))[0].getData().phase).toBe('copying');
  });
});
