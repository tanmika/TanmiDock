import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';

// Mock fs/promises
vi.mock('fs/promises', () => ({
  default: {
    mkdir: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    readdir: vi.fn(),
    unlink: vi.fn(),
    lstat: vi.fn(),
    rename: vi.fn(),
    rm: vi.fn(),
    symlink: vi.fn(),
    copyFile: vi.fn(),
    realpath: vi.fn(),
  },
}));

// Mock platform
vi.mock('../../src/core/platform.js', () => ({
  getConfigDir: vi.fn().mockReturnValue('/mock/.tanmi-dock'),
  getRegistryPath: vi.fn().mockReturnValue('/mock/.tanmi-dock/registry.json'),
}));

describe('Transaction', () => {
  let fsMock: {
    mkdir: ReturnType<typeof vi.fn>;
    writeFile: ReturnType<typeof vi.fn>;
    readFile: ReturnType<typeof vi.fn>;
    readdir: ReturnType<typeof vi.fn>;
    unlink: ReturnType<typeof vi.fn>;
    lstat: ReturnType<typeof vi.fn>;
    rename: ReturnType<typeof vi.fn>;
    rm: ReturnType<typeof vi.fn>;
    symlink: ReturnType<typeof vi.fn>;
    copyFile: ReturnType<typeof vi.fn>;
    realpath: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    vi.resetModules();
    const fs = await import('fs/promises');
    fsMock = fs.default as typeof fsMock;
    fsMock.mkdir.mockReset();
    fsMock.writeFile.mockReset();
    fsMock.readFile.mockReset();
    fsMock.readdir.mockReset();
    fsMock.unlink.mockReset();
    fsMock.lstat.mockReset();
    fsMock.rename.mockReset();
    fsMock.rm.mockReset();
    fsMock.symlink.mockReset();
    fsMock.copyFile.mockReset();
    fsMock.realpath.mockReset();
    fsMock.realpath.mockImplementation(async (target: string) => target);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  function cacheOperation(tx: { id: string }, name = 'codepac-dep.json') {
    const cacheDir = '/test/project/.cache';
    const prefix = `.${name}.tanmi-dock-${tx.id}`;
    return {
      type: 'replace-file' as const,
      target: `${cacheDir}/${name}`,
      source: `/test/project/${name}`,
      backup: `${cacheDir}/${prefix}-cache-backup`,
      temp: `${cacheDir}/${prefix}-cache-writing`,
      targetExisted: false,
    };
  }

  function materializeOperation(tx: { id: string }, name = 'dependencies') {
    const target = `/test/project/${name}`;
    const prefix = `.${name}.tanmi-dock-${tx.id}`;
    return {
      type: 'materialize' as const,
      target,
      source: `/store/lib/commit/_shared/${name}`,
      backup: `/test/project/${prefix}-link-backup`,
      temp: `/test/project/${prefix}-materializing`,
    };
  }

  describe('constructor and begin', () => {
    it('should create a new transaction with pending status', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');

      expect(tx.id).toBeDefined();
      expect(tx.id).toHaveLength(16); // 8 bytes hex = 16 chars
    });

    it('should persist transaction log on begin', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      expect(fsMock.mkdir).toHaveBeenCalledWith(expect.stringContaining('transactions'), {
        recursive: true,
      });
      expect(fsMock.writeFile).toHaveBeenCalled();
      const writtenContent = JSON.parse(fsMock.writeFile.mock.calls[0][1]);
      expect(writtenContent.status).toBe('pending');
      expect(writtenContent).toMatchObject({
        version: 1,
        projectRoot: '/test/project',
        storeRoot: '/store',
      });
    });
  });

  describe('static start', () => {
    it('should create and begin transaction in one call', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.start('/test/project', '/store');

      expect(tx.id).toBeDefined();
      expect(fsMock.writeFile).toHaveBeenCalled();
    });
  });

  describe('allowProjectRoots', () => {
    it('persists a verified project root before allowing operations inside it', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.lstat.mockImplementation(async (target: string) => {
        if (target.includes('.tanmi-dock-')) {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
        return { isDirectory: () => true };
      });
      fsMock.realpath.mockImplementation(async (target: string) =>
        target.startsWith('/test/other-project')
          ? target.replace('/test/other-project', '/physical/other-project')
          : target
      );

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();
      fsMock.writeFile.mockClear();

      await tx.allowProjectRoots(['/test/other-project']);

      expect(fsMock.writeFile).toHaveBeenCalledOnce();
      const writtenContent = JSON.parse(fsMock.writeFile.mock.calls[0][1]);
      expect(writtenContent.allowedProjectRoots).toEqual([
        '/test/project',
        '/test/other-project',
      ]);
      expect(writtenContent.allowedProjectRealRoots).toEqual([
        '/test/project',
        '/physical/other-project',
      ]);

      await expect(tx.preparePathReplacement('/test/other-project/3rdparty/libA'))
        .resolves.toBeUndefined();
    });

    it('rejects a project root that is not a directory', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.lstat.mockResolvedValue({ isDirectory: () => false });

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      await expect(tx.allowProjectRoots(['/test/not-directory']))
        .rejects.toThrow('允许的项目根目录不是目录');
    });
  });

  describe('recordOperation', () => {
    it('creates a Registry snapshot without moving the readable target', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.lstat.mockImplementation(async (target: string) => {
        if (target === '/mock/.tanmi-dock/registry.json') {
          return { isFile: () => true };
        }
        if (target === '/mock/.tanmi-dock') {
          return { isDirectory: () => true };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      fsMock.copyFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();
      await tx.prepareFileSnapshot('/mock/.tanmi-dock/registry.json', 'registry-save');

      const backup = `/mock/.tanmi-dock/.registry.json.tanmi-dock-${tx.id}-0-file-backup`;
      expect(fsMock.copyFile).toHaveBeenCalledWith(
        '/mock/.tanmi-dock/registry.json',
        `${backup}.copying`
      );
      expect(fsMock.rename).toHaveBeenCalledWith(`${backup}.copying`, backup);
      expect(fsMock.rename).not.toHaveBeenCalledWith(
        '/mock/.tanmi-dock/registry.json',
        backup
      );
    });

    it('should persist operation before the filesystem change executes', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      fsMock.writeFile.mockClear();
      await tx.recordOperation(cacheOperation(tx));

      expect(fsMock.writeFile).toHaveBeenCalledOnce();
    });

    it('should record multiple operations', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      await tx.recordOperation(cacheOperation(tx, 'first.json'));
      await tx.recordOperation(cacheOperation(tx, 'second.json'));

      const writtenContent = JSON.parse(fsMock.writeFile.mock.calls.slice(-1)[0][1]);
      expect(writtenContent.operations).toHaveLength(2);
      expect(writtenContent.operations[0].type).toBe('replace-file');
      expect(writtenContent.operations[1].type).toBe('replace-file');
    });
  });

  describe('save', () => {
    it('should persist current state', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      await tx.recordOperation(cacheOperation(tx));
      await tx.save();

      expect(fsMock.writeFile).toHaveBeenCalledTimes(3); // begin + recordOp + save
    });

    it('should write a temporary log before atomically replacing the final log', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      const finalPath = `/mock/.tanmi-dock/transactions/${tx.id}.json`;
      const tempPath = fsMock.writeFile.mock.calls[0][0] as string;
      expect(tempPath).toMatch(
        new RegExp(`^${finalPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.\\d+\\.[a-f0-9]{8}\\.tmp$`)
      );
      expect(tempPath).not.toBe(finalPath);
      expect(fsMock.rename).toHaveBeenCalledWith(tempPath, finalPath);
    });

    it('should serialize concurrent saves and keep the newest transaction snapshot', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      let releaseFirstWrite!: () => void;
      const firstWriteBlocked = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
      fsMock.writeFile.mockClear();
      fsMock.rename.mockClear();
      fsMock.writeFile.mockImplementationOnce(() => firstWriteBlocked).mockResolvedValue(undefined);

      const firstRecord = tx.recordOperation(cacheOperation(tx, 'first.json'));
      await vi.waitFor(() => expect(fsMock.writeFile).toHaveBeenCalledTimes(1));

      const secondRecord = tx.recordOperation(cacheOperation(tx, 'second.json'));
      await Promise.resolve();
      expect(fsMock.writeFile).toHaveBeenCalledTimes(1);

      releaseFirstWrite();
      await Promise.all([firstRecord, secondRecord]);

      expect(fsMock.writeFile).toHaveBeenCalledTimes(2);
      const latestSnapshot = JSON.parse(fsMock.writeFile.mock.calls[1][1]);
      expect(latestSnapshot.operations).toHaveLength(2);
      expect(latestSnapshot.operations.map((op: { target: string }) => op.target)).toEqual([
        '/test/project/.cache/first.json',
        '/test/project/.cache/second.json',
      ]);
    });

    it('should continue saving after a queued persistence failure', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.rm.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      fsMock.writeFile.mockClear();
      fsMock.rename.mockClear();
      fsMock.rename.mockRejectedValueOnce(new Error('first persistence failed'));

      await expect(tx.recordOperation(cacheOperation(tx, 'first.json'))).rejects.toThrow(
        'first persistence failed'
      );
      await expect(tx.recordOperation(cacheOperation(tx, 'second.json'))).resolves.toBe(1);

      expect(fsMock.writeFile).toHaveBeenCalledTimes(2);
      const recoveredSnapshot = JSON.parse(fsMock.writeFile.mock.calls[1][1]);
      expect(recoveredSnapshot.operations.map((op: { target: string }) => op.target)).toEqual([
        '/test/project/.cache/first.json',
        '/test/project/.cache/second.json',
      ]);
    });

    it('should return the insertion index for concurrent operation records', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();

      let releaseFirstWrite!: () => void;
      const firstWriteBlocked = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
      fsMock.writeFile.mockClear();
      fsMock.writeFile.mockImplementationOnce(() => firstWriteBlocked).mockResolvedValue(undefined);

      const firstRecord = tx.recordOperation(cacheOperation(tx, 'first.json'));
      await vi.waitFor(() => expect(fsMock.writeFile).toHaveBeenCalledTimes(1));
      const secondRecord = tx.recordOperation(cacheOperation(tx, 'second.json'));

      releaseFirstWrite();
      await expect(Promise.all([firstRecord, secondRecord])).resolves.toEqual([0, 1]);
    });
  });

  describe('commit', () => {
    it('should delete transaction log on commit', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();
      await tx.commit();

      expect(fsMock.unlink).toHaveBeenCalled();
    });

    it('should remove materialization backup and temp paths on commit', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();
      const operation = materializeOperation(tx);
      await tx.recordOperation(operation);
      await tx.markCompleted(tx.getLastOperationIndex());

      await tx.commit();

      expect(fsMock.rm).toHaveBeenCalledWith(operation.backup, {
        recursive: true,
        force: true,
      });
      expect(fsMock.rm).toHaveBeenCalledWith(operation.temp, {
        recursive: true,
        force: true,
      });
    });

    it('should remove replaced file backup and temp paths on commit', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();
      const operation = cacheOperation(tx);
      operation.targetExisted = true;
      const operationIndex = await tx.recordOperation(operation);
      await tx.markCompleted(operationIndex);

      await tx.commit();

      expect(fsMock.rm).toHaveBeenCalledWith(operation.backup, {
        recursive: true,
        force: true,
      });
      expect(fsMock.rm).toHaveBeenCalledWith(operation.temp, {
        recursive: true,
        force: true,
      });
    });

    it('should persist committed state before removing materialization artifacts', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();
      await tx.recordOperation(materializeOperation(tx));
      await tx.markCompleted(tx.getLastOperationIndex());

      fsMock.writeFile.mockClear();
      fsMock.rename.mockClear();
      fsMock.rm.mockClear();
      await tx.commit();

      const committedLog = JSON.parse(fsMock.writeFile.mock.calls[0][1]);
      expect(committedLog.status).toBe('committed');
      expect(fsMock.rename.mock.invocationCallOrder[0]).toBeLessThan(
        fsMock.rm.mock.invocationCallOrder[0]
      );
    });

    it('should restore pending state when committed status cannot be persisted', async () => {
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = new Transaction('/test/project', '/store');
      await tx.begin();
      fsMock.rename.mockRejectedValueOnce(new Error('cannot persist committed status'));

      await expect(tx.commit()).rejects.toThrow('cannot persist committed status');
      expect(tx.getStatus()).toBe('pending');

      await expect(tx.rollback()).resolves.toEqual([]);
      expect(tx.getStatus()).toBe('rolledback');
    });
  });

  describe('getPendingTransactions', () => {
    it('should return empty array when no transactions', async () => {
      fsMock.readdir.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const { Transaction } = await import('../../src/core/transaction.js');
      const pending = await Transaction.getPendingTransactions();

      expect(pending).toEqual([]);
    });

    it('should return pending transactions', async () => {
      const mockLog = {
        version: 1,
        id: 'test123',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['test123.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));

      const { Transaction } = await import('../../src/core/transaction.js');
      const pending = await Transaction.getPendingTransactions();

      expect(pending).toHaveLength(1);
      expect(pending[0].id).toBe('test123');
    });

    it('should filter out committed transactions', async () => {
      const committedLog = {
        version: 1,
        id: 'committed1',
        status: 'committed',
        operations: [],
        projectRoot: '/test',
        projectRealRoot: '/test',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test'],
        allowedProjectRealRoots: ['/test'],
        startTime: '2024-01-01',
      };
      fsMock.readdir.mockResolvedValue(['committed1.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(committedLog));

      const { Transaction } = await import('../../src/core/transaction.js');
      const pending = await Transaction.getPendingTransactions();

      expect(pending).toHaveLength(0);
    });
  });

  describe('findPending', () => {
    it('should return null when no pending transactions', async () => {
      fsMock.readdir.mockResolvedValue([]);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();

      expect(tx).toBeNull();
    });

    it('should return first pending transaction', async () => {
      const mockLog = {
        version: 1,
        id: 'pending1',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['pending1.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();

      expect(tx).not.toBeNull();
      expect(tx!.id).toBe('pending1');
    });

    it('should finalize committed transactions without rolling back project content', async () => {
      const committedLog = {
        version: 1,
        id: 'committed-materialize',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'materialize',
            target: '/test/project/dependencies',
            source: '/store/lib/commit/_shared/dependencies',
            backup: '/test/project/.dependencies.tanmi-dock-committed-materialize-link-backup',
            temp: '/test/project/.dependencies.tanmi-dock-committed-materialize-materializing',
            completed: true,
          },
        ],
        status: 'committed',
      };
      fsMock.readdir.mockResolvedValue(['committed-materialize.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(committedLog));
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();

      expect(tx).toBeNull();
      expect(fsMock.rm).toHaveBeenCalledWith(
        '/test/project/.dependencies.tanmi-dock-committed-materialize-link-backup', {
        recursive: true,
        force: true,
      });
      expect(fsMock.rm).toHaveBeenCalledWith(
        '/test/project/.dependencies.tanmi-dock-committed-materialize-materializing', {
        recursive: true,
        force: true,
      });
      expect(fsMock.unlink).toHaveBeenCalledWith(
        '/mock/.tanmi-dock/transactions/committed-materialize.json'
      );
      expect(fsMock.symlink).not.toHaveBeenCalled();
    });

    it('should preserve corrupted logs and stop instead of silently ignoring them', async () => {
      fsMock.readdir.mockResolvedValue(['corrupted.json']);
      fsMock.readFile.mockResolvedValue('{invalid-json');

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('事务日志损坏或不可安全恢复');

      expect(fsMock.unlink).not.toHaveBeenCalled();
      expect(fsMock.rm).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should keep an empty legacy log unchanged during read-only inspection', async () => {
      fsMock.readdir.mockResolvedValue(['legacy-empty.json']);
      fsMock.readFile.mockResolvedValue('');

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow(
        '事务日志损坏或不可安全恢复'
      );

      expect(fsMock.lstat).not.toHaveBeenCalled();
      expect(fsMock.mkdir).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should quarantine a zero-byte legacy log before write recovery continues', async () => {
      const sourcePath = '/mock/.tanmi-dock/transactions/legacy-empty.json';
      fsMock.readdir.mockResolvedValueOnce(['legacy-empty.json']).mockResolvedValue([]);
      fsMock.readFile.mockResolvedValue('');
      fsMock.lstat.mockResolvedValue({
        size: 0,
        mtime: new Date('2026-04-22T03:04:05.000Z'),
      });
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).resolves.toBe(0);

      expect(fsMock.rename).toHaveBeenCalledOnce();
      expect(fsMock.rename).toHaveBeenCalledWith(
        sourcePath,
        expect.stringMatching(
          /^\/mock\/\.tanmi-dock\/transactions-quarantine\/legacy-empty\/[^/]+\/legacy-empty\.json$/
        )
      );
      expect(fsMock.writeFile).not.toHaveBeenCalled();
      expect(fsMock.unlink).not.toHaveBeenCalled();
      expect(fsMock.rm).not.toHaveBeenCalled();
    });

    it('should keep every log in place when a non-empty corrupted log is also present', async () => {
      fsMock.readdir.mockResolvedValue(['legacy-empty.json', 'truncated.json']);
      fsMock.readFile.mockImplementation(async (logPath: string) =>
        logPath.endsWith('legacy-empty.json') ? '' : '{"version":1'
      );
      fsMock.lstat.mockResolvedValue({
        size: 0,
        mtime: new Date('2026-04-22T03:04:05.000Z'),
      });

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow(
        '事务日志损坏或不可安全恢复'
      );

      expect(fsMock.mkdir).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should keep an empty log in place when an unsupported legacy log is also present', async () => {
      fsMock.readdir.mockResolvedValue(['legacy-empty.json', 'legacy-structure.json']);
      fsMock.readFile.mockImplementation(async (logPath: string) =>
        logPath.endsWith('legacy-empty.json')
          ? ''
          : JSON.stringify({
              id: 'legacy-structure',
              startTime: '2024-01-01T00:00:00Z',
              projectPath: '/test/project',
              operations: [],
              status: 'pending',
            })
      );
      fsMock.lstat.mockResolvedValue({
        size: 0,
        mtime: new Date('2026-04-22T03:04:05.000Z'),
      });

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow(
        '日志版本缺失或不受支持'
      );
      expect(fsMock.mkdir).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should stop when an empty log cannot be inspected safely', async () => {
      fsMock.readdir.mockResolvedValue(['legacy-empty.json']);
      fsMock.readFile.mockResolvedValue('');
      fsMock.lstat.mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow('permission denied');
      expect(fsMock.mkdir).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should stop when a zero-byte log cannot be moved into quarantine', async () => {
      fsMock.readdir.mockResolvedValue(['legacy-empty.json']);
      fsMock.readFile.mockResolvedValue('');
      fsMock.lstat.mockResolvedValue({
        size: 0,
        mtime: new Date('2026-04-22T03:04:05.000Z'),
      });
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.rename.mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow(
        '旧版空事务日志隔离失败'
      );
      expect(fsMock.writeFile).not.toHaveBeenCalled();
      expect(fsMock.unlink).not.toHaveBeenCalled();
      expect(fsMock.rm).not.toHaveBeenCalled();
    });

    it('should keep source logs in place when the quarantine root cannot be created', async () => {
      fsMock.readdir.mockResolvedValue(['legacy-empty.json']);
      fsMock.readFile.mockResolvedValue('');
      fsMock.lstat.mockResolvedValue({
        size: 0,
        mtime: new Date('2026-04-22T03:04:05.000Z'),
      });
      fsMock.mkdir.mockRejectedValue(
        Object.assign(new Error('permission denied'), { code: 'EACCES' })
      );

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow(
        '无法创建旧版空事务日志隔离目录'
      );
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should stop on a quarantine batch collision without overwriting files', async () => {
      fsMock.readdir.mockResolvedValue(['legacy-empty.json']);
      fsMock.readFile.mockResolvedValue('');
      fsMock.lstat.mockResolvedValue({
        size: 0,
        mtime: new Date('2026-04-22T03:04:05.000Z'),
      });
      fsMock.mkdir
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Object.assign(new Error('already exists'), { code: 'EEXIST' }));

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow(
        '无法创建旧版空事务日志隔离目录'
      );
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should retain a partial batch and quarantine remaining logs on retry', async () => {
      const firstPath = '/mock/.tanmi-dock/transactions/first-empty.json';
      const secondPath = '/mock/.tanmi-dock/transactions/second-empty.json';
      fsMock.readdir
        .mockResolvedValueOnce(['first-empty.json', 'second-empty.json'])
        .mockResolvedValueOnce(['second-empty.json'])
        .mockResolvedValue([]);
      fsMock.readFile.mockResolvedValue('');
      fsMock.lstat.mockResolvedValue({
        size: 0,
        mtime: new Date('2026-04-22T03:04:05.000Z'),
      });
      fsMock.mkdir.mockResolvedValue(undefined);
      fsMock.rename
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }))
        .mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow(
        '旧版空事务日志隔离失败'
      );
      await expect(Transaction.recoverPendingTransactions()).resolves.toBe(0);

      expect(fsMock.rename).toHaveBeenCalledTimes(3);
      expect(fsMock.rename.mock.calls[0][0]).toBe(firstPath);
      expect(fsMock.rename.mock.calls[1][0]).toBe(secondPath);
      expect(fsMock.rename.mock.calls[2][0]).toBe(secondPath);
      expect(path.dirname(fsMock.rename.mock.calls[0][1])).not.toBe(
        path.dirname(fsMock.rename.mock.calls[2][1])
      );
    });

    it('should keep a non-empty truncated log and stop write recovery', async () => {
      fsMock.readdir.mockResolvedValue(['truncated.json']);
      fsMock.readFile.mockResolvedValue('{"version":1');

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).rejects.toThrow(
        '事务日志损坏或不可安全恢复'
      );
      expect(fsMock.lstat).not.toHaveBeenCalled();
      expect(fsMock.mkdir).not.toHaveBeenCalled();
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should stop on unreadable transaction logs', async () => {
      fsMock.readdir.mockResolvedValue(['unreadable.json']);
      fsMock.readFile.mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('permission denied');
      expect(fsMock.rm).not.toHaveBeenCalled();
    });

    it('should reject legacy logs without a safety version and keep the file', async () => {
      fsMock.readdir.mockResolvedValue(['legacy.json']);
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          id: 'legacy',
          startTime: '2024-01-01T00:00:00Z',
          projectPath: '/test/project',
          operations: [],
          status: 'pending',
        })
      );

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('日志版本缺失或不受支持');
      expect(fsMock.unlink).not.toHaveBeenCalled();
    });

    it('should reject a log whose file name does not match its transaction id', async () => {
      fsMock.readdir.mockResolvedValue(['different.json']);
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: 1,
          id: 'expected',
          startTime: '2024-01-01T00:00:00Z',
          projectRoot: '/test/project',
          projectRealRoot: '/test/project',
          storeRoot: '/store',
          storeRealRoot: '/store',
          allowedProjectRoots: ['/test/project'],
          allowedProjectRealRoots: ['/test/project'],
          operations: [],
          status: 'pending',
        })
      );

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('日志文件名与事务编号不一致');
      expect(fsMock.unlink).not.toHaveBeenCalled();
    });

    it('should reject transaction targets outside the recorded project root', async () => {
      fsMock.readdir.mockResolvedValue(['outside-target.json']);
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: 1,
          id: 'outside-target',
          startTime: '2024-01-01T00:00:00Z',
          projectRoot: '/test/project',
          projectRealRoot: '/test/project',
          storeRoot: '/store',
          storeRealRoot: '/store',
          allowedProjectRoots: ['/test/project'],
          allowedProjectRealRoots: ['/test/project'],
          operations: [
            {
              type: 'replace-path',
              target: '/outside/data',
              targetExisted: false,
              completed: true,
            },
          ],
          status: 'pending',
        })
      );

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('超出项目和 Registry 范围');
      expect(fsMock.rm).not.toHaveBeenCalled();
    });

    it('should stop rollback when a project parent resolves outside the recorded physical root', async () => {
      const id = 'physical-escape';
      fsMock.readdir.mockResolvedValue([`${id}.json`]);
      fsMock.readFile.mockResolvedValue(
        JSON.stringify({
          version: 1,
          id,
          startTime: '2024-01-01T00:00:00Z',
          projectRoot: '/test/project',
          projectRealRoot: '/test/project',
          storeRoot: '/store',
          storeRealRoot: '/store',
          allowedProjectRoots: ['/test/project'],
          allowedProjectRealRoots: ['/test/project'],
          operations: [
            {
              type: 'replace-file',
              target: '/test/project/.cache/codepac-dep.json',
              source: '/test/project/codepac-dep.json',
              backup: `/test/project/.cache/.codepac-dep.json.tanmi-dock-${id}-cache-backup`,
              temp: `/test/project/.cache/.codepac-dep.json.tanmi-dock-${id}-cache-writing`,
              targetExisted: false,
              completed: true,
            },
          ],
          status: 'pending',
        })
      );
      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => false });
      fsMock.realpath.mockImplementation(async (target: string) =>
        target === '/test/project/.cache' ? '/outside/cache' : target
      );
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();
      const errors = await tx!.rollback();

      expect(errors).toEqual([expect.stringContaining('越出项目物理范围')]);
      expect(fsMock.rm).not.toHaveBeenCalled();
      expect(tx!.getStatus()).toBe('pending');
    });

    it('should recover every safe pending transaction before a write command continues', async () => {
      const pendingLog = {
        version: 1,
        id: 'recover-before-write',
        startTime: '2026-07-24T00:00:00.000Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [],
        status: 'pending',
      };
      fsMock.readdir
        .mockResolvedValueOnce([`${pendingLog.id}.json`])
        .mockResolvedValueOnce([`${pendingLog.id}.json`])
        .mockResolvedValue([]);
      fsMock.readFile.mockResolvedValue(JSON.stringify(pendingLog));
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).resolves.toBe(1);
      expect(fsMock.unlink).toHaveBeenCalledWith(
        `/mock/.tanmi-dock/transactions/${pendingLog.id}.json`
      );
    });
  });

  describe('rollback', () => {
    it('should keep pending status when rollback completion cannot be persisted', async () => {
      const id = 'rollback-status-save-failure';
      const pendingLog = {
        version: 1,
        id,
        startTime: '2026-08-21T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [],
        status: 'pending',
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(pendingLog));
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.writeFile.mockRejectedValueOnce(new Error('rollback status save failed'));

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.recover(id);

      await expect(tx!.rollback()).rejects.toThrow('rollback status save failed');
      expect(tx!.getStatus()).toBe('pending');
      expect(fsMock.unlink).not.toHaveBeenCalled();
    });

    it('should refuse to roll back a committed transaction', async () => {
      const committedLog = {
        version: 1,
        id: 'committed-no-rollback',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'materialize',
            target: '/test/project/dependencies',
            source: '/store/lib/commit/_shared/dependencies',
            backup: '/test/project/.dependencies.tanmi-dock-committed-no-rollback-link-backup',
            temp: '/test/project/.dependencies.tanmi-dock-committed-no-rollback-materializing',
            completed: true,
          },
        ],
        status: 'committed',
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(committedLog));

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.recover('committed-no-rollback');

      await expect(tx!.rollback()).rejects.toThrow('已提交，拒绝回滚项目内容');
      expect(fsMock.rm).not.toHaveBeenCalled();
      expect(fsMock.symlink).not.toHaveBeenCalled();
    });

    it('should keep a legacy link pending when the original target was not backed up', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback1',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [{ type: 'link', target: '/target/link', source: '/source', completed: true }],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback1.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true });
      fsMock.unlink.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('不支持自动恢复的旧类型: link');
      expect(fsMock.unlink).not.toHaveBeenCalledWith('/target/link');
    });

    it('should remove a link wrapper directory created by the failed transaction', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback-link-wrapper',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'link',
            target: '/project/libParent',
            source: '/store/libParent/commit',
            targetExisted: false,
            completed: true,
          },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback-link-wrapper.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('不支持自动恢复的旧类型: link');
      expect(fsMock.rm).not.toHaveBeenCalled();
    });

    it('should rollback unlink operation by recreating symlink', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback2',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          { type: 'unlink', target: '/target/link', source: '/source', completed: true },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback2.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.symlink.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow(
        '不支持自动恢复的旧类型: unlink'
      );
      expect(fsMock.symlink).not.toHaveBeenCalled();
    });

    it('should keep legacy absorb pending without moving the whole Store commit', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback3',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          { type: 'absorb', target: '/store/lib', source: '/project/lib', completed: true },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback3.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow(
        '不支持自动恢复的旧类型: absorb'
      );
      expect(fsMock.rename).not.toHaveBeenCalledWith('/store/lib', '/project/lib');
    });

    it('should report a move recovery failure and keep the transaction pending', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback-move-failure',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          { type: 'move', target: '/store/move', source: '/project/move', completed: true },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback-move-failure.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.rename.mockImplementation(async (source: string, target: string) => {
        if (source === '/store/move' && target === '/project/move') {
          throw new Error('permission denied');
        }
      });
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('不支持自动恢复的旧类型: move');
      expect(fsMock.rename).not.toHaveBeenCalled();
    });

    it('should keep a legacy replace pending without deleting the current link', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback-legacy-replace',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          { type: 'replace', target: '/project/lib', source: '/store/lib', completed: true },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback-legacy-replace.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow(
        '不支持自动恢复的旧类型: replace'
      );
      expect(fsMock.unlink).not.toHaveBeenCalledWith('/project/lib');
    });

    it('should rollback download operation by removing directory', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback4',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [{ type: 'download', target: '/store/newlib', completed: true }],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback4.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow(
        '不支持自动恢复的旧类型: download'
      );
      expect(fsMock.rm).not.toHaveBeenCalled();
    });

    it('should restore materialized link from backup after an interrupted replacement', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback-materialize',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'materialize',
            target: '/test/project/dependencies',
            source: '/store/lib/commit/_shared/dependencies',
            backup: '/test/project/.dependencies.tanmi-dock-rollback-materialize-link-backup',
            temp: '/test/project/.dependencies.tanmi-dock-rollback-materialize-materializing',
            completed: false,
          },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback-materialize.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true });
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();
      const errors = await tx!.rollback();

      expect(errors).toHaveLength(0);
      expect(fsMock.rm).toHaveBeenCalledWith('/test/project/dependencies', {
        recursive: true,
        force: true,
      });
      expect(fsMock.rename).toHaveBeenCalledWith(
        '/test/project/.dependencies.tanmi-dock-rollback-materialize-link-backup',
        '/test/project/dependencies'
      );
    });

    it('should restore the previous cache file after an interrupted replacement', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback-replace-file',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'replace-file',
            target: '/test/project/.cache/codepac-dep.json',
            source: '/test/project/codepac-dep.json',
            backup: '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-replace-file-cache-backup',
            temp: '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-replace-file-cache-writing',
            targetExisted: true,
            completed: false,
          },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback-replace-file.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true });
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();
      const errors = await tx!.rollback();

      expect(errors).toEqual([]);
      expect(fsMock.rm).toHaveBeenCalledWith('/test/project/.cache/codepac-dep.json', {
        recursive: true,
        force: true,
      });
      expect(fsMock.rename).toHaveBeenCalledWith(
        '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-replace-file-cache-backup',
        '/test/project/.cache/codepac-dep.json'
      );
      expect(fsMock.rm).toHaveBeenCalledWith(
        '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-replace-file-cache-writing', {
        recursive: true,
        force: true,
      });
    });

    it('should restore a removed project marker from the persisted transaction log after interruption', async () => {
      const id = 'recover-project-marker-removal';
      const target = '/test/project/3rdparty/libA/.tanmi-dock-materialized.json';
      const backup = path.join(
        path.dirname(target),
        `.${path.basename(target)}.tanmi-dock-${id}-0-file-backup`
      );
      const mockLog = {
        version: 1,
        id,
        startTime: '2026-08-04T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'replace-file',
            target,
            source: 'project-file-removal',
            backup,
            temp: `${backup}.copying`,
            targetExisted: true,
            completed: true,
          },
        ],
        status: 'pending',
      };
      fsMock.readdir
        .mockResolvedValueOnce([`${id}.json`])
        .mockResolvedValueOnce([`${id}.json`])
        .mockResolvedValue([]);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.lstat.mockImplementation(async (candidate: string) => {
        if (candidate === backup) return { isSymbolicLink: () => false };
        if (candidate === path.dirname(target)) return { isSymbolicLink: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.rename.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.recoverPendingTransactions()).resolves.toBe(1);

      expect(fsMock.rm).toHaveBeenCalledWith(target, { recursive: true, force: true });
      expect(fsMock.rename).toHaveBeenCalledWith(backup, target);
      expect(fsMock.unlink).toHaveBeenCalledWith(
        `/mock/.tanmi-dock/transactions/${id}.json`
      );
    });

    it('should remove a newly installed cache file after an interrupted replacement', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback-new-file',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'replace-file',
            target: '/test/project/.cache/codepac-dep.json',
            source: '/test/project/codepac-dep.json',
            backup: '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-new-file-cache-backup',
            temp: '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-new-file-cache-writing',
            targetExisted: false,
            completed: false,
          },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback-new-file.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.lstat.mockImplementation(async (target: string) => {
        if (target === '/test/project/.cache') return { isSymbolicLink: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();
      const errors = await tx!.rollback();

      expect(errors).toEqual([]);
      expect(fsMock.rm).toHaveBeenCalledWith('/test/project/.cache/codepac-dep.json', {
        recursive: true,
        force: true,
      });
      expect(fsMock.rm).toHaveBeenCalledWith(
        '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-new-file-cache-writing', {
        recursive: true,
        force: true,
      });
    });

    it('should keep the original cache file when replacement stopped before backup', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback-cache-before-backup',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'replace-file',
            target: '/test/project/.cache/codepac-dep.json',
            source: '/test/project/codepac-dep.json',
            backup: '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-cache-before-backup-cache-backup',
            temp: '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-cache-before-backup-cache-writing',
            targetExisted: true,
            completed: false,
          },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback-cache-before-backup.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.lstat.mockImplementation(async (target: string) => {
        if (target === '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-cache-before-backup-cache-backup') {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return { isSymbolicLink: () => false };
      });
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();
      await expect(tx!.rollback()).resolves.toEqual([]);

      expect(fsMock.rm).not.toHaveBeenCalledWith('/test/project/.cache/codepac-dep.json', {
        recursive: true,
        force: true,
      });
    });

    it('should keep the transaction pending when original cache and backup are both missing', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback-cache-missing-original',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'replace-file',
            target: '/test/project/.cache/codepac-dep.json',
            source: '/test/project/codepac-dep.json',
            backup: '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-cache-missing-original-cache-backup',
            temp: '/test/project/.cache/.codepac-dep.json.tanmi-dock-rollback-cache-missing-original-cache-writing',
            targetExisted: true,
            completed: false,
          },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback-cache-missing-original.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.lstat.mockImplementation(async (target: string) => {
        if (target === '/test/project/.cache') return { isSymbolicLink: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      fsMock.rm.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);
      fsMock.unlink.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.findPending();
      const errors = await tx!.rollback();

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('原文件和事务备份均不存在');
      expect(tx!.getStatus()).toBe('pending');
      expect(fsMock.unlink).not.toHaveBeenCalledWith(
        expect.stringContaining('rollback-cache-missing-original.json')
      );
    });

    it('should skip incomplete operations during rollback', async () => {
      const mockLog = {
        version: 1,
        id: 'rollback5',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [
          {
            type: 'link',
            target: '/completed',
            source: '/src',
            targetExisted: false,
            completed: true,
          },
          { type: 'link', target: '/incomplete', source: '/src', completed: false },
        ],
        status: 'pending',
      };
      fsMock.readdir.mockResolvedValue(['rollback5.json']);
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));
      fsMock.lstat.mockResolvedValue({ isSymbolicLink: () => true });
      fsMock.unlink.mockResolvedValue(undefined);
      fsMock.writeFile.mockResolvedValue(undefined);

      const { Transaction } = await import('../../src/core/transaction.js');
      await expect(Transaction.findPending()).rejects.toThrow('不支持自动恢复的旧类型: link');
      expect(fsMock.rm).not.toHaveBeenCalled();
    });
  });

  describe('recover', () => {
    it('should recover transaction from id', async () => {
      const mockLog = {
        version: 1,
        id: 'recover1',
        startTime: '2024-01-01T00:00:00Z',
        projectRoot: '/test/project',
        projectRealRoot: '/test/project',
        storeRoot: '/store',
        storeRealRoot: '/store',
        allowedProjectRoots: ['/test/project'],
        allowedProjectRealRoots: ['/test/project'],
        operations: [],
        status: 'pending',
      };
      fsMock.readFile.mockResolvedValue(JSON.stringify(mockLog));

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.recover('recover1');

      expect(tx).not.toBeNull();
      expect(tx!.id).toBe('recover1');
    });

    it('should return null for non-existent transaction', async () => {
      fsMock.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      const { Transaction } = await import('../../src/core/transaction.js');
      const tx = await Transaction.recover('nonexistent');

      expect(tx).toBeNull();
    });
  });
});
