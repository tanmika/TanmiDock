import fs from 'fs/promises';
import path from 'path';
import { GENERAL_PLATFORM, getConfigDir, SHARED_PLATFORM } from '../platform.js';
import { writeTextFileAtomic } from '../../utils/atomic-file.js';
import * as logger from '../../utils/logger.js';
import type { CleanupGroupPlan, CleanupPlan, SpaceAmount } from './types.js';

export type CleanupJournalGroupState =
  | 'prepared'
  | 'deleting'
  | 'filesRemoved'
  | 'registrySaved'
  | 'failed';

export interface CleanupJournalGroup {
  index: number;
  state: CleanupJournalGroupState;
  id: { libName: string; commit: string };
  platform?: string;
  targetPath?: string;
  storeKeys: string[];
  libraryKey?: string;
  /** 以下删除条件由新日志完整保存；旧日志仅允许继续已经开始的操作。 */
  deleteKind?: CleanupGroupPlan['deleteKind'];
  requireUnreferenced?: boolean;
  expectedRelease?: SpaceAmount;
  error?: string;
}

export interface CleanupJournalData {
  version: 1;
  planId: string;
  storePath: string;
  reason: CleanupPlan['reason'];
  /** 缺失属于历史日志，按未授权处理。 */
  allowUnknownIntegrityVersion?: boolean;
  /** 项目事务提交后才允许执行；恢复时以 Registry 引用是否移除判断提交结果。 */
  deferredUntilProjectReferencesRemoved?: boolean;
  createdAt: number;
  groups: CleanupJournalGroup[];
}

export interface CleanupJournalInspection {
  journals: CleanupJournal[];
  corruptedFiles: string[];
}

const CLEANUP_REASONS = new Set<CleanupPlan['reason']>([
  'unreferenced',
  'unused',
  'capacity',
  'manual',
  'reset',
  'unlink',
  'repair',
]);
const GROUP_STATES = new Set<CleanupJournalGroupState>([
  'prepared',
  'deleting',
  'filesRemoved',
  'registrySaved',
  'failed',
]);
const GROUP_TRANSITIONS: Record<
  CleanupJournalGroupState,
  ReadonlySet<CleanupJournalGroupState>
> = {
  prepared: new Set(['deleting', 'failed']),
  deleting: new Set(['filesRemoved', 'failed']),
  filesRemoved: new Set(['registrySaved', 'failed']),
  registrySaved: new Set(),
  failed: new Set(),
};

function pathsEqual(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function isPathInside(root: string, target: string, allowEqual = true): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return allowEqual;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isSafeRelativeIdentifier(value: unknown, allowNested: boolean): value is string {
  if (typeof value !== 'string' || value.length === 0 || path.isAbsolute(value)) return false;
  const segments = value.split(/[\\/]/);
  if (!allowNested && segments.length !== 1) return false;
  return segments.every(
    (segment) => segment.length > 0 && segment !== '.' && segment !== '..' && !segment.includes(':')
  );
}

function validateGroup(
  group: CleanupJournalGroup,
  position: number,
  storePath: string
): boolean {
  if (
    !group ||
    group.index !== position ||
    !GROUP_STATES.has(group.state) ||
    !isSafeRelativeIdentifier(group.id?.libName, true) ||
    !isSafeRelativeIdentifier(group.id?.commit, false) ||
    (group.platform !== undefined && !isSafeRelativeIdentifier(group.platform, false)) ||
    !Array.isArray(group.storeKeys) ||
    new Set(group.storeKeys).size !== group.storeKeys.length ||
    (group.deleteKind !== undefined &&
      !['commit', 'platform', 'shared', 'registry-only'].includes(group.deleteKind)) ||
    (group.requireUnreferenced !== undefined &&
      typeof group.requireUnreferenced !== 'boolean') ||
    (group.expectedRelease !== undefined && !validateSpaceAmount(group.expectedRelease)) ||
    (group.error !== undefined && typeof group.error !== 'string') ||
    (group.state === 'failed' ? !group.error : group.error !== undefined)
  ) return false;

  const libraryKey = `${group.id.libName}:${group.id.commit}`;
  if (group.libraryKey !== undefined && group.libraryKey !== libraryKey) return false;

  const storeKeyPrefix = `${libraryKey}:`;
  const validStoreKeys = group.storeKeys.every((storeKey) => {
    if (typeof storeKey !== 'string' || !storeKey.startsWith(storeKeyPrefix)) return false;
    const keyPlatform = storeKey.slice(storeKeyPrefix.length);
    if (!isSafeRelativeIdentifier(keyPlatform, false)) return false;
    if (group.platform === undefined) return true;
    if (group.platform === GENERAL_PLATFORM || group.platform === SHARED_PLATFORM) {
      return keyPlatform === GENERAL_PLATFORM || keyPlatform === SHARED_PLATFORM;
    }
    return keyPlatform === group.platform;
  });
  if (!validStoreKeys) return false;

  if (group.targetPath !== undefined) {
    if (typeof group.targetPath !== 'string' || !path.isAbsolute(group.targetPath)) return false;
    const commitRoot = path.join(storePath, group.id.libName, group.id.commit);
    const expectedTarget = group.platform === undefined
      ? commitRoot
      : group.platform === GENERAL_PLATFORM || group.platform === SHARED_PLATFORM
        ? path.join(commitRoot, SHARED_PLATFORM)
        : path.join(commitRoot, group.platform);
    if (!isPathInside(storePath, group.targetPath, false) ||
      !pathsEqual(group.targetPath, expectedTarget)) return false;
  }
  return true;
}

function validateSpaceAmount(amount: SpaceAmount): boolean {
  return (
    !!amount &&
    Number.isFinite(amount.bytes) &&
    amount.bytes >= 0 &&
    ['allocated', 'logical', 'recorded', 'estimated'].includes(amount.basis) &&
    ['exact', 'approximate', 'partial', 'stale'].includes(amount.quality) &&
    Number.isFinite(amount.observedAt) &&
    amount.observedAt >= 0 &&
    (amount.capturedAt === undefined ||
      (Number.isFinite(amount.capturedAt) && amount.capturedAt >= 0)) &&
    (amount.reason === undefined || typeof amount.reason === 'string')
  );
}

function validateJournal(data: CleanupJournalData, filePath?: string): boolean {
  if (
    !data ||
    data.version !== 1 ||
    !isSafeRelativeIdentifier(data.planId, false) ||
    typeof data.storePath !== 'string' ||
    !path.isAbsolute(data.storePath) ||
    !CLEANUP_REASONS.has(data.reason) ||
    (data.allowUnknownIntegrityVersion !== undefined &&
      typeof data.allowUnknownIntegrityVersion !== 'boolean') ||
    (data.allowUnknownIntegrityVersion === true && data.reason !== 'reset') ||
    (data.deferredUntilProjectReferencesRemoved !== undefined &&
      typeof data.deferredUntilProjectReferencesRemoved !== 'boolean') ||
    (data.deferredUntilProjectReferencesRemoved === true &&
      data.reason !== 'reset' &&
      data.reason !== 'unlink') ||
    !Number.isFinite(data.createdAt) ||
    data.createdAt < 0 ||
    !Array.isArray(data.groups) ||
    !data.groups.every((group, index) => validateGroup(group, index, data.storePath)) ||
    (data.deferredUntilProjectReferencesRemoved === true &&
      !data.groups.every(
        (group) =>
          group.deleteKind !== undefined &&
          group.requireUnreferenced !== undefined &&
          group.expectedRelease !== undefined
      )) ||
    (filePath !== undefined && path.basename(filePath) !== `${data.planId}.json`)
  ) return false;
  return true;
}

function getDefaultJournalDir(): string {
  return path.join(getConfigDir(), 'space-cleanups');
}

function getJournalPath(planId: string, journalDir: string): string {
  return path.join(journalDir, `${planId}.json`);
}

export class CleanupJournal {
  private constructor(
    private data: CleanupJournalData,
    private readonly filePath: string
  ) {}

  /** 创建前向恢复日志。journalDir 仅用于隔离测试或受控运行环境。 */
  static async create(
    plan: CleanupPlan,
    journalDir: string = getDefaultJournalDir(),
    options: { deferredUntilProjectReferencesRemoved?: boolean } = {}
  ): Promise<CleanupJournal> {
    const data: CleanupJournalData = {
      version: 1,
      planId: plan.id,
      storePath: plan.storePath,
      reason: plan.reason,
      allowUnknownIntegrityVersion: plan.allowUnknownIntegrityVersion,
      deferredUntilProjectReferencesRemoved: options.deferredUntilProjectReferencesRemoved,
      createdAt: Date.now(),
      groups: plan.groups.map((group, index) => ({
        index,
        state: 'prepared',
        id: group.id,
        platform: group.platform,
        targetPath: group.targetPath,
        storeKeys: [...group.storeKeys],
        libraryKey: group.libraryKey,
        deleteKind: group.deleteKind,
        requireUnreferenced: group.requireUnreferenced,
        expectedRelease: { ...group.expectedRelease },
      })),
    };
    if (!validateJournal(data)) throw new Error(`清理日志计划不合法: ${plan.id}`);
    const journal = new CleanupJournal(data, getJournalPath(plan.id, journalDir));
    await journal.save();
    return journal;
  }

  /** 读取可恢复日志；损坏日志保留原文件，避免猜测删除状态。 */
  static async listPending(journalDir: string = getDefaultJournalDir()): Promise<CleanupJournal[]> {
    return (await CleanupJournal.inspectPending(journalDir)).journals;
  }

  /** 同时返回可恢复日志和无法解析的日志文件。 */
  static async inspectPending(
    journalDir: string = getDefaultJournalDir()
  ): Promise<CleanupJournalInspection> {
    const directory = journalDir;
    let files: string[];
    try {
      files = await fs.readdir(directory);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return { journals: [], corruptedFiles: [] };
      }
      logger.error(
        `[space-cleanup-journal] 清理日志目录读取失败: journalDir=${directory}, ` +
        `code=${code ?? 'unknown'}, message=${(err as Error).message}, ` +
        'state=blocked, action=stop-before-store-write'
      );
      throw err;
    }
    const journals: CleanupJournal[] = [];
    const corruptedFiles: string[] = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = path.join(directory, file);
      try {
        const content = await fs.readFile(filePath, 'utf-8');
        const data = JSON.parse(content) as CleanupJournalData;
        if (!validateJournal(data, filePath)) {
          corruptedFiles.push(filePath);
          continue;
        }
        journals.push(new CleanupJournal(data, filePath));
      } catch {
        corruptedFiles.push(filePath);
      }
    }
    return { journals, corruptedFiles };
  }

  getData(): CleanupJournalData {
    return this.data;
  }

  async updateGroup(index: number, state: CleanupJournalGroupState, error?: string): Promise<void> {
    const group = this.data.groups[index];
    if (!group) throw new Error(`清理日志不存在组 ${index}`);
    if (state !== group.state && !GROUP_TRANSITIONS[group.state].has(state)) {
      throw new Error(`清理日志组状态跳转不合法: ${group.state} -> ${state}`);
    }
    group.state = state;
    if (error) group.error = error;
    else delete group.error;
    await this.save();
  }

  async complete(): Promise<void> {
    await fs.rm(this.filePath, { force: true });
  }

  private async save(): Promise<void> {
    if (!validateJournal(this.data, this.filePath)) {
      throw new Error(`清理日志状态不合法: ${this.data.planId}`);
    }
    await writeTextFileAtomic(this.filePath, JSON.stringify(this.data, null, 2));
  }
}
