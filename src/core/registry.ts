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
  private loaded = false;
  private migrationsApplied = false;
  private storeImportsRecovered = false;

  private constructor() {}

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
    const shouldRecoverProjectTransactions =
      options.recoverProjectTransactions ?? shouldMigrate;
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

        this.registry.stores[sharedKey] = {
          libName,
          commit,
          platform: SHARED_PLATFORM,
          branch: firstPlatformEntry?.branch ?? '',
          url: firstPlatformEntry?.url ?? '',
          size: sharedSize,
          usedBy: [], // _shared 不追踪引用，跟随平台
          createdAt: firstPlatformEntry?.createdAt ?? new Date().toISOString(),
          lastAccess: new Date().toISOString(),
        };

        migrated = true;
        logger.debug(`迁移 _shared: ${libName}:${commit.slice(0, 8)} (${sharedSize} bytes)`);
      } catch {
        // 目录不存在或无法访问，跳过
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
  async save(): Promise<void> {
    await ensureConfigDir();
    const registryPath = getRegistryPath();
    await withFileLock(registryPath, async () => {
      await writeTextFileAtomic(registryPath, JSON.stringify(this.registry, null, 2));
    });
  }

  /**
   * 在完整副本上应用一组登记数据修改。只有磁盘原子替换成功后才更新内存状态，
   * 避免保存失败时当前进程继续使用只修改了一半的 Registry。
   */
  async mutateAtomically(mutator: (draft: Registry) => void): Promise<void> {
    this.ensureLoaded();
    const draft = structuredClone(this.registry);
    mutator(draft);

    await ensureConfigDir();
    const registryPath = getRegistryPath();
    await withFileLock(registryPath, async () => {
      await writeTextFileAtomic(registryPath, JSON.stringify(draft, null, 2));
    });
    this.registry = draft;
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

    for (const key of removeStoreKeys) {
      const current = this.registry.stores[key];
      if (current && (current.usedBy ?? []).length > 0) {
        throw new Error(`Store 类型转换仍有项目引用，拒绝移除登记: ${key}`);
      }
    }

    const registryPath = getRegistryPath();
    const now = Date.now();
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
    const mergeLibrary = (
      existing: LibraryInfo | undefined,
      imported: LibraryInfo
    ): LibraryInfo => ({
      ...imported,
      branch: existing?.branch || imported.branch,
      url: existing?.url || imported.url,
      referencedBy: [...(existing?.referencedBy ?? imported.referencedBy ?? [])],
      createdAt: existing?.createdAt ?? imported.createdAt,
      unavailablePlatforms: existing?.unavailablePlatforms
        ? [...existing.unavailablePlatforms]
        : imported.unavailablePlatforms,
    });
    const rebuildLibrary = (
      targetRegistry: Registry,
      imported: LibraryInfo
    ): LibraryInfo | null => {
      const existing = targetRegistry.libraries[this.getLibraryKey(imported.libName, imported.commit)];
      const metadata = mergeLibrary(existing, imported);
      const stores = Object.values(targetRegistry.stores).filter(
        (entry) => entry.libName === imported.libName && entry.commit === imported.commit
      );
      const concretePlatforms = [
        ...new Set(
          stores
            .map((entry) => entry.platform)
            .filter(
              (platform) => platform !== GENERAL_PLATFORM && platform !== SHARED_PLATFORM
            )
        ),
      ].sort();
      const general = stores.find((entry) => entry.platform === GENERAL_PLATFORM);
      const shared = stores.find((entry) => entry.platform === SHARED_PLATFORM);
      const isGeneral = concretePlatforms.length === 0 && general !== undefined;
      const platforms = isGeneral ? [GENERAL_PLATFORM] : concretePlatforms;
      if (platforms.length === 0) return null;

      const concreteSize = stores
        .filter((entry) => concretePlatforms.includes(entry.platform))
        .reduce((total, entry) => total + entry.size, 0);
      const size = isGeneral ? general.size : concreteSize + (shared?.size ?? general?.size ?? 0);
      return {
        ...metadata,
        platforms,
        size,
        isGeneral,
      };
    };

    await ensureConfigDir();
    await withFileLock(registryPath, async () => {
      let diskRegistry: Registry;
      try {
        const parsed = validateRegistryDocument(
          JSON.parse(await fs.readFile(registryPath, 'utf-8')) as unknown
        );
        diskRegistry = {
          ...EMPTY_REGISTRY,
          ...parsed,
          projects: parsed.projects ?? {},
          libraries: parsed.libraries ?? {},
          stores: parsed.stores ?? {},
          manualUnavailablePlatforms: parsed.manualUnavailablePlatforms ?? {},
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        diskRegistry = structuredClone(EMPTY_REGISTRY);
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
      for (const library of libraries) {
        const key = this.getLibraryKey(library.libName, library.commit);
        const rebuilt = rebuildLibrary(diskRegistry, library);
        if (rebuilt) diskRegistry.libraries[key] = rebuilt;
        else delete diskRegistry.libraries[key];
      }
      await writeTextFileAtomic(registryPath, JSON.stringify(diskRegistry, null, 2));
    });

    // 只合并 Store 字段，保留当前链接事务尚未提交的项目与引用内存状态。
    for (const key of removeStoreKeys) delete this.registry.stores[key];
    for (const entry of entries) {
      const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
      this.registry.stores[key] = mergeEntry(this.registry.stores[key], entry);
    }
    for (const library of libraries) {
      const key = this.getLibraryKey(library.libName, library.commit);
      const rebuilt = rebuildLibrary(this.registry, library);
      if (rebuilt) this.registry.libraries[key] = rebuilt;
      else delete this.registry.libraries[key];
    }
    logger.debug(
      `[registry] Store 导入登记保存完成: entries=${entries.length}, libraries=${libraries.length}, removed=${removeStoreKeys.join(',') || 'none'}, keys=${entries
        .map((entry) => this.getStoreKey(entry.libName, entry.commit, entry.platform))
        .join(',')}`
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
    return this.registry.projects[pathHash];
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
    this.registry.projects[hash] = info;
  }

  /**
   * 更新项目
   */
  updateProject(pathHash: string, updates: Partial<ProjectInfo>): void {
    this.ensureLoaded();
    const project = this.registry.projects[pathHash];
    if (project) {
      this.registry.projects[pathHash] = { ...project, ...updates };
    }
  }

  /**
   * 移除项目
   * 注意：会移除该项目对所有 StoreEntry 的引用（包括直接依赖和嵌套依赖）
   */
  removeProject(pathHash: string): void {
    this.ensureLoaded();
    const project = this.registry.projects[pathHash];
    if (project) {
      // 移除所有 StoreEntry 中对该项目的引用
      // 这包括直接依赖和通过 registerNestedLibraries 注册的嵌套依赖
      let removedCount = 0;
      for (const storeKey of Object.keys(this.registry.stores)) {
        const store = this.registry.stores[storeKey];
        if (store.usedBy?.includes(pathHash)) {
          this.removeStoreReference(storeKey, pathHash);
          removedCount++;
        }
      }
      delete this.registry.projects[pathHash];
      logger.debug(`移除项目 ${project.path}: 清理了 ${removedCount} 个 Store 引用`);
    }
  }

  /**
   * 列出所有项目
   */
  listProjects(): ProjectInfo[] {
    this.ensureLoaded();
    return Object.values(this.registry.projects);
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
        results.push({ projectHash, project, dependencies });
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
    return this.registry.libraries[key];
  }

  /**
   * 添加库
   */
  addLibrary(info: LibraryInfo): void {
    this.ensureLoaded();
    const key = this.getLibraryKey(info.libName, info.commit);
    this.registry.libraries[key] = info;
  }

  /**
   * 更新库
   */
  updateLibrary(key: string, updates: Partial<LibraryInfo>): void {
    this.ensureLoaded();
    const lib = this.registry.libraries[key];
    if (lib) {
      this.registry.libraries[key] = { ...lib, ...updates };
    }
  }

  /**
   * 移除库
   */
  removeLibrary(key: string): void {
    this.ensureLoaded();
    delete this.registry.libraries[key];
  }

  /**
   * 列出所有库
   */
  listLibraries(): LibraryInfo[] {
    this.ensureLoaded();
    return Object.values(this.registry.libraries);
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
    return nextPlatforms;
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
    return this.registry.stores[key];
  }

  /**
   * 添加 Store 条目
   */
  addStore(entry: StoreEntry): void {
    this.ensureLoaded();
    const key = this.getStoreKey(entry.libName, entry.commit, entry.platform);
    this.registry.stores[key] = entry;
  }

  /**
   * 更新 Store 条目
   */
  updateStore(key: string, updates: Partial<StoreEntry>): void {
    this.ensureLoaded();
    const entry = this.registry.stores[key];
    if (entry) {
      this.registry.stores[key] = { ...entry, ...updates };
    }
  }

  /**
   * 移除 Store 条目
   */
  removeStore(key: string): void {
    this.ensureLoaded();
    delete this.registry.stores[key];
  }

  /**
   * 列出所有 Store 条目
   */
  listStores(): StoreEntry[] {
    this.ensureLoaded();
    return Object.values(this.registry.stores);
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
    for (const [storeKey, entry] of Object.entries(this.registry.stores)) {
      const hasReference = entry.usedBy.includes(projectHash);
      const shouldReference = expected.has(storeKey);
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
      `retained=${retained.join(',') || 'none'}, final=${this.getProjectStoreKeys(projectHash).length}`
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
    return this.registry.libraries[libKey]?.referencedBy ?? [];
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
  getRaw(): Registry {
    this.ensureLoaded();
    return this.registry;
  }

  /** 项目事务提交前保存内存状态，Store 导入结果已经包含在该快照中。 */
  snapshotState(): Registry {
    this.ensureLoaded();
    return structuredClone(this.registry);
  }

  /** 文件事务回滚后同步恢复 Registry 内存状态，避免同一进程继续读取未提交引用。 */
  restoreState(snapshot: Registry): void {
    this.ensureLoaded();
    this.registry = structuredClone(snapshot);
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

    logger.debug(
      `[registry] 过期项目检查完成: missing=${staleHashes.join(',') || 'none'}`
    );

    return staleHashes;
  }

  /** 清理目录明确不存在的项目。 */
  async cleanStaleProjects(): Promise<string[]> {
    const staleHashes = await this.findStaleProjects();
    for (const hash of staleHashes) this.removeProject(hash);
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
  async cleanStaleReferences(): Promise<number> {
    this.ensureLoaded();
    let cleaned = 0;
    const projectStates = new Map<string, ProjectPathState>();

    logger.debug(
      `[registry] Store 引用检查开始: stores=${Object.keys(this.registry.stores).length}, projects=${Object.keys(this.registry.projects).length}`
    );

    // 清理 stores.usedBy 中的失效引用
    for (const entry of Object.values(this.registry.stores)) {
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
