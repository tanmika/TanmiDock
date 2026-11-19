import fs from 'fs/promises';
import path from 'path';
import { copyDir, getDirectoryContentIdentity } from '../utils/fs-utils.js';
import { detectLocalCommit } from '../utils/git.js';
import { debug, error, info } from '../utils/logger.js';
import type { Transaction } from './transaction.js';
import { PROJECT_MUTABLE_SHARED_DIRECTORIES } from './project-shared-content.js';
import { isPlatformDir } from './platform.js';

const MATERIALIZATION_MARKER = '.tanmi-dock-materialized.json';

/** General 项目受管副本根目录中的物化标记文件名。 */
export const MATERIALIZATION_MARKER_FILE = MATERIALIZATION_MARKER;

interface MaterializationMarker {
  version: 1;
  kind: 'store-shared-root';
  sourcePath: string;
}

export type GeneralProjectDirectoryState =
  | 'missing'
  | 'managed-copy'
  | 'managed-copy-other-source'
  | 'legacy-store-link'
  | 'foreign-link'
  /** 没有物化标记，但 commit 与内容都和 Store `_shared` 一致，可由项目事务接管。 */
  | 'unmanaged-identical-copy'
  | 'physical-directory'
  | 'other-node';

export interface GeneralProjectDirectoryInspection {
  state: GeneralProjectDirectoryState;
  actualSourcePath?: string;
  /** `physical-directory` 时说明与 Store 内容不一致的原因，便于用户定位本地改动。 */
  reason?: string;
}

export type MaterializedStoreReferenceInspection =
  | {
      state: 'managed-copy';
      recordedSourcePath: string;
      expectedSourcePath: string;
    }
  | {
      state: 'stale';
      reason:
        | 'marker-missing-or-invalid'
        | 'recorded-source-missing'
        | 'expected-source-missing'
        | 'source-mismatch';
      recordedSourcePath?: string;
      expectedSourcePath: string;
    };

export type PlatformProjectDirectoryState =
  | 'missing'
  | 'managed-platform-container'
  | 'managed-platform-container-stale'
  | 'store-platform-link'
  | 'foreign-link'
  | 'physical-directory'
  | 'other-node';

export interface PlatformProjectDirectoryInspection {
  state: PlatformProjectDirectoryState;
  actualSourcePath?: string;
  reason?: string;
}

export interface PrepareWritableDirectoriesOptions {
  projectRoot: string;
  storePath: string;
  reason: string;
  transaction: Transaction;
  dryRun?: boolean;
  /** 项目副本中是否保留来源目录的链接；可变缓存需要展开链接以隔离 Store。 */
  preserveMaterializedSymlinks?: boolean;
  /** Store 中的可变目录来源缺失时，允许创建空的项目副本。 */
  allowMissingStoreSource?: boolean;
}

export interface WritablePreparationResult {
  requestedPath: string;
  status: 'safe' | 'materialized' | 'planned';
  materializedPaths: string[];
}

function isPathInsideOrEqual(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const comparableRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const comparableTarget =
    process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const relative = path.relative(comparableRoot, comparableTarget);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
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

async function findNearestExistingPath(targetPath: string): Promise<string | null> {
  let current = path.resolve(targetPath);
  while (true) {
    if (await pathExists(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function resolveStorePath(storePath: string): Promise<string> {
  try {
    return await fs.realpath(storePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return path.resolve(storePath);
    throw err;
  }
}

async function resolveThroughExistingAncestor(targetPath: string): Promise<string> {
  const resolvedTarget = path.resolve(targetPath);
  const existingPath = await findNearestExistingPath(resolvedTarget);
  if (!existingPath) return resolvedTarget;
  try {
    const realExistingPath = await fs.realpath(existingPath);
    const remaining = path.relative(existingPath, resolvedTarget);
    return path.resolve(realExistingPath, remaining);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return resolvedTarget;
    throw err;
  }
}

/** 将缺失目标的路径解析到最近实体祖先，用于判断悬空链接是否仍属于 Store。 */
async function resolvePathForContainment(targetPath: string): Promise<string> {
  const missingSegments: string[] = [];
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const realCurrent = await fs.realpath(current);
      return path.resolve(realCurrent, ...missingSegments.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' &&
          (err as NodeJS.ErrnoException).code !== 'ENOTDIR') {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(targetPath);
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

async function resolveSymbolicLinkTarget(linkPath: string): Promise<string> {
  try {
    return await fs.realpath(linkPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    const linkTarget = await fs.readlink(linkPath);
    return path.resolve(path.dirname(linkPath), linkTarget);
  }
}

function pathsEqual(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (process.platform === 'win32') {
    return resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
  }
  return resolvedLeft === resolvedRight;
}

async function pathsReferToSameLocation(left: string, right: string): Promise<boolean> {
  try {
    const [realLeft, realRight] = await Promise.all([fs.realpath(left), fs.realpath(right)]);
    return pathsEqual(realLeft, realRight);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return pathsEqual(left, right);
  }
}

async function filesEqual(left: string, right: string): Promise<boolean> {
  const [leftContent, rightContent] = await Promise.all([
    fs.readFile(left),
    fs.readFile(right),
  ]);
  return leftContent.equals(rightContent);
}

async function sharedEntriesEqual(projectEntry: string, storeEntry: string): Promise<boolean> {
  const [projectStat, storeStat] = await Promise.all([
    fs.lstat(projectEntry),
    fs.lstat(storeEntry),
  ]);
  if (projectStat.isSymbolicLink() && storeStat.isSymbolicLink()) {
    const [projectTarget, storeTarget] = await Promise.all([
      fs.readlink(projectEntry),
      fs.readlink(storeEntry),
    ]);
    return projectTarget === storeTarget;
  }
  if (projectStat.isSymbolicLink()) {
    const actualSource = await resolveSymbolicLinkTarget(projectEntry);
    return pathsReferToSameLocation(actualSource, storeEntry);
  }
  if (projectStat.isFile() && storeStat.isFile()) {
    return filesEqual(projectEntry, storeEntry);
  }
  if (
    projectStat.isDirectory() &&
    !projectStat.isSymbolicLink() &&
    storeStat.isDirectory() &&
    !storeStat.isSymbolicLink()
  ) {
    const [projectIdentity, storeIdentity] = await Promise.all([
      getDirectoryContentIdentity(projectEntry),
      getDirectoryContentIdentity(storeEntry),
    ]);
    return (
      projectIdentity.contentHash === storeIdentity.contentHash &&
      projectIdentity.nodeCount === storeIdentity.nodeCount &&
      projectIdentity.fileCount === storeIdentity.fileCount
    );
  }
  return false;
}

/**
 * 判断目录是否已经承载 CodePac action 产生的平台链接。
 * action 的 targetdir 可以任意嵌套，不能按固定目录名判断；只沿实体目录向下检查，
 * 通过链接目标是否落在当前 Store 提交目录中确认这是受管输出。
 */
export async function isManagedActionOutputDirectory(
  directoryPath: string,
  storeCommitPath: string
): Promise<boolean> {
  const resolvedStoreCommitPath = await fs.realpath(storeCommitPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return path.resolve(storeCommitPath);
    throw err;
  });
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(directoryPath, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isSymbolicLink() && isPlatformDir(entry.name)) {
      const target = await resolveSymbolicLinkTarget(entryPath);
      if (isPathInsideOrEqual(resolvedStoreCommitPath, target)) return true;
    }
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      if (await isManagedActionOutputDirectory(entryPath, storeCommitPath)) return true;
    }
  }
  return false;
}

/** 共享项与 Store 对应项是否一致（链接比较目标，文件逐字节，目录比较内容标识）。 */
export async function sharedEntryMatchesStore(projectEntry: string, storeEntry: string): Promise<boolean> {
  return sharedEntriesEqual(projectEntry, storeEntry);
}

async function isPhysicalDirectory(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(targetPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function withRealPath(target: string): Promise<string[]> {
  const resolved = path.resolve(target);
  const real = await fs.realpath(resolved).catch(() => null);
  return real && !pathsEqual(real, resolved) ? [resolved, real] : [resolved];
}

export type NestedDependencyEntryInspection =
  | { nested: false }
  | {
      nested: true;
      kind: 'store-link' | 'general-copy' | 'platform-container';
      /** 能证明内容与 Store 一致；只在 verify 时核对（父库整体被替换时才需要）。 */
      unchanged: boolean;
      reason?: string;
    };

/**
 * 识别父库共享目录中由 td 装入的嵌套依赖：指向 Store 中其它库的链接、带物化标记的 General
 * 副本、平台链接指向 Store 中其它库的平台容器。它们由各自的链接流程处理（含本地修改的
 * 询问与 --force 备份），父库核对共享内容与刷新共享视图时跳过，避免整目录替换丢掉修改。
 */
export async function inspectNestedDependencyEntry(
  entryPath: string,
  ownerStoreCommitPath: string,
  options: { verify?: boolean } = {}
): Promise<NestedDependencyEntryInspection> {
  const storeRoots = await withRealPath(path.resolve(ownerStoreCommitPath, '..', '..'));
  const ownerRoots = await withRealPath(ownerStoreCommitPath);
  const insideStore = (target: string) => storeRoots.some((root) => isPathInsideOrEqual(root, target));
  const insideOwner = (target: string) => ownerRoots.some((root) => isPathInsideOrEqual(root, target));
  let stat;
  try {
    stat = await fs.lstat(entryPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { nested: false };
    throw err;
  }
  if (stat.isSymbolicLink()) {
    const target = await resolveSymbolicLinkTarget(entryPath);
    return insideStore(target) && !insideOwner(target)
      ? { nested: true, kind: 'store-link', unchanged: true }
      : { nested: false };
  }
  if (!stat.isDirectory()) return { nested: false };

  const marker = await readMaterializationMarker(entryPath);
  if (marker && insideStore(marker.sourcePath) && !insideOwner(marker.sourcePath)) {
    if (!options.verify) return { nested: true, kind: 'general-copy', unchanged: true };
    const comparison = await compareUnmanagedGeneralDirectory(entryPath, marker.sourcePath);
    return comparison.identical
      ? { nested: true, kind: 'general-copy', unchanged: true }
      : { nested: true, kind: 'general-copy', unchanged: false, reason: comparison.reason };
  }

  let commitPath: string | null = null;
  const platforms: string[] = [];
  for (const entry of await fs.readdir(entryPath, { withFileTypes: true })) {
    if (!entry.isSymbolicLink() || !isPlatformDir(entry.name)) continue;
    const target = await resolveSymbolicLinkTarget(path.join(entryPath, entry.name));
    if (!insideStore(target) || insideOwner(target)) return { nested: false };
    const candidate = path.dirname(target);
    if (commitPath && !pathsEqual(commitPath, candidate)) return { nested: false };
    commitPath = candidate;
    platforms.push(entry.name);
  }
  if (!commitPath) return { nested: false };
  if (!options.verify) return { nested: true, kind: 'platform-container', unchanged: true };
  const inspection = await inspectPlatformProjectDirectory(entryPath, commitPath, platforms);
  return inspection.state === 'managed-platform-container'
    ? { nested: true, kind: 'platform-container', unchanged: true }
    : { nested: true, kind: 'platform-container', unchanged: false, reason: inspection.reason };
}

/**
 * 逐项核对父库共享目录与 Store 对应目录，跳过 Store 中没有的嵌套依赖与可变缓存目录。
 * require-unchanged 用于父库整体会被替换的场景：嵌套依赖必须能证明未修改。
 */
export async function compareSharedDirectoryIgnoringNested(
  projectDir: string,
  storeDir: string,
  ownerStoreCommitPath: string,
  mode: 'skip' | 'require-unchanged',
  displayRoot: string = projectDir
): Promise<{ identical: true } | { identical: false; reason: string }> {
  const [projectEntries, storeEntries] = await Promise.all([
    fs.readdir(projectDir, { withFileTypes: true }),
    fs.readdir(storeDir, { withFileTypes: true }),
  ]);
  const storeNames = new Set(storeEntries.map((entry) => entry.name));
  const projectNames = new Set(projectEntries.map((entry) => entry.name));
  const shown = (name: string) =>
    path.relative(displayRoot, path.join(projectDir, name)).split(path.sep).join('/');
  for (const entry of projectEntries.sort((left, right) => left.name.localeCompare(right.name))) {
    const projectEntry = path.join(projectDir, entry.name);
    // 可变缓存目录（如 CodePac 的 .cache）属于项目，不与 Store 比较。
    if (PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name) && entry.isDirectory()) continue;
    if (!storeNames.has(entry.name)) {
      const nested = await inspectNestedDependencyEntry(projectEntry, ownerStoreCommitPath, {
        verify: mode === 'require-unchanged',
      });
      if (!nested.nested) return { identical: false, reason: `项目目录多出条目: ${shown(entry.name)}` };
      if (mode === 'require-unchanged' && !nested.unchanged) {
        return {
          identical: false,
          reason: `嵌套依赖有本地修改: ${shown(entry.name)}${nested.reason ? `（${nested.reason}）` : ''}`,
        };
      }
      continue;
    }
    const storeEntry = path.join(storeDir, entry.name);
    if (await sharedEntriesEqual(projectEntry, storeEntry)) continue;
    if ((await isPhysicalDirectory(projectEntry)) && (await isPhysicalDirectory(storeEntry))) {
      const nestedComparison = await compareSharedDirectoryIgnoringNested(
        projectEntry,
        storeEntry,
        ownerStoreCommitPath,
        mode,
        displayRoot
      );
      if (!nestedComparison.identical) return nestedComparison;
      continue;
    }
    return { identical: false, reason: `共享项内容不匹配: ${shown(entry.name)}` };
  }
  const missing = storeEntries
    .filter((entry) => !projectNames.has(entry.name) && !PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name))
    .map((entry) => shown(entry.name));
  if (missing.length > 0) return { identical: false, reason: `项目目录缺少条目: ${missing.join(',')}` };
  return { identical: true };
}

/** 目录（不含 Store 中已有的同名项）里是否装有嵌套依赖；用于决定共享视图按项刷新。 */
export async function containsNestedDependencyEntries(
  projectDir: string,
  storeDir: string,
  ownerStoreCommitPath: string
): Promise<boolean> {
  if (!(await isPhysicalDirectory(projectDir)) || !(await isPhysicalDirectory(storeDir))) return false;
  for (const entry of await fs.readdir(projectDir, { withFileTypes: true })) {
    const projectEntry = path.join(projectDir, entry.name);
    const storeEntry = path.join(storeDir, entry.name);
    if (!(await pathExists(storeEntry))) {
      if ((await inspectNestedDependencyEntry(projectEntry, ownerStoreCommitPath)).nested) return true;
      continue;
    }
    if (await containsNestedDependencyEntries(projectEntry, storeEntry, ownerStoreCommitPath)) return true;
  }
  return false;
}

/**
 * 识别 TanmiDock 生成的平台链接容器。平台子目录必须准确指向当前 Store，根目录中的
 * 其它条目必须能与 `_shared` 中的同名内容对应；额外文件或已变化的项目副本会停止转换。
 */
export async function inspectPlatformProjectDirectory(
  directoryPath: string,
  storeCommitPath: string,
  expectedPlatforms: string[],
  ignoredEntryPaths: readonly string[] = []
): Promise<PlatformProjectDirectoryInspection> {
  let stat;
  try {
    stat = await fs.lstat(directoryPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    throw err;
  }

  const expectedPlatformSet = new Set(expectedPlatforms);
  if (stat.isSymbolicLink()) {
    const actualSourcePath = await resolveSymbolicLinkTarget(directoryPath);
    let linksToExpectedPlatform = false;
    for (const platform of expectedPlatforms) {
      if (await pathsReferToSameLocation(
        actualSourcePath,
        path.join(storeCommitPath, platform)
      )) {
        linksToExpectedPlatform = true;
        break;
      }
    }
    return {
      state: linksToExpectedPlatform ? 'store-platform-link' : 'foreign-link',
      actualSourcePath,
    };
  }
  if (!stat.isDirectory()) return { state: 'other-node' };

  const ignoredEntries = new Set(ignoredEntryPaths.map((entryPath) => path.resolve(entryPath)));
  const entries = (await fs.readdir(directoryPath, { withFileTypes: true })).filter(
    (entry) => !ignoredEntries.has(path.resolve(directoryPath, entry.name))
  );
  const linkedPlatforms = new Set<string>();
  const sharedPath = path.join(storeCommitPath, '_shared');
  for (const entry of entries) {
    const projectEntry = path.join(directoryPath, entry.name);
    if (expectedPlatformSet.has(entry.name)) {
      if (!entry.isSymbolicLink()) {
        return {
          state: 'physical-directory',
          reason: `平台项不是符号链接: ${entry.name}`,
        };
      }
      const target = await resolveSymbolicLinkTarget(projectEntry);
      if (!(await pathsReferToSameLocation(
        target,
        path.join(storeCommitPath, entry.name)
      ))) {
        return {
          state: 'physical-directory',
          reason: `平台链接目标不匹配: ${entry.name}`,
        };
      }
      linkedPlatforms.add(entry.name);
      continue;
    }

    const storeEntry = path.join(sharedPath, entry.name);
    if (PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name)) {
      if (!entry.isDirectory()) {
        return {
          state: 'physical-directory',
          reason: `项目可变共享项不是目录: ${entry.name}`,
        };
      }
      continue;
    }
    if (
      !(await pathExists(storeEntry)) &&
      (await inspectNestedDependencyEntry(projectEntry, storeCommitPath)).nested
    ) {
      debug(
        `[store-write-guard] 跳过嵌套依赖: directory=${projectEntry}, store=${storeCommitPath}, ` +
          'reason=nested-dependency'
      );
      continue;
    }
    try {
      if (!(await sharedEntriesEqual(projectEntry, storeEntry))) {
        if (
          entry.isDirectory() &&
          !entry.isSymbolicLink() &&
          (await isPhysicalDirectory(storeEntry)) &&
          (
            await compareSharedDirectoryIgnoringNested(projectEntry, storeEntry, storeCommitPath, 'skip')
          ).identical
        ) {
          debug(
            `[store-write-guard] 共享目录除嵌套依赖外与 Store 一致: directory=${projectEntry}, ` +
              `store=${storeCommitPath}, reason=nested-dependency`
          );
          continue;
        }
        if (
          entry.isDirectory() &&
          await isManagedActionOutputDirectory(projectEntry, storeCommitPath)
        ) {
          debug(
            `[store-write-guard] 保留 action 物化目录: directory=${projectEntry}, ` +
              `store=${storeCommitPath}, reason=managed-platform-descendant`
          );
          continue;
        }
        return {
          state: 'managed-platform-container-stale',
          reason: `共享项内容不匹配: ${entry.name}`,
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          state: 'physical-directory',
          reason: `共享项无法对应 Store: ${entry.name}`,
        };
      }
      throw err;
    }
  }

  const missingPlatforms = expectedPlatforms.filter((platform) => !linkedPlatforms.has(platform));
  if (missingPlatforms.length > 0) {
    return {
      state: 'physical-directory',
      reason: `缺少平台链接: ${missingPlatforms.join(',')}`,
    };
  }
  const sharedEntries = await fs.readdir(sharedPath, { withFileTypes: true }).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  );
  const projectEntryNames = new Set(entries.map((entry) => entry.name));
  const missingSharedEntries = sharedEntries
    .map((entry) => entry.name)
    .filter((entryName) => !projectEntryNames.has(entryName));
  if (missingSharedEntries.length > 0) {
    return {
      state: 'managed-platform-container-stale',
      reason: `缺少 Store 共享项: ${missingSharedEntries.join(',')}`,
    };
  }
  return { state: 'managed-platform-container' };
}

async function readMaterializationMarker(
  directoryPath: string
): Promise<MaterializationMarker | null> {
  try {
    const markerContent = await fs.readFile(
      path.join(directoryPath, MATERIALIZATION_MARKER),
      'utf-8'
    );
    const marker = JSON.parse(markerContent) as Partial<MaterializationMarker>;
    if (
      marker.version !== 1 ||
      marker.kind !== 'store-shared-root' ||
      typeof marker.sourcePath !== 'string' ||
      !path.isAbsolute(marker.sourcePath)
    ) {
      return null;
    }
    return marker as MaterializationMarker;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

async function isSharedMaterializationSource(storePath: string, targetPath: string): Promise<boolean> {
  const resolvedStorePath = path.resolve(storePath);
  const resolvedTargetPath = await resolvePathForContainment(targetPath);
  const comparableStorePath =
    process.platform === 'win32' ? resolvedStorePath.toLowerCase() : resolvedStorePath;
  const comparableTargetPath =
    process.platform === 'win32' ? resolvedTargetPath.toLowerCase() : resolvedTargetPath;
  const relative = path.relative(comparableStorePath, comparableTargetPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep).filter(Boolean);
  return parts.length >= 3 && parts[2].toLowerCase() === '_shared';
}

function isSharedRoot(storePath: string, targetPath: string): boolean {
  const relative = path.relative(path.resolve(storePath), path.resolve(targetPath));
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep).filter(Boolean);
  return parts.length === 3 && parts[2].toLowerCase() === '_shared';
}

function isManagedSourceForSameLibrary(
  recordedSourcePath: string,
  expectedSourcePath: string
): boolean {
  const expected = path.resolve(expectedSourcePath);
  const storeRoot = path.resolve(expected, '..', '..', '..');
  if (!isSharedRoot(storeRoot, expected) || !isSharedRoot(storeRoot, recordedSourcePath)) {
    return false;
  }
  const recordedParts = path.relative(storeRoot, path.resolve(recordedSourcePath)).split(path.sep);
  const expectedParts = path.relative(storeRoot, expected).split(path.sep);
  return recordedParts[0] === expectedParts[0];
}

/**
 * 判断 General 项目目录是否为 TanmiDock 从指定 Store _shared 创建的项目副本。
 * 该标记让后续 link 保留 action 生成内容，而不是重新替换为 Store 链接。
 */
export async function isMaterializedStoreDirectory(
  directoryPath: string,
  expectedSourcePath: string
): Promise<boolean> {
  try {
    return (await inspectMaterializedStoreReference(directoryPath, expectedSourcePath)).state ===
      'managed-copy';
  } catch {
    return false;
  }
}

/**
 * 严格核对 General 项目副本标记。明确失效状态作为 stale 返回，读取权限、I/O 和程序异常
 * 继续抛给调用方，供 Registry 提交链路决定是否停止。
 */
export async function inspectMaterializedStoreReference(
  directoryPath: string,
  expectedSourcePath: string
): Promise<MaterializedStoreReferenceInspection> {
  const expectedSource = path.resolve(expectedSourcePath);
  const marker = await readMaterializationMarker(directoryPath);
  if (!marker) {
    return {
      state: 'stale',
      reason: 'marker-missing-or-invalid',
      expectedSourcePath: expectedSource,
    };
  }

  let recordedRealPath: string;
  try {
    recordedRealPath = await fs.realpath(marker.sourcePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' ||
        (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
      return {
        state: 'stale',
        reason: 'recorded-source-missing',
        recordedSourcePath: marker.sourcePath,
        expectedSourcePath: expectedSource,
      };
    }
    throw err;
  }

  let expectedRealPath: string;
  try {
    expectedRealPath = await fs.realpath(expectedSource);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' ||
        (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
      return {
        state: 'stale',
        reason: 'expected-source-missing',
        recordedSourcePath: marker.sourcePath,
        expectedSourcePath: expectedSource,
      };
    }
    throw err;
  }

  if (
    !isPathInsideOrEqual(recordedRealPath, expectedRealPath) ||
    !isPathInsideOrEqual(expectedRealPath, recordedRealPath)
  ) {
    return {
      state: 'stale',
      reason: 'source-mismatch',
      recordedSourcePath: marker.sourcePath,
      expectedSourcePath: expectedSource,
    };
  }
  return {
    state: 'managed-copy',
    recordedSourcePath: marker.sourcePath,
    expectedSourcePath: expectedSource,
  };
}

/**
 * 判断目录标记是否属于指定 Store 来源。该检查不要求 Store 内容仍然存在，供 reset
 * 在删除缓存前识别受管项目副本；链接有效性仍由 isMaterializedStoreDirectory 判断。
 */
export async function hasMaterializationMarkerForSource(
  directoryPath: string,
  expectedSourcePath: string
): Promise<boolean> {
  const marker = await readMaterializationMarker(directoryPath);
  return marker ? pathsEqual(marker.sourcePath, expectedSourcePath) : false;
}

/**
 * 读取物化标记记录的 Store 来源；标记缺失或格式无效时返回 null。
 * 只说明目录曾由 TanmiDock 创建，不代表内容仍与来源一致，调用方需要自行核对内容。
 */
export async function readMaterializationSource(directoryPath: string): Promise<string | null> {
  return (await readMaterializationMarker(directoryPath))?.sourcePath ?? null;
}

/** 统一分类 General 项目目录，所有链接、状态和清理流程共享同一目录语义。 */
export async function inspectGeneralProjectDirectory(
  directoryPath: string,
  expectedSourcePath: string
): Promise<GeneralProjectDirectoryInspection> {
  let stat;
  try {
    stat = await fs.lstat(directoryPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    throw err;
  }

  if (stat.isSymbolicLink()) {
    const actualSourcePath = await resolveSymbolicLinkTarget(directoryPath);
    return {
      state: (await pathsReferToSameLocation(actualSourcePath, expectedSourcePath))
        ? 'legacy-store-link'
        : 'foreign-link',
      actualSourcePath,
    };
  }

  if (stat.isDirectory()) {
    if (await isMaterializedStoreDirectory(directoryPath, expectedSourcePath)) {
      return { state: 'managed-copy' };
    }
    const marker = await readMaterializationMarker(directoryPath);
    if (
      marker &&
      isManagedSourceForSameLibrary(marker.sourcePath, expectedSourcePath)
    ) {
      return {
        state: 'managed-copy-other-source',
        actualSourcePath: marker.sourcePath,
      };
    }
    const comparison = await compareUnmanagedGeneralDirectory(directoryPath, expectedSourcePath);
    if (comparison.identical) {
      return { state: 'unmanaged-identical-copy' };
    }
    return {
      state: 'physical-directory',
      reason: comparison.reason,
    };
  }

  return { state: 'other-node' };
}

/**
 * 核对 General 受管副本是否仍与 Store `_shared` 一致。物化标记只说明目录由 TanmiDock 创建，
 * 换成 Store 链接（--soft）会丢弃目录内容，因此替换前必须确认没有本地修改或新增文件。
 */
export async function compareManagedGeneralCopy(
  directoryPath: string,
  expectedSourcePath: string
): Promise<{ identical: true } | { identical: false; reason: string }> {
  return compareUnmanagedGeneralDirectory(directoryPath, expectedSourcePath);
}

/**
 * 核对没有物化标记的 General 项目目录是否就是 Store `_shared` 的同一份内容。
 * 这类目录通常由其它工具（如 codepac）直接检出，内容与 Store 相同但缺少 TanmiDock 标记。
 * `.git` 只核对 commit，因为 git 运行时会改写 index、logs 等文件；其余条目逐项比较内容。
 * 任一条目无法对应都按不一致处理，调用方继续保留目录并停止。
 */
async function compareUnmanagedGeneralDirectory(
  directoryPath: string,
  expectedSourcePath: string
): Promise<{ identical: true } | { identical: false; reason: string }> {
  const source = path.resolve(expectedSourcePath);
  const expectedCommit = path.basename(path.dirname(source)).toLowerCase();
  let sourceStat;
  try {
    sourceStat = await fs.lstat(source);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { identical: false, reason: `Store 来源不存在: ${source}` };
    }
    throw err;
  }
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    return { identical: false, reason: `Store 来源不是实体目录: ${source}` };
  }

  const comparableEntries = async (dir: string): Promise<Map<string, import('fs').Dirent>> =>
    new Map(
      (await fs.readdir(dir, { withFileTypes: true }))
        .filter((entry) =>
          entry.name !== MATERIALIZATION_MARKER &&
          !PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name)
        )
        .map((entry) => [entry.name, entry])
    );
  const [projectEntries, storeEntries] = await Promise.all([
    comparableEntries(directoryPath),
    comparableEntries(source),
  ]);

  for (const name of PROJECT_MUTABLE_SHARED_DIRECTORIES) {
    const projectStat = await fs.lstat(path.join(directoryPath, name)).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
    );
    if (projectStat && !projectStat.isDirectory()) {
      return { identical: false, reason: `项目可变共享项不是目录: ${name}` };
    }
  }
  const ownerStoreCommitPath = path.dirname(source);
  const extra: string[] = [];
  let nestedChange: string | null = null;
  for (const name of [...projectEntries.keys()].filter((entry) => !storeEntries.has(entry)).sort()) {
    // 父库副本中由 td 装入的嵌套依赖不算多出条目，但父库被整体替换时它们必须未修改。
    const nested = await inspectNestedDependencyEntry(path.join(directoryPath, name), ownerStoreCommitPath, {
      verify: true,
    });
    if (!nested.nested) extra.push(name);
    else if (!nested.unchanged && !nestedChange) {
      nestedChange = `嵌套依赖有本地修改: ${name}${nested.reason ? `（${nested.reason}）` : ''}`;
    }
  }
  if (extra.length > 0) {
    return { identical: false, reason: `项目目录多出条目: ${extra.join(',')}` };
  }
  if (nestedChange) return { identical: false, reason: nestedChange };
  const missing = [...storeEntries.keys()].filter((name) => !projectEntries.has(name));
  if (missing.length > 0) {
    return { identical: false, reason: `项目目录缺少条目: ${missing.sort().join(',')}` };
  }

  for (const name of [...projectEntries.keys()].sort()) {
    const projectEntry = path.join(directoryPath, name);
    if (name === '.git') {
      const actualCommit = (await detectLocalCommit(directoryPath))?.toLowerCase() ?? null;
      if (!actualCommit || !actualCommit.startsWith(expectedCommit)) {
        return {
          identical: false,
          reason: `.git commit 不匹配: expected=${expectedCommit}, actual=${actualCommit ?? 'unknown'}`,
        };
      }
      continue;
    }
    if (!(await sharedEntriesEqual(projectEntry, path.join(source, name)))) {
      if (
        (await isPhysicalDirectory(projectEntry)) &&
        (await isPhysicalDirectory(path.join(source, name)))
      ) {
        const comparison = await compareSharedDirectoryIgnoringNested(
          projectEntry,
          path.join(source, name),
          ownerStoreCommitPath,
          'require-unchanged',
          directoryPath
        );
        if (comparison.identical) continue;
        if (comparison.reason.startsWith('嵌套依赖有本地修改')) return comparison;
      }
      return { identical: false, reason: `共享项内容不匹配: ${name}` };
    }
  }
  return { identical: true };
}

/**
 * 创建 General 项目受管物理副本。调用方负责先用项目事务备份可替换路径；本函数
 * 对普通物理目录和普通文件始终停止处理，并在独立调用失败时恢复原符号链接。
 */
export async function createManagedGeneralProjectDirectory(
  directoryPath: string,
  sourcePath: string
): Promise<'created' | 'retained'> {
  const target = path.resolve(directoryPath);
  const source = path.resolve(sourcePath);
  const inspection = await inspectGeneralProjectDirectory(target, source);
  debug(
    `[store-write-guard] General 项目目录创建开始: target=${target}, source=${source}, ` +
      `inputState=${inspection.state}, actualSource=${inspection.actualSourcePath ?? 'none'}`
  );

  if (inspection.state === 'managed-copy') {
    debug(
      `[store-write-guard] General 项目目录保持不变: target=${target}, source=${source}, ` +
        'inputState=managed-copy, output=retained'
    );
    return 'retained';
  }
  if (inspection.state === 'managed-copy-other-source') {
    throw new Error(
      `General 项目受管副本来源不同，需要先由项目事务备份: ${target}`
    );
  }
  if (inspection.state === 'unmanaged-identical-copy') {
    throw new Error(
      `General 项目目录与 Store 一致但缺少标记，需要先由项目事务备份后接管: ${target}`
    );
  }
  if (inspection.state === 'physical-directory' || inspection.state === 'other-node') {
    const message =
      `项目依赖路径包含未受管内容，已保留并停止 General 链接: ${target}`;
    error(
      `[store-write-guard] General 项目目录拒绝替换: target=${target}, source=${source}, ` +
        `inputState=${inspection.state}, action=keep-and-stop`
    );
    throw new Error(message);
  }

  const originalLinkTarget =
    inspection.state === 'legacy-store-link' || inspection.state === 'foreign-link'
      ? await fs.readlink(target)
      : null;
  if (originalLinkTarget !== null) await fs.unlink(target);

  try {
    const sourceStat = await fs.lstat(source);
    if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
      throw new Error(`General Store 来源不是实体目录: ${source}`);
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    // General 项目副本展开内部链接，确保项目写入不会通过子链接回到 Store。
    await copyDir(source, target, { preserveSymlinks: false });
    const marker: MaterializationMarker = {
      version: 1,
      kind: 'store-shared-root',
      sourcePath: source,
    };
    await fs.writeFile(
      path.join(target, MATERIALIZATION_MARKER),
      JSON.stringify(marker, null, 2),
      'utf-8'
    );
    debug(
      `[store-write-guard] General 项目目录创建完成: target=${target}, source=${source}, ` +
        `inputState=${inspection.state}, marker=${MATERIALIZATION_MARKER}, output=managed-copy`
    );
    return 'created';
  } catch (err) {
    await fs.rm(target, { recursive: true, force: true }).catch(() => {});
    if (originalLinkTarget !== null) {
      await fs.symlink(
        originalLinkTarget,
        target,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    }
    error(
      `[store-write-guard] General 项目目录创建失败: target=${target}, source=${source}, ` +
        `inputState=${inspection.state}, restored=${originalLinkTarget !== null}, ` +
        `message=${(err as Error).message}`
    );
    throw err;
  }
}

/** 移除项目副本标记，使 unlink 后的普通目录不再被 link 当作受管副本。 */
export async function removeMaterializationMarker(directoryPath: string): Promise<boolean> {
  const markerPath = path.join(directoryPath, MATERIALIZATION_MARKER);
  try {
    await fs.unlink(markerPath);
    debug(
      `[store-write-guard] 项目副本标记已移除: directory=${directoryPath}, marker=${markerPath}`
    );
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function findStoreBackedLink(
  requestedPath: string,
  projectRoot: string,
  resolvedStorePath: string
): Promise<{ linkPath: string; sourcePath: string } | null> {
  const resolvedProjectRoot = path.resolve(projectRoot);
  const resolvedRequestedPath = path.resolve(requestedPath);
  if (!isPathInsideOrEqual(resolvedProjectRoot, resolvedRequestedPath)) return null;

  const relative = path.relative(resolvedProjectRoot, resolvedRequestedPath);
  const segments = relative === '' ? [] : relative.split(path.sep).filter(Boolean);
  let current = resolvedProjectRoot;

  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    if (!stat.isSymbolicLink()) continue;

    let sourcePath: string;
    try {
      sourcePath = await resolveSymbolicLinkTarget(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const containmentSourcePath = await resolvePathForContainment(sourcePath);
    if (isPathInsideOrEqual(resolvedStorePath, containmentSourcePath)) {
      return { linkPath: current, sourcePath };
    }
  }

  return null;
}

async function materializeStoreLink(
  linkPath: string,
  sourcePath: string,
  reason: string,
  transaction: Transaction,
  markSharedRoot: boolean,
  preserveSymlinks: boolean,
  allowMissingSource: boolean
): Promise<void> {
  const parentDir = path.dirname(linkPath);
  const baseName = path.basename(linkPath);
  const artifactPrefix = `.${baseName}.tanmi-dock-${transaction.id}`;
  const tempPath = path.join(parentDir, `${artifactPrefix}-materializing`);
  const backupPath = path.join(parentDir, `${artifactPrefix}-link-backup`);
  const startedAt = Date.now();

  if ((await pathExists(tempPath)) || (await pathExists(backupPath))) {
    throw new Error(`事务专属目录已经存在，拒绝覆盖: ${artifactPrefix}`);
  }
  const operationIndex = await transaction.recordOperation({
    type: 'materialize',
    target: linkPath,
    source: sourcePath,
    backup: backupPath,
    temp: tempPath,
  });
  debug(
    `[store-write-guard] 物化事务记录完成: transaction=${transaction.id}, operation=${operationIndex}, reason=${reason}, link=${linkPath}, source=${sourcePath}, temp=${tempPath}, backup=${backupPath}, state=prepared`
  );
  info(`正在创建嵌套 action 项目副本: ${linkPath}`);

  try {
    let sourceAvailable = true;
    let materializationMode: 'copy' | 'empty-copy' = 'copy';
    try {
      // 跟随来源本身的符号链接，只有目标实体不存在时才进入空副本流程。
      await fs.stat(sourcePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && allowMissingSource) {
        sourceAvailable = false;
        materializationMode = 'empty-copy';
        await fs.mkdir(tempPath, { recursive: true });
        debug(
          `[store-write-guard] Store 来源缺失，创建空项目副本: transaction=${transaction.id}, ` +
            `operation=${operationIndex}, link=${linkPath}, source=${sourcePath}, state=empty-copy`
        );
      } else {
        throw err;
      }
    }
    if (sourceAvailable) {
      await copyDir(sourcePath, tempPath, { preserveSymlinks });
    }
    if (markSharedRoot) {
      const marker: MaterializationMarker = {
        version: 1,
        kind: 'store-shared-root',
        sourcePath,
      };
      await fs.writeFile(
        path.join(tempPath, MATERIALIZATION_MARKER),
        JSON.stringify(marker, null, 2),
        'utf-8'
      );
      debug(
        `[store-write-guard] General 项目副本标记完成: transaction=${transaction.id}, operation=${operationIndex}, target=${tempPath}, source=${sourcePath}`
      );
    }
    debug(
      `[store-write-guard] 物化准备完成: transaction=${transaction.id}, operation=${operationIndex}, ` +
        `source=${sourcePath}, temp=${tempPath}, mode=${materializationMode}, state=ready`
    );
    const currentStat = await fs.lstat(linkPath);
    const currentSource = await resolveSymbolicLinkTarget(linkPath);
    const comparableCurrentSource =
      process.platform === 'win32'
        ? path.resolve(currentSource).toLowerCase()
        : path.resolve(currentSource);
    const comparableSourcePath =
      process.platform === 'win32'
        ? path.resolve(sourcePath).toLowerCase()
        : path.resolve(sourcePath);
    if (!currentStat.isSymbolicLink() || comparableCurrentSource !== comparableSourcePath) {
      throw new Error(`共享链接在复制期间发生变化: ${linkPath}`);
    }

    await fs.rename(linkPath, backupPath);
    debug(
      `[store-write-guard] 原链接已备份: transaction=${transaction.id}, operation=${operationIndex}, link=${linkPath}, backup=${backupPath}, state=link-backed-up`
    );
    await fs.rename(tempPath, linkPath);
    await transaction.markCompleted(operationIndex);
    debug(
      `[store-write-guard] 物化完成: transaction=${transaction.id}, operation=${operationIndex}, link=${linkPath}, state=project-copy, durationMs=${Date.now() - startedAt}`
    );
    info(`嵌套 action 使用项目副本: ${linkPath}`);
  } catch (err) {
    const recoveryErrors: string[] = [];
    try {
      const targetExists = await pathExists(linkPath);
      const backupExists = await pathExists(backupPath);
      if (!targetExists && backupExists) {
        await fs.rename(backupPath, linkPath);
        debug(
          `[store-write-guard] 物化异常恢复完成: transaction=${transaction.id}, operation=${operationIndex}, link=${linkPath}, state=source-link-restored`
        );
      }
    } catch (recoveryErr) {
      recoveryErrors.push(`恢复原链接失败: ${(recoveryErr as Error).message}`);
    }
    try {
      await fs.rm(tempPath, { recursive: true, force: true });
      debug(
        `[store-write-guard] 物化异常临时目录清理完成: transaction=${transaction.id}, operation=${operationIndex}, temp=${tempPath}`
      );
    } catch (cleanupErr) {
      recoveryErrors.push(`清理临时目录失败: ${(cleanupErr as Error).message}`);
    }
    error(
      `[store-write-guard] 物化失败: transaction=${transaction.id}, operation=${operationIndex}, reason=${reason}, link=${linkPath}, source=${sourcePath}, message=${(err as Error).message}, recovery=${recoveryErrors.join(' | ') || 'completed'}`
    );
    if (recoveryErrors.length > 0) {
      throw new Error(`${(err as Error).message}; ${recoveryErrors.join('; ')}`);
    }
    throw err;
  }
}

/**
 * 将项目中指向 Store _shared 根目录或其子目录的链接转换为项目物理目录。
 * 目录转换纳入 link 事务，失败或进程中断后可以恢复原链接。
 */
export async function prepareWritableDirectory(
  requestedPath: string,
  options: PrepareWritableDirectoriesOptions
): Promise<WritablePreparationResult> {
  const requested = path.resolve(requestedPath);
  const projectRoot = path.resolve(options.projectRoot);
  const resolvedStorePath = await resolveStorePath(options.storePath);
  const resolvedProjectRoot = await resolveThroughExistingAncestor(projectRoot);
  const materializedPaths: string[] = [];
  debug(
    `[store-write-guard] 检查开始: reason=${options.reason}, requested=${requested}, projectRoot=${projectRoot}, store=${resolvedStorePath}`
  );

  const resolvedRequestedPath = await resolveThroughExistingAncestor(requested);
  const requestedInsideProject =
    isPathInsideOrEqual(projectRoot, requested) ||
    isPathInsideOrEqual(resolvedProjectRoot, resolvedRequestedPath);
  if (!requestedInsideProject && isPathInsideOrEqual(resolvedStorePath, resolvedRequestedPath)) {
    const message = `拒绝直接写入 Store: reason=${options.reason}, target=${requested}`;
    error(`[store-write-guard] ${message}`);
    throw new Error(message);
  }

  if (options.dryRun) {
    const storeBackedLink = await findStoreBackedLink(requested, projectRoot, resolvedStorePath);
    if (storeBackedLink) {
      if (!(await isSharedMaterializationSource(resolvedStorePath, storeBackedLink.sourcePath))) {
        const message = `拒绝物化非共享子目录链接: reason=${options.reason}, link=${storeBackedLink.linkPath}, source=${storeBackedLink.sourcePath}`;
        error(`[store-write-guard] ${message}`);
        throw new Error(message);
      }
      debug(
        `[store-write-guard] 预演检测到共享链接: reason=${options.reason}, link=${storeBackedLink.linkPath}, source=${storeBackedLink.sourcePath}, requested=${requested}`
      );
      return {
        requestedPath: requested,
        status: 'planned',
        materializedPaths: [storeBackedLink.linkPath],
      };
    }
    debug(
      `[store-write-guard] 预演检查完成: reason=${options.reason}, requested=${requested}, status=safe`
    );
    return { requestedPath: requested, status: 'safe', materializedPaths: [] };
  }

  while (true) {
    const storeBackedLink = await findStoreBackedLink(requested, projectRoot, resolvedStorePath);
    if (!storeBackedLink) break;
    if (!(await isSharedMaterializationSource(resolvedStorePath, storeBackedLink.sourcePath))) {
      const message = `拒绝物化非共享子目录链接: reason=${options.reason}, link=${storeBackedLink.linkPath}, source=${storeBackedLink.sourcePath}`;
      error(`[store-write-guard] ${message}`);
      throw new Error(message);
    }

    debug(
      `[store-write-guard] 检测到共享链接: reason=${options.reason}, link=${storeBackedLink.linkPath}, source=${storeBackedLink.sourcePath}`
    );
    await materializeStoreLink(
      storeBackedLink.linkPath,
      storeBackedLink.sourcePath,
      options.reason,
      options.transaction,
      isSharedRoot(resolvedStorePath, storeBackedLink.sourcePath),
      options.preserveMaterializedSymlinks ?? true,
      options.allowMissingStoreSource === true &&
        PROJECT_MUTABLE_SHARED_DIRECTORIES.has(path.basename(storeBackedLink.linkPath))
    );
    materializedPaths.push(storeBackedLink.linkPath);
  }

  await assertPathOutsideStore(requested, options.storePath, options.reason);
  const status = materializedPaths.length > 0 ? 'materialized' : 'safe';
  debug(
    `[store-write-guard] 检查完成: reason=${options.reason}, requested=${requested}, status=${status}, materialized=${materializedPaths.join(',') || 'none'}`
  );
  return { requestedPath: requested, status, materializedPaths };
}

/**
 * 在底层文件操作前验证目标及其最近存在祖先均位于 Store 外。
 */
export async function assertPathOutsideStore(
  targetPath: string,
  storePath: string,
  operation: string
): Promise<void> {
  const resolvedStorePath = await resolveStorePath(storePath);
  const existingPath = await findNearestExistingPath(targetPath);
  if (!existingPath) return;

  let realExistingPath: string;
  try {
    realExistingPath = await fs.realpath(existingPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    const stat = await fs.lstat(existingPath);
    realExistingPath = stat.isSymbolicLink()
      ? await resolveSymbolicLinkTarget(existingPath)
      : path.resolve(existingPath);
  }
  if (isPathInsideOrEqual(resolvedStorePath, realExistingPath)) {
    const message = `拒绝通过 action 修改 Store: operation=${operation}, target=${path.resolve(targetPath)}, resolvedAncestor=${realExistingPath}`;
    error(`[store-write-guard] ${message}`);
    throw new Error(message);
  }

  debug(
    `[store-write-guard] 底层检查通过: operation=${operation}, target=${path.resolve(targetPath)}, resolvedAncestor=${realExistingPath}`
  );
}
