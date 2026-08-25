import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const spaceMocks = vi.hoisted(() => ({
  buildCleanupPlan: vi.fn(),
  execute: vi.fn(),
  recoverPending: vi.fn().mockResolvedValue(0),
}));

const writeRecoveryMocks = vi.hoisted(() => ({
  prepare: vi.fn(),
}));

const storeMocks = vi.hoisted(() => ({
  exists: vi.fn(),
  fullVerify: vi.fn(),
}));

// Mock 所有 check.ts 的依赖
vi.mock('fs/promises', () => ({
  default: {
    access: vi.fn(),
    readdir: vi.fn(),
    stat: vi.fn(),
    lstat: vi.fn(),
    readlink: vi.fn(),
    rm: vi.fn(),
    unlink: vi.fn(),
  },
}));
vi.mock('../../src/core/codepac.js', () => ({
  isCodepacInstalled: vi.fn().mockResolvedValue(true),
  checkCodepacEnvironment: vi.fn().mockResolvedValue({
    ok: true,
    codepacCommand: { ok: true, command: 'command -v codepac', path: '/usr/local/bin/codepac', message: '已找到: /usr/local/bin/codepac' },
    git: { ok: true, command: 'git --version', minimumVersion: '2.22.0', version: '2.40.0', raw: 'git version 2.40.0', message: '2.40.0 可用' },
    gitLfs: {
      ok: true,
      commands: {
        gitLfsVersion: { ok: true, command: 'git-lfs --version', stdout: 'git-lfs/3.0.0', stderr: '' },
        gitLfsSubcommand: { ok: true, command: 'git lfs --version', stdout: 'git-lfs/3.0.0', stderr: '' },
      },
      message: '已安装',
    },
    codepacVersion: { ok: true, command: 'codepac --version', version: 'Version 2.0.56', raw: 'Version 2.0.56', message: 'Version 2.0.56' },
  }),
}));
vi.mock('../../src/utils/disk.js', () => ({
  getDiskInfo: vi.fn().mockResolvedValue([{ path: '/', total: 1e12, free: 1e11, isSystem: true }]),
  formatSize: vi.fn((n: number) => `${n}B`),
}));
vi.mock('../../src/core/config.js', () => ({
  load: vi.fn().mockResolvedValue({
    storePath: '/store',
    concurrency: 5,
    logLevel: 'info',
  }),
}));
vi.mock('../../src/core/registry.js', () => ({
  getRegistry: vi.fn(),
}));
vi.mock('../../src/core/write-recovery-coordinator.js', () => {
  class WriteRecoveryCoordinatorError extends Error {}
  return {
    WriteRecoveryCoordinator: class WriteRecoveryCoordinator {
      prepare(options: { command: string }) {
        return writeRecoveryMocks.prepare(options);
      }
    },
    WriteRecoveryCoordinatorError,
  };
});
vi.mock('../../src/core/store.js', () => ({
  getStorePath: vi.fn().mockResolvedValue('/store'),
  exists: storeMocks.exists,
  existsAt: storeMocks.exists,
  quickVerify: vi.fn(),
  fullVerify: storeMocks.fullVerify,
  fullVerifyAt: storeMocks.fullVerify,
  captureIntegrity: vi.fn(),
}));
vi.mock('../../src/utils/global-lock.js', () => ({
  withGlobalLock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../src/core/space/service.js', () => ({
  SpaceService: class {
    constructor(private readonly registry: { save: () => Promise<void> }) {}
    buildCleanupPlan = spaceMocks.buildCleanupPlan;
    createCleanupExecutor() {
      return {
        execute: async (plan: unknown) => {
          const result = await spaceMocks.execute(plan);
          await this.registry.save();
          return result;
        },
        recoverPending: spaceMocks.recoverPending,
      };
    }
  },
}));
vi.mock('../../src/utils/logger.js', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  hint: vi.fn(),
  blank: vi.fn(),
  title: vi.fn(),
  separator: vi.fn(),
  colorize: vi.fn((s: string) => s),
  debug: vi.fn(),
}));
vi.mock('../../src/utils/prompt.js', () => ({
  selectWithCancel: vi.fn(),
  checkboxWithCancel: vi.fn(),
  confirmWithCancel: vi.fn(),
  PROMPT_CANCELLED: Symbol('PROMPT_CANCELLED'),
}));

describe('check --integrity', () => {
  function mockWritePreparation(registry: object): void {
    const mutableRegistry = registry as { reload?: ReturnType<typeof vi.fn> };
    mutableRegistry.reload ??= vi.fn().mockResolvedValue(undefined);
    writeRecoveryMocks.prepare.mockResolvedValue({
      registry: mutableRegistry,
      initialStorePath: '/store',
      storePath: '/store',
      recoveredProjectTransactions: 0,
      recoveredStoreChanges: 0,
      recoveredCleanupGroups: 0,
      recoveredStoreMigrations: 0,
      registryMigration: {
        referencesAdded: 0,
        referenceFieldsCleared: 0,
        sharedStoresAdded: 0,
        changed: false,
      },
    });
  }

  beforeEach(() => {
    vi.resetModules();
    spaceMocks.buildCleanupPlan.mockImplementation(async (request) => ({
      id: 'repair-plan',
      storePath: '/store',
      reason: 'repair',
      createdAt: Date.now(),
      groups: request.selections.map((selection: { id: { libName: string; commit: string }; platforms: string[] | 'all' }) => ({
        id: selection.id,
        platform: selection.platforms === 'all' ? undefined : selection.platforms[0],
      })),
      expectedRelease: { bytes: 0 },
      warnings: [],
    }));
    spaceMocks.execute.mockImplementation(async (plan) => ({
      planId: plan.id,
      status: 'completed',
      released: { bytes: 0 },
      succeeded: plan.groups,
      failed: [],
    }));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('checkStoreIntegrity', () => {
    it('should return corrupted stores from fullVerify', async () => {
      const registryMock = {
        load: vi.fn(),
        listStores: vi.fn().mockReturnValue([
          { libName: 'mylib', commit: 'abc123', platform: 'macOS', size: 1024, fileCount: 10, nodeCount: 11, contentHash: 'hash1', integrityVersion: 2 },
          { libName: 'otherlib', commit: 'def456', platform: 'iOS', size: 512, fileCount: 5, nodeCount: 6, contentHash: 'hash2', integrityVersion: 2 },
        ]),
        getStoreKey: vi.fn((lib: string, commit: string, platform: string) => `${lib}:${commit}:${platform}`),
        updateStore: vi.fn(),
        save: vi.fn(),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);

      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      storeMock.fullVerify
        .mockResolvedValueOnce({ valid: false, reason: 'fileCount mismatch', actual: { fileCount: 7, size: 800 } })
        .mockResolvedValueOnce({ valid: true });

      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();

      expect(corrupted).toHaveLength(1);
      expect(corrupted[0].libName).toBe('mylib');
      expect(corrupted[0].reason).toBe('fileCount mismatch');
    });

    it('should leave v1 entries for link-time upgrade', async () => {
      const registryMock = {
        load: vi.fn(),
        listStores: vi.fn().mockReturnValue([
          { libName: 'mylib', commit: 'abc123', platform: 'macOS', size: 1024 },
        ]),
        getStoreKey: vi.fn((lib: string, commit: string, platform: string) => `${lib}:${commit}:${platform}`),
        updateStore: vi.fn(),
        save: vi.fn(),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);

      const storeMock = await import('../../src/core/store.js') as {
        captureIntegrity: ReturnType<typeof vi.fn>;
      };

      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();

      expect(corrupted).toHaveLength(0);
      expect(storeMock.captureIntegrity).not.toHaveBeenCalled();
      expect(registryMock.updateStore).not.toHaveBeenCalled();
      expect(registryMock.save).not.toHaveBeenCalled();
    });

    it('should return empty array when registry fails to load', async () => {
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue({
        load: vi.fn().mockRejectedValue(new Error('no config')),
      });

      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();

      expect(corrupted).toHaveLength(0);
    });

    it('should detect shared platform conflicts in store layout', async () => {
      const registryMock = {
        load: vi.fn(),
        listStores: vi.fn().mockReturnValue([
          { libName: 'libflatbuffers', commit: 'abc123', platform: 'wasm', size: 1024, fileCount: 10, contentHash: 'hash1' },
        ]),
        getStoreKey: vi.fn((lib: string, commit: string, platform: string) => `${lib}:${commit}:${platform}`),
        updateStore: vi.fn(),
        save: vi.fn(),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);

      const fsMock = (await import('fs/promises')).default as {
        readdir: ReturnType<typeof vi.fn>;
      };
      fsMock.readdir.mockImplementation(async (targetPath: string, options?: { withFileTypes?: boolean }) => {
        if (targetPath === '/store/libflatbuffers/abc123/_shared' && options?.withFileTypes) {
          return [
            { name: 'wasm', isDirectory: () => true },
            { name: 'include', isDirectory: () => true },
          ];
        }
        return [];
      });

      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      storeMock.fullVerify.mockResolvedValue({ valid: true });

      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();

      expect(corrupted).toHaveLength(1);
      expect(corrupted[0].kind).toBe('shared_platform_conflict');
      expect(corrupted[0].platform).toBe('_shared');
      expect(corrupted[0].conflictPlatforms).toEqual(['wasm']);
    });

    it('should protect v2 damage and shared conflicts when another platform has an unknown version', async () => {
      const registryMock = {
        load: vi.fn(),
        listStores: vi.fn().mockReturnValue([
          {
            libName: 'futurelib', commit: 'abc123', platform: 'macOS', size: 1024,
            fileCount: 10, nodeCount: 11, contentHash: 'hash1', integrityVersion: 2,
          },
          {
            libName: 'futurelib', commit: 'abc123', platform: 'iOS', size: 512,
            fileCount: 5, nodeCount: 6, contentHash: 'hash2', integrityVersion: 99,
          },
        ]),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);
      const fsMock = (await import('fs/promises')).default as {
        readdir: ReturnType<typeof vi.fn>;
      };
      fsMock.readdir.mockResolvedValue([
        { name: 'wasm', isDirectory: () => true },
      ]);
      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      storeMock.fullVerify.mockResolvedValue({ valid: false, reason: 'hash mismatch' });

      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();

      expect(corrupted).toEqual([]);
      expect(fsMock.readdir).not.toHaveBeenCalled();
      expect(storeMock.fullVerify).not.toHaveBeenCalled();
    });
  });

  describe('fixCorruptedStores', () => {
    it('should remove corrupted entries from registry and filesystem', async () => {
      const registryMock = {
        load: vi.fn(),
        save: vi.fn(),
        listStores: vi.fn().mockReturnValue([{
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          size: 1024,
          fileCount: 10,
          nodeCount: 11,
          contentHash: 'hash1',
          integrityVersion: 2,
        }]),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);
      mockWritePreparation(registryMock);
      const fsMock = (await import('fs/promises')).default as {
        readdir: ReturnType<typeof vi.fn>;
      };
      fsMock.readdir.mockResolvedValue([]);
      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      storeMock.fullVerify.mockResolvedValue({
        valid: false,
        reason: 'fileCount mismatch',
        actual: { fileCount: 7, size: 800 },
      });

      const { fixCorruptedStores } = await import('../../src/commands/check.js');
      await fixCorruptedStores([
        {
          libName: 'mylib', commit: 'abc123', platform: 'macOS', reason: 'fileCount mismatch',
          expected: { fileCount: 10, size: 1024, contentHash: 'hash1' },
          actual: { fileCount: 7, size: 800 },
        },
      ]);

      expect(spaceMocks.buildCleanupPlan).toHaveBeenCalledWith({
        reason: 'repair',
        selections: [{ id: { libName: 'mylib', commit: 'abc123' }, platforms: ['macOS'] }],
        requireUnreferenced: false,
        allowUnknownContent: false,
      });
      expect(spaceMocks.execute).toHaveBeenCalledOnce();
      expect(registryMock.save).toHaveBeenCalled();
    });

    it('should do nothing for empty array', async () => {
      const { fixCorruptedStores } = await import('../../src/commands/check.js');
      await fixCorruptedStores([]);
      // 不应该调用 getRegistry
    });

    it('should remove whole commit cache for shared platform conflicts', async () => {
      const registryMock = {
        load: vi.fn(),
        save: vi.fn(),
        listStores: vi.fn().mockReturnValue([{
          libName: 'libflatbuffers',
          commit: 'abc123',
          platform: 'macOS',
          size: 1024,
        }]),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);
      mockWritePreparation(registryMock);
      const fsMock = (await import('fs/promises')).default as {
        readdir: ReturnType<typeof vi.fn>;
      };
      fsMock.readdir.mockImplementation(async (targetPath: string, options?: { withFileTypes?: boolean }) => {
        if (targetPath === '/store/libflatbuffers/abc123/_shared' && options?.withFileTypes) {
          return [{ name: 'wasm', isDirectory: () => true }];
        }
        return [];
      });

      const { fixCorruptedStores } = await import('../../src/commands/check.js');
      await fixCorruptedStores([
        {
          libName: 'libflatbuffers',
          commit: 'abc123',
          platform: '_shared',
          kind: 'shared_platform_conflict',
          reason: '_shared 包含平台目录: wasm',
          conflictPlatforms: ['wasm'],
          expected: {},
          actual: { fileCount: 1, size: 0 },
        },
      ]);

      expect(spaceMocks.buildCleanupPlan).toHaveBeenCalledWith({
        reason: 'repair',
        selections: [{
          id: { libName: 'libflatbuffers', commit: 'abc123' },
          platforms: 'all',
          includeShared: true,
        }],
        requireUnreferenced: false,
        allowUnknownContent: false,
      });
      expect(spaceMocks.execute).toHaveBeenCalledOnce();
      expect(registryMock.save).toHaveBeenCalled();
    });

    it('should repair ordinary shared integrity failures with an explicit shared selection', async () => {
      const registryMock = {
        load: vi.fn(),
        save: vi.fn(),
        listStores: vi.fn().mockReturnValue([{
          libName: 'libshared',
          commit: 'def456',
          platform: '_shared',
          size: 1024,
          fileCount: 2,
          nodeCount: 2,
          contentHash: 'old',
          integrityVersion: 2,
        }]),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);
      mockWritePreparation(registryMock);
      const fsMock = (await import('fs/promises')).default as {
        readdir: ReturnType<typeof vi.fn>;
      };
      fsMock.readdir.mockResolvedValue([]);
      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      storeMock.fullVerify.mockResolvedValue({
        valid: false,
        reason: 'contentHash mismatch',
        actual: { fileCount: 2, size: 1024, contentHash: 'new' },
      });

      const { fixCorruptedStores } = await import('../../src/commands/check.js');
      await fixCorruptedStores([{
        libName: 'libshared',
        commit: 'def456',
        platform: '_shared',
        reason: 'contentHash mismatch',
        expected: { fileCount: 2, size: 1024, contentHash: 'old' },
        actual: { fileCount: 2, size: 1024, contentHash: 'new' },
      }]);

      expect(spaceMocks.buildCleanupPlan).toHaveBeenCalledWith({
        reason: 'repair',
        selections: [{
          id: { libName: 'libshared', commit: 'def456' },
          platforms: 'all',
          includeShared: true,
        }],
        requireUnreferenced: false,
        allowUnknownContent: false,
      });
      expect(spaceMocks.execute).toHaveBeenCalledOnce();
    });

    it('should keep all data when a stale repair request targets an unknown-version commit', async () => {
      const registryMock = {
        load: vi.fn(),
        save: vi.fn(),
        listStores: vi.fn().mockReturnValue([{
          libName: 'futurelib', commit: 'abc123', platform: 'iOS', integrityVersion: 99,
        }]),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);
      mockWritePreparation(registryMock);
      const loggerMock = await import('../../src/utils/logger.js') as {
        success: ReturnType<typeof vi.fn>;
      };

      const { fixCorruptedStores } = await import('../../src/commands/check.js');
      await fixCorruptedStores([{
        libName: 'futurelib',
        commit: 'abc123',
        platform: '_shared',
        kind: 'shared_platform_conflict',
        reason: '_shared 包含平台目录: wasm',
        expected: {},
        actual: { fileCount: 1, size: 0 },
      }]);

      expect(spaceMocks.buildCleanupPlan).not.toHaveBeenCalled();
      expect(spaceMocks.execute).not.toHaveBeenCalled();
      expect(loggerMock.success).toHaveBeenCalledWith('损坏 Store 条目状态已变化，本次无需处理');
    });
  });

  describe('check repair unknown integrity protection', () => {
    function emptyIssues() {
      return {
        invalidProjects: [],
        danglingLinks: [],
        orphanLibraries: [],
        missingLibraries: [],
        staleReferences: [],
        corruptedStores: [],
        legacyIntegrityStores: [],
        unknownIntegrityStores: [],
      };
    }

    it('removes an invalid project while preserving unknown-version Store references', async () => {
      const removeProject = vi.fn();
      const registryMock = {
        load: vi.fn(),
        save: vi.fn(),
        listStores: vi.fn().mockReturnValue([{
          libName: 'futurelib',
          commit: 'abc123',
          platform: 'iOS',
          integrityVersion: 99,
          usedBy: ['project-a'],
        }]),
        removeProject,
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);
      const loggerMock = await import('../../src/utils/logger.js') as {
        warn: ReturnType<typeof vi.fn>;
      };
      const { applyAllIssueFixes } = await import('../../src/core/check/repair-executor.js');
      const { renderRepairPresentation } = await import('../../src/commands/check-presentation.js');
      const presentation = [];

      const result = await applyAllIssueFixes({
        ...emptyIssues(),
        invalidProjects: [{ hash: 'project-a', path: '/missing/project-a' }],
      }, undefined, presentation);
      renderRepairPresentation(presentation);

      expect(removeProject).toHaveBeenCalledWith('project-a', {
        preserveStoreCommits: new Set([JSON.stringify(['futurelib', 'abc123'])]),
      });
      expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining(
        'project=project-a, path=/missing/project-a'
      ));
      expect(result).toEqual({ fixed: 1, failed: 0, protected: 0 });
    });

    it('keeps stale references for unknown versions and repairs ordinary versions', async () => {
      const removeStoreReference = vi.fn();
      const registryMock = {
        load: vi.fn(),
        save: vi.fn(),
        listStores: vi.fn().mockReturnValue([
          {
            libName: 'futurelib',
            commit: 'abc123',
            platform: 'iOS',
            integrityVersion: 99,
            usedBy: ['project-a'],
          },
          {
            libName: 'ordinarylib',
            commit: 'def456',
            platform: 'macOS',
            integrityVersion: 2,
            usedBy: ['project-b'],
          },
        ]),
        getLibraryStoreKeys: vi.fn((libName: string, commit: string) =>
          [`${libName}:${commit}:macOS`]
        ),
        getStore: vi.fn((storeKey: string) => ({
          usedBy: storeKey.startsWith('ordinarylib:') ? ['project-b'] : ['project-a'],
        })),
        getLibrary: vi.fn().mockReturnValue(undefined),
        removeStoreReference,
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);
      const loggerMock = await import('../../src/utils/logger.js') as {
        warn: ReturnType<typeof vi.fn>;
      };
      const { applyAllIssueFixes } = await import('../../src/core/check/repair-executor.js');
      const { renderRepairPresentation } = await import('../../src/commands/check-presentation.js');
      const presentation = [];

      const result = await applyAllIssueFixes({
        ...emptyIssues(),
        staleReferences: [
          {
            libKey: 'futurelib:abc123',
            projectHash: 'project-a',
            projectPath: '/missing/project-a',
          },
          {
            libKey: 'ordinarylib:def456',
            projectHash: 'project-b',
            projectPath: '/missing/project-b',
          },
        ],
      }, undefined, presentation);
      renderRepairPresentation(presentation);

      expect(removeStoreReference).toHaveBeenCalledOnce();
      expect(removeStoreReference).toHaveBeenCalledWith(
        'ordinarylib:def456:macOS',
        'project-b'
      );
      expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining(
        'lib=futurelib, commit=abc123, project=project-a'
      ));
      expect(result).toEqual({ fixed: 1, failed: 0, protected: 1 });
    });
  });

  describe('IntegrityIssue.corruptedStores field', () => {
    it('should include corruptedStores in check results', async () => {
      const registryMock = {
        load: vi.fn(),
        listStores: vi.fn().mockReturnValue([
          { libName: 'mylib', commit: 'abc123', platform: 'macOS', size: 1024, fileCount: 10, nodeCount: 11, contentHash: 'hash1', integrityVersion: 2 },
        ]),
        getStoreKey: vi.fn((lib: string, commit: string, platform: string) => `${lib}:${commit}:${platform}`),
        updateStore: vi.fn(),
        save: vi.fn(),
      };
      const { getRegistry } = await import('../../src/core/registry.js') as {
        getRegistry: ReturnType<typeof vi.fn>;
      };
      (getRegistry as ReturnType<typeof vi.fn>).mockReturnValue(registryMock);

      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      const fsMock = (await import('fs/promises')).default as {
        readdir: ReturnType<typeof vi.fn>;
      };
      fsMock.readdir.mockResolvedValue([]);
      storeMock.fullVerify.mockResolvedValue({ valid: false, reason: 'hash mismatch', actual: { fileCount: 10, size: 1024, contentHash: 'wronghash' } });

      const { checkStoreIntegrity } = await import('../../src/commands/check.js');
      const corrupted = await checkStoreIntegrity();

      expect(corrupted).toHaveLength(1);
      expect(corrupted[0]).toHaveProperty('libName');
      expect(corrupted[0]).toHaveProperty('commit');
      expect(corrupted[0]).toHaveProperty('platform');
      expect(corrupted[0]).toHaveProperty('reason');
      expect(corrupted[0]).toHaveProperty('expected');
      expect(corrupted[0]).toHaveProperty('actual');
    });
  });

  describe('--integrity CLI option', () => {
    it('should be registered as a valid option', async () => {
      const { createCheckCommand } = await import('../../src/commands/check.js');
      const cmd = createCheckCommand();

      // 验证 --integrity 选项已注册
      const integrityOption = cmd.options.find(
        (opt) => opt.long === '--integrity'
      );
      expect(integrityOption).toBeDefined();
    });

    it('should have correct description', async () => {
      const { createCheckCommand } = await import('../../src/commands/check.js');
      const cmd = createCheckCommand();

      const integrityOption = cmd.options.find(
        (opt) => opt.long === '--integrity'
      );
      expect(integrityOption?.description).toContain('完整性');
    });
  });
});
