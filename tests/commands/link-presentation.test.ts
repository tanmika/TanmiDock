import { describe, expect, it, vi } from 'vitest';

const promptMocks = vi.hoisted(() => ({
  selectPlatforms: vi.fn(),
  selectOptionalConfigs: vi.fn(),
  checkboxWithCancel: vi.fn(),
  confirmAction: vi.fn(),
  selectOption: vi.fn(),
}));

vi.mock('../../src/utils/prompt.js', () => ({
  ...promptMocks,
  PROMPT_CANCELLED: Symbol.for('prompt-cancelled'),
}));

import {
  createLinkPresentation,
  LINK_INTERACTION_CANCELLED,
} from '../../src/commands/link-presentation.js';

describe('link presentation adapter', () => {
  it('透传平台选择与取消结果，并记录结构化观察事件', async () => {
    const cancelled = Symbol.for('prompt-cancelled');
    promptMocks.selectPlatforms.mockResolvedValue(cancelled);
    const events: string[] = [];
    const presentation = createLinkPresentation({
      observe: (event) => events.push(`${event.kind}:${event.stage}`),
    });

    const result = await presentation.selectPlatforms({
      requestId: 'req-platforms',
      projectRoot: '/project',
      stage: 'select-platforms',
      remembered: ['macOS'],
    });

    expect(result).toBe(LINK_INTERACTION_CANCELLED);
    expect(promptMocks.selectPlatforms).toHaveBeenCalledWith(['macOS']);
    expect(events).toEqual(['request:select-platforms', 'result:select-platforms']);
  });

  it('观察回调异常不会改变交互结果，交互异常继续抛出', async () => {
    promptMocks.confirmAction.mockResolvedValue(true);
    const presentation = createLinkPresentation({ observe: () => { throw new Error('observer'); } });
    await expect(presentation.confirmDownloads({
      requestId: 'req-download',
      stage: 'download-confirmation',
      items: [{ libName: 'lib', commit: 'abcdefg', reason: '缺失' }],
      defaultValue: true,
    })).resolves.toBe(true);

    promptMocks.confirmAction.mockRejectedValue(new Error('prompt-failed'));
    await expect(presentation.confirmDownloads({
      requestId: 'req-download-failed',
      stage: 'download-confirmation',
      items: [],
      defaultValue: true,
    })).rejects.toThrow('prompt-failed');
  });

  it('额外平台按输入展示，容量清理按结构化容量形成固定选项', async () => {
    promptMocks.checkboxWithCancel.mockResolvedValue(['macOS']);
    promptMocks.selectOption.mockResolvedValue('half');
    const presentation = createLinkPresentation();

    await presentation.selectExtraPlatforms({
      requestId: 'req-extra',
      stage: 'extra-platform-selection',
      requestedPlatforms: ['macOS'],
      extraPlatforms: ['iOS'],
    });
    const extraChoices = promptMocks.checkboxWithCancel.mock.calls[0][0].choices;
    expect(extraChoices.map((choice: { value: string }) => choice.value)).toEqual(['macOS', 'iOS']);

    await expect(presentation.selectCapacityCleanup({
      requestId: 'req-capacity',
      stage: 'capacity-cleanup-selection',
      halfBytes: 1024,
      allBytes: 2048,
    })).resolves.toBe('half');
    expect(promptMocks.selectOption).toHaveBeenCalledWith('选择清理方式:', [
      { name: '跳过本次', value: 'skip' },
      { name: '清理最久未引用的 (释放约 1.0 KB)', value: 'half' },
      { name: '全部清理 (释放约 2.0 KB)', value: 'all' },
    ]);
  });

  it('子模块选择保留既有文案、历史选择和统一取消结果', async () => {
    promptMocks.checkboxWithCancel.mockClear();
    promptMocks.checkboxWithCancel
      .mockResolvedValueOnce(['modules/a'])
      .mockResolvedValueOnce(Symbol.for('prompt-cancelled'));
    const presentation = createLinkPresentation();
    const request = {
      requestId: 'req-submodules',
      projectRoot: '/project',
      stage: 'select-submodules',
      candidates: [
        { name: 'A', relativePath: 'modules/a', dependencyCount: 3 },
        { name: 'B', relativePath: 'modules/b', dependencyCount: 5 },
      ],
      remembered: ['modules/b'],
    };

    await expect(presentation.selectSubmodules(request)).resolves.toEqual(['modules/a']);
    expect(promptMocks.checkboxWithCancel).toHaveBeenNthCalledWith(1, {
      message: '选择要一并链接的子模块:',
      choices: [
        { name: 'A (3 个库)', value: 'modules/a', checked: false },
        { name: 'B (5 个库)', value: 'modules/b', checked: true },
      ],
    });
    await expect(presentation.selectSubmodules(request))
      .resolves.toBe(LINK_INTERACTION_CANCELLED);
  });
});
