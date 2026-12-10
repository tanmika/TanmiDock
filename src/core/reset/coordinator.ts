import path from 'path';
import * as config from '../config.js';
import type RegistryManager from '../registry.js';
import { WriteRecoveryCoordinator } from '../write-recovery-coordinator.js';
import { getRegistryPath } from '../platform.js';
import { Transaction } from '../transaction.js';
import { commitProjectTransaction } from '../project-transaction-commit.js';
import { SpaceService } from '../space/service.js';
import type { PreparedCleanupExecution } from '../space/cleanup-executor.js';
import { debug } from '../../utils/logger.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../../utils/exit-codes.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import {
  assertResetCleanupGroupUnreferenced,
  assertResetTargetsUnreferencedAfterReset,
  collectGlobalTargets,
  collectProjectMatches,
  collectResidualProjectMatches,
  collectProjectTargets,
  dedupeTargets,
  inspectResetProjectPaths,
  removeProjectDependencyMetadata,
  resolveCurrentProjectRoot,
  type ResetProjectMatch,
  type ResetProjectPath,
  type ResetTarget,
} from './planning.js';

const logResultSafely = createSafeResultLogger('registry');
const presentCommittedResultSafely = createSafeResultLogger('reset');

export type { ResetTarget } from './planning.js';

export interface ResetCoordinatorRequest {
  libName: string;
  commit?: string;
  global?: boolean;
  currentPath: string;
  interaction: ResetInteraction;
  presentation: ResetPresentation;
}

export interface ResetConfirmationRequest {
  affectedProjectCount: number;
}

/** reset 的确认由命令适配器负责，核心只提供确认所需的业务事实。 */
export interface ResetInteraction {
  confirm(request: ResetConfirmationRequest): Promise<boolean>;
}

export type ResetPresentationEvent =
  | {
      type: 'summary';
      projectRoot: string | null;
      targets: ResetTarget[];
      affectedProjects: Array<{
        path: string;
        dependencies: Array<{ libName: string; commit: string }>;
      }>;
    }
  | { type: 'cleanup-warning'; message: string }
  | { type: 'project-path-removal'; kind: ResetProjectPath['kind']; localPath: string }
  | { type: 'cancelled' }
  | { type: 'completed'; targetCount: number };

/** 核心仅产生结构化展示事件，终端文字与输出通道继续由命令层决定。 */
export interface ResetPresentation {
  present(event: ResetPresentationEvent): void;
}

export type ResetCoordinatorResult =
  | { status: 'completed'; targetCount: number }
  | { status: 'cancelled'; targetCount: number };

export interface ResetCoordinatorOperations {
  loadConfig(): Promise<unknown>;
  prepareWriteRecovery(): ReturnType<WriteRecoveryCoordinator['prepare']>;
  createSpaceService(registry: RegistryManager, storePath: string): SpaceService;
  inspectProjectPaths(
    projectMatches: ResetProjectMatch[],
    storePath: string
  ): Promise<ResetProjectPath[]>;
  startTransaction(
    projectRoot: string,
    storePath: string,
    allowedProjectRoots: string[]
  ): Promise<Transaction>;
  getRegistryPath(): string;
}

export const defaultResetCoordinatorOperations: ResetCoordinatorOperations = {
  loadConfig: () => config.load(),
  prepareWriteRecovery: () => new WriteRecoveryCoordinator().prepare({ command: 'reset' }),
  createSpaceService: (registry, storePath) => new SpaceService(registry, storePath),
  inspectProjectPaths: (projectMatches, storePath) =>
    inspectResetProjectPaths(projectMatches, storePath),
  startTransaction: (projectRoot, storePath, allowedProjectRoots) =>
    Transaction.start(projectRoot, storePath, allowedProjectRoots),
  getRegistryPath,
};

/**
 * 拥有一次 reset 的完整写入顺序。命令层只提供参数、确认和展示端口；
 * 项目事务、Registry 快照与 Cleanup 日志继续使用各自原有实现和持久状态。
 */
export class ResetCoordinator {
  constructor(
    private readonly operations: ResetCoordinatorOperations = defaultResetCoordinatorOperations
  ) {}

  async execute(request: ResetCoordinatorRequest): Promise<ResetCoordinatorResult> {
    let stage = 'validate-input';
    let failedOperation = 'validate-options';
    let projectContext = path.resolve(request.currentPath);
    let transaction: Transaction | undefined;
    let transactionCommitted = false;
    let registryState = 'unchanged';
    let storeState = 'not-started';
    let registry: RegistryManager | undefined;
    let registrySnapshot: ReturnType<RegistryManager['snapshotState']> | undefined;
    let cleanupExecutor: ReturnType<SpaceService['createCleanupExecutor']> | undefined;
    let preparedCleanup: PreparedCleanupExecution | undefined;

    try {
      if (request.global && request.commit) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.MISUSE,
          message: '`-g` 与 `<commit>` 不能同时使用',
        });
      }

      await this.operations.loadConfig();
      stage = 'prepare-registry';
      failedOperation = 'prepare-write-recovery';
      const preparation = await this.operations.prepareWriteRecovery();
      const storePath = preparation.storePath;
      registry = preparation.registry;
      registryState = preparation.registryMigration.changed
        ? 'modified-by-history-migration'
        : preparation.recoveredCleanupGroups > 0
          ? 'modified-by-history-recovery'
          : 'unchanged';
      storeState = preparation.recoveredCleanupGroups > 0
        ? `history-recovered:${preparation.recoveredCleanupGroups}`
        : preparation.recoveredStoreChanges > 0
          ? `history-store-changes-recovered:${preparation.recoveredStoreChanges}`
          : 'history-checked-no-changes';
      debug(
        `[reset] Registry 写入准备完成: command=reset, project=${projectContext}, ` +
          `transaction=none, stage=${stage}, ` +
          `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
          `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
          `recoveredCleanupGroups=${preparation.recoveredCleanupGroups}, ` +
          `recoveredStoreMigrations=${preparation.recoveredStoreMigrations}, ` +
          `initialStore=${preparation.initialStorePath}, store=${storePath}, ` +
          `registryMigrated=${preparation.registryMigration.changed}, ` +
          `registryState=${registryState}, storeState=${storeState}`
      );
      const spaceService = this.operations.createSpaceService(registry, storePath);
      cleanupExecutor = spaceService.createCleanupExecutor();

      let projectRoot: string | null = null;
      let targets: ResetTarget[] = [];

      stage = 'resolve-targets';
      failedOperation = 'resolve-reset-targets';
      if (request.global) {
        targets = collectGlobalTargets(registry, request.libName);
        projectContext = 'global';
      } else if (request.commit) {
        targets = [{ libName: request.libName, commit: request.commit }];
        projectContext = 'global';
      } else {
        projectRoot = await resolveCurrentProjectRoot(request.currentPath);
        projectContext = projectRoot;
        targets = await collectProjectTargets(registry, projectRoot, request.libName);
      }

      targets = dedupeTargets(targets);
      if (targets.length === 0) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.NOINPUT,
          message: `未找到需要重置的库: ${request.libName}`,
        });
      }

      const registeredMatches = collectProjectMatches(registry, targets);
      const projectMatches = [
        ...registeredMatches,
        ...(await collectResidualProjectMatches(
          registry,
          targets,
          new Set(registeredMatches.map((match) => match.projectHash))
        )),
      ];
      const affectedProjects = [
        ...new Map(projectMatches.map((match) => [match.projectHash, match])).values(),
      ];
      request.presentation.present({
        type: 'summary',
        projectRoot,
        targets,
        affectedProjects: affectedProjects.map((match) => ({
          path: match.project.path,
          dependencies: match.matchedDeps.map((dependency) => ({
            libName: dependency.libName,
            commit: dependency.commit,
          })),
        })),
      });

      stage = 'confirm';
      failedOperation = 'confirm-reset';
      const shouldProceed = await request.interaction.confirm({
        affectedProjectCount: affectedProjects.length,
      });
      if (!shouldProceed) {
        request.presentation.present({ type: 'cancelled' });
        return { status: 'cancelled', targetCount: targets.length };
      }

      stage = 'validate-project-paths';
      failedOperation = 'inspect-project-paths';
      const projectPaths = await this.operations.inspectProjectPaths(
        affectedProjects,
        storePath
      );

      stage = 'build-store-plan';
      failedOperation = 'build-store-cleanup-plan';
      const cleanupPlan = await spaceService.buildCleanupPlan({
        reason: 'reset',
        selections: targets.map((target) => ({ id: target, platforms: 'all' as const })),
        requireUnreferenced: false,
        allowUnknownContent: true,
        allowUnknownIntegrityVersion: true,
      });
      for (const warningMessage of cleanupPlan.warnings) {
        request.presentation.present({ type: 'cleanup-warning', message: warningMessage });
      }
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
      failedOperation = 'verify-store-unreferenced-after-reset';
      assertResetTargetsUnreferencedAfterReset(
        registry,
        cleanupPlan.groups,
        targets,
        affectedProjects
      );
      storeState = 'plan-ready';

      debug(
        `[reset] 重置预检完成: command=reset, project=${projectContext}, transaction=none, ` +
          `stage=${stage}, targets=${targets.length}, affectedProjects=${affectedProjects.length}, ` +
          `projectPaths=${projectPaths.length}, cleanupPlan=${cleanupPlan.id}, ` +
          `cleanupGroups=${cleanupPlan.groups.length}, store=${storePath}, ` +
          `registryState=${registryState}, storeState=${storeState}`
      );

      const transactionRoot =
        projectPaths[0]?.projectPath ?? projectRoot ?? path.resolve(request.currentPath);
      const allowedProjectRoots = [
        ...new Set([transactionRoot, ...projectPaths.map((item) => item.projectPath)]),
      ];
      stage = 'start-project-transaction';
      failedOperation = 'start-project-transaction';
      transaction = await this.operations.startTransaction(
        transactionRoot,
        storePath,
        allowedProjectRoots
      );
      registrySnapshot = registry.snapshotState();
      await transaction.prepareFileSnapshot(this.operations.getRegistryPath(), 'registry-save');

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
        request.presentation.present({
          type: 'project-path-removal',
          kind: item.kind,
          localPath: item.localPath,
        });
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
      const commitResult = await commitProjectTransaction(transaction);
      transactionCommitted = true;
      registryState = 'committed';
      if (commitResult.commitCall === 'threw-after-commit') {
        logResultSafely(
          () => debug(
            `[reset] 项目事务提交调用异常但状态已提交: command=reset, ` +
              `project=${projectContext}, transaction=${transaction!.id}, ` +
              `status=${transaction!.getStatus()}, action=continue-store-cleanup, ` +
              `message=${commitResult.deferredIssue instanceof Error
                ? commitResult.deferredIssue.message
                : String(commitResult.deferredIssue)}`
          ),
          `reset-commit-deferred:${transaction.id}`
        );
      }

      stage = 'store-cleanup';
      failedOperation = 'execute-store-cleanup-plan';
      storeState = 'executing';
      debug(
        `[reset] Store 清理开始: command=reset, project=${projectContext}, ` +
          `transaction=${transaction.id}, stage=${stage}, plan=${cleanupPlan.id}, ` +
          `groups=${cleanupPlan.groups.length}, expected=${cleanupPlan.expectedRelease.bytes}, ` +
          `registryState=${registryState}, storeState=${storeState}`
      );
      const cleanupRegistry = registry;
      const cleanupResult = await cleanupExecutor.executePrepared(preparedCleanup, {
        validateGroup: (group) =>
          assertResetCleanupGroupUnreferenced(cleanupRegistry, group),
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

      presentCommittedResultSafely(
        () => request.presentation.present({ type: 'completed', targetCount: targets.length }),
        `event=completed,transaction=${transaction.id},registryState=${registryState},` +
          `storeState=${storeState},businessStatus=completed`
      );
      debug(
        `[reset] 重置完成: command=reset, project=${projectContext}, transaction=${transaction.id}, ` +
          `stage=completed, failedOperation=none, rollback=not-required, ` +
          `registryState=${registryState}, storeState=${storeState}, finalExitCode=0`
      );
      return { status: 'completed', targetCount: targets.length };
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
}
