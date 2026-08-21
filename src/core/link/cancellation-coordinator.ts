import { debug } from '../../utils/logger.js';

export interface LinkCancellationCleanupParticipant {
  name: 'general-layout-downloads' | 'platform-layout-downloads';
  pendingCount: number | 'unknown';
  cleanup: () => Promise<void>;
}

export interface LinkCancellationRecoveryFailure {
  operation: 'transaction-rollback' | 'registry-memory-restore' | 'cleanup';
  participant?: LinkCancellationCleanupParticipant['name'];
  message: string;
}

export interface LinkCancellationRecoveryInput {
  project: string;
  transactionId: string;
  scopeName: string;
  stage: string;
  reason: string;
  rollback: () => Promise<string[]>;
  restoreRegistry: () => void;
  cleanups: LinkCancellationCleanupParticipant[];
}

export interface LinkCancellationRecoveryResult {
  failures: LinkCancellationRecoveryFailure[];
  registryMemoryRestored: boolean;
  rollbackCompleted: boolean;
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/**
 * 取消恢复的每个参与者相互独立。某一步失败后继续执行剩余步骤，调用方据完整结果
 * 决定退出码，避免事务异常遮蔽 Registry 或临时目录的恢复状态。
 */
export async function recoverCancelledLink(
  input: LinkCancellationRecoveryInput
): Promise<LinkCancellationRecoveryResult> {
  const failures: LinkCancellationRecoveryFailure[] = [];
  let rollbackCompleted = false;
  let registryMemoryRestored = false;

  debug(
    `[link-cancel] 恢复开始: project=${input.project}, transaction=${input.transactionId}, ` +
    `scope=${input.scopeName}, stage=${input.stage}, reason=${input.reason}, ` +
    `participants=${input.cleanups.map((item) => `${item.name}:${item.pendingCount}`).join(',') || 'none'}`
  );

  try {
    const rollbackErrors = await input.rollback();
    if (rollbackErrors.length === 0) {
      rollbackCompleted = true;
      debug(
        `[link-cancel] 项目事务回滚完成: transaction=${input.transactionId}, ` +
        'failedOperations=0, output=restored'
      );
    } else {
      for (const message of rollbackErrors) {
        failures.push({ operation: 'transaction-rollback', message });
        debug(
          `[link-cancel] 项目事务回滚失败: transaction=${input.transactionId}, ` +
          `detail=${message}, action=preserve-transaction-log-and-continue-recovery`
        );
      }
    }
  } catch (err) {
    const message = errorMessage(err);
    failures.push({ operation: 'transaction-rollback', message });
    debug(
      `[link-cancel] 项目事务回滚异常: transaction=${input.transactionId}, ` +
      `detail=${message}, action=preserve-transaction-log-and-continue-recovery`
    );
  }

  try {
    input.restoreRegistry();
    registryMemoryRestored = true;
    debug(
      `[link-cancel] Registry 内存恢复完成: transaction=${input.transactionId}, ` +
      'source=persisted-state, registrySaved=false, output=restored'
    );
  } catch (err) {
    const message = errorMessage(err);
    failures.push({ operation: 'registry-memory-restore', message });
    debug(
      `[link-cancel] Registry 内存恢复失败: transaction=${input.transactionId}, ` +
      `source=persisted-state, detail=${message}, registrySaved=false, action=continue-cleanup`
    );
  }

  for (const participant of input.cleanups) {
    try {
      await participant.cleanup();
      debug(
        `[link-cancel] 临时目录清理完成: transaction=${input.transactionId}, ` +
        `participant=${participant.name}, pending=${participant.pendingCount}, output=cleaned`
      );
    } catch (err) {
      const message = errorMessage(err);
      failures.push({
        operation: 'cleanup',
        participant: participant.name,
        message,
      });
      debug(
        `[link-cancel] 临时目录清理失败: transaction=${input.transactionId}, ` +
        `participant=${participant.name}, pending=${participant.pendingCount}, ` +
        `detail=${message}, action=continue-cleanup`
      );
    }
  }

  debug(
    `[link-cancel] 恢复完成: project=${input.project}, transaction=${input.transactionId}, ` +
    `rollbackCompleted=${rollbackCompleted}, registryMemoryRestored=${registryMemoryRestored}, ` +
    `failures=${failures.length}, registrySaved=false, projectCommitted=false, ` +
    `output=${failures.length === 0 ? 'cancelled' : 'failed'}`
  );
  return { failures, registryMemoryRestored, rollbackCompleted };
}
