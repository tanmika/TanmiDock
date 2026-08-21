/** CodePac 与依赖下载的公开门面，具体实现位于 download 模块。 */
import type { ProxyConfig } from '../types/index.js';
import {
  isCodepacInstalled as inspectCodepacInstalled,
  checkCodepacEnvironment as inspectCodepacEnvironment,
} from './download/codepac-environment.js';
import type { CodepacEnvironmentCheck, CommandProbeResult } from './download/codepac-environment.js';
import { setProxyConfig as setProxyEnvironmentConfig } from './download/proxy-environment.js';
import { downloadDependency } from './download/dependency-download-service.js';
import { getVersion, install, installSingle, update } from './download/codepac-client.js';
import type { InstallOptions, InstallSingleOptions, UpdateOptions } from './download/codepac-client.js';
import type { DependencyDownloadOptions, DependencyDownloadResult } from './download/dependency-download-service.js';

export { getVersion, install, installSingle, update };
export type { InstallOptions, InstallSingleOptions, UpdateOptions };
export type DownloadOptions = DependencyDownloadOptions;
export type DownloadResult = DependencyDownloadResult;
export type { CodepacEnvironmentCheck };
export type { CommandProbeResult };

export function setProxyConfig(proxy: ProxyConfig | undefined): void { setProxyEnvironmentConfig(proxy); }
export async function isCodepacInstalled(): Promise<boolean> { return inspectCodepacInstalled(); }
export async function checkCodepacEnvironment(): Promise<CodepacEnvironmentCheck> { return inspectCodepacEnvironment(); }
/** 下载服务唯一拥有临时目录、方式选择、切换和产物分析。 */
export async function downloadToTemp(options: DownloadOptions): Promise<DownloadResult> { return downloadDependency(options); }

export default { isCodepacInstalled, checkCodepacEnvironment, getVersion, install, installSingle, update, downloadToTemp };
