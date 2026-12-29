import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  encodeFilterToHash,
  decodeFilterFromHash,
} from './filterUrl';
import type { FilterConditionGroup } from '@breeze/shared';

const sampleFilter: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }],
};

beforeEach(() => {
  window.localStorage.clear();
  history.replaceState(null, '', '/devices');
});

describe('filterUrl hash encode/decode', () => {
  it('round-trips a filter through the hash (base64url under the filtersV2 key)', () => {
    const encoded = encodeFilterToHash(sampleFilter);
    expect(encoded.startsWith('filtersV2=')).toBe(true);
    const decoded = decodeFilterFromHash(`#${encoded}`);
    expect(decoded).toEqual(sampleFilter);
  });

  it('encodes an empty/no filter as the empty string', () => {
    expect(encodeFilterToHash(null)).toBe('');
    expect(encodeFilterToHash({ operator: 'AND', conditions: [] })).toBe('');
  });

  it('has no writer for the old key (#13863)', async () => {
    const mod = await import('./filterUrl');
    expect(Object.keys(mod).filter((k) => /write|enabled/i.test(k))).toEqual([]);
  });
});

describe('toBase64Url is isomorphic (#3205 W06)', () => {
  it('encodes identically with and without window, for ASCII and non-ASCII', () => {
    const nonAscii: FilterConditionGroup = {
      operator: 'AND',
      conditions: [{ field: 'tags', operator: 'contains', value: 'café — 東京' }],
    };
    const before = [encodeFilterToHash(sampleFilter), encodeFilterToHash(nonAscii)];
    vi.stubGlobal('window', undefined);
    try {
      expect([encodeFilterToHash(sampleFilter), encodeFilterToHash(nonAscii)]).toEqual(before);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(before[0]).not.toBe('');
    // Unpadded base64url alphabet only.
    expect(before[1]!.replace('filtersV2=', '')).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('still round-trips what the new encoder produces', () => {
    const nonAscii: FilterConditionGroup = {
      operator: 'AND',
      conditions: [{ field: 'tags', operator: 'contains', value: 'café — 東京' }],
    };
    expect(decodeFilterFromHash(`#${encodeFilterToHash(nonAscii)}`)).toEqual(nonAscii);
  });
});
