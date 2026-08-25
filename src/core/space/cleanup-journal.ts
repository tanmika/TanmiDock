import path from 'path';
import { GENERAL_PLATFORM, getConfigDir, SHARED_PLATFORM } from '../platform.js';
import {
  JournalFileError,
  journalFileRepository,
} from '../journal-file-repository.js';
import * as logger from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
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
  /** 以下删除条件由新日志完整保存；旧日志缺失时由恢复阶段安全停止并保留 Store 与登记。 */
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
  corruptedDetails?: CleanupJournalCorruption[];
}

export type CleanupJournalCorruptionCategory =
  | 'json-parse'
  | 'file-name-plan'
  | 'target-path'
  | 'store-key'
  | 'state-condition';

export interface CleanupJournalCorruption {
  file: string;
  category: CleanupJournalCorruptionCategory;
  message: string;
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
const logResultSafely = createSafeResultLogger('space');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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

type CleanupJournalValidationFailure = Omit<CleanupJournalCorruption, 'file'>;

function deleteKindMatchesTarget(group: Record<string, unknown>): boolean {
  if (group.deleteKind === undefined) return true;
  if (group.deleteKind === 'registry-only') return group.targetPath === undefined;
  if (group.targetPath === undefined) return false;
  if (group.deleteKind === 'commit') return group.platform === undefined;
  if (group.deleteKind === 'shared') {
    return group.platform === GENERAL_PLATFORM || group.platform === SHARED_PLATFORM;
  }
  return (
    group.platform !== undefined &&
    group.platform !== GENERAL_PLATFORM &&
    group.platform !== SHARED_PLATFORM
  );
}

function inspectGroupInvalidity(
  group: unknown,
  position: number,
  storePath: string,
  options: { allowOutOfStoreTarget: boolean }
): CleanupJournalValidationFailure | undefined {
  if (!isRecord(group)) {
    return { category: 'state-condition', message: `清理组不是对象: index=${position}` };
  }
  const groupId = isRecord(group.id) ? group.id : undefined;
  const libName = groupId?.libName;
  const commit = groupId?.commit;
  if (
    !isSafeRelativeIdentifier(libName, true) ||
    !isSafeRelativeIdentifier(commit, false) ||
    (group.platform !== undefined && !isSafeRelativeIdentifier(group.platform, false))
  ) {
    return {
      category: 'target-path',
      message: `清理目标身份或路径无效: index=${position}, lib=${String(libName)}, commit=${String(commit)}, platform=${String(group.platform)}`,
    };
  }

  const libraryKey = `${libName}:${commit}`;
  if (
    !Array.isArray(group.storeKeys) ||
    new Set(group.storeKeys).size !== group.storeKeys.length ||
    (group.libraryKey !== undefined && group.libraryKey !== libraryKey)
  ) {
    return { category: 'store-key', message: `Store 键集合无效: index=${position}` };
  }

  const storeKeyPrefix = `${libraryKey}:`;
  for (const storeKey of group.storeKeys) {
    if (typeof storeKey !== 'string' || !storeKey.startsWith(storeKeyPrefix)) {
      return {
        category: 'store-key',
        message: `Store 键与目标身份不一致: index=${position}, key=${String(storeKey)}`,
      };
    }
    const keyPlatform = storeKey.slice(storeKeyPrefix.length);
    const sharedPlatformMatches =
      group.platform === GENERAL_PLATFORM || group.platform === SHARED_PLATFORM
        ? keyPlatform === GENERAL_PLATFORM || keyPlatform === SHARED_PLATFORM
        : keyPlatform === group.platform;
    if (
      !isSafeRelativeIdentifier(keyPlatform, false) ||
      (group.platform !== undefined && !sharedPlatformMatches)
    ) {
      return {
        category: 'store-key',
        message: `Store 键与目标平台不一致: index=${position}, key=${storeKey}, platform=${String(group.platform)}`,
      };
    }
  }

  if (group.targetPath !== undefined) {
    if (typeof group.targetPath !== 'string' || !path.isAbsolute(group.targetPath)) {
      return { category: 'target-path', message: `目标不是绝对路径: index=${position}` };
    }
    const commitRoot = path.join(storePath, libName, commit);
    const expectedTarget = group.platform === undefined
      ? commitRoot
      : group.platform === GENERAL_PLATFORM || group.platform === SHARED_PLATFORM
        ? path.join(commitRoot, SHARED_PLATFORM)
        : path.join(commitRoot, group.platform);
    if (pathsEqual(group.targetPath, storePath)) {
      return { category: 'target-path', message: `目标等于 Store 根目录: index=${position}` };
    }
    const targetInsideStore = isPathInside(storePath, group.targetPath, false);
    if (targetInsideStore && !pathsEqual(group.targetPath, expectedTarget)) {
      return {
        category: 'target-path',
        message: `目标与库版本身份不一致: index=${position}, target=${group.targetPath}, expected=${expectedTarget}`,
      };
    }
    if (!targetInsideStore && !options.allowOutOfStoreTarget) {
      return {
        category: 'target-path',
        message: `目标超出 Store 目录: index=${position}, target=${group.targetPath}`,
      };
    }
  }

  if (
    group.index !== position ||
    !GROUP_STATES.has(group.state as CleanupJournalGroupState) ||
    (group.deleteKind !== undefined &&
      !['commit', 'platform', 'shared', 'registry-only'].includes(String(group.deleteKind))) ||
    (group.requireUnreferenced !== undefined &&
      typeof group.requireUnreferenced !== 'boolean') ||
    (group.expectedRelease !== undefined && !validateSpaceAmount(group.expectedRelease)) ||
    !deleteKindMatchesTarget(group) ||
    (group.error !== undefined && typeof group.error !== 'string') ||
    (group.state === 'failed' ? !group.error : group.error !== undefined)
  ) {
    return {
      category: 'state-condition',
      message: `组状态或删除条件无效: index=${position}, state=${String(group.state)}, deleteKind=${String(group.deleteKind)}`,
    };
  }
  return undefined;
}

function validateSpaceAmount(amount: unknown): amount is SpaceAmount {
  return (
    isRecord(amount) &&
    Number.isFinite(amount.bytes) &&
    (amount.bytes as number) >= 0 &&
    ['allocated', 'logical', 'recorded', 'estimated'].includes(String(amount.basis)) &&
    ['exact', 'approximate', 'partial', 'stale'].includes(String(amount.quality)) &&
    Number.isFinite(amount.observedAt) &&
    (amount.observedAt as number) >= 0 &&
    (amount.capturedAt === undefined ||
      (Number.isFinite(amount.capturedAt) && (amount.capturedAt as number) >= 0)) &&
    (amount.reason === undefined || typeof amount.reason === 'string')
  );
}

function inspectJournalInvalidity(
  data: unknown,
  options: { filePath?: string; allowOutOfStoreTarget?: boolean } = {}
): CleanupJournalValidationFailure | undefined {
  if (!isRecord(data)) {
    return { category: 'state-condition', message: '日志根节点不是对象' };
  }
  const planId = data.planId;
  if (!isSafeRelativeIdentifier(planId, false)) {
    return { category: 'file-name-plan', message: `计划编号无效: plan=${String(planId)}` };
  }
  if (
    options.filePath !== undefined &&
    path.basename(options.filePath) !== `${planId}.json`
  ) {
    return {
      category: 'file-name-plan',
      message: `文件名与计划编号不一致: file=${path.basename(options.filePath)}, plan=${planId}`,
    };
  }
  if (
    data.version !== 1 ||
    typeof data.storePath !== 'string' ||
    !path.isAbsolute(data.storePath) ||
    !CLEANUP_REASONS.has(data.reason as CleanupPlan['reason']) ||
    !Number.isFinite(data.createdAt) ||
    (data.createdAt as number) < 0
  ) {
    return { category: 'state-condition', message: '日志版本、计划、Store 或时间字段无效' };
  }
  const groups = data.groups;
  if (!Array.isArray(groups)) {
    return { category: 'state-condition', message: '清理组不是数组' };
  }
  for (const [position, group] of groups.entries()) {
    const invalidity = inspectGroupInvalidity(group, position, data.storePath, {
      allowOutOfStoreTarget: options.allowOutOfStoreTarget === true,
    });
    if (invalidity) return invalidity;
  }
  if (
    (data.allowUnknownIntegrityVersion !== undefined &&
      typeof data.allowUnknownIntegrityVersion !== 'boolean') ||
    (data.allowUnknownIntegrityVersion === true && data.reason !== 'reset') ||
    (data.deferredUntilProjectReferencesRemoved !== undefined &&
      typeof data.deferredUntilProjectReferencesRemoved !== 'boolean') ||
    (data.deferredUntilProjectReferencesRemoved === true &&
      data.reason !== 'reset' &&
      data.reason !== 'unlink') ||
    (data.deferredUntilProjectReferencesRemoved === true &&
      !groups.every(
        (group) =>
          isRecord(group) &&
          group.deleteKind !== undefined &&
          group.requireUnreferenced !== undefined &&
          group.expectedRelease !== undefined
      ))
  ) {
    return { category: 'state-condition', message: '日志授权或延期删除条件无效' };
  }
  return undefined;
}

function validateJournal(
  data: unknown,
  options: { filePath?: string; allowOutOfStoreTarget?: boolean } = {}
): boolean {
  return inspectJournalInvalidity(data, options) === undefined;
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
    await journal.persist(data);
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
    const directory = path.resolve(journalDir);
    logResultSafely(
      () =>
        logger.debug(
          `[space-cleanup-journal] 清理日志检查开始: journalDir=${directory}, action=read-pending`
        ),
      `cleanup-journal-inspection-start:${directory}`
    );
    let entries: Awaited<ReturnType<typeof journalFileRepository.list>>;
    try {
      entries = await journalFileRepository.list(directory);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        logResultSafely(
          () =>
            logger.debug(
              `[space-cleanup-journal] 清理日志检查完成: journalDir=${directory}, ` +
                'files=0, pending=0, corrupted=0, directory=missing'
            ),
          `cleanup-journal-inspection-missing:${directory}`
        );
        return { journals: [], corruptedFiles: [] };
      }
      logResultSafely(
        () =>
          logger.error(
            `[space-cleanup-journal] 清理日志目录读取失败: journalDir=${directory}, ` +
              `code=${code ?? 'unknown'}, message=${(err as Error).message}, ` +
              'state=blocked, action=stop-before-store-write'
          ),
        `cleanup-journal-directory-read-failure:${directory}`
      );
      throw err;
    }
    const journals: CleanupJournal[] = [];
    const corruptedFiles: string[] = [];
    const corruptedDetails: CleanupJournalCorruption[] = [];
    for (const entry of entries) {
      const filePath = entry.filePath;
      try {
        let data: CleanupJournalData;
        try {
          data = await journalFileRepository.readJson<CleanupJournalData>(entry);
        } catch (err) {
          const stage = err instanceof JournalFileError ? err.stage : 'read';
          const detail = {
            file: filePath,
            category: (stage === 'parse' ? 'json-parse' : 'state-condition') as
              CleanupJournalCorruptionCategory,
            message: (err as Error).message,
          };
          corruptedFiles.push(filePath);
          corruptedDetails.push(detail);
          logResultSafely(
            () =>
              logger.error(
                `[space-cleanup-journal] 历史日志读取失败: file=${filePath}, ` +
                  `stage=${stage}, category=${detail.category}, ` +
                  `code=${err instanceof JournalFileError ? err.code ?? (stage === 'location' ? 'invalid-location' : stage === 'parse' ? 'invalid-json' : 'unknown') : (err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
                  `message=${detail.message}, state=corrupted, ` +
                  'action=keep-file-and-stop-cleanup-recovery'
              ),
            `cleanup-journal-corruption:${detail.category}:${filePath}`
          );
          continue;
        }
        // 历史日志可能由旧版本或外部损坏形成 Store 外绝对目标。读取阶段保留其余
        // 身份校验，由 CleanupExecutor 在任何写入前生成结构化中断并保留原日志。
        const invalidity = inspectJournalInvalidity(data, {
          filePath,
          allowOutOfStoreTarget: true,
        });
        if (invalidity) {
          corruptedFiles.push(filePath);
          const detail = {
            file: filePath,
            category: invalidity.category,
            message: invalidity.message,
          };
          corruptedDetails.push(detail);
          logResultSafely(
            () =>
              logger.error(
                `[space-cleanup-journal] 历史日志损坏: file=${filePath}, category=${invalidity.category}, ` +
                  `message=${detail.message}, action=keep-file`
              ),
            `cleanup-journal-corruption:${invalidity.category}:${filePath}`
          );
          continue;
        }
        journals.push(new CleanupJournal(data, filePath));
      } catch (err) {
        corruptedFiles.push(filePath);
        const detail = {
          file: filePath,
          category: 'state-condition' as const,
          message: (err as Error).message,
        };
        corruptedDetails.push(detail);
        logResultSafely(
          () =>
            logger.error(
              `[space-cleanup-journal] 历史日志读取失败: file=${filePath}, category=${detail.category}, ` +
                `message=${detail.message}, action=keep-file`
            ),
          `cleanup-journal-corruption:${detail.category}:${filePath}`
        );
      }
    }
    const inspection = { journals, corruptedFiles, corruptedDetails };
    logResultSafely(
      () =>
        logger.debug(
          `[space-cleanup-journal] 清理日志检查完成: journalDir=${directory}, files=${entries.length}, ` +
            `pending=${journals.length}, corrupted=${corruptedFiles.length}, ` +
            `ids=${journals.map((journal) => journal.getData().planId).join(',') || 'none'}, ` +
            `directory=${entries.length === 0 ? 'missing-or-empty' : 'available'}, ` +
            'recovery=resume-valid-and-keep-corrupted'
        ),
      `cleanup-journal-inspection-complete:${directory}`
    );
    return inspection;
  }

  getData(): CleanupJournalData {
    return structuredClone(this.data);
  }

  async updateGroup(index: number, state: CleanupJournalGroupState, error?: string): Promise<void> {
    const group = this.data.groups[index];
    if (!group) {
      logResultSafely(
        () =>
          logger.error(
            `[space-cleanup-journal] 清理日志状态输入无效: plan=${this.data.planId}, ` +
              `index=${index}, to=${state}, code=group-not-found, state=rejected, ` +
              'action=keep-file-and-memory'
          ),
        `cleanup-journal-state-invalid:${this.data.planId}:${index}`
      );
      throw new Error(`清理日志不存在组 ${index}`);
    }
    if (state !== group.state && !GROUP_TRANSITIONS[group.state].has(state)) {
      logResultSafely(
        () =>
          logger.error(
            `[space-cleanup-journal] 清理日志状态输入无效: plan=${this.data.planId}, ` +
              `index=${index}, from=${group.state}, to=${state}, code=invalid-transition, ` +
              'state=rejected, action=keep-file-and-memory'
          ),
        `cleanup-journal-state-invalid:${this.data.planId}:${index}`
      );
      throw new Error(`清理日志组状态跳转不合法: ${group.state} -> ${state}`);
    }
    const previousState = group.state;
    logResultSafely(
      () =>
        logger.debug(
          `[space-cleanup-journal] 清理日志状态写入开始: plan=${this.data.planId}, ` +
            `index=${index}, from=${previousState}, to=${state}, hasError=${error !== undefined}`
        ),
      `cleanup-journal-state-write-start:${this.data.planId}:${index}`
    );
    const next = structuredClone(this.data);
    next.groups[index].state = state;
    if (error) next.groups[index].error = error;
    else delete next.groups[index].error;
    try {
      await this.persist(next);
    } catch (saveError) {
      logResultSafely(
        () =>
          logger.error(
            `[space-cleanup-journal] 清理日志状态写入失败: plan=${this.data.planId}, ` +
              `index=${index}, from=${previousState}, to=${state}, ` +
              `memoryState=${this.data.groups[index].state}, error=${(saveError as Error).message}, ` +
              'action=keep-old-file-and-memory'
          ),
        `cleanup-journal-state-write-failure:${this.data.planId}:${index}`
      );
      throw saveError;
    }
    logResultSafely(
      () =>
        logger.debug(
          `[space-cleanup-journal] 清理日志状态写入完成: plan=${this.data.planId}, ` +
            `index=${index}, from=${previousState}, to=${state}`
        ),
      `cleanup-journal-state-write-complete:${this.data.planId}:${index}`
    );
  }

  async complete(): Promise<void> {
    logResultSafely(
      () =>
        logger.debug(
          `[space-cleanup-journal] 清理日志删除开始: plan=${this.data.planId}, path=${this.filePath}`
        ),
      `cleanup-journal-remove-start:${this.data.planId}`
    );
    try {
      await journalFileRepository.remove(this.filePath);
    } catch (err) {
      logResultSafely(
        () =>
          logger.error(
            `[space-cleanup-journal] 清理日志删除失败: plan=${this.data.planId}, ` +
              `path=${this.filePath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
              `message=${(err as Error).message}, state=pending, ` +
              'action=keep-file-and-retry-cleanup-recovery'
          ),
        `cleanup-journal-remove-failure:${this.data.planId}`
      );
      throw err;
    }
    logResultSafely(
      () =>
        logger.debug(
          `[space-cleanup-journal] 清理日志删除完成: plan=${this.data.planId}, path=${this.filePath}`
        ),
      `cleanup-journal-remove-complete:${this.data.planId}`
    );
  }

  private async persist(next: CleanupJournalData): Promise<void> {
    if (!validateJournal(next, { filePath: this.filePath })) {
      throw new Error(`清理日志状态不合法: ${next.planId}`);
    }
    await journalFileRepository.writeJson(this.filePath, next);
    this.data = next;
  }
}
