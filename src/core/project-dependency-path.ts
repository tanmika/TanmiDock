import path from 'path';

/** 将登记的相对依赖路径解析到项目内，并拒绝项目根目录或越界目标。 */
export function resolveProjectDependencyPath(
  projectRoot: string,
  linkedPath: string
): string {
  const root = path.resolve(projectRoot);
  const target = path.resolve(root, linkedPath);
  const relative = path.relative(root, target);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`项目依赖路径超出项目目录: project=${root}, linkedPath=${linkedPath}`);
  }
  return target;
}
