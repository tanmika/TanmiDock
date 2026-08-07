/**
 * check 命令 - 健康检查（合并 doctor/verify/repair）
 */
import { Command } from 'commander';
import * as config from '../core/config.js';
import { collectCheckResult } from '../core/check/collector.js';
import { inspectCorruptedStores } from '../core/check/integrity-inspector.js';
import type {
  CheckResult,
  CollectOptions,
  IntegrityRepairResult,
  IntegrityIssue,
} from '../core/check/types.js';
import {
  coordinateConfirmedRepair,
  coordinateCorruptedStoreRepair,
  coordinateCheckCollection,
} from '../core/check/coordinator.js';
import { hasSpaceCalibrationChoice, integrityRepairCount } from '../core/check/repair-planner.js';
import { applyAllIssueFixes } from '../core/check/repair-executor.js';
import {
  info,
  success,
  error,
  hint,
  blank,
  separator,
  debug,
  withStdoutLogsSuppressed,
} from '../utils/logger.js';
import {
  confirmRepairExecution,
  createCheckProgressRenderer,
  createSpaceProgressRenderer,
  renderReport,
  renderCheckNotice,
  renderRepairCoordinationResult,
  renderRepairPresentation,
  renderUncachedDependencyHint,
  requestInteractiveRepairSelection,
} from './check-presentation.js';

interface CheckOptions {
  fix: boolean;
  dryRun: boolean;
  json: boolean;
  force: boolean;
  integrity: boolean;
}

// ============ 命令创建 ============

export function createCheckCommand(): Command {
  return new Command('check')
    .description('健康检查（环境诊断 + 数据一致性验证）')
    .option('--fix', '直接修复所有可修复问题')
    .option('--dry-run', '只显示问题，不修复')
    .option('--json', '输出 JSON 格式')
    .option('--force', '跳过确认')
    .option('--integrity', '校验 Store 文件完整性（fileCount + contentHash）')
    .action(async (options: CheckOptions) => {
      await runCheck(options);
    });
}

// ============ 主流程 ============

async function runCheck(options: CheckOptions): Promise<void> {
  if (options.json) {
    await withStdoutLogsSuppressed(() => runCheckInternal(options));
    return;
  }
  await runCheckInternal(options);
}

async function runCheckInternal(options: CheckOptions): Promise<void> {
  debug(
    `[check] 命令输入: fix=${options.fix}, dryRun=${options.dryRun}, json=${options.json}, force=${options.force}, integrity=${options.integrity}`
  );
  if (options.dryRun) {
    const cfg = await config.load({ migrate: false });
    if (cfg && config.checkConfigVersion(cfg) === 'migrate') {
      error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
      return;
    }
  }
  const result = await coordinateCheckCollection({
    readOnly: options.dryRun,
    integrity: options.integrity,
    onProgress: options.json ? undefined : createCheckProgressRenderer(),
    onNotice: options.json ? undefined : renderCheckNotice,
  });

  // JSON 输出
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  // 渲染报告
  renderReport(result);

  const hasIntegrityIssues = result.summary.integrityIssues > 0;
  const hasReportedIssues = hasIntegrityIssues || result.summary.spaceIssues > 0;
  const hasRepairableIssues =
    integrityRepairCount(result.integrity) > 0 || hasSpaceCalibrationChoice(result.space);
  const hasEnvErrors = result.summary.envErrors > 0;

  // dry-run 模式
  if (options.dryRun) {
    if (hasRepairableIssues) {
      blank();
      hint('运行 td check --fix 修复可修复问题');
    }
    return;
  }

  // 环境错误无法修复
  if (hasEnvErrors) {
    blank();
    error('存在环境错误，请先解决环境问题');
    return;
  }

  // 无问题
  if (!hasRepairableIssues) {
    if (hasReportedIssues) {
      debug('[check] 检查结果只包含无自动修复动作的问题');
    }
    return;
  }

  // --fix 模式：直接修复
  if (options.fix) {
    await fixAllIssues(result.integrity, result.space, {
      force: options.force,
      calibrateSpace: hasSpaceCalibrationChoice(result.space),
      deleteUnregistered: false,
      verifyStoreIntegrity: options.integrity,
    });
    renderUncachedDependencyHint(result.integrity);
    return;
  }

  // 交互模式
  await interactiveCheck(result, options);
}

// ============ 交互式修复 ============

async function interactiveCheck(result: CheckResult, options: CheckOptions): Promise<void> {
  const selection = await requestInteractiveRepairSelection(result);
  if (!selection) return;
  await fixAllIssues(selection.integrity, result.space, {
    force: options.force,
    calibrateSpace: selection.calibrateSpace,
    deleteUnregistered: selection.deleteUnregistered,
    verifyStoreIntegrity: options.integrity,
  });
  renderUncachedDependencyHint(result.integrity);
}

// ============ 修复执行 ============

interface FixOptions {
  force: boolean;
  calibrateSpace: boolean;
  deleteUnregistered: boolean;
  verifyStoreIntegrity: boolean;
}

async function fixAllIssues(
  issues: IntegrityIssue,
  space: CheckResult['space'],
  options: FixOptions
): Promise<void> {
  const totalIssues = integrityRepairCount(issues);
  const spaceIssueCount = options.calibrateSpace ? space.issues.length : 0;
  if (totalIssues === 0 && spaceIssueCount === 0) {
    success('没有需要修复的问题');
    return;
  }
  debug(
    `[check] 修复请求: integrityIssues=${totalIssues}, calibrateSpace=${options.calibrateSpace}, ` +
      `reportedSpaceIssues=${spaceIssueCount}, ` +
      `unregisteredAction=${options.deleteUnregistered ? 'delete-unreferenced' : 'keep'}, ` +
      `force=${options.force}, sourceSnapshot=${space.snapshotId ?? 'none'}`
  );
  if (!options.force) {
    blank();
    const targets = [
      ...(totalIssues > 0 ? [`${totalIssues} 个数据问题`] : []),
      ...(spaceIssueCount > 0 ? [`${spaceIssueCount} 个空间差异`] : []),
    ];
    if (!(await confirmRepairExecution(targets))) return;
  }
  debug(
    `[check] 修复确认结果: confirmed=true, integrityIssues=${totalIssues}, ` +
      `spaceIssues=${spaceIssueCount}, next=lock-and-revalidate`
  );
  blank();
  separator();
  info('正在修复...');
  blank();

  const planningProgress = createSpaceProgressRenderer('正在重新核对空间差异');
  const calibrationProgress = {
    'validate-plan': createSpaceProgressRenderer('正在验证校准计划'),
    'verify-result': createSpaceProgressRenderer('正在验证校准结果'),
  } as const;
  let coordination: Awaited<ReturnType<typeof coordinateConfirmedRepair>> | undefined;
  try {
    coordination = await coordinateConfirmedRepair(issues, space, {
      calibrateSpace: options.calibrateSpace,
      deleteUnregistered: options.deleteUnregistered,
      verifyStoreIntegrity: options.verifyStoreIntegrity,
      onSpaceProgress: planningProgress.update,
      onCalibrationProgress: (stage, progress) => calibrationProgress[stage].update(progress),
    });
  } finally {
    planningProgress.close();
    calibrationProgress['validate-plan'].close();
    calibrationProgress['verify-result'].close();
  }
  if (coordination) {
    renderRepairCoordinationResult(coordination);
    if (coordination.status !== 'completed') process.exitCode = 1;
  }
}

// ============ 兼容导出（供测试使用）============

/**
 * 验证完整性（兼容旧 verify 命令）
 */
export async function verifyIntegrity(): Promise<void> {
  const result = await collectCheckResult();
  renderReport(result);
}

export async function collectCheckResultForTest(options?: CollectOptions): Promise<CheckResult> {
  return collectCheckResult(options);
}

export async function runCheckForTest(options: CheckOptions): Promise<void> {
  await runCheck(options);
}

export async function interactiveCheckForTest(
  result: CheckResult,
  options: CheckOptions
): Promise<void> {
  await interactiveCheck(result, options);
}

export async function applyAllIssueFixesForTest(
  issues: IntegrityIssue
): Promise<IntegrityRepairResult> {
  const presentation: Awaited<ReturnType<typeof coordinateConfirmedRepair>>['presentation'] = [];
  const result = await applyAllIssueFixes(issues, undefined, presentation);
  renderRepairPresentation(presentation);
  if (
    result.failed > 0 ||
    result.registrySaved === false ||
    (result.cleanupInterruptions ?? 0) > 0
  ) {
    process.exitCode = 1;
  }
  return result;
}

/**
 * 修复问题（兼容旧 repair 命令）
 */
export async function repairIssues(options: { dryRun: boolean; force: boolean }): Promise<void> {
  const result = await collectCheckResult();

  // 渲染报告
  renderReport(result);

  const hasIssues = result.summary.integrityIssues > 0 || hasSpaceCalibrationChoice(result.space);

  if (!hasIssues) {
    return;
  }

  if (options.dryRun) {
    blank();
    hint('运行 td check --fix 修复可修复问题');
    return;
  }

  await fixAllIssues(result.integrity, result.space, {
    force: options.force,
    calibrateSpace: hasSpaceCalibrationChoice(result.space),
    deleteUnregistered: false,
    verifyStoreIntegrity: false,
  });
  renderUncachedDependencyHint(result.integrity);
}

/**
 * 校验所有 Store 条目的文件完整性
 * 遍历 registry 中的 StoreEntry，校验 fileCount/contentHash
 * --integrity 模式下调用，非 --integrity 不执行
 *
 * @returns 损坏的 Store 条目列表
 */
export async function checkStoreIntegrity(): Promise<IntegrityIssue['corruptedStores']> {
  return inspectCorruptedStores();
}

/**
 * 修复损坏的 Store 条目
 * 清除损坏条目并从 Registry 中移除，使得下次 link 时重新下载
 *
 * @param corrupted 损坏条目列表
 */
export async function fixCorruptedStores(
  corrupted: IntegrityIssue['corruptedStores']
): Promise<void> {
  if (corrupted.length === 0) return;
  debug(
    `[check] 损坏 Store 修复请求: requested=${corrupted.length}, ` +
      `targets=${corrupted.map((item) => `${item.libName}:${item.commit}:${item.platform}`).join(',')}, ` +
      'state=awaiting-write-preparation'
  );
  const coordination = await coordinateCorruptedStoreRepair(corrupted);
  renderRepairPresentation(coordination.presentation);
  if (coordination.retained === 0) {
    renderRepairPresentation([
      { level: 'success', message: '损坏 Store 条目状态已变化，本次无需处理' },
    ]);
    return;
  }
  debug(
    `[check] 损坏 Store 修复执行完成: requested=${corrupted.length}, ` +
      `retained=${coordination.retained}, fixed=${coordination.result.fixed}, ` +
      `failed=${coordination.result.failed}, protected=${coordination.result.protected}, ` +
      `cleanupInterruptions=${coordination.result.cleanupInterruptions ?? 0}, ` +
      `registrySaved=${coordination.result.registrySaved !== false}, ` +
      `output=${coordination.result.failed > 0 || (coordination.result.cleanupInterruptions ?? 0) > 0 ? 'partial' : 'cleanup-finished'}`
  );
  if (
    coordination.result.failed > 0 ||
    coordination.result.registrySaved === false ||
    (coordination.result.cleanupInterruptions ?? 0) > 0
  ) {
    process.exitCode = 1;
  }
}

export default createCheckCommand;
