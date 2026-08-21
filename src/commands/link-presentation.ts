import {
  checkboxWithCancel,
  confirmAction,
  PROMPT_CANCELLED,
  selectOption,
  selectOptionalConfigs,
  selectPlatforms,
} from '../utils/prompt.js';
import { debug } from '../utils/logger.js';
import type {
  LinkCapacityCleanupSelectionRequest,
  LinkDownloadConfirmationRequest,
  LinkExtraPlatformSelectionRequest,
  LinkInteraction,
  LinkInteractionContext,
  LinkOptionalConfigSelectionRequest,
  LinkPlatformSelectionRequest,
  LinkPresentationEvent,
  LinkPresentationObserver,
} from '../core/link/interaction.js';

function safeObserve(observer: LinkPresentationObserver | undefined, event: LinkPresentationEvent): void {
  if (!observer) return;
  try {
    observer(event);
  } catch (error) {
    debug(
      `[link-interaction] 展示观察回调异常: requestId=${event.requestId}, stage=${event.stage}, ` +
        `kind=${event.kind}, message=${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function contextOf(request: LinkInteractionContext): LinkInteractionContext {
  return {
    requestId: request.requestId,
    projectRoot: request.projectRoot,
    scopeName: request.scopeName,
    stage: request.stage,
  };
}

export interface LinkPresentationOptions {
  observe?: LinkPresentationObserver;
}

/**
 * 命令层交互适配器。它只负责把结构化请求转换为既有 prompt 文案，
 * 选择结果和取消标记原样返回，不读取 Registry、Store 或项目目录。
 */
export function createLinkPresentation(options: LinkPresentationOptions = {}): LinkInteraction {
  const observe = options.observe;
  const run = async <T>(
    request: LinkInteractionContext,
    input: unknown,
    action: () => Promise<T>
  ): Promise<T> => {
    const context = contextOf(request);
    safeObserve(observe, { ...context, kind: 'request', input });
    debug(
      `[link-interaction] 交互请求: requestId=${context.requestId}, project=${context.projectRoot ?? 'unknown'}, ` +
        `scope=${context.scopeName ?? 'root'}, stage=${context.stage}`
    );
    try {
      const output = await action();
      safeObserve(observe, { ...context, kind: 'result', output });
      debug(
        `[link-interaction] 用户返回: requestId=${context.requestId}, stage=${context.stage}, ` +
          `result=${output === PROMPT_CANCELLED ? 'cancelled' : JSON.stringify(output)}`
      );
      return output;
    } catch (error) {
      safeObserve(observe, { ...context, kind: 'callback-error', error });
      debug(
        `[link-interaction] 交互失败: requestId=${context.requestId}, stage=${context.stage}, ` +
          `error=${error instanceof Error ? error.message : String(error)}`
      );
      throw error;
    }
  };

  return {
    selectPlatforms(request: LinkPlatformSelectionRequest) {
      return run(request, { remembered: request.remembered ?? [], optionCount: undefined }, () =>
        selectPlatforms(request.remembered)
      );
    },
    selectOptionalConfigs(request: LinkOptionalConfigSelectionRequest) {
      return run(request, { optionCount: request.configs.length, options: request.options }, () =>
        selectOptionalConfigs(request.configs, request.options)
      );
    },
    selectExtraPlatforms(request: LinkExtraPlatformSelectionRequest) {
      const choices = [...request.requestedPlatforms, ...request.extraPlatforms];
      return run(request, { optionCount: choices.length, choices }, () =>
        checkboxWithCancel({
          message: '选择要链接的平台 (未选择的将被删除):',
          choices: choices.map((platform) => ({
            name: platform,
            value: platform,
            checked: request.requestedPlatforms.includes(platform),
          })),
        })
      );
    },
    confirmDownloads(request: LinkDownloadConfirmationRequest) {
      return run(request, { optionCount: request.items.length, items: request.items }, () =>
        confirmAction(`是否下载以上 ${request.items.length} 个库?`, request.defaultValue)
      );
    },
    selectCapacityCleanup(request: LinkCapacityCleanupSelectionRequest) {
      return run(request, { optionCount: request.choices.length, choices: request.choices }, () =>
        selectOption('选择清理方式:', request.choices)
      );
    },
  };
}

export const defaultLinkPresentation = createLinkPresentation();

export { PROMPT_CANCELLED };
