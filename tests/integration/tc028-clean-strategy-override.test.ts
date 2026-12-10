/**
 * TC-028: clean 单次策略参数与 JSON 输出
 *
 * 测试场景:
 * - --unused-days 只影响本次执行，不改配置文件
 * - --dry-run --json 输出可解析的计划，含尚未到期与缺少 unlinkedAt 的条目
 * - --force 执行时只删除超过天数的条目
 * - --strategy 覆盖配置中的策略
 * - 参数组合校验
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs/promises';
import { cleanLibraries, createCleanCommand, resolveCleanOverrides } from '../../src/commands/clean.js';
import { resetRegistry } from '../../src/core/registry.js';
import { CommandFailure, EXIT_CODES } from '../../src/utils/exit-codes.js';
import {
  createTestEnv,
  createMockStoreDataV2,
  loadRegistry,
  saveRegistry,
  verifyDirectoryDeleted,
  verifyDirectoryExists,
  type TestEnv,
} from './setup.js';

const DAY = 24 * 60 * 60 * 1000;

interface UnusedFixture {
  oldKey: string;
  recentKey: string;
  unknownKey: string;
}

/** 三个无引用库：40 天前、2 天前取消引用，以及没有 unlinkedAt 的旧数据。 */
async function createUnusedFixture(env: TestEnv): Promise<UnusedFixture> {
  await createMockStoreDataV2(env, { libName: 'libOld', commit: 'old1234567890', platforms: ['macOS'] });
  await createMockStoreDataV2(env, { libName: 'libRecent', commit: 'recent1234567', platforms: ['macOS'] });
  await createMockStoreDataV2(env, { libName: 'libUnknown', commit: 'unknown123456', platforms: ['macOS'] });
  const registry = await loadRegistry(env);
  const now = Date.now();
  for (const [key, unlinkedAt] of [
    ['libOld:old1234567890', now - 40 * DAY],
    ['libRecent:recent1234567', now - 2 * DAY],
  ] as const) {
    registry.stores[`${key}:macOS`].unlinkedAt = unlinkedAt;
    registry.stores[`${key}:_shared`].unlinkedAt = unlinkedAt;
  }
  await saveRegistry(env, registry);
  return {
    oldKey: 'libOld:old1234567890:macOS',
    recentKey: 'libRecent:recent1234567:macOS',
    unknownKey: 'libUnknown:unknown123456:macOS',
  };
}

/** 断言用到的 clean JSON 字段；其余字段通过 toMatchObject 核对。 */
interface CleanJson {
  [key: string]: unknown;
  plan: { groups: Array<{ storeKeys: string[] }>; expectedRelease: { bytes: number } };
  pending: unknown[];
  unknownUnlinkedAt: unknown[];
  result: { failed: unknown[]; released: { bytes: number } };
  unusedDays?: number;
}

async function captureJson(run: () => Promise<void>): Promise<CleanJson> {
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await run();
  } finally {
    logSpy.mockRestore();
  }
  // JSON 模式下标准输出只有一段 JSON。
  return JSON.parse(lines.join('\n'));
}

describe('TC-028: clean 单次策略参数', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('--unused-days --dry-run --json 输出计划且不修改 Store、Registry 与配置', async () => {
    env = await createTestEnv();
    process.env.TANMI_DOCK_HOME = env.homeDir;
    resetRegistry();
    const fixture = await createUnusedFixture(env);
    const configPath = path.join(env.homeDir, 'config.json');
    const registryPath = path.join(env.homeDir, 'registry.json');
    const configBefore = await fs.readFile(configPath, 'utf-8');
    const registryBefore = await fs.readFile(registryPath, 'utf-8');

    const output = await captureJson(() =>
      createCleanCommand()
        .parseAsync(['--dry-run', '--unused-days', '10', '--json'], { from: 'user' })
        .then(() => undefined)
    );

    expect(output).toMatchObject({
      command: 'clean',
      dryRun: true,
      status: 'planned',
      strategy: 'unused',
      strategySource: 'cli',
      unusedDays: 10,
      unusedDaysSource: 'cli',
      result: null,
    });
    const groupKeys = output.plan.groups.flatMap((group: { storeKeys: string[] }) => group.storeKeys);
    expect(groupKeys).toContain(fixture.oldKey);
    expect(groupKeys).not.toContain(fixture.recentKey);
    expect(groupKeys).not.toContain(fixture.unknownKey);
    expect(output.plan.expectedRelease.bytes).toBeGreaterThan(0);
    expect(output.pending).toEqual([
      expect.objectContaining({
        libName: 'libRecent',
        platform: 'macOS',
        storeKey: fixture.recentKey,
        daysLeft: 8,
      }),
    ]);
    expect(output.unknownUnlinkedAt).toEqual([
      expect.objectContaining({ libName: 'libUnknown', platform: 'macOS', storeKey: fixture.unknownKey }),
    ]);

    await expect(fs.readFile(configPath, 'utf-8')).resolves.toBe(configBefore);
    await expect(fs.readFile(registryPath, 'utf-8')).resolves.toBe(registryBefore);
    await verifyDirectoryExists(path.join(env.storeDir, 'libOld', 'old1234567890', 'macOS'));
  });

  it('--unused-days --force 只清理超过天数的库，配置保持原样', async () => {
    env = await createTestEnv();
    process.env.TANMI_DOCK_HOME = env.homeDir;
    resetRegistry();
    const fixture = await createUnusedFixture(env);
    const configPath = path.join(env.homeDir, 'config.json');
    const configBefore = await fs.readFile(configPath, 'utf-8');

    const output = await captureJson(() =>
      cleanLibraries({ force: true, unusedDays: '10', json: true })
    );

    expect(output.status).toBe('completed');
    expect(output.result.failed).toEqual([]);
    expect(output.result.released.bytes).toBeGreaterThan(0);
    await verifyDirectoryDeleted(path.join(env.storeDir, 'libOld', 'old1234567890'));
    await verifyDirectoryExists(path.join(env.storeDir, 'libRecent', 'recent1234567', 'macOS'));
    await verifyDirectoryExists(path.join(env.storeDir, 'libUnknown', 'unknown123456', 'macOS'));
    const registry = await loadRegistry(env);
    expect(registry.stores[fixture.oldKey]).toBeUndefined();
    expect(registry.stores[fixture.recentKey]).toBeDefined();
    expect(registry.stores[fixture.unknownKey]).toBeDefined();
    expect(registry.stores[fixture.unknownKey].unlinkedAt).toBeUndefined();
    await expect(fs.readFile(configPath, 'utf-8')).resolves.toBe(configBefore);
  });

  it('--strategy 覆盖配置中的 unused 策略', async () => {
    env = await createTestEnv();
    process.env.TANMI_DOCK_HOME = env.homeDir;
    resetRegistry();
    const fixture = await createUnusedFixture(env);
    const configPath = path.join(env.homeDir, 'config.json');
    const cfg = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    cfg.cleanStrategy = 'unused';
    cfg.unusedDays = 30;
    await fs.writeFile(configPath, JSON.stringify(cfg, null, 2), 'utf-8');

    const fromConfig = await captureJson(() => cleanLibraries({ dryRun: true, json: true }));
    expect(fromConfig).toMatchObject({ strategy: 'unused', strategySource: 'config', unusedDays: 30 });
    expect(fromConfig.plan.groups.flatMap((group: { storeKeys: string[] }) => group.storeKeys))
      .toEqual(expect.arrayContaining([fixture.oldKey]));

    resetRegistry();
    const overridden = await captureJson(() =>
      cleanLibraries({ dryRun: true, json: true, strategy: 'unreferenced' })
    );
    expect(overridden).toMatchObject({ strategy: 'unreferenced', strategySource: 'cli' });
    expect(overridden.unusedDays).toBeUndefined();
    const keys = overridden.plan.groups.flatMap((group: { storeKeys: string[] }) => group.storeKeys);
    expect(keys).toEqual(
      expect.arrayContaining([fixture.oldKey, fixture.recentKey, fixture.unknownKey])
    );
  });

  it('没有符合条件的库时 JSON 状态为 nothing-to-clean', async () => {
    env = await createTestEnv();
    process.env.TANMI_DOCK_HOME = env.homeDir;
    resetRegistry();
    await createUnusedFixture(env);

    const output = await captureJson(() =>
      cleanLibraries({ dryRun: true, json: true, unusedDays: 100 })
    );

    expect(output).toMatchObject({ status: 'nothing-to-clean', plan: null, unusedDays: 100 });
    expect(output.pending).toHaveLength(2);
    expect(output.unknownUnlinkedAt).toHaveLength(1);
  });

  it.each([
    [{ unusedDays: '0' }, '--unused-days'],
    [{ unusedDays: 'abc' }, '--unused-days'],
    [{ strategy: 'oldest' }, '--strategy'],
    [{ strategy: 'unreferenced', unusedDays: '5' }, 'unused 策略'],
    [{ strategy: 'manual', json: true, dryRun: true }, 'manual'],
    [{ json: true }, '--json'],
  ])('参数组合 %o 返回 MISUSE', (options, message) => {
    let failure: unknown;
    try {
      resolveCleanOverrides(options);
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeInstanceOf(CommandFailure);
    expect(failure).toMatchObject({ exitCode: EXIT_CODES.MISUSE });
    expect((failure as Error).message).toContain(message);
  });

  it('--unused-days 未指定策略时隐含 unused', () => {
    expect(resolveCleanOverrides({ unusedDays: '7', json: true, force: true })).toEqual({
      strategy: 'unused',
      unusedDays: 7,
    });
    expect(resolveCleanOverrides({ strategy: 'unused', unusedDays: 3 })).toEqual({
      strategy: 'unused',
      unusedDays: 3,
    });
  });
});
