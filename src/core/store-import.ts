import type { Dirent } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import {
  getDirSize,
} from '../utils/fs-utils.js';
import { debug, error } from '../utils/logger.js';
import type { StoreEntry } from '../types/index.js';
import { detectLocalCommit } from '../utils/git.js';
import {
  GENERAL_PLATFORM,
  SHARED_PLATFORM,
  isPlatformDir,
  normalizePlatformValue,
} from './platform.js';
import type RegistryManager from './registry.js';
import {
  type AbsorbLocalResult,
  type AbsorbProgressOptions,
  type AbsorbResult,
  type NestedAbsorbInfo,
} from './store.js';
import { classifyIntegrityVersion } from './store-integrity.js';
import {
  StoreImportPlanner,
  type PlannedStoreImport,
  type PlannedStoreImportTarget,
  type RootRepositoryMetadataMode,
} from './store-import-planner.js';
import { OrdinaryStoreImportOperation } from './store-import-operation.js';
import { StoreReplacementOperation } from './store-replacement-operation.js';
import { StorePlatformToGeneralConversion } from './store-platform-to-general-conversion.js';
import { StoreGeneralToPlatformConversion } from './store-general-to-platform-conversion.js';
import { StoreRecoveryCoordinator } from './store-recovery-coordinator.js';
import {
  assertImportDestination,
  assertRepositoryMetadataIdentity,
  assertRepositoryMetadataCommit,
  assertNoUnknownIntegrityVersions,
  assertSafeImportRequest,
  assertSameSharedContent,
  directoryHasVisibleContent,
  pathExists,
  storeHasSharedContent,
  STORE_REPOSITORY_METADATA_ENTRY,
} from './store-mutation-support.js';

export interface StoreImportOptions extends AbsorbProgressOptions {
  libDir: string;
  libName: string;
  commit: string;
  branch?: string;
  url?: string;
  excludeDeleteDirs?: string[];
  sourceKind: 'download' | 'local';
  /** 仅在当前命令允许下载时更新历史 v1；缺失表示允许，用于独立导入调用。 */
  allowLegacyIntegrityUpgrade?: boolean;
  /** 上层完整性检查确认需要原子替换的已登记目标，仅接受本次平台与 _shared。 */
  replaceIntegrityTargets?: string[];
}

interface StoreImportServiceOptions {
  journalDir?: string;
}

export interface GeneralImportResult {
  sharedPath: string;
  added: boolean;
  nestedLibraries: NestedAbsorbInfo[];
}

export interface StoreLayoutConversionResult extends GeneralImportResult {
  transactionId: string;
  direction: 'platform-to-general' | 'general-to-platform';
  libName: string;
  commit: string;
  /** 外层项目事务提交后清理旧布局备份。 */
  finalize(): Promise<void>;
  /** 外层项目事务恢复 Registry 后恢复旧 Store 布局。 */
  rollback(): Promise<void>;
}

interface GeneralImportValidation {
  requestedReplacementTargets: Set<string>;
  generalEntry?: StoreEntry;
  reuseLegacyGeneral: boolean;
}

interface LibraryImportValidation {
  requestedReplacementTargets: Set<string>;
  rootRepositoryMetadataMode: RootRepositoryMetadataMode;
}

type StoreImportAncestry = ReadonlySet<string>;
type LibraryImportValidationRound = 'before-nested' | 'after-queue';

/** 只有本次会写入或 Store 中已经存在的共享目标，才能形成 `_shared` Registry 登记。 */
async function planHasMaterializedSharedContent(plan: PlannedStoreImport): Promise<boolean> {
  if (plan.targets.some((target) => target.kind === 'shared-entry')) return true;
  const skippedSharedTargets = plan.skippedTargets.filter(
    (target) => target.kind === 'shared-entry'
  );
  const existingStates = await Promise.all(
    skippedSharedTargets.map((target) => pathExists(target.targetPath))
  );
  return existingStates.some(Boolean);
}

/**
 * Store 导入采用前向恢复：内容先进入 Store 内暂存区，验证完成后才逐项原子提升。
 * 提升成功的缓存会先独立登记，项目链接失败时仍可作为无引用缓存保留。
 */
export class StoreImportService {
  private static readonly importQueues = new Map<string, Promise<void>>();
  private readonly planner: StoreImportPlanner;
  private readonly importOperation: OrdinaryStoreImportOperation;
  private readonly replacementOperation: StoreReplacementOperation;
  private readonly platformToGeneralConversion: StorePlatformToGeneralConversion;
  private readonly generalToPlatformConversion: StoreGeneralToPlatformConversion;
  private readonly recoveryCoordinator: StoreRecoveryCoordinator;

  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly options: StoreImportServiceOptions = {}
  ) {
    this.planner = new StoreImportPlanner(storePath);
    this.importOperation = new OrdinaryStoreImportOperation(registry, storePath, options);
    this.replacementOperation = new StoreReplacementOperation(registry, storePath, options);
    this.platformToGeneralConversion = new StorePlatformToGeneralConversion(
      registry,
      storePath,
      options
    );
    this.generalToPlatformConversion = new StoreGeneralToPlatformConversion(
      registry,
      storePath,
      options
    );
    this.recoveryCoordinator = new StoreRecoveryCoordinator(
      storePath,
      this.platformToGeneralConversion,
      this.generalToPlatformConversion,
      this.replacementOperation,
      this.importOperation,
      options
    );
  }

  async importLibrary(options: StoreImportOptions & { platforms: string[] }): Promise<AbsorbResult> {
    return this.importLibraryWithAncestry(options, new Set());
  }

  private async importLibraryWithAncestry(
    options: StoreImportOptions & { platforms: string[] },
    ancestry: StoreImportAncestry
  ): Promise<AbsorbResult> {
    const normalizedPlatforms = [...new Set(options.platforms.map(normalizePlatformValue))];
    await this.validateLibraryImportRequest(options, normalizedPlatforms, 'before-nested');
    const nextAncestry = this.extendImportAncestry(options, ancestry);
    // 嵌套库不能在持有父库队列时导入，否则并行的交叉依赖会形成等待环。
    const nestedLibraries = await this.importNestedDependencies(options, nextAncestry);
    return this.serializeImport(options, () =>
      this.importLibraryLocked(options, nestedLibraries)
    );
  }

  private async importLibraryLocked(
    options: StoreImportOptions & { platforms: string[] },
    nestedLibraries: NestedAbsorbInfo[]
  ): Promise<AbsorbResult> {
    const normalizedPlatforms = [...new Set(options.platforms.map(normalizePlatformValue))];
    const {
      requestedReplacementTargets,
      rootRepositoryMetadataMode,
    } = await this.validateLibraryImportRequest(
      options,
      normalizedPlatforms,
      'after-queue'
    );
    const allowLegacyIntegrityUpgrade = options.allowLegacyIntegrityUpgrade ?? true;
    const detectedLegacyPlatforms = normalizedPlatforms.filter((platform) => {
      const entry = this.registry.getStore(
        this.registry.getStoreKey(options.libName, options.commit, platform)
      );
      return entry !== undefined &&
        classifyIntegrityVersion(entry.integrityVersion) === 'legacy';
    });
    const sharedEntry = this.registry.getStore(
      this.registry.getStoreKey(options.libName, options.commit, SHARED_PLATFORM)
    );
    const sharedIsLegacy = sharedEntry !== undefined &&
      classifyIntegrityVersion(sharedEntry.integrityVersion) === 'legacy';
    const deferredLegacyPlatforms = allowLegacyIntegrityUpgrade ? [] : detectedLegacyPlatforms;
    const replacementPlatforms: string[] = [];
    if (allowLegacyIntegrityUpgrade) {
      for (const platform of new Set([
        ...detectedLegacyPlatforms,
        ...[...requestedReplacementTargets].filter((target) => target !== SHARED_PLATFORM),
      ])) {
        const entry = this.registry.getStore(
          this.registry.getStoreKey(options.libName, options.commit, platform)
        );
        const targetPath = path.join(this.storePath, options.libName, options.commit, platform);
        const targetExists = await pathExists(targetPath);
        if (entry && targetExists) {
          replacementPlatforms.push(platform);
        } else {
          debug(
            `[store-replacement] 替换目标转为缺失内容导入: lib=${options.libName}, ` +
            `commit=${options.commit}, platform=${platform}, registered=${Boolean(entry)}, ` +
            `targetExists=${targetExists}, action=import-without-predelete`
          );
        }
      }
    }
    const deferShared = sharedIsLegacy && !allowLegacyIntegrityUpgrade;
    const sharedTargetPath = path.join(this.storePath, options.libName, options.commit, SHARED_PLATFORM);
    const sharedTargetExists = await pathExists(sharedTargetPath);
    const replaceShared = allowLegacyIntegrityUpgrade && sharedEntry !== undefined &&
      sharedTargetExists &&
      (sharedIsLegacy || requestedReplacementTargets.has(SHARED_PLATFORM));
    const importMissingShared = requestedReplacementTargets.has(SHARED_PLATFORM) &&
      !sharedTargetExists;
    if (deferredLegacyPlatforms.length > 0 || deferShared) {
      debug(
        `[store-import] 历史内容更新延期: lib=${options.libName}, commit=${options.commit}, ` +
        `sourceKind=${options.sourceKind}, platforms=${deferredLegacyPlatforms.join(',') || 'none'}, ` +
        `shared=${deferShared ? 'v1' : 'current'}, reason=legacy-upgrade-disabled, ` +
        'action=keep-existing-content-and-registry'
      );
    }
    const needsReplacement = replacementPlatforms.length > 0 || replaceShared;
    let replacementPlan: PlannedStoreImport | undefined;
    if (needsReplacement) {
      // 下载请求可能携带已经存在且健康的平台，以便取得同一提交的共享根内容。
      // 替换规划只检查真正授权修改的平台；缺失平台由下方新增事务独立导入。
      replacementPlan = await this.planner.plan(
        options,
        replacementPlatforms,
        true,
        true,
        rootRepositoryMetadataMode
      );
    }
    const deferredLegacySet = new Set(deferredLegacyPlatforms);
    const platformsToImport: string[] = [];
    for (const platform of normalizedPlatforms) {
      const key = this.registry.getStoreKey(options.libName, options.commit, platform);
      const targetPath = path.join(this.storePath, options.libName, options.commit, platform);
      const entry = this.registry.getStore(key);
      const targetExists = await pathExists(targetPath);
      if (entry && targetExists) continue;
      if (deferredLegacySet.has(platform)) {
        debug(
          `[store-import] 历史平台缺失但更新权限关闭: lib=${options.libName}, ` +
          `commit=${options.commit}, platform=${platform}, registry=v1, ` +
          `targetExists=${targetExists}, sourceKind=${options.sourceKind}, ` +
          'action=keep-registry-and-defer-content'
        );
        continue;
      }
      platformsToImport.push(platform);
    }

    if (replacementPlan || importMissingShared) {
      let skippedPlatforms: string[] = [];
      if (platformsToImport.length > 0 || importMissingShared) {
        const additionPlan = await this.planner.plan(
          options,
          platformsToImport,
          false,
          !replaceShared,
          rootRepositoryMetadataMode
        );
        // v1 shared 必须由替换事务整目录处理，新增平台事务只导入独立平台目录。
        const additionTargets = replaceShared
          ? additionPlan.targets.filter((target) => target.kind !== 'shared-entry')
          : additionPlan.targets;
        const hasAdditionShared = !replaceShared &&
          await planHasMaterializedSharedContent(additionPlan);
        const additionRegistryPlatforms = [
          ...platformsToImport,
          ...(hasAdditionShared || (!replaceShared &&
            await storeHasSharedContent(this.storePath, options.libName, options.commit))
            ? [SHARED_PLATFORM]
            : []),
        ];
        const generalKey = this.registry.getStoreKey(
          options.libName,
          options.commit,
          GENERAL_PLATFORM
        );
        const removeStoreKeys = this.registry.getStore(generalKey) ? [generalKey] : [];
        await this.importOperation.execute({
          options,
          targets: additionTargets,
          registryPlatforms: additionRegistryPlatforms,
          removeStoreKeys,
        });
        skippedPlatforms = additionPlan.skippedTargets
          .filter((target) => target.kind === 'platform' && target.platform)
          .map((target) => target.platform!);
        debug(
          `[store-replacement] 缺失平台先行导入完成: lib=${options.libName}, ` +
          `commit=${options.commit}, platforms=${platformsToImport.join(',') || 'none'}, ` +
          `shared=${importMissingShared ? 'missing-imported' : 'unchanged'}, ` +
          'action=retain-existing-until-additions-committed'
        );
      }
      if (replacementPlan) {
        await this.replacementOperation.execute({
          options,
          plan: replacementPlan,
          platforms: replacementPlatforms,
          sharedPlatform: replaceShared ? SHARED_PLATFORM : undefined,
        });
      }
      return {
        platformPaths: Object.fromEntries(
          normalizedPlatforms.map((platform) => [
            platform,
            path.join(this.storePath, options.libName, options.commit, platform),
          ])
        ),
        sharedPath: path.join(this.storePath, options.libName, options.commit, '_shared'),
        skippedPlatforms,
        nestedLibraries,
      };
    }
    const planPlatforms = platformsToImport.length > 0
      ? platformsToImport
      : normalizedPlatforms.filter((platform) => !deferredLegacySet.has(platform));
    const plan = await this.planner.plan(
      options,
      planPlatforms,
      false,
      !deferShared,
      rootRepositoryMetadataMode
    );
    const hasPlannedShared = await planHasMaterializedSharedContent(plan);
    const registryPlatforms = [
      ...normalizedPlatforms.filter((platform) => !deferredLegacySet.has(platform)),
      ...(!deferShared && (hasPlannedShared ||
        (await storeHasSharedContent(this.storePath, options.libName, options.commit)))
        ? [SHARED_PLATFORM]
        : []),
    ];
    const generalKey = this.registry.getStoreKey(
      options.libName,
      options.commit,
      GENERAL_PLATFORM
    );
    const removeStoreKeys = this.registry.getStore(generalKey) ? [generalKey] : [];
    const addedTargets = plan.targets.length > 0 || registryPlatforms.length > 0 || removeStoreKeys.length > 0
      ? await this.importOperation.execute({
          options,
          targets: plan.targets,
          registryPlatforms,
          removeStoreKeys,
        })
      : [];

    const platformPaths: Record<string, string> = {};
    for (const target of addedTargets.filter((item) => item.kind === 'platform')) {
      if (target.platform) platformPaths[target.platform] = target.targetPath;
    }
    return {
      platformPaths,
      sharedPath: path.join(this.storePath, options.libName, options.commit, '_shared'),
      skippedPlatforms: plan.skippedTargets
        .filter((target) => target.kind === 'platform' && target.platform)
        .map((target) => target.platform!),
      nestedLibraries,
    };
  }

  async importGeneral(options: StoreImportOptions): Promise<GeneralImportResult> {
    return this.importGeneralWithAncestry(options, new Set());
  }

  /**
   * 将已登记的具体平台布局转换为 General。普通 importGeneral 继续拒绝类型冲突；
   * 只有已经迁移全部项目链接和项目登记的调用方可以进入此专用事务。
   */
  async convertPlatformLayoutToGeneral(
    options: StoreImportOptions,
    migratedProjectHashes: string[]
  ): Promise<StoreLayoutConversionResult> {
    await this.platformToGeneralConversion.preflight(options, migratedProjectHashes);
    // 同一提交的旧平台布局在首次导入时已经处理嵌套内容；这里仅修正父库布局，
    // 避免项目事务回滚时撤销嵌套登记却保留已经独立提交的嵌套 Store 内容。
    return this.serializeImport(options, () =>
      this.platformToGeneralConversion.execute(options, migratedProjectHashes, [])
    );
  }

  /** 将有引用的 General 布局转换为具体平台；项目目录和项目登记由外层项目事务管理。 */
  async convertGeneralLayoutToPlatforms(
    options: StoreImportOptions & { platforms: string[] },
    migratedProjectHashes: string[]
  ): Promise<StoreLayoutConversionResult> {
    const normalizedPlatforms = [...new Set(options.platforms.map(normalizePlatformValue))];
    await this.generalToPlatformConversion.preflight(options, normalizedPlatforms);
    // 旧 General 首次导入时已经处理过嵌套内容；布局转换只修改父库，避免父库回滚后
    // 留下已经独立提交的嵌套 Store 与 Registry 登记。
    return this.serializeImport(options, () =>
      this.generalToPlatformConversion.execute(
        options,
        normalizedPlatforms,
        migratedProjectHashes,
        []
      )
    );
  }

  private async importGeneralWithAncestry(
    options: StoreImportOptions,
    ancestry: StoreImportAncestry
  ): Promise<GeneralImportResult> {
    await this.validateGeneralImportRequest(options, 'before-nested');
    const nextAncestry = this.extendImportAncestry(options, ancestry);
    // General 与平台库使用同一套嵌套导入规则，避免命令层按内容类型分别补登记。
    const nestedLibraries = await this.importNestedDependencies(options, nextAncestry);
    return this.serializeImport(options, () =>
      this.importGeneralLocked(options, nestedLibraries)
    );
  }

  private async importGeneralLocked(
    options: StoreImportOptions,
    nestedLibraries: NestedAbsorbInfo[]
  ): Promise<GeneralImportResult> {
    const validation = await this.validateGeneralImportRequest(options, 'after-queue');
    const baseDir = path.join(this.storePath, options.libName, options.commit);
    const sharedPath = path.join(baseDir, '_shared');
    const sourceShared = path.join(options.libDir, '_shared');
    const sourcePath = (await pathExists(sourceShared)) ? sourceShared : options.libDir;
    const target: PlannedStoreImportTarget = { kind: 'general', sourcePath, targetPath: sharedPath };
    let added = true;
    const {
      requestedReplacementTargets,
      generalEntry,
      reuseLegacyGeneral,
    } = validation;
    if (reuseLegacyGeneral) {
      debug(
        `[store-import] General 历史内容更新延期: lib=${options.libName}, ` +
        `commit=${options.commit}, sourceKind=${options.sourceKind}, ` +
        `target=${sharedPath}, targetUsable=true, ` +
        'integrityVersion=1, reason=legacy-upgrade-disabled, action=keep-existing-content-and-registry'
      );
      return { sharedPath, added: false, nestedLibraries };
    }
    const sharedExists = await pathExists(sharedPath);
    const replaceGeneral = generalEntry !== undefined &&
      sharedExists &&
      (classifyIntegrityVersion(generalEntry.integrityVersion) === 'legacy' ||
        requestedReplacementTargets.has(GENERAL_PLATFORM));
    if (replaceGeneral) {
      await this.replacementOperation.execute({
        options,
        plan: { targets: [target], skippedTargets: [] },
        platforms: [],
        sharedPlatform: GENERAL_PLATFORM,
      });
      return { sharedPath, added: true, nestedLibraries };
    }

    const sharedKey = this.registry.getStoreKey(options.libName, options.commit, SHARED_PLATFORM);
    const removeStoreKeys = this.registry.getStore(sharedKey) ? [sharedKey] : [];
    if (sharedExists) {
      let comparison: Awaited<ReturnType<typeof assertSameSharedContent>>;
      try {
        comparison = await assertSameSharedContent(sourcePath, sharedPath, options.commit);
      } catch (err) {
        error(
          `[store-import] General 复用核对失败: lib=${options.libName}, ` +
          `commit=${options.commit}, source=${sourcePath}, target=${sharedPath}, ` +
          `message=${(err as Error).message}, ` +
          'storeMutation=none, registryMutation=none, action=preserve-existing-and-stop'
        );
        throw err;
      }
      added = false;
      debug(
        `[store-import] General 目标已存在且共享业务内容一致: lib=${options.libName}, ` +
        `commit=${options.commit}, source=${sourcePath}, target=${sharedPath}, ` +
        `repositoryMetadata=${comparison.repositoryMetadata}`
      );
    } else {
      await this.importOperation.execute({
        options,
        targets: [target],
        registryPlatforms: [GENERAL_PLATFORM],
        removeStoreKeys,
      });
    }
    if (!added) {
      await this.importOperation.execute({
        options,
        targets: [],
        registryPlatforms: [GENERAL_PLATFORM],
        removeStoreKeys,
      });
    }
    return { sharedPath, added, nestedLibraries };
  }

  /**
   * General 父库检查在嵌套处理前和进入本库队列后各执行一次。前一次保证
   * 被保护或不合法的父库不会产生嵌套写入，后一次确认排队期间状态没有变化。
   */
  private async validateGeneralImportRequest(
    options: StoreImportOptions,
    round: LibraryImportValidationRound
  ): Promise<GeneralImportValidation> {
    const stopAction = round === 'before-nested'
      ? 'stop-before-nested-import'
      : 'stop-before-parent-write';
    debug(
      `[store-import] General 导入预检开始: round=${round}, lib=${options.libName}, ` +
      `commit=${options.commit}, source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
      `allowLegacyIntegrityUpgrade=${options.allowLegacyIntegrityUpgrade ?? true}, ` +
      `replaceTargets=${options.replaceIntegrityTargets?.join(',') || 'none'}`
    );
    assertSafeImportRequest(this.storePath, options);
    await assertImportDestination(this.storePath, options, [], true);
    assertNoUnknownIntegrityVersions(this.registry, options.libName, options.commit);

    const sourceShared = path.join(options.libDir, SHARED_PLATFORM);
    const sourceRoot = (await pathExists(sourceShared)) ? sourceShared : options.libDir;
    const sourceRepositoryMetadata = path.join(
      sourceRoot,
      STORE_REPOSITORY_METADATA_ENTRY
    );
    if (await pathExists(sourceRepositoryMetadata)) {
      try {
        const sourceCommit = await assertRepositoryMetadataCommit(
          sourceRoot,
          options.commit,
          'source'
        );
        debug(
          `[store-import] General 来源 Git 元数据身份确认完成: round=${round}, ` +
          `lib=${options.libName}, ` +
          `commit=${options.commit}, source=${sourceRoot}, sourceCommit=${sourceCommit}, ` +
          'action=continue-general-import-validation'
        );
      } catch (err) {
        error(
          `[store-import] General 来源 Git 元数据身份确认失败: round=${round}, ` +
          `lib=${options.libName}, ` +
          `commit=${options.commit}, source=${sourceRoot}, ` +
          `message=${(err as Error).message}, storeMutation=none, registryMutation=none, ` +
          `action=${stopAction}`
        );
        throw err;
      }
    }

    const existingConcretePlatforms = this.registry
      .getLibraryStoreKeys(options.libName, options.commit)
      .map((key) => this.registry.getStore(key))
      .filter(
        (entry): entry is StoreEntry =>
          entry !== undefined &&
          entry.platform !== GENERAL_PLATFORM &&
          entry.platform !== SHARED_PLATFORM
    );
    if (existingConcretePlatforms.length > 0) {
      error(
        `[store-import] General 导入预检失败: round=${round}, lib=${options.libName}, ` +
        `commit=${options.commit}, registeredPlatforms=${existingConcretePlatforms
          .map((entry) => entry.platform)
          .join(',')}, reason=registered-platform-content, action=${stopAction}`
      );
      throw new Error(
        `Store 已登记平台内容，拒绝转换为 General: ${options.libName}@${options.commit}`
      );
    }

    const allowLegacyIntegrityUpgrade = options.allowLegacyIntegrityUpgrade ?? true;
    const requestedReplacementTargets = new Set(
      (options.replaceIntegrityTargets ?? []).map(normalizePlatformValue)
    );
    const invalidReplacementTargets = [...requestedReplacementTargets].filter(
      (platform) => platform !== GENERAL_PLATFORM
    );
    if (invalidReplacementTargets.length > 0) {
      error(
        `[store-import] General 导入预检失败: round=${round}, lib=${options.libName}, ` +
        `commit=${options.commit}, replaceTargets=${[...requestedReplacementTargets].join(',')}, ` +
        `invalidTargets=${invalidReplacementTargets.join(',')}, ` +
        `reason=invalid-replacement-target, action=${stopAction}`
      );
      throw new Error(
        `General Store 替换目标不属于本次导入: ${invalidReplacementTargets.join(', ')}`
      );
    }
    if (requestedReplacementTargets.size > 0 && !allowLegacyIntegrityUpgrade) {
      error(
        `[store-import] General 导入预检失败: round=${round}, lib=${options.libName}, ` +
        `commit=${options.commit}, replaceTargets=${[...requestedReplacementTargets].join(',')}, ` +
        'allowLegacyIntegrityUpgrade=false, reason=replacement-disabled, ' +
        `action=${stopAction}`
      );
      throw new Error('下载更新权限关闭时不能替换 General 完整性目标');
    }

    const generalEntry = this.registry.getStore(
      this.registry.getStoreKey(options.libName, options.commit, GENERAL_PLATFORM)
    );
    const reuseLegacyGeneral = Boolean(
      generalEntry &&
      classifyIntegrityVersion(generalEntry.integrityVersion) === 'legacy' &&
      !allowLegacyIntegrityUpgrade
    );
    if (reuseLegacyGeneral) {
      const sharedPath = path.join(
        this.storePath,
        options.libName,
        options.commit,
        SHARED_PLATFORM
      );
      if (!(await directoryHasVisibleContent(sharedPath))) {
        error(
          `[store-import] General 历史内容不可用: round=${round}, lib=${options.libName}, ` +
          `commit=${options.commit}, sourceKind=${options.sourceKind}, target=${sharedPath}, ` +
          'targetUsable=false, reason=legacy-content-missing-or-empty-and-upgrade-disabled, ' +
          `action=${stopAction}`
        );
        throw new Error(
          `Store 历史 General 内容缺失或为空且更新权限关闭: ${options.libName}@${options.commit}`
        );
      }
    }

    debug(
      `[store-import] General 导入预检通过: round=${round}, lib=${options.libName}, ` +
      `commit=${options.commit}, registeredGeneral=${generalEntry !== undefined}, ` +
      `reuseLegacyGeneral=${reuseLegacyGeneral}, ` +
      `replaceTargets=${[...requestedReplacementTargets].join(',') || 'none'}, output=continue`
    );
    return {
      requestedReplacementTargets,
      generalEntry,
      reuseLegacyGeneral,
    };
  }

  private async serializeImport<T>(options: StoreImportOptions, operation: () => Promise<T>): Promise<T> {
    const key = `${options.libName}\0${options.commit}`;
    const queuedBehindPrevious = StoreImportService.importQueues.has(key);
    const previous = StoreImportService.importQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    StoreImportService.importQueues.set(key, tail);
    debug(
      `[store-import] 等待导入队列: lib=${options.libName}, commit=${options.commit}, ` +
      `source=${options.libDir}, queuedBehindPrevious=${queuedBehindPrevious}`
    );
    await previous;
    debug(
      `[store-import] 取得导入队列: lib=${options.libName}, commit=${options.commit}, ` +
      `source=${options.libDir}, queuedBehindPrevious=${queuedBehindPrevious}`
    );
    try {
      return await operation();
    } finally {
      release();
      if (StoreImportService.importQueues.get(key) === tail) {
        StoreImportService.importQueues.delete(key);
      }
      debug(
        `[store-import] 释放导入队列: lib=${options.libName}, commit=${options.commit}, ` +
        `source=${options.libDir}, queueRetained=${StoreImportService.importQueues.has(key)}`
      );
    }
  }

  private extendImportAncestry(
    options: Pick<StoreImportOptions, 'libName' | 'commit'>,
    ancestry: StoreImportAncestry
  ): StoreImportAncestry {
    const key = `${options.libName}\0${options.commit}`;
    if (ancestry.has(key)) {
      const chain = [
        ...[...ancestry].map((item) => item.replace('\0', '@')),
        `${options.libName}@${options.commit}`,
      ];
      error(
        `[store-import] 嵌套依赖循环: lib=${options.libName}, commit=${options.commit}, ` +
        `chain=${chain.join(' -> ')}, action=stop-before-queue`
      );
      throw new Error(`Store 嵌套依赖形成循环: ${chain.join(' -> ')}`);
    }
    return new Set([...ancestry, key]);
  }

  /**
   * 父库预检会在嵌套处理前和进入本库队列后各执行一次：第一次阻止非法输入产生
   * 来源读取或嵌套写入，第二次确认排队期间 Registry 与 Store 状态没有越过保护边界。
   */
  private async validateLibraryImportRequest(
    options: StoreImportOptions & { platforms: string[] },
    normalizedPlatforms: string[],
    round: LibraryImportValidationRound
  ): Promise<LibraryImportValidation> {
    debug(
      `[store-import] 平台导入预检开始: round=${round}, lib=${options.libName}, ` +
      `commit=${options.commit}, sourceKind=${options.sourceKind}, source=${options.libDir}, ` +
      `platforms=${normalizedPlatforms.join(',') || 'none'}, ` +
      `replaceTargets=${options.replaceIntegrityTargets?.join(',') || 'none'}`
    );
    try {
      assertSafeImportRequest(this.storePath, options, normalizedPlatforms);
      await assertImportDestination(this.storePath, options, normalizedPlatforms, true);
      assertNoUnknownIntegrityVersions(this.registry, options.libName, options.commit);
      const allowLegacyIntegrityUpgrade = options.allowLegacyIntegrityUpgrade ?? true;
      const requestedReplacementTargets = new Set(
        (options.replaceIntegrityTargets ?? []).map((target) =>
          target === SHARED_PLATFORM ? target : normalizePlatformValue(target)
        )
      );
      const invalidReplacementTargets = [...requestedReplacementTargets].filter(
        (target) => target !== SHARED_PLATFORM && !normalizedPlatforms.includes(target)
      );
      if (invalidReplacementTargets.length > 0) {
        throw new Error(
          `Store 替换目标不属于本次导入: ${invalidReplacementTargets.join(', ')}`
        );
      }
      if (requestedReplacementTargets.size > 0 && !allowLegacyIntegrityUpgrade) {
        throw new Error('下载更新权限关闭时不能替换 Store 完整性目标');
      }

      const sharedPath = path.join(
        this.storePath,
        options.libName,
        options.commit,
        SHARED_PLATFORM
      );
      const repositoryMetadata = await assertRepositoryMetadataIdentity(
        options.libDir,
        sharedPath,
        options.commit
      );
      const commitRoot = path.join(this.storePath, options.libName, options.commit);
      const physicalEntries = await fs.readdir(commitRoot, { withFileTypes: true }).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return [];
          throw err;
        }
      );
      const registeredPlatforms = this.registry.getLibraryStoreKeys(
        options.libName,
        options.commit
      ).map((key) => this.registry.getStore(key)?.platform)
        .filter((platform): platform is string => platform !== undefined);
      const physicalPlatforms = physicalEntries
        .filter((entry) => entry.isDirectory() && isPlatformDir(entry.name))
        .map((entry) => normalizePlatformValue(entry.name));
      const storeVersionEstablished = registeredPlatforms.length > 0 || physicalPlatforms.length > 0;
      const rootRepositoryMetadataMode: RootRepositoryMetadataMode =
        requestedReplacementTargets.has(SHARED_PLATFORM)
          ? 'replace'
          : storeVersionEstablished
            ? 'preserve'
            : 'import';
      debug(
        `[store-import] 平台 Git 元数据身份确认完成: round=${round}, ` +
        `lib=${options.libName}, commit=${options.commit}, source=${options.libDir}, ` +
        `target=${sharedPath}, sourcePresent=${repositoryMetadata.sourcePresent}, ` +
        `targetPresent=${repositoryMetadata.targetPresent}, ` +
        `sourceCommit=${repositoryMetadata.sourceCommit ?? 'missing'}, ` +
        `targetCommit=${repositoryMetadata.targetCommit ?? 'missing'}, ` +
        `registeredPlatforms=${registeredPlatforms.join(',') || 'none'}, ` +
        `physicalPlatforms=${physicalPlatforms.join(',') || 'none'}, ` +
        `storeVersionEstablished=${storeVersionEstablished}, ` +
        `metadataMode=${rootRepositoryMetadataMode}`
      );

      const generalEntry = this.registry.getStore(
        this.registry.getStoreKey(options.libName, options.commit, GENERAL_PLATFORM)
      );
      if (
        !allowLegacyIntegrityUpgrade &&
        generalEntry !== undefined &&
        classifyIntegrityVersion(generalEntry.integrityVersion) === 'legacy'
      ) {
        debug(
          `[store-import] 历史 General 导入已停止: lib=${options.libName}, ` +
          `commit=${options.commit}, sourceKind=${options.sourceKind}, ` +
          'integrityVersion=1, reason=legacy-upgrade-disabled, action=keep-existing-general'
        );
        throw new Error(
          `${options.libName} (${options.commit.slice(0, 7)}) 使用历史 General 缓存，` +
          '下载关闭时无法转换为平台缓存'
        );
      }
      debug(
        `[store-import] 平台导入预检通过: round=${round}, lib=${options.libName}, ` +
        `commit=${options.commit}, source=${options.libDir}, ` +
        `platforms=${normalizedPlatforms.join(',') || 'none'}, ` +
        `replaceTargets=${[...requestedReplacementTargets].join(',') || 'none'}, ` +
        `rootRepositoryMetadataMode=${rootRepositoryMetadataMode}, output=continue`
      );
      return { requestedReplacementTargets, rootRepositoryMetadataMode };
    } catch (err) {
      error(
        `[store-import] 平台导入预检失败: round=${round}, lib=${options.libName}, ` +
        `commit=${options.commit}, sourceKind=${options.sourceKind}, source=${options.libDir}, ` +
        `platforms=${normalizedPlatforms.join(',') || 'none'}, ` +
        `replaceTargets=${options.replaceIntegrityTargets?.join(',') || 'none'}, ` +
        `message=${(err as Error).message}, ` +
        `action=${round === 'before-nested' ? 'stop-before-nested-import' : 'stop-before-parent-write'}`
      );
      throw err;
    }
  }

  /**
   * 在父库进入串行队列前完成嵌套库导入。父库规划阶段随后只读取本地来源并生成
   * 本库目标，避免父库队列与嵌套库队列之间形成跨任务等待环。
   */
  private async importNestedDependencies(
    options: StoreImportOptions,
    ancestry: StoreImportAncestry
  ): Promise<NestedAbsorbInfo[]> {
    const entries = await fs.readdir(options.libDir, { withFileTypes: true });
    const dependencies = entries.find(
      (entry) => entry.isDirectory() && entry.name === 'dependencies'
    );
    if (!dependencies) return [];

    const dependenciesPath = path.join(options.libDir, dependencies.name);
    const dependencyEntries = await fs.readdir(dependenciesPath, { withFileTypes: true });
    const nestedLibraries: NestedAbsorbInfo[] = [];
    debug(
      `[store-import] 嵌套依赖预处理开始: parent=${options.libName}, ` +
      `commit=${options.commit}, source=${dependenciesPath}, candidates=${dependencyEntries.length}`
    );
    for (const dependencyEntry of dependencyEntries) {
      if (!dependencyEntry.isDirectory()) continue;
      const dependencySource = path.join(dependenciesPath, dependencyEntry.name);
      const nestedCommit = await detectLocalCommit(dependencySource);
      if (!nestedCommit) continue;
      try {
        const nested = await this.importLocalLibraryWithAncestry({
          libDir: dependencySource,
          libName: dependencyEntry.name,
          commit: nestedCommit,
          branch: '',
          url: '',
          sourceKind: options.sourceKind,
          allowLegacyIntegrityUpgrade: options.allowLegacyIntegrityUpgrade,
        }, ancestry);
        nestedLibraries.push({
          libName: dependencyEntry.name,
          commit: nestedCommit,
          platforms: nested.platforms,
          isGeneral: nested.isGeneral,
          size: nested.size,
        });
        nestedLibraries.push(...nested.nestedLibraries);
      } catch (err) {
        error(
          `[store-import] 嵌套导入失败: parent=${options.libName}, ` +
          `nested=${dependencyEntry.name}, commit=${nestedCommit}, ` +
          `source=${dependencySource}, message=${(err as Error).message}`
        );
        throw err;
      }
    }
    debug(
      `[store-import] 嵌套依赖预处理完成: parent=${options.libName}, ` +
      `commit=${options.commit}, imported=${nestedLibraries.length}`
    );
    return nestedLibraries;
  }

  async importLocalLibrary(options: StoreImportOptions): Promise<AbsorbLocalResult> {
    return this.importLocalLibraryWithAncestry(options, new Set());
  }

  private async importLocalLibraryWithAncestry(
    options: StoreImportOptions,
    ancestry: StoreImportAncestry
  ): Promise<AbsorbLocalResult> {
    assertSafeImportRequest(this.storePath, options);
    assertNoUnknownIntegrityVersions(this.registry, options.libName, options.commit);
    debug(
      `[store-import] 本地嵌套导入开始: lib=${options.libName}, commit=${options.commit}, ` +
      `source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
      `allowLegacyIntegrityUpgrade=${options.allowLegacyIntegrityUpgrade ?? true}`
    );
    const existingEntries = this.registry
      .getLibraryStoreKeys(options.libName, options.commit)
      .map((key) => this.registry.getStore(key))
      .filter((entry): entry is StoreEntry => entry !== undefined);
    const existingLegacy = existingEntries.filter(
      (entry) => classifyIntegrityVersion(entry.integrityVersion) === 'legacy'
    );
    const entries = await fs.readdir(options.libDir, { withFileTypes: true });
    const platforms = entries
      .filter((entry) => entry.isDirectory() && isPlatformDir(entry.name))
      .map((entry) => normalizePlatformValue(entry.name));
    const storeLinkedPlatforms = await this.resolveStoreLinkedPlatforms(
      options,
      entries,
      existingEntries
    );

    if (storeLinkedPlatforms.length > 0) {
      if (platforms.length > 0) {
        error(
          `[store-import] 本地嵌套平台形态混合: lib=${options.libName}, commit=${options.commit}, ` +
          `source=${options.libDir}, physicalPlatforms=${platforms.join(',')}, ` +
          `storeLinkedPlatforms=${storeLinkedPlatforms.join(',')}, action=stop-before-import`
        );
        throw new Error(
          `嵌套依赖同时包含实体平台目录和指向 Store 的平台链接: ` +
          `${options.libName}@${options.commit} (${options.libDir})`
        );
      }
      // 来源是 td 之前链接出的平台容器，内容已在 Store 中登记，直接复用登记结果。
      this.extendImportAncestry(options, ancestry);
      await assertImportDestination(this.storePath, options, storeLinkedPlatforms, true);
      const reusedEntries = storeLinkedPlatforms.map(
        (platform) => existingEntries.find((entry) => entry.platform === platform)!
      );
      const size = reusedEntries.reduce((sum, entry) => sum + entry.size, 0);
      debug(
        `[store-import] 本地嵌套导入复用 Store 链接: lib=${options.libName}, ` +
        `commit=${options.commit}, source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
        `platforms=${storeLinkedPlatforms.join(',')}, size=${size}, isGeneral=false, ` +
        'action=reuse-registered-store-content'
      );
      return {
        isGeneral: false,
        platforms: storeLinkedPlatforms,
        size,
        nestedLibraries: [],
      };
    }

    if (
      options.allowLegacyIntegrityUpgrade === false &&
      existingLegacy.length > 0 &&
      platforms.length === 0
    ) {
      this.extendImportAncestry(options, ancestry);
      const isGeneral = existingEntries.some((entry) => entry.platform === GENERAL_PLATFORM);
      const concretePlatforms = existingEntries
        .filter(
          (entry) => entry.platform !== SHARED_PLATFORM && entry.platform !== GENERAL_PLATFORM
        )
        .map((entry) => entry.platform);
      // 复用也会把 Store 内容交给后续链接流程，必须采用与写入相同的物理边界检查。
      await assertImportDestination(this.storePath, options, concretePlatforms, true);
      const reusableEntries: StoreEntry[] = [];
      if (isGeneral) {
        const generalEntry = existingEntries.find(
          (entry) => entry.platform === GENERAL_PLATFORM
        );
        const sharedPath = path.join(
          this.storePath,
          options.libName,
          options.commit,
          SHARED_PLATFORM
        );
        if (generalEntry && await directoryHasVisibleContent(sharedPath)) {
          reusableEntries.push(generalEntry);
          debug(
            `[store-import] 本地嵌套历史 General 可复用: lib=${options.libName}, ` +
            `commit=${options.commit}, platform=${GENERAL_PLATFORM}, target=${sharedPath}, ` +
            `targetUsable=true, sourceKind=${options.sourceKind}`
          );
        } else {
          debug(
            `[store-import] 本地嵌套历史 General 未输出: lib=${options.libName}, ` +
            `commit=${options.commit}, platform=${GENERAL_PLATFORM}, target=${sharedPath}, ` +
            `targetUsable=false, sourceKind=${options.sourceKind}, ` +
            'reason=legacy-content-missing-or-empty-and-upgrade-disabled, action=omit-from-result'
          );
        }
      } else {
        for (const entry of existingEntries) {
          if (entry.platform === SHARED_PLATFORM || entry.platform === GENERAL_PLATFORM) continue;
          const targetPath = path.join(
            this.storePath,
            options.libName,
            options.commit,
            entry.platform
          );
          if (await directoryHasVisibleContent(targetPath)) {
            reusableEntries.push(entry);
            debug(
              `[store-import] 本地嵌套历史平台可复用: lib=${options.libName}, ` +
              `commit=${options.commit}, platform=${entry.platform}, target=${targetPath}, ` +
              `targetUsable=true, sourceKind=${options.sourceKind}`
            );
            continue;
          }
          debug(
            `[store-import] 本地嵌套历史平台未输出: lib=${options.libName}, ` +
            `commit=${options.commit}, platform=${entry.platform}, target=${targetPath}, ` +
            `targetUsable=false, sourceKind=${options.sourceKind}, ` +
            'reason=legacy-content-missing-or-empty-and-upgrade-disabled, action=omit-from-result'
          );
        }
      }
      const reusedPlatforms = reusableEntries.map((entry) => entry.platform);
      const outputIsGeneral = reusedPlatforms.includes(GENERAL_PLATFORM);
      const outputSize = reusableEntries.reduce((sum, entry) => sum + entry.size, 0);
      debug(
        `[store-import] 本地嵌套导入复用历史缓存: lib=${options.libName}, ` +
        `commit=${options.commit}, sourceKind=${options.sourceKind}, ` +
        `entries=${existingLegacy.map((entry) => `${entry.platform}:v1`).join(',')}, ` +
        `sourcePlatforms=none, output=${reusedPlatforms.join(',') || 'none'}, ` +
        `size=${outputSize}, isGeneral=${outputIsGeneral}, ` +
        'action=keep-physical-content-and-registry'
      );
      return {
        isGeneral: outputIsGeneral,
        platforms: reusedPlatforms,
        size: outputSize,
        nestedLibraries: [],
      };
    }

    if (platforms.length === 0) {
      const result = await this.importGeneralWithAncestry(options, ancestry);
      const size = await getDirSize(result.sharedPath);
      debug(
        `[store-import] 本地嵌套导入完成: lib=${options.libName}, commit=${options.commit}, ` +
        `source=${options.libDir}, sourceKind=${options.sourceKind}, platforms=${GENERAL_PLATFORM}, ` +
        `size=${size}, isGeneral=true, shared=${result.sharedPath}`
      );
      return {
        isGeneral: true,
        platforms: [GENERAL_PLATFORM],
        size,
        nestedLibraries: result.nestedLibraries,
      };
    }

    const result = await this.importLibraryWithAncestry({ ...options, platforms }, ancestry);
    const availablePlatforms: string[] = [];
    let size = 0;
    for (const platform of platforms) {
      const platformPath = path.join(this.storePath, options.libName, options.commit, platform);
      if (!(await directoryHasVisibleContent(platformPath))) {
        debug(
          `[store-import] 本地嵌套平台未输出: lib=${options.libName}, ` +
          `commit=${options.commit}, platform=${platform}, target=${platformPath}, ` +
          `targetExists=false, targetType=missing, sourceKind=${options.sourceKind}, ` +
          'reason=content-missing-after-import, action=omit-from-result'
        );
        continue;
      }
      availablePlatforms.push(platform);
      const existing = existingLegacy.find((entry) => entry.platform === platform);
      size += existing && options.allowLegacyIntegrityUpgrade === false
        ? existing.size
        : await getDirSize(platformPath);
    }
    debug(
      `[store-import] 本地嵌套导入完成: lib=${options.libName}, commit=${options.commit}, ` +
      `source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
      `platforms=${availablePlatforms.join(',') || 'none'}, size=${size}, isGeneral=false, ` +
      `nestedLibraries=${result.nestedLibraries.length}`
    );
    return {
      isGeneral: false,
      platforms: availablePlatforms,
      size,
      nestedLibraries: result.nestedLibraries,
    };
  }

  /**
   * 找出来源中指向本 Store 同库同版本平台目录的符号链接。td 链接出的平台容器
   * 会以这种形态出现在父库的 dependencies 下；只有链接目标与 Registry 登记都
   * 对得上时才视为可复用，指向本 Store 其它位置或未登记时停止，避免误判库类型。
   * 指向 Store 以外的链接保持原有处理。
   */
  private async resolveStoreLinkedPlatforms(
    options: StoreImportOptions,
    entries: Dirent[],
    existingEntries: StoreEntry[]
  ): Promise<string[]> {
    const candidates = entries.filter(
      (entry) => entry.isSymbolicLink() && isPlatformDir(entry.name)
    );
    if (candidates.length === 0) return [];
    const storeRoot = await fs.realpath(this.storePath).catch(() => path.resolve(this.storePath));
    const linked: string[] = [];
    for (const entry of candidates) {
      const platform = normalizePlatformValue(entry.name);
      const linkPath = path.join(options.libDir, entry.name);
      let target: string;
      try {
        target = await fs.realpath(linkPath);
      } catch {
        error(
          `[store-import] 本地嵌套平台链接失效: lib=${options.libName}, ` +
          `commit=${options.commit}, platform=${platform}, link=${linkPath}, ` +
          'action=stop-before-import'
        );
        throw new Error(`嵌套依赖的平台链接已失效: ${linkPath}`);
      }
      const relative = path.relative(storeRoot, target);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        debug(
          `[store-import] 本地嵌套平台链接不在 Store 内，按原规则处理: lib=${options.libName}, ` +
          `platform=${platform}, link=${linkPath}, target=${target}`
        );
        continue;
      }
      const expected = path.join(storeRoot, options.libName, options.commit, platform);
      const registered = existingEntries.some((item) => item.platform === platform);
      const usable = target === expected && registered && await directoryHasVisibleContent(target);
      debug(
        `[store-import] 本地嵌套平台 Store 链接核对: lib=${options.libName}, ` +
        `commit=${options.commit}, platform=${platform}, link=${linkPath}, target=${target}, ` +
        `expected=${expected}, registered=${registered}, usable=${usable}`
      );
      if (!usable) {
        error(
          `[store-import] 本地嵌套平台 Store 链接无法复用: lib=${options.libName}, ` +
          `commit=${options.commit}, platform=${platform}, target=${target}, ` +
          `expected=${expected}, registered=${registered}, action=stop-before-import`
        );
        throw new Error(
          `嵌套依赖的平台链接与 Store 登记不一致: ${linkPath} -> ${target}` +
          `（期望 ${expected}${registered ? '' : '，且 Registry 未登记'}）`
        );
      }
      linked.push(platform);
    }
    return linked;
  }

  static async recoverPending(
    registry: RegistryManager,
    storePath: string,
    options: StoreImportServiceOptions = {}
  ): Promise<number> {
    const service = new StoreImportService(registry, storePath, options);
    return service.recoveryCoordinator.recoverPending();
  }
}
