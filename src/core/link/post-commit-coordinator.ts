import type { CleanStrategy } from '../../types/index.js';
import { debug } from '../../utils/logger.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import type { StoreLayoutConversionResult } from '../store-import.js';
import {
  buildHalfCleanupSelectionSummary,
  buildUnreferencedSelectionSummary,
  type SpaceService,
} from '../space/service.js';
import type { CleanupExecutionResult } from '../space/types.js';
import {
  LINK_INTERACTION_CANCELLED,
  type LinkInteraction,
} from './interaction.js';
import type { LinkLayoutConversionCoordinator } from './layout-conversion-coordinator.js';
import type { LinkScopeCompletedResult } from './types.js';

const DEFAULT_UNREFERENCED_THRESHOLD = 10 * 1024 * 1024 * 1024;

export interface LinkCompletedScope {
  scopeName: string;
  scopePath: string;
  result: LinkScopeCompletedResult;
}

export interface LinkScopeCompletionSummary {
  scopeName: string;
  scopePath: string;
  topLevelCount: number;
  nestedCount: number;
  totalCount: number;
}

export interface LinkCompletionSummary {
  main: LinkScopeCompletionSummary;
  submodules: LinkScopeCompletionSummary[];
  totalLinked: number;
  savedBytes: number;
}

export interface LinkPostCommitSpaceSummary {
  physicalBytes: number;
  unreferencedCount: number;
  unreferencedBytes: number;
}

export type LinkCapacityCleanupResult =
  | { status: 'not-applicable' }
  | { status: 'below-threshold'; threshold: number }
  | { status: 'manual'; threshold: number }
  | { status: 'skipped'; threshold: number }
  | {
      status: 'completed';
      threshold: number;
      removedCount: number;
      releasedBytes: number;
    };

export interface LinkPostCommitResult {
  status: 'completed';
  completion: LinkCompletionSummary;
  space: LinkPostCommitSpaceSummary;
  capacityCleanup: LinkCapacityCleanupResult;
}

export type LinkPostCommitPresentationEvent =
  | { type: 'completion-summary'; summary: LinkCompletionSummary }
  | { type: 'space-summary'; physicalBytes: number }
  | { type: 'unreferenced-summary'; count: number; registeredBytes: number }
  | { type: 'capacity-threshold-exceeded'; registeredBytes: number; threshold: number }
  | { type: 'capacity-manual-hint' }
  | { type: 'cleanup-plan-warning'; message: string }
  | { type: 'cleanup-started'; planId: string }
  | { type: 'cleanup-completed'; removedCount: number; releasedBytes: number };

export interface LinkPostCommitPresentation {
  present(event: LinkPostCommitPresentationEvent): void | Promise<void>;
}

export interface LinkPostCommitSettings {
  getCleanStrategy(): Promise<CleanStrategy | undefined>;
  getUnreferencedThreshold(): Promise<number | undefined>;
  isInteractive(): boolean;
  assumeYes(): boolean;
}

export interface LinkUpdateChecker {
  check(): Promise<void>;
}

export interface LinkPostCommitRequest {
  requestId: string;
  projectRoot: string;
  projectHash: string;
  transactionId: string;
  mainScope: LinkCompletedScope;
  submodules: LinkCompletedScope[];
  conversions: StoreLayoutConversionResult[];
  layoutCoordinator: LinkLayoutConversionCoordinator;
  storePath: string;
  spaceService: SpaceService;
  interaction: Pick<LinkInteraction, 'selectCapacityCleanup'>;
  presentation: LinkPostCommitPresentation;
  settings: LinkPostCommitSettings;
  updateChecker: LinkUpdateChecker;
}

export type LinkPostCommitStage =
  | 'finalize-layout-conversions'
  | 'cleanup-layout-downloads'
  | 'build-completion-summary'
  | 'build-space-summary'
  | 'read-capacity-policy'
  | 'select-capacity-cleanup'
  | 'prepare-capacity-cleanup'
  | 'execute-capacity-cleanup'
  | 'check-updates';

export type LinkPostCommitLayoutState =
  | 'unchanged'
  | 'finalizing'
  | 'completed'
  | 'download-cleanup'
  | 'recovery-required';

export type LinkPostCommitCapacityState =
  | 'not-started'
  | 'plan-persisting'
  | 'executing'
  | 'completed'
  | 'partial'
  | 'recovery-required';

export class LinkPostCommitError extends Error {
  readonly projectTransaction = 'committed' as const;

  constructor(
    readonly requestId: string,
    readonly stage: LinkPostCommitStage,
    readonly operation: string,
    readonly layoutState: LinkPostCommitLayoutState,
    readonly capacityState: LinkPostCommitCapacityState,
    readonly originalError: unknown
  ) {
    const detail = originalError instanceof Error ? originalError.message : String(originalError);
    super(
      `链接提交后处理失败: requestId=${requestId}, stage=${stage}, ` +
        `operation=${operation}, projectTransaction=committed, detail=${detail}`,
      { cause: originalError }
    );
    this.name = 'LinkPostCommitError';
  }
}

function summarizeScope(scope: LinkCompletedScope): LinkScopeCompletionSummary {
  const { result } = scope;
  const topLevelCount =
    result.stats.linked +
    result.stats.relink +
    result.stats.replace +
    result.stats.absorb +
    result.stats.linkNew +
    result.downloadedLibs.length;
  const nestedCount = result.nestedLinkedDeps.length;
  return {
    scopeName: scope.scopeName,
    scopePath: scope.scopePath,
    topLevelCount,
    nestedCount,
    totalCount: topLevelCount + nestedCount,
  };
}

export function buildLinkCompletionSummary(
  mainScope: LinkCompletedScope,
  submodules: LinkCompletedScope[]
): LinkCompletionSummary {
  const main = summarizeScope(mainScope);
  const summarizedSubmodules = submodules.map(summarizeScope);
  return {
    main,
    submodules: summarizedSubmodules,
    totalLinked:
      main.totalCount +
      summarizedSubmodules.reduce((sum, scope) => sum + scope.totalCount, 0),
    savedBytes:
      mainScope.result.savedBytes +
      submodules.reduce((sum, scope) => sum + scope.result.savedBytes, 0),
  };
}

/**
 * 协调项目事务提交后的固定处理顺序。
 *
 * 此阶段的项目事务和 Registry 已经提交；任何失败都只能保留恢复日志并向上报告，
 * 不能触发项目事务回滚。展示由命令层适配器处理，核心模块只发送结构化事件。
 */
export class LinkPostCommitCoordinator {
  async execute(request: LinkPostCommitRequest): Promise<LinkPostCommitResult> {
    let stage: LinkPostCommitStage = 'finalize-layout-conversions';
    let operation = 'initialize-post-commit';
    let layoutState: LinkPostCommitLayoutState = 'unchanged';
    let capacityState: LinkPostCommitCapacityState = 'not-started';

    debug(
      `[link-post-commit] 提交后协调开始: requestId=${request.requestId}, ` +
        `project=${request.projectRoot}, projectHash=${request.projectHash}, ` +
        `transaction=${request.transactionId}, projectTransaction=committed, ` +
        `conversions=${request.conversions.length}, scopes=${1 + request.submodules.length}, ` +
        `store=${request.storePath}`
    );

    try {
      for (const conversion of request.conversions) {
        stage = 'finalize-layout-conversions';
        operation = `finalize-store-layout:${conversion.direction}`;
        layoutState = 'finalizing';
        debug(
          `[link-post-commit] 布局转换结束处理调用: requestId=${request.requestId}, ` +
            `projectTransaction=${request.transactionId}, ` +
            `conversionTransaction=${conversion.transactionId}, direction=${conversion.direction}, ` +
            `lib=${conversion.libName}, commit=${conversion.commit}, state=finalizing`
        );
        try {
          await conversion.finalize();
        } catch (error) {
          layoutState = 'recovery-required';
          debug(
            `[link-post-commit] 布局转换结束处理失败: requestId=${request.requestId}, ` +
              `projectTransaction=${request.transactionId}, ` +
              `conversionTransaction=${conversion.transactionId}, direction=${conversion.direction}, ` +
              `lib=${conversion.libName}, commit=${conversion.commit}, ` +
              `state=recovery-required, message=${error instanceof Error ? error.message : String(error)}`
          );
          throw error;
        }
        layoutState = 'completed';
        debug(
          `[link-post-commit] 布局转换结束处理返回: requestId=${request.requestId}, ` +
            `projectTransaction=${request.transactionId}, ` +
            `conversionTransaction=${conversion.transactionId}, direction=${conversion.direction}, ` +
            `lib=${conversion.libName}, commit=${conversion.commit}, output=completed`
        );
      }

      stage = 'cleanup-layout-downloads';
      layoutState = 'download-cleanup';
      operation = 'cleanup-general-layout-downloads';
      await this.cleanupLayoutQueue(
        request,
        'general',
        request.layoutCoordinator.generalQueue.list().length,
        () => request.layoutCoordinator.generalQueue.cleanup()
      );
      operation = 'cleanup-platform-layout-downloads';
      await this.cleanupLayoutQueue(
        request,
        'platform',
        request.layoutCoordinator.platformQueue.list().length,
        () => request.layoutCoordinator.platformQueue.cleanup()
      );
      layoutState = 'completed';

      stage = 'build-completion-summary';
      operation = 'build-link-report';
      const completion = buildLinkCompletionSummary(request.mainScope, request.submodules);
      debug(
        `[link-post-commit] 链接统计形成: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}, main=${completion.main.totalCount}, ` +
          `submodules=${completion.submodules.length}, total=${completion.totalLinked}, ` +
          `savedBytes=${completion.savedBytes}`
      );
      operation = 'present-completion-summary';
      await this.present(request, { type: 'completion-summary', summary: completion });

      stage = 'build-space-summary';
      operation = 'build-link-report';
      debug(
        `[link-post-commit] 空间快照调用: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}, mode=summary, store=${request.storePath}`
      );
      const snapshot = await request.spaceService.buildSnapshot('summary');
      debug(
        `[link-post-commit] 空间快照返回: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}, physicalBytes=${snapshot.totals.physical.bytes}`
      );
      operation = 'present-space-summary';
      await this.present(request, {
        type: 'space-summary',
        physicalBytes: snapshot.totals.physical.bytes,
      });

      operation = 'build-cleanup-candidates';
      debug(
        `[link-post-commit] 无引用候选计算调用: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}, snapshot=${snapshot.id}`
      );
      const cleanupCandidates = request.spaceService.getCleanupCandidates(snapshot);
      const allCleanup = buildUnreferencedSelectionSummary(cleanupCandidates);
      const space: LinkPostCommitSpaceSummary = {
        physicalBytes: snapshot.totals.physical.bytes,
        unreferencedCount: allCleanup.platformCount,
        unreferencedBytes: allCleanup.registeredBytes,
      };
      debug(
        `[link-post-commit] 无引用候选计算返回: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}, ` +
          `candidates=${cleanupCandidates.length}, unreferenced=${space.unreferencedCount}, ` +
          `unreferencedBytes=${space.unreferencedBytes}`
      );

      let capacityCleanup: LinkCapacityCleanupResult = { status: 'not-applicable' };
      if (allCleanup.platformCount > 0) {
        operation = 'present-unreferenced-summary';
        await this.present(request, {
          type: 'unreferenced-summary',
          count: allCleanup.platformCount,
          registeredBytes: allCleanup.registeredBytes,
        });

        stage = 'read-capacity-policy';
        operation = 'read-clean-strategy';
        const cleanStrategy = await request.settings.getCleanStrategy();
        debug(
          `[link-post-commit] 容量策略读取返回: requestId=${request.requestId}, ` +
            `transaction=${request.transactionId}, strategy=${cleanStrategy}, ` +
            `unreferencedBytes=${allCleanup.registeredBytes}`
        );
        if (cleanStrategy === 'capacity') {
          operation = 'read-unreferenced-threshold';
          const threshold =
            (await request.settings.getUnreferencedThreshold()) ??
            DEFAULT_UNREFERENCED_THRESHOLD;
          debug(
            `[link-post-commit] 容量阈值读取返回: requestId=${request.requestId}, ` +
              `transaction=${request.transactionId}, threshold=${threshold}, ` +
              `exceeded=${allCleanup.registeredBytes > threshold}`
          );
          if (allCleanup.registeredBytes > threshold) {
            operation = 'present-capacity-threshold';
            await this.present(request, {
              type: 'capacity-threshold-exceeded',
              registeredBytes: allCleanup.registeredBytes,
              threshold,
            });

            if (!request.settings.assumeYes() && request.settings.isInteractive()) {
              const halfCleanup = buildHalfCleanupSelectionSummary(cleanupCandidates);
              stage = 'select-capacity-cleanup';
              operation = 'select-capacity-cleanup';
              const action = await request.interaction.selectCapacityCleanup({
                requestId: `${request.requestId}:capacity-cleanup`,
                projectRoot: request.projectRoot,
                stage: 'capacity-cleanup-selection',
                halfBytes: halfCleanup.registeredBytes,
                allBytes: allCleanup.registeredBytes,
              });
              debug(
                `[link-post-commit] 容量清理选择返回: requestId=${request.requestId}, ` +
                  `transaction=${request.transactionId}, action=${
                    action === LINK_INTERACTION_CANCELLED ? 'cancelled' : action
                  }, threshold=${threshold}`
              );

              if (action === LINK_INTERACTION_CANCELLED || action === 'skip') {
                capacityCleanup = { status: 'skipped', threshold };
              } else {
                const cleanup = action === 'half' ? halfCleanup : allCleanup;
                stage = 'prepare-capacity-cleanup';
                operation = 'build-capacity-cleanup-plan';
                debug(
                  `[link-post-commit] 容量清理计划形成调用: requestId=${request.requestId}, ` +
                    `transaction=${request.transactionId}, selection=${action}, ` +
                    `selections=${cleanup.selections.length}, ` +
                    `selectedPlatforms=${cleanup.platformCount}, ` +
                    `registeredBytes=${cleanup.registeredBytes}`
                );
                const plan = await request.spaceService.buildCleanupPlan({
                  reason: 'capacity',
                  selections: cleanup.selections,
                  requireUnreferenced: true,
                });
                debug(
                  `[link-post-commit] 容量清理计划形成: requestId=${request.requestId}, ` +
                    `transaction=${request.transactionId}, plan=${plan.id}, ` +
                    `selection=${action}, groups=${plan.groups.length}, ` +
                    `expectedRelease=${plan.expectedRelease.bytes}, warnings=${plan.warnings.length}`
                );
                for (const planWarning of plan.warnings) {
                  operation = 'present-cleanup-plan-warning';
                  await this.present(request, {
                    type: 'cleanup-plan-warning',
                    message: planWarning,
                  });
                }
                operation = 'present-cleanup-started';
                await this.present(request, { type: 'cleanup-started', planId: plan.id });
                const cleanupExecutor = request.spaceService.createCleanupExecutor();
                operation = 'persist-capacity-cleanup-plan';
                capacityState = 'plan-persisting';
                debug(
                  `[link-post-commit] 容量清理计划持久化调用: requestId=${request.requestId}, ` +
                    `transaction=${request.transactionId}, plan=${plan.id}, groups=${plan.groups.length}`
                );
                const preparedCleanup = await cleanupExecutor.prepare(plan);
                debug(
                  `[link-post-commit] 容量清理计划持久化返回: requestId=${request.requestId}, ` +
                    `transaction=${request.transactionId}, plan=${plan.id}, output=prepared`
                );

                stage = 'execute-capacity-cleanup';
                operation = 'execute-capacity-cleanup';
                capacityState = 'executing';
                debug(
                  `[link-post-commit] 容量清理执行调用: requestId=${request.requestId}, ` +
                    `transaction=${request.transactionId}, plan=${plan.id}`
                );
                let cleanupResult: CleanupExecutionResult;
                try {
                  cleanupResult = await cleanupExecutor.executePrepared(preparedCleanup);
                } catch (error) {
                  capacityState = 'recovery-required';
                  debug(
                    `[link-post-commit] 容量清理执行失败: requestId=${request.requestId}, ` +
                      `transaction=${request.transactionId}, plan=${plan.id}, ` +
                      `state=recovery-required, message=${
                        error instanceof Error ? error.message : String(error)
                      }`
                  );
                  throw error;
                }
                debug(
                  `[link-post-commit] 容量清理执行返回: requestId=${request.requestId}, ` +
                    `transaction=${request.transactionId}, plan=${plan.id}, ` +
                    `status=${cleanupResult.status}, succeeded=${cleanupResult.succeeded.length}, ` +
                    `failed=${cleanupResult.failed.length}, releasedBytes=${cleanupResult.released.bytes}`
                );
                if (cleanupResult.status !== 'completed') {
                  capacityState = 'partial';
                  throw new CommandFailure({
                    exitCode: EXIT_CODES.IOERR,
                    message:
                      `容量清理未完整完成: ${cleanupResult.failed
                        .map((item) => item.message)
                        .join('; ')}`,
                  });
                }
                capacityState = 'completed';
                capacityCleanup = {
                  status: 'completed',
                  threshold,
                  removedCount: cleanupResult.succeeded.length,
                  releasedBytes: cleanupResult.released.bytes,
                };
                operation = 'present-cleanup-completed';
                await this.present(request, {
                  type: 'cleanup-completed',
                  removedCount: cleanupResult.succeeded.length,
                  releasedBytes: cleanupResult.released.bytes,
                });
              }
            } else {
              operation = 'present-capacity-manual-hint';
              await this.present(request, { type: 'capacity-manual-hint' });
              capacityCleanup = { status: 'manual', threshold };
            }
          } else {
            capacityCleanup = { status: 'below-threshold', threshold };
          }
        }
      }

      stage = 'check-updates';
      operation = 'check-for-updates';
      debug(
        `[link-post-commit] 更新检查调用: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}`
      );
      await request.updateChecker.check();
      debug(
        `[link-post-commit] 更新检查返回: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}, output=completed`
      );

      debug(
        `[link-post-commit] 提交后协调完成: requestId=${request.requestId}, ` +
          `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
          `projectTransaction=committed, layoutState=${layoutState}, ` +
          `capacityState=${capacityState}, capacityResult=${capacityCleanup.status}, ` +
          `totalLinked=${completion.totalLinked}, ` +
          `physicalBytes=${space.physicalBytes}, output=completed`
      );
      return { status: 'completed', completion, space, capacityCleanup };
    } catch (error) {
      debug(
        `[link-post-commit] 提交后协调失败: requestId=${request.requestId}, ` +
          `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
          `stage=${stage}, operation=${operation}, projectTransaction=committed, ` +
          `layoutState=${layoutState}, capacityState=${capacityState}, ` +
          `message=${error instanceof Error ? error.message : String(error)}, ` +
          `action=preserve-committed-project-and-cleanup-downloads`
      );
      await this.cleanupRetainedDownloads(request);
      throw new LinkPostCommitError(
        request.requestId,
        stage,
        operation,
        layoutState,
        capacityState,
        error
      );
    }
  }

  private async present(
    request: LinkPostCommitRequest,
    event: LinkPostCommitPresentationEvent
  ): Promise<void> {
    debug(
      `[link-post-commit] 展示调用: requestId=${request.requestId}, ` +
        `transaction=${request.transactionId}, event=${event.type}`
    );
    try {
      await request.presentation.present(event);
    } catch (error) {
      debug(
        `[link-post-commit] 展示失败: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}, event=${event.type}, ` +
          `message=${error instanceof Error ? error.message : String(error)}`
      );
      throw error;
    }
    debug(
      `[link-post-commit] 展示返回: requestId=${request.requestId}, ` +
        `transaction=${request.transactionId}, event=${event.type}, output=presented`
    );
  }

  private async cleanupLayoutQueue(
    request: LinkPostCommitRequest,
    queue: 'general' | 'platform',
    pending: number | 'unknown',
    cleanup: () => Promise<void>
  ): Promise<void> {
    debug(
      `[link-post-commit] 布局下载队列清理调用: requestId=${request.requestId}, ` +
        `transaction=${request.transactionId}, queue=${queue}, pending=${pending}`
    );
    try {
      await cleanup();
    } catch (error) {
      debug(
        `[link-post-commit] 布局下载队列清理失败: requestId=${request.requestId}, ` +
          `transaction=${request.transactionId}, queue=${queue}, pending=${pending}, ` +
          `message=${error instanceof Error ? error.message : String(error)}`
      );
      throw error;
    }
    debug(
      `[link-post-commit] 布局下载队列清理返回: requestId=${request.requestId}, ` +
        `transaction=${request.transactionId}, queue=${queue}, pending=${pending}, ` +
        'output=completed'
    );
  }

  private async cleanupRetainedDownloads(request: LinkPostCommitRequest): Promise<void> {
    const participants = [
      {
        name: 'general' as const,
        pending: () => request.layoutCoordinator.generalQueue.list().length,
        cleanup: () => request.layoutCoordinator.generalQueue.cleanup(),
      },
      {
        name: 'platform' as const,
        pending: () => request.layoutCoordinator.platformQueue.list().length,
        cleanup: () => request.layoutCoordinator.platformQueue.cleanup(),
      },
    ];
    const results = await Promise.allSettled(
      participants.map(async (participant) => {
        let pending: number | 'unknown' = 'unknown';
        try {
          pending = participant.pending();
        } catch (error) {
          debug(
            `[link-post-commit] 失败后布局下载队列读取异常: requestId=${request.requestId}, ` +
              `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
              `participant=${participant.name}, ` +
              `error=${error instanceof Error ? error.message : String(error)}, ` +
              'action=continue-cleanup'
          );
        }
        await this.cleanupLayoutQueue(
          request,
          participant.name,
          pending,
          participant.cleanup
        );
      })
    );
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') return;
      const participant = participants[index];
      debug(
        `[link-post-commit] 失败后布局下载清理参与者异常: requestId=${request.requestId}, ` +
          `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
          `participant=${participant.name}, ` +
          `error=${result.reason instanceof Error ? result.reason.message : String(result.reason)}, ` +
          'action=preserve-primary-error-and-continue'
      );
    });
    debug(
      `[link-post-commit] 失败后布局下载清理返回: requestId=${request.requestId}, ` +
        `transaction=${request.transactionId}, failedParticipants=${results.filter((result) => result.status === 'rejected').length}, ` +
        'output=completed'
    );
  }
}
