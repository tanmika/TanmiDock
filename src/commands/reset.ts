/**
 * reset 命令 - 重置错误的库缓存与元数据
 */
import path from 'path';
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import {
  ResetCoordinator,
  type ResetConfirmationRequest,
  type ResetPresentationEvent,
} from '../core/reset/coordinator.js';
import { shrinkHome } from '../core/platform.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { confirmAction, PROMPT_CANCELLED } from '../utils/prompt.js';
import { info, warn, success, error, blank, separator, debug } from '../utils/logger.js';
import { EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';

interface ResetOptions {
  global?: boolean;
  yes?: boolean;
}

export function createResetCommand(): Command {
  return new Command('reset')
    .description('重置指定库的缓存与元数据，便于重新干净拉取')
    .argument('<lib>', '库名')
    .argument('[commit]', '指定 commit')
    .option('-g, --global', '重置该库所有 commit')
    .option('-y, --yes', '跳过确认提示')
    .addHelpText(
      'after',
      `
示例:
  td reset librocksdb
  td reset librocksdb 174b25b12221de748fbb96c6aca6db6584fd482e
  td reset librocksdb -g

说明:
  td reset <lib>       仅可在项目目录下使用，重置当前项目命中的该库 commit
  td reset <lib> <commit>  全局重置该库指定 commit
  td reset <lib> -g    全局重置该库所有 commit`
    )
    .action(async (libName: string, commit: string | undefined, options: ResetOptions) => {
      try {
        await assertInitialized();
        await withGlobalLock(() => resetLibrary(libName, commit, options, process.cwd()));
      } catch (err) {
        const failure = toCommandFailure(err);
        error(failure.message);
        debug(
          `[reset] 命令入口失败: command=reset, project=${path.resolve(process.cwd())}, ` +
            `stage=${failure.exitCode === EXIT_CODES.NOT_INITIALIZED ? 'initialization' : 'command-execution'}, ` +
            `finalExitCode=${failure.exitCode}`
        );
        process.exitCode = failure.exitCode;
      }
    });
}

export async function resetLibrary(
  libName: string,
  commit: string | undefined,
  options: ResetOptions,
  currentPath: string
): Promise<void> {
  await new ResetCoordinator().execute({
    libName,
    ...(commit ? { commit } : {}),
    global: options.global,
    currentPath,
    interaction: {
      confirm: (request) => confirmReset(request, options.yes ?? false),
    },
    presentation: {
      present: presentResetEvent,
    },
  });
}

async function confirmReset(
  request: ResetConfirmationRequest,
  autoYes: boolean
): Promise<boolean> {
  if (autoYes) return true;

  const message = request.affectedProjectCount === 0
    ? '确认重置目标缓存与元数据?'
    : `确认重置 ${request.affectedProjectCount} 个项目引用涉及的缓存与元数据?`;
  const confirmed = await confirmAction(message, false);
  return confirmed !== PROMPT_CANCELLED && confirmed;
}

function presentResetEvent(event: ResetPresentationEvent): void {
  switch (event.type) {
    case 'summary':
      if (event.projectRoot) info(`项目范围重置: ${shrinkHome(event.projectRoot)}`);
      else info('全局范围重置');
      info(
        `目标 commit: ${event.targets
          .map((target) => `${target.libName}@${target.commit.slice(0, 8)}`)
          .join(', ')}`
      );
      if (event.affectedProjects.length > 0) {
        blank();
        info('受影响项目:');
        for (const project of event.affectedProjects) {
          const dependencies = project.dependencies
            .map((dependency) => `${dependency.libName}@${dependency.commit.slice(0, 8)}`)
            .join(', ');
          info(`  - ${shrinkHome(project.path)} -> ${dependencies}`);
        }
      }
      return;
    case 'cleanup-warning':
      warn(`[space] ${event.message}`);
      return;
    case 'project-path-removal':
      info(
        event.kind === 'general-copy'
          ? `清理 General 项目副本: ${shrinkHome(event.localPath)}`
          : event.kind === 'platform-container'
            ? `清理项目平台目录: ${shrinkHome(event.localPath)}`
            : `清理项目链接: ${shrinkHome(event.localPath)}`
      );
      return;
    case 'cancelled':
      info('已取消 reset');
      return;
    case 'completed':
      blank();
      separator();
      success(`完成: 已重置 ${event.targetCount} 个 commit`);
  }
}

export default createResetCommand;
