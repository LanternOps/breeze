import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  BackupGcLiveSetBudgetError, createGcRunHasher, ExactLiveKeySet, HashedLiveKeySet,
  resolveBackupGcLiveSetMode,
} from './backupGcLiveSet';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('uses one random salt per run and preserves every UTF-16 code unit', () => {
  const salt = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const hash = createGcRunHasher(salt);
  const keys = ['a', '文', '\uD800', '\uDC00', '�', '💾'];
  expect(new Set(keys.map(hash)).size).toBe(keys.length);
  for (const key of keys) {
    expect(hash(key)).toBe(createHash('sha256').update(salt).update(Buffer.from(key, 'utf16le')).digest().readBigUInt64BE());
  }
  expect(createGcRunHasher()('a')).not.toBe(createGcRunHasher()('a'));
});

it('defaults to hashed and warns once for unsupported modes', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const mode of [undefined, '', 'hashed', 'exact']) {
    vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', mode);
    expect(resolveBackupGcLiveSetMode()).toBe(mode || 'hashed');
  }
  for (const mode of ['Exact', ' EXACT ', 'EXACT']) {
    vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', mode);
    expect(resolveBackupGcLiveSetMode()).toBe('exact');
  }
  vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', '  ');
  expect(resolveBackupGcLiveSetMode()).toBe('hashed');
  expect(warn).not.toHaveBeenCalled();
  vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', 'bad');
  expect(resolveBackupGcLiveSetMode()).toBe('hashed');
  expect(resolveBackupGcLiveSetMode()).toBe('hashed');
  expect(warn).toHaveBeenCalledOnce();
});

it('merges interleaved batches, including unsigned endpoints, without losing a key', () => {
  const set = new HashedLiveKeySet(10000, BigInt, 3);
  const keys = ['12', '0', '8', '4', '12', '18', '1', '18446744073709551615', '2', '4'];
  for (const key of keys) set.add(key, 'g');
  set.seal();
  for (const key of keys) expect(set.has(key)).toBe(true);
  expect(set.has('3')).toBe(false);
  expect(set.size).toBe(8);
  expect(set.chargedBytes).toBe(128);
});

it('a collision keeps both keys and charges one entry', () => {
  const set = new HashedLiveKeySet(72, () => 0n);
  set.add('live', 'A');
  set.add('other', 'B');
  set.seal();
  expect(set.has('live')).toBe(true);
  expect(set.has('other')).toBe(true);
  expect(set.has('garbage')).toBe(true);
  expect(set.size).toBe(1);
});

it('charges held plus pending, once per distinct key, and refuses a partial lookup', () => {
  const set = new HashedLiveKeySet(144, BigInt, 2);
  set.add('1', null);
  set.add('1', null);
  expect(set.chargedBytes).toBe(72);
  set.add('2', null);
  expect(set.chargedBytes).toBe(32);
  set.add('1', null);
  set.add('3', null);
  expect(set.chargedBytes).toBe(104);
  expect(() => set.has('3')).toThrow();
  expect(() => set.add('4', null)).toThrow(BackupGcLiveSetBudgetError);
  expect(() => new HashedLiveKeySet(71, BigInt).add('1', null)).toThrow(BackupGcLiveSetBudgetError);
  expect(() => new HashedLiveKeySet(23, BigInt).add('1', null)).toThrow(BackupGcLiveSetBudgetError);
});

it('preserves exact charging and copies lone surrogates losslessly', () => {
  const set = new ExactLiveKeySet(195);
  set.add('é', null);
  set.add('é', null);
  set.add('\uD800', null);
  expect(set.chargedBytes).toBe(195);
  expect(() => set.add('x', null)).toThrow(BackupGcLiveSetBudgetError);
  set.seal();
  expect(set.has('\uD800')).toBe(true);
  expect(set.has('�')).toBe(false);
});


it.each([97, 251])('matches a seeded u64 set across batches of %i', batchSize => {
  let seed = 14087n;
  const next = () => {
    seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1442695040888963407n);
    return seed;
  };
  const set = new HashedLiveKeySet(1_000_000, BigInt, batchSize);
  const reference = new Set<bigint>();
  const insert = (value: bigint) => {
    set.add(String(value), null);
    reference.add(value);
  };
  insert(0n);
  insert(0xffffffffffffffffn);
  for (let i = 0; i < 30_000; i++) {
    const value = next();
    insert(value);
    if (i % 5 === 0) insert(value);
    if (i % 17 === 0) insert(0n);
  }
  set.seal();
  expect(set.size).toBe(reference.size);
  for (const value of reference) expect(set.has(String(value))).toBe(true);
  for (let i = 0; i < 1000; i++) {
    const value = next();
    expect(reference.has(value)).toBe(false);
    expect(set.has(String(value))).toBe(false);
  }
  const fullBatches = Math.floor(reference.size / batchSize);
  expect(set.peakChargedBytes).toBe((fullBatches - 1) * batchSize * 16 + batchSize * 72);
});
