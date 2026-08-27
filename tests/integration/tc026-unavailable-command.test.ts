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

async function createProjectWithNamedDependency(
  env: TestEnv,
  libName: string,
  commit: string
): Promise<void> {
  const thirdPartyDir = path.join(env.projectDir, '3rdparty');
  await fs.mkdir(thirdPartyDir, { recursive: true });
  await fs.writeFile(
    path.join(thirdPartyDir, 'codepac-dep.json'),
    JSON.stringify(
      {
        version: '1.0.0',
        vars: {},
        repos: {
          common: [
            {
              url: `https://github.com/test/${libName}.git`,
              commit,
              branch: 'main',
              dir: libName,
            },
          ],
        },
      },
      null,
      2
    ),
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
    expect(registry.manualUnavailablePlatforms).toEqual({});
    expect(registry.manualUnavailableRules).toContainEqual({
      libName: 'librocksdb',
      platforms: ['wasm'],
    });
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

  it('should continue collecting child actions after an explicitly empty targetdir', async () => {
    env = await createTestEnv();

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    const firstConfigDir = path.join(thirdPartyDir, 'GraphLevelOneCfg');
    const firstTargetDir = path.join(thirdPartyDir, 'GraphGeneratedRoot');
    const secondConfigDir = path.join(firstTargetDir, 'GraphLevelTwoCfg');
    await fs.mkdir(firstConfigDir, { recursive: true });
    await fs.mkdir(secondConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '2.0.56',
        repos: {},
        actions: {
          common: [{
            command: 'codepac install libGraphLevelOne --configdir GraphLevelOneCfg --targetdir GraphGeneratedRoot',
          }],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(firstConfigDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '2.0.56',
        repos: {
          common: [{
            url: 'https://github.com/test/libGraphLevelOne.git',
            commit: 'graphlevelone123',
            branch: 'main',
            dir: 'libGraphLevelOne',
          }],
        },
        actions: {
          common: [{
            command: 'codepac install libGraphLevelTwo --configdir GraphLevelTwoCfg --targetdir ',
          }],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(secondConfigDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '2.0.56',
        repos: {
          common: [{
            url: 'https://github.com/test/libGraphLevelTwo.git',
            commit: 'graphleveltwo123',
            branch: 'main',
            dir: 'libGraphLevelTwo',
          }],
        },
      }, null, 2),
      'utf-8'
    );

    const dependencies = await resolveAllProjectDependencies(env);

    expect(dependencies.map((item) => item.libName)).toEqual(
      expect.arrayContaining(['libGraphLevelOne', 'libGraphLevelTwo'])
    );
  });

  it('should visit the same nested config independently for different target directories', async () => {
    env = await createTestEnv();

    const thirdPartyDir = path.join(env.projectDir, '3rdparty');
    const sharedConfigDir = path.join(thirdPartyDir, 'SharedGraphCfg');
    await fs.mkdir(sharedConfigDir, { recursive: true });
    await fs.mkdir(path.join(thirdPartyDir, 'GraphTargetA', 'ChildCfg'), { recursive: true });
    await fs.mkdir(path.join(thirdPartyDir, 'GraphTargetB', 'ChildCfg'), { recursive: true });
    await fs.writeFile(
      path.join(thirdPartyDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '2.0.56',
        repos: {
          common: [{
            url: 'https://github.com/test/libSharedGraphParent.git',
            commit: 'sharedgraphparent123',
            branch: 'main',
            dir: 'libSharedGraphParent',
          }],
        },
        actions: {
          common: [
            { command: 'codepac install --configdir SharedGraphCfg --targetdir GraphTargetA' },
            { command: 'codepac install --configdir SharedGraphCfg --targetdir GraphTargetB' },
          ],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(sharedConfigDir, 'codepac-dep.json'),
      JSON.stringify({
        version: '2.0.56',
        repos: {
          common: [{
            url: 'https://github.com/test/libSharedGraphIntermediate.git',
            commit: 'sharedgraphintermediate123',
            branch: 'main',
            dir: 'libSharedGraphIntermediate',
          }],
        },
        actions: {
          common: [{ command: 'codepac install --configdir ChildCfg --targetdir ' }],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(thirdPartyDir, 'GraphTargetA', 'ChildCfg', 'codepac-dep.json'),
      JSON.stringify({
        version: '2.0.56',
        repos: {
          common: [{
            url: 'https://github.com/test/libGraphTargetA.git',
            commit: 'graphtargeta123',
            branch: 'main',
            dir: 'libGraphTargetA',
          }],
        },
      }, null, 2),
      'utf-8'
    );
    await fs.writeFile(
      path.join(thirdPartyDir, 'GraphTargetB', 'ChildCfg', 'codepac-dep.json'),
      JSON.stringify({
        version: '2.0.56',
        repos: {
          common: [{
            url: 'https://github.com/test/libGraphTargetB.git',
            commit: 'graphtargetb123',
            branch: 'main',
            dir: 'libGraphTargetB',
          }],
        },
      }, null, 2),
      'utf-8'
    );

    const dependencies = await resolveAllProjectDependencies(env);

    expect(dependencies.map((item) => item.libName)).toEqual(
      expect.arrayContaining(['libGraphTargetA', 'libGraphTargetB'])
    );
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
    expect(nextRegistry.manualUnavailablePlatforms).toEqual({});
    expect(nextRegistry.manualUnavailableRules).toContainEqual({
      libName: 'librocksdb',
      platforms: ['ios'],
    });
  });

  it('lists and removes a structured general rule for a scoped library name', async () => {
    env = await createTestEnv();
    await createProjectWithNamedDependency(env, '@scope/lib', 'scopedcommit123');
    const registry = await loadRegistry(env);
    registry.manualUnavailableRules = [
      { libName: '@scope/lib', platforms: ['wasm'] },
    ];
    await saveRegistry(env, registry);

    expect(await captureUnavailableList(env)).toContain('@scope/lib (所有 commit): wasm');

    await runCommand(
      'unavailableRemove',
      {
        searchResult: {
          key: '["@scope/lib",null]',
          libName: '@scope/lib',
          platforms: ['wasm'],
        },
        selectedPlatforms: ['wasm'],
      },
      env,
      env.projectDir
    );

    const nextRegistry = await loadRegistry(env);
    expect(nextRegistry.manualUnavailableRules).toEqual([]);
  });

  it('lists a legacy rule without converting or rewriting the Registry file', async () => {
    env = await createTestEnv();
    const libName = 'libUnavailableLegacyRead';
    await createProjectWithNamedDependency(env, libName, 'legacyreadcommit');
    const registry = await loadRegistry(env);
    registry.manualUnavailablePlatforms = { [libName]: ['wasm'] };
    await saveRegistry(env, registry);
    const registryPath = path.join(env.homeDir, 'registry.json');
    const fixedTime = new Date('2003-04-05T06:07:08.000Z');
    await fs.utimes(registryPath, fixedTime, fixedTime);
    const beforeContent = await fs.readFile(registryPath, 'utf-8');
    const beforeMtime = (await fs.stat(registryPath)).mtimeMs;

    expect(await captureUnavailableList(env)).toContain(
      `${libName} (所有 commit): wasm`
    );
    expect(await fs.readFile(registryPath, 'utf-8')).toBe(beforeContent);
    expect((await fs.stat(registryPath)).mtimeMs).toBe(beforeMtime);
  });

  it('adds and removes a general foo@bar rule without consuming a legacy exact rule', async () => {
    env = await createTestEnv();
    await createProjectWithNamedDependency(env, 'foo@bar', 'currentcommit123');
    const registry = await loadRegistry(env);
    registry.manualUnavailablePlatforms = { 'foo@bar': ['ios'] };
    await saveRegistry(env, registry);
    const dependency = (await resolveAllProjectDependencies(env))[0];

    await runCommand(
      'unavailableAdd',
      {
        searchResult: dependency,
        selectedPlatforms: ['wasm'],
        applyToAllCommits: true,
      },
      env,
      env.projectDir
    );

    let nextRegistry = await loadRegistry(env);
    expect(nextRegistry.manualUnavailablePlatforms).toEqual({});
    expect(nextRegistry.manualUnavailableRules).toEqual(
      expect.arrayContaining([
        { libName: 'foo', commit: 'bar', platforms: ['ios'] },
        { libName: 'foo@bar', platforms: ['wasm'] },
      ])
    );
    expect(await captureUnavailableList(env)).toContain('foo@bar (所有 commit): wasm');

    await runCommand(
      'unavailableRemove',
      {
        searchResult: {
          key: '["foo@bar",null]',
          libName: 'foo@bar',
          platforms: ['wasm'],
        },
        selectedPlatforms: ['wasm'],
      },
      env,
      env.projectDir
    );

    nextRegistry = await loadRegistry(env);
    expect(nextRegistry.manualUnavailableRules).toEqual([
      { libName: 'foo', commit: 'bar', platforms: ['ios'] },
    ]);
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
