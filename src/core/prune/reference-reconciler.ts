/**
 * td cache prune 第 2 步：按磁盘实际状态核对项目登记，释放已被单方面删除的项目与依赖引用。
 *
 * 只修改内存中的 Registry，不保存、不碰项目目录。调用方确认后再保存；dry-run 直接丢弃，
 * 后续空间规划读取同一个 Registry，因此预演结果与实际执行一致。
 */
import type RegistryManager from '../registry.js';
import { inspectProjectPath } from '../registry.js';
import { inspectProjectDependencyReference } from '../project-dependency-reference.js';
import type { ProjectDependencyReferenceState } from '../project-dependency-reference.js';
import { getUnknownIntegrityCommitKeys } from '../store-integrity.js';
import type { DependencyRef, ImplicitStoreReference } from '../../types/index.js';
import { debug } from '../../utils/logger.js';

export interface PrunedDependency {
  libName: string;
  commit: string;
  linkedPath: string;
  scope?: string;
  state: Exclude<ProjectDependencyReferenceState, 'valid' | 'uncertain'>;
  reason?: string;
}

export interface ProjectReferenceReconciliation {
  /** 项目目录已不存在，整条项目登记移除。 */
  removedProjects: Array<{ hash: string; path: string }>;
  /** 项目目录还在但依赖全部失效，整条项目登记移除。 */
  abandonedProjects: Array<{ hash: string; path: string; dependencies: PrunedDependency[] }>;
  /** 项目目录还在，移除其中失效的依赖登记。 */
  prunedProjects: Array<{ hash: string; path: string; dependencies: PrunedDependency[] }>;
  /** 无法确认状态，全部保留。 */
  uncertainProjects: Array<{ hash: string; path: string; reason: string }>;
  uncertainDependencyCount: number;
  /** Store 登记中指向已不存在项目登记的引用。 */
  staleReferenceCount: number;
  changed: boolean;
}

type OwnerRef = Omit<DependencyRef, 'platform'>;

function libraryKey(libName: string, commit: string): string {
  return JSON.stringify([libName, commit]);
}

function sameOwner(owner: OwnerRef, dependency: DependencyRef): boolean {
  return (
    owner.libName === dependency.libName &&
    owner.commit === dependency.commit &&
    owner.linkedPath === dependency.linkedPath &&
    (owner.scope ?? '') === (dependency.scope ?? '')
  );
}

export async function reconcileProjectReferences(
  registry: RegistryManager,
  storePath: string
): Promise<ProjectReferenceReconciliation> {
  const result: ProjectReferenceReconciliation = {
    removedProjects: [],
    abandonedProjects: [],
    prunedProjects: [],
    uncertainProjects: [],
    uncertainDependencyCount: 0,
    staleReferenceCount: 0,
    changed: false,
  };
  const protectedCommits = getUnknownIntegrityCommitKeys(registry.listStores());

  for (const project of registry.listProjects()) {
    const hash = registry.hashPath(project.path);
    const pathState = await inspectProjectPath(hash, project.path);
    if (pathState === 'missing') {
      registry.removeProject(hash, { preserveStoreCommits: protectedCommits });
      result.removedProjects.push({ hash, path: project.path });
      result.changed = true;
      continue;
    }
    if (pathState === 'uncertain') {
      result.uncertainProjects.push({ hash, path: project.path, reason: '项目目录无法访问或所在卷未挂载' });
      continue;
    }

    const kept: DependencyRef[] = [];
    const pruned: Array<{ dependency: DependencyRef; info: PrunedDependency }> = [];
    let uncertainCount = 0;
    for (const dependency of project.dependencies) {
      const inspection = await inspectProjectDependencyReference({
        projectPath: project.path,
        dependency,
        storePath,
      });
      if (inspection.state === 'valid' || inspection.state === 'uncertain') {
        if (inspection.state === 'uncertain') uncertainCount++;
        kept.push(dependency);
        continue;
      }
      pruned.push({
        dependency,
        info: {
          libName: dependency.libName,
          commit: dependency.commit,
          linkedPath: dependency.linkedPath,
          ...(dependency.scope ? { scope: dependency.scope } : {}),
          state: inspection.state,
          ...(inspection.reason ? { reason: inspection.reason } : {}),
        },
      });
    }
    result.uncertainDependencyCount += uncertainCount;
    if (pruned.length === 0) continue;
    result.changed = true;
    const prunedInfo = pruned.map((item) => item.info);

    if (kept.length === 0) {
      registry.removeProject(hash, { preserveStoreCommits: protectedCommits });
      result.abandonedProjects.push({ hash, path: project.path, dependencies: prunedInfo });
      continue;
    }

    const implicit = project.implicitStoreReferences ?? [];
    const keptImplicit: ImplicitStoreReference[] = [];
    const droppedImplicit: ImplicitStoreReference[] = [];
    for (const reference of implicit) {
      const owner = reference.owner;
      if (owner && pruned.some((item) => sameOwner(owner, item.dependency))) {
        droppedImplicit.push(reference);
      } else {
        keptImplicit.push(reference);
      }
    }

    // 同一库版本仍被其它有效依赖或保留的嵌套引用使用时，Store 引用必须保留。
    const keptLibraries = new Set(kept.map((item) => libraryKey(item.libName, item.commit)));
    const keptImplicitKeys = new Set(keptImplicit.flatMap((reference) => reference.storeKeys));
    const candidateKeys = new Set<string>();
    for (const item of pruned) {
      if (keptLibraries.has(libraryKey(item.dependency.libName, item.dependency.commit))) continue;
      for (const key of registry.getLibraryStoreKeys(item.dependency.libName, item.dependency.commit)) {
        candidateKeys.add(key);
      }
    }
    for (const reference of droppedImplicit) {
      for (const key of reference.storeKeys) candidateKeys.add(key);
    }
    const dropKeys = [...candidateKeys].filter((key) => {
      if (keptImplicitKeys.has(key)) return false;
      const entry = registry.getStore(key);
      if (!entry || !entry.usedBy.includes(hash)) return false;
      if (keptLibraries.has(libraryKey(entry.libName, entry.commit))) return false;
      return !protectedCommits.has(libraryKey(entry.libName, entry.commit));
    });
    registry.removeProjectReferences(hash, dropKeys);
    registry.updateProject(hash, {
      dependencies: kept,
      ...(project.implicitStoreReferences ? { implicitStoreReferences: keptImplicit } : {}),
    });
    result.prunedProjects.push({ hash, path: project.path, dependencies: prunedInfo });
    debug(
      `[prune] 项目失效依赖登记移除: project=${project.path}, pruned=${pruned.length}, ` +
        `kept=${kept.length}, droppedImplicit=${droppedImplicit.length}, ` +
        `droppedStoreKeys=${dropKeys.join(',') || 'none'}`
    );
  }

  result.staleReferenceCount = await registry.cleanStaleReferences({
    preserveStoreCommits: protectedCommits,
  });
  if (result.staleReferenceCount > 0) result.changed = true;
  debug(
    `[prune] 项目引用核对完成: removed=${result.removedProjects.length}, ` +
      `abandoned=${result.abandonedProjects.length}, pruned=${result.prunedProjects.length}, ` +
      `uncertainProjects=${result.uncertainProjects.length}, ` +
      `uncertainDependencies=${result.uncertainDependencyCount}, ` +
      `staleReferences=${result.staleReferenceCount}`
  );
  return result;
}
