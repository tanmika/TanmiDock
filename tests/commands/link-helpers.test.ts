import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import type { LibraryInfo, StoreEntry } from '../../src/types/index.js';

type CoreLinkRegistryPort = Pick<
  RegistryManager,
  | 'getLibraryStoreKeys'
  | 'getStoreKey'
  | 'getStore'
  | 'getLibraryKey'
  | 'getLibrary'
  | 'syncLibraryFromStores'
  | 'updateLibrary'
  | 'updateStore'
  | 'removeStore'
>;

function createStoreEntry(overrides: Partial<StoreEntry> = {}): StoreEntry {
  return {
    libName: 'mylib',
    commit: 'abc123',
    platform: 'macOS',
    branch: 'main',
    url: 'git@example.com:mylib.git',
    size: 1024,
    usedBy: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAccess: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createLibraryInfo(overrides: Partial<LibraryInfo> = {}): LibraryInfo {
  return {
    libName: 'libopencv',
    commit: 'abc123',
    branch: 'main',
    url: 'git@example.com:libopencv.git',
    platforms: ['general'],
    size: 512,
    isGeneral: true,
    referencedBy: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastAccess: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createCoreLinkRegistryPort(
  overrides: Partial<CoreLinkRegistryPort> = {}
): CoreLinkRegistryPort {
  const port = {
    getLibraryStoreKeys: vi.fn((_libName: string, _commit: string): string[] => []),
    getStoreKey: vi.fn(
      (libName: string, commit: string, platform: string): string =>
        `${libName}:${commit}:${platform}`
    ),
    getStore: vi.fn((_key: string): StoreEntry | undefined => undefined),
    getLibraryKey: vi.fn(
      (libName: string, commit: string): string => `${libName}:${commit}`
    ),
    getLibrary: vi.fn((_key: string): LibraryInfo | undefined => undefined),
    syncLibraryFromStores: vi.fn((): LibraryInfo => {
      throw new Error('unexpected library synchronization');
    }),
    updateLibrary: vi.fn(),
    updateStore: vi.fn(),
    removeStore: vi.fn(),
    ...overrides,
  } satisfies CoreLinkRegistryPort;
  return port;
}

function asRegistryManager(port: CoreLinkRegistryPort): RegistryManager {
  return port as RegistryManager;
}

// 模拟链接核心辅助函数的外部依赖。
vi.mock('fs/promises', () => ({
  default: {
    access: vi.fn(),
    mkdir: vi.fn(),
    rename: vi.fn(),
    rm: vi.fn(),
    readdir: vi.fn().mockResolvedValue([]),
    stat: vi.fn(),
    lstat: vi.fn(),
    copyFile: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    symlink: vi.fn(),
    unlink: vi.fn(),
    readlink: vi.fn(),
  },
}));
vi.mock('../../src/core/guard.js', () => ({
  ensureInitialized: vi.fn(),
}));
vi.mock('../../src/core/config.js', () => ({
  getStorePath: vi.fn(),
  getConfig: vi.fn(() => ({
    storePath: '/store',
    concurrency: 5,
    logLevel: 'info',
    proxy: undefined,
    unverifiedLocalStrategy: 'download',
    sharedSymlinkFolders: true,
    gitLightweightDownload: true,
  })),
  updateConfig: vi.fn(),
}));
vi.mock('../../src/utils/logger.js', () => ({
  setLogLevel: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  hint: vi.fn(),
  blank: vi.fn(),
  separator: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../../src/core/parser.js', () => ({
  parseProjectDependencies: vi.fn(),
  getRelativeConfigPath: vi.fn(),
  parseCodepacDep: vi.fn(),
  extractActions: vi.fn(),
  parseActionCommand: vi.fn(),
  extractNestedDependencies: vi.fn(),
  normalizeProjectRoot: vi.fn(),
  findAllCodepacConfigs: vi.fn(),
  extractDependencies: vi.fn(),
}));
vi.mock('../../src/core/registry.js', () => ({
  getRegistry: vi.fn(),
}));
vi.mock('../../src/core/store.js', () => ({
  getStorePath: vi.fn().mockResolvedValue('/store'),
  getSize: vi.fn(),
  absorbLib: vi.fn(),
  captureIntegrity: vi.fn(),
  quickVerify: vi.fn(),
  fullVerify: vi.fn(),
  fullVerifyAt: vi.fn(),
  hasVisibleContent: vi.fn(),
  exists: vi.fn(),
  existsAt: vi.fn(),
  isGeneralLib: vi.fn(),
}));
vi.mock('../../src/core/linker.js', () => ({
  linkLib: vi.fn(),
  getPathStatus: vi.fn(),
}));
vi.mock('../../src/core/codepac.js', () => ({
  default: { download: vi.fn() },
  setProxyConfig: vi.fn(),
}));
vi.mock('../../src/core/platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/platform.js')>();
  return {
    ...actual,
    resolvePath: vi.fn(),
    getPlatformHelpText: vi.fn(),
    GENERAL_PLATFORM: 'general',
    SHARED_PLATFORM: '_shared',
    pathsEqual: vi.fn(),
    isSparseOnlyCommon: vi.fn(),
  };
});
vi.mock('../../src/core/transaction.js', () => ({
  Transaction: vi.fn(),
}));
vi.mock('../../src/core/store-write-protection.js', () => ({
  assertPathOutsideStore: vi.fn(),
  compareManagedGeneralCopy: vi.fn().mockResolvedValue({ identical: true }),
  inspectGeneralProjectDirectory: vi.fn(),
  inspectPlatformProjectDirectory: vi.fn().mockResolvedValue({
    state: 'managed-platform-container',
  }),
  isMaterializedStoreDirectory: vi.fn(),
  prepareWritableDirectory: vi.fn(),
}));
vi.mock('../../src/utils/disk.js', () => ({
  formatSize: vi.fn(),
  checkDiskSpace: vi.fn(),
}));
vi.mock('../../src/utils/fs-utils.js', () => ({
  CURRENT_INTEGRITY_VERSION: 2,
  getDirSize: vi.fn(),
  getDirectoryIntegrity: vi.fn(),
  isPathMissingError: vi.fn(
    (err: unknown) =>
      (err as NodeJS.ErrnoException).code === 'ENOENT' ||
      (err as NodeJS.ErrnoException).code === 'ENOTDIR'
  ),
}));
vi.mock('../../src/utils/progress.js', () => ({
  ProgressTracker: vi.fn(),
  DownloadMonitor: vi.fn(),
  MultiBarManager: vi.fn(),
}));
vi.mock('../../src/utils/git.js', () => ({
  verifyLocalCommit: vi.fn(),
}));
vi.mock('../../src/utils/global-lock.js', () => ({
  withGlobalLock: vi.fn(async (_path: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../src/utils/prompt.js', () => ({
  confirmAction: vi.fn(),
  selectPlatforms: vi.fn(),
  parsePlatformArgs: vi.fn(),
  selectOption: vi.fn(),
  selectOptionalConfigs: vi.fn(),
  PROMPT_CANCELLED: Symbol('PROMPT_CANCELLED'),
}));
vi.mock('p-limit', () => ({
  default: vi.fn(() => vi.fn((fn: () => unknown) => fn())),
}));

describe('link helpers', () => {
  beforeEach(async () => {
    vi.resetModules();
    const registry = await import('../../src/core/registry.js');
    vi.mocked(registry.getRegistry).mockReset().mockImplementation(() => {
      throw new Error('核心链接辅助函数不应读取全局 Registry');
    });
    const fs = await import('fs/promises');
    const fsMock = fs.default as {
      readdir: ReturnType<typeof vi.fn>;
      lstat: ReturnType<typeof vi.fn>;
    };
    fsMock.readdir.mockReset().mockResolvedValue([]);
    fsMock.lstat.mockReset().mockRejectedValue(
      Object.assign(new Error('missing'), { code: 'ENOENT' })
    );
    const storeMock = await import('../../src/core/store.js') as {
      exists: ReturnType<typeof vi.fn>;
      existsAt: ReturnType<typeof vi.fn>;
      fullVerify: ReturnType<typeof vi.fn>;
      fullVerifyAt: ReturnType<typeof vi.fn>;
      hasVisibleContent: ReturnType<typeof vi.fn>;
      getStorePath: ReturnType<typeof vi.fn>;
    };
    storeMock.getStorePath.mockReset().mockResolvedValue('/global-store-must-not-be-used');
    storeMock.existsAt.mockImplementation(
      (_storePath: string, libName: string, commit: string, platform: string) =>
        storeMock.exists(libName, commit, platform)
    );
    storeMock.fullVerifyAt.mockImplementation(
      (_storePath: string, libName: string, commit: string, platform: string, expected: unknown) =>
        storeMock.fullVerify(libName, commit, platform, expected)
    );
    storeMock.hasVisibleContent.mockImplementation(() => storeMock.exists());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('cleanupDownloadTempDir', () => {
    it('logs cleanup failures and keeps the completed Store import valid', async () => {
      const fs = await import('fs/promises');
      const fsMock = fs.default as { rm: ReturnType<typeof vi.fn> };
      fsMock.rm.mockRejectedValue(new Error('permission denied'));
      const logger = await import('../../src/utils/logger.js') as {
        debug: ReturnType<typeof vi.fn>;
        warn: ReturnType<typeof vi.fn>;
      };
      const { cleanupDownloadTempDir } = await import('../../src/core/link/scope-executor.js');

      await expect(
        cleanupDownloadTempDir('/tmp/download-one', {
          libName: 'mylib',
          commit: 'commit1',
          stage: 'test-import',
        })
      ).resolves.toBeUndefined();

      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining('stage=test-import, lib=mylib, commit=commit1, temp=/tmp/download-one')
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'stage=test-import, lib=mylib, commit=commit1, temp=/tmp/download-one, message=permission denied'
        )
      );
    });

    it('propagates cleanup failure during cancellation recovery', async () => {
      const fs = await import('fs/promises');
      const fsMock = fs.default as { rm: ReturnType<typeof vi.fn> };
      fsMock.rm.mockRejectedValue(new Error('cancellation cleanup denied'));
      const { cleanupDownloadTempDir } = await import('../../src/core/link/scope-executor.js');

      await expect(
        cleanupDownloadTempDir('/tmp/download-cancel', {
          libName: 'mylib',
          commit: 'commit2',
          stage: 'cancel-recovery',
          failureMode: 'throw',
        })
      ).rejects.toThrow('cancellation cleanup denied');
    });
  });

  describe('PlatformLayoutConversionQueue', () => {
    it('retries an old replaced download during final cleanup', async () => {
      const fs = await import('fs/promises');
      const fsMock = fs.default as { rm: ReturnType<typeof vi.fn> };
      fsMock.rm
        .mockRejectedValueOnce(new Error('old download still busy'))
        .mockResolvedValue(undefined);
      const { PlatformLayoutConversionQueue } = await import('../../src/core/link/layout-conversion-queue.js');
      const queue = new PlatformLayoutConversionQueue();
      const dependency = {
        libName: 'libA',
        commit: 'aaaaaaaa',
        branch: 'main',
        url: 'https://example.test/libA.git',
        dir: 'libA',
      };
      const firstDownload = {
        tempDir: '/tmp/first-download',
        libDir: '/tmp/first-download/libA',
        platformDirs: [],
        sharedFiles: [],
      };
      const expandedDownload = {
        tempDir: '/tmp/expanded-download',
        libDir: '/tmp/expanded-download/libA',
        platformDirs: [],
        sharedFiles: [],
      };

      await queue.register(
        dependency as never,
        firstDownload as never,
        ['macOS'],
        'initial',
        {},
        true
      );
      const request = queue.list()[0];
      await queue.replaceDownloadResult(
        request,
        expandedDownload as never,
        ['macOS', 'android'],
        'expanded'
      );

      expect(queue.retainsTempDir(firstDownload.tempDir)).toBe(true);
      expect(queue.retainsTempDir(expandedDownload.tempDir)).toBe(true);
      await expect(queue.cleanup({ strict: true })).resolves.toBeUndefined();
      expect(queue.retainsTempDir(firstDownload.tempDir)).toBe(false);
      expect(queue.retainsTempDir(expandedDownload.tempDir)).toBe(false);
      expect(fsMock.rm).toHaveBeenNthCalledWith(
        1,
        firstDownload.tempDir,
        { recursive: true, force: true }
      );
      expect(fsMock.rm).toHaveBeenNthCalledWith(
        2,
        firstDownload.tempDir,
        { recursive: true, force: true }
      );
      expect(fsMock.rm).toHaveBeenNthCalledWith(
        3,
        expandedDownload.tempDir,
        { recursive: true, force: true }
      );
    });
  });

  describe('runParallelDownloadBatch', () => {
    it('stops the progress manager when task creation throws', async () => {
      const stop = vi.fn();
      const { runParallelDownloadBatch } = await import('../../src/core/link/scope-executor.js');

      await expect(
        runParallelDownloadBatch(() => {
          throw new Error('schedule failed');
        }, { stop })
      ).rejects.toThrow('schedule failed');

      expect(stop).toHaveBeenCalledOnce();
    });

    it('stops the progress manager when a task rejects', async () => {
      const stop = vi.fn();
      const { runParallelDownloadBatch } = await import('../../src/core/link/scope-executor.js');

      await expect(
        runParallelDownloadBatch(
          (register) => {
            register(Promise.resolve('ok'));
            register(Promise.reject(new Error('task failed')));
          },
          { stop }
        )
      ).rejects.toThrow('task failed');

      expect(stop).toHaveBeenCalledOnce();
    });
  });

  describe('resolveLinkedPlatforms', () => {
    function directoryStat() {
      return { isDirectory: () => true, isSymbolicLink: () => false };
    }

    it('returns every platform that links to the current Store version', async () => {
      const fs = await import('fs/promises');
      const fsMock = fs.default as {
        lstat: ReturnType<typeof vi.fn>;
        readdir: ReturnType<typeof vi.fn>;
        readlink: ReturnType<typeof vi.fn>;
      };
      fsMock.lstat.mockResolvedValue(directoryStat());
      fsMock.readdir.mockResolvedValue([
        { name: 'macOS', isSymbolicLink: () => true },
        { name: 'wasm', isSymbolicLink: () => true },
        { name: 'codepac-dep.json', isSymbolicLink: () => false },
      ]);
      fsMock.readlink.mockImplementation(async (entryPath: string) =>
        entryPath.endsWith('/wasm') ? '/store/libA/commit-a/wasm' : '/store/libA/commit-a/macOS'
      );
      const platform = await import('../../src/core/platform.js') as {
        pathsEqual: ReturnType<typeof vi.fn>;
      };
      platform.pathsEqual.mockImplementation((left: string, right: string) => left === right);
      const { resolveLinkedPlatforms } = await import('../../src/core/link/project-coordinator.js');

      await expect(
        resolveLinkedPlatforms({
          libName: 'libA',
          commit: 'commit-a',
          localPath: '/project/3rdparty/libA',
          storeCommitPath: '/store/libA/commit-a',
        })
      ).resolves.toEqual(['macOS', 'wasm']);
    });

    it('rejects a platform directory whose shape cannot prove a Store link', async () => {
      const fs = await import('fs/promises');
      const fsMock = fs.default as {
        lstat: ReturnType<typeof vi.fn>;
        readdir: ReturnType<typeof vi.fn>;
      };
      fsMock.lstat.mockResolvedValue(directoryStat());
      fsMock.readdir.mockResolvedValue([
        { name: 'wasm', isSymbolicLink: () => false },
      ]);
      const { resolveLinkedPlatforms } = await import('../../src/core/link/project-coordinator.js');

      await expect(
        resolveLinkedPlatforms({
          libName: 'libA',
          commit: 'commit-a',
          localPath: '/project/3rdparty/libA',
          storeCommitPath: '/store/libA/commit-a',
        })
      ).rejects.toThrow(
        'lib=libA, commit=commit-a, local=/project/3rdparty/libA, store=/store/libA/commit-a, detail=平台项不是符号链接'
      );
    });

    it('rejects an unreadable project directory without emitting a user-facing error early', async () => {
      const fs = await import('fs/promises');
      const fsMock = fs.default as { lstat: ReturnType<typeof vi.fn> };
      fsMock.lstat.mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );
      const logger = await import('../../src/utils/logger.js') as {
        error: ReturnType<typeof vi.fn>;
        debug: ReturnType<typeof vi.fn>;
      };
      const { resolveLinkedPlatforms } = await import('../../src/core/link/project-coordinator.js');

      await expect(
        resolveLinkedPlatforms({
          libName: 'libA',
          commit: 'commit-a',
          localPath: '/project/3rdparty/libA',
          storeCommitPath: '/store/libA/commit-a',
        })
      ).rejects.toThrow('detail=permission denied');
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining(
          'lib=libA, commit=commit-a, local=/project/3rdparty/libA, store=/store/libA/commit-a'
        )
      );
    });

    it('rejects a directory with no platform links instead of writing guessed references', async () => {
      const fs = await import('fs/promises');
      const fsMock = fs.default as {
        lstat: ReturnType<typeof vi.fn>;
        readdir: ReturnType<typeof vi.fn>;
      };
      fsMock.lstat.mockResolvedValue(directoryStat());
      fsMock.readdir.mockResolvedValue([
        { name: 'codepac-dep.json', isSymbolicLink: () => false },
      ]);
      const { resolveLinkedPlatforms } = await import('../../src/core/link/project-coordinator.js');

      await expect(
        resolveLinkedPlatforms({
          libName: 'libA',
          commit: 'commit-a',
          localPath: '/project/3rdparty/libA',
          storeCommitPath: '/store/libA/commit-a',
        })
      ).rejects.toThrow('detail=项目目录中没有指向当前 Store 版本的平台链接');
    });

    it('treats a link to a missing Store platform directory as stale', async () => {
      const fs = await import('fs/promises');
      const fsMock = fs.default as {
        lstat: ReturnType<typeof vi.fn>;
        readdir: ReturnType<typeof vi.fn>;
        readlink: ReturnType<typeof vi.fn>;
      };
      fsMock.lstat.mockImplementation(async (target: string) => {
        if (target === '/store/libA/commit-a/macOS') {
          throw Object.assign(new Error('missing Store platform'), { code: 'ENOENT' });
        }
        return directoryStat();
      });
      fsMock.readdir.mockResolvedValue([
        { name: 'macOS', isSymbolicLink: () => true },
      ]);
      fsMock.readlink.mockResolvedValue('/store/libA/commit-a/macOS');
      const { resolveLinkedPlatforms } = await import('../../src/core/link/project-coordinator.js');

      await expect(
        resolveLinkedPlatforms({
          libName: 'libA',
          commit: 'commit-a',
          localPath: '/project/3rdparty/libA',
          storeCommitPath: '/store/libA/commit-a',
        })
      ).rejects.toMatchObject({ name: 'StaleLinkedDependencyError' });
    });
  });

  describe('verifyExistingPlatforms', () => {
    it('should protect the whole commit before repairing a requested platform', async () => {
      const stores: Record<string, StoreEntry> = {
        'mylib:abc123:macOS': createStoreEntry({ platform: 'macOS', integrityVersion: 2 }),
        'mylib:abc123:iOS': createStoreEntry({ platform: 'iOS', integrityVersion: 99 }),
      };
      const registryMock = createCoreLinkRegistryPort({
        getLibraryStoreKeys: vi.fn().mockReturnValue(Object.keys(stores)),
        getStore: vi.fn((key: string) => stores[key]),
      });
      const loggerMock = await import('../../src/utils/logger.js') as {
        error: ReturnType<typeof vi.fn>;
      };

      const { assertNoUnknownIntegrityVersionsBeforeRepair } = await import('../../src/core/link/scope-executor.js');

      expect(() => assertNoUnknownIntegrityVersionsBeforeRepair(
        asRegistryManager(registryMock),
        { libName: 'mylib', commit: 'abc123' },
        'test-before-repair'
      )).toThrow('iOS:v99');
      expect(loggerMock.error).toHaveBeenCalledWith(expect.stringContaining(
        'stage=test-before-repair, lib=mylib, commit=abc123, entries=iOS:v99, action=stop-before-repair'
      ));
    });

    it('should stop automatic handling for an unknown integrity version', async () => {
      const registryMock = createCoreLinkRegistryPort({
        getLibraryStoreKeys: vi.fn().mockReturnValue(['mylib:abc123:macOS']),
        getStore: vi.fn().mockReturnValue(createStoreEntry({
          fileCount: 1,
          nodeCount: 1,
          contentHash: 'future-hash',
          integrityVersion: 99,
        })),
      });

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      await expect(
        verifyExistingPlatforms(
          asRegistryManager(registryMock),
          '/store',
          'mylib',
          'abc123',
          ['macOS'],
          'top-level-existing'
        )
      ).rejects.toThrow('未知完整性版本 99');
    });

    it('keeps explicit Store roots independent from the global Store path', async () => {
      const storeEntry = createStoreEntry({
        platform: 'iOS',
        fileCount: 2,
        nodeCount: 3,
        contentHash: 'ios-hash',
        integrityVersion: 2,
      });
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(storeEntry),
      });
      const storeMock = await import('../../src/core/store.js') as {
        getStorePath: ReturnType<typeof vi.fn>;
        existsAt: ReturnType<typeof vi.fn>;
        fullVerifyAt: ReturnType<typeof vi.fn>;
      };
      storeMock.existsAt.mockImplementation(async (storeRoot: string) => storeRoot === '/store');
      storeMock.fullVerifyAt.mockImplementation(async (storeRoot: string) =>
        storeRoot === '/store'
          ? {
              valid: true,
              actual: { size: 1024, fileCount: 2, nodeCount: 3, contentHash: 'ios-hash' },
            }
          : { valid: false, reason: 'wrong Store root' }
      );

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const explicitResult = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/store',
        'mylib',
        'abc123',
        ['iOS'],
        'top-level-existing'
      );
      const otherRootResult = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/global-store-must-not-be-used',
        'mylib',
        'abc123',
        ['iOS'],
        'top-level-existing'
      );

      expect(explicitResult.valid).toEqual(['iOS']);
      expect(explicitResult.corrupted).toEqual([]);
      expect(otherRootResult.valid).toEqual([]);
      expect(otherRootResult.corrupted).toEqual(['iOS']);
      expect(storeMock.fullVerifyAt).toHaveBeenCalledWith(
        '/store',
        'mylib',
        'abc123',
        'iOS',
        expect.objectContaining({ contentHash: 'ios-hash', integrityVersion: 2 })
      );
      expect(storeMock.fullVerifyAt).toHaveBeenCalledWith(
        '/global-store-must-not-be-used',
        'mylib',
        'abc123',
        'iOS',
        expect.objectContaining({ contentHash: 'ios-hash', integrityVersion: 2 })
      );
      expect(await storeMock.existsAt('/store', 'mylib', 'abc123', 'iOS')).toBe(true);
      expect(
        await storeMock.existsAt(
          '/global-store-must-not-be-used',
          'mylib',
          'abc123',
          'iOS'
        )
      ).toBe(false);
      expect(storeMock.getStorePath).not.toHaveBeenCalled();
    });

    it('should defer a physically usable v1 StoreEntry with no fileCount', async () => {
      const updateStore = vi.fn<RegistryManager['updateStore']>();
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(createStoreEntry()), // 无 fileCount
        updateStore,
      });

      const storeMock = await import('../../src/core/store.js') as {
        captureIntegrity: ReturnType<typeof vi.fn>;
        exists: ReturnType<typeof vi.fn>;
      };
      storeMock.exists.mockResolvedValue(true);

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/store',
        'mylib',
        'abc123',
        ['macOS', 'iOS'],
        'top-level-existing'
      );

      expect(result.valid).toEqual([]);
      expect(result.corrupted).toEqual([]);
      expect(result.repairRequired).toEqual([]);
      expect(result.legacy).toEqual(['macOS', 'iOS']);
      expect(storeMock.captureIntegrity).not.toHaveBeenCalled();
      expect(updateStore).not.toHaveBeenCalled();
    });

    it('should defer a physically usable v1 StoreEntry with no contentHash', async () => {
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(createStoreEntry({ fileCount: 10 })),
      });

      const storeMock = await import('../../src/core/store.js') as {
        exists: ReturnType<typeof vi.fn>;
      };
      storeMock.exists.mockResolvedValue(true);

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/store',
        'mylib',
        'abc123',
        ['macOS'],
        'top-level-existing'
      );

      expect(result.valid).toEqual([]);
      expect(result.corrupted).toEqual([]);
      expect(result.repairRequired).toEqual([]);
      expect(result.legacy).toEqual(['macOS']);
    });

    it('should require repair while retaining legacy status when a v1 directory is empty', async () => {
      const updateStore = vi.fn<RegistryManager['updateStore']>();
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(createStoreEntry()),
        updateStore,
      });

      const storeMock = await import('../../src/core/store.js') as {
        captureIntegrity: ReturnType<typeof vi.fn>;
        exists: ReturnType<typeof vi.fn>;
      };
      storeMock.exists.mockResolvedValue(false);

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/store',
        'mylib',
        'abc123',
        ['macOS'],
        'top-level-existing'
      );

      expect(result.valid).toEqual([]);
      expect(result.corrupted).toEqual([]);
      expect(result.repairRequired).toEqual(['macOS']);
      expect(result.legacy).toEqual(['macOS']);
      expect(storeMock.captureIntegrity).not.toHaveBeenCalled();
      expect(updateStore).not.toHaveBeenCalled();
    });

    it('should fully verify and accept an empty v2 directory', async () => {
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(createStoreEntry({
          size: 0, fileCount: 0, nodeCount: 0, contentHash: 'hash123', integrityVersion: 2,
        })),
      });
      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      storeMock.fullVerify.mockResolvedValue({
        valid: true,
        actual: { size: 0, fileCount: 0, nodeCount: 0, contentHash: 'hash123' },
      });

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/store',
        'mylib',
        'abc123',
        ['macOS'],
        'top-level-existing'
      );

      expect(result.valid).toEqual(['macOS']);
      expect(result.corrupted).toEqual([]);
      expect(result.repairRequired).toEqual([]);
      expect(storeMock.fullVerify).toHaveBeenCalledOnce();
    });

    it('should mark corrupted when quickVerify fails', async () => {
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(createStoreEntry({
          fileCount: 10, nodeCount: 11, contentHash: 'hash123', integrityVersion: 2,
        })),
      });

      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      storeMock.fullVerify.mockResolvedValue({ valid: false, reason: 'fileCount mismatch' });

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/store',
        'mylib',
        'abc123',
        ['macOS'],
        'top-level-existing'
      );

      expect(result.valid).toEqual([]);
      expect(result.corrupted).toEqual(['macOS']);
      expect(result.repairRequired).toEqual([]);
    });

    it('should return valid when quickVerify passes', async () => {
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(createStoreEntry({
          fileCount: 10, nodeCount: 11, contentHash: 'hash123', integrityVersion: 2,
        })),
      });

      const storeMock = await import('../../src/core/store.js') as {
        fullVerify: ReturnType<typeof vi.fn>;
      };
      storeMock.fullVerify.mockResolvedValue({
        valid: true,
        actual: { size: 2048, fileCount: 10, contentHash: 'hash123' },
      });

      const loggerMock = await import('../../src/utils/logger.js') as {
        debug: ReturnType<typeof vi.fn>;
      };

      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/store',
        'mylib',
        'abc123',
        ['macOS', 'iOS'],
        'top-level-existing'
      );

      expect(result.valid).toEqual(['macOS', 'iOS']);
      expect(result.corrupted).toEqual([]);
      expect(result.repairRequired).toEqual([]);
      expect(
        loggerMock.debug.mock.calls.some(([message]) =>
          String(message).includes(
            'registeredSize=1024, registeredFileCount=10, registeredHash=hash123'
          )
        )
      ).toBe(true);
      expect(
        loggerMock.debug.mock.calls.some(([message]) =>
          String(message).includes(
            'actualSize=2048, actualFileCount=10, actualHash=hash123, result=valid, action=keep'
          )
        )
      ).toBe(true);
    });

    it('should handle empty platforms list', async () => {
      const registryMock = createCoreLinkRegistryPort();
      const { verifyExistingPlatforms } = await import('../../src/core/link/scope-executor.js');
      const result = await verifyExistingPlatforms(
        asRegistryManager(registryMock),
        '/store',
        'mylib',
        'abc123',
        [],
        'top-level-existing'
      );

      expect(result.valid).toEqual([]);
      expect(result.corrupted).toEqual([]);
      expect(result.repairRequired).toEqual([]);
    });
  });

  describe('resolveLibraryGeneralState', () => {
    beforeEach(async () => {
      const storeMock = await import('../../src/core/store.js') as {
        exists: ReturnType<typeof vi.fn>;
        isGeneralLib: ReturnType<typeof vi.fn>;
      };
      storeMock.exists.mockReset();
      storeMock.isGeneralLib.mockReset();
    });

    it('should defer stale General library reconciliation to the Store coordinator', async () => {
      const library = createLibraryInfo();
      const syncLibraryFromStores = vi.fn<RegistryManager['syncLibraryFromStores']>();
      const updateLibrary = vi.fn<RegistryManager['updateLibrary']>();
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(createStoreEntry({
          libName: 'libopencv',
          platform: 'wasm',
        })),
        getLibrary: vi.fn().mockReturnValue(library),
        syncLibraryFromStores,
        updateLibrary,
      });

      const storeMock = await import('../../src/core/store.js') as {
        exists: ReturnType<typeof vi.fn>;
      };
      storeMock.exists.mockResolvedValue(true);

      const { resolveLibraryGeneralState } = await import('../../src/core/link/scope-executor.js');
      const result = await resolveLibraryGeneralState(
        asRegistryManager(registryMock),
        '/store',
        { libName: 'libopencv', commit: 'abc123' },
        ['wasm'],
        'top-level-existing'
      );

      expect(result).toBe(false);
      expect(syncLibraryFromStores).not.toHaveBeenCalled();
      expect(updateLibrary).not.toHaveBeenCalled();
    });

    it('should defer stale General reconciliation until a physical platform has a StoreEntry', async () => {
      const syncLibraryFromStores = vi.fn<RegistryManager['syncLibraryFromStores']>();
      const updateLibrary = vi.fn<RegistryManager['updateLibrary']>();
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(undefined),
        getLibrary: vi.fn().mockReturnValue(createLibraryInfo()),
        syncLibraryFromStores,
        updateLibrary,
      });

      const storeMock = await import('../../src/core/store.js') as {
        exists: ReturnType<typeof vi.fn>;
      };
      storeMock.exists.mockResolvedValue(true);

      const logger = await import('../../src/utils/logger.js') as {
        debug: ReturnType<typeof vi.fn>;
      };
      const { resolveLibraryGeneralState } = await import('../../src/core/link/scope-executor.js');
      const result = await resolveLibraryGeneralState(
        asRegistryManager(registryMock),
        '/store',
        { libName: 'libopencv', commit: 'abc123' },
        ['wasm'],
        'top-level-existing'
      );

      expect(result).toBe(false);
      expect(syncLibraryFromStores).not.toHaveBeenCalled();
      expect(updateLibrary).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining(
        'actual=wasm, registered=none, action=wait-for-store-import'
      ));
    });

    it('should not treat platform sparse library as General when only shared content exists', async () => {
      const updateLibrary = vi.fn<RegistryManager['updateLibrary']>();
      const registryMock = createCoreLinkRegistryPort({
        getStore: vi.fn().mockReturnValue(undefined),
        getLibrary: vi.fn().mockReturnValue(createLibraryInfo()),
        updateLibrary,
      });

      const storeMock = await import('../../src/core/store.js') as {
        exists: ReturnType<typeof vi.fn>;
      };
      storeMock.exists.mockResolvedValue(false);
      const fs = await import('fs/promises');
      const fsMock = fs.default as { readdir: ReturnType<typeof vi.fn> };
      fsMock.readdir.mockResolvedValue([]);

      const { resolveLibraryGeneralState } = await import('../../src/core/link/scope-executor.js');
      const result = await resolveLibraryGeneralState(
        asRegistryManager(registryMock),
        '/store',
        { libName: 'libopencv', commit: 'abc123', sparse: { common: ['include'], wasm: ['wasm'] } },
        ['wasm'],
        'top-level-existing'
      );

      expect(result).toBe(false);
      expect(updateLibrary).not.toHaveBeenCalled();
    });
  });

  describe('classifyLinkStatus', () => {
    let linkerMock: { getPathStatus: ReturnType<typeof vi.fn> };
    let fsMock: { lstat: ReturnType<typeof vi.fn> };
    let inspectGeneralMock: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      const linker = await import('../../src/core/linker.js') as typeof linkerMock;
      linkerMock = linker;
      linkerMock.getPathStatus.mockReset();

      const fs = await import('fs/promises');
      fsMock = fs.default as typeof fsMock;
      fsMock.lstat.mockReset();
      const writeProtection = await import('../../src/core/store-write-protection.js');
      inspectGeneralMock = vi.mocked(writeProtection.inspectGeneralProjectDirectory);
      inspectGeneralMock.mockReset();
    });

    // --- General 库测试 ---

    it('should keep a correct General symlink unless --hard is requested', async () => {
      inspectGeneralMock.mockResolvedValue({ state: 'legacy-store-link' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const { createGeneralLayoutPolicy } = await import(
        '../../src/core/link/general-layout-policy.js'
      );
      await expect(
        classifyLinkStatus('/project/3rdParty/eigen', '/store/eigen/abc123', true, [])
      ).resolves.toBe('linked');
      await expect(
        classifyLinkStatus(
          '/project/3rdParty/eigen', '/store/eigen/abc123', true, [],
          createGeneralLayoutPolicy({ soft: ['eigen'] })
        )
      ).resolves.toBe('linked');
      await expect(
        classifyLinkStatus(
          '/project/3rdParty/eigen', '/store/eigen/abc123', true, [],
          createGeneralLayoutPolicy({ hard: ['eigen'] })
        )
      ).resolves.toBe('relink');
    });

    it('should convert a managed General copy only when --soft is requested', async () => {
      inspectGeneralMock.mockResolvedValue({ state: 'managed-copy' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const { createGeneralLayoutPolicy } = await import(
        '../../src/core/link/general-layout-policy.js'
      );
      await expect(
        classifyLinkStatus('/project/3rdParty/eigen', '/store/eigen/abc123', true, [])
      ).resolves.toBe('linked');
      await expect(
        classifyLinkStatus(
          '/project/3rdParty/eigen', '/store/eigen/abc123', true, [],
          createGeneralLayoutPolicy({ soft: ['all'] })
        )
      ).resolves.toBe('relink');
      await expect(
        classifyLinkStatus(
          '/project/3rdParty/eigen', '/store/eigen/abc123', true, [],
          createGeneralLayoutPolicy({ soft: ['all'], hard: ['eigen'] })
        )
      ).resolves.toBe('linked');
    });

    it('should return relink for General lib with broken symlink', async () => {
      inspectGeneralMock.mockResolvedValue({ state: 'foreign-link' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/librocksdb', '/store/librocksdb/abc123', true, []
      );

      expect(result).toBe('relink');
    });

    it('should return relink for General lib with wrong symlink target', async () => {
      inspectGeneralMock.mockResolvedValue({ state: 'foreign-link' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/eigen', '/store/eigen/abc123', true, []
      );

      expect(result).toBe('relink');
    });

    it('should stop for an unmanaged General physical directory', async () => {
      inspectGeneralMock.mockResolvedValue({ state: 'physical-directory' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      await expect(
        classifyLinkStatus('/project/3rdParty/eigen', '/store/eigen/abc123', true, [])
      ).rejects.toThrow('未受管内容');
    });

    it('should return linked for a managed General project copy', async () => {
      inspectGeneralMock.mockResolvedValue({ state: 'managed-copy' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/eigen', '/store/eigen/abc123', true, []
      );

      expect(result).toBe('linked');
    });

    it('should return link_new for General lib that is missing', async () => {
      inspectGeneralMock.mockResolvedValue({ state: 'missing' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/eigen', '/store/eigen/abc123', true, []
      );

      expect(result).toBe('link_new');
    });

    // --- 平台库测试 ---

    it('should return linked when all platform sub-links are correct', async () => {
      linkerMock.getPathStatus.mockResolvedValue('linked');

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/libopencv', '/store/libopencv/abc123', false, ['macOS', 'iOS']
      );

      expect(result).toBe('linked');
      expect(linkerMock.getPathStatus).toHaveBeenCalledTimes(2);
    });

    it('should return relink when platform sub-link is broken', async () => {
      linkerMock.getPathStatus
        .mockResolvedValueOnce('linked')       // macOS ok
        .mockResolvedValueOnce('broken_link'); // iOS broken

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/libopencv', '/store/libopencv/abc123', false, ['macOS', 'iOS']
      );

      expect(result).toBe('relink');
    });

    it('should return relink when platform sub-link points to wrong target', async () => {
      linkerMock.getPathStatus.mockResolvedValue('wrong_link');

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/libopencv', '/store/libopencv/abc123', false, ['macOS']
      );

      expect(result).toBe('relink');
    });

    it('should return replace when local path exists but no platforms checked', async () => {
      // 无已有平台，但本地路径存在
      fsMock.lstat.mockResolvedValue({});

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/libopencv', '/store/libopencv/abc123', false, []
      );

      expect(result).toBe('replace');
    });

    it('should return link_new when local path does not exist and no platforms', async () => {
      fsMock.lstat.mockRejectedValue({ code: 'ENOENT' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/libopencv', '/store/libopencv/abc123', false, []
      );

      expect(result).toBe('link_new');
    });

    // --- 断链回归测试（复现 librocksdb 问题）---

    it('should detect broken General symlink instead of reporting as linked (librocksdb regression)', async () => {
      // 复现场景：librocksdb 是 General 库，symlink 存在但目标已被清理
      // 旧代码只做 readLink + 字符串匹配，会误报 "已链接"
      // 修复后通过 getPathStatus 检测断链
      inspectGeneralMock.mockResolvedValue({ state: 'foreign-link' });

      const { classifyLinkStatus } = await import('../../src/core/link/project-coordinator.js');
      const result = await classifyLinkStatus(
        '/project/3rdParty/libPixCook/dependencies/librocksdb',
        '/store/librocksdb/174b25b12221de748fbb96c6aca6db6584fd482e',
        true,
        []
      );

      // 必须返回 relink，不能返回 linked
      expect(result).toBe('relink');
      expect(result).not.toBe('linked');
    });
  });

  describe('assessDownloadResult', () => {
    it('should treat sparse mapped request as satisfied by actual platform directory', async () => {
      const { assessDownloadResult } = await import('../../src/core/link/scope-executor.js');

      const result = assessDownloadResult(
        ['wasm'],
        { wasm: ['macOS'] },
        {
          tempDir: '/tmp/tanmi-dock-0',
          libDir: '/tmp/tanmi-dock-0/libPixCook',
          allPlatformDirs: ['macOS'],
          platformDirs: ['macOS'],
          sharedFiles: ['README.md'],
          cleanedPlatforms: [],
        }
      );

      expect(result.satisfiedRequested).toEqual(['wasm']);
      expect(result.downloadedRequested).toEqual(['macOS']);
      expect(result.unavailableRequested).toEqual([]);
      expect(result.isPureGeneral).toBe(false);
    });

    it('should not classify as General when only unrequested platforms were downloaded', async () => {
      const { assessDownloadResult } = await import('../../src/core/link/scope-executor.js');

      const result = assessDownloadResult(
        ['android'],
        undefined,
        {
          tempDir: '/tmp/tanmi-dock-1',
          libDir: '/tmp/tanmi-dock-1/librocksdb',
          allPlatformDirs: ['macOS', 'macOS-asan'],
          platformDirs: [],
          sharedFiles: ['README.md'],
          cleanedPlatforms: ['macOS', 'macOS-asan'],
        }
      );

      expect(result.isPureGeneral).toBe(false);
      expect(result.hasAnyPlatformArtifacts).toBe(true);
      expect(result.downloadedRequested).toEqual([]);
      expect(result.unavailableRequested).toEqual(['android']);
    });

    it('should classify as General only when download result has no platform artifacts', async () => {
      const { assessDownloadResult } = await import('../../src/core/link/scope-executor.js');

      const result = assessDownloadResult(
        ['android'],
        undefined,
        {
          tempDir: '/tmp/tanmi-dock-2',
          libDir: '/tmp/tanmi-dock-2/libeigen',
          allPlatformDirs: [],
          platformDirs: [],
          sharedFiles: ['CMakeLists.txt', 'include'],
          cleanedPlatforms: [],
        }
      );

      expect(result.isPureGeneral).toBe(true);
      expect(result.hasAnyPlatformArtifacts).toBe(false);
      expect(result.downloadedRequested).toEqual([]);
      expect(result.unavailableRequested).toEqual(['android']);
    });
  });
});
