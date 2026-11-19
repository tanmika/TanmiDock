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
import {
  createTestEnv,
  createMockGeneralStoreData,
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
});
