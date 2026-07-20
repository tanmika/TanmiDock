import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { getConfigDir } from '../platform.js';
import { writeTextFileAtomic } from '../../utils/atomic-file.js';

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
    const destinationParent = path.dirname(destinationPath);
    const stagingPath = path.join(
      destinationParent,
      `.${path.basename(destinationPath)}.tanmi-dock-migrate-${id}`
    );
    const sourceStat = await fs.stat(sourcePath);
    const now = Date.now();
    const data: MigrationJournalData = {
      version: 1,
      id,
      sourcePath: path.resolve(sourcePath),
      destinationPath: path.resolve(destinationPath),
      stagingPath,
      sourceDevice: sourceStat.dev,
      sourceInode: sourceStat.ino,
      keepOld,
      phase: 'prepared',
      createdAt: now,
      updatedAt: now,
    };
    const journal = new MigrationJournal(data, path.join(journalDir, `${id}.json`));
    await journal.save();
    return journal;
  }

  static async listPending(journalDir: string = defaultJournalDir()): Promise<MigrationJournal[]> {
    let files: string[];
    try {
      files = await fs.readdir(journalDir);
    } catch {
      return [];
    }
    const journals: MigrationJournal[] = [];
    for (const file of files.filter((name) => name.endsWith('.json'))) {
      const filePath = path.join(journalDir, file);
      let parsed: MigrationJournalData;
      try {
        parsed = JSON.parse(await fs.readFile(filePath, 'utf-8')) as MigrationJournalData;
      } catch (err) {
        throw new Error(`迁移日志损坏: ${filePath} - ${(err as Error).message}`);
      }
      if (
        parsed.version !== 1 ||
        !parsed.id ||
        !parsed.sourcePath ||
        !parsed.destinationPath ||
        !parsed.stagingPath ||
        !Number.isFinite(parsed.sourceDevice) ||
        !Number.isFinite(parsed.sourceInode) ||
        !MIGRATION_PHASES.has(parsed.phase) ||
        (DESTINATION_IDENTITY_PHASES.has(parsed.phase) &&
          (!Number.isFinite(parsed.destinationDevice) || !Number.isFinite(parsed.destinationInode)))
      ) {
        throw new Error(`迁移日志格式无效: ${filePath}`);
      }
      journals.push(new MigrationJournal(parsed, filePath));
    }
    return journals.sort((a, b) => a.data.createdAt - b.data.createdAt);
  }

  getData(): MigrationJournalData {
    return { ...this.data };
  }

  async update(phase: MigrationPhase): Promise<void> {
    this.data.phase = phase;
    this.data.updatedAt = Date.now();
    await this.save();
  }

  /** 原子记录提升完成和目标目录身份，供源目录删除后的恢复校验使用。 */
  async markPromoted(destinationDevice: number, destinationInode: number): Promise<void> {
    this.data.destinationDevice = destinationDevice;
    this.data.destinationInode = destinationInode;
    this.data.phase = 'promoted';
    this.data.updatedAt = Date.now();
    await this.save();
  }

  async complete(): Promise<void> {
    await fs.rm(this.filePath, { force: true });
    const journalDir = path.dirname(this.filePath);
    const remaining = await fs.readdir(journalDir).catch(() => []);
    if (remaining.length === 0) await fs.rmdir(journalDir).catch(() => {});
  }

  private async save(): Promise<void> {
    await writeTextFileAtomic(this.filePath, JSON.stringify(this.data, null, 2));
  }
}
