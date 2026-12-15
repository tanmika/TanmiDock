import { clearLine, cursorTo } from 'node:readline';
import type { CodepacEnvironmentCheck } from '../core/codepac.js';
import type {
  CheckCollectionProgress,
  CheckCollectionNotice,
  CheckRepairSelection,
  CheckResult,
  IntegrityIssue,
  RepairCoordinationResult,
  RepairPresentationEvent,
} from '../core/check/types.js';
import { hasSpaceCalibrationChoice } from '../core/check/repair-planner.js';
import type { SpaceSnapshotProgress } from '../core/space/types.js';
import { formatSignedSize, formatSize } from '../utils/disk.js';
import {
  blank,
  colorize,
  debug,
  error,
  hint,
  info,
  separator,
  success,
  title,
  warn,
} from '../utils/logger.js';
import {
  checkboxWithCancel,
  confirmWithCancel,
  PROMPT_CANCELLED,
  selectWithCancel,
} from '../utils/prompt.js';

export interface SpaceProgressRenderer {
  update: (progress: SpaceSnapshotProgress) => void;
  close: () => void;
}

export function renderCheckNotice(notice: CheckCollectionNotice): void {
  if (notice.level === 'warn') warn(notice.message);
}

/** 输出核心修复返回的结构化展示事件。 */
export function renderRepairPresentation(events: readonly RepairPresentationEvent[]): void {
  for (const event of events) {
    switch (event.level) {
      case 'info':
        info(event.message ?? '');
        break;
      case 'success':
        success(event.message ?? '');
        break;
      case 'warn':
        warn(event.message ?? '');
        break;
      case 'error':
        error(event.message ?? '');
        break;
      case 'blank':
        blank();
        break;
      case 'separator':
        separator();
        break;
    }
  }
}

export function renderRepairCoordinationResult(result: RepairCoordinationResult): void {
  renderRepairPresentation(result.presentation);
}

export function createSpaceProgressRenderer(label: string): SpaceProgressRenderer {
  let hasLiveLine = false;
  let lastReported = -1;
  const close = (): void => {
    if (hasLiveLine && process.stdout.isTTY) {
      clearLine(process.stdout, 0);
      cursorTo(process.stdout, 0);
    }
    hasLiveLine = false;
  };
  return {
    update(progress): void {
      if (progress.phase === 'completed') {
        close();
        return;
      }
      const message =
        progress.phase === 'measure-store'
          ? `${label}: 正在汇总 Store 总占用...`
          : `${label}: ${progress.completedCommits}/${progress.totalCommits} 个版本`;
      if (process.stdout.isTTY) {
        clearLine(process.stdout, 0);
        cursorTo(process.stdout, 0);
        process.stdout.write(message);
        hasLiveLine = true;
        return;
      }
      const interval = Math.max(1, Math.ceil(progress.totalCommits / 10));
      const shouldReport =
        progress.phase === 'measure-store' ||
        progress.completedCommits === 0 ||
        progress.completedCommits === progress.totalCommits ||
        progress.completedCommits - lastReported >= interval;
      if (shouldReport && progress.completedCommits !== lastReported) {
        info(message);
        lastReported = progress.completedCommits;
      }
    },
    close,
  };
}

export function createCheckProgressRenderer(): (progress: CheckCollectionProgress) => void {
  const spaceProgress = createSpaceProgressRenderer('[3/3] 正在审计 Store 空间');
  return (progress): void => {
    if (progress.stage === 'space' && progress.state === 'progress') {
      spaceProgress.update(progress.progress);
      return;
    }
    if (progress.stage === 'space') spaceProgress.close();
    const indexes = { environment: 1, integrity: 2, space: 3 } as const;
    if (progress.state === 'started') {
      const messages = {
        environment: '正在检查运行环境...',
        integrity: '正在核对项目与依赖...',
        space: '正在审计 Store 空间...',
      } as const;
      info(`[${indexes[progress.stage]}/3] ${messages[progress.stage]}`);
    } else if (progress.state === 'completed') {
      const messages = {
        environment: '运行环境检查完成',
        integrity: '项目与依赖核对完成',
        space: 'Store 空间审计完成',
      } as const;
      info(`[${indexes[progress.stage]}/3] ${messages[progress.stage]}`);
    } else if (progress.state === 'failed') {
      const labels = {
        environment: '运行环境',
        integrity: '项目与依赖',
        space: 'Store 空间',
      } as const;
      warn(
        `[${indexes[progress.stage]}/3] ${labels[progress.stage]}检查失败: ${progress.error ?? '未知错误'}`
      );
    }
  };
}

function renderCheck(name: string, ok: boolean, message: string, isWarning: boolean): void {
  if (ok && !isWarning) success(`[✓] ${name.padEnd(10)} ${message}`);
  else if (isWarning) warn(`[!] ${name.padEnd(10)} ${message}`);
  else error(`[✗] ${name.padEnd(10)} ${message}`);
}

function renderCodepacEnvironmentDetails(environment: CodepacEnvironmentCheck): void {
  debug(
    `[check] CodePac 环境详情: commandOk=${environment.codepacCommand.ok}, ` +
      `gitVersion=${environment.git.version ?? 'unknown'}, gitOk=${environment.git.ok}, ` +
      `gitLfsOk=${environment.gitLfs.ok}, versionOk=${environment.codepacVersion.ok}`
  );
  if (environment.ok) return;
  if (!environment.codepacCommand.ok)
    warn(`  - CodePac 命令: ${environment.codepacCommand.message}`);
  if (!environment.git.ok) warn(`  - Git: ${environment.git.message}`);
  if (!environment.gitLfs.ok) warn(`  - Git LFS: ${environment.gitLfs.message}`);
  if (environment.codepacCommand.ok && !environment.codepacVersion.ok) {
    warn(`  - CodePac 版本命令: ${environment.codepacVersion.message}`);
    if (environment.codepacVersion.error) {
      debug(`[check] codepac --version 错误: ${environment.codepacVersion.error}`);
    }
  }
}

export function renderReport(result: CheckResult): void {
  title('TanmiDock 健康检查');
  blank();
  info('环境状态');
  separator();
  const environment = result.environment;
  renderCheck('codepac', environment.codepac.ok, environment.codepac.message, false);
  renderCodepacEnvironmentDetails(environment.codepac.details);
  renderCheck('配置文件', environment.config.ok, environment.config.message, false);
  renderCheck('Store 目录', environment.store.ok, environment.store.message, false);
  renderCheck('磁盘空间', environment.disk.ok, environment.disk.message, environment.disk.warn);
  blank();
  info('数据一致性');
  separator();
  const integrity = result.integrity;
  renderCheck(
    '项目记录',
    integrity.invalidProjects.length === 0,
    integrity.invalidProjects.length === 0
      ? '完整'
      : `${integrity.invalidProjects.length} 个无效项目`,
    false
  );
  renderCheck(
    '符号链接',
    integrity.danglingLinks.length === 0,
    integrity.danglingLinks.length === 0 ? '完整' : `${integrity.danglingLinks.length} 个悬挂链接`,
    false
  );
  renderCheck(
    '孤立库',
    integrity.orphanLibraries.length === 0,
    integrity.orphanLibraries.length === 0
      ? '无'
      : `${integrity.orphanLibraries.length} 个未登记 (${formatSize(result.summary.reclaimableSize)})`,
    false
  );
  renderCheck(
    '本地未缓存依赖',
    integrity.missingLibraries.length === 0,
    integrity.missingLibraries.length === 0
      ? '无'
      : `${integrity.missingLibraries.length} 项（项目需要时可运行 td link）`,
    integrity.missingLibraries.length > 0
  );
  renderCheck(
    '引用关系',
    integrity.staleReferences.length === 0,
    integrity.staleReferences.length === 0
      ? '一致'
      : `${integrity.staleReferences.length} 个失效引用`,
    false
  );
  renderCheck(
    'Store 完整性',
    integrity.corruptedStores.length === 0,
    integrity.corruptedStores.length === 0
      ? '完整'
      : `${integrity.corruptedStores.length} 个损坏的 Store 条目`,
    false
  );
  if (integrity.legacyIntegrityStores.length > 0) {
    renderCheck(
      '历史完整性记录',
      true,
      `${integrity.legacyIntegrityStores.length} 个，使用时更新`,
      true
    );
  }
  if (integrity.unknownIntegrityStores.length > 0) {
    renderCheck(
      '未知完整性版本',
      false,
      `${integrity.unknownIntegrityStores.length} 个，需升级客户端或人工核查`,
      false
    );
  }
  blank();
  info('空间一致性');
  separator();
  if (result.space.error) renderCheck('空间审计', false, result.space.error, false);
  else if (result.space.totals) {
    const totals = result.space.totals;
    const onlyUnregistered =
      result.space.issues.length > 0 &&
      result.space.issues.every((issue) => issue.kind === 'unregistered');
    renderCheck(
      '空间审计',
      result.space.issues.length === 0,
      result.space.issues.length === 0
        ? `实际占用 ${formatSize(totals.physical.bytes)}，登记容量一致`
        : onlyUnregistered
          ? `${result.space.issues.length} 个未登记平台待处理，实际 ${formatSize(totals.physical.bytes)}，登记 ${formatSize(totals.registered.bytes)}`
          : `${result.space.issues.length} 个差异，实际 ${formatSize(totals.physical.bytes)}，登记 ${formatSize(totals.registered.bytes)}`,
      onlyUnregistered
    );
    for (const issue of result.space.issues.slice(0, 20)) {
      debug(
        `[space] audit 差异: kind=${issue.kind}, lib=${issue.id.libName}, ` +
          `commit=${issue.id.commit}, platform=${issue.platform ?? 'all'}, ` +
          `registered=${issue.registeredBytes ?? 'unknown'}, ` +
          `measured=${issue.measuredBytes ?? 'unknown'}, message=${issue.message}`
      );
    }
    if (result.space.issues.length > 20) {
      debug(`[space] audit 差异省略: remaining=${result.space.issues.length - 20}`);
    }
  }
  blank();
  separator();
  const {
    envErrors,
    envWarnings,
    integrityIssues,
    uncachedDependencies,
    reclaimableSize,
    spaceIssues,
  } = result.summary;
  if (
    envErrors === 0 &&
    envWarnings === 0 &&
    integrityIssues === 0 &&
    uncachedDependencies === 0 &&
    spaceIssues === 0
  )
    success('系统健康，无问题');
  else {
    const parts: string[] = [];
    if (envErrors > 0) parts.push(`${envErrors} 个环境错误`);
    if (envWarnings > 0) parts.push(`${envWarnings} 个警告`);
    if (integrityIssues > 0) parts.push(`${integrityIssues} 个数据问题`);
    if (uncachedDependencies > 0) parts.push(`${uncachedDependencies} 项本地未缓存依赖`);
    if (spaceIssues > 0) parts.push(`${spaceIssues} 个空间差异`);
    if (reclaimableSize > 0) parts.push(`可回收 ${formatSize(reclaimableSize)}`);
    warn(`发现问题: ${parts.join(', ')}`);
    if (reclaimableSize > 0) hint('只回收空间可运行 td cache prune，先加 --dry-run 预览');
  }
}

export function renderUncachedDependencyHint(issues: IntegrityIssue): void {
  if (issues.missingLibraries.length === 0) return;
  blank();
  hint(
    `${issues.missingLibraries.length} 项本地未缓存依赖已保留；项目需要这些依赖时可运行 td link`
  );
}

function showSpaceDetails(space: CheckResult['space']): void {
  if (space.error) {
    info('空间审计:');
    warn(`  ${space.error}`);
    blank();
    return;
  }
  const plan = space.calibrationPlan;
  if (!plan || space.issues.length === 0) return;
  info(`空间差异 (${space.issues.length}):`);
  info(
    `  登记容量变化  ${plan.summary.changedCount} 项，合计 ${formatSignedSize(plan.summary.changedDifferenceBytes)}`
  );
  info(
    `  缺失登记      ${plan.summary.missingCount} 项，登记容量 ${formatSize(plan.summary.missingRegisteredBytes)}`
  );
  info(`  重复共享登记  ${plan.summary.duplicateSharedCount} 项`);
  info(
    `  未登记平台    ${plan.unregistered.totalCount} 项，合计 ${formatSize(plan.unregistered.totalBytes)}`
  );
  if (plan.unregistered.protectedCount > 0)
    info(`  引用保护        ${plan.unregistered.protectedCount} 项`);
  if (plan.protectedIntegrity.length > 0) {
    warn(`  版本保护        ${plan.protectedIntegrity.length} 个库版本使用未知完整性版本`);
  }
  const otherIssues = space.issues.filter(
    (issue) => !['changed', 'missing', 'duplicate-record', 'unregistered'].includes(issue.kind)
  );
  if (otherIssues.length > 0) info(`  其他空间异常  ${otherIssues.length} 项`);
  if (plan.summary.ignoredArtifactCount > 0) {
    info(`  系统文件        ${plan.summary.ignoredArtifactCount} 项，将忽略并保留`);
  }
  blank();
}

export function showDetails(result: CheckResult): void {
  const issues = result.integrity;
  blank();
  title('问题详情');
  blank();
  if (issues.invalidProjects.length > 0) {
    info(`无效项目 (${issues.invalidProjects.length}):`);
    for (const project of issues.invalidProjects) hint(`  - ${project.path}`);
    blank();
  }
  if (issues.danglingLinks.length > 0) {
    info(`悬挂链接 (${issues.danglingLinks.length}):`);
    for (const link of issues.danglingLinks) hint(`  - ${link.path}`);
    blank();
  }
  if (issues.orphanLibraries.length > 0) {
    info(`孤立库 (${issues.orphanLibraries.length}):`);
    for (const library of issues.orphanLibraries) {
      hint(`  - ${library.libName}/${library.commit.slice(0, 7)} (${formatSize(library.size)})`);
    }
    blank();
  }
  if (issues.missingLibraries.length > 0) {
    info(`本地未缓存依赖 (${issues.missingLibraries.length}):`);
    for (const library of issues.missingLibraries) {
      const suffix = library.sharedDirectory ? `/_shared/${library.sharedDirectory}，运行 td link 恢复` : '';
      hint(`  - ${library.libName}/${library.commit.slice(0, 7)}${suffix} (引用自 ${library.project})`);
    }
    blank();
  }
  if (issues.staleReferences.length > 0) {
    info(`失效引用 (${issues.staleReferences.length}):`);
    for (const reference of issues.staleReferences) {
      hint(`  - ${reference.libKey} <- ${reference.projectPath}`);
    }
    blank();
  }
  if (issues.corruptedStores.length > 0) {
    info(`损坏的 Store 条目 (${issues.corruptedStores.length}):`);
    for (const item of issues.corruptedStores) {
      hint(`  - ${item.libName}/${item.commit.slice(0, 7)}/${item.platform}: ${item.reason}`);
      if (item.kind === 'shared_platform_conflict') {
        hint(`    冲突平台: ${item.conflictPlatforms?.join(', ') ?? '未知'}`);
      } else {
        hint(
          `    期望: fileCount=${item.expected.fileCount ?? '?'}, size=${item.expected.size ?? '?'}, ` +
            `hash=${item.expected.contentHash?.slice(0, 8) ?? '?'}`
        );
        hint(
          `    实际: fileCount=${item.actual.fileCount}, size=${item.actual.size}, ` +
            `hash=${item.actual.contentHash?.slice(0, 8) ?? '?'}`
        );
      }
    }
    blank();
  }
  showSpaceDetails(result.space);
}

type UnregisteredAction = 'keep' | 'delete-unreferenced';

function emptyIntegritySelection(): IntegrityIssue {
  return {
    invalidProjects: [],
    danglingLinks: [],
    orphanLibraries: [],
    missingLibraries: [],
    staleReferences: [],
    corruptedStores: [],
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };
}

async function chooseUnregisteredAction(
  space: CheckResult['space'],
  calibrateSpace: boolean,
  source: 'fix-all' | 'selective'
): Promise<UnregisteredAction | null> {
  const plan = space.calibrationPlan;
  if (
    !calibrateSpace ||
    !plan ||
    plan.unregistered.totalCount === 0 ||
    plan.unregistered.deletableCount === 0
  ) {
    return 'keep';
  }
  blank();
  const action = await selectWithCancel({
    message: '未登记平台如何处理?',
    choices: [
      {
        name: '暂不处理',
        value: 'keep' as const,
        description: `保留全部 ${plan.unregistered.totalCount} 项内容`,
      },
      {
        name: '删除无项目引用的内容',
        value: 'delete-unreferenced' as const,
        description: `删除 ${plan.unregistered.deletableCount} 项，保留 ${plan.unregistered.protectedCount} 项`,
      },
    ],
  });
  if (action === PROMPT_CANCELLED) {
    info('已取消');
    debug(`[check] 未登记平台处理取消: source=${source}`);
    return null;
  }
  debug(
    `[check] 未登记平台处理选择: source=${source}, action=${action}, ` +
      `total=${plan.unregistered.totalCount}, deletable=${plan.unregistered.deletableCount}, ` +
      `protected=${plan.unregistered.protectedCount}`
  );
  return action;
}

export function createWholeRepairSelection(result: CheckResult): CheckRepairSelection {
  return {
    integrity: structuredClone(result.integrity),
    calibrateSpace: hasSpaceCalibrationChoice(result.space),
    deleteUnregistered: false,
  };
}

async function requestSelectiveRepairSelection(
  result: CheckResult
): Promise<CheckRepairSelection | null> {
  const issues = result.integrity;
  const choices: { name: string; value: string; checked: boolean }[] = [];
  if (issues.invalidProjects.length > 0) {
    choices.push({
      name: `清理 ${issues.invalidProjects.length} 个无效项目记录`,
      value: 'invalidProjects',
      checked: true,
    });
  }
  if (issues.danglingLinks.length > 0) {
    choices.push({
      name: `移除 ${issues.danglingLinks.length} 个悬挂链接`,
      value: 'danglingLinks',
      checked: true,
    });
  }
  if (issues.orphanLibraries.length > 0) {
    const size = formatSize(issues.orphanLibraries.reduce((sum, lib) => sum + lib.size, 0));
    choices.push({
      name: `处理 ${issues.orphanLibraries.length} 个孤立库 (${size})`,
      value: 'orphanLibraries',
      checked: true,
    });
  }
  if (issues.staleReferences.length > 0) {
    choices.push({
      name: `移除 ${issues.staleReferences.length} 个失效引用`,
      value: 'staleReferences',
      checked: true,
    });
  }
  if (issues.corruptedStores.length > 0) {
    choices.push({
      name: `清除 ${issues.corruptedStores.length} 个损坏的 Store 条目`,
      value: 'corruptedStores',
      checked: true,
    });
  }
  if (issues.legacyIntegrityStores.length > 0) {
    info(`历史完整性记录 (${issues.legacyIntegrityStores.length}，使用时更新):`);
    for (const item of issues.legacyIntegrityStores) {
      hint(`  - ${item.libName}/${item.commit.slice(0, 7)}/${item.platform}`);
    }
    blank();
  }
  if (issues.unknownIntegrityStores.length > 0) {
    info(`未知完整性版本 (${issues.unknownIntegrityStores.length}，已停止自动处理):`);
    for (const item of issues.unknownIntegrityStores) {
      hint(
        `  - ${item.libName}/${item.commit.slice(0, 7)}/${item.platform}: v${item.integrityVersion}`
      );
    }
    blank();
  }
  if (hasSpaceCalibrationChoice(result.space)) {
    choices.push({
      name: `校准 ${result.space.issues.length} 个空间差异`,
      value: 'spaceCalibration',
      checked: true,
    });
  }
  if (choices.length === 0) {
    success('没有可修复的问题');
    return null;
  }
  blank();
  const selected = await checkboxWithCancel({ message: '选择要修复的问题:', choices });
  if (selected === PROMPT_CANCELLED) {
    info('已取消');
    return null;
  }
  if (selected.length === 0) {
    info('未选择任何问题');
    return null;
  }
  const integrity = emptyIntegritySelection();
  integrity.invalidProjects = selected.includes('invalidProjects')
    ? structuredClone(issues.invalidProjects)
    : [];
  integrity.danglingLinks = selected.includes('danglingLinks')
    ? structuredClone(issues.danglingLinks)
    : [];
  integrity.orphanLibraries = selected.includes('orphanLibraries')
    ? structuredClone(issues.orphanLibraries)
    : [];
  integrity.staleReferences = selected.includes('staleReferences')
    ? structuredClone(issues.staleReferences)
    : [];
  integrity.corruptedStores = selected.includes('corruptedStores')
    ? structuredClone(issues.corruptedStores)
    : [];
  const calibrateSpace = selected.includes('spaceCalibration');
  const unregisteredAction = await chooseUnregisteredAction(
    result.space,
    calibrateSpace,
    'selective'
  );
  if (unregisteredAction == null) return null;
  const selection = {
    integrity,
    calibrateSpace,
    deleteUnregistered: unregisteredAction === 'delete-unreferenced',
  };
  debug(
    `[check] 结构化选择返回: source=selective, selected=${selected.join(',')}, ` +
      `calibrateSpace=${selection.calibrateSpace}, ` +
      `unregisteredAction=${selection.deleteUnregistered ? 'delete-unreferenced' : 'keep'}`
  );
  return selection;
}

/** 展示层完成菜单、复选和未登记整体动作选择，仅向命令层返回结构化选择。 */
export async function requestInteractiveRepairSelection(
  result: CheckResult
): Promise<CheckRepairSelection | null> {
  while (true) {
    blank();
    const action = await selectWithCancel({
      message: '选择操作',
      choices: [
        { name: '修复所有可修复问题', value: 'fix-all' as const },
        { name: '选择性修复', value: 'select' as const },
        { name: '查看详情', value: 'detail' as const },
        { name: colorize('← 退出', 'dim'), value: 'exit' as const },
      ],
    });
    if (action === PROMPT_CANCELLED) {
      info('已取消');
      return null;
    }
    debug(`[check] 交互操作: action=${action}`);
    if (action === 'detail') {
      showDetails(result);
      continue;
    }
    if (action === 'exit') return null;
    if (action === 'select') return requestSelectiveRepairSelection(result);

    const selection = createWholeRepairSelection(result);
    const unregisteredAction = await chooseUnregisteredAction(
      result.space,
      selection.calibrateSpace,
      'fix-all'
    );
    if (unregisteredAction == null) return null;
    selection.deleteUnregistered = unregisteredAction === 'delete-unreferenced';
    debug(
      `[check] 结构化选择返回: source=fix-all, ` +
        `calibrateSpace=${selection.calibrateSpace}, ` +
        `unregisteredAction=${selection.deleteUnregistered ? 'delete-unreferenced' : 'keep'}`
    );
    return selection;
  }
}

export async function confirmRepairExecution(targets: string[]): Promise<boolean> {
  const confirmed = await confirmWithCancel({
    message: `确认处理${targets.join('和')}?`,
    default: false,
  });
  if (confirmed === PROMPT_CANCELLED || !confirmed) {
    info('已取消修复');
    debug('[check] 修复确认结果: confirmed=false, businessChanges=none');
    return false;
  }
  return true;
}
