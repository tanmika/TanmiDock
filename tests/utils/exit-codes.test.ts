import { describe, expect, it } from 'vitest';
import {
  CommandFailure,
  EXIT_CODES,
  toCommandFailure,
} from '../../src/utils/exit-codes.js';

describe('toCommandFailure', () => {
  it.each([
    '配置目录读取失败',
    '目标不存在于当前锁目录',
    'permission denied while reading config',
  ])('未知异常的文本不改变调用方指定的退出码: %s', (message) => {
    const failure = toCommandFailure(new Error(message), EXIT_CODES.IOERR);

    expect(failure.exitCode).toBe(EXIT_CODES.IOERR);
    expect(failure.message).toBe(message);
  });

  it('保留业务链路明确给出的退出码', () => {
    const original = new CommandFailure({
      exitCode: EXIT_CODES.LOCK_HELD,
      message: '全局锁被占用',
    });

    expect(toCommandFailure(original, EXIT_CODES.IOERR)).toBe(original);
  });
});
