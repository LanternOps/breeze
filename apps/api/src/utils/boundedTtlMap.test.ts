import { describe, expect, it } from 'vitest';
import { BoundedTtlMap } from './boundedTtlMap';

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('BoundedTtlMap', () => {
  it('returns a stored value until its time to live passes', () => {
    const t = clock();
    const map = new BoundedTtlMap<string, number>({ maxEntries: 10, ttlMs: 1000, now: t.now });
    map.set('a', 1);
    expect(map.get('a')).toBe(1);
    expect(map.has('a')).toBe(true);
    t.advance(999);
    expect(map.get('a')).toBe(1);
    t.advance(1);
    expect(map.get('a')).toBeUndefined();
    expect(map.has('a')).toBe(false);
    expect(map.size).toBe(0);
  });

  it('stays at or below its cap over a long run of distinct keys', () => {
    const t = clock();
    const map = new BoundedTtlMap<string, true>({ maxEntries: 100, ttlMs: 60_000, now: t.now });
    for (let i = 0; i < 50_000; i += 1) {
      map.set(`key-${i}`, true);
      expect(map.size).toBeLessThanOrEqual(100);
    }
    expect(map.size).toBe(100);
    // The newest entries survive; the oldest were evicted first.
    expect(map.has('key-49999')).toBe(true);
    expect(map.has('key-0')).toBe(false);
  });

  it('drops expired entries before evicting live ones when full', () => {
    const t = clock();
    const map = new BoundedTtlMap<string, number>({ maxEntries: 3, ttlMs: 1000, now: t.now });
    map.set('old-1', 1);
    map.set('old-2', 2);
    t.advance(500);
    map.set('live', 3);
    t.advance(600); // old-1 and old-2 are now expired, live is not
    map.set('new', 4);
    expect(map.size).toBe(2);
    expect(map.has('live')).toBe(true);
    expect(map.has('new')).toBe(true);
  });

  it('prune() removes every expired entry', () => {
    const t = clock();
    const map = new BoundedTtlMap<string, number>({ maxEntries: 10, ttlMs: 1000, now: t.now });
    map.set('a', 1);
    map.set('b', 2);
    t.advance(1000);
    map.set('c', 3);
    map.prune();
    expect(map.size).toBe(1);
    expect(map.has('c')).toBe(true);
  });

  it('re-setting a key refreshes its age and its place in the eviction order', () => {
    const t = clock();
    const map = new BoundedTtlMap<string, number>({ maxEntries: 2, ttlMs: 1000, now: t.now });
    map.set('a', 1);
    map.set('b', 2);
    map.set('a', 10);
    map.set('c', 3); // evicts b, the oldest write
    expect(map.get('a')).toBe(10);
    expect(map.has('b')).toBe(false);
    expect(map.has('c')).toBe(true);
  });

  it('rejects a non-positive cap or time to live', () => {
    expect(() => new BoundedTtlMap({ maxEntries: 0, ttlMs: 1000 })).toThrow();
    expect(() => new BoundedTtlMap({ maxEntries: 1, ttlMs: 0 })).toThrow();
  });
});
