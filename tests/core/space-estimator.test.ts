import { describe, expect, it } from 'vitest';
import type RegistryManager from '../../src/core/registry.js';
import { estimateDownloadSpace } from '../../src/core/space/estimator.js';

function registryWithStores(
  stores: Array<{
    libName: string;
    commit: string;
    platform: string;
    size: number;
  }>
): RegistryManager {
  return { listStores: () => stores } as unknown as RegistryManager;
}

describe('estimateDownloadSpace', () => {
  it('合并重复请求并且每个版本只计算一次共享容量', () => {
    const registry = registryWithStores([
      { libName: 'mylib', commit: 'abc123', platform: 'macOS', size: 100 },
      { libName: 'mylib', commit: 'abc123', platform: 'iOS', size: 200 },
      { libName: 'mylib', commit: 'abc123', platform: '_shared', size: 50 },
    ]);

    const estimate = estimateDownloadSpace(registry, [
      { libName: 'mylib', commit: 'abc123', platforms: ['macOS'] },
      { libName: 'mylib', commit: 'abc123', platforms: ['iOS', 'macOS'] },
    ]);

    expect(estimate.status).toBe('available');
    expect(estimate.amount?.bytes).toBe(350);
  });

  it('按平台使用历史最大登记容量并单独加入共享容量', () => {
    const registry = registryWithStores([
      { libName: 'mylib', commit: 'old-a', platform: 'macOS', size: 100 },
      { libName: 'mylib', commit: 'old-b', platform: 'macOS', size: 150 },
      { libName: 'mylib', commit: 'old-a', platform: 'iOS', size: 200 },
      { libName: 'mylib', commit: 'old-a', platform: '_shared', size: 25 },
      { libName: 'mylib', commit: 'old-b', platform: '_shared', size: 40 },
    ]);

    const estimate = estimateDownloadSpace(registry, [
      { libName: 'mylib', commit: 'new-version', platforms: ['macOS', 'iOS'] },
    ]);

    expect(estimate.status).toBe('available');
    expect(estimate.amount?.bytes).toBe(390);
  });

  it('任一请求平台缺少历史依据时返回容量未知而不是零容量', () => {
    const registry = registryWithStores([
      { libName: 'mylib', commit: 'old-a', platform: 'macOS', size: 100 },
    ]);

    const estimate = estimateDownloadSpace(registry, [
      { libName: 'mylib', commit: 'new-version', platforms: ['macOS', 'android'] },
    ]);

    expect(estimate.status).toBe('unknown');
    expect(estimate.amount).toBeUndefined();
    expect(estimate.warnings).toContainEqual(expect.stringContaining('/android'));
  });

  it('平台历史不完整时可以使用 General 历史容量', () => {
    const registry = registryWithStores([
      { libName: 'mylib', commit: 'old-general', platform: 'general', size: 900 },
    ]);

    const estimate = estimateDownloadSpace(registry, [
      { libName: 'mylib', commit: 'new-version', platforms: ['macOS', 'iOS'] },
    ]);

    expect(estimate.status).toBe('available');
    expect(estimate.amount?.bytes).toBe(900);
  });
});
