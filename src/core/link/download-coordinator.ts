import fs from 'fs/promises';
import * as codepac from '../codepac.js';
import { debug, warn } from '../../utils/logger.js';
import { getRequestedPlatformTargets, isSparseOnlyCommon, resolveSparseConfig } from '../platform.js';
import type {
  LinkDownloadAssessment,
  LinkDownloadCompletedOutcome,
  LinkDownloadFailedOutcome,
  LinkDownloadOutcome,
  LinkDownloadPurpose,
  LinkDownloadRequest,
  LinkDownloadStage,
} from './types.js';

function assess(request: LinkDownloadRequest, result: codepac.DownloadResult): LinkDownloadAssessment {
  const actual = new Set(result.platformDirs);
  const resolvedSparse = resolveSparseConfig(request.sparse, request.vars);
  const targets = (platform: string) => getRequestedPlatformTargets(platform, request.sparse, request.vars);
  const satisfiedRequested = request.platforms.filter((platform) => targets(platform).some((target) => actual.has(target)));
  const unavailableRequested = request.platforms.filter((platform) => !satisfiedRequested.includes(platform));
  const downloadedRequested = [...new Set(satisfiedRequested.flatMap((platform) => targets(platform).filter((target) => actual.has(target))))];
  const hasAnyPlatformArtifacts = result.allPlatformDirs.length > 0;
  const sparseAllowsGeneral = request.sparse === undefined || (resolvedSparse !== undefined && isSparseOnlyCommon(resolvedSparse));
  const isPureGeneral = Boolean(sparseAllowsGeneral && !hasAnyPlatformArtifacts && result.cleanedPlatforms.length === 0 && result.sharedFiles.length > 0);
  return { downloadedRequested, satisfiedRequested, unavailableRequested, hasAnyPlatformArtifacts, isPureGeneral };
}

async function cleanup(request: LinkDownloadRequest, tempDir: string): Promise<unknown | undefined> {
    debug(`[link-download] 临时目录清理开始: requestId=${request.requestId}, stage=${request.cleanupStage ?? request.stage}, lib=${request.libName}, commit=${request.commit}, temp=${tempDir}`);
  try {
    await fs.rm(tempDir, { recursive: true, force: true });
    debug(`[link-download] 临时目录清理完成: requestId=${request.requestId}, stage=cleanup, purpose=${request.purpose}, lib=${request.libName}, commit=${request.commit}, temp=${tempDir}, output=removed`);
  } catch (error) {
    warn(`[link-download] 临时目录清理失败: requestId=${request.requestId}, stage=${request.cleanupStage ?? request.stage}, lib=${request.libName}, commit=${request.commit}, temp=${tempDir}, message=${error instanceof Error ? error.message : String(error)}, purpose=${request.purpose}, Store 缓存保持有效`);
    return error;
  }
}

export class LinkDownloadCoordinator {
  constructor(private readonly sharedDirectories?: (request: LinkDownloadRequest) => Promise<string[]>) {}

  async download(
    options: codepac.DownloadOptions,
    stage: LinkDownloadStage,
    purpose: LinkDownloadPurpose = 'normal'
  ): Promise<codepac.DownloadResult & { requestId: string }> {
    const [outcome] = await this.execute([{
      requestId: `${options.libName}@${options.commit}:${purpose}:${options.platforms.join(',')}`,
      stage,
      purpose,
      libName: options.libName,
      commit: options.commit,
      platforms: options.platforms,
      sparse: options.sparse,
      excludeDeleteDirs: options.excludeDeleteDirs,
      vars: options.vars,
      url: options.url,
      branch: options.branch,
      gitLightweightDownload: options.useGitLightweightDownload ?? true,
      fullGit: options.fullGit,
      unshallow: options.unshallow,
      disableSparse: options.disableSparse,
      onTempDirCreated: options.onTempDirCreated,
      onHeartbeat: options.onHeartbeat,
      onProgress: options.onProgress,
    }]);
    if (outcome.status === 'failed') throw outcome.error;
    return { ...outcome.result, requestId: outcome.requestId };
  }

  async execute(requests: LinkDownloadRequest[]): Promise<LinkDownloadOutcome[]> {
    debug(`[link-download] 批次开始: count=${requests.length}, requests=${requests.map((r) => r.requestId).join(',') || 'none'}`);
    const outcomes = await Promise.all(requests.map((request) => this.executeOne(request)));
    debug(`[link-download] 批次完成: count=${outcomes.length}, completed=${outcomes.filter((o) => o.status === 'completed').length}, failed=${outcomes.filter((o) => o.status === 'failed').length}`);
    return outcomes;
  }

  private async executeOne(request: LinkDownloadRequest): Promise<LinkDownloadOutcome> {
    let tempDir: string | undefined;
    debug(`[link-download] 请求开始: requestId=${request.requestId}, stage=download, purpose=${request.purpose}, lib=${request.libName}, commit=${request.commit}, platforms=${request.platforms.join(',') || 'none'}, gitLightweightDownload=${request.gitLightweightDownload}`);
    try {
      const resolved = resolveSparseConfig(request.sparse, request.vars);
      const directories = resolved && !request.disableSparse && this.sharedDirectories
        ? await this.sharedDirectories(request) : undefined;
      let sparse = request.sparse;
      if (resolved && directories?.length) {
        const common = Array.isArray(resolved.common) ? resolved.common : [];
        sparse = { ...resolved, common: [...new Set([...common, ...directories])] };
        debug(`[link-download] 补充共享目录: requestId=${request.requestId}, source=project-links, directories=${directories.join(',')}`);
      }
      const result = await codepac.downloadToTemp({
        url: request.url, commit: request.commit, branch: request.branch, libName: request.libName,
        platforms: request.platforms, sparse, vars: request.vars,
        excludeDeleteDirs: request.excludeDeleteDirs,
        useGitLightweightDownload: request.gitLightweightDownload,
        fullGit: request.fullGit,
        unshallow: request.unshallow,
        disableSparse: request.disableSparse,
        onTempDirCreated: (dir, libDir) => {
          tempDir = dir;
          try { request.onTempDirCreated?.(dir, libDir); } catch (error) {
            debug(`[link-download] 回调异常: requestId=${request.requestId}, stage=${request.stage}, purpose=${request.purpose}, callback=onTempDirCreated, message=${error instanceof Error ? error.message : String(error)}, action=continue`);
          }
        },
        onHeartbeat: (message) => {
          try { request.onHeartbeat?.(message); } catch (error) {
            debug(`[link-download] 回调异常: requestId=${request.requestId}, stage=${request.stage}, purpose=${request.purpose}, callback=onHeartbeat, message=${error instanceof Error ? error.message : String(error)}, action=continue`);
          }
        },
        onProgress: (message) => {
          try { request.onProgress?.(message); } catch (error) {
            debug(`[link-download] 回调异常: requestId=${request.requestId}, stage=${request.stage}, purpose=${request.purpose}, callback=onProgress, message=${error instanceof Error ? error.message : String(error)}, action=continue`);
          }
        },
      });
      tempDir = result.tempDir;
      const assessment = assess(request, result);
      const retained = request.retainTempDir?.(result.tempDir) ?? false;
      debug(`[link-download] 产物判定: requestId=${request.requestId}, stage=assessment, lib=${request.libName}, commit=${request.commit}, platformDirs=${result.platformDirs.join(',') || 'none'}, allPlatformDirs=${result.allPlatformDirs.join(',') || 'none'}, sharedFiles=${result.sharedFiles.length}, downloadedRequested=${assessment.downloadedRequested.join(',') || 'none'}, unavailableRequested=${assessment.unavailableRequested.join(',') || 'none'}, result=${assessment.isPureGeneral ? 'general' : 'platform-or-unavailable'}, ownership=${retained ? 'conversion-queue' : 'coordinator'}`);
      const outcome: LinkDownloadCompletedOutcome = { status: 'completed', requestId: request.requestId, result, assessment, ownership: retained ? { kind: 'conversion-queue', tempDir: result.tempDir } : { kind: 'coordinator', tempDir: result.tempDir } };
      if (retained) debug(`[link-download] 临时目录所有权转移: requestId=${request.requestId}, stage=ownership, temp=${result.tempDir}, owner=conversion-queue`);
      else debug(`[link-download] 临时目录所有权交给调用方: requestId=${request.requestId}, stage=ownership, temp=${result.tempDir}, owner=consumer`);
      return outcome;
    } catch (error) {
      const fatal = request.purpose === 'integrity-repair' || request.purpose === 'layout-expansion' || request.purpose === 'platform-repair';
      const cleanupError = tempDir ? await cleanup(request, tempDir) : undefined;
      debug(`[link-download] 请求失败: requestId=${request.requestId}, stage=download, purpose=${request.purpose}, lib=${request.libName}, commit=${request.commit}, fatal=${fatal}, strategy=${fatal ? 'abort' : 'skip'}, message=${error instanceof Error ? error.message : String(error)}`);
      const ownership = tempDir
        ? cleanupError
          ? { kind: 'retained-after-cleanup-failure' as const, tempDir, error: cleanupError }
          : { kind: 'released' as const, tempDir }
        : undefined;
      const outcome: LinkDownloadFailedOutcome = { status: 'failed', requestId: request.requestId, error, fatal, ownership };
      return outcome;
    }
  }
}

export function assessLinkDownloadResult(request: LinkDownloadRequest, result: codepac.DownloadResult): LinkDownloadAssessment {
  return assess(request, result);
}

export async function cleanupLinkDownloadTempDir(request: LinkDownloadRequest, tempDir: string, strict = false): Promise<void> {
  const error = await cleanup(request, tempDir);
  if (strict && error) throw error;
}

/** Store 导入或布局转换消费完成后，由调用方显式释放下载产物。 */
export async function releaseLinkDownloadTempDir(
  request: LinkDownloadRequest,
  outcome: LinkDownloadCompletedOutcome,
  strict = false
): Promise<void> {
  if (outcome.ownership.kind === 'conversion-queue' || outcome.ownership.kind === 'released') return;
  const error = await cleanup(request, outcome.result.tempDir);
  if (strict && error) throw error;
}
