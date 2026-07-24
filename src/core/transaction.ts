/**
 * 事务管理
 * 支持 link 操作的原子性，中断后可恢复
 */
import fs from 'fs/promises';
import { lstatSync } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getConfigDir } from './platform.js';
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
  | 'materialize';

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
  id: string;
  startTime: string;
  projectPath: string;
  operations: Operation[];
  status: 'pending' | 'committed' | 'rolledback';
}

interface StoredTransactionLog {
  log: TransactionLog;
  logPath: string;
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

/**
 * 生成事务 ID
 */
function generateTransactionId(): string {
  return crypto.randomBytes(8).toString('hex');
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
  private saveQueue: Promise<void>;
  readonly id: string;

  /**
   * 创建新事务实例（需调用 begin() 开始）
   */
  constructor(projectPath: string) {
    const id = generateTransactionId();
    this.id = id;
    this.log = {
      id,
      startTime: new Date().toISOString(),
      projectPath,
      operations: [],
      status: 'pending',
    };
    this.logPath = getTransactionPath(id);
    this.saveQueue = Promise.resolve();
  }

  /**
   * 从现有日志恢复事务（内部用）
   */
  private static fromLog(log: TransactionLog, logPath: string): Transaction {
    const tx = Object.create(Transaction.prototype) as Transaction;
    tx.log = log;
    tx.logPath = logPath;
    tx.saveQueue = Promise.resolve();
    (tx as { id: string }).id = log.id;
    return tx;
  }

  /**
   * 开始事务（持久化日志）
   */
  async begin(): Promise<void> {
    const txDir = getTransactionDir();
    await fs.mkdir(txDir, { recursive: true });
    await this.save();
  }

  /**
   * 静态方法：开始新事务
   */
  static async start(projectPath: string): Promise<Transaction> {
    const tx = new Transaction(projectPath);
    await tx.begin();
    return tx;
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

    const pending = storedLogs
      .map((stored) => stored.log)
      .filter((log) => log.status === 'pending');
    if (pending.length === 0) return null;
    const log = pending[0];
    const logPath = getTransactionPath(log.id);
    return Transaction.fromLog(log, logPath);
  }

  /**
   * 从日志恢复事务
   */
  static async recover(id: string): Promise<Transaction | null> {
    const logPath = getTransactionPath(id);
    try {
      const content = await fs.readFile(logPath, 'utf-8');
      const log = JSON.parse(content) as TransactionLog;
      return Transaction.fromLog(log, logPath);
    } catch {
      return null;
    }
  }

  /**
   * 获取所有未完成事务
   */
  static async getPendingTransactions(): Promise<TransactionLog[]> {
    const storedLogs = await Transaction.readStoredLogs();
    return storedLogs.map((stored) => stored.log).filter((log) => log.status === 'pending');
  }

  private static async readStoredLogs(): Promise<StoredTransactionLog[]> {
    const txDir = getTransactionDir();
    const logs: StoredTransactionLog[] = [];

    try {
      const files = await fs.readdir(txDir);
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const content = await fs.readFile(path.join(txDir, file), 'utf-8');
          const log = JSON.parse(content) as TransactionLog;
          logs.push({ log, logPath: path.join(txDir, file) });
        } catch {
          // 忽略损坏的日志文件
        }
      }
    } catch {
      // 目录不存在
    }

    return logs;
  }

  /**
   * 记录操作（执行前调用）
   */
  async recordOperation(op: Omit<Operation, 'completed'>): Promise<number> {
    const operationIndex = this.log.operations.push({ ...op, completed: false }) - 1;
    await this.save();
    return operationIndex;
  }

  /**
   * 简化的操作记录方法
   * @param type 操作类型
   * @param target 目标路径
   * @param source 来源路径（可选）
   */
  async recordOp(type: OperationType, target: string, source?: string): Promise<void> {
    let targetExisted: boolean | undefined;
    if (type === 'link') {
      try {
        lstatSync(target);
        targetExisted = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        targetExisted = false;
      }
    }
    this.log.operations.push({ type, target, source, targetExisted, completed: true });
    await this.save();
  }

  /**
   * 标记操作完成
   */
  async markCompleted(index: number): Promise<void> {
    if (index >= 0 && index < this.log.operations.length) {
      this.log.operations[index].completed = true;
      await this.save();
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
    this.log.status = 'committed';
    try {
      await this.save();
    } catch (err) {
      this.log.status = 'pending';
      throw err;
    }
    debug(`[transaction] 提交状态已保存: transaction=${this.id}, state=committed`);

    const cleanupErrors = await this.finalizeCommitted();
    if (cleanupErrors.length > 0) {
      warn(
        `[transaction] 提交完成，事务产物将在下次运行继续清理: transaction=${this.id}, errors=${cleanupErrors.join(' | ')}`
      );
    }
  }

  /**
   * 清理已经提交事务遗留的物化备份。此阶段只删除事务专属产物，
   * 不再回滚项目目录，因此进程中断后可以安全重试。
   */
  private async finalizeCommitted(): Promise<string[]> {
    const errors: string[] = [];
    for (const op of this.log.operations) {
      if (op.type !== 'materialize') continue;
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
        await fs.unlink(this.logPath);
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

    const errors: string[] = [];

    // 逆序回滚已完成的操作
    for (let i = this.log.operations.length - 1; i >= 0; i--) {
      const op = this.log.operations[i];
      // materialize 在替换链接前就持久化，进程可能在标记完成前中断。
      if (!op.completed && op.type !== 'materialize') continue;

      try {
        await this.rollbackOperation(op);
      } catch (err) {
        errors.push(`回滚操作 ${op.type} (${op.target}) 失败: ${(err as Error).message}`);
      }
    }

    this.log.status = errors.length === 0 ? 'rolledback' : 'pending';
    await this.save();

    // 回滚完成后删除日志
    if (errors.length === 0) {
      try {
        await fs.unlink(this.logPath);
      } catch {
        // 忽略
      }
    }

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
        // 删除创建的符号链接
        try {
          const stat = await fs.lstat(op.target);
          if (stat.isSymbolicLink()) {
            await fs.unlink(op.target);
          }
        } catch {
          // 链接不存在
        }
        // 如果有备份，恢复
        if (op.backup) {
          try {
            await fs.rename(op.backup, op.target);
          } catch {
            // 备份不存在
          }
        }
        break;

      case 'unlink':
        // unlink 操作的回滚需要重新创建链接
        if (op.source) {
          await fs.symlink(op.source, op.target, 'dir');
        }
        break;

      case 'move':
      case 'absorb':
        // 移动操作的回滚：移回原位置
        if (op.source) {
          try {
            await fs.rename(op.target, op.source);
          } catch {
            // 目标可能不存在或已被修改
          }
        }
        break;

      case 'replace':
        // replace 删除了原目录并创建了链接，回滚时删除链接
        // 注意：原目录已被删除，无法完全恢复
        try {
          const stat = await fs.lstat(op.target);
          if (stat.isSymbolicLink()) {
            await fs.unlink(op.target);
          }
        } catch {
          // 链接不存在
        }
        break;

      case 'download':
        // download 创建了新目录，回滚时删除
        try {
          await fs.rm(op.target, { recursive: true, force: true });
        } catch {
          // 目录不存在
        }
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
    }
  }

  /**
   * 保存事务日志
   */
  async save(): Promise<void> {
    const snapshot = JSON.stringify(this.log, null, 2);
    const persist = async (): Promise<void> => {
      const tempPath = `${this.logPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        await fs.writeFile(tempPath, snapshot, 'utf-8');
        await fs.rename(tempPath, this.logPath);
      } catch (err) {
        await fs.rm(tempPath, { force: true }).catch(() => {});
        throw err;
      }
    };

    const queuedSave = this.saveQueue.then(persist, persist);
    this.saveQueue = queuedSave.catch(() => {});
    await queuedSave;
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
    return this.log.projectPath;
  }
}

export default Transaction;
