import fs from 'fs/promises';
import type RegistryManager from '../registry.js';
import type { ProjectInfo } from '../../types/index.js';
import { resolveProjectRootPath } from '../parser.js';
import {
  inspectProjectLinkRestoration,
  type ProjectLinkRestorationPlan,
} from '../linker.js';
import { resolveProjectDependencyPath } from '../project-dependency-path.js';
import { CommandFailure, EXIT_CODES } from '../../utils/exit-codes.js';
import { isPathMissingError } from '../../utils/fs-utils.js';

export interface UnlinkDependencyPlan {
  libName: string;
  commit: string;
  platforms: string[];
  localPath: string;
  restoration: ProjectLinkRestorationPlan;
}

export interface UnlinkProjectPlan {
  absolutePath: string;
  normalizedPath: string;
  projectHash: string;
  dependencies: UnlinkDependencyPlan[];
}

export interface UnlinkProjectRegistration {
  absolutePath: string;
  normalizedPath: string;
  projectHash: string;
  dependencies: ProjectInfo['dependencies'];
}

/** 在任何项目写入前解析项目目录和 Registry 登记。 */
export async function resolveUnlinkProjectRegistration(
  registry: RegistryManager,
  projectPath: string
): Promise<UnlinkProjectRegistration> {
  const { absolutePath, normalizedPath } = await resolveProjectRootPath(projectPath);
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isDirectory()) {
      throw new CommandFailure({
        exitCode: EXIT_CODES.NOINPUT,
        message: `路径不是目录: ${absolutePath}`,
      });
    }
  } catch (err) {
    if (err instanceof CommandFailure) throw err;
    const message = isPathMissingError(err)
      ? `路径不存在: ${absolutePath}`
      : `项目路径无法访问: path=${absolutePath}, code=${(err as NodeJS.ErrnoException).code ?? 'unknown'}, ` +
        `message=${(err as Error).message}`;
    throw new CommandFailure({ exitCode: EXIT_CODES.NOINPUT, message, cause: err });
  }

  const projectHash = registry.hashPath(normalizedPath);
  const projectInfo = registry.getProject(projectHash);
  if (!projectInfo) {
    throw new CommandFailure({ exitCode: EXIT_CODES.NOINPUT, message: '此项目未被跟踪' });
  }

  return {
    absolutePath,
    normalizedPath,
    projectHash,
    dependencies: projectInfo.dependencies,
  };
}

export type UnlinkDependencyGroup = Omit<UnlinkDependencyPlan, 'restoration'>;

/** 按项目内路径合并同一依赖的多个平台登记；同一路径登记了不同依赖时停止。 */
export function groupUnlinkDependencies(
  registration: UnlinkProjectRegistration
): UnlinkDependencyGroup[] {
  const { normalizedPath } = registration;
  const groupedDependencies = new Map<string, UnlinkDependencyGroup>();
  for (const dependency of registration.dependencies) {
    const localPath = resolveProjectDependencyPath(normalizedPath, dependency.linkedPath);
    const existing = groupedDependencies.get(localPath);
    if (existing) {
      if (
        existing.libName !== dependency.libName ||
        existing.commit !== dependency.commit
      ) {
        throw new CommandFailure({
          exitCode: EXIT_CODES.DATAERR,
          message:
            `同一项目链接登记了不同依赖: path=${localPath}, ` +
            `first=${existing.libName}@${existing.commit}, ` +
            `next=${dependency.libName}@${dependency.commit}`,
        });
      }
      if (!existing.platforms.includes(dependency.platform)) {
        existing.platforms.push(dependency.platform);
      }
      continue;
    }
    groupedDependencies.set(localPath, {
      libName: dependency.libName,
      commit: dependency.commit,
      platforms: [dependency.platform],
      localPath,
    });
  }
  return [...groupedDependencies.values()];
}

/** 在任何项目写入前完成依赖路径分组和全部链接来源检查。 */
export async function inspectUnlinkProjectLinks(
  registration: UnlinkProjectRegistration,
  storePath: string
): Promise<UnlinkProjectPlan> {
  const { absolutePath, normalizedPath, projectHash } = registration;

  const dependencies: UnlinkDependencyPlan[] = [];
  for (const dependency of groupUnlinkDependencies(registration)) {
    dependencies.push({
      ...dependency,
      restoration: await inspectProjectLinkRestoration(
        dependency.localPath,
        storePath,
        {
          libName: dependency.libName,
          commit: dependency.commit,
          platforms: dependency.platforms,
        }
      ),
    });
  }

  return { absolutePath, normalizedPath, projectHash, dependencies };
}
