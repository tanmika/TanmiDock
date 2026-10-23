/**
 * 创建业务结果日志输出器。业务动作完成后，日志通道异常不得改变已经确认的文件或登记状态。
 */
import { getAppVersion } from './app-version.js';

export function createSafeResultLogger(
  scope: 'check' | 'space' | 'migrate' | 'registry' | 'store' | 'journal' | 'reset' | 'unlink' | 'repository-url'
): (log: () => void, context: string) => void {
  return (log, context): void => {
    try {
      log();
    } catch (logError) {
      try {
        console.error(
          `[${scope}] 业务结果日志输出失败: context=${context}, error=${(logError as Error).message} ` +
            `[td v${getAppVersion()}]`
        );
      } catch {
        // 后备日志不可用时仍保持已经确认的业务结果。
      }
    }
  };
}
