import { beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({
  blank: vi.fn(),
  error: vi.fn(),
  hint: vi.fn(),
  info: vi.fn(),
  separator: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../src/utils/logger.js', () => logger);

import { defaultLinkScopePresentation } from '../../src/commands/link-scope-presentation.js';
import { getAppVersion } from '../../src/utils/app-version.js';
import type { LinkScopePresentationEvent } from '../../src/core/link/types.js';

function expectNoUndefinedOutput(): void {
  for (const writer of Object.values(logger)) {
    for (const [message] of writer.mock.calls) {
      if (typeof message === 'string') expect(message).not.toContain('undefined');
    }
  }
}

describe('link 单作用域命令展示适配器', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('将作用域主要动作转换为既有日志级别、空行和分隔线', () => {
    const events = [
      {
        kind: 'scope', action: 'analysis-started',
        scopeName: '主项目', configPath: '/project/codepac-dep.json',
      },
      {
        kind: 'scope', action: 'dependencies-found',
        dependencyCount: 3, platforms: ['macOS', 'iOS'],
      },
      {
        kind: 'scope', action: 'legacy-integrity-deferred',
        libName: 'libLegacy', commit: 'abcdef1234', platforms: ['macOS'],
      },
      {
        kind: 'scope', action: 'extra-platform-scan-failed',
        reason: '平台扫描失败',
      },
      { kind: 'scope', action: 'blank-line' },
      { kind: 'scope', action: 'section-break' },
    ] satisfies LinkScopePresentationEvent[];

    for (const event of events) defaultLinkScopePresentation.present(event);

    expect(logger.info).toHaveBeenCalledWith(
      '分析 主项目: /project/codepac-dep.json'
    );
    expect(logger.info).toHaveBeenCalledWith('找到 3 个依赖，平台: macOS, iOS');
    expect(logger.warn).toHaveBeenCalledWith(
      'libLegacy (abcdef1) [macOS] 使用历史完整性记录；下载已关闭，本次保留旧缓存并延期更新'
    );
    expect(logger.error).toHaveBeenCalledWith('平台扫描失败');
    expect(logger.blank).toHaveBeenCalledOnce();
    expect(logger.separator).toHaveBeenCalledOnce();
    expectNoUndefinedOutput();
  });

  it('将依赖动作中的身份、平台和错误对象转换为对应文案', () => {
    const events = [
      {
        kind: 'dependency', action: 'downloaded',
        libName: 'libA', commit: '1234567890', platforms: ['macOS', 'iOS'],
      },
      {
        kind: 'dependency', action: 'platforms-skipped',
        libName: 'libB', commit: '2345678901',
        requestedPlatforms: ['iOS'], availablePlatforms: ['macOS'],
      },
      {
        kind: 'dependency', action: 'download-failed',
        libName: 'libC', commit: '3456789012', error: new Error('network failed'),
      },
      {
        kind: 'dependency', action: 'download-import-failed',
        libName: 'libD', commit: '4567890123', error: { code: 'IMPORT_FAILED' },
      },
    ] satisfies LinkScopePresentationEvent[];

    for (const event of events) defaultLinkScopePresentation.present(event);

    expect(logger.success).toHaveBeenCalledWith(
      'libA (1234567) - 下载完成 [macOS, iOS]'
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'libB (2345678) - 已按规则跳过平台 [iOS], 可用平台 [macOS]'
    );
    expect(logger.warn).toHaveBeenCalledWith('libC 下载失败: network failed');
    expect(logger.error).toHaveBeenCalledWith(
      'libD Store 导入或项目处理失败: [object Object]'
    );
    expectNoUndefinedOutput();
  });

  it('下载后没有可链接平台时只输出一次警告', () => {
    defaultLinkScopePresentation.present({
      kind: 'dependency',
      action: 'downloaded-no-platforms',
      libName: 'libUnavailable',
      commit: 'abcdef1234',
      requestedPlatforms: ['android', 'iOS'],
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'libUnavailable 下载后没有生成请求平台 [android/iOS] 的可链接产物，已拒绝创建空目录'
    );
    expectNoUndefinedOutput();
  });

  it('将嵌套动作的继承信息、状态读取错误和下载错误转换为对应文案', () => {
    const readError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const events = [
      {
        kind: 'nested-action', action: 'dependencies-found',
        actionName: 'prepare', dependencyCount: 2,
        inheritedPlatforms: ['macOS'], effectivePlatforms: ['macOS', 'iOS'], indent: '  ',
      },
      {
        kind: 'nested-action', action: 'local-state-read-failed',
        libName: 'libNested', commit: 'abcdef1234', localPath: '/project/libNested',
        indent: '  ', error: readError,
      },
      {
        kind: 'nested-action', action: 'download-failed',
        libName: 'libNested', commit: 'abcdef1234', indent: '  ',
        error: new Error('download timeout'),
      },
    ] satisfies LinkScopePresentationEvent[];

    for (const event of events) defaultLinkScopePresentation.present(event);

    expect(logger.info).toHaveBeenCalledWith(
      '    嵌套 action 命中 2 个依赖，继承平台: macOS, 生效平台: macOS,iOS'
    );
    expect(logger.error).toHaveBeenCalledWith(
      '[link-action] 本地依赖状态读取失败: lib=libNested, commit=abcdef1234, ' +
        'path=/project/libNested, code=EACCES, message=permission denied'
    );
    expect(logger.warn).toHaveBeenCalledWith(
      '    libNested - 下载失败: download timeout'
    );
    expectNoUndefinedOutput();
  });

  it('保持 dry-run 历史完整性提示、依赖状态、统计和执行提示文案', () => {
    const events = [
      { kind: 'dry-run', action: 'started' },
      {
        kind: 'dry-run', action: 'legacy-integrity',
        libName: 'libLegacy', commit: 'abcdef1234', platforms: ['macOS'],
      },
      {
        kind: 'dry-run', action: 'dependency',
        libName: 'libMissing', commit: '1234567890', status: 'missing',
      },
      {
        kind: 'dry-run', action: 'summary',
        stats: { linked: 1, relink: 2, replace: 3, absorb: 4, missing: 5, linkNew: 6 },
      },
      { kind: 'dry-run', action: 'execution-hint' },
    ] satisfies LinkScopePresentationEvent[];

    for (const event of events) defaultLinkScopePresentation.present(event);

    expect(logger.info).toHaveBeenCalledWith('[dry-run] 以下操作将被执行:');
    expect(logger.info).toHaveBeenCalledWith(
      '  [计划] libLegacy (abcdef1) - 更新完整性记录 [macOS]（启用下载时重新下载并替换对应缓存和共享内容，合并保留目录）'
    );
    expect(logger.warn).toHaveBeenCalledWith(
      '  [缺失] libMissing (1234567) - 需要下载'
    );
    expect(logger.info).toHaveBeenCalledWith(
      '统计: 跳过 1, 重建 2, 替换 3, 吸收 4, 缺失 5, 新建 6'
    );
    expect(logger.hint).toHaveBeenCalledWith('移除 --dry-run 选项以执行实际操作');
    expectNoUndefinedOutput();
  });

  it('--only 之后说明配置快照是否更新，未更新时列出未同步的依赖并提示完整 td link', () => {
    defaultLinkScopePresentation.present({
      kind: 'scope',
      action: 'only-cache-refreshed',
      configPaths: ['3rdparty/codepac-dep.json', '3rdparty/codepac-dep-inner.json'],
    });
    defaultLinkScopePresentation.present({
      kind: 'scope',
      action: 'only-cache-skipped',
      unsynced: [
        { name: '3rdparty/libA', reason: 'selected-not-linked' },
        { name: '3rdparty/libB', reason: 'not-linked' },
        { name: '3rdparty/libC', reason: 'not-registered' },
        { name: '3rdparty/libP/dependencies/codepac-dep.json', reason: 'nested-cache-stale' },
        { name: '3rdparty/codepac-dep.json', reason: 'declaration-error' },
        { name: '3rdparty/libF', reason: 'not-linked' },
      ],
    });
    defaultLinkScopePresentation.present({
      kind: 'scope',
      action: 'only-cache-skipped',
      unsynced: [{ name: '其余依赖', reason: 'remainder-unknown' }],
    });

    expect(logger.info).toHaveBeenCalledWith(
      '其余依赖均已按声明同步，已更新 .cache 配置快照: ' +
        '3rdparty/codepac-dep.json, 3rdparty/codepac-dep-inner.json'
    );
    expect(logger.warn).toHaveBeenCalledWith(
      '.cache 配置快照未更新: 6 项依赖未按声明同步 - ' +
        '3rdparty/libA（本次未链接成功）、3rdparty/libB（未链接到声明的版本）、' +
        '3rdparty/libC（未登记声明的版本）、' +
        '3rdparty/libP/dependencies/codepac-dep.json（嵌套配置快照未同步）、' +
        '3rdparty/codepac-dep.json（依赖声明解析出错） 等。' +
        '依赖校验（如 checkValid.js）仍会提示重新安装依赖，请执行完整的 td link'
    );
    expect(logger.warn).toHaveBeenCalledWith(
      '.cache 配置快照未更新: 1 项依赖未按声明同步 - 其余依赖（无法核对）。' +
        '依赖校验（如 checkValid.js）仍会提示重新安装依赖，请执行完整的 td link'
    );
    expectNoUndefinedOutput();
  });

  it('并行进度期间由进度管理器输出，避免直接写入终端日志', () => {
    const manager = {
      log: vi.fn(),
      stop: vi.fn(),
    };
    const presentation = defaultLinkScopePresentation.forParallelProgress(manager);

    presentation.present({
      kind: 'dependency',
      action: 'download-failed',
      libName: 'libB',
      error: new Error('network failed'),
    });
    presentation.present({
      kind: 'dependency',
      action: 'download-import-failed',
      libName: 'libPixPie',
      error: new Error('exclude_delete_dir 链接保留失败'),
    });
    presentation.present({ kind: 'scope', action: 'blank-line' });
    presentation.present({ kind: 'scope', action: 'section-break' });

    expect(manager.log.mock.calls.map(([message]) => message)).toEqual([
      '[warn] libB 下载失败: network failed',
      `[err] [td v${getAppVersion()}] libPixPie Store 导入或项目处理失败: exclude_delete_dir 链接保留失败`,
      '',
      '----------------------------------------',
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.blank).not.toHaveBeenCalled();
    expect(logger.separator).not.toHaveBeenCalled();
    expectNoUndefinedOutput();
  });
});
