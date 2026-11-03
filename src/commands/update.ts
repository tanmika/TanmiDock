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
    .description('更新 tanmi-dock 到最新版本')
    .option('--beta', '更新到最新测试版本')
    .action(async (options) => {
      try {
        await updateSelf(options.beta);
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
  beta: boolean,
  packageJsonPath = fileURLToPath(new URL('../../package.json', import.meta.url))
): Promise<void> {
  const pkg = beta ? 'tanmi-dock@beta' : 'tanmi-dock@latest';
  const tag = beta ? 'beta' : 'latest';
  const installation = await resolveUpdateInstallation(packageJsonPath);

  info(`正在更新到 ${tag} 版本...`);
  info(`[update] 安装目标: source=${installation.source}, running=${installation.runningVersion}, current=${installation.currentVersion}, prefix=${installation.prefix}, node=${process.execPath}`);
  info(`[update] 调用 npm: npm install -g ${pkg}, prefix=${installation.prefix}`);
  blank();

  await installUpdate(pkg, installation.prefix);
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

async function installUpdate(pkg: string, prefix: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('npm', ['install', '-g', pkg], {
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

export const updateCommandInternals = { updateSelf };
