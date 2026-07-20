import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  registry: {
    load: vi.fn().mockResolvedValue(undefined),
    listProjects: vi.fn().mockReturnValue([{ path: '/project' }]),
  },
}));

vi.mock('../../src/core/config.js', () => ({
  load: vi.fn().mockResolvedValue({ storePath: '/store' }),
}));

vi.mock('../../src/core/registry.js', () => ({
  getRegistry: vi.fn(() => mocks.registry),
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
          platforms: [{ referencedBy: ['project-a'] }, { referencedBy: [] }],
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
  });

  it('展示实际占用、登记差异、共享收益和版本级引用数量', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { showDashboard } = await import('../../src/commands/dashboard.js');

    await showDashboard();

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
});
