import {
  type LinkPostCommitPresentation,
  type LinkPostCommitPresentationEvent,
} from '../core/link/post-commit-coordinator.js';
import { formatSize } from '../utils/disk.js';
import { blank, hint, info, separator, success, warn } from '../utils/logger.js';

/**
 * 链接提交后展示适配器。核心协调器决定业务顺序，本适配器只保留既有终端文案和排版。
 * 展示异常原样传播，使调用方能够报告“项目已经提交、提交后展示失败”的真实状态。
 */
export class LinkPostCommitCommandPresentation implements LinkPostCommitPresentation {
  async present(event: LinkPostCommitPresentationEvent): Promise<void> {
    switch (event.type) {
      case 'completion-summary': {
        blank();
        separator();
        const { summary } = event;
        if (summary.submodules.length > 0) {
          info(
            `主项目: ${summary.main.totalCount} 个库` +
              (summary.main.nestedCount > 0
                ? ` (顶层 ${summary.main.topLevelCount}, 嵌套 ${summary.main.nestedCount})`
                : '')
          );
          for (const submodule of summary.submodules) {
            info(
              `${submodule.scopeName}: ${submodule.totalCount} 个库` +
                (submodule.nestedCount > 0
                  ? ` (顶层 ${submodule.topLevelCount}, 嵌套 ${submodule.nestedCount})`
                  : '')
            );
          }
          info(`完成: 共链接 ${summary.totalLinked} 个库`);
        } else if (summary.main.nestedCount > 0) {
          info(
            `完成: 链接 ${summary.main.totalCount} 个库 ` +
              `(顶层 ${summary.main.topLevelCount}, 嵌套 ${summary.main.nestedCount})`
          );
        } else {
          info(`完成: 链接 ${summary.main.totalCount} 个库`);
        }
        if (summary.savedBytes > 0) {
          info(`本次节省: ${formatSize(summary.savedBytes)}`);
        }
        return;
      }
      case 'space-summary':
        info(`Store 总计: ${formatSize(event.physicalBytes)}`);
        return;
      case 'unreferenced-summary':
        hint(
          `无引用: ${event.count} 个 (约 ${formatSize(event.registeredBytes)}) - ` +
            '可用 td clean 或 td cache prune 清理'
        );
        return;
      case 'capacity-threshold-exceeded':
        blank();
        warn(
          `无引用库容量 (约 ${formatSize(event.registeredBytes)}) 已超过阈值 ` +
            `(${formatSize(event.threshold)})`
        );
        return;
      case 'capacity-manual-hint':
        hint('使用 td clean 手动清理');
        return;
      case 'cleanup-plan-warning':
        warn(`[space] ${event.message}`);
        return;
      case 'cleanup-started':
        blank();
        info(`正在执行清理计划 ${event.planId}...`);
        return;
      case 'cleanup-completed':
        success(
          `清理完成: 删除 ${event.removedCount} 项，释放 ${formatSize(event.releasedBytes)}`
        );
        return;
    }
  }
}

export const defaultLinkPostCommitPresentation = new LinkPostCommitCommandPresentation();
