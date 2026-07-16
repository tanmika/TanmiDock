import { afterEach, describe, expect, it, vi } from 'vitest';
import { hint } from '../../src/utils/logger.js';

describe('logger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should print hint prefix for hint messages', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    hint('可运行 td reset libprotobuf 后重试');

    expect(logSpy).toHaveBeenCalledWith('[hint] 可运行 td reset libprotobuf 后重试');
  });
});
