import crypto from 'crypto';
import path from 'path';
import { getConfigDir, KNOWN_PLATFORM_VALUES, SHARED_PLATFORM } from './platform.js';
import * as logger from '../utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../types/index.js';
import { JournalFileError, journalFileRepository } from './journal-file-repository.js';
import { createSafeResultLogger } from '../utils/result-logger.js';

const logResultSafely = createSafeResultLogger('store');
const debugResultSafely = (message: string, context: string): void =>
  logResultSafely(() => logger.debug(message), context);
const warnResultSafely = (message: string, context: string): void =>
  logResultSafely(() => logger.warn(message), context);

export type StorePlatformLayoutConversionPhase =
  | 'staging'
  | 'staged'
  | 'replacing'
  | 'promoted'
  | 'registry-saved';

export interface StorePlatformLayoutConversionTarget {
  platform: string;
  stagingPath: string;
  targetPath: string;
  state: 'planned' | 'staged' | 'promoted';
  entry?: StoreEntry;
}

export interface StorePlatformLayoutConversionIdentity {
  size: number;
  fileCount: number;
  nodeCount: number;
  contentHash: string;
  integrityVersion: 2;
}

export interface StorePlatformLayoutConversionJournalData {
  version: 1;
  id: string;
  libName: string;
  commit: string;
  storePath: string;
  sourcePath: string;
  stagingRoot: string;
  oldSharedPath: string;
  oldSharedBackupPath: string;
  oldGeneralEntry: StoreEntry;
  oldGeneralIntegrity: StorePlatformLayoutConversionIdentity;
  oldLibrary: LibraryInfo | null;
  migratedProjectHashes: string[];
  phase: StorePlatformLayoutConversionPhase;
  oldSharedBackedUp: boolean;
  targets: StorePlatformLayoutConversionTarget[];
  newLibrary?: LibraryInfo;
  createdAt: number;
  updatedAt: number;
}

const PHASE_TRANSITIONS: Record<
  StorePlatformLayoutConversionPhase,
  ReadonlySet<StorePlatformLayoutConversionPhase>
> = {
  staging: new Set(['staged']),
  staged: new Set(['replacing']),
  replacing: new Set(['promoted']),
  promoted: new Set(['registry-saved']),
  'registry-saved': new Set(),
};

function defaultJournalDir(): string {
  return path.join(getConfigDir(), 'store-platform-layout-conversions');
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pathsEqual(left: string, right: string): boolean {
  return comparablePath(left) === comparablePath(right);
}

function isPathInside(root: string, target: string, allowEqual = true): boolean {
  const relative = path.relative(comparablePath(root), comparablePath(target));
  if (relative === '') return allowEqual;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function validEntry(entry: StoreEntry | undefined): entry is StoreEntry {
  return entry !== undefined &&
    typeof entry.libName === 'string' &&
    typeof entry.commit === 'string' &&
    typeof entry.platform === 'string' &&
    typeof entry.branch === 'string' &&
    typeof entry.url === 'string' &&
    entry.integrityVersion === 2 &&
    Number.isFinite(entry.size) && entry.size >= 0 &&
    Number.isFinite(entry.fileCount) && entry.fileCount! >= 0 &&
    Number.isFinite(entry.nodeCount) && entry.nodeCount! >= 0 &&
    typeof entry.contentHash === 'string' && /^[a-f0-9]{64}$/.test(entry.contentHash) &&
    Array.isArray(entry.usedBy) && entry.usedBy.every((value) => typeof value === 'string') &&
    typeof entry.createdAt === 'string' &&
    typeof entry.lastAccess === 'string';
}

function validHistoricalEntry(entry: StoreEntry | undefined): entry is StoreEntry {
  return entry !== undefined &&
    typeof entry.libName === 'string' &&
    typeof entry.commit === 'string' &&
    typeof entry.platform === 'string' &&
    typeof entry.branch === 'string' &&
    typeof entry.url === 'string' &&
    Number.isFinite(entry.size) && entry.size >= 0 &&
    (entry.integrityVersion === undefined || entry.integrityVersion === 1 || entry.integrityVersion === 2) &&
    Array.isArray(entry.usedBy) && entry.usedBy.every((value) => typeof value === 'string') &&
    typeof entry.createdAt === 'string' &&
    typeof entry.lastAccess === 'string';
}

function validIdentity(identity: StorePlatformLayoutConversionIdentity | undefined): boolean {
  return identity !== undefined &&
    identity.integrityVersion === 2 &&
    Number.isFinite(identity.size) && identity.size >= 0 &&
    Number.isFinite(identity.fileCount) && identity.fileCount >= 0 &&
    Number.isFinite(identity.nodeCount) && identity.nodeCount >= 0 &&
    typeof identity.contentHash === 'string' && /^[a-f0-9]{64}$/.test(identity.contentHash);
}

function validLibrary(library: LibraryInfo | undefined): library is LibraryInfo {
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
    typeof library.lastAccess === 'string';
}

function validate(data: StorePlatformLayoutConversionJournalData): boolean {
  if (
    data.version !== 1 ||
    !/^[a-f0-9]{16}$/.test(data.id) ||
    !data.libName ||
    !data.commit ||
    !path.isAbsolute(data.storePath) || path.resolve(data.storePath) !== data.storePath ||
    !path.isAbsolute(data.sourcePath) || path.resolve(data.sourcePath) !== data.sourcePath ||
    !path.isAbsolute(data.stagingRoot) || path.resolve(data.stagingRoot) !== data.stagingRoot ||
    !Array.isArray(data.targets) ||
    data.targets.length === 0 ||
    !Array.isArray(data.migratedProjectHashes) ||
    new Set(data.migratedProjectHashes).size !== data.migratedProjectHashes.length ||
    typeof data.oldSharedBackedUp !== 'boolean' ||
    !Number.isFinite(data.createdAt) ||
    !Number.isFinite(data.updatedAt) ||
    !Object.hasOwn(PHASE_TRANSITIONS, data.phase)
  ) return false;

  const commitRoot = path.join(data.storePath, data.libName, data.commit);
  const expectedStagingRoot = path.join(
    commitRoot,
    `.tanmi-dock-platform-layout-conversion-${data.id}`
  );
  const expectedShared = path.join(commitRoot, SHARED_PLATFORM);
  const expectedBackup = path.join(
    commitRoot,
    `.tanmi-dock-platform-layout-conversion-${data.id}-shared-backup`
  );
  if (
    !isPathInside(data.storePath, commitRoot, false) ||
    !pathsEqual(data.stagingRoot, expectedStagingRoot) ||
    !pathsEqual(data.oldSharedPath, expectedShared) ||
    !pathsEqual(data.oldSharedBackupPath, expectedBackup) ||
    data.oldGeneralEntry.libName !== data.libName ||
    data.oldGeneralEntry.commit !== data.commit ||
    data.oldGeneralEntry.platform !== 'general' ||
    !validHistoricalEntry(data.oldGeneralEntry) ||
    !validIdentity(data.oldGeneralIntegrity) ||
    (data.oldLibrary !== null &&
      (!validLibrary(data.oldLibrary) ||
        data.oldLibrary.libName !== data.libName ||
        data.oldLibrary.commit !== data.commit)) ||
    (data.newLibrary !== undefined &&
      (!validLibrary(data.newLibrary) ||
        data.newLibrary.libName !== data.libName ||
        data.newLibrary.commit !== data.commit ||
        data.newLibrary.isGeneral !== false))
  ) return false;

  const platforms = new Set<string>();
  let concreteCount = 0;
  for (let index = 0; index < data.targets.length; index++) {
    const target = data.targets[index];
    if (
      platforms.has(target.platform) ||
      !(KNOWN_PLATFORM_VALUES.includes(target.platform) || target.platform === SHARED_PLATFORM) ||
      !['planned', 'staged', 'promoted'].includes(target.state)
    ) return false;
    platforms.add(target.platform);
    if (target.platform !== SHARED_PLATFORM) concreteCount++;
    const expectedTarget = target.platform === SHARED_PLATFORM
      ? expectedShared
      : path.join(commitRoot, target.platform);
    const expectedStaging = path.join(data.stagingRoot, `${index}-${target.platform}`);
    if (!pathsEqual(target.targetPath, expectedTarget) || !pathsEqual(target.stagingPath, expectedStaging)) {
      return false;
    }
    if (target.state === 'planned' && target.entry !== undefined) return false;
    if (target.state !== 'planned' && target.entry === undefined) return false;
    if (target.entry !== undefined) {
      if (
        !validEntry(target.entry) ||
        target.entry.libName !== data.libName ||
        target.entry.commit !== data.commit ||
        target.entry.platform !== target.platform
      ) return false;
    }
  }
  if (concreteCount === 0) return false;

  const states = data.targets.map((target) => target.state);
  switch (data.phase) {
    case 'staging':
      if (
        data.oldSharedBackedUp ||
        data.newLibrary !== undefined ||
        states.some((state) => state === 'promoted')
      ) return false;
      break;
    case 'staged':
      if (
        data.oldSharedBackedUp ||
        data.newLibrary !== undefined ||
        states.some((state) => state !== 'staged')
      ) return false;
      break;
    case 'replacing':
      if (
        data.newLibrary !== undefined ||
        states.some((state) => state === 'planned') ||
        (!data.oldSharedBackedUp && states.some((state) => state !== 'staged'))
      ) return false;
      break;
    case 'promoted':
      if (
        !data.oldSharedBackedUp ||
        states.some((state) => state !== 'promoted')
      ) return false;
      break;
    case 'registry-saved':
      if (
        !data.oldSharedBackedUp ||
        data.newLibrary === undefined ||
        states.some((state) => state !== 'promoted')
      ) return false;
      break;
  }
  return true;
}

export class StorePlatformLayoutConversionJournal {
  private constructor(
    private data: StorePlatformLayoutConversionJournalData,
    private readonly filePath: string
  ) {}

  static async create(
    input: Pick<
      StorePlatformLayoutConversionJournalData,
      | 'libName'
      | 'commit'
      | 'storePath'
      | 'sourcePath'
      | 'oldGeneralEntry'
      | 'oldGeneralIntegrity'
      | 'oldLibrary'
      | 'migratedProjectHashes'
      | 'targets'
    >,
    journalDir = defaultJournalDir()
  ): Promise<StorePlatformLayoutConversionJournal> {
    const id = crypto.randomBytes(8).toString('hex');
    const commitRoot = path.join(input.storePath, input.libName, input.commit);
    const now = Date.now();
    const stagingRoot = path.join(
      commitRoot,
      `.tanmi-dock-platform-layout-conversion-${id}`
    );
    const data: StorePlatformLayoutConversionJournalData = {
      ...structuredClone(input),
      version: 1,
      id,
      storePath: path.resolve(input.storePath),
      sourcePath: path.resolve(input.sourcePath),
      stagingRoot,
      oldSharedPath: path.join(commitRoot, SHARED_PLATFORM),
      oldSharedBackupPath: path.join(
        commitRoot,
        `.tanmi-dock-platform-layout-conversion-${id}-shared-backup`
      ),
      phase: 'staging',
      oldSharedBackedUp: false,
      targets: input.targets.map((target, index) => ({
        ...target,
        stagingPath: path.join(stagingRoot, `${index}-${target.platform}`),
        targetPath: target.platform === SHARED_PLATFORM
          ? path.join(commitRoot, SHARED_PLATFORM)
          : path.join(commitRoot, target.platform),
        state: 'planned',
      })),
      createdAt: now,
      updatedAt: now,
    };
    const journal = new StorePlatformLayoutConversionJournal(
      data,
      path.join(journalDir, `${id}.json`)
    );
    await journal.persist(data, 'create', 'none', 'none');
    debugResultSafely(
      `[store-platform-layout-journal] 日志创建完成: transaction=${id}, ` +
        `lib=${data.libName}, commit=${data.commit}, source=${data.sourcePath}, ` +
        `targets=${data.targets.map((target) => target.platform).join(',')}`,
      `general-to-platform-create-finished:${id}`
    );
    return journal;
  }

  static async inspect(journalDir = defaultJournalDir()): Promise<{
    journals: StorePlatformLayoutConversionJournal[];
    corruptedFiles: string[];
  }> {
    let entries: Awaited<ReturnType<typeof journalFileRepository.list>>;
    try {
      entries = await journalFileRepository.list(journalDir);
    } catch (err) {
      logger.error(
        `[store-platform-layout-journal] 日志目录读取失败: journalDir=${journalDir}, ` +
        `stage=list, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
        `message=${(err as Error).message}, state=blocked, action=stop-before-recovery`
      );
      throw err;
    }
    const journals: StorePlatformLayoutConversionJournal[] = [];
    const corruptedFiles: string[] = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const file = entry.name;
      const filePath = entry.filePath;
      try {
        const data = await journalFileRepository.readJson<StorePlatformLayoutConversionJournalData>(entry);
        if (!validate(data) || file !== `${data.id}.json`) {
          logger.error(
            `[store-platform-layout-journal] 日志字段校验失败: file=${filePath}, ` +
            `stage=validate, code=invalid-fields, transaction=${data.id ?? 'unknown'}, ` +
            `message=filename-or-fields-mismatch, state=corrupted, ` +
            'action=keep-file-and-stop-recovery'
          );
          corruptedFiles.push(filePath);
          continue;
        }
        journals.push(new StorePlatformLayoutConversionJournal(data, filePath));
      } catch (err) {
        const stage = err instanceof JournalFileError ? err.stage : 'read';
        const code = err instanceof JournalFileError ? err.code : (err as NodeJS.ErrnoException).code;
        logger.error(
          `[store-platform-layout-journal] 日志读取失败: file=${filePath}, ` +
            `stage=${stage}, code=${code ?? (stage === 'parse' ? 'invalid-json' : stage === 'location' ? 'invalid-location' : 'unknown')}, ` +
            `message=${(err as Error).message}, state=corrupted, ` +
            'action=keep-file-and-stop-recovery'
        );
        corruptedFiles.push(filePath);
      }
    }
    journals.sort((left, right) => left.data.createdAt - right.data.createdAt);
    return { journals, corruptedFiles };
  }

  getData(): StorePlatformLayoutConversionJournalData {
    return structuredClone(this.data);
  }

  async updatePhase(phase: StorePlatformLayoutConversionPhase): Promise<void> {
    if (phase !== this.data.phase && !PHASE_TRANSITIONS[this.data.phase].has(phase)) {
      throw new Error(`Store 平台布局转换阶段跳转不合法: ${this.data.phase} -> ${phase}`);
    }
    const next = structuredClone(this.data);
    next.phase = phase;
    await this.persist(next, 'phase');
  }

  async updateTarget(
    index: number,
    state: StorePlatformLayoutConversionTarget['state'],
    entry?: StoreEntry
  ): Promise<void> {
    const target = this.data.targets[index];
    if (!target) throw new Error(`Store 平台布局转换目标不存在: ${index}`);
    const allowed: Record<StorePlatformLayoutConversionTarget['state'], string[]> = {
      planned: ['staged'],
      staged: ['promoted'],
      promoted: [],
    };
    if (state !== target.state && !allowed[target.state].includes(state)) {
      throw new Error(`Store 平台布局转换目标状态跳转不合法: ${target.state} -> ${state}`);
    }
    const next = structuredClone(this.data);
    next.targets[index].state = state;
    if (entry) next.targets[index].entry = structuredClone(entry);
    await this.persist(
      next,
      'target',
      `${index}:${target.platform}:${target.state}->${state}`
    );
  }

  async markOldSharedBackedUp(): Promise<void> {
    const next = structuredClone(this.data);
    next.oldSharedBackedUp = true;
    await this.persist(next, 'shared-backup', `${this.data.oldSharedBackedUp}->true`);
  }

  async setRegistrySnapshot(entries: StoreEntry[], library: LibraryInfo): Promise<void> {
    if (entries.length !== this.data.targets.length) {
      throw new Error(`Store 平台布局转换登记快照数量不一致: ${this.data.id}`);
    }
    const entriesByPlatform = new Map(entries.map((entry) => [entry.platform, entry]));
    const next = structuredClone(this.data);
    for (const target of next.targets) {
      const entry = entriesByPlatform.get(target.platform);
      if (!entry) {
        throw new Error(`Store 平台布局转换登记快照缺少平台: ${target.platform}`);
      }
      target.entry = structuredClone(entry);
    }
    next.newLibrary = structuredClone(library);
    await this.persist(
      next,
      'registry-snapshot',
      entries.map((entry) => entry.platform).join(',') || 'none'
    );
  }

  async complete(): Promise<void> {
    debugResultSafely(
      `[store-platform-layout-journal] 状态删除开始: journal=general-to-platform, ` +
        `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
        `from=${this.data.phase}, to=completed, target=none, repositoryResult=pending, ` +
        `memoryState=${this.data.phase}, finalAction=remove-journal`,
      `general-to-platform-complete-start:${this.data.id}`
    );
    try {
      await journalFileRepository.remove(this.filePath, { removeEmptyDirectory: true });
    } catch (err) {
      warnResultSafely(
        `[store-platform-layout-journal] 状态删除失败: journal=general-to-platform, ` +
          `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
          `from=${this.data.phase}, to=completed, target=none, repositoryResult=failed, ` +
          `memoryState=${this.data.phase}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}, finalAction=keep-file-and-memory`,
        `general-to-platform-complete-failed:${this.data.id}`
      );
      throw err;
    }
    debugResultSafely(
      `[store-platform-layout-journal] 状态删除完成: journal=general-to-platform, ` +
        `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
        `from=${this.data.phase}, to=completed, target=none, repositoryResult=removed, ` +
        `memoryState=${this.data.phase}, finalAction=continue`,
      `general-to-platform-complete-finished:${this.data.id}`
    );
  }

  private async persist(
    nextData: StorePlatformLayoutConversionJournalData,
    operation: string,
    target = 'none',
    from: string = this.data.phase
  ): Promise<void> {
    const next = structuredClone(nextData);
    next.updatedAt = Date.now();
    if (!validate(next)) {
      throw new Error(`Store 平台布局转换事务状态无效: ${next.id}`);
    }
    debugResultSafely(
      `[store-platform-layout-journal] 状态写入开始: journal=general-to-platform, ` +
        `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
        `from=${from}, to=${next.phase}, target=${target}, repositoryResult=pending, ` +
        `memoryState=${this.data.phase}, finalAction=write-atomic`,
      `general-to-platform-persist-start:${next.id}:${operation}`
    );
    try {
      await journalFileRepository.writeJson(this.filePath, next);
    } catch (err) {
      warnResultSafely(
        `[store-platform-layout-journal] 状态写入失败: journal=general-to-platform, ` +
          `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
          `from=${from}, to=${next.phase}, target=${target}, repositoryResult=failed, ` +
          `memoryState=${this.data.phase}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}, finalAction=keep-file-and-memory`,
        `general-to-platform-persist-failed:${next.id}:${operation}`
      );
      throw err;
    }
    this.data = next;
    debugResultSafely(
      `[store-platform-layout-journal] 状态写入完成: journal=general-to-platform, ` +
        `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
        `from=${from}, to=${next.phase}, target=${target}, repositoryResult=persisted, ` +
        `memoryState=${this.data.phase}, finalAction=continue`,
      `general-to-platform-persist-finished:${next.id}:${operation}`
    );
  }
}
