import fs from 'fs/promises';
import path from 'path';
import { debug, error, warn } from '../utils/logger.js';
import { detectLocalCommit } from '../utils/git.js';
import { isPlatformDir, normalizePlatformValue } from './platform.js';
import type { StoreImportTargetKind } from './store-import-journal.js';
import {
  assertSameContent,
  pathExists,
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

/** 将下载或本地来源解释为平台目标、共享目标和可复用目标，不执行任何 Store 写入。 */
export class StoreImportPlanner {
  constructor(private readonly storePath: string) {}

  async plan(
    options: StoreMutationRequest,
    platforms: string[],
    allowExisting = false,
    includeShared = true
  ): Promise<PlannedStoreImport> {
    debug(
      `[store-import] 来源规划开始: lib=${options.libName}, commit=${options.commit}, ` +
      `source=${options.libDir}, platforms=${platforms.join(',') || 'general'}, ` +
      `allowExisting=${allowExisting}, includeShared=${includeShared}`
    );
    try {
      const result = await this.buildPlan(options, platforms, allowExisting, includeShared);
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
    includeShared: boolean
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
      if (await pathExists(target.targetPath)) {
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
