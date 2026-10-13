import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blank,
  debug,
  error,
  getLogLevel,
  hint,
  info,
  isVerbose,
  progress,
  progressBar,
  separator,
  setLogLevel,
  success,
  table,
  title,
  tree,
  verbose,
  verboseJson,
  warn,
  withStdoutLogsSuppressed,
} from '../../src/utils/logger.js';
import { getAppVersion } from '../../src/utils/app-version.js';

describe('logger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setLogLevel('info');
  });

  it('should print hint prefix for hint messages', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    hint('可运行 td reset libprotobuf 后重试');

    expect(logSpy).toHaveBeenCalledWith('[hint] 可运行 td reset libprotobuf 后重试');
  });

  it('should suppress every logger stdout function even when all levels are enabled', async () => {
    const previousDebug = process.env.DEBUG;
    const previousVerbose = process.env.VERBOSE;
    process.env.DEBUG = '1';
    process.env.VERBOSE = '1';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const writeSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((() => true) as typeof process.stdout.write);

    try {
      await withStdoutLogsSuppressed(async () => {
        info('info');
        success('success');
        warn('warn');
        debug('debug');
        verbose('verbose');
        verboseJson('verbose-json', { value: true });
        hint('hint');
        progress(1, 2, 'progress');
        progressBar(1, 1);
        tree([{ label: 'tree' }]);
        table([['table']]);
        separator();
        blank();
        title('title');
      });

      expect(logSpy).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      if (previousDebug == null) delete process.env.DEBUG;
      else process.env.DEBUG = previousDebug;
      if (previousVerbose == null) delete process.env.VERBOSE;
      else process.env.VERBOSE = previousVerbose;
    }
  });

  it('should keep stderr visible while stdout logs are suppressed', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await withStdoutLogsSuppressed(async () => {
      info('hidden');
      error('visible-error');
    });

    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(`[err] [td v${getAppVersion()}] visible-error`);
  });

  it('should preserve nested suppression until the outer operation completes', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await withStdoutLogsSuppressed(async () => {
      info('outer-before');
      await withStdoutLogsSuppressed(async () => {
        info('inner');
      });
      info('outer-after');
    });
    info('visible-after-outer');

    expect(logSpy).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith('visible-after-outer');
  });

  it('should return the operation result and restore stdout after normal completion', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await withStdoutLogsSuppressed(async () => {
      info('hidden');
      return 42;
    });
    info('visible');

    expect(result).toBe(42);
    expect(logSpy).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith('visible');
  });

  it('should propagate synchronous errors and restore stdout', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      withStdoutLogsSuppressed(() => {
        info('hidden');
        throw new Error('synchronous failure');
      })
    ).rejects.toThrow('synchronous failure');
    info('visible');

    expect(logSpy).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith('visible');
  });

  it('should propagate asynchronous rejections and restore stdout', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      withStdoutLogsSuppressed(async () => {
        info('hidden');
        throw new Error('asynchronous failure');
      })
    ).rejects.toThrow('asynchronous failure');
    info('visible');

    expect(logSpy).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith('visible');
  });

  it('should allow an unrelated concurrent task to write stdout', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let releaseSuppressedTask: () => void = () => {};
    let reportSuppressedTaskStarted: () => void = () => {};
    const suppressedTaskGate = new Promise<void>((resolve) => {
      releaseSuppressedTask = resolve;
    });
    const suppressedTaskStarted = new Promise<void>((resolve) => {
      reportSuppressedTaskStarted = resolve;
    });

    const suppressedTask = withStdoutLogsSuppressed(async () => {
      info('hidden-before-wait');
      reportSuppressedTaskStarted();
      await suppressedTaskGate;
      info('hidden-after-wait');
    });

    await suppressedTaskStarted;
    info('visible-concurrent-task');
    releaseSuppressedTask();
    await suppressedTask;

    expect(logSpy).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith('visible-concurrent-task');
  });

  it('should keep asynchronous descendants in the suppressed context', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let descendant: Promise<void> | undefined;

    await withStdoutLogsSuppressed(async () => {
      descendant = new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      }).then(() => {
        info('hidden-descendant');
      });
    });
    await descendant;
    info('visible-parent-context');

    expect(logSpy).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith('visible-parent-context');
  });

  it('should leave direct JSON stdout visible inside a suppressed context', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const output = JSON.stringify({ status: 'ok' });

    await withStdoutLogsSuppressed(async () => {
      info('hidden');
      console.log(output);
    });

    expect(logSpy).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith(output);
  });

  it('should not change the configured log level or verbose state', async () => {
    setLogLevel('verbose');

    await withStdoutLogsSuppressed(async () => {
      expect(getLogLevel()).toBe('verbose');
      expect(isVerbose()).toBe(true);
    });

    expect(getLogLevel()).toBe('verbose');
    expect(isVerbose()).toBe(true);
  });
});
