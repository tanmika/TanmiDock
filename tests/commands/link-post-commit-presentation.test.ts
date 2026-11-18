import { beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({
  blank: vi.fn(),
  hint: vi.fn(),
  info: vi.fn(),
  separator: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../src/utils/logger.js', () => logger);

import { LinkPostCommitCommandPresentation } from '../../src/commands/link-post-commit-presentation.js';

describe('LinkPostCommitCommandPresentation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('保持主项目和子模块完成统计的文案与排版顺序', async () => {
    const presentation = new LinkPostCommitCommandPresentation();

    await presentation.present({
      type: 'completion-summary',
      summary: {
        main: {
          scopeName: '主项目',
          scopePath: 'main',
          topLevelCount: 2,
          nestedCount: 1,
          totalCount: 3,
        },
        submodules: [{
          scopeName: '模块一',
          scopePath: 'modules/one',
          topLevelCount: 4,
          nestedCount: 0,
          totalCount: 4,
        }],
        totalLinked: 7,
        savedBytes: 1024,
      },
    });

    expect(logger.blank).toHaveBeenCalledOnce();
    expect(logger.separator).toHaveBeenCalledOnce();
    expect(logger.info.mock.calls.map(([message]) => message)).toEqual([
      '主项目: 3 个库 (顶层 2, 嵌套 1)',
      '模块一: 4 个库',
      '完成: 共链接 7 个库',
      '本次节省: 1.0 KB',
    ]);
  });

  it('保持空间、阈值和容量清理文案', async () => {
    const presentation = new LinkPostCommitCommandPresentation();

    await presentation.present({ type: 'space-summary', physicalBytes: 4096 });
    await presentation.present({
      type: 'unreferenced-summary',
      count: 2,
      registeredBytes: 2048,
    });
    await presentation.present({
      type: 'capacity-threshold-exceeded',
      registeredBytes: 2048,
      threshold: 1024,
    });
    await presentation.present({ type: 'capacity-manual-hint' });
    await presentation.present({ type: 'cleanup-plan-warning', message: '计划提示' });
    await presentation.present({ type: 'cleanup-started', planId: 'plan-a' });
    await presentation.present({
      type: 'cleanup-completed',
      removedCount: 2,
      releasedBytes: 2048,
    });

    expect(logger.info).toHaveBeenCalledWith('Store 总计: 4.0 KB');
    expect(logger.hint).toHaveBeenCalledWith('无引用: 2 个 (约 2.0 KB) - 可用 td clean 或 td cache prune 清理');
    expect(logger.warn).toHaveBeenCalledWith('无引用库容量 (约 2.0 KB) 已超过阈值 (1.0 KB)');
    expect(logger.hint).toHaveBeenCalledWith('使用 td clean 手动清理');
    expect(logger.warn).toHaveBeenCalledWith('[space] 计划提示');
    expect(logger.info).toHaveBeenCalledWith('正在执行清理计划 plan-a...');
    expect(logger.success).toHaveBeenCalledWith('清理完成: 删除 2 项，释放 2.0 KB');
    expect(logger.blank).toHaveBeenCalledTimes(2);
  });
});
