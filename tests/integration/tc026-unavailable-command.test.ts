import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import {
  createTestEnv,
  loadRegistry,
  runCommand,
  saveRegistry,
  hashPath,
  type TestEnv,
} from './setup.js';
import { resolveProjectDependencyGraph } from '../../src/core/project-dependency-graph.js';
import { createUnavailableCommand } from '../../src/commands/unavailable.js';
import { EXIT_CODES } from '../../src/utils/exit-codes.js';

async function resolveAllProjectDependencies(env: TestEnv) {
  const configPath = path.join(env.projectDir, '3rdparty', 'codepac-dep.json');
  const graph = await resolveProjectDependencyGraph({
    projectRoot: env.projectDir,
    configPath,
    platforms: [],
    selection: { optionalConfigs: [], submodules: 'all' },
  });
  return graph.nodes.map((node) => ({
    libName: node.dependency.libName,
    commit: node.dependency.commit,
    branch: node.dependency.branch,
    url: node.dependency.url,
    scope: node.scope,
    source: node.source,
  }));
}

async function captureUnavailableList(env: TestEnv): Promise<string> {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await runCommand('unavailableList', {}, env, env.projectDir);
    return spy.mock.calls.map((call) => String(call[0])).join('\n');
  } finally {
    spy.mockRestore();
  }
}

async function createProjectWithNestedDependencies(env: TestEnv): Promise<void> {
  const thirdPartyDir = path.join(env.projectDir, '3rdparty');
  const libTopDependenciesDir = path.join(thirdPartyDir, 'libTop', 'dependencies');

  await fs.mkdir(libTopDependenciesDir, { recursive: true });

  await fs.writeFile(
    path.join(thirdPartyDir, 'codepac-dep.json'),
    JSON.stringify({
      version: '1.0.0',
      vars: {},
      repos: {
        common: [
          {
            url: 'https://github.com/test/libTop.git',
            commit: 'topcommit123456',
            branch: 'main',
            dir: 'libTop',
          },
        ],
      },
      actions: {
        common: [
          {
            command: 'codepac install --configdir libTop/dependencies',
            dir: '',
          },
        ],
      },
    }, null, 2),
    'utf-8'
  );

  await fs.writeFile(
    path.join(libTopDependenciesDir, 'codepac-dep.json'),
    JSON.stringify({
      version: '1.0.0',
      vars: {},
      repos: {
        common: [
          {
            url: 'https://github.com/test/librocksdb.git',
            commit: 'rocksdb12345678',
            branch: 'main',
            dir: 'librocksdb',
          },
        ],
      },
    }, null, 2),
    'utf-8'
  );
}

async function createPlatformAndSubmoduleDependencies(env: TestEnv): Promise<void> {
  const thirdPartyDir = path.join(env.projectDir, '3rdparty');
  await fs.mkdir(thirdPartyDir, { recursive: true });
  await fs.writeFile(
    path.join(thirdPartyDir, 'codepac-dep.json'),
    JSON.stringify({
      version: '1.0.0',
      vars: {},
      repos: {
        common: [
          {
            url: 'https://github.com/test/libUnavailableSelected.git',
            commit: 'selectedcommit1',
            branch: 'main',
            dir: 'libUnavailableSelected',
          },
        ],
        wasm: [
          {
            url: 'https://github.com/test/libUnavailableOtherPlatform.git',
            commit: 'otherplatform12',
            branch: 'main',
            dir: 'libUnavailableOtherPlatform',
          },
        ],
      },
    }, null, 2),
    'utf-8'
  );
  await fs.writeFile(
    path.join(env.projectDir, '.gitmodules'),
    [
      '[submodule "UnavailableExcludedSub"]',
      '  path = modules/UnavailableExcludedSub',
      '  url = https://github.com/test/UnavailableExcludedSub.git',
    ].join('\n'),
    'utf-8'
  );
  const submoduleConfigDir = path.join(
    env.projectDir,
    'modules',
    'UnavailableExcludedSub',
    '3rdparty'
  );
  await fs.mkdir(submoduleConfigDir, { recursive: true });
  await fs.writeFile(
    path.join(submoduleConfigDir, 'codepac-dep.json'),
    JSON.stringify({
      version: '1.0.0',
      vars: {},
      repos: {
        ios: [
          {
            url: 'https://github.com/test/libUnavailableExcludedSub.git',
            commit: 'excludedsub1234',
            branch: 'main',
            dir: 'libUnavailableExcludedSub',
          },
        ],
      },
    }, null, 2),
    'utf-8'
  );
}

describe('TC-026: unavailable 命令测试', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('should add a library-wide manual unavailable rule for nested dependency', async () => {
    env = await createTestEnv();
    await createProjectWithNestedDependencies(env);

    const dependencies = await resolveAllProjectDependencies(env);
    const nestedDependency = dependencies.find((item) => item.libName === 'librocksdb');
    expect(nestedDependency).toBeDefined();

    await runCommand('unavailableAdd', {
      searchResult: nestedDependency,
      selectedPlatforms: ['wasm'],
      applyToAllCommits: true,
    }, env, env.projectDir);

    const registry = await loadRegistry(env);
    expect(registry.manualUnavailablePlatforms.librocksdb).toEqual(['wasm']);
  });

  it('should not expand child actions after disable_action', async () => {
    env = await createTestEnv();

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    await fs.mkdir(path.join(thirdPartyDir, 'DisabledActionConfig', 'ChildActionConfig'), { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: { common: [] },
        actions: {
          common: [
            {
              command: 'codepac install libDisabledParent --configdir DisabledActionConfig --targetdir . --disable_action',
            },
          ],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(thirdPartyDir, 'DisabledActionConfig', 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: {
          common: [
            {
              url: 'https://github.com/test/libDisabledParent.git',
              commit: 'disabledparent1',
              branch: 'main',
              dir: 'libDisabledParent',
            },
          ],
        },
        actions: {
          common: [
            {
              command: 'codepac install libDisabledChild --configdir ChildActionConfig --targetdir .',
            },
          ],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(thirdPartyDir, 'DisabledActionConfig', 'ChildActionConfig', 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: {
          common: [
            {
              url: 'https://github.com/test/libDisabledChild.git',
              commit: 'disabledchild12',
              branch: 'main',
              dir: 'libDisabledChild',
            },
          ],
        },
      }, null, 2),
      'utf-8'
    );

    const dependencies = await resolveAllProjectDependencies(env);

    expect(dependencies.some((item) => item.libName === 'libDisabledParent')).toBe(true);
    expect(dependencies.some((item) => item.libName === 'libDisabledChild')).toBe(false);
  });

  it('should remove a manual unavailable rule', async () => {
    env = await createTestEnv();
    await createProjectWithNestedDependencies(env);

    const registry = await loadRegistry(env);
    registry.manualUnavailablePlatforms = registry.manualUnavailablePlatforms ?? {};
    registry.manualUnavailablePlatforms.librocksdb = ['wasm', 'ios'];
    await fs.writeFile(
      path.join(env.homeDir, 'registry.json'),
      JSON.stringify(registry, null, 2),
      'utf-8'
    );

    await runCommand('unavailableRemove', {
      searchResult: {
        key: 'librocksdb',
        libName: 'librocksdb',
        platforms: ['wasm', 'ios'],
      },
      selectedPlatforms: ['wasm'],
    }, env, env.projectDir);

    const nextRegistry = await loadRegistry(env);
    expect(nextRegistry.manualUnavailablePlatforms.librocksdb).toEqual(['ios']);
  });

  it('should stop add before registry write when dependency graph has errors', async () => {
    env = await createTestEnv();

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    await fs.mkdir(thirdPartyDir, { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: { common: [] },
        actions: {
          common: [
            {
              command: 'codepac install libUnavailableMissing --configdir missingConfig --targetdir .',
            },
          ],
        },
      }, null, 2),
      'utf-8'
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        runCommand(
          'unavailableAdd',
          {
            searchResult: {
              libName: 'libUnavailableMissing',
              commit: 'missingcommit',
              branch: 'main',
              url: 'https://github.com/test/libUnavailableMissing.git',
              source: 'nested',
            },
            selectedPlatforms: ['wasm'],
            applyToAllCommits: true,
          },
          env,
          env.projectDir
        )
      ).rejects.toMatchObject({
        exitCode: EXIT_CODES.DATAERR,
        message: '依赖配置存在错误，本次未修改平台缺失规则',
      });

      const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(output).toContain('[action-config-missing]');
    } finally {
      logSpy.mockRestore();
    }

    const registry = await loadRegistry(env);
    expect(registry.manualUnavailablePlatforms?.libUnavailableMissing).toBeUndefined();
  });

  it('should report graph errors and set DATAERR through the add command entry', async () => {
    env = await createTestEnv();

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    await fs.mkdir(thirdPartyDir, { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: { common: [] },
        actions: {
          common: [
            {
              command: 'codepac install libUnavailableMissing --configdir missingConfig --targetdir .',
            },
          ],
        },
      }, null, 2),
      'utf-8'
    );

    process.env.TANMI_DOCK_HOME = env.homeDir;
    const { resetRegistry } = await import('../../src/core/registry.js');
    resetRegistry();
    const previousCwd = process.cwd();
    const previousExitCode = process.exitCode;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.chdir(env.projectDir);
    process.exitCode = undefined;
    try {
      await createUnavailableCommand().parseAsync(['add'], { from: 'user' });
      expect(process.exitCode).toBe(EXIT_CODES.DATAERR);
      const output = [
        ...logSpy.mock.calls.map((call) => String(call[0])),
        ...errorSpy.mock.calls.map((call) => String(call[0])),
      ].join('\n');
      expect(output).toContain('[action-config-missing]');
      expect(output).toContain('本次未修改平台缺失规则');
    } finally {
      process.chdir(previousCwd);
      process.exitCode = previousExitCode;
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }

    const registry = await loadRegistry(env);
    expect(registry.manualUnavailablePlatforms?.libUnavailableMissing).toBeUndefined();
  });

  it('should preserve rules when remove sees an error-level diagnostic', async () => {
    env = await createTestEnv();

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    await fs.mkdir(thirdPartyDir, { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '1.0.0',
        vars: {},
        repos: {
          common: [
            {
              url: 'https://github.com/test/libUnavailableReadable.git',
              commit: 'readablecommit1',
              branch: 'main',
              dir: 'libUnavailableReadable',
            },
          ],
        },
        actions: {
          common: [
            {
              command: 'codepac install libMissing --configdir missingConfig --targetdir .',
            },
          ],
        },
      }, null, 2),
      'utf-8'
    );

    const registry = await loadRegistry(env);
    registry.manualUnavailablePlatforms = registry.manualUnavailablePlatforms ?? {};
    registry.manualUnavailablePlatforms.libUnavailableReadable = ['wasm'];
    await saveRegistry(env, registry);

    await expect(
      runCommand(
        'unavailableRemove',
        {
          searchResult: {
            key: 'libUnavailableReadable',
            libName: 'libUnavailableReadable',
            platforms: ['wasm'],
          },
          selectedPlatforms: ['wasm'],
        },
        env,
        env.projectDir
      )
    ).rejects.toMatchObject({ exitCode: EXIT_CODES.DATAERR });

    const nextRegistry = await loadRegistry(env);
    expect(nextRegistry.manualUnavailablePlatforms.libUnavailableReadable).toEqual(['wasm']);

    const output = await captureUnavailableList(env);
    expect(output).toContain('[action-config-missing]');
    expect(output).toContain('libUnavailableReadable (所有 commit): wasm');
  });

  it('should use all platform groups and all submodules for an unregistered project', async () => {
    env = await createTestEnv();
    await createPlatformAndSubmoduleDependencies(env);

    const registry = await loadRegistry(env);
    registry.manualUnavailablePlatforms = registry.manualUnavailablePlatforms ?? {};
    registry.manualUnavailablePlatforms.libUnavailableSelected = ['macOS'];
    registry.manualUnavailablePlatforms.libUnavailableOtherPlatform = ['wasm'];
    registry.manualUnavailablePlatforms.libUnavailableExcludedSub = ['ios'];
    await saveRegistry(env, registry);

    const output = await captureUnavailableList(env);
    expect(output).toContain('libUnavailableSelected (所有 commit): macOS');
    expect(output).toContain('libUnavailableOtherPlatform (所有 commit): wasm');
    expect(output).toContain('libUnavailableExcludedSub (所有 commit): ios');
  });

  it('should use registered platform and submodule selections', async () => {
    env = await createTestEnv();
    await createPlatformAndSubmoduleDependencies(env);

    const registry = await loadRegistry(env);
    const projectAliases = new Set([env.projectDir, await fs.realpath(env.projectDir)]);
    for (const registeredProjectRoot of projectAliases) {
      registry.projects[hashPath(registeredProjectRoot)] = {
        path: registeredProjectRoot,
        configPath: '3rdparty/codepac-dep.json',
        lastLinked: new Date().toISOString(),
        platforms: ['macOS'],
        dependencies: [],
        submodules: [],
      };
    }
    registry.manualUnavailablePlatforms = registry.manualUnavailablePlatforms ?? {};
    registry.manualUnavailablePlatforms.libUnavailableSelected = ['macOS'];
    registry.manualUnavailablePlatforms.libUnavailableOtherPlatform = ['wasm'];
    registry.manualUnavailablePlatforms.libUnavailableExcludedSub = ['ios'];
    await saveRegistry(env, registry);

    const output = await captureUnavailableList(env);
    expect(output).toContain('libUnavailableSelected (所有 commit): macOS');
    expect(output).not.toContain('libUnavailableOtherPlatform');
    expect(output).not.toContain('libUnavailableExcludedSub');
  });
});
