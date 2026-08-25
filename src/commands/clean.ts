/**
 * clean 命令 - 使用统一空间清单和清理计划删除 Store 内容。
 */
import { Command } from 'commander';
import { ensureInitialized } from '../core/guard.js';
import {
  openRegistryReadOnly,
} from '../core/registry-lifecycle.js';
import { WriteRecoveryCoordinator } from '../core/write-recovery-coordinator.js';
import * as config from '../core/config.js';
import { SpaceService } from '../core/space/service.js';
import { getUnknownIntegrityCommitKeys } from '../core/store-integrity.js';
import { buildUnreferencedSelectionSummary } from '../core/space/cleanup-selection.js';
import type {
  CleanupCandidate,
  CleanupCandidatePlatform,
  CleanupPlan,
  CleanupSelection,
  SpaceAmount,
} from '../core/space/types.js';
import { formatSize } from '../utils/disk.js';
import { debug, error, info, warn, success, hint, blank, separator, title } from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { confirmAction, checkboxSelect, PROMPT_CANCELLED } from '../utils/prompt.js';

/** 创建 clean 命令。 */
export function createCleanCommand(): Command {
  return new Command('clean')
    .description('清理无引用的库')
    .option('--dry-run', '只显示将要清理的内容')
    .option('--force', '跳过确认')
    .action(async (options) => {
      await ensureInitialized();
      try {
        if (options.dryRun) await cleanLibraries(options);
        else await withGlobalLock(() => cleanLibraries(options));
      } catch (err) {
        error((err as Error).message);
        process.exit(1);
      }
    });
}

interface CleanOptions {
  dryRun: boolean;
  force: boolean;
}

interface SelectionBuildResult {
  selections: CleanupSelection[];
  strategyName: string;
  allowUnknownContent: boolean;
}

function candidateKey(candidate: CleanupCandidate): string {
  return JSON.stringify([candidate.id.libName, candidate.id.commit]);
}

function formatAmount(amount: SpaceAmount): string {
  if (amount.quality === 'partial' && amount.bytes === 0) return '容量未知';
  const prefix = amount.quality === 'exact' ? '' : '约 ';
  return `${prefix}${formatSize(amount.bytes)}`;
}

function groupSelections(
  candidates: CleanupCandidate[],
  selectedPlatforms: Array<{ candidate: CleanupCandidate; platform?: string }>
): CleanupSelection[] {
  const grouped = new Map<string, { candidate: CleanupCandidate; platforms: Set<string>; all: boolean }>();
  for (const selected of selectedPlatforms) {
    const key = candidateKey(selected.candidate);
    const group = grouped.get(key) ?? {
      candidate: selected.candidate,
      platforms: new Set<string>(),
      all: false,
    };
    if (selected.platform == null) group.all = true;
    else group.platforms.add(selected.platform);
    grouped.set(key, group);
  }
  return [...grouped.values()].map(({ candidate, platforms, all }) => ({
    id: candidate.id,
    platforms: all || platforms.size === candidate.platforms.length ? 'all' : [...platforms],
  }));
}

function automaticSelections(
  candidates: CleanupCandidate[],
  predicate: (platform: CleanupCandidatePlatform) => boolean
): CleanupSelection[] {
  const selected: Array<{ candidate: CleanupCandidate; platform?: string }> = [];
  for (const candidate of candidates) {
    const matched = candidate.platforms.filter(predicate);
    for (const platform of matched) selected.push({ candidate, platform: platform.platform });
    // 保留旧版孤立 LibraryInfo 的登记清理能力；有未知磁盘内容时 Planner 会安全跳过。
    if (candidate.platforms.length === 0 && candidate.libraryRecordPresent) {
      selected.push({ candidate });
    }
  }
  return groupSelections(candidates, selected);
}

async function buildManualSelections(
  candidates: CleanupCandidate[]
): Promise<SelectionBuildResult | null> {
  const targets: Array<{ candidate: CleanupCandidate; platform?: string }> = [];
  const choices: Array<{ name: string; value: string; checked: boolean }> = [];

  for (const candidate of candidates) {
    if (candidate.platforms.length === 0) {
      const index = targets.push({ candidate }) - 1;
      choices.push({
        name: `${candidate.id.libName}/${candidate.id.commit.slice(0, 7)} (登记记录或未登记目录)`,
        value: String(index),
        checked: false,
      });
      continue;
    }
    for (let platformIndex = 0; platformIndex < candidate.platforms.length; platformIndex++) {
      const platform = candidate.platforms[platformIndex];
      const index = targets.push({ candidate, platform: platform.platform }) - 1;
      const sharedHint = platformIndex === 0 && candidate.sharedBytes > 0
        ? `，版本共享 ${formatSize(candidate.sharedBytes)} 随最后一个平台处理`
        : '';
      const status = platform.referenceStatus === 'uncertain'
        ? '引用状态无法确认'
        : platform.referencedBy.length === 0
          ? '无引用'
          : `被 ${platform.referencedBy.length} 个项目使用`;
      choices.push({
        name: `${candidate.id.libName}/${candidate.id.commit.slice(0, 7)}/${platform.platform} ${formatSize(platform.registeredBytes)} (${status}${sharedHint})`,
        value: String(index),
        checked: platform.referenceStatus === 'unreferenced',
      });
    }
  }

  if (choices.length === 0) return null;
  blank();
  const selectedValues = await checkboxSelect('选择要清理的库:', choices);
  if (selectedValues === PROMPT_CANCELLED) {
    info('已取消');
    return null;
  }
  const selectedTargets = selectedValues
    .map((value) => targets[Number(value)])
    .filter((target): target is { candidate: CleanupCandidate; platform?: string } => Boolean(target));
  if (selectedTargets.length === 0) return { selections: [], strategyName: 'manual', allowUnknownContent: false };

  const referenced = selectedTargets.filter((target) => {
    if (!target.platform) return false;
    return target.candidate.platforms
      .find((platform) => platform.platform === target.platform)!
      .referencedBy.length > 0;
  });
  if (referenced.length > 0) {
    blank();
    warn(`注意: ${referenced.length} 个平台仍被项目引用，删除后链接将失效`);
    const confirmed = await confirmAction('确定继续?', false);
    if (confirmed === PROMPT_CANCELLED || !confirmed) return null;
  }

  const selectedCandidates = new Set(selectedTargets.map((target) => candidateKey(target.candidate)));
  const containsUnknown = candidates.some(
    (candidate) => selectedCandidates.has(candidateKey(candidate)) && candidate.unknownChildren.length > 0
  );
  let allowUnknownContent = false;
  if (containsUnknown) {
    warn('选择中包含未登记内容，整版本删除会同时移除这些内容');
    const confirmed = await confirmAction('确认删除选中版本中的未登记内容?', false);
    if (confirmed === PROMPT_CANCELLED || !confirmed) return null;
    allowUnknownContent = true;
  }

  return {
    selections: groupSelections(candidates, selectedTargets),
    strategyName: 'manual',
    allowUnknownContent,
  };
}

async function buildSelections(
  candidates: CleanupCandidate[],
  cleanStrategy: string,
  unusedDays: number
): Promise<SelectionBuildResult | null> {
  if (cleanStrategy === 'manual') return buildManualSelections(candidates);
  if (cleanStrategy === 'unused') {
    const threshold = Date.now() - unusedDays * 86400000;
    const pending = candidates.flatMap((candidate) => candidate.platforms)
      .filter(
        (platform) =>
          platform.referenceStatus === 'unreferenced' &&
          platform.unlinkedAt != null &&
          platform.unlinkedAt >= threshold
      );
    if (pending.length > 0) {
      blank();
      info(`无引用但尚未达到清理条件的库 (${pending.length} 个):`);
      for (const platform of pending) {
        const daysLeft = Math.ceil((platform.unlinkedAt! + unusedDays * 86400000 - Date.now()) / 86400000);
        hint(`  - ${platform.platform} - 还剩 ${daysLeft} 天`);
      }
    }
    return {
      selections: automaticSelections(
        candidates,
        (platform) => platform.referenceStatus === 'unreferenced'
          && platform.unlinkedAt != null
          && platform.unlinkedAt < threshold
      ),
      strategyName: `unused (超过 ${unusedDays} 天)`,
      allowUnknownContent: false,
    };
  }
  const unreferenced = buildUnreferencedSelectionSummary(candidates);
  return {
    selections: unreferenced.selections,
    strategyName: cleanStrategy === 'capacity' ? 'capacity' : 'unreferenced',
    allowUnknownContent: false,
  };
}

function renderPlan(plan: CleanupPlan, strategyName: string): void {
  blank();
  title(`将清理 (${strategyName} 策略):`);
  for (const group of plan.groups) {
    const target = group.deleteKind === 'commit'
      ? `${group.id.libName}/${group.id.commit.slice(0, 7)} (完整版本)`
      : group.deleteKind === 'platform'
        ? `${group.id.libName}/${group.id.commit.slice(0, 7)}/${group.platform}`
        : group.deleteKind === 'shared'
          ? `${group.id.libName}/${group.id.commit.slice(0, 7)}/_shared`
        : `${group.id.libName}/${group.id.commit.slice(0, 7)} (失效记录)`;
    info(`  - ${target} (${formatAmount(group.expectedRelease)})`);
  }
  for (const warning of plan.warnings) warn(`[space] ${warning}`);
  blank();
  info(`预计释放: ${formatAmount(plan.expectedRelease)}`);
  debug(
    `[space] 清理计划: plan=${plan.id}, reason=${plan.reason}, groups=${plan.groups.length}, expected=${plan.expectedRelease.bytes}, quality=${plan.expectedRelease.quality}`
  );
}

/** 执行清理。调用方必须持有全局锁。 */
export async function cleanLibraries(options: CleanOptions): Promise<void> {
  const cfg = await config.load({ migrate: !options.dryRun });
  if (!cfg) throw new Error('配置文件不存在，请先运行 tanmi-dock init');
  if (options.dryRun && config.checkConfigVersion(cfg) === 'migrate') {
    throw new Error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
  }
  const cleanStrategy = cfg.cleanStrategy ?? 'unreferenced';
  const unusedDays = cfg.unusedDays ?? 30;
  const preparation = options.dryRun
    ? undefined
    : await new WriteRecoveryCoordinator().prepare({ command: 'clean' });
  const storePath = preparation?.storePath ?? cfg.storePath;
  const registry = preparation?.registry
    ?? await openRegistryReadOnly({ command: 'clean-dry-run' });
  const spaceService = new SpaceService(registry, storePath);
  const executor = spaceService.createCleanupExecutor();

  info('扫描 Store...');
  if (!options.dryRun) {
    if (preparation && preparation.recoveredCleanupGroups > 0) {
      info(`恢复了 ${preparation.recoveredCleanupGroups} 个中断清理记录`);
    }
  } else {
    debug('[space] dry-run 跳过清理日志恢复，保证预演过程无写入');
  }

  if (options.dryRun) {
    const staleProjectCount = (await registry.findStaleProjects()).length;
    if (staleProjectCount > 0) info(`将清理 ${staleProjectCount} 个无效项目记录`);
  } else {
    const preserveStoreCommits = getUnknownIntegrityCommitKeys(registry.listStores());
    debug(
      `[clean] 失效引用清理开始: protectedCommits=${preserveStoreCommits.size}, ` +
      `action=preserve-unknown-integrity-registry`
    );
    const staleHashes = await registry.cleanStaleProjects({ preserveStoreCommits });
    const staleRefs = await registry.cleanStaleReferences({ preserveStoreCommits });
    if (staleHashes.length > 0) info(`清理了 ${staleHashes.length} 个无效项目记录`);
    if (staleRefs > 0) info(`清理了 ${staleRefs} 个失效引用`);
    if (staleHashes.length > 0 || staleRefs > 0) await registry.save();
  }

  const summary = await spaceService.buildSnapshot('summary');
  const candidates = spaceService.getCleanupCandidates(summary);
  const selectionResult = await buildSelections(candidates, cleanStrategy, unusedDays);
  if (!selectionResult) return;
  if (selectionResult.selections.length === 0) {
    success(cleanStrategy === 'manual' ? '未选择任何库' : '没有需要清理的库');
    return;
  }

  const plan = await spaceService.buildCleanupPlan({
    reason: cleanStrategy === 'manual'
      ? 'manual'
      : cleanStrategy === 'unused'
        ? 'unused'
        : cleanStrategy === 'capacity'
          ? 'capacity'
          : 'unreferenced',
    selections: selectionResult.selections,
    requireUnreferenced: cleanStrategy !== 'manual',
    allowUnknownContent: selectionResult.allowUnknownContent,
  });
  if (plan.groups.length === 0) {
    for (const warning of plan.warnings) warn(`[space] ${warning}`);
    success('没有可安全清理的库');
    return;
  }
  renderPlan(plan, selectionResult.strategyName);

  if (options.dryRun) {
    blank();
    hint('运行 tanmi-dock clean 执行清理');
    return;
  }
  if (!options.force) {
    blank();
    const confirmed = await confirmAction(
      `确认执行计划 ${plan.id} 的 ${plan.groups.length} 项清理 (${formatAmount(plan.expectedRelease)})?`,
      false
    );
    if (confirmed === PROMPT_CANCELLED || !confirmed) {
      info('已取消清理');
      return;
    }
  }

  blank();
  separator();
  info(`正在执行清理计划 ${plan.id}...`);
  const result = await executor.execute(plan);
  blank();
  if (result.status === 'completed') {
    success(`清理完成: 删除 ${result.succeeded.length} 项，释放 ${formatAmount(result.released)}`);
  } else {
    warn(
      `清理部分完成: 成功 ${result.succeeded.length} 项，失败 ${result.failed.length} 项，释放 ${formatAmount(result.released)}`
    );
  }
}

export default createCleanCommand;
