import path from 'path';
import { describe, expect, it } from 'vitest';
import { resolveProjectDependencyPath } from '../../src/core/project-dependency-path.js';

describe('resolveProjectDependencyPath', () => {
  it('解析项目内的嵌套依赖目录', () => {
    expect(resolveProjectDependencyPath('/project', '3rdparty/libA')).toBe(
      path.resolve('/project/3rdparty/libA')
    );
  });

  it.each([
    ['项目根目录', '.'],
    ['父目录', '../outside'],
    ['规范化后越界目录', '3rdparty/../../outside'],
    ['绝对越界目录', '/outside/libA'],
    ['相似前缀目录', '../project-other/libA'],
  ])('拒绝%s目标', (_caseName, linkedPath) => {
    expect(() => resolveProjectDependencyPath('/project', linkedPath)).toThrow(
      '项目依赖路径超出项目目录'
    );
  });
});
