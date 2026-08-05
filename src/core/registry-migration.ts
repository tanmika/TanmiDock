import fs from 'fs/promises';
import path from 'path';
import type RegistryManager from './registry.js';
import type { Registry, StoreEntry } from '../types/index.js';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from './platform.js';
import { getDirSize, isPathMissingError } from '../utils/fs-utils.js';
import { hasUnknownIntegrityVersion } from './store-integrity.js';
import * as logger from '../utils/logger.js';

export interface RegistryMigrationResult {
  referencesAdded: number;
  referenceFieldsCleared: number;
  sharedStoresAdded: number;
  changed: boolean;
}

function parseLibraryKey(key: string): { libName: string; commit: string } | null {
  const separator = key.lastIndexOf(':');
  if (separator === -1) return null;
  return { libName: key.slice(0, separator), commit: key.slice(separator + 1) };
}

function getCommitStores(registry: Registry, libName: string, commit: string): StoreEntry[] {
  return Object.values(registry.stores).filter(
    (entry) => entry.libName === libName && entry.commit === commit
  );
}

function unknownIntegrityStores(stores: StoreEntry[]): StoreEntry[] {
  return stores.filter(hasUnknownIntegrityVersion);
}

function migrateLegacyReferences(draft: Registry, result: RegistryMigrationResult): void {
  for (const [libraryKey, library] of Object.entries(draft.libraries)) {
    if (!library.referencedBy || library.referencedBy.length === 0) continue;
    const identity = parseLibraryKey(libraryKey);
    if (!identity) {
      logger.debug(
        `[registry-migration] 历史引用跳过: libraryKey=${libraryKey}, reason=invalid-library-key`
      );
      continue;
    }

    const stores = getCommitStores(draft, identity.libName, identity.commit);
    const unknown = unknownIntegrityStores(stores);
    logger.debug(
      `[registry-migration] 历史引用候选: lib=${identity.libName}, commit=${identity.commit}, ` +
        `legacyReferences=${library.referencedBy.length}, stores=${stores.length}`
    );
    if (unknown.length > 0) {
      logger.debug(
        `[registry-migration] 历史引用跳过: lib=${identity.libName}, commit=${identity.commit}, ` +
          `reason=unknown-integrity-version, entries=${unknown
            .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
            .join(',')}`
      );
      continue;
    }
    if (stores.length === 0) {
      logger.debug(
        `[registry-migration] 历史引用跳过: lib=${identity.libName}, commit=${identity.commit}, ` +
          'reason=store-registration-missing'
      );
      continue;
    }

    const validReferences = library.referencedBy.filter(
      (projectHash) => draft.projects[projectHash] !== undefined
    );
    for (const store of stores) {
      for (const projectHash of validReferences) {
        if (!store.usedBy.includes(projectHash)) {
          store.usedBy.push(projectHash);
          result.referencesAdded++;
        }
      }
      if (store.usedBy.length > 0) delete store.unlinkedAt;
    }
    library.referencedBy = [];
    result.referenceFieldsCleared++;
    result.changed = true;
    logger.debug(
      `[registry-migration] 历史引用完成: lib=${identity.libName}, commit=${identity.commit}, ` +
        `validReferences=${validReferences.length}, referencesAdded=${result.referencesAdded}, ` +
        `referenceFieldsCleared=${result.referenceFieldsCleared}`
    );
  }
}

async function migrateSharedStores(
  draft: Registry,
  storeRoot: string,
  result: RegistryMigrationResult
): Promise<void> {
  const candidates = new Map<string, StoreEntry>();
  for (const entry of Object.values(draft.stores)) {
    if (entry.platform === SHARED_PLATFORM || entry.platform === GENERAL_PLATFORM) continue;
    const commitKey = `${entry.libName}:${entry.commit}`;
    if (!candidates.has(commitKey)) candidates.set(commitKey, entry);
  }

  for (const [commitKey, metadata] of candidates) {
    const sharedKey = `${commitKey}:${SHARED_PLATFORM}`;
    if (draft.stores[sharedKey]) continue;
    const stores = getCommitStores(draft, metadata.libName, metadata.commit);
    const unknown = unknownIntegrityStores(stores);
    if (unknown.length > 0) {
      logger.debug(
        `[registry-migration] shared 登记跳过: lib=${metadata.libName}, commit=${metadata.commit}, ` +
          `reason=unknown-integrity-version, entries=${unknown
            .map((entry) => `${entry.platform}:v${entry.integrityVersion}`)
            .join(',')}`
      );
      continue;
    }

    const sharedPath = path.join(storeRoot, metadata.libName, metadata.commit, SHARED_PLATFORM);
    logger.debug(
      `[registry-migration] shared 登记候选: lib=${metadata.libName}, commit=${metadata.commit}, ` +
        `path=${sharedPath}`
    );
    try {
      const stat = await fs.stat(sharedPath);
      if (!stat.isDirectory()) {
        logger.debug(
          `[registry-migration] shared 登记跳过: lib=${metadata.libName}, ` +
            `commit=${metadata.commit}, reason=not-directory`
        );
        continue;
      }
      const entries = await fs.readdir(sharedPath);
      if (entries.length === 0) {
        logger.debug(
          `[registry-migration] shared 登记跳过: lib=${metadata.libName}, ` +
            `commit=${metadata.commit}, reason=empty-directory`
        );
        continue;
      }
      const size = await getDirSize(sharedPath);
      const now = new Date().toISOString();
      draft.stores[sharedKey] = {
        libName: metadata.libName,
        commit: metadata.commit,
        platform: SHARED_PLATFORM,
        branch: metadata.branch,
        url: metadata.url,
        size,
        usedBy: [],
        createdAt: metadata.createdAt ?? now,
        lastAccess: now,
      };
      result.sharedStoresAdded++;
      result.changed = true;
      logger.debug(
        `[registry-migration] shared 登记完成: lib=${metadata.libName}, commit=${metadata.commit}, ` +
          `path=${sharedPath}, size=${size}, sharedStoresAdded=${result.sharedStoresAdded}`
      );
    } catch (err) {
      if (isPathMissingError(err)) {
        logger.debug(
          `[registry-migration] shared 登记跳过: lib=${metadata.libName}, ` +
            `commit=${metadata.commit}, path=${sharedPath}, reason=directory-missing, ` +
            `code=${(err as NodeJS.ErrnoException).code ?? 'ENOENT'}`
        );
        continue;
      }
      logger.error(
        `[registry-migration] shared 登记失败: lib=${metadata.libName}, commit=${metadata.commit}, ` +
          `path=${sharedPath}, stage=scan-or-size, ` +
          `code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
          `message=${(err as Error).message}, output=registry-unchanged`
      );
      throw err;
    }
  }
}

/**
 * 在一个完整 Registry 草案中迁移历史引用并补充 _shared 登记。
 * 草案计算和原子保存全部成功后，RegistryManager 才采用迁移结果。
 */
export async function migrateLegacyRegistry(
  registry: RegistryManager,
  storeRoot: string
): Promise<RegistryMigrationResult> {
  const result: RegistryMigrationResult = {
    referencesAdded: 0,
    referenceFieldsCleared: 0,
    sharedStoresAdded: 0,
    changed: false,
  };
  logger.debug(
    `[registry-migration] Registry 历史迁移开始: storeRoot=${storeRoot}, ` +
      `projects=${registry.listProjects().length}, stores=${registry.listStores().length}`
  );

  try {
    await registry.mutateAtomically(async (draft) => {
      migrateLegacyReferences(draft, result);
      await migrateSharedStores(draft, storeRoot, result);
    });
  } catch (err) {
    logger.error(
      `[registry-migration] Registry 历史迁移失败: storeRoot=${storeRoot}, ` +
        `referencesAdded=${result.referencesAdded}, ` +
        `referenceFieldsCleared=${result.referenceFieldsCleared}, ` +
        `sharedStoresAdded=${result.sharedStoresAdded}, message=${(err as Error).message}, ` +
        'output=registry-unchanged'
    );
    throw err;
  }

  logger.debug(
    `[registry-migration] Registry 历史迁移完成: storeRoot=${storeRoot}, ` +
      `referencesAdded=${result.referencesAdded}, ` +
      `referenceFieldsCleared=${result.referenceFieldsCleared}, ` +
      `sharedStoresAdded=${result.sharedStoresAdded}, changed=${result.changed}`
  );
  return result;
}
