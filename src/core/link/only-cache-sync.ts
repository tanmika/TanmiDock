/**
 * `td link --only` 之后的 CodePac 配置快照（`.cache/<配置文件名>`）同步。
 *
 * 快照表示"整份配置声明的依赖都已同步"，项目里的 checkValid.js 靠它判断依赖是否需要重新安装。
 * `--only` 只处理了一部分库，所以只有在其余依赖经核对也都已按声明的版本链接时才更新快照；
 * 否则保持旧快照并提示执行完整的 `td link`。
 *
 * 核对只读，不修改未选中的库：登记中有该版本，磁盘上的链接确实指向 Store 中该版本，
 * 登记过的平台链接都还在；未选中库的嵌套配置快照也已同步。请求的平台对某个库全部已知
 * 不可用（如只有 Windows 产物的库在 macOS 上）时，完整 link 也会跳过它，不算未同步。
 */
import fs from 'fs/promises';
import path from 'path';
import { GENERAL_PLATFORM } from '../platform.js';
import { isCodepacCacheCurrent, syncCodepacCache } from '../codepac-cache.js';
import type { Transaction } from '../transaction.js';
import type { DependencyRef } from '../../types/index.js';
import { isPathMissingError } from '../../utils/fs-utils.js';
import { debug } from '../../utils/logger.js';
import type { LinkOnlyRemainder } from './only-selection.js';
import { resolveLinkedDependencyPlatforms } from './project-coordinator.js';
import type { LinkOnlyUnsyncedReason, LinkScopePresentation } from './types.js';

export interface LinkOnlyUnsyncedItem {
  /** 展示用名称：依赖在项目中的相对路径，或配置文件的相对路径。 */
  name: string;
  reason: LinkOnlyUnsyncedReason;
  detail: string;
}

export interface LinkOnlyLibraryAvailability {
  /** 登记中该库版本已知不可用的平台（手动标记与下载后自动记录）。 */
  unavailablePlatforms: string[];
  /** Store 中该库版本是否为不分平台的 General 库。 */
  isGeneral: boolean;
}

export type ResolveLinkOnlyLibraryAvailability = (
  dependency: Pick<DependencyRef, 'libName' | 'commit'>
) => LinkOnlyLibraryAvailability;

export interface InspectLinkOnlyRemainderRequest {
  remainder: LinkOnlyRemainder;
  projectRoot: string;
  storePath: string;
  /** submodule 相对路径；主项目为 undefined。 */
  scope?: string;
  resolveAvailability: ResolveLinkOnlyLibraryAvailability;
}

function relativeToProject(projectRoot: string, target: string): string {
  return path.relative(projectRoot, target) || '.';
}

/**
 * 请求的平台对该库版本是否全部已知不可用。
 *
 * 这种依赖完整 link 也不会下载或链接（嵌套依赖提示"平台不可用"后跳过，顶层依赖没有可请求的平台），
 * 项目里没有它属于已同步的状态。General 库不受平台不可用记录影响。
 */
function isKnownUnavailable(
  availability: LinkOnlyLibraryAvailability,
  requestedPlatforms: string[]
): boolean {
  return (
    !availability.isGeneral &&
    requestedPlatforms.length > 0 &&
    requestedPlatforms.every((platform) => availability.unavailablePlatforms.includes(platform))
  );
}

async function pathIsAbsent(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return false;
  } catch (err) {
    return isPathMissingError(err);
  }
}

/** 核对 `--only` 未处理的依赖是否都已按声明同步，返回未同步的条目；全部同步时返回空数组。 */
export async function inspectLinkOnlyRemainder(
  request: InspectLinkOnlyRemainderRequest
): Promise<LinkOnlyUnsyncedItem[]> {
  const { remainder, projectRoot, storePath } = request;
  const scopeKey = request.scope ?? '';
  const unsynced: LinkOnlyUnsyncedItem[] = [];

  for (const diagnostic of remainder.diagnostics) {
    if ((diagnostic.scope ?? '') !== scopeKey) continue;
    unsynced.push({
      name: diagnostic.configPath
        ? relativeToProject(projectRoot, diagnostic.configPath)
        : (diagnostic.actionName ?? '依赖声明'),
      reason: 'declaration-error',
      detail: diagnostic.message,
    });
  }

  const nodes = remainder.nodes.filter((node) => (node.scope ?? '') === scopeKey);
  for (const node of nodes) {
    const { libName, commit } = node.dependency;
    const registered = remainder.registered.filter(
      (dependency) =>
        dependency.libName === libName &&
        dependency.commit === commit &&
        dependency.linkedPath === node.linkedPath &&
        (dependency.scope ?? '') === scopeKey
    );
    if (registered.length === 0) {
      // 顶层依赖的项目路径上还留着内容时，完整 link 可能还要处理它，只有路径不存在才算已同步。
      if (
        isKnownUnavailable(
          request.resolveAvailability(node.dependency),
          node.effectiveLinkPlatforms
        ) &&
        (node.source === 'nested' ||
          (await pathIsAbsent(path.resolve(projectRoot, node.linkedPath))))
      ) {
        debug(
          `[link-only-cache] 请求平台全部已知不可用，按已同步处理: lib=${libName}, commit=${commit}, ` +
            `path=${node.linkedPath}, requested=${node.effectiveLinkPlatforms.join(',')}`
        );
        continue;
      }
      unsynced.push({
        name: node.linkedPath,
        reason: 'not-registered',
        detail: `项目登记中没有 ${libName}@${commit}`,
      });
      continue;
    }
    const registeredPlatforms = [...new Set(registered.map((dependency) => dependency.platform))];
    try {
      const linkedPlatforms = await resolveLinkedDependencyPlatforms({
        libName,
        commit,
        localPath: path.resolve(projectRoot, node.linkedPath),
        storeCommitPath: path.join(storePath, libName, commit),
        isGeneral: registeredPlatforms.every((platform) => platform === GENERAL_PLATFORM),
      });
      const missingPlatforms = registeredPlatforms.filter(
        (platform) => !linkedPlatforms.includes(platform)
      );
      if (missingPlatforms.length > 0) {
        unsynced.push({
          name: node.linkedPath,
          reason: 'not-linked',
          detail: `登记的平台链接缺失: ${missingPlatforms.join(',')}`,
        });
      }
    } catch (err) {
      // 无法证明链接属于声明的版本（含读取失败）时一律按未同步处理，不中断已完成的 --only。
      unsynced.push({
        name: node.linkedPath,
        reason: 'not-linked',
        detail: (err as Error).message,
      });
    }
  }

  const nestedConfigPaths = [
    ...new Set(nodes.filter((node) => node.source === 'nested').map((node) => node.configPath)),
  ];
  for (const configPath of nestedConfigPaths) {
    if (await isCodepacCacheCurrent(configPath)) continue;
    unsynced.push({
      name: relativeToProject(projectRoot, configPath),
      reason: 'nested-cache-stale',
      detail: '嵌套配置的 .cache 快照与配置不一致',
    });
  }

  debug(
    `[link-only-cache] 其余依赖核对完成: project=${projectRoot}, scope=${scopeKey || 'main'}, ` +
      `nodes=${nodes.length}, nestedConfigs=${nestedConfigPaths.length}, unsynced=${unsynced.length}, ` +
      `details=${unsynced.map((item) => `${item.name}:${item.reason}:${item.detail}`).join(' | ') || 'none'}`
  );
  return unsynced;
}

export interface LinkOnlyCacheSyncRequest {
  scopeName: string;
  /** submodule 相对路径；主项目为 undefined。 */
  scope?: string;
  /** 本 scope 的配置文件（主配置与选中的可选配置）。 */
  configPaths: string[];
  /** 本次选中的顶层依赖。 */
  selected: Array<Pick<DependencyRef, 'libName' | 'commit' | 'linkedPath'>>;
  /** 本 scope 请求链接的平台。 */
  platforms: string[];
  resolveAvailability: ResolveLinkOnlyLibraryAvailability;
  /** 本次处理后经核对已链接的依赖。 */
  linkedDeps: DependencyRef[];
  /** 未选中的依赖声明；省略时无法核对，不更新快照。 */
  remainder?: LinkOnlyRemainder;
  projectRoot: string;
  storePath: string;
  transaction: Transaction;
  presentation: LinkScopePresentation;
}

export interface LinkOnlyCacheSyncResult {
  /** current: 快照本来就与配置一致；refreshed: 已更新；skipped: 有依赖未同步，保持旧快照。 */
  status: 'current' | 'refreshed' | 'skipped';
  unsynced: LinkOnlyUnsyncedItem[];
}

/**
 * `--only` 处理完选中的库之后决定是否更新本 scope 的配置快照。
 *
 * 快照已与配置一致时什么都不做；否则核对选中的库与其余依赖，全部同步才写入快照，
 * 有未同步的则保持旧快照并提示需要完整的 `td link`。
 */
export async function synchronizeLinkOnlyCache(
  request: LinkOnlyCacheSyncRequest
): Promise<LinkOnlyCacheSyncResult> {
  const { scopeName, configPaths, projectRoot, storePath, presentation } = request;
  const staleConfigPaths: string[] = [];
  for (const configPath of configPaths) {
    if (!(await isCodepacCacheCurrent(configPath))) staleConfigPaths.push(configPath);
  }
  if (staleConfigPaths.length === 0) {
    debug(
      `[link-only-cache] 快照已与配置一致: project=${projectRoot}, scope=${scopeName}, ` +
        `configs=${configPaths.length}, action=keep`
    );
    return { status: 'current', unsynced: [] };
  }

  const unsynced: LinkOnlyUnsyncedItem[] = request.selected
    .filter(
      (selected) =>
        !request.linkedDeps.some(
          (dependency) =>
            dependency.libName === selected.libName &&
            dependency.commit === selected.commit &&
            dependency.linkedPath === selected.linkedPath
        ) && !isKnownUnavailable(request.resolveAvailability(selected), request.platforms)
    )
    .map((selected) => ({
      name: selected.linkedPath,
      reason: 'selected-not-linked' as const,
      detail: `本次未能链接 ${selected.libName}@${selected.commit}`,
    }));
  if (request.remainder) {
    unsynced.push(
      ...(await inspectLinkOnlyRemainder({
        remainder: request.remainder,
        projectRoot,
        storePath,
        scope: request.scope,
        resolveAvailability: request.resolveAvailability,
      }))
    );
  } else {
    unsynced.push({
      name: '其余依赖',
      reason: 'remainder-unknown',
      detail: '缺少未选中依赖的声明，无法核对',
    });
  }

  if (unsynced.length > 0) {
    debug(
      `[link-only-cache] 快照保持不变: project=${projectRoot}, scope=${scopeName}, ` +
        `staleConfigs=${staleConfigPaths.join(',')}, unsynced=${unsynced.length}, ` +
        'action=keep-and-hint-full-link'
    );
    presentation.present({
      kind: 'scope',
      action: 'only-cache-skipped',
      unsynced: unsynced.map((item) => ({ name: item.name, reason: item.reason })),
    });
    return { status: 'skipped', unsynced };
  }

  for (const configPath of staleConfigPaths) {
    await syncCodepacCache(configPath, {
      projectRoot,
      storePath,
      transaction: request.transaction,
      reason: `only-scope-cache:${scopeName}:${path.basename(configPath)}`,
    });
  }
  debug(
    `[link-only-cache] 快照已更新: project=${projectRoot}, scope=${scopeName}, ` +
      `configs=${staleConfigPaths.join(',')}, action=refreshed`
  );
  presentation.present({
    kind: 'scope',
    action: 'only-cache-refreshed',
    configPaths: staleConfigPaths.map((configPath) => relativeToProject(projectRoot, configPath)),
  });
  return { status: 'refreshed', unsynced: [] };
}
