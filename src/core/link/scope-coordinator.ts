import { debug } from '../../utils/logger.js';
import type {
  LinkScopeCancelledResult,
  LinkScopeCompletedResult,
  LinkScopeExecutionResult,
} from './types.js';

export interface LinkSubmoduleScope<TRequest> {
  scopeName: string;
  scopePath: string;
  createRequest: (finalLinkPlatforms: string[], dryRun: boolean) => TRequest;
}

export interface LinkScopeCoordinatorPresentationEvent {
  kind: 'submodule-scope';
  action: 'started';
  requestId: string;
  projectRoot: string;
  transactionId: string;
  scopeName: string;
  scopePath: string;
  dryRun: boolean;
}

/** 外层作用域顺序的展示端口；命令适配器负责把业务事件转换为终端内容。 */
export interface LinkScopeCoordinatorPresentation {
  present(event: LinkScopeCoordinatorPresentationEvent): void;
}

export interface LinkScopeCoordinatorRequest<TRequest> {
  requestId: string;
  projectRoot: string;
  transactionId: string;
  dryRun: boolean;
  mainRequest: TRequest;
  submodules: LinkSubmoduleScope<TRequest>[];
  executeScope: (request: TRequest) => Promise<LinkScopeExecutionResult>;
  presentation: LinkScopeCoordinatorPresentation;
}

export interface LinkScopeCancellationContext {
  result: LinkScopeCancelledResult;
  scopePath: string;
  completedSubmodules: string[];
  remainingSubmodules: string[];
}

export type LinkScopeCoordinatorResult =
  | {
      status: 'completed';
      mainResult: LinkScopeCompletedResult;
      subResults: LinkScopeCompletedResult[];
    }
  | {
      status: 'dry-run-completed';
      mainResult: LinkScopeCompletedResult;
    }
  | {
      status: 'cancelled';
      cancellation: LinkScopeCancellationContext;
    };

/**
 * 统一执行主项目与子模块作用域。
 *
 * 此协调器只决定作用域顺序和终止条件。单个作用域仍负责依赖解析、下载、
 * Store 导入与项目目录操作；调用方负责取消时的事务和 Registry 恢复。
 */
export class LinkScopeCoordinator<TRequest> {
  async execute(
    request: LinkScopeCoordinatorRequest<TRequest>
  ): Promise<LinkScopeCoordinatorResult> {
    debug(
      `[link-scope] 作用域协调开始: request=${request.requestId}, ` +
        `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
        `dryRun=${request.dryRun}, submodules=${request.submodules.length}, ` +
        'stage=execute-main-scope'
    );

    const mainResult = await this.executeOne(request, 'main', '主项目', request.mainRequest);
    if (mainResult.status === 'cancelled') {
      return this.cancelledResult(request, {
        result: mainResult,
        scopePath: 'main',
        completedSubmodules: [],
        remainingSubmodules: request.submodules.map((item) => item.scopePath),
      });
    }

    if (request.dryRun) {
      for (const [index, submodule] of request.submodules.entries()) {
        this.presentSubmodule(request, submodule, true);
        const result = await this.executeOne(
          request,
          submodule.scopePath,
          submodule.scopeName,
          submodule.createRequest(mainResult.finalLinkPlatforms, true)
        );
        if (result.status === 'cancelled') {
          return this.cancelledResult(request, {
            result,
            scopePath: submodule.scopePath,
            completedSubmodules: request.submodules
              .slice(0, index)
              .map((item) => item.scopePath),
            remainingSubmodules: request.submodules
              .slice(index + 1)
              .map((item) => item.scopePath),
          });
        }
      }
      debug(
        `[link-scope] 作用域协调完成: request=${request.requestId}, ` +
          `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
          `main=completed, submodules=${request.submodules.length}, ` +
          `finalLinkPlatforms=${mainResult.finalLinkPlatforms.join(',') || 'none'}, ` +
          `orderedScopes=${['main', ...request.submodules.map((item) => item.scopePath)].join('>')}, ` +
          'output=dry-run-completed'
      );
      return { status: 'dry-run-completed', mainResult };
    }

    const subResults: LinkScopeCompletedResult[] = [];
    for (const [index, submodule] of request.submodules.entries()) {
      this.presentSubmodule(request, submodule, false);
      const result = await this.executeOne(
        request,
        submodule.scopePath,
        submodule.scopeName,
        submodule.createRequest(mainResult.finalLinkPlatforms, false)
      );
      if (result.status === 'cancelled') {
        return this.cancelledResult(request, {
          result,
          scopePath: submodule.scopePath,
          completedSubmodules: request.submodules
            .slice(0, index)
            .map((item) => item.scopePath),
          remainingSubmodules: request.submodules
            .slice(index + 1)
            .map((item) => item.scopePath),
        });
      }
      subResults.push(result);
    }

    debug(
      `[link-scope] 作用域协调完成: request=${request.requestId}, ` +
        `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
        `main=completed, submodules=${subResults.length}, ` +
        `finalLinkPlatforms=${mainResult.finalLinkPlatforms.join(',') || 'none'}, ` +
        `orderedScopes=${['main', ...request.submodules.map((item) => item.scopePath)].join('>')}, ` +
        'output=completed'
    );
    return { status: 'completed', mainResult, subResults };
  }

  private async executeOne(
    request: LinkScopeCoordinatorRequest<TRequest>,
    scopePath: string,
    scopeName: string,
    scopeRequest: TRequest
  ): Promise<LinkScopeExecutionResult> {
    debug(
      `[link-scope] 作用域执行开始: request=${request.requestId}, ` +
        `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
        `scope=${scopePath}, scopeName=${scopeName}, stage=execute-scope`
    );
    try {
      const result = await request.executeScope(scopeRequest);
      debug(
        `[link-scope] 作用域执行返回: request=${request.requestId}, ` +
          `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
          `scope=${scopePath}, scopeName=${scopeName}, result=${result.status}, ` +
          `stage=${result.status === 'cancelled' ? result.stage : 'scope-completed'}`
      );
      return result;
    } catch (err) {
      debug(
        `[link-scope] 作用域执行失败: request=${request.requestId}, ` +
          `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
          `scope=${scopePath}, scopeName=${scopeName}, output=failed, ` +
          `message=${err instanceof Error ? err.message : String(err)}`
      );
      throw err;
    }
  }

  private cancelledResult(
    request: LinkScopeCoordinatorRequest<TRequest>,
    context: LinkScopeCancellationContext
  ): Extract<LinkScopeCoordinatorResult, { status: 'cancelled' }> {
    const { result, scopePath, completedSubmodules, remainingSubmodules } = context;
    debug(
      `[link-scope] 作用域协调取消: request=${request.requestId}, ` +
        `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
        `scope=${scopePath}, scopeName=${result.scopeName}, stage=${result.stage}, ` +
        `reason=${result.reason}, ` +
        `completedSubmodules=${completedSubmodules.join(',') || 'none'}, ` +
        `remainingSubmodules=${remainingSubmodules.join(',') || 'none'}, ` +
        'remainingScopes=skipped, action=return-cancellation-context, output=cancelled'
    );
    return { status: 'cancelled', cancellation: context };
  }

  private presentSubmodule(
    request: LinkScopeCoordinatorRequest<TRequest>,
    submodule: LinkSubmoduleScope<TRequest>,
    dryRun: boolean
  ): void {
    debug(
      `[link-scope] 子模块展示开始: request=${request.requestId}, ` +
        `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
        `scope=${submodule.scopePath}, scopeName=${submodule.scopeName}, dryRun=${dryRun}`
    );
    try {
      request.presentation.present({
        kind: 'submodule-scope',
        action: 'started',
        requestId: request.requestId,
        projectRoot: request.projectRoot,
        transactionId: request.transactionId,
        scopeName: submodule.scopeName,
        scopePath: submodule.scopePath,
        dryRun,
      });
    } catch (err) {
      debug(
        `[link-scope] 子模块展示失败: request=${request.requestId}, ` +
          `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
          `scope=${submodule.scopePath}, scopeName=${submodule.scopeName}, ` +
          `output=failed, message=${err instanceof Error ? err.message : String(err)}`
      );
      throw err;
    }
    debug(
      `[link-scope] 子模块展示完成: request=${request.requestId}, ` +
        `project=${request.projectRoot}, transaction=${request.transactionId}, ` +
        `scope=${submodule.scopePath}, scopeName=${submodule.scopeName}, output=presented`
    );
  }
}
