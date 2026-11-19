/**
 * TC-033: td link --soft 遇到有本地修改的 General 受管副本
 *
 * 换成 Store 链接会丢弃副本内容：有修改或新增文件时，非交互停止并提示 --force，
 * 终端中询问是否备份后覆盖，--force 先备份到 ~/.tanmi-dock/backups 再替换。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import { linkProject } from '../../src/commands/link.js';
import { resetRegistry } from '../../src/core/registry.js';
import * as logger from '../../src/utils/logger.js';
import * as prompt from '../../src/utils/prompt.js';
import { CommandFailure } from '../../src/utils/exit-codes.js';
import { getDirectoryIntegrity } from '../../src/utils/fs-utils.js';
import {
  createTestEnv,
  createMockStoreDataV2,
  createMockGeneralStoreData,
  saveRegistry,
  loadRegistry,
  hashPath,
  type TestEnv,
} from './setup.js';

const GEN = { libName: 'libGen', commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' };

type Variant = 'modified' | 'added' | 'clean';

function repo(lib: { libName: string; commit: string }) {
  return { url: `https://github.com/test/${lib.libName}.git`, commit: lib.commit, branch: 'main', dir: lib.libName };
}

async function writeConfig(env: TestEnv, config: unknown) {
  const dir = path.join(env.projectDir, '3rdparty');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'codepac-dep.json'), JSON.stringify(config, null, 2));
}

const PARENT = { libName: 'libPixPie', commit: 'b1b2c3d4e5f60718293a4b5c6d7e8f9012345678' };
const GEN_PARENT = { libName: 'libGenParent', commit: 'e1b2c3d4e5f60718293a4b5c6d7e8f9012345678' };
const NESTED = { libName: 'eigen', commit: 'c1b2c3d4e5f60718293a4b5c6d7e8f9012345678' };
const NESTED_PLAT = { libName: 'Lz4', commit: 'd1b2c3d4e5f60718293a4b5c6d7e8f9012345678' };

/** 在父库 Store 的 _shared/dependencies 写入嵌套依赖声明，并刷新完整性登记。 */
async function declareNested(
  env: TestEnv,
  parent: { libName: string; commit: string },
  storeKey: string,
  nested: Array<{ libName: string; commit: string }>
) {
  const parentShared = path.join(env.storeDir, parent.libName, parent.commit, '_shared');
  await fs.mkdir(path.join(parentShared, 'dependencies'), { recursive: true });
  await fs.writeFile(
    path.join(parentShared, 'dependencies', 'codepac-dep.json'),
    JSON.stringify({ version: '1.0.0', vars: {}, repos: { common: nested.map(repo) } }, null, 2)
  );
  const registry = await loadRegistry(env);
  registry.stores[storeKey] = { ...registry.stores[storeKey], ...(await getDirectoryIntegrity(parentShared)) };
  await saveRegistry(env, registry);
}

function nestedAction(parent: string, libs: string[]) {
  return {
    common: [
      { name: 'installNested', command: `codepac install ${libs.join(' ')} --configdir ${parent}/dependencies` },
    ],
  };
}

/** 平台父库 libPixPie 下装嵌套 General 库 eigen 与平台库 Lz4，先默认 link。 */
async function setupNested(env: TestEnv): Promise<{ target: string; shared: string; platTarget: string }> {
  await createMockStoreDataV2(env, { ...PARENT, platforms: ['macOS'] });
  await createMockGeneralStoreData(env, NESTED.libName, NESTED.commit, { registerInRegistry: true });
  await createMockStoreDataV2(env, { ...NESTED_PLAT, platforms: ['macOS'] });
  await declareNested(env, PARENT, `${PARENT.libName}:${PARENT.commit}:_shared`, [NESTED, NESTED_PLAT]);
  await writeConfig(env, {
    version: '1.0.0',
    vars: {},
    repos: { common: [repo(PARENT)] },
    actions: nestedAction(PARENT.libName, [NESTED.libName, NESTED_PLAT.libName]),
  });
  expect((await run(env, {})).exitCode).toBe(0);
  const dependencies = path.join(env.projectDir, '3rdparty', PARENT.libName, 'dependencies');
  return {
    target: path.join(dependencies, NESTED.libName),
    shared: path.join(env.storeDir, NESTED.libName, NESTED.commit, '_shared'),
    platTarget: path.join(dependencies, NESTED_PLAT.libName),
  };
}

/** General 父库 libGenParent（受管副本）下装嵌套 General 库 eigen，先默认 link。 */
async function setupGeneralParent(env: TestEnv): Promise<{ target: string; shared: string; nestedTarget: string }> {
  await createMockGeneralStoreData(env, GEN_PARENT.libName, GEN_PARENT.commit, { registerInRegistry: true });
  await createMockGeneralStoreData(env, NESTED.libName, NESTED.commit, { registerInRegistry: true });
  await declareNested(env, GEN_PARENT, `${GEN_PARENT.libName}:${GEN_PARENT.commit}:general`, [NESTED]);
  await writeConfig(env, {
    version: '1.0.0',
    vars: {},
    repos: { common: [repo(GEN_PARENT)] },
    actions: nestedAction(GEN_PARENT.libName, [NESTED.libName]),
  });
  expect((await run(env, {})).exitCode).toBe(0);
  const target = path.join(env.projectDir, '3rdparty', GEN_PARENT.libName);
  return {
    target,
    shared: path.join(env.storeDir, GEN_PARENT.libName, GEN_PARENT.commit, '_shared'),
    nestedTarget: path.join(target, 'dependencies', NESTED.libName),
  };
}

/** 顶层 General 库：先默认 link 成受管副本。 */
async function setupTopLevel(env: TestEnv): Promise<{ target: string; shared: string }> {
  await createMockGeneralStoreData(env, GEN.libName, GEN.commit, { registerInRegistry: true });
  await writeConfig(env, { version: '1.0.0', vars: {}, repos: { common: [repo(GEN)] } });
  expect((await run(env, {})).exitCode).toBe(0);
  return {
    target: path.join(env.projectDir, '3rdparty', GEN.libName),
    shared: path.join(env.storeDir, GEN.libName, GEN.commit, '_shared'),
  };
}

interface RunResult {
  exitCode: number | null;
  message: string | null;
  lines: string[];
}

async function run(
  env: TestEnv,
  extra: { soft?: string[]; hard?: string[]; force?: boolean; yes?: boolean }
): Promise<RunResult> {
  process.env.TANMI_DOCK_HOME = env.homeDir;
  resetRegistry();
  const lines: string[] = [];
  const capture = (level: string) => (message: unknown) => {
    lines.push(`[${level}] ${String(message)}`);
  };
  const spies = [
    vi.spyOn(logger, 'info').mockImplementation(capture('info')),
    vi.spyOn(logger, 'warn').mockImplementation(capture('warn')),
    vi.spyOn(logger, 'error').mockImplementation(capture('error')),
    vi.spyOn(logger, 'hint').mockImplementation(capture('hint')),
  ];
  try {
    await linkProject(env.projectDir, {
      platform: ['macOS'],
      yes: extra.yes ?? true,
      download: false,
      dryRun: false,
      submodules: true,
      soft: extra.soft,
      hard: extra.hard,
      force: extra.force,
    });
    return { exitCode: 0, message: null, lines };
  } catch (err) {
    return {
      exitCode: err instanceof CommandFailure ? err.exitCode : -1,
      message: err instanceof Error ? err.message : String(err),
      lines,
    };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

async function applyVariant(target: string, variant: Variant) {
  if (variant === 'modified') await fs.writeFile(path.join(target, 'config.h'), '// user edit\n');
  if (variant === 'added') await fs.writeFile(path.join(target, 'extra.h'), '// user file\n');
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(path.relative(root, full));
    }
  }
  await walk(root);
  return out.sort();
}

async function snapshot(env: TestEnv, target: string, shared: string) {
  const stat = await fs.lstat(target).catch(() => null);
  const registry = await loadRegistry(env);
  const project = registry.projects[hashPath(env.projectDir)];
  return {
    form: !stat ? 'missing' : stat.isSymbolicLink() ? 'symlink' : 'directory',
    pointsToStore: stat?.isSymbolicLink() ? (await fs.realpath(target)) === (await fs.realpath(shared)) : false,
    configH: await fs.readFile(path.join(target, 'config.h'), 'utf-8').catch(() => null),
    extraH: await fs.readFile(path.join(target, 'extra.h'), 'utf-8').catch(() => null),
    storeConfigH: await fs.readFile(path.join(shared, 'config.h'), 'utf-8'),
    storeHasExtra: await fs.access(path.join(shared, 'extra.h')).then(() => true, () => false),
    backups: await listFiles(path.join(env.homeDir, 'backups')),
    registryDeps: project?.dependencies.map((dep) => `${dep.libName}@${dep.linkedPath}`) ?? null,
  };
}

describe('TC-033: td link --soft 遇到有本地修改的 General 受管副本', () => {
  let env: TestEnv | null = null;
  const originalTTY = process.stdout.isTTY;

  afterEach(async () => {
    vi.restoreAllMocks();
    Object.defineProperty(process.stdout, 'isTTY', { value: originalTTY, configurable: true });
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  async function prepare(variant: Variant, tty?: boolean, answer = false) {
    env = await createTestEnv();
    const paths = await setupTopLevel(env);
    await applyVariant(paths.target, variant);
    if (tty !== undefined) {
      Object.defineProperty(process.stdout, 'isTTY', { value: tty, configurable: true });
    }
    const confirm = vi.spyOn(prompt, 'confirmAction').mockResolvedValue(answer);
    return { ...paths, confirm };
  }

  const EDITS: Record<'modified' | 'added', { file: string; content: string; reason: string }> = {
    modified: { file: 'config.h', content: '// user edit\n', reason: '共享项内容不匹配: config.h' },
    added: { file: 'extra.h', content: '// user file\n', reason: '项目目录多出条目: extra.h' },
  };

  for (const variant of ['modified', 'added'] as const) {
    const edit = EDITS[variant];

    it(`${variant}: -y --soft 停止并保留目录，提示加 --force`, async () => {
      const { target, shared, confirm } = await prepare(variant);
      const result = await run(env!, { soft: [GEN.libName] });
      expect(result.exitCode).not.toBe(0);
      expect(result.message).toContain('项目副本有本地修改，已保留并停止换成 Store 链接');
      expect(result.message).toContain(edit.reason);
      expect(result.message).toContain('可加 --force 备份原目录并覆盖');
      const state = await snapshot(env!, target, shared);
      expect(state.form).toBe('directory');
      await expect(fs.readFile(path.join(target, edit.file), 'utf-8')).resolves.toBe(edit.content);
      expect(state.backups).toEqual([]);
      expect(confirm).not.toHaveBeenCalled();
    });

    it(`${variant}: -y --soft --force 先备份到 backups 再换成 Store 链接`, async () => {
      const { target, shared } = await prepare(variant);
      const result = await run(env!, { soft: [GEN.libName], force: true });
      expect(result.exitCode).toBe(0);
      const state = await snapshot(env!, target, shared);
      expect(state).toMatchObject({ form: 'symlink', pointsToStore: true, storeHasExtra: false });
      expect(state.storeConfigH).toBe(`// Config header for ${GEN.libName}`);
      const backup = state.backups.find((file) => file.endsWith(`3rdparty/${GEN.libName}/${edit.file}`));
      expect(backup).toBeDefined();
      await expect(
        fs.readFile(path.join(env!.homeDir, 'backups', backup!), 'utf-8')
      ).resolves.toBe(edit.content);
      expect(state.registryDeps).toEqual([`${GEN.libName}@3rdparty/${GEN.libName}`]);
    });

    it(`${variant}: 终端中 --soft 询问，选是备份后替换`, async () => {
      const { target, shared, confirm } = await prepare(variant, true, true);
      const result = await run(env!, { soft: [GEN.libName], yes: false });
      expect(result.exitCode).toBe(0);
      expect(confirm).toHaveBeenCalledWith('是否备份到 ~/.tanmi-dock/backups 后覆盖?', false);
      const state = await snapshot(env!, target, shared);
      expect(state.form).toBe('symlink');
      expect(state.backups.some((file) => file.endsWith(edit.file))).toBe(true);
    });

    it(`${variant}: 终端中 --soft 询问，选否保留目录并停止`, async () => {
      const { target, shared, confirm } = await prepare(variant, true, false);
      const result = await run(env!, { soft: [GEN.libName], yes: false });
      expect(result.exitCode).not.toBe(0);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(result.message).toContain('可加 --force 备份原目录并覆盖');
      const state = await snapshot(env!, target, shared);
      expect(state.form).toBe('directory');
      await expect(fs.readFile(path.join(target, edit.file), 'utf-8')).resolves.toBe(edit.content);
      expect(state.backups).toEqual([]);
    });

    it(`${variant}: 非终端且未加 -y 时不询问，保留目录并停止`, async () => {
      const { target, shared, confirm } = await prepare(variant, false);
      const result = await run(env!, { soft: [GEN.libName], yes: false });
      expect(result.exitCode).not.toBe(0);
      expect(confirm).not.toHaveBeenCalled();
      expect((await snapshot(env!, target, shared)).form).toBe('directory');
    });
  }

  it('未修改时 -y --soft 直接换成 Store 链接，不备份', async () => {
    const { target, shared, confirm } = await prepare('clean');
    const result = await run(env!, { soft: [GEN.libName] });
    expect(result.exitCode).toBe(0);
    const state = await snapshot(env!, target, shared);
    expect(state).toMatchObject({ form: 'symlink', pointsToStore: true, backups: [] });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('--hard 把 Store 链接换回受管副本，无需 --force', async () => {
    const { target, shared } = await prepare('clean');
    expect((await run(env!, { soft: [GEN.libName] })).exitCode).toBe(0);
    const result = await run(env!, { hard: [GEN.libName] });
    expect(result.exitCode).toBe(0);
    const state = await snapshot(env!, target, shared);
    expect(state).toMatchObject({ form: 'directory', backups: [] });
  });

  it('不带 --soft 或带 --hard 时，有本地修改的受管副本保持原样', async () => {
    const { target, shared } = await prepare('modified');
    expect((await run(env!, {})).exitCode).toBe(0);
    expect((await run(env!, { hard: [GEN.libName] })).exitCode).toBe(0);
    const state = await snapshot(env!, target, shared);
    expect(state).toMatchObject({ form: 'directory', configH: '// user edit\n', backups: [] });
  });

  describe('嵌套 General 库（libPixPie/dependencies/eigen，与平台库 Lz4 共存）', () => {
    async function prepareNested(variant: Variant, tty?: boolean, answer = false) {
      env = await createTestEnv();
      const paths = await setupNested(env);
      await applyVariant(paths.target, variant);
      if (tty !== undefined) {
        Object.defineProperty(process.stdout, 'isTTY', { value: tty, configurable: true });
      }
      const confirm = vi.spyOn(prompt, 'confirmAction').mockResolvedValue(answer);
      return { ...paths, confirm };
    }

    async function expectLz4Linked(platTarget: string) {
      expect(await fs.realpath(path.join(platTarget, 'macOS'))).toBe(
        await fs.realpath(path.join(env!.storeDir, NESTED_PLAT.libName, NESTED_PLAT.commit, 'macOS'))
      );
    }

    const NESTED_DEPS = [
      `${PARENT.libName}@3rdparty/${PARENT.libName}`,
      `${NESTED.libName}@3rdparty/${PARENT.libName}/dependencies/${NESTED.libName}`,
      `${NESTED_PLAT.libName}@3rdparty/${PARENT.libName}/dependencies/${NESTED_PLAT.libName}`,
    ];

    for (const variant of ['modified', 'added'] as const) {
      const edit = EDITS[variant];

      it(`${variant}: 默认 link -y 保留嵌套副本中的修改`, async () => {
        const { target, shared, platTarget, confirm } = await prepareNested(variant);
        expect((await run(env!, {})).exitCode).toBe(0);
        const state = await snapshot(env!, target, shared);
        expect(state).toMatchObject({ form: 'directory', backups: [] });
        await expect(fs.readFile(path.join(target, edit.file), 'utf-8')).resolves.toBe(edit.content);
        expect(state.registryDeps).toEqual(NESTED_DEPS);
        expect(confirm).not.toHaveBeenCalled();
        await expectLz4Linked(platTarget);
      });

      it(`${variant}: link -y --soft eigen 停止并提示加 --force`, async () => {
        const { target, shared, platTarget } = await prepareNested(variant);
        const result = await run(env!, { soft: [NESTED.libName] });
        expect(result.exitCode).not.toBe(0);
        expect(result.message).toContain(`${NESTED.libName} 的项目副本有本地修改，已保留并停止换成 Store 链接`);
        expect(result.message).toContain(edit.reason);
        expect(result.message).toContain('可加 --force 备份原目录并覆盖');
        expect((await snapshot(env!, target, shared)).form).toBe('directory');
        await expect(fs.readFile(path.join(target, edit.file), 'utf-8')).resolves.toBe(edit.content);
        await expectLz4Linked(platTarget);
      });

      it(`${variant}: link -y --soft eigen --force 备份后换成 Store 链接`, async () => {
        const { target, shared, platTarget } = await prepareNested(variant);
        expect((await run(env!, { soft: [NESTED.libName], force: true })).exitCode).toBe(0);
        const state = await snapshot(env!, target, shared);
        expect(state).toMatchObject({ form: 'symlink', pointsToStore: true, storeHasExtra: false });
        const backup = state.backups.find((file) =>
          file.endsWith(`3rdparty/${PARENT.libName}/dependencies/${NESTED.libName}/${edit.file}`)
        );
        expect(backup).toBeDefined();
        await expect(fs.readFile(path.join(env!.homeDir, 'backups', backup!), 'utf-8')).resolves.toBe(edit.content);
        expect(state.registryDeps).toEqual(NESTED_DEPS);
        await expectLz4Linked(platTarget);
      });

      for (const answer of [true, false]) {
        it(`${variant}: 终端中 --soft eigen 询问，选${answer ? '是' : '否'}`, async () => {
          const { target, shared, confirm } = await prepareNested(variant, true, answer);
          const result = await run(env!, { soft: [NESTED.libName], yes: false });
          expect(confirm).toHaveBeenCalledWith('是否备份到 ~/.tanmi-dock/backups 后覆盖?', false);
          const state = await snapshot(env!, target, shared);
          if (answer) {
            expect(result.exitCode).toBe(0);
            expect(state.form).toBe('symlink');
            expect(state.backups.some((file) => file.endsWith(edit.file))).toBe(true);
          } else {
            expect(result.exitCode).not.toBe(0);
            expect(state).toMatchObject({ form: 'directory', backups: [] });
            await expect(fs.readFile(path.join(target, edit.file), 'utf-8')).resolves.toBe(edit.content);
          }
        });
      }
    }

    it('父库共享内容更新时按项刷新，嵌套副本中的修改保留', async () => {
      const { target, shared, platTarget } = await prepareNested('modified');
      const parentShared = path.join(env!.storeDir, PARENT.libName, PARENT.commit, '_shared');
      await fs.writeFile(path.join(parentShared, 'dependencies', 'dependency.cmake'), '# added upstream\n');
      await fs.writeFile(path.join(parentShared, 'common.h'), '// updated upstream\n');
      const registry = await loadRegistry(env!);
      const key = `${PARENT.libName}:${PARENT.commit}:_shared`;
      registry.stores[key] = { ...registry.stores[key], ...(await getDirectoryIntegrity(parentShared)) };
      await saveRegistry(env!, registry);

      expect((await run(env!, {})).exitCode).toBe(0);

      const parentPath = path.join(env!.projectDir, '3rdparty', PARENT.libName);
      await expect(
        fs.readFile(path.join(parentPath, 'dependencies', 'dependency.cmake'), 'utf-8')
      ).resolves.toBe('# added upstream\n');
      await expect(fs.readFile(path.join(parentPath, 'common.h'), 'utf-8')).resolves.toBe('// updated upstream\n');
      await expect(fs.readFile(path.join(target, 'config.h'), 'utf-8')).resolves.toBe('// user edit\n');
      expect((await snapshot(env!, target, shared)).backups).toEqual([]);
      await expectLz4Linked(platTarget);
      await expect(fs.readdir(path.join(env!.homeDir, 'transactions'))).resolves.toEqual([]);
    });

    it('General 父库副本中装有嵌套依赖时，--soft 父库不把嵌套目录误报为多出条目', async () => {
      env = await createTestEnv();
      const { target, shared, nestedTarget } = await setupGeneralParent(env);
      const result = await run(env, { soft: [GEN_PARENT.libName] });
      expect(result.exitCode).toBe(0);
      expect(await fs.access(path.join(shared, 'dependencies', NESTED.libName)).then(() => true, () => false)).toBe(false);
      expect((await fs.lstat(nestedTarget)).isDirectory()).toBe(true);
      expect((await snapshot(env, target, shared)).registryDeps).toEqual([
        `${GEN_PARENT.libName}@3rdparty/${GEN_PARENT.libName}`,
        `${NESTED.libName}@3rdparty/${GEN_PARENT.libName}/dependencies/${NESTED.libName}`,
      ]);
    });

    it('General 父库中的嵌套副本有修改时，--soft 父库停止并说明是嵌套依赖', async () => {
      env = await createTestEnv();
      const { target, shared, nestedTarget } = await setupGeneralParent(env);
      await fs.writeFile(path.join(nestedTarget, 'config.h'), '// user edit\n');
      const result = await run(env, { soft: [GEN_PARENT.libName] });
      expect(result.exitCode).not.toBe(0);
      expect(result.message).toContain('嵌套依赖有本地修改: dependencies/eigen');
      expect(result.message).toContain('可加 --force 备份原目录并覆盖');
      expect((await snapshot(env, target, shared)).form).toBe('directory');
      await expect(fs.readFile(path.join(nestedTarget, 'config.h'), 'utf-8')).resolves.toBe('// user edit\n');
    });
  });
});
