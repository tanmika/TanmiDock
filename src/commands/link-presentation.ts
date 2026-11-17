import {
  checkboxWithCancel,
  confirmAction,
  PROMPT_CANCELLED,
  selectOption,
  selectOptionalConfigs,
  selectPlatforms,
} from '../utils/prompt.js';
import { blank, debug, info, separator } from '../utils/logger.js';
import { formatSize } from '../utils/disk.js';
import { LINK_INTERACTION_CANCELLED } from '../core/link/interaction.js';
import type {
  LinkCapacityCleanupSelectionRequest,
  LinkCapacityCleanupSelection,
  LinkDownloadConfirmationRequest,
  LinkExtraPlatformSelectionRequest,
  LinkGeneralOverwriteConfirmationRequest,
  LinkInteraction,
  LinkInteractionContext,
  LinkInteractionResult,
  LinkOptionalConfigSelectionRequest,
  LinkPlatformSelectionRequest,
  LinkPresentationEvent,
  LinkPresentationObserver,
  LinkSubmoduleSelectionRequest,
} from '../core/link/interaction.js';
import type {
  LinkScopeCoordinatorPresentation,
} from '../core/link/scope-coordinator.js';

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
    action: () => Promise<T | typeof PROMPT_CANCELLED>
  ): Promise<LinkInteractionResult<T>> => {
    const context = contextOf(request);
    safeObserve(observe, { ...context, kind: 'request', input });
    debug(
      `[link-interaction] 交互请求: requestId=${context.requestId}, project=${context.projectRoot ?? 'unknown'}, ` +
        `scope=${context.scopeName ?? 'root'}, stage=${context.stage}`
    );
    try {
      const promptOutput = await action();
      const output = promptOutput === PROMPT_CANCELLED
        ? LINK_INTERACTION_CANCELLED
        : promptOutput;
      safeObserve(observe, { ...context, kind: 'result', output });
      debug(
        `[link-interaction] 用户返回: requestId=${context.requestId}, stage=${context.stage}, ` +
          `result=${output === LINK_INTERACTION_CANCELLED ? 'cancelled' : JSON.stringify(output)}`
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
    selectSubmodules(request: LinkSubmoduleSelectionRequest) {
      const choices = request.candidates.map((candidate) => ({
        name: `${candidate.name} (${candidate.dependencyCount} 个库)`,
        value: candidate.relativePath,
        checked: request.remembered
          ? request.remembered.includes(candidate.relativePath)
          : true,
      }));
      return run(request, { optionCount: choices.length, choices }, () =>
        checkboxWithCancel({
          message: '选择要一并链接的子模块:',
          choices,
        })
      );
    },
    confirmDownloads(request: LinkDownloadConfirmationRequest) {
      return run(request, { optionCount: request.items.length, items: request.items }, () =>
        confirmAction(`是否下载以上 ${request.items.length} 个库?`, request.defaultValue)
      );
    },
    confirmGeneralOverwrite(request: LinkGeneralOverwriteConfirmationRequest) {
      return run(
        request,
        { libName: request.libName, commit: request.commit, localPath: request.localPath, reason: request.reason },
        () => {
          info(
            `${request.libName} 的目录内容与 Store 不一致${request.reason ? `（${request.reason}）` : ''}: ` +
              request.localPath
          );
          return confirmAction('是否备份到 ~/.tanmi-dock/backups 后覆盖?', false);
        }
      );
    },
    selectCapacityCleanup(request: LinkCapacityCleanupSelectionRequest) {
      const choices: Array<{ name: string; value: LinkCapacityCleanupSelection }> = [
        { name: '跳过本次', value: 'skip' },
        {
          name: `清理最久未引用的 (释放约 ${formatSize(request.halfBytes)})`,
          value: 'half',
        },
        { name: `全部清理 (释放约 ${formatSize(request.allBytes)})`, value: 'all' },
      ];
      return run(request, { optionCount: choices.length, choices }, () =>
        selectOption('选择清理方式:', choices)
      );
    },
  };
}

export const defaultLinkPresentation = createLinkPresentation();

export const defaultLinkScopeCoordinatorPresentation: LinkScopeCoordinatorPresentation = {
  present(event) {
    blank();
    separator();
    info(`${event.dryRun ? '子模块' : '链接子模块'}: ${event.scopeName}`);
  },
};

export { LINK_INTERACTION_CANCELLED };
