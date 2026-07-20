import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  debug,
  hint,
  info,
  warn,
  withStdoutLogsSuppressed,
} from '../../src/utils/logger.js';

describe('logger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should print hint prefix for hint messages', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    hint('可运行 td reset libprotobuf 后重试');

    expect(logSpy).toHaveBeenCalledWith('[hint] 可运行 td reset libprotobuf 后重试');
  });

  it('should suppress stdout logs even when debug mode is enabled', async () => {
    const previousDebug = process.env.DEBUG;
    process.env.DEBUG = '1';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await withStdoutLogsSuppressed(async () => {
        debug('debug-before-json');
        info('info-before-json');
        warn('warn-before-json');
        hint('hint-before-json');
      });
      expect(logSpy).not.toHaveBeenCalled();

      info('json-finished');
      expect(logSpy).toHaveBeenCalledWith('json-finished');
    } finally {
      if (previousDebug == null) delete process.env.DEBUG;
      else process.env.DEBUG = previousDebug;
    }
  });
});
