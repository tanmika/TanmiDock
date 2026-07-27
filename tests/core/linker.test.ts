import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';

// Mock fs/promises
vi.mock('fs/promises', () => ({
  default: {
    lstat: vi.fn(),
    stat: vi.fn(),
    symlink: vi.fn(),
    readlink: vi.fn(),
    unlink: vi.fn(),
    mkdir: vi.fn(),
    rm: vi.fn(),
    rename: vi.fn(),
    readdir: vi.fn(),
    access: vi.fn(),
    copyFile: vi.fn(),
  },
}));

// Mock platform
vi.mock('../../src/core/platform.js', () => ({
  isWindows: vi.fn(() => false),
  isPlatformDir: vi.fn((name: string) => ['macOS', 'iOS'].includes(name)),
  normalizePlatformValue: vi.fn((name: string) => name),
  KNOWN_PLATFORM_VALUES: [
    'macOS',
    'macOS-asan',
    'Win',
    'iOS',
    'iOS-asan',
    'android',
    'android-asan',
    'android-hwasan',
    'ubuntu',
    'wasm',
    'ohos',
  ],
}));

// Mock fs-utils
vi.mock('../../src/utils/fs-utils.js', () => ({
  copyDir: vi.fn(),
  isPathMissingError: vi.fn(
    (err: unknown) =>
      (err as NodeJS.ErrnoException).code === 'ENOENT' ||
      (err as NodeJS.ErrnoException).code === 'ENOTDIR'
  ),
}));

describe('linker', () => {
  let fsMock: {
    lstat: ReturnType<typeof vi.fn>;
    stat: ReturnType<typeof vi.fn>;
    symlink: ReturnType<typeof vi.fn>;
    readlink: ReturnType<typeof vi.fn>;
    unlink: ReturnType<typeof vi.fn>;
    mkdir: ReturnType<typeof vi.fn>;
    rm: ReturnType<typeof vi.fn>;
    rename: ReturnType<typeof vi.fn>;
    readdir: ReturnType<typeof vi.fn>;
    access: ReturnType<typeof vi.fn>;
    copyFile: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.resetModules();
    const fs = await import('fs/promises');
    fsMock = fs.default as typeof fsMock;
    Object.values(fsMock).forEach((fn) => fn.mockReset());
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('linkLibrary', () => {
    it('should link single platform directly', async () => {
      const { linkLibrary } = await import('../../src/core/linker.js');

      // Mock: path doesn't exist
      fsMock.lstat.mockRejectedValue({ code: 'ENOENT' });
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.symlink.mockResolvedValue(undefined);

      await linkLibrary('/project/3rdparty/mylib', '/store', 'mylib', 'abc123', ['macOS']);

      // Should create symlink to single platform
      expect(fsMock.symlink).toHaveBeenCalledWith(
        path.join('/store', 'mylib', 'abc123', 'macOS'),
        '/project/3rdparty/mylib',
        'dir'
      );
    });

    it('should throw error when no platforms provided', async () => {
      const { linkLibrary } = await import('../../src/core/linker.js');

      await expect(
        linkLibrary('/project/3rdparty/mylib', '/store', 'mylib', 'abc123', [])
      ).rejects.toThrow('至少需要一个平台');
    });

    it('should call linkMultiPlatform for multiple platforms', async () => {
      const { linkLibrary } = await import('../../src/core/linker.js');

      // Mock: setup for multi-platform linking
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.lstat.mockRejectedValue({ code: 'ENOENT' }); // isSymlink returns false
      fsMock.access.mockResolvedValue(undefined);

      // Mock readdir to return platform dirs and shared content
      fsMock.readdir.mockResolvedValue([
        { name: 'macOS', isDirectory: () => true },
        { name: 'dependencies', isDirectory: () => true },
        { name: 'CMakeLists.txt', isDirectory: () => false },
      ]);

      await linkLibrary('/project/3rdparty/mylib', '/store', 'mylib', 'abc123', ['macOS', 'iOS']);

      // Should create real directory and symlinks inside
      expect(fsMock.rm).toHaveBeenCalled();
      expect(fsMock.mkdir).toHaveBeenCalled();
      expect(fsMock.symlink).toHaveBeenCalled();
    });
  });

  describe('linkMultiPlatform', () => {
    it('should create directory with platform and shared content links', async () => {
      const { linkMultiPlatform } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.lstat.mockRejectedValue({ code: 'ENOENT' });
      fsMock.access.mockResolvedValue(undefined);

      // Mock readdir to return platform dirs and shared content
      fsMock.readdir.mockResolvedValue([
        { name: 'macOS', isDirectory: () => true },
        { name: 'iOS', isDirectory: () => true },
        { name: 'dependencies', isDirectory: () => true },
        { name: 'CMakeLists.txt', isDirectory: () => false },
      ]);

      await linkMultiPlatform('/project/3rdparty/mylib', '/store', 'mylib', 'abc123', [
        'macOS',
        'iOS',
      ]);

      // Should have created multiple symlinks (macOS, iOS in primary, dependencies, CMakeLists.txt, iOS again from step 4)
      expect(fsMock.symlink.mock.calls.length).toBeGreaterThanOrEqual(4);
    });
  });

  describe('linkLib', () => {
    let copyDirMock: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      const fsUtils = await import('../../src/utils/fs-utils.js');
      copyDirMock = fsUtils.copyDir as ReturnType<typeof vi.fn>;
      copyDirMock.mockReset();
    });

    it('should create symlinks for platform directories', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.access
        .mockResolvedValueOnce(undefined) // macOS exists
        .mockResolvedValueOnce(undefined) // Win exists
        .mockRejectedValueOnce({ code: 'ENOENT' }); // _shared doesn't exist
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.readdir.mockResolvedValue(['macOS', 'Win']);
      copyDirMock.mockResolvedValue(undefined);

      await linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS', 'Win']);

      // 验证平台目录符号链接被创建
      expect(fsMock.symlink).toHaveBeenCalledWith(
        path.join('/store/libtest/abc123', 'macOS'),
        path.join('/project/3rdParty/libtest', 'macOS'),
        'dir'
      );
      expect(fsMock.symlink).toHaveBeenCalledWith(
        path.join('/store/libtest/abc123', 'Win'),
        path.join('/project/3rdParty/libtest', 'Win'),
        'dir'
      );
    });

    it('should symlink shared folders and copy files', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.access.mockResolvedValue(undefined);
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.copyFile.mockResolvedValue(undefined);
      copyDirMock.mockResolvedValue(undefined);
      // Mock readdir for _shared: 返回 .git、项目可变缓存、其他目录和文件
      fsMock.readdir.mockResolvedValue([
        { name: '.git', isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false },
        {
          name: '.cache',
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
        },
        {
          name: 'cmake',
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
        },
        {
          name: 'config.json',
          isDirectory: () => false,
          isFile: () => true,
          isSymbolicLink: () => false,
        },
      ]);

      await linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS']);

      // 验证 .git 目录被符号链接
      expect(fsMock.symlink).toHaveBeenCalledWith(
        path.join('/store/libtest/abc123', '_shared', '.git'),
        path.join('/project/3rdParty/libtest', '.git'),
        'dir'
      );
      // 验证其他目录也被符号链接（新优化行为）
      expect(fsMock.symlink).toHaveBeenCalledWith(
        path.join('/store/libtest/abc123', '_shared', 'cmake'),
        path.join('/project/3rdParty/libtest', 'cmake'),
        'dir'
      );
      // `.cache` 是项目可变目录，即使开启共享目录链接也必须复制为物理目录。
      expect(copyDirMock).toHaveBeenCalledWith(
        path.join('/store/libtest/abc123', '_shared', '.cache'),
        path.join('/project/3rdParty/libtest', '.cache'),
        { preserveSymlinks: false }
      );
      // 验证文件被复制
      expect(fsMock.copyFile).toHaveBeenCalledWith(
        path.join('/store/libtest/abc123', '_shared', 'config.json'),
        path.join('/project/3rdParty/libtest', 'config.json')
      );
      expect(copyDirMock).toHaveBeenCalledTimes(1);
    });

    it('should copy a linked shared cache directory instead of linking it into the project', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.access.mockResolvedValue(undefined);
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.stat.mockResolvedValue({ isDirectory: () => true });
      fsMock.readdir
        .mockResolvedValueOnce([
          {
            name: '.cache',
            isDirectory: () => false,
            isFile: () => false,
            isSymbolicLink: () => true,
          },
        ])
        .mockResolvedValueOnce(['macOS', '.cache']);
      copyDirMock.mockResolvedValue(undefined);

      await linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS']);

      expect(copyDirMock).toHaveBeenCalledWith(
        '/store/libtest/abc123/_shared/.cache',
        '/project/3rdParty/libtest/.cache',
        { preserveSymlinks: false }
      );
      expect(fsMock.symlink).not.toHaveBeenCalledWith(
        '/store/libtest/abc123/_shared/.cache',
        '/project/3rdParty/libtest/.cache'
      );
    });

    it('should skip non-existent platforms without error', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      // macOS 存在，Win 不存在
      fsMock.access
        .mockResolvedValueOnce(undefined) // macOS exists
        .mockRejectedValueOnce({ code: 'ENOENT' }) // Win doesn't exist
        .mockRejectedValueOnce({ code: 'ENOENT' }); // _shared doesn't exist
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.readdir.mockResolvedValue(['macOS']);
      copyDirMock.mockResolvedValue(undefined);

      // 不应该抛出错误
      await expect(
        linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS', 'Win'])
      ).resolves.not.toThrow();

      // 只有 macOS 被链接
      expect(fsMock.symlink).toHaveBeenCalledTimes(1);
      expect(fsMock.symlink).toHaveBeenCalledWith(
        path.join('/store/libtest/abc123', 'macOS'),
        path.join('/project/3rdParty/libtest', 'macOS'),
        'dir'
      );
    });

    it('should reject an inaccessible Store platform instead of treating it as missing', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.access.mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );

      await expect(
        linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS'])
      ).rejects.toThrow('permission denied');
      expect(fsMock.symlink).not.toHaveBeenCalled();
      expect(fsMock.rm).toHaveBeenCalledWith('/project/3rdParty/libtest', {
        recursive: true,
        force: true,
      });
    });

    it('should skip _shared copy when it does not exist', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      // 平台存在，_shared 不存在
      fsMock.access
        .mockResolvedValueOnce(undefined) // macOS exists
        .mockRejectedValueOnce({ code: 'ENOENT' }); // _shared doesn't exist
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.readdir.mockResolvedValue(['macOS']);
      copyDirMock.mockResolvedValue(undefined);

      await linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS']);

      // _shared 不存在时不应调用 copyDir
      expect(copyDirMock).not.toHaveBeenCalled();
    });

    it('should clean up and recreate local directory', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.access
        .mockResolvedValueOnce(undefined) // macOS exists
        .mockRejectedValueOnce({ code: 'ENOENT' }); // _shared doesn't exist
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.readdir.mockResolvedValue(['macOS']);
      copyDirMock.mockResolvedValue(undefined);

      await linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS']);

      // 验证先删除再创建
      expect(fsMock.rm).toHaveBeenCalledWith('/project/3rdParty/libtest', {
        recursive: true,
        force: true,
      });
      expect(fsMock.mkdir).toHaveBeenCalledWith('/project/3rdParty/libtest', { recursive: true });
    });

    it('should cleanup and reject when all requested platform directories are missing from Store', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.access
        .mockRejectedValueOnce({ code: 'ENOENT' })
        .mockRejectedValueOnce({ code: 'ENOENT' });
      fsMock.symlink.mockResolvedValue(undefined);
      copyDirMock.mockResolvedValue(undefined);

      await expect(
        linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS', 'Win'])
      ).rejects.toThrow('Store 中没有任何可链接的平台目录');

      expect(fsMock.symlink).not.toHaveBeenCalled();
      expect(fsMock.rm).toHaveBeenCalledTimes(2);
      expect(fsMock.rm).toHaveBeenLastCalledWith('/project/3rdParty/libtest', {
        recursive: true,
        force: true,
      });
    });

    it('should cleanup on symlink failure', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.access
        .mockResolvedValueOnce(undefined) // macOS exists
        .mockRejectedValueOnce({ code: 'ENOENT' }); // _shared doesn't exist
      fsMock.symlink.mockRejectedValue(new Error('symlink failed'));
      copyDirMock.mockResolvedValue(undefined);

      await expect(
        linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', ['macOS'])
      ).rejects.toThrow('symlink failed');

      // 验证失败后清理
      expect(fsMock.rm).toHaveBeenCalledTimes(2);
      expect(fsMock.rm).toHaveBeenLastCalledWith('/project/3rdParty/libtest', {
        recursive: true,
        force: true,
      });
    });

    it('should reject empty platforms array for platform library', async () => {
      const { linkLib } = await import('../../src/core/linker.js');

      await expect(
        linkLib('/project/3rdParty/libtest', '/store/libtest/abc123', [])
      ).rejects.toThrow('平台库没有可链接的平台');

      expect(fsMock.rm).not.toHaveBeenCalled();
      expect(fsMock.mkdir).not.toHaveBeenCalled();
      expect(fsMock.symlink).not.toHaveBeenCalled();
    });
  });

  describe('cleanupEmptyLocalDirectory', () => {
    it('should remove empty regular directory', async () => {
      const { cleanupEmptyLocalDirectory } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({
        isDirectory: () => true,
        isSymbolicLink: () => false,
      });
      fsMock.readdir.mockResolvedValue([]);
      fsMock.rm.mockResolvedValue(undefined);

      await expect(cleanupEmptyLocalDirectory('/project/3rdParty/libtest')).resolves.toBe(true);

      expect(fsMock.rm).toHaveBeenCalledWith('/project/3rdParty/libtest', {
        recursive: true,
        force: true,
      });
    });

    it('should return false when path does not exist', async () => {
      const { cleanupEmptyLocalDirectory } = await import('../../src/core/linker.js');

      fsMock.lstat.mockRejectedValue({ code: 'ENOENT' });

      await expect(cleanupEmptyLocalDirectory('/project/3rdParty/libtest')).resolves.toBe(false);

      expect(fsMock.readdir).not.toHaveBeenCalled();
      expect(fsMock.rm).not.toHaveBeenCalled();
    });

    it('should keep non-empty regular directory', async () => {
      const { cleanupEmptyLocalDirectory } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({
        isDirectory: () => true,
        isSymbolicLink: () => false,
      });
      fsMock.readdir.mockResolvedValue(['android']);

      await expect(cleanupEmptyLocalDirectory('/project/3rdParty/libtest')).resolves.toBe(false);

      expect(fsMock.rm).not.toHaveBeenCalled();
    });

    it('should keep symbolic link', async () => {
      const { cleanupEmptyLocalDirectory } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({
        isDirectory: () => true,
        isSymbolicLink: () => true,
      });

      await expect(cleanupEmptyLocalDirectory('/project/3rdParty/libtest')).resolves.toBe(false);

      expect(fsMock.readdir).not.toHaveBeenCalled();
      expect(fsMock.rm).not.toHaveBeenCalled();
    });
  });

  describe('cleanupLocalExtraPlatforms', () => {
    it('backs up each extra platform before removing it', async () => {
      const { cleanupLocalExtraPlatforms } = await import('../../src/core/linker.js');
      const beforeRemove = vi.fn().mockResolvedValue(undefined);
      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => false });
      fsMock.readdir.mockResolvedValue([
        { name: 'macOS', isDirectory: () => false },
        { name: 'iOS', isDirectory: () => true },
        { name: 'README.md', isDirectory: () => false },
      ]);
      fsMock.rm.mockResolvedValue(undefined);

      await cleanupLocalExtraPlatforms('/project/lib', ['macOS'], beforeRemove);

      expect(beforeRemove).toHaveBeenCalledTimes(1);
      expect(beforeRemove).toHaveBeenCalledWith('/project/lib/iOS');
      expect(fsMock.rm).toHaveBeenCalledWith('/project/lib/iOS', {
        recursive: true,
        force: true,
      });
    });
  });

  describe('isValidLink', () => {
    it('should return true for valid symlink with existing target', async () => {
      const { isValidLink } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true });
      fsMock.stat.mockResolvedValue({}); // target exists

      expect(await isValidLink('/project/3rdparty/mylib')).toBe(true);
    });

    it('should return false for broken symlink (target missing)', async () => {
      const { isValidLink } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true });
      fsMock.stat.mockRejectedValue({ code: 'ENOENT' }); // target missing

      expect(await isValidLink('/project/3rdparty/mylib')).toBe(false);
    });

    it('should return false for non-symlink path', async () => {
      const { isValidLink } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => false });

      expect(await isValidLink('/project/3rdparty/mylib')).toBe(false);
    });

    it('should return false for non-existent path', async () => {
      const { isValidLink } = await import('../../src/core/linker.js');

      fsMock.lstat.mockRejectedValue({ code: 'ENOENT' });

      expect(await isValidLink('/project/3rdparty/mylib')).toBe(false);
    });

    it('should propagate permission failures instead of reporting a broken link', async () => {
      const { isValidLink } = await import('../../src/core/linker.js');
      fsMock.lstat.mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );

      await expect(isValidLink('/project/inaccessible')).rejects.toThrow('permission denied');
    });
  });

  describe('getPathStatus', () => {
    it('should return linked for correct symlink', async () => {
      const { getPathStatus } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true, isDirectory: () => false });
      fsMock.stat.mockResolvedValue({}); // target exists
      fsMock.readlink.mockResolvedValue('/store/mylib/abc123/macOS');

      const status = await getPathStatus('/project/3rdparty/mylib', '/store/mylib/abc123/macOS');

      expect(status).toBe('linked');
    });

    it('should return wrong_link for incorrect symlink', async () => {
      const { getPathStatus } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true, isDirectory: () => false });
      fsMock.stat.mockResolvedValue({}); // target exists
      fsMock.readlink.mockResolvedValue('/store/mylib/abc123/iOS');

      const status = await getPathStatus('/project/3rdparty/mylib', '/store/mylib/abc123/macOS');

      expect(status).toBe('wrong_link');
    });

    it('should return broken_link for symlink with missing target', async () => {
      const { getPathStatus } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true, isDirectory: () => false });
      fsMock.stat.mockRejectedValue({ code: 'ENOENT' }); // target does NOT exist

      const status = await getPathStatus('/project/3rdparty/mylib', '/store/mylib/abc123/macOS');

      expect(status).toBe('broken_link');
    });

    it('should return directory for regular directory', async () => {
      const { getPathStatus } = await import('../../src/core/linker.js');

      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => false, isDirectory: () => true });

      const status = await getPathStatus('/project/3rdparty/mylib', '/store/mylib/abc123/macOS');

      expect(status).toBe('directory');
    });

    it('should return missing for non-existent path', async () => {
      const { getPathStatus } = await import('../../src/core/linker.js');

      fsMock.lstat.mockRejectedValue({ code: 'ENOENT' });

      const status = await getPathStatus('/project/3rdparty/mylib', '/store/mylib/abc123/macOS');

      expect(status).toBe('missing');
    });

    it('should propagate I/O failures instead of reporting a missing path', async () => {
      const { getPathStatus } = await import('../../src/core/linker.js');
      fsMock.lstat.mockRejectedValue(
        Object.assign(new Error('input/output error'), { code: 'EIO' })
      );

      await expect(getPathStatus('/project/inaccessible', '/store/target')).rejects.toThrow(
        'input/output error'
      );
    });
  });

  describe('linkGeneral', () => {
    it('should create symlink for entire directory', async () => {
      const { linkGeneral } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.symlink.mockResolvedValue(undefined);

      await linkGeneral('/project/3rdparty/eigen', '/store/eigen/abc123/_shared');

      expect(fsMock.rm).toHaveBeenCalledWith('/project/3rdparty/eigen', {
        recursive: true,
        force: true,
      });
      expect(fsMock.symlink).toHaveBeenCalledWith(
        '/store/eigen/abc123/_shared',
        '/project/3rdparty/eigen',
        'dir'
      );
    });

    it('should replace existing directory with symlink', async () => {
      const { linkGeneral } = await import('../../src/core/linker.js');

      fsMock.rm.mockResolvedValue(undefined);
      fsMock.symlink.mockResolvedValue(undefined);

      // 模拟已存在目录
      await linkGeneral('/project/3rdparty/eigen', '/store/eigen/abc123/_shared');

      // 应该先删除旧目录
      expect(fsMock.rm).toHaveBeenCalledWith('/project/3rdparty/eigen', {
        recursive: true,
        force: true,
      });

      // 然后创建符号链接
      expect(fsMock.symlink).toHaveBeenCalledWith(
        '/store/eigen/abc123/_shared',
        '/project/3rdparty/eigen',
        'dir'
      );
    });

    it('should use junction on Windows', async () => {
      // 重新设置 mock 以使用 Windows
      vi.resetModules();

      // 临时修改 isWindows 返回值
      vi.doMock('../../src/core/platform.js', () => ({
        isWindows: vi.fn(() => true),
        isPlatformDir: vi.fn((name: string) => ['macOS', 'iOS'].includes(name)),
        normalizePlatformValue: vi.fn((name: string) => name),
        KNOWN_PLATFORM_VALUES: [
          'macOS',
          'macOS-asan',
          'Win',
          'iOS',
          'iOS-asan',
          'android',
          'android-asan',
          'android-hwasan',
          'ubuntu',
          'wasm',
          'ohos',
        ],
      }));

      const fs = await import('fs/promises');
      const fsMockWin = fs.default as typeof fsMock;
      fsMockWin.rm.mockResolvedValue(undefined);
      fsMockWin.symlink.mockResolvedValue(undefined);

      const { linkGeneral } = await import('../../src/core/linker.js');

      await linkGeneral('/project/3rdparty/eigen', '/store/eigen/abc123/_shared');

      expect(fsMockWin.symlink).toHaveBeenCalledWith(
        '/store/eigen/abc123/_shared',
        '/project/3rdparty/eigen',
        'junction'
      );
    });
  });

  describe('cleanupLocalExtraPlatforms', () => {
    it('should ignore a missing local directory', async () => {
      const { cleanupLocalExtraPlatforms } = await import('../../src/core/linker.js');
      fsMock.lstat.mockRejectedValue({ code: 'ENOENT' });

      await expect(
        cleanupLocalExtraPlatforms('/project/3rdparty/libMissing', ['macOS'])
      ).resolves.toBeUndefined();
      expect(fsMock.readdir).not.toHaveBeenCalled();
    });

    it('should propagate transaction preparation failures', async () => {
      const { cleanupLocalExtraPlatforms } = await import('../../src/core/linker.js');
      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => false });
      fsMock.readdir.mockResolvedValue([
        { name: 'macOS', isDirectory: () => true },
        { name: 'iOS', isDirectory: () => true },
      ]);
      const beforeRemove = vi.fn().mockRejectedValue(new Error('transaction save failed'));

      await expect(
        cleanupLocalExtraPlatforms('/project/3rdparty/libA', ['macOS'], beforeRemove)
      ).rejects.toThrow('transaction save failed');
      expect(beforeRemove).toHaveBeenCalledWith('/project/3rdparty/libA/iOS');
      expect(fsMock.rm).not.toHaveBeenCalled();
    });
  });
});
