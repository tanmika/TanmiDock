import { describe, expect, it, vi } from 'vitest';
import {
  createGeneralLayoutPolicy,
  parseGeneralLayoutLibs,
} from '../../src/core/link/general-layout-policy.js';

const conflict = {
  libName: 'libnvapi',
  commit: '8cbe8df1d8f5c4d7dde2a528841c77ab381468ce',
  localPath: '/project/3rdparty/libnvapi',
  reason: '共享项内容不匹配: include',
};

describe('General layout policy', () => {
  it('splits space and comma separated library names', () => {
    expect(parseGeneralLayoutLibs(['libnvapi,libQtAV', ' eigen ', 'libnvapi'])).toEqual([
      'libnvapi',
      'libQtAV',
      'eigen',
    ]);
    expect(parseGeneralLayoutLibs(undefined)).toEqual([]);
  });

  it('resolves explicit names before all', () => {
    const policy = createGeneralLayoutPolicy({ soft: ['all'], hard: ['eigen'] });
    expect(policy.modeFor('libnvapi')).toBe('soft');
    expect(policy.modeFor('eigen')).toBe('hard');
    expect(createGeneralLayoutPolicy().modeFor('libnvapi')).toBe('default');
  });

  it('rejects contradictory arguments', () => {
    expect(() => createGeneralLayoutPolicy({ soft: ['all'], hard: ['all'] })).toThrow(
      '--soft 和 --hard 不能同时使用 all'
    );
    expect(() => createGeneralLayoutPolicy({ soft: ['libnvapi'], hard: ['libnvapi'] })).toThrow(
      '同一个库不能同时指定 --soft 和 --hard: libnvapi'
    );
  });

  it('authorizes overwrite with --force and remembers the path', async () => {
    const policy = createGeneralLayoutPolicy({ force: true, yes: true });
    await expect(policy.resolveConflict(conflict)).resolves.toBe(true);
    expect(policy.isOverwriteAuthorized(conflict.localPath)).toBe(true);
    expect(policy.isOverwriteAuthorized('/project/3rdparty/other')).toBe(false);
    expect(policy.conflictHint()).toBeUndefined();
  });

  it('never overwrites during dry-run, even with --force', async () => {
    const policy = createGeneralLayoutPolicy({ force: true, dryRun: true });
    await expect(policy.resolveConflict(conflict)).resolves.toBe(false);
    expect(policy.isOverwriteAuthorized(conflict.localPath)).toBe(false);
  });

  it('stops without asking under --yes or without a terminal', async () => {
    const confirmOverwrite = vi.fn().mockResolvedValue(true);
    for (const options of [
      { yes: true, interactive: true },
      { yes: false, interactive: false },
    ]) {
      const policy = createGeneralLayoutPolicy({ ...options, confirmOverwrite });
      await expect(policy.resolveConflict(conflict)).resolves.toBe(false);
      expect(policy.conflictHint()).toContain('--force');
    }
    expect(confirmOverwrite).not.toHaveBeenCalled();
  });

  it('asks the user interactively and treats cancellation as refusal', async () => {
    const accept = createGeneralLayoutPolicy({
      interactive: true,
      confirmOverwrite: vi.fn().mockResolvedValue(true),
    });
    await expect(accept.resolveConflict(conflict)).resolves.toBe(true);
    expect(accept.isOverwriteAuthorized(conflict.localPath)).toBe(true);

    const cancel = createGeneralLayoutPolicy({
      interactive: true,
      confirmOverwrite: vi.fn().mockRejectedValue(new Error('cancelled')),
    });
    await expect(cancel.resolveConflict(conflict)).resolves.toBe(false);
    expect(cancel.isOverwriteAuthorized(conflict.localPath)).toBe(false);
  });
});
