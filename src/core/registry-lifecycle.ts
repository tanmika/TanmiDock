import { getRegistry } from './registry.js';
import type RegistryManager from './registry.js';
import { migrateLegacyRegistry, type RegistryMigrationResult } from './registry-migration.js';
import { StoreImportService } from './store-import.js';
import {
  Transaction,
  type TransactionRecoveryOptions,
} from './transaction.js';
import { getRegistryPath } from './platform.js';
import * as logger from '../utils/logger.js';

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

function assertCommandSource(command: string): void {
  if (command.trim().length === 0) {
    throw new Error('Registry 生命周期缺少命令来源');
  }
}

/**
 * 打开适合只读命令使用的 Registry。项目事务可能暂时移走 Registry 文件，
 * 因此读取前必须确认没有待恢复项目事务。
 */
export async function openRegistryReadOnly(
  options: RegistryReadOptions
): Promise<RegistryManager> {
  assertCommandSource(options.command);
  const registry = getRegistry();
  logger.debug(
    `[registry-lifecycle] 只读打开开始: command=${options.command}, mode=read-only, ` +
      `registry=${getRegistryPath()}, stage=inspect-project-transactions`
  );
  try {
    await Transaction.assertNoPendingTransactions();
    await registry.load();
  } catch (err) {
    logger.error(
      `[registry-lifecycle] 只读打开失败: command=${options.command}, mode=read-only, ` +
        `registry=${getRegistryPath()}, state=blocked, message=${(err as Error).message}, ` +
        'output=unchanged'
    );
    throw err;
  }
  logger.debug(
    `[registry-lifecycle] 只读打开完成: command=${options.command}, mode=read-only, ` +
      `projects=${registry.listProjects().length}, stores=${registry.listStores().length}, ` +
      'output=ready'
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
  logger.debug(
    `[registry-lifecycle] 写入准备开始: command=${options.command}, mode=write, ` +
      `store=${options.storeRoot}, registry=${getRegistryPath()}, stage=${stage}`
  );

  try {
    recoveredProjectTransactions = await Transaction.recoverPendingTransactions(
      options.transactionRecovery
    );
    logger.debug(
      `[registry-lifecycle] 项目事务恢复返回: command=${options.command}, ` +
        `stage=${stage}, recovered=${recoveredProjectTransactions}, output=continue`
    );

    stage = 'reload-registry';
    await registry.reload();
    logger.debug(
      `[registry-lifecycle] Registry 重新读取返回: command=${options.command}, stage=${stage}, ` +
        `projects=${registry.listProjects().length}, stores=${registry.listStores().length}, ` +
        'output=continue'
    );

    stage = 'recover-store-changes';
    recoveredStoreChanges = await StoreImportService.recoverPending(registry, options.storeRoot);
    logger.debug(
      `[registry-lifecycle] Store 变更恢复返回: command=${options.command}, stage=${stage}, ` +
        `store=${options.storeRoot}, recovered=${recoveredStoreChanges}, output=continue`
    );

    stage = 'migrate-registry-history';
    const migration = await migrateLegacyRegistry(registry, options.storeRoot);
    logger.debug(
      `[registry-lifecycle] 写入准备完成: command=${options.command}, mode=write, ` +
        `store=${options.storeRoot}, recoveredProjectTransactions=${recoveredProjectTransactions}, ` +
        `recoveredStoreChanges=${recoveredStoreChanges}, referencesAdded=${migration.referencesAdded}, ` +
        `referenceFieldsCleared=${migration.referenceFieldsCleared}, ` +
        `sharedStoresAdded=${migration.sharedStoresAdded}, registryChanged=${migration.changed}, ` +
        'output=ready'
    );
    return {
      registry,
      recoveredProjectTransactions,
      recoveredStoreChanges,
      migration,
    };
  } catch (err) {
    logger.error(
      `[registry-lifecycle] 写入准备失败: command=${options.command}, mode=write, ` +
        `store=${options.storeRoot}, stage=${stage}, ` +
        `recoveredProjectTransactions=${recoveredProjectTransactions}, ` +
        `recoveredStoreChanges=${recoveredStoreChanges}, message=${(err as Error).message}, ` +
        'state=blocked, output=preserve-recovery-state'
    );
    throw err;
  }
}
