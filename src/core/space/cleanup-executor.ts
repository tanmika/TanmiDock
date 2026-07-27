import fs from 'fs/promises';
import path from 'path';
import type RegistryManager from '../registry.js';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from '../platform.js';
import { debug, error, info, warn } from '../../utils/logger.js';
import { CleanupJournal } from './cleanup-journal.js';
import { isPathInsideStore, measureDirectory, pathExists } from './meter.js';
import { createSpaceAmount } from './types.js';
import type {
  CleanupExecutionResult,
  CleanupExecutionOptions,
  CleanupGroupPlan,
  CleanupGroupResult,
  CleanupPlan,
  SpaceAmount,
} from './types.js';

function sumReleased(amounts: SpaceAmount[]): SpaceAmount {
  const bytes = amounts.reduce((sum, amount) => sum + amount.bytes, 0);
  const quality = amounts.some((amount) => amount.quality === 'partial')
    ? 'partial'
    : amounts.some((amount) => amount.quality !== 'exact')
      ? 'approximate'
      : 'exact';
  const basis = amounts.every((amount) => amount.basis === 'allocated') ? 'allocated' : 'logical';
  return createSpaceAmount(bytes, basis, quality);
}

async function removeEmptyLibraryDirectory(storePath: string, libName: string): Promise<void> {
  const libraryPath = path.join(storePath, libName);
  try {
    const remaining = await fs.readdir(libraryPath);
    if (remaining.length === 0) {
      await fs.rm(libraryPath, { recursive: true, force: true });
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      warn(
        `[space] 检查空库目录失败，已保留目录: path=${libraryPath}, error=${(err as Error).message}`
      );
    }
  }
}

async function removeEmptyCommitDirectory(
  storePath: string,
  libName: string,
  commit: string
): Promise<void> {
  const commitPath = path.join(storePath, libName, commit);
  try {
    const remaining = await fs.readdir(commitPath);
    if (remaining.length === 0) await fs.rm(commitPath, { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      warn(
        `[space] 检查空版本目录失败，已保留目录: path=${commitPath}, error=${(err as Error).message}`
      );
    }
  }
}

export class CleanupExecutor {
  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly options: { journalDir?: string } = {}
  ) {}

  private registryOnlyPhysicalPath(
    id: { libName: string; commit: string },
    platform?: string
  ): string {
    return platform
      ? path.join(
          this.storePath,
          id.libName,
          id.commit,
          platform === GENERAL_PLATFORM || platform === SHARED_PLATFORM
            ? SHARED_PLATFORM
            : platform
        )
      : path.join(this.storePath, id.libName, id.commit);
  }

  private async validateGroup(
    plan: CleanupPlan,
    group: CleanupGroupPlan,
    executionOptions?: CleanupExecutionOptions
  ): Promise<void> {
    if (path.resolve(plan.storePath) !== path.resolve(this.storePath)) {
      throw new Error(`清理计划的 Store 目录与当前配置不一致: ${plan.storePath}`);
    }
    if (group.targetPath && !isPathInsideStore(this.storePath, group.targetPath)) {
      throw new Error(`拒绝删除 Store 目录外的目标: ${group.targetPath}`);
    }
    if (group.expectedRelease.quality === 'partial') {
      throw new Error(
        `清理目标的计划测量未完成，拒绝删除: ${group.targetPath ?? `${group.id.libName}/${group.id.commit}`}: ${group.expectedRelease.reason ?? 'unknown'}`
      );
    }
    if (group.targetPath) {
      const currentMeasurement = await measureDirectory(group.targetPath, {
        preferredBasis: 'allocated',
        symlinkPolicy: 'preserve',
      });
      debug(
        `[space] 删除前目标复核: plan=${plan.id}, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${group.targetPath}, bytes=${currentMeasurement.bytes}, basis=${currentMeasurement.basis}, quality=${currentMeasurement.quality}, reason=${currentMeasurement.reason ?? 'none'}`
      );
      if (currentMeasurement.quality === 'partial') {
        throw new Error(
          `删除前空间测量未完成，已保留目标: ${group.targetPath}: ${currentMeasurement.reason ?? 'unknown'}`
        );
      }
      if (
        currentMeasurement.bytes !== group.expectedRelease.bytes ||
        currentMeasurement.basis !== group.expectedRelease.basis ||
        currentMeasurement.quality !== group.expectedRelease.quality
      ) {
        throw new Error(
          `清理目标在计划后发生变化，已保留目标: ${group.targetPath}: ` +
          `plannedBytes=${group.expectedRelease.bytes}, currentBytes=${currentMeasurement.bytes}, ` +
          `plannedBasis=${group.expectedRelease.basis}, currentBasis=${currentMeasurement.basis}, ` +
          `plannedQuality=${group.expectedRelease.quality}, currentQuality=${currentMeasurement.quality}`
        );
      }
    } else if (group.deleteKind === 'registry-only') {
      const physicalTarget = this.registryOnlyPhysicalPath(group.id, group.platform);
      const exists = await pathExists(physicalTarget);
      debug(
        `[space] Registry-only 目标复核: plan=${plan.id}, lib=${group.id.libName}, ` +
        `commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${physicalTarget}, exists=${exists}`
      );
      if (exists) {
        throw new Error(`Registry-only 目标重新出现，已保留登记: ${physicalTarget}`);
      }
    }
    if (group.requireUnreferenced) {
      const referenced = group.storeKeys.filter((key) => {
        const entry = this.registry.getStore(key);
        return entry && entry.usedBy.length > 0;
      });
      if (referenced.length > 0) {
        throw new Error(`目标重新产生项目引用: ${referenced.join(', ')}`);
      }
    }
    await executionOptions?.validateGroup?.(group);
  }

  private removeRegistryData(group: CleanupGroupPlan): CleanupGroupResult {
    const removedStoreKeys: string[] = [];
    for (const key of group.storeKeys) {
      if (this.registry.getStore(key)) {
        this.registry.removeStore(key);
        removedStoreKeys.push(key);
      }
    }
    let removedLibraryKey: string | undefined;
    if (group.libraryKey && this.registry.getLibrary(group.libraryKey)) {
      this.registry.removeLibrary(group.libraryKey);
      removedLibraryKey = group.libraryKey;
    }
    return {
      id: group.id,
      platform: group.platform,
      released: group.expectedRelease,
      removedStoreKeys,
      removedLibraryKey,
    };
  }

  async execute(
    plan: CleanupPlan,
    executionOptions?: CleanupExecutionOptions
  ): Promise<CleanupExecutionResult> {
    debug(
      `[space] 清理执行开始: plan=${plan.id}, reason=${plan.reason}, store=${plan.storePath}, groups=${plan.groups.length}, expected=${plan.expectedRelease.bytes}`
    );
    const journal = await CleanupJournal.create(plan, this.options.journalDir);
    const succeeded: CleanupGroupResult[] = [];
    const failed: CleanupExecutionResult['failed'] = [];

    for (let index = 0; index < plan.groups.length; index++) {
      const group = plan.groups[index];
      let filesRemoved = false;
      try {
        await this.validateGroup(plan, group, executionOptions);
        await journal.updateGroup(index, 'deleting');
        debug(
          `[space] 清理组状态: plan=${plan.id}, index=${index}, state=deleting, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, target=${group.targetPath ?? 'registry-only'}`
        );

        if (group.targetPath) {
          await fs.rm(group.targetPath, { recursive: true, force: true });
          filesRemoved = true;
          const stillExists = await pathExists(group.targetPath);
          debug(
            `[space] 文件删除返回: plan=${plan.id}, index=${index}, target=${group.targetPath}, existsAfterDelete=${stillExists}`
          );
          if (stillExists) {
            throw new Error(`删除后目标仍然存在: ${group.targetPath}`);
          }
        }
        filesRemoved = true;
        await journal.updateGroup(index, 'filesRemoved');

        const result = this.removeRegistryData(group);
        debug(
          `[space] 注册更新准备: plan=${plan.id}, index=${index}, removedStoreKeys=${result.removedStoreKeys.join(',') || 'none'}, removedLibraryKey=${result.removedLibraryKey ?? 'none'}`
        );
        await this.registry.save();
        debug(`[space] 注册保存完成: plan=${plan.id}, index=${index}, state=registrySaved`);
        await journal.updateGroup(index, 'registrySaved');
        await removeEmptyCommitDirectory(this.storePath, group.id.libName, group.id.commit);
        await removeEmptyLibraryDirectory(this.storePath, group.id.libName);
        succeeded.push(result);
        info(
          `[space] 清理组完成: plan=${plan.id}, lib=${group.id.libName}, commit=${group.id.commit.slice(0, 8)}, platform=${group.platform ?? 'all'}, released=${group.expectedRelease.bytes}`
        );
      } catch (err) {
        const message = (err as Error).message;
        error(
          `[space] 清理组失败: plan=${plan.id}, index=${index}, state=${filesRemoved ? 'filesRemoved' : 'deleting'}, lib=${group.id.libName}, commit=${group.id.commit}, platform=${group.platform ?? 'all'}, error=${message}`
        );
        if (filesRemoved) {
          // 文件已经删除，保留日志并停止，下一次由前向恢复补齐注册记录。
          throw err;
        }
        await journal.updateGroup(index, 'failed', message).catch(() => {});
        failed.push({
          id: group.id,
          platform: group.platform,
          state: 'deleting',
          message,
        });
      }
    }
    await journal.complete();
    const status = failed.length === 0 ? 'completed' : succeeded.length > 0 ? 'partial' : 'failed';
    const released = sumReleased(succeeded.map((result) => result.released));
    debug(
      `[space] 清理执行完成: plan=${plan.id}, status=${status}, succeeded=${succeeded.length}, failed=${failed.length}, released=${released.bytes}`
    );
    return { planId: plan.id, status, released, succeeded, failed };
  }

  async recoverPending(): Promise<number> {
    const journals = await CleanupJournal.listPending(this.options.journalDir);
    let recovered = 0;
    for (const journal of journals) {
      const data = journal.getData();
      if (path.resolve(data.storePath) !== path.resolve(this.storePath)) {
        warn(
          `[space] 跳过清理恢复: plan=${data.planId}, journalStore=${data.storePath}, currentStore=${this.storePath}`
        );
        continue;
      }
      debug(`[space] 清理恢复开始: plan=${data.planId}, groups=${data.groups.length}`);
      let canComplete = true;
      for (const group of data.groups) {
        if (group.targetPath && !isPathInsideStore(this.storePath, group.targetPath)) {
          error(`[space] 清理恢复目标越界: plan=${data.planId}, target=${group.targetPath}`);
          canComplete = false;
          break;
        }
        if (group.state === 'registrySaved' || group.state === 'failed') continue;
        const verificationPath =
          group.targetPath ?? this.registryOnlyPhysicalPath(group.id, group.platform);
        const targetStillExists = await pathExists(verificationPath);
        if (targetStillExists) {
          await journal.updateGroup(group.index, 'failed', '恢复时目标目录仍存在，保留注册记录');
          warn(
            `[space] 清理恢复保留目标: plan=${data.planId}, target=${verificationPath}, state=${group.state}`
          );
          continue;
        }
        for (const key of group.storeKeys) this.registry.removeStore(key);
        if (group.libraryKey) this.registry.removeLibrary(group.libraryKey);
        await this.registry.save();
        await journal.updateGroup(group.index, 'registrySaved');
        recovered++;
        info(
          `[space] 清理恢复完成组: plan=${data.planId}, lib=${group.id.libName}, commit=${group.id.commit.slice(0, 8)}, platform=${group.platform ?? 'all'}`
        );
      }
      if (canComplete) await journal.complete();
    }
    return recovered;
  }
}
