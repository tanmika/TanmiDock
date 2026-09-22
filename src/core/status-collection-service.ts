import fs from 'fs/promises';
import path from 'path';
import * as config from './config.js';
import * as linker from './linker.js';
import { findCodepacConfig, resolveProjectRootPath } from './parser.js';
import {
  dependencySelectionFromProject,
  resolveProjectDependencyGraph,
  type DependencyDiagnostic,
  type ProjectDependencyNode,
} from './project-dependency-graph.js';
import { openRegistryReadOnly } from './registry-lifecycle.js';
import { SpaceService } from './space/service.js';
import type {
  ProjectSpaceReport,
  SharingSpaceReport,
  StoreSpaceSnapshot,
} from './space/types.js';
import { inspectMaterializedStoreReference } from './store-write-protection.js';
import { KNOWN_PLATFORM_VALUES } from './platform.js';
import type { LibraryInfo, ProjectInfo } from '../types/index.js';
import { isPathMissingError } from '../utils/fs-utils.js';
import { debug } from '../utils/logger.js';

export type StatusCollectionErrorKind = 'input' | 'config' | 'filesystem' | 'internal';

/** 状态收集只表达失败类别，退出码由命令入口统一决定。 */
export class StatusCollectionError extends Error {
  constructor(
    readonly kind: StatusCollectionErrorKind,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'StatusCollectionError';
  }
}

export interface ManualRuleStatus {
  key: string;
  libName: string;
  commit?: string;
  platforms: string[];
}

export interface DependencyStatusSummary {
  total: number;
  linked: number;
  broken: number;
  unlinked: number;
}

export interface SubmoduleStatus {
  name: string;
  path: string;
  depCount: number;
  isLinked: boolean;
  linked: number;
  broken: number;
  unlinked: number;
  brokenList: string[];
  unlinkedList: string[];
}

export interface ProjectStatusCollection {
  absolutePath: string;
  normalizedPath: string;
  configPath: string;
  projectInfo?: ProjectInfo;
  dependencies: DependencyStatusSummary;
  manualRules: ManualRuleStatus[];
  diagnostics: DependencyDiagnostic[];
  brokenList: string[];
  unlinkedList: string[];
  submodules: SubmoduleStatus[];
}

export interface AllProjectStatusItem {
  project: ProjectInfo;
  projectHash: string;
  pathExists: boolean;
  report: ProjectSpaceReport;
}

export interface AllProjectsStatusCollection {
  projects: ProjectInfo[];
  libraries: LibraryInfo[];
  items: AllProjectStatusItem[];
  projectReports: Record<string, ProjectSpaceReport>;
  projectPathsByHash: Record<string, string>;
  snapshot: StoreSpaceSnapshot;
  sharing: SharingSpaceReport;
}

export interface InteractiveStatusContext {
  cwd: string;
  hasCurrentProject: boolean;
  registeredProjectCount: number;
}

interface StatusDependency {
  libName: string;
  commit: string;
  localPath: string;
}

async function isWithinStoreCommit(target: string, commitRoot: string): Promise<boolean> {
  const [resolvedTarget, resolvedRoot] = await Promise.all([
    fs.realpath(target).catch(() => path.resolve(target)),
    fs.realpath(commitRoot).catch(() => path.resolve(commitRoot)),
  ]);
  const normalizedTarget = resolvedTarget.toLowerCase();
  const normalizedRoot = resolvedRoot.toLowerCase();
  return (
    normalizedTarget === normalizedRoot ||
    normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)
  );
}

interface LinkStatus {
  isLinked: boolean;
  isValid: boolean;
  reason: string;
}

function toStatusDependency(node: ProjectDependencyNode): StatusDependency {
  return {
    libName: node.dependency.libName,
    commit: node.dependency.commit,
    localPath: path.resolve(node.targetDir, node.dependency.libName),
  };
}

/**
 * 状态命令的只读数据来源。项目依赖身份只来自 ProjectDependencyGraph，
 * 子模块展示复用图解析时已经发现的元数据，不再执行第二次配置扫描。
 */
export class StatusCollectionService {
  async collectInteractiveContext(cwd: string): Promise<InteractiveStatusContext> {
    debug(`[status-collection] 交互上下文请求: cwd=${cwd}, stage=read-registry-and-project`);
    const registry = await openRegistryReadOnly({ command: 'status-interactive' });
    const configPath = await findCodepacConfig(cwd);
    const result = {
      cwd,
      hasCurrentProject: configPath !== null,
      registeredProjectCount: registry.listProjects().length,
    };
    debug(
      `[status-collection] 交互上下文返回: cwd=${cwd}, ` +
        `hasCurrentProject=${result.hasCurrentProject}, ` +
        `registeredProjects=${result.registeredProjectCount}, output=ready`
    );
    return result;
  }

  async collectProject(projectPath: string): Promise<ProjectStatusCollection> {
    debug(
      `[status-collection] 单项目请求: input=${projectPath}, stage=resolve-project, mode=read-only`
    );
    const {
      absolutePath,
      normalizedPath,
      configPath,
    } = await resolveProjectRootPath(projectPath);
    await this.assertProjectDirectory(absolutePath);
    if (!configPath) {
      throw new StatusCollectionError(
        'input',
        '找不到 codepac-dep.json 配置文件，已搜索: 3rdparty, .'
      );
    }

    const registry = await openRegistryReadOnly({ command: 'status-project' });
    const storePath = await this.readStorePath('status-project');
    const projectInfo = registry.getProject(registry.hashPath(normalizedPath));
    const selection = dependencySelectionFromProject(projectInfo);
    debug(
      `[status-collection] 依赖图调用: input=${projectPath}, project=${normalizedPath}, ` +
        `config=${configPath}, platforms=${projectInfo?.platforms.join(',') || 'all'}, ` +
        `optional=${selection.optionalConfigs.join(',') || 'none'}, ` +
        `submodules=${selection.submodules === 'all' ? 'all' : selection.submodules.map((item) => item.relativePath).join(',') || 'none'}, ` +
        'module=ProjectDependencyGraph'
    );
    const allActionsGraph = await resolveProjectDependencyGraph({
      projectRoot: normalizedPath,
      configPath,
      platforms: projectInfo?.platforms ?? [],
      selection: {
        ...selection,
        nestedActionSelection: 'all',
      },
    });
    const graph = allActionsGraph.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === 'dependency-path-conflict' &&
        diagnostic.severity === 'error'
    )
      ? await resolveProjectDependencyGraph({
          projectRoot: normalizedPath,
          configPath,
          platforms: projectInfo?.platforms ?? [],
          selection: {
            ...selection,
            nestedActionSelection: 'codepac',
          },
        })
      : allActionsGraph;
    if (graph !== allActionsGraph) {
      debug(
        `[status-collection] 嵌套 action 选择回退: project=${normalizedPath}, ` +
          `allNodes=${allActionsGraph.nodes.length}, allDiagnostics=${allActionsGraph.diagnostics.length}, ` +
          `selectedNodes=${graph.nodes.length}, selectedDiagnostics=${graph.diagnostics.length}, ` +
          `reason=dependency-path-conflict`
      );
    }
    debug(
      `[status-collection] 依赖图返回: project=${normalizedPath}, nodes=${graph.nodes.length}, ` +
        `submodules=${graph.submodules.length}, diagnostics=${graph.diagnostics.length}, ` +
        `errors=${graph.diagnostics.filter((item) => item.severity === 'error').length}`
    );

    const mainDependencies = graph.nodes
      .filter((node) => !node.scope)
      .map(toStatusDependency);
    const allDependencies = graph.nodes.map(toStatusDependency);
    const manualRules = this.collectManualRules(registry.listManualUnavailableRules(), allDependencies);
    const mainStatus = await this.collectDependencyStatus(mainDependencies, storePath);
    const submodules: SubmoduleStatus[] = [];
    for (const submodule of graph.submodules) {
      const isLinked = projectInfo?.submodules?.includes(submodule.relativePath) ?? false;
      const dependencies = isLinked
        ? graph.nodes
            .filter((node) => node.scope === submodule.relativePath)
            .map(toStatusDependency)
        : [];
      const status = isLinked
        ? await this.collectDependencyStatus(dependencies, storePath)
        : {
            summary: { total: submodule.depCount, linked: 0, broken: 0, unlinked: 0 },
            brokenList: [],
            unlinkedList: [],
          };
      submodules.push({
        name: submodule.name,
        path: submodule.relativePath,
        depCount: status.summary.total,
        isLinked,
        linked: status.summary.linked,
        broken: status.summary.broken,
        unlinked: status.summary.unlinked,
        brokenList: status.brokenList,
        unlinkedList: status.unlinkedList,
      });
    }

    const result: ProjectStatusCollection = {
      absolutePath,
      normalizedPath,
      configPath,
      ...(projectInfo ? { projectInfo } : {}),
      dependencies: mainStatus.summary,
      manualRules,
      diagnostics: graph.diagnostics,
      brokenList: mainStatus.brokenList,
      unlinkedList: mainStatus.unlinkedList,
      submodules,
    };
    debug(
      `[status-collection] 单项目返回: project=${normalizedPath}, ` +
        `main=${result.dependencies.total}, linked=${result.dependencies.linked}, ` +
        `broken=${result.dependencies.broken}, unlinked=${result.dependencies.unlinked}, ` +
        `submodules=${submodules.length}, manualRules=${manualRules.length}, ` +
        `diagnostics=${graph.diagnostics.length}, output=ready`
    );
    return result;
  }

  async collectAllProjects(): Promise<AllProjectsStatusCollection> {
    debug('[status-collection] 全项目请求: stage=read-registry, mode=read-only');
    const registry = await openRegistryReadOnly({ command: 'status-all-projects' });
    const storePath = await this.readStorePath('status-all-projects');
    const projects = registry.listProjects();
    const libraries = registry.listLibraries();
    const spaceService = new SpaceService(registry, storePath);
    debug(
      `[status-collection] 空间快照调用: store=${storePath}, projects=${projects.length}, ` +
        'module=SpaceService, mode=summary'
    );
    const snapshot = await spaceService.buildSnapshot('summary');
    const projectReports: Record<string, ProjectSpaceReport> = {};
    const projectPathsByHash: Record<string, string> = {};
    const items = await Promise.all(
      projects.map(async (project): Promise<AllProjectStatusItem> => {
        const projectHash = registry.hashPath(project.path);
        const report = spaceService.getProjectReport(snapshot, projectHash);
        projectReports[projectHash] = report;
        projectPathsByHash[projectHash] = project.path;
        return {
          project,
          projectHash,
          pathExists: await this.inspectPathPresence(
            project.path,
            'inspect-registered-project'
          ),
          report,
        };
      })
    );
    const sharing = spaceService.getSharingReport(snapshot);
    const result = {
      projects,
      libraries,
      items,
      projectReports,
      projectPathsByHash,
      snapshot,
      sharing,
    };
    debug(
      `[status-collection] 全项目返回: store=${storePath}, projects=${projects.length}, ` +
        `libraries=${libraries.length}, snapshot=${snapshot.id}, ` +
        `physical=${snapshot.totals.physical.bytes}, registered=${snapshot.totals.registered.bytes}, ` +
        `missingProjectPaths=${items.filter((item) => !item.pathExists).length}, output=ready`
    );
    return result;
  }

  private async readStorePath(command: string): Promise<string> {
    debug(
      `[status-collection] 只读配置调用: command=${command}, migrate=false, module=config.load`
    );
    const loaded = await config.load({ migrate: false });
    if (!loaded?.storePath) {
      throw new StatusCollectionError(
        'config',
        'Store 路径未配置，请先运行 tanmi-dock init'
      );
    }
    debug(
      `[status-collection] 只读配置返回: command=${command}, version=${loaded.version}, ` +
        `migration=${config.checkConfigVersion(loaded)}, store=${loaded.storePath}, output=ready`
    );
    return loaded.storePath;
  }

  private async assertProjectDirectory(absolutePath: string): Promise<void> {
    debug(
      `[status-collection] 项目目录检查调用: project=${absolutePath}, module=fs.stat, state=running`
    );
    try {
      const stat = await fs.stat(absolutePath);
      if (!stat.isDirectory()) {
        debug(
          `[status-collection] 项目目录检查返回: project=${absolutePath}, ` +
            'module=fs.stat, type=non-directory, output=invalid-input'
        );
        throw new StatusCollectionError('input', `路径不是目录: ${absolutePath}`);
      }
      debug(
        `[status-collection] 项目目录检查返回: project=${absolutePath}, ` +
          'module=fs.stat, type=directory, output=continue'
      );
    } catch (err) {
      if (err instanceof StatusCollectionError) throw err;
      if (isPathMissingError(err)) {
        debug(
          `[status-collection] 项目目录检查返回: project=${absolutePath}, ` +
            `module=fs.stat, code=${this.errorCode(err)}, output=missing`
        );
        throw new StatusCollectionError('input', `路径不存在: ${absolutePath}`, { cause: err });
      }
      debug(
        `[status-collection] 项目目录检查失败: project=${absolutePath}, module=fs.stat, ` +
          `code=${this.errorCode(err)}, message=${this.errorMessage(err)}, output=failed`
      );
      throw new StatusCollectionError(
        this.classifyAccessError(err),
        `无法访问项目目录: ${absolutePath}: ${this.errorMessage(err)}`,
        { cause: err }
      );
    }
  }

  private async inspectPathPresence(targetPath: string, stage: string): Promise<boolean> {
    debug(
      `[status-collection] 文件访问调用: stage=${stage}, path=${targetPath}, ` +
        'module=fs.access, state=running'
    );
    try {
      await fs.access(targetPath);
      debug(
        `[status-collection] 文件访问返回: stage=${stage}, path=${targetPath}, ` +
          'module=fs.access, exists=true, output=continue'
      );
      return true;
    } catch (err) {
      if (isPathMissingError(err)) {
        debug(
          `[status-collection] 文件访问返回: stage=${stage}, path=${targetPath}, ` +
            `module=fs.access, exists=false, code=${this.errorCode(err)}, output=continue`
        );
        return false;
      }
      debug(
        `[status-collection] 文件访问失败: stage=${stage}, path=${targetPath}, ` +
          `module=fs.access, code=${this.errorCode(err)}, message=${this.errorMessage(err)}, ` +
          'output=failed'
      );
      throw new StatusCollectionError(
        this.classifyAccessError(err),
        `无法访问目录: ${targetPath}: ${this.errorMessage(err)}`,
        { cause: err }
      );
    }
  }

  private collectManualRules(
    rules: Array<{
      key: string;
      libName: string;
      commit?: string;
      platforms: string[];
    }>,
    dependencies: StatusDependency[]
  ): ManualRuleStatus[] {
    const libNames = new Set(dependencies.map((dependency) => dependency.libName));
    const exactKeys = new Set(
      dependencies.map((dependency) => JSON.stringify([dependency.libName, dependency.commit]))
    );
    return rules.filter(
      (rule) =>
        libNames.has(rule.libName) &&
        (!rule.commit || exactKeys.has(JSON.stringify([rule.libName, rule.commit])))
    );
  }

  private async collectDependencyStatus(
    dependencies: StatusDependency[],
    storePath: string
  ): Promise<{
    summary: DependencyStatusSummary;
    brokenList: string[];
    unlinkedList: string[];
  }> {
    let linked = 0;
    let broken = 0;
    let unlinked = 0;
    const brokenList: string[] = [];
    const unlinkedList: string[] = [];
    for (const dependency of dependencies) {
      const status = await this.checkLinkStatus(
        dependency.localPath,
        path.join(storePath, dependency.libName, dependency.commit)
      );
      if (status.isLinked) {
        if (status.isValid) {
          linked += 1;
        } else {
          broken += 1;
          brokenList.push(`${dependency.libName} (${dependency.commit.slice(0, 7)})`);
        }
      } else {
        unlinked += 1;
        unlinkedList.push(
          `${dependency.libName} (${dependency.commit.slice(0, 7)}) - ${status.reason}`
        );
      }
    }
    return {
      summary: { total: dependencies.length, linked, broken, unlinked },
      brokenList,
      unlinkedList,
    };
  }

  private async checkLinkStatus(
    localPath: string,
    expectedCommitRoot: string
  ): Promise<LinkStatus> {
    debug(
      `[status-collection] 链接状态检查调用: path=${localPath}, ` +
        `expectedCommitRoot=${expectedCommitRoot}, state=running`
    );
    try {
      if (!(await this.inspectPathPresence(localPath, 'inspect-dependency-path'))) {
        debug(
          `[status-collection] 链接状态检查返回: path=${localPath}, ` +
            'state=missing, linked=false, valid=false, output=ready'
        );
        return { isLinked: false, isValid: false, reason: '不存在' };
      }
      if (await linker.isSymlink(localPath)) {
        const isValid = await linker.isValidLink(localPath);
        const actualTarget = await fs.realpath(localPath).catch(() => undefined);
        const pointsToExpectedCommit = Boolean(
          actualTarget && (await isWithinStoreCommit(actualTarget, expectedCommitRoot))
        );
        debug(
          `[status-collection] 链接状态检查返回: path=${localPath}, ` +
            `state=top-level-link, linked=${isValid && pointsToExpectedCommit}, ` +
            `valid=${isValid && pointsToExpectedCommit}, actualTarget=${actualTarget ?? 'unresolved'}, ` +
            `expectedCommitRoot=${expectedCommitRoot}, output=ready`
        );
        return {
          isLinked: true,
          isValid: isValid && pointsToExpectedCommit,
          reason: pointsToExpectedCommit ? '' : `实际目标不是 ${path.basename(expectedCommitRoot)} 版本`,
        };
      }
      const materialized = await inspectMaterializedStoreReference(
        localPath,
        path.join(expectedCommitRoot, '_shared')
      );
      if (materialized.state === 'managed-copy') {
        debug(
          `[status-collection] 链接状态检查返回: path=${localPath}, ` +
            'state=managed-general-copy, linked=true, valid=true, output=ready'
        );
        return { isLinked: true, isValid: true, reason: '' };
      }
      const entries = await fs.readdir(localPath, { withFileTypes: true });
      let hasSymlink = false;
      let allValid = true;
      let hasExpectedStoreTarget = false;
      for (const entry of entries) {
        const entryPath = path.join(localPath, entry.name);
        if (await linker.isSymlink(entryPath)) {
          hasSymlink = true;
          if (!KNOWN_PLATFORM_VALUES.includes(entry.name)) continue;
          const entryValid = await linker.isValidLink(entryPath);
          const actualTarget = entryValid
            ? await fs.realpath(entryPath).catch(() => undefined)
            : undefined;
          const pointsToExpectedCommit = Boolean(
            actualTarget && (await isWithinStoreCommit(actualTarget, expectedCommitRoot))
          );
          if (pointsToExpectedCommit) {
            hasExpectedStoreTarget = true;
          }
          if (!entryValid || !pointsToExpectedCommit) {
            allValid = false;
          }
        }
      }
      if (hasSymlink) {
        debug(
          `[status-collection] 链接状态检查返回: path=${localPath}, ` +
            `state=platform-container, linked=${hasExpectedStoreTarget}, valid=${allValid && hasExpectedStoreTarget}, ` +
            `expectedCommitRoot=${expectedCommitRoot}, output=ready`
        );
        return {
          isLinked: true,
          isValid: allValid && hasExpectedStoreTarget,
          reason: hasExpectedStoreTarget ? '' : `实际平台目标不是 ${path.basename(expectedCommitRoot)} 版本`,
        };
      }
      debug(
        `[status-collection] 链接状态检查返回: path=${localPath}, ` +
          'state=physical-directory, linked=false, valid=false, output=ready'
      );
      return { isLinked: false, isValid: false, reason: '普通目录' };
    } catch (err) {
      if (err instanceof StatusCollectionError) throw err;
      if (isPathMissingError(err)) {
        debug(
          `[status-collection] 链接状态检查返回: path=${localPath}, ` +
            `state=missing-during-inspection, code=${this.errorCode(err)}, ` +
            'linked=false, valid=false, output=ready'
        );
        return { isLinked: false, isValid: false, reason: '不存在' };
      }
      debug(
        `[status-collection] 链接状态检查失败: path=${localPath}, ` +
        `expectedCommitRoot=${expectedCommitRoot}, code=${this.errorCode(err)}, ` +
          `message=${this.errorMessage(err)}, output=failed`
      );
      throw new StatusCollectionError(
        this.classifyAccessError(err),
        `无法检查依赖目录: ${localPath}: ${this.errorMessage(err)}`,
        { cause: err }
      );
    }
  }

  private errorCode(err: unknown): string {
    return (err as NodeJS.ErrnoException | null | undefined)?.code ?? 'unknown';
  }

  private classifyAccessError(err: unknown): 'filesystem' | 'internal' {
    const filesystemError = err as NodeJS.ErrnoException | null | undefined;
    return typeof filesystemError?.errno === 'number' || typeof filesystemError?.syscall === 'string'
      ? 'filesystem'
      : 'internal';
  }

  private errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
