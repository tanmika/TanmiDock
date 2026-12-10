/**
 * td link --force 留下的本地修改备份（~/.tanmi-dock/backups/<ISO 时间>-<事务号>）。
 * 只识别 td 自己生成的目录名，其它文件一律保留。
 */
import fs from 'fs/promises';
import path from 'path';
import { getConfigDir } from '../platform.js';
import { getDirSize, isPathMissingError } from '../../utils/fs-utils.js';
import { debug } from '../../utils/logger.js';

/** 与 LinkProjectCoordinator.backupLocalModifications 的命名一致。 */
const BACKUP_NAME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[A-Za-z0-9_-]+$/;

export interface PruneBackupTarget {
  name: string;
  path: string;
  bytes: number;
}

export interface PruneBackupScan {
  root: string;
  targets: PruneBackupTarget[];
  ignored: string[];
}

export function getBackupRoot(): string {
  return path.join(getConfigDir(), 'backups');
}

export async function scanBackups(root = getBackupRoot()): Promise<PruneBackupScan> {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (isPathMissingError(err)) return { root, targets: [], ignored: [] };
    throw err;
  }
  const targets: PruneBackupTarget[] = [];
  const ignored: string[] = [];
  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue;
    if (!entry.isDirectory() || !BACKUP_NAME_PATTERN.test(entry.name)) {
      ignored.push(entry.name);
      continue;
    }
    const backupPath = path.join(root, entry.name);
    targets.push({ name: entry.name, path: backupPath, bytes: await getDirSize(backupPath) });
  }
  targets.sort((a, b) => a.name.localeCompare(b.name));
  debug(
    `[prune] 备份扫描完成: root=${root}, targets=${targets.length}, ` +
      `ignored=${ignored.join(',') || 'none'}`
  );
  return { root, targets, ignored };
}

export interface PruneBackupResult {
  removed: PruneBackupTarget[];
  failed: Array<{ target: PruneBackupTarget; message: string }>;
}

export async function removeBackups(targets: PruneBackupTarget[]): Promise<PruneBackupResult> {
  const result: PruneBackupResult = { removed: [], failed: [] };
  for (const target of targets) {
    try {
      const stat = await fs.lstat(target.path);
      if (!stat.isDirectory()) throw new Error('备份目录在删除前发生变化');
      await fs.rm(target.path, { recursive: true, force: true });
      result.removed.push(target);
    } catch (err) {
      if (isPathMissingError(err)) {
        result.removed.push({ ...target, bytes: 0 });
        continue;
      }
      result.failed.push({ target, message: (err as Error).message });
    }
  }
  debug(
    `[prune] 备份删除完成: removed=${result.removed.length}, failed=${result.failed.length}`
  );
  return result;
}
