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
import type {
  AbsorbLocalResult,
  AbsorbProgressOptions,
  AbsorbResult,
  NestedAbsorbInfo,
} from './store.js';
import {
  StoreImportJournal,
  type StoreImportJournalData,
  type StoreImportJournalTarget,
  type StoreImportTargetIntegrity,
  type StoreImportTargetKind,
} from './store-import-journal.js';

export interface StoreImportOptions extends AbsorbProgressOptions {
  libDir: string;
  libName: string;
  commit: string;
  branch?: string;
  url?: string;
  sourceKind: 'download' | 'local';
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
  nestedLibraries: NestedAbsorbInfo[];
}

interface StoreImportServiceOptions {
  journalDir?: string;
}

interface GeneralImportResult {
  sharedPath: string;
  added: boolean;
}

const KNOWN_IMPORT_PLATFORMS = new Set(KNOWN_PLATFORM_VALUES);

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
    recorded.contentHash === actual.contentHash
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
  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly options: StoreImportServiceOptions = {}
  ) {}

  async importLibrary(options: StoreImportOptions & { platforms: string[] }): Promise<AbsorbResult> {
    const normalizedPlatforms = [...new Set(options.platforms.map(normalizePlatformValue))];
    assertSafeImportRequest(this.storePath, options, normalizedPlatforms);
    await this.assertImportDestination(options, normalizedPlatforms, true);
    const plan = await this.planLibraryImport(options, normalizedPlatforms);
    const hasPlannedShared = [...plan.targets, ...plan.skippedTargets].some(
      (target) => target.kind === 'shared-entry'
    );
    const registryPlatforms = [
      ...normalizedPlatforms,
      ...(hasPlannedShared || (await this.hasSharedContent(options.libName, options.commit))
        ? [SHARED_PLATFORM]
        : []),
    ];
    const generalKey = this.registry.getStoreKey(
      options.libName,
      options.commit,
      GENERAL_PLATFORM
    );
    const removeStoreKeys = this.registry.getStore(generalKey) ? [generalKey] : [];
    const addedTargets = await this.executePlan(
      options,
      plan.targets,
      registryPlatforms,
      removeStoreKeys
    );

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
      nestedLibraries: plan.nestedLibraries,
    };
  }

  async importGeneral(options: StoreImportOptions): Promise<GeneralImportResult> {
    assertSafeImportRequest(this.storePath, options);
    await this.assertImportDestination(options, [], true);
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
      throw new Error(
        `Store 已登记平台内容，拒绝转换为 General: ${options.libName}@${options.commit}`
      );
    }
    const baseDir = path.join(this.storePath, options.libName, options.commit);
    const sharedPath = path.join(baseDir, '_shared');
    const sourceShared = path.join(options.libDir, '_shared');
    const sourcePath = (await pathExists(sourceShared)) ? sourceShared : options.libDir;
    const target: PlannedTarget = { kind: 'general', sourcePath, targetPath: sharedPath };
    let added = true;

    const sharedKey = this.registry.getStoreKey(options.libName, options.commit, SHARED_PLATFORM);
    const removeStoreKeys = this.registry.getStore(sharedKey) ? [sharedKey] : [];
    if (await pathExists(sharedPath)) {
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
    return { sharedPath, added };
  }

  async importLocalLibrary(options: StoreImportOptions): Promise<AbsorbLocalResult> {
    assertSafeImportRequest(this.storePath, options);
    const entries = await fs.readdir(options.libDir, { withFileTypes: true });
    const platforms = entries
      .filter((entry) => entry.isDirectory() && isPlatformDir(entry.name))
      .map((entry) => normalizePlatformValue(entry.name));

    if (platforms.length === 0) {
      const result = await this.importGeneral(options);
      return {
        isGeneral: true,
        platforms: [GENERAL_PLATFORM],
        size: await getDirSize(result.sharedPath),
        nestedLibraries: [],
      };
    }

    const result = await this.importLibrary({ ...options, platforms });
    let size = 0;
    for (const platform of platforms) {
      size += await getDirSize(path.join(this.storePath, options.libName, options.commit, platform));
    }
    return {
      isGeneral: false,
      platforms,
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
    const inspection = await StoreImportJournal.inspectPending(options.journalDir);
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 导入日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }

    let recovered = 0;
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
        const library = service.buildLibraryInfo(
          promotedData.libName,
          promotedData.commit,
          promotedData.branch,
          promotedData.url,
          entries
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
          service.buildLibraryInfo(
            promotedData.libName,
            promotedData.commit,
            promotedData.branch,
            promotedData.url,
            entries
          )
        );
      }
      await service.finishJournal(journal);
      recovered++;
    }
    return recovered;
  }

  private async planLibraryImport(
    options: StoreImportOptions,
    platforms: string[]
  ): Promise<PlannedImport> {
    const baseDir = path.join(this.storePath, options.libName, options.commit);
    const sharedDir = path.join(baseDir, '_shared');
    const targets: PlannedTarget[] = [];
    const skippedTargets: PlannedTarget[] = [];
    const nestedLibraries: NestedAbsorbInfo[] = [];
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

      if (entry.isDirectory() && entry.name === 'dependencies') {
        const dependencyEntries = await fs.readdir(sourcePath, { withFileTypes: true });
        for (const dependencyEntry of dependencyEntries) {
          const dependencySource = path.join(sourcePath, dependencyEntry.name);
          if (dependencyEntry.isDirectory()) {
            const nestedCommit = await detectLocalCommit(dependencySource);
            if (nestedCommit) {
              try {
                const nested = await this.importLocalLibrary({
                  libDir: dependencySource,
                  libName: dependencyEntry.name,
                  commit: nestedCommit,
                  branch: '',
                  url: '',
                  sourceKind: options.sourceKind,
                });
                nestedLibraries.push({
                  libName: dependencyEntry.name,
                  commit: nestedCommit,
                  platforms: nested.platforms,
                  isGeneral: nested.isGeneral,
                  size: nested.size,
                });
                nestedLibraries.push(...nested.nestedLibraries);
                continue;
              } catch (err) {
                error(
                  `[store-import] 嵌套导入失败: parent=${options.libName}, nested=${dependencyEntry.name}, commit=${nestedCommit}, source=${dependencySource}, message=${(err as Error).message}`
                );
                throw err;
              }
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
        await assertSameContent(target.sourcePath, target.targetPath);
        skippedTargets.push(target);
        debug(
          `[store-import] 目标已存在且内容一致: lib=${options.libName}, commit=${options.commit}, kind=${target.kind}, platform=${target.platform ?? 'none'}, source=${target.sourcePath}, target=${target.targetPath}`
        );
      } else {
        newTargets.push(target);
      }
    }
    return { targets: newTargets, skippedTargets, nestedLibraries };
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
      const library = this.buildLibraryInfo(
        options.libName,
        options.commit,
        options.branch ?? '',
        options.url ?? '',
        entries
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

  private buildLibraryInfo(
    libName: string,
    commit: string,
    branch: string,
    url: string,
    importedEntries: StoreEntry[]
  ): LibraryInfo | null {
    const stores = new Map<string, StoreEntry>();
    for (const key of this.registry.getLibraryStoreKeys(libName, commit)) {
      const entry = this.registry.getStore(key);
      if (entry) stores.set(entry.platform, entry);
    }
    for (const entry of importedEntries) stores.set(entry.platform, entry);

    const concretePlatforms = [...stores.keys()].filter(
      (platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM
    );
    const isGeneral = concretePlatforms.length === 0 && stores.has(GENERAL_PLATFORM);
    const platforms = isGeneral ? [GENERAL_PLATFORM] : concretePlatforms;
    if (platforms.length === 0) return null;

    let size = platforms.reduce((total, platform) => total + (stores.get(platform)?.size ?? 0), 0);
    if (!isGeneral) {
      size += stores.get(SHARED_PLATFORM)?.size ?? stores.get(GENERAL_PLATFORM)?.size ?? 0;
    }
    const existing = this.registry.getLibrary(this.registry.getLibraryKey(libName, commit));
    const now = new Date().toISOString();
    return {
      libName,
      commit,
      branch: existing?.branch || branch,
      url: existing?.url || url,
      platforms,
      size,
      isGeneral,
      referencedBy: [],
      createdAt: existing?.createdAt ?? now,
      lastAccess: now,
      unavailablePlatforms: existing?.unavailablePlatforms,
    };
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
