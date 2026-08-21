/**
 * link 命令 - 链接项目依赖
 */
import path from 'path';
import fs from 'fs/promises';
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import * as config from '../core/config.js';
import { setLogLevel } from '../utils/logger.js';
import {
  getRelativeConfigPath,
  findAllCodepacConfigs,
  resolveProjectRootPath,
} from '../core/parser.js';
import type { OptionalConfigInfo } from '../core/parser.js';
import { DependencyRequestTracker } from '../core/project-dependency-graph.js';
import { getRegistry } from '../core/registry.js';
import type RegistryManager from '../core/registry.js';
import {
  openRegistryReadOnly,
  prepareRegistryForWrite,
} from '../core/registry-lifecycle.js';
import * as store from '../core/store.js';
import { setProxyConfig } from '../core/codepac.js';
import {
  getPlatformHelpText,
  pathsEqual,
  KNOWN_PLATFORM_VALUES,
  getBaseKeyForCodepac,
} from '../core/platform.js';
import { Transaction } from '../core/transaction.js';
import { StoreImportService } from '../core/store-import.js';
import { getDirSize, isPathMissingError } from '../utils/fs-utils.js';
import { DownloadMonitor, MultiBarManager, ProgressTracker } from '../utils/progress.js';
import { success, warn, error, info, hint, blank, separator, debug } from '../utils/logger.js';
import { findSubmoduleConfigs } from '../utils/git.js';
import type { SubmoduleConfig } from '../utils/git.js';
import { SpaceService } from '../core/space/service.js';
import type { ParsedDependency } from '../types/index.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { parsePlatformArgs } from '../utils/prompt.js';
import type { SelectOptionalConfigsOptions } from '../utils/prompt.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import { createSafeResultLogger } from '../utils/result-logger.js';
import { LinkPlanningService } from '../core/link/planning-service.js';
import {
  type LinkScopeParallelProgress,
  type LinkScopeProgressFactory,
  type LinkStoreStage,
} from '../core/link/types.js';
import {
  LinkProjectCoordinator,
} from '../core/link/project-coordinator.js';
import { recoverCancelledLink } from '../core/link/cancellation-coordinator.js';
import { LinkLayoutConversionCoordinator } from '../core/link/layout-conversion-coordinator.js';
import {
  LinkRegistryCommitError,
  LinkRegistryCommitter,
} from '../core/link/registry-committer.js';
import { LinkRegistryRecoveryPresentation } from './link-registry-recovery-presentation.js';
import {
  defaultLinkPresentation,
  LINK_INTERACTION_CANCELLED,
} from './link-presentation.js';
import {
  LinkScopeCoordinator,
  type LinkScopeCancellationContext,
} from '../core/link/scope-coordinator.js';
import {
  LinkScopeExecutor,
  assertNoUnknownIntegrityVersionsBeforeRepair as assertNoUnknownIntegrityVersionsBeforeRepairCore,
  resolveLibraryGeneralState as resolveLibraryGeneralStateCore,
  type LinkScopeRequest,
  verifyExistingPlatforms as verifyExistingPlatformsCore,
} from '../core/link/scope-executor.js';
export {
  assessDownloadResult,
  cleanupDownloadTempDir,
  resolveUnavailablePlatforms,
  runParallelDownloadBatch,
} from '../core/link/scope-executor.js';
import {
  LinkPostCommitCoordinator,
  LinkPostCommitError,
} from '../core/link/post-commit-coordinator.js';
import { defaultLinkPostCommitPresentation } from './link-post-commit-presentation.js';
import { defaultLinkScopePresentation } from './link-scope-presentation.js';

// 阶段七再统一整理历史测试入口；阶段五仅迁移实现归属。
export { classifyLinkStatus, resolveLinkedPlatforms } from '../core/link/project-coordinator.js';
export { PlatformLayoutConversionQueue } from '../core/link/layout-conversion-queue.js';

const logLinkRegistryResultSafely = createSafeResultLogger('registry');

// 核心层只持有进度端口；命令层在创建时保留具体终端实现，供下载监视器复用。
const parallelProgressManagers = new WeakMap<
  LinkScopeParallelProgress,
  MultiBarManager
>();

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

function toLinkPostCommitCommandStage(error: LinkPostCommitError): string {
  if (error.stage === 'finalize-layout-conversions') {
    const operationPrefix = 'finalize-store-layout:';
    return error.operation.startsWith(operationPrefix)
      ? `finalizing-${error.operation.slice(operationPrefix.length)}`
      : 'finalizing-layout-conversion';
  }
  if (error.stage === 'cleanup-layout-downloads') return 'cleaning-layout-downloads';
  if (error.stage === 'prepare-capacity-cleanup' || error.stage === 'execute-capacity-cleanup') {
    return 'capacity-cleanup';
  }
  if (error.stage === 'check-updates') return 'checking-updates';
  return 'building-link-report';
}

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

interface SubmoduleConfigWithSelection extends SubmoduleConfig {
  selectedOptionalConfigs?: OptionalConfigInfo[];
}

/**
 * 选择要链接的 submodule
 */
async function selectSubmodules(
  configs: SubmoduleConfig[],
  options: LinkOptions,
  remembered?: string[]
): Promise<SubmoduleConfigWithSelection[]> {
  if (configs.length === 0) return [];

  let selected: SubmoduleConfig[];

  if (options.yes) {
    // --yes 模式：自动包含所有
    selected = configs;
  } else if (process.stdout.isTTY) {
    // 交互模式：checkbox 选择
    info('检测到 git submodule 包含依赖配置:');
    blank();

    const { checkboxWithCancel, PROMPT_CANCELLED } = await import('../utils/prompt.js');

    const choices = configs.map(c => ({
      name: `${c.name} (${c.depCount} 个库)`,
      value: c.relativePath,
      // 首次全选，之后使用记忆的选择
      checked: remembered ? remembered.includes(c.relativePath) : true,
    }));

    const selectedPaths = await checkboxWithCancel({
      message: '选择要一并链接的子模块:',
      choices,
    });

    if (selectedPaths === PROMPT_CANCELLED) {
      return [];
    }

    selected = configs.filter(c => (selectedPaths as string[]).includes(c.relativePath));
  } else {
    // 非 TTY 且没有 --yes
    hint(`检测到子模块: ${configs.map(c => c.name).join(', ')}`);
    hint('示例: td link --yes -p mac  (包含所有子模块)');
    hint('      td link --no-submodules -p mac  (跳过子模块)');
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: '发现 git submodule 依赖，非交互模式下必须使用 --yes 或 --no-submodules',
    });
  }

  return selected.map(s => ({ ...s }));
}

function buildSubmoduleOptionalConfigState(
  submodules: SubmoduleConfigWithSelection[]
): Record<string, string[]> | undefined {
  const state: Record<string, string[]> = {};

  for (const submodule of submodules) {
    const names = submodule.selectedOptionalConfigs?.map((config) => config.name) ?? [];
    if (names.length > 0) {
      state[submodule.relativePath] = names;
    }
  }

  return Object.keys(state).length > 0 ? state : undefined;
}

/**
 * 单个 scope（主项目或 submodule）的链接处理
 *
 * 包含：解析依赖、分类、预扫描平台、下载确认、逐个处理、并行下载、嵌套 actions
 */

/**
 * 执行链接操作
 */
export async function linkProject(projectPath: string, options: LinkOptions): Promise<void> {
  try {
    await executeLinkProject(projectPath, options);
  } catch (err) {
    throw toCommandFailure(err);
  }
}

interface LinkExecutionTrace {
  stage: string;
  operation: string;
  project: string;
}

async function executeLinkProject(projectPath: string, options: LinkOptions): Promise<void> {
  const trace: LinkExecutionTrace = {
    stage: 'resolve-project-root',
    operation: 'resolve-project-root',
    project: path.resolve(projectPath),
  };
  const reportTrace = (stage: string, operation: string, project?: string): void => {
    trace.stage = stage;
    trace.operation = operation;
    if (project) trace.project = project;
    debug(
      `[link] 阶段切换: command=link, project=${trace.project}, ` +
        `stage=${stage}, operation=${operation}`
    );
  };
  debug(
    `[link] 命令执行开始: command=link, inputProject=${projectPath}, ` +
      `resolvedInput=${trace.project}, platforms=${options.platform?.join(',') ?? 'interactive'}, ` +
      `configs=${options.config?.join(',') ?? 'interactive'}, ` +
      `download=${options.download !== false}, dryRun=${options.dryRun === true}, ` +
      `yes=${options.yes === true}, submodules=${options.submodules !== false}, ` +
      `skipActions=${options.skipAction?.join(',') ?? 'none'}`
  );
  try {
    await executeLinkProjectFlow(projectPath, options, reportTrace);
    debug(
      `[link] 命令执行完成: command=link, project=${trace.project}, ` +
        `stage=${trace.stage}, operation=${trace.operation}, ` +
        `output=${trace.stage === 'cancelled' ? 'cancelled' : 'completed'}, finalExitCode=0`
    );
  } catch (err) {
    const failure = toCommandFailure(err);
    debug(
      `[link] 命令执行失败: command=link, project=${trace.project}, ` +
        `stage=${trace.stage}, failedOperation=${trace.operation}, output=failed, ` +
        `finalExitCode=${failure.exitCode}, message=${failure.message}`
    );
    throw failure;
  }
}

async function executeLinkProjectFlow(
  projectPath: string,
  options: LinkOptions,
  reportTrace: (stage: string, operation: string, project?: string) => void
): Promise<void> {
  const {
    absolutePath,
    normalizedPath,
    configPath: discoveredConfigPath,
  } = await resolveProjectRootPath(projectPath);
  reportTrace('load-config', 'load-runtime-config', normalizedPath);

  // === 阶段 1: 初始化 ===
  const cfg = await config.load({ migrate: !options.dryRun });
  if (options.dryRun && cfg && config.checkConfigVersion(cfg) === 'migrate') {
    throw new Error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
  }
  if (cfg?.logLevel) setLogLevel(cfg.logLevel);
  if (cfg?.proxy) setProxyConfig(cfg.proxy);
  const concurrency = cfg?.concurrency ?? 5;
  const gitLightweightDownload = cfg?.gitLightweightDownload ?? true;
  debug(
    `[link] 运行配置加载完成: command=link, project=${normalizedPath}, stage=load-config, ` +
      `config=${cfg ? 'loaded' : 'missing'}, migrate=${!options.dryRun}, ` +
      `concurrency=${concurrency}, gitLightweightDownload=${gitLightweightDownload}, ` +
      `proxy=${cfg?.proxy ? 'configured' : 'none'}`
  );

  reportTrace('resolve-store', 'load-store-path', normalizedPath);
  const storePath = await store.getStorePath();

  // 必须先恢复 Registry 文件和项目目录，再加载内存登记并据此选择平台与配置。
  let registry: RegistryManager;
  if (!options.dryRun) {
    reportTrace('recover-project-transactions', 'recover-project-transactions', normalizedPath);
    let recoveryInProgress = false;
    try {
      const preparation = await prepareRegistryForWrite({
        command: 'link',
        storeRoot: storePath,
        transactionRecovery: {
          onRecoveryStart: (transaction) => {
            recoveryInProgress = true;
            warn(`发现未完成的事务 (${transaction.id.slice(0, 8)})`);
            info('正在尝试回滚...');
          },
          onRecoveryComplete: () => {
            recoveryInProgress = false;
            success('事务回滚完成');
          },
          onRecoveryFailure: (transaction, rollbackErrors) => {
            for (const rollbackError of rollbackErrors) {
              error(
                `[transaction] 历史事务恢复失败: transaction=${transaction.id}, ` +
                  `detail=${rollbackError}`
              );
            }
          },
        },
      });
      registry = preparation.registry;
      debug(
        `[link] Registry 写入准备完成: command=link, project=${normalizedPath}, ` +
          `stage=recover-project-transactions, ` +
          `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
          `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
          `registryMigrated=${preparation.migration.changed}, output=continue`
      );
    } catch (err) {
      if (recoveryInProgress) {
        error(`回滚失败: ${(err as Error).message}`);
        hint('请手动检查 Store 和项目目录状态');
      }
      throw err;
    }
  } else {
    reportTrace('inspect-project-transactions', 'list-pending-project-transactions', normalizedPath);
    const pendingTransactions = await Transaction.getPendingTransactions();
    debug(
      `[link] dry-run 跳过事务恢复与事务日志创建: pending=${pendingTransactions.length}`
    );
    registry = await openRegistryReadOnly({ command: 'link-dry-run' });
  }

  reportTrace('load-registry', 'load-registry', normalizedPath);
  const existingProject = registry.getProjectByPath(normalizedPath);
  const rememberedPlatforms = existingProject?.platforms;
  debug(
    `[link] Registry 加载完成: command=link, project=${normalizedPath}, stage=load-registry, ` +
      `projects=${registry.listProjects().length}, existingProject=${existingProject ? 'found' : 'none'}, ` +
      `rememberedPlatforms=${rememberedPlatforms?.join(',') ?? 'none'}`
  );

  // 确定平台列表
  reportTrace('select-platforms', 'resolve-requested-platforms', normalizedPath);
  let platforms: string[];
  if (options.platform && options.platform.length > 0) {
    platforms = parsePlatformArgs(options.platform);
  } else if (!options.yes && process.stdout.isTTY) {
    const selectedPlatforms = await defaultLinkPresentation.selectPlatforms({
      requestId: `link:${normalizedPath}:platforms`,
      projectRoot: normalizedPath,
      stage: 'select-platforms',
      remembered: rememberedPlatforms,
    });
    if (selectedPlatforms === LINK_INTERACTION_CANCELLED) {
      reportTrace('cancelled', 'platform-selection-cancelled', normalizedPath);
      info('已取消');
      return;
    }
    platforms = selectedPlatforms;
    if (platforms.length === 0) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: '至少需要选择一个平台',
      });
    }
  } else {
    hint('示例: tanmi-dock link -p mac ios');
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: '非交互模式下必须使用 -p 指定平台',
    });
  }
  debug(
    `[link] 平台选择完成: command=link, project=${normalizedPath}, ` +
      `stage=select-platforms, source=${options.platform?.length ? 'arguments' : 'interactive'}, ` +
      `platforms=${platforms.join(',')}`
  );

  // 检查项目路径
  reportTrace('validate-project-path', 'inspect-project-directory', normalizedPath);
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isDirectory()) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.NOINPUT,
        message: `路径不是目录: ${absolutePath}`,
      });
    }
  } catch (err) {
    if (err instanceof CommandFailure) throw err;
    const message = isPathMissingError(err)
      ? `路径不存在: ${absolutePath}`
      : `项目路径无法访问: path=${absolutePath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
        `message=${(err as Error).message}`;
    throw new CommandFailure({
      exitCode: EXIT_CODES.NOINPUT,
      message,
      cause: err,
    });
  }
  debug(
    `[link] 项目目录检查完成: command=link, project=${normalizedPath}, ` +
      'stage=validate-project-path, result=directory-accessible'
  );

  // 发现可选配置文件，扫描位置跟随实际主配置所在目录。
  reportTrace('discover-configs', 'discover-project-configs', normalizedPath);
  const configDiscovery = discoveredConfigPath
    ? await findAllCodepacConfigs(path.dirname(discoveredConfigPath))
    : null;
  let selectedOptionalConfigs: OptionalConfigInfo[] = [];

  if (configDiscovery && configDiscovery.optionalConfigs.length > 0) {
    if (options.config && options.config.length > 0) {
      for (const configName of options.config) {
        const found = configDiscovery.optionalConfigs.find(c => c.name === configName);
        if (!found) {
          hint(`可用配置: ${configDiscovery.optionalConfigs.map(c => c.name).join(', ')}`);
          throw new CommandFailure({
            exitCode: EXIT_CODES.MISUSE,
            message: `找不到指定的配置: ${configName}`,
          });
        }
        selectedOptionalConfigs.push(found);
      }
    } else if (options.yes) {
      // --yes 模式：跳过可选配置选择
    } else if (process.stdout.isTTY) {
      const rememberedConfigs = existingProject?.optionalConfigs ?? [];
      const selectOptions: SelectOptionalConfigsOptions = {
        isTTY: true,
        specifiedConfigs: rememberedConfigs,
      };
      const selected = await defaultLinkPresentation.selectOptionalConfigs({
        requestId: `link:${normalizedPath}:optional-configs`,
        projectRoot: normalizedPath,
        stage: 'select-optional-configs',
        configs: configDiscovery.optionalConfigs,
        options: selectOptions,
      });
      if (selected === LINK_INTERACTION_CANCELLED) {
        reportTrace('cancelled', 'optional-config-selection-cancelled', normalizedPath);
        info('已取消');
        return;
      }
      selectedOptionalConfigs = selected;
    } else {
      hint(`可用配置: ${configDiscovery.optionalConfigs.map(c => c.name).join(', ')}`);
      hint(`示例: td link --config ${configDiscovery.optionalConfigs[0].name}`);
      hint('或使用 --yes 跳过可选配置');
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: '发现可选配置文件，非交互模式下必须使用 --config 或 --yes 参数',
      });
    }
  }

  // 查找主配置文件
  const mainConfigPath = discoveredConfigPath;
  if (!mainConfigPath) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: '找不到 codepac-dep.json 配置文件，已搜索: 3rdparty, .',
    });
  }
  debug(
    `[link] 项目配置发现完成: command=link, project=${normalizedPath}, ` +
      `stage=discover-configs, mainConfig=${mainConfigPath}, ` +
      `optionalAvailable=${configDiscovery?.optionalConfigs.length ?? 0}, ` +
      `optionalSelected=${selectedOptionalConfigs.map((item) => item.name).join(',') || 'none'}`
  );

  // === 阶段 2: Submodule 检测 ===
  reportTrace('discover-submodules', 'discover-submodule-configs', normalizedPath);
  let selectedSubmodules: SubmoduleConfigWithSelection[] = [];
  if (options.submodules !== false) {
    const codepacPlatforms = [...new Set(platforms.map((platform) => getBaseKeyForCodepac(platform)))];
    const submoduleConfigs = await findSubmoduleConfigs(normalizedPath, '', 0, codepacPlatforms);
    if (submoduleConfigs.length > 0) {
      selectedSubmodules = await selectSubmodules(submoduleConfigs, options, existingProject?.submodules);

      // 为选中的 submodule 处理可选配置
      for (const sub of selectedSubmodules) {
        if (sub.optionalConfigs.length === 0) continue;

        const rememberedConfigs = existingProject?.submoduleOptionalConfigs?.[sub.relativePath] ?? [];
        if (options.yes) {
          sub.selectedOptionalConfigs = sub.optionalConfigs.filter((configInfo) =>
            rememberedConfigs.includes(configInfo.name)
          );
        } else if (process.stdout.isTTY) {
          info(`${sub.name} 发现可选配置:`);
          const selected = await defaultLinkPresentation.selectOptionalConfigs({
            requestId: `link:${normalizedPath}:submodule:${sub.relativePath}:optional-configs`,
            projectRoot: normalizedPath,
            scopeName: sub.relativePath,
            stage: 'select-submodule-optional-configs',
            configs: sub.optionalConfigs,
            options: { isTTY: true, specifiedConfigs: rememberedConfigs },
          });
          if (selected !== LINK_INTERACTION_CANCELLED) {
            sub.selectedOptionalConfigs = selected;
          }
        }
      }
    }
  }
  debug(
    `[link] 子模块配置检测完成: command=link, project=${normalizedPath}, ` +
      `stage=discover-submodules, enabled=${options.submodules !== false}, ` +
      `selected=${selectedSubmodules.map((item) => item.relativePath).join(',') || 'none'}`
  );

  // 当前可访问配置先完成全项目内容身份预检；运行中才生成的嵌套配置继续由分步跟踪器核对。
  reportTrace('preflight-dependency-graph', 'validate-store-content-requests', normalizedPath);
  const planningService = new LinkPlanningService();
  const dependencyPreflight = await planningService.prepare({
    projectRoot: normalizedPath,
    configPath: mainConfigPath,
    platforms,
    selection: {
      optionalConfigs: selectedOptionalConfigs.map((item) => item.name),
      submodules: selectedSubmodules.map((submodule) => ({
        relativePath: submodule.relativePath,
        optionalConfigs:
          submodule.selectedOptionalConfigs?.map((item) => item.name) ?? [],
      })),
      skipActionNames: options.skipAction ?? [],
    },
  });
  const preflightErrors = dependencyPreflight.requestConflicts;
  debug(
    `[link] 依赖图预检完成: command=link, project=${normalizedPath}, ` +
      `stage=preflight-dependency-graph, nodes=${dependencyPreflight.nodes.length}, ` +
      `diagnostics=${dependencyPreflight.diagnostics.length}, ` +
      `deferredMissingConfigs=${dependencyPreflight.diagnostics.filter((item) => item.code === 'action-config-missing').length}, ` +
      `requestConflicts=${preflightErrors.length}, ` +
      `deferredDiagnostics=${dependencyPreflight.deferredDiagnostics.length}, ` +
      `output=${preflightErrors.length > 0 ? 'stop-before-transaction' : 'continue'}`
  );
  if (preflightErrors.length > 0) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: preflightErrors.map((item) => item.message).join('; '),
    });
  }
  const dependencyRequests = new DependencyRequestTracker();
  const preflightRequestConflicts = dependencyRequests.registerAll(dependencyPreflight.nodes);
  if (preflightRequestConflicts.length > 0) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: preflightRequestConflicts.map((item) => item.message).join('; '),
    });
  }

  // === 阶段 3: 规范化 + 事务准备 ===
  const normalizedRoot = normalizedPath;
  const wasNormalized = normalizedRoot !== absolutePath;
  const projectRegistrationsToReplace = new Map<
    string,
    { path: string; reason: 'normalized-path' | 'duplicate-config' }
  >();

  if (wasNormalized) {
    info(`项目根目录规范化: ${absolutePath} → ${normalizedRoot}`);
    const oldHash = registry.hashPath(absolutePath);
    const oldProject = registry.getProject(oldHash);
    if (oldProject) {
      info('迁移旧的项目登记...');
      projectRegistrationsToReplace.set(oldHash, {
        path: oldProject.path,
        reason: 'normalized-path',
      });
    }
  }

  const absConfigPath = path.resolve(normalizedRoot, getRelativeConfigPath(normalizedRoot, mainConfigPath));
  const allProjects = registry.listProjects();
  for (const proj of allProjects) {
    if (pathsEqual(proj.path, normalizedRoot)) continue;
    const projAbsConfig = path.resolve(proj.path, proj.configPath);
    if (pathsEqual(projAbsConfig, absConfigPath)) {
      info(`清理重复登记: ${proj.path}`);
      projectRegistrationsToReplace.set(registry.hashPath(proj.path), {
        path: proj.path,
        reason: 'duplicate-config',
      });
    }
  }

  const finalPath = normalizedRoot;

  if (!options.dryRun) {
    reportTrace('recover-store-cleanup', 'recover-store-cleanup', finalPath);
    const recovered = await new SpaceService(registry, storePath)
      .createCleanupExecutor()
      .recoverPending();
    debug(`[link] 清理日志恢复完成: recovered=${recovered}, store=${storePath}`);
  }
  const projectHash = registry.hashPath(finalPath);
  const tx = new Transaction(finalPath, storePath);
  const projectCoordinator = new LinkProjectCoordinator(tx);
  if (!options.dryRun) {
    reportTrace('start-project-transaction', 'begin-project-transaction', finalPath);
    await tx.begin();
    debug(
      `[link] 项目事务开始: command=link, project=${finalPath}, transaction=${tx.id}, ` +
      'stage=start-project-transaction, state=active'
    );
  }
  const cancellationRegistrySnapshot = options.dryRun
    ? undefined
    : registry.snapshotPersistedState();
  if (cancellationRegistrySnapshot) {
    debug(
      `[link-registry] 取消恢复快照创建完成: project=${finalPath}, transaction=${tx.id}, ` +
      `projects=${Object.keys(cancellationRegistrySnapshot.projects).length}, ` +
      `libraries=${Object.keys(cancellationRegistrySnapshot.libraries).length}, ` +
      `stores=${Object.keys(cancellationRegistrySnapshot.stores).length}, source=persisted-state`
    );
  }
  let transactionCommitted = false;
  let projectRegistryStage = 'linking';
  let currentOperation = 'initialize-link-scope';
  let projectRegistryState = 'unchanged';
  let storeRecoveryState = 'not-run';
  let registryRecoveryPresentation: LinkRegistryRecoveryPresentation | undefined;
  const layoutCoordinator = new LinkLayoutConversionCoordinator();
  const generalLayoutConversions = layoutCoordinator.generalQueue;
  const platformLayoutConversions = layoutCoordinator.platformQueue;
  let cancellationRecoveryHandled = false;
  const reportLinkStage = (stage: string, operation: string): void => {
    projectRegistryStage = stage;
    currentOperation = operation;
    reportTrace(stage, operation, finalPath);
    debug(
      `[link] 阶段切换: command=link, project=${finalPath}, transaction=${tx.id}, ` +
        `stage=${stage}, operation=${operation}, projectRegistryState=${projectRegistryState}`
    );
  };
  const cancelLinkExecution = async (
    context: LinkScopeCancellationContext
  ): Promise<void> => {
    const { result, scopePath, completedSubmodules, remainingSubmodules } = context;
    reportLinkStage('cancelling', `cancel-link:${result.stage}`);
    debug(
      `[link] 收到取消结果: command=link, project=${finalPath}, transaction=${tx.id}, ` +
      `cancelledScope=${scopePath}, scopeName=${result.scopeName}, stage=${result.stage}, ` +
      `reason=${result.reason}, completedSubmodules=${completedSubmodules.length}, ` +
      `remainingSubmodules=${remainingSubmodules.length}, ` +
      `generalConversions=${generalLayoutConversions.list().length}, ` +
      `platformConversions=${platformLayoutConversions.list().length}, ` +
      'projectRegistryState=in-memory-may-change, action=rollback-and-restore'
    );
    currentOperation = 'rollback-cancelled-project-transaction';
    const recovery = await recoverCancelledLink({
      project: finalPath,
      transactionId: tx.id,
      scopeName: result.scopeName,
      stage: result.stage,
      reason: result.reason,
      rollback: options.dryRun ? async () => [] : () => tx.rollback(),
      restoreRegistry: () => {
        if (options.dryRun) return;
        if (!cancellationRegistrySnapshot) throw new Error('取消恢复快照不存在');
        registry.restoreState(cancellationRegistrySnapshot);
      },
      cleanups: [
        {
          name: 'general-layout-downloads',
          pendingCount: generalLayoutConversions.list().length,
          cleanup: () => generalLayoutConversions.cleanup({ strict: true }),
        },
        {
          name: 'platform-layout-downloads',
          pendingCount: platformLayoutConversions.list().length,
          cleanup: () => platformLayoutConversions.cleanup({ strict: true }),
        },
      ],
    });
    cancellationRecoveryHandled = true;
    if (recovery.failures.length > 0) {
      const detail = recovery.failures.map((failure) =>
        `${failure.operation}${failure.participant ? `:${failure.participant}` : ''}=${failure.message}`
      ).join('; ');
      throw new CommandFailure({
        exitCode: EXIT_CODES.IOERR,
        message:
          `取消链接时恢复未完成: transaction=${tx.id}, ` +
          `failures=${recovery.failures.length}, detail=${detail}`,
      });
    }
    reportTrace('cancelled', `link-cancelled:${result.stage}`, finalPath);
    debug(
      `[link] 取消处理完成: command=link, project=${finalPath}, transaction=${tx.id}, ` +
      `cancelledScope=${scopePath}, scopeName=${result.scopeName}, stage=${result.stage}, ` +
      `completedSubmodules=${completedSubmodules.length}, ` +
      `remainingSubmodules=${remainingSubmodules.length}, rollback=completed, ` +
      'registryMemoryRestored=true, registrySaved=false, projectCommitted=false, ' +
      'output=cancelled'
    );
  };

  // === 阶段 4: 由作用域协调器依次执行主项目与子模块 ===
  try {
    const scopeExecutor = new LinkScopeExecutor();
    const createScopeRequest = (
      scopeName: string,
      configPath: string,
      finalLinkPlatforms: string[],
      scanExtraPlatforms: boolean,
      optionalConfigs?: OptionalConfigInfo[],
      scope?: string,
      dryRun = options.dryRun
    ): LinkScopeRequest => ({
      scopeName,
      configPath,
      platforms,
      finalLinkPlatforms,
      scanExtraPlatforms,
      registry, tx, projectCoordinator,
      projectRoot: finalPath,
      storePath,
      download: options.download,
      dryRun,
      yes: options.yes,
      interactive: process.stdout.isTTY ?? false,
      concurrency,
      gitLightweightDownload,
      unverifiedLocalStrategy: cfg?.unverifiedLocalStrategy ?? 'download',
      optionalConfigs,
      scope,
      skipActions: options.skipAction ?? [],
      generalLayoutConversions,
      platformLayoutConversions,
      dependencyRequests,
      planningService,
      interaction: defaultLinkPresentation,
      presentation: defaultLinkScopePresentation,
      progress: defaultLinkScopeProgress,
      reportStage: reportLinkStage,
    });
    const mainRequest = createScopeRequest(
      '主项目', mainConfigPath, platforms, true, selectedOptionalConfigs
    );
    const submoduleScopes = selectedSubmodules.map((sub) => ({
      scopeName: sub.name,
      scopePath: sub.relativePath,
      createRequest: (finalLinkPlatforms: string[], dryRun: boolean) =>
        createScopeRequest(
          sub.name,
          sub.configPath,
          finalLinkPlatforms,
          false,
          sub.selectedOptionalConfigs,
          sub.relativePath,
          dryRun
        ),
    }));
    const scopeResult = await new LinkScopeCoordinator<LinkScopeRequest>().execute({
      requestId: `link:${projectHash}:${tx.id}:scopes`,
      projectRoot: finalPath,
      transactionId: tx.id,
      dryRun: options.dryRun,
      mainRequest,
      submodules: submoduleScopes,
      executeScope: (request) => scopeExecutor.execute(request),
      cancel: cancelLinkExecution,
      presentSubmodule: (submodule, dryRun) => {
        blank();
        separator();
        info(`${dryRun ? '子模块' : '链接子模块'}: ${submodule.scopeName}`);
      },
    });

    if (scopeResult.status === 'cancelled') return;
    if (scopeResult.status === 'dry-run-completed') {
      reportTrace('dry-run-completed', 'render-dry-run-result', finalPath);
      return;
    }

    const mainResult = scopeResult.mainResult;
    const subResults = scopeResult.subResults;
    const finalLinkPlatforms = mainResult.finalLinkPlatforms;

    // === 阶段 5: 合并结果、注册项目 ===
    projectRegistryStage = 'committing-project-registry';
    currentOperation = 'commit-project-registry';
    const relConfigPath = getRelativeConfigPath(finalPath, mainConfigPath);
    registryRecoveryPresentation = new LinkRegistryRecoveryPresentation(tx.id);
    const commitResult = await new LinkRegistryCommitter().commit({
      requestId: `link:${projectHash}:${tx.id}`,
      projectHash,
      project: {
        path: finalPath,
        configPath: relConfigPath,
        lastLinked: new Date().toISOString(),
        platforms: finalLinkPlatforms,
        optionalConfigs:
          selectedOptionalConfigs.length > 0
            ? selectedOptionalConfigs.map((configInfo) => configInfo.name)
            : undefined,
        submodules:
          selectedSubmodules.length > 0
            ? selectedSubmodules.map((submodule) => submodule.relativePath)
            : undefined,
        submoduleOptionalConfigs: buildSubmoduleOptionalConfigState(selectedSubmodules),
      },
      existingProject,
      replacements: [...projectRegistrationsToReplace].map(([registrationHash, registration]) => ({
        projectHash: registrationHash,
        path: registration.path,
        reason: registration.reason,
      })),
      scopes: [
        {
          scopeName: '主项目',
          linkedDependencies: mainResult.linkedDeps,
          nestedLinkedDependencies: mainResult.nestedLinkedDeps,
          implicitStoreReferences: mainResult.implicitStoreReferences,
        },
        ...subResults.map((result, index) => ({
          scopeName: selectedSubmodules[index].name,
          linkedDependencies: result.linkedDeps,
          nestedLinkedDependencies: result.nestedLinkedDeps,
          implicitStoreReferences: result.implicitStoreReferences,
        })),
      ],
      storePath,
      registry,
      transaction: tx,
      projectCoordinator,
      layoutCoordinator,
      observeRecovery: registryRecoveryPresentation.observe,
    });
    transactionCommitted = true;
    projectRegistryState = 'committed';
    if (commitResult.commitCall === 'threw-after-commit') {
      logLinkRegistryResultSafely(
        () => debug(
          `[link-registry] 项目事务提交结束处理延期: requestId=${commitResult.requestId}, ` +
            `project=${projectHash}, transaction=${tx.id}, status=${tx.getStatus()}, ` +
            `message=${commitResult.deferredIssue instanceof Error
              ? commitResult.deferredIssue.message
              : String(commitResult.deferredIssue)}`
        ),
        `link-command-commit-deferred:${commitResult.requestId}`
      );
    }
    // === 阶段 6: 已提交后的布局结束处理、报告、容量清理和更新检查 ===
    await new LinkPostCommitCoordinator().execute({
      requestId: `link:${projectHash}:${tx.id}:post-commit`,
      projectRoot: finalPath,
      projectHash,
      transactionId: tx.id,
      mainScope: { scopeName: '主项目', scopePath: 'main', result: mainResult },
      submodules: subResults.map((result, index) => ({
        scopeName: selectedSubmodules[index].name,
        scopePath: selectedSubmodules[index].relativePath,
        result,
      })),
      conversions: commitResult.conversions,
      layoutCoordinator,
      storePath,
      spaceService: new SpaceService(registry, storePath),
      interaction: defaultLinkPresentation,
      presentation: defaultLinkPostCommitPresentation,
      settings: {
        getCleanStrategy: () => config.get('cleanStrategy'),
        getUnreferencedThreshold: () => config.get('unreferencedThreshold'),
        isInteractive: () => process.stdout.isTTY === true,
        assumeYes: () => options.yes === true,
      },
      updateChecker: {
        check: async () => {
          const { checkForUpdates } = await import('../utils/update-check.js');
          await checkForUpdates();
        },
      },
    });
    reportTrace('completed', 'link-project-completed', finalPath);
  } catch (err) {
    if (cancellationRecoveryHandled) throw toCommandFailure(err);
    if (err instanceof LinkRegistryCommitError) {
      const failure = toCommandFailure(err.originalError);
      projectRegistryState = err.registryMemoryState;
      storeRecoveryState = err.storeRecovery;
      logLinkRegistryResultSafely(
        () => debug(
          `[link] 项目登记提交失败: command=link, project=${finalPath}, transaction=${tx.id}, ` +
            `stage=${err.stage}, failedOperation=${err.operation}, ` +
            `transactionStatus=${err.transactionStatus}, ` +
            `rollbackAttempted=${err.rollback.attempted}, ` +
            `rollbackErrors=${err.rollback.errors.length}, ` +
            `registryMemory=${err.registryMemoryState}, registryFile=${err.registryFileState}, ` +
            `storeRecovery=${err.storeRecovery}, ` +
            `recoveryError=${err.recoveryError instanceof Error ? err.recoveryError.message : 'none'}, ` +
            `finalExitCode=${failure.exitCode}, message=${failure.message}`
        ),
        `link-command-registry-recovery:${tx.id}:${err.transactionStatus}`
      );
      hintStoreRepairCommand(
        err.originalError instanceof Error
          ? err.originalError
          : new Error(String(err.originalError))
      );
      (registryRecoveryPresentation ?? new LinkRegistryRecoveryPresentation(tx.id))
        .presentFailure(err);
      await generalLayoutConversions.cleanup();
      await platformLayoutConversions.cleanup();
      throw failure;
    }
    if (err instanceof LinkPostCommitError) {
      const failure = toCommandFailure(err.originalError);
      const commandStage = toLinkPostCommitCommandStage(err);
      projectRegistryStage = commandStage;
      debug(
        `[link] 链接事务提交后的处理失败: command=link, project=${finalPath}, ` +
          `transaction=${tx.id}, stage=${commandStage}, ` +
          `failedOperation=${err.operation}, projectTransaction=committed, ` +
          `projectRegistryState=${projectRegistryState}, ` +
          `storeState=layout:${err.layoutState},capacity:${err.capacityState}, ` +
          `finalExitCode=${failure.exitCode}, message=${failure.message}`
      );
      hint('依赖链接和项目登记已经完成，本次不会回滚');
      if (err.layoutState === 'recovery-required') {
        hint('Store 布局清理日志已保留，后续命令会继续完成清理');
      } else if (err.capacityState === 'recovery-required') {
        hint('容量清理日志已保留，后续写命令会继续完成清理');
      }
      throw failure;
    }
    if (transactionCommitted) {
      debug(
        `[link] 链接事务提交后的处理失败: command=link, project=${finalPath}, ` +
          `transaction=${tx.id}, stage=${projectRegistryStage}, ` +
          `failedOperation=${currentOperation}, projectTransaction=committed, ` +
          `projectRegistryState=${projectRegistryState}, storeState=unknown, ` +
          `finalExitCode=${err instanceof CommandFailure ? err.exitCode : EXIT_CODES.GENERAL_ERROR}, ` +
          `message=${(err as Error).message}`
      );
      hint('依赖链接和项目登记已经完成，本次不会回滚');
      await generalLayoutConversions.cleanup();
      await platformLayoutConversions.cleanup();
      throw toCommandFailure(err);
    }
    // 链接过程出错，回滚事务
    const failure = toCommandFailure(err);
    debug(
      `[link] 事务失败: command=link, project=${finalPath}, transaction=${tx.id}, ` +
        `stage=${projectRegistryStage}, failedOperation=${currentOperation}, ` +
        `projectRegistryState=${projectRegistryState}, storeRecovery=${storeRecoveryState}, ` +
        `finalExitCode=${failure.exitCode}, message=${failure.message}`
    );
    hintStoreRepairCommand(err as Error);
    let projectRollbackComplete = options.dryRun;
    if (!options.dryRun) {
      warn('正在回滚事务...');
      try {
        const rollbackErrors = await tx.rollback();
        if (rollbackErrors.length === 0) {
          projectRollbackComplete = true;
          success('事务已回滚');
          debug(
            `[link] 事务回滚结果: command=link, project=${finalPath}, transaction=${tx.id}, ` +
              `stage=${projectRegistryStage}, rollback=completed, failedOperations=0`
          );
        } else {
          error(`事务回滚未完成: transaction=${tx.id}, failedOperations=${rollbackErrors.length}`);
          for (const rollbackError of rollbackErrors) {
            error(`[transaction] 当前事务恢复失败: transaction=${tx.id}, detail=${rollbackError}`);
          }
          hint('事务日志已保留，请停止修改项目并重新运行 td link 触发恢复');
        }
      } catch (rollbackErr) {
        error(`回滚失败: ${(rollbackErr as Error).message}`);
        error(
          `[link] 事务回滚结果: command=link, project=${finalPath}, transaction=${tx.id}, ` +
            `rollback=failed, failedOperation=rollback, message=${(rollbackErr as Error).message}`
        );
        hint('请手动检查 Store 和项目目录状态');
      }
    }
    if (projectRollbackComplete && !options.dryRun) {
      try {
        const recovered = await StoreImportService.recoverPending(registry, storePath);
        storeRecoveryState = recovered > 0 ? `completed:${recovered}` : 'completed:no-pending';
        debug(
          `[link-layout] Store 事务恢复完成: transaction=${tx.id}, ` +
          `stage=${projectRegistryStage}, recovered=${recovered}, output=restored`
        );
      } catch (rollbackErr) {
        storeRecoveryState = 'failed-recovery-required';
        error(
          `[link-layout] Store 事务恢复失败: transaction=${tx.id}, ` +
          `stage=${projectRegistryStage}, message=${(rollbackErr as Error).message}`
        );
        hint('转换日志已保留，请停止修改 Store 并重新运行 td link 触发恢复');
      }
    }
    await generalLayoutConversions.cleanup();
    await platformLayoutConversions.cleanup();
    debug(
      `[link] 事务失败完成: command=link, project=${finalPath}, transaction=${tx.id}, ` +
        `stage=${projectRegistryStage}, failedOperation=${currentOperation}, ` +
        `rollback=${projectRollbackComplete ? 'completed' : 'incomplete'}, ` +
        `projectRegistryState=${projectRegistryState}, storeRecovery=${storeRecoveryState}, ` +
        `finalExitCode=${failure.exitCode}`
    );
    throw failure;
  }
}

function hintStoreRepairCommand(err: Error): void {
  const message = err.message;
  const isSharedPlatformConflict =
    message.includes('EEXIST') &&
    message.includes('_shared') &&
    KNOWN_PLATFORM_VALUES.some((platform) => message.includes(`${path.sep}_shared${path.sep}${platform}`) || message.includes(`/_shared/${platform}`));

  if (!isSharedPlatformConflict) {
    return;
  }

  hint('检测到 Store 结构冲突，可能是 _shared 中混入了平台目录。');
  hint('请运行 `td check --fix` 清理损坏的 Store 条目后再重试。');
}


export default createLinkCommand;
