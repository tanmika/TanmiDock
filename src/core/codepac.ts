/**
 * codepac 命令封装
 * 提供对 codepac CLI 工具的调用接口
 */
import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { spawn } from 'child_process';
import {
  getBaseKeyForCodepac,
} from './platform.js';
import type { ProxyConfig } from '../types/index.js';
import {
  isCodepacInstalled as inspectCodepacInstalled,
  checkCodepacEnvironment as inspectCodepacEnvironment,
} from './download/codepac-environment.js';
import { setProxyConfig as setProxyEnvironmentConfig, getProxyEnvironmentSnapshot } from './download/proxy-environment.js';
import {
  analyzeDownloadedArtifact,
} from './download/downloaded-artifact-analyzer.js';
import {
  getVersion,
  install,
  installSingle,
  update,
} from './download/codepac-client.js';
import { tryDownloadWithGit, generateTempDirName } from './download/git-lightweight-downloader.js';
import type {
  InstallOptions,
  InstallSingleOptions,
  UpdateOptions,
} from './download/codepac-client.js';

export { getVersion, install, installSingle, update };
export type { InstallOptions, InstallSingleOptions, UpdateOptions };


/**
 * 设置代理配置（由外部调用）
 */
export function setProxyConfig(proxy: ProxyConfig | undefined): void {
  setProxyEnvironmentConfig(proxy);
}

/**
 * 获取带代理配置的环境变量
 */
function getEnvWithProxy(): NodeJS.ProcessEnv {
  return getProxyEnvironmentSnapshot();
}

/**
 * codepac 命令名称
 */
const CODEPAC_CMD = 'codepac';

interface CommandResult { stdout: string; stderr: string; }

interface CommandRunOptions {
  env?: NodeJS.ProcessEnv;
  onProgress?: (msg: string) => void;
  onHeartbeat?: (msg: string) => void;
  forwardStdout?: boolean;
}

export interface CommandProbeResult {
  ok: boolean;
  command: string;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface CodepacEnvironmentCheck {
  ok: boolean;
  codepacCommand: {
    ok: boolean;
    command: string;
    path?: string;
    message: string;
    error?: string;
  };
  git: {
    ok: boolean;
    command: string;
    minimumVersion: string;
    version?: string;
    raw?: string;
    message: string;
    error?: string;
  };
  gitLfs: {
    ok: boolean;
    commands: {
      gitLfsVersion: CommandProbeResult;
      gitLfsSubcommand: CommandProbeResult;
    };
    message: string;
  };
  codepacVersion: {
    ok: boolean;
    command: string;
    version?: string;
    raw?: string;
    message: string;
    error?: string;
  };
}

/**
 * 检查 codepac 是否已安装
 */
export async function isCodepacInstalled(): Promise<boolean> {
  return inspectCodepacInstalled();
}

export async function checkCodepacEnvironment(): Promise<CodepacEnvironmentCheck> {
  return inspectCodepacEnvironment();
}


// ============ downloadToTemp 接口定义 ============

/**
 * 下载选项
 */
export interface DownloadOptions {
  /** 库的 Git URL */
  url: string;
  /** commit hash */
  commit: string;
  /** 分支名 */
  branch: string;
  /** 库名称 */
  libName: string;
  /** 平台 CLI keys: ["mac", "android"] */
  platforms: string[];
  /** sparse checkout 配置 */
  sparse?: object | string;
  /** codepac 变量定义（用于解析 sparse 中的变量引用） */
  vars?: Record<string, string>;
  /** 是否使用 Git 非完整拉取以降低下载空间消耗，默认开启 */
  useGitLightweightDownload?: boolean;
  /** 进度回调 */
  onProgress?: (msg: string) => void;
  /** 长时间静默时的保活回调 */
  onHeartbeat?: (msg: string) => void;
  /** 临时目录创建后回调（用于启动进度监控） */
  onTempDirCreated?: (tempDir: string, libDir: string) => void;
}

/**
 * 下载结果
 */
export interface DownloadResult {
  /** 临时目录根路径 */
  tempDir: string;
  /** 库目录: tempDir/libName */
  libDir: string;
  /** codepac 实际下载到的全部平台目录（清理前） */
  allPlatformDirs: string[];
  /** 实际保留的平台目录名（满足请求的平台承载目录） */
  platformDirs: string[];
  /** 共享文件列表 */
  sharedFiles: string[];
  /** 被清理的平台目录名（codepac 下载了但用户未请求的） */
  cleanedPlatforms: string[];
}

/**
 * 下载库到临时目录
 *
 * @param options 下载选项
 * @returns 下载结果，包含临时目录路径、平台目录和共享文件列表
 * @throws 如果下载失败，会清理临时目录后抛出错误
 *
 * @deprecated installSingle 已被本函数替代
 */
export async function downloadToTemp(options: DownloadOptions): Promise<DownloadResult> {
  const {
    url,
    commit,
    branch,
    libName,
    platforms,
    sparse,
    vars,
    useGitLightweightDownload = true,
    onProgress,
    onHeartbeat,
    onTempDirCreated,
  } = options;

  // 创建唯一临时目录
  const tempDirName = generateTempDirName();
  const tempDir = path.join(os.tmpdir(), tempDirName);
  const libDir = path.join(tempDir, libName);

  // 生成临时配置文件路径
  const configPath = path.join(tempDir, 'codepac-dep.json');

  try {
    // 创建临时目录
    await fs.mkdir(tempDir, { recursive: true });

    // 通知调用方临时目录已创建（用于启动进度监控）
    onTempDirCreated?.(tempDir, libDir);

    // 生成临时 codepac 配置文件（包含变量定义以支持 sparse 变量引用）
    const tempConfig: Record<string, unknown> = {
      version: '1.0.0',
      repos: {
        common: [
          {
            url,
            commit,
            branch,
            dir: libName,
            ...(sparse && { sparse }),
          },
        ],
      },
    };

    // 如果有变量定义，添加到配置中
    if (vars && Object.keys(vars).length > 0) {
      tempConfig.vars = vars;
    }

    await fs.writeFile(configPath, JSON.stringify(tempConfig, null, 2), 'utf-8');

    const gitDownloaded = useGitLightweightDownload
      ? await tryDownloadWithGit(options, tempDir, libDir).catch(async (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        onProgress?.(`Git 轻量下载失败，切换 codepac 下载: ${message}`);
        try {
          await fs.rm(libDir, { recursive: true, force: true });
        } catch (cleanupError) {
          const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          onProgress?.(`Git 轻量下载回退停止: 半成品清理失败: ${cleanupMessage}`);
          throw new Error(`Git 轻量下载失败: ${message}; 半成品清理失败: ${cleanupMessage}`);
        }
        return false;
      })
      : false;

    if (!gitDownloaded) {
      // 检查 codepac 是否安装
      if (!(await isCodepacInstalled())) {
        throw new Error('codepac 未安装，请先安装 codepac 工具');
      }

      // 构建 codepac 命令参数
      // 关键: codepac -p 需要基础 CLI key (mac/ios/android)
      // 无论用户请求 macOS 还是 macOS-asan，都传 mac 给 codepac
      // codepac 会下载所有变体，之后我们做清理
      const baseKeys = [...new Set(platforms.map(getBaseKeyForCodepac))];
      const args = ['install', '-cf', configPath, '-td', tempDir, '-p', ...baseKeys];

      // 调用 codepac
      await spawnCodepac(args, tempDir, onProgress, onHeartbeat);
    }

    return analyzeDownloadedArtifact({ tempDir, libDir, platforms, sparse, vars });
  } catch (error) {
    // 清理临时目录
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // 忽略清理错误
    }

    // 重新抛出原始错误
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`下载库失败: ${message}`);
  }
}

function spawnCodepac(
  args: string[],
  cwd: string,
  onProgress?: (msg: string) => void,
  onHeartbeat?: (msg: string) => void
): Promise<void> {
  return spawnCommand(CODEPAC_CMD, args, cwd, {
    onProgress,
    onHeartbeat,
    env: getEnvWithProxy(),
  }).then(() => undefined);
}

function spawnCommand(
  command: string,
  args: string[],
  cwd: string,
  options: CommandRunOptions = {}
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      cwd,
      stdio: 'pipe',
      env: options.env ?? getEnvWithProxy(),
    });

    if (!proc) {
      reject(new Error(`无法执行 ${command} 命令`));
      return;
    }

    let stdout = '';
    let stderr = '';
    const heartbeatIntervalMs = 10000;
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;

    const clearHeartbeat = (): void => {
      if (heartbeatTimer) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const resetHeartbeat = (): void => {
      if (!options.onHeartbeat) return;
      clearHeartbeat();
      heartbeatTimer = setTimeout(() => {
        options.onHeartbeat?.('仍在处理中，可能在同步大文件，期间无新日志');
        resetHeartbeat();
      }, heartbeatIntervalMs);
    };

    resetHeartbeat();

    if (proc.stdout) {
      proc.stdout.on('data', (data: Buffer) => {
        resetHeartbeat();
        const chunk = data.toString();
        stdout += chunk;
        const message = chunk.trim();
        if (message && options.onProgress && options.forwardStdout !== false) {
          options.onProgress(message);
        }
      });
    }

    if (proc.stderr) {
      proc.stderr.on('data', (data: Buffer) => {
        resetHeartbeat();
        stderr += data.toString();
      });
    }

    proc.on('error', (err) => {
      clearHeartbeat();
      reject(new Error(`无法执行 ${command} 命令: ${err.message}`));
    });

    proc.on('close', (code) => {
      clearHeartbeat();
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const errorMsg = stderr.trim() || `${command} 命令执行失败，退出码: ${code}`;
        reject(new Error(errorMsg));
      }
    });
  });
}

export default {
  isCodepacInstalled,
  checkCodepacEnvironment,
  getVersion,
  install,
  installSingle,
  update,
  downloadToTemp,
};
