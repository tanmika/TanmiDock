import fs from 'fs/promises';
import path from 'path';
import * as logger from '../../utils/logger.js';
import {
  collectRequestedPlatformTargets,
  getBaseKeyForCodepac,
  getRequestedPlatformTargets,
  isPlatformDir,
  normalizePlatformValue,
  platformValueToKey,
  resolveSparseConfig,
} from '../platform.js';
import { inspectDownloadedArtifact } from './downloaded-artifact-analyzer.js';
import { getProxyEnvironmentSnapshot } from './proxy-environment.js';
import { DOWNLOAD_PROCESS_TIMEOUT_MS, ProcessExecutionError, processRunner, sanitizeProcessLogText } from './process-runner.js';

export interface GitLightweightDownloadOptions {
  url: string;
  commit: string;
  branch: string;
  platforms: string[];
  sparse?: object | string;
  vars?: Record<string, string>;
  onProgress?: (msg: string) => void;
  onHeartbeat?: (msg: string) => void;
}

interface CommandResult { stdout: string; stderr: string; }

/** 执行一次 Git 轻量下载。失败由调用方决定是否回退到 codepac。 */
export async function tryDownloadWithGit(
  options: GitLightweightDownloadOptions,
  tempDir: string,
  libDir: string,
): Promise<boolean> {
  const { url, commit, branch, platforms, sparse, vars, onProgress, onHeartbeat } = options;
  if (platforms.length === 0 || !isCommitHash(commit)) return false;
  const sparseConfig = resolveSparseConfig(sparse, vars);
  if (sparse && !sparseConfig) return false;

  logger.debug(
    `[git-lightweight] 开始: repository=${sanitizeProcessLogText(url)}, commit=${commit}, ` +
      `branch=${branch}, platforms=${platforms.join(',')}`
  );
  onProgress?.('尝试使用 Git 轻量下载');
  await runGit(['--version'], tempDir, onProgress, onHeartbeat);
  await runGit(['lfs', 'version'], tempDir, onProgress, onHeartbeat);

  // 只保留浅克隆和稀疏检出。blob:none 会让 checkout 按文件逐个向远端请求 Blob，
  // 在包含大量 Git 普通文件的仓库中容易出现长时间无输出和重复网络往返。
  // GIT_LFS_SKIP_SMUDGE 仍然保留，二进制体积由后续按平台的 LFS 拉取控制。
  await runGit([
    'clone', '--depth', '1', '--single-branch', '--no-checkout',
    '--branch', branch, url, libDir,
  ], tempDir, onProgress, onHeartbeat, { GIT_LFS_SKIP_SMUDGE: '1' });

  const sparseCheckoutPaths = sparseConfig
    ? buildSparseCheckoutPaths(platforms, sparseConfig)
    : await buildRepositorySparseCheckoutPaths(libDir, platforms, sparse, vars, tempDir, onHeartbeat);
  if (sparseCheckoutPaths.length === 0) throw new Error('无法推导 Git sparse checkout 路径');
  await runGit(['-C', libDir, 'sparse-checkout', 'init', '--no-cone'], tempDir, onProgress, onHeartbeat);
  await runGit(['-C', libDir, 'sparse-checkout', 'set', '--no-cone', ...sparseCheckoutPaths], tempDir, onProgress, onHeartbeat);

  try {
    await checkoutGitCommit(libDir, commit, tempDir, onProgress, onHeartbeat);
  } catch (error) {
    if (error instanceof ProcessExecutionError && (!error.result.started || error.result.signal || error.result.timedOut)) {
      logger.warn(
        `[git-lightweight] checkout 不可重试: commit=${commit}, started=${error.result.started}, ` +
          `signal=${error.result.signal ?? 'none'}, timedOut=${error.result.timedOut ?? false}`
      );
      throw error;
    }
    logger.debug(`[git-lightweight] checkout 失败，补拉提交: commit=${commit}`);
    await runGit(['-C', libDir, 'fetch', '--depth', '1', 'origin', commit], tempDir, onProgress, onHeartbeat, { GIT_LFS_SKIP_SMUDGE: '1' });
    await checkoutGitCommit(libDir, commit, tempDir, onProgress, onHeartbeat);
  }

  const expectedLfsPaths = new Map<string, string[]>();
  const includePaths = sparseConfig
    ? buildSparseGitLfsIncludePaths(platforms, sparseConfig)
    : await buildGitLfsIncludePathsFromRepository(libDir, platforms, sparse, vars, tempDir, onHeartbeat);
  expectedLfsPaths.set(libDir, sparseConfig
    ? await buildGitLfsFilePathsForIncludes(libDir, includePaths, tempDir, onHeartbeat)
    : includePaths);
  if (includePaths.length > 0) await pullGitLfs(libDir, includePaths, tempDir, onProgress, onHeartbeat);

  await runGit(['-C', libDir, 'submodule', 'update', '--init', '--recursive'], tempDir, onProgress, onHeartbeat, { GIT_LFS_SKIP_SMUDGE: '1' });
  const submodulePaths = await collectGitSubmodulePaths(libDir);
  for (const submodulePath of submodulePaths) {
    const submoduleDir = path.join(libDir, submodulePath);
    const paths = await listGitLfsFilePaths(submoduleDir, tempDir, onHeartbeat);
    expectedLfsPaths.set(submoduleDir, paths);
    if (paths.length > 0) await pullGitLfs(submoduleDir, paths, tempDir, onProgress, onHeartbeat);
  }

  await verifyGitDownloadResult({ libDir, platforms, sparse, vars, expectedLfsPaths });
  await finalizeMinisizeGitDownload(libDir, tempDir, onProgress, onHeartbeat);
  onProgress?.('Git 轻量下载完成');
  logger.debug(`[git-lightweight] 完成: libDir=${libDir}, submodules=${submodulePaths.length}`);
  return true;
}

function isCommitHash(commit: string): boolean { return /^[0-9a-f]{7,40}$/i.test(commit); }

function buildSparseGitLfsIncludePaths(platforms: string[], sparseConfig: Record<string, unknown[]>): string[] {
  return expandGitLfsIncludeRoots(buildSparseCheckoutPaths(platforms, sparseConfig));
}

function buildSparseCheckoutPaths(platforms: string[], sparseConfig: Record<string, unknown[]>): string[] {
  const includeRoots: string[] = [];
  const append = (items: unknown[], source: string): void => {
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const normalized = normalizeGitPath(item);
      if (!normalized) throw new Error(`sparse 路径不安全: ${source}=${item}`);
      includeRoots.push(normalized);
    }
  };
  if (Array.isArray(sparseConfig.common)) append(sparseConfig.common, 'common');
  for (const platform of platforms) {
    const rawItems = getSparseItemsForPlatform(platform, sparseConfig);
    if (Array.isArray(rawItems)) append(rawItems, platform);
    else append(getRequestedPlatformTargets(platform, sparseConfig), platform);
  }
  return [...new Set(includeRoots)];
}

async function buildRepositorySparseCheckoutPaths(
  libDir: string, platforms: string[], sparse: object | string | undefined,
  vars: Record<string, string> | undefined, cwd: string, onHeartbeat?: (msg: string) => void,
): Promise<string[]> {
  const requestedTargets = new Set(collectRequestedPlatformTargets(platforms, sparse, vars));
  const result = await runGit(['-C', libDir, 'ls-tree', '--name-only', 'HEAD'], cwd, undefined, onHeartbeat, undefined, false);
  const entries = result.stdout.split(/\r?\n/).map(normalizeGitPath).filter((item): item is string => Boolean(item));
  if (!entries.some((entry) => isPlatformDir(entry) && requestedTargets.has(normalizePlatformValue(entry)))) {
    throw new Error('仓库顶层目录未包含请求平台');
  }
  return entries.filter((entry) => !isPlatformDir(entry) || requestedTargets.has(normalizePlatformValue(entry)))
    .flatMap((entry) => [entry, `${entry}/**`]);
}

function getSparseItemsForPlatform(platform: string, sparseConfig: Record<string, unknown[]>): unknown[] | undefined {
  const keys = [platform, platformValueToKey(platform), normalizePlatformValue(platform), getBaseKeyForCodepac(platform)];
  for (const key of new Set(keys)) if (Array.isArray(sparseConfig[key])) return sparseConfig[key];
  return undefined;
}

function expandGitLfsIncludeRoots(paths: string[]): string[] {
  return [...new Set(paths.flatMap((item) => { const normalized = normalizeGitPath(item); return normalized ? [normalized, `${normalized}/**`] : []; }))];
}

function normalizeGitPath(value: string): string | null {
  const normalized = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/g, '');
  if (
    !normalized
    || normalized === '.'
    || normalized.startsWith('/')
    || normalized.startsWith('-')
    || /[\0\r\n]/.test(normalized)
    || normalized.split('/').some((part) => part === '..')
  ) return null;
  return normalized;
}

async function buildGitLfsIncludePathsFromRepository(
  libDir: string, platforms: string[], sparse: object | string | undefined,
  vars: Record<string, string> | undefined, cwd: string, onHeartbeat?: (msg: string) => void,
): Promise<string[]> {
  const requestedTargets = new Set(collectRequestedPlatformTargets(platforms, sparse, vars));
  const lfsPaths = await listGitLfsFilePaths(libDir, cwd, onHeartbeat);
  return [...new Set(lfsPaths.filter((line) => {
    const [topLevel] = line.split('/');
    return !topLevel || !isPlatformDir(topLevel) || requestedTargets.has(normalizePlatformValue(topLevel));
  }))];
}

async function buildGitLfsFilePathsForIncludes(libDir: string, includePaths: string[], cwd: string, onHeartbeat?: (msg: string) => void): Promise<string[]> {
  const roots = [...new Set(includePaths.map((item) => normalizeGitPath(item.replace(/\/\*\*$/g, ''))).filter((item): item is string => Boolean(item)))];
  if (roots.length === 0) return [];
  const lfsPaths = await listGitLfsFilePaths(libDir, cwd, onHeartbeat);
  return lfsPaths.filter((item) => roots.some((root) => item === root || item.startsWith(`${root}/`)));
}

async function listGitLfsFilePaths(repoDir: string, cwd: string, onHeartbeat?: (msg: string) => void): Promise<string[]> {
  const lines = await runGitLines(
    ['-C', repoDir, 'lfs', 'ls-files', '--all', '--name-only'],
    cwd,
    onHeartbeat,
  );
  return lines.map(normalizeGitPath).filter((item): item is string => Boolean(item));
}

async function pullGitLfs(repoDir: string, includePaths: string[], cwd: string, onProgress?: (msg: string) => void, onHeartbeat?: (msg: string) => void): Promise<void> {
  logger.debug(`[git-lightweight] LFS 拉取: repo=${repoDir}, include=${includePaths.length}`);
  await runGit(['-C', repoDir, 'lfs', 'pull', '--include', includePaths.join(','), '--exclude', ''], cwd, onProgress, onHeartbeat);
}

async function checkoutGitCommit(libDir: string, commit: string, cwd: string, onProgress?: (msg: string) => void, onHeartbeat?: (msg: string) => void): Promise<void> {
  await runGit(['-C', libDir, 'checkout', commit], cwd, onProgress, onHeartbeat, { GIT_LFS_SKIP_SMUDGE: '1' });
}

async function verifyGitDownloadResult(options: {
  libDir: string; platforms: string[]; sparse?: object | string; vars?: Record<string, string>;
  expectedLfsPaths: Map<string, string[]>;
}): Promise<void> {
  const { libDir, platforms, sparse, vars, expectedLfsPaths } = options;
  const result = await inspectDownloadedArtifact(libDir);
  const requestedTargets = new Set(collectRequestedPlatformTargets(platforms, sparse, vars));
  const missing = [...requestedTargets].filter((platform) => !result.downloadedPlatforms.some((item) => item.normalizedName === platform));
  if (missing.length > 0) throw new Error(`Git 下载结果缺少请求平台目录: ${missing.join(', ')}`);
  for (const [repoDir, paths] of expectedLfsPaths) {
    const unresolved = await findFirstUnresolvedLfsPointer(repoDir, paths);
    if (unresolved) throw new Error(`Git LFS 文件未完成下载: ${path.relative(libDir, path.join(repoDir, unresolved))}`);
  }
}

async function finalizeMinisizeGitDownload(libDir: string, cwd: string, onProgress?: (msg: string) => void, onHeartbeat?: (msg: string) => void): Promise<void> {
  const gitDir = await resolveGitDir(libDir);
  if (!gitDir) { onProgress?.('Git minisize 收尾跳过: 未发现 .git 目录'); return; }
  onProgress?.(`Git minisize 收尾: gitdir=${gitDir}`);
  const gitLog = await runGit(['-C', libDir, 'log', '-1'], cwd, undefined, onHeartbeat, undefined, false);
  const head = await runGit(['-C', libDir, 'rev-parse', 'HEAD'], cwd, undefined, onHeartbeat, undefined, false);
  const commit = head.stdout.trim();
  const cleanupSummary = await cleanupRepoAndSubmoduleGitPayloads(libDir);
  onProgress?.(`Git minisize 收尾: 清理 .git/lfs 和 .git/objects，仓库数=${cleanupSummary.repoCount}, 目录数=${cleanupSummary.cleanedDirectoryCount}`);
  if (cleanupSummary.submodulePaths.length > 0) {
    onProgress?.(`Git minisize 收尾: 已处理 submodule=${cleanupSummary.submodulePaths.join(',')}`);
  }
  const repoName = path.basename(libDir);
  await fs.writeFile(path.join(gitDir, 'commit_message'), `=============== ${repoName} ===============\n${gitLog.stdout}`, 'utf-8');
  await fs.writeFile(path.join(gitDir, 'commit_hash'), commit, 'utf-8');
  onProgress?.(`Git minisize 收尾完成: commit_hash=${commit.slice(0, 12)}, marker=${path.join(gitDir, 'commit_hash')}`);
}

async function cleanupRepoAndSubmoduleGitPayloads(repoDir: string): Promise<{ repoCount: number; cleanedDirectoryCount: number; submodulePaths: string[] }> {
  let repoCount = 0; let cleanedDirectoryCount = 0;
  const root = await cleanupGitPayload(repoDir); if (root !== null) { repoCount++; cleanedDirectoryCount += root; }
  const submodulePaths = await collectGitSubmodulePaths(repoDir);
  for (const submodulePath of submodulePaths) {
    const cleaned = await cleanupGitPayload(path.join(repoDir, submodulePath));
    if (cleaned !== null) { repoCount++; cleanedDirectoryCount += cleaned; }
  }
  return { repoCount, cleanedDirectoryCount, submodulePaths };
}

async function cleanupGitPayload(repoDir: string): Promise<number | null> {
  const gitDir = await resolveGitDir(repoDir); if (!gitDir) return null;
  return await cleanupGitPayloadDirectory(path.join(gitDir, 'lfs')) + await cleanupGitPayloadDirectory(path.join(gitDir, 'objects'));
}

async function cleanupGitPayloadDirectory(payloadDir: string): Promise<number> {
  let entries: Array<{ name: string; isDirectory?: () => boolean }> = [];
  try { entries = await fs.readdir(payloadDir, { withFileTypes: true }) as unknown as typeof entries; } catch { return 0; }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory?.()) continue;
    const entryPath = path.join(payloadDir, entry.name);
    await fs.rm(entryPath, { recursive: true, force: true }); await fs.mkdir(entryPath, { recursive: true }); count++;
  }
  return count;
}

async function resolveGitDir(repoDir: string): Promise<string | null> {
  const gitPath = path.join(repoDir, '.git');
  try { const stat = await fs.stat(gitPath); if (stat.isDirectory()) return gitPath; if (!stat.isFile()) return null; } catch { return null; }
  try { const content = await fs.readFile(gitPath, 'utf-8'); const match = content.match(/^gitdir:\s*(.+)$/m); return match ? path.resolve(repoDir, match[1].trim()) : null; } catch { return null; }
}

async function collectGitSubmodulePaths(repoDir: string): Promise<string[]> {
  let content: string;
  try {
    const rawContent = await fs.readFile(path.join(repoDir, '.gitmodules'), 'utf-8');
    if (typeof rawContent !== 'string') return [];
    content = rawContent;
  } catch { return []; }
  const paths: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const match = line.trim().match(/^path\s*=\s*(.+)$/); if (!match) continue;
    const normalized = normalizeGitPath(match[1]);
    if (!normalized) {
      logger.warn(`[git-lightweight] 跳过不安全 submodule 路径: repo=${repoDir}, path=${match[1]}`);
      continue;
    }
    paths.push(normalized);
  }
  const nested = await Promise.all(paths.map(async (submodulePath) => (await collectGitSubmodulePaths(path.join(repoDir, submodulePath))).map((child) => `${submodulePath}/${child}`)));
  return [...new Set([...paths, ...nested.flat()])];
}

async function findFirstUnresolvedLfsPointer(repoDir: string, relativePaths: string[]): Promise<string | null> {
  for (const relativePath of relativePaths) {
    const content = await readSmallTextFile(path.join(repoDir, relativePath));
    if (content?.startsWith('version https://git-lfs.github.com/spec/v1')) return relativePath;
  }
  return null;
}

async function readSmallTextFile(filePath: string): Promise<string | null> {
  try { const stat = await fs.stat(filePath); if (!stat.isFile() || stat.size > 1024) return null; return await fs.readFile(filePath, 'utf-8'); } catch { return null; }
}

async function runGit(args: string[], cwd: string, onProgress?: (msg: string) => void, onHeartbeat?: (msg: string) => void, extraEnv?: NodeJS.ProcessEnv, forwardStdout = true): Promise<CommandResult> {
  const result = await processRunner.run({
    command: 'git',
    args,
    cwd,
    mode: 'argv',
    env: { ...getProxyEnvironmentSnapshot(), ...extraEnv },
    timeoutMs: DOWNLOAD_PROCESS_TIMEOUT_MS,
    onProgress: forwardStdout ? onProgress : undefined,
    onHeartbeat,
  });
  if (!result.started) throw new ProcessExecutionError(`无法执行 git 命令: ${result.startError?.message ?? '启动失败'}`, result);
  if (result.timedOut) throw new ProcessExecutionError(`git 命令超时（${DOWNLOAD_PROCESS_TIMEOUT_MS}ms）`, result);
  if (result.signal) throw new ProcessExecutionError(`git 命令被信号终止: ${result.signal}`, result);
  if (result.exitCode !== 0) throw new ProcessExecutionError(result.stderrTail.trim() || `git 命令执行失败，退出码: ${result.exitCode ?? '未知'}`, result);
  return { stdout: result.stdoutTail, stderr: result.stderrTail };
}

async function runGitLines(args: string[], cwd: string, onHeartbeat?: (msg: string) => void): Promise<string[]> {
  const lines: string[] = [];
  const result = await processRunner.run({
    command: 'git',
    args,
    cwd,
    mode: 'argv',
    env: getProxyEnvironmentSnapshot(),
    timeoutMs: DOWNLOAD_PROCESS_TIMEOUT_MS,
    onHeartbeat,
    onStdoutLine: (line) => lines.push(line),
  });
  if (!result.started) throw new ProcessExecutionError(`无法执行 git 命令: ${result.startError?.message ?? '启动失败'}`, result);
  if (result.timedOut) throw new ProcessExecutionError(`git 命令超时（${DOWNLOAD_PROCESS_TIMEOUT_MS}ms）`, result);
  if (result.signal) throw new ProcessExecutionError(`git 命令被信号终止: ${result.signal}`, result);
  if (result.exitCode !== 0) throw new ProcessExecutionError(result.stderrTail.trim() || `git 命令执行失败，退出码: ${result.exitCode ?? '未知'}`, result);
  // 兼容只返回尾部输出的测试替身；真实 ProcessRunner 会通过逐行回调提供完整结果。
  if (lines.length === 0 && result.stdoutTail) return result.stdoutTail.split(/\r?\n/).filter(Boolean);
  return lines;
}

export function generateTempDirName(): string {
  return `tanmi-dock-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
}

export const lightweightDownloaderInternals = {
  buildSparseCheckoutPaths,
  buildSparseGitLfsIncludePaths,
  normalizeGitPath,
  isCommitHash,
  collectGitSubmodulePaths,
};
