/**
 * status 命令 - 查看项目状态
 */
import { Command } from 'commander';
import { assertInitialized } from '../core/guard.js';
import type { DependencyDiagnostic } from '../core/project-dependency-graph.js';
import {
  StatusCollectionError,
  StatusCollectionService,
  type AllProjectsStatusCollection,
  type ProjectStatusCollection,
} from '../core/status-collection-service.js';
import { shrinkHome } from '../core/platform.js';
import { formatSize } from '../utils/disk.js';
import {
  info,
  warn,
  success,
  hint,
  blank,
  separator,
  title,
  colorize,
  debug,
  error,
  tree as printTree,
  withStdoutLogsSuppressed,
} from '../utils/logger.js';
import { selectWithCancel, PROMPT_CANCELLED } from '../utils/prompt.js';
import type { TreeItem } from '../utils/logger.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';

const statusCollectionService = new StatusCollectionService();

function reportDependencyDiagnostics(diagnostics: DependencyDiagnostic[]): void {
  for (const diagnostic of diagnostics) {
    debug(
      `[status] 依赖诊断: code=${diagnostic.code}, severity=${diagnostic.severity}, ` +
        `config=${diagnostic.configPath ?? 'unknown'}, scope=${diagnostic.scope ?? 'main'}, ` +
        `action=${diagnostic.actionName ?? 'unnamed'}, message=${diagnostic.message}`
    );
    warn(`[${diagnostic.code}] ${diagnostic.message}`);
  }
}

interface StatusOptions {
  all?: boolean;
  tree?: boolean;
  json?: boolean;
}

function toStatusCommandFailure(err: unknown): CommandFailure {
  if (err instanceof StatusCollectionError) {
    return new CommandFailure({
      exitCode:
        err.kind === 'config'
          ? EXIT_CODES.CONFIG
          : err.kind === 'filesystem'
            ? EXIT_CODES.IOERR
            : err.kind === 'internal'
              ? EXIT_CODES.SOFTWARE
              : EXIT_CODES.NOINPUT,
      message: err.message,
      cause: err,
    });
  }
  return toCommandFailure(err);
}

/**
 * 创建 status 命令
 */
export function createStatusCommand(): Command {
  return new Command('status')
    .description('查看链接状态')
    .argument('[path]', '项目路径')
    .option('--all', '查看所有已链接项目')
    .option('--tree', '树状展示库引用关系 (需配合 --all)')
    .option('--json', 'JSON 格式输出')
    .addHelpText(
      'after',
      `
无参数时进入交互式界面，可选择查看当前项目或所有已链接项目。

示例:
  td status                查互式选择
  td status .              查看当前项目
  td status ~/MyProject    查看指定项目
  td status --all          查看所有已链接项目
  td status --all --tree   树状显示库引用关系
  td status --all --json   JSON 格式输出 (AI 调用)`
    )
    .action(async (projectPath: string | undefined, options: StatusOptions) => {
      const runStatusCommand = async (): Promise<void> => {
        const format = options.json ? 'json' : options.tree ? 'tree' : 'text';
        debug(
          `[status] 命令输入: project=${projectPath ?? 'interactive'}, all=${options.all ?? false}, ` +
            `tree=${options.tree ?? false}, format=${format}`
        );
        try {
          await assertInitialized();

          // 有路径参数或 --all，直接执行
          if (projectPath !== undefined || options.all) {
            if (options.all) {
              await showAllProjects(options);
            } else {
              await showStatus(projectPath!, options);
            }
          } else {
            await interactiveStatus();
          }
        } catch (err) {
          const failure = toStatusCommandFailure(err);
          error(failure.message);
          debug(
            `[status] 命令失败: project=${projectPath ?? 'interactive'}, all=${options.all ?? false}, ` +
              `format=${format}, exitCode=${failure.exitCode}, message=${failure.message}, output=failed`
          );
          process.exitCode = failure.exitCode;
        }
      };

      if (options.json) {
        await withStdoutLogsSuppressed(runStatusCommand);
      } else {
        await runStatusCommand();
      }
    });
}

/**
 * 交互式状态查看
 */
async function interactiveStatus(): Promise<void> {
  const cwd = process.cwd();
  const context = await statusCollectionService.collectInteractiveContext(cwd);

  const choices: Array<{ value: string; name: string }> = [];

  if (context.hasCurrentProject) {
    choices.push({
      value: 'current',
      name: `当前项目 (${shrinkHome(cwd)})`,
    });
  }

  choices.push({
    value: 'all',
    name: `所有已链接项目 (${context.registeredProjectCount} 个)`,
  });

  choices.push({
    value: 'exit',
    name: colorize('← 退出', 'dim'),
  });

  const selected = await selectWithCancel({
    message: '查看:',
    choices,
  });

  // ESC 或选择退出都退出
  if (selected === PROMPT_CANCELLED || selected === 'exit') {
    return;
  }

  blank();

  if (selected === 'current') {
    await showStatus('.', {});
  } else {
    await showAllProjects({});
  }
}

/**
 * 显示单个项目状态
 */
export async function showStatus(projectPath: string, options: StatusOptions): Promise<void> {
  if (options.json) {
    await withStdoutLogsSuppressed(() => showStatusInternal(projectPath, options));
    return;
  }
  await showStatusInternal(projectPath, options);
}

/** 状态计算保持单一实现，外层只负责机器可读输出的日志隔离。 */
async function showStatusInternal(projectPath: string, options: StatusOptions): Promise<void> {
  debug(
    `[status] 单项目状态请求: input=${projectPath}, format=${options.json ? 'json' : 'text'}, ` +
      'stage=collect'
  );
  const status = await statusCollectionService.collectProject(projectPath);
  renderProjectStatus(status, options);
}

function renderProjectStatus(status: ProjectStatusCollection, options: StatusOptions): void {
  const {
    absolutePath,
    normalizedPath,
    projectInfo,
    dependencies,
    manualRules,
    diagnostics,
    brokenList,
    unlinkedList,
    submodules,
  } = status;

  // 显示项目信息
  title(`项目: ${shrinkHome(absolutePath)}`);

  if (projectInfo) {
    if (normalizedPath !== absolutePath) {
      info(`注册路径: ${shrinkHome(normalizedPath)}`);
    }
    info(`最后链接: ${formatDate(projectInfo.lastLinked)}`);
    info(`平台: ${projectInfo.platforms.join(', ') || '未指定'}`);
  } else {
    warn('此项目尚未链接');
  }

  if (manualRules.length > 0) {
    info(`手动平台缺失规则: ${manualRules.length} 条`);
  }

  if (!options.json && diagnostics.length > 0) {
    reportDependencyDiagnostics(diagnostics);
  }

  blank();

  // JSON 输出
  if (options.json) {
    const output: Record<string, unknown> = {
      project: absolutePath,
      lastLinked: projectInfo?.lastLinked ?? null,
      platforms: projectInfo?.platforms ?? [],
      dependencies,
      manualUnavailableRules: manualRules,
      diagnostics,
      brokenList,
      unlinkedList,
    };
    if (submodules.length > 0) {
      output.submodules = submodules.map((submodule) => ({
        name: submodule.name,
        path: submodule.path,
        isLinked: submodule.isLinked,
        dependencies: {
          total: submodule.isLinked
            ? submodule.linked + submodule.broken + submodule.unlinked
            : submodule.depCount,
          linked: submodule.linked,
          broken: submodule.broken,
          unlinked: submodule.unlinked,
        },
      }));
    }
    debug(
      `[status] 状态输出完成: format=json, project=${normalizedPath}, main=${dependencies.total}, ` +
        `linked=${dependencies.linked}, broken=${dependencies.broken}, ` +
        `unlinked=${dependencies.unlinked}, submodules=${submodules.length}, ` +
        `diagnostics=${diagnostics.length}`
    );
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  // 显示统计
  info(`依赖状态 (${dependencies.total} 个):`);
  success(`  已链接: ${dependencies.linked}`);

  if (dependencies.broken > 0) {
    warn(`  链接失效: ${dependencies.broken}`);
  }

  if (dependencies.unlinked > 0) {
    warn(`  未链接: ${dependencies.unlinked}`);
  }

  // 显示详情
  if (brokenList.length > 0) {
    blank();
    warn('链接失效的库:');
    for (const item of brokenList) {
      info(`  - ${item}`);
    }
  }

  if (unlinkedList.length > 0) {
    blank();
    warn('未链接的库:');
    for (const item of unlinkedList) {
      info(`  - ${item}`);
    }
  }

  if (manualRules.length > 0) {
    blank();
    info('手动平台缺失规则:');
    for (const rule of manualRules) {
      info(`  - ${rule.commit ? `${rule.libName}@${rule.commit.slice(0, 8)}` : `${rule.libName} (所有 commit)`}: ${rule.platforms.join(', ')}`);
    }
  }

  // 显示 submodule 状态
  if (submodules.length > 0) {
    blank();
    separator();
    for (const sub of submodules) {
      if (!sub.isLinked) {
        info(`[${sub.name}] 子模块 (${sub.depCount} 个依赖) - 未链接`);
        continue;
      }

      info(`[${sub.name}] 子模块 (${sub.depCount} 个依赖):`);
      success(`  已链接: ${sub.linked}`);
      if (sub.broken > 0) {
        warn(`  链接失效: ${sub.broken}`);
      }
      if (sub.unlinked > 0) {
        warn(`  未链接: ${sub.unlinked}`);
      }
      if (sub.brokenList.length > 0) {
        for (const item of sub.brokenList) {
          info(`    - ${item}`);
        }
      }
      if (sub.unlinkedList.length > 0) {
        for (const item of sub.unlinkedList) {
          info(`    - ${item}`);
        }
      }
    }
  }

  // 建议
  if (dependencies.broken > 0 || dependencies.unlinked > 0) {
    blank();
    separator();
    hint('运行 td link 更新链接');
  }
  debug(
    `[status] 状态输出完成: format=text, project=${normalizedPath}, main=${dependencies.total}, ` +
      `linked=${dependencies.linked}, broken=${dependencies.broken}, ` +
      `unlinked=${dependencies.unlinked}, submodules=${submodules.length}, ` +
      `diagnostics=${diagnostics.length}`
  );
}

/**
 * 显示所有项目
 */
export async function showAllProjects(options: StatusOptions): Promise<void> {
  if (options.json) {
    await withStdoutLogsSuppressed(() => showAllProjectsInternal(options));
    return;
  }
  await showAllProjectsInternal(options);
}

/** 全项目状态与空间计算保持单一实现，JSON 模式由公开入口建立输出上下文。 */
async function showAllProjectsInternal(options: StatusOptions): Promise<void> {
  debug(
    `[status] 全项目状态请求: format=${options.json ? 'json' : options.tree ? 'tree' : 'text'}, ` +
      `tree=${options.tree ?? false}, stage=collect`
  );
  const status = await statusCollectionService.collectAllProjects();
  renderAllProjectsStatus(status, options);
}

function renderAllProjectsStatus(
  status: AllProjectsStatusCollection,
  options: StatusOptions
): void {
  const { projects, libraries, items, projectReports, snapshot, sharing } = status;

  if (options.json) {
    debug(
      `[status] 全项目状态输出完成: format=json, projects=${projects.length}, ` +
        `libraries=${libraries.length}, snapshot=${snapshot.id}, ` +
        `physical=${snapshot.totals.physical.bytes}, registered=${snapshot.totals.registered.bytes}`
    );
    console.log(JSON.stringify({
      projects,
      libraries,
      space: {
        snapshotId: snapshot.id,
        totals: snapshot.totals,
        projectReports,
        sharing,
      },
    }, null, 2));
    return;
  }

  if (options.tree) {
    showTreeView(status);
    debug(
      `[status] 全项目状态输出完成: format=tree, projects=${projects.length}, ` +
        `libraries=${libraries.length}, snapshot=${snapshot.id}`
    );
    return;
  }

  // 普通列表视图
  if (projects.length === 0) {
    info('暂无已链接的项目');
    blank();
    hint('使用 td link <path> 链接项目');
    debug(
      `[status] 全项目状态输出完成: format=text, projects=0, libraries=${libraries.length}, ` +
        `snapshot=${snapshot.id}`
    );
    return;
  }

  title(`已链接项目 (${projects.length} 个):`);
  blank();

  let index = 1;
  for (const item of items) {
    const { project } = item;
    const displayPath = shrinkHome(project.path);
    const projectSize = item.report.total.bytes;

    info(`  ${index}. ${displayPath}`);
    info(`     最后链接: ${formatDate(project.lastLinked)}`);
    info(`     平台: ${project.platforms?.join(', ') || '未指定'}`);
    info(`     依赖: ${project.dependencies.length} 个`);
    info(`     依赖容量: ${formatSize(projectSize)}`);

    if (!item.pathExists) {
      warn(`     [warn] 路径不存在（项目可能已删除）`);
    }

    blank();
    index++;
  }

  // 显示空间统计
  separator();
  info(`实际占用: ${formatSize(snapshot.totals.physical.bytes)}`);
  if (snapshot.totals.differenceBytes !== 0) {
    warn(`登记容量: ${formatSize(snapshot.totals.registered.bytes)}，运行 td check 查看差异`);
  }
  if (sharing.saved.bytes > 0) {
    success(`共享节省约: ${formatSize(sharing.saved.bytes)}`);
  }
  debug(
    `[status] 全项目状态输出完成: format=text, projects=${projects.length}, ` +
      `libraries=${libraries.length}, snapshot=${snapshot.id}, ` +
      `physical=${snapshot.totals.physical.bytes}, registered=${snapshot.totals.registered.bytes}`
  );
}

/**
 * 显示树状视图
 */
function showTreeView(status: AllProjectsStatusCollection): void {
  const { snapshot, projectPathsByHash } = status;
  title(`Store: ${formatSize(snapshot.totals.physical.bytes)} (${snapshot.commits.length} 个版本)`);
  blank();

  // 构建树
  const treeItems: TreeItem[] = [];

  for (const commit of snapshot.commits) {
    const size = commit.segments.reduce((sum, segment) => sum + (segment.registered?.bytes ?? 0), 0);
    const libLabel = `${commit.id.libName} (${commit.id.commit.slice(0, 7)}) - ${formatSize(size)}`;
    const children: TreeItem[] = [];
    const references = [...new Set(commit.segments.flatMap((segment) => segment.projectRefs))];
    for (const refHash of references) {
      const projectPath = projectPathsByHash[refHash];
      if (projectPath) {
        children.push({ label: shrinkHome(projectPath) });
      }
    }

    treeItems.push({
      label: libLabel,
      children,
      warn: references.length === 0,
    });
  }

  printTree(treeItems);
}

/**
 * 格式化日期
 */
function formatDate(isoString: string): string {
  const date = new Date(isoString);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

export default createStatusCommand;
