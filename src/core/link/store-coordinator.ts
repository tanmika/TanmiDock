import fs from 'fs/promises';
import path from 'path';
import type { Dirent } from 'node:fs';
import type RegistryManager from '../registry.js';
import * as store from '../store.js';
import { StoreImportService } from '../store-import.js';
import { collectSharedDirectoryUsage } from '../project-dependency-reference.js';
import {
  inspectRootArtifactPresence,
  inspectSharedRootArtifacts,
  type SharedRootArtifactInspection,
} from '../store-shared-root-inspector.js';
import { classifyIntegrityVersion } from '../store-integrity.js';
import {
  GENERAL_PLATFORM,
  KNOWN_PLATFORM_VALUES,
  SHARED_PLATFORM,
  getRequestedPlatformTargets,
} from '../platform.js';
import * as fsUtils from '../../utils/fs-utils.js';
import { debug, error, warn } from '../../utils/logger.js';
import type { StoreEntry } from '../../types/index.js';
import type {
  LinkStoreApplyRequest,
  LinkStoreAutoApplyRequest,
  LinkStoreAutoApplyResult,
  LinkStoreBackfillRequest,
  LinkStoreGeneralApplyRequest,
  LinkStoreGeneralApplyResult,
  LinkStoreIdentity,
  LinkStoreInspection,
  LinkStorePlatformApplyRequest,
  LinkStorePlatformApplyResult,
  LinkStoreStage,
  LinkStoreVerification,
} from './types.js';

interface LinkStoreCoordinatorOptions {
  importService?: StoreImportService;
}

type PreparedStoreEntryMutation =
  | {
      kind: 'add';
      platform: string;
      entry: StoreEntry;
    }
  | {
      kind: 'update';
      key: string;
      platform: string;
      updates: Pick<StoreEntry, 'branch' | 'url' | 'lastAccess'>;
    };

function linkStoreRequestId(
  identity: Pick<LinkStoreIdentity, 'requestId' | 'libName' | 'commit'> & { stage: string }
): string {
  return identity.requestId ?? `${identity.stage}:${identity.libName}@${identity.commit}`;
}

function fileSystemErrorCode(cause: unknown): string {
  return (cause as NodeJS.ErrnoException | null | undefined)?.code ?? 'unknown';
}

/**
 * 统一 link 对 Store 的观察、历史登记补充、普通导入选择和导入后确认。
 * Store 写入及恢复仍由 StoreImportService 负责；本协调器不修改项目目录或项目登记。
 */
export class LinkStoreCoordinator {
  private readonly importService: StoreImportService;
  private readonly sharedRootInspections = new Map<string, Promise<SharedRootArtifactInspection>>();

  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    options: LinkStoreCoordinatorOptions = {}
  ) {
    this.importService = options.importService ?? new StoreImportService(registry, storePath);
  }

  private readonly sharedLinks = new Map<string, ReturnType<typeof collectSharedDirectoryUsage>>();

  inspectSharedLinks(identity: { libName: string; commit: string }) {
    const key = this.registry.getLibraryKey(identity.libName, identity.commit);
    const existing = this.sharedLinks.get(key);
    if (existing) return existing;
    const usage = collectSharedDirectoryUsage(this.registry, this.storePath, identity);
    this.sharedLinks.set(key, usage);
    return usage;
  }

  inspectSharedRoot(identity: {
    stage: LinkStoreStage;
    libName: string;
    commit: string;
  }): Promise<SharedRootArtifactInspection> {
    const key = `${identity.libName}\0${identity.commit}`;
    const existing = this.sharedRootInspections.get(key);
    if (existing) {
      debug(
        `[link-store] 共享根文件检查复用: stage=${identity.stage}, lib=${identity.libName}, ` +
        `commit=${identity.commit}, source=command-cache`
      );
      return existing;
    }
    const inspection = inspectSharedRootArtifacts(this.storePath, identity);
    this.sharedRootInspections.set(key, inspection);
    return inspection;
  }

  private invalidateSharedRootInspection(identity: {
    libName: string;
    commit: string;
  }): void {
    const key = `${identity.libName}\0${identity.commit}`;
    this.sharedLinks.delete(this.registry.getLibraryKey(identity.libName, identity.commit));
    const removed = this.sharedRootInspections.delete(key);
    debug(
      `[link-store] 共享根文件检查失效: lib=${identity.libName}, commit=${identity.commit}, ` +
      `cached=${removed}, reason=store-content-updated, action=inspect-on-next-request`
    );
  }

  private async validateSharedRootRepairSource(request: LinkStoreApplyRequest): Promise<void> {
    if (!request.replaceIntegrityTargets?.includes(SHARED_PLATFORM)) return;
    const storeInspection = await this.inspectSharedRoot({
      stage: request.stage,
      libName: request.libName,
      commit: request.commit,
    });
    const usage = await this.sharedLinks.get(this.registry.getLibraryKey(request.libName, request.commit));
    if (storeInspection.expectedFiles.length === 0 && !usage?.missing.length) {
      debug(
        `[link-store] 共享根文件来源验证跳过: requestId=${linkStoreRequestId(request)}, ` +
          `stage=${request.stage}, lib=${request.libName}, commit=${request.commit}, ` +
          `source=${request.libDir}, reason=${storeInspection.reason ?? 'no-index-root-files'}, ` +
          'action=continue-with-integrity-replacement'
      );
      return;
    }

    const wrappedSharedPath = path.join(request.libDir, SHARED_PLATFORM);
    let sourceRoot = request.libDir;
    try {
      if ((await fs.lstat(wrappedSharedPath)).isDirectory()) sourceRoot = wrappedSharedPath;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    }
    for (const name of usage?.missing ?? []) {
      const source = path.join(sourceRoot, name);
      const stat = await fs.lstat(source).catch(cause => {
        if (fsUtils.isPathMissingError(cause)) return undefined;
        throw cause;
      });
      debug(`[link-store] 断链恢复来源: requestId=${linkStoreRequestId(request)}, source=${source}, directory=${stat?.isDirectory() ?? false}`);
      if (!stat?.isDirectory()) {
        throw new Error(`${request.libName}@${request.commit} 下载内容缺少共享目录 _shared/${name}，保留现有缓存`);
      }
    }
    const sourceInspection = await inspectRootArtifactPresence(
      sourceRoot,
      storeInspection.expectedFiles
    );
    debug(
      `[link-store] 共享根文件来源验证完成: requestId=${linkStoreRequestId(request)}, ` +
        `stage=${request.stage}, lib=${request.libName}, commit=${request.commit}, ` +
        `source=${sourceRoot}, expected=${sourceInspection.expectedFiles.join(',') || 'none'}, ` +
        `missing=${sourceInspection.missingFiles.join(',') || 'none'}, ` +
        `result=${sourceInspection.missingFiles.length === 0 ? 'complete' : 'incomplete'}, ` +
        `action=${sourceInspection.missingFiles.length === 0 ? 'continue-store-replacement' : 'stop-before-store-write'}`
    );
    if (sourceInspection.missingFiles.length > 0) {
      error(
        `[link-store] 共享根文件来源验证失败: requestId=${linkStoreRequestId(request)}, ` +
          `stage=${request.stage}, lib=${request.libName}, commit=${request.commit}, ` +
          `source=${sourceRoot}, expected=${sourceInspection.expectedFiles.join(',') || 'none'}, ` +
          `missing=${sourceInspection.missingFiles.join(',')}, ` +
          'storeWrite=not-started, action=stop-before-store-write'
      );
      throw new Error(
        `下载内容仍缺少 CodePac 根文件，已停止替换 Store: ` +
          `${request.libName}@${request.commit}; ` +
          `missing=${sourceInspection.missingFiles.join(',')}`
      );
    }
  }

  async inspect(identity: LinkStoreIdentity): Promise<LinkStoreInspection> {
    assertNoUnknownLinkStoreIntegrity(this.registry, identity);
    const requestId = linkStoreRequestId(identity);
    const commitPath = path.join(this.storePath, identity.libName, identity.commit);
    const requestMode = identity.requestedPlatforms === undefined ? 'discovery' : 'requested';
    const requestedPlatforms = identity.requestedPlatforms ?? [];
    debug(
      `[link-store] 状态检查开始: requestId=${requestId}, stage=${identity.stage}, lib=${identity.libName}, ` +
      `commit=${identity.commit}, source=store, path=${commitPath}, requestMode=${requestMode}, ` +
      `requested=${requestedPlatforms.join(',') || 'none'}`
    );
    let entries: Dirent<string>[] = [];
    try {
      entries = await fs.readdir(commitPath, { withFileTypes: true });
    } catch (cause) {
      if (!fsUtils.isPathMissingError(cause)) {
        this.logPhysicalReadFailure(identity, 'inspect-commit-directory', 'all', commitPath, cause);
        throw cause;
      }
    }
    const registeredPlatforms = this.registry
      .getLibraryStoreKeys(identity.libName, identity.commit)
      .map((key) => this.registry.getStore(key)?.platform)
      .filter((platform): platform is string => platform !== undefined);
    const platformDirectories = entries
      .filter((entry) => entry.isDirectory() && KNOWN_PLATFORM_VALUES.includes(entry.name))
      .map((entry) => entry.name);
    // 目录枚举只把标准平台视为可自动发现内容；历史或扩展平台必须具有 Registry 身份。
    // 两类来源合并后统一执行严格物理检查，避免把有效的自定义平台误判为缺失。
    const physicalPlatformCandidates = [...new Set([
      ...platformDirectories,
      ...registeredPlatforms.filter(
        (platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM
      ),
    ])];
    const physicalPlatforms: string[] = [];
    for (const platform of physicalPlatformCandidates) {
      if (await this.hasVisibleStoreContent(identity, platform, 'inspect-platform-directory')) {
        physicalPlatforms.push(platform);
      }
    }
    const hasSharedContent = await this.hasVisibleStoreContent(
      identity,
      GENERAL_PLATFORM,
      'inspect-shared-content'
    );
    const hasSharedDirectory = await this.hasStoreDirectory(
      identity,
      SHARED_PLATFORM,
      'inspect-shared-directory'
    );
    const library = this.registry.getLibrary(
      this.registry.getLibraryKey(identity.libName, identity.commit)
    );
    const hasGeneralRegistration = registeredPlatforms.includes(GENERAL_PLATFORM) ||
      library?.isGeneral === true;
    const hasConcreteRegistration = registeredPlatforms.some(
      (platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM
    ) || library?.platforms.some(
      (platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM
    ) === true;
    const layout: LinkStoreInspection['layout'] = physicalPlatforms.length > 0 || hasConcreteRegistration
      ? 'platforms'
      : hasGeneralRegistration && hasSharedContent
        ? 'general'
        : hasSharedContent ? 'shared-only' : 'empty';
    // 未提供 requestedPlatforms 表示发现历史 Store；显式空数组表示本次没有目标平台。
    // `_shared` 只通过显式请求参与完整性检查，不属于自动发现的可链接平台。
    const candidatePlatforms = identity.requestedPlatforms !== undefined
      ? [...new Set(requestedPlatforms.flatMap((platform) =>
          getRequestedPlatformTargets(platform, identity.sparse, identity.vars)
        ))]
      : layout === 'general' || (hasGeneralRegistration && !hasConcreteRegistration)
        ? [GENERAL_PLATFORM]
        : [...new Set([
            ...physicalPlatforms,
            ...registeredPlatforms.filter(
              (platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM
            ),
            ...(library?.platforms.filter(
              (platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM
            ) ?? []),
          ])];
    const missingStorePlatforms = candidatePlatforms.filter(
      (platform) => this.registry.getStore(
        this.registry.getStoreKey(identity.libName, identity.commit, platform)
      ) === undefined
    );
    const missingLibraryPlatforms = candidatePlatforms.filter(
      (platform) => platform !== SHARED_PLATFORM && !library?.platforms.includes(platform)
    );
    const integrityStates: Record<string, LinkStoreInspection['integrityStates'][string]> = {};
    const repairTargets: string[] = [];
    for (const platform of [...new Set([...candidatePlatforms, ...registeredPlatforms])]) {
      const storeEntry = this.registry.getStore(
        this.registry.getStoreKey(identity.libName, identity.commit, platform)
      );
      const state = storeEntry
        ? classifyIntegrityVersion(storeEntry.integrityVersion)
        : 'unregistered';
      integrityStates[platform] = state;
      if (state === 'legacy' && identity.allowLegacyIntegrityUpgrade !== false) {
        repairTargets.push(platform);
      }
    }
    const actualExisting: string[] = [];
    const registeredMissing: string[] = [];
    for (const platform of candidatePlatforms) {
      const physicallyAvailable = platform === SHARED_PLATFORM
        ? hasSharedDirectory
        : await this.hasVisibleStoreContent(identity, platform, 'inspect-candidate-platform');
      if (physicallyAvailable) {
        actualExisting.push(platform);
      } else if (this.registry.getStore(
        this.registry.getStoreKey(identity.libName, identity.commit, platform)
      )) {
        registeredMissing.push(platform);
      }
    }
    const verification = identity.verifyIntegrity === false
      ? { valid: [], corrupted: [], repairRequired: [], legacy: [] }
      : await this.verifyPlatforms(identity, actualExisting);
    const actualPlatformSet = new Set(actualExisting);
    const satisfiedRequested = requestedPlatforms.filter((platform) =>
      getRequestedPlatformTargets(platform, identity.sparse, identity.vars)
        .some((target) => actualPlatformSet.has(target))
    );
    const missingRequested = requestedPlatforms.filter(
      (platform) => !satisfiedRequested.includes(platform)
    );
    repairTargets.push(
      ...registeredMissing,
      ...verification.corrupted,
      ...verification.repairRequired,
      ...(identity.allowLegacyIntegrityUpgrade === false ? [] : verification.legacy)
    );
    const normalizedRepairTargets = [...new Set(repairTargets)];
    const inspection: LinkStoreInspection = {
      ...identity,
      requestId,
      physicalPlatforms,
      hasSharedDirectory,
      hasSharedContent,
      layout,
      registeredPlatforms,
      missingStorePlatforms,
      missingLibraryPlatforms,
      integrityStates,
      actualExisting,
      registeredMissing,
      satisfiedRequested,
      missingRequested,
      validPlatforms: verification.valid,
      corruptedPlatforms: verification.corrupted,
      legacyPlatforms: verification.legacy,
      repairRequiredPlatforms: normalizedRepairTargets,
    };
    debug(
      `[link-store] 状态检查完成: requestId=${requestId}, stage=${identity.stage}, lib=${identity.libName}, ` +
      `commit=${identity.commit}, layout=${layout}, physical=${physicalPlatforms.join(',') || 'none'}, ` +
      `requestMode=${requestMode}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
      `sharedDirectory=${hasSharedDirectory}, sharedContent=${hasSharedContent}, ` +
      `registered=${registeredPlatforms.join(',') || 'none'}, ` +
      `missingStores=${missingStorePlatforms.join(',') || 'none'}, ` +
      `missingLibraryPlatforms=${missingLibraryPlatforms.join(',') || 'none'}, ` +
      `actualExisting=${actualExisting.join(',') || 'none'}, ` +
      `registeredMissing=${registeredMissing.join(',') || 'none'}, ` +
      `satisfiedRequested=${satisfiedRequested.join(',') || 'none'}, ` +
      `missingRequested=${missingRequested.join(',') || 'none'}, ` +
      `repairTargets=${normalizedRepairTargets.join(',') || 'none'}`
    );
    return inspection;
  }

  async backfill(request: LinkStoreBackfillRequest): Promise<LinkStoreInspection> {
    assertNoUnknownLinkStoreIntegrity(this.registry, request);
    const requestId = linkStoreRequestId(request);
    const expectedPlatforms = request.isGeneral
      ? [GENERAL_PLATFORM]
      : [...new Set(request.platforms)];
    debug(
      `[link-store] 历史登记补充开始: requestId=${requestId}, stage=${request.stage}, lib=${request.libName}, ` +
      `commit=${request.commit}, layout=${request.isGeneral ? 'general' : 'platforms'}, ` +
      `platforms=${expectedPlatforms.join(',') || 'none'}, ` +
      `allowLegacyIntegrityUpgrade=${request.allowLegacyIntegrityUpgrade ?? true}`
    );
    try {
      const physicalInspection = await this.inspect({
        ...request,
        requestedPlatforms: expectedPlatforms,
        verifyIntegrity: false,
      });
      for (const platform of expectedPlatforms) {
        if (!physicalInspection.actualExisting.includes(platform)) {
          throw new Error(
            `无法为不可用的 Store 内容补充登记: ` +
            `${request.libName}@${request.commit}/${platform}`
          );
        }
      }

      // 历史平台库的 _shared 可能只含 Git 隐藏元数据。它不构成 General 内容，
      // 但只要是真实且非空的目录，仍应登记容量和完整性并随平台库管理。
      const includeShared = !request.isGeneral && await this.hasNonEmptyStoreDirectory(
        request,
        SHARED_PLATFORM,
        'backfill-shared-directory'
      );
      const preparedMutations: PreparedStoreEntryMutation[] = [];
      for (const platform of [
        ...expectedPlatforms,
        ...(includeShared ? [SHARED_PLATFORM] : []),
      ]) {
        preparedMutations.push(await this.prepareStoreEntryMutation(request, platform));
      }

      const libraryKey = this.registry.getLibraryKey(request.libName, request.commit);
      const libraryWasMissing = this.registry.getLibrary(libraryKey) === undefined;
      for (const mutation of preparedMutations) {
        if (mutation.kind === 'add') {
          this.registry.addStore(mutation.entry);
        } else {
          this.registry.updateStore(mutation.key, mutation.updates);
        }
      }
      this.registry.syncLibraryFromStores({
        libName: request.libName,
        commit: request.commit,
        branch: request.branch ?? '',
        url: request.url ?? '',
      });
      const registeredPlatforms = this.registry
        .getLibraryStoreKeys(request.libName, request.commit)
        .map((key) => this.registry.getStore(key)?.platform)
        .filter((platform): platform is string => platform !== undefined);
      const library = this.registry.getLibrary(libraryKey);
      const inspection: LinkStoreInspection = {
        ...physicalInspection,
        layout: request.isGeneral ? 'general' : physicalInspection.layout,
        registeredPlatforms,
        missingStorePlatforms: expectedPlatforms.filter((platform) =>
          !registeredPlatforms.includes(platform)
        ),
        missingLibraryPlatforms: expectedPlatforms.filter((platform) =>
          !library?.platforms.includes(platform)
        ),
        integrityStates: Object.fromEntries(
          registeredPlatforms.map((platform) => {
            const entry = this.registry.getStore(
              this.registry.getStoreKey(request.libName, request.commit, platform)
            );
            return [
              platform,
              entry ? classifyIntegrityVersion(entry.integrityVersion) : 'unregistered',
            ];
          })
        ),
      };
      this.assertRegistered(request, expectedPlatforms, request.isGeneral, inspection);
      const addedPlatforms = preparedMutations
        .filter((mutation) => mutation.kind === 'add')
        .map((mutation) => mutation.platform);
      const refreshedPlatforms = preparedMutations
        .filter((mutation) => mutation.kind === 'update')
        .map((mutation) => mutation.platform);
      debug(
        `[link-store] 历史登记补充完成: requestId=${requestId}, stage=${request.stage}, lib=${request.libName}, ` +
        `commit=${request.commit}, added=${addedPlatforms.join(',') || 'none'}, ` +
        `refreshed=${refreshedPlatforms.join(',') || 'none'}, ` +
        `library=${libraryWasMissing ? 'created' : 'synchronized'}, output=registry-updated`
      );
      return inspection;
    } catch (cause) {
      error(
        `[link-store] 历史登记补充失败: requestId=${requestId}, stage=${request.stage}, ` +
        `lib=${request.libName}, commit=${request.commit}, platforms=${expectedPlatforms.join(',') || 'none'}, ` +
        `message=${(cause as Error).message}, action=propagate-and-stop`
      );
      throw cause;
    }
  }

  apply(request: LinkStoreGeneralApplyRequest): Promise<LinkStoreGeneralApplyResult>;
  apply(request: LinkStorePlatformApplyRequest): Promise<LinkStorePlatformApplyResult>;
  apply(request: LinkStoreAutoApplyRequest): Promise<LinkStoreAutoApplyResult>;
  async apply(request: LinkStoreApplyRequest): Promise<
    LinkStoreGeneralApplyResult | LinkStorePlatformApplyResult | LinkStoreAutoApplyResult
  > {
    assertNoUnknownLinkStoreIntegrity(this.registry, request);
    const requestId = linkStoreRequestId(request);
    debug(
      `[link-store] 导入请求开始: requestId=${requestId}, stage=${request.stage}, lib=${request.libName}, ` +
      `commit=${request.commit}, source=${request.sourceKind}, sourcePath=${request.libDir}, ` +
      `mode=${request.mode}, platforms=${request.mode === 'platforms' ? request.platforms.join(',') : request.mode}, ` +
      `replaceTargets=${request.replaceIntegrityTargets?.join(',') || 'none'}`
    );
    await this.validateSharedRootRepairSource(request);
    const importOptions = {
      libDir: request.libDir,
      libName: request.libName,
      commit: request.commit,
      branch: request.branch,
      url: request.url,
      excludeDeleteDirs: request.excludeDeleteDirs,
      sourceKind: request.sourceKind,
      allowLegacyIntegrityUpgrade: request.allowLegacyIntegrityUpgrade,
      replaceIntegrityTargets: request.replaceIntegrityTargets,
      totalSize: request.totalSize,
      onProgress: request.onProgress,
    };
    try {
      if (request.mode === 'general') {
        debug(`[link-store] 调用 Store 导入: requestId=${requestId}, stage=${request.stage}, interface=importGeneral, lib=${request.libName}, commit=${request.commit}`);
        const result = await this.importService.importGeneral(importOptions);
        this.invalidateSharedRootInspection(request);
        const inspection = await this.inspect({
          ...request,
          requestedPlatforms: [GENERAL_PLATFORM],
          verifyIntegrity: false,
        });
        this.assertRegistered(request, [GENERAL_PLATFORM], true, inspection);
        debug(`[link-store] 导入请求完成: requestId=${requestId}, stage=${request.stage}, interface=importGeneral, lib=${request.libName}, commit=${request.commit}, output=general, nested=${result.nestedLibraries.length}`);
        return { ...result, layout: 'general', platforms: [GENERAL_PLATFORM] };
      }
      if (request.mode === 'platforms') {
        if (request.platforms.length === 0) {
          throw new Error(
            `平台 Store 导入缺少请求平台: ${request.libName}@${request.commit}`
          );
        }
        debug(`[link-store] 调用 Store 导入: requestId=${requestId}, stage=${request.stage}, interface=importLibrary, lib=${request.libName}, commit=${request.commit}, platforms=${request.platforms.join(',') || 'none'}`);
        const result = await this.importService.importLibrary({
          ...importOptions,
          platforms: request.platforms,
        });
        this.invalidateSharedRootInspection(request);
        const confirmedPlatforms = [
          ...new Set([...Object.keys(result.platformPaths), ...result.skippedPlatforms]),
        ];
        const confirmedSet = new Set(confirmedPlatforms);
        const missingReturnedPlatforms = request.platforms.filter(
          (platform) => !confirmedSet.has(platform)
        );
        if (missingReturnedPlatforms.length > 0) {
          throw new Error(
            `Store 导入未完成全部请求平台: lib=${request.libName}, commit=${request.commit}, ` +
            `requested=${request.platforms.join(',')}, returned=${confirmedPlatforms.join(',') || 'none'}, ` +
            `missing=${missingReturnedPlatforms.join(',')}`
          );
        }
        const inspection = await this.inspect({
          ...request,
          requestedPlatforms: request.platforms,
          verifyIntegrity: false,
        });
        this.assertRegistered(request, request.platforms, false, inspection);
        debug(`[link-store] 导入请求完成: requestId=${requestId}, stage=${request.stage}, interface=importLibrary, lib=${request.libName}, commit=${request.commit}, output=platforms, platforms=${confirmedPlatforms.join(',') || 'none'}, nested=${result.nestedLibraries.length}`);
        return { ...result, layout: 'platforms', platforms: confirmedPlatforms };
      }
      debug(`[link-store] 调用 Store 导入: requestId=${requestId}, stage=${request.stage}, interface=importLocalLibrary, lib=${request.libName}, commit=${request.commit}`);
      const result = await this.importService.importLocalLibrary(importOptions);
      this.invalidateSharedRootInspection(request);
      if (!result.isGeneral && result.platforms.length === 0) {
        throw new Error(
          `Store 自动导入未返回可链接平台: ${request.libName}@${request.commit}`
        );
      }
      const expectedPlatforms = result.isGeneral ? [GENERAL_PLATFORM] : result.platforms;
      const inspection = await this.inspect({
        ...request,
        requestedPlatforms: expectedPlatforms,
        verifyIntegrity: false,
      });
      this.assertRegistered(request, expectedPlatforms, result.isGeneral, inspection);
      debug(`[link-store] 导入请求完成: requestId=${requestId}, stage=${request.stage}, interface=importLocalLibrary, lib=${request.libName}, commit=${request.commit}, output=${result.isGeneral ? 'general' : 'platforms'}, platforms=${expectedPlatforms.join(',') || 'none'}, nested=${result.nestedLibraries.length}`);
      return { ...result, layout: result.isGeneral ? 'general' : 'platforms' };
    } catch (cause) {
      error(
        `[link-store] 导入请求失败: requestId=${requestId}, stage=${request.stage}, lib=${request.libName}, ` +
        `commit=${request.commit}, source=${request.sourceKind}, mode=${request.mode}, ` +
        `message=${(cause as Error).message}, action=propagate-and-stop`
      );
      throw cause;
    }
  }

  assertRegistered(
    identity: LinkStoreIdentity,
    platforms: string[],
    isGeneral: boolean,
    inspection?: LinkStoreInspection
  ): void {
    assertLinkStoreRegistered(this.registry, identity, platforms, isGeneral, inspection);
  }

  async verifyPlatforms(
    identity: LinkStoreIdentity,
    platforms: string[]
  ): Promise<LinkStoreVerification> {
    const requestId = linkStoreRequestId(identity);
    const result: LinkStoreVerification = {
      valid: [],
      corrupted: [],
      repairRequired: [],
      legacy: [],
    };
    if (platforms.length === 0) return result;
    assertNoUnknownLinkStoreIntegrity(this.registry, identity);
    for (const platform of [...new Set(platforms)]) {
      const visiblePlatform = platform === GENERAL_PLATFORM ? '_shared' : platform;
      const entry = this.registry.getStore(
        this.registry.getStoreKey(identity.libName, identity.commit, platform)
      );
      if (!entry) {
        result.repairRequired.push(platform);
        debug(
          `[link-integrity] 检查结束: requestId=${requestId}, stage=${identity.stage}, ` +
          `lib=${identity.libName}, commit=${identity.commit}, ` +
          `platform=${visiblePlatform}, registered=missing, result=repair-required, action=redownload`
        );
        continue;
      }
      const integrityState = classifyIntegrityVersion(entry.integrityVersion);
      if (integrityState === 'legacy') {
        result.legacy.push(platform);
        const physicallyUsable = platform === SHARED_PLATFORM
          ? await this.hasStoreDirectory(identity, platform, 'verify-legacy-shared-directory')
          : await this.hasVisibleStoreContent(identity, platform, 'verify-legacy-content');
        if (!physicallyUsable) {
          result.repairRequired.push(platform);
        }
        debug(
          `[link-integrity] 历史记录识别: requestId=${requestId}, stage=${identity.stage}, ` +
          `lib=${identity.libName}, commit=${identity.commit}, ` +
          `platform=${visiblePlatform}, integrityVersion=1, ` +
          `physicalContent=${physicallyUsable ? 'usable' : 'missing-or-empty'}, ` +
          `result=${physicallyUsable ? 'upgrade-required' : 'unavailable'}, ` +
          `action=${physicallyUsable ? 'replace-on-use' : 'keep-registry-without-link'}`
        );
        continue;
      }
      if (entry.fileCount == null || entry.nodeCount == null || !entry.contentHash) {
        result.repairRequired.push(platform);
        debug(
          `[link-integrity] 检查结束: requestId=${requestId}, stage=${identity.stage}, ` +
          `lib=${identity.libName}, commit=${identity.commit}, ` +
          `platform=${visiblePlatform}, registeredSize=${entry.size}, ` +
          `registeredFileCount=${entry.fileCount ?? 'missing'}, ` +
          `registeredNodeCount=${entry.nodeCount ?? 'missing'}, ` +
          `registeredHash=${entry.contentHash || 'missing'}, ` +
          'result=repair-required, action=redownload'
        );
        continue;
      }
      debug(
        `[link-integrity] 检查开始: requestId=${requestId}, stage=${identity.stage}, ` +
        `lib=${identity.libName}, commit=${identity.commit}, ` +
        `platform=${visiblePlatform}, registeredSize=${entry.size}, ` +
        `registeredFileCount=${entry.fileCount}, registeredHash=${entry.contentHash}`
      );
      let verification: Awaited<ReturnType<typeof store.fullVerifyAt>>;
      try {
        verification = await store.fullVerifyAt(
          this.storePath,
          identity.libName,
          identity.commit,
          platform,
          entry
        );
      } catch (cause) {
        this.logPhysicalReadFailure(
          identity,
          'verify-platform-integrity',
          platform,
          this.getStoreContentPath(identity, platform),
          cause
        );
        throw cause;
      }
      if (verification.valid) {
        result.valid.push(platform);
        debug(
          `[link-integrity] 检查结束: requestId=${requestId}, stage=${identity.stage}, ` +
          `lib=${identity.libName}, commit=${identity.commit}, ` +
          `platform=${visiblePlatform}, actualSize=${verification.actual?.size ?? 'unknown'}, ` +
          `actualFileCount=${verification.actual?.fileCount ?? 'unknown'}, ` +
          `actualHash=${verification.actual?.contentHash ?? 'unknown'}, result=valid, action=keep`
        );
      } else {
        result.corrupted.push(platform);
        warn(
          `${identity.libName} (${identity.commit.slice(0, 7)}) ${visiblePlatform}: ` +
          `完整性校验失败 - ${verification.reason} ` +
          `[registeredSize=${entry.size}, actualSize=${verification.actual?.size ?? 'unknown'}, ` +
          `registeredFileCount=${entry.fileCount}, ` +
          `actualFileCount=${verification.actual?.fileCount ?? 'unknown'}, ` +
          `requestId=${requestId}, stage=${identity.stage}, action=redownload]`
        );
      }
    }
    debug(
      `[link-store] 完整性检查完成: requestId=${requestId}, ` +
      `stage=${identity.stage}, lib=${identity.libName}, ` +
      `commit=${identity.commit}, requested=${platforms.join(',') || 'none'}, ` +
      `valid=${result.valid.join(',') || 'none'}, corrupted=${result.corrupted.join(',') || 'none'}, ` +
      `legacy=${result.legacy.join(',') || 'none'}, repairRequired=${result.repairRequired.join(',') || 'none'}`
    );
    return result;
  }

  private async prepareStoreEntryMutation(
    identity: LinkStoreIdentity,
    platform: string
  ): Promise<PreparedStoreEntryMutation> {
    const key = this.registry.getStoreKey(identity.libName, identity.commit, platform);
    const existing = this.registry.getStore(key);
    if (existing) {
      return {
        kind: 'update',
        key,
        platform,
        updates: {
          branch: existing.branch || identity.branch || '',
          url: existing.url || identity.url || '',
          lastAccess: new Date().toISOString(),
        },
      };
    }
    const contentPath = platform === GENERAL_PLATFORM || platform === SHARED_PLATFORM
      ? path.join(this.storePath, identity.libName, identity.commit, '_shared')
      : path.join(this.storePath, identity.libName, identity.commit, platform);
    const contentAvailable = platform === SHARED_PLATFORM
      ? await this.hasNonEmptyStoreDirectory(identity, platform, 'prepare-store-entry')
      : await this.hasVisibleStoreContent(identity, platform, 'prepare-store-entry');
    if (!contentAvailable) {
      throw new Error(
        `无法为不可用的 Store 内容补充登记: ` +
        `${identity.libName}@${identity.commit}/${platform}`
      );
    }
    let integrity: Awaited<ReturnType<typeof fsUtils.getDirectoryIntegrity>>;
    try {
      integrity = await fsUtils.getDirectoryIntegrity(contentPath, 'exclude');
    } catch (cause) {
      this.logPhysicalReadFailure(
        identity,
        'backfill-integrity-capture',
        platform,
        contentPath,
        cause
      );
      throw cause;
    }
    const now = new Date().toISOString();
    debug(
      `[link-store] StoreEntry 补充准备完成: requestId=${linkStoreRequestId(identity)}, ` +
      `stage=${identity.stage}, lib=${identity.libName}, ` +
      `commit=${identity.commit}, platform=${platform}, source=${contentPath}, size=${integrity.size}`
    );
    return {
      kind: 'add',
      platform,
      entry: {
        libName: identity.libName,
        commit: identity.commit,
        platform,
        branch: identity.branch ?? '',
        url: identity.url ?? '',
        ...integrity,
        usedBy: [],
        createdAt: now,
        lastAccess: now,
      },
    };
  }

  private getStoreContentPath(identity: LinkStoreIdentity, platform: string): string {
    const directory = platform === GENERAL_PLATFORM || platform === SHARED_PLATFORM
      ? SHARED_PLATFORM
      : platform;
    return path.join(this.storePath, identity.libName, identity.commit, directory);
  }

  /**
   * 严格读取 Store 物理内容。内容缺失与文件系统读取失败具有不同业务含义，
   * 因此只把不存在、空目录和仅含隐藏内容视为不可用，其余异常保留原始信息并停止链接。
   */
  private async hasVisibleStoreContent(
    identity: LinkStoreIdentity,
    platform: string,
    phase: string
  ): Promise<boolean> {
    const contentPath = this.getStoreContentPath(identity, platform);
    try {
      return await store.hasVisibleContent(contentPath);
    } catch (cause) {
      if (fsUtils.isPathMissingError(cause)) return false;
      this.logPhysicalReadFailure(identity, phase, platform, contentPath, cause);
      throw cause;
    }
  }

  /** `_shared` 可能只含 Git 隐藏元数据，此时目录仍可参与对应 StoreEntry 的完整性核对。 */
  private async hasStoreDirectory(
    identity: LinkStoreIdentity,
    platform: string,
    phase: string
  ): Promise<boolean> {
    const contentPath = this.getStoreContentPath(identity, platform);
    try {
      return (await fs.lstat(contentPath)).isDirectory();
    } catch (cause) {
      if (fsUtils.isPathMissingError(cause)) return false;
      this.logPhysicalReadFailure(identity, phase, platform, contentPath, cause);
      throw cause;
    }
  }

  /** 识别真实且非空的 Store 目录，隐藏元数据也属于需要登记的内容。 */
  private async hasNonEmptyStoreDirectory(
    identity: LinkStoreIdentity,
    platform: string,
    phase: string
  ): Promise<boolean> {
    const contentPath = this.getStoreContentPath(identity, platform);
    try {
      const stat = await fs.lstat(contentPath);
      if (!stat.isDirectory()) return false;
      return (await fs.readdir(contentPath)).length > 0;
    } catch (cause) {
      if (fsUtils.isPathMissingError(cause)) return false;
      this.logPhysicalReadFailure(identity, phase, platform, contentPath, cause);
      throw cause;
    }
  }

  private logPhysicalReadFailure(
    identity: LinkStoreIdentity,
    phase: string,
    platform: string,
    contentPath: string,
    cause: unknown
  ): void {
    error(
      `[link-store] 物理内容检查失败: requestId=${linkStoreRequestId(identity)}, ` +
      `stage=${identity.stage}, phase=${phase}, lib=${identity.libName}, ` +
      `commit=${identity.commit}, platform=${platform}, path=${contentPath}, ` +
      `code=${fileSystemErrorCode(cause)}, message=${(cause as Error).message}, action=stop`
    );
  }
}

export function assertNoUnknownLinkStoreIntegrity(
  registry: RegistryManager,
  identity: Pick<LinkStoreIdentity, 'requestId' | 'libName' | 'commit'> & { stage: string },
  action = 'stop-before-store-operation'
): void {
  const unknown = registry
    .getLibraryStoreKeys(identity.libName, identity.commit)
    .map((key) => registry.getStore(key))
    .filter((entry) => entry && classifyIntegrityVersion(entry.integrityVersion) === 'unknown');
  if (unknown.length === 0) return;
  const entries = unknown.map((entry) => `${entry!.platform}:v${entry!.integrityVersion}`).join(',');
  error(
    `[link-store] 未知完整性版本阻止处理: requestId=${linkStoreRequestId(identity)}, ` +
    `stage=${identity.stage}, lib=${identity.libName}, ` +
    `commit=${identity.commit}, entries=${entries}, action=${action}`
  );
  const descriptions = unknown
    .map((entry) => `${entry!.platform} 使用未知完整性版本 ${entry!.integrityVersion}`)
    .join('，');
  throw new Error(
    `Store ${identity.libName}@${identity.commit.slice(0, 7)} 存在未知完整性版本: ` +
    `${entries}（${descriptions}）`
  );
}

/** 只确认 Registry 状态，不依赖 Store 根目录，供链接前的既有状态确认使用。 */
export function assertLinkStoreRegistered(
  registry: RegistryManager,
  identity: LinkStoreIdentity,
  platforms: string[],
  isGeneral: boolean,
  inspection?: LinkStoreInspection
): void {
  const expectedPlatforms = isGeneral
    ? [GENERAL_PLATFORM]
    : [...new Set(platforms)];
  const missingStorePlatforms = expectedPlatforms.filter(
    (platform) => registry.getStore(
      registry.getStoreKey(identity.libName, identity.commit, platform)
    ) === undefined
  );
  const library = registry.getLibrary(registry.getLibraryKey(identity.libName, identity.commit));
  const missingLibraryPlatforms = expectedPlatforms.filter(
    (platform) => !library?.platforms.includes(platform)
  );
  const missingPhysicalPlatforms = inspection
    ? expectedPlatforms.filter((platform) => !inspection.actualExisting.includes(platform))
    : [];
  if (!library || missingStorePlatforms.length > 0 ||
    missingLibraryPlatforms.length > 0 || missingPhysicalPlatforms.length > 0) {
    const message =
      `Store 与 Registry 状态不一致: lib=${identity.libName}, commit=${identity.commit}, ` +
      `expected=${expectedPlatforms.join(',') || 'none'}, ` +
      `missingStores=${missingStorePlatforms.join(',') || 'none'}, ` +
      `library=${library ? 'present' : 'missing'}, ` +
      `missingLibraryPlatforms=${missingLibraryPlatforms.join(',') || 'none'}, ` +
      `missingPhysicalPlatforms=${missingPhysicalPlatforms.join(',') || 'none'}`;
    error(
      `[link-store] 状态确认失败: requestId=${linkStoreRequestId(identity)}, ` +
      `stage=${identity.stage}, ${message}`
    );
    throw new Error(message);
  }
  debug(
    `[link-store] 状态确认完成: requestId=${linkStoreRequestId(identity)}, ` +
    `stage=${identity.stage}, lib=${identity.libName}, ` +
    `commit=${identity.commit}, platforms=${expectedPlatforms.join(',') || 'none'}, ` +
    `librarySize=${library.size}, ` +
    `output=${inspection ? 'registered-and-materialized' : 'registered'}`
  );
}
