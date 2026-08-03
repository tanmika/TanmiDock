import { describe, expect, it } from 'vitest';
import {
  classifyIntegrityVersion,
  hasUnknownIntegrityVersion,
} from '../../src/core/store-integrity.js';

describe('store integrity version classification', () => {
  it('classifies missing and explicit v1 records as legacy', () => {
    expect(classifyIntegrityVersion(undefined)).toBe('legacy');
    expect(classifyIntegrityVersion(1)).toBe('legacy');
  });

  it('classifies v2 as the current integrity format', () => {
    expect(classifyIntegrityVersion(2)).toBe('current');
  });

  it('classifies unsupported versions consistently', () => {
    expect(classifyIntegrityVersion(99)).toBe('unknown');
    expect(hasUnknownIntegrityVersion({ integrityVersion: 99 })).toBe(true);
    expect(hasUnknownIntegrityVersion({ integrityVersion: 2 })).toBe(false);
  });
});
