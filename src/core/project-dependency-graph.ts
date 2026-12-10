import fs from 'fs/promises';
import path from 'path';
import {
  buildActionExecutionPlan,
  extractActions,
  extractDependencies,
  extractNestedDependencies,
  findAllCodepacConfigs,
  parseCodepacDep,
} from './parser.js';
import {
  getBaseKeyForCodepac,
  getRequestedPlatformTargets,
  resolveSparseConfig,
} from './platform.js';
import { findSubmoduleConfigs } from '../utils/git.js';
import { debug } from '../utils/logger.js';
import { normalizeRepositoryUrl } from './repository-url.js';
import type { OptionalConfigInfo } from './parser.js';
import type {
  ActionConfig,
  ActionExecutionPlan,
  ParsedDependency,
  ProjectInfo,
  ActionDownloadOptions,
} from '../types/index.js';

export type DependencySource = 'direct' | 'optional' | 'nested' | 'submodule';

export type DependencyDiagnosticCode =
  | 'selected-config-missing'
  | 'selected-submodule-missing'
  | 'config-unreadable'
  | 'config-invalid'
  | 'action-invalid'
  | 'action-config-missing'
  | 'action-cycle'
  | 'dependency-request-conflict'
  | 'dependency-path-conflict';

export interface DependencyDiagnostic {
  code: DependencyDiagnosticCode;
  severity: 'warning' | 'error';
  message: string;
  configPath?: string;
  actionName?: string;
  scope?: string;
  targetPath?: string;
  libName?: string;
  previousCommit?: string;
  previousConfigPath?: string;
  currentCommit?: string;
}

export interface ProjectDependencyNode {
  dependency: ParsedDependency;
  source: DependencySource;
  configPath: string;
  targetDir: string;
  linkedPath: string;
  scope?: string;
  effectiveCodepacPlatforms: string[];
  effectiveLinkPlatforms: string[];
  effectiveVars: Record<string, string>;
  effectiveDownloadOptions: ActionDownloadOptions;
}

export interface ProjectDependencyGraph {
  projectRoot: string;
  nodes: ProjectDependencyNode[];
  diagnostics: DependencyDiagnostic[];
  /** 图解析过程中已经发现的子模块展示元数据，调用方无需再次扫描配置。 */
  submodules: ProjectDependencySubmodule[];
}

export interface ProjectDependencySubmodule {
  name: string;
  relativePath: string;
  depCount: number;
}

export interface ProjectSubmoduleSelection {
  relativePath: string;
  optionalConfigs: string[];
}

export interface ProjectDependencySelection {
  optionalConfigs: string[];
  submodules: 'all' | ProjectSubmoduleSelection[];
  skipActionNames?: string[];
  /** reset、status 等历史目标发现需要遍历所有嵌套 action；link 计划服务会按冲突结果选择规则。 */
  nestedActionSelection?: 'codepac' | 'all';
}

export interface ResolveProjectGraphInput {
  projectRoot: string;
  configPath: string;
  platforms: string[];
  selection: ProjectDependencySelection;
  recorder?: DependencyResolutionRecorder;
}

/** 完整图遍历可选地记录本次已经解析的范围和 action，供命令执行阶段复用。 */
export interface DependencyResolutionRecorder {
  beginScope?(
    request: ResolveDependencyScopeInput,
    configPaths: string[]
  ): Promise<unknown>;
  recordScope(
    request: ResolveDependencyScopeInput,
    result: DependencyScopeResult,
    observation?: unknown
  ): Promise<void>;
  beginAction?(
    request: ResolveDependencyActionInput,
    configPaths: string[]
  ): Promise<unknown>;
  recordAction(
    request: ResolveDependencyActionInput,
    result: DependencyActionResult,
    observation?: unknown
  ): Promise<void>;
}

/** 将 Registry 中保存的项目选择转换为声明图输入；未登记项目读取全部子模块。 */
export function dependencySelectionFromProject(
  project: Pick<
    ProjectInfo,
    'optionalConfigs' | 'submodules' | 'submoduleOptionalConfigs'
  > | undefined
): ProjectDependencySelection {
  if (!project) return { optionalConfigs: [], submodules: 'all' };
  return {
    optionalConfigs: project.optionalConfigs ?? [],
    submodules: (project.submodules ?? []).map((relativePath) => ({
      relativePath,
      optionalConfigs: project.submoduleOptionalConfigs?.[relativePath] ?? [],
    })),
  };
}

export interface DependencyScopeAction {
  action: ActionConfig;
  parentConfigPath: string;
  parentTargetDir: string;
  source: DependencySource;
  scope?: string;
}

export interface ResolveDependencyScopeInput {
  projectRoot: string;
  configPath: string;
  optionalConfigs?: OptionalConfigInfo[];
  linkPlatforms: string[];
  codepacPlatforms?: string[];
  scope?: string;
  source?: 'direct' | 'submodule';
}

export interface DependencyScopeResult {
  nodes: ProjectDependencyNode[];
  actions: DependencyScopeAction[];
  vars: Record<string, string>;
  configPaths: string[];
  diagnostics: DependencyDiagnostic[];
}

export interface ResolveDependencyActionInput {
  projectRoot: string;
  candidate: DependencyScopeAction;
  inheritedCodepacPlatforms: string[];
  inheritedLinkPlatforms: string[];
  inheritedVars?: Record<string, string>;
  inheritedDownloadOptions?: Partial<ActionDownloadOptions>;
  ancestry?: ReadonlySet<string>;
  skipActionNames?: ReadonlySet<string>;
  nestedActionSelection?: 'codepac' | 'all';
}

export interface DependencyActionResult {
  status: 'resolved' | 'skipped' | 'diagnostic';
  plan?: ActionExecutionPlan;
  nodes: ProjectDependencyNode[];
  actions: DependencyScopeAction[];
  vars: Record<string, string>;
  effectiveLinkPlatforms: string[];
  ancestry: Set<string>;
  diagnostics: DependencyDiagnostic[];
}

interface ParsedScopeConfig {
  info: OptionalConfigInfo | null;
  path: string;
  config: Awaited<ReturnType<typeof parseCodepacDep>>;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 与 CodePac RepoTask.normalizeSparseItems 保持一致，用于比较实际下载内容。 */
function normalizeSparseIdentityItems(items: unknown[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const value = String(item)
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/g, '');
    if (
      !value ||
      value === '.' ||
      value.startsWith('/') ||
      value.startsWith('-') ||
      value.split('/').some((part) => part === '..') ||
      !/^[A-Za-z0-9._/@+-]+$/.test(value) ||
      seen.has(value)
    ) continue;
    seen.add(value);
    normalized.push(value);
  }
  return normalized.sort();
}

/** 按 CodePac Config.filterByPlatform 的平台选择规则展开稀疏路径。 */
function selectCodepacSparseItems(
  sparse: Record<string, unknown[]>,
  requestedPlatforms: string[]
): unknown[] {
  const includeAll = requestedPlatforms.length === 0 || requestedPlatforms.includes('all');
  const selected: unknown[] = [];
  for (const [platform, items] of Object.entries(sparse)) {
    if (
      includeAll ||
      platform === 'common' ||
      requestedPlatforms.includes(platform)
    ) {
      if (Array.isArray(items)) selected.push(...items);
    }
  }
  return selected;
}

/**
 * 按 CodePac 的实际解析结果生成下载请求身份。
 *
 * CodePac 会先按本次 `-p` 过滤 sparse 对象，再执行仓库任务；配置中未
 * 请求的平台以及只用于插值的变量不会进入本次下载请求。td 如果直接比较
 * 完整 sparse 对象和全部 vars，就会把 mac 请求与“mac 加上其他平台”的
 * 配置误判为不同内容。
 */
export function dependencyRequestIdentity(
  dependency: Pick<ParsedDependency, 'url' | 'branch' | 'sparse' | 'excludeDeleteDirs'>,
  vars?: Record<string, string>,
  codepacPlatforms?: string[],
  downloadOptions?: { disableSparse?: boolean }
): string {
  const resolvedSparse = resolveSparseConfig(dependency.sparse, vars);
  const requestedPlatforms = unique(
    (codepacPlatforms ?? []).map((platform) => getBaseKeyForCodepac(platform))
  );
  let sparse: unknown = resolvedSparse ?? null;
  if (downloadOptions?.disableSparse) sparse = null;
  if (resolvedSparse && !downloadOptions?.disableSparse) {
    const selected = selectCodepacSparseItems(resolvedSparse, requestedPlatforms);
    // CodePac 将过滤后的 sparse 配置作为路径数组交给 RepoTask。
    sparse = normalizeSparseIdentityItems(selected);
  }
  return stableJson({
    url: normalizeRepositoryUrl(dependency.url, 'dependency-request-identity'),
    branch: dependency.branch,
    sparse,
    excludeDeleteDirs: [...new Set(dependency.excludeDeleteDirs ?? [])].sort(),
  });
}

interface TrackedDependencyRequest {
  requestIdentity: string;
  node: ProjectDependencyNode;
}

function dependencyTargetPath(node: ProjectDependencyNode): string {
  return path.resolve(node.targetDir, node.dependency.libName);
}

function dependencyNodeKey(node: ProjectDependencyNode): string {
  return JSON.stringify([
    dependencyTargetPath(node),
    path.resolve(node.configPath),
    node.scope ?? '',
    node.dependency.commit,
  ]);
}

/**
 * Store 内容由库名和提交共同复用；项目位置不同仍必须使用相同下载内容配置。
 * 完整图和 link 分步解析共用该跟踪器，避免两条链路形成不同冲突规则。
 */
export class DependencyRequestTracker {
  private readonly requests = new Map<string, TrackedDependencyRequest>();
  private readonly targetRequests = new Map<string, ProjectDependencyNode>();
  /**
   * 事务前完整依赖图给出的各目录最终节点，作用域执行尚未处理到它们。
   * 完整图只保留每个目录按 CodePac action 顺序的最终节点，被覆盖的节点不在其中。
   */
  private readonly pendingFinalNodes = new Set<string>();

  /**
   * 用事务前解析的完整依赖图预登记各项目目录的最终节点。
   * 之后作用域执行先处理到的同目录其他版本必然排在最终节点之前，只提示覆盖、不改变最终版本。
   */
  seedAll(nodes: ProjectDependencyNode[]): DependencyDiagnostic[] {
    const diagnostics = this.registerAll(nodes);
    for (const node of nodes) this.pendingFinalNodes.add(dependencyNodeKey(node));
    return diagnostics;
  }

  register(node: ProjectDependencyNode): DependencyDiagnostic | undefined {
    const targetPath = dependencyTargetPath(node);
    const nodeKey = dependencyNodeKey(node);
    const existingTarget = this.targetRequests.get(targetPath);
    let pathOverrideDiagnostic: DependencyDiagnostic | undefined;
    if (this.pendingFinalNodes.has(nodeKey)) {
      // 作用域执行处理到完整图的最终节点；覆盖提示已在先处理的旧版本节点上给出。
      this.pendingFinalNodes.delete(nodeKey);
      this.targetRequests.set(targetPath, node);
      debug(
        `[dependency-request] 处理到预登记的最终节点: lib=${node.dependency.libName}, ` +
          `commit=${node.dependency.commit}, target=${targetPath}, config=${node.configPath}, ` +
          'action=keep-final'
      );
    } else if (
      existingTarget &&
      existingTarget.dependency.commit !== node.dependency.commit &&
      this.pendingFinalNodes.has(dependencyNodeKey(existingTarget))
    ) {
      // 最终节点尚未被处理，当前节点排在它之前，会被后续 action 覆盖。
      pathOverrideDiagnostic = this.overrideDiagnostic(node, existingTarget, targetPath);
      debug(
        `[dependency-request] 依赖将被预登记的最终节点覆盖: lib=${node.dependency.libName}, ` +
          `commit=${node.dependency.commit}, finalCommit=${existingTarget.dependency.commit}, ` +
          `target=${targetPath}, config=${node.configPath}, finalConfig=${existingTarget.configPath}, ` +
          'action=keep-final'
      );
    } else {
      if (existingTarget && existingTarget.dependency.commit !== node.dependency.commit) {
        pathOverrideDiagnostic = this.overrideDiagnostic(existingTarget, node, targetPath);
      }
      this.targetRequests.set(targetPath, node);
    }

    const storeIdentity = JSON.stringify([
      node.dependency.libName,
      node.dependency.commit,
    ]);
    const requestIdentity = dependencyRequestIdentity(
      node.dependency,
      node.effectiveVars,
      node.effectiveCodepacPlatforms,
      node.effectiveDownloadOptions
    );
    const existing = this.requests.get(storeIdentity);
    if (!existing) {
      this.requests.set(storeIdentity, { requestIdentity, node });
      return pathOverrideDiagnostic;
    }
    if (existing.requestIdentity === requestIdentity) return pathOverrideDiagnostic;

    return {
      code: 'dependency-request-conflict',
      severity: 'error',
      message:
        `同一 Store 库版本存在不同下载内容配置: ` +
        `${node.dependency.libName}@${node.dependency.commit}, ` +
        `firstConfig=${existing.node.configPath}, ` +
        `firstPath=${existing.node.linkedPath}, ` +
        `firstScope=${existing.node.scope ?? 'main'}, ` +
        `firstRequest=${existing.requestIdentity}, ` +
        `currentConfig=${node.configPath}, currentPath=${node.linkedPath}, ` +
        `currentScope=${node.scope ?? 'main'}, currentRequest=${requestIdentity}`,
      configPath: node.configPath,
      scope: node.scope,
    };
  }

  private overrideDiagnostic(
    previous: ProjectDependencyNode,
    current: ProjectDependencyNode,
    targetPath: string
  ): DependencyDiagnostic {
    return {
      code: 'dependency-path-conflict',
      severity: 'warning',
      message:
        `同一项目目录的依赖版本将被后续 action 覆盖: ` +
        `lib=${current.dependency.libName}, target=${targetPath}, ` +
        `first=${previous.dependency.libName}@${previous.dependency.commit} ` +
        `(config=${previous.configPath}, scope=${previous.scope ?? 'main'}, source=${previous.source}), ` +
        `current=${current.dependency.libName}@${current.dependency.commit} ` +
        `(config=${current.configPath}, scope=${current.scope ?? 'main'}, source=${current.source}), ` +
        `final=current, action=codepac-order-overwrite`,
      configPath: current.configPath,
      scope: current.scope,
      targetPath,
      libName: current.dependency.libName,
      previousCommit: previous.dependency.commit,
      previousConfigPath: previous.configPath,
      currentCommit: current.dependency.commit,
    };
  }

  /**
   * 查询项目目录按 CodePac action 顺序最终生效的提交。
   *
   * @param targetPath 依赖在项目中的绝对目录（targetDir 与库名拼接结果）
   * @returns 最终生效的提交；该目录从未登记时返回 undefined
   */
  getFinalCommit(targetPath: string): string | undefined {
    return this.targetRequests.get(path.resolve(targetPath))?.dependency.commit;
  }

  registerAll(nodes: ProjectDependencyNode[]): DependencyDiagnostic[] {
    return nodes
      .map((node) => this.register(node))
      .filter((item): item is DependencyDiagnostic => Boolean(item));
  }
}

function normalizedCodepacPlatforms(linkPlatforms: string[]): string[] {
  return unique(linkPlatforms.map((platform) => getBaseKeyForCodepac(platform)));
}

function resolveLinkPlatforms(
  requestedPlatforms: string[],
  dependency: ParsedDependency,
  vars: Record<string, string>
): string[] {
  return unique(
    requestedPlatforms.flatMap((platform) =>
      getRequestedPlatformTargets(platform, dependency.sparse, vars)
    )
  ).sort();
}

function linkPlatformsFromCodepacPlatforms(codepacPlatforms: string[]): string[] {
  return unique(
    codepacPlatforms.flatMap((platform) =>
      getRequestedPlatformTargets(platform, undefined)
    )
  ).sort();
}

function diagnosticFromConfigError(
  error: unknown,
  configPath: string,
  scope: string | undefined,
  severity: DependencyDiagnostic['severity']
): DependencyDiagnostic {
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: message.includes('格式错误') ? 'config-invalid' : 'config-unreadable',
    severity,
    message,
    configPath,
    scope,
  };
}

function logDiagnostic(stage: string, diagnostic: DependencyDiagnostic): void {
  debug(
    `[dependency-graph] 诊断: stage=${stage}, code=${diagnostic.code}, ` +
      `severity=${diagnostic.severity}, config=${diagnostic.configPath ?? 'unknown'}, ` +
      `scope=${diagnostic.scope ?? 'main'}, action=${diagnostic.actionName ?? 'unnamed'}, ` +
      `message=${diagnostic.message}`
  );
}

function nodeIdentity(node: ProjectDependencyNode): string {
  return JSON.stringify([
    node.dependency.libName,
    node.dependency.commit,
    path.resolve(node.targetDir),
    node.scope ?? null,
  ]);
}

function appendNode(
  target: Map<string, ProjectDependencyNode>,
  requests: DependencyRequestTracker,
  node: ProjectDependencyNode,
  diagnostics: DependencyDiagnostic[]
): void {
  const conflict = requests.register(node);
  if (
    conflict &&
    !diagnostics.some((item) =>
      item.code === conflict.code && item.message === conflict.message
    )
  ) {
    diagnostics.push(conflict);
    logDiagnostic(
      conflict.code === 'dependency-path-conflict'
        ? 'dependency-path-conflict'
        : 'store-request-conflict',
      conflict
    );
  }

  if (conflict?.code === 'dependency-path-conflict' && conflict.severity === 'warning') {
    const targetPath = dependencyTargetPath(node);
    for (const [identity, existing] of target.entries()) {
      if (
        dependencyTargetPath(existing) === targetPath &&
        existing.dependency.commit !== node.dependency.commit
      ) {
        target.delete(identity);
      }
    }
    debug(
      `[dependency-graph] 依赖版本按 action 顺序覆盖: target=${targetPath}, ` +
        `final=${node.dependency.libName}@${node.dependency.commit}, ` +
        `config=${node.configPath}`
    );
  }

  const identity = nodeIdentity(node);
  const existing = target.get(identity);
  if (!existing) {
    target.set(identity, node);
    return;
  }

  const existingRequest = dependencyRequestIdentity(
    existing.dependency,
    existing.effectiveVars,
    existing.effectiveCodepacPlatforms,
    existing.effectiveDownloadOptions
  );
  const nextRequest = dependencyRequestIdentity(
    node.dependency,
    node.effectiveVars,
    node.effectiveCodepacPlatforms,
    node.effectiveDownloadOptions
  );
  if (existingRequest !== nextRequest) {
    target.set(identity, {
      ...existing,
      effectiveCodepacPlatforms: unique([
        ...existing.effectiveCodepacPlatforms,
        ...node.effectiveCodepacPlatforms,
      ]),
      effectiveLinkPlatforms: unique([
        ...existing.effectiveLinkPlatforms,
        ...node.effectiveLinkPlatforms,
      ]).sort(),
      effectiveDownloadOptions: {
        fullGit: (existing.effectiveDownloadOptions?.fullGit ?? false) || (node.effectiveDownloadOptions?.fullGit ?? false),
        unshallow: (existing.effectiveDownloadOptions?.unshallow ?? false) || (node.effectiveDownloadOptions?.unshallow ?? false),
        disableSparse: (existing.effectiveDownloadOptions?.disableSparse ?? false) || (node.effectiveDownloadOptions?.disableSparse ?? false),
      },
    });
    return;
  }

  target.set(identity, {
    ...node,
    effectiveCodepacPlatforms: unique([
      ...existing.effectiveCodepacPlatforms,
      ...node.effectiveCodepacPlatforms,
    ]),
    effectiveLinkPlatforms: unique([
      ...existing.effectiveLinkPlatforms,
      ...node.effectiveLinkPlatforms,
    ]).sort(),
    effectiveDownloadOptions: {
      fullGit: (existing.effectiveDownloadOptions?.fullGit ?? false) || (node.effectiveDownloadOptions?.fullGit ?? false),
      unshallow: (existing.effectiveDownloadOptions?.unshallow ?? false) || (node.effectiveDownloadOptions?.unshallow ?? false),
      disableSparse: (existing.effectiveDownloadOptions?.disableSparse ?? false) || (node.effectiveDownloadOptions?.disableSparse ?? false),
    },
  });
}

/**
 * CodePac 在递归 action 中使用父命令的 installRepos 对子命令文本做筛选。
 * 这里保持相同的选择边界，避免父 action 只选择一个库时误执行其它库的子 action。
 */
function isNestedActionSelected(action: ActionConfig, libraries: string[]): boolean {
  if (libraries.length === 0) return true;
  return libraries.some((library) => action.command.includes(library));
}

function createNode(params: {
  projectRoot: string;
  dependency: ParsedDependency;
  source: DependencySource;
  configPath: string;
  targetDir: string;
  scope?: string;
  codepacPlatforms: string[];
  linkPlatforms: string[];
  vars: Record<string, string>;
  downloadOptions?: Partial<ActionDownloadOptions>;
}): ProjectDependencyNode {
  const localPath = path.join(params.targetDir, params.dependency.libName);
  return {
    dependency: params.dependency,
    source: params.source,
    configPath: params.configPath,
    targetDir: params.targetDir,
    linkedPath: path.relative(params.projectRoot, localPath),
    scope: params.scope,
    effectiveCodepacPlatforms: unique(params.codepacPlatforms),
    effectiveLinkPlatforms: resolveLinkPlatforms(
      params.linkPlatforms,
      params.dependency,
      params.vars
    ),
    effectiveVars: structuredClone(params.vars),
    effectiveDownloadOptions: {
      fullGit: params.downloadOptions?.fullGit ?? false,
      unshallow: params.downloadOptions?.unshallow ?? false,
      disableSparse: params.downloadOptions?.disableSparse ?? false,
    },
  };
}

/**
 * 解析一个主配置及其已选可选配置。该接口不展开 action，供 link 在父依赖
 * 就绪后继续分步解析，也作为完整项目遍历的共同入口。
 */
async function resolveDependencyScopeInternal(
  input: ResolveDependencyScopeInput
): Promise<DependencyScopeResult> {
  const codepacPlatforms = input.codepacPlatforms ?? normalizedCodepacPlatforms(input.linkPlatforms);
  const parsedConfigs: ParsedScopeConfig[] = [];
  const diagnostics: DependencyDiagnostic[] = [];
  const source = input.source ?? 'direct';

  debug(
    `[dependency-graph] 范围解析开始: project=${input.projectRoot}, config=${input.configPath}, ` +
      `scope=${input.scope ?? 'main'}, linkPlatforms=${input.linkPlatforms.join(',') || 'all'}, ` +
      `codepacPlatforms=${codepacPlatforms.join(',') || 'all'}, ` +
      `optional=${input.optionalConfigs?.map((item) => item.name).join(',') || 'none'}`
  );

  try {
    parsedConfigs.push({
      info: null,
      path: input.configPath,
      config: await parseCodepacDep(input.configPath),
    });
  } catch (error) {
    const diagnostic = diagnosticFromConfigError(
      error,
      input.configPath,
      input.scope,
      'error'
    );
    diagnostics.push(diagnostic);
    logDiagnostic('scope-main-config', diagnostic);
    debug(
      `[dependency-graph] 范围解析失败: project=${input.projectRoot}, config=${input.configPath}, ` +
        `scope=${input.scope ?? 'main'}, diagnostics=${diagnostics.length}, nodes=0`
    );
    return { nodes: [], actions: [], vars: {}, configPaths: [input.configPath], diagnostics };
  }

  for (const optional of input.optionalConfigs ?? []) {
    try {
      parsedConfigs.push({
        info: optional,
        path: optional.path,
        config: await parseCodepacDep(optional.path),
      });
    } catch (error) {
      const diagnostic = diagnosticFromConfigError(
        error,
        optional.path,
        input.scope,
        'error'
      );
      diagnostics.push(diagnostic);
      logDiagnostic('scope-optional-config', diagnostic);
    }
  }

  const vars = Object.assign(
    {},
    ...parsedConfigs.map((item) => item.config.vars ?? {})
  ) as Record<string, string>;
  const dependencies = new Map<
    string,
    { dependency: ParsedDependency; configPath: string; source: DependencySource }
  >();
  const actions: DependencyScopeAction[] = [];

  for (const parsed of parsedConfigs) {
    const parsedSource: DependencySource = parsed.info ? 'optional' : source;
    for (const dependency of extractDependencies(parsed.config, {
      platforms: codepacPlatforms,
      configPath: parsed.path,
    })) {
      const previous = dependencies.get(dependency.libName);
      if (previous && previous.dependency.commit !== dependency.commit) {
        debug(
          `[dependency-graph] 可选配置覆盖依赖: lib=${dependency.libName}, ` +
            `previous=${previous.dependency.commit}, next=${dependency.commit}, config=${parsed.path}`
        );
      }
      dependencies.set(dependency.libName, {
        dependency,
        configPath: parsed.path,
        source: parsedSource,
      });
    }
    for (const action of extractActions(parsed.config, {
      platforms: codepacPlatforms,
      configPath: parsed.path,
    })) {
      actions.push({
        action,
        parentConfigPath: parsed.path,
        parentTargetDir: path.dirname(parsed.path),
        source: parsedSource,
        scope: input.scope,
      });
    }
  }

  const nodes = [...dependencies.values()].map((item) =>
    createNode({
      projectRoot: input.projectRoot,
      dependency: item.dependency,
      source: item.source,
      configPath: item.configPath,
      targetDir: path.dirname(input.configPath),
      scope: input.scope,
      codepacPlatforms,
      linkPlatforms: input.linkPlatforms,
      vars,
      downloadOptions: {},
    })
  );
  debug(
    `[dependency-graph] 范围解析完成: project=${input.projectRoot}, config=${input.configPath}, ` +
      `scope=${input.scope ?? 'main'}, nodes=${nodes.length}, actions=${actions.length}, ` +
      `diagnostics=${diagnostics.length}`
  );
  return {
    nodes,
    actions,
    vars,
    configPaths: parsedConfigs.map((item) => item.path),
    diagnostics,
  };
}

/** 解析前后通知记录器，使缓存只保存与同一文件状态对应的解析结果。 */
export async function resolveDependencyScope(
  input: ResolveDependencyScopeInput,
  recorder?: DependencyResolutionRecorder
): Promise<DependencyScopeResult> {
  const observation = await recorder?.beginScope?.(input, [
    input.configPath,
    ...(input.optionalConfigs ?? []).map((item) => item.path),
  ]);
  const result = await resolveDependencyScopeInternal(input);
  await recorder?.recordScope(input, result, observation);
  return result;
}

function actionVisitKey(
  plan: ActionExecutionPlan,
  effectiveLinkPlatforms: string[]
): string {
  return JSON.stringify([
    path.resolve(plan.nestedConfigPath),
    path.resolve(plan.nestedTargetDir),
    [...plan.effectiveCodepacPlatforms].sort(),
    [...effectiveLinkPlatforms].sort(),
    [...plan.libraries].sort(),
    plan.effectiveDownloadOptions,
  ]);
}

/** 展开一个 action，并返回下一层 action；文件写入和依赖处理仍由调用方负责。 */
async function resolveDependencyActionInternal(
  input: ResolveDependencyActionInput,
  recorder?: DependencyResolutionRecorder,
  recording?: { observation?: unknown }
): Promise<DependencyActionResult> {
  const { candidate } = input;
  const emptyResult = (
    status: DependencyActionResult['status'],
    diagnostics: DependencyDiagnostic[],
    plan?: ActionExecutionPlan,
    ancestry: Set<string> = new Set(input.ancestry)
  ): DependencyActionResult => ({
    status,
    plan,
    nodes: [],
    actions: [],
    vars: { ...(input.inheritedVars ?? {}) },
    effectiveLinkPlatforms: [...input.inheritedLinkPlatforms],
    ancestry,
    diagnostics,
  });

  if (candidate.action.name && input.skipActionNames?.has(candidate.action.name)) {
    debug(
      `[dependency-graph] action 跳过: name=${candidate.action.name}, reason=skip-action, ` +
        `config=${candidate.parentConfigPath}, scope=${candidate.scope ?? 'main'}`
    );
    return emptyResult('skipped', []);
  }

  let plan: ActionExecutionPlan;
  try {
    plan = buildActionExecutionPlan(candidate.action, {
      parentConfigPath: candidate.parentConfigPath,
      parentTargetDir: candidate.parentTargetDir,
    inheritedCodepacPlatforms: input.inheritedCodepacPlatforms,
      inheritedDownloadOptions: input.inheritedDownloadOptions,
    });
  } catch (error) {
    const diagnostics: DependencyDiagnostic[] = [{
      code: 'action-invalid',
      severity: 'error',
      message: error instanceof Error ? error.message : String(error),
      configPath: candidate.parentConfigPath,
      actionName: candidate.action.name,
      scope: candidate.scope,
    }];
    debug(
      `[dependency-graph] action 解析失败: name=${candidate.action.name ?? 'unnamed'}, ` +
        `config=${candidate.parentConfigPath}, target=${candidate.parentTargetDir}, ` +
        `reason=${diagnostics[0].message}`
    );
    return emptyResult('diagnostic', diagnostics);
  }

  if (recording) {
    recording.observation = await recorder?.beginAction?.(input, [plan.nestedConfigPath]);
  }

  const effectiveLinkPlatforms = plan.parsed.hasExplicitPlatform
    ? linkPlatformsFromCodepacPlatforms(plan.effectiveCodepacPlatforms)
    : unique(input.inheritedLinkPlatforms).sort();

  const visitKey = actionVisitKey(plan, effectiveLinkPlatforms);
  const ancestry = new Set(input.ancestry);
  if (ancestry.has(visitKey)) {
    const diagnostics: DependencyDiagnostic[] = [{
      code: 'action-cycle',
      severity: 'error',
      message:
        `检测到循环嵌套 action: config=${plan.nestedConfigPath}, ` +
        `target=${plan.nestedTargetDir}`,
      configPath: plan.nestedConfigPath,
      actionName: plan.actionName,
      scope: candidate.scope,
    }];
    debug(
      `[dependency-graph] action 循环终止: name=${plan.actionName ?? 'unnamed'}, ` +
        `config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}, ` +
        `codepacPlatforms=${plan.effectiveCodepacPlatforms.join(',') || 'all'}, ` +
        `linkPlatforms=${effectiveLinkPlatforms.join(',') || 'all'}, ` +
        `libraries=${plan.libraries.join(',') || 'all'}`
    );
    return {
      ...emptyResult('diagnostic', diagnostics, plan, ancestry),
      effectiveLinkPlatforms,
    };
  }
  ancestry.add(visitKey);

  try {
    await fs.access(plan.nestedConfigPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const diagnostics: DependencyDiagnostic[] = [{
      code: code === 'ENOENT' ? 'action-config-missing' : 'config-unreadable',
      severity: 'error',
      message:
        code === 'ENOENT'
          ? `嵌套 action 配置不存在: ${plan.nestedConfigPath}`
          : `嵌套 action 配置无法访问: ${plan.nestedConfigPath}: ${(error as Error).message}`,
      configPath: plan.nestedConfigPath,
      actionName: plan.actionName,
      scope: candidate.scope,
    }];
    debug(
      `[dependency-graph] action 配置访问失败: name=${plan.actionName ?? 'unnamed'}, ` +
        `config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}, ` +
        `reason=${diagnostics[0].message}`
    );
    return {
      ...emptyResult('diagnostic', diagnostics, plan, ancestry),
      effectiveLinkPlatforms,
    };
  }

  let nested;
  try {
    nested = await extractNestedDependencies(plan.nestedConfigPath, plan.libraries, {
      platforms: plan.effectiveCodepacPlatforms,
      configPath: plan.nestedConfigPath,
    });
  } catch (error) {
    const diagnostics = [
      diagnosticFromConfigError(error, plan.nestedConfigPath, candidate.scope, 'error'),
    ];
    debug(
      `[dependency-graph] action 配置解析失败: name=${plan.actionName ?? 'unnamed'}, ` +
        `config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}, ` +
        `reason=${diagnostics[0].message}`
    );
    return {
      ...emptyResult('diagnostic', diagnostics, plan, ancestry),
      effectiveLinkPlatforms,
    };
  }

  // CodePac 为每个嵌套 action 启动独立进程；子配置只使用自己的 vars。
  // 父变量只用于父配置 action 命令在 extractActions 阶段的插值，不进入子配置作用域。
  const vars = { ...(nested.vars ?? {}) };
  const nodes = nested.dependencies.map((dependency) =>
    createNode({
      projectRoot: input.projectRoot,
      dependency,
      source: 'nested',
      configPath: plan.nestedConfigPath,
      targetDir: plan.nestedTargetDir,
      scope: candidate.scope,
      codepacPlatforms: plan.effectiveCodepacPlatforms,
      linkPlatforms: effectiveLinkPlatforms,
      vars,
      downloadOptions: plan.effectiveDownloadOptions,
    })
  );
  const selectedActions = plan.parsed.disableAction
    ? []
    : nested.nestedActions.filter((action) => {
        const selected =
          input.nestedActionSelection === 'all' ||
          isNestedActionSelected(action, plan.libraries);
        if (!selected) {
          debug(
            `[dependency-graph] 嵌套 action 跳过: parentConfig=${plan.nestedConfigPath}, ` +
              `parentAction=${plan.actionName ?? 'unnamed'}, parentLibraries=${plan.libraries.join(',')}, ` +
              `childCommand=${action.command}, reason=parent-install-selection`
          );
        }
        return selected;
      });
  const actions = selectedActions.map((action) => ({
    action,
    parentConfigPath: plan.nestedConfigPath,
    // 递归 action 的下一层 configdir 与 targetdir 都沿用当前 action 的目标目录，
    // 与 CodePac 的 ActionTask 传入子进程的工作目录保持一致。
    parentTargetDir: plan.nestedTargetDir,
    source: 'nested' as const,
    scope: candidate.scope,
  }));

  debug(
    `[dependency-graph] action 展开完成: name=${plan.actionName ?? 'unnamed'}, ` +
      `config=${plan.nestedConfigPath}, target=${plan.nestedTargetDir}, ` +
      `codepacPlatforms=${plan.effectiveCodepacPlatforms.join(',') || 'all'}, ` +
      `linkPlatforms=${effectiveLinkPlatforms.join(',') || 'all'}, ` +
      `nodes=${nodes.length}, actions=${actions.length}, nestedActions=${nested.nestedActions.length}, ` +
      `disableAction=${plan.parsed.disableAction}`
  );
  return {
    status: 'resolved',
    plan,
    nodes,
    actions,
    vars,
    effectiveLinkPlatforms,
    ancestry,
    diagnostics: [],
  };
}

/** action 的业务解析保持唯一入口；记录器只观察解析边界，不参与继承或筛选规则。 */
export async function resolveDependencyAction(
  input: ResolveDependencyActionInput,
  recorder?: DependencyResolutionRecorder
): Promise<DependencyActionResult> {
  const recording: { observation?: unknown } = {};
  const result = await resolveDependencyActionInternal(input, recorder, recording);
  await recorder?.recordAction(input, result, recording.observation);
  return result;
}

async function resolveOptionalConfigSelection(
  configPath: string,
  names: string[],
  scope: string | undefined
): Promise<{ configs: OptionalConfigInfo[]; diagnostics: DependencyDiagnostic[] }> {
  if (names.length === 0) return { configs: [], diagnostics: [] };
  const discovery = await findAllCodepacConfigs(path.dirname(configPath));
  const configs: OptionalConfigInfo[] = [];
  const diagnostics: DependencyDiagnostic[] = [];
  for (const name of names) {
    const config = discovery?.optionalConfigs.find((item) => item.name === name);
    if (config) {
      configs.push(config);
      continue;
    }
    const diagnostic: DependencyDiagnostic = {
      code: 'selected-config-missing',
      severity: 'error',
      message: `已选择的可选配置不存在: ${name}`,
      configPath,
      scope,
    };
    diagnostics.push(diagnostic);
    logDiagnostic('optional-selection', diagnostic);
  }
  return { configs, diagnostics };
}

async function expandActions(params: {
  projectRoot: string;
  actions: DependencyScopeAction[];
  codepacPlatforms: string[];
  linkPlatforms: string[];
  vars: Record<string, string>;
  downloadOptions?: Partial<ActionDownloadOptions>;
  skipActionNames: ReadonlySet<string>;
  nestedActionSelection: 'codepac' | 'all';
  ancestry?: ReadonlySet<string>;
  nodes: Map<string, ProjectDependencyNode>;
  requests: DependencyRequestTracker;
  diagnostics: DependencyDiagnostic[];
  recorder?: DependencyResolutionRecorder;
}): Promise<void> {
  for (const candidate of params.actions) {
    const request: ResolveDependencyActionInput = {
      projectRoot: params.projectRoot,
      candidate,
      inheritedCodepacPlatforms: params.codepacPlatforms,
      inheritedLinkPlatforms: params.linkPlatforms,
      inheritedVars: params.vars,
      inheritedDownloadOptions: params.downloadOptions,
      ancestry: params.ancestry,
      skipActionNames: params.skipActionNames,
      nestedActionSelection: params.nestedActionSelection,
    };
    const result = await resolveDependencyAction(request, params.recorder);
    params.diagnostics.push(...result.diagnostics);
    for (const node of result.nodes) {
      appendNode(params.nodes, params.requests, node, params.diagnostics);
    }
    if (result.status !== 'resolved' || !result.plan) continue;
    if (result.nodes.length === 0) {
      debug(
        `[dependency-graph] action 后代跳过: name=${result.plan.actionName ?? 'unnamed'}, ` +
          `config=${result.plan.nestedConfigPath}, ` +
          `scope=${candidate.scope ?? 'main'}, reason=no-selected-parent-dependencies`
      );
      continue;
    }
    if (result.actions.length === 0) continue;
    await expandActions({
      ...params,
      actions: result.actions,
      codepacPlatforms: result.plan.effectiveCodepacPlatforms,
      linkPlatforms: result.effectiveLinkPlatforms,
      vars: result.vars,
      downloadOptions: result.plan.effectiveDownloadOptions,
      ancestry: result.ancestry,
    });
  }
}

/** 解析当前磁盘上可访问的完整声明依赖图。 */
export async function resolveProjectDependencyGraph(
  input: ResolveProjectGraphInput
): Promise<ProjectDependencyGraph> {
  const projectRoot = path.resolve(input.projectRoot);
  const linkPlatforms = unique(input.platforms);
  const codepacPlatforms = normalizedCodepacPlatforms(linkPlatforms);
  const diagnostics: DependencyDiagnostic[] = [];
  const nodes = new Map<string, ProjectDependencyNode>();
  const requests = new DependencyRequestTracker();
  const skipActionNames = new Set(input.selection.skipActionNames ?? []);

  debug(
    `[dependency-graph] 项目解析开始: project=${projectRoot}, config=${input.configPath}, ` +
      `platforms=${linkPlatforms.join(',') || 'all'}, optional=${input.selection.optionalConfigs.join(',') || 'none'}, ` +
      `submodules=${input.selection.submodules === 'all' ? 'all' : input.selection.submodules.map((item) => item.relativePath).join(',') || 'none'}, ` +
      `skipActions=${[...skipActionNames].join(',') || 'none'}`
  );

  const mainOptional = await resolveOptionalConfigSelection(
    input.configPath,
    input.selection.optionalConfigs,
    undefined
  );
  diagnostics.push(...mainOptional.diagnostics);
  const mainScopeRequest: ResolveDependencyScopeInput = {
    projectRoot,
    configPath: input.configPath,
    optionalConfigs: mainOptional.configs,
    linkPlatforms,
    codepacPlatforms,
  };
  const mainScope = await resolveDependencyScope(mainScopeRequest, input.recorder);
  diagnostics.push(...mainScope.diagnostics);
  for (const node of mainScope.nodes) appendNode(nodes, requests, node, diagnostics);
  await expandActions({
    projectRoot,
    actions: mainScope.actions,
    codepacPlatforms,
    linkPlatforms,
    vars: mainScope.vars,
    skipActionNames,
    nestedActionSelection: input.selection.nestedActionSelection ?? 'all',
    nodes,
    requests,
    diagnostics,
    recorder: input.recorder,
  });

  const discoveredSubmodules = await findSubmoduleConfigs(projectRoot, '', 0, codepacPlatforms);
  const selectedSubmodules =
    input.selection.submodules === 'all'
      ? discoveredSubmodules.map((submodule) => ({
          relativePath: submodule.relativePath,
          optionalConfigs: [] as string[],
        }))
      : input.selection.submodules;

  for (const selection of selectedSubmodules) {
    const submodule = discoveredSubmodules.find(
      (item) => item.relativePath === selection.relativePath
    );
    if (!submodule) {
      const diagnostic: DependencyDiagnostic = {
        code: 'selected-submodule-missing',
        severity: 'error',
        message: `已选择的子模块配置不存在: ${selection.relativePath}`,
        scope: selection.relativePath,
      };
      diagnostics.push(diagnostic);
      logDiagnostic('submodule-selection', diagnostic);
      continue;
    }
    const optional = await resolveOptionalConfigSelection(
      submodule.configPath,
      selection.optionalConfigs,
      selection.relativePath
    );
    diagnostics.push(...optional.diagnostics);
    const scopeRequest: ResolveDependencyScopeInput = {
      projectRoot,
      configPath: submodule.configPath,
      optionalConfigs: optional.configs,
      linkPlatforms,
      codepacPlatforms,
      scope: selection.relativePath,
      source: 'submodule',
    };
    const scope = await resolveDependencyScope(scopeRequest, input.recorder);
    diagnostics.push(...scope.diagnostics);
    for (const node of scope.nodes) appendNode(nodes, requests, node, diagnostics);
    await expandActions({
      projectRoot,
      actions: scope.actions,
      codepacPlatforms,
      linkPlatforms,
      vars: scope.vars,
      skipActionNames,
      nestedActionSelection: input.selection.nestedActionSelection ?? 'all',
      nodes,
      requests,
      diagnostics,
      recorder: input.recorder,
    });
  }

  const result: ProjectDependencyGraph = {
    projectRoot,
    nodes: [...nodes.values()],
    diagnostics,
    submodules: discoveredSubmodules.map((submodule) => ({
      name: submodule.name,
      relativePath: submodule.relativePath,
      depCount: submodule.depCount,
    })),
  };
  debug(
    `[dependency-graph] 项目解析完成: project=${projectRoot}, nodes=${result.nodes.length}, ` +
      `submodules=${result.submodules.length}, diagnostics=${diagnostics.length}, ` +
      `errors=${diagnostics.filter((item) => item.severity === 'error').length}`
  );
  return result;
}

export function hasGraphErrors(graph: Pick<ProjectDependencyGraph, 'diagnostics'>): boolean {
  return graph.diagnostics.some((diagnostic) => diagnostic.severity === 'error');
}
