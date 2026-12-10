import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DependencyRequestTracker,
  dependencyRequestIdentity,
  hasGraphErrors,
  resolveDependencyAction,
  resolveDependencyScope,
  resolveProjectDependencyGraph,
} from '../../src/core/project-dependency-graph.js';
import type { DependencyScopeAction, ProjectDependencyNode } from '../../src/core/project-dependency-graph.js';
import type { CodepacDep, RepoConfig } from '../../src/types/index.js';

function repo(dir: string, commit: string = `${dir}-commit`): RepoConfig {
  return {
    url: `https://example.com/${dir}.git`,
    commit,
    branch: 'main',
    dir,
  };
}

describe('project dependency graph', () => {
  it('预登记最终节点后先处理被覆盖的顶层节点，覆盖提示方向与最终版本保持 CodePac 顺序', () => {
    const makeNode = (
      commit: string,
      configPath: string,
      source: ProjectDependencyNode['source']
    ): ProjectDependencyNode => ({
      dependency: {
        libName: 'libtsnet', commit, branch: 'main', dir: 'libtsnet',
        url: 'https://example.com/libtsnet.git', source: { dir: 'libtsnet' },
      },
      source, configPath,
      targetDir: '/project/3rdparty', linkedPath: '3rdparty/libtsnet',
      effectiveCodepacPlatforms: ['wasm'], effectiveLinkPlatforms: ['wasm'],
      effectiveVars: {}, effectiveDownloadOptions: { fullGit: false, unshallow: false, disableSparse: false },
    });
    const top = makeNode('top-commit', '/project/3rdparty/codepac-dep.json', 'direct');
    const nested = makeNode('nested-commit', '/project/3rdparty/libTSAI/codepac-dep.json', 'nested');
    const tracker = new DependencyRequestTracker();

    // 完整依赖图只保留每个目录的最终节点，被覆盖的顶层节点不在预登记中。
    expect(tracker.seedAll([nested])).toEqual([]);
    expect(tracker.getFinalCommit('/project/3rdparty/libtsnet')).toBe('nested-commit');

    expect(tracker.registerAll([top])).toEqual([
      expect.objectContaining({
        code: 'dependency-path-conflict',
        previousCommit: 'top-commit',
        currentCommit: 'nested-commit',
        configPath: nested.configPath,
      }),
    ]);
    expect(tracker.getFinalCommit('/project/3rdparty/libtsnet')).toBe('nested-commit');

    expect(tracker.registerAll([nested])).toEqual([]);
    expect(tracker.getFinalCommit('/project/3rdparty/libtsnet')).toBe('nested-commit');
  });

  it('同一配置重复登记时忽略仓库地址两端的空白并保留真实地址差异', () => {
    const url = 'git@example.com:team/libFusionImage.git';
    const node: ProjectDependencyNode = {
      dependency: {
        libName: 'libFusionImage', commit: 'same-commit', branch: 'feature/feature-CI',
        dir: 'libFusionImage', url: `${url} `, source: { dir: 'libFusionImage' },
        sparse: { mac: ['macOS', 'macOS-asan'] },
      },
      source: 'nested', configPath: '/project/dependencies/codepac-dep.json',
      targetDir: '/project/dependencies', linkedPath: 'dependencies/libFusionImage',
      effectiveCodepacPlatforms: ['mac'], effectiveLinkPlatforms: ['macOS'],
      effectiveVars: {}, effectiveDownloadOptions: { fullGit: false, unshallow: false, disableSparse: false },
    };
    const cleaned = { ...node, dependency: { ...node.dependency, url } };
    const tracker = new DependencyRequestTracker();

    expect(tracker.register(node)).toBeUndefined();
    expect(tracker.register(cleaned)).toBeUndefined();
    expect(dependencyRequestIdentity(node.dependency, {}, ['mac'])).toBe(
      dependencyRequestIdentity(cleaned.dependency, {}, ['mac'])
    );
    expect(tracker.register({ ...cleaned, dependency: { ...cleaned.dependency, url: 'git@example.com:another/libFusionImage.git' } })).toMatchObject({
      code: 'dependency-request-conflict', severity: 'error',
    });
  });

  let tempDir: string;
  let projectRoot: string;
  let thirdPartyDir: string;

  async function writeConfig(
    directory: string,
    config: CodepacDep,
    filename: string = 'codepac-dep.json'
  ): Promise<string> {
    await fs.mkdir(directory, { recursive: true });
    const configPath = path.join(directory, filename);
    await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');
    return configPath;
  }

  function actionCandidate(
    command: string,
    parentTargetDir: string = thirdPartyDir,
    name?: string
  ): DependencyScopeAction {
    return {
      action: { command, name },
      parentConfigPath: path.join(parentTargetDir, 'codepac-dep.json'),
      parentTargetDir,
      source: 'direct',
    };
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-graph-'));
    projectRoot = path.join(tempDir, 'project');
    thirdPartyDir = path.join(projectRoot, '3rdparty');
    await fs.mkdir(thirdPartyDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('applies selected optional configs in order and keeps the last declaration', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [repo('shared', 'main'), repo('main-only')] },
    });
    const firstOptionalPath = await writeConfig(
      thirdPartyDir,
      {
        version: '1.0.0',
        repos: { common: [repo('shared', 'first'), repo('first-only')] },
      },
      'codepac-dep-first.json'
    );
    const secondOptionalPath = await writeConfig(
      thirdPartyDir,
      {
        version: '1.0.0',
        repos: { common: [repo('shared', 'second'), repo('second-only')] },
      },
      'codepac-dep-second.json'
    );

    const result = await resolveDependencyScope({
      projectRoot,
      configPath: mainConfigPath,
      optionalConfigs: [
        { name: 'first', path: firstOptionalPath },
        { name: 'second', path: secondOptionalPath },
      ],
      linkPlatforms: ['macOS'],
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.nodes.map((node) => node.dependency.libName).sort()).toEqual([
      'first-only',
      'main-only',
      'second-only',
      'shared',
    ]);
    expect(result.nodes.find((node) => node.dependency.libName === 'shared')).toMatchObject({
      source: 'optional',
      configPath: secondOptionalPath,
      targetDir: thirdPartyDir,
      linkedPath: path.join('3rdparty', 'shared'),
      dependency: { commit: 'second' },
    });
  });

  it('reports invalid selected configs while retaining dependencies from valid configs', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [repo('main-lib')] },
    });
    const invalidPath = path.join(thirdPartyDir, 'codepac-dep-invalid.json');
    await fs.writeFile(invalidPath, '{', 'utf-8');

    const result = await resolveDependencyScope({
      projectRoot,
      configPath: mainConfigPath,
      optionalConfigs: [{ name: 'invalid', path: invalidPath }],
      linkPlatforms: ['macOS'],
    });

    expect(result.nodes.map((node) => node.dependency.libName)).toEqual(['main-lib']);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: 'config-invalid', severity: 'error', configPath: invalidPath }),
    ]);
  });

  it('selects only named action libraries and preserves an inherited platform variant', async () => {
    const nestedDir = path.join(thirdPartyDir, 'nested');
    await writeConfig(nestedDir, {
      version: '1.0.0',
      repos: {
        common: [repo('selected'), repo('sibling')],
        mac: [repo('mac-only')],
      },
    });

    const result = await resolveDependencyAction({
      projectRoot,
      candidate: actionCandidate(
        'codepac install selected --configdir nested --targetdir generated'
      ),
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS-asan'],
    });

    expect(result.status).toBe('resolved');
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      targetDir: path.join(thirdPartyDir, 'generated'),
      linkedPath: path.join('3rdparty', 'generated', 'selected'),
      effectiveCodepacPlatforms: ['mac'],
      effectiveLinkPlatforms: ['macOS-asan'],
      effectiveDownloadOptions: { fullGit: false, unshallow: false, disableSparse: false },
      dependency: { libName: 'selected' },
    });
  });

  it('does not pass parent vars into nested dependency nodes', async () => {
    const nestedDir = path.join(thirdPartyDir, 'nested-vars');
    await writeConfig(nestedDir, {
      version: '1.0.0',
      vars: { CHILD: 'child-value' },
      repos: {
        common: [{ ...repo('nested-vars-lib'), sparse: { common: ['include'] } }],
      },
    });
    const result = await resolveDependencyAction({
      projectRoot,
      candidate: {
        action: { command: 'codepac install nested-vars-lib --configdir nested-vars' },
        parentConfigPath: path.join(thirdPartyDir, 'codepac-dep.json'),
        parentTargetDir: thirdPartyDir,
        source: 'direct',
      },
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      inheritedVars: { PARENT_ONLY: 'must-not-leak' },
    });

    expect(result.status).toBe('resolved');
    expect(result.vars).toEqual({ CHILD: 'child-value' });
    expect(result.nodes[0].effectiveVars).toEqual({ CHILD: 'child-value' });
    expect(result.nodes[0].effectiveVars).not.toHaveProperty('PARENT_ONLY');
  });

  it('skips nested actions that are outside the parent install selection', async () => {
    const nestedDir = path.join(thirdPartyDir, 'parent');
    await writeConfig(nestedDir, {
      version: '1.0.0',
      repos: { common: [repo('selected-parent')] },
      actions: {
        common: [
          {
            command: 'codepac install unrelated-child --configdir child --targetdir .',
          },
        ],
      },
    });
    await writeConfig(path.join(nestedDir, 'child'), {
      version: '1.0.0',
      repos: { common: [repo('unrelated-child')] },
    });

    const result = await resolveDependencyAction({
      projectRoot,
      candidate: actionCandidate(
        'codepac install selected-parent --configdir parent --targetdir generated'
      ),
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
    });

    expect(result.status).toBe('resolved');
    expect(result.nodes.map((node) => node.dependency.libName)).toEqual(['selected-parent']);
    expect(result.actions).toEqual([]);
  });

  it('把 action 下载参数传给节点，并由调用方显式传递给后代', async () => {
    const nestedDir = path.join(thirdPartyDir, 'download-flags');
    await writeConfig(nestedDir, {
      version: '1.0.0',
      repos: { common: [repo('flagged')] },
    });
    const result = await resolveDependencyAction({
      projectRoot,
      candidate: actionCandidate(
        'codepac install flagged --configdir download-flags --fullgit --disable_sparse'
      ),
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      inheritedDownloadOptions: { unshallow: true },
    });

    expect(result.plan?.effectiveDownloadOptions).toEqual({ fullGit: true, unshallow: true, disableSparse: true });
    expect(result.nodes[0].effectiveDownloadOptions).toEqual({ fullGit: true, unshallow: true, disableSparse: true });
  });

  it('uses an explicit action platform for both config selection and link targets', async () => {
    const nestedDir = path.join(thirdPartyDir, 'nested');
    await writeConfig(nestedDir, {
      version: '1.0.0',
      repos: {
        mac: [repo('mac-lib')],
        ios: [repo('ios-lib')],
      },
    });

    const result = await resolveDependencyAction({
      projectRoot,
      candidate: actionCandidate(
        'codepac install ios-lib --configdir nested --targetdir generated --platform ios'
      ),
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS-asan'],
    });

    expect(result.status).toBe('resolved');
    expect(result.plan?.effectiveCodepacPlatforms).toEqual(['ios']);
    expect(result.effectiveLinkPlatforms).toEqual(['iOS']);
    expect(result.nodes[0].effectiveLinkPlatforms).toEqual(['iOS']);
    expect(result.nodes[0].dependency.libName).toBe('ios-lib');
  });

  it('allows the same config and target to expand for different real link platforms', async () => {
    const nestedDir = path.join(thirdPartyDir, 'nested');
    await writeConfig(nestedDir, {
      version: '1.0.0',
      repos: { mac: [repo('platform-lib')] },
    });
    const candidate = actionCandidate(
      'codepac install platform-lib --configdir nested --targetdir generated'
    );
    const first = await resolveDependencyAction({
      projectRoot,
      candidate,
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS-asan'],
    });
    const second = await resolveDependencyAction({
      projectRoot,
      candidate,
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
      ancestry: first.ancestry,
    });

    expect(first.status).toBe('resolved');
    expect(second.status).toBe('resolved');
    expect(second.diagnostics).toEqual([]);
  });

  it('supports staged action expansion after a parent dependency creates its config', async () => {
    const candidate = actionCandidate(
      'codepac install staged-lib --configdir staged --targetdir generated'
    );
    const first = await resolveDependencyAction({
      projectRoot,
      candidate,
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
    });

    expect(first.status).toBe('diagnostic');
    expect(first.diagnostics[0].code).toBe('action-config-missing');

    await writeConfig(path.join(thirdPartyDir, 'staged'), {
      version: '1.0.0',
      repos: { common: [repo('staged-lib')] },
    });
    const second = await resolveDependencyAction({
      projectRoot,
      candidate,
      inheritedCodepacPlatforms: ['mac'],
      inheritedLinkPlatforms: ['macOS'],
    });

    expect(second.status).toBe('resolved');
    expect(second.nodes[0].dependency.libName).toBe('staged-lib');
  });

  it('stops child action expansion when disable_action is set', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          {
            command:
              'codepac install parent-lib --configdir parent --targetdir generated --disable_action',
          },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'parent'), {
      version: '1.0.0',
      repos: { common: [repo('parent-lib')] },
      actions: {
        common: [
          { command: 'codepac install child-lib --configdir child --targetdir child-output' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'generated', 'child'), {
      version: '1.0.0',
      repos: { common: [repo('child-lib')] },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.diagnostics).toEqual([]);
    expect(graph.nodes.map((node) => node.dependency.libName)).toEqual(['parent-lib']);
  });

  it('stops child action expansion when the parent action selects no dependency', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          {
            command:
              'codepac install missing-parent --configdir parent --targetdir generated',
          },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'parent'), {
      version: '1.0.0',
      repos: { common: [repo('available-parent')] },
      actions: {
        common: [
          { command: 'codepac install child-lib --configdir child --targetdir child-output' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'generated', 'child'), {
      version: '1.0.0',
      repos: { common: [repo('child-lib')] },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes).toEqual([]);
    expect(graph.diagnostics).toEqual([]);
  });

  it('ignores variables that do not change the CodePac download request', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared-lib --configdir request-a --targetdir generated' },
          { command: 'codepac install shared-lib --configdir request-b --targetdir generated' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-a'), {
      version: '1.0.0',
      vars: { FLAVOR: 'A' },
      repos: { common: [repo('shared-lib', 'shared-commit')] },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-b'), {
      version: '1.0.0',
      vars: { FLAVOR: 'B' },
      repos: { common: [repo('shared-lib', 'shared-commit')] },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes).toHaveLength(1);
    expect(graph.diagnostics).toEqual([]);
    expect(hasGraphErrors(graph)).toBe(false);
  });

  it('按 CodePac 平台筛选 sparse 后合并同一版本请求', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared-lib --configdir request-a --targetdir generated' },
          { command: 'codepac install shared-lib --configdir request-b --targetdir generated' },
        ],
      },
    });
    const sparseA = {
      mac: ['macOS', 'macOS-asan'],
      win: ['Win'],
      linux: ['ubuntu'],
    };
    const sparseB = {
      mac: ['macOS', 'macOS-asan'],
      win: ['Win'],
      ios: ['iOS', 'iOS-asan'],
      linux: ['ubuntu'],
      android: ['android', 'android-asan'],
    };
    await writeConfig(path.join(thirdPartyDir, 'request-a'), {
      version: '1.0.0',
      vars: { SPARSE: JSON.stringify(sparseA) },
      repos: { common: [{ ...repo('shared-lib', 'shared-commit'), sparse: '${SPARSE}' }] },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-b'), {
      version: '1.0.0',
      vars: { SPARSE: JSON.stringify(sparseB) },
      repos: { common: [{ ...repo('shared-lib', 'shared-commit'), sparse: '${SPARSE}' }] },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes).toHaveLength(1);
    expect(graph.diagnostics).toEqual([]);
    expect(hasGraphErrors(graph)).toBe(false);
  });

  it('按 CodePac 规则处理 all 平台和稀疏路径规范化', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared-lib --configdir request-a --targetdir generated' },
          { command: 'codepac install shared-lib --configdir request-b --targetdir generated' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-a'), {
      version: '1.0.0',
      repos: {
        common: [{ ...repo('shared-lib', 'shared-commit'), sparse: { mac: ['macOS', './include', 'include', '../bad', '-bad'] } }],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-b'), {
      version: '1.0.0',
      repos: {
        common: [{ ...repo('shared-lib', 'shared-commit'), sparse: { mac: ['macOS', 'include'], all: ['android'] } }],
      },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes).toHaveLength(1);
    expect(graph.diagnostics).toEqual([]);
    expect(hasGraphErrors(graph)).toBe(false);
  });

  it('在 CodePac 的 all 平台请求中比较所有稀疏内容', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared-lib --configdir request-a --targetdir generated' },
          { command: 'codepac install shared-lib --configdir request-b --targetdir generated' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-a'), {
      version: '1.0.0',
      repos: {
        common: [{ ...repo('shared-lib', 'shared-commit'), sparse: { mac: ['macOS'] } }],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-b'), {
      version: '1.0.0',
      repos: {
        common: [{ ...repo('shared-lib', 'shared-commit'), sparse: { mac: ['macOS'], ios: ['iOS'] } }],
      },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['all'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes).toHaveLength(1);
    expect(graph.diagnostics).toEqual([
      expect.objectContaining({
        code: 'dependency-request-conflict',
        severity: 'error',
      }),
    ]);
  });

  it('在 disable_sparse 时忽略稀疏内容差异', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared-lib --configdir request-a --targetdir generated --disable_sparse' },
          { command: 'codepac install shared-lib --configdir request-b --targetdir generated --disable_sparse' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-a'), {
      version: '1.0.0',
      repos: {
        common: [{ ...repo('shared-lib', 'shared-commit'), sparse: { mac: ['macOS'] } }],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-b'), {
      version: '1.0.0',
      repos: {
        common: [{ ...repo('shared-lib', 'shared-commit'), sparse: { ios: ['iOS'] } }],
      },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes).toHaveLength(1);
    expect(graph.diagnostics).toEqual([]);
  });

  it('keeps the last commit requested for the same project dependency path', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared-lib --configdir request-a --targetdir generated' },
          { command: 'codepac install shared-lib --configdir request-b --targetdir generated' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-a'), {
      version: '1.0.0',
      repos: { common: [repo('shared-lib', 'commit-a')] },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-b'), {
      version: '1.0.0',
      repos: { common: [repo('shared-lib', 'commit-b')] },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0].dependency.commit).toBe('commit-b');
    expect(graph.diagnostics).toEqual([
      expect.objectContaining({
        code: 'dependency-path-conflict',
        severity: 'warning',
        message: expect.stringContaining('同一项目目录的依赖版本将被后续 action 覆盖'),
        previousCommit: 'commit-a',
        currentCommit: 'commit-b',
      }),
    ]);
    expect(graph.diagnostics[0].message).toContain('commit-a');
    expect(graph.diagnostics[0].message).toContain('commit-b');
    expect(graph.diagnostics[0].message).toContain('request-a');
    expect(graph.diagnostics[0].message).toContain('request-b');
    expect(hasGraphErrors(graph)).toBe(false);
  });

  it('reports conflicting sparse requests when variables are identical', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared-lib --configdir sparse-a --targetdir generated' },
          { command: 'codepac install shared-lib --configdir sparse-b --targetdir generated' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'sparse-a'), {
      version: '1.0.0',
      vars: { FLAVOR: 'same' },
      repos: {
        common: [{
          ...repo('shared-lib', 'shared-commit'),
          sparse: { common: ['include-a'] },
        }],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'sparse-b'), {
      version: '1.0.0',
      vars: { FLAVOR: 'same' },
      repos: {
        common: [{
          ...repo('shared-lib', 'shared-commit'),
          sparse: { common: ['include-b'] },
        }],
      },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes).toHaveLength(1);
    expect(graph.diagnostics).toEqual([
      expect.objectContaining({
        code: 'dependency-request-conflict',
        severity: 'error',
        message: expect.stringContaining('include-a'),
      }),
    ]);
    expect(graph.diagnostics[0].message).toContain('include-b');
  });

  it('reports content request conflicts across different target directories', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install shared-lib --configdir request-a --targetdir output-a' },
          { command: 'codepac install shared-lib --configdir request-b --targetdir output-b' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-a'), {
      version: '1.0.0',
      vars: { FLAVOR: 'A' },
      repos: { common: [{ ...repo('shared-lib', 'shared-commit'), url: 'https://example.com/${FLAVOR}/shared-lib.git' }] },
    });
    await writeConfig(path.join(thirdPartyDir, 'request-b'), {
      version: '1.0.0',
      vars: { FLAVOR: 'B' },
      repos: { common: [{ ...repo('shared-lib', 'shared-commit'), url: 'https://example.com/${FLAVOR}/shared-lib.git' }] },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes.map((node) => node.linkedPath).sort()).toEqual([
      path.join('3rdparty', 'output-a', 'shared-lib'),
      path.join('3rdparty', 'output-b', 'shared-lib'),
    ]);
    expect(graph.diagnostics).toEqual([
      expect.objectContaining({
        code: 'dependency-request-conflict',
        severity: 'error',
        message: expect.stringContaining('firstConfig='),
      }),
    ]);
    expect(graph.diagnostics[0].message).toContain('currentRequest=');
  });

  it('reports content request conflicts across project and submodule scopes', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      vars: { FLAVOR: 'main' },
      repos: { common: [{ ...repo('shared-lib', 'shared-commit'), url: 'https://example.com/${FLAVOR}/shared-lib.git' }] },
    });
    await fs.writeFile(
      path.join(projectRoot, '.gitmodules'),
      [
        '[submodule "module-a"]',
        '\tpath = modules/module-a',
        '\turl = https://example.com/module-a.git',
      ].join('\n'),
      'utf-8'
    );
    await writeConfig(path.join(projectRoot, 'modules', 'module-a', '3rdparty'), {
      version: '1.0.0',
      vars: { FLAVOR: 'submodule' },
      repos: { common: [{ ...repo('shared-lib', 'shared-commit'), url: 'https://example.com/${FLAVOR}/shared-lib.git' }] },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: 'all' },
    });

    expect(graph.nodes).toHaveLength(2);
    expect(graph.diagnostics).toEqual([
      expect.objectContaining({
        code: 'dependency-request-conflict',
        severity: 'error',
        scope: path.join('modules', 'module-a'),
      }),
    ]);
    expect(graph.diagnostics[0].message).toContain('firstScope=main');
    expect(graph.diagnostics[0].message).toContain(
      `currentScope=${path.join('modules', 'module-a')}`
    );
  });

  it('uses an exact main config path when the config is in the project root', async () => {
    const mainConfigPath = await writeConfig(projectRoot, {
      version: '1.0.0',
      repos: { common: [repo('root-lib')] },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.diagnostics).toEqual([]);
    expect(graph.nodes).toEqual([
      expect.objectContaining({
        configPath: mainConfigPath,
        targetDir: projectRoot,
        linkedPath: 'root-lib',
        dependency: expect.objectContaining({ libName: 'root-lib' }),
      }),
    ]);
  });

  it('applies named action skipping only when requested by the graph input', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          {
            name: 'skip-me',
            command: 'codepac install nested-lib --configdir nested --targetdir generated',
          },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'nested'), {
      version: '1.0.0',
      repos: { common: [repo('nested-lib')] },
    });

    const complete = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });
    const skipped = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: {
        optionalConfigs: [],
        submodules: [],
        skipActionNames: ['skip-me'],
      },
    });

    expect(complete.nodes.map((node) => node.dependency.libName)).toEqual(['nested-lib']);
    expect(skipped.nodes).toEqual([]);
    expect(skipped.diagnostics).toEqual([]);
  });

  it('reports true recursive actions while allowing sibling reuse of an action target', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [
          { command: 'codepac install reused-lib --configdir reusable --targetdir reused' },
          { command: 'codepac install reused-lib --configdir reusable --targetdir reused' },
          { command: 'codepac install loop-lib --configdir recursive --targetdir recursive' },
        ],
      },
    });
    await writeConfig(path.join(thirdPartyDir, 'reusable'), {
      version: '1.0.0',
      repos: { common: [repo('reused-lib')] },
    });
    await writeConfig(path.join(thirdPartyDir, 'recursive'), {
      version: '1.0.0',
      repos: { common: [repo('loop-lib')] },
      actions: {
        common: [
          { command: 'codepac install loop-lib --configdir . --targetdir .' },
        ],
      },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(hasGraphErrors(graph)).toBe(true);
    expect(graph.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['action-cycle']);
    expect(graph.nodes.filter((node) => node.dependency.libName === 'reused-lib')).toHaveLength(1);
    expect(graph.nodes.find((node) => node.dependency.libName === 'reused-lib')?.targetDir).toBe(
      path.join(thirdPartyDir, 'reused')
    );
  });

  it('reads every platform group when no project platform is known', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: {
        common: [repo('common-lib')],
        mac: [repo('mac-lib')],
        ios: [repo('ios-lib')],
      },
    });

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: [],
      selection: { optionalConfigs: [], submodules: [] },
    });

    expect(graph.nodes.map((node) => node.dependency.libName)).toEqual([
      'common-lib',
      'mac-lib',
      'ios-lib',
    ]);
    expect(graph.nodes.every((node) => node.effectiveLinkPlatforms.length === 0)).toBe(true);
  });

  it('supports all submodules and an explicit submodule selection', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [repo('main-lib')] },
    });
    await fs.writeFile(
      path.join(projectRoot, '.gitmodules'),
      [
        '[submodule "module-a"]',
        '\tpath = modules/module-a',
        '\turl = https://example.com/module-a.git',
        '[submodule "module-b"]',
        '\tpath = modules/module-b',
        '\turl = https://example.com/module-b.git',
      ].join('\n'),
      'utf-8'
    );
    const moduleAConfigDir = path.join(projectRoot, 'modules', 'module-a', '3rdparty');
    const moduleBConfigDir = path.join(projectRoot, 'modules', 'module-b', '3rdparty');
    await writeConfig(moduleAConfigDir, {
      version: '1.0.0',
      repos: { common: [repo('module-a-lib')] },
    });
    await writeConfig(moduleBConfigDir, {
      version: '1.0.0',
      repos: { common: [repo('module-b-lib')] },
    });
    await writeConfig(
      moduleAConfigDir,
      {
        version: '1.0.0',
        repos: { common: [repo('module-a-optional')] },
      },
      'codepac-dep-extra.json'
    );

    const all = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: 'all' },
    });
    const selected = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: {
        optionalConfigs: [],
        submodules: [
          { relativePath: path.join('modules', 'module-a'), optionalConfigs: ['extra'] },
        ],
      },
    });

    expect(all.nodes.map((node) => node.dependency.libName).sort()).toEqual([
      'main-lib',
      'module-a-lib',
      'module-b-lib',
    ]);
    expect(selected.nodes.map((node) => node.dependency.libName).sort()).toEqual([
      'main-lib',
      'module-a-lib',
      'module-a-optional',
    ]);
    expect(all.submodules).toEqual([
      { name: 'module-a', relativePath: path.join('modules', 'module-a'), depCount: 1 },
      { name: 'module-b', relativePath: path.join('modules', 'module-b'), depCount: 1 },
    ]);
    expect(selected.submodules).toEqual(all.submodules);
    expect(
      selected.nodes.find((node) => node.dependency.libName === 'module-a-lib')?.scope
    ).toBe(path.join('modules', 'module-a'));
  });

  it('keeps a discovered invalid submodule config for graph diagnostics', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
    });
    await fs.writeFile(
      path.join(projectRoot, '.gitmodules'),
      [
        '[submodule "invalid-module"]',
        '\tpath = modules/invalid-module',
        '\turl = https://example.com/invalid-module.git',
      ].join('\n'),
      'utf-8'
    );
    const invalidConfigPath = path.join(
      projectRoot,
      'modules',
      'invalid-module',
      '3rdparty',
      'codepac-dep.json'
    );
    await fs.mkdir(path.dirname(invalidConfigPath), { recursive: true });
    await fs.writeFile(invalidConfigPath, '{', 'utf-8');

    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: 'all' },
    });

    expect(graph.diagnostics).toEqual([
      expect.objectContaining({
        code: 'config-invalid',
        severity: 'error',
        configPath: invalidConfigPath,
        scope: path.join('modules', 'invalid-module'),
      }),
    ]);
  });

  it('reports missing optional config, submodule, invalid action and invalid main config', async () => {
    const mainConfigPath = await writeConfig(thirdPartyDir, {
      version: '1.0.0',
      repos: { common: [] },
      actions: {
        common: [{ command: 'codepac install invalid-without-configdir' }],
      },
    });
    const graph = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: {
        optionalConfigs: ['missing'],
        submodules: [{ relativePath: 'missing-submodule', optionalConfigs: [] }],
      },
    });

    expect(graph.diagnostics.map((diagnostic) => diagnostic.code).sort()).toEqual([
      'action-invalid',
      'selected-config-missing',
      'selected-submodule-missing',
    ]);

    await fs.writeFile(mainConfigPath, '{', 'utf-8');
    const invalid = await resolveProjectDependencyGraph({
      projectRoot,
      configPath: mainConfigPath,
      platforms: ['macOS'],
      selection: { optionalConfigs: [], submodules: [] },
    });
    expect(invalid.nodes).toEqual([]);
    expect(invalid.diagnostics[0].code).toBe('config-invalid');
  });
});
