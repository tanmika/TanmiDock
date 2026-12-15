import path from 'path';
import {
  GENERAL_PLATFORM,
  getConfigDir,
  KNOWN_PLATFORM_VALUES,
  SHARED_PLATFORM,
} from './platform.js';
import * as logger from '../utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../types/index.js';
import { classifyIntegrityVersion } from './store-integrity.js';
import { JournalFileError, journalFileRepository } from './journal-file-repository.js';
import { createSafeResultLogger } from '../utils/result-logger.js';

const logResultSafely = createSafeResultLogger('store');
const debugResultSafely = (message: string, context: string): void =>
  logResultSafely(() => logger.debug(message), context);
const warnResultSafely = (message: string, context: string): void =>
  logResultSafely(() => logger.warn(message), context);

export type StoreReplacementPhase =
  | 'staging'
  | 'staged'
  | 'replacing'
  | 'promoted'
  | 'registry-saved';

type StoreReplacementTargetState = StoreReplacementTarget['state'];

const PHASES = new Set<StoreReplacementPhase>([
  'staging',
  'staged',
  'replacing',
  'promoted',
  'registry-saved',
]);
const TARGET_STATES = new Set<StoreReplacementTargetState>([
  'planned',
  'staged',
  'exchanging',
  'backed-up',
  'promoted',
  'restoring',
  'restored',
]);
const PHASE_TARGET_STATES: Record<StoreReplacementPhase, ReadonlySet<StoreReplacementTargetState>> = {
  staging: new Set(['planned', 'staged']),
  staged: new Set(['staged']),
  replacing: new Set(['staged', 'exchanging', 'backed-up', 'promoted', 'restoring', 'restored']),
  promoted: new Set(['promoted', 'restoring', 'restored']),
  'registry-saved': new Set(['promoted', 'restoring', 'restored']),
};
const PHASE_TRANSITIONS: Record<StoreReplacementPhase, ReadonlySet<StoreReplacementPhase>> = {
  staging: new Set(['staged']),
  staged: new Set(['replacing']),
  replacing: new Set(['promoted']),
  promoted: new Set(['registry-saved']),
  'registry-saved': new Set(),
};
const TARGET_TRANSITIONS: Record<
  StoreReplacementTargetState,
  ReadonlySet<StoreReplacementTargetState>
> = {
  planned: new Set(['staged']),
  staged: new Set(['exchanging', 'backed-up', 'restoring']),
  exchanging: new Set(['promoted', 'restoring', 'restored']),
  'backed-up': new Set(['promoted', 'restoring', 'restored']),
  promoted: new Set(['restoring', 'restored']),
  restoring: new Set(['restored']),
  restored: new Set(),
};

interface StoreReplacementContentIdentity {
  size: number;
  fileCount: number;
  nodeCount: number;
  contentHash: string;
  integrityVersion: 2;
}

export interface StoreReplacementTarget {
  platform: string;
  sourcePath: string;
  stagingPath: string;
  targetPath: string;
  backupPath: string;
  state: 'planned' | 'staged' | 'exchanging' | 'backed-up' | 'promoted' | 'restoring' | 'restored';
  /** 替换前的实际内容身份，用于确认中断后的目标是否已经恢复。 */
  oldIntegrity: StoreReplacementContentIdentity;
  integrity?: StoreReplacementContentIdentity;
  oldEntry: StoreEntry;
  newEntry?: StoreEntry;
}

export interface StoreReplacementJournalData {
  version: 2;
  id: string;
  libName: string;
  commit: string;
  storePath: string;
  stagingRoot: string;
  phase: StoreReplacementPhase;
  targets: StoreReplacementTarget[];
  /** 替换前的库级登记；null 表示替换前尚未建立该登记。 */
  oldLibrary: LibraryInfo | null;
  /** 由全部 Store 条目推导的替换后库级登记。 */
  newLibrary?: LibraryInfo;
  createdAt: number;
  updatedAt: number;
}

function defaultJournalDir(): string {
  return path.join(getConfigDir(), 'store-replacements');
}

function isPathInside(root: string, target: string, allowEqual = true): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return allowEqual;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function pathsEqual(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function validStoreEntryBase(entry: StoreEntry | undefined): entry is StoreEntry {
  return entry !== undefined &&
    typeof entry.libName === 'string' &&
    typeof entry.commit === 'string' &&
    typeof entry.platform === 'string' &&
    typeof entry.branch === 'string' &&
    typeof entry.url === 'string' &&
    Number.isFinite(entry.size) && entry.size >= 0 &&
    (entry.fileCount === undefined ||
      (Number.isFinite(entry.fileCount) && entry.fileCount >= 0)) &&
    (entry.nodeCount === undefined ||
      (Number.isFinite(entry.nodeCount) && entry.nodeCount >= 0)) &&
    (entry.contentHash === undefined || typeof entry.contentHash === 'string') &&
    Array.isArray(entry.usedBy) && entry.usedBy.every((project) => typeof project === 'string') &&
    (entry.unlinkedAt === undefined ||
      (Number.isFinite(entry.unlinkedAt) && entry.unlinkedAt >= 0)) &&
    typeof entry.createdAt === 'string' &&
    typeof entry.lastAccess === 'string';
}

function validLibraryInfo(library: LibraryInfo | undefined): library is LibraryInfo {
  return library !== undefined &&
    typeof library.libName === 'string' &&
    typeof library.commit === 'string' &&
    typeof library.branch === 'string' &&
    typeof library.url === 'string' &&
    Array.isArray(library.platforms) &&
    library.platforms.every((platform) => typeof platform === 'string') &&
    Number.isFinite(library.size) && library.size >= 0 &&
    (library.isGeneral === undefined || typeof library.isGeneral === 'boolean') &&
    Array.isArray(library.referencedBy) &&
    library.referencedBy.every((project) => typeof project === 'string') &&
    typeof library.createdAt === 'string' &&
    typeof library.lastAccess === 'string' &&
    (library.unavailablePlatforms === undefined ||
      (Array.isArray(library.unavailablePlatforms) &&
        library.unavailablePlatforms.every((platform) => typeof platform === 'string')));
}

function validate(data: StoreReplacementJournalData): boolean {
  if (
    data.version !== 2 ||
    !/^[a-f0-9]{16}$/.test(data.id) ||
    !data.libName ||
    !data.commit ||
    !data.storePath ||
    !data.stagingRoot ||
    !PHASES.has(data.phase) ||
    !Array.isArray(data.targets) ||
    data.targets.length === 0 ||
    !Number.isFinite(data.createdAt) ||
    !Number.isFinite(data.updatedAt)
  ) return false;
  if (
    (data.oldLibrary !== null && !validLibraryInfo(data.oldLibrary)) ||
    (data.oldLibrary !== null &&
      (data.oldLibrary.libName !== data.libName || data.oldLibrary.commit !== data.commit)) ||
    (data.newLibrary !== undefined && !validLibraryInfo(data.newLibrary)) ||
    (data.newLibrary !== undefined &&
      (data.newLibrary.libName !== data.libName || data.newLibrary.commit !== data.commit)) ||
    ((data.phase === 'promoted' || data.phase === 'registry-saved') && !data.newLibrary)
  ) return false;
  const commitRoot = path.resolve(data.storePath, data.libName, data.commit);
  if (!isPathInside(data.storePath, commitRoot, false)) return false;
  const expectedStagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${data.id}`);
  if (!pathsEqual(data.stagingRoot, expectedStagingRoot)) return false;
  const validIntegrity = (integrity: StoreReplacementContentIdentity | undefined): boolean =>
    integrity !== undefined &&
    integrity.integrityVersion === 2 &&
    Number.isFinite(integrity.size) && integrity.size >= 0 &&
    Number.isFinite(integrity.fileCount) && integrity.fileCount >= 0 &&
    Number.isFinite(integrity.nodeCount) && integrity.nodeCount >= 0 &&
    /^[a-f0-9]{64}$/.test(integrity.contentHash);
  const allowedStates = PHASE_TARGET_STATES[data.phase];
  const validTargets = data.targets.every((target, index) => {
    const expectedTarget =
      target.platform === GENERAL_PLATFORM || target.platform === SHARED_PLATFORM
        ? path.join(commitRoot, '_shared')
        : path.join(commitRoot, target.platform);
    const hasNewIdentity = validIntegrity(target.integrity);
    const hasValidOldEntry =
      validStoreEntryBase(target.oldEntry) &&
      classifyIntegrityVersion(target.oldEntry.integrityVersion) !== 'unknown';
    const hasValidNewEntry =
      validStoreEntryBase(target.newEntry) &&
      target.newEntry.integrityVersion === 2 &&
      target.newEntry.size === target.integrity?.size &&
      target.newEntry.fileCount === target.integrity?.fileCount &&
      target.newEntry.nodeCount === target.integrity?.nodeCount &&
      target.newEntry.contentHash === target.integrity?.contentHash;
    return (
      (KNOWN_PLATFORM_VALUES.includes(target.platform) ||
        target.platform === GENERAL_PLATFORM ||
        target.platform === SHARED_PLATFORM) &&
      TARGET_STATES.has(target.state) &&
      allowedStates.has(target.state) &&
      typeof target.sourcePath === 'string' && target.sourcePath.length > 0 &&
      hasValidOldEntry &&
      target.oldEntry.libName === data.libName &&
      target.oldEntry.commit === data.commit &&
      target.oldEntry.platform === target.platform &&
      validIntegrity(target.oldIntegrity) &&
      (target.state === 'planned'
        ? target.integrity === undefined && target.newEntry === undefined
        : hasNewIdentity && hasValidNewEntry) &&
      pathsEqual(target.targetPath, expectedTarget) &&
      pathsEqual(target.stagingPath, path.join(data.stagingRoot, `${index}-${target.platform}`)) &&
      pathsEqual(
        target.backupPath,
        path.join(commitRoot, `.tanmi-dock-replacement-${data.id}-${index}-backup`)
      )
    );
  });
  if (!validTargets) return false;
  return new Set(data.targets.map((target) => target.platform)).size === data.targets.length &&
    new Set(data.targets.map((target) => path.resolve(target.targetPath))).size === data.targets.length;
}

/** Store 已登记内容替换的持久化日志；每次状态变化均通过原子文件替换保存。 */
export class StoreReplacementJournal {
  private constructor(
    private data: StoreReplacementJournalData,
    private readonly filePath: string
  ) {}

  static async create(
    data: Omit<StoreReplacementJournalData, 'version' | 'phase' | 'createdAt' | 'updatedAt'>,
    journalDir = defaultJournalDir()
  ): Promise<StoreReplacementJournal> {
    const now = Date.now();
    const complete: StoreReplacementJournalData = {
      ...data,
      version: 2,
      phase: 'staging',
      createdAt: now,
      updatedAt: now,
    };
    if (!validate(complete)) throw new Error(`Store 替换事务计划不合法: ${data.id}`);
    const journal = new StoreReplacementJournal(
      complete,
      path.join(journalDir, `${data.id}.json`)
    );
    await journal.persist(complete, 'create', 'none', 'none');
    return journal;
  }

  static async inspect(journalDir = defaultJournalDir()): Promise<{
    journals: StoreReplacementJournal[];
    corruptedFiles: string[];
  }> {
    const journals: StoreReplacementJournal[] = [];
    const corruptedFiles: string[] = [];
    let entries: Awaited<ReturnType<typeof journalFileRepository.list>>;
    try {
      entries = await journalFileRepository.list(journalDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { journals, corruptedFiles };
      logger.error(
        `[store-replacement-journal] 日志目录读取失败: journalDir=${journalDir}, stage=list, ` +
        `code=${code ?? 'unknown'}, message=${(err as Error).message}, ` +
        'state=blocked, action=stop-before-recovery'
      );
      throw err;
    }
    for (const entry of entries) {
      const file = entry.name;
      const filePath = entry.filePath;
      let data: StoreReplacementJournalData;
      try {
        data = await journalFileRepository.readJson<StoreReplacementJournalData>(entry);
      } catch (err) {
        const stage = err instanceof JournalFileError ? err.stage : 'read';
        const action = stage === 'parse' ? '解析' : '读取';
        const code = err instanceof JournalFileError ? err.code : (err as NodeJS.ErrnoException).code;
        logger.error(
          `[store-replacement-journal] 日志${action}失败: file=${filePath}, stage=${stage}, ` +
          `code=${code ?? (stage === 'parse' ? 'invalid-json' : stage === 'location' ? 'invalid-location' : 'unknown')}, ` +
          `message=${(err as Error).message}, state=corrupted, action=keep-file-and-stop-recovery`
        );
        corruptedFiles.push(filePath);
        continue;
      }
      if (!validate(data) || file !== `${data.id}.json`) {
        logger.error(
          `[store-replacement-journal] 日志字段校验失败: file=${filePath}, stage=validate, ` +
          `code=invalid-fields, transaction=${data.id ?? 'unknown'}, ` +
          `message=filename-or-fields-mismatch, state=corrupted, ` +
          'action=keep-file-and-stop-recovery'
        );
        corruptedFiles.push(filePath);
        continue;
      }
      journals.push(new StoreReplacementJournal(data, filePath));
    }
    journals.sort((left, right) => left.data.createdAt - right.data.createdAt);
    return { journals, corruptedFiles };
  }

  getData(): StoreReplacementJournalData {
    return structuredClone(this.data);
  }

  async updatePhase(phase: StoreReplacementPhase): Promise<void> {
    if (
      phase !== this.data.phase &&
      !PHASE_TRANSITIONS[this.data.phase].has(phase)
    ) {
      throw new Error(
        `Store 替换事务阶段跳转不合法: ${this.data.phase} -> ${phase}`
      );
    }
    const next = structuredClone(this.data);
    next.phase = phase;
    await this.persist(next, 'phase');
  }

  async updateTarget(
    index: number,
    update: Partial<Pick<StoreReplacementTarget, 'state' | 'integrity' | 'newEntry'>>
  ): Promise<void> {
    if (!this.data.targets[index]) throw new Error(`Store 替换目标不存在: ${index}`);
    const currentState = this.data.targets[index].state;
    const nextState = update.state ?? currentState;
    if (
      nextState !== currentState &&
      !TARGET_TRANSITIONS[currentState].has(nextState)
    ) {
      throw new Error(
        `Store 替换目标状态跳转不合法: ${currentState} -> ${nextState}`
      );
    }
    const next = structuredClone(this.data);
    next.targets[index] = { ...next.targets[index], ...structuredClone(update) };
    await this.persist(
      next,
      'target',
      `${index}:${this.data.targets[index].platform}:${currentState}->${nextState}`
    );
  }

  async updateNewLibrary(newLibrary: LibraryInfo): Promise<void> {
    if (
      this.data.phase !== 'replacing' ||
      this.data.targets.some((target) => target.state !== 'promoted')
    ) {
      throw new Error(`Store 替换库级快照写入时机不合法: ${this.data.id}`);
    }
    const next = structuredClone(this.data);
    next.newLibrary = structuredClone(newLibrary);
    await this.persist(next, 'registry-snapshot');
  }

  async complete(): Promise<void> {
    debugResultSafely(
      `[store-replacement-journal] 状态删除开始: journal=store-replacement, ` +
        `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
        `from=${this.data.phase}, to=completed, target=none, repositoryResult=pending, ` +
        `memoryState=${this.data.phase}, finalAction=remove-journal`,
      `store-replacement-complete-start:${this.data.id}`
    );
    try {
      await journalFileRepository.remove(this.filePath, { removeEmptyDirectory: true });
    } catch (err) {
      warnResultSafely(
        `[store-replacement-journal] 状态删除失败: journal=store-replacement, ` +
          `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
          `from=${this.data.phase}, to=completed, target=none, repositoryResult=failed, ` +
          `memoryState=${this.data.phase}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}, finalAction=keep-file-and-memory`,
        `store-replacement-complete-failed:${this.data.id}`
      );
      throw err;
    }
    debugResultSafely(
      `[store-replacement-journal] 状态删除完成: journal=store-replacement, ` +
        `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
        `from=${this.data.phase}, to=completed, target=none, repositoryResult=removed, ` +
        `memoryState=${this.data.phase}, finalAction=continue`,
      `store-replacement-complete-finished:${this.data.id}`
    );
  }

  private async persist(
    nextData: StoreReplacementJournalData,
    operation: string,
    target = 'none',
    from: string = this.data.phase
  ): Promise<void> {
    const next = structuredClone(nextData);
    next.updatedAt = Date.now();
    if (!validate(next)) throw new Error(`Store 替换事务状态不合法: ${next.id}`);
    debugResultSafely(
      `[store-replacement-journal] 状态写入开始: journal=store-replacement, ` +
        `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
        `from=${from}, to=${next.phase}, target=${target}, repositoryResult=pending, ` +
        `memoryState=${this.data.phase}, finalAction=write-atomic`,
      `store-replacement-persist-start:${next.id}:${operation}`
    );
    try {
      await journalFileRepository.writeJson(this.filePath, next);
    } catch (err) {
      warnResultSafely(
        `[store-replacement-journal] 状态写入失败: journal=store-replacement, ` +
          `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
          `from=${from}, to=${next.phase}, target=${target}, repositoryResult=failed, ` +
          `memoryState=${this.data.phase}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}, finalAction=keep-file-and-memory`,
        `store-replacement-persist-failed:${next.id}:${operation}`
      );
      throw err;
    }
    this.data = next;
    debugResultSafely(
      `[store-replacement-journal] 状态写入完成: journal=store-replacement, ` +
        `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
        `from=${from}, to=${next.phase}, target=${target}, repositoryResult=persisted, ` +
        `memoryState=${this.data.phase}, finalAction=continue`,
      `store-replacement-persist-finished:${next.id}:${operation}`
    );
  }
}
