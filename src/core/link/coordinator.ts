import path from 'path';
import fs from 'fs/promises';
import * as config from '../config.js';
import * as store from '../store.js';
import type RegistryManager from '../registry.js';
import {
  openRegistryReadOnly,
} from '../registry-lifecycle.js';
import {
  WriteRecoveryCoordinator,
  WriteRecoveryCoordinatorError,
  type WriteRecoveryPreparationOptions,
  type WriteRecoveryPreparationResult,
} from '../write-recovery-coordinator.js';
import {
  findAllCodepacConfigs,
  getRelativeConfigPath,
  resolveProjectRootPath,
  type OptionalConfigInfo,
} from '../parser.js';
import { setProxyConfig } from '../codepac.js';
import { setDownloadTimeoutMinutes } from '../download/process-runner.js';
import { DEFAULT_DOWNLOAD_TIMEOUT_MINUTES } from '../../types/index.js';
import {
  getBaseKeyForCodepac,
  KNOWN_PLATFORM_VALUES,
  pathsEqual,
} from '../platform.js';
import { Transaction, type TransactionLog } from '../transaction.js';
import { StoreImportService } from '../store-import.js';
import { SpaceService } from '../space/service.js';
import { DependencyRequestTracker } from '../project-dependency-graph.js';
import { findSubmoduleConfigs, type SubmoduleConfig } from '../../utils/git.js';
import { isPathMissingError } from '../../utils/fs-utils.js';
import { debug, setLogLevel } from '../../utils/logger.js';
import { parsePlatformArgs } from '../../utils/prompt.js';
import type { SelectOptionalConfigsOptions } from '../../utils/prompt.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import { LinkPlanningService } from './planning-service.js';
import { resolveLinkOnlyRemainder, resolveLinkOnlySelection } from './only-selection.js';
import { LinkProjectCoordinator } from './project-coordinator.js';
import { recoverCancelledLink, type LinkCancellationRecoveryResult } from './cancellation-coordinator.js';
import { LinkLayoutConversionCoordinator } from './layout-conversion-coordinator.js';
import {
  LinkRegistryCommitError,
  LinkRegistryCommitter,
  type LinkRegistryCommitResult,
  type LinkRegistryFileState,
  type LinkRegistryMemoryState,
  type LinkRegistryRecoveryObserver,
  type LinkStoreRecoveryState,
} from './registry-committer.js';
import {
  LinkPostCommitCoordinator,
  LinkPostCommitError,
  type LinkPostCommitPresentation,
  type LinkPostCommitResult,
} from './post-commit-coordinator.js';
import {
  LINK_INTERACTION_CANCELLED,
  type LinkInteraction,
} from './interaction.js';
import {
  LinkScopeCoordinator,
  type LinkScopeCoordinatorRequest,
  type LinkScopeCoordinatorResult,
  type LinkScopeCoordinatorPresentation,
  type LinkScopeCancellationContext,
} from './scope-coordinator.js';
import { LinkScopeExecutor, type LinkScopeRequest } from './scope-executor.js';
import {
  createGeneralLayoutPolicy,
  type GeneralLayoutPolicy,
} from './general-layout-policy.js';
import type {
  LinkScopePresentation,
  LinkScopeProgressFactory,
} from './types.js';

const logLinkRegistryResultSafely = createSafeResultLogger('registry');

export interface LinkCoordinatorOptions {
  platform?: string[];
  yes: boolean;
  download: boolean;
  dryRun: boolean;
  config?: string[];
  skipAction?: string[];
  submodules: boolean;
  interactive: boolean;
  /** 换成符号链接的 General 依赖，`all` 表示全部。 */
  soft?: string[];
  /** 换成实体副本的 General 依赖，`all` 表示全部。 */
  hard?: string[];
  /** 有本地修改时备份后覆盖。 */
  force?: boolean;
  /** 只处理这些直接声明的库（含其目录内的嵌套依赖）；其他依赖与登记保持不变。 */
  only?: string[];
}

export type LinkCoordinatorPresentationEvent =
  | { type: 'historical-transaction-recovery-started'; transactionId: string }
  | { type: 'historical-transaction-recovery-completed' }
  | { type: 'historical-transaction-recovery-failed'; transactionId: string; detail: string }
  | { type: 'historical-transaction-recovery-aborted'; message: string }
  | { type: 'selection-cancelled' }
  | { type: 'platform-required-hint' }
  | { type: 'available-configs'; names: string[]; example?: string }
  | { type: 'optional-config-required-hint' }
  | { type: 'submodule-selection-started' }
  | { type: 'submodule-optional-config-selection-started'; submoduleName: string }
  | { type: 'submodules-detected-noninteractive'; names: string[] }
  | { type: 'project-path-normalized'; from: string; to: string }
  | { type: 'project-registration-migrating' }
  | { type: 'duplicate-registration-removed'; projectPath: string }
  | { type: 'registry-commit-failed'; error: LinkRegistryCommitError }
  | { type: 'post-commit-failed'; error: LinkPostCommitError }
  | { type: 'committed-followup-failed' }
  | { type: 'transaction-rollback-started' }
  | { type: 'transaction-rollback-completed' }
  | { type: 'transaction-rollback-incomplete'; transactionId: string; errors: string[] }
  | { type: 'transaction-rollback-failed'; transactionId: string; message: string }
  | { type: 'store-recovery-failed'; transactionId: string; message: string }
  | { type: 'store-shared-platform-conflict' };

/** 总链接流程的命令展示端口。核心仅产生结构化业务事件。 */
export interface LinkCoordinatorPresentation {
  present(event: LinkCoordinatorPresentationEvent): void;
}

export interface LinkRegistryRecoveryPresentationPort {
  observe: LinkRegistryRecoveryObserver;
  presentFailure(error: LinkRegistryCommitError): void;
}

export interface LinkCoordinatorRequest {
  requestId: string;
  projectPath: string;
  options: LinkCoordinatorOptions;
  interaction: LinkInteraction;
  presentation: LinkCoordinatorPresentation;
  scopeCoordinatorPresentation: LinkScopeCoordinatorPresentation;
  scopePresentation: LinkScopePresentation;
  scopeProgress: LinkScopeProgressFactory;
  postCommitPresentation: LinkPostCommitPresentation;
  createRegistryRecoveryPresentation(transactionId: string): LinkRegistryRecoveryPresentationPort;
  checkForUpdates(): Promise<void>;
}

export type LinkCoordinatorResult =
  | {
      status: 'completed';
      requestId: string;
      projectRoot: string;
      transactionId: string;
      transactionStatus: 'committed';
      postCommit: LinkPostCommitResult;
    }
  | {
      status: 'dry-run-completed';
      requestId: string;
      projectRoot: string;
      transactionId: 'dry-run';
      transactionStatus: 'not-created';
    }
  | {
      status: 'cancelled';
      requestId: string;
      projectRoot: string;
      transactionId: string | 'not-created' | 'dry-run';
      transactionStatus: TransactionLog['status'] | 'not-created';
      stage: string;
      operation: string;
      recovery?: LinkCancellationRecoveryResult;
    };

export type LinkCoordinatorStage =
  | 'resolve-project-root'
  | 'load-config'
  | 'resolve-store'
  | 'prepare-registry'
  | 'load-registry'
  | 'select-platforms'
  | 'validate-project-path'
  | 'discover-configs'
  | 'discover-submodules'
  | 'preflight-dependency-graph'
  | 'prepare-project-registration'
  | 'start-project-transaction'
  | 'execute-scopes'
  | 'cancel-scopes'
  | 'commit-project-registry'
  | 'post-commit'
  | 'completed';

export interface LinkRegistryPreparationState {
  status: 'not-started' | 'read-only' | 'prepared' | 'failed';
  recoveredProjectTransactions: number | 'unknown';
  recoveredStoreChanges: number | 'unknown';
  recoveredCleanupGroups: number | 'unknown';
  recoveredStoreMigrations: number | 'unknown';
  migrationChanged: boolean | 'unknown';
}

export type LinkProjectRegistrationState =
  | 'not-started'
  | 'unchanged'
  | 'committing'
  | 'committed'
  | 'restored'
  | 'uncertain';

export type LinkStoreRegistryChanges = 'none' | 'possible-persisted';

export interface LinkRegistryCommitRecovery {
  memoryState: LinkRegistryMemoryState;
  fileState: LinkRegistryFileState;
}

export class LinkCoordinatorError extends Error {
  readonly requestId: string;
  readonly projectRoot: string;
  readonly stage: LinkCoordinatorStage | string;
  readonly operation: string;
  readonly transactionId: string | 'not-created';
  readonly transactionStatus: TransactionLog['status'] | 'not-created';
  readonly registryPreparation: LinkRegistryPreparationState;
  readonly projectRegistrationState: LinkProjectRegistrationState;
  readonly storeRegistryChanges: LinkStoreRegistryChanges;
  readonly registryCommitRecovery?: LinkRegistryCommitRecovery;
  readonly storeRecoveryState: LinkStoreRecoveryState | 'not-run' | 'failed-recovery-required';
  readonly originalError: unknown;

  constructor(input: {
    requestId: string;
    projectRoot: string;
    stage: LinkCoordinatorStage | string;
    operation: string;
    transactionId: string | 'not-created';
    transactionStatus: TransactionLog['status'] | 'not-created';
    registryPreparation: LinkRegistryPreparationState;
    projectRegistrationState: LinkProjectRegistrationState;
    storeRegistryChanges: LinkStoreRegistryChanges;
    registryCommitRecovery?: LinkRegistryCommitRecovery;
    storeRecoveryState: LinkCoordinatorError['storeRecoveryState'];
    originalError: unknown;
  }) {
    super(input.originalError instanceof Error ? input.originalError.message : String(input.originalError));
    this.name = 'LinkCoordinatorError';
    this.requestId = input.requestId;
    this.projectRoot = input.projectRoot;
    this.stage = input.stage;
    this.operation = input.operation;
    this.transactionId = input.transactionId;
    this.transactionStatus = input.transactionStatus;
    this.registryPreparation = input.registryPreparation;
    this.projectRegistrationState = input.projectRegistrationState;
    this.storeRegistryChanges = input.storeRegistryChanges;
    this.registryCommitRecovery = input.registryCommitRecovery;
    this.storeRecoveryState = input.storeRecoveryState;
    this.originalError = input.originalError;
  }
}

interface SelectedSubmodule extends SubmoduleConfig {
  selectedOptionalConfigs?: OptionalConfigInfo[];
}

interface CoordinatorTrace {
  stage: LinkCoordinatorStage | string;
  operation: string;
  projectRoot: string;
}

/**
 * 总协调器依赖的跨模块操作端口。测试通过替身核对顺序和恢复所有权，
 * 生产实现继续委托现有模块，不复制其内部算法。
 */
export interface LinkCoordinatorOperations {
  resolveProjectRoot: typeof resolveProjectRootPath;
  loadConfig: typeof config.load;
  checkConfigVersion: typeof config.checkConfigVersion;
  applyLogLevel(level: Parameters<typeof setLogLevel>[0]): void;
  applyProxy(proxy: Parameters<typeof setProxyConfig>[0]): void;
  /** 设置本次命令的下载时限（分钟），0 表示不限时。 */
  applyDownloadTimeout(minutes: number): void;
  getStorePath: typeof store.getStorePath;
  listPendingTransactions: typeof Transaction.getPendingTransactions;
  openRegistryReadOnly: typeof openRegistryReadOnly;
  prepareWriteRecovery(
    options: WriteRecoveryPreparationOptions
  ): Promise<WriteRecoveryPreparationResult>;
  discoverProjectConfigs: typeof findAllCodepacConfigs;
  discoverSubmodules: typeof findSubmoduleConfigs;
  stat(target: string): Promise<{ isDirectory(): boolean }>;
  createPlanningService(): LinkPlanningService;
  createTransaction(projectRoot: string, storePath: string): Transaction;
  createProjectCoordinator(
    transaction: Transaction,
    generalLayoutPolicy?: GeneralLayoutPolicy
  ): LinkProjectCoordinator;
  createLayoutCoordinator(): LinkLayoutConversionCoordinator;
  createScopeExecutor(): LinkScopeExecutor;
  executeScopes(
    request: LinkScopeCoordinatorRequest<LinkScopeRequest>
  ): Promise<LinkScopeCoordinatorResult>;
  commitRegistry(
    request: Parameters<LinkRegistryCommitter['commit']>[0]
  ): ReturnType<LinkRegistryCommitter['commit']>;
  executePostCommit(
    request: Parameters<LinkPostCommitCoordinator['execute']>[0]
  ): ReturnType<LinkPostCommitCoordinator['execute']>;
  createSpaceService(registry: RegistryManager, storePath: string): SpaceService;
  recoverStoreImports: typeof StoreImportService.recoverPending;
  getCleanStrategy(): ReturnType<typeof config.get<'cleanStrategy'>>;
  getUnreferencedThreshold(): ReturnType<typeof config.get<'unreferencedThreshold'>>;
  now(): Date;
}

export const defaultLinkCoordinatorOperations: LinkCoordinatorOperations = {
  resolveProjectRoot: (...args) => resolveProjectRootPath(...args),
  loadConfig: (...args) => config.load(...args),
  checkConfigVersion: (...args) => config.checkConfigVersion(...args),
  applyLogLevel: (level) => setLogLevel(level),
  applyProxy: (proxy) => setProxyConfig(proxy),
  applyDownloadTimeout: (minutes) => setDownloadTimeoutMinutes(minutes),
  getStorePath: (...args) => store.getStorePath(...args),
  listPendingTransactions: () => Transaction.getPendingTransactions(),
  openRegistryReadOnly: (...args) => openRegistryReadOnly(...args),
  prepareWriteRecovery: (options) => new WriteRecoveryCoordinator().prepare(options),
  discoverProjectConfigs: (...args) => findAllCodepacConfigs(...args),
  discoverSubmodules: (...args) => findSubmoduleConfigs(...args),
  stat: (target) => fs.stat(target),
  createPlanningService: () => new LinkPlanningService(),
  createTransaction: (projectRoot, storePath) => new Transaction(projectRoot, storePath),
  createProjectCoordinator: (transaction, generalLayoutPolicy) =>
    new LinkProjectCoordinator(transaction, generalLayoutPolicy),
  createLayoutCoordinator: () => new LinkLayoutConversionCoordinator(),
  createScopeExecutor: () => new LinkScopeExecutor(),
  executeScopes: (request) => new LinkScopeCoordinator<LinkScopeRequest>().execute(request),
  commitRegistry: (request) => new LinkRegistryCommitter().commit(request),
  executePostCommit: (request) => new LinkPostCommitCoordinator().execute(request),
  createSpaceService: (registry, storePath) => new SpaceService(registry, storePath),
  recoverStoreImports: (registry, storePath) => StoreImportService.recoverPending(registry, storePath),
  getCleanStrategy: () => config.get('cleanStrategy'),
  getUnreferencedThreshold: () => config.get('unreferencedThreshold'),
  now: () => new Date(),
};

/**
 * 拥有一次 link 请求的完整跨阶段顺序与恢复决策。
 * Store、Registry、单作用域和提交后算法继续委托既有服务。
 */
export class LinkCoordinator {
  constructor(
    private readonly operations: LinkCoordinatorOperations = defaultLinkCoordinatorOperations
  ) {}

  async execute(request: LinkCoordinatorRequest): Promise<LinkCoordinatorResult> {
    const trace: CoordinatorTrace = {
      stage: 'resolve-project-root',
      operation: 'resolve-project-root',
      projectRoot: path.resolve(request.projectPath),
    };
    const options = request.options;
    let tx: Transaction | undefined;
    let registry: RegistryManager | undefined;
    let storePath: string | undefined;
    let layoutCoordinator: LinkLayoutConversionCoordinator | undefined;
    let registryPreparation: LinkRegistryPreparationState = {
      status: 'not-started',
      recoveredProjectTransactions: 0,
      recoveredStoreChanges: 0,
      recoveredCleanupGroups: 0,
      recoveredStoreMigrations: 0,
      migrationChanged: false,
    };
    let projectRegistrationState: LinkProjectRegistrationState = 'not-started';
    let storeRegistryChanges: LinkStoreRegistryChanges = 'none';
    let registryCommitRecovery: LinkRegistryCommitRecovery | undefined;
    let storeRecoveryState: LinkCoordinatorError['storeRecoveryState'] = 'not-run';

    const reportStage = (stage: LinkCoordinatorStage | string, operation: string, project?: string): void => {
      trace.stage = stage;
      trace.operation = operation;
      if (project) trace.projectRoot = project;
      debug(
        `[link-coordinator] 阶段切换: requestId=${request.requestId}, project=${trace.projectRoot}, ` +
          `stage=${stage}, operation=${operation}, transaction=${tx?.id ?? 'not-created'}, ` +
          `transactionStatus=${tx?.getStatus() ?? 'not-created'}`
      );
    };

    debug(
      `[link-coordinator] 请求开始: requestId=${request.requestId}, inputProject=${request.projectPath}, ` +
        `resolvedInput=${trace.projectRoot}, platformSource=${options.platform?.length ? 'arguments' : 'interactive'}, ` +
        `platforms=${options.platform?.join(',') ?? 'none'}, configSource=${options.config?.length ? 'arguments' : 'interactive'}, ` +
        `configs=${options.config?.join(',') ?? 'none'}, download=${options.download}, dryRun=${options.dryRun}, ` +
        `yes=${options.yes}, interactive=${options.interactive}, submodules=${options.submodules}, ` +
        `skipActions=${options.skipAction?.join(',') ?? 'none'}, ` +
        `soft=${options.soft?.join(',') ?? 'none'}, hard=${options.hard?.join(',') ?? 'none'}, ` +
        `force=${options.force === true}`
    );

    try {
      const generalLayoutPolicy = createGeneralLayoutPolicy({
        soft: options.soft,
        hard: options.hard,
        force: options.force,
        yes: options.yes,
        interactive: options.interactive,
        dryRun: options.dryRun,
        confirmOverwrite: request.interaction.confirmGeneralOverwrite
          ? async (conflict) => {
              const result = await request.interaction.confirmGeneralOverwrite!({
                requestId: request.requestId,
                projectRoot: trace.projectRoot,
                stage: 'general-overwrite',
                ...conflict,
              });
              return result === true;
            }
          : undefined,
      });
      const root = await this.operations.resolveProjectRoot(request.projectPath);
      trace.projectRoot = root.normalizedPath;
      reportStage('load-config', 'load-runtime-config');
      const cfg = await this.operations.loadConfig({ migrate: !options.dryRun });
      if (options.dryRun && cfg && this.operations.checkConfigVersion(cfg) === 'migrate') {
        throw new Error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
      }
      if (cfg?.logLevel) this.operations.applyLogLevel(cfg.logLevel);
      if (cfg?.proxy) this.operations.applyProxy(cfg.proxy);
      const downloadTimeout = cfg?.downloadTimeout ?? DEFAULT_DOWNLOAD_TIMEOUT_MINUTES;
      this.operations.applyDownloadTimeout(downloadTimeout);
      const concurrency = cfg?.concurrency ?? 5;
      const gitLightweightDownload = cfg?.gitLightweightDownload ?? true;
      debug(
        `[link-coordinator] 运行配置加载完成: requestId=${request.requestId}, project=${root.normalizedPath}, ` +
          `stage=load-config, config=${cfg ? 'loaded' : 'missing'}, migrate=${!options.dryRun}, ` +
          `concurrency=${concurrency}, gitLightweightDownload=${gitLightweightDownload}, ` +
          `downloadTimeoutMinutes=${downloadTimeout === 0 ? 'unlimited' : downloadTimeout}, ` +
          `proxy=${cfg?.proxy ? 'configured' : 'none'}`
      );

      reportStage('resolve-store', 'load-store-path');
      storePath = await this.operations.getStorePath();
      reportStage('prepare-registry', options.dryRun
        ? 'open-registry-read-only'
        : 'recover-project-transactions');
      const preparedRegistry = await this.prepareRegistry(
        request,
        root.normalizedPath,
        storePath
      );
      registry = preparedRegistry.registry;
      storePath = preparedRegistry.storePath;
      registryPreparation = preparedRegistry.preparation;
      if (
        (registryPreparation.recoveredStoreChanges !== 'unknown' &&
          registryPreparation.recoveredStoreChanges > 0) ||
        (registryPreparation.recoveredCleanupGroups !== 'unknown' &&
          registryPreparation.recoveredCleanupGroups > 0) ||
        (registryPreparation.recoveredStoreMigrations !== 'unknown' &&
          registryPreparation.recoveredStoreMigrations > 0)
      ) {
        storeRegistryChanges = 'possible-persisted';
      }

      reportStage('load-registry', 'load-project-history');
      const existingProject = registry.getProjectByPath(root.normalizedPath);
      debug(
        `[link-coordinator] Registry 准备完成: requestId=${request.requestId}, project=${root.normalizedPath}, ` +
          `stage=load-registry, mode=${options.dryRun ? 'read-only' : 'write'}, ` +
          `projects=${registry.listProjects().length}, existingProject=${existingProject ? 'found' : 'none'}, ` +
          `rememberedPlatforms=${existingProject?.platforms?.join(',') ?? 'none'}`
      );

      reportStage('select-platforms', 'resolve-requested-platforms');
      const platforms = await this.selectPlatforms(request, root.normalizedPath, existingProject?.platforms);
      if (platforms === LINK_INTERACTION_CANCELLED) {
        reportStage('select-platforms', 'platform-selection-cancelled');
        request.presentation.present({ type: 'selection-cancelled' });
        return this.cancelledBeforeTransaction(request, root.normalizedPath, trace);
      }

      reportStage('validate-project-path', 'inspect-project-directory');
      await this.validateProjectPath(root.absolutePath);
      debug(
        `[link-coordinator] 项目目录检查完成: requestId=${request.requestId}, ` +
          `project=${root.normalizedPath}, stage=validate-project-path, output=directory-accessible`
      );

      reportStage('discover-configs', 'discover-project-configs');
      const discovery = root.configPath
        ? await this.operations.discoverProjectConfigs(path.dirname(root.configPath))
        : null;
      const selectedOptionalConfigs = await this.selectOptionalConfigs(
        request,
        root.normalizedPath,
        discovery?.optionalConfigs ?? [],
        existingProject?.optionalConfigs ?? []
      );
      if (selectedOptionalConfigs === LINK_INTERACTION_CANCELLED) {
        reportStage('discover-configs', 'optional-config-selection-cancelled');
        request.presentation.present({ type: 'selection-cancelled' });
        return this.cancelledBeforeTransaction(request, root.normalizedPath, trace);
      }
      const mainConfigPath = root.configPath;
      if (!mainConfigPath) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.DATAERR,
          message: '找不到 codepac-dep.json 配置文件，已搜索: 3rdparty, .',
        });
      }
      debug(
        `[link-coordinator] 项目配置选择完成: requestId=${request.requestId}, ` +
          `project=${root.normalizedPath}, stage=discover-configs, mainConfig=${mainConfigPath}, ` +
          `optionalAvailable=${discovery?.optionalConfigs.length ?? 0}, ` +
          `optionalSelected=${selectedOptionalConfigs.map((item) => item.name).join(',') || 'none'}`
      );

      reportStage('discover-submodules', 'discover-submodule-configs');
      const selectedSubmodules = await this.selectSubmodules(
        request,
        root.normalizedPath,
        platforms,
        existingProject?.submodules,
        existingProject?.submoduleOptionalConfigs
      );

      reportStage('preflight-dependency-graph', 'validate-store-content-requests');
      const planningService = this.operations.createPlanningService();
      const preflight = await planningService.prepare({
        projectRoot: root.normalizedPath,
        configPath: mainConfigPath,
        platforms,
        selection: {
          optionalConfigs: selectedOptionalConfigs.map((item) => item.name),
          submodules: selectedSubmodules.map((submodule) => ({
            relativePath: submodule.relativePath,
            optionalConfigs: submodule.selectedOptionalConfigs?.map((item) => item.name) ?? [],
          })),
          skipActionNames: options.skipAction ?? [],
        },
      });
      debug(
        `[link-coordinator] 事务前计划完成: requestId=${request.requestId}, ` +
          `project=${root.normalizedPath}, stage=preflight-dependency-graph, nodes=${preflight.nodes.length}, ` +
          `diagnostics=${preflight.diagnostics.length}, requestConflicts=${preflight.requestConflicts.length}, ` +
          `deferredDiagnostics=${preflight.deferredDiagnostics.length}, ` +
          `output=${preflight.requestConflicts.length > 0 ? 'failed' : 'continue'}`
      );
      if (preflight.requestConflicts.length > 0) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.DATAERR,
          message: preflight.requestConflicts.map((item) => item.message).join('; '),
        });
      }
      const dependencyRequests = new DependencyRequestTracker();
      const trackerConflicts = dependencyRequests.registerAll(preflight.nodes);
      const blockingTrackerConflicts = trackerConflicts.filter(
        (conflict) => conflict.severity === 'error'
      );
      if (blockingTrackerConflicts.length > 0) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.DATAERR,
          message: blockingTrackerConflicts.map((item) => item.message).join('; '),
        });
      }
      const onlySelection = resolveLinkOnlySelection(options.only, preflight.nodes);
      if (onlySelection) {
        debug(
          `[link-coordinator] --only 选择完成: requestId=${request.requestId}, ` +
            `project=${root.normalizedPath}, libs=${[...onlySelection.libs].join(',')}, ` +
            `roots=${onlySelection.roots.map((item) => `${item.scope ?? 'main'}:${item.linkedPath}`).join(',')}, ` +
            `existingProject=${existingProject ? 'found' : 'none'}, action=link-selected-only`
        );
      }
      // --only 结束时用它核对未处理的依赖，全部已同步才更新 .cache 配置快照。
      const onlyRemainder = onlySelection
        ? resolveLinkOnlyRemainder(onlySelection, {
            projectRoot: root.normalizedPath,
            nodes: preflight.nodes,
            diagnostics: preflight.deferredDiagnostics,
            registered: existingProject?.dependencies ?? [],
          })
        : undefined;

      reportStage('prepare-project-registration', 'normalize-project-registration');
      const replacements = this.prepareProjectRegistration(
        request,
        registry,
        root.absolutePath,
        root.normalizedPath,
        mainConfigPath
      );
      const projectHash = registry.hashPath(root.normalizedPath);

      layoutCoordinator = this.operations.createLayoutCoordinator();
      let projectCoordinator: LinkProjectCoordinator | undefined;
      if (!options.dryRun) {
        tx = this.operations.createTransaction(root.normalizedPath, storePath);
        projectCoordinator = this.operations.createProjectCoordinator(tx, generalLayoutPolicy);
        reportStage('start-project-transaction', 'begin-project-transaction');
        await tx.begin();
        debug(
          `[link-coordinator] 项目事务开始: requestId=${request.requestId}, ` +
            `project=${root.normalizedPath}, transaction=${tx.id}, state=${tx.getStatus()}`
        );
      }
      const registrySnapshot = options.dryRun ? undefined : registry.snapshotPersistedState();
      debug(
        `[link-coordinator] 作用域执行输入准备完成: requestId=${request.requestId}, ` +
          `project=${root.normalizedPath}, transaction=${tx?.id ?? 'dry-run'}, ` +
          `platforms=${platforms.join(',')}, mainConfig=${mainConfigPath}, ` +
          `optionalConfigs=${selectedOptionalConfigs.length}, submodules=${selectedSubmodules.length}, ` +
          `snapshot=${registrySnapshot ? 'persisted-state' : 'none'}`
      );

      reportStage('execute-scopes', 'execute-main-and-submodule-scopes');
      if (!options.dryRun) storeRegistryChanges = 'possible-persisted';
      const scopeExecutor = this.operations.createScopeExecutor();
      const generalQueue = layoutCoordinator.generalQueue;
      const platformQueue = layoutCoordinator.platformQueue;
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
        registry: registry!,
        tx,
        projectCoordinator,
        projectRoot: root.normalizedPath,
        storePath: storePath!,
        download: options.download,
        dryRun,
        yes: options.yes,
        interactive: options.interactive,
        concurrency,
        gitLightweightDownload,
        unverifiedLocalStrategy: cfg?.unverifiedLocalStrategy ?? 'download',
        optionalConfigs,
        scope,
        skipActions: options.skipAction ?? [],
        generalLayoutPolicy,
        onlyLibs: onlySelection?.libs,
        onlyRemainder,
        generalLayoutConversions: generalQueue,
        platformLayoutConversions: platformQueue,
        dependencyRequests,
        planningService,
        interaction: request.interaction,
        presentation: request.scopePresentation,
        progress: request.scopeProgress,
        reportStage: (stage, operation) => reportStage(stage, operation),
      });
      const scopeResult = await this.operations.executeScopes({
        requestId: `${request.requestId}:${projectHash}:${tx?.id ?? 'dry-run'}:scopes`,
        projectRoot: root.normalizedPath,
        transactionId: tx?.id ?? 'dry-run',
        dryRun: options.dryRun,
        mainRequest: createScopeRequest(
          '主项目', mainConfigPath, platforms, true, selectedOptionalConfigs
        ),
        submodules: selectedSubmodules.map((submodule) => ({
          scopeName: submodule.name,
          scopePath: submodule.relativePath,
          createRequest: (finalLinkPlatforms, dryRun) => createScopeRequest(
            submodule.name,
            submodule.configPath,
            finalLinkPlatforms,
            false,
            submodule.selectedOptionalConfigs,
            submodule.relativePath,
            dryRun
          ),
        })),
        executeScope: (scopeRequest) => scopeExecutor.execute(scopeRequest),
        presentation: request.scopeCoordinatorPresentation,
      });
      debug(
        `[link-coordinator] 作用域执行返回: requestId=${request.requestId}, ` +
          `project=${root.normalizedPath}, transaction=${tx?.id ?? 'dry-run'}, ` +
          `result=${scopeResult.status}, transactionStatus=${tx?.getStatus() ?? 'not-created'}`
      );

      if (scopeResult.status === 'cancelled') {
        reportStage('cancel-scopes', `recover-cancelled-scope:${scopeResult.cancellation.result.stage}`);
        if (options.dryRun) {
          return {
            status: 'cancelled',
            requestId: request.requestId,
            projectRoot: root.normalizedPath,
            transactionId: 'dry-run',
            transactionStatus: 'not-created',
            stage: scopeResult.cancellation.result.stage,
            operation: trace.operation,
          };
        }
        if (!tx) throw new Error('取消恢复缺少项目事务上下文');
        const recovery = await this.recoverCancellation(
          request,
          root.normalizedPath,
          tx,
          registry,
          registrySnapshot,
          layoutCoordinator,
          scopeResult.cancellation
        );
        if (recovery.failures.length > 0) {
          const detail = recovery.failures.map((failure) =>
            `${failure.operation}${failure.participant ? `:${failure.participant}` : ''}=${failure.message}`
          ).join('; ');
          const failure = new CommandFailure({
            exitCode: EXIT_CODES.IOERR,
            message: `取消链接时恢复未完成: transaction=${tx.id}, failures=${recovery.failures.length}, detail=${detail}`,
          });
          throw this.createError(
            request,
            trace,
            tx,
            registryPreparation,
            recovery.registryMemoryRestored ? 'not-started' : 'uncertain',
            storeRegistryChanges,
            undefined,
            'not-run',
            failure
          );
        }
        debug(
          `[link-scope] 整体链接取消完成: request=${request.requestId}, ` +
            `project=${root.normalizedPath}, transaction=${tx.id}, ` +
            `scope=${scopeResult.cancellation.scopePath}, ` +
            `remainingScopes=skipped, registryCommit=skipped, output=cancelled`
        );
        return {
          status: 'cancelled',
          requestId: request.requestId,
          projectRoot: root.normalizedPath,
          transactionId: tx.id,
          transactionStatus: tx.getStatus(),
          stage: scopeResult.cancellation.result.stage,
          operation: trace.operation,
          recovery,
        };
      }
      if (scopeResult.status === 'dry-run-completed') {
        reportStage('completed', 'render-dry-run-result');
        debug(
          `[link-coordinator] 请求完成: requestId=${request.requestId}, ` +
            `project=${root.normalizedPath}, transaction=not-created, ` +
            'transactionStatus=not-created, registrySaved=false, postCommit=false, output=dry-run-completed'
        );
        return {
          status: 'dry-run-completed',
          requestId: request.requestId,
          projectRoot: root.normalizedPath,
          transactionId: 'dry-run',
          transactionStatus: 'not-created',
        };
      }

      if (!tx || !projectCoordinator) {
        throw new Error('非预演链接缺少项目事务上下文');
      }

      reportStage('commit-project-registry', 'commit-project-registry');
      projectRegistrationState = 'committing';
      const registryRecoveryPresentation = request.createRegistryRecoveryPresentation(tx.id);
      let commitResult: LinkRegistryCommitResult;
      try {
        commitResult = await this.operations.commitRegistry({
          requestId: `${request.requestId}:${projectHash}:${tx.id}`,
          projectHash,
          project: {
            path: root.normalizedPath,
            configPath: getRelativeConfigPath(root.normalizedPath, mainConfigPath),
            lastLinked: this.operations.now().toISOString(),
            platforms: scopeResult.mainResult.finalLinkPlatforms,
            optionalConfigs: selectedOptionalConfigs.length > 0
              ? selectedOptionalConfigs.map((item) => item.name)
              : undefined,
            submodules: selectedSubmodules.length > 0
              ? selectedSubmodules.map((item) => item.relativePath)
              : undefined,
            submoduleOptionalConfigs: buildSubmoduleOptionalConfigState(selectedSubmodules),
            // --only 不改变项目级选择：平台取并集，可选配置与 submodule 记忆保持原值。
            ...(onlySelection && existingProject
              ? {
                  platforms: [...new Set([
                    ...existingProject.platforms,
                    ...scopeResult.mainResult.finalLinkPlatforms,
                  ])],
                  optionalConfigs: existingProject.optionalConfigs,
                  submodules: existingProject.submodules,
                  submoduleOptionalConfigs: existingProject.submoduleOptionalConfigs,
                }
              : {}),
          },
          existingProject,
          onlySelection,
          replacements,
          scopes: [
            scopeReferences('主项目', scopeResult.mainResult),
            ...scopeResult.subResults.map((result, index) =>
              scopeReferences(selectedSubmodules[index].name, result)
            ),
          ],
          storePath,
          registry,
          transaction: tx,
          projectCoordinator,
          layoutCoordinator,
          observeRecovery: registryRecoveryPresentation.observe,
        });
      } catch (error) {
        if (error instanceof LinkRegistryCommitError) {
          registryCommitRecovery = {
            memoryState: error.registryMemoryState,
            fileState: error.registryFileState,
          };
          projectRegistrationState = this.projectRegistrationStateAfterCommitFailure(error);
          storeRecoveryState = error.storeRecovery;
          debug(
            `[link-coordinator] Registry 提交失败: requestId=${request.requestId}, ` +
              `project=${root.normalizedPath}, transaction=${tx.id}, stage=${error.stage}, ` +
              `operation=${error.operation}, transactionStatus=${error.transactionStatus}, ` +
              `registryMemory=${error.registryMemoryState}, registryFile=${error.registryFileState}, ` +
              `storeRecovery=${error.storeRecovery}, recoveryOwnedBy=registry-committer`
          );
          this.safePresent(request, root.normalizedPath, tx.id, {
            type: 'registry-commit-failed',
            error,
          });
          this.safeRegistryFailurePresentation(
            request,
            root.normalizedPath,
            tx.id,
            registryRecoveryPresentation,
            error
          );
          await this.cleanupLayoutQueues(
            request,
            root.normalizedPath,
            tx.id,
            layoutCoordinator,
            'registry-commit-failure'
          );
        }
        throw error;
      }
      projectRegistrationState = 'committed';
      debug(
        `[link-coordinator] Registry 提交返回摘要: requestId=${request.requestId}, ` +
          `project=${root.normalizedPath}, transaction=${tx.id}, transactionStatus=${tx.getStatus()}, ` +
          `added=${commitResult.references.added.length}, removed=${commitResult.references.removed.length}, ` +
          `retained=${commitResult.references.retained.length}, conversions=${commitResult.conversions.length}, ` +
          `commitCall=${commitResult.commitCall}`
      );
      if (commitResult.commitCall === 'threw-after-commit') {
        logLinkRegistryResultSafely(
          () => debug(
            `[link-coordinator] 事务提交调用异常但状态已提交: requestId=${request.requestId}, ` +
              `project=${root.normalizedPath}, transaction=${tx!.id}, status=${tx!.getStatus()}, ` +
              `action=continue-post-commit, message=${commitResult.deferredIssue instanceof Error
                ? commitResult.deferredIssue.message
                : String(commitResult.deferredIssue)}`
          ),
          `link-coordinator-commit-deferred:${commitResult.requestId}`
        );
      }
      if (tx.getStatus() !== 'committed') {
        throw new Error(`项目事务提交返回后状态异常: transaction=${tx.id}, status=${tx.getStatus()}`);
      }

      reportStage('post-commit', 'finalize-layout-capacity-and-update-check');
      let postCommit: LinkPostCommitResult;
      try {
        postCommit = await this.operations.executePostCommit({
          requestId: `${request.requestId}:${projectHash}:${tx.id}:post-commit`,
          projectRoot: root.normalizedPath,
          projectHash,
          transactionId: tx.id,
          mainScope: { scopeName: '主项目', scopePath: 'main', result: scopeResult.mainResult },
          submodules: scopeResult.subResults.map((result, index) => ({
            scopeName: selectedSubmodules[index].name,
            scopePath: selectedSubmodules[index].relativePath,
            result,
          })),
          conversions: commitResult.conversions,
          layoutCoordinator,
          storePath,
          spaceService: this.operations.createSpaceService(registry, storePath),
          interaction: request.interaction,
          presentation: request.postCommitPresentation,
          settings: {
            getCleanStrategy: () => this.operations.getCleanStrategy(),
            getUnreferencedThreshold: () => this.operations.getUnreferencedThreshold(),
            isInteractive: () => options.interactive,
            assumeYes: () => options.yes,
          },
          updateChecker: { check: request.checkForUpdates },
        });
      } catch (error) {
        this.safePresent(
          request,
          root.normalizedPath,
          tx.id,
          error instanceof LinkPostCommitError
            ? { type: 'post-commit-failed', error }
            : { type: 'committed-followup-failed' }
        );
        throw error;
      }
      debug(
        `[link-coordinator] 提交后返回摘要: requestId=${request.requestId}, ` +
          `project=${root.normalizedPath}, transaction=${tx.id}, transactionStatus=${tx.getStatus()}, ` +
          `status=${postCommit.status}, totalLinked=${postCommit.completion.totalLinked}, ` +
          `physicalBytes=${postCommit.space.physicalBytes}, ` +
          `capacityCleanup=${postCommit.capacityCleanup.status}`
      );
      reportStage('completed', 'link-project-completed');
      debug(
        `[link-coordinator] 请求完成: requestId=${request.requestId}, project=${root.normalizedPath}, ` +
          `transaction=${tx.id}, transactionStatus=${tx.getStatus()}, ` +
          `projectRegistration=${projectRegistrationState}, storeRegistryChanges=${storeRegistryChanges}, ` +
          `layoutState=completed, capacityState=${postCommit.capacityCleanup.status}, ` +
          'output=completed'
      );
      return {
        status: 'completed',
        requestId: request.requestId,
        projectRoot: root.normalizedPath,
        transactionId: tx.id,
        transactionStatus: 'committed',
        postCommit,
      };
    } catch (error) {
      if (error instanceof LinkCoordinatorError) throw error;
      if (error instanceof WriteRecoveryCoordinatorError) {
        registryPreparation = this.registryPreparationAfterFailure(error);
        if (
          error.progress.stage === 'recover-store-changes' ||
          error.progress.stage === 'recover-cleanup' ||
          error.progress.stage === 'recover-store-migrations' ||
          (registryPreparation.recoveredStoreChanges !== 'unknown' &&
            registryPreparation.recoveredStoreChanges > 0) ||
          (registryPreparation.recoveredCleanupGroups !== 'unknown' &&
            registryPreparation.recoveredCleanupGroups > 0) ||
          (registryPreparation.recoveredStoreMigrations !== 'unknown' &&
            registryPreparation.recoveredStoreMigrations > 0)
        ) {
          storeRegistryChanges = 'possible-persisted';
        }
      }
      if (error instanceof LinkRegistryCommitError) {
        throw this.createError(
          request,
          trace,
          tx,
          registryPreparation,
          projectRegistrationState,
          storeRegistryChanges,
          registryCommitRecovery,
          storeRecoveryState,
          error
        );
      }
      if (tx?.getStatus() === 'committed') {
        if (error instanceof LinkPostCommitError) {
          const commandStage = toLinkPostCommitCommandStage(error);
          debug(
            `[link] 链接事务提交后的处理失败: requestId=${request.requestId}, ` +
              `project=${trace.projectRoot}, transaction=${tx.id}, stage=${commandStage}, ` +
              `failedOperation=${error.operation}, projectTransaction=committed, ` +
              `projectRegistration=${projectRegistrationState}, ` +
              `storeRegistryChanges=${storeRegistryChanges}, ` +
              `storeState=layout:${error.layoutState},capacity:${error.capacityState}, ` +
              `message=${error.originalError instanceof Error
                ? error.originalError.message
                : String(error.originalError)}`
          );
        }
        debug(
          `[link-coordinator] 已提交后失败: requestId=${request.requestId}, project=${trace.projectRoot}, ` +
            `transaction=${tx.id}, stage=${trace.stage}, operation=${trace.operation}, ` +
            `transactionStatus=committed, action=preserve-project-and-registry, ` +
            `message=${error instanceof Error ? error.message : String(error)}`
        );
        // 提交后协调器已经完成自身失败清理；这里只补充处理协调器外部的已提交异常。
        if (!(error instanceof LinkPostCommitError)) {
          await this.cleanupLayoutQueues(
            request,
            trace.projectRoot,
            tx.id,
            layoutCoordinator,
            'committed-followup-failure'
          );
        }
        throw this.createError(
          request,
          trace,
          tx,
          registryPreparation,
          projectRegistrationState,
          storeRegistryChanges,
          registryCommitRecovery,
          storeRecoveryState,
          error
        );
      }

      let rollbackOutcome: 'not-required' | 'completed' | 'incomplete' = 'not-required';
      let projectRollbackComplete = options.dryRun;
      if (tx && !options.dryRun) {
        projectRollbackComplete = await this.rollbackFailedTransaction(
          request,
          trace,
          tx,
          registry,
          storePath
        );
        rollbackOutcome = projectRollbackComplete ? 'completed' : 'incomplete';
        if (projectRegistrationState === 'committing') {
          projectRegistrationState = projectRollbackComplete ? 'restored' : 'uncertain';
        }
        if (projectRollbackComplete && registry && storePath) {
          try {
            const recovered = await this.operations.recoverStoreImports(registry, storePath);
            storeRecoveryState = recovered > 0 ? `completed:${recovered}` : 'completed-no-pending';
            debug(
              `[link-coordinator] Store 恢复完成: requestId=${request.requestId}, ` +
                `project=${trace.projectRoot}, transaction=${tx.id}, recovered=${recovered}`
            );
          } catch (recoveryError) {
            storeRecoveryState = 'failed-recovery-required';
            this.safePresent(request, trace.projectRoot, tx.id, {
              type: 'store-recovery-failed',
              transactionId: tx.id,
              message: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
            });
          }
        }
      }
      await this.cleanupLayoutQueues(
        request,
        trace.projectRoot,
        tx?.id ?? 'not-created',
        layoutCoordinator,
        'transaction-failure'
      );
      this.presentStoreConflictHint(request, trace.projectRoot, tx?.id ?? 'not-created', error);
      debug(
        `[link-coordinator] 请求失败: requestId=${request.requestId}, project=${trace.projectRoot}, ` +
          `stage=${trace.stage}, operation=${trace.operation}, failedOperation=${trace.operation}, ` +
          `transaction=${tx?.id ?? 'not-created'}, ` +
          `transactionStatus=${tx?.getStatus() ?? 'not-created'}, ` +
          `registryPreparation=${registryPreparation.status}, ` +
          `recoveredProjectTransactions=${registryPreparation.recoveredProjectTransactions}, ` +
          `recoveredStoreChanges=${registryPreparation.recoveredStoreChanges}, ` +
          `recoveredCleanupGroups=${registryPreparation.recoveredCleanupGroups}, ` +
          `recoveredStoreMigrations=${registryPreparation.recoveredStoreMigrations}, ` +
          `migrationChanged=${registryPreparation.migrationChanged}, ` +
          `projectRegistration=${projectRegistrationState}, storeRegistryChanges=${storeRegistryChanges}, ` +
          `registryCommitRecovery=${registryCommitRecovery
            ? `${registryCommitRecovery.memoryState}/${registryCommitRecovery.fileState}`
            : 'not-applicable'}, ` +
          `storeRecovery=${storeRecoveryState}, ` +
          `rollback=${rollbackOutcome}, ` +
          `message=${error instanceof Error ? error.message : String(error)}, output=failed`
      );
      throw this.createError(
        request,
        trace,
        tx,
        registryPreparation,
        projectRegistrationState,
        storeRegistryChanges,
        registryCommitRecovery,
        storeRecoveryState,
        error
      );
    }
  }

  private async prepareRegistry(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    storePath: string
  ): Promise<{
    registry: RegistryManager;
    storePath: string;
    preparation: LinkRegistryPreparationState;
  }> {
    if (request.options.dryRun) {
      const pending = await this.operations.listPendingTransactions();
      debug(
        `[link-coordinator] dry-run Registry 只读准备: requestId=${request.requestId}, ` +
          `project=${projectRoot}, pendingTransactions=${pending.length}, ` +
          'recovery=false, migration=false, transactionCreated=false'
      );
      return {
        registry: await this.operations.openRegistryReadOnly({ command: 'link-dry-run' }),
        storePath,
        preparation: {
          status: 'read-only',
          recoveredProjectTransactions: 0,
          recoveredStoreChanges: 0,
          recoveredCleanupGroups: 0,
          recoveredStoreMigrations: 0,
          migrationChanged: false,
        },
      };
    }
    let recoveryInProgress = false;
    let recoveryTransactionId = 'not-started';
    try {
      const preparation = await this.operations.prepareWriteRecovery({
        command: 'link',
        transactionRecovery: {
          onRecoveryStart: (transaction) => {
            recoveryInProgress = true;
            recoveryTransactionId = transaction.id;
            this.safePresent(request, projectRoot, transaction.id, {
              type: 'historical-transaction-recovery-started',
              transactionId: transaction.id,
            });
          },
          onRecoveryComplete: (transaction) => {
            recoveryInProgress = false;
            this.safePresent(request, projectRoot, transaction.id, {
              type: 'historical-transaction-recovery-completed',
            });
          },
          onRecoveryFailure: (transaction, errors) => {
            for (const detail of errors) {
              this.safePresent(request, projectRoot, transaction.id, {
                type: 'historical-transaction-recovery-failed',
                transactionId: transaction.id,
                detail,
              });
            }
          },
        },
      });
      debug(
        `[link-coordinator] Registry 写入准备完成: requestId=${request.requestId}, project=${projectRoot}, ` +
          `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
          `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
          `recoveredCleanupGroups=${preparation.recoveredCleanupGroups}, ` +
          `recoveredStoreMigrations=${preparation.recoveredStoreMigrations}, ` +
          `initialStore=${preparation.initialStorePath}, store=${preparation.storePath}, ` +
          `registryMigrated=${preparation.registryMigration.changed}`
      );
      return {
        registry: preparation.registry,
        storePath: preparation.storePath,
        preparation: {
          status: 'prepared',
          recoveredProjectTransactions: preparation.recoveredProjectTransactions,
          recoveredStoreChanges: preparation.recoveredStoreChanges,
          recoveredCleanupGroups: preparation.recoveredCleanupGroups,
          recoveredStoreMigrations: preparation.recoveredStoreMigrations,
          migrationChanged: preparation.registryMigration.changed,
        },
      };
    } catch (error) {
      if (recoveryInProgress) {
        this.safePresent(request, projectRoot, recoveryTransactionId, {
          type: 'historical-transaction-recovery-aborted',
          message: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    }
  }

  private async selectPlatforms(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    remembered?: string[]
  ): Promise<string[] | typeof LINK_INTERACTION_CANCELLED> {
    const options = request.options;
    if (options.platform?.length) return parsePlatformArgs(options.platform);
    if (!options.yes && options.interactive) {
      const selected = await request.interaction.selectPlatforms({
        requestId: `${request.requestId}:platforms`,
        projectRoot,
        stage: 'select-platforms',
        remembered,
      });
      if (selected === LINK_INTERACTION_CANCELLED) return selected;
      if (selected.length === 0) {
        throw new CommandFailure({ exitCode: EXIT_CODES.MISUSE, message: '至少需要选择一个平台' });
      }
      return selected;
    }
    request.presentation.present({ type: 'platform-required-hint' });
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: '非交互模式下必须使用 -p 指定平台',
    });
  }

  private async validateProjectPath(projectPath: string): Promise<void> {
    try {
      const stat = await this.operations.stat(projectPath);
      if (!stat.isDirectory()) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.NOINPUT,
          message: `路径不是目录: ${projectPath}`,
        });
      }
    } catch (error) {
      if (error instanceof CommandFailure) throw error;
      throw new CommandFailure({
        exitCode: EXIT_CODES.NOINPUT,
        message: isPathMissingError(error)
          ? `路径不存在: ${projectPath}`
          : `项目路径无法访问: path=${projectPath}, code=${(error as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
            `message=${(error as Error).message}`,
        cause: error,
      });
    }
  }

  private async selectOptionalConfigs(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    configs: OptionalConfigInfo[],
    remembered: string[]
  ): Promise<OptionalConfigInfo[] | typeof LINK_INTERACTION_CANCELLED> {
    if (configs.length === 0) return [];
    const options = request.options;
    if (options.config?.length) {
      const selected: OptionalConfigInfo[] = [];
      for (const name of options.config) {
        const found = configs.find((item) => item.name === name);
        if (!found) {
          request.presentation.present({ type: 'available-configs', names: configs.map((item) => item.name) });
          throw new CommandFailure({
            exitCode: EXIT_CODES.MISUSE,
            message: `找不到指定的配置名称: ${name}`,
          });
        }
        selected.push(found);
      }
      return selected;
    }
    if (options.yes) return [];
    if (options.interactive) {
      const selectionOptions: SelectOptionalConfigsOptions = {
        isTTY: true,
        specifiedConfigs: remembered,
      };
      return request.interaction.selectOptionalConfigs({
        requestId: `${request.requestId}:optional-configs`,
        projectRoot,
        stage: 'select-optional-configs',
        configs,
        options: selectionOptions,
      });
    }
    request.presentation.present({
      type: 'available-configs',
      names: configs.map((item) => item.name),
      example: configs[0].name,
    });
    request.presentation.present({ type: 'optional-config-required-hint' });
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: '发现可选配置，非交互模式下必须使用 --config 指定配置名称，或使用 --yes 跳过可选配置',
    });
  }

  private async selectSubmodules(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    platforms: string[],
    rememberedSubmodules?: string[],
    rememberedOptionalConfigs?: Record<string, string[]>
  ): Promise<SelectedSubmodule[]> {
    if (!request.options.submodules) return [];
    const codepacPlatforms = [...new Set(platforms.map((platform) => getBaseKeyForCodepac(platform)))];
    const configs = await this.operations.discoverSubmodules(projectRoot, '', 0, codepacPlatforms);
    if (configs.length === 0) return [];

    let selected: SelectedSubmodule[];
    if (request.options.yes) {
      selected = configs.map((item) => ({ ...item }));
    } else if (request.options.interactive) {
      request.presentation.present({ type: 'submodule-selection-started' });
      const paths = await request.interaction.selectSubmodules({
        requestId: `${request.requestId}:submodule-selection`,
        projectRoot,
        stage: 'select-submodules',
        candidates: configs.map((item) => ({
          name: item.name,
          relativePath: item.relativePath,
          dependencyCount: item.depCount,
        })),
        remembered: rememberedSubmodules,
      });
      // 子模块列表取消沿用历史行为：本次不选择子模块，主项目继续链接。
      if (paths === LINK_INTERACTION_CANCELLED) return [];
      selected = configs
        .filter((item) => paths.includes(item.relativePath))
        .map((item) => ({ ...item }));
    } else {
      request.presentation.present({
        type: 'submodules-detected-noninteractive',
        names: configs.map((item) => item.name),
      });
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: '发现 git submodule 依赖，非交互模式下必须使用 --yes 或 --no-submodules',
      });
    }

    for (const submodule of selected) {
      if (submodule.optionalConfigs.length === 0) continue;
      const remembered = rememberedOptionalConfigs?.[submodule.relativePath] ?? [];
      if (request.options.yes) {
        submodule.selectedOptionalConfigs = submodule.optionalConfigs.filter((item) =>
          remembered.includes(item.name)
        );
        continue;
      }
      request.presentation.present({
        type: 'submodule-optional-config-selection-started',
        submoduleName: submodule.name,
      });
      const chosen = await request.interaction.selectOptionalConfigs({
        requestId: `${request.requestId}:submodule:${submodule.relativePath}:optional-configs`,
        projectRoot,
        scopeName: submodule.relativePath,
        stage: 'select-submodule-optional-configs',
        configs: submodule.optionalConfigs,
        options: { isTTY: true, specifiedConfigs: remembered },
      });
      // 单个子模块的可选配置取消只保留该子模块的空选择，继续后续子模块。
      if (chosen === LINK_INTERACTION_CANCELLED) continue;
      submodule.selectedOptionalConfigs = chosen;
    }
    return selected;
  }

  private prepareProjectRegistration(
    request: LinkCoordinatorRequest,
    registry: RegistryManager,
    absolutePath: string,
    normalizedPath: string,
    mainConfigPath: string
  ): Array<{ projectHash: string; path: string; reason: 'normalized-path' | 'duplicate-config' }> {
    const replacements = new Map<string, { path: string; reason: 'normalized-path' | 'duplicate-config' }>();
    if (normalizedPath !== absolutePath) {
      request.presentation.present({ type: 'project-path-normalized', from: absolutePath, to: normalizedPath });
      const oldHash = registry.hashPath(absolutePath);
      const oldProject = registry.getProject(oldHash);
      if (oldProject) {
        request.presentation.present({ type: 'project-registration-migrating' });
        replacements.set(oldHash, { path: oldProject.path, reason: 'normalized-path' });
      }
    }
    const configPath = path.resolve(
      normalizedPath,
      getRelativeConfigPath(normalizedPath, mainConfigPath)
    );
    for (const project of registry.listProjects()) {
      if (pathsEqual(project.path, normalizedPath)) continue;
      if (pathsEqual(path.resolve(project.path, project.configPath), configPath)) {
        request.presentation.present({
          type: 'duplicate-registration-removed',
          projectPath: project.path,
        });
        replacements.set(registry.hashPath(project.path), {
          path: project.path,
          reason: 'duplicate-config',
        });
      }
    }
    return [...replacements].map(([projectHash, replacement]) => ({ projectHash, ...replacement }));
  }

  private async recoverCancellation(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    tx: Transaction,
    registry: RegistryManager,
    snapshot: ReturnType<RegistryManager['snapshotPersistedState']> | undefined,
    layoutCoordinator: LinkLayoutConversionCoordinator,
    context: LinkScopeCancellationContext
  ): Promise<LinkCancellationRecoveryResult> {
    const generalPending = this.readCancellationQueueCount(
      request,
      projectRoot,
      tx.id,
      'general-layout-downloads',
      () => layoutCoordinator.generalQueue.list().length
    );
    const platformPending = this.readCancellationQueueCount(
      request,
      projectRoot,
      tx.id,
      'platform-layout-downloads',
      () => layoutCoordinator.platformQueue.list().length
    );
    debug(
      `[link-coordinator] 取消恢复开始: requestId=${request.requestId}, project=${projectRoot}, ` +
        `transaction=${tx.id}, transactionStatus=${tx.getStatus()}, scope=${context.scopePath}, ` +
        `scopeName=${context.result.scopeName}, stage=${context.result.stage}, reason=${context.result.reason}, ` +
        `completedSubmodules=${context.completedSubmodules.join(',') || 'none'}, ` +
        `remainingSubmodules=${context.remainingSubmodules.join(',') || 'none'}, ` +
        `generalQueue=${generalPending}, platformQueue=${platformPending}`
    );
    return recoverCancelledLink({
      project: projectRoot,
      transactionId: tx.id,
      scopeName: context.result.scopeName,
      stage: context.result.stage,
      reason: context.result.reason,
      rollback: () => tx.rollback(),
      restoreRegistry: () => {
        if (!snapshot) throw new Error('取消恢复快照不存在');
        registry.restoreState(snapshot);
      },
      cleanups: [
        {
          name: 'general-layout-downloads',
          pendingCount: generalPending,
          cleanup: () => layoutCoordinator.generalQueue.cleanup({ strict: true }),
        },
        {
          name: 'platform-layout-downloads',
          pendingCount: platformPending,
          cleanup: () => layoutCoordinator.platformQueue.cleanup({ strict: true }),
        },
      ],
    });
  }

  private readCancellationQueueCount(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    transactionId: string,
    participant: 'general-layout-downloads' | 'platform-layout-downloads',
    read: () => number
  ): number | 'unknown' {
    try {
      return read();
    } catch (error) {
      debug(
        `[link-coordinator] 取消恢复队列状态读取异常: requestId=${request.requestId}, ` +
          `project=${projectRoot}, transaction=${transactionId}, participant=${participant}, ` +
          `error=${error instanceof Error ? error.message : String(error)}, ` +
          'action=continue-cancellation-recovery'
      );
      return 'unknown';
    }
  }

  /** 失败收尾中的两个下载队列相互独立；任何一个失败都不能阻止另一个执行。 */
  private async cleanupLayoutQueues(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    transactionId: string,
    coordinator: LinkLayoutConversionCoordinator | undefined,
    context: 'registry-commit-failure' | 'committed-followup-failure' | 'transaction-failure'
  ): Promise<void> {
    if (!coordinator) return;
    const participants = [
      { name: 'general-layout-downloads', cleanup: () => coordinator.generalQueue.cleanup() },
      { name: 'platform-layout-downloads', cleanup: () => coordinator.platformQueue.cleanup() },
    ] as const;
    const results = await Promise.allSettled(participants.map((participant) => participant.cleanup()));
    results.forEach((result, index) => {
      const participant = participants[index];
      if (result.status === 'fulfilled') {
        debug(
          `[link-coordinator] 失败收尾队列清理完成: requestId=${request.requestId}, ` +
            `project=${projectRoot}, transaction=${transactionId}, ` +
            `context=${context}, participant=${participant.name}, output=cleaned`
        );
        return;
      }
      debug(
        `[link-coordinator] 失败收尾队列清理失败: requestId=${request.requestId}, ` +
          `project=${projectRoot}, transaction=${transactionId}, ` +
          `context=${context}, participant=${participant.name}, ` +
          `error=${result.reason instanceof Error ? result.reason.message : String(result.reason)}, ` +
          'action=preserve-primary-error-and-continue'
      );
    });
  }

  private async rollbackFailedTransaction(
    request: LinkCoordinatorRequest,
    trace: CoordinatorTrace,
    tx: Transaction,
    registry: RegistryManager | undefined,
    storePath: string | undefined
  ): Promise<boolean> {
    if (tx.getStatus() !== 'pending') {
      debug(
        `[link-coordinator] 项目事务无需再次回滚: requestId=${request.requestId}, ` +
          `project=${trace.projectRoot}, transaction=${tx.id}, status=${tx.getStatus()}, ` +
          `registryPrepared=${Boolean(registry)}, storePrepared=${Boolean(storePath)}`
      );
      return tx.getStatus() === 'rolledback';
    }
    this.safePresent(request, trace.projectRoot, tx.id, {
      type: 'transaction-rollback-started',
    });
    try {
      const errors = await tx.rollback();
      if (errors.length === 0 && tx.getStatus() === 'rolledback') {
        this.safePresent(request, trace.projectRoot, tx.id, {
          type: 'transaction-rollback-completed',
        });
        return true;
      }
      this.safePresent(request, trace.projectRoot, tx.id, {
        type: 'transaction-rollback-incomplete',
        transactionId: tx.id,
        errors,
      });
      return false;
    } catch (error) {
      this.safePresent(request, trace.projectRoot, tx.id, {
        type: 'transaction-rollback-failed',
        transactionId: tx.id,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private presentStoreConflictHint(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    transactionId: string,
    error: unknown
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    const sharedConflict = message.includes('EEXIST') && message.includes('_shared') &&
      KNOWN_PLATFORM_VALUES.some((platform) =>
        message.includes(`${path.sep}_shared${path.sep}${platform}`) ||
        message.includes(`/_shared/${platform}`)
      );
    if (sharedConflict) {
      this.safePresent(request, projectRoot, transactionId, {
        type: 'store-shared-platform-conflict',
      });
    }
  }

  /** 失败与恢复展示属于观察行为，展示异常不得改变业务恢复顺序。 */
  private safePresent(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    transactionId: string,
    event: LinkCoordinatorPresentationEvent
  ): void {
    try {
      request.presentation.present(event);
    } catch (error) {
      debug(
        `[link-coordinator] 恢复或失败展示异常: requestId=${request.requestId}, ` +
          `project=${projectRoot}, transaction=${transactionId}, event=${event.type}, ` +
          `error=${error instanceof Error ? error.message : String(error)}, ` +
          'action=preserve-primary-operation'
      );
    }
  }

  private safeRegistryFailurePresentation(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    transactionId: string,
    presentation: LinkRegistryRecoveryPresentationPort,
    error: LinkRegistryCommitError
  ): void {
    try {
      presentation.presentFailure(error);
    } catch (presentationError) {
      debug(
        `[link-coordinator] Registry 恢复展示异常: requestId=${request.requestId}, ` +
          `project=${projectRoot}, transaction=${transactionId}, event=registry-recovery-failure, ` +
          `error=${presentationError instanceof Error
            ? presentationError.message
            : String(presentationError)}, action=preserve-primary-operation`
      );
    }
  }

  private registryPreparationAfterFailure(
    error: WriteRecoveryCoordinatorError
  ): LinkRegistryPreparationState {
    return {
      status: 'failed',
      recoveredProjectTransactions: error.progress.recoveredProjectTransactions ?? 'unknown',
      recoveredStoreChanges: error.progress.recoveredStoreChanges ?? 'unknown',
      recoveredCleanupGroups: error.progress.recoveredCleanupGroups ?? 'unknown',
      recoveredStoreMigrations: error.progress.recoveredStoreMigrations ?? 'unknown',
      migrationChanged:
        error.progress.stage === 'migrate-registry-history' ? 'unknown' : false,
    };
  }

  private projectRegistrationStateAfterCommitFailure(
    error: LinkRegistryCommitError
  ): LinkProjectRegistrationState {
    if (error.transactionStatus === 'committed') return 'committed';
    if (
      error.transactionStatus === 'rolledback' &&
      error.registryMemoryState !== 'uncertain' &&
      error.registryFileState !== 'uncertain'
    ) {
      return 'restored';
    }
    return 'uncertain';
  }

  private cancelledBeforeTransaction(
    request: LinkCoordinatorRequest,
    projectRoot: string,
    trace: CoordinatorTrace
  ): Extract<LinkCoordinatorResult, { status: 'cancelled' }> {
    debug(
      `[link-coordinator] 请求取消: requestId=${request.requestId}, project=${projectRoot}, ` +
        `stage=${trace.stage}, operation=${trace.operation}, transaction=not-created, ` +
        'transactionStatus=not-created, registrySaved=false, output=cancelled'
    );
    return {
      status: 'cancelled',
      requestId: request.requestId,
      projectRoot,
      transactionId: 'not-created',
      transactionStatus: 'not-created',
      stage: trace.stage,
      operation: trace.operation,
    };
  }

  private createError(
    request: LinkCoordinatorRequest,
    trace: CoordinatorTrace,
    tx: Transaction | undefined,
    registryPreparation: LinkRegistryPreparationState,
    projectRegistrationState: LinkProjectRegistrationState,
    storeRegistryChanges: LinkStoreRegistryChanges,
    registryCommitRecovery: LinkRegistryCommitRecovery | undefined,
    storeRecoveryState: LinkCoordinatorError['storeRecoveryState'],
    error: unknown
  ): LinkCoordinatorError {
    if (error instanceof LinkRegistryCommitError) {
      return new LinkCoordinatorError({
        requestId: request.requestId,
        projectRoot: trace.projectRoot,
        stage: error.stage,
        operation: error.operation,
        transactionId: tx?.id ?? 'not-created',
        transactionStatus: error.transactionStatus,
        registryPreparation,
        projectRegistrationState: this.projectRegistrationStateAfterCommitFailure(error),
        storeRegistryChanges,
        registryCommitRecovery: {
          memoryState: error.registryMemoryState,
          fileState: error.registryFileState,
        },
        storeRecoveryState: error.storeRecovery,
        originalError: error.originalError,
      });
    }
    if (error instanceof LinkPostCommitError) {
      return new LinkCoordinatorError({
        requestId: request.requestId,
        projectRoot: trace.projectRoot,
        stage: error.stage,
        operation: error.operation,
        transactionId: tx?.id ?? 'not-created',
        transactionStatus: tx?.getStatus() ?? 'not-created',
        registryPreparation,
        projectRegistrationState,
        storeRegistryChanges,
        registryCommitRecovery,
        storeRecoveryState,
        originalError: error.originalError,
      });
    }
    return new LinkCoordinatorError({
      requestId: request.requestId,
      projectRoot: trace.projectRoot,
      stage: trace.stage,
      operation: trace.operation,
      transactionId: tx?.id ?? 'not-created',
      transactionStatus: tx?.getStatus() ?? 'not-created',
      registryPreparation,
      projectRegistrationState,
      storeRegistryChanges,
      registryCommitRecovery,
      storeRecoveryState,
      originalError: error,
    });
  }
}

function buildSubmoduleOptionalConfigState(
  submodules: SelectedSubmodule[]
): Record<string, string[]> | undefined {
  const state: Record<string, string[]> = {};
  for (const submodule of submodules) {
    const names = submodule.selectedOptionalConfigs?.map((item) => item.name) ?? [];
    if (names.length > 0) state[submodule.relativePath] = names;
  }
  return Object.keys(state).length > 0 ? state : undefined;
}

function scopeReferences(
  scopeName: string,
  result: Extract<Awaited<ReturnType<LinkScopeExecutor['execute']>>, { status: 'completed' }>
) {
  return {
    scopeName,
    linkedDependencies: result.linkedDeps,
    nestedLinkedDependencies: result.nestedLinkedDeps,
    implicitStoreReferences: result.implicitStoreReferences,
  };
}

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
