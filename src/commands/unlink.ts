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
import {
  UnlinkReleaseCoordinator,
  type UnlinkReleasePresentationEvent,
  type UnlinkReleaseResult,
} from '../core/unlink/release-coordinator.js';
import { shrinkHome } from '../core/platform.js';
import {
  info,
  warn,
  success,
  error,
  hint,
  blank,
  separator,
  debug,
  withStdoutLogsSuppressed,
} from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';

/**
 * 创建 unlink 命令
 */
export function createUnlinkCommand(): Command {
  return new Command('unlink')
    .description('取消项目的链接')
    .argument('[path]', '项目路径', '.')
    .option('--remove', '同时从 Store 删除无其他引用的库')
    .option('--release', '只删除项目中的 td 链接并注销引用，不复制内容')
    .option('--dry-run', '只显示 --release 将要执行的操作')
    .option('--json', '以 JSON 输出 --release 的计划或结果')
    .addHelpText(
      'after',
      `
将项目的符号链接还原为普通目录，取消与中央存储的关联。
库文件会保留在 Store 中供其他项目使用。

--release 不还原目录：删除项目中指向 Store 的链接和与 Store 一致的受管副本，
从登记表注销该项目的引用（变成无引用的库开始按 unused 策略计时）。
有本地修改或非 td 管理内容的依赖会保留并报告，之后执行 td link 可重新链接。

示例:
  td unlink                       取消当前项目的链接
  td unlink ~/MyProject           取消指定项目的链接
  td unlink --remove              取消链接并删除无引用的库
  td unlink --release             释放当前项目的链接，不复制内容
  td unlink --release --dry-run --json ~/MyProject  输出释放计划 (程序调用)`
    )
    .action(async (projectPath: string, options: UnlinkOptions) => {
      const runUnlinkCommand = async (): Promise<void> => {
        try {
          assertUnlinkOptions(options);
          await assertInitialized();
          if (options.release && options.dryRun) {
            await releaseProject(projectPath, options);
          } else if (options.release) {
            await withGlobalLock(() => releaseProject(projectPath, options));
          } else {
            await withGlobalLock(() => unlinkProject(projectPath, options));
          }
        } catch (err) {
          const failure = toCommandFailure(err);
          error(failure.message);
          debug(
            `[unlink] 命令入口失败: command=unlink, project=${path.resolve(projectPath)}, ` +
              `release=${options.release ?? false}, dryRun=${options.dryRun ?? false}, ` +
              `stage=${failure.exitCode === EXIT_CODES.NOT_INITIALIZED ? 'initialization' : 'command-execution'}, ` +
              `finalExitCode=${failure.exitCode}`
          );
          process.exitCode = failure.exitCode;
        }
      };

      if (options.json) {
        await withStdoutLogsSuppressed(runUnlinkCommand);
      } else {
        await runUnlinkCommand();
      }
    });
}

interface UnlinkOptions {
  remove?: boolean;
  release?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

function assertUnlinkOptions(options: UnlinkOptions): void {
  if (options.release && options.remove) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: '--release 不能与 --remove 同时使用；释放后可运行 td clean 清理无引用的库',
    });
  }
  if (!options.release && (options.dryRun || options.json)) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: '--dry-run 与 --json 只能与 --release 一起使用',
    });
  }
}

/**
 * 取消链接
 */
export async function unlinkProject(
  projectPath: string,
  options: Pick<UnlinkOptions, 'remove'>
): Promise<void> {
  try {
    await new UnlinkCoordinator().execute({
      projectPath,
      remove: options.remove ?? false,
      presentation: { present: presentUnlinkEvent },
    });
  } catch (err) {
    throw toCommandFailure(err);
  }
}

/**
 * 释放项目链接。非 dry-run 调用方必须持有全局锁。
 * 有依赖被保留时设置退出码 1，JSON 中 status 为 partial。
 */
export async function releaseProject(
  projectPath: string,
  options: Pick<UnlinkOptions, 'dryRun' | 'json'>
): Promise<UnlinkReleaseResult> {
  let result: UnlinkReleaseResult;
  try {
    result = await new UnlinkReleaseCoordinator().execute({
      projectPath,
      dryRun: options.dryRun ?? false,
      presentation: { present: presentReleaseEvent },
    });
  } catch (err) {
    throw toCommandFailure(err);
  }
  if (options.json) {
    console.log(JSON.stringify(buildReleaseJson(result), null, 2));
  } else {
    renderReleaseResult(result);
  }
  if (result.status === 'partial') process.exitCode = EXIT_CODES.GENERAL_ERROR;
  return result;
}

function toProjectRelative(projectRoot: string, target: string): string {
  return path.relative(projectRoot, target).split(path.sep).join('/');
}

/** 供 Grove 等程序读取的释放结果，字段含义见 docs/CLI.md。 */
export function buildReleaseJson(result: UnlinkReleaseResult): Record<string, unknown> {
  const { plan } = result;
  const relative = (target: string): string => toProjectRelative(plan.normalizedPath, target);
  const count = (action: string): number =>
    plan.dependencies.filter((item) => item.action === action).length;
  return {
    command: 'unlink --release',
    dryRun: result.status === 'planned',
    status: result.status,
    project: plan.normalizedPath,
    projectHash: plan.projectHash,
    projectRegistration: plan.registry.projectRegistration,
    summary: {
      dependencies: plan.dependencies.length,
      release: count('release'),
      missing: count('missing'),
      skip: count('skip'),
      removedPaths: plan.removalPaths.length,
      releasedStoreKeys: plan.registry.releasedStoreKeys.length,
      retainedStoreKeys: plan.registry.retainedStoreKeys.length,
      unreferencedStoreKeys: plan.registry.unreferencedStoreKeys.length,
    },
    removedPaths: plan.removalPaths.map(relative),
    dependencies: plan.dependencies.map((item) => ({
      libName: item.libName,
      commit: item.commit,
      platforms: item.platforms,
      path: relative(item.localPath),
      action: item.action,
      layout: item.layout,
      ...(item.reason ? { reason: item.reason } : {}),
      rebuildablePaths: item.rebuildablePaths.map(relative),
    })),
    storeReferences: {
      released: plan.registry.releasedStoreKeys,
      retained: plan.registry.retainedStoreKeys,
      unreferenced: plan.registry.unreferencedStoreKeys,
    },
  };
}

function presentReleaseEvent(event: UnlinkReleasePresentationEvent): void {
  info(`${event.dryRun ? '[dry-run] 释放链接预演' : '释放链接'}: ${shrinkHome(event.absolutePath)}`);
  if (event.normalizedPath !== event.absolutePath) {
    info(`注册路径: ${shrinkHome(event.normalizedPath)}`);
  }
  blank();
}

function renderReleaseResult(result: UnlinkReleaseResult): void {
  const { plan } = result;
  const dryRun = result.status === 'planned';
  const relative = (target: string): string => toProjectRelative(plan.normalizedPath, target);
  for (const item of plan.dependencies) {
    const label = `${item.libName} (${item.commit.slice(0, 7)})`;
    if (item.action === 'release') {
      success(`${label} - ${dryRun ? '将删除' : '已删除'} ${relative(item.localPath)}`);
    } else if (item.action === 'missing') {
      info(`${label} - 项目路径不存在，${dryRun ? '将' : '已'}注销引用`);
    } else {
      warn(`${label} - 已跳过: ${item.reason ?? '无法确认可重建'}`);
    }
  }

  blank();
  separator();
  const outcome = plan.registry;
  const summary =
    `删除 ${plan.removalPaths.length} 个路径，注销 ${outcome.releasedStoreKeys.length} 个 Store 引用` +
    `（${outcome.unreferencedStoreKeys.length} 个变为无引用）`;
  if (dryRun) info(`预计: ${summary}`);
  else success(`完成: ${summary}`);

  const skipped = plan.dependencies.filter((item) => item.action === 'skip').length;
  if (skipped > 0) {
    warn(
      `${skipped} 个依赖含本地修改或非 td 管理内容，已保留；项目登记与这些依赖的引用保持不变`
    );
  }
  if (dryRun) hint('移除 --dry-run 选项以执行释放');
  else hint('之后运行 td link 可重新链接该项目');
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
