import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  configLoad: vi.fn().mockResolvedValue({ storePath: '/store', version: '1.2.0' }),
  checkConfigVersion: vi.fn().mockReturnValue('current'),
  registry: {
    listProjects: vi.fn().mockReturnValue([{ path: '/project' }]),
  },
  openRegistryReadOnly: vi.fn(),
}));

vi.mock('../../src/core/config.js', () => ({
  load: mocks.configLoad,
  checkConfigVersion: mocks.checkConfigVersion,
}));

vi.mock('../../src/core/registry-lifecycle.js', () => ({
  openRegistryReadOnly: mocks.openRegistryReadOnly,
}));

vi.mock('../../src/core/space/service.js', () => ({
  SpaceService: class {
    async buildSnapshot() {
      return {
        id: 'summary-1',
        storePath: '/store',
        mode: 'summary',
        createdAt: Date.now(),
        commits: [],
        totals: {
          physical: { bytes: 1024 },
          registered: { bytes: 768 },
          differenceBytes: 256,
          reclaimable: { bytes: 512 },
        },
        issues: [],
      };
    }

    getCleanupCandidates() {
      return [
        {
          platforms: [
            { referencedBy: ['project-a'], referenceStatus: 'referenced' },
            { referencedBy: [], referenceStatus: 'unreferenced' },
          ],
        },
      ];
    }

    getSharingReport() {
      return { saved: { bytes: 2048 } };
    }
  },
}));

vi.mock('../../src/utils/logger.js', () => ({
  blank: vi.fn(),
  colorize: vi.fn((text: string) => text),
}));

vi.mock('../../src/utils/update-check.js', () => ({
  checkForUpdates: vi.fn().mockResolvedValue(undefined),
}));

describe('dashboard 统一空间摘要', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openRegistryReadOnly.mockResolvedValue(mocks.registry);
  });

  it('展示实际占用、登记差异、共享收益和版本级引用数量', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { showDashboard } = await import('../../src/commands/dashboard.js');

    await showDashboard();

    expect(mocks.configLoad).toHaveBeenCalledWith({ migrate: false });

    expect(mocks.openRegistryReadOnly).toHaveBeenCalledWith({ command: 'dashboard' });

    const output = log.mock.calls.map((call) => String(call[0])).join('\n');
    expect(output).toContain('实际占用');
    expect(output).toContain('1.0 KB');
    expect(output).toContain('登记容量');
    expect(output).toContain('共享节省约');
    expect(output).toContain('2.0 KB');
    expect(output).toContain('被引用库    1');
    expect(output).toContain('无引用库    1');
    log.mockRestore();
  });

  it('配置等待迁移时保持只读并显示健康提示', async () => {
    mocks.checkConfigVersion.mockReturnValueOnce('migrate');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { showDashboard } = await import('../../src/commands/dashboard.js');

    await showDashboard();

    expect(mocks.configLoad).toHaveBeenCalledWith({ migrate: false });
    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      '配置等待下次写入命令迁移'
    );
    log.mockRestore();
  });

  it('只读加载遇到损坏事务日志时显示具体警告', async () => {
    mocks.openRegistryReadOnly.mockRejectedValueOnce(
      new Error('事务日志损坏或不可安全恢复: /tmp/transaction.json: Unexpected end of JSON input')
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { showDashboard } = await import('../../src/commands/dashboard.js');

    await showDashboard();

    const output = log.mock.calls.map((call) => String(call[0])).join('\n');
    expect(output).toContain('Registry 只读检查失败');
    expect(output).toContain('/tmp/transaction.json');
    expect(output).toContain('Unexpected end of JSON input');
    log.mockRestore();
  });
});
