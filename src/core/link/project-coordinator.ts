import fs from 'fs/promises';
import path from 'path';
import * as linker from '../linker.js';
import {
  inspectGeneralProjectDirectory,
  compareManagedGeneralCopy,
  inspectMaterializedStoreReference,
  inspectPlatformProjectDirectory,
} from '../store-write-protection.js';
import {
  GENERAL_PLATFORM,
  KNOWN_PLATFORM_VALUES,
  SHARED_PLATFORM,
  getConfigDir,
  pathsEqual,
} from '../platform.js';
import { copyDir, isPathMissingError } from '../../utils/fs-utils.js';
import {
  DEFAULT_GENERAL_LAYOUT_POLICY,
  type GeneralLayoutPolicy,
} from './general-layout-policy.js';
import { debug, error, info } from '../../utils/logger.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import {
  StaleLinkedDependencyError,
  type LinkedPlatformResolutionInput,
  type LinkProjectApplyOutcome,
  type LinkProjectApplyRequest,
  type LinkProjectBatchApplyRequest,
  type LinkProjectBatchOutcome,
  type LinkProjectBatchPrepareRequest,
  type LinkProjectBatchTarget,
  type LinkProjectDirectoryStatus,
  type LinkProjectExtraPlatformCleanupRequest,
  type LinkProjectPathCleanupRequest,
  type LinkProjectPreparedBatch,
  type LinkProjectPreparedTarget,
  type LinkProjectTransaction,
} from './types.js';

function errorCauseHasCode(errorValue: unknown, codes: Set<string>): boolean {
  let current: unknown = errorValue;
  while (current instanceof Error) {
    const code = (current as NodeJS.ErrnoException).code;
    if (code && codes.has(code)) return true;
    current = current.cause;
  }
  return false;
}

function errorCauseCode(errorValue: unknown): string | undefined {
  let current: unknown = errorValue;
  while (current instanceof Error) {
    const code = (current as NodeJS.ErrnoException).code;
    if (code) return code;
    current = current.cause;
  }
  return undefined;
}

function classifyLinkedReferenceFailure(errorValue: unknown): {
  code?: string;
  classification: 'permission-error' | 'io-error' | 'program-error';
  exitCode: number;
} {
  const code = errorCauseCode(errorValue);
  if (code === 'EACCES' || code === 'EPERM') {
    return { code, classification: 'permission-error', exitCode: EXIT_CODES.NOPERM };
  }
  if (code === 'EIO') {
    return { code, classification: 'io-error', exitCode: EXIT_CODES.IOERR };
  }
  return { code, classification: 'program-error', exitCode: EXIT_CODES.SOFTWARE };
}

function linkedReferenceCommandFailure(message: string, cause: unknown): CommandFailure {
  const classification = classifyLinkedReferenceFailure(cause);
  return new CommandFailure({ exitCode: classification.exitCode, message, cause });
}

/**
 * 根据项目中的真实平台链接生成登记平台。无法证明属于当前 Store 版本的目录被视为陈旧引用，
 * 权限、磁盘和程序错误则保留为命令失败，避免调用方误删仍可能有效的历史引用。
 */
export async function resolveLinkedPlatforms(
  input: LinkedPlatformResolutionInput
): Promise<string[]> {
  const { libName, commit, localPath, storeCommitPath } = input;
  debug(
    `[link-project] 真实平台核对开始: lib=${libName}, commit=${commit}, ` +
      `local=${localPath}, store=${storeCommitPath}`
  );
  try {
    const stat = await fs.lstat(localPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new StaleLinkedDependencyError(
        `项目库应为包含平台链接的物理目录: ` +
          `isDirectory=${stat.isDirectory()}, isSymbolicLink=${stat.isSymbolicLink()}`
      );
    }
    const entries = await fs.readdir(localPath, { withFileTypes: true });
    const linkedPlatforms: string[] = [];
    for (const entry of entries) {
      if (!KNOWN_PLATFORM_VALUES.includes(entry.name)) continue;
      const entryPath = path.join(localPath, entry.name);
      if (!entry.isSymbolicLink()) {
        throw new StaleLinkedDependencyError(
          `平台项不是符号链接: platform=${entry.name}, path=${entryPath}`
        );
      }
      const rawTarget = await fs.readlink(entryPath);
      const target = path.resolve(localPath, rawTarget);
      const expectedTarget = path.join(storeCommitPath, entry.name);
      const expectedTargetStat = await fs.lstat(expectedTarget);
      if (!expectedTargetStat.isDirectory() || expectedTargetStat.isSymbolicLink()) {
        throw new StaleLinkedDependencyError(
          `Store 平台目标不是实体目录: platform=${entry.name}, expected=${expectedTarget}, ` +
            `isDirectory=${expectedTargetStat.isDirectory()}, ` +
            `isSymbolicLink=${expectedTargetStat.isSymbolicLink()}`
        );
      }
      if (!pathsEqual(target, expectedTarget)) {
        throw new StaleLinkedDependencyError(
          `平台链接目标不属于当前 Store 版本: platform=${entry.name}, ` +
            `path=${entryPath}, target=${target}, expected=${expectedTarget}`
        );
      }
      linkedPlatforms.push(entry.name);
      debug(
        `[link-project] 真实平台链接确认: lib=${libName}, commit=${commit}, ` +
          `platform=${entry.name}, path=${entryPath}, target=${target}, ` +
          'storeTargetState=physical-directory'
      );
    }
    if (linkedPlatforms.length === 0) {
      throw new StaleLinkedDependencyError('项目目录中没有指向当前 Store 版本的平台链接');
    }
    const resolved = [...new Set(linkedPlatforms)];
    debug(
      `[link-project] 真实平台核对完成: lib=${libName}, commit=${commit}, ` +
        `platforms=${resolved.join(',')}, output=verified`
    );
    return resolved;
  } catch (err) {
    const message =
      `无法确认项目真实平台: lib=${libName}, commit=${commit}, local=${localPath}, ` +
      `store=${storeCommitPath}, detail=${(err as Error).message}`;
    const stale =
      err instanceof StaleLinkedDependencyError ||
      errorCauseHasCode(err, new Set(['ENOENT', 'ENOTDIR']));
    const failure = classifyLinkedReferenceFailure(err);
    debug(
      `[link-project] 真实平台核对未通过: ${message}, ` +
        `classification=${stale ? 'stale-link' : failure.classification}, ` +
        `code=${failure.code ?? 'none'}, ` +
        `action=${stale ? 'let-caller-remove-previous-reference-or-stop' : 'propagate-and-stop'}`
    );
    if (stale) throw new StaleLinkedDependencyError(message, { cause: err });
    throw linkedReferenceCommandFailure(message, err);
  }
}

/** 核对平台链接或 General 受管副本的真实 Store 来源。 */
export async function resolveLinkedDependencyPlatforms(
  input: LinkedPlatformResolutionInput & { isGeneral: boolean }
): Promise<string[]> {
  if (!input.isGeneral) return resolveLinkedPlatforms(input);

  const expectedTarget = path.join(input.storeCommitPath, SHARED_PLATFORM);
  debug(
    `[link-project] General 来源核对开始: lib=${input.libName}, commit=${input.commit}, ` +
      `local=${input.localPath}, expected=${expectedTarget}`
  );
  let status: Awaited<ReturnType<typeof linker.getPathStatus>> | 'unresolved' = 'unresolved';
  let materializedInspection:
    | Awaited<ReturnType<typeof inspectMaterializedStoreReference>>
    | undefined;
  try {
    status = await linker.getPathStatus(input.localPath, expectedTarget);
    materializedInspection =
      status === 'directory'
        ? await inspectMaterializedStoreReference(input.localPath, expectedTarget)
        : undefined;
  } catch (err) {
    const failure = classifyLinkedReferenceFailure(err);
    debug(
      `[link-project] General 链接核对异常: lib=${input.libName}, commit=${input.commit}, ` +
        `local=${input.localPath}, expected=${expectedTarget}, status=${status}, ` +
        `classification=${failure.classification}, code=${failure.code ?? 'none'}, ` +
        `finalExitCode=${failure.exitCode}, detail=${(err as Error).message}, ` +
        'action=propagate-and-stop'
    );
    throw linkedReferenceCommandFailure(
      `无法核对项目 General 引用: lib=${input.libName}, commit=${input.commit}, ` +
        `local=${input.localPath}, expected=${expectedTarget}, detail=${(err as Error).message}`,
      err
    );
  }
  const materialized = materializedInspection?.state === 'managed-copy';
  if (status !== 'linked' && !materialized) {
    const message =
      `无法确认项目 General 引用: lib=${input.libName}, commit=${input.commit}, ` +
      `local=${input.localPath}, expected=${expectedTarget}, status=${status}, ` +
      `reason=${
        materializedInspection?.state === 'stale'
          ? materializedInspection.reason
          : 'path-status'
      }`;
    debug(
      `[link-project] General 来源核对未通过: ${message}, ` +
        'classification=stale-link, action=let-caller-remove-previous-reference-or-stop'
    );
    throw new StaleLinkedDependencyError(message);
  }
  debug(
    `[link-project] General 来源核对完成: lib=${input.libName}, commit=${input.commit}, ` +
      `local=${input.localPath}, status=${status}, materialized=${materialized}, ` +
      `platform=${GENERAL_PLATFORM}, output=verified`
  );
  return [GENERAL_PLATFORM];
}

/** 顶层和嵌套依赖共用的项目目录分类规则。 */
export async function classifyLinkStatus(
  localPath: string,
  storeCommitPath: string,
  isGeneral: boolean,
  existingPlatforms: string[],
  generalLayoutPolicy: GeneralLayoutPolicy = DEFAULT_GENERAL_LAYOUT_POLICY
): Promise<LinkProjectDirectoryStatus> {
  if (isGeneral) {
    const expectedTarget = path.join(storeCommitPath, SHARED_PLATFORM);
    const libName = path.basename(path.dirname(storeCommitPath));
    const commit = path.basename(storeCommitPath);
    const mode = generalLayoutPolicy.modeFor(libName);
    const inspection = await inspectGeneralProjectDirectory(localPath, expectedTarget);
    debug(
      `[link-project] General 项目目录分类: local=${localPath}, source=${expectedTarget}, ` +
        `state=${inspection.state}, actualSource=${inspection.actualSourcePath ?? 'none'}, ` +
        `layoutMode=${mode}`
    );
    switch (inspection.state) {
      case 'managed-copy': {
        if (mode !== 'soft') return 'linked';
        // 换成 Store 链接会丢弃副本内容；有本地修改或新增文件时按冲突处理，需授权后先备份。
        const comparison = await compareManagedGeneralCopy(localPath, expectedTarget);
        if (comparison.identical) return 'relink';
        if (
          await generalLayoutPolicy.resolveConflict({
            libName,
            commit,
            localPath,
            reason: comparison.reason,
          })
        ) {
          return 'relink';
        }
        error(
          `[link-project] General 受管副本有本地修改: local=${localPath}, source=${expectedTarget}, ` +
            `reason=${comparison.reason}, layoutMode=soft, action=keep-and-stop`
        );
        const hint = generalLayoutPolicy.conflictHint();
        throw new Error(
          `${libName} 的项目副本有本地修改，已保留并停止换成 Store 链接: ${localPath}` +
            `（${comparison.reason}）` +
            (hint ? `；${hint}` : '')
        );
      }
      case 'legacy-store-link':
        // 指向当前 Store 的符号链接只有在显式要求 --hard 时才转成实体副本。
        return mode === 'hard' ? 'relink' : 'linked';
      case 'managed-copy-other-source':
      case 'foreign-link':
        return 'relink';
      case 'missing':
        return 'link_new';
      case 'unmanaged-identical-copy':
        debug(
          `[link-project] General 项目目录与 Store 一致但缺少标记: local=${localPath}, ` +
            `source=${expectedTarget}, classification=relink, action=adopt-via-transaction`
        );
        return 'relink';
      case 'physical-directory':
      case 'other-node': {
        if (
          inspection.state === 'physical-directory' &&
          (await generalLayoutPolicy.resolveConflict({
            libName,
            commit,
            localPath,
            reason: inspection.reason,
          }))
        ) {
          return 'relink';
        }
        error(
          `[link-project] General 项目目录分类冲突: local=${localPath}, ` +
            `source=${expectedTarget}, state=${inspection.state}, ` +
            `reason=${inspection.reason ?? 'none'}, action=keep-and-stop`
        );
        const hint =
          inspection.state === 'physical-directory' ? generalLayoutPolicy.conflictHint() : undefined;
        throw new Error(
          `项目依赖路径包含未受管内容，已保留并停止 General 链接: ${localPath}` +
            (inspection.reason ? `（${inspection.reason}）` : '') +
            (hint ? `；${hint}` : '')
        );
      }
    }
  }

  let allLinked = true;
  let hasBrokenOrWrong = false;
  let checkedCount = 0;
  for (const platform of existingPlatforms) {
    const status = await linker.getPathStatus(
      path.join(localPath, platform),
      path.join(storeCommitPath, platform)
    );
    checkedCount++;
    if (status !== 'linked') {
      allLinked = false;
      if (status === 'wrong_link' || status === 'broken_link') hasBrokenOrWrong = true;
    }
  }
  if (checkedCount > 0 && allLinked) {
    const inspection = await inspectPlatformProjectDirectory(
      localPath,
      storeCommitPath,
      existingPlatforms
    );
    if (inspection.state === 'managed-platform-container-stale') {
      debug(
        `[link-project] 平台共享视图陈旧: local=${localPath}, source=${storeCommitPath}, ` +
          `platforms=${existingPlatforms.join(',')}, reason=${inspection.reason}, ` +
          'classification=relink, action=refresh-shared-content'
      );
      return 'relink';
    }
    return 'linked';
  }
  if (hasBrokenOrWrong) return 'relink';
  try {
    await fs.lstat(localPath);
    return 'replace';
  } catch (err) {
    if (isPathMissingError(err)) return 'link_new';
    throw err;
  }
}

function batchTargetMatchesDirection(
  target: LinkProjectBatchTarget,
  direction: LinkProjectBatchPrepareRequest['direction']
): boolean {
  return target.direction === direction;
}

/**
 * 统一项目目录的事务准备和写入。协调器不提交事务，也不操作 Store 或 Registry。
 */
export class LinkProjectCoordinator {
  private writeTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly transaction: LinkProjectTransaction,
    private readonly generalLayoutPolicy: GeneralLayoutPolicy = DEFAULT_GENERAL_LAYOUT_POLICY
  ) {}

  /**
   * 覆盖有本地修改的目录前，复制一份到 `~/.tanmi-dock/backups`。事务备份会随提交删除，
   * 这里的备份不随事务清理，供用户事后找回。
   */
  private async backupLocalModifications(request: {
    requestId: string;
    libName: string;
    commit: string;
    projectRoot: string;
    targetPath: string;
  }): Promise<void> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const relative = path.relative(request.projectRoot, request.targetPath);
    const projectLabel = path.basename(request.projectRoot) || 'project';
    const backupPath = path.join(
      getConfigDir(),
      'backups',
      `${stamp}-${this.transaction.id}`,
      projectLabel,
      relative.startsWith('..') || path.isAbsolute(relative) ? request.libName : relative
    );
    await copyDir(request.targetPath, backupPath, { preserveSymlinks: true });
    info(`已备份本地修改: ${request.libName} -> ${backupPath}`);
    debug(
      `[link-project] 本地修改备份完成: request=${request.requestId}, lib=${request.libName}, ` +
        `commit=${request.commit}, local=${request.targetPath}, backup=${backupPath}, ` +
        'output=backed-up'
    );
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeTail.then(operation, operation);
    this.writeTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  apply(request: LinkProjectApplyRequest): Promise<LinkProjectApplyOutcome> {
    return this.enqueueWrite(() => this.applyInternal(request));
  }

  private async applyInternal(request: LinkProjectApplyRequest): Promise<LinkProjectApplyOutcome> {
    const sourcePath = request.layout === 'general'
      ? request.storeSharedPath
      : request.storeCommitPath;
    const requestedPlatforms = request.layout === 'general'
      ? GENERAL_PLATFORM
      : request.platforms.join(',') || 'none';
    debug(
      `[link-project] 单目标处理开始: request=${request.requestId}, stage=${request.stage}, ` +
        `transaction=${this.transaction.id}, project=${request.projectHash ?? request.projectRoot}, ` +
        `lib=${request.libName}, commit=${request.commit}, ` +
        `linkedPath=${request.linkedPath ?? 'none'}, layout=${request.layout}, ` +
        `replacementAuthorization=${request.layout === 'general' ? request.replacementAuthorization ?? 'none' : 'not-applicable'}, ` +
        `refreshSharedContent=${request.layout === 'platform' ? request.refreshSharedContent ?? false : false}, ` +
        `local=${request.targetPath}, source=${sourcePath}, platforms=${requestedPlatforms}`
    );
    try {
      if (request.layout === 'platform' && request.platforms.length === 0) {
        throw new Error(
          `平台链接请求缺少目标平台，拒绝处理项目目录: request=${request.requestId}, ` +
            `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}`
        );
      }
      if (request.layout === 'general') {
        const inspection = await inspectGeneralProjectDirectory(
          request.targetPath,
          request.storeSharedPath
        );
        debug(
          `[link-project] 单目标检查完成: request=${request.requestId}, layout=general, ` +
            `local=${request.targetPath}, source=${request.storeSharedPath}, ` +
            `state=${inspection.state}, actualSource=${inspection.actualSourcePath ?? 'none'}`
        );
        const mode = this.generalLayoutPolicy.modeFor(request.libName);
        const retained =
          (inspection.state === 'managed-copy' && mode !== 'soft') ||
          (inspection.state === 'legacy-store-link' && mode !== 'hard');
        if (retained) {
          debug(
            `[link-project] 单目标保持不变: request=${request.requestId}, layout=general, ` +
              `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
              `linkedPlatforms=${GENERAL_PLATFORM}, layoutMode=${mode}, ` +
              `output=${inspection.state === 'managed-copy' ? 'managed-copy' : 'store-link'}`
          );
          return {
            status: 'completed',
            requestId: request.requestId,
            layout: 'general',
            targetPath: request.targetPath,
            linkedPlatforms: [GENERAL_PLATFORM],
            previousState: inspection.state,
            changed: false,
          };
        }
        const softReplacesManagedCopy = inspection.state === 'managed-copy' && mode === 'soft';
        const overwriteAuthorized =
          (inspection.state === 'physical-directory' || softReplacesManagedCopy) &&
          this.generalLayoutPolicy.isOverwriteAuthorized(request.targetPath);
        if (softReplacesManagedCopy && !overwriteAuthorized) {
          const comparison = await compareManagedGeneralCopy(
            request.targetPath,
            request.storeSharedPath
          );
          if (!comparison.identical) {
            throw new Error(
              `${request.libName} 的项目副本有本地修改，已保留并停止换成 Store 链接: ` +
                `${request.targetPath}（${comparison.reason}）`
            );
          }
        }
        if (
          (inspection.state === 'physical-directory' || inspection.state === 'other-node') &&
          request.replacementAuthorization !== 'verified-local-absorb' &&
          !overwriteAuthorized
        ) {
          throw new Error(
            `项目依赖路径包含未受管内容，已保留并停止 General 链接: ${request.targetPath}` +
              (inspection.reason ? `（${inspection.reason}）` : '')
          );
        }
        if (inspection.state === 'other-node') {
          throw new Error(`本地吸收结果不是目录，拒绝创建 General 项目副本: ${request.targetPath}`);
        }
        if (overwriteAuthorized && request.replacementAuthorization !== 'verified-local-absorb') {
          await this.backupLocalModifications(request);
        }
        await this.transaction.preparePathReplacement(
          request.targetPath,
          request.storeSharedPath
        );
        if (mode === 'soft') {
          await linker.linkGeneralSoft(request.targetPath, request.storeSharedPath);
        } else {
          await linker.linkGeneral(request.targetPath, request.storeSharedPath);
        }
        const storeCommitPath = path.dirname(request.storeSharedPath);
        const linkedPlatforms = await resolveLinkedDependencyPlatforms({
          libName: request.libName,
          commit: request.commit,
          localPath: request.targetPath,
          storeCommitPath,
          isGeneral: true,
        });
        debug(
          `[link-project] 单目标处理完成: request=${request.requestId}, layout=general, ` +
            `local=${request.targetPath}, previousState=${inspection.state}, layoutMode=${mode}, ` +
            `linkedPlatforms=${linkedPlatforms.join(',')}, ` +
            `output=${mode === 'soft' ? 'store-link' : 'managed-copy'}`
        );
        return {
          status: 'completed',
          requestId: request.requestId,
          layout: 'general',
          targetPath: request.targetPath,
          linkedPlatforms,
          previousState: inspection.state,
          changed: true,
        };
      }

      const previousState = await classifyLinkStatus(
        request.targetPath,
        request.storeCommitPath,
        false,
        request.platforms
      );
      const platformInspection = await inspectPlatformProjectDirectory(
        request.targetPath,
        request.storeCommitPath,
        request.platforms
      );
      const platformLinksCurrent = (await Promise.all(
        request.platforms.map((platform) => linker.getPathStatus(
          path.join(request.targetPath, platform),
          path.join(request.storeCommitPath, platform)
        ))
      )).every((status) => status === 'linked');
      // 共享内容刷新只能作用于仍然指向当前 Store 提交的平台容器。
      // 版本切换或错误平台链接必须走完整替换，不能把旧平台链接与新共享内容拼在一起。
      const sharedRefreshRequired =
        platformInspection.state === 'managed-platform-container-stale' ||
        (request.refreshSharedContent === true && platformLinksCurrent);
      if (previousState === 'linked' && !sharedRefreshRequired) {
        const linkedPlatforms = await resolveLinkedPlatforms({
          libName: request.libName,
          commit: request.commit,
          localPath: request.targetPath,
          storeCommitPath: request.storeCommitPath,
        });
        debug(
          `[link-project] 单目标保持不变: request=${request.requestId}, layout=platform, ` +
            `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
            `linkedPlatforms=${linkedPlatforms.join(',')}, output=managed-platform-container`
        );
        return {
          status: 'completed',
          requestId: request.requestId,
          layout: 'platform',
          targetPath: request.targetPath,
          linkedPlatforms,
          previousState,
          changed: false,
        };
      }
      if (
        sharedRefreshRequired &&
        platformLinksCurrent &&
        (previousState === 'linked' ||
          platformInspection.state === 'managed-platform-container-stale')
      ) {
        debug(
          `[link-project] 共享内容刷新: request=${request.requestId}, stage=${request.stage}, ` +
            `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
            `source=${request.storeCommitPath}, state=${previousState}, ` +
            `reason=${request.refreshSharedContent ? 'store-shared-content-replaced' : platformInspection.reason}, ` +
            'action=refresh-managed-shared-view'
        );
        await linker.refreshPlatformSharedContent(
          request.targetPath,
          request.storeCommitPath,
          this.transaction
        );
        const refreshedInspection = await inspectPlatformProjectDirectory(
          request.targetPath,
          request.storeCommitPath,
          request.platforms,
          this.transaction.getActiveArtifactPaths(request.targetPath)
        );
        if (refreshedInspection.state !== 'managed-platform-container') {
          throw new Error(
            `项目共享内容刷新后状态异常: ${request.targetPath}; ` +
              `state=${refreshedInspection.state}; reason=${refreshedInspection.reason ?? 'unknown'}`
          );
        }
        const linkedPlatforms = await resolveLinkedPlatforms({
          libName: request.libName,
          commit: request.commit,
          localPath: request.targetPath,
          storeCommitPath: request.storeCommitPath,
        });
        debug(
          `[link-project] 共享内容刷新完成: request=${request.requestId}, stage=${request.stage}, ` +
            `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
            `linkedPlatforms=${linkedPlatforms.join(',')}, state=${refreshedInspection.state}, ` +
            'output=managed-platform-container'
        );
        return {
          status: 'completed',
          requestId: request.requestId,
          layout: 'platform',
          targetPath: request.targetPath,
          linkedPlatforms,
          previousState,
          changed: true,
        };
      }
      await this.transaction.preparePathReplacement(
        request.targetPath,
        request.storeCommitPath
      );
      await linker.linkLib(request.targetPath, request.storeCommitPath, request.platforms);
      const linkedPlatforms = await resolveLinkedPlatforms({
        libName: request.libName,
        commit: request.commit,
        localPath: request.targetPath,
        storeCommitPath: request.storeCommitPath,
      });
      debug(
        `[link-project] 单目标处理完成: request=${request.requestId}, layout=platform, ` +
          `local=${request.targetPath}, requested=${request.platforms.join(',')}, ` +
          `linkedPlatforms=${linkedPlatforms.join(',')}, previousState=${previousState}, ` +
          'output=managed-platform-container'
      );
      return {
        status: 'completed',
        requestId: request.requestId,
        layout: 'platform',
        targetPath: request.targetPath,
        linkedPlatforms,
        previousState,
        changed: true,
      };
    } catch (err) {
      debug(
        `[link-project] 单目标处理失败: request=${request.requestId}, stage=${request.stage}, ` +
          `transaction=${this.transaction.id}, layout=${request.layout}, ` +
          `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
          `source=${sourcePath}, platforms=${requestedPlatforms}, ` +
          `code=${(err as NodeJS.ErrnoException).code ?? 'none'}, ` +
          `message=${(err as Error).message}, action=stop-and-rollback`
      );
      throw err;
    }
  }

  prepareBatch(request: LinkProjectBatchPrepareRequest): Promise<LinkProjectPreparedBatch> {
    return this.enqueueWrite(() => this.prepareBatchInternal(request));
  }

  private async prepareBatchInternal(
    request: LinkProjectBatchPrepareRequest
  ): Promise<LinkProjectPreparedBatch> {
    debug(
      `[link-project] 批量目录预检开始: request=${request.requestId}, stage=${request.stage}, ` +
        `transaction=${this.transaction.id}, direction=${request.direction}, ` +
        `libraries=${[...new Set(request.targets.map((target) => `${target.libName}@${target.commit}`))].join(',') || 'none'}, ` +
        `projects=${request.targets.map((target) => target.projectHash).join(',') || 'none'}, ` +
        `links=${request.targets.length}, state=preflighting`
    );
    const preparedTargets: LinkProjectPreparedTarget[] = [];
    try {
      if (!request.targets.every((target) => batchTargetMatchesDirection(target, request.direction))) {
        throw new Error(`项目目录批次方向与目标不一致: request=${request.requestId}`);
      }
      // 必须先完成全部只读检查，任一目标异常时不允许提前登记事务备份。
      for (const target of request.targets) {
        if (target.direction === 'platform-to-general') {
          const generalInspection = await inspectGeneralProjectDirectory(
            target.targetPath,
            target.expectedSharedPath
          );
          let inputState: string = generalInspection.state;
          let action: LinkProjectPreparedTarget['action'];
          if (generalInspection.state === 'managed-copy') {
            action = 'retain-managed-copy';
          } else if (generalInspection.state === 'physical-directory') {
            const platformInspection = await inspectPlatformProjectDirectory(
              target.targetPath,
              target.storeCommitPath,
              target.oldPlatforms
            );
            inputState = platformInspection.state;
            if (
              platformInspection.state !== 'managed-platform-container' &&
              platformInspection.state !== 'managed-platform-container-stale'
            ) {
              throw new Error(
                `项目依赖路径包含未受管内容，已保留并停止 Store 布局转换: ` +
                  `${target.targetPath}`
              );
            }
            action = 'replace';
          } else if (generalInspection.state === 'other-node') {
            throw new Error(
              `项目依赖路径包含未受管内容，已保留并停止 Store 布局转换: ` +
                `${target.targetPath}`
            );
          } else {
            action = 'replace';
          }
          preparedTargets.push({
            libName: target.libName,
            commit: target.commit,
            projectRoot: target.projectRoot,
            projectHash: target.projectHash,
            linkedPath: target.linkedPath,
            targetPath: target.targetPath,
            action,
            inputState,
            transactionSource: target.expectedSharedPath,
            platforms: [],
          });
        } else {
          if (target.platforms.length === 0) {
            throw new Error(
              `平台布局转换目标缺少平台，拒绝准备项目目录: request=${request.requestId}, ` +
                `project=${target.projectHash}, lib=${target.libName}, commit=${target.commit}, ` +
                `local=${target.targetPath}`
            );
          }
          const inspection = await inspectGeneralProjectDirectory(
            target.targetPath,
            target.oldSharedPath
          );
          if (
            inspection.state !== 'managed-copy' &&
            inspection.state !== 'legacy-store-link' &&
            inspection.state !== 'unmanaged-identical-copy' &&
            inspection.state !== 'missing'
          ) {
            throw new Error(
              `项目依赖路径包含未受管内容，已保留并停止平台布局转换: ` +
                `${target.targetPath}`
            );
          }
          preparedTargets.push({
            libName: target.libName,
            commit: target.commit,
            projectRoot: target.projectRoot,
            projectHash: target.projectHash,
            linkedPath: target.linkedPath,
            targetPath: target.targetPath,
            action: 'replace',
            inputState: inspection.state,
            transactionSource: target.oldSharedPath,
            platforms: [...target.platforms],
          });
        }
        const prepared = preparedTargets.at(-1)!;
        debug(
          `[link-project] 批量目录预检完成: request=${request.requestId}, ` +
            `project=${prepared.projectHash}, linkedPath=${prepared.linkedPath}, ` +
            `lib=${prepared.libName}, commit=${prepared.commit}, ` +
            `local=${prepared.targetPath}, inputState=${prepared.inputState}, ` +
            `action=${prepared.action}, platforms=${prepared.platforms.join(',') || 'general'}`
        );
      }

      const roots = [...new Set(preparedTargets.map((target) => target.projectRoot))];
      await this.transaction.allowProjectRoots(roots);
      debug(
        `[link-project] 批量项目范围授权完成: request=${request.requestId}, ` +
          `transaction=${this.transaction.id}, roots=${roots.join(',') || 'none'}`
      );
      for (const target of preparedTargets) {
        if (target.action === 'retain-managed-copy') continue;
        await this.transaction.preparePathReplacement(
          target.targetPath,
          target.transactionSource
        );
        debug(
          `[link-project] 批量目录备份完成: request=${request.requestId}, ` +
            `project=${target.projectHash}, linkedPath=${target.linkedPath}, ` +
            `lib=${target.libName}, commit=${target.commit}, ` +
            `local=${target.targetPath}, inputState=${target.inputState}, ` +
            `transaction=${this.transaction.id}, state=backed-up`
        );
      }
      debug(
        `[link-project] 批量目录准备完成: request=${request.requestId}, ` +
          `direction=${request.direction}, transaction=${this.transaction.id}, ` +
          `links=${preparedTargets.length}, ` +
          `backups=${preparedTargets.filter((target) => target.action !== 'retain-managed-copy').length}, ` +
          'output=prepared'
      );
      return {
        requestId: request.requestId,
        stage: request.stage,
        direction: request.direction,
        targets: preparedTargets,
      };
    } catch (err) {
      error(
        `[link-project] 批量目录准备失败: request=${request.requestId}, stage=${request.stage}, ` +
          `transaction=${this.transaction.id}, direction=${request.direction}, ` +
          `libraries=${[...new Set(request.targets.map((target) => `${target.libName}@${target.commit}`))].join(',') || 'none'}, ` +
          `checked=${preparedTargets.length}, total=${request.targets.length}, ` +
          `code=${(err as NodeJS.ErrnoException).code ?? 'none'}, ` +
          `message=${(err as Error).message}, action=stop-and-rollback`
      );
      throw err;
    }
  }

  applyPreparedBatch(request: LinkProjectBatchApplyRequest): Promise<LinkProjectBatchOutcome> {
    return this.enqueueWrite(() => this.applyPreparedBatchInternal(request));
  }

  private async applyPreparedBatchInternal(
    request: LinkProjectBatchApplyRequest
  ): Promise<LinkProjectBatchOutcome> {
    const { prepared, sourcePath } = request;
    debug(
      `[link-project] 批量目录执行开始: request=${prepared.requestId}, stage=${prepared.stage}, ` +
        `transaction=${this.transaction.id}, direction=${prepared.direction}, ` +
        `libraries=${[...new Set(prepared.targets.map((target) => `${target.libName}@${target.commit}`))].join(',') || 'none'}, ` +
        `source=${sourcePath}, links=${prepared.targets.length}, state=applying`
    );
    const outcomes: LinkProjectBatchOutcome['targets'] = [];
    try {
      // 执行来源必须与预检时记录的 Store 身份一致，避免项目链接与 Registry 身份分离。
      for (const target of prepared.targets) {
        const expectedSource = prepared.direction === 'platform-to-general'
          ? target.transactionSource
          : path.dirname(target.transactionSource);
        if (!pathsEqual(sourcePath, expectedSource)) {
          throw new Error(
            `项目目录批次来源与预检不一致: request=${prepared.requestId}, ` +
              `direction=${prepared.direction}, project=${target.projectHash}, ` +
              `lib=${target.libName}, commit=${target.commit}, ` +
              `expected=${expectedSource}, actual=${sourcePath}`
          );
        }
      }
      for (const target of prepared.targets) {
        if (prepared.direction === 'platform-to-general') {
          if (target.action !== 'retain-managed-copy') {
            await linker.linkGeneral(target.targetPath, sourcePath);
          }
          const storeCommitPath = path.dirname(sourcePath);
          const linkedPlatforms = await resolveLinkedDependencyPlatforms({
            libName: target.libName,
            commit: target.commit,
            localPath: target.targetPath,
            storeCommitPath,
            isGeneral: true,
          });
          outcomes.push({
            projectHash: target.projectHash,
            linkedPath: target.linkedPath,
            targetPath: target.targetPath,
            linkedPlatforms,
            changed: target.action !== 'retain-managed-copy',
          });
        } else {
          await linker.linkLib(target.targetPath, sourcePath, target.platforms);
          const linkedPlatforms = await resolveLinkedPlatforms({
            libName: target.libName,
            commit: target.commit,
            localPath: target.targetPath,
            storeCommitPath: sourcePath,
          });
          outcomes.push({
            projectHash: target.projectHash,
            linkedPath: target.linkedPath,
            targetPath: target.targetPath,
            linkedPlatforms,
            changed: true,
          });
        }
        const outcome = outcomes.at(-1)!;
        debug(
          `[link-project] 批量目录目标完成: request=${prepared.requestId}, ` +
            `project=${outcome.projectHash}, linkedPath=${outcome.linkedPath}, ` +
            `lib=${target.libName}, commit=${target.commit}, ` +
            `local=${outcome.targetPath}, linkedPlatforms=${outcome.linkedPlatforms.join(',')}, ` +
            `changed=${outcome.changed}, output=verified`
        );
      }
      debug(
        `[link-project] 批量目录执行完成: request=${prepared.requestId}, ` +
          `direction=${prepared.direction}, ` +
          `libraries=${[...new Set(prepared.targets.map((target) => `${target.libName}@${target.commit}`))].join(',') || 'none'}, ` +
          `links=${outcomes.length}, output=completed`
      );
      return {
        status: 'completed',
        requestId: prepared.requestId,
        direction: prepared.direction,
        targets: outcomes,
      };
    } catch (err) {
      error(
        `[link-project] 批量目录执行失败: request=${prepared.requestId}, stage=${prepared.stage}, ` +
          `transaction=${this.transaction.id}, direction=${prepared.direction}, ` +
          `libraries=${[...new Set(prepared.targets.map((target) => `${target.libName}@${target.commit}`))].join(',') || 'none'}, ` +
          `completed=${outcomes.length}, total=${prepared.targets.length}, source=${sourcePath}, ` +
          `code=${(err as NodeJS.ErrnoException).code ?? 'none'}, ` +
          `message=${(err as Error).message}, action=stop-and-rollback`
      );
      throw err;
    }
  }

  cleanupExtraPlatforms(request: LinkProjectExtraPlatformCleanupRequest): Promise<void> {
    return this.enqueueWrite(async () => {
      debug(
        `[link-project] 额外平台清理开始: request=${request.requestId}, stage=${request.stage}, ` +
          `transaction=${this.transaction.id}, project=${request.projectRoot}, ` +
          `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
          `desired=${request.desiredPlatforms.join(',') || 'none'}`
      );
      try {
        await linker.cleanupLocalExtraPlatforms(
          request.targetPath,
          request.desiredPlatforms,
          async (entryPath) => {
            await this.transaction.preparePathReplacement(
              entryPath,
              'extra-platform-cleanup'
            );
          }
        );
        debug(
          `[link-project] 额外平台清理完成: request=${request.requestId}, ` +
            `lib=${request.libName}, commit=${request.commit}, ` +
            `local=${request.targetPath}, output=completed`
        );
      } catch (err) {
        error(
          `[link-project] 额外平台清理失败: request=${request.requestId}, ` +
            `stage=${request.stage}, transaction=${this.transaction.id}, ` +
            `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
            `code=${(err as NodeJS.ErrnoException).code ?? 'none'}, ` +
            `message=${(err as Error).message}, action=stop-and-rollback`
        );
        throw err;
      }
    });
  }

  cleanupEmptyDirectory(request: LinkProjectPathCleanupRequest): Promise<boolean> {
    return this.enqueueWrite(async () => {
      debug(
        `[link-project] 空目录清理检查: request=${request.requestId}, stage=${request.stage}, ` +
          `transaction=${this.transaction.id}, project=${request.projectRoot}, ` +
          `lib=${request.libName}, commit=${request.commit}, ` +
          `local=${request.targetPath}, reason=${request.reason}`
      );
      try {
        const stat = await fs.lstat(request.targetPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          debug(
            `[link-project] 空目录清理完成: request=${request.requestId}, ` +
              `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
              'output=kept-non-directory'
          );
          return false;
        }
        const entries = await fs.readdir(request.targetPath);
        if (entries.length > 0) {
          debug(
            `[link-project] 空目录清理完成: request=${request.requestId}, ` +
              `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
              `entries=${entries.length}, output=kept-non-empty`
          );
          return false;
        }
        await this.transaction.preparePathReplacement(request.targetPath, request.reason);
        await fs.rm(request.targetPath, { recursive: true, force: true });
        debug(
          `[link-project] 空目录清理完成: request=${request.requestId}, ` +
            `lib=${request.libName}, commit=${request.commit}, ` +
            `local=${request.targetPath}, output=removed`
        );
        return true;
      } catch (err) {
        if (isPathMissingError(err)) {
          debug(
            `[link-project] 空目录清理完成: request=${request.requestId}, ` +
              `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
              'output=already-missing'
          );
          return false;
        }
        error(
          `[link-project] 空目录清理失败: request=${request.requestId}, ` +
            `stage=${request.stage}, transaction=${this.transaction.id}, ` +
            `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
            `code=${(err as NodeJS.ErrnoException).code ?? 'none'}, ` +
            `message=${(err as Error).message}, action=stop-and-rollback`
        );
        throw err;
      }
    });
  }

  removeProjectPath(request: LinkProjectPathCleanupRequest): Promise<boolean> {
    return this.enqueueWrite(async () => {
      debug(
        `[link-project] 项目目录删除开始: request=${request.requestId}, stage=${request.stage}, ` +
          `transaction=${this.transaction.id}, project=${request.projectRoot}, ` +
          `lib=${request.libName}, commit=${request.commit}, ` +
          `local=${request.targetPath}, reason=${request.reason}`
      );
      try {
        await fs.lstat(request.targetPath);
        await this.transaction.preparePathReplacement(request.targetPath, request.reason);
        await fs.rm(request.targetPath, { recursive: true, force: true });
        debug(
          `[link-project] 项目目录删除完成: request=${request.requestId}, ` +
            `lib=${request.libName}, commit=${request.commit}, ` +
            `local=${request.targetPath}, output=removed`
        );
        return true;
      } catch (err) {
        if (isPathMissingError(err)) {
          debug(
            `[link-project] 项目目录删除完成: request=${request.requestId}, ` +
              `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
              'output=already-missing'
          );
          return false;
        }
        error(
          `[link-project] 项目目录删除失败: request=${request.requestId}, ` +
            `stage=${request.stage}, transaction=${this.transaction.id}, ` +
            `lib=${request.libName}, commit=${request.commit}, local=${request.targetPath}, ` +
            `code=${(err as NodeJS.ErrnoException).code ?? 'none'}, ` +
            `message=${(err as Error).message}, action=stop-and-rollback`
        );
        throw err;
      }
    });
  }
}
