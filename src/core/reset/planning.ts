import fs from 'fs/promises';
import path from 'path';
import type RegistryManager from '../registry.js';
import { resolveProjectRootPath } from '../parser.js';
import {
  dependencySelectionFromProject,
  hasGraphErrors,
  resolveProjectDependencyGraph,
  type ProjectDependencySelection,
} from '../project-dependency-graph.js';
import { GENERAL_PLATFORM, isPlatformDir, shrinkHome } from '../platform.js';
import { inspectManagedProjectLinksForRemoval } from '../linker.js';
import {
  hasMaterializationMarkerForSource,
  inspectPlatformProjectDirectory,
  sharedEntryMatchesStore,
} from '../store-write-protection.js';
import { PROJECT_MUTABLE_SHARED_DIRECTORIES } from '../project-shared-content.js';
import { isPathInside } from '../store-mutation-support.js';
import type { CleanupGroupPlan } from '../space/types.js';
import { resolveProjectDependencyPath } from '../project-dependency-path.js';
import { debug } from '../../utils/logger.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import type { DependencyRef, ImplicitStoreReference, ProjectInfo } from '../../types/index.js';

export interface ResetTarget {
  libName: string;
  commit: string;
}

export interface ResetProjectMatch {
  projectHash: string;
  project: ProjectInfo;
  matchedDeps: ProjectInfo['dependencies'];
}

export interface ResetProjectPath {
  projectPath: string;
  localPath: string;
  kind: 'linked-path' | 'general-copy' | 'platform-container';
}

export function collectGlobalTargets(
  registry: RegistryManager,
  libName: string
): ResetTarget[] {
  const targets: ResetTarget[] = [];
  const seen = new Set<string>();

  for (const lib of registry.listLibraries()) {
    if (lib.libName !== libName) continue;
    const key = `${lib.libName}:${lib.commit}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ libName: lib.libName, commit: lib.commit });
    }
  }

  for (const store of registry.listStores()) {
    if (store.libName !== libName) continue;
    const key = `${store.libName}:${store.commit}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ libName: store.libName, commit: store.commit });
    }
  }

  return targets;
}

export async function resolveCurrentProjectRoot(inputPath: string): Promise<string> {
  const { normalizedPath, configPath } = await resolveProjectRootPath(inputPath);
  if (!configPath) {
    throw new Error('`td reset <lib>` 只能在项目目录下使用');
  }
  return normalizedPath;
}

export async function collectProjectTargets(
  registry: RegistryManager,
  projectRoot: string,
  libName: string
): Promise<ResetTarget[]> {
  const projectHash = registry.hashPath(projectRoot);
  const project = registry.getProject(projectHash);
  if (project) {
    const registryTargets = project.dependencies
      .filter((dep) => dep.libName === libName)
      .map((dep) => ({ libName: dep.libName, commit: dep.commit }));
    if (registryTargets.length > 0) {
      debug(
        `[reset] 项目目标解析完成: project=${projectRoot}, lib=${libName}, ` +
          `source=registry-linked-state, targets=${registryTargets.length}, diagnostics=0`
      );
      return registryTargets;
    }
    return collectTargetsFromConfigs(projectRoot, libName, {
      platforms: project.platforms ?? [],
      selection: dependencySelectionFromProject(project),
      selectionSource: 'registry-selection',
    });
  }

  return collectTargetsFromConfigs(projectRoot, libName, {
    platforms: [],
    selection: { optionalConfigs: [], submodules: 'all' },
    selectionSource: 'unregistered-all-platforms-and-submodules',
  });
}

async function collectTargetsFromConfigs(
  projectRoot: string,
  libName: string,
  options: {
    platforms: string[];
    selection: ProjectDependencySelection;
    selectionSource: 'registry-selection' | 'unregistered-all-platforms-and-submodules';
  }
): Promise<ResetTarget[]> {
  const { configPath } = await resolveProjectRootPath(projectRoot);
  if (!configPath) return [];

  debug(
    `[reset] 项目声明图解析开始: project=${projectRoot}, lib=${libName}, ` +
      `config=${configPath}, selectionSource=${options.selectionSource}, ` +
      `platforms=${options.platforms.join(',') || 'all'}, ` +
      `optional=${options.selection.optionalConfigs.join(',') || 'none'}, ` +
      `submodules=${options.selection.submodules === 'all'
        ? 'all'
        : options.selection.submodules.map((item) => item.relativePath).join(',') || 'none'}`
  );
  const graph = await resolveProjectDependencyGraph({
    projectRoot,
    configPath,
    platforms: options.platforms,
    selection: {
      ...options.selection,
      nestedActionSelection: 'all',
    },
  });
  if (hasGraphErrors(graph)) {
    const messages = graph.diagnostics
      .filter((diagnostic) => diagnostic.severity === 'error')
      .map((diagnostic) => diagnostic.message);
    debug(
      `[reset] 项目声明图解析失败: project=${projectRoot}, lib=${libName}, ` +
        `selectionSource=${options.selectionSource}, nodes=${graph.nodes.length}, ` +
        `diagnostics=${graph.diagnostics.length}, errors=${messages.length}, ` +
        `action=stop-before-reset, messages=${messages.join(' | ')}`
    );
    throw new CommandFailure({
      exitCode: EXIT_CODES.DATAERR,
      message: `项目依赖配置解析失败，reset 已停止: ${messages.join('; ')}`,
    });
  }

  const targets = graph.nodes
    .filter((node) => node.dependency.libName === libName)
    .map((node) => ({
      libName: node.dependency.libName,
      commit: node.dependency.commit,
    }));
  debug(
    `[reset] 项目声明图解析完成: project=${projectRoot}, lib=${libName}, ` +
      `selectionSource=${options.selectionSource}, nodes=${graph.nodes.length}, ` +
      `diagnostics=${graph.diagnostics.length}, targets=${targets.length}`
  );
  return targets;
}

export function dedupeTargets(targets: ResetTarget[]): ResetTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.libName}:${target.commit}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function collectProjectMatches(
  registry: RegistryManager,
  targets: ResetTarget[]
): ResetProjectMatch[] {
  const targetSet = new Set(targets.map((target) => `${target.libName}:${target.commit}`));
  const matches: ResetProjectMatch[] = [];

  for (const [projectHash, project] of Object.entries(registry.getRaw().projects)) {
    const matchedDeps = project.dependencies.filter((dep) =>
      targetSet.has(`${dep.libName}:${dep.commit}`)
    );
    if (matchedDeps.length > 0) {
      matches.push({ projectHash, project, matchedDeps });
    }
  }

  return matches;
}

function targetStoreKeyMatcher(targets: ResetTarget[]): (storeKey: string) => boolean {
  const prefixes = targets.map((target) => `${target.libName}:${target.commit}:`);
  return (storeKey) => prefixes.some((prefix) => storeKey.startsWith(prefix));
}

/**
 * 依赖登记已经移除、但 Registry 仍经 Store usedBy 或父依赖隐式引用关联目标的项目
 * （例如旧版 reset 在删除 Store 前失败）。按项目声明图找回目标在项目中的位置，
 * 交给同一套路径检查和登记清理；找不到位置的项目不纳入，由引用预检阻止 reset。
 */
export async function collectResidualProjectMatches(
  registry: RegistryManager,
  targets: ResetTarget[],
  matchedProjectHashes: ReadonlySet<string>
): Promise<ResetProjectMatch[]> {
  const isTargetKey = targetStoreKeyMatcher(targets);
  const usedByHashes = new Set<string>();
  for (const store of registry.listStores()) {
    if (!targets.some((target) => target.libName === store.libName && target.commit === store.commit)) {
      continue;
    }
    for (const projectHash of store.usedBy ?? []) usedByHashes.add(projectHash);
  }

  const matches: ResetProjectMatch[] = [];
  for (const [projectHash, project] of Object.entries(registry.getRaw().projects)) {
    if (matchedProjectHashes.has(projectHash)) continue;
    const implicit =
      project.implicitStoreReferences?.some((reference) => reference.storeKeys.some(isTargetKey)) ??
      false;
    if (!implicit && !usedByHashes.has(projectHash)) continue;
    const matchedDeps = await resolveResidualDependencies(project, targets);
    debug(
      `[reset] 残留引用项目检查: project=${project.path}, implicit=${implicit}, ` +
        `usedBy=${usedByHashes.has(projectHash)}, locatedDeps=${matchedDeps.length}, ` +
        `action=${matchedDeps.length > 0 ? 'include' : 'skip'}`
    );
    if (matchedDeps.length > 0) matches.push({ projectHash, project, matchedDeps });
  }
  return matches;
}

async function resolveResidualDependencies(
  project: ProjectInfo,
  targets: ResetTarget[]
): Promise<DependencyRef[]> {
  try {
    const stat = await fs.stat(project.path).catch(() => null);
    if (!stat?.isDirectory()) return [];
    const { configPath } = await resolveProjectRootPath(project.path);
    if (!configPath) return [];
    const graph = await resolveProjectDependencyGraph({
      projectRoot: project.path,
      configPath,
      platforms: project.platforms ?? [],
      selection: { ...dependencySelectionFromProject(project), nestedActionSelection: 'all' },
    });
    const deps: DependencyRef[] = [];
    for (const node of graph.nodes) {
      if (!targets.some(
        (target) =>
          target.libName === node.dependency.libName && target.commit === node.dependency.commit
      )) {
        continue;
      }
      const platforms = node.effectiveLinkPlatforms.length > 0
        ? node.effectiveLinkPlatforms
        : project.platforms ?? [];
      for (const platform of platforms) {
        deps.push({
          libName: node.dependency.libName,
          commit: node.dependency.commit,
          platform,
          linkedPath: node.linkedPath,
          ...(node.scope ? { scope: node.scope } : {}),
        });
      }
    }
    return deps;
  } catch (err) {
    debug(
      `[reset] 残留引用项目声明图解析失败: project=${project.path}, ` +
        `message=${(err as Error).message}, action=skip`
    );
    return [];
  }
}

export async function inspectResetProjectPaths(
  projectMatches: ResetProjectMatch[],
  storePath: string
): Promise<ResetProjectPath[]> {
  interface ResetDependencyPath {
    projectPath: string;
    localPath: string;
    libName: string;
    commit: string;
    platforms: string[];
  }
  const dependenciesByPath = new Map<string, ResetDependencyPath>();
  const result: ResetProjectPath[] = [];

  for (const match of projectMatches) {
    for (const dep of match.matchedDeps) {
      const localPath = resolveProjectDependencyPath(match.project.path, dep.linkedPath);
      const existing = dependenciesByPath.get(localPath);
      if (existing) {
        if (existing.libName !== dep.libName || existing.commit !== dep.commit) {
          throw new CommandFailure({
            exitCode: EXIT_CODES.DATAERR,
            message:
              `同一项目链接登记了不同依赖: path=${localPath}, ` +
              `first=${existing.libName}@${existing.commit}, next=${dep.libName}@${dep.commit}`,
          });
        }
        if (!existing.platforms.includes(dep.platform)) existing.platforms.push(dep.platform);
        continue;
      }
      dependenciesByPath.set(localPath, {
        projectPath: match.project.path,
        localPath,
        libName: dep.libName,
        commit: dep.commit,
        platforms: [dep.platform],
      });
    }
  }

  for (const dependency of dependenciesByPath.values()) {
    try {
      const removal = await inspectManagedProjectLinksForRemoval(
        dependency.localPath,
        storePath,
        {
          libName: dependency.libName,
          commit: dependency.commit,
          platforms: dependency.platforms,
        }
      );
      if (
        removal.kind === 'multi-platform' &&
        (await isUnmodifiedPlatformContainer(dependency, removal.linkPaths, storePath))
      ) {
        // 只剩 td 链接与 Store 共享副本的平台目录整体移除；只删链接会留下无法识别的目录，
        // 之后 td link 刷新父库共享视图时会把它当成用户内容而停止。
        result.push({
          projectPath: dependency.projectPath,
          localPath: dependency.localPath,
          kind: 'platform-container',
        });
        continue;
      }
      for (const linkPath of removal.linkPaths) {
        result.push({
          projectPath: dependency.projectPath,
          localPath: linkPath,
          kind: 'linked-path',
        });
      }
      const sharedPath = path.join(storePath, dependency.libName, dependency.commit, '_shared');
      if (
        removal.kind === 'none' &&
        dependency.platforms.includes(GENERAL_PLATFORM) &&
        (await hasMaterializationMarkerForSource(dependency.localPath, sharedPath))
      ) {
        result.push({
          projectPath: dependency.projectPath,
          localPath: dependency.localPath,
          kind: 'general-copy',
        });
      } else if (
        removal.kind === 'none' &&
        dependency.platforms.some((platform) => platform !== GENERAL_PLATFORM) &&
        (await isResidualSharedCopy(dependency.localPath, sharedPath))
      ) {
        // 平台链接已被移除、只剩 Store 共享副本的目录（旧版 reset 留下的残留）。
        result.push({
          projectPath: dependency.projectPath,
          localPath: dependency.localPath,
          kind: 'platform-container',
        });
      }
    } catch (err) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.IOERR,
        message: `检查项目链接失败: ${shrinkHome(dependency.localPath)} - ${(err as Error).message}`,
        cause: err,
      });
    }
  }
  return result;
}

/** 实体目录中的每一项都与 Store 共享项一致（可变缓存目录除外），且没有任何链接。 */
async function isResidualSharedCopy(directoryPath: string, sharedPath: string): Promise<boolean> {
  const stat = await fs.lstat(directoryPath).catch(() => null);
  if (!stat?.isDirectory()) return false;
  const entries = await fs.readdir(directoryPath, { withFileTypes: true });
  let compared = 0;
  for (const entry of entries) {
    if (PROJECT_MUTABLE_SHARED_DIRECTORIES.has(entry.name) && entry.isDirectory()) continue;
    if (entry.isSymbolicLink()) return false;
    const matches = await sharedEntryMatchesStore(
      path.join(directoryPath, entry.name),
      path.join(sharedPath, entry.name)
    ).catch(() => false);
    if (!matches) {
      debug(
        `[reset] 残留目录与 Store 不一致，保留: path=${directoryPath}, entry=${entry.name}`
      );
      return false;
    }
    compared += 1;
  }
  return compared > 0 || entries.length === 0;
}

async function isUnmodifiedPlatformContainer(
  dependency: { localPath: string; libName: string; commit: string },
  linkPaths: string[],
  storePath: string
): Promise<boolean> {
  const platforms = linkPaths
    .map((linkPath) => path.basename(linkPath))
    .filter((name) => isPlatformDir(name));
  if (platforms.length === 0) return false;
  const inspection = await inspectPlatformProjectDirectory(
    dependency.localPath,
    path.join(storePath, dependency.libName, dependency.commit),
    platforms
  );
  debug(
    `[reset] 平台目录检查: path=${dependency.localPath}, ` +
      `target=${dependency.libName}@${dependency.commit}, platforms=${platforms.join(',')}, ` +
      `state=${inspection.state}, reason=${'reason' in inspection ? inspection.reason : 'none'}, ` +
      `action=${inspection.state === 'managed-platform-container' ? 'remove-container' : 'remove-links-only'}`
  );
  return inspection.state === 'managed-platform-container';
}

/**
 * 父依赖的隐式引用登记的是装在父依赖目录里的嵌套库。reset 已清理该项目在父依赖目录内的
 * 同一嵌套库路径时，这部分隐式引用随之失效；其他父依赖登记的引用保留，继续阻止删除 Store。
 */
function removeCoveredImplicitReferences(
  match: ResetProjectMatch,
  targets: ResetTarget[]
): ImplicitStoreReference[] | undefined {
  const references = match.project.implicitStoreReferences;
  if (!references || references.length === 0) return references;
  const targetPrefixes = targets.map((target) => `${target.libName}:${target.commit}:`);
  const next: ImplicitStoreReference[] = [];
  for (const reference of references) {
    const owner = reference.owner;
    const ownerPath = owner
      ? resolveProjectDependencyPath(match.project.path, owner.linkedPath)
      : null;
    const coveredPrefixes = ownerPath
      ? targetPrefixes.filter((prefix) =>
          match.matchedDeps.some(
            (dep) =>
              `${dep.libName}:${dep.commit}:` === prefix &&
              (dep.scope ?? null) === (owner!.scope ?? null) &&
              isPathInside(
                ownerPath,
                resolveProjectDependencyPath(match.project.path, dep.linkedPath),
                false
              )
          )
        )
      : [];
    const storeKeys = reference.storeKeys.filter(
      (storeKey) => !coveredPrefixes.some((prefix) => storeKey.startsWith(prefix))
    );
    if (storeKeys.length !== reference.storeKeys.length) {
      debug(
        `[reset] 移除失效隐式引用: project=${match.project.path}, ` +
          `owner=${owner!.libName}@${owner!.commit}:${owner!.linkedPath}, ` +
          `removed=${reference.storeKeys.filter((key) => !storeKeys.includes(key)).join(',')}, ` +
          `remaining=${storeKeys.length}`
      );
    }
    if (storeKeys.length > 0) next.push({ ...reference, storeKeys });
  }
  return next.length > 0 ? next : undefined;
}

export function planProjectDependencyMetadataRemoval(
  targets: ResetTarget[],
  projectMatches: ResetProjectMatch[]
): Map<string, Pick<ProjectInfo, 'dependencies' | 'implicitStoreReferences'>> {
  const targetSet = new Set(targets.map((target) => `${target.libName}:${target.commit}`));
  const updates = new Map<string, Pick<ProjectInfo, 'dependencies' | 'implicitStoreReferences'>>();
  for (const match of projectMatches) {
    updates.set(match.projectHash, {
      dependencies: match.project.dependencies.filter(
        (dep) => !targetSet.has(`${dep.libName}:${dep.commit}`)
      ),
      implicitStoreReferences: removeCoveredImplicitReferences(match, targets),
    });
  }
  return updates;
}

export function removeProjectDependencyMetadata(
  registry: RegistryManager,
  targets: ResetTarget[],
  projectMatches: ResetProjectMatch[]
): void {
  for (const [projectHash, update] of planProjectDependencyMetadataRemoval(targets, projectMatches)) {
    registry.updateProject(projectHash, update);
  }
}

/**
 * 在任何项目改动之前，按 reset 完成后的登记状态核对 Store 是否仍被引用。
 * 删除 Store 前的核对仍然保留；这里提前失败，避免项目链接已删除而 Store 保留的半完成状态。
 */
export function assertResetTargetsUnreferencedAfterReset(
  registry: RegistryManager,
  groups: CleanupGroupPlan[],
  targets: ResetTarget[],
  projectMatches: ResetProjectMatch[]
): void {
  const updates = planProjectDependencyMetadataRemoval(targets, projectMatches);
  const projects = Object.entries(registry.getRaw().projects).map(([projectHash, project]) => ({
    ...project,
    ...(updates.get(projectHash) ?? {}),
  }));
  for (const group of groups) {
    const referencingProjects = findReferencingProjects(projects, group);
    if (referencingProjects.length === 0) continue;
    debug(
      `[reset] 引用预检未通过: planGroup=${group.id.libName}@${group.id.commit}, ` +
        `projects=${referencingProjects.map((project) => project.path).join(',')}, ` +
        'action=stop-before-project-transaction'
    );
    throw new CommandFailure({
      exitCode: EXIT_CODES.IOERR,
      message:
        `目标仍被项目引用，reset 已停止，未修改项目: ` +
        referencingProjects.map((project) => shrinkHome(project.path)).join(', '),
    });
  }
}

function findReferencingProjects(projects: ProjectInfo[], group: CleanupGroupPlan): ProjectInfo[] {
  const storeKeys = new Set(group.storeKeys);
  return projects.filter(
    (project) =>
      project.dependencies.some(
        (dependency) =>
          dependency.libName === group.id.libName && dependency.commit === group.id.commit
      ) ||
      project.implicitStoreReferences?.some((reference) =>
        reference.storeKeys.some((storeKey) => storeKeys.has(storeKey))
      )
  );
}

export async function assertResetCleanupGroupUnreferenced(
  registry: RegistryManager,
  group: CleanupGroupPlan
): Promise<void> {
  const referencingProjects = findReferencingProjects(registry.listProjects(), group);
  if (referencingProjects.length === 0) return;

  debug(
    `[reset] Store 清理保留仍有项目引用的目标: planGroup=${group.id.libName}@${group.id.commit}, ` +
      `platform=${group.platform ?? 'all'}, projects=${referencingProjects.map((project) => project.path).join(',')}, ` +
      'action=keep-store-and-registry'
  );
  throw new Error(
    `目标仍被项目引用: ${referencingProjects.map((project) => shrinkHome(project.path)).join(', ')}`
  );
}
