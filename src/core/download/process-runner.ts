import { exec, spawn } from 'child_process';
import { promisify } from 'util';
import * as logger from '../../utils/logger.js';
import { getProxyEnvironmentSnapshot, isProxyConfigured } from './proxy-environment.js';

const execAsync = promisify(exec);
const OUTPUT_TAIL_LIMIT = 64 * 1024;
const HEARTBEAT_INTERVAL_MS = 10_000;

export interface ProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  mode: 'argv' | 'shell-probe';
  stdio?: 'pipe' | 'ignore';
  onProgress?: (message: string) => void;
  onHeartbeat?: (message: string) => void;
  onStdoutLine?: (line: string) => void;
}

export interface ProcessResult {
  started: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
  startError?: Error;
}

function tailAppend(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= OUTPUT_TAIL_LIMIT ? combined : combined.slice(-OUTPUT_TAIL_LIMIT);
}

export function sanitizeProcessLogText(value: string): string {
  return value
    .replace(/[a-z][a-z\d+.-]*:\/\/[^\s]+/gi, '[url]')
    .replace(/(?:^|\s)(?:[^\s@/]+@)?[^\s/:]+:[^\s]+/g, (match) => {
      const prefix = match.startsWith(' ') ? ' ' : '';
      return `${prefix}[repository]`;
    })
    .replace(/(\b(?:password|passwd|token|secret|authorization|proxy-authorization|auth|proxy)\b)(?:\s*[=:]\s*|\s+)(?:bearer\s+)?[^\s,;]+/gi, '$1 [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function summarize(value: string): string {
  return sanitizeProcessLogText(value);
}

function commandLabel(request: ProcessRequest): string {
  let redactNext = false;
  const args = request.args.map((arg) => {
    if (redactNext) {
      redactNext = false;
      return '[redacted]';
    }
    if (/^--?(?:password|passwd|token|secret|authorization|auth|proxy)$/i.test(arg)) {
      redactNext = true;
      return arg;
    }
    return sanitizeProcessLogText(arg);
  }).join(' ');
    return sanitizeProcessLogText(`${request.command}${args ? ` ${args}` : ''}`);
}

function invokeCallback(callback: (() => void) | undefined, label: string): void {
  if (!callback) return;
  try {
    callback();
  } catch (error) {
    logger.debug(`[process-runner] ${label} 回调异常，已忽略: ${sanitizeProcessLogText(error instanceof Error ? error.message : String(error))}`);
  }
}

export class ProcessRunner {
  async run(request: ProcessRequest): Promise<ProcessResult> {
    const label = commandLabel(request);
    const env = getProxyEnvironmentSnapshot(request.env);
    logger.debug(`[process-runner] 开始: mode=${request.mode}, command="${label}", cwd="${request.cwd}", proxy=${isProxyConfigured()}`);

    const result = request.mode === 'shell-probe'
      ? await this.runShell(request, env)
      : await this.runArgv(request, env);
    logger.debug(`[process-runner] 结束: command="${label}", started=${result.started}, exitCode=${result.exitCode ?? 'null'}, signal=${result.signal ?? 'null'}, durationMs=${result.durationMs}, stderr="${summarize(result.stderrTail)}", error="${sanitizeProcessLogText(result.startError?.message ?? '')}"`);
    return result;
  }

  private async runShell(request: ProcessRequest, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
    const startedAt = Date.now();
    try {
      const output = await execAsync(request.command, { cwd: request.cwd, env, encoding: 'utf8' });
      const value = output as unknown as { stdout?: unknown; stderr?: unknown } | string;
      const stdout = typeof value === 'string' ? value : typeof value.stdout === 'string' ? value.stdout : '';
      const stderr = typeof value === 'string' ? '' : typeof value.stderr === 'string' ? value.stderr : '';
      this.emitOutput(request, stdout);
      return { started: true, exitCode: 0, signal: null, durationMs: Date.now() - startedAt, stdoutTail: stdout.slice(-OUTPUT_TAIL_LIMIT), stderrTail: stderr.slice(-OUTPUT_TAIL_LIMIT) };
    } catch (error) {
      const value = error as Error & { stdout?: unknown; stderr?: unknown; code?: unknown; signal?: NodeJS.Signals };
      const stdout = typeof value.stdout === 'string' ? value.stdout : '';
      const stderr = typeof value.stderr === 'string' ? value.stderr : '';
      this.emitOutput(request, stdout);
      return { started: true, exitCode: typeof value.code === 'number' ? value.code : 1, signal: value.signal ?? null, durationMs: Date.now() - startedAt, stdoutTail: stdout.slice(-OUTPUT_TAIL_LIMIT), stderrTail: stderr.slice(-OUTPUT_TAIL_LIMIT), startError: value.code === 'ENOENT' ? value : undefined };
    }
  }

  private runArgv(request: ProcessRequest, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let stdoutTail = '';
      let stderrTail = '';
      let stdoutLineBuffer = '';
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let proc: ReturnType<typeof spawn>;
      try {
        proc = spawn(request.command, request.args, { cwd: request.cwd, env, stdio: request.stdio ?? 'pipe' });
      } catch (error) {
        resolve({
          started: false,
          exitCode: null,
          signal: null,
          durationMs: Date.now() - startedAt,
          stdoutTail: '',
          stderrTail: '',
          startError: error instanceof Error ? error : new Error(String(error)),
        });
        return;
      }
      const emitStdoutLines = (flush: boolean): void => {
        const parts = stdoutLineBuffer.split(/\r?\n/);
        stdoutLineBuffer = flush ? '' : (parts.pop() ?? '');
        for (const line of parts) {
          if (line) invokeCallback(() => request.onStdoutLine?.(line), '标准输出逐行');
        }
        if (flush && stdoutLineBuffer) {
          invokeCallback(() => request.onStdoutLine?.(stdoutLineBuffer), '标准输出逐行');
          stdoutLineBuffer = '';
        }
      };
      const resetHeartbeat = (): void => {
        if (!request.onHeartbeat) return;
        if (heartbeat) clearTimeout(heartbeat);
        heartbeat = setTimeout(() => {
          invokeCallback(() => request.onHeartbeat?.('仍在处理中，可能在同步大文件，期间无新日志'), '保活');
          resetHeartbeat();
        }, HEARTBEAT_INTERVAL_MS);
      };
      const finish = (result: Omit<ProcessResult, 'durationMs' | 'stdoutTail' | 'stderrTail'>): void => {
        if (settled) return;
        settled = true;
        emitStdoutLines(true);
        if (heartbeat) clearTimeout(heartbeat);
        resolve({ ...result, durationMs: Date.now() - startedAt, stdoutTail, stderrTail });
      };
      try {
        resetHeartbeat();
        proc.stdout?.on('data', (data: Buffer) => {
          resetHeartbeat();
          const chunk = data.toString();
          stdoutTail = tailAppend(stdoutTail, chunk);
          if (chunk.trim()) invokeCallback(() => request.onProgress?.(chunk.trim()), '进度');
          stdoutLineBuffer += chunk;
          emitStdoutLines(false);
        });
        proc.stderr?.on('data', (data: Buffer) => { resetHeartbeat(); stderrTail = tailAppend(stderrTail, data.toString()); });
        proc.once('error', (error: Error & { code?: string }) => finish({ started: false, exitCode: null, signal: null, startError: error }));
        proc.once('close', (code: number | null, signal: NodeJS.Signals | null) => finish({ started: true, exitCode: code, signal }));
      } catch (error) {
        finish({ started: false, exitCode: null, signal: null, startError: error instanceof Error ? error : new Error(String(error)) });
      }
    });
  }

  private emitOutput(request: ProcessRequest, stdout: string): void {
    if (stdout.trim()) invokeCallback(() => request.onProgress?.(stdout.trim()), '进度');
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) invokeCallback(() => request.onStdoutLine?.(line), '标准输出逐行');
  }
}

export const processRunner = new ProcessRunner();
