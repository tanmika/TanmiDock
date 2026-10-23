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
    stat: vi.fn(),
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
    stat: ReturnType<typeof vi.fn>;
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
    fsMock.stat.mockReset();
    fsMock.rm.mockResolvedValue(undefined);
    fsMock.readdir.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    fsMock.stat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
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

    it('提交读取状态后诊断日志异常不改变 Registry 读取结果', async () => {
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
      const logger = await import('../../src/utils/logger.js');
      vi.spyOn(logger, 'debug').mockImplementation((message) => {
        if (message.includes('Registry 读取完成')) throw new Error('read result logger failed');
      });
      const fallback = vi.spyOn(console, 'error').mockImplementation(() => {});

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();

      await expect(registry.load()).resolves.toBeUndefined();
      expect(registry.getStore('mylib:commit1:macOS')).toBeDefined();
      expect(fallback).toHaveBeenCalledWith(
        expect.stringContaining('context=registry-read-complete:load')
      );
    });

    it('keeps project and Store inputs isolated from caller mutations', async () => {
      fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      const project = {
        path: '/test/project',
        configPath: '/test/project/codepac-dep.json',
        lastLinked: '2026-01-01',
        platforms: ['macOS'],
        dependencies: [],
      };
      const store = {
        libName: 'mylib',
        commit: 'commit1',
        platform: 'macOS',
        branch: 'main',
        url: '',
        size: 10,
        integrityVersion: 2,
        usedBy: [] as string[],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-01',
      };

      registry.addProject(project);
      registry.addStore(store);
      project.platforms.push('iOS');
      store.usedBy.push('external-project');
      store.integrityVersion = 99;

      expect(registry.getProject(registry.hashPath(project.path))?.platforms).toEqual(['macOS']);
      expect(registry.getStore('mylib:commit1:macOS')).toMatchObject({
        integrityVersion: 2,
        usedBy: [],
      });
    });

    it('returns isolated snapshots from Registry read APIs', async () => {
      fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      registry.addProject({
        path: '/test/project',
        configPath: 'codepac-dep.json',
        lastLinked: '2026-01-01',
        platforms: ['macOS'],
        dependencies: [],
      });
      registry.addStore({
        libName: 'mylib',
        commit: 'commit1',
        platform: 'macOS',
        branch: 'main',
        url: '',
        size: 10,
        integrityVersion: 2,
        usedBy: [],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-01',
      });

      registry.getProject(registry.hashPath('/test/project'))!.platforms.push('iOS');
      registry.listProjects()[0].dependencies.push({
        libName: 'other',
        commit: 'other',
        platform: 'iOS',
        linkedPath: '3rdparty/other',
      });
      registry.getStore('mylib:commit1:macOS')!.integrityVersion = 99;
      registry.listStores()[0].usedBy.push('external-project');
      registry.getLibrary('mylib:commit1')!.platforms.push('iOS');
      registry.listLibraries()[0].size = 999;

      expect(registry.getProject(registry.hashPath('/test/project'))).toMatchObject({
        platforms: ['macOS'],
        dependencies: [],
      });
      expect(registry.getStore('mylib:commit1:macOS')).toMatchObject({
        integrityVersion: 2,
        usedBy: [],
      });
      expect(registry.getLibrary('mylib:commit1')).toMatchObject({
        platforms: ['macOS'],
        size: 10,
      });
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

    it('keeps the previous in-memory snapshot when reload fails', async () => {
      fsMock.readFile.mockResolvedValueOnce(
        JSON.stringify({
          version: '1.0.0',
          projects: {
            project1: {
              path: '/test',
              configPath: 'codepac-dep.json',
              lastLinked: '2026-01-01',
              platforms: ['macOS'],
              dependencies: [],
            },
          },
          libraries: {},
          stores: {},
        })
      );
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      const before = registry.getRaw();
      fsMock.readFile.mockResolvedValueOnce('{invalid-json');

      await expect(registry.reload()).rejects.toThrow('Registry 无法安全加载');

      expect(registry.getRaw()).toEqual(before);
      expect(registry.isLoaded()).toBe(true);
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

    it('loads Registry without inspecting pending project transactions', async () => {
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

      await registry.load();

      expect(fsMock.readdir).not.toHaveBeenCalled();
      expect(fsMock.writeFile).not.toHaveBeenCalled();
      expect(registry.isLoaded()).toBe(true);
    });

    it('keeps legacy data unchanged across repeated pure loads', async () => {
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
      await registry.load();

      expect(registry.getLibrary('mylib:commit1')?.referencedBy).toEqual(['project1']);
      expect(registry.getStore('mylib:commit1:macOS')?.usedBy).toEqual([]);
      expect(fsMock.rename).not.toHaveBeenCalled();

      await registry.load();

      expect(registry.getLibrary('mylib:commit1')?.referencedBy).toEqual(['project1']);
      expect(registry.getStore('mylib:commit1:macOS')?.usedBy).toEqual([]);
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should preserve legacy references when the commit contains an unknown integrity version', async () => {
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
            platforms: ['macOS', 'iOS'],
            size: 2048,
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
          'mylib:commit1:iOS': {
            libName: 'mylib',
            commit: 'commit1',
            platform: 'iOS',
            branch: 'main',
            url: 'https://example.com/mylib.git',
            size: 1024,
            usedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
            integrityVersion: 99,
          },
        },
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(existingRegistry));

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      expect(registry.getLibrary('mylib:commit1')?.referencedBy).toEqual(['project1']);
      expect(registry.getStore('mylib:commit1:macOS')?.usedBy).toEqual([]);
      expect(registry.getStore('mylib:commit1:iOS')?.usedBy).toEqual([]);
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should not register an existing shared directory for an unknown integrity version', async () => {
      const sharedPath = '/mock/store/mylib/commit1/_shared';
      const existingRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {},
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
            integrityVersion: 99,
          },
        },
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(existingRegistry));
      fsMock.stat.mockImplementation(async (target: string) => ({
        isDirectory: () => target === sharedPath,
        size: 4,
      }));
      fsMock.readdir.mockImplementation(
        async (target: string, options?: { withFileTypes?: boolean }) => {
          if (target !== sharedPath) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          if (options?.withFileTypes) {
            return [{ name: 'payload.bin', isDirectory: () => false, isFile: () => true }];
          }
          return ['payload.bin'];
        }
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      expect(registry.getStore('mylib:commit1:_shared')).toBeUndefined();
      expect(fsMock.stat).not.toHaveBeenCalledWith(sharedPath);
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('does not inspect or register an existing shared directory during load', async () => {
      const sharedPath = '/mock/store/mylib/commit1/_shared';
      const payloadPath = `${sharedPath}/payload.bin`;
      const existingRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {
          'mylib:commit1': {
            libName: 'mylib',
            commit: 'commit1',
            branch: 'main',
            url: 'https://example.com/mylib.git',
            platforms: ['macOS'],
            size: 1024,
            isGeneral: false,
            referencedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-02-01',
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
            lastAccess: '2026-02-01',
          },
        },
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(existingRegistry));
      fsMock.stat.mockImplementation(async (target: string) => {
        if (target === sharedPath) {
          return { isDirectory: () => true, size: 0 };
        }
        if (target === payloadPath) {
          return { isDirectory: () => false, size: 256 };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      fsMock.readdir.mockImplementation(
        async (target: string, options?: { withFileTypes?: boolean }) => {
          if (target !== sharedPath) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          if (options?.withFileTypes) {
            return [{ name: 'payload.bin', isDirectory: () => false, isFile: () => true }];
          }
          return ['payload.bin'];
        }
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      expect(registry.getStore('mylib:commit1:_shared')).toBeUndefined();
      expect(registry.getLibrary('mylib:commit1')).toMatchObject({
        platforms: ['macOS'],
        size: 1024,
        isGeneral: false,
        createdAt: '2026-01-01',
        lastAccess: '2026-02-01',
      });
      expect(fsMock.stat).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('does not inspect shared directories during pure load', async () => {
      const sharedPath = '/mock/store/mylib/commit1/_shared';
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
              size: 1024,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
        })
      );
      fsMock.stat.mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );
      const logger = await import('../../src/utils/logger.js');
      const errorSpy = vi.spyOn(logger, 'error');

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();

      await registry.load();

      expect(errorSpy).not.toHaveBeenCalled();
      expect(fsMock.stat).not.toHaveBeenCalledWith(sharedPath);
      expect(fsMock.rename).not.toHaveBeenCalled();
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
      await registry.load();

      await expect(
        registry.mutateAtomically((draft) => {
          draft.stores['mylib:commit1:macOS'].size = 20;
        })
      ).rejects.toThrow('rename failed');

      expect(registry.getStore('mylib:commit1:macOS')?.size).toBe(10);
    });

    it('keeps disk and memory state unchanged when an async atomic mutator fails', async () => {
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
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      await expect(
        registry.mutateAtomically(async (draft) => {
          draft.stores['mylib:commit1:macOS'].size = 20;
          await Promise.resolve();
          throw new Error('async mutator failed');
        })
      ).rejects.toThrow('async mutator failed');

      expect(registry.getStore('mylib:commit1:macOS')?.size).toBe(10);
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('persists existing in-memory changes when the atomic mutator adds no further changes', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({ version: '1.0.0', projects: {}, libraries: {}, stores: {} })
      );
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      registry.addProject({
        path: '/test/project',
        configPath: '/test/project/codepac-dep.json',
        lastLinked: '2026-01-01',
        platforms: ['macOS'],
        dependencies: [],
      });

      await registry.mutateAtomically(() => {});

      expect(fsMock.rename).toHaveBeenCalled();
      expect(registry.getProjectByPath('/test/project')).toBeDefined();
    });

    it('protects an unknown-version commit across every ordinary Registry mutation API', async () => {
      const unknownRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {
          'futurelib:futurecommit': {
            libName: 'futurelib',
            commit: 'futurecommit',
            branch: 'future',
            url: '',
            platforms: ['macOS'],
            size: 1000,
            isGeneral: false,
            referencedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
          },
        },
        stores: {
          'futurelib:futurecommit:macOS': {
            libName: 'futurelib',
            commit: 'futurecommit',
            platform: 'macOS',
            branch: 'future',
            url: '',
            size: 1000,
            integrityVersion: 99,
            usedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
          },
        },
        manualUnavailablePlatforms: {},
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(unknownRegistry));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      const unknownStoreKey = 'futurelib:futurecommit:macOS';
      const unknownLibraryKey = 'futurelib:futurecommit';
      const newPlatform = {
        ...unknownRegistry.stores[unknownStoreKey],
        platform: 'iOS',
        integrityVersion: 2,
      };

      expect(() => registry.addStore(newPlatform)).toThrow('整个库版本已保留');
      expect(() => registry.updateStore(unknownStoreKey, { size: 2000 })).toThrow(
        '整个库版本已保留'
      );
      expect(() => registry.removeStore(unknownStoreKey)).toThrow('整个库版本已保留');
      expect(() => registry.addStoreReference(unknownStoreKey, 'project-a')).toThrow(
        '整个库版本已保留'
      );
      expect(() => registry.removeStoreReference(unknownStoreKey, 'project-a')).toThrow(
        '整个库版本已保留'
      );
      expect(() => registry.updateLibrary(unknownLibraryKey, { lastAccess: '2026-02-01' })).toThrow(
        '整个库版本已保留'
      );
      expect(() => registry.removeLibrary(unknownLibraryKey)).toThrow('整个库版本已保留');
      await expect(
        registry.mutateAtomically((draft) => {
          draft.stores[unknownStoreKey].size = 2000;
        })
      ).rejects.toThrow('整个库版本已保留');
      await expect(registry.mergeImportedStoresAtomically([newPlatform], [])).rejects.toThrow(
        '整个库版本已保留'
      );
      expect(registry.getRaw()).toEqual(unknownRegistry);
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('allows explicit reset authorization to remove an unknown-version commit', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {
            'futurelib:futurecommit': {
              libName: 'futurelib',
              commit: 'futurecommit',
              branch: 'future',
              url: '',
              platforms: ['macOS'],
              size: 1000,
              isGeneral: false,
              referencedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          stores: {
            'futurelib:futurecommit:macOS': {
              libName: 'futurelib',
              commit: 'futurecommit',
              platform: 'macOS',
              branch: 'future',
              url: '',
              size: 1000,
              integrityVersion: 99,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          manualUnavailablePlatforms: {},
        })
      );
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      registry.removeStore('futurelib:futurecommit:macOS', {
        reason: 'reset',
        allowUnknownIntegrityVersion: true,
      });

      expect(registry.getStore('futurelib:futurecommit:macOS')).toBeUndefined();
      expect(registry.getLibrary('futurelib:futurecommit')).toBeUndefined();
    });

    it('stops saving when the locked disk Registry gains an unknown-version commit', async () => {
      const initialRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {},
        stores: {},
        manualUnavailablePlatforms: {},
      };
      const futureDiskRegistry = {
        ...initialRegistry,
        libraries: {
          'futurelib:futurecommit': {
            libName: 'futurelib',
            commit: 'futurecommit',
            branch: 'future',
            url: '',
            platforms: ['macOS'],
            size: 1000,
            isGeneral: false,
            referencedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
          },
        },
        stores: {
          'futurelib:futurecommit:macOS': {
            libName: 'futurelib',
            commit: 'futurecommit',
            platform: 'macOS',
            branch: 'future',
            url: '',
            size: 1000,
            integrityVersion: 99,
            usedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-01',
          },
        },
      };
      fsMock.readFile
        .mockResolvedValueOnce(JSON.stringify(initialRegistry))
        .mockResolvedValueOnce(JSON.stringify(futureDiskRegistry));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      registry.addProject({
        path: '/pending-project',
        configPath: 'codepac-dep.json',
        lastLinked: '2026-01-01',
        dependencies: [],
      });

      await expect(registry.save()).rejects.toThrow(
        '磁盘 Registry 中的未知完整性版本在操作期间发生变化'
      );
      expect(fsMock.rename).not.toHaveBeenCalled();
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
      await registry.load();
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
            lastAccess: '2026-01-02',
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
        lastAccess: '2026-01-02',
      });
      expect(registry.getProjectByPath('/pending-project')).toBeDefined();
    });

    it('布局转换读取磁盘快照而不是本次扫描更新后的内存登记', async () => {
      const persistedEntry = {
        libName: 'glew',
        commit: 'commit1',
        platform: 'macOS',
        branch: 'main',
        url: '',
        size: 10,
        usedBy: [],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-01',
      };
      const persistedLibrary = {
        libName: 'glew',
        commit: 'commit1',
        branch: 'main',
        url: '',
        platforms: ['macOS'],
        size: 10,
        referencedBy: [],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-01',
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify({
        version: '1.0.0',
        projects: {},
        libraries: { 'glew:commit1': persistedLibrary },
        stores: { 'glew:commit1:macOS': persistedEntry },
        manualUnavailablePlatforms: {},
      }));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      registry.updateStore('glew:commit1:macOS', { lastAccess: '2026-08-03' });

      expect(registry.getStore('glew:commit1:macOS')?.lastAccess).toBe('2026-08-03');
      expect(registry.getPersistedLibraryStores('glew', 'commit1')).toEqual([persistedEntry]);
      expect(registry.getPersistedLibrary('glew', 'commit1')).toEqual(persistedLibrary);
      expect(registry.snapshotPersistedState().stores['glew:commit1:macOS'])
        .toEqual(persistedEntry);
    });

    it('原子保存平台到 General 的 Store 身份和完整项目引用迁移', async () => {
      const crypto = await import('crypto');
      const projectHash = crypto.createHash('md5').update('/project-a').digest('hex').slice(0, 12);
      const oldEntry = {
        libName: 'glew',
        commit: 'commit1',
        platform: 'macOS',
        branch: 'main',
        url: '',
        size: 10,
        usedBy: [projectHash],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-01',
      };
      const diskRegistry = {
        version: '1.0.0',
        projects: {
          [projectHash]: {
            path: '/project-a',
            configPath: '/project-a/codepac-dep.json',
            lastLinked: '2026-01-01',
            platforms: ['macOS'],
            dependencies: [
              {
                libName: 'glew',
                commit: 'commit1',
                platform: 'macOS',
                linkedPath: '3rdparty/glew',
              },
            ],
          },
        },
        libraries: {
          'glew:commit1': {
            libName: 'glew',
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
        },
        stores: { 'glew:commit1:macOS': oldEntry },
        manualUnavailablePlatforms: {},
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(diskRegistry));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      registry.updateProject(projectHash, {
        dependencies: [
          {
            libName: 'glew',
            commit: 'commit1',
            platform: 'general',
            linkedPath: '3rdparty/glew',
          },
        ],
      });
      const newEntry = {
        ...oldEntry,
        platform: 'general',
        size: 20,
        fileCount: 2,
        nodeCount: 2,
        contentHash: 'a'.repeat(64),
        integrityVersion: 2,
        usedBy: [projectHash],
      };

      const library = await registry.convertStoreLayoutToGeneralAtomically(
        newEntry,
        [oldEntry],
        [projectHash]
      );

      expect(library).toMatchObject({ platforms: ['general'], isGeneral: true, size: 20 });
      expect(registry.getStore('glew:commit1:macOS')).toBeUndefined();
      expect(registry.getStore('glew:commit1:general')).toMatchObject({ usedBy: [projectHash] });
      const persistedCall = fsMock.writeFile.mock.calls.at(-1);
      const persisted = JSON.parse(String(persistedCall?.[0]));
      expect(persisted.projects[projectHash].dependencies).toEqual([
        expect.objectContaining({ libName: 'glew', platform: 'general' }),
      ]);
      expect(persisted.stores['glew:commit1:macOS']).toBeUndefined();
      expect(persisted.stores['glew:commit1:general']).toMatchObject({ usedBy: [projectHash] });
    });

    it('原子保存 General 到具体平台并按项目实际平台分配引用', async () => {
      const crypto = await import('crypto');
      const projectHash = crypto.createHash('md5').update('/project-a').digest('hex').slice(0, 12);
      const oldGeneralEntry = {
        libName: 'glew',
        commit: 'commit1',
        platform: 'general',
        branch: 'main',
        url: '',
        size: 30,
        fileCount: 3,
        nodeCount: 3,
        contentHash: 'a'.repeat(64),
        integrityVersion: 2 as const,
        usedBy: [projectHash],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-01',
      };
      const diskRegistry = {
        version: '1.0.0',
        projects: {
          [projectHash]: {
            path: '/project-a',
            configPath: '/project-a/codepac-dep.json',
            lastLinked: '2026-01-01',
            platforms: ['macOS'],
            dependencies: [{
              libName: 'glew', commit: 'commit1', platform: 'general', linkedPath: '3rdparty/glew',
            }],
          },
        },
        libraries: {
          'glew:commit1': {
            libName: 'glew', commit: 'commit1', branch: 'main', url: '',
            platforms: ['general'], size: 30, isGeneral: true,
            referencedBy: [projectHash], createdAt: '2026-01-01', lastAccess: '2026-01-01',
          },
        },
        stores: { 'glew:commit1:general': oldGeneralEntry },
        manualUnavailablePlatforms: {},
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(diskRegistry));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      registry.updateProject(projectHash, {
        dependencies: [{
          libName: 'glew', commit: 'commit1', platform: 'macOS', linkedPath: '3rdparty/glew',
        }],
      });
      const entry = (platform: string, size: number) => ({
        ...oldGeneralEntry,
        platform,
        size,
        contentHash: platform === 'macOS' ? 'b'.repeat(64) : 'c'.repeat(64),
        usedBy: [],
      });

      const library = await registry.convertStoreLayoutToPlatformsAtomically(
        [entry('macOS', 20), entry('iOS', 25), entry('_shared', 5)],
        oldGeneralEntry,
        [projectHash]
      );

      expect(library).toMatchObject({
        platforms: expect.arrayContaining(['macOS', 'iOS']),
        isGeneral: false,
        size: 50,
      });
      expect(library.platforms).toHaveLength(2);
      expect(registry.getStore('glew:commit1:general')).toBeUndefined();
      expect(registry.getStore('glew:commit1:macOS')?.usedBy).toEqual([projectHash]);
      expect(registry.getStore('glew:commit1:iOS')?.usedBy).toEqual([]);
      expect(registry.getStore('glew:commit1:_shared')?.usedBy).toEqual([]);
      const persistedCall = fsMock.writeFile.mock.calls.at(-1);
      const persisted = JSON.parse(String(persistedCall?.[0]));
      expect(persisted.projects[projectHash].dependencies).toEqual([
        expect.objectContaining({ libName: 'glew', platform: 'macOS' }),
      ]);
      expect(persisted.stores['glew:commit1:general']).toBeUndefined();
      expect(persisted.stores['glew:commit1:macOS'].usedBy).toEqual([projectHash]);
      expect(persisted.stores['glew:commit1:iOS'].usedBy).toEqual([]);
    });

    it('拒绝缺少旧引用项目的 Store 布局转换', async () => {
      const oldEntry = {
        libName: 'glew', commit: 'commit1', platform: 'macOS', branch: 'main', url: '', size: 10,
        usedBy: ['project-a'], createdAt: '2026-01-01', lastAccess: '2026-01-01',
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify({
        version: '1.0.0',
        projects: {},
        libraries: {},
        stores: { 'glew:commit1:macOS': oldEntry },
        manualUnavailablePlatforms: {},
      }));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      await expect(
        registry.convertStoreLayoutToGeneralAtomically(
          {
            ...oldEntry,
            platform: 'general',
            integrityVersion: 2,
            fileCount: 1,
            nodeCount: 1,
            contentHash: 'a'.repeat(64),
          },
          [oldEntry],
          []
        )
      ).rejects.toThrow('项目集合不完整');
      expect(fsMock.writeFile).not.toHaveBeenCalled();
    });

    it('拒绝迁移目录已经缺失的项目引用', async () => {
      const crypto = await import('crypto');
      const projectPath = '/missing-project';
      const projectHash = crypto.createHash('md5').update(projectPath).digest('hex').slice(0, 12);
      const oldEntry = {
        libName: 'glew', commit: 'commit1', platform: 'macOS', branch: 'main', url: '', size: 10,
        usedBy: [projectHash], createdAt: '2026-01-01', lastAccess: '2026-01-01',
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify({
        version: '1.0.0',
        projects: {
          [projectHash]: {
            path: projectPath,
            configPath: `${projectPath}/codepac-dep.json`,
            lastLinked: '2026-01-01',
            platforms: ['macOS'],
            dependencies: [{
              libName: 'glew', commit: 'commit1', platform: 'macOS', linkedPath: '3rdparty/glew',
            }],
          },
        },
        libraries: {},
        stores: { 'glew:commit1:macOS': oldEntry },
        manualUnavailablePlatforms: {},
      }));
      fsMock.access.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      registry.updateProject(projectHash, {
        dependencies: [{
          libName: 'glew', commit: 'commit1', platform: 'general', linkedPath: '3rdparty/glew',
        }],
      });

      await expect(
        registry.validateStoreLayoutConversionReferences(
          'glew',
          'commit1',
          [oldEntry],
          [projectHash]
        )
      ).rejects.toThrow('项目目录不可用');
      expect(fsMock.writeFile).not.toHaveBeenCalled();
    });

    it('原子恢复 Store 替换的旧平台登记和库级容量', async () => {
      const diskRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {
          'mylib:commit1': {
            libName: 'mylib',
            commit: 'commit1',
            branch: 'main',
            url: '',
            platforms: ['macOS'],
            size: 99,
            isGeneral: false,
            referencedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-02-01',
          },
        },
        stores: {
          'mylib:commit1:macOS': {
            libName: 'mylib',
            commit: 'commit1',
            platform: 'macOS',
            branch: 'main',
            url: '',
            size: 99,
            integrityVersion: 2,
            fileCount: 2,
            nodeCount: 2,
            contentHash: 'new',
            usedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-02-01',
          },
        },
        manualUnavailablePlatforms: {},
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(diskRegistry));

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      await registry.restoreStoreReplacementAtomically(
        [
          {
            ...diskRegistry.stores['mylib:commit1:macOS'],
            size: 41,
            integrityVersion: undefined,
            fileCount: 1,
            nodeCount: undefined,
            contentHash: 'old',
            lastAccess: '2026-01-01',
          },
        ],
        {
          ...diskRegistry.libraries['mylib:commit1'],
          size: 41,
          lastAccess: '2026-01-01',
        }
      );

      expect(registry.getStore('mylib:commit1:macOS')).toMatchObject({
        size: 41,
        integrityVersion: undefined,
        contentHash: 'old',
      });
      expect(registry.getLibrary('mylib:commit1')).toMatchObject({
        size: 41,
        lastAccess: '2026-01-01',
      });
    });

    it('原子恢复 Store 替换时严格还原缺失的库级登记', async () => {
      const diskRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {
          'mylib:commit1': {
            libName: 'mylib',
            commit: 'commit1',
            branch: 'main',
            url: '',
            platforms: ['macOS'],
            size: 99,
            isGeneral: false,
            referencedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-02-01',
          },
        },
        stores: {
          'mylib:commit1:macOS': {
            libName: 'mylib',
            commit: 'commit1',
            platform: 'macOS',
            branch: 'main',
            url: '',
            size: 99,
            integrityVersion: 2,
            fileCount: 2,
            nodeCount: 2,
            contentHash: 'new',
            usedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-02-01',
          },
        },
        manualUnavailablePlatforms: {},
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(diskRegistry));

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      await registry.restoreStoreReplacementAtomically(
        [{
          ...diskRegistry.stores['mylib:commit1:macOS'],
          size: 41,
          integrityVersion: undefined,
          fileCount: 1,
          nodeCount: undefined,
          contentHash: 'old',
          lastAccess: '2026-01-01',
        }],
        null
      );

      expect(registry.getStore('mylib:commit1:macOS')).toMatchObject({
        size: 41,
        integrityVersion: undefined,
        contentHash: 'old',
      });
      expect(registry.getLibrary('mylib:commit1')).toBeUndefined();
      const persistedCall = fsMock.writeFile.mock.calls.at(-1);
      const persisted = JSON.parse(String(persistedCall?.[0]));
      expect(persisted.libraries['mylib:commit1']).toBeUndefined();
    });

    it('keeps normal import metadata replacement semantics while preserving references', async () => {
      const existingStore = {
        libName: 'mylib',
        commit: 'commit1',
        platform: 'macOS',
        branch: 'old-branch',
        url: 'https://old.test/mylib.git',
        size: 10,
        usedBy: ['project-a'],
        createdAt: '2025-01-01',
        lastAccess: '2025-01-02',
      };
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: { 'mylib:commit1:macOS': existingStore },
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      await registry.mergeImportedStoresAtomically(
        [
          {
            ...existingStore,
            branch: 'new-branch',
            url: 'https://new.test/mylib.git',
            size: 20,
            usedBy: [],
            createdAt: '2026-01-01',
            lastAccess: '2026-01-02',
          },
        ],
        []
      );

      expect(registry.getStore('mylib:commit1:macOS')).toMatchObject({
        branch: 'new-branch',
        url: 'https://new.test/mylib.git',
        size: 20,
        usedBy: ['project-a'],
        createdAt: '2025-01-01',
        lastAccess: '2026-01-02',
      });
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
      await registry.load();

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
      await registry.load();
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
      await registry.load();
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

    it('keeps explicit library metadata when one import adds entries and removes an old layout', async () => {
      const oldGeneral = {
        libName: 'mylib',
        commit: 'commit1',
        platform: 'general',
        branch: 'old-branch',
        url: 'https://old.test/mylib.git',
        size: 10,
        usedBy: [],
        createdAt: '2025-01-01',
        lastAccess: '2025-01-02',
      };
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: { 'mylib:commit1:general': oldGeneral },
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      const importedEntry = {
        ...oldGeneral,
        platform: 'macOS',
        branch: 'new-branch',
        url: 'https://new.test/mylib.git',
        size: 20,
        createdAt: '2026-01-01',
        lastAccess: '2026-01-02',
      };
      const preview = registry.previewLibraryFromStores(
        { ...importedEntry, lastAccess: '2026-01-03' },
        [importedEntry],
        ['mylib:commit1:general']
      );
      expect(preview).not.toBeNull();

      await registry.mergeImportedStoresAtomically(
        [importedEntry],
        [preview!],
        ['mylib:commit1:general']
      );

      expect(registry.getLibrary('mylib:commit1')).toEqual(preview);
      const diskRegistry = JSON.parse(String(fsMock.writeFile.mock.calls.at(-1)?.[0]));
      expect(diskRegistry.libraries['mylib:commit1']).toEqual(preview);
    });

    it('syncs linked library metadata from all Store entries and counts shared once', async () => {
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
              isGeneral: false,
              referencedBy: ['project-a'],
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
              usedBy: ['project-a'],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
            'mylib:commit1:iOS': {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'iOS',
              branch: 'main',
              url: '',
              size: 20,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
            'mylib:commit1:_shared': {
              libName: 'mylib',
              commit: 'commit1',
              platform: '_shared',
              branch: 'main',
              url: '',
              size: 3,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      const library = registry.syncLibraryFromStores({
        libName: 'mylib',
        commit: 'commit1',
        branch: 'main',
        url: '',
      });

      expect(library).toMatchObject({
        platforms: ['iOS', 'macOS'],
        size: 33,
        isGeneral: false,
        referencedBy: ['project-a'],
        createdAt: '2026-01-01',
      });
      expect(registry.getLibrary('mylib:commit1')).toEqual(library);
    });

    it('preserves library metadata when any Store entry uses an unknown integrity version', async () => {
      const originalLibrary = {
        libName: 'mylib',
        commit: 'commit1',
        branch: 'future',
        url: 'future-url',
        platforms: ['future-platform'],
        size: 9876,
        isGeneral: false,
        referencedBy: ['project-a'],
        createdAt: '2026-01-01',
        lastAccess: '2026-01-02',
      };
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: { 'mylib:commit1': originalLibrary },
          stores: {
            'mylib:commit1:macOS': {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'macOS',
              branch: 'main',
              url: '',
              size: 10,
              integrityVersion: 99,
              usedBy: ['project-a'],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      const library = registry.syncLibraryFromStores({
        libName: 'mylib',
        commit: 'commit1',
        branch: 'main',
        url: 'current-url',
      });

      expect(library).toEqual(originalLibrary);
      expect(registry.getLibrary('mylib:commit1')).toEqual(originalLibrary);
    });

    it('previews General to platform conversion after removing the old General entry', async () => {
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
              platforms: ['general'],
              size: 30,
              isGeneral: true,
              referencedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          stores: {
            'mylib:commit1:general': {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'general',
              branch: 'main',
              url: '',
              size: 30,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      const makeEntry = (platform: string, size: number) => ({
        libName: 'mylib',
        commit: 'commit1',
        platform,
        branch: 'main',
        url: '',
        size,
        usedBy: [],
        createdAt: '2026-02-01',
        lastAccess: '2026-02-01',
      });

      const preview = registry.previewLibraryFromStores(
        { libName: 'mylib', commit: 'commit1', branch: 'main', url: '' },
        [makeEntry('macOS', 10), makeEntry('_shared', 3)],
        ['mylib:commit1:general']
      );

      expect(preview).toMatchObject({
        platforms: ['macOS'],
        size: 13,
        isGeneral: false,
        createdAt: '2026-01-01',
      });
    });

    it('previews platform to General conversion from the post-removal Store set', async () => {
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
              platforms: ['iOS', 'macOS'],
              size: 33,
              isGeneral: false,
              referencedBy: [],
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
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
            'mylib:commit1:iOS': {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'iOS',
              branch: 'main',
              url: '',
              size: 20,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
            'mylib:commit1:_shared': {
              libName: 'mylib',
              commit: 'commit1',
              platform: '_shared',
              branch: 'main',
              url: '',
              size: 3,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-01',
            },
          },
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      const generalEntry = {
        libName: 'mylib',
        commit: 'commit1',
        platform: 'general',
        branch: 'main',
        url: '',
        size: 25,
        usedBy: [],
        createdAt: '2026-02-01',
        lastAccess: '2026-02-01',
      };

      const preview = registry.previewLibraryFromStores(
        { libName: 'mylib', commit: 'commit1', branch: 'main', url: '' },
        [generalEntry],
        ['mylib:commit1:macOS', 'mylib:commit1:iOS', 'mylib:commit1:_shared']
      );

      expect(preview).toMatchObject({
        platforms: ['general'],
        size: 25,
        isGeneral: true,
        createdAt: '2026-01-01',
      });
    });

    it('reconciles a library after one platform Store entry is removed', async () => {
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
              platforms: ['iOS', 'macOS'],
              size: 33,
              isGeneral: false,
              referencedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-02',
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
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-02',
            },
            'mylib:commit1:iOS': {
              libName: 'mylib',
              commit: 'commit1',
              platform: 'iOS',
              branch: 'main',
              url: '',
              size: 20,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-02',
            },
            'mylib:commit1:_shared': {
              libName: 'mylib',
              commit: 'commit1',
              platform: '_shared',
              branch: 'main',
              url: '',
              size: 3,
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-02',
            },
          },
          manualUnavailablePlatforms: {},
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      registry.removeStore('mylib:commit1:iOS');
      const existing = registry.getLibrary('mylib:commit1')!;

      const reconciled = registry.reconcileLibraryFromStores(existing);

      expect(reconciled).toMatchObject({
        platforms: ['macOS'],
        size: 13,
        isGeneral: false,
        lastAccess: '2026-01-02',
      });
      expect(registry.getLibrary('mylib:commit1')).toEqual(reconciled);
    });

    it('库级登记完成日志异常不改变已形成的协调结果', async () => {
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
              platforms: ['macOS', 'iOS'],
              size: 30,
              referencedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-02',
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
              usedBy: [],
              createdAt: '2026-01-01',
              lastAccess: '2026-01-02',
            },
          },
          manualUnavailablePlatforms: {},
        })
      );
      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      const logger = await import('../../src/utils/logger.js');
      vi.spyOn(logger, 'debug').mockImplementation((message) => {
        if (message.includes('库级登记协调完成')) {
          throw new Error('reconcile result logger failed');
        }
      });
      const fallback = vi.spyOn(console, 'error').mockImplementation(() => {});

      const reconciled = registry.reconcileLibraryFromStores(
        registry.getLibrary('mylib:commit1')!
      );

      expect(reconciled).toMatchObject({ platforms: ['macOS'], size: 10 });
      expect(registry.getLibrary('mylib:commit1')).toEqual(reconciled);
      expect(fallback).toHaveBeenCalledWith(
        expect.stringContaining('context=registry-library-reconcile-complete:mylib:commit1')
      );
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
      it('新增和更新登记时清理仓库地址并同步库级元数据', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();
        const entry = {
          libName: 'mylib', commit: 'abc123', platform: 'macOS', branch: 'main',
          url: ' git@example.com:team/mylib.git \t', size: 1000, usedBy: [],
          createdAt: '2026-01-05', lastAccess: '2026-01-05',
        };
        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        const libraryKey = registry.getLibraryKey('mylib', 'abc123');

        registry.addStore(entry);
        expect(registry.getStore(key)?.url).toBe('git@example.com:team/mylib.git');
        expect(registry.getLibrary(libraryKey)?.url).toBe('git@example.com:team/mylib.git');
        expect(entry.url).toBe(' git@example.com:team/mylib.git \t');

        registry.updateStore(key, { url: '\nhttps://example.com/mylib.git ' });
        expect(registry.getStore(key)?.url).toBe('https://example.com/mylib.git');

        registry.setLibraryAvailability({
          libName: 'unavailable', commit: 'abc123', branch: 'main', url: ' https://example.com/unavailable.git ',
        }, ['macOS']);
        expect(registry.getLibrary(registry.getLibraryKey('unavailable', 'abc123'))?.url).toBe('https://example.com/unavailable.git');

        const library = {
          libName: 'empty', commit: 'abc123', branch: 'main', url: ' https://example.com/empty.git ',
          platforms: [], size: 0, referencedBy: [], createdAt: entry.createdAt, lastAccess: entry.lastAccess,
        };
        registry.addLibrary(library);
        const emptyKey = registry.getLibraryKey('empty', 'abc123');
        expect(registry.getLibrary(emptyKey)?.url).toBe('https://example.com/empty.git');
        registry.updateLibrary(emptyKey, { url: ' git@example.com:team/empty.git\n' });
        expect(registry.getLibrary(emptyKey)?.url).toBe('git@example.com:team/empty.git');
      });

      it.each(['import', 'atomic'] as const)('%s 登记入口将清理后的地址同步保存到内存和文件', async (mode) => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();
        const entry = {
          libName: 'mylib', commit: 'abc123', platform: 'macOS', branch: 'main',
          url: ' git@example.com:team/mylib.git\t', size: 1000, usedBy: [],
          createdAt: '2026-01-05', lastAccess: '2026-01-05',
        };
        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');

        if (mode === 'import') {
          await registry.mergeImportedStoresAtomically([entry], []);
        } else {
          await registry.mutateAtomically((draft) => { draft.stores[key] = entry; });
        }

        expect(registry.getStore(key)?.url).toBe('git@example.com:team/mylib.git');
        expect(registry.getLibrary(registry.getLibraryKey('mylib', 'abc123'))?.url).toBe('git@example.com:team/mylib.git');
        const persisted = JSON.parse(String(fsMock.writeFile.mock.calls.at(-1)?.[0]));
        expect(persisted.stores[key].url).toBe('git@example.com:team/mylib.git');
        expect(persisted.libraries['mylib:abc123'].url).toBe('git@example.com:team/mylib.git');
        expect(entry.url).toBe(' git@example.com:team/mylib.git\t');
      });

      it('事务恢复按日志中的原始地址补全登记，并恢复相同的内存快照', async () => {
        fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();
        const entry = {
          libName: 'mylib', commit: 'abc123', platform: 'macOS', branch: 'main',
          url: ' git@example.com:team/mylib.git\t', size: 1000, usedBy: [],
          createdAt: '2026-01-05', lastAccess: '2026-01-05',
        };
        const key = registry.getStoreKey('mylib', 'abc123', 'macOS');
        const libraryKey = registry.getLibraryKey('mylib', 'abc123');
        const library = registry.previewLibraryFromStores(entry, [entry], [], 'restore');
        expect(library?.url).toBe(entry.url);

        await registry.mergeImportedStoresAtomically([entry], library ? [library] : [], [], 'restore');
        expect(registry.getStore(key)?.url).toBe(entry.url);
        expect(registry.getLibrary(libraryKey)?.url).toBe(entry.url);
        const persisted = JSON.parse(String(fsMock.writeFile.mock.calls.at(-1)?.[0]));
        expect(persisted.stores[key].url).toBe(entry.url);
        expect(persisted.libraries[libraryKey].url).toBe(entry.url);

        const snapshot = registry.snapshotState();
        registry.updateStore(key, { size: 2000 });
        registry.restoreState(snapshot);
        expect(registry.getStore(key)).toEqual(snapshot.stores[key]);
        expect(registry.getLibrary(libraryKey)).toEqual(snapshot.libraries[libraryKey]);
        expect(registry.snapshotPersistedState()).toEqual(snapshot);
      });

      it('should add and get library', async () => {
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
        const metadata = {
          libName: 'mylib',
          commit: 'abc123',
          branch: 'main',
          url: 'https://github.com/test/mylib.git',
          platforms: ['wrong-platform'],
          size: 9999,
          isGeneral: true,
          referencedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        };
        registry.addLibrary(metadata);

        const key = registry.getLibraryKey('mylib', 'abc123');
        const retrieved = registry.getLibrary(key);
        expect(retrieved).toMatchObject({
          libName: 'mylib',
          commit: 'abc123',
          platforms: ['macOS'],
          size: 1000,
          isGeneral: false,
        });
      });

      it('should update library', async () => {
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

        const key = registry.getLibraryKey('mylib', 'abc123');
        registry.updateLibrary(key, {
          size: 2000,
          platforms: ['wasm'],
          isGeneral: true,
          lastAccess: '2026-01-06',
        });

        const updated = registry.getLibrary(key);
        expect(updated).toMatchObject({
          size: 1000,
          platforms: ['macOS'],
          isGeneral: false,
          lastAccess: '2026-01-06',
        });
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
          platforms: [],
          size: 0,
          isGeneral: false,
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
          libName: 'lib2',
          commit: 'def',
          platform: 'macOS',
          branch: 'main',
          url: 'https://github.com/test/lib2.git',
          size: 2000,
          usedBy: [],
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
          platforms: [],
          size: 0,
          isGeneral: false,
          referencedBy: ['project-1'],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });
        registry.addLibrary({
          libName: 'unreferenced',
          commit: 'def',
          branch: 'main',
          url: 'https://github.com/test/unreferenced.git',
          platforms: [],
          size: 0,
          isGeneral: false,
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

      it('移除项目时默认保留未知完整性版本的引用', async () => {
        const projectPath = '/test/future-project';
        const projectHash = 'future-project-hash';
        fsMock.readFile.mockResolvedValue(
          JSON.stringify({
            version: '1.0.0',
            projects: {
              [projectHash]: {
                path: projectPath,
                configPath: '3rdparty/codepac-dep.json',
                lastLinked: '2026-01-05',
                dependencies: [],
              },
            },
            libraries: {},
            stores: {
              'futurelib:futurecommit:macOS': {
                libName: 'futurelib',
                commit: 'futurecommit',
                platform: 'macOS',
                branch: 'main',
                url: 'https://github.com/test/futurelib.git',
                size: 1000,
                integrityVersion: 99,
                usedBy: [projectHash],
                createdAt: '2026-01-05',
                lastAccess: '2026-01-05',
              },
            },
            manualUnavailablePlatforms: {},
          })
        );

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();
        const storeKey = registry.getStoreKey('futurelib', 'futurecommit', 'macOS');

        registry.removeProject(projectHash);

        expect(registry.getProject(projectHash)).toBeUndefined();
        expect(registry.getStore(storeKey)?.usedBy).toEqual([projectHash]);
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

      it('替换项目引用时保留未知完整性版本的原引用状态', async () => {
        const projectHash = 'project-hash-future';
        fsMock.readFile.mockResolvedValue(
          JSON.stringify({
            version: '1.0.0',
            projects: {},
            libraries: {},
            stores: {
              'futurelib:futurecommit:macOS': {
                libName: 'futurelib',
                commit: 'futurecommit',
                platform: 'macOS',
                branch: 'main',
                url: '',
                size: 1000,
                integrityVersion: 99,
                usedBy: [projectHash],
                createdAt: '2026-01-05',
                lastAccess: '2026-01-05',
              },
            },
            manualUnavailablePlatforms: {},
          })
        );

        const { getRegistry } = await import('../../src/core/registry.js');
        const registry = getRegistry();
        await registry.load();
        const futureKey = registry.getStoreKey('futurelib', 'futurecommit', 'macOS');
        const currentKey = registry.getStoreKey('currentlib', 'currentcommit', 'macOS');
        registry.addStore({
          libName: 'currentlib',
          commit: 'currentcommit',
          platform: 'macOS',
          branch: 'main',
          url: '',
          size: 1000,
          integrityVersion: 2,
          usedBy: [],
          createdAt: '2026-01-05',
          lastAccess: '2026-01-05',
        });

        const result = registry.replaceProjectReferences(projectHash, [currentKey]);

        expect(result.added).toEqual([currentKey]);
        expect(result.removed).toEqual([]);
        expect(result.retained).toEqual([futureKey]);
        expect(registry.getStore(futureKey)?.usedBy).toEqual([projectHash]);
        expect(registry.getStore(futureKey)?.unlinkedAt).toBeUndefined();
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

        expect(() => registry.replaceProjectReferences(projectHash, ['mylib:abc123:wasm'])).toThrow(
          '项目引用对应的 Store 条目不存在'
        );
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

      it('removes a stale project while preserving an explicitly protected Store commit', async () => {
        const { registry, projectHash } = await createReferencedProject();
        fsMock.access.mockRejectedValueOnce(
          Object.assign(new Error('directory not found'), { code: 'ENOENT' })
        );
        const preserveStoreCommits = new Set([JSON.stringify(['libA', 'commit-a'])]);

        await expect(registry.cleanStaleProjects({ preserveStoreCommits })).resolves.toEqual([
          projectHash,
        ]);

        expect(registry.getProject(projectHash)).toBeUndefined();
        expect(registry.getStore('libA:commit-a:wasm')?.usedBy).toEqual([projectHash]);
        expect(registry.getStore('libA:commit-a:wasm')?.unlinkedAt).toBeUndefined();
      });

      it('preserves an explicitly protected Store commit during stale reference cleanup', async () => {
        const { registry, projectHash } = await createReferencedProject();
        fsMock.access.mockRejectedValueOnce(
          Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
        );
        const preserveStoreCommits = new Set([JSON.stringify(['libA', 'commit-a'])]);

        await expect(registry.cleanStaleReferences({ preserveStoreCommits })).resolves.toBe(0);

        expect(registry.getStore('libA:commit-a:wasm')?.usedBy).toEqual([projectHash]);
        expect(registry.getStore('libA:commit-a:wasm')?.unlinkedAt).toBeUndefined();
      });

      it('removes only missing project registrations without inspecting project paths', async () => {
        const { registry } = await createReferencedProject();
        const missingHash = 'missing-project-hash';
        registry.updateStore('libA:commit-a:wasm', {
          usedBy: [...(registry.getStore('libA:commit-a:wasm')?.usedBy ?? []), missingHash],
        });

        expect(registry.cleanMissingProjectReferences('libA', 'commit-a')).toEqual([missingHash]);

        expect(registry.getStore('libA:commit-a:wasm')?.usedBy).toEqual([
          registry.hashPath('/Volumes/offline/project-a'),
        ]);
        expect(fsMock.access).not.toHaveBeenCalled();
      });
    });

    it('returns parsed and isolated manual unavailable rules', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {
            libGlobal: ['wasm'],
            '@scope/lib': ['android'],
            '@scope/lib@commit-a': ['ios'],
          },
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      const rules = registry.listManualUnavailableRules();
      expect(rules).toEqual([
        {
          key: '["@scope/lib",null]',
          libName: '@scope/lib',
          platforms: ['android'],
        },
        {
          key: '["@scope/lib","commit-a"]',
          libName: '@scope/lib',
          commit: 'commit-a',
          platforms: ['ios'],
        },
        {
          key: '["libGlobal",null]',
          libName: 'libGlobal',
          platforms: ['wasm'],
        },
      ]);

      rules[0].platforms.push('windows');
      expect(registry.listManualUnavailableRules()[0].platforms).toEqual(['android']);
    });

    it('keeps structured general and exact rules distinct when a library name contains @', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {
            'foo@bar': ['legacy-ios'],
          },
          manualUnavailableRules: [
            { libName: 'foo@bar', platforms: ['wasm'] },
            { libName: 'foo@bar', commit: 'commit-a', platforms: ['android'] },
          ],
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      expect(registry.listManualUnavailableRules()).toEqual(
        expect.arrayContaining([
          {
            key: '["foo","bar"]',
            libName: 'foo',
            commit: 'bar',
            platforms: ['legacy-ios'],
          },
          {
            key: '["foo@bar",null]',
            libName: 'foo@bar',
            platforms: ['wasm'],
          },
          {
            key: '["foo@bar","commit-a"]',
            libName: 'foo@bar',
            commit: 'commit-a',
            platforms: ['android'],
          },
        ])
      );
      expect(registry.getManualUnavailablePlatforms('foo@bar', 'commit-a')).toEqual([
        'android',
        'wasm',
      ]);
      expect(registry.getManualUnavailablePlatforms('foo', 'bar')).toEqual(['legacy-ios']);
    });

    it('merges legacy and structured platforms for the same rule identity', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {
            libMergedRule: ['ios'],
          },
          manualUnavailableRules: [
            { libName: 'libMergedRule', platforms: ['wasm'] },
          ],
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      expect(registry.listManualUnavailableRules()).toEqual([
        {
          key: '["libMergedRule",null]',
          libName: 'libMergedRule',
          platforms: ['ios', 'wasm'],
        },
      ]);
    });

    it('reads a legacy key ending in @ as a general library rule', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {
            'foo@': ['wasm'],
          },
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      expect(registry.listManualUnavailableRules()).toEqual([
        {
          key: '["foo@",null]',
          libName: 'foo@',
          platforms: ['wasm'],
        },
      ]);
    });

    it('converts legacy rules before adding an unambiguous structured rule', async () => {
      const legacyRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {},
        stores: {},
        manualUnavailablePlatforms: {
          '@scope/lib': ['ios'],
          'foo@bar': ['android'],
        },
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(legacyRegistry));
      const logger = await import('../../src/utils/logger.js');
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();
      await registry.addManualUnavailablePlatforms('foo@bar', ['wasm']);

      expect(registry.getRaw().manualUnavailablePlatforms).toEqual({});
      expect(registry.getRaw().manualUnavailableRules).toEqual(
        expect.arrayContaining([
          { libName: '@scope/lib', platforms: ['ios'] },
          { libName: 'foo', commit: 'bar', platforms: ['android'] },
          { libName: 'foo@bar', platforms: ['wasm'] },
        ])
      );
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining('手动平台规则格式转换开始: legacy=2')
      );
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining('手动平台规则格式转换完成: legacy=0, structured=2')
      );
    });

    it('keeps legacy rules in memory and on disk when structured conversion cannot be saved', async () => {
      const legacyRegistry = {
        version: '1.0.0',
        projects: {},
        libraries: {},
        stores: {},
        manualUnavailablePlatforms: {
          'foo@bar': ['ios'],
        },
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(legacyRegistry));
      fsMock.rename.mockRejectedValueOnce(new Error('rename failed'));

      const { getRegistry, resetRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      await expect(
        registry.addManualUnavailablePlatforms('foo@bar', ['wasm'])
      ).rejects.toThrow('rename failed');

      expect(registry.getRaw().manualUnavailablePlatforms).toEqual({
        'foo@bar': ['ios'],
      });
      expect(registry.getRaw().manualUnavailableRules).toBeUndefined();
      expect(fsMock.rename).toHaveBeenCalledTimes(1);

      resetRegistry();
      const reloaded = getRegistry();
      await reloaded.load();
      expect(reloaded.listManualUnavailableRules()).toEqual([
        {
          key: '["foo","bar"]',
          libName: 'foo',
          commit: 'bar',
          platforms: ['ios'],
        },
      ]);
    });

    it('normalizes duplicate structured identities before removing platforms', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {},
          manualUnavailableRules: [
            { libName: 'foo@bar', platforms: ['ios', 'wasm'] },
            { libName: 'foo@bar', platforms: ['android', 'wasm'] },
          ],
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      await expect(
        registry.removeManualUnavailablePlatforms('foo@bar', ['wasm'])
      ).resolves.toEqual(['android', 'ios']);
      expect(registry.getRaw().manualUnavailableRules).toEqual([
        { libName: 'foo@bar', platforms: ['android', 'ios'] },
      ]);
      expect(registry.getManualUnavailablePlatforms('foo@bar', 'commit-a')).toEqual([
        'android',
        'ios',
      ]);
    });

    it('logs the save stage and keeps memory unchanged when the Registry directory cannot be prepared', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {
            libDirectoryFailure: ['ios'],
          },
        })
      );
      const configMock = await import('../../src/core/config.js');
      vi.mocked(configMock.ensureConfigDir).mockRejectedValueOnce(
        Object.assign(new Error('mkdir failed'), { code: 'EACCES' })
      );
      const logger = await import('../../src/utils/logger.js');
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      await expect(
        registry.addManualUnavailablePlatforms('libDirectoryFailure', ['wasm'])
      ).rejects.toThrow('mkdir failed');
      expect(registry.getRaw().manualUnavailablePlatforms).toEqual({
        libDirectoryFailure: ['ios'],
      });
      expect(registry.getRaw().manualUnavailableRules).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          '原子修改保存失败，内存状态保持不变: stage=save, path='
        )
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('code=EACCES'));
    });

    it.each([
      { libName: '', platforms: ['wasm'], commit: undefined },
      { libName: 'foo', platforms: [], commit: undefined },
      { libName: 'foo', platforms: ['wasm'], commit: '' },
    ])('rejects invalid manual unavailable mutation input: %#', async (input) => {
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
      await registry.load();

      await expect(
        registry.addManualUnavailablePlatforms(
          input.libName,
          input.platforms,
          input.commit
        )
      ).rejects.toThrow('手动平台规则输入无效');
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('removes a legacy exact rule through its historical identity after conversion', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {
            'foo@bar': ['ios', 'wasm'],
          },
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();
      await registry.load();

      await expect(
        registry.removeManualUnavailablePlatforms('foo', ['wasm'], 'bar')
      ).resolves.toEqual(['ios']);
      expect(registry.getRaw().manualUnavailablePlatforms).toEqual({});
      expect(registry.getRaw().manualUnavailableRules).toEqual([
        { libName: 'foo', commit: 'bar', platforms: ['ios'] },
      ]);
    });

    it('rejects malformed structured manual unavailable rules without changing memory state', async () => {
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: '1.0.0',
          projects: {},
          libraries: {},
          stores: {},
          manualUnavailablePlatforms: {},
          manualUnavailableRules: [{ libName: 'libA', platforms: 'wasm' }],
        })
      );

      const { getRegistry } = await import('../../src/core/registry.js');
      const registry = getRegistry();

      await expect(registry.load()).rejects.toThrow(
        'Registry 无法安全加载: Registry 手动平台规则格式无效: index=0'
      );
      expect(registry.isLoaded()).toBe(false);
    });
  });
});
