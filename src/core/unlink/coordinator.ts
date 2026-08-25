import path from 'path';
import * as config from '../config.js';
import type RegistryManager from '../registry.js';
import { WriteRecoveryCoordinator } from '../write-recovery-coordinator.js';
import { SpaceService } from '../space/service.js';
import type { PreparedCleanupExecution } from '../space/cleanup-executor.js';
import { getRegistryPath } from '../platform.js';
import {
  restoreProjectLinksTransactionally,
  type ProjectLinkRestorationPlan,
} from '../linker.js';
import { removeMaterializationMarker } from '../store-write-protection.js';
import { Transaction } from '../transaction.js';
import { commitProjectTransaction } from '../project-transaction-commit.js';
import { debug } from '../../utils/logger.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../../utils/exit-codes.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import {
  inspectUnlinkProjectLinks,
  resolveUnlinkProjectRegistration,
  type UnlinkProjectPlan,
  type UnlinkProjectRegistration,
} from './planning.js';

const logResultSafely = createSafeResultLogger('registry');
const presentCommittedResultSafely = createSafeResultLogger('unlink');

export interface UnlinkCoordinatorRequest {
  projectPath: string;
  remove: boolean;
  presentation: UnlinkPresentation;
}

export type UnlinkPresentationEvent =
  | { type: 'project'; absolutePath: string; normalizedPath: string }
  | { type: 'dependency-restored'; libName: string; commit: string }
  | { type: 'materialization-released'; libName: string; commit: string }
  | { type: 'cleanup-warning'; message: string }
  | { type: 'store-removed'; libName: string; commit: string }
  | { type: 'completed'; restored: number; removed: number; removeRequested: boolean };

/** 核心只提供结构化执行事实，终端文案和输出通道由命令层负责。 */
export interface UnlinkPresentation {
  present(event: UnlinkPresentationEvent): void;
}

export interface UnlinkCoordinatorResult {
  status: 'completed';
  restored: number;
  removed: number;
}

export interface UnlinkCoordinatorOperations {
  loadConfig(): Promise<unknown>;
  prepareWriteRecovery(): ReturnType<WriteRecoveryCoordinator['prepare']>;
  createSpaceService(registry: RegistryManager, storePath: string): SpaceService;
  resolveProjectRegistration(
    registry: RegistryManager,
    projectPath: string
  ): Promise<UnlinkProjectRegistration>;
  inspectProjectLinks(
    registration: UnlinkProjectRegistration,
    storePath: string
  ): Promise<UnlinkProjectPlan>;
  startTransaction(projectRoot: string, storePath: string): Promise<Transaction>;
  getRegistryPath(): string;
  restoreProjectLinks(
    plan: ProjectLinkRestorationPlan,
    transaction: Transaction
  ): Promise<boolean>;
  removeMaterializationMarker(localPath: string): Promise<boolean>;
}

export const defaultUnlinkCoordinatorOperations: UnlinkCoordinatorOperations = {
  loadConfig: () => config.load(),
  prepareWriteRecovery: () => new WriteRecoveryCoordinator().prepare({ command: 'unlink' }),
  createSpaceService: (registry, storePath) => new SpaceService(registry, storePath),
  resolveProjectRegistration: (registry, projectPath) =>
    resolveUnlinkProjectRegistration(registry, projectPath),
  inspectProjectLinks: (registration, storePath) =>
    inspectUnlinkProjectLinks(registration, storePath),
  startTransaction: (projectRoot, storePath) => Transaction.start(projectRoot, storePath),
  getRegistryPath,
  restoreProjectLinks: (plan, transaction) =>
    restoreProjectLinksTransactionally(plan, transaction),
  removeMaterializationMarker,
};

/**
 * 拥有一次 unlink 的项目事务、Registry 提交、可选 Cleanup 和失败恢复顺序。
 * reset 与 unlink 只共享项目路径安全规则，各自保持独立业务状态机。
 */
export class UnlinkCoordinator {
  constructor(
    private readonly operations: UnlinkCoordinatorOperations =
      defaultUnlinkCoordinatorOperations
  ) {}

  async execute(request: UnlinkCoordinatorRequest): Promise<UnlinkCoordinatorResult> {
    let stage = 'recover-project-transactions';
    let failedOperation = 'recover-project-transactions';
    let projectContext = path.resolve(request.projectPath);
    let transaction: Transaction | undefined;
    let transactionCommitted = false;
    let registryState = 'unchanged';
    let storeState = 'not-started';
    let registry: RegistryManager | undefined;
    let registrySnapshot: ReturnType<RegistryManager['snapshotState']> | undefined;
    let cleanupExecutor: ReturnType<SpaceService['createCleanupExecutor']> | undefined;
    let preparedCleanup: PreparedCleanupExecution | undefined;

    try {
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
        `[unlink] Registry 写入准备完成: command=unlink, project=${projectContext}, ` +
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

      // 在创建事务前完成项目路径、登记和全部链接来源检查。
      stage = 'validate-project';
      failedOperation = 'inspect-project-directory';
      const projectRegistration = await this.operations.resolveProjectRegistration(
        registry,
        request.projectPath
      );
      projectContext = projectRegistration.normalizedPath;
      stage = 'inspect-project-links';
      failedOperation = 'inspect-project-links';
      const projectPlan = await this.operations.inspectProjectLinks(
        projectRegistration,
        storePath
      );
      const { absolutePath, normalizedPath, projectHash, dependencies } = projectPlan;
      projectContext = normalizedPath;
      debug(
        `[unlink] 取消链接预检完成: command=unlink, input=${request.projectPath}, ` +
          `project=${normalizedPath}, projectHash=${projectHash}, remove=${request.remove}, ` +
          `dependencies=${dependencies.length}, ` +
          `topLevel=${dependencies.filter((item) => item.restoration.kind === 'top-level').length}, ` +
          `multiPlatform=${dependencies.filter((item) => item.restoration.kind === 'multi-platform').length}, ` +
          `registryState=${registryState}, storeState=${storeState}`
      );
      request.presentation.present({ type: 'project', absolutePath, normalizedPath });

      stage = 'start-project-transaction';
      failedOperation = 'start-project-transaction';
      transaction = await this.operations.startTransaction(normalizedPath, storePath);
      registrySnapshot = registry.snapshotState();
      await transaction.prepareFileSnapshot(this.operations.getRegistryPath(), 'registry-save');

      // 还原项目链接和受管 General 项目副本。
      let restored = 0;
      stage = 'restore-project-links';
      for (const dependency of dependencies) {
        failedOperation = `restore-project-link:${dependency.libName}`;
        if (
          await this.operations.restoreProjectLinks(dependency.restoration, transaction)
        ) {
          request.presentation.present({
            type: 'dependency-restored',
            libName: dependency.libName,
            commit: dependency.commit,
          });
          restored++;
        }

        failedOperation = `remove-materialization-marker:${dependency.libName}`;
        await transaction.prepareProjectFileRemoval(
          path.join(dependency.localPath, '.tanmi-dock-materialized.json')
        );
        if (await this.operations.removeMaterializationMarker(dependency.localPath)) {
          request.presentation.present({
            type: 'materialization-released',
            libName: dependency.libName,
            commit: dependency.commit,
          });
          restored++;
        }
      }

      // removeProject 会自动移除该项目对全部 StoreEntry 的引用。
      stage = 'registry-update';
      failedOperation = 'remove-project-registration';
      registry.removeProject(projectHash);

      let removed = 0;
      if (request.remove) {
        // Registry 内存引用移除后准备可选 Store 清理，执行仍在项目事务提交之后。
        stage = 'build-store-cleanup-plan';
        failedOperation = 'build-store-cleanup-plan';
        storeState = 'planning';
        const snapshot = await spaceService.buildSnapshot('summary');
        const targetKeys = new Set(
          dependencies.map((dependency) =>
            JSON.stringify([dependency.libName, dependency.commit])
          )
        );
        const candidates = spaceService.getCleanupCandidates(snapshot);
        const selections = candidates
          .filter((candidate) =>
            targetKeys.has(JSON.stringify([candidate.id.libName, candidate.id.commit]))
          )
          .filter((candidate) =>
            candidate.platforms.every((platform) => platform.referencedBy.length === 0)
          )
          .map((candidate) => ({ id: candidate.id, platforms: 'all' as const }));
        const plan = await spaceService.buildCleanupPlan({
          reason: 'unlink',
          selections,
          requireUnreferenced: true,
          allowUnknownContent: false,
        });
        for (const warningMessage of plan.warnings) {
          request.presentation.present({ type: 'cleanup-warning', message: warningMessage });
        }
        stage = 'prepare-store-cleanup';
        failedOperation = 'persist-store-cleanup-plan';
        storeState = 'persisting-plan';
        preparedCleanup = await cleanupExecutor.prepare(plan, {
          deferredUntilProjectReferencesRemoved: true,
        });
        storeState = 'plan-persisted';
        debug(
          `[unlink] Store 清理计划持久化完成: command=unlink, project=${normalizedPath}, ` +
            `transaction=${transaction.id}, stage=${stage}, plan=${plan.id}, ` +
            `selections=${selections.length}, groups=${plan.groups.length}, ` +
            `expected=${plan.expectedRelease.bytes}, registryState=modified-in-memory, ` +
            `storeState=${storeState}`
        );
      }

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
            `[unlink] 项目事务提交调用异常但状态已提交: command=unlink, ` +
              `project=${projectContext}, transaction=${transaction!.id}, ` +
              `status=${transaction!.getStatus()}, action=continue-store-cleanup, ` +
              `message=${commitResult.deferredIssue instanceof Error
                ? commitResult.deferredIssue.message
                : String(commitResult.deferredIssue)}`
          ),
          `unlink-commit-deferred:${transaction.id}`
        );
      }

      if (request.remove && preparedCleanup) {
        debug(
          `[unlink] Store 清理开始: command=unlink, project=${normalizedPath}, ` +
            `transaction=${transaction.id}, stage=store-cleanup, plan=${preparedCleanup.plan.id}, ` +
            `groups=${preparedCleanup.plan.groups.length}, expected=${preparedCleanup.plan.expectedRelease.bytes}, ` +
            `registryState=${registryState}, storeState=executing`
        );
        stage = 'store-cleanup';
        failedOperation = 'execute-store-cleanup-plan';
        storeState = 'executing';
        const result = await cleanupExecutor.executePrepared(preparedCleanup);
        const removedCommits = new Set(
          result.succeeded.map((item) => JSON.stringify([item.id.libName, item.id.commit]))
        );
        removed = removedCommits.size;
        storeState =
          result.status === 'completed' ? 'completed' : 'execution-finished-incomplete';
        for (const encoded of removedCommits) {
          const [libName, commit] = JSON.parse(encoded) as [string, string];
          presentCommittedResultSafely(
            () => request.presentation.present({ type: 'store-removed', libName, commit }),
            `event=store-removed,transaction=${transaction.id},lib=${libName},commit=${commit},` +
              `registryState=${registryState},storeState=${storeState},businessStatus=completed`
          );
        }
        debug(
          `[unlink] Store 清理返回: command=unlink, project=${normalizedPath}, ` +
            `transaction=${transaction.id}, stage=store-cleanup, plan=${preparedCleanup.plan.id}, ` +
            `status=${result.status}, removedCommits=${removed}, failed=${result.failed.length}, ` +
            `released=${result.released.bytes}, registryState=${registryState}, storeState=${storeState}`
        );
        if (result.status !== 'completed') {
          throw new CommandFailure({
            exitCode: EXIT_CODES.IOERR,
            message: `Store 清理未完整完成: ${result.failed.map((item) => item.message).join('; ')}`,
          });
        }
      } else {
        storeState = 'history-recovered-no-removal-requested';
      }

      presentCommittedResultSafely(
        () => request.presentation.present({
          type: 'completed',
          restored,
          removed,
          removeRequested: request.remove,
        }),
        `event=completed,transaction=${transaction.id},registryState=${registryState},` +
          `storeState=${storeState},businessStatus=completed`
      );
      debug(
        `[unlink] 完成: command=unlink, project=${normalizedPath}, transaction=${transaction.id}, ` +
          `stage=completed, failedOperation=none, rollback=not-required, ` +
          `registryState=${registryState}, storeState=${storeState}, finalExitCode=0, ` +
          `restored=${restored}, removedCommits=${removed}, remove=${request.remove}`
      );
      return { status: 'completed', restored, removed };
    } catch (err) {
      const failure = toCommandFailure(err, EXIT_CODES.IOERR);
      if (transactionCommitted && stage === 'store-cleanup' && storeState === 'executing') {
        storeState = 'execution-interrupted-recovery-required';
      }
      if (transactionCommitted && stage === 'build-store-cleanup-plan') {
        storeState = 'planning-failed';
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
            `[unlink] 项目事务回滚异常: command=unlink, project=${projectContext}, ` +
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
              `[unlink] 清理计划取消失败: command=unlink, project=${projectContext}, ` +
                `transaction=${transaction.id}, plan=${cleanupToDiscard.plan.id}, ` +
                `stage=${stage}, failedOperation=discard-store-cleanup-plan, ` +
                `message=${(discardErr as Error).message}`
            );
          }
        }
      }
      if (transactionCommitted) {
        debug(
          `[unlink] 取消链接提交后失败: command=unlink, project=${projectContext}, ` +
            `transaction=${transaction?.id ?? 'none'}, stage=${stage}, ` +
            `failedOperation=${failedOperation}, projectTransaction=committed, ` +
            `registryState=${registryState}, storeState=${storeState}, ` +
            `finalExitCode=${failure.exitCode}, message=${failure.message}`
        );
      } else {
        debug(
          `[unlink] 取消链接失败完成: command=unlink, project=${projectContext}, ` +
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
