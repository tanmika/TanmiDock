/**
 * 注册表管理
 * 注册表文件位置: ~/.tanmi-dock/registry.json
 */
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { GENERAL_PLATFORM, getRegistryPath, SHARED_PLATFORM } from './platform.js';
import { ensureConfigDir, getStorePath } from './config.js';
import { withFileLock } from '../utils/lock.js';
import { getDirSize, isPathMissingError } from '../utils/fs-utils.js';
import { writeTextFileAtomic } from '../utils/atomic-file.js';
import * as logger from '../utils/logger.js';
import type { Registry, ProjectInfo, LibraryInfo, StoreEntry } from '../types/index.js';
import { EMPTY_REGISTRY } from '../types/index.js';
import {
  findUnknownIntegrityStores,
  getUnknownIntegrityCommitKeys,
  hasUnknownIntegrityVersion,
} from './store-integrity.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateRegistryDocument(value: unknown): Partial<Registry> {
  if (!isRecord(value)) throw new Error('Registry 根节点必须是对象');
  for (const field of ['projects', 'libraries', 'stores', 'manualUnavailablePlatforms'] as const) {
    if (value[field] !== undefined && !isRecord(value[field])) {
      throw new Error(`Registry 字段 ${field} 必须是对象`);
    }
  }
  if (value.version !== undefined && typeof value.version !== 'string') {
    throw new Error('Registry 字段 version 必须是字符串');
  }
  return value as Partial<Registry>;
}

type ProjectPathState = 'available' | 'missing' | 'uncertain';

export type LibraryInfoMetadata = Pick<LibraryInfo, 'libName' | 'commit' | 'branch' | 'url'> &
  Partial<Pick<LibraryInfo, 'referencedBy' | 'createdAt' | 'lastAccess' | 'unavailablePlatforms'>>;

export interface RegistryMutationAuthorization {
  reason?: 'reset';
  allowUnknownIntegrityVersion?: boolean;
}

type ResolvedLibraryInfoMetadata = LibraryInfoMetadata & Pick<LibraryInfo, 'lastAccess'>;

/**
 * LibraryInfo 是同版本 StoreEntry 的派生数据。所有调用方共用此函数，保证平台集合、
 * General 判定和 _shared 容量规则始终一致。
 */
export function deriveLibraryInfoFromStores(
  stores: Iterable<StoreEntry>,
  metadata: ResolvedLibraryInfoMetadata,
  existing?: LibraryInfo
): LibraryInfo | null {
  const matchingStores = [...stores].filter(
    (entry) => entry.libName === metadata.libName && entry.commit === metadata.commit
  );
  const storesByPlatform = new Map(matchingStores.map((entry) => [entry.platform, entry]));
  const concretePlatforms = [...storesByPlatform.keys()]
    .filter((platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM)
    .sort();
  const general = storesByPlatform.get(GENERAL_PLATFORM);
  const shared = storesByPlatform.get(SHARED_PLATFORM);
  const isGeneral = concretePlatforms.length === 0 && general !== undefined;
  const platforms = isGeneral ? [GENERAL_PLATFORM] : concretePlatforms;
  if (platforms.length === 0) return null;

  const concreteSize = concretePlatforms.reduce(
    (total, platform) => total + (storesByPlatform.get(platform)?.size ?? 0),
    0
  );
  const size = isGeneral ? general.size : concreteSize + (shared?.size ?? general?.size ?? 0);
  return {
    libName: metadata.libName,
    commit: metadata.commit,
    branch: existing?.branch || metadata.branch,
    url: existing?.url || metadata.url,
    platforms,
    size,
    isGeneral,
    referencedBy: [...(existing?.referencedBy ?? metadata.referencedBy ?? [])],
    createdAt: existing?.createdAt ?? metadata.createdAt ?? metadata.lastAccess,
    lastAccess: metadata.lastAccess,
    unavailablePlatforms: existing?.unavailablePlatforms
      ? [...existing.unavailablePlatforms]
      : metadata.unavailablePlatforms,
  };
}

/**
 * 只有操作系统明确报告目录不存在时，项目登记才可以参与清理。
 * 权限、离线卷和其他 I/O 异常都保留登记，避免把仍在使用的 Store 误判为无引用。
 */
async function inspectProjectPath(
  projectHash: string,
  projectPath: string
): Promise<ProjectPathState> {
  try {
    await fs.access(projectPath);
    return 'available';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isPathMissingError(err)) {
      logger.debug(
        `[registry] 项目目录明确缺失: project=${projectHash}, path=${projectPath}, code=${code}`
      );
      return 'missing';
    }
    logger.warn(
      `[registry] 项目目录状态无法确认，保留项目和引用: project=${projectHash}, path=${projectPath}, code=${code ?? 'unknown'}, message=${(err as Error).message}`
    );
    return 'uncertain';
  }
}

/**
 * 注册表管理器
 */
class RegistryManager {
  private static instance: RegistryManager;
  private registry: Registry = { ...EMPTY_REGISTRY };
  /** 最近一次成功读取或写入的磁盘状态，用于文件事务暂时移走 Registry 时继续校验。 */
  private persistedRegistry: Registry = structuredClone(EMPTY_REGISTRY);
  private loaded = false;
  private migrationsApplied = false;
  private storeImportsRecovered = false;

  private constructor() {}

  /** 从指定 Registry 状态重建库级派生数据。 */
  private rebuildLibraryFromStores(
    targetRegistry: Registry,
    metadata: LibraryInfoMetadata
  ): LibraryInfo | null {
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    return deriveLibraryInfoFromStores(
      Object.values(targetRegistry.stores),
      {
        ...metadata,
        lastAccess: metadata.lastAccess ?? new Date().toISOString(),
      },
      targetRegistry.libraries[key]
    );
  }

  private canModifyUnknownIntegrity(options: RegistryMutationAuthorization): boolean {
    return options.reason === 'reset' && options.allowUnknownIntegrityVersion === true;
  }

  private assertCommitMutationAllowed(
    targetRegistry: Registry,
    libName: string,
    commit: string,
    options: RegistryMutationAuthorization = {}
  ): void {
    const unknown = Object.values(targetRegistry.stores).filter(
      (entry) =>
        entry.libName === libName && entry.commit === commit && hasUnknownIntegrityVersion(entry)
    );
    if (unknown.length === 0 || this.canModifyUnknownIntegrity(options)) return;
    throw new Error(
      `Registry 修改目标使用未知完整性版本，整个库版本已保留: ${libName}/${commit}; ` +
        `entries=${unknown.map((entry) => `${entry.platform}:v${entry.integrityVersion}`).join(',')}`
    );
  }

  private reconcileRegistryLibrary(
    targetRegistry: Registry,
    metadata: LibraryInfoMetadata,
    options: RegistryMutationAuthorization = {}
  ): LibraryInfo | null {
    this.assertCommitMutationAllowed(targetRegistry, metadata.libName, metadata.commit, options);
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const rebuilt = this.rebuildLibraryFromStores(targetRegistry, metadata);
    if (rebuilt) targetRegistry.libraries[key] = rebuilt;
    else delete targetRegistry.libraries[key];
    return rebuilt;
  }

  private commitSnapshot(targetRegistry: Registry, libName: string, commit: string): string {
    const stores = Object.entries(targetRegistry.stores)
      .filter(([, entry]) => entry.libName === libName && entry.commit === commit)
      .sort(([left], [right]) => left.localeCompare(right));
    return JSON.stringify({
      stores,
      library: targetRegistry.libraries[this.getLibraryKey(libName, commit)] ?? null,
    });
  }

  private assertDiskUnknownIntegrityPreserved(
    diskRegistry: Registry,
    nextRegistry: Registry,
    options: RegistryMutationAuthorization = {}
  ): void {
    if (this.canModifyUnknownIntegrity(options)) return;
    const protectedCommits = getUnknownIntegrityCommitKeys(Object.values(diskRegistry.stores));
    for (const encoded of protectedCommits) {
      const [libName, commit] = JSON.parse(encoded) as [string, string];
      if (
        this.commitSnapshot(diskRegistry, libName, commit) !==
        this.commitSnapshot(nextRegistry, libName, commit)
      ) {
        throw new Error(
          `磁盘 Registry 中的未知完整性版本在操作期间发生变化，已停止保存: ` +
            `${libName}/${commit}`
        );
      }
    }
  }

  private changedCommitIdentities(
    before: Registry,
    after: Registry
  ): Array<{ libName: string; commit: string }> {
    const identities = new Map<string, { libName: string; commit: string }>();
    for (const target of [before, after]) {
      for (const entry of Object.values(target.stores)) {
        identities.set(JSON.stringify([entry.libName, entry.commit]), {
          libName: entry.libName,
          commit: entry.commit,
        });
      }
      for (const library of Object.values(target.libraries)) {
        identities.set(JSON.stringify([library.libName, library.commit]), {
          libName: library.libName,
          commit: library.commit,
        });
      }
    }
    return [...identities.values()].filter(
      ({ libName, commit }) =>
        this.commitSnapshot(before, libName, commit) !== this.commitSnapshot(after, libName, commit)
    );
  }

  /**
   * 普通保存和原子修改共用同一套提交校验。变化涉及已知完整性版本时，
   * LibraryInfo 必须重新由 StoreEntry 推导；未知版本只能由 reset 显式授权处理。
   */
  private prepareRegistryDraft(
    before: Registry,
    draft: Registry,
    options: RegistryMutationAuthorization = {}
  ): void {
    const changedCommits = this.changedCommitIdentities(before, draft);
    for (const { libName, commit } of changedCommits) {
      this.assertCommitMutationAllowed(before, libName, commit, options);
      this.assertCommitMutationAllowed(draft, libName, commit, options);
      const metadata =
        draft.libraries[this.getLibraryKey(libName, commit)] ??
        before.libraries[this.getLibraryKey(libName, commit)] ??
        Object.values(draft.stores).find(
          (entry) => entry.libName === libName && entry.commit === commit
        );
      if (!metadata) continue;

      const storeCount = Object.values(draft.stores).filter(
        (entry) => entry.libName === libName && entry.commit === commit
      ).length;
      const isAvailabilityOnly =
        storeCount === 0 &&
        'platforms' in metadata &&
        metadata.platforms.length === 0 &&
        metadata.size === 0 &&
        metadata.isGeneral !== true;
      if (!isAvailabilityOnly) {
        this.reconcileRegistryLibrary(draft, metadata, options);
      }
    }
    logger.debug(
      `[registry] 登记草案校验完成: changedCommits=${changedCommits.length}, ` +
        `reason=${options.reason ?? 'ordinary'}, ` +
        `allowUnknownIntegrityVersion=${options.allowUnknownIntegrityVersion === true}`
    );
  }

  private async readRegistryForMutation(registryPath: string): Promise<Registry> {
    try {
      const parsed = validateRegistryDocument(
        JSON.parse(await fs.readFile(registryPath, 'utf-8')) as unknown
      );
      return {
        ...EMPTY_REGISTRY,
        ...parsed,
        projects: parsed.projects ?? {},
        libraries: parsed.libraries ?? {},
        stores: parsed.stores ?? {},
        manualUnavailablePlatforms: parsed.manualUnavailablePlatforms ?? {},
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return structuredClone(EMPTY_REGISTRY);
      }
      throw err;
    }
  }

  static getInstance(): RegistryManager {
    if (!RegistryManager.instance) {
      RegistryManager.instance = new RegistryManager();
    }
    return RegistryManager.instance;
  }

  /**
   * 加载注册表（支持懒加载，多次调用只加载一次）
   */
  async load(
    options: {
      migrate?: boolean;
      recoverStoreImports?: boolean;
      recoverProjectTransactions?: boolean;
    } = {}
  ): Promise<void> {
    const shouldMigrate = options.migrate !== false;
    const shouldRecoverStoreImports = options.recoverStoreImports ?? shouldMigrate;
    const shouldRecoverProjectTransactions = options.recoverProjectTransactions ?? shouldMigrate;
    // 只读加载后，同一进程中的后续普通命令仍需补做迁移。
    if (this.loaded) {
      if (shouldRecoverStoreImports && !this.storeImportsRecovered) {
        await this.recoverStoreImports();
      }
      if (shouldMigrate && !this.migrationsApplied) {
        await this.migrateReferences();
        await this.migrateSharedStores();
        this.migrationsApplied = true;
      }
      return;
    }

    const { Transaction } = await import('./transaction.js');
    if (shouldRecoverProjectTransactions) {
      const recovered = await Transaction.recoverPendingTransactions();
      logger.debug(`[registry] 项目事务前置恢复完成: recovered=${recovered}`);
    } else {
      await Transaction.assertNoPendingTransactions();
    }

    try {
      const registryPath = getRegistryPath();
      const content = await fs.readFile(registryPath, 'utf-8');
      const parsed = validateRegistryDocument(JSON.parse(content) as unknown);
      this.registry = {
        ...EMPTY_REGISTRY,
        ...parsed,
        projects: parsed.projects ?? {},
        libraries: parsed.libraries ?? {},
        stores: parsed.stores ?? {},
        manualUnavailablePlatforms: parsed.manualUnavailablePlatforms ?? {},
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.registry = structuredClone(EMPTY_REGISTRY);
      } else {
        logger.error(
          `[registry] Registry 加载失败，原文件保持不变: path=${getRegistryPath()}, message=${(err as Error).message}`
        );
        throw new Error(`Registry 无法安全加载: ${(err as Error).message}`);
      }
    }
    // 标记为已加载，这样 migration 中调用的方法可以正常工作
    this.loaded = true;
    this.persistedRegistry = structuredClone(this.registry);
    if (shouldRecoverStoreImports) {
      await this.recoverStoreImports();
    }
    // 自动迁移旧版引用数据（如果有需要迁移的数据，会立即保存）
    if (shouldMigrate) {
      await this.migrateReferences();
      // 迁移 _shared 目录到 StoreEntry（为现有平台库补充 _shared 记录）
      await this.migrateSharedStores();
      this.migrationsApplied = true;
    }
  }

  /**
   * 解析 libKey 为 libName 和 commit
   * 使用安全的方式处理可能包含冒号的 libName
   */
  private parseLibraryKey(libKey: string): { libName: string; commit: string } | null {
    const colonIndex = libKey.lastIndexOf(':');
    if (colonIndex === -1) return null;
    return {
      libName: libKey.slice(0, colonIndex),
      commit: libKey.slice(colonIndex + 1),
    };
  }

  /**
   * 迁移 LibraryInfo.referencedBy 到 StoreEntry.usedBy
   * 用于旧版数据兼容，迁移后立即保存避免数据丢失
   * 只迁移有效的引用（项目存在且路径有效）
   */
  private async migrateReferences(): Promise<void> {
    let migrated = false;

    for (const [libKey, lib] of Object.entries(this.registry.libraries)) {
      if (!lib.referencedBy || lib.referencedBy.length === 0) continue;

      const parsed = this.parseLibraryKey(libKey);
      if (!parsed) continue;

      const { libName, commit } = parsed;
      const storeKeys = this.getLibraryStoreKeys(libName, commit);

      const unknownIntegrity = findUnknownIntegrityStores(this, libName, commit);
      if (unknownIntegrity.length > 0) {
        logger.debug(
          `[registry] 引用迁移跳过未知完整性版本: lib=${libName}, commit=${commit}, ` +
            `entries=${unknownIntegrity
              .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
              .join(',')}, action=keep-registry`
        );
        continue;
      }

      // 保护：如果没有对应的 StoreEntry，保留 referencedBy 数据避免丢失
      if (storeKeys.length === 0) {
        // 无法迁移，保留原数据（可能是孤立的 LibraryInfo，会被 clean 命令处理）
        continue;
      }

      // 只迁移有效的引用（项目存在）
      const validRefs: string[] = [];
      for (const projectHash of lib.referencedBy) {
        const project = this.registry.projects[projectHash];
        if (project) {
          validRefs.push(projectHash);
        }
      }

      // 迁移到对应的 StoreEntry
      for (const storeKey of storeKeys) {
        const store = this.registry.stores[storeKey];
        if (store) {
          for (const projectHash of validRefs) {
            if (!store.usedBy.includes(projectHash)) {
              store.usedBy.push(projectHash);
              migrated = true;
            }
          }
          // 如果有引用，清除 unlinkedAt
          if (store.usedBy.length > 0) {
            delete store.unlinkedAt;
          }
        }
      }

      // 迁移成功后清空旧数据
      lib.referencedBy = [];
    }

    // 迁移后立即保存，避免重复迁移
    if (migrated) {
      await this.save();
    }
  }

  /**
   * 迁移 _shared 目录到 StoreEntry
   * 为现有的平台库补充 _shared 记录，解决空间统计不准确的问题
   * 只处理有平台 StoreEntry 但没有 _shared StoreEntry 的库
   */
  private async migrateSharedStores(): Promise<void> {
    const storePath = await getStorePath();
    if (!storePath) return;
    if (!this.registry.stores) return;

    // 收集所有需要检查的 libName:commit 组合
    const libCommitPairs = new Set<string>();
    for (const storeKey of Object.keys(this.registry.stores)) {
      // 解析 storeKey: libName:commit:platform
      const lastColon = storeKey.lastIndexOf(':');
      if (lastColon === -1) continue;
      const platform = storeKey.slice(lastColon + 1);
      // 跳过 _shared 和 general（general 库不需要 _shared）
      if (platform === SHARED_PLATFORM || platform === 'general') continue;
      const libCommit = storeKey.slice(0, lastColon);
      libCommitPairs.add(libCommit);
    }

    let migrated = false;
    for (const libCommit of libCommitPairs) {
      const sharedKey = `${libCommit}:${SHARED_PLATFORM}`;
      // 如果已有 _shared 记录，跳过
      if (this.registry.stores[sharedKey]) continue;

      // 解析 libName 和 commit
      const colonIndex = libCommit.lastIndexOf(':');
      if (colonIndex === -1) continue;
      const libName = libCommit.slice(0, colonIndex);
      const commit = libCommit.slice(colonIndex + 1);
      const unknownIntegrity = findUnknownIntegrityStores(this, libName, commit);
      if (unknownIntegrity.length > 0) {
        logger.debug(
          `[registry] shared 迁移跳过未知完整性版本: lib=${libName}, commit=${commit}, ` +
            `entries=${unknownIntegrity
              .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
              .join(',')}, action=keep-registry`
        );
        continue;
      }

      // 检查磁盘上是否存在 _shared 目录
      const sharedPath = path.join(storePath, libName, commit, '_shared');
      try {
        const stat = await fs.stat(sharedPath);
        if (!stat.isDirectory()) continue;

        // 检查目录是否有内容
        const entries = await fs.readdir(sharedPath);
        if (entries.length === 0) continue;

        // 计算大小并创建 StoreEntry
        const sharedSize = await getDirSize(sharedPath);

        // 从已有的平台 StoreEntry 获取元数据
        const platformKeys = this.getLibraryStoreKeys(libName, commit);
        const firstPlatformEntry =
          platformKeys.length > 0 ? this.registry.stores[platformKeys[0]] : null;

        const now = new Date().toISOString();
        this.registry.stores[sharedKey] = {
          libName,
          commit,
          platform: SHARED_PLATFORM,
          branch: firstPlatformEntry?.branch ?? '',
          url: firstPlatformEntry?.url ?? '',
          size: sharedSize,
          usedBy: [], // _shared 不追踪引用，跟随平台
          createdAt: firstPlatformEntry?.createdAt ?? now,
          lastAccess: now,
        };

        const existingLibrary = this.registry.libraries[this.getLibraryKey(libName, commit)];
        this.reconcileLibraryFromStores({
          libName,
          commit,
          branch: existingLibrary?.branch || firstPlatformEntry?.branch || '',
          url: existingLibrary?.url || firstPlatformEntry?.url || '',
          createdAt: existingLibrary?.createdAt ?? firstPlatformEntry?.createdAt ?? now,
          lastAccess: existingLibrary?.lastAccess ?? firstPlatformEntry?.lastAccess ?? now,
        });

        migrated = true;
        logger.debug(
          `[registry] shared 迁移完成: lib=${libName}, commit=${commit}, ` +
            `sharedSize=${sharedSize}, action=register-and-reconcile-library`
        );
      } catch (err) {
        if (isPathMissingError(err)) {
          logger.debug(
            `[registry] shared 迁移跳过缺失目录: lib=${libName}, commit=${commit}, ` +
              `path=${sharedPath}, code=${(err as NodeJS.ErrnoException).code ?? 'ENOENT'}, ` +
              'action=keep-registry'
          );
          continue;
        }
        logger.error(
          `[registry] shared 迁移访问失败: lib=${libName}, commit=${commit}, ` +
            `path=${sharedPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
            `message=${(err as Error).message}, action=stop-before-registry-save`
        );
        throw err;
      }
    }

    if (migrated) {
      await this.save();
      logger.debug('_shared 迁移完成');
    }
  }

  /**
   * 强制重新加载（用于需要刷新数据的场景）
   */
  async reload(): Promise<void> {
    this.loaded = false;
    this.migrationsApplied = false;
    this.storeImportsRecovered = false;
    await this.load();
  }

  /** 所有正常读写命令在扫描 Store 前统一完成中断导入的前向恢复。 */
  private async recoverStoreImports(): Promise<void> {
    const storePath = await getStorePath();
    if (!storePath) {
      this.storeImportsRecovered = true;
      return;
    }
    const { StoreImportService } = await import('./store-import.js');
    const recovered = await StoreImportService.recoverPending(this, storePath);
    this.storeImportsRecovered = true;
    logger.debug(`[registry] Store 导入恢复完成: recovered=${recovered}, store=${storePath}`);
  }

  /**
   * 检查注册表文件是否存在（轻量级，不加载完整数据）
   */
  async exists(): Promise<boolean> {
    try {
      await fs.access(getRegistryPath());
      return true;
    } catch {
      return false;
    }
  }

  /** Dashboard 统计由 SpaceService 提供，Registry 不再根据历史 size 字段生成空间数据。 */

  /**
   * 检查是否已加载
   */
  isLoaded(): boolean {
    return this.loaded;
  }

  /**
   * 保存注册表（带文件锁保护）
   */
  async save(options: RegistryMutationAuthorization = {}): Promise<void> {
    await ensureConfigDir();
    const registryPath = getRegistryPath();
    await withFileLock(registryPath, async () => {
      const diskRegistry = await this.readRegistryForMutation(registryPath);
      const draft = structuredClone(this.registry);
      this.assertDiskUnknownIntegrityPreserved(diskRegistry, draft, options);
      this.prepareRegistryDraft(this.persistedRegistry, draft, options);
      this.assertDiskUnknownIntegrityPreserved(this.persistedRegistry, draft, options);
      await writeTextFileAtomic(registryPath, JSON.stringify(draft, null, 2));
      this.registry = draft;
      this.persistedRegistry = structuredClone(draft);
    });
  }

  /**
   * 在完整副本上应用一组登记数据修改。只有磁盘原子替换成功后才更新内存状态，
   * 避免保存失败时当前进程继续使用只修改了一半的 Registry。
   */
  async mutateAtomically(
    mutator: (draft: Registry) => void,
    options: RegistryMutationAuthorization = {}
  ): Promise<void> {
    this.ensureLoaded();
    const draft = structuredClone(this.registry);
    mutator(draft);
    this.prepareRegistryDraft(this.registry, draft, options);

    await ensureConfigDir();
    const registryPath = getRegistryPath();
    await withFileLock(registryPath, async () => {
      const diskRegistry = await this.readRegistryForMutation(registryPath);
      this.assertDiskUnknownIntegrityPreserved(diskRegistry, draft, options);
      await writeTextFileAtomic(registryPath, JSON.stringify(draft, null, 2));
    });
    this.registry = draft;
    this.persistedRegistry = structuredClone(draft);
  }

  /**
   * 只持久化已经完成完整性验证的 Store 缓存，不保存当前内存中尚未提交的项目与引用变化。
   * Store 导入和项目链接使用不同事务，因此项目失败后仍能保留合法的无引用缓存。
   */
  async mergeImportedStoresAtomically(
    entries: StoreEntry[],
    libraries: LibraryInfo[],
    removeStoreKeys: string[] = []
  ): Promise<void> {
    this.ensureLoaded();
    if (entries.length === 0 && libraries.length === 0 && removeStoreKeys.length === 0) return;

    const metadataByCommit = new Map<string, LibraryInfoMetadata>();
    const rememberMetadata = (metadata: LibraryInfoMetadata): void => {
      metadataByCommit.set(JSON.stringify([metadata.libName, metadata.commit]), metadata);
    };
    for (const library of libraries) rememberMetadata(library);
    for (const entry of entries) {
      if (hasUnknownIntegrityVersion(entry)) {
        throw new Error(
          `当前客户端不能写入未知完整性版本: ${entry.libName}/${entry.commit}/` +
            `${entry.platform}:v${entry.integrityVersion}`
        );
      }
      rememberMetadata(entry);
    }
    for (const key of removeStoreKeys) {
      const current = this.registry.stores[key];
      if (current) rememberMetadata(current);
    }
    for (const metadata of metadataByCommit.values()) {
      this.assertCommitMutationAllowed(this.registry, metadata.libName, metadata.commit);
    }

    for (const key of removeStoreKeys) {
      const current = this.registry.stores[key];
      if (current && (current.usedBy ?? []).length > 0) {
        throw new Error(`Store 类型转换仍有项目引用，拒绝移除登记: ${key}`);
      }
    }

    const registryPath = getRegistryPath();
    const now = Date.now();
    let persistedAfterWrite: Registry | undefined;
    const mergeEntry = (existing: StoreEntry | undefined, imported: StoreEntry): StoreEntry => {
      const usedBy = [...(existing?.usedBy ?? imported.usedBy ?? [])];
      const merged: StoreEntry = {
        ...imported,
        usedBy,
        createdAt: existing?.createdAt ?? imported.createdAt,
        lastAccess: imported.lastAccess,
      };
      if (usedBy.length > 0) {
        delete merged.unlinkedAt;
      } else {
        merged.unlinkedAt = existing?.unlinkedAt ?? imported.unlinkedAt ?? now;
      }
      return merged;
    };
    await ensureConfigDir();
    await withFileLock(registryPath, async () => {
      const diskRegistry = await this.readRegistryForMutation(registryPath);
      const diskMetadata = new Map(metadataByCommit);
      for (const key of removeStoreKeys) {
        const current = diskRegistry.stores[key];
        if (current) {
          diskMetadata.set(JSON.stringify([current.libName, current.commit]), current);
        }
      }
      for (const metadata of diskMetadata.values()) {
        this.assertCommitMutationAllowed(diskRegistry, metadata.libName, metadata.commit);
      }

      for (const key of removeStoreKeys) {
        const current = diskRegistry.stores[key];
        if (current && (current.usedBy ?? []).length > 0) {
          throw new Error(`Store 类型转换仍有项目引用，拒绝移除登记: ${key}`);
        }
        delete diskRegistry.stores[key];
      }
      for (const entry of entries) {
        const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
        diskRegistry.stores[key] = mergeEntry(diskRegistry.stores[key], entry);
      }
      for (const metadata of diskMetadata.values()) {
        this.reconcileRegistryLibrary(diskRegistry, metadata);
      }
      await writeTextFileAtomic(registryPath, JSON.stringify(diskRegistry, null, 2));
      persistedAfterWrite = structuredClone(diskRegistry);
    });

    // 只合并 Store 字段，保留当前链接事务尚未提交的项目与引用内存状态。
    for (const key of removeStoreKeys) delete this.registry.stores[key];
    for (const entry of entries) {
      const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
      this.registry.stores[key] = mergeEntry(this.registry.stores[key], entry);
    }
    for (const metadata of metadataByCommit.values()) {
      this.reconcileRegistryLibrary(this.registry, metadata);
    }
    if (persistedAfterWrite) this.persistedRegistry = persistedAfterWrite;
    logger.debug(
      `[registry] Store 导入登记保存完成: entries=${entries.length}, libraries=${libraries.length}, removed=${removeStoreKeys.join(',') || 'none'}, keys=${entries
        .map((entry) => this.getStoreKey(entry.libName, entry.commit, entry.platform))
        .join(',')}`
    );
  }

  /**
   * 将同一提交的具体平台布局转换为 General，并与全部项目引用迁移一起原子保存。
   * migratedProjectHashes 必须完整覆盖旧 StoreEntry.usedBy；项目快照由当前内存状态提供，
   * 这样外层项目事务能够先完成实际链接，再把项目登记与 Store 身份作为一个 Registry 结果提交。
   */
  async convertStoreLayoutToGeneralAtomically(
    newEntry: StoreEntry,
    oldEntries: StoreEntry[],
    migratedProjectHashes: string[]
  ): Promise<LibraryInfo> {
    this.ensureLoaded();
    if (
      newEntry.platform !== GENERAL_PLATFORM ||
      newEntry.integrityVersion !== 2 ||
      oldEntries.length === 0 ||
      oldEntries.some(
        (entry) => entry.libName !== newEntry.libName || entry.commit !== newEntry.commit
      )
    ) {
      throw new Error(`Store 布局转换登记输入无效: ${newEntry.libName}/${newEntry.commit}`);
    }
    this.assertCommitMutationAllowed(this.registry, newEntry.libName, newEntry.commit);
    const { oldKeys, migrationProjects, projectSnapshots, expectedProjects } =
      await this.prepareStoreLayoutReferenceMigration(
        newEntry.libName,
        newEntry.commit,
        oldEntries,
        migratedProjectHashes
      );

    const registryPath = getRegistryPath();
    let persistedAfterWrite: Registry | undefined;
    let convertedLibrary: LibraryInfo | null = null;
    const entriesMatch = (left: StoreEntry, right: StoreEntry): boolean =>
      JSON.stringify(left) === JSON.stringify(right);
    const applyConversion = (target: Registry): LibraryInfo => {
      const commitEntries = Object.entries(target.stores).filter(
        ([, entry]) => entry.libName === newEntry.libName && entry.commit === newEntry.commit
      );
      const actualKeys = commitEntries.map(([key]) => key).sort();
      if (JSON.stringify(actualKeys) !== JSON.stringify([...oldKeys].sort())) {
        throw new Error(
          `Store 布局转换登记集合发生变化: expected=${[...oldKeys].sort().join(',')}, ` +
            `actual=${actualKeys.join(',')}`
        );
      }
      for (const oldEntry of oldEntries) {
        const key = this.getStoreKey(oldEntry.libName, oldEntry.commit, oldEntry.platform);
        const current = target.stores[key];
        if (!current || !entriesMatch(current, oldEntry)) {
          throw new Error(`Store 布局转换旧登记发生变化: ${key}`);
        }
      }
      this.assertCommitMutationAllowed(target, newEntry.libName, newEntry.commit);
      for (const projectHash of migrationProjects) {
        const diskProject = target.projects[projectHash];
        if (!diskProject || this.hashPath(diskProject.path) !== projectHash) {
          throw new Error(`Store 布局转换磁盘项目登记无效: ${projectHash}`);
        }
        target.projects[projectHash] = structuredClone(projectSnapshots.get(projectHash)!);
      }
      for (const key of oldKeys) delete target.stores[key];
      const generalKey = this.getStoreKey(newEntry.libName, newEntry.commit, GENERAL_PLATFORM);
      target.stores[generalKey] = {
        ...structuredClone(newEntry),
        usedBy: [...migrationProjects],
        ...(migrationProjects.length > 0 ? { unlinkedAt: undefined } : {}),
      };
      const library = this.reconcileRegistryLibrary(target, newEntry);
      if (!library) throw new Error(`Store 布局转换无法生成库级登记: ${newEntry.libName}/${newEntry.commit}`);
      return library;
    };

    await ensureConfigDir();
    await withFileLock(registryPath, async () => {
      const diskRegistry = await this.readRegistryForMutation(registryPath);
      const diskProjects = this.collectStoreLayoutReferencedProjects(
        diskRegistry,
        newEntry.libName,
        newEntry.commit,
        oldKeys
      );
      if (JSON.stringify(diskProjects) !== JSON.stringify(expectedProjects)) {
        throw new Error(
          `Store 布局转换磁盘引用发生变化: expected=${expectedProjects.join(',') || 'none'}, ` +
            `actual=${diskProjects.join(',') || 'none'}`
        );
      }
      convertedLibrary = applyConversion(diskRegistry);
      this.assertDiskUnknownIntegrityPreserved(this.persistedRegistry, diskRegistry);
      await writeTextFileAtomic(registryPath, JSON.stringify(diskRegistry, null, 2));
      persistedAfterWrite = structuredClone(diskRegistry);
    });

    for (const key of oldKeys) delete this.registry.stores[key];
    this.registry.stores[this.getStoreKey(newEntry.libName, newEntry.commit, GENERAL_PLATFORM)] = {
      ...structuredClone(newEntry),
      usedBy: [...migrationProjects],
      ...(migrationProjects.length > 0 ? { unlinkedAt: undefined } : {}),
    };
    const committedLibrary = persistedAfterWrite?.libraries[
      this.getLibraryKey(newEntry.libName, newEntry.commit)
    ];
    if (!committedLibrary) {
      throw new Error(`Store 布局转换后内存登记重建失败: ${newEntry.libName}/${newEntry.commit}`);
    }
    this.registry.libraries[this.getLibraryKey(newEntry.libName, newEntry.commit)] =
      structuredClone(committedLibrary);
    convertedLibrary = structuredClone(committedLibrary);
    if (persistedAfterWrite) this.persistedRegistry = persistedAfterWrite;
    logger.debug(
      `[registry] Store 布局转换保存完成: lib=${newEntry.libName}, commit=${newEntry.commit}, ` +
        `removed=${oldKeys.join(',')}, general=${this.getStoreKey(newEntry.libName, newEntry.commit, GENERAL_PLATFORM)}, ` +
        `migratedProjects=${migrationProjects.join(',') || 'none'}, output=general-v2`
    );
    return structuredClone(convertedLibrary);
  }

  /**
   * 将 General 登记和全部项目引用一次转换为具体平台登记。调用方必须先把内存中的
   * 项目依赖和隐式引用改为本次新平台，随后本方法把项目快照与 Store 身份一起保存。
   */
  async convertStoreLayoutToPlatformsAtomically(
    newEntries: StoreEntry[],
    oldGeneralEntry: StoreEntry,
    migratedProjectHashes: string[],
    beforeRegistryWrite?: (snapshot: {
      entries: StoreEntry[];
      library: LibraryInfo;
    }) => Promise<void>
  ): Promise<LibraryInfo> {
    this.ensureLoaded();
    const { libName, commit } = oldGeneralEntry;
    const generalKey = this.getStoreKey(libName, commit, GENERAL_PLATFORM);
    const concreteEntries = newEntries.filter(
      (entry) => entry.platform !== SHARED_PLATFORM && entry.platform !== GENERAL_PLATFORM
    );
    const newPlatforms = newEntries.map((entry) => entry.platform);
    if (
      oldGeneralEntry.platform !== GENERAL_PLATFORM ||
      concreteEntries.length === 0 ||
      new Set(newPlatforms).size !== newPlatforms.length ||
      newEntries.some(
        (entry) =>
          entry.libName !== libName ||
          entry.commit !== commit ||
          entry.platform === GENERAL_PLATFORM ||
          entry.integrityVersion !== 2 ||
          hasUnknownIntegrityVersion(entry)
      )
    ) {
      throw new Error(`Store 平台布局转换登记输入无效: ${libName}/${commit}`);
    }
    this.assertCommitMutationAllowed(this.registry, libName, commit);
    const currentEntries = Object.entries(this.registry.stores).filter(
      ([, entry]) => entry.libName === libName && entry.commit === commit
    );
    if (
      currentEntries.length !== 1 ||
      currentEntries[0][0] !== generalKey ||
      JSON.stringify(currentEntries[0][1]) !== JSON.stringify(oldGeneralEntry)
    ) {
      throw new Error(`Store 平台布局转换内存中的旧 General 登记发生变化: ${generalKey}`);
    }

    const expectedProjects = this.collectStoreLayoutReferencedProjects(
      this.persistedRegistry,
      libName,
      commit,
      [generalKey]
    );
    const migrationProjects = [...new Set(migratedProjectHashes)].sort();
    if (JSON.stringify(expectedProjects) !== JSON.stringify(migrationProjects)) {
      throw new Error(
        `Store 平台布局转换项目集合不完整: expected=${expectedProjects.join(',') || 'none'}, ` +
          `actual=${migrationProjects.join(',') || 'none'}`
      );
    }

    const newKeys = new Set(
      newEntries.map((entry) => this.getStoreKey(entry.libName, entry.commit, entry.platform))
    );
    const concreteKeys = new Set(
      concreteEntries.map((entry) => this.getStoreKey(entry.libName, entry.commit, entry.platform))
    );
    const projectSnapshots = new Map<string, ProjectInfo>();
    const usedByByKey = new Map<string, string[]>();
    for (const key of newKeys) usedByByKey.set(key, []);
    for (const projectHash of migrationProjects) {
      const project = this.registry.projects[projectHash];
      if (!project || this.hashPath(project.path) !== projectHash) {
        throw new Error(`Store 平台布局转换项目登记无效: ${projectHash}`);
      }
      const projectState = await inspectProjectPath(projectHash, project.path);
      if (projectState !== 'available') {
        throw new Error(
          `Store 平台布局转换项目目录不可用: project=${projectHash}, ` +
            `path=${project.path}, state=${projectState}`
        );
      }
      const matchingDependencies = project.dependencies.filter(
        (dependency) => dependency.libName === libName && dependency.commit === commit
      );
      if (matchingDependencies.some((dependency) => dependency.platform === GENERAL_PLATFORM)) {
        throw new Error(`Store 平台布局转换项目仍保留 General 依赖: ${projectHash}`);
      }
      const implicitKeys = project.implicitStoreReferences?.flatMap(
        (reference) => reference.storeKeys
      ) ?? [];
      if (implicitKeys.includes(generalKey)) {
        throw new Error(`Store 平台布局转换项目仍保留 General 隐式引用: ${projectHash}`);
      }
      const projectConcreteKeys = new Set([
        ...matchingDependencies.map((dependency) =>
          this.getStoreKey(dependency.libName, dependency.commit, dependency.platform)
        ),
        ...implicitKeys.filter((key) => concreteKeys.has(key)),
      ]);
      if (projectConcreteKeys.size === 0 || [...projectConcreteKeys].some((key) => !concreteKeys.has(key))) {
        throw new Error(`Store 平台布局转换项目缺少有效平台引用: ${projectHash}`);
      }
      for (const key of projectConcreteKeys) usedByByKey.get(key)!.push(projectHash);
      projectSnapshots.set(projectHash, structuredClone(project));
    }

    const buildEntry = (entry: StoreEntry): StoreEntry => {
      const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
      const usedBy = entry.platform === SHARED_PLATFORM
        ? []
        : [...new Set(usedByByKey.get(key) ?? [])].sort();
      return {
        ...structuredClone(entry),
        usedBy,
        ...(usedBy.length > 0 ? { unlinkedAt: undefined } : {}),
      };
    };
    const convertedEntries = newEntries.map(buildEntry);
    let convertedLibrary: LibraryInfo | null = null;
    let persistedAfterWrite: Registry | undefined;
    const applyConversion = (target: Registry): LibraryInfo => {
      const commitEntries = Object.entries(target.stores).filter(
        ([, entry]) => entry.libName === libName && entry.commit === commit
      );
      if (
        commitEntries.length !== 1 ||
        commitEntries[0][0] !== generalKey ||
        JSON.stringify(commitEntries[0][1]) !== JSON.stringify(oldGeneralEntry)
      ) {
        throw new Error(`Store 平台布局转换旧 General 登记发生变化: ${generalKey}`);
      }
      const diskProjects = this.collectStoreLayoutReferencedProjects(
        target,
        libName,
        commit,
        [generalKey]
      );
      if (JSON.stringify(diskProjects) !== JSON.stringify(expectedProjects)) {
        throw new Error(
          `Store 平台布局转换磁盘引用发生变化: expected=${expectedProjects.join(',') || 'none'}, ` +
            `actual=${diskProjects.join(',') || 'none'}`
        );
      }
      for (const projectHash of migrationProjects) {
        target.projects[projectHash] = structuredClone(projectSnapshots.get(projectHash)!);
      }
      delete target.stores[generalKey];
      for (const entry of convertedEntries) {
        target.stores[this.getStoreKey(entry.libName, entry.commit, entry.platform)] =
          structuredClone(entry);
      }
      const library = this.reconcileRegistryLibrary(target, convertedEntries[0]);
      if (!library) throw new Error(`Store 平台布局转换无法生成库级登记: ${libName}/${commit}`);
      return library;
    };

    const registryPath = getRegistryPath();
    await ensureConfigDir();
    await withFileLock(registryPath, async () => {
      const diskRegistry = await this.readRegistryForMutation(registryPath);
      this.assertCommitMutationAllowed(diskRegistry, libName, commit);
      convertedLibrary = applyConversion(diskRegistry);
      // 转换日志必须先持久化完整的新库快照，随后才能提交 Registry。
      // 这样 Registry 写入后的任意中断都能依据 StoreEntry 与 LibraryInfo 共同恢复。
      await beforeRegistryWrite?.({
        entries: structuredClone(convertedEntries),
        library: structuredClone(convertedLibrary),
      });
      this.assertDiskUnknownIntegrityPreserved(this.persistedRegistry, diskRegistry);
      await writeTextFileAtomic(registryPath, JSON.stringify(diskRegistry, null, 2));
      persistedAfterWrite = structuredClone(diskRegistry);
    });

    delete this.registry.stores[generalKey];
    for (const entry of convertedEntries) {
      this.registry.stores[this.getStoreKey(entry.libName, entry.commit, entry.platform)] =
        structuredClone(entry);
    }
    const committedLibrary = persistedAfterWrite?.libraries[this.getLibraryKey(libName, commit)];
    if (!committedLibrary) {
      throw new Error(`Store 平台布局转换后内存登记重建失败: ${libName}/${commit}`);
    }
    this.registry.libraries[this.getLibraryKey(libName, commit)] = structuredClone(committedLibrary);
    convertedLibrary = structuredClone(committedLibrary);
    if (persistedAfterWrite) this.persistedRegistry = persistedAfterWrite;
    logger.debug(
      `[registry] Store 平台布局转换保存完成: lib=${libName}, commit=${commit}, ` +
        `removed=${generalKey}, added=${[...newKeys].join(',')}, ` +
        `migratedProjects=${migrationProjects.join(',') || 'none'}, output=platform-v2`
    );
    return structuredClone(convertedLibrary);
  }

  /** 在写入 Store 前验证全部旧引用项目已经具备 General 登记和可访问目录。 */
  async validateStoreLayoutConversionReferences(
    libName: string,
    commit: string,
    oldEntries: StoreEntry[],
    migratedProjectHashes: string[]
  ): Promise<void> {
    this.ensureLoaded();
    this.assertCommitMutationAllowed(this.registry, libName, commit);
    await this.prepareStoreLayoutReferenceMigration(
      libName,
      commit,
      oldEntries,
      migratedProjectHashes
    );
  }

  private collectStoreLayoutReferencedProjects(
    target: Registry,
    libName: string,
    commit: string,
    oldKeys: string[]
  ): string[] {
    const referenced = new Set(oldKeys.flatMap((key) => target.stores[key]?.usedBy ?? []));
    const oldKeySet = new Set(oldKeys);
    for (const [projectHash, project] of Object.entries(target.projects)) {
      if (
        project.dependencies.some(
          (dependency) => dependency.libName === libName && dependency.commit === commit
        ) ||
        project.implicitStoreReferences?.some((reference) =>
          reference.storeKeys.some((key) => oldKeySet.has(key))
        )
      ) referenced.add(projectHash);
    }
    return [...referenced].sort();
  }

  private async prepareStoreLayoutReferenceMigration(
    libName: string,
    commit: string,
    oldEntries: StoreEntry[],
    migratedProjectHashes: string[]
  ): Promise<{
    oldKeys: string[];
    migrationProjects: string[];
    expectedProjects: string[];
    projectSnapshots: Map<string, ProjectInfo>;
  }> {
    const oldKeys = oldEntries.map((entry) =>
      this.getStoreKey(entry.libName, entry.commit, entry.platform)
    );
    const expectedProjects = this.collectStoreLayoutReferencedProjects(
      this.persistedRegistry,
      libName,
      commit,
      oldKeys
    );
    const migrationProjects = [...new Set(migratedProjectHashes)].sort();
    if (JSON.stringify(expectedProjects) !== JSON.stringify(migrationProjects)) {
      throw new Error(
        `Store 布局转换项目集合不完整: expected=${expectedProjects.join(',') || 'none'}, ` +
          `actual=${migrationProjects.join(',') || 'none'}`
      );
    }

    const projectSnapshots = new Map<string, ProjectInfo>();
    for (const projectHash of migrationProjects) {
      const project = this.registry.projects[projectHash];
      if (!project || this.hashPath(project.path) !== projectHash) {
        throw new Error(`Store 布局转换项目登记无效: ${projectHash}`);
      }
      const projectState = await inspectProjectPath(projectHash, project.path);
      if (projectState !== 'available') {
        throw new Error(
          `Store 布局转换项目目录不可用: project=${projectHash}, path=${project.path}, state=${projectState}`
        );
      }
      const matching = project.dependencies.filter(
        (dependency) =>
          dependency.libName === libName && dependency.commit === commit
      );
      const implicitOldKeys = new Set(oldKeys);
      const implicitKeys = project.implicitStoreReferences?.flatMap((reference) => reference.storeKeys) ?? [];
      if (implicitKeys.some((key) => implicitOldKeys.has(key))) {
        throw new Error(`Store 布局转换项目仍保留旧隐式引用: ${projectHash}`);
      }
      const generalKey = this.getStoreKey(libName, commit, GENERAL_PLATFORM);
      const directMigrated = matching.length > 0 &&
        matching.every((dependency) => dependency.platform === GENERAL_PLATFORM);
      const implicitMigrated = implicitKeys.includes(generalKey);
      if (!directMigrated && !implicitMigrated) {
        throw new Error(`Store 布局转换项目尚未登记 General 引用: ${projectHash}`);
      }
      projectSnapshots.set(projectHash, structuredClone(project));
    }
    logger.debug(
      `[registry] Store 布局转换项目预检完成: lib=${libName}, commit=${commit}, ` +
        `oldKeys=${oldKeys.join(',')}, migratedProjects=${migrationProjects.join(',') || 'none'}, ` +
        'output=all-projects-available-and-general'
    );
    return { oldKeys, migrationProjects, expectedProjects, projectSnapshots };
  }

  /** 以替换事务中的旧快照原子恢复 Store 条目与库级登记。 */
  async restoreStoreReplacementAtomically(
    entries: StoreEntry[],
    library: LibraryInfo | null
  ): Promise<void> {
    this.ensureLoaded();
    if (entries.length === 0) return;

    const { libName, commit } = entries[0];
    if (entries.some((entry) => entry.libName !== libName || entry.commit !== commit)) {
      throw new Error('Store 替换恢复快照包含多个库版本');
    }
    if (library && (library.libName !== libName || library.commit !== commit)) {
      throw new Error('Store 替换恢复的库级快照与平台快照不一致');
    }
    if (entries.some(hasUnknownIntegrityVersion)) {
      throw new Error(`Store 替换恢复快照包含未知完整性版本: ${libName}/${commit}`);
    }
    this.assertCommitMutationAllowed(this.registry, libName, commit);

    const registryPath = getRegistryPath();
    let persistedAfterWrite: Registry | undefined;
    const applySnapshots = (target: Registry): void => {
      for (const entry of entries) {
        target.stores[this.getStoreKey(entry.libName, entry.commit, entry.platform)] =
          structuredClone(entry);
      }
      const libraryKey = this.getLibraryKey(libName, commit);
      if (library) {
        target.libraries[libraryKey] = structuredClone(library);
      } else {
        delete target.libraries[libraryKey];
      }
    };

    await ensureConfigDir();
    await withFileLock(registryPath, async () => {
      const diskRegistry = await this.readRegistryForMutation(registryPath);
      this.assertCommitMutationAllowed(diskRegistry, libName, commit);
      applySnapshots(diskRegistry);
      await writeTextFileAtomic(registryPath, JSON.stringify(diskRegistry, null, 2));
      persistedAfterWrite = structuredClone(diskRegistry);
    });

    applySnapshots(this.registry);
    if (persistedAfterWrite) this.persistedRegistry = persistedAfterWrite;
    logger.debug(
      `[registry] Store 替换恢复完成: lib=${libName}, commit=${commit}, ` +
        `entries=${entries.length}, library=${library ? 'restored' : 'removed'}`
    );
  }

  /**
   * 确保已加载
   */
  private ensureLoaded(): void {
    if (!this.loaded) {
      throw new Error('Registry not loaded. Call load() first.');
    }
  }

  // ========== 项目管理 ==========

  /**
   * 获取项目信息
   */
  getProject(pathHash: string): ProjectInfo | undefined {
    this.ensureLoaded();
    const project = this.registry.projects[pathHash];
    return project ? structuredClone(project) : undefined;
  }

  /**
   * 通过路径获取项目
   */
  getProjectByPath(path: string): ProjectInfo | undefined {
    const hash = this.hashPath(path);
    return this.getProject(hash);
  }

  /**
   * 添加项目
   */
  addProject(info: ProjectInfo): void {
    this.ensureLoaded();
    const hash = this.hashPath(info.path);
    this.registry.projects[hash] = structuredClone(info);
  }

  /**
   * 更新项目
   */
  updateProject(pathHash: string, updates: Partial<ProjectInfo>): void {
    this.ensureLoaded();
    const project = this.registry.projects[pathHash];
    if (project) {
      this.registry.projects[pathHash] = structuredClone({ ...project, ...updates });
    }
  }

  /**
   * 移除项目
   * 注意：会移除该项目对所有 StoreEntry 的引用（包括直接依赖和嵌套依赖）
   */
  removeProject(
    pathHash: string,
    options: { preserveStoreCommits?: ReadonlySet<string> } = {}
  ): void {
    this.ensureLoaded();
    const project = this.registry.projects[pathHash];
    if (project) {
      // 移除所有 StoreEntry 中对该项目的引用
      // 这包括直接依赖和通过 registerNestedLibraryReferences 收集的嵌套依赖
      let removedCount = 0;
      let protectedCount = 0;
      const protectedCommits = getUnknownIntegrityCommitKeys(Object.values(this.registry.stores));
      for (const key of options.preserveStoreCommits ?? []) protectedCommits.add(key);
      for (const storeKey of Object.keys(this.registry.stores)) {
        const store = this.registry.stores[storeKey];
        const commitKey = JSON.stringify([store.libName, store.commit]);
        if (protectedCommits.has(commitKey)) {
          logger.debug(
            `[registry] 项目清理保留受保护版本引用: project=${pathHash}, ` +
              `lib=${store.libName}, commit=${store.commit}, platform=${store.platform}, ` +
              'action=keep-registry'
          );
          if (store.usedBy?.includes(pathHash)) protectedCount++;
          continue;
        }
        if (store.usedBy?.includes(pathHash)) {
          this.removeStoreReference(storeKey, pathHash);
          removedCount++;
        }
      }
      delete this.registry.projects[pathHash];
      logger.debug(
        `[registry] 项目移除完成: project=${pathHash}, path=${project.path}, ` +
          `removedReferences=${removedCount}, protectedReferences=${protectedCount}, ` +
          'output=project-removed'
      );
    }
  }

  /**
   * 列出所有项目
   */
  listProjects(): ProjectInfo[] {
    this.ensureLoaded();
    return structuredClone(Object.values(this.registry.projects));
  }

  /**
   * 获取引用指定库的项目列表
   */
  getProjectsReferencingLibrary(
    libName: string,
    commit?: string
  ): Array<{
    projectHash: string;
    project: ProjectInfo;
    dependencies: ProjectInfo['dependencies'];
  }> {
    this.ensureLoaded();
    const results: Array<{
      projectHash: string;
      project: ProjectInfo;
      dependencies: ProjectInfo['dependencies'];
    }> = [];

    for (const [projectHash, project] of Object.entries(this.registry.projects)) {
      const dependencies = project.dependencies.filter((dep) => {
        if (dep.libName !== libName) return false;
        if (commit && dep.commit !== commit) return false;
        return true;
      });

      if (dependencies.length > 0) {
        results.push({
          projectHash,
          project: structuredClone(project),
          dependencies: structuredClone(dependencies),
        });
      }
    }

    return results;
  }

  // ========== 库管理 ==========

  /**
   * 获取库 key
   */
  getLibraryKey(libName: string, commit: string): string {
    return `${libName}:${commit}`;
  }

  /**
   * 获取库信息
   */
  getLibrary(key: string): LibraryInfo | undefined {
    this.ensureLoaded();
    const library = this.registry.libraries[key];
    return library ? structuredClone(library) : undefined;
  }

  /**
   * 预览一组 Store 变更提交后的 LibraryInfo。导入事务在写入日志、保存 Registry 和
   * 提交后复核时使用同一派生规则，removeStoreKeys 会先于新增条目应用。
   */
  previewLibraryFromStores(
    metadata: LibraryInfoMetadata,
    importedEntries: StoreEntry[] = [],
    removeStoreKeys: string[] = []
  ): LibraryInfo | null {
    this.ensureLoaded();
    const stores = new Map(Object.entries(this.registry.stores));
    for (const key of removeStoreKeys) stores.delete(key);
    for (const entry of importedEntries) {
      stores.set(this.getStoreKey(entry.libName, entry.commit, entry.platform), entry);
    }
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const derived = deriveLibraryInfoFromStores(
      stores.values(),
      {
        ...metadata,
        lastAccess: metadata.lastAccess ?? new Date().toISOString(),
      },
      this.registry.libraries[key]
    );
    logger.debug(
      `[registry] 库级登记预览完成: lib=${metadata.libName}, commit=${metadata.commit}, ` +
        `imported=${importedEntries.map((entry) => entry.platform).join(',') || 'none'}, ` +
        `removed=${removeStoreKeys.join(',') || 'none'}, ` +
        `platforms=${derived?.platforms.join(',') || 'none'}, ` +
        `isGeneral=${derived?.isGeneral ?? 'none'}, size=${derived?.size ?? 'none'}`
    );
    return derived;
  }

  /**
   * 根据同版本全部 StoreEntry 同步库级派生信息。
   * 平台目录分别计入容量，_shared 只计一次；General 直接使用 general 登记容量。
   */
  reconcileLibraryFromStores(metadata: LibraryInfoMetadata): LibraryInfo | null {
    this.ensureLoaded();
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const unknownIntegrity = findUnknownIntegrityStores(this, metadata.libName, metadata.commit);
    if (unknownIntegrity.length > 0) {
      logger.debug(
        `[registry] 库级登记协调跳过未知完整性版本: lib=${metadata.libName}, ` +
          `commit=${metadata.commit}, entries=${unknownIntegrity
            .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
            .join(',')}, action=keep-library`
      );
      const existing = this.registry.libraries[key];
      return existing ? structuredClone(existing) : null;
    }

    const rebuilt = this.rebuildLibraryFromStores(this.registry, metadata);
    if (!rebuilt) {
      delete this.registry.libraries[key];
      logger.debug(
        `[registry] 库级登记协调完成: lib=${metadata.libName}, commit=${metadata.commit}, ` +
          `storeEntries=0, output=${key}, action=remove-library`
      );
      return null;
    }

    this.registry.libraries[key] = rebuilt;
    logger.debug(
      `[registry] 库级登记协调完成: lib=${metadata.libName}, commit=${metadata.commit}, ` +
        `platforms=${rebuilt.platforms.join(',')}, isGeneral=${rebuilt.isGeneral}, ` +
        `size=${rebuilt.size}, output=${key}`
    );
    return structuredClone(rebuilt);
  }

  /** 链接流程要求目标至少存在一个 StoreEntry，因此空结果作为错误返回。 */
  syncLibraryFromStores(
    metadata: Pick<LibraryInfo, 'libName' | 'commit' | 'branch' | 'url'>
  ): LibraryInfo {
    const rebuilt = this.reconcileLibraryFromStores(metadata);
    if (rebuilt) return rebuilt;
    logger.error(
      `[registry] 库级登记重建失败: lib=${metadata.libName}, commit=${metadata.commit}, ` +
        'storeEntries=0, action=stop'
    );
    throw new Error(`无法从 StoreEntry 重建库级登记: ${metadata.libName}@${metadata.commit}`);
  }

  /**
   * 添加库
   */
  addLibrary(info: LibraryInfo): void {
    this.ensureLoaded();
    this.assertCommitMutationAllowed(this.registry, info.libName, info.commit);
    const key = this.getLibraryKey(info.libName, info.commit);
    const storeKeys = this.getLibraryStoreKeys(info.libName, info.commit);
    if (storeKeys.length === 0) {
      if (info.platforms.length !== 0 || info.size !== 0 || info.isGeneral) {
        throw new Error(
          `无 StoreEntry 的 LibraryInfo 只能保存空平台可用性记录: ${info.libName}/${info.commit}`
        );
      }
      this.registry.libraries[key] = structuredClone(info);
      return;
    }
    this.reconcileRegistryLibrary(this.registry, info);
  }

  /**
   * 更新库
   */
  updateLibrary(key: string, updates: Partial<LibraryInfo>): void {
    this.ensureLoaded();
    const lib = this.registry.libraries[key];
    if (lib) {
      const next = { ...lib, ...updates };
      if (next.libName !== lib.libName || next.commit !== lib.commit) {
        throw new Error(`LibraryInfo 更新不能改变库版本身份: ${key}`);
      }
      this.assertCommitMutationAllowed(this.registry, lib.libName, lib.commit);
      const storeKeys = this.getLibraryStoreKeys(lib.libName, lib.commit);
      if (storeKeys.length === 0) {
        if (next.platforms.length !== 0 || next.size !== 0 || next.isGeneral) {
          throw new Error(`无 StoreEntry 的 LibraryInfo 只能更新可用性信息: ${key}`);
        }
        this.registry.libraries[key] = structuredClone(next);
        return;
      }
      this.reconcileRegistryLibrary(this.registry, next);
    }
  }

  /**
   * 移除库
   */
  removeLibrary(key: string, options: RegistryMutationAuthorization = {}): void {
    this.ensureLoaded();
    const library = this.registry.libraries[key];
    if (!library) return;
    this.assertCommitMutationAllowed(this.registry, library.libName, library.commit, options);
    if (this.getLibraryStoreKeys(library.libName, library.commit).length > 0) {
      throw new Error(`LibraryInfo 由 StoreEntry 派生，仍有 StoreEntry 时不能单独删除: ${key}`);
    }
    delete this.registry.libraries[key];
  }

  /** 保存远程不可用平台；库级平台、容量和 General 状态继续由 StoreEntry 推导。 */
  setLibraryAvailability(
    metadata: Pick<LibraryInfo, 'libName' | 'commit' | 'branch' | 'url'>,
    unavailablePlatforms: string[]
  ): LibraryInfo {
    this.ensureLoaded();
    this.assertCommitMutationAllowed(this.registry, metadata.libName, metadata.commit);
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const now = new Date().toISOString();
    const existing = this.registry.libraries[key];
    const normalizedUnavailable = [...new Set(unavailablePlatforms)].sort();
    if (this.getLibraryStoreKeys(metadata.libName, metadata.commit).length === 0) {
      const availability: LibraryInfo = {
        libName: metadata.libName,
        commit: metadata.commit,
        branch: existing?.branch || metadata.branch,
        url: existing?.url || metadata.url,
        platforms: [],
        size: 0,
        isGeneral: false,
        referencedBy: [...(existing?.referencedBy ?? [])],
        unavailablePlatforms: normalizedUnavailable,
        createdAt: existing?.createdAt ?? now,
        lastAccess: now,
      };
      this.registry.libraries[key] = structuredClone(availability);
      return structuredClone(availability);
    }

    const rebuilt = this.reconcileRegistryLibrary(this.registry, {
      ...metadata,
      unavailablePlatforms: normalizedUnavailable,
      createdAt: existing?.createdAt,
      lastAccess: now,
      referencedBy: existing?.referencedBy,
    });
    if (!rebuilt) throw new Error(`无法保存库可用性记录: ${metadata.libName}/${metadata.commit}`);
    rebuilt.unavailablePlatforms = normalizedUnavailable;
    return structuredClone(rebuilt);
  }

  /**
   * 列出所有库
   */
  listLibraries(): LibraryInfo[] {
    this.ensureLoaded();
    return structuredClone(Object.values(this.registry.libraries));
  }

  getManualUnavailableRuleKey(libName: string, commit?: string): string {
    return commit ? `${libName}@${commit}` : libName;
  }

  listManualUnavailableRules(): Array<{ key: string; platforms: string[] }> {
    this.ensureLoaded();
    return Object.entries(this.registry.manualUnavailablePlatforms)
      .map(([key, platforms]) => ({ key, platforms: [...platforms] }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  getManualUnavailablePlatforms(libName: string, commit: string): string[] {
    this.ensureLoaded();
    const libPlatforms = this.registry.manualUnavailablePlatforms[libName] ?? [];
    const exactPlatforms =
      this.registry.manualUnavailablePlatforms[this.getManualUnavailableRuleKey(libName, commit)] ??
      [];
    return [...new Set([...libPlatforms, ...exactPlatforms])];
  }

  addManualUnavailablePlatforms(libName: string, platforms: string[], commit?: string): string[] {
    this.ensureLoaded();
    const key = this.getManualUnavailableRuleKey(libName, commit);
    const nextPlatforms = [
      ...new Set([...(this.registry.manualUnavailablePlatforms[key] ?? []), ...platforms]),
    ].sort();
    this.registry.manualUnavailablePlatforms[key] = nextPlatforms;
    return [...nextPlatforms];
  }

  removeManualUnavailablePlatforms(
    libName: string,
    platforms: string[],
    commit?: string
  ): string[] {
    this.ensureLoaded();
    const key = this.getManualUnavailableRuleKey(libName, commit);
    const remaining = (this.registry.manualUnavailablePlatforms[key] ?? []).filter(
      (platform) => !platforms.includes(platform)
    );

    if (remaining.length === 0) {
      delete this.registry.manualUnavailablePlatforms[key];
      return [];
    }

    this.registry.manualUnavailablePlatforms[key] = remaining;
    return [...remaining];
  }

  /**
   * 获取无引用的库
   * @deprecated 使用 getUnreferencedStores() 替代
   */
  getUnreferencedLibraries(): LibraryInfo[] {
    this.ensureLoaded();
    return this.listLibraries().filter((lib) => lib.referencedBy.length === 0);
  }

  /**
   * 获取孤立的 LibraryInfo 记录（没有对应的 StoreEntry）
   * 这种情况可能发生在：
   * 1. 所有平台的 StoreEntry 都被删除但 LibraryInfo 没有清理
   * 2. 数据损坏或手动修改导致的不一致
   */
  getOrphanLibraries(): LibraryInfo[] {
    this.ensureLoaded();
    return this.listLibraries().filter((lib) => {
      const storeKeys = this.getLibraryStoreKeys(lib.libName, lib.commit);
      return storeKeys.length === 0;
    });
  }

  // ========== Store 管理 (新版，按平台) ==========

  /**
   * 获取 Store key (lib:commit:platform)
   */
  getStoreKey(libName: string, commit: string, platform: string): string {
    return `${libName}:${commit}:${platform}`;
  }

  /**
   * 获取 Store 条目
   */
  getStore(key: string): StoreEntry | undefined {
    this.ensureLoaded();
    const entry = this.registry.stores[key];
    return entry ? structuredClone(entry) : undefined;
  }

  /**
   * 添加 Store 条目
   */
  addStore(entry: StoreEntry): void {
    this.ensureLoaded();
    this.assertCommitMutationAllowed(this.registry, entry.libName, entry.commit);
    if (hasUnknownIntegrityVersion(entry)) {
      throw new Error(
        `当前客户端不能添加未知完整性版本: ${entry.libName}/${entry.commit}/` +
          `${entry.platform}:v${entry.integrityVersion}`
      );
    }
    const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
    const snapshot = structuredClone(entry);
    this.registry.stores[key] = snapshot;
    this.reconcileRegistryLibrary(this.registry, snapshot);
  }

  /**
   * 更新 Store 条目
   */
  updateStore(key: string, updates: Partial<StoreEntry>): void {
    this.ensureLoaded();
    const entry = this.registry.stores[key];
    if (entry) {
      this.assertCommitMutationAllowed(this.registry, entry.libName, entry.commit);
      const next = { ...entry, ...updates };
      if (
        next.libName !== entry.libName ||
        next.commit !== entry.commit ||
        next.platform !== entry.platform
      ) {
        throw new Error(`StoreEntry 更新不能改变库版本或平台身份: ${key}`);
      }
      if (hasUnknownIntegrityVersion(next)) {
        throw new Error(
          `当前客户端不能写入未知完整性版本: ${entry.libName}/${entry.commit}/` +
            `${entry.platform}:v${next.integrityVersion}`
        );
      }
      const snapshot = structuredClone(next);
      this.registry.stores[key] = snapshot;
      this.reconcileRegistryLibrary(this.registry, snapshot);
    }
  }

  /**
   * 移除 Store 条目
   */
  removeStore(key: string, options: RegistryMutationAuthorization = {}): void {
    this.ensureLoaded();
    const entry = this.registry.stores[key];
    if (!entry) return;
    this.assertCommitMutationAllowed(this.registry, entry.libName, entry.commit, options);
    const metadata =
      this.registry.libraries[this.getLibraryKey(entry.libName, entry.commit)] ?? entry;
    delete this.registry.stores[key];
    this.reconcileRegistryLibrary(this.registry, metadata, options);
  }

  /**
   * 列出所有 Store 条目
   */
  listStores(): StoreEntry[] {
    this.ensureLoaded();
    return structuredClone(Object.values(this.registry.stores));
  }

  /**
   * 获取指定库的所有平台（从 StoreEntry 动态获取，比 LibraryInfo.platforms 更准确）
   * @param libName 库名
   * @param commit commit hash
   * @returns 平台列表（不包含 _shared 伪平台）
   */
  getLibraryPlatforms(libName: string, commit: string): string[] {
    const storeKeys = this.getLibraryStoreKeys(libName, commit);
    const prefix = `${libName}:${commit}:`;
    return storeKeys
      .map((key) => key.slice(prefix.length))
      .filter((platform) => platform !== SHARED_PLATFORM);
  }

  /**
   * 获取无引用的 Store 条目
   * 注意：过滤掉 _shared 伪平台，因为它的生命周期跟随真正的平台
   */
  getUnreferencedStores(): StoreEntry[] {
    this.ensureLoaded();
    return this.listStores().filter(
      (entry) => entry.usedBy.length === 0 && entry.platform !== SHARED_PLATFORM
    );
  }

  /**
   * 获取可清理的 unused 库（无引用超过指定天数）
   * 注意：过滤掉 _shared 伪平台，因为它的生命周期跟随真正的平台
   * @param unusedDays 无引用天数阈值
   */
  getUnusedStores(unusedDays: number): StoreEntry[] {
    this.ensureLoaded();
    const threshold = Date.now() - unusedDays * 24 * 60 * 60 * 1000;
    return this.listStores().filter(
      (entry) =>
        entry.usedBy.length === 0 &&
        entry.platform !== SHARED_PLATFORM &&
        entry.unlinkedAt !== undefined &&
        entry.unlinkedAt < threshold
    );
  }

  /**
   * 获取无引用但未过期的库（供 status 显示）
   * 注意：过滤掉 _shared 伪平台，因为它的生命周期跟随真正的平台
   * @param unusedDays 无引用天数阈值
   */
  getPendingUnusedStores(unusedDays: number): Array<{ entry: StoreEntry; daysLeft: number }> {
    this.ensureLoaded();
    const threshold = Date.now() - unusedDays * 24 * 60 * 60 * 1000;
    return this.listStores()
      .filter(
        (e) =>
          e.usedBy.length === 0 &&
          e.platform !== SHARED_PLATFORM &&
          e.unlinkedAt !== undefined &&
          e.unlinkedAt >= threshold
      )
      .map((entry) => ({
        entry,
        daysLeft: Math.ceil((entry.unlinkedAt! + unusedDays * 86400000 - Date.now()) / 86400000),
      }));
  }

  /** 清理候选排序和容量选择由 SpaceService 统一处理。 */

  /**
   * 添加 Store 引用（清除 unlinkedAt）
   */
  addStoreReference(storeKey: string, projectHash: string): void {
    this.ensureLoaded();
    const entry = this.registry.stores[storeKey];
    if (entry) {
      this.assertCommitMutationAllowed(this.registry, entry.libName, entry.commit);
      if (!entry.usedBy.includes(projectHash)) {
        entry.usedBy.push(projectHash);
      }
      // 重新被引用，清除 unlinkedAt
      delete entry.unlinkedAt;
    }
  }

  /**
   * 移除 Store 引用（设置 unlinkedAt）
   */
  removeStoreReference(storeKey: string, projectHash: string): void {
    this.ensureLoaded();
    const entry = this.registry.stores[storeKey];
    if (entry) {
      this.assertCommitMutationAllowed(this.registry, entry.libName, entry.commit);
      entry.usedBy = entry.usedBy.filter((h) => h !== projectHash);
      // 如果变成无引用，记录时间
      if (entry.usedBy.length === 0 && !entry.unlinkedAt) {
        entry.unlinkedAt = Date.now();
      }
    }
  }

  /**
   * 批量添加 Store 引用
   * @param projectHash 项目 hash
   * @param storeKeys Store key 列表
   */
  addProjectReferences(projectHash: string, storeKeys: string[]): void {
    this.ensureLoaded();
    for (const storeKey of storeKeys) {
      this.addStoreReference(storeKey, projectHash);
    }
  }

  /**
   * 批量移除 Store 引用
   * @param projectHash 项目 hash
   * @param storeKeys Store key 列表
   */
  removeProjectReferences(projectHash: string, storeKeys: string[]): void {
    this.ensureLoaded();
    for (const storeKey of storeKeys) {
      this.removeStoreReference(storeKey, projectHash);
    }
  }

  /**
   * 使用一次链接事务确认出的完整 Store key 集合替换项目引用。
   * 先验证全部目标存在，再统一移除历史引用并添加真实引用，避免部分更新留下虚假 usedBy。
   */
  replaceProjectReferences(
    projectHash: string,
    storeKeys: Iterable<string>
  ): { added: string[]; removed: string[]; retained: string[] } {
    this.ensureLoaded();
    const expected = new Set(storeKeys);
    const protectedCommits = getUnknownIntegrityCommitKeys(Object.values(this.registry.stores));
    const missing = [...expected].filter((storeKey) => !this.registry.stores[storeKey]);
    logger.debug(
      `[registry] 项目引用替换开始: project=${projectHash}, expected=${expected.size}, ` +
        `current=${this.getProjectStoreKeys(projectHash).length}, missing=${missing.join(',') || 'none'}`
    );
    if (missing.length > 0) {
      throw new Error(`项目引用对应的 Store 条目不存在: ${missing.join(', ')}`);
    }

    const added: string[] = [];
    const removed: string[] = [];
    const retained: string[] = [];
    const protectedStoreKeys: string[] = [];
    for (const [storeKey, entry] of Object.entries(this.registry.stores)) {
      const hasReference = entry.usedBy.includes(projectHash);
      const shouldReference = expected.has(storeKey);
      if (protectedCommits.has(JSON.stringify([entry.libName, entry.commit]))) {
        protectedStoreKeys.push(storeKey);
        if (hasReference) retained.push(storeKey);
        continue;
      }
      if (hasReference && shouldReference) {
        retained.push(storeKey);
      } else if (hasReference) {
        this.removeStoreReference(storeKey, projectHash);
        removed.push(storeKey);
      } else if (shouldReference) {
        this.addStoreReference(storeKey, projectHash);
        added.push(storeKey);
      }
    }

    logger.debug(
      `[registry] 项目引用替换完成: project=${projectHash}, expected=${expected.size}, ` +
        `added=${added.join(',') || 'none'}, removed=${removed.join(',') || 'none'}, ` +
        `retained=${retained.join(',') || 'none'}, protected=${protectedStoreKeys.join(',') || 'none'}, ` +
        `final=${this.getProjectStoreKeys(projectHash).length}`
    );
    return { added, removed, retained };
  }

  /**
   * 获取库的所有 Store keys
   * @param libName 库名
   * @param commit commit hash
   * @returns Store key 列表
   */
  getLibraryStoreKeys(libName: string, commit: string): string[] {
    this.ensureLoaded();
    const prefix = `${libName}:${commit}:`;
    const keys: string[] = [];
    for (const key of Object.keys(this.registry.stores)) {
      if (key.startsWith(prefix)) {
        keys.push(key);
      }
    }
    return keys;
  }

  /** 布局转换事务使用磁盘基准快照，避免把本次扫描尚未保存的访问时间当作旧登记。 */
  getPersistedLibraryStores(libName: string, commit: string): StoreEntry[] {
    this.ensureLoaded();
    return Object.values(this.persistedRegistry.stores)
      .filter((entry) => entry.libName === libName && entry.commit === commit)
      .map((entry) => structuredClone(entry));
  }

  /** 布局转换事务使用磁盘库级快照，与 getPersistedLibraryStores 保持同一状态来源。 */
  getPersistedLibrary(libName: string, commit: string): LibraryInfo | undefined {
    this.ensureLoaded();
    const library = this.persistedRegistry.libraries[this.getLibraryKey(libName, commit)];
    return library ? structuredClone(library) : undefined;
  }

  /**
   * 获取 StoreEntry.usedBy 中实际登记给该项目的全部 Store keys。
   */
  getProjectStoreKeys(projectHash: string): string[] {
    this.ensureLoaded();
    return Object.entries(this.registry.stores)
      .filter(([, entry]) => entry.usedBy.includes(projectHash))
      .map(([storeKey]) => storeKey);
  }

  // ========== 引用关系管理 (deprecated, 仅保留读取) ==========

  /**
   * 获取库的引用列表
   * @deprecated 使用 StoreEntry.usedBy 替代
   */
  getLibraryReferences(libKey: string): string[] {
    this.ensureLoaded();
    return [...(this.registry.libraries[libKey]?.referencedBy ?? [])];
  }

  // 空间、项目归属和共享收益统计统一由 SpaceService 提供。

  // ========== 工具方法 ==========

  /**
   * 计算路径 hash
   */
  hashPath(path: string): string {
    return crypto.createHash('md5').update(path).digest('hex').slice(0, 12);
  }

  /**
   * 获取原始注册表对象
   */
  getRaw(): Readonly<Registry> {
    this.ensureLoaded();
    return structuredClone(this.registry);
  }

  /** 项目事务提交前保存内存状态，Store 导入结果已经包含在该快照中。 */
  snapshotState(): Registry {
    this.ensureLoaded();
    return structuredClone(this.registry);
  }

  /** 文件事务回滚使用最近一次磁盘状态，排除扫描期间尚未保存的访问时间变化。 */
  snapshotPersistedState(): Registry {
    this.ensureLoaded();
    return structuredClone(this.persistedRegistry);
  }

  /** 文件事务回滚后同步恢复 Registry 内存状态，避免同一进程继续读取未提交引用。 */
  restoreState(snapshot: Registry): void {
    this.ensureLoaded();
    const draft = structuredClone(snapshot);
    this.prepareRegistryDraft(this.registry, draft);
    this.assertDiskUnknownIntegrityPreserved(this.registry, draft);
    this.registry = draft;
    this.persistedRegistry = structuredClone(draft);
    logger.debug(
      `[registry] 内存状态恢复完成: projects=${Object.keys(this.registry.projects).length}, ` +
        `stores=${Object.keys(this.registry.stores).length}, libraries=${Object.keys(this.registry.libraries).length}`
    );
  }

  /**
   * 只读查找目录明确不存在的项目。暂时无法访问的项目不属于过期项目。
   */
  async findStaleProjects(): Promise<string[]> {
    this.ensureLoaded();
    const staleHashes: string[] = [];

    logger.debug(
      `[registry] 过期项目检查开始: projects=${Object.keys(this.registry.projects).length}`
    );

    for (const [hash, project] of Object.entries(this.registry.projects)) {
      const state = await inspectProjectPath(hash, project.path);
      if (state === 'missing') staleHashes.push(hash);
    }

    logger.debug(`[registry] 过期项目检查完成: missing=${staleHashes.join(',') || 'none'}`);

    return staleHashes;
  }

  /** 清理目录明确不存在的项目。 */
  async cleanStaleProjects(
    options: { preserveStoreCommits?: ReadonlySet<string> } = {}
  ): Promise<string[]> {
    const staleHashes = await this.findStaleProjects();
    for (const hash of staleHashes) this.removeProject(hash, options);
    logger.debug(
      `[registry] 过期项目清理完成: removed=${staleHashes.join(',') || 'none'}, remaining=${Object.keys(this.registry.projects).length}`
    );
    return staleHashes;
  }

  /**
   * 清理失效的 Store 引用
   * 检查所有 StoreEntry.usedBy 中的项目是否还存在
   * @returns 被清理的引用数量
   */
  async cleanStaleReferences(
    options: { preserveStoreCommits?: ReadonlySet<string> } = {}
  ): Promise<number> {
    this.ensureLoaded();
    let cleaned = 0;
    const projectStates = new Map<string, ProjectPathState>();
    const protectedCommits = getUnknownIntegrityCommitKeys(Object.values(this.registry.stores));
    for (const key of options.preserveStoreCommits ?? []) protectedCommits.add(key);

    logger.debug(
      `[registry] Store 引用检查开始: stores=${Object.keys(this.registry.stores).length}, projects=${Object.keys(this.registry.projects).length}`
    );

    // 清理 stores.usedBy 中的失效引用
    for (const entry of Object.values(this.registry.stores)) {
      const commitKey = JSON.stringify([entry.libName, entry.commit]);
      if (protectedCommits.has(commitKey)) {
        logger.debug(
          `[registry] Store 引用检查跳过受保护版本: lib=${entry.libName}, ` +
            `commit=${entry.commit}, platform=${entry.platform}, action=keep-registry`
        );
        continue;
      }
      const validRefs: string[] = [];

      for (const projectHash of entry.usedBy) {
        const project = this.registry.projects[projectHash];
        if (project) {
          let state = projectStates.get(projectHash);
          if (!state) {
            state = await inspectProjectPath(projectHash, project.path);
            projectStates.set(projectHash, state);
          }
          if (state !== 'missing') {
            validRefs.push(projectHash);
          } else {
            cleaned++;
          }
        } else {
          cleaned++;
        }
      }

      // 更新引用列表
      if (validRefs.length !== entry.usedBy.length) {
        entry.usedBy = validRefs;
        // 如果变成无引用，设置 unlinkedAt
        if (validRefs.length === 0 && !entry.unlinkedAt) {
          entry.unlinkedAt = Date.now();
        }
      }
    }

    logger.debug(
      `[registry] Store 引用检查完成: removed=${cleaned}, checkedProjects=${projectStates.size}`
    );

    // 清理 libraries.referencedBy 中的残留数据（迁移遗留）
    for (const lib of Object.values(this.registry.libraries)) {
      const commitKey = JSON.stringify([lib.libName, lib.commit]);
      if (protectedCommits.has(commitKey)) continue;
      if (lib.referencedBy && lib.referencedBy.length > 0) {
        lib.referencedBy = [];
        // 不计入 cleaned，因为这是迁移遗留数据，不是真正的失效引用
      }
    }

    return cleaned;
  }
}

// 导出单例获取函数
export function getRegistry(): RegistryManager {
  return RegistryManager.getInstance();
}

/**
 * 重置 Registry 单例（仅用于测试）
 * 清除缓存的实例，下次 getRegistry() 将创建新实例
 */
export function resetRegistry(): void {
  (RegistryManager as unknown as { instance: RegistryManager | null }).instance =
    null as unknown as RegistryManager;
}

export default RegistryManager;
