import fs from 'fs/promises';
import path from 'path';
import { getRegistry } from '../registry.js';
import * as store from '../store.js';
import { GENERAL_PLATFORM, KNOWN_PLATFORM_VALUES } from '../platform.js';
import { inspectProjectDependencyReference, inspectSharedDirectoryLinks } from '../project-dependency-reference.js';
import {
  classifyIntegrityVersion,
  getUnknownIntegrityCommitKeys,
  hasUnknownIntegrityVersion,
} from '../store-integrity.js';
import { isPathMissingError } from '../../utils/fs-utils.js';
import { debug } from '../../utils/logger.js';
import { createSafeResultLogger } from '../../utils/result-logger.js';
import * as config from '../config.js';
import type { CheckCollectionNotice, IntegrityIssue } from './types.js';

export interface IntegrityInspectionOptions {
  verifyStoreIntegrity?: boolean;
  storePath?: string;
  onNotice?: (notice: CheckCollectionNotice) => void;
  /** 修复复核需要把 Registry 读取失败交给协调器进行阶段分类。 */
  throwOnRegistryError?: boolean;
}

const logResultSafely = createSafeResultLogger('check');

/** 检查提示属于展示观察接口，异常不得改变只读检查结果。 */
function notifyNoticeSafely(
  callback: IntegrityInspectionOptions['onNotice'],
  message: string,
  context: string
): void {
  if (!callback) return;
  try {
    callback({ level: 'warn', message });
  } catch (err) {
    logResultSafely(
      () =>
        debug(
          `[check] 检查提示回调异常: context=${context}, message=${(err as Error).message}, ` +
            'output=business-result-preserved'
        ),
      `integrity-notice:${context}`
    );
  }
}

function emptyIntegrityIssues(): IntegrityIssue {
  return {
    invalidProjects: [],
    danglingLinks: [],
    orphanLibraries: [],
    missingLibraries: [],
    staleReferences: [],
    corruptedStores: [],
    legacyIntegrityStores: [],
    unknownIntegrityStores: [],
  };
}

function commitKey(libName: string, commit: string): string {
  return JSON.stringify([libName, commit]);
}

async function getDirSizeRecursive(dirPath: string): Promise<number> {
  let size = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        size += await getDirSizeRecursive(fullPath);
      } else {
        const stat = await fs.stat(fullPath);
        size += stat.size;
      }
    }
  } catch (err) {
    logResultSafely(
      () =>
        debug(
          `[check] 计算目录大小失败: path=${dirPath}, message=${(err as Error).message}, ` +
            `partialSize=${size}`
        ),
      `directory-size-partial:${dirPath}`
    );
  }
  return size;
}

async function detectSharedPlatformConflict(commitPath: string): Promise<string[] | null> {
  const sharedPath = path.join(commitPath, '_shared');
  try {
    const sharedEntries = await fs.readdir(sharedPath, { withFileTypes: true });
    const conflicts = sharedEntries
      .filter((entry) => entry.isDirectory() && KNOWN_PLATFORM_VALUES.includes(entry.name))
      .map((entry) => entry.name);
    return conflicts.length > 0 ? conflicts : null;
  } catch {
    return null;
  }
}

function sharedConflictIssue(
  libName: string,
  commit: string,
  conflicts: string[]
): IntegrityIssue['corruptedStores'][number] {
  return {
    libName,
    commit,
    platform: '_shared',
    kind: 'shared_platform_conflict',
    reason: `_shared 包含平台目录: ${conflicts.join(', ')}`,
    conflictPlatforms: conflicts,
    expected: {},
    actual: { fileCount: conflicts.length, size: 0 },
  };
}

async function inspectStoreEntryIntegrity(
  stores: ReturnType<ReturnType<typeof getRegistry>['listStores']>,
  unknownIntegrityCommits: Set<string>,
  includeSharedConflicts: boolean,
  storePath: string
): Promise<IntegrityIssue['corruptedStores']> {
  const corrupted: IntegrityIssue['corruptedStores'] = [];
  const scannedCommits = new Set<string>();
  for (const entry of stores) {
    const identity = commitKey(entry.libName, entry.commit);
    if (unknownIntegrityCommits.has(identity)) continue;

    if (includeSharedConflicts && !scannedCommits.has(identity)) {
      scannedCommits.add(identity);
      const conflicts = await detectSharedPlatformConflict(
        path.join(storePath, entry.libName, entry.commit)
      );
      if (conflicts) corrupted.push(sharedConflictIssue(entry.libName, entry.commit, conflicts));
    }

    const integrityVersion = entry.integrityVersion ?? 1;
    if (classifyIntegrityVersion(entry.integrityVersion) !== 'current') continue;
    if (entry.fileCount != null && entry.nodeCount != null && entry.contentHash) {
      const expected = {
        size: entry.size,
        fileCount: entry.fileCount,
        nodeCount: entry.nodeCount,
        contentHash: entry.contentHash,
        integrityVersion,
      };
      logResultSafely(
        () =>
          debug(
            `[check-integrity] Store 内容校验调用: lib=${entry.libName}, commit=${entry.commit}, ` +
              `platform=${entry.platform}, integrityVersion=${integrityVersion}, module=store.fullVerify`
          ),
        `store-content-verification-call:${entry.libName}:${entry.commit}:${entry.platform}`
      );
      const verification = await store.fullVerifyAt(
        storePath,
        entry.libName,
        entry.commit,
        entry.platform,
        expected
      );
      logResultSafely(
        () =>
          debug(
            `[check-integrity] Store 内容校验返回: lib=${entry.libName}, commit=${entry.commit}, ` +
              `platform=${entry.platform}, valid=${verification.valid}, ` +
              `reason=${verification.reason ?? 'none'}`
          ),
        `store-content-verification:${entry.libName}:${entry.commit}:${entry.platform}`
      );
      if (!verification.valid) {
        corrupted.push({
          libName: entry.libName,
          commit: entry.commit,
          platform: entry.platform,
          reason: verification.reason || 'unknown',
          expected,
          actual: verification.actual ?? { fileCount: 0, size: 0 },
        });
      }
    } else {
      corrupted.push({
        libName: entry.libName,
        commit: entry.commit,
        platform: entry.platform,
        kind: 'missing_integrity_record',
        reason: 'incomplete integrity v2 record',
        expected: { size: entry.size },
        actual: { fileCount: 0, size: 0 },
      });
    }
  }
  return corrupted;
}

/** 检查项目、链接、引用、物理 Store 和可选内容完整性。 */
export async function inspectIntegrity(
  options: IntegrityInspectionOptions = {}
): Promise<IntegrityIssue> {
  const result = emptyIntegrityIssues();
  let registry: ReturnType<typeof getRegistry>;
  let storePath: string;
  try {
    registry = getRegistry();
    await registry.load();
    storePath = options.storePath ?? (await config.load({ migrate: false }))?.storePath ?? '';
    if (!storePath) return result;
  } catch (err) {
    logResultSafely(
      () => debug(`[check] Registry 加载失败，跳过完整性检查: ${(err as Error).message}`),
      'integrity-registry-load-failure'
    );
    if (options.throwOnRegistryError) throw err;
    return result;
  }

  const projects = registry.listProjects();
  const staleProjectHashes = new Set(await registry.findStaleProjects());
  const stores = registry.listStores();
  const unknownIntegrityCommits = getUnknownIntegrityCommitKeys(stores);
  for (const entry of stores) {
    if (!hasUnknownIntegrityVersion(entry)) continue;
    result.unknownIntegrityStores.push({
      libName: entry.libName,
      commit: entry.commit,
      platform: entry.platform,
      integrityVersion: entry.integrityVersion,
    });
    unknownIntegrityCommits.add(commitKey(entry.libName, entry.commit));
    notifyNoticeSafely(
      options.onNotice,
      `[check-integrity] 未知完整性版本: lib=${entry.libName}, commit=${entry.commit}, ` +
        `platform=${entry.platform}, integrityVersion=${entry.integrityVersion}, ` +
        'action=protect-entire-commit',
      `unknown-integrity:${entry.libName}:${entry.commit}:${entry.platform}`
    );
  }
  logResultSafely(
    () =>
      debug(
        `[check] 数据一致性检查开始: store=${storePath}, projects=${projects.length}, ` +
          `stores=${stores.length}, unknownIntegrityStores=${result.unknownIntegrityStores.length}, ` +
          `integrity=${options.verifyStoreIntegrity ?? false}, readOnly=true`
      ),
    'integrity-inspection-call'
  );

  for (const project of projects) {
    const projectHash = registry.hashPath(project.path);
    if (staleProjectHashes.has(projectHash)) {
      result.invalidProjects.push({ hash: projectHash, path: project.path });
      continue;
    }

    const inspectedContainers = new Set<string>();
    for (const dep of project.dependencies) {
      const linkPath = path.join(project.path, dep.linkedPath);
      const verifyPlatform = dep.platform ?? project.platforms?.[0];
      if (!verifyPlatform) continue;

      const libraryKey = registry.getLibraryKey(dep.libName, dep.commit);
      const library = registry.getLibrary(libraryKey);
      const hasGeneralStoreEntry = registry
        .getLibraryStoreKeys(dep.libName, dep.commit)
        .some((storeKey) => registry.getStore(storeKey)?.platform === GENERAL_PLATFORM);
      const isGeneral =
        library?.isGeneral === true ||
        library?.platforms.includes(GENERAL_PLATFORM) === true ||
        hasGeneralStoreEntry;
      const cachePlatform = isGeneral ? GENERAL_PLATFORM : verifyPlatform;
      const cacheExists = await store.existsAt(storePath, dep.libName, dep.commit, cachePlatform);
      if (!cacheExists) {
        result.missingLibraries.push({
          libName: dep.libName,
          commit: dep.commit,
          project: project.path,
        });
        logResultSafely(
          () =>
            debug(
              `[check] 本地依赖缓存缺失: project=${project.path}, lib=${dep.libName}, ` +
                `commit=${dep.commit}, platform=${cachePlatform}, link=${linkPath}`
            ),
          `missing-local-dependency:${projectHash}:${dep.libName}:${dep.commit}:${cachePlatform}`
        );
        continue;
      }

      try {
        const stat = await fs.lstat(linkPath);
        if (stat.isSymbolicLink()) {
          const actualTarget = await fs.readlink(linkPath);
          const resolvedTarget = path.resolve(path.dirname(linkPath), actualTarget);
          try {
            await fs.access(resolvedTarget);
          } catch (err) {
            if (isPathMissingError(err)) {
              result.danglingLinks.push({
                path: linkPath,
                projectHash,
                dep: {
                  libName: dep.libName,
                  commit: dep.commit,
                  platform: dep.platform,
                  linkedPath: dep.linkedPath,
                  ...(dep.scope ? { scope: dep.scope } : {}),
                },
              });
            } else {
              notifyNoticeSafely(
                options.onNotice,
                `[check] 链接目标状态无法确认，保留链接和引用: project=${projectHash}, ` +
                  `link=${linkPath}, target=${resolvedTarget}, ` +
                  `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
                  `message=${(err as Error).message}`,
                `link-target:${projectHash}:${linkPath}`
              );
            }
          }
        } else if (!isGeneral && stat.isDirectory() && !inspectedContainers.has(linkPath)) {
          inspectedContainers.add(linkPath);
          const shared = await inspectSharedDirectoryLinks({ projectPath: project.path, dependency: dep, storePath });
          for (const { name, missing } of shared) {
            if (missing) result.missingLibraries.push({
              libName: dep.libName, commit: dep.commit, project: project.path, sharedDirectory: name,
            });
          }
        }
      } catch (err) {
        if (!isPathMissingError(err)) {
          notifyNoticeSafely(
            options.onNotice,
            `[check] 项目链接状态无法确认，保留项目和引用: project=${projectHash}, ` +
              `link=${linkPath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
              `message=${(err as Error).message}`,
            `project-link:${projectHash}:${linkPath}`
          );
        }
      }
    }
  }

  try {
    const storeEntries = await fs.readdir(storePath);
    for (const libName of storeEntries) {
      const libPath = path.join(storePath, libName);
      const stat = await fs.stat(libPath);
      if (!stat.isDirectory()) continue;

      const commits = await fs.readdir(libPath);
      for (const commit of commits) {
        const commitPath = path.join(libPath, commit);
        const commitStat = await fs.stat(commitPath);
        if (!commitStat.isDirectory()) continue;

        const libKey = registry.getLibraryKey(libName, commit);
        const libInfo = registry.getLibrary(libKey);
        if (unknownIntegrityCommits.has(commitKey(libName, commit))) {
          notifyNoticeSafely(
            options.onNotice,
            `[check] Store 自动处理已停止: lib=${libName}, commit=${commit}, ` +
              'reason=unknown-integrity-version, action=protect-entire-commit',
            `protected-commit:${libName}:${commit}`
          );
          continue;
        }
        if (!libInfo) {
          const size = await getDirSizeRecursive(commitPath);
          result.orphanLibraries.push({ libName, commit, size, path: commitPath });
          continue;
        }
        const conflicts = await detectSharedPlatformConflict(commitPath);
        if (conflicts) result.corruptedStores.push(sharedConflictIssue(libName, commit, conflicts));
      }
    }
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== 'ENOENT') {
      logResultSafely(
        () => debug(`[check] 扫描 Store 目录失败: ${e.message}`),
        'store-directory-scan-failure'
      );
    }
  }

  // 失效引用：Store 登记指向已不存在的项目，或项目依赖已不再使用 Store 中该版本。
  // 依赖判定与 td cache prune 的项目引用核对共用 inspectProjectDependencyReference。
  const staleReferenceKeys = new Set<string>();
  const pushStaleReference = (libKey: string, projectHash: string, projectPath: string): void => {
    const key = `${libKey}\0${projectHash}`;
    if (staleReferenceKeys.has(key)) return;
    staleReferenceKeys.add(key);
    result.staleReferences.push({ libKey, projectHash, projectPath });
  };
  for (const entry of stores) {
    for (const projectHash of entry.usedBy ?? []) {
      if (registry.getProject(projectHash)) continue;
      pushStaleReference(registry.getLibraryKey(entry.libName, entry.commit), projectHash, '(项目已删除)');
    }
  }
  // LibraryInfo.referencedBy 已废弃，写命令前的历史迁移会把它合并进 usedBy 并清空；
  // 这里只为尚未迁移的旧 Registry（只读 check）报告其中的失效项目。
  for (const lib of registry.listLibraries()) {
    for (const projectHash of lib.referencedBy ?? []) {
      if (registry.getProject(projectHash)) continue;
      pushStaleReference(registry.getLibraryKey(lib.libName, lib.commit), projectHash, '(项目已删除)');
    }
  }
  for (const project of projects) {
    const projectHash = registry.hashPath(project.path);
    if (staleProjectHashes.has(projectHash)) continue;
    const keptLibraryKeys = new Set<string>();
    const invalid: Array<{ libName: string; commit: string; libKey: string }> = [];
    for (const dep of project.dependencies) {
      const libKey = registry.getLibraryKey(dep.libName, dep.commit);
      const inspection = await inspectProjectDependencyReference({
        projectPath: project.path,
        dependency: dep,
        storePath,
      });
      if (inspection.state === 'valid' || inspection.state === 'uncertain') {
        keptLibraryKeys.add(libKey);
      } else {
        invalid.push({ libName: dep.libName, commit: dep.commit, libKey });
      }
    }
    for (const item of invalid) {
      if (keptLibraryKeys.has(item.libKey)) continue;
      const referenced =
        registry
          .getLibraryStoreKeys(item.libName, item.commit)
          .some((storeKey) => registry.getStore(storeKey)?.usedBy?.includes(projectHash)) ||
        (registry.getLibrary(item.libKey)?.referencedBy ?? []).includes(projectHash);
      if (referenced) pushStaleReference(item.libKey, projectHash, project.path);
    }
  }

  if (options.verifyStoreIntegrity) {
    for (const entry of stores) {
      if (
        classifyIntegrityVersion(entry.integrityVersion) === 'legacy' &&
        !unknownIntegrityCommits.has(commitKey(entry.libName, entry.commit))
      ) {
        result.legacyIntegrityStores.push({
          libName: entry.libName,
          commit: entry.commit,
          platform: entry.platform,
        });
        logResultSafely(
          () =>
            debug(
              `[check-integrity] 历史记录识别: lib=${entry.libName}, commit=${entry.commit}, ` +
                `platform=${entry.platform}, integrityVersion=1, action=upgrade-on-use`
            ),
          `legacy-integrity-record:${entry.libName}:${entry.commit}:${entry.platform}`
        );
      }
    }
    result.corruptedStores.push(
      ...(await inspectStoreEntryIntegrity(stores, unknownIntegrityCommits, false, storePath))
    );
  }

  logResultSafely(
    () =>
      debug(
        `[check] 数据一致性检查完成: invalidProjects=${result.invalidProjects.length}, ` +
          `danglingLinks=${result.danglingLinks.length}, orphanLibraries=${result.orphanLibraries.length}, ` +
          `uncachedDependencies=${result.missingLibraries.length}, ` +
          `staleReferences=${result.staleReferences.length}, corruptedStores=${result.corruptedStores.length}, ` +
          `legacyIntegrityStores=${result.legacyIntegrityStores.length}, ` +
          `unknownIntegrityStores=${result.unknownIntegrityStores.length}`
      ),
    'integrity-inspection-complete'
  );
  return result;
}

/** 兼容 checkStoreIntegrity 所需的 Store 内容检查，不检查项目或引用。 */
export async function inspectCorruptedStores(
  options: Pick<IntegrityInspectionOptions, 'storePath' | 'throwOnRegistryError'> = {}
): Promise<IntegrityIssue['corruptedStores']> {
  let registry: ReturnType<typeof getRegistry>;
  try {
    registry = getRegistry();
    await registry.load();
  } catch (err) {
    logResultSafely(
      () =>
        debug(`[check-integrity] Store 检查 Registry 加载失败: ${(err as Error).message}`),
      'corrupted-store-registry-load-failure'
    );
    if (options.throwOnRegistryError) throw err;
    return [];
  }
  const stores = registry.listStores();
  if (stores.length === 0) return [];
  const unknownIntegrityCommits = getUnknownIntegrityCommitKeys(stores);
  let storePath = options.storePath;
  if (!storePath) {
    try {
      storePath = (await config.load({ migrate: false }))?.storePath;
    } catch (err) {
      logResultSafely(
        () => debug(`[check-integrity] Store 检查配置读取失败: ${(err as Error).message}`),
        'corrupted-store-config-load-failure'
      );
      if (options.throwOnRegistryError) throw err;
      return [];
    }
  }
  if (!storePath) return [];
  logResultSafely(
    () =>
      debug(
        `[check-integrity] Store 检查开始: store=${storePath}, entries=${stores.length}, ` +
          `protectedCommits=${unknownIntegrityCommits.size}`
      ),
    'corrupted-store-inspection-call'
  );
  const corrupted = await inspectStoreEntryIntegrity(
    stores,
    unknownIntegrityCommits,
    true,
    storePath
  );
  logResultSafely(
    () =>
      debug(
        `[check-integrity] Store 检查完成: entries=${stores.length}, corrupted=${corrupted.length}`
      ),
    'corrupted-store-inspection-complete'
  );
  return corrupted;
}
