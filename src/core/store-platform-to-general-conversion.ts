import fs from 'fs/promises';
import path from 'path';
import { getDirectoryIntegrity } from '../utils/fs-utils.js';
import { debug, error, warn } from '../utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../types/index.js';
import { normalizeRepositoryMetadata } from './repository-url.js';
import {
  GENERAL_PLATFORM,
  SHARED_PLATFORM,
  isPlatformDir,
  normalizePlatformValue,
} from './platform.js';
import type RegistryManager from './registry.js';
import type { NestedAbsorbInfo } from './store.js';
import {
  StoreLayoutConversionJournal,
  type StoreLayoutConversionJournalData,
  type StoreLayoutConversionTarget,
} from './store-layout-conversion-journal.js';
import {
  assertEmptyDirectoryOrMissing,
  assertImportDestination,
  assertNoUnknownIntegrityVersions,
  assertRecoveryIntegrityVersion,
  assertSafeImportRequest,
  assertSafeWritablePath,
  copyStoreSourceWithVerification,
  mergeExcludedDirectory,
  directoryHasVisibleContent,
  directoryIntegrityMatches,
  isPathInside,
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

interface StorePlatformToGeneralConversionOptions {
  journalDir?: string;
}

interface StorePlatformToGeneralConversionPlan {
  root: PhysicalStoreRoot;
  commitRoot: string;
  sourcePath: string;
  oldEntries: StoreEntry[];
  missingPlatforms: string[];
  oldLibrary: LibraryInfo | null;
  targets: StoreLayoutConversionTarget[];
}

export type StorePlatformToGeneralRecoveryInspection = Awaited<
  ReturnType<typeof StoreLayoutConversionJournal.inspect>
>;

/** 管理具体平台布局到 General 布局的完整可恢复事务。 */
export class StorePlatformToGeneralConversion {
  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly options: StorePlatformToGeneralConversionOptions = {}
  ) {}

  /** 在进入同库同提交串行队列前完成只读预检。 */
  async preflight(
    options: StoreImportOptions,
    migratedProjectHashes: string[]
  ): Promise<void> {
    await this.plan(options, migratedProjectHashes, 'before-queue');
  }

  /** 在串行队列内重新规划并执行转换，返回供外层项目事务控制的完成与回滚回调。 */
  async execute(
    options: StoreImportOptions,
    migratedProjectHashes: string[],
    nestedLibraries: NestedAbsorbInfo[]
  ): Promise<StoreLayoutConversionResult> {
    const {
      root,
      commitRoot,
      sourcePath,
      oldEntries,
      missingPlatforms,
      oldLibrary,
      targets,
    } = await this.plan(options, migratedProjectHashes, 'after-queue');
    const layoutJournalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'layout-conversions')
      : undefined;
    const journal = await StoreLayoutConversionJournal.create(
      {
        libName: options.libName,
        commit: options.commit,
        storePath: this.storePath,
        sourcePath,
        targets,
        oldEntries,
        missingPlatforms,
        oldLibrary,
        migratedProjectHashes: [...new Set(migratedProjectHashes)].sort(),
      },
      layoutJournalDir
    );
    const data = journal.getData();
    debug(
      `[store-layout-conversion] 转换开始: transaction=${data.id}, lib=${options.libName}, ` +
        `commit=${options.commit}, source=${sourcePath}, oldPlatforms=${targets
          .map((target) => target.platform)
          .join(',')}, migratedProjects=${data.migratedProjectHashes.join(',') || 'none'}, ` +
        `state=${data.phase}`
    );
    try {
      await assertSafeWritablePath(root, data.stagingPath, true, 'layout-conversion-staging');
      await copyStoreSourceWithVerification(sourcePath, data.stagingPath);
      const oldSharedTarget = data.targets.find((target) => target.platform === SHARED_PLATFORM);
      if (oldSharedTarget && options.excludeDeleteDirs?.length) {
        const previousRoot = await fs.realpath(oldSharedTarget.targetPath);
        for (const relativePath of [...new Set(options.excludeDeleteDirs)]) {
          const normalized = path.normalize(relativePath);
          if (!normalized || normalized === '.' || normalized === '..' || path.isAbsolute(normalized) || normalized.startsWith(`..${path.sep}`)) {
            throw new Error(`exclude_delete_dir 包含非法相对目录: lib=${options.libName}, directory=${relativePath}`);
          }
          await mergeExcludedDirectory(
            path.join(oldSharedTarget.targetPath, normalized),
            path.join(data.stagingPath, normalized),
            { previousRoot, storeRoot: root, registry: this.registry, transactionId: data.id }
          );
          debug(
            `[store-layout-conversion] 保留排除目录: transaction=${data.id}, ` +
              `direction=platform-to-general, directory=${relativePath}, ` +
              `source=${path.join(oldSharedTarget.targetPath, normalized)}, target=${path.join(data.stagingPath, normalized)}`
          );
        }
      }
      const newIntegrity = await getDirectoryIntegrity(data.stagingPath);
      const now = new Date().toISOString();
      const newEntry: StoreEntry = normalizeRepositoryMetadata({
        libName: options.libName,
        commit: options.commit,
        platform: GENERAL_PLATFORM,
        branch: options.branch ?? oldEntries[0]?.branch ?? '',
        url: options.url ?? oldEntries[0]?.url ?? '',
        ...newIntegrity,
        usedBy: [...data.migratedProjectHashes],
        createdAt: oldLibrary?.createdAt ?? oldEntries[0]?.createdAt ?? now,
        lastAccess: now,
      }, `store-layout-conversion:${data.id}`);
      const newLibrary = this.registry.previewLibraryFromStores(
        {
          libName: options.libName,
          commit: options.commit,
          branch: newEntry.branch,
          url: newEntry.url,
          lastAccess: now,
        },
        [newEntry],
        oldEntries.map((entry) =>
          this.registry.getStoreKey(entry.libName, entry.commit, entry.platform)
        )
      );
      if (!newLibrary) throw new Error('Store 布局转换无法生成 General 库登记');
      await journal.setOutput(newEntry, newLibrary);
      await journal.updatePhase('staged');
      await journal.updatePhase('replacing');
      for (let index = 0; index < data.targets.length; index++) {
        const target = journal.getData().targets[index];
        await assertSafeWritablePath(
          root,
          target.targetPath,
          true,
          `layout-conversion-target-${target.platform}`
        );
        await assertSafeWritablePath(
          root,
          target.backupPath,
          false,
          `layout-conversion-backup-${target.platform}`
        );
        if (!(await this.targetMatchesOld(target))) {
          throw new Error(`Store 布局转换前旧目标发生变化: ${target.platform}`);
        }
        await fs.rename(target.targetPath, target.backupPath);
        await journal.updateTarget(index, 'backed-up');
        debug(
          `[store-layout-conversion] 旧布局备份完成: transaction=${data.id}, ` +
            `platform=${target.platform}, source=${target.targetPath}, backup=${target.backupPath}`
        );
      }
      const sharedPath = path.join(commitRoot, SHARED_PLATFORM);
      await fs.rename(data.stagingPath, sharedPath);
      const promoted = await getDirectoryIntegrity(sharedPath);
      if (
        promoted.contentHash !== newIntegrity.contentHash ||
        promoted.nodeCount !== newIntegrity.nodeCount ||
        promoted.fileCount !== newIntegrity.fileCount
      ) throw new Error('Store 布局转换 General 提升验证失败');
      await journal.updatePhase('promoted');
      const convertedLibrary = await this.registry.convertStoreLayoutToGeneralAtomically(
        newEntry,
        oldEntries,
        data.migratedProjectHashes
      );
      await journal.setOutput(newEntry, convertedLibrary);
      await journal.updatePhase('registry-saved');
      debug(
        `[store-layout-conversion] Registry 转换完成: transaction=${data.id}, ` +
          `general=${sharedPath}, hash=${newEntry.contentHash}, size=${newEntry.size}, ` +
          'state=registry-saved, action=await-project-transaction'
      );
      return {
        transactionId: data.id,
        direction: 'platform-to-general',
        libName: options.libName,
        commit: options.commit,
        sharedPath,
        added: true,
        nestedLibraries,
        finalize: () => this.finalize(journal),
        rollback: () => this.rollback(journal),
      };
    } catch (err) {
      error(
        `[store-layout-conversion] 转换失败: transaction=${data.id}, lib=${options.libName}, ` +
          `commit=${options.commit}, phase=${journal.getData().phase}, message=${(err as Error).message}`
      );
      if (await this.committed(journal.getData())) {
        warn(
          `[store-layout-conversion] Registry 已保存 General: transaction=${data.id}, ` +
            'action=keep-backups-for-project-transaction'
        );
      } else {
        await this.rollback(journal);
      }
      throw err;
    }
  }

  async inspectPending(): Promise<StorePlatformToGeneralRecoveryInspection> {
    const journalDir = this.options.journalDir
      ? path.join(this.options.journalDir, 'layout-conversions')
      : undefined;
    return StoreLayoutConversionJournal.inspect(journalDir);
  }

  async validatePending(inspection: StorePlatformToGeneralRecoveryInspection): Promise<void> {
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 布局转换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) await this.validateRecoveryJournal(journal);
  }

  /** 恢复该方向的全部有效日志；执行每项前会重新核验 Registry 与磁盘状态。 */
  async recoverPending(inspection: StorePlatformToGeneralRecoveryInspection): Promise<number> {
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 布局转换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) {
      await this.validateRecoveryJournal(journal);
      const data = journal.getData();
      const committed = await this.committed(data);
      debug(
        `[store-layout-conversion] 中断恢复开始: transaction=${data.id}, phase=${data.phase}, ` +
          `lib=${data.libName}, commit=${data.commit}, registry=${committed ? 'general-v2' : 'old-layout'}, ` +
          `action=${committed ? 'finalize' : 'restore-old-store'}`
      );
      if (committed) await this.finalize(journal);
      else await this.rollback(journal);
    }
    return inspection.journals.length;
  }

  private async validateRecoveryJournal(journal: StoreLayoutConversionJournal): Promise<void> {
    const data = journal.getData();
    const [recordedRoot, currentRoot] = await Promise.all([
      resolvePhysicalStoreRoot(data.storePath),
      resolvePhysicalStoreRoot(this.storePath),
    ]);
    if (!pathsEqual(recordedRoot.physicalPath, currentRoot.physicalPath)) {
      throw new Error(
        `Store 布局转换日志目标不一致: transaction=${data.id}, ` +
          `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
      );
    }
    assertRecoveryIntegrityVersion(
      this.registry,
      data.libName,
      data.commit,
      data.id,
      'store-layout-conversion'
    );
    await this.assertRecoveryPaths(data, recordedRoot);
    if (await this.committed(data)) {
      await this.assertFinalizable(data);
    } else {
      await this.validateRollbackState(data);
    }
  }

  private async plan(
    options: StoreImportOptions,
    migratedProjectHashes: string[],
    round: 'before-queue' | 'after-queue'
  ): Promise<StorePlatformToGeneralConversionPlan> {
    debug(
      `[store-layout-conversion] 预检开始: round=${round}, lib=${options.libName}, ` +
        `commit=${options.commit}, source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
        `migratedProjects=${migratedProjectHashes.join(',') || 'none'}`
    );
    try {
      return await this.buildPlan(options, migratedProjectHashes, round);
    } catch (err) {
      error(
        `[store-layout-conversion] 预检失败: round=${round}, lib=${options.libName}, ` +
          `commit=${options.commit}, source=${options.libDir}, sourceKind=${options.sourceKind}, ` +
          `migratedProjects=${migratedProjectHashes.join(',') || 'none'}, ` +
          `message=${(err as Error).message}, action=keep-store-registry-and-stop`
      );
      throw err;
    }
  }

  private async buildPlan(
    options: StoreImportOptions,
    migratedProjectHashes: string[],
    round: 'before-queue' | 'after-queue'
  ): Promise<StorePlatformToGeneralConversionPlan> {
    assertSafeImportRequest(this.storePath, options);
    await assertImportDestination(this.storePath, options, [], true);
    assertNoUnknownIntegrityVersions(this.registry, options.libName, options.commit);
    const root = await resolvePhysicalStoreRoot(this.storePath);
    const commitRoot = path.join(this.storePath, options.libName, options.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'layout-conversion-commit');

    const oldEntries = this.registry.getPersistedLibraryStores(options.libName, options.commit);
    const concreteEntries = oldEntries.filter(
      (entry) => entry.platform !== GENERAL_PLATFORM && entry.platform !== SHARED_PLATFORM
    );
    if (
      concreteEntries.length === 0 ||
      oldEntries.some((entry) => entry.platform === GENERAL_PLATFORM)
    ) {
      throw new Error(
        `Store 布局转换要求现有具体平台登记: ${options.libName}@${options.commit}`
      );
    }
    const sourceShared = path.join(options.libDir, SHARED_PLATFORM);
    const sourcePath = (await pathExists(sourceShared)) ? sourceShared : options.libDir;
    const sourceStat = await fs.lstat(sourcePath);
    if (!sourceStat.isDirectory() || !(await directoryHasVisibleContent(sourcePath))) {
      throw new Error(`Store 布局转换来源不是有效目录: ${sourcePath}`);
    }
    const [physicalCommitRoot, physicalSourcePath] = await Promise.all([
      fs.realpath(commitRoot),
      fs.realpath(sourcePath),
    ]);
    if (isPathInside(physicalCommitRoot, physicalSourcePath)) {
      error(
        `[store-layout-conversion] 预检失败: lib=${options.libName}, commit=${options.commit}, ` +
          `source=${sourcePath}, physicalSource=${physicalSourcePath}, target=${physicalCommitRoot}, ` +
          'reason=source-inside-target-commit, action=keep-store-and-stop'
      );
      throw new Error(`Store 布局转换来源不能位于目标版本目录内: ${sourcePath}`);
    }

    const registeredPlatforms = new Set(concreteEntries.map((entry) => entry.platform));
    const physicalEntries = await fs.readdir(commitRoot, { withFileTypes: true });
    const unregisteredPlatforms = physicalEntries
      .filter((entry) => isPlatformDir(entry.name))
      .map((entry) => normalizePlatformValue(entry.name))
      .filter((platform) => !registeredPlatforms.has(platform));
    if (unregisteredPlatforms.length > 0) {
      error(
        `[store-layout-conversion] 预检失败: lib=${options.libName}, commit=${options.commit}, ` +
          `source=${sourcePath}, unregisteredPlatforms=${unregisteredPlatforms.join(',')}, ` +
          'reason=unregistered-physical-platform, action=keep-store-and-stop'
      );
      throw new Error(
        `Store 存在未登记物理平台，拒绝转换: ${unregisteredPlatforms.join(', ')}`
      );
    }

    const targetEntries = oldEntries.filter(
      (entry) => entry.platform !== GENERAL_PLATFORM && entry.platform !== SHARED_PLATFORM
    );
    const targets: StoreLayoutConversionTarget[] = [];
    const missingPlatforms: string[] = [];
    for (const entry of targetEntries) {
      const targetPath = path.join(commitRoot, entry.platform);
      if (!(await pathExists(targetPath))) {
        missingPlatforms.push(entry.platform);
        continue;
      }
      if (!(await directoryHasVisibleContent(targetPath))) {
        throw new Error(`Store 布局转换旧内容缺失或为空: ${entry.platform}`);
      }
      targets.push({
        platform: entry.platform,
        targetPath,
        backupPath: '',
        oldIntegrity: await getDirectoryIntegrity(targetPath),
        state: 'planned',
      });
    }
    if (missingPlatforms.length > 0) {
      warn(
        `[store-layout-conversion] 已登记平台目录缺失，使用完整 General 来源继续: ` +
          `lib=${options.libName}, commit=${options.commit}, ` +
          `platforms=${missingPlatforms.join(',')}, source=${sourcePath}, ` +
          'action=drop-missing-old-platform-and-continue'
      );
    }
    const oldSharedPath = path.join(commitRoot, SHARED_PLATFORM);
    const oldSharedExists = await pathExists(oldSharedPath);
    const registeredShared = oldEntries.some((entry) => entry.platform === SHARED_PLATFORM);
    if (registeredShared && !oldSharedExists) {
      throw new Error(`Store 布局转换旧内容缺失: ${SHARED_PLATFORM}`);
    }
    if (oldSharedExists) {
      const sharedStat = await fs.lstat(oldSharedPath);
      if (!sharedStat.isDirectory()) {
        throw new Error(`Store 布局转换旧 shared 不是目录: ${oldSharedPath}`);
      }
      targets.push({
        platform: SHARED_PLATFORM,
        targetPath: oldSharedPath,
        backupPath: '',
        oldIntegrity: await getDirectoryIntegrity(oldSharedPath),
        state: 'planned',
      });
    }
    const oldLibrary = this.registry.getPersistedLibrary(options.libName, options.commit) ?? null;
    await this.registry.validateStoreLayoutConversionReferences(
      options.libName,
      options.commit,
      oldEntries,
      migratedProjectHashes
    );
    debug(
      `[store-layout-conversion] 预检完成: round=${round}, lib=${options.libName}, commit=${options.commit}, ` +
        `source=${sourcePath}, oldPlatforms=${targets
          .map((target) => target.platform)
          .join(',')}, migratedProjects=${migratedProjectHashes.join(',') || 'none'}, ` +
        'output=ready'
    );
    return { root, commitRoot, sourcePath, oldEntries, missingPlatforms, oldLibrary, targets };
  }

  private async assertRecoveryPaths(
    data: StoreLayoutConversionJournalData,
    root: PhysicalStoreRoot
  ): Promise<void> {
    const commitRoot = path.join(data.storePath, data.libName, data.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'layout-conversion-recovery-commit');
    await assertSafeWritablePath(root, data.stagingPath, true, 'layout-conversion-recovery-staging');
    for (const target of data.targets) {
      await assertSafeWritablePath(
        root,
        target.targetPath,
        true,
        `layout-conversion-recovery-target-${target.platform}`
      );
      await assertSafeWritablePath(
        root,
        target.backupPath,
        false,
        `layout-conversion-recovery-backup-${target.platform}`
      );
    }
  }

  private async committed(data: StoreLayoutConversionJournalData): Promise<boolean> {
    const general = this.registry.getStore(
      this.registry.getStoreKey(data.libName, data.commit, GENERAL_PLATFORM)
    );
    const oldKeys = data.oldEntries.map((entry) =>
      this.registry.getStoreKey(entry.libName, entry.commit, entry.platform)
    );
    const currentKeys = this.registry.getLibraryStoreKeys(data.libName, data.commit);
    const newKeys = [
      this.registry.getStoreKey(data.libName, data.commit, GENERAL_PLATFORM),
    ];
    const currentIsCompleteOldSnapshot = sameStringMembers(currentKeys, oldKeys);
    const currentIsCompleteNewSnapshot = sameStringMembers(currentKeys, newKeys);
    const anyOld = oldKeys.some((key) => this.registry.getStore(key) !== undefined);
    const currentLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const newLibraryMatches = data.newLibrary !== undefined && currentLibrary !== undefined &&
      replacementLibraryMatches(currentLibrary, data.newLibrary);
    const oldLibraryMatches = data.oldLibrary === null
      ? currentLibrary === undefined
      : currentLibrary !== undefined && replacementLibraryMatches(currentLibrary, data.oldLibrary);
    if (
      general &&
      data.newEntry &&
      layoutEntryMatchesCommittedReferences(this.registry, general, data.newEntry) &&
      !anyOld &&
      currentIsCompleteNewSnapshot &&
      newLibraryMatches
    ) return true;
    if (general || anyOld !== true || !currentIsCompleteOldSnapshot || !oldLibraryMatches) {
      error(
        `[store-layout-conversion] Registry 状态无法判定: transaction=${data.id}, ` +
          `general=${general ? 'present' : 'missing'}, oldEntries=${anyOld ? 'present' : 'missing'}, ` +
          `currentKeys=${currentKeys.join(',') || 'none'}, ` +
          `expectedOldKeys=${oldKeys.join(',')}, expectedNewKeys=${newKeys.join(',')}, ` +
          `library=${currentLibrary ? 'present' : 'missing'}, ` +
          `oldLibraryMatches=${oldLibraryMatches}, newLibraryMatches=${newLibraryMatches}, ` +
          `expectedNewEntry=${JSON.stringify(data.newEntry ?? null)}, ` +
          `actualGeneral=${JSON.stringify(general ?? null)}, ` +
          `expectedOldLibrary=${JSON.stringify(data.oldLibrary)}, ` +
          `expectedNewLibrary=${JSON.stringify(data.newLibrary ?? null)}, ` +
          `actualLibrary=${JSON.stringify(currentLibrary ?? null)}, ` +
          'action=keep-journal-and-stop'
      );
      throw new Error(`Store 布局转换 Registry 状态与事务快照不一致: ${data.id}`);
    }
    for (const oldEntry of data.oldEntries) {
      const current = this.registry.getStore(
        this.registry.getStoreKey(oldEntry.libName, oldEntry.commit, oldEntry.platform)
      );
      if (!current || JSON.stringify(current) !== JSON.stringify(oldEntry)) {
        throw new Error(`Store 布局转换旧 Registry 快照不一致: ${oldEntry.platform}`);
      }
    }
    return false;
  }

  private async targetMatchesOld(target: StoreLayoutConversionTarget): Promise<boolean> {
    try {
      const actual = await getDirectoryIntegrity(target.targetPath);
      return actual.integrityVersion === target.oldIntegrity.integrityVersion &&
        actual.nodeCount === target.oldIntegrity.nodeCount &&
        actual.fileCount === target.oldIntegrity.fileCount &&
        actual.contentHash === target.oldIntegrity.contentHash;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  private async rollback(journal: StoreLayoutConversionJournal): Promise<void> {
    const data = journal.getData();
    if (await this.committed(data)) {
      throw new Error(`Registry 仍是 General，不能恢复旧 Store 布局: ${data.id}`);
    }
    await this.validateRollbackState(data);
    const hasOldShared = data.targets.some((target) => target.platform === SHARED_PLATFORM);
    const sharedPath = path.join(data.storePath, data.libName, data.commit, SHARED_PLATFORM);
    if (!hasOldShared && (await pathExists(sharedPath))) {
      if (!data.newEntry) {
        error(
          `[store-layout-conversion] 回滚停止: transaction=${data.id}, phase=${data.phase}, ` +
            `shared=${sharedPath}, reason=missing-transaction-content-identity, ` +
            'action=keep-external-content-and-journal'
        );
        throw new Error(`Store 布局转换无法确认 General 目录属于本事务: ${data.id}`);
      }
      const actual = await getDirectoryIntegrity(sharedPath);
      if (
        actual.contentHash !== data.newEntry.contentHash ||
        actual.nodeCount !== data.newEntry.nodeCount ||
        actual.fileCount !== data.newEntry.fileCount
      ) {
        throw new Error(`Store 布局转换无法恢复，General 目录身份不匹配: ${data.id}`);
      }
      await fs.rm(sharedPath, { recursive: true, force: true });
    }
    for (let index = data.targets.length - 1; index >= 0; index--) {
      const target = journal.getData().targets[index];
      if (await pathExists(target.backupPath)) {
        if (await pathExists(target.targetPath)) {
          await fs.rm(target.targetPath, { recursive: true, force: true });
        }
        await fs.rename(target.backupPath, target.targetPath);
        if (!(await this.targetMatchesOld(target))) {
          throw new Error(`Store 布局转换旧目标恢复验证失败: ${target.platform}`);
        }
        await journal.updateTarget(index, 'restored');
        debug(
          `[store-layout-conversion] 旧布局恢复完成: transaction=${data.id}, ` +
            `platform=${target.platform}, backup=${target.backupPath}, target=${target.targetPath}`
        );
      } else if (!(await this.targetMatchesOld(target))) {
        throw new Error(`Store 布局转换旧目标及备份均不可用: ${target.platform}`);
      }
    }
    await fs.rm(data.stagingPath, { recursive: true, force: true });
    await journal.complete();
    warn(
      `[store-layout-conversion] 旧布局恢复完成: transaction=${data.id}, lib=${data.libName}, ` +
        `commit=${data.commit}, output=platform-layout`
    );
  }

  private async finalize(journal: StoreLayoutConversionJournal): Promise<void> {
    const data = journal.getData();
    if (!(await this.committed(data))) {
      throw new Error(`Registry 尚未提交 General，不能清理旧布局备份: ${data.id}`);
    }
    await this.assertFinalizable(data);
    for (const target of data.targets) {
      await fs.rm(target.backupPath, { recursive: true, force: true });
    }
    await fs.rm(data.stagingPath, { recursive: true, force: true });
    await journal.complete();
    debug(
      `[store-layout-conversion] 转换提交完成: transaction=${data.id}, lib=${data.libName}, ` +
        `commit=${data.commit}, removedBackups=${data.targets.length}, output=general-v2`
    );
  }

  private async assertFinalizable(data: StoreLayoutConversionJournalData): Promise<void> {
    const sharedPath = path.join(data.storePath, data.libName, data.commit, SHARED_PLATFORM);
    if (!data.newEntry || !(await pathExists(sharedPath))) {
      throw new Error(`Store 布局转换 General 内容缺失: ${data.id}`);
    }
    const actual = await getDirectoryIntegrity(sharedPath);
    if (
      actual.contentHash !== data.newEntry.contentHash ||
      actual.nodeCount !== data.newEntry.nodeCount ||
      actual.fileCount !== data.newEntry.fileCount
    ) throw new Error(`Store 布局转换 General 内容核验失败: ${data.id}`);
    for (const target of data.targets) {
      if (!(await pathExists(target.backupPath))) continue;
      const backup = await getDirectoryIntegrity(target.backupPath);
      if (!directoryIntegrityMatches(backup, target.oldIntegrity)) {
        error(
          `[store-layout-conversion] 提交清理停止: transaction=${data.id}, ` +
          `platform=${target.platform}, backup=${target.backupPath}, ` +
          `expectedHash=${target.oldIntegrity.contentHash}, actualHash=${backup.contentHash}, ` +
          'reason=backup-identity-changed, action=keep-general-backup-and-journal'
        );
        throw new Error(`Store 布局转换旧备份身份不匹配: ${target.platform}`);
      }
    }
    await assertEmptyDirectoryOrMissing(data.stagingPath, `platform-to-general:${data.id}`);
  }

  private async validateRollbackState(data: StoreLayoutConversionJournalData): Promise<void> {
    const hasOldShared = data.targets.some((target) => target.platform === SHARED_PLATFORM);
    const sharedPath = path.join(data.storePath, data.libName, data.commit, SHARED_PLATFORM);
    if (!hasOldShared && (await pathExists(sharedPath))) {
      if (!data.newEntry) {
        throw new Error(`Store 布局转换无法确认 General 目录属于本事务: ${data.id}`);
      }
      const actual = await getDirectoryIntegrity(sharedPath);
      if (
        actual.contentHash !== data.newEntry.contentHash ||
        actual.nodeCount !== data.newEntry.nodeCount ||
        actual.fileCount !== data.newEntry.fileCount
      ) {
        throw new Error(`Store 布局转换无法恢复，General 目录身份不匹配: ${data.id}`);
      }
    }
    for (const target of data.targets) {
      if (await pathExists(target.backupPath)) {
        const backup = await getDirectoryIntegrity(target.backupPath);
        if (
          backup.integrityVersion !== target.oldIntegrity.integrityVersion ||
          backup.contentHash !== target.oldIntegrity.contentHash ||
          backup.nodeCount !== target.oldIntegrity.nodeCount ||
          backup.fileCount !== target.oldIntegrity.fileCount
        ) {
          throw new Error(`Store 布局转换旧备份身份不匹配: ${target.platform}`);
        }
        if (await pathExists(target.targetPath)) {
          const isOwnedGeneral = target.platform === SHARED_PLATFORM && data.newEntry !== undefined;
          if (!isOwnedGeneral) {
            throw new Error(
              `Store 布局转换恢复位置出现外部内容，已保留现场: ${target.platform}`
            );
          }
          const current = await getDirectoryIntegrity(target.targetPath);
          if (
            current.contentHash !== data.newEntry!.contentHash ||
            current.nodeCount !== data.newEntry!.nodeCount ||
            current.fileCount !== data.newEntry!.fileCount
          ) {
            throw new Error(`Store 布局转换无法恢复，General 目录身份不匹配: ${data.id}`);
          }
        }
      } else if (!(await this.targetMatchesOld(target))) {
        throw new Error(`Store 布局转换旧目标及备份均不可用: ${target.platform}`);
      }
    }
  }
}
