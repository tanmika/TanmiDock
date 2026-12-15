import path from 'path';
import fs from 'fs/promises';
import {
  GENERAL_PLATFORM,
  KNOWN_PLATFORM_VALUES,
  SHARED_PLATFORM,
  getRequestedPlatformTargets,
  isSparseOnlyCommon,
} from '../platform.js';
import type { AbsorbLocalResult, NestedAbsorbInfo } from '../store.js';
import type { DependencyScopeAction, DependencyRequestTracker } from '../project-dependency-graph.js';
import type RegistryManager from '../registry.js';
import type { Transaction } from '../transaction.js';
import { debug } from '../../utils/logger.js';
import { isPathMissingError } from '../../utils/fs-utils.js';
import type {
  DependencyRef,
  ImplicitStoreReference,
  NestedContext,
  ParsedDependency,
} from '../../types/index.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import { classifyLinkStatus, type LinkProjectCoordinator } from './project-coordinator.js';
import type { GeneralLayoutPolicy } from './general-layout-policy.js';
import type { LinkPlanningService } from './planning-service.js';
import type {
  LinkScopePresentation,
  LinkScopeProgressFactory,
  LinkStoreStage,
  ImplicitStoreReferenceAccumulator,
} from './types.js';
import type { GeneralLayoutConversionQueue, PlatformLayoutConversionQueue } from './layout-conversion-queue.js';
import type { LinkStoreCoordinator } from './store-coordinator.js';
import type { LinkDownloadCoordinator } from './download-coordinator.js';
import type * as codepac from '../codepac.js';
import type {
  LinkPlatformSupplementCoordinator,
  PlatformSupplementAssessment,
  PlatformSupplementGeneralCompatibility,
} from './platform-supplement-coordinator.js';
import type { RequestedPlatformStoreState } from './dependency-classifier.js';

/**
 * 受管平台布局的项目目录本身是普通目录，平台子目录则指向 Store。
 * 这类目录在缺失新平台时不能作为普通本地目录吸收为 General，
 * 否则会把已有平台布局误送入 General 转换事务。
 */
async function hasManagedPlatformChildren(localPath: string): Promise<boolean> {
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(localPath, { withFileTypes: true });
  } catch (err) {
    if (isPathMissingError(err)) return false;
    throw err;
  }
  return entries.some(
    (entry) => entry.isSymbolicLink() && KNOWN_PLATFORM_VALUES.includes(entry.name)
  );
}

export interface NestedDependencyOperations {
  filesystem: {
    prepareWritableDirectory: typeof import('../store-write-protection.js').prepareWritableDirectory;
    assertPathOutsideStore: typeof import('../store-write-protection.js').assertPathOutsideStore;
    syncCodepacCache: typeof import('../codepac-cache.js').syncCodepacCache;
  };
  identity: {
    verifyLocalCommit: typeof import('../../utils/git.js').verifyLocalCommit;
    dependencyIdentityKey(dependency: Pick<DependencyRef, 'libName' | 'commit'>, localPath: string): string;
    implicitReferenceOwner(
      dependency: Pick<DependencyRef, 'libName' | 'commit'>,
      projectRoot: string,
      localPath: string,
      scope?: string
    ): NonNullable<ImplicitStoreReference['owner']>;
  };
  store: {
    assertNoUnknownIntegrityVersionsBeforeRepair(
      registry: RegistryManager,
      dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
      stage: string
    ): void;
    prepareGeneralStoreRepair(
      registry: RegistryManager,
      storePath: string,
      dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
      repairRequiredPlatforms: string[],
      upgradeLegacy: boolean,
      stage: LinkStoreStage
    ): Promise<boolean>;
    prepareSharedStoreRepair(
      registry: RegistryManager,
      storePath: string,
      dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
      requestedPlatforms: string[],
      repairRequiredPlatforms: string[],
      upgradeLegacy: boolean,
      stage: LinkStoreStage
    ): Promise<string[]>;
    resolveLibraryGeneralState(
      registry: RegistryManager,
      storePath: string,
      dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
      requestedPlatforms: string[],
      stage: LinkStoreStage,
      vars?: Record<string, string>
    ): Promise<boolean>;
    resolveRequestedStoreState(
      registry: RegistryManager,
      storePath: string,
      dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
      requestedPlatforms: string[] | undefined,
      stage: LinkStoreStage,
      vars?: Record<string, string>
    ): Promise<RequestedPlatformStoreState>;
    requiresDownloadedStoreRepair(
      registry: RegistryManager,
      dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
      localPath: string,
      repairRequiredPlatforms: string[],
      stage: string
    ): boolean;
  };
  registry: {
    getBlockedRequestedPlatforms(
      registry: RegistryManager,
      dependency: ParsedDependency,
      requestedPlatforms: string[],
      vars?: Record<string, string>
    ): string[];
    registerNestedLibraryReferences(
      registry: RegistryManager,
      nestedLibraries: NestedAbsorbInfo[],
      references: ImplicitStoreReferenceAccumulator,
      owner: NonNullable<ImplicitStoreReference['owner']>,
      stage: LinkStoreStage
    ): Promise<void>;
    clearSatisfiedAutoUnavailablePlatforms(
      registry: RegistryManager,
      dependency: ParsedDependency,
      satisfiedRequested: string[]
    ): void;
    upsertLibraryAvailability(
      registry: RegistryManager,
      dependency: ParsedDependency,
      unavailablePlatforms: string[]
    ): void;
    recordLinkedDependency(
      dependencies: DependencyRef[],
      dependency: Pick<DependencyRef, 'libName' | 'commit'>,
      localPath: string,
      storeCommitPath: string,
      projectRoot: string,
      isGeneral: boolean,
      scope?: string
    ): Promise<void>;
  };
  download: {
    assessDownloadResult(
      requestedPlatforms: string[],
      sparse: ParsedDependency['sparse'],
      downloadResult: codepac.DownloadResult,
      vars?: Record<string, string>
    ): PlatformSupplementAssessment;
    logDownloadAssessment(
      dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
      requestedPlatforms: string[],
      downloadResult: codepac.DownloadResult,
      assessment: PlatformSupplementAssessment,
      stage: string
    ): void;
    resolveGeneralDownloadCompatibility(
      registry: RegistryManager,
      storePath: string,
      dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
      requestedPlatforms: string[],
      downloadResult: codepac.DownloadResult & { requestId?: string },
      stage: LinkStoreStage,
      vars?: Record<string, string>
    ): Promise<PlatformSupplementGeneralCompatibility>;
    queuePlatformLayoutConversionIfNeeded(
      queue: PlatformLayoutConversionQueue,
      registry: RegistryManager,
      dependency: ParsedDependency,
      downloadResult: codepac.DownloadResult,
      platforms: string[],
      stage: string,
      vars: Record<string, string> | undefined,
      useGitLightweightDownload: boolean,
      presentation: LinkScopePresentation,
      downloadOptions?: { fullGit?: boolean; unshallow?: boolean; disableSparse?: boolean }
    ): Promise<boolean>;
    cleanupDownloadTempDir(
      tempDir: string,
      context: { libName: string; commit: string; stage: string; failureMode?: 'warn' | 'throw' }
    ): Promise<void>;
  };
}

// ============ 嵌套依赖处理 ============

/**
 * processAction 的选项
 */
/**
 * 嵌套依赖记录
 */
type NestedLinkedDep = DependencyRef;

export interface NestedDependencyExecutionOptions {
  operations: NestedDependencyOperations;
  platformSupplementCoordinator: LinkPlatformSupplementCoordinator;
  tx: Transaction;
  projectCoordinator: LinkProjectCoordinator;
  storeCoordinator: LinkStoreCoordinator;
  downloadCoordinator: LinkDownloadCoordinator;
  registry: RegistryManager;
  projectRoot: string;  // 项目根目录，用于计算 linkedPath
  storePath: string;
  dryRun: boolean;
  download: boolean;
  gitLightweightDownload: boolean;
  unverifiedLocalStrategy: 'download' | 'absorb';
  progress: LinkScopeProgressFactory;
  skipActions: Set<string>;
  scope?: string;
  generalDependencyKeys: Set<string>;
  implicitStoreReferences: ImplicitStoreReferenceAccumulator;
  downloadedLibs: string[];
  nestedLinkedDeps: NestedLinkedDep[];
  generalLayoutConversions: GeneralLayoutConversionQueue;
  platformLayoutConversions: PlatformLayoutConversionQueue;
  dependencyRequests: DependencyRequestTracker;
  planningService: LinkPlanningService;
  presentation: LinkScopePresentation;
  /** 本次命令的 General 布局策略；省略时保持已有形态。 */
  generalLayoutPolicy?: GeneralLayoutPolicy;
}

/**
 * 处理单个 action（嵌套依赖）
 * @param action action 配置
 * @param context 嵌套上下文
 * @param thirdPartyDir 3rdparty 目录路径
 * @param options 处理选项
 */
async function processAction(
  candidate: DependencyScopeAction,
  context: NestedContext,
  ancestry: ReadonlySet<string>,
  options: NestedDependencyExecutionOptions
): Promise<void> {
  const indent = '  '.repeat(context.depth);
  const action = candidate.action;
  const result = await options.planningService.expandAction({
    projectRoot: options.projectRoot,
    candidate,
    inheritedCodepacPlatforms: context.codepacPlatforms ?? context.platforms,
    inheritedLinkPlatforms: context.platforms,
    inheritedVars: context.vars,
    inheritedDownloadOptions: context.downloadOptions,
    ancestry,
    skipActionNames: options.skipActions,
  });

  if (result.status === 'skipped') {
    options.presentation.present({
      kind: 'nested-action', action: 'skipped-by-name',
      actionName: action.name, indent,
    });
    return;
  }

  if (result.status === 'diagnostic' || !result.plan) {
    const messages = result.diagnostics.map((diagnostic) => diagnostic.message);
    const missingConfig = result.diagnostics.some(
      (diagnostic) => diagnostic.code === 'action-config-missing'
    );
    debug(
      `[link] 嵌套依赖图解析失败: project=${options.projectRoot}, ` +
        `scope=${options.scope ?? 'main'}, depth=${context.depth}, ` +
        `parentConfig=${candidate.parentConfigPath}, ` +
        `action=${action.name ?? 'unnamed'}, diagnostics=${result.diagnostics.length}, ` +
        `action=${missingConfig ? 'keep-existing-links-and-continue' : 'stop-and-rollback'}, ` +
        `messages=${messages.join(' | ')}`
    );
    if (missingConfig && result.plan) {
      options.presentation.present({
        kind: 'nested-action', action: 'missing-config',
        actionName: action.name, configPath: result.plan.nestedConfigPath, indent,
      });
      options.presentation.present({
        kind: 'nested-action', action: 'missing-config-hint',
        configDir: result.plan.configDir, indent,
      });
      return;
    }
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: messages.join('; ') || `嵌套 action 解析失败: ${action.name ?? '(未命名)'}`,
    });
  }

  const plan = result.plan;

  options.presentation.present({
    kind: 'nested-action', action: 'started', actionName: plan.actionName,
    configPath: plan.nestedConfigPath, targetPath: plan.nestedTargetDir,
    libs: plan.libraries, indent,
  });
  debug(
    `${indent}CodePac action 执行计划: command=${plan.command}, parentConfig=${candidate.parentConfigPath}, parentTarget=${candidate.parentTargetDir}, targetDirMode=${plan.parsed.targetDirMode}, parsedConfigDir=${plan.configDir}, parsedTargetDir=${plan.targetDir}, resolvedConfig=${plan.nestedConfigPath}, resolvedTarget=${plan.nestedTargetDir}, inheritedPlatforms=${formatActionPlatforms(plan.inheritedPlatforms)}, effectivePlatforms=${formatActionPlatforms(plan.effectiveCodepacPlatforms)}, inheritedDownloadOptions=${JSON.stringify(plan.inheritedDownloadOptions)}, effectiveDownloadOptions=${JSON.stringify(plan.effectiveDownloadOptions)}, explicitPlatform=${plan.parsed.hasExplicitPlatform}, fullgit=${plan.parsed.hasExplicitFullGit}, unshallow=${plan.parsed.hasExplicitUnshallow}, disable_sparse=${plan.parsed.hasExplicitDisableSparse}`
  );

  const dependencies = result.nodes.map((node) => node.dependency);
  const nestedActions = result.actions;

  const requestConflicts = options.dependencyRequests.registerAll(result.nodes);
  for (const conflict of requestConflicts) {
    if (
      conflict.severity === 'warning' &&
      conflict.code === 'dependency-path-conflict' &&
      conflict.targetPath &&
      conflict.previousCommit &&
      conflict.previousConfigPath &&
      conflict.currentCommit &&
      conflict.configPath
    ) {
      options.presentation.present({
        kind: 'nested-action',
        action: 'dependency-overridden',
        indent,
        libName: conflict.libName ?? conflict.targetPath.split('/').pop() ?? 'unknown',
        targetPath: conflict.targetPath,
        previousCommit: conflict.previousCommit,
        previousConfigPath: conflict.previousConfigPath,
        currentCommit: conflict.currentCommit,
        currentConfigPath: conflict.configPath,
      });
    }
  }
  const blockingConflicts = requestConflicts.filter(
    (conflict) => conflict.severity === 'error'
  );
  if (blockingConflicts.length > 0) {
    debug(
      `[link] 嵌套 Store 内容请求冲突: project=${options.projectRoot}, ` +
        `scope=${options.scope ?? 'main'}, depth=${context.depth}, ` +
        `config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}, ` +
        `conflicts=${blockingConflicts.length}, action=stop-and-rollback, ` +
        `messages=${blockingConflicts.map((item) => item.message).join(' | ')}`
    );
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: blockingConflicts.map((item) => item.message).join('; '),
    });
  }

  if (dependencies.length === 0) {
    options.presentation.present({
      kind: 'nested-action', action: 'empty', actionName: plan.actionName,
      configPath: plan.nestedConfigPath, libs: plan.libraries, indent,
    });
    return;
  }

  options.presentation.present({
    kind: 'nested-action', action: 'dependencies-found', actionName: plan.actionName,
    dependencyCount: dependencies.length, inheritedPlatforms: plan.inheritedPlatforms,
    effectivePlatforms: plan.effectiveCodepacPlatforms, indent,
  });

  // 5. 合并变量
  const mergedVars = result.vars;
  const effectiveLinkPlatforms = result.effectiveLinkPlatforms;
  debug(
    `${indent}CodePac action 平台转换: name=${plan.actionName ?? '(未命名)'}, ` +
    `codepacPlatforms=${formatActionPlatforms(plan.effectiveCodepacPlatforms)}, ` +
    `linkPlatforms=${formatActionPlatforms(effectiveLinkPlatforms)}`
  );

  // 6. 写入前分别保护配置目录和目标目录。
  const configPreparation = await options.operations.filesystem.prepareWritableDirectory(path.dirname(plan.nestedConfigPath), {
    projectRoot: options.projectRoot,
    storePath: options.storePath,
    reason: `action-config:${plan.actionName ?? 'unnamed'}:depth-${context.depth}`,
    transaction: options.tx,
    dryRun: options.dryRun,
  });
  const targetPreparation = await options.operations.filesystem.prepareWritableDirectory(plan.nestedTargetDir, {
    projectRoot: options.projectRoot,
    storePath: options.storePath,
    reason: `action-target:${plan.actionName ?? 'unnamed'}:depth-${context.depth}`,
    transaction: options.tx,
    dryRun: options.dryRun,
  });
  await linkNestedDependencies(dependencies, {
    targetDir: plan.nestedTargetDir,
    context: {
      ...context,
      platforms: effectiveLinkPlatforms,
      codepacPlatforms: plan.effectiveCodepacPlatforms,
      vars: mergedVars,
      downloadOptions: plan.effectiveDownloadOptions,
    },
    options,
    indent,
  });

  // 同步嵌套配置文件的 cache（兼容 checkValid.js 检测）
  const cacheSync = await options.operations.filesystem.syncCodepacCache(plan.nestedConfigPath, {
    projectRoot: options.projectRoot,
    storePath: options.storePath,
    transaction: options.tx,
    reason: `action-cache:${plan.actionName ?? 'unnamed'}:depth-${context.depth}`,
    dryRun: options.dryRun,
  });

  // 7. 递归处理嵌套 actions（如果没有 disable_action）
  if (!plan.parsed.disableAction && nestedActions.length > 0) {
    const nestedContext: NestedContext = {
      depth: context.depth + 1,
      platforms: effectiveLinkPlatforms,
      codepacPlatforms: plan.effectiveCodepacPlatforms,
      vars: mergedVars,
      downloadOptions: plan.effectiveDownloadOptions,
    };

    for (const nestedAction of nestedActions) {
      await processAction(nestedAction, nestedContext, result.ancestry, options);
    }
  } else if (plan.parsed.disableAction && nestedActions.length > 0) {
    options.presentation.present({
      kind: 'nested-action', action: 'disabled-recursion',
      actionName: plan.actionName, indent,
    });
  }

  const materializedPaths = [
    ...new Set([
      ...configPreparation.materializedPaths,
      ...targetPreparation.materializedPaths,
      ...cacheSync.directoryPreparation.materializedPaths,
    ]),
  ];
  debug(
    `${indent}CodePac action 完成: name=${plan.actionName ?? '(未命名)'}, dependencies=${dependencies.length}, nestedActions=${nestedActions.length}, materialized=${materializedPaths.join(',') || 'none'}, output=${plan.nestedTargetDir}`
  );
}

function formatActionPlatforms(platforms: string[] | undefined): string {
  return platforms && platforms.length > 0 ? platforms.join(',') : 'all';
}

/**
 * resolveLocalAndAbsorb 返回结果
 */
interface ResolveLocalResult {
  action: 'absorbed' | 'deleted' | 'skipped';
  isGeneral?: boolean;
  absorbResult?: AbsorbLocalResult;
}

/**
 * 统一的本地目录验证+吸收流程
 *
 * 对本地目录执行 verifyLocalCommit → 根据结果决定 absorb / delete / skip。
 * 消除了 linkNestedDependencies 中重复的 verifyLocalCommit + 平台检测 + absorb 逻辑。
 *
 * @param localPath 本地库目录路径
 * @param libName 库名
 * @param commit 预期 commit hash
 * @param options 策略选项
 */
async function resolveLocalAndAbsorb(
  localPath: string,
  libName: string,


  commit: string,
  options: {
    registry: RegistryManager;
    unverifiedStrategy: 'absorb' | 'download';
    dryRun: boolean;
    indent: string;
    storeCoordinator: Pick<LinkStoreCoordinator, 'apply' | 'assertRegistered'>;
    operations: NestedDependencyOperations;
    branch: string;
    url: string;
    excludeDeleteDirs?: string[];
    allowLegacyIntegrityUpgrade: boolean;
    presentation: LinkScopePresentation;
    onMismatch?: (actualCommit?: string) => void | Promise<void>;
    deleteLocalPath?: () => void | Promise<void>;
  }
): Promise<ResolveLocalResult> {
  const { unverifiedStrategy, dryRun, indent, presentation } = options;

  const verifyResult = await options.operations.identity.verifyLocalCommit(localPath, commit);

  switch (verifyResult.reason) {
    case 'match': {
      presentation.present({
        kind: 'nested-action', action: 'local-commit-matched', libName, commit, indent,
      });
      if (!dryRun) {
        const absorbResult = await options.storeCoordinator.apply({
          mode: 'auto',
          stage: 'nested-local',
          libDir: localPath,
          libName,
          commit,
          branch: options.branch,
          url: options.url,
          excludeDeleteDirs: options.excludeDeleteDirs,
          sourceKind: 'local',
          allowLegacyIntegrityUpgrade: options.allowLegacyIntegrityUpgrade,
        });
        options.storeCoordinator.assertRegistered(
          { stage: 'nested-local', libName, commit },
          absorbResult.platforms,
          absorbResult.isGeneral
        );
        return { action: 'absorbed', isGeneral: absorbResult.isGeneral, absorbResult };
      }
      return { action: 'absorbed' };
    }
    case 'mismatch': {
      presentation.present({
        kind: 'nested-action', action: 'local-commit-mismatch', libName, commit,
        actualCommit: verifyResult.actualCommit, indent,
      });
      if (!dryRun) {
        await options.onMismatch?.(verifyResult.actualCommit);
        await options.deleteLocalPath?.();
      }
      return { action: 'deleted' };
    }
    case 'no_git': {
      if (unverifiedStrategy === 'absorb') {
        presentation.present({
          kind: 'nested-action', action: 'local-unverified-absorbed',
          libName, commit, indent,
        });
        if (!dryRun) {
          const absorbResult = await options.storeCoordinator.apply({
            mode: 'auto',
            stage: 'nested-local',
            libDir: localPath,
            libName,
            commit,
            branch: options.branch,
            url: options.url,
            excludeDeleteDirs: options.excludeDeleteDirs,
            sourceKind: 'local',
            allowLegacyIntegrityUpgrade: options.allowLegacyIntegrityUpgrade,
          });
          options.storeCoordinator.assertRegistered(
            { stage: 'nested-local', libName, commit },
            absorbResult.platforms,
            absorbResult.isGeneral
          );
          return { action: 'absorbed', isGeneral: absorbResult.isGeneral, absorbResult };
        }
        return { action: 'absorbed' };
      } else {
        presentation.present({
          kind: 'nested-action', action: 'local-unverified-download',
          libName, commit, indent,
        });
        if (!dryRun) {
          await options.deleteLocalPath?.();
        }
        return { action: 'deleted' };
      }
    }
  }

}

/**
 * 链接嵌套依赖
 */
async function linkNestedDependencies(
  dependencies: ParsedDependency[],
  params: {
    targetDir: string;
    context: NestedContext;
    options: NestedDependencyExecutionOptions;
    indent: string;
  }
): Promise<void> {
  const { targetDir: nestedTargetDir, context, options, indent } = params;
  const {
    tx,
    registry,
    storePath,
    projectRoot,
    dryRun,
    download,
    generalDependencyKeys,
    implicitStoreReferences,
    downloadedLibs,
    nestedLinkedDeps,
  } = options;
  const { platforms, vars } = context;
  const allowLegacyIntegrityUpgrade = download && !dryRun;

  if (!dryRun) {
    await options.operations.filesystem.assertPathOutsideStore(
      nestedTargetDir,
      options.storePath,
      'link-nested-dependencies'
    );
  }

  for (const dep of dependencies) {
    const localPath = path.join(nestedTargetDir, dep.libName);
    const storeCommitPath = path.join(storePath, dep.libName, dep.commit);
    const implicitOwner = options.operations.identity.implicitReferenceOwner(
      dep,
      projectRoot,
      localPath,
      options.scope
    );
    options.operations.store.assertNoUnknownIntegrityVersionsBeforeRepair(registry, dep, 'nested-dependency');

    // 检查本地状态
    let localExists = false;
    let localIsSymlink = false;
    let managedPlatformChildren = false;
    let replaceAbsorbedGeneralDirectory = false;
    try {
      const stat = await fs.lstat(localPath);
      localExists = true;
      localIsSymlink = stat.isSymbolicLink();
      if (!localIsSymlink) {
        managedPlatformChildren = await hasManagedPlatformChildren(localPath);
      }
    } catch (err) {
      if (!isPathMissingError(err)) {
        options.presentation.present({
          kind: 'nested-action', action: 'local-state-read-failed',
          libName: dep.libName, commit: dep.commit, localPath, indent, error: err,
        });
        throw err;
      }
    }

    // 检查 Store 状态和历史记录
    const unavailablePlatforms = options.operations.registry.getBlockedRequestedPlatforms(registry, dep, platforms, vars);

    // 过滤掉已知不可用的平台
    const availablePlatforms = platforms.filter(p => !unavailablePlatforms.includes(p));
    const knownUnavailable = platforms.filter(p => unavailablePlatforms.includes(p));
    debug(
      `[link-nested] 请求平台过滤完成: lib=${dep.libName}, commit=${dep.commit}, ` +
      `requested=${platforms.join(',') || 'none'}, blocked=${knownUnavailable.join(',') || 'none'}, ` +
      `effective=${availablePlatforms.join(',') || 'none'}, stage=nested-existing`
    );

    let storeHas = false;
    let existingPlatforms: string[] = [];
    let repairRequiredPlatforms: string[] = [];
    const initialStoreState = await options.operations.store.resolveRequestedStoreState(registry, storePath,
      dep,
      availablePlatforms,
      'nested-existing',
      vars
    );
    existingPlatforms.push(...initialStoreState.actualExisting);
    repairRequiredPlatforms.push(...initialStoreState.registeredMissing);
    if (initialStoreState.satisfiedRequested.length > 0) {
      options.operations.registry.clearSatisfiedAutoUnavailablePlatforms(registry, dep, initialStoreState.satisfiedRequested);
    }
    storeHas = existingPlatforms.length > 0;

    // 完整性校验：验证 existing 平台的文件完整性（与 classifyDependencies 同逻辑）
    const legacyTargets: string[] = [];
    if (initialStoreState.legacyShared) legacyTargets.push(SHARED_PLATFORM);
    if (initialStoreState.legacyGeneral) legacyTargets.push(GENERAL_PLATFORM);
    if (existingPlatforms.length > 0) {
      const { valid: verifiedPlatforms, corrupted, repairRequired, legacy } = await options.storeCoordinator.verifyPlatforms(
        { stage: 'nested-existing', libName: dep.libName, commit: dep.commit },
        existingPlatforms
      );
      const canUpgradeLegacy = download && !dryRun;
      legacyTargets.push(...legacy);
      existingPlatforms = canUpgradeLegacy
        ? verifiedPlatforms
        : [...new Set([...verifiedPlatforms, ...legacy])];
      repairRequiredPlatforms = [
        ...new Set([
          ...repairRequiredPlatforms,
          ...corrupted,
          ...repairRequired,
          ...(canUpgradeLegacy ? legacy : []),
        ]),
      ];
      if (corrupted.length > 0 || repairRequired.length > 0) {
        debug(
          `[link-integrity] 嵌套平台损坏内容延期替换: lib=${dep.libName}, commit=${dep.commit}, ` +
          `platforms=${[...new Set([...corrupted, ...repairRequired])].join(',')}, ` +
          'action=download-then-replace'
        );
      }
      storeHas = existingPlatforms.length > 0;
    }

    if (download && legacyTargets.length) {
      options.presentation.present({
        kind: 'scope', action: 'legacy-integrity-plan', dryRun,
        libraries: [`${dep.libName} [${legacyTargets.join(', ')}]`],
        projects: registry.getProjectsReferencingLibrary(dep.libName, dep.commit).length,
      });
    }
    const nestedLibrary = registry.getLibrary(
      registry.getLibraryKey(dep.libName, dep.commit)
    );
    let nestedGeneralNeedsRefresh = false;
    if (
      nestedLibrary?.isGeneral === true &&
      initialStoreState.actualExisting.length === 0
    ) {
      const generalNeedsRepair = await options.operations.store.prepareGeneralStoreRepair(registry, storePath,
        dep,
        repairRequiredPlatforms,
        download && !dryRun,
        'nested-existing'
      );
      nestedGeneralNeedsRefresh = generalNeedsRepair;
      if (generalNeedsRepair) {
        storeHas = existingPlatforms.length > 0;
      }
    }
    const sharedRepairCandidates = [...new Set([
      ...initialStoreState.actualExisting,
      ...initialStoreState.registeredMissing,
    ])];
    const addingPlatform = download && !dryRun && availablePlatforms.length > 0 && initialStoreState.layout === 'platforms';
    if (sharedRepairCandidates.length > 0 || addingPlatform) {
      const sharedRepairPlatforms = await options.operations.store.prepareSharedStoreRepair(registry, storePath,
        dep,
        sharedRepairCandidates,
        repairRequiredPlatforms,
        download && !dryRun,
        'nested-existing'
      );
      if (sharedRepairPlatforms.length > 0) {
        existingPlatforms = existingPlatforms.filter((platform) => !sharedRepairPlatforms.includes(platform));
      }
      storeHas = existingPlatforms.length > 0;
    }

    let isGeneral = nestedGeneralNeedsRefresh
      ? false
      : await options.operations.store.resolveLibraryGeneralState(registry, storePath, dep, availablePlatforms, 'nested-existing', vars);
    const initiallyLinkablePlatforms = isGeneral ? [GENERAL_PLATFORM] : existingPlatforms;
    if (!dryRun && initiallyLinkablePlatforms.length > 0) {
      await options.storeCoordinator.backfill({
        stage: 'nested-existing',
        libName: dep.libName,
        commit: dep.commit,
        branch: dep.branch,
        url: dep.url,
        platforms: initiallyLinkablePlatforms,
        isGeneral,
        allowLegacyIntegrityUpgrade,
      });
    }

    // 如果所有平台都已知不可用，跳过
    if (availablePlatforms.length === 0 && knownUnavailable.length > 0 && !isGeneral) {
      debug(
        `[link-nested] 全部请求平台不可用: lib=${dep.libName}, commit=${dep.commit}, ` +
        `requested=${platforms.join(',') || 'none'}, blocked=${knownUnavailable.join(',')}, ` +
        `layout=${initialStoreState.layout}, general=${isGeneral}, ` +
        'decision=skip-unavailable, projectState=unchanged, registryState=unchanged'
      );
      options.presentation.present({
        kind: 'nested-action', action: 'platforms-skipped',
        libName: dep.libName, commit: dep.commit,
        platforms: knownUnavailable, indent,
      });
      continue;
    }

    // Store 没有，但本地是目录时，验证 commit 并尝试 absorb。
    // 已有平台子目录符号链接表示受管平台布局，不能把整个目录吸收为 General。
    if (managedPlatformChildren) {
      debug(
        `[link-nested] 本地目录包含受管平台子链接，禁止 General 吸收: ` +
        `lib=${dep.libName}, commit=${dep.commit}, local=${localPath}, ` +
        `requested=${availablePlatforms.join(',') || 'none'}, action=keep-platform-layout`
      );
    }
    const localAbsorbCandidate = !storeHas && !isGeneral && localExists &&
      !localIsSymlink && !managedPlatformChildren;
    const skipLocalAbsorb = localAbsorbCandidate && options.operations.store.requiresDownloadedStoreRepair(
      registry,
      dep,
      localPath,
      repairRequiredPlatforms,
      'nested-dependency'
    );
    if (localAbsorbCandidate && !skipLocalAbsorb) {
      const resolveResult = await resolveLocalAndAbsorb(localPath, dep.libName, dep.commit, {
        operations: options.operations,
        registry,
        unverifiedStrategy: options.unverifiedLocalStrategy,
        dryRun,
        indent,
        storeCoordinator: options.storeCoordinator,
        branch: dep.branch,
        url: dep.url,
        excludeDeleteDirs: dep.excludeDeleteDirs,
        allowLegacyIntegrityUpgrade,
        presentation: options.presentation,
        deleteLocalPath: async () => {
          await options.projectCoordinator.removeProjectPath({
            requestId: `nested-local-delete:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-local',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            targetPath: localPath,
            reason: storeCommitPath,
          });
        },
      });

      if (resolveResult.action === 'absorbed' && !dryRun) {
        if (resolveResult.isGeneral) {
          isGeneral = true;
          replaceAbsorbedGeneralDirectory = true;


        } else if (resolveResult.absorbResult) {
          const absorbedPlatforms = resolveResult.absorbResult.platforms;
          const absorbedPlatformSet = new Set(absorbedPlatforms);
          const linkableAbsorbedPlatforms = [...new Set(
            availablePlatforms.flatMap((platform) =>
              getRequestedPlatformTargets(platform, dep.sparse, vars)
                .filter((target) => absorbedPlatformSet.has(target))
            )
          )];
          existingPlatforms = [...new Set([
            ...existingPlatforms,
            ...linkableAbsorbedPlatforms,
          ])];
          debug(
            `${indent}  ${dep.libName} - 本地吸收后平台回填: requested=${availablePlatforms.join(', ') || '无'}, absorbed=${absorbedPlatforms.join(', ') || '无'}, linkable=${existingPlatforms.join(', ') || '无'}`
          );
        }
        if (resolveResult.absorbResult?.nestedLibraries.length) {
          await options.operations.registry.registerNestedLibraryReferences(registry,
            resolveResult.absorbResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner,
            'nested-local'
          );
        }
        storeHas = isGeneral || existingPlatforms.length > 0;

        // 吸收为 General 后，检查是否实际需要平台内容
        // 本地可能只有部分文件（如只有 _shared 内容），被误分类为 General
        if (resolveResult.isGeneral && download) {
          const hasPlatformSparse = dep.sparse && !isSparseOnlyCommon(dep.sparse);
          if (hasPlatformSparse && availablePlatforms.length > 0) {
            let platformDownload: Awaited<ReturnType<LinkDownloadCoordinator['download']>> | undefined;
            try {
              platformDownload = await options.downloadCoordinator.download({
                url: dep.url,
                commit: dep.commit,
                branch: dep.branch,
                libName: dep.libName,
                platforms: availablePlatforms,
                sparse: dep.sparse,
                vars,
                useGitLightweightDownload: options.gitLightweightDownload,
                excludeDeleteDirs: dep.excludeDeleteDirs,
                fullGit: context.downloadOptions?.fullGit,
                unshallow: context.downloadOptions?.unshallow,
                disableSparse: context.downloadOptions?.disableSparse,
              }, 'nested-general-supplement', repairRequiredPlatforms.some((platform) => availablePlatforms.includes(platform)) ? 'platform-repair' : 'normal');

              const assessment = options.operations.download.assessDownloadResult(
                availablePlatforms,
                dep.sparse,
                platformDownload,
                vars
              );
              options.operations.registry.clearSatisfiedAutoUnavailablePlatforms(registry, dep, assessment.satisfiedRequested);

              if (assessment.downloadedRequested.length > 0) {
                if (await options.operations.download.queuePlatformLayoutConversionIfNeeded(
                  options.platformLayoutConversions,
                  registry,
                  dep,
                  platformDownload,
                  assessment.downloadedRequested,
                  'nested-general-platform-download',
                  vars,
                  options.gitLightweightDownload,
                  options.presentation,
                  context.downloadOptions
                )) {
                  generalDependencyKeys.add(options.operations.identity.dependencyIdentityKey(dep, localPath));
                } else {
                  // Store 尚无旧 General 布局时按普通平台导入处理。
                  const nestedAbsorbResult = await options.storeCoordinator.apply({
                    mode: 'platforms',
                    requestId: platformDownload.requestId,
                    stage: 'nested-general-supplement',
                    libDir: platformDownload.libDir,
                    platforms: assessment.downloadedRequested,
                    libName: dep.libName,
                    commit: dep.commit,
                    branch: dep.branch,
                    url: dep.url,
                    excludeDeleteDirs: dep.excludeDeleteDirs,
                    sourceKind: 'download',
                    allowLegacyIntegrityUpgrade,
                  });
                  options.storeCoordinator.assertRegistered(
                    { stage: 'nested-general-supplement', libName: dep.libName, commit: dep.commit },
                    assessment.downloadedRequested,
                    false
                  );
                  await options.operations.registry.registerNestedLibraryReferences(registry,
                    nestedAbsorbResult.nestedLibraries,
                    implicitStoreReferences,
                    implicitOwner,
                    'nested-general-supplement'
                  );
                  existingPlatforms.push(...assessment.downloadedRequested);
                  isGeneral = false;
                  options.presentation.present({
                    kind: 'nested-action', action: 'platform-supplement-started',
                    libName: dep.libName, commit: dep.commit,
                    platforms: assessment.downloadedRequested, indent,
                  });
                }
              }
              if (platformDownload.cleanedPlatforms.length > 0) {
                options.presentation.present({
                  kind: 'nested-action', action: 'platform-download-filtered',
                  libName: dep.libName, commit: dep.commit,
                  platforms: platformDownload.cleanedPlatforms, indent,
                });
              }
            } catch (err) {
              if (platformDownload) throw err;
              // 普通补平台下载失败无法证明依赖满足请求平台，必须中止当前链接。
              // 事务回滚后仍保留原有 General Store 内容，避免提交不完整的嵌套登记。
              options.presentation.present({
                kind: 'nested-action', action: 'platform-download-failed',
                libName: dep.libName, commit: dep.commit, indent, error: err,
              });
              throw err;
            } finally {
              if (
                platformDownload &&
                !options.platformLayoutConversions.retainsTempDir(platformDownload.tempDir)
              ) {
                await options.operations.download.cleanupDownloadTempDir(platformDownload.tempDir, {
                  libName: dep.libName,
                  commit: dep.commit,
                  stage: 'nested-general-platform-import',
                });
              }
            }
          }
        }
      }

      // 更新 localExists 状态（可能已被删除或 absorb）
      try {
        await fs.lstat(localPath);
        localExists = true;
      } catch (err) {
        if (!isPathMissingError(err)) {
          options.presentation.present({
            kind: 'nested-action', action: 'local-state-recheck-failed',
            libName: dep.libName, commit: dep.commit, localPath, indent, error: err,
          });
          throw err;
        }
        localExists = false;
      }
      if (replaceAbsorbedGeneralDirectory) {
        // 本目录刚由当前命令验证并吸收到 Store，交由受管副本创建流程原子替换。
        localExists = false;
      }
    }

    // 链接状态检查（与顶层 classifyDependencies 共享 classifyLinkStatus 逻辑）
    if (localExists && (storeHas || isGeneral)) {
      const linkStatus = await classifyLinkStatus(
        localPath,
        storeCommitPath,
        isGeneral,
        existingPlatforms,
        options.generalLayoutPolicy
      );

      if (linkStatus === 'linked') {
        let linkedPlatforms = isGeneral ? [GENERAL_PLATFORM] : [...existingPlatforms];
        let supplementedPlatforms: string[] = [];
        // 已链接，但需要检查是否需要补充缺失平台（与顶层依赖逻辑一致）
        if (!isGeneral) {
          const supplementResult = await options.platformSupplementCoordinator.execute({
            dependency: dep,
            platforms,
            registry,
            storePath,
            storeCoordinator: options.storeCoordinator,
            stage: 'nested-supplement',
            allowDownload: download && !dryRun,
            vars,
            useGitLightweightDownload: options.gitLightweightDownload,
            fullGit: context.downloadOptions?.fullGit,
            unshallow: context.downloadOptions?.unshallow,
            disableSparse: context.downloadOptions?.disableSparse,
            repairRequiredPlatforms,
            allowLegacyIntegrityUpgrade,
            generalLayoutConversions: options.generalLayoutConversions,
            platformLayoutConversions: options.platformLayoutConversions,
            presentation: options.presentation,
          });

          // 注册嵌套依赖
          if (supplementResult.nestedLibraries.length > 0) {
            await options.operations.registry.registerNestedLibraryReferences(registry,
              supplementResult.nestedLibraries,
              implicitStoreReferences,
              implicitOwner,
              'nested-supplement'
            );
          }

          if (supplementResult.pendingPlatformConversion) {
            linkedPlatforms = [GENERAL_PLATFORM];
            isGeneral = true;
            generalDependencyKeys.add(options.operations.identity.dependencyIdentityKey(dep, localPath));
          }

          // 如果补充了新平台，需要重新链接
          if (!supplementResult.pendingPlatformConversion && supplementResult.downloaded.length > 0) {
            supplementedPlatforms = supplementResult.downloaded;
            options.presentation.present({
              kind: 'nested-action', action: 'supplemented',
              libName: dep.libName, commit: dep.commit,
              platforms: supplementResult.downloaded, indent,
            });

            // 合并所有平台并重新链接
            const allPlatforms = [...existingPlatforms, ...supplementResult.downloaded];
            linkedPlatforms = allPlatforms;
          }
        }

        options.storeCoordinator.assertRegistered(
          { stage: 'nested-existing', libName: dep.libName, commit: dep.commit },
          linkedPlatforms,
          isGeneral
        );
        if (supplementedPlatforms.length > 0 && !dryRun) {
          await options.projectCoordinator.apply({
            requestId: `nested-supplement:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-supplement',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            linkedPath: path.relative(projectRoot, localPath),
            targetPath: localPath,
            layout: 'platform',
            storeCommitPath,
            platforms: linkedPlatforms,
          });
          options.presentation.present({
            kind: 'nested-action', action: 'relinked',
            libName: dep.libName, commit: dep.commit, platforms: linkedPlatforms, indent,
          });
        }

        if (!isGeneral) {
          const { actualExisting: desiredNestedPlatforms } = await options.operations.store.resolveRequestedStoreState(registry, storePath,
            dep,
            platforms,
            'nested-existing',
            vars
          );
          debug(
            `[link-registry] 嵌套平台清理准备: lib=${dep.libName}, commit=${dep.commit}, ` +
            `requested=${platforms.join(',')}, desired=${desiredNestedPlatforms.join(',')}, local=${localPath}`
          );
          await options.projectCoordinator.cleanupExtraPlatforms({
            requestId: `nested-extra-platforms:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-extra-platform-cleanup',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            targetPath: localPath,
            desiredPlatforms: desiredNestedPlatforms,
          });
          await tx.save();
        }
        if (isGeneral) {
          generalDependencyKeys.add(options.operations.identity.dependencyIdentityKey(dep, localPath));
        }
        await options.operations.registry.recordLinkedDependency(
          nestedLinkedDeps,
          dep,
          localPath,
          storeCommitPath,
          projectRoot,
          isGeneral
        );

        if (!isGeneral) {
          options.presentation.present({
            kind: 'nested-action', action: 'linked',
            libName: dep.libName, commit: dep.commit, indent,
          });
        }
        continue;
      }
      if (linkStatus === 'relink') {
        options.presentation.present({
          kind: 'nested-action', action: 'relink-required',
          libName: dep.libName, commit: dep.commit, indent,
        });
        localExists = false;
        localIsSymlink = false;
      }
      // 'replace' / 'link_new' 交由下方逻辑处理
    }

    if (storeHas || isGeneral) {
      // Store 有，创建链接
      if (dryRun) {
        options.presentation.present({
          kind: 'nested-action', action: 'would-link',
          libName: dep.libName, commit: dep.commit, indent,
        });
        continue;
      }

      if (isGeneral) {
        const sharedPath = path.join(storeCommitPath, '_shared');
        options.storeCoordinator.assertRegistered(
          { stage: 'nested-existing', libName: dep.libName, commit: dep.commit },
          [GENERAL_PLATFORM],
          true
        );
        await options.projectCoordinator.apply({
          requestId: `nested-existing:${dep.libName}@${dep.commit}:${localPath}`,
          stage: 'nested-existing',
          libName: dep.libName,
          commit: dep.commit,
          projectRoot,
          linkedPath: path.relative(projectRoot, localPath),
          targetPath: localPath,
          layout: 'general',
          storeSharedPath: sharedPath,
          replacementAuthorization: replaceAbsorbedGeneralDirectory
            ? 'verified-local-absorb'
            : undefined,
        });


        generalDependencyKeys.add(options.operations.identity.dependencyIdentityKey(dep, localPath));
        await options.operations.registry.recordLinkedDependency(
          nestedLinkedDeps,
          dep,
          localPath,
          storeCommitPath,
          projectRoot,
          true
        );
        options.presentation.present({
          kind: 'nested-action', action: 'linked-general',
          libName: dep.libName, commit: dep.commit, indent,
        });
      } else {
        // 平台库：先补充缺失平台（与顶层依赖逻辑一致）
        const supplementResult = await options.platformSupplementCoordinator.execute({
          dependency: dep,
          platforms,
          registry,
          storePath,
          storeCoordinator: options.storeCoordinator,
          stage: 'nested-supplement',
          allowDownload: download && !dryRun,
          vars,
          useGitLightweightDownload: options.gitLightweightDownload,
          fullGit: context.downloadOptions?.fullGit,
          unshallow: context.downloadOptions?.unshallow,
          disableSparse: context.downloadOptions?.disableSparse,
          repairRequiredPlatforms,
          allowLegacyIntegrityUpgrade,
          generalLayoutConversions: options.generalLayoutConversions,
          platformLayoutConversions: options.platformLayoutConversions,
          presentation: options.presentation,
        });

        // 注册嵌套依赖
        if (supplementResult.nestedLibraries.length > 0) {
          await options.operations.registry.registerNestedLibraryReferences(registry,
            supplementResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner,
            'nested-supplement'
          );
        }

        if (supplementResult.pendingPlatformConversion) {
          const sharedPath = path.join(storeCommitPath, SHARED_PLATFORM);
          await options.projectCoordinator.apply({
            requestId: `nested-platform-conversion:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-existing',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            linkedPath: path.relative(projectRoot, localPath),
            targetPath: localPath,
            layout: 'general',
            storeSharedPath: sharedPath,
          });
          generalDependencyKeys.add(options.operations.identity.dependencyIdentityKey(dep, localPath));
          await options.operations.registry.recordLinkedDependency(
            nestedLinkedDeps,
            dep,
            localPath,
            storeCommitPath,
            projectRoot,
            true
          );
          options.presentation.present({
            kind: 'nested-action', action: 'general-conversion-pending',
            libName: dep.libName, commit: dep.commit, indent,
          });
          continue;
        }

        // 合并所有可链接的平台（已有 + 新下载）
        const allPlatforms = [...existingPlatforms, ...supplementResult.downloaded];

        // 如果补充了新平台，提示用户
        if (supplementResult.downloaded.length > 0) {
          options.presentation.present({
            kind: 'nested-action', action: 'supplemented',
            libName: dep.libName, commit: dep.commit,
            platforms: supplementResult.downloaded, indent,
          });
        }

        options.storeCoordinator.assertRegistered(
          { stage: 'nested-existing', libName: dep.libName, commit: dep.commit },
          allPlatforms,
          false
        );
        await options.projectCoordinator.apply({
          requestId: `nested-existing:${dep.libName}@${dep.commit}:${localPath}`,
          stage: 'nested-existing',
          libName: dep.libName,
          commit: dep.commit,
          projectRoot,
          linkedPath: path.relative(projectRoot, localPath),
          targetPath: localPath,
          layout: 'platform',
          storeCommitPath,
          platforms: allPlatforms,
        });
        await options.operations.registry.recordLinkedDependency(
          nestedLinkedDeps,
          dep,
          localPath,
          storeCommitPath,
          projectRoot,
          false
        );
        options.presentation.present({
          kind: 'nested-action', action: 'linked-platforms',
          libName: dep.libName, commit: dep.commit, platforms: allPlatforms, indent,
        });
      }
    } else if (download) {
      // Store 没有，需要下载
      const repairTargets = repairRequiredPlatforms.filter(
        (platform) =>
          availablePlatforms.includes(platform) ||
          platform === GENERAL_PLATFORM ||
          platform === SHARED_PLATFORM
      );
      if (repairTargets.length > 0) {
        debug(`${indent}  ${dep.libName} ${repairTargets.join(', ')} 本地缓存不完整，开始重新下载`);
      } else {
        options.presentation.present({
          kind: 'nested-action', action: 'download-started',
          libName: dep.libName, commit: dep.commit, indent,
        });
      }

      if (dryRun) {
        options.presentation.present({
          kind: 'nested-action', action: 'would-download',
          libName: dep.libName, commit: dep.commit, indent,
        });
        continue;
      }

      let downloadResult: Awaited<ReturnType<LinkDownloadCoordinator['download']>> | undefined;
      let downloadTempDir: string | undefined;
      try {
        const nestedHistoryLib = registry.getLibrary(
          registry.getLibraryKey(dep.libName, dep.commit)
        );
        const downloadMonitor = options.progress.createDownloadProgress({
          name: `${indent}  ${dep.libName}`,
          estimatedSize: nestedHistoryLib?.size,
        });

        try {
          downloadResult = await options.downloadCoordinator.download({
            url: dep.url,
            commit: dep.commit,
            branch: dep.branch,
            libName: dep.libName,
            platforms: availablePlatforms,
            sparse: dep.sparse,
            vars,
            useGitLightweightDownload: options.gitLightweightDownload,
            excludeDeleteDirs: dep.excludeDeleteDirs,
            fullGit: context.downloadOptions?.fullGit,
            unshallow: context.downloadOptions?.unshallow,
            disableSparse: context.downloadOptions?.disableSparse,
            onTempDirCreated: (tempDir, libDir) => {
              downloadTempDir = tempDir;
              downloadMonitor.start(libDir);
            },
            onHeartbeat: (message) => { downloadMonitor.heartbeat(message); },
          }, 'nested-missing', repairTargets.length > 0 ? 'integrity-repair' : 'normal');
        } finally {
          await downloadMonitor.stop();
        }
        if (!downloadResult) throw new Error(`${dep.libName} 下载未返回结果`);

        // 提示清理的平台（如果有）
        if (downloadResult.cleanedPlatforms.length > 0) {
          options.presentation.present({
            kind: 'nested-action', action: 'platform-download-filtered',
            libName: dep.libName, commit: dep.commit,
            platforms: downloadResult.cleanedPlatforms, indent,
          });
        }

        const assessment = options.operations.download.assessDownloadResult(
          availablePlatforms,
          dep.sparse,
          downloadResult,
          vars
        );
        options.operations.download.logDownloadAssessment(
          dep,
          availablePlatforms,
          downloadResult,
          assessment,
          'nested-download'
        );
        options.operations.registry.clearSatisfiedAutoUnavailablePlatforms(registry, dep, assessment.satisfiedRequested);

        if (assessment.isPureGeneral) {
          const compatibility = await options.operations.download.resolveGeneralDownloadCompatibility(registry, storePath,
            dep,
            availablePlatforms,
            downloadResult,
            'nested-missing',
            vars
          );
          if (compatibility.mode === 'convert-platform-layout') {
            await options.generalLayoutConversions.register(
              dep,
              downloadResult,
              'nested-download',
              vars,
              context.codepacPlatforms,
              { disableSparse: context.downloadOptions?.disableSparse }
            );
            options.storeCoordinator.assertRegistered(
              { stage: 'nested-missing', libName: dep.libName, commit: dep.commit },
              compatibility.platforms,
              false
            );
            await options.projectCoordinator.apply({
              requestId: `nested-layout-pending:${dep.libName}@${dep.commit}:${localPath}`,
              stage: 'nested-missing',
              libName: dep.libName,
              commit: dep.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'platform',
              storeCommitPath,
              platforms: compatibility.platforms,
            });
            await options.operations.registry.recordLinkedDependency(
              nestedLinkedDeps,
              dep,
              localPath,
              storeCommitPath,
              projectRoot,
              false
            );
            options.presentation.present({
              kind: 'nested-action', action: 'general-download-conversion-pending',
              libName: dep.libName, commit: dep.commit,
              platforms: compatibility.platforms, indent,
            });
            continue;
          }
          // General 库处理
          await options.storeCoordinator.apply({
            mode: 'general',
            requestId: downloadResult.requestId,
            stage: 'nested-missing',
            libDir: downloadResult.libDir,
            libName: dep.libName,
            commit: dep.commit,
            branch: dep.branch,
            url: dep.url,
            excludeDeleteDirs: dep.excludeDeleteDirs,
            sourceKind: 'download',
            allowLegacyIntegrityUpgrade,
            replaceIntegrityTargets: repairRequiredPlatforms.filter(
              (platform) => platform === GENERAL_PLATFORM
            ),
          });
          options.storeCoordinator.assertRegistered(
            { stage: 'nested-missing', libName: dep.libName, commit: dep.commit },
            [GENERAL_PLATFORM],
            true
          );

          const sharedPath = path.join(storeCommitPath, '_shared');
          await options.projectCoordinator.apply({
            requestId: `nested-missing:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-missing',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            linkedPath: path.relative(projectRoot, localPath),
            targetPath: localPath,
            layout: 'general',
            storeSharedPath: sharedPath,
          });
          generalDependencyKeys.add(options.operations.identity.dependencyIdentityKey(dep, localPath));
          downloadedLibs.push(dep.libName);
          await options.operations.registry.recordLinkedDependency(
            nestedLinkedDeps,
            dep,
            localPath,
            storeCommitPath,
            projectRoot,
            true
          );
          if (repairTargets.includes(GENERAL_PLATFORM)) {
            options.presentation.present({
              kind: 'nested-action', action: 'integrity-repaired',
              libName: dep.libName, commit: dep.commit,
              platforms: [GENERAL_PLATFORM], indent,
            });
          } else {
            options.presentation.present({
              kind: 'nested-action', action: 'downloaded-general',
              libName: dep.libName, commit: dep.commit, indent,
            });
          }
        } else if (assessment.downloadedRequested.length > 0) {
          // 平台库处理
          if (await options.operations.download.queuePlatformLayoutConversionIfNeeded(
            options.platformLayoutConversions,
            registry,
            dep,
            downloadResult,
            assessment.downloadedRequested,
            'nested-download',
            vars,
            options.gitLightweightDownload,
            options.presentation,
            context.downloadOptions
          )) {
            const sharedPath = path.join(storeCommitPath, SHARED_PLATFORM);
            await options.projectCoordinator.apply({
              requestId: `nested-platform-conversion:${dep.libName}@${dep.commit}:${localPath}`,
              stage: 'nested-missing',
              libName: dep.libName,
              commit: dep.commit,
              projectRoot,
              linkedPath: path.relative(projectRoot, localPath),
              targetPath: localPath,
              layout: 'general',
              storeSharedPath: sharedPath,
            });
            generalDependencyKeys.add(options.operations.identity.dependencyIdentityKey(dep, localPath));


            await options.operations.registry.recordLinkedDependency(
              nestedLinkedDeps,
              dep,
              localPath,
              storeCommitPath,
              projectRoot,
              true
            );
            continue;
          }
          const nestedAbsorbResult = await options.storeCoordinator.apply({
            mode: 'platforms',
            requestId: downloadResult.requestId,
            stage: 'nested-missing',
            libDir: downloadResult.libDir,
            platforms: assessment.downloadedRequested,
            libName: dep.libName,
            commit: dep.commit,
            branch: dep.branch,
            url: dep.url,
            excludeDeleteDirs: dep.excludeDeleteDirs,
            sourceKind: 'download',
            allowLegacyIntegrityUpgrade,
            replaceIntegrityTargets: repairRequiredPlatforms.filter(
              (target) => target !== GENERAL_PLATFORM
            ),
          });
          options.storeCoordinator.assertRegistered(
            { stage: 'nested-missing', libName: dep.libName, commit: dep.commit },
            assessment.downloadedRequested,
            false
          );
          await options.operations.registry.registerNestedLibraryReferences(registry,
            nestedAbsorbResult.nestedLibraries,
            implicitStoreReferences,
            implicitOwner,
            'nested-missing'
          );

          await options.projectCoordinator.apply({
            requestId: `nested-missing:${dep.libName}@${dep.commit}:${localPath}`,
            stage: 'nested-missing',
            libName: dep.libName,
            commit: dep.commit,
            projectRoot,
            linkedPath: path.relative(projectRoot, localPath),
            targetPath: localPath,
            layout: 'platform',
            storeCommitPath,
            platforms: assessment.downloadedRequested,
            refreshSharedContent: repairRequiredPlatforms.includes(SHARED_PLATFORM),
          });
          downloadedLibs.push(dep.libName);
          await options.operations.registry.recordLinkedDependency(
            nestedLinkedDeps,
            dep,
            localPath,
            storeCommitPath,
            projectRoot,
            false
          );

          // 检查并记录新发现的不可用平台
          const newUnavailable = assessment.unavailableRequested;
          if (newUnavailable.length > 0) {
            const updatedUnavailable = [...new Set([...unavailablePlatforms, ...newUnavailable])];
            options.operations.registry.upsertLibraryAvailability(registry, dep, updatedUnavailable);
            options.presentation.present({
              kind: 'nested-action', action: 'unavailable-recorded',
              libName: dep.libName, commit: dep.commit, platforms: newUnavailable, indent,
            });
          }

          const repaired = [
            ...assessment.downloadedRequested.filter((platform) =>
              repairRequiredPlatforms.includes(platform)
            ),
            ...(repairRequiredPlatforms.includes(SHARED_PLATFORM)
              ? [SHARED_PLATFORM]
              : []),
          ];
          if (repaired.length > 0) {
            options.presentation.present({
              kind: 'nested-action', action: 'integrity-repaired',
              libName: dep.libName, commit: dep.commit, platforms: repaired, indent,
            });
          } else {
            options.presentation.present({
              kind: 'nested-action', action: 'downloaded',
              libName: dep.libName, commit: dep.commit,
              platforms: assessment.downloadedRequested, indent,
            });
          }
        } else {
          // 所有请求的平台都不可用，记录到 registry
          const newUnavailable = [...new Set([...unavailablePlatforms, ...availablePlatforms])];
          options.operations.registry.upsertLibraryAvailability(registry, dep, newUnavailable);
          options.presentation.present({
            kind: 'nested-action', action: 'downloaded-no-platforms',
            libName: dep.libName, commit: dep.commit,
            platforms: availablePlatforms, indent,
          });
        }

      } catch (err) {
        if (downloadResult) {
          throw err;
        }
        if (repairTargets.length > 0) {
          options.presentation.present({
            kind: 'nested-action', action: 'integrity-repair-failed',
            libName: dep.libName, commit: dep.commit, platforms: repairTargets, indent,
          });
          options.presentation.present({
            kind: 'nested-action', action: 'reset-hint',
            libName: dep.libName, commit: dep.commit, indent,
          });
          debug(`${indent}  ${dep.libName} 下载失败: ${(err as Error).message}`);
          throw err;
        } else {
          options.presentation.present({
            kind: 'nested-action', action: 'download-failed',
            libName: dep.libName, commit: dep.commit, indent, error: err,
          });
          // 普通下载异常意味着嵌套 action 的结果无法确认，必须中止整个链接。
          // 成功下载但没有可用平台不会进入此分支，--no-download 也不会发起下载。
          throw err;
        }
      } finally {
        const tempDir = downloadResult?.tempDir ?? downloadTempDir;
        if (
          tempDir &&
          !options.generalLayoutConversions.retainsTempDir(tempDir) &&
          !options.platformLayoutConversions.retainsTempDir(tempDir)
        ) {
          await options.operations.download.cleanupDownloadTempDir(tempDir, {
            libName: dep.libName,
            commit: dep.commit,
            stage: 'nested-download-import',
          });
        }
      }
    } else {
      options.presentation.present({
        kind: 'nested-action', action: 'missing-download-disabled',
        libName: dep.libName, commit: dep.commit, indent,
      });
    }
  }
}


export interface NestedDependencyCoordinatorRequest
  extends Omit<NestedDependencyExecutionOptions, 'operations' | 'nestedLinkedDeps'> {
  actions: DependencyScopeAction[];
  context: NestedContext;
}

export class NestedDependencyCoordinator {
  constructor(private readonly operations: NestedDependencyOperations) {}

  async execute(request: NestedDependencyCoordinatorRequest): Promise<DependencyRef[]> {
    const nestedLinkedDeps: DependencyRef[] = [];
    debug(
      `[link-nested] 协调开始: project=${request.projectRoot}, scope=${request.scope ?? 'main'}, ` +
      `actions=${request.actions.length}, depth=${request.context.depth}, ` +
      `platforms=${request.context.platforms.join(',') || 'none'}, ` +
      `vars=${Object.keys(request.context.vars ?? {}).join(',') || 'none'}`
    );
    if (request.actions.length === 0) {
      debug(
        `[link-nested] 协调完成: project=${request.projectRoot}, scope=${request.scope ?? 'main'}, ` +
        'actions=0, linked=0, output=unchanged'
      );
      return nestedLinkedDeps;
    }

    request.presentation.present({ kind: 'scope', action: 'blank-line' });
    request.presentation.present({ kind: 'scope', action: 'section-break' });
    request.presentation.present({
      kind: 'scope',
      action: 'nested-actions-found',
      dependencyCount: request.actions.length,
    });

    const options: NestedDependencyExecutionOptions = {
      ...request,
      operations: this.operations,
      nestedLinkedDeps,
    };
    try {
      for (const action of request.actions) {
        await processAction(action, request.context, new Set(), options);
      }
    } catch (error) {
      debug(
        `[link-nested] 协调失败: project=${request.projectRoot}, scope=${request.scope ?? 'main'}, ` +
        `actions=${request.actions.length}, linked=${nestedLinkedDeps.length}, ` +
        `message=${error instanceof Error ? error.message : String(error)}, output=propagate`
      );
      throw error;
    }
    debug(
      `[link-nested] 协调完成: project=${request.projectRoot}, scope=${request.scope ?? 'main'}, ` +
      `actions=${request.actions.length}, linked=${nestedLinkedDeps.length}, output=linked-dependencies`
    );
    return nestedLinkedDeps;
  }
}
