import fs from 'fs/promises';
import path from 'path';
import { debug } from '../../utils/logger.js';
import {
  resolveDependencyAction,
  resolveDependencyScope,
  resolveProjectDependencyGraph,
  type DependencyActionResult,
  type DependencyResolutionRecorder,
  type DependencyScopeResult,
  type ResolveDependencyActionInput,
  type ResolveDependencyScopeInput,
  type ResolveProjectGraphInput,
} from '../project-dependency-graph.js';
import type {
  LinkActionPlan,
  LinkProjectPlan,
  LinkScopePlan,
} from './types.js';

interface FileRevision {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

interface CachedResolution<T> {
  result: T;
  revisions: FileRevision[];
  source: 'initial' | 'runtime';
}

type RevisionState = 'current' | 'changed' | 'unreadable';

function stableJson(value: unknown): string {
  if (value instanceof Set) return stableJson([...value].sort());
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function scopeRequestKey(request: ResolveDependencyScopeInput): string {
  return stableJson({
    projectRoot: path.resolve(request.projectRoot),
    configPath: path.resolve(request.configPath),
    optionalConfigs: (request.optionalConfigs ?? []).map((item) => ({
      name: item.name,
      path: path.resolve(item.path),
    })),
    linkPlatforms: [...request.linkPlatforms],
    codepacPlatforms: [...(request.codepacPlatforms ?? [])],
    scope: request.scope ?? null,
    source: request.source ?? 'direct',
  });
}

function actionRequestKey(request: ResolveDependencyActionInput): string {
  return stableJson({
    projectRoot: path.resolve(request.projectRoot),
    candidate: request.candidate,
    inheritedCodepacPlatforms: [...request.inheritedCodepacPlatforms],
    inheritedLinkPlatforms: [...request.inheritedLinkPlatforms],
    inheritedVars: request.inheritedVars ?? {},
    inheritedDownloadOptions: request.inheritedDownloadOptions ?? {},
    ancestry: [...(request.ancestry ?? [])].sort(),
    skipActionNames: [...(request.skipActionNames ?? [])].sort(),
    nestedActionSelection: request.nestedActionSelection ?? 'codepac',
  });
}

function toScopePlan(scope: DependencyScopeResult): LinkScopePlan {
  const errors = scope.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
  return {
    nodes: scope.nodes,
    dependencies: scope.nodes.map((node) => node.dependency),
    actions: scope.actions,
    vars: scope.vars,
    configPaths: scope.configPaths,
    diagnostics: scope.diagnostics,
    errors,
  };
}

/**
 * link 计划服务只解释依赖声明，不读取 Registry，也不修改 Store 或项目目录。
 * 完整项目预检和运行中 action 展开继续复用同一份依赖图规则。
 */
export class LinkPlanningService {
  private nestedActionSelection: 'codepac' | 'all' = 'codepac';

  private readonly scopePlans = new Map<
    string,
    CachedResolution<DependencyScopeResult>
  >();
  private readonly actionPlans = new Map<
    string,
    CachedResolution<DependencyActionResult>
  >();

  async prepare(request: ResolveProjectGraphInput): Promise<LinkProjectPlan> {
    this.scopePlans.clear();
    this.actionPlans.clear();
    debug(
      `[link-plan] 项目计划开始: project=${request.projectRoot}, config=${request.configPath}, ` +
      `platforms=${request.platforms.join(',')}, ` +
      `optional=${request.selection.optionalConfigs.join(',') || 'none'}`
    );
    const allActionsGraph = await resolveProjectDependencyGraph({
      ...request,
      selection: {
        ...request.selection,
        nestedActionSelection: 'all',
      },
      recorder: this.createRecorder('initial'),
    });
    let graph = allActionsGraph;
    this.nestedActionSelection = 'all';
    if (allActionsGraph.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === 'dependency-path-conflict' &&
        diagnostic.severity === 'error'
    )) {
      const codepacGraph = await resolveProjectDependencyGraph({
        ...request,
        selection: {
          ...request.selection,
          nestedActionSelection: 'codepac',
        },
        recorder: this.createRecorder('initial'),
      });
      graph = codepacGraph;
      this.nestedActionSelection = 'codepac';
      debug(
        `[link-plan] 嵌套 action 选择回退: project=${request.projectRoot}, ` +
          `allNodes=${allActionsGraph.nodes.length}, allDiagnostics=${allActionsGraph.diagnostics.length}, ` +
          `codepacNodes=${codepacGraph.nodes.length}, codepacDiagnostics=${codepacGraph.diagnostics.length}, ` +
          `reason=dependency-path-conflict`
      );
    }
    const requestConflicts = graph.diagnostics.filter(
      (diagnostic) =>
        diagnostic.severity === 'error' &&
        (diagnostic.code === 'dependency-request-conflict' ||
          diagnostic.code === 'dependency-path-conflict')
    );
    const deferredDiagnostics = graph.diagnostics.filter(
      (diagnostic) => !requestConflicts.includes(diagnostic)
    );
    const plan = {
      ...graph,
      requestConflicts,
      deferredDiagnostics,
    };
    debug(
      `[link-plan] 项目计划完成: project=${plan.projectRoot}, nodes=${plan.nodes.length}, ` +
      `diagnostics=${plan.diagnostics.length}, requestConflicts=${requestConflicts.length}, ` +
      `deferred=${deferredDiagnostics.length}, ` +
      `output=${requestConflicts.length > 0 ? 'blocked' : 'ready'}`
    );
    return plan;
  }

  async prepareScope(request: ResolveDependencyScopeInput): Promise<LinkScopePlan> {
    debug(
      `[link-plan] 范围计划开始: project=${request.projectRoot}, ` +
      `scope=${request.scope ?? 'main'}, config=${request.configPath}, ` +
      `platforms=${request.linkPlatforms.join(',')}`
    );
    const key = scopeRequestKey(request);
    const cached = this.scopePlans.get(key);
    const revisionState: RevisionState = cached
      ? await this.revisionsAreCurrent(cached.revisions, 'scope')
      : 'changed';
    const cacheValid = revisionState === 'current';
    let scope: DependencyScopeResult;
    let planSource: 'initial' | 'runtime';
    if (cached && cacheValid) {
      scope = structuredClone(cached.result);
      planSource = cached.source;
    } else {
      if (cached) this.scopePlans.delete(key);
      scope = await resolveDependencyScope(request, this.createRecorder('runtime'));
      planSource = 'runtime';
    }
    const plan = toScopePlan(scope);
    debug(
      `[link-plan] 范围计划完成: project=${request.projectRoot}, ` +
      `scope=${request.scope ?? 'main'}, dependencies=${plan.dependencies.length}, ` +
      `actions=${plan.actions.length}, diagnostics=${plan.diagnostics.length}, ` +
      `errors=${plan.errors.length}, planSource=${planSource}, ` +
      `reason=${cached
        ? cacheValid
          ? 'cache-hit'
          : revisionState === 'unreadable'
            ? 'revision-read-failed'
            : 'source-changed'
        : 'cache-miss'}, ` +
      `output=${plan.errors.length > 0 ? 'blocked' : 'ready'}`
    );
    return plan;
  }

  async expandAction(request: ResolveDependencyActionInput): Promise<LinkActionPlan> {
    const actionName = request.candidate.action.name ?? 'unnamed';
    debug(
      `[link-plan] action 展开开始: project=${request.projectRoot}, ` +
      `scope=${request.candidate.scope ?? 'main'}, action=${actionName}, ` +
      `parentConfig=${request.candidate.parentConfigPath}, ` +
      `inheritedPlatforms=${request.inheritedLinkPlatforms.join(',')}`
    );
    const effectiveRequest = {
      ...request,
      nestedActionSelection: request.nestedActionSelection ?? this.nestedActionSelection,
    };
    const key = actionRequestKey(effectiveRequest);
    const cached = this.actionPlans.get(key);
    const revisionState: RevisionState = cached
      ? await this.revisionsAreCurrent(cached.revisions, 'action')
      : 'changed';
    const cacheValid = revisionState === 'current';
    let result: DependencyActionResult;
    let planSource: 'initial' | 'runtime';
    if (cached && cacheValid) {
      result = structuredClone(cached.result);
      planSource = cached.source;
    } else {
      if (cached) this.actionPlans.delete(key);
      result = await resolveDependencyAction(effectiveRequest, this.createRecorder('runtime'));
      planSource = 'runtime';
    }
    debug(
      `[link-plan] action 展开完成: project=${request.projectRoot}, ` +
      `scope=${request.candidate.scope ?? 'main'}, action=${actionName}, ` +
      `status=${result.status}, dependencies=${result.nodes.length}, ` +
      `actions=${result.actions.length}, diagnostics=${result.diagnostics.length}, ` +
      `planSource=${planSource}, ` +
      `reason=${cached
        ? cacheValid
          ? 'cache-hit'
          : revisionState === 'unreadable'
            ? 'revision-read-failed'
            : 'source-changed'
        : 'cache-miss'}`
    );
    return result;
  }

  private createRecorder(
    source: CachedResolution<unknown>['source']
  ): DependencyResolutionRecorder {
    return {
      beginScope: async (_request, configPaths) => {
        return (await this.captureRevisions(configPaths, 'scope')) ?? null;
      },
      recordScope: async (request, result, observation) => {
        await this.recordScope(request, result, source, observation);
      },
      beginAction: async (_request, configPaths) => {
        return (await this.captureRevisions(configPaths, 'action')) ?? null;
      },
      recordAction: async (request, result, observation) => {
        await this.recordAction(request, result, source, observation);
      },
    };
  }

  private async recordScope(
    request: ResolveDependencyScopeInput,
    result: DependencyScopeResult,
    source: CachedResolution<unknown>['source'],
    observation: unknown
  ): Promise<void> {
    const key = scopeRequestKey(request);
    const before = Array.isArray(observation)
      ? observation as FileRevision[]
      : undefined;
    if (result.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) return;
    const revisions = await this.captureRevisions(result.configPaths, 'scope');
    if (!before || !revisions || !this.revisionsEqual(before, revisions, 'scope')) return;
    this.scopePlans.set(key, {
      result: structuredClone(result),
      revisions,
      source,
    });
  }

  private async recordAction(
    request: ResolveDependencyActionInput,
    result: DependencyActionResult,
    source: CachedResolution<unknown>['source'],
    observation: unknown
  ): Promise<void> {
    const key = actionRequestKey(request);
    const before = Array.isArray(observation)
      ? observation as FileRevision[]
      : undefined;
    if (result.status === 'diagnostic' || result.diagnostics.length > 0) return;
    if (result.status === 'skipped') {
      this.actionPlans.set(key, {
        result: structuredClone(result),
        revisions: [],
        source,
      });
      return;
    }
    const configPaths = result.plan && result.status === 'resolved'
      ? [result.plan.nestedConfigPath]
      : [];
    const revisions = await this.captureRevisions(configPaths, 'action');
    if (!before || !revisions || !this.revisionsEqual(before, revisions, 'action')) return;
    this.actionPlans.set(key, {
      result: structuredClone(result),
      revisions,
      source,
    });
  }

  private revisionsEqual(
    before: FileRevision[],
    after: FileRevision[],
    kind: 'scope' | 'action'
  ): boolean {
    const equal = before.length === after.length && after.every((item, index) => {
      const previous = before[index];
      return item.path === previous.path &&
        item.size === previous.size &&
        item.mtimeMs === previous.mtimeMs &&
        item.ctimeMs === previous.ctimeMs &&
        item.ino === previous.ino;
    });
    if (!equal) {
      const beforeSummary = before.map((item) =>
        `${item.path}:${item.size}:${item.mtimeMs}:${item.ctimeMs}:${item.ino}`
      ).join('|');
      const afterSummary = after.map((item) =>
        `${item.path}:${item.size}:${item.mtimeMs}:${item.ctimeMs}:${item.ino}`
      ).join('|');
      debug(
        `[link-plan] 解析期间配置发生变化，跳过计划缓存: kind=${kind}, ` +
        `before=${beforeSummary || 'none'}, after=${afterSummary || 'none'}, ` +
        'action=parse-again-at-runtime'
      );
    }
    return equal;
  }

  private async captureRevisions(
    paths: string[],
    kind: 'scope' | 'action'
  ): Promise<FileRevision[] | undefined> {
    try {
      return await Promise.all([...new Set(paths.map((item) => path.resolve(item)))].map(
        async (filePath) => {
          let stat;
          try {
            stat = await fs.stat(filePath);
          } catch (err) {
            const fileError = err as NodeJS.ErrnoException;
            debug(
              `[link-plan] 配置修订信息读取失败，跳过计划缓存: kind=${kind}, ` +
              `file=${filePath}, code=${fileError.code ?? 'unknown'}, ` +
              `message=${fileError.message}, action=parse-again-at-runtime`
            );
            throw err;
          }
          return {
            path: filePath,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            ino: stat.ino,
          };
        }
      ));
    } catch {
      return undefined;
    }
  }

  private async revisionsAreCurrent(
    revisions: FileRevision[],
    kind: 'scope' | 'action'
  ): Promise<RevisionState> {
    const current = await this.captureRevisions(
      revisions.map((item) => item.path),
      kind
    );
    if (!current) return 'unreadable';
    if (current.length !== revisions.length) return 'changed';
    return this.revisionsEqual(revisions, current, kind) ? 'current' : 'changed';
  }
}
