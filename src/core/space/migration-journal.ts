import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { getConfigDir } from '../platform.js';
import {
  JournalFileError,
  journalFileRepository,
} from '../journal-file-repository.js';
import * as logger from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';

export type MigrationPhase =
  | 'prepared'
  | 'copying'
  | 'copied'
  | 'promoting'
  | 'promoted'
  | 'configSwitched'
  | 'linksUpdating'
  | 'linksUpdated'
  | 'sourcePreserved'
  | 'sourceRemoved';

const MIGRATION_PHASES = new Set<MigrationPhase>([
  'prepared',
  'copying',
  'copied',
  'promoting',
  'promoted',
  'configSwitched',
  'linksUpdating',
  'linksUpdated',
  'sourcePreserved',
  'sourceRemoved',
]);

const DESTINATION_IDENTITY_PHASES = new Set<MigrationPhase>([
  'promoted',
  'configSwitched',
  'linksUpdating',
  'linksUpdated',
  'sourcePreserved',
  'sourceRemoved',
]);

const PHASE_TRANSITIONS: Record<MigrationPhase, ReadonlySet<MigrationPhase>> = {
  prepared: new Set(['copying']),
  copying: new Set(['copied']),
  copied: new Set(['promoting']),
  promoting: new Set(),
  promoted: new Set(['configSwitched']),
  configSwitched: new Set(['linksUpdating']),
  linksUpdating: new Set(['linksUpdated']),
  linksUpdated: new Set(['sourcePreserved', 'sourceRemoved']),
  sourcePreserved: new Set(),
  sourceRemoved: new Set(),
};

const ID_PATTERN = /^[a-f0-9]{16}$/;
const logResultSafely = createSafeResultLogger('migrate');

export interface MigrationJournalData {
  version: 1;
  id: string;
  sourcePath: string;
  destinationPath: string;
  stagingPath: string;
  sourceDevice: number;
  sourceInode: number;
  destinationDevice?: number;
  destinationInode?: number;
  keepOld: boolean;
  phase: MigrationPhase;
  createdAt: number;
  updatedAt: number;
}

function defaultJournalDir(): string {
  return path.join(getConfigDir(), 'space-migrations');
}

function isNormalizedAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    path.isAbsolute(value) &&
    path.normalize(value) === value &&
    path.resolve(value) === value
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function pathsEqual(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/**
 * 迁移日志只接受可由协调器继续执行的完整快照。阶段到达 promoted 后必须同时保存
 * 目标目录身份，防止源目录处理期间把其他目录误认为本次迁移产物。
 */
interface JournalValidationResult {
  valid: boolean;
  failures: string[];
}

function expectedStagingPath(destinationPath: string, id: string): string {
  return path.join(
    path.dirname(destinationPath),
    `.${path.basename(destinationPath)}.tanmi-dock-migrate-${id}`
  );
}

/**
 * 早期 version=1 日志会把相对 destinationPath 解析为绝对路径，却保留相对
 * stagingPath。当前工作目录可以把相对路径严格解析到预期位置时允许父级跳转；
 * 跨工作目录恢复只接受没有父级跳转且与目标绝对路径末尾完全一致的旧表示。
 */
function normalizeLegacyJournal(data: unknown): unknown {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const value = data as MigrationJournalData;
  if (
    value.version !== 1 ||
    !isNormalizedAbsolutePath(value.destinationPath) ||
    typeof value.id !== 'string' ||
    !ID_PATTERN.test(value.id) ||
    typeof value.stagingPath !== 'string' ||
    path.isAbsolute(value.stagingPath) ||
    path.normalize(value.stagingPath) !== value.stagingPath
  ) {
    return data;
  }
  const expected = expectedStagingPath(value.destinationPath, value.id);
  const suffix = `${path.sep}${value.stagingPath}`;
  const resolvesToExpected = pathsEqual(path.resolve(value.stagingPath), expected);
  const hasParentTraversal = value.stagingPath.split(path.sep).includes('..');
  const portableSuffixMatches = !hasParentTraversal &&
    (expected.endsWith(suffix) || value.stagingPath === path.basename(expected));
  if (!resolvesToExpected && !portableSuffixMatches) return data;
  return { ...value, stagingPath: expected };
}

function validateJournal(data: unknown, filePath?: string): JournalValidationResult {
  const failures: string[] = [];
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, failures: ['record'] };
  }
  const value = data as Record<string, unknown>;
  if (value.version !== 1) failures.push('version');
  const validId = typeof value.id === 'string' && ID_PATTERN.test(value.id);
  if (!validId) failures.push('id');
  if (filePath !== undefined && validId && path.basename(filePath) !== `${value.id}.json`) failures.push('file-name-id');
  if (!isNormalizedAbsolutePath(value.sourcePath)) failures.push('source-path');
  if (!isNormalizedAbsolutePath(value.destinationPath)) failures.push('destination-path');
  if (!isNormalizedAbsolutePath(value.stagingPath)) failures.push('staging-path');
  if (!isNonNegativeInteger(value.sourceDevice) || !isNonNegativeInteger(value.sourceInode)) failures.push('source-identity');
  if (typeof value.keepOld !== 'boolean') failures.push('source-policy');
  const validPhase = MIGRATION_PHASES.has(value.phase as MigrationPhase);
  if (!validPhase) failures.push('phase');
  if (!isNonNegativeInteger(value.createdAt) || !isNonNegativeInteger(value.updatedAt)) failures.push('timestamp');

  if (validId && isNormalizedAbsolutePath(value.destinationPath) && isNormalizedAbsolutePath(value.stagingPath)) {
    const expected = expectedStagingPath(value.destinationPath, value.id as string);
    if (!pathsEqual(value.stagingPath, expected)) failures.push('staging-path');
  }
  if (
    isNormalizedAbsolutePath(value.sourcePath) &&
    isNormalizedAbsolutePath(value.destinationPath) &&
    pathsEqual(value.sourcePath, value.destinationPath)
  ) failures.push('destination-path');
  if (
    isNormalizedAbsolutePath(value.stagingPath) &&
    ((isNormalizedAbsolutePath(value.sourcePath) && pathsEqual(value.sourcePath, value.stagingPath)) ||
      (isNormalizedAbsolutePath(value.destinationPath) && pathsEqual(value.destinationPath, value.stagingPath)))
  ) failures.push('staging-path');

  const phase = value.phase as MigrationPhase;
  const destinationIdentityRequired = validPhase && DESTINATION_IDENTITY_PHASES.has(phase);
  const hasDestinationIdentity =
    isNonNegativeInteger(value.destinationDevice) &&
    isNonNegativeInteger(value.destinationInode);
  if (validPhase && (
    (destinationIdentityRequired && !hasDestinationIdentity) ||
    (!destinationIdentityRequired &&
      (value.destinationDevice !== undefined || value.destinationInode !== undefined))
  )) failures.push('destination-identity');
  if (validPhase && typeof value.keepOld === 'boolean') {
    if (
      (phase === 'sourcePreserved' && value.keepOld !== true) ||
      (phase === 'sourceRemoved' && value.keepOld !== false)
    ) failures.push('source-policy');
  }
  return { valid: failures.length === 0, failures: [...new Set(failures)] };
}

function logSafely(message: string, context: string): void {
  logResultSafely(() => logger.debug(message), context);
}

/** Store 迁移的持久状态，用于进程中断后的前向恢复。 */
export class MigrationJournal {
  private constructor(
    private data: MigrationJournalData,
    private readonly filePath: string
  ) {}

  static async create(
    sourcePath: string,
    destinationPath: string,
    keepOld: boolean,
    journalDir: string = defaultJournalDir()
  ): Promise<MigrationJournal> {
    const id = crypto.randomBytes(8).toString('hex');
    const resolvedSourcePath = path.resolve(sourcePath);
    const resolvedDestinationPath = path.resolve(destinationPath);
    const destinationParent = path.dirname(resolvedDestinationPath);
    const stagingPath = path.join(
      destinationParent,
      `.${path.basename(resolvedDestinationPath)}.tanmi-dock-migrate-${id}`
    );
    logSafely(
      `[migration-journal] 创建开始: id=${id}, source=${resolvedSourcePath}, ` +
        `destination=${resolvedDestinationPath}, staging=${stagingPath}, keepOld=${keepOld}, ` +
        `journalDir=${path.resolve(journalDir)}, action=stat-source-and-save-prepared`,
      `migration-journal-create-start:${id}`
    );
    const sourceStat = await fs.stat(resolvedSourcePath);
    const now = Date.now();
    const data: MigrationJournalData = {
      version: 1,
      id,
      sourcePath: resolvedSourcePath,
      destinationPath: resolvedDestinationPath,
      stagingPath,
      sourceDevice: sourceStat.dev,
      sourceInode: sourceStat.ino,
      keepOld,
      phase: 'prepared',
      createdAt: now,
      updatedAt: now,
    };
    const journal = new MigrationJournal(
      data,
      path.join(path.resolve(journalDir), `${id}.json`)
    );
    await journal.persist(data, 'create');
    logSafely(
      `[migration-journal] 创建完成: id=${id}, phase=prepared, ` +
        `file=${journal.filePath}, sourceDevice=${sourceStat.dev}, sourceInode=${sourceStat.ino}, ` +
        'state=persisted, recovery=resume-forward',
      `migration-journal-create-complete:${id}`
    );
    return journal;
  }

  static async listPending(journalDir: string = defaultJournalDir()): Promise<MigrationJournal[]> {
    const directory = path.resolve(journalDir);
    logSafely(
      `[migration-journal] 待恢复日志检查开始: journalDir=${directory}, ` +
        'action=list-read-parse-validate',
      `migration-journal-list-start:${directory}`
    );
    let entries: Awaited<ReturnType<typeof journalFileRepository.list>>;
    try {
      entries = await journalFileRepository.list(directory);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
      logResultSafely(
        () =>
          logger.error(
            `[migration-journal] 日志目录读取失败: journalDir=${directory}, stage=list, ` +
              `code=${code}, message=${(err as Error).message}, state=blocked, ` +
              'action=stop-before-migration-recovery'
          ),
        `migration-journal-list-failure:${directory}`
      );
      throw err;
    }

    const journals: MigrationJournal[] = [];
    for (const entry of entries) {
      let parsed: MigrationJournalData;
      try {
        parsed = await journalFileRepository.readJson<MigrationJournalData>(entry);
      } catch (err) {
        const stage = err instanceof JournalFileError ? err.stage : 'read';
        const code = err instanceof JournalFileError
          ? err.code ??
            (stage === 'location'
              ? 'invalid-location'
              : stage === 'parse'
                ? 'invalid-json'
                : 'unknown')
          : (err as NodeJS.ErrnoException).code ?? 'unknown';
        logResultSafely(
          () =>
            logger.error(
              `[migration-journal] 日志读取失败: file=${entry.filePath}, stage=${stage}, ` +
                `code=${code}, message=${(err as Error).message}, state=corrupted, ` +
                'action=keep-file-and-stop-migration-recovery'
            ),
          `migration-journal-read-failure:${entry.filePath}`
        );
        throw new Error(`迁移日志损坏: ${entry.filePath} - ${(err as Error).message}`, {
          cause: err,
        });
      }
      parsed = normalizeLegacyJournal(parsed) as MigrationJournalData;
      const validation = validateJournal(parsed, entry.filePath);
      if (!validation.valid) {
        const failureList = validation.failures.join(',');
        logResultSafely(
          () =>
            logger.error(
                `[migration-journal] 日志字段校验失败: file=${entry.filePath}, stage=validate, ` +
                `id=${parsed?.id ?? 'unknown'}, phase=${parsed?.phase ?? 'unknown'}, ` +
                `code=invalid-fields, failures=${failureList}, state=corrupted, ` +
                'action=keep-file-and-stop-migration-recovery'
            ),
          `migration-journal-validation-failure:${entry.filePath}`
        );
        throw new Error(`迁移日志格式无效: ${entry.filePath}，失败项: ${failureList}`);
      }
      logSafely(
        `[migration-journal] 日志校验完成: file=${entry.filePath}, id=${parsed.id}, ` +
          `phase=${parsed.phase}, source=${parsed.sourcePath}, destination=${parsed.destinationPath}, ` +
          'state=pending, recovery=resume-forward',
        `migration-journal-validation-complete:${parsed.id}`
      );
      journals.push(new MigrationJournal(parsed, entry.filePath));
    }
    journals.sort((left, right) => left.data.createdAt - right.data.createdAt);
    logSafely(
      `[migration-journal] 待恢复日志检查完成: journalDir=${directory}, ` +
        `files=${entries.length}, pending=${journals.length}, ` +
        `ids=${journals.map((journal) => journal.data.id).join(',') || 'none'}, ` +
        'recovery=resume-in-created-order',
      `migration-journal-list-complete:${directory}`
    );
    return journals;
  }

  getData(): MigrationJournalData {
    return structuredClone(this.data);
  }

  async update(phase: MigrationPhase): Promise<void> {
    const currentPhase = this.data.phase;
    if (phase !== currentPhase && !PHASE_TRANSITIONS[currentPhase].has(phase)) {
      logResultSafely(
        () =>
          logger.error(
            `[migration-journal] 阶段更新输入无效: id=${this.data.id}, ` +
              `from=${currentPhase}, to=${phase}, code=invalid-transition, state=rejected, ` +
              'action=keep-old-file-and-memory'
          ),
        `migration-journal-transition-invalid:${this.data.id}:${phase}`
      );
      throw new Error(`迁移日志阶段转换不合法: ${currentPhase} -> ${phase}`);
    }
    if (
      (phase === 'sourcePreserved' && !this.data.keepOld) ||
      (phase === 'sourceRemoved' && this.data.keepOld)
    ) {
      logResultSafely(
        () =>
          logger.error(
            `[migration-journal] 源目录阶段输入无效: id=${this.data.id}, ` +
              `from=${currentPhase}, to=${phase}, keepOld=${this.data.keepOld}, ` +
              'code=source-policy-mismatch, state=rejected, action=keep-old-file-and-memory'
          ),
        `migration-journal-source-policy-invalid:${this.data.id}:${phase}`
      );
      throw new Error(
        `迁移日志源目录处理阶段与 keepOld 不一致: phase=${phase}, keepOld=${this.data.keepOld}`
      );
    }
    const next = { ...this.data, phase, updatedAt: Date.now() };
    await this.persist(next, 'update-phase');
  }

  /** 原子记录提升完成和目标目录身份，供源目录删除后的恢复校验使用。 */
  async markPromoted(destinationDevice: number, destinationInode: number): Promise<void> {
    if (this.data.phase !== 'promoting') {
      logResultSafely(
        () =>
          logger.error(
            `[migration-journal] 目标提升输入无效: id=${this.data.id}, ` +
              `from=${this.data.phase}, to=promoted, code=invalid-transition, ` +
              'state=rejected, action=keep-old-file-and-memory'
          ),
        `migration-journal-promoted-invalid:${this.data.id}`
      );
      throw new Error(`迁移日志阶段转换不合法: ${this.data.phase} -> promoted`);
    }
    if (!isNonNegativeInteger(destinationDevice) || !isNonNegativeInteger(destinationInode)) {
      throw new Error('迁移目标目录身份无效，无法记录 promoted 阶段');
    }
    const next: MigrationJournalData = {
      ...this.data,
      destinationDevice,
      destinationInode,
      phase: 'promoted',
      updatedAt: Date.now(),
    };
    await this.persist(next, 'mark-promoted');
  }

  async complete(): Promise<void> {
    logSafely(
      `[migration-journal] 日志删除开始: id=${this.data.id}, phase=${this.data.phase}, ` +
        `file=${this.filePath}, action=remove-and-clean-empty-directory`,
      `migration-journal-remove-start:${this.data.id}`
    );
    try {
      await journalFileRepository.remove(this.filePath, { removeEmptyDirectory: true });
    } catch (err) {
      logResultSafely(
        () =>
          logger.error(
            `[migration-journal] 日志删除失败: id=${this.data.id}, phase=${this.data.phase}, ` +
              `file=${this.filePath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
              `message=${(err as Error).message}, state=pending, ` +
              'action=keep-file-and-retry-forward'
          ),
        `migration-journal-remove-failure:${this.data.id}`
      );
      throw err;
    }
    logSafely(
      `[migration-journal] 日志删除完成: id=${this.data.id}, phase=${this.data.phase}, ` +
        `file=${this.filePath}, state=completed, recovery=none`,
      `migration-journal-remove-complete:${this.data.id}`
    );
  }

  private async persist(next: MigrationJournalData, operation: string): Promise<void> {
    const validation = validateJournal(next, this.filePath);
    if (!validation.valid) {
      const failureList = validation.failures.join(',');
      logResultSafely(
        () =>
          logger.error(
            `[migration-journal] 状态写入前校验失败: id=${next.id}, phase=${next.phase}, ` +
              `operation=${operation}, file=${this.filePath}, failures=${failureList}, ` +
              'state=unchanged, action=reject-before-write'
          ),
        `migration-journal-write-validation-failure:${next.id}:${operation}`
      );
      throw new Error(
        `迁移日志状态无效: id=${next.id}, phase=${next.phase}, operation=${operation}, ` +
          `失败项=${failureList}`
      );
    }
    logSafely(
      `[migration-journal] 状态写入开始: id=${next.id}, from=${this.data.phase}, ` +
        `to=${next.phase}, operation=${operation}, file=${this.filePath}, ` +
        `destinationIdentity=${next.destinationDevice ?? 'none'}:${next.destinationInode ?? 'none'}`,
      `migration-journal-write-start:${next.id}:${operation}`
    );
    try {
      await journalFileRepository.writeJson(this.filePath, next);
    } catch (err) {
      logResultSafely(
        () =>
          logger.error(
            `[migration-journal] 状态写入失败: id=${next.id}, from=${this.data.phase}, ` +
              `to=${next.phase}, operation=${operation}, file=${this.filePath}, ` +
              `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
              `message=${(err as Error).message}, memoryPhase=${this.data.phase}, ` +
              'state=unchanged, action=keep-old-file-and-retry-forward'
          ),
        `migration-journal-write-failure:${next.id}:${operation}`
      );
      throw err;
    }
    this.data = next;
    logSafely(
      `[migration-journal] 状态写入完成: id=${next.id}, phase=${next.phase}, ` +
        `operation=${operation}, file=${this.filePath}, state=persisted, recovery=resume-forward`,
      `migration-journal-write-complete:${next.id}:${operation}`
    );
  }
}
