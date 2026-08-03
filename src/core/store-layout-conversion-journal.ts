import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { getConfigDir, GENERAL_PLATFORM, KNOWN_PLATFORM_VALUES, SHARED_PLATFORM } from './platform.js';
import { writeTextFileAtomic } from '../utils/atomic-file.js';
import * as logger from '../utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../types/index.js';
import { classifyIntegrityVersion } from './store-integrity.js';

export type StoreLayoutConversionPhase =
  | 'staging'
  | 'staged'
  | 'replacing'
  | 'promoted'
  | 'registry-saved';

export interface StoreLayoutConversionIdentity {
  size: number;
  fileCount: number;
  nodeCount: number;
  contentHash: string;
  integrityVersion: 2;
}

export interface StoreLayoutConversionTarget {
  platform: string;
  targetPath: string;
  backupPath: string;
  oldIntegrity: StoreLayoutConversionIdentity;
  state: 'planned' | 'backed-up' | 'restored';
}

export interface StoreLayoutConversionJournalData {
  version: 1;
  id: string;
  libName: string;
  commit: string;
  storePath: string;
  sourcePath: string;
  stagingPath: string;
  phase: StoreLayoutConversionPhase;
  targets: StoreLayoutConversionTarget[];
  oldEntries: StoreEntry[];
  oldLibrary: LibraryInfo | null;
  migratedProjectHashes: string[];
  newEntry?: StoreEntry;
  newLibrary?: LibraryInfo;
  createdAt: number;
  updatedAt: number;
}

const PHASES = new Set<StoreLayoutConversionPhase>([
  'staging',
  'staged',
  'replacing',
  'promoted',
  'registry-saved',
]);
const PHASE_TRANSITIONS: Record<StoreLayoutConversionPhase, ReadonlySet<StoreLayoutConversionPhase>> = {
  staging: new Set(['staged']),
  staged: new Set(['replacing']),
  replacing: new Set(['promoted']),
  promoted: new Set(['registry-saved']),
  'registry-saved': new Set(),
};
const TARGET_TRANSITIONS: Record<
  StoreLayoutConversionTarget['state'],
  ReadonlySet<StoreLayoutConversionTarget['state']>
> = {
  planned: new Set(['backed-up']),
  'backed-up': new Set(['restored']),
  restored: new Set(),
};

function defaultJournalDir(): string {
  return path.join(getConfigDir(), 'store-layout-conversions');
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
    Number.isFinite(entry.size) && entry.size >= 0 &&
    Array.isArray(entry.usedBy) && entry.usedBy.every((value) => typeof value === 'string') &&
    typeof entry.createdAt === 'string' &&
    typeof entry.lastAccess === 'string';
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

function validIdentity(identity: StoreLayoutConversionIdentity | undefined): boolean {
  return identity !== undefined &&
    identity.integrityVersion === 2 &&
    Number.isFinite(identity.size) && identity.size >= 0 &&
    Number.isFinite(identity.fileCount) && identity.fileCount >= 0 &&
    Number.isFinite(identity.nodeCount) && identity.nodeCount >= 0 &&
    /^[a-f0-9]{64}$/.test(identity.contentHash);
}

function validate(data: StoreLayoutConversionJournalData): boolean {
  if (
    data.version !== 1 ||
    !/^[a-f0-9]{16}$/.test(data.id) ||
    !data.libName ||
    !data.commit ||
    !path.isAbsolute(data.storePath) || path.resolve(data.storePath) !== data.storePath ||
    !path.isAbsolute(data.sourcePath) || path.resolve(data.sourcePath) !== data.sourcePath ||
    !path.isAbsolute(data.stagingPath) || path.resolve(data.stagingPath) !== data.stagingPath ||
    !PHASES.has(data.phase) ||
    !Array.isArray(data.targets) ||
    data.targets.length === 0 ||
    !Array.isArray(data.oldEntries) ||
    !Array.isArray(data.migratedProjectHashes) ||
    !Number.isFinite(data.createdAt) ||
    !Number.isFinite(data.updatedAt)
  ) return false;

  const commitRoot = path.resolve(data.storePath, data.libName, data.commit);
  const expectedStaging = path.join(commitRoot, `.tanmi-dock-layout-conversion-${data.id}`);
  if (!isPathInside(data.storePath, commitRoot, false) || !pathsEqual(data.stagingPath, expectedStaging)) {
    return false;
  }
  if (
    data.oldEntries.some(
      (entry) =>
        !validEntry(entry) ||
        entry.libName !== data.libName ||
        entry.commit !== data.commit ||
        entry.platform === GENERAL_PLATFORM ||
        !(KNOWN_PLATFORM_VALUES.includes(entry.platform) || entry.platform === SHARED_PLATFORM) ||
        classifyIntegrityVersion(entry.integrityVersion) === 'unknown'
    ) ||
    (data.oldLibrary !== null &&
      (!validLibrary(data.oldLibrary) ||
        data.oldLibrary.libName !== data.libName ||
        data.oldLibrary.commit !== data.commit)) ||
    (data.newEntry !== undefined &&
      (!validEntry(data.newEntry) ||
        data.newEntry.libName !== data.libName ||
        data.newEntry.commit !== data.commit ||
        data.newEntry.platform !== GENERAL_PLATFORM ||
        data.newEntry.integrityVersion !== 2 ||
        !validIdentity(data.newEntry as StoreLayoutConversionIdentity))) ||
    (data.newLibrary !== undefined &&
      (!validLibrary(data.newLibrary) ||
        data.newLibrary.libName !== data.libName ||
        data.newLibrary.commit !== data.commit ||
        data.newLibrary.isGeneral !== true ||
        data.newLibrary.platforms.length !== 1 ||
        data.newLibrary.platforms[0] !== GENERAL_PLATFORM ||
        data.newLibrary.size !== data.newEntry?.size))
  ) return false;
  if ((data.phase === 'promoted' || data.phase === 'registry-saved') && (!data.newEntry || !data.newLibrary)) {
    return false;
  }

  const targetPlatforms = new Set<string>();
  for (let index = 0; index < data.targets.length; index++) {
    const target = data.targets[index];
    if (
      targetPlatforms.has(target.platform) ||
      !(KNOWN_PLATFORM_VALUES.includes(target.platform) || target.platform === SHARED_PLATFORM) ||
      !validIdentity(target.oldIntegrity) ||
      !['planned', 'backed-up', 'restored'].includes(target.state)
    ) return false;
    targetPlatforms.add(target.platform);
    const expectedTarget = target.platform === SHARED_PLATFORM
      ? path.join(commitRoot, '_shared')
      : path.join(commitRoot, target.platform);
    const expectedBackup = path.join(
      commitRoot,
      `.tanmi-dock-layout-conversion-${data.id}-${index}-backup`
    );
    if (!pathsEqual(target.targetPath, expectedTarget) || !pathsEqual(target.backupPath, expectedBackup)) {
      return false;
    }
  }
  const oldPlatforms = new Set(data.oldEntries.map((entry) => entry.platform));
  const concreteTargetsMatchEntries = [...targetPlatforms]
    .filter((platform) => platform !== SHARED_PLATFORM)
    .every((platform) => oldPlatforms.has(platform)) &&
    [...oldPlatforms]
      .filter((platform) => platform !== SHARED_PLATFORM)
      .every((platform) => targetPlatforms.has(platform));
  const validTargetStates =
    (data.phase === 'staging' && data.targets.every((target) => target.state === 'planned')) ||
    (data.phase === 'staged' && data.targets.every((target) => target.state === 'planned')) ||
    (data.phase === 'replacing' &&
      data.targets.every((target) =>
        target.state === 'planned' || target.state === 'backed-up' || target.state === 'restored'
      )) ||
    ((data.phase === 'promoted' || data.phase === 'registry-saved') &&
      data.targets.every((target) => target.state === 'backed-up' || target.state === 'restored'));
  return concreteTargetsMatchEntries &&
    validTargetStates &&
    new Set(data.oldEntries.map((entry) => entry.platform)).size === data.oldEntries.length &&
    new Set(data.migratedProjectHashes).size === data.migratedProjectHashes.length &&
    data.migratedProjectHashes.every((projectHash) => typeof projectHash === 'string' && projectHash.length > 0);
}

export class StoreLayoutConversionJournal {
  private constructor(
    private data: StoreLayoutConversionJournalData,
    private readonly filePath: string
  ) {}

  static async create(
    input: Omit<
      StoreLayoutConversionJournalData,
      'version' | 'id' | 'stagingPath' | 'phase' | 'createdAt' | 'updatedAt'
    >,
    journalDir = defaultJournalDir()
  ): Promise<StoreLayoutConversionJournal> {
    const id = crypto.randomBytes(8).toString('hex');
    const now = Date.now();
    const data: StoreLayoutConversionJournalData = {
      ...structuredClone(input),
      version: 1,
      id,
      phase: 'staging',
      stagingPath: path.join(
        input.storePath,
        input.libName,
        input.commit,
        `.tanmi-dock-layout-conversion-${id}`
      ),
      createdAt: now,
      updatedAt: now,
    };
    data.targets = data.targets.map((target, index) => ({
      ...target,
      backupPath: path.join(
        input.storePath,
        input.libName,
        input.commit,
        `.tanmi-dock-layout-conversion-${id}-${index}-backup`
      ),
    }));
    const journal = new StoreLayoutConversionJournal(data, path.join(journalDir, `${id}.json`));
    await journal.save();
    logger.debug(
      `[store-layout-conversion-journal] 日志创建完成: transaction=${id}, lib=${data.libName}, ` +
        `commit=${data.commit}, source=${data.sourcePath}, staging=${data.stagingPath}, ` +
        `targets=${data.targets.map((target) => target.platform).join(',')}`
    );
    return journal;
  }

  static async inspect(journalDir = defaultJournalDir()): Promise<{
    journals: StoreLayoutConversionJournal[];
    corruptedFiles: string[];
  }> {
    const files = await fs.readdir(journalDir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    const journals: StoreLayoutConversionJournal[] = [];
    const corruptedFiles: string[] = [];
    for (const file of files.filter((value) => value.endsWith('.json')).sort()) {
      const filePath = path.join(journalDir, file);
      try {
        const data = JSON.parse(await fs.readFile(filePath, 'utf-8')) as StoreLayoutConversionJournalData;
        if (!validate(data) || file !== `${data.id}.json`) throw new Error('日志字段或文件名无效');
        journals.push(new StoreLayoutConversionJournal(data, filePath));
      } catch (err) {
        logger.error(
          `[store-layout-conversion-journal] 日志读取失败: file=${filePath}, ` +
            `message=${(err as Error).message}, state=corrupted, action=keep-file-and-stop-recovery`
        );
        corruptedFiles.push(filePath);
      }
    }
    journals.sort((left, right) => left.data.createdAt - right.data.createdAt);
    return { journals, corruptedFiles };
  }

  getData(): StoreLayoutConversionJournalData {
    return structuredClone(this.data);
  }

  async updatePhase(phase: StoreLayoutConversionPhase): Promise<void> {
    if (phase !== this.data.phase && !PHASE_TRANSITIONS[this.data.phase].has(phase)) {
      throw new Error(`Store 布局转换阶段跳转不合法: ${this.data.phase} -> ${phase}`);
    }
    this.data.phase = phase;
    await this.save();
  }

  async updateTarget(index: number, state: StoreLayoutConversionTarget['state']): Promise<void> {
    if (!this.data.targets[index]) throw new Error(`Store 布局转换目标不存在: ${index}`);
    const current = this.data.targets[index].state;
    if (state !== current && !TARGET_TRANSITIONS[current].has(state)) {
      throw new Error(`Store 布局转换目标状态跳转不合法: ${current} -> ${state}`);
    }
    this.data.targets[index].state = state;
    await this.save();
  }

  async setOutput(newEntry: StoreEntry, newLibrary: LibraryInfo): Promise<void> {
    this.data.newEntry = structuredClone(newEntry);
    this.data.newLibrary = structuredClone(newLibrary);
    await this.save();
  }

  async complete(): Promise<void> {
    await fs.unlink(this.filePath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    const remaining = await fs.readdir(path.dirname(this.filePath)).catch(() => []);
    if (remaining.length === 0) await fs.rmdir(path.dirname(this.filePath)).catch(() => {});
  }

  private async save(): Promise<void> {
    this.data.updatedAt = Date.now();
    if (!validate(this.data)) throw new Error(`Store 布局转换事务状态无效: ${this.data.id}`);
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await writeTextFileAtomic(this.filePath, JSON.stringify(this.data, null, 2));
  }
}
