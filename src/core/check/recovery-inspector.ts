import path from 'path';
import { CleanupJournal } from '../space/cleanup-journal.js';
import type { SpaceIssue } from '../space/types.js';
import type RegistryManager from '../registry.js';
import { StoreImportJournal } from '../store-import-journal.js';
import { StoreLayoutConversionJournal } from '../store-layout-conversion-journal.js';
import { StoreMigrationCoordinator } from '../store-migration-coordinator.js';
import { StorePlatformLayoutConversionJournal } from '../store-platform-layout-conversion-journal.js';
import { StoreReplacementJournal } from '../store-replacement-journal.js';
import { Transaction } from '../transaction.js';
import { debug } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';

const logResultSafely = createSafeResultLogger('check');

type StoreChangeJournalKind =
  | 'store-layout-conversion'
  | 'store-platform-layout-conversion'
  | 'store-replacement'
  | 'store-import';

export interface StoreChangeJournalState {
  pending: Array<{
    kind: StoreChangeJournalKind;
    id: string;
    phase: string;
    libName: string;
    commit: string;
  }>;
  corrupted: Array<{
    kind: StoreChangeJournalKind;
    file: string;
    message: string;
  }>;
}

interface InspectableStoreJournal {
  getData(): { id: string; phase: string; libName: string; commit: string };
}

export interface RecoveryIssueInspection {
  issues: SpaceIssue[];
  summary: {
    pendingCleanupLogs: number;
    corruptedCleanupLogs: number;
    pendingMigrations: number;
    corruptedMigrations: number;
    pendingProjectTransactions: number;
    corruptedProjectTransactions: number;
    pendingStoreChanges: number;
    corruptedStoreChanges: number;
  };
}

async function inspectStoreChangeJournalGroup(
  kind: StoreChangeJournalKind,
  inspect: () => Promise<{
    journals: InspectableStoreJournal[];
    corruptedFiles: string[];
  }>
): Promise<StoreChangeJournalState> {
  logResultSafely(
    () => debug(`[check-recovery] Store 变更日志分类检查开始: type=${kind}`),
    `store-change-journal-group-call:${kind}`
  );
  try {
    const inspection = await inspect();
    const result = {
      pending: inspection.journals.map((journal) => ({ kind, ...journal.getData() })),
      corrupted: inspection.corruptedFiles.map((file) => ({
        kind,
        file,
        message: '日志内容损坏或字段无效',
      })),
    };
    logResultSafely(
      () =>
        debug(
          `[check-recovery] Store 变更日志分类检查完成: type=${kind}, ` +
            `pending=${result.pending.length}, corrupted=${result.corrupted.length}`
        ),
      `store-change-journal-group-result:${kind}`
    );
    return result;
  } catch (err) {
    const message = (err as Error).message;
    logResultSafely(
      () =>
        debug(
          `[check-recovery] Store 变更日志分类检查失败: type=${kind}, ` +
            `message=${message}, output=preserve-and-report`
        ),
      `store-change-journal-group-failure:${kind}`
    );
    return {
      pending: [],
      corrupted: [{ kind, file: 'journal-directory', message }],
    };
  }
}

/** 只读检查四类 Store 变更日志，供扫描报告和写入前准备共同使用。 */
export async function inspectStoreChangeJournals(): Promise<StoreChangeJournalState> {
  const groups = await Promise.all([
    inspectStoreChangeJournalGroup('store-layout-conversion', () =>
      StoreLayoutConversionJournal.inspect()
    ),
    inspectStoreChangeJournalGroup('store-platform-layout-conversion', () =>
      StorePlatformLayoutConversionJournal.inspect()
    ),
    inspectStoreChangeJournalGroup('store-replacement', () => StoreReplacementJournal.inspect()),
    inspectStoreChangeJournalGroup('store-import', () => StoreImportJournal.inspectPending()),
  ]);
  const result = groups.reduce<StoreChangeJournalState>(
    (combined, group) => ({
      pending: [...combined.pending, ...group.pending],
      corrupted: [...combined.corrupted, ...group.corrupted],
    }),
    { pending: [], corrupted: [] }
  );
  logResultSafely(
    () =>
      debug(
        `[check] Store 变更日志检查完成: pending=${result.pending.length}, ` +
          `corrupted=${result.corrupted.length}, ` +
          `types=${[...new Set([...result.pending, ...result.corrupted].map((item) => item.kind))].join(',') || 'none'}`
      ),
    'store-change-journal-inspection-complete'
  );
  return result;
}

async function inspectProjectTransactions(): Promise<{
  pending: Array<{ id: string; projectRoot: string; startTime: string }>;
  corrupted?: string;
}> {
  try {
    const pending = (await Transaction.getPendingTransactions()).map((transaction) => ({
      id: transaction.id,
      projectRoot: transaction.projectRoot,
      startTime: transaction.startTime,
    }));
    logResultSafely(
      () =>
        debug(
          `[check] 项目事务日志检查完成: state=read-only, pending=${pending.length}, ` +
            `transactions=${pending.map((item) => item.id).join(',') || 'none'}, output=report`
        ),
      'project-transaction-inspection-complete'
    );
    return { pending };
  } catch (err) {
    const message = (err as Error).message;
    logResultSafely(
      () =>
        debug(
          `[check] 项目事务日志检查失败: state=read-only, pending=unknown, ` +
            `message=${message}, output=preserve-and-report`
        ),
      'project-transaction-inspection-failure'
    );
    return { pending: [], corrupted: message };
  }
}

/** 将所有待恢复与损坏日志转换为现有的 recovery-log 空间问题。 */
export async function inspectRecoveryIssues(
  registry: RegistryManager
): Promise<RecoveryIssueInspection> {
  logResultSafely(
    () => debug('[check-recovery] 恢复日志汇总检查开始: mode=read-only'),
    'recovery-issue-inspection-start'
  );
  const issues: SpaceIssue[] = [];
  const cleanupLogs = await CleanupJournal.inspectPending();
  for (const journal of cleanupLogs.journals) {
    const data = journal.getData();
    issues.push({
      kind: 'recovery-log',
      id: { libName: 'cleanup-journal', commit: data.planId },
      message: `存在待恢复清理日志，组状态: ${data.groups.map((group) => `${group.index}:${group.state}`).join(', ')}`,
    });
  }
  for (const filePath of cleanupLogs.corruptedFiles) {
    issues.push({
      kind: 'recovery-log',
      id: { libName: 'cleanup-journal', commit: path.basename(filePath) },
      message: `清理日志损坏，已保留原文件: ${filePath}`,
    });
  }

  let pendingMigrations = 0;
  let corruptedMigrations = 0;
  try {
    const migrationCoordinator = new StoreMigrationCoordinator(registry, {
      source: 'check-recovery-inspector',
    });
    const migrationInspection = await migrationCoordinator.inspectPending();
    pendingMigrations = migrationInspection.count;
    for (const migration of migrationInspection.migrations) {
      issues.push({
        kind: 'recovery-log',
        id: { libName: 'migration-journal', commit: migration.migrationId },
        message:
          `存在待恢复迁移: ${migration.sourcePath} -> ${migration.destinationPath}，` +
          `阶段 ${migration.phase}`,
      });
    }
  } catch (err) {
    corruptedMigrations = 1;
    issues.push({
      kind: 'recovery-log',
      id: { libName: 'migration-journal', commit: 'corrupted' },
      message: (err as Error).message,
    });
  }

  const projectTransactions = await inspectProjectTransactions();
  for (const pending of projectTransactions.pending) {
    issues.push({
      kind: 'recovery-log',
      id: { libName: 'project-transaction-journal', commit: pending.id },
      message:
        `存在待恢复项目事务: transaction=${pending.id}, ` +
        `project=${pending.projectRoot}, startedAt=${pending.startTime}`,
    });
  }
  if (projectTransactions.corrupted) {
    issues.push({
      kind: 'recovery-log',
      id: { libName: 'project-transaction-journal', commit: 'corrupted' },
      message: `项目事务日志损坏，已保留现场: ${projectTransactions.corrupted}`,
    });
  }

  const storeChangeLogs = await inspectStoreChangeJournals();
  for (const pending of storeChangeLogs.pending) {
    issues.push({
      kind: 'recovery-log',
      id: { libName: pending.libName, commit: pending.commit },
      message:
        `存在待恢复 Store 变更: type=${pending.kind}, ` +
        `transaction=${pending.id}, phase=${pending.phase}`,
    });
  }
  for (const corrupted of storeChangeLogs.corrupted) {
    issues.push({
      kind: 'recovery-log',
      id: {
        libName: `${corrupted.kind}-journal`,
        commit:
          corrupted.file === 'journal-directory'
            ? 'inspection-failed'
            : path.basename(corrupted.file),
      },
      message:
        `Store 变更日志损坏，已保留现场: type=${corrupted.kind}, ` +
        `file=${corrupted.file}, message=${corrupted.message}`,
    });
  }

  const summary = {
    pendingCleanupLogs: cleanupLogs.journals.length,
    corruptedCleanupLogs: cleanupLogs.corruptedFiles.length,
    pendingMigrations,
    corruptedMigrations,
    pendingProjectTransactions: projectTransactions.pending.length,
    corruptedProjectTransactions: projectTransactions.corrupted ? 1 : 0,
    pendingStoreChanges: storeChangeLogs.pending.length,
    corruptedStoreChanges: storeChangeLogs.corrupted.length,
  };
  logResultSafely(
    () =>
      debug(
        `[check-recovery] 恢复日志汇总检查完成: issues=${issues.length}, ` +
          `pendingCleanup=${summary.pendingCleanupLogs}, corruptedCleanup=${summary.corruptedCleanupLogs}, ` +
          `pendingMigrations=${summary.pendingMigrations}, corruptedMigrations=${summary.corruptedMigrations}, ` +
          `pendingProjects=${summary.pendingProjectTransactions}, corruptedProjects=${summary.corruptedProjectTransactions}, ` +
          `pendingStoreChanges=${summary.pendingStoreChanges}, corruptedStoreChanges=${summary.corruptedStoreChanges}`
      ),
    'recovery-issue-inspection-complete'
  );
  return { issues, summary };
}
