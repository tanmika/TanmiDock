import { describe, expect, it } from 'vitest';
import { createLinkCommand } from '../../src/commands/link.js';

describe('link 命令帮助与参数', () => {
  it('使用配置名称展示可选配置参数和示例', () => {
    const command = createLinkCommand();
    let help = '';
    command.configureOutput({
      writeOut: (text) => {
        help += text;
      },
    });

    command.outputHelp();

    expect(help).toContain('--config <names...>');
    expect(help).toContain('指定可选配置名称 (如 inner，可多选)');
    expect(help).toContain('td link --config inner');
    expect(help).toContain('使用 codepac-dep-inner.json');
    expect(help).not.toContain('td link --config codepac-dep-inner.json');
  });

  it('保留一个或多个配置名称作为 Commander 参数值', () => {
    const command = createLinkCommand();

    command.parseOptions(['--config', 'inner', 'testcase']);

    expect(command.opts().config).toEqual(['inner', 'testcase']);
  });
});
