/**
 * unlink 命令 - 取消链接
 */
import path from 'path';
import fs from 'fs/promises';
import { Command } from 'commander';
import { ensureInitialized } from '../core/guard.js';
import { getRegistry } from '../core/registry.js';
import { SpaceService } from '../core/space/service.js';
import { resolveProjectRootPath } from '../core/parser.js';
import * as linker from '../core/linker.js';
import { shrinkHome } from '../core/platform.js';
import { info, warn, success, error, hint, blank, separator, debug } from '../utils/logger.js';
import { withGlobalLock } from '../utils/global-lock.js';
import { removeMaterializationMarker } from '../core/store-write-protection.js';

/**
 * 创建 unlink 命令
 */
export function createUnlinkCommand(): Command {
  return new Command('unlink')
    .description('取消项目的链接')
    .argument('[path]', '项目路径', '.')
    .option('--remove', '同时从 Store 删除无其他引用的库')
    .addHelpText(
      'after',
      `
将项目的符号链接还原为普通目录，取消与中央存储的关联。
库文件会保留在 Store 中供其他项目使用。

示例:
  td unlink                取消当前项目的链接
  td unlink ~/MyProject    取消指定项目的链接
  td unlink --remove       取消链接并删除无引用的库`
    )
    .action(async (projectPath: string, options) => {
      await ensureInitialized();
      await withGlobalLock(() => unlinkProject(projectPath, options));
    });
}

interface UnlinkOptions {
  remove: boolean;
}

/**
 * 取消链接
 */
export async function unlinkProject(projectPath: string, options: UnlinkOptions): Promise<void> {
  const { absolutePath, normalizedPath } = await resolveProjectRootPath(projectPath);

  // 检查项目路径
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isDirectory()) {
      error(`路径不是目录: ${absolutePath}`);
      process.exit(1);
    }
  } catch {
    error(`路径不存在: ${absolutePath}`);
    process.exit(1);
  }

  // 加载注册表
  const registry = getRegistry();
  await registry.load();

  const projectHash = registry.hashPath(normalizedPath);
  const projectInfo = registry.getProject(projectHash);

  if (!projectInfo) {
    warn('此项目未被跟踪');
    process.exit(1);
  }

  debug(
    `[unlink] 开始取消链接: input=${projectPath}, project=${normalizedPath}, projectHash=${projectHash}, remove=${options.remove}, dependencies=${projectInfo.dependencies.length}`
  );

  info(`取消链接: ${shrinkHome(absolutePath)}`);
  if (normalizedPath !== absolutePath) {
    info(`注册路径: ${shrinkHome(normalizedPath)}`);
  }
  blank();

  // ========== 阶段 1: 收集依赖信息 ==========
  // 在修改 Registry 之前，先收集所有需要处理的依赖信息
  interface DepInfo {
    libName: string;
    commit: string;
    libKey: string;
    localPath: string;
    storeKeys: string[];
  }
  const depsToProcess: DepInfo[] = [];

  const seenDependencies = new Set<string>();
  for (const dep of projectInfo.dependencies) {
    const dependencyKey = JSON.stringify([dep.libName, dep.commit, dep.linkedPath]);
    if (seenDependencies.has(dependencyKey)) continue;
    seenDependencies.add(dependencyKey);
    depsToProcess.push({
      libName: dep.libName,
      commit: dep.commit,
      libKey: registry.getLibraryKey(dep.libName, dep.commit),
      localPath: path.join(normalizedPath, dep.linkedPath),
      storeKeys: registry.getLibraryStoreKeys(dep.libName, dep.commit),
    });
  }

  // ========== 阶段 2: 还原符号链接 ==========
  let restored = 0;

  for (const dep of depsToProcess) {
    // 检查是否为符号链接（支持单平台和多平台模式）
    const isTopLevelLink = await linker.isSymlink(dep.localPath);
    let hasInternalLinks = false;

    if (!isTopLevelLink) {
      // 检查内部是否有符号链接（多平台模式）
      try {
        const entries = await fs.readdir(dep.localPath, { withFileTypes: true });
        for (const entry of entries) {
          if (await linker.isSymlink(path.join(dep.localPath, entry.name))) {
            hasInternalLinks = true;
            break;
          }
        }
      } catch {
        // 目录不存在或无法读取
      }
    }

    if (isTopLevelLink) {
      try {
        await linker.restoreFromLink(dep.localPath);
        success(`${dep.libName} (${dep.commit.slice(0, 7)}) - 已还原`);
        restored++;
      } catch (err) {
        warn(`${dep.libName} 还原失败: ${(err as Error).message}`);
      }
    } else if (hasInternalLinks) {
      try {
        await linker.restoreMultiPlatform(dep.localPath);
        success(`${dep.libName} (${dep.commit.slice(0, 7)}) - 已还原`);
        restored++;
      } catch (err) {
        warn(`${dep.libName} 还原失败: ${(err as Error).message}`);
      }
    }

    try {
      if (await removeMaterializationMarker(dep.localPath)) {
        info(`${dep.libName} (${dep.commit.slice(0, 7)}) - 项目副本已解除管理`);
        restored++;
      }
    } catch (err) {
      warn(`${dep.libName} 项目副本标记移除失败: ${(err as Error).message}`);
    }
  }

  // ========== 阶段 3: 移除项目记录和引用 ==========
  // removeProject 会自动移除该项目对所有 StoreEntry 的引用
  registry.removeProject(projectHash);

  // ========== 阶段 4: 清理无引用的 Store（可选）==========
  let removed = 0;

  if (options.remove) {
    const storeModule = await import('../core/store.js');
    const storePath = await storeModule.getStorePath();
    const spaceService = new SpaceService(registry, storePath);
    const executor = spaceService.createCleanupExecutor();
    const recovered = await executor.recoverPending();
    debug(`[unlink] 清理日志恢复完成: recovered=${recovered}`);
    const snapshot = await spaceService.buildSnapshot('summary');
    const targetKeys = new Set(
      depsToProcess.map((dep) => JSON.stringify([dep.libName, dep.commit]))
    );
    const candidates = spaceService.getCleanupCandidates(snapshot);
    const selections = candidates
      .filter((candidate) => targetKeys.has(JSON.stringify([candidate.id.libName, candidate.id.commit])))
      .filter((candidate) => candidate.platforms.every((platform) => platform.referencedBy.length === 0))
      .map((candidate) => ({ id: candidate.id, platforms: 'all' as const }));
    const plan = await spaceService.buildCleanupPlan({
      reason: 'unlink',
      selections,
      requireUnreferenced: true,
      allowUnknownContent: false,
    });
    for (const warningMessage of plan.warnings) warn(`[space] ${warningMessage}`);
    debug(
      `[unlink] 调用统一清理执行器: plan=${plan.id}, selections=${selections.length}, groups=${plan.groups.length}, expected=${plan.expectedRelease.bytes}`
    );
    if (plan.groups.length > 0) {
      const result = await executor.execute(plan);
      const removedCommits = new Set(
        result.succeeded.map((item) => JSON.stringify([item.id.libName, item.id.commit]))
      );
      removed = removedCommits.size;
      for (const encoded of removedCommits) {
        const [libName, commit] = JSON.parse(encoded) as [string, string];
        hint(`${libName} (${commit.slice(0, 7)}) - 已从 Store 删除`);
      }
      debug(
        `[unlink] 清理执行返回: plan=${plan.id}, status=${result.status}, removedCommits=${removed}, failed=${result.failed.length}, released=${result.released.bytes}`
      );
      for (const failure of result.failed) {
        warn(`删除 ${failure.id.libName} 失败: ${failure.message}`);
      }
    }
  }

  // ========== 阶段 5: 保存并输出结果 ==========
  await registry.save();

  blank();
  separator();
  success(`完成: 还原 ${restored} 个链接`);

  if (options.remove && removed > 0) {
    info(`从 Store 删除 ${removed} 个库`);
  }
  debug(
    `[unlink] 完成: project=${normalizedPath}, restored=${restored}, removedCommits=${removed}, remove=${options.remove}`
  );
}

export default createUnlinkCommand;
