import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as config from './config.js';
import { pathsEqual } from './platform.js';
import type RegistryManager from './registry.js';
import { MigrationJournal } from './space/migration-journal.js';
import { estimateMigrationSpace } from './space/service.js';
import { formatSize, getFreeSpace } from '../utils/disk.js';
import {
  copyDirWithProgress,
  rewriteInternalSymlinks,
  verifyCopiedDirectory,
} from '../utils/fs-utils.js';
import { debug } from '../utils/logger.js';
import { createSafeResultLogger } from '../utils/result-logger.js';

export type StoreMigrationProgressEvent =
  | {
      type: 'recovery-found';
      migrationId: string;
      phase: ReturnType<MigrationJournal['getData']>['phase'];
    }
  | { type: 'copy-started' }
  | { type: 'copy-progress'; copiedBytes: number; totalBytes: number }
  | { type: 'project-links-started' }
  | { type: 'project-links-updated'; projectPath: string; updatedCount: number }
  | { type: 'source-handling'; keepOld: boolean }
  | { type: 'completed' };

export interface StoreMigrationCoordinatorOptions {
  /** 调用来源只用于诊断日志，不参与迁移判断。 */
  source: string;
  onProgress?: (event: StoreMigrationProgressEvent) => void;
}

export interface StartStoreMigrationRequest {
  sourcePath: string;
  destinationPath: string;
  keepOld: boolean;
  requiredSize: number;
}

export interface StoreMigrationExecutionResult {
  migrationId: string;
  sourcePath: string;
  destinationPath: string;
  keepOld: boolean;
  updatedLinkCount: number;
  sourceResult: 'preserved' | 'removed';
}

export interface PendingStoreMigration {
  migrationId: string;
  phase: MigrationData['phase'];
  sourcePath: string;
  destinationPath: string;
  keepOld: boolean;
}

export interface MigrationPendingInspection {
  count: number;
  migrations: readonly PendingStoreMigration[];
}

type MigrationData = ReturnType<MigrationJournal['getData']>;

const logResultSafely = createSafeResultLogger('migrate');

interface MigrationExecutionTrace {
  persistedPhase: MigrationData['phase'];
  attemptedPhase?: MigrationData['phase'];
  currentProject?: string;
  currentLinkPath?: string;
  completedProjects: number;
  completedLinkPaths: number;
}

function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isCatastrophicMigrationPath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  return resolved === path.parse(resolved).root || pathsEqual(resolved, os.homedir());
}

function migrationCopyOptions(sourcePath: string, destinationPath: string) {
  return {
    preserveSymlinks: true,
    rewriteInternalAbsoluteSymlinks: {
      sourceRoot: sourcePath,
      destinationRoot: destinationPath,
    },
  };
}

async function inspectPathIdentity(targetPath: string): Promise<string> {
  try {
    const stat = await fs.stat(targetPath);
    return `type=${stat.isDirectory() ? 'directory' : 'other'},dev=${stat.dev},ino=${stat.ino}`;
  } catch (err) {
    return `state=missing-or-unreadable,message=${(err as Error).message}`;
  }
}

export class StoreMigrationCoordinator {
  constructor(
    private readonly registry: RegistryManager,
    private readonly options: StoreMigrationCoordinatorOptions
  ) {
    if (options.source.trim().length === 0) {
      throw new Error('Store 迁移协调器缺少调用来源');
    }
  }

  /** 迁移进度只用于界面展示；回调异常不得改变持久阶段或文件处理结果。 */
  private notifyProgressSafely(event: StoreMigrationProgressEvent): void {
    if (!this.options.onProgress) return;
    try {
      this.options.onProgress(event);
    } catch (err) {
      logResultSafely(
        () =>
          debug(
            `[migrate] 迁移进度回调异常: source=${this.options.source}, type=${event.type}, ` +
              `message=${(err as Error).message}, output=business-result-preserved`
          ),
        `migration-progress:${event.type}`
      );
    }
  }

  /** 诊断日志属于观察接口；文件、配置或迁移日志变化后，输出异常不能改写业务结果。 */
  private logSafely(message: string, context: string): void {
    logResultSafely(() => debug(message), context);
  }

  private async readPending(): Promise<{
    journals: MigrationJournal[];
    inspection: MigrationPendingInspection;
  }> {
    this.logSafely(
      `[migrate] 待恢复迁移检查开始: source=${this.options.source}, action=list-pending`,
      'migration-pending-inspection-start'
    );
    const journals = await MigrationJournal.listPending();
    const migrations = journals.map((journal) => {
      const data = journal.getData();
      return {
        migrationId: data.id,
        phase: data.phase,
        sourcePath: data.sourcePath,
        destinationPath: data.destinationPath,
        keepOld: data.keepOld,
      };
    });
    this.logSafely(
      `[migrate] 待恢复迁移检查完成: source=${this.options.source}, pending=${journals.length}, ` +
        `ids=${migrations.map((migration) => migration.migrationId).join(',') || 'none'}, ` +
        `phases=${migrations.map((migration) => migration.phase).join(',') || 'none'}`,
      'migration-pending-inspection-complete'
    );
    return {
      journals,
      inspection: { count: migrations.length, migrations },
    };
  }

  /** 返回待恢复迁移的只读快照，不执行恢复或修改日志。 */
  async inspectPending(): Promise<MigrationPendingInspection> {
    const { inspection } = await this.readPending();
    return inspection;
  }

  async recoverPending(): Promise<number> {
    const { journals, inspection } = await this.readPending();
    if (inspection.count > 1) {
      throw new Error(`发现 ${inspection.count} 个待恢复迁移，拒绝猜测执行顺序`);
    }
    if (inspection.count === 0) return 0;

    const journal = journals[0];
    const data = journal.getData();
    this.notifyProgressSafely({
      type: 'recovery-found',
      migrationId: data.id,
      phase: data.phase,
    });
    await this.executeJournal(journal);
    return 1;
  }

  async start(request: StartStoreMigrationRequest): Promise<StoreMigrationExecutionResult> {
    this.logSafely(
      `[migrate] 新迁移请求: source=${this.options.source}, oldStore=${request.sourcePath}, ` +
        `newStore=${request.destinationPath}, keepOld=${request.keepOld}, ` +
        `required=${request.requiredSize}, action=create-journal`,
      'migration-start-request'
    );
    const journal = await MigrationJournal.create(
      request.sourcePath,
      request.destinationPath,
      request.keepOld
    );
    const data = journal.getData();
    this.logSafely(
      `[migrate] 新迁移日志创建完成: source=${this.options.source}, id=${data.id}, ` +
        `phase=${data.phase}, oldStore=${data.sourcePath}, newStore=${data.destinationPath}, ` +
        `staging=${data.stagingPath}, persisted=true`,
      `migration-journal-created:${data.id}`
    );
    return this.executeJournal(journal, request.requiredSize);
  }

  private async destinationState(
    sourcePath: string,
    destinationPath: string
  ): Promise<'missing' | 'empty' | 'valid' | 'conflict'> {
    let entries: string[];
    try {
      entries = await fs.readdir(destinationPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      throw err;
    }
    if (entries.length === 0) return 'empty';
    const verification = await verifyCopiedDirectory(
      sourcePath,
      destinationPath,
      migrationCopyOptions(sourcePath, destinationPath)
    );
    return verification.valid ? 'valid' : 'conflict';
  }

  private async verifySourceIdentity(data: MigrationData): Promise<'valid' | 'missing'> {
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(data.sourcePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logSafely(
          `[migrate] 源目录身份验证: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, path=${data.sourcePath}, state=missing`,
          `migration-source-identity:${data.id}:missing`
        );
        return 'missing';
      }
      throw err;
    }
    const valid = stat.dev === data.sourceDevice && stat.ino === data.sourceInode;
    this.logSafely(
      `[migrate] 源目录身份验证: source=${this.options.source}, id=${data.id}, ` +
        `phase=${data.phase}, path=${data.sourcePath}, valid=${valid}, ` +
        `expectedDevice=${data.sourceDevice}, expectedInode=${data.sourceInode}, ` +
        `actualDevice=${stat.dev}, actualInode=${stat.ino}`,
      `migration-source-identity:${data.id}:${valid}`
    );
    if (!valid) {
      throw new Error(`旧 Store 路径内容来源已变化，拒绝继续迁移: ${data.sourcePath}`);
    }
    return 'valid';
  }

  private async verifyDestinationAgainstSource(
    data: MigrationData,
    category: string
  ): Promise<void> {
    const verification = await verifyCopiedDirectory(
      data.sourcePath,
      data.destinationPath,
      migrationCopyOptions(data.sourcePath, data.destinationPath)
    );
    this.logSafely(
      `[migrate] 恢复目标验证: source=${this.options.source}, id=${data.id}, ` +
        `phase=${data.phase}, category=${category}, oldStore=${data.sourcePath}, ` +
        `newStore=${data.destinationPath}, valid=${verification.valid}, ` +
        `error=${verification.error ?? 'none'}`,
      `migration-destination-verification:${data.id}:${category}`
    );
    if (!verification.valid) {
      throw new Error(`迁移目标验证失败，已保留新旧目录: ${verification.error}`);
    }
  }

  private async verifyDestinationIdentity(data: MigrationData, category: string): Promise<void> {
    if (!Number.isFinite(data.destinationDevice) || !Number.isFinite(data.destinationInode)) {
      throw new Error(`迁移目标身份缺失，无法从 ${data.phase} 阶段恢复`);
    }
    const stat = await fs.stat(data.destinationPath).catch(() => null);
    const valid = Boolean(
      stat?.isDirectory() &&
      stat.dev === data.destinationDevice &&
      stat.ino === data.destinationInode
    );
    this.logSafely(
      `[migrate] 目标身份验证: source=${this.options.source}, id=${data.id}, ` +
        `phase=${data.phase}, category=${category}, path=${data.destinationPath}, valid=${valid}, ` +
        `expectedDevice=${data.destinationDevice}, expectedInode=${data.destinationInode}, ` +
        `actualDevice=${stat?.dev ?? 'missing'}, actualInode=${stat?.ino ?? 'missing'}`,
      `migration-destination-identity:${data.id}:${category}`
    );
    if (!valid) {
      throw new Error(`迁移目标目录身份已变化，已保留迁移日志: ${data.destinationPath}`);
    }
  }

  private async verifyConfiguredDestination(data: MigrationData, category: string): Promise<void> {
    const configuredStorePath = await config.getStorePath();
    const valid = Boolean(
      configuredStorePath && pathsEqual(configuredStorePath, data.destinationPath)
    );
    this.logSafely(
      `[migrate] 目标配置验证: source=${this.options.source}, id=${data.id}, ` +
        `phase=${data.phase}, category=${category}, valid=${valid}, ` +
        `configured=${configuredStorePath ?? 'missing'}, destination=${data.destinationPath}`,
      `migration-config-verification:${data.id}:${category}`
    );
    if (!valid) {
      throw new Error(
        `迁移配置未指向目标 Store，已保留迁移日志: ${configuredStorePath ?? 'missing'}`
      );
    }
  }

  private async updatePhase(
    journal: MigrationJournal,
    nextPhase: MigrationData['phase'],
    operation: string,
    trace: MigrationExecutionTrace
  ): Promise<MigrationData> {
    const before = journal.getData();
    trace.attemptedPhase = nextPhase;
    this.logSafely(
      `[migrate] 阶段切换开始: source=${this.options.source}, id=${before.id}, ` +
        `from=${before.phase}, to=${nextPhase}, operation=${operation}`,
      `migration-phase-attempt:${before.id}:${nextPhase}`
    );
    await journal.update(nextPhase);
    const after = journal.getData();
    trace.persistedPhase = after.phase;
    trace.attemptedPhase = undefined;
    this.logSafely(
      `[migrate] 阶段切换完成: source=${this.options.source}, id=${after.id}, ` +
        `from=${before.phase}, to=${after.phase}, operation=${operation}, persisted=true`,
      `migration-phase-persisted:${after.id}:${after.phase}`
    );
    return after;
  }

  private async logFailure(
    data: MigrationData,
    operation: string,
    trace: MigrationExecutionTrace,
    err: unknown
  ): Promise<void> {
    const [configuredStorePath, sourceIdentity, destinationIdentity, stagingIdentity] =
      await Promise.all([
        config.getStorePath().catch(() => undefined),
        inspectPathIdentity(data.sourcePath),
        inspectPathIdentity(data.destinationPath),
        inspectPathIdentity(data.stagingPath),
      ]);
    logResultSafely(
      () =>
        debug(
          `[migrate] 迁移执行失败: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, persistedPhase=${trace.persistedPhase}, ` +
            `attemptedPhase=${trace.attemptedPhase ?? 'none'}, persisted=${trace.attemptedPhase == null}, ` +
            `operation=${operation}, currentProject=${trace.currentProject ?? 'none'}, ` +
            `currentLinkPath=${trace.currentLinkPath ?? 'none'}, ` +
            `completedProjects=${trace.completedProjects}, completedLinkPaths=${trace.completedLinkPaths}, ` +
            `oldStore=${data.sourcePath}, ` +
            `newStore=${data.destinationPath}, staging=${data.stagingPath}, ` +
            `configured=${configuredStorePath ?? 'unavailable'}, sourceIdentity=${sourceIdentity}, ` +
            `destinationIdentity=${destinationIdentity}, stagingIdentity=${stagingIdentity}, ` +
            `message=${(err as Error).message}, journal=preserved, output=retry-forward`
        ),
      `migration-failure:${data.id}:${operation}`
    );
  }

  private async executeJournal(
    journal: MigrationJournal,
    knownRequiredSize?: number
  ): Promise<StoreMigrationExecutionResult> {
    let data = journal.getData();
    let operation = 'validate-journal';
    let updatedLinkCount = 0;
    const trace: MigrationExecutionTrace = {
      persistedPhase: data.phase,
      completedProjects: 0,
      completedLinkPaths: 0,
    };
    const { sourcePath, destinationPath, stagingPath } = data;
    const destinationParent = path.dirname(destinationPath);
    const expectedStagingPath = path.join(
      destinationParent,
      `.${path.basename(destinationPath)}.tanmi-dock-migrate-${data.id}`
    );

    try {
      if (isCatastrophicMigrationPath(sourcePath) || isCatastrophicMigrationPath(destinationPath)) {
        throw new Error('迁移日志不能指向文件系统根目录或用户主目录');
      }
      const configuredStorePath = await config.getStorePath();
      if (
        !configuredStorePath ||
        (!pathsEqual(configuredStorePath, sourcePath) &&
          !pathsEqual(configuredStorePath, destinationPath))
      ) {
        throw new Error(
          `迁移日志与当前 Store 配置不一致: configured=${configuredStorePath ?? 'missing'}, source=${sourcePath}, destination=${destinationPath}`
        );
      }
      if (
        path.resolve(stagingPath) !== path.resolve(expectedStagingPath) ||
        path.dirname(path.resolve(stagingPath)) !== path.resolve(destinationParent)
      ) {
        throw new Error(`迁移暂存目录无效: ${stagingPath}`);
      }
      if (isPathWithin(sourcePath, destinationPath) || isPathWithin(destinationPath, sourcePath)) {
        throw new Error('迁移日志中的新旧 Store 目录互相包含');
      }
      this.logSafely(
        `[migrate] 恢复或执行迁移: source=${this.options.source}, id=${data.id}, ` +
          `phase=${data.phase}, oldStore=${sourcePath}, newStore=${destinationPath}, ` +
          `staging=${stagingPath}, keepOld=${data.keepOld}, configured=${configuredStorePath}`,
        `migration-execution-start:${data.id}:${data.phase}`
      );

      operation = 'verify-source-identity';
      const sourceIdentity = await this.verifySourceIdentity(data);
      if (sourceIdentity === 'missing') {
        if (data.phase === 'linksUpdated' && !data.keepOld) {
          // 删除源目录后、记录 sourceRemoved 前发生中断时，只能依据持久目标身份继续。
          await this.verifyDestinationIdentity(data, 'source-missing-after-removal');
          await this.verifyConfiguredDestination(data, 'source-missing-after-removal');
          data = await this.updatePhase(
            journal,
            'sourceRemoved',
            'record-completed-source-removal',
            trace
          );
        } else if (data.phase !== 'sourceRemoved') {
          if (data.keepOld && data.phase === 'sourcePreserved') {
            throw new Error(`迁移要求保留旧 Store，但旧目录不存在: ${sourcePath}`);
          }
          throw new Error(`旧 Store 不存在，无法从 ${data.phase} 阶段恢复: ${sourcePath}`);
        }
      }

      if (
        sourceIdentity === 'valid' &&
        ['promoted', 'configSwitched', 'linksUpdating', 'linksUpdated', 'sourcePreserved'].includes(
          data.phase
        )
      ) {
        operation = `verify-resume-${data.phase}`;
        await this.verifyDestinationIdentity(data, `resume-${data.phase}`);
        await this.verifyDestinationAgainstSource(data, `resume-${data.phase}`);
      }

      if (data.phase === 'prepared' || data.phase === 'copying') {
        operation = 'estimate-copy-space';
        const estimate =
          knownRequiredSize == null ? await estimateMigrationSpace(sourcePath) : null;
        const requiredSize = knownRequiredSize ?? estimate?.amount?.bytes;
        if (requiredSize == null || estimate?.status === 'unknown') {
          throw new Error(`无法恢复迁移复制: ${estimate?.warnings.join('; ') || '容量未知'}`);
        }
        const freeSpace = await getFreeSpace(destinationParent);
        this.logSafely(
          `[migrate] 恢复复制空间检查: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, parent=${destinationParent}, required=${requiredSize}, ` +
            `available=${freeSpace}, allowed=${freeSpace >= requiredSize}`,
          `migration-copy-space:${data.id}`
        );
        if (freeSpace < requiredSize) {
          throw new Error(
            `恢复迁移时目标空间不足: 需要 ${formatSize(requiredSize)}，可用 ${formatSize(freeSpace)}`
          );
        }
        operation = 'prepare-staging-copy';
        await fs.rm(stagingPath, { recursive: true, force: true });
        data = await this.updatePhase(journal, 'copying', 'copy-to-staging', trace);
        this.notifyProgressSafely({ type: 'copy-started' });
        operation = 'copy-to-staging';
        await copyDirWithProgress(
          sourcePath,
          stagingPath,
          requiredSize,
          (copiedBytes, totalBytes) =>
            this.notifyProgressSafely({ type: 'copy-progress', copiedBytes, totalBytes }),
          migrationCopyOptions(sourcePath, destinationPath)
        );
        if (requiredSize > 0) {
          this.notifyProgressSafely({
            type: 'copy-progress',
            copiedBytes: requiredSize,
            totalBytes: requiredSize,
          });
        }
        operation = 'verify-staging-copy';
        const verification = await verifyCopiedDirectory(
          sourcePath,
          stagingPath,
          migrationCopyOptions(sourcePath, destinationPath)
        );
        this.logSafely(
          `[migrate] 暂存复制验证返回: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, oldStore=${sourcePath}, staging=${stagingPath}, ` +
            `valid=${verification.valid}, error=${verification.error ?? 'none'}`,
          `migration-staging-verification:${data.id}`
        );
        if (!verification.valid) throw new Error(`迁移复制验证失败: ${verification.error}`);
        data = await this.updatePhase(journal, 'copied', 'staging-copy-verified', trace);
      }

      if (data.phase === 'copied' || data.phase === 'promoting') {
        operation = 'promote-staging';
        data = await this.updatePhase(journal, 'promoting', 'promote-staging', trace);
        const state = await this.destinationState(sourcePath, destinationPath);
        this.logSafely(
          `[migrate] 目标目录状态: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, state=${state}, destination=${destinationPath}`,
          `migration-destination-state:${data.id}`
        );
        if (state === 'conflict') {
          throw new Error(`迁移目标包含非本次复制内容，已保留现场: ${destinationPath}`);
        }
        if (state !== 'valid') {
          if (state === 'empty') await fs.rmdir(destinationPath);
          await fs.rename(stagingPath, destinationPath);
        } else {
          await fs.rm(stagingPath, { recursive: true, force: true });
        }
        const destinationStat = await fs.stat(destinationPath);
        if (!destinationStat.isDirectory()) {
          throw new Error(`迁移目标不是目录，无法记录目标身份: ${destinationPath}`);
        }
        this.logSafely(
          `[migrate] 目标提升完成: source=${this.options.source}, id=${data.id}, ` +
            `previousState=${state}, destination=${destinationPath}, ` +
            `device=${destinationStat.dev}, inode=${destinationStat.ino}, action=mark-promoted`,
          `migration-destination-promoted:${data.id}`
        );
        trace.attemptedPhase = 'promoted';
        await journal.markPromoted(destinationStat.dev, destinationStat.ino);
        data = journal.getData();
        trace.persistedPhase = data.phase;
        trace.attemptedPhase = undefined;
        this.logSafely(
          `[migrate] 目标提升状态保存: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, device=${data.destinationDevice}, inode=${data.destinationInode}, persisted=true`,
          `migration-promoted-state-persisted:${data.id}`
        );
      }

      if (data.phase === 'promoted') {
        operation = 'switch-store-config';
        const beforeStorePath = await config.getStorePath();
        this.logSafely(
          `[migrate] 配置切换开始: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, from=${beforeStorePath ?? 'missing'}, to=${destinationPath}, ` +
            'module=config.setStorePath',
          `migration-config-switch-start:${data.id}`
        );
        await config.setStorePath(destinationPath);
        data = await this.updatePhase(journal, 'configSwitched', 'switch-store-config', trace);
        this.logSafely(
          `[migrate] 配置切换完成: source=${this.options.source}, id=${data.id}, ` +
            `from=${beforeStorePath ?? 'missing'}, store=${destinationPath}, ` +
            `phase=${data.phase}, output=continue`,
          `migration-config-switched:${data.id}`
        );
      }

      if (data.phase === 'configSwitched' || data.phase === 'linksUpdating') {
        operation = 'update-project-links';
        data = await this.updatePhase(journal, 'linksUpdating', 'update-project-links', trace);
        this.notifyProgressSafely({ type: 'project-links-started' });
        const projects = this.registry.listProjects();
        this.logSafely(
          `[migrate] 项目链接更新开始: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, projects=${projects.length}, oldStore=${sourcePath}, ` +
            `newStore=${destinationPath}`,
          `migration-project-links-start:${data.id}`
        );
        for (const project of projects) {
          trace.currentProject = project.path;
          trace.currentLinkPath = undefined;
          let updatedCount = 0;
          const visited = new Set<string>();
          this.logSafely(
            `[migrate] 项目链接更新输入: source=${this.options.source}, id=${data.id}, ` +
              `project=${project.path}, dependencies=${project.dependencies.length}`,
            `migration-project-links-input:${data.id}:${project.path}`
          );
          for (const dep of project.dependencies) {
            const localPath = path.join(project.path, dep.linkedPath);
            if (visited.has(localPath)) continue;
            visited.add(localPath);
            trace.currentLinkPath = localPath;
            this.logSafely(
              `[migrate] 项目链接路径调用: source=${this.options.source}, id=${data.id}, ` +
                `project=${project.path}, localPath=${localPath}, oldStore=${sourcePath}, ` +
                `newStore=${destinationPath}, module=rewriteInternalSymlinks`,
              `migration-project-link-call:${data.id}:${localPath}`
            );
            const count = await rewriteInternalSymlinks(localPath, sourcePath, destinationPath);
            updatedCount += count;
            updatedLinkCount += count;
            trace.completedLinkPaths += 1;
            this.logSafely(
              `[migrate] 项目链接路径返回: source=${this.options.source}, id=${data.id}, ` +
                `project=${project.path}, localPath=${localPath}, updated=${count}, ` +
                `completedLinkPaths=${trace.completedLinkPaths}, output=link-state-preserved`,
              `migration-project-link-result:${data.id}:${trace.completedLinkPaths}`
            );
          }
          this.logSafely(
            `[migrate] 项目链接更新返回: source=${this.options.source}, id=${data.id}, ` +
              `project=${project.path}, visitedPaths=${visited.size}, updated=${updatedCount}, ` +
              `output=project-links-preserved`,
            `migration-project-links-result:${data.id}:${project.path}`
          );
          this.notifyProgressSafely({
            type: 'project-links-updated',
            projectPath: project.path,
            updatedCount,
          });
          trace.completedProjects += 1;
        }
        trace.currentProject = undefined;
        trace.currentLinkPath = undefined;
        data = await this.updatePhase(journal, 'linksUpdated', 'project-links-updated', trace);
        this.logSafely(
          `[migrate] 项目链接更新完成: source=${this.options.source}, id=${data.id}, ` +
            `projects=${projects.length}, updatedLinks=${updatedLinkCount}, phase=${data.phase}`,
          `migration-project-links-complete:${data.id}`
        );
      }

      if (data.phase === 'linksUpdated') {
        operation = 'handle-source-directory';
        await this.verifyDestinationIdentity(data, 'before-source-handling');
        await this.verifyDestinationAgainstSource(data, 'before-source-removal');
        await this.verifySourceIdentity(data);
        await this.verifyConfiguredDestination(data, 'before-source-handling');
        this.notifyProgressSafely({ type: 'source-handling', keepOld: data.keepOld });
        this.logSafely(
          `[migrate] 旧目录处理开始: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, oldStore=${sourcePath}, keepOld=${data.keepOld}, ` +
            `action=${data.keepOld ? 'preserve' : 'remove'}`,
          `migration-source-handling-start:${data.id}`
        );
        if (data.keepOld) {
          data = await this.updatePhase(journal, 'sourcePreserved', 'preserve-source', trace);
        } else {
          await fs.rm(sourcePath, { recursive: true, force: true });
          data = await this.updatePhase(journal, 'sourceRemoved', 'remove-source', trace);
        }
        this.logSafely(
          `[migrate] 旧目录处理完成: source=${this.options.source}, id=${data.id}, ` +
            `phase=${data.phase}, keepOld=${data.keepOld}, oldStore=${sourcePath}, persisted=true`,
          `migration-source-handled:${data.id}:${data.phase}`
        );
      }

      if (data.phase === 'sourcePreserved' || data.phase === 'sourceRemoved') {
        operation = 'complete-migration';
        await this.verifyDestinationIdentity(data, 'before-completion');
        await this.verifyConfiguredDestination(data, 'before-completion');
        const finalSourceIdentity = await this.verifySourceIdentity(data);
        if (data.phase === 'sourcePreserved') {
          if (!data.keepOld || finalSourceIdentity !== 'valid') {
            throw new Error(`迁移未满足保留旧 Store 的完成条件: ${sourcePath}`);
          }
          await this.verifyDestinationAgainstSource(data, 'before-completion');
        } else if (data.keepOld || finalSourceIdentity !== 'missing') {
          throw new Error(`迁移未满足删除旧 Store 的完成条件: ${sourcePath}`);
        }
        await journal.complete();
        this.notifyProgressSafely({ type: 'completed' });
        logResultSafely(
          () =>
            debug(
              `[migrate] 迁移完成: source=${this.options.source}, id=${data.id}, ` +
                `finalPhase=${data.phase}, oldStore=${sourcePath}, newStore=${destinationPath}, ` +
                `configured=${destinationPath}, updatedLinks=${updatedLinkCount}, ` +
                `sourceResult=${data.phase === 'sourcePreserved' ? 'preserved' : 'removed'}, ` +
                'journal=removed, output=completed'
            ),
          `migration-completed:${data.id}`
        );
      }

      return {
        migrationId: data.id,
        sourcePath,
        destinationPath,
        keepOld: data.keepOld,
        updatedLinkCount,
        sourceResult: data.phase === 'sourcePreserved' ? 'preserved' : 'removed',
      };
    } catch (err) {
      data = journal.getData();
      await this.logFailure(data, operation, trace, err);
      throw err;
    }
  }
}

export async function recoverPendingStoreMigrations(
  registry: RegistryManager,
  options: StoreMigrationCoordinatorOptions
): Promise<number> {
  return new StoreMigrationCoordinator(registry, options).recoverPending();
}
