import path from 'path';
import type RegistryManager from '../registry.js';
import { resolveProjectRootPath } from '../parser.js';
import {
  dependencySelectionFromProject,
  hasGraphErrors,
  resolveProjectDependencyGraph,
  type ProjectDependencySelection,
} from '../project-dependency-graph.js';
import { GENERAL_PLATFORM, shrinkHome } from '../platform.js';
import { inspectManagedProjectLinksForRemoval } from '../linker.js';
import { hasMaterializationMarkerForSource } from '../store-write-protection.js';
import type { CleanupGroupPlan } from '../space/types.js';
import { resolveProjectDependencyPath } from '../project-dependency-path.js';
import { debug } from '../../utils/logger.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import type { ProjectInfo } from '../../types/index.js';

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
  kind: 'linked-path' | 'general-copy';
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
      for (const linkPath of removal.linkPaths) {
        result.push({
          projectPath: dependency.projectPath,
          localPath: linkPath,
          kind: 'linked-path',
        });
      }
      if (
        removal.kind === 'none' &&
        dependency.platforms.includes(GENERAL_PLATFORM) &&
        (await hasMaterializationMarkerForSource(
          dependency.localPath,
          path.join(storePath, dependency.libName, dependency.commit, '_shared')
        ))
      ) {
        result.push({
          projectPath: dependency.projectPath,
          localPath: dependency.localPath,
          kind: 'general-copy',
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

export function removeProjectDependencyMetadata(
  registry: RegistryManager,
  targets: ResetTarget[],
  projectMatches: ResetProjectMatch[]
): void {
  const targetSet = new Set(targets.map((target) => `${target.libName}:${target.commit}`));

  for (const match of projectMatches) {
    const remaining = match.project.dependencies.filter(
      (dep) => !targetSet.has(`${dep.libName}:${dep.commit}`)
    );
    registry.updateProject(match.projectHash, { dependencies: remaining });
  }
}

export async function assertResetCleanupGroupUnreferenced(
  registry: RegistryManager,
  group: CleanupGroupPlan
): Promise<void> {
  const storeKeys = new Set(group.storeKeys);
  const referencingProjects = registry.listProjects().filter(
    (project) =>
      project.dependencies.some(
        (dependency) =>
          dependency.libName === group.id.libName && dependency.commit === group.id.commit
      ) ||
      project.implicitStoreReferences?.some((reference) =>
        reference.storeKeys.some((storeKey) => storeKeys.has(storeKey))
      )
  );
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
