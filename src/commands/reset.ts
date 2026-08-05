/**
 * reset 命令 - 重置错误的库缓存与元数据
 */
import path from 'path';
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import { getRegistry } from '../core/registry.js';
import type RegistryManager from '../core/registry.js';
import { prepareRegistryForWrite } from '../core/registry-lifecycle.js';
import { getStorePath } from '../core/config.js';
import { resolveProjectRootPath } from '../core/parser.js';
import {
  dependencySelectionFromProject,
  hasGraphErrors,
  resolveProjectDependencyGraph,
  type ProjectDependencySelection,
} from '../core/project-dependency-graph.js';
import {
  GENERAL_PLATFORM,
  getRegistryPath,
  shrinkHome,
} from '../core/platform.js';
import { inspectManagedProjectLinksForRemoval } from '../core/linker.js';
import { hasMaterializationMarkerForSource } from '../core/store-write-protection.js';
import { Transaction } from '../core/transaction.js';
import { SpaceService } from '../core/space/service.js';
import type { PreparedCleanupExecution } from '../core/space/cleanup-executor.js';
import type { CleanupGroupPlan } from '../core/space/types.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { confirmAction, PROMPT_CANCELLED } from '../utils/prompt.js';
import { info, warn, success, error, blank, separator, debug } from '../utils/logger.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import type { ProjectInfo } from '../types/index.js';

interface ResetOptions {
  global?: boolean;
  yes?: boolean;
}

interface ResetTarget {
  libName: string;
  commit: string;
}

interface ProjectMatch {
  projectHash: string;
  project: ProjectInfo;
  matchedDeps: ProjectInfo['dependencies'];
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
  let stage = 'validate-input';
  let failedOperation = 'validate-options';
  let projectContext = path.resolve(currentPath);
  let transaction: Transaction | undefined;
  let transactionCommitted = false;
  let registryState = 'unchanged';
  let storeState = 'not-started';
  let registry: RegistryManager | undefined;
  let registrySnapshot: ReturnType<RegistryManager['snapshotState']> | undefined;
  let cleanupExecutor: ReturnType<SpaceService['createCleanupExecutor']> | undefined;
  let preparedCleanup: PreparedCleanupExecution | undefined;

  try {
    if (options.global && commit) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: '`-g` 与 `<commit>` 不能同时使用',
      });
    }

    const storePath = await getStorePath();
    if (!storePath) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.CONFIG,
        message: 'Store 路径未配置，请先运行 tanmi-dock init',
      });
    }
    stage = 'prepare-registry';
    failedOperation = 'prepare-registry-for-write';
    const preparation = await prepareRegistryForWrite({ command: 'reset', storeRoot: storePath });
    registry = preparation.registry;
    debug(
      `[reset] Registry 写入准备完成: command=reset, project=${projectContext}, ` +
        `transaction=none, stage=${stage}, ` +
        `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
        `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
        `registryMigrated=${preparation.migration.changed}, ` +
        `registryState=${preparation.migration.changed ? 'modified-by-history-migration' : 'unchanged'}, ` +
        `storeState=${preparation.recoveredStoreChanges > 0 ? 'modified-by-history-recovery' : 'unchanged'}`
    );
    const spaceService = new SpaceService(registry, storePath);
    cleanupExecutor = spaceService.createCleanupExecutor();

    stage = 'recover-store-cleanup';
    failedOperation = 'recover-store-cleanup';
    storeState = 'recovering-history';
    const recoveredCleanups = await cleanupExecutor.recoverPending();
    registryState = recoveredCleanups > 0 ? 'modified-by-history-recovery' : 'unchanged';
    storeState =
      recoveredCleanups > 0
        ? `history-recovered:${recoveredCleanups}`
        : 'history-checked-no-changes';
    debug(
      `[reset] 历史清理日志恢复完成: command=reset, project=${projectContext}, ` +
        `transaction=none, stage=${stage}, recovered=${recoveredCleanups}, ` +
        `registryState=${registryState}, storeState=${storeState}`
    );

    let projectRoot: string | null = null;
    let targets: ResetTarget[] = [];

    stage = 'resolve-targets';
    failedOperation = 'resolve-reset-targets';
    if (options.global) {
      targets = collectGlobalTargets(registry, libName);
      projectContext = 'global';
    } else if (commit) {
      targets = [{ libName, commit }];
      projectContext = 'global';
    } else {
      projectRoot = await resolveCurrentProjectRoot(currentPath);
      projectContext = projectRoot;
      targets = await collectProjectTargets(registry, projectRoot, libName);
    }

    targets = dedupeTargets(targets);
    if (targets.length === 0) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.NOINPUT,
        message: `未找到需要重置的库: ${libName}`,
      });
    }

    const projectMatches = collectProjectMatches(registry, targets);
    const affectedProjects = [
      ...new Map(projectMatches.map((match) => [match.projectHash, match])).values(),
    ];

    renderResetSummary(projectRoot, targets, affectedProjects);

    stage = 'confirm';
    failedOperation = 'confirm-reset';
    const shouldProceed = await confirmReset(affectedProjects, options.yes ?? false);
    if (!shouldProceed) {
      info('已取消 reset');
      return;
    }

    stage = 'validate-project-paths';
    failedOperation = 'inspect-project-paths';
    const projectPaths = await inspectResetProjectPaths(affectedProjects, storePath);

    stage = 'build-store-plan';
    failedOperation = 'build-store-cleanup-plan';
    const cleanupPlan = await spaceService.buildCleanupPlan({
      reason: 'reset',
      selections: targets.map((target) => ({ id: target, platforms: 'all' as const })),
      requireUnreferenced: false,
      allowUnknownContent: true,
      allowUnknownIntegrityVersion: true,
    });
    for (const warningMessage of cleanupPlan.warnings) warn(`[space] ${warningMessage}`);
    const missingCleanupTargets = targets.filter(
      (target) =>
        !cleanupPlan.groups.some(
          (group) =>
            group.id.libName === target.libName && group.id.commit === target.commit
        )
    );
    if (cleanupPlan.warnings.length > 0 || missingCleanupTargets.length > 0) {
      const missing = missingCleanupTargets
        .map((target) => `${target.libName}@${target.commit}`)
        .join(',');
      debug(
        `[reset] Store 清理计划不完整: command=reset, project=${projectContext}, ` +
          `plan=${cleanupPlan.id}, warnings=${cleanupPlan.warnings.length}, ` +
          `missingTargets=${missing || 'none'}, action=stop-before-project-transaction`
      );
      throw new CommandFailure({
        exitCode: EXIT_CODES.IOERR,
        message:
          cleanupPlan.warnings.length > 0
            ? 'Store 清理计划包含无法执行的目标，reset 已停止'
            : `Store 清理计划缺少目标，reset 已停止: ${missing}`,
      });
    }
    storeState = 'plan-ready';

    debug(
      `[reset] 重置预检完成: command=reset, project=${projectContext}, transaction=none, ` +
        `stage=${stage}, targets=${targets.length}, affectedProjects=${affectedProjects.length}, ` +
        `projectPaths=${projectPaths.length}, cleanupPlan=${cleanupPlan.id}, ` +
        `cleanupGroups=${cleanupPlan.groups.length}, store=${storePath}, ` +
        `registryState=${registryState}, storeState=${storeState}`
    );

    const transactionRoot =
      projectPaths[0]?.projectPath ?? projectRoot ?? path.resolve(currentPath);
    const allowedProjectRoots = [
      ...new Set([transactionRoot, ...projectPaths.map((item) => item.projectPath)]),
    ];
    stage = 'start-project-transaction';
    failedOperation = 'start-project-transaction';
    transaction = await Transaction.start(transactionRoot, storePath, allowedProjectRoots);
    registrySnapshot = registry.snapshotState();
    await transaction.prepareFileSnapshot(getRegistryPath(), 'registry-save');

    stage = 'prepare-store-cleanup';
    failedOperation = 'persist-store-cleanup-plan';
    storeState = 'persisting-plan';
    preparedCleanup = await cleanupExecutor.prepare(cleanupPlan, {
      deferredUntilProjectReferencesRemoved: true,
    });
    storeState = 'plan-persisted';
    debug(
      `[reset] Store 清理计划持久化完成: command=reset, project=${projectContext}, ` +
        `transaction=${transaction.id}, stage=${stage}, plan=${cleanupPlan.id}, ` +
        `groups=${cleanupPlan.groups.length}, registryState=${registryState}, storeState=${storeState}`
    );

    stage = 'project-cleanup';
    failedOperation = 'cleanup-project-links';
    for (const item of projectPaths) {
      await transaction.preparePathReplacement(item.localPath, item.kind);
      info(
        item.kind === 'general-copy'
          ? `清理 General 项目副本: ${shrinkHome(item.localPath)}`
          : `清理项目链接: ${shrinkHome(item.localPath)}`
      );
    }

    stage = 'registry-update';
    failedOperation = 'remove-project-dependency-metadata';
    removeProjectDependencyMetadata(registry, targets, affectedProjects);

    stage = 'registry-save';
    failedOperation = 'save-registry';
    await registry.save();
    registryState = 'written';

    stage = 'commit-project-transaction';
    failedOperation = 'commit-project-transaction';
    await transaction.commit();
    transactionCommitted = true;
    registryState = 'committed';

    stage = 'store-cleanup';
    failedOperation = 'execute-store-cleanup-plan';
    storeState = 'executing';
    debug(
      `[reset] Store 清理开始: command=reset, project=${projectContext}, ` +
        `transaction=${transaction.id}, stage=${stage}, plan=${cleanupPlan.id}, ` +
        `groups=${cleanupPlan.groups.length}, expected=${cleanupPlan.expectedRelease.bytes}, ` +
        `registryState=${registryState}, storeState=${storeState}`
    );
    if (!registry) throw new Error('reset Store 清理缺少 Registry 上下文');
    const cleanupRegistry = registry;
    const cleanupResult = await cleanupExecutor.executePrepared(preparedCleanup, {
      validateGroup: (group) => assertResetCleanupGroupUnreferenced(cleanupRegistry, group),
    });
    storeState =
      cleanupResult.status === 'completed' ? 'completed' : 'execution-finished-incomplete';
    debug(
      `[reset] Store 清理返回: command=reset, project=${projectContext}, ` +
        `transaction=${transaction.id}, stage=${stage}, plan=${cleanupPlan.id}, ` +
        `status=${cleanupResult.status}, succeeded=${cleanupResult.succeeded.length}, ` +
        `failed=${cleanupResult.failed.length}, released=${cleanupResult.released.bytes}, ` +
        `registryState=${registryState}, storeState=${storeState}`
    );
    if (cleanupResult.status !== 'completed') {
      throw new CommandFailure({
        exitCode: EXIT_CODES.IOERR,
        message: `Store 重置未完整完成: ${cleanupResult.failed.map((item) => item.message).join('; ')}`,
      });
    }

    blank();
    separator();
    success(`完成: 已重置 ${targets.length} 个 commit`);
    debug(
      `[reset] 重置完成: command=reset, project=${projectContext}, transaction=${transaction.id}, ` +
        `stage=completed, failedOperation=none, rollback=not-required, ` +
        `registryState=${registryState}, storeState=${storeState}, finalExitCode=0`
    );
  } catch (err) {
    const failure = toCommandFailure(err, EXIT_CODES.IOERR);
    if (transactionCommitted && stage === 'store-cleanup' && storeState === 'executing') {
      storeState = 'execution-interrupted-recovery-required';
    }
    let rollbackState = 'not-started';
    if (transaction && !transactionCommitted) {
      try {
        const rollbackErrors = await transaction.rollback();
        rollbackState =
          rollbackErrors.length === 0 ? 'completed' : `incomplete:${rollbackErrors.length}`;
        registryState = rollbackErrors.length === 0 ? 'restored-on-disk' : 'unknown-on-disk';
      } catch (rollbackErr) {
        rollbackState = 'failed';
        registryState = 'unknown-on-disk';
        debug(
          `[reset] 项目事务回滚异常: command=reset, project=${projectContext}, ` +
            `transaction=${transaction.id}, stage=${stage}, failedOperation=rollback, ` +
            `message=${(rollbackErr as Error).message}`
        );
      }
      if (registry && registrySnapshot) {
        registry.restoreState(registrySnapshot);
        registryState = `${registryState}+memory-restored`;
      }
      if (cleanupExecutor && preparedCleanup && rollbackState === 'completed') {
        const cleanupToDiscard = preparedCleanup;
        try {
          await cleanupExecutor.discardPrepared(cleanupToDiscard);
          preparedCleanup = undefined;
          storeState = 'plan-discarded-after-rollback';
        } catch (discardErr) {
          storeState = 'plan-persisted-recovery-required';
          debug(
            `[reset] 清理计划取消失败: command=reset, project=${projectContext}, ` +
              `transaction=${transaction.id}, plan=${cleanupToDiscard.plan.id}, ` +
              `stage=${stage}, failedOperation=discard-store-cleanup-plan, ` +
              `message=${(discardErr as Error).message}`
          );
        }
      }
    }
    if (transactionCommitted) {
      debug(
        `[reset] 重置提交后失败: command=reset, project=${projectContext}, ` +
          `transaction=${transaction?.id ?? 'none'}, stage=${stage}, ` +
          `failedOperation=${failedOperation}, projectTransaction=committed, ` +
          `registryState=${registryState}, storeState=${storeState}, ` +
          `finalExitCode=${failure.exitCode}, message=${failure.message}`
      );
    } else {
      debug(
        `[reset] 重置失败完成: command=reset, project=${projectContext}, ` +
          `transaction=${transaction?.id ?? 'none'}, stage=${stage}, ` +
          `failedOperation=${failedOperation}, rollback=${rollbackState}, ` +
          `registryState=${registryState}, storeState=${storeState}, ` +
          `finalExitCode=${failure.exitCode}, message=${failure.message}`
      );
    }
    throw failure;
  }
}

function collectGlobalTargets(registry: ReturnType<typeof getRegistry>, libName: string): ResetTarget[] {
  const targets: ResetTarget[] = [];
  const seen = new Set<string>();

  for (const lib of registry.listLibraries()) {
    if (lib.libName !== libName) continue;
    const key = `${lib.libName}:${lib.commit}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ libName: lib.libName, commit: lib.commit });
    }
  }

  for (const store of registry.listStores()) {
    if (store.libName !== libName) continue;
    const key = `${store.libName}:${store.commit}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ libName: store.libName, commit: store.commit });
    }
  }

  return targets;
}

async function resolveCurrentProjectRoot(inputPath: string): Promise<string> {
  const { normalizedPath, configPath } = await resolveProjectRootPath(inputPath);
  if (!configPath) {
    throw new Error('`td reset <lib>` 只能在项目目录下使用');
  }
  return normalizedPath;
}

async function collectProjectTargets(
  registry: ReturnType<typeof getRegistry>,
  projectRoot: string,
  libName: string
): Promise<ResetTarget[]> {
  const projectHash = registry.hashPath(projectRoot);
  const project = registry.getProject(projectHash);
  if (project) {
    const registryTargets = project.dependencies
      .filter((dep) => dep.libName === libName)
      .map((dep) => ({ libName: dep.libName, commit: dep.commit }));
    if (registryTargets.length > 0) {
      debug(
        `[reset] 项目目标解析完成: project=${projectRoot}, lib=${libName}, ` +
          `source=registry-linked-state, targets=${registryTargets.length}, diagnostics=0`
      );
      return registryTargets;
    }
    return collectTargetsFromConfigs(projectRoot, libName, {
      platforms: project.platforms ?? [],
      selection: dependencySelectionFromProject(project),
      selectionSource: 'registry-selection',
    });
  }

  return collectTargetsFromConfigs(projectRoot, libName, {
    platforms: [],
    selection: { optionalConfigs: [], submodules: 'all' },
    selectionSource: 'unregistered-all-platforms-and-submodules',
  });
}

async function collectTargetsFromConfigs(
  projectRoot: string,
  libName: string,
  options: {
    platforms: string[];
    selection: ProjectDependencySelection;
    selectionSource: 'registry-selection' | 'unregistered-all-platforms-and-submodules';
  }
): Promise<ResetTarget[]> {
  const { configPath } = await resolveProjectRootPath(projectRoot);
  if (!configPath) return [];

  debug(
    `[reset] 项目声明图解析开始: project=${projectRoot}, lib=${libName}, ` +
      `config=${configPath}, selectionSource=${options.selectionSource}, ` +
      `platforms=${options.platforms.join(',') || 'all'}, ` +
      `optional=${options.selection.optionalConfigs.join(',') || 'none'}, ` +
      `submodules=${options.selection.submodules === 'all'
        ? 'all'
        : options.selection.submodules.map((item) => item.relativePath).join(',') || 'none'}`
  );
  const graph = await resolveProjectDependencyGraph({
    projectRoot,
    configPath,
    platforms: options.platforms,
    selection: options.selection,
  });
  if (hasGraphErrors(graph)) {
    const messages = graph.diagnostics
      .filter((diagnostic) => diagnostic.severity === 'error')
      .map((diagnostic) => diagnostic.message);
    debug(
      `[reset] 项目声明图解析失败: project=${projectRoot}, lib=${libName}, ` +
        `selectionSource=${options.selectionSource}, nodes=${graph.nodes.length}, ` +
        `diagnostics=${graph.diagnostics.length}, errors=${messages.length}, ` +
        `action=stop-before-reset, messages=${messages.join(' | ')}`
    );
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: `项目依赖配置解析失败，reset 已停止: ${messages.join('; ')}`,
    });
  }

  const targets = graph.nodes
    .filter((node) => node.dependency.libName === libName)
    .map((node) => ({
      libName: node.dependency.libName,
      commit: node.dependency.commit,
    }));
  debug(
    `[reset] 项目声明图解析完成: project=${projectRoot}, lib=${libName}, ` +
      `selectionSource=${options.selectionSource}, nodes=${graph.nodes.length}, ` +
      `diagnostics=${graph.diagnostics.length}, targets=${targets.length}`
  );
  return targets;
}

function dedupeTargets(targets: ResetTarget[]): ResetTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.libName}:${target.commit}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectProjectMatches(
  registry: ReturnType<typeof getRegistry>,
  targets: ResetTarget[]
): ProjectMatch[] {
  const targetSet = new Set(targets.map((target) => `${target.libName}:${target.commit}`));
  const matches: ProjectMatch[] = [];

  for (const [projectHash, project] of Object.entries(registry.getRaw().projects)) {
    const matchedDeps = project.dependencies.filter((dep) =>
      targetSet.has(`${dep.libName}:${dep.commit}`)
    );
    if (matchedDeps.length > 0) {
      matches.push({ projectHash, project, matchedDeps });
    }
  }

  return matches;
}

function renderResetSummary(
  projectRoot: string | null,
  targets: ResetTarget[],
  projectMatches: ProjectMatch[]
): void {
  if (projectRoot) {
    info(`项目范围重置: ${shrinkHome(projectRoot)}`);
  } else {
    info('全局范围重置');
  }
  info(`目标 commit: ${targets.map((target) => `${target.libName}@${target.commit.slice(0, 8)}`).join(', ')}`);

  if (projectMatches.length > 0) {
    blank();
    info('受影响项目:');
    for (const match of projectMatches) {
      const deps = match.matchedDeps.map((dep) => `${dep.libName}@${dep.commit.slice(0, 8)}`).join(', ');
      info(`  - ${shrinkHome(match.project.path)} -> ${deps}`);
    }
  }
}

async function confirmReset(projectMatches: ProjectMatch[], autoYes: boolean): Promise<boolean> {
  if (autoYes) return true;

  let message = `确认重置 ${projectMatches.length} 个项目引用涉及的缓存与元数据?`;
  if (projectMatches.length === 0) {
    message = '确认重置目标缓存与元数据?';
  }

  const confirmed = await confirmAction(message, false);
  if (confirmed === PROMPT_CANCELLED) return false;
  return confirmed;
}

interface ResetProjectPath {
  projectPath: string;
  localPath: string;
  kind: 'linked-path' | 'general-copy';
}

function resolveProjectDependencyPath(projectPath: string, linkedPath: string): string {
  const root = path.resolve(projectPath);
  const target = path.resolve(root, linkedPath);
  const relative = path.relative(root, target);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`项目依赖路径超出项目目录: project=${root}, linkedPath=${linkedPath}`);
  }
  return target;
}

async function inspectResetProjectPaths(
  projectMatches: ProjectMatch[],
  storePath: string
): Promise<ResetProjectPath[]> {
  interface ResetDependencyPath {
    projectPath: string;
    localPath: string;
    libName: string;
    commit: string;
    platforms: string[];
  }
  const dependenciesByPath = new Map<string, ResetDependencyPath>();
  const result: ResetProjectPath[] = [];

  for (const match of projectMatches) {
    for (const dep of match.matchedDeps) {
      const localPath = resolveProjectDependencyPath(match.project.path, dep.linkedPath);
      const existing = dependenciesByPath.get(localPath);
      if (existing) {
        if (existing.libName !== dep.libName || existing.commit !== dep.commit) {
          throw new CommandFailure({
            exitCode: EXIT_CODES.DATAERR,
            message:
              `同一项目链接登记了不同依赖: path=${localPath}, ` +
              `first=${existing.libName}@${existing.commit}, next=${dep.libName}@${dep.commit}`,
          });
        }
        if (!existing.platforms.includes(dep.platform)) existing.platforms.push(dep.platform);
        continue;
      }
      dependenciesByPath.set(localPath, {
        projectPath: match.project.path,
        localPath,
        libName: dep.libName,
        commit: dep.commit,
        platforms: [dep.platform],
      });
    }
  }

  for (const dependency of dependenciesByPath.values()) {
    try {
      const removal = await inspectManagedProjectLinksForRemoval(
        dependency.localPath,
        storePath,
        {
          libName: dependency.libName,
          commit: dependency.commit,
          platforms: dependency.platforms,
        }
      );
      for (const linkPath of removal.linkPaths) {
        result.push({
          projectPath: dependency.projectPath,
          localPath: linkPath,
          kind: 'linked-path',
        });
      }
      if (
        removal.kind === 'none' &&
        dependency.platforms.includes(GENERAL_PLATFORM) &&
        (await hasMaterializationMarkerForSource(
          dependency.localPath,
          path.join(storePath, dependency.libName, dependency.commit, '_shared')
        ))
      ) {
        result.push({
          projectPath: dependency.projectPath,
          localPath: dependency.localPath,
          kind: 'general-copy',
        });
      }
    } catch (err) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.IOERR,
        message: `检查项目链接失败: ${shrinkHome(dependency.localPath)} - ${(err as Error).message}`,
        cause: err,
      });
    }
  }
  return result;
}

function removeProjectDependencyMetadata(
  registry: ReturnType<typeof getRegistry>,
  targets: ResetTarget[],
  projectMatches: ProjectMatch[]
): void {
  const targetSet = new Set(targets.map((target) => `${target.libName}:${target.commit}`));

  for (const match of projectMatches) {
    const remaining = match.project.dependencies.filter(
      (dep) => !targetSet.has(`${dep.libName}:${dep.commit}`)
    );
    registry.updateProject(match.projectHash, { dependencies: remaining });
  }
}

async function assertResetCleanupGroupUnreferenced(
  registry: ReturnType<typeof getRegistry>,
  group: CleanupGroupPlan
): Promise<void> {
  const storeKeys = new Set(group.storeKeys);
  const referencingProjects = registry.listProjects().filter(
    (project) =>
      project.dependencies.some(
        (dependency) =>
          dependency.libName === group.id.libName && dependency.commit === group.id.commit
      ) ||
      project.implicitStoreReferences?.some((reference) =>
        reference.storeKeys.some((storeKey) => storeKeys.has(storeKey))
      )
  );
  if (referencingProjects.length === 0) return;

  debug(
    `[reset] Store 清理保留仍有项目引用的目标: planGroup=${group.id.libName}@${group.id.commit}, ` +
      `platform=${group.platform ?? 'all'}, projects=${referencingProjects.map((project) => project.path).join(',')}, ` +
      'action=keep-store-and-registry'
  );
  throw new Error(
    `目标仍被项目引用: ${referencingProjects.map((project) => shrinkHome(project.path)).join(', ')}`
  );
}

export default createResetCommand;
