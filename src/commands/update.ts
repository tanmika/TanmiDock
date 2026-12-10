/**
 * update 命令 - 更新 tanmi-dock 版本
 */
import { Command } from 'commander';
import { execFile, spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import semver from 'semver';
import { info, success, error, blank } from '../utils/logger.js';

const execFileAsync = promisify(execFile);
const PACKAGE_NAME = 'tanmi-dock';
/** npm dist-tag 只允许字母、数字、点、下划线和连字符，且不能是版本号形式。 */
const DIST_TAG_PATTERN = /^[A-Za-z][\w.-]*$/;

export interface UpdateTarget {
  tag: string;
  registry?: string;
}

/** 解析 `td update [tag] [--beta] [--registry <url>]`，`--beta` 保留为 `td update beta` 的兼容写法。 */
export function resolveUpdateTarget(
  tagArgument: string | undefined,
  options: { beta?: boolean; registry?: string }
): UpdateTarget {
  const tagInput = tagArgument?.trim();
  if (options.beta && tagInput && tagInput !== 'beta') {
    throw new Error(`--beta 与版本标签 ${tagInput} 不能同时使用`);
  }
  const tag = tagInput || (options.beta ? 'beta' : 'latest');
  if (!DIST_TAG_PATTERN.test(tag)) {
    throw new Error(`无效的版本标签: ${tag}（示例: latest、beta、dev）`);
  }
  let registry: string | undefined;
  if (options.registry !== undefined) {
    let url: URL;
    try {
      url = new URL(options.registry.trim());
    } catch {
      throw new Error(`无效的 npm 源地址: ${options.registry}`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`npm 源地址只支持 http/https: ${options.registry}`);
    }
    registry = url.toString();
  }
  return { tag, registry };
}

interface UpdateInstallation {
  prefix: string;
  packageJsonPath: string;
  currentVersion: string;
  runningVersion: string;
  source: 'installed-package' | 'npm-global';
}

/**
 * 创建 update 命令
 */
export function createUpdateCommand(): Command {
  return new Command('update')
    .description('更新 tanmi-dock 到指定发布标签的最新版本')
    .argument('[tag]', '发布标签，如 latest、beta、dev（默认 latest）')
    .option('--beta', '更新到最新测试版本（等同于 td update beta）')
    .option('--registry <url>', '从指定 npm 源安装，如 https://npm.truesightai.com/')
    .addHelpText(
      'after',
      `
示例:
  td update                     更新到最新正式版本
  td update beta                更新到最新测试版本
  td update dev --registry https://npm.truesightai.com/   从指定 npm 源更新到 dev 版本`
    )
    .action(async (tag: string | undefined, options) => {
      try {
        await updateSelf(resolveUpdateTarget(tag, options));
      } catch (cause) {
        error(`更新失败: ${cause instanceof Error ? cause.message : String(cause)}`);
        process.exitCode = 1;
      }
    });
}

/**
 * 执行自更新
 */
async function updateSelf(
  target: UpdateTarget,
  packageJsonPath = fileURLToPath(new URL('../../package.json', import.meta.url))
): Promise<void> {
  const { tag, registry } = target;
  const pkg = `${PACKAGE_NAME}@${tag}`;
  const npmArgs = ['install', '-g', pkg, ...(registry ? ['--registry', registry] : [])];
  const installation = await resolveUpdateInstallation(packageJsonPath);

  info(`正在更新到 ${tag} 版本${registry ? `（npm 源: ${registry}）` : ''}...`);
  info(`[update] 安装目标: source=${installation.source}, running=${installation.runningVersion}, current=${installation.currentVersion}, prefix=${installation.prefix}, node=${process.execPath}`);
  info(`[update] 调用 npm: npm ${npmArgs.join(' ')}, prefix=${installation.prefix}`);
  blank();

  await installUpdate(npmArgs, installation.prefix);
  const installedVersion = await readPackageVersion(installation.packageJsonPath);
  info(`[update] 版本核验完成: package=${installation.packageJsonPath}, version=${installedVersion}`);
  blank();
  success(`更新完成: ${installation.currentVersion} -> ${installedVersion}（${tag}）`);
}

/** 链接入口与当前 Node 可以属于不同安装；更新目标以实际软件包位置为准。 */
async function resolveUpdateInstallation(packageJsonPath: string): Promise<UpdateInstallation> {
  const actualPackageJsonPath = await fs.realpath(packageJsonPath);
  const runningVersion = await readPackageVersion(actualPackageJsonPath);
  const packageDir = path.dirname(actualPackageJsonPath);
  const nodeModulesDir = path.dirname(packageDir);
  const globalRoot = path.dirname(nodeModulesDir);
  if (
    path.basename(packageDir) === PACKAGE_NAME &&
    path.basename(nodeModulesDir) === 'node_modules' &&
    (process.platform === 'win32' || path.basename(globalRoot) === 'lib')
  ) {
    return {
      prefix: process.platform === 'win32' ? globalRoot : path.dirname(globalRoot),
      packageJsonPath: actualPackageJsonPath,
      currentVersion: runningVersion,
      runningVersion,
      source: 'installed-package',
    };
  }

  // 从源码运行时，安装目标仍采用当前 npm 的全局目录。
  const { stdout } = await execFileAsync('npm', ['root', '--global'], {
    shell: process.platform === 'win32',
  });
  const npmRoot = stdout.trim();
  if (!path.isAbsolute(npmRoot) || path.basename(npmRoot) !== 'node_modules') {
    throw new Error(`npm 返回的全局模块目录无效: ${npmRoot}`);
  }
  const targetPackageJsonPath = path.join(npmRoot, PACKAGE_NAME, 'package.json');
  let currentVersion = '未安装';
  try {
    currentVersion = await readPackageVersion(targetPackageJsonPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
  }
  return {
    prefix: process.platform === 'win32' ? path.dirname(npmRoot) : path.dirname(path.dirname(npmRoot)),
    packageJsonPath: targetPackageJsonPath,
    currentVersion,
    runningVersion,
    source: 'npm-global',
  };
}

async function readPackageVersion(packageJsonPath: string): Promise<string> {
  const packageInfo = JSON.parse(await fs.readFile(packageJsonPath, 'utf-8'));
  if (packageInfo.name !== PACKAGE_NAME || typeof packageInfo.version !== 'string' || !semver.valid(packageInfo.version)) {
    throw new Error(`无法确认安装包版本: ${packageJsonPath}`);
  }
  return packageInfo.version;
}

async function installUpdate(npmArgs: string[], prefix: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('npm', npmArgs, {
      stdio: 'inherit',
      shell: process.platform === 'win32',
      // 通过环境变量传递目录，避免 Windows Shell 拆分带空格的安装位置。
      env: { ...process.env, npm_config_prefix: prefix, NPM_CONFIG_PREFIX: prefix },
    });

    child.once('close', (code, signal) => {
      info(`[update] npm 执行结束: exitCode=${code ?? 'null'}, signal=${signal ?? 'none'}, prefix=${prefix}`);
      if (code !== 0 || signal) {
        reject(new Error(`npm 安装失败: exitCode=${code ?? 'null'}, signal=${signal ?? 'none'}, prefix=${prefix}`));
        return;
      }
      resolve();
    });

    child.once('error', (cause) => {
      reject(new Error(`无法启动 npm: ${cause.message}, prefix=${prefix}`));
    });
  });
}

export const updateCommandInternals = { updateSelf, resolveUpdateTarget };
