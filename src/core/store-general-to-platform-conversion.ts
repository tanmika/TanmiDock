import fs from 'fs/promises';
import path from 'path';
import { getDirectoryIntegrity } from '../utils/fs-utils.js';
import { debug, error, warn } from '../utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../types/index.js';
import { normalizeRepositoryMetadata } from './repository-url.js';
import { GENERAL_PLATFORM, SHARED_PLATFORM } from './platform.js';
import type RegistryManager from './registry.js';
import type { NestedAbsorbInfo } from './store.js';
import {
  StorePlatformLayoutConversionJournal,
  type StorePlatformLayoutConversionJournalData,
} from './store-platform-layout-conversion-journal.js';
import {
  StoreImportPlanner,
  type PlannedStoreImportTarget,
} from './store-import-planner.js';
import {
  assertEmptyDirectoryOrMissing,
  assertImportDestination,
  assertNoUnknownIntegrityVersions,
  assertRepositoryMetadataIdentity,
  assertRecoveryIntegrityVersion,
  assertSafeImportRequest,
  assertSafeWritablePath,
  copyStoreSourceWithVerification,
  mergeExcludedDirectory,
  directoryHasVisibleContent,
  directoryIntegrityMatches,
  layoutEntryMatchesCommittedReferences,
  pathExists,
  pathsEqual,
  replacementLibraryMatches,
  resolvePhysicalStoreRoot,
  sameStringMembers,
  type PhysicalStoreRoot,
} from './store-mutation-support.js';
import type {
  StoreImportOptions,
  StoreLayoutConversionResult,
} from './store-import.js';

interface StoreGeneralToPlatformConversionOptions {
  journalDir?: string;
}

interface StoreGeneralToPlatformConversionPlan {
  root: PhysicalStoreRoot;
  commitRoot: string;
  oldGeneralEntry: StoreEntry;
  oldGeneralIntegrity: Awaited<ReturnType<typeof getDirectoryIntegrity>>;
  oldLibrary: LibraryInfo | null;
  platformTargets: PlannedStoreImportTarget[];
  sharedTargets: PlannedStoreImportTarget[];
}

export type StoreGeneralToPlatformRecoveryInspection = Awaited<
  ReturnType<typeof StorePlatformLayoutConversionJournal.inspect>
>;

/** 管理 General 布局到具体平台布局的完整可恢复事务。 */
export class StoreGeneralToPlatformConversion {
  private readonly planner: StoreImportPlanner;

  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly options: StoreGeneralToPlatformConversionOptions = {}
  ) {
    this.planner = new StoreImportPlanner(storePath);
  }

  /** 在进入同库同提交串行队列前完成只读预检。 */
  async preflight(
    options: StoreImportOptions & { platforms: string[] },
    platforms: string[]
  ): Promise<void> {
    await this.plan(options, platforms, 'before-queue');
  }

  /** 在串行队列内重新规划并执行转换，返回供外层项目事务控制的完成与回滚回调。 */
  async execute(
    options: StoreImportOptions & { platforms: string[] },
    platforms: string[],
    migratedProjectHashes: string[],
    nestedLibraries: NestedAbsorbInfo[]
  ): Promise<StoreLayoutConversionResult> {
    const {
      root,
      commitRoot,
      oldGeneralEntry,
      oldGeneralIntegrity,
      oldLibrary,
      platformTargets,
      sharedTargets,
    } = await this.plan(options, platforms, 'after-queue');
    const journalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'platform-layout-conversions')
      : undefined;
    const targetPlatforms = [
      ...platformTargets.map((target) => target.platform!),
      ...(sharedTargets.length > 0 ? [SHARED_PLATFORM] : []),
    ];
    const journal = await StorePlatformLayoutConversionJournal.create(
      {
        libName: options.libName,
        commit: options.commit,
        storePath: this.storePath,
        sourcePath: options.libDir,
        oldGeneralEntry,
        oldGeneralIntegrity,
        oldLibrary,
        migratedProjectHashes: [...new Set(migratedProjectHashes)].sort(),
        targets: targetPlatforms.map((platform) => ({
          platform,
          stagingPath: '',
          targetPath: '',
          state: 'planned',
        })),
      },
      journalDir
    );
    const started = journal.getData();
    debug(
      `[store-platform-layout-conversion] 转换开始: transaction=${started.id}, ` +
        `lib=${options.libName}, commit=${options.commit}, source=${options.libDir}, ` +
        `platforms=${platforms.join(',')}, migratedProjects=${started.migratedProjectHashes.join(',') || 'none'}, ` +
        `state=${started.phase}`
    );

    try {
      await assertSafeWritablePath(root, started.stagingRoot, true, 'platform-layout-staging');
      await fs.mkdir(started.stagingRoot, { recursive: true });
      for (let index = 0; index < started.targets.length; index++) {
        const target = journal.getData().targets[index];
        await assertSafeWritablePath(
          root,
          target.stagingPath,
          false,
          `platform-layout-stage-${target.platform}`
        );
        if (target.platform === SHARED_PLATFORM) {
          await fs.mkdir(target.stagingPath, { recursive: true });
          for (const sharedTarget of sharedTargets) {
            const relative = path.relative(
              path.join(commitRoot, SHARED_PLATFORM),
              sharedTarget.targetPath
            );
            await copyStoreSourceWithVerification(
              sharedTarget.sourcePath,
              path.join(target.stagingPath, relative)
            );
          }
          if (options.excludeDeleteDirs?.length) {
            const previousRoot = await fs.realpath(started.oldSharedPath);
            for (const relativePath of [...new Set(options.excludeDeleteDirs)]) {
              const normalized = path.normalize(relativePath);
              if (!normalized || normalized === '.' || normalized === '..' || path.isAbsolute(normalized) || normalized.startsWith(`..${path.sep}`)) {
                throw new Error(`exclude_delete_dir 包含非法相对目录: lib=${options.libName}, directory=${relativePath}`);
              }
              await mergeExcludedDirectory(
                path.join(started.oldSharedPath, normalized),
                path.join(target.stagingPath, normalized),
                { previousRoot, storeRoot: root, registry: this.registry, transactionId: started.id }
              );
              debug(
                `[store-platform-layout-conversion] 保留排除目录: transaction=${started.id}, ` +
                  `direction=general-to-platform, directory=${relativePath}, ` +
                  `source=${path.join(started.oldSharedPath, normalized)}, target=${path.join(target.stagingPath, normalized)}`
              );
            }
          }
        } else {
          const source = platformTargets.find((item) => item.platform === target.platform);
          if (!source) throw new Error(`平台布局转换来源缺少平台: ${target.platform}`);
          await copyStoreSourceWithVerification(source.sourcePath, target.stagingPath);
        }
        const integrity = await getDirectoryIntegrity(target.stagingPath);
        const now = new Date().toISOString();
        const entry: StoreEntry = normalizeRepositoryMetadata({
          libName: options.libName,
          commit: options.commit,
          platform: target.platform,
          branch: options.branch ?? oldGeneralEntry.branch,
          url: options.url ?? oldGeneralEntry.url,
          ...integrity,
          usedBy: [],
          createdAt: oldGeneralEntry.createdAt,
          lastAccess: now,
        }, `store-platform-layout-conversion:${started.id}`);
        await journal.updateTarget(index, 'staged', entry);
        debug(
          `[store-platform-layout-conversion] 暂存验证完成: transaction=${started.id}, ` +
            `platform=${target.platform}, staging=${target.stagingPath}, size=${entry.size}, ` +
            `fileCount=${entry.fileCount}, nodeCount=${entry.nodeCount}, hash=${entry.contentHash}`
        );
      }
      await journal.updatePhase('staged');
      await journal.updatePhase('replacing');

      const oldActual = await getDirectoryIntegrity(started.oldSharedPath);
      if (!this.identityMatches(oldActual, started.oldGeneralIntegrity)) {
        throw new Error('Store 平台布局转换前 General 内容发生变化');
      }
      await assertSafeWritablePath(
        root,
        started.oldSharedBackupPath,
        false,
        'platform-layout-shared-backup'
      );
      await fs.rename(started.oldSharedPath, started.oldSharedBackupPath);
      await journal.markOldSharedBackedUp();
      debug(
        `[store-platform-layout-conversion] General 备份完成: transaction=${started.id}, ` +
          `source=${started.oldSharedPath}, backup=${started.oldSharedBackupPath}`
      );

      for (let index = 0; index < started.targets.length; index++) {
        const target = journal.getData().targets[index];
        if (await pathExists(target.targetPath)) {
          throw new Error(`Store 平台布局转换目标已存在: ${target.platform}`);
        }
        await fs.rename(target.stagingPath, target.targetPath);
        const actual = await getDirectoryIntegrity(target.targetPath);
        if (
          actual.contentHash !== target.entry!.contentHash ||
          actual.nodeCount !== target.entry!.nodeCount ||
          actual.fileCount !== target.entry!.fileCount
        ) throw new Error(`Store 平台布局转换提升验证失败: ${target.platform}`);
        await journal.updateTarget(index, 'promoted');
        debug(
          `[store-platform-layout-conversion] 新目标提升完成: transaction=${started.id}, ` +
            `platform=${target.platform}, target=${target.targetPath}, hash=${actual.contentHash}`
        );
      }
      await journal.updatePhase('promoted');
      const newEntries = journal.getData().targets.map((target) => target.entry!);
      const convertedLibrary = await this.registry.convertStoreLayoutToPlatformsAtomically(
        newEntries,
        oldGeneralEntry,
        started.migratedProjectHashes,
        (snapshot) => journal.setRegistrySnapshot(snapshot.entries, snapshot.library)
      );
      const recordedLibrary = journal.getData().newLibrary;
      if (!recordedLibrary || !replacementLibraryMatches(convertedLibrary, recordedLibrary)) {
        error(
          `[store-platform-layout-conversion] Registry 库快照不一致: transaction=${started.id}, ` +
            `expected=${JSON.stringify(recordedLibrary ?? null)}, ` +
            `actual=${JSON.stringify(convertedLibrary)}, action=keep-journal-and-stop`
        );
        throw new Error('Store 平台布局转换提交结果与日志库快照不一致');
      }
      await journal.updatePhase('registry-saved');
      debug(
        `[store-platform-layout-conversion] Registry 转换完成: transaction=${started.id}, ` +
          `platforms=${platforms.join(',')}, shared=${sharedTargets.length > 0}, ` +
          'state=registry-saved, action=await-project-transaction'
      );
      return {
        transactionId: started.id,
        direction: 'general-to-platform',
        libName: options.libName,
        commit: options.commit,
        sharedPath: path.join(commitRoot, SHARED_PLATFORM),
        added: true,
        nestedLibraries,
        finalize: () => this.finalize(journal),
        rollback: () => this.rollback(journal),
      };
    } catch (err) {
      error(
        `[store-platform-layout-conversion] 转换失败: transaction=${started.id}, ` +
          `lib=${options.libName}, commit=${options.commit}, phase=${journal.getData().phase}, ` +
          `message=${(err as Error).message}`
      );
      if (await this.committed(journal.getData())) {
        warn(
          `[store-platform-layout-conversion] Registry 已保存平台布局: transaction=${started.id}, ` +
            'action=keep-backup-for-project-transaction'
        );
      } else {
        await this.rollback(journal);
      }
      throw err;
    }
  }

  async inspectPending(): Promise<StoreGeneralToPlatformRecoveryInspection> {
    const journalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'platform-layout-conversions')
      : undefined;
    return StorePlatformLayoutConversionJournal.inspect(journalDir);
  }

  async validatePending(inspection: StoreGeneralToPlatformRecoveryInspection): Promise<void> {
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 平台布局转换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) await this.validateRecoveryJournal(journal);
  }

  /** 恢复该方向的全部有效日志；执行每项前会重新核验 Registry 与磁盘状态。 */
  async recoverPending(inspection: StoreGeneralToPlatformRecoveryInspection): Promise<number> {
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 平台布局转换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) {
      await this.validateRecoveryJournal(journal);
      const data = journal.getData();
      const committed = await this.committed(data);
      debug(
        `[store-platform-layout-conversion] 中断恢复开始: transaction=${data.id}, ` +
          `phase=${data.phase}, lib=${data.libName}, commit=${data.commit}, ` +
          `registry=${committed ? 'platform-v2' : 'general'}, ` +
          `action=${committed ? 'finalize' : 'restore-general'}`
      );
      if (committed) await this.finalize(journal);
      else await this.rollback(journal);
    }
    return inspection.journals.length;
  }

  private async validateRecoveryJournal(
    journal: StorePlatformLayoutConversionJournal
  ): Promise<void> {
    const data = journal.getData();
    const [recordedRoot, currentRoot] = await Promise.all([
      resolvePhysicalStoreRoot(data.storePath),
      resolvePhysicalStoreRoot(this.storePath),
    ]);
    if (!pathsEqual(recordedRoot.physicalPath, currentRoot.physicalPath)) {
      throw new Error(
        `Store 平台布局转换日志目标不一致: transaction=${data.id}, ` +
          `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
      );
    }
    assertRecoveryIntegrityVersion(
      this.registry,
      data.libName,
      data.commit,
      data.id,
      'store-platform-layout-conversion'
    );
    await this.assertRecoveryPaths(data, recordedRoot);
    if (await this.committed(data)) {
      await this.assertFinalizable(data);
    } else {
      await this.validateRollbackState(data);
    }
  }

  private async plan(
    options: StoreImportOptions & { platforms: string[] },
    platforms: string[],
    round: 'before-queue' | 'after-queue'
  ): Promise<StoreGeneralToPlatformConversionPlan> {
    debug(
      `[store-platform-layout-conversion] 预检开始: round=${round}, lib=${options.libName}, ` +
        `commit=${options.commit}, source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
        `platforms=${platforms.join(',')}`
    );
    try {
      return await this.buildPlan(options, platforms, round);
    } catch (err) {
      error(
        `[store-platform-layout-conversion] 预检失败: round=${round}, lib=${options.libName}, ` +
          `commit=${options.commit}, source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
          `platforms=${platforms.join(',')}, message=${(err as Error).message}, ` +
          'action=keep-store-registry-and-stop'
      );
      throw err;
    }
  }

  private async buildPlan(
    options: StoreImportOptions & { platforms: string[] },
    platforms: string[],
    round: 'before-queue' | 'after-queue'
  ): Promise<StoreGeneralToPlatformConversionPlan> {
    assertSafeImportRequest(this.storePath, options, platforms);
    await assertImportDestination(this.storePath, options, platforms, true);
    assertNoUnknownIntegrityVersions(this.registry, options.libName, options.commit);
    const root = await resolvePhysicalStoreRoot(this.storePath);
    const commitRoot = path.join(this.storePath, options.libName, options.commit);
    const entries = this.registry.getPersistedLibraryStores(options.libName, options.commit);
    const oldGeneralEntry = entries.find((entry) => entry.platform === GENERAL_PLATFORM);
    if (!oldGeneralEntry || entries.length !== 1) {
      throw new Error(
        `Store 平台布局转换要求现有单一 General 登记: ${options.libName}@${options.commit}`
      );
    }
    const oldSharedPath = path.join(commitRoot, SHARED_PLATFORM);
    if (!(await directoryHasVisibleContent(oldSharedPath))) {
      throw new Error('Store 平台布局转换旧 General 内容缺失或为空');
    }
    const oldGeneralIntegrity = await getDirectoryIntegrity(oldSharedPath);
    const wrappedSourceSharedPath = path.join(options.libDir, SHARED_PLATFORM);
    const sourceRepositoryRoot = (await pathExists(wrappedSourceSharedPath))
      ? wrappedSourceSharedPath
      : options.libDir;
    const repositoryMetadata = await assertRepositoryMetadataIdentity(
      sourceRepositoryRoot,
      oldSharedPath,
      options.commit
    );
    debug(
      `[store-platform-layout-conversion] Git 元数据身份确认完成: round=${round}, ` +
        `lib=${options.libName}, commit=${options.commit}, source=${sourceRepositoryRoot}, ` +
        `target=${oldSharedPath}, sourcePresent=${repositoryMetadata.sourcePresent}, ` +
        `targetPresent=${repositoryMetadata.targetPresent}, ` +
        `sourceCommit=${repositoryMetadata.sourceCommit ?? 'missing'}, ` +
        `targetCommit=${repositoryMetadata.targetCommit ?? 'missing'}, action=continue`
    );
    const physicalEntries = await fs.readdir(commitRoot, { withFileTypes: true });
    const unexpected = physicalEntries.filter((entry) => entry.name !== SHARED_PLATFORM);
    if (unexpected.length > 0) {
      throw new Error(
        `Store General 目录包含未登记内容，拒绝转换: ${unexpected
          .map((entry) => entry.name)
          .join(', ')}`
      );
    }

    const plan = await this.planner.plan(options, platforms, true, true, 'replace');
    const platformTargets = plan.targets.filter(
      (target) =>
        target.kind === 'platform' &&
        target.platform &&
        platforms.includes(target.platform)
    );
    const missingPlatforms = platforms.filter(
      (platform) => !platformTargets.some((target) => target.platform === platform)
    );
    if (missingPlatforms.length > 0) {
      throw new Error(`平台布局转换下载结果缺少平台: ${missingPlatforms.join(', ')}`);
    }
    let sharedTargets = plan.targets.filter((target) => target.kind === 'shared-entry');
    const wrappedShared = sharedTargets.find(
      (target) =>
        path.basename(target.sourcePath) === SHARED_PLATFORM &&
        path.basename(target.targetPath) === SHARED_PLATFORM
    );
    if (wrappedShared) {
      const flattened: PlannedStoreImportTarget[] = [];
      for (const entry of await fs.readdir(wrappedShared.sourcePath, { withFileTypes: true })) {
        flattened.push({
          kind: 'shared-entry',
          sourcePath: path.join(wrappedShared.sourcePath, entry.name),
          targetPath: path.join(commitRoot, SHARED_PLATFORM, entry.name),
        });
      }
      sharedTargets = [
        ...sharedTargets.filter((target) => target !== wrappedShared),
        ...flattened,
      ];
    }
    const oldLibrary = this.registry.getPersistedLibrary(options.libName, options.commit) ?? null;
    debug(
      `[store-platform-layout-conversion] 预检完成: round=${round}, lib=${options.libName}, ` +
        `commit=${options.commit}, source=${options.libDir}, platforms=${platforms.join(',')}, ` +
        `sharedEntries=${sharedTargets.length}, oldGeneral=${oldSharedPath}, ` +
        'output=ready'
    );
    return {
      root,
      commitRoot,
      oldGeneralEntry,
      oldGeneralIntegrity,
      oldLibrary,
      platformTargets,
      sharedTargets,
    };
  }

  private async assertRecoveryPaths(
    data: StorePlatformLayoutConversionJournalData,
    root: PhysicalStoreRoot
  ): Promise<void> {
    const commitRoot = path.join(data.storePath, data.libName, data.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'platform-layout-recovery-commit');
    await assertSafeWritablePath(root, data.stagingRoot, true, 'platform-layout-recovery-staging');
    await assertSafeWritablePath(root, data.oldSharedPath, true, 'platform-layout-recovery-shared');
    await assertSafeWritablePath(
      root,
      data.oldSharedBackupPath,
      false,
      'platform-layout-recovery-backup'
    );
    for (const target of data.targets) {
      await assertSafeWritablePath(
        root,
        target.targetPath,
        true,
        `platform-layout-recovery-target-${target.platform}`
      );
      await assertSafeWritablePath(
        root,
        target.stagingPath,
        false,
        `platform-layout-recovery-staged-${target.platform}`
      );
    }
  }

  private async committed(data: StorePlatformLayoutConversionJournalData): Promise<boolean> {
    const general = this.registry.getStore(
      this.registry.getStoreKey(data.libName, data.commit, GENERAL_PLATFORM)
    );
    const newEntries = data.targets
      .map((target) => target.entry)
      .filter((entry): entry is StoreEntry => entry !== undefined);
    const currentNew = newEntries.map((entry) =>
      this.registry.getStore(
        this.registry.getStoreKey(entry.libName, entry.commit, entry.platform)
      )
    );
    const currentKeys = this.registry.getLibraryStoreKeys(data.libName, data.commit);
    const oldKeys = [
      this.registry.getStoreKey(data.libName, data.commit, GENERAL_PLATFORM),
    ];
    const newKeys = newEntries.map((entry) =>
      this.registry.getStoreKey(entry.libName, entry.commit, entry.platform)
    );
    const currentIsCompleteOldSnapshot = sameStringMembers(currentKeys, oldKeys);
    const currentIsCompleteNewSnapshot = sameStringMembers(currentKeys, newKeys);
    const allNew = newEntries.length === data.targets.length &&
      currentNew.every(
        (entry, index) =>
          entry && layoutEntryMatchesCommittedReferences(this.registry, entry, newEntries[index])
      );
    const anyNew = currentNew.some((entry) => entry !== undefined);
    const currentLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const newLibraryMatches = data.newLibrary !== undefined && currentLibrary !== undefined &&
      replacementLibraryMatches(currentLibrary, data.newLibrary);
    const oldLibraryMatches = data.oldLibrary === null
      ? currentLibrary === undefined
      : currentLibrary !== undefined && replacementLibraryMatches(currentLibrary, data.oldLibrary);
    if (!general && allNew && currentIsCompleteNewSnapshot && newLibraryMatches) return true;
    if (
      general &&
      JSON.stringify(general) === JSON.stringify(data.oldGeneralEntry) &&
      !anyNew &&
      currentIsCompleteOldSnapshot &&
      oldLibraryMatches
    ) return false;
    error(
      `[store-platform-layout-conversion] Registry 状态无法判定: transaction=${data.id}, ` +
        `general=${general ? 'present' : 'missing'}, newEntries=${currentNew.filter(Boolean).length}/${data.targets.length}, ` +
        `currentKeys=${currentKeys.join(',') || 'none'}, ` +
        `expectedOldKeys=${oldKeys.join(',')}, expectedNewKeys=${newKeys.join(',') || 'none'}, ` +
        `library=${currentLibrary ? 'present' : 'missing'}, ` +
        `oldLibraryMatches=${oldLibraryMatches}, newLibraryMatches=${newLibraryMatches}, ` +
        'action=keep-journal-and-stop'
    );
    throw new Error(`Store 平台布局转换 Registry 状态与事务快照不一致: ${data.id}`);
  }

  private async targetMatchesEntry(
    target: StorePlatformLayoutConversionJournalData['targets'][number]
  ): Promise<boolean> {
    if (!target.entry) return false;
    try {
      const actual = await getDirectoryIntegrity(target.targetPath);
      return actual.contentHash === target.entry.contentHash &&
        actual.nodeCount === target.entry.nodeCount &&
        actual.fileCount === target.entry.fileCount;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  private identityMatches(
    actual: Awaited<ReturnType<typeof getDirectoryIntegrity>>,
    expected: StorePlatformLayoutConversionJournalData['oldGeneralIntegrity']
  ): boolean {
    return actual.contentHash === expected.contentHash &&
      actual.nodeCount === expected.nodeCount &&
      actual.fileCount === expected.fileCount;
  }

  private async rollback(journal: StorePlatformLayoutConversionJournal): Promise<void> {
    const data = journal.getData();
    if (await this.committed(data)) {
      throw new Error(`Registry 仍是平台布局，不能恢复 General Store: ${data.id}`);
    }
    await this.validateRollbackState(data);
    for (let index = data.targets.length - 1; index >= 0; index--) {
      const target = data.targets[index];
      // 备份发生前，shared 目标就是仍然有效的旧 General 内容，不能按新目标删除。
      if (target.platform === SHARED_PLATFORM && !data.oldSharedBackedUp) continue;
      if (!(await pathExists(target.targetPath))) continue;
      if (!(await this.targetMatchesEntry(target))) {
        throw new Error(`Store 平台布局转换无法恢复，目标身份不匹配: ${target.platform}`);
      }
      await fs.rm(target.targetPath, { recursive: true, force: true });
      debug(
        `[store-platform-layout-conversion] 新目标移除完成: transaction=${data.id}, ` +
          `platform=${target.platform}, target=${target.targetPath}`
      );
    }
    if (await pathExists(data.oldSharedBackupPath)) {
      const backupIdentity = await getDirectoryIntegrity(data.oldSharedBackupPath);
      if (!this.identityMatches(backupIdentity, data.oldGeneralIntegrity)) {
        throw new Error(`Store 平台布局转换 General 备份身份不匹配: ${data.id}`);
      }
      if (await pathExists(data.oldSharedPath)) {
        throw new Error(`Store 平台布局转换恢复位置出现外部内容，已保留现场: ${data.id}`);
      }
      await fs.rename(data.oldSharedBackupPath, data.oldSharedPath);
      debug(
        `[store-platform-layout-conversion] General 恢复完成: transaction=${data.id}, ` +
          `backup=${data.oldSharedBackupPath}, target=${data.oldSharedPath}`
      );
    } else if (!(await directoryHasVisibleContent(data.oldSharedPath))) {
      throw new Error(`Store 平台布局转换旧 General 及备份均不可用: ${data.id}`);
    }
    const restoredGeneral = await getDirectoryIntegrity(data.oldSharedPath);
    if (!this.identityMatches(restoredGeneral, data.oldGeneralIntegrity)) {
      throw new Error(`Store 平台布局转换恢复后的 General 内容身份不匹配: ${data.id}`);
    }
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    warn(
      `[store-platform-layout-conversion] General 布局恢复完成: transaction=${data.id}, ` +
        `lib=${data.libName}, commit=${data.commit}, output=general`
    );
  }

  private async finalize(journal: StorePlatformLayoutConversionJournal): Promise<void> {
    const data = journal.getData();
    if (!(await this.committed(data))) {
      throw new Error(`Registry 尚未提交平台布局，不能清理 General 备份: ${data.id}`);
    }
    await this.assertFinalizable(data);
    await fs.rm(data.oldSharedBackupPath, { recursive: true, force: true });
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    debug(
      `[store-platform-layout-conversion] 转换提交完成: transaction=${data.id}, ` +
        `lib=${data.libName}, commit=${data.commit}, platforms=${data.targets
          .map((target) => target.platform)
          .join(',')}, ` +
        'output=platform-v2'
    );
  }

  private async assertFinalizable(
    data: StorePlatformLayoutConversionJournalData
  ): Promise<void> {
    for (const target of data.targets) {
      if (!(await this.targetMatchesEntry(target))) {
        throw new Error(`Store 平台布局转换目标核验失败: ${target.platform}`);
      }
    }
    if (await pathExists(data.oldSharedBackupPath)) {
      const backup = await getDirectoryIntegrity(data.oldSharedBackupPath);
      if (!directoryIntegrityMatches(backup, data.oldGeneralIntegrity)) {
        error(
          `[store-platform-layout-conversion] 提交清理停止: transaction=${data.id}, ` +
          `backup=${data.oldSharedBackupPath}, expectedHash=${data.oldGeneralIntegrity.contentHash}, ` +
          `actualHash=${backup.contentHash}, reason=backup-identity-changed, ` +
          'action=keep-platforms-backup-and-journal'
        );
        throw new Error(`Store 平台布局转换 General 备份身份不匹配: ${data.id}`);
      }
    }
    await assertEmptyDirectoryOrMissing(data.stagingRoot, `general-to-platform:${data.id}`);
  }

  private async validateRollbackState(
    data: StorePlatformLayoutConversionJournalData
  ): Promise<void> {
    for (const target of data.targets) {
      if (target.platform === SHARED_PLATFORM && !data.oldSharedBackedUp) continue;
      if (!(await pathExists(target.targetPath))) continue;
      if (!(await this.targetMatchesEntry(target))) {
        throw new Error(`Store 平台布局转换无法恢复，目标身份不匹配: ${target.platform}`);
      }
    }
    if (await pathExists(data.oldSharedBackupPath)) {
      const backupIdentity = await getDirectoryIntegrity(data.oldSharedBackupPath);
      if (!this.identityMatches(backupIdentity, data.oldGeneralIntegrity)) {
        throw new Error(`Store 平台布局转换 General 备份身份不匹配: ${data.id}`);
      }
      if (await pathExists(data.oldSharedPath)) {
        const sharedTarget = data.targets.find((target) => target.platform === SHARED_PLATFORM);
        if (!sharedTarget || !(await this.targetMatchesEntry(sharedTarget))) {
          throw new Error(`Store 平台布局转换恢复位置出现外部内容，已保留现场: ${data.id}`);
        }
      }
      return;
    }
    if (!(await directoryHasVisibleContent(data.oldSharedPath))) {
      throw new Error(`Store 平台布局转换旧 General 及备份均不可用: ${data.id}`);
    }
    const current = await getDirectoryIntegrity(data.oldSharedPath);
    if (!this.identityMatches(current, data.oldGeneralIntegrity)) {
      throw new Error(`Store 平台布局转换旧 General 内容身份不匹配: ${data.id}`);
    }
  }
}
