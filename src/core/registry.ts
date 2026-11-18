/**
 * 注册表管理
 * 注册表文件位置: ~/.tanmi-dock/registry.json
 */
import fs from 'fs/promises';
import crypto from 'crypto';
import { GENERAL_PLATFORM, getRegistryPath, SHARED_PLATFORM } from './platform.js';
import { ensureConfigDir } from './config.js';
import { withFileLock } from '../utils/lock.js';
import { isPathMissingError } from '../utils/fs-utils.js';
import { writeTextFileAtomic } from '../utils/atomic-file.js';
import * as logger from '../utils/logger.js';
import { createSafeResultLogger } from '../utils/result-logger.js';
import { normalizeRepositoryMetadata, normalizeRepositoryUrl } from './repository-url.js';
import type {
  Registry,
  ProjectInfo,
  LibraryInfo,
  StoreEntry,
  ManualUnavailableRule,
} from '../types/index.js';
import { EMPTY_REGISTRY } from '../types/index.js';
import {
  findUnknownIntegrityStores,
  getUnknownIntegrityCommitKeys,
  hasUnknownIntegrityVersion,
} from './store-integrity.js';

const logResultSafely = createSafeResultLogger('registry');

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
  if (value.manualUnavailablePlatforms !== undefined) {
    if (!isRecord(value.manualUnavailablePlatforms)) {
      throw new Error('Registry 字段 manualUnavailablePlatforms 必须是对象');
    }
    for (const [key, platforms] of Object.entries(value.manualUnavailablePlatforms)) {
      if (
        key.length === 0 ||
        !Array.isArray(platforms) ||
        platforms.length === 0 ||
        !platforms.every((platform) => typeof platform === 'string' && platform.length > 0)
      ) {
        throw new Error(`Registry 旧版手动平台规则格式无效: key=${key || '(empty)'}`);
      }
    }
  }
  if (value.manualUnavailableRules !== undefined) {
    if (!Array.isArray(value.manualUnavailableRules)) {
      throw new Error('Registry 字段 manualUnavailableRules 必须是数组');
    }
    for (const [index, rule] of value.manualUnavailableRules.entries()) {
      if (
        !isRecord(rule) ||
        typeof rule.libName !== 'string' ||
        rule.libName.length === 0 ||
        (rule.commit !== undefined &&
          (typeof rule.commit !== 'string' || rule.commit.length === 0)) ||
        !Array.isArray(rule.platforms) ||
        rule.platforms.length === 0 ||
        !rule.platforms.every(
          (platform) => typeof platform === 'string' && platform.length > 0
        )
      ) {
        throw new Error(`Registry 手动平台规则格式无效: index=${index}`);
      }
    }
  }
  return value as Partial<Registry>;
}

export type ProjectPathState = 'available' | 'missing' | 'uncertain';

export type LibraryInfoMetadata = Pick<LibraryInfo, 'libName' | 'commit' | 'branch' | 'url'> &
  Partial<Pick<LibraryInfo, 'referencedBy' | 'createdAt' | 'lastAccess' | 'unavailablePlatforms'>>;

export interface RegistryMutationAuthorization {
  reason?: 'reset';
  allowUnknownIntegrityVersion?: boolean;
}

type ResolvedLibraryInfoMetadata = LibraryInfoMetadata & Pick<LibraryInfo, 'lastAccess'>;
type RegistryPreparationIntent = 'write' | 'restore';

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
/**
 * 找出项目路径所在的可移除卷挂载点（macOS /Volumes/<名>、Linux /media、/mnt、
 * Windows 盘符根）。挂载点本身不存在时说明卷未挂载，不能据此判定项目已删除。
 */
export function findVolumeMountRoot(
  projectPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform === 'win32') {
    const root = /^[A-Za-z]:[\\/]/.exec(projectPath)?.[0];
    return root ?? null;
  }
  const parts = projectPath.split('/');
  if (platform === 'darwin' && parts[1] === 'Volumes' && parts[2]) {
    return `/Volumes/${parts[2]}`;
  }
  if (platform === 'linux') {
    if (parts[1] === 'mnt' && parts[2]) return `/mnt/${parts[2]}`;
    if (parts[1] === 'media' && parts[2] && parts[3]) return `/media/${parts[2]}/${parts[3]}`;
    if (parts[1] === 'run' && parts[2] === 'media' && parts[3] && parts[4]) {
      return `/run/media/${parts[3]}/${parts[4]}`;
    }
  }
  return null;
}

/** 判断项目目录状态。暂时无法访问或所在卷未挂载的项目不视为已删除。 */
export async function inspectProjectPath(
  projectHash: string,
  projectPath: string
): Promise<ProjectPathState> {
  try {
    await fs.access(projectPath);
    return 'available';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isPathMissingError(err)) {
      const mountRoot = findVolumeMountRoot(projectPath);
      if (mountRoot && mountRoot !== projectPath) {
        let mounted = true;
        try {
          await fs.access(mountRoot);
        } catch (mountErr) {
          mounted = !isPathMissingError(mountErr);
        }
        if (!mounted) {
          logger.warn(
            `[registry] 项目所在卷未挂载，保留项目和引用: project=${projectHash}, path=${projectPath}, mount=${mountRoot}`
          );
          return 'uncertain';
        }
      }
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

  private constructor() {}

  /** 从指定 Registry 状态重建库级派生数据。 */
  private rebuildLibraryFromStores(
    targetRegistry: Registry,
    metadata: LibraryInfoMetadata,
    intent: RegistryPreparationIntent = 'write'
  ): LibraryInfo | null {
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const existing = targetRegistry.libraries[key];
    const resolved = { ...metadata, lastAccess: metadata.lastAccess ?? new Date().toISOString() };
    return deriveLibraryInfoFromStores(
      Object.values(targetRegistry.stores),
      intent === 'write' ? normalizeRepositoryMetadata(resolved, 'registry:derive-library:metadata') : resolved,
      existing && intent === 'write'
        ? normalizeRepositoryMetadata(existing, 'registry:derive-library:existing')
        : existing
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
    options: RegistryMutationAuthorization = {},
    intent: RegistryPreparationIntent = 'write'
  ): LibraryInfo | null {
    this.assertCommitMutationAllowed(targetRegistry, metadata.libName, metadata.commit, options);
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const rebuilt = this.rebuildLibraryFromStores(targetRegistry, metadata, intent);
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
    options: RegistryMutationAuthorization = {},
    intent: RegistryPreparationIntent = 'write'
  ): void {
    validateRegistryDocument(draft);
    const changedCommits = this.changedCommitIdentities(before, draft);
    for (const { libName, commit } of changedCommits) {
      this.assertCommitMutationAllowed(before, libName, commit, options);
      this.assertCommitMutationAllowed(draft, libName, commit, options);
      // 原子修改可直接编辑草案；正常保存只清理新增或改变的条目。
      // 恢复仍执行登记校验，并保留原始快照中的地址，供后续事务精确比较。
      if (intent === 'write') {
        for (const [key, entry] of Object.entries(draft.stores)) {
          if (
            entry.libName === libName && entry.commit === commit &&
            JSON.stringify(entry) !== JSON.stringify(before.stores[key])
          ) {
            draft.stores[key] = normalizeRepositoryMetadata(entry, 'registry:draft-store');
          }
        }
        const libraryKey = this.getLibraryKey(libName, commit);
        const library = draft.libraries[libraryKey];
        if (library && JSON.stringify(library) !== JSON.stringify(before.libraries[libraryKey])) {
          draft.libraries[libraryKey] = normalizeRepositoryMetadata(library, 'registry:draft-library');
        }
      }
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
        this.reconcileRegistryLibrary(draft, metadata, options, intent);
      }
    }
    logResultSafely(
      () =>
        logger.debug(
          `[registry] 登记草案校验完成: changedCommits=${changedCommits.length}, ` +
            `reason=${options.reason ?? 'ordinary'}, ` +
            `allowUnknownIntegrityVersion=${options.allowUnknownIntegrityVersion === true}`
        ),
      'registry-draft-validation'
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

  /** 读取并解析完整 Registry，成功后一次更新全部运行时状态。 */
  private async readAndCommitRegistry(mode: 'load' | 'reload'): Promise<void> {
    const registryPath = getRegistryPath();
    logResultSafely(
      () =>
        logger.debug(
          `[registry] Registry 读取开始: mode=${mode}, path=${registryPath}, ` +
            `loadedBefore=${this.loaded}`
        ),
      `registry-read-start:${mode}`
    );
    let nextRegistry: Registry;
    let fileState: 'present' | 'missing' = 'present';
    try {
      const content = await fs.readFile(registryPath, 'utf-8');
      const parsed = validateRegistryDocument(JSON.parse(content) as unknown);
      nextRegistry = {
        ...EMPTY_REGISTRY,
        ...parsed,
        projects: parsed.projects ?? {},
        libraries: parsed.libraries ?? {},
        stores: parsed.stores ?? {},
        manualUnavailablePlatforms: parsed.manualUnavailablePlatforms ?? {},
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        fileState = 'missing';
        nextRegistry = structuredClone(EMPTY_REGISTRY);
      } else {
        logResultSafely(
          () =>
            logger.error(
              `[registry] Registry 读取失败，内存状态保持不变: mode=${mode}, path=${registryPath}, ` +
                `stage=read-or-parse, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
                `message=${(err as Error).message}, loadedAfter=${this.loaded}`
            ),
          `registry-read-failure:${mode}`
        );
        throw new Error(`Registry 无法安全加载: ${(err as Error).message}`);
      }
    }

    this.registry = structuredClone(nextRegistry);
    this.persistedRegistry = structuredClone(nextRegistry);
    this.loaded = true;
    logResultSafely(
      () =>
        logger.debug(
          `[registry] Registry 读取完成: mode=${mode}, path=${registryPath}, file=${fileState}, ` +
            `projects=${Object.keys(nextRegistry.projects).length}, ` +
            `stores=${Object.keys(nextRegistry.stores).length}, loadedAfter=true`
        ),
      `registry-read-complete:${mode}`
    );
  }

  /** 懒加载 Registry 文件；只读取、解析和更新内存状态。 */
  async load(): Promise<void> {
    if (this.loaded) {
      logResultSafely(
        () => logger.debug('[registry] Registry 读取跳过: mode=load, reason=already-loaded'),
        'registry-read-skip:load'
      );
      return;
    }
    await this.readAndCommitRegistry('load');
  }

  /** 强制重新读取 Registry 文件；只读取、解析和更新内存状态。 */
  async reload(): Promise<void> {
    await this.readAndCommitRegistry('reload');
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
    mutator: (draft: Registry) => void | Promise<void>,
    options: RegistryMutationAuthorization = {}
  ): Promise<void> {
    this.ensureLoaded();
    const draft = structuredClone(this.registry);
    logResultSafely(
      () =>
        logger.debug(
          `[registry] 原子修改开始: projects=${Object.keys(draft.projects).length}, ` +
            `stores=${Object.keys(draft.stores).length}, reason=${options.reason ?? 'ordinary'}`
        ),
      'registry-atomic-mutation-start'
    );
    try {
      await mutator(draft);
      this.prepareRegistryDraft(this.registry, draft, options);
    } catch (err) {
      logResultSafely(
        () =>
          logger.error(
            `[registry] 原子修改草案失败，内存与磁盘状态保持不变: stage=mutator-or-validation, ` +
              `message=${(err as Error).message}`
          ),
        'registry-atomic-mutation-draft-failure'
      );
      throw err;
    }
    if (JSON.stringify(draft) === JSON.stringify(this.persistedRegistry)) {
      logResultSafely(
        () => logger.debug('[registry] 原子修改完成: changed=false, save=skipped'),
        'registry-atomic-mutation-unchanged'
      );
      return;
    }

    const registryPath = getRegistryPath();
    try {
      await ensureConfigDir();
      await withFileLock(registryPath, async () => {
        const diskRegistry = await this.readRegistryForMutation(registryPath);
        this.assertDiskUnknownIntegrityPreserved(diskRegistry, draft, options);
        await writeTextFileAtomic(registryPath, JSON.stringify(draft, null, 2));
      });
    } catch (err) {
      logResultSafely(
        () =>
          logger.error(
            `[registry] 原子修改保存失败，内存状态保持不变: stage=save, path=${registryPath}, ` +
              `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
              `message=${(err as Error).message}`
          ),
        'registry-atomic-mutation-save-failure'
      );
      throw err;
    }
    this.registry = draft;
    this.persistedRegistry = structuredClone(draft);
    logResultSafely(
      () =>
        logger.debug(
          `[registry] 原子修改完成: changed=true, save=committed, ` +
            `projects=${Object.keys(draft.projects).length}, stores=${Object.keys(draft.stores).length}`
        ),
      'registry-atomic-mutation-complete'
    );
  }

  /**
   * 只持久化已经完成完整性验证的 Store 缓存，不保存当前内存中尚未提交的项目与引用变化。
   * Store 导入和项目链接使用不同事务，因此项目失败后仍能保留合法的无引用缓存。
   * 恢复既有日志时使用 restore，保留日志地址原值以保证快照比较一致。
   */
  async mergeImportedStoresAtomically(
    entries: StoreEntry[],
    libraries: LibraryInfo[],
    removeStoreKeys: string[] = [],
    intent: RegistryPreparationIntent = 'write'
  ): Promise<void> {
    this.ensureLoaded();
    if (entries.length === 0 && libraries.length === 0 && removeStoreKeys.length === 0) return;

    const metadataKey = (metadata: LibraryInfoMetadata): string =>
      JSON.stringify([metadata.libName, metadata.commit]);
    for (const entry of entries) {
      if (hasUnknownIntegrityVersion(entry)) {
        throw new Error(
          `当前客户端不能写入未知完整性版本: ${entry.libName}/${entry.commit}/` +
            `${entry.platform}:v${entry.integrityVersion}`
        );
      }
    }
    /**
     * 同一提交可能同时包含旧条目删除、新条目导入和显式库级预览。
     * 元数据按旧条目、新条目、显式预览依次覆盖，保证事务预览与最终登记使用同一份库级信息。
     */
    const collectMetadata = (targetRegistry: Registry): Map<string, LibraryInfoMetadata> => {
      const collected = new Map<string, LibraryInfoMetadata>();
      for (const key of removeStoreKeys) {
        const current = targetRegistry.stores[key];
        if (current) collected.set(metadataKey(current), current);
      }
      for (const entry of entries) collected.set(metadataKey(entry), entry);
      for (const library of libraries) collected.set(metadataKey(library), library);
      return collected;
    };
    const metadataByCommit = collectMetadata(this.registry);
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
        ...(intent === 'write' ? normalizeRepositoryMetadata(imported, 'registry:import-store') : imported),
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
      const diskMetadata = collectMetadata(diskRegistry);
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
        this.reconcileRegistryLibrary(diskRegistry, metadata, {}, intent);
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
      this.reconcileRegistryLibrary(this.registry, metadata, {}, intent);
    }
    if (persistedAfterWrite) this.persistedRegistry = persistedAfterWrite;
    logger.debug(
      `[registry] Store 导入登记保存完成: entries=${entries.length}, libraries=${libraries.length}, removed=${removeStoreKeys.join(',') || 'none'}, keys=${entries
        .map((entry) => this.getStoreKey(entry.libName, entry.commit, entry.platform))
        .join(',')}, metadataPriority=library>entry>removed`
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
        ...normalizeRepositoryMetadata(structuredClone(newEntry), 'registry:convert-to-general'),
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
      ...normalizeRepositoryMetadata(structuredClone(newEntry), 'registry:convert-to-general'),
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
        ...normalizeRepositoryMetadata(structuredClone(entry), 'registry:convert-to-platforms'),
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
   * restore 使用既有日志和登记的原始地址，避免恢复期间改变快照。
   */
  previewLibraryFromStores(
    metadata: LibraryInfoMetadata,
    importedEntries: StoreEntry[] = [],
    removeStoreKeys: string[] = [],
    intent: RegistryPreparationIntent = 'write'
  ): LibraryInfo | null {
    this.ensureLoaded();
    const stores = new Map(Object.entries(this.registry.stores));
    for (const key of removeStoreKeys) stores.delete(key);
    for (const entry of importedEntries) {
      stores.set(this.getStoreKey(entry.libName, entry.commit, entry.platform), entry);
    }
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const resolved = { ...metadata, lastAccess: metadata.lastAccess ?? new Date().toISOString() };
    const existing = this.registry.libraries[key];
    const derived = deriveLibraryInfoFromStores(
      stores.values(),
      intent === 'write' ? normalizeRepositoryMetadata(resolved, 'registry:preview-library:metadata') : resolved,
      existing && intent === 'write'
        ? normalizeRepositoryMetadata(existing, 'registry:preview-library:existing')
        : existing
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
      logResultSafely(
        () =>
          logger.debug(
            `[registry] 库级登记协调跳过未知完整性版本: lib=${metadata.libName}, ` +
              `commit=${metadata.commit}, entries=${unknownIntegrity
                .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
                .join(',')}, action=keep-library`
          ),
        `registry-library-reconcile-protected:${metadata.libName}:${metadata.commit}`
      );
      const existing = this.registry.libraries[key];
      return existing ? structuredClone(existing) : null;
    }

    const rebuilt = this.rebuildLibraryFromStores(this.registry, metadata);
    if (!rebuilt) {
      delete this.registry.libraries[key];
      logResultSafely(
        () =>
          logger.debug(
            `[registry] 库级登记协调完成: lib=${metadata.libName}, commit=${metadata.commit}, ` +
              `storeEntries=0, output=${key}, action=remove-library`
          ),
        `registry-library-reconcile-removed:${metadata.libName}:${metadata.commit}`
      );
      return null;
    }

    this.registry.libraries[key] = rebuilt;
    logResultSafely(
      () =>
        logger.debug(
          `[registry] 库级登记协调完成: lib=${metadata.libName}, commit=${metadata.commit}, ` +
            `platforms=${rebuilt.platforms.join(',')}, isGeneral=${rebuilt.isGeneral}, ` +
            `size=${rebuilt.size}, output=${key}`
        ),
      `registry-library-reconcile-complete:${metadata.libName}:${metadata.commit}`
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
    info = normalizeRepositoryMetadata(info, 'registry:add-library');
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
      const next = normalizeRepositoryMetadata({ ...lib, ...updates }, 'registry:update-library');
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
        url: normalizeRepositoryUrl(existing?.url ?? '', 'registry:set-availability:existing') ||
          normalizeRepositoryUrl(metadata.url, 'registry:set-availability:metadata'),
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
    return JSON.stringify([libName, commit ?? null]);
  }

  private getManualUnavailableRuleIdentity(libName: string, commit?: string): string {
    return this.getManualUnavailableRuleKey(libName, commit);
  }

  /**
   * 旧字段只能按历史规则解释：首字符后的最后一个 @ 表示提交分隔符。
   * 新增规则只进入结构化字段，因此合法库名中的 @ 不再产生新歧义。
   */
  private parseLegacyManualUnavailableRule(
    key: string,
    platforms: string[]
  ): ManualUnavailableRule {
    const atIndex = key.lastIndexOf('@');
    const hasCommit = atIndex > 0 && atIndex < key.length - 1;
    return {
      libName: hasCommit ? key.slice(0, atIndex) : key,
      ...(hasCommit ? { commit: key.slice(atIndex + 1) } : {}),
      platforms: [...platforms],
    };
  }

  private collectManualUnavailableRules(target: Registry = this.registry): ManualUnavailableRule[] {
    const merged = new Map<string, ManualUnavailableRule>();
    const addRule = (rule: ManualUnavailableRule): void => {
      const identity = this.getManualUnavailableRuleIdentity(rule.libName, rule.commit);
      const existing = merged.get(identity);
      merged.set(identity, {
        libName: rule.libName,
        ...(rule.commit ? { commit: rule.commit } : {}),
        platforms: [...new Set([...(existing?.platforms ?? []), ...rule.platforms])].sort(),
      });
    };

    for (const rule of target.manualUnavailableRules ?? []) addRule(rule);
    for (const [key, platforms] of Object.entries(target.manualUnavailablePlatforms)) {
      addRule(this.parseLegacyManualUnavailableRule(key, platforms));
    }

    return [...merged.values()].sort((left, right) => {
      const nameOrder = left.libName.localeCompare(right.libName);
      if (nameOrder !== 0) return nameOrder;
      return (left.commit ?? '').localeCompare(right.commit ?? '');
    });
  }

  /**
   * 每次增删前把旧字段和重复结构化身份整理为唯一规则。
   * 整理与本次规则修改使用同一个 Registry 原子提交，保存失败时不会改变当前内存。
   */
  private prepareManualUnavailableRulesForMutation(target: Registry): void {
    const legacyCount = Object.keys(target.manualUnavailablePlatforms).length;
    const previousStructuredCount = target.manualUnavailableRules?.length ?? 0;
    if (legacyCount > 0) {
      logger.debug(
        `[registry] 手动平台规则格式转换开始: legacy=${legacyCount}, ` +
          `structured=${previousStructuredCount}, state=preparing`
      );
    }
    target.manualUnavailableRules = this.collectManualUnavailableRules(target);
    target.manualUnavailablePlatforms = {};
    const mergedCount = previousStructuredCount + legacyCount - target.manualUnavailableRules.length;
    if (legacyCount > 0) {
      logger.debug(
        `[registry] 手动平台规则格式转换完成: legacy=0, ` +
          `structured=${target.manualUnavailableRules.length}, merged=${mergedCount}, ` +
          'state=prepared-for-save'
      );
    } else if (mergedCount > 0) {
      logger.debug(
        `[registry] 手动平台规则身份整理完成: structured=${previousStructuredCount}, ` +
          `unique=${target.manualUnavailableRules.length}, merged=${mergedCount}, ` +
          'state=prepared-for-save'
      );
    }
  }

  private assertManualUnavailableRuleMutationInput(
    libName: string,
    platforms: string[],
    commit?: string
  ): void {
    if (
      libName.length === 0 ||
      (commit !== undefined && commit.length === 0) ||
      platforms.length === 0 ||
      !platforms.every((platform) => platform.length > 0)
    ) {
      throw new Error(
        `手动平台规则输入无效: lib=${libName || '(empty)'}, ` +
          `commit=${commit ?? 'all'}, platforms=${platforms.join(',') || '(empty)'}`
      );
    }
  }

  listManualUnavailableRules(): Array<{
    key: string;
    libName: string;
    commit?: string;
    platforms: string[];
  }> {
    this.ensureLoaded();
    return this.collectManualUnavailableRules().map((rule) => ({
      key: this.getManualUnavailableRuleKey(rule.libName, rule.commit),
      libName: rule.libName,
      ...(rule.commit ? { commit: rule.commit } : {}),
      platforms: [...rule.platforms],
    }));
  }

  getManualUnavailablePlatforms(libName: string, commit: string): string[] {
    this.ensureLoaded();
    return [
      ...new Set(
        this.collectManualUnavailableRules()
          .filter(
            (rule) =>
              rule.libName === libName && (rule.commit === undefined || rule.commit === commit)
          )
          .flatMap((rule) => rule.platforms)
      ),
    ].sort();
  }

  async addManualUnavailablePlatforms(
    libName: string,
    platforms: string[],
    commit?: string
  ): Promise<string[]> {
    this.ensureLoaded();
    this.assertManualUnavailableRuleMutationInput(libName, platforms, commit);
    let nextPlatforms: string[] = [];
    await this.mutateAtomically((draft) => {
      logger.debug(
        `[registry] 手动平台规则修改开始: operation=add, lib=${libName}, ` +
          `commit=${commit ?? 'all'}, platforms=${platforms.join(',')}, ` +
          `legacy=${Object.keys(draft.manualUnavailablePlatforms).length}, ` +
          `structured=${draft.manualUnavailableRules?.length ?? 0}`
      );
      this.prepareManualUnavailableRulesForMutation(draft);
      const rules = draft.manualUnavailableRules ?? [];
      const identity = this.getManualUnavailableRuleIdentity(libName, commit);
      const existingIndex = rules.findIndex(
        (rule) => this.getManualUnavailableRuleIdentity(rule.libName, rule.commit) === identity
      );
      nextPlatforms = [
        ...new Set([...(existingIndex >= 0 ? rules[existingIndex].platforms : []), ...platforms]),
      ].sort();
      const nextRule: ManualUnavailableRule = {
        libName,
        ...(commit ? { commit } : {}),
        platforms: nextPlatforms,
      };
      if (existingIndex >= 0) rules[existingIndex] = nextRule;
      else rules.push(nextRule);
      draft.manualUnavailableRules = this.collectManualUnavailableRules({
        ...draft,
        manualUnavailablePlatforms: {},
        manualUnavailableRules: rules,
      });
      logger.debug(
        `[registry] 手动平台规则修改完成: operation=add, lib=${libName}, ` +
          `commit=${commit ?? 'all'}, platforms=${nextPlatforms.join(',')}, ` +
          `legacy=0, structured=${draft.manualUnavailableRules.length}, state=prepared-for-save`
      );
    });
    return [...nextPlatforms];
  }

  async removeManualUnavailablePlatforms(
    libName: string,
    platforms: string[],
    commit?: string
  ): Promise<string[]> {
    this.ensureLoaded();
    this.assertManualUnavailableRuleMutationInput(libName, platforms, commit);
    let remaining: string[] = [];
    await this.mutateAtomically((draft) => {
      logger.debug(
        `[registry] 手动平台规则修改开始: operation=remove, lib=${libName}, ` +
          `commit=${commit ?? 'all'}, platforms=${platforms.join(',')}, ` +
          `legacy=${Object.keys(draft.manualUnavailablePlatforms).length}, ` +
          `structured=${draft.manualUnavailableRules?.length ?? 0}`
      );
      this.prepareManualUnavailableRulesForMutation(draft);
      const rules = draft.manualUnavailableRules ?? [];
      const identity = this.getManualUnavailableRuleIdentity(libName, commit);
      const existingIndex = rules.findIndex(
        (rule) => this.getManualUnavailableRuleIdentity(rule.libName, rule.commit) === identity
      );
      if (existingIndex < 0) {
        logger.debug(
          `[registry] 手动平台规则修改完成: operation=remove, lib=${libName}, ` +
            `commit=${commit ?? 'all'}, result=not-found, legacy=0, ` +
            `structured=${rules.length}, state=prepared-for-save`
        );
        return;
      }
      remaining = rules[existingIndex].platforms.filter(
        (platform) => !platforms.includes(platform)
      );
      if (remaining.length === 0) {
        rules.splice(existingIndex, 1);
        logger.debug(
          `[registry] 手动平台规则修改完成: operation=remove, lib=${libName}, ` +
            `commit=${commit ?? 'all'}, result=deleted, legacy=0, ` +
            `structured=${rules.length}, state=prepared-for-save`
        );
        return;
      }
      rules[existingIndex] = { ...rules[existingIndex], platforms: remaining };
      logger.debug(
        `[registry] 手动平台规则修改完成: operation=remove, lib=${libName}, ` +
          `commit=${commit ?? 'all'}, platforms=${remaining.join(',')}, legacy=0, ` +
          `structured=${rules.length}, state=prepared-for-save`
      );
    });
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
    const snapshot = normalizeRepositoryMetadata(structuredClone(entry), 'registry:add-store');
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
      const snapshot = normalizeRepositoryMetadata(structuredClone(next), 'registry:update-store');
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
   * 清理指定库版本中指向不存在项目登记的 usedBy 引用。
   * 仅处理项目登记缺失的 hash；项目目录不存在由 check/clean 按命令语义处理。
   */
  cleanMissingProjectReferences(libName: string, commit: string): string[] {
    this.ensureLoaded();
    this.assertCommitMutationAllowed(this.registry, libName, commit);
    const removed = new Set<string>();
    for (const entry of Object.values(this.registry.stores)) {
      if (entry.libName !== libName || entry.commit !== commit) continue;
      const validRefs = entry.usedBy.filter((projectHash) => {
        if (this.registry.projects[projectHash]) return true;
        removed.add(projectHash);
        return false;
      });
      if (validRefs.length === entry.usedBy.length) continue;
      entry.usedBy = validRefs;
      if (validRefs.length === 0 && !entry.unlinkedAt) entry.unlinkedAt = Date.now();
    }
    logger.debug(
      `[registry] 缺失项目登记引用清理完成: lib=${libName}, commit=${commit}, ` +
        `removed=${[...removed].sort().join(',') || 'none'}, ` +
        `removedCount=${removed.size}, action=continue-layout-conversion`
    );
    return [...removed].sort();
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
    this.prepareRegistryDraft(this.registry, draft, {}, 'restore');
    this.assertDiskUnknownIntegrityPreserved(this.registry, draft);
    this.registry = draft;
    this.persistedRegistry = structuredClone(draft);
    logResultSafely(
      () =>
        logger.debug(
          `[registry] 内存状态恢复完成: projects=${Object.keys(this.registry.projects).length}, ` +
            `stores=${Object.keys(this.registry.stores).length}, libraries=${Object.keys(this.registry.libraries).length}`
        ),
      'registry-memory-restore-complete'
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
