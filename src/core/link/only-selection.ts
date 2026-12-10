/**
 * `td link --only` 的库选择。
 *
 * 只能选择配置中直接声明的库（主项目、可选配置、submodule）；选中库目录内 action 展开的
 * 嵌套依赖随选中库一起处理。嵌套依赖不能单独选择，因为它们只能通过父库的 action 解析。
 */
import path from 'path';
import type {
  DependencyDiagnostic,
  ProjectDependencyNode,
} from '../project-dependency-graph.js';
import type { DependencyRef } from '../../types/index.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import { parseGeneralLayoutLibs } from './general-layout-policy.js';

export interface LinkOnlySelection {
  libs: ReadonlySet<string>;
  /** 选中库在项目中的路径与 scope；这些路径之外的已登记依赖原样保留。 */
  roots: Array<{ linkedPath: string; scope?: string }>;
}

/**
 * `--only` 没有处理的那部分依赖声明。
 *
 * `.cache` 中的配置快照表示"整份配置声明的依赖都已同步"，所以只处理部分库之后，
 * 要先确认这部分依赖也都已按声明链接，才能更新快照。
 */
export interface LinkOnlyRemainder {
  /** 未选中库的依赖声明（含其嵌套依赖），覆盖主项目与全部 submodule。 */
  nodes: ProjectDependencyNode[];
  /** 未选中部分的声明解析错误；存在时无法确认其余依赖已同步。 */
  diagnostics: DependencyDiagnostic[];
  /** 本次命令执行前项目已登记的依赖。 */
  registered: DependencyRef[];
}

function isInsideOrEqual(root: string, target: string): boolean {
  const relative = path.relative(path.resolve('/', root), path.resolve('/', target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** 解析并校验 --only 库名；未指定时返回 undefined 表示处理全部依赖。 */
export function resolveLinkOnlySelection(
  requested: string[] | undefined,
  nodes: ProjectDependencyNode[]
): LinkOnlySelection | undefined {
  if (requested === undefined) return undefined;
  const names = parseGeneralLayoutLibs(requested);
  const topLevel = nodes.filter((node) => node.source !== 'nested');
  const available = [...new Set(topLevel.map((node) => node.dependency.libName))].sort();
  if (names.length === 0) {
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: `--only 需要指定库名；可选库: ${available.join(', ') || '无'}`,
    });
  }
  const unknown = names.filter((name) => !available.includes(name));
  if (unknown.length > 0) {
    const details = unknown.map((name) => {
      const nested = nodes.find((node) => node.source === 'nested' && node.dependency.libName === name);
      const parent = nested
        ? topLevel.find(
            (node) => node.scope === nested.scope && isInsideOrEqual(node.linkedPath, nested.linkedPath)
          )
        : undefined;
      return parent
        ? `${name}（${parent.dependency.libName} 的嵌套依赖，请指定 ${parent.dependency.libName}）`
        : name;
    });
    throw new CommandFailure({
      exitCode: EXIT_CODES.MISUSE,
      message: `--only 指定的库不在依赖声明中: ${details.join(', ')}；可选库: ${available.join(', ') || '无'}`,
    });
  }
  const selected = new Set(names);
  return {
    libs: selected,
    roots: topLevel
      .filter((node) => selected.has(node.dependency.libName))
      .map((node) => ({ linkedPath: node.linkedPath, ...(node.scope ? { scope: node.scope } : {}) })),
  };
}

/** 已登记依赖是否位于本次选中库的目录内（含嵌套依赖）。 */
export function isWithinLinkOnlySelection(
  selection: LinkOnlySelection,
  dependency: Pick<DependencyRef, 'linkedPath' | 'scope'>
): boolean {
  return selection.roots.some(
    (root) =>
      (root.scope ?? '') === (dependency.scope ?? '') &&
      isInsideOrEqual(root.linkedPath, dependency.linkedPath)
  );
}

/** 配置文件是否位于本次选中库的目录内（即选中库自身的嵌套配置）。 */
function isConfigWithinLinkOnlySelection(
  selection: LinkOnlySelection,
  projectRoot: string,
  configPath: string | undefined,
  scope: string | undefined
): boolean {
  if (!configPath) return false;
  const relative = path.relative(projectRoot, configPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  return isWithinLinkOnlySelection(selection, { linkedPath: relative, scope });
}

/**
 * 取出 `--only` 没有处理的依赖声明。
 *
 * 选中库目录内的依赖，以及由选中库目录内的配置声明的依赖，都由本次命令处理，不在其中。
 * 嵌套配置不存在（action-config-missing）时完整 link 也只是保留现状继续，不算解析错误。
 */
export function resolveLinkOnlyRemainder(
  selection: LinkOnlySelection,
  input: {
    projectRoot: string;
    nodes: ProjectDependencyNode[];
    diagnostics: DependencyDiagnostic[];
    registered: DependencyRef[];
  }
): LinkOnlyRemainder {
  return {
    nodes: input.nodes.filter(
      (node) =>
        !isWithinLinkOnlySelection(selection, node) &&
        !isConfigWithinLinkOnlySelection(selection, input.projectRoot, node.configPath, node.scope)
    ),
    diagnostics: input.diagnostics.filter(
      (diagnostic) =>
        diagnostic.severity === 'error' &&
        diagnostic.code !== 'action-config-missing' &&
        !isConfigWithinLinkOnlySelection(
          selection,
          input.projectRoot,
          diagnostic.configPath,
          diagnostic.scope
        )
    ),
    registered: input.registered,
  };
}
