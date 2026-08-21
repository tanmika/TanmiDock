import {
  blank,
  error,
  hint,
  info,
  success,
  warn,
} from '../utils/logger.js';
import type {
  LinkCoordinatorPresentation,
  LinkCoordinatorPresentationEvent,
} from '../core/link/coordinator.js';

function presentLinkCoordinatorEvent(event: LinkCoordinatorPresentationEvent): void {
  switch (event.type) {
    case 'historical-transaction-recovery-started':
      warn(`发现未完成的事务 (${event.transactionId.slice(0, 8)})`);
      info('正在尝试回滚...');
      return;
    case 'historical-transaction-recovery-completed':
      success('事务回滚完成');
      return;
    case 'historical-transaction-recovery-failed':
      error(
        `[transaction] 历史事务恢复失败: transaction=${event.transactionId}, ` +
          `detail=${event.detail}`
      );
      return;
    case 'historical-transaction-recovery-aborted':
      error(`回滚失败: ${event.message}`);
      hint('请手动检查 Store 和项目目录状态');
      return;
    case 'selection-cancelled':
      info('已取消');
      return;
    case 'platform-required-hint':
      hint('示例: tanmi-dock link -p mac ios');
      return;
    case 'available-configs':
      hint(`可用配置: ${event.names.join(', ')}`);
      if (event.example) hint(`示例: td link --config ${event.example}`);
      return;
    case 'optional-config-required-hint':
      hint('或使用 --yes 跳过可选配置');
      return;
    case 'submodule-selection-started':
      info('检测到 git submodule 包含依赖配置:');
      blank();
      return;
    case 'submodule-optional-config-selection-started':
      info(`${event.submoduleName} 发现可选配置:`);
      return;
    case 'submodules-detected-noninteractive':
      hint(`检测到子模块: ${event.names.join(', ')}`);
      hint('示例: td link --yes -p mac  (包含所有子模块)');
      hint('      td link --no-submodules -p mac  (跳过子模块)');
      return;
    case 'project-path-normalized':
      info(`项目根目录规范化: ${event.from} → ${event.to}`);
      return;
    case 'project-registration-migrating':
      info('迁移旧的项目登记...');
      return;
    case 'duplicate-registration-removed':
      info(`清理重复登记: ${event.projectPath}`);
      return;
    case 'registry-commit-failed':
      hintStoreRepairMessage(event.error.originalError);
      return;
    case 'post-commit-failed':
      hint('依赖链接和项目登记已经完成，本次不会回滚');
      if (event.error.layoutState === 'recovery-required') {
        hint('Store 布局清理日志已保留，后续命令会继续完成清理');
      } else if (event.error.capacityState === 'recovery-required') {
        hint('容量清理日志已保留，后续写命令会继续完成清理');
      }
      return;
    case 'committed-followup-failed':
      hint('依赖链接和项目登记已经完成，本次不会回滚');
      return;
    case 'transaction-rollback-started':
      warn('正在回滚事务...');
      return;
    case 'transaction-rollback-completed':
      success('事务已回滚');
      return;
    case 'transaction-rollback-incomplete':
      error(
        `事务回滚未完成: transaction=${event.transactionId}, ` +
          `failedOperations=${event.errors.length}`
      );
      for (const detail of event.errors) {
        error(`[transaction] 当前事务恢复失败: transaction=${event.transactionId}, detail=${detail}`);
      }
      hint('事务日志已保留，请停止修改项目并重新运行 td link 触发恢复');
      return;
    case 'transaction-rollback-failed':
      error(`回滚失败: ${event.message}`);
      error(
        `[link] 事务回滚结果: transaction=${event.transactionId}, ` +
          `rollback=failed, failedOperation=rollback, message=${event.message}`
      );
      hint('请手动检查 Store 和项目目录状态');
      return;
    case 'store-recovery-failed':
      error(
        `[link-layout] Store 事务恢复失败: transaction=${event.transactionId}, ` +
          `message=${event.message}`
      );
      hint('转换日志已保留，请停止修改 Store 并重新运行 td link 触发恢复');
      return;
    case 'store-shared-platform-conflict':
      hint('检测到 Store 结构冲突，可能是 _shared 中混入了平台目录。');
      hint('请运行 `td check --fix` 清理损坏的 Store 条目后再重试。');
      return;
  }
}

function hintStoreRepairMessage(value: unknown): void {
  const message = value instanceof Error ? value.message : String(value);
  if (message.includes('EEXIST') && message.includes('_shared')) {
    hint('检测到 Store 结构冲突，可能是 _shared 中混入了平台目录。');
    hint('请运行 `td check --fix` 清理损坏的 Store 条目后再重试。');
  }
}

export const defaultLinkCoordinatorPresentation: LinkCoordinatorPresentation = {
  present: presentLinkCoordinatorEvent,
};

// 保留给展示专项测试，确保每类核心事件只有一处中文终端映射。
export { presentLinkCoordinatorEvent };
