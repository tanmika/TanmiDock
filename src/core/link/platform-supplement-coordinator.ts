import type * as codepac from '../codepac.js';
import type { NestedAbsorbInfo } from '../store.js';
import type RegistryManager from '../registry.js';
import { GENERAL_PLATFORM } from '../platform.js';
import type { ParsedDependency } from '../../types/index.js';
import { debug } from '../../utils/logger.js';
import type { RequestedPlatformStoreState } from './dependency-classifier.js';
import type {
  LinkDownloadPurpose,
  LinkDownloadStage,
  LinkScopePresentation,
  LinkStoreStage,
} from './types.js';
import type {
  GeneralLayoutConversionQueue,
  PlatformLayoutConversionQueue,
} from './layout-conversion-queue.js';
import { LinkStoreCoordinator } from './store-coordinator.js';

export interface PlatformSupplementAssessment {
  downloadedRequested: string[];
  satisfiedRequested: string[];
  unavailableRequested: string[];
  hasAnyPlatformArtifacts: boolean;
  isPureGeneral: boolean;
}

export interface PlatformSupplementGeneralCompatibility {
  mode: 'import-general' | 'convert-platform-layout';
  platforms: string[];
  /** 旧平台目录缺失时，等待统一布局转换完成项目链接。 */
  deferProjectLink?: boolean;
}

export interface PlatformSupplementResult {
  downloaded: string[];
  unavailable: string[];
  nestedLibraries: NestedAbsorbInfo[];
  pendingPlatformConversion?: boolean;
}

export interface PlatformSupplementRequest {
  dependency: ParsedDependency;
  platforms: string[];
  registry: RegistryManager;
  storePath: string;
  stage: 'supplement' | 'nested-supplement';
  forceDownload?: boolean;
  allowDownload: boolean;
  vars?: Record<string, string>;
  useGitLightweightDownload?: boolean;
  fullGit?: boolean;
  unshallow?: boolean;
  disableSparse?: boolean;
  repairRequiredPlatforms?: string[];
  allowLegacyIntegrityUpgrade: boolean;
  generalLayoutConversions: GeneralLayoutConversionQueue;
  platformLayoutConversions: PlatformLayoutConversionQueue;
  storeCoordinator: LinkStoreCoordinator;
  presentation: LinkScopePresentation;
}

export interface PlatformSupplementOperations {
  resolveBlockedPlatforms(
    registry: RegistryManager,
    dependency: ParsedDependency,
    platforms: string[],
    vars?: Record<string, string>
  ): string[];
  resolveRequestedStoreState(
    registry: RegistryManager,
    storePath: string,
    dependency: ParsedDependency,
    platforms: string[],
    stage: LinkStoreStage,
    vars?: Record<string, string>
  ): Promise<RequestedPlatformStoreState>;
  resolveRequestedPlatforms(
    requestedPlatforms: string[],
    sparse: ParsedDependency['sparse'],
    actualPlatforms: string[],
    vars?: Record<string, string>
  ): { missingRequested: string[]; satisfiedRequested: string[] };
  clearSatisfiedUnavailablePlatforms(
    registry: RegistryManager,
    dependency: ParsedDependency,
    platforms: string[]
  ): void;
  download(
    options: codepac.DownloadOptions,
    stage: LinkDownloadStage,
    purpose?: LinkDownloadPurpose
  ): Promise<codepac.DownloadResult & { requestId: string }>;
  assessDownload(
    requestedPlatforms: string[],
    sparse: ParsedDependency['sparse'],
    result: codepac.DownloadResult,
    vars?: Record<string, string>
  ): PlatformSupplementAssessment;
  logAssessment(
    dependency: Pick<ParsedDependency, 'libName' | 'commit'>,
    requestedPlatforms: string[],
    result: codepac.DownloadResult,
    assessment: PlatformSupplementAssessment,
    stage: string
  ): void;
  resolveGeneralCompatibility(
    registry: RegistryManager,
    storePath: string,
    dependency: Pick<ParsedDependency, 'libName' | 'commit' | 'sparse'>,
    requestedPlatforms: string[],
    result: codepac.DownloadResult & { requestId?: string },
    stage: LinkStoreStage,
    vars?: Record<string, string>
  ): Promise<PlatformSupplementGeneralCompatibility>;
  updateUnavailablePlatforms(
    registry: RegistryManager,
    dependency: ParsedDependency,
    platforms: string[]
  ): void;
  queuePlatformConversion(
    queue: PlatformLayoutConversionQueue,
    registry: RegistryManager,
    dependency: ParsedDependency,
    result: codepac.DownloadResult & { requestId: string },
    platforms: string[],
    stage: LinkStoreStage,
    vars: Record<string, string> | undefined,
    useGitLightweightDownload: boolean,
    presentation: LinkScopePresentation,
    downloadOptions?: { fullGit?: boolean; unshallow?: boolean; disableSparse?: boolean }
  ): Promise<boolean>;
  assertStoreState(
    registry: RegistryManager,
    libName: string,
    commit: string,
    platforms: string[],
    isGeneral: boolean,
    stage: LinkStoreStage
  ): void;
  cleanupDownload(tempDir: string, context: {
    libName: string;
    commit: string;
    stage: string;
  }): Promise<void>;
}

/**
 * 统一顶层与嵌套依赖的缺失平台补充流程。调用方只决定请求来源和链接后续，
 * 下载解释、不可用平台登记、Store 导入及临时目录所有权由本协调器处理。
 */
export class LinkPlatformSupplementCoordinator {
  constructor(private readonly operations: PlatformSupplementOperations) {}

  async execute(request: PlatformSupplementRequest): Promise<PlatformSupplementResult> {
    const { dependency, registry, storePath, presentation } = request;
    const result: PlatformSupplementResult = {
      downloaded: [],
      unavailable: [],
      nestedLibraries: [],
    };
    const blockedPlatforms = this.operations.resolveBlockedPlatforms(
      registry,
      dependency,
      request.platforms,
      request.vars
    );
    const requestedPlatforms = request.platforms.filter(
      (platform) => !blockedPlatforms.includes(platform)
    );
    const repairRequired = new Set(request.repairRequiredPlatforms ?? []);

    debug(
      `[link-platform-supplement] 开始: stage=${request.stage}, lib=${dependency.libName}, ` +
        `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
        `blocked=${blockedPlatforms.join(',') || 'none'}, allowDownload=${request.allowDownload}, ` +
        `forceDownload=${request.forceDownload === true}, repair=${[...repairRequired].join(',') || 'none'}`
    );

    try {

    const requestedState = await this.operations.resolveRequestedStoreState(
      registry,
      storePath,
      dependency,
      requestedPlatforms,
      request.stage,
      request.vars
    );
    const usableExisting = requestedState.actualExisting.filter(
      (platform) => !repairRequired.has(platform)
    );
    const { missingRequested, satisfiedRequested } =
      this.operations.resolveRequestedPlatforms(
        requestedPlatforms,
        dependency.sparse,
        usableExisting,
        request.vars
      );

    if (missingRequested.length === 0) {
      this.operations.clearSatisfiedUnavailablePlatforms(
        registry,
        dependency,
        satisfiedRequested
      );
      return result;
    }

    if (!request.allowDownload) {
      presentation.present({
        kind: 'dependency',
        action: 'supplement-disabled',
        libName: dependency.libName,
        commit: dependency.commit,
        platforms: missingRequested,
      });
      debug(
        `[link-platform-supplement] 跳过: stage=${request.stage}, lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, missing=${missingRequested.join(',')}, reason=download-disabled`
      );
      return result;
    }

    const toDownload = request.forceDownload
      ? missingRequested
      : missingRequested.filter((platform) => !blockedPlatforms.includes(platform));
    const repairDownloads = toDownload.filter((platform) => repairRequired.has(platform));

    if (toDownload.length === 0) {
      presentation.present({
        kind: 'dependency',
        action: 'supplement-skipped',
        libName: dependency.libName,
        commit: dependency.commit,
        platforms: missingRequested,
      });
      result.unavailable = missingRequested.filter((platform) =>
        blockedPlatforms.includes(platform)
      );
      return result;
    }

    if (repairDownloads.length > 0) {
      debug(
        `[link-platform-supplement] 完整性修复下载: stage=${request.stage}, lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, platforms=${repairDownloads.join(',')}`
      );
    } else {
      presentation.present({
        kind: 'dependency',
        action: 'supplement-started',
        libName: dependency.libName,
        commit: dependency.commit,
        platforms: toDownload,
      });
    }

    let downloadCompleted = false;
    try {
      const downloadResult = await this.operations.download(
        {
          url: dependency.url,
          excludeDeleteDirs: dependency.excludeDeleteDirs,
          commit: dependency.commit,
          branch: dependency.branch,
          libName: dependency.libName,
          platforms: toDownload,
          sparse: dependency.sparse,
          vars: request.vars,
          useGitLightweightDownload: request.useGitLightweightDownload,
          fullGit: request.fullGit,
          unshallow: request.unshallow,
          disableSparse: request.disableSparse,
        },
        request.stage,
        repairDownloads.length > 0 ? 'platform-repair' : 'normal'
      );
      downloadCompleted = true;

      try {
        if (downloadResult.cleanedPlatforms.length > 0) {
          presentation.present({
            kind: 'dependency',
            action: 'download-filtered',
            libName: dependency.libName,
            commit: dependency.commit,
            platforms: downloadResult.cleanedPlatforms,
          });
        }

        const assessment = this.operations.assessDownload(
          toDownload,
          dependency.sparse,
          downloadResult,
          request.vars
        );
        this.operations.logAssessment(
          dependency,
          toDownload,
          downloadResult,
          assessment,
          request.stage
        );

        if (assessment.isPureGeneral) {
          const compatibility = await this.operations.resolveGeneralCompatibility(
            registry,
            storePath,
            dependency,
            requestedPlatforms,
            downloadResult,
            request.stage,
            request.vars
          );
          if (compatibility.mode !== 'convert-platform-layout') {
            throw new Error(
              `补平台下载返回 General，但当前 Store 没有可转换的旧平台布局: ` +
                `${dependency.libName}@${dependency.commit}`
            );
          }
          await request.generalLayoutConversions.register(
            dependency,
            downloadResult,
            request.stage,
            request.vars,
            request.platforms,
            { disableSparse: request.disableSparse }
          );
          this.operations.clearSatisfiedUnavailablePlatforms(
            registry,
            dependency,
            requestedPlatforms
          );
          presentation.present({
            kind: 'dependency',
            action: 'general-conversion-pending',
            libName: dependency.libName,
            commit: dependency.commit,
          });
          return result;
        }

        const downloaded = assessment.downloadedRequested;
        result.downloaded = downloaded;
        this.operations.clearSatisfiedUnavailablePlatforms(
          registry,
          dependency,
          assessment.satisfiedRequested
        );
        const repaired = downloaded.filter((platform) => repairRequired.has(platform));
        if (repaired.length > 0) {
          presentation.present({
            kind: 'dependency',
            action: 'integrity-repaired',
            libName: dependency.libName,
            commit: dependency.commit,
            platforms: repaired,
          });
        }

        if (assessment.unavailableRequested.length > 0) {
          result.unavailable = assessment.unavailableRequested;
          this.operations.updateUnavailablePlatforms(
            registry,
            dependency,
            [...new Set([...blockedPlatforms, ...assessment.unavailableRequested])]
          );
          presentation.present({
            kind: 'dependency',
            action: 'unavailable-recorded',
            libName: dependency.libName,
            commit: dependency.commit,
            platforms: assessment.unavailableRequested,
          });
        }

        if (downloaded.length > 0) {
          if (await this.operations.queuePlatformConversion(
            request.platformLayoutConversions,
            registry,
            dependency,
            downloadResult,
            downloaded,
            request.stage,
            request.vars,
            request.useGitLightweightDownload ?? true,
            presentation,
            {
              fullGit: request.fullGit,
              unshallow: request.unshallow,
              disableSparse: request.disableSparse,
            }
          )) {
            result.pendingPlatformConversion = true;
            return result;
          }

          const importResult = await request.storeCoordinator.apply({
            mode: 'platforms',
            requestId: downloadResult.requestId,
            stage: request.stage,
            libDir: downloadResult.libDir,
            platforms: downloaded,
            libName: dependency.libName,
            commit: dependency.commit,
            branch: dependency.branch,
            url: dependency.url,
            excludeDeleteDirs: dependency.excludeDeleteDirs,
            sourceKind: 'download',
            allowLegacyIntegrityUpgrade: request.allowLegacyIntegrityUpgrade,
            replaceIntegrityTargets: [...repairRequired].filter(
              (target) => target !== GENERAL_PLATFORM
            ),
          });
          result.nestedLibraries.push(...importResult.nestedLibraries);
          this.operations.assertStoreState(
            registry,
            dependency.libName,
            dependency.commit,
            downloaded,
            false,
            request.stage
          );

          if (repaired.length === 0) {
            presentation.present({
              kind: 'dependency',
              action: 'supplemented',
              libName: dependency.libName,
              commit: dependency.commit,
              platforms: downloaded,
            });
          }
        }
      } finally {
        if (
          !request.generalLayoutConversions.retainsTempDir(downloadResult.tempDir) &&
          !request.platformLayoutConversions.retainsTempDir(downloadResult.tempDir)
        ) {
          await this.operations.cleanupDownload(downloadResult.tempDir, {
            libName: dependency.libName,
            commit: dependency.commit,
            stage: 'supplement-import',
          });
        }
      }
    } catch (supplementError) {
      if (downloadCompleted) throw supplementError;
      const repairTargets = toDownload.filter((platform) => repairRequired.has(platform));
      if (repairTargets.length > 0) {
        presentation.present({
          kind: 'dependency',
          action: 'integrity-repair-failed',
          libName: dependency.libName,
          commit: dependency.commit,
          platforms: repairTargets,
        });
        presentation.present({
          kind: 'dependency',
          action: 'reset-hint',
          libName: dependency.libName,
          commit: dependency.commit,
        });
        throw supplementError;
      }
      presentation.present({
        kind: 'dependency',
        action: 'download-failed',
        libName: dependency.libName,
        commit: dependency.commit,
        error: supplementError,
      });
      // 普通补平台下载异常无法证明项目满足请求平台，必须由上层回滚本次链接。
      // 成功下载后返回不可用平台仍由上面的评估流程处理，不会进入此分支。
      throw supplementError;
    }

      return result;
    } catch (error) {
      debug(
        `[link-platform-supplement] 失败: stage=${request.stage}, lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, message=${error instanceof Error ? error.message : String(error)}, ` +
          'output=propagate'
      );
      throw error;
    } finally {
      debug(
        `[link-platform-supplement] 结束: stage=${request.stage}, lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, downloaded=${result.downloaded.join(',') || 'none'}, ` +
          `unavailable=${result.unavailable.join(',') || 'none'}, ` +
          `nested=${result.nestedLibraries.length}, pendingConversion=${result.pendingPlatformConversion === true}`
      );
    }
  }
}
