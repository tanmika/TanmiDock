import path from 'path';
import * as config from '../config.js';
import type RegistryManager from '../registry.js';
import { openRegistryReadOnly } from '../registry-lifecycle.js';
import { WriteRecoveryCoordinator } from '../write-recovery-coordinator.js';
import { getRegistryPath } from '../platform.js';
import { Transaction } from '../transaction.js';
import { commitProjectTransaction } from '../project-transaction-commit.js';
import { debug } from '../../utils/logger.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../../utils/exit-codes.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import type { DockConfig } from '../../types/index.js';
import { resolveUnlinkProjectRegistration, type UnlinkProjectRegistration } from './planning.js';
import { inspectUnlinkRelease, type UnlinkReleasePlan } from './release-planning.js';

const logResultSafely = createSafeResultLogger('registry');

export interface UnlinkReleaseRequest {
  projectPath: string;
  dryRun: boolean;
  presentation: UnlinkReleasePresentation;
}

export type UnlinkReleasePresentationEvent = {
  type: 'project';
  absolutePath: string;
  normalizedPath: string;
  dryRun: boolean;
};

/** 核心只提供结构化执行事实，终端文案和输出通道由命令层负责。 */
export interface UnlinkReleasePresentation {
  present(event: UnlinkReleasePresentationEvent): void;
}

export interface UnlinkReleaseResult {
  /** planned：dry-run；completed：全部释放；partial：有依赖因本地内容被保留。 */
  status: 'planned' | 'completed' | 'partial';
  plan: UnlinkReleasePlan;
}

export interface UnlinkReleaseOperations {
  loadConfig(options: { migrate: boolean }): Promise<DockConfig | null>;
  checkConfigVersion(cfg: DockConfig): string;
  openRegistryReadOnly(): Promise<RegistryManager>;
  prepareWriteRecovery(): ReturnType<WriteRecoveryCoordinator['prepare']>;
  resolveProjectRegistration(
    registry: RegistryManager,
    projectPath: string
  ): Promise<UnlinkProjectRegistration>;
  inspectRelease(
    registry: RegistryManager,
    registration: UnlinkProjectRegistration,
    storePath: string
  ): Promise<UnlinkReleasePlan>;
  startTransaction(projectRoot: string, storePath: string): Promise<Transaction>;
  getRegistryPath(): string;
}

export const defaultUnlinkReleaseOperations: UnlinkReleaseOperations = {
  loadConfig: (options) => config.load(options),
  checkConfigVersion: (cfg) => config.checkConfigVersion(cfg),
  openRegistryReadOnly: () => openRegistryReadOnly({ command: 'unlink-release-dry-run' }),
  prepareWriteRecovery: () => new WriteRecoveryCoordinator().prepare({ command: 'unlink' }),
  resolveProjectRegistration: (registry, projectPath) =>
    resolveUnlinkProjectRegistration(registry, projectPath),
  inspectRelease: (registry, registration, storePath) =>
    inspectUnlinkRelease(registry, registration, storePath),
  startTransaction: (projectRoot, storePath) => Transaction.start(projectRoot, storePath),
  getRegistryPath,
};

/**
 * unlink --release：删除项目中可由 td link 重建的依赖路径并注销引用，不复制任何内容。
 * 项目路径删除与 Registry 保存处于同一项目事务，失败时一起回滚。
 */
export class UnlinkReleaseCoordinator {
  constructor(
    private readonly operations: UnlinkReleaseOperations = defaultUnlinkReleaseOperations
  ) {}

  async execute(request: UnlinkReleaseRequest): Promise<UnlinkReleaseResult> {
    return request.dryRun ? this.plan(request) : this.release(request);
  }

  /** dry-run 不获取写锁、不迁移配置或 Registry、不恢复历史事务，也不写任何文件。 */
  private async plan(request: UnlinkReleaseRequest): Promise<UnlinkReleaseResult> {
    const cfg = await this.operations.loadConfig({ migrate: false });
    if (!cfg) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.CONFIG,
        message: '配置文件不存在，请先运行 tanmi-dock init',
      });
    }
    if (this.operations.checkConfigVersion(cfg) === 'migrate') {
      throw new CommandFailure({
        exitCode: EXIT_CODES.CONFIG,
        message: '配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移',
      });
    }
    const registry = await this.operations.openRegistryReadOnly();
    const registration = await this.operations.resolveProjectRegistration(
      registry,
      request.projectPath
    );
    const plan = await this.operations.inspectRelease(registry, registration, cfg.storePath);
    request.presentation.present({
      type: 'project',
      absolutePath: plan.absolutePath,
      normalizedPath: plan.normalizedPath,
      dryRun: true,
    });
    debug(
      `[unlink-release] 预演完成: project=${plan.normalizedPath}, removalPaths=${plan.removalPaths.length}, ` +
        `registration=${plan.registry.projectRegistration}, registryState=unchanged, storeState=unchanged`
    );
    return { status: 'planned', plan };
  }

  private async release(request: UnlinkReleaseRequest): Promise<UnlinkReleaseResult> {
    let stage = 'prepare-registry';
    let failedOperation = 'prepare-write-recovery';
    let projectContext = path.resolve(request.projectPath);
    let transaction: Transaction | undefined;
    let transactionCommitted = false;
    let registryState = 'unchanged';
    let registry: RegistryManager | undefined;
    let registrySnapshot: ReturnType<RegistryManager['snapshotState']> | undefined;

    try {
      await this.operations.loadConfig({ migrate: true });
      const preparation = await this.operations.prepareWriteRecovery();
      const storePath = preparation.storePath;
      registry = preparation.registry;
      registryState = preparation.registryMigration.changed
        ? 'modified-by-history-migration'
        : 'unchanged';

      stage = 'validate-project';
      failedOperation = 'inspect-project-directory';
      const registration = await this.operations.resolveProjectRegistration(
        registry,
        request.projectPath
      );
      projectContext = registration.normalizedPath;

      stage = 'inspect-release';
      failedOperation = 'inspect-release';
      const plan = await this.operations.inspectRelease(registry, registration, storePath);
      request.presentation.present({
        type: 'project',
        absolutePath: plan.absolutePath,
        normalizedPath: plan.normalizedPath,
        dryRun: false,
      });

      stage = 'start-project-transaction';
      failedOperation = 'start-project-transaction';
      transaction = await this.operations.startTransaction(plan.normalizedPath, storePath);
      registrySnapshot = registry.snapshotState();
      await transaction.prepareFileSnapshot(this.operations.getRegistryPath(), 'registry-save');

      // 事务把路径移动到同目录备份，提交后删除备份；全程不复制项目或 Store 内容。
      stage = 'remove-project-paths';
      for (const localPath of plan.removalPaths) {
        failedOperation = `remove-project-path:${localPath}`;
        await transaction.preparePathReplacement(localPath, 'unlink-release');
      }

      stage = 'registry-update';
      failedOperation = 'release-project-references';
      if (plan.registry.projectRegistration === 'removed') {
        // removeProject 会移除项目对全部 StoreEntry 的引用，并为变成无引用的条目记录 unlinkedAt。
        registry.removeProject(plan.projectHash);
      } else {
        registry.updateProject(plan.projectHash, {
          dependencies: plan.registry.remainingDependencies,
          implicitStoreReferences: plan.registry.remainingImplicitReferences,
        });
        for (const storeKey of plan.registry.releasedStoreKeys) {
          registry.removeStoreReference(storeKey, plan.projectHash);
        }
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
            `[unlink-release] 项目事务提交调用异常但状态已提交: project=${projectContext}, ` +
              `transaction=${transaction!.id}, status=${transaction!.getStatus()}, ` +
              `message=${commitResult.deferredIssue instanceof Error
                ? commitResult.deferredIssue.message
                : String(commitResult.deferredIssue)}`
          ),
          `unlink-release-commit-deferred:${transaction.id}`
        );
      }

      const status = plan.dependencies.some((item) => item.action === 'skip')
        ? 'partial'
        : 'completed';
      debug(
        `[unlink-release] 完成: project=${projectContext}, transaction=${transaction.id}, ` +
          `stage=completed, status=${status}, removalPaths=${plan.removalPaths.length}, ` +
          `registration=${plan.registry.projectRegistration}, ` +
          `releasedStoreKeys=${plan.registry.releasedStoreKeys.length}, ` +
          `retainedStoreKeys=${plan.registry.retainedStoreKeys.length}, registryState=${registryState}`
      );
      return { status, plan };
    } catch (err) {
      const failure = toCommandFailure(err, EXIT_CODES.IOERR);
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
            `[unlink-release] 项目事务回滚异常: project=${projectContext}, ` +
              `transaction=${transaction.id}, stage=${stage}, message=${(rollbackErr as Error).message}`
          );
        }
        if (registry && registrySnapshot) {
          registry.restoreState(registrySnapshot);
          registryState = `${registryState}+memory-restored`;
        }
      }
      debug(
        `[unlink-release] 失败: project=${projectContext}, transaction=${transaction?.id ?? 'none'}, ` +
          `stage=${stage}, failedOperation=${failedOperation}, ` +
          `projectTransaction=${transactionCommitted ? 'committed' : 'not-committed'}, ` +
          `rollback=${rollbackState}, registryState=${registryState}, ` +
          `finalExitCode=${failure.exitCode}, message=${failure.message}`
      );
      throw failure;
    }
  }
}
