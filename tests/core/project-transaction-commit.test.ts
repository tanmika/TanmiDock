import { describe, expect, it, vi } from 'vitest';
import type { Transaction } from '../../src/core/transaction.js';
import { commitProjectTransaction } from '../../src/core/project-transaction-commit.js';

function createTransaction(
  status: 'pending' | 'committed' | 'rolledback',
  commitFailure?: Error
) {
  return {
    id: 'transaction-test',
    commit: vi.fn(async () => {
      if (commitFailure) throw commitFailure;
    }),
    getStatus: vi.fn(() => status),
  } as unknown as Pick<Transaction, 'id' | 'commit' | 'getStatus'>;
}

describe('commitProjectTransaction', () => {
  it('提交调用返回且状态为 committed 时确认成功', async () => {
    await expect(commitProjectTransaction(createTransaction('committed'))).resolves.toEqual({
      status: 'committed',
      commitCall: 'completed',
    });
  });

  it('提交调用抛出但状态为 committed 时保留已提交事实', async () => {
    const failure = new Error('commit cleanup failed');
    await expect(
      commitProjectTransaction(createTransaction('committed', failure))
    ).resolves.toEqual({
      status: 'committed',
      commitCall: 'threw-after-commit',
      deferredIssue: failure,
    });
  });

  it('提交调用抛出且状态仍为 pending 时传播原始异常', async () => {
    const failure = new Error('commit persist failed');
    await expect(
      commitProjectTransaction(createTransaction('pending', failure))
    ).rejects.toBe(failure);
  });

  it('提交调用返回但状态不是 committed 时拒绝确认成功', async () => {
    await expect(commitProjectTransaction(createTransaction('pending'))).rejects.toThrow(
      '项目事务提交调用返回后状态无效'
    );
  });
});
