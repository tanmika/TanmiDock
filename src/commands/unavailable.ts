import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import * as config from '../core/config.js';
import { KNOWN_PLATFORM_VALUES } from '../core/platform.js';
import { getRegistry } from '../core/registry.js';
import {
  openRegistryReadOnly,
} from '../core/registry-lifecycle.js';
import { WriteRecoveryCoordinator } from '../core/write-recovery-coordinator.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import { resolveProjectRootPath } from '../core/parser.js';
import {
  dependencySelectionFromProject,
  hasGraphErrors,
  resolveProjectDependencyGraph,
} from '../core/project-dependency-graph.js';
import type {
  DependencyDiagnostic,
} from '../core/project-dependency-graph.js';
import {
  PROMPT_CANCELLED,
  checkboxWithCancel,
  confirmWithCancel,
  searchSelectWithCancel,
} from '../utils/prompt.js';
import { debug, error, info, success, title, warn } from '../utils/logger.js';

interface ProjectDependencyChoice {
  libName: string;
  commit: string;
  scope?: string;
  source: 'direct' | 'optional' | 'nested' | 'submodule';
}

interface ProjectDependencyChoiceResult {
  dependencies: ProjectDependencyChoice[];
  diagnostics: DependencyDiagnostic[];
}

async function resolveProjectContextOrThrow(): Promise<{
  projectRoot: string;
  configPath: string;
}> {
  const { normalizedPath, configPath } = await resolveProjectRootPath('.');
  if (!configPath) {
    throw new Error('`td unavailable` 只能在项目目录下使用');
  }
  return { projectRoot: normalizedPath, configPath };
}

async function collectProjectDependencyChoices(
  projectRoot: string,
  configPath: string
): Promise<ProjectDependencyChoiceResult> {
  const registry = getRegistry();
  const projectInfo = registry.getProject(registry.hashPath(projectRoot));
  const selection = dependencySelectionFromProject(projectInfo);
  debug(
    `[unavailable] 依赖图请求: project=${projectRoot}, config=${configPath}, ` +
      `registered=${Boolean(projectInfo)}, platforms=${projectInfo?.platforms.join(',') || 'all'}, ` +
      `optional=${selection.optionalConfigs.join(',') || 'none'}, ` +
      `submodules=${selection.submodules === 'all' ? 'all' : selection.submodules.map((item) => item.relativePath).join(',') || 'none'}`
  );
  const graph = await resolveProjectDependencyGraph({
    projectRoot,
    configPath,
    platforms: projectInfo?.platforms ?? [],
    selection: {
      ...selection,
      nestedActionSelection: 'all',
    },
  });
  const uniqueDependencies = new Map<string, ProjectDependencyChoice>();
  for (const node of graph.nodes) {
    const dependency = {
      libName: node.dependency.libName,
      commit: node.dependency.commit,
      scope: node.scope,
      source: node.source,
    } satisfies ProjectDependencyChoice;
    const key = `${dependency.libName}:${dependency.commit}:${dependency.scope ?? ''}`;
    if (!uniqueDependencies.has(key)) uniqueDependencies.set(key, dependency);
  }
  const dependencies = [...uniqueDependencies.values()]
    .sort((a, b) => {
      const nameCompare = a.libName.localeCompare(b.libName);
      if (nameCompare !== 0) return nameCompare;
      return a.commit.localeCompare(b.commit);
    });
  debug(
    `[unavailable] 依赖图返回: project=${projectRoot}, choices=${dependencies.length}, ` +
      `diagnostics=${graph.diagnostics.length}, ` +
      `errors=${graph.diagnostics.filter((item) => item.severity === 'error').length}`
  );
  return { dependencies, diagnostics: graph.diagnostics };
}

function collectRelevantRules(projectDependencies: ProjectDependencyChoice[]) {
  const registry = getRegistry();
  const libNames = new Set(projectDependencies.map((dependency) => dependency.libName));
  const exactKeys = new Set(
    projectDependencies.map((dependency) =>
      JSON.stringify([dependency.libName, dependency.commit])
    )
  );
  return registry.listManualUnavailableRules()
    .filter(
      (rule) =>
        libNames.has(rule.libName) &&
        (!rule.commit || exactKeys.has(JSON.stringify([rule.libName, rule.commit])))
    )
    .sort((a, b) => a.key.localeCompare(b.key));
}

function reportDependencyDiagnostics(diagnostics: DependencyDiagnostic[]): void {
  for (const diagnostic of diagnostics) {
    debug(
      `[unavailable] 依赖诊断: code=${diagnostic.code}, severity=${diagnostic.severity}, ` +
        `config=${diagnostic.configPath ?? 'unknown'}, scope=${diagnostic.scope ?? 'main'}, ` +
        `action=${diagnostic.actionName ?? 'unnamed'}, message=${diagnostic.message}`
    );
    warn(`[${diagnostic.code}] ${diagnostic.message}`);
  }
}

function assertDependencyGraphCanModify(result: ProjectDependencyChoiceResult): void {
  reportDependencyDiagnostics(result.diagnostics);
  if (!hasGraphErrors(result)) return;
  debug(
    `[unavailable] 规则修改停止: diagnostics=${result.diagnostics.length}, ` +
      `errors=${result.diagnostics.filter((item) => item.severity === 'error').length}, ` +
      'registryState=unchanged, output=failed'
  );
  throw new CommandFailure({
    exitCode: EXIT_CODES.DATAERR,
    message: '依赖配置存在错误，本次未修改平台缺失规则',
  });
}

export async function addUnavailableInteractive(): Promise<void> {
  const { projectRoot, configPath } = await resolveProjectContextOrThrow();
  await config.load();
  const { registry } = await new WriteRecoveryCoordinator().prepare({
    command: 'unavailable-add',
  });

  const result = await collectProjectDependencyChoices(projectRoot, configPath);
  assertDependencyGraphCanModify(result);
  const { dependencies } = result;
  if (dependencies.length === 0) {
    warn('当前项目未解析到任何依赖');
    return;
  }

  const selectedDependency = await searchSelectWithCancel({
    message: '选择要屏蔽平台缺失的库:',
    choices: dependencies.map((dependency) => ({
      name: `${dependency.libName} @ ${dependency.commit.slice(0, 8)}`,
      value: dependency,
      description: dependency.scope
        ? `${dependency.source} · ${dependency.scope}`
        : dependency.source,
      searchText: `${dependency.libName} ${dependency.commit} ${dependency.scope ?? ''}`,
    })),
    pageSize: 12,
  });

  if (selectedDependency === PROMPT_CANCELLED) {
    info('已取消');
    return;
  }

  const selectedPlatforms = await checkboxWithCancel<string>({
    message: '选择要屏蔽的平台:',
    choices: KNOWN_PLATFORM_VALUES.map((platform) => ({
      name: platform,
      value: platform,
      checked: false,
    })),
    pageSize: 12,
    required: true,
  });

  if (selectedPlatforms === PROMPT_CANCELLED) {
    info('已取消');
    return;
  }

  if (selectedPlatforms.length === 0) {
    warn('至少需要选择一个平台');
    return;
  }

  const applyToAllCommits = await confirmWithCancel({
    message: `是否对 ${selectedDependency.libName} 的所有 commit 生效?`,
    default: false,
  });

  if (applyToAllCommits === PROMPT_CANCELLED) {
    info('已取消');
    return;
  }

  debug(
    `[unavailable] 规则写入调用: operation=add, project=${projectRoot}, ` +
      `lib=${selectedDependency.libName}, ` +
      `commit=${applyToAllCommits ? 'all' : selectedDependency.commit}, ` +
      `platforms=${selectedPlatforms.join(',')}, module=Registry, state=running`
  );
  await registry.addManualUnavailablePlatforms(
    selectedDependency.libName,
    selectedPlatforms,
    applyToAllCommits ? undefined : selectedDependency.commit
  );
  debug(
    `[unavailable] 规则写入完成: operation=add, project=${projectRoot}, ` +
      `lib=${selectedDependency.libName}, commit=${applyToAllCommits ? 'all' : selectedDependency.commit}, ` +
      `platforms=${selectedPlatforms.join(',')}`
  );

  success(
    `已登记平台缺失: ${selectedDependency.libName}` +
    `${applyToAllCommits ? '' : `@${selectedDependency.commit.slice(0, 8)}`}` +
    ` -> [${selectedPlatforms.join(', ')}]`
  );
}

export async function removeUnavailableInteractive(): Promise<void> {
  const { projectRoot, configPath } = await resolveProjectContextOrThrow();
  await config.load();
  const { registry } = await new WriteRecoveryCoordinator().prepare({
    command: 'unavailable-remove',
  });

  const result = await collectProjectDependencyChoices(projectRoot, configPath);
  assertDependencyGraphCanModify(result);
  const { dependencies } = result;
  const rules = collectRelevantRules(dependencies);

  if (rules.length === 0) {
    warn('当前项目没有已登记的平台缺失规则');
    return;
  }

  const selectedRule = await searchSelectWithCancel({
    message: '选择要移除的规则:',
    choices: rules.map((rule) => ({
      name: rule.commit ? `${rule.libName} @ ${rule.commit.slice(0, 8)}` : `${rule.libName} (所有 commit)`,
      value: rule,
      description: `平台: ${rule.platforms.join(', ')}`,
      searchText: `${rule.libName} ${rule.commit ?? ''} ${rule.platforms.join(' ')}`,
    })),
    pageSize: 12,
  });

  if (selectedRule === PROMPT_CANCELLED) {
    info('已取消');
    return;
  }

  const selectedPlatforms = await checkboxWithCancel<string>({
    message: '选择要移除的平台:',
    choices: selectedRule.platforms.map((platform) => ({
      name: platform,
      value: platform,
      checked: true,
    })),
    pageSize: 10,
    required: true,
  });

  if (selectedPlatforms === PROMPT_CANCELLED) {
    info('已取消');
    return;
  }

  if (selectedPlatforms.length === 0) {
    warn('至少需要选择一个平台');
    return;
  }

  debug(
    `[unavailable] 规则写入调用: operation=remove, project=${projectRoot}, ` +
      `lib=${selectedRule.libName}, commit=${selectedRule.commit ?? 'all'}, ` +
      `platforms=${selectedPlatforms.join(',')}, module=Registry, state=running`
  );
  await registry.removeManualUnavailablePlatforms(
    selectedRule.libName,
    selectedPlatforms,
    selectedRule.commit
  );
  debug(
    `[unavailable] 规则写入完成: operation=remove, project=${projectRoot}, ` +
      `lib=${selectedRule.libName}, commit=${selectedRule.commit ?? 'all'}, ` +
      `platforms=${selectedPlatforms.join(',')}`
  );

  success(
    `已移除规则: ${selectedRule.libName}` +
    `${selectedRule.commit ? `@${selectedRule.commit.slice(0, 8)}` : ''}` +
    ` -> [${selectedPlatforms.join(', ')}]`
  );
}

export async function listUnavailableRules(): Promise<void> {
  const { projectRoot, configPath } = await resolveProjectContextOrThrow();
  await openRegistryReadOnly({ command: 'unavailable-list' });

  const result = await collectProjectDependencyChoices(projectRoot, configPath);
  reportDependencyDiagnostics(result.diagnostics);
  const { dependencies } = result;
  const rules = collectRelevantRules(dependencies);

  title('平台缺失规则');
  if (rules.length === 0) {
    info('当前项目没有命中的手动规则');
    debug(
      `[unavailable] 规则列表输出完成: project=${projectRoot}, rules=0, ` +
        `dependencies=${dependencies.length}, diagnostics=${result.diagnostics.length}`
    );
    return;
  }

  for (const rule of rules) {
    info(
      `${rule.commit ? `${rule.libName}@${rule.commit.slice(0, 8)}` : `${rule.libName} (所有 commit)`}` +
      `: ${rule.platforms.join(', ')}`
    );
  }
  debug(
    `[unavailable] 规则列表输出完成: project=${projectRoot}, rules=${rules.length}, ` +
      `dependencies=${dependencies.length}, diagnostics=${result.diagnostics.length}`
  );
}

async function runUnavailableCommand(
  operation: 'add' | 'remove' | 'list',
  action: () => Promise<void>,
  useGlobalLock: boolean
): Promise<void> {
  try {
    await assertInitialized();
    if (useGlobalLock) {
      await withGlobalLock(action);
    } else {
      await action();
    }
  } catch (err) {
    const failure = toCommandFailure(err);
    error(failure.message);
    debug(
      `[unavailable] 命令入口失败: command=unavailable-${operation}, project=${process.cwd()}, ` +
        `stage=${failure.exitCode === EXIT_CODES.NOT_INITIALIZED ? 'initialization' : 'command-execution'}, ` +
        `finalExitCode=${failure.exitCode}`
    );
    process.exitCode = failure.exitCode;
  }
}

export function createUnavailableCommand(): Command {
  const command = new Command('unavailable')
    .description('管理平台缺失规则');

  command
    .command('add')
    .description('交互式添加平台缺失规则')
    .action(async () => {
      await runUnavailableCommand('add', addUnavailableInteractive, true);
    });

  command
    .command('remove')
    .description('交互式移除平台缺失规则')
    .action(async () => {
      await runUnavailableCommand('remove', removeUnavailableInteractive, true);
    });

  command
    .command('list')
    .description('查看当前项目命中的平台缺失规则')
    .action(async () => {
      await runUnavailableCommand('list', listUnavailableRules, false);
    });

  return command;
}

export default createUnavailableCommand;
