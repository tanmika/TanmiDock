import { describe, expect, it, vi } from 'vitest';
import {
  StoreRecoveryCoordinator,
  StoreRecoveryCoordinatorError,
} from '../../src/core/store-recovery-coordinator.js';

interface FakeInspection {
  journals: Array<{ getData(): { id: string; phase: string } }>;
  corruptedFiles: string[];
}

function inspection(ids: string[] = [], corruptedFiles: string[] = []): FakeInspection {
  return {
    journals: ids.map((id) => ({
      getData: () => ({ id, phase: 'pending' }),
    })),
    corruptedFiles,
  };
}

function operation(
  value: FakeInspection,
  events: string[],
  type: string,
  recovered = value.journals.length
) {
  return {
    inspectPending: vi.fn(async () => {
      events.push(`inspect:${type}`);
      return value;
    }),
    validatePending: vi.fn(async (received: FakeInspection) => {
      expect(received).toBe(value);
      events.push(`validate:${type}`);
    }),
    recoverPending: vi.fn(async (received: FakeInspection) => {
      expect(received).toBe(value);
      events.push(`recover:${type}:${received.journals.map((item) => item.getData().id).join(',')}`);
      return recovered;
    }),
  };
}

describe('StoreRecoveryCoordinator', () => {
  it.each([
    'platformToGeneral',
    'generalToPlatform',
    'replacement',
    'ordinaryImport',
  ] as const)('%s 日志检查失败时保持零验证和零恢复', async (failingType) => {
    const events: string[] = [];
    const operations = {
      platformToGeneral: operation(inspection(['p2g']), events, 'p2g'),
      generalToPlatform: operation(inspection(['g2p']), events, 'g2p'),
      replacement: operation(inspection(['replace']), events, 'replace'),
      ordinaryImport: operation(inspection(['import']), events, 'import'),
    };
    operations[failingType].inspectPending.mockRejectedValueOnce(
      new Error('journal directory denied')
    );
    const coordinator = new StoreRecoveryCoordinator(
      '/store',
      operations.platformToGeneral as never,
      operations.generalToPlatform as never,
      operations.replacement as never,
      operations.ordinaryImport as never
    );

    await expect(coordinator.recoverPending()).rejects.toThrow('journal directory denied');

    for (const item of Object.values(operations)) {
      expect(item.validatePending).not.toHaveBeenCalled();
      expect(item.recoverPending).not.toHaveBeenCalled();
    }
  });

  it('后一类日志损坏时四类恢复均不开始', async () => {
    const events: string[] = [];
    const platformToGeneral = operation(inspection(['p2g']), events, 'p2g');
    const generalToPlatform = operation(inspection(['g2p']), events, 'g2p');
    const replacement = operation(inspection(['replace']), events, 'replace');
    const ordinaryImport = operation(
      inspection([], ['/journal/import-damaged.json']),
      events,
      'import'
    );
    const coordinator = new StoreRecoveryCoordinator(
      '/store',
      platformToGeneral as never,
      generalToPlatform as never,
      replacement as never,
      ordinaryImport as never
    );

    await expect(coordinator.recoverPending()).rejects.toThrow(
      'Store 变更日志损坏: ordinaryImport=/journal/import-damaged.json'
    );

    expect(events).toEqual([
      'inspect:p2g',
      'inspect:g2p',
      'inspect:replace',
      'inspect:import',
    ]);
    expect(platformToGeneral.validatePending).not.toHaveBeenCalled();
    expect(platformToGeneral.recoverPending).not.toHaveBeenCalled();
    expect(generalToPlatform.recoverPending).not.toHaveBeenCalled();
    expect(replacement.recoverPending).not.toHaveBeenCalled();
    expect(ordinaryImport.recoverPending).not.toHaveBeenCalled();
  });

  it('全部只读验证完成后按固定类型顺序恢复并汇总数量', async () => {
    const events: string[] = [];
    const platformToGeneral = operation(inspection(['p2g-old', 'p2g-new']), events, 'p2g', 2);
    const generalToPlatform = operation(inspection(['g2p']), events, 'g2p', 1);
    const replacement = operation(inspection(['replace']), events, 'replace', 1);
    const ordinaryImport = operation(inspection(['import']), events, 'import', 1);
    const coordinator = new StoreRecoveryCoordinator(
      '/store',
      platformToGeneral as never,
      generalToPlatform as never,
      replacement as never,
      ordinaryImport as never
    );

    await expect(coordinator.recoverPending()).resolves.toBe(5);

    expect(events.slice(4)).toEqual([
      'validate:p2g',
      'validate:g2p',
      'validate:replace',
      'validate:import',
      'recover:p2g:p2g-old,p2g-new',
      'recover:g2p:g2p',
      'recover:replace:replace',
      'recover:import:import',
    ]);
  });

  it('只读验证失败时保持零恢复', async () => {
    const events: string[] = [];
    const platformToGeneral = operation(inspection(['p2g']), events, 'p2g');
    const generalToPlatform = operation(inspection(['g2p']), events, 'g2p');
    const replacement = operation(inspection(['replace']), events, 'replace');
    replacement.validatePending.mockRejectedValueOnce(new Error('replacement state changed'));
    const ordinaryImport = operation(inspection(['import']), events, 'import');
    const coordinator = new StoreRecoveryCoordinator(
      '/store',
      platformToGeneral as never,
      generalToPlatform as never,
      replacement as never,
      ordinaryImport as never
    );

    await expect(coordinator.recoverPending()).rejects.toThrow('replacement state changed');

    expect(platformToGeneral.recoverPending).not.toHaveBeenCalled();
    expect(generalToPlatform.recoverPending).not.toHaveBeenCalled();
    expect(replacement.recoverPending).not.toHaveBeenCalled();
    expect(ordinaryImport.recoverPending).not.toHaveBeenCalled();
  });

  it('执行阶段失败后停止后续类型并保留已完成数量', async () => {
    const events: string[] = [];
    const platformToGeneral = operation(inspection(['p2g']), events, 'p2g');
    const generalToPlatform = operation(inspection(['g2p']), events, 'g2p');
    generalToPlatform.recoverPending.mockRejectedValueOnce(new Error('g2p recovery failed'));
    const replacement = operation(inspection(['replace']), events, 'replace');
    const ordinaryImport = operation(inspection(['import']), events, 'import');
    const coordinator = new StoreRecoveryCoordinator(
      '/store',
      platformToGeneral as never,
      generalToPlatform as never,
      replacement as never,
      ordinaryImport as never
    );

    const thrown = await coordinator.recoverPending().catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(StoreRecoveryCoordinatorError);
    expect((thrown as StoreRecoveryCoordinatorError).message).toBe('g2p recovery failed');
    expect((thrown as StoreRecoveryCoordinatorError).progress).toEqual({
      failedType: 'generalToPlatform',
      recoveredStoreChanges: 1,
    });

    expect(platformToGeneral.recoverPending).toHaveBeenCalledOnce();
    expect(generalToPlatform.recoverPending).toHaveBeenCalledOnce();
    expect(replacement.recoverPending).not.toHaveBeenCalled();
    expect(ordinaryImport.recoverPending).not.toHaveBeenCalled();
  });
});
