import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { getDirectoryIntegrity } from '../utils/fs-utils.js';
import { exchangeDirectories } from '../utils/directory-exchange.js';
import { debug, error, warn } from '../utils/logger.js';
import {
  GENERAL_PLATFORM,
  isWindows,
  SHARED_PLATFORM,
} from './platform.js';
import type RegistryManager from './registry.js';
import { collectSharedDirectoryUsage } from './project-dependency-reference.js';
import { classifyIntegrityVersion } from './store-integrity.js';
import { normalizeRepositoryMetadata } from './repository-url.js';
import type {
  PlannedStoreImport,
  PlannedStoreImportTarget,
} from './store-import-planner.js';
import {
  StoreReplacementJournal,
  type StoreReplacementJournalData,
  type StoreReplacementTarget,
} from './store-replacement-journal.js';
import {
  assertEmptyDirectoryOrMissing,
  assertRecoveryIntegrityVersion,
  assertSafeWritablePath,
  copyStoreSourceWithVerification,
  directoryIntegrityMatches,
  describeReplacementEntryDifferences,
  describeReplacementLibraryDifferences,
  pathExists,
  pathsEqual,
  replacementEntryMatches,
  replacementLibraryMatches,
  resolvePhysicalStoreRoot,
  mergeExcludedDirectory,
  type PhysicalStoreRoot,
  type StoreMutationRequest,
} from './store-mutation-support.js';

interface StoreReplacementOperationOptions {
  journalDir?: string;
}

export interface StoreReplacementRequest {
  options: StoreMutationRequest & { branch?: string; url?: string };
  plan: PlannedStoreImport;
  platforms: string[];
  sharedPlatform?: typeof SHARED_PLATFORM | typeof GENERAL_PLATFORM;
}

export type StoreReplacementRecoveryInspection = Awaited<
  ReturnType<typeof StoreReplacementJournal.inspect>
>;

/**
 * 已登记内容更新使用旧快照恢复。全部新内容完成暂存和验证后才备份旧目录，
 * Registry 与磁盘已经提交新版本时仅完成清理，其余可确认状态恢复旧快照。
 */
export class StoreReplacementOperation {
  constructor(
    private readonly registry: RegistryManager,
    private readonly storePath: string,
    private readonly operationOptions: StoreReplacementOperationOptions = {}
  ) {}

  async execute(request: StoreReplacementRequest): Promise<void> {
    const { options, plan, platforms, sharedPlatform } = request;
    const id = crypto.randomBytes(8).toString('hex');
    const commitRoot = path.join(this.storePath, options.libName, options.commit);
    const stagingRoot = path.join(commitRoot, `.tanmi-dock-replacement-${id}`);
    const selected: Array<{
      platform: string;
      sourcePath: string;
      targetPath: string;
      sharedEntries?: PlannedStoreImportTarget[];
    }> = [];

    for (const platform of platforms) {
      const target = plan.targets.find(
        (item) => item.kind === 'platform' && item.platform === platform
      );
      if (!target) throw new Error(`下载结果缺少待升级平台: ${platform}`);
      selected.push({ platform, sourcePath: target.sourcePath, targetPath: target.targetPath });
    }
    if (sharedPlatform === GENERAL_PLATFORM) {
      const general = plan.targets.find((item) => item.kind === 'general');
      if (!general) throw new Error('下载结果缺少待升级 General 内容');
      selected.push({
        platform: GENERAL_PLATFORM,
        sourcePath: general.sourcePath,
        targetPath: general.targetPath,
      });
    } else if (sharedPlatform === SHARED_PLATFORM) {
      selected.push({
        platform: SHARED_PLATFORM,
        sourcePath: options.libDir,
        targetPath: path.join(commitRoot, SHARED_PLATFORM),
        sharedEntries: plan.targets.filter((item) => item.kind === 'shared-entry'),
      });
    }
    if (selected.length === 0) return;

    const journalTargets: StoreReplacementTarget[] = [];
    for (let index = 0; index < selected.length; index++) {
      const item = selected[index];
      const oldEntry = this.registry.getStore(
        this.registry.getStoreKey(options.libName, options.commit, item.platform)
      );
      if (!oldEntry || classifyIntegrityVersion(oldEntry.integrityVersion) === 'unknown') {
        throw new Error(`Store 替换目标不是可识别的已登记内容: ${item.platform}`);
      }
      const oldIntegrity = await getDirectoryIntegrity(item.targetPath, 'exclude');
      journalTargets.push({
        platform: item.platform,
        sourcePath: path.resolve(item.sourcePath),
        stagingPath: path.join(stagingRoot, `${index}-${item.platform}`),
        targetPath: item.targetPath,
        backupPath: path.join(commitRoot, `.tanmi-dock-replacement-${id}-${index}-backup`),
        state: 'planned',
        oldIntegrity,
        oldEntry: structuredClone(oldEntry),
      });
      debug(
        `[store-replacement] 旧目标快照完成: transaction=${id}, platform=${item.platform}, ` +
        `target=${item.targetPath}, fileCount=${oldIntegrity.fileCount}, ` +
        `nodeCount=${oldIntegrity.nodeCount}, hash=${oldIntegrity.contentHash}`
      );
    }
    const journal = await StoreReplacementJournal.create(
      {
        id,
        libName: options.libName,
        commit: options.commit,
        storePath: path.resolve(this.storePath),
        stagingRoot,
        targets: journalTargets,
        oldLibrary: structuredClone(
          this.registry.getLibrary(
            this.registry.getLibraryKey(options.libName, options.commit)
          ) ?? null
        ),
      },
      this.replacementJournalDir()
    );
    debug(
      `[store-replacement] 替换开始: transaction=${id}, lib=${options.libName}, ` +
      `commit=${options.commit}, platforms=${selected.map((item) => item.platform).join(',')}, ` +
      `source=${options.libDir}, staging=${stagingRoot}`
    );

    try {
      const storeRoot = await resolvePhysicalStoreRoot(this.storePath);
      await fs.mkdir(stagingRoot, { recursive: true });
      for (let index = 0; index < selected.length; index++) {
        const target = journalTargets[index];
        const selectedTarget = selected[index];
        if (selectedTarget.sharedEntries) {
          await fs.mkdir(target.stagingPath, { recursive: true });
          for (const sharedEntry of selectedTarget.sharedEntries) {
            const relative = path.relative(selectedTarget.targetPath, sharedEntry.targetPath);
            const destination = path.join(target.stagingPath, relative);
            await copyStoreSourceWithVerification(sharedEntry.sourcePath, destination);
          }
        } else {
          await copyStoreSourceWithVerification(target.sourcePath, target.stagingPath);
        }
        if (selectedTarget.sharedEntries || target.platform === GENERAL_PLATFORM) {
          // 稀疏下载可能只包含共享目录的部分子项。同名内容以新来源为准，保留其他项目引用的其余内容。
          const referenced = target.platform === SHARED_PLATFORM
            ? (await collectSharedDirectoryUsage(this.registry, this.storePath, options)).names
            : [];
          const preserved = new Set([...(options.excludeDeleteDirs ?? []), ...referenced]);
          for (const relativePath of preserved) {
            const normalized = path.normalize(relativePath);
            if (!normalized || normalized === '.' || normalized === '..' || path.isAbsolute(normalized) || normalized.startsWith(`..${path.sep}`)) {
              throw new Error(`exclude_delete_dir 包含非法相对目录: lib=${options.libName}, directory=${relativePath}`);
            }
            const oldPath = path.join(target.targetPath, normalized);
            const newPath = path.join(target.stagingPath, normalized);
            await mergeExcludedDirectory(oldPath, newPath, {
              previousRoot: await fs.realpath(target.targetPath),
              storeRoot,
              registry: this.registry,
              transactionId: id,
            });
            if (referenced.includes(relativePath) && (!await pathExists(newPath) || !(await fs.lstat(newPath)).isDirectory())) {
              throw new Error(`${options.libName}@${options.commit} 缺少项目引用的共享目录 _shared/${relativePath}，停止替换`);
            }
            debug(
              `[store-replacement] 保留目录: transaction=${id}, lib=${options.libName}, referenced=${referenced.includes(relativePath)}, ` +
              `commit=${options.commit}, directory=${relativePath}, source=${oldPath}, target=${newPath}`
            );
          }
        }
        const integrity = await getDirectoryIntegrity(target.stagingPath, 'exclude');
        const usedBy = [...(target.oldEntry.usedBy ?? [])];
        const newEntry = normalizeRepositoryMetadata({
          ...target.oldEntry,
          ...integrity,
          usedBy,
          ...(usedBy.length > 0
            ? { unlinkedAt: undefined }
            : { unlinkedAt: target.oldEntry.unlinkedAt ?? Date.now() }),
        }, `store-replacement:${id}`);
        await journal.updateTarget(index, { state: 'staged', integrity, newEntry });
        debug(
          `[store-replacement] 暂存验证完成: transaction=${id}, platform=${target.platform}, ` +
          `source=${target.sourcePath}, staging=${target.stagingPath}, size=${integrity.size}, ` +
          `fileCount=${integrity.fileCount}, nodeCount=${integrity.nodeCount}, ` +
          `hash=${integrity.contentHash}`
        );
      }
      await journal.updatePhase('staged');
      await journal.updatePhase('replacing');

      for (let index = 0; index < journalTargets.length; index++) {
        const target = journal.getData().targets[index];
        if (!(await this.targetMatchesOld(target))) {
          throw new Error(`Store 替换前旧目标发生变化: ${target.platform}`);
        }
        await this.promoteDirectory(journal, index, target);
        debug(
          `[store-replacement] 旧目标已备份: transaction=${id}, platform=${target.platform}, ` +
          `target=${target.targetPath}, backup=${target.backupPath}`
        );
        const actual = await getDirectoryIntegrity(target.targetPath, 'exclude');
        if (
          actual.integrityVersion !== target.integrity?.integrityVersion ||
          actual.nodeCount !== target.integrity?.nodeCount ||
          actual.fileCount !== target.integrity?.fileCount ||
          actual.contentHash !== target.integrity?.contentHash
        ) throw new Error(`Store 替换提升验证失败: ${target.platform}`);
        await journal.updateTarget(index, { state: 'promoted' });
        debug(
          `[store-replacement] 新目标提升完成: transaction=${id}, platform=${target.platform}, ` +
          `target=${target.targetPath}, hash=${actual.contentHash}`
        );
      }
      const newEntries = journal.getData().targets.map((target) => target.newEntry!);
      const library = this.registry.previewLibraryFromStores(
        {
          libName: options.libName,
          commit: options.commit,
          branch: options.branch ?? '',
          url: options.url ?? '',
        },
        newEntries
      );
      if (!library) {
        throw new Error(`Store 替换后无法生成库级登记: ${options.libName}@${options.commit}`);
      }
      await journal.updateNewLibrary(library);
      await journal.updatePhase('promoted');
      await this.registry.mergeImportedStoresAtomically(newEntries, [library]);
      debug(
        `[store-replacement] Registry 保存返回: transaction=${id}, entries=${newEntries.length}, ` +
        `librarySize=${library.size}, result=success`
      );
      await journal.updatePhase('registry-saved');
      await this.finalize(journal);
      debug(
        `[store-replacement] 替换完成: transaction=${id}, lib=${options.libName}, ` +
        `commit=${options.commit}, platforms=${selected.map((item) => item.platform).join(',')}, ` +
        'output=v2'
      );
    } catch (err) {
      error(
        `[store-replacement] 替换失败: transaction=${id}, lib=${options.libName}, ` +
        `commit=${options.commit}, phase=${journal.getData().phase}, ` +
        `message=${(err as Error).message}`
      );
      if (await this.committed(journal.getData())) {
        warn(
          `[store-replacement] Registry 与磁盘已提交 v2: transaction=${id}, ` +
          `message=${(err as Error).message}, action=finish-cleanup`
        );
        try {
          await this.finalize(journal);
          debug(`[store-replacement] 提交后清理重试完成: transaction=${id}, output=v2-committed`);
          return;
        } catch (cleanupErr) {
          error(
            `[store-replacement] 提交后清理仍未完成: transaction=${id}, ` +
            `message=${(cleanupErr as Error).message}, action=keep-v2-and-journal`
          );
          throw cleanupErr;
        }
      }
      warn(`[store-replacement] Registry 或磁盘尚未提交 v2: transaction=${id}, action=restore-old`);
      await this.rollback(journal);
      throw err;
    }
  }

  private async promoteDirectory(
    journal: StoreReplacementJournal,
    index: number,
    target: StoreReplacementTarget
  ): Promise<void> {
    if (isWindows()) {
      warn(`Windows 正在分步替换共享库，其他项目并发编译时可能短暂无法读取: ${target.targetPath}`);
      await fs.rename(target.targetPath, target.backupPath);
      await journal.updateTarget(index, { state: 'backed-up' });
      await fs.rename(target.stagingPath, target.targetPath);
      return;
    }
    // 交换前 backupPath 承载新内容，交换后同一位置就是旧目录的备份。
    await journal.updateTarget(index, { state: 'exchanging' });
    await fs.rename(target.stagingPath, target.backupPath);
    await exchangeDirectories(target.targetPath, target.backupPath);
  }

  async inspectPending(): Promise<StoreReplacementRecoveryInspection> {
    return StoreReplacementJournal.inspect(this.replacementJournalDir());
  }

  async validatePending(inspection: StoreReplacementRecoveryInspection): Promise<void> {
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 替换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) await this.validateRecoveryJournal(journal);
  }

  async recoverPending(inspection: StoreReplacementRecoveryInspection): Promise<number> {
    if (inspection.corruptedFiles.length > 0) {
      throw new Error(`Store 替换日志损坏: ${inspection.corruptedFiles.join(', ')}`);
    }
    for (const journal of inspection.journals) {
      await this.validateRecoveryJournal(journal);
      const data = journal.getData();
      const currentRoot = await resolvePhysicalStoreRoot(this.storePath);
      debug(
        `[store-replacement] 中断恢复开始: transaction=${data.id}, phase=${data.phase}, ` +
        `lib=${data.libName}, commit=${data.commit}, targets=${data.targets.length}, ` +
        `store=${currentRoot.physicalPath}`
      );
      if (await this.committed(data)) {
        await this.finalize(journal);
      } else {
        await this.rollback(journal);
      }
    }
    return inspection.journals.length;
  }

  private async validateRecoveryJournal(journal: StoreReplacementJournal): Promise<void> {
    const data = journal.getData();
    const [recordedRoot, currentRoot] = await Promise.all([
      resolvePhysicalStoreRoot(data.storePath),
      resolvePhysicalStoreRoot(this.storePath),
    ]);
    if (!pathsEqual(recordedRoot.physicalPath, currentRoot.physicalPath)) {
      error(
        `[store-replacement] 恢复目标验证失败: transaction=${data.id}, ` +
          `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}, action=stop`
      );
      throw new Error(
        `Store 替换日志目标不一致: transaction=${data.id}, ` +
          `recorded=${recordedRoot.physicalPath}, current=${currentRoot.physicalPath}`
      );
    }
    assertRecoveryIntegrityVersion(
      this.registry,
      data.libName,
      data.commit,
      data.id,
      'store-replacement'
    );
    await this.assertRecoveryLayout(data, recordedRoot);
    if (await this.committed(data)) await this.validateFinalizationSnapshot(data);
    else await this.validateRollbackSnapshot(data);
  }

  private replacementJournalDir(): string | undefined {
    return this.operationOptions.journalDir
      ? path.join(this.operationOptions.journalDir, 'replacements')
      : undefined;
  }

  /** 恢复日志中的删除和重命名目标必须仍由原 Store 的实体目录承载。 */
  private async assertRecoveryLayout(
    data: StoreReplacementJournalData,
    root: PhysicalStoreRoot
  ): Promise<void> {
    const commitRoot = path.join(data.storePath, data.libName, data.commit);
    await assertSafeWritablePath(root, commitRoot, true, 'replacement-recovery-commit');
    await assertSafeWritablePath(root, data.stagingRoot, true, 'replacement-recovery-staging');
    for (const target of data.targets) {
      await assertSafeWritablePath(
        root,
        target.targetPath,
        true,
        `replacement-recovery-target-${target.platform}`
      );
      await assertSafeWritablePath(
        root,
        target.backupPath,
        true,
        `replacement-recovery-backup-${target.platform}`
      );
    }
  }

  private async committed(data: StoreReplacementJournalData): Promise<boolean> {
    if (!data.newLibrary) {
      debug(
        `[store-replacement] 提交状态核对: transaction=${data.id}, ` +
        'result=not-committed, reason=new-library-snapshot-missing'
      );
      return false;
    }
    for (const target of data.targets) {
      if (!target.newEntry) {
        debug(
          `[store-replacement] 提交状态核对: transaction=${data.id}, ` +
          `platform=${target.platform}, result=not-committed, reason=new-entry-snapshot-missing`
        );
        return false;
      }
      const current = this.registry.getStore(
        this.registry.getStoreKey(data.libName, data.commit, target.platform)
      );
      if (!current || !replacementEntryMatches(current, target.newEntry)) {
        debug(
          `[store-replacement] 提交状态核对: transaction=${data.id}, ` +
          `platform=${target.platform}, result=not-committed, reason=registry-content-mismatch, ` +
          `differences=${describeReplacementEntryDifferences(current, target.newEntry)}`
        );
        return false;
      }
      try {
        const actual = await getDirectoryIntegrity(target.targetPath, { registeredNodeCount: target.integrity!.nodeCount });
        if (
          actual.contentHash !== target.newEntry.contentHash ||
          actual.nodeCount !== target.newEntry.nodeCount ||
          actual.fileCount !== target.newEntry.fileCount
        ) {
          debug(
            `[store-replacement] 提交状态核对: transaction=${data.id}, ` +
            `platform=${target.platform}, result=not-committed, reason=disk-content-mismatch, ` +
            `expectedHash=${target.newEntry.contentHash ?? 'missing'}, actualHash=${actual.contentHash}`
          );
          return false;
        }
      } catch (err) {
        debug(
          `[store-replacement] 提交状态核对: transaction=${data.id}, ` +
          `platform=${target.platform}, result=not-committed, reason=disk-content-unavailable, ` +
          `message=${(err as Error).message}`
        );
        return false;
      }
    }
    const currentLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const libraryMatches = currentLibrary !== undefined &&
      replacementLibraryMatches(currentLibrary, data.newLibrary);
    debug(
      `[store-replacement] 提交状态核对: transaction=${data.id}, ` +
      `result=${libraryMatches ? 'committed' : 'not-committed'}, ` +
      `reason=${libraryMatches ? 'registry-and-disk-match' : 'library-snapshot-mismatch'}, ` +
      `differences=${libraryMatches ? '{}' : describeReplacementLibraryDifferences(currentLibrary, data.newLibrary)}`
    );
    return libraryMatches;
  }

  private async rollback(journal: StoreReplacementJournal): Promise<void> {
    const data = journal.getData();
    const oldTargets = await this.validateRollbackSnapshot(data);
    for (let index = data.targets.length - 1; index >= 0; index--) {
      const target = data.targets[index];
      if (await pathExists(target.backupPath)) {
        await journal.updateTarget(index, { state: 'restoring' });
        if (!oldTargets.has(target.platform)) {
          if (!(await pathExists(target.targetPath))) {
            await fs.rename(target.backupPath, target.targetPath);
          } else if (isWindows()) {
            await fs.rename(target.targetPath, target.stagingPath);
            await fs.rename(target.backupPath, target.targetPath);
          } else {
            await exchangeDirectories(target.targetPath, target.backupPath);
          }
        }
        if (!(await this.targetMatchesOld(target))) {
          throw new Error(`Store 替换恢复后验证失败: transaction=${data.id}, platform=${target.platform}`);
        }
        if (await pathExists(target.backupPath)) {
          await fs.rename(target.backupPath, target.stagingPath);
        }
        await journal.updateTarget(index, { state: 'restored' });
        debug(
          `[store-replacement] 旧目标恢复完成: transaction=${data.id}, platform=${target.platform}, ` +
          `backup=${target.backupPath}, target=${target.targetPath}, state=restored`
        );
      } else if (new Set(['exchanging', 'backed-up', 'promoted', 'restoring']).has(target.state)) {
        await journal.updateTarget(index, { state: 'restored' });
      }
    }
    debug(
      `[store-replacement] 正在恢复 Registry: transaction=${data.id}, ` +
      `entries=${data.targets.length}, output=previous-snapshot`
    );
    await this.registry.restoreStoreReplacementAtomically(
      data.targets.map((target) => target.oldEntry),
      data.oldLibrary
    );
    debug(
      `[store-replacement] Registry 恢复返回: transaction=${data.id}, ` +
      `entries=${data.targets.length}, result=success`
    );
    for (const target of data.targets) {
      const restored = this.registry.getStore(
        this.registry.getStoreKey(data.libName, data.commit, target.platform)
      );
      if (!restored || !replacementEntryMatches(restored, target.oldEntry)) {
        error(
          `[store-replacement] Registry 恢复后验证失败: transaction=${data.id}, ` +
          `platform=${target.platform}, expectedHash=${target.oldEntry.contentHash ?? 'missing'}, ` +
          `actualHash=${restored?.contentHash ?? 'missing'}, action=keep-journal`
        );
        throw new Error(
          `Store 替换恢复后平台登记与旧快照不一致: ` +
          `transaction=${data.id}, platform=${target.platform}`
        );
      }
    }
    const restoredLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const libraryRestored = data.oldLibrary === null
      ? restoredLibrary === undefined
      : restoredLibrary !== undefined && replacementLibraryMatches(restoredLibrary, data.oldLibrary);
    if (!libraryRestored) {
      error(
        `[store-replacement] 库级登记恢复后验证失败: transaction=${data.id}, ` +
        `expected=${data.oldLibrary ? 'present' : 'missing'}, ` +
        `actual=${restoredLibrary ? 'present' : 'missing'}, action=keep-journal`
      );
      throw new Error(`Store 替换恢复后库级登记与旧快照不一致: transaction=${data.id}`);
    }
    debug(
      `[store-replacement] Registry 旧快照核验完成: transaction=${data.id}, ` +
      `entries=${data.targets.length}, library=${data.oldLibrary ? 'restored' : 'removed'}, ` +
      'action=complete-rollback'
    );
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    warn(
      `[store-replacement] 回滚完成: transaction=${data.id}, lib=${data.libName}, ` +
      `commit=${data.commit}, output=previous-snapshot-restored`
    );
  }

  private async validateRollbackSnapshot(data: StoreReplacementJournalData): Promise<Set<string>> {
    const oldTargets = new Set<string>();
    const targetMayContainNewContent = new Set(['exchanging', 'backed-up', 'promoted', 'restoring']);
    const targetWasModified = new Set([...targetMayContainNewContent, 'restored']);
    for (const target of data.targets) {
      const current = this.registry.getStore(
        this.registry.getStoreKey(data.libName, data.commit, target.platform)
      );
      const matchesOld = current !== undefined && replacementEntryMatches(current, target.oldEntry);
      const matchesNew = current !== undefined && target.newEntry !== undefined &&
        replacementEntryMatches(current, target.newEntry);
      if (!matchesOld && !matchesNew) {
        error(
          `[store-replacement] Registry 恢复前验证失败: transaction=${data.id}, ` +
          `platform=${target.platform}, ` +
          `oldDifferences=${describeReplacementEntryDifferences(current, target.oldEntry)}, ` +
          `newDifferences=${target.newEntry ? describeReplacementEntryDifferences(current, target.newEntry) : 'snapshot-missing'}, ` +
          'action=stop'
        );
        throw new Error(
          `Store 替换无法恢复，当前登记与事务快照不一致: ` +
          `transaction=${data.id}, platform=${target.platform}`
        );
      }
    }
    const currentLibrary = this.registry.getLibrary(
      this.registry.getLibraryKey(data.libName, data.commit)
    );
    const libraryMatchesOld = data.oldLibrary === null
      ? currentLibrary === undefined
      : currentLibrary !== undefined && replacementLibraryMatches(currentLibrary, data.oldLibrary);
    const libraryMatchesNew = data.newLibrary !== undefined && currentLibrary !== undefined &&
      replacementLibraryMatches(currentLibrary, data.newLibrary);
    if (!libraryMatchesOld && !libraryMatchesNew) {
      error(
        `[store-replacement] 库级登记恢复前验证失败: transaction=${data.id}, ` +
        `oldDifferences=${data.oldLibrary ? describeReplacementLibraryDifferences(currentLibrary, data.oldLibrary) : `expected-missing:actual-${currentLibrary ? 'present' : 'missing'}`}, ` +
        `newDifferences=${data.newLibrary ? describeReplacementLibraryDifferences(currentLibrary, data.newLibrary) : 'snapshot-missing'}, ` +
        'action=stop'
      );
      throw new Error(`Store 替换无法恢复，库级登记与事务快照不一致: transaction=${data.id}`);
    }
    for (const target of data.targets) {
      if (await pathExists(target.backupPath)) {
        // 进程可能在系统交换返回后、日志更新前中断。核对两侧内容，避免回滚重试再次交换。
        const originalInPlace = (target.state === 'exchanging' || target.state === 'restoring') &&
          await this.targetMatchesOld(target);
        const expectedBackup = originalInPlace ? target.integrity! : target.oldIntegrity;
        const backup = await getDirectoryIntegrity(target.backupPath, { registeredNodeCount: expectedBackup.nodeCount });
        if (originalInPlace && directoryIntegrityMatches(backup, expectedBackup)) {
          oldTargets.add(target.platform);
          debug(
            `[store-replacement] 正式目录仍为旧内容: transaction=${data.id}, ` +
            `platform=${target.platform}, state=${target.state}, action=keep-original`
          );
          continue;
        }
        if (!directoryIntegrityMatches(backup, target.oldIntegrity)) {
          error(
            `[store-replacement] 旧备份恢复前验证失败: transaction=${data.id}, ` +
            `platform=${target.platform}, backup=${target.backupPath}, ` +
            `expectedHash=${target.oldIntegrity.contentHash}, actualHash=${backup.contentHash}, ` +
            'action=keep-target-backup-and-journal'
          );
          throw new Error(
            `Store 替换旧备份身份不匹配: transaction=${data.id}, platform=${target.platform}`
          );
        }
        if (await pathExists(target.targetPath)) {
          const owned = targetMayContainNewContent.has(target.state) &&
            await this.targetMatchesNew(target);
          if (!owned) {
            error(
              `[store-replacement] 恢复位置验证失败: transaction=${data.id}, ` +
              `platform=${target.platform}, state=${target.state}, target=${target.targetPath}, ` +
              'reason=content-not-owned-by-transaction, action=keep-target-backup-and-journal'
            );
            throw new Error(
              `Store 替换恢复位置出现外部内容，已保留现场: ` +
              `transaction=${data.id}, platform=${target.platform}`
            );
          }
        }
        continue;
      }
      if (!targetWasModified.has(target.state)) continue;
      if (!(await this.targetMatchesOld(target))) {
        throw new Error(
          `Store 替换无法恢复，旧目标备份缺失且正式目录不匹配: ` +
          `transaction=${data.id}, platform=${target.platform}`
        );
      }
      debug(
        `[store-replacement] 识别已恢复目标: transaction=${data.id}, platform=${target.platform}, ` +
        `state=${target.state}, target=${target.targetPath}, action=continue-rollback`
      );
    }
    return oldTargets;
  }

  private async validateFinalizationSnapshot(data: StoreReplacementJournalData): Promise<void> {
    for (const target of data.targets) {
      if (!(await pathExists(target.backupPath))) continue;
      const backup = await getDirectoryIntegrity(target.backupPath, { registeredNodeCount: target.oldIntegrity.nodeCount });
      if (!directoryIntegrityMatches(backup, target.oldIntegrity)) {
        error(
          `[store-replacement] 提交清理停止: transaction=${data.id}, platform=${target.platform}, ` +
          `backup=${target.backupPath}, expectedHash=${target.oldIntegrity.contentHash}, ` +
          `actualHash=${backup.contentHash}, reason=backup-identity-changed, ` +
          'action=keep-v2-backup-and-journal'
        );
        throw new Error(
          `Store 替换旧备份身份不匹配: transaction=${data.id}, platform=${target.platform}`
        );
      }
    }
    await assertEmptyDirectoryOrMissing(data.stagingRoot, `store-replacement:${data.id}`);
  }

  private async targetMatchesOld(target: StoreReplacementTarget): Promise<boolean> {
    try {
      const actual = await getDirectoryIntegrity(target.targetPath, { registeredNodeCount: target.oldIntegrity.nodeCount });
      const matches = actual.integrityVersion === target.oldIntegrity.integrityVersion &&
        actual.fileCount === target.oldIntegrity.fileCount &&
        actual.nodeCount === target.oldIntegrity.nodeCount &&
        actual.contentHash === target.oldIntegrity.contentHash;
      debug(
        `[store-replacement] 旧目标核验: platform=${target.platform}, target=${target.targetPath}, ` +
        `expectedHash=${target.oldIntegrity.contentHash}, actualHash=${actual.contentHash}, ` +
        `result=${matches ? 'match' : 'mismatch'}`
      );
      return matches;
    } catch (err) {
      debug(
        `[store-replacement] 旧目标核验失败: platform=${target.platform}, target=${target.targetPath}, ` +
        `message=${(err as Error).message}, result=unavailable`
      );
      return false;
    }
  }

  private async targetMatchesNew(target: StoreReplacementTarget): Promise<boolean> {
    if (!target.integrity) return false;
    try {
      const actual = await getDirectoryIntegrity(target.targetPath, { registeredNodeCount: target.integrity.nodeCount });
      return directoryIntegrityMatches(actual, target.integrity);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  private async finalize(journal: StoreReplacementJournal): Promise<void> {
    const data = journal.getData();
    if (!(await this.committed(data))) {
      throw new Error(`Store 替换尚未完整提交，不能清理旧备份: transaction=${data.id}`);
    }
    await this.validateFinalizationSnapshot(data);
    for (const target of data.targets) {
      await fs.rm(target.backupPath, { recursive: true, force: true });
    }
    await fs.rm(data.stagingRoot, { recursive: true, force: true });
    await journal.complete();
    debug(
      `[store-replacement] 备份清理完成: transaction=${data.id}, ` +
      `targets=${data.targets.length}, output=committed`
    );
  }
}
