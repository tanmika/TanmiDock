import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type RegistryManager from '../../src/core/registry.js';
import { deriveLibraryInfoFromStores } from '../../src/core/registry.js';
import type { StoreImportService } from '../../src/core/store-import.js';
import {
  assertLinkStoreRegistered,
  LinkStoreCoordinator,
} from '../../src/core/link/store-coordinator.js';
import * as store from '../../src/core/store.js';
import { getDirectoryIntegrity } from '../../src/utils/fs-utils.js';
import * as fsUtils from '../../src/utils/fs-utils.js';
import * as logger from '../../src/utils/logger.js';
import type { LibraryInfo, StoreEntry } from '../../src/types/index.js';

const execFileAsync = promisify(execFile);

class MemoryRegistry {
  stores = new Map<string, StoreEntry>();
  libraries = new Map<string, LibraryInfo>();

  private reconcileLibraryFromStores(
    metadata: Pick<LibraryInfo, 'libName' | 'commit' | 'branch' | 'url'>
  ): LibraryInfo | null {
    const now = new Date().toISOString();
    const key = this.getLibraryKey(metadata.libName, metadata.commit);
    const library = deriveLibraryInfoFromStores(
      this.stores.values(),
      { ...metadata, lastAccess: now },
      this.libraries.get(key)
    );
    if (library) {
      this.libraries.set(key, library);
    } else {
      this.libraries.delete(key);
    }
    return library;
  }

  getStoreKey(libName: string, commit: string, platform: string): string {
    return `${libName}:${commit}:${platform}`;
  }

  getLibraryKey(libName: string, commit: string): string {
    return `${libName}:${commit}`;
  }

  getStore(key: string): StoreEntry | undefined {
    return this.stores.get(key);
  }

  getLibrary(key: string): LibraryInfo | undefined {
    return this.libraries.get(key);
  }

  getLibraryStoreKeys(libName: string, commit: string): string[] {
    const prefix = `${libName}:${commit}:`;
    return [...this.stores.keys()].filter((key) => key.startsWith(prefix));
  }

  addStore(entry: StoreEntry): void {
    this.stores.set(this.getStoreKey(entry.libName, entry.commit, entry.platform), entry);
    this.reconcileLibraryFromStores(entry);
  }

  updateStore(key: string, patch: Partial<StoreEntry>): void {
    const updated = { ...this.stores.get(key)!, ...patch };
    this.stores.set(key, updated);
    this.reconcileLibraryFromStores(updated);
  }

  syncLibraryFromStores(metadata: Pick<LibraryInfo, 'libName' | 'commit' | 'branch' | 'url'>): LibraryInfo {
    const library = this.reconcileLibraryFromStores(metadata);
    if (!library) {
      throw new Error(`无法从 StoreEntry 重建库级登记: ${metadata.libName}@${metadata.commit}`);
    }
    return library;
  }
}

const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tanmi-link-store-'));
  roots.push(root);
  return root;
}

async function writeContent(directory: string, name = 'content.txt', value = 'value'): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, name), value);
}

async function register(
  registry: MemoryRegistry,
  root: string,
  platform: string,
  integrityVersion?: number
): Promise<void> {
  const directory = path.join(root, 'demo', 'abc', platform === 'general' || platform === '_shared' ? '_shared' : platform);
  const integrity = await getDirectoryIntegrity(directory);
  registry.addStore({
    libName: 'demo', commit: 'abc', platform, branch: 'main', url: 'url',
    ...integrity, integrityVersion: integrityVersion ?? integrity.integrityVersion,
    usedBy: [], createdAt: new Date().toISOString(), lastAccess: new Date().toISOString(),
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('LinkStoreCoordinator', () => {
  it('统一返回请求映射、物理内容、登记缺失和修复目标', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
    const registry = new MemoryRegistry();
    const result = await new LinkStoreCoordinator(registry as unknown as RegistryManager, root).inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
      requestedPlatforms: ['mac', 'android'], sparse: { mac: ['macOS'] },
    });
    expect(result.physicalPlatforms).toEqual(['macOS']);
    expect(result.requestId).toBe('top-level-existing:demo@abc');
    expect(result.actualExisting).toEqual(['macOS']);
    expect(result.satisfiedRequested).toEqual(['mac']);
    expect(result.missingRequested).toEqual(['android']);
    expect(result.missingStorePlatforms).toEqual(['macOS', 'android']);
    expect(result.repairRequiredPlatforms).toContain('macOS');
  });

  it('区分显式空请求与历史发现，并且不会自动发现 shared 伪平台', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
    await writeContent(path.join(root, 'demo', 'abc', '_shared'), '.git');
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    await register(registry, root, '_shared');
    const debugSpy = vi.spyOn(logger, 'debug');
    const coordinator = new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    );

    const explicitEmpty = await coordinator.inspect({
      stage: 'nested-existing', libName: 'demo', commit: 'abc',
      requestedPlatforms: [],
    });
    expect(explicitEmpty.physicalPlatforms).toEqual(['macOS']);
    expect(explicitEmpty.hasSharedDirectory).toBe(true);
    expect(explicitEmpty.actualExisting).toEqual([]);
    expect(explicitEmpty.registeredMissing).toEqual([]);
    expect(explicitEmpty.satisfiedRequested).toEqual([]);
    expect(explicitEmpty.missingRequested).toEqual([]);

    const discovery = await coordinator.inspect({
      stage: 'nested-existing', libName: 'demo', commit: 'abc',
    });
    expect(discovery.actualExisting).toEqual(['macOS']);
    expect(discovery.actualExisting).not.toContain('_shared');
    expect(discovery.missingLibraryPlatforms).toEqual([]);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(
      'requestMode=requested, requested=none'
    ));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(
      'requestMode=discovery, requested=none'
    ));
  });

  it('为平台转 General 保留已登记自定义平台的物理状态', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'customOS'));
    const registry = new MemoryRegistry();
    await register(registry, root, 'customOS');

    const inspection = await new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).inspect({
      requestId: 'custom-platform-to-general',
      stage: 'missing-batch',
      libName: 'demo',
      commit: 'abc',
      verifyIntegrity: false,
    });

    expect(inspection.layout).toBe('platforms');
    expect(inspection.registeredPlatforms).toEqual(['customOS']);
    expect(inspection.physicalPlatforms).toEqual(['customOS']);
    expect(inspection.actualExisting).toEqual(['customOS']);
    expect(inspection.registeredMissing).toEqual([]);
  });

  it('共享内容不会把缺少物理平台的平台库误判为 General', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'demo', 'abc', 'macOS');
    await writeContent(platformPath);
    await writeContent(path.join(root, 'demo', 'abc', '_shared'));
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    await fs.rm(platformPath, { recursive: true, force: true });

    const coordinator = new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    );
    const registeredPlatform = await coordinator.inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
    });
    expect(registeredPlatform.layout).toBe('platforms');

    registry.stores.clear();
    registry.libraries.clear();
    const unregisteredShared = await coordinator.inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
    });
    expect(unregisteredShared.layout).toBe('shared-only');
  });

  it('空平台目录和仅含隐藏文件的共享目录都不视为可链接内容', async () => {
    const root = await createRoot();
    await fs.mkdir(path.join(root, 'demo', 'abc', 'macOS', 'empty-child'), { recursive: true });
    await writeContent(path.join(root, 'demo', 'abc', '_shared'), '.cache');
    const registry = new MemoryRegistry();

    const inspection = await new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
      requestedPlatforms: ['macOS'],
    });

    expect(inspection.physicalPlatforms).toEqual([]);
    expect(inspection.hasSharedDirectory).toBe(true);
    expect(inspection.hasSharedContent).toBe(false);
    expect(inspection.actualExisting).toEqual([]);
    expect(inspection.layout).toBe('empty');
  });

  it.each(['ENOENT', 'ENOTDIR'])('%s 只表示物理内容不可用并保留修复目标', async (code) => {
    const root = await createRoot();
    const commitPath = path.join(root, 'demo', 'abc');
    await writeContent(path.join(commitPath, 'macOS'));
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    await fs.rm(commitPath, { recursive: true, force: true });
    if (code === 'ENOTDIR') {
      await fs.mkdir(path.dirname(commitPath), { recursive: true });
      await fs.writeFile(commitPath, 'not-a-directory');
    }

    const inspection = await new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
      requestedPlatforms: ['macOS'],
    });

    expect(inspection.actualExisting).toEqual([]);
    expect(inspection.registeredMissing).toEqual(['macOS']);
    expect(inspection.repairRequiredPlatforms).toContain('macOS');
    expect(inspection.layout).toBe('platforms');
  });

  it.each([
    ['EACCES', 'permission denied'],
    ['EIO', 'input output error'],
  ])('物理内容读取出现 %s 时保留原异常并停止补登记', async (code, message) => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
    const registry = new MemoryRegistry();
    const beforeStores = structuredClone([...registry.stores.entries()]);
    const beforeLibraries = structuredClone([...registry.libraries.entries()]);
    const addStore = vi.spyOn(registry, 'addStore');
    const updateStore = vi.spyOn(registry, 'updateStore');
    const syncLibrary = vi.spyOn(registry, 'syncLibraryFromStores');
    const importService = {
      importGeneral: vi.fn(),
      importLibrary: vi.fn(),
      importLocalLibrary: vi.fn(),
    };
    const failure = Object.assign(new Error(message), { code });
    vi.spyOn(store, 'hasVisibleContent').mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(logger, 'error');

    await expect(new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root,
      { importService: importService as unknown as StoreImportService }
    ).backfill({
      requestId: `strict-${code}`, stage: 'top-level-existing',
      libName: 'demo', commit: 'abc', branch: 'main', url: 'url',
      platforms: ['macOS'], isGeneral: false,
    })).rejects.toBe(failure);

    expect(addStore).not.toHaveBeenCalled();
    expect(updateStore).not.toHaveBeenCalled();
    expect(syncLibrary).not.toHaveBeenCalled();
    expect(importService.importGeneral).not.toHaveBeenCalled();
    expect(importService.importLibrary).not.toHaveBeenCalled();
    expect(importService.importLocalLibrary).not.toHaveBeenCalled();
    expect([...registry.stores.entries()]).toEqual(beforeStores);
    expect([...registry.libraries.entries()]).toEqual(beforeLibraries);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      `requestId=strict-${code}, stage=top-level-existing, phase=inspect-platform-directory`
    ));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      `platform=macOS, path=${path.join(root, 'demo', 'abc', 'macOS')}, code=${code}`
    ));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('action=stop'));
  });

  it('共享目录状态读取失败时保留原异常并记录完整上下文', async () => {
    const root = await createRoot();
    const commitPath = path.join(root, 'demo', 'abc');
    const sharedPath = path.join(commitPath, '_shared');
    await fs.mkdir(commitPath, { recursive: true });
    const registry = new MemoryRegistry();
    const failure = Object.assign(new Error('shared directory unavailable'), { code: 'EIO' });
    vi.spyOn(fs, 'lstat').mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(logger, 'error');

    await expect(new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).inspect({
      requestId: 'shared-directory-check', stage: 'nested-existing',
      libName: 'demo', commit: 'abc',
    })).rejects.toBe(failure);

    expect(registry.stores.size).toBe(0);
    expect(registry.libraries.size).toBe(0);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      'requestId=shared-directory-check, stage=nested-existing, phase=inspect-shared-directory'
    ));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      `platform=_shared, path=${sharedPath}, code=EIO, message=shared directory unavailable, action=stop`
    ));
  });

  it('隐藏的共享元数据可参与完整性检查但不会形成 General 内容', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', '_shared'), '.git');
    const registry = new MemoryRegistry();
    await register(registry, root, '_shared');

    const inspection = await new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).inspect({
      stage: 'nested-existing', libName: 'demo', commit: 'abc',
      requestedPlatforms: ['_shared'],
    });

    expect(inspection.hasSharedDirectory).toBe(true);
    expect(inspection.hasSharedContent).toBe(false);
    expect(inspection.layout).toBe('empty');
    expect(inspection.actualExisting).toEqual(['_shared']);
    expect(inspection.validPlatforms).toEqual(['_shared']);
    expect(inspection.missingLibraryPlatforms).toEqual([]);
  });

  it('历史平台补登记保留仅含隐藏元数据的非空 shared 目录', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
    await writeContent(path.join(root, 'demo', 'abc', '_shared'), '.git');
    const registry = new MemoryRegistry();

    const inspection = await new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).backfill({
      requestId: 'hidden-shared-backfill', stage: 'top-level-existing',
      libName: 'demo', commit: 'abc', branch: 'main', url: 'url',
      platforms: ['macOS'], isGeneral: false,
    });

    expect(registry.getStore('demo:abc:_shared')).toMatchObject({
      platform: '_shared',
      fileCount: 1,
    });
    expect(inspection.hasSharedDirectory).toBe(true);
    expect(inspection.hasSharedContent).toBe(false);
    expect(inspection.layout).toBe('platforms');
  });

  it('没有请求平台时仍识别已登记但物理内容缺失的平台', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'demo', 'abc', 'macOS');
    await writeContent(platformPath);
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    await fs.rm(platformPath, { recursive: true, force: true });

    const inspection = await new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
    });

    expect(inspection.registeredMissing).toEqual(['macOS']);
    expect(inspection.repairRequiredPlatforms).toContain('macOS');
    expect(() => assertLinkStoreRegistered(
      registry as unknown as RegistryManager,
      { stage: 'top-level-existing', libName: 'demo', commit: 'abc' },
      ['macOS'],
      false,
      inspection
    )).toThrow('missingPhysicalPlatforms=macOS');
  });

  it('识别当前完整性损坏，并在未知版本进入任何处理前停止', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'demo', 'abc', 'macOS');
    await writeContent(platformPath);
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    await fs.writeFile(path.join(platformPath, 'content.txt'), 'changed');
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root);
    const result = await coordinator.inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc', requestedPlatforms: ['macOS'],
    });
    expect(result.corruptedPlatforms).toEqual(['macOS']);
    expect(result.repairRequiredPlatforms).toContain('macOS');

    registry.stores.get('demo:abc:macOS')!.integrityVersion = 99;
    await expect(coordinator.inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
    })).rejects.toThrow('未知完整性版本');
  });

  it('深度完整性读取失败时记录请求身份、检查环节和物理目录', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'demo', 'abc', 'macOS');
    await writeContent(platformPath);
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    const beforeStores = structuredClone([...registry.stores.entries()]);
    const beforeLibraries = structuredClone([...registry.libraries.entries()]);
    const failure = Object.assign(new Error('hash read failed'), { code: 'EIO' });
    vi.spyOn(store, 'fullVerifyAt').mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(logger, 'error');

    await expect(new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).inspect({
      requestId: 'full-verify-read', stage: 'nested-existing',
      libName: 'demo', commit: 'abc', requestedPlatforms: ['macOS'],
    })).rejects.toBe(failure);

    expect([...registry.stores.entries()]).toEqual(beforeStores);
    expect([...registry.libraries.entries()]).toEqual(beforeLibraries);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      'requestId=full-verify-read, stage=nested-existing, phase=verify-platform-integrity'
    ));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      `platform=macOS, path=${platformPath}, code=EIO, message=hash read failed, action=stop`
    ));
  });

  it('关闭历史完整性更新时保留可用缓存且不形成替换目标', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS', 1);
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root);

    const deferred = await coordinator.inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
      requestedPlatforms: ['macOS'], allowLegacyIntegrityUpgrade: false,
    });
    expect(deferred.legacyPlatforms).toEqual(['macOS']);
    expect(deferred.repairRequiredPlatforms).toEqual([]);

    const scheduled = await coordinator.inspect({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
      requestedPlatforms: ['macOS'], allowLegacyIntegrityUpgrade: true,
    });
    expect(scheduled.repairRequiredPlatforms).toEqual(['macOS']);
  });

  it('为历史平台与共享物理内容统一补充登记', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
    await writeContent(path.join(root, 'demo', 'abc', '_shared'));
    const registry = new MemoryRegistry();
    const result = await new LinkStoreCoordinator(registry as unknown as RegistryManager, root).backfill({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc', branch: 'main', url: 'url',
      platforms: ['macOS'], isGeneral: false,
    });
    expect(registry.getStore('demo:abc:macOS')).toBeDefined();
    expect(registry.getStore('demo:abc:_shared')).toBeDefined();
    expect(registry.getLibrary('demo:abc')?.platforms).toEqual(['macOS']);
    expect(result.missingStorePlatforms).toEqual([]);
  });

  it('历史平台补登记计入 shared 容量并保留既有库级元数据', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'), 'platform.bin', 'platform');
    await writeContent(path.join(root, 'demo', 'abc', '_shared'), 'shared.bin', 'shared');
    const registry = new MemoryRegistry();
    registry.libraries.set('demo:abc', {
      libName: 'demo',
      commit: 'abc',
      branch: 'existing-branch',
      url: 'existing-url',
      platforms: [],
      size: 0,
      isGeneral: false,
      referencedBy: ['project-a'],
      unavailablePlatforms: ['android'],
      createdAt: '2025-01-02T03:04:05.000Z',
      lastAccess: '2025-01-02T03:04:05.000Z',
    });

    await new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).backfill({
      requestId: 'preserve-library-metadata',
      stage: 'top-level-existing',
      libName: 'demo',
      commit: 'abc',
      branch: 'incoming-branch',
      url: 'incoming-url',
      platforms: ['macOS'],
      isGeneral: false,
    });

    const platform = registry.getStore('demo:abc:macOS');
    const shared = registry.getStore('demo:abc:_shared');
    expect(platform).toBeDefined();
    expect(shared).toBeDefined();
    expect(registry.getLibrary('demo:abc')).toMatchObject({
      branch: 'existing-branch',
      url: 'existing-url',
      platforms: ['macOS'],
      size: platform!.size + shared!.size,
      isGeneral: false,
      referencedBy: ['project-a'],
      unavailablePlatforms: ['android'],
      createdAt: '2025-01-02T03:04:05.000Z',
    });
  });

  it('后一平台完整性采集失败时不保留前一平台的 Registry 修改', async () => {
    const root = await createRoot();
    const macPath = path.join(root, 'demo', 'abc', 'macOS');
    const iosPath = path.join(root, 'demo', 'abc', 'iOS');
    await writeContent(macPath);
    await writeContent(iosPath);
    const registry = new MemoryRegistry();
    const addStore = vi.spyOn(registry, 'addStore');
    const updateStore = vi.spyOn(registry, 'updateStore');
    const syncLibrary = vi.spyOn(registry, 'syncLibraryFromStores');
    const realGetDirectoryIntegrity = fsUtils.getDirectoryIntegrity;
    const failure = Object.assign(new Error('iOS integrity unavailable'), { code: 'EIO' });
    vi.spyOn(fsUtils, 'getDirectoryIntegrity').mockImplementation(async (directory) => {
      if (directory === iosPath) throw failure;
      return realGetDirectoryIntegrity(directory);
    });
    const errorSpy = vi.spyOn(logger, 'error');

    await expect(new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).backfill({
      requestId: 'multi-platform-backfill', stage: 'top-level-existing',
      libName: 'demo', commit: 'abc', branch: 'main', url: 'url',
      platforms: ['macOS', 'iOS'], isGeneral: false,
    })).rejects.toBe(failure);

    expect(addStore).not.toHaveBeenCalled();
    expect(updateStore).not.toHaveBeenCalled();
    expect(syncLibrary).not.toHaveBeenCalled();
    expect(registry.stores.size).toBe(0);
    expect(registry.libraries.size).toBe(0);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      'requestId=multi-platform-backfill, stage=top-level-existing, phase=backfill-integrity-capture'
    ));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      `platform=iOS, path=${iosPath}, code=EIO, message=iOS integrity unavailable, action=stop`
    ));
  });

  it('共享完整性采集失败时不保留已经准备的平台 Registry 修改', async () => {
    const root = await createRoot();
    const macPath = path.join(root, 'demo', 'abc', 'macOS');
    const sharedPath = path.join(root, 'demo', 'abc', '_shared');
    await writeContent(macPath);
    await writeContent(sharedPath, '.git');
    const registry = new MemoryRegistry();
    const addStore = vi.spyOn(registry, 'addStore');
    const syncLibrary = vi.spyOn(registry, 'syncLibraryFromStores');
    const realGetDirectoryIntegrity = fsUtils.getDirectoryIntegrity;
    const failure = Object.assign(new Error('shared integrity unavailable'), { code: 'EACCES' });
    vi.spyOn(fsUtils, 'getDirectoryIntegrity').mockImplementation(async (directory) => {
      if (directory === sharedPath) throw failure;
      return realGetDirectoryIntegrity(directory);
    });
    const errorSpy = vi.spyOn(logger, 'error');

    await expect(new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).backfill({
      requestId: 'shared-integrity-backfill', stage: 'nested-existing',
      libName: 'demo', commit: 'abc', branch: 'main', url: 'url',
      platforms: ['macOS'], isGeneral: false,
    })).rejects.toBe(failure);

    expect(addStore).not.toHaveBeenCalled();
    expect(syncLibrary).not.toHaveBeenCalled();
    expect(registry.stores.size).toBe(0);
    expect(registry.libraries.size).toBe(0);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      'requestId=shared-integrity-backfill, stage=nested-existing, phase=backfill-integrity-capture'
    ));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      `platform=_shared, path=${sharedPath}, code=EACCES, message=shared integrity unavailable, action=stop`
    ));
  });

  it('General 历史内容补登记后形成唯一 General 库级状态', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', '_shared'));
    const registry = new MemoryRegistry();
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root);

    const firstInspection = await coordinator.backfill({
      requestId: 'general-backfill', stage: 'top-level-existing',
      libName: 'demo', commit: 'abc', branch: 'main', url: 'url',
      platforms: [], isGeneral: true,
    });
    expect(firstInspection.layout).toBe('general');
    const first = structuredClone(registry.getStore('demo:abc:general'));
    await coordinator.backfill({
      requestId: 'general-backfill', stage: 'top-level-existing',
      libName: 'demo', commit: 'abc', branch: 'main', url: 'url',
      platforms: [], isGeneral: true,
    });

    expect(registry.getStore('demo:abc:general')).toMatchObject({
      contentHash: first?.contentHash,
      fileCount: first?.fileCount,
      nodeCount: first?.nodeCount,
      integrityVersion: first?.integrityVersion,
      createdAt: first?.createdAt,
    });
    expect(registry.getLibrary('demo:abc')).toMatchObject({
      platforms: ['general'], isGeneral: true,
    });
  });

  it('历史登记指向缺失物理内容时补登记在任何修改前停止', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'demo', 'abc', 'macOS');
    await writeContent(platformPath);
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    await fs.rm(platformPath, { recursive: true, force: true });
    const before = structuredClone(registry.getStore('demo:abc:macOS'));

    await expect(new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root
    ).backfill({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
      branch: 'main', url: 'url', platforms: ['macOS'], isGeneral: false,
    })).rejects.toThrow('无法为不可用的 Store 内容补充登记');
    expect(registry.getStore('demo:abc:macOS')).toEqual(before);
  });

  it('按 General、平台和自动识别模式调用唯一 Store 导入接口并确认结果', async () => {
    const root = await createRoot();
    const registry = new MemoryRegistry();
    const debugSpy = vi.spyOn(logger, 'debug');
    const addPlatform = async (platform: string): Promise<void> => {
      await writeContent(path.join(root, 'demo', 'abc', platform === 'general' ? '_shared' : platform));
      await register(registry, root, platform);
    };
    const service = {
      importGeneral: vi.fn(async () => {
        await addPlatform('general');
        return { sharedPath: path.join(root, 'demo', 'abc', '_shared'), added: true, nestedLibraries: [] };
      }),
      importLibrary: vi.fn(async () => {
        await addPlatform('macOS');
        return { platformPaths: { macOS: path.join(root, 'demo', 'abc', 'macOS') }, sharedPath: '', skippedPlatforms: [], nestedLibraries: [] };
      }),
      importLocalLibrary: vi.fn(async () => {
        await addPlatform('iOS');
        return { isGeneral: false, platforms: ['iOS'], size: 1, nestedLibraries: [] };
      }),
    };
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root, {
      importService: service as unknown as StoreImportService,
    });
    const common = { libDir: '/source', libName: 'demo', commit: 'abc', branch: 'main', url: 'url', sourceKind: 'download' as const };
    expect((await coordinator.apply({ ...common, stage: 'missing-batch', mode: 'general' })).layout).toBe('general');
    expect((await coordinator.apply({ ...common, stage: 'link-new', mode: 'platforms', platforms: ['macOS'] })).platforms).toEqual(['macOS']);
    expect((await coordinator.apply({ ...common, stage: 'nested-local', mode: 'auto', sourceKind: 'local' })).platforms).toEqual(['iOS']);
    expect(service.importGeneral).toHaveBeenCalledTimes(1);
    expect(service.importLibrary).toHaveBeenCalledTimes(1);
    expect(service.importLocalLibrary).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining(
      'mode=general, platforms=general'
    ));
  });

  it('Store 导入成功后重新检查共享根文件，不复用修复前状态', async () => {
    const root = await createRoot();
    const sharedPath = path.join(root, 'demo', 'abc', '_shared');
    await fs.mkdir(sharedPath, { recursive: true });
    await execFileAsync('git', ['init'], { cwd: sharedPath });
    await fs.writeFile(path.join(sharedPath, 'codepac-dep.json'), '{}');
    await execFileAsync('git', ['add', 'codepac-dep.json'], { cwd: sharedPath });
    await fs.rm(path.join(sharedPath, 'codepac-dep.json'));
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    const service = {
      importLibrary: vi.fn(async () => {
        await fs.writeFile(path.join(sharedPath, 'codepac-dep.json'), '{}');
        return {
          platformPaths: { macOS: path.join(root, 'demo', 'abc', 'macOS') },
          sharedPath,
          skippedPlatforms: [],
          nestedLibraries: [],
        };
      }),
    };
    const coordinator = new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root,
      { importService: service as unknown as StoreImportService }
    );

    await expect(coordinator.inspectSharedRoot({
      stage: 'top-level-existing', libName: 'demo', commit: 'abc',
    })).resolves.toMatchObject({
      status: 'repair-required', missingFiles: ['codepac-dep.json'],
    });

    await coordinator.apply({
      stage: 'missing-batch', mode: 'platforms', libDir: '/source',
      libName: 'demo', commit: 'abc', sourceKind: 'download', platforms: ['macOS'],
    });

    await expect(coordinator.inspectSharedRoot({
      stage: 'nested-existing', libName: 'demo', commit: 'abc',
    })).resolves.toMatchObject({ status: 'healthy', missingFiles: [] });
  });

  it('下载来源仍缺少 Git 索引登记根文件时在 Store 写入前停止', async () => {
    const root = await createRoot();
    const commitPath = path.join(root, 'demo', 'abc');
    const sharedPath = path.join(commitPath, '_shared');
    const platformPath = path.join(commitPath, 'macOS');
    const sourcePath = path.join(root, 'download', 'demo');
    await fs.mkdir(sharedPath, { recursive: true });
    await execFileAsync('git', ['init'], { cwd: sharedPath });
    await fs.writeFile(path.join(sharedPath, 'codepac-dep.json'), '{}');
    await execFileAsync('git', ['add', 'codepac-dep.json'], { cwd: sharedPath });
    await fs.rm(path.join(sharedPath, 'codepac-dep.json'));
    await writeContent(platformPath, 'lib.a', 'original platform');
    await writeContent(path.join(sourcePath, 'macOS'), 'lib.a', 'downloaded platform');
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    const registryStoresBefore = [...registry.stores.entries()];
    const importLibrary = vi.fn();
    const errorSpy = vi.spyOn(logger, 'error');
    const coordinator = new LinkStoreCoordinator(
      registry as unknown as RegistryManager,
      root,
      {
        importService: { importLibrary } as unknown as StoreImportService,
      }
    );

    await expect(coordinator.apply({
      requestId: 'incomplete-shared-source',
      stage: 'missing-batch',
      mode: 'platforms',
      libDir: sourcePath,
      libName: 'demo',
      commit: 'abc',
      sourceKind: 'download',
      platforms: ['macOS'],
      replaceIntegrityTargets: ['_shared'],
    })).rejects.toThrow('下载内容仍缺少 CodePac 根文件');

    expect(importLibrary).not.toHaveBeenCalled();
    expect([...registry.stores.entries()]).toEqual(registryStoresBefore);
    await expect(fs.readFile(path.join(platformPath, 'lib.a'), 'utf-8'))
      .resolves.toBe('original platform');
    await expect(fs.access(path.join(sharedPath, 'codepac-dep.json'))).rejects.toThrow();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(
      'storeWrite=not-started, action=stop-before-store-write'
    ));
  });

  it('导入检查与最终确认沿用调用方传入的下载请求标识', async () => {
    const root = await createRoot();
    const registry = new MemoryRegistry();
    const debugSpy = vi.spyOn(logger, 'debug');
    const service = {
      importLibrary: vi.fn(async () => {
        await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
        await register(registry, root, 'macOS');
        return {
          platformPaths: { macOS: path.join(root, 'demo', 'abc', 'macOS') },
          sharedPath: '',
          skippedPlatforms: [],
          nestedLibraries: [],
        };
      }),
    };
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root, {
      importService: service as unknown as StoreImportService,
    });

    await coordinator.apply({
      requestId: 'download-request-42', stage: 'nested-supplement', mode: 'platforms',
      libDir: '/source', libName: 'demo', commit: 'abc', sourceKind: 'download',
      platforms: ['macOS'],
    });

    const related = debugSpy.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes('[link-store]'));
    expect(related.some((message) => message.includes('导入请求开始: requestId=download-request-42'))).toBe(true);
    expect(related.some((message) => message.includes('状态检查开始: requestId=download-request-42'))).toBe(true);
    expect(related.some((message) => message.includes('状态确认完成: requestId=download-request-42'))).toBe(true);
    expect(related.every((message) => !message.includes('requestId=nested-supplement:demo@abc'))).toBe(true);
  });

  it('导入失败保持原异常并停止后续状态确认', async () => {
    const root = await createRoot();
    const registry = new MemoryRegistry();
    const service = { importGeneral: vi.fn(async () => { throw new Error('import failed'); }) };
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root, {
      importService: service as unknown as StoreImportService,
    });
    await expect(coordinator.apply({
      stage: 'nested-missing', mode: 'general', libDir: '/source', libName: 'demo',
      commit: 'abc', sourceKind: 'download',
    })).rejects.toThrow('import failed');
    expect(registry.stores.size).toBe(0);
  });

  it('导入接口返回成功但没有提交可链接内容时确认失败', async () => {
    const root = await createRoot();
    const registry = new MemoryRegistry();
    const service = {
      importGeneral: vi.fn(async () => ({
        sharedPath: path.join(root, 'demo', 'abc', '_shared'),
        added: true,
        nestedLibraries: [],
      })),
    };
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root, {
      importService: service as unknown as StoreImportService,
    });

    await expect(coordinator.apply({
      requestId: 'missing-output', stage: 'missing-batch', mode: 'general',
      libDir: '/source', libName: 'demo', commit: 'abc', sourceKind: 'download',
    })).rejects.toThrow('Store 与 Registry 状态不一致');
  });

  it('平台导入必须完整兑现全部请求平台', async () => {
    const root = await createRoot();
    const registry = new MemoryRegistry();
    const service = {
      importLibrary: vi.fn(async () => {
        await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
        await register(registry, root, 'macOS');
        return {
          platformPaths: { macOS: path.join(root, 'demo', 'abc', 'macOS') },
          sharedPath: '',
          skippedPlatforms: [],
          nestedLibraries: [],
        };
      }),
    };
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root, {
      importService: service as unknown as StoreImportService,
    });

    await expect(coordinator.apply({
      requestId: 'download-1', stage: 'missing-batch', mode: 'platforms',
      libDir: '/source', libName: 'demo', commit: 'abc', sourceKind: 'download',
      platforms: ['macOS', 'iOS'],
    })).rejects.toThrow('Store 导入未完成全部请求平台');
  });

  it('平台和自动识别导入不得形成空平台结果', async () => {
    const root = await createRoot();
    const registry = new MemoryRegistry();
    const service = {
      importLibrary: vi.fn(),
      importLocalLibrary: vi.fn(async () => ({
        isGeneral: false,
        platforms: [],
        size: 0,
        nestedLibraries: [],
      })),
    };
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root, {
      importService: service as unknown as StoreImportService,
    });

    await expect(coordinator.apply({
      stage: 'supplement', mode: 'platforms', libDir: '/source',
      libName: 'demo', commit: 'abc', sourceKind: 'download', platforms: [],
    })).rejects.toThrow('平台 Store 导入缺少请求平台');
    expect(service.importLibrary).not.toHaveBeenCalled();

    await expect(coordinator.apply({
      stage: 'nested-local', mode: 'auto', libDir: '/source',
      libName: 'demo', commit: 'abc', sourceKind: 'local',
    })).rejects.toThrow('Store 自动导入未返回可链接平台');
  });

  it('未知完整性版本在导入和补登记调用前统一停止', async () => {
    const root = await createRoot();
    await writeContent(path.join(root, 'demo', 'abc', 'macOS'));
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS', 99);
    const beforeStore = structuredClone(registry.getStore('demo:abc:macOS'));
    const updateStore = vi.spyOn(registry, 'updateStore');
    const service = { importLibrary: vi.fn() };
    const coordinator = new LinkStoreCoordinator(registry as unknown as RegistryManager, root, {
      importService: service as unknown as StoreImportService,
    });

    await expect(coordinator.apply({
      requestId: 'unknown-apply', stage: 'missing-batch', mode: 'platforms',
      libDir: '/source', libName: 'demo', commit: 'abc', sourceKind: 'download',
      platforms: ['macOS'],
    })).rejects.toThrow('未知完整性版本');
    expect(service.importLibrary).not.toHaveBeenCalled();

    await expect(coordinator.backfill({
      requestId: 'unknown-backfill', stage: 'top-level-existing',
      libName: 'demo', commit: 'abc', branch: 'main', url: 'url',
      platforms: ['macOS'], isGeneral: false,
    })).rejects.toThrow('未知完整性版本');
    expect(updateStore).not.toHaveBeenCalled();
    expect(registry.getStore('demo:abc:macOS')).toEqual(beforeStore);
  });

  it('登记确认接口独立于 Store 根目录并准确表达仅核对 Registry', async () => {
    const root = await createRoot();
    const platformPath = path.join(root, 'demo', 'abc', 'macOS');
    await writeContent(platformPath);
    const registry = new MemoryRegistry();
    await register(registry, root, 'macOS');
    await fs.rm(platformPath, { recursive: true, force: true });
    const debugSpy = vi.spyOn(logger, 'debug');

    expect(() => assertLinkStoreRegistered(
      registry as unknown as RegistryManager,
      { stage: 'top-level-existing', libName: 'demo', commit: 'abc' },
      ['macOS'], false
    )).not.toThrow();
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('output=registered'));
    expect(debugSpy).not.toHaveBeenCalledWith(expect.stringContaining(
      'output=registered-and-materialized'
    ));

    registry.stores.clear();
    registry.libraries.clear();
    expect(() => assertLinkStoreRegistered(
      registry as unknown as RegistryManager,
      { stage: 'top-level-existing', libName: 'demo', commit: 'abc' },
      ['macOS'], false
    )).toThrow('Store 与 Registry 状态不一致');
  });
});
