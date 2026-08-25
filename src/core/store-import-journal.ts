import path from 'path';
import {
  GENERAL_PLATFORM,
  getConfigDir,
  KNOWN_PLATFORM_VALUES,
  SHARED_PLATFORM,
} from './platform.js';
import * as logger from '../utils/logger.js';
import type { StoreEntry } from '../types/index.js';
import { JournalFileError, journalFileRepository } from './journal-file-repository.js';
import { createSafeResultLogger } from '../utils/result-logger.js';

const logResultSafely = createSafeResultLogger('store');
const debugResultSafely = (message: string, context: string): void =>
  logResultSafely(() => logger.debug(message), context);
const warnResultSafely = (message: string, context: string): void =>
  logResultSafely(() => logger.warn(message), context);

export type StoreImportPhase =
  | 'prepared'
  | 'staging'
  | 'staged'
  | 'promoting'
  | 'promoted'
  | 'registry-saved';

export type StoreImportTargetKind = 'platform' | 'shared-entry' | 'general';
export type StoreImportTargetState = 'planned' | 'staged' | 'promoting' | 'promoted';

export interface StoreImportTargetIntegrity {
  kind: 'file' | 'directory' | 'symlink';
  size: number;
  fileCount?: number;
  nodeCount?: number;
  contentHash: string;
  integrityVersion?: number;
}

export interface StoreImportJournalTarget {
  kind: StoreImportTargetKind;
  platform?: string;
  sourcePath: string;
  stagingPath: string;
  targetPath: string;
  state: StoreImportTargetState;
  integrity?: StoreImportTargetIntegrity;
}

export interface StoreImportJournalData {
  version: 1;
  id: string;
  libName: string;
  commit: string;
  branch: string;
  url: string;
  sourceKind: 'download' | 'local';
  sourcePath: string;
  storePath: string;
  stagingRoot: string;
  registryPlatforms: string[];
  removeStoreKeys: string[];
  phase: StoreImportPhase;
  targets: StoreImportJournalTarget[];
  storeEntries: StoreEntry[];
  createdAt: number;
  updatedAt: number;
}

export interface StoreImportJournalInspection {
  journals: StoreImportJournal[];
  corruptedFiles: string[];
}

const PHASES = new Set<StoreImportPhase>([
  'prepared',
  'staging',
  'staged',
  'promoting',
  'promoted',
  'registry-saved',
]);
const TARGET_STATES = new Set<StoreImportTargetState>([
  'planned',
  'staged',
  'promoting',
  'promoted',
]);
const TARGET_KINDS = new Set<StoreImportTargetKind>(['platform', 'shared-entry', 'general']);
const PLATFORM_VALUES = new Set(KNOWN_PLATFORM_VALUES);
const REGISTRY_PLATFORM_VALUES = new Set([
  ...KNOWN_PLATFORM_VALUES,
  GENERAL_PLATFORM,
  SHARED_PLATFORM,
]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const PHASE_TARGET_STATES: Record<StoreImportPhase, ReadonlySet<StoreImportTargetState>> = {
  prepared: new Set(['planned']),
  staging: new Set(['planned', 'staged']),
  staged: new Set(['staged']),
  promoting: new Set(['staged', 'promoting', 'promoted']),
  promoted: new Set(['promoted']),
  'registry-saved': new Set(['promoted']),
};
const PHASE_TRANSITIONS: Record<StoreImportPhase, ReadonlySet<StoreImportPhase>> = {
  prepared: new Set(['staging']),
  staging: new Set(['staged']),
  staged: new Set(['promoting']),
  promoting: new Set([]),
  promoted: new Set(['registry-saved']),
  'registry-saved': new Set([]),
};

function defaultJournalDir(): string {
  return path.join(getConfigDir(), 'store-imports');
}

function isPathInside(root: string, target: string, allowEqual = true): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const comparableRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const comparableTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const relative = path.relative(comparableRoot, comparableTarget);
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

function validIntegrity(integrity: StoreImportTargetIntegrity | undefined): boolean {
  return (
    integrity !== undefined &&
    (integrity.kind === 'file' ||
      integrity.kind === 'directory' ||
      integrity.kind === 'symlink') &&
    Number.isFinite(integrity.size) &&
    integrity.size >= 0 &&
    Boolean(integrity.contentHash) &&
    (integrity.integrityVersion === undefined || integrity.integrityVersion === 2) &&
    (integrity.fileCount === undefined ||
      (Number.isFinite(integrity.fileCount) && integrity.fileCount >= 0))
    && (integrity.nodeCount === undefined ||
      (Number.isFinite(integrity.nodeCount) && integrity.nodeCount >= 0))
  );
}

function hasExactRegistryPlatforms(data: StoreImportJournalData): boolean {
  const expected = new Set(data.registryPlatforms);
  const actual = new Set(data.storeEntries.map((entry) => entry.platform));
  return (
    expected.size === data.registryPlatforms.length &&
    actual.size === data.storeEntries.length &&
    expected.size === actual.size &&
    [...expected].every((platform) => actual.has(platform))
  );
}

function validateJournal(data: StoreImportJournalData): boolean {
  if (
    data.version !== 1 ||
    !ID_PATTERN.test(data.id) ||
    !data.libName ||
    !data.commit ||
    !data.sourcePath ||
    !data.storePath ||
    !data.stagingRoot ||
    (data.sourceKind !== 'download' && data.sourceKind !== 'local') ||
    !PHASES.has(data.phase) ||
    !Array.isArray(data.registryPlatforms) ||
    !Array.isArray(data.removeStoreKeys) ||
    !Array.isArray(data.targets) ||
    !Array.isArray(data.storeEntries)
  ) {
    return false;
  }

  const commitRoot = path.resolve(data.storePath, data.libName, data.commit);
  const sharedRoot = path.join(commitRoot, '_shared');
  const expectedStagingRoot = path.join(commitRoot, `.tanmi-dock-import-${data.id}`);
  if (!isPathInside(data.storePath, commitRoot, false)) return false;
  if (!pathsEqual(data.stagingRoot, expectedStagingRoot)) return false;
  if (data.registryPlatforms.some((platform) => !REGISTRY_PLATFORM_VALUES.has(platform))) {
    return false;
  }

  const allowedTargetStates = PHASE_TARGET_STATES[data.phase];

  const requireTargetIntegrity =
    data.phase === 'staged' ||
    data.phase === 'promoting' ||
    data.phase === 'promoted' ||
    data.phase === 'registry-saved';
  for (const target of data.targets) {
    if (
      !TARGET_KINDS.has(target.kind) ||
      !target.sourcePath ||
      !target.stagingPath ||
      !target.targetPath ||
      !TARGET_STATES.has(target.state) ||
      !allowedTargetStates.has(target.state) ||
      !isPathInside(data.stagingRoot, target.stagingPath, false)
    ) {
      return false;
    }
    if (target.kind === 'platform') {
      if (
        !target.platform ||
        !PLATFORM_VALUES.has(target.platform) ||
        !isPathInside(commitRoot, target.targetPath, false) ||
        !pathsEqual(target.targetPath, path.join(commitRoot, target.platform))
      ) {
        return false;
      }
    } else if (target.kind === 'general') {
      if (target.platform !== undefined || !pathsEqual(target.targetPath, sharedRoot)) return false;
    } else if (
      target.platform !== undefined ||
      !isPathInside(sharedRoot, target.targetPath, false)
    ) {
      return false;
    }
    if (target.state === 'planned' && target.integrity !== undefined) return false;
    if ((requireTargetIntegrity || target.state !== 'planned') && !validIntegrity(target.integrity)) {
      return false;
    }
    const registryPlatform =
      target.kind === 'platform'
        ? target.platform
        : target.kind === 'general'
          ? GENERAL_PLATFORM
          : SHARED_PLATFORM;
    if (!registryPlatform || !data.registryPlatforms.includes(registryPlatform)) return false;
  }

  if (
    new Set(data.targets.map((target) => path.resolve(target.stagingPath))).size !==
      data.targets.length ||
    new Set(data.targets.map((target) => path.resolve(target.targetPath))).size !== data.targets.length
  ) {
    return false;
  }

  const allowedRemovalKeys = new Set([
    `${data.libName}:${data.commit}:general`,
    `${data.libName}:${data.commit}:_shared`,
  ]);
  if (data.removeStoreKeys.some((key) => !allowedRemovalKeys.has(key))) return false;
  if (new Set(data.removeStoreKeys).size !== data.removeStoreKeys.length) return false;
  if (
    data.storeEntries.some(
      (entry) =>
        entry.libName !== data.libName ||
        entry.commit !== data.commit ||
        !REGISTRY_PLATFORM_VALUES.has(entry.platform)
    )
  ) {
    return false;
  }
  const finalized = data.phase === 'promoted' || data.phase === 'registry-saved';
  if (!finalized && data.storeEntries.length > 0) return false;
  if (finalized && !hasExactRegistryPlatforms(data)) {
    return false;
  }
  return true;
}

/** Store 导入的持久化状态。所有目标都完成暂存后才允许提升到最终目录。 */
export class StoreImportJournal {
  private constructor(
    private data: StoreImportJournalData,
    private readonly filePath: string
  ) {}

  static async create(
    data: Omit<StoreImportJournalData, 'version' | 'phase' | 'storeEntries' | 'createdAt' | 'updatedAt'>,
    journalDir: string = defaultJournalDir()
  ): Promise<StoreImportJournal> {
    const now = Date.now();
    const journalData: StoreImportJournalData = {
      ...data,
      version: 1,
      phase: 'prepared',
      storeEntries: [],
      createdAt: now,
      updatedAt: now,
    };
    if (!validateJournal(journalData)) {
      throw new Error(
        `Store 导入计划不合法: transaction=${journalData.id}, lib=${journalData.libName}, commit=${journalData.commit}`
      );
    }
    const journal = new StoreImportJournal(
      journalData,
      path.join(journalDir, `${journalData.id}.json`)
    );
    await journal.persist(journalData, 'create', 'none', 'none');
    return journal;
  }

  static async inspectPending(
    journalDir: string = defaultJournalDir()
  ): Promise<StoreImportJournalInspection> {
    let entries: Awaited<ReturnType<typeof journalFileRepository.list>>;
    try {
      entries = await journalFileRepository.list(journalDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return { journals: [], corruptedFiles: [] };
      }
      logger.error(
        `[store-import-journal] 日志目录读取失败: journalDir=${journalDir}, stage=list, ` +
        `code=${code ?? 'unknown'}, message=${(err as Error).message}, ` +
        'state=blocked, action=stop-before-recovery'
      );
      throw err;
    }

    const journals: StoreImportJournal[] = [];
    const corruptedFiles: string[] = [];
    for (const entry of entries) {
      const file = entry.name;
      const filePath = entry.filePath;
      let parsed: StoreImportJournalData;
      try {
        parsed = await journalFileRepository.readJson<StoreImportJournalData>(entry);
      } catch (err) {
        const stage = err instanceof JournalFileError ? err.stage : 'read';
        const action = stage === 'parse' ? '解析' : '读取';
        const code = err instanceof JournalFileError ? err.code : (err as NodeJS.ErrnoException).code;
        logger.error(
          `[store-import-journal] 日志${action}失败: file=${filePath}, stage=${stage}, ` +
          `code=${code ?? (stage === 'parse' ? 'invalid-json' : stage === 'location' ? 'invalid-location' : 'unknown')}, ` +
          `message=${(err as Error).message}, state=corrupted, action=keep-file-and-stop-recovery`
        );
        corruptedFiles.push(filePath);
        continue;
      }
      if (file !== `${parsed.id}.json` || !validateJournal(parsed)) {
        logger.error(
          `[store-import-journal] 日志字段校验失败: file=${filePath}, stage=validate, ` +
          `code=invalid-fields, transaction=${parsed.id ?? 'unknown'}, ` +
          `message=filename-or-fields-mismatch, state=corrupted, ` +
          'action=keep-file-and-stop-recovery'
        );
        corruptedFiles.push(filePath);
        continue;
      }
      journals.push(new StoreImportJournal(parsed, filePath));
    }

    journals.sort((left, right) => left.data.createdAt - right.data.createdAt);
    return { journals, corruptedFiles };
  }

  static async listPending(journalDir: string = defaultJournalDir()): Promise<StoreImportJournal[]> {
    return (await StoreImportJournal.inspectPending(journalDir)).journals;
  }

  getData(): StoreImportJournalData {
    return structuredClone(this.data);
  }

  async updatePhase(phase: StoreImportPhase): Promise<void> {
    if (!PHASE_TRANSITIONS[this.data.phase].has(phase)) {
      throw new Error(`Store 导入阶段转换不合法: ${this.data.phase} -> ${phase}`);
    }
    const next = { ...this.data, phase, updatedAt: Date.now() };
    if (!validateJournal(next)) {
      throw new Error(`Store 导入阶段与目标状态不一致: phase=${phase}`);
    }
    await this.persist(next, 'phase');
  }

  async updateTarget(
    index: number,
    state: StoreImportTargetState,
    integrity?: StoreImportTargetIntegrity
  ): Promise<void> {
    const target = this.data.targets[index];
    if (!target) throw new Error(`Store 导入日志不存在目标 ${index}`);
    const allowedTransition =
      (this.data.phase === 'staging' && target.state === 'planned' && state === 'staged') ||
      (this.data.phase === 'promoting' &&
        ((target.state === 'staged' && state === 'promoting') ||
          (target.state === 'promoting' && state === 'promoted')));
    if (!allowedTransition) {
      throw new Error(
        `Store 导入目标状态转换不合法: phase=${this.data.phase}, target=${index}, ${target.state} -> ${state}`
      );
    }
    if (this.data.phase === 'staging' && integrity === undefined) {
      throw new Error(`Store 导入暂存目标缺少完整性记录: target=${index}`);
    }
    if (this.data.phase === 'promoting' && integrity !== undefined) {
      throw new Error(`Store 导入提升阶段禁止修改完整性记录: target=${index}`);
    }
    const next = structuredClone(this.data);
    next.targets[index].state = state;
    if (integrity) next.targets[index].integrity = integrity;
    next.updatedAt = Date.now();
    if (!validateJournal(next)) {
      throw new Error(
        `Store 导入目标状态与阶段不一致: phase=${this.data.phase}, target=${index}, state=${state}`
      );
    }
    await this.persist(
      next,
      'target',
      `${index}:${target.kind}:${target.platform ?? 'shared'}:${target.state}->${state}`
    );
  }

  async markPromoted(storeEntries: StoreEntry[]): Promise<void> {
    if (
      this.data.phase !== 'promoting' ||
      this.data.targets.some((target) => target.state !== 'promoted')
    ) {
      throw new Error(
        `Store 导入尚未完成全部目标提升: phase=${this.data.phase}, transaction=${this.data.id}`
      );
    }
    const next = structuredClone(this.data);
    next.storeEntries = structuredClone(storeEntries);
    next.phase = 'promoted';
    next.updatedAt = Date.now();
    if (!validateJournal(next)) {
      throw new Error(`Store 导入登记快照不合法: transaction=${this.data.id}`);
    }
    await this.persist(
      next,
      'registry-snapshot',
      storeEntries.map((entry) => entry.platform).join(',') || 'none'
    );
  }

  async complete(): Promise<void> {
    debugResultSafely(
      `[store-import-journal] 状态删除开始: journal=store-import, ` +
        `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
        `from=${this.data.phase}, to=completed, target=none, repositoryResult=pending, ` +
        `memoryState=${this.data.phase}, finalAction=remove-journal`,
      `store-import-complete-start:${this.data.id}`
    );
    try {
      await journalFileRepository.remove(this.filePath, { removeEmptyDirectory: true });
    } catch (err) {
      warnResultSafely(
        `[store-import-journal] 状态删除失败: journal=store-import, ` +
          `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
          `from=${this.data.phase}, to=completed, target=none, repositoryResult=failed, ` +
          `memoryState=${this.data.phase}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}, finalAction=keep-file-and-memory`,
        `store-import-complete-failed:${this.data.id}`
      );
      throw err;
    }
    debugResultSafely(
      `[store-import-journal] 状态删除完成: journal=store-import, ` +
        `transaction=${this.data.id}, operation=complete, file=${this.filePath}, ` +
        `from=${this.data.phase}, to=completed, target=none, repositoryResult=removed, ` +
        `memoryState=${this.data.phase}, finalAction=continue`,
      `store-import-complete-finished:${this.data.id}`
    );
  }

  private async persist(
    next: StoreImportJournalData,
    operation: string,
    target = 'none',
    from: string = this.data.phase
  ): Promise<void> {
    debugResultSafely(
      `[store-import-journal] 状态写入开始: journal=store-import, ` +
        `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
        `from=${from}, to=${next.phase}, target=${target}, repositoryResult=pending, ` +
        `memoryState=${this.data.phase}, finalAction=write-atomic`,
      `store-import-persist-start:${next.id}:${operation}`
    );
    try {
      await journalFileRepository.writeJson(this.filePath, next);
    } catch (err) {
      warnResultSafely(
        `[store-import-journal] 状态写入失败: journal=store-import, ` +
          `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
          `from=${from}, to=${next.phase}, target=${target}, repositoryResult=failed, ` +
          `memoryState=${this.data.phase}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}, finalAction=keep-file-and-memory`,
        `store-import-persist-failed:${next.id}:${operation}`
      );
      throw err;
    }
    this.data = next;
    debugResultSafely(
      `[store-import-journal] 状态写入完成: journal=store-import, ` +
        `transaction=${next.id}, operation=${operation}, file=${this.filePath}, ` +
        `from=${from}, to=${next.phase}, target=${target}, repositoryResult=persisted, ` +
        `memoryState=${this.data.phase}, finalAction=continue`,
      `store-import-persist-finished:${next.id}:${operation}`
    );
  }
}
