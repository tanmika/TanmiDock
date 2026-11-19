/**
 * `td link --only` 的库选择。
 *
 * 只能选择配置中直接声明的库（主项目、可选配置、submodule）；选中库目录内 action 展开的
 * 嵌套依赖随选中库一起处理。嵌套依赖不能单独选择，因为它们只能通过父库的 action 解析。
 */
import path from 'path';
import type { ProjectDependencyNode } from '../project-dependency-graph.js';
import type { DependencyRef } from '../../types/index.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import { parseGeneralLayoutLibs } from './general-layout-policy.js';

export interface LinkOnlySelection {
  libs: ReadonlySet<string>;
  /** 选中库在项目中的路径与 scope；这些路径之外的已登记依赖原样保留。 */
  roots: Array<{ linkedPath: string; scope?: string }>;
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
