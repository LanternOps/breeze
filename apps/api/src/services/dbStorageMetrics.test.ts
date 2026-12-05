import { afterEach, describe, expect, it, vi } from 'vitest';
import { Registry } from 'prom-client';

vi.mock('../db', () => ({
  db: { execute: vi.fn() },
  withSystemDbAccessContext: vi.fn(),
}));

import {
  createDbStorageSampler,
  dbStorageLimitGaugeValue,
  parseDbStorageLimit,
  registerDbStorageMetrics,
} from './dbStorageMetrics';

const GIB = 1024 ** 3;

async function scrape(registry: Registry): Promise<string> {
  return registry.metrics();
}

describe('parseDbStorageLimit (#11732)', () => {
  it.each([
    ['100', { kind: 'bytes', bytes: 100 * GIB }],
    [' 2.5 ', { kind: 'bytes', bytes: 2.5 * GIB }],
    ['host', { kind: 'host' }],
    ['HOST', { kind: 'host' }],
    [undefined, { kind: 'unset' }],
    ['', { kind: 'unset' }],
    ['   ', { kind: 'unset' }],
  ] as const)('%j -> %j', (raw, expected) => {
    expect(parseDbStorageLimit(raw)).toEqual(expected);
  });

  it.each(['0', '-5', 'abc', '100GB', 'NaN', 'Infinity'])('rejects %j as invalid, never as a limit', (raw) => {
    expect(parseDbStorageLimit(raw)).toEqual({ kind: 'invalid', raw });
  });

  it('publishes bytes, -1 for host, and 0 for unset or invalid (which the rules report)', () => {
    expect(dbStorageLimitGaugeValue({ kind: 'bytes', bytes: 5 * GIB })).toBe(5 * GIB);
    expect(dbStorageLimitGaugeValue({ kind: 'host' })).toBe(-1);
    expect(dbStorageLimitGaugeValue({ kind: 'unset' })).toBe(0);
    expect(dbStorageLimitGaugeValue({ kind: 'invalid', raw: 'abc' })).toBe(0);
  });
});

describe('db storage sampler + series (#11732)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('publishes no size until the first sample, then the size, its database and the sample time', async () => {
    const querySize = vi.fn().mockResolvedValue({ datname: 'breeze', bytes: 42 * GIB });
    const sampler = createDbStorageSampler({
      querySize,
      limit: { kind: 'bytes', bytes: 100 * GIB },
      now: () => 1_700_000_000_000,
    });
    const registry = new Registry();
    registerDbStorageMetrics(registry, sampler);

    let text = await scrape(registry);
    expect(text).not.toMatch(/^breeze_db_size_bytes\{/m);
    expect(text).toMatch(/^breeze_db_storage_last_sample_timestamp_seconds 0$/m);
    expect(text).toMatch(new RegExp(`^breeze_db_storage_limit_bytes ${100 * GIB}$`, 'm'));

    await sampler.sample();

    text = await scrape(registry);
    expect(text).toMatch(new RegExp(`^breeze_db_size_bytes\\{datname="breeze"\\} ${42 * GIB}$`, 'm'));
    expect(text).toMatch(/^breeze_db_storage_last_sample_timestamp_seconds 1700000000$/m);
  });

  it('keeps the last size but not a fresh timestamp when a sample fails, and logs a repeated failure once', async () => {
    let now = 1_000_000;
    const querySize = vi
      .fn()
      .mockResolvedValueOnce({ datname: 'breeze', bytes: 10 * GIB })
      .mockRejectedValue(new Error('permission denied for database breeze'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sampler = createDbStorageSampler({ querySize, limit: { kind: 'unset' }, now: () => now });
    const registry = new Registry();
    registerDbStorageMetrics(registry, sampler);

    await sampler.sample();
    now += 300_000;
    await sampler.sample();
    now += 300_000;
    await sampler.sample();

    const text = await scrape(registry);
    expect(text).toMatch(new RegExp(`^breeze_db_size_bytes\\{datname="breeze"\\} ${10 * GIB}$`, 'm'));
    // The timestamp stays at the last success, so BreezeDbStorageSampleStale fires.
    expect(text).toMatch(/^breeze_db_storage_last_sample_timestamp_seconds 1000$/m);
    expect(text).toMatch(/^breeze_db_storage_limit_bytes 0$/m);
    const failures = warn.mock.calls.filter((call) => String(call[0]).startsWith('[db-storage]'));
    expect(failures).toHaveLength(1);
    expect(String(failures[0]![0])).toContain('permission denied for database breeze');
  });

  it('never runs two samples at once', async () => {
    let release!: (value: { datname: string; bytes: number }) => void;
    const querySize = vi.fn(
      () => new Promise<{ datname: string; bytes: number }>((resolve) => { release = resolve; }),
    );
    const sampler = createDbStorageSampler({ querySize, limit: { kind: 'host' }, now: () => 0 });
    const first = sampler.sample();
    await sampler.sample();
    expect(querySize).toHaveBeenCalledTimes(1);
    release({ datname: 'breeze', bytes: 1 });
    await first;
  });

  it('rejects a size that is not a finite non-negative number instead of publishing it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sampler = createDbStorageSampler({
      querySize: vi.fn().mockResolvedValue({ datname: 'breeze', bytes: Number.NaN }),
      limit: { kind: 'host' },
      now: () => 5_000,
    });
    const registry = new Registry();
    registerDbStorageMetrics(registry, sampler);
    await sampler.sample();
    const text = await scrape(registry);
    expect(text).not.toMatch(/^breeze_db_size_bytes\{/m);
    expect(text).toMatch(/^breeze_db_storage_last_sample_timestamp_seconds 0$/m);
    expect(warn).toHaveBeenCalled();
  });
});
