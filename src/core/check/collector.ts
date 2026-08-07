import fs from 'fs/promises';
import { checkCodepacEnvironment } from '../codepac.js';
import type { CodepacEnvironmentCheck } from '../codepac.js';
import * as config from '../config.js';
import { getRegistry } from '../registry.js';
import { SpaceService } from '../space/service.js';
import { getDiskInfo, formatSize } from '../../utils/disk.js';
import { debug } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import type { DockConfig } from '../../types/index.js';
import { inspectIntegrity } from './integrity-inspector.js';
import { inspectRecoveryIssues } from './recovery-inspector.js';
import type { CheckResult, CollectOptions, EnvironmentCheck } from './types.js';

const logResultSafely = createSafeResultLogger('check');

/** 检查进度只用于展示；展示通道异常不得中断扫描或改变空间审计结果。 */
function notifyProgressSafely(
  callback: CollectOptions['onProgress'],
  progress: Parameters<NonNullable<CollectOptions['onProgress']>>[0]
): void {
  if (!callback) return;
  try {
    callback(progress);
  } catch (err) {
    logResultSafely(
      () =>
        debug(
          `[check] 检查进度回调异常: stage=${progress.stage}, state=${progress.state}, ` +
            `message=${(err as Error).message}, output=business-result-preserved`
        ),
      `collection-progress:${progress.stage}:${progress.state}`
    );
  }
}

function formatCodepacEnvironmentMessage(environment: CodepacEnvironmentCheck): string {
  if (environment.ok) {
    return environment.codepacVersion.version || 'CodePac、Git、Git LFS 可用';
  }

  const failures: string[] = [];
  if (!environment.codepacCommand.ok) failures.push('CodePac 命令缺失');
  if (!environment.git.ok) {
    failures.push(
      environment.git.version
        ? `Git 版本不足(${environment.git.version} < ${environment.git.minimumVersion})`
        : 'Git 不可用'
    );
  }
  if (!environment.gitLfs.ok) failures.push('Git LFS 不可用');
  if (environment.codepacCommand.ok && !environment.codepacVersion.ok) {
    failures.push('codepac --version 执行失败');
  }
  return failures.join('；') || 'CodePac 环境不可用';
}

async function inspectEnvironment(cfg: DockConfig | null): Promise<EnvironmentCheck> {
  const codepacEnvironment = await checkCodepacEnvironment();
  const result: EnvironmentCheck = {
    codepac: { ok: false, message: '', details: codepacEnvironment },
    config: { ok: false, message: '' },
    store: { ok: false, path: '', message: '' },
    disk: { ok: false, free: 0, warn: false, message: '' },
  };
  logResultSafely(
    () =>
      debug(
        `[check] 环境检测开始: cwd=${process.cwd()}, codepac=${codepacEnvironment.codepacCommand.ok}, ` +
          `git=${codepacEnvironment.git.ok}, gitLfs=${codepacEnvironment.gitLfs.ok}, ` +
          `version=${codepacEnvironment.codepacVersion.ok}, configMode=read-only`
      ),
    'environment-tool-check-result'
  );

  result.codepac = {
    ok: codepacEnvironment.ok,
    message: formatCodepacEnvironmentMessage(codepacEnvironment),
    details: codepacEnvironment,
  };
  result.config = {
    ok: Boolean(cfg),
    message: cfg ? '已初始化' : '未初始化，运行 td init',
  };
  if (cfg?.storePath) {
    try {
      await fs.access(cfg.storePath);
      result.store = { ok: true, path: cfg.storePath, message: cfg.storePath };
    } catch {
      result.store = {
        ok: false,
        path: cfg.storePath,
        message: '目录不存在或无权限',
      };
    }
  } else {
    result.store = { ok: false, path: '', message: '未配置' };
  }

  const disks = await getDiskInfo();
  const storeDisk = disks.find((disk) => cfg?.storePath?.startsWith(disk.path));
  const targetDisk = storeDisk || disks.find((disk) => disk.isSystem) || disks[0];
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
  logResultSafely(
    () =>
      debug(
        `[check] 环境检测完成: codepacOk=${result.codepac.ok}, configOk=${result.config.ok}, ` +
          `storeOk=${result.store.ok}, diskOk=${result.disk.ok}, diskWarn=${result.disk.warn}`
      ),
    'environment-inspection-complete'
  );
  return result;
}

/** 按固定顺序执行健康检查的只读收集，不取得锁或执行任何恢复与修复。 */
export async function collectCheckResult(options: CollectOptions = {}): Promise<CheckResult> {
  debug(
    `[check] 健康检查开始: integrity=${options.integrity ?? false}, ` +
      `readOnly=true, progress=${options.onProgress ? 'enabled' : 'disabled'}`
  );
  const cfg = await config.load({ migrate: false });
  const storePath = cfg?.storePath;
  notifyProgressSafely(options.onProgress, { stage: 'environment', state: 'started' });
  const environment = await inspectEnvironment(cfg);
  notifyProgressSafely(options.onProgress, { stage: 'environment', state: 'completed' });

  notifyProgressSafely(options.onProgress, { stage: 'integrity', state: 'started' });
  logResultSafely(
    () =>
      debug(
        `[check] 完整性检查器调用: verifyStoreIntegrity=${options.integrity ?? false}, ` +
          'module=check/integrity-inspector'
      ),
    'integrity-inspector-call'
  );
  const integrity = await inspectIntegrity({
    verifyStoreIntegrity: options.integrity,
    storePath,
    onNotice: options.onNotice,
  });
  logResultSafely(
    () =>
      debug(
        `[check] 完整性检查器返回: invalidProjects=${integrity.invalidProjects.length}, ` +
          `danglingLinks=${integrity.danglingLinks.length}, orphanLibraries=${integrity.orphanLibraries.length}, ` +
          `uncachedDependencies=${integrity.missingLibraries.length}, ` +
          `staleReferences=${integrity.staleReferences.length}, corruptedStores=${integrity.corruptedStores.length}`
      ),
    'integrity-inspector-result'
  );
  notifyProgressSafely(options.onProgress, { stage: 'integrity', state: 'completed' });

  const space: CheckResult['space'] = { issues: [] };
  notifyProgressSafely(options.onProgress, { stage: 'space', state: 'started' });
  try {
    const registry = getRegistry();
    await registry.load();
    if (!storePath) {
      throw new Error('Store 路径未配置，请先运行 tanmi-dock init');
    }
    logResultSafely(
      () => debug(`[space] audit 开始: store=${storePath}, source=td-check`),
      'space-audit-call'
    );
    const spaceService = new SpaceService(registry, storePath);
    const snapshot = await spaceService.buildSnapshot('audit', undefined, (progress) =>
      notifyProgressSafely(options.onProgress, { stage: 'space', state: 'progress', progress })
    );
    space.snapshotId = snapshot.id;
    space.totals = snapshot.totals;
    space.issues = snapshot.issues;
    space.calibrationPlan = spaceService.buildCalibrationPlan(snapshot);
    logResultSafely(
      () =>
        debug(
          `[check] 恢复日志检查器调用: store=${storePath}, snapshot=${snapshot.id}, ` +
            'module=check/recovery-inspector'
        ),
      `recovery-inspector-call:${snapshot.id}`
    );
    const recovery = await inspectRecoveryIssues(registry);
    space.issues.push(...recovery.issues);
    logResultSafely(
      () =>
        debug(
          `[check] 恢复日志检查器返回: issues=${recovery.issues.length}, ` +
            `pendingCleanup=${recovery.summary.pendingCleanupLogs}, ` +
            `pendingMigrations=${recovery.summary.pendingMigrations}, ` +
            `pendingProjects=${recovery.summary.pendingProjectTransactions}, ` +
            `pendingStoreChanges=${recovery.summary.pendingStoreChanges}`
        ),
      `recovery-inspector-result:${snapshot.id}`
    );
    logResultSafely(
      () =>
        debug(
          `[space] audit 完成: snapshot=${snapshot.id}, physical=${snapshot.totals.physical.bytes}, ` +
            `registered=${snapshot.totals.registered.bytes}, ` +
            `difference=${snapshot.totals.differenceBytes}, issues=${space.issues.length}, ` +
            `pendingCleanupLogs=${recovery.summary.pendingCleanupLogs}, ` +
            `corruptedCleanupLogs=${recovery.summary.corruptedCleanupLogs}, ` +
            `pendingProjectTransactions=${recovery.summary.pendingProjectTransactions}, ` +
            `corruptedProjectTransactions=${recovery.summary.corruptedProjectTransactions}, ` +
            `pendingStoreChangeLogs=${recovery.summary.pendingStoreChanges}, ` +
            `corruptedStoreChangeLogs=${recovery.summary.corruptedStoreChanges}`
        ),
      `space-audit-complete:${snapshot.id}`
    );
    notifyProgressSafely(options.onProgress, { stage: 'space', state: 'completed' });
  } catch (err) {
    space.error = (err as Error).message;
    logResultSafely(
      () => debug(`[space] audit 失败: error=${space.error}`),
      'space-audit-failure-result'
    );
    notifyProgressSafely(options.onProgress, {
      stage: 'space',
      state: 'failed',
      error: space.error,
    });
  }

  const envErrors = [
    environment.codepac,
    environment.config,
    environment.store,
    environment.disk,
  ].filter((check) => !check.ok).length;
  const envWarnings = environment.disk.warn ? 1 : 0;
  const integrityIssues =
    integrity.invalidProjects.length +
    integrity.danglingLinks.length +
    integrity.orphanLibraries.length +
    integrity.staleReferences.length +
    integrity.corruptedStores.length +
    integrity.unknownIntegrityStores.length;
  const reclaimableSize =
    space.totals?.reclaimable.bytes ??
    integrity.orphanLibraries.reduce((sum, library) => sum + library.size, 0);
  const result: CheckResult = {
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
  logResultSafely(
    () =>
      debug(
        `[check] 健康检查完成: envErrors=${envErrors}, envWarnings=${envWarnings}, ` +
          `integrityIssues=${integrityIssues}, ` +
          `uncachedDependencies=${integrity.missingLibraries.length}, ` +
          `spaceIssues=${space.issues.length}, spaceSnapshot=${space.snapshotId ?? 'none'}, ` +
          `spaceError=${space.error ?? 'none'}`
      ),
    'check-collection-complete'
  );
  return result;
}
