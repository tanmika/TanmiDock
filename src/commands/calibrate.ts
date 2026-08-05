import { Command } from 'commander';
import { ensureInitialized } from '../core/guard.js';
import * as config from '../core/config.js';
import {
  openRegistryReadOnly,
  prepareRegistryForWrite,
} from '../core/registry-lifecycle.js';
import { SpaceService } from '../core/space/service.js';
import type { SpaceCalibrationPlan } from '../core/space/types.js';
import { formatSize } from '../utils/disk.js';
import { withGlobalLock } from '../utils/global-lock.js';
import {
  blank,
  debug,
  error,
  hint,
  info,
  separator,
  success,
  title,
  verboseJson,
  warn,
} from '../utils/logger.js';
import { confirmAction, PROMPT_CANCELLED, selectOption } from '../utils/prompt.js';

interface CalibrateOptions {
  dryRun: boolean;
  yes: boolean;
}

type UnregisteredChoice = 'keep' | 'delete-unreferenced';

function formatSignedSize(bytes: number): string {
  const sign = bytes > 0 ? '+' : bytes < 0 ? '-' : '';
  return `${sign}${formatSize(Math.abs(bytes))}`;
}

function renderPlan(plan: SpaceCalibrationPlan, choice: UnregisteredChoice): void {
  title('空间校准检查:');
  info(
    `  登记容量变化  ${plan.summary.changedCount} 项，合计 ${formatSignedSize(plan.summary.changedDifferenceBytes)}`
  );
  info(
    `  目录缺失      ${plan.summary.missingCount} 项，登记容量 ${formatSize(plan.summary.missingRegisteredBytes)}`
  );
  info(`  重复共享登记  ${plan.summary.duplicateSharedCount} 项`);
  info(
    `  未登记平台    ${plan.unregistered.totalCount} 项，合计 ${formatSize(plan.unregistered.totalBytes)}`
  );
  if (plan.unregistered.protectedCount > 0) {
    info(`  引用保护      ${plan.unregistered.protectedCount} 项`);
  }
  if (plan.protectedIntegrity.length > 0) {
    warn(`  版本保护      ${plan.protectedIntegrity.length} 个库版本使用未知完整性版本`);
  }
  info(`  系统文件      ${plan.summary.ignoredArtifactCount} 项，将忽略并保留`);
  blank();
  if (choice === 'delete-unreferenced') {
    info(
      `未登记平台处理: 删除 ${plan.unregistered.deletableCount} 项无项目引用内容，预计释放 ${formatSize(plan.unregistered.deletableBytes)}`
    );
  } else {
    info('未登记平台处理: 暂不处理');
  }
}

function hasMetadataActions(plan: SpaceCalibrationPlan): boolean {
  return plan.actions.length > 0;
}

async function chooseUnregisteredAction(
  plan: SpaceCalibrationPlan,
  options: CalibrateOptions
): Promise<UnregisteredChoice | null> {
  if (plan.unregistered.totalCount === 0 || options.dryRun || options.yes) return 'keep';
  blank();
  const choice = await selectOption<UnregisteredChoice>('未登记平台如何处理?', [
    {
      name: '暂不处理',
      value: 'keep',
      description: `保留全部 ${plan.unregistered.totalCount} 项内容`,
    },
    {
      name: '删除无项目引用的内容',
      value: 'delete-unreferenced',
      description: `删除 ${plan.unregistered.deletableCount} 项，保留 ${plan.unregistered.protectedCount} 项`,
    },
  ]);
  if (choice === PROMPT_CANCELLED) {
    info('已取消校准');
    return null;
  }
  return choice;
}

/** 执行一次空间校准。非 dry-run 调用方必须持有全局锁。 */
export async function calibrateStore(options: CalibrateOptions): Promise<void> {
  debug(`[space] 校准命令输入: dryRun=${options.dryRun}, yes=${options.yes}, source=td-calibrate`);
  const cfg = await config.load({ migrate: !options.dryRun });
  if (!cfg) throw new Error('配置文件不存在，请先运行 tanmi-dock init');
  if (options.dryRun && config.checkConfigVersion(cfg) === 'migrate') {
    throw new Error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
  }

  const registry = options.dryRun
    ? await openRegistryReadOnly({ command: 'calibrate-dry-run' })
    : (
        await prepareRegistryForWrite({
          command: 'calibrate',
          storeRoot: cfg.storePath,
        })
      ).registry;
  const service = new SpaceService(registry, cfg.storePath);
  const cleanupExecutor = service.createCleanupExecutor();
  if (!options.dryRun) {
    const recovered = await cleanupExecutor.recoverPending();
    if (recovered > 0) info(`恢复了 ${recovered} 个中断清理记录`);
  } else {
    debug('[space] 校准 dry-run 跳过配置迁移、登记迁移、清理恢复和全局写锁');
  }

  info('扫描 Store 并核对登记数据...');
  const snapshot = await service.buildSnapshot('audit');
  const plan = service.buildCalibrationPlan(snapshot);
  debug(
    `[space] 校准审计完成: plan=${plan.id}, snapshot=${snapshot.id}, changed=${plan.summary.changedCount}, changedDifference=${plan.summary.changedDifferenceBytes}, missing=${plan.summary.missingCount}, missingBytes=${plan.summary.missingRegisteredBytes}, duplicates=${plan.summary.duplicateSharedCount}, unregistered=${plan.unregistered.totalCount}, unregisteredBytes=${plan.unregistered.totalBytes}, deletable=${plan.unregistered.deletableCount}, protected=${plan.unregistered.protectedCount}, protectedIntegrity=${plan.protectedIntegrity.length}, ignored=${plan.summary.ignoredArtifactCount}`
  );
  verboseJson('[space] 校准计划 JSON', plan);

  const choice = await chooseUnregisteredAction(plan, options);
  if (!choice) return;
  blank();
  renderPlan(plan, choice);

  const willDelete = choice === 'delete-unreferenced' && plan.unregistered.deletableCount > 0;
  if (!hasMetadataActions(plan) && !willDelete) {
    if (plan.unregistered.totalCount > 0) {
      success('登记数据无需调整，未登记平台按选择保留');
    } else {
      success('空间登记与 Store 实际状态一致');
    }
    return;
  }

  if (options.dryRun) {
    blank();
    hint('dry-run 仅检查，不修改登记数据或 Store 内容');
    return;
  }

  if (!options.yes) {
    blank();
    const confirmed = await confirmAction(
      `确认执行 ${plan.actions.length} 项登记校准${willDelete ? `并删除 ${plan.unregistered.deletableCount} 项未登记平台` : ''}?`,
      false
    );
    if (confirmed === PROMPT_CANCELLED || !confirmed) {
      info('已取消校准');
      return;
    }
  }

  blank();
  separator();
  info(`正在执行空间校准计划 ${plan.id}...`);
  const result = await service.createCalibrationExecutor().execute(plan, {
    deleteUnregistered: choice === 'delete-unreferenced',
  });
  const remainingPlan = service.buildCalibrationPlan(result.finalSnapshot);
  blank();
  const cleanupFailed = result.cleanup != null && result.cleanup.status !== 'completed';
  if (cleanupFailed) {
    warn(
      `空间校准部分完成: 更新 ${result.metadataActionCount} 项登记数据，未登记平台删除成功 ${result.cleanup!.succeeded.length} 项、失败 ${result.cleanup!.failed.length} 项`
    );
  } else {
    success(`空间校准完成: 更新 ${result.metadataActionCount} 项登记数据`);
  }
  if (result.cleanup && !cleanupFailed) {
    info(
      `未登记平台清理: 删除 ${result.cleanup.succeeded.length} 项，释放 ${formatSize(result.cleanup.released.bytes)}`
    );
  }
  if (remainingPlan.unregistered.totalCount > 0) {
    info(`保留未登记平台: ${remainingPlan.unregistered.totalCount} 项`);
  }
  const remainingMetadataIssues = remainingPlan.actions.length;
  if (remainingMetadataIssues > 0) {
    warn(`重新检查仍发现 ${remainingMetadataIssues} 项登记差异，请查看详细日志`);
  }
  debug(
    `[space] 校准最终输出: plan=${plan.id}, finalSnapshot=${result.finalSnapshot.id}, remainingMetadata=${remainingMetadataIssues}, remainingUnregistered=${remainingPlan.unregistered.totalCount}, finalDifference=${result.finalSnapshot.totals.differenceBytes}`
  );
}

export function createCalibrateCommand(): Command {
  return new Command('calibrate')
    .description('校准 Store 空间登记数据')
    .option('--dry-run', '只检查并显示校准内容')
    .option('--yes', '使用默认选项并跳过最终确认')
    .action(async (options: CalibrateOptions) => {
      await ensureInitialized();
      try {
        if (options.dryRun) await calibrateStore(options);
        else await withGlobalLock(() => calibrateStore(options));
      } catch (err) {
        error((err as Error).message);
        process.exitCode = 1;
      }
    });
}

export default createCalibrateCommand;
