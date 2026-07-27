/**
 * dashboard - 工作台首页
 * 直接运行 tanmi-dock 不带参数时显示
 */
import { getRegistry } from '../core/registry.js';
import type RegistryManager from '../core/registry.js';
import * as config from '../core/config.js';
import { colorize, blank } from '../utils/logger.js';
import { shrinkHome } from '../core/platform.js';
import { formatBytes } from '../utils/progress.js';
import { createRequire } from 'module';
import type { DockConfig } from '../types/index.js';
import { SpaceService } from '../core/space/service.js';
import type { StoreSpaceSnapshot } from '../core/space/types.js';

// 读取 package.json 版本
const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { version: string };

/**
 * Logo 上色：░ 保持默认色，实心字符用指定颜色
 */
function colorizeLogo(text: string, color: 'red' | 'cyan'): string {
  return text
    .split('')
    .map((char) => (char === '░' ? char : colorize(char, color)))
    .join('');
}

// Pagga 字体 LOGO
const LOGO_TANMI = [
  '░▀█▀░█▀█░█▀█░█▄█░▀█▀',
  '░░█░░█▀█░█░█░█░█░░█░',
  '░░▀░░▀░▀░▀░▀░▀░▀░▀▀▀',
];

const LOGO_DOCK = [
  '░█▀▄░█▀█░█▀▀░█░█',
  '░█░█░█░█░█░░░█▀▄',
  '░▀▀░░▀▀▀░▀▀▀░▀░▀',
];

/**
 * 显示工作台首页
 */
export async function showDashboard(): Promise<void> {
  const cfg = await config.load({ migrate: false });
  const version = pkg.version;

  // 显示 LOGO
  blank();
  for (let i = 0; i < LOGO_TANMI.length; i++) {
    const tanmi = colorizeLogo(LOGO_TANMI[i], 'red');
    const dock = LOGO_DOCK[i];
    if (i === 0) {
      console.log(`${tanmi}${dock}  v${version}`);
    } else {
      console.log(`${tanmi}${dock}`);
    }
  }
  blank();

  // 检查是否已初始化
  if (!cfg) {
    console.log(colorize('  尚未初始化，请先运行: td init', 'yellow'));
    blank();
    showQuickStart();
    return;
  }

  // 获取 Store 状态
  let registry: RegistryManager | null = null;
  let registryError: string | null = null;
  try {
    const reg = getRegistry();
    await reg.load({
      migrate: false,
      recoverStoreImports: false,
      recoverProjectTransactions: false,
    });
    registry = reg;
  } catch (err) {
    registryError = (err as Error).message;
  }

  let spaceSnapshot: StoreSpaceSnapshot | null = null;
  let spaceError: string | null = null;
  if (registry) {
    try {
      spaceSnapshot = await new SpaceService(registry, cfg.storePath).buildSnapshot('summary');
    } catch (err) {
      spaceError = (err as Error).message;
      spaceSnapshot = null;
    }
  }

  showStoreStatus(cfg, registry, spaceSnapshot);
  blank();
  showReferenceStatus(registry, spaceSnapshot);
  blank();
  showSystemHealth(
    registry,
    spaceSnapshot,
    registryError,
    spaceError,
    config.checkConfigVersion(cfg) === 'migrate'
  );
  blank();
  showQuickCommands();
  blank();

  // 检查更新
  const { checkForUpdates } = await import('../utils/update-check.js');
  await checkForUpdates();
}

/**
 * Store 状态
 */
function showStoreStatus(
  cfg: DockConfig,
  registry: RegistryManager | null,
  snapshot: StoreSpaceSnapshot | null
): void {
  console.log(colorize('Store 状态', 'bold'));

  const storePath = shrinkHome(cfg.storePath);
  console.log(`   路径        ${storePath}`);

  if (registry && snapshot) {
    const spaceService = new SpaceService(registry, cfg.storePath);
    const candidates = spaceService.getCleanupCandidates(snapshot);
    const platformCount = candidates.reduce((sum, candidate) => sum + candidate.platforms.length, 0);
    const sharing = spaceService.getSharingReport(snapshot);
    console.log(`   库数量      ${colorize(String(platformCount), 'cyan')}`);
    console.log(`   实际占用    ${colorize(formatBytes(snapshot.totals.physical.bytes), 'cyan')}`);
    if (snapshot.totals.differenceBytes !== 0) {
      console.log(`   登记容量    ${colorize(formatBytes(snapshot.totals.registered.bytes), 'yellow')}`);
    }
    if (sharing.saved.bytes > 0) {
      console.log(`   共享节省约  ${colorize(formatBytes(sharing.saved.bytes), 'green')}`);
    }
  } else {
    console.log(`   库数量      ${colorize('-', 'gray')}`);
    console.log(`   占用空间    ${colorize('-', 'gray')}`);
  }
}

/**
 * 引用状态
 */
function showReferenceStatus(
  registry: RegistryManager | null,
  snapshot: StoreSpaceSnapshot | null
): void {
  console.log(colorize('引用状态', 'bold'));

  if (!registry) {
    console.log(`   注册项目    ${colorize('-', 'gray')}`);
    console.log(`   被引用库    ${colorize('-', 'gray')}`);
    console.log(`   无引用库    ${colorize('-', 'gray')}`);
    return;
  }

  const projects = registry.listProjects();
  if (!snapshot) {
    console.log(`   注册项目    ${colorize(String(projects.length), 'cyan')}`);
    console.log(`   被引用库    ${colorize('-', 'gray')}`);
    console.log(`   无引用库    ${colorize('-', 'gray')}`);
    return;
  }
  const candidates = snapshot
    ? new SpaceService(registry, snapshot.storePath).getCleanupCandidates(snapshot)
    : [];
  const platforms = candidates.flatMap((candidate) => candidate.platforms);
  const referencedCount = platforms.filter(
    (platform) => platform.referenceStatus === 'referenced'
  ).length;
  const unreferencedCount = platforms.filter(
    (platform) => platform.referenceStatus === 'unreferenced'
  ).length;
  const uncertainCount = platforms.length - referencedCount - unreferencedCount;

  console.log(`   注册项目    ${colorize(String(projects.length), 'cyan')}`);
  console.log(`   被引用库    ${colorize(String(referencedCount), 'cyan')}`);

  if (unreferencedCount > 0) {
    console.log(
      `   无引用库    ${colorize(String(unreferencedCount), 'yellow')} ${colorize(`(约 ${formatBytes(snapshot?.totals.reclaimable.bytes ?? 0)})`, 'yellow')}`
    );
  } else {
    console.log(`   无引用库    ${colorize('0', 'green')}`);
  }
  if (uncertainCount > 0) {
    console.log(`   引用待确认  ${colorize(String(uncertainCount), 'yellow')}`);
  }
}

/**
 * 系统健康状态
 */
function showSystemHealth(
  registry: RegistryManager | null,
  snapshot: StoreSpaceSnapshot | null,
  registryError: string | null,
  spaceError: string | null,
  configNeedsMigration: boolean
): void {
  console.log(colorize('系统健康', 'bold'));

  if (!registry) {
    console.log(`   ${colorize('[warn]', 'yellow')} Registry 不可用，运行 td check 检查`);
    if (registryError) {
      console.log(`   ${colorize('[warn]', 'yellow')} Registry 只读检查失败: ${registryError}`);
    }
    return;
  }

  // 简单健康检查
  const issues: string[] = [];
  if (configNeedsMigration) issues.push('配置等待下次写入命令迁移');
  if (spaceError) issues.push(`空间摘要失败: ${spaceError}`);

  // 检查无引用库数量
  const candidates = snapshot
    ? new SpaceService(registry, snapshot.storePath).getCleanupCandidates(snapshot)
    : [];
  const unreferencedCount = candidates
    .flatMap((candidate) => candidate.platforms)
    .filter((platform) => platform.referenceStatus === 'unreferenced')
    .length;
  if (unreferencedCount > 10) {
    issues.push(`${unreferencedCount} 个无引用库可清理`);
  }
  if (snapshot && snapshot.totals.differenceBytes !== 0) {
    issues.push('磁盘占用与登记容量存在差异');
  }

  if (issues.length === 0) {
    console.log(`   ${colorize('[ok]', 'green')} 正常`);
  } else {
    console.log(`   ${colorize('[warn]', 'yellow')} ${issues.join(', ')}`);
  }
}

/**
 * 快捷操作
 */
function showQuickCommands(): void {
  console.log(colorize('快捷操作', 'bold'));
  console.log('   td link     链接当前项目     td status   查看链接状态');
  console.log('   td clean    清理无引用库     td config   修改配置');
}

/**
 * 快速上手（未初始化时）
 */
function showQuickStart(): void {
  console.log(colorize('快速上手', 'bold'));
  console.log('   td init     初始化配置');
  console.log('   td --help   查看帮助');
}
