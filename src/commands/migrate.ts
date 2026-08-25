/**
 * migrate 命令 - 迁移 Store 位置
 */
import fs from 'fs/promises';
import path from 'path';
import { Command } from 'commander';
import { ensureInitialized } from '../core/guard.js';
import * as config from '../core/config.js';
import type RegistryManager from '../core/registry.js';
import { WriteRecoveryCoordinator } from '../core/write-recovery-coordinator.js';
import { expandHome, shrinkHome, isPathSafe } from '../core/platform.js';
import { formatSize, getFreeSpace } from '../utils/disk.js';
import { SpaceService, estimateMigrationSpace } from '../core/space/service.js';
import {
  recoverPendingStoreMigrations,
  StoreMigrationCoordinator,
  type StoreMigrationProgressEvent,
} from '../core/store-migration-coordinator.js';
import * as store from '../core/store.js';
import {
  info,
  success,
  warn,
  error,
  title,
  blank,
  separator,
  progressBar,
  debug,
} from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';

/**
 * 创建 migrate 命令
 */
export function createMigrateCommand(): Command {
  return new Command('migrate')
    .description('迁移 Store 到新位置')
    .argument('<new-path>', '新的存储路径')
    .option('--force', '跳过确认')
    .option('--keep-old', '保留旧目录（默认删除）')
    .action(async (newPath: string, options) => {
      await ensureInitialized();
      try {
        await withGlobalLock(() => migrateStore(newPath, options));
      } catch (err) {
        error((err as Error).message);
        process.exit(1);
      }
    });
}

interface MigrateOptions {
  force: boolean;
  keepOld: boolean;
}

function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function renderMigrationProgress(event: StoreMigrationProgressEvent): void {
  switch (event.type) {
    case 'recovery-found':
      warn(`发现待恢复迁移 (${event.migrationId.slice(0, 8)})，从 ${event.phase} 阶段继续`);
      break;
    case 'copy-started':
      info('[1/3] 复制文件到迁移暂存目录...');
      break;
    case 'copy-progress':
      progressBar(event.copiedBytes, event.totalBytes);
      break;
    case 'project-links-started':
      info('[2/3] 更新项目符号链接...');
      break;
    case 'project-links-updated':
      success(`  [ok] ${shrinkHome(event.projectPath)} (${event.updatedCount} 个链接)`);
      break;
    case 'source-handling':
      info(event.keepOld ? '[3/3] 保留旧目录' : '[3/3] 清理旧目录...');
      break;
    case 'completed':
      success('迁移完成');
      break;
  }
}

/** 恢复上次进程中断留下的迁移；保留原有命令模块导出。 */
export async function recoverPendingMigrations(registry: RegistryManager): Promise<number> {
  return recoverPendingStoreMigrations(registry, {
    source: 'migrate-command-export',
    onProgress: renderMigrationProgress,
  });
}

/**
 * 迁移 Store
 */
export async function migrateStore(newPath: string, options: MigrateOptions): Promise<void> {
  const absoluteNewPath = expandHome(newPath);

  await config.load();
  const preparation = await new WriteRecoveryCoordinator().prepare({
    command: 'migrate',
    onMigrationProgress: renderMigrationProgress,
  });
  const { registry } = preparation;
  const coordinator = new StoreMigrationCoordinator(registry, {
    source: 'migrate-command',
    onProgress: renderMigrationProgress,
  });

  // 安全检查
  const safetyResult = isPathSafe(absoluteNewPath);
  if (!safetyResult.safe) {
    error(`目标路径不安全: ${safetyResult.reason}`);
    process.exit(1);
  }

  const oldPath = preparation.storePath;
  const oldResolved = path.resolve(oldPath);
  const newResolved = path.resolve(absoluteNewPath);

  if (newResolved === oldResolved) {
    warn('新路径与当前路径相同');
    return;
  }
  if (isPathWithin(oldResolved, newResolved) || isPathWithin(newResolved, oldResolved)) {
    throw new Error('新旧 Store 目录不能互相包含');
  }

  title('迁移 Store');
  blank();

  // 获取当前 Store 信息
  const libraries = await store.listLibraries();
  const snapshot = await new SpaceService(registry, oldPath).buildSnapshot('summary');
  const migrationEstimate = await estimateMigrationSpace(oldPath);
  if (migrationEstimate.status === 'unknown' || !migrationEstimate.amount) {
    throw new Error(`无法估算迁移空间: ${migrationEstimate.warnings.join('; ')}`);
  }
  const actualSize = snapshot.totals.physical.bytes;
  const requiredSize = migrationEstimate.amount.bytes;
  for (const warningMessage of migrationEstimate.warnings) warn(`迁移提示: ${warningMessage}`);
  for (const evidence of migrationEstimate.evidence) debug(`[migrate] 容量依据: ${evidence}`);

  info(
    `当前位置: ${shrinkHome(oldPath)} (实际占用 ${formatSize(actualSize)}, ${libraries.length} 个库)`
  );
  info(`目标位置: ${shrinkHome(absoluteNewPath)}`);
  info(`预计复制: ${formatSize(requiredSize)} (保留符号链接)`);
  debug(
    `[migrate] 空间计算完成: source=${oldPath}, destination=${absoluteNewPath}, snapshot=${snapshot.id}, actual=${actualSize}, required=${requiredSize}, basis=${migrationEstimate.amount.basis}, quality=${migrationEstimate.amount.quality}`
  );
  blank();

  // 检查目标路径
  info('检查:');

  // 检查可写性
  try {
    await fs.mkdir(absoluteNewPath, { recursive: true });
    const existingEntries = await fs.readdir(absoluteNewPath);
    if (existingEntries.length > 0) {
      throw new Error(`目标目录必须为空，当前包含 ${existingEntries.length} 个项目`);
    }
    success('  [ok] 目标路径可写');
  } catch (err) {
    error(`  [err] 无法创建目标目录: ${(err as Error).message}`);
    process.exit(1);
  }

  // 检查空间
  const freeSpace = await getFreeSpace(absoluteNewPath);
  if (freeSpace < requiredSize) {
    error(`  [err] 目标空间不足 (需要 ${formatSize(requiredSize)}, 可用 ${formatSize(freeSpace)})`);
    process.exit(1);
  }
  success(`  [ok] 目标空间充足 (${formatSize(freeSpace)} 可用)`);

  // 获取需要更新的项目
  const projects = registry.listProjects();

  info(`  [info] ${projects.length} 个项目的符号链接需要更新`);
  blank();

  if (!options.force) {
    warn('使用 --force 选项确认迁移');
    return;
  }

  // 执行迁移。复制、配置切换、链接更新和旧目录清理均由日志驱动。
  separator();
  await coordinator.start({
    sourcePath: oldPath,
    destinationPath: absoluteNewPath,
    keepOld: options.keepOld,
    requiredSize,
  });
}

export default createMigrateCommand;
