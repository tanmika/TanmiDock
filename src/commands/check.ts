/**
 * check 命令 - 健康检查（合并 doctor/verify/repair）
 */
import fs from 'fs/promises';
import path from 'path';
import { clearLine, cursorTo } from 'node:readline';
import { Command } from 'commander';
import { checkCodepacEnvironment } from '../core/codepac.js';
import type { CodepacEnvironmentCheck } from '../core/codepac.js';
import { getDiskInfo, formatSize } from '../utils/disk.js';
import * as config from '../core/config.js';
import { getRegistry } from '../core/registry.js';
import { prepareRegistryForWrite } from '../core/registry-lifecycle.js';
import * as store from '../core/store.js';
import { GENERAL_PLATFORM, KNOWN_PLATFORM_VALUES, SHARED_PLATFORM } from '../core/platform.js';
import { SpaceService } from '../core/space/service.js';
import { compareCalibrationPlanScope } from '../core/space/calibration-planner.js';
import { CleanupJournal } from '../core/space/cleanup-journal.js';
import { MigrationJournal } from '../core/space/migration-journal.js';
import { StoreImportJournal } from '../core/store-import-journal.js';
import { StoreLayoutConversionJournal } from '../core/store-layout-conversion-journal.js';
import { StorePlatformLayoutConversionJournal } from '../core/store-platform-layout-conversion-journal.js';
import { StoreReplacementJournal } from '../core/store-replacement-journal.js';
import { isMaterializedStoreDirectory } from '../core/store-write-protection.js';
import type {
  CalibrationExecutionResult,
  CleanupExecutionResult,
  CleanupSelection,
  ProjectReferenceRepairTarget,
  SpaceCalibrationPlan,
  SpaceIssue,
  SpaceSnapshotProgress,
  StoreSpaceSnapshot,
  StoreSpaceTotals,
} from '../core/space/types.js';
import { withGlobalLock } from '../utils/global-lock.js';
import {
  classifyIntegrityVersion,
  getUnknownIntegrityCommitKeys,
  hasUnknownIntegrityVersion,
} from '../core/store-integrity.js';
import {
  info,
  warn,
  success,
  error,
  hint,
  blank,
  title,
  separator,
  colorize,
  debug,
  withStdoutLogsSuppressed,
} from '../utils/logger.js';
import {
  selectWithCancel,
  checkboxWithCancel,
  confirmWithCancel,
  PROMPT_CANCELLED,
} from '../utils/prompt.js';
import { isPathMissingError } from '../utils/fs-utils.js';

// ============ 类型定义 ============

interface EnvironmentCheck {
  codepac: { ok: boolean; message: string; details: CodepacEnvironmentCheck };
  config: { ok: boolean; message: string };
  store: { ok: boolean; path: string; message: string };
  disk: { ok: boolean; free: number; warn: boolean; message: string };
}

interface IntegrityIssue {
  invalidProjects: { hash: string; path: string }[];
  danglingLinks: {
    path: string;
    projectHash: string;
    dep: {
      libName: string;
      commit: string;
      platform: string;
      linkedPath: string;
      scope?: string;
    };
  }[];
  orphanLibraries: {
    libName: string;
    commit: string;
    size: number;
    path: string;
  }[];
  missingLibraries: { libName: string; commit: string; project: string }[];
  staleReferences: { libKey: string; projectHash: string; projectPath: string }[];
  corruptedStores: {
    libName: string;
    commit: string;
    platform: string;
    reason: string;
    kind?: 'integrity_mismatch' | 'shared_platform_conflict' | 'missing_integrity_record';
    conflictPlatforms?: string[];
    expected: { fileCount?: number; size?: number; contentHash?: string };
    actual: { fileCount: number; size: number; contentHash?: string };
  }[];
  /** 历史 v1 内容身份；仅报告，实际使用时由 td link 更新。 */
  legacyIntegrityStores: {
    libName: string;
    commit: string;
    platform: string;
  }[];
  /** 未识别的完整性版本；禁止自动校验、删除或替换。 */
  unknownIntegrityStores: {
    libName: string;
    commit: string;
    platform: string;
    integrityVersion: number;
  }[];
}

interface CheckResult {
  environment: EnvironmentCheck;
  integrity: IntegrityIssue;
  space: {
    snapshotId?: string;
    totals?: StoreSpaceTotals;
    issues: SpaceIssue[];
    calibrationPlan?: SpaceCalibrationPlan;
    error?: string;
  };
  summary: {
    envErrors: number;
    envWarnings: number;
    integrityIssues: number;
    uncachedDependencies: number;
    reclaimableSize: number;
    spaceIssues: number;
  };
}

interface CheckOptions {
  fix: boolean;
  dryRun: boolean;
  json: boolean;
  force: boolean;
  integrity: boolean;
}

type CheckCollectionProgress =
  | {
      stage: 'environment' | 'integrity' | 'space';
      state: 'started' | 'completed' | 'failed';
      error?: string;
    }
  | {
      stage: 'space';
      state: 'progress';
      progress: SpaceSnapshotProgress;
    };

interface CollectOptions {
  integrity?: boolean;
  readOnly?: boolean;
  onProgress?: (progress: CheckCollectionProgress) => void;
}

function createSpaceProgressRenderer(label: string): {
  update: (progress: SpaceSnapshotProgress) => void;
  close: () => void;
} {
  let hasLiveLine = false;
  let lastReported = -1;

  const close = (): void => {
    if (hasLiveLine && process.stdout.isTTY) {
      clearLine(process.stdout, 0);
      cursorTo(process.stdout, 0);
    }
    hasLiveLine = false;
  };

  return {
    update(progress): void {
      if (progress.phase === 'completed') {
        close();
        return;
      }
      const message = progress.phase === 'measure-store'
        ? `${label}: 正在汇总 Store 总占用...`
        : `${label}: ${progress.completedCommits}/${progress.totalCommits} 个版本`;
      if (process.stdout.isTTY) {
        clearLine(process.stdout, 0);
        cursorTo(process.stdout, 0);
        process.stdout.write(message);
        hasLiveLine = true;
        return;
      }

      const interval = Math.max(1, Math.ceil(progress.totalCommits / 10));
      const shouldReport =
        progress.phase === 'measure-store' ||
        progress.completedCommits === 0 ||
        progress.completedCommits === progress.totalCommits ||
        progress.completedCommits - lastReported >= interval;
      if (shouldReport && progress.completedCommits !== lastReported) {
        info(message);
        lastReported = progress.completedCommits;
      }
    },
    close,
  };
}

function createCheckProgressRenderer(): (progress: CheckCollectionProgress) => void {
  const spaceProgress = createSpaceProgressRenderer('[3/3] 正在审计 Store 空间');
  return (progress): void => {
    if (progress.stage === 'space' && progress.state === 'progress') {
      spaceProgress.update(progress.progress);
      return;
    }
    if (progress.stage === 'space') spaceProgress.close();

    const indexes = { environment: 1, integrity: 2, space: 3 } as const;
    if (progress.state === 'started') {
      const messages = {
        environment: '正在检查运行环境...',
        integrity: '正在核对项目与依赖...',
        space: '正在审计 Store 空间...',
      } as const;
      info(`[${indexes[progress.stage]}/3] ${messages[progress.stage]}`);
    } else if (progress.state === 'completed') {
      const messages = {
        environment: '运行环境检查完成',
        integrity: '项目与依赖核对完成',
        space: 'Store 空间审计完成',
      } as const;
      info(`[${indexes[progress.stage]}/3] ${messages[progress.stage]}`);
    } else if (progress.state === 'failed') {
      const labels = {
        environment: '运行环境',
        integrity: '项目与依赖',
        space: 'Store 空间',
      } as const;
      warn(
        `[${indexes[progress.stage]}/3] ${labels[progress.stage]}检查失败: ${progress.error ?? '未知错误'}`
      );
    }
  };
}

// ============ 命令创建 ============

export function createCheckCommand(): Command {
  return new Command('check')
    .description('健康检查（环境诊断 + 数据一致性验证）')
    .option('--fix', '直接修复所有可修复问题')
    .option('--dry-run', '只显示问题，不修复')
    .option('--json', '输出 JSON 格式')
    .option('--force', '跳过确认')
    .option('--integrity', '校验 Store 文件完整性（fileCount + contentHash）')
    .action(async (options: CheckOptions) => {
      await runCheck(options);
    });
}

// ============ 主流程 ============

async function runCheck(options: CheckOptions): Promise<void> {
  if (options.json) {
    await withStdoutLogsSuppressed(() => runCheckInternal(options));
    return;
  }
  await runCheckInternal(options);
}

async function runCheckInternal(options: CheckOptions): Promise<void> {
  debug(
    `[check] 命令输入: fix=${options.fix}, dryRun=${options.dryRun}, json=${options.json}, force=${options.force}, integrity=${options.integrity}`
  );
  if (options.dryRun) {
    const cfg = await config.load({ migrate: false });
    if (cfg && config.checkConfigVersion(cfg) === 'migrate') {
      error('配置需要迁移；dry-run 不会修改配置，请先运行一次普通命令完成迁移');
      return;
    }
  }
  await prepareCheckState(options.dryRun);
  const result = await collectAllIssues({
    integrity: options.integrity,
    // 普通检查的迁移和恢复已经在全局锁内完成；扫描阶段始终保持只读。
    readOnly: true,
    onProgress: options.json ? undefined : createCheckProgressRenderer(),
  });

  // JSON 输出
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  // 渲染报告
  renderReport(result);

  const hasIntegrityIssues = result.summary.integrityIssues > 0;
  const hasReportedIssues = hasIntegrityIssues || result.summary.spaceIssues > 0;
  const hasRepairableIssues =
    integrityRepairCount(result.integrity) > 0 || hasSpaceCalibrationChoice(result.space);
  const hasEnvErrors = result.summary.envErrors > 0;

  // dry-run 模式
  if (options.dryRun) {
    if (hasRepairableIssues) {
      blank();
      hint('运行 td check --fix 修复可修复问题');
    }
    return;
  }

  // 环境错误无法修复
  if (hasEnvErrors) {
    blank();
    error('存在环境错误，请先解决环境问题');
    return;
  }

  // 无问题
  if (!hasRepairableIssues) {
    if (hasReportedIssues) {
      debug('[check] 检查结果只包含无自动修复动作的问题');
    }
    return;
  }

  // --fix 模式：直接修复
  if (options.fix) {
    await fixAllIssues(result.integrity, result.space, {
      force: options.force,
      calibrateSpace: hasSpaceCalibrationChoice(result.space),
      deleteUnregistered: false,
      verifyStoreIntegrity: options.integrity,
    });
    renderUncachedDependencyHint(result.integrity);
    return;
  }

  // 交互模式
  await interactiveCheck(result, options);
}

type StoreChangeJournalKind =
  | 'store-layout-conversion'
  | 'store-platform-layout-conversion'
  | 'store-replacement'
  | 'store-import';

interface StoreChangeJournalState {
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

interface ProjectTransactionJournalState {
  pending: Array<{
    id: string;
    projectRoot: string;
    startTime: string;
  }>;
  corrupted?: string;
}

interface InspectableStoreJournal {
  getData(): { id: string; phase: string; libName: string; commit: string };
}

async function inspectStoreChangeJournalGroup(
  kind: StoreChangeJournalKind,
  inspect: () => Promise<{
    journals: InspectableStoreJournal[];
    corruptedFiles: string[];
  }>
): Promise<StoreChangeJournalState> {
  try {
    const inspection = await inspect();
    return {
      pending: inspection.journals.map((journal) => ({ kind, ...journal.getData() })),
      corrupted: inspection.corruptedFiles.map((file) => ({
        kind,
        file,
        message: '日志内容损坏或字段无效',
      })),
    };
  } catch (err) {
    return {
      pending: [],
      corrupted: [
        {
          kind,
          file: 'journal-directory',
          message: (err as Error).message,
        },
      ],
    };
  }
}

async function inspectStoreChangeJournals(): Promise<StoreChangeJournalState> {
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
  debug(
    `[check] Store 变更日志检查完成: pending=${result.pending.length}, ` +
      `corrupted=${result.corrupted.length}, ` +
      `types=${[...new Set([...result.pending, ...result.corrupted].map((item) => item.kind))].join(',') || 'none'}`
  );
  return result;
}

/** 只读检查项目事务日志；任何损坏都保留现场并进入健康检查报告。 */
async function inspectProjectTransactionJournals(): Promise<ProjectTransactionJournalState> {
  const { Transaction } = await import('../core/transaction.js');
  try {
    const pending = (await Transaction.getPendingTransactions()).map((transaction) => ({
      id: transaction.id,
      projectRoot: transaction.projectRoot,
      startTime: transaction.startTime,
    }));
    debug(
      `[check] 项目事务日志检查完成: state=read-only, pending=${pending.length}, ` +
        `transactions=${pending.map((item) => item.id).join(',') || 'none'}, output=report`
    );
    return { pending };
  } catch (err) {
    const message = (err as Error).message;
    debug(
      `[check] 项目事务日志检查失败: state=read-only, pending=unknown, ` +
        `message=${message}, output=preserve-and-report`
    );
    return { pending: [], corrupted: message };
  }
}

/**
 * 普通健康检查先在全局锁内完成所有写入型前置动作，避免扫描期间触发迁移或恢复。
 * 损坏的 Store 变更日志保留给检查报告展示，此时只恢复独立的项目事务。
 */
async function prepareCheckState(readOnly: boolean): Promise<void> {
  if (readOnly) {
    debug('[check] dry-run 跳过写入型前置恢复');
    return;
  }

  await withGlobalLock(async () => {
    const storeChangeLogs = await inspectStoreChangeJournals();
    if (storeChangeLogs.corrupted.length > 0) {
      const { Transaction } = await import('../core/transaction.js');
      const recoveredProjects = await Transaction.recoverPendingTransactions();
      const registry = getRegistry();
      await registry.reload();
      debug(
        `[check] 前置恢复保留损坏 Store 变更日志: recoveredProjects=${recoveredProjects}, ` +
        'registryReloaded=true, ' +
        `corrupted=${storeChangeLogs.corrupted
          .map((item) => `${item.kind}:${item.file}:${item.message}`)
          .join('|')}`
      );
      return;
    }

    await config.load();
    const storeRoot = await store.getStorePath();
    const preparation = await prepareRegistryForWrite({
      command: 'check-scan-preparation',
      storeRoot,
    });
    debug(
      `[check] 写入型前置恢复完成: pendingStoreChanges=${storeChangeLogs.pending.length}, ` +
      `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
      `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
      `registryMigrated=${preparation.migration.changed}, configMigration=completed`
    );
  });
}

// ============ 数据收集 ============

async function collectAllIssues(options: CollectOptions = {}): Promise<CheckResult> {
  debug(
    `[check] 健康检查开始: integrity=${options.integrity ?? false}, readOnly=${options.readOnly ?? false}, progress=${options.onProgress ? 'enabled' : 'disabled'}`
  );
  options.onProgress?.({ stage: 'environment', state: 'started' });
  const environment = await checkEnvironment(options?.readOnly);
  options.onProgress?.({ stage: 'environment', state: 'completed' });
  options.onProgress?.({ stage: 'integrity', state: 'started' });
  const integrity = await checkIntegrity(options);
  options.onProgress?.({ stage: 'integrity', state: 'completed' });
  const space: CheckResult['space'] = { issues: [] };
  options.onProgress?.({ stage: 'space', state: 'started' });
  try {
    const registry = getRegistry();
    await registry.load();
    const storePath = await store.getStorePath();
    debug(`[space] audit 开始: store=${storePath}, source=td-check`);
    const spaceService = new SpaceService(registry, storePath);
    const snapshot = await spaceService.buildSnapshot(
      'audit',
      undefined,
      (progress) => options.onProgress?.({ stage: 'space', state: 'progress', progress })
    );
    space.snapshotId = snapshot.id;
    space.totals = snapshot.totals;
    space.issues = snapshot.issues;
    space.calibrationPlan = spaceService.buildCalibrationPlan(snapshot);
    const cleanupLogs = await CleanupJournal.inspectPending();
    for (const journal of cleanupLogs.journals) {
      const data = journal.getData();
      space.issues.push({
        kind: 'recovery-log',
        id: { libName: 'cleanup-journal', commit: data.planId },
        message: `存在待恢复清理日志，组状态: ${data.groups.map((group) => `${group.index}:${group.state}`).join(', ')}`,
      });
    }
    for (const filePath of cleanupLogs.corruptedFiles) {
      space.issues.push({
        kind: 'recovery-log',
        id: { libName: 'cleanup-journal', commit: path.basename(filePath) },
        message: `清理日志损坏，已保留原文件: ${filePath}`,
      });
    }
    try {
      const migrations = await MigrationJournal.listPending();
      for (const migration of migrations) {
        const data = migration.getData();
        space.issues.push({
          kind: 'recovery-log',
          id: { libName: 'migration-journal', commit: data.id },
          message: `存在待恢复迁移: ${data.sourcePath} -> ${data.destinationPath}，阶段 ${data.phase}`,
        });
      }
    } catch (migrationError) {
      space.issues.push({
        kind: 'recovery-log',
        id: { libName: 'migration-journal', commit: 'corrupted' },
        message: (migrationError as Error).message,
      });
    }
    const projectTransactions = await inspectProjectTransactionJournals();
    for (const pending of projectTransactions.pending) {
      space.issues.push({
        kind: 'recovery-log',
        id: { libName: 'project-transaction-journal', commit: pending.id },
        message:
          `存在待恢复项目事务: transaction=${pending.id}, ` +
          `project=${pending.projectRoot}, startedAt=${pending.startTime}`,
      });
    }
    if (projectTransactions.corrupted) {
      space.issues.push({
        kind: 'recovery-log',
        id: { libName: 'project-transaction-journal', commit: 'corrupted' },
        message: `项目事务日志损坏，已保留现场: ${projectTransactions.corrupted}`,
      });
    }
    const storeChangeLogs = await inspectStoreChangeJournals();
    for (const pending of storeChangeLogs.pending) {
      space.issues.push({
        kind: 'recovery-log',
        id: { libName: pending.libName, commit: pending.commit },
        message:
          `存在待恢复 Store 变更: type=${pending.kind}, ` +
          `transaction=${pending.id}, phase=${pending.phase}`,
      });
    }
    for (const corrupted of storeChangeLogs.corrupted) {
      space.issues.push({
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
    debug(
      `[space] audit 完成: snapshot=${snapshot.id}, physical=${snapshot.totals.physical.bytes}, registered=${snapshot.totals.registered.bytes}, difference=${snapshot.totals.differenceBytes}, issues=${space.issues.length}, pendingCleanupLogs=${cleanupLogs.journals.length}, corruptedCleanupLogs=${cleanupLogs.corruptedFiles.length}, pendingProjectTransactions=${projectTransactions.pending.length}, corruptedProjectTransactions=${projectTransactions.corrupted ? 1 : 0}, pendingStoreChangeLogs=${storeChangeLogs.pending.length}, corruptedStoreChangeLogs=${storeChangeLogs.corrupted.length}`
    );
    options.onProgress?.({ stage: 'space', state: 'completed' });
  } catch (err) {
    space.error = (err as Error).message;
    debug(`[space] audit 失败: error=${space.error}`);
    options.onProgress?.({ stage: 'space', state: 'failed', error: space.error });
  }

  // 计算汇总
  // 错误：检查项失败（ok === false），排除仅作为警告的项
  // 警告：目前只有 disk 有 warn 字段（空间 < 5GB 但不影响功能）
  const envErrors = [
    environment.codepac,
    environment.config,
    environment.store,
    environment.disk,
  ].filter((c) => !c.ok).length;
  const envWarnings = environment.disk.warn ? 1 : 0;

  const integrityIssues =
    integrity.invalidProjects.length +
    integrity.danglingLinks.length +
    integrity.orphanLibraries.length +
    integrity.staleReferences.length +
    integrity.corruptedStores.length +
    integrity.unknownIntegrityStores.length;

  const reclaimableSize = space.totals?.reclaimable.bytes
    ?? integrity.orphanLibraries.reduce((sum, lib) => sum + lib.size, 0);

  const result = {
    environment,
    integrity,
    space,
    summary: {
      envErrors,
      envWarnings,
      integrityIssues,
      uncachedDependencies: integrity.missingLibraries.length,
      reclaimableSize,
      spaceIssues: space.issues.length,
    },
  };
  debug(
    `[check] 健康检查完成: envErrors=${envErrors}, envWarnings=${envWarnings}, integrityIssues=${integrityIssues}, uncachedDependencies=${integrity.missingLibraries.length}, spaceIssues=${space.issues.length}, spaceSnapshot=${space.snapshotId ?? 'none'}, spaceError=${space.error ?? 'none'}`
  );
  return result;
}

async function checkEnvironment(readOnly = false): Promise<EnvironmentCheck> {
  const codepacEnvironment = await checkCodepacEnvironment();
  const result: EnvironmentCheck = {
    codepac: { ok: false, message: '', details: codepacEnvironment },
    config: { ok: false, message: '' },
    store: { ok: false, path: '', message: '' },
    disk: { ok: false, free: 0, warn: false, message: '' },
  };

  debug(
    `[check] 环境检测开始: cwd=${process.cwd()}, codepac=${codepacEnvironment.codepacCommand.ok}, git=${codepacEnvironment.git.ok}, gitLfs=${codepacEnvironment.gitLfs.ok}, version=${codepacEnvironment.codepacVersion.ok}`
  );

  // 1. codepac / Git / Git LFS
  result.codepac = {
    ok: codepacEnvironment.ok,
    message: formatCodepacEnvironmentMessage(codepacEnvironment),
    details: codepacEnvironment,
  };

  // 2. 配置
  const cfg = await config.load({ migrate: !readOnly });
  result.config = {
    ok: !!cfg,
    message: cfg ? '已初始化' : '未初始化，运行 td init',
  };

  // 3. Store 目录
  if (cfg?.storePath) {
    try {
      await fs.access(cfg.storePath);
      result.store = {
        ok: true,
        path: cfg.storePath,
        message: cfg.storePath,
      };
    } catch {
      result.store = {
        ok: false,
        path: cfg.storePath,
        message: '目录不存在或无权限',
      };
    }
  } else {
    result.store = {
      ok: false,
      path: '',
      message: '未配置',
    };
  }

  // 4. 磁盘空间
  const disks = await getDiskInfo();
  const storeDisk = disks.find((d) => cfg?.storePath?.startsWith(d.path));
  const targetDisk = storeDisk || disks.find((d) => d.isSystem) || disks[0];

  if (targetDisk) {
    const lowSpace = targetDisk.free < 5 * 1024 * 1024 * 1024;
    result.disk = {
      ok: true,
      free: targetDisk.free,
      warn: lowSpace,
      message: `${formatSize(targetDisk.free)} 可用${lowSpace ? ' (建议 > 5GB)' : ''}`,
    };
  } else {
    result.disk = {
      ok: false,
      free: 0,
      warn: false,
      message: '无法获取磁盘信息',
    };
  }

  debug(
    `[check] 环境检测完成: codepacOk=${result.codepac.ok}, configOk=${result.config.ok}, storeOk=${result.store.ok}, diskOk=${result.disk.ok}, diskWarn=${result.disk.warn}`
  );

  return result;
}

async function checkIntegrity(options?: { integrity?: boolean; readOnly?: boolean }): Promise<IntegrityIssue> {
  const result: IntegrityIssue = {
    invalidProjects: [],
    danglingLinks: [],
    orphanLibraries: [],
    missingLibraries: [],
    staleReferences: [],
    corruptedStores: [],
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };

  // 尝试加载 registry
  let registry;
  let storePath: string;
  try {
    registry = getRegistry();
    await registry.load();
    storePath = await store.getStorePath();
  } catch (err) {
    // 未初始化，跳过完整性检查
    debug(`[check] Registry 加载失败，跳过完整性检查: ${(err as Error).message}`);
    return result;
  }

  const projects = registry.listProjects();
  const staleProjectHashes = new Set(await registry.findStaleProjects());
  const stores = registry.listStores();
  const unknownIntegrityCommits = getUnknownIntegrityCommitKeys(stores);
  for (const entry of stores) {
    if (!hasUnknownIntegrityVersion(entry)) continue;
    result.unknownIntegrityStores.push({
      libName: entry.libName,
      commit: entry.commit,
      platform: entry.platform,
      integrityVersion: entry.integrityVersion,
    });
    unknownIntegrityCommits.add(commitKey(entry.libName, entry.commit));
    warn(
      `[check-integrity] 未知完整性版本: lib=${entry.libName}, commit=${entry.commit}, ` +
      `platform=${entry.platform}, integrityVersion=${entry.integrityVersion}, ` +
      'action=protect-entire-commit'
    );
  }
  debug(
    `[check] 数据一致性检查开始: store=${storePath}, projects=${projects.length}, ` +
    `stores=${stores.length}, unknownIntegrityStores=${result.unknownIntegrityStores.length}, ` +
    `integrity=${options?.integrity ?? false}, readOnly=${options?.readOnly ?? false}`
  );

  // 1. 检查项目和链接
  for (const project of projects) {
    const projectHash = registry.hashPath(project.path);

    // 只有目录明确不存在时才允许列为无效项目；访问异常保留项目及其引用。
    if (staleProjectHashes.has(projectHash)) {
      result.invalidProjects.push({ hash: projectHash, path: project.path });
      continue;
    }

    // 检查依赖链接
    for (const dep of project.dependencies) {
      const linkPath = path.join(project.path, dep.linkedPath);
      const verifyPlatform = dep.platform ?? project.platforms?.[0];

      // 如果无法确定平台，跳过此依赖的完整性检查（数据不完整）
      if (!verifyPlatform) {
        continue;
      }

      const libraryKey = registry.getLibraryKey(dep.libName, dep.commit);
      const library = registry.getLibrary(libraryKey);
      const hasGeneralStoreEntry = registry
        .getLibraryStoreKeys(dep.libName, dep.commit)
        .some((storeKey) => registry.getStore(storeKey)?.platform === GENERAL_PLATFORM);
      const isGeneral =
        library?.isGeneral === true ||
        library?.platforms.includes(GENERAL_PLATFORM) === true ||
        hasGeneralStoreEntry;
      const cachePlatform = isGeneral ? GENERAL_PLATFORM : verifyPlatform;
      const cacheExists = await store.exists(dep.libName, dep.commit, cachePlatform);
      if (!cacheExists) {
        result.missingLibraries.push({
          libName: dep.libName,
          commit: dep.commit,
          project: project.path,
        });
        debug(
          `[check] 本地依赖缓存缺失: project=${project.path}, lib=${dep.libName}, commit=${dep.commit}, platform=${cachePlatform}, link=${linkPath}`
        );
        continue;
      }

      try {
        const stat = await fs.lstat(linkPath);
        if (stat.isSymbolicLink()) {
          const actualTarget = await fs.readlink(linkPath);
          const resolvedTarget = path.resolve(path.dirname(linkPath), actualTarget);

          try {
            await fs.access(resolvedTarget);
          } catch (err) {
            if (isPathMissingError(err)) {
              result.danglingLinks.push({
                path: linkPath,
                projectHash,
                dep: {
                  libName: dep.libName,
                  commit: dep.commit,
                  platform: dep.platform,
                  linkedPath: dep.linkedPath,
                  ...(dep.scope ? { scope: dep.scope } : {}),
                },
              });
            } else {
              warn(
                `[check] 链接目标状态无法确认，保留链接和引用: project=${projectHash}, link=${linkPath}, target=${resolvedTarget}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
              );
            }
          }
        }
      } catch (err) {
        // Store 缓存存在但项目链接缺失，后续引用检查会报告失效引用。
        if (!isPathMissingError(err)) {
          warn(
            `[check] 项目链接状态无法确认，保留项目和引用: project=${projectHash}, link=${linkPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, message=${(err as Error).message}`
          );
        }
      }
    }
  }

  // 2. 检查孤立库
  try {
    const storeEntries = await fs.readdir(storePath);

    for (const libName of storeEntries) {
      const libPath = path.join(storePath, libName);
      const stat = await fs.stat(libPath);

      if (!stat.isDirectory()) continue;

      const commits = await fs.readdir(libPath);
      for (const commit of commits) {
        const commitPath = path.join(libPath, commit);
        const commitStat = await fs.stat(commitPath);

        if (!commitStat.isDirectory()) continue;

        const libKey = registry.getLibraryKey(libName, commit);
        const libInfo = registry.getLibrary(libKey);

        if (unknownIntegrityCommits.has(commitKey(libName, commit))) {
          warn(
            `[check] Store 自动处理已停止: lib=${libName}, commit=${commit}, ` +
            'reason=unknown-integrity-version, action=protect-entire-commit'
          );
          continue;
        }

        if (!libInfo) {
          const size = await getDirSizeRecursive(commitPath);
          result.orphanLibraries.push({ libName, commit, size, path: commitPath });
          continue;
        }

        const sharedConflict = await detectSharedPlatformConflict(commitPath);
        if (sharedConflict) {
          result.corruptedStores.push({
            libName,
            commit,
            platform: '_shared',
            kind: 'shared_platform_conflict',
            reason: `_shared 包含平台目录: ${sharedConflict.join(', ')}`,
            conflictPlatforms: sharedConflict,
            expected: {},
            actual: { fileCount: sharedConflict.length, size: 0 },
          });
        }
      }
    }
  } catch (err) {
    // Store 目录不存在或无法访问
    const e = err as NodeJS.ErrnoException;
    if (e.code !== 'ENOENT') {
      debug(`[check] 扫描 Store 目录失败: ${e.message}`);
    }
  }

  // 3. 检查失效引用
  const libraries = registry.listLibraries();

  for (const lib of libraries) {
    const libKey = registry.getLibraryKey(lib.libName, lib.commit);

    for (const projectHash of lib.referencedBy) {
      const project = registry.getProject(projectHash);
      if (!project) {
        result.staleReferences.push({
          libKey,
          projectHash,
          projectPath: '(项目已删除)',
        });
        continue;
      }

      // 检查是否有有效链接
      let hasValidLink = false;
      const libStorePath = path.join(storePath, lib.libName, lib.commit);
      const isGeneral =
        lib.isGeneral === true ||
        lib.platforms.includes(GENERAL_PLATFORM) ||
        registry
          .getLibraryStoreKeys(lib.libName, lib.commit)
          .some((storeKey) => registry.getStore(storeKey)?.platform === GENERAL_PLATFORM);

      for (const dep of project.dependencies) {
        if (dep.libName === lib.libName && dep.commit === lib.commit) {
          const linkPath = path.join(project.path, dep.linkedPath);
          try {
            const stat = await fs.lstat(linkPath);
            if (stat.isSymbolicLink()) {
              const target = await fs.readlink(linkPath);
              const resolvedTarget = path.resolve(path.dirname(linkPath), target);
              if (resolvedTarget.startsWith(libStorePath)) {
                hasValidLink = true;
                break;
              }
            } else if (stat.isDirectory()) {
              if (
                isGeneral &&
                (await isMaterializedStoreDirectory(
                  linkPath,
                  path.join(libStorePath, '_shared')
                ))
              ) {
                hasValidLink = true;
                break;
              }
              // 多平台模式
              const entries = await fs.readdir(linkPath, { withFileTypes: true });
              for (const entry of entries) {
                if (entry.isSymbolicLink()) {
                  const subLinkPath = path.join(linkPath, entry.name);
                  const subTarget = await fs.readlink(subLinkPath);
                  const resolvedSubTarget = path.resolve(linkPath, subTarget);
                  if (resolvedSubTarget.startsWith(libStorePath)) {
                    hasValidLink = true;
                    break;
                  }
                }
              }
              if (hasValidLink) break;
            }
          } catch (err) {
            // 检查子链接时出错，记录但继续
            debug(`[check] 检查子链接失败: ${(err as Error).message}`);
          }
        }
      }

      if (!hasValidLink) {
        result.staleReferences.push({
          libKey,
          projectHash,
          projectPath: project.path,
        });
      }
    }
  }

  // 4. --integrity 模式：校验 StoreEntry 文件完整性
  if (options?.integrity) {
    for (const entry of stores) {
      if (unknownIntegrityCommits.has(commitKey(entry.libName, entry.commit))) {
        continue;
      }
      const integrityVersion = entry.integrityVersion ?? 1;
      const integrityState = classifyIntegrityVersion(entry.integrityVersion);
      if (integrityState === 'legacy') {
        result.legacyIntegrityStores.push({
          libName: entry.libName,
          commit: entry.commit,
          platform: entry.platform,
        });
        debug(
          `[check-integrity] 历史记录识别: lib=${entry.libName}, commit=${entry.commit}, ` +
          `platform=${entry.platform}, integrityVersion=1, action=upgrade-on-use`
        );
        continue;
      }
      if (integrityState === 'unknown') {
        continue;
      }
      if (entry.fileCount != null && entry.nodeCount != null && entry.contentHash) {
        // 有 fileCount 的做 fullVerify
        const expectedData = {
          size: entry.size,
          fileCount: entry.fileCount,
          nodeCount: entry.nodeCount,
          contentHash: entry.contentHash,
          integrityVersion,
        };
        const verifyResult = await store.fullVerify(entry.libName, entry.commit, entry.platform, expectedData);
        if (!verifyResult.valid) {
          result.corruptedStores.push({
            libName: entry.libName,
            commit: entry.commit,
            platform: entry.platform,
            reason: verifyResult.reason || 'unknown',
            expected: expectedData,
            actual: verifyResult.actual ?? { fileCount: 0, size: 0 },
          });
        }
      } else {
        result.corruptedStores.push({
          libName: entry.libName,
          commit: entry.commit,
          platform: entry.platform,
          kind: 'missing_integrity_record',
          reason: 'incomplete integrity v2 record',
          expected: { size: entry.size },
          actual: { fileCount: 0, size: 0 },
        });
      }
    }
  }

  debug(
    `[check] 数据一致性检查完成: invalidProjects=${result.invalidProjects.length}, danglingLinks=${result.danglingLinks.length}, orphanLibraries=${result.orphanLibraries.length}, uncachedDependencies=${result.missingLibraries.length}, staleReferences=${result.staleReferences.length}, corruptedStores=${result.corruptedStores.length}, legacyIntegrityStores=${result.legacyIntegrityStores.length}, unknownIntegrityStores=${result.unknownIntegrityStores.length}`
  );
  return result;
}

// ============ 报告渲染 ============

function renderReport(result: CheckResult): void {
  title('TanmiDock 健康检查');
  blank();

  // 环境状态
  info('环境状态');
  separator();

  const env = result.environment;
  renderCheck('codepac', env.codepac.ok, env.codepac.message, false);
  renderCodepacEnvironmentDetails(env.codepac.details);
  renderCheck('配置文件', env.config.ok, env.config.message, false);
  renderCheck('Store 目录', env.store.ok, env.store.message, false);
  renderCheck('磁盘空间', env.disk.ok, env.disk.message, env.disk.warn);

  blank();

  // 数据一致性
  info('数据一致性');
  separator();

  const integ = result.integrity;
  renderCheck(
    '项目记录',
    integ.invalidProjects.length === 0,
    integ.invalidProjects.length === 0
      ? '完整'
      : `${integ.invalidProjects.length} 个无效项目`,
    false
  );

  renderCheck(
    '符号链接',
    integ.danglingLinks.length === 0,
    integ.danglingLinks.length === 0
      ? '完整'
      : `${integ.danglingLinks.length} 个悬挂链接`,
    false
  );
  renderCheck(
    '孤立库',
    integ.orphanLibraries.length === 0,
    integ.orphanLibraries.length === 0
      ? '无'
      : `${integ.orphanLibraries.length} 个未登记 (${formatSize(result.summary.reclaimableSize)})`,
    false
  );
  renderCheck(
    '本地未缓存依赖',
    integ.missingLibraries.length === 0,
    integ.missingLibraries.length === 0
      ? '无'
      : `${integ.missingLibraries.length} 项（项目需要时可运行 td link）`,
    integ.missingLibraries.length > 0
  );
  renderCheck(
    '引用关系',
    integ.staleReferences.length === 0,
    integ.staleReferences.length === 0
      ? '一致'
      : `${integ.staleReferences.length} 个失效引用`,
    false
  );
  renderCheck(
    'Store 完整性',
    integ.corruptedStores.length === 0,
    integ.corruptedStores.length === 0
      ? '完整'
      : `${integ.corruptedStores.length} 个损坏的 Store 条目`,
    false
  );
  if (integ.legacyIntegrityStores.length > 0) {
    renderCheck(
      '历史完整性记录',
      true,
      `${integ.legacyIntegrityStores.length} 个，使用时更新`,
      true
    );
  }
  if (integ.unknownIntegrityStores.length > 0) {
    renderCheck(
      '未知完整性版本',
      false,
      `${integ.unknownIntegrityStores.length} 个，需升级客户端或人工核查`,
      false
    );
  }

  blank();
  info('空间一致性');
  separator();
  if (result.space.error) {
    renderCheck('空间审计', false, result.space.error, false);
  } else if (result.space.totals) {
    const totals = result.space.totals;
    const onlyUnregistered =
      result.space.issues.length > 0 &&
      result.space.issues.every((issue) => issue.kind === 'unregistered');
    renderCheck(
      '空间审计',
      result.space.issues.length === 0,
      result.space.issues.length === 0
        ? `实际占用 ${formatSize(totals.physical.bytes)}，登记容量一致`
        : onlyUnregistered
          ? `${result.space.issues.length} 个未登记平台待处理，实际 ${formatSize(totals.physical.bytes)}，登记 ${formatSize(totals.registered.bytes)}`
          : `${result.space.issues.length} 个差异，实际 ${formatSize(totals.physical.bytes)}，登记 ${formatSize(totals.registered.bytes)}`,
      onlyUnregistered
    );
    for (const issue of result.space.issues.slice(0, 20)) {
      debug(
        `[space] audit 差异: kind=${issue.kind}, lib=${issue.id.libName}, commit=${issue.id.commit}, platform=${issue.platform ?? 'all'}, registered=${issue.registeredBytes ?? 'unknown'}, measured=${issue.measuredBytes ?? 'unknown'}, message=${issue.message}`
      );
    }
    if (result.space.issues.length > 20) {
      debug(`[space] audit 差异省略: remaining=${result.space.issues.length - 20}`);
    }
  }

  blank();
  separator();

  // 汇总
  const {
    envErrors,
    envWarnings,
    integrityIssues,
    uncachedDependencies,
    reclaimableSize,
    spaceIssues,
  } = result.summary;

  if (
    envErrors === 0 &&
    envWarnings === 0 &&
    integrityIssues === 0 &&
    uncachedDependencies === 0 &&
    spaceIssues === 0
  ) {
    success('系统健康，无问题');
  } else {
    const parts: string[] = [];
    if (envErrors > 0) parts.push(`${envErrors} 个环境错误`);
    if (envWarnings > 0) parts.push(`${envWarnings} 个警告`);
    if (integrityIssues > 0) parts.push(`${integrityIssues} 个数据问题`);
    if (uncachedDependencies > 0) parts.push(`${uncachedDependencies} 项本地未缓存依赖`);
    if (spaceIssues > 0) parts.push(`${spaceIssues} 个空间差异`);
    if (reclaimableSize > 0) parts.push(`可回收 ${formatSize(reclaimableSize)}`);

    warn(`发现问题: ${parts.join(', ')}`);
  }
}

function formatCodepacEnvironmentMessage(environment: CodepacEnvironmentCheck): string {
  if (environment.ok) {
    return environment.codepacVersion.version || 'CodePac、Git、Git LFS 可用';
  }

  const failures: string[] = [];
  if (!environment.codepacCommand.ok) {
    failures.push('CodePac 命令缺失');
  }
  if (!environment.git.ok) {
    failures.push(environment.git.version
      ? `Git 版本不足(${environment.git.version} < ${environment.git.minimumVersion})`
      : 'Git 不可用');
  }
  if (!environment.gitLfs.ok) {
    failures.push('Git LFS 不可用');
  }
  if (environment.codepacCommand.ok && !environment.codepacVersion.ok) {
    failures.push('codepac --version 执行失败');
  }

  return failures.join('；') || 'CodePac 环境不可用';
}

function renderCodepacEnvironmentDetails(environment: CodepacEnvironmentCheck): void {
  debug(
    `[check] CodePac 环境详情: commandOk=${environment.codepacCommand.ok}, gitVersion=${environment.git.version ?? 'unknown'}, gitOk=${environment.git.ok}, gitLfsOk=${environment.gitLfs.ok}, versionOk=${environment.codepacVersion.ok}`
  );

  if (environment.ok) {
    return;
  }

  if (!environment.codepacCommand.ok) {
    warn(`  - CodePac 命令: ${environment.codepacCommand.message}`);
  }
  if (!environment.git.ok) {
    warn(`  - Git: ${environment.git.message}`);
  }
  if (!environment.gitLfs.ok) {
    warn(`  - Git LFS: ${environment.gitLfs.message}`);
  }
  if (environment.codepacCommand.ok && !environment.codepacVersion.ok) {
    warn(`  - CodePac 版本命令: ${environment.codepacVersion.message}`);
    if (environment.codepacVersion.error) {
      debug(`[check] codepac --version 错误: ${environment.codepacVersion.error}`);
    }
  }
}

function renderCheck(
  name: string,
  ok: boolean,
  message: string,
  isWarning: boolean
): void {
  if (ok && !isWarning) {
    success(`[✓] ${name.padEnd(10)} ${message}`);
  } else if (isWarning) {
    warn(`[!] ${name.padEnd(10)} ${message}`);
  } else {
    error(`[✗] ${name.padEnd(10)} ${message}`);
  }
}

// ============ 交互式修复 ============

function hasSpaceCalibrationChoice(space: CheckResult['space']): boolean {
  const plan = space.calibrationPlan;
  const hasReferenceMismatch = space.issues.some(
    (issue) => issue.kind === 'reference-mismatch'
  );
  return Boolean(
    hasReferenceMismatch ||
      (plan && (plan.actions.length > 0 || plan.unregistered.deletableCount > 0))
  );
}

type UnregisteredAction = 'keep' | 'delete-unreferenced';

async function chooseUnregisteredAction(
  space: CheckResult['space'],
  calibrateSpace: boolean,
  source: 'fix-all' | 'selective'
): Promise<UnregisteredAction | null> {
  const plan = space.calibrationPlan;
  if (
    !calibrateSpace ||
    !plan ||
    plan.unregistered.totalCount === 0 ||
    plan.unregistered.deletableCount === 0
  ) {
    return 'keep';
  }

  blank();
  const action = await selectWithCancel({
    message: '未登记平台如何处理?',
    choices: [
      {
        name: '暂不处理',
        value: 'keep' as const,
        description: `保留全部 ${plan.unregistered.totalCount} 项内容`,
      },
      {
        name: '删除无项目引用的内容',
        value: 'delete-unreferenced' as const,
        description: `删除 ${plan.unregistered.deletableCount} 项，保留 ${plan.unregistered.protectedCount} 项`,
      },
    ],
  });
  if (action === PROMPT_CANCELLED) {
    info('已取消');
    debug(`[check] 未登记平台处理取消: source=${source}`);
    return null;
  }
  debug(
    `[check] 未登记平台处理选择: source=${source}, action=${action}, ` +
    `total=${plan.unregistered.totalCount}, deletable=${plan.unregistered.deletableCount}, ` +
    `protected=${plan.unregistered.protectedCount}`
  );
  return action;
}

function renderUncachedDependencyHint(issues: IntegrityIssue): void {
  if (issues.missingLibraries.length === 0) return;
  blank();
  hint(
    `${issues.missingLibraries.length} 项本地未缓存依赖已保留；项目需要这些依赖时可运行 td link`
  );
}

async function interactiveCheck(result: CheckResult, options: CheckOptions): Promise<void> {
  while (true) {
    blank();
    const action = await selectWithCancel({
      message: '选择操作',
      choices: [
        { name: '修复所有可修复问题', value: 'fix-all' as const },
        { name: '选择性修复', value: 'select' as const },
        { name: '查看详情', value: 'detail' as const },
        { name: colorize('← 退出', 'dim'), value: 'exit' as const },
      ],
    });

    if (action === PROMPT_CANCELLED) {
      info('已取消');
      return;
    }
    debug(`[check] 交互操作: action=${action}`);

    if (action === 'detail') {
      showDetails(result);
      continue;
    }
    if (action === 'exit') return;
    if (action === 'select') {
      await selectiveFix(result, options);
      return;
    }

    const calibrateSpace = hasSpaceCalibrationChoice(result.space);
    const unregisteredAction = await chooseUnregisteredAction(
      result.space,
      calibrateSpace,
      'fix-all'
    );
    if (unregisteredAction == null) return;

    await fixAllIssues(result.integrity, result.space, {
      force: true,
      calibrateSpace,
      deleteUnregistered: unregisteredAction === 'delete-unreferenced',
      verifyStoreIntegrity: options.integrity,
    });
    renderUncachedDependencyHint(result.integrity);
    return;
  }
}

async function selectiveFix(
  result: CheckResult,
  options: CheckOptions
): Promise<void> {
  const issues = result.integrity;
  // 构建选项
  const choices: { name: string; value: string; checked: boolean }[] = [];

  if (issues.invalidProjects.length > 0) {
    choices.push({
      name: `清理 ${issues.invalidProjects.length} 个无效项目记录`,
      value: 'invalidProjects',
      checked: true,
    });
  }

  if (issues.danglingLinks.length > 0) {
    choices.push({
      name: `移除 ${issues.danglingLinks.length} 个悬挂链接`,
      value: 'danglingLinks',
      checked: true,
    });
  }

  if (issues.orphanLibraries.length > 0) {
    const size = formatSize(
      issues.orphanLibraries.reduce((sum, lib) => sum + lib.size, 0)
    );
    choices.push({
      name: `处理 ${issues.orphanLibraries.length} 个孤立库 (${size})`,
      value: 'orphanLibraries',
      checked: true,
    });
  }

  if (issues.staleReferences.length > 0) {
    choices.push({
      name: `移除 ${issues.staleReferences.length} 个失效引用`,
      value: 'staleReferences',
      checked: true,
    });
  }

  if (issues.corruptedStores.length > 0) {
    choices.push({
      name: `清除 ${issues.corruptedStores.length} 个损坏的 Store 条目`,
      value: 'corruptedStores',
      checked: true,
    });
  }

  if (issues.legacyIntegrityStores.length > 0) {
    info(`历史完整性记录 (${issues.legacyIntegrityStores.length}，使用时更新):`);
    for (const item of issues.legacyIntegrityStores) {
      hint(`  - ${item.libName}/${item.commit.slice(0, 7)}/${item.platform}`);
    }
    blank();
  }

  if (issues.unknownIntegrityStores.length > 0) {
    info(`未知完整性版本 (${issues.unknownIntegrityStores.length}，已停止自动处理):`);
    for (const item of issues.unknownIntegrityStores) {
      hint(
        `  - ${item.libName}/${item.commit.slice(0, 7)}/${item.platform}: v${item.integrityVersion}`
      );
    }
    blank();
  }

  if (hasSpaceCalibrationChoice(result.space)) {
    choices.push({
      name: `校准 ${result.space.issues.length} 个空间差异`,
      value: 'spaceCalibration',
      checked: true,
    });
  }

  if (choices.length === 0) {
    success('没有可修复的问题');
    return;
  }

  blank();
  const selected = await checkboxWithCancel({
    message: '选择要修复的问题:',
    choices,
  });

  // ESC 取消
  if (selected === PROMPT_CANCELLED) {
    info('已取消');
    return;
  }

  if (selected.length === 0) {
    info('未选择任何问题');
    return;
  }

  // 筛选要修复的问题
  const toFix: IntegrityIssue = {
    invalidProjects: selected.includes('invalidProjects')
      ? issues.invalidProjects
      : [],
    danglingLinks: selected.includes('danglingLinks') ? issues.danglingLinks : [],
    orphanLibraries: selected.includes('orphanLibraries')
      ? issues.orphanLibraries
      : [],
    // 本地未缓存依赖是用户允许的缓存状态，修复流程不下载也不移除依赖记录。
    missingLibraries: [],
    staleReferences: selected.includes('staleReferences')
      ? issues.staleReferences
      : [],
    corruptedStores: selected.includes('corruptedStores')
      ? issues.corruptedStores
      : [],
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };

  const calibrateSpace = selected.includes('spaceCalibration');
  const unregisteredAction = await chooseUnregisteredAction(
    result.space,
    calibrateSpace,
    'selective'
  );
  if (unregisteredAction == null) return;
  const deleteUnregistered = unregisteredAction === 'delete-unreferenced';

  debug(
    `[check] 选择性修复输入: selected=${selected.join(',')}, calibrateSpace=${calibrateSpace}, unregisteredAction=${deleteUnregistered ? 'delete-unreferenced' : 'keep'}`
  );
  await fixAllIssues(toFix, result.space, {
    force: options.force,
    calibrateSpace,
    deleteUnregistered,
    verifyStoreIntegrity: options.integrity,
  });
  renderUncachedDependencyHint(issues);
}

function formatSignedSize(bytes: number): string {
  const sign = bytes > 0 ? '+' : bytes < 0 ? '-' : '';
  return `${sign}${formatSize(Math.abs(bytes))}`;
}

function showSpaceDetails(space: CheckResult['space']): void {
  if (space.error) {
    info('空间审计:');
    warn(`  ${space.error}`);
    blank();
    return;
  }
  const plan = space.calibrationPlan;
  if (!plan || space.issues.length === 0) return;

  info(`空间差异 (${space.issues.length}):`);
  info(`  登记容量变化  ${plan.summary.changedCount} 项，合计 ${formatSignedSize(plan.summary.changedDifferenceBytes)}`);
  info(`  缺失登记      ${plan.summary.missingCount} 项，登记容量 ${formatSize(plan.summary.missingRegisteredBytes)}`);
  info(`  重复共享登记  ${plan.summary.duplicateSharedCount} 项`);
  info(`  未登记平台    ${plan.unregistered.totalCount} 项，合计 ${formatSize(plan.unregistered.totalBytes)}`);
  if (plan.unregistered.protectedCount > 0) {
    info(`  引用保护        ${plan.unregistered.protectedCount} 项`);
  }
  if (plan.protectedIntegrity.length > 0) {
    warn(`  版本保护        ${plan.protectedIntegrity.length} 个库版本使用未知完整性版本`);
  }
  const otherIssues = space.issues.filter((issue) =>
    !['changed', 'missing', 'duplicate-record', 'unregistered'].includes(issue.kind)
  );
  if (otherIssues.length > 0) info(`  其他空间异常  ${otherIssues.length} 项`);
  if (plan.summary.ignoredArtifactCount > 0) {
    info(`  系统文件        ${plan.summary.ignoredArtifactCount} 项，将忽略并保留`);
  }
  blank();
}

function showDetails(result: CheckResult): void {
  const issues = result.integrity;
  blank();
  title('问题详情');
  blank();

  if (issues.invalidProjects.length > 0) {
    info(`无效项目 (${issues.invalidProjects.length}):`);
    for (const p of issues.invalidProjects) {
      hint(`  - ${p.path}`);
    }
    blank();
  }

  if (issues.danglingLinks.length > 0) {
    info(`悬挂链接 (${issues.danglingLinks.length}):`);
    for (const link of issues.danglingLinks) {
      hint(`  - ${link.path}`);
    }
    blank();
  }

  if (issues.orphanLibraries.length > 0) {
    info(`孤立库 (${issues.orphanLibraries.length}):`);
    for (const lib of issues.orphanLibraries) {
      hint(`  - ${lib.libName}/${lib.commit.slice(0, 7)} (${formatSize(lib.size)})`);
    }
    blank();
  }

  if (issues.missingLibraries.length > 0) {
    info(`本地未缓存依赖 (${issues.missingLibraries.length}):`);
    for (const lib of issues.missingLibraries) {
      hint(`  - ${lib.libName}/${lib.commit.slice(0, 7)} (引用自 ${lib.project})`);
    }
    blank();
  }

  if (issues.staleReferences.length > 0) {
    info(`失效引用 (${issues.staleReferences.length}):`);
    for (const ref of issues.staleReferences) {
      hint(`  - ${ref.libKey} <- ${ref.projectPath}`);
    }
    blank();
  }

  if (issues.corruptedStores.length > 0) {
    info(`损坏的 Store 条目 (${issues.corruptedStores.length}):`);
    for (const item of issues.corruptedStores) {
      hint(`  - ${item.libName}/${item.commit.slice(0, 7)}/${item.platform}: ${item.reason}`);
      if (item.kind === 'shared_platform_conflict') {
        hint(`    冲突平台: ${item.conflictPlatforms?.join(', ') ?? '未知'}`);
      } else {
        hint(`    期望: fileCount=${item.expected.fileCount ?? '?'}, size=${item.expected.size ?? '?'}, hash=${item.expected.contentHash?.slice(0, 8) ?? '?'}`);
        hint(`    实际: fileCount=${item.actual.fileCount}, size=${item.actual.size}, hash=${item.actual.contentHash?.slice(0, 8) ?? '?'}`);
      }
    }
    blank();
  }

  showSpaceDetails(result.space);
}

// ============ 修复执行 ============

interface FixOptions {
  force: boolean;
  calibrateSpace: boolean;
  deleteUnregistered: boolean;
  verifyStoreIntegrity: boolean;
}

function integrityRepairCount(issues: IntegrityIssue): number {
  return (
    issues.invalidProjects.length +
    issues.danglingLinks.length +
    issues.orphanLibraries.length +
    issues.staleReferences.length +
    issues.corruptedStores.length
  );
}

function retainCurrentIssues<T>(
  selected: T[],
  current: T[],
  keyOf: (issue: T) => string
): T[] {
  const selectedKeys = new Set(selected.map(keyOf));
  return current.filter((issue) => selectedKeys.has(keyOf(issue)));
}

/**
 * 只保留用户确认过且在取得全局锁后仍然存在的问题。
 * 新出现的问题不会被本次修复附带处理。
 */
async function revalidateIntegritySelection(
  selected: IntegrityIssue,
  verifyStoreIntegrity: boolean
): Promise<IntegrityIssue> {
  const current = await checkIntegrity({ integrity: verifyStoreIntegrity });
  const revalidated: IntegrityIssue = {
    invalidProjects: retainCurrentIssues(
      selected.invalidProjects,
      current.invalidProjects,
      (issue) => JSON.stringify([issue.hash, issue.path])
    ),
    danglingLinks: retainCurrentIssues(
      selected.danglingLinks,
      current.danglingLinks,
      (issue) => JSON.stringify([
        issue.path,
        issue.projectHash,
        issue.dep.libName,
        issue.dep.commit,
        issue.dep.platform,
        issue.dep.linkedPath,
        issue.dep.scope ?? '',
      ])
    ),
    orphanLibraries: retainCurrentIssues(
      selected.orphanLibraries,
      current.orphanLibraries,
      (issue) => JSON.stringify([issue.libName, issue.commit, issue.path])
    ),
    missingLibraries: [],
    staleReferences: retainCurrentIssues(
      selected.staleReferences,
      current.staleReferences,
      (issue) => JSON.stringify([issue.libKey, issue.projectHash])
    ),
    corruptedStores: retainCurrentIssues(
      selected.corruptedStores,
      current.corruptedStores,
      (issue) => JSON.stringify([issue.libName, issue.commit, issue.platform, issue.kind ?? 'integrity'])
    ),
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };
  debug(
    `[check] 锁内重新检查完成: selected=${integrityRepairCount(selected)}, retained=${integrityRepairCount(revalidated)}, currentUncachedDependencies=${current.missingLibraries.length}, invalidProjects=${revalidated.invalidProjects.length}, danglingLinks=${revalidated.danglingLinks.length}, orphanLibraries=${revalidated.orphanLibraries.length}, staleReferences=${revalidated.staleReferences.length}, corruptedStores=${revalidated.corruptedStores.length}`
  );
  return revalidated;
}

async function fixAllIssues(
  issues: IntegrityIssue,
  space: CheckResult['space'],
  options: FixOptions
): Promise<void> {
  const totalIssues = integrityRepairCount(issues);

  const spaceIssueCount = options.calibrateSpace ? space.issues.length : 0;
  if (totalIssues === 0 && spaceIssueCount === 0) {
    success('没有需要修复的问题');
    return;
  }

  debug(
    `[check] 修复请求: integrityIssues=${totalIssues}, calibrateSpace=${options.calibrateSpace}, reportedSpaceIssues=${spaceIssueCount}, unregisteredAction=${options.deleteUnregistered ? 'delete-unreferenced' : 'keep'}, force=${options.force}, sourceSnapshot=${space.snapshotId ?? 'none'}`
  );

  // 确认
  if (!options.force) {
    blank();
    const targets = [
      ...(totalIssues > 0 ? [`${totalIssues} 个数据问题`] : []),
      ...(spaceIssueCount > 0 ? [`${spaceIssueCount} 个空间差异`] : []),
    ];
    const confirmed = await confirmWithCancel({
      message: `确认处理${targets.join('和')}?`,
      default: false,
    });
    if (confirmed === PROMPT_CANCELLED || !confirmed) {
      info('已取消修复');
      return;
    }
  }

  blank();
  separator();
  info('正在修复...');
  blank();

  await withGlobalLock(async () => {
    const preparationStoreRoot = await store.getStorePath();
    const preparation = await prepareRegistryForWrite({
      command: 'check-fix',
      storeRoot: preparationStoreRoot,
    });
    debug(
      `[check] 修复前 Registry 写入准备完成: sourceSnapshot=${space.snapshotId ?? 'none'}, ` +
        `store=${preparationStoreRoot}, ` +
        `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
        `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
        `registryMigrated=${preparation.migration.changed}, output=revalidate`
    );
    if (totalIssues > 0) {
      info('正在重新确认待修复的数据问题...');
      const revalidated = await revalidateIntegritySelection(
        issues,
        options.verifyStoreIntegrity
      );
      if (integrityRepairCount(revalidated) === 0) {
        success('待修复的数据问题状态已变化，本次无需处理');
      } else {
        const repairResult = await applyAllIssueFixes(revalidated);
        if (repairResult.failed > 0) process.exitCode = 1;
      }
    }
    if (options.calibrateSpace) {
      try {
        await applySpaceCalibration(space, options.deleteUnregistered);
      } catch (err) {
        const message = (err as Error).message;
        error(`空间校准失败: ${message}`);
        debug(
          `[check] 空间校准异常: sourceSnapshot=${space.snapshotId ?? 'none'}, deleteUnregistered=${options.deleteUnregistered}, error=${message}`
        );
        process.exitCode = 1;
      }
    }
  });
}

async function applySpaceCalibration(
  sourceSpace: CheckResult['space'],
  deleteUnregistered: boolean
): Promise<void> {
  const registry = getRegistry();
  await registry.load();
  const storePath = await store.getStorePath();
  const service = new SpaceService(registry, storePath);
  const cleanupExecutor = service.createCleanupExecutor();
  const recovered = await cleanupExecutor.recoverPending();
  debug(
    `[check] 空间校准开始: store=${storePath}, sourceSnapshot=${sourceSpace.snapshotId ?? 'none'}, sourceIssues=${sourceSpace.issues.length}, unregisteredAction=${deleteUnregistered ? 'delete-unreferenced' : 'keep'}, recovered=${recovered}`
  );
  if (recovered > 0) info(`恢复了 ${recovered} 个中断清理记录`);

  const authorizedPlan = sourceSpace.calibrationPlan;
  if (!authorizedPlan) {
    debug(
      `[check] 空间校准停止: sourceSnapshot=${sourceSpace.snapshotId ?? 'none'}, ` +
      'reason=missing-confirmed-plan, registryChanges=none'
    );
    throw new Error('缺少用户确认的空间校准计划，请重新运行 td check');
  }

  const planningProgress = createSpaceProgressRenderer('正在重新核对空间差异');
  let snapshot: StoreSpaceSnapshot;
  try {
    snapshot = await service.buildSnapshot('audit', undefined, planningProgress.update);
  } finally {
    planningProgress.close();
  }
  const plan = service.buildCalibrationPlan(snapshot);
  const scopeComparison = compareCalibrationPlanScope(authorizedPlan, plan, {
    includeUnregisteredTargets: deleteUnregistered,
  });
  debug(
    `[check] 空间校准确认范围复核: sourcePlan=${authorizedPlan.id}, currentPlan=${plan.id}, ` +
      `sourceActions=${authorizedPlan.actions.length}, currentActions=${plan.actions.length}, ` +
      `sourceUnregistered=${authorizedPlan.unregistered.targets.length}, ` +
      `currentUnregistered=${plan.unregistered.targets.length}, ` +
      `compareUnregistered=${deleteUnregistered}, ` +
      `unauthorizedActions=${scopeComparison.unauthorizedActions.length}, ` +
      `unauthorizedTargets=${scopeComparison.unauthorizedTargets.length}, allowed=${scopeComparison.allowed}`
  );
  if (!scopeComparison.allowed) {
    for (const action of scopeComparison.unauthorizedActions) {
      debug(`[check] 未经确认的空间登记动作: ${JSON.stringify(action)}`);
    }
    for (const target of scopeComparison.unauthorizedTargets) {
      debug(
        `[check] 未经确认的未登记平台: lib=${target.id.libName}, commit=${target.id.commit}, ` +
          `platform=${target.platform}, path=${target.physicalPath}, measured=${target.measured.bytes}, ` +
          `reference=${target.referenceStatus}, projects=${target.projectRefs.join(',') || 'none'}, ` +
          `warnings=${target.referenceWarnings.join(' | ') || 'none'}`
      );
    }
    throw new Error('确认后空间状态出现新增或变化项，本次未执行校准，请重新运行 td check');
  }

  const referenceIssues = sourceSpace.issues.filter(
    (issue) => issue.kind === 'reference-mismatch'
  );
  const incompleteReferenceIssues = referenceIssues.filter(
    (issue) => !issue.platform || !issue.projectHash || !issue.evidencePath
  );
  if (incompleteReferenceIssues.length > 0) {
    debug(
      `[check] 引用登记校准停止: sourceSnapshot=${sourceSpace.snapshotId ?? 'none'}, ` +
      `confirmedReferenceIssues=${referenceIssues.length}, ` +
      `incompleteTargets=${incompleteReferenceIssues.length}, reason=missing-target-identity, ` +
      'registryChanges=none'
    );
    throw new Error('引用差异缺少可安全修复的目标信息，请重新运行 td check');
  }
  const referenceTargets: ProjectReferenceRepairTarget[] = referenceIssues.map((issue) => ({
    id: issue.id,
    platform: issue.platform!,
    projectHash: issue.projectHash!,
    evidencePath: issue.evidencePath!,
  }));
  const referenceRepair = await service.repairProjectReferences(referenceTargets);
  if (
    referenceRepair.dependenciesAdded > 0 ||
    referenceRepair.storeReferencesAdded > 0
  ) {
    await registry.save();
    info(
      `引用登记校准: 更新 ${referenceRepair.projectsUpdated} 个项目，` +
      `补充 ${referenceRepair.dependenciesAdded} 项平台依赖和 ` +
      `${referenceRepair.storeReferencesAdded} 项 Store 引用`
    );
    for (const detail of referenceRepair.details) {
      debug(`[check] 引用登记校准明细: ${detail}`);
    }
  }
  debug(
    `[check] 引用登记校准完成: authorizedTargets=${referenceTargets.length}, ` +
    `repairedTargets=${referenceRepair.repairedTargets.length}, ` +
    `projectsUpdated=${referenceRepair.projectsUpdated}, ` +
    `dependenciesAdded=${referenceRepair.dependenciesAdded}, ` +
    `storeReferencesAdded=${referenceRepair.storeReferencesAdded}`
  );

  const repairedReferenceKeys = new Set(
    referenceRepair.repairedTargets.map((target) => JSON.stringify([
      target.id.libName,
      target.id.commit,
      target.platform,
      target.projectHash,
      target.evidencePath,
    ]))
  );
  const willDelete = deleteUnregistered && plan.unregistered.deletableCount > 0;
  const remainingReferenceMismatches = snapshot.issues.filter(
    (issue) =>
      issue.kind === 'reference-mismatch' &&
      !repairedReferenceKeys.has(JSON.stringify([
        issue.id.libName,
        issue.id.commit,
        issue.platform ?? '',
        issue.projectHash ?? '',
        issue.evidencePath ?? '',
      ]))
  );
  debug(
    `[check] 空间校准计划: plan=${plan.id}, snapshot=${snapshot.id}, metadataActions=${plan.actions.length}, changed=${plan.summary.changedCount}, missing=${plan.summary.missingCount}, duplicates=${plan.summary.duplicateSharedCount}, unregistered=${plan.unregistered.totalCount}, deletable=${plan.unregistered.deletableCount}, protected=${plan.unregistered.protectedCount}, protectedIntegrity=${plan.protectedIntegrity.length}, willDelete=${willDelete}`
  );

  if (plan.actions.length === 0 && !willDelete) {
    if (remainingReferenceMismatches.length > 0) {
      reportRemainingReferenceMismatches(remainingReferenceMismatches, 'before-calibration');
      return;
    }
    if (plan.unregistered.totalCount > 0) {
      success(`登记数据无需调整，保留 ${plan.unregistered.totalCount} 项未登记平台`);
    } else {
      success('空间登记与 Store 实际状态一致');
    }
    return;
  }

  const stageProgress = {
    'validate-plan': createSpaceProgressRenderer('正在验证校准计划'),
    'verify-result': createSpaceProgressRenderer('正在验证校准结果'),
  } as const;
  let calibrationResult: CalibrationExecutionResult;
  try {
    calibrationResult = await service.createCalibrationExecutor().execute(plan, {
      deleteUnregistered,
      onProgress: (stage, progress) => stageProgress[stage].update(progress),
    });
  } finally {
    stageProgress['validate-plan'].close();
    stageProgress['verify-result'].close();
  }

  const remainingPlan = service.buildCalibrationPlan(calibrationResult.finalSnapshot);
  const cleanupFailed =
    calibrationResult.cleanup != null && calibrationResult.cleanup.status !== 'completed';
  if (cleanupFailed) {
    process.exitCode = 1;
    warn(
      `空间校准部分完成: 更新 ${calibrationResult.metadataActionCount} 项登记数据，未登记平台删除成功 ${calibrationResult.cleanup!.succeeded.length} 项、失败 ${calibrationResult.cleanup!.failed.length} 项`
    );
    for (const failure of calibrationResult.cleanup!.failed) {
      error(
        `未登记平台删除失败: ${failure.id.libName}/${failure.id.commit.slice(0, 7)}/${failure.platform ?? 'all'} - ${failure.message}`
      );
    }
  } else {
    success(`空间校准完成: 更新 ${calibrationResult.metadataActionCount} 项登记数据`);
  }
  if (calibrationResult.cleanup && !cleanupFailed) {
    info(
      `未登记平台清理: 删除 ${calibrationResult.cleanup.succeeded.length} 项，释放 ${formatSize(calibrationResult.cleanup.released.bytes)}`
    );
  }
  if (remainingPlan.unregistered.totalCount > 0) {
    info(`保留未登记平台: ${remainingPlan.unregistered.totalCount} 项`);
  }
  if (remainingPlan.actions.length > 0) {
    process.exitCode = 1;
    warn(`重新检查仍发现 ${remainingPlan.actions.length} 项登记差异，请查看详细日志`);
  }
  reportRemainingReferenceMismatches(
    calibrationResult.finalSnapshot.issues.filter(
      (issue) => issue.kind === 'reference-mismatch'
    ),
    'final-snapshot'
  );
  debug(
    `[check] 空间校准完成: plan=${plan.id}, finalSnapshot=${calibrationResult.finalSnapshot.id}, metadataActions=${calibrationResult.metadataActionCount}, cleanupStatus=${calibrationResult.cleanup?.status ?? 'skipped'}, cleanupSucceeded=${calibrationResult.cleanup?.succeeded.length ?? 0}, cleanupFailed=${calibrationResult.cleanup?.failed.length ?? 0}, remainingMetadata=${remainingPlan.actions.length}, remainingUnregistered=${remainingPlan.unregistered.totalCount}, finalDifference=${calibrationResult.finalSnapshot.totals.differenceBytes}`
  );
}

function reportRemainingReferenceMismatches(
  issues: SpaceIssue[],
  stage: 'before-calibration' | 'final-snapshot'
): void {
  if (issues.length === 0) return;
  process.exitCode = 1;
  warn(`仍有 ${issues.length} 项真实链接未能补充登记，请查看详细日志`);
  for (const issue of issues) {
    debug(
      `[check] 引用登记校准未完成: stage=${stage}, lib=${issue.id.libName}, ` +
        `commit=${issue.id.commit}, platform=${issue.platform ?? 'all'}, ` +
        `project=${issue.projectHash ?? 'unknown'}, path=${issue.evidencePath ?? 'unknown'}, ` +
        `message=${issue.message}`
    );
  }
}

function commitKey(libName: string, commit: string): string {
  return JSON.stringify([libName, commit]);
}

function parseLibraryKey(libKey: string): { libName: string; commit: string } | null {
  const colonIndex = libKey.lastIndexOf(':');
  if (colonIndex === -1) return null;
  return {
    libName: libKey.slice(0, colonIndex),
    commit: libKey.slice(colonIndex + 1),
  };
}

function buildCorruptedSelections(
  corrupted: IntegrityIssue['corruptedStores'],
  includeShared: boolean
): CleanupSelection[] {
  const grouped = new Map<string, {
    id: { libName: string; commit: string };
    platforms: Set<string>;
  }>();
  for (const item of corrupted) {
    const key = commitKey(item.libName, item.commit);
    const group = grouped.get(key) ?? {
      id: { libName: item.libName, commit: item.commit },
      platforms: new Set<string>(),
    };
    if (!includeShared) group.platforms.add(item.platform);
    grouped.set(key, group);
  }
  return [...grouped.values()].map((group) => ({
    id: group.id,
    platforms: includeShared ? 'all' : [...group.platforms],
    ...(includeShared ? { includeShared: true } : {}),
  }));
}

async function executeRepairPlan(
  spaceService: SpaceService,
  executor: ReturnType<SpaceService['createCleanupExecutor']>,
  selections: CleanupSelection[],
  options: { requireUnreferenced: boolean; allowUnknownContent: boolean; category: string }
): Promise<CleanupExecutionResult | null> {
  if (selections.length === 0) return null;
  const plan = await spaceService.buildCleanupPlan({
    reason: 'repair',
    selections,
    requireUnreferenced: options.requireUnreferenced,
    allowUnknownContent: options.allowUnknownContent,
  });
  for (const warningMessage of plan.warnings) warn(`[space] ${warningMessage}`);
  debug(
    `[check] 调用统一清理执行器: category=${options.category}, plan=${plan.id}, selections=${selections.length}, groups=${plan.groups.length}, expected=${plan.expectedRelease.bytes}`
  );
  if (plan.groups.length === 0) return null;
  const result = await executor.execute(plan);
  debug(
    `[check] 清理执行返回: category=${options.category}, plan=${plan.id}, status=${result.status}, succeeded=${result.succeeded.length}, failed=${result.failed.length}, released=${result.released.bytes}`
  );
  return result;
}

function resolvedIssueCount(
  result: CleanupExecutionResult | null,
  issues: Array<{ libName: string; commit: string; platform?: string }>
): number {
  if (!result) return 0;
  return issues.filter((issue) => result.succeeded.some((group) =>
    group.id.libName === issue.libName
      && group.id.commit === issue.commit
      && (group.platform == null || issue.platform == null || group.platform === issue.platform)
  )).length;
}

interface IntegrityRepairResult {
  fixed: number;
  failed: number;
  protected: number;
}

async function applyAllIssueFixes(issues: IntegrityIssue): Promise<IntegrityRepairResult> {

  const registry = getRegistry();
  await registry.load();
  const storePath = await store.getStorePath();
  const spaceService = new SpaceService(registry, storePath);
  const executor = spaceService.createCleanupExecutor();
  const recovered = await executor.recoverPending();
  const currentStores = registry.listStores();
  const unknownIntegrityCommits = getUnknownIntegrityCommitKeys(currentStores);
  const protectedOrphans = issues.orphanLibraries.filter((item) =>
    unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  const protectedCorruptions = issues.corruptedStores.filter((item) =>
    unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  const repairableOrphans = issues.orphanLibraries.filter((item) =>
    !unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  const repairableCorruptions = issues.corruptedStores.filter((item) =>
    !unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  debug(
    `[check] 修复开始: invalidProjects=${issues.invalidProjects.length}, danglingLinks=${issues.danglingLinks.length}, ` +
    `orphanLibraries=${issues.orphanLibraries.length}, staleReferences=${issues.staleReferences.length}, ` +
    `corruptedStores=${issues.corruptedStores.length}, protectedUnknown=${protectedOrphans.length + protectedCorruptions.length}, recovered=${recovered}`
  );
  for (const item of [...protectedOrphans, ...protectedCorruptions]) {
    warn(
      `[check] Store 修复已停止: lib=${item.libName}, commit=${item.commit}, ` +
      `platform=${'platform' in item ? item.platform ?? 'all' : 'all'}, ` +
      'reason=unknown-integrity-version, action=protect-entire-commit'
    );
  }

  let fixed = 0;
  let failed = 0;
  let protectedCount = protectedOrphans.length + protectedCorruptions.length;

  // 1. 清理无效项目
  for (const p of issues.invalidProjects) {
    try {
      const protectedReferences = currentStores.filter((entry) =>
        unknownIntegrityCommits.has(commitKey(entry.libName, entry.commit)) &&
        entry.usedBy.includes(p.hash)
      );
      registry.removeProject(p.hash, { preserveStoreCommits: unknownIntegrityCommits });
      if (protectedReferences.length > 0) {
        warn(
          `[check] 无效项目登记清理保留未知版本引用: project=${p.hash}, path=${p.path}, ` +
          `entries=${protectedReferences
            .map((entry) => `${entry.libName}/${entry.commit}/${entry.platform}:v${entry.integrityVersion}`)
            .join(',')}, action=keep-store-registry`
        );
      }
      success(`清理项目: ${p.path}`);
      fixed++;
    } catch (err) {
      error(`[err] 清理项目失败: ${p.path} - ${(err as Error).message}`);
      failed++;
    }
  }

  // 2. 移除悬挂链接
  for (const link of issues.danglingLinks) {
    try {
      await fs.unlink(link.path);
      const project = registry.getProject(link.projectHash);
      if (project) {
        project.dependencies = project.dependencies.filter(
          (dependency) => !(
            dependency.libName === link.dep.libName &&
            dependency.commit === link.dep.commit &&
            dependency.platform === link.dep.platform &&
            dependency.linkedPath === link.dep.linkedPath &&
            (dependency.scope ?? '') === (link.dep.scope ?? '')
          )
        );
        registry.updateProject(link.projectHash, {
          dependencies: project.dependencies,
        });
      }
      success(`[ok] 移除链接: ${link.path}`);
      fixed++;
    } catch (err) {
      error(`[err] 移除链接失败: ${link.path} - ${(err as Error).message}`);
      failed++;
    }
  }

  // 3. 删除孤立库。显式修复允许清理该版本中的未登记内容。
  const orphanSelections = [...new Map(
    repairableOrphans.map((lib) => [
      commitKey(lib.libName, lib.commit),
      { id: { libName: lib.libName, commit: lib.commit }, platforms: 'all' as const },
    ])
  ).values()];
  try {
    const result = await executeRepairPlan(spaceService, executor, orphanSelections, {
      requireUnreferenced: true,
      allowUnknownContent: true,
      category: 'orphan-library',
    });
    fixed += resolvedIssueCount(result, repairableOrphans);
    for (const group of result?.succeeded ?? []) {
      success(`[ok] 删除孤立库: ${group.id.libName}/${group.id.commit.slice(0, 7)}`);
    }
    for (const failure of result?.failed ?? []) {
      error(`[err] 删除孤立库失败: ${failure.id.libName}/${failure.id.commit.slice(0, 7)} - ${failure.message}`);
    }
    failed += result?.failed.length ?? (orphanSelections.length > 0 ? 1 : 0);
  } catch (err) {
    error(`[err] 删除孤立库失败: ${(err as Error).message}`);
    failed++;
  }

  // 4. 移除失效引用
  for (const ref of issues.staleReferences) {
    try {
      const parsed = parseLibraryKey(ref.libKey);
      if (!parsed) {
        error(`[err] 无效的 libKey: ${ref.libKey}`);
        failed++;
        continue;
      }
      if (unknownIntegrityCommits.has(commitKey(parsed.libName, parsed.commit))) {
        protectedCount++;
        warn(
          `[check] 失效引用修复已停止: lib=${parsed.libName}, commit=${parsed.commit}, ` +
          `project=${ref.projectHash}, path=${ref.projectPath}, ` +
          'reason=unknown-integrity-version, action=keep-store-registry'
        );
        continue;
      }

      // 移除 StoreEntry 引用（该库的所有平台）。
      const storeKeys = registry.getLibraryStoreKeys(parsed.libName, parsed.commit);
      for (const storeKey of storeKeys) {
        registry.removeStoreReference(storeKey, ref.projectHash);
      }
      success(`[ok] 移除引用: ${ref.libKey} <- ${ref.projectPath}`);
      fixed++;
    } catch (err) {
      error(`[err] 移除引用失败: ${ref.libKey} - ${(err as Error).message}`);
      failed++;
    }
  }

  // 5. 清理损坏的 Store 条目。共享冲突整版本处理，其他问题按平台处理。
  const orphanKeys = new Set(repairableOrphans.map((item) => commitKey(item.libName, item.commit)));
  const sharedCorruptions = repairableCorruptions.filter(
    (item) => (item.kind === 'shared_platform_conflict' || item.platform === SHARED_PLATFORM)
      && !orphanKeys.has(commitKey(item.libName, item.commit))
  );
  const sharedCorruptionKeys = new Set(
    sharedCorruptions.map((item) => commitKey(item.libName, item.commit))
  );
  const platformCorruptions = repairableCorruptions.filter(
    (item) => !orphanKeys.has(commitKey(item.libName, item.commit))
      && !sharedCorruptionKeys.has(commitKey(item.libName, item.commit))
  );
  for (const cleanup of [
    {
      items: repairableCorruptions.filter(
        (item) => sharedCorruptionKeys.has(commitKey(item.libName, item.commit))
      ),
      selections: buildCorruptedSelections(sharedCorruptions, true),
      allowUnknownContent: false,
      category: 'shared-corruption',
    },
    {
      items: platformCorruptions,
      selections: buildCorruptedSelections(platformCorruptions, false),
      allowUnknownContent: false,
      category: 'corrupted-platform',
    },
  ]) {
    try {
      const result = await executeRepairPlan(spaceService, executor, cleanup.selections, {
        requireUnreferenced: false,
        allowUnknownContent: cleanup.allowUnknownContent,
        category: cleanup.category,
      });
      fixed += resolvedIssueCount(result, cleanup.items);
      for (const group of result?.succeeded ?? []) {
        const suffix = group.platform ? `/${group.platform}` : ' (移除整个 commit 缓存)';
        success(`清理损坏 Store: ${group.id.libName}/${group.id.commit.slice(0, 7)}${suffix}`);
      }
      for (const failure of result?.failed ?? []) {
        error(`清理损坏 Store 失败: ${failure.id.libName}/${failure.id.commit.slice(0, 7)}/${failure.platform ?? 'all'} - ${failure.message}`);
      }
      failed += result?.failed.length ?? (cleanup.selections.length > 0 ? 1 : 0);
    } catch (err) {
      error(`清理损坏 Store 失败: category=${cleanup.category} - ${(err as Error).message}`);
      failed++;
    }
  }

  await registry.save();

  blank();
  separator();
  if (failed > 0) {
    warn(`修复部分完成: 解决 ${fixed} 个问题，失败 ${failed} 项操作`);
  } else {
    success(`修复完成: ${fixed} 个问题已解决`);
  }
  if (protectedCount > 0) {
    warn(`未知完整性版本保护: 保留 ${protectedCount} 项相关登记或缓存`);
  }
  debug(`[check] 修复完成: fixed=${fixed}, failed=${failed}, protected=${protectedCount}`);
  return { fixed, failed, protected: protectedCount };
}

// ============ 工具函数 ============

async function getDirSizeRecursive(dirPath: string): Promise<number> {
  let size = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        size += await getDirSizeRecursive(fullPath);
      } else {
        const stat = await fs.stat(fullPath);
        size += stat.size;
      }
    }
  } catch (err) {
    // 计算大小时出错，返回已计算的部分
    debug(`[check] 计算目录大小失败: ${(err as Error).message}`);
  }
  return size;
}

async function detectSharedPlatformConflict(commitPath: string): Promise<string[] | null> {
  const sharedPath = path.join(commitPath, '_shared');
  try {
    const sharedEntries = await fs.readdir(sharedPath, { withFileTypes: true });
    const conflicts = sharedEntries
      .filter((entry) => entry.isDirectory() && KNOWN_PLATFORM_VALUES.includes(entry.name))
      .map((entry) => entry.name);
    return conflicts.length > 0 ? conflicts : null;
  } catch {
    return null;
  }
}

// ============ 兼容导出（供测试使用）============

/**
 * 验证完整性（兼容旧 verify 命令）
 */
export async function verifyIntegrity(): Promise<void> {
  const result = await collectAllIssues();
  renderReport(result);
}

export async function collectCheckResultForTest(options?: CollectOptions): Promise<CheckResult> {
  return collectAllIssues(options);
}

export async function runCheckForTest(options: CheckOptions): Promise<void> {
  await runCheck(options);
}

export async function interactiveCheckForTest(
  result: CheckResult,
  options: CheckOptions
): Promise<void> {
  await interactiveCheck(result, options);
}

export async function applyAllIssueFixesForTest(
  issues: IntegrityIssue
): Promise<IntegrityRepairResult> {
  return applyAllIssueFixes(issues);
}

/**
 * 修复问题（兼容旧 repair 命令）
 */
export async function repairIssues(options: {
  dryRun: boolean;
  force: boolean;
}): Promise<void> {
  const result = await collectAllIssues();

  // 渲染报告
  renderReport(result);

  const hasIssues =
    result.summary.integrityIssues > 0 || hasSpaceCalibrationChoice(result.space);

  if (!hasIssues) {
    return;
  }

  if (options.dryRun) {
    blank();
    hint('运行 td check --fix 修复可修复问题');
    return;
  }

  await fixAllIssues(result.integrity, result.space, {
    force: options.force,
    calibrateSpace: hasSpaceCalibrationChoice(result.space),
    deleteUnregistered: false,
    verifyStoreIntegrity: false,
  });
  renderUncachedDependencyHint(result.integrity);
}

/**
 * 校验所有 Store 条目的文件完整性
 * 遍历 registry 中的 StoreEntry，校验 fileCount/contentHash
 * --integrity 模式下调用，非 --integrity 不执行
 *
 * @returns 损坏的 Store 条目列表
 */
export async function checkStoreIntegrity(): Promise<IntegrityIssue['corruptedStores']> {
  const corrupted: IntegrityIssue['corruptedStores'] = [];

  let registry;
  try {
    registry = getRegistry();
    await registry.load();
  } catch {
    return corrupted;
  }

  const stores = registry.listStores();
  const unknownIntegrityCommits = getUnknownIntegrityCommitKeys(stores);
  const scannedCommits = new Set<string>();
  for (const entry of stores) {
    const commitKey = `${entry.libName}:${entry.commit}`;
    if (unknownIntegrityCommits.has(JSON.stringify([entry.libName, entry.commit]))) {
      continue;
    }
    if (!scannedCommits.has(commitKey)) {
      scannedCommits.add(commitKey);
      const storePath = await store.getStorePath();
      const commitPath = path.join(storePath, entry.libName, entry.commit);
      const sharedConflict = await detectSharedPlatformConflict(commitPath);
      if (sharedConflict) {
        corrupted.push({
          libName: entry.libName,
          commit: entry.commit,
          platform: '_shared',
          kind: 'shared_platform_conflict',
          reason: `_shared 包含平台目录: ${sharedConflict.join(', ')}`,
          conflictPlatforms: sharedConflict,
          expected: {},
          actual: { fileCount: sharedConflict.length, size: 0 },
        });
      }
    }

    const integrityVersion = entry.integrityVersion ?? 1;
    if (classifyIntegrityVersion(entry.integrityVersion) !== 'current') continue;
    if (entry.fileCount != null && entry.nodeCount != null && entry.contentHash) {
      const expectedData = {
        size: entry.size,
        fileCount: entry.fileCount,
        nodeCount: entry.nodeCount,
        contentHash: entry.contentHash,
        integrityVersion,
      };
      const verifyResult = await store.fullVerify(entry.libName, entry.commit, entry.platform, expectedData);
      if (!verifyResult.valid) {
        corrupted.push({
          libName: entry.libName,
          commit: entry.commit,
          platform: entry.platform,
          reason: verifyResult.reason || 'unknown',
          expected: expectedData,
          actual: verifyResult.actual ?? { fileCount: 0, size: 0 },
        });
      }
    } else {
      corrupted.push({
        libName: entry.libName,
        commit: entry.commit,
        platform: entry.platform,
        kind: 'missing_integrity_record',
        reason: 'incomplete integrity v2 record',
        expected: { size: entry.size },
        actual: { fileCount: 0, size: 0 },
      });
    }
  }

  return corrupted;
}

/**
 * 修复损坏的 Store 条目
 * 清除损坏条目并从 Registry 中移除，使得下次 link 时重新下载
 *
 * @param corrupted 损坏条目列表
 */
export async function fixCorruptedStores(
  corrupted: IntegrityIssue['corruptedStores']
): Promise<void> {
  if (corrupted.length === 0) return;
  debug(
    `[check] 损坏 Store 修复请求: requested=${corrupted.length}, ` +
      `targets=${corrupted.map((item) => `${item.libName}:${item.commit}:${item.platform}`).join(',')}, ` +
      'state=awaiting-write-preparation'
  );

  await withGlobalLock(async () => {
    const storeRoot = await store.getStorePath();
    const preparation = await prepareRegistryForWrite({
      command: 'check-fix-corrupted-stores',
      storeRoot,
    });
    debug(
      `[check] 损坏 Store 修复前 Registry 写入准备完成: store=${storeRoot}, ` +
        `recoveredProjectTransactions=${preparation.recoveredProjectTransactions}, ` +
        `recoveredStoreChanges=${preparation.recoveredStoreChanges}, ` +
        `registryMigrated=${preparation.migration.changed}, output=revalidate`
    );
    const currentCorruptions = await checkStoreIntegrity();
    const revalidated = retainCurrentIssues(
      corrupted,
      currentCorruptions,
      (item) => JSON.stringify([
        item.libName,
        item.commit,
        item.platform,
        item.kind ?? 'integrity',
      ])
    );
    debug(
      `[check] 损坏 Store 目标重新核实完成: requested=${corrupted.length}, ` +
        `current=${currentCorruptions.length}, retained=${revalidated.length}, ` +
        `targets=${revalidated.map((item) => `${item.libName}:${item.commit}:${item.platform}`).join(',') || 'none'}, ` +
        `output=${revalidated.length > 0 ? 'repair' : 'unchanged'}`
    );
    if (revalidated.length === 0) {
      success('损坏 Store 条目状态已变化，本次无需处理');
      return;
    }
    await applyCorruptedStoreFixes(revalidated);
    debug(
      `[check] 损坏 Store 修复执行完成: requested=${corrupted.length}, ` +
        `processed=${revalidated.length}, output=cleanup-finished`
    );
  });
}

async function applyCorruptedStoreFixes(
  corrupted: IntegrityIssue['corruptedStores']
): Promise<void> {

  const registry = getRegistry();
  await registry.load();
  const storePath = await store.getStorePath();
  const spaceService = new SpaceService(registry, storePath);
  const executor = spaceService.createCleanupExecutor();
  const recovered = await executor.recoverPending();
  const unknownIntegrityCommits = getUnknownIntegrityCommitKeys(registry.listStores());
  const protectedCorruptions = corrupted.filter((item) =>
    unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  const repairableCorruptions = corrupted.filter((item) =>
    !unknownIntegrityCommits.has(commitKey(item.libName, item.commit))
  );
  debug(
    `[check] 兼容修复入口开始: corruptedStores=${corrupted.length}, ` +
    `protectedUnknown=${protectedCorruptions.length}, recovered=${recovered}`
  );
  for (const item of protectedCorruptions) {
    warn(
      `[check] Store 修复已停止: lib=${item.libName}, commit=${item.commit}, ` +
      `platform=${item.platform}, reason=unknown-integrity-version, action=protect-entire-commit`
    );
  }
  const sharedCorruptions = repairableCorruptions.filter(
    (item) => item.kind === 'shared_platform_conflict' || item.platform === SHARED_PLATFORM
  );
  const sharedCorruptionKeys = new Set(
    sharedCorruptions.map((item) => commitKey(item.libName, item.commit))
  );
  const platformCorruptions = repairableCorruptions.filter(
    (item) => !sharedCorruptionKeys.has(commitKey(item.libName, item.commit))
  );
  for (const cleanup of [
    {
      selections: buildCorruptedSelections(sharedCorruptions, true),
      allowUnknownContent: false,
      category: 'shared-corruption',
    },
    {
      selections: buildCorruptedSelections(platformCorruptions, false),
      allowUnknownContent: false,
      category: 'corrupted-platform',
    },
  ]) {
    const result = await executeRepairPlan(spaceService, executor, cleanup.selections, {
      requireUnreferenced: false,
      allowUnknownContent: cleanup.allowUnknownContent,
      category: cleanup.category,
    });
    for (const group of result?.succeeded ?? []) {
      const suffix = group.platform ? `/${group.platform}` : ' (移除整个 commit 缓存)';
      success(`清理损坏 Store: ${group.id.libName}/${group.id.commit.slice(0, 7)}${suffix}`);
    }
    for (const failure of result?.failed ?? []) {
      error(`清理损坏 Store 失败: ${failure.id.libName}/${failure.id.commit.slice(0, 7)}/${failure.platform ?? 'all'} - ${failure.message}`);
    }
  }

  await registry.save();
}

export default createCheckCommand;
