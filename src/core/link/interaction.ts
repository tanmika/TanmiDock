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

export interface LinkDownloadConfirmationRequest extends LinkInteractionContext {
  items: Array<{ libName: string; commit: string; reason: string }>;
  defaultValue: boolean;
}

export interface LinkCapacityCleanupSelectionRequest extends LinkInteractionContext {
  choices: Array<{ name: string; value: string; description?: string }>;
}

export type LinkInteractionResult<T> = T | typeof import('../../utils/prompt.js').PROMPT_CANCELLED;

export interface LinkInteraction {
  selectPlatforms(request: LinkPlatformSelectionRequest): Promise<LinkInteractionResult<string[]>>;
  selectOptionalConfigs(request: LinkOptionalConfigSelectionRequest): Promise<LinkInteractionResult<OptionalConfigInfo[]>>;
  selectExtraPlatforms(request: LinkExtraPlatformSelectionRequest): Promise<LinkInteractionResult<string[]>>;
  confirmDownloads(request: LinkDownloadConfirmationRequest): Promise<LinkInteractionResult<boolean>>;
  selectCapacityCleanup(request: LinkCapacityCleanupSelectionRequest): Promise<LinkInteractionResult<string>>;
}

export interface LinkPresentationEvent extends LinkInteractionContext {
  kind: 'request' | 'result' | 'observation' | 'callback-error';
  input?: unknown;
  output?: unknown;
  message?: string;
  error?: unknown;
}

export type LinkPresentationObserver = (event: LinkPresentationEvent) => void;
