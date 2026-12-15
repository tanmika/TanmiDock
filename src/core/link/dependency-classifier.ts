import path from 'path';
import fs from 'fs/promises';
import * as store from '../store.js';
import * as linker from '../linker.js';
import { GENERAL_PLATFORM, KNOWN_PLATFORM_VALUES, SHARED_PLATFORM } from '../platform.js';
import { verifyLocalCommit } from '../../utils/git.js';
import { debug } from '../../utils/logger.js';
import { DependencyStatus } from '../../types/index.js';
import type { ClassifiedDependency, ParsedDependency } from '../../types/index.js';
import type RegistryManager from '../registry.js';
import type { LinkScopePresentation, LinkStoreStage } from './types.js';
import { classifyLinkStatus } from './project-coordinator.js';
import type { GeneralLayoutPolicy } from './general-layout-policy.js';

function formatVariableKeys(vars: Record<string, string> | undefined): string {
  return Object.keys(vars ?? {}).sort().join(',') || 'none';
}

export interface RequestedPlatformStoreState {
  actualExisting: string[];
  registeredMissing: string[];
  satisfiedRequested: string[];
  missingRequested: string[];
  physicalPlatforms: string[];
  hasSharedDirectory: boolean;
  hasSharedContent: boolean;
  legacyShared?: boolean;
  legacyGeneral?: boolean;
  layout: 'general' | 'platforms' | 'shared-only' | 'empty';
}

export interface GeneralStoreState {
  valid: boolean;
  repairRequired: boolean;
  corrupted: boolean;
  legacy: boolean;
}

export interface ExistingPlatformVerification {
  valid: string[];
  corrupted: string[];
  repairRequired: string[];
  legacy: string[];
}

/**
 * 分类器只组合 Store、完整性、本地目录与项目链接状态。具体 Store 检查继续由
 * 单作用域执行器共享的协调能力提供，避免分类模块复制导入和修复规则。
 */
export interface LinkDependencyClassifierOperations {
  assertRepairAllowed(dependency: ParsedDependency, stage: string): void;
  resolveBlockedPlatforms(
    dependency: ParsedDependency,
    requestedPlatforms: string[],
    vars?: Record<string, string>
  ): string[];
  resolveRequestedStoreState(
    dependency: ParsedDependency,
    requestedPlatforms: string[],
    stage: LinkStoreStage,
    vars?: Record<string, string>
  ): Promise<RequestedPlatformStoreState>;
  verifyExistingPlatforms(
    dependency: ParsedDependency,
    existingPlatforms: string[],
    stage: LinkStoreStage
  ): Promise<ExistingPlatformVerification>;
  verifyGeneralStoreState(
    dependency: ParsedDependency,
    stage: LinkStoreStage
  ): Promise<GeneralStoreState>;
  prepareGeneralStoreRepair(
    dependency: ParsedDependency,
    repairRequiredPlatforms: string[],
    upgradeLegacy: boolean,
    stage: LinkStoreStage,
    verifiedState: GeneralStoreState
  ): Promise<boolean>;
  prepareSharedStoreRepair(
    dependency: ParsedDependency,
    requestedPlatforms: string[],
    repairRequiredPlatforms: string[],
    upgradeLegacy: boolean,
    stage: LinkStoreStage
  ): Promise<string[]>;
  resolveGeneralState(
    dependency: ParsedDependency,
    requestedPlatforms: string[],
    stage: LinkStoreStage,
    vars?: Record<string, string>
  ): Promise<boolean>;
  clearSatisfiedUnavailablePlatforms(
    dependency: ParsedDependency,
    satisfiedRequested: string[]
  ): void;
  requiresDownloadedRepair(
    dependency: ParsedDependency,
    localPath: string,
    repairRequiredPlatforms: string[],
    stage: string
  ): boolean;
}

export interface LinkDependencyClassifierRequest {
  registry: RegistryManager;
  storePath: string;
  unverifiedLocalStrategy: 'download' | 'absorb';
  dependencies: ParsedDependency[];
  configPath: string;
  platforms: string[];
  vars?: Record<string, string>;
  repairStore: boolean;
  upgradeLegacy: boolean;
  presentation: LinkScopePresentation;
  operations: LinkDependencyClassifierOperations;
  /** 本次命令的 General 布局策略（--soft/--hard/--force）；省略时保持已有形态。 */
  generalLayoutPolicy?: GeneralLayoutPolicy;
}

export class LinkDependencyClassifier {
  async classify(request: LinkDependencyClassifierRequest): Promise<ClassifiedDependency[]> {
    debug(
      `[link-classifier] 分类开始: config=${request.configPath}, store=${request.storePath}, ` +
        `dependencies=${request.dependencies.length}, platforms=${request.platforms.join(',') || 'none'}, ` +
        `varKeys=${formatVariableKeys(request.vars)}, repairStore=${request.repairStore}, ` +
        `upgradeLegacy=${request.upgradeLegacy}, unverifiedLocalStrategy=${request.unverifiedLocalStrategy}`
    );
    try {
      const result = await this.classifyDependencies(request);
      const statusCounts = result.reduce<Record<string, number>>((counts, item) => {
        counts[item.status] = (counts[item.status] ?? 0) + 1;
        return counts;
      }, {});
      debug(
        `[link-classifier] 分类完成: config=${request.configPath}, ` +
          `dependencies=${request.dependencies.length}, results=${result.length}, ` +
          `statusCounts=${JSON.stringify(statusCounts)}`
      );
      return result;
    } catch (classificationError) {
      debug(
        `[link-classifier] 分类失败: config=${request.configPath}, store=${request.storePath}, ` +
          `dependencies=${request.dependencies.length}, platforms=${request.platforms.join(',') || 'none'}, ` +
          `error=${classificationError instanceof Error ? classificationError.message : String(classificationError)}, ` +
          'action=propagate-and-stop'
      );
      throw classificationError;
    }
  }

  private async classifyDependencies(
    request: LinkDependencyClassifierRequest
  ): Promise<ClassifiedDependency[]> {
    const {
      registry,
      storePath,
      unverifiedLocalStrategy,
      dependencies,
      configPath,
      platforms,
      vars,
      repairStore,
      upgradeLegacy,
      presentation,
      operations,
      generalLayoutPolicy,
    } = request;
    const result: ClassifiedDependency[] = [];
    const thirdPartyDir = path.dirname(configPath);
    const primaryPlatform = platforms[0];

    for (const dependency of dependencies) {
      try {
      const localPath = path.join(thirdPartyDir, dependency.libName);
      const storeLibPath = store.getLibraryPath(
        storePath,
        dependency.libName,
        dependency.commit,
        primaryPlatform
      );
      const blockedPlatforms = operations.resolveBlockedPlatforms(
        dependency,
        platforms,
        vars
      );
      const requestedPlatforms = platforms.filter(
        (platform) => !blockedPlatforms.includes(platform)
      );

      operations.assertRepairAllowed(dependency, 'classify-dependency');
      const requestedState = await operations.resolveRequestedStoreState(
        dependency,
        requestedPlatforms,
        'top-level-existing',
        vars
      );
      const library = registry.getLibrary(
        registry.getLibraryKey(dependency.libName, dependency.commit)
      );
      const verification = await operations.verifyExistingPlatforms(
        dependency,
        requestedState.actualExisting,
        'top-level-existing'
      );
      let existing = upgradeLegacy
        ? verification.valid
        : [...new Set([...verification.valid, ...verification.legacy])];
      const repairRequiredPlatforms = [
        ...new Set([
          ...requestedState.registeredMissing,
          ...verification.corrupted,
          ...verification.repairRequired,
          ...(upgradeLegacy ? verification.legacy : []),
        ]),
      ];
      if (
        repairStore &&
        (verification.corrupted.length > 0 || verification.repairRequired.length > 0)
      ) {
        debug(
          `[link-integrity] 平台损坏内容延期替换: lib=${dependency.libName}, ` +
            `commit=${dependency.commit}, ` +
            `platforms=${[
              ...new Set([
                ...verification.corrupted,
                ...verification.repairRequired,
              ]),
            ].join(',')}, action=download-then-replace`
        );
      }

      let generalNeedsRefresh = false;
      let generalLegacy = false;
      if (library?.isGeneral === true && requestedState.actualExisting.length === 0) {
        const generalState = await operations.verifyGeneralStoreState(
          dependency,
          'top-level-existing'
        );
        generalLegacy = generalState.legacy;
        generalNeedsRefresh = repairStore
          ? await operations.prepareGeneralStoreRepair(
              dependency,
              repairRequiredPlatforms,
              upgradeLegacy,
              'top-level-existing',
              generalState
            )
          : false;
      }

      const sharedRepairCandidates = [
        ...new Set([
          ...requestedState.actualExisting,
          ...requestedState.registeredMissing,
        ]),
      ];
      const addingPlatform = upgradeLegacy && requestedPlatforms.length > 0 && requestedState.layout === 'platforms';
      if (repairStore && (sharedRepairCandidates.length > 0 || addingPlatform)) {
        const sharedRepairPlatforms = await operations.prepareSharedStoreRepair(
          dependency,
          sharedRepairCandidates,
          repairRequiredPlatforms,
          upgradeLegacy,
          'top-level-existing'
        );
        existing = existing.filter(
          (platform) => !sharedRepairPlatforms.includes(platform)
        );
      }

      const isGeneral = generalNeedsRefresh
        ? false
        : await operations.resolveGeneralState(
            dependency,
            requestedPlatforms,
            'top-level-existing',
            vars
          );
      const inStore = existing.length > 0 || isGeneral;
      if (repairStore && requestedState.satisfiedRequested.length > 0) {
        operations.clearSatisfiedUnavailablePlatforms(
          dependency,
          requestedState.satisfiedRequested
        );
      }

      const expectedTarget = isGeneral
        ? path.join(storePath, dependency.libName, dependency.commit, '_shared')
        : storeLibPath;
      const pathStatus = await linker.getPathStatus(localPath, expectedTarget);
      let status: DependencyStatus;

      if (inStore) {
        const storeCommitPath = path.join(
          storePath,
          dependency.libName,
          dependency.commit
        );
        status = await this.classifyExistingLink(
          localPath,
          storeCommitPath,
          isGeneral,
          existing,
          generalLayoutPolicy
        );
      } else if (pathStatus === 'directory') {
        const localEntries = await fs.readdir(localPath, { withFileTypes: true });
        const hasPlatformSymlink = localEntries.some(
          (entry) =>
            entry.isSymbolicLink() && KNOWN_PLATFORM_VALUES.includes(entry.name)
        );
        if (
          operations.requiresDownloadedRepair(
            dependency,
            localPath,
            repairRequiredPlatforms,
            'classify-dependency'
          ) ||
          hasPlatformSymlink
        ) {
          status = DependencyStatus.MISSING;
        } else {
          status = await this.classifyLocalDirectory(
            dependency,
            localPath,
            unverifiedLocalStrategy,
            presentation
          );
        }
      } else {
        status = DependencyStatus.MISSING;
      }

      const legacyIntegrityPlatforms = [
        ...new Set([
          ...verification.legacy,
          ...(requestedState.legacyShared ? [SHARED_PLATFORM] : []),
          ...(generalLegacy ? [GENERAL_PLATFORM] : []),
        ]),
      ];
      const classified: ClassifiedDependency = {
        dependency,
        status,
        localPath,
        storePath: storeLibPath,
        repairRequiredPlatforms,
        legacyIntegrityPlatforms,
      };
      result.push(classified);
      debug(
        `[link-classifier] 依赖分类结果: config=${configPath}, lib=${dependency.libName}, ` +
          `commit=${dependency.commit}, requested=${requestedPlatforms.join(',') || 'none'}, ` +
          `blocked=${blockedPlatforms.join(',') || 'none'}, layout=${requestedState.layout}, ` +
          `physical=${requestedState.physicalPlatforms.join(',') || 'none'}, ` +
          `registeredMissing=${requestedState.registeredMissing.join(',') || 'none'}, ` +
          `valid=${verification.valid.join(',') || 'none'}, corrupted=${verification.corrupted.join(',') || 'none'}, ` +
          `repairRequired=${repairRequiredPlatforms.join(',') || 'none'}, ` +
          `legacy=${legacyIntegrityPlatforms.join(',') || 'none'}, ` +
          `general=${isGeneral}, localPathStatus=${pathStatus}, status=${status}`
      );
      } catch (dependencyError) {
        debug(
          `[link-classifier] 依赖分类失败: config=${configPath}, store=${storePath}, ` +
            `lib=${dependency.libName}, commit=${dependency.commit}, ` +
            `requested=${platforms.join(',') || 'none'}, varKeys=${formatVariableKeys(vars)}, ` +
            `error=${dependencyError instanceof Error ? dependencyError.message : String(dependencyError)}, ` +
            'action=propagate-and-stop'
        );
        throw dependencyError;
      }
    }

    return result;
  }

  private async classifyExistingLink(
    localPath: string,
    storeCommitPath: string,
    isGeneral: boolean,
    existingPlatforms: string[],
    generalLayoutPolicy?: GeneralLayoutPolicy
  ): Promise<DependencyStatus> {
    const status = await classifyLinkStatus(
      localPath,
      storeCommitPath,
      isGeneral,
      existingPlatforms,
      generalLayoutPolicy
    );
    return {
      linked: DependencyStatus.LINKED,
      relink: DependencyStatus.RELINK,
      replace: DependencyStatus.REPLACE,
      link_new: DependencyStatus.LINK_NEW,
    }[status];
  }

  private async classifyLocalDirectory(
    dependency: ParsedDependency,
    localPath: string,
    unverifiedLocalStrategy: 'download' | 'absorb',
    presentation: LinkScopePresentation
  ): Promise<DependencyStatus> {
    const verification = await verifyLocalCommit(localPath, dependency.commit);
    if (verification.reason === 'match') return DependencyStatus.ABSORB;
    if (verification.reason === 'mismatch') {
      presentation.present({
        kind: 'dependency',
        action: 'local-commit-mismatch',
        libName: dependency.libName,
        commit: dependency.commit,
        actualCommit: verification.actualCommit,
      });
      return DependencyStatus.MISSING;
    }
    if (unverifiedLocalStrategy === 'absorb') {
      presentation.present({
        kind: 'dependency',
        action: 'local-unverified-absorbed',
        libName: dependency.libName,
        commit: dependency.commit,
      });
      return DependencyStatus.ABSORB;
    }
    presentation.present({
      kind: 'dependency',
      action: 'local-unverified-download',
      libName: dependency.libName,
      commit: dependency.commit,
    });
    return DependencyStatus.MISSING;
  }
}
