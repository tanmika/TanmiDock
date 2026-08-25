import fs from 'fs/promises';
import path from 'path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

const sourceRoot = path.resolve('src');

interface ProductionDependencyGraph {
  modules: string[];
  edges: Map<string, string[]>;
}

async function listTypeScriptFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(async (entry) => {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) return listTypeScriptFiles(target);
        return entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')
          ? [target]
          : [];
      })
  );
  return nested.flat();
}

function collectRelativeSpecifiers(source: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const namedBindings = clause?.namedBindings;
      const runtimeImport =
        clause == null ||
        (!clause.isTypeOnly &&
          (clause.name != null ||
            namedBindings == null ||
            ts.isNamespaceImport(namedBindings) ||
            namedBindings.elements.some((element) => !element.isTypeOnly)));
      if (runtimeImport) specifiers.push(node.moduleSpecifier.text);
    }
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      (!node.exportClause ||
        !ts.isNamedExports(node.exportClause) ||
        node.exportClause.elements.some((element) => !element.isTypeOnly))
    ) {
      specifiers.push(node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers.filter((specifier) => specifier.startsWith('.'));
}

function resolveProductionModule(sourceFile: string, specifier: string): string | null {
  const withoutExtension = specifier.replace(/\.(?:js|ts)$/, '');
  const base = path.resolve(path.dirname(sourceFile), withoutExtension);
  const candidates = [`${base}.ts`, path.join(base, 'index.ts')];
  return candidates.find((candidate) => candidate.startsWith(sourceRoot + path.sep)) ?? null;
}

function relativeModule(file: string): string {
  return path.relative(sourceRoot, file).split(path.sep).join('/');
}

async function buildProductionDependencyGraph(): Promise<ProductionDependencyGraph> {
  const files = await listTypeScriptFiles(sourceRoot);
  const known = new Set(files);
  const edges = new Map<string, string[]>();

  for (const file of files) {
    const content = await fs.readFile(file, 'utf8');
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
    const dependencies = collectRelativeSpecifiers(source)
      .map((specifier) => resolveProductionModule(file, specifier))
      .filter((candidate): candidate is string => candidate !== null && known.has(candidate));
    edges.set(file, [...new Set(dependencies)].sort());
  }

  return { modules: files.sort(), edges };
}

function findCycles(graph: ProductionDependencyGraph): string[][] {
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];
  const stackIndexes = new Map<string, number>();
  const cycles = new Map<string, string[]>();

  const visit = (module: string): void => {
    state.set(module, 'visiting');
    stackIndexes.set(module, stack.length);
    stack.push(module);

    for (const dependency of graph.edges.get(module) ?? []) {
      if (state.get(dependency) === 'visiting') {
        const start = stackIndexes.get(dependency)!;
        const cycle = [...stack.slice(start), dependency].map(relativeModule);
        const canonical = cycle.slice(0, -1).sort().join('|');
        cycles.set(canonical, cycle);
        continue;
      }
      if (state.get(dependency) !== 'visited') visit(dependency);
    }

    stack.pop();
    stackIndexes.delete(module);
    state.set(module, 'visited');
  };

  for (const module of graph.modules) {
    if (!state.has(module)) visit(module);
  }
  return [...cycles.values()];
}

describe('生产模块依赖边界', () => {
  let graph: ProductionDependencyGraph;

  beforeAll(async () => {
    graph = await buildProductionDependencyGraph();
  });

  it('核心模块不导入命令模块', () => {
    const violations = graph.modules.flatMap((module) => {
      if (!relativeModule(module).startsWith('core/')) return [];
      return (graph.edges.get(module) ?? [])
        .filter((dependency) => relativeModule(dependency).startsWith('commands/'))
        .map((dependency) => `${relativeModule(module)} -> ${relativeModule(dependency)}`);
    });

    expect(violations).toEqual([]);
  });

  it('用户命令模块不互相依赖', () => {
    const commandIndex = path.join(sourceRoot, 'index.ts');
    const commandEntries = new Set(
      (graph.edges.get(commandIndex) ?? []).filter((dependency) =>
        relativeModule(dependency).startsWith('commands/')
      )
    );
    const violations = [...commandEntries].flatMap((module) => {
      return (graph.edges.get(module) ?? [])
        .filter((dependency) => commandEntries.has(dependency))
        .map((dependency) => `${relativeModule(module)} -> ${relativeModule(dependency)}`);
    });

    expect(violations).toEqual([]);
  });

  it('生产运行依赖不存在循环', () => {
    expect(findCycles(graph)).toEqual([]);
  });
});
