import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { describeDownloadTimeout, getDownloadProcessTimeoutMs, processRunner, sanitizeProcessLogText } from './process-runner.js';
import { isCodepacInstalled } from './codepac-environment.js';
import * as logger from '../../utils/logger.js';

const CODEPAC_CMD = 'codepac';
let temporaryConfigSequence = 0;

export interface InstallOptions {
  configPath: string;
  targetDir: string;
  platform?: string | string[];
  onProgress?: (message: string) => void;
  onHeartbeat?: (message: string) => void;
  silent?: boolean;
  fullGit?: boolean;
  unshallow?: boolean;
  disableSparse?: boolean;
}

export interface InstallSingleOptions {
  url: string;
  commit: string;
  branch: string;
  targetDir: string;
  platform?: string;
  sparse?: object | string;
  onProgress?: (message: string) => void;
  onHeartbeat?: (message: string) => void;
  silent?: boolean;
}

export interface UpdateOptions {
  configPath: string;
  targetDir: string;
  libName?: string;
  onProgress?: (message: string) => void;
}

interface CodepacCommandOptions {
  args: string[];
  cwd: string;
  onProgress?: (message: string) => void;
  onHeartbeat?: (message: string) => void;
  silent?: boolean;
  failurePrefix: string;
}

async function runCodepacCommand(options: CodepacCommandOptions): Promise<void> {
  const timeoutMs = getDownloadProcessTimeoutMs();
  const result = await processRunner.run({
    command: CODEPAC_CMD,
    args: options.args,
    cwd: options.cwd,
    mode: 'argv',
    stdio: options.silent ? 'ignore' : 'pipe',
    timeoutMs,
    onProgress: options.silent ? undefined : options.onProgress,
    onHeartbeat: options.onHeartbeat,
  });

  logger.debug(
    `[codepac-client] 命令完成: cwd=${options.cwd}, args=${sanitizeProcessLogText(options.args.join(' '))}, ` +
      `started=${result.started}, exitCode=${result.exitCode ?? 'null'}, signal=${result.signal ?? 'null'}, ` +
      `timedOut=${result.timedOut ?? false}, durationMs=${result.durationMs}`
  );

  if (!result.started) {
    const message = result.startError?.message ?? '未知启动错误';
    throw new Error(`无法执行 codepac 命令: ${message}`);
  }
  if (result.timedOut || result.exitCode !== 0 || result.signal) {
    const detail = result.stderrTail.trim()
      || (result.timedOut ? describeDownloadTimeout(timeoutMs) : result.signal ? `终止信号: ${result.signal}` : `退出码: ${result.exitCode ?? 'null'}`);
    throw new Error(`${options.failurePrefix}: ${sanitizeProcessLogText(detail)}`);
  }
}

async function ensureCodepacInstalled(): Promise<void> {
  if (!(await isCodepacInstalled())) {
    throw new Error('codepac 未安装，请先安装 codepac 工具');
  }
}

export async function getVersion(): Promise<string | null> {
  const result = await processRunner.run({
    command: CODEPAC_CMD,
    args: ['--version'],
    cwd: process.cwd(),
    mode: 'argv',
  });
  if (!result.started || result.exitCode !== 0 || result.signal) return null;
  return result.stdoutTail.trim() || null;
}

export async function install(options: InstallOptions): Promise<void> {
  await ensureCodepacInstalled();
  const configDir = path.dirname(options.configPath);
  const configFileName = path.basename(options.configPath);
  const args = [
    'install',
    '--configdir', configDir,
    '--configfile', configFileName,
    '--targetdir', options.targetDir,
  ];
  if (options.platform && (!Array.isArray(options.platform) || options.platform.length > 0)) args.push('-p', ...(Array.isArray(options.platform) ? options.platform : [options.platform]));
  if (options.fullGit) args.push('--fullgit');
  if (options.unshallow) args.push('--unshallow');
  if (options.disableSparse) args.push('--disable_sparse');

  await runCodepacCommand({
    args,
    cwd: configDir,
    onProgress: options.onProgress,
    onHeartbeat: options.onHeartbeat,
    silent: options.silent,
    failurePrefix: 'codepac 命令执行失败',
  });
}

export async function installSingle(options: InstallSingleOptions): Promise<void> {
  await ensureCodepacInstalled();
  const sequence = temporaryConfigSequence++;
  const uniqueId = `${Date.now()}${String(sequence).padStart(6, '0')}`;
  const tempConfigPath = path.join(os.tmpdir(), `codepac-temp-${uniqueId}.json`);
  const tempConfig = {
    version: '1.0.0',
    repos: {
      common: [{
        url: options.url,
        commit: options.commit,
        branch: options.branch,
        dir: path.basename(options.targetDir),
        ...(options.sparse ? { sparse: options.sparse } : {}),
      }],
    },
  };

  try {
    await fs.writeFile(tempConfigPath, JSON.stringify(tempConfig, null, 2), { encoding: 'utf-8', flag: 'wx' });
    await install({
      configPath: tempConfigPath,
      targetDir: path.dirname(options.targetDir),
      platform: options.platform,
      onProgress: options.onProgress,
      onHeartbeat: options.onHeartbeat,
      silent: options.silent,
    });
  } finally {
    try {
      await fs.unlink(tempConfigPath);
    } catch (error) {
      logger.debug(`[codepac-client] 临时配置清理失败: path=${tempConfigPath}, message=${sanitizeProcessLogText(error instanceof Error ? error.message : String(error))}`);
    }
  }
}

export async function update(options: UpdateOptions): Promise<void> {
  await ensureCodepacInstalled();
  const configDir = path.dirname(options.configPath);
  const configFileName = path.basename(options.configPath);
  const args = ['update'];
  if (options.libName) args.push(options.libName);
  args.push('--configdir', configDir, '--configfile', configFileName, '--targetdir', options.targetDir);

  await runCodepacCommand({
    args,
    cwd: configDir,
    onProgress: options.onProgress,
    failurePrefix: 'codepac update 命令执行失败',
  });
}
