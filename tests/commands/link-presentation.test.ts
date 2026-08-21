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

import { createLinkPresentation } from '../../src/commands/link-presentation.js';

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

    expect(result).toBe(cancelled);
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

  it('额外平台和容量清理只展示传入选项', async () => {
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
      choices: [{ name: '跳过本次', value: 'skip' }, { name: '部分清理', value: 'half' }],
    })).resolves.toBe('half');
    expect(promptMocks.selectOption).toHaveBeenCalledWith('选择清理方式:', [
      { name: '跳过本次', value: 'skip' }, { name: '部分清理', value: 'half' },
    ]);
  });
});
