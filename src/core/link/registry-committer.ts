import path from 'path';
import type RegistryManager from '../registry.js';
import { getRegistryPath, GENERAL_PLATFORM } from '../platform.js';
import { StoreImportService, type StoreLayoutConversionResult } from '../store-import.js';
import type { Transaction, TransactionLog } from '../transaction.js';
import type { DependencyRef, ImplicitStoreReference, ProjectInfo, Registry } from '../../types/index.js';
import { debug } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import { StaleLinkedDependencyError } from './types.js';
import { resolveLinkedDependencyPlatforms, type LinkProjectCoordinator } from './project-coordinator.js';
import {
  LinkLayoutConversionCoordinator,
  type LinkLayoutConversionResult,
} from './layout-conversion-coordinator.js';
import { isWithinLinkOnlySelection, type LinkOnlySelection } from './only-selection.js';

const logResultSafely = createSafeResultLogger('registry');

export interface LinkRegistryScopeReferences {
  scopeName: string;
  linkedDependencies: DependencyRef[];
  nestedLinkedDependencies: DependencyRef[];
  implicitStoreReferences: ImplicitStoreReference[];
}

export interface LinkRegistryReplacement {
  projectHash: string;
  path: string;
  reason: 'normalized-path' | 'duplicate-config';
}

export interface LinkRegistryCommitRequest {
  requestId: string;
  projectHash: string;
  project: Omit<ProjectInfo, 'dependencies' | 'implicitStoreReferences'>;
  existingProject?: ProjectInfo;
  /** `--only` 选择；选中库目录之外的已登记依赖原样保留，不重新核对磁盘。 */
  onlySelection?: LinkOnlySelection;
  replacements: LinkRegistryReplacement[];
  scopes: LinkRegistryScopeReferences[];
  storePath: string;
  registry: RegistryManager;
  transaction: Transaction;
  projectCoordinator: LinkProjectCoordinator;
  layoutCoordinator: LinkLayoutConversionCoordinator;
  observeRecovery?: LinkRegistryRecoveryObserver;
}

export type LinkRegistryRecoveryEvent =
  | { type: 'project-rollback-started'; transactionId: string }
  | {
      type: 'project-rollback-completed';
      transactionId: string;
      errors: string[];
      thrown?: unknown;
    }
  | {
      type: 'project-rollback-incomplete';
      transactionId: string;
      status: TransactionLog['status'];
      errors: string[];
      thrown?: unknown;
    }
  | { type: 'store-recovery-started'; transactionId: string }
  | { type: 'store-recovery-completed'; transactionId: string; recovered: number }
  | { type: 'store-recovery-failed'; transactionId: string; error: unknown }
  | { type: 'store-recovery-deferred'; transactionId: string };

export type LinkRegistryRecoveryObserver = (
  event: LinkRegistryRecoveryEvent
) => void | Promise<void>;

export type RegistryReferenceUpdate = {
  added: string[];
  removed: string[];
  retained: string[];
};

export interface LinkRegistryCommitResult {
  status: 'committed';
  requestId: string;
  project: ProjectInfo;
  references: RegistryReferenceUpdate;
  retainedHistoricalDependencies: number;
  conversions: StoreLayoutConversionResult[];
  commitCall: 'completed' | 'threw-after-commit';
  deferredIssue?: unknown;
}

export type LinkRegistryCommitStage =
  | 'snapshot-persisted-registry'
  | 'snapshot-registry-file'
  | 'replace-project-registrations'
  | 'assemble-project-references'
  | 'apply-layout-conversions'
  | 'write-project-registration'
  | 'save-registry'
  | 'commit-project-transaction';

export interface LinkRegistryRollbackResult {
  attempted: boolean;
  errors: string[];
  thrown?: unknown;
  finalStatus: TransactionLog['status'];
}

export type LinkRegistryMemoryState =
  | 'unchanged'
  | 'modified'
  | 'restored-from-persisted-snapshot'
  | 'reloaded-from-disk'
  | 'uncertain';

export type LinkRegistryFileState =
  | 'snapshot-not-created'
  | 'snapshot-created'
  | 'saved'
  | 'restored-by-transaction'
  | 'pending-transaction-recovery'
  | 'uncertain';

export type LinkStoreRecoveryState =
  | 'not-required'
  | 'completed-no-pending'
  | `completed:${number}`
  | 'failed'
  | 'deferred-until-project-rollback';

export class LinkRegistryCommitError extends Error {
  readonly stage: LinkRegistryCommitStage;
  readonly operation: string;
  readonly registryMemoryState: LinkRegistryMemoryState;
  readonly registryFileState: LinkRegistryFileState;
  readonly transactionStatus: TransactionLog['status'];
  readonly rollback: LinkRegistryRollbackResult;
  readonly storeRecovery: LinkStoreRecoveryState;
  readonly originalError: unknown;
  readonly recoveryError?: unknown;

  constructor(input: {
    requestId: string;
    stage: LinkRegistryCommitStage;
    operation: string;
    registryMemoryState: LinkRegistryMemoryState;
    registryFileState: LinkRegistryFileState;
    transactionStatus: TransactionLog['status'];
    rollback: LinkRegistryRollbackResult;
    storeRecovery: LinkStoreRecoveryState;
    originalError: unknown;
    recoveryError?: unknown;
  }) {
    const detail = input.originalError instanceof Error
      ? input.originalError.message
      : String(input.originalError);
    super(
      `项目登记提交失败: requestId=${input.requestId}, stage=${input.stage}, ` +
        `operation=${input.operation}, transaction=${input.transactionStatus}, detail=${detail}`,
      { cause: input.originalError }
    );
    this.name = 'LinkRegistryCommitError';
    this.stage = input.stage;
    this.operation = input.operation;
    this.registryMemoryState = input.registryMemoryState;
    this.registryFileState = input.registryFileState;
    this.transactionStatus = input.transactionStatus;
    this.rollback = input.rollback;
    this.storeRecovery = input.storeRecovery;
    this.originalError = input.originalError;
    this.recoveryError = input.recoveryError;
  }
}

function dependencyKey(dependency: DependencyRef): string {
  return JSON.stringify([
    dependency.libName,
    dependency.commit,
    dependency.platform,
    dependency.linkedPath,
    dependency.scope ?? '',
  ]);
}

function ownerKey(owner: NonNullable<ImplicitStoreReference['owner']>): string {
  return JSON.stringify([owner.libName, owner.commit, owner.linkedPath, owner.scope ?? '']);
}

function deduplicateDependencies(dependencies: DependencyRef[]): DependencyRef[] {
  const seen = new Set<string>();
  return dependencies.filter((dependency) => {
    const key = dependencyKey(dependency);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function retainHistoricalDependencies(
  request: LinkRegistryCommitRequest,
  currentDependencies: DependencyRef[]
): Promise<DependencyRef[]> {
  if (!request.existingProject) return [];
  const currentOwners = new Set(currentDependencies.map((dependency) => ownerKey(dependency)));
  const groups = new Map<string, DependencyRef[]>();
  for (const dependency of request.existingProject.dependencies) {
    const key = ownerKey(dependency);
    if (currentOwners.has(key)) continue;
    const group = groups.get(key) ?? [];
    group.push(dependency);
    groups.set(key, group);
  }

  const retained: DependencyRef[] = [];
  for (const dependencies of groups.values()) {
    const template = dependencies[0];
    if (
      request.onlySelection &&
      !isWithinLinkOnlySelection(request.onlySelection, template) &&
      dependencies.every((dependency) =>
        request.registry.getStore(
          request.registry.getStoreKey(dependency.libName, dependency.commit, dependency.platform)
        )
      )
    ) {
      // --only 没有处理这些依赖，登记原样保留；Store 条目缺失的仍按常规核对处理。
      retained.push(...dependencies.map((dependency) => structuredClone(dependency)));
      debug(
        `[link-registry] 历史依赖核对跳过: requestId=${request.requestId}, ` +
          `lib=${template.libName}, commit=${template.commit}, linkedPath=${template.linkedPath}, ` +
          `classification=outside-only-selection, platforms=${dependencies.map((item) => item.platform).join(',')}, ` +
          'action=retain-unchanged'
      );
      continue;
    }
    const localPath = path.resolve(request.project.path, template.linkedPath);
    const storeCommitPath = path.join(request.storePath, template.libName, template.commit);
    const isGeneral =
      dependencies.some((dependency) => dependency.platform === GENERAL_PLATFORM) &&
      dependencies.every((dependency) => dependency.platform === GENERAL_PLATFORM);
    try {
      const platforms = await resolveLinkedDependencyPlatforms({
        libName: template.libName,
        commit: template.commit,
        localPath,
        storeCommitPath,
        isGeneral,
      });
      retained.push(...platforms.map((platform) => ({
        libName: template.libName,
        commit: template.commit,
        platform,
        linkedPath: path.relative(request.project.path, localPath),
        scope: template.scope,
      })));
      debug(
        `[link-registry] 历史依赖核对完成: requestId=${request.requestId}, ` +
          `lib=${template.libName}, commit=${template.commit}, local=${localPath}, ` +
          `classification=active, platforms=${platforms.join(',')}, action=retain`
      );
    } catch (cause) {
      if (!(cause instanceof StaleLinkedDependencyError)) {
        debug(
          `[link-registry] 历史依赖核对失败: requestId=${request.requestId}, ` +
            `lib=${template.libName}, commit=${template.commit}, local=${localPath}, ` +
            `classification=error, code=${(cause as NodeJS.ErrnoException).code ?? 'none'}, ` +
            `message=${(cause as Error).message}, action=abort`
        );
        throw cause;
      }
      debug(
        `[link-registry] 历史依赖核对完成: requestId=${request.requestId}, ` +
          `lib=${template.libName}, commit=${template.commit}, local=${localPath}, ` +
          `classification=stale, message=${cause.message}, action=remove`
      );
    }
  }
  return retained;
}

function mergeImplicitReferences(
  request: LinkRegistryCommitRequest,
  activeDependencies: DependencyRef[],
  discovered: ImplicitStoreReference[]
): ImplicitStoreReference[] {
  const activeOwners = new Set(activeDependencies.map((dependency) => ownerKey(dependency)));
  const merged = new Map<string, {
    owner: NonNullable<ImplicitStoreReference['owner']>;
    storeKeys: Set<string>;
  }>();
  const legacyStoreKeys = new Set<string>();
  const previousImplicitKeys = new Set(
    (request.existingProject?.implicitStoreReferences ?? []).flatMap((reference) => reference.storeKeys)
  );
  const previousDependencyKeys = new Set(
    (request.existingProject?.dependencies ?? []).map((dependency) =>
      request.registry.getStoreKey(dependency.libName, dependency.commit, dependency.platform)
    )
  );
  if (request.existingProject) {
    for (const storeKey of request.registry.getProjectStoreKeys(request.projectHash)) {
      if (!previousDependencyKeys.has(storeKey) && !previousImplicitKeys.has(storeKey)) {
        legacyStoreKeys.add(storeKey);
      }
    }
  }
  const add = (
    owner: NonNullable<ImplicitStoreReference['owner']>,
    storeKey: string,
    classification: 'previous-active' | 'discovered-active'
  ): void => {
    if (!request.registry.getStore(storeKey)) {
      debug(
        `[link-registry] 隐式引用分类: requestId=${request.requestId}, owner=${ownerKey(owner)}, ` +
          `storeKey=${storeKey}, classification=missing-store, action=discard`
      );
      return;
    }
    const key = ownerKey(owner);
    const entry = merged.get(key) ?? { owner: structuredClone(owner), storeKeys: new Set<string>() };
    entry.storeKeys.add(storeKey);
    merged.set(key, entry);
    debug(
      `[link-registry] 隐式引用分类: requestId=${request.requestId}, owner=${key}, ` +
        `storeKey=${storeKey}, classification=${classification}, action=retain`
    );
  };
  for (const reference of request.existingProject?.implicitStoreReferences ?? []) {
    if (!reference.owner) {
      reference.storeKeys.forEach((storeKey) => legacyStoreKeys.add(storeKey));
      continue;
    }
    if (!activeOwners.has(ownerKey(reference.owner))) continue;
    reference.storeKeys.forEach((storeKey) => add(reference.owner!, storeKey, 'previous-active'));
  }
  for (const reference of discovered) {
    if (!reference.owner || !activeOwners.has(ownerKey(reference.owner))) continue;
    reference.storeKeys.forEach((storeKey) => add(reference.owner!, storeKey, 'discovered-active'));
  }
  const result: ImplicitStoreReference[] = [...merged.values()].map(({ owner, storeKeys }) => ({
    owner,
    storeKeys: [...storeKeys],
  }));
  const validLegacyKeys = [...legacyStoreKeys].filter((storeKey) => request.registry.getStore(storeKey));
  if (validLegacyKeys.length > 0) result.push({ storeKeys: validLegacyKeys });
  debug(
    `[link-registry] 隐式引用合并完成: requestId=${request.requestId}, ` +
      `project=${request.projectHash}, activeOwners=${activeOwners.size}, ` +
      `discovered=${discovered.length}, previous=${request.existingProject?.implicitStoreReferences?.length ?? 0}, ` +
      `legacy=${validLegacyKeys.length}, groups=${result.length}`
  );
  return result;
}

interface RecoveryOutcome {
  memoryState: LinkRegistryMemoryState;
  fileState: LinkRegistryFileState;
  rollback: LinkRegistryRollbackResult;
  storeRecovery: LinkStoreRecoveryState;
  recoveryError?: unknown;
}

/** 恢复观察只提供展示与诊断信号；观察方异常不得改变任何恢复结果。 */
async function observeRecovery(
  request: LinkRegistryCommitRequest,
  event: LinkRegistryRecoveryEvent
): Promise<void> {
  if (!request.observeRecovery) return;
  try {
    await request.observeRecovery(event);
  } catch (cause) {
    logResultSafely(
      () => debug(
        `[link-registry] 恢复观察回调失败: requestId=${request.requestId}, ` +
          `transaction=${event.transactionId}, event=${event.type}, ` +
          `message=${cause instanceof Error ? cause.message : String(cause)}, ` +
          'action=ignore-observer-and-continue-recovery'
      ),
      `link-registry-recovery-observer:${request.requestId}:${event.type}`
    );
  }
}

async function recoverFailure(
  request: LinkRegistryCommitRequest,
  snapshot: Registry | undefined,
  snapshotCreated: boolean
): Promise<RecoveryOutcome> {
  const rollback: LinkRegistryRollbackResult = {
    attempted: false,
    errors: [],
    finalStatus: request.transaction.getStatus(),
  };
  let recoveryError: unknown;
  if (request.transaction.getStatus() === 'pending') {
    rollback.attempted = true;
    await observeRecovery(request, {
      type: 'project-rollback-started',
      transactionId: request.transaction.id,
    });
    try {
      rollback.errors = await request.transaction.rollback();
    } catch (cause) {
      rollback.thrown = cause;
    }
    rollback.finalStatus = request.transaction.getStatus();
    if (rollback.finalStatus === 'rolledback') {
      await observeRecovery(request, {
        type: 'project-rollback-completed',
        transactionId: request.transaction.id,
        errors: [...rollback.errors],
        thrown: rollback.thrown,
      });
    } else {
      await observeRecovery(request, {
        type: 'project-rollback-incomplete',
        transactionId: request.transaction.id,
        status: rollback.finalStatus,
        errors: [...rollback.errors],
        thrown: rollback.thrown,
      });
    }
    logResultSafely(
      () => debug(
        `[link-registry] 项目事务回滚返回: requestId=${request.requestId}, ` +
          `transaction=${request.transaction.id}, status=${rollback.finalStatus}, ` +
          `errors=${rollback.errors.length}, ` +
          `thrown=${rollback.thrown instanceof Error ? rollback.thrown.message : 'none'}`
      ),
      `link-registry-rollback-result:${request.requestId}`
    );
  }

  if (rollback.finalStatus === 'rolledback') {
    let memoryState: LinkRegistryMemoryState = snapshot
      ? 'restored-from-persisted-snapshot'
      : 'unchanged';
    if (snapshot) {
      try {
        request.registry.restoreState(snapshot);
      } catch (cause) {
        recoveryError = cause;
        try {
          await request.registry.reload();
          memoryState = 'reloaded-from-disk';
        } catch (reloadCause) {
          memoryState = 'uncertain';
          recoveryError = new AggregateError(
            [cause as Error, reloadCause as Error],
            '项目事务回滚后 Registry 内存状态恢复失败'
          );
        }
      }
    }
    let storeRecovery: LinkStoreRecoveryState = 'not-required';
    await observeRecovery(request, {
      type: 'store-recovery-started',
      transactionId: request.transaction.id,
    });
    try {
      const recovered = await StoreImportService.recoverPending(request.registry, request.storePath);
      storeRecovery = recovered > 0 ? `completed:${recovered}` : 'completed-no-pending';
      await observeRecovery(request, {
        type: 'store-recovery-completed',
        transactionId: request.transaction.id,
        recovered,
      });
    } catch (cause) {
      recoveryError = recoveryError
        ? new AggregateError(
            [recoveryError as Error, cause as Error],
            'Registry 与 Store 恢复存在失败项'
          )
        : cause;
      storeRecovery = 'failed';
      await observeRecovery(request, {
        type: 'store-recovery-failed',
        transactionId: request.transaction.id,
        error: cause,
      });
    }
    return {
      memoryState,
      fileState: snapshotCreated ? 'restored-by-transaction' : 'snapshot-not-created',
      rollback,
      storeRecovery,
      recoveryError,
    };
  }

  if (rollback.finalStatus === 'pending') {
    await observeRecovery(request, {
      type: 'store-recovery-deferred',
      transactionId: request.transaction.id,
    });
    try {
      await request.registry.reload();
      logResultSafely(
        () => debug(
          `[link-registry] Registry 磁盘重新同步完成: requestId=${request.requestId}, ` +
            `transaction=${request.transaction.id}, transactionStatus=pending, ` +
            `memory=reloaded-from-disk, storeRecovery=deferred-until-project-rollback`
        ),
        `link-registry-pending-reload-complete:${request.requestId}`
      );
      return {
        memoryState: 'reloaded-from-disk',
        fileState: snapshotCreated ? 'pending-transaction-recovery' : 'snapshot-not-created',
        rollback,
        storeRecovery: 'deferred-until-project-rollback',
      };
    } catch (cause) {
      recoveryError = cause;
      logResultSafely(
        () => debug(
          `[link-registry] Registry 磁盘重新同步失败: requestId=${request.requestId}, ` +
            `transaction=${request.transaction.id}, transactionStatus=pending, ` +
            `memory=uncertain, file=uncertain, message=${(cause as Error).message}`
        ),
        `link-registry-pending-reload-uncertain:${request.requestId}`
      );
      return {
        memoryState: 'uncertain',
        fileState: 'uncertain',
        rollback,
        storeRecovery: 'deferred-until-project-rollback',
        recoveryError,
      };
    }
  }

  return {
    memoryState: 'unchanged',
    fileState: snapshotCreated ? 'saved' : 'snapshot-not-created',
    rollback,
    storeRecovery: 'not-required',
  };
}

/** 形成唯一项目登记，保存 Registry，并依据事务真实状态完成失败恢复。 */
export class LinkRegistryCommitter {
  async commit(request: LinkRegistryCommitRequest): Promise<LinkRegistryCommitResult> {
    let stage: LinkRegistryCommitStage = 'snapshot-persisted-registry';
    let operation = 'snapshot-persisted-state';
    let snapshot: Registry | undefined;
    let snapshotCreated = false;
    let memoryState: LinkRegistryMemoryState = 'unchanged';
    let fileState: LinkRegistryFileState = 'snapshot-not-created';
    debug(
      `[link-registry] 提交开始: requestId=${request.requestId}, project=${request.projectHash}, ` +
        `projectPath=${request.project.path}, transaction=${request.transaction.id}, ` +
        `scopes=${request.scopes.length}, ` +
        `dependencies=${request.scopes.reduce((sum, scope) => sum + scope.linkedDependencies.length + scope.nestedLinkedDependencies.length, 0)}, ` +
        `implicit=${request.scopes.reduce((sum, scope) => sum + scope.implicitStoreReferences.length, 0)}, ` +
        `replacements=${request.replacements.length}`
    );
    try {
      snapshot = request.registry.snapshotPersistedState();
      debug(
        `[link-registry] 持久快照完成: requestId=${request.requestId}, source=persisted-state, ` +
          `projects=${Object.keys(snapshot.projects).length}, stores=${Object.keys(snapshot.stores).length}`
      );
      stage = 'snapshot-registry-file';
      operation = 'prepare-registry-file-snapshot';
      await request.transaction.prepareFileSnapshot(getRegistryPath(), 'registry-save');
      snapshotCreated = true;
      fileState = 'snapshot-created';
      debug(
        `[link-registry] 文件快照调用完成: requestId=${request.requestId}, ` +
          `transaction=${request.transaction.id}, path=${getRegistryPath()}, source=registry-save`
      );

      stage = 'replace-project-registrations';
      operation = 'remove-replaced-project-registrations';
      for (const replacement of request.replacements) {
        request.registry.removeProject(replacement.projectHash);
        memoryState = 'modified';
        debug(
          `[link-registry] 旧项目登记移除: requestId=${request.requestId}, ` +
            `project=${replacement.projectHash}, path=${replacement.path}, ` +
            `reason=${replacement.reason}, state=modified`
        );
      }

      stage = 'assemble-project-references';
      operation = 'merge-scope-and-historical-references';
      const currentDependencies = deduplicateDependencies(request.scopes.flatMap((scope) => [
        ...scope.linkedDependencies,
        ...scope.nestedLinkedDependencies,
      ]));
      const historicalDependencies = await retainHistoricalDependencies(request, currentDependencies);
      const dependencies = deduplicateDependencies([...currentDependencies, ...historicalDependencies]);
      const implicitReferences = mergeImplicitReferences(
        request,
        dependencies,
        request.scopes.flatMap((scope) => scope.implicitStoreReferences)
      );
      const draft: ProjectInfo = {
        ...request.project,
        dependencies,
        implicitStoreReferences: implicitReferences.length > 0 ? implicitReferences : undefined,
      };

      stage = 'apply-layout-conversions';
      operation = 'apply-pending-layout-conversions';
      const layoutResult: LinkLayoutConversionResult = await request.layoutCoordinator.apply({
        requestId: request.requestId,
        registry: request.registry,
        transaction: request.transaction,
        projectCoordinator: request.projectCoordinator,
        projectHash: request.projectHash,
        currentProject: draft,
        storePath: request.storePath,
      });

      stage = 'write-project-registration';
      operation = 'add-project-and-replace-store-references';
      request.registry.addProject(layoutResult.project);
      memoryState = 'modified';
      const storeKeys = new Set([
        ...layoutResult.project.dependencies.map((dependency) =>
          request.registry.getStoreKey(dependency.libName, dependency.commit, dependency.platform)
        ),
        ...(layoutResult.project.implicitStoreReferences ?? []).flatMap((reference) => reference.storeKeys),
      ]);
      debug(
        `[link-registry] 项目引用提交准备: requestId=${request.requestId}, ` +
          `project=${request.projectHash}, dependencies=${layoutResult.project.dependencies.length}, ` +
          `historicalRetained=${historicalDependencies.length}, ` +
          `implicit=${layoutResult.project.implicitStoreReferences?.length ?? 0}, ` +
          `storeKeys=${[...storeKeys].join(',') || 'none'}`
      );
      const references = request.registry.replaceProjectReferences(request.projectHash, storeKeys);
      const preparedCommitResult: Omit<
        LinkRegistryCommitResult,
        'status' | 'commitCall' | 'deferredIssue'
      > = {
        requestId: request.requestId,
        project: layoutResult.project,
        references,
        retainedHistoricalDependencies: historicalDependencies.length,
        conversions: layoutResult.conversions,
      };

      stage = 'save-registry';
      operation = 'save-project-registry';
      debug(
        `[link-registry] Registry 保存调用: requestId=${request.requestId}, ` +
          `project=${request.projectHash}, transaction=${request.transaction.id}, ` +
          `storeKeys=${[...storeKeys].length}, state=saving`
      );
      await request.registry.save();
      fileState = 'saved';

      stage = 'commit-project-transaction';
      operation = 'commit-project-transaction';
      debug(
        `[link-registry] 项目事务提交调用: requestId=${request.requestId}, ` +
          `project=${request.projectHash}, transaction=${request.transaction.id}, state=committing`
      );
      try {
        await request.transaction.commit();
      } catch (cause) {
        const status = request.transaction.getStatus();
        logResultSafely(
          () => debug(
            `[link-registry] 项目事务提交调用抛出: requestId=${request.requestId}, ` +
              `project=${request.projectHash}, transaction=${request.transaction.id}, ` +
              `status=${status}, message=${(cause as Error).message}`
          ),
          `link-registry-commit-threw:${request.requestId}:${status}`
        );
        if (status === 'committed') {
          return {
            status: 'committed',
            ...preparedCommitResult,
            commitCall: 'threw-after-commit',
            deferredIssue: cause,
          };
        }
        throw cause;
      }
      const committedStatus = request.transaction.getStatus();
      logResultSafely(
        () => debug(
          `[link-registry] 项目事务提交调用返回: requestId=${request.requestId}, ` +
            `project=${request.projectHash}, transaction=${request.transaction.id}, ` +
            `status=${committedStatus}`
        ),
        `link-registry-commit-returned:${request.requestId}:${committedStatus}`
      );
      if (committedStatus !== 'committed') {
        throw new Error(
          `项目事务提交调用返回后状态无效: transaction=${request.transaction.id}, ` +
            `status=${committedStatus}`
        );
      }
      logResultSafely(
        () => debug(
          `[link-registry] 提交完成: requestId=${request.requestId}, project=${request.projectHash}, ` +
            `transaction=${request.transaction.id}, transactionStatus=${committedStatus}, ` +
            `added=${preparedCommitResult.references.added.length}, ` +
            `removed=${preparedCommitResult.references.removed.length}, ` +
            `retained=${preparedCommitResult.references.retained.length}, ` +
            `conversions=${preparedCommitResult.conversions.length}`
        ),
        `link-registry-commit-complete:${request.requestId}`
      );
      return { status: 'committed', ...preparedCommitResult, commitCall: 'completed' };
    } catch (originalError) {
      const recovery = await recoverFailure(request, snapshot, snapshotCreated);
      memoryState = recovery.memoryState;
      fileState = recovery.fileState;
      logResultSafely(
        () => debug(
          `[link-registry] 提交失败恢复完成: requestId=${request.requestId}, ` +
            `project=${request.projectHash}, transaction=${request.transaction.id}, ` +
            `stage=${stage}, operation=${operation}, ` +
            `transactionStatus=${recovery.rollback.finalStatus}, ` +
            `rollbackErrors=${recovery.rollback.errors.length}, memory=${memoryState}, ` +
            `file=${fileState}, storeRecovery=${recovery.storeRecovery}, ` +
            `recoveryError=${recovery.recoveryError instanceof Error ? recovery.recoveryError.message : 'none'}`
        ),
        `link-registry-recovery-result:${request.requestId}:${recovery.rollback.finalStatus}:${memoryState}`
      );
      throw new LinkRegistryCommitError({
        requestId: request.requestId,
        stage,
        operation,
        registryMemoryState: memoryState,
        registryFileState: fileState,
        transactionStatus: recovery.rollback.finalStatus,
        rollback: recovery.rollback,
        storeRecovery: recovery.storeRecovery,
        originalError,
        recoveryError: recovery.recoveryError,
      });
    }
  }
}
