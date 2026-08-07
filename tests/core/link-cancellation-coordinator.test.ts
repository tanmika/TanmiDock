import { describe, expect, it, vi } from 'vitest';
import { recoverCancelledLink } from '../../src/core/link/cancellation-coordinator.js';
import * as logger from '../../src/utils/logger.js';

function input(overrides: Partial<Parameters<typeof recoverCancelledLink>[0]> = {}) {
  return {
    project: '/project',
    transactionId: 'tx-cancel',
    scopeName: '主项目',
    stage: 'extra-platform-selection',
    reason: 'user-cancelled',
    rollback: vi.fn(async () => [] as string[]),
    restoreRegistry: vi.fn(),
    cleanups: [
      {
        name: 'general-layout-downloads' as const,
        pendingCount: 1,
        cleanup: vi.fn(async () => undefined),
      },
      {
        name: 'platform-layout-downloads' as const,
        pendingCount: 2,
        cleanup: vi.fn(async () => undefined),
      },
    ],
    ...overrides,
  };
}

describe('link 取消恢复协调', () => {
  it('按事务、Registry、两类临时目录顺序完成恢复', async () => {
    const calls: string[] = [];
    const request = input({
      rollback: vi.fn(async () => {
        calls.push('rollback');
        return [];
      }),
      restoreRegistry: vi.fn(() => calls.push('registry')),
      cleanups: [
        {
          name: 'general-layout-downloads',
          pendingCount: 1,
          cleanup: vi.fn(async () => {
            calls.push('general');
          }),
        },
        {
          name: 'platform-layout-downloads',
          pendingCount: 1,
          cleanup: vi.fn(async () => {
            calls.push('platform');
          }),
        },
      ],
    });

    await expect(recoverCancelledLink(request)).resolves.toEqual({
      failures: [],
      registryMemoryRestored: true,
      rollbackCompleted: true,
    });
    expect(calls).toEqual(['rollback', 'registry', 'general', 'platform']);
  });

  it('事务回滚返回错误后仍恢复 Registry 并清理全部参与者', async () => {
    const request = input({
      rollback: vi.fn(async () => ['restore-path failed', 'save-log failed']),
    });

    const result = await recoverCancelledLink(request);

    expect(result.rollbackCompleted).toBe(false);
    expect(result.registryMemoryRestored).toBe(true);
    expect(result.failures).toEqual([
      { operation: 'transaction-rollback', message: 'restore-path failed' },
      { operation: 'transaction-rollback', message: 'save-log failed' },
    ]);
    expect(request.restoreRegistry).toHaveBeenCalledOnce();
    expect(request.cleanups[0].cleanup).toHaveBeenCalledOnce();
    expect(request.cleanups[1].cleanup).toHaveBeenCalledOnce();
  });

  it('回滚抛出、Registry 恢复和首个清理失败时仍执行末个清理', async () => {
    const debugSpy = vi.spyOn(logger, 'debug');
    const request = input({
      rollback: vi.fn(async () => {
        throw new Error('rollback threw');
      }),
      restoreRegistry: vi.fn(() => {
        throw new Error('registry restore failed');
      }),
      cleanups: [
        {
          name: 'general-layout-downloads',
          pendingCount: 1,
          cleanup: vi.fn(async () => {
            throw new Error('general cleanup failed');
          }),
        },
        {
          name: 'platform-layout-downloads',
          pendingCount: 1,
          cleanup: vi.fn(async () => undefined),
        },
      ],
    });

    const result = await recoverCancelledLink(request);

    expect(result).toMatchObject({
      registryMemoryRestored: false,
      rollbackCompleted: false,
    });
    expect(result.failures).toEqual([
      { operation: 'transaction-rollback', message: 'rollback threw' },
      { operation: 'registry-memory-restore', message: 'registry restore failed' },
      {
        operation: 'cleanup',
        participant: 'general-layout-downloads',
        message: 'general cleanup failed',
      },
    ]);
    expect(request.cleanups[1].cleanup).toHaveBeenCalledOnce();
    expect(debugSpy.mock.calls.some(([message]) =>
      String(message).includes('participant=general-layout-downloads') &&
      String(message).includes('detail=general cleanup failed')
    )).toBe(true);
  });
});
