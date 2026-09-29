/**
 * 事务管理
 * 支持 link 操作的原子性，中断后可恢复
 */
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { getConfigDir, getRegistryPath } from './platform.js';
import {
  JournalFileError,
  journalFileRepository,
  type JournalFileEntry,
  type JournalFileIdentity,
} from './journal-file-repository.js';
import { debug, warn } from '../utils/logger.js';

/**
 * 操作类型
 */
export type OperationType =
  | 'link'
  | 'unlink'
  | 'move'
  | 'absorb'
  | 'replace'
  | 'download'
  | 'materialize'
  | 'replace-file'
  | 'replace-path';

export interface Operation {
  type: OperationType;
  target: string;
  source?: string;
  backup?: string;
  temp?: string;
  targetExisted?: boolean;
  completed: boolean;
}

/**
 * 事务日志
 */
export interface TransactionLog {
  version: 1;
  id: string;
  startTime: string;
  projectRoot: string;
  projectRealRoot: string;
  storeRoot: string;
  storeRealRoot: string;
  allowedProjectRoots: string[];
  allowedProjectRealRoots: string[];
  operations: Operation[];
  status: 'pending' | 'committed' | 'rolledback';
}

interface StoredTransactionLog {
  log: TransactionLog;
  logPath: string;
}

interface LegacyEmptyTransactionLog {
  sourcePath: string;
  identity: JournalFileIdentity;
}

interface LegacyUnsupportedTransactionLog {
  sourcePath: string;
  identity: JournalFileIdentity;
  reason: string;
}

interface ReadStoredLogsOptions {
  quarantineLegacyEmpty?: boolean;
  quarantineLegacyUnsupported?: boolean;
}

export interface TransactionRecoveryOptions {
  onRecoveryStart?: (transaction: Transaction) => void;
  onRecoveryComplete?: (transaction: Transaction) => void;
  onRecoveryFailure?: (transaction: Transaction, errors: string[]) => void;
}

/**
 * 获取事务目录
 */
function getTransactionDir(): string {
  return path.join(getConfigDir(), 'transactions');
}

/**
 * 获取事务日志路径
 */
function getTransactionPath(id: string): string {
  return path.join(getTransactionDir(), `${id}.json`);
}

function transactionJournalEntry(logPath: string): JournalFileEntry {
  const resolvedPath = path.resolve(logPath);
  return {
    name: path.basename(resolvedPath),
    filePath: resolvedPath,
    directory: path.dirname(resolvedPath),
  };
}

function transactionFileIdentityDescription(identity: JournalFileIdentity | undefined): string {
  if (!identity) return 'missing';
  return `device=${identity.device},inode=${identity.inode},size=${identity.size},mtimeMs=${identity.modifiedTimeMs}`;
}

function isLegacyTransactionLog(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  // 旧版日志缺少安全版本和物理根目录，只能在升级时备份后重新开始。
  return (
    candidate.version === undefined &&
    typeof candidate.id === 'string' &&
    TRANSACTION_ID_PATTERN.test(candidate.id) &&
    typeof candidate.startTime === 'string' &&
    Number.isFinite(Date.parse(candidate.startTime)) &&
    typeof candidate.projectPath === 'string' &&
    Array.isArray(candidate.operations) &&
    typeof candidate.status === 'string' &&
    TRANSACTION_STATUSES.has(candidate.status as TransactionLog['status'])
  );
}

async function readJournalIdentity(filePath: string): Promise<JournalFileIdentity> {
  const stat = await fs.lstat(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`持久日志必须是普通文件: ${filePath}`);
  }
  return {
    device: Number(stat.dev),
    inode: Number(stat.ino),
    size: Number(stat.size),
    modifiedTimeMs: Number(stat.mtimeMs),
  };
}

/** 历史空日志统一保留在固定隔离区，批次目录用于避免同名文件互相覆盖。 */
function getLegacyEmptyQuarantineRoot(): string {
  return path.join(getConfigDir(), 'transactions-quarantine', 'legacy-empty');
}

/**
 * 生成事务 ID
 */
function generateTransactionId(): string {
  return crypto.randomBytes(8).toString('hex');
}

const TRANSACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const RECOVERABLE_OPERATION_TYPES = new Set<OperationType>([
  'materialize',
  'replace-file',
  'replace-path',
]);
const TRANSACTION_STATUSES = new Set<TransactionLog['status']>([
  'pending',
  'committed',
  'rolledback',
]);

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(root: string, target: string, allowEqual = true): boolean {
  const relative = path.relative(comparablePath(root), comparablePath(target));
  if (relative === '') return allowEqual;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isNormalizedAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    path.isAbsolute(value) &&
    transactionPathsEqual(value, path.resolve(value))
  );
}

function isProjectTarget(log: TransactionLog, target: string): boolean {
  return log.allowedProjectRoots.some((root) => isPathInside(root, target, false));
}

function expectedReplacementBackup(
  target: string,
  id: string,
  operationIndex: number,
  artifactKind: 'path' | 'file'
): string {
  return path.join(
    path.dirname(target),
    `.${path.basename(target)}.tanmi-dock-${id}-${operationIndex}-${artifactKind}-backup`
  );
}

function assertOptionalPath(value: unknown, label: string): asserts value is string | undefined {
  if (value !== undefined && !isNormalizedAbsolutePath(value)) {
    throw new Error(`${label} 必须是规范化绝对路径`);
  }
}

function assertOperationValid(log: TransactionLog, op: Operation, index: number): void {
  if (!op || typeof op !== 'object') throw new Error(`操作 ${index} 不是对象`);
  if (!RECOVERABLE_OPERATION_TYPES.has(op.type)) {
    throw new Error(`操作 ${index} 使用不支持自动恢复的旧类型: ${String(op.type)}`);
  }
  if (!isNormalizedAbsolutePath(op.target)) {
    throw new Error(`操作 ${index} 的 target 不是规范化绝对路径`);
  }
  if (typeof op.completed !== 'boolean') throw new Error(`操作 ${index} 缺少 completed 状态`);
  if (op.targetExisted !== undefined && typeof op.targetExisted !== 'boolean') {
    throw new Error(`操作 ${index} 的 targetExisted 状态无效`);
  }
  assertOptionalPath(op.backup, `操作 ${index} 的 backup`);
  assertOptionalPath(op.temp, `操作 ${index} 的 temp`);

  const registryTarget = transactionPathsEqual(op.target, getRegistryPath());
  if (!isProjectTarget(log, op.target) && !registryTarget) {
    throw new Error(`操作 ${index} 的 target 超出项目和 Registry 范围: ${op.target}`);
  }

  if (op.type === 'materialize') {
    if (registryTarget || !op.source || !isNormalizedAbsolutePath(op.source)) {
      throw new Error(`物化操作 ${index} 的来源或目标无效`);
    }
    if (
      !isPathInside(log.storeRoot, op.source, false) &&
      !isPathInside(log.storeRealRoot, op.source, false)
    ) {
      throw new Error(`物化操作 ${index} 的来源超出 Store: ${op.source}`);
    }
    const prefix = `.${path.basename(op.target)}.tanmi-dock-${log.id}`;
    const expectedBackup = path.join(path.dirname(op.target), `${prefix}-link-backup`);
    const expectedTemp = path.join(path.dirname(op.target), `${prefix}-materializing`);
    if (!op.backup || !transactionPathsEqual(op.backup, expectedBackup)) {
      throw new Error(`物化操作 ${index} 的 backup 与事务目标不匹配`);
    }
    if (!op.temp || !transactionPathsEqual(op.temp, expectedTemp)) {
      throw new Error(`物化操作 ${index} 的 temp 与事务目标不匹配`);
    }
    if (op.targetExisted !== undefined) {
      throw new Error(`物化操作 ${index} 不应包含 targetExisted`);
    }
    return;
  }

  if (op.type === 'replace-path') {
    if (registryTarget || op.temp !== undefined || typeof op.targetExisted !== 'boolean') {
      throw new Error(`项目路径替换操作 ${index} 的状态无效`);
    }
    const expectedBackup = expectedReplacementBackup(op.target, log.id, index, 'path');
    if (op.targetExisted) {
      if (!op.backup || !transactionPathsEqual(op.backup, expectedBackup)) {
        throw new Error(`项目路径替换操作 ${index} 的 backup 与事务目标不匹配`);
      }
    } else if (op.backup !== undefined) {
      throw new Error(`新建项目路径操作 ${index} 不应包含 backup`);
    }
    if (
      op.source !== undefined &&
      !(typeof op.source === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(op.source)) &&
      !(
        isNormalizedAbsolutePath(op.source) &&
        (isPathInside(log.storeRoot, op.source, true) ||
          isPathInside(log.storeRealRoot, op.source, true))
      )
    ) {
      throw new Error(`项目路径替换操作 ${index} 的 source 无效`);
    }
    return;
  }

  if (typeof op.targetExisted !== 'boolean') {
    throw new Error(`文件替换操作 ${index} 缺少 targetExisted`);
  }
  if (registryTarget) {
    const expectedBackup = expectedReplacementBackup(op.target, log.id, index, 'file');
    const expectedSnapshotTemp = `${expectedBackup}.copying`;
    if (
      op.source !== 'registry-save' ||
      (op.temp !== undefined && !transactionPathsEqual(op.temp, expectedSnapshotTemp))
    ) {
      throw new Error(`Registry 替换操作 ${index} 的来源或临时路径无效`);
    }
    if (op.targetExisted) {
      if (!op.backup || !transactionPathsEqual(op.backup, expectedBackup)) {
        throw new Error(`Registry 替换操作 ${index} 的 backup 与事务目标不匹配`);
      }
    } else if (op.backup !== undefined || op.temp !== undefined) {
      throw new Error(`新建 Registry 操作 ${index} 不应包含备份产物`);
    }
    return;
  }

  if (op.source === 'project-file-removal') {
    const expectedBackup = expectedReplacementBackup(op.target, log.id, index, 'file');
    const expectedSnapshotTemp = `${expectedBackup}.copying`;
    if (!isProjectTarget(log, op.target)) {
      throw new Error(`项目文件快照目标超出项目范围: ${op.target}`);
    }
    if (op.targetExisted) {
      if (
        !op.backup ||
        !transactionPathsEqual(op.backup, expectedBackup) ||
        !op.temp ||
        !transactionPathsEqual(op.temp, expectedSnapshotTemp)
      ) {
        throw new Error(`项目文件快照操作 ${index} 的备份关系无效`);
      }
    } else if (op.backup !== undefined || op.temp !== undefined) {
      throw new Error(`缺失项目文件的快照操作 ${index} 不应包含备份产物`);
    }
    return;
  }

  if (
    path.basename(path.dirname(op.target)) !== '.cache' ||
    !op.source ||
    !isNormalizedAbsolutePath(op.source) ||
    !isProjectTarget(log, op.source) ||
    path.basename(op.source) !== path.basename(op.target)
  ) {
    throw new Error(`缓存文件替换操作 ${index} 的 target 或 source 无效`);
  }
  const prefix = `.${path.basename(op.source)}.tanmi-dock-${log.id}`;
  const expectedBackup = path.join(path.dirname(op.target), `${prefix}-cache-backup`);
  const expectedTemp = path.join(path.dirname(op.target), `${prefix}-cache-writing`);
  if (!op.backup || !transactionPathsEqual(op.backup, expectedBackup)) {
    throw new Error(`缓存文件替换操作 ${index} 的 backup 与事务目标不匹配`);
  }
  if (!op.temp || !transactionPathsEqual(op.temp, expectedTemp)) {
    throw new Error(`缓存文件替换操作 ${index} 的 temp 与事务目标不匹配`);
  }
}

function validateTransactionLog(log: unknown, logPath: string): TransactionLog {
  if (!log || typeof log !== 'object') throw new Error('日志内容不是对象');
  const candidate = log as Partial<TransactionLog>;
  if (candidate.version !== 1) throw new Error('日志版本缺失或不受支持');
  if (typeof candidate.id !== 'string' || !TRANSACTION_ID_PATTERN.test(candidate.id)) {
    throw new Error('事务编号无效');
  }
  if (path.basename(logPath) !== `${candidate.id}.json`) {
    throw new Error('日志文件名与事务编号不一致');
  }
  if (typeof candidate.startTime !== 'string' || !Number.isFinite(Date.parse(candidate.startTime))) {
    throw new Error('事务开始时间无效');
  }
  if (!candidate.status || !TRANSACTION_STATUSES.has(candidate.status)) {
    throw new Error('事务状态无效');
  }
  const roots = [
    candidate.projectRoot,
    candidate.projectRealRoot,
    candidate.storeRoot,
    candidate.storeRealRoot,
  ];
  if (roots.some((root) => !isNormalizedAbsolutePath(root))) {
    throw new Error('项目或 Store 根目录无效');
  }
  if (
    !Array.isArray(candidate.allowedProjectRoots) ||
    !Array.isArray(candidate.allowedProjectRealRoots) ||
    candidate.allowedProjectRoots.length === 0 ||
    candidate.allowedProjectRoots.length !== candidate.allowedProjectRealRoots.length ||
    candidate.allowedProjectRoots.some((root) => !isNormalizedAbsolutePath(root)) ||
    candidate.allowedProjectRealRoots.some((root) => !isNormalizedAbsolutePath(root)) ||
    !candidate.allowedProjectRoots.some((root) =>
      transactionPathsEqual(root, candidate.projectRoot as string)
    )
  ) {
    throw new Error('允许的项目根目录列表无效');
  }
  if (!Array.isArray(candidate.operations)) throw new Error('事务操作列表无效');

  const validated = candidate as TransactionLog;
  validated.operations.forEach((operation, index) =>
    assertOperationValid(validated, operation, index)
  );
  return validated;
}

async function resolveThroughExistingAncestor(targetPath: string): Promise<string> {
  const missingSegments: string[] = [];
  let current = path.resolve(targetPath);
  while (true) {
    try {
      await fs.lstat(current);
      const realCurrent = await fs.realpath(current);
      return path.resolve(realCurrent, ...missingSegments.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function transactionPathsEqual(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (process.platform === 'win32') {
    return resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
  }
  return resolvedLeft === resolvedRight;
}

/**
 * 事务管理器
 */
export class Transaction {
  private log: TransactionLog;
  private logPath: string;
  private finalization: 'commit' | 'rollback' | null;
  private activeMutations: Map<string, number>;
  private mutationQueue: Promise<void>;
  readonly id: string;

  /**
   * 创建新事务实例（需调用 begin() 开始）
   */
  constructor(projectRoot: string, storeRoot: string, allowedProjectRoots: string[] = [projectRoot]) {
    const id = generateTransactionId();
    const resolvedProjectRoot = path.resolve(projectRoot);
    const resolvedStoreRoot = path.resolve(storeRoot);
    const resolvedAllowedRoots = [...new Set(allowedProjectRoots.map((root) => path.resolve(root)))];
    this.id = id;
    this.log = {
      version: 1,
      id,
      startTime: new Date().toISOString(),
      projectRoot: resolvedProjectRoot,
      projectRealRoot: resolvedProjectRoot,
      storeRoot: resolvedStoreRoot,
      storeRealRoot: resolvedStoreRoot,
      allowedProjectRoots: resolvedAllowedRoots,
      allowedProjectRealRoots: [...resolvedAllowedRoots],
      operations: [],
      status: 'pending',
    };
    this.logPath = getTransactionPath(id);
    this.finalization = null;
    this.activeMutations = new Map();
    this.mutationQueue = Promise.resolve();
  }

  /**
   * 从现有日志恢复事务（内部用）
   */
  private static fromLog(log: TransactionLog, logPath: string): Transaction {
    const tx = Object.create(Transaction.prototype) as Transaction;
    tx.log = log;
    tx.logPath = logPath;
    tx.finalization = null;
    tx.activeMutations = new Map();
    tx.mutationQueue = Promise.resolve();
    (tx as { id: string }).id = log.id;
    return tx;
  }

  /**
   * 开始事务（持久化日志）
   */
  async begin(): Promise<void> {
    await this.runMutation('begin', async () => {
      const txDir = getTransactionDir();
      const [projectRealRoot, storeRealRoot, allowedProjectRealRoots] = await Promise.all([
        fs.realpath(this.log.projectRoot),
        fs.realpath(this.log.storeRoot),
        Promise.all(this.log.allowedProjectRoots.map((root) => fs.realpath(root))),
      ]);
      await fs.mkdir(txDir, { recursive: true });
      this.log.projectRealRoot = path.resolve(projectRealRoot);
      this.log.storeRealRoot = path.resolve(storeRealRoot);
      this.log.allowedProjectRealRoots = allowedProjectRealRoots.map((root) => path.resolve(root));
      await this.persistSnapshot(structuredClone(this.log));
    });
  }

  /**
   * 静态方法：开始新事务
   */
  static async start(
    projectRoot: string,
    storeRoot: string,
    allowedProjectRoots: string[] = [projectRoot]
  ): Promise<Transaction> {
    const tx = new Transaction(projectRoot, storeRoot, allowedProjectRoots);
    await tx.begin();
    return tx;
  }

  /**
   * 布局修复可能需要同时重建其他已登记项目的错误链接。新增项目根目录必须先确认
   * 当前逻辑路径和物理路径，再写入事务日志；后续操作仍由统一边界检查限制。
   */
  async allowProjectRoots(projectRoots: string[]): Promise<void> {
    await this.runMutation('allowProjectRoots', async () => {
      const additions: Array<{ logical: string; physical: string }> = [];
      for (const projectRoot of projectRoots) {
        const logical = path.resolve(projectRoot);
        if (this.log.allowedProjectRoots.some((root) => transactionPathsEqual(root, logical))) {
          continue;
        }

        const stat = await fs.lstat(logical);
        if (!stat.isDirectory()) {
          throw new Error(`允许的项目根目录不是目录: ${logical}`);
        }
        additions.push({ logical, physical: path.resolve(await fs.realpath(logical)) });
      }
      if (additions.length === 0) return;

      this.log.allowedProjectRoots.push(...additions.map((item) => item.logical));
      this.log.allowedProjectRealRoots.push(...additions.map((item) => item.physical));
      await this.persistSnapshot(structuredClone(this.log));
      debug(
        `[transaction] 项目修改范围扩展完成: transaction=${this.id}, ` +
        `added=${additions.map((item) => `${item.logical}->${item.physical}`).join(',')}, ` +
        `total=${this.log.allowedProjectRoots.length}, state=prepared`
      );
    });
  }

  /**
   * 查找第一个未完成事务
   */
  static async findPending(): Promise<Transaction | null> {
    const storedLogs = await Transaction.readStoredLogs();
    for (const stored of storedLogs) {
      if (stored.log.status !== 'committed') continue;
      const committedTx = Transaction.fromLog(stored.log, stored.logPath);
      const cleanupErrors = await committedTx.finalizeCommitted();
      if (cleanupErrors.length > 0) {
        warn(
          `[transaction] 已提交事务清理未完成: transaction=${stored.log.id}, errors=${cleanupErrors.join(' | ')}`
        );
      }
    }

    for (const stored of storedLogs) {
      if (stored.log.status !== 'rolledback') continue;
      try {
        await journalFileRepository.remove(stored.logPath, { removeEmptyDirectory: false });
        debug(`[transaction] 已回滚事务日志清理完成: transaction=${stored.log.id}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          warn(
            `[transaction] 已回滚事务日志清理失败: transaction=${stored.log.id}, path=${stored.logPath}, message=${(err as Error).message}`
          );
        }
      }
    }

    const pending = storedLogs
      .filter((stored) => stored.log.status === 'pending')
      .sort((left, right) => right.log.startTime.localeCompare(left.log.startTime));
    if (pending.length === 0) return null;
    return Transaction.fromLog(pending[0].log, pending[0].logPath);
  }

  /**
   * 从日志恢复事务
   */
  static async recover(id: string): Promise<Transaction | null> {
    if (!TRANSACTION_ID_PATTERN.test(id)) {
      throw new Error(`事务编号无效: ${id}`);
    }
    const logPath = getTransactionPath(id);
    try {
      const parsed = await journalFileRepository.readJson<unknown>(transactionJournalEntry(logPath));
      const log = validateTransactionLog(parsed, logPath);
      await Transaction.assertPhysicalRoots(log);
      return Transaction.fromLog(log, logPath);
    } catch (err) {
      const code = err instanceof JournalFileError
        ? err.code
        : (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      throw new Error(`事务日志无法安全恢复: ${logPath}: ${(err as Error).message}`);
    }
  }

  /**
   * 获取所有未完成事务
   */
  static async getPendingTransactions(): Promise<TransactionLog[]> {
    const storedLogs = await Transaction.readStoredLogs();
    return storedLogs.map((stored) => stored.log).filter((log) => log.status === 'pending');
  }

  /** 所有非 link 命令在读取 Registry 前调用，避免旧备份覆盖后续命令的修改。 */
  static async assertNoPendingTransactions(): Promise<void> {
    const pending = await Transaction.getPendingTransactions();
    if (pending.length === 0) return;
    throw new Error(
      `存在 ${pending.length} 个待恢复项目事务，请先运行 td link 完成恢复: ${pending
        .map((log) => log.id.slice(0, 8))
        .join(', ')}`
    );
  }

  /**
   * 在持有全局锁的写命令中恢复全部项目事务。
   * 事务按开始时间从新到旧回滚，任何一项失败都会保留日志并阻止命令继续修改数据。
   */
  static async recoverPendingTransactions(
    options: TransactionRecoveryOptions = {}
  ): Promise<number> {
    await Transaction.readStoredLogs({
      quarantineLegacyEmpty: true,
      quarantineLegacyUnsupported: true,
    });

    let recovered = 0;
    while (true) {
      const transaction = await Transaction.findPending();
      if (!transaction) return recovered;
      options.onRecoveryStart?.(transaction);
      debug(
        `[transaction] 命令前置恢复开始: transaction=${transaction.id}, project=${transaction.getProjectPath()}, recovered=${recovered}`
      );
      const errors = await transaction.rollback();
      if (errors.length > 0) {
        warn(
          `[transaction] 命令前置恢复失败: transaction=${transaction.id}, project=${transaction.getProjectPath()}, state=pending, errors=${errors.join(' | ')}`
        );
        options.onRecoveryFailure?.(transaction, errors);
        throw new Error(
          `未完成事务 ${transaction.id.slice(0, 8)} 仍有 ${errors.length} 项未恢复: ${errors.join(' | ')}`
        );
      }
      recovered++;
      options.onRecoveryComplete?.(transaction);
      debug(
        `[transaction] 命令前置恢复完成: transaction=${transaction.id}, project=${transaction.getProjectPath()}, recovered=${recovered}`
      );
    }
  }

  private static async readStoredLogs(
    options: ReadStoredLogsOptions = {}
  ): Promise<StoredTransactionLog[]> {
    const txDir = getTransactionDir();
    const logs: StoredTransactionLog[] = [];
    const legacyEmptyLogs: LegacyEmptyTransactionLog[] = [];
    const legacyUnsupportedLogs: LegacyUnsupportedTransactionLog[] = [];

    try {
      debug(
        `[transaction] 事务日志枚举开始: directory=${txDir}, ` +
          `mode=${options.quarantineLegacyEmpty ? 'write-recovery' : 'read-only'}, stage=list`
      );
      const entries = await journalFileRepository.list(txDir);
      for (const entry of entries) {
        const logPath = entry.filePath;
        try {
          let parsed: unknown;
          try {
            parsed = await journalFileRepository.readJson<unknown>(entry);
          } catch (err) {
            if (
              options.quarantineLegacyEmpty &&
              err instanceof JournalFileError &&
              err.stage === 'parse' &&
              err.contentBytes === 0 &&
              err.fileSize === 0 &&
              err.fileIdentity
            ) {
              legacyEmptyLogs.push({
                sourcePath: logPath,
                identity: err.fileIdentity,
              });
              continue;
            }
            throw err;
          }
          if (isLegacyTransactionLog(parsed)) {
            if (!options.quarantineLegacyUnsupported) {
              warn(
                `[transaction] 旧版事务日志已识别并保留: source=${logPath}, ` +
                  `reason=legacy-schema, state=read-only`
              );
              continue;
            }
            legacyUnsupportedLogs.push({
              sourcePath: logPath,
              identity: await readJournalIdentity(logPath),
              reason: 'legacy-schema',
            });
            continue;
          }
          const log = validateTransactionLog(parsed, logPath);
          await Transaction.assertPhysicalRoots(log);
          logs.push({ log, logPath });
          debug(
            `[transaction] 事务日志检查完成: transaction=${log.id}, status=${log.status}, ` +
              `file=${logPath}, stage=read-validate, state=recoverable`
          );
        } catch (err) {
          const fileStage = err instanceof JournalFileError ? err.stage : 'validate';
          warn(
            `[transaction] 事务日志检查失败: transaction=${path.basename(logPath, '.json')}, ` +
              `source=${logPath}, stage=${fileStage}, state=blocked, message=${(err as Error).message}`
          );
          throw new Error(`事务日志损坏或不可安全恢复: ${logPath}: ${(err as Error).message}`);
        }
      }

      if (legacyEmptyLogs.length > 0) {
        await Transaction.quarantineLegacyEmptyLogs(legacyEmptyLogs);
      }
      if (legacyUnsupportedLogs.length > 0) {
        await Transaction.quarantineLegacyUnsupportedLogs(legacyUnsupportedLogs);
      }
      debug(
        `[transaction] 事务日志枚举完成: directory=${txDir}, files=${entries.length}, ` +
          `recoverable=${logs.length}, quarantinedEmpty=${legacyEmptyLogs.length}, ` +
          `quarantinedLegacy=${legacyUnsupportedLogs.length}, stage=complete`
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    return logs;
  }

  /**
   * 隔离旧版直接覆盖写入留下的零字节最终日志。
   * 调用方必须持有全局锁；该操作只移动已确认的空日志，不修改项目、Store 或 Registry。
   */
  private static async quarantineLegacyEmptyLogs(
    legacyEmptyLogs: LegacyEmptyTransactionLog[]
  ): Promise<void> {
    const quarantineRoot = getLegacyEmptyQuarantineRoot();
    const batchId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${crypto
      .randomBytes(4)
      .toString('hex')}`;
    const batchDir = path.join(quarantineRoot, batchId);

    try {
      await fs.mkdir(quarantineRoot, { recursive: true });
      await fs.mkdir(batchDir);
    } catch (err) {
      warn(
        `[transaction] 旧版空事务日志隔离准备失败: source=${getTransactionDir()}, target=${batchDir}, count=${legacyEmptyLogs.length}, state=blocked, message=${(err as Error).message}`
      );
      throw new Error(`无法创建旧版空事务日志隔离目录 ${batchDir}: ${(err as Error).message}`);
    }

    for (const legacyLog of legacyEmptyLogs) {
      const targetPath = path.join(batchDir, path.basename(legacyLog.sourcePath));
      try {
        await journalFileRepository.moveIfIdentityMatches(
          legacyLog.sourcePath,
          targetPath,
          legacyLog.identity
        );
      } catch (err) {
        const identityError = err instanceof JournalFileError ? err : undefined;
        warn(
          `[transaction] 旧版空事务日志隔离失败: source=${legacyLog.sourcePath}, ` +
            `expected=${transactionFileIdentityDescription(legacyLog.identity)}, ` +
            `actual=${transactionFileIdentityDescription(identityError?.actualIdentity)}, ` +
            `reason=legacy-direct-write-truncated, target=${targetPath}, state=blocked, ` +
            `message=${(err as Error).message}`
        );
        throw new Error(
          `旧版空事务日志隔离失败 ${legacyLog.sourcePath}: ${(err as Error).message}`
        );
      }
      warn(
        `[transaction] 旧版空事务日志已隔离: source=${legacyLog.sourcePath}, ` +
          `identity=${transactionFileIdentityDescription(legacyLog.identity)}, ` +
          `reason=legacy-direct-write-truncated, target=${targetPath}, state=quarantined`
      );
    }

    warn(
      `[transaction] 旧版空事务日志隔离完成: source=${getTransactionDir()}, target=${batchDir}, count=${legacyEmptyLogs.length}, state=completed`
    );
  }

  /** 将可识别的旧版事务日志改名为 .bak，保留证据后允许写入命令创建新事务。 */
  private static async quarantineLegacyUnsupportedLogs(
    legacyLogs: LegacyUnsupportedTransactionLog[]
  ): Promise<void> {
    for (const legacyLog of legacyLogs) {
      let targetPath = `${legacyLog.sourcePath}.bak`;
      try {
        await fs.lstat(targetPath);
        targetPath = `${legacyLog.sourcePath}.bak.${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      try {
        await journalFileRepository.moveIfIdentityMatches(
          legacyLog.sourcePath,
          targetPath,
          legacyLog.identity
        );
      } catch (err) {
        const identityError = err instanceof JournalFileError ? err : undefined;
        warn(
          `[transaction] 旧版事务日志备份失败: source=${legacyLog.sourcePath}, ` +
            `target=${targetPath}, expected=${transactionFileIdentityDescription(legacyLog.identity)}, ` +
            `actual=${transactionFileIdentityDescription(identityError?.actualIdentity)}, ` +
            `reason=${legacyLog.reason}, state=blocked, message=${(err as Error).message}`
        );
        throw new Error(`旧版事务日志备份失败 ${legacyLog.sourcePath}: ${(err as Error).message}`);
      }
      warn(
        `[transaction] 旧版事务日志已备份: source=${legacyLog.sourcePath}, ` +
          `target=${targetPath}, identity=${transactionFileIdentityDescription(legacyLog.identity)}, ` +
          `reason=${legacyLog.reason}, state=quarantined`
      );
    }
  }

  private static async assertPhysicalRoots(log: TransactionLog): Promise<void> {
    const [projectRealRoot, storeRealRoot, allowedProjectRealRoots] = await Promise.all([
      fs.realpath(log.projectRoot),
      fs.realpath(log.storeRoot),
      Promise.all(log.allowedProjectRoots.map((root) => fs.realpath(root))),
    ]);
    if (!transactionPathsEqual(projectRealRoot, log.projectRealRoot)) {
      throw new Error(`项目根目录物理位置发生变化: ${log.projectRoot}`);
    }
    if (!transactionPathsEqual(storeRealRoot, log.storeRealRoot)) {
      throw new Error(`Store 根目录物理位置发生变化: ${log.storeRoot}`);
    }
    for (let index = 0; index < allowedProjectRealRoots.length; index++) {
      if (!transactionPathsEqual(allowedProjectRealRoots[index], log.allowedProjectRealRoots[index])) {
        throw new Error(`允许的项目根目录物理位置发生变化: ${log.allowedProjectRoots[index]}`);
      }
    }
  }

  private async assertOperationPhysicalBoundaries(op: Operation, index: number): Promise<void> {
    const registryTarget = transactionPathsEqual(op.target, getRegistryPath());
    const targetParentRealPath = await resolveThroughExistingAncestor(path.dirname(op.target));
    if (registryTarget) {
      const registryParentRealPath = await fs.realpath(path.dirname(getRegistryPath()));
      if (!transactionPathsEqual(targetParentRealPath, registryParentRealPath)) {
        throw new Error(`操作 ${index} 的 Registry 父目录物理位置发生变化`);
      }
    } else {
      const rootIndex = this.log.allowedProjectRoots.findIndex((root) =>
        isPathInside(root, op.target, false)
      );
      if (
        rootIndex < 0 ||
        !isPathInside(this.log.allowedProjectRealRoots[rootIndex], targetParentRealPath, true)
      ) {
        throw new Error(`操作 ${index} 的目标父目录越出项目物理范围: ${op.target}`);
      }
    }

    if (op.type === 'materialize' && op.source) {
      let sourceRealPath: string;
      try {
        sourceRealPath = await fs.realpath(op.source);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT' &&
            (err as NodeJS.ErrnoException).code !== 'ENOTDIR') {
          throw err;
        }
        // 可变共享目录可能已经被 Store 清理，但事务仍需验证其逻辑路径
        // 位于原 Store 内，避免用缺失来源绕过物理边界检查。
        sourceRealPath = await resolveThroughExistingAncestor(op.source);
        debug(
          `[transaction] 物化来源缺失，使用现存祖先核对边界: transaction=${this.id}, ` +
            `operation=${index}, source=${op.source}, resolvedAncestor=${sourceRealPath}`
        );
      }
      if (!isPathInside(this.log.storeRealRoot, sourceRealPath, false)) {
        throw new Error(`物化操作 ${index} 的来源越出 Store 物理范围: ${op.source}`);
      }
    }
  }

  /**
   * 记录操作（执行前调用）
   */
  async recordOperation(op: Omit<Operation, 'completed'>): Promise<number> {
    return this.runMutation('recordOperation', () => this.recordOperationInternal(op));
  }

  private async recordOperationInternal(op: Omit<Operation, 'completed'>): Promise<number> {
    const operationIndex = this.log.operations.length;
    const operation: Operation = { ...op, completed: false };
    assertOperationValid(this.log, operation, operationIndex);
    await this.assertOperationPhysicalBoundaries(operation, operationIndex);
    this.log.operations.push(operation);
    await this.persistSnapshot(structuredClone(this.log));
    return operationIndex;
  }

  /**
   * 简化的操作记录方法
   * @param type 操作类型
   * @param target 目标路径
   * @param source 来源路径（可选）
   */
  async recordOp(type: OperationType, target: string, source?: string): Promise<void> {
    throw new Error(
      `事务简化记录接口已停止使用: type=${type}, target=${target}, source=${source ?? 'none'}；请使用带备份关系校验的事务接口`
    );
  }

  /**
   * 在重建库链接前备份原项目路径。
   * 操作会先持久化，再移动原路径；进程在任意阶段中断时都能根据日志恢复。
   */
  async preparePathReplacement(target: string, source?: string): Promise<void> {
    await this.runMutation('preparePathReplacement', () =>
      this.prepareReplacementBackup('replace-path', target, source, 'path')
    );
  }

  /**
   * 返回活动事务在指定目录内保留的备份和临时产物。业务模块在事务提交前核对目录时，
   * 通过此接口排除事务自身条目，避免复制事务文件命名规则或把备份误判为用户内容。
   */
  getActiveArtifactPaths(directoryPath: string): string[] {
    if (this.log.status !== 'pending') return [];
    const directory = path.resolve(directoryPath);
    return [...new Set(this.log.operations.flatMap((operation) =>
      [operation.backup, operation.temp]
        .filter((artifact): artifact is string =>
          typeof artifact === 'string' &&
          transactionPathsEqual(path.dirname(artifact), directory)
        )
        .map((artifact) => path.resolve(artifact))
    ))];
  }

  /** 在写入 Registry 等关键文件前备份原文件，使文件与项目目录共用同一事务。 */
  async prepareFileReplacement(target: string, source?: string): Promise<void> {
    await this.runMutation('prepareFileReplacement', () =>
      this.prepareReplacementBackup('replace-file', target, source, 'file')
    );
  }

  /**
   * 在事务期间仍需读取并原子修改文件时创建快照备份。原文件保持原位，回滚与
   * prepareFileReplacement 使用相同恢复流程；临时副本先完成再提升，避免中断留下半份备份。
   */
  async prepareFileSnapshot(target: string, source?: string): Promise<void> {
    await this.runMutation('prepareFileSnapshot', () =>
      this.prepareFileSnapshotInternal(target, source)
    );
  }

  private async prepareFileSnapshotInternal(target: string, source?: string): Promise<void> {
    const logicalTarget = path.resolve(target);
    let targetExisted = false;
    try {
      const stat = await fs.lstat(logicalTarget);
      if (!stat.isFile()) throw new Error(`文件快照目标不是普通文件: ${logicalTarget}`);
      targetExisted = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const operationNumber = this.log.operations.length;
    const backup = targetExisted
      ? path.join(
          path.dirname(logicalTarget),
          `.${path.basename(logicalTarget)}.tanmi-dock-${this.id}-${operationNumber}-file-backup`
        )
      : undefined;
    const temp = backup ? `${backup}.copying` : undefined;
    for (const candidate of [backup, temp]) {
      if (!candidate) continue;
      try {
        await fs.lstat(candidate);
        throw new Error(`文件快照产物已经存在，拒绝覆盖: ${candidate}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }

    const operationIndex = await this.recordOperationInternal({
      type: 'replace-file',
      target: logicalTarget,
      source,
      backup,
      temp,
      targetExisted,
    });
    debug(
      `[transaction] 文件快照已登记: transaction=${this.id}, operation=${operationIndex}, ` +
      `target=${logicalTarget}, source=${source ?? 'none'}, targetExisted=${targetExisted}, ` +
      `backup=${backup ?? 'none'}, temp=${temp ?? 'none'}, state=prepared`
    );
    if (backup && temp) {
      await fs.copyFile(logicalTarget, temp);
      await fs.rename(temp, backup);
      debug(
        `[transaction] 文件快照已完成: transaction=${this.id}, operation=${operationIndex}, ` +
        `target=${logicalTarget}, backup=${backup}, state=backed-up`
      );
    }
    await this.markCompletedInternal(operationIndex);
  }

  /**
   * 在删除项目内的管理标记前保存文件快照。该接口只允许项目范围内的文件，
   * 回滚时恢复原内容，提交后清理快照产物。
   */
  async prepareProjectFileRemoval(target: string): Promise<void> {
    await this.runMutation('prepareProjectFileRemoval', () =>
      this.prepareFileSnapshotInternal(target, 'project-file-removal')
    );
  }

  private async prepareReplacementBackup(
    type: 'replace-path' | 'replace-file',
    target: string,
    source: string | undefined,
    artifactKind: 'path' | 'file'
  ): Promise<void> {
    let targetExisted = false;
    try {
      await fs.lstat(target);
      targetExisted = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const operationNumber = this.log.operations.length;
    const backup = targetExisted
      ? path.join(
          path.dirname(target),
          `.${path.basename(target)}.tanmi-dock-${this.id}-${operationNumber}-${artifactKind}-backup`
        )
      : undefined;
    if (backup) {
      try {
        await fs.lstat(backup);
        throw new Error(`路径替换备份已经存在，拒绝覆盖: ${backup}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }

    const operationIndex = await this.recordOperationInternal({
      type,
      target,
      source,
      backup,
      targetExisted,
    });
    debug(
      `[transaction] 替换操作已登记: transaction=${this.id}, operation=${operationIndex}, type=${type}, target=${target}, source=${source ?? 'none'}, targetExisted=${targetExisted}, backup=${backup ?? 'none'}, state=prepared`
    );

    if (backup) {
      await fs.rename(target, backup);
      debug(
        `[transaction] 原目标已备份: transaction=${this.id}, operation=${operationIndex}, type=${type}, target=${target}, backup=${backup}, state=backed-up`
      );
    }
    await this.markCompletedInternal(operationIndex);
  }

  /**
   * 标记操作完成
   */
  async markCompleted(index: number): Promise<void> {
    await this.runMutation('markCompleted', () => this.markCompletedInternal(index));
  }

  private async markCompletedInternal(index: number): Promise<void> {
    if (index >= 0 && index < this.log.operations.length) {
      this.log.operations[index].completed = true;
      await this.persistSnapshot(structuredClone(this.log));
    }
  }

  /**
   * 获取最后一个操作的索引
   */
  getLastOperationIndex(): number {
    return this.log.operations.length - 1;
  }

  /**
   * 提交事务（删除日志）
   */
  async commit(): Promise<void> {
    this.beginFinalization('commit');
    const committedSnapshot: TransactionLog = {
      ...structuredClone(this.log),
      status: 'committed',
    };
    debug(
      `[transaction] 提交开始: transaction=${this.id}, state=pending, ` +
        `operations=${this.log.operations.length}, finalization=commit`
    );
    try {
      await this.persistSnapshot(committedSnapshot);
    } catch (err) {
      this.finalization = null;
      warn(
        `[transaction] 提交状态保存失败: transaction=${this.id}, state=pending, ` +
          `finalization=cleared, message=${(err as Error).message}`
      );
      throw err;
    }
    this.log.status = 'committed';
    debug(`[transaction] 提交状态已保存: transaction=${this.id}, state=committed`);

    const cleanupErrors = await this.finalizeCommitted();
    if (cleanupErrors.length > 0) {
      warn(
        `[transaction] 提交完成，事务产物将在下次运行继续清理: transaction=${this.id}, errors=${cleanupErrors.join(' | ')}`
      );
    }
  }

  /**
   * 清理已经提交事务遗留的目录物化和文件替换产物。
   * 此阶段不再回滚项目内容，因此进程中断后可以安全重试。
   */
  private async finalizeCommitted(): Promise<string[]> {
    const errors: string[] = [];
    for (let index = 0; index < this.log.operations.length; index++) {
      const op = this.log.operations[index];
      if (
        op.type !== 'materialize' &&
        op.type !== 'replace-file' &&
        op.type !== 'replace-path'
      ) {
        continue;
      }
      try {
        await this.assertOperationPhysicalBoundaries(op, index);
      } catch (err) {
        errors.push(`事务产物边界验证失败: ${(err as Error).message}`);
        continue;
      }
      for (const artifact of [op.backup, op.temp]) {
        if (!artifact) continue;
        try {
          await fs.rm(artifact, { recursive: true, force: true });
          debug(`[transaction] 已提交事务产物清理完成: transaction=${this.id}, target=${artifact}`);
        } catch (err) {
          const message = `清理 ${artifact} 失败: ${(err as Error).message}`;
          errors.push(message);
          warn(`[transaction] ${message}, transaction=${this.id}`);
        }
      }
    }

    if (errors.length === 0) {
      try {
        await journalFileRepository.remove(this.logPath, { removeEmptyDirectory: false });
        debug(`[transaction] 已提交事务日志清理完成: transaction=${this.id}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          errors.push(`删除事务日志失败: ${(err as Error).message}`);
        }
      }
    }
    return errors;
  }

  /**
   * 回滚事务
   */
  async rollback(): Promise<string[]> {
    if (this.log.status === 'committed') {
      throw new Error(`事务 ${this.id} 已提交，拒绝回滚项目内容`);
    }
    if (this.log.status === 'rolledback') {
      return [];
    }
    this.beginFinalization('rollback');

    const errors: string[] = [];
    debug(
      `[transaction] 回滚开始: transaction=${this.id}, state=${this.log.status}, operations=${this.log.operations.length}, project=${this.log.projectRoot}, store=${this.log.storeRoot}`
    );

    // 逆序回滚已完成的操作
    for (let i = this.log.operations.length - 1; i >= 0; i--) {
      const op = this.log.operations[i];
      // 目录物化和文件替换都在修改前持久化，进程可能在标记完成前中断。
      if (
        !op.completed &&
        op.type !== 'materialize' &&
        op.type !== 'replace-file' &&
        op.type !== 'replace-path'
      ) {
        continue;
      }

      try {
        debug(
          `[transaction] 回滚操作开始: transaction=${this.id}, operation=${i}, type=${op.type}, target=${op.target}, source=${op.source ?? 'none'}, state=restoring`
        );
        await this.assertOperationPhysicalBoundaries(op, i);
        await this.rollbackOperation(op);
        debug(
          `[transaction] 回滚操作完成: transaction=${this.id}, operation=${i}, type=${op.type}, target=${op.target}, state=restored`
        );
      } catch (err) {
        const message = `回滚操作 ${op.type} (${op.target}) 失败: ${(err as Error).message}`;
        errors.push(message);
        warn(
          `[transaction] 回滚操作失败: transaction=${this.id}, operation=${i}, type=${op.type}, target=${op.target}, source=${op.source ?? 'none'}, state=failed, message=${(err as Error).message}`
        );
      }
    }

    const rollbackStatus: TransactionLog['status'] =
      errors.length === 0 ? 'rolledback' : 'pending';
    const rollbackSnapshot: TransactionLog = {
      ...structuredClone(this.log),
      status: rollbackStatus,
    };
    try {
      await this.persistSnapshot(rollbackSnapshot);
    } catch (err) {
      // 状态文件没有完成原子替换时，磁盘仍保留 pending 日志；内存必须保持一致，
      // 避免调用方把未持久化的 rolledback 当作可恢复 Registry 和 Store 的依据。
      this.log.status = 'pending';
      this.finalization = null;
      throw err;
    }
    this.log.status = rollbackStatus;
    if (rollbackStatus === 'pending') {
      this.finalization = null;
    }

    // 回滚完成后删除日志
    if (errors.length === 0) {
      try {
        await journalFileRepository.remove(this.logPath, { removeEmptyDirectory: false });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          errors.push(`删除已回滚事务日志失败: ${(err as Error).message}`);
          warn(
            `[transaction] 已回滚事务日志删除失败: transaction=${this.id}, path=${this.logPath}, state=rolledback, message=${(err as Error).message}`
          );
        }
      }
    }

    debug(
      `[transaction] 回滚结束: transaction=${this.id}, state=${this.log.status}, restored=${this.log.operations.length - errors.length}, errors=${errors.length}`
    );

    return errors;
  }

  /**
   * 回滚单个操作
   */
  private async rollbackOperation(op: Operation): Promise<void> {
    switch (op.type) {
      case 'link':
        if (op.targetExisted === false) {
          await fs.rm(op.target, { recursive: true, force: true });
          debug(`[transaction] 新建链接容器回滚完成: transaction=${this.id}, target=${op.target}`);
          break;
        }
        if (!op.backup) {
          throw new Error(
            '旧版链接事务没有原路径备份，无法安全自动恢复；请保留现场并运行 td check'
          );
        }
        // 删除创建的符号链接
        try {
          const stat = await fs.lstat(op.target);
          if (stat.isSymbolicLink()) {
            await fs.unlink(op.target);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        // 如果有备份，恢复
        if (op.backup) {
          await fs.rename(op.backup, op.target);
        }
        break;

      case 'unlink':
        // unlink 操作的回滚需要重新创建链接
        if (op.source) {
          await fs.symlink(op.source, op.target, 'dir');
        }
        break;

      case 'move':
        // 移动操作的回滚：移回原位置
        if (op.source) {
          await fs.rename(op.target, op.source);
        }
        break;

      case 'absorb':
        throw new Error(
          '旧版整目录吸收事务无法安全自动恢复；Store 可能包含原有平台，请保留现场并运行 td check'
        );

      case 'replace':
        throw new Error(
          '旧版替换事务没有原目录备份，无法安全自动恢复；请保留现场并运行 td check'
        );

      case 'download':
        // download 创建了新目录，回滚时删除
        await fs.rm(op.target, { recursive: true, force: true });
        break;

      case 'materialize': {
        const backupExists = op.backup
          ? await fs
              .lstat(op.backup)
              .then(() => true)
              .catch(() => false)
          : false;

        if (backupExists && op.backup) {
          await fs.rm(op.target, { recursive: true, force: true });
          await fs.rename(op.backup, op.target);
          debug(
            `[transaction] 物化回滚完成: transaction=${this.id}, target=${op.target}, restored=backup`
          );
        } else if (op.source) {
          let originalLinkPresent = false;
          try {
            const stat = await fs.lstat(op.target);
            if (stat.isSymbolicLink()) {
              const actualSource = await fs.realpath(op.target);
              originalLinkPresent = transactionPathsEqual(actualSource, op.source);
            }
          } catch {
            originalLinkPresent = false;
          }

          if (!originalLinkPresent) {
            await fs.rm(op.target, { recursive: true, force: true });
            await fs.symlink(
              op.source,
              op.target,
              process.platform === 'win32' ? 'junction' : 'dir'
            );
          }
          debug(
            `[transaction] 物化回滚完成: transaction=${this.id}, target=${op.target}, restored=source`
          );
        }

        if (op.temp) {
          await fs.rm(op.temp, { recursive: true, force: true });
        }
        break;
      }

      case 'replace-file': {
        const backupExists = op.backup
          ? await fs
              .lstat(op.backup)
              .then(() => true)
              .catch(() => false)
          : false;

        if (backupExists && op.backup) {
          await fs.rm(op.target, { recursive: true, force: true });
          await fs.rename(op.backup, op.target);
          debug(
            `[transaction] 文件替换回滚完成: transaction=${this.id}, target=${op.target}, restored=backup`
          );
        } else if (op.targetExisted === false) {
          await fs.rm(op.target, { recursive: true, force: true });
          debug(
            `[transaction] 新建文件回滚完成: transaction=${this.id}, target=${op.target}, restored=removed`
          );
        } else {
          const targetExists = await fs
            .lstat(op.target)
            .then(() => true)
            .catch(() => false);
          if (!targetExists) {
            throw new Error(`原文件和事务备份均不存在: ${op.target}`);
          }
          debug(
            `[transaction] 文件替换尚未备份: transaction=${this.id}, target=${op.target}, restored=original-present`
          );
        }

        if (op.temp) {
          await fs.rm(op.temp, { recursive: true, force: true });
        }
        break;
      }

      case 'replace-path': {
        const backupExists = op.backup
          ? await fs
              .lstat(op.backup)
              .then(() => true)
              .catch(() => false)
          : false;

        if (backupExists && op.backup) {
          await fs.rm(op.target, { recursive: true, force: true });
          await fs.rename(op.backup, op.target);
          debug(
            `[transaction] 项目路径恢复完成: transaction=${this.id}, target=${op.target}, restored=backup`
          );
        } else if (op.targetExisted === false) {
          await fs.rm(op.target, { recursive: true, force: true });
          debug(
            `[transaction] 新建项目路径回滚完成: transaction=${this.id}, target=${op.target}, restored=removed`
          );
        } else {
          const targetExists = await fs
            .lstat(op.target)
            .then(() => true)
            .catch(() => false);
          if (!targetExists || op.completed) {
            throw new Error(`原项目路径的事务备份无法恢复: ${op.target}`);
          }
          debug(
            `[transaction] 路径替换尚未备份: transaction=${this.id}, target=${op.target}, restored=original-present`
          );
        }
        break;
      }
    }
  }

  /**
   * 保存事务日志
   */
  async save(): Promise<void> {
    this.assertMutable('save');
    const snapshot = structuredClone(this.log);
    await this.persistSnapshot(snapshot);
  }

  private assertMutable(action: string): void {
    if (this.finalization) {
      throw new Error(
        `事务 ${this.id} 正在${this.finalization === 'commit' ? '提交' : '回滚'}，拒绝执行 ${action}`
      );
    }
    if (this.log.status !== 'pending') {
      throw new Error(`事务 ${this.id} 已处于 ${this.log.status} 状态，拒绝执行 ${action}`);
    }
  }

  /**
   * 结构修改从入口到最后一次状态保存均登记为活动，并在同一事务实例内依次执行。
   * 串行边界覆盖操作编号分配、备份产物生成、文件动作和最终状态保存，避免并发修改
   * 取得相同编号或写出无法恢复的中间快照。终态操作只有在队列完全结束后才能开始。
   */
  private async runMutation<T>(action: string, mutation: () => Promise<T>): Promise<T> {
    this.assertMutable(action);
    const queued = this.activeMutations.size > 0;
    const activeCount = (this.activeMutations.get(action) ?? 0) + 1;
    this.activeMutations.set(action, activeCount);
    debug(
      `[transaction] 结构修改登记: transaction=${this.id}, action=${action}, ` +
        `queued=${queued}, active=${this.activeMutationDescription()}, state=pending`
    );

    const execution = this.mutationQueue.then(async () => {
      debug(
        `[transaction] 结构修改开始: transaction=${this.id}, action=${action}, ` +
          `active=${this.activeMutationDescription()}, state=pending`
      );
      return mutation();
    });
    this.mutationQueue = execution.then(
      () => undefined,
      () => undefined
    );

    try {
      const result = await execution;
      debug(
        `[transaction] 结构修改完成: transaction=${this.id}, action=${action}, ` +
          `state=pending, result=completed`
      );
      return result;
    } catch (err) {
      warn(
        `[transaction] 结构修改失败: transaction=${this.id}, action=${action}, ` +
          `state=pending, message=${(err as Error).message}`
      );
      throw err;
    } finally {
      const remaining = (this.activeMutations.get(action) ?? 1) - 1;
      if (remaining === 0) {
        this.activeMutations.delete(action);
      } else {
        this.activeMutations.set(action, remaining);
      }
      debug(
        `[transaction] 结构修改释放: transaction=${this.id}, action=${action}, ` +
          `active=${this.activeMutationDescription()}, state=${this.log.status}`
      );
    }
  }

  private activeMutationDescription(): string {
    if (this.activeMutations.size === 0) return 'none';
    return [...this.activeMutations.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([action, count]) => `${action}:${count}`)
      .join(',');
  }

  private beginFinalization(finalization: 'commit' | 'rollback'): void {
    this.assertMutable(finalization);
    if (this.activeMutations.size > 0) {
      const active = this.activeMutationDescription();
      warn(
        `[transaction] 终态操作拒绝: transaction=${this.id}, ` +
          `requested=${finalization}, active=${active}, state=pending, action=retry-after-mutation`
      );
      throw new Error(`事务 ${this.id} 仍有进行中的结构修改，拒绝执行 ${finalization}: ${active}`);
    }
    this.finalization = finalization;
  }

  private async persistSnapshot(snapshot: TransactionLog): Promise<void> {
    debug(
      `[transaction] 日志保存开始: transaction=${snapshot.id}, status=${snapshot.status}, ` +
        `operations=${snapshot.operations.length}, file=${this.logPath}, stage=write-atomic`
    );
    try {
      await journalFileRepository.writeJson(this.logPath, snapshot);
    } catch (err) {
      warn(
        `[transaction] 日志保存失败: transaction=${snapshot.id}, status=${snapshot.status}, ` +
          `operations=${snapshot.operations.length}, file=${this.logPath}, stage=write-atomic, ` +
          `message=${(err as Error).message}, state=unchanged`
      );
      throw err;
    }
    debug(
      `[transaction] 日志保存完成: transaction=${snapshot.id}, status=${snapshot.status}, ` +
        `operations=${snapshot.operations.length}, file=${this.logPath}, stage=write-atomic, state=persisted`
    );
  }

  /**
   * 获取事务 ID
   */
  getId(): string {
    return this.log.id;
  }

  /**
   * 获取事务状态
   */
  getStatus(): TransactionLog['status'] {
    return this.log.status;
  }

  /**
   * 获取项目路径
   */
  getProjectPath(): string {
    return this.log.projectRoot;
  }
}

export default Transaction;
