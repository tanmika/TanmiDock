import crypto from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import {
  copyDirWithProgress,
  getDirSize,
  getDirectoryIntegrity,
  verifyCopiedDirectory,
} from '../utils/fs-utils.js';
import { debug, error, warn } from '../utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../types/index.js';
import { detectLocalCommit } from '../utils/git.js';
import {
  GENERAL_PLATFORM,
  KNOWN_PLATFORM_VALUES,
  SHARED_PLATFORM,
  isPlatformDir,
  normalizePlatformValue,
} from './platform.js';
import type RegistryManager from './registry.js';
import {
  hasVisibleContent,
  type AbsorbLocalResult,
  type AbsorbProgressOptions,
  type AbsorbResult,
  type NestedAbsorbInfo,
} from './store.js';
import {
  StoreImportJournal,
  type StoreImportJournalData,
  type StoreImportJournalTarget,
  type StoreImportTargetIntegrity,
  type StoreImportTargetKind,
} from './store-import-journal.js';
import {
  StoreReplacementJournal,
  type StoreReplacementJournalData,
  type StoreReplacementTarget,
} from './store-replacement-journal.js';
import {
  StoreLayoutConversionJournal,
  type StoreLayoutConversionJournalData,
  type StoreLayoutConversionTarget,
} from './store-layout-conversion-journal.js';
import {
  StorePlatformLayoutConversionJournal,
  type StorePlatformLayoutConversionJournalData,
} from './store-platform-layout-conversion-journal.js';
import {
  classifyIntegrityVersion,
  findUnknownIntegrityStores,
} from './store-integrity.js';

export interface StoreImportOptions extends AbsorbProgressOptions {
  libDir: string;
  libName: string;
  commit: string;
  branch?: string;
  url?: string;
  sourceKind: 'download' | 'local';
  /** 仅在当前命令允许下载时更新历史 v1；缺失表示允许，用于独立导入调用。 */
  allowLegacyIntegrityUpgrade?: boolean;
  /** 上层完整性检查确认需要原子替换的已登记目标，仅接受本次平台与 _shared。 */
  replaceIntegrityTargets?: string[];
}

interface PlannedTarget {
  kind: StoreImportTargetKind;
  platform?: string;
  sourcePath: string;
  targetPath: string;
}

interface PlannedImport {
  targets: PlannedTarget[];
  skippedTargets: PlannedTarget[];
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

interface StoreLayoutConversionPlan {
  root: PhysicalStoreRoot;
  commitRoot: string;
  sourcePath: string;
  oldEntries: StoreEntry[];
  oldLibrary: LibraryInfo | null;
  targets: StoreLayoutConversionTarget[];
}

type StoreImportAncestry = ReadonlySet<string>;

const KNOWN_IMPORT_PLATFORMS = new Set(KNOWN_PLATFORM_VALUES);

function sameStringMembers(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  if (new Set(left).size !== left.length || new Set(right).size !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

interface PhysicalStoreRoot {
  logicalPath: string;
  physicalPath: string;
}

function isPathInside(root: string, target: string, allowEqual = true): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const comparableRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const comparableTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const relative = path.relative(comparableRoot, comparableTarget);
  if (relative === '') return allowEqual;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function pathsEqual(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

async function resolvePhysicalStoreRoot(storePath: string): Promise<PhysicalStoreRoot> {
  const logicalPath = path.resolve(storePath);
  const physicalPath = await fs.realpath(logicalPath);
  const stat = await fs.lstat(physicalPath);
  if (!stat.isDirectory()) throw new Error(`Store 根目录不是目录: ${storePath}`);
  return { logicalPath, physicalPath: path.resolve(physicalPath) };
}

/**
 * Store 配置目录本身可以是符号链接；进入其物理目录后，所有待写入的父级都必须是实体目录。
 * 这样可避免被替换的 commit、_shared、平台或暂存目录把删除和提升操作导向 Store 外部。
 */
async function assertSafeWritablePath(
  root: PhysicalStoreRoot,
  candidatePath: string,
  includeLeaf: boolean,
  context: string
): Promise<void> {
  const reject = (reason: string): never => {
    error(
      `[store-import] 写入边界验证失败: context=${context}, store=${root.logicalPath}, physicalStore=${root.physicalPath}, candidate=${candidatePath}, reason=${reason}`
    );
    throw new Error(reason);
  };
  if (!isPathInside(root.logicalPath, candidatePath)) {
    reject(`Store 写入路径超出根目录: ${candidatePath}`);
  }
  const relative = path.relative(root.logicalPath, path.resolve(candidatePath));
  const segments = relative.split(path.sep).filter(Boolean);
  const checkedSegments = includeLeaf ? segments : segments.slice(0, -1);
  let current = root.physicalPath;
  for (const segment of checkedSegments) {
    current = path.join(current, segment);
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      reject(`Store 写入父级包含符号链接: ${current}`);
    }
    if (!stat.isDirectory()) {
      reject(`Store 写入父级不是目录: ${current}`);
    }
  }
  debug(
    `[store-import] 写入边界验证完成: context=${context}, store=${root.logicalPath}, physicalStore=${root.physicalPath}, candidate=${candidatePath}`
  );
}

function assertSafeImportRequest(
  storePath: string,
  options: StoreImportOptions,
  platforms: string[] = []
): void {
  const reject = (reason: string): never => {
    error(
      `[store-import] 导入请求被拒绝: lib=${options.libName || 'empty'}, commit=${options.commit || 'empty'}, source=${options.libDir}, store=${storePath}, platforms=${platforms.join(',') || 'general'}, reason=${reason}`
    );
    throw new Error(`Store 导入请求不合法: ${reason}`);
  };

  if (
    !options.libName ||
    path.isAbsolute(options.libName) ||
    path.win32.isAbsolute(options.libName)
  ) {
    reject('库名必须是 Store 内的相对路径');
  }
  if (
    !options.commit ||
    options.commit === '.' ||
    options.commit === '..' ||
    path.isAbsolute(options.commit) ||
    path.win32.isAbsolute(options.commit) ||
    options.commit.includes('/') ||
    options.commit.includes('\\')
  ) {
    reject('commit 必须是单个路径段');
  }

  const resolvedStore = path.resolve(storePath);
  const libraryRoot = path.resolve(resolvedStore, options.libName);
  const commitRoot = path.resolve(libraryRoot, options.commit);
  if (
    !isPathInside(resolvedStore, libraryRoot, false) ||
    !isPathInside(resolvedStore, commitRoot, false)
  ) {
    reject('目标版本目录超出 Store');
  }
  const invalidPlatform = platforms.find((platform) => !KNOWN_IMPORT_PLATFORMS.has(platform));
  if (invalidPlatform) reject(`未知平台 ${invalidPlatform}`);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function directoryHasVisibleContent(targetPath: string): Promise<boolean> {
  try {
    if (!(await fs.lstat(targetPath)).isDirectory()) return false;
    return await hasVisibleContent(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function inspectPath(targetPath: string): Promise<StoreImportTargetIntegrity> {
  const stat = await fs.lstat(targetPath);
  if (stat.isSymbolicLink()) {
    const linkTarget = await fs.readlink(targetPath);
    return {
      kind: 'symlink',
      size: stat.size,
      contentHash: crypto.createHash('sha256').update(linkTarget).digest('hex'),
    };
  }
  if (stat.isDirectory()) {
    const integrity = await getDirectoryIntegrity(targetPath);
    return { kind: 'directory', ...integrity };
  }
  if (!stat.isFile()) throw new Error(`Store 导入不支持的文件类型: ${targetPath}`);
  return { kind: 'file', size: stat.size, contentHash: await hashFile(targetPath) };
}

export function storeImportContentsEqual(
  left: StoreImportTargetIntegrity,
  right: StoreImportTargetIntegrity
): boolean {
  if (left.kind !== right.kind || left.contentHash !== right.contentHash) return false;
  if (left.kind === 'directory') return left.fileCount === right.fileCount;
  if (left.kind === 'file') return left.size === right.size;
  return true;
}

function storeEntryMatchesDisk(recorded: StoreEntry, actual: StoreEntry): boolean {
  return (
    recorded.libName === actual.libName &&
    recorded.commit === actual.commit &&
    recorded.platform === actual.platform &&
    recorded.branch === actual.branch &&
    recorded.url === actual.url &&
    recorded.size === actual.size &&
    recorded.fileCount === actual.fileCount &&
    recorded.nodeCount === actual.nodeCount &&
    recorded.contentHash === actual.contentHash &&
    recorded.integrityVersion === actual.integrityVersion
  );
}

function assertJournalEntriesMatchDisk(
  data: StoreImportJournalData,
  actualEntries: StoreEntry[]
): void {
  const recordedByPlatform = new Map(data.storeEntries.map((entry) => [entry.platform, entry]));
  const actualByPlatform = new Map(actualEntries.map((entry) => [entry.platform, entry]));
  if (
    recordedByPlatform.size !== data.storeEntries.length ||
    actualByPlatform.size !== actualEntries.length ||
    recordedByPlatform.size !== actualByPlatform.size
  ) {
    error(
      `[store-import] 登记快照平台集合异常: transaction=${data.id}, recorded=${[...recordedByPlatform.keys()].join(',')}, actual=${[...actualByPlatform.keys()].join(',')}`
    );
    throw new Error(`Store 导入登记快照与磁盘平台集合不一致: transaction=${data.id}`);
  }
  for (const [platform, actual] of actualByPlatform) {
    const recorded = recordedByPlatform.get(platform);
    if (!recorded || !storeEntryMatchesDisk(recorded, actual)) {
      error(
        `[store-import] 登记快照核验失败: transaction=${data.id}, platform=${platform}, recordedSize=${recorded?.size ?? 'missing'}, actualSize=${actual.size}, recordedHash=${recorded?.contentHash ?? 'missing'}, actualHash=${actual.contentHash ?? 'missing'}`
      );
      throw new Error(
        `Store 导入登记快照与磁盘不一致: transaction=${data.id}, platform=${platform}`
      );
    }
  }
}

async function assertSameContent(sourcePath: string, targetPath: string): Promise<void> {
  const [sourceIntegrity, targetIntegrity] = await Promise.all([
    inspectPath(sourcePath),
    inspectPath(targetPath),
  ]);
  if (!storeImportContentsEqual(sourceIntegrity, targetIntegrity)) {
    throw new Error(`Store 目标已存在且内容不同，拒绝覆盖: ${targetPath}`);
  }
}

async function removeEmptyAncestors(startPath: string, stopPath: string): Promise<void> {
  let current = path.resolve(startPath);
  const stop = path.resolve(stopPath);
  while (current !== stop && current.startsWith(`${stop}${path.sep}`)) {
    try {
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

/**
 * Store 导入采用前向恢复：内容先进入 Store 内暂存区，验证完成后才逐项原子提升。
 * 提升成功的缓存会先独立登记，项目链接失败时仍可作为无引用缓存保留。
 */
export class StoreImportService {
  private static readonly importQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly options: StoreImportServiceOptions = {}
  ) {}

  async importLibrary(options: StoreImportOptions & { platforms: string[] }): Promise<AbsorbResult> {
    return this.importLibraryWithAncestry(options, new Set());
  }

  private async importLibraryWithAncestry(
    options: StoreImportOptions & { platforms: string[] },
    ancestry: StoreImportAncestry
  ): Promise<AbsorbResult> {
    const normalizedPlatforms = [...new Set(options.platforms.map(normalizePlatformValue))];
    await this.validateLibraryImportRequest(options, normalizedPlatforms);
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
    const requestedReplacementTargets = await this.validateLibraryImportRequest(
      options,
      normalizedPlatforms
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
    if (deferredLegacyPlatforms.length > 0 || deferShared) {
      debug(
        `[store-import] 历史内容更新延期: lib=${options.libName}, commit=${options.commit}, ` +
        `sourceKind=${options.sourceKind}, platforms=${deferredLegacyPlatforms.join(',') || 'none'}, ` +
        `shared=${deferShared ? 'v1' : 'current'}, reason=legacy-upgrade-disabled, ` +
        'action=keep-existing-content-and-registry'
      );
    }
    const needsReplacement = replacementPlatforms.length > 0 || replaceShared;
    let replacementPlan: PlannedImport | undefined;
    if (needsReplacement) {
      replacementPlan = await this.planLibraryImport(
        options,
        normalizedPlatforms,
        true,
        true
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

    if (replacementPlan) {
      let skippedPlatforms: string[] = [];
      const importMissingShared = !replaceShared &&
        requestedReplacementTargets.has(SHARED_PLATFORM) &&
        !sharedTargetExists;
      if (platformsToImport.length > 0 || importMissingShared) {
        const additionPlan = await this.planLibraryImport(
          options,
          platformsToImport,
          false,
          !replaceShared
        );
        // v1 shared 必须由替换事务整目录处理，新增平台事务只导入独立平台目录。
        const additionTargets = replaceShared
          ? additionPlan.targets.filter((target) => target.kind !== 'shared-entry')
          : additionPlan.targets;
        const hasAdditionShared = !replaceShared &&
          [...additionPlan.targets, ...additionPlan.skippedTargets].some(
            (target) => target.kind === 'shared-entry'
          );
        const additionRegistryPlatforms = [
          ...platformsToImport,
          ...(hasAdditionShared || (!replaceShared &&
            await this.hasSharedContent(options.libName, options.commit))
            ? [SHARED_PLATFORM]
            : []),
        ];
        const generalKey = this.registry.getStoreKey(
          options.libName,
          options.commit,
          GENERAL_PLATFORM
        );
        const removeStoreKeys = this.registry.getStore(generalKey) ? [generalKey] : [];
        await this.executePlan(
          options,
          additionTargets,
          additionRegistryPlatforms,
          removeStoreKeys
        );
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
      await this.replaceRegisteredTargets(
        options,
        replacementPlan,
        replacementPlatforms,
        replaceShared ? SHARED_PLATFORM : undefined
      );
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
    const plan = await this.planLibraryImport(
      options,
      planPlatforms,
      false,
      !deferShared
    );
    const hasPlannedShared = [...plan.targets, ...plan.skippedTargets].some(
      (target) => target.kind === 'shared-entry'
    );
    const registryPlatforms = [
      ...normalizedPlatforms.filter((platform) => !deferredLegacySet.has(platform)),
      ...(!deferShared && (hasPlannedShared ||
        (await this.hasSharedContent(options.libName, options.commit)))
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
      ? await this.executePlan(options, plan.targets, registryPlatforms, removeStoreKeys)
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
    await this.planPlatformLayoutConversion(options, migratedProjectHashes);
    // 同一提交的旧平台布局在首次导入时已经处理嵌套内容；这里仅修正父库布局，
    // 避免项目事务回滚时撤销嵌套登记却保留已经独立提交的嵌套 Store 内容。
    return this.serializeImport(options, () =>
      this.convertPlatformLayoutToGeneralLocked(options, migratedProjectHashes, [])
    );
  }

  /** 将有引用的 General 布局转换为具体平台；项目目录和项目登记由外层项目事务管理。 */
  async convertGeneralLayoutToPlatforms(
    options: StoreImportOptions & { platforms: string[] },
    migratedProjectHashes: string[]
  ): Promise<StoreLayoutConversionResult> {
    const normalizedPlatforms = [...new Set(options.platforms.map(normalizePlatformValue))];
    await this.planGeneralLayoutToPlatforms(options, normalizedPlatforms);
    // 旧 General 首次导入时已经处理过嵌套内容；布局转换只修改父库，避免父库回滚后
    // 留下已经独立提交的嵌套 Store 与 Registry 登记。
    return this.serializeImport(options, () =>
      this.convertGeneralLayoutToPlatformsLocked(
        options,
        normalizedPlatforms,
        migratedProjectHashes,
        []
      )
    );
  }

  private async convertGeneralLayoutToPlatformsLocked(
    options: StoreImportOptions & { platforms: string[] },
    platforms: string[],
    migratedProjectHashes: string[],
    nestedLibraries: NestedAbsorbInfo[]
  ): Promise<StoreLayoutConversionResult> {
    const {
      root,
      commitRoot,
      oldGeneralEntry,
      oldGeneralIntegrity,
      oldLibrary,
      platformTargets,
      sharedTargets,
    } =
      await this.planGeneralLayoutToPlatforms(options, platforms);
    const journalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'platform-layout-conversions')
      : undefined;
    const targetPlatforms = [
      ...platformTargets.map((target) => target.platform!),
      ...(sharedTargets.length > 0 ? [SHARED_PLATFORM] : []),
    ];
    const journal = await StorePlatformLayoutConversionJournal.create(
      {
        libName: options.libName,
        commit: options.commit,
        storePath: this.storePath,
        sourcePath: options.libDir,
        oldGeneralEntry,
        oldGeneralIntegrity,
        oldLibrary,
        migratedProjectHashes: [...new Set(migratedProjectHashes)].sort(),
        targets: targetPlatforms.map((platform) => ({
          platform,
          stagingPath: '',
          targetPath: '',
          state: 'planned',
        })),
      },
      journalDir
    );
    const started = journal.getData();
    debug(
      `[store-platform-layout-conversion] 转换开始: transaction=${started.id}, ` +
        `lib=${options.libName}, commit=${options.commit}, source=${options.libDir}, ` +
        `platforms=${platforms.join(',')}, migratedProjects=${started.migratedProjectHashes.join(',') || 'none'}, ` +
        `state=${started.phase}`
    );

    try {
      await assertSafeWritablePath(root, started.stagingRoot, true, 'platform-layout-staging');
      await fs.mkdir(started.stagingRoot, { recursive: true });
      for (let index = 0; index < started.targets.length; index++) {
        const target = journal.getData().targets[index];
        await assertSafeWritablePath(root, target.stagingPath, false, `platform-layout-stage-${target.platform}`);
        if (target.platform === SHARED_PLATFORM) {
          await fs.mkdir(target.stagingPath, { recursive: true });
          for (const sharedTarget of sharedTargets) {
            const relative = path.relative(
              path.join(commitRoot, SHARED_PLATFORM),
              sharedTarget.targetPath
            );
            await this.copyReplacementSource(
              sharedTarget.sourcePath,
              path.join(target.stagingPath, relative)
            );
          }
        } else {
          const source = platformTargets.find((item) => item.platform === target.platform);
          if (!source) throw new Error(`平台布局转换来源缺少平台: ${target.platform}`);
          await this.copyReplacementSource(source.sourcePath, target.stagingPath);
        }
        const integrity = await getDirectoryIntegrity(target.stagingPath);
        const now = new Date().toISOString();
        const entry: StoreEntry = {
          libName: options.libName,
          commit: options.commit,
          platform: target.platform,
          branch: options.branch ?? oldGeneralEntry.branch,
          url: options.url ?? oldGeneralEntry.url,
          ...integrity,
          usedBy: [],
          createdAt: oldGeneralEntry.createdAt,
          lastAccess: now,
        };
        await journal.updateTarget(index, 'staged', entry);
        debug(
          `[store-platform-layout-conversion] 暂存验证完成: transaction=${started.id}, ` +
            `platform=${target.platform}, staging=${target.stagingPath}, size=${entry.size}, ` +
            `fileCount=${entry.fileCount}, nodeCount=${entry.nodeCount}, hash=${entry.contentHash}`
        );
      }
      await journal.updatePhase('staged');
      await journal.updatePhase('replacing');

      const oldActual = await getDirectoryIntegrity(started.oldSharedPath);
      if (!this.platformLayoutIdentityMatches(oldActual, started.oldGeneralIntegrity)) {
        throw new Error('Store 平台布局转换前 General 内容发生变化');
      }
      await assertSafeWritablePath(root, started.oldSharedBackupPath, false, 'platform-layout-shared-backup');
      await fs.rename(started.oldSharedPath, started.oldSharedBackupPath);
      await journal.markOldSharedBackedUp();
      debug(
        `[store-platform-layout-conversion] General 备份完成: transaction=${started.id}, ` +
          `source=${started.oldSharedPath}, backup=${started.oldSharedBackupPath}`
      );

      for (let index = 0; index < started.targets.length; index++) {
        const target = journal.getData().targets[index];
        if (await pathExists(target.targetPath)) {
          throw new Error(`Store 平台布局转换目标已存在: ${target.platform}`);
        }
        await fs.rename(target.stagingPath, target.targetPath);
        const actual = await getDirectoryIntegrity(target.targetPath);
        if (
          actual.contentHash !== target.entry!.contentHash ||
          actual.nodeCount !== target.entry!.nodeCount ||
          actual.fileCount !== target.entry!.fileCount
        ) throw new Error(`Store 平台布局转换提升验证失败: ${target.platform}`);
        await journal.updateTarget(index, 'promoted');
        debug(
          `[store-platform-layout-conversion] 新目标提升完成: transaction=${started.id}, ` +
            `platform=${target.platform}, target=${target.targetPath}, hash=${actual.contentHash}`
        );
      }
      await journal.updatePhase('promoted');
      const newEntries = journal.getData().targets.map((target) => target.entry!);
      const convertedLibrary = await this.registry.convertStoreLayoutToPlatformsAtomically(
        newEntries,
        oldGeneralEntry,
        started.migratedProjectHashes,
        (snapshot) => journal.setRegistrySnapshot(snapshot.entries, snapshot.library)
      );
      const recordedLibrary = journal.getData().newLibrary;
      if (!recordedLibrary || !this.replacementLibraryMatches(convertedLibrary, recordedLibrary)) {
        error(
          `[store-platform-layout-conversion] Registry 库快照不一致: transaction=${started.id}, ` +
            `expected=${JSON.stringify(recordedLibrary ?? null)}, ` +
            `actual=${JSON.stringify(convertedLibrary)}, action=keep-journal-and-stop`
        );
        throw new Error('Store 平台布局转换提交结果与日志库快照不一致');
      }
      await journal.updatePhase('registry-saved');
      debug(
        `[store-platform-layout-conversion] Registry 转换完成: transaction=${started.id}, ` +
          `platforms=${platforms.join(',')}, shared=${sharedTargets.length > 0}, ` +
          'state=registry-saved, action=await-project-transaction'
      );
      return {
        transactionId: started.id,
        direction: 'general-to-platform',
        libName: options.libName,
        commit: options.commit,
        sharedPath: path.join(commitRoot, SHARED_PLATFORM),
        added: true,
        nestedLibraries,
        finalize: () => this.finalizeGeneralToPlatformConversion(journal),
        rollback: () => this.rollbackGeneralToPlatformConversion(journal),
      };
    } catch (err) {
      error(
        `[store-platform-layout-conversion] 转换失败: transaction=${started.id}, ` +
          `lib=${options.libName}, commit=${options.commit}, phase=${journal.getData().phase}, ` +
          `message=${(err as Error).message}`
      );
      if (await this.generalToPlatformConversionCommitted(journal.getData())) {
        warn(
          `[store-platform-layout-conversion] Registry 已保存平台布局: transaction=${started.id}, ` +
            'action=keep-backup-for-project-transaction'
        );
      } else {
        await this.rollbackGeneralToPlatformConversion(journal);
      }
      throw err;
    }
  }

  private async planGeneralLayoutToPlatforms(
    options: StoreImportOptions & { platforms: string[] },
    platforms: string[]
  ): Promise<{
    root: PhysicalStoreRoot;
    commitRoot: string;
    oldGeneralEntry: StoreEntry;
    oldGeneralIntegrity: Awaited<ReturnType<typeof getDirectoryIntegrity>>;
    oldLibrary: LibraryInfo | null;
    platformTargets: PlannedTarget[];
    sharedTargets: PlannedTarget[];
  }> {
    assertSafeImportRequest(this.storePath, options, platforms);
    await this.assertImportDestination(options, platforms, true);
    this.assertNoUnknownIntegrityVersions(options.libName, options.commit);
    const root = await resolvePhysicalStoreRoot(this.storePath);
    const commitRoot = path.join(this.storePath, options.libName, options.commit);
    const entries = this.registry.getPersistedLibraryStores(options.libName, options.commit);
    const oldGeneralEntry = entries.find((entry) => entry.platform === GENERAL_PLATFORM);
    if (!oldGeneralEntry || entries.length !== 1) {
      throw new Error(`Store 平台布局转换要求现有单一 General 登记: ${options.libName}@${options.commit}`);
    }
    const oldSharedPath = path.join(commitRoot, SHARED_PLATFORM);
    if (!(await directoryHasVisibleContent(oldSharedPath))) {
      throw new Error(`Store 平台布局转换旧 General 内容缺失或为空`);
    }
    const oldGeneralIntegrity = await getDirectoryIntegrity(oldSharedPath);
    const physicalEntries = await fs.readdir(commitRoot, { withFileTypes: true });
    const unexpected = physicalEntries.filter((entry) => entry.name !== SHARED_PLATFORM);
    if (unexpected.length > 0) {
      throw new Error(
        `Store General 目录包含未登记内容，拒绝转换: ${unexpected.map((entry) => entry.name).join(', ')}`
      );
    }

    const plan = await this.planLibraryImport(options, platforms, true, true);
    const platformTargets = plan.targets.filter(
      (target) => target.kind === 'platform' && target.platform && platforms.includes(target.platform)
    );
    const missingPlatforms = platforms.filter(
      (platform) => !platformTargets.some((target) => target.platform === platform)
    );
    if (missingPlatforms.length > 0) {
      throw new Error(`平台布局转换下载结果缺少平台: ${missingPlatforms.join(', ')}`);
    }
    let sharedTargets = plan.targets.filter((target) => target.kind === 'shared-entry');
    const wrappedShared = sharedTargets.find(
      (target) =>
        path.basename(target.sourcePath) === SHARED_PLATFORM &&
        path.basename(target.targetPath) === SHARED_PLATFORM
    );
    if (wrappedShared) {
      const flattened: PlannedTarget[] = [];
      for (const entry of await fs.readdir(wrappedShared.sourcePath, { withFileTypes: true })) {
        flattened.push({
          kind: 'shared-entry',
          sourcePath: path.join(wrappedShared.sourcePath, entry.name),
          targetPath: path.join(commitRoot, SHARED_PLATFORM, entry.name),
        });
      }
      sharedTargets = [
        ...sharedTargets.filter((target) => target !== wrappedShared),
        ...flattened,
      ];
    }
    const oldLibrary = this.registry.getPersistedLibrary(options.libName, options.commit) ?? null;
    debug(
      `[store-platform-layout-conversion] 预检完成: lib=${options.libName}, ` +
        `commit=${options.commit}, source=${options.libDir}, platforms=${platforms.join(',')}, ` +
        `sharedEntries=${sharedTargets.length}, oldGeneral=${path.join(commitRoot, SHARED_PLATFORM)}, ` +
        'output=ready'
    );
    return {
      root,
      commitRoot,
      oldGeneralEntry,
      oldGeneralIntegrity,
      oldLibrary,
      platformTargets,
      sharedTargets,
    };
  }

  private async convertPlatformLayoutToGeneralLocked(
    options: StoreImportOptions,
    migratedProjectHashes: string[],
    nestedLibraries: NestedAbsorbInfo[]
  ): Promise<StoreLayoutConversionResult> {
    const {
      root,
      commitRoot,
      sourcePath,
      oldEntries,
      oldLibrary,
      targets,
    } = await this.planPlatformLayoutConversion(options, migratedProjectHashes);
    const layoutJournalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'layout-conversions')
      : undefined;
    const journal = await StoreLayoutConversionJournal.create(
      {
        libName: options.libName,
        commit: options.commit,
        storePath: this.storePath,
        sourcePath,
        targets,
        oldEntries,
        oldLibrary,
        migratedProjectHashes: [...new Set(migratedProjectHashes)].sort(),
      },
      layoutJournalDir
    );
    const data = journal.getData();
    debug(
      `[store-layout-conversion] 转换开始: transaction=${data.id}, lib=${options.libName}, ` +
        `commit=${options.commit}, source=${sourcePath}, oldPlatforms=${targets
          .map((target) => target.platform)
          .join(',')}, migratedProjects=${data.migratedProjectHashes.join(',') || 'none'}, ` +
        `state=${data.phase}`
    );
    try {
      await assertSafeWritablePath(root, data.stagingPath, true, 'layout-conversion-staging');
      await this.copyReplacementSource(sourcePath, data.stagingPath);
      const newIntegrity = await getDirectoryIntegrity(data.stagingPath);
      const now = new Date().toISOString();
      const newEntry: StoreEntry = {
        libName: options.libName,
        commit: options.commit,
        platform: GENERAL_PLATFORM,
        branch: options.branch ?? oldEntries[0]?.branch ?? '',
        url: options.url ?? oldEntries[0]?.url ?? '',
        ...newIntegrity,
        usedBy: [...data.migratedProjectHashes],
        createdAt: oldLibrary?.createdAt ?? oldEntries[0]?.createdAt ?? now,
        lastAccess: now,
      };
      const newLibrary = this.registry.previewLibraryFromStores(
        {
          libName: options.libName,
          commit: options.commit,
          branch: newEntry.branch,
          url: newEntry.url,
          lastAccess: now,
        },
        [newEntry],
        oldEntries.map((entry) =>
          this.registry.getStoreKey(entry.libName, entry.commit, entry.platform)
        )
      );
      if (!newLibrary) throw new Error(`Store 布局转换无法生成 General 库登记`);
      await journal.setOutput(newEntry, newLibrary);
      await journal.updatePhase('staged');
      await journal.updatePhase('replacing');
      for (let index = 0; index < data.targets.length; index++) {
        const target = journal.getData().targets[index];
        await assertSafeWritablePath(root, target.targetPath, true, `layout-conversion-target-${target.platform}`);
        await assertSafeWritablePath(root, target.backupPath, false, `layout-conversion-backup-${target.platform}`);
        if (!(await this.layoutTargetMatchesOld(target))) {
          throw new Error(`Store 布局转换前旧目标发生变化: ${target.platform}`);
        }
        await fs.rename(target.targetPath, target.backupPath);
        await journal.updateTarget(index, 'backed-up');
        debug(
          `[store-layout-conversion] 旧布局备份完成: transaction=${data.id}, ` +
            `platform=${target.platform}, source=${target.targetPath}, backup=${target.backupPath}`
        );
      }
      const sharedPath = path.join(commitRoot, SHARED_PLATFORM);
      await fs.rename(data.stagingPath, sharedPath);
      const promoted = await getDirectoryIntegrity(sharedPath);
      if (
        promoted.contentHash !== newIntegrity.contentHash ||
        promoted.nodeCount !== newIntegrity.nodeCount ||
        promoted.fileCount !== newIntegrity.fileCount
      ) throw new Error('Store 布局转换 General 提升验证失败');
      await journal.updatePhase('promoted');
      const convertedLibrary = await this.registry.convertStoreLayoutToGeneralAtomically(
        newEntry,
        oldEntries,
        data.migratedProjectHashes
      );
      await journal.setOutput(newEntry, convertedLibrary);
      await journal.updatePhase('registry-saved');
      debug(
        `[store-layout-conversion] Registry 转换完成: transaction=${data.id}, ` +
          `general=${sharedPath}, hash=${newEntry.contentHash}, size=${newEntry.size}, ` +
          'state=registry-saved, action=await-project-transaction'
      );
      return {
        transactionId: data.id,
        direction: 'platform-to-general',
        libName: options.libName,
        commit: options.commit,
        sharedPath,
        added: true,
        nestedLibraries,
        finalize: () => this.finalizeLayoutConversion(journal),
        rollback: () => this.rollbackLayoutConversion(journal),
      };
    } catch (err) {
      error(
        `[store-layout-conversion] 转换失败: transaction=${data.id}, lib=${options.libName}, ` +
          `commit=${options.commit}, phase=${journal.getData().phase}, message=${(err as Error).message}`
      );
      if (await this.layoutConversionCommitted(journal.getData())) {
        warn(
          `[store-layout-conversion] Registry 已保存 General: transaction=${data.id}, ` +
            'action=keep-backups-for-project-transaction'
        );
      } else {
        await this.rollbackLayoutConversion(journal);
      }
      throw err;
    }
  }

  private async planPlatformLayoutConversion(
    options: StoreImportOptions,
    migratedProjectHashes: string[]
  ): Promise<StoreLayoutConversionPlan> {
    assertSafeImportRequest(this.storePath, options);
    await this.assertImportDestination(options, [], true);
    this.assertNoUnknownIntegrityVersions(options.libName, options.commit);
    const root = await resolvePhysicalStoreRoot(this.storePath);
    const commitRoot = path.join(this.storePath, options.libName, options.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'layout-conversion-commit');

    const oldEntries = this.registry.getPersistedLibraryStores(
      options.libName,
      options.commit
    );
    const concreteEntries = oldEntries.filter(
      (entry) => entry.platform !== GENERAL_PLATFORM && entry.platform !== SHARED_PLATFORM
    );
    if (concreteEntries.length === 0 || oldEntries.some((entry) => entry.platform === GENERAL_PLATFORM)) {
      throw new Error(`Store 布局转换要求现有具体平台登记: ${options.libName}@${options.commit}`);
    }
    const sourceShared = path.join(options.libDir, SHARED_PLATFORM);
    const sourcePath = (await pathExists(sourceShared)) ? sourceShared : options.libDir;
    const sourceStat = await fs.lstat(sourcePath);
    if (!sourceStat.isDirectory() || !(await directoryHasVisibleContent(sourcePath))) {
      throw new Error(`Store 布局转换来源不是有效目录: ${sourcePath}`);
    }
    const [physicalCommitRoot, physicalSourcePath] = await Promise.all([
      fs.realpath(commitRoot),
      fs.realpath(sourcePath),
    ]);
    if (isPathInside(physicalCommitRoot, physicalSourcePath)) {
      error(
        `[store-layout-conversion] 预检失败: lib=${options.libName}, commit=${options.commit}, ` +
          `source=${sourcePath}, physicalSource=${physicalSourcePath}, target=${physicalCommitRoot}, ` +
          'reason=source-inside-target-commit, action=keep-store-and-stop'
      );
      throw new Error(`Store 布局转换来源不能位于目标版本目录内: ${sourcePath}`);
    }

    const registeredPlatforms = new Set(concreteEntries.map((entry) => entry.platform));
    const physicalEntries = await fs.readdir(commitRoot, { withFileTypes: true });
    const unregisteredPlatforms = physicalEntries
      .filter((entry) => isPlatformDir(entry.name))
      .map((entry) => normalizePlatformValue(entry.name))
      .filter((platform) => !registeredPlatforms.has(platform));
    if (unregisteredPlatforms.length > 0) {
      error(
        `[store-layout-conversion] 预检失败: lib=${options.libName}, commit=${options.commit}, ` +
          `source=${sourcePath}, unregisteredPlatforms=${unregisteredPlatforms.join(',')}, ` +
          'reason=unregistered-physical-platform, action=keep-store-and-stop'
      );
      throw new Error(`Store 存在未登记物理平台，拒绝转换: ${unregisteredPlatforms.join(', ')}`);
    }

    const targetEntries = oldEntries.filter(
      (entry) => entry.platform !== GENERAL_PLATFORM && entry.platform !== SHARED_PLATFORM
    );
    const targets: StoreLayoutConversionTarget[] = [];
    for (const entry of targetEntries) {
      const targetPath = entry.platform === SHARED_PLATFORM
        ? path.join(commitRoot, SHARED_PLATFORM)
        : path.join(commitRoot, entry.platform);
      if (!(await directoryHasVisibleContent(targetPath))) {
        throw new Error(`Store 布局转换旧内容缺失或为空: ${entry.platform}`);
      }
      const oldIntegrity = await getDirectoryIntegrity(targetPath);
      targets.push({
        platform: entry.platform,
        targetPath,
        backupPath: '',
        oldIntegrity,
        state: 'planned',
      });
    }
    const oldSharedPath = path.join(commitRoot, SHARED_PLATFORM);
    const oldSharedExists = await pathExists(oldSharedPath);
    const registeredShared = oldEntries.some((entry) => entry.platform === SHARED_PLATFORM);
    if (registeredShared && !oldSharedExists) {
      throw new Error(`Store 布局转换旧内容缺失: ${SHARED_PLATFORM}`);
    }
    if (oldSharedExists) {
      const sharedStat = await fs.lstat(oldSharedPath);
      if (!sharedStat.isDirectory()) {
        throw new Error(`Store 布局转换旧 shared 不是目录: ${oldSharedPath}`);
      }
      targets.push({
        platform: SHARED_PLATFORM,
        targetPath: oldSharedPath,
        backupPath: '',
        oldIntegrity: await getDirectoryIntegrity(oldSharedPath),
        state: 'planned',
      });
    }
    const oldLibrary = this.registry.getPersistedLibrary(options.libName, options.commit) ?? null;
    await this.registry.validateStoreLayoutConversionReferences(
      options.libName,
      options.commit,
      oldEntries,
      migratedProjectHashes
    );
    debug(
      `[store-layout-conversion] 预检完成: lib=${options.libName}, commit=${options.commit}, ` +
        `source=${sourcePath}, oldPlatforms=${targets
          .map((target) => target.platform)
          .join(',')}, migratedProjects=${migratedProjectHashes.join(',') || 'none'}, ` +
        'output=ready'
    );
    return { root, commitRoot, sourcePath, oldEntries, oldLibrary, targets };
  }

  private async importGeneralWithAncestry(
    options: StoreImportOptions,
    ancestry: StoreImportAncestry
  ): Promise<GeneralImportResult> {
    await this.validateGeneralImportRequest(options);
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
    const validation = await this.validateGeneralImportRequest(options);
    const baseDir = path.join(this.storePath, options.libName, options.commit);
    const sharedPath = path.join(baseDir, '_shared');
    const sourceShared = path.join(options.libDir, '_shared');
    const sourcePath = (await pathExists(sourceShared)) ? sourceShared : options.libDir;
    const target: PlannedTarget = { kind: 'general', sourcePath, targetPath: sharedPath };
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
      await this.replaceRegisteredTargets(
        options,
        { targets: [target], skippedTargets: [] },
        [],
        GENERAL_PLATFORM
      );
      return { sharedPath, added: true, nestedLibraries };
    }

    const sharedKey = this.registry.getStoreKey(options.libName, options.commit, SHARED_PLATFORM);
    const removeStoreKeys = this.registry.getStore(sharedKey) ? [sharedKey] : [];
    if (sharedExists) {
      await assertSameContent(sourcePath, sharedPath);
      added = false;
      debug(
        `[store-import] General 目标已存在且内容一致: lib=${options.libName}, commit=${options.commit}, source=${sourcePath}, target=${sharedPath}`
      );
    } else {
      await this.executePlan(options, [target], [GENERAL_PLATFORM], removeStoreKeys);
    }
    if (!added) {
      await this.executePlan(options, [], [GENERAL_PLATFORM], removeStoreKeys);
    }
    return { sharedPath, added, nestedLibraries };
  }

  /**
   * General 父库检查在嵌套处理前和进入本库队列后各执行一次。前一次保证
   * 被保护或不合法的父库不会产生嵌套写入，后一次确认排队期间状态没有变化。
   */
  private async validateGeneralImportRequest(
    options: StoreImportOptions
  ): Promise<GeneralImportValidation> {
    debug(
      `[store-import] General 导入预检开始: lib=${options.libName}, ` +
      `commit=${options.commit}, source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
      `allowLegacyIntegrityUpgrade=${options.allowLegacyIntegrityUpgrade ?? true}, ` +
      `replaceTargets=${options.replaceIntegrityTargets?.join(',') || 'none'}`
    );
    assertSafeImportRequest(this.storePath, options);
    await this.assertImportDestination(options, [], true);
    this.assertNoUnknownIntegrityVersions(options.libName, options.commit);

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
        `[store-import] General 导入预检失败: lib=${options.libName}, ` +
        `commit=${options.commit}, registeredPlatforms=${existingConcretePlatforms
          .map((entry) => entry.platform)
          .join(',')}, reason=registered-platform-content, action=stop-before-nested-import`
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
        `[store-import] General 导入预检失败: lib=${options.libName}, ` +
        `commit=${options.commit}, replaceTargets=${[...requestedReplacementTargets].join(',')}, ` +
        `invalidTargets=${invalidReplacementTargets.join(',')}, ` +
        'reason=invalid-replacement-target, action=stop-before-nested-import'
      );
      throw new Error(
        `General Store 替换目标不属于本次导入: ${invalidReplacementTargets.join(', ')}`
      );
    }
    if (requestedReplacementTargets.size > 0 && !allowLegacyIntegrityUpgrade) {
      error(
        `[store-import] General 导入预检失败: lib=${options.libName}, ` +
        `commit=${options.commit}, replaceTargets=${[...requestedReplacementTargets].join(',')}, ` +
        'allowLegacyIntegrityUpgrade=false, reason=replacement-disabled, ' +
        'action=stop-before-nested-import'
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
          `[store-import] General 历史内容不可用: lib=${options.libName}, ` +
          `commit=${options.commit}, sourceKind=${options.sourceKind}, target=${sharedPath}, ` +
          'targetUsable=false, reason=legacy-content-missing-or-empty-and-upgrade-disabled, action=stop-before-nested-import'
        );
        throw new Error(
          `Store 历史 General 内容缺失或为空且更新权限关闭: ${options.libName}@${options.commit}`
        );
      }
    }

    debug(
      `[store-import] General 导入预检通过: lib=${options.libName}, ` +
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
    const previous = StoreImportService.importQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    StoreImportService.importQueues.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (StoreImportService.importQueues.get(key) === tail) {
        StoreImportService.importQueues.delete(key);
      }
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
    normalizedPlatforms: string[]
  ): Promise<Set<string>> {
    assertSafeImportRequest(this.storePath, options, normalizedPlatforms);
    await this.assertImportDestination(options, normalizedPlatforms, true);
    this.assertNoUnknownIntegrityVersions(options.libName, options.commit);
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
    return requestedReplacementTargets;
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

  /** 未知版本可能共享同一 _shared，任何导入或替换都必须按整个库版本停止。 */
  private assertNoUnknownIntegrityVersions(libName: string, commit: string): void {
    const unknown = findUnknownIntegrityStores(this.registry, libName, commit);
    if (unknown.length === 0) return;
    error(
      `[store-import] 未知完整性版本阻止导入: lib=${libName}, commit=${commit}, ` +
      `entries=${unknown.map((entry) => `${entry.platform}:v${entry.integrityVersion}`).join(',')}, action=stop`
    );
    throw new Error(
      `Store ${libName}@${commit} 存在未知完整性版本: ` +
      unknown.map((entry) => `${entry.platform}=v${entry.integrityVersion}`).join(', ')
    );
  }

  async importLocalLibrary(options: StoreImportOptions): Promise<AbsorbLocalResult> {
    return this.importLocalLibraryWithAncestry(options, new Set());
  }

  private async importLocalLibraryWithAncestry(
    options: StoreImportOptions,
    ancestry: StoreImportAncestry
  ): Promise<AbsorbLocalResult> {
    assertSafeImportRequest(this.storePath, options);
    this.assertNoUnknownIntegrityVersions(options.libName, options.commit);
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
      await this.assertImportDestination(options, concretePlatforms, true);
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

  static async recoverPending(
    registry: RegistryManager,
    storePath: string,
    options: StoreImportServiceOptions = {}
  ): Promise<number> {
    const service = new StoreImportService(registry, storePath, options);
    const layoutRecovered = await service.recoverLayoutConversions();
    const platformLayoutRecovered = await service.recoverPlatformLayoutConversions();
    const replacementRecovered = await service.recoverLegacyReplacements();
    const inspection = await StoreImportJournal.inspectPending(options.journalDir);
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 导入日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }

    let recovered = layoutRecovered + platformLayoutRecovered + replacementRecovered;
    for (const journal of inspection.journals) {
      const data = journal.getData();
      const [recordedRoot, currentRoot] = await Promise.all([
        resolvePhysicalStoreRoot(data.storePath),
        resolvePhysicalStoreRoot(storePath),
      ]);
      if (!pathsEqual(recordedRoot.physicalPath, currentRoot.physicalPath)) {
        error(
          `[store-import] 恢复目标验证失败: transaction=${data.id}, recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
        );
        throw new Error(
          `Store 导入日志目标不一致: transaction=${data.id}, recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
        );
      }
      await service.assertJournalLayout(data, recordedRoot);
      service.assertRecoveryIntegrityVersion(
        data.libName,
        data.commit,
        data.id,
        'store-import'
      );
      debug(
        `[store-import] 恢复开始: transaction=${data.id}, phase=${data.phase}, lib=${data.libName}, commit=${data.commit}, source=${data.sourcePath}, store=${recordedRoot.logicalPath}, physicalStore=${recordedRoot.physicalPath}, staging=${data.stagingRoot}`
      );

      if (data.phase === 'prepared' || data.phase === 'staging') {
        await service.abandonUnpromoted(journal);
        recovered++;
        continue;
      }
      if (data.phase === 'staged' || data.phase === 'promoting') {
        await service.promote(journal);
      }

      let promotedData = journal.getData();
      await service.verifyPromotedTargets(promotedData);
      const entries = await service.buildEntriesFromJournal(promotedData);
      if (promotedData.phase === 'promoting') {
        await journal.markPromoted(entries);
        promotedData = journal.getData();
      } else {
        assertJournalEntriesMatchDisk(promotedData, entries);
      }
      if (promotedData.phase === 'promoted') {
        const library = registry.previewLibraryFromStores(
          {
            libName: promotedData.libName,
            commit: promotedData.commit,
            branch: promotedData.branch,
            url: promotedData.url,
          },
          entries,
          promotedData.removeStoreKeys
        );
        await registry.mergeImportedStoresAtomically(
          entries,
          library ? [library] : [],
          promotedData.removeStoreKeys
        );
        await service.assertRegistryMatchesDisk(promotedData, entries, library);
        await journal.updatePhase('registry-saved');
      } else {
        await service.assertRegistryMatchesDisk(
          promotedData,
          entries,
          registry.previewLibraryFromStores(
            {
              libName: promotedData.libName,
              commit: promotedData.commit,
              branch: promotedData.branch,
              url: promotedData.url,
            },
            entries,
            promotedData.removeStoreKeys
          )
        );
      }
      await service.finishJournal(journal);
      recovered++;
    }
    return recovered;
  }

  private async recoverLayoutConversions(): Promise<number> {
    const journalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'layout-conversions')
      : undefined;
    const inspection = await StoreLayoutConversionJournal.inspect(journalDir);
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 布局转换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) {
      const data = journal.getData();
      const [recordedRoot, currentRoot] = await Promise.all([
        resolvePhysicalStoreRoot(data.storePath),
        resolvePhysicalStoreRoot(this.storePath),
      ]);
      if (!pathsEqual(recordedRoot.physicalPath, currentRoot.physicalPath)) {
        throw new Error(
          `Store 布局转换日志目标不一致: transaction=${data.id}, ` +
            `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
        );
      }
      this.assertRecoveryIntegrityVersion(
        data.libName,
        data.commit,
        data.id,
        'store-layout-conversion'
      );
      await this.assertLayoutConversionRecoveryPaths(data, recordedRoot);
      const committed = await this.layoutConversionCommitted(data);
      debug(
        `[store-layout-conversion] 中断恢复开始: transaction=${data.id}, phase=${data.phase}, ` +
          `lib=${data.libName}, commit=${data.commit}, registry=${committed ? 'general-v2' : 'old-layout'}, ` +
          `action=${committed ? 'finalize' : 'restore-old-store'}`
      );
      if (committed) await this.finalizeLayoutConversion(journal);
      else await this.rollbackLayoutConversion(journal);
    }
    return inspection.journals.length;
  }

  private async recoverPlatformLayoutConversions(): Promise<number> {
    const journalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'platform-layout-conversions')
      : undefined;
    const inspection = await StorePlatformLayoutConversionJournal.inspect(journalDir);
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 平台布局转换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) {
      const data = journal.getData();
      const [recordedRoot, currentRoot] = await Promise.all([
        resolvePhysicalStoreRoot(data.storePath),
        resolvePhysicalStoreRoot(this.storePath),
      ]);
      if (!pathsEqual(recordedRoot.physicalPath, currentRoot.physicalPath)) {
        throw new Error(
          `Store 平台布局转换日志目标不一致: transaction=${data.id}, ` +
            `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
        );
      }
      this.assertRecoveryIntegrityVersion(
        data.libName,
        data.commit,
        data.id,
        'store-platform-layout-conversion'
      );
      await this.assertPlatformLayoutConversionRecoveryPaths(data, recordedRoot);
      const committed = await this.generalToPlatformConversionCommitted(data);
      debug(
        `[store-platform-layout-conversion] 中断恢复开始: transaction=${data.id}, ` +
          `phase=${data.phase}, lib=${data.libName}, commit=${data.commit}, ` +
          `registry=${committed ? 'platform-v2' : 'general'}, ` +
          `action=${committed ? 'finalize' : 'restore-general'}`
      );
      if (committed) await this.finalizeGeneralToPlatformConversion(journal);
      else await this.rollbackGeneralToPlatformConversion(journal);
    }
    return inspection.journals.length;
  }

  private async assertPlatformLayoutConversionRecoveryPaths(
    data: StorePlatformLayoutConversionJournalData,
    root: PhysicalStoreRoot
  ): Promise<void> {
    const commitRoot = path.join(data.storePath, data.libName, data.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'platform-layout-recovery-commit');
    await assertSafeWritablePath(root, data.stagingRoot, true, 'platform-layout-recovery-staging');
    await assertSafeWritablePath(root, data.oldSharedPath, true, 'platform-layout-recovery-shared');
    await assertSafeWritablePath(root, data.oldSharedBackupPath, false, 'platform-layout-recovery-backup');
    for (const target of data.targets) {
      await assertSafeWritablePath(
        root,
        target.targetPath,
        true,
        `platform-layout-recovery-target-${target.platform}`
      );
      await assertSafeWritablePath(
        root,
        target.stagingPath,
        false,
        `platform-layout-recovery-staged-${target.platform}`
      );
    }
  }

  private async generalToPlatformConversionCommitted(
    data: StorePlatformLayoutConversionJournalData
  ): Promise<boolean> {
    const general = this.registry.getStore(
      this.registry.getStoreKey(data.libName, data.commit, GENERAL_PLATFORM)
    );
    const newEntries = data.targets.map((target) => target.entry).filter(
      (entry): entry is StoreEntry => entry !== undefined
    );
    const currentNew = newEntries.map((entry) =>
      this.registry.getStore(this.registry.getStoreKey(entry.libName, entry.commit, entry.platform))
    );
    const allNew = newEntries.length === data.targets.length &&
      currentNew.every(
        (entry, index) =>
          entry && this.layoutEntryMatchesCommittedReferences(entry, newEntries[index])
      );
    const anyNew = currentNew.some((entry) => entry !== undefined);
    const currentLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const newLibraryMatches = data.newLibrary !== undefined && currentLibrary !== undefined &&
      this.replacementLibraryMatches(currentLibrary, data.newLibrary);
    const oldLibraryMatches = data.oldLibrary === null
      ? currentLibrary === undefined
      : currentLibrary !== undefined &&
        this.replacementLibraryMatches(currentLibrary, data.oldLibrary);
    if (!general && allNew && newLibraryMatches) return true;
    if (
      general &&
      JSON.stringify(general) === JSON.stringify(data.oldGeneralEntry) &&
      !anyNew &&
      oldLibraryMatches
    ) return false;
    error(
      `[store-platform-layout-conversion] Registry 状态无法判定: transaction=${data.id}, ` +
        `general=${general ? 'present' : 'missing'}, newEntries=${currentNew.filter(Boolean).length}/${data.targets.length}, ` +
        `library=${currentLibrary ? 'present' : 'missing'}, ` +
        `oldLibraryMatches=${oldLibraryMatches}, newLibraryMatches=${newLibraryMatches}, ` +
        'action=keep-journal-and-stop'
    );
    throw new Error(`Store 平台布局转换 Registry 状态与事务快照不一致: ${data.id}`);
  }

  private async platformLayoutTargetMatchesEntry(
    target: StorePlatformLayoutConversionJournalData['targets'][number]
  ): Promise<boolean> {
    if (!target.entry) return false;
    try {
      const actual = await getDirectoryIntegrity(target.targetPath);
      return actual.contentHash === target.entry.contentHash &&
        actual.nodeCount === target.entry.nodeCount &&
        actual.fileCount === target.entry.fileCount;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  private platformLayoutIdentityMatches(
    actual: Awaited<ReturnType<typeof getDirectoryIntegrity>>,
    expected: StorePlatformLayoutConversionJournalData['oldGeneralIntegrity']
  ): boolean {
    return actual.contentHash === expected.contentHash &&
      actual.nodeCount === expected.nodeCount &&
      actual.fileCount === expected.fileCount;
  }

  private async rollbackGeneralToPlatformConversion(
    journal: StorePlatformLayoutConversionJournal
  ): Promise<void> {
    const data = journal.getData();
    if (await this.generalToPlatformConversionCommitted(data)) {
      throw new Error(`Registry 仍是平台布局，不能恢复 General Store: ${data.id}`);
    }
    for (let index = data.targets.length - 1; index >= 0; index--) {
      const target = data.targets[index];
      // 备份发生前，shared 目标就是仍然有效的旧 General 内容，不能按新目标删除。
      if (target.platform === SHARED_PLATFORM && !data.oldSharedBackedUp) continue;
      if (!(await pathExists(target.targetPath))) continue;
      if (!(await this.platformLayoutTargetMatchesEntry(target))) {
        throw new Error(`Store 平台布局转换无法恢复，目标身份不匹配: ${target.platform}`);
      }
      await fs.rm(target.targetPath, { recursive: true, force: true });
      debug(
        `[store-platform-layout-conversion] 新目标移除完成: transaction=${data.id}, ` +
          `platform=${target.platform}, target=${target.targetPath}`
      );
    }
    if (await pathExists(data.oldSharedBackupPath)) {
      const backupIdentity = await getDirectoryIntegrity(data.oldSharedBackupPath);
      if (!this.platformLayoutIdentityMatches(backupIdentity, data.oldGeneralIntegrity)) {
        throw new Error(`Store 平台布局转换 General 备份身份不匹配: ${data.id}`);
      }
      if (await pathExists(data.oldSharedPath)) {
        throw new Error(`Store 平台布局转换恢复位置出现外部内容，已保留现场: ${data.id}`);
      }
      await fs.rename(data.oldSharedBackupPath, data.oldSharedPath);
      debug(
        `[store-platform-layout-conversion] General 恢复完成: transaction=${data.id}, ` +
          `backup=${data.oldSharedBackupPath}, target=${data.oldSharedPath}`
      );
    } else if (!(await directoryHasVisibleContent(data.oldSharedPath))) {
      throw new Error(`Store 平台布局转换旧 General 及备份均不可用: ${data.id}`);
    }
    const restoredGeneral = await getDirectoryIntegrity(data.oldSharedPath);
    if (!this.platformLayoutIdentityMatches(restoredGeneral, data.oldGeneralIntegrity)) {
      throw new Error(`Store 平台布局转换恢复后的 General 内容身份不匹配: ${data.id}`);
    }
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    warn(
      `[store-platform-layout-conversion] General 布局恢复完成: transaction=${data.id}, ` +
        `lib=${data.libName}, commit=${data.commit}, output=general`
    );
  }

  private async finalizeGeneralToPlatformConversion(
    journal: StorePlatformLayoutConversionJournal
  ): Promise<void> {
    const data = journal.getData();
    if (!(await this.generalToPlatformConversionCommitted(data))) {
      throw new Error(`Registry 尚未提交平台布局，不能清理 General 备份: ${data.id}`);
    }
    for (const target of data.targets) {
      if (!(await this.platformLayoutTargetMatchesEntry(target))) {
        throw new Error(`Store 平台布局转换目标核验失败: ${target.platform}`);
      }
    }
    await fs.rm(data.oldSharedBackupPath, { recursive: true, force: true });
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    debug(
      `[store-platform-layout-conversion] 转换提交完成: transaction=${data.id}, ` +
        `lib=${data.libName}, commit=${data.commit}, platforms=${data.targets.map((target) => target.platform).join(',')}, ` +
        'output=platform-v2'
    );
  }

  private async assertLayoutConversionRecoveryPaths(
    data: StoreLayoutConversionJournalData,
    root: PhysicalStoreRoot
  ): Promise<void> {
    const commitRoot = path.join(data.storePath, data.libName, data.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'layout-conversion-recovery-commit');
    await assertSafeWritablePath(root, data.stagingPath, true, 'layout-conversion-recovery-staging');
    for (const target of data.targets) {
      await assertSafeWritablePath(
        root,
        target.targetPath,
        true,
        `layout-conversion-recovery-target-${target.platform}`
      );
      await assertSafeWritablePath(
        root,
        target.backupPath,
        false,
        `layout-conversion-recovery-backup-${target.platform}`
      );
    }
  }

  /** 外层项目事务可以在布局转换提交后补入当前项目引用，其余 Store 字段必须保持不变。 */
  private layoutEntryMatchesCommittedReferences(
    actual: StoreEntry,
    expected: StoreEntry
  ): boolean {
    if (this.replacementEntryMatches(actual, expected)) return true;
    if (
      actual.usedBy.length <= expected.usedBy.length ||
      actual.unlinkedAt !== undefined
    ) return false;
    const expectedWithActualReferences = {
      ...expected,
      usedBy: [...actual.usedBy],
      unlinkedAt: undefined,
    };
    if (
      !this.replacementEntryMatches(actual, expectedWithActualReferences) ||
      !expected.usedBy.every((projectHash) => actual.usedBy.includes(projectHash))
    ) return false;
    const storeKey = this.registry.getStoreKey(actual.libName, actual.commit, actual.platform);
    return actual.usedBy.every((projectHash) => {
      const project = this.registry.getProject(projectHash);
      return project !== undefined && (
        project.dependencies.some((dependency) =>
          this.registry.getStoreKey(
            dependency.libName,
            dependency.commit,
            dependency.platform
          ) === storeKey
        ) ||
        project.implicitStoreReferences?.some((reference) =>
          reference.storeKeys.includes(storeKey)
        ) === true
      );
    });
  }

  private async layoutConversionCommitted(data: StoreLayoutConversionJournalData): Promise<boolean> {
    const general = this.registry.getStore(
      this.registry.getStoreKey(data.libName, data.commit, GENERAL_PLATFORM)
    );
    const oldKeys = data.oldEntries.map((entry) =>
      this.registry.getStoreKey(entry.libName, entry.commit, entry.platform)
    );
    const anyOld = oldKeys.some((key) => this.registry.getStore(key) !== undefined);
    const currentLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const newLibraryMatches = data.newLibrary !== undefined && currentLibrary !== undefined &&
      this.replacementLibraryMatches(currentLibrary, data.newLibrary);
    const oldLibraryMatches = data.oldLibrary === null
      ? currentLibrary === undefined
      : currentLibrary !== undefined &&
        this.replacementLibraryMatches(currentLibrary, data.oldLibrary);
    if (
      general &&
      data.newEntry &&
      this.layoutEntryMatchesCommittedReferences(general, data.newEntry) &&
      !anyOld &&
      newLibraryMatches
    ) {
      return true;
    }
    if (general || anyOld !== true || !oldLibraryMatches) {
      error(
        `[store-layout-conversion] Registry 状态无法判定: transaction=${data.id}, ` +
          `general=${general ? 'present' : 'missing'}, oldEntries=${anyOld ? 'present' : 'missing'}, ` +
          `library=${currentLibrary ? 'present' : 'missing'}, ` +
          `oldLibraryMatches=${oldLibraryMatches}, newLibraryMatches=${newLibraryMatches}, ` +
          `expectedNewEntry=${JSON.stringify(data.newEntry ?? null)}, ` +
          `actualGeneral=${JSON.stringify(general ?? null)}, ` +
          `expectedOldLibrary=${JSON.stringify(data.oldLibrary)}, ` +
          `expectedNewLibrary=${JSON.stringify(data.newLibrary ?? null)}, ` +
          `actualLibrary=${JSON.stringify(currentLibrary ?? null)}, ` +
          'action=keep-journal-and-stop'
      );
      throw new Error(`Store 布局转换 Registry 状态与事务快照不一致: ${data.id}`);
    }
    for (const oldEntry of data.oldEntries) {
      const current = this.registry.getStore(
        this.registry.getStoreKey(oldEntry.libName, oldEntry.commit, oldEntry.platform)
      );
      if (!current || JSON.stringify(current) !== JSON.stringify(oldEntry)) {
        throw new Error(`Store 布局转换旧 Registry 快照不一致: ${oldEntry.platform}`);
      }
    }
    return false;
  }

  private async layoutTargetMatchesOld(target: StoreLayoutConversionTarget): Promise<boolean> {
    try {
      const actual = await getDirectoryIntegrity(target.targetPath);
      return (
        actual.integrityVersion === target.oldIntegrity.integrityVersion &&
        actual.nodeCount === target.oldIntegrity.nodeCount &&
        actual.fileCount === target.oldIntegrity.fileCount &&
        actual.contentHash === target.oldIntegrity.contentHash
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  private async rollbackLayoutConversion(journal: StoreLayoutConversionJournal): Promise<void> {
    const data = journal.getData();
    if (await this.layoutConversionCommitted(data)) {
      throw new Error(`Registry 仍是 General，不能恢复旧 Store 布局: ${data.id}`);
    }
    const hasOldShared = data.targets.some((target) => target.platform === SHARED_PLATFORM);
    const sharedPath = path.join(data.storePath, data.libName, data.commit, SHARED_PLATFORM);
    if (!hasOldShared && (await pathExists(sharedPath))) {
      if (data.newEntry) {
        const actual = await getDirectoryIntegrity(sharedPath);
        if (
          actual.contentHash !== data.newEntry.contentHash ||
          actual.nodeCount !== data.newEntry.nodeCount ||
          actual.fileCount !== data.newEntry.fileCount
        ) {
          throw new Error(`Store 布局转换无法恢复，General 目录身份不匹配: ${data.id}`);
        }
      }
      await fs.rm(sharedPath, { recursive: true, force: true });
    }
    for (let index = data.targets.length - 1; index >= 0; index--) {
      const target = journal.getData().targets[index];
      if (await pathExists(target.backupPath)) {
        await fs.rm(target.targetPath, { recursive: true, force: true });
        await fs.rename(target.backupPath, target.targetPath);
        if (!(await this.layoutTargetMatchesOld(target))) {
          throw new Error(`Store 布局转换旧目标恢复验证失败: ${target.platform}`);
        }
        await journal.updateTarget(index, 'restored');
        debug(
          `[store-layout-conversion] 旧布局恢复完成: transaction=${data.id}, ` +
            `platform=${target.platform}, backup=${target.backupPath}, target=${target.targetPath}`
        );
      } else if (!(await this.layoutTargetMatchesOld(target))) {
        throw new Error(`Store 布局转换旧目标及备份均不可用: ${target.platform}`);
      }
    }
    await fs.rm(data.stagingPath, { recursive: true, force: true });
    await journal.complete();
    warn(
      `[store-layout-conversion] 旧布局恢复完成: transaction=${data.id}, lib=${data.libName}, ` +
        `commit=${data.commit}, output=platform-layout`
    );
  }

  private async finalizeLayoutConversion(journal: StoreLayoutConversionJournal): Promise<void> {
    const data = journal.getData();
    if (!(await this.layoutConversionCommitted(data))) {
      throw new Error(`Registry 尚未提交 General，不能清理旧布局备份: ${data.id}`);
    }
    const sharedPath = path.join(data.storePath, data.libName, data.commit, SHARED_PLATFORM);
    if (!data.newEntry || !(await pathExists(sharedPath))) {
      throw new Error(`Store 布局转换 General 内容缺失: ${data.id}`);
    }
    const actual = await getDirectoryIntegrity(sharedPath);
    if (
      actual.contentHash !== data.newEntry.contentHash ||
      actual.nodeCount !== data.newEntry.nodeCount ||
      actual.fileCount !== data.newEntry.fileCount
    ) throw new Error(`Store 布局转换 General 内容核验失败: ${data.id}`);
    for (const target of data.targets) {
      await fs.rm(target.backupPath, { recursive: true, force: true });
    }
    await fs.rm(data.stagingPath, { recursive: true, force: true });
    await journal.complete();
    debug(
      `[store-layout-conversion] 转换提交完成: transaction=${data.id}, lib=${data.libName}, ` +
        `commit=${data.commit}, removedBackups=${data.targets.length}, output=general-v2`
    );
  }

  private async planLibraryImport(
    options: StoreImportOptions,
    platforms: string[],
    allowExisting = false,
    includeShared = true
  ): Promise<PlannedImport> {
    const baseDir = path.join(this.storePath, options.libName, options.commit);
    const sharedDir = path.join(baseDir, '_shared');
    const targets: PlannedTarget[] = [];
    const skippedTargets: PlannedTarget[] = [];
    const entries = await fs.readdir(options.libDir, { withFileTypes: true });

    for (const entry of entries) {
      const sourcePath = path.join(options.libDir, entry.name);
      if (entry.isDirectory() && isPlatformDir(entry.name)) {
        const platform = normalizePlatformValue(entry.name);
        if (platforms.includes(platform)) {
          targets.push({
            kind: 'platform',
            platform,
            sourcePath,
            targetPath: path.join(baseDir, platform),
          });
        }
        continue;
      }

      if (!includeShared) continue;

      if (entry.isDirectory() && entry.name === 'dependencies') {
        const dependencyEntries = await fs.readdir(sourcePath, { withFileTypes: true });
        for (const dependencyEntry of dependencyEntries) {
          const dependencySource = path.join(sourcePath, dependencyEntry.name);
          if (dependencyEntry.isDirectory()) {
            const nestedCommit = await detectLocalCommit(dependencySource);
            if (nestedCommit) {
              continue;
            }
            warn(
              `[store-import] 嵌套目录无法识别 commit，作为共享内容保留: parent=${options.libName}, nested=${dependencyEntry.name}, source=${dependencySource}`
            );
          }
          targets.push({
            kind: 'shared-entry',
            sourcePath: dependencySource,
            targetPath: path.join(sharedDir, 'dependencies', dependencyEntry.name),
          });
        }
        continue;
      }

      targets.push({
        kind: 'shared-entry',
        sourcePath,
        targetPath: path.join(sharedDir, entry.name),
      });
    }

    const newTargets: PlannedTarget[] = [];
    for (const target of targets) {
      if (await pathExists(target.targetPath)) {
        if (allowExisting) {
          newTargets.push(target);
          continue;
        }
        await assertSameContent(target.sourcePath, target.targetPath);
        skippedTargets.push(target);
        debug(
          `[store-import] 目标已存在且内容一致: lib=${options.libName}, commit=${options.commit}, kind=${target.kind}, platform=${target.platform ?? 'none'}, source=${target.sourcePath}, target=${target.targetPath}`
        );
      } else {
        newTargets.push(target);
      }
    }
    return { targets: newTargets, skippedTargets };
  }

  /**
   * 已登记内容更新使用独立的可回滚替换事务。所有新内容完成暂存与 v2 验证后，
   * 才备份旧目标并逐项提升；普通首次导入的前向恢复语义保持不变。
   */
  private async replaceRegisteredTargets(
    options: StoreImportOptions,
    plan: PlannedImport,
    platforms: string[],
    sharedPlatform?: typeof SHARED_PLATFORM | typeof GENERAL_PLATFORM
  ): Promise<void> {
    const id = crypto.randomBytes(8).toString('hex');
    const commitRoot = path.join(this.storePath, options.libName, options.commit);
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const selected: Array<{
      platform: string;
      sourcePath: string;
      targetPath: string;
      sharedEntries?: PlannedTarget[];
    }> = [];

    for (const platform of platforms) {
      const target = plan.targets.find(
        (item) => item.kind === 'platform' && item.platform === platform
      );
      if (!target) throw new Error(`下载结果缺少待升级平台: ${platform}`);
      selected.push({ platform, sourcePath: target.sourcePath, targetPath: target.targetPath });
    }
    if (sharedPlatform === GENERAL_PLATFORM) {
      const general = plan.targets.find((item) => item.kind === 'general');
      if (!general) throw new Error('下载结果缺少待升级 General 内容');
      selected.push({
        platform: GENERAL_PLATFORM,
        sourcePath: general.sourcePath,
        targetPath: general.targetPath,
      });
    } else if (sharedPlatform === SHARED_PLATFORM) {
      selected.push({
        platform: SHARED_PLATFORM,
        sourcePath: options.libDir,
        targetPath: path.join(commitRoot, '_shared'),
        sharedEntries: plan.targets.filter((item) => item.kind === 'shared-entry'),
      });
    }
    if (selected.length === 0) return;

    const journalTargets: StoreReplacementTarget[] = [];
    for (let index = 0; index < selected.length; index++) {
      const item = selected[index];
      const oldEntry = this.registry.getStore(
        this.registry.getStoreKey(options.libName, options.commit, item.platform)
      );
      if (!oldEntry || classifyIntegrityVersion(oldEntry.integrityVersion) === 'unknown') {
        throw new Error(`Store 替换目标不是可识别的已登记内容: ${item.platform}`);
      }
      const oldIntegrity = await getDirectoryIntegrity(item.targetPath);
      journalTargets.push({
        platform: item.platform,
        sourcePath: path.resolve(item.sourcePath),
        stagingPath: path.join(stagingRoot, `${index}-${item.platform}`),
        targetPath: item.targetPath,
        backupPath: path.join(commitRoot, `.tanmi-dock-replacement-${id}-${index}-backup`),
        state: 'planned',
        oldIntegrity,
        oldEntry: structuredClone(oldEntry),
      });
      debug(
        `[store-replacement] 旧目标快照完成: transaction=${id}, platform=${item.platform}, ` +
        `target=${item.targetPath}, fileCount=${oldIntegrity.fileCount}, ` +
        `nodeCount=${oldIntegrity.nodeCount}, hash=${oldIntegrity.contentHash}`
      );
    }
    const journal = await StoreReplacementJournal.create(
      {
        id,
        libName: options.libName,
        commit: options.commit,
        storePath: path.resolve(this.storePath),
        stagingRoot,
        targets: journalTargets,
        oldLibrary: structuredClone(
          this.registry.getLibrary(
            this.registry.getLibraryKey(options.libName, options.commit)
          ) ?? null
        ),
      },
      this.options.journalDir ? path.join(this.options.journalDir, 'replacements') : undefined
    );
    debug(
      `[store-replacement] 替换开始: transaction=${id}, lib=${options.libName}, commit=${options.commit}, ` +
      `platforms=${selected.map((item) => item.platform).join(',')}, source=${options.libDir}, staging=${stagingRoot}`
    );

    try {
      await fs.mkdir(stagingRoot, { recursive: true });
      for (let index = 0; index < selected.length; index++) {
        const target = journalTargets[index];
        const selectedTarget = selected[index];
        if (selectedTarget.sharedEntries) {
          await fs.mkdir(target.stagingPath, { recursive: true });
          for (const sharedEntry of selectedTarget.sharedEntries) {
            const relative = path.relative(selectedTarget.targetPath, sharedEntry.targetPath);
            const destination = path.join(target.stagingPath, relative);
            await this.copyReplacementSource(sharedEntry.sourcePath, destination);
          }
        } else {
          await this.copyReplacementSource(target.sourcePath, target.stagingPath);
        }
        const integrity = await getDirectoryIntegrity(target.stagingPath);
        const newEntry: StoreEntry = {
          ...target.oldEntry,
          ...integrity,
        };
        await journal.updateTarget(index, { state: 'staged', integrity, newEntry });
        debug(
          `[store-replacement] 暂存验证完成: transaction=${id}, platform=${target.platform}, ` +
          `source=${target.sourcePath}, staging=${target.stagingPath}, size=${integrity.size}, ` +
          `fileCount=${integrity.fileCount}, nodeCount=${integrity.nodeCount}, hash=${integrity.contentHash}`
        );
      }
      await journal.updatePhase('staged');
      await journal.updatePhase('replacing');

      for (let index = 0; index < journalTargets.length; index++) {
        const target = journal.getData().targets[index];
        if (!(await this.replacementTargetMatchesOld(target))) {
          throw new Error(`Store 替换前旧目标发生变化: ${target.platform}`);
        }
        await fs.rename(target.targetPath, target.backupPath);
        await journal.updateTarget(index, { state: 'backed-up' });
        debug(
          `[store-replacement] 旧目标已备份: transaction=${id}, platform=${target.platform}, ` +
          `target=${target.targetPath}, backup=${target.backupPath}`
        );
        await fs.rename(target.stagingPath, target.targetPath);
        const actual = await getDirectoryIntegrity(target.targetPath);
        if (
          actual.integrityVersion !== target.integrity?.integrityVersion ||
          actual.nodeCount !== target.integrity?.nodeCount ||
          actual.fileCount !== target.integrity?.fileCount ||
          actual.contentHash !== target.integrity?.contentHash
        ) throw new Error(`Store 替换提升验证失败: ${target.platform}`);
        await journal.updateTarget(index, { state: 'promoted' });
        debug(
          `[store-replacement] 新目标提升完成: transaction=${id}, platform=${target.platform}, ` +
          `target=${target.targetPath}, hash=${actual.contentHash}`
        );
      }
      const newEntries = journal.getData().targets.map((target) => target.newEntry!);
      const library = this.registry.previewLibraryFromStores(
        {
          libName: options.libName,
          commit: options.commit,
          branch: options.branch ?? '',
          url: options.url ?? '',
        },
        newEntries
      );
      if (!library) {
        throw new Error(`Store 替换后无法生成库级登记: ${options.libName}@${options.commit}`);
      }
      await journal.updateNewLibrary(library);
      await journal.updatePhase('promoted');
      await this.registry.mergeImportedStoresAtomically(
        newEntries,
        [library]
      );
      debug(
        `[store-replacement] Registry 保存返回: transaction=${id}, entries=${newEntries.length}, ` +
        `librarySize=${library?.size ?? 'unchanged'}, result=success`
      );
      await journal.updatePhase('registry-saved');
      await this.finalizeReplacement(journal);
      debug(
        `[store-replacement] 替换完成: transaction=${id}, lib=${options.libName}, commit=${options.commit}, ` +
        `platforms=${selected.map((item) => item.platform).join(',')}, output=v2`
      );
    } catch (err) {
      error(
        `[store-replacement] 替换失败: transaction=${id}, lib=${options.libName}, commit=${options.commit}, ` +
        `phase=${journal.getData().phase}, message=${(err as Error).message}`
      );
      if (await this.replacementCommitted(journal.getData())) {
        warn(
          `[store-replacement] Registry 与磁盘已提交 v2: transaction=${id}, ` +
          `message=${(err as Error).message}, action=finish-cleanup`
        );
        try {
          await this.finalizeReplacement(journal);
          debug(
            `[store-replacement] 提交后清理重试完成: transaction=${id}, output=v2-committed`
          );
          return;
        } catch (cleanupErr) {
          error(
            `[store-replacement] 提交后清理仍未完成: transaction=${id}, ` +
            `message=${(cleanupErr as Error).message}, action=keep-v2-and-journal`
          );
          throw cleanupErr;
        }
      }
      warn(
        `[store-replacement] Registry 或磁盘尚未提交 v2: transaction=${id}, action=restore-old`
      );
      await this.rollbackReplacement(journal);
      throw err;
    }
  }

  private async copyReplacementSource(sourcePath: string, targetPath: string): Promise<void> {
    const sourceIntegrity = await inspectPath(sourcePath);
    const stat = await fs.lstat(sourcePath);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    if (stat.isDirectory()) {
      const total = await getDirSize(sourcePath);
      await copyDirWithProgress(sourcePath, targetPath, total, undefined, { preserveSymlinks: true });
      const result = await verifyCopiedDirectory(sourcePath, targetPath, { preserveSymlinks: true });
      if (!result.valid) throw new Error(`Store 替换暂存复制验证失败: ${sourcePath}`);
    } else if (stat.isSymbolicLink()) {
      await fs.symlink(await fs.readlink(sourcePath), targetPath);
    } else if (stat.isFile()) {
      await fs.copyFile(sourcePath, targetPath);
    } else {
      throw new Error(`Store 替换不支持的来源节点: ${sourcePath}`);
    }
    const targetIntegrity = await inspectPath(targetPath);
    if (!storeImportContentsEqual(sourceIntegrity, targetIntegrity)) {
      throw new Error(`Store 替换暂存内容与来源不一致: ${sourcePath}`);
    }
  }

  private async recoverLegacyReplacements(): Promise<number> {
    const journalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'replacements')
      : undefined;
    const inspection = await StoreReplacementJournal.inspect(journalDir);
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 替换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) {
      const data = journal.getData();
      const [recordedRoot, currentRoot] = await Promise.all([
        resolvePhysicalStoreRoot(data.storePath),
        resolvePhysicalStoreRoot(this.storePath),
      ]);
      if (!pathsEqual(recordedRoot.physicalPath, currentRoot.physicalPath)) {
        error(
          `[store-replacement] 恢复目标验证失败: transaction=${data.id}, ` +
          `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}, action=stop`
        );
        throw new Error(
          `Store 替换日志目标不一致: transaction=${data.id}, ` +
          `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
        );
      }
      this.assertRecoveryIntegrityVersion(
        data.libName,
        data.commit,
        data.id,
        'store-replacement'
      );
      debug(
        `[store-replacement] 中断恢复开始: transaction=${data.id}, phase=${data.phase}, ` +
        `lib=${data.libName}, commit=${data.commit}, targets=${data.targets.length}, ` +
        `store=${currentRoot.physicalPath}`
      );
      await this.assertReplacementRecoveryLayout(data, recordedRoot);
      if (await this.replacementCommitted(data)) {
        await this.finalizeReplacement(journal);
      } else {
        await this.rollbackReplacement(journal);
      }
    }
    return inspection.journals.length;
  }

  /** 恢复日志中的删除和重命名目标必须仍由原 Store 的实体目录承载。 */
  private async assertReplacementRecoveryLayout(
    data: StoreReplacementJournalData,
    root: PhysicalStoreRoot
  ): Promise<void> {
    const commitRoot = path.join(data.storePath, data.libName, data.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'replacement-recovery-commit');
    await assertSafeWritablePath(root, data.stagingRoot, true, 'replacement-recovery-staging');
    for (const target of data.targets) {
      await assertSafeWritablePath(
        root,
        target.targetPath,
        true,
        `replacement-recovery-target-${target.platform}`
      );
      await assertSafeWritablePath(
        root,
        target.backupPath,
        true,
        `replacement-recovery-backup-${target.platform}`
      );
    }
  }

  /** 中断恢复绕过正常导入入口，因此必须重新保护整个库版本的未来完整性记录。 */
  private assertRecoveryIntegrityVersion(
    libName: string,
    commit: string,
    transactionId: string,
    logScope:
      | 'store-import'
      | 'store-replacement'
      | 'store-layout-conversion'
      | 'store-platform-layout-conversion'
  ): void {
    const unknown = findUnknownIntegrityStores(this.registry, libName, commit);
    if (unknown.length === 0) return;
    error(
      `[${logScope}] 未知完整性版本阻止恢复: transaction=${transactionId}, ` +
      `lib=${libName}, commit=${commit}, entries=${unknown
        .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
        .join(',')}, action=keep-content-registry-and-journal`
    );
    throw new Error(
      `Store 恢复目标包含未知完整性版本，整个库版本已保留: ` +
      `${libName}/${commit}; entries=${unknown
        .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
        .join(',')}`
    );
  }

  private async replacementCommitted(data: StoreReplacementJournalData): Promise<boolean> {
    if (!data.newLibrary) return false;
    for (const target of data.targets) {
      if (!target.newEntry) return false;
      const current = this.registry.getStore(
        this.registry.getStoreKey(data.libName, data.commit, target.platform)
      );
      if (
        !current ||
        classifyIntegrityVersion(current.integrityVersion) !== 'current' ||
        current.size !== target.newEntry.size ||
        current.contentHash !== target.newEntry.contentHash ||
        current.fileCount !== target.newEntry.fileCount ||
        current.nodeCount !== target.newEntry.nodeCount
      ) return false;
      try {
        const actual = await getDirectoryIntegrity(target.targetPath);
        if (
          actual.contentHash !== target.newEntry.contentHash ||
          actual.nodeCount !== target.newEntry.nodeCount ||
          actual.fileCount !== target.newEntry.fileCount
        ) return false;
      } catch {
        return false;
      }
    }
    const currentLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    return currentLibrary !== undefined &&
      this.replacementLibraryMatches(currentLibrary, data.newLibrary);
  }

  private async rollbackReplacement(journal: StoreReplacementJournal): Promise<void> {
    const data = journal.getData();
    const modifiedStates = new Set(['backed-up', 'promoted', 'restoring', 'restored']);
    for (const target of data.targets) {
      const current = this.registry.getStore(
        this.registry.getStoreKey(data.libName, data.commit, target.platform)
      );
      const matchesOld = current !== undefined &&
        this.replacementEntryMatches(current, target.oldEntry);
      const matchesNew = current !== undefined && target.newEntry !== undefined &&
        this.replacementEntryMatches(current, target.newEntry);
      if (!matchesOld && !matchesNew) {
        error(
          `[store-replacement] Registry 恢复前验证失败: transaction=${data.id}, ` +
          `platform=${target.platform}, currentVersion=${current?.integrityVersion ?? 'missing'}, ` +
          `currentHash=${current?.contentHash ?? 'missing'}, action=stop`
        );
        throw new Error(
          `Store 替换无法恢复，当前登记与事务快照不一致: ` +
          `transaction=${data.id}, platform=${target.platform}`
        );
      }
    }
    const currentLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const libraryMatchesOld = data.oldLibrary === null
      ? currentLibrary === undefined
      : currentLibrary !== undefined &&
        this.replacementLibraryMatches(currentLibrary, data.oldLibrary);
    const libraryMatchesNew = data.newLibrary !== undefined &&
      currentLibrary !== undefined &&
      this.replacementLibraryMatches(currentLibrary, data.newLibrary);
    if (!libraryMatchesOld && !libraryMatchesNew) {
      error(
        `[store-replacement] 库级登记恢复前验证失败: transaction=${data.id}, ` +
        `currentSize=${currentLibrary?.size ?? 'missing'}, oldSize=${data.oldLibrary?.size ?? 'missing'}, ` +
        `newSize=${data.newLibrary?.size ?? 'missing'}, action=stop`
      );
      throw new Error(`Store 替换无法恢复，库级登记与事务快照不一致: transaction=${data.id}`);
    }
    for (const target of data.targets) {
      if (!modifiedStates.has(target.state) || (await pathExists(target.backupPath))) continue;
      if (!(await this.replacementTargetMatchesOld(target))) {
        throw new Error(
          `Store 替换无法恢复，旧目标备份缺失且正式目录不匹配: ` +
          `transaction=${data.id}, platform=${target.platform}`
        );
      }
      debug(
        `[store-replacement] 识别已恢复目标: transaction=${data.id}, platform=${target.platform}, ` +
        `state=${target.state}, target=${target.targetPath}, action=continue-rollback`
      );
    }
    for (let index = data.targets.length - 1; index >= 0; index--) {
      const target = data.targets[index];
      if (await pathExists(target.backupPath)) {
        await journal.updateTarget(index, { state: 'restoring' });
        await fs.rm(target.targetPath, { recursive: true, force: true });
        await fs.rename(target.backupPath, target.targetPath);
        if (!(await this.replacementTargetMatchesOld(target))) {
          throw new Error(
            `Store 替换恢复后验证失败: transaction=${data.id}, platform=${target.platform}`
          );
        }
        await journal.updateTarget(index, { state: 'restored' });
        debug(
          `[store-replacement] 旧目标恢复完成: transaction=${data.id}, platform=${target.platform}, ` +
          `backup=${target.backupPath}, target=${target.targetPath}, state=restored`
        );
      } else if (modifiedStates.has(target.state) && target.state !== 'restored') {
        await journal.updateTarget(index, { state: 'restored' });
      }
    }
    debug(
      `[store-replacement] 正在恢复 Registry: transaction=${data.id}, ` +
      `entries=${data.targets.length}, output=previous-snapshot`
    );
    await this.registry.restoreStoreReplacementAtomically(
      data.targets.map((target) => target.oldEntry),
      data.oldLibrary
    );
    for (const target of data.targets) {
      const restored = this.registry.getStore(
        this.registry.getStoreKey(data.libName, data.commit, target.platform)
      );
      if (!restored || !this.replacementEntryMatches(restored, target.oldEntry)) {
        error(
          `[store-replacement] Registry 恢复后验证失败: transaction=${data.id}, ` +
          `platform=${target.platform}, expectedHash=${target.oldEntry.contentHash ?? 'missing'}, ` +
          `actualHash=${restored?.contentHash ?? 'missing'}, action=keep-journal`
        );
        throw new Error(
          `Store 替换恢复后平台登记与旧快照不一致: ` +
          `transaction=${data.id}, platform=${target.platform}`
        );
      }
    }
    const restoredLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const libraryRestored = data.oldLibrary === null
      ? restoredLibrary === undefined
      : restoredLibrary !== undefined &&
        this.replacementLibraryMatches(restoredLibrary, data.oldLibrary);
    if (!libraryRestored) {
      error(
        `[store-replacement] 库级登记恢复后验证失败: transaction=${data.id}, ` +
        `expected=${data.oldLibrary ? 'present' : 'missing'}, ` +
        `actual=${restoredLibrary ? 'present' : 'missing'}, action=keep-journal`
      );
      throw new Error(
        `Store 替换恢复后库级登记与旧快照不一致: transaction=${data.id}`
      );
    }
    debug(
      `[store-replacement] Registry 旧快照核验完成: transaction=${data.id}, ` +
      `entries=${data.targets.length}, library=${data.oldLibrary ? 'restored' : 'removed'}, ` +
      'action=complete-rollback'
    );
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    warn(
      `[store-replacement] 回滚完成: transaction=${data.id}, lib=${data.libName}, commit=${data.commit}, output=previous-snapshot-restored`
    );
  }

  private async replacementTargetMatchesOld(target: StoreReplacementTarget): Promise<boolean> {
    try {
      const actual = await getDirectoryIntegrity(target.targetPath);
      const matches =
        actual.integrityVersion === target.oldIntegrity.integrityVersion &&
        actual.fileCount === target.oldIntegrity.fileCount &&
        actual.nodeCount === target.oldIntegrity.nodeCount &&
        actual.contentHash === target.oldIntegrity.contentHash;
      debug(
        `[store-replacement] 旧目标核验: platform=${target.platform}, target=${target.targetPath}, ` +
        `expectedHash=${target.oldIntegrity.contentHash}, actualHash=${actual.contentHash}, result=${matches ? 'match' : 'mismatch'}`
      );
      return matches;
    } catch (err) {
      debug(
        `[store-replacement] 旧目标核验失败: platform=${target.platform}, target=${target.targetPath}, ` +
        `message=${(err as Error).message}, result=unavailable`
      );
      return false;
    }
  }

  private replacementEntryMatches(left: StoreEntry, right: StoreEntry): boolean {
    if (new Set(left.usedBy).size !== left.usedBy.length) return false;
    if (new Set(right.usedBy).size !== right.usedBy.length) return false;
    return left.libName === right.libName &&
      left.commit === right.commit &&
      left.platform === right.platform &&
      left.branch === right.branch &&
      left.url === right.url &&
      left.size === right.size &&
      left.fileCount === right.fileCount &&
      left.nodeCount === right.nodeCount &&
      left.contentHash === right.contentHash &&
      left.integrityVersion === right.integrityVersion &&
      left.createdAt === right.createdAt &&
      left.lastAccess === right.lastAccess &&
      left.unlinkedAt === right.unlinkedAt &&
      left.usedBy.length === right.usedBy.length &&
      left.usedBy.every((project, index) => project === right.usedBy[index]);
  }

  private replacementLibraryMatches(left: LibraryInfo, right: LibraryInfo): boolean {
    return left.libName === right.libName &&
      left.commit === right.commit &&
      left.branch === right.branch &&
      left.url === right.url &&
      left.size === right.size &&
      (left.isGeneral === true) === (right.isGeneral === true) &&
      left.createdAt === right.createdAt &&
      left.lastAccess === right.lastAccess &&
      sameStringMembers(left.platforms, right.platforms) &&
      sameStringMembers(left.referencedBy, right.referencedBy) &&
      sameStringMembers(left.unavailablePlatforms ?? [], right.unavailablePlatforms ?? []);
  }

  private async finalizeReplacement(journal: StoreReplacementJournal): Promise<void> {
    const data = journal.getData();
    for (const target of data.targets) {
      await fs.rm(target.backupPath, { recursive: true, force: true });
    }
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    debug(
      `[store-replacement] 备份清理完成: transaction=${data.id}, targets=${data.targets.length}, output=committed`
    );
  }

  private async assertImportDestination(
    options: StoreImportOptions,
    platforms: string[],
    includeShared: boolean
  ): Promise<void> {
    const root = await resolvePhysicalStoreRoot(this.storePath);
    const commitRoot = path.join(this.storePath, options.libName, options.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'import-commit-root');
    for (const platform of platforms) {
      await assertSafeWritablePath(
        root,
        path.join(commitRoot, platform),
        true,
        `import-platform-${platform}`
      );
    }
    if (includeShared) {
      await assertSafeWritablePath(root, path.join(commitRoot, '_shared'), true, 'import-shared-root');
    }
  }

  private async executePlan(
    options: StoreImportOptions,
    targets: PlannedTarget[],
    registryPlatforms: string[],
    removeStoreKeys: string[] = []
  ): Promise<StoreImportJournalTarget[]> {
    const id = crypto.randomBytes(8).toString('hex');
    const baseDir = path.join(this.storePath, options.libName, options.commit);
    const stagingRoot = path.join(baseDir, `.tanmi-dock-import-${id}`);
    const journalTargets: StoreImportJournalTarget[] = targets.map((target, index) => ({
      ...target,
      stagingPath: path.join(stagingRoot, `${index}-${path.basename(target.targetPath)}`),
      state: 'planned',
    }));
    const journal = await StoreImportJournal.create(
      {
        id,
        libName: options.libName,
        commit: options.commit,
        branch: options.branch ?? '',
        url: options.url ?? '',
        sourceKind: options.sourceKind,
        sourcePath: path.resolve(options.libDir),
        storePath: path.resolve(this.storePath),
        stagingRoot,
        registryPlatforms: [...new Set(registryPlatforms)],
        removeStoreKeys: [...new Set(removeStoreKeys)],
        targets: journalTargets,
      },
      this.options.journalDir
    );
    await this.assertJournalLayout(journal.getData());
    debug(
      `[store-import] 导入开始: transaction=${id}, lib=${options.libName}, commit=${options.commit}, sourceKind=${options.sourceKind}, source=${options.libDir}, staging=${stagingRoot}, targets=${targets.length}`
    );

    let completedBytes = 0;
    try {
      await journal.updatePhase('staging');
      await fs.mkdir(stagingRoot, { recursive: true });
      for (let index = 0; index < journalTargets.length; index++) {
        const target = journalTargets[index];
        const integrity = await this.stageTarget(target, options, completedBytes);
        completedBytes += integrity.size;
        await journal.updateTarget(index, 'staged', integrity);
        debug(
          `[store-import] 暂存验证完成: transaction=${id}, target=${target.targetPath}, staging=${target.stagingPath}, kind=${target.kind}, platform=${target.platform ?? 'none'}, size=${integrity.size}, hash=${integrity.contentHash}`
        );
      }
      await journal.updatePhase('staged');
    } catch (err) {
      await this.abandonUnpromoted(journal).catch((cleanupErr) => {
        error(
          `[store-import] 暂存失败且清理未完成: transaction=${id}, staging=${stagingRoot}, message=${(cleanupErr as Error).message}`
        );
      });
      error(
        `[store-import] 暂存失败: transaction=${id}, lib=${options.libName}, commit=${options.commit}, source=${options.libDir}, message=${(err as Error).message}`
      );
      throw err;
    }

    await this.promote(journal);
    const promotedTargets = journal.getData();
    await this.verifyPromotedTargets(promotedTargets);
    const entries = await this.buildEntriesFromJournal(promotedTargets);
    await journal.markPromoted(entries);
    try {
      const library = this.registry.previewLibraryFromStores(
        {
          libName: options.libName,
          commit: options.commit,
          branch: options.branch ?? '',
          url: options.url ?? '',
        },
        entries,
        removeStoreKeys
      );
      await this.registry.mergeImportedStoresAtomically(
        entries,
        library ? [library] : [],
        removeStoreKeys
      );
      await this.assertRegistryMatchesDisk(journal.getData(), entries, library);
      await journal.updatePhase('registry-saved');
    } catch (err) {
      error(
        `[store-import] Store 登记保存失败，保留恢复日志: transaction=${id}, lib=${options.libName}, commit=${options.commit}, entries=${entries.length}, message=${(err as Error).message}`
      );
      throw err;
    }
    await this.finishJournal(journal);
    debug(
      `[store-import] 导入完成: transaction=${id}, lib=${options.libName}, commit=${options.commit}, targets=${targets.length}, entries=${entries.length}, output=${baseDir}`
    );
    return journalTargets.map((target) => ({ ...target, state: 'promoted' }));
  }

  private async stageTarget(
    target: StoreImportJournalTarget,
    options: StoreImportOptions,
    completedBytes: number
  ): Promise<StoreImportTargetIntegrity> {
    const root = await resolvePhysicalStoreRoot(this.storePath);
    await assertSafeWritablePath(root, target.stagingPath, false, 'stage-target');
    await fs.mkdir(path.dirname(target.stagingPath), { recursive: true });
    await assertSafeWritablePath(root, target.stagingPath, false, 'stage-target-created');
    let copied = true;
    if (options.sourceKind === 'download') {
      try {
        await fs.rename(target.sourcePath, target.stagingPath);
        copied = false;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      }
    }

    if (copied) {
      const sourceStat = await fs.lstat(target.sourcePath);
      if (sourceStat.isDirectory()) {
        const total = await getDirSize(target.sourcePath);
        await copyDirWithProgress(
          target.sourcePath,
          target.stagingPath,
          total,
          (copiedBytes) =>
            options.onProgress?.(
              completedBytes + copiedBytes,
              options.totalSize ?? total,
              target.platform ?? path.basename(target.targetPath)
            ),
          { preserveSymlinks: true }
        );
        const verification = await verifyCopiedDirectory(target.sourcePath, target.stagingPath, {
          preserveSymlinks: true,
        });
        if (!verification.valid) {
          throw new Error(`Store 暂存验证失败: ${verification.error ?? target.stagingPath}`);
        }
      } else if (sourceStat.isSymbolicLink()) {
        await fs.symlink(await fs.readlink(target.sourcePath), target.stagingPath);
      } else if (sourceStat.isFile()) {
        await fs.copyFile(target.sourcePath, target.stagingPath);
      } else {
        throw new Error(`Store 导入不支持的文件类型: ${target.sourcePath}`);
      }
    }

    const integrity = await inspectPath(target.stagingPath);
    if (copied) {
      const sourceIntegrity = await inspectPath(target.sourcePath);
      if (!storeImportContentsEqual(sourceIntegrity, integrity)) {
        throw new Error(`Store 暂存内容与来源不一致: ${target.sourcePath}`);
      }
    }
    options.onProgress?.(
      completedBytes + integrity.size,
      options.totalSize ?? completedBytes + integrity.size,
      target.platform ?? path.basename(target.targetPath)
    );
    return integrity;
  }

  private async promote(journal: StoreImportJournal): Promise<void> {
    const beforePromotion = journal.getData();
    await this.assertJournalLayout(beforePromotion);
    if (beforePromotion.phase === 'staged') {
      await journal.updatePhase('promoting');
    } else if (beforePromotion.phase !== 'promoting') {
      throw new Error(
        `Store 导入当前阶段不允许提升: transaction=${beforePromotion.id}, phase=${beforePromotion.phase}`
      );
    }
    const initial = journal.getData();
    for (let index = 0; index < initial.targets.length; index++) {
      const current = journal.getData().targets[index];
      if (!current.integrity) {
        throw new Error(`Store 导入目标缺少完整性记录: ${current.stagingPath}`);
      }

      if (current.state === 'promoted') {
        await this.assertPromotedTargetIntegrity(initial.id, current);
        continue;
      }

      if (await pathExists(current.targetPath)) {
        const existingIntegrity = await inspectPath(current.targetPath);
        if (!storeImportContentsEqual(existingIntegrity, current.integrity)) {
          throw new Error(`Store 导入恢复发现目标冲突: ${current.targetPath}`);
        }
        if (current.state === 'staged') {
          await journal.updateTarget(index, 'promoting');
        }
        await fs.rm(current.stagingPath, { recursive: true, force: true });
        await journal.updateTarget(index, 'promoted');
        debug(
          `[store-import] 已存在目标验证完成: transaction=${initial.id}, target=${current.targetPath}, state=promoted, hash=${existingIntegrity.contentHash}`
        );
        continue;
      }
      if (!(await pathExists(current.stagingPath))) {
        throw new Error(`Store 暂存与最终目标均不存在: ${current.stagingPath}`);
      }
      const stagedIntegrity = await inspectPath(current.stagingPath);
      if (!storeImportContentsEqual(stagedIntegrity, current.integrity)) {
        throw new Error(`Store 暂存内容在提升前发生变化: ${current.stagingPath}`);
      }

      if (current.state === 'staged') {
        await journal.updateTarget(index, 'promoting');
      }
      await fs.mkdir(path.dirname(current.targetPath), { recursive: true });
      await this.assertJournalLayout(journal.getData());
      await fs.rename(current.stagingPath, current.targetPath);
      const promotedIntegrity = await inspectPath(current.targetPath);
      if (!storeImportContentsEqual(promotedIntegrity, current.integrity)) {
        throw new Error(`Store 最终内容验证失败: ${current.targetPath}`);
      }
      await journal.updateTarget(index, 'promoted');
      debug(
        `[store-import] 目标提升完成: transaction=${initial.id}, lib=${initial.libName}, commit=${initial.commit}, kind=${current.kind}, platform=${current.platform ?? 'none'}, target=${current.targetPath}, state=promoted`
      );
    }
  }

  private async assertPromotedTargetIntegrity(
    transactionId: string,
    target: StoreImportJournalTarget
  ): Promise<void> {
    if (!target.integrity) {
      throw new Error(`Store 导入目标缺少完整性记录: ${target.targetPath}`);
    }
    let actual: StoreImportTargetIntegrity;
    try {
      actual = await inspectPath(target.targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        error(
          `[store-import] 已提升目标复核失败: transaction=${transactionId}, target=${target.targetPath}, result=missing`
        );
        throw new Error(
          `Store 已提升目标不存在，保留恢复日志: transaction=${transactionId}, target=${target.targetPath}`
        );
      }
      throw err;
    }
    if (!storeImportContentsEqual(actual, target.integrity)) {
      error(
        `[store-import] 已提升目标复核失败: transaction=${transactionId}, target=${target.targetPath}, result=changed, recordedHash=${target.integrity.contentHash}, actualHash=${actual.contentHash}`
      );
      throw new Error(
        `Store 已提升目标内容发生变化，保留恢复日志: transaction=${transactionId}, target=${target.targetPath}`
      );
    }
    debug(
      `[store-import] 已提升目标复核完成: transaction=${transactionId}, target=${target.targetPath}, kind=${target.kind}, platform=${target.platform ?? 'none'}, size=${actual.size}, hash=${actual.contentHash}`
    );
  }

  private async verifyPromotedTargets(data: StoreImportJournalData): Promise<void> {
    if (data.targets.some((target) => target.state !== 'promoted')) {
      throw new Error(`Store 导入仍有未提升目标: transaction=${data.id}, phase=${data.phase}`);
    }
    for (const target of data.targets) {
      await this.assertPromotedTargetIntegrity(data.id, target);
    }
  }

  private async assertJournalLayout(
    data: StoreImportJournalData,
    root?: PhysicalStoreRoot
  ): Promise<void> {
    const storeRoot = root ?? (await resolvePhysicalStoreRoot(data.storePath));
    const commitRoot = path.join(data.storePath, data.libName, data.commit);
    await assertSafeWritablePath(storeRoot, commitRoot, true, 'commit-root');
    await assertSafeWritablePath(storeRoot, data.stagingRoot, true, 'staging-root');

    for (const target of data.targets) {
      await assertSafeWritablePath(storeRoot, target.stagingPath, false, 'staging-target-parent');
      await assertSafeWritablePath(
        storeRoot,
        target.targetPath,
        target.kind !== 'shared-entry',
        `final-target-${target.kind}`
      );
    }
    for (const platform of data.registryPlatforms) {
      const contentPath =
        platform === GENERAL_PLATFORM || platform === SHARED_PLATFORM
          ? path.join(commitRoot, '_shared')
          : path.join(commitRoot, platform);
      await assertSafeWritablePath(storeRoot, contentPath, true, `registry-platform-${platform}`);
    }
  }

  private async assertRegistryMatchesDisk(
    data: StoreImportJournalData,
    entries: StoreEntry[],
    expectedLibrary: LibraryInfo | null
  ): Promise<void> {
    for (const entry of entries) {
      const key = this.registry.getStoreKey(entry.libName, entry.commit, entry.platform);
      const registered = this.registry.getStore(key);
      if (!registered || !storeEntryMatchesDisk(registered, entry)) {
        error(
          `[store-import] Registry 复核失败: transaction=${data.id}, key=${key}, registeredSize=${registered?.size ?? 'missing'}, actualSize=${entry.size}, registeredHash=${registered?.contentHash ?? 'missing'}, actualHash=${entry.contentHash ?? 'missing'}`
        );
        throw new Error(
          `Store 登记与磁盘不一致，保留恢复日志: transaction=${data.id}, key=${key}`
        );
      }
    }
    for (const key of data.removeStoreKeys) {
      if (this.registry.getStore(key)) {
        error(
          `[store-import] Registry 复核失败: transaction=${data.id}, key=${key}, result=stale-conversion-entry`
        );
        throw new Error(
          `Store 类型转换旧登记仍然存在，保留恢复日志: transaction=${data.id}, key=${key}`
        );
      }
    }
    if (expectedLibrary) {
      const key = this.registry.getLibraryKey(expectedLibrary.libName, expectedLibrary.commit);
      const registered = this.registry.getLibrary(key);
      const expectedPlatforms = [...expectedLibrary.platforms].sort();
      const registeredPlatforms = [...(registered?.platforms ?? [])].sort();
      if (
        !registered ||
        registered.size !== expectedLibrary.size ||
        registered.isGeneral !== expectedLibrary.isGeneral ||
        JSON.stringify(registeredPlatforms) !== JSON.stringify(expectedPlatforms)
      ) {
        error(
          `[store-import] 库登记复核失败: transaction=${data.id}, key=${key}, registeredPlatforms=${registeredPlatforms.join(',') || 'missing'}, expectedPlatforms=${expectedPlatforms.join(',')}, registeredSize=${registered?.size ?? 'missing'}, expectedSize=${expectedLibrary.size}`
        );
        throw new Error(
          `库登记与当前 Store 不一致，保留恢复日志: transaction=${data.id}, key=${key}`
        );
      }
    }
    debug(
      `[store-import] Registry 与磁盘复核完成: transaction=${data.id}, phase=${data.phase}, entries=${entries.length}, removed=${data.removeStoreKeys.join(',') || 'none'}`
    );
  }

  private async buildEntriesFromJournal(data: StoreImportJournalData): Promise<StoreEntry[]> {
    return this.buildStoreEntries(
      data.libName,
      data.commit,
      data.branch,
      data.url,
      data.registryPlatforms
    );
  }

  private async buildStoreEntries(
    libName: string,
    commit: string,
    branch: string,
    url: string,
    platforms: string[]
  ): Promise<StoreEntry[]> {
    const entries: StoreEntry[] = [];
    const now = new Date().toISOString();
    for (const platform of [...new Set(platforms)]) {
      const contentPath =
        platform === GENERAL_PLATFORM || platform === SHARED_PLATFORM
          ? path.join(this.storePath, libName, commit, '_shared')
          : path.join(this.storePath, libName, commit, platform);
      if (!(await pathExists(contentPath))) continue;
      const integrity = await getDirectoryIntegrity(contentPath);
      entries.push({
        libName,
        commit,
        platform,
        branch,
        url,
        ...integrity,
        usedBy: [],
        unlinkedAt: Date.now(),
        createdAt: now,
        lastAccess: now,
      });
    }
    return entries;
  }

  private async hasSharedContent(libName: string, commit: string): Promise<boolean> {
    const sharedPath = path.join(this.storePath, libName, commit, '_shared');
    try {
      return (await fs.readdir(sharedPath)).length > 0;
    } catch {
      return false;
    }
  }

  private async abandonUnpromoted(journal: StoreImportJournal): Promise<void> {
    const data = journal.getData();
    await this.assertJournalLayout(data);
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    await removeEmptyAncestors(path.dirname(data.stagingRoot), data.storePath);
    debug(
      `[store-import] 未提升导入已清理: transaction=${data.id}, phase=${data.phase}, staging=${data.stagingRoot}, output=none`
    );
  }

  private async finishJournal(journal: StoreImportJournal): Promise<void> {
    const data = journal.getData();
    await this.assertJournalLayout(data);
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    debug(
      `[store-import] 恢复产物清理完成: transaction=${data.id}, phase=${data.phase}, staging=${data.stagingRoot}`
    );
  }
}
