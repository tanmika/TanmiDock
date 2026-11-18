/**
 * cache 命令组。
 *
 * - `td cache prune`：一次性回收可以安全删除的缓存内容，不受 cleanStrategy 影响。
 *   与 td clean（按策略清理）并存；修复类问题仍由 td check 处理。
 */
import { Command } from 'commander';
import { ensureInitialized } from '../core/guard.js';
import {
  executePrune,
  isPrunePlanEmpty,
  preparePrune,
  type PruneExecutionResult,
  type PrunePlan,
} from '../core/prune/coordinator.js';
import type { CleanupPlan, SpaceAmount } from '../core/space/types.js';
import { formatSize } from '../utils/disk.js';
import { blank, error, hint, info, separator, success, title, warn } from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { confirmAction, PROMPT_CANCELLED } from '../utils/prompt.js';
import { createSpaceProgressRenderer } from './check-presentation.js';

interface PruneOptions {
  dryRun?: boolean;
  force?: boolean;
}

function formatAmount(amount: SpaceAmount): string {
  if (amount.quality === 'partial' && amount.bytes === 0) return '容量未知';
  const prefix = amount.quality === 'exact' ? '' : '约 ';
  return `${prefix}${formatSize(amount.bytes)}`;
}

function countCommits(plan: CleanupPlan): number {
  return new Set(plan.groups.map((group) => `${group.id.libName}\0${group.id.commit}`)).size;
}

function previewPaths(paths: string[], limit = 3): string {
  const shown = paths.slice(0, limit).join(', ');
  return paths.length > limit ? `${shown} 等` : shown;
}

export function renderPrunePlan(plan: PrunePlan): void {
  const { references } = plan;
  blank();
  title('将清理:');

  const projectLines: string[] = [];
  if (references.removedProjects.length > 0) {
    projectLines.push(
      `项目已删除        ${references.removedProjects.length} 个  ` +
        previewPaths(references.removedProjects.map((item) => item.path))
    );
  }
  if (references.abandonedProjects.length > 0) {
    projectLines.push(
      `依赖已全部失效    ${references.abandonedProjects.length} 个项目  ` +
        previewPaths(references.abandonedProjects.map((item) => item.path))
    );
  }
  if (references.prunedProjects.length > 0) {
    const dependencyCount = references.prunedProjects.reduce(
      (sum, item) => sum + item.dependencies.length,
      0
    );
    projectLines.push(
      `依赖已失效        ${references.prunedProjects.length} 个项目 ${dependencyCount} 条依赖  ` +
        previewPaths(references.prunedProjects.map((item) => item.path))
    );
  }
  if (references.staleReferenceCount > 0) {
    projectLines.push(`失效引用          ${references.staleReferenceCount} 条`);
  }
  if (projectLines.length > 0) {
    info('  项目引用核对:');
    for (const line of projectLines) info(`    ${line}`);
  }

  if (plan.orphanPlan.groups.length > 0 || plan.unregisteredPlan.groups.length > 0) {
    const parts: string[] = [];
    if (plan.orphanPlan.groups.length > 0) {
      parts.push(`版本目录 ${countCommits(plan.orphanPlan)} 个 (${formatAmount(plan.orphanPlan.expectedRelease)})`);
    }
    if (plan.unregisteredPlan.groups.length > 0) {
      parts.push(
        `平台目录 ${plan.unregisteredPlan.groups.length} 个 (${formatAmount(plan.unregisteredPlan.expectedRelease)})`
      );
    }
    info(`  未登记内容        ${parts.join('，')}`);
  }
  if (plan.unreferencedPlan.groups.length > 0) {
    info(
      `  无引用的库        ${countCommits(plan.unreferencedPlan)} 个版本 ` +
        `(${formatAmount(plan.unreferencedPlan.expectedRelease)})`
    );
  }
  if (plan.backups.targets.length > 0) {
    const bytes = plan.backups.targets.reduce((sum, target) => sum + target.bytes, 0);
    info(`  本地修改备份      ${plan.backups.targets.length} 份 (${formatSize(bytes)})`);
  }

  const kept: string[] = [];
  if (references.uncertainProjects.length > 0) {
    kept.push(
      `无法确认的项目 ${references.uncertainProjects.length} 个 (${previewPaths(
        references.uncertainProjects.map((item) => item.path)
      )})`
    );
  }
  if (references.uncertainDependencyCount > 0) {
    kept.push(`无法确认的依赖 ${references.uncertainDependencyCount} 条`);
  }
  if (plan.protectedUnregisteredCount > 0) {
    kept.push(`被项目链接引用的未登记平台 ${plan.protectedUnregisteredCount} 个`);
  }
  if (plan.protectedIntegrityCommits > 0) {
    kept.push(`未知完整性版本 ${plan.protectedIntegrityCommits} 个`);
  }
  if (plan.unknownContentCommits > 0) {
    kept.push(`包含无法识别条目的版本 ${plan.unknownContentCommits} 个`);
  }
  if (plan.backups.ignored.length > 0) {
    kept.push(`backups 中无法识别的文件 ${plan.backups.ignored.length} 个`);
  }
  if (kept.length > 0) {
    blank();
    info('保留 (不处理):');
    for (const line of kept) hint(`  - ${line}`);
    if (plan.protectedIntegrityCommits > 0 || plan.unknownContentCommits > 0) {
      hint('  运行 td check 查看详情');
    }
  }

  const warnings = [
    ...plan.orphanPlan.warnings,
    ...plan.unregisteredPlan.warnings,
    ...plan.unreferencedPlan.warnings,
  ];
  for (const message of warnings) warn(`[space] ${message}`);

  if (references.removedProjects.length > 0 || references.abandonedProjects.length > 0) {
    blank();
    warn('如果项目只是移动了位置，请先在新位置执行 td link，否则清理后新位置的链接会失效');
  }
  blank();
  info(`预计释放: ${formatAmount(plan.expectedRelease)}`);
}

export function renderPruneResult(result: PruneExecutionResult): void {
  blank();
  const lines: Array<[string, typeof result.orphan]> = [
    ['未登记版本目录', result.orphan],
    ['未登记平台目录', result.unregistered],
    ['无引用的库', result.unreferenced],
  ];
  for (const [label, executed] of lines) {
    if (!executed) continue;
    const text =
      `${label}: 删除 ${executed.succeeded.length} 项，释放 ${formatAmount(executed.released)}` +
      (executed.failed.length > 0 ? `，失败 ${executed.failed.length} 项` : '');
    if (executed.failed.length > 0) warn(text);
    else success(text);
    for (const failure of executed.failed) {
      warn(`  - ${failure.id.libName}/${failure.id.commit.slice(0, 7)}: ${failure.message}`);
    }
  }
  if (result.backups.removed.length > 0) {
    success(`本地修改备份: 删除 ${result.backups.removed.length} 份`);
  }
  for (const failure of result.backups.failed) {
    warn(`  - 备份 ${failure.target.path}: ${failure.message}`);
  }
  if (result.stoppedAt) {
    error(`清理在 ${result.stoppedAt.stage} 步骤停止: ${result.stoppedAt.message}`);
  }
  blank();
  info(`共释放: ${formatAmount(result.released)}`);
}

function isInteractiveTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export async function runCachePrune(options: PruneOptions): Promise<void> {
  const dryRun = options.dryRun === true;
  info('扫描项目与 Store...');
  const progress = createSpaceProgressRenderer('正在审计 Store 空间');
  let plan: PrunePlan;
  try {
    plan = await preparePrune({ dryRun, onProgress: progress.update });
  } finally {
    progress.close();
  }
  if (plan.recoveredCleanupGroups > 0) {
    info(`恢复了 ${plan.recoveredCleanupGroups} 个中断清理记录`);
  }
  if (isPrunePlanEmpty(plan)) {
    success('没有需要清理的内容');
    return;
  }
  renderPrunePlan(plan);

  if (dryRun) {
    blank();
    hint('运行 td cache prune 执行清理');
    return;
  }
  if (!options.force) {
    if (!isInteractiveTerminal()) {
      blank();
      error('非交互环境需要确认，确认清理内容后加 --force 执行');
      process.exitCode = 1;
      return;
    }
    blank();
    const confirmed = await confirmAction('确认清理?', false);
    if (confirmed === PROMPT_CANCELLED || !confirmed) {
      info('已取消清理');
      return;
    }
  }

  blank();
  separator();
  info('正在清理...');
  const result = await executePrune(plan);
  renderPruneResult(result);
  const hasFailure =
    result.stoppedAt !== undefined ||
    result.backups.failed.length > 0 ||
    [result.orphan, result.unregistered, result.unreferenced].some(
      (item) => item !== undefined && item.status !== 'completed'
    );
  if (hasFailure) process.exitCode = 1;
}

export function createCacheCommand(): Command {
  const cache = new Command('cache').description('管理本机依赖缓存');
  cache
    .command('prune')
    .description('清理所有可以安全删除的缓存内容（不受 cleanStrategy 影响）')
    .option('--dry-run', '只显示将要清理的内容')
    .option('--force', '跳过确认')
    .addHelpText(
      'after',
      `
清理内容:
  - 项目引用核对: 已删除的项目、已失效的依赖登记、失效引用
  - Store 中未登记的版本目录与平台目录（被项目链接引用的保留）
  - 所有无项目引用的库
  - td link --force 留下的本地修改备份 (~/.tanmi-dock/backups)

不处理（请使用 td check）:
  项目内失效链接、Store 内容损坏、空间登记校准、无法识别的条目、未知完整性版本

示例:
  td cache prune --dry-run   预览将要清理的内容
  td cache prune             确认后清理
  td cache prune --force     跳过确认直接清理`
    )
    .action(async (options: PruneOptions) => {
      await ensureInitialized();
      try {
        if (options.dryRun) await runCachePrune(options);
        else await withGlobalLock(() => runCachePrune(options));
      } catch (err) {
        error((err as Error).message);
        process.exit(1);
      }
    });
  return cache;
}

export default createCacheCommand;
