import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import {
  copyDirWithProgress,
  getDirSize,
  getDirectoryIntegrity,
  verifyCopiedDirectory,
} from '../utils/fs-utils.js';
import { debug, error } from '../utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../types/index.js';
import { normalizeRepositoryUrl } from './repository-url.js';
import type { AbsorbProgressOptions } from './store.js';
import {
  GENERAL_PLATFORM,
  SHARED_PLATFORM,
} from './platform.js';
import type RegistryManager from './registry.js';
import {
  StoreImportJournal,
  type StoreImportJournalData,
  type StoreImportJournalInspection,
  type StoreImportJournalTarget,
  type StoreImportTargetIntegrity,
} from './store-import-journal.js';
import type { PlannedStoreImportTarget } from './store-import-planner.js';
import {
  assertJournalEntriesMatchDisk,
  assertRecoveryIntegrityVersion,
  assertSafeWritablePath,
  inspectStorePath,
  pathExists,
  pathsEqual,
  removeEmptyAncestors,
  resolvePhysicalStoreRoot,
  storeEntryMatchesDisk,
  storeImportContentsEqual,
  type PhysicalStoreRoot,
  type StoreMutationRequest,
} from './store-mutation-support.js';

export interface StoreImportExecutionOptions extends StoreMutationRequest, AbsorbProgressOptions {
  branch?: string;
  url?: string;
  sourceKind: 'download' | 'local';
}

export interface OrdinaryStoreImportRequest {
  options: StoreImportExecutionOptions;
  targets: PlannedStoreImportTarget[];
  registryPlatforms: string[];
  removeStoreKeys?: string[];
}

export type OrdinaryStoreImportRecoveryInspection = StoreImportJournalInspection;

interface OrdinaryStoreImportOperationOptions {
  journalDir?: string;
}

/** 普通 Store 导入采用前向恢复：内容一旦提升并验证完成，恢复流程继续补充 Registry。 */
export class OrdinaryStoreImportOperation {
  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly operationOptions: OrdinaryStoreImportOperationOptions = {}
  ) {}

  async execute(request: OrdinaryStoreImportRequest): Promise<StoreImportJournalTarget[]> {
    const { options, targets, registryPlatforms } = request;
    const removeStoreKeys = request.removeStoreKeys ?? [];
    const id = crypto.randomBytes(8).toString('hex');
    // 新事务在生成日志快照前清理地址，登记与恢复均使用同一份记录。
    const url = normalizeRepositoryUrl(options.url ?? '', `store-import:${id}:${options.libName}@${options.commit}`);
    const baseDir = path.join(this.storePath, options.libName, options.commit);
    const stagingRoot = path.join(baseDir, `.tanmi-dock-import-${id}`);
    const journalTargets: StoreImportJournalTarget[] = targets.map((target, index) => ({
      ...target,
      stagingPath: path.join(stagingRoot, `${index}-${path.basename(target.targetPath)}`),
      state: 'planned',
    }));
    const journal = await StoreImportJournal.create(
      {
        id,
        libName: options.libName,
        commit: options.commit,
        branch: options.branch ?? '',
        url,
        sourceKind: options.sourceKind,
        sourcePath: path.resolve(options.libDir),
        storePath: path.resolve(this.storePath),
        stagingRoot,
        registryPlatforms: [...new Set(registryPlatforms)],
        removeStoreKeys: [...new Set(removeStoreKeys)],
        targets: journalTargets,
      },
      this.operationOptions.journalDir
    );
    await this.assertJournalLayout(journal.getData());
    debug(
      `[store-import] 导入开始: transaction=${id}, lib=${options.libName}, ` +
      `commit=${options.commit}, sourceKind=${options.sourceKind}, source=${options.libDir}, ` +
      `staging=${stagingRoot}, targets=${targets.length}`
    );

    let completedBytes = 0;
    try {
      await journal.updatePhase('staging');
      await fs.mkdir(stagingRoot, { recursive: true });
      for (let index = 0; index < journalTargets.length; index++) {
        const target = journalTargets[index];
        const integrity = await this.stageTarget(target, options, completedBytes);
        completedBytes += integrity.size;
        await journal.updateTarget(index, 'staged', integrity);
        debug(
          `[store-import] 暂存验证完成: transaction=${id}, target=${target.targetPath}, ` +
          `staging=${target.stagingPath}, kind=${target.kind}, platform=${target.platform ?? 'none'}, ` +
          `size=${integrity.size}, hash=${integrity.contentHash}`
        );
      }
      await journal.updatePhase('staged');
    } catch (err) {
      await this.abandonUnpromoted(journal).catch((cleanupErr) => {
        error(
          `[store-import] 暂存失败且清理未完成: transaction=${id}, staging=${stagingRoot}, ` +
          `message=${(cleanupErr as Error).message}`
        );
      });
      error(
        `[store-import] 暂存失败: transaction=${id}, lib=${options.libName}, ` +
        `commit=${options.commit}, source=${options.libDir}, message=${(err as Error).message}`
      );
      throw err;
    }

    let executionStage = 'promote';
    try {
      await this.promote(journal);
      executionStage = 'verify-promoted-targets';
      const promotedTargets = journal.getData();
      await this.verifyPromotedTargets(promotedTargets);
      executionStage = 'build-registry-entries';
      const entries = await this.buildEntriesFromJournal(promotedTargets);
      executionStage = 'record-promoted';
      await journal.markPromoted(entries);
      executionStage = 'save-registry';
      const library = this.registry.previewLibraryFromStores(
        {
          libName: options.libName,
          commit: options.commit,
          branch: options.branch ?? '',
          url,
        },
        entries,
        removeStoreKeys
      );
      await this.registry.mergeImportedStoresAtomically(
        entries,
        library ? [library] : [],
        removeStoreKeys
      );
      debug(
        `[store-import] Registry 保存返回: transaction=${id}, entries=${entries.length}, ` +
        `removed=${removeStoreKeys.join(',') || 'none'}, result=success`
      );
      executionStage = 'verify-registry';
      await this.assertRegistryMatchesDisk(journal.getData(), entries, library);
      executionStage = 'record-registry-saved';
      await journal.updatePhase('registry-saved');
      executionStage = 'finish-journal';
      await this.finishJournal(journal);
      debug(
        `[store-import] 导入完成: transaction=${id}, lib=${options.libName}, ` +
        `commit=${options.commit}, targets=${targets.length}, entries=${entries.length}, ` +
        `output=${baseDir}`
      );
      return journalTargets.map((target) => ({ ...target, state: 'promoted' }));
    } catch (err) {
      const data = journal.getData();
      error(
        `[store-import] 导入执行失败: transaction=${id}, stage=${executionStage}, ` +
        `journalPhase=${data.phase}, lib=${options.libName}, commit=${options.commit}, ` +
        `sourceKind=${options.sourceKind}, source=${options.libDir}, ` +
        `message=${(err as Error).message}, preserved=content-registry-and-journal`
      );
      throw err;
    }
  }

  async inspectPending(): Promise<OrdinaryStoreImportRecoveryInspection> {
    return StoreImportJournal.inspectPending(this.operationOptions.journalDir);
  }

  async validatePending(inspection: OrdinaryStoreImportRecoveryInspection): Promise<void> {
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 导入日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) await this.validateRecoveryJournal(journal);
  }

  async recoverPending(inspection: OrdinaryStoreImportRecoveryInspection): Promise<number> {
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 导入日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }

    let recovered = 0;
    for (const journal of inspection.journals) {
      await this.validateRecoveryJournal(journal);
      const data = journal.getData();
      const recordedRoot = await resolvePhysicalStoreRoot(data.storePath);
      debug(
        `[store-import] 恢复开始: transaction=${data.id}, phase=${data.phase}, ` +
        `lib=${data.libName}, commit=${data.commit}, source=${data.sourcePath}, ` +
        `store=${recordedRoot.logicalPath}, physicalStore=${recordedRoot.physicalPath}, ` +
        `staging=${data.stagingRoot}`
      );

      if (data.phase === 'prepared' || data.phase === 'staging') {
        await this.abandonUnpromoted(journal);
        recovered++;
        continue;
      }
      if (data.phase === 'staged' || data.phase === 'promoting') {
        await this.promote(journal);
      }

      let promotedData = journal.getData();
      await this.verifyPromotedTargets(promotedData);
      const entries = await this.buildEntriesFromJournal(promotedData);
      if (promotedData.phase === 'promoting') {
        await journal.markPromoted(entries);
        promotedData = journal.getData();
      } else {
        assertJournalEntriesMatchDisk(promotedData, entries);
      }
      if (promotedData.phase === 'promoted') {
        const library = this.registry.previewLibraryFromStores(
          {
            libName: promotedData.libName,
            commit: promotedData.commit,
            branch: promotedData.branch,
            url: promotedData.url,
          },
          entries,
          promotedData.removeStoreKeys,
          'restore'
        );
        await this.registry.mergeImportedStoresAtomically(
          entries,
          library ? [library] : [],
          promotedData.removeStoreKeys,
          'restore'
        );
        debug(
          `[store-import] 恢复 Registry 保存返回: transaction=${promotedData.id}, ` +
          `entries=${entries.length}, result=success`
        );
        await this.assertRegistryMatchesDisk(promotedData, entries, library);
        await journal.updatePhase('registry-saved');
      } else {
        await this.assertRegistryMatchesDisk(
          promotedData,
          entries,
          this.registry.previewLibraryFromStores(
            {
              libName: promotedData.libName,
              commit: promotedData.commit,
              branch: promotedData.branch,
              url: promotedData.url,
            },
            entries,
            promotedData.removeStoreKeys,
            'restore'
          )
        );
      }
      await this.finishJournal(journal);
      recovered++;
    }
    return recovered;
  }

  private async validateRecoveryJournal(journal: StoreImportJournal): Promise<void> {
    const data = journal.getData();
    const [recordedRoot, currentRoot] = await Promise.all([
      resolvePhysicalStoreRoot(data.storePath),
      resolvePhysicalStoreRoot(this.storePath),
    ]);
    if (!pathsEqual(recordedRoot.physicalPath, currentRoot.physicalPath)) {
      error(
        `[store-import] 恢复目标验证失败: transaction=${data.id}, ` +
          `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
      );
      throw new Error(
        `Store 导入日志目标不一致: transaction=${data.id}, ` +
          `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
      );
    }
    await this.assertJournalLayout(data, recordedRoot);
    assertRecoveryIntegrityVersion(
      this.registry,
      data.libName,
      data.commit,
      data.id,
      'store-import'
    );
    if (data.phase !== 'promoted' && data.phase !== 'registry-saved') return;
    await this.verifyPromotedTargets(data);
    const entries = await this.buildEntriesFromJournal(data);
    assertJournalEntriesMatchDisk(data, entries);
    if (data.phase === 'registry-saved') {
      await this.assertRegistryMatchesDisk(
        data,
        entries,
        this.registry.previewLibraryFromStores(
          {
            libName: data.libName,
            commit: data.commit,
            branch: data.branch,
            url: data.url,
          },
          entries,
          data.removeStoreKeys,
          'restore'
        )
      );
    }
  }

  private async stageTarget(
    target: StoreImportJournalTarget,
    options: StoreImportExecutionOptions,
    completedBytes: number
  ): Promise<StoreImportTargetIntegrity> {
    const root = await resolvePhysicalStoreRoot(this.storePath);
    await assertSafeWritablePath(root, target.stagingPath, false, 'stage-target');
    await fs.mkdir(path.dirname(target.stagingPath), { recursive: true });
    await assertSafeWritablePath(root, target.stagingPath, false, 'stage-target-created');
    let copied = true;
    if (options.sourceKind === 'download') {
      try {
        await fs.rename(target.sourcePath, target.stagingPath);
        copied = false;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      }
    }

    if (copied) {
      const sourceStat = await fs.lstat(target.sourcePath);
      if (sourceStat.isDirectory()) {
        const total = await getDirSize(target.sourcePath);
        await copyDirWithProgress(
          target.sourcePath,
          target.stagingPath,
          total,
          (copiedBytes) => options.onProgress?.(
            completedBytes + copiedBytes,
            options.totalSize ?? total,
            target.platform ?? path.basename(target.targetPath)
          ),
          { preserveSymlinks: true }
        );
        const verification = await verifyCopiedDirectory(target.sourcePath, target.stagingPath, {
          preserveSymlinks: true,
        });
        if (!verification.valid) {
          throw new Error(`Store 暂存验证失败: ${verification.error ?? target.stagingPath}`);
        }
      } else if (sourceStat.isSymbolicLink()) {
        await fs.symlink(await fs.readlink(target.sourcePath), target.stagingPath);
      } else if (sourceStat.isFile()) {
        await fs.copyFile(target.sourcePath, target.stagingPath);
      } else {
        throw new Error(`Store 导入不支持的文件类型: ${target.sourcePath}`);
      }
    }

    const integrity = await inspectStorePath(target.stagingPath);
    if (copied) {
      const sourceIntegrity = await inspectStorePath(target.sourcePath);
      if (!storeImportContentsEqual(sourceIntegrity, integrity)) {
        throw new Error(`Store 暂存内容与来源不一致: ${target.sourcePath}`);
      }
    }
    options.onProgress?.(
      completedBytes + integrity.size,
      options.totalSize ?? completedBytes + integrity.size,
      target.platform ?? path.basename(target.targetPath)
    );
    return integrity;
  }

  private async promote(journal: StoreImportJournal): Promise<void> {
    const beforePromotion = journal.getData();
    await this.assertJournalLayout(beforePromotion);
    if (beforePromotion.phase === 'staged') {
      await journal.updatePhase('promoting');
    } else if (beforePromotion.phase !== 'promoting') {
      throw new Error(
        `Store 导入当前阶段不允许提升: transaction=${beforePromotion.id}, ` +
        `phase=${beforePromotion.phase}`
      );
    }
    const initial = journal.getData();
    for (let index = 0; index < initial.targets.length; index++) {
      const current = journal.getData().targets[index];
      if (!current.integrity) {
        throw new Error(`Store 导入目标缺少完整性记录: ${current.stagingPath}`);
      }
      if (current.state === 'promoted') {
        await this.assertPromotedTargetIntegrity(initial.id, current);
        continue;
      }
      if (await pathExists(current.targetPath)) {
        const existingIntegrity = await inspectStorePath(current.targetPath);
        if (!storeImportContentsEqual(existingIntegrity, current.integrity)) {
          throw new Error(`Store 导入恢复发现目标冲突: ${current.targetPath}`);
        }
        if (current.state === 'staged') await journal.updateTarget(index, 'promoting');
        await fs.rm(current.stagingPath, { recursive: true, force: true });
        await journal.updateTarget(index, 'promoted');
        debug(
          `[store-import] 已存在目标验证完成: transaction=${initial.id}, ` +
          `target=${current.targetPath}, state=promoted, hash=${existingIntegrity.contentHash}`
        );
        continue;
      }
      if (!(await pathExists(current.stagingPath))) {
        throw new Error(`Store 暂存与最终目标均不存在: ${current.stagingPath}`);
      }
      const stagedIntegrity = await inspectStorePath(current.stagingPath);
      if (!storeImportContentsEqual(stagedIntegrity, current.integrity)) {
        throw new Error(`Store 暂存内容在提升前发生变化: ${current.stagingPath}`);
      }
      if (current.state === 'staged') await journal.updateTarget(index, 'promoting');
      await fs.mkdir(path.dirname(current.targetPath), { recursive: true });
      await this.assertJournalLayout(journal.getData());
      await fs.rename(current.stagingPath, current.targetPath);
      const promotedIntegrity = await inspectStorePath(current.targetPath);
      if (!storeImportContentsEqual(promotedIntegrity, current.integrity)) {
        throw new Error(`Store 最终内容验证失败: ${current.targetPath}`);
      }
      await journal.updateTarget(index, 'promoted');
      debug(
        `[store-import] 目标提升完成: transaction=${initial.id}, lib=${initial.libName}, ` +
        `commit=${initial.commit}, kind=${current.kind}, platform=${current.platform ?? 'none'}, ` +
        `target=${current.targetPath}, state=promoted`
      );
    }
  }

  private async assertPromotedTargetIntegrity(
    transactionId: string,
    target: StoreImportJournalTarget
  ): Promise<void> {
    if (!target.integrity) throw new Error(`Store 导入目标缺少完整性记录: ${target.targetPath}`);
    let actual: StoreImportTargetIntegrity;
    try {
      actual = await inspectStorePath(target.targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        error(
          `[store-import] 已提升目标复核失败: transaction=${transactionId}, ` +
          `target=${target.targetPath}, result=missing`
        );
        throw new Error(
          `Store 已提升目标不存在，保留恢复日志: transaction=${transactionId}, ` +
          `target=${target.targetPath}`
        );
      }
      throw err;
    }
    if (!storeImportContentsEqual(actual, target.integrity)) {
      error(
        `[store-import] 已提升目标复核失败: transaction=${transactionId}, ` +
        `target=${target.targetPath}, result=changed, recordedHash=${target.integrity.contentHash}, ` +
        `actualHash=${actual.contentHash}`
      );
      throw new Error(
        `Store 已提升目标内容发生变化，保留恢复日志: transaction=${transactionId}, ` +
        `target=${target.targetPath}`
      );
    }
    debug(
      `[store-import] 已提升目标复核完成: transaction=${transactionId}, target=${target.targetPath}, ` +
      `kind=${target.kind}, platform=${target.platform ?? 'none'}, size=${actual.size}, ` +
      `hash=${actual.contentHash}`
    );
  }

  private async verifyPromotedTargets(data: StoreImportJournalData): Promise<void> {
    if (data.targets.some((target) => target.state !== 'promoted')) {
      throw new Error(`Store 导入仍有未提升目标: transaction=${data.id}, phase=${data.phase}`);
    }
    for (const target of data.targets) await this.assertPromotedTargetIntegrity(data.id, target);
  }

  private async assertJournalLayout(
    data: StoreImportJournalData,
    root?: PhysicalStoreRoot
  ): Promise<void> {
    const storeRoot = root ?? (await resolvePhysicalStoreRoot(data.storePath));
    const commitRoot = path.join(data.storePath, data.libName, data.commit);
    await assertSafeWritablePath(storeRoot, commitRoot, true, 'commit-root');
    await assertSafeWritablePath(storeRoot, data.stagingRoot, true, 'staging-root');
    for (const target of data.targets) {
      await assertSafeWritablePath(storeRoot, target.stagingPath, false, 'staging-target-parent');
      await assertSafeWritablePath(
        storeRoot,
        target.targetPath,
        target.kind !== 'shared-entry',
        `final-target-${target.kind}`
      );
    }
    for (const platform of data.registryPlatforms) {
      const contentPath = platform === GENERAL_PLATFORM || platform === SHARED_PLATFORM
        ? path.join(commitRoot, SHARED_PLATFORM)
        : path.join(commitRoot, platform);
      await assertSafeWritablePath(storeRoot, contentPath, true, `registry-platform-${platform}`);
    }
  }

  private async assertRegistryMatchesDisk(
    data: StoreImportJournalData,
    entries: StoreEntry[],
    expectedLibrary: LibraryInfo | null
  ): Promise<void> {
    for (const entry of entries) {
      const key = this.registry.getStoreKey(entry.libName, entry.commit, entry.platform);
      const registered = this.registry.getStore(key);
      if (!registered || !storeEntryMatchesDisk(registered, entry)) {
        error(
          `[store-import] Registry 复核失败: transaction=${data.id}, key=${key}, ` +
          `registeredSize=${registered?.size ?? 'missing'}, actualSize=${entry.size}, ` +
          `registeredHash=${registered?.contentHash ?? 'missing'}, actualHash=${entry.contentHash ?? 'missing'}`
        );
        throw new Error(`Store 登记与磁盘不一致，保留恢复日志: transaction=${data.id}, key=${key}`);
      }
    }
    for (const key of data.removeStoreKeys) {
      if (this.registry.getStore(key)) {
        error(
          `[store-import] Registry 复核失败: transaction=${data.id}, key=${key}, ` +
          'result=stale-conversion-entry'
        );
        throw new Error(
          `Store 类型转换旧登记仍然存在，保留恢复日志: transaction=${data.id}, key=${key}`
        );
      }
    }
    if (expectedLibrary) {
      const key = this.registry.getLibraryKey(expectedLibrary.libName, expectedLibrary.commit);
      const registered = this.registry.getLibrary(key);
      const expectedPlatforms = [...expectedLibrary.platforms].sort();
      const registeredPlatforms = [...(registered?.platforms ?? [])].sort();
      if (
        !registered ||
        registered.size !== expectedLibrary.size ||
        registered.isGeneral !== expectedLibrary.isGeneral ||
        JSON.stringify(registeredPlatforms) !== JSON.stringify(expectedPlatforms)
      ) {
        error(
          `[store-import] 库登记复核失败: transaction=${data.id}, key=${key}, ` +
          `registeredPlatforms=${registeredPlatforms.join(',') || 'missing'}, ` +
          `expectedPlatforms=${expectedPlatforms.join(',')}, registeredSize=${registered?.size ?? 'missing'}, ` +
          `expectedSize=${expectedLibrary.size}`
        );
        throw new Error(`库登记与当前 Store 不一致，保留恢复日志: transaction=${data.id}, key=${key}`);
      }
    }
    debug(
      `[store-import] Registry 与磁盘复核完成: transaction=${data.id}, phase=${data.phase}, ` +
      `entries=${entries.length}, removed=${data.removeStoreKeys.join(',') || 'none'}`
    );
  }

  private async buildEntriesFromJournal(data: StoreImportJournalData): Promise<StoreEntry[]> {
    return this.buildStoreEntries(
      data.libName,
      data.commit,
      data.branch,
      data.url,
      data.registryPlatforms
    );
  }

  private async buildStoreEntries(
    libName: string,
    commit: string,
    branch: string,
    url: string,
    platforms: string[]
  ): Promise<StoreEntry[]> {
    const entries: StoreEntry[] = [];
    const now = new Date().toISOString();
    for (const platform of [...new Set(platforms)]) {
      const contentPath = platform === GENERAL_PLATFORM || platform === SHARED_PLATFORM
        ? path.join(this.storePath, libName, commit, SHARED_PLATFORM)
        : path.join(this.storePath, libName, commit, platform);
      if (!(await pathExists(contentPath))) continue;
      const integrity = await getDirectoryIntegrity(contentPath, 'exclude');
      entries.push({
        libName,
        commit,
        platform,
        branch,
        url,
        ...integrity,
        usedBy: [],
        unlinkedAt: Date.now(),
        createdAt: now,
        lastAccess: now,
      });
    }
    return entries;
  }

  private async abandonUnpromoted(journal: StoreImportJournal): Promise<void> {
    const data = journal.getData();
    await this.assertJournalLayout(data);
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    await removeEmptyAncestors(path.dirname(data.stagingRoot), data.storePath);
    debug(
      `[store-import] 未提升导入已清理: transaction=${data.id}, phase=${data.phase}, ` +
      `staging=${data.stagingRoot}, output=none`
    );
  }

  private async finishJournal(journal: StoreImportJournal): Promise<void> {
    const data = journal.getData();
    await this.assertJournalLayout(data);
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    debug(
      `[store-import] 恢复产物清理完成: transaction=${data.id}, phase=${data.phase}, ` +
      `staging=${data.stagingRoot}`
    );
  }
}
