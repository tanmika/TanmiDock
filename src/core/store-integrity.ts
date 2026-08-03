import type RegistryManager from './registry.js';
import type { StoreEntry } from '../types/index.js';
import { CURRENT_INTEGRITY_VERSION } from '../utils/fs-utils.js';

export type IntegrityVersionState = 'legacy' | 'current' | 'unknown';

/** 完整性版本的唯一分类入口；缺失版本属于历史 v1。 */
export function classifyIntegrityVersion(
  integrityVersion: number | undefined
): IntegrityVersionState {
  if (integrityVersion === undefined || integrityVersion === 1) return 'legacy';
  if (integrityVersion === CURRENT_INTEGRITY_VERSION) return 'current';
  return 'unknown';
}

/** 缺失版本属于历史 v1；其余非当前版本必须交给理解该版本的客户端处理。 */
export function hasUnknownIntegrityVersion<T extends Pick<StoreEntry, 'integrityVersion'>>(
  entry: T
): entry is T & { integrityVersion: number } {
  return classifyIntegrityVersion(entry.integrityVersion) === 'unknown';
}

/** _shared 由同一库版本的多个平台共同使用，因此未知版本必须按整个 commit 识别。 */
export function findUnknownIntegrityStores(
  registry: Pick<RegistryManager, 'getLibraryStoreKeys' | 'getStore'>,
  libName: string,
  commit: string
): StoreEntry[] {
  return registry
    .getLibraryStoreKeys(libName, commit)
    .map((key) => registry.getStore(key))
    .filter((entry): entry is StoreEntry => entry !== undefined && hasUnknownIntegrityVersion(entry));
}

export function getUnknownIntegrityCommitKeys(
  entries: Array<Pick<StoreEntry, 'libName' | 'commit' | 'integrityVersion'>>
): Set<string> {
  return new Set(
    entries
      .filter(hasUnknownIntegrityVersion)
      .map((entry) => JSON.stringify([entry.libName, entry.commit]))
  );
}
