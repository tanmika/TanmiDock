import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import type { Dirent } from 'fs';
import pLimit from 'p-limit';
import { GENERAL_PLATFORM, SHARED_PLATFORM, isPlatformDir } from '../platform.js';
import { debug, error } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import type RegistryManager from '../registry.js';
import { hasUnknownIntegrityVersion } from '../store-integrity.js';
import { measureDirectory, pathExists } from './meter.js';
import { createSpaceAmount } from './types.js';
import type {
  CleanupCandidate,
  ProjectSpaceReport,
  ProjectReferenceRepairTarget,
  SharingSpaceReport,
  SpaceAmount,
  SpaceIssue,
  StoreCommitId,
  StoreCommitSpace,
  StoreSegmentSpace,
  SpaceSnapshotProgress,
  StoreSpaceSnapshot,
} from './types.js';
import type { LibraryInfo, ProjectInfo, StoreEntry } from '../../types/index.js';

const logResultSafely = createSafeResultLogger('space');

function commitMapKey(id: StoreCommitId): string {
  return JSON.stringify([id.libName, id.commit]);
}

function segmentMapKey(kind: 'platform' | 'shared', platform?: string): string {
  return kind === 'shared' ? 'shared' : `platform:${platform ?? ''}`;
}

function recordedAmount(
  entries: StoreEntry[],
  issues: SpaceIssue[],
  id: StoreCommitId,
  platform?: string
): SpaceAmount | undefined {
  if (entries.length === 0) return undefined;
  if (entries.length > 1) {
    issues.push({
      kind: 'duplicate-record',
      id,
      platform,
      message: `同一物理内容存在 ${entries.length} 个注册记录`,
    });
  }
  const bytes = Math.max(...entries.map((entry) => entry.size));
  const conflicting = entries.some((entry) => entry.size !== bytes);
  return createSpaceAmount(
    bytes,
    'recorded',
    conflicting || entries.length > 1 ? 'stale' : 'exact',
    conflicting ? '同一物理内容的登记容量不一致' : undefined
  );
}

function createCommit(
  id: StoreCommitId,
  storePath: string,
  library?: LibraryInfo
): StoreCommitSpace {
  return {
    id,
    layout: 'unknown',
    commitPath: path.join(storePath, id.libName, id.commit),
    segments: [],
    libraryRecordPresent: Boolean(library),
    unknownChildren: [],
    state: 'consistent',
  };
}

function getOrCreateCommit(
  commits: Map<string, StoreCommitSpace>,
  id: StoreCommitId,
  storePath: string,
  library?: LibraryInfo
): StoreCommitSpace {
  const key = commitMapKey(id);
  const existing = commits.get(key);
  if (existing) {
    if (library) existing.libraryRecordPresent = true;
    return existing;
  }
  const created = createCommit(id, storePath, library);
  commits.set(key, created);
  return created;
}

function groupRegistryEntries(
  registry: RegistryManager,
  storePath: string,
  issues: SpaceIssue[]
): Map<string, StoreCommitSpace> {
  const commits = new Map<string, StoreCommitSpace>();
  const libraries = new Map(
    registry.listLibraries().map((library) => [commitMapKey(library), library])
  );

  for (const library of registry.listLibraries()) {
    getOrCreateCommit(commits, library, storePath, library);
  }

  const groupedEntries = new Map<string, StoreEntry[]>();
  for (const entry of registry.listStores()) {
    const id = { libName: entry.libName, commit: entry.commit };
    const commit = getOrCreateCommit(commits, id, storePath, libraries.get(commitMapKey(id)));
    const isShared = entry.platform === SHARED_PLATFORM || entry.platform === GENERAL_PLATFORM;
    const key = `${commitMapKey(id)}:${segmentMapKey(isShared ? 'shared' : 'platform', entry.platform)}`;
    const entries = groupedEntries.get(key) ?? [];
    entries.push(entry);
    groupedEntries.set(key, entries);
    commit.layout =
      entry.platform === GENERAL_PLATFORM
        ? 'general'
        : commit.layout === 'general'
          ? 'general'
          : 'platformed';
  }

  for (const entries of groupedEntries.values()) {
    const first = entries[0];
    const id = { libName: first.libName, commit: first.commit };
    const commit = commits.get(commitMapKey(id))!;
    const isShared = first.platform === SHARED_PLATFORM || first.platform === GENERAL_PLATFORM;
    const projectRefs = [...new Set(entries.flatMap((entry) => entry.usedBy ?? []))];
    const segment: StoreSegmentSpace = {
      kind: isShared ? 'shared' : 'platform',
      ...(isShared ? {} : { platform: first.platform }),
      physicalPath: path.join(commit.commitPath, isShared ? SHARED_PLATFORM : first.platform),
      registryKeys: entries.map((entry) =>
        registry.getStoreKey(entry.libName, entry.commit, entry.platform)
      ),
      entries,
      registered: recordedAmount(entries, issues, id, isShared ? SHARED_PLATFORM : first.platform),
      projectRefs,
      referenceStatus: projectRefs.length > 0 ? 'referenced' : 'unreferenced',
      referenceEvidence: projectRefs.map((projectHash) => ({
        source: 'store-entry' as const,
        projectHash,
      })),
      referenceWarnings: [],
      unlinkedAt: entries.reduce<number | undefined>((value, entry) => {
        if (entry.unlinkedAt == null) return value;
        return value == null ? entry.unlinkedAt : Math.max(value, entry.unlinkedAt);
      }, undefined),
      createdAt: entries.map((entry) => entry.createdAt).sort()[0],
      state: 'consistent',
    };
    commit.segments.push(segment);
  }

  // 平台库的共享内容由同版本全部平台引用共同使用。
  for (const commit of commits.values()) {
    if (commit.layout !== 'platformed') continue;
    const refs = [
      ...new Set(
        commit.segments
          .filter((segment) => segment.kind === 'platform')
          .flatMap((segment) => segment.projectRefs)
      ),
    ];
    const shared = commit.segments.find((segment) => segment.kind === 'shared');
    if (shared) shared.projectRefs = refs;
  }
  return commits;
}

async function enumerateDiskCommits(
  commits: Map<string, StoreCommitSpace>,
  storePath: string
): Promise<void> {
  let libraries: Dirent[] = [];
  try {
    libraries = await fs.readdir(storePath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const library of libraries) {
    if (!library.isDirectory()) continue;
    const libraryPath = path.join(storePath, library.name);
    let versions: Dirent[] = [];
    try {
      versions = await fs.readdir(libraryPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const version of versions) {
      if (!version.isDirectory()) continue;
      getOrCreateCommit(commits, { libName: library.name, commit: version.name }, storePath);
    }
  }
}

async function inspectCommit(
  commit: StoreCommitSpace,
  issues: SpaceIssue[],
  measureSegments: boolean
): Promise<StoreSpaceSnapshot['ignoredArtifacts']> {
  const ignoredArtifacts: StoreSpaceSnapshot['ignoredArtifacts'] = [];
  const commitExists = await pathExists(commit.commitPath);
  if (!commitExists) {
    commit.measured = createSpaceAmount(0, 'allocated', 'exact', '目录不存在');
    for (const segment of commit.segments) {
      segment.state = 'missing';
      segment.measured = createSpaceAmount(0, 'allocated', 'exact', '目录不存在');
      issues.push({
        kind: 'missing',
        id: commit.id,
        platform: segment.platform ?? SHARED_PLATFORM,
        message: '注册记录对应的目录不存在',
        registeredBytes: segment.registered?.bytes,
      });
    }
    commit.state = commit.segments.length > 0 ? 'missing' : 'consistent';
    return ignoredArtifacts;
  }

  let children: Dirent[];
  try {
    children = await fs.readdir(commit.commitPath, { withFileTypes: true });
  } catch (err) {
    commit.state = 'partial';
    error(
      `[space] 版本目录枚举失败，停止目标扫描: lib=${commit.id.libName}, commit=${commit.id.commit}, path=${commit.commitPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
    );
    throw new Error(
      `无法安全扫描 Store 版本目录: ${commit.id.libName}/${commit.id.commit}: ${(err as Error).message}`,
      { cause: err }
    );
  }
  for (const child of children) {
    if (!child.isDirectory()) continue;
    const isShared = child.name === SHARED_PLATFORM;
    const isPlatform = isPlatformDir(child.name);
    if (!isShared && !isPlatform) continue;
    const existing = commit.segments.find((segment) =>
      isShared
        ? segment.kind === 'shared'
        : segment.kind === 'platform' && segment.platform === child.name
    );
    if (existing) continue;
    commit.segments.push({
      kind: isShared ? 'shared' : 'platform',
      ...(isShared ? {} : { platform: child.name }),
      physicalPath: path.join(commit.commitPath, child.name),
      registryKeys: [],
      entries: [],
      projectRefs: [],
      referenceStatus: 'unreferenced',
      referenceEvidence: [],
      referenceWarnings: [],
      state: 'unregistered',
    });
    issues.push({
      kind: 'unregistered',
      id: commit.id,
      platform: child.name,
      message: '磁盘内容没有对应的 StoreEntry',
    });
  }
  const diskPlatformNames = new Set(
    children
      .filter((child) => child.isDirectory() && isPlatformDir(child.name))
      .map((child) => child.name)
  );
  const hasDiskShared = children.some(
    (child) => child.isDirectory() && child.name === SHARED_PLATFORM
  );
  if (diskPlatformNames.size > 0) commit.layout = 'platformed';
  else if (hasDiskShared) commit.layout = 'general';
  const knownNames = new Set(
    commit.segments.map((segment) =>
      segment.kind === 'shared' ? SHARED_PLATFORM : segment.platform!
    )
  );
  for (const child of children) {
    if (child.name === '.DS_Store') {
      ignoredArtifacts.push({
        kind: 'ds-store',
        physicalPath: path.join(commit.commitPath, child.name),
      });
    }
  }
  commit.unknownChildren = children
    .map((entry) => entry.name)
    .filter((name) => name !== '.DS_Store' && !knownNames.has(name));
  if (commit.unknownChildren.length > 0) {
    issues.push({
      kind: 'unknown-content',
      id: commit.id,
      message: `版本目录包含未登记内容: ${commit.unknownChildren.join(', ')}`,
    });
  }

  const meaningfulChildren = children.filter((child) => child.name !== '.DS_Store');
  if (commit.segments.length === 0 && meaningfulChildren.length > 0) {
    commit.state = 'unregistered';
    issues.push({ kind: 'unregistered', id: commit.id, message: '磁盘版本目录没有注册记录' });
  }

  commit.measured = await measureDirectory(commit.commitPath, {
    preferredBasis: 'allocated',
    symlinkPolicy: 'preserve',
  });

  if (!measureSegments) return ignoredArtifacts;
  for (const segment of commit.segments) {
    if (!(await pathExists(segment.physicalPath))) {
      segment.state = 'missing';
      segment.measured = createSpaceAmount(0, 'allocated', 'exact', '目录不存在');
      issues.push({
        kind: 'missing',
        id: commit.id,
        platform: segment.platform ?? SHARED_PLATFORM,
        message: '注册内容目录不存在',
        registeredBytes: segment.registered?.bytes,
      });
      continue;
    }
    segment.measured = await measureDirectory(segment.physicalPath, {
      preferredBasis: 'allocated',
      symlinkPolicy: 'preserve',
    });
    if (segment.measured.quality === 'partial') {
      commit.state = 'partial';
      issues.push({
        kind: 'measurement-failed',
        id: commit.id,
        platform: segment.platform ?? SHARED_PLATFORM,
        message: segment.measured.reason ?? '目录测量未完成',
      });
    } else if (segment.registered && segment.measured.bytes !== segment.registered.bytes) {
      segment.state = 'changed';
      issues.push({
        kind: 'changed',
        id: commit.id,
        platform: segment.platform ?? SHARED_PLATFORM,
        message: '登记容量与当前目录占用不一致',
        registeredBytes: segment.registered.bytes,
        measuredBytes: segment.measured.bytes,
      });
    }
  }
  if (commit.state !== 'partial') {
    const states = new Set(commit.segments.map((segment) => segment.state));
    commit.state = states.has('missing')
      ? 'missing'
      : states.has('changed')
        ? 'changed'
        : commit.unknownChildren.length > 0
          ? 'changed'
          : commit.state;
  }
  return ignoredArtifacts;
}

function addReference(
  segment: StoreSegmentSpace,
  evidence: StoreSegmentSpace['referenceEvidence'][number]
): void {
  if (!segment.projectRefs.includes(evidence.projectHash))
    segment.projectRefs.push(evidence.projectHash);
  const exists = segment.referenceEvidence.some(
    (item) =>
      item.source === evidence.source &&
      item.projectHash === evidence.projectHash &&
      item.path === evidence.path
  );
  if (!exists) segment.referenceEvidence.push(evidence);
  segment.referenceStatus = 'referenced';
}

function targetMatchesSegment(
  target: string,
  commit: StoreCommitSpace,
  segment: StoreSegmentSpace
): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedSegment = path.resolve(segment.physicalPath);
  if (normalizedTarget === normalizedSegment) return true;
  if (normalizedTarget === path.resolve(commit.commitPath)) return true;
  return normalizedTarget.startsWith(`${normalizedSegment}${path.sep}`);
}

async function inspectProjectDependencyLinks(
  projectHash: string,
  project: ProjectInfo,
  dependency: ProjectInfo['dependencies'][number],
  commit: StoreCommitSpace
): Promise<void> {
  const linkPath = path.resolve(project.path, dependency.linkedPath);
  const recordTarget = (target: string, sourcePath: string): void => {
    for (const segment of commit.segments) {
      if (targetMatchesSegment(target, commit, segment)) {
        addReference(segment, { source: 'symbolic-link', projectHash, path: sourcePath });
      }
    }
  };

  try {
    const stat = await fs.lstat(linkPath);
    if (stat.isSymbolicLink()) {
      const rawTarget = await fs.readlink(linkPath);
      recordTarget(path.resolve(path.dirname(linkPath), rawTarget), linkPath);
      return;
    }
    if (!stat.isDirectory()) return;

    const children = await fs.readdir(linkPath, { withFileTypes: true });
    for (const child of children) {
      if (!child.isSymbolicLink()) continue;
      const childPath = path.join(linkPath, child.name);
      const rawTarget = await fs.readlink(childPath);
      recordTarget(path.resolve(linkPath, rawTarget), childPath);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    const warning = `无法检查项目链接 ${linkPath}: ${(err as Error).message}`;
    for (const segment of commit.segments.filter((item) => item.projectRefs.length === 0)) {
      if (!segment.referenceWarnings.includes(warning)) segment.referenceWarnings.push(warning);
      if (segment.referenceStatus !== 'referenced') segment.referenceStatus = 'uncertain';
    }
  }
}

async function enrichProjectReferences(
  registry: RegistryManager,
  commits: StoreCommitSpace[],
  inspectLinks: boolean,
  inspectOnlyUnreferenced = false
): Promise<void> {
  const projects = Object.entries(registry.getRaw().projects);
  for (const [projectHash, project] of projects) {
    const dependencies = Array.isArray(project.dependencies) ? project.dependencies : [];
    if (!Array.isArray(project.dependencies)) {
      logResultSafely(
        () =>
          debug(
            `[space] 项目引用核对跳过无效依赖列表: project=${projectHash}, path=${project.path ?? 'unknown'}, dependenciesType=${typeof project.dependencies}`
          ),
        `reference-invalid-dependencies:${projectHash}`
      );
    }
    for (const dependency of dependencies) {
      const commit = commits.find(
        (item) => item.id.libName === dependency.libName && item.id.commit === dependency.commit
      );
      if (!commit) continue;
      const expectedSegment =
        dependency.platform === GENERAL_PLATFORM
          ? commit.segments.find((segment) => segment.kind === 'shared')
          : commit.segments.find(
              (segment) => segment.kind === 'platform' && segment.platform === dependency.platform
            );
      if (expectedSegment) {
        addReference(expectedSegment, { source: 'project-dependency', projectHash });
      }
      const needsLinkInspection = commit.segments.some(
        (segment) =>
          (segment.kind === 'platform' || commit.layout === 'general') &&
          segment.projectRefs.length === 0
      );
      if (inspectLinks && (!inspectOnlyUnreferenced || needsLinkInspection)) {
        await inspectProjectDependencyLinks(projectHash, project, dependency, commit);
      }
    }
  }

  for (const commit of commits) {
    if (commit.layout !== 'platformed') continue;
    const shared = commit.segments.find((segment) => segment.kind === 'shared');
    if (!shared) continue;
    for (const segment of commit.segments.filter((item) => item.kind === 'platform')) {
      for (const projectHash of segment.projectRefs) {
        addReference(shared, { source: 'project-dependency', projectHash });
      }
    }
  }

  for (const commit of commits) {
    for (const segment of commit.segments) {
      if (segment.projectRefs.length > 0) segment.referenceStatus = 'referenced';
      logResultSafely(
        () =>
          debug(
            `[space] 引用核对: lib=${commit.id.libName}, commit=${commit.id.commit}, platform=${segment.platform ?? SHARED_PLATFORM}, state=${segment.referenceStatus}, projects=${segment.projectRefs.join(',') || 'none'}, evidence=${segment.referenceEvidence.map((item) => item.source).join(',') || 'none'}, warnings=${segment.referenceWarnings.join(' | ') || 'none'}`
          ),
        `reference-inspection:${commit.id.libName}:${commit.id.commit}:${segment.platform ?? SHARED_PLATFORM}`
      );
    }
  }
}

function evidenceBelongsToDependency(
  project: ProjectInfo,
  dependency: ProjectInfo['dependencies'][number],
  evidencePath: string | undefined
): boolean {
  if (!evidencePath) return false;
  const linkedPath = path.resolve(project.path, dependency.linkedPath);
  const normalizedEvidence = path.resolve(evidencePath);
  return normalizedEvidence === linkedPath || path.dirname(normalizedEvidence) === linkedPath;
}

function dependencyPlatformForSegment(
  commit: StoreCommitSpace,
  segment: StoreSegmentSpace
): string | undefined {
  if (segment.kind === 'platform') return segment.platform;
  return commit.layout === 'general' ? GENERAL_PLATFORM : undefined;
}

function appendReferenceMismatchIssues(
  registry: RegistryManager,
  commits: StoreCommitSpace[],
  issues: SpaceIssue[]
): void {
  const projects = registry.getRaw().projects;
  const seen = new Set<string>();
  for (const commit of commits) {
    for (const segment of commit.segments) {
      const platform = dependencyPlatformForSegment(commit, segment);
      if (!platform) continue;
      for (const evidence of segment.referenceEvidence.filter(
        (item) => item.source === 'symbolic-link'
      )) {
        const project = projects[evidence.projectHash];
        if (!project) continue;
        const dependencyRecorded = project.dependencies.some(
          (dependency) =>
            dependency.libName === commit.id.libName &&
            dependency.commit === commit.id.commit &&
            dependency.platform === platform &&
            evidenceBelongsToDependency(project, dependency, evidence.path)
        );
        const storeReferenceRecorded = segment.entries.some((entry) =>
          (entry.usedBy ?? []).includes(evidence.projectHash)
        );
        if (dependencyRecorded && storeReferenceRecorded) continue;
        const key = JSON.stringify([
          commit.id.libName,
          commit.id.commit,
          platform,
          evidence.projectHash,
          evidence.path,
        ]);
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push({
          kind: 'reference-mismatch',
          id: commit.id,
          platform,
          projectHash: evidence.projectHash,
          evidencePath: evidence.path,
          message:
            `真实链接未完整登记: project=${evidence.projectHash}, path=${evidence.path ?? 'unknown'}, ` +
            `dependencyRecorded=${dependencyRecorded}, storeReferenceRecorded=${storeReferenceRecorded}`,
        });
      }
    }
  }
}

export interface ProjectReferenceRepairResult {
  projectsUpdated: number;
  dependenciesAdded: number;
  storeReferencesAdded: number;
  repairedTargets: ProjectReferenceRepairTarget[];
  details: string[];
}

function projectReferenceRepairTargetKey(target: ProjectReferenceRepairTarget): string {
  return JSON.stringify([
    target.id.libName,
    target.id.commit,
    target.platform,
    target.projectHash,
    target.evidencePath,
  ]);
}

/**
 * 根据项目中的真实平台链接补齐 Registry。现有依赖记录只作为链接位置模板，
 * 实际平台来自指向当前 Store 的符号链接，避免根据项目全局平台列表进行猜测。
 */
export async function repairRecordedProjectReferences(
  registry: RegistryManager,
  storePath: string,
  targets: ProjectReferenceRepairTarget[]
): Promise<ProjectReferenceRepairResult> {
  const authorizedTargets = new Map(
    targets.map((target) => [projectReferenceRepairTargetKey(target), target])
  );
  logResultSafely(
    () =>
      debug(
        `[space] 引用修复开始: store=${storePath}, authorizedTargets=${authorizedTargets.size}, ` +
          `targets=${targets.map((target) => `${target.id.libName}/${target.id.commit}/${target.platform}/${target.projectHash}/${target.evidencePath}`).join('|') || 'none'}`
      ),
    `reference-repair-start:${authorizedTargets.size}`
  );
  const commits = [...groupRegistryEntries(registry, storePath, []).values()];
  await enrichProjectReferences(registry, commits, true);
  let projectsUpdated = 0;
  let dependenciesAdded = 0;
  let storeReferencesAdded = 0;
  const repairedTargetKeys = new Set<string>();
  const details: string[] = [];
  const projects = registry.getRaw().projects;
  const protectedCommits = new Set(
    commits
      .filter((commit) =>
        commit.segments.some((segment) => segment.entries.some(hasUnknownIntegrityVersion))
      )
      .map((commit) => commitMapKey(commit.id))
  );

  for (const commit of commits) {
    if (!protectedCommits.has(commitMapKey(commit.id))) continue;
    const entries = commit.segments
      .flatMap((segment) => segment.entries)
      .filter(hasUnknownIntegrityVersion);
    logResultSafely(
      () =>
        debug(
          `[space] 引用修复跳过未知完整性版本: lib=${commit.id.libName}, ` +
            `commit=${commit.id.commit}, entries=${entries
              .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
              .join(',')}, action=keep-registry`
        ),
      `reference-repair-protected:${commit.id.libName}:${commit.id.commit}`
    );
  }

  for (const [projectHash, project] of Object.entries(projects)) {
    const additions: ProjectInfo['dependencies'] = [];
    for (const commit of commits) {
      if (protectedCommits.has(commitMapKey(commit.id))) continue;
      for (const segment of commit.segments) {
        const platform = dependencyPlatformForSegment(commit, segment);
        if (!platform) continue;
        const evidences = segment.referenceEvidence.filter((item) => {
          if (item.source !== 'symbolic-link' || item.projectHash !== projectHash || !item.path) {
            return false;
          }
          return authorizedTargets.has(projectReferenceRepairTargetKey({
            id: commit.id,
            platform,
            projectHash: item.projectHash,
            evidencePath: item.path,
          }));
        });
        for (const evidence of evidences) {
          const targetKey = projectReferenceRepairTargetKey({
            id: commit.id,
            platform,
            projectHash: evidence.projectHash,
            evidencePath: evidence.path!,
          });
          let targetRepaired = false;
          const template = project.dependencies.find(
            (dependency) =>
              dependency.libName === commit.id.libName &&
              dependency.commit === commit.id.commit &&
              evidenceBelongsToDependency(project, dependency, evidence.path)
          );
          if (!template) continue;
          const alreadyRecorded = [...project.dependencies, ...additions].some(
            (dependency) =>
              dependency.libName === template.libName &&
              dependency.commit === template.commit &&
              dependency.linkedPath === template.linkedPath &&
              dependency.scope === template.scope &&
              dependency.platform === platform
          );
          if (!alreadyRecorded) {
            additions.push({ ...template, platform });
            dependenciesAdded++;
            targetRepaired = true;
            details.push(
              `project=${projectHash}, lib=${template.libName}, commit=${template.commit}, ` +
                `platform=${platform}, linkedPath=${template.linkedPath}`
            );
          }
          for (const storeKey of segment.registryKeys) {
            const entry = registry.getStore(storeKey);
            if (!entry || entry.usedBy.includes(projectHash)) continue;
            registry.addStoreReference(storeKey, projectHash);
            storeReferencesAdded++;
            targetRepaired = true;
          }
          if (targetRepaired) repairedTargetKeys.add(targetKey);
        }
      }
    }
    if (additions.length > 0) {
      registry.updateProject(projectHash, {
        dependencies: [...project.dependencies, ...additions],
      });
      projectsUpdated++;
    }
  }

  const result: ProjectReferenceRepairResult = {
    projectsUpdated,
    dependenciesAdded,
    storeReferencesAdded,
    repairedTargets: targets.filter((target) =>
      repairedTargetKeys.has(projectReferenceRepairTargetKey(target))
    ),
    details,
  };
  logResultSafely(
    () =>
      debug(
        `[space] 引用修复完成: authorizedTargets=${authorizedTargets.size}, ` +
          `projectsUpdated=${projectsUpdated}, dependenciesAdded=${dependenciesAdded}, ` +
          `storeReferencesAdded=${storeReferencesAdded}, repairedTargets=${repairedTargetKeys.size}`
      ),
    `reference-repair-complete:${authorizedTargets.size}`
  );
  return result;
}

/**
 * 在删除动作内部重新核对一个未登记平台。该检查只测量目标目录，避免每个删除组
 * 重复测量整个 Store，同时复用项目依赖和符号链接的引用识别规则。
 */
export async function revalidateUnregisteredPlatform(
  registry: RegistryManager,
  storePath: string,
  id: StoreCommitId,
  platform: string
): Promise<StoreSegmentSpace | undefined> {
  const physicalPath = path.join(storePath, id.libName, id.commit, platform);
  const registeredKey = registry.getStoreKey(id.libName, id.commit, platform);
  if (registry.getStore(registeredKey)) return undefined;

  try {
    const stat = await fs.stat(physicalPath);
    if (!stat.isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  const segment: StoreSegmentSpace = {
    kind: 'platform',
    platform,
    physicalPath,
    registryKeys: [],
    entries: [],
    measured: await measureDirectory(physicalPath, {
      preferredBasis: 'allocated',
      symlinkPolicy: 'preserve',
    }),
    projectRefs: [],
    referenceStatus: 'unreferenced',
    referenceEvidence: [],
    referenceWarnings: [],
    state: 'unregistered',
  };
  const commit: StoreCommitSpace = {
    id,
    layout: 'platformed',
    commitPath: path.join(storePath, id.libName, id.commit),
    segments: [segment],
    libraryRecordPresent: Boolean(registry.getLibrary(`${id.libName}:${id.commit}`)),
    unknownChildren: [],
    state: 'unregistered',
  };
  await enrichProjectReferences(registry, [commit], true);
  return segment;
}

function calculateRegisteredTotal(commits: StoreCommitSpace[]): number {
  return commits.reduce(
    (total, commit) =>
      total + commit.segments.reduce((sum, segment) => sum + (segment.registered?.bytes ?? 0), 0),
    0
  );
}

function calculateReclaimableTotal(commits: StoreCommitSpace[]): number {
  let total = 0;
  for (const commit of commits) {
    const unknownEntries = commit.segments
      .flatMap((segment) => segment.entries)
      .filter(hasUnknownIntegrityVersion);
    if (unknownEntries.length > 0) {
      logResultSafely(
        () =>
          debug(
            `[space] 可回收容量跳过未知完整性版本: lib=${commit.id.libName}, ` +
              `commit=${commit.id.commit}, entries=${unknownEntries
                .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
                .join(',')}, reclaimable=0`
          ),
        `snapshot-reclaimable-protected:${commit.id.libName}:${commit.id.commit}`
      );
      continue;
    }
    const platforms = commit.segments.filter((segment) => segment.kind === 'platform');
    const shared = commit.segments.find((segment) => segment.kind === 'shared');
    if (commit.layout === 'general') {
      if (shared && shared.referenceStatus === 'unreferenced') {
        total += shared.registered?.bytes ?? 0;
      }
      continue;
    }
    for (const platform of platforms) {
      if (platform.referenceStatus === 'unreferenced') {
        total += platform.registered?.bytes ?? 0;
      }
    }
    if (
      shared &&
      platforms.length > 0 &&
      platforms.every((segment) => segment.referenceStatus === 'unreferenced')
    ) {
      total += shared.registered?.bytes ?? 0;
    }
  }
  return total;
}

export async function buildStoreSpaceSnapshot(
  registry: RegistryManager,
  storePath: string,
  options: {
    mode: 'summary' | 'targeted' | 'audit';
    targets?: StoreCommitId[];
    onProgress?: (progress: SpaceSnapshotProgress) => void;
  }
): Promise<StoreSpaceSnapshot> {
  const startedAt = Date.now();
  const createdAt = Date.now();
  logResultSafely(
    () =>
      debug(
        `[space] 快照扫描开始: store=${storePath}, mode=${options.mode}, targets=${options.targets?.length ?? 0}`
      ),
    `snapshot-start:${options.mode}:${storePath}`
  );
  const issues: SpaceIssue[] = [];
  const ignoredArtifacts: StoreSpaceSnapshot['ignoredArtifacts'] = [];
  const commits = groupRegistryEntries(registry, storePath, issues);
  await enumerateDiskCommits(commits, storePath);
  // 显式清理命令可能针对“项目仍有记录，但 Store 已缺失”的版本。
  // 为这些目标保留空清单项，使 Planner 能生成 registry-only 计划。
  for (const target of options.targets ?? []) {
    getOrCreateCommit(commits, target, storePath);
  }
  const allCommits = [...commits.values()];
  const targetKeys = new Set((options.targets ?? []).map(commitMapKey));
  const notifyProgressSafely = (progress: SpaceSnapshotProgress): void => {
    if (!options.onProgress) return;
    try {
      options.onProgress(progress);
    } catch (err) {
      logResultSafely(
        () =>
          debug(
            `[space] 快照进度回调异常: store=${storePath}, mode=${options.mode}, ` +
              `phase=${progress.phase}, completed=${progress.completedCommits}, ` +
              `total=${progress.totalCommits}, current=${progress.current ? `${progress.current.libName}/${progress.current.commit}` : 'none'}, ` +
              `message=${(err as Error).message}, output=snapshot-preserved`
          ),
        `snapshot-progress:${options.mode}:${progress.phase}`
      );
    }
  };

  if (options.mode === 'targeted' || options.mode === 'audit') {
    const commitsToInspect =
      options.mode === 'audit'
        ? allCommits
        : allCommits.filter((commit) => targetKeys.has(commitMapKey(commit.id)));
    const limit = pLimit(4);
    let completedCommits = 0;
    notifyProgressSafely({
      phase: 'inspect-commits',
      completedCommits,
      totalCommits: commitsToInspect.length,
    });
    const issueGroups = await Promise.all(
      commitsToInspect.map((commit) =>
        limit(async () => {
          const commitIssues: SpaceIssue[] = [];
          const commitIgnoredArtifacts = await inspectCommit(commit, commitIssues, true);
          logResultSafely(
            () =>
              debug(
                `[space] 版本扫描完成: mode=${options.mode}, lib=${commit.id.libName}, commit=${commit.id.commit}, layout=${commit.layout}, state=${commit.state}, segments=${commit.segments.length}, unknownChildren=${commit.unknownChildren.length}, measured=${commit.measured?.bytes ?? 'unknown'}, issues=${commitIssues.length}`
              ),
            `snapshot-commit-complete:${options.mode}:${commit.id.libName}:${commit.id.commit}`
          );
          completedCommits++;
          notifyProgressSafely({
            phase: 'inspect-commits',
            completedCommits,
            totalCommits: commitsToInspect.length,
            current: commit.id,
          });
          return { commitIssues, commitIgnoredArtifacts };
        })
      )
    );
    for (const group of issueGroups) {
      issues.push(...group.commitIssues);
      ignoredArtifacts.push(...group.commitIgnoredArtifacts);
    }
  }

  notifyProgressSafely({
    phase: 'measure-store',
    completedCommits: allCommits.length,
    totalCommits: allCommits.length,
  });
  await enrichProjectReferences(registry, allCommits, true, options.mode === 'summary');
  if (options.mode === 'audit') appendReferenceMismatchIssues(registry, allCommits, issues);

  const physical = await measureDirectory(storePath, {
    preferredBasis: 'allocated',
    symlinkPolicy: 'preserve',
  });
  const registeredBytes = calculateRegisteredTotal(allCommits);
  const reclaimableBytes = calculateReclaimableTotal(allCommits);
  const snapshot: StoreSpaceSnapshot = {
    id: crypto.randomBytes(8).toString('hex'),
    storePath,
    mode: options.mode,
    createdAt,
    commits: allCommits,
    totals: {
      physical,
      registered: createSpaceAmount(registeredBytes, 'recorded', 'stale'),
      differenceBytes: physical.bytes - registeredBytes,
      reclaimable: createSpaceAmount(reclaimableBytes, 'recorded', 'stale'),
    },
    issues,
    ignoredArtifacts,
  };
  logResultSafely(
    () =>
      debug(
        `[space] 快照扫描完成: snapshot=${snapshot.id}, store=${storePath}, mode=${options.mode}, commits=${allCommits.length}, physical=${physical.bytes}, registered=${registeredBytes}, difference=${snapshot.totals.differenceBytes}, reclaimable=${reclaimableBytes}, issues=${issues.length}, durationMs=${Date.now() - startedAt}, basis=${physical.basis}, quality=${physical.quality}`
      ),
    `snapshot-complete:${options.mode}:${snapshot.id}`
  );
  notifyProgressSafely({
    phase: 'completed',
    completedCommits: allCommits.length,
    totalCommits: allCommits.length,
  });
  return snapshot;
}

export function buildCleanupCandidates(snapshot: StoreSpaceSnapshot): CleanupCandidate[] {
  return snapshot.commits.map((commit) => ({
    id: commit.id,
    layout: commit.layout,
    platforms: commit.segments
      .filter((segment) => segment.kind === 'platform' || commit.layout === 'general')
      .map((segment) => ({
        platform: commit.layout === 'general' ? GENERAL_PLATFORM : segment.platform!,
        storeKey: segment.registryKeys[0] ?? '',
        registeredBytes: segment.registered?.bytes ?? 0,
        referencedBy: segment.projectRefs,
        referenceStatus: segment.referenceStatus,
        unlinkedAt: segment.unlinkedAt,
        createdAt: segment.createdAt,
      }))
      .filter((platform) => platform.storeKey !== ''),
    sharedBytes:
      commit.segments.find((segment) => segment.kind === 'shared')?.registered?.bytes ?? 0,
    registeredBytes: commit.segments.reduce(
      (sum, segment) => sum + (segment.registered?.bytes ?? 0),
      0
    ),
    unknownChildren: commit.unknownChildren,
    libraryRecordPresent: commit.libraryRecordPresent,
    state: commit.state,
  }));
}

export function buildProjectSpaceReport(
  registry: RegistryManager,
  snapshot: StoreSpaceSnapshot,
  projectHash: string
): ProjectSpaceReport {
  const project = registry.getProject(projectHash);
  const selected = new Map<string, StoreSegmentSpace>();
  const missingSegments: string[] = [];
  if (project) {
    for (const dep of project.dependencies) {
      const commit = snapshot.commits.find(
        (item) => item.id.libName === dep.libName && item.id.commit === dep.commit
      );
      if (!commit) {
        missingSegments.push(`${dep.libName}/${dep.commit}/${dep.platform}`);
        continue;
      }
      const platformSegment =
        dep.platform === GENERAL_PLATFORM
          ? commit.segments.find((segment) => segment.kind === 'shared')
          : commit.segments.find(
              (segment) => segment.kind === 'platform' && segment.platform === dep.platform
            );
      if (platformSegment) selected.set(platformSegment.physicalPath, platformSegment);
      else missingSegments.push(`${dep.libName}/${dep.commit}/${dep.platform}`);
      const shared =
        commit.layout === 'platformed'
          ? commit.segments.find((segment) => segment.kind === 'shared')
          : undefined;
      if (shared) selected.set(shared.physicalPath, shared);
    }
  }
  const segments = [...selected.values()];
  const sharedBytes = segments
    .filter((segment) => segment.kind === 'shared')
    .reduce((sum, segment) => sum + (segment.registered?.bytes ?? 0), 0);
  const totalBytes = segments.reduce((sum, segment) => sum + (segment.registered?.bytes ?? 0), 0);
  return {
    projectHash,
    total: createSpaceAmount(totalBytes, 'recorded', 'stale'),
    platformBytes: totalBytes - sharedBytes,
    sharedBytes,
    segmentCount: segments.length,
    missingSegments,
  };
}

export function buildSharingSpaceReport(snapshot: StoreSpaceSnapshot): SharingSpaceReport {
  let actual = 0;
  let theoretical = 0;
  for (const commit of snapshot.commits) {
    for (const segment of commit.segments) {
      const bytes = segment.registered?.bytes ?? 0;
      const refCount = segment.projectRefs.length;
      actual += bytes;
      theoretical += bytes * Math.max(refCount, 1);
    }
  }
  return {
    actual: createSpaceAmount(actual, 'recorded', 'stale'),
    theoretical: createSpaceAmount(theoretical, 'estimated', 'approximate'),
    saved: createSpaceAmount(Math.max(theoretical - actual, 0), 'estimated', 'approximate'),
  };
}
