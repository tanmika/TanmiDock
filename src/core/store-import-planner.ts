import fs from 'fs/promises';
import path from 'path';
import { debug, error, warn } from '../utils/logger.js';
import { detectLocalCommit } from '../utils/git.js';
import { isPlatformDir, normalizePlatformValue } from './platform.js';
import type { StoreImportTargetKind } from './store-import-journal.js';
import {
  assertRepositoryMetadataIdentity,
  assertRepositoryMetadataCommit,
  assertSameContent,
  pathExists,
  STORE_REPOSITORY_METADATA_ENTRY,
  type StoreMutationRequest,
} from './store-mutation-support.js';

export interface PlannedStoreImportTarget {
  kind: StoreImportTargetKind;
  platform?: string;
  sourcePath: string;
  targetPath: string;
}

export interface PlannedStoreImport {
  targets: PlannedStoreImportTarget[];
  skippedTargets: PlannedStoreImportTarget[];
}

export type RootRepositoryMetadataMode = 'import' | 'preserve' | 'replace';

/** 将下载或本地来源解释为平台目标、共享目标和可复用目标，不执行任何 Store 写入。 */
export class StoreImportPlanner {
  constructor(private readonly storePath: string) {}

  async plan(
    options: StoreMutationRequest,
    platforms: string[],
    allowExisting = false,
    includeShared = true,
    rootRepositoryMetadataMode: RootRepositoryMetadataMode = 'import'
  ): Promise<PlannedStoreImport> {
    debug(
      `[store-import] 来源规划开始: lib=${options.libName}, commit=${options.commit}, ` +
      `source=${options.libDir}, platforms=${platforms.join(',') || 'general'}, ` +
      `allowExisting=${allowExisting}, includeShared=${includeShared}, ` +
      `rootRepositoryMetadataMode=${rootRepositoryMetadataMode}`
    );
    try {
      const result = await this.buildPlan(
        options,
        platforms,
        allowExisting,
        includeShared,
        rootRepositoryMetadataMode
      );
      debug(
        `[store-import] 来源规划完成: lib=${options.libName}, commit=${options.commit}, ` +
        `targets=${result.targets.length}, skipped=${result.skippedTargets.length}, ` +
        `output=${result.targets.map((target) => target.platform ?? target.kind).join(',') || 'none'}`
      );
      return result;
    } catch (err) {
      error(
        `[store-import] 来源规划失败: lib=${options.libName}, commit=${options.commit}, ` +
        `source=${options.libDir}, platforms=${platforms.join(',') || 'general'}, ` +
        `message=${(err as Error).message}`
      );
      throw err;
    }
  }

  private async buildPlan(
    options: StoreMutationRequest,
    platforms: string[],
    allowExisting: boolean,
    includeShared: boolean,
    rootRepositoryMetadataMode: RootRepositoryMetadataMode
  ): Promise<PlannedStoreImport> {
    const baseDir = path.join(this.storePath, options.libName, options.commit);
    const sharedDir = path.join(baseDir, '_shared');
    const targets: PlannedStoreImportTarget[] = [];
    const skippedTargets: PlannedStoreImportTarget[] = [];
    const entries = await fs.readdir(options.libDir, { withFileTypes: true });

    for (const entry of entries) {
      const sourcePath = path.join(options.libDir, entry.name);
      if (entry.isDirectory() && isPlatformDir(entry.name)) {
        const platform = normalizePlatformValue(entry.name);
        if (platforms.includes(platform)) {
          targets.push({
            kind: 'platform',
            platform,
            sourcePath,
            targetPath: path.join(baseDir, platform),
          });
        }
        continue;
      }

      if (!includeShared) continue;

      if (entry.isDirectory() && entry.name === 'dependencies') {
        const dependencyEntries = await fs.readdir(sourcePath, { withFileTypes: true });
        for (const dependencyEntry of dependencyEntries) {
          const dependencySource = path.join(sourcePath, dependencyEntry.name);
          if (dependencyEntry.isDirectory()) {
            const nestedCommit = await detectLocalCommit(dependencySource);
            if (nestedCommit) continue;
            warn(
              `[store-import] 嵌套目录无法识别 commit，作为共享内容保留: ` +
              `parent=${options.libName}, nested=${dependencyEntry.name}, source=${dependencySource}`
            );
          }
          targets.push({
            kind: 'shared-entry',
            sourcePath: dependencySource,
            targetPath: path.join(sharedDir, 'dependencies', dependencyEntry.name),
          });
        }
        continue;
      }

      targets.push({
        kind: 'shared-entry',
        sourcePath,
        targetPath: path.join(sharedDir, entry.name),
      });
    }

    const newTargets: PlannedStoreImportTarget[] = [];
    for (const target of targets) {
      const isRootRepositoryMetadata =
        target.kind === 'shared-entry' &&
        path.resolve(target.sourcePath) ===
          path.resolve(options.libDir, STORE_REPOSITORY_METADATA_ENTRY) &&
        path.resolve(target.targetPath) ===
          path.resolve(sharedDir, STORE_REPOSITORY_METADATA_ENTRY);
      const targetExists = await pathExists(target.targetPath);
      if (isRootRepositoryMetadata) {
        const metadata = await assertRepositoryMetadataIdentity(
          options.libDir,
          sharedDir,
          options.commit
        );
        const sourceCommit = metadata.sourceCommit ?? await assertRepositoryMetadataCommit(
          options.libDir,
          options.commit,
          'source'
        );
        if (rootRepositoryMetadataMode === 'preserve') {
          skippedTargets.push(target);
          debug(
            `[store-import] 保留首次导入的 Git 元数据状态: lib=${options.libName}, ` +
            `commit=${options.commit}, source=${target.sourcePath}, target=${target.targetPath}, ` +
            `sourceCommit=${sourceCommit}, targetPresent=${metadata.targetPresent}, ` +
            `targetCommit=${metadata.targetCommit ?? 'missing'}, ` +
            'identity=verified-commit, action=preserve-initial-repository-metadata-state'
          );
          continue;
        }
        if (!targetExists) {
          debug(
            `[store-import] 新增 Git 元数据身份确认完成: lib=${options.libName}, ` +
            `commit=${options.commit}, source=${target.sourcePath}, target=${target.targetPath}, ` +
            `sourceCommit=${sourceCommit}, action=import-repository-metadata`
          );
        } else if (rootRepositoryMetadataMode === 'replace') {
          debug(
            `[store-import] 替换 Git 元数据来源身份确认完成: lib=${options.libName}, ` +
            `commit=${options.commit}, source=${target.sourcePath}, target=${target.targetPath}, ` +
            `sourceCommit=${sourceCommit}, action=replace-repository-metadata`
          );
        } else {
          skippedTargets.push(target);
          debug(
            `[store-import] 保留已有 Git 元数据: lib=${options.libName}, ` +
            `commit=${options.commit}, source=${target.sourcePath}, target=${target.targetPath}, ` +
            `sourceCommit=${sourceCommit}, targetCommit=${metadata.targetCommit ?? 'missing'}, ` +
            'identity=verified-commit, action=preserve-existing-repository-metadata'
          );
          continue;
        }
        newTargets.push(target);
        continue;
      }
      if (targetExists) {
        if (allowExisting) {
          newTargets.push(target);
          continue;
        }
        await assertSameContent(target.sourcePath, target.targetPath);
        skippedTargets.push(target);
        debug(
          `[store-import] 目标已存在且内容一致: lib=${options.libName}, ` +
          `commit=${options.commit}, kind=${target.kind}, platform=${target.platform ?? 'none'}, ` +
          `source=${target.sourcePath}, target=${target.targetPath}`
        );
      } else {
        newTargets.push(target);
      }
    }
    return { targets: newTargets, skippedTargets };
  }
}
