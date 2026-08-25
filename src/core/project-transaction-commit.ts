import type { Transaction, TransactionLog } from './transaction.js';

export interface ProjectTransactionCommitResult {
  status: 'committed';
  commitCall: 'completed' | 'threw-after-commit';
  deferredIssue?: unknown;
}

/**
 * 提交项目事务，并以事务持久状态判断真实结果。
 * commit 调用可能在 committed 已经写入后因收尾异常而抛出，此时项目内容不可回滚。
 */
export async function commitProjectTransaction(
  transaction: Pick<Transaction, 'id' | 'commit' | 'getStatus'>
): Promise<ProjectTransactionCommitResult> {
  try {
    await transaction.commit();
  } catch (cause) {
    if (transaction.getStatus() === 'committed') {
      return {
        status: 'committed',
        commitCall: 'threw-after-commit',
        deferredIssue: cause,
      };
    }
    throw cause;
  }

  const status: TransactionLog['status'] = transaction.getStatus();
  if (status !== 'committed') {
    throw new Error(
      `项目事务提交调用返回后状态无效: transaction=${transaction.id}, status=${status}`
    );
  }
  return { status: 'committed', commitCall: 'completed' };
}
