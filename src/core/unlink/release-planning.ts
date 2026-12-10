/**
 * unlink --release 的只读规划：判断项目中每个依赖路径是否只包含 TanmiDock 生成、
 * 可由 `td link` 重建的内容，并推算 Registry 引用的注销结果。
 *
 * 可释放的内容只有三类：指向 Store 的符号链接、与 Store 来源逐项一致的文件与目录、
 * 以及 CodePac 在项目中维护的可变缓存目录（PROJECT_MUTABLE_SHARED_DIRECTORIES）。
 * 任何不一致都让该依赖整体保留，避免删除用户改动。
 */
import fs from 'fs/promises';
import path from 'path';
import type RegistryManager from '../registry.js';
import type { DependencyRef, ImplicitStoreReference, ProjectInfo } from '../../types/index.js';
import { isCaseInsensitiveFS, SHARED_PLATFORM } from '../platform.js';
import { PROJECT_MUTABLE_SHARED_DIRECTORIES } from '../project-shared-content.js';
import { resolveProjectDependencyPath } from '../project-dependency-path.js';
import {
  MATERIALIZATION_MARKER_FILE,
  readMaterializationSource,
} from '../store-write-protection.js';
import { getUnknownIntegrityCommitKeys } from '../store-integrity.js';
import { detectLocalCommit } from '../../utils/git.js';
import { isPathMissingError } from '../../utils/fs-utils.js';
import { debug } from '../../utils/logger.js';
import {
  groupUnlinkDependencies,
  type UnlinkDependencyGroup,
  type UnlinkProjectRegistration,
} from './planning.js';

export type ReleaseDependencyAction = 'release' | 'missing' | 'skip';
export type ReleaseDependencyLayout = 'store-link' | 'directory' | 'missing' | 'other';

export interface ReleaseDependencyPlan {
  libName: string;
  commit: string;
  platforms: string[];
  localPath: string;
  /** release：删除项目路径；missing：路径已不存在；skip：保留路径和引用。 */
  action: ReleaseDependencyAction;
  layout: ReleaseDependencyLayout;
  /** skip 时说明第一处无法确认可重建的内容。 */
  reason?: string;
  /** 按可重建缓存删除、未与 Store 比较内容的项目可变目录。 */
  rebuildablePaths: string[];
}

export interface ReleaseRegistryOutcome {
  /** 全部依赖释放时移除项目登记；有依赖被跳过时保留项目和这些依赖的引用。 */
  projectRegistration: 'removed' | 'retained';
  releasedStoreKeys: string[];
  retainedStoreKeys: string[];
  /** 释放后不再有任何项目引用的 Store key，会记录 unlinkedAt。 */
  unreferencedStoreKeys: string[];
  remainingDependencies: DependencyRef[];
  remainingImplicitReferences: ImplicitStoreReference[];
}

export interface UnlinkReleasePlan {
  absolutePath: string;
  normalizedPath: string;
  projectHash: string;
  dependencies: ReleaseDependencyPlan[];
  /** 需要删除的最外层项目路径；嵌套在其中的依赖随父路径一起删除。 */
  removalPaths: string[];
  registry: ReleaseRegistryOutcome;
}

interface TreeInspectionContext {
  projectRoot: string;
  storeRoots: string[];
  dependencies: Map<string, ReleaseDependencyPlan>;
  rebuildablePaths: string[];
}

type TreeVerdict = { releasable: true } | { releasable: false; reason: string };

const RELEASABLE: TreeVerdict = { releasable: true };
const FILE_COMPARE_CHUNK = 1024 * 1024;

/** 大小写不敏感的文件系统上统一比较键，避免 3rdparty 与 3rdParty 被当作不同路径。 */
function pathKey(target: string): string {
  const resolved = path.resolve(target);
  return isCaseInsensitiveFS() ? resolved.toLowerCase() : resolved;
}

function isInsideOrEqual(root: string, target: string): boolean {
  const relative = path.relative(pathKey(root), pathKey(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function displayPath(projectRoot: string, target: string): string {
  return path.relative(projectRoot, target).split(path.sep).join('/');
}

function depthOf(target: string): number {
  return path.resolve(target).split(path.sep).filter(Boolean).length;
}

/** 链接目标（包括悬空链接）是否落在 Store 逻辑路径或物理路径之内。 */
async function isStoreTarget(storeRoots: string[], target: string): Promise<boolean> {
  const candidates = [path.resolve(target)];
  try {
    candidates.push(await fs.realpath(target));
  } catch (err) {
    if (!isPathMissingError(err) && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') throw err;
  }
  return candidates.some((candidate) =>
    storeRoots.some((root) => isInsideOrEqual(root, candidate))
  );
}

async function statOrNull(target: string): Promise<import('fs').Stats | null> {
  try {
    return await fs.stat(target);
  } catch (err) {
    if (isPathMissingError(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw err;
  }
}

async function lstatOrNull(target: string): Promise<import('fs').Stats | null> {
  try {
    return await fs.lstat(target);
  } catch (err) {
    if (isPathMissingError(err) || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw err;
  }
}

async function filesEqual(left: string, right: string, size: number): Promise<boolean> {
  const [leftHandle, rightHandle] = await Promise.all([fs.open(left, 'r'), fs.open(right, 'r')]);
  try {
    const leftBuffer = Buffer.alloc(Math.min(FILE_COMPARE_CHUNK, Math.max(size, 1)));
    const rightBuffer = Buffer.alloc(leftBuffer.length);
    let position = 0;
    while (position < size) {
      const length = Math.min(leftBuffer.length, size - position);
      const [leftRead, rightRead] = await Promise.all([
        leftHandle.read(leftBuffer, 0, length, position),
        rightHandle.read(rightBuffer, 0, length, position),
      ]);
      if (leftRead.bytesRead !== length || rightRead.bytesRead !== length) return false;
      if (!leftBuffer.subarray(0, length).equals(rightBuffer.subarray(0, length))) return false;
      position += length;
    }
    return true;
  } finally {
    await Promise.all([leftHandle.close(), rightHandle.close()]);
  }
}

/**
 * 递归核对项目目录。counterpart 是 Store 中对应的来源目录；为 null 时目录内只允许
 * 链接、嵌套依赖、可变缓存和空目录。
 */
async function inspectTree(
  directoryPath: string,
  counterpart: string | null,
  context: TreeInspectionContext
): Promise<TreeVerdict> {
  let source = counterpart;
  let managedCopy = false;
  const markerSource = await readMaterializationSource(directoryPath);
  if (markerSource && (await isStoreTarget(context.storeRoots, markerSource))) {
    source = markerSource;
    managedCopy = true;
  }

  const entries = await fs.readdir(directoryPath, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const entryPath = path.join(directoryPath, entry.name);
    const shown = displayPath(context.projectRoot, entryPath);
    const nested = context.dependencies.get(pathKey(entryPath));
    if (nested) {
      if (nested.action === 'skip') {
        return { releasable: false, reason: `嵌套依赖已跳过: ${shown}` };
      }
      continue;
    }
    if (managedCopy && entry.name === MATERIALIZATION_MARKER_FILE) continue;

    const sourceEntry = source ? path.join(source, entry.name) : null;
    if (entry.isSymbolicLink()) {
      const linkText = await fs.readlink(entryPath);
      const sourceLink = sourceEntry ? await lstatOrNull(sourceEntry) : null;
      if (sourceLink?.isSymbolicLink() && (await fs.readlink(sourceEntry!)) === linkText) continue;
      if (await isStoreTarget(context.storeRoots, path.resolve(directoryPath, linkText))) continue;
      return { releasable: false, reason: `链接不指向 Store: ${shown} -> ${linkText}` };
    }

    if (entry.isDirectory()) {
      if (PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name)) {
        context.rebuildablePaths.push(entryPath);
        continue;
      }
      const sourceStat = sourceEntry ? await statOrNull(sourceEntry) : null;
      if (entry.name === '.git' && sourceStat?.isDirectory()) {
        // git 运行时会改写 index、logs 等文件，只核对 commit，与 General 副本接管规则一致。
        const [actual, expected] = await Promise.all([
          detectLocalCommit(directoryPath),
          detectLocalCommit(source!),
        ]);
        if (!actual || !expected || actual.toLowerCase() !== expected.toLowerCase()) {
          return {
            releasable: false,
            reason: `.git commit 与 Store 不一致: ${shown} (actual=${actual ?? 'unknown'})`,
          };
        }
        continue;
      }
      const verdict = await inspectTree(
        entryPath,
        sourceStat?.isDirectory() ? sourceEntry : null,
        context
      );
      if (!verdict.releasable) return verdict;
      continue;
    }

    if (entry.isFile()) {
      const sourceStat = sourceEntry ? await statOrNull(sourceEntry) : null;
      if (!sourceStat?.isFile()) {
        return { releasable: false, reason: `存在 Store 中没有的文件: ${shown}` };
      }
      const projectStat = await fs.stat(entryPath);
      if (
        projectStat.size !== sourceStat.size ||
        !(await filesEqual(entryPath, sourceEntry!, projectStat.size))
      ) {
        return { releasable: false, reason: `文件内容与 Store 不一致: ${shown}` };
      }
      continue;
    }

    return { releasable: false, reason: `存在无法识别的文件类型: ${shown}` };
  }
  return RELEASABLE;
}

/** 返回项目根目录与依赖路径之间的第一个符号链接祖先。 */
async function findSymlinkAncestor(projectRoot: string, localPath: string): Promise<string | null> {
  const segments = path.relative(projectRoot, path.dirname(localPath)).split(path.sep).filter(Boolean);
  let current = projectRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = await lstatOrNull(current);
    if (!stat) return null;
    if (stat.isSymbolicLink()) return current;
  }
  return null;
}

async function inspectDependency(
  group: UnlinkDependencyGroup,
  storePath: string,
  context: Omit<TreeInspectionContext, 'rebuildablePaths'>
): Promise<ReleaseDependencyPlan> {
  const base = {
    libName: group.libName,
    commit: group.commit,
    platforms: group.platforms,
    localPath: group.localPath,
  };
  const shown = displayPath(context.projectRoot, group.localPath);

  const symlinkAncestor = await findSymlinkAncestor(context.projectRoot, group.localPath);
  if (symlinkAncestor) {
    const owner = context.dependencies.get(pathKey(symlinkAncestor));
    if (owner) {
      // 父依赖是指向 Store 的链接时，嵌套路径实际位于 Store 内，只随父链接一起解除。
      return { ...base, action: 'missing', layout: 'missing', rebuildablePaths: [] };
    }
    const ancestorShown = displayPath(context.projectRoot, symlinkAncestor);
    const ancestorTarget = path.resolve(path.dirname(symlinkAncestor), await fs.readlink(symlinkAncestor));
    const ancestorInsideDependency = [...context.dependencies.values()].some(
      (candidate) =>
        pathKey(candidate.localPath) !== pathKey(group.localPath) &&
        isInsideOrEqual(candidate.localPath, symlinkAncestor)
    );
    if (ancestorInsideDependency && (await isStoreTarget(context.storeRoots, ancestorTarget))) {
      // 父依赖目录内指向 Store 的链接（如旧版布局的 dependencies），项目中没有嵌套依赖的内容，
      // 随父依赖删除或保留；链接悬空时同样只剩链接本身。
      return { ...base, action: 'missing', layout: 'missing', rebuildablePaths: [] };
    }
    return {
      ...base,
      action: 'skip',
      layout: 'other',
      reason: ancestorInsideDependency
        ? `依赖路径位于非 td 管理的符号链接内: ${ancestorShown}`
        : `依赖路径位于不属于任何依赖的符号链接内: ${ancestorShown}`,
      rebuildablePaths: [],
    };
  }

  const stat = await lstatOrNull(group.localPath);
  if (!stat) return { ...base, action: 'missing', layout: 'missing', rebuildablePaths: [] };

  if (stat.isSymbolicLink()) {
    const linkText = await fs.readlink(group.localPath);
    if (await isStoreTarget(context.storeRoots, path.resolve(path.dirname(group.localPath), linkText))) {
      return { ...base, action: 'release', layout: 'store-link', rebuildablePaths: [] };
    }
    return {
      ...base,
      action: 'skip',
      layout: 'other',
      reason: `链接不指向 Store: ${shown} -> ${linkText}`,
      rebuildablePaths: [],
    };
  }

  if (!stat.isDirectory()) {
    return {
      ...base,
      action: 'skip',
      layout: 'other',
      reason: `依赖路径不是目录或链接: ${shown}`,
      rebuildablePaths: [],
    };
  }

  const rebuildablePaths: string[] = [];
  const verdict = await inspectTree(
    group.localPath,
    path.join(storePath, group.libName, group.commit, SHARED_PLATFORM),
    { ...context, rebuildablePaths }
  );
  if (verdict.releasable) {
    return { ...base, action: 'release', layout: 'directory', rebuildablePaths };
  }
  // Store 中整个版本都不存在时，逐个文件的差异没有意义，说明真正原因和恢复办法。
  const versionMissing = !(await statOrNull(path.join(storePath, group.libName, group.commit)));
  return {
    ...base,
    action: 'skip',
    layout: 'directory',
    reason: versionMissing
      ? `Store 中已没有该版本 (${group.libName} ${group.commit.slice(0, 7)})，无法核对本地文件` +
        `（首个无法核对: ${verdict.reason}）；执行 td link 重新下载后可再释放`
      : verdict.reason,
    rebuildablePaths: [],
  };
}

function sameOwner(
  dependency: DependencyRef,
  owner: NonNullable<ImplicitStoreReference['owner']>
): boolean {
  return (
    dependency.libName === owner.libName &&
    dependency.commit === owner.commit &&
    dependency.linkedPath === owner.linkedPath &&
    (dependency.scope ?? null) === (owner.scope ?? null)
  );
}

/** 根据依赖处理结果推算 Registry 变化，dry-run 与实际执行共用同一结果。 */
export function planReleaseRegistryOutcome(
  registry: RegistryManager,
  projectHash: string,
  project: Pick<ProjectInfo, 'path' | 'dependencies' | 'implicitStoreReferences'>,
  dependencies: ReleaseDependencyPlan[]
): ReleaseRegistryOutcome {
  const skippedPaths = new Set(
    dependencies.filter((item) => item.action === 'skip').map((item) => pathKey(item.localPath))
  );
  const remainingDependencies = project.dependencies.filter((dependency) =>
    skippedPaths.has(pathKey(resolveProjectDependencyPath(project.path, dependency.linkedPath)))
  );
  const remainingImplicitReferences =
    remainingDependencies.length === 0
      ? []
      : (project.implicitStoreReferences ?? []).filter(
          (reference) =>
            !reference.owner ||
            remainingDependencies.some((dependency) => sameOwner(dependency, reference.owner!))
        );

  const stores = registry.listStores();
  const protectedCommits = getUnknownIntegrityCommitKeys(stores);
  const keptCommits = new Set(
    remainingDependencies.map((dependency) => JSON.stringify([dependency.libName, dependency.commit]))
  );
  const keptImplicitKeys = new Set(remainingImplicitReferences.flatMap((item) => item.storeKeys));
  const releasedStoreKeys: string[] = [];
  const retainedStoreKeys: string[] = [];
  const unreferencedStoreKeys: string[] = [];
  for (const storeKey of registry.getProjectStoreKeys(projectHash).sort()) {
    const entry = registry.getStore(storeKey)!;
    const commitKey = JSON.stringify([entry.libName, entry.commit]);
    if (
      protectedCommits.has(commitKey) ||
      keptCommits.has(commitKey) ||
      keptImplicitKeys.has(storeKey)
    ) {
      retainedStoreKeys.push(storeKey);
      continue;
    }
    releasedStoreKeys.push(storeKey);
    if (entry.usedBy.every((hash) => hash === projectHash)) unreferencedStoreKeys.push(storeKey);
  }

  return {
    projectRegistration: remainingDependencies.length === 0 ? 'removed' : 'retained',
    releasedStoreKeys,
    retainedStoreKeys,
    unreferencedStoreKeys,
    remainingDependencies,
    remainingImplicitReferences,
  };
}

/** 只读完成释放规划；不修改项目目录、Store 或 Registry。 */
export async function inspectUnlinkRelease(
  registry: RegistryManager,
  registration: UnlinkProjectRegistration,
  storePath: string
): Promise<UnlinkReleasePlan> {
  const { absolutePath, normalizedPath, projectHash } = registration;
  const storeRoots = [path.resolve(storePath)];
  try {
    storeRoots.push(await fs.realpath(storePath));
  } catch (err) {
    if (!isPathMissingError(err)) throw err;
  }

  const groups = groupUnlinkDependencies(registration);
  const dependencies = new Map<string, ReleaseDependencyPlan>();
  // 先占位，使父目录检查能识别尚未处理到的嵌套依赖路径。
  const placeholders = new Map<string, ReleaseDependencyPlan>();
  for (const group of groups) {
    placeholders.set(pathKey(group.localPath), {
      libName: group.libName,
      commit: group.commit,
      platforms: group.platforms,
      localPath: group.localPath,
      action: 'missing',
      layout: 'missing',
      rebuildablePaths: [],
    });
  }

  // 深层依赖先判定，父目录检查直接使用嵌套依赖的结论。
  const byDepthDesc = [...groups].sort((left, right) => depthOf(right.localPath) - depthOf(left.localPath));
  const context = { projectRoot: normalizedPath, storeRoots, dependencies: placeholders };
  for (const group of byDepthDesc) {
    const plan = await inspectDependency(group, storePath, context);
    placeholders.set(pathKey(group.localPath), plan);
    dependencies.set(pathKey(group.localPath), plan);
  }

  // 父依赖被保留时，其中的嵌套依赖也保留，避免改动用户需要保留的目录树。
  const byDepthAsc = [...dependencies.values()].sort(
    (left, right) => depthOf(left.localPath) - depthOf(right.localPath)
  );
  for (const plan of byDepthAsc) {
    if (plan.action === 'skip') continue;
    const skippedParent = byDepthAsc.find(
      (candidate) =>
        candidate.action === 'skip' &&
        candidate !== plan &&
        isInsideOrEqual(candidate.localPath, plan.localPath)
    );
    if (skippedParent) {
      plan.action = 'skip';
      plan.reason = `所在父依赖已跳过: ${displayPath(normalizedPath, skippedParent.localPath)}`;
      plan.rebuildablePaths = [];
    }
  }

  const removalPaths = byDepthAsc
    .filter((plan) => plan.action === 'release')
    .filter(
      (plan) =>
        !byDepthAsc.some(
          (candidate) =>
            candidate.action === 'release' &&
            candidate !== plan &&
            isInsideOrEqual(candidate.localPath, plan.localPath)
        )
    )
    .map((plan) => plan.localPath);

  const project = registry.getProject(projectHash)!;
  const ordered = groups.map((group) => dependencies.get(pathKey(group.localPath))!);
  const registryOutcome = planReleaseRegistryOutcome(registry, projectHash, project, ordered);
  debug(
    `[unlink-release] 释放规划完成: project=${normalizedPath}, projectHash=${projectHash}, ` +
      `dependencies=${ordered.length}, release=${ordered.filter((item) => item.action === 'release').length}, ` +
      `missing=${ordered.filter((item) => item.action === 'missing').length}, ` +
      `skip=${ordered.filter((item) => item.action === 'skip').length}, removalPaths=${removalPaths.length}, ` +
      `registration=${registryOutcome.projectRegistration}, ` +
      `releasedStoreKeys=${registryOutcome.releasedStoreKeys.length}, ` +
      `retainedStoreKeys=${registryOutcome.retainedStoreKeys.length}`
  );
  return {
    absolutePath,
    normalizedPath,
    projectHash,
    dependencies: ordered,
    removalPaths,
    registry: registryOutcome,
  };
}
