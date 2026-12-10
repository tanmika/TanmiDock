import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateCommandInternals } from '../../src/commands/update.js';

describe.skipIf(process.platform === 'win32')('update 跨 Node 安装更新', () => {
  let tempDir: string;
  let installedPrefix: string;
  let activePrefix: string;
  let installedPackageJson: string;
  let requestPath: string;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-dock-update-test-')));
    installedPrefix = path.join(tempDir, 'node 20');
    activePrefix = path.join(tempDir, 'node 22');
    installedPackageJson = path.join(installedPrefix, 'lib/node_modules/tanmi-dock/package.json');
    requestPath = path.join(tempDir, 'npm-request.json');
    for (const prefix of [installedPrefix, activePrefix]) {
      const packageDir = path.join(prefix, 'lib/node_modules/tanmi-dock');
      await fs.mkdir(packageDir, { recursive: true });
      await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({
        name: 'tanmi-dock', version: '1.1.0-beta9',
      }));
    }

    const binDir = path.join(activePrefix, 'bin');
    await fs.mkdir(binDir);
    // 仅替代外部 npm 服务，安装位置识别、子进程调用和版本读取都执行真实实现。
    await fs.writeFile(path.join(binDir, 'npm'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'root') {
  console.log(process.env.UPDATE_TEST_NPM_ROOT);
} else {
  const prefix = process.env.npm_config_prefix;
  fs.writeFileSync(process.env.UPDATE_TEST_REQUEST, JSON.stringify({ args, prefix }));
  if (process.env.UPDATE_TEST_NPM_FAILURE) process.exit(7);
  const versions = { 'tanmi-dock@beta': '1.1.0-beta10', 'tanmi-dock@latest': '1.0.3', 'tanmi-dock@dev': '1.1.0-dev.1' };
  fs.writeFileSync(path.join(prefix, 'lib/node_modules/tanmi-dock/package.json'), JSON.stringify({
    name: 'tanmi-dock', version: versions[args[2]],
  }));
}
`, { mode: 0o755 });

    vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv('npm_config_prefix', activePrefix);
    vi.stubEnv('NPM_CONFIG_PREFIX', activePrefix);
    vi.stubEnv('UPDATE_TEST_NPM_ROOT', path.join(activePrefix, 'lib/node_modules'));
    vi.stubEnv('UPDATE_TEST_REQUEST', requestPath);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('从链接位置识别原安装并在带空格的目录中完成 beta 更新', async () => {
    const linkedPackageJson = path.join(tempDir, 'linked-package.json');
    await fs.symlink(installedPackageJson, linkedPackageJson);

    await updateCommandInternals.updateSelf({ tag: 'beta' }, linkedPackageJson);

    expect(JSON.parse(await fs.readFile(requestPath, 'utf8'))).toEqual({
      args: ['install', '-g', 'tanmi-dock@beta'], prefix: installedPrefix,
    });
    expect(JSON.parse(await fs.readFile(installedPackageJson, 'utf8')).version).toBe('1.1.0-beta10');
    const activePackageJson = path.join(activePrefix, 'lib/node_modules/tanmi-dock/package.json');
    expect(JSON.parse(await fs.readFile(activePackageJson, 'utf8')).version).toBe('1.1.0-beta9');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('1.1.0-beta9 -> 1.1.0-beta10'));
  });

  it('从源码运行时采用当前 npm 的全局目录并核验其中的版本', async () => {
    const sourcePackageJson = fileURLToPath(new URL('../../package.json', import.meta.url));
    await updateCommandInternals.updateSelf({ tag: 'beta' }, sourcePackageJson);

    expect(JSON.parse(await fs.readFile(requestPath, 'utf8')).prefix).toBe(activePrefix);
    const activePackageJson = path.join(activePrefix, 'lib/node_modules/tanmi-dock/package.json');
    expect(JSON.parse(await fs.readFile(activePackageJson, 'utf8')).version).toBe('1.1.0-beta10');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`package=${activePackageJson}, version=1.1.0-beta10`));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('1.1.0-beta9 -> 1.1.0-beta10'));
  });

  it('默认更新继续使用 latest 标签并报告实际安装版本', async () => {
    await updateCommandInternals.updateSelf({ tag: 'latest' }, installedPackageJson);

    expect(JSON.parse(await fs.readFile(requestPath, 'utf8')).args).toEqual([
      'install', '-g', 'tanmi-dock@latest',
    ]);
    expect(JSON.parse(await fs.readFile(installedPackageJson, 'utf8')).version).toBe('1.0.3');
  });

  it('按标签和指定 npm 源更新到 dev 版本', async () => {
    await updateCommandInternals.updateSelf(
      { tag: 'dev', registry: 'https://npm.truesightai.com/' },
      installedPackageJson
    );

    expect(JSON.parse(await fs.readFile(requestPath, 'utf8')).args).toEqual([
      'install', '-g', 'tanmi-dock@dev', '--registry', 'https://npm.truesightai.com/',
    ]);
    expect(JSON.parse(await fs.readFile(installedPackageJson, 'utf8')).version).toBe('1.1.0-dev.1');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('1.1.0-beta9 -> 1.1.0-dev.1（dev）'));
  });

  it('npm 安装失败时返回退出状态及安装位置', async () => {
    vi.stubEnv('UPDATE_TEST_NPM_FAILURE', '1');

    await expect(updateCommandInternals.updateSelf({ tag: 'beta' }, installedPackageJson))
      .rejects.toThrow(`npm 安装失败: exitCode=7, signal=none, prefix=${installedPrefix}`);
  });
});

describe('update 目标解析', () => {
  const { resolveUpdateTarget } = updateCommandInternals;

  it('默认 latest，--beta 与 beta 标签等价', () => {
    expect(resolveUpdateTarget(undefined, {})).toEqual({ tag: 'latest', registry: undefined });
    expect(resolveUpdateTarget(undefined, { beta: true })).toEqual({ tag: 'beta', registry: undefined });
    expect(resolveUpdateTarget('beta', { beta: true })).toEqual({ tag: 'beta', registry: undefined });
  });

  it('接受任意发布标签和 http/https 源地址', () => {
    expect(resolveUpdateTarget('dev', { registry: 'https://npm.truesightai.com' })).toEqual({
      tag: 'dev',
      registry: 'https://npm.truesightai.com/',
    });
  });

  it('拒绝冲突参数、无效标签和无效源地址', () => {
    expect(() => resolveUpdateTarget('dev', { beta: true })).toThrow('--beta 与版本标签 dev 不能同时使用');
    expect(() => resolveUpdateTarget('1.1.0', {})).toThrow('无效的版本标签: 1.1.0');
    expect(() => resolveUpdateTarget('dev', { registry: 'not a url' })).toThrow('无效的 npm 源地址');
    expect(() => resolveUpdateTarget('dev', { registry: 'file:///tmp' })).toThrow('只支持 http/https');
  });
});
