import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as logger from '../../utils/logger.js';
import { getBaseKeyForCodepac } from '../platform.js';
import { analyzeDownloadedArtifact } from './downloaded-artifact-analyzer.js';
import { tryDownloadWithGit, generateTempDirName } from './git-lightweight-downloader.js';
import { install } from './codepac-client.js';
import { ProcessExecutionError } from './process-runner.js';
import { normalizeRepositoryMetadata } from '../repository-url.js';

export interface DependencyDownloadOptions {
  url: string;
  commit: string;
  branch: string;
  libName: string;
  platforms: string[];
  sparse?: object | string;
  excludeDeleteDirs?: string[];
  vars?: Record<string, string>;
  useGitLightweightDownload?: boolean;
  fullGit?: boolean;
  unshallow?: boolean;
  disableSparse?: boolean;
  onProgress?: (msg: string) => void;
  onHeartbeat?: (msg: string) => void;
  onTempDirCreated?: (tempDir: string, libDir: string) => void;
}

export interface DependencyDownloadResult {
  tempDir: string;
  libDir: string;
  allPlatformDirs: string[];
  platformDirs: string[];
  sharedFiles: string[];
  cleanedPlatforms: string[];
}

export type DownloadFailureCleanup =
  | { status: 'not-created' }
  | { status: 'completed'; tempDir: string }
  | { status: 'failed'; tempDir: string; error: unknown };

export class DependencyDownloadError extends Error {
  readonly stage: 'prepare' | 'git' | 'fallback-cleanup' | 'codepac' | 'artifact' | 'final-cleanup';
  readonly backend: 'none' | 'git' | 'codepac';
  readonly primaryError: unknown;
  readonly attempts: Array<{ backend: 'git' | 'codepac'; stage: string; error: unknown }>;
  readonly cleanup: DownloadFailureCleanup;
  readonly cleanupAttempts: DownloadFailureCleanup[];

  constructor(message: string, options: {
    stage: DependencyDownloadError['stage'];
    backend: DependencyDownloadError['backend'];
    primaryError: unknown;
    attempts?: DependencyDownloadError['attempts'];
    cleanup?: DownloadFailureCleanup;
    cleanupAttempts?: DownloadFailureCleanup[];
  }) {
    super(message);
    this.name = 'DependencyDownloadError';
    this.stage = options.stage;
    this.backend = options.backend;
    this.primaryError = options.primaryError;
    this.attempts = options.attempts ?? [];
    this.cleanup = options.cleanup ?? { status: 'not-created' };
    this.cleanupAttempts = options.cleanupAttempts ?? (this.cleanup.status === 'failed' ? [this.cleanup] : []);
  }
}

/**
 * 本进程创建过的下载临时目录。正常流程由下载失败处理或导入后的清理删除；
 * 进程收到 SIGINT/SIGTERM 时 process.exit 会跳过这些清理，由入口在退出前调用
 * cleanupActiveDownloadTempDirs 删除，避免在系统临时目录残留半成品。
 */
const activeDownloadTempDirs = new Set<string>();

/** 删除本进程创建的全部下载临时目录。调用方必须先终止外部下载进程。 */
export async function cleanupActiveDownloadTempDirs(): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = [];
  const failed: string[] = [];
  for (const tempDir of [...activeDownloadTempDirs]) {
    const result = await removeDirectory(tempDir);
    if (result.status === 'completed') {
      activeDownloadTempDirs.delete(tempDir);
      removed.push(tempDir);
    } else {
      failed.push(tempDir);
    }
  }
  logger.debug(
    `[download-service] 退出前临时目录清理: removed=${removed.length}, failed=${failed.join(',') || 'none'}`
  );
  return { removed, failed };
}

function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function canFallbackAfterGitFailure(error: unknown): boolean {
  if (!(error instanceof ProcessExecutionError)) return true;
  // 用户中断代表主动停止当前命令；超时属于下载方式失败，允许切换一次 CodePac。
  return !error.result.signal;
}

function observe<T extends unknown[]>(label: string, callback: ((...args: T) => void) | undefined, ...args: T): void {
  if (!callback) return;
  try {
    callback(...args);
  } catch (error) {
    logger.debug(`[download-service] 观察回调异常: callback=${label}, message=${messageOf(error)}, action=continue`);
  }
}

async function removeDirectory(tempDir: string): Promise<DownloadFailureCleanup> {
  try {
    await fs.rm(tempDir, { recursive: true, force: true });
    return { status: 'completed', tempDir };
  } catch (error) {
    return { status: 'failed', tempDir, error };
  }
}

/** 唯一负责一次依赖下载的方式选择、切换、临时目录和失败原因链。 */
export async function downloadDependency(options: DependencyDownloadOptions): Promise<DependencyDownloadResult> {
  options = normalizeRepositoryMetadata(options, `download:${options.libName}@${options.commit}`);
  const tempDir = path.join(os.tmpdir(), generateTempDirName());
  activeDownloadTempDirs.add(tempDir);
  const libDir = path.join(tempDir, options.libName);
  const configPath = path.join(tempDir, 'codepac-dep.json');
  const behavior = {
    gitLightweightDownload: options.useGitLightweightDownload ?? true,
    fullGit: options.fullGit ?? false,
    unshallow: options.unshallow ?? false,
    disableSparse: options.disableSparse ?? false,
  };
  const attempts: DependencyDownloadError['attempts'] = [];
  let backend: DependencyDownloadError['backend'] = 'none';
  logger.debug(`[download-service] 开始: lib=${options.libName}, commit=${options.commit}, platforms=${options.platforms.join(',') || 'none'}, ` +
    `gitLightweight=${behavior.gitLightweightDownload}, fullGit=${behavior.fullGit}, unshallow=${behavior.unshallow}, disableSparse=${behavior.disableSparse}`);

  try {
    await fs.mkdir(tempDir, { recursive: true });
    observe('onTempDirCreated', options.onTempDirCreated, tempDir, libDir);
    const config: Record<string, unknown> = {
      version: '1.0.0',
      repos: { common: [{ url: options.url, commit: options.commit, branch: options.branch, dir: options.libName, ...(options.excludeDeleteDirs?.length ? { exclude_delete_dir: options.excludeDeleteDirs } : {}), ...(options.sparse && !behavior.disableSparse ? { sparse: options.sparse } : {}) }] },
      ...(options.vars && Object.keys(options.vars).length > 0 ? { vars: options.vars } : {}),
    };
    await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');

    const canUseGit = behavior.gitLightweightDownload && !behavior.fullGit && !behavior.unshallow && !behavior.disableSparse;
    let gitCompleted = false;
    if (canUseGit) {
      backend = 'git';
      try {
        gitCompleted = await tryDownloadWithGit({
          ...options,
          onProgress: (message) => observe('onProgress', options.onProgress, message),
          onHeartbeat: (message) => observe('onHeartbeat', options.onHeartbeat, message),
        }, tempDir, libDir);
      } catch (error) {
        attempts.push({ backend: 'git', stage: 'git', error });
        if (!canFallbackAfterGitFailure(error)) {
          logger.warn(
            `[download-service] Git 下载被用户信号中断，停止 CodePac 回退: ` +
              `lib=${options.libName}, commit=${options.commit}, ` +
              `signal=${error instanceof ProcessExecutionError ? error.result.signal ?? 'unknown' : 'unknown'}, ` +
              'action=stop-after-user-interrupt'
          );
          throw new DependencyDownloadError(
            `Git 轻量下载被中断，不切换 CodePac: ${messageOf(error)}`,
            { stage: 'git', backend: 'git', primaryError: error, attempts }
          );
        }
        if (error instanceof ProcessExecutionError && error.result.timedOut) {
          logger.warn(
            `[download-service] Git 下载超时，清理后回退 CodePac: ` +
              `lib=${options.libName}, commit=${options.commit}, ` +
              `durationMs=${error.result.durationMs}, action=continue-codepac-after-timeout`
          );
        }
        observe('onProgress', options.onProgress, `Git 轻量下载失败，切换 codepac 下载: ${messageOf(error)}`);
        const cleanup = await removeDirectory(libDir);
        if (cleanup.status === 'failed') {
          const quarantinePath = `${libDir}.tanmi-dock-git-failed-${Date.now()}`;
          try {
            await fs.rename(libDir, quarantinePath);
            logger.warn(
              `[download-service] Git 半成品删除失败，已隔离后继续 CodePac: ` +
                `lib=${options.libName}, source=${libDir}, quarantine=${quarantinePath}, ` +
                `cleanupError=${messageOf(cleanup.error)}, action=continue-codepac`
            );
          } catch (quarantineError) {
            throw new DependencyDownloadError(
              `Git 轻量下载失败: ${messageOf(error)}; 半成品清理和隔离均失败: ${messageOf(quarantineError)}`,
              {
                stage: 'fallback-cleanup',
                backend: 'git',
                primaryError: error,
                attempts,
                cleanup,
              }
            );
          }
        } else {
          logger.debug(`[download-service] Git 半成品已清理，允许切换: lib=${options.libName}`);
        }
      }
    }
    if (!gitCompleted) {
      backend = 'codepac';
      try {
        const platforms = [...new Set(options.platforms.map(getBaseKeyForCodepac))];
        await install({
          configPath,
          targetDir: tempDir,
          platform: platforms,
          onProgress: (message) => observe('onProgress', options.onProgress, message),
          onHeartbeat: (message) => observe('onHeartbeat', options.onHeartbeat, message),
          fullGit: behavior.fullGit,
          unshallow: behavior.unshallow,
          disableSparse: behavior.disableSparse,
        });
      } catch (error) {
        attempts.push({ backend: 'codepac', stage: 'codepac', error });
        throw new DependencyDownloadError(`CodePac 下载失败: ${messageOf(error)}`, {
          stage: 'codepac', backend: 'codepac', primaryError: error, attempts,
        });
      }
    }

    try {
      const result = await analyzeDownloadedArtifact({ tempDir, libDir, platforms: options.platforms, sparse: behavior.disableSparse ? undefined : options.sparse, vars: options.vars });
      logger.debug(`[download-service] 完成: lib=${options.libName}, backend=${backend}, temp=${tempDir}, platforms=${result.platformDirs.join(',') || 'none'}, shared=${result.sharedFiles.length}`);
      return result;
    } catch (error) {
      throw new DependencyDownloadError(`下载产物分析失败: ${messageOf(error)}`, {
        stage: 'artifact', backend, primaryError: error, attempts,
      });
    }
  } catch (error) {
    const failure = error instanceof DependencyDownloadError ? error : new DependencyDownloadError(`下载库失败: ${messageOf(error)}`, {
      stage: 'prepare', backend, primaryError: error, attempts,
    });
    const cleanup = await removeDirectory(tempDir);
    const finalMessage = failure.message.startsWith('下载库失败') ? failure.message : `下载库失败: ${failure.message}`;
    const preservedCleanup = failure.cleanup.status === 'failed' ? failure.cleanup : cleanup;
    const cleanupAttempts = [
      ...failure.cleanupAttempts,
      ...(cleanup.status === 'failed' && !failure.cleanupAttempts.includes(cleanup) ? [cleanup] : []),
    ];
    const final = cleanup.status === 'failed'
      ? new DependencyDownloadError(`${finalMessage}; 最终清理失败: ${messageOf(cleanup.error)}`, { stage: 'final-cleanup', backend: failure.backend, primaryError: failure.primaryError, attempts: failure.attempts, cleanup, cleanupAttempts })
      : new DependencyDownloadError(finalMessage, { stage: failure.stage, backend: failure.backend, primaryError: failure.primaryError, attempts: failure.attempts, cleanup: preservedCleanup, cleanupAttempts });
    logger.warn(`[download-service] 失败: lib=${options.libName}, backend=${final.backend}, stage=${final.stage}, cleanup=${final.cleanup.status}, message=${final.message}`);
    throw final;
  }
}
