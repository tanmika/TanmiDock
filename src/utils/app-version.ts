import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const packageInfo = require('../../package.json') as { version: string };

/** 返回当前 tanmi-dock 软件包版本，供用户可见日志标识运行版本。 */
export function getAppVersion(): string {
  return packageInfo.version;
}

/** 给错误正文增加软件版本，便于脱离命令上下文保存日志后仍能定位版本。 */
export function formatVersionedError(message: string): string {
  return `[td v${getAppVersion()}] ${message}`;
}
