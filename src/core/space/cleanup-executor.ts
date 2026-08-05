import fs from 'fs/promises';
import path from 'path';
import type RegistryManager from '../registry.js';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from '../platform.js';
import { debug, error, info, warn } from '../../utils/logger.js';
import { CleanupJournal } from './cleanup-journal.js';
import { findUnknownIntegrityStores } from '../store-integrity.js';
import { isPathInsideStore, measureDirectory, pathExists } from './meter.js';
import { createSpaceAmount } from './types.js';
import type {
  CleanupExecutionResult,
  CleanupExecutionOptions,
  CleanupGroupPlan,
  CleanupGroupResult,
  CleanupPlan,
  SpaceAmount,
} from './types.js';

export interface PreparedCleanupExecution {
  readonly plan: CleanupPlan;
  readonly journal: CleanupJournal;
}

function sumReleased(amounts: SpaceAmount[]): SpaceAmount {
  const bytes = amounts.reduce((sum, amount) => sum + amount.bytes, 0);
  const quality = amounts.some((amount) => amount.quality === 'partial')
    ? 'partial'
    : amounts.some((amount) => amount.quality !== 'exact')
      ? 'approximate'
      : 'exact';
  const basis = amounts.every((amount) => amount.basis === 'allocated') ? 'allocated' : 'logical';
  return createSpaceAmount(bytes, basis, quality);
}

function preparedPlanMatchesJournal(
  plan: CleanupPlan,
  journal: CleanupJournal
): boolean {
  const data = journal.getData();
  if (
    data.planId !== plan.id ||
    path.resolve(data.storePath) !== path.resolve(plan.storePath) ||
    data.reason !== plan.reason ||
    data.allowUnknownIntegrityVersion !== plan.allowUnknownIntegrityVersion ||
    data.groups.length !== plan.groups.length
  ) {
    return false;
  }
  return plan.groups.every((group, index) => {
    const recorded = data.groups[index];
    return (
      recorded.id.libName === group.id.libName &&
      recorded.id.commit === group.id.commit &&
      recorded.platform === group.platform &&
      (recorded.targetPath === undefined
        ? group.targetPath === undefined
        : group.targetPath !== undefined &&
          path.resolve(recorded.targetPath) === path.resolve(group.targetPath)) &&
      recorded.libraryKey === group.libraryKey &&
      recorded.deleteKind === group.deleteKind &&
      recorded.requireUnreferenced === group.requireUnreferenced &&
      recorded.expectedRelease !== undefined &&
      recorded.expectedRelease.bytes === group.expectedRelease.bytes &&
      recorded.expectedRelease.basis === group.expectedRelease.basis &&
      recorded.expectedRelease.quality === group.expectedRelease.quality &&
      recorded.expectedRelease.observedAt === group.expectedRelease.observedAt &&
      recorded.expectedRelease.capturedAt === group.expectedRelease.capturedAt &&
      recorded.expectedRelease.reason === group.expectedRelease.reason &&
      recorded.storeKeys.length === group.storeKeys.length &&
      recorded.storeKeys.every((storeKey, keyIndex) => storeKey === group.storeKeys[keyIndex])
    );
  });
}

async function removeEmptyLibraryDirectory(storePath: string, libName: string): Promise<void> {
  const libraryPath = path.join(storePath, libName);
  try {
    const remaining = await fs.readdir(libraryPath);
    if (remaining.length === 0) {
      await fs.rm(libraryPath, { recursive: true, force: true });
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      warn(
        `[space] 检查空库目录失败，已保留目录: path=${libraryPath}, error=${(err as Error).message}`
      );
    }
  }
}

async function removeEmptyCommitDirectory(
  storePath: string,
  libName: string,
  commit: string
): Promise<void> {
  const commitPath = path.join(storePath, libName, commit);
  try {
    const remaining = await fs.readdir(commitPath);
    if (remaining.length === 0) await fs.rm(commitPath, { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      warn(
        `[space] 检查空版本目录失败，已保留目录: path=${commitPath}, error=${(err as Error).message}`
      );
    }
  }
}

export class CleanupExecutor {
  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly options: { journalDir?: string } = {}
  ) {}

  private registryOnlyPhysicalPath(
    id: { libName: string; commit: string },
    platform?: string
  ): string {
    return platform
      ? path.join(
          this.storePath,
          id.libName,
          id.commit,
          platform === GENERAL_PLATFORM || platform === SHARED_PLATFORM ? SHARED_PLATFORM : platform
        )
      : path.join(this.storePath, id.libName, id.commit);
  }

  private async validateGroup(
    plan: CleanupPlan,
    group: CleanupGroupPlan,
    executionOptions?: CleanupExecutionOptions
  ): Promise<void> {
    if (path.resolve(plan.storePath) !== path.resolve(this.storePath)) {
      throw new Error(`清理计划的 Store 目录与当前配置不一致: ${plan.storePath}`);
    }
    const unknownIntegrity = findUnknownIntegrityStores(
      this.registry,
      group.id.libName,
      group.id.commit
    );
    const canRemoveUnknownIntegrity =
      plan.reason === 'reset' && plan.allowUnknownIntegrityVersion === true;
    if (unknownIntegrity.length > 0 && !canRemoveUnknownIntegrity) {
      throw new Error(
        `清理目标使用未知完整性版本，整个库版本已保留: ` +
          `${group.id.libName}/${group.id.commit}; entries=${unknownIntegrity
            .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
            .join(',')}`
      );
    }
    if (unknownIntegrity.length > 0) {
      debug(
        `[space] reset 显式覆盖未知完整性保护: plan=${plan.id}, ` +
          `lib=${group.id.libName}, commit=${group.id.commit}, entries=${unknownIntegrity
            .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
            .join(',')}, action=continue-reset`
      );
    }
    if (group.targetPath && !isPathInsideStore(this.storePath, group.targetPath)) {
      throw new Error(`拒绝删除 Store 目录外的目标: ${group.targetPath}`);
    }
    if (group.expectedRelease.quality === 'partial') {
      throw new Error(
        `清理目标的计划测量未完成，拒绝删除: ${group.targetPath ?? `${group.id.libName}/${group.id.commit}`}: ${group.expectedRelease.reason ?? 'unknown'}`
      );
    }
    if (group.targetPath) {
      const currentMeasurement = await measureDirectory(group.targetPath, {
        preferredBasis: 'allocated',
        symlinkPolicy: 'preserve',
      });
      debug(
        `[space] 删除前目标复核: plan=${plan.id}, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${group.targetPath}, bytes=${currentMeasurement.bytes}, basis=${currentMeasurement.basis}, quality=${currentMeasurement.quality}, reason=${currentMeasurement.reason ?? 'none'}`
      );
      if (currentMeasurement.quality === 'partial') {
        throw new Error(
          `删除前空间测量未完成，已保留目标: ${group.targetPath}: ${currentMeasurement.reason ?? 'unknown'}`
        );
      }
      if (
        currentMeasurement.bytes !== group.expectedRelease.bytes ||
        currentMeasurement.basis !== group.expectedRelease.basis ||
        currentMeasurement.quality !== group.expectedRelease.quality
      ) {
        throw new Error(
          `清理目标在计划后发生变化，已保留目标: ${group.targetPath}: ` +
            `plannedBytes=${group.expectedRelease.bytes}, currentBytes=${currentMeasurement.bytes}, ` +
            `plannedBasis=${group.expectedRelease.basis}, currentBasis=${currentMeasurement.basis}, ` +
            `plannedQuality=${group.expectedRelease.quality}, currentQuality=${currentMeasurement.quality}`
        );
      }
    } else if (group.deleteKind === 'registry-only') {
      const physicalTarget = this.registryOnlyPhysicalPath(group.id, group.platform);
      const exists = await pathExists(physicalTarget);
      debug(
        `[space] Registry-only 目标复核: plan=${plan.id}, lib=${group.id.libName}, ` +
          `commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${physicalTarget}, exists=${exists}`
      );
      if (exists) {
        throw new Error(`Registry-only 目标重新出现，已保留登记: ${physicalTarget}`);
      }
    }
    if (group.requireUnreferenced) {
      const referenced = group.storeKeys.filter((key) => {
        const entry = this.registry.getStore(key);
        return entry && entry.usedBy.length > 0;
      });
      if (referenced.length > 0) {
        throw new Error(`目标重新产生项目引用: ${referenced.join(', ')}`);
      }
    }
    await executionOptions?.validateGroup?.(group);
  }

  private removeRegistryData(plan: CleanupPlan, group: CleanupGroupPlan): CleanupGroupResult {
    const mutationAuthorization = {
      reason: plan.reason === 'reset' ? ('reset' as const) : undefined,
      allowUnknownIntegrityVersion: plan.allowUnknownIntegrityVersion,
    };
    const removedStoreKeys: string[] = [];
    for (const key of group.storeKeys) {
      if (this.registry.getStore(key)) {
        this.registry.removeStore(key, mutationAuthorization);
        removedStoreKeys.push(key);
      }
    }
    let removedLibraryKey: string | undefined;
    if (group.libraryKey && this.registry.getLibrary(group.libraryKey)) {
      this.registry.removeLibrary(group.libraryKey, mutationAuthorization);
      removedLibraryKey = group.libraryKey;
    } else {
      const libraryKey = this.registry.getLibraryKey(group.id.libName, group.id.commit);
      const library = this.registry.getLibrary(libraryKey);
      if (library) {
        const reconciled = this.registry.reconcileLibraryFromStores(library);
        debug(
          `[space] 清理后库级登记协调: lib=${group.id.libName}, commit=${group.id.commit}, ` +
            `removed=${removedStoreKeys.join(',') || 'none'}, ` +
            `platforms=${reconciled?.platforms.join(',') || 'none'}, ` +
            `size=${reconciled?.size ?? 'none'}`
        );
      }
    }
    return {
      id: group.id,
      platform: group.platform,
      released: group.expectedRelease,
      removedStoreKeys,
      removedLibraryKey,
    };
  }

  /** 在任何 Store 删除前持久化完整清理意图。 */
  async prepare(
    plan: CleanupPlan,
    options: { deferredUntilProjectReferencesRemoved?: boolean } = {}
  ): Promise<PreparedCleanupExecution> {
    const journal = await CleanupJournal.create(plan, this.options.journalDir, options);
    debug(
      `[space] 清理计划已持久化: plan=${plan.id}, reason=${plan.reason}, ` +
        `groups=${plan.groups.length}, ` +
        `deferredUntilProjectReferencesRemoved=${options.deferredUntilProjectReferencesRemoved === true}`
    );
    return { plan, journal };
  }

  /** 项目事务回滚后取消尚未开始的清理计划。 */
  async discardPrepared(prepared: PreparedCleanupExecution): Promise<void> {
    const data = prepared.journal.getData();
    if (data.groups.some((group) => group.state !== 'prepared')) {
      throw new Error(`清理计划已经开始执行，拒绝取消: ${data.planId}`);
    }
    await prepared.journal.complete();
    debug(`[space] 未执行清理计划已取消: plan=${data.planId}, state=discarded`);
  }

  async execute(
    plan: CleanupPlan,
    executionOptions?: CleanupExecutionOptions
  ): Promise<CleanupExecutionResult> {
    const prepared = await this.prepare(plan);
    return this.executePrepared(prepared, executionOptions);
  }

  /** 执行已经持久化的清理计划，调用时不会创建第二份日志。 */
  async executePrepared(
    prepared: PreparedCleanupExecution,
    executionOptions?: CleanupExecutionOptions
  ): Promise<CleanupExecutionResult> {
    const { plan, journal } = prepared;
    if (!preparedPlanMatchesJournal(plan, journal)) {
      throw new Error(`清理计划与持久日志不一致: ${plan.id}`);
    }
    debug(
      `[space] 清理执行开始: plan=${plan.id}, reason=${plan.reason}, store=${plan.storePath}, groups=${plan.groups.length}, expected=${plan.expectedRelease.bytes}`
    );
    const succeeded: CleanupGroupResult[] = [];
    const failed: CleanupExecutionResult['failed'] = [];

    for (let index = 0; index < plan.groups.length; index++) {
      const group = plan.groups[index];
      let currentState = 'prepared';
      try {
        await this.validateGroup(plan, group, executionOptions);
        await journal.updateGroup(index, 'deleting');
        currentState = 'deleting';
        debug(
          `[space] 清理组状态: plan=${plan.id}, index=${index}, state=deleting, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${group.targetPath ?? 'registry-only'}`
        );

        if (group.targetPath) {
          await fs.rm(group.targetPath, { recursive: true, force: true });
          const stillExists = await pathExists(group.targetPath);
          debug(
            `[space] 文件删除返回: plan=${plan.id}, index=${index}, target=${group.targetPath}, existsAfterDelete=${stillExists}`
          );
          if (stillExists) {
            throw new Error(`删除后目标仍然存在: ${group.targetPath}`);
          }
        }
        await journal.updateGroup(index, 'filesRemoved');
        currentState = 'filesRemoved';

        const result = this.removeRegistryData(plan, group);
        debug(
          `[space] 注册更新准备: plan=${plan.id}, index=${index}, removedStoreKeys=${result.removedStoreKeys.join(',') || 'none'}, removedLibraryKey=${result.removedLibraryKey ?? 'none'}`
        );
        await this.registry.save({
          reason: plan.reason === 'reset' ? 'reset' : undefined,
          allowUnknownIntegrityVersion: plan.allowUnknownIntegrityVersion,
        });
        debug(`[space] 注册保存完成: plan=${plan.id}, index=${index}, state=registrySaved`);
        await journal.updateGroup(index, 'registrySaved');
        currentState = 'registrySaved';
        await removeEmptyCommitDirectory(this.storePath, group.id.libName, group.id.commit);
        await removeEmptyLibraryDirectory(this.storePath, group.id.libName);
        succeeded.push(result);
        info(
          `[space] 清理组完成: plan=${plan.id}, lib=${group.id.libName}, commit=${group.id.commit.slice(0, 8)}, platform=${group.platform ?? 'all'}, released=${group.expectedRelease.bytes}`
        );
      } catch (err) {
        const message = (err as Error).message;
        error(
          `[space] 清理组失败: plan=${plan.id}, index=${index}, state=${currentState}, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, error=${message}`
        );
        if (currentState !== 'prepared') {
          // 删除可能已经部分发生，保留日志并在下一次从 deleting 状态继续执行。
          throw err;
        }
        await journal.updateGroup(index, 'failed', message).catch(() => {});
        failed.push({
          id: group.id,
          platform: group.platform,
          state: currentState,
          message,
        });
      }
    }
    await journal.complete();
    const status = failed.length === 0 ? 'completed' : succeeded.length > 0 ? 'partial' : 'failed';
    const released = sumReleased(succeeded.map((result) => result.released));
    debug(
      `[space] 清理执行完成: plan=${plan.id}, status=${status}, succeeded=${succeeded.length}, failed=${failed.length}, released=${released.bytes}`
    );
    return { planId: plan.id, status, released, succeeded, failed };
  }

  async recoverPending(): Promise<number> {
    const inspection = await CleanupJournal.inspectPending(this.options.journalDir);
    if (inspection.corruptedFiles.length > 0) {
      error(
        `[space] 清理恢复已停止: journalDir=${this.options.journalDir ?? 'default'}, ` +
          `corrupted=${inspection.corruptedFiles.join(',')}, ` +
          'state=unreadable, action=keep-journals-and-stop'
      );
      throw new Error(`清理日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    const journals = inspection.journals;
    debug(
      `[space] 清理恢复扫描完成: journalDir=${this.options.journalDir ?? 'default'}, ` +
        `pending=${journals.length}, corrupted=0, action=${journals.length > 0 ? 'recover' : 'continue'}`
    );
    let recovered = 0;
    for (const journal of journals) {
      const data = journal.getData();
      if (path.resolve(data.storePath) !== path.resolve(this.storePath)) {
        warn(
          `[space] 跳过清理恢复: plan=${data.planId}, journalStore=${data.storePath}, currentStore=${this.storePath}`
        );
        continue;
      }
      const protectedGroups = data.groups.flatMap((group) => {
        const entries = findUnknownIntegrityStores(
          this.registry,
          group.id.libName,
          group.id.commit
        );
        return entries.length > 0 ? [{ group, entries }] : [];
      });
      const canRemoveUnknownIntegrity =
        data.reason === 'reset' && data.allowUnknownIntegrityVersion === true;
      if (protectedGroups.length > 0 && !canRemoveUnknownIntegrity) {
        error(
          `[space] 清理恢复已停止: plan=${data.planId}, reason=${data.reason}, ` +
            `protected=${protectedGroups
              .map(
                ({ group, entries }) =>
                  `${group.id.libName}/${group.id.commit}[${entries
                    .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
                    .join(',')}]`
              )
              .join(';')}, action=keep-registry-and-journal`
        );
        continue;
      }
      if (protectedGroups.length > 0) {
        debug(
          `[space] reset 恢复显式覆盖未知完整性保护: plan=${data.planId}, ` +
            `protected=${protectedGroups
              .map(
                ({ group, entries }) =>
                  `${group.id.libName}/${group.id.commit}[${entries
                    .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
                    .join(',')}]`
              )
              .join(';')}, action=continue-reset-recovery`
        );
      }
      debug(`[space] 清理恢复开始: plan=${data.planId}, groups=${data.groups.length}`);
      let canComplete = true;
      for (const group of data.groups) {
        if (group.targetPath && !isPathInsideStore(this.storePath, group.targetPath)) {
          error(`[space] 清理恢复目标越界: plan=${data.planId}, target=${group.targetPath}`);
          canComplete = false;
          break;
        }
        if (group.state === 'registrySaved' || group.state === 'failed') continue;
        if (group.state === 'prepared') {
          const storeKeys = new Set(group.storeKeys);
          const referencingProjects = this.registry.listProjects().filter(
            (project) =>
              project.dependencies.some(
                (dependency) =>
                  dependency.libName === group.id.libName &&
                  dependency.commit === group.id.commit
              ) ||
              project.implicitStoreReferences?.some((reference) =>
                reference.storeKeys.some((storeKey) => storeKeys.has(storeKey))
              )
          );
          if (
            !data.deferredUntilProjectReferencesRemoved ||
            referencingProjects.length > 0
          ) {
            await journal.updateGroup(
              group.index,
              'failed',
              data.deferredUntilProjectReferencesRemoved
                ? `项目提交未完成或仍有引用: ${referencingProjects.map((project) => project.path).join(',')}`
                : '恢复时清理尚未开始，保留注册记录'
            );
            warn(
              `[space] 清理恢复保留未执行组: plan=${data.planId}, index=${group.index}, ` +
                `lib=${group.id.libName}, commit=${group.id.commit}, ` +
                `platform=${group.platform ?? 'all'}, state=prepared, ` +
                `projects=${referencingProjects.map((project) => project.path).join(',') || 'none'}, ` +
                `action=keep-registry`
            );
            continue;
          }
          if (
            group.deleteKind === undefined ||
            group.requireUnreferenced === undefined ||
            group.expectedRelease === undefined
          ) {
            await journal.updateGroup(
              group.index,
              'failed',
              '清理日志缺少完整删除条件，保留 Store 与登记'
            );
            warn(
              `[space] 清理恢复缺少删除条件: plan=${data.planId}, index=${group.index}, ` +
                `lib=${group.id.libName}, commit=${group.id.commit}, ` +
                `platform=${group.platform ?? 'all'}, state=prepared, action=keep-store-and-registry`
            );
            continue;
          }
          await this.validateGroup(
            {
              id: data.planId,
              storePath: data.storePath,
              reason: data.reason,
              allowUnknownIntegrityVersion: data.allowUnknownIntegrityVersion === true,
              createdAt: data.createdAt,
              groups: [],
              expectedRelease: group.expectedRelease,
              warnings: [],
            },
            {
              id: group.id,
              deleteKind: group.deleteKind,
              platform: group.platform,
              targetPath: group.targetPath,
              storeKeys: group.storeKeys,
              libraryKey: group.libraryKey,
              expectedRelease: group.expectedRelease,
              requireUnreferenced: group.requireUnreferenced,
              preconditions: [],
            }
          );
          await journal.updateGroup(group.index, 'deleting');
          debug(
            `[space] 清理恢复确认项目提交: plan=${data.planId}, index=${group.index}, ` +
              `lib=${group.id.libName}, commit=${group.id.commit}, ` +
              `platform=${group.platform ?? 'all'}, state=deleting, projects=none`
          );
        }
        const verificationPath =
          group.targetPath ?? this.registryOnlyPhysicalPath(group.id, group.platform);
        let targetStillExists = await pathExists(verificationPath);
        if (group.state === 'deleting') {
          if (targetStillExists && group.targetPath) {
            debug(
              `[space] 清理恢复继续删除: plan=${data.planId}, index=${group.index}, ` +
                `target=${group.targetPath}, state=deleting`
            );
            await fs.rm(group.targetPath, { recursive: true, force: true });
            targetStillExists = await pathExists(group.targetPath);
            debug(
              `[space] 清理恢复删除返回: plan=${data.planId}, index=${group.index}, ` +
                `target=${group.targetPath}, existsAfterDelete=${targetStillExists}`
            );
          }
          if (targetStillExists) {
            error(
              `[space] 清理恢复无法确认文件删除: plan=${data.planId}, index=${group.index}, ` +
                `target=${verificationPath}, state=deleting, action=keep-registry-and-journal`
            );
            canComplete = false;
            break;
          }
          await journal.updateGroup(group.index, 'filesRemoved');
          debug(
            `[space] 清理恢复状态推进: plan=${data.planId}, index=${group.index}, ` +
              `state=filesRemoved, target=${verificationPath}`
          );
        } else if (targetStillExists) {
          error(
            `[space] 清理恢复发现目标重新出现: plan=${data.planId}, index=${group.index}, ` +
              `target=${verificationPath}, state=${group.state}, action=keep-registry-and-journal`
          );
          canComplete = false;
          break;
        }
        const mutationAuthorization = {
          reason: data.reason === 'reset' ? ('reset' as const) : undefined,
          allowUnknownIntegrityVersion: data.allowUnknownIntegrityVersion,
        };
        for (const key of group.storeKeys) {
          this.registry.removeStore(key, mutationAuthorization);
        }
        if (group.libraryKey) {
          this.registry.removeLibrary(group.libraryKey, mutationAuthorization);
        } else {
          const libraryKey = this.registry.getLibraryKey(group.id.libName, group.id.commit);
          const library = this.registry.getLibrary(libraryKey);
          if (library) this.registry.reconcileLibraryFromStores(library);
        }
        await this.registry.save({
          reason: data.reason === 'reset' ? 'reset' : undefined,
          allowUnknownIntegrityVersion: data.allowUnknownIntegrityVersion,
        });
        await journal.updateGroup(group.index, 'registrySaved');
        recovered++;
        info(
          `[space] 清理恢复完成组: plan=${data.planId}, lib=${group.id.libName}, commit=${group.id.commit.slice(0, 8)}, platform=${group.platform ?? 'all'}`
        );
      }
      if (canComplete) await journal.complete();
    }
    return recovered;
  }
}
