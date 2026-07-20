import fs from 'fs/promises';
import path from 'path';

/**
 * 将文本写入同目录临时文件，刷新文件内容后通过 rename 原子替换目标。
 * 目录刷新在不支持该操作的平台上允许失败，目标文件内容仍保持原子替换。
 */
export async function writeTextFileAtomic(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(tempPath, 'w');
    await handle.writeFile(content, 'utf-8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tempPath, filePath);

    try {
      const directoryHandle = await fs.open(path.dirname(filePath), 'r');
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    } catch {
      // Windows 等环境可能不允许打开目录句柄；文件本身已经完成原子替换。
    }
  } catch (err) {
    await handle?.close().catch(() => {});
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}
