import fs from 'fs/promises';
import path from 'path';
import { copyDir } from '../utils/fs-utils.js';
import { debug, error, info } from '../utils/logger.js';
import type { Transaction } from './transaction.js';

const MATERIALIZATION_MARKER = '.tanmi-dock-materialized.json';

interface MaterializationMarker {
  version: 1;
  kind: 'store-shared-root';
  sourcePath: string;
}

export interface PrepareWritableDirectoriesOptions {
  projectRoot: string;
  storePath: string;
  reason: string;
  transaction: Transaction;
  dryRun?: boolean;
  /** 项目副本中是否保留来源目录的链接；可变缓存需要展开链接以隔离 Store。 */
  preserveMaterializedSymlinks?: boolean;
}

export interface WritablePreparationResult {
  requestedPath: string;
  status: 'safe' | 'materialized' | 'planned';
  materializedPaths: string[];
}

function isPathInsideOrEqual(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const comparableRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const comparableTarget =
    process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const relative = path.relative(comparableRoot, comparableTarget);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function findNearestExistingPath(targetPath: string): Promise<string | null> {
  let current = path.resolve(targetPath);
  while (true) {
    if (await pathExists(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function resolveStorePath(storePath: string): Promise<string> {
  try {
    return await fs.realpath(storePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return path.resolve(storePath);
    throw err;
  }
}

async function resolveThroughExistingAncestor(targetPath: string): Promise<string> {
  const resolvedTarget = path.resolve(targetPath);
  const existingPath = await findNearestExistingPath(resolvedTarget);
  if (!existingPath) return resolvedTarget;
  try {
    const realExistingPath = await fs.realpath(existingPath);
    const remaining = path.relative(existingPath, resolvedTarget);
    return path.resolve(realExistingPath, remaining);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return resolvedTarget;
    throw err;
  }
}

async function resolveSymbolicLinkTarget(linkPath: string): Promise<string> {
  try {
    return await fs.realpath(linkPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    const linkTarget = await fs.readlink(linkPath);
    return path.resolve(path.dirname(linkPath), linkTarget);
  }
}

function isSharedMaterializationSource(storePath: string, targetPath: string): boolean {
  const resolvedStorePath = path.resolve(storePath);
  const resolvedTargetPath = path.resolve(targetPath);
  const comparableStorePath =
    process.platform === 'win32' ? resolvedStorePath.toLowerCase() : resolvedStorePath;
  const comparableTargetPath =
    process.platform === 'win32' ? resolvedTargetPath.toLowerCase() : resolvedTargetPath;
  const relative = path.relative(comparableStorePath, comparableTargetPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep).filter(Boolean);
  return parts.length >= 3 && parts[2].toLowerCase() === '_shared';
}

function isSharedRoot(storePath: string, targetPath: string): boolean {
  const relative = path.relative(path.resolve(storePath), path.resolve(targetPath));
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep).filter(Boolean);
  return parts.length === 3 && parts[2].toLowerCase() === '_shared';
}

/**
 * 判断 General 项目目录是否为 TanmiDock 从指定 Store _shared 创建的项目副本。
 * 该标记让后续 link 保留 action 生成内容，而不是重新替换为 Store 链接。
 */
export async function isMaterializedStoreDirectory(
  directoryPath: string,
  expectedSourcePath: string
): Promise<boolean> {
  try {
    const markerContent = await fs.readFile(
      path.join(directoryPath, MATERIALIZATION_MARKER),
      'utf-8'
    );
    const marker = JSON.parse(markerContent) as MaterializationMarker;
    if (marker.version !== 1 || marker.kind !== 'store-shared-root') return false;
    // 项目副本只有在登记来源和当前期望来源都仍然存在时才是有效链接状态。
    const [recordedSource, expectedSource] = await Promise.all([
      fs.realpath(marker.sourcePath),
      fs.realpath(expectedSourcePath),
    ]);
    return (
      isPathInsideOrEqual(recordedSource, expectedSource) &&
      isPathInsideOrEqual(expectedSource, recordedSource)
    );
  } catch {
    return false;
  }
}

/** 移除项目副本标记，使 unlink 后的普通目录不再被 link 当作受管副本。 */
export async function removeMaterializationMarker(directoryPath: string): Promise<boolean> {
  const markerPath = path.join(directoryPath, MATERIALIZATION_MARKER);
  try {
    await fs.unlink(markerPath);
    debug(
      `[store-write-guard] 项目副本标记已移除: directory=${directoryPath}, marker=${markerPath}`
    );
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function findStoreBackedLink(
  requestedPath: string,
  projectRoot: string,
  resolvedStorePath: string
): Promise<{ linkPath: string; sourcePath: string } | null> {
  const resolvedProjectRoot = path.resolve(projectRoot);
  const resolvedRequestedPath = path.resolve(requestedPath);
  if (!isPathInsideOrEqual(resolvedProjectRoot, resolvedRequestedPath)) return null;

  const relative = path.relative(resolvedProjectRoot, resolvedRequestedPath);
  const segments = relative === '' ? [] : relative.split(path.sep).filter(Boolean);
  let current = resolvedProjectRoot;

  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    if (!stat.isSymbolicLink()) continue;

    let sourcePath: string;
    try {
      sourcePath = await resolveSymbolicLinkTarget(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (isPathInsideOrEqual(resolvedStorePath, sourcePath)) {
      return { linkPath: current, sourcePath };
    }
  }

  return null;
}

async function materializeStoreLink(
  linkPath: string,
  sourcePath: string,
  reason: string,
  transaction: Transaction,
  markSharedRoot: boolean,
  preserveSymlinks: boolean
): Promise<void> {
  const parentDir = path.dirname(linkPath);
  const baseName = path.basename(linkPath);
  const artifactPrefix = `.${baseName}.tanmi-dock-${transaction.id}`;
  const tempPath = path.join(parentDir, `${artifactPrefix}-materializing`);
  const backupPath = path.join(parentDir, `${artifactPrefix}-link-backup`);
  const startedAt = Date.now();

  if ((await pathExists(tempPath)) || (await pathExists(backupPath))) {
    throw new Error(`事务专属目录已经存在，拒绝覆盖: ${artifactPrefix}`);
  }
  const operationIndex = await transaction.recordOperation({
    type: 'materialize',
    target: linkPath,
    source: sourcePath,
    backup: backupPath,
    temp: tempPath,
  });
  debug(
    `[store-write-guard] 物化事务记录完成: transaction=${transaction.id}, operation=${operationIndex}, reason=${reason}, link=${linkPath}, source=${sourcePath}, temp=${tempPath}, backup=${backupPath}, state=prepared`
  );
  info(`正在创建嵌套 action 项目副本: ${linkPath}`);

  try {
    await copyDir(sourcePath, tempPath, { preserveSymlinks });
    if (markSharedRoot) {
      const marker: MaterializationMarker = {
        version: 1,
        kind: 'store-shared-root',
        sourcePath,
      };
      await fs.writeFile(
        path.join(tempPath, MATERIALIZATION_MARKER),
        JSON.stringify(marker, null, 2),
        'utf-8'
      );
      debug(
        `[store-write-guard] General 项目副本标记完成: transaction=${transaction.id}, operation=${operationIndex}, target=${tempPath}, source=${sourcePath}`
      );
    }
    debug(
      `[store-write-guard] 物化复制完成: transaction=${transaction.id}, operation=${operationIndex}, source=${sourcePath}, temp=${tempPath}, state=copied`
    );
    const currentStat = await fs.lstat(linkPath);
    const currentSource = await resolveSymbolicLinkTarget(linkPath);
    const comparableCurrentSource =
      process.platform === 'win32'
        ? path.resolve(currentSource).toLowerCase()
        : path.resolve(currentSource);
    const comparableSourcePath =
      process.platform === 'win32'
        ? path.resolve(sourcePath).toLowerCase()
        : path.resolve(sourcePath);
    if (!currentStat.isSymbolicLink() || comparableCurrentSource !== comparableSourcePath) {
      throw new Error(`共享链接在复制期间发生变化: ${linkPath}`);
    }

    await fs.rename(linkPath, backupPath);
    debug(
      `[store-write-guard] 原链接已备份: transaction=${transaction.id}, operation=${operationIndex}, link=${linkPath}, backup=${backupPath}, state=link-backed-up`
    );
    await fs.rename(tempPath, linkPath);
    await transaction.markCompleted(operationIndex);
    debug(
      `[store-write-guard] 物化完成: transaction=${transaction.id}, operation=${operationIndex}, link=${linkPath}, state=project-copy, durationMs=${Date.now() - startedAt}`
    );
    info(`嵌套 action 使用项目副本: ${linkPath}`);
  } catch (err) {
    const recoveryErrors: string[] = [];
    try {
      const targetExists = await pathExists(linkPath);
      const backupExists = await pathExists(backupPath);
      if (!targetExists && backupExists) {
        await fs.rename(backupPath, linkPath);
        debug(
          `[store-write-guard] 物化异常恢复完成: transaction=${transaction.id}, operation=${operationIndex}, link=${linkPath}, state=source-link-restored`
        );
      }
    } catch (recoveryErr) {
      recoveryErrors.push(`恢复原链接失败: ${(recoveryErr as Error).message}`);
    }
    try {
      await fs.rm(tempPath, { recursive: true, force: true });
      debug(
        `[store-write-guard] 物化异常临时目录清理完成: transaction=${transaction.id}, operation=${operationIndex}, temp=${tempPath}`
      );
    } catch (cleanupErr) {
      recoveryErrors.push(`清理临时目录失败: ${(cleanupErr as Error).message}`);
    }
    error(
      `[store-write-guard] 物化失败: transaction=${transaction.id}, operation=${operationIndex}, reason=${reason}, link=${linkPath}, source=${sourcePath}, message=${(err as Error).message}, recovery=${recoveryErrors.join(' | ') || 'completed'}`
    );
    if (recoveryErrors.length > 0) {
      throw new Error(`${(err as Error).message}; ${recoveryErrors.join('; ')}`);
    }
    throw err;
  }
}

/**
 * 将项目中指向 Store _shared 根目录或其子目录的链接转换为项目物理目录。
 * 目录转换纳入 link 事务，失败或进程中断后可以恢复原链接。
 */
export async function prepareWritableDirectory(
  requestedPath: string,
  options: PrepareWritableDirectoriesOptions
): Promise<WritablePreparationResult> {
  const requested = path.resolve(requestedPath);
  const projectRoot = path.resolve(options.projectRoot);
  const resolvedStorePath = await resolveStorePath(options.storePath);
  const resolvedProjectRoot = await resolveThroughExistingAncestor(projectRoot);
  const materializedPaths: string[] = [];
  debug(
    `[store-write-guard] 检查开始: reason=${options.reason}, requested=${requested}, projectRoot=${projectRoot}, store=${resolvedStorePath}`
  );

  const resolvedRequestedPath = await resolveThroughExistingAncestor(requested);
  const requestedInsideProject =
    isPathInsideOrEqual(projectRoot, requested) ||
    isPathInsideOrEqual(resolvedProjectRoot, resolvedRequestedPath);
  if (!requestedInsideProject && isPathInsideOrEqual(resolvedStorePath, resolvedRequestedPath)) {
    const message = `拒绝直接写入 Store: reason=${options.reason}, target=${requested}`;
    error(`[store-write-guard] ${message}`);
    throw new Error(message);
  }

  if (options.dryRun) {
    const storeBackedLink = await findStoreBackedLink(requested, projectRoot, resolvedStorePath);
    if (storeBackedLink) {
      if (!isSharedMaterializationSource(resolvedStorePath, resolvedRequestedPath)) {
        const message = `拒绝物化非共享子目录链接: reason=${options.reason}, link=${storeBackedLink.linkPath}, source=${storeBackedLink.sourcePath}`;
        error(`[store-write-guard] ${message}`);
        throw new Error(message);
      }
      debug(
        `[store-write-guard] 预演检测到共享链接: reason=${options.reason}, link=${storeBackedLink.linkPath}, source=${storeBackedLink.sourcePath}, requested=${requested}`
      );
      return {
        requestedPath: requested,
        status: 'planned',
        materializedPaths: [storeBackedLink.linkPath],
      };
    }
    debug(
      `[store-write-guard] 预演检查完成: reason=${options.reason}, requested=${requested}, status=safe`
    );
    return { requestedPath: requested, status: 'safe', materializedPaths: [] };
  }

  while (true) {
    const storeBackedLink = await findStoreBackedLink(requested, projectRoot, resolvedStorePath);
    if (!storeBackedLink) break;
    if (!isSharedMaterializationSource(resolvedStorePath, storeBackedLink.sourcePath)) {
      const message = `拒绝物化非共享子目录链接: reason=${options.reason}, link=${storeBackedLink.linkPath}, source=${storeBackedLink.sourcePath}`;
      error(`[store-write-guard] ${message}`);
      throw new Error(message);
    }

    debug(
      `[store-write-guard] 检测到共享链接: reason=${options.reason}, link=${storeBackedLink.linkPath}, source=${storeBackedLink.sourcePath}`
    );
    await materializeStoreLink(
      storeBackedLink.linkPath,
      storeBackedLink.sourcePath,
      options.reason,
      options.transaction,
      isSharedRoot(resolvedStorePath, storeBackedLink.sourcePath),
      options.preserveMaterializedSymlinks ?? true
    );
    materializedPaths.push(storeBackedLink.linkPath);
  }

  await assertPathOutsideStore(requested, options.storePath, options.reason);
  const status = materializedPaths.length > 0 ? 'materialized' : 'safe';
  debug(
    `[store-write-guard] 检查完成: reason=${options.reason}, requested=${requested}, status=${status}, materialized=${materializedPaths.join(',') || 'none'}`
  );
  return { requestedPath: requested, status, materializedPaths };
}

/**
 * 在底层文件操作前验证目标及其最近存在祖先均位于 Store 外。
 */
export async function assertPathOutsideStore(
  targetPath: string,
  storePath: string,
  operation: string
): Promise<void> {
  const resolvedStorePath = await resolveStorePath(storePath);
  const existingPath = await findNearestExistingPath(targetPath);
  if (!existingPath) return;

  let realExistingPath: string;
  try {
    realExistingPath = await fs.realpath(existingPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    const stat = await fs.lstat(existingPath);
    realExistingPath = stat.isSymbolicLink()
      ? await resolveSymbolicLinkTarget(existingPath)
      : path.resolve(existingPath);
  }
  if (isPathInsideOrEqual(resolvedStorePath, realExistingPath)) {
    const message = `拒绝通过 action 修改 Store: operation=${operation}, target=${path.resolve(targetPath)}, resolvedAncestor=${realExistingPath}`;
    error(`[store-write-guard] ${message}`);
    throw new Error(message);
  }

  debug(
    `[store-write-guard] 底层检查通过: operation=${operation}, target=${path.resolve(targetPath)}, resolvedAncestor=${realExistingPath}`
  );
}
