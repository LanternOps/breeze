import { expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as creation from './backupJobCreation';
import { openSeriesParentSql, supersedeSeed, seedSelectionLock, buildSeedBlock, prepareSeedDispatch, seedFingerprints, stampSeedDispatch } from './backupSeedBlock';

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
function fakeTx(series: unknown[] = [], complete: unknown[] = [], job: Record<string, unknown> = {}, taker: unknown[] = []) {
  const rows = [
    [{featureLinkId: null, backupMode: 'file', seedSeriesId: null, backupVersion: '1.0.0', ...job}],
    series, complete, taker,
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

it('leaves the ordinary incremental or full fallback and its fullBackupReason untouched', async () => {
  for (const candidate of [null, {snapshotId: 'base', baseAttestation: {manifestSha256: 'b'.repeat(64)}}]) {
    const {tx, set, values} = fakeTx([], [{id: 'complete'}]);
    const plan = await prepareSeedDispatch(tx, input);
    const block = await stampSeedDispatch(tx, plan!, candidate);
    expect(values).not.toHaveBeenCalled();
    expect(block).toBeUndefined();
    expect(set).not.toHaveBeenCalled();
  }
});

it('still refuses an unattested candidate before ordinary incremental dispatch', async () => {
  const {tx, set, values} = fakeTx();
  const plan = await prepareSeedDispatch(tx, input);
  await expect(stampSeedDispatch(tx, plan!, {snapshotId: 'base', baseAttestation: null})).rejects.toThrow('base_unavailable');
  expect(values).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
});

it('preserves a series-less stamp on delivery retry after an upgrade', async () => {
  const {tx, values} = fakeTx([], [], {seedOrdinal: 1});
  const plan = await prepareSeedDispatch(tx, input);
  const candidate = {snapshotId: 'base', baseAttestation: {manifestSha256: 'b'.repeat(64)}};
  expect(await stampSeedDispatch(tx, plan!, candidate)).toMatchObject({seriesId: null, baseSnapshotId: 'base'});
  expect(values).not.toHaveBeenCalled();
});

it('continues an open series with its pinned base', async () => {
  const {tx, set, values} = fakeTx([openSeries], [], {seedSeriesId: 'series'});
  const plan = await prepareSeedDispatch(tx, input);
  const candidate = {snapshotId: 'checkpoint', baseAttestation: {manifestSha256: 'b'.repeat(64)}};
  expect(await stampSeedDispatch(tx, plan!, candidate)).toMatchObject({
    seriesId: 'series', ordinal: 2, baseSnapshotId: 'checkpoint',
  });
  expect(values).not.toHaveBeenCalled();
  expect(set).toHaveBeenCalledWith(expect.objectContaining({seedSeriesId: 'series', fullBackupReason: null}));
});

it('does not build from a held or pending series', async () => {
  for (const state of [{hold: 'paused'}, {pendingSnapshotDbId: 'pending'}]) {
    const {tx} = fakeTx([{...seedFingerprints(layout), id: 'series', ...state}]);
    expect(await prepareSeedDispatch(tx, input)).toBeUndefined();
  }
});

it('distinguishes an epoch-zero retry of a later run from a first backup', async () => {
  const {tx} = fakeTx([{ ...seedFingerprints(layout), id: 'series', storageIdentity: layout.storageIdentity,
    epoch: 0, nextOrdinal: 1, baseSnapshotDbId: 'prior-complete' }], [], {seedSeriesId: 'series'});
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

const openSeries = {
  ...seedFingerprints(layout), id: 'series', storageIdentity: layout.storageIdentity,
  epoch: 1, nextOrdinal: 2, baseSnapshotDbId: 'checkpoint', bytesCovered: 512,
};

it('bounds the seed command by the policy close including seconds already elapsed', () => {
  const stamp = {...seedFingerprints(layout), ordinal: 1, seriesId: 'series', sliceKind: 'seed' as const, baseEpoch: 0};
  const now = new Date('2026-01-01T09:54:10.001Z');
  const end = new Date('2026-01-01T10:00:00Z');
  expect(buildSeedBlock(stamp, null, end, now)).toMatchObject({sliceMaxSeconds: 349, windowClosesAt: end.toISOString()});
  expect(() => buildSeedBlock(stamp, null, end, end)).toThrow('seed_window_closed');
});

it.each([null, 'unsupported_destination'])('supersedes layout changes, including hold %s', async hold => {
  const {tx, set, values} = fakeTx([{...openSeries, layoutFingerprint: 'old', hold}], [], {seedSeriesId: 'series'});
  const plan = await prepareSeedDispatch(tx, input);
  expect(set).toHaveBeenCalledWith(expect.objectContaining({phase: 'superseded', closeReason: 'layout_changed'}));
  expect(values).toHaveBeenCalledWith(expect.objectContaining({...seedFingerprints(layout), restartedFromBytes: 512}));
  expect(set).not.toHaveBeenCalledWith(expect.objectContaining({notificationHeld: false}));
  expect(plan).toMatchObject({seriesId: 'opened', ordinal: 1, baseEpoch: 0, sliceKind: 'seed'});
});

it('transfers the original protection to the restarted series before dispatch', async () => {
  const {tx, set} = fakeTx([{...openSeries, storageIdentity: 'old'}], [], {seedSeriesId: 'series'});
  await prepareSeedDispatch(tx, input);
  const transfer = set.mock.calls.map(([v]) => v.seedResult).find(Boolean);
  expect(transfer).toBeDefined();
  expect(new PgDialect().sqlToQuery(transfer).params).toContain('opened');
});

it('updates only filters and keeps the existing checkpoint', async () => {
  const {tx, set, values} = fakeTx([{...openSeries, filterFingerprint: 'old'}], [], {seedSeriesId: 'series'});
  expect(await prepareSeedDispatch(tx, input)).toMatchObject({seriesId: 'series', ordinal: 2, baseEpoch: 1});
  expect(values).not.toHaveBeenCalled();
  expect(set).toHaveBeenCalledWith({filterFingerprint: openSeries.filterFingerprint, bytesCovered: null, updatedAt: expect.any(Date)});
});

it('supersedes an epoch-zero first attempt after an ordinary completion and clears the creation stamp', async () => {
  const {tx, set, values} = fakeTx([{...openSeries, epoch: 0, nextOrdinal: 1, baseSnapshotDbId: null}],
    [{id: 'complete'}], {seedSeriesId: 'series'});
  const plan = await prepareSeedDispatch(tx, input);
  expect(set).toHaveBeenCalledWith(expect.objectContaining({phase: 'superseded', closeReason: 'ordinary_backup_completed'}));
  expect(set).not.toHaveBeenCalledWith(expect.objectContaining({notificationHeld: false}));
  expect(set).toHaveBeenCalledWith(expect.objectContaining({seedSeriesId: null, seedOrdinal: null}));
  expect(plan).toMatchObject({seriesId: null, baseEpoch: 0, ordinal: 1});
  expect(values).not.toHaveBeenCalled();
});

it('rechecks backoff at dispatch', async () => {
  const {tx} = fakeTx([{...openSeries, nextEligibleAt: new Date(Date.now() + 60_000)}], [], {seedSeriesId: 'series'});
  await expect(prepareSeedDispatch(tx, input)).rejects.toThrow('seed_not_due');
});

vi.mock('./featureConfigResolver', () => ({
  resolveBackupConfigForDevice: async () => ({
    featureLinkId: 'link', configId: 'c', resolvedTimezone: 'UTC',
    settings: {schedule: {windowStart: '22:00', windowEnd: '06:00'}},
  }),
}));

it.each(['catch-up', 'run now'])('keeps an unstamped %s ordinary outside the window with an unsupported destination', async type => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'));
    const {tx} = fakeTx([{...openSeries, hold: 'unsupported_destination'}], [],
      {featureLinkId: 'link', type: type === 'catch-up' ? 'scheduled' : 'manual'});
    await expect(prepareSeedDispatch(tx, input)).resolves.toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('checks a stamped slice’s operator pause before reporting a closed window', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'));
    const {tx} = fakeTx([{...openSeries, hold: 'paused'}], [], {featureLinkId: 'link', seedSeriesId: 'series'});
    await expect(prepareSeedDispatch(tx, input)).rejects.toThrow('seed_not_due');
  } finally {
    vi.useRealTimers();
  }
});

it.each([null, 'unsupported_destination', 'paused', 'stalled', 'waiting_for_window', 'helper_downgraded'])(
  'never adopts an ordinary job into an existing series with hold %s', async hold => {
    const {tx, set} = fakeTx([{...openSeries, hold}]);
    await expect(prepareSeedDispatch(tx, input)).resolves.toBeUndefined();
    expect(set).not.toHaveBeenCalled();
  });

it('keeps an unstamped downgrade job ordinary when capability returns during backoff', async () => {
  const {tx} = fakeTx([{...openSeries, nextEligibleAt: new Date(Date.now() + 60_000)}]);
  await expect(prepareSeedDispatch(tx, input)).resolves.toBeUndefined();
});

it('carries the original grace start through a layout restart', async () => {
  const openedAt = new Date('2026-01-01');
  const {tx, values} = fakeTx([{...openSeries, openedAt, layoutFingerprint: 'old'}], [], {seedSeriesId: 'series'});
  await prepareSeedDispatch(tx, input);
  expect(values).toHaveBeenCalledWith(expect.objectContaining({openedAt}));
});

it.each(['base_lost', 'layout_changed'] as const)('queues held breaches on %s without a successor', async reason => {
  const {tx, set} = fakeTx();
  await supersedeSeed(tx, 'series', input.orgId, input.deviceId, new Date(), reason);
  expect(set).toHaveBeenCalledWith(expect.objectContaining({notificationHeld: false, details: expect.anything()}));
});

const verified = {id: 'prior-complete', snapshotId: 'base', baseAttestation: {manifestSha256: 'b'.repeat(64)}};
const auto = {autoSlice: true, ordinal: 1, baseEpoch: 0, sliceKind: 'reconcile', seriesId: null,
  sliceMaxSeconds: 28800, protocolVersion: 1, baseSnapshotId: 'base', baseManifestSha256: 'b'.repeat(64)};

it('stamps a verified later run without opening a series, retaining its dispatch identity', async () => {
  const {tx, set, values} = fakeTx();
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: true});
  expect(await stampSeedDispatch(tx, plan!, verified)).toMatchObject({...auto, ...seedFingerprints(layout)});
  expect(values).not.toHaveBeenCalled();
  expect(set).toHaveBeenCalledWith(expect.objectContaining({
    seedSliceKind: 'reconcile', seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0,
    seedResult: {dispatch: expect.objectContaining({...seedFingerprints(layout), autoSlice: true,
      orgId: input.orgId, baseSnapshotDbId: verified.id, baseManifestSha256: verified.baseAttestation.manifestSha256})},
  }));
  const close = new Date(9000_000);
  expect(buildSeedBlock({...auto, sliceKind: 'reconcile', ...seedFingerprints(layout)}, verified, close, new Date(0)))
    .toMatchObject({sliceMaxSeconds: 9000, windowClosesAt: close.toISOString()});
});

// The base is the closing part of a series that left out a file that takes
// longer than one run allows. One ordinary backup gets the turn to store it.
it.each([
  ['nobody had the turn', null, [], true],
  ['this job has it already', 'j', [], true],
  ['that job was cancelled before it started', 'other', [{startedAt: null, status: 'cancelled'}], true],
  ['that job failed before it started', 'other', [{startedAt: null, status: 'failed'}], true],
  ['that job still waits for its start', 'other', [{startedAt: null, status: 'pending'}], false],
  ['that job runs', 'other', [{startedAt: new Date(), status: 'running'}], false],
  ['that job failed', 'other', [{startedAt: new Date(), status: 'failed'}], false],
  ['that job was cancelled while it ran', 'other', [{startedAt: new Date(), status: 'cancelled'}], false],
  ['that job is gone', 'other', [], false],
])('gives one ordinary backup the turn after a file that fits no run: %s', async (_name, takenBy, taker, ordinary) => {
  const {tx, set} = fakeTx([], [{jobId: 'closing', takenBy}], {}, taker);
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: true});
  const block = await stampSeedDispatch(tx, plan!, verified);
  if (ordinary) expect(block).toBeUndefined();
  else expect(block).toMatchObject(auto);
  // An ordinary job carries no stamp. Only the turn itself is written, once.
  expect(set).toHaveBeenCalledTimes(ordinary && takenBy === 'j' ? 0 : 1);
  if (ordinary) expect(set).not.toHaveBeenCalledWith(expect.objectContaining({seedOrdinal: 1}));
});

it('never reads the turn without the setting for later backups', async () => {
  const {tx, set} = fakeTx([], [{jobId: 'closing', takenBy: null}]);
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: false});
  const select = vi.spyOn(tx, 'select');
  expect(await stampSeedDispatch(tx, plan!, verified)).toBeUndefined();
  expect(select).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
});

it('keeps the original auto stamp on redispatch and refuses a different base or selection', async () => {
  const dispatch = {...seedFingerprints(layout), autoSlice: true, orgId: input.orgId,
    baseSnapshotDbId: verified.id, baseManifestSha256: verified.baseAttestation.manifestSha256,
    dispatchedAt: new Date(0).toISOString()};
  const job = {seedOrdinal: 1, seedResult: {dispatch}};
  const {tx, set} = fakeTx([], [], job);
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: true});
  expect(await stampSeedDispatch(tx, plan!, verified)).toMatchObject(auto);
  expect(set).toHaveBeenCalledWith(expect.objectContaining({seedResult: {dispatch}}));
  await expect(stampSeedDispatch(tx, plan!, {...verified, id: 'other'})).rejects.toThrow('base_unavailable');
  const changed = fakeTx([], [], job);
  await expect(async () => {
    const retry = await prepareSeedDispatch(changed.tx, {...input, autoSlice: true, payload: {paths: ['changed']}});
    await stampSeedDispatch(changed.tx, retry!, verified);
  }).rejects.toThrow('base_unavailable');
});

it('retries a dropped reconcile checkpoint with the same wire mode and keeps the series on the job', async () => {
  const {tx, set} = fakeTx([{...openSeries, phase: 'reconciling', epoch: 0, nextOrdinal: 1,
    baseSnapshotDbId: verified.id}], [], {seedSeriesId: 'series'});
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: true});
  expect(await stampSeedDispatch(tx, plan!, verified)).toMatchObject(auto);
  expect(set).toHaveBeenCalledWith(expect.objectContaining({seedSeriesId: 'series', seedSliceKind: 'reconcile'}));
});

it('supersedes an automatic retry after a more recent ordinary completion', async () => {
  const {tx, set} = fakeTx([{...openSeries, phase: 'reconciling', epoch: 0, nextOrdinal: 1,
    baseSnapshotDbId: verified.id, openedAt: new Date(1)}], [{id: 'newer'}], {seedSeriesId: 'series'});
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: true});
  expect(plan?.seriesId).toBeNull();
  expect(set).toHaveBeenCalledWith(expect.objectContaining({phase: 'superseded', closeReason: 'ordinary_backup_completed'}));
});

it('detaches an unstamped scheduled catch-up joined before a later series stalled', async () => {
  const {tx, set} = fakeTx([{...openSeries, phase: 'reconciling', epoch: 0, nextOrdinal: 1,
    baseSnapshotDbId: verified.id, hold: 'stalled'}], [], {seedSeriesId: 'series', type: 'scheduled'});
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: true});
  expect(await stampSeedDispatch(tx, plan!, verified)).toBeUndefined();
  expect(set).toHaveBeenCalledWith(expect.objectContaining({seedSeriesId: null}));
});

it.each([0, 1])('selects a complete base again after changing paths at epoch %i', async epoch => {
  const {tx, set, values} = fakeTx([{...openSeries, laterSeries: true, epoch, nextOrdinal: epoch + 1,
    phase: 'reconciling', layoutFingerprint: 'old'}], [], {seedSeriesId: 'series'});
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: true});
  expect(set).toHaveBeenCalledWith(expect.objectContaining({phase: 'superseded'}));
  expect(plan?.seriesId).toBeNull();
  expect(await stampSeedDispatch(tx, plan!, verified)).toMatchObject(auto);
  expect(values).not.toHaveBeenCalledWith(expect.objectContaining({phase: 'inventorying'}));
});

it('uses an ordinary full backup when a changed bucket has no usable complete base', async () => {
  const {tx, values} = fakeTx([{...openSeries, laterSeries: true, storageIdentity: 'old'}],
    [], {seedSeriesId: 'series'});
  const plan = await prepareSeedDispatch(tx, {...input, autoSlice: true});
  expect(await stampSeedDispatch(tx, plan!, null)).toBeUndefined();
  expect(values).not.toHaveBeenCalled();
});

it.each(['feature_link_id', 'backup_mode'])('matches the parent, request and original part by %s', column => {
  const {sql} = new PgDialect().sqlToQuery(openSeriesParentSql('org', 'job'));
  expect(sql).toContain(`demand.${column} is not distinct from active.${column}`);
  expect(sql).toContain(`active.${column} is not distinct from "backup_jobs"."${column}"`);
  expect(sql).toContain(`pin.${column} is not distinct from active.${column}`);
});
