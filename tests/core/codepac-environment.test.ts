import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkCodepacEnvironment, isCodepacInstalled } from '../../src/core/download/codepac-environment.js';
import { processRunner, type ProcessRequest, type ProcessResult } from '../../src/core/download/process-runner.js';
import * as logger from '../../src/utils/logger.js';

function resultFor(request: ProcessRequest, overrides: Partial<ProcessResult> = {}): ProcessResult {
  return {
    started: true,
    exitCode: 0,
    signal: null,
    durationMs: 1,
    stdoutTail: request.command === 'command -v codepac' ? '/usr/local/bin/codepac\n' :
      request.command === 'git --version' ? 'git version 2.40.0\n' :
        request.command.includes('lfs') ? 'git-lfs/3.4.0\n' : 'Version 2.0.56\n',
    stderrTail: '',
    ...overrides,
  };
}

describe('CodePac environment inspector', () => {
  afterEach(() => vi.restoreAllMocks());

  it('distinguishes command presence from CodePac version execution', async () => {
    const run = vi.spyOn(processRunner, 'run').mockImplementation(async (request) => {
      if (request.command === 'command -v codepac') return resultFor(request);
      if (request.command === 'codepac --version') return resultFor(request, { exitCode: 1, stderrTail: 'Git LFS unavailable' });
      return resultFor(request);
    });

    await expect(isCodepacInstalled()).resolves.toBe(true);
    const environment = await checkCodepacEnvironment();
    expect(environment.codepacCommand.ok).toBe(true);
    expect(environment.codepacVersion.ok).toBe(false);
    expect(run).toHaveBeenCalled();
  });

  it('reports Git and Git LFS failures independently', async () => {
    vi.spyOn(processRunner, 'run').mockImplementation(async (request) => {
      if (request.command === 'git --version') return resultFor(request, { stdoutTail: 'git version 2.21.0\n' });
      if (request.command === 'git-lfs --version') return resultFor(request, { exitCode: 1, stderrTail: 'not found' });
      if (request.command === 'git lfs --version') return resultFor(request, { exitCode: 1, stderrTail: 'not found' });
      return resultFor(request);
    });

    const environment = await checkCodepacEnvironment();
    expect(environment.ok).toBe(false);
    expect(environment.git.ok).toBe(false);
    expect(environment.gitLfs.ok).toBe(false);
    expect(environment.codepacCommand.ok).toBe(true);
  });

  it('redacts installation probe errors before logging', async () => {
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    vi.spyOn(processRunner, 'run').mockResolvedValue(resultFor(
      { command: 'command -v codepac', args: [], cwd: process.cwd(), mode: 'shell-probe' },
      { exitCode: 1, stderrTail: 'ssh://user:secret@example.invalid/repo.git' }
    ));

    await expect(isCodepacInstalled()).resolves.toBe(false);
    const output = debug.mock.calls.flat().join('\n');
    expect(output).not.toContain('user:secret');
    debug.mockRestore();
  });
});
