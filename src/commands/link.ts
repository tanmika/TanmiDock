/**
 * link 命令 - 链接项目依赖
 */
import path from 'path';
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import { getRegistry } from '../core/registry.js';
import * as store from '../core/store.js';
import { getPlatformHelpText } from '../core/platform.js';
import { getDirSize } from '../utils/fs-utils.js';
import { DownloadMonitor, MultiBarManager, ProgressTracker } from '../utils/progress.js';
import { debug, error } from '../utils/logger.js';
import type { ParsedDependency } from '../types/index.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import type {
  LinkScopeParallelProgress,
  LinkScopeProgressFactory,
  LinkStoreStage,
} from '../core/link/types.js';
import {
  assertNoUnknownIntegrityVersionsBeforeRepair as assertNoUnknownIntegrityVersionsBeforeRepairCore,
  resolveLibraryGeneralState as resolveLibraryGeneralStateCore,
  verifyExistingPlatforms as verifyExistingPlatformsCore,
} from '../core/link/scope-executor.js';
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

export {
  assessDownloadResult,
  cleanupDownloadTempDir,
  resolveUnavailablePlatforms,
  runParallelDownloadBatch,
} from '../core/link/scope-executor.js';

// 阶段七再统一整理历史测试入口；阶段五仅迁移实现归属。
export { classifyLinkStatus, resolveLinkedPlatforms } from '../core/link/project-coordinator.js';
export { PlatformLayoutConversionQueue } from '../core/link/layout-conversion-queue.js';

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
    .option('--config <configs...>', '指定可选配置文件 (如 codepac-dep-inner.json)')
    .option('--skip-action, --skip_action, -sa <names...>', '按 action.name 跳过指定嵌套 action')
    .option('--no-submodules', '不检测 git submodule 依赖')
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
  td link --config codepac-dep-inner.json   使用指定的可选配置
  td link --skip-action prepareNested       跳过指定 action.name
  td link --no-submodules       跳过 git submodule 检测`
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
}

// 阶段七再统一整理历史测试入口；核心执行实现使用显式 Registry 与 Store 路径。
export function assertNoUnknownIntegrityVersionsBeforeRepair(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  stage: string
): void {
  assertNoUnknownIntegrityVersionsBeforeRepairCore(getRegistry(), dependency, stage);
}

export async function resolveLibraryGeneralState(
  dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
  requestedPlatforms: string[],
  stage: LinkStoreStage,
  vars?: Record<string, string>
): Promise<boolean> {
  return resolveLibraryGeneralStateCore(
    getRegistry(),
    await store.getStorePath(),
    dependency,
    requestedPlatforms,
    stage,
    vars
  );
}

export async function verifyExistingPlatforms(
  libName: string,
  commit: string,
  existingPlatforms: string[],
  stage: LinkStoreStage
): Promise<{ valid: string[]; corrupted: string[]; repairRequired: string[]; legacy: string[] }> {
  return verifyExistingPlatformsCore(
    getRegistry(),
    await store.getStorePath(),
    libName,
    commit,
    existingPlatforms,
    stage
  );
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
      `submodules=${options.submodules !== false}, skipActions=${options.skipAction?.join(',') ?? 'none'}`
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
