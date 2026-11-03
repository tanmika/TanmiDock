/**
 * config 命令 - 查看/修改配置
 */
import { Command } from 'commander';
import { ensureInitialized } from '../core/guard.js';
import * as config from '../core/config.js';
import { shrinkHome, expandHome } from '../core/platform.js';
import { info, error, success, title, blank, colorize } from '../utils/logger.js';
import {
  selectWithCancel,
  confirmWithCancel,
  inputWithCancel,
  PROMPT_CANCELLED,
} from '../utils/prompt.js';
import type { DockConfig, CleanStrategy, LogLevel, ProxyConfig, UnverifiedLocalStrategy } from '../types/index.js';
import { DEFAULT_DOWNLOAD_TIMEOUT_MINUTES } from '../types/index.js';

/**
 * 创建 config 命令
 */
export function createConfigCommand(): Command {
  const cmd = new Command('config')
    .description('查看或修改配置')
    .addHelpText(
      'after',
      `
无参数时进入交互式配置界面，可视化查看和修改所有配置项。

配置项:
  storePath                存储路径，依赖库存放目录
  cleanStrategy            清理策略: unreferenced/unused/capacity/manual
  unusedDays               未使用天数阈值 (unused 策略时生效)
  unreferencedThreshold    无引用容量阈值 (capacity 策略时生效)，格式: 10GB
  maxStoreSize             最大存储大小，兼容旧配置使用
  autoDownload             缺失依赖时是否自动下载: true/false
  gitLightweightDownload   Git 非完整拉取，可有效降低空间消耗: true/false
  downloadTimeout          单个库下载时限（分钟），unlimited 表示不限时，默认 10
  sharedSymlinkFolders     _shared 一级目录是否使用符号链接: true/false
  concurrency              并发下载数: 1/2/3/5/99(不限制)
  logLevel                 日志级别: debug/verbose/info/warn/error
  proxy                    代理地址，JSON 格式: {"http":"...","https":"..."}
  unverifiedLocalStrategy  本地库无法验证 commit 时的策略: download/absorb

示例:
  td config                              交互式配置
  td config get storePath                获取存储路径
  td config get sharedSymlinkFolders     获取 _shared 目录链接策略
  td config set concurrency 5            设置并发数
  td config set gitLightweightDownload false  使用完整拉取
  td config set downloadTimeout 30       单个库下载最多 30 分钟
  td config set downloadTimeout unlimited  下载不限时
  td config set sharedSymlinkFolders false  临时切换为复制模式
  td config set proxy '{"http":"http://127.0.0.1:7890"}'`
    );

  // 默认进入交互式配置
  cmd.action(async () => {
    await ensureInitialized();
    await showConfig();
  });

  // get 子命令
  cmd
    .command('get <key>')
    .description('获取配置项的值')
    .action(async (key: string) => {
      await ensureInitialized();
      await getConfigValue(key);
    });

  // set 子命令
  cmd
    .command('set <key> <value>')
    .description('设置配置项的值')
    .action(async (key: string, value: string) => {
      await ensureInitialized();
      await setConfigValue(key, value);
    });

  return cmd;
}

/**
 * 配置项元数据
 */
interface ConfigMeta {
  key: keyof DockConfig;
  label: string;
  description: string;
  editable: boolean;
  type: 'string' | 'number' | 'boolean' | 'select' | 'proxy' | 'timeout';
  options?: { value: string; name: string }[];
  showWhen?: (cfg: DockConfig) => boolean; // 条件显示
}

const READABLE_CONFIG_KEYS = [
  'version',
  'initialized',
  'storePath',
  'cleanStrategy',
  'unusedDays',
  'unreferencedThreshold',
  'maxStoreSize',
  'autoDownload',
  'gitLightweightDownload',
  'downloadTimeout',
  'sharedSymlinkFolders',
  'concurrency',
  'logLevel',
  'proxy',
  'unverifiedLocalStrategy',
] as const;

const WRITABLE_CONFIG_KEYS = READABLE_CONFIG_KEYS.filter(
  (key) => key !== 'version' && key !== 'initialized'
);

const CONFIG_META: ConfigMeta[] = [
  { key: 'version', label: '版本', description: '配置文件版本', editable: false, type: 'string' },
  { key: 'storePath', label: '存储路径', description: '依赖库存放目录', editable: true, type: 'string' },
  {
    key: 'cleanStrategy',
    label: '清理策略',
    description: '自动清理未使用库的策略',
    editable: true,
    type: 'select',
    options: [
      { value: 'unreferenced', name: '无项目使用时清理' },
      { value: 'unused', name: '长期未使用时清理' },
      { value: 'capacity', name: '占用空间超限时清理' },
      { value: 'manual', name: '仅手动清理' },
    ],
  },
  {
    key: 'unusedDays',
    label: '未使用天数',
    description: 'unused 策略的天数阈值',
    editable: true,
    type: 'number',
    showWhen: (cfg) => cfg.cleanStrategy === 'unused',
  },
  {
    key: 'unreferencedThreshold',
    label: '无引用容量阈值',
    description: '无引用库超过此容量时触发清理 (GB)',
    editable: true,
    type: 'number',
    showWhen: (cfg) => cfg.cleanStrategy === 'capacity',
  },
  {
    key: 'maxStoreSize',
    label: '最大存储大小',
    description: '保留给旧配置的最大存储大小限制',
    editable: true,
    type: 'number',
  },
  { key: 'autoDownload', label: '自动下载', description: '缺失依赖时自动下载', editable: true, type: 'boolean' },
  {
    key: 'gitLightweightDownload',
    label: 'Git 轻量下载',
    description: '使用 Git 非完整拉取，可有效降低空间消耗',
    editable: true,
    type: 'boolean',
  },
  {
    key: 'downloadTimeout',
    label: '下载时限',
    description: '单个库 Git/CodePac 下载的最长时间',
    editable: true,
    type: 'timeout',
  },
  {
    key: 'sharedSymlinkFolders',
    label: '共享目录符号链接',
    description: '_shared 一级目录是否优先使用符号链接',
    editable: true,
    type: 'boolean',
  },
  {
    key: 'concurrency',
    label: '并发数',
    description: '同时下载的最大数量',
    editable: true,
    type: 'select',
    options: [
      { value: '1', name: '1' },
      { value: '2', name: '2' },
      { value: '3', name: '3' },
      { value: '5', name: '5' },
      { value: '99', name: '不限制' },
    ],
  },
  {
    key: 'logLevel',
    label: '日志级别',
    description: '控制日志输出详细程度',
    editable: true,
    type: 'select',
    options: [
      { value: 'debug', name: '调试' },
      { value: 'verbose', name: '详细' },
      { value: 'info', name: '常规' },
      { value: 'warn', name: '警告' },
      { value: 'error', name: '错误' },
    ],
  },
  { key: 'proxy', label: '代理设置', description: 'HTTP/HTTPS 代理配置', editable: true, type: 'proxy' },
  {
    key: 'unverifiedLocalStrategy',
    label: '本地库策略',
    description: '本地库 commit 无法验证时的处理策略',
    editable: true,
    type: 'select',
    options: [
      { value: 'download', name: '从远程重新下载' },
      { value: 'absorb', name: '信任本地版本' },
    ],
  },
];

/**
 * 清理策略汉化映射
 */
const CLEAN_STRATEGY_LABELS: Record<CleanStrategy, string> = {
  unreferenced: '无项目使用时清理',
  unused: '长期未使用时清理',
  capacity: '占用空间超限时清理',
  manual: '仅手动清理',
};

/**
 * 日志级别汉化映射
 */
const LOG_LEVEL_LABELS: Record<LogLevel, string> = {
  debug: '调试',
  verbose: '详细',
  info: '常规',
  warn: '警告',
  error: '错误',
};

/**
 * 未验证本地库策略汉化映射
 */
const UNVERIFIED_LOCAL_STRATEGY_LABELS: Record<UnverifiedLocalStrategy, string> = {
  download: '从远程重新下载',
  absorb: '信任本地版本',
};

/**
 * 格式化配置值用于显示
 */
function formatValue(key: keyof DockConfig, value: unknown): string {
  if (key === 'downloadTimeout') {
    // 旧配置没有该项时按默认时限运行，显示实际生效值
    const minutes = (value as number | undefined) ?? DEFAULT_DOWNLOAD_TIMEOUT_MINUTES;
    return minutes === 0 ? '不限时' : `${minutes} 分钟`;
  }
  if (value === undefined || value === null) {
    return colorize('(未设置)', 'dim');
  }
  if (key === 'storePath' && typeof value === 'string') {
    return shrinkHome(value);
  }
  if (key === 'cleanStrategy') {
    const strategy = value as CleanStrategy;
    return CLEAN_STRATEGY_LABELS[strategy] || strategy;
  }
  if (key === 'logLevel') {
    const level = value as LogLevel;
    return LOG_LEVEL_LABELS[level] || level;
  }
  if (key === 'unverifiedLocalStrategy') {
    const strategy = value as UnverifiedLocalStrategy;
    return UNVERIFIED_LOCAL_STRATEGY_LABELS[strategy] || strategy;
  }
  if (key === 'concurrency') {
    const num = value as number;
    return num >= 99 ? '不限制' : `${num}`;
  }
  if (key === 'unreferencedThreshold') {
    const bytes = value as number;
    const gb = Math.round(bytes / (1024 * 1024 * 1024));
    return `${gb} GB`;
  }
  if (key === 'proxy') {
    const proxy = value as ProxyConfig;
    if (!proxy.http && !proxy.https) {
      return colorize('(未设置)', 'dim');
    }
    return proxy.http || proxy.https || '';
  }
  if (typeof value === 'boolean') {
    return value ? colorize('是', 'green') : colorize('否', 'yellow');
  }
  return String(value);
}

/**
 * 显示配置并进入交互式编辑
 */
async function showConfig(): Promise<void> {
  const cfg = await config.load();

  if (!cfg) {
    error('配置文件不存在');
    process.exit(1);
  }

  await interactiveConfig(cfg);
}

/**
 * 交互式配置界面
 */
async function interactiveConfig(cfg: DockConfig): Promise<void> {
  while (true) {
    console.clear();
    title('TanmiDock 配置');
    blank();

    // 显示当前配置（根据条件过滤）
    const visibleConfigs = CONFIG_META.filter((m) => !m.showWhen || m.showWhen(cfg));
    for (const meta of visibleConfigs) {
      const value = cfg[meta.key];
      console.log(`  ${colorize(meta.label.padEnd(10), 'cyan')} ${formatValue(meta.key, value)}`);
    }

    blank();
    const { getConfigPath } = await import('../core/platform.js');
    info(`配置文件: ${shrinkHome(getConfigPath())}`);
    blank();

    // 选择操作（只显示可见且可编辑的配置项）
    const editableConfigs = visibleConfigs.filter((m) => m.editable);
    const choices = [
      ...editableConfigs.map((m) => ({
        value: m.key,
        name: `${m.label} - ${m.description}`,
      })),
      { value: '_exit' as const, name: colorize('← 退出', 'dim') },
    ];

    const selected = await selectWithCancel({
      message: '选择要修改的配置项:',
      choices,
    });

    // ESC 或选择退出都退出
    if (selected === PROMPT_CANCELLED || selected === '_exit') {
      break;
    }

    // 编辑选中的配置项
    const meta = CONFIG_META.find((m) => m.key === selected)!;
    const newValue = await editConfigValue(meta, cfg[meta.key]);

    if (newValue !== undefined && newValue !== PROMPT_CANCELLED) {
      try {
        await config.set(meta.key, newValue as never);
        cfg[meta.key] = newValue as never;
        success(`已更新: ${meta.label}`);
        await sleep(800);
      } catch (err) {
        error((err as Error).message);
        await sleep(1500);
      }
    }
  }
}

/**
 * 编辑单个配置值
 */
async function editConfigValue(meta: ConfigMeta, currentValue: unknown): Promise<unknown> {
  blank();
  info(`当前值: ${formatValue(meta.key, currentValue)}`);
  blank();

  switch (meta.type) {
    case 'string': {
      const result = await inputWithCancel({
        message: `输入新的 ${meta.label}:`,
        default: currentValue as string | undefined,
      });
      if (result === PROMPT_CANCELLED) return PROMPT_CANCELLED;
      if (meta.key === 'storePath') {
        return expandHome(result);
      }
      return result || undefined;
    }

    case 'number': {
      // unreferencedThreshold 使用 GB 单位编辑
      const isThreshold = meta.key === 'unreferencedThreshold';
      const defaultValue =
        currentValue !== undefined
          ? isThreshold
            ? String(Math.round((currentValue as number) / (1024 * 1024 * 1024)))
            : String(currentValue)
          : '';
      const result = await inputWithCancel({
        message: `输入新的 ${meta.label}${isThreshold ? ' (GB)' : ''}:`,
        default: defaultValue,
        validate: (val) => {
          if (!val) return true; // 允许清空
          const num = parseInt(val, 10);
          if (isNaN(num) || num < 1) return '请输入有效的正整数';
          return true;
        },
      });
      if (result === PROMPT_CANCELLED) return PROMPT_CANCELLED;
      if (!result) return undefined;
      const num = parseInt(result, 10);
      // unreferencedThreshold 转换为字节存储
      return isThreshold ? num * 1024 * 1024 * 1024 : num;
    }

    case 'boolean': {
      return await confirmWithCancel({
        message: `${meta.label}?`,
        default: currentValue as boolean,
      });
    }

    case 'select': {
      const result = await selectWithCancel({
        message: `选择 ${meta.label}:`,
        choices: meta.options!,
        default: meta.key === 'concurrency' ? String(currentValue) : (currentValue as string),
      });
      if (result === PROMPT_CANCELLED) return PROMPT_CANCELLED;
      // concurrency 需要转为数字
      if (meta.key === 'concurrency') {
        return parseInt(result, 10);
      }
      return result;
    }

    case 'proxy': {
      return await editProxyConfig(currentValue as ProxyConfig | undefined);
    }

    case 'timeout': {
      // 输入分钟数或 unlimited，校验规则与 td config set 共用
      const current = (currentValue as number | undefined) ?? DEFAULT_DOWNLOAD_TIMEOUT_MINUTES;
      const result = await inputWithCancel({
        message: `输入新的 ${meta.label} (分钟，unlimited 表示不限时):`,
        default: current === 0 ? 'unlimited' : String(current),
        validate: (val) => {
          try {
            config.parseConfigValue(meta.key, val);
            return true;
          } catch (err) {
            return (err as Error).message;
          }
        },
      });
      if (result === PROMPT_CANCELLED) return PROMPT_CANCELLED;
      return config.parseConfigValue(meta.key, result);
    }

    default:
      return undefined;
  }
}

/**
 * 编辑代理配置
 */
async function editProxyConfig(current: ProxyConfig | undefined): Promise<ProxyConfig | typeof PROMPT_CANCELLED | undefined> {
  const action = await selectWithCancel({
    message: '代理设置:',
    choices: [
      { value: 'edit', name: '编辑' },
      { value: 'clear', name: '清除' },
      { value: 'cancel', name: colorize('← 取消', 'dim') },
    ],
  });

  if (action === PROMPT_CANCELLED || action === 'cancel') {
    return PROMPT_CANCELLED;
  }

  if (action === 'clear') {
    return {};
  }

  const http = await inputWithCancel({
    message: 'HTTP/HTTPS 代理 (如 http://127.0.0.1:7890):',
    default: current?.http || '',
  });

  if (http === PROMPT_CANCELLED) {
    return PROMPT_CANCELLED;
  }

  if (!http) {
    return {};
  }

  return { http, https: http };
}

/**
 * 延时
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 获取配置项
 */
async function getConfigValue(key: string): Promise<void> {
  if (!config.isValidConfigKey(key)) {
    error(`无效的配置项: ${key}`);
    info(`有效的配置项: ${READABLE_CONFIG_KEYS.join(', ')}`);
    process.exit(1);
  }

  let value = await config.get(key as keyof import('../types/index.js').DockConfig);
  // 旧配置没有下载时限时按默认值运行，读取结果与实际生效值一致
  if (value === undefined && key === 'downloadTimeout') value = DEFAULT_DOWNLOAD_TIMEOUT_MINUTES;

  if (value === undefined) {
    error(`配置项 ${key} 未设置`);
    process.exit(1);
  }

  if (key === 'storePath' && typeof value === 'string') {
    info(shrinkHome(value));
  } else {
    info(String(value));
  }
}

/**
 * 设置配置项
 */
async function setConfigValue(key: string, value: string): Promise<void> {
  if (!config.isValidConfigKey(key)) {
    error(`无效的配置项: ${key}`);
    info(`有效的配置项: ${WRITABLE_CONFIG_KEYS.join(', ')}`);
    process.exit(1);
  }

  // 只读配置项
  if (key === 'version' || key === 'initialized') {
    error(`配置项 ${key} 为只读`);
    process.exit(1);
  }

  try {
    const parsedValue = config.parseConfigValue(
      key as keyof import('../types/index.js').DockConfig,
      value
    );
    await config.set(key as keyof import('../types/index.js').DockConfig, parsedValue as never);
    success(`配置已更新: ${key} = ${value}`);
  } catch (err) {
    error((err as Error).message);
    process.exit(1);
  }
}

export default createConfigCommand;
