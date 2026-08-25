import { describe, expect, it } from 'vitest';
import { formatSignedSize } from '../../src/utils/disk.js';

describe('磁盘容量格式化', () => {
  it('统一格式化正值、负值和零值变化', () => {
    expect(formatSignedSize(2048)).toBe('+2.0 KB');
    expect(formatSignedSize(-2048)).toBe('-2.0 KB');
    expect(formatSignedSize(0)).toBe('0 B');
  });
});
