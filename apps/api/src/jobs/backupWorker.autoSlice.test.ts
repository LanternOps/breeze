import { afterEach, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { createSeedContinuation, createManualBackupJobIfIdle, createScheduledBackupJobIfAbsent, seedCatchUpDue } from '../services/backupJobCreation';
import { seedFingerprints } from '../services/backupSeedBlock';
import { normalizeStorageIdentity } from './backupRetention';
import { __testOnly } from './backupWorker';

const mockDb = vi.hoisted(() => ({transaction: vi.fn(), select: vi.fn(), update: vi.fn()}));
vi.mock('../db', async importOriginal => ({
  ...await importOriginal<typeof import('../db')>(), db: mockDb,
}));

const config = {bucket: 'backups'};
const payload = {paths: ['data']};
const base = {id: 'complete', snapshotId: 'snapshot', manifestSha256: 'a'.repeat(64)};
const storageIdentity = normalizeStorageIdentity('s3', config);
const retry = {
  id: 'series', phase: 'reconciling', nextOrdinal: 1, epoch: 0, baseSnapshotDbId: base.id, storageIdentity,
  ...seedFingerprints({storageIdentity, root: {layout: 'legacy_flat', prefix: null}, payload, incarnationStartedAt: null}),
};

afterEach(() => vi.unstubAllEnvs());

async function pin(later: string, flag: string, capability: number | null, open: boolean, hasBase = true, dispatch?: Record<string, unknown>, closed = false,
  {series = retry, type = 'scheduled'}: {series?: typeof retry & {laterSeries?: boolean}; type?: string} = {}) {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', later);
  const updates = vi.fn();
  const job = {type, featureLinkId: null, backupMode: 'file', seedSeriesId: open ? retry.id : null, seedOrdinal: dispatch ? 1 : null, seedResult: dispatch ? {dispatch} : null};
  const candidates: {sql: string; params: unknown[]}[] = [];
  const tx = {
    execute: vi.fn(),
    insert: () => ({values: () => ({returning: () => [{id: 'opened'}]})}),
    update: () => ({set: (data: unknown) => {
      updates(data);
      if (data && typeof data === 'object' && 'seedSeriesId' in data) Object.assign(job, data);
      return {where: () => ({returning: () => [job]})};
    }}),
    select(columns: Record<string, unknown> = {}) {
      const rows = () => {
        if ('integrityVersion' in columns) return [{integrityVersion: 1, seedVersion: capability, incarnationStartedAt: null}];
        if ('seedSeriesId' in columns) return [job];
        if ('base' in columns) return [{base: series.baseSnapshotDbId, ordinal: series.nextOrdinal}];
        // The open part answers only a query that names it.
        if ('manifestSha256' in columns && candidates.at(-1)?.params.includes('part')) return [{...base, id: 'part', snapshotId: 'part-snapshot'}];
        if ('manifestSha256' in columns) return hasBase ? [base] : [];
        if ('laterSeries' in columns) return open && !closed ? [series] : [];
        if ('id' in columns || 'retirementId' in columns) return []; // No newer snapshot or retirement.
        return [];
      };
      const query = {
        from: () => query, innerJoin: () => query, leftJoin: () => query, orderBy: () => query,
        where: (where: SQL) => {
          if ('manifestSha256' in columns) candidates.push(new PgDialect().sqlToQuery(where));
          return query;
        },
        for: () => 'id' in columns && !('laterSeries' in columns) ? [base] : rows(), limit: rows,
      };
      return query;
    },
  };
  mockDb.transaction.mockImplementationOnce(callback => callback(tx));
  mockDb.select.mockImplementation(tx.select);
  mockDb.update.mockImplementation(tx.update);
  const result = await __testOnly.stampDispatchPinAndIdentity({
    dispatch: {orgId: 'org', payload}, jobId: 'job', configId: 'config', deviceId: 'device',
    mode: 'file', provider: 's3', providerConfig: config,
  });
  return {result, updates, candidateQuery: candidates[0]};
}

it.each([false, true])('pins a verified base with the switch on (open retry %s)', async open => {
  const {result, candidateQuery} = await pin('on', 'on', 2, open);
  expect(result.seed).toMatchObject({autoSlice: true, seriesId: null, baseSnapshotId: base.snapshotId, sliceKind: 'reconcile'});
  if (open) {
    expect(candidateQuery?.sql).not.toContain('expires_at');
    expect(candidateQuery?.params).toContain(base.id);
  } else {
    expect(candidateQuery?.sql).toContain('expires_at');
  }
});

it.each([
  {later: 'off', flag: 'on', capability: 2},
  {later: 'unknown', flag: 'on', capability: 2},
  {later: 'on', flag: 'off', capability: 2},
  {later: 'on', flag: 'on', capability: 1},
  {later: 'on', flag: 'on', capability: 0},
])('keeps an ordinary incremental for a joined retry after a gate change %o', async ({later, flag, capability}) => {
  const {result, updates} = await pin(later, flag, capability, true);
  expect(result.seed).toBeUndefined();
  expect(result.baseSnapshotId).toBe(base.snapshotId);
  expect(updates).toHaveBeenCalledWith(expect.objectContaining({
    seedSeriesId: null, seedOrdinal: null, seedSliceKind: null, seedBaseEpoch: null, seedResult: null,
  }));
  expect(updates).not.toHaveBeenCalledWith(expect.objectContaining({closedAt: expect.anything()}));
});

it.each(['on', 'off'])('checks the exact protected parent even without a joined job (flag %s)', async flag => {
  const {candidateQuery} = await pin('off', flag, 0, false);
  expect(candidateQuery?.sql).toContain('expires_at');
  expect(candidateQuery?.sql).toContain('protectedSeriesId');
  expect(candidateQuery?.sql).toMatch(/closed_at"? is null/i);
  expect(candidateQuery?.params).toContain('org');
});

for (const flag of ['on', 'off']) for (const hasBase of [true, false]) {
  it.each([null, 0, 1, 2, 3])(`selects the wire format with flag ${flag}, base ${hasBase}, capability %s`, async capability => {
    const {result} = await pin('on', flag, capability, false, hasBase);
    expect(result.baseSnapshotId).toBe(hasBase ? base.snapshotId : '');
    if (flag === 'on' && hasBase && capability === 2) {
      expect(result.seed).toMatchObject({autoSlice: true, seriesId: null, sliceKind: 'reconcile', sliceMaxSeconds: 28800});
    } else if (flag === 'on' && !hasBase && (capability === 1 || capability === 2)) {
      expect(result.seed).toMatchObject({seriesId: 'opened', sliceKind: 'seed', sliceMaxSeconds: 3600});
      expect(result.seed).not.toHaveProperty('autoSlice');
    } else {
      expect(result.seed).toBeUndefined();
    }
  });
}

const stamped = {autoSlice: true, orgId: 'org', retrySeriesId: retry.id, baseSnapshotDbId: base.id,
  baseManifestSha256: base.manifestSha256, layoutFingerprint: retry.layoutFingerprint, filterFingerprint: retry.filterFingerprint};

it('redelivers a stamped automatic retry as ordinary against its original verified base after rollback', async () => {
  const {result, updates} = await pin('off', 'on', 2, true, true, stamped);
  expect(result.seed).toBeUndefined();
  expect(result.baseSnapshotId).toBe(base.snapshotId);
  expect(updates).toHaveBeenCalledWith(expect.objectContaining({seedOrdinal: null, seedSeriesId: null}));
});

it.each([{retrySeriesId: 'other'}, {baseSnapshotDbId: 'other'}, {baseManifestSha256: 'b'.repeat(64)}])(
  'requires the same automatic retry on rollback (%o)', async change => {
    await expect(pin('off', 'on', 2, true, true, {...stamped, ...change})).rejects.toThrow('base_unavailable');
  },
);

it('leaves ordinary backups on their normal schedule between monitor ticks after rollback', async () => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', 'off');
  const selection = {orgId: 'org', configId: 'config', deviceId: 'device', featureLinkId: null, backupVersion: '0.110.0',
    id: retry.id, backupMode: 'file' as const};
  const series = {...retry, ...selection, hold: null, holdReason: null, reconcileAttempts: 0};
  const insert = vi.fn((row: unknown) => ({returning: () => [row]}));
  // No job in flight and no failed seed job. An ordinary run has no series
  // stamp, so its failure cannot supply a seed retry deadline.
  const tx = {
    execute: vi.fn(), insert: () => ({values: insert}), update: () => tx, set: () => tx,
    select: () => tx, from: () => tx, innerJoin: () => tx, where: () => tx, orderBy: () => tx,
    for: () => [{series, laterSeries: true, capability: 2, status: 'online'}], limit: () => [],
  };
  mockDb.transaction.mockImplementation(callback => callback(tx));
  for (const minutes of [0, 5]) {
    await createSeedContinuation(selection, new Date(Date.now() + minutes * 60_000), vi.fn());
  }
  expect(insert).not.toHaveBeenCalled();
});

it('keeps a stamped retry on its original base if that base disappears during rollback', async () => {
  await expect(pin('off', 'on', 2, true, false, stamped)).rejects.toThrow('base_unavailable');
});

it.each([
  ['off', 1, 'seeding_disabled'], ['on', 0, 'helper_downgraded'],
] as const)('keeps the cancellation reason when a queued first backup closes (%s)', async (flag, capability, reason) => {
  await expect(pin('off', flag, capability, true, true, undefined, true)).rejects.toThrow(reason);
});

for (const hold of ['paused', 'stalled', 'unsupported_destination', 'not_converging']) {
  it.each(['scheduled', 'manual', 'catch-up', 'monitor'])(`handles a %s start while a later series is ${hold}`, async start => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', 'on');
    const key = {orgId: 'org', configId: 'config', deviceId: 'device', featureLinkId: null, backupMode: 'file' as const};
    const series = {...retry, ...key, hold: hold === 'not_converging' ? null : hold,
      holdReason: 'operator', reconcileAttempts: hold === 'not_converging' ? 3 : 0};
    const insert = vi.fn((row: object) => ({returning: () => [{seedSeriesId: null, ...row}]}));
    const tx = {
      execute: async () => [{acquired: true}], insert: () => ({values: insert}),
      update: () => tx, set: () => tx, select: () => tx, from: () => tx, innerJoin: () => tx,
      where: () => tx, orderBy: () => tx, limit: () => [],
      for: () => [{series, capability: 2, status: 'online', laterSeries: true}],
    };
    mockDb.transaction.mockImplementation(callback => callback(tx));
    mockDb.select.mockReturnValue({from: () => ({where: () => ({limit: () => [{...key, seedSeriesId: null}]})})});
    if (start === 'monitor') {
      expect(await createSeedContinuation({...key, id: retry.id, backupVersion: null}, new Date(), vi.fn())).toBeNull();
      expect(insert).not.toHaveBeenCalled();
    } else if (start === 'catch-up') {
      expect(await seedCatchUpDue({...key, jobId: 'job'})).toBe(true);
    } else {
      const result = start === 'manual' ? await createManualBackupJobIfIdle({...key, helperQueues: true, reportSeedNotDue: true})
        : await createScheduledBackupJobIfAbsent({...key, helperQueues: true, occurrenceKey: 'daily'});
      expect(result).toMatchObject({created: true, job: {seedSeriesId: null}});
    }
  });
}

// A part of a later backup, queued by the schedule, by hand or by the monitor
// before the setting changed. The original complete backup is still the base of
// an ordinary run. The part itself never is.
const openPart = {...retry, epoch: 1, nextOrdinal: 2, baseSnapshotDbId: 'part', laterSeries: true};

it.each(['scheduled', 'manual'])('runs a joined %s start as an ordinary backup once later parts are off', async type => {
  const {result, updates} = await pin('off', 'on', 2, true, true, undefined, false, {series: openPart, type});
  expect(result.seed).toBeUndefined();
  expect(result.baseSnapshotId).toBe(base.snapshotId);
  expect(updates).toHaveBeenCalledWith(expect.objectContaining({seedSeriesId: null, seedOrdinal: null}));
  expect(updates).not.toHaveBeenCalledWith(expect.objectContaining({closedAt: expect.anything()}));
});

it('stops a continuation of the monitor and pauses the series once later parts are off', async () => {
  await expect(pin('off', 'on', 2, true, true, undefined, false, {series: openPart, type: 'incremental'}))
    .rejects.toMatchObject({name: 'Error', message: 'seeding_disabled', seriesId: retry.id});
});

it('goes on with the open part while the setting is on, and with a first backup while it is off', async () => {
  const {result} = await pin('on', 'on', 2, true, true, undefined, false, {series: openPart, type: 'incremental'});
  expect(result.seed).toMatchObject({seriesId: retry.id, ordinal: 2, sliceKind: 'reconcile', baseSnapshotId: 'part-snapshot'});
  expect(result.seed).not.toHaveProperty('autoSlice');
  const first = await pin('off', 'on', 2, true, true, undefined, false,
    {series: {...openPart, laterSeries: false}, type: 'incremental'});
  expect(first.result.seed).toMatchObject({seriesId: retry.id, ordinal: 2});
});
