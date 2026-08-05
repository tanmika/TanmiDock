/**
 * unlink 命令 - 取消链接
 */
import path from 'path';
import fs from 'fs/promises';
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import type RegistryManager from '../core/registry.js';
import { prepareRegistryForWrite } from '../core/registry-lifecycle.js';
import { SpaceService } from '../core/space/service.js';
import type { PreparedCleanupExecution } from '../core/space/cleanup-executor.js';
import { resolveProjectRootPath } from '../core/parser.js';
import * as linker from '../core/linker.js';
import { getRegistryPath, shrinkHome } from '../core/platform.js';
import { info, warn, success, error, hint, blank, separator, debug } from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { removeMaterializationMarker } from '../core/store-write-protection.js';
import { isPathMissingError } from '../utils/fs-utils.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import { Transaction } from '../core/transaction.js';

/**
 * 创建 unlink 命令
 */
export function createUnlinkCommand(): Command {
  return new Command('unlink')
    .description('取消项目的链接')
    .argument('[path]', '项目路径', '.')
    .option('--remove', '同时从 Store 删除无其他引用的库')
    .addHelpText(
      'after',
      `
将项目的符号链接还原为普通目录，取消与中央存储的关联。
库文件会保留在 Store 中供其他项目使用。

示例:
  td unlink                取消当前项目的链接
  td unlink ~/MyProject    取消指定项目的链接
  td unlink --remove       取消链接并删除无引用的库`
    )
    .action(async (projectPath: string, options) => {
      try {
        await assertInitialized();
        await withGlobalLock(() => unlinkProject(projectPath, options));
      } catch (err) {
        const failure = toCommandFailure(err);
        error(failure.message);
        debug(
          `[unlink] 命令入口失败: command=unlink, project=${path.resolve(projectPath)}, ` +
            `stage=${failure.exitCode === EXIT_CODES.NOT_INITIALIZED ? 'initialization' : 'command-execution'}, ` +
            `finalExitCode=${failure.exitCode}`
        );
        process.exitCode = failure.exitCode;
      }
    });
}

interface UnlinkOptions {
  remove: boolean;
}

/**
 * 取消链接
 */
export async function unlinkProject(projectPath: string, options: UnlinkOptions): Promise<void> {
  try {
    await executeUnlinkProject(projectPath, options);
  } catch (err) {
    throw toCommandFailure(err);
  }
}

async function executeUnlinkProject(projectPath: string, options: UnlinkOptions): Promise<void> {
  let stage = 'recover-project-transactions';
  let failedOperation = 'recover-project-transactions';
  let projectContext = path.resolve(projectPath);
  let transaction: Transaction | undefined;
  let transactionCommitted = false;
  let registryState = 'unchanged';
  let storeState = 'not-started';
  let registry: RegistryManager | undefined;
  let registrySnapshot: ReturnType<RegistryManager['snapshotState']> | undefined;
  let cleanupExecutor: ReturnType<SpaceService['createCleanupExecutor']> | undefined;
  let preparedCleanup: PreparedCleanupExecution | undefined;

  try {
    const storeModule = await import('../core/store.js');
    const storePath = await storeModule.getStorePath();
    stage = 'prepare-registry';
    failedOperation = 'prepare-registry-for-write';
    const preparation = await prepareRegistryForWrite({ command: 'unlink', storeRoot: storePath });
    registry = preparation.registry;
    debug(
      `[unlink] Registry 写入准备完成: command=unlink, project=${projectContext}, ` +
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
      `[unlink] 历史清理日志恢复完成: command=unlink, project=${projectContext}, ` +
        `transaction=none, stage=${stage}, recovered=${recoveredCleanups}, ` +
        `registryState=${registryState}, storeState=${storeState}`
    );

    stage = 'validate-project';
    failedOperation = 'inspect-project-directory';
    // 检查项目路径
    const { absolutePath, normalizedPath } = await resolveProjectRootPath(projectPath);
    projectContext = normalizedPath;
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
      throw new CommandFailure({ exitCode: EXIT_CODES.NOINPUT, message, cause: err });
    }

    const projectHash = registry.hashPath(normalizedPath);
    const projectInfo = registry.getProject(projectHash);
    if (!projectInfo) {
      throw new CommandFailure({ exitCode: EXIT_CODES.NOINPUT, message: '此项目未被跟踪' });
    }

    interface DepInfo {
      libName: string;
      commit: string;
      platforms: string[];
      localPath: string;
      restoration: linker.ProjectLinkRestorationPlan;
    }
    const groupedDependencies = new Map<
      string,
      Omit<DepInfo, 'restoration'> & { platforms: string[] }
    >();
    // ========== 阶段 1: 收集依赖信息 ==========
    // 在修改 Registry 之前，先收集所有需要处理的依赖信息。
    stage = 'inspect-project-links';
    failedOperation = 'inspect-project-links';
    for (const dep of projectInfo.dependencies) {
      const localPath = resolveProjectDependencyPath(normalizedPath, dep.linkedPath);
      const existing = groupedDependencies.get(localPath);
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
      groupedDependencies.set(localPath, {
        libName: dep.libName,
        commit: dep.commit,
        platforms: [dep.platform],
        localPath,
      });
    }
    const depsToProcess: DepInfo[] = [];
    for (const dep of groupedDependencies.values()) {
      depsToProcess.push({
        ...dep,
        restoration: await linker.inspectProjectLinkRestoration(dep.localPath, storePath, {
          libName: dep.libName,
          commit: dep.commit,
          platforms: dep.platforms,
        }),
      });
    }
    debug(
      `[unlink] 取消链接预检完成: command=unlink, input=${projectPath}, ` +
        `project=${normalizedPath}, projectHash=${projectHash}, remove=${options.remove}, ` +
        `dependencies=${depsToProcess.length}, topLevel=${depsToProcess.filter((item) => item.restoration.kind === 'top-level').length}, ` +
        `multiPlatform=${depsToProcess.filter((item) => item.restoration.kind === 'multi-platform').length}, ` +
        `registryState=${registryState}, storeState=${storeState}`
    );

    info(`取消链接: ${shrinkHome(absolutePath)}`);
    if (normalizedPath !== absolutePath) info(`注册路径: ${shrinkHome(normalizedPath)}`);
    blank();

    stage = 'start-project-transaction';
    failedOperation = 'start-project-transaction';
    transaction = await Transaction.start(normalizedPath, storePath);
    registrySnapshot = registry.snapshotState();
    await transaction.prepareFileSnapshot(getRegistryPath(), 'registry-save');

    // ========== 阶段 2: 还原符号链接 ==========
    let restored = 0;
    stage = 'restore-project-links';
    for (const dep of depsToProcess) {
      failedOperation = `restore-project-link:${dep.libName}`;
      if (await linker.restoreProjectLinksTransactionally(dep.restoration, transaction)) {
        success(`${dep.libName} (${dep.commit.slice(0, 7)}) - 已还原`);
        restored++;
      }

      failedOperation = `remove-materialization-marker:${dep.libName}`;
      await transaction.prepareProjectFileRemoval(
        path.join(dep.localPath, '.tanmi-dock-materialized.json')
      );
      if (await removeMaterializationMarker(dep.localPath)) {
        info(`${dep.libName} (${dep.commit.slice(0, 7)}) - 项目副本已解除管理`);
        restored++;
      }
    }

    // ========== 阶段 3: 移除项目记录和引用 ==========
    // removeProject 会自动移除该项目对所有 StoreEntry 的引用。
    stage = 'registry-update';
    failedOperation = 'remove-project-registration';
    registry.removeProject(projectHash);

    let removed = 0;
    if (options.remove) {
      // ========== 阶段 4: 清理无引用的 Store（可选）==========
      stage = 'build-store-cleanup-plan';
      failedOperation = 'build-store-cleanup-plan';
      storeState = 'planning';
      const snapshot = await spaceService.buildSnapshot('summary');
      const targetKeys = new Set(
        depsToProcess.map((dep) => JSON.stringify([dep.libName, dep.commit]))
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
      for (const warningMessage of plan.warnings) warn(`[space] ${warningMessage}`);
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
    await transaction.commit();
    transactionCommitted = true;
    registryState = 'committed';

    if (options.remove && preparedCleanup) {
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
      for (const encoded of removedCommits) {
        const [libName, commit] = JSON.parse(encoded) as [string, string];
        hint(`${libName} (${commit.slice(0, 7)}) - 已从 Store 删除`);
      }
      storeState =
        result.status === 'completed' ? 'completed' : 'execution-finished-incomplete';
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

    // ========== 阶段 5: 保存并输出结果 ==========
    blank();
    separator();
    success(`完成: 还原 ${restored} 个链接`);
    if (options.remove && removed > 0) info(`从 Store 删除 ${removed} 个库`);
    debug(
      `[unlink] 完成: command=unlink, project=${normalizedPath}, transaction=${transaction.id}, ` +
        `stage=completed, failedOperation=none, rollback=not-required, ` +
        `registryState=${registryState}, storeState=${storeState}, finalExitCode=0, ` +
        `restored=${restored}, removedCommits=${removed}, remove=${options.remove}`
    );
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

function resolveProjectDependencyPath(projectRoot: string, linkedPath: string): string {
  const root = path.resolve(projectRoot);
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

export default createUnlinkCommand;
