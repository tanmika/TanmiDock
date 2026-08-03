import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { StoreImportJournal } from '../../src/core/store-import-journal.js';
import { StoreReplacementJournal } from '../../src/core/store-replacement-journal.js';
import * as logger from '../../src/utils/logger.js';

describe('Store recovery journal observability', () => {
  const roots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) =>
      fs.rm(root, { recursive: true, force: true })
    ));
  });

  async function createRoot(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-store-journal-'));
    roots.push(root);
    return root;
  }

  it.each([
    ['导入', StoreImportJournal.inspectPending.bind(StoreImportJournal), 'store-import-journal'],
    ['替换', StoreReplacementJournal.inspect.bind(StoreReplacementJournal), 'store-replacement-journal'],
  ])('%s日志解析失败时记录文件、阶段和异常消息', async (_name, inspect, category) => {
    const root = await createRoot();
    const filePath = path.join(root, 'broken.json');
    await fs.writeFile(filePath, '{"version":', 'utf8');
    const errorSpy = vi.spyOn(logger, 'error');

    const result = await inspect(root);

    expect(result.corruptedFiles).toEqual([filePath]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`[${category}]`));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`file=${filePath}`));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('stage=parse'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('message='));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('action=keep-file-and-stop-recovery'));
  });

  it.each([
    ['导入', StoreImportJournal.inspectPending.bind(StoreImportJournal), 'store-import-journal'],
    ['替换', StoreReplacementJournal.inspect.bind(StoreReplacementJournal), 'store-replacement-journal'],
  ])('%s日志目录访问异常时停止恢复并保留原始错误', async (_name, inspect, category) => {
    const root = await createRoot();
    const filePath = path.join(root, 'not-a-directory');
    await fs.writeFile(filePath, 'content', 'utf8');
    const errorSpy = vi.spyOn(logger, 'error');

    await expect(inspect(filePath)).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`[${category}]`));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`journalDir=${filePath}`));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('stage=list'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('code=ENOTDIR'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('action=stop-before-recovery'));
  });
});
