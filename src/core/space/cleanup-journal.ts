import fs from 'fs/promises';
import path from 'path';
import { getConfigDir } from '../platform.js';
import { writeTextFileAtomic } from '../../utils/atomic-file.js';
import type { CleanupPlan } from './types.js';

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
  error?: string;
}

export interface CleanupJournalData {
  version: 1;
  planId: string;
  storePath: string;
  reason: CleanupPlan['reason'];
  createdAt: number;
  groups: CleanupJournalGroup[];
}

export interface CleanupJournalInspection {
  journals: CleanupJournal[];
  corruptedFiles: string[];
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
    journalDir: string = getDefaultJournalDir()
  ): Promise<CleanupJournal> {
    const data: CleanupJournalData = {
      version: 1,
      planId: plan.id,
      storePath: plan.storePath,
      reason: plan.reason,
      createdAt: Date.now(),
      groups: plan.groups.map((group, index) => ({
        index,
        state: 'prepared',
        id: group.id,
        platform: group.platform,
        targetPath: group.targetPath,
        storeKeys: [...group.storeKeys],
        libraryKey: group.libraryKey,
      })),
    };
    const journal = new CleanupJournal(data, getJournalPath(plan.id, journalDir));
    await journal.save();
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
    const directory = journalDir;
    let files: string[];
    try {
      files = await fs.readdir(directory);
    } catch {
      return { journals: [], corruptedFiles: [] };
    }
    const journals: CleanupJournal[] = [];
    const corruptedFiles: string[] = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const filePath = path.join(directory, file);
      try {
        const content = await fs.readFile(filePath, 'utf-8');
        const data = JSON.parse(content) as CleanupJournalData;
        if (data.version !== 1 || !data.planId || !Array.isArray(data.groups)) {
          corruptedFiles.push(filePath);
          continue;
        }
        journals.push(new CleanupJournal(data, filePath));
      } catch {
        corruptedFiles.push(filePath);
      }
    }
    return { journals, corruptedFiles };
  }

  getData(): CleanupJournalData {
    return this.data;
  }

  async updateGroup(index: number, state: CleanupJournalGroupState, error?: string): Promise<void> {
    const group = this.data.groups[index];
    if (!group) throw new Error(`清理日志不存在组 ${index}`);
    group.state = state;
    if (error) group.error = error;
    else delete group.error;
    await this.save();
  }

  async complete(): Promise<void> {
    await fs.rm(this.filePath, { force: true });
  }

  private async save(): Promise<void> {
    await writeTextFileAtomic(this.filePath, JSON.stringify(this.data, null, 2));
  }
}
