import {
  LinkRegistryCommitError,
  type LinkRegistryRecoveryEvent,
} from '../core/link/registry-committer.js';
import { error, hint, success, warn } from '../utils/logger.js';

/**
 * 将登记提交器的恢复事件映射为命令行提示，并记录已经展示的摘要，
 * 使最终结构化错误仍可补充细节而不会重复输出同一恢复结果。
 */
export class LinkRegistryRecoveryPresentation {
  private rollbackSummaryShown = false;
  private readonly rollbackErrorsShown = new Set<string>();
  private storeFailureShown = false;
  private storeDeferredShown = false;

  constructor(private readonly transactionId: string) {}

  readonly observe = (event: LinkRegistryRecoveryEvent): void => {
    switch (event.type) {
      case 'project-rollback-started':
        warn('正在回滚事务...');
        return;
      case 'project-rollback-completed':
        this.presentRollbackSummary(
          event.transactionId,
          'rolledback',
          event.errors.length + (event.thrown ? 1 : 0)
        );
        return;
      case 'project-rollback-incomplete':
        this.presentRollbackSummary(
          event.transactionId,
          event.status,
          event.errors.length + (event.thrown ? 1 : 0)
        );
        this.presentRollbackErrors(event.errors, event.thrown);
        return;
      case 'store-recovery-failed':
        error(
          `[link-layout] Store 事务恢复失败: transaction=${event.transactionId}, ` +
            `message=${event.error instanceof Error ? event.error.message : String(event.error)}`
        );
        hint('转换日志已保留，请停止修改 Store 并重新运行 td link 触发恢复');
        this.storeFailureShown = true;
        return;
      case 'store-recovery-deferred':
        hint('Store 布局转换日志已保留，将在项目事务完整恢复后继续处理');
        this.storeDeferredShown = true;
        return;
      case 'store-recovery-started':
      case 'store-recovery-completed':
        return;
    }
  };

  presentFailure(commitError: LinkRegistryCommitError): void {
    if (commitError.rollback.attempted && !this.rollbackSummaryShown) {
      this.presentRollbackSummary(
        this.transactionId,
        commitError.rollback.finalStatus,
        commitError.rollback.errors.length + (commitError.rollback.thrown ? 1 : 0)
      );
    }
    for (const rollbackError of commitError.rollback.errors) {
      this.presentRollbackErrors([rollbackError]);
    }
    if (commitError.rollback.thrown) {
      this.presentRollbackErrors([], commitError.rollback.thrown);
    }
    if (commitError.rollback.finalStatus === 'pending') {
      hint('事务日志已保留，请停止修改项目并重新运行 td link 触发恢复');
    }
    if (commitError.storeRecovery === 'failed' && !this.storeFailureShown) {
      error(
        `[link-layout] Store 事务恢复失败: transaction=${this.transactionId}, ` +
          `stage=${commitError.stage}, ` +
          `message=${commitError.recoveryError instanceof Error
            ? commitError.recoveryError.message
            : 'unknown'}`
      );
      hint('转换日志已保留，请停止修改 Store 并重新运行 td link 触发恢复');
    } else if (
      commitError.storeRecovery === 'deferred-until-project-rollback' &&
      !this.storeDeferredShown
    ) {
      hint('Store 布局转换日志已保留，将在项目事务完整恢复后继续处理');
    }
    if (commitError.registryMemoryState === 'uncertain') {
      hint('Registry 磁盘状态暂时无法重新读取，请保留现场并运行 td check');
    }
  }

  private presentRollbackErrors(errors: string[], thrown?: unknown): void {
    for (const rollbackError of errors) {
      if (this.rollbackErrorsShown.has(rollbackError)) continue;
      error(
        `[transaction] 当前事务恢复失败: transaction=${this.transactionId}, detail=${rollbackError}`
      );
      this.rollbackErrorsShown.add(rollbackError);
    }
    if (thrown) {
      const detail = thrown instanceof Error ? thrown.message : String(thrown);
      if (this.rollbackErrorsShown.has(`thrown:${detail}`)) return;
      error(`回滚失败: ${detail}`);
      this.rollbackErrorsShown.add(`thrown:${detail}`);
    }
  }

  private presentRollbackSummary(
    transactionId: string,
    status: LinkRegistryCommitError['transactionStatus'],
    failureCount: number
  ): void {
    if (status === 'rolledback' && failureCount === 0) {
      success('事务已回滚');
    } else if (status === 'rolledback') {
      error(
        `项目内容已回滚，事务结束处理未完整完成: ` +
          `transaction=${transactionId}, failedOperations=${failureCount}`
      );
    } else {
      error(
        `事务回滚未完成: transaction=${transactionId}, ` +
          `failedOperations=${failureCount}`
      );
    }
    this.rollbackSummaryShown = true;
  }
}
