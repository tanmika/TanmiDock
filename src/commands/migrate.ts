/**
 * migrate 命令 - 迁移 Store 位置
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Command } from 'commander';
import { ensureInitialized } from '../core/guard.js';
import * as config from '../core/config.js';
import type RegistryManager from '../core/registry.js';
import { prepareRegistryForWrite } from '../core/registry-lifecycle.js';
import { expandHome, shrinkHome, isPathSafe, pathsEqual } from '../core/platform.js';
import { formatSize, getFreeSpace } from '../utils/disk.js';
import {
  copyDirWithProgress,
  rewriteInternalSymlinks,
  verifyCopiedDirectory,
} from '../utils/fs-utils.js';
import { SpaceService, estimateMigrationSpace } from '../core/space/service.js';
import { MigrationJournal } from '../core/space/migration-journal.js';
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

function isCatastrophicMigrationPath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  return resolved === path.parse(resolved).root || pathsEqual(resolved, os.homedir());
}

function migrationCopyOptions(sourcePath: string, destinationPath: string) {
  return {
    preserveSymlinks: true,
    rewriteInternalAbsoluteSymlinks: {
      sourceRoot: sourcePath,
      destinationRoot: destinationPath,
    },
  };
}

async function destinationState(
  sourcePath: string,
  destinationPath: string
): Promise<'missing' | 'empty' | 'valid' | 'conflict'> {
  let entries: string[];
  try {
    entries = await fs.readdir(destinationPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
  if (entries.length === 0) return 'empty';
  const verification = await verifyCopiedDirectory(
    sourcePath,
    destinationPath,
    migrationCopyOptions(sourcePath, destinationPath)
  );
  return verification.valid ? 'valid' : 'conflict';
}

async function verifySourceIdentity(
  data: ReturnType<MigrationJournal['getData']>
): Promise<'valid' | 'missing'> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(data.sourcePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
  if (stat.dev !== data.sourceDevice || stat.ino !== data.sourceInode) {
    throw new Error(`旧 Store 路径内容来源已变化，拒绝继续迁移: ${data.sourcePath}`);
  }
  return 'valid';
}

async function verifyDestinationAgainstSource(
  data: ReturnType<MigrationJournal['getData']>,
  category: string
): Promise<void> {
  const verification = await verifyCopiedDirectory(
    data.sourcePath,
    data.destinationPath,
    migrationCopyOptions(data.sourcePath, data.destinationPath)
  );
  debug(
    `[migrate] 恢复目标验证: id=${data.id}, category=${category}, valid=${verification.valid}, error=${verification.error ?? 'none'}`
  );
  if (!verification.valid) {
    throw new Error(`迁移目标验证失败，已保留新旧目录: ${verification.error}`);
  }
}

async function verifyDestinationIdentity(
  data: ReturnType<MigrationJournal['getData']>,
  category: string
): Promise<void> {
  if (!Number.isFinite(data.destinationDevice) || !Number.isFinite(data.destinationInode)) {
    throw new Error(`迁移目标身份缺失，无法从 ${data.phase} 阶段恢复`);
  }
  const stat = await fs.stat(data.destinationPath).catch(() => null);
  const valid = Boolean(
    stat?.isDirectory() && stat.dev === data.destinationDevice && stat.ino === data.destinationInode
  );
  debug(
    `[migrate] 目标身份验证: id=${data.id}, category=${category}, valid=${valid}, expectedDevice=${data.destinationDevice}, expectedInode=${data.destinationInode}, actualDevice=${stat?.dev ?? 'missing'}, actualInode=${stat?.ino ?? 'missing'}`
  );
  if (!valid) {
    throw new Error(`迁移目标目录身份已变化，已保留迁移日志: ${data.destinationPath}`);
  }
}

async function verifyConfiguredDestination(
  data: ReturnType<MigrationJournal['getData']>,
  category: string
): Promise<void> {
  const configuredStorePath = await config.getStorePath();
  const valid = Boolean(
    configuredStorePath && pathsEqual(configuredStorePath, data.destinationPath)
  );
  debug(
    `[migrate] 目标配置验证: id=${data.id}, category=${category}, valid=${valid}, configured=${configuredStorePath ?? 'missing'}, destination=${data.destinationPath}`
  );
  if (!valid) {
    throw new Error(
      `迁移配置未指向目标 Store，已保留迁移日志: ${configuredStorePath ?? 'missing'}`
    );
  }
}

async function executeMigrationJournal(
  journal: MigrationJournal,
  registry: RegistryManager,
  knownRequiredSize?: number
): Promise<void> {
  let data = journal.getData();
  const { sourcePath, destinationPath, stagingPath } = data;
  const destinationParent = path.dirname(destinationPath);
  const expectedStagingPath = path.join(
    destinationParent,
    `.${path.basename(destinationPath)}.tanmi-dock-migrate-${data.id}`
  );
  if (isCatastrophicMigrationPath(sourcePath) || isCatastrophicMigrationPath(destinationPath)) {
    throw new Error('迁移日志不能指向文件系统根目录或用户主目录');
  }
  const configuredStorePath = await config.getStorePath();
  if (
    !configuredStorePath ||
    (!pathsEqual(configuredStorePath, sourcePath) &&
      !pathsEqual(configuredStorePath, destinationPath))
  ) {
    throw new Error(
      `迁移日志与当前 Store 配置不一致: configured=${configuredStorePath ?? 'missing'}, source=${sourcePath}, destination=${destinationPath}`
    );
  }
  if (
    path.resolve(stagingPath) !== path.resolve(expectedStagingPath) ||
    path.dirname(path.resolve(stagingPath)) !== path.resolve(destinationParent)
  ) {
    throw new Error(`迁移暂存目录无效: ${stagingPath}`);
  }
  if (isPathWithin(sourcePath, destinationPath) || isPathWithin(destinationPath, sourcePath)) {
    throw new Error('迁移日志中的新旧 Store 目录互相包含');
  }
  debug(
    `[migrate] 恢复或执行迁移: id=${data.id}, phase=${data.phase}, source=${sourcePath}, destination=${destinationPath}, staging=${stagingPath}, keepOld=${data.keepOld}`
  );

  const sourceIdentity = await verifySourceIdentity(data);
  if (sourceIdentity === 'missing') {
    if (data.phase === 'linksUpdated' && !data.keepOld) {
      // 删除源目录后、记录 sourceRemoved 前发生中断时，只能依据持久目标身份继续。
      await verifyDestinationIdentity(data, 'source-missing-after-removal');
      await verifyConfiguredDestination(data, 'source-missing-after-removal');
      await journal.update('sourceRemoved');
      data = journal.getData();
    } else if (data.phase !== 'sourceRemoved') {
      if (data.keepOld && data.phase === 'sourcePreserved') {
        throw new Error(`迁移要求保留旧 Store，但旧目录不存在: ${sourcePath}`);
      }
      throw new Error(`旧 Store 不存在，无法从 ${data.phase} 阶段恢复: ${sourcePath}`);
    }
  }

  if (
    sourceIdentity === 'valid' &&
    ['promoted', 'configSwitched', 'linksUpdating', 'linksUpdated', 'sourcePreserved'].includes(
      data.phase
    )
  ) {
    await verifyDestinationIdentity(data, `resume-${data.phase}`);
    await verifyDestinationAgainstSource(data, `resume-${data.phase}`);
  }

  if (data.phase === 'prepared' || data.phase === 'copying') {
    const estimate = knownRequiredSize == null ? await estimateMigrationSpace(sourcePath) : null;
    const requiredSize = knownRequiredSize ?? estimate?.amount?.bytes;
    if (requiredSize == null || estimate?.status === 'unknown') {
      throw new Error(`无法恢复迁移复制: ${estimate?.warnings.join('; ') || '容量未知'}`);
    }
    const freeSpace = await getFreeSpace(destinationParent);
    debug(
      `[migrate] 恢复复制空间检查: id=${data.id}, required=${requiredSize}, available=${freeSpace}`
    );
    if (freeSpace < requiredSize) {
      throw new Error(
        `恢复迁移时目标空间不足: 需要 ${formatSize(requiredSize)}，可用 ${formatSize(freeSpace)}`
      );
    }
    await fs.rm(stagingPath, { recursive: true, force: true });
    await journal.update('copying');
    info('[1/3] 复制文件到迁移暂存目录...');
    await copyDirWithProgress(
      sourcePath,
      stagingPath,
      requiredSize,
      (copied, total) => progressBar(copied, total),
      migrationCopyOptions(sourcePath, destinationPath)
    );
    if (requiredSize > 0) progressBar(requiredSize, requiredSize);
    const verification = await verifyCopiedDirectory(
      sourcePath,
      stagingPath,
      migrationCopyOptions(sourcePath, destinationPath)
    );
    debug(
      `[migrate] 暂存复制验证返回: id=${data.id}, valid=${verification.valid}, error=${verification.error ?? 'none'}`
    );
    if (!verification.valid) throw new Error(`迁移复制验证失败: ${verification.error}`);
    await journal.update('copied');
    data = journal.getData();
  }

  if (data.phase === 'copied' || data.phase === 'promoting') {
    await journal.update('promoting');
    const state = await destinationState(sourcePath, destinationPath);
    debug(`[migrate] 目标目录状态: id=${data.id}, state=${state}, destination=${destinationPath}`);
    if (state === 'conflict') {
      throw new Error(`迁移目标包含非本次复制内容，已保留现场: ${destinationPath}`);
    }
    if (state !== 'valid') {
      if (state === 'empty') await fs.rmdir(destinationPath);
      await fs.rename(stagingPath, destinationPath);
    } else {
      await fs.rm(stagingPath, { recursive: true, force: true });
    }
    const destinationStat = await fs.stat(destinationPath);
    if (!destinationStat.isDirectory()) {
      throw new Error(`迁移目标不是目录，无法记录目标身份: ${destinationPath}`);
    }
    await journal.markPromoted(destinationStat.dev, destinationStat.ino);
    data = journal.getData();
  }

  if (data.phase === 'promoted') {
    await config.setStorePath(destinationPath);
    await journal.update('configSwitched');
    data = journal.getData();
    debug(`[migrate] 配置切换完成: id=${data.id}, store=${destinationPath}`);
  }

  if (data.phase === 'configSwitched' || data.phase === 'linksUpdating') {
    await journal.update('linksUpdating');
    info('[2/3] 更新项目符号链接...');
    let updatedLinkCount = 0;
    for (const project of registry.listProjects()) {
      let updatedCount = 0;
      const visited = new Set<string>();
      for (const dep of project.dependencies) {
        const localPath = path.join(project.path, dep.linkedPath);
        if (visited.has(localPath)) continue;
        visited.add(localPath);
        const count = await rewriteInternalSymlinks(localPath, sourcePath, destinationPath);
        updatedCount += count;
        updatedLinkCount += count;
      }
      success(`  [ok] ${shrinkHome(project.path)} (${updatedCount} 个链接)`);
    }
    await journal.update('linksUpdated');
    data = journal.getData();
    debug(`[migrate] 项目链接更新完成: id=${data.id}, updatedLinks=${updatedLinkCount}`);
  }

  if (data.phase === 'linksUpdated') {
    await verifyDestinationIdentity(data, 'before-source-handling');
    await verifyDestinationAgainstSource(data, 'before-source-removal');
    await verifySourceIdentity(data);
    await verifyConfiguredDestination(data, 'before-source-handling');
    info(data.keepOld ? '[3/3] 保留旧目录' : '[3/3] 清理旧目录...');
    if (data.keepOld) {
      await journal.update('sourcePreserved');
    } else {
      await fs.rm(sourcePath, { recursive: true, force: true });
      await journal.update('sourceRemoved');
    }
    data = journal.getData();
    debug(`[migrate] 旧目录处理完成: id=${data.id}, keepOld=${data.keepOld}, source=${sourcePath}`);
  }

  if (data.phase === 'sourcePreserved' || data.phase === 'sourceRemoved') {
    await verifyDestinationIdentity(data, 'before-completion');
    await verifyConfiguredDestination(data, 'before-completion');
    const finalSourceIdentity = await verifySourceIdentity(data);
    if (data.phase === 'sourcePreserved') {
      if (!data.keepOld || finalSourceIdentity !== 'valid') {
        throw new Error(`迁移未满足保留旧 Store 的完成条件: ${sourcePath}`);
      }
      await verifyDestinationAgainstSource(data, 'before-completion');
    } else if (data.keepOld || finalSourceIdentity !== 'missing') {
      throw new Error(`迁移未满足删除旧 Store 的完成条件: ${sourcePath}`);
    }
    await journal.complete();
    success('迁移完成');
    debug(`[migrate] 迁移日志完成: id=${data.id}, destination=${destinationPath}`);
  }
}

/** 恢复上次进程中断留下的迁移。 */
export async function recoverPendingMigrations(registry: RegistryManager): Promise<number> {
  const pending = await MigrationJournal.listPending();
  if (pending.length > 1) {
    throw new Error(`发现 ${pending.length} 个待恢复迁移，拒绝猜测执行顺序`);
  }
  if (pending.length === 0) return 0;
  const journal = pending[0];
  const data = journal.getData();
  warn(`发现待恢复迁移 (${data.id.slice(0, 8)})，从 ${data.phase} 阶段继续`);
  await executeMigrationJournal(journal, registry);
  return 1;
}

/**
 * 迁移 Store
 */
export async function migrateStore(newPath: string, options: MigrateOptions): Promise<void> {
  const absoluteNewPath = expandHome(newPath);

  const preparationStoreRoot = await store.getStorePath();
  const { registry } = await prepareRegistryForWrite({
    command: 'migrate',
    storeRoot: preparationStoreRoot,
  });
  await recoverPendingMigrations(registry);

  // 安全检查
  const safetyResult = isPathSafe(absoluteNewPath);
  if (!safetyResult.safe) {
    error(`目标路径不安全: ${safetyResult.reason}`);
    process.exit(1);
  }

  const oldPath = await store.getStorePath();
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
  const journal = await MigrationJournal.create(oldPath, absoluteNewPath, options.keepOld);
  await executeMigrationJournal(journal, registry, requiredSize);
}

export default createMigrateCommand;
