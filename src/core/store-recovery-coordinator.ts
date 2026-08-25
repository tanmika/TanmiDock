import { debug, error } from '../utils/logger.js';
import type {
  StoreGeneralToPlatformRecoveryInspection,
} from './store-general-to-platform-conversion.js';
import type {
  OrdinaryStoreImportRecoveryInspection,
} from './store-import-operation.js';
import type {
  StorePlatformToGeneralRecoveryInspection,
} from './store-platform-to-general-conversion.js';
import type {
  StoreReplacementRecoveryInspection,
} from './store-replacement-operation.js';

interface StoreRecoveryCoordinatorOptions {
  journalDir?: string;
}

export type StoreRecoveryType =
  | 'platformToGeneral'
  | 'generalToPlatform'
  | 'replacement'
  | 'ordinaryImport';

/** 执行阶段失败时保留此前已经完成的独立 Store 事务数量。 */
export class StoreRecoveryCoordinatorError extends Error {
  constructor(
    message: string,
    readonly progress: {
      failedType: StoreRecoveryType;
      recoveredStoreChanges: number;
    },
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'StoreRecoveryCoordinatorError';
  }
}

type RecoveryInspection = {
  journals: Array<{ getData(): { id: string; phase: string } }>;
  corruptedFiles: string[];
};

interface RecoveryOperation<TInspection extends RecoveryInspection> {
  inspectPending(): Promise<TInspection>;
  validatePending(inspection: TInspection): Promise<void>;
  recoverPending(inspection: TInspection): Promise<number>;
}

/**
 * 统一检查四类 Store 变更日志，全部检查通过后再按固定顺序执行恢复。
 * 单类事务状态与恢复方向仍由对应操作模块负责。
 */
export class StoreRecoveryCoordinator {
  constructor(
    private readonly storePath: string,
    private readonly platformToGeneral: RecoveryOperation<StorePlatformToGeneralRecoveryInspection>,
    private readonly generalToPlatform: RecoveryOperation<StoreGeneralToPlatformRecoveryInspection>,
    private readonly replacement: RecoveryOperation<StoreReplacementRecoveryInspection>,
    private readonly ordinaryImport: RecoveryOperation<OrdinaryStoreImportRecoveryInspection>,
    private readonly options: StoreRecoveryCoordinatorOptions = {}
  ) {}

  async recoverPending(): Promise<number> {
    const order = [
      'platform-to-general',
      'general-to-platform',
      'replacement',
      'ordinary-import',
    ];
    debug(
      `[store-recovery] 恢复协调开始: store=${this.storePath}, ` +
        `journalDir=${this.options.journalDir ?? 'default'}, order=${order.join('>')}`
    );

    const inspect = async <TInspection extends RecoveryInspection>(
      type: string,
      run: () => Promise<TInspection>
    ): Promise<TInspection> => {
      debug(`[store-recovery] 分类日志检查开始: type=${type}, completed=0`);
      try {
        const result = await run();
        debug(
          `[store-recovery] 分类日志检查完成: type=${type}, ` +
            `pending=${result.journals.length}, corrupted=${result.corruptedFiles.length}`
        );
        return result;
      } catch (err) {
        error(
          `[store-recovery] 恢复协调停止: stage=inspect, type=${type}, completed=0, ` +
            `state=unchanged, message=${(err as Error).message}`
        );
        throw err;
      }
    };
    const [platformToGeneral, generalToPlatform, replacement, ordinaryImport] =
      await Promise.all([
        inspect('platformToGeneral', () => this.platformToGeneral.inspectPending()),
        inspect('generalToPlatform', () => this.generalToPlatform.inspectPending()),
        inspect('replacement', () => this.replacement.inspectPending()),
        inspect('ordinaryImport', () => this.ordinaryImport.inspectPending()),
      ]);
    const inspections = {
      platformToGeneral,
      generalToPlatform,
      replacement,
      ordinaryImport,
    };
    const blockedTypes = Object.entries(inspections)
      .filter(([, inspection]) => inspection.corruptedFiles.length > 0)
      .map(([type]) => type);
    debug(
      `[store-recovery] 日志只读检查完成: ` +
        `platformToGeneral=${this.summary(platformToGeneral)}, ` +
        `generalToPlatform=${this.summary(generalToPlatform)}, ` +
        `replacement=${this.summary(replacement)}, ordinaryImport=${this.summary(ordinaryImport)}, ` +
        `blockedTypes=${blockedTypes.join(',') || 'none'}`
    );
    if (blockedTypes.length > 0) {
      const corrupted = Object.entries(inspections).flatMap(
        ([type, inspection]) => inspection.corruptedFiles.map((file) => `${type}=${file}`)
      );
      error(
        `[store-recovery] 恢复协调停止: stage=inspect, blockedTypes=${blockedTypes.join(',')}, ` +
          `corrupted=${corrupted.join(',')}, completed=0, state=unchanged`
      );
      throw new Error(`Store 变更日志损坏: ${corrupted.join(', ')}`);
    }

    const validate = async <TInspection extends RecoveryInspection>(
      type: string,
      inspection: TInspection,
      run: (value: TInspection) => Promise<void>
    ): Promise<void> => {
      debug(
        `[store-recovery] 分类只读验证开始: type=${type}, pending=${inspection.journals.length}, ` +
        `transactions=${this.transactions(inspection)}, completed=0`
      );
      try {
        await run(inspection);
        debug(
          `[store-recovery] 分类只读验证完成: type=${type}, ` +
          `transactions=${this.transactions(inspection)}, output=validated`
        );
      } catch (err) {
        error(
          `[store-recovery] 恢复协调停止: stage=validate, type=${type}, ` +
          `transactions=${this.transactions(inspection)}, completed=0, state=unchanged, ` +
          `message=${(err as Error).message}`
        );
        throw err;
      }
    };
    await validate('platformToGeneral', platformToGeneral, (inspection) =>
      this.platformToGeneral.validatePending(inspection));
    await validate('generalToPlatform', generalToPlatform, (inspection) =>
      this.generalToPlatform.validatePending(inspection));
    await validate('replacement', replacement, (inspection) =>
      this.replacement.validatePending(inspection));
    await validate('ordinaryImport', ordinaryImport, (inspection) =>
      this.ordinaryImport.validatePending(inspection));

    let total = 0;
    const counts = {
      platformToGeneral: 0,
      generalToPlatform: 0,
      replacement: 0,
      ordinaryImport: 0,
    };
    const execute = async <TInspection extends RecoveryInspection>(
      type: StoreRecoveryType,
      inspection: TInspection,
      recover: (value: TInspection) => Promise<number>
    ): Promise<void> => {
      debug(
        `[store-recovery] 分类恢复开始: type=${type}, pending=${inspection.journals.length}, ` +
          `transactions=${this.transactions(inspection)}, completed=${total}`
      );
      try {
        counts[type] = await recover(inspection);
        total += counts[type];
        debug(
          `[store-recovery] 分类恢复完成: type=${type}, recovered=${counts[type]}, ` +
            `completed=${total}, output=continue`
        );
      } catch (err) {
        error(
          `[store-recovery] 分类恢复失败: type=${type}, ` +
            `transactions=${this.transactions(inspection)}, completed=${total}, ` +
            `message=${(err as Error).message}, state=keep-failed-journal-and-stop`
        );
        throw new StoreRecoveryCoordinatorError(
          (err as Error).message,
          { failedType: type, recoveredStoreChanges: total },
          { cause: err }
        );
      }
    };

    await execute(
      'platformToGeneral',
      platformToGeneral,
      (inspection) => this.platformToGeneral.recoverPending(inspection)
    );
    await execute(
      'generalToPlatform',
      generalToPlatform,
      (inspection) => this.generalToPlatform.recoverPending(inspection)
    );
    await execute(
      'replacement',
      replacement,
      (inspection) => this.replacement.recoverPending(inspection)
    );
    await execute(
      'ordinaryImport',
      ordinaryImport,
      (inspection) => this.ordinaryImport.recoverPending(inspection)
    );

    debug(
      `[store-recovery] 恢复协调完成: platformToGeneral=${counts.platformToGeneral}, ` +
        `generalToPlatform=${counts.generalToPlatform}, replacement=${counts.replacement}, ` +
        `ordinaryImport=${counts.ordinaryImport}, total=${total}, output=complete`
    );
    return total;
  }

  private summary(inspection: RecoveryInspection): string {
    return `${inspection.journals.length}/${inspection.corruptedFiles.length}`;
  }

  private transactions(inspection: RecoveryInspection): string {
    return inspection.journals
      .map((journal) => {
        const data = journal.getData();
        return `${data.id}:${data.phase}`;
      })
      .join(',') || 'none';
  }
}

export type {
  OrdinaryStoreImportRecoveryInspection,
  StoreGeneralToPlatformRecoveryInspection,
  StorePlatformToGeneralRecoveryInspection,
  StoreReplacementRecoveryInspection,
};
