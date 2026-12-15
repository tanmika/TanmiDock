import { getSystemErrorName } from 'node:util';
import { debug } from './logger.js';

/** 两个非空目录必须在一次系统调用内交换，分两次重命名会使其他项目的软链接短暂失效。 */
export async function exchangeDirectories(target: string, peer: string): Promise<void> {
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`当前系统不支持原子目录交换，保留原目录: ${platform}, target=${target}`);
  }
  const operation = platform === 'darwin' ? 'renamex_np' : 'renameat2';
  debug(`[store-exchange] 开始交换: operation=${operation}, target=${target}, peer=${peer}`);
  try {
    const { default: koffi } = await import('koffi');
    const libc = koffi.load(null);
    // Darwin RENAME_SWAP 和 Linux RENAME_EXCHANGE 的标记值均为 2。
    const exchange = 2;
    const atFdcwd = -100;
    const result = platform === 'darwin'
      ? libc.func('int renamex_np(const char *, const char *, unsigned int)')(target, peer, exchange)
      : libc.func('int renameat2(int, const char *, int, const char *, unsigned int)')(
          atFdcwd, target, atFdcwd, peer, exchange
        );
    if (result !== 0) throw new Error(getSystemErrorName(-koffi.errno()));
  } catch (cause) {
    throw new Error(
      `原子目录交换失败: operation=${operation}, target=${target}, peer=${peer}, ` +
      `message=${(cause as Error).message}`, { cause }
    );
  }
  debug(`[store-exchange] 交换完成: operation=${operation}, target=${target}, peer=${peer}, result=0`);
}
