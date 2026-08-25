/**
 * unlink 命令 - 取消链接
 */
import path from 'path';
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import {
  UnlinkCoordinator,
  type UnlinkPresentationEvent,
} from '../core/unlink/coordinator.js';
import { shrinkHome } from '../core/platform.js';
import { info, warn, success, error, hint, blank, separator, debug } from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';

/**
 * 创建 unlink 命令
 */
export function createUnlinkCommand(): Command {
  return new Command('unlink')
    .description('取消项目的链接')
    .argument('[path]', '项目路径', '.')
    .option('--remove', '同时从 Store 删除无其他引用的库')
    .addHelpText(
      'after',
      `
将项目的符号链接还原为普通目录，取消与中央存储的关联。
库文件会保留在 Store 中供其他项目使用。

示例:
  td unlink                取消当前项目的链接
  td unlink ~/MyProject    取消指定项目的链接
  td unlink --remove       取消链接并删除无引用的库`
    )
    .action(async (projectPath: string, options) => {
      try {
        await assertInitialized();
        await withGlobalLock(() => unlinkProject(projectPath, options));
      } catch (err) {
        const failure = toCommandFailure(err);
        error(failure.message);
        debug(
          `[unlink] 命令入口失败: command=unlink, project=${path.resolve(projectPath)}, ` +
            `stage=${failure.exitCode === EXIT_CODES.NOT_INITIALIZED ? 'initialization' : 'command-execution'}, ` +
            `finalExitCode=${failure.exitCode}`
        );
        process.exitCode = failure.exitCode;
      }
    });
}

interface UnlinkOptions {
  remove: boolean;
}

/**
 * 取消链接
 */
export async function unlinkProject(
  projectPath: string,
  options: UnlinkOptions
): Promise<void> {
  try {
    await new UnlinkCoordinator().execute({
      projectPath,
      remove: options.remove,
      presentation: { present: presentUnlinkEvent },
    });
  } catch (err) {
    throw toCommandFailure(err);
  }
}

function presentUnlinkEvent(event: UnlinkPresentationEvent): void {
  switch (event.type) {
    case 'project':
      info(`取消链接: ${shrinkHome(event.absolutePath)}`);
      if (event.normalizedPath !== event.absolutePath) {
        info(`注册路径: ${shrinkHome(event.normalizedPath)}`);
      }
      blank();
      return;
    case 'dependency-restored':
      success(`${event.libName} (${event.commit.slice(0, 7)}) - 已还原`);
      return;
    case 'materialization-released':
      info(`${event.libName} (${event.commit.slice(0, 7)}) - 项目副本已解除管理`);
      return;
    case 'cleanup-warning':
      warn(`[space] ${event.message}`);
      return;
    case 'store-removed':
      hint(`${event.libName} (${event.commit.slice(0, 7)}) - 已从 Store 删除`);
      return;
    case 'completed':
      blank();
      separator();
      success(`完成: 还原 ${event.restored} 个链接`);
      if (event.removeRequested && event.removed > 0) {
        info(`从 Store 删除 ${event.removed} 个库`);
      }
  }
}

export default createUnlinkCommand;
