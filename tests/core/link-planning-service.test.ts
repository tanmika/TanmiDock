import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LinkPlanningService } from '../../src/core/link/planning-service.js';
import * as logger from '../../src/utils/logger.js';

const roots: string[] = [];

async function createProject(): Promise<{ projectRoot: string; configPath: string }> {
  const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'td-link-plan-'));
  roots.push(projectRoot);
  const configPath = path.join(projectRoot, '3rdparty', 'codepac-dep.json');
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify({
    version: '1.0.0',
    vars: {},
    repos: {
      common: [{
        url: 'https://example.test/libA.git',
        commit: 'aaaaaaaa',
        branch: 'main',
        dir: 'libA',
      }],
    },
  }));
  return { projectRoot, configPath };
}

async function writeConfig(
  configPath: string,
  config: Record<string, unknown>
): Promise<void> {
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify(config, null, 2));
}

function repo(libName: string, commit = `${libName}-commit`): Record<string, unknown> {
  return {
    url: `https://example.test/${libName}.git`,
    commit,
    branch: 'main',
    dir: libName,
  };
}

function hasDebugLog(spy: ReturnType<typeof vi.spyOn>, ...parts: string[]): boolean {
  return spy.mock.calls.some(([message]) =>
    parts.every((part) => String(message).includes(part))
  );
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('LinkPlanningService', () => {
  it('使用同一依赖图规则生成项目计划和范围计划', async () => {
    const { projectRoot, configPath } = await createProject();
    const service = new LinkPlanningService();

    const projectPlan = await service.prepare({
      projectRoot,
      configPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });
    const scopePlan = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
      source: 'direct',
    });

    expect(projectPlan.requestConflicts).toEqual([]);
    expect(projectPlan.deferredDiagnostics).toEqual([]);
    expect(projectPlan.nodes).toHaveLength(1);
    expect(scopePlan.errors).toEqual([]);
    expect(scopePlan.dependencies).toHaveLength(1);
    expect(scopePlan.dependencies[0]).toMatchObject({
      libName: 'libA',
      commit: 'aaaaaaaa',
    });
    expect(scopePlan.nodes[0].dependency).toEqual(scopePlan.dependencies[0]);
  });

  it('配置未变化时复用初始范围计划', async () => {
    const { projectRoot, configPath } = await createProject();
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = new LinkPlanningService();

    await service.prepare({
      projectRoot,
      configPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });
    const scopePlan = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    });

    expect(scopePlan.dependencies.map((item) => item.libName)).toEqual(['libA']);
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] 范围计划完成',
      'planSource=initial',
      'reason=cache-hit'
    )).toBe(true);
  });

  it('范围计划的多个配置中单个修订读取失败时记录具体文件并重新解析', async () => {
    const { projectRoot, configPath } = await createProject();
    const optionalConfigPath = path.join(
      projectRoot,
      '3rdparty',
      'optional',
      'codepac-dep.json'
    );
    await writeConfig(optionalConfigPath, {
      version: '1.0.0',
      repos: { common: [repo('libOptional', 'bbbbbbbb')] },
    });
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = new LinkPlanningService();
    const request = {
      projectRoot,
      configPath,
      optionalConfigs: [{ name: 'optional', path: optionalConfigPath }],
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    };
    await service.prepareScope(request);
    const originalStat = fs.stat.bind(fs);
    let revisionFailurePending = true;
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation((target, options) => {
      if (
        revisionFailurePending &&
        path.resolve(String(target)) === path.resolve(optionalConfigPath)
      ) {
        revisionFailurePending = false;
        return Promise.reject(Object.assign(
          new Error('optional revision unavailable'),
          { code: 'EIO' }
        )) as never;
      }
      return originalStat(target, options as never) as never;
    });

    const scopePlan = await service.prepareScope(request);
    statSpy.mockRestore();

    expect(scopePlan.dependencies.map((item) => item.libName)).toEqual([
      'libA',
      'libOptional',
    ]);
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] 配置修订信息读取失败',
      'kind=scope',
      `file=${optionalConfigPath}`,
      'code=EIO',
      'message=optional revision unavailable',
      'action=parse-again-at-runtime'
    )).toBe(true);
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] 范围计划完成',
      'planSource=runtime',
      'reason=revision-read-failed'
    )).toBe(true);
  });

  it('多个 action 配置中单个修订读取失败时记录具体文件并重新解析', async () => {
    const { projectRoot, configPath } = await createProject();
    const nestedAPath = path.join(
      projectRoot,
      '3rdparty',
      'nested-a',
      'codepac-dep.json'
    );
    const nestedBPath = path.join(
      projectRoot,
      '3rdparty',
      'nested-b',
      'codepac-dep.json'
    );
    await writeConfig(configPath, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          {
            name: 'nested-a',
            command: 'codepac install libNestedA --configdir nested-a --targetdir generated-a',
          },
          {
            name: 'nested-b',
            command: 'codepac install libNestedB --configdir nested-b --targetdir generated-b',
          },
        ],
      },
    });
    await writeConfig(nestedAPath, {
      version: '1.0.0',
      repos: { common: [repo('libNestedA', 'cccccccc')] },
    });
    await writeConfig(nestedBPath, {
      version: '1.0.0',
      repos: { common: [repo('libNestedB', 'dddddddd')] },
    });
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = new LinkPlanningService();
    const scopePlan = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    });
    const actionRequest = (index: number) => ({
      projectRoot,
      candidate: scopePlan.actions[index],
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      inheritedVars: {},
    });
    await service.expandAction(actionRequest(0));
    await service.expandAction(actionRequest(1));

    const originalStat = fs.stat.bind(fs);
    let revisionFailurePending = true;
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation((target, options) => {
      if (
        revisionFailurePending &&
        path.resolve(String(target)) === path.resolve(nestedBPath)
      ) {
        revisionFailurePending = false;
        return Promise.reject(Object.assign(
          new Error('action revision unavailable'),
          { code: 'EACCES' }
        )) as never;
      }
      return originalStat(target, options as never) as never;
    });

    const actionPlan = await service.expandAction(actionRequest(1));
    statSpy.mockRestore();

    expect(actionPlan.nodes.map((item) => item.dependency.libName)).toEqual([
      'libNestedB',
    ]);
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] 配置修订信息读取失败',
      'kind=action',
      `file=${nestedBPath}`,
      'code=EACCES',
      'message=action revision unavailable',
      'action=parse-again-at-runtime'
    )).toBe(true);
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] action 展开完成',
      'action=nested-b',
      'planSource=runtime',
      'reason=revision-read-failed'
    )).toBe(true);
  });

  it('主配置变化后放弃缓存并按统一规则重新解析', async () => {
    const { projectRoot, configPath } = await createProject();
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = new LinkPlanningService();

    await service.prepare({
      projectRoot,
      configPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });
    await writeConfig(configPath, {
      version: '1.0.0',
      vars: { changed: 'yes' },
      repos: { common: [repo('libAfterChange', 'bbbbbbbb')] },
    });
    const scopePlan = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    });

    expect(scopePlan.dependencies.map((item) => item.libName)).toEqual(['libAfterChange']);
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] 范围计划完成',
      'planSource=runtime',
      'reason=source-changed'
    )).toBe(true);
  });

  it('解析期间主配置变化时不把旧结果绑定到新修订', async () => {
    const { projectRoot, configPath } = await createProject();
    const originalStat = fs.stat.bind(fs);
    let configStatCount = 0;
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(configPath)) {
        configStatCount += 1;
        if (configStatCount === 2) {
          await writeConfig(configPath, {
            version: '1.0.0',
            vars: { changedDuringParse: 'yes' },
            repos: { common: [repo('libAfterRevisionRace', 'cccccccc')] },
          });
        }
      }
      return originalStat(target, options as never) as never;
    });
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = new LinkPlanningService();

    const projectPlan = await service.prepare({
      projectRoot,
      configPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });
    const scopePlan = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    });
    statSpy.mockRestore();

    expect(projectPlan.nodes.map((item) => item.dependency.libName)).toEqual(['libA']);
    expect(scopePlan.dependencies.map((item) => item.libName)).toEqual([
      'libAfterRevisionRace',
    ]);
    expect(hasDebugLog(
      debugSpy,
      '解析期间配置发生变化，跳过计划缓存',
      'kind=scope',
      'action=parse-again-at-runtime'
    )).toBe(true);
  });

  it('平台顺序不同的范围与 action 请求使用独立计划', async () => {
    const { projectRoot, configPath } = await createProject();
    const service = new LinkPlanningService();
    const firstScope = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS', 'iOS'],
      codepacPlatforms: ['mac', 'ios'],
    });
    const secondScope = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['iOS', 'macOS'],
      codepacPlatforms: ['ios', 'mac'],
    });
    expect(firstScope.nodes[0].effectiveCodepacPlatforms).toEqual(['mac', 'ios']);
    expect(secondScope.nodes[0].effectiveCodepacPlatforms).toEqual(['ios', 'mac']);

    const nestedConfigPath = path.join(
      projectRoot,
      '3rdparty',
      'nested-order',
      'codepac-dep.json'
    );
    await writeConfig(configPath, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install ordered-lib --configdir nested-order --targetdir generated' },
        ],
      },
    });
    await writeConfig(nestedConfigPath, {
      version: '1.0.0',
      repos: { common: [repo('ordered-lib')] },
    });
    const actionScope = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    });
    const firstAction = await service.expandAction({
      projectRoot,
      candidate: actionScope.actions[0],
      inheritedCodepacPlatforms: ['mac', 'ios'],
      inheritedLinkPlatforms: ['macOS', 'iOS'],
      inheritedVars: {},
    });
    const secondAction = await service.expandAction({
      projectRoot,
      candidate: actionScope.actions[0],
      inheritedCodepacPlatforms: ['ios', 'mac'],
      inheritedLinkPlatforms: ['iOS', 'macOS'],
      inheritedVars: {},
    });

    expect(firstAction.plan?.inheritedPlatforms).toEqual(['mac', 'ios']);
    expect(secondAction.plan?.inheritedPlatforms).toEqual(['ios', 'mac']);
  });

  it('同一范围并发解析时分别绑定各自的解析前修订', async () => {
    const { projectRoot, configPath } = await createProject();
    const originalStat = fs.stat.bind(fs);
    let configStatCount = 0;
    let releaseFirstAfterStat!: () => void;
    let markFirstAfterStatStarted!: () => void;
    const firstAfterStatStarted = new Promise<void>((resolve) => {
      markFirstAfterStatStarted = resolve;
    });
    const firstAfterStatRelease = new Promise<void>((resolve) => {
      releaseFirstAfterStat = resolve;
    });
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(configPath)) {
        configStatCount += 1;
        if (configStatCount === 2) {
          markFirstAfterStatStarted();
          await firstAfterStatRelease;
        }
      }
      return originalStat(target, options as never) as never;
    });
    const service = new LinkPlanningService();
    const request = {
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    };

    const firstPromise = service.prepareScope(request);
    await firstAfterStatStarted;
    await writeConfig(configPath, {
      version: '1.0.0',
      vars: { concurrent: 'second' },
      repos: { common: [repo('libConcurrentSecond', 'dddddddd')] },
    });
    const second = await service.prepareScope(request);
    releaseFirstAfterStat();
    const first = await firstPromise;
    const final = await service.prepareScope(request);
    statSpy.mockRestore();

    expect(first.dependencies.map((item) => item.libName)).toEqual(['libA']);
    expect(second.dependencies.map((item) => item.libName)).toEqual([
      'libConcurrentSecond',
    ]);
    expect(final.dependencies.map((item) => item.libName)).toEqual([
      'libConcurrentSecond',
    ]);
  });

  it('分别返回请求冲突和可延期诊断', async () => {
    const { projectRoot, configPath } = await createProject();
    const nestedA = path.join(projectRoot, '3rdparty', 'request-a', 'codepac-dep.json');
    const nestedB = path.join(projectRoot, '3rdparty', 'request-b', 'codepac-dep.json');
    await writeConfig(configPath, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared --configdir request-a --targetdir generated' },
          { command: 'codepac install shared --configdir request-b --targetdir generated' },
          { command: 'codepac install dynamic --configdir appears-later --targetdir generated' },
        ],
      },
    });
    await writeConfig(nestedA, {
      version: '1.0.0',
      vars: { flavor: 'A' },
      repos: { common: [{ ...repo('shared', 'same-commit'), url: 'https://example.test/${flavor}/shared.git' }] },
    });
    await writeConfig(nestedB, {
      version: '1.0.0',
      vars: { flavor: 'B' },
      repos: { common: [{ ...repo('shared', 'same-commit'), url: 'https://example.test/${flavor}/shared.git' }] },
    });
    const service = new LinkPlanningService();

    const plan = await service.prepare({
      projectRoot,
      configPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(plan.requestConflicts).toEqual([
      expect.objectContaining({ code: 'dependency-request-conflict', severity: 'error' }),
    ]);
    expect(plan.deferredDiagnostics).toEqual([
      expect.objectContaining({ code: 'action-config-missing', severity: 'error' }),
    ]);
  });

  it('复用成功 action 计划并隔离调用方对 Set 的修改', async () => {
    const { projectRoot, configPath } = await createProject();
    const nestedConfigPath = path.join(
      projectRoot,
      '3rdparty',
      'nested',
      'codepac-dep.json'
    );
    await writeConfig(configPath, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { name: 'nested-action', command: 'codepac install nested-lib --configdir nested --targetdir generated' },
        ],
      },
    });
    await writeConfig(nestedConfigPath, {
      version: '1.0.0',
      repos: { common: [repo('nested-lib')] },
    });
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = new LinkPlanningService();
    await service.prepare({
      projectRoot,
      configPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });
    const scopePlan = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    });
    const request = {
      projectRoot,
      candidate: scopePlan.actions[0],
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      inheritedVars: {},
      ancestry: new Set<string>(),
      skipActionNames: new Set<string>(),
    };

    const first = await service.expandAction(request);
    first.ancestry.add('caller-mutation');
    const second = await service.expandAction(request);

    expect(second.status).toBe('resolved');
    expect(second.nodes.map((item) => item.dependency.libName)).toEqual(['nested-lib']);
    expect(second.ancestry.has('caller-mutation')).toBe(false);
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] action 展开完成',
      'action=nested-action',
      'planSource=initial',
      'reason=cache-hit'
    )).toBe(true);
  });

  it('初始缺失的 action 配置在运行阶段出现后重新解析', async () => {
    const { projectRoot, configPath } = await createProject();
    const nestedConfigPath = path.join(
      projectRoot,
      '3rdparty',
      'appears-later',
      'codepac-dep.json'
    );
    await writeConfig(configPath, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { name: 'dynamic-action', command: 'codepac install dynamic-lib --configdir appears-later --targetdir generated' },
        ],
      },
    });
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = new LinkPlanningService();
    const projectPlan = await service.prepare({
      projectRoot,
      configPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });
    const scopePlan = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    });
    await writeConfig(nestedConfigPath, {
      version: '1.0.0',
      repos: { common: [repo('dynamic-lib')] },
    });

    const actionPlan = await service.expandAction({
      projectRoot,
      candidate: scopePlan.actions[0],
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      inheritedVars: {},
    });

    expect(projectPlan.deferredDiagnostics).toEqual([
      expect.objectContaining({ code: 'action-config-missing' }),
    ]);
    expect(actionPlan.status).toBe('resolved');
    expect(actionPlan.nodes.map((item) => item.dependency.libName)).toEqual(['dynamic-lib']);
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] action 展开完成',
      'action=dynamic-action',
      'planSource=runtime',
      'reason=cache-miss'
    )).toBe(true);
  });

  it('action 配置变化后放弃初始计划并保留跳过行为', async () => {
    const { projectRoot, configPath } = await createProject();
    const nestedConfigPath = path.join(
      projectRoot,
      '3rdparty',
      'nested',
      'codepac-dep.json'
    );
    await writeConfig(configPath, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { name: 'skip-me', command: 'codepac install nested-lib --configdir nested --targetdir generated' },
        ],
      },
    });
    await writeConfig(nestedConfigPath, {
      version: '1.0.0',
      repos: { common: [repo('nested-lib')] },
    });
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = new LinkPlanningService();
    await service.prepare({
      projectRoot,
      configPath,
      platforms: ['macOS'],
      selection: {
        optionalConfigs: [],
        submodules: [],
        skipActionNames: ['skip-me'],
      },
    });
    const scopePlan = await service.prepareScope({
      projectRoot,
      configPath,
      linkPlatforms: ['macOS'],
      codepacPlatforms: ['mac'],
    });
    const skipped = await service.expandAction({
      projectRoot,
      candidate: scopePlan.actions[0],
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      inheritedVars: {},
      skipActionNames: new Set(['skip-me']),
    });
    expect(skipped.status).toBe('skipped');
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] action 展开完成',
      'status=skipped',
      'planSource=initial',
      'reason=cache-hit'
    )).toBe(true);

    const actionRequest = {
      projectRoot,
      candidate: scopePlan.actions[0],
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      inheritedVars: {},
    };
    const initial = await service.expandAction(actionRequest);
    expect(initial.nodes.map((item) => item.dependency.libName)).toEqual(['nested-lib']);

    await writeConfig(nestedConfigPath, {
      version: '1.0.0',
      vars: { changed: 'yes' },
      repos: { common: [repo('nested-lib', 'changed-commit')] },
    });
    const changed = await service.expandAction(actionRequest);

    expect(changed.status).toBe('resolved');
    expect(changed.nodes[0].dependency).toMatchObject({
      libName: 'nested-lib',
      commit: 'changed-commit',
    });
    expect(hasDebugLog(
      debugSpy,
      '[link-plan] action 展开完成',
      'planSource=runtime',
      'reason=source-changed'
    )).toBe(true);
  });
});
