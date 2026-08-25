import * as config from './config.js';
import { expandHome } from './platform.js';
import { getRegistry } from './registry.js';
import type RegistryManager from './registry.js';
import {
  migrateLegacyRegistry,
  type RegistryMigrationResult,
} from './registry-migration.js';
import { CleanupExecutionError, CleanupExecutor } from './space/cleanup-executor.js';
import { StoreImportService } from './store-import.js';
import type { StoreMigrationProgressEvent } from './store-migration-coordinator.js';
import { StoreRecoveryCoordinatorError } from './store-recovery-coordinator.js';
import { Transaction, type TransactionRecoveryOptions } from './transaction.js';
import * as logger from '../utils/logger.js';
import { createSafeResultLogger } from '../utils/result-logger.js';

const logResultSafely = createSafeResultLogger('registry');

export interface WriteRecoveryPreparationOptions {
  command: string;
  transactionRecovery?: TransactionRecoveryOptions;
  onMigrationProgress?: (event: StoreMigrationProgressEvent) => void;
}

export interface WriteRecoveryPreparationResult {
  registry: RegistryManager;
  initialStorePath: string;
  storePath: string;
  recoveredProjectTransactions: number;
  recoveredStoreChanges: number;
  recoveredCleanupGroups: number;
  recoveredStoreMigrations: number;
  registryMigration: RegistryMigrationResult;
}

export type WriteRecoveryStage =
  | 'read-initial-store'
  | 'recover-project-transactions'
  | 'reload-registry-after-project-recovery'
  | 'recover-store-changes'
  | 'recover-cleanup'
  | 'recover-store-migrations'
  | 'read-final-store'
  | 'reload-registry-after-recovery'
  | 'migrate-registry-history';

export interface WriteRecoveryProgress {
  stage: WriteRecoveryStage;
  initialStorePath?: string;
  storePath?: string;
  recoveredProjectTransactions?: number;
  recoveredStoreChanges?: number;
  recoveredCleanupGroups?: number;
  recoveredStoreMigrations?: number;
}

/** 写入准备失败时保留已经确认完成的恢复数量，供命令层准确展示中断位置。 */
export class WriteRecoveryCoordinatorError extends Error {
  constructor(
    message: string,
    readonly progress: WriteRecoveryProgress,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WriteRecoveryCoordinatorError';
  }
}

export interface WriteRecoveryCoordinatorOperations {
  loadConfig(options: { migrate: false }): Promise<{
    initialized?: boolean;
    storePath?: string;
  } | null>;
  recoverProjectTransactions(options?: TransactionRecoveryOptions): Promise<number>;
  getRegistry(): RegistryManager;
  reloadRegistry(registry: RegistryManager): Promise<void>;
  recoverStoreChanges(registry: RegistryManager, storePath: string): Promise<number>;
  recoverCleanup(registry: RegistryManager, storePath: string): Promise<number>;
  recoverStoreMigrations(
    registry: RegistryManager,
    options: {
      source: string;
      onProgress?: (event: StoreMigrationProgressEvent) => void;
    }
  ): Promise<number>;
  migrateRegistry(
    registry: RegistryManager,
    storePath: string
  ): Promise<RegistryMigrationResult>;
}

const defaultOperations: WriteRecoveryCoordinatorOperations = {
  loadConfig: (options) => config.load(options),
  recoverProjectTransactions: (options) => Transaction.recoverPendingTransactions(options),
  getRegistry,
  reloadRegistry: (registry) => registry.reload(),
  recoverStoreChanges: (registry, storePath) =>
    StoreImportService.recoverPending(registry, storePath),
  recoverCleanup: (registry, storePath) =>
    new CleanupExecutor(registry, storePath).recoverPending(),
  // StoreMigrationCoordinator 依赖 SpaceService，而 SpaceService 依赖 Registry 生命周期。
  // 延迟加载使 Registry 生命周期接入本协调器后仍保持无静态循环依赖。
  recoverStoreMigrations: async (registry, options) => {
    const { recoverPendingStoreMigrations } = await import('./store-migration-coordinator.js');
    return recoverPendingStoreMigrations(registry, options);
  },
  migrateRegistry: (registry, storePath) => migrateLegacyRegistry(registry, storePath),
};

function validateCommand(command: string): void {
  if (command.trim().length === 0) {
    throw new Error('写入恢复协调器缺少命令来源');
  }
}

/**
 * 统一所有写命令进入业务处理前的持久恢复顺序。
 * Store 迁移可能切换配置，因此历史 Registry 迁移只使用恢复完成后重新读取的最终 Store。
 */
export class WriteRecoveryCoordinator {
  constructor(private readonly operations: WriteRecoveryCoordinatorOperations = defaultOperations) {}

  async prepare(
    options: WriteRecoveryPreparationOptions
  ): Promise<WriteRecoveryPreparationResult> {
    validateCommand(options.command);
    let stage: WriteRecoveryStage = 'read-initial-store';
    let initialStorePath: string | undefined;
    let storePath: string | undefined;
    let recoveredProjectTransactions: number | undefined;
    let recoveredStoreChanges: number | undefined;
    let recoveredCleanupGroups: number | undefined;
    let recoveredStoreMigrations: number | undefined;

    this.logDebug(
      `[write-recovery] 写入准备开始: command=${options.command}, stage=${stage}, ` +
        'configMode=read-without-migration, output=continue',
      `write-recovery-start:${options.command}`
    );

    try {
      initialStorePath = await this.readConfiguredStorePath();
      this.logDebug(
        `[write-recovery] 初始 Store 读取返回: command=${options.command}, stage=${stage}, ` +
          `store=${initialStorePath}, configMode=read-without-migration, output=continue`,
        `write-recovery-initial-store:${options.command}`
      );

      stage = 'recover-project-transactions';
      this.logStageCall(options.command, stage, initialStorePath, 'Transaction');
      recoveredProjectTransactions = await this.operations.recoverProjectTransactions(
        options.transactionRecovery
      );
      this.logStageResult(
        options.command,
        stage,
        initialStorePath,
        `recovered=${recoveredProjectTransactions}`
      );

      stage = 'reload-registry-after-project-recovery';
      this.logStageCall(options.command, stage, initialStorePath, 'RegistryManager');
      const registry = this.operations.getRegistry();
      await this.operations.reloadRegistry(registry);
      this.logStageResult(
        options.command,
        stage,
        initialStorePath,
        'reload=completed'
      );

      stage = 'recover-store-changes';
      this.logStageCall(options.command, stage, initialStorePath, 'StoreImportService');
      recoveredStoreChanges = await this.operations.recoverStoreChanges(registry, initialStorePath);
      this.logStageResult(
        options.command,
        stage,
        initialStorePath,
        `recovered=${recoveredStoreChanges}`
      );

      stage = 'recover-cleanup';
      this.logStageCall(options.command, stage, initialStorePath, 'CleanupExecutor');
      recoveredCleanupGroups = await this.operations.recoverCleanup(registry, initialStorePath);
      this.logStageResult(
        options.command,
        stage,
        initialStorePath,
        `recovered=${recoveredCleanupGroups}`
      );

      stage = 'recover-store-migrations';
      this.logStageCall(options.command, stage, initialStorePath, 'StoreMigrationCoordinator');
      recoveredStoreMigrations = await this.operations.recoverStoreMigrations(registry, {
        source: `write-recovery:${options.command}`,
        ...(options.onMigrationProgress
          ? { onProgress: options.onMigrationProgress }
          : {}),
      });
      this.logStageResult(
        options.command,
        stage,
        initialStorePath,
        `recovered=${recoveredStoreMigrations}`
      );

      stage = 'read-final-store';
      storePath = await this.readConfiguredStorePath();
      this.logDebug(
        `[write-recovery] 最终 Store 读取返回: command=${options.command}, stage=${stage}, ` +
          `initialStore=${initialStorePath}, store=${storePath}, ` +
          `switched=${initialStorePath !== storePath}, configMode=read-without-migration, ` +
          'output=continue',
        `write-recovery-final-store:${options.command}`
      );

      stage = 'reload-registry-after-recovery';
      this.logStageCall(options.command, stage, storePath, 'RegistryManager');
      await this.operations.reloadRegistry(registry);
      this.logStageResult(
        options.command,
        stage,
        storePath,
        'reload=completed'
      );

      stage = 'migrate-registry-history';
      this.logStageCall(options.command, stage, storePath, 'RegistryMigration');
      const registryMigration = await this.operations.migrateRegistry(registry, storePath);
      this.logStageResult(
        options.command,
        stage,
        storePath,
        `referencesAdded=${registryMigration.referencesAdded}, ` +
          `referenceFieldsCleared=${registryMigration.referenceFieldsCleared}, ` +
          `sharedStoresAdded=${registryMigration.sharedStoresAdded}, ` +
          `changed=${registryMigration.changed}`
      );

      const result: WriteRecoveryPreparationResult = {
        registry,
        initialStorePath,
        storePath,
        recoveredProjectTransactions,
        recoveredStoreChanges,
        recoveredCleanupGroups,
        recoveredStoreMigrations,
        registryMigration,
      };
      this.logDebug(
        `[write-recovery] 写入准备完成: command=${options.command}, ` +
          `initialStore=${initialStorePath}, store=${storePath}, ` +
          `storeSwitched=${initialStorePath !== storePath}, ` +
          `recoveredProjectTransactions=${recoveredProjectTransactions}, ` +
          `recoveredStoreChanges=${recoveredStoreChanges}, ` +
          `recoveredCleanupGroups=${recoveredCleanupGroups}, ` +
          `recoveredStoreMigrations=${recoveredStoreMigrations}, ` +
          `registryChanged=${registryMigration.changed}, output=ready`,
        `write-recovery-complete:${options.command}`
      );
      return result;
    } catch (err) {
      if (err instanceof StoreRecoveryCoordinatorError) {
        recoveredStoreChanges = err.progress.recoveredStoreChanges;
      }
      if (err instanceof CleanupExecutionError) {
        recoveredCleanupGroups = err.execution.recovery?.recoveredGroups ?? 0;
      }
      const progress: WriteRecoveryProgress = {
        stage,
        ...(initialStorePath === undefined ? {} : { initialStorePath }),
        ...(storePath === undefined ? {} : { storePath }),
        ...(recoveredProjectTransactions === undefined
          ? {}
          : { recoveredProjectTransactions }),
        ...(recoveredStoreChanges === undefined ? {} : { recoveredStoreChanges }),
        ...(recoveredCleanupGroups === undefined ? {} : { recoveredCleanupGroups }),
        ...(recoveredStoreMigrations === undefined ? {} : { recoveredStoreMigrations }),
      };
      this.logError(
        `[write-recovery] 写入准备失败: command=${options.command}, stage=${stage}, ` +
          `initialStore=${initialStorePath ?? 'unknown'}, store=${storePath ?? 'unknown'}, ` +
          `recoveredProjectTransactions=${recoveredProjectTransactions ?? 'unknown'}, ` +
          `recoveredStoreChanges=${recoveredStoreChanges ?? 'unknown'}, ` +
          `recoveredCleanupGroups=${recoveredCleanupGroups ?? 'unknown'}, ` +
          `recoveredStoreMigrations=${recoveredStoreMigrations ?? 'unknown'}, ` +
          `message=${this.errorMessage(err)}, state=blocked, output=preserve-recovery-state`,
        `write-recovery-failure:${options.command}:${stage}`
      );
      throw new WriteRecoveryCoordinatorError(this.errorMessage(err), progress, { cause: err });
    }
  }

  private async readConfiguredStorePath(): Promise<string> {
    const loaded = await this.operations.loadConfig({ migrate: false });
    if (
      !loaded?.initialized ||
      typeof loaded.storePath !== 'string' ||
      loaded.storePath.trim() === ''
    ) {
      throw new Error('Store 路径未配置，请先运行 tanmi-dock init');
    }
    return expandHome(loaded.storePath);
  }

  private logStageCall(
    command: string,
    stage: WriteRecoveryStage,
    storePath: string,
    module: string
  ): void {
    this.logDebug(
      `[write-recovery] 恢复阶段调用: command=${command}, stage=${stage}, ` +
        `store=${storePath}, module=${module}, state=running`,
      `write-recovery-call:${command}:${stage}`
    );
  }

  private logStageResult(
    command: string,
    stage: WriteRecoveryStage,
    storePath: string,
    result: string
  ): void {
    this.logDebug(
      `[write-recovery] 恢复阶段返回: command=${command}, stage=${stage}, ` +
        `store=${storePath}, moduleResult=${result}, output=continue`,
      `write-recovery-result:${command}:${stage}`
    );
  }

  private logDebug(message: string, context: string): void {
    logResultSafely(() => logger.debug(message), context);
  }

  private logError(message: string, context: string): void {
    logResultSafely(() => logger.error(message), context);
  }

  private errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
