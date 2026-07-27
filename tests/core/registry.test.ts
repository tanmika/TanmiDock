import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock fs/promises and config
vi.mock('fs/promises', () => ({
  default: {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    mkdir: vi.fn(),
    access: vi.fn(),
    open: vi.fn(),
    rename: vi.fn(),
    rm: vi.fn(),
    readdir: vi.fn(),
    realpath: vi.fn(),
  },
}));

vi.mock('../../src/core/config.js', () => ({
  ensureConfigDir: vi.fn().mockResolvedValue(undefined),
  getStorePath: vi.fn().mockResolvedValue('/mock/store'),
}));

// Mock lock utility - execute function immediately without actual locking
vi.mock('../../src/utils/lock.js', () => ({
  withFileLock: vi.fn(async (_path: string, fn: () => Promise<unknown>) => fn()),
}));

describe('registry', () => {
  let fsMock: {
    readFile: ReturnType<typeof vi.fn>;
    writeFile: ReturnType<typeof vi.fn>;
    mkdir: ReturnType<typeof vi.fn>;
    access: ReturnType<typeof vi.fn>;
    open: ReturnType<typeof vi.fn>;
    rename: ReturnType<typeof vi.fn>;
    rm: ReturnType<typeof vi.fn>;
    readdir: ReturnType<typeof vi.fn>;
    realpath: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.resetModules();
    const fs = await import('fs/promises');
    fsMock = fs.default as typeof fsMock;
    fsMock.readFile.mockReset();
    fsMock.writeFile.mockReset();
    fsMock.mkdir.mockReset();
    fsMock.access.mockReset();
    fsMock.open.mockReset();
    fsMock.rename.mockReset();
    fsMock.rm.mockReset();
    fsMock.readdir.mockReset();
    fsMock.realpath.mockReset();
    fsMock.rm.mockResolvedValue(undefined);
    fsMock.readdir.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    fsMock.realpath.mockImplementation(async (target: string) => target);
    fsMock.open.mockResolvedValue({
      writeFile: fsMock.writeFile,
      sync: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('RegistryManager', () => {
    it('should be singleton', async () => {
      const { getRegistry } = await import('../../src/core/registry.js');
      const reg1 = getRegistry();
      const reg2 = getRegistry();
      expect(reg1).toBe(reg2);
    });

    it('should load empty registry when file not exists', async () => {
      fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      const raw = registry.getRaw();
      expect(raw.projects).toEqual({});
      expect(raw.libraries).toEqual({});
    });

    it('should load existing registry', async () => {
      const existingRegistry = {
        version: '1.0.0',
        projects: {
          abc123: {
            path: '/test',
            configPath: '/test/codepac-dep.json',
            lastLinked: '2026-01-01',
            platform: 'mac',
            dependencies: [],
          },
        },
        libraries: {},
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(existingRegistry));

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      expect(registry.listProjects()).toHaveLength(1);
    });

    it('should preserve a malformed Registry file and stop loading', async () => {
      fsMock.readFile.mockResolvedValue('{invalid-json');

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();

      await expect(registry.load()).rejects.toThrow('Registry 无法安全加载');
      expect(fsMock.writeFile).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
      expect(registry.isLoaded()).toBe(false);
    });

    it('should preserve Registry data when the file cannot be read', async () => {
      fsMock.readFile.mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();

      await expect(registry.load()).rejects.toThrow('permission denied');
      expect(fsMock.writeFile).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should reject Registry collections with an invalid structure', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({ version: '1.0.0', projects: [], libraries: {}, stores: {} })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();

      await expect(registry.load()).rejects.toThrow('Registry 字段 projects 必须是对象');
      expect(fsMock.writeFile).not.toHaveBeenCalled();
    });

    it('should block Registry loading while a project transaction is pending', async () => {
      const pendingLog = {
        version: 1,
        id: 'pending-project-write',
        startTime: '2026-07-24T00:00:00.000Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/mock/store',
        storeRealRoot: '/mock/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [],
        status: 'pending',
      };
      fsMock.readdir.mockImplementation(async (target: string) => {
        if (target.endsWith('/transactions')) return [`${pendingLog.id}.json`];
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      fsMock.readFile.mockImplementation(async (target: string) => {
        if (target.endsWith(`${pendingLog.id}.json`)) return JSON.stringify(pendingLog);
        return JSON.stringify({ version: '1.0.0', projects: {}, libraries: {}, stores: {} });
      });

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();

      await expect(
        registry.load({
          migrate: false,
          recoverStoreImports: false,
          recoverProjectTransactions: false,
        })
      ).rejects.toThrow('待恢复项目事务');
      expect(fsMock.writeFile).not.toHaveBeenCalled();
      expect(registry.isLoaded()).toBe(false);
    });

    it('should defer migrations during read-only load and apply them on a later normal load', async () => {
      const existingRegistry = {
        version: '1.0.0',
        projects: {
          project1: {
            path: '/test',
            configPath: '3rdparty/codepac-dep.json',
            lastLinked: '2026-01-01',
            platforms: ['macOS'],
            dependencies: [],
          },
        },
        libraries: {
          'mylib:commit1': {
            libName: 'mylib',
            commit: 'commit1',
            branch: 'main',
            url: 'https://example.com/mylib.git',
            platforms: ['macOS'],
            size: 1024,
            referencedBy: ['project1'],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
          },
        },
        stores: {
          'mylib:commit1:macOS': {
            libName: 'mylib',
            commit: 'commit1',
            platform: 'macOS',
            branch: 'main',
            url: 'https://example.com/mylib.git',
            size: 1024,
            usedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
          },
        },
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(existingRegistry));

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load({ migrate: false });

      expect(registry.getLibrary('mylib:commit1')?.referencedBy).toEqual(['project1']);
      expect(registry.getStore('mylib:commit1:macOS')?.usedBy).toEqual([]);
      expect(fsMock.rename).not.toHaveBeenCalled();

      await registry.load();

      expect(registry.getLibrary('mylib:commit1')?.referencedBy).toEqual([]);
      expect(registry.getStore('mylib:commit1:macOS')?.usedBy).toEqual(['project1']);
      expect(fsMock.rename).toHaveBeenCalled();
    });

    it('should save registry', async () => {
      fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      fsMock.writeFile.mockResolvedValue(undefined);

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      await registry.save();

      expect(fsMock.writeFile).toHaveBeenCalled();
      expect(fsMock.rename).toHaveBeenCalledWith(
        expect.stringContaining('.tmp-'),
        expect.stringContaining('registry.json')
      );
    });

    it('keeps disk and memory state unchanged when atomic mutation cannot be saved', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {
            'mylib:commit1:macOS': {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'macOS',
              branch: 'main',
              url: '',
              size: 10,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
        })
      );
      fsMock.rename.mockRejectedValueOnce(new Error('rename failed'));

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load({ migrate: false });

      await expect(
        registry.mutateAtomically((draft) => {
          draft.stores['mylib:commit1:macOS'].size = 20;
        })
      ).rejects.toThrow('rename failed');

      expect(registry.getStore('mylib:commit1:macOS')?.size).toBe(10);
    });

    it('persists imported stores and libraries without saving pending project changes', async () => {
      const diskRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {},
        stores: {},
        manualUnavailablePlatforms: {},
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(diskRegistry));

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load({ migrate: false });
      registry.addProject({
        path: '/pending-project',
        configPath: '3rdparty/codepac-dep.json',
        lastLinked: '2026-01-01',
        platforms: ['macOS'],
        dependencies: [],
      });

      await registry.mergeImportedStoresAtomically(
        [
          {
            libName: 'mylib',
            commit: 'commit1',
            platform: 'macOS',
            branch: 'main',
            url: '',
            size: 10,
            usedBy: [],
            unlinkedAt: 100,
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
          },
        ],
        [
          {
            libName: 'mylib',
            commit: 'commit1',
            branch: 'main',
            url: '',
            platforms: ['macOS'],
            size: 10,
            isGeneral: false,
            referencedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
          },
        ]
      );

      const persistedCall = fsMock.writeFile.mock.calls.at(-1);
      const persisted = JSON.parse(String(persistedCall?.[0]));
      expect(persisted.projects).toEqual({});
      expect(persisted.stores['mylib:commit1:macOS']).toMatchObject({
        usedBy: [],
        unlinkedAt: 100,
      });
      expect(persisted.libraries['mylib:commit1']).toMatchObject({
        platforms: ['macOS'],
        referencedBy: [],
      });
      expect(registry.getProjectByPath('/pending-project')).toBeDefined();
    });

    it('merges imported stores into registry data that predates reference arrays', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {
            'mylib:commit1': {
              libName: 'mylib',
              commit: 'commit1',
              branch: 'main',
              url: '',
              platforms: ['macOS'],
              size: 10,
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          stores: {
            'mylib:commit1:macOS': {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'macOS',
              branch: 'main',
              url: '',
              size: 10,
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load({ migrate: false });

      await expect(
        registry.mergeImportedStoresAtomically(
          [
            {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'macOS',
              branch: 'main',
              url: '',
              size: 12,
              usedBy: [],
              createdAt: '2026-01-02',
              lastAccess: '2026-01-02',
            },
          ],
          [
            {
              libName: 'mylib',
              commit: 'commit1',
              branch: 'main',
              url: '',
              platforms: ['macOS'],
              size: 12,
              isGeneral: false,
              referencedBy: [],
              createdAt: '2026-01-02',
              lastAccess: '2026-01-02',
            },
          ]
        )
      ).resolves.toBeUndefined();

      expect(registry.getStore('mylib:commit1:macOS')?.usedBy).toEqual([]);
      expect(registry.getLibrary('mylib:commit1')?.referencedBy).toEqual([]);
    });

    it('preserves disk Registry and memory state when an import merge sees invalid structure', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load({ migrate: false });
      fsMock.writeFile.mockClear();
      fsMock.readFile.mockResolvedValueOnce(
        JSON.stringify({
          version: '1.0.0',
          projects: [],
          libraries: {},
          stores: {},
        })
      );

      await expect(
        registry.mergeImportedStoresAtomically(
          [
            {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'macOS',
              branch: 'main',
              url: '',
              size: 12,
              usedBy: [],
              createdAt: '2026-01-02',
              lastAccess: '2026-01-02',
            },
          ],
          []
        )
      ).rejects.toThrow('Registry 字段 projects 必须是对象');

      expect(fsMock.writeFile).not.toHaveBeenCalled();
      expect(registry.getStore('mylib:commit1:macOS')).toBeUndefined();
    });

    it('rebuilds library platforms and size from all stores after independent imports', async () => {
      let persisted = JSON.stringify({
        version: '1.0.0',
        projects: {},
        libraries: {},
        stores: {},
        manualUnavailablePlatforms: {},
      });
      fsMock.readFile.mockImplementation(async () => persisted);

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load({ migrate: false });
      const makeEntry = (platform: string, size: number) => ({
        libName: 'mylib',
        commit: 'commit1',
        platform,
        branch: 'main',
        url: '',
        size,
        usedBy: [],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-01',
      });
      const makeLibrary = (platform: string, size: number) => ({
        libName: 'mylib',
        commit: 'commit1',
        branch: 'main',
        url: '',
        platforms: [platform],
        size,
        isGeneral: false,
        referencedBy: [],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-01',
      });

      await registry.mergeImportedStoresAtomically(
        [makeEntry('macOS', 10), makeEntry('_shared', 3)],
        [makeLibrary('macOS', 13)]
      );
      persisted = String(fsMock.writeFile.mock.calls.at(-1)?.[0]);
      await registry.mergeImportedStoresAtomically(
        [makeEntry('iOS', 20), makeEntry('_shared', 3)],
        [makeLibrary('iOS', 23)]
      );

      const library = registry.getLibrary('mylib:commit1');
      expect(library?.platforms).toEqual(['iOS', 'macOS']);
      expect(library?.size).toBe(33);
      const diskRegistry = JSON.parse(String(fsMock.writeFile.mock.calls.at(-1)?.[0]));
      expect(diskRegistry.libraries['mylib:commit1']).toMatchObject({
        platforms: ['iOS', 'macOS'],
        size: 33,
        isGeneral: false,
      });
    });

    describe('hashPath', () => {
      it('should generate consistent hash for same path', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const hash1 = registry.hashPath('/test/path');
        const hash2 = registry.hashPath('/test/path');
        expect(hash1).toBe(hash2);
      });

      it('should generate different hash for different paths', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const hash1 = registry.hashPath('/path/a');
        const hash2 = registry.hashPath('/path/b');
        expect(hash1).not.toBe(hash2);
      });

      it('should return 12-char hash', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const hash = registry.hashPath('/any/path');
        expect(hash).toHaveLength(12);
      });
    });

    describe('getLibraryKey', () => {
      it('should combine libName and commit', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const key = registry.getLibraryKey('mylib', 'abc123');
        expect(key).toBe('mylib:abc123');
      });
    });

    describe('project operations', () => {
      it('should add and get project', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const project = {
          path: '/test/project',
          configPath: '/test/project/codepac-dep.json',
          lastLinked: '2026-01-05',
          platform: 'mac' as const,
          dependencies: [],
        };
        registry.addProject(project);

        const hash = registry.hashPath('/test/project');
        const retrieved = registry.getProject(hash);
        expect(retrieved).toEqual(project);
      });

      it('should get project by path', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const project = {
          path: '/test/project',
          configPath: '/test/project/codepac-dep.json',
          lastLinked: '2026-01-05',
          platform: 'mac' as const,
          dependencies: [],
        };
        registry.addProject(project);

        const retrieved = registry.getProjectByPath('/test/project');
        expect(retrieved).toEqual(project);
      });

      it('should update project', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const project = {
          path: '/test/project',
          configPath: '/test/project/codepac-dep.json',
          lastLinked: '2026-01-05',
          platform: 'mac' as const,
          dependencies: [],
        };
        registry.addProject(project);

        const hash = registry.hashPath('/test/project');
        registry.updateProject(hash, { lastLinked: '2026-01-06' });

        const updated = registry.getProject(hash);
        expect(updated?.lastLinked).toBe('2026-01-06');
      });

      it('should list all projects', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addProject({
          path: '/test/project1',
          configPath: '/test/project1/codepac-dep.json',
          lastLinked: '2026-01-05',
          platform: 'mac',
          dependencies: [],
        });
        registry.addProject({
          path: '/test/project2',
          configPath: '/test/project2/codepac-dep.json',
          lastLinked: '2026-01-05',
          platform: 'mac',
          dependencies: [],
        });

        const projects = registry.listProjects();
        expect(projects).toHaveLength(2);
      });
    });

    describe('library operations', () => {
      it('should add and get library', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const library = {
          libName: 'mylib',
          commit: 'abc123',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          platforms: ['mac'],
          size: 1000,
          referencedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        };
        registry.addLibrary(library);

        const key = registry.getLibraryKey('mylib', 'abc123');
        const retrieved = registry.getLibrary(key);
        expect(retrieved).toEqual(library);
      });

      it('should update library', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addLibrary({
          libName: 'mylib',
          commit: 'abc123',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          platforms: ['mac'],
          size: 1000,
          referencedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const key = registry.getLibraryKey('mylib', 'abc123');
        registry.updateLibrary(key, { size: 2000 });

        const updated = registry.getLibrary(key);
        expect(updated?.size).toBe(2000);
      });

      it('should remove library', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addLibrary({
          libName: 'mylib',
          commit: 'abc123',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          platforms: ['mac'],
          size: 1000,
          referencedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const key = registry.getLibraryKey('mylib', 'abc123');
        registry.removeLibrary(key);

        expect(registry.getLibrary(key)).toBeUndefined();
      });

      it('should list all libraries', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addLibrary({
          libName: 'lib1',
          commit: 'abc',
          branch: 'main',
          url: 'https://github.com/test/lib1.git',
          platforms: ['mac'],
          size: 1000,
          referencedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });
        registry.addLibrary({
          libName: 'lib2',
          commit: 'def',
          branch: 'main',
          url: 'https://github.com/test/lib2.git',
          platforms: ['mac'],
          size: 2000,
          referencedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const libs = registry.listLibraries();
        expect(libs).toHaveLength(2);
      });
    });

    describe('reference operations', () => {
      it('should add reference to StoreEntry', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const storeKey = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.addStoreReference(storeKey, 'project-hash-1');

        const store = registry.getStore(storeKey);
        expect(store?.usedBy).toContain('project-hash-1');
        // 添加引用后应该清除 unlinkedAt
        expect(store?.unlinkedAt).toBeUndefined();
      });

      it('should not add duplicate reference to StoreEntry', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const storeKey = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.addStoreReference(storeKey, 'project-hash-1');
        registry.addStoreReference(storeKey, 'project-hash-1');

        const store = registry.getStore(storeKey);
        expect(store?.usedBy).toHaveLength(1);
      });

      it('should remove reference from StoreEntry and set unlinkedAt', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: ['project-hash-1'],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const storeKey = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.removeStoreReference(storeKey, 'project-hash-1');

        const store = registry.getStore(storeKey);
        expect(store?.usedBy).toHaveLength(0);
        // 移除引用后应该设置 unlinkedAt
        expect(store?.unlinkedAt).toBeDefined();
      });

      it('should get unreferenced libraries', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addLibrary({
          libName: 'referenced',
          commit: 'abc',
          branch: 'main',
          url: 'https://github.com/test/referenced.git',
          platforms: ['mac'],
          size: 1000,
          referencedBy: ['project-1'],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });
        registry.addLibrary({
          libName: 'unreferenced',
          commit: 'def',
          branch: 'main',
          url: 'https://github.com/test/unreferenced.git',
          platforms: ['mac'],
          size: 2000,
          referencedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const unreferenced = registry.getUnreferencedLibraries();
        expect(unreferenced).toHaveLength(1);
        expect(unreferenced[0].libName).toBe('unreferenced');
      });
    });

    describe('removeProject', () => {
      it('should remove project and its StoreEntry references', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        // Add library
        registry.addLibrary({
          libName: 'mylib',
          commit: 'abc123',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          platforms: ['macOS'],
          size: 1000,
          referencedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        // Add StoreEntry (new API)
        const storeKey = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        // Add project with dependency (including platform as required by new flow)
        const project = {
          path: '/test/project',
          configPath: '/test/project/codepac-dep.json',
          lastLinked: '2026-01-05',
          platform: 'mac' as const,
          dependencies: [
            {
              libName: 'mylib',
              commit: 'abc123',
              platform: 'macOS',
              linkedPath: '/test/project/3rdparty/mylib',
            },
          ],
        };
        registry.addProject(project);

        // Add StoreEntry reference (new API)
        const projectHash = registry.hashPath('/test/project');
        registry.addStoreReference(storeKey, projectHash);

        // Verify reference was added
        expect(registry.getStore(storeKey)?.usedBy).toContain(projectHash);

        // Remove project
        registry.removeProject(projectHash);

        // Verify project removed
        expect(registry.getProject(projectHash)).toBeUndefined();
        // Verify StoreEntry reference removed (new behavior)
        expect(registry.getStore(storeKey)?.usedBy).not.toContain(projectHash);
      });
    });

    // ========== Store 操作测试 (新版，按平台) ==========

    describe('getStoreKey', () => {
      it('should combine libName, commit and platform', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        expect(key).toBe('mylib:abc123:macOS');
      });
    });

    describe('store operations', () => {
      it('should add and get store entry', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const entry = {
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        };
        registry.addStore(entry);

        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        const retrieved = registry.getStore(key);
        expect(retrieved).toEqual(entry);
      });

      it('should update store entry', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.updateStore(key, { size: 2000 });

        const updated = registry.getStore(key);
        expect(updated?.size).toBe(2000);
      });

      it('should remove store entry', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.removeStore(key);

        expect(registry.getStore(key)).toBeUndefined();
      });

      it('should list all store entries', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'lib1',
          commit: 'abc',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/lib1.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });
        registry.addStore({
          libName: 'lib1',
          commit: 'abc',
          platform: 'iOS',
          branch: 'main',
          url: 'https://github.com/test/lib1.git',
          size: 2000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const stores = registry.listStores();
        expect(stores).toHaveLength(2);
      });

      it('should get library platforms from store entries', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        // 添加多个平台的 StoreEntry
        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });
        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'Win',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 2000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });
        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'android',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1500,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });
        // 不同 commit 的平台不应该被包含
        registry.addStore({
          libName: 'mylib',
          commit: 'def456',
          platform: 'iOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1200,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const platforms = registry.getLibraryPlatforms('mylib', 'abc123');
        expect(platforms).toHaveLength(3);
        expect(platforms).toContain('macOS');
        expect(platforms).toContain('Win');
        expect(platforms).toContain('android');
        expect(platforms).not.toContain('iOS'); // 不同 commit
      });

      it('should return empty array for non-existent library', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const platforms = registry.getLibraryPlatforms('nonexistent', 'abc123');
        expect(platforms).toHaveLength(0);
      });

      it('should get unreferenced store entries', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'referenced',
          commit: 'abc',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/referenced.git',
          size: 1000,
          usedBy: ['project-1'],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });
        registry.addStore({
          libName: 'unreferenced',
          commit: 'def',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/unreferenced.git',
          size: 2000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const unreferenced = registry.getUnreferencedStores();
        expect(unreferenced).toHaveLength(1);
        expect(unreferenced[0].libName).toBe('unreferenced');
      });
    });

    describe('store reference operations', () => {
      it('should add reference and clear unlinkedAt', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          unlinkedAt: Date.now() - 86400000,
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.addStoreReference(key, 'project-hash-1');

        const entry = registry.getStore(key);
        expect(entry?.usedBy).toContain('project-hash-1');
        expect(entry?.unlinkedAt).toBeUndefined();
      });

      it('should not add duplicate reference', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.addStoreReference(key, 'project-hash-1');
        registry.addStoreReference(key, 'project-hash-1');

        const entry = registry.getStore(key);
        expect(entry?.usedBy).toHaveLength(1);
      });

      it('should remove reference and set unlinkedAt when empty', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: ['project-hash-1'],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.removeStoreReference(key, 'project-hash-1');

        const entry = registry.getStore(key);
        expect(entry?.usedBy).toHaveLength(0);
        expect(entry?.unlinkedAt).toBeDefined();
        expect(typeof entry?.unlinkedAt).toBe('number');
      });

      it('should not overwrite existing unlinkedAt', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const existingUnlinkedAt = Date.now() - 86400000;
        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [],
          unlinkedAt: existingUnlinkedAt,
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        registry.removeStoreReference(key, 'non-existent-project');

        const entry = registry.getStore(key);
        expect(entry?.unlinkedAt).toBe(existingUnlinkedAt);
      });

      it('replaces every project Store reference from one complete desired set', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();
        const projectHash = 'project-hash-replace';
        for (const platform of ['macOS', 'iOS', 'wasm']) {
          registry.addStore({
            libName: 'mylib',
            commit: 'abc123',
            platform,
            branch: 'main',
            url: 'https://github.com/test/mylib.git',
            size: 1000,
            usedBy: platform === 'macOS' || platform === 'iOS' ? [projectHash] : [],
            createdAt: '2026-01-05',
            lastAccess: '2026-01-05',
          });
        }
        const wasmKey = registry.getStoreKey('mylib', 'abc123', 'wasm');

        const result = registry.replaceProjectReferences(projectHash, [wasmKey]);

        expect(result.added).toEqual([wasmKey]);
        expect(result.removed).toEqual([
          registry.getStoreKey('mylib', 'abc123', 'macOS'),
          registry.getStoreKey('mylib', 'abc123', 'iOS'),
        ]);
        expect(registry.getProjectStoreKeys(projectHash)).toEqual([wasmKey]);
      });

      it('does not change references when a desired Store entry is missing', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();
        const projectHash = 'project-hash-missing';
        registry.addStore({
          libName: 'mylib',
          commit: 'abc123',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          size: 1000,
          usedBy: [projectHash],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        expect(() =>
          registry.replaceProjectReferences(projectHash, ['mylib:abc123:wasm'])
        ).toThrow('项目引用对应的 Store 条目不存在');
        expect(registry.getProjectStoreKeys(projectHash)).toEqual(['mylib:abc123:macOS']);
      });

      it('should remove references from all platforms when unlink (multi-platform scenario)', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();

        const platforms = ['macOS', 'iOS', 'android'];
        const projectHash = 'project-hash-multi';

        // 创建多个平台的 StoreEntry，模拟 link -p mac ios android
        for (const platform of platforms) {
          registry.addStore({
            libName: 'mylib',
            commit: 'abc123',
            platform,
            branch: 'main',
            url: 'https://github.com/test/mylib.git',
            size: 1000,
            usedBy: [projectHash],
            createdAt: '2026-01-05',
            lastAccess: '2026-01-05',
          });
        }

        // 验证所有平台都有引用
        for (const platform of platforms) {
          const key = registry.getStoreKey('mylib', 'abc123', platform);
          const entry = registry.getStore(key);
          expect(entry?.usedBy).toContain(projectHash);
        }

        // 模拟 unlink 行为：遍历所有平台移除引用
        for (const platform of platforms) {
          const key = registry.getStoreKey('mylib', 'abc123', platform);
          registry.removeStoreReference(key, projectHash);
        }

        // 验证所有平台的引用都被移除，且设置了 unlinkedAt
        for (const platform of platforms) {
          const key = registry.getStoreKey('mylib', 'abc123', platform);
          const entry = registry.getStore(key);
          expect(entry?.usedBy).toHaveLength(0);
          expect(entry?.unlinkedAt).toBeDefined();
        }
      });
    });

    describe('stale project and reference cleanup', () => {
      async function createReferencedProject() {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();
        const projectPath = '/Volumes/offline/project-a';
        const projectHash = registry.hashPath(projectPath);
        registry.addProject({
          path: projectPath,
          configPath: 'codepac-dep.json',
          lastLinked: '2026-07-24',
          platforms: ['wasm'],
          dependencies: [
            {
              libName: 'libA',
              commit: 'commit-a',
              platform: 'wasm',
              linkedPath: '3rdparty/libA',
            },
          ],
        });
        registry.addStore({
          libName: 'libA',
          commit: 'commit-a',
          platform: 'wasm',
          branch: 'main',
          url: 'https://example.com/libA.git',
          size: 1024,
          usedBy: [projectHash],
          createdAt: '2026-07-24',
          lastAccess: '2026-07-24',
        });
        return { registry, projectHash, projectPath };
      }

      it('removes a project only when its directory is explicitly missing', async () => {
        const { registry, projectHash } = await createReferencedProject();
        fsMock.access.mockRejectedValueOnce(
          Object.assign(new Error('directory not found'), { code: 'ENOENT' })
        );

        await expect(registry.cleanStaleProjects()).resolves.toEqual([projectHash]);

        expect(registry.getProject(projectHash)).toBeUndefined();
      });

      it('preserves a project when its directory cannot be accessed', async () => {
        const { registry, projectHash, projectPath } = await createReferencedProject();
        const logger = await import('../../src/utils/logger.js');
        const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        fsMock.access.mockRejectedValueOnce(
          Object.assign(new Error('permission denied'), { code: 'EACCES' })
        );

        await expect(registry.cleanStaleProjects()).resolves.toEqual([]);

        expect(registry.getProject(projectHash)).toBeDefined();
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining(
            `project=${projectHash}, path=${projectPath}, code=EACCES, message=permission denied`
          )
        );
      });

      it('preserves Store references when the project directory is temporarily unavailable', async () => {
        const { registry, projectHash } = await createReferencedProject();
        fsMock.access.mockRejectedValueOnce(
          Object.assign(new Error('volume is offline'), { code: 'EIO' })
        );

        await expect(registry.cleanStaleReferences()).resolves.toBe(0);

        const entry = registry.getStore('libA:commit-a:wasm');
        expect(entry?.usedBy).toEqual([projectHash]);
        expect(entry?.unlinkedAt).toBeUndefined();
      });

      it('removes Store references when a project path component is not a directory', async () => {
        const { registry } = await createReferencedProject();
        fsMock.access.mockRejectedValueOnce(
          Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
        );

        await expect(registry.cleanStaleReferences()).resolves.toBe(1);

        const entry = registry.getStore('libA:commit-a:wasm');
        expect(entry?.usedBy).toEqual([]);
        expect(entry?.unlinkedAt).toEqual(expect.any(Number));
      });
    });
  });
});
