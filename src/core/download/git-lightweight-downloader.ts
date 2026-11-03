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
import { describeDownloadTimeout, getDownloadProcessTimeoutMs, ProcessExecutionError, processRunner, sanitizeProcessLogText } from './process-runner.js';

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

  const declaredSparsePaths = sparseConfig
    ? buildSparseCheckoutPaths(platforms, sparseConfig)
    : undefined;
  const sparseCheckoutPaths = declaredSparsePaths
    ? declaredSparsePaths
    : await buildRepositorySparseCheckoutPaths(libDir, platforms, sparse, vars, tempDir, onHeartbeat);
  if (sparseCheckoutPaths.length === 0) throw new Error('无法推导 Git sparse checkout 路径');
  logger.debug(
    `[git-lightweight] sparse 选择完成: libDir=${libDir}, mode=cone, ` +
      `entries=${sparseCheckoutPaths.join(',')}, source=${sparseConfig ? 'declared-sparse' : 'repository-layout'}`
  );
  // CodePac 使用 cone sparse。它会同时保留仓库根文件和所选目录各级祖先的直属文件，
  // 这些文件包含 codepac-dep.json、CMake 配置等 action 与构建所需内容。
  await runGit(['-C', libDir, 'sparse-checkout', 'init', '--cone'], tempDir, onProgress, onHeartbeat);
  await runGit(['-C', libDir, 'sparse-checkout', 'set', '--cone', ...sparseCheckoutPaths], tempDir, onProgress, onHeartbeat);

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
  const repositoryLfsPaths = await listGitLfsFilePaths(libDir, tempDir, onHeartbeat);
  // CodePac 对显式 sparse 只拉取声明目录及后代；没有显式 sparse 时会拉取全部
  // LFS。轻量下载仍限制普通平台目录，但必须覆盖 cone 实际展示的根直属文件。
  const expectedRepositoryLfsPaths = declaredSparsePaths
    ? selectPathsInsideSelections(repositoryLfsPaths, declaredSparsePaths)
    : selectPathsVisibleInCone(repositoryLfsPaths, sparseCheckoutPaths);
  expectedLfsPaths.set(libDir, expectedRepositoryLfsPaths);
  const repositoryLfsIncludes = declaredSparsePaths
    ? expandGitLfsIncludeRoots(declaredSparsePaths)
    : expectedRepositoryLfsPaths;
  logger.debug(
    `[git-lightweight] 主仓库 LFS 选择: repo=${libDir}, ` +
      `mode=${declaredSparsePaths ? 'sparse' : 'cone-worktree'}, ` +
      `selections=${repositoryLfsIncludes.join(',') || 'none'}, ` +
      `expectedFiles=${expectedRepositoryLfsPaths.join(',') || 'none'}`
  );
  if (repositoryLfsIncludes.length > 0) {
    await pullGitLfs(libDir, repositoryLfsIncludes, tempDir, onProgress, onHeartbeat);
  }

  await runGit(['-C', libDir, 'submodule', 'update', '--init', '--recursive'], tempDir, onProgress, onHeartbeat, { GIT_LFS_SKIP_SMUDGE: '1' });
  const submodulePaths = await collectGitSubmodulePaths(libDir);
  for (const submodulePath of submodulePaths) {
    const selection = resolveSubmoduleLfsSelection(submodulePath, declaredSparsePaths);
    if (selection.mode === 'skip') {
      logger.debug(
        `[git-lightweight] submodule LFS 选择: repo=${libDir}, submodule=${submodulePath}, ` +
          'mode=skip, reason=no-matched-sparse-selection'
      );
      continue;
    }
    const submoduleDir = path.join(libDir, submodulePath);
    const paths = await listGitLfsFilePaths(submoduleDir, tempDir, onHeartbeat);
    const selectedPaths = selection.mode === 'all'
      ? paths
      : selectPathsInsideSelections(paths, selection.paths);
    expectedLfsPaths.set(submoduleDir, selectedPaths);
    logger.debug(
      `[git-lightweight] submodule LFS 选择: repo=${libDir}, submodule=${submodulePath}, ` +
        `mode=${selection.mode}, selections=${selection.mode === 'sparse' ? selection.paths.join(',') || 'none' : 'all'}, ` +
        `expectedFiles=${selectedPaths.join(',') || 'none'}`
    );
    if (selection.mode === 'all') {
      await pullAllGitLfs(submoduleDir, tempDir, onProgress, onHeartbeat);
    } else {
      const includePaths = expandGitLfsIncludeRoots(selection.paths);
      if (includePaths.length > 0) {
        await pullGitLfs(submoduleDir, includePaths, tempDir, onProgress, onHeartbeat);
      }
    }
  }

  await verifyGitDownloadResult({ libDir, platforms, sparse, vars, expectedLfsPaths });
  await finalizeMinisizeGitDownload(libDir, tempDir, onProgress, onHeartbeat);
  onProgress?.('Git 轻量下载完成');
  logger.debug(`[git-lightweight] 完成: libDir=${libDir}, submodules=${submodulePaths.length}`);
  return true;
}

function isCommitHash(commit: string): boolean { return /^[0-9a-f]{7,40}$/i.test(commit); }

function buildSparseCheckoutPaths(platforms: string[], sparseConfig: Record<string, unknown[]>): string[] {
  const includeRoots: string[] = [];
  const rejected: string[] = [];
  const append = (items: unknown[], source: string): void => {
    for (const item of items) {
      const normalized = normalizeCodepacSparsePath(item);
      if (!normalized) {
        rejected.push(`${source}=${String(item)}`);
        continue;
      }
      includeRoots.push(normalized);
    }
  };
  if (Array.isArray(sparseConfig.common)) append(sparseConfig.common, 'common');
  for (const platform of platforms) {
    const rawItems = getSparseItemsForPlatform(platform, sparseConfig);
    if (Array.isArray(rawItems)) append(rawItems, platform);
    else append(getRequestedPlatformTargets(platform, sparseConfig), platform);
  }
  if (rejected.length > 0) {
    logger.warn(
      `[git-lightweight] 忽略无效 sparse 路径: entries=${rejected.join(',')}, ` +
        `accepted=${[...new Set(includeRoots)].join(',') || 'none'}, source=codepac-path-rule`
    );
  }
  return [...new Set(includeRoots)];
}

async function buildRepositorySparseCheckoutPaths(
  libDir: string, platforms: string[], sparse: object | string | undefined,
  vars: Record<string, string> | undefined, cwd: string, onHeartbeat?: (msg: string) => void,
): Promise<string[]> {
  const requestedTargets = new Set(collectRequestedPlatformTargets(platforms, sparse, vars));
  const result = await runGit(
    ['-C', libDir, 'ls-tree', '-d', '--name-only', 'HEAD'],
    cwd,
    undefined,
    onHeartbeat,
    undefined,
    false
  );
  const entries = result.stdout.split(/\r?\n/).map(normalizeGitPath).filter((item): item is string => Boolean(item));
  if (!entries.some((entry) => isPlatformDir(entry) && requestedTargets.has(normalizePlatformValue(entry)))) {
    throw new Error('仓库顶层目录未包含请求平台');
  }
  return entries.filter(
    (entry) => !isPlatformDir(entry) || requestedTargets.has(normalizePlatformValue(entry))
  );
}

function getSparseItemsForPlatform(platform: string, sparseConfig: Record<string, unknown[]>): unknown[] | undefined {
  const keys = [platform, platformValueToKey(platform), normalizePlatformValue(platform), getBaseKeyForCodepac(platform)];
  for (const key of new Set(keys)) if (Array.isArray(sparseConfig[key])) return sparseConfig[key];
  return undefined;
}

function expandGitLfsIncludeRoots(paths: string[]): string[] {
  return [...new Set(paths.flatMap((item) => { const normalized = normalizeGitPath(item); return normalized ? [normalized, `${normalized}/**`] : []; }))];
}

function selectPathsInsideSelections(filePaths: string[], selections: string[]): string[] {
  const normalizedSelections = [...new Set(
    selections.map(normalizeGitPath).filter((item): item is string => Boolean(item))
  )];
  return [...new Set(filePaths.filter((filePath) => {
    const normalized = normalizeGitPath(filePath);
    if (!normalized) return false;
    return normalizedSelections.some(
      (selection) => normalized === selection || normalized.startsWith(`${selection}/`)
    );
  }))];
}

function selectPathsVisibleInCone(filePaths: string[], selections: string[]): string[] {
  const normalizedSelections = [...new Set(
    selections.map(normalizeGitPath).filter((item): item is string => Boolean(item))
  )];
  return [...new Set(filePaths.filter((filePath) => {
    const normalized = normalizeGitPath(filePath);
    if (!normalized) return false;
    const directory = path.posix.dirname(normalized);
    if (directory === '.') return true;
    return normalizedSelections.some(
      (selection) =>
        normalized === selection ||
        normalized.startsWith(`${selection}/`) ||
        selection.startsWith(`${directory}/`)
    );
  }))];
}

type SubmoduleLfsSelection =
  | { mode: 'skip' }
  | { mode: 'all' }
  | { mode: 'sparse'; paths: string[] };

function resolveSubmoduleLfsSelection(
  submodulePath: string,
  declaredSparsePaths: string[] | undefined
): SubmoduleLfsSelection {
  const normalizedSubmodule = normalizeGitPath(submodulePath);
  if (!normalizedSubmodule) return { mode: 'skip' };
  if (!declaredSparsePaths) return { mode: 'all' };

  const relativePaths: string[] = [];
  for (const sparsePath of declaredSparsePaths) {
    const normalizedSparse = normalizeGitPath(sparsePath);
    if (!normalizedSparse) continue;
    if (
      normalizedSparse === normalizedSubmodule ||
      normalizedSubmodule.startsWith(`${normalizedSparse}/`)
    ) {
      return { mode: 'all' };
    }
    if (normalizedSparse.startsWith(`${normalizedSubmodule}/`)) {
      relativePaths.push(normalizedSparse.slice(normalizedSubmodule.length + 1));
    }
  }
  const paths = [...new Set(relativePaths)];
  return paths.length > 0 ? { mode: 'sparse', paths } : { mode: 'skip' };
}

/** 与 CodePac normalizeGitPath 保持相同的 sparse 条目字符边界。 */
function normalizeCodepacSparsePath(value: unknown): string | null {
  const normalized = normalizeGitPath(String(value));
  if (!normalized || !/^[A-Za-z0-9._/@+-]+$/.test(normalized)) return null;
  return normalized;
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

async function pullAllGitLfs(repoDir: string, cwd: string, onProgress?: (msg: string) => void, onHeartbeat?: (msg: string) => void): Promise<void> {
  logger.debug(`[git-lightweight] LFS 拉取: repo=${repoDir}, include=all`);
  await runGit(['-C', repoDir, 'lfs', 'pull'], cwd, onProgress, onHeartbeat);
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
  const timeoutMs = getDownloadProcessTimeoutMs();
  const result = await processRunner.run({
    command: 'git',
    args,
    cwd,
    mode: 'argv',
    env: { ...getProxyEnvironmentSnapshot(), ...extraEnv },
    timeoutMs,
    onProgress: forwardStdout ? onProgress : undefined,
    onHeartbeat,
  });
  if (!result.started) throw new ProcessExecutionError(`无法执行 git 命令: ${result.startError?.message ?? '启动失败'}`, result);
  if (result.timedOut) throw new ProcessExecutionError(`git 命令${describeDownloadTimeout(timeoutMs)}`, result);
  if (result.signal) throw new ProcessExecutionError(`git 命令被信号终止: ${result.signal}`, result);
  if (result.exitCode !== 0) throw new ProcessExecutionError(result.stderrTail.trim() || `git 命令执行失败，退出码: ${result.exitCode ?? '未知'}`, result);
  return { stdout: result.stdoutTail, stderr: result.stderrTail };
}

async function runGitLines(args: string[], cwd: string, onHeartbeat?: (msg: string) => void): Promise<string[]> {
  const lines: string[] = [];
  const timeoutMs = getDownloadProcessTimeoutMs();
  const result = await processRunner.run({
    command: 'git',
    args,
    cwd,
    mode: 'argv',
    env: getProxyEnvironmentSnapshot(),
    timeoutMs,
    onHeartbeat,
    onStdoutLine: (line) => lines.push(line),
  });
  if (!result.started) throw new ProcessExecutionError(`无法执行 git 命令: ${result.startError?.message ?? '启动失败'}`, result);
  if (result.timedOut) throw new ProcessExecutionError(`git 命令${describeDownloadTimeout(timeoutMs)}`, result);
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
  selectPathsInsideSelections,
  selectPathsVisibleInCone,
  resolveSubmoduleLfsSelection,
  normalizeCodepacSparsePath,
  normalizeGitPath,
  isCommitHash,
  collectGitSubmodulePaths,
};
