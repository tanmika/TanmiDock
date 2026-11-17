import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DependencyStatus } from '../../src/types/index.js';
import type { ParsedDependency } from '../../src/types/index.js';
import type { LinkDependencyClassifierOperations } from '../../src/core/link/dependency-classifier.js';

const mocks = vi.hoisted(() => ({
  classifyLinkStatus: vi.fn(),
  debug: vi.fn(),
  getLibraryPath: vi.fn(),
  getPathStatus: vi.fn(),
  readdir: vi.fn(),
  verifyLocalCommit: vi.fn(),
}));

vi.mock('fs/promises', () => ({ default: { readdir: mocks.readdir } }));
vi.mock('../../src/core/store.js', () => ({ getLibraryPath: mocks.getLibraryPath }));
vi.mock('../../src/core/linker.js', () => ({ getPathStatus: mocks.getPathStatus }));
vi.mock('../../src/core/link/project-coordinator.js', () => ({
  classifyLinkStatus: mocks.classifyLinkStatus,
}));
vi.mock('../../src/utils/git.js', () => ({ verifyLocalCommit: mocks.verifyLocalCommit }));
vi.mock('../../src/utils/logger.js', () => ({ debug: mocks.debug }));

import { LinkDependencyClassifier } from '../../src/core/link/dependency-classifier.js';

const dependency: ParsedDependency = {
  libName: 'libA',
  commit: '1234567890abcdef',
  branch: 'main',
  url: 'https://example.invalid/libA.git',
};

function createRegistry() {
  return {
    getLibraryKey: vi.fn(() => 'libA@1234567'),
    getLibrary: vi.fn(() => undefined),
  };
}

function createOperations(
  overrides: Partial<LinkDependencyClassifierOperations> = {}
): LinkDependencyClassifierOperations {
  return {
    assertRepairAllowed: vi.fn(),
    resolveBlockedPlatforms: vi.fn(() => []),
    resolveRequestedStoreState: vi.fn(async () => ({
      actualExisting: [],
      registeredMissing: [],
      satisfiedRequested: [],
      missingRequested: ['macOS'],
      physicalPlatforms: [],
      hasSharedDirectory: false,
      hasSharedContent: false,
      layout: 'empty',
    })),
    verifyExistingPlatforms: vi.fn(async () => ({
      valid: [], corrupted: [], repairRequired: [], legacy: [],
    })),
    verifyGeneralStoreState: vi.fn(async () => ({
      valid: false, repairRequired: false, corrupted: false, legacy: false,
    })),
    prepareGeneralStoreRepair: vi.fn(async () => false),
    prepareSharedStoreRepair: vi.fn(async () => []),
    resolveGeneralState: vi.fn(async () => false),
    clearSatisfiedUnavailablePlatforms: vi.fn(),
    requiresDownloadedRepair: vi.fn(() => false),
    ...overrides,
  };
}

describe('LinkDependencyClassifier', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getLibraryPath.mockReturnValue('/custom-store/libA/1234567890abcdef/macOS');
    mocks.getPathStatus.mockResolvedValue('missing');
    mocks.classifyLinkStatus.mockResolvedValue('linked');
    mocks.readdir.mockResolvedValue([]);
    mocks.verifyLocalCommit.mockResolvedValue({ reason: 'match' });
  });

  it('使用请求中显式 Registry 与 Store 目录分类现有链接', async () => {
    const registry = createRegistry();
    const operations = createOperations({
      resolveRequestedStoreState: vi.fn(async () => ({
        actualExisting: ['macOS'],
        registeredMissing: [],
        satisfiedRequested: ['macOS'],
        missingRequested: [],
        physicalPlatforms: ['macOS'],
        hasSharedDirectory: false,
        hasSharedContent: false,
        layout: 'platforms',
      })),
      verifyExistingPlatforms: vi.fn(async () => ({
        valid: ['macOS'], corrupted: [], repairRequired: [], legacy: [],
      })),
    });

    const [result] = await new LinkDependencyClassifier().classify({
      registry: registry as never,
      storePath: '/custom-store',
      unverifiedLocalStrategy: 'download',
      dependencies: [dependency],
      configPath: '/project/3rdparty/codepac-dep.json',
      platforms: ['macOS'],
      repairStore: true,
      upgradeLegacy: true,
      presentation: { present: vi.fn(), forParallelProgress() { return this; } },
      operations,
    });

    expect(result.status).toBe(DependencyStatus.LINKED);
    expect(mocks.getLibraryPath).toHaveBeenCalledWith(
      '/custom-store', 'libA', dependency.commit, 'macOS'
    );
    expect(operations.assertRepairAllowed).toHaveBeenCalledWith(
      dependency, 'classify-dependency'
    );
    expect(mocks.classifyLinkStatus).toHaveBeenCalledWith(
      '/project/3rdparty/libA',
      `/custom-store/libA/${dependency.commit}`,
      false,
      ['macOS'],
      undefined
    );
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining(
      '[link-classifier] 分类开始: config=/project/3rdparty/codepac-dep.json'
    ));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining(
      '[link-classifier] 依赖分类结果: config=/project/3rdparty/codepac-dep.json, lib=libA, '
    ));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining(
      'layout=platforms, physical=macOS, registeredMissing=none, valid=macOS'
    ));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining(
      '[link-classifier] 分类完成: config=/project/3rdparty/codepac-dep.json'
    ));
  });

  it('本地目录缺少 Git 信息时按显式策略吸收并发送语义事件', async () => {
    mocks.getPathStatus.mockResolvedValue('directory');
    mocks.verifyLocalCommit.mockResolvedValue({ reason: 'no_git' });
    const present = vi.fn();

    const [result] = await new LinkDependencyClassifier().classify({
      registry: createRegistry() as never,
      storePath: '/custom-store',
      unverifiedLocalStrategy: 'absorb',
      dependencies: [dependency],
      configPath: '/project/3rdparty/codepac-dep.json',
      platforms: ['macOS'],
      repairStore: true,
      upgradeLegacy: true,
      presentation: { present, forParallelProgress() { return this; } },
      operations: createOperations(),
    });

    expect(result.status).toBe(DependencyStatus.ABSORB);
    expect(present).toHaveBeenCalledWith({
      kind: 'dependency',
      action: 'local-unverified-absorbed',
      libName: 'libA',
      commit: dependency.commit,
    });
  });

  it('本地提交不匹配时改为下载分类并保留实际提交信息', async () => {
    mocks.getPathStatus.mockResolvedValue('directory');
    mocks.verifyLocalCommit.mockResolvedValue({
      reason: 'mismatch',
      actualCommit: 'fedcba9876543210',
    });
    const present = vi.fn();

    const [result] = await new LinkDependencyClassifier().classify({
      registry: createRegistry() as never,
      storePath: '/custom-store',
      unverifiedLocalStrategy: 'download',
      dependencies: [dependency],
      configPath: '/project/3rdparty/codepac-dep.json',
      platforms: ['macOS'],
      repairStore: true,
      upgradeLegacy: true,
      presentation: { present, forParallelProgress() { return this; } },
      operations: createOperations(),
    });

    expect(result.status).toBe(DependencyStatus.MISSING);
    expect(present).toHaveBeenCalledWith({
      kind: 'dependency',
      action: 'local-commit-mismatch',
      libName: 'libA',
      commit: dependency.commit,
      actualCommit: 'fedcba9876543210',
    });
  });

  it('General 历史完整性修复由共享操作安排，并保留预览平台信息', async () => {
    const registry = createRegistry();
    registry.getLibrary.mockReturnValue({ isGeneral: true } as never);
    const prepareGeneralStoreRepair = vi.fn(async (
      _dependency: ParsedDependency,
      repairRequiredPlatforms: string[]
    ) => {
      repairRequiredPlatforms.push('general');
      return true;
    });
    const operations = createOperations({
      verifyGeneralStoreState: vi.fn(async () => ({
        valid: false,
        repairRequired: false,
        corrupted: false,
        legacy: true,
      })),
      prepareGeneralStoreRepair,
    });

    const [result] = await new LinkDependencyClassifier().classify({
      registry: registry as never,
      storePath: '/custom-store',
      unverifiedLocalStrategy: 'download',
      dependencies: [dependency],
      configPath: '/project/3rdparty/codepac-dep.json',
      platforms: ['macOS'],
      repairStore: true,
      upgradeLegacy: true,
      presentation: { present: vi.fn(), forParallelProgress() { return this; } },
      operations,
    });

    expect(prepareGeneralStoreRepair).toHaveBeenCalledOnce();
    expect(result.status).toBe(DependencyStatus.MISSING);
    expect(result.repairRequiredPlatforms).toEqual(['general']);
    expect(result.legacyIntegrityPlatforms).toEqual(['general']);
  });

  it('共享内容修复会移除暂不可用平台并进入下载分类', async () => {
    const operations = createOperations({
      resolveRequestedStoreState: vi.fn(async () => ({
        actualExisting: ['macOS'],
        registeredMissing: [],
        satisfiedRequested: ['macOS'],
        missingRequested: [],
        physicalPlatforms: ['macOS'],
        hasSharedDirectory: true,
        hasSharedContent: true,
        layout: 'platforms',
      })),
      verifyExistingPlatforms: vi.fn(async () => ({
        valid: ['macOS'], corrupted: [], repairRequired: [], legacy: [],
      })),
      prepareSharedStoreRepair: vi.fn(async () => ['macOS']),
    });

    const [result] = await new LinkDependencyClassifier().classify({
      registry: createRegistry() as never,
      storePath: '/custom-store',
      unverifiedLocalStrategy: 'download',
      dependencies: [dependency],
      configPath: '/project/3rdparty/codepac-dep.json',
      platforms: ['macOS'],
      repairStore: true,
      upgradeLegacy: true,
      presentation: { present: vi.fn(), forParallelProgress() { return this; } },
      operations,
    });

    expect(result.status).toBe(DependencyStatus.MISSING);
    expect(operations.prepareSharedStoreRepair).toHaveBeenCalledWith(
      dependency,
      ['macOS'],
      [],
      true,
      'top-level-existing'
    );
  });

  it('确认请求平台可用后清除历史自动不可用记录', async () => {
    const clearSatisfiedUnavailablePlatforms = vi.fn();
    const operations = createOperations({
      resolveRequestedStoreState: vi.fn(async () => ({
        actualExisting: ['macOS'],
        registeredMissing: [],
        satisfiedRequested: ['macOS'],
        missingRequested: [],
        physicalPlatforms: ['macOS'],
        hasSharedDirectory: false,
        hasSharedContent: false,
        layout: 'platforms',
      })),
      verifyExistingPlatforms: vi.fn(async () => ({
        valid: ['macOS'], corrupted: [], repairRequired: [], legacy: [],
      })),
      clearSatisfiedUnavailablePlatforms,
    });

    await new LinkDependencyClassifier().classify({
      registry: createRegistry() as never,
      storePath: '/custom-store',
      unverifiedLocalStrategy: 'download',
      dependencies: [dependency],
      configPath: '/project/3rdparty/codepac-dep.json',
      platforms: ['macOS'],
      repairStore: true,
      upgradeLegacy: true,
      presentation: { present: vi.fn(), forParallelProgress() { return this; } },
      operations,
    });

    expect(clearSatisfiedUnavailablePlatforms).toHaveBeenCalledWith(
      dependency,
      ['macOS']
    );
  });

  it('需要下载修复的本地目录不再尝试吸收', async () => {
    mocks.getPathStatus.mockResolvedValue('directory');
    const requiresDownloadedRepair = vi.fn(() => true);

    const [result] = await new LinkDependencyClassifier().classify({
      registry: createRegistry() as never,
      storePath: '/custom-store',
      unverifiedLocalStrategy: 'absorb',
      dependencies: [dependency],
      configPath: '/project/3rdparty/codepac-dep.json',
      platforms: ['macOS'],
      repairStore: true,
      upgradeLegacy: true,
      presentation: { present: vi.fn(), forParallelProgress() { return this; } },
      operations: createOperations({ requiresDownloadedRepair }),
    });

    expect(result.status).toBe(DependencyStatus.MISSING);
    expect(requiresDownloadedRepair).toHaveBeenCalledOnce();
    expect(mocks.verifyLocalCommit).not.toHaveBeenCalled();
  });

  it('分类跨模块调用失败时记录请求与异常并继续抛出', async () => {
    const operations = createOperations({
      resolveRequestedStoreState: vi.fn(async () => {
        throw new Error('store inspection failed');
      }),
    });

    await expect(new LinkDependencyClassifier().classify({
      registry: createRegistry() as never,
      storePath: '/custom-store',
      unverifiedLocalStrategy: 'download',
      dependencies: [dependency],
      configPath: '/project/3rdparty/codepac-dep.json',
      platforms: ['macOS'],
      vars: { TOKEN: 'secret-value', ARCH: 'arm64' },
      repairStore: true,
      upgradeLegacy: true,
      presentation: { present: vi.fn(), forParallelProgress() { return this; } },
      operations,
    })).rejects.toThrow('store inspection failed');

    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining(
      '[link-classifier] 依赖分类失败: config=/project/3rdparty/codepac-dep.json, store=/custom-store, ' +
        `lib=libA, commit=${dependency.commit}`
    ));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining(
      '[link-classifier] 分类失败: config=/project/3rdparty/codepac-dep.json, store=/custom-store'
    ));
    expect(mocks.debug).toHaveBeenCalledWith(expect.stringContaining(
      'platforms=macOS, error=store inspection failed, action=propagate-and-stop'
    ));
    const debugOutput = mocks.debug.mock.calls.flat().join('\n');
    expect(debugOutput).toContain('varKeys=ARCH,TOKEN');
    expect(debugOutput).not.toContain('secret-value');
    expect(debugOutput).not.toContain('arm64');
  });
});
