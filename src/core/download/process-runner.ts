import { exec, execFile, spawn } from 'child_process';
import { promisify } from 'util';
import * as logger from '../../utils/logger.js';
import { getProxyEnvironmentSnapshot, isProxyConfigured } from './proxy-environment.js';
import { DEFAULT_DOWNLOAD_TIMEOUT_MINUTES } from '../../types/index.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const OUTPUT_TAIL_LIMIT = 64 * 1024;
const HEARTBEAT_INTERVAL_MS = 10_000;
const TERMINATION_GRACE_INTERVAL_MS = 2_000;
const SHUTDOWN_WAIT_TIMEOUT_MS = 5_000;
/**
 * Git 和 CodePac 下载命令共享的总时限，避免外部传输异常造成无限等待。
 * 与代理配置相同，按命令进程生效：link 加载配置后通过 setDownloadTimeoutMinutes 设置，
 * 下载调用在启动外部命令时读取当前值。undefined 表示不限时。
 */
let downloadProcessTimeoutMs: number | undefined = DEFAULT_DOWNLOAD_TIMEOUT_MINUTES * 60_000;

/**
 * 设置下载命令时限。
 * @param minutes 时限分钟数；0 表示不限时，由配置项 downloadTimeout 提供
 */
export function setDownloadTimeoutMinutes(minutes: number): void {
  downloadProcessTimeoutMs = minutes > 0 ? minutes * 60_000 : undefined;
}

/** 返回当前下载命令时限（毫秒）；undefined 表示不限时。 */
export function getDownloadProcessTimeoutMs(): number | undefined {
  return downloadProcessTimeoutMs;
}

/** 生成下载超时说明并附带调整时限的配置命令，供 Git 与 CodePac 错误信息共用。 */
export function describeDownloadTimeout(timeoutMs: number | undefined): string {
  return `下载超时：执行超过时限 ${Math.round((timeoutMs ?? 0) / 60_000)} 分钟（${timeoutMs}ms），` +
    '可通过 td config set downloadTimeout <分钟数|unlimited> 调整';
}

export interface ProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  mode: 'argv' | 'shell-probe';
  stdio?: 'pipe' | 'ignore';
  /** 外部下载命令的总执行时限；未设置时表示由调用方决定。 */
  timeoutMs?: number;
  onProgress?: (message: string) => void;
  onHeartbeat?: (message: string) => void;
  onStdoutLine?: (line: string) => void;
  /** 保留二进制分隔输出，例如 `git ls-files -z`；回调异常不会改变命令结果。 */
  onStdoutChunk?: (chunk: string) => void;
}

export interface ProcessResult {
  started: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
  timedOut?: boolean;
  startError?: Error;
}

interface ActiveProcess {
  pid: number | undefined;
  stop: (signal: NodeJS.Signals) => void;
  completion: Promise<void>;
}

export class ProcessExecutionError extends Error {
  constructor(message: string, public readonly result: ProcessResult) {
    super(message);
    this.name = 'ProcessExecutionError';
  }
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
  private readonly activeProcesses = new Set<ActiveProcess>();

  /** 主进程退出前终止所有外部命令，防止 detached 子进程继续修改临时目录或 Store。 */
  async shutdown(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    const active = [...this.activeProcesses];
    if (active.length === 0) return;
    logger.warn(`[process-runner] 收到主进程终止请求: signal=${signal}, active=${active.length}`);
    for (const process of active) process.stop(signal);
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(active.map((process) => process.completion)),
      new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(() => {
          const remaining = [...this.activeProcesses].map((process) => process.pid ?? 'unknown');
          logger.error(`[process-runner] 主进程终止清理达到等待上限: timeoutMs=${SHUTDOWN_WAIT_TIMEOUT_MS}, remainingPids=${remaining.join(',') || 'none'}`);
          resolve();
        }, SHUTDOWN_WAIT_TIMEOUT_MS);
      }),
    ]);
    if (timeoutHandle) clearTimeout(timeoutHandle);
    logger.debug(`[process-runner] 主进程终止清理完成: signal=${signal}, active=${this.activeProcesses.size}`);
  }

  async run(request: ProcessRequest): Promise<ProcessResult> {
    const label = commandLabel(request);
    const env = getProxyEnvironmentSnapshot(request.env);
    logger.debug(`[process-runner] 开始: mode=${request.mode}, command="${label}", cwd="${request.cwd}", proxy=${isProxyConfigured()}, timeoutMs=${request.timeoutMs ?? 'none'}`);

    const result = request.mode === 'shell-probe'
      ? await this.runShell(request, env)
      : await this.runArgv(request, env, label);
    logger.debug(`[process-runner] 结束: command="${label}", started=${result.started}, exitCode=${result.exitCode ?? 'null'}, signal=${result.signal ?? 'null'}, timedOut=${result.timedOut ?? false}, durationMs=${result.durationMs}, stderr="${summarize(result.stderrTail)}", error="${sanitizeProcessLogText(result.startError?.message ?? '')}"`);
    return result;
  }

  private async runShell(request: ProcessRequest, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
    const startedAt = Date.now();
    try {
      const output = await execAsync(request.command, {
        cwd: request.cwd,
        env,
        encoding: 'utf8',
        ...(request.timeoutMs ? { timeout: request.timeoutMs, killSignal: 'SIGTERM' as const } : {}),
      });
      const value = output as unknown as { stdout?: unknown; stderr?: unknown } | string;
      const stdout = typeof value === 'string' ? value : typeof value.stdout === 'string' ? value.stdout : '';
      const stderr = typeof value === 'string' ? '' : typeof value.stderr === 'string' ? value.stderr : '';
      this.emitOutput(request, stdout);
      return { started: true, exitCode: 0, signal: null, durationMs: Date.now() - startedAt, stdoutTail: stdout.slice(-OUTPUT_TAIL_LIMIT), stderrTail: stderr.slice(-OUTPUT_TAIL_LIMIT), timedOut: false };
    } catch (error) {
      const value = error as Error & { stdout?: unknown; stderr?: unknown; code?: unknown; signal?: NodeJS.Signals; killed?: boolean };
      const stdout = typeof value.stdout === 'string' ? value.stdout : '';
      const stderr = typeof value.stderr === 'string' ? value.stderr : '';
      this.emitOutput(request, stdout);
      const timedOut = Boolean(request.timeoutMs && (value.killed || value.signal === 'SIGTERM') && Date.now() - startedAt >= request.timeoutMs);
      return { started: true, exitCode: typeof value.code === 'number' ? value.code : 1, signal: value.signal ?? null, durationMs: Date.now() - startedAt, stdoutTail: stdout.slice(-OUTPUT_TAIL_LIMIT), stderrTail: stderr.slice(-OUTPUT_TAIL_LIMIT), timedOut, startError: value.code === 'ENOENT' ? value : undefined };
    }
  }

  private runArgv(request: ProcessRequest, env: NodeJS.ProcessEnv, label: string): Promise<ProcessResult> {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let stdoutTail = '';
      let stderrTail = '';
      let stdoutLineBuffer = '';
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let terminationRequested = false;
      let terminationReason: 'timeout' | 'shutdown' | undefined;
      let settled = false;
      let proc: ReturnType<typeof spawn>;
      let resolveCompletion: () => void = () => undefined;
      let requestTermination: (reason: 'timeout' | 'shutdown', signal?: NodeJS.Signals) => void = () => undefined;
      const completion = new Promise<void>((resolve) => { resolveCompletion = resolve; });
      const activeProcess: ActiveProcess = {
        pid: undefined,
        stop: (signal) => requestTermination('shutdown', signal),
        completion,
      };
      this.activeProcesses.add(activeProcess);
      try {
        proc = spawn(request.command, request.args, {
          cwd: request.cwd,
          env,
          stdio: request.stdio ?? 'pipe',
          detached: process.platform !== 'win32',
        });
        activeProcess.pid = proc.pid;
      } catch (error) {
        this.activeProcesses.delete(activeProcess);
        resolveCompletion();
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
      const terminateProcessTree = (signal: NodeJS.Signals): void => {
        if (!proc.pid) return;
        try {
          if (process.platform !== 'win32') {
            process.kill(-proc.pid, signal);
          } else {
            proc.kill(signal);
            if (signal === 'SIGKILL') {
              void execFileAsync('taskkill', ['/pid', String(proc.pid), '/T', '/F']).catch(() => undefined);
            }
          }
        } catch (error) {
          logger.debug(`[process-runner] 终止子进程失败: command="${label}", pid=${proc.pid}, signal=${signal}, message="${sanitizeProcessLogText(error instanceof Error ? error.message : String(error))}"`);
          try { proc.kill(signal); } catch { /* 进程可能已退出 */ }
        }
      };
      requestTermination = (reason: 'timeout' | 'shutdown', signal: NodeJS.Signals = 'SIGTERM'): void => {
        if (settled || terminationRequested) return;
        terminationRequested = true;
        terminationReason = reason;
        timedOut = reason === 'timeout';
        if (reason === 'timeout') {
          logger.warn(`[process-runner] 外部命令超时，开始终止进程树: command="${label}", timeoutMs=${request.timeoutMs}, pid=${proc.pid ?? 'unknown'}`);
          invokeCallback(() => request.onProgress?.(`外部命令超过 ${request.timeoutMs}ms 未完成，正在终止当前命令`), '超时通知');
        } else {
          logger.warn(`[process-runner] 主进程中断，开始终止进程树: command="${label}", signal=${signal}, pid=${proc.pid ?? 'unknown'}`);
        }
        terminateProcessTree(signal);
        forceKillTimer = setTimeout(() => {
          if (!settled) {
            logger.warn(`[process-runner] 终止宽限期结束，强制结束进程树: command="${label}", pid=${proc.pid ?? 'unknown'}`);
            terminateProcessTree('SIGKILL');
          }
        }, TERMINATION_GRACE_INTERVAL_MS);
      };
      const finish = (result: Omit<ProcessResult, 'durationMs' | 'stdoutTail' | 'stderrTail' | 'timedOut'>): void => {
        if (settled) return;
        settled = true;
        emitStdoutLines(true);
        if (heartbeat) clearTimeout(heartbeat);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        this.activeProcesses.delete(activeProcess);
        resolveCompletion();
        logger.debug(`[process-runner] 进程结果已确定: command="${label}", terminationReason=${terminationReason ?? 'none'}`);
        resolve({ ...result, timedOut, durationMs: Date.now() - startedAt, stdoutTail, stderrTail });
      };
      try {
        const timeoutMs = typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
          ? request.timeoutMs
          : undefined;
        if (timeoutMs !== undefined) timeoutTimer = setTimeout(() => requestTermination('timeout'), timeoutMs);
        resetHeartbeat();
        proc.stdout?.on('data', (data: Buffer) => {
          resetHeartbeat();
          const chunk = data.toString();
          stdoutTail = tailAppend(stdoutTail, chunk);
          invokeCallback(() => request.onStdoutChunk?.(chunk), '标准输出数据块');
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
    if (stdout) invokeCallback(() => request.onStdoutChunk?.(stdout), '标准输出数据块');
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) invokeCallback(() => request.onStdoutLine?.(line), '标准输出逐行');
  }
}

export const processRunner = new ProcessRunner();
