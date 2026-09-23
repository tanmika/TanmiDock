import crypto from 'crypto';
import { createReadStream } from 'node:fs';
import fs from 'fs/promises';
import path from 'path';
import type * as codepac from '../codepac.js';
import { dependencyRequestIdentity } from '../project-dependency-graph.js';
import { SHARED_PLATFORM } from '../platform.js';
import { getDirectoryContentIdentity, isPathMissingError } from '../../utils/fs-utils.js';
import { debug, error } from '../../utils/logger.js';
import type { ParsedDependency } from '../../types/index.js';
import { cleanupLinkDownloadTempDir } from './download-coordinator.js';

export interface PendingGeneralLayoutConversion {
  dependency: ParsedDependency;
  downloadResult: codepac.DownloadResult;
  stages: string[];
  requestIdentity: string;
  contentIdentity: string;
}

export interface PendingPlatformLayoutConversion {
  dependency: ParsedDependency;
  downloadResult: codepac.DownloadResult;
  /** 当前保留下载来源中实际存在的平台。 */
  platforms: string[];
  /** 各处理阶段提出的平台需求，最终需求以全部项目配置解析结果为准。 */
  requestedPlatforms: string[];
  stages: string[];
  vars: Record<string, string>;
  useGitLightweightDownload: boolean;
  fullGit?: boolean;
  unshallow?: boolean;
  disableSparse?: boolean;
  requestIdentity: string;
}

function cleanupRequest(
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  stage: string,
  strict: boolean
) {
  return {
    requestId: `layout-conversion:${dependency.libName}@${dependency.commit}:${stage}`,
    stage: 'layout-expansion' as const,
    cleanupStage: stage,
    purpose: 'layout-expansion' as const,
    libName: dependency.libName,
    commit: dependency.commit,
    platforms: [],
    url: '',
    branch: '',
    gitLightweightDownload: true,
    strict,
  };
}

async function cleanupTempDir(
  tempDir: string,
  dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
  stage: string,
  strict: boolean
): Promise<void> {
  const request = cleanupRequest(dependency, stage, strict);
  await cleanupLinkDownloadTempDir(request, tempDir, strict);
}

/** 保存平台转 General 的下载来源，并核对同一库版本的请求和内容完全一致。 */
export class GeneralLayoutConversionQueue {
  private readonly requests = new Map<string, PendingGeneralLayoutConversion>();
  private readonly retainedTempDirs = new Set<string>();

  async register(
    dependency: ParsedDependency,
    downloadResult: codepac.DownloadResult,
    stage: string,
    vars?: Record<string, string>,
    codepacPlatforms?: string[],
    downloadOptions?: { disableSparse?: boolean }
  ): Promise<boolean> {
    const key = JSON.stringify([dependency.libName, dependency.commit]);
    const requestIdentity = dependencyRequestIdentity(
      dependency,
      vars,
      codepacPlatforms,
      downloadOptions
    );
    const sourceSharedPath = path.join(downloadResult.libDir, SHARED_PLATFORM);
    let identitySource = downloadResult.libDir;
    try {
      const stat = await fs.lstat(sourceSharedPath);
      if (stat.isDirectory() && !stat.isSymbolicLink()) identitySource = sourceSharedPath;
    } catch (cause) {
      if (!isPathMissingError(cause)) throw cause;
    }
    const content = await getDirectoryContentIdentity(identitySource);
    const contentIdentity = JSON.stringify([
      content.integrityVersion,
      content.nodeCount,
      content.fileCount,
      content.contentHash,
    ]);
    const existing = this.requests.get(key);
    if (existing) {
      if (
        existing.requestIdentity !== requestIdentity ||
        existing.contentIdentity !== contentIdentity
      ) {
        error(
          `[link-layout] General 转换请求冲突: lib=${dependency.libName}, ` +
            `commit=${dependency.commit}, firstStages=${existing.stages.join(',')}, ` +
            `currentStage=${stage}, firstRequest=${existing.requestIdentity}, ` +
            `currentRequest=${requestIdentity}, firstContent=${existing.contentIdentity}, ` +
            `currentContent=${contentIdentity}, action=keep-store-and-stop`
        );
        throw new Error(
          `同一库版本的 General 下载内容或下载配置不一致，拒绝转换: ` +
            `${dependency.libName}@${dependency.commit}`
        );
      }
      if (!existing.stages.includes(stage)) existing.stages.push(stage);
      debug(
        `[link-layout] General 转换请求合并: lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, stage=${stage}, ` +
          `retainedTemp=${existing.downloadResult.tempDir}, discardedTemp=${downloadResult.tempDir}, ` +
          `result=reuse-pending-request`
      );
      return false;
    }

    this.requests.set(key, {
      dependency: structuredClone(dependency),
      downloadResult,
      stages: [stage],
      requestIdentity,
      contentIdentity,
    });
    this.retainedTempDirs.add(downloadResult.tempDir);
    debug(
      `[link-layout] General 转换请求登记: lib=${dependency.libName}, ` +
        `commit=${dependency.commit}, stage=${stage}, source=${downloadResult.libDir}, ` +
        `temp=${downloadResult.tempDir}, state=pending`
    );
    return true;
  }

  retainsTempDir(tempDir: string): boolean {
    return this.retainedTempDirs.has(tempDir);
  }

  list(): PendingGeneralLayoutConversion[] {
    return [...this.requests.values()];
  }

  async cleanup(options: { strict?: boolean } = {}): Promise<void> {
    const failures: Error[] = [];
    for (const request of this.requests.values()) {
      const tempDir = request.downloadResult.tempDir;
      if (!this.retainedTempDirs.has(tempDir)) continue;
      try {
        await cleanupTempDir(
          tempDir,
          request.dependency,
          'layout-conversion-pending',
          options.strict ?? false
        );
        this.retainedTempDirs.delete(tempDir);
      } catch (cause) {
        failures.push(cause as Error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `General 转换临时目录清理失败: ${failures.length} 项`);
    }
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right)
    );
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

async function downloadEntryIdentity(targetPath: string): Promise<string> {
  const stat = await fs.lstat(targetPath);
  if (stat.isSymbolicLink()) {
    return stableJson({ kind: 'symlink', target: await fs.readlink(targetPath) });
  }
  if (stat.isDirectory()) {
    return stableJson({ kind: 'directory', ...(await getDirectoryContentIdentity(targetPath)) });
  }
  if (!stat.isFile()) throw new Error(`下载内容包含不支持的节点类型: ${targetPath}`);

  const contentHash = await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(targetPath);
    let bytesRead = 0;
    stream.on('data', (chunk: Buffer | string) => {
      bytesRead += Buffer.byteLength(chunk);
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => {
      if (bytesRead !== stat.size) {
        reject(
          new Error(
            `下载内容核对期间文件长度发生变化: path=${targetPath}, ` +
              `expected=${stat.size}, actual=${bytesRead}`
          )
        );
        return;
      }
      resolve(hash.digest('hex'));
    });
  });
  return stableJson({ kind: 'file', size: stat.size, contentHash });
}

async function assertPlatformDownloadOverlapMatches(
  previous: codepac.DownloadResult,
  current: codepac.DownloadResult,
  requireAllPreviousPlatforms: boolean
): Promise<void> {
  const previousShared = [...new Set(previous.sharedFiles)].sort();
  const currentShared = [...new Set(current.sharedFiles)].sort();
  if (stableJson(previousShared) !== stableJson(currentShared)) {
    throw new Error(
      `平台下载的共享内容集合发生变化: previous=${previousShared.join(',') || 'none'}, ` +
        `current=${currentShared.join(',') || 'none'}`
    );
  }

  const previousPlatforms = [...new Set(previous.platformDirs)].sort();
  const currentPlatformSet = new Set(current.platformDirs);
  if (requireAllPreviousPlatforms) {
    const missing = previousPlatforms.filter((platform) => !currentPlatformSet.has(platform));
    if (missing.length > 0) throw new Error(`平台补充下载缺少首次下载平台: ${missing.join(',')}`);
  }
  const overlappingEntries = [
    ...new Set([
      ...previousPlatforms.filter((platform) => currentPlatformSet.has(platform)),
      ...previousShared,
    ]),
  ].sort();
  for (const entry of overlappingEntries) {
    const [previousIdentity, currentIdentity] = await Promise.all([
      downloadEntryIdentity(path.join(previous.libDir, entry)),
      downloadEntryIdentity(path.join(current.libDir, entry)),
    ]);
    if (previousIdentity !== currentIdentity) {
      throw new Error(`平台下载的重叠内容发生变化: entry=${entry}`);
    }
  }
}

/** 保存 General 转平台的下载来源，并负责扩展下载替换与全部临时目录的所有权。 */
export class PlatformLayoutConversionQueue {
  private readonly requests = new Map<string, PendingPlatformLayoutConversion>();
  private readonly retainedTempDirs = new Set<string>();
  private readonly retainedTempContexts = new Map<
    string,
    Pick<ParsedDependency, 'libName' | 'commit'>
  >();

  async register(
    dependency: ParsedDependency,
    downloadResult: codepac.DownloadResult,
    platforms: string[],
    stage: string,
    vars: Record<string, string> | undefined,
    useGitLightweightDownload: boolean,
    fullGit?: boolean,
    unshallow?: boolean,
    disableSparse?: boolean,
    codepacPlatforms?: string[]
  ): Promise<boolean> {
    const key = JSON.stringify([dependency.libName, dependency.commit]);
    const normalizedPlatforms = [...new Set(downloadResult.platformDirs)].sort();
    const normalizedRequestedPlatforms = [...new Set(platforms)].sort();
    const requestIdentity = dependencyRequestIdentity(
      dependency,
      vars,
      codepacPlatforms,
      { disableSparse }
    );
    const existing = this.requests.get(key);
    if (existing) {
      if (existing.requestIdentity !== requestIdentity) {
        error(
          `[link-platform-layout] 转换请求冲突: lib=${dependency.libName}, ` +
            `commit=${dependency.commit}, firstStages=${existing.stages.join(',')}, ` +
            `currentStage=${stage}, firstRequest=${existing.requestIdentity}, ` +
            `currentRequest=${requestIdentity}, action=keep-general-and-stop`
        );
        throw new Error(
          `同一库版本的平台下载配置不一致，拒绝转换: ` +
            `${dependency.libName}@${dependency.commit}`
        );
      }
      try {
        await assertPlatformDownloadOverlapMatches(existing.downloadResult, downloadResult, false);
      } catch (cause) {
        error(
          `[link-platform-layout] 转换请求内容冲突: lib=${dependency.libName}, ` +
            `commit=${dependency.commit}, firstStages=${existing.stages.join(',')}, ` +
            `currentStage=${stage}, firstPlatforms=${existing.platforms.join(',')}, ` +
            `currentPlatforms=${normalizedPlatforms.join(',')}, ` +
            `message=${(cause as Error).message}, action=keep-general-and-stop`
        );
        throw new Error(
          `同一库版本的平台下载内容不一致，拒绝转换: ` +
            `${dependency.libName}@${dependency.commit}`,
          { cause }
        );
      }
      existing.requestedPlatforms = [
        ...new Set([...existing.requestedPlatforms, ...normalizedRequestedPlatforms]),
      ].sort();
      existing.fullGit = existing.fullGit || fullGit;
      existing.unshallow = existing.unshallow || unshallow;
      existing.disableSparse = existing.disableSparse || disableSparse;
      if (!existing.stages.includes(stage)) existing.stages.push(stage);
      debug(
        `[link-platform-layout] 转换请求合并: lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, stage=${stage}, ` +
          `retainedPlatforms=${existing.platforms.join(',')}, ` +
          `incomingPlatforms=${normalizedPlatforms.join(',')}, ` +
          `requestedPlatforms=${existing.requestedPlatforms.join(',')}, ` +
          `retainedTemp=${existing.downloadResult.tempDir}, discardedTemp=${downloadResult.tempDir}`
      );
      return false;
    }

    this.requests.set(key, {
      dependency: structuredClone(dependency),
      downloadResult,
      platforms: normalizedPlatforms,
      requestedPlatforms: normalizedRequestedPlatforms,
      stages: [stage],
      vars: structuredClone(vars ?? {}),
      useGitLightweightDownload,
      fullGit, unshallow, disableSparse,
      requestIdentity,
    });
    this.retainedTempDirs.add(downloadResult.tempDir);
    this.retainedTempContexts.set(downloadResult.tempDir, dependency);
    debug(
      `[link-platform-layout] 转换请求登记: lib=${dependency.libName}, ` +
        `commit=${dependency.commit}, stage=${stage}, platforms=${normalizedPlatforms.join(',')}, ` +
        `source=${downloadResult.libDir}, temp=${downloadResult.tempDir}, state=pending`
    );
    return true;
  }

  async replaceDownloadResult(
    request: PendingPlatformLayoutConversion,
    downloadResult: codepac.DownloadResult,
    platforms: string[],
    stage: string
  ): Promise<void> {
    const previous = request.downloadResult;
    try {
      await assertPlatformDownloadOverlapMatches(previous, downloadResult, true);
    } catch (cause) {
      error(
        `[link-platform-layout] 补充下载内容冲突: lib=${request.dependency.libName}, ` +
          `commit=${request.dependency.commit}, previous=${previous.libDir}, ` +
          `current=${downloadResult.libDir}, message=${(cause as Error).message}, ` +
          `action=keep-general-and-stop`
      );
      await cleanupTempDir(
        downloadResult.tempDir,
        request.dependency,
        'platform-layout-conversion-expanded-download-conflict',
        false
      );
      throw new Error(
        `同一库版本的补充下载内容不一致，拒绝转换: ` +
          `${request.dependency.libName}@${request.dependency.commit}`,
        { cause }
      );
    }
    request.downloadResult = downloadResult;
    request.platforms = [...new Set([...platforms, ...downloadResult.platformDirs])].sort();
    if (!request.stages.includes(stage)) request.stages.push(stage);
    this.retainedTempDirs.add(downloadResult.tempDir);
    this.retainedTempContexts.set(downloadResult.tempDir, request.dependency);
    try {
      await cleanupTempDir(
        previous.tempDir,
        request.dependency,
        'platform-layout-conversion-expanded-download-replaced',
        true
      );
      this.retainedTempDirs.delete(previous.tempDir);
      this.retainedTempContexts.delete(previous.tempDir);
    } catch {
      debug(
        `[link-platform-layout] 旧转换下载清理延期: lib=${request.dependency.libName}, ` +
          `commit=${request.dependency.commit}, temp=${previous.tempDir}, ` +
          `state=retained-for-final-cleanup`
      );
    }
    debug(
      `[link-platform-layout] 转换下载来源更新: lib=${request.dependency.libName}, ` +
        `commit=${request.dependency.commit}, platforms=${request.platforms.join(',')}, ` +
        `previous=${previous.tempDir}, current=${downloadResult.tempDir}, state=pending`
    );
  }

  retainsTempDir(tempDir: string): boolean {
    return this.retainedTempDirs.has(tempDir);
  }

  has(dependency: Pick<ParsedDependency, 'libName' | 'commit'>): boolean {
    return this.requests.has(JSON.stringify([dependency.libName, dependency.commit]));
  }

  list(): PendingPlatformLayoutConversion[] {
    return [...this.requests.values()];
  }

  async cleanup(options: { strict?: boolean } = {}): Promise<void> {
    const failures: Error[] = [];
    for (const [tempDir, context] of this.retainedTempContexts) {
      try {
        await cleanupTempDir(
          tempDir,
          context,
          'platform-layout-conversion-pending',
          options.strict ?? false
        );
        this.retainedTempDirs.delete(tempDir);
        this.retainedTempContexts.delete(tempDir);
      } catch (cause) {
        failures.push(cause as Error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `平台转换临时目录清理失败: ${failures.length} 项`);
    }
  }
}
