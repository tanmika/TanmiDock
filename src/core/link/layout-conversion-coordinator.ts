import path from 'path';
import type RegistryManager from '../registry.js';
import { dependencyRequestIdentity, hasGraphErrors, resolveProjectDependencyGraph } from '../project-dependency-graph.js';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from '../platform.js';
import { StoreImportService, type StoreLayoutConversionResult } from '../store-import.js';
import type { DependencyRef, ImplicitStoreReference, ProjectInfo } from '../../types/index.js';
import { debug, error, info } from '../../utils/logger.js';
import { cleanupLinkDownloadTempDir, LinkDownloadCoordinator } from './download-coordinator.js';
import { LinkProjectCoordinator } from './project-coordinator.js';
import {
  GeneralLayoutConversionQueue,
  PlatformLayoutConversionQueue,
  type PendingPlatformLayoutConversion,
} from './layout-conversion-queue.js';
import type { Transaction } from '../transaction.js';

function formatVariableKeys(vars: Record<string, string> | undefined): string {
  return Object.keys(vars ?? {}).sort().join(',') || 'none';
}

interface MigratedGeneralProject {
  project: ProjectInfo;
  owners: Array<NonNullable<ImplicitStoreReference['owner']> | undefined>;
  linkedPaths: string[];
}

interface ResolvedProjectDependency {
  dependency: import('../../types/index.js').ParsedDependency;
  linkedPath: string;
  scope?: string;
  platforms: string[];
  codepacPlatforms: string[];
  disableSparse: boolean;
  requestIdentity: string;
  source: string;
}

interface MigratedPlatformProject {
  project: ProjectInfo;
  linkTargets: Map<string, string[]>;
  owners: Array<NonNullable<ImplicitStoreReference['owner']>>;
  requiredPlatforms: string[];
}

export interface LinkLayoutConversionRequest {
  requestId: string;
  registry: RegistryManager;
  transaction: Transaction;
  projectCoordinator: LinkProjectCoordinator;
  projectHash: string;
  currentProject: ProjectInfo;
  storePath: string;
}

export interface LinkLayoutConversionResult {
  project: ProjectInfo;
  conversions: StoreLayoutConversionResult[];
  directions: StoreLayoutConversionResult['direction'][];
}

function ownerKey(owner: NonNullable<ImplicitStoreReference['owner']> | undefined): string {
  return owner
    ? JSON.stringify([owner.libName, owner.commit, owner.linkedPath, owner.scope ?? ''])
    : 'legacy';
}

function deduplicateDependencies(dependencies: DependencyRef[]): DependencyRef[] {
  const seen = new Set<string>();
  return dependencies.filter((dependency) => {
    const key = JSON.stringify([
      dependency.libName,
      dependency.commit,
      dependency.platform,
      dependency.linkedPath,
      dependency.scope ?? '',
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function addImplicitKeys(
  references: ImplicitStoreReference[],
  owners: Array<NonNullable<ImplicitStoreReference['owner']> | undefined>,
  storeKeys: string[]
): ImplicitStoreReference[] {
  if (storeKeys.length === 0 || owners.length === 0) return references;
  const merged = new Map<string, ImplicitStoreReference>();
  for (const reference of references) {
    const key = ownerKey(reference.owner);
    const existing = merged.get(key);
    if (existing) existing.storeKeys = [...new Set([...existing.storeKeys, ...reference.storeKeys])];
    else merged.set(key, structuredClone(reference));
  }
  for (const owner of owners) {
    const key = ownerKey(owner);
    const existing = merged.get(key);
    if (existing) existing.storeKeys = [...new Set([...existing.storeKeys, ...storeKeys])];
    else {
      merged.set(key, {
        ...(owner ? { owner: structuredClone(owner) } : {}),
        storeKeys: [...new Set(storeKeys)],
      });
    }
  }
  return [...merged.values()];
}

function migrateToGeneral(
  project: ProjectInfo,
  libName: string,
  commit: string,
  oldStoreKeys: Set<string>,
  generalStoreKey: string
): MigratedGeneralProject {
  const matching = project.dependencies.filter(
    (dependency) => dependency.libName === libName && dependency.commit === commit
  );
  const owners = new Map<string, NonNullable<ImplicitStoreReference['owner']> | undefined>();
  const linkedPaths = new Set<string>();
  for (const dependency of matching) {
    const owner = {
      libName: dependency.libName,
      commit: dependency.commit,
      linkedPath: dependency.linkedPath,
      scope: dependency.scope,
    };
    owners.set(ownerKey(owner), owner);
    linkedPaths.add(dependency.linkedPath);
  }
  const implicitStoreReferences = (project.implicitStoreReferences ?? []).map((reference) => {
    if (reference.storeKeys.some((key) => oldStoreKeys.has(key))) {
      if (!reference.owner) {
        error(
          `[link-layout] 项目引用来源核对失败: project=${project.path}, lib=${libName}, ` +
            `commit=${commit}, storeKeys=${reference.storeKeys.join(',')}, ` +
            `reason=implicit-reference-owner-missing, action=keep-store-and-stop`
        );
        throw new Error(
          `项目隐式引用来源无法确认，拒绝转换 Store 布局: project=${project.path}, ` +
            `lib=${libName}, commit=${commit}`
        );
      }
      owners.set(ownerKey(reference.owner), reference.owner);
    }
    return {
      ...(reference.owner ? { owner: structuredClone(reference.owner) } : {}),
      storeKeys: [...new Set(reference.storeKeys.map((key) => oldStoreKeys.has(key) ? generalStoreKey : key))],
    };
  });
  if (owners.size === 0) {
    throw new Error(
      `项目引用来源无法确认，拒绝转换 Store 布局: project=${project.path}, ` +
        `lib=${libName}, commit=${commit}`
    );
  }
  return {
    project: {
      ...project,
      dependencies: [
        ...project.dependencies.filter(
          (dependency) => dependency.libName !== libName || dependency.commit !== commit
        ),
        ...deduplicateDependencies(matching.map((dependency) => ({
          ...dependency,
          platform: GENERAL_PLATFORM,
        }))),
      ],
      implicitStoreReferences: implicitStoreReferences.length > 0 ? implicitStoreReferences : undefined,
    },
    owners: [...owners.values()],
    linkedPaths: [...linkedPaths],
  };
}

function resolveProjectPath(projectRoot: string, linkedPath: string): string {
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, linkedPath);
  const relative = path.relative(root, target);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`项目依赖路径超出项目目录，拒绝修复链接: project=${root}, linkedPath=${linkedPath}`);
  }
  return target;
}

function nestedStoreKeys(
  registry: RegistryManager,
  libraries: import('../store.js').NestedAbsorbInfo[]
): string[] {
  return [...new Set(libraries.flatMap((library) =>
    (library.isGeneral ? [GENERAL_PLATFORM] : library.platforms).map((platform) =>
      registry.getStoreKey(library.libName, library.commit, platform)
    )
  ))];
}

async function cleanMissingProjectReferences(
  request: LinkLayoutConversionRequest,
  libName: string,
  commit: string
): Promise<string[]> {
  const cleaner = request.registry.cleanMissingProjectReferences;
  if (typeof cleaner !== 'function') return [];
  const removed = cleaner.call(request.registry, libName, commit);
  if (removed.length > 0) await request.registry.save();
  debug(
    `[link-layout] 缺失项目登记处理完成: requestId=${request.requestId}, ` +
      `lib=${libName}, commit=${commit}, removed=${removed.join(',') || 'none'}, ` +
      `count=${removed.length}, action=continue-layout-conversion`
  );
  return removed;
}

function assertProjectFile(projectRoot: string, target: string, label: string): string {
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(target);
  const relative = path.relative(root, resolved);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`${label} 超出项目目录: project=${root}, target=${resolved}`);
  }
  return resolved;
}

async function resolveProjectDependencies(project: ProjectInfo): Promise<ResolvedProjectDependency[]> {
  const mainConfigPath = assertProjectFile(
    project.path,
    path.resolve(project.path, project.configPath),
    '项目配置路径'
  );
  const graph = await resolveProjectDependencyGraph({
    projectRoot: project.path,
    configPath: mainConfigPath,
    platforms: project.platforms,
    selection: {
      optionalConfigs: project.optionalConfigs ?? [],
      submodules: (project.submodules ?? []).map((relativePath) => ({
        relativePath,
        optionalConfigs: project.submoduleOptionalConfigs?.[relativePath] ?? [],
      })),
      // 布局转换属于 link 的同一条依赖处理链，必须使用与 link 计划
      // 相同的 CodePac action 选择结果，避免转换阶段重新引入已跳过的旧依赖。
      nestedActionSelection: 'codepac',
    },
  });
  if (hasGraphErrors(graph)) {
    const messages = graph.diagnostics
      .filter((diagnostic) => diagnostic.severity === 'error')
      .map((diagnostic) => diagnostic.message);
    debug(
      `[link-layout] 项目声明图解析失败: project=${project.path}, config=${mainConfigPath}, ` +
        `nodes=${graph.nodes.length}, diagnostics=${graph.diagnostics.length}, ` +
        `errors=${messages.length}, action=stop-layout-conversion, messages=${messages.join(' | ')}`
    );
    throw new Error(`项目配置无法确认依赖布局: ${messages.join('; ')}`);
  }
  const results = graph.nodes.map((node) => {
    const localPath = assertProjectFile(
      project.path,
      path.resolve(project.path, node.linkedPath),
      '项目依赖路径'
    );
    return {
      dependency: node.dependency,
      linkedPath: path.relative(project.path, localPath),
      scope: node.scope,
      platforms: node.effectiveLinkPlatforms,
      codepacPlatforms: node.effectiveCodepacPlatforms,
      disableSparse: node.effectiveDownloadOptions.disableSparse,
      requestIdentity: dependencyRequestIdentity(
        node.dependency,
        node.effectiveVars,
        node.effectiveCodepacPlatforms,
        node.effectiveDownloadOptions
      ),
      source: `${node.source}:${node.configPath}`,
    };
  });
  debug(
    `[link-layout] 项目声明图解析完成: project=${project.path}, config=${mainConfigPath}, ` +
      `nodes=${graph.nodes.length}, diagnostics=${graph.diagnostics.length}, output=${results.length}`
  );
  return results;
}

function matchesOwner(
  candidate: ResolvedProjectDependency,
  owner: NonNullable<ImplicitStoreReference['owner']>
): boolean {
  return candidate.dependency.libName === owner.libName &&
    candidate.dependency.commit === owner.commit &&
    candidate.linkedPath === owner.linkedPath &&
    candidate.scope === owner.scope;
}

async function migrateToPlatforms(
  project: ProjectInfo,
  request: PendingPlatformLayoutConversion,
  generalStoreKey: string,
  registry: RegistryManager
): Promise<MigratedPlatformProject> {
  const candidates = await resolveProjectDependencies(project);
  const matching = project.dependencies.filter(
    (dependency) =>
      dependency.libName === request.dependency.libName &&
      dependency.commit === request.dependency.commit &&
      dependency.platform === GENERAL_PLATFORM
  );
  const owners = new Map<string, NonNullable<ImplicitStoreReference['owner']>>();
  const requiredPlatforms = new Set<string>();
  const linkTargets = new Map<string, string[]>();
  const replacements: DependencyRef[] = [];
  const hadImplicit = (project.implicitStoreReferences ?? []).some((reference) =>
    reference.storeKeys.includes(generalStoreKey)
  );
  const resolveOwner = (
    owner: NonNullable<ImplicitStoreReference['owner']>,
    requireMatchingDownloadIdentity: boolean
  ): string[] => {
    const matches = candidates.filter((candidate) => matchesOwner(candidate, owner));
    if (matches.length === 0) {
      throw new Error(
        `项目配置无法确认依赖平台: project=${project.path}, ` +
          `owner=${owner.libName}@${owner.commit}:${owner.linkedPath}`
      );
    }
    for (const candidate of matches) {
      if (requireMatchingDownloadIdentity && candidate.requestIdentity !== request.requestIdentity) {
        throw new Error(
          `项目依赖下载配置与转换来源不一致: project=${project.path}, ` +
            `lib=${request.dependency.libName}, commit=${request.dependency.commit}, ` +
            `source=${candidate.source}`
        );
      }
    }
    const platforms = [...new Set(matches.flatMap((candidate) => candidate.platforms))].sort();
    if (platforms.length === 0) {
      throw new Error(`项目依赖没有可确认的平台: project=${project.path}, linkedPath=${owner.linkedPath}`);
    }
    platforms.forEach((platform) => requiredPlatforms.add(platform));
    owners.set(ownerKey(owner), owner);
    return platforms;
  };
  for (const dependency of matching) {
    const owner = {
      libName: dependency.libName,
      commit: dependency.commit,
      linkedPath: dependency.linkedPath,
      scope: dependency.scope,
    };
    const platforms = resolveOwner(owner, true);
    linkTargets.set(dependency.linkedPath, platforms);
    replacements.push(...platforms.map((platform) => ({ ...dependency, platform })));
  }
  const implicitStoreReferences = (project.implicitStoreReferences ?? []).map((reference) => {
    if (!reference.storeKeys.includes(generalStoreKey)) return structuredClone(reference);
    if (!reference.owner) {
      throw new Error(
        `项目 General 隐式引用缺少来源: project=${project.path}, ` +
          `lib=${request.dependency.libName}, commit=${request.dependency.commit}`
      );
    }
    const platforms = resolveOwner(
      reference.owner,
      reference.owner.libName === request.dependency.libName &&
        reference.owner.commit === request.dependency.commit
    );
    const replacementKeys = platforms.map((platform) =>
      registry.getStoreKey(request.dependency.libName, request.dependency.commit, platform)
    );
    return {
      owner: structuredClone(reference.owner),
      storeKeys: [...new Set(reference.storeKeys.flatMap((key) =>
        key === generalStoreKey ? replacementKeys : [key]
      ))],
    };
  });
  if (matching.length === 0 && !hadImplicit) {
    throw new Error(
      `项目登记没有可迁移的 General 引用: project=${project.path}, ` +
        `lib=${request.dependency.libName}, commit=${request.dependency.commit}`
    );
  }
  return {
    project: {
      ...project,
      dependencies: deduplicateDependencies([
        ...project.dependencies.filter((dependency) =>
          dependency.libName !== request.dependency.libName ||
          dependency.commit !== request.dependency.commit ||
          dependency.platform !== GENERAL_PLATFORM
        ),
        ...replacements,
      ]),
      implicitStoreReferences: implicitStoreReferences.length > 0 ? implicitStoreReferences : undefined,
    },
    linkTargets,
    owners: [...owners.values()],
    requiredPlatforms: [...requiredPlatforms].sort(),
  };
}

/** 编排两种 Store 布局转换；Registry 保存、项目事务提交及提交后清理由调用方负责。 */
export class LinkLayoutConversionCoordinator {
  readonly generalQueue: GeneralLayoutConversionQueue;
  readonly platformQueue: PlatformLayoutConversionQueue;

  constructor(
    queues: {
      general?: GeneralLayoutConversionQueue;
      platform?: PlatformLayoutConversionQueue;
    } = {}
  ) {
    this.generalQueue = queues.general ?? new GeneralLayoutConversionQueue();
    this.platformQueue = queues.platform ?? new PlatformLayoutConversionQueue();
  }

  async apply(request: LinkLayoutConversionRequest): Promise<LinkLayoutConversionResult> {
    const conversions: StoreLayoutConversionResult[] = [];
    debug(
      `[link-layout] 转换编排开始: requestId=${request.requestId}, ` +
        `project=${request.projectHash}, transaction=${request.transaction.id}, ` +
        `platformToGeneral=${this.generalQueue.list().length}, ` +
        `generalToPlatform=${this.platformQueue.list().length}, state=applying`
    );
    let project = await this.applyPlatformToGeneral(request, request.currentProject, conversions);
    project = await this.applyGeneralToPlatform(request, project, conversions);
    project = {
      ...project,
      implicitStoreReferences:
        project.implicitStoreReferences && project.implicitStoreReferences.length > 0
          ? project.implicitStoreReferences
          : undefined,
    };
    debug(
      `[link-layout] 转换编排完成: requestId=${request.requestId}, ` +
        `project=${request.projectHash}, transaction=${request.transaction.id}, ` +
        `conversions=${conversions.length}, directions=${conversions.map((item) => item.direction).join(',') || 'none'}, ` +
        `dependencies=${project.dependencies.length}, ` +
        `implicit=${project.implicitStoreReferences?.length ?? 0}, output=prepared-for-registry-commit`
    );
    return {
      project,
      conversions,
      directions: conversions.map((conversion) => conversion.direction),
    };
  }

  private async applyPlatformToGeneral(
    request: LinkLayoutConversionRequest,
    currentProject: ProjectInfo,
    conversions: StoreLayoutConversionResult[]
  ): Promise<ProjectInfo> {
    let nextCurrentProject = structuredClone(currentProject);
    for (const conversionRequest of this.generalQueue.list()) {
      const { dependency, downloadResult, stages } = conversionRequest;
      await cleanMissingProjectReferences(request, dependency.libName, dependency.commit);
      const oldEntries = request.registry.getPersistedLibraryStores(
        dependency.libName,
        dependency.commit
      );
      const oldStoreKeys = new Set(oldEntries.map((entry) =>
        request.registry.getStoreKey(entry.libName, entry.commit, entry.platform)
      ));
      const generalStoreKey = request.registry.getStoreKey(
        dependency.libName,
        dependency.commit,
        GENERAL_PLATFORM
      );
      const referencedHashes = new Set(oldEntries.flatMap((entry) => entry.usedBy));
      for (const project of request.registry.listProjects()) {
        if (
          project.dependencies.some((item) =>
            item.libName === dependency.libName && item.commit === dependency.commit
          ) ||
          project.implicitStoreReferences?.some((reference) =>
            reference.storeKeys.some((key) => oldStoreKeys.has(key))
          )
        ) {
          referencedHashes.add(request.registry.hashPath(project.path));
        }
      }

      const migratedProjects = new Map<string, MigratedGeneralProject>();
      for (const projectHash of [...referencedHashes].sort()) {
        const project = request.registry.getProject(projectHash);
        if (!project) {
          throw new Error(
            `Store 布局转换引用了不存在的项目登记: project=${projectHash}, ` +
              `lib=${dependency.libName}, commit=${dependency.commit}`
          );
        }
        migratedProjects.set(
          projectHash,
          migrateToGeneral(project, dependency.libName, dependency.commit, oldStoreKeys, generalStoreKey)
        );
      }

      const currentDraft = migrateToGeneral(
        nextCurrentProject,
        dependency.libName,
        dependency.commit,
        oldStoreKeys,
        generalStoreKey
      );
      nextCurrentProject = currentDraft.project;
      const linkTargets = new Map<string, {
        projectHash: string;
        projectRoot: string;
        linkedPath: string;
      }>();
      for (const [projectHash, migration] of migratedProjects) {
        for (const linkedPath of migration.linkedPaths) {
          linkTargets.set(resolveProjectPath(migration.project.path, linkedPath), {
            projectHash,
            projectRoot: migration.project.path,
            linkedPath,
          });
        }
      }
      for (const linkedPath of currentDraft.linkedPaths) {
        linkTargets.set(resolveProjectPath(nextCurrentProject.path, linkedPath), {
          projectHash: request.projectHash,
          projectRoot: nextCurrentProject.path,
          linkedPath,
        });
      }

      const sharedPath = path.join(
        request.storePath,
        dependency.libName,
        dependency.commit,
        SHARED_PLATFORM
      );
      const storeCommitPath = path.dirname(sharedPath);
      const oldPlatforms = oldEntries
        .map((entry) => entry.platform)
        .filter((platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM);
      debug(
        `[link-layout] 全项目目录预检开始: requestId=${request.requestId}, ` +
          `direction=platform-to-general, lib=${dependency.libName}, commit=${dependency.commit}, ` +
          `stages=${stages.join(',')}, projects=${[...migratedProjects.keys()].join(',') || 'none'}, ` +
          `links=${linkTargets.size}, source=${downloadResult.libDir}, target=${sharedPath}`
      );
      const prepared = await request.projectCoordinator.prepareBatch({
        requestId: `platform-to-general:${dependency.libName}@${dependency.commit}`,
        stage: 'platform-to-general-layout-conversion',
        direction: 'platform-to-general',
        targets: [...linkTargets].map(([targetPath, context]) => ({
          direction: 'platform-to-general' as const,
          libName: dependency.libName,
          commit: dependency.commit,
          projectRoot: context.projectRoot,
          projectHash: context.projectHash,
          linkedPath: context.linkedPath,
          targetPath,
          storeCommitPath,
          expectedSharedPath: sharedPath,
          oldPlatforms,
        })),
      });
      for (const [projectHash, migration] of migratedProjects) {
        request.registry.updateProject(projectHash, migration.project);
      }
      await request.registry.validateStoreLayoutConversionReferences(
        dependency.libName,
        dependency.commit,
        oldEntries,
        [...migratedProjects.keys()]
      );
      debug(
        `[link-layout] 调用 Store 转换: requestId=${request.requestId}, ` +
          `direction=platform-to-general, lib=${dependency.libName}, commit=${dependency.commit}, ` +
          `projects=${[...migratedProjects.keys()].join(',') || 'none'}`
      );
      const conversion = await new StoreImportService(request.registry, request.storePath)
        .convertPlatformLayoutToGeneral(
          {
            libDir: downloadResult.libDir,
            libName: dependency.libName,
            commit: dependency.commit,
            branch: dependency.branch,
            url: dependency.url,
            excludeDeleteDirs: dependency.excludeDeleteDirs,
            sourceKind: 'download',
            allowLegacyIntegrityUpgrade: true,
          },
          [...migratedProjects.keys()]
        );
      conversions.push(conversion);
      const projectOutcome = await request.projectCoordinator.applyPreparedBatch({
        prepared,
        sourcePath: conversion.sharedPath,
      });
      debug(
        `[link-layout] 项目目录重建返回: requestId=${request.requestId}, ` +
          `direction=platform-to-general, lib=${dependency.libName}, commit=${dependency.commit}, ` +
          `targets=${projectOutcome.targets.length}, changed=${projectOutcome.targets.filter((item) => item.changed).length}`
      );

      const importedNestedKeys = nestedStoreKeys(request.registry, conversion.nestedLibraries);
      for (const [projectHash, migration] of migratedProjects) {
        const project = request.registry.getProject(projectHash)!;
        const implicitReferences = addImplicitKeys(
          project.implicitStoreReferences ?? [],
          migration.owners,
          importedNestedKeys
        );
        const updatedProject = {
          ...project,
          implicitStoreReferences: implicitReferences.length > 0 ? implicitReferences : undefined,
        };
        request.registry.updateProject(projectHash, updatedProject);
        const keys = new Set([
          ...updatedProject.dependencies.map((item) =>
            request.registry.getStoreKey(item.libName, item.commit, item.platform)
          ),
          ...implicitReferences.flatMap((reference) => reference.storeKeys),
        ]);
        const referenceUpdate = request.registry.replaceProjectReferences(projectHash, keys);
        debug(
          `[link-layout] 项目登记修复完成: requestId=${request.requestId}, project=${projectHash}, ` +
            `direction=platform-to-general, lib=${dependency.libName}, commit=${dependency.commit}, ` +
            `added=${referenceUpdate.added.join(',') || 'none'}, ` +
            `removed=${referenceUpdate.removed.join(',') || 'none'}, ` +
            `retained=${referenceUpdate.retained.join(',') || 'none'}, output=general`
        );
      }
      nextCurrentProject.implicitStoreReferences = addImplicitKeys(
        nextCurrentProject.implicitStoreReferences ?? [],
        currentDraft.owners,
        importedNestedKeys
      );
    }
    return nextCurrentProject;
  }

  private async applyGeneralToPlatform(
    request: LinkLayoutConversionRequest,
    currentProject: ProjectInfo,
    conversions: StoreLayoutConversionResult[]
  ): Promise<ProjectInfo> {
    let nextCurrentProject = structuredClone(currentProject);
    for (const conversionRequest of this.platformQueue.list()) {
      await cleanMissingProjectReferences(
        request,
        conversionRequest.dependency.libName,
        conversionRequest.dependency.commit
      );
      const generalStoreKey = request.registry.getStoreKey(
        conversionRequest.dependency.libName,
        conversionRequest.dependency.commit,
        GENERAL_PLATFORM
      );
      const generalEntry = request.registry.getStore(generalStoreKey);
      const persistedEntries = request.registry.getPersistedLibraryStores(
        conversionRequest.dependency.libName,
        conversionRequest.dependency.commit
      );
      if (
        !generalEntry ||
        persistedEntries.length !== 1 ||
        persistedEntries[0].platform !== GENERAL_PLATFORM
      ) {
        throw new Error(
          `Store 不再是单一 General 布局，拒绝平台转换: ` +
            `${conversionRequest.dependency.libName}@${conversionRequest.dependency.commit}`
        );
      }
      const referencedHashes = new Set(generalEntry.usedBy);
      for (const project of request.registry.listProjects()) {
        if (
          project.dependencies.some((dependency) =>
            dependency.libName === conversionRequest.dependency.libName &&
            dependency.commit === conversionRequest.dependency.commit &&
            dependency.platform === GENERAL_PLATFORM
          ) ||
          project.implicitStoreReferences?.some((reference) =>
            reference.storeKeys.includes(generalStoreKey)
          )
        ) {
          referencedHashes.add(request.registry.hashPath(project.path));
        }
      }

      const migrations = new Map<string, MigratedPlatformProject>();
      for (const projectHash of [...referencedHashes].sort()) {
        const project = request.registry.getProject(projectHash);
        if (!project) throw new Error(`Store General 引用了不存在的项目登记: project=${projectHash}`);
        const migration = await migrateToPlatforms(
          project,
          conversionRequest,
          generalStoreKey,
          request.registry
        );
        migrations.set(projectHash, migration);
        debug(
          `[link-platform-layout] 项目平台解析完成: requestId=${request.requestId}, ` +
            `project=${projectHash}, lib=${conversionRequest.dependency.libName}, ` +
            `commit=${conversionRequest.dependency.commit}, ` +
            `platforms=${migration.requiredPlatforms.join(',')}, links=${migration.linkTargets.size}`
        );
      }
      const currentMigration = await migrateToPlatforms(
        nextCurrentProject,
        conversionRequest,
        generalStoreKey,
        request.registry
      );
      nextCurrentProject = currentMigration.project;
      const requiredPlatforms = [...new Set([
        ...[...migrations.values()].flatMap((migration) => migration.requiredPlatforms),
        ...currentMigration.requiredPlatforms,
      ])].sort();
      await this.ensurePlatformDownload(request.requestId, conversionRequest, requiredPlatforms);

      const oldSharedPath = path.join(
        request.storePath,
        conversionRequest.dependency.libName,
        conversionRequest.dependency.commit,
        SHARED_PLATFORM
      );
      const storeCommitPath = path.dirname(oldSharedPath);
      const projectTargets = new Map<string, {
        projectHash: string;
        projectRoot: string;
        linkedPath: string;
        platforms: string[];
      }>();
      for (const [projectHash, migration] of migrations) {
        for (const [linkedPath, platforms] of migration.linkTargets) {
          projectTargets.set(resolveProjectPath(migration.project.path, linkedPath), {
            projectHash,
            projectRoot: migration.project.path,
            linkedPath,
            platforms,
          });
        }
      }
      for (const [linkedPath, platforms] of currentMigration.linkTargets) {
        projectTargets.set(resolveProjectPath(nextCurrentProject.path, linkedPath), {
          projectHash: request.projectHash,
          projectRoot: nextCurrentProject.path,
          linkedPath,
          platforms,
        });
      }
      debug(
        `[link-platform-layout] 全项目目录预检开始: requestId=${request.requestId}, ` +
          `direction=general-to-platform, lib=${conversionRequest.dependency.libName}, ` +
          `commit=${conversionRequest.dependency.commit}, ` +
          `projects=${[...migrations.keys()].join(',') || 'none'}, links=${projectTargets.size}, ` +
          `source=${conversionRequest.downloadResult.libDir}, platforms=${requiredPlatforms.join(',')}`
      );
      const prepared = await request.projectCoordinator.prepareBatch({
        requestId: `general-to-platform:${conversionRequest.dependency.libName}@${conversionRequest.dependency.commit}`,
        stage: 'general-to-platform-layout-conversion',
        direction: 'general-to-platform',
        targets: [...projectTargets].map(([targetPath, context]) => ({
          direction: 'general-to-platform' as const,
          libName: conversionRequest.dependency.libName,
          commit: conversionRequest.dependency.commit,
          projectRoot: context.projectRoot,
          projectHash: context.projectHash,
          linkedPath: context.linkedPath,
          targetPath,
          oldSharedPath,
          platforms: context.platforms,
        })),
      });
      for (const [projectHash, migration] of migrations) {
        request.registry.updateProject(projectHash, migration.project);
      }
      debug(
        `[link-platform-layout] 调用 Store 转换: requestId=${request.requestId}, ` +
          `lib=${conversionRequest.dependency.libName}, commit=${conversionRequest.dependency.commit}, ` +
          `platforms=${requiredPlatforms.join(',')}, ` +
          `migratedProjects=${[...migrations.keys()].join(',') || 'none'}`
      );
      const conversion = await new StoreImportService(request.registry, request.storePath)
        .convertGeneralLayoutToPlatforms(
          {
            libDir: conversionRequest.downloadResult.libDir,
            platforms: requiredPlatforms,
            libName: conversionRequest.dependency.libName,
            commit: conversionRequest.dependency.commit,
            branch: conversionRequest.dependency.branch,
            url: conversionRequest.dependency.url,
            excludeDeleteDirs: conversionRequest.dependency.excludeDeleteDirs,
            sourceKind: 'download',
            allowLegacyIntegrityUpgrade: true,
          },
          [...migrations.keys()]
        );
      conversions.push(conversion);
      const projectOutcome = await request.projectCoordinator.applyPreparedBatch({
        prepared,
        sourcePath: storeCommitPath,
      });
      debug(
        `[link-platform-layout] 项目目录重建返回: requestId=${request.requestId}, ` +
          `lib=${conversionRequest.dependency.libName}, commit=${conversionRequest.dependency.commit}, ` +
          `targets=${projectOutcome.targets.length}, changed=${projectOutcome.targets.filter((item) => item.changed).length}`
      );

      const importedNestedKeys = nestedStoreKeys(request.registry, conversion.nestedLibraries);
      for (const [projectHash, migration] of migrations) {
        const project = request.registry.getProject(projectHash)!;
        const references = importedNestedKeys.length > 0
          ? addImplicitKeys(project.implicitStoreReferences ?? [], migration.owners, importedNestedKeys)
          : project.implicitStoreReferences ?? [];
        const updatedProject = {
          ...project,
          implicitStoreReferences: references.length > 0 ? references : undefined,
        };
        request.registry.updateProject(projectHash, updatedProject);
        const keys = new Set([
          ...updatedProject.dependencies.map((dependency) =>
            request.registry.getStoreKey(dependency.libName, dependency.commit, dependency.platform)
          ),
          ...references.flatMap((reference) => reference.storeKeys),
        ]);
        const referenceUpdate = request.registry.replaceProjectReferences(projectHash, keys);
        debug(
          `[link-platform-layout] 项目登记提交完成: requestId=${request.requestId}, ` +
            `project=${projectHash}, lib=${conversionRequest.dependency.libName}, ` +
            `commit=${conversionRequest.dependency.commit}, ` +
            `added=${referenceUpdate.added.join(',') || 'none'}, ` +
            `removed=${referenceUpdate.removed.join(',') || 'none'}, ` +
            `retained=${referenceUpdate.retained.join(',') || 'none'}`
        );
      }
      if (importedNestedKeys.length > 0) {
        nextCurrentProject.implicitStoreReferences = addImplicitKeys(
          nextCurrentProject.implicitStoreReferences ?? [],
          currentMigration.owners,
          importedNestedKeys
        );
      }
    }
    return nextCurrentProject;
  }

  private async ensurePlatformDownload(
    requestId: string,
    request: PendingPlatformLayoutConversion,
    requiredPlatforms: string[]
  ): Promise<void> {
    let missingPlatforms = requiredPlatforms.filter((platform) => !request.platforms.includes(platform));
    if (missingPlatforms.length === 0) return;
    info(
      `${request.dependency.libName} 还需历史项目平台 ` +
        `[${missingPlatforms.join(', ')}]，正在补充转换下载...`
    );
    debug(
      `[link-platform-layout] 历史项目平台补充下载开始: requestId=${requestId}, ` +
        `lib=${request.dependency.libName}, commit=${request.dependency.commit}, ` +
        `requested=${requiredPlatforms.join(',')}, current=${request.platforms.join(',')}, ` +
        `missing=${missingPlatforms.join(',')}, sparse=${JSON.stringify(request.dependency.sparse ?? null)}, ` +
        `varKeys=${formatVariableKeys(request.vars)}, gitLightweightDownload=${request.useGitLightweightDownload}, fullGit=${request.fullGit ?? false}, unshallow=${request.unshallow ?? false}, disableSparse=${request.disableSparse ?? false}`
    );
    const coordinator = new LinkDownloadCoordinator();
    const download = async (disableSparse: boolean | undefined) => {
      const [outcome] = await coordinator.execute([{
        requestId: `${requestId}:layout-expansion:${request.dependency.libName}@${request.dependency.commit}:${disableSparse ? 'full-source' : 'requested-source'}`,
        stage: 'layout-expansion',
        purpose: 'layout-expansion',
        libName: request.dependency.libName,
        commit: request.dependency.commit,
        platforms: requiredPlatforms,
        sparse: request.dependency.sparse,
        vars: request.vars,
        url: request.dependency.url,
        branch: request.dependency.branch,
        gitLightweightDownload: request.useGitLightweightDownload,
        fullGit: request.fullGit,
        unshallow: request.unshallow,
        disableSparse,
      }]);
      if (outcome.status === 'failed') throw outcome.error;
      return outcome;
    };

    let outcome = await download(request.disableSparse);
    let expandedPlatforms = [...new Set(outcome.result.platformDirs)].sort();
    missingPlatforms = requiredPlatforms.filter((platform) => !expandedPlatforms.includes(platform));
    const canRetryFullSource = missingPlatforms.length > 0 &&
      !request.disableSparse && request.dependency.sparse !== undefined;
    if (canRetryFullSource) {
      info(
        `${request.dependency.libName} 平台补充下载缺少 [${missingPlatforms.join(', ')}]，` +
        '正在取消 sparse 规则重新下载完整来源...'
      );
      debug(
        `[link-platform-layout] 历史项目平台补充下载重试: requestId=${requestId}, ` +
          `lib=${request.dependency.libName}, commit=${request.dependency.commit}, ` +
          `missing=${missingPlatforms.join(',')}, action=retry-with-full-source`
      );
      let retryOutcome: Awaited<ReturnType<LinkDownloadCoordinator['execute']>>[number];
      try {
        retryOutcome = await download(true);
      } catch (cause) {
        await cleanupLinkDownloadTempDir(
          {
            requestId: outcome.requestId,
            stage: 'layout-expansion',
            cleanupStage: 'platform-layout-conversion-expanded-download-retry-failed',
            purpose: 'layout-expansion',
            libName: request.dependency.libName,
            commit: request.dependency.commit,
            platforms: requiredPlatforms,
            sparse: request.dependency.sparse,
            vars: request.vars,
            url: request.dependency.url,
            branch: request.dependency.branch,
            gitLightweightDownload: request.useGitLightweightDownload,
            disableSparse: request.disableSparse,
          },
          outcome.result.tempDir
        );
        throw cause;
      }
      expandedPlatforms = [...new Set(retryOutcome.result.platformDirs)].sort();
      missingPlatforms = requiredPlatforms.filter((platform) => !expandedPlatforms.includes(platform));
      if (missingPlatforms.length === 0) outcome = retryOutcome;
      else {
        await cleanupLinkDownloadTempDir(
          {
            requestId: retryOutcome.requestId,
            stage: 'layout-expansion',
            cleanupStage: 'platform-layout-conversion-expanded-download-incomplete',
            purpose: 'layout-expansion',
            libName: request.dependency.libName,
            commit: request.dependency.commit,
            platforms: requiredPlatforms,
            sparse: request.dependency.sparse,
            vars: request.vars,
            url: request.dependency.url,
            branch: request.dependency.branch,
            gitLightweightDownload: request.useGitLightweightDownload,
            disableSparse: true,
          },
          retryOutcome.result.tempDir
        );
      }
    }
    if (missingPlatforms.length > 0) {
      await cleanupLinkDownloadTempDir(
        {
          requestId: outcome.requestId,
          stage: 'layout-expansion',
          cleanupStage: 'platform-layout-conversion-expanded-download-incomplete',
          purpose: 'layout-expansion',
          libName: request.dependency.libName,
          commit: request.dependency.commit,
          platforms: requiredPlatforms,
          sparse: request.dependency.sparse,
          vars: request.vars,
          url: request.dependency.url,
          branch: request.dependency.branch,
          gitLightweightDownload: request.useGitLightweightDownload,
          disableSparse: request.disableSparse,
        },
        outcome.result.tempDir
      );
      error(
        `[link-platform-layout] 历史项目平台补充下载不完整: requestId=${requestId}, ` +
          `lib=${request.dependency.libName}, commit=${request.dependency.commit}, ` +
          `requested=${requiredPlatforms.join(',')}, returned=${expandedPlatforms.join(',') || 'none'}, ` +
          `missing=${missingPlatforms.join(',')}, retriedFullSource=${canRetryFullSource}, ` +
          'action=keep-general-and-stop'
      );
      throw new Error(
        `平台布局转换下载结果不足: lib=${request.dependency.libName}, ` +
          `commit=${request.dependency.commit}, missing=${missingPlatforms.join(',')}`
      );
    }
    await this.platformQueue.replaceDownloadResult(
      request,
      outcome.result,
      expandedPlatforms,
      'historical-project-platform-download'
    );
    debug(
      `[link-platform-layout] 历史项目平台补充下载完成: requestId=${requestId}, ` +
        `lib=${request.dependency.libName}, commit=${request.dependency.commit}, ` +
        `requested=${requiredPlatforms.join(',')}, returned=${expandedPlatforms.join(',')}, ` +
        `output=complete-platform-source`
    );
  }
}
