import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectProjectDependencyReference } from '../../src/core/project-dependency-reference.js';
import { findVolumeMountRoot, inspectProjectPath } from '../../src/core/registry.js';

const roots: string[] = [];

async function setup(): Promise<{ store: string; project: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'td-dependency-reference-'));
  roots.push(root);
  const store = path.join(root, 'store');
  const project = path.join(root, 'project');
  for (const commit of ['c1', 'c2']) {
    await fs.mkdir(path.join(store, 'libA', commit, 'macOS'), { recursive: true });
    await fs.mkdir(path.join(store, 'libA', commit, '_shared'), { recursive: true });
  }
  await fs.mkdir(path.join(project, '3rdparty'), { recursive: true });
  return { store, project };
}

const dependency = { libName: 'libA', commit: 'c1', linkedPath: '3rdparty/libA' };

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.chmod(root, 0o755).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe('inspectProjectDependencyReference', () => {
  it('整目录链接到该版本时有效，链接到其它版本时视为已替换', async () => {
    const { store, project } = await setup();
    const linkPath = path.join(project, '3rdparty', 'libA');
    await fs.symlink(path.join(store, 'libA', 'c1', '_shared'), linkPath);
    await expect(
      inspectProjectDependencyReference({ projectPath: project, dependency, storePath: store })
    ).resolves.toMatchObject({ state: 'valid' });

    await fs.unlink(linkPath);
    await fs.symlink(path.join(store, 'libA', 'c2', '_shared'), linkPath);
    await expect(
      inspectProjectDependencyReference({ projectPath: project, dependency, storePath: store })
    ).resolves.toMatchObject({ state: 'replaced' });
  });

  it('平台容器中的平台目录链接到该版本时有效', async () => {
    const { store, project } = await setup();
    const container = path.join(project, '3rdparty', 'libA');
    await fs.mkdir(container);
    await fs.writeFile(path.join(container, 'FindA.cmake'), 'cmake');
    await fs.symlink(path.join(store, 'libA', 'c1', 'macOS'), path.join(container, 'macOS'));
    await expect(
      inspectProjectDependencyReference({ projectPath: project, dependency, storePath: store })
    ).resolves.toMatchObject({ state: 'valid' });
  });

  it('依赖路径不存在时为 missing，实体检出为 replaced', async () => {
    const { store, project } = await setup();
    await expect(
      inspectProjectDependencyReference({ projectPath: project, dependency, storePath: store })
    ).resolves.toMatchObject({ state: 'missing' });

    await fs.mkdir(path.join(project, '3rdparty', 'libA', 'macOS'), { recursive: true });
    await expect(
      inspectProjectDependencyReference({ projectPath: project, dependency, storePath: store })
    ).resolves.toMatchObject({ state: 'replaced', reason: '实体目录，未链接到 Store 中该版本' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '依赖路径无法读取时为 uncertain',
    async () => {
      const { store, project } = await setup();
      await fs.mkdir(path.join(project, '3rdparty', 'libA'));
      await fs.chmod(path.join(project, '3rdparty'), 0o000);
      try {
        await expect(
          inspectProjectDependencyReference({ projectPath: project, dependency, storePath: store })
        ).resolves.toMatchObject({ state: 'uncertain' });
      } finally {
        await fs.chmod(path.join(project, '3rdparty'), 0o755);
      }
    }
  );

  it('登记路径越出项目目录时不下结论', async () => {
    const { store, project } = await setup();
    await expect(
      inspectProjectDependencyReference({
        projectPath: project,
        dependency: { ...dependency, linkedPath: '../outside' },
        storePath: store,
      })
    ).resolves.toMatchObject({ state: 'uncertain' });
  });
});

describe('项目所在卷挂载保护', () => {
  it('识别各平台的可移除卷挂载点', () => {
    expect(findVolumeMountRoot('/Volumes/Work/Foo', 'darwin')).toBe('/Volumes/Work');
    expect(findVolumeMountRoot('/Users/me/Foo', 'darwin')).toBeNull();
    expect(findVolumeMountRoot('/mnt/data/Foo', 'linux')).toBe('/mnt/data');
    expect(findVolumeMountRoot('/media/me/usb/Foo', 'linux')).toBe('/media/me/usb');
    expect(findVolumeMountRoot('/run/media/me/usb/Foo', 'linux')).toBe('/run/media/me/usb');
    expect(findVolumeMountRoot('D:\\Work\\Foo', 'win32')).toBe('D:\\');
  });

  it.runIf(process.platform === 'darwin')('卷未挂载时项目状态为 uncertain', async () => {
    await expect(
      inspectProjectPath('hash', '/Volumes/td-test-unmounted-volume-7f3a/Project')
    ).resolves.toBe('uncertain');
  });

  it('普通路径不存在时仍判定为 missing', async () => {
    const { project } = await setup();
    await expect(inspectProjectPath('hash', path.join(project, 'gone'))).resolves.toBe('missing');
  });
});
