/**
 * 判断项目登记的依赖在磁盘上是否仍然使用 Store 中对应的库版本。
 *
 * td check 的失效引用检查与 td cache prune 的项目引用核对共用这一判定，
 * 保证两个命令对"引用还在不在"的结论一致。
 */
import type { Dirent } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import type { DependencyRef } from '../types/index.js';
import { isPathMissingError } from '../utils/fs-utils.js';
import { debug } from '../utils/logger.js';
import { resolveProjectDependencyPath } from './project-dependency-path.js';
import { SHARED_PLATFORM } from './platform.js';
import { isMaterializedStoreDirectory } from './store-write-protection.js';

/**
 * - `valid`：依赖路径仍指向 Store 中该库版本（链接、受管副本或平台容器）。
 * - `missing`：依赖路径已不存在。
 * - `replaced`：依赖路径存在，但已不再使用 Store 中该库版本。
 * - `uncertain`：无法读取依赖路径，不能下结论。
 */
export type ProjectDependencyReferenceState = 'valid' | 'missing' | 'replaced' | 'uncertain';

export interface ProjectDependencyReferenceInspection {
  state: ProjectDependencyReferenceState;
  linkPath: string;
  reason?: string;
}

export interface ProjectDependencyReferenceRequest {
  projectPath: string;
  dependency: Pick<DependencyRef, 'libName' | 'commit' | 'linkedPath'>;
  storePath: string;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative.length === 0 || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function libraryRoots(storePath: string, libName: string, commit: string): Promise<string[]> {
  const roots = new Set<string>([path.resolve(storePath, libName, commit)]);
  try {
    roots.add(path.join(await fs.realpath(storePath), libName, commit));
  } catch {
    // Store 根目录无法解析时只按登记路径比较。
  }
  return [...roots];
}

async function pointsIntoLibrary(linkPath: string, roots: string[]): Promise<string | null> {
  const target = path.resolve(path.dirname(linkPath), await fs.readlink(linkPath));
  if (roots.some((root) => isInside(root, target))) return target;
  try {
    const realTarget = await fs.realpath(linkPath);
    if (roots.some((root) => isInside(root, realTarget))) return realTarget;
  } catch {
    // 链接目标不存在时只按链接文本判断。
  }
  return null;
}

function uncertain(
  linkPath: string,
  stage: string,
  err: unknown
): ProjectDependencyReferenceInspection {
  const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
  return {
    state: 'uncertain',
    linkPath,
    reason: `${stage}失败: ${code}`,
  };
}

export async function inspectProjectDependencyReference(
  request: ProjectDependencyReferenceRequest
): Promise<ProjectDependencyReferenceInspection> {
  const { projectPath, dependency, storePath } = request;
  let linkPath: string;
  try {
    linkPath = resolveProjectDependencyPath(projectPath, dependency.linkedPath);
  } catch (err) {
    return { state: 'uncertain', linkPath: path.join(projectPath, dependency.linkedPath), reason: (err as Error).message };
  }
  const result = await inspect(linkPath, dependency, storePath);
  debug(
    `[dependency-reference] 依赖引用核对: project=${projectPath}, lib=${dependency.libName}, ` +
      `commit=${dependency.commit}, link=${linkPath}, state=${result.state}, ` +
      `reason=${result.reason ?? 'none'}`
  );
  return result;
}

async function inspect(
  linkPath: string,
  dependency: ProjectDependencyReferenceRequest['dependency'],
  storePath: string
): Promise<ProjectDependencyReferenceInspection> {
  let stat;
  try {
    stat = await fs.lstat(linkPath);
  } catch (err) {
    if (isPathMissingError(err)) return { state: 'missing', linkPath, reason: '依赖路径不存在' };
    return uncertain(linkPath, '读取依赖路径', err);
  }
  const roots = await libraryRoots(storePath, dependency.libName, dependency.commit);

  if (stat.isSymbolicLink()) {
    try {
      if (await pointsIntoLibrary(linkPath, roots)) return { state: 'valid', linkPath };
      const target = await fs.readlink(linkPath);
      return { state: 'replaced', linkPath, reason: `链接指向其它位置: ${target}` };
    } catch (err) {
      return uncertain(linkPath, '读取依赖链接', err);
    }
  }

  if (!stat.isDirectory()) {
    return { state: 'replaced', linkPath, reason: '依赖路径不是目录' };
  }

  if (
    await isMaterializedStoreDirectory(
      linkPath,
      path.join(storePath, dependency.libName, dependency.commit, SHARED_PLATFORM)
    )
  ) {
    return { state: 'valid', linkPath };
  }

  let entries: Dirent[];
  try {
    entries = await fs.readdir(linkPath, { withFileTypes: true });
  } catch (err) {
    return uncertain(linkPath, '读取依赖目录', err);
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    try {
      if (await pointsIntoLibrary(path.join(linkPath, entry.name), roots)) {
        return { state: 'valid', linkPath };
      }
    } catch (err) {
      return uncertain(linkPath, `读取依赖子链接 ${entry.name} `, err);
    }
  }
  return { state: 'replaced', linkPath, reason: '实体目录，未链接到 Store 中该版本' };
}
