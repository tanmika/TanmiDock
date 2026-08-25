import fs from 'fs/promises';
import path from 'path';
import type RegistryManager from '../registry.js';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from '../platform.js';
import { debug, error, info, warn } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import { CleanupJournal } from './cleanup-journal.js';
import type { CleanupJournalData, CleanupJournalGroup } from './cleanup-journal.js';
import { findUnknownIntegrityStores } from '../store-integrity.js';
import { isPathInsideStore, measureDirectory, pathExists } from './meter.js';
import { createSpaceAmount } from './types.js';
import type {
  CleanupExecutionResult,
  CleanupGroupFailure,
  CleanupInterruptedExecution,
  CleanupExecutionOptions,
  CleanupGroupPlan,
  CleanupGroupResult,
  CleanupPlan,
  SpaceAmount,
} from './types.js';

/** 文件删除已经开始后的异常需要把成功组、失败组和保留日志交给上层。 */
export class CleanupExecutionError extends Error {
  constructor(
    message: string,
    readonly execution: CleanupInterruptedExecution,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'CleanupExecutionError';
  }
}

/** 清理日志只能由其记录的 Store 恢复，避免在配置切换后把删除授权应用到其他目录。 */
export class CleanupStoreOwnershipError extends Error {
  constructor(
    readonly ownership: {
      planId: string;
      recordedStorePath: string;
      currentStorePath: string;
      groups: Array<{ index: number; state: CleanupJournalGroup['state']; targetPath?: string }>;
    }
  ) {
    super(
      `清理日志属于其他 Store，已停止写入: plan=${ownership.planId}, ` +
        `recorded=${ownership.recordedStorePath}, current=${ownership.currentStorePath}`
    );
    this.name = 'CleanupStoreOwnershipError';
  }
}

/** Registry 保存与重新读取同时失败时保留两段异常，避免后续诊断丢失真实状态。 */
class CleanupRegistrySynchronizationError extends Error {
  readonly registryState = 'uncertain' as const;

  constructor(
    readonly saveError: Error,
    readonly reloadError: Error
  ) {
    super(
      `Registry 保存失败且重新读取失败: save=${saveError.message}; reload=${reloadError.message}`,
      { cause: saveError }
    );
    this.name = 'CleanupRegistrySynchronizationError';
  }
}

/** Registry 保存失败但磁盘状态已经重新读取，调用方无需再次读取。 */
class CleanupRegistrySaveError extends Error {
  readonly registryState = 'reloaded' as const;

  constructor(saveError: Error) {
    super(saveError.message, { cause: saveError });
    this.name = 'CleanupRegistrySaveError';
  }
}

export interface PreparedCleanupExecution {
  readonly plan: CleanupPlan;
  readonly journal: CleanupJournal;
}

interface CleanupPlanPreflightFailure {
  readonly groupIndex: number;
  readonly failure: CleanupGroupFailure;
  readonly cause: Error;
}

const logResultSafely = createSafeResultLogger('space');

function registryStateAfterInterruption(
  err: unknown,
  committed: boolean
): CleanupInterruptedExecution['registryState'] {
  if (err instanceof CleanupRegistrySynchronizationError) return 'uncertain';
  if (committed) return 'committed';
  return err instanceof CleanupRegistrySaveError ? 'reloaded' : 'unchanged';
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

function preparedPlanMatchesJournal(plan: CleanupPlan, journal: CleanupJournal): boolean {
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
      logResultSafely(
        () =>
          warn(
            `[space] 检查空库目录失败，已保留目录: path=${libraryPath}, error=${(err as Error).message}`
          ),
        `cleanup-empty-library:${libraryPath}`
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
      logResultSafely(
        () =>
          warn(
            `[space] 检查空版本目录失败，已保留目录: path=${commitPath}, error=${(err as Error).message}`
          ),
        `cleanup-empty-commit:${commitPath}`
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
    executionOptions?: CleanupExecutionOptions,
    targetState: 'planned' | 'absent' | 'either' = 'planned'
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
      logResultSafely(
        () =>
          debug(
            `[space] reset 显式覆盖未知完整性保护: plan=${plan.id}, ` +
              `lib=${group.id.libName}, commit=${group.id.commit}, entries=${unknownIntegrity
                .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
                .join(',')}, action=continue-reset`
          ),
        `cleanup-validate-unknown-integrity:${plan.id}:${group.id.libName}:${group.id.commit}`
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
    if (group.targetPath && targetState !== 'absent') {
      const targetExists = await pathExists(group.targetPath);
      if (!targetExists && targetState === 'either') {
        // deleting 状态允许上一次进程已经完成文件删除，后续只需补 Registry。
      } else {
        const currentMeasurement = await measureDirectory(group.targetPath, {
          preferredBasis: 'allocated',
          symlinkPolicy: 'preserve',
        });
        logResultSafely(
          () =>
            debug(
              `[space] 删除前目标复核: plan=${plan.id}, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${group.targetPath}, bytes=${currentMeasurement.bytes}, basis=${currentMeasurement.basis}, quality=${currentMeasurement.quality}, reason=${currentMeasurement.reason ?? 'none'}`
            ),
          `cleanup-validate-measurement:${plan.id}:${group.id.libName}:${group.id.commit}:${group.platform ?? 'all'}`
        );
        if (currentMeasurement.quality === 'partial') {
          throw new Error(
            `删除前空间测量未完成，已保留目标: ${group.targetPath}: ${currentMeasurement.reason ?? 'unknown'}`
          );
        }
        if (
          targetState === 'planned' &&
          (currentMeasurement.bytes !== group.expectedRelease.bytes ||
            currentMeasurement.basis !== group.expectedRelease.basis ||
            currentMeasurement.quality !== group.expectedRelease.quality)
        ) {
          throw new Error(
            `清理目标在计划后发生变化，已保留目标: ${group.targetPath}: ` +
              `plannedBytes=${group.expectedRelease.bytes}, currentBytes=${currentMeasurement.bytes}, ` +
              `plannedBasis=${group.expectedRelease.basis}, currentBasis=${currentMeasurement.basis}, ` +
              `plannedQuality=${group.expectedRelease.quality}, currentQuality=${currentMeasurement.quality}`
          );
        }
      }
    } else if (group.targetPath && targetState === 'absent') {
      const exists = await pathExists(group.targetPath);
      if (exists) throw new Error(`清理恢复发现目标重新出现，已停止恢复: ${group.targetPath}`);
    } else if (group.deleteKind === 'registry-only') {
      const physicalTarget = this.registryOnlyPhysicalPath(group.id, group.platform);
      const exists = await pathExists(physicalTarget);
      logResultSafely(
        () =>
          debug(
            `[space] Registry-only 目标复核: plan=${plan.id}, lib=${group.id.libName}, ` +
              `commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${physicalTarget}, exists=${exists}`
          ),
        `cleanup-validate-registry-only:${plan.id}:${group.id.libName}:${group.id.commit}:${group.platform ?? 'all'}`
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

  private recoveryPlanGroup(
    data: CleanupJournalData,
    group: CleanupJournalGroup
  ): CleanupGroupPlan {
    if (
      group.deleteKind === undefined ||
      group.requireUnreferenced === undefined ||
      group.expectedRelease === undefined
    ) {
      throw new Error('清理日志缺少完整删除条件，保留 Store 与登记');
    }
    return {
      id: group.id,
      deleteKind: group.deleteKind,
      platform: group.platform,
      targetPath: group.targetPath,
      storeKeys: [...group.storeKeys],
      libraryKey: group.libraryKey,
      expectedRelease: group.expectedRelease,
      requireUnreferenced: group.requireUnreferenced,
      preconditions: [],
    };
  }

  /** 全部组只读校验完成后才允许写入清理日志、磁盘和 Registry。 */
  private async preflightPlan(
    plan: CleanupPlan,
    executionOptions?: CleanupExecutionOptions
  ): Promise<CleanupPlanPreflightFailure | undefined> {
    let firstFailure: CleanupPlanPreflightFailure | undefined;
    for (const [groupIndex, group] of plan.groups.entries()) {
      try {
        await this.validateGroup(plan, group, executionOptions);
      } catch (err) {
        const cause = err instanceof Error ? err : new Error(String(err));
        firstFailure ??= {
          groupIndex,
          cause,
          failure: {
            id: group.id,
            platform: group.platform,
            state: 'prepared',
            message: cause.message,
          },
        };
      }
    }
    return firstFailure;
  }

  /**
   * 清理先修改内存登记，再由 Registry 原子保存。保存失败时强制重新读取磁盘，
   * 使同一进程后续的恢复判断始终以真实持久状态为准。
   */
  private async saveRegistry(
    authorization: {
      reason?: 'reset';
      allowUnknownIntegrityVersion?: boolean;
    },
    context: { planId: string; groupIndex: number; mode: 'execute' | 'recover' }
  ): Promise<void> {
    logResultSafely(
      () =>
        debug(
          `[space] Registry 保存调用: mode=${context.mode}, plan=${context.planId}, ` +
            `index=${context.groupIndex}, reason=${authorization.reason ?? 'ordinary'}, ` +
            `allowUnknownIntegrityVersion=${authorization.allowUnknownIntegrityVersion === true}`
        ),
      `cleanup-registry-save-call:${context.mode}:${context.planId}:${context.groupIndex}`
    );
    try {
      await this.registry.save(authorization);
    } catch (saveError) {
      const original = saveError as Error;
      logResultSafely(
        () =>
          error(
            `[space] Registry 保存失败，开始重新读取磁盘状态: mode=${context.mode}, ` +
              `plan=${context.planId}, index=${context.groupIndex}, error=${original.message}`
          ),
        `cleanup-registry-save-failure:${context.mode}:${context.planId}:${context.groupIndex}`
      );
      try {
        await this.registry.reload();
        logResultSafely(
          () =>
            debug(
              `[space] Registry 重新读取完成: mode=${context.mode}, plan=${context.planId}, ` +
                `index=${context.groupIndex}, state=reloaded-after-save-failure`
            ),
          `cleanup-registry-reload:${context.mode}:${context.planId}:${context.groupIndex}`
        );
      } catch (reloadError) {
        const synchronizationError = new CleanupRegistrySynchronizationError(
          original,
          reloadError as Error
        );
        logResultSafely(
          () =>
            error(
              `[space] Registry 重新读取失败，内存状态无法确认: mode=${context.mode}, ` +
                `plan=${context.planId}, index=${context.groupIndex}, ` +
                `saveError=${original.message}, reloadError=${(reloadError as Error).message}`
            ),
          `cleanup-registry-reload-failure:${context.mode}:${context.planId}:${context.groupIndex}`
        );
        throw synchronizationError;
      }
      throw new CleanupRegistrySaveError(original);
    }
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
    if (group.libraryKey && (group.deleteKind !== 'commit' || group.platform !== undefined)) {
      logResultSafely(
        () =>
          warn(
            `[space] 部分平台清理忽略库级登记键: lib=${group.id.libName}, commit=${group.id.commit}, ` +
              `platform=${group.platform ?? 'all'}, libraryKey=${group.libraryKey}, action=reconcile-from-stores`
          ),
        `cleanup-ignore-partial-library-key:${group.id.libName}:${group.id.commit}:${group.platform ?? 'all'}`
      );
    }
    if (
      group.libraryKey &&
      group.deleteKind === 'commit' &&
      group.platform === undefined &&
      this.registry.getLibrary(group.libraryKey)
    ) {
      this.registry.removeLibrary(group.libraryKey, mutationAuthorization);
      removedLibraryKey = group.libraryKey;
    } else {
      const libraryKey = this.registry.getLibraryKey(group.id.libName, group.id.commit);
      const library = this.registry.getLibrary(libraryKey);
      if (library) {
        const reconciled = this.registry.reconcileLibraryFromStores(library);
        logResultSafely(
          () =>
            debug(
              `[space] 清理后库级登记协调: lib=${group.id.libName}, commit=${group.id.commit}, ` +
                `removed=${removedStoreKeys.join(',') || 'none'}, ` +
                `platforms=${reconciled?.platforms.join(',') || 'none'}, ` +
                `size=${reconciled?.size ?? 'none'}`
            ),
          `cleanup-reconcile-library:${group.id.libName}:${group.id.commit}`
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

  private removeRecoveryRegistryData(
    data: CleanupJournalData,
    group: CleanupJournalGroup
  ): CleanupGroupResult {
    const mutationAuthorization = {
      reason: data.reason === 'reset' ? ('reset' as const) : undefined,
      allowUnknownIntegrityVersion: data.allowUnknownIntegrityVersion,
    };
    const removedStoreKeys = group.storeKeys.filter((key) => this.registry.getStore(key));
    for (const key of removedStoreKeys) this.registry.removeStore(key, mutationAuthorization);

    let removedLibraryKey: string | undefined;
    if (group.libraryKey && (group.deleteKind !== 'commit' || group.platform !== undefined)) {
      logResultSafely(
        () =>
          warn(
            `[space] 恢复部分平台清理忽略库级登记键: plan=${data.planId}, index=${group.index}, ` +
              `lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, ` +
              `libraryKey=${group.libraryKey}, action=reconcile-from-stores`
          ),
        `cleanup-recovery-ignore-partial-library-key:${data.planId}:${group.index}`
      );
    }
    if (
      group.libraryKey &&
      group.deleteKind === 'commit' &&
      group.platform === undefined &&
      this.registry.getLibrary(group.libraryKey)
    ) {
      this.registry.removeLibrary(group.libraryKey, mutationAuthorization);
      removedLibraryKey = group.libraryKey;
    } else {
      const libraryKey = this.registry.getLibraryKey(group.id.libName, group.id.commit);
      const library = this.registry.getLibrary(libraryKey);
      if (library) this.registry.reconcileLibraryFromStores(library);
    }
    return {
      id: group.id,
      platform: group.platform,
      released:
        group.expectedRelease ??
        createSpaceAmount(0, 'allocated', 'approximate', '历史清理日志未记录释放容量'),
      removedStoreKeys,
      removedLibraryKey,
    };
  }

  private recoveryError(
    data: CleanupJournalData,
    group: CleanupJournalGroup | undefined,
    err: unknown,
    options: {
      stage: CleanupInterruptedExecution['interruption']['stage'];
      state: string;
      succeeded: CleanupGroupResult[];
      failed: CleanupExecutionResult['failed'];
      recoveredGroups: number;
      completedPlanIds: string[];
      registryState: CleanupInterruptedExecution['registryState'];
    }
  ): CleanupExecutionError {
    const cause = err as Error;
    const released = sumReleased(options.succeeded.map((result) => result.released));
    return new CleanupExecutionError(
      cause.message,
      {
        result: {
          planId: data.planId,
          status:
            options.failed.length === 0
              ? 'completed'
              : options.succeeded.length > 0
                ? 'partial'
                : 'failed',
          released,
          succeeded: [...options.succeeded],
          failed: [...options.failed],
        },
        registryState: options.registryState,
        interruption: {
          stage: options.stage,
          state: options.state,
          message: cause.message,
          groupIndex: group?.index,
        },
        journalRetained: true,
        recovery: {
          recoveredGroups: options.recoveredGroups,
          completedPlanIds: [...options.completedPlanIds],
        },
      },
      { cause }
    );
  }

  /** 在任何 Store 删除前持久化完整清理意图。 */
  async prepare(
    plan: CleanupPlan,
    options: { deferredUntilProjectReferencesRemoved?: boolean } = {}
  ): Promise<PreparedCleanupExecution> {
    const journal = await CleanupJournal.create(plan, this.options.journalDir, options);
    logResultSafely(
      () =>
        debug(
          `[space] 清理计划已持久化: plan=${plan.id}, reason=${plan.reason}, ` +
            `groups=${plan.groups.length}, ` +
            `deferredUntilProjectReferencesRemoved=${options.deferredUntilProjectReferencesRemoved === true}`
        ),
      `cleanup-prepare:${plan.id}`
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
    logResultSafely(
      () => debug(`[space] 未执行清理计划已取消: plan=${data.planId}, state=discarded`),
      `cleanup-discard:${data.planId}`
    );
  }

  /**
   * 延期计划在项目事务提交前持久化。提交后的整份预检如果明确失败，Store 与 Registry
   * 均保持原状，并将全部未开始组记为失败后结束日志，避免把已确认无法执行的计划留给后续写命令。
   */
  private async finishDeferredPreflightFailure(
    prepared: PreparedCleanupExecution,
    preflightFailure: CleanupPlanPreflightFailure
  ): Promise<CleanupExecutionResult | undefined> {
    const { plan, journal } = prepared;
    const journalData = journal.getData();
    if (
      journalData.deferredUntilProjectReferencesRemoved !== true ||
      !journalData.groups.every((group) => group.state === 'prepared')
    ) {
      return undefined;
    }

    const { groupIndex, failure } = preflightFailure;
    const result: CleanupExecutionResult = {
      planId: plan.id,
      status: 'failed',
      released: sumReleased([]),
      succeeded: [],
      failed: [failure],
    };
    try {
      for (const group of journalData.groups) {
        await journal.updateGroup(group.index, 'failed', failure.message);
        group.state = 'failed';
      }
      await journal.complete();
    } catch (journalError) {
      const failedGroup = journalData.groups.find((group) => group.state === 'prepared');
      const stage = failedGroup ? 'group-journal' : 'complete-journal';
      logResultSafely(
        () =>
          error(
            `[space] 延期清理计划结束失败: plan=${plan.id}, index=${failedGroup?.index ?? groupIndex}, ` +
              `stage=${stage}, preflightMessage=${failure.message}, ` +
              `journalError=${(journalError as Error).message}, action=keep-journal`
          ),
        `cleanup-deferred-preflight-journal-failure:${plan.id}:${stage}`
      );
      throw new CleanupExecutionError(
        (journalError as Error).message,
        {
          result,
          registryState: 'unchanged',
          interruption: {
            stage,
            state: failedGroup?.state ?? 'failed',
            message: (journalError as Error).message,
            groupIndex: failedGroup?.index,
          },
          journalRetained: true,
        },
        { cause: journalError }
      );
    }
    logResultSafely(
      () =>
        warn(
          `[space] 延期清理计划预检未通过，已保留全部目标并结束日志: plan=${plan.id}, ` +
            `index=${groupIndex}, groups=${journalData.groups.length}, message=${failure.message}, ` +
            'registryState=unchanged, output=failed'
        ),
      `cleanup-deferred-preflight-complete:${plan.id}:${groupIndex}`
    );
    return result;
  }

  async execute(
    plan: CleanupPlan,
    executionOptions?: CleanupExecutionOptions
  ): Promise<CleanupExecutionResult> {
    const preflightFailure = await this.preflightPlan(plan, executionOptions);
    if (preflightFailure) {
      const { groupIndex, failure, cause } = preflightFailure;
      if (failure.message.includes('Store 目录外')) {
        throw new Error(`清理日志计划不合法: ${plan.id}`, {
          cause,
        });
      }
      logResultSafely(
        () =>
          error(
            `[space] 清理计划预检失败: plan=${plan.id}, index=${groupIndex}, ` +
              `state=prepared, message=${failure.message}, action=preserve-all`
          ),
        `cleanup-preflight-failure:${plan.id}:${groupIndex}`
      );
      return {
        planId: plan.id,
        status: 'failed',
        released: sumReleased([]),
        succeeded: [],
        failed: [failure],
      };
    }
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
    logResultSafely(
      () =>
        debug(
          `[space] 清理执行开始: plan=${plan.id}, reason=${plan.reason}, store=${plan.storePath}, groups=${plan.groups.length}, expected=${plan.expectedRelease.bytes}`
        ),
      `cleanup-start:${plan.id}`
    );
    const preflightFailure = await this.preflightPlan(plan, executionOptions);
    if (preflightFailure) {
      const { groupIndex, failure, cause } = preflightFailure;
      const deferredResult = await this.finishDeferredPreflightFailure(prepared, preflightFailure);
      if (deferredResult) return deferredResult;
      const executionError = new CleanupExecutionError(
        failure.message,
        {
          result: {
            planId: plan.id,
            status: 'failed',
            released: sumReleased([]),
            succeeded: [],
            failed: [failure],
          },
          registryState: 'unchanged',
          interruption: {
            stage: 'group-execution',
            state: 'prepared',
            message: failure.message,
            groupIndex,
          },
          journalRetained: true,
        },
        { cause }
      );
      logResultSafely(
        () =>
          error(
            `[space] 已持久化清理计划预检失败: plan=${plan.id}, index=${groupIndex}, ` +
              `state=prepared, message=${failure.message}, action=keep-journal`
          ),
        `cleanup-preflight-prepared-failure:${plan.id}:${groupIndex}`
      );
      throw executionError;
    }
    const succeeded: CleanupGroupResult[] = [];
    const failed: CleanupExecutionResult['failed'] = [];

    for (let index = 0; index < plan.groups.length; index++) {
      const group = plan.groups[index];
      let currentState = 'prepared';
      let enteringDeletingState = false;
      try {
        enteringDeletingState = true;
        await journal.updateGroup(index, 'deleting');
        enteringDeletingState = false;
        currentState = 'deleting';
        logResultSafely(
          () =>
            debug(
              `[space] 清理组状态: plan=${plan.id}, index=${index}, state=deleting, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${group.targetPath ?? 'registry-only'}`
            ),
          `cleanup-state-deleting:${plan.id}:${index}`
        );

        if (group.targetPath) {
          logResultSafely(
            () =>
              debug(
                `[space] 文件删除调用: plan=${plan.id}, index=${index}, target=${group.targetPath}, ` +
                  `lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}`
              ),
            `cleanup-file-delete-call:${plan.id}:${index}`
          );
          await fs.rm(group.targetPath, { recursive: true, force: true });
          const stillExists = await pathExists(group.targetPath);
          logResultSafely(
            () =>
              debug(
                `[space] 文件删除返回: plan=${plan.id}, index=${index}, target=${group.targetPath}, existsAfterDelete=${stillExists}`
              ),
            `cleanup-file-delete-result:${plan.id}:${index}`
          );
          if (stillExists) {
            throw new Error(`删除后目标仍然存在: ${group.targetPath}`);
          }
        }
        await journal.updateGroup(index, 'filesRemoved');
        currentState = 'filesRemoved';
        logResultSafely(
          () =>
            debug(
              `[space] 清理组状态: plan=${plan.id}, index=${index}, state=filesRemoved, ` +
                `lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}`
            ),
          `cleanup-state-files-removed:${plan.id}:${index}`
        );

        const result = this.removeRegistryData(plan, group);
        logResultSafely(
          () =>
            debug(
              `[space] 注册更新准备: plan=${plan.id}, index=${index}, removedStoreKeys=${result.removedStoreKeys.join(',') || 'none'}, removedLibraryKey=${result.removedLibraryKey ?? 'none'}`
            ),
          `cleanup-registry-memory-update:${plan.id}:${index}`
        );
        await this.saveRegistry(
          {
            reason: plan.reason === 'reset' ? 'reset' : undefined,
            allowUnknownIntegrityVersion: plan.allowUnknownIntegrityVersion,
          },
          { planId: plan.id, groupIndex: index, mode: 'execute' }
        );
        currentState = 'registrySaved';
        succeeded.push(result);
        logResultSafely(
          () => debug(`[space] 注册保存完成: plan=${plan.id}, index=${index}, state=registrySaved`),
          `cleanup-registry-save:${plan.id}:${index}`
        );
        await journal.updateGroup(index, 'registrySaved');
        await removeEmptyCommitDirectory(this.storePath, group.id.libName, group.id.commit);
        await removeEmptyLibraryDirectory(this.storePath, group.id.libName);
        logResultSafely(
          () =>
            info(
              `[space] 清理组完成: plan=${plan.id}, lib=${group.id.libName}, commit=${group.id.commit.slice(0, 8)}, platform=${group.platform ?? 'all'}, released=${group.expectedRelease.bytes}`
            ),
          `cleanup-group-complete:${plan.id}:${index}`
        );
      } catch (err) {
        const message = (err as Error).message;
        if (enteringDeletingState) {
          const registryState = succeeded.length > 0 ? 'committed' : 'unchanged';
          const interruptedFailed = [
            ...failed,
            {
              id: group.id,
              platform: group.platform,
              state: currentState,
              message,
            },
          ];
          const released = sumReleased(succeeded.map((result) => result.released));
          const executionError = new CleanupExecutionError(
            message,
            {
              result: {
                planId: plan.id,
                status: succeeded.length > 0 ? 'partial' : 'failed',
                released,
                succeeded: [...succeeded],
                failed: interruptedFailed,
              },
              registryState,
              interruption: {
                stage: 'group-journal',
                state: currentState,
                message,
                groupIndex: index,
              },
              journalRetained: true,
            },
            { cause: err }
          );
          logResultSafely(
            () =>
              error(
                `[space] 清理组失败: plan=${plan.id}, index=${index}, state=${currentState}, ` +
                  `registryState=${registryState}, lib=${group.id.libName}, commit=${group.id.commit}, ` +
                  `platform=${group.platform ?? 'all'}, error=${message}`
              ),
            `cleanup-group-failure:${plan.id}:${index}:${currentState}`
          );
          throw executionError;
        }
        if (currentState !== 'prepared') {
          // 删除可能已经部分发生，保留日志并在下一次从 deleting 状态继续执行。
          const businessCompleted = currentState === 'registrySaved';
          const registryState = registryStateAfterInterruption(
            err,
            businessCompleted || succeeded.length > 0
          );
          const interruptedFailed = businessCompleted
            ? [...failed]
            : [
                ...failed,
                {
                  id: group.id,
                  platform: group.platform,
                  state: currentState,
                  message,
                },
              ];
          const released = sumReleased(succeeded.map((result) => result.released));
          const executionError = new CleanupExecutionError(
            message,
            {
              result: {
                planId: plan.id,
                status:
                  interruptedFailed.length === 0
                    ? 'completed'
                    : succeeded.length > 0
                      ? 'partial'
                      : 'failed',
                released,
                succeeded: [...succeeded],
                failed: interruptedFailed,
              },
              registryState,
              interruption: {
                stage: businessCompleted ? 'group-journal' : 'group-execution',
                state: currentState,
                message,
                groupIndex: index,
              },
              journalRetained: true,
            },
            { cause: err }
          );
          logResultSafely(
            () =>
              error(
                `[space] 清理组失败: plan=${plan.id}, index=${index}, state=${currentState}, ` +
                  `registryState=${registryState}, lib=${group.id.libName}, commit=${group.id.commit}, ` +
                  `platform=${group.platform ?? 'all'}, error=${message}`
              ),
            `cleanup-group-failure:${plan.id}:${index}:${currentState}`
          );
          throw executionError;
        }
        logResultSafely(
          () =>
            error(
              `[space] 清理组失败: plan=${plan.id}, index=${index}, state=${currentState}, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, error=${message}`
            ),
          `cleanup-group-failure:${plan.id}:${index}:${currentState}`
        );
        await journal.updateGroup(index, 'failed', message).catch(() => {});
        failed.push({
          id: group.id,
          platform: group.platform,
          state: currentState,
          message,
        });
      }
    }
    const status = failed.length === 0 ? 'completed' : succeeded.length > 0 ? 'partial' : 'failed';
    const released = sumReleased(succeeded.map((result) => result.released));
    try {
      await journal.complete();
    } catch (err) {
      const message = (err as Error).message;
      const executionError = new CleanupExecutionError(
        message,
        {
          result: {
            planId: plan.id,
            status,
            released,
            succeeded: [...succeeded],
            failed: [...failed],
          },
          registryState: succeeded.length > 0 ? 'committed' : 'unchanged',
          interruption: { stage: 'complete-journal', state: 'complete', message },
          journalRetained: true,
        },
        { cause: err }
      );
      logResultSafely(
        () =>
          error(
            `[space] 清理日志结束失败: plan=${plan.id}, state=complete-journal, ` +
              `succeeded=${succeeded.length}, failed=${failed.length}, released=${released.bytes}, ` +
              `registryState=${succeeded.length > 0 ? 'committed' : 'unchanged'}, ` +
              `message=${message}, action=keep-journal`
          ),
        `cleanup-journal-complete-failure:${plan.id}`
      );
      throw executionError;
    }
    logResultSafely(
      () =>
        debug(
          `[space] 清理执行完成: plan=${plan.id}, status=${status}, succeeded=${succeeded.length}, failed=${failed.length}, released=${released.bytes}`
        ),
      `cleanup-complete:${plan.id}`
    );
    return { planId: plan.id, status, released, succeeded, failed };
  }

  async recoverPending(): Promise<number> {
    const inspection = await CleanupJournal.inspectPending(this.options.journalDir);
    if (inspection.corruptedFiles.length > 0) {
      logResultSafely(
        () =>
          error(
            `[space] 清理恢复已停止: journalDir=${this.options.journalDir ?? 'default'}, ` +
              `corrupted=${inspection.corruptedFiles.join(',')}, ` +
              'state=unreadable, action=keep-journals-and-stop'
          ),
        'cleanup-recovery-corrupted-journals'
      );
      throw new Error(`清理日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    const journals = inspection.journals;
    logResultSafely(
      () =>
        debug(
          `[space] 清理恢复扫描完成: journalDir=${this.options.journalDir ?? 'default'}, ` +
            `pending=${journals.length}, corrupted=0, action=${journals.length > 0 ? 'recover' : 'continue'}`
        ),
      'cleanup-recovery-inspection'
    );
    let recovered = 0;
    const completedPlanIds: string[] = [];
    for (const journal of journals) {
      // Journal 返回隔离快照；恢复流程在每次持久状态推进后同步更新本轮快照，
      // 后续判断因此反映本次调用已经成功保存的阶段。
      const data = journal.getData();
      if (path.resolve(data.storePath) !== path.resolve(this.storePath)) {
        const unfinishedGroups = data.groups
          .filter((group) => group.state !== 'registrySaved' && group.state !== 'failed')
          .map((group) => ({
            index: group.index,
            state: group.state,
            ...(group.targetPath ? { targetPath: group.targetPath } : {}),
          }));
        if (unfinishedGroups.length === 0) {
          await journal.complete();
          completedPlanIds.push(data.planId);
          logResultSafely(
            () =>
              debug(
                `[space] 跨 Store 清理日志结束: plan=${data.planId}, ` +
                  `journalStore=${data.storePath}, currentStore=${this.storePath}, ` +
                  'groups=terminal, action=remove-completed-journal'
              ),
            `cleanup-recovery-cross-store-terminal:${data.planId}`
          );
          continue;
        }
        const ownershipError = new CleanupStoreOwnershipError({
          planId: data.planId,
          recordedStorePath: data.storePath,
          currentStorePath: this.storePath,
          groups: unfinishedGroups,
        });
        logResultSafely(
          () =>
            error(
              `[space] 清理恢复所有权不匹配: plan=${data.planId}, ` +
                `journalStore=${data.storePath}, currentStore=${this.storePath}, ` +
                `groups=${unfinishedGroups
                  .map((group) => `${group.index}:${group.state}:${group.targetPath ?? 'registry-only'}`)
                  .join('|')}, action=stop-before-write`
            ),
          `cleanup-recovery-store-mismatch:${data.planId}`
        );
        throw ownershipError;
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
        logResultSafely(
          () =>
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
            ),
          `cleanup-recovery-protected:${data.planId}`
        );
        continue;
      }
      if (protectedGroups.length > 0) {
        logResultSafely(
          () =>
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
            ),
          `cleanup-recovery-reset-protection:${data.planId}`
        );
      }
      logResultSafely(
        () => debug(`[space] 清理恢复开始: plan=${data.planId}, groups=${data.groups.length}`),
        `cleanup-recovery-start:${data.planId}`
      );
      const succeeded: CleanupGroupResult[] = data.groups
        .filter((group) => group.state === 'registrySaved')
        .map((group) => ({
          id: group.id,
          platform: group.platform,
          released:
            group.expectedRelease ??
            createSpaceAmount(0, 'allocated', 'approximate', '历史清理日志未记录释放容量'),
          removedStoreKeys: [...group.storeKeys],
          ...(group.libraryKey ? { removedLibraryKey: group.libraryKey } : {}),
        }));
      const failed: CleanupExecutionResult['failed'] = [];
      const preservePrepared: CleanupJournalGroup[] = [];
      let preflightFailure: { group: CleanupJournalGroup; error: Error } | undefined;
      for (const group of data.groups) {
        if (group.state === 'registrySaved' || group.state === 'failed') continue;
        try {
          const planGroup = this.recoveryPlanGroup(data, group);
          let preservePreparedGroup = false;
          if (group.state === 'prepared') {
            const storeKeys = new Set(group.storeKeys);
            const referencingProjects = this.registry
              .listProjects()
              .filter(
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
            preservePreparedGroup =
              !data.deferredUntilProjectReferencesRemoved || referencingProjects.length > 0;
          }
          const validationGroup = preservePreparedGroup
            ? { ...planGroup, requireUnreferenced: false }
            : planGroup;
          const targetState =
            group.state === 'filesRemoved'
              ? 'absent'
              : group.state === 'deleting'
                ? 'either'
                : preservePreparedGroup
                  ? 'either'
                  : 'planned';
          await this.validateGroup(
            {
              id: data.planId,
              storePath: data.storePath,
              reason: data.reason,
              allowUnknownIntegrityVersion: data.allowUnknownIntegrityVersion === true,
              createdAt: data.createdAt,
              groups: [],
              expectedRelease: planGroup.expectedRelease,
              warnings: [],
            },
            validationGroup,
            undefined,
            targetState
          );
          if (preservePreparedGroup) preservePrepared.push(group);
        } catch (err) {
          if (
            group.state === 'prepared' &&
            (err as Error).message.includes('缺少完整删除条件') &&
            (!group.targetPath || isPathInsideStore(this.storePath, group.targetPath))
          ) {
            preservePrepared.push(group);
            continue;
          }
          preflightFailure ??= { group, error: err as Error };
          continue;
        }
      }
      if (preflightFailure) {
        const { group, error: cause } = preflightFailure;
        const message = cause.message.includes('Store 目录外')
          ? `清理恢复目标越出 Store，已停止恢复: ${group.targetPath}`
          : cause.message;
        const reportedCause = message === cause.message ? cause : new Error(message, { cause });
        failed.push({ id: group.id, platform: group.platform, state: group.state, message });
        logResultSafely(
          () =>
            error(
              `[space] 清理恢复统一预检失败: plan=${data.planId}, index=${group.index}, ` +
                `state=${group.state}, message=${message}, ` +
                `recoveredGroups=${recovered}, registryState=${succeeded.length > 0 || recovered > 0 ? 'committed' : 'unchanged'}, ` +
                'action=keep-registry-and-journal'
            ),
          `cleanup-recovery-preflight-failure:${data.planId}:${group.index}`
        );
        throw this.recoveryError(data, group, reportedCause, {
          stage: 'recovery-group',
          state: group.state,
          succeeded,
          failed,
          recoveredGroups: recovered,
          completedPlanIds,
          registryState: succeeded.length > 0 || recovered > 0 ? 'committed' : 'unchanged',
        });
      }
      for (const group of preservePrepared) {
        // 将未执行组持久化为 failed 也是恢复流程的一次状态变更；写入失败时必须保留
        // 原始异常和此前累计恢复结果，供调用方判断 Registry 与日志的真实状态。
        try {
          await journal.updateGroup(
            group.index,
            'failed',
            '项目提交未完成或仍有引用，保留注册记录'
          );
          group.state = 'failed';
        } catch (err) {
          const message = (err as Error).message;
          const registryState = succeeded.length > 0 || recovered > 0 ? 'committed' : 'unchanged';
          failed.push({
            id: group.id,
            platform: group.platform,
            state: group.state,
            message,
          });
          logResultSafely(
            () =>
              error(
                `[space] 清理恢复保留组日志更新失败: plan=${data.planId}, index=${group.index}, ` +
                  `state=${group.state}, registryState=${registryState}, recovered=${recovered}, ` +
                  `error=${message}, action=keep-journal`
              ),
            `cleanup-recovery-preserve-prepared-failure:${data.planId}:${group.index}`
          );
          throw this.recoveryError(data, group, err, {
            stage: 'recovery-journal',
            state: group.state,
            succeeded,
            failed,
            recoveredGroups: recovered,
            completedPlanIds,
            registryState,
          });
        }
        logResultSafely(
          () =>
            warn(
              `[space] 清理恢复保留未执行组: plan=${data.planId}, index=${group.index}, ` +
                `lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, ` +
                'state=prepared, action=keep-registry'
            ),
          `cleanup-recovery-preserve-prepared:${data.planId}:${group.index}`
        );
      }
      for (const group of data.groups) {
        if (group.state === 'registrySaved' || group.state === 'failed') continue;
        let stage: CleanupInterruptedExecution['interruption']['stage'] = 'recovery-group';
        let registrySaved = false;
        try {
          if (group.state === 'prepared') {
            stage = 'recovery-journal';
            await journal.updateGroup(group.index, 'deleting');
            group.state = 'deleting';
            logResultSafely(
              () =>
                debug(
                  `[space] 清理恢复确认项目提交: plan=${data.planId}, index=${group.index}, ` +
                    `lib=${group.id.libName}, commit=${group.id.commit}, ` +
                    `platform=${group.platform ?? 'all'}, state=deleting, projects=none`
                ),
              `cleanup-recovery-enter-deleting:${data.planId}:${group.index}`
            );
          }
          stage = 'recovery-group';
          const verificationPath =
            group.targetPath ?? this.registryOnlyPhysicalPath(group.id, group.platform);
          let targetStillExists = await pathExists(verificationPath);
          if (group.state === 'deleting') {
            if (targetStillExists && group.targetPath) {
              logResultSafely(
                () =>
                  debug(
                    `[space] 清理恢复继续删除: plan=${data.planId}, index=${group.index}, ` +
                      `target=${group.targetPath}, state=deleting`
                  ),
                `cleanup-recovery-delete-call:${data.planId}:${group.index}`
              );
              await fs.rm(group.targetPath, { recursive: true, force: true });
              targetStillExists = await pathExists(group.targetPath);
              logResultSafely(
                () =>
                  debug(
                    `[space] 清理恢复删除返回: plan=${data.planId}, index=${group.index}, ` +
                      `target=${group.targetPath}, existsAfterDelete=${targetStillExists}`
                  ),
                `cleanup-recovery-delete-result:${data.planId}:${group.index}`
              );
            }
            if (targetStillExists) {
              logResultSafely(
                () =>
                  error(
                    `[space] 清理恢复无法确认文件删除: plan=${data.planId}, index=${group.index}, ` +
                      `target=${verificationPath}, state=deleting, action=keep-registry-and-journal`
                  ),
                `cleanup-recovery-delete-unconfirmed:${data.planId}:${group.index}`
              );
              throw new Error(`清理恢复无法确认文件删除，已停止恢复: ${verificationPath}`);
            }
            stage = 'recovery-journal';
            await journal.updateGroup(group.index, 'filesRemoved');
            group.state = 'filesRemoved';
            logResultSafely(
              () =>
                debug(
                  `[space] 清理恢复状态推进: plan=${data.planId}, index=${group.index}, ` +
                    `state=filesRemoved, target=${verificationPath}`
                ),
              `cleanup-recovery-files-removed:${data.planId}:${group.index}`
            );
          } else if (targetStillExists) {
            logResultSafely(
              () =>
                error(
                  `[space] 清理恢复发现目标重新出现: plan=${data.planId}, index=${group.index}, ` +
                    `target=${verificationPath}, state=${group.state}, action=keep-registry-and-journal`
                ),
              `cleanup-recovery-target-reappeared:${data.planId}:${group.index}`
            );
            throw new Error(`清理恢复发现目标重新出现，已停止恢复: ${verificationPath}`);
          }

          stage = 'recovery-group';
          const result = this.removeRecoveryRegistryData(data, group);
          logResultSafely(
            () =>
              debug(
                `[space] 清理恢复 Registry 内存修改: plan=${data.planId}, index=${group.index}, ` +
                  `removedStoreKeys=${result.removedStoreKeys.join(',') || 'none'}, ` +
                  `removedLibraryKey=${result.removedLibraryKey ?? 'none'}`
              ),
            `cleanup-recovery-registry-memory-update:${data.planId}:${group.index}`
          );
          await this.saveRegistry(
            {
              reason: data.reason === 'reset' ? 'reset' : undefined,
              allowUnknownIntegrityVersion: data.allowUnknownIntegrityVersion,
            },
            { planId: data.planId, groupIndex: group.index, mode: 'recover' }
          );
          registrySaved = true;
          succeeded.push(result);
          recovered++;
          stage = 'recovery-journal';
          await journal.updateGroup(group.index, 'registrySaved');
          group.state = 'registrySaved';
          await removeEmptyCommitDirectory(this.storePath, group.id.libName, group.id.commit);
          await removeEmptyLibraryDirectory(this.storePath, group.id.libName);
          logResultSafely(
            () =>
              info(
                `[space] 清理恢复完成组: plan=${data.planId}, index=${group.index}, ` +
                  `lib=${group.id.libName}, commit=${group.id.commit.slice(0, 8)}, ` +
                  `platform=${group.platform ?? 'all'}, recovered=${recovered}`
              ),
            `cleanup-recovery-complete:${data.planId}:${group.index}`
          );
        } catch (err) {
          const message = (err as Error).message;
          const registryState = registryStateAfterInterruption(
            err,
            registrySaved || succeeded.length > 0 || recovered > 0
          );
          if (!registrySaved) {
            failed.push({
              id: group.id,
              platform: group.platform,
              state: group.state,
              message,
            });
          }
          logResultSafely(
            () =>
              error(
                `[space] 清理恢复中断: plan=${data.planId}, index=${group.index}, ` +
                  `stage=${stage}, state=${group.state}, registrySaved=${registrySaved}, ` +
                  `registryState=${registryState}, recovered=${recovered}, ` +
                  `error=${message}, action=keep-journal`
              ),
            `cleanup-recovery-interrupted:${data.planId}:${group.index}:${stage}`
          );
          throw this.recoveryError(data, group, err, {
            stage,
            state: group.state,
            succeeded,
            failed,
            recoveredGroups: recovered,
            completedPlanIds,
            registryState,
          });
        }
      }
      try {
        await journal.complete();
        completedPlanIds.push(data.planId);
        logResultSafely(
          () =>
            debug(
              `[space] 清理恢复日志结束: plan=${data.planId}, recovered=${recovered}, ` +
                `completedPlans=${completedPlanIds.length}, state=complete`
            ),
          `cleanup-recovery-journal-complete:${data.planId}`
        );
      } catch (err) {
        logResultSafely(
          () =>
            error(
              `[space] 清理恢复日志结束失败: plan=${data.planId}, recovered=${recovered}, ` +
                `error=${(err as Error).message}, action=keep-journal`
            ),
          `cleanup-recovery-journal-complete-failure:${data.planId}`
        );
        throw this.recoveryError(data, undefined, err, {
          stage: 'recovery-complete-journal',
          state: 'complete',
          succeeded,
          failed,
          recoveredGroups: recovered,
          completedPlanIds,
          registryState: succeeded.length > 0 ? 'committed' : 'unchanged',
        });
      }
    }
    logResultSafely(
      () =>
        debug(
          `[space] 清理恢复结束: pending=${journals.length}, recovered=${recovered}, ` +
            `completedPlans=${completedPlanIds.join(',') || 'none'}`
        ),
      'cleanup-recovery-finished'
    );
    return recovered;
  }
}
