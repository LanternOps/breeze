import { expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as creation from './backupJobCreation';
import { seedSelectionLock, buildSeedBlock, prepareSeedDispatch, seedFingerprints, stampSeedDispatch } from './backupSeedBlock';

const layout = {
  storageIdentity: 's3::bucket', root: {layout: 'legacy_flat', prefix: null} as const,
  incarnationStartedAt: null, payload: {paths: ['a', 'b'], excludes: ['Z', 'a']},
};

it('binds ordered roots, key root, storage and incarnation independently of sorted filters', () => {
  const fp = seedFingerprints(layout);
  expect(fp.layoutFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(seedFingerprints({...layout, payload: {paths: ['a','b'], excludes: ['a','Z']}})).toEqual(fp);
  for (const change of [
    {storageIdentity: 'other'}, {incarnationStartedAt: new Date(1)},
    {root: {layout: 'prefixed_flat', prefix: 'other'} as const}, {payload: {paths: ['b','a']}},
  ]) expect(seedFingerprints({...layout, ...change}).layoutFingerprint).not.toBe(fp.layoutFingerprint);
  const changed = seedFingerprints({...layout, payload: {paths: ['a','b'], excludes: []}});
  expect(changed.layoutFingerprint).toBe(fp.layoutFingerprint);
  expect(changed.filterFingerprint).not.toBe(fp.filterFingerprint);
});

it('requires an exact attested base after ordinal one', () => {
  const fp = seedFingerprints(layout);
  const first = {seriesId: 'series', ordinal: 1, baseEpoch: 0, sliceKind: 'seed' as const, ...fp};
  expect(buildSeedBlock(first, null)).toEqual({...first, protocolVersion: 1, sliceMaxSeconds: 3600,
    baseSnapshotId: null, baseManifestSha256: null, windowClosesAt: null,
    stopPublishSeconds: 900, reserveSeconds: 7200, lowWaterFraction: 0.1});
  const next = {...first, ordinal: 2, baseEpoch: 1, sliceKind: 'reconcile' as const};
  expect(() => buildSeedBlock(next, null)).toThrow('base_unavailable');
  expect(() => buildSeedBlock(next, {snapshotId: 'base', baseAttestation: null})).toThrow('base_unavailable');
  const base = {snapshotId: 'base', baseAttestation: {manifestSha256: 'a'.repeat(64)}};
  expect(buildSeedBlock(next, base)).toMatchObject({...next, sliceMaxSeconds: 28800,
    baseSnapshotId: 'base', baseManifestSha256: base.baseAttestation.manifestSha256});
  expect(buildSeedBlock({...first, seriesId: null}, base)).toMatchObject({seriesId: null, baseSnapshotId: 'base'});
});

const input = {...layout, jobId: 'j', orgId: 'o', configId: 'c', deviceId: 'd'};
function fakeTx(series: unknown[] = [], complete: unknown[] = []) {
  const rows = [
    [{featureLinkId: null, backupMode: 'file', seedSeriesId: null, backupVersion: '1.0.0'}],
    series, complete,
  ];
  const set = vi.fn();
  const values = vi.fn();
  const tx = {
    execute: vi.fn(),
    select() {
      const chain = {
        from: () => chain, innerJoin: () => chain, where: () => chain,
        for: () => rows.shift(), limit: () => rows.shift(),
      };
      return chain;
    },
    insert: () => ({values: (v: unknown) => {
      values(v);
      return {returning: () => [{id: 'opened'}]};
    }}),
    update: () => ({set: (v: unknown) => {
      set(v);
      return {where: () => ({returning: () => [{id: 'j'}]})};
    }}),
  };
  return { tx: tx as unknown as Parameters<typeof prepareSeedDispatch>[0], set, values };
}

it('opens a first series under the selection lock and stamps the job before delivery', async () => {
  const {tx, set, values} = fakeTx();
  const plan = await prepareSeedDispatch(tx, input);
  expect(tx.execute).toHaveBeenCalledOnce();
  expect(await stampSeedDispatch(tx, plan!, null)).toMatchObject({seriesId: 'opened', ordinal: 1});
  expect(values).toHaveBeenCalledWith(expect.objectContaining({orgId: 'o', deviceId: 'd', phase: 'inventorying'}));
  expect(set).toHaveBeenCalledWith(expect.objectContaining({
    seedSeriesId: 'opened', seedBaseEpoch: 0, seedSliceKind: 'seed', seedOrdinal: 1,
  }));
});

it('leaves later runs series-less until they checkpoint and keeps full fallback without an eligible base', async () => {
  for (const candidate of [null, {snapshotId: 'base', baseAttestation: {manifestSha256: 'b'.repeat(64)}}]) {
    const {tx, set, values} = fakeTx([], [{id: 'complete'}]);
    const plan = await prepareSeedDispatch(tx, input);
    const block = await stampSeedDispatch(tx, plan!, candidate);
    expect(values).not.toHaveBeenCalled();
    if (candidate) {
      expect(block).toMatchObject({seriesId: null, baseSnapshotId: 'base'});
      expect(set).toHaveBeenCalledOnce();
    } else {
      expect(block).toBeUndefined();
      expect(set).not.toHaveBeenCalled();
    }
  }
});

it('does not build from a held or pending series', async () => {
  for (const state of [{hold: 'paused'}, {pendingSnapshotDbId: 'pending'}]) {
    const {tx} = fakeTx([{...seedFingerprints(layout), id: 'series', ...state}]);
    expect(await prepareSeedDispatch(tx, input)).toBeUndefined();
  }
});

it('distinguishes an epoch-zero retry of a later run from a first backup', async () => {
  const {tx} = fakeTx([{ ...seedFingerprints(layout), id: 'series', storageIdentity: layout.storageIdentity,
    epoch: 0, nextOrdinal: 1, baseSnapshotDbId: 'prior-complete' }]);
  const plan = await prepareSeedDispatch(tx, input);
  expect(plan).toMatchObject({seriesId: 'series', priorCompleteBase: 'prior-complete'});
  await expect(stampSeedDispatch(tx, plan!, null)).rejects.toThrow('base_unavailable');
});

it.each([null, '0.109.0', '0.110.0'])('shares the creation selection key for helper %s', version => {
  const queues = version === '0.110.0';
  for (const fields of [{featureLinkId: null, backupMode: null}, {featureLinkId: 'link', backupMode: 'file' as const}]) {
    const selection = {...input, ...fields};
    const query = new PgDialect().sqlToQuery(seedSelectionLock(selection, version));
    const shared = vi.spyOn(creation, 'selectionLockKey');
    try {
      const key = creation.selectionLockKey(selection, queues);
      expect(query.params).toEqual([key]);
      shared.mockClear();
      seedSelectionLock(selection, version);
      expect(shared).toHaveBeenCalledWith(selection, queues);
    } finally {
      shared.mockRestore();
    }
  }
});
