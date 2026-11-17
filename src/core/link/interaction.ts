import type { OptionalConfigInfo } from '../../core/parser.js';
import type { SelectOptionalConfigsOptions } from '../../utils/prompt.js';

export interface LinkInteractionContext {
  requestId: string;
  projectRoot?: string;
  scopeName?: string;
  stage: string;
}

export interface LinkPlatformSelectionRequest extends LinkInteractionContext {
  remembered?: string[];
}

export interface LinkOptionalConfigSelectionRequest extends LinkInteractionContext {
  configs: OptionalConfigInfo[];
  options: SelectOptionalConfigsOptions;
}

export interface LinkExtraPlatformSelectionRequest extends LinkInteractionContext {
  requestedPlatforms: string[];
  extraPlatforms: string[];
}

export interface LinkSubmoduleSelectionCandidate {
  name: string;
  relativePath: string;
  dependencyCount: number;
}

export interface LinkSubmoduleSelectionRequest extends LinkInteractionContext {
  projectRoot: string;
  candidates: LinkSubmoduleSelectionCandidate[];
  remembered?: string[];
}

export interface LinkDownloadConfirmationRequest extends LinkInteractionContext {
  items: Array<{ libName: string; commit: string; reason: string }>;
  defaultValue: boolean;
}

export interface LinkGeneralOverwriteConfirmationRequest extends LinkInteractionContext {
  libName: string;
  commit: string;
  localPath: string;
  reason?: string;
}

export interface LinkCapacityCleanupSelectionRequest extends LinkInteractionContext {
  halfBytes: number;
  allBytes: number;
}

export type LinkCapacityCleanupSelection = 'skip' | 'half' | 'all';

/** 核心交互取消标记；命令适配器负责把具体询问器的取消结果转换为此标记。 */
export const LINK_INTERACTION_CANCELLED = Symbol.for('tanmi-dock.link-interaction-cancelled');

export type LinkInteractionResult<T> = T | typeof LINK_INTERACTION_CANCELLED;

export interface LinkInteraction {
  selectPlatforms(request: LinkPlatformSelectionRequest): Promise<LinkInteractionResult<string[]>>;
  selectOptionalConfigs(request: LinkOptionalConfigSelectionRequest): Promise<LinkInteractionResult<OptionalConfigInfo[]>>;
  selectExtraPlatforms(request: LinkExtraPlatformSelectionRequest): Promise<LinkInteractionResult<string[]>>;
  selectSubmodules(request: LinkSubmoduleSelectionRequest): Promise<LinkInteractionResult<string[]>>;
  confirmDownloads(request: LinkDownloadConfirmationRequest): Promise<LinkInteractionResult<boolean>>;
  /** General 依赖目录有本地修改时，询问是否备份后覆盖；未实现时视为不覆盖。 */
  confirmGeneralOverwrite?(
    request: LinkGeneralOverwriteConfirmationRequest
  ): Promise<LinkInteractionResult<boolean>>;
  selectCapacityCleanup(
    request: LinkCapacityCleanupSelectionRequest
  ): Promise<LinkInteractionResult<LinkCapacityCleanupSelection>>;
}

export interface LinkPresentationEvent extends LinkInteractionContext {
  kind: 'request' | 'result' | 'observation' | 'callback-error';
  input?: unknown;
  output?: unknown;
  message?: string;
  error?: unknown;
}

export type LinkPresentationObserver = (event: LinkPresentationEvent) => void;
