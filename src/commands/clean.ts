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
import type { CleanStrategy } from '../types/index.js';
import { formatSize } from '../utils/disk.js';
import {
  debug,
  error,
  info,
  warn,
  success,
  hint,
  blank,
  separator,
  title,
  withStdoutLogsSuppressed,
} from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { confirmAction, checkboxSelect, PROMPT_CANCELLED } from '../utils/prompt.js';
import { CommandFailure, EXIT_CODES, toCommandFailure } from '../utils/exit-codes.js';
import { cleanupExecutionJson, cleanupPlanJson } from './cleanup-json.js';

/** 创建 clean 命令。 */
export function createCleanCommand(): Command {
  return new Command('clean')
    .description('清理无引用的库')
    .option('--dry-run', '只显示将要清理的内容')
    .option('--force', '跳过确认')
    .option('--strategy <name>', '本次使用的清理策略: unreferenced/unused/capacity/manual（不修改配置）')
    .option('--unused-days <days>', '本次按"无引用超过 N 天"清理，隐含 unused 策略（不修改配置）')
    .option('--json', '以 JSON 输出清理计划或结果（需配合 --dry-run 或 --force）')
    .addHelpText(
      'after',
      `
未指定 --strategy / --unused-days 时使用配置中的 cleanStrategy 与 unusedDays。

示例:
  td clean                              按配置策略清理
  td clean --dry-run                    只显示将要清理的内容
  td clean --unused-days 14 --dry-run   预览无引用超过 14 天的库
  td clean --unused-days 14 --force     清理无引用超过 14 天的库
  td clean --strategy unreferenced --dry-run --json   输出清理计划 (程序调用)`
    )
    .action(async (options: CleanOptions) => {
      const runCleanCommand = async (): Promise<void> => {
        try {
          resolveCleanOverrides(options);
          await ensureInitialized();
          if (options.dryRun) await cleanLibraries(options);
          else await withGlobalLock(() => cleanLibraries(options));
        } catch (err) {
          const failure = toCommandFailure(err);
          error(failure.message);
          process.exit(failure.exitCode);
        }
      };
      if (options.json) await withStdoutLogsSuppressed(runCleanCommand);
      else await runCleanCommand();
    });
}

export interface CleanOptions {
  dryRun?: boolean;
  force?: boolean;
  /** 本次使用的清理策略，不写入配置。 */
  strategy?: string;
  /** 本次 unused 策略的天数阈值，不写入配置；未指定 strategy 时隐含 unused。 */
  unusedDays?: string | number;
  /** 在标准输出写入机器可读结果，其他日志不写标准输出。 */
  json?: boolean;
}

interface CleanOverrides {
  strategy?: CleanStrategy;
  unusedDays?: number;
}

interface SelectionBuildResult {
  selections: CleanupSelection[];
  strategyName: string;
  allowUnknownContent: boolean;
  /** unused 策略下无引用但尚未达到天数的平台。 */
  pending: UnusedPlatformState[];
  /** unused 策略下无引用但缺少 unlinkedAt、无法判断时长的平台。 */
  unknownUnlinkedAt: UnusedPlatformState[];
}

interface UnusedPlatformState {
  libName: string;
  commit: string;
  platform: string;
  storeKey: string;
  registeredBytes: number;
  unlinkedAt?: number;
  daysLeft?: number;
}

/** 校验单次策略参数；与配置组合后的最终策略由 cleanLibraries 决定。 */
export function resolveCleanOverrides(options: CleanOptions): CleanOverrides {
  const overrides: CleanOverrides = {};
  if (options.strategy !== undefined) {
    if (!config.isValidCleanStrategy(options.strategy)) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: `无效的 --strategy 值: ${options.strategy}，有效值: unreferenced, unused, manual, capacity`,
      });
    }
    overrides.strategy = options.strategy;
  }
  if (options.unusedDays !== undefined) {
    const raw = String(options.unusedDays).trim();
    if (!/^\d+$/.test(raw) || Number(raw) < 1) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: `无效的 --unused-days 值: ${options.unusedDays}，需要正整数`,
      });
    }
    if (overrides.strategy !== undefined && overrides.strategy !== 'unused') {
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: `--unused-days 只适用于 unused 策略，不能与 --strategy ${overrides.strategy} 同时使用`,
      });
    }
    overrides.strategy = 'unused';
    overrides.unusedDays = Number(raw);
  }
  if (options.json) {
    if (overrides.strategy === 'manual') {
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: 'manual 策略需要交互选择，不能与 --json 同时使用',
      });
    }
    if (!options.dryRun && !options.force) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.MISUSE,
        message: '--json 需要配合 --dry-run 或 --force 使用',
      });
    }
  }
  return overrides;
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
  if (selectedTargets.length === 0) {
    return {
      selections: [],
      strategyName: 'manual',
      allowUnknownContent: false,
      pending: [],
      unknownUnlinkedAt: [],
    };
  }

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
    pending: [],
    unknownUnlinkedAt: [],
  };
}

async function buildSelections(
  candidates: CleanupCandidate[],
  cleanStrategy: string,
  unusedDays: number
): Promise<SelectionBuildResult | null> {
  if (cleanStrategy === 'manual') return buildManualSelections(candidates);
  if (cleanStrategy === 'unused') {
    const now = Date.now();
    const threshold = now - unusedDays * 86400000;
    const pending: UnusedPlatformState[] = [];
    const unknownUnlinkedAt: UnusedPlatformState[] = [];
    for (const candidate of candidates) {
      for (const platform of candidate.platforms) {
        if (platform.referenceStatus !== 'unreferenced') continue;
        const state: UnusedPlatformState = {
          libName: candidate.id.libName,
          commit: candidate.id.commit,
          platform: platform.platform,
          storeKey: platform.storeKey,
          registeredBytes: platform.registeredBytes,
        };
        if (platform.unlinkedAt == null) {
          // 旧数据或从未被引用的条目没有 unlinkedAt，无法判断无引用时长，unused 策略不清理。
          unknownUnlinkedAt.push(state);
        } else if (platform.unlinkedAt >= threshold) {
          pending.push({
            ...state,
            unlinkedAt: platform.unlinkedAt,
            daysLeft: Math.ceil((platform.unlinkedAt + unusedDays * 86400000 - now) / 86400000),
          });
        }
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
      pending,
      unknownUnlinkedAt,
    };
  }
  const unreferenced = buildUnreferencedSelectionSummary(candidates);
  return {
    selections: unreferenced.selections,
    strategyName: cleanStrategy === 'capacity' ? 'capacity' : 'unreferenced',
    allowUnknownContent: false,
    pending: [],
    unknownUnlinkedAt: [],
  };
}

function renderUnusedStates(selection: SelectionBuildResult): void {
  if (selection.pending.length > 0) {
    blank();
    info(`无引用但尚未达到清理条件的库 (${selection.pending.length} 个):`);
    for (const item of selection.pending) {
      hint(`  - ${item.libName}/${item.commit.slice(0, 7)}/${item.platform} - 还剩 ${item.daysLeft} 天`);
    }
  }
  if (selection.unknownUnlinkedAt.length > 0) {
    blank();
    info(
      `无引用但缺少无引用时间记录的库 (${selection.unknownUnlinkedAt.length} 个)，unused 策略不会清理:`
    );
    for (const item of selection.unknownUnlinkedAt) {
      hint(`  - ${item.libName}/${item.commit.slice(0, 7)}/${item.platform}`);
    }
    hint('需要清理时可运行: td clean --strategy unreferenced');
  }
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

/**
 * clean 的机器可读结果。status：
 * nothing-to-clean 没有符合策略的目标；no-safe-target 目标均被安全检查排除；
 * planned dry-run 计划；cancelled 用户取消；completed / partial 执行结果。
 */
type CleanJsonStatus =
  | 'nothing-to-clean'
  | 'no-safe-target'
  | 'planned'
  | 'cancelled'
  | 'completed'
  | 'partial';

/** 执行清理。非 dry-run 调用方必须持有全局锁；JSON 模式由公开入口建立输出上下文。 */
export async function cleanLibraries(options: CleanOptions): Promise<void> {
  if (options.json) {
    await withStdoutLogsSuppressed(() => cleanLibrariesInternal(options));
    return;
  }
  await cleanLibrariesInternal(options);
}

async function cleanLibrariesInternal(options: CleanOptions): Promise<void> {
  const overrides = resolveCleanOverrides(options);
  const dryRun = options.dryRun === true;
  const cfg = await config.load({ migrate: !dryRun });
  if (!cfg) throw new Error('配置文件不存在，请先运行 tanmi-dock init');
  if (dryRun && config.checkConfigVersion(cfg) === 'migrate') {
    throw new Error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
  }
  const cleanStrategy = overrides.strategy ?? cfg.cleanStrategy ?? 'unreferenced';
  const unusedDays = overrides.unusedDays ?? cfg.unusedDays ?? 30;
  debug(
    `[clean] 策略解析: strategy=${cleanStrategy}, source=${overrides.strategy ? 'cli' : 'config'}, ` +
      `unusedDays=${unusedDays}, unusedDaysSource=${overrides.unusedDays !== undefined ? 'cli' : 'config'}, ` +
      `dryRun=${dryRun}, json=${options.json === true}`
  );
  const report: Record<string, unknown> = {
    command: 'clean',
    dryRun,
    strategy: cleanStrategy,
    strategySource: overrides.strategy ? 'cli' : 'config',
    ...(cleanStrategy === 'unused'
      ? { unusedDays, unusedDaysSource: overrides.unusedDays !== undefined ? 'cli' : 'config' }
      : {}),
  };
  const finish = (status: CleanJsonStatus, extra: Record<string, unknown> = {}): void => {
    if (!options.json) return;
    console.log(JSON.stringify({ ...report, status, ...extra }, null, 2));
  };

  const preparation = dryRun
    ? undefined
    : await new WriteRecoveryCoordinator().prepare({ command: 'clean' });
  const storePath = preparation?.storePath ?? cfg.storePath;
  const registry = preparation?.registry
    ?? await openRegistryReadOnly({ command: 'clean-dry-run' });
  const spaceService = new SpaceService(registry, storePath);
  const executor = spaceService.createCleanupExecutor();

  info('扫描 Store...');
  if (!dryRun) {
    if (preparation && preparation.recoveredCleanupGroups > 0) {
      info(`恢复了 ${preparation.recoveredCleanupGroups} 个中断清理记录`);
    }
  } else {
    debug('[space] dry-run 跳过清理日志恢复，保证预演过程无写入');
  }

  if (dryRun) {
    const staleProjectCount = (await registry.findStaleProjects()).length;
    report.staleProjects = staleProjectCount;
    if (staleProjectCount > 0) info(`将清理 ${staleProjectCount} 个无效项目记录`);
  } else {
    const preserveStoreCommits = getUnknownIntegrityCommitKeys(registry.listStores());
    debug(
      `[clean] 失效引用清理开始: protectedCommits=${preserveStoreCommits.size}, ` +
      `action=preserve-unknown-integrity-registry`
    );
    const staleHashes = await registry.cleanStaleProjects({ preserveStoreCommits });
    const staleRefs = await registry.cleanStaleReferences({ preserveStoreCommits });
    report.staleProjects = staleHashes.length;
    report.staleReferences = staleRefs;
    if (staleHashes.length > 0) info(`清理了 ${staleHashes.length} 个无效项目记录`);
    if (staleRefs > 0) info(`清理了 ${staleRefs} 个失效引用`);
    if (staleHashes.length > 0 || staleRefs > 0) await registry.save();
  }

  const summary = await spaceService.buildSnapshot('summary');
  const candidates = spaceService.getCleanupCandidates(summary);
  const selectionResult = await buildSelections(candidates, cleanStrategy, unusedDays);
  if (!selectionResult) return;
  if (cleanStrategy === 'unused') {
    report.pending = selectionResult.pending;
    report.unknownUnlinkedAt = selectionResult.unknownUnlinkedAt;
    renderUnusedStates(selectionResult);
  }
  if (selectionResult.selections.length === 0) {
    success(cleanStrategy === 'manual' ? '未选择任何库' : '没有需要清理的库');
    finish('nothing-to-clean', { plan: null, result: null });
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
    finish('no-safe-target', { plan: cleanupPlanJson(plan), result: null });
    return;
  }
  renderPlan(plan, selectionResult.strategyName);

  if (dryRun) {
    blank();
    hint('运行 tanmi-dock clean 执行清理');
    finish('planned', { plan: cleanupPlanJson(plan), result: null });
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
      finish('cancelled', { plan: cleanupPlanJson(plan), result: null });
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
  finish(result.status === 'completed' ? 'completed' : 'partial', {
    plan: cleanupPlanJson(plan),
    result: cleanupExecutionJson(result),
  });
}

export default createCleanCommand;
