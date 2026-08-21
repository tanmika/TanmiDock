import { describe, expect, it, vi } from 'vitest';

const output = vi.hoisted(() => ({
  error: vi.fn(),
  hint: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../src/utils/logger.js', () => output);

import { LinkRegistryRecoveryPresentation } from '../../src/commands/link-registry-recovery-presentation.js';

describe('LinkRegistryRecoveryPresentation', () => {
  it('按恢复事件显示回滚与 Store 状态，并且最终错误只补充未显示的细节', () => {
    const presentation = new LinkRegistryRecoveryPresentation('tx-1');

    presentation.observe({ type: 'project-rollback-started', transactionId: 'tx-1' });
    presentation.observe({
      type: 'project-rollback-incomplete',
      transactionId: 'tx-1',
      status: 'pending',
      errors: ['项目目录恢复失败'],
    });
    presentation.observe({
      type: 'store-recovery-failed',
      transactionId: 'tx-1',
      error: new Error('Store 恢复失败'),
    });

    presentation.presentFailure({
      rollback: {
        attempted: true,
        finalStatus: 'pending',
        errors: ['项目目录恢复失败'],
      },
      storeRecovery: 'failed',
      registryMemoryState: 'uncertain',
      stage: 'save-registry',
    } as never);

    expect(output.warn).toHaveBeenCalledWith('正在回滚事务...');
    expect(output.error).toHaveBeenCalledWith(
      '[transaction] 当前事务恢复失败: transaction=tx-1, detail=项目目录恢复失败'
    );
    expect(output.error).toHaveBeenCalledWith(
      '[link-layout] Store 事务恢复失败: transaction=tx-1, message=Store 恢复失败'
    );
    expect(output.hint).toHaveBeenCalledWith('事务日志已保留，请停止修改项目并重新运行 td link 触发恢复');
    expect(output.hint).toHaveBeenCalledWith('Registry 磁盘状态暂时无法重新读取，请保留现场并运行 td check');
    expect(output.error).toHaveBeenCalledTimes(3);
  });

  it('回滚完成事件只显示一次成功结果', () => {
    const presentation = new LinkRegistryRecoveryPresentation('tx-2');
    presentation.observe({
      type: 'project-rollback-completed',
      transactionId: 'tx-2',
      errors: [],
    });

    presentation.presentFailure({
      rollback: { attempted: true, finalStatus: 'rolledback', errors: [] },
      storeRecovery: 'completed-no-pending',
    } as never);

    expect(output.success).toHaveBeenCalledOnce();
    expect(output.success).toHaveBeenCalledWith('事务已回滚');
  });
});
