import {
  blank,
  error,
  hint,
  info,
  separator,
  success,
  warn,
} from '../utils/logger.js';
import { formatVersionedError } from '../utils/app-version.js';
import type {
  LinkOnlyUnsyncedReason,
  LinkScopeParallelProgress,
  LinkScopePresentation,
  LinkScopePresentationEvent,
} from '../core/link/types.js';

type Level = 'info' | 'success' | 'hint' | 'warn' | 'error';

function shortCommit(commit: string | undefined): string {
  return commit ? commit.slice(0, 7) : '';
}

function output(level: Level, text: string, manager?: LinkScopeParallelProgress): void {
  if (manager) {
    const prefixes: Record<Level, string> = {
      info: '[info]',
      success: '[ok]',
      hint: '[hint]',
      warn: '[warn]',
      error: '[err]',
    };
    manager.log(`${prefixes[level]} ${level === 'error' ? formatVersionedError(text) : text}`);
    return;
  }
  const writers = { info, success, hint, warn, error };
  writers[level](text);
}

const ONLY_CACHE_UNSYNCED_DISPLAY_LIMIT = 5;

const ONLY_CACHE_UNSYNCED_REASONS: Record<LinkOnlyUnsyncedReason, string> = {
  'selected-not-linked': '本次未链接成功',
  'remainder-unknown': '无法核对',
  'declaration-error': '依赖声明解析出错',
  'not-registered': '未登记声明的版本',
  'not-linked': '未链接到声明的版本',
  'nested-cache-stale': '嵌套配置快照未同步',
};

function formatStats(
  event: Extract<LinkScopePresentationEvent, { kind: 'dry-run'; action: 'summary' }>
): string {
  const stats = event.stats;
  return `统计: 跳过 ${stats.linked}, 重建 ${stats.relink}, 替换 ${stats.replace}, ` +
    `吸收 ${stats.absorb}, 缺失 ${stats.missing}, 新建 ${stats.linkNew}`;
}

function renderScope(
  event: Extract<LinkScopePresentationEvent, { kind: 'scope' }>,
  manager?: LinkScopeParallelProgress
): void {
  switch (event.action) {
    case 'analysis-started':
      output('info', `分析 ${event.scopeName}: ${event.configPath}`, manager);
      return;
    case 'optional-config-resolved':
      output('info', `  + ${event.optionalConfigName}: ${event.dependencyCount} 个依赖`, manager);
      return;
    case 'dependencies-found':
      output('info', `找到 ${event.dependencyCount} 个依赖，平台: ${event.platforms.join(', ')}`, manager);
      return;
    case 'legacy-integrity-plan':
      output('warn',
        `${event.dryRun ? '预览' : '本次'}将重新下载并升级 ${event.libraries.length} 个库的历史缓存，` +
        `共有 ${event.projects} 个登记项目引用这些库。使用 --no-download 可延期升级。\n${event.libraries.join('、')}`, manager);
      return;
    case 'legacy-integrity-deferred':
      output(
        'warn',
        `${event.libName} (${shortCommit(event.commit)}) [${(event.platforms ?? []).join(', ')}] ` +
          '使用历史完整性记录；下载已关闭，本次保留旧缓存并延期更新',
        manager
      );
      return;
    case 'download-capacity-unknown':
      output('warn', `下载容量未知: ${event.warnings.join('; ')}`, manager);
      return;
    case 'disk-space-unavailable':
      output('warn', '无法获取磁盘空间信息，继续执行', manager);
      return;
    case 'extra-platform-scan-failed':
      output('error', String(event.reason ?? '本地平台预扫描失败'), manager);
      return;
    case 'extra-platforms-found':
      output('info', `本地检测到额外平台: ${event.extraPlatforms.join(', ')}`, manager);
      return;
    case 'cancelled':
      output('info', '已取消', manager);
      return;
    case 'download-plan-found':
      output('info', `发现 ${event.dependencyCount} 个库需要下载:`, manager);
      return;
    case 'download-plan-item':
      output('info', `  - ${event.libName} (${shortCommit(event.commit)}) - ${event.reason}`, manager);
      return;
    case 'downloads-skipped':
      output('warn', '跳过所有下载', manager);
      return;
    case 'parallel-download-started':
      output(
        'info',
        `开始并行下载 ${event.requested} 个库 (最多 ${event.concurrency} 个并发)...`,
        manager
      );
      return;
    case 'parallel-download-completed':
      output('info', `下载完成: ${event.succeeded}/${event.requested} 个库`, manager);
      if ((event.failed ?? 0) > 0) output('warn', `${event.failed} 个库下载失败`, manager);
      return;
    case 'unavailable-list-started':
      output('warn', '以下库/平台组合不可用（已跳过）:', manager);
      return;
    case 'unavailable-list-item':
      output('warn', `  - ${event.libName} / ${event.platforms.join(', ')}`, manager);
      return;
    case 'missing-download-disabled':
      output(
        'warn',
        `${event.libName} (${shortCommit(event.commit)}) - 缺失 (跳过下载)`,
        manager
      );
      return;
    case 'dependency-overridden':
      output(
        'warn',
        `依赖覆盖: ${event.libName} 在 ${event.targetPath} 中由 ${shortCommit(event.previousCommit)} ` +
          `(${event.previousConfigPath}) 覆盖为 ${shortCommit(event.currentCommit)} ` +
          `(${event.currentConfigPath})，按 CodePac action 顺序保留后者`,
        manager
      );
      return;
    case 'nested-actions-found':
      output('info', `发现 ${event.dependencyCount} 个嵌套依赖配置`, manager);
      return;
    case 'only-cache-refreshed':
      output(
        'info',
        `其余依赖均已按声明同步，已更新 .cache 配置快照: ${event.configPaths.join(', ')}`,
        manager
      );
      return;
    case 'only-cache-skipped': {
      const shown = event.unsynced
        .slice(0, ONLY_CACHE_UNSYNCED_DISPLAY_LIMIT)
        .map((item) => `${item.name}（${ONLY_CACHE_UNSYNCED_REASONS[item.reason]}）`);
      const more = event.unsynced.length > shown.length ? ' 等' : '';
      output(
        'warn',
        `.cache 配置快照未更新: ${event.unsynced.length} 项依赖未按声明同步 - ${shown.join('、')}${more}。` +
          '依赖校验（如 checkValid.js）仍会提示重新安装依赖，请执行完整的 td link',
        manager
      );
      return;
    }
    case 'section-break':
      if (manager) manager.log('----------------------------------------');
      else separator();
      return;
    case 'blank-line':
      if (manager) manager.log('');
      else blank();
      return;
  }
}

function renderDependency(
  event: Extract<LinkScopePresentationEvent, { kind: 'dependency' }>,
  manager?: LinkScopeParallelProgress
): void {
  const commit = 'commit' in event ? event.commit : undefined;
  const id = commit ? `${event.libName} (${shortCommit(commit)})` : event.libName;
  const platforms = 'platforms' in event && Array.isArray(event.platforms)
    ? event.platforms.join(', ')
    : '';
  const requested = 'requestedPlatforms' in event
    ? event.requestedPlatforms.join('/')
    : '';
  const available = 'availablePlatforms' in event
    ? event.availablePlatforms.join(', ')
    : '';
  switch (event.action) {
    case 'platform-layout-conversion-pending':
      output('warn', `${event.libName} 远端内容已变为具体平台，将在依赖处理完成后统一修复全部项目链接 [${platforms}]`, manager);
      return;
    case 'general-layout-conflict':
      output('error', `下载内容为 General，但 Store 旧平台布局无法安全转换: ${event.libName}@${event.commit}`, manager);
      return;
    case 'linked-supplemented':
      output('success', `${id} - 已补充平台 [${platforms}]`, manager);
      return;
    case 'general-relinked':
      output('success', `${id} - General 库，重建链接`, manager);
      return;
    case 'platforms-skipped':
      output('warn', `${id} - 已按规则跳过平台 [${requested}], 可用平台 [${available}]`, manager);
      return;
    case 'relinked-supplemented':
      output('success', `${id} - 重建链接并补充平台 [${platforms}]`, manager);
      return;
    case 'relinked':
      output('success', `${id} - 重建链接 [${platforms}]`, manager);
      return;
    case 'general-linked':
      output('success', `${id} - General 库，创建链接`, manager);
      return;
    case 'replaced-supplemented':
      output('success', `${id} - Store 已有，创建链接并补充平台 [${platforms}]`, manager);
      return;
    case 'replaced':
      output('success', `${id} - Store 已有，创建链接 [${platforms}]`, manager);
      return;
    case 'local-platforms-skipped':
      output('warn', `${id} - 已按规则跳过平台 [${requested}], 本地有 [${platforms}]`, manager);
      return;
    case 'local-analysis-started':
      output('info', `${id} - 正在分析...`, manager);
      return;
    case 'absorbed-supplemented':
      output('hint', `${id} - 本地已有，移入 Store 并补充平台 [${platforms}]`, manager);
      return;
    case 'absorbed':
      output('hint', `${id} - 本地已有，移入 Store [${platforms}]`, manager);
      return;
    case 'general-absorbed':
      output('hint', `${id} - General 库，项目副本已创建`, manager);
      return;
    case 'download-started':
      output('info', `${event.libName} 缺少平台 [${platforms}]，开始下载...`, manager);
      return;
    case 'integrity-repair-failed':
      output('error', `${event.libName} ${platforms} 本地缓存不完整，自动重新下载失败`, manager);
      return;
    case 'reset-hint':
      output('hint', `可运行 td reset ${event.libName} 后重试`, manager);
      return;
    case 'download-filtered':
      output('hint', `  已过滤: ${platforms}`, manager);
      return;
    case 'integrity-repaired':
      output('warn', `${event.libName} ${platforms} 本地缓存不完整，已重新下载`, manager);
      return;
    case 'general-created':
      output('success', `${id} - General 库，创建链接`, manager);
      return;
    case 'unsupported-platforms':
      output('warn', `${id} - 不支持 ${requested} 平台 [可用: ${available}]`, manager);
      return;
    case 'linked':
      output('success', `${id} - 创建链接 [${platforms}]`, manager);
      return;
    case 'local-commit-mismatch':
      output('warn', `${event.libName}: 本地 commit (${shortCommit(event.actualCommit)}) 与预期 (${shortCommit(event.commit)}) 不匹配，将重新下载`, manager);
      return;
    case 'local-unverified-absorbed':
      output('info', `${event.libName}: 本地无 .git 目录，按配置直接吸收`, manager);
      return;
    case 'local-unverified-download':
      output('warn', `${event.libName}: 本地无 .git 目录，无法验证 commit，将重新下载`, manager);
      return;
    case 'supplement-disabled':
      output('warn', `${event.libName} 缺少平台 [${platforms}]，下载已关闭，本次保留现有缓存`, manager);
      return;
    case 'supplement-skipped':
      output('hint', `${event.libName} 平台 [${platforms}] 已按规则跳过`, manager);
      return;
    case 'supplement-started':
      output('info', `${event.libName} 缺少平台 [${platforms}]，尝试下载...`, manager);
      return;
    case 'general-conversion-pending':
      output(
        'warn',
        `${event.libName} 已确认属于 General，将在依赖处理完成后统一修复旧平台链接` +
          (event.platforms?.length ? ` [${platforms}]` : ''),
        manager
      );
      return;
    case 'unavailable-recorded':
      output('warn', `${event.libName} 平台 [${platforms}] 远程不存在，已记录`, manager);
      return;
    case 'supplemented':
      output('success', `${event.libName} 已补充平台 [${platforms}]`, manager);
      return;
    case 'download-failed':
      output('warn', `${event.libName} 下载失败: ${event.error instanceof Error ? event.error.message : String(event.error)}`, manager);
      return;
    case 'download-import-failed':
      output('error', `${event.libName} Store 导入或项目处理失败: ${event.error instanceof Error ? event.error.message : String(event.error)}`, manager);
      return;
    case 'downloaded':
      output('success', `${id} - 下载完成 [${platforms}]`, manager);
      return;
    case 'downloaded-general':
      output('success', `${id} - General 库，下载完成`, manager);
      return;
    case 'downloaded-no-platforms':
      output('warn', `${event.libName} 下载后没有生成请求平台 [${requested}] 的可链接产物，已拒绝创建空目录`, manager);
      return;
    case 'requested-platforms-skipped':
      output('warn', `${event.libName} 请求平台 [${platforms}] 均已按规则跳过，没有可链接产物`, manager);
      return;
    case 'empty-directory-removed':
      output('warn', `${event.libName} 已清理历史遗留的空本地目录`, manager);
      return;
    case 'no-linkable-artifacts':
      output('warn', `${event.libName} 请求平台 [${requested}] 在 Store 中没有可链接产物，已拒绝创建空目录`, manager);
      return;
    case 'existing-link-started':
      output('info', `${event.libName} 所有平台已存在，直接链接...`, manager);
      return;
    case 'batch-download-started':
      output('info', `下载 ${event.libName} [${platforms}]...`, manager);
      return;
    case 'batch-existing-linked':
      output('success', `${id} - 链接完成 [${platforms}]`, manager);
      return;
    case 'batch-download-failed':
      output('error', `${event.libName} 下载失败: ${event.error instanceof Error ? event.error.message : String(event.error)}`, manager);
      return;
  }
}

function renderNested(
  event: Extract<LinkScopePresentationEvent, { kind: 'nested-action' }>,
  manager?: LinkScopeParallelProgress
): void {
  const indent = event.indent;
  const platforms = 'platforms' in event ? event.platforms.join(', ') : '';
  const libName = 'libName' in event ? event.libName : '';
  switch (event.action) {
    case 'skipped-by-name':
      output('info', `${indent}跳过嵌套 action: name=${event.actionName}, 原因=skip-action`, manager); return;
    case 'missing-config':
      output('warn', `${indent}跳过嵌套 action: name=${event.actionName ?? '(未命名)'}, 原因=配置不存在, config=${event.configPath}`, manager); return;
    case 'missing-config-hint':
      output('hint', `${indent}请确保 ${event.configDir} 库已被下载`, manager); return;
    case 'started':
      output('info', `${indent}处理嵌套 action: name=${event.actionName ?? '(未命名)'}, config=${event.configPath}, target=${event.targetPath}, libs=[${(event.libs ?? []).join(', ') || '全部依赖'}]`, manager); return;
    case 'empty':
      output('warn', `${indent}  跳过嵌套 action: name=${event.actionName ?? '(未命名)'}, 原因=未找到依赖, libs=[${(event.libs ?? []).join(', ') || '全部依赖'}], config=${event.configPath}`, manager); return;
    case 'dependencies-found':
      output('info', `${indent}  嵌套 action 命中 ${event.dependencyCount} 个依赖，继承平台: ${event.inheritedPlatforms.join(',') || 'all'}, 生效平台: ${event.effectivePlatforms.join(',') || 'all'}`, manager); return;
    case 'dependency-overridden':
      output(
        'warn',
        `${indent}  依赖覆盖: ${event.libName} 在 ${event.targetPath} 中由 ${shortCommit(event.previousCommit)} ` +
          `(${event.previousConfigPath}) 覆盖为 ${shortCommit(event.currentCommit)} ` +
          `(${event.currentConfigPath})，按 CodePac action 顺序保留后者`,
        manager
      ); return;
    case 'disabled-recursion':
      output('info', `${indent}  跳过后续嵌套 action: name=${event.actionName ?? '(未命名)'}, 原因=disable_action`, manager); return;
    case 'local-commit-matched':
      output('info', `${indent}  ${libName} - 本地 commit 匹配，吸收到 Store`, manager); return;
    case 'local-commit-mismatch':
      output('warn', `${indent}  ${libName}: 本地 commit (${shortCommit(event.actualCommit)}) 与预期 (${shortCommit(event.commit)}) 不匹配，将重新下载`, manager); return;
    case 'local-unverified-absorbed':
      output('info', `${indent}  ${libName}: 本地无 .git 目录，按配置直接吸收`, manager); return;
    case 'local-unverified-download':
      output('warn', `${indent}  ${libName}: 本地无 .git 目录，无法验证 commit，将重新下载`, manager); return;
    case 'platforms-skipped':
      output('warn', `${indent}  ${libName} - 平台 [${platforms}] 已按规则跳过`, manager); return;
    case 'platform-supplement-started':
      output('info', `${indent}  ${libName} - 补充平台内容 [${platforms}]`, manager); return;
    case 'platform-download-filtered':
      output('hint', `${indent}  已过滤: ${platforms}`, manager); return;
    case 'platform-download-failed':
      output('warn', `${indent}  ${libName} - 平台内容下载失败，保持 General 分类`, manager); return;
    case 'supplemented':
      output('success', `${indent}  ${libName} - 补充平台 [${platforms}]`, manager); return;
    case 'relinked':
      output('success', `${indent}  ${libName} - 重新链接完成 [${platforms}]`, manager); return;
    case 'linked':
      output('success', `${indent}  ${libName} - 已链接`, manager); return;
    case 'relink-required':
      output('warn', `${indent}  ${libName} - 链接异常（断链或指向错误），将重新链接`, manager); return;
    case 'would-link':
      output('info', `${indent}  ${libName} - 将链接到 Store`, manager); return;
    case 'linked-general':
      output('success', `${indent}  ${libName} - 链接完成 (General)`, manager); return;
    case 'general-conversion-pending':
      output('success', `${indent}  ${libName} - 保持 General，等待统一平台转换`, manager); return;
    case 'download-started':
      output('info', `${indent}  ${libName} - 下载中...`, manager); return;
    case 'would-download':
      output('info', `${indent}  ${libName} - 将下载`, manager); return;
    case 'integrity-repaired':
      output('warn', `${indent}  ${libName} ${platforms} 本地缓存不完整，已重新下载`, manager); return;
    case 'downloaded-general':
      output('success', `${indent}  ${libName} - 下载完成 (General)`, manager); return;
    case 'unavailable-recorded':
      output('warn', `${indent}  ${libName} 平台 [${platforms}] 远程不存在，已记录`, manager); return;
    case 'downloaded':
      output('success', `${indent}  ${libName} - 下载完成 [${platforms}]`, manager); return;
    case 'downloaded-no-platforms':
      output('warn', `${indent}  ${libName} - 下载成功但平台 [${platforms}] 不可用，已记录`, manager); return;
    case 'integrity-repair-failed':
      output('error', `${indent}  ${libName} ${platforms} 本地缓存不完整，自动重新下载失败`, manager); return;
    case 'reset-hint':
      output('hint', `${indent}  可运行 td reset ${libName} 后重试`, manager); return;
    case 'download-failed':
      output('warn', `${indent}  ${libName} - 下载失败: ${event.error instanceof Error ? event.error.message : String(event.error)}`, manager); return;
    case 'missing-download-disabled':
      output('warn', `${indent}  ${libName} - 缺失 (跳过下载)`, manager); return;
    case 'local-state-read-failed':
      output(
        'error',
        `[link-action] 本地依赖状态读取失败: lib=${libName}, commit=${event.commit}, ` +
          `path=${event.localPath}, code=${(event.error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown'}, ` +
          `message=${event.error instanceof Error ? event.error.message : String(event.error)}`,
        manager
      ); return;
    case 'local-state-recheck-failed':
      output(
        'error',
        `[link-action] 本地依赖更新后状态读取失败: lib=${libName}, commit=${event.commit}, ` +
          `path=${event.localPath}, code=${(event.error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown'}, ` +
          `message=${event.error instanceof Error ? event.error.message : String(event.error)}`,
        manager
      ); return;
    case 'general-layout-conflict':
      output('error', `${indent}  ${libName} 下载内容为 General，但 Store 旧平台布局无法安全转换`, manager); return;
    case 'linked-platforms':
      output('success', `${indent}  ${libName} - 链接完成 [${platforms}]`, manager); return;
    case 'general-download-conversion-pending':
      output('warn', `${indent}  ${libName} 已确认属于 General，将在依赖处理完成后统一修复旧平台链接 [${platforms}]`, manager); return;
  }
}

function renderDryRun(
  event: Extract<LinkScopePresentationEvent, { kind: 'dry-run' }>,
  manager?: LinkScopeParallelProgress
): void {
  switch (event.action) {
    case 'started': output('info', '[dry-run] 以下操作将被执行:', manager); return;
    case 'legacy-integrity':
      output(
        'info',
        `  [计划] ${event.libName} (${shortCommit(event.commit)}) - 更新完整性记录 ` +
          `[${(event.platforms ?? []).join(', ')}]（启用下载时重新下载并替换对应缓存和共享内容，合并保留目录）`,
        manager
      ); return;
    case 'dependency': {
      const labels = {
        linked: ['info', '跳过', '已链接'],
        relink: ['info', '重建', '链接错误'],
        replace: ['info', '替换', 'Store 已有'],
        absorb: ['info', '吸收', '移入 Store'],
        missing: ['warn', '缺失', '需要下载'],
        'link-new': ['info', '链接', '新建链接'],
      } as const;
      const [level, tag, description] = labels[event.status];
      output(level, `  [${tag}] ${event.libName} (${shortCommit(event.commit)}) - ${description}`, manager);
      return;
    }
    case 'summary': output('info', formatStats(event), manager); return;
    case 'execution-hint': output('hint', '移除 --dry-run 选项以执行实际操作', manager); return;
  }
}

class LinkScopeCommandPresentation implements LinkScopePresentation {
  constructor(private readonly manager?: LinkScopeParallelProgress) {}

  present(event: LinkScopePresentationEvent): void {
    switch (event.kind) {
      case 'scope': renderScope(event, this.manager); return;
      case 'dependency': renderDependency(event, this.manager); return;
      case 'nested-action': renderNested(event, this.manager); return;
      case 'dry-run': renderDryRun(event, this.manager); return;
    }
  }

  forParallelProgress(manager: LinkScopeParallelProgress): LinkScopePresentation {
    return new LinkScopeCommandPresentation(manager);
  }
}

export const defaultLinkScopePresentation: LinkScopePresentation =
  new LinkScopeCommandPresentation();
