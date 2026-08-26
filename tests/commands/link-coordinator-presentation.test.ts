import { beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({
  blank: vi.fn(),
  error: vi.fn(),
  hint: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../src/utils/logger.js', () => logger);

import { defaultLinkCoordinatorPresentation } from '../../src/commands/link-coordinator-presentation.js';

describe('LinkCoordinator 命令展示适配器', () => {
  beforeEach(() => vi.clearAllMocks());

  it('保持历史事务恢复、回滚和清理恢复提示', () => {
    defaultLinkCoordinatorPresentation.present({
      type: 'historical-transaction-recovery-started',
      transactionId: '1234567890',
    });
    defaultLinkCoordinatorPresentation.present({ type: 'historical-transaction-recovery-completed' });
    defaultLinkCoordinatorPresentation.present({ type: 'transaction-rollback-started' });
    defaultLinkCoordinatorPresentation.present({
      type: 'transaction-rollback-incomplete',
      transactionId: 'tx-1',
      errors: ['恢复项目失败'],
    });
    defaultLinkCoordinatorPresentation.present({
      type: 'store-recovery-failed',
      transactionId: 'tx-1',
      message: '恢复 Store 失败',
    });

    expect(logger.warn).toHaveBeenCalledWith('发现未完成的事务 (12345678)');
    expect(logger.info).toHaveBeenCalledWith('正在尝试回滚...');
    expect(logger.success).toHaveBeenCalledWith('事务回滚完成');
    expect(logger.warn).toHaveBeenCalledWith('正在回滚事务...');
    expect(logger.error).toHaveBeenCalledWith(
      '[transaction] 当前事务恢复失败: transaction=tx-1, detail=恢复项目失败'
    );
    expect(logger.hint).toHaveBeenCalledWith(
      '转换日志已保留，请停止修改 Store 并重新运行 td link 触发恢复'
    );
  });

  it('保持参数选择、子模块和项目登记提示', () => {
    defaultLinkCoordinatorPresentation.present({ type: 'platform-required-hint' });
    defaultLinkCoordinatorPresentation.present({
      type: 'available-configs',
      names: ['inner'],
      example: 'inner',
    });
    defaultLinkCoordinatorPresentation.present({ type: 'optional-config-required-hint' });
    defaultLinkCoordinatorPresentation.present({ type: 'submodule-selection-started' });
    defaultLinkCoordinatorPresentation.present({
      type: 'submodule-optional-config-selection-started',
      submoduleName: 'module-a',
    });
    defaultLinkCoordinatorPresentation.present({
      type: 'submodules-detected-noninteractive',
      names: ['module-a'],
    });
    defaultLinkCoordinatorPresentation.present({
      type: 'project-path-normalized',
      from: '/project/3rdparty',
      to: '/project',
    });
    defaultLinkCoordinatorPresentation.present({
      type: 'duplicate-registration-removed',
      projectPath: '/old-project',
    });

    expect(logger.hint).toHaveBeenCalledWith('示例: tanmi-dock link -p mac ios');
    expect(logger.hint).toHaveBeenCalledWith('可用配置: inner');
    expect(logger.hint).toHaveBeenCalledWith('示例: td link --config inner');
    expect(logger.hint).toHaveBeenCalledWith('检测到子模块: module-a');
    expect(logger.info).toHaveBeenCalledWith('检测到 git submodule 包含依赖配置:');
    expect(logger.blank).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith('module-a 发现可选配置:');
    expect(logger.info).toHaveBeenCalledWith('项目根目录规范化: /project/3rdparty → /project');
    expect(logger.info).toHaveBeenCalledWith('清理重复登记: /old-project');
  });

  it('提交后失败明确保留项目登记并按恢复状态给出提示', () => {
    defaultLinkCoordinatorPresentation.present({
      type: 'post-commit-failed',
      error: {
        layoutState: 'completed',
        capacityState: 'recovery-required',
      } as never,
    });

    expect(logger.hint.mock.calls.map(([message]) => message)).toEqual([
      '依赖链接和项目登记已经完成，本次不会回滚',
      '容量清理日志已保留，后续写命令会继续完成清理',
    ]);
  });

  it('保持历史恢复失败、回滚失败和 Store 冲突的精确提示', () => {
    defaultLinkCoordinatorPresentation.present({
      type: 'historical-transaction-recovery-failed',
      transactionId: 'tx-history',
      detail: '恢复目录失败',
    });
    defaultLinkCoordinatorPresentation.present({
      type: 'historical-transaction-recovery-aborted',
      message: '历史事务仍未恢复',
    });
    defaultLinkCoordinatorPresentation.present({
      type: 'transaction-rollback-failed',
      transactionId: 'tx-current',
      message: '当前事务回滚失败',
    });
    defaultLinkCoordinatorPresentation.present({ type: 'store-shared-platform-conflict' });
    defaultLinkCoordinatorPresentation.present({
      type: 'registry-commit-failed',
      error: {
        originalError: new Error('EEXIST: /store/lib/commit/_shared/macOS'),
      } as never,
    });

    expect(logger.error).toHaveBeenCalledWith(
      '[transaction] 历史事务恢复失败: transaction=tx-history, detail=恢复目录失败'
    );
    expect(logger.error).toHaveBeenCalledWith('回滚失败: 历史事务仍未恢复');
    expect(logger.error).toHaveBeenCalledWith('回滚失败: 当前事务回滚失败');
    expect(logger.error).toHaveBeenCalledWith(
      '[link] 事务回滚结果: transaction=tx-current, rollback=failed, ' +
        'failedOperation=rollback, message=当前事务回滚失败'
    );
    expect(logger.hint).toHaveBeenCalledWith(
      '检测到 Store 结构冲突，可能是 _shared 中混入了平台目录。'
    );
    expect(logger.hint).toHaveBeenCalledWith(
      '请运行 `td check --fix` 清理损坏的 Store 条目后再重试。'
    );
  });
});
