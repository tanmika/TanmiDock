import type {
  DependencyActionResult,
  DependencyDiagnostic,
  DependencyScopeAction,
  ProjectDependencyNode,
} from '../project-dependency-graph.js';
import type {
  DependencyRef,
  ImplicitStoreReference,
  ParsedDependency,
} from '../../types/index.js';

export interface LinkProjectPlan {
  projectRoot: string;
  nodes: ProjectDependencyNode[];
  diagnostics: DependencyDiagnostic[];
  requestConflicts: DependencyDiagnostic[];
  deferredDiagnostics: DependencyDiagnostic[];
}

export interface LinkScopePlan {
  nodes: ProjectDependencyNode[];
  dependencies: ParsedDependency[];
  actions: DependencyScopeAction[];
  vars: Record<string, string>;
  configPaths: string[];
  diagnostics: DependencyDiagnostic[];
  errors: DependencyDiagnostic[];
}

export type LinkActionPlan = DependencyActionResult;

export interface LinkScopeStatistics {
  linked: number;
  relink: number;
  replace: number;
  absorb: number;
  missing: number;
  linkNew: number;
}

export interface LinkScopeCompletedResult {
  status: 'completed';
  linkedDeps: DependencyRef[];
  nestedLinkedDeps: DependencyRef[];
  implicitStoreReferences: ImplicitStoreReference[];
  downloadedLibs: string[];
  savedBytes: number;
  finalLinkPlatforms: string[];
  stats: LinkScopeStatistics;
}

export interface LinkScopeCancelledResult {
  status: 'cancelled';
  scopeName: string;
  stage: 'extra-platform-selection';
  reason: 'user-cancelled';
}

export type LinkScopeExecutionResult =
  | LinkScopeCompletedResult
  | LinkScopeCancelledResult;

/** 历史项目登记对应的链接已经消失或指向其他 Store 版本，可以安全移除旧引用。 */
export class StaleLinkedDependencyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StaleLinkedDependencyError';
  }
}
