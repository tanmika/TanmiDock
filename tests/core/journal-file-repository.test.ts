import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JournalFileError,
  JournalFileRepository,
  type JournalFileIdentity,
} from '../../src/core/journal-file-repository.js';
import * as logger from '../../src/utils/logger.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe('JournalFileRepository', () => {
  const roots: string[] = [];
  const repository = new JournalFileRepository();

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  async function createRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-journal-repository-'));
    roots.push(root);
    return root;
  }

  async function readInvalidIdentity(filePath: string): Promise<JournalFileIdentity> {
    const [entry] = await repository.list(path.dirname(filePath));
    try {
      await repository.readJson(entry);
    } catch (err) {
      if (err instanceof JournalFileError && err.fileIdentity) return err.fileIdentity;
      throw err;
    }
    throw new Error('预期日志解析失败');
  }

  it('缺失目录返回空列表，目录异常保留原始错误', async () => {
    const root = await createRoot();
    await expect(repository.list(path.join(root, 'missing'))).resolves.toEqual([]);

    const filePath = path.join(root, 'not-directory');
    await fs.writeFile(filePath, 'content');
    await expect(repository.list(filePath)).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('只枚举目录中的直接 JSON 文件并读取内容', async () => {
    const root = await createRoot();
    await fs.writeFile(path.join(root, 'one.json'), JSON.stringify({ value: 1 }));
    await fs.writeFile(path.join(root, 'ignored.txt'), '{}');
    await fs.mkdir(path.join(root, 'nested'));
    await fs.writeFile(path.join(root, 'nested', 'two.json'), '{}');

    const entries = await repository.list(root);

    expect(entries.map((entry) => entry.name)).toEqual(['one.json']);
    await expect(repository.readJson(entries[0])).resolves.toEqual({ value: 1 });
  });

  it('诊断日志输出异常不改变文件仓库操作结果', async () => {
    const root = await createRoot();
    const filePath = path.join(root, 'state.json');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(logger, 'debug').mockImplementation(() => {
      throw new Error('diagnostic output failed');
    });

    await expect(repository.writeJson(filePath, { revision: 1 })).resolves.toBeUndefined();
    const [entry] = await repository.list(root);
    await expect(repository.readJson(entry)).resolves.toEqual({ revision: 1 });
    await expect(repository.remove(filePath)).resolves.toBeUndefined();

    await expect(fs.access(filePath)).rejects.toThrow();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[journal] 业务结果日志输出失败')
    );
  });

  it.each(['symlink', 'directory'] as const)('拒绝把 %s 当作持久日志读取', async (kind) => {
    const root = await createRoot();
    const filePath = path.join(root, 'unsafe.json');
    if (kind === 'symlink') {
      const external = path.join(root, 'external.json');
      await fs.writeFile(external, '{}');
      await fs.symlink(external, filePath);
    } else {
      await fs.mkdir(filePath);
    }

    const entry = (await repository.list(root)).find(
      (candidate) => candidate.name === 'unsafe.json'
    )!;
    const result = repository.readJson(entry);

    await expect(result).rejects.toBeInstanceOf(JournalFileError);
    await expect(result).rejects.toMatchObject({ stage: 'location', filePath });
  });

  it('JSON 损坏时提供安全解析诊断、读取身份并保留原文件', async () => {
    const root = await createRoot();
    const filePath = path.join(root, 'broken.json');
    await fs.writeFile(filePath, '{"secret-token":');
    const [entry] = await repository.list(root);
    const debugSpy = vi.spyOn(logger, 'debug');

    let captured: JournalFileError | undefined;
    try {
      await repository.readJson(entry);
    } catch (err) {
      captured = err as JournalFileError;
    }

    expect(captured).toMatchObject({
      stage: 'parse',
      filePath,
      message: '持久日志 JSON 格式无效',
      fileIdentity: {
        size: Buffer.byteLength('{"secret-token":'),
      },
    });
    expect(captured?.fileIdentity?.device).toEqual(expect.any(Number));
    expect(captured?.fileIdentity?.inode).toEqual(expect.any(Number));
    expect(captured?.fileIdentity?.modifiedTimeMs).toEqual(expect.any(Number));
    expect(captured?.message).not.toContain('secret-token');
    expect(debugSpy.mock.calls.flat().join('\n')).not.toContain('secret-token');
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe('{"secret-token":');
  });

  it('零字节解析失败同时提供读取长度与普通文件大小', async () => {
    const root = await createRoot();
    const filePath = path.join(root, 'empty.json');
    await fs.writeFile(filePath, '');
    const [entry] = await repository.list(root);

    await expect(repository.readJson(entry)).rejects.toMatchObject({
      stage: 'parse',
      filePath,
      contentBytes: 0,
      fileSize: 0,
      fileIdentity: {
        size: 0,
      },
    });
  });

  it('只在文件身份与读取事实一致时移动日志', async () => {
    const root = await createRoot();
    const sourceDir = path.join(root, 'transactions');
    const targetDir = path.join(root, 'quarantine');
    const sourcePath = path.join(sourceDir, 'empty.json');
    const targetPath = path.join(targetDir, 'empty.json');
    await fs.mkdir(sourceDir);
    await fs.mkdir(targetDir);
    await fs.writeFile(sourcePath, '');
    const identity = await readInvalidIdentity(sourcePath);

    await repository.moveIfIdentityMatches(sourcePath, targetPath, identity);

    await expect(fs.access(sourcePath)).rejects.toThrow();
    await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe('');
  });

  it('允许同名备份已存在时使用带后缀的备份文件名', async () => {
    const root = await createRoot();
    const sourceDir = path.join(root, 'transactions');
    const targetDir = path.join(root, 'quarantine');
    const sourcePath = path.join(sourceDir, 'legacy.json');
    const targetPath = path.join(targetDir, 'legacy.json.bak.123-abcd');
    await fs.mkdir(sourceDir);
    await fs.mkdir(targetDir);
    await fs.writeFile(sourcePath, JSON.stringify({ legacy: true }));
    const stat = await fs.stat(sourcePath);
    const identity = {
      device: Number(stat.dev),
      inode: Number(stat.ino),
      size: Number(stat.size),
      modifiedTimeMs: Number(stat.mtimeMs),
    };

    await repository.moveIfIdentityMatches(sourcePath, targetPath, identity);

    await expect(fs.access(sourcePath)).rejects.toThrow();
    await expect(fs.readFile(targetPath, 'utf8')).resolves.toContain('legacy');
  });

  it('读取后文件被替换时保留当前文件并报告预期与实际身份', async () => {
    const root = await createRoot();
    const sourceDir = path.join(root, 'transactions');
    const targetDir = path.join(root, 'quarantine');
    const sourcePath = path.join(sourceDir, 'state.json');
    const targetPath = path.join(targetDir, 'state.json');
    await fs.mkdir(sourceDir);
    await fs.mkdir(targetDir);
    await fs.writeFile(sourcePath, '');
    const identity = await readInvalidIdentity(sourcePath);
    const replacement = path.join(root, 'replacement.json');
    await fs.writeFile(replacement, '{"status":"pending"}');
    await fs.rename(replacement, sourcePath);
    const debugSpy = vi.spyOn(logger, 'debug');

    await expect(
      repository.moveIfIdentityMatches(sourcePath, targetPath, identity)
    ).rejects.toMatchObject({
      stage: 'location',
      expectedIdentity: identity,
      actualIdentity: expect.objectContaining({ size: Buffer.byteLength('{"status":"pending"}') }),
    });

    await expect(fs.readFile(sourcePath, 'utf8')).resolves.toBe('{"status":"pending"}');
    await expect(fs.access(targetPath)).rejects.toThrow();
    const logs = debugSpy.mock.calls.flat().join('\n');
    expect(logs).toContain(`expected=device=${identity.device}`);
    expect(logs).toContain('actual=device=');
  });

  it('身份复核移动与源日志写入共用同一目录队列', async () => {
    const root = await createRoot();
    const sourceDir = path.join(root, 'transactions');
    const targetDir = path.join(root, 'quarantine');
    const sourcePath = path.join(sourceDir, 'state.json');
    const targetPath = path.join(targetDir, 'state.json');
    await fs.mkdir(sourceDir);
    await fs.mkdir(targetDir);
    await fs.writeFile(sourcePath, '');
    const identity = await readInvalidIdentity(sourcePath);
    const rename = fs.rename.bind(fs);
    const writeRenameStarted = deferred();
    const continueWriteRename = deferred();
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (source, target) => {
      writeRenameStarted.resolve();
      await continueWriteRename.promise;
      return rename(source, target);
    });

    const write = repository.writeJson(sourcePath, { status: 'pending' });
    await writeRenameStarted.promise;
    const move = repository.moveIfIdentityMatches(sourcePath, targetPath, identity);
    continueWriteRename.resolve();

    await write;
    await expect(move).rejects.toMatchObject({
      expectedIdentity: identity,
      actualIdentity: expect.objectContaining({ size: expect.any(Number) }),
    });
    await expect(fs.readFile(sourcePath, 'utf8').then(JSON.parse)).resolves.toEqual({
      status: 'pending',
    });
    await expect(fs.access(targetPath)).rejects.toThrow();
  });

  it('身份复核移动拒绝符号链接源和已存在目标', async () => {
    const root = await createRoot();
    const sourceDir = path.join(root, 'transactions');
    const targetDir = path.join(root, 'quarantine');
    const sourcePath = path.join(sourceDir, 'state.json');
    const targetPath = path.join(targetDir, 'state.json');
    await fs.mkdir(sourceDir);
    await fs.mkdir(targetDir);
    await fs.writeFile(sourcePath, '');
    const identity = await readInvalidIdentity(sourcePath);
    await fs.writeFile(targetPath, 'keep');

    await expect(
      repository.moveIfIdentityMatches(sourcePath, targetPath, identity)
    ).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(fs.readFile(sourcePath, 'utf8')).resolves.toBe('');
    await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe('keep');

    await fs.unlink(sourcePath);
    await fs.unlink(targetPath);
    const external = path.join(root, 'external.json');
    await fs.writeFile(external, '');
    await fs.symlink(external, sourcePath);
    await expect(
      repository.moveIfIdentityMatches(sourcePath, targetPath, identity)
    ).rejects.toMatchObject({ stage: 'location' });
    await expect(fs.lstat(sourcePath).then((stat) => stat.isSymbolicLink())).resolves.toBe(true);
  });

  it('同一绝对路径的并发写入按调用顺序串行完成', async () => {
    const root = await createRoot();
    const filePath = path.join(root, 'state.json');

    await Promise.all([
      repository.writeJson(filePath, { revision: 1 }),
      repository.writeJson(filePath, { revision: 2 }),
      repository.writeJson(filePath, { revision: 3 }),
    ]);

    await expect(fs.readFile(filePath, 'utf8').then(JSON.parse)).resolves.toEqual({ revision: 3 });
    expect((await fs.readdir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('原子写入失败后释放同一路径的写入队列', async () => {
    const root = await createRoot();
    const blockedParent = path.join(root, 'blocked');
    const filePath = path.join(blockedParent, 'state.json');
    await fs.writeFile(blockedParent, 'not-a-directory');

    await expect(repository.writeJson(filePath, { revision: 1 })).rejects.toMatchObject({
      code: 'ENOTDIR',
    });

    await fs.unlink(blockedParent);
    await fs.mkdir(blockedParent);
    await repository.writeJson(filePath, { revision: 2 });
    await expect(fs.readFile(filePath, 'utf8').then(JSON.parse)).resolves.toEqual({ revision: 2 });
  });

  it('原子替换失败时保留已有文件内容', async () => {
    const root = await createRoot();
    const filePath = path.join(root, 'state.json');
    await repository.writeJson(filePath, { revision: 1 });
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(
      Object.assign(new Error('rename failed'), { code: 'EIO' })
    );

    await expect(repository.writeJson(filePath, { revision: 2 })).rejects.toMatchObject({
      code: 'EIO',
    });

    await expect(fs.readFile(filePath, 'utf8').then(JSON.parse)).resolves.toEqual({ revision: 1 });
    expect((await fs.readdir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('同一路径按调用顺序执行写入后删除与删除后写入', async () => {
    const root = await createRoot();
    const filePath = path.join(root, 'state.json');

    await Promise.all([
      repository.writeJson(filePath, { revision: 1 }),
      repository.remove(filePath),
    ]);
    await expect(fs.access(filePath)).rejects.toThrow();

    await repository.writeJson(filePath, { revision: 2 });
    await Promise.all([
      repository.remove(filePath),
      repository.writeJson(filePath, { revision: 3 }),
    ]);
    await expect(fs.readFile(filePath, 'utf8').then(JSON.parse)).resolves.toEqual({ revision: 3 });
  });

  it('同目录先删除 A 并清理目录，再写入 B', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const fileA = path.join(journalDir, 'a.json');
    const fileB = path.join(journalDir, 'b.json');
    await repository.writeJson(fileA, { file: 'a' });
    const unlink = fs.unlink.bind(fs);
    const unlinkStarted = deferred();
    const continueUnlink = deferred();
    vi.spyOn(fs, 'unlink').mockImplementationOnce(async (target) => {
      unlinkStarted.resolve();
      await continueUnlink.promise;
      return unlink(target);
    });
    const renameSpy = vi.spyOn(fs, 'rename');

    const removeA = repository.remove(fileA, { removeEmptyDirectory: true });
    await unlinkStarted.promise;
    const writeB = repository.writeJson(fileB, { file: 'b' });
    await Promise.resolve();
    const renameCallsBeforeDeleteFinished = renameSpy.mock.calls.length;

    continueUnlink.resolve();
    await Promise.all([removeA, writeB]);
    expect(renameCallsBeforeDeleteFinished).toBe(0);
    await expect(fs.access(fileA)).rejects.toThrow();
    await expect(fs.readFile(fileB, 'utf8').then(JSON.parse)).resolves.toEqual({ file: 'b' });
  });

  it('同目录先写入 B，再删除 A 并检查空目录', async () => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const fileA = path.join(journalDir, 'a.json');
    const fileB = path.join(journalDir, 'b.json');
    await repository.writeJson(fileA, { file: 'a' });
    const rename = fs.rename.bind(fs);
    const renameStarted = deferred();
    const continueRename = deferred();
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (source, target) => {
      renameStarted.resolve();
      await continueRename.promise;
      return rename(source, target);
    });
    const unlinkSpy = vi.spyOn(fs, 'unlink');

    const writeB = repository.writeJson(fileB, { file: 'b' });
    await renameStarted.promise;
    const removeA = repository.remove(fileA, { removeEmptyDirectory: true });
    await Promise.resolve();
    const unlinkCallsBeforeWriteFinished = unlinkSpy.mock.calls.length;

    continueRename.resolve();
    await Promise.all([writeB, removeA]);
    expect(unlinkCallsBeforeWriteFinished).toBe(0);
    await expect(fs.access(fileA)).rejects.toThrow();
    await expect(fs.readFile(fileB, 'utf8').then(JSON.parse)).resolves.toEqual({ file: 'b' });
    await expect(fs.access(journalDir)).resolves.toBeUndefined();
  });

  it('不同日志目录的文件变更互不等待', async () => {
    const root = await createRoot();
    const fileA = path.join(root, 'journals-a', 'a.json');
    const fileB = path.join(root, 'journals-b', 'b.json');
    const rename = fs.rename.bind(fs);
    const firstRenameStarted = deferred();
    const secondRenameStarted = deferred();
    const continueFirstRename = deferred();
    let renameCalls = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      renameCalls++;
      if (renameCalls === 1) {
        firstRenameStarted.resolve();
        await continueFirstRename.promise;
      } else {
        secondRenameStarted.resolve();
      }
      return rename(source, target);
    });

    const writeA = repository.writeJson(fileA, { file: 'a' });
    await firstRenameStarted.promise;
    const writeB = repository.writeJson(fileB, { file: 'b' });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const secondStartedWithoutRelease = await Promise.race([
      secondRenameStarted.promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timeout = setTimeout(() => resolve(false), 500);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    continueFirstRename.resolve();
    await Promise.all([writeA, writeB]);

    expect(secondStartedWithoutRelease).toBe(true);
    await expect(fs.readFile(fileA, 'utf8').then(JSON.parse)).resolves.toEqual({ file: 'a' });
    await expect(fs.readFile(fileB, 'utf8').then(JSON.parse)).resolves.toEqual({ file: 'b' });
  });

  it.each([
    ['EACCES', 'permission denied'],
    ['ENOTDIR', 'not a directory'],
  ])('空目录检查发生 %s 时记录失败并保持删除成功', async (code, message) => {
    const root = await createRoot();
    const journalDir = path.join(root, 'journals');
    const filePath = path.join(journalDir, 'state.json');
    await repository.writeJson(filePath, { revision: 1 });
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(Object.assign(new Error(message), { code }));
    const debugSpy = vi.spyOn(logger, 'debug');

    await expect(
      repository.remove(filePath, { removeEmptyDirectory: true })
    ).resolves.toBeUndefined();

    await expect(fs.access(filePath)).rejects.toThrow();
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('cleanupState=failed'));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(`code=${code}`));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(`message=${message}`));
  });

  it('拒绝覆盖符号链接，并支持幂等删除和可选空目录清理', async () => {
    const root = await createRoot();
    const external = path.join(root, 'external.json');
    const journalDir = path.join(root, 'journals');
    const linkedPath = path.join(journalDir, 'linked.json');
    await fs.mkdir(journalDir);
    await fs.writeFile(external, JSON.stringify({ keep: true }));
    await fs.symlink(external, linkedPath);

    await expect(repository.writeJson(linkedPath, { keep: false })).rejects.toThrow(
      '持久日志必须是普通文件'
    );
    await expect(fs.readFile(external, 'utf8').then(JSON.parse)).resolves.toEqual({ keep: true });

    await fs.unlink(linkedPath);
    await repository.writeJson(linkedPath, { value: 1 });
    await fs.writeFile(path.join(journalDir, 'keep.txt'), 'keep');
    await repository.remove(linkedPath, { removeEmptyDirectory: true });
    await expect(fs.access(journalDir)).resolves.toBeUndefined();
    await fs.unlink(path.join(journalDir, 'keep.txt'));
    await repository.remove(linkedPath, { removeEmptyDirectory: true });
    await expect(fs.access(journalDir)).rejects.toThrow();
  });
});
