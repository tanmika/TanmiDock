import fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import path from 'path';
import { writeTextFileAtomic } from '../utils/atomic-file.js';
import * as logger from '../utils/logger.js';
import { createSafeResultLogger } from '../utils/result-logger.js';

const logResultSafely = createSafeResultLogger('journal');
const debugResultSafely = (message: string, context: string): void =>
  logResultSafely(() => logger.debug(message), context);

export interface JournalFileEntry {
  readonly name: string;
  readonly filePath: string;
  readonly directory: string;
}

/** 一次日志读取完成时取得的文件身份，用于后续变更前复核原文件没有被替换。 */
export interface JournalFileIdentity {
  readonly device: number;
  readonly inode: number;
  readonly size: number;
  readonly modifiedTimeMs: number;
}

export type JournalFileErrorStage = 'location' | 'read' | 'parse';

/** 保留文件操作阶段与原始异常，供各业务日志生成自身的恢复诊断信息。 */
export class JournalFileError extends Error {
  readonly code?: string;
  readonly contentBytes?: number;
  readonly fileSize?: number;
  readonly fileModifiedAt?: string;
  readonly fileIdentity?: JournalFileIdentity;
  readonly expectedIdentity?: JournalFileIdentity;
  readonly actualIdentity?: JournalFileIdentity;

  constructor(
    readonly stage: JournalFileErrorStage,
    readonly filePath: string,
    cause: unknown,
    details: {
      contentBytes?: number;
      fileIdentity?: JournalFileIdentity;
      expectedIdentity?: JournalFileIdentity;
      actualIdentity?: JournalFileIdentity;
    } = {}
  ) {
    super(
      stage === 'parse'
        ? '持久日志 JSON 格式无效'
        : cause instanceof Error
          ? cause.message
          : String(cause),
      { cause }
    );
    this.name = 'JournalFileError';
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
    this.contentBytes = details.contentBytes;
    this.fileIdentity = details.fileIdentity;
    this.fileSize = details.fileIdentity?.size;
    this.fileModifiedAt = details.fileIdentity
      ? new Date(details.fileIdentity.modifiedTimeMs).toISOString()
      : undefined;
    this.expectedIdentity = details.expectedIdentity;
    this.actualIdentity = details.actualIdentity;
  }
}

function journalFileIdentity(
  stat: Awaited<ReturnType<typeof fs.lstat>>
): JournalFileIdentity {
  return {
    device: Number(stat.dev),
    inode: Number(stat.ino),
    size: Number(stat.size),
    modifiedTimeMs: Number(stat.mtimeMs),
  };
}

function identityDescription(identity: JournalFileIdentity | undefined): string {
  if (!identity) return 'missing';
  return `device=${identity.device},inode=${identity.inode},size=${identity.size},mtimeMs=${identity.modifiedTimeMs}`;
}

function identitiesEqual(left: JournalFileIdentity, right: JournalFileIdentity): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.modifiedTimeMs === right.modifiedTimeMs
  );
}

const mutationQueues = new Map<string, Promise<unknown>>();

function mutationQueueKey(filePath: string): string {
  const directory = path.dirname(path.resolve(filePath));
  return process.platform === 'win32' ? directory.toLowerCase() : directory;
}

function enqueueMutation<T>(
  queueKey: string,
  mutation: () => Promise<T>
): { queued: boolean; operation: Promise<T> } {
  const previous = mutationQueues.get(queueKey) ?? Promise.resolve();
  const queued = mutationQueues.has(queueKey);
  const operation = previous.catch(() => undefined).then(mutation);
  mutationQueues.set(queueKey, operation);
  return { queued, operation };
}

function releaseMutation(queueKey: string, operation: Promise<unknown>): void {
  if (mutationQueues.get(queueKey) === operation) mutationQueues.delete(queueKey);
}

function assertJsonFileName(name: string): void {
  if (name !== path.basename(name) || !name.endsWith('.json')) {
    throw new Error(`持久日志文件名无效: ${name}`);
  }
}

function assertJournalDestinationName(sourceName: string, destinationName: string): void {
  const backupPrefix = `${sourceName}.bak`;
  if (
    destinationName !== sourceName &&
    destinationName !== backupPrefix &&
    !destinationName.startsWith(`${backupPrefix}.`)
  ) {
    throw new Error(`持久日志备份文件名无效: ${destinationName}`);
  }
}

function resolveDirectFile(directory: string, name: string): string {
  assertJsonFileName(name);
  return path.join(path.resolve(directory), name);
}

async function assertRegularFile(filePath: string): Promise<Awaited<ReturnType<typeof fs.lstat>>> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(filePath);
  } catch (err) {
    throw new JournalFileError('read', filePath, err);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new JournalFileError(
      'location',
      filePath,
      new Error(`持久日志必须是目录中的直接普通文件: ${filePath}`)
    );
  }
  return stat;
}

/**
 * 持久日志共享文件仓库。业务日志的版本、字段、状态机和恢复判断仍由各 Journal 负责。
 */
export class JournalFileRepository {
  async list(directory: string): Promise<JournalFileEntry[]> {
    const resolvedDirectory = path.resolve(directory);
    debugResultSafely(
      `[journal-file-repository] 开始枚举: directory=${resolvedDirectory}`,
      'journal-list-start'
    );
    let names: string[];
    try {
      names = await fs.readdir(resolvedDirectory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        debugResultSafely(
          `[journal-file-repository] 枚举完成: directory=${resolvedDirectory}, files=0, state=missing`,
          'journal-list-missing'
        );
        return [];
      }
      debugResultSafely(
        `[journal-file-repository] 枚举结束: directory=${resolvedDirectory}, state=failed, ` +
        `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`,
        'journal-list-failed'
      );
      throw err;
    }
    const entries = names
      .filter((name) => name.endsWith('.json'))
      .map((name) => ({
        name,
        filePath: resolveDirectFile(resolvedDirectory, name),
        directory: resolvedDirectory,
      }));
    debugResultSafely(
      `[journal-file-repository] 枚举完成: directory=${resolvedDirectory}, files=${entries.length}, state=available`,
      'journal-list-finished'
    );
    return entries;
  }

  async readJson<T>(entry: JournalFileEntry): Promise<T> {
    const expectedPath = resolveDirectFile(entry.directory, entry.name);
    debugResultSafely(
      `[journal-file-repository] 开始读取: file=${expectedPath}`,
      'journal-read-start'
    );
    if (path.resolve(entry.filePath) !== expectedPath) {
      const error = new JournalFileError(
        'location',
        entry.filePath,
        new Error(`持久日志不是目录中的直接子文件: ${entry.filePath}`)
      );
      debugResultSafely(
        `[journal-file-repository] 读取结束: file=${expectedPath}, state=failed, ` +
        `stage=${error.stage}, code=${error.code ?? 'unknown'}, message=${error.message}`,
        'journal-read-location-failed'
      );
      throw error;
    }
    let listedStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      listedStat = await assertRegularFile(expectedPath);
    } catch (err) {
      const error = err as JournalFileError;
      debugResultSafely(
        `[journal-file-repository] 读取结束: file=${expectedPath}, state=failed, ` +
        `stage=${error.stage ?? 'read'}, code=${error.code ?? 'unknown'}, message=${error.message}`,
        'journal-read-validation-failed'
      );
      throw err;
    }
    let content: string;
    let readIdentity: JournalFileIdentity;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(expectedPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.dev !== listedStat.dev || stat.ino !== listedStat.ino) {
        throw new JournalFileError(
          'location',
          expectedPath,
          new Error(`持久日志在读取前发生文件身份变化: ${expectedPath}`)
        );
      }
      content = await handle.readFile('utf8');
      const completedStat = await handle.stat();
      if (!completedStat.isFile() || completedStat.dev !== stat.dev || completedStat.ino !== stat.ino) {
        throw new JournalFileError(
          'location',
          expectedPath,
          new Error(`持久日志在读取期间发生文件身份变化: ${expectedPath}`)
        );
      }
      readIdentity = journalFileIdentity(completedStat);
    } catch (err) {
      const stage = (err as NodeJS.ErrnoException).code === 'ELOOP' ? 'location' : 'read';
      const error = err instanceof JournalFileError
        ? err
        : new JournalFileError(stage, expectedPath, err);
      debugResultSafely(
        `[journal-file-repository] 读取结束: file=${expectedPath}, state=failed, ` +
        `stage=${error.stage}, code=${error.code ?? 'unknown'}, message=${error.message}`,
        'journal-read-failed'
      );
      throw error;
    } finally {
      await handle?.close().catch(() => {});
    }
    try {
      const value = JSON.parse(content) as T;
      debugResultSafely(
        `[journal-file-repository] 读取完成: file=${expectedPath}, bytes=${Buffer.byteLength(content, 'utf8')}`,
        'journal-read-finished'
      );
      return value;
    } catch (err) {
      const error = new JournalFileError('parse', expectedPath, err, {
        contentBytes: Buffer.byteLength(content, 'utf8'),
        fileIdentity: readIdentity,
      });
      debugResultSafely(
        `[journal-file-repository] 读取结束: file=${expectedPath}, state=failed, ` +
        `stage=${error.stage}, code=${error.code ?? 'invalid-json'}, message=${error.message}`,
        'journal-read-parse-failed'
      );
      throw error;
    }
  }

  /**
   * 在源日志目录的变更队列内复核读取身份并移动文件。隔离目录和批次由业务调用方决定。
   */
  async moveIfIdentityMatches(
    sourcePath: string,
    destinationPath: string,
    expected: JournalFileIdentity
  ): Promise<void> {
    const resolvedSource = path.resolve(sourcePath);
    const resolvedDestination = path.resolve(destinationPath);
    assertJsonFileName(path.basename(resolvedSource));
    assertJournalDestinationName(path.basename(resolvedSource), path.basename(resolvedDestination));
    if (
      sourcePath !== resolvedSource ||
      destinationPath !== resolvedDestination ||
      (path.basename(resolvedDestination) !== path.basename(resolvedSource) &&
        path.basename(resolvedDestination) !== `${path.basename(resolvedSource)}.bak` &&
        !path.basename(resolvedDestination).startsWith(`${path.basename(resolvedSource)}.bak.`))
    ) {
      throw new JournalFileError(
        'location',
        resolvedSource,
        new Error('持久日志移动路径必须是同名的规范化绝对直接文件')
      );
    }

    const queueKey = mutationQueueKey(resolvedSource);
    const { queued, operation } = enqueueMutation(queueKey, async () => {
      const sourceStat = await assertRegularFile(resolvedSource);
      const actual = journalFileIdentity(sourceStat);
      if (!identitiesEqual(expected, actual)) {
        throw new JournalFileError(
          'location',
          resolvedSource,
          new Error('持久日志读取后发生文件身份变化'),
          { expectedIdentity: expected, actualIdentity: actual }
        );
      }
      try {
        await fs.lstat(resolvedDestination);
        throw Object.assign(new Error(`持久日志移动目标已存在: ${resolvedDestination}`), {
          code: 'EEXIST',
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      await fs.rename(resolvedSource, resolvedDestination);
      return actual;
    });
    debugResultSafely(
      `[journal-file-repository] 请求移动: source=${resolvedSource}, target=${resolvedDestination}, ` +
        `expected=${identityDescription(expected)}, queueScope=directory, queueKey=${queueKey}, queued=${queued}`,
      'journal-move-requested'
    );
    try {
      const actual = await operation;
      debugResultSafely(
        `[journal-file-repository] 移动完成: source=${resolvedSource}, target=${resolvedDestination}, ` +
          `actual=${identityDescription(actual)}, state=moved`,
        'journal-move-finished'
      );
    } catch (err) {
      const error = err instanceof JournalFileError ? err : undefined;
      debugResultSafely(
        `[journal-file-repository] 移动结束: source=${resolvedSource}, target=${resolvedDestination}, ` +
          `state=failed, stage=${error?.stage ?? 'move'}, ` +
          `expected=${identityDescription(error?.expectedIdentity ?? expected)}, ` +
          `actual=${identityDescription(error?.actualIdentity)}, ` +
          `code=${error?.code ?? (err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}`,
        'journal-move-failed'
      );
      throw err;
    } finally {
      releaseMutation(queueKey, operation);
    }
  }

  async writeJson(filePath: string, value: unknown): Promise<void> {
    assertJsonFileName(path.basename(filePath));
    const resolvedPath = path.resolve(filePath);
    const queueKey = mutationQueueKey(resolvedPath);
    const content = JSON.stringify(value, null, 2);
    const { queued, operation } = enqueueMutation(queueKey, async () => {
      try {
        const stat = await fs.lstat(resolvedPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error(`持久日志必须是普通文件: ${resolvedPath}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      await writeTextFileAtomic(resolvedPath, content);
    });
    debugResultSafely(
      `[journal-file-repository] 请求写入: file=${resolvedPath}, ` +
      `bytes=${Buffer.byteLength(content, 'utf8')}, queueScope=directory, ` +
      `queueKey=${queueKey}, queued=${queued}`,
      'journal-write-requested'
    );
    try {
      await operation;
      debugResultSafely(
        `[journal-file-repository] 写入完成: file=${resolvedPath}, bytes=${Buffer.byteLength(content, 'utf8')}`,
        'journal-write-finished'
      );
    } catch (err) {
      debugResultSafely(
        `[journal-file-repository] 写入结束: file=${resolvedPath}, state=failed, ` +
        `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`,
        'journal-write-failed'
      );
      throw err;
    } finally {
      releaseMutation(queueKey, operation);
    }
  }

  async remove(
    filePath: string,
    options: { removeEmptyDirectory?: boolean } = {}
  ): Promise<void> {
    assertJsonFileName(path.basename(filePath));
    const resolvedPath = path.resolve(filePath);
    const queueKey = mutationQueueKey(resolvedPath);
    debugResultSafely(
      `[journal-file-repository] 请求删除: file=${resolvedPath}, ` +
      `removeEmptyDirectory=${options.removeEmptyDirectory === true}`,
      'journal-remove-requested'
    );
    const { queued, operation } = enqueueMutation(queueKey, async () => {
      let removed = false;
      try {
        await assertRegularFile(resolvedPath);
        await fs.unlink(resolvedPath);
        removed = true;
      } catch (err) {
        const code = err instanceof JournalFileError
          ? err.code
          : (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw err;
      }

      let cleanupState = 'disabled';
      let cleanupCode = 'none';
      let cleanupMessage = 'none';
      if (options.removeEmptyDirectory) {
        const directory = path.dirname(resolvedPath);
        try {
          const remaining = await fs.readdir(directory);
          if (remaining.length > 0) {
            cleanupState = 'non-empty';
          } else {
            try {
              await fs.rmdir(directory);
              cleanupState = 'removed';
            } catch (err) {
              cleanupCode = (err as NodeJS.ErrnoException).code ?? 'unknown';
              cleanupMessage = (err as Error).message;
              cleanupState = cleanupCode === 'ENOENT'
                ? 'missing'
                : cleanupCode === 'ENOTEMPTY'
                  ? 'non-empty'
                  : 'failed';
            }
          }
        } catch (err) {
          cleanupCode = (err as NodeJS.ErrnoException).code ?? 'unknown';
          cleanupMessage = (err as Error).message;
          cleanupState = cleanupCode === 'ENOENT' ? 'missing' : 'failed';
        }
      }
      return { removed, cleanupState, cleanupCode, cleanupMessage };
    });
    debugResultSafely(
      `[journal-file-repository] 删除排队完成: file=${resolvedPath}, ` +
      `queueScope=directory, queueKey=${queueKey}, queued=${queued}`,
      'journal-remove-queued'
    );
    try {
      const result = await operation;
      debugResultSafely(
        `[journal-file-repository] 删除完成: file=${resolvedPath}, removed=${result.removed}, ` +
        `removeEmptyDirectory=${options.removeEmptyDirectory === true}, ` +
        `cleanupState=${result.cleanupState}, code=${result.cleanupCode}, ` +
        `message=${result.cleanupMessage}`,
        'journal-remove-finished'
      );
    } catch (err) {
      const code = err instanceof JournalFileError ? err.code : (err as NodeJS.ErrnoException).code;
      debugResultSafely(
        `[journal-file-repository] 删除结束: file=${resolvedPath}, state=failed, ` +
        `code=${code ?? 'unknown'}, message=${(err as Error).message}`,
        'journal-remove-failed'
      );
      throw err;
    } finally {
      releaseMutation(queueKey, operation);
    }
  }
}

export const journalFileRepository = new JournalFileRepository();
