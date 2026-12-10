/**
 * link 命令 - 链接项目依赖
 */
import path from 'path';
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import { getPlatformHelpText } from '../core/platform.js';
import { getDirSize } from '../utils/fs-utils.js';
import { DownloadMonitor, MultiBarManager, ProgressTracker } from '../utils/progress.js';
import { debug, error } from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import type {
  LinkScopeParallelProgress,
  LinkScopeProgressFactory,
} from '../core/link/types.js';
import {
  LinkCoordinator,
  LinkCoordinatorError,
} from '../core/link/coordinator.js';
import { LinkRegistryRecoveryPresentation } from './link-registry-recovery-presentation.js';
import {
  defaultLinkPresentation,
  defaultLinkScopeCoordinatorPresentation,
} from './link-presentation.js';
import { defaultLinkScopePresentation } from './link-scope-presentation.js';
import { defaultLinkPostCommitPresentation } from './link-post-commit-presentation.js';
import { defaultLinkCoordinatorPresentation } from './link-coordinator-presentation.js';

// 核心层只持有进度端口；命令层在创建时保留具体终端实现，供下载监视器复用。
const parallelProgressManagers = new WeakMap<LinkScopeParallelProgress, MultiBarManager>();

const defaultLinkScopeProgress: LinkScopeProgressFactory = {
  createImportProgress: (options) => new ProgressTracker(options),
  createDownloadProgress: (options) => new DownloadMonitor({
    name: options.name,
    estimatedSize: options.estimatedSize,
    getDirSize,
    manager: options.manager
      ? parallelProgressManagers.get(options.manager)
      : undefined,
  }),
  createParallelProgress: (enabled) => {
    if (!enabled) return null;
    const manager = new MultiBarManager();
    parallelProgressManagers.set(manager, manager);
    return manager;
  },
};

/**
 * 创建 link 命令
 */
export function createLinkCommand(): Command {
  return new Command('link')
    .description('链接项目依赖到中央存储')
    .argument('[path]', '项目路径', '.')
    .option('-p, --platform <platforms...>', '指定平台 (mac/ios/android/win/linux/wasm/ohos，可多选)')
    .option('-y, --yes', '跳过确认提示')
    .option('--no-download', '不自动下载缺失库')
    .option('--dry-run', '只显示将要执行的操作')
    .option('--config <names...>', '指定可选配置名称 (如 inner，可多选)')
    .option('--skip-action, --skip_action, -sa <names...>', '按 action.name 跳过指定嵌套 action')
    .option('--no-submodules', '不检测 git submodule 依赖')
    .option('--soft <libs...>', 'General 依赖改用符号链接 (库名可多选或逗号分隔，all 表示全部)')
    .option('--hard <libs...>', 'General 依赖改用实体副本 (库名可多选或逗号分隔，all 表示全部)')
    .option('--force', 'General 依赖目录有本地修改时，备份到 ~/.tanmi-dock/backups 后覆盖')
    .option('--only <libs...>', '只处理指定的库及其嵌套依赖 (库名可多选或逗号分隔)，其他库保持不变')
    .addHelpText(
      'after',
      `${getPlatformHelpText()}

示例:
  td link                       链接当前目录项目
  td link ~/MyProject           链接指定路径项目
  td link -p mac                只链接 macOS 平台
  td link -p mac android        链接多个平台
  td link --dry-run             预览操作，不实际执行
  td link -y                    跳过确认，自动执行
  td link --config inner          使用 codepac-dep-inner.json
  td link --skip-action prepareNested       跳过指定 action.name
  td link --no-submodules       跳过 git submodule 检测
  td link --soft libnvapi libQtAV  指定 General 依赖改用符号链接
  td link --soft all            全部 General 依赖改用符号链接
  td link --hard libnvapi       指定 General 依赖改回实体副本
  td link --soft all --force    有本地修改时备份后覆盖
  td link --only libPixCook     只检查、下载、链接 libPixCook（含其嵌套依赖）
  td link -y -p ios --only libA,libB   非交互地只处理两个库

General 依赖形态:
  未指定 --soft/--hard 时，已是正确符号链接或实体副本的保持不变，新建的使用实体副本

--only:
  只接受配置中直接声明的库名；嵌套依赖随所在父库一起处理，不能单独指定。
  其他库的链接、本地内容与登记保持不变。
  项目 .cache 中的 CodePac 配置快照只在其余依赖也都已按声明链接时更新；
  否则保持旧快照并提示执行完整的 td link`
    )
    .action(async (projectPath: string, options) => {
      try {
        await assertInitialized();
        if (options.dryRun) await linkProject(projectPath, options);
        else await withGlobalLock(() => linkProject(projectPath, options));
      } catch (err) {
        const failure = toCommandFailure(err);
        error(failure.message);
        debug(
          `[link] 命令入口失败: command=link, project=${path.resolve(projectPath)}, ` +
            `stage=${failure.exitCode === EXIT_CODES.NOT_INITIALIZED ? 'initialization' : 'command-execution'}, ` +
            `finalExitCode=${failure.exitCode}`
        );
        process.exitCode = failure.exitCode;
      }
    });
}

interface LinkOptions {
  platform?: string[];
  yes: boolean;
  download: boolean;
  dryRun: boolean;
  config?: string[];
  skipAction?: string[];
  submodules: boolean; // commander --no-xxx 自动为 boolean，默认 true
  soft?: string[];
  hard?: string[];
  force?: boolean;
  only?: string[];
}

/**
 * 执行链接操作。命令层负责终端、进度和全局能力适配，完整业务顺序由总协调器拥有。
 */
export async function linkProject(projectPath: string, options: LinkOptions): Promise<void> {
  const requestId = `link:${path.resolve(projectPath)}:${Date.now()}`;
  debug(
    `[link] 命令执行开始: requestId=${requestId}, command=link, inputProject=${projectPath}, ` +
      `resolvedInput=${path.resolve(projectPath)}, platforms=${options.platform?.join(',') ?? 'interactive'}, ` +
      `configs=${options.config?.join(',') ?? 'interactive'}, download=${options.download !== false}, ` +
      `dryRun=${options.dryRun === true}, yes=${options.yes === true}, ` +
      `submodules=${options.submodules !== false}, skipActions=${options.skipAction?.join(',') ?? 'none'}, ` +
      `soft=${options.soft?.join(',') ?? 'none'}, hard=${options.hard?.join(',') ?? 'none'}, ` +
      `force=${options.force === true}, only=${options.only?.join(',') ?? 'all'}`
  );
  try {
    const result = await new LinkCoordinator().execute({
      requestId,
      projectPath,
      options: {
        platform: options.platform,
        yes: options.yes === true,
        download: options.download !== false,
        dryRun: options.dryRun === true,
        config: options.config,
        skipAction: options.skipAction,
        submodules: options.submodules !== false,
        interactive: process.stdout.isTTY === true,
        soft: options.soft,
        hard: options.hard,
        force: options.force === true,
        only: options.only,
      },
      interaction: defaultLinkPresentation,
      presentation: defaultLinkCoordinatorPresentation,
      scopeCoordinatorPresentation: defaultLinkScopeCoordinatorPresentation,
      scopePresentation: defaultLinkScopePresentation,
      scopeProgress: defaultLinkScopeProgress,
      postCommitPresentation: defaultLinkPostCommitPresentation,
      createRegistryRecoveryPresentation: (transactionId) =>
        new LinkRegistryRecoveryPresentation(transactionId),
      checkForUpdates: async () => {
        const { checkForUpdates } = await import('../utils/update-check.js');
        await checkForUpdates();
      },
    });
    debug(
      `[link] 命令执行完成: requestId=${requestId}, command=link, project=${result.projectRoot}, ` +
        `stage=${result.status === 'completed' ? 'completed' : result.status}, ` +
        `operation=${result.status === 'completed' ? 'link-project-completed' : 'coordinator-execute'}, ` +
        `output=${result.status}, finalExitCode=0`
    );
  } catch (err) {
    const originalError = err instanceof LinkCoordinatorError ? err.originalError : err;
    const failure = toCommandFailure(originalError);
    debug(
      `[link] 命令执行失败: requestId=${requestId}, command=link, project=${path.resolve(projectPath)}, ` +
        `stage=${err instanceof LinkCoordinatorError ? err.stage : 'coordinator-execute'}, ` +
        `failedOperation=${err instanceof LinkCoordinatorError ? err.operation : 'coordinator-execute'}, ` +
        `transactionStatus=${err instanceof LinkCoordinatorError ? err.transactionStatus : 'unknown'}, ` +
        `output=failed, finalExitCode=${failure.exitCode}, message=${failure.message}`
    );
    throw failure;
  }
}

export default createLinkCommand;
