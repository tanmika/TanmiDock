import { getRegistry } from './registry.js';
import type RegistryManager from './registry.js';
import { migrateLegacyRegistry, type RegistryMigrationResult } from './registry-migration.js';
import { StoreImportService } from './store-import.js';
import { StoreRecoveryCoordinatorError } from './store-recovery-coordinator.js';
import { Transaction, type TransactionRecoveryOptions } from './transaction.js';
import { getRegistryPath } from './platform.js';
import * as logger from '../utils/logger.js';
import { createSafeResultLogger } from '../utils/result-logger.js';

const logResultSafely = createSafeResultLogger('registry');

export interface RegistryReadOptions {
  command: string;
}

export interface RegistryWritePreparationOptions {
  command: string;
  storeRoot: string;
  transactionRecovery?: TransactionRecoveryOptions;
}

export interface RegistryWritePreparationResult {
  registry: RegistryManager;
  recoveredProjectTransactions: number;
  recoveredStoreChanges: number;
  migration: RegistryMigrationResult;
}

/** 写入准备失败时保留已经确认完成的阶段，供上层准确报告恢复进度。 */
export class RegistryWritePreparationError extends Error {
  constructor(
    message: string,
    readonly progress: {
      stage: string;
      recoveredProjectTransactions?: number;
      recoveredStoreChanges?: number;
      migrationState?: 'not-started' | 'completed' | 'unknown';
    },
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'RegistryWritePreparationError';
  }
}

function assertCommandSource(command: string): void {
  if (command.trim().length === 0) {
    throw new Error('Registry 生命周期缺少命令来源');
  }
}

/**
 * 打开适合只读命令使用的 Registry。项目事务可能暂时移走 Registry 文件，
 * 因此读取前必须确认没有待恢复项目事务。
 */
export async function openRegistryReadOnly(options: RegistryReadOptions): Promise<RegistryManager> {
  assertCommandSource(options.command);
  const registry = getRegistry();
  logResultSafely(
    () =>
      logger.debug(
        `[registry-lifecycle] 只读打开开始: command=${options.command}, mode=read-only, ` +
          `registry=${getRegistryPath()}, stage=inspect-project-transactions`
      ),
    `registry-read-start:${options.command}`
  );
  try {
    await Transaction.assertNoPendingTransactions();
    await registry.load();
  } catch (err) {
    logResultSafely(
      () =>
        logger.error(
          `[registry-lifecycle] 只读打开失败: command=${options.command}, mode=read-only, ` +
            `registry=${getRegistryPath()}, state=blocked, message=${(err as Error).message}, ` +
            'output=unchanged'
        ),
      `registry-read-failure:${options.command}`
    );
    throw err;
  }
  logResultSafely(
    () =>
      logger.debug(
        `[registry-lifecycle] 只读打开完成: command=${options.command}, mode=read-only, ` +
          `projects=${registry.listProjects().length}, stores=${registry.listStores().length}, ` +
          'output=ready'
      ),
    `registry-read-complete:${options.command}`
  );
  return registry;
}

/**
 * 在写命令持有全局锁后准备 Registry。固定顺序保证项目事务恢复出的 Registry
 * 会被重新读取，Store 恢复完成后才执行历史登记迁移。
 */
export async function prepareRegistryForWrite(
  options: RegistryWritePreparationOptions
): Promise<RegistryWritePreparationResult> {
  assertCommandSource(options.command);
  const registry = getRegistry();
  let stage = 'recover-project-transactions';
  let recoveredProjectTransactions = 0;
  let recoveredStoreChanges = 0;
  let storeRecoveryProgressKnown = false;
  logResultSafely(
    () =>
      logger.debug(
        `[registry-lifecycle] 写入准备开始: command=${options.command}, mode=write, ` +
          `store=${options.storeRoot}, registry=${getRegistryPath()}, stage=${stage}`
      ),
    `registry-write-start:${options.command}`
  );

  try {
    recoveredProjectTransactions = await Transaction.recoverPendingTransactions(
      options.transactionRecovery
    );
    logResultSafely(
      () =>
        logger.debug(
          `[registry-lifecycle] 项目事务恢复返回: command=${options.command}, ` +
            `stage=${stage}, recovered=${recoveredProjectTransactions}, output=continue`
        ),
      `registry-write-project-recovery:${options.command}`
    );

    stage = 'reload-registry';
    await registry.reload();
    logResultSafely(
      () =>
        logger.debug(
          `[registry-lifecycle] Registry 重新读取返回: command=${options.command}, stage=${stage}, ` +
            `projects=${registry.listProjects().length}, stores=${registry.listStores().length}, ` +
            'output=continue'
        ),
      `registry-write-reload:${options.command}`
    );

    stage = 'recover-store-changes';
    recoveredStoreChanges = await StoreImportService.recoverPending(registry, options.storeRoot);
    storeRecoveryProgressKnown = true;
    logResultSafely(
      () =>
        logger.debug(
          `[registry-lifecycle] Store 变更恢复返回: command=${options.command}, stage=${stage}, ` +
            `store=${options.storeRoot}, recovered=${recoveredStoreChanges}, output=continue`
        ),
      `registry-write-store-recovery:${options.command}`
    );

    stage = 'migrate-registry-history';
    const migration = await migrateLegacyRegistry(registry, options.storeRoot);
    logResultSafely(
      () =>
        logger.debug(
          `[registry-lifecycle] 写入准备完成: command=${options.command}, mode=write, ` +
            `store=${options.storeRoot}, recoveredProjectTransactions=${recoveredProjectTransactions}, ` +
            `recoveredStoreChanges=${recoveredStoreChanges}, referencesAdded=${migration.referencesAdded}, ` +
            `referenceFieldsCleared=${migration.referenceFieldsCleared}, ` +
            `sharedStoresAdded=${migration.sharedStoresAdded}, registryChanged=${migration.changed}, ` +
            'output=ready'
        ),
      `registry-write-complete:${options.command}`
    );
    return {
      registry,
      recoveredProjectTransactions,
      recoveredStoreChanges,
      migration,
    };
  } catch (err) {
    if (err instanceof StoreRecoveryCoordinatorError) {
      recoveredStoreChanges = err.progress.recoveredStoreChanges;
      storeRecoveryProgressKnown = true;
    }
    logResultSafely(
      () =>
        logger.error(
          `[registry-lifecycle] 写入准备失败: command=${options.command}, mode=write, ` +
            `store=${options.storeRoot}, stage=${stage}, ` +
            `recoveredProjectTransactions=${recoveredProjectTransactions}, ` +
            `recoveredStoreChanges=${recoveredStoreChanges}, message=${(err as Error).message}, ` +
            'state=blocked, output=preserve-recovery-state'
        ),
      `registry-write-failure:${options.command}:${stage}`
    );
    throw new RegistryWritePreparationError(
      (err as Error).message,
      {
        stage,
        ...(stage !== 'recover-project-transactions' ? { recoveredProjectTransactions } : {}),
        ...(stage === 'migrate-registry-history' || storeRecoveryProgressKnown
          ? { recoveredStoreChanges }
          : {}),
        migrationState:
          stage === 'migrate-registry-history'
            ? 'unknown'
            : stage === 'recover-project-transactions' ||
                stage === 'reload-registry' ||
                stage === 'recover-store-changes'
              ? 'not-started'
              : 'unknown',
      },
      { cause: err }
    );
  }
}
