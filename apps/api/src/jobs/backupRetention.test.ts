import { v4Fixture } from '../services/backupManifestSource.testFixture';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import v8 from 'node:v8';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { backupSnapshots } from '../db/schema';
import { ExactLiveKeySet } from './backupGcLiveSet';
import { PgDialect } from 'drizzle-orm/pg-core';

// ── Chainable Drizzle mock ────────────────────────────────────────────────
//
// Drizzle query builders are awaited directly (no explicit `.then()` call in
// source), so each intermediate method (`.from()`, `.where()`, `.leftJoin()`,
// etc.) must return an object that is itself awaitable. `chainable(rows)`
// returns an object whose chain methods are all no-ops returning itself,
// and whose `.then()` resolves with `rows` — letting one helper stand in for
// every query shape in backupRetention.ts (selects with joins/orderBy, plain
// deletes) without hand-rolling a different mock per call site.
function chainable(rows: unknown[]) {
  const obj: Record<string, unknown> = {
    from: () => obj,
    where: () => obj,
    leftJoin: () => obj,
    innerJoin: () => obj,
    orderBy: () => obj,
    groupBy: () => obj,
    limit: () => obj,
    for: () => obj,
    set: () => obj, // db.update(...).set({...}) — returns itself so .where()/.returning() still chain
    returning: () => obj, // db.delete(...).returning() / db.update(...).returning()
    then: (resolve: (v: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return obj;
}

const selectQueue: unknown[][] = [];
const insertedRows: unknown[] = [];
// Captures every db.update(<table>).set(<payload>) call so a test can assert
// WHICH row(s) a write targeted (review round 1, finding 5: proving the
// cross-identity snapshotId self-heal collision guard needs to see the
// actual .set() payload, which the generic `chainable` no-op can't record).
const updateCalls: { table: unknown; payload: Record<string, unknown> }[] = [];

const mockDb = {
  select: vi.fn(() => chainable(selectQueue.shift() ?? [])),
  // selectDistinct shares the SAME selectQueue as select — from the test's
  // perspective they're both just "the next db read in source order".
  // identityHasLegacyHelper (D18 W02 capability gate) is the only
  // selectDistinct call site in backupRetention.ts.
  selectDistinct: vi.fn(() => chainable(selectQueue.shift() ?? [])),
  delete: vi.fn(() => chainable([])),
  // Raw statements: the device row's key-share lock each retirement takes
  // first (same order as device purge). Returns no rows.
  execute: vi.fn(async (): Promise<unknown[]> => []),
  update: vi.fn((table: unknown) => ({
    set: (payload: Record<string, unknown>) => {
      updateCalls.push({ table, payload });
      return chainable([]);
    },
  })),
  insert: vi.fn((_table: unknown) => ({
    values: (v: unknown) => {
      insertedRows.push(v);
      return chainable([]);
    },
  })),
};

const assertOutsideHeldDbContextMock = vi.fn();
vi.mock('../db', () => ({
  db: mockDb,
  withDbTransaction: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  // D18 §3.7 review fix: cleanupExpiredSnapshots/sweepStorageIdentity assert
  // no ambient context is held on entry — a pass-through here (this suite's
  // mock has no real context tracking), but still a vi.fn() so the §3.7
  // tripwire test can assert it fires with the right operation label.
  assertOutsideHeldDbContext: assertOutsideHeldDbContextMock,
}));

// Redis-backed failed-key skip set (D18 W02, Task 6) — shared non-blocking
// client mock, mirroring alertCooldown.ts's isRedisAvailable()/getRedis() usage.
const redisSaddMock = vi.fn();
const redisExpireMock = vi.fn();
const redisSmembersMock = vi.fn();
let redisAvailableForTest = true;
vi.mock('../services/redis', () => ({
  isRedisAvailable: () => redisAvailableForTest,
  getRedis: () => (redisAvailableForTest ? { sadd: redisSaddMock, expire: redisExpireMock, smembers: redisSmembersMock } : null),
}));

// notFoundError mirrors what isBackupObjectNotFound (backupSnapshotStorage.ts)
// recognizes as "object absent" (S3's NoSuchKey / local's ENOENT) — used
// below as fetchBackupObjectTextMock's DEFAULT (base) implementation.
function notFoundError(): Error {
  return Object.assign(new Error('not found'), { name: 'NoSuchKey' });
}

// fetchBackupObjectTextMock's base implementation always rejects "not found".
// markLiveBackupObjects now fetches TWO keys per snapshot — the ordinary
// manifest, then (D15) the system-state manifest — and the vast majority of
// tests in this file only care about the ordinary one. vi.fn()'s queued
// `.mockResolvedValueOnce`/`.mockRejectedValueOnce` calls are consumed
// strictly in CALL order regardless of the key argument, so as long as each
// test queues exactly one entry per snapshot's ORDINARY manifest fetch (the
// existing, unchanged convention), the interleaved system-state fetch calls
// fall through to this base implementation and resolve as "no system state
// for this snapshot" — the routine, expected case for a file-mode snapshot —
// without every pre-existing test needing to queue a second entry. Tests that
// DO care about system-state behavior override this per-call via
// `mockImplementation`/explicit `.Once` queuing, same as any other vi.fn().
const fetchBackupObjectTextMock = vi.fn<
  (input: { provider: string | null | undefined; providerConfig: unknown; key: string; maxBytes?: number }) => Promise<string>
>(async () => {
  throw notFoundError();
});
// #11232: GC reads a snapshot manifest as a stream. By default the stream
// carries whatever fetchBackupObjectTextMock answers for the key, so the
// queued `.mockResolvedValueOnce(manifestJson(...))` convention above keeps
// working, consumed in the same call order (the manifest, then its system
// state manifest, which is still fetched whole).
type ObjectStreamInput = { provider: string | null | undefined; providerConfig: unknown; key: string; maxBytes: number };
async function defaultOpenBackupObjectStream(input: ObjectStreamInput): Promise<NodeJS.ReadableStream> {
  return Readable.from([Buffer.from(await fetchBackupObjectTextMock(input))]);
}
const openBackupObjectStreamMock = vi.fn(defaultOpenBackupObjectStream);
// #6834: GC now STREAMS listings via iterateBackupObjectsUnderPrefix — one
// pass over the whole `snapshots` root, then one re-list per snapshot-id
// prefix it acts on. `rootListingMock` stays the per-test data source (one
// queued `.mockResolvedValueOnce([...])` per identity, exactly as before):
// the default iterate implementation below consumes it for the ROOT pass,
// remembers that identity's "bucket contents", and answers every
// per-snapshot re-list by prefix-filtering those contents (mirroring the
// real S3 lister's forced trailing slash).
type ListingItem = { key: string; lastModified: Date | null };
const rootListingMock = vi.fn();
const bucketContentsByConfig = new Map<string, ListingItem[]>();
async function* defaultIterateBackupObjects(input: {
  provider: string | null | undefined;
  providerConfig: unknown;
  prefix: string;
}): AsyncGenerator<ListingItem[]> {
  const configKey = JSON.stringify(input.providerConfig ?? null);
  let items: ListingItem[];
  if (input.prefix === 'snapshots') {
    items = ((await rootListingMock(input)) as ListingItem[] | undefined) ?? [];
    bucketContentsByConfig.set(configKey, items);
  } else {
    items = (bucketContentsByConfig.get(configKey) ?? []).filter((i) => i.key.startsWith(`${input.prefix}/`));
  }
  if (items.length > 0) yield items;
}
const iterateBackupObjectsMock = vi.fn(defaultIterateBackupObjects);
const deleteBackupObjectKeysMock = vi.fn();

vi.mock('../services/backupSnapshotStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/backupSnapshotStorage')>();
  return {
    ...actual,
    fetchBackupObjectText: fetchBackupObjectTextMock,
    openBackupObjectStream: openBackupObjectStreamMock,
    listBackupObjectsUnderPrefix: rootListingMock,
    iterateBackupObjectsUnderPrefix: iterateBackupObjectsMock,
    deleteBackupObjectKeys: deleteBackupObjectKeysMock,
  };
});

const captureExceptionMock = vi.fn();
vi.mock('../services/sentry', () => ({ captureException: captureExceptionMock }));
// Snapshot id reservations are proven against real Postgres
// (backupGcReclamation.integration.test.ts); here nothing is reserved.
vi.mock('../services/backupSnapshotIdReservations', () => ({
  loadReservationGcState: vi.fn(async () => ({ protectedIds: new Set<string>(), reclaimable: [] })),
  markReservationRetired: vi.fn(async () => undefined),
  reclaimAbandonedReservations: vi.fn(async () => 0),
  tombstoneRetiredReservations: vi.fn(async () => 0),
}));
// Key roots per storage identity (#7081) are proven against real Postgres
// (backupGcKeyRoots.integration.test.ts). By default every identity has only
// the legacy root and no recorded root index, so every pre-existing test runs
// exactly the single-root sweep it always did; the per-root tests below
// override this per call.
const listIdentityKeyRootsMock = vi.fn(async (_input: { storageIdentity: string; nullIdentityConfigIds?: readonly string[] }) => ({
  roots: [{ layout: 'legacy_flat', prefix: null }] as Array<{ layout: 'legacy_flat'; prefix: null } | { layout: 'prefixed_flat'; prefix: string }>,
  invalid: [] as Array<{ source: string; snapshotId: string | null; keyLayout: unknown; keyPrefix: unknown }>,
  rootIdsBySnapshotId: new Map<string, Set<string>>(),
  orgIdsByRootId: new Map<string, Set<string>>(),
}));
vi.mock('../services/backupKeyRoots', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/backupKeyRoots')>()),
  listIdentityKeyRoots: listIdentityKeyRootsMock,
}));
// Org-erasure fences are proven against real Postgres
// (backupErasureFence.integration.test.ts); here nothing is fenced.
vi.mock('../services/backupErasureFence', () => ({
  loadBackupErasureFences: vi.fn(async () => ({ snapshotSubjects: new Map<string, Set<string>>(), snapshotRoots: new Map(), objectKeys: new Set<string>() })),
  fencedIdsForeignTo: vi.fn(() => new Set<string>()),
  loadFenceRefs: vi.fn(async () => new Map()),
  loadOrgLiveSnapshotIds: vi.fn(async () => new Set<string>()),
  recordFenceRefsResolved: vi.fn(async () => undefined),
  recordFenceRefsUnreadable: vi.fn(async () => 1),
}));

// The legal hold in effect now for a device (backup policy or configuration
// policy) is resolved against real Postgres in
// backupRetentionRestorable.integration.test.ts; here no policy hold applies
// unless a test says so.
const findPolicyBackupLegalHoldMock = vi.fn<(orgId: string, opts?: { deviceId?: string; lockForShare?: boolean }) => Promise<string | null>>(async () => null);
vi.mock('../services/erasureBackupLegalHold', () => ({
  findPolicyBackupLegalHoldInContext: findPolicyBackupLegalHoldMock,
}));

// `fs.realpath` fault injection for coarseStorageSignatureFromKey (review
// round 2 HOLD item): when `realpathFailWith` is set, the module under test's
// realpath rejects with that errno for EVERY path; otherwise the real
// implementation runs (the symlink-alias tests below rely on the real one).
// Everything else on node:fs/promises passes straight through.
let realpathFailWith: { code: string; onlyPath?: string } | null = null;
const realpathCalls: string[] = [];
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: async (p: string) => {
      realpathCalls.push(p);
      if (realpathFailWith && (!realpathFailWith.onlyPath || realpathFailWith.onlyPath === p)) {
        throw Object.assign(new Error(`${realpathFailWith.code}: injected realpath failure, realpath '${p}'`), {
          code: realpathFailWith.code,
          errno: -1,
          syscall: 'realpath',
          path: p,
        });
      }
      return actual.realpath(p);
    },
  };
});


const {
  computeExpiresAt,
  cleanupExpiredSnapshots,
  sweepUnreferencedBackupObjects,
  resolveBackupGcMaxDeletesPerRun,
  resolveBackupGcGraceMs,
  resolveBackupManifestlessPrefixMaxAgeMs,
  normalizeStorageIdentity,
  unrecordedManifestSnapshotIds,
  backupGcResumeCursorFor,
  BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP,
  listedKeysProvablyAllLive,
  retentionKeeperId,
  snapshotsKeptPastExpiry,
  versionPassCandidates,
} = await import('./backupRetention');
const { BackupObjectTooLargeError, MANIFEST_FETCH_MAX_BYTES, MANIFEST_STREAM_MAX_BYTES } = await import('../services/backupSnapshotStorage');
const { loadReservationGcState } = await import('../services/backupSnapshotIdReservations');

const DAY_MS = 24 * 60 * 60 * 1000;
const AGENT_JOURNAL_MAX_AGE_MS = 7 * DAY_MS;
const MANIFESTLESS_WINDOW_MS_DEFAULT = 9 * DAY_MS;
// BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS is no longer a module-load export
// (D18 W02, Task 1) — its default (9 days) is a fixture constant here,
// independent of the real per-run resolver under test. The frozen-time
// boundary tests later in this file exercise the resolver's actual output
// directly; these two helpers only need "comfortably past the default" for
// tests that don't care about the exact boundary.
const JUST_PAST_MANIFESTLESS_THRESHOLD = () =>
  new Date(Date.now() - MANIFESTLESS_WINDOW_MS_DEFAULT - DAY_MS);
const EVEN_FURTHER_PAST_MANIFESTLESS_THRESHOLD = () =>
  new Date(Date.now() - MANIFESTLESS_WINDOW_MS_DEFAULT - 2 * DAY_MS);

function manifestJson(files: { backupPath: string }[]): string {
  return JSON.stringify({ formatVersion: 2, files });
}

// Row-retention fixtures. Every retirement first reads the retention groups
// (every snapshot row of the org, newest first per device and configuration)
// and, under the candidate's lock, re-reads the group's newest restorable
// snapshot. `groupWith` puts a newer restorable snapshot in front of the
// given rows so the scenario under test is not the group's last restorable
// one; `RESTORABLE_READ` is that snapshot as the lock-time read sees it.
function groupWith(...rows: { id: string; deviceId: string; configId: string | null }[]) {
  const keepers = new Map<string, { id: string; deviceId: string; configId: string | null; snapshotId: string; keyLayout: string }>();
  for (const row of rows) {
    const key = `${row.deviceId}:${row.configId}`;
    if (!keepers.has(key)) {
      keepers.set(key, { id: `newer-${key}`, deviceId: row.deviceId, configId: row.configId, snapshotId: `newer-${key}`, keyLayout: 'legacy_flat' });
    }
  }
  return [...keepers.values(), ...rows];
}
const RESTORABLE_READ = [{
  deviceId: 'device-1', jobId: 'job-newer', snapshotId: 'newer', storageIdentity: 's3::e::b',
  keyLayout: 'legacy_flat', integrityStatus: 'unattested_legacy', attestation: null,
}];
describe('backup retention', () => {
  it('uses retentionDays when no GFS tiers are configured', () => {
    const expiresAt = computeExpiresAt(
      new Date('2026-03-31T00:00:00.000Z'),
      { daily: true },
      { retentionDays: 30 },
    );

    expect(expiresAt?.toISOString()).toBe('2026-04-30T00:00:00.000Z');
  });

  it('prefers the longest GFS-derived retention over retentionDays', () => {
    const expiresAt = computeExpiresAt(
      new Date('2026-03-31T00:00:00.000Z'),
      { daily: true, monthly: true },
      { retentionDays: 10, monthly: 2 },
    );

    expect(expiresAt?.toISOString()).toBe('2026-05-30T00:00:00.000Z');
  });

  // #5400: retentionDays is a FLOOR, not silently overridden when a shorter
  // GFS tier also matches. Decision (2026-09-22): computeExpiresAt takes the
  // maximum of the GFS-tier window and retentionDays.
  it('uses retentionDays as a floor when it is longer than the matching GFS tier (#5400)', () => {
    const expiresAt = computeExpiresAt(
      new Date('2026-03-31T00:00:00.000Z'),
      { daily: true },
      { retentionDays: 14, daily: 7 },
    );

    expect(expiresAt?.toISOString()).toBe('2026-04-14T00:00:00.000Z');
  });

  it('still lets a longer GFS tier win over a shorter retentionDays (floor, not ceiling)', () => {
    const expiresAt = computeExpiresAt(
      new Date('2026-03-31T00:00:00.000Z'),
      { daily: true, weekly: true },
      { retentionDays: 3, daily: 7, weekly: 4 },
    );

    // weekly: 4 * 7 = 28 days > retentionDays floor of 3
    expect(expiresAt?.toISOString()).toBe('2026-04-28T00:00:00.000Z');
  });
});

describe('cleanupExpiredSnapshots -- pins + retirement (D18 W01 section 3.2/3.3/3.7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectQueue.length = 0;
    insertedRows.length = 0;
  });

  it('deletes only the DB row for an expired snapshot, writes a retirement row, and never touches object storage directly', async () => {
    // Regression test for the incremental-backup GC bug: row-level retention
    // used to eagerly delete a snapshot's whole storage prefix, which would
    // destroy objects a still-retained sibling snapshot's manifest
    // references. Object deletion is now exclusively GC's job.
    selectQueue.push([
      {
        id: 'snap-expired-1', snapshotId: 'snap-1', deviceId: 'device-1', configId: 'config-1',
        storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'file',
      },
    ]); // expired query (enumeration pass)
    selectQueue.push(groupWith({ id: 'snap-expired-1', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push([{ id: 'snap-expired-1', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]); // FOR UPDATE lock
    selectQueue.push(RESTORABLE_READ); // the group's newest restorable snapshot, re-read under the lock
    selectQueue.push([]); // backup pin -- none
    selectQueue.push([]); // restore pin -- none
    selectQueue.push([]); // recovery pin -- none
    selectQueue.push([]); // active-chain base pin (#5421) -- none
    selectQueue.push([]); // versionBoundSnapshots query (maxVersions pass) -- read AFTER the expired-row loop

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.deleted).toBe(1);
    expect(mockDb.delete).toHaveBeenCalledTimes(1);
    expect(insertedRows).toEqual([
      expect.objectContaining({ snapshotId: 'snap-1', storageIdentity: 's3::e::b', reason: 'expired' }),
    ]);
    expect(fetchBackupObjectTextMock).not.toHaveBeenCalled();
    expect(rootListingMock).not.toHaveBeenCalled();
    expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
  });

  it('rechecks the original complete base after locking the candidate and before retirement', async () => {
    const row = { id: 'base', snapshotId: 'original', deviceId: 'device-1', configId: 'config-1',
      storageIdentity: 'storage', keyLayout: 'legacy_flat', backupType: 'file' };
    selectQueue.push([row], groupWith(row), [{ ...row, orgId: 'org-1', expiresAt: new Date(0) }], RESTORABLE_READ, []);
    mockDb.execute.mockImplementation(async (...args: unknown[]) => {
      const query = new PgDialect().sqlToQuery(args[0] as Parameters<PgDialect['sqlToQuery']>[0]);
      if (!query.sql.includes('seed_ordinal')) return [];
      expect(query.params).toContain(row.id);
      expect(query.sql).toContain('series.closed_at is not null');
      expect(query.sql).toMatch(/for share.*skip locked/i);
      return [{ protectedAt: new Date() }];
    });
    try {
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ skippedPinned: 1, deleted: 0 });
      expect(insertedRows).toEqual([]);
    } finally { mockDb.execute.mockReset(); }
  });

  it('skips a row pinned by an in-flight backup_jobs base pin and counts it as skippedPinned (no retirement written)', async () => {
    selectQueue.push([
      { id: 'snap-pinned', snapshotId: 'snap-pinned-provider', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'file' },
    ]); // expired query
    selectQueue.push(groupWith({ id: 'snap-pinned', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push([{ id: 'snap-pinned', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]); // FOR UPDATE lock
    selectQueue.push(RESTORABLE_READ); // newest restorable snapshot
    selectQueue.push([{ id: 'job-1' }]); // backup pin -- found, short-circuits
    selectQueue.push([]); // versionBoundSnapshots query

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.skippedPinned).toBe(1);
    expect(result.deleted).toBe(0);
    expect(insertedRows.length).toBe(0);
  });

  it('skips a row still anchoring an ACTIVE backup chain as its full snapshot and counts it as skippedChainBase (#5421)', async () => {
    // #5421: D17 made backup_chains.full_snapshot_id ON DELETE SET NULL, so
    // deleting the full would silently null the pointer and leave the chain
    // reporting active/healthy until the next differential noticed. An active
    // chain's base is a retention hold: not deleted, no retirement written.
    selectQueue.push([
      { id: 'snap-chain-base', snapshotId: 'snap-chain-base-provider', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'application' },
    ]); // expired query
    selectQueue.push(groupWith({ id: 'snap-chain-base', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push([{ id: 'snap-chain-base', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]); // FOR UPDATE lock
    selectQueue.push(RESTORABLE_READ); // newest restorable snapshot
    selectQueue.push([]); // backup pin -- none
    selectQueue.push([]); // restore pin -- none
    selectQueue.push([]); // recovery pin -- none
    selectQueue.push([{ id: 'chain-1' }]); // active chain base pin -- FOUND
    selectQueue.push([]); // versionBoundSnapshots query

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.skippedChainBase).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.skippedPinned).toBe(0);
    expect(mockDb.delete).not.toHaveBeenCalled();
    expect(insertedRows.length).toBe(0); // no retirement tombstone for a held row
  });

  it('deletes an expired full whose only chain rows are INACTIVE -- a broken/superseded chain is not a hold (#5421)', async () => {
    selectQueue.push([
      { id: 'snap-dead-chain', snapshotId: 'snap-dead-chain-provider', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'application' },
    ]); // expired query
    selectQueue.push(groupWith({ id: 'snap-dead-chain', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push([{ id: 'snap-dead-chain', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]); // FOR UPDATE lock
    selectQueue.push(RESTORABLE_READ); // newest restorable snapshot
    selectQueue.push([]); // backup pin -- none
    selectQueue.push([]); // restore pin -- none
    selectQueue.push([]); // recovery pin -- none
    selectQueue.push([]); // active chain base pin -- none (the chain row is is_active=false)
    selectQueue.push([]); // versionBoundSnapshots query

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.deleted).toBe(1);
    expect(result.skippedChainBase).toBe(0);
    expect(insertedRows).toEqual([
      expect.objectContaining({ snapshotId: 'snap-dead-chain-provider', reason: 'expired' }),
    ]);
  });

  it('re-reads legal hold under the FOR UPDATE lock, ignoring a stale enumeration-pass value (the enumeration select no longer even fetches it)', async () => {
    selectQueue.push([
      { id: 'snap-hold', snapshotId: 'snap-hold-provider', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'file' },
    ]); // expired query
    selectQueue.push(groupWith({ id: 'snap-hold', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push([{ id: 'snap-hold', orgId: 'org-1', legalHold: true, isImmutable: false, immutableUntil: null }]); // FOR UPDATE lock -- held
    selectQueue.push([]); // versionBoundSnapshots query

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.skippedLegalHold).toBe(1);
    expect(result.deleted).toBe(0);
    expect(insertedRows.length).toBe(0);
  });

  it('skips (does not retire) a row with an unresolved storage_identity and counts it as skippedUnresolved', async () => {
    selectQueue.push([
      { id: 'snap-unresolved', snapshotId: 'snap-unresolved-provider', deviceId: 'device-1', configId: null, storageIdentity: null, keyLayout: 'legacy_flat', backupType: 'file' },
    ]); // expired query
    selectQueue.push(groupWith({ id: 'snap-unresolved', deviceId: 'device-1', configId: null })); // retention groups
    selectQueue.push([{ id: 'snap-unresolved', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]); // FOR UPDATE lock
    selectQueue.push(RESTORABLE_READ); // newest restorable snapshot
    selectQueue.push([]); // versionBoundSnapshots query

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.skippedUnresolved).toBe(1);
    expect(result.deleted).toBe(0);
    expect(insertedRows.length).toBe(0); // no invented 'unknown::<uuid>' retirement is ever written
  });

  it('prunes the oldest snapshots past retention.maxVersions, skipping legal-hold and immutable rows (both re-read under the lock)', async () => {
    // Exercises the version-bound prune loop, which no other test reaches
    // (the versionBoundSnapshots query is normally fed []). One device/config
    // group with 5 snapshots (newest-first) and maxVersions=2: the 2 newest
    // are kept, the remaining 3 are pruning candidates. Of those, one is on
    // legal hold and one is still immutable (both re-decided under the
    // FOR UPDATE lock, not from the enumeration pass), leaving exactly one
    // prunable row.
    selectQueue.push([]); // expired query -- nothing expired by date

    const future = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000);
    const retention = { maxVersions: 2 };
    const base = {
      deviceId: 'd1', configId: 'c1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'file' as const, retention,
    };
    selectQueue.push([
      { ...base, id: 's1', snapshotId: 'snap-1', timestamp: new Date('2026-05-05') }, // kept (within maxVersions)
      { ...base, id: 's2', snapshotId: 'snap-2', timestamp: new Date('2026-05-04') }, // kept
      { ...base, id: 's3', snapshotId: 'snap-3', timestamp: new Date('2026-05-03') }, // over cap, legal hold at lock time
      { ...base, id: 's4', snapshotId: 'snap-4', timestamp: new Date('2026-05-02') }, // over cap, immutable at lock time
      { ...base, id: 's5', snapshotId: 'snap-5', timestamp: new Date('2026-05-01') }, // pruned by maxVersions
    ]); // versionBoundSnapshots query

    // Per-candidate FOR UPDATE locks + pin checks, oldest first [s5, s4, s3]:
    selectQueue.push([{ id: 's5', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]); // s5 lock -- clean
    selectQueue.push(RESTORABLE_READ); // s5: the group's newest restorable snapshot (s1) still restorable
    selectQueue.push([]); // s5 backup pin -- none
    selectQueue.push([]); // s5 restore pin -- none
    selectQueue.push([]); // s5 recovery pin -- none
    selectQueue.push([]); // s5 active chain base pin (#5421) -- none
    selectQueue.push([]); // s5: what it is a complete backup of
    selectQueue.push([{ id: 's4', orgId: 'org-1', legalHold: false, isImmutable: true, immutableUntil: future }]); // s4 lock -- immutable
    selectQueue.push([{ id: 's3', orgId: 'org-1', legalHold: true, isImmutable: false, immutableUntil: null }]); // s3 lock -- held

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.prunedByMaxVersions).toBe(1);
    expect(result.deleted).toBe(1);
    expect(result.skippedLegalHold).toBe(1);
    expect(result.skippedImmutable).toBe(1);
    expect(mockDb.delete).toHaveBeenCalledTimes(1); // only s5 physically deleted
    expect(insertedRows).toEqual([
      expect.objectContaining({ snapshotId: 'snap-5', reason: 'max_versions' }),
    ]);
  });

  it('holds a max-versions-over-cap full that still anchors an ACTIVE chain (#5421)', async () => {
    // The prune pass routes candidates through the SAME deleteSnapshotRow, so
    // the chain-base hold must apply there too -- the real-world MSSQL case is
    // a full falling out of the maxVersions window BEFORE the next full runs,
    // which is count-based, not expiry-based.
    selectQueue.push([]); // expired query -- nothing expired by date

    const retention = { maxVersions: 1 };
    const base = {
      deviceId: 'd1', configId: 'c1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'application' as const, retention,
    };
    selectQueue.push([
      { ...base, id: 'mv1', snapshotId: 'snap-mv-1', timestamp: new Date('2026-05-05') }, // kept (within cap)
      { ...base, id: 'mv2', snapshotId: 'snap-mv-2', timestamp: new Date('2026-05-04') }, // over cap, chain base
    ]); // versionBoundSnapshots query
    selectQueue.push([{ id: 'mv2', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]); // mv2 lock
    selectQueue.push(RESTORABLE_READ); // mv2: newest restorable snapshot (mv1)
    selectQueue.push([]); // mv2 backup pin -- none
    selectQueue.push([]); // mv2 restore pin -- none
    selectQueue.push([]); // mv2 recovery pin -- none
    selectQueue.push([{ id: 'chain-mv' }]); // mv2 active chain base pin -- FOUND

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.skippedChainBase).toBe(1);
    expect(result.prunedByMaxVersions).toBe(0);
    expect(result.deleted).toBe(0);
    expect(mockDb.delete).not.toHaveBeenCalled();
    expect(insertedRows.length).toBe(0);
  });

  it('logs and skips a row whose delete rejects with a FK violation (D17), and still deletes the next expired row', async () => {
    // Reproduces the live lab failure: a snapshot that was ever restored (or
    // verified/tokened) still has a NO-ACTION-FK history row pointing at it
    // (e.g. restore_jobs.snapshot_id), so its DELETE raised 23503. Before the
    // fix that aborted cleanupExpiredSnapshots entirely, so no other expired
    // row in the org -- let alone the object-storage sweep that runs after
    // this job in backupWorker.ts -- was ever reached. Per-row isolation
    // means the bad row is logged and skipped while the next expired row is
    // still deleted.
    selectQueue.push([
      { id: 'snap-fk-blocked', snapshotId: 'snap-blocked', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'file' },
      { id: 'snap-ok', snapshotId: 'snap-2', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'file' },
    ]); // expired query
    selectQueue.push(groupWith(
      { id: 'snap-fk-blocked', deviceId: 'device-1', configId: 'config-1' },
      { id: 'snap-ok', deviceId: 'device-1', configId: 'config-1' },
    )); // retention groups
    // Row 1 (snap-fk-blocked): lock + newest restorable re-read + 4 pin
    // checks, all clear, then the delete itself throws.
    selectQueue.push([{ id: 'snap-fk-blocked', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]);
    selectQueue.push(RESTORABLE_READ); // newest restorable snapshot
    selectQueue.push([]); // backup pin
    selectQueue.push([]); // restore pin
    selectQueue.push([]); // recovery pin
    selectQueue.push([]); // active chain base pin (#5421)
    selectQueue.push([]); // what it is a complete backup of
    // Row 2 (snap-ok): lock + newest restorable re-read + 4 pin checks, all
    // clear, delete succeeds.
    selectQueue.push([{ id: 'snap-ok', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]);
    selectQueue.push(RESTORABLE_READ); // newest restorable snapshot
    selectQueue.push([]); // backup pin
    selectQueue.push([]); // restore pin
    selectQueue.push([]); // recovery pin
    selectQueue.push([]); // active chain base pin (#5421)
    selectQueue.push([]); // what it is a complete backup of
    selectQueue.push([]); // versionBoundSnapshots query (maxVersions pass)

    const fkError = Object.assign(
      new Error(
        'update or delete on table "backup_snapshots" violates foreign key constraint ' +
          '"restore_jobs_snapshot_id_backup_snapshots_id_fk" on table "restore_jobs"',
      ),
      { code: '23503', constraint_name: 'restore_jobs_snapshot_id_backup_snapshots_id_fk' },
    );

    mockDb.delete
      .mockImplementationOnce(() => ({ where: () => Promise.reject(fkError) }))
      .mockImplementationOnce(() => chainable([]));

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await cleanupExpiredSnapshots('org-1');

    expect(mockDb.delete).toHaveBeenCalledTimes(2); // both rows attempted
    expect(result.deleted).toBe(1); // only snap-ok
    expect(result.failed).toBe(1); // snap-fk-blocked counted as a failure, not silently dropped

    // The per-row error surfaces the snapshot id and the PG SQLSTATE/constraint
    // so an operator can tell an FK violation from an unrelated DB error.
    const rowErrorCall = consoleErrorSpy.mock.calls.find(
      ([msg]) => typeof msg === 'string' && msg.includes('snap-blocked'),
    );
    expect(rowErrorCall).toBeDefined();
    expect(rowErrorCall?.[0]).toContain('23503');
    expect(rowErrorCall?.[0]).toContain('restore_jobs_snapshot_id_backup_snapshots_id_fk');

    // A run-level summary is also logged when any row failed.
    expect(
      consoleErrorSpy.mock.calls.some(
        ([msg]) => typeof msg === 'string' && msg.includes('org-1') && msg.includes('1'),
      ),
    ).toBe(true);
    expect(captureExceptionMock).toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it('never retires an expired row written in a key layout this server cannot read, and counts it', async () => {
    selectQueue.push([
      { id: 'snap-other-layout', snapshotId: 'snap-other-layout-provider', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', keyLayout: 'device_scoped', backupType: 'file' },
      { id: 'snap-no-layout', snapshotId: 'snap-no-layout-provider', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', backupType: 'file' },
    ]); // expired query
    selectQueue.push([]); // versionBoundSnapshots query

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await cleanupExpiredSnapshots('org-1');
    log.mockRestore();

    expect(result.skippedUnsupportedLayout).toBe(2);
    expect(result.deleted).toBe(0);
    expect(mockDb.delete).not.toHaveBeenCalled();
    expect(insertedRows).toEqual([]);
    // No per-row lock/pin reads were even attempted for either row.
    expect(selectQueue).toEqual([]);
  });

  it('retires an expired prefixed_flat row and records its key root on the retirement (#7081)', async () => {
    selectQueue.push([
      {
        id: 'snap-prefixed', snapshotId: 'snap-prefixed-provider', deviceId: 'device-1', configId: 'config-1',
        storageIdentity: 's3::e::b', keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme', backupType: 'file',
      },
    ]); // expired query
    selectQueue.push(groupWith({ id: 'snap-prefixed', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push([{ id: 'snap-prefixed', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]); // FOR UPDATE lock
    selectQueue.push(RESTORABLE_READ); // newest restorable snapshot
    selectQueue.push([]); // backup pin
    selectQueue.push([]); // restore pin
    selectQueue.push([]); // recovery pin
    selectQueue.push([]); // chain-base pin
    selectQueue.push([]); // versionBoundSnapshots query

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await cleanupExpiredSnapshots('org-1');
    log.mockRestore();

    expect(result.deleted).toBe(1);
    expect(result.skippedUnsupportedLayout).toBe(0);
    expect(insertedRows).toEqual([
      expect.objectContaining({ snapshotId: 'snap-prefixed-provider', keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' }),
    ]);
  });

  it('records the legacy root on a legacy retirement', async () => {
    selectQueue.push([
      { id: 'snap-l', snapshotId: 'snap-l-provider', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', keyPrefix: null, backupType: 'file' },
    ]);
    selectQueue.push(groupWith({ id: 'snap-l', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push([{ id: 'snap-l', orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }]);
    selectQueue.push(RESTORABLE_READ); // newest restorable snapshot
    selectQueue.push([], [], [], [], []); // pins, then the version-pass retention groups

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await cleanupExpiredSnapshots('org-1');
    log.mockRestore();

    expect(insertedRows).toEqual([expect.objectContaining({ keyLayout: 'legacy_flat', keyPrefix: null })]);
  });

  it.each([
    ['a prefixed row with no prefix', { keyLayout: 'prefixed_flat', keyPrefix: null }],
    ['a prefixed row whose prefix is not in normalized form', { keyLayout: 'prefixed_flat', keyPrefix: 'a//b' }],
    ['a legacy row carrying a prefix', { keyLayout: 'legacy_flat', keyPrefix: 'p' }],
  ])('never retires %s (unreadable key root) and counts it', async (_name, root) => {
    selectQueue.push([
      { id: 'snap-bad', snapshotId: 'snap-bad-provider', deviceId: 'device-1', configId: 'config-1', storageIdentity: 's3::e::b', backupType: 'file', ...root },
    ]);
    selectQueue.push([]); // versionBoundSnapshots query

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await cleanupExpiredSnapshots('org-1');
    log.mockRestore();

    expect(result.skippedUnsupportedLayout).toBe(1);
    expect(mockDb.delete).not.toHaveBeenCalled();
    expect(insertedRows).toEqual([]);
    expect(selectQueue).toEqual([]);
  });

  it('keeps a max-versions candidate in an unsupported key layout in its slot, without pruning it or the rows behind it', async () => {
    selectQueue.push([]); // expired query -- nothing expired by date
    const base = { deviceId: 'd1', configId: 'c1', storageIdentity: 's3::e::b', backupType: 'file' as const, retention: { maxVersions: 1 } };
    selectQueue.push([
      { ...base, keyLayout: 'legacy_flat', id: 'n1', snapshotId: 'snap-n1', timestamp: new Date('2026-05-05') }, // kept (within cap)
      { ...base, keyLayout: 'device_scoped', id: 'n2', snapshotId: 'snap-n2', timestamp: new Date('2026-05-04') }, // over cap, unsupported layout
    ]); // versionBoundSnapshots query

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await cleanupExpiredSnapshots('org-1');
    log.mockRestore();

    expect(result.skippedUnsupportedLayout).toBe(1);
    expect(result.prunedByMaxVersions).toBe(0);
    expect(mockDb.delete).not.toHaveBeenCalled();
  });
});

describe('cleanupExpiredSnapshots -- newest restorable snapshot and the hold in effect now', () => {
  const expiredRow = (id: string, extra: Record<string, unknown> = {}) => ({
    id, snapshotId: `${id}-provider`, deviceId: 'device-1', configId: 'config-1',
    storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'file' as const, ...extra,
  });
  const unlocked = (id: string) => [{ id, orgId: 'org-1', expiresAt: new Date(0), legalHold: false, isImmutable: false, immutableUntil: null }];
  const readAs = (integrityStatus: string) => [{ ...RESTORABLE_READ[0], integrityStatus }];

  beforeEach(() => {
    vi.clearAllMocks();
    findPolicyBackupLegalHoldMock.mockResolvedValue(null);
    selectQueue.length = 0;
    insertedRows.length = 0;
  });

  it('keeps an expired row whose own hold flag is clear while a policy hold is in effect for its device', async () => {
    findPolicyBackupLegalHoldMock.mockResolvedValueOnce('configuration_policy');
    selectQueue.push([expiredRow('old')]); // expired query
    selectQueue.push(groupWith({ id: 'old', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push(unlocked('old')); // FOR UPDATE lock -- row flag clear
    selectQueue.push([]); // version-pass retention groups

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.skippedLegalHold).toBe(1);
    expect(result.deleted).toBe(0);
    expect(mockDb.delete).not.toHaveBeenCalled();
    expect(insertedRows).toEqual([]);
    // Resolved for the row's own device, with the hold-carrying rows locked.
    expect(findPolicyBackupLegalHoldMock).toHaveBeenCalledWith('org-1', { deviceId: 'device-1', lockForShare: true });
  });

  it.each(['pending', 'running', 'completed', 'failed', 'cancelled', 'partial', 'completed_with_errors'])(
    'preserves ordinary keeper selection for %s', async (jobStatus) => {
      const row = expiredRow('ordinary', { jobStatus, coverageKind: null });
      selectQueue.push([row], [row], []);
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 0, skippedLastRestorable: 1 });
      expect(selectQueue).toEqual([]);
    },
  );

  it.each([
    { coverageKind: 'seed_checkpoint', jobStatus: 'completed' },
    { coverageKind: null, jobStatus: 'checkpointed' },
  ])('does not spend a version slot on $coverageKind / $jobStatus', async (seed) => {
    const retention = { maxVersions: 1 };
    selectQueue.push([], [expiredRow('seed', { ...seed, retention }), expiredRow('ordinary', { retention })]);
    expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ prunedByMaxVersions: 0 });
    expect(mockDb.select).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['dropped', { seedDroppedAt: new Date() }, [{ base: 'other', pending: null }], 1],
    ['pending', { seedPromotedAt: null }, [], 0],
    ['open base', {}, [{ base: 'old', pending: null, closedAt: null }], 0],
    ['orphan after retentionDays', { seedSeriesId: null }, [], 1],
  ] as const)('applies checkpoint retention to a %s row', async (_label, overrides, series, deleted) => {
    const row = expiredRow('old', {
      orgId: 'org-1', coverageKind: 'seed_checkpoint', seedSeriesId: 'series', seedOrdinal: 1, jobId: 'job',
      seedPromotedAt: new Date(), captureEndedAt: new Date(0), fileIndexStatus: 'complete', ...overrides,
    });
    selectQueue.push([row], [], [row]);
    if (series.length) selectQueue.push([...series]);
    if ('seedSeriesId' in overrides) selectQueue.push([], [{ policyId: 'p' }], [{ gfsConfig: { retentionDays: 1 } }]);
    expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted, failed: 0, skippedPinned: 0 });
    expect(insertedRows).toHaveLength(deleted);
  });

  const checkpoint = (extra: Record<string, unknown> = {}) => expiredRow('old', {
    orgId: 'org-1', coverageKind: 'seed_checkpoint', seedSeriesId: 'series', seedOrdinal: 1, jobId: 'job',
    seedPromotedAt: new Date(), captureEndedAt: new Date(), fileIndexStatus: 'complete', ...extra,
  });

  it('includes final parts without expiry and keeps a retired part out of successful history', async () => {
    const row = checkpoint({coverageKind: 'selection_complete', seedOrdinal: 2, seedPromotedAt: null,
      jobStatus: 'completed', expiresAt: null});
    const initialUpdates = updateCalls.length;
    const enumeration = chainable([row]);
    const where = vi.fn((_condition: Parameters<PgDialect['sqlToQuery']>[0]) => enumeration);
    enumeration.where = where;
    mockDb.select.mockReturnValueOnce(enumeration);
    selectQueue.push([], [row], [{base: 'ordinary', pending: null, closedAt: new Date(), laterSeries: true}]);
    const result = await cleanupExpiredSnapshots('org-1');
    const query = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
    expect(query.params).toContain('selection_complete');
    expect(result.deleted).toBe(1);
    expect(updateCalls.slice(initialUpdates).map(call => call.payload)).toContainEqual(expect.objectContaining({status: 'checkpointed'}));
  });

  it('keeps the job of a promoted final part completed when it expires like any backup', async () => {
    const row = checkpoint({coverageKind: 'selection_complete', seedOrdinal: 2, seedPromotedAt: new Date(),
      jobStatus: 'completed', expiresAt: new Date(0)});
    const initialUpdates = updateCalls.length;
    selectQueue.push([row], groupWith(row), [row], RESTORABLE_READ);
    expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({deleted: 1});
    expect(updateCalls.slice(initialUpdates).map(call => call.payload)).not.toContainEqual(expect.objectContaining({status: 'checkpointed'}));
  });

  it.each(['pending', 'mismatch', 'failed integrity', 'bad root', 'verified'])(
    'requires a restorable later snapshot (%s)', async (status) => {
      const row = checkpoint();
      const later = {
        ...RESTORABLE_READ[0], id: 'newer',
        keyLayout: status === 'bad root' ? 'prefixed_flat' : 'legacy_flat',
        integrityStatus: status === 'failed integrity' ? 'attestation_failed' : 'unattested_legacy',
        attestation: status.includes(' ') ? null : {
          ...RESTORABLE_READ[0], status, providerSnapshotId: 'newer',
          manifestKey: 'snapshots/newer/manifest.json', manifestSha256: 'a'.repeat(64),
        },
      };
      selectQueue.push([row], [], [row], [{ base: row.id, phase: 'superseded', closedAt: new Date() }], [later]);
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: Number(status === 'verified'), failed: 0 });
    },
  );

  it('continues past a refused later snapshot to a restorable one for an orphan', async () => {
    const row = checkpoint({ seedSeriesId: null });
    selectQueue.push([row], [], [row],
      [{ ...RESTORABLE_READ[0], id: 'bad', integrityStatus: 'attestation_failed' }],
      [{ ...RESTORABLE_READ[0], id: 'good' }]);
    expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 1, failed: 0 });
    expect(insertedRows).toHaveLength(1);
  });

  it.each([null, new Date(Date.now() + 86_400_000)])('rechecks expiry under lock (%s)', async expiresAt => {
    const row = expiredRow('old');
    selectQueue.push([row], groupWith(row), [{ ...row, expiresAt }], RESTORABLE_READ);
    expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 0, failed: 0 });
    expect(insertedRows).toEqual([]);
  });

  it('uses seed retention for a dropped ordinary-status row without coverage', async () => {
    const row = checkpoint({ seedDroppedAt: new Date(), coverageKind: null, jobStatus: 'completed', expiresAt: null });
    selectQueue.push([row], [row], [row], [{ base: 'other' }]);
    expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 1, failed: 0 });
  });

  it.each(['pending', 'base'])('guards a dropped %s pointer', async pointer => {
    const row = checkpoint({ seedDroppedAt: new Date() });
    selectQueue.push([row], [], [row], [{ [pointer]: row.id }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 0, seedRetained: { droppedPointer: 1 } });
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ snapshotId: row.id, reason: 'droppedPointer' }));
    } finally { warn.mockRestore(); }
  });

  const successor = {
    id: 'next', fileIndexStatus: 'complete', seedPromotedAt: new Date(),
    seedResult: { seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 1 },
  };
  // backupGcReclamation.integration.test.ts exercises real rows in
  // "an older %s checkpoint and a releasable second slice" (incomplete, mismatch, held).
  it('checks all pin sources before releasing a slice with no older pinned checkpoint', async () => {
    const row = checkpoint({ seedOrdinal: 2 });
    const select = mockDb.select.getMockImplementation()!;
    const olderRead: unknown[] = [];
    const predicates: string[] = [];
    mockDb.select.mockImplementation(() => {
      const isOlder = selectQueue[0] === olderRead;
      const query = select();
      if (isOlder) query.where = (condition: Parameters<PgDialect['sqlToQuery']>[0]) => {
        const predicate = new PgDialect().sqlToQuery(condition).sql;
        predicates.push(predicate);
        return query;
      };
      return query;
    });
    selectQueue.push([row], [], [row], [{ base: 'third' }], olderRead, [{ ...successor, seedOrdinal: 3 }]);
    mockDb.execute.mockImplementation(async () => [{ prior_ms: 0, missing: '2' }]);
    try {
      const result = await cleanupExpiredSnapshots('org-1');
      expect(result.deleted).toBe(1);
      expect(result.seedRetained?.olderCheckpoint ?? 0).toBe(0);
      for (const column of ['legal_hold', 'restore_jobs', 'recovery_tokens', 'backup_chains', 'publish_lease_expires_at']) {
        expect(predicates[0]).toContain(column);
      }
    } finally {
      mockDb.select.mockImplementation(select);
      mockDb.execute.mockReset();
    }
  });

  it.each(['superseded', 'protected'])('releases a stranded predecessor after the %s base left', async phase => {
    const row = checkpoint({ captureEndedAt: new Date(0), fileIndexStatus: 'none' });
    selectQueue.push([row], [], [row], [{ base: null, phase, closedAt: new Date() }]);
    if (phase === 'superseded') selectQueue.push(RESTORABLE_READ);
    else selectQueue.push([], [{ policyId: 'p' }], [{ gfsConfig: { retentionDays: 1 } }]);
    expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 1, failed: 0 });
  });

  it.each(['match', 'gap', 'ambiguous', 'malformed', 'mismatch'])('sums only the promoted path across retired ordinals (%s)', async state => {
    const row = checkpoint();
    const middle = {
      seedOrdinal: 2, snapshotId: 'middle', baseSnapshotId: 'first',
      seedResult: state === 'malformed' ? {} : { seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 0 },
    };
    selectQueue.push([row], [], [row], [{ base: 'third' }], [{ ...successor, seedOrdinal: 3, baseSnapshotId: 'middle' }], [
      { id: 'job', seedOrdinal: 1, snapshotId: 'first' },
      { ...middle, snapshotId: 'dropped-retry' },
      ...(state === 'gap' ? [] : [middle]),
      ...(state === 'ambiguous' ? [middle] : []),
    ]);
    mockDb.execute.mockImplementation(async () => [{ prior_ms: 0, missing: state === 'mismatch' ? '2' : '3' }]);
    try {
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: Number(state === 'match'), failed: 0 });
    } finally { mockDb.execute.mockReset(); }
  });

  it('releases in order across passes even when ordinal two is enumerated first', async () => {
    const first = checkpoint();
    const second = checkpoint({ ...successor, seedOrdinal: 2, snapshotId: 'second' });
    const series = [{ base: 'third' }];
    mockDb.execute.mockImplementation(async () => [{ prior_ms: 0, missing: '2' }]);
    try {
      selectQueue.push([second, first], [], [second], series, [first], [first], series, [second], [], [], [], [], []);
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 1, seedRetained: { olderCheckpoint: 1 } });
      expect(insertedRows).toMatchObject([{ snapshotId: first.snapshotId }]);
      expect(selectQueue).toEqual([]);
      selectQueue.push([second], [], [second], series, [], [{ ...successor, id: 'third' }]);
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 1 });
      expect(insertedRows).toMatchObject([{ snapshotId: first.snapshotId }, { snapshotId: second.snapshotId }]);
    } finally { mockDb.execute.mockReset(); }
  });

  it.each(['indexMismatch', 'indexTimeout', 'indexError'])('counts and logs %s without paths', async reason => {
    const row = checkpoint();
    selectQueue.push([row], [], [row], [{ base: 'next' }], [successor]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const statements: string[] = [];
    mockDb.execute.mockImplementation(async (...args: unknown[]) => {
      const query = new PgDialect().sqlToQuery(args[0] as Parameters<PgDialect['sqlToQuery']>[0]).sql;
      statements.push(query);
      if (!query.includes('EXCEPT ALL')) return [{ prior_ms: 0 }];
      if (reason === 'indexMismatch') return [{ missing: '3' }];
      throw Object.assign(new Error('/private/path'), { code: reason === 'indexTimeout' ? '57014' : 'XX000' });
    });
    try {
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted: 0, failed: 0, seedRetained: { [reason]: 1 } });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({
        snapshotId: row.id, seriesId: 'series', ordinal: 1, reason,
        ...(reason === 'indexMismatch' ? { expected: 2, found: 3 } : { errorClass: expect.any(String) }),
      }));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('/private/path');
      expect(statements.slice(0, statements.findIndex(q => q.includes('EXCEPT ALL'))).join(' ')).toContain('statement_timeout');
    } finally {
      mockDb.execute.mockReset();
      warn.mockRestore();
    }
  });

  it.each([
    ['matching drops', 'complete', 'complete', 2, 1],
    ['unexplained loss', 'complete', 'complete', 3, 0],
    ['incomplete predecessor', 'none', 'complete', 2, 0],
    ['incomplete successor', 'complete', 'none', 2, 0],
  ] as const)('checks both indexes before release — %s', async (_label, before, after, missing, deleted) => {
    const row = expiredRow('old', {
      orgId: 'org-1', coverageKind: 'seed_checkpoint', seedSeriesId: 'series', seedOrdinal: 1, jobId: 'job',
      seedPromotedAt: new Date(), fileIndexStatus: before,
    });
    selectQueue.push([row], [], [row], [{ base: 'next', pending: null, closedAt: null }], [{
      id: 'next', fileIndexStatus: after, seedPromotedAt: new Date(),
      seedResult: { seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 1 },
    }]);
    mockDb.execute.mockResolvedValueOnce([]).mockResolvedValueOnce([{ prior_ms: 0 }])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([{ missing }]);
    try {
      expect(await cleanupExpiredSnapshots('org-1')).toMatchObject({ deleted, failed: 0, skippedPinned: 0 });
      expect(insertedRows).toHaveLength(deleted);
    } finally {
      mockDb.execute.mockReset();
    }
  });

  it('never nominates the newest restorable snapshot of a group, even once it has expired', async () => {
    selectQueue.push([expiredRow('only')]); // expired query
    selectQueue.push([{ id: 'only', deviceId: 'device-1', configId: 'config-1', snapshotId: 'only-provider', keyLayout: 'legacy_flat' }]); // retention groups
    selectQueue.push([]); // version-pass retention groups

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.skippedLastRestorable).toBe(1);
    expect(result.deleted).toBe(0);
    expect(mockDb.delete).not.toHaveBeenCalled();
    expect(selectQueue).toEqual([]); // no lock was taken for it
  });

  it.each([
    ['is gone', [] as unknown[]],
    ['did not match its attestation', readAs('attestation_failed')],
  ])('keeps the row when, under its lock, the group\'s newest restorable snapshot %s', async (_name, keeperRead) => {
    selectQueue.push([expiredRow('old')]); // expired query
    selectQueue.push(groupWith({ id: 'old', deviceId: 'device-1', configId: 'config-1' })); // retention groups
    selectQueue.push(unlocked('old')); // FOR UPDATE lock
    selectQueue.push(keeperRead); // newest restorable snapshot, re-read under the lock
    selectQueue.push([]); // version-pass retention groups

    const result = await cleanupExpiredSnapshots('org-1');

    expect(result.skippedLastRestorable).toBe(1);
    expect(result.deleted).toBe(0);
    expect(mockDb.delete).not.toHaveBeenCalled();
  });

  it('with nothing restorable in the group, retires a refused row only while it is still refused under its lock', async () => {
    const refused = { id: 'bad', deviceId: 'device-1', configId: 'config-1', snapshotId: 'bad-provider', keyLayout: 'legacy_flat', integrityStatus: 'attestation_failed' };
    selectQueue.push([expiredRow('bad')]); // expired query
    selectQueue.push([refused]); // retention groups -- no restorable row
    selectQueue.push(unlocked('bad')); // FOR UPDATE lock
    selectQueue.push(readAs('attestation_failed')); // the row itself, still refused
    selectQueue.push([], [], [], []); // pins
    selectQueue.push([]); // version-pass retention groups

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const first = await cleanupExpiredSnapshots('org-1');
    expect(first.deleted).toBe(1);

    selectQueue.length = 0;
    selectQueue.push([expiredRow('bad')]);
    selectQueue.push([refused]);
    selectQueue.push(unlocked('bad'));
    selectQueue.push(readAs('unattested_legacy')); // restorable again by the time its turn came
    selectQueue.push([]);
    const second = await cleanupExpiredSnapshots('org-1');
    log.mockRestore();

    expect(second.skippedLastRestorable).toBe(1);
    expect(second.deleted).toBe(0);
  });

  it('version pass: refused rows take no slot, and rows newer than the last counted one stay', async () => {
    selectQueue.push([]); // expired query -- nothing expired
    const base = { deviceId: 'd1', configId: 'c1', storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', backupType: 'file' as const, retention: { maxVersions: 1 } };
    selectQueue.push([
      { ...base, id: 'f1', snapshotId: 'snap-f1', integrityStatus: 'attestation_failed' }, // refused, newer than the window end: kept
      { ...base, id: 'g2', snapshotId: 'snap-g2' }, // the one counted version: kept
      { ...base, id: 'f3', snapshotId: 'snap-f3', integrityStatus: 'attestation_failed' }, // behind the window: retired
      { ...base, id: 'g4', snapshotId: 'snap-g4' }, // behind the window: retired
    ]); // version-pass retention groups
    for (const id of ['g4', 'f3']) { // oldest first
      selectQueue.push(unlocked(id), RESTORABLE_READ, [], [], [], [], []); // lock, newest restorable (g2), 4 pins, what it is a complete backup of
    }

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await cleanupExpiredSnapshots('org-1');
    log.mockRestore();

    expect(result.prunedByMaxVersions).toBe(2);
    expect(insertedRows).toEqual([
      expect.objectContaining({ snapshotId: 'snap-g4', reason: 'max_versions' }),
      expect.objectContaining({ snapshotId: 'snap-f3', reason: 'max_versions' }),
    ]);
  });
});

describe('resolveBackupGcGraceMs (per-run)', () => {
  const prev = process.env.BACKUP_GC_GRACE_MS;
  const prevEnv = process.env.NODE_ENV;
  afterEach(() => {
    if (prev === undefined) delete process.env.BACKUP_GC_GRACE_MS; else process.env.BACKUP_GC_GRACE_MS = prev;
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
  });

  it('defaults to 48h when unset', () => {
    delete process.env.BACKUP_GC_GRACE_MS;
    expect(resolveBackupGcGraceMs()).toBe(48 * 60 * 60 * 1000);
  });

  it('honors a positive override outside production', () => {
    process.env.NODE_ENV = 'test';
    process.env.BACKUP_GC_GRACE_MS = '1000';
    expect(resolveBackupGcGraceMs()).toBe(1000);
  });

  it('floors an override below 1h in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.BACKUP_GC_GRACE_MS = '1000';
    expect(resolveBackupGcGraceMs()).toBe(60 * 60 * 1000);
  });

  it('re-resolves on every call (no module-load caching)', () => {
    process.env.NODE_ENV = 'test';
    process.env.BACKUP_GC_GRACE_MS = '5000';
    expect(resolveBackupGcGraceMs()).toBe(5000);
    process.env.BACKUP_GC_GRACE_MS = '9000';
    expect(resolveBackupGcGraceMs()).toBe(9000);
  });
});

describe('resolveBackupManifestlessPrefixMaxAgeMs (per-run)', () => {
  const prev = process.env.BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS;
  afterEach(() => {
    if (prev === undefined) delete process.env.BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS;
    else process.env.BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS = prev;
  });

  it('defaults to 9 days (journalMaxAge + 48h), strictly greater than journalMaxAge', () => {
    delete process.env.BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS;
    const resolved = resolveBackupManifestlessPrefixMaxAgeMs();
    expect(resolved).toBe(9 * 24 * 60 * 60 * 1000);
    expect(resolved).toBeGreaterThan(AGENT_JOURNAL_MAX_AGE_MS);
  });

  it('never allows an override at or below journalMaxAge in production (floor holds)', () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS = String(AGENT_JOURNAL_MAX_AGE_MS);
    try {
      expect(resolveBackupManifestlessPrefixMaxAgeMs()).toBeGreaterThan(AGENT_JOURNAL_MAX_AGE_MS);
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    }
  });
});

describe('unrecordedManifestSnapshotIds (pure)', () => {
  it('returns finished backups without a row or retirement, whatever their age; an ended one only while young', () => {
    const groups = new Map([
      ['young', { items: [], manifestItem: { key: 'snapshots/young/manifest.json', lastModified: new Date(Date.now() - DAY_MS) } }],
      ['old', { items: [], manifestItem: { key: 'snapshots/old/manifest.json', lastModified: new Date(Date.now() - 20 * DAY_MS) } }],
      ['retained', { items: [], manifestItem: { key: 'snapshots/retained/manifest.json', lastModified: new Date(Date.now() - 20 * DAY_MS) } }],
      ['retired', { items: [], manifestItem: { key: 'snapshots/retired/manifest.json', lastModified: new Date(Date.now() - DAY_MS) } }],
      ['ended-young', { items: [], manifestItem: { key: 'snapshots/ended-young/manifest.json', lastModified: new Date(Date.now() - DAY_MS) } }],
      ['ended-old', { items: [], manifestItem: { key: 'snapshots/ended-old/manifest.json', lastModified: new Date(Date.now() - 20 * DAY_MS) } }],
      ['nomanifest', { items: [{ key: 'snapshots/nomanifest/files/a', lastModified: new Date() }], manifestItem: null }],
    ]);

    const ids = unrecordedManifestSnapshotIds(
      groups as any,
      new Set(['retained']),
      new Map([['retired', 'retirement-row-id']]),
      new Set(['ended-young', 'ended-old']),
      Date.now(),
      9 * DAY_MS,
    );
    expect(ids.sort()).toEqual(['ended-young', 'old', 'young']);
  });

  it('treats an ended manifest object with unknown last-modified as young (fail-closed protect)', () => {
    const groups = new Map([
      ['unknownage', { items: [], manifestItem: { key: 'snapshots/unknownage/manifest.json', lastModified: null } }],
    ]);
    const ids = unrecordedManifestSnapshotIds(groups as any, new Set(), new Map(), new Set(['unknownage']), Date.now(), 9 * DAY_MS);
    expect(ids).toEqual(['unknownage']);
  });
});

describe('sweepUnreferencedBackupObjects', () => {
  const destination = {
    id: 'cfg-1',
    provider: 's3',
    providerConfig: { bucket: 'backups', region: 'us-east-1' },
  };
  const identityKeyFor = (d: typeof destination) => normalizeStorageIdentity(d.provider, d.providerConfig);

  beforeEach(() => {
    vi.clearAllMocks();
    selectQueue.length = 0;
    updateCalls.length = 0;
    realpathFailWith = null;
    redisAvailableForTest = true;
    redisSmembersMock.mockResolvedValue([]);
    delete process.env.BACKUP_GC_MAX_DELETES_PER_RUN;
    // Belt-and-braces: vi.clearAllMocks() clears call history but NOT queued
    // .mockResolvedValueOnce/.mockRejectedValueOnce implementations — a test
    // that (by design, e.g. a fail-closed abort) consumes fewer/more storage
    // calls than another test expects can otherwise leak a stale queued
    // response into the NEXT test's calls. Full reset + restore the shared
    // "not found" default for fetchBackupObjectTextMock guarantees every test
    // in this block starts from a clean slate regardless of execution order.
    fetchBackupObjectTextMock.mockReset();
    fetchBackupObjectTextMock.mockImplementation(async () => {
      throw notFoundError();
    });
    openBackupObjectStreamMock.mockReset();
    openBackupObjectStreamMock.mockImplementation(defaultOpenBackupObjectStream);
    rootListingMock.mockReset();
    iterateBackupObjectsMock.mockReset();
    iterateBackupObjectsMock.mockImplementation(defaultIterateBackupObjects);
    bucketContentsByConfig.clear();
    deleteBackupObjectKeysMock.mockReset();
  });

  afterEach(() => {
    delete process.env.BACKUP_GC_MAX_DELETES_PER_RUN;
  });

  // Convenience: pushes the 3 run-level reads (unattributedRows, destinations,
  // identityUsage) that precede every per-identity loop iteration.
  // Two more run-level reads follow the identity-usage
  // one, ONLY when there is at least one identity -- the cross-org snapshot
  // ownership map (UNION of live backup_snapshots + not-yet-swept
  // backup_snapshot_retirements, across every org, for every identity in
  // play this run). `owners.live`/`owners.retired` default to `[]`, which
  // makes every pre-existing single-org test's ownership map empty --
  // `foreignOwnedSnapshotIds` is then always empty and behavior is
  // byte-for-byte identical to before this fix.
  function pushRunLevel(
    dests: unknown[],
    unattributed: unknown[] = [],
    owners: { live?: unknown[]; retired?: unknown[]; unsupportedLayouts?: unknown[] } = {},
  ) {
    selectQueue.push(unattributed);
    selectQueue.push(dests);
    const usage = dests.map((d: any) => ({ storageIdentity: identityKeyFor(d), count: 1 }));
    selectQueue.push(usage);
    if (dests.length > 0) {
      selectQueue.push(owners.live ?? []);
      selectQueue.push(owners.retired ?? []);
      selectQueue.push(owners.unsupportedLayouts ?? []);
    }
  }

  /** The next run finds this id given up by this server long ago. */
  function giveUp(snapshotId: string) {
    vi.mocked(loadReservationGcState).mockResolvedValueOnce({
      protectedIds: new Set<string>(),
      reclaimable: [{ snapshotId, orgId: 'org-1', configId: null, storageIdentity: 'any', root: null }],
    });
  }
  /** What the unit then reads about it: no retirement elsewhere, until when it issued uploads, no live row. */
  function pushIssuedUntil(snapshotId: string, until = new Date()) {
    selectQueue.push([], [{ snapshotId, until }], []);
  }

  // Convenience: pushes the 4 per-identity reads, in the finalized order
  // (retainedRows, nullIdentityRows, retirementRows, capabilityRows).
  function pushIdentity(opts: {
    retained?: unknown[];
    nullRows?: unknown[];
    retirements?: unknown[];
    capability?: unknown[];
  } = {}) {
    selectQueue.push(opts.retained ?? []);
    selectQueue.push(opts.nullRows ?? []);
    selectQueue.push(opts.retirements ?? []);
    selectQueue.push(opts.capability ?? []);
  }

  describe.each(['exact', 'hashed'])('seed checkpoint roots (%s)', mode => {
    beforeEach(() => { vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', mode); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it.each(['pending', 'dropped'])('marks a %s checkpoint until its row is retired', async state => {
      const root = 'snapshots/C/manifest.json';
      const live = 'snapshots/C/files/live';
      const dead = 'snapshots/C/files/dead';
      pushRunLevel([destination]);
      const retained = [{
        snapshotId: 'C', coverageKind: 'seed_checkpoint', seedPromotedAt: null,
        seedDroppedAt: state === 'dropped' ? new Date() : null,
      }];
      pushIdentity({ retained });
      // The queued rows bypass SQL. Pin the actual root predicate as well.
      const select = mockDb.select.getMockImplementation()!;
      const predicates: string[] = [];
      mockDb.select.mockImplementation(() => {
        const isRootRead = selectQueue[0] === retained;
        const query = select();
        if (isRootRead) query.where = (condition: Parameters<PgDialect['sqlToQuery']>[0]) => {
          predicates.push(new PgDialect().sqlToQuery(condition).sql);
          return query;
        };
        return query;
      });
      try {
        rootListingMock.mockResolvedValueOnce([root, live, dead].map(key => ({ key, lastModified: new Date(0) })));
        fetchBackupObjectTextMock.mockResolvedValueOnce(JSON.stringify({
          coverageKind: 'seed_checkpoint', files: [{ backupPath: live }],
        }));
        deleteBackupObjectKeysMock.mockImplementation(async ({ keys }) => ({ deletedKeys: keys, failedKeys: [] }));
        expect(await sweepUnreferencedBackupObjects()).toMatchObject({ blockedIdentities: 0, deleted: 1 });
        expect(predicates).toHaveLength(1);
        expect(predicates[0]).not.toMatch(/coverage_kind|seed_dropped_at|seed_promoted_at/);
        expect(deleteBackupObjectKeysMock.mock.calls.flatMap(([input]) => input.keys)).toEqual([dead]);
      } finally {
        mockDb.select.mockImplementation(select);
      }
    });
  });

  // #12061: a sweep over large manifests ran past the next scheduled tick.
  // A run now stops between storage identities once its time budget is spent,
  // and the next run resumes at the identity it stopped at instead of starting
  // over at the first one (which would starve every identity after it).
  describe('time budget and resume cursor (#12061)', () => {
    const second = { id: 'cfg-2', provider: 's3', providerConfig: { bucket: 'other-backups', region: 'us-east-1' } };
    const listedBuckets = () =>
      iterateBackupObjectsMock.mock.calls
        .filter(([input]) => (input as { prefix: string }).prefix === 'snapshots')
        .map(([input]) => ((input as { providerConfig: { bucket: string } }).providerConfig).bucket);

    it('sweeps every identity and reports no resume cursor when the budget is not spent', async () => {
      pushRunLevel([destination, second]);
      pushIdentity();
      pushIdentity();

      const result = await sweepUnreferencedBackupObjects({ deadlineMs: Date.now() + 60_000 });

      expect(listedBuckets()).toEqual(['backups', 'other-backups']);
      expect(result.resumeCursor).toBeUndefined();
    });

    it('stops after the first identity once the deadline has passed, and names the next one to resume at', async () => {
      pushRunLevel([destination, second]);
      pushIdentity();

      const result = await sweepUnreferencedBackupObjects({ deadlineMs: Date.now() - 1 });

      // At least one identity always runs, so a run makes progress however small the budget.
      expect(listedBuckets()).toEqual(['backups']);
      expect(result.resumeCursor).toBe(backupGcResumeCursorFor(identityKeyFor(second)));
    });

    it('resumes at the cursor identity, then wraps around to the ones before it', async () => {
      pushRunLevel([destination, second]);
      pushIdentity();
      pushIdentity();

      const result = await sweepUnreferencedBackupObjects({
        resumeCursor: backupGcResumeCursorFor(identityKeyFor(second)),
      });

      expect(listedBuckets()).toEqual(['other-backups', 'backups']);
      expect(result.resumeCursor).toBeUndefined();
    });

    it('advances across runs: each budget-stopped run picks up where the previous one stopped', async () => {
      const third = { id: 'cfg-3', provider: 's3', providerConfig: { bucket: 'third-backups', region: 'us-east-1' } };

      pushRunLevel([destination, second, third]);
      pushIdentity();
      const first = await sweepUnreferencedBackupObjects({ deadlineMs: Date.now() - 1 });
      expect(listedBuckets()).toEqual(['backups']);
      expect(first.resumeCursor).toBe(backupGcResumeCursorFor(identityKeyFor(second)));

      iterateBackupObjectsMock.mockClear();
      pushRunLevel([destination, second, third]);
      pushIdentity();
      const next = await sweepUnreferencedBackupObjects({ deadlineMs: Date.now() - 1, resumeCursor: first.resumeCursor });
      expect(listedBuckets()).toEqual(['other-backups']);
      expect(next.resumeCursor).toBe(backupGcResumeCursorFor(identityKeyFor(third)));

      iterateBackupObjectsMock.mockClear();
      pushRunLevel([destination, second, third]);
      pushIdentity();
      pushIdentity();
      pushIdentity();
      const last = await sweepUnreferencedBackupObjects({ resumeCursor: next.resumeCursor });
      expect(listedBuckets()).toEqual(['third-backups', 'backups', 'other-backups']);
      expect(last.resumeCursor).toBeUndefined();
    });

    it('starts from the first identity when the cursor names one that no longer exists', async () => {
      pushRunLevel([destination, second]);
      pushIdentity();
      pushIdentity();

      await sweepUnreferencedBackupObjects({ resumeCursor: backupGcResumeCursorFor('s3::gone::bucket') });

      expect(listedBuckets()).toEqual(['backups', 'other-backups']);
    });

    it('does not put the storage identity itself in the cursor', () => {
      const cursor = backupGcResumeCursorFor(identityKeyFor(second));
      expect(cursor).not.toContain('other-backups');
      expect(cursor).toMatch(/^[0-9a-f]{32}$/);
    });
  });

  describe('snapshot key layout barrier', () => {
    const second = { id: 'cfg-2', provider: 's3', providerConfig: { bucket: 'other-backups', region: 'us-east-1' } };

    it.each([
      ['recorded under the identity', () => ({ storageIdentity: identityKeyFor(destination), configId: 'cfg-9', keyLayout: 'device_scoped' })],
      ['with a NULL identity whose config maps to it', () => ({ storageIdentity: null, configId: 'cfg-1', keyLayout: 'device_scoped' })],
      ['recorded under a stale identity string, whose config now maps to it', () => ({ storageIdentity: 's3::stale::backups', configId: 'cfg-1', keyLayout: 'device_scoped' })],
    ])('skips the whole identity — no listing, no deletes — for a row in an unsupported key layout %s', async (_name, row) => {
      pushRunLevel([destination], [], { unsupportedLayouts: [row()] });

      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(result.skippedIdentities).toBe(1);
        expect(result.deleted).toBe(0);
        expect(rootListingMock).not.toHaveBeenCalled();
        expect(iterateBackupObjectsMock).not.toHaveBeenCalled();
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(error.mock.calls.some(([msg]) =>
          String(msg).includes('unsupported_key_layout') && String(msg).includes(identityKeyFor(destination)),
        )).toBe(true);
      } finally {
        error.mockRestore();
      }
    });

    it('still sweeps an identity with no such row', async () => {
      pushRunLevel([destination, second], [], {
        unsupportedLayouts: [{ storageIdentity: identityKeyFor(destination), configId: 'cfg-1', keyLayout: 'device_scoped' }],
      });
      pushIdentity(); // only the second identity loads its state

      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(result.skippedIdentities).toBe(1);
        expect(iterateBackupObjectsMock).toHaveBeenCalledTimes(1);
      } finally {
        error.mockRestore();
      }
    });

    it('a prefixed_flat row no longer blocks its identity: GC sweeps per key root (#7081)', async () => {
      pushRunLevel([destination], [], {
        unsupportedLayouts: [{ storageIdentity: identityKeyFor(destination), configId: 'cfg-1', keyLayout: 'prefixed_flat' }],
      });
      pushIdentity();
      rootListingMock.mockResolvedValueOnce([]);

      const result = await sweepUnreferencedBackupObjects();
      expect(result.skippedIdentities).toBe(0);
      expect(iterateBackupObjectsMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('per key root sweep (#7081)', () => {
    type Root = { layout: 'legacy_flat'; prefix: null } | { layout: 'prefixed_flat'; prefix: string };
    const LEGACY: Root = { layout: 'legacy_flat', prefix: null };
    const P: Root = { layout: 'prefixed_flat', prefix: 'orgB' };
    const old = () => new Date(Date.now() - 20 * DAY_MS);

    // `orgsByRoot` defaults every root to the test destination's org (it has
    // no orgId, so the unit's org is undefined): every unit is in scope.
    function rootsAre(
      roots: Root[],
      index: Record<string, string[]> = {},
      invalid: unknown[] = [],
      orgsByRoot?: Record<string, Array<string | undefined>>,
    ) {
      const orgs = orgsByRoot ?? Object.fromEntries(roots.map((r) => [r.layout === 'legacy_flat' ? 'legacy' : `prefixed:${r.prefix}`, [undefined]]));
      listIdentityKeyRootsMock.mockResolvedValueOnce({
        roots,
        invalid: invalid as never,
        rootIdsBySnapshotId: new Map(Object.entries(index).map(([id, ids]) => [id, new Set(ids)])),
        orgIdsByRootId: new Map(Object.entries(orgs).map(([id, ids]) => [id, new Set(ids as string[])])),
      });
    }

    // One bucket for every listing in the test: each call sees exactly the
    // keys under its own `<prefix>/` (what the real lister's forced trailing
    // slash gives), and a prefix listed in `failing` throws.
    function bucket(items: { key: string; lastModified: Date | null }[], failing: string[] = []) {
      iterateBackupObjectsMock.mockImplementation(async function* (input: { prefix: string }) {
        if (failing.includes(input.prefix)) throw new Error(`listing ${input.prefix} failed`);
        const scoped = items.filter((i) => i.key.startsWith(`${input.prefix}/`));
        if (scoped.length > 0) yield scoped;
      } as never);
    }

    function deletesSucceed() {
      deleteBackupObjectKeysMock.mockImplementation(async (input: { keys: string[] }) => ({ deletedKeys: input.keys, failedKeys: [] }));
    }

    function manifests(byKey: Record<string, string>) {
      fetchBackupObjectTextMock.mockImplementation(async (input: { key: string }) => {
        const body = byKey[input.key];
        if (body === undefined) throw notFoundError();
        return body;
      });
    }

    const listedPrefixes = () => iterateBackupObjectsMock.mock.calls.map(([input]) => (input as { prefix: string }).prefix);
    const deletedKeys = () => deleteBackupObjectKeysMock.mock.calls.flatMap(([input]) => (input as { keys: string[] }).keys);

    beforeEach(() => {
      listIdentityKeyRootsMock.mockClear();
    });

    it('(a) a legacy-only identity lists exactly as before: one root pass at `snapshots`', async () => {
      pushRunLevel([destination]);
      pushIdentity();
      bucket([]);

      await sweepUnreferencedBackupObjects();

      expect(listedPrefixes()).toEqual(['snapshots']);
      expect(listIdentityKeyRootsMock).toHaveBeenCalledWith({ storageIdentity: identityKeyFor(destination), nullIdentityConfigIds: ['cfg-1'] });
    });

    it('(b) an identity with roots [legacy, P] lists `snapshots` and `P/snapshots`, each once', async () => {
      rootsAre([LEGACY, P]);
      pushRunLevel([destination]);
      pushIdentity(); // P (prefixed roots are swept first)
      pushIdentity(); // legacy
      bucket([]);

      const result = await sweepUnreferencedBackupObjects();

      // Prefixed roots are swept before the legacy root (rule 5).
      expect(listedPrefixes()).toEqual(['orgB/snapshots', 'snapshots']);
      expect(result.skippedIdentities).toBe(0);
      expect(result.blockedIdentities).toBe(0);
    });

    it('(c) deletes a retired prefixed snapshot at its physical keys under P, manifest last', async () => {
      rootsAre([LEGACY, P], { b2: ['prefixed:orgB'] });
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'ret-b2', snapshotId: 'b2' }] }); // P
      pushIdentity(); // legacy
      bucket([
        { key: 'orgB/snapshots/b2/manifest.json', lastModified: old() },
        { key: 'orgB/snapshots/b2/files/x.dat', lastModified: old() },
      ]);
      deletesSucceed();

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock.mock.calls.map(([input]) => (input as { keys: string[] }).keys)).toEqual([
        ['orgB/snapshots/b2/files/x.dat'],
        ['orgB/snapshots/b2/manifest.json'],
      ]);
      expect(result.deleted).toBe(2);
    });

    it('(d) never deletes an id listed under one root that a row records under another, and reports it', async () => {
      rootsAre([LEGACY, P], { a1: ['legacy'] });
      pushRunLevel([destination]);
      pushIdentity(); // P: nothing of its own
      pushIdentity({ retained: [{ snapshotId: 'a1' }] }); // legacy
      bucket([
        { key: 'snapshots/a1/manifest.json', lastModified: old() },
        { key: 'orgB/snapshots/a1/manifest.json', lastModified: old() },
        { key: 'orgB/snapshots/a1/files/x.dat', lastModified: old() },
      ]);
      manifests({ 'snapshots/a1/manifest.json': manifestJson([]) });
      deletesSucceed();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(deletedKeys()).toEqual([]);
        expect(result.deleted).toBe(0);
        expect(warn.mock.calls.some(([msg]) => String(msg).includes('snapshot a1 is recorded under root legacy')
          && String(msg).includes('protected'))).toBe(true);
        expect(captureExceptionMock.mock.calls.filter(([e]) => String((e as Error).message).includes('recorded under another key root'))).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('(e) skips the whole identity when a row records a key root this server cannot read', async () => {
      rootsAre([LEGACY], {}, [{ source: 'snapshot', snapshotId: 'bad', keyLayout: 'prefixed_flat', keyPrefix: null }]);
      pushRunLevel([destination]);
      bucket([{ key: 'snapshots/zz/files/old.dat', lastModified: old() }]);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(result.skippedIdentities).toBe(1);
        expect(iterateBackupObjectsMock).not.toHaveBeenCalled();
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(error.mock.calls.some(([msg]) => String(msg).includes('key_root_invalid'))).toBe(true);
        expect(captureExceptionMock).toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });

    it('skips a local identity that records a prefixed root (prefixes are S3-only)', async () => {
      const localDir = await mkdtemp(join(tmpdir(), 'breeze-gc-root-'));
      const local = { id: 'cfg-l', provider: 'local', providerConfig: { path: localDir } };
      rootsAre([LEGACY, P]);
      pushRunLevel([local]);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(result.skippedIdentities).toBe(1);
        expect(iterateBackupObjectsMock).not.toHaveBeenCalled();
        expect(error.mock.calls.some(([msg]) => String(msg).includes('key_root_invalid'))).toBe(true);
      } finally {
        error.mockRestore();
      }
    });

    it('(f) skips the whole identity, deleting nothing, when a prefixed manifest references an object under the legacy root', async () => {
      rootsAre([LEGACY, P], { b1: ['prefixed:orgB'], a1: ['legacy'] });
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'b1' }] }); // P
      bucket([
        { key: 'orgB/snapshots/b1/manifest.json', lastModified: old() },
        { key: 'orgB/snapshots/b1/files/stale.dat', lastModified: old() },
        { key: 'snapshots/a1/files/f.dat', lastModified: old() },
        { key: 'snapshots/zz/files/orphan.dat', lastModified: old() },
      ]);
      manifests({ 'orgB/snapshots/b1/manifest.json': manifestJson([{ backupPath: 'snapshots/a1/files/f.dat' }]) });
      deletesSucceed();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(result.deleted).toBe(0);
        expect(result.skippedIdentities).toBeGreaterThanOrEqual(1);
        expect(error.mock.calls.some(([msg]) => String(msg).includes('cross_root_reference'))).toBe(true);
        expect(captureExceptionMock.mock.calls.some(([e]) => String((e as Error).message).includes('cross_root_reference'))).toBe(true);
        // The legacy root was never listed after the reference was found.
        expect(listedPrefixes()).not.toContain('snapshots');
      } finally {
        error.mockRestore();
      }
    });

    it('(f, streamed) the cross-root stop still applies when more entries follow the crossing one (#11232)', async () => {
      rootsAre([LEGACY, P], { b1: ['prefixed:orgB'], a1: ['legacy'] });
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'b1' }] });
      bucket([
        { key: 'orgB/snapshots/b1/manifest.json', lastModified: old() },
        { key: 'orgB/snapshots/b1/files/stale.dat', lastModified: old() },
        { key: 'snapshots/a1/files/f.dat', lastModified: old() },
      ]);
      manifests({
        'orgB/snapshots/b1/manifest.json': manifestJson([
          { backupPath: 'snapshots/a1/files/f.dat' },
          { backupPath: 'snapshots/b1/files/x.dat' },
          { backupPath: 'snapshots/b1/files/y.dat' },
        ]),
      });
      deletesSucceed();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(result.deleted).toBe(0);
        expect(error.mock.calls.some(([msg]) => String(msg).includes('cross_root_reference'))).toBe(true);
        expect(listedPrefixes()).not.toContain('snapshots');
      } finally {
        error.mockRestore();
      }
    });

    it('(f, streamed) a manifest that fails after a crossing entry is a read failure, not a cross-root stop (#11232)', async () => {
      rootsAre([LEGACY, P], { b1: ['prefixed:orgB'], a1: ['legacy'] });
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'b1' }] });
      bucket([
        { key: 'orgB/snapshots/b1/manifest.json', lastModified: old() },
        { key: 'orgB/snapshots/b1/files/stale.dat', lastModified: old() },
      ]);
      openBackupObjectStreamMock.mockImplementation(async (input) => {
        if (input.key !== 'orgB/snapshots/b1/manifest.json') return defaultOpenBackupObjectStream(input);
        return Readable.from((function* () {
          yield Buffer.from('{"id":"b1","files":[{"backupPath":"snapshots/a1/files/f.dat"},{"backupPath":"snapshots/b1/files/x.dat"}');
          throw new Error('connection reset');
        })());
      });
      deletesSucceed();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await sweepUnreferencedBackupObjects();
        expect(deletedKeys().filter((key) => key.startsWith('orgB/'))).toEqual([]);
        expect(error.mock.calls.some(([msg]) => String(msg).includes('could not be read or marked'))).toBe(true);
        expect(error.mock.calls.some(([msg]) => String(msg).includes('cross_root_reference'))).toBe(false);
      } finally {
        error.mockRestore();
      }
    });

    it('an external ref into an origin with no recorded root is followed under the legacy root, as before', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'a2' }] });
      bucket([
        { key: 'snapshots/a2/manifest.json', lastModified: old() },
        { key: 'snapshots/a0/files/base.dat', lastModified: old() },
      ]);
      manifests({ 'snapshots/a2/manifest.json': manifestJson([{ backupPath: 'snapshots/a0/files/base.dat' }]) });
      deletesSucceed();

      const result = await sweepUnreferencedBackupObjects();

      expect(deletedKeys()).toEqual([]);
      expect(result.skippedIdentities).toBe(0);
    });

    it('(g) a root-B retirement is not confirmed swept by a run whose root-B listing failed while the legacy root listed fine', async () => {
      rootsAre([LEGACY, P], { b2: ['prefixed:orgB'] });
      pushRunLevel([destination]);
      pushIdentity(); // legacy (P never loads state: its listing failed)
      bucket([], ['orgB/snapshots']);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(result.retiredSwept).toBe(0);
        expect(updateCalls.filter((c) => 'sweptAt' in c.payload)).toEqual([]);
        expect(result.blockedIdentities).toBe(1);
        expect(listedPrefixes().sort()).toEqual(['orgB/snapshots', 'snapshots']);
      } finally {
        error.mockRestore();
      }
    });

    it('(h) an abandoned root-B reservation is not reclaimed on the evidence of the legacy root\'s listing', async () => {
      const reservations = await import('../services/backupSnapshotIdReservations');
      vi.mocked(reservations.loadReservationGcState).mockResolvedValueOnce({
        protectedIds: new Set<string>(),
        reclaimable: [
          { snapshotId: 'r-b', storageIdentity: identityKeyFor(destination), root: P },
          { snapshotId: 'r-a', storageIdentity: identityKeyFor(destination), root: LEGACY },
        ],
      } as never);
      rootsAre([LEGACY, P], { 'r-b': ['prefixed:orgB'], 'r-a': ['legacy'] });
      pushRunLevel([destination]);
      pushIdentity(); // legacy
      bucket([], ['orgB/snapshots']);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await sweepUnreferencedBackupObjects();
        expect(vi.mocked(reservations.reclaimAbandonedReservations)).toHaveBeenCalledWith(['r-a']);
      } finally {
        error.mockRestore();
      }
    });

    it('an abandoned reservation with an unreadable root is never reclaimed', async () => {
      const reservations = await import('../services/backupSnapshotIdReservations');
      vi.mocked(reservations.loadReservationGcState).mockResolvedValueOnce({
        protectedIds: new Set<string>(),
        reclaimable: [{ snapshotId: 'r-x', storageIdentity: identityKeyFor(destination), root: null }],
      } as never);
      pushRunLevel([destination]);
      pushIdentity();
      bucket([]);

      await sweepUnreferencedBackupObjects();
      expect(vi.mocked(reservations.reclaimAbandonedReservations)).not.toHaveBeenCalled();
    });

    it('runs a unit under a root only for orgs with rows there or writing there, listing it with such an org\'s destination (rule 10)', async () => {
      const orgA = { id: 'cfg-a', orgId: 'org-a', provider: 's3', providerConfig: { bucket: 'shared', region: 'us-east-1', accessKey: 'A' } };
      const orgB = { id: 'cfg-b', orgId: 'org-b', provider: 's3', providerConfig: { bucket: 'shared', region: 'us-east-1', accessKey: 'B' } };
      rootsAre([LEGACY, P], {}, [], { 'prefixed:orgB': ['org-b'] });
      pushRunLevel([orgA, orgB]);
      pushIdentity(); // P: org-b only
      pushIdentity(); // legacy: org-a
      pushIdentity(); // legacy: org-b (writes the legacy root now)
      const listedWith: Array<{ prefix: string; accessKey: unknown }> = [];
      iterateBackupObjectsMock.mockImplementation(async function* (input: { prefix: string; providerConfig: { accessKey?: unknown } }) {
        listedWith.push({ prefix: input.prefix, accessKey: input.providerConfig.accessKey });
      } as never);

      const result = await sweepUnreferencedBackupObjects();

      expect(listedWith).toEqual([
        { prefix: 'orgB/snapshots', accessKey: 'B' },
        { prefix: 'snapshots', accessKey: 'A' },
      ]);
      expect(selectQueue).toEqual([]); // exactly three units loaded state
      expect(result.skippedIdentities).toBe(0);
    });

    it('does not list a root no org is in scope for', async () => {
      rootsAre([LEGACY, P], {}, [], {}); // P recorded only by rows of no current org
      pushRunLevel([destination]);
      pushIdentity(); // legacy only
      bucket([{ key: 'orgB/snapshots/zz/files/old.dat', lastModified: old() }]);

      await sweepUnreferencedBackupObjects();

      expect(listedPrefixes()).toEqual(['snapshots']);
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    });

    it('a row-less manifest\'s cross-root reference does not stop the identity (rule 5 applies to row-backed snapshots)', async () => {
      rootsAre([LEGACY, P], { a1: ['legacy'] });
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'ret-b2', snapshotId: 'b2' }] }); // P
      pushIdentity(); // legacy
      const young = new Date(Date.now() - DAY_MS);
      bucket([
        // A young orphan under P (a root while young) referencing a legacy object.
        { key: 'orgB/snapshots/o1/manifest.json', lastModified: young },
        { key: 'orgB/snapshots/b2/files/x.dat', lastModified: old() },
      ]);
      manifests({ 'orgB/snapshots/o1/manifest.json': manifestJson([{ backupPath: 'snapshots/a1/files/f.dat' }]) });
      deletesSucceed();

      const result = await sweepUnreferencedBackupObjects();

      expect(deletedKeys()).toEqual(['orgB/snapshots/b2/files/x.dat']);
      expect(result.blockedIdentities).toBe(0);
    });

    it('never reclaims an id another org owns, listed under a different root with no root recorded for it (rule 7)', async () => {
      rootsAre([LEGACY, P]);
      pushRunLevel([destination], [], { live: [{ storageIdentity: identityKeyFor(destination), snapshotId: 'o9', orgId: 'other-org' }] });
      pushIdentity(); // P
      pushIdentity(); // legacy
      bucket([
        { key: 'orgB/snapshots/o9/manifest.json', lastModified: old() },
        { key: 'orgB/snapshots/o9/files/x.dat', lastModified: old() },
      ]);
      deletesSucceed();

      await sweepUnreferencedBackupObjects();

      expect(deletedKeys()).toEqual([]);
    });

    describe('erasure fences under key roots (rule 8)', () => {
      async function fenceModule() {
        return import('../services/backupErasureFence');
      }

      async function fence(
        fenced: Record<string, Array<{ keyLayout: string | null; keyPrefix: string | null }> | undefined>,
        objectKeysAtLoad: string[] = [],
        objectKeysAtRecheck: string[] = [],
      ) {
        const mod = await fenceModule();
        vi.mocked(mod.loadBackupErasureFences).mockImplementation(async (ids, objectKeys) => {
          const wanted = new Set(ids);
          const subjects = new Map<string, Set<string>>();
          const roots = new Map<string, Array<{ keyLayout: string | null; keyPrefix: string | null }>>();
          for (const [id, rootRows] of Object.entries(fenced)) {
            if (!wanted.has(id)) continue;
            subjects.set(id, new Set(['erased-org']));
            if (rootRows) roots.set(id, rootRows);
          }
          const keys = objectKeys === undefined
            ? new Set(objectKeysAtLoad)
            : new Set([...objectKeys].filter((k) => objectKeysAtRecheck.includes(k)));
          return { snapshotSubjects: subjects, snapshotRoots: roots, objectKeys: keys };
        });
        vi.mocked(mod.fencedIdsForeignTo).mockImplementation((subjects) => new Set(subjects.keys()));
      }

      afterEach(async () => {
        const mod = await fenceModule();
        vi.mocked(mod.loadBackupErasureFences).mockReset();
        vi.mocked(mod.loadBackupErasureFences).mockImplementation(async () => ({
          snapshotSubjects: new Map(), snapshotRoots: new Map(), objectKeys: new Set<string>(),
        }));
        vi.mocked(mod.fencedIdsForeignTo).mockReset();
        vi.mocked(mod.fencedIdsForeignTo).mockImplementation(() => new Set<string>());
      });

      it.each([
        ['an unreadable fence root', [{ keyLayout: 'prefixed_flat', keyPrefix: null }]],
        ['two different fence roots', [{ keyLayout: 'prefixed_flat', keyPrefix: 'orgB' }, { keyLayout: 'legacy_flat', keyPrefix: null }]],
        ['no fence root entry', undefined],
      ])('defers reclamation under the root when a fenced manifest has %s', async (_name, rootRows) => {
        await fence({ e1: rootRows });
        rootsAre([LEGACY, P], { e1: ['prefixed:orgB'] });
        pushRunLevel([destination]);
        pushIdentity({ retirements: [{ id: 'ret-b2', snapshotId: 'b2' }] }); // P
        pushIdentity(); // legacy
        // Retired b2 carries a manifest referencing x.dat: only retired
        // reclamation (which deferral suspends) can remove x.dat.
        bucket([
          { key: 'orgB/snapshots/e1/manifest.json', lastModified: old() },
          { key: 'orgB/snapshots/b2/manifest.json', lastModified: old() },
          { key: 'orgB/snapshots/b2/files/x.dat', lastModified: old() },
        ]);
        manifests({ 'orgB/snapshots/b2/manifest.json': manifestJson([{ backupPath: 'snapshots/b2/files/x.dat' }]) });
        deletesSucceed();
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          const result = await sweepUnreferencedBackupObjects();
          expect(deletedKeys()).toEqual([]);
          expect(result.deferredIdentities).toBeGreaterThanOrEqual(1);
          expect(fetchBackupObjectTextMock).not.toHaveBeenCalledWith(expect.objectContaining({ key: 'orgB/snapshots/e1/manifest.json' }));
          expect(error.mock.calls.some(([msg]) => String(msg).includes('no single readable key root'))).toBe(true);
        } finally {
          error.mockRestore();
        }
      });

      it('does not read, under another root, a manifest fenced under the legacy root — and does not defer', async () => {
        await fence({ e1: [{ keyLayout: null, keyPrefix: null }] }); // NULL reads as legacy
        rootsAre([LEGACY, P], { e1: ['legacy'] });
        pushRunLevel([destination]);
        pushIdentity({ retirements: [{ id: 'ret-b2', snapshotId: 'b2' }] }); // P
        pushIdentity(); // legacy
        // Retired b2 carries a manifest referencing x.dat: only retired
        // reclamation (which deferral suspends) can remove x.dat.
        bucket([
          { key: 'orgB/snapshots/e1/manifest.json', lastModified: old() },
          { key: 'orgB/snapshots/b2/manifest.json', lastModified: old() },
          { key: 'orgB/snapshots/b2/files/x.dat', lastModified: old() },
        ]);
        manifests({ 'orgB/snapshots/b2/manifest.json': manifestJson([{ backupPath: 'snapshots/b2/files/x.dat' }]) });
        deletesSucceed();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
          await sweepUnreferencedBackupObjects();
          expect(deletedKeys()).toEqual(['orgB/snapshots/b2/files/x.dat', 'orgB/snapshots/b2/manifest.json']);
          expect(fetchBackupObjectTextMock).not.toHaveBeenCalledWith(expect.objectContaining({ key: 'orgB/snapshots/e1/manifest.json' }));
        } finally {
          warn.mockRestore();
        }
      });

      it('keeps a fenced object key that lies under the unit\'s prefixed root', async () => {
        await fence({}, ['orgB/snapshots/b2/files/x.dat']);
        rootsAre([LEGACY, P], { b2: ['prefixed:orgB'] });
        pushRunLevel([destination]);
        pushIdentity({ retirements: [{ id: 'ret-b2', snapshotId: 'b2' }] }); // P
        pushIdentity(); // legacy
        bucket([
          { key: 'orgB/snapshots/b2/files/x.dat', lastModified: old() },
          { key: 'orgB/snapshots/b2/files/y.dat', lastModified: old() },
        ]);
        deletesSucceed();

        await sweepUnreferencedBackupObjects();

        expect(deletedKeys()).toEqual(['orgB/snapshots/b2/files/y.dat']);
      });

      it('drops a candidate whose physical key is fenced by the pre-delete recheck', async () => {
        await fence({}, [], ['orgB/snapshots/b2/files/x.dat']);
        rootsAre([LEGACY, P], { b2: ['prefixed:orgB'] });
        pushRunLevel([destination]);
        pushIdentity({ retirements: [{ id: 'ret-b2', snapshotId: 'b2' }] }); // P
        pushIdentity(); // legacy
        bucket([
          { key: 'orgB/snapshots/b2/files/x.dat', lastModified: old() },
          { key: 'orgB/snapshots/b2/files/y.dat', lastModified: old() },
        ]);
        deletesSucceed();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
          await sweepUnreferencedBackupObjects();
          expect(deletedKeys()).toEqual(['orgB/snapshots/b2/files/y.dat']);
        } finally {
          warn.mockRestore();
        }
      });
    });

    it('keys the failed-delete skip set per root, leaving the legacy set name unchanged', async () => {
      rootsAre([LEGACY, P], { b2: ['prefixed:orgB'] });
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'ret-b2', snapshotId: 'b2' }] }); // P
      pushIdentity(); // legacy
      bucket([{ key: 'orgB/snapshots/b2/files/x.dat', lastModified: old() }]);
      deleteBackupObjectKeysMock.mockResolvedValue({
        deletedKeys: [], failedKeys: [{ key: 'orgB/snapshots/b2/files/x.dat', error: 'AccessDenied' }],
      });

      await sweepUnreferencedBackupObjects();

      const legacyName = `backup-gc:failed:${createHash('sha1').update(identityKeyFor(destination)).digest('hex')}`;
      const setNames = redisSmembersMock.mock.calls.map(([name]) => name as string);
      expect(setNames).toHaveLength(2);
      expect(setNames).toContain(legacyName);
      const prefixedName = setNames.find((name) => name !== legacyName);
      expect(prefixedName).toBeDefined();
      expect(redisSaddMock).toHaveBeenCalledWith(prefixedName, 'snapshots/b2/files/x.dat');
    });
  });

  // #6834 regression: the sweep used to materialise the identity's ENTIRE
  // `snapshots/` listing (one flat array + a grouped copy) and hold it for
  // the whole mark + sweep — on US prod that OOM-killed the API. This test
  // lists 10,000 old-but-live objects under 20 rooted snapshots across 20
  // pages, tracks every listing item handed to the job with a WeakRef, and
  // forces a full GC at two points to count how many the job still holds:
  //   1. at the start of the mark phase (first manifest fetch) — after the
  //      root pass, only per-snapshot summaries may remain (allowing one
  //      page of slack for a suspended frame still holding the last page);
  //   2. at the start of each per-snapshot re-list — items from EARLIER
  //      re-lists must already be collectable (one group of slack).
  // The pre-fix implementation keeps all 10,000 alive at point 1.
  it('does not retain the full bucket listing while marking and sweeping (#6834)', async () => {
    v8.setFlagsFromString('--expose-gc');
    const forceGc = vm.runInNewContext('gc') as () => void;

    const GROUPS = 20;
    const FILES_PER_GROUP = 500;
    const PAGE_SIZE = 500;
    const TOTAL_FILES = GROUPS * FILES_PER_GROUP;
    const old = new Date(Date.now() - 30 * DAY_MS); // past grace: every file is inspected, none deleted (all live)
    const snapshotIds = Array.from({ length: GROUPS }, (_, g) => `R${String(g).padStart(2, '0')}`);
    const fileKey = (id: string, f: number) => `snapshots/${id}/files/f${String(f).padStart(4, '0')}`;

    pushRunLevel([destination]);
    pushIdentity({ retained: snapshotIds.map((snapshotId) => ({ snapshotId })) });

    const rootRefs: WeakRef<object>[] = [];
    const relistRefs: { snapshotId: string; ref: WeakRef<object> }[] = [];
    const track = <T extends object>(item: T, refs: WeakRef<object>[]): T => {
      refs.push(new WeakRef(item));
      return item;
    };
    const countAlive = (refs: WeakRef<object>[]) => refs.reduce((n, r) => n + (r.deref() ? 1 : 0), 0);
    const settleAndGc = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      forceGc();
    };

    // Items are generated lazily, page by page, and never referenced by the
    // test itself — only by WeakRef — so whatever stays alive is held by
    // the code under test.
    function* rootPages(): Generator<ListingItem[]> {
      let page: ListingItem[] = [];
      for (const id of snapshotIds) {
        page.push({ key: `snapshots/${id}/manifest.json`, lastModified: old }); // manifests: summaries may keep these
        for (let f = 0; f < FILES_PER_GROUP; f++) {
          page.push(track({ key: fileKey(id, f), lastModified: old }, rootRefs));
          if (page.length >= PAGE_SIZE) { yield page; page = []; }
        }
      }
      if (page.length > 0) yield page;
    }

    // Pre-#6834 code path: the flat list API (rootListingMock records its
    // result, so the hook below clears that record before counting).
    rootListingMock.mockImplementation(async () => [...rootPages()].flat());

    let maxAliveFromEarlierRelists = 0;
    let relistCount = 0;
    iterateBackupObjectsMock.mockImplementation(async function* (input) {
      if (input.prefix === 'snapshots') {
        for (const page of rootPages()) yield page;
        return;
      }
      const snapshotId = input.prefix.slice('snapshots/'.length);
      relistCount++;
      await settleAndGc();
      const alive = relistRefs.filter((r) => r.snapshotId !== snapshotId && r.ref.deref()).length;
      maxAliveFromEarlierRelists = Math.max(maxAliveFromEarlierRelists, alive);
      const page: ListingItem[] = [{ key: `snapshots/${snapshotId}/manifest.json`, lastModified: old }];
      for (let f = 0; f < FILES_PER_GROUP; f++) {
        const item = { key: fileKey(snapshotId, f), lastModified: old };
        relistRefs.push({ snapshotId, ref: new WeakRef(item) });
        page.push(item);
      }
      yield page;
    });

    let aliveAtMark: number | null = null;
    fetchBackupObjectTextMock.mockImplementation(async ({ key }) => {
      if (aliveAtMark === null) {
        rootListingMock.mockClear(); // drop the mock's own record of the returned array
        await settleAndGc();
        aliveAtMark = countAlive(rootRefs);
      }
      const match = /^snapshots\/([^/]+)\/manifest\.json$/.exec(key);
      if (!match) throw notFoundError(); // system-state manifest: routine absence
      const id = match[1]!;
      // One extra entry per manifest (f = FILES_PER_GROUP) that is never
      // listed: the live set then differs from the listing, so #6843 gap 4's
      // "every listed key is provably live" skip cannot fire and every group
      // still takes the re-list path this test measures. Nothing is deleted.
      return manifestJson(Array.from({ length: FILES_PER_GROUP + 1 }, (_, f) => ({ backupPath: fileKey(id, f) })));
    });

    const result = await sweepUnreferencedBackupObjects();

    expect(rootRefs.length).toBe(TOTAL_FILES); // the listing really was produced
    expect(aliveAtMark).not.toBeNull();
    expect(aliveAtMark!).toBeLessThanOrEqual(PAGE_SIZE);
    expect(relistCount).toBe(GROUPS);
    expect(maxAliveFromEarlierRelists).toBeLessThanOrEqual(FILES_PER_GROUP);
    expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    expect(result.skippedIdentities).toBe(0);
    expect(result.blockedIdentities).toBe(0);
  });

  describe('two-pass streamed listing (#6834): per-group re-list consistency and failure', () => {
    // Root pass and per-group re-lists answered from two different
    // "bucket states", to simulate objects changing between the passes.
    function listingsDiffer(root: ListingItem[], relist: ListingItem[]) {
      iterateBackupObjectsMock.mockImplementation(async function* (input) {
        if (input.prefix === 'snapshots') {
          if (root.length > 0) yield root;
          return;
        }
        const items = relist.filter((i) => i.key.startsWith(`${input.prefix}/`));
        if (items.length > 0) yield items;
      });
    }

    it('skips a manifest-less prefix whose manifest was published between the passes', async () => {
      pushRunLevel([destination]);
      pushIdentity();
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      const part = { key: 'snapshots/PART/files/a.dat', lastModified: old };
      listingsDiffer([part], [part, { key: 'snapshots/PART/manifest.json', lastModified: new Date() }]);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(result.deleted).toBe(0);
        expect(warn.mock.calls.some(([msg]) => String(msg).includes('PART gained a manifest'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    });

    it('skips a manifest-less prefix that gained a fresh object between the passes (a resumed partial upload)', async () => {
      pushRunLevel([destination]);
      pushIdentity();
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      const part = { key: 'snapshots/PART/files/a.dat', lastModified: old };
      listingsDiffer([part], [part, { key: 'snapshots/PART/files/b.dat', lastModified: new Date() }]);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(result.deleted).toBe(0);
      } finally {
        warn.mockRestore();
      }
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    });

    it('skips a retired prefix whose manifest was rewritten between the passes, and does not confirm swept_at', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-rw', snapshotId: 'RW' }] });
      const old = new Date(Date.now() - 30 * DAY_MS);
      const file = { key: 'snapshots/RW/files/x.dat', lastModified: old };
      listingsDiffer(
        [{ key: 'snapshots/RW/manifest.json', lastModified: old }, file],
        [{ key: 'snapshots/RW/manifest.json', lastModified: new Date() }, file],
      );

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let result;
      try {
        result = await sweepUnreferencedBackupObjects();
      } finally {
        warn.mockRestore();
      }
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.retiredSwept).toBe(0);
    });

    it('ignores a re-listed key outside the group being swept, even if the provider returns it', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-x', snapshotId: 'X' }] });
      const old = new Date(Date.now() - 30 * DAY_MS);
      const xFile = { key: 'snapshots/X/files/a.dat', lastModified: old };
      const foreign = { key: 'snapshots/Y/files/b.dat', lastModified: old };
      rootListingMock.mockResolvedValueOnce([xFile]);
      // A provider that ignores Prefix on the per-group re-list.
      iterateBackupObjectsMock.mockImplementation(async function* (input) {
        if (input.prefix === 'snapshots') yield (await rootListingMock(input)) as ListingItem[];
        else yield [xFile, foreign, { key: 'snapshots/Xtra/files/c.dat', lastModified: old }];
      });
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: [xFile.key], failedKeys: [] });

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      expect((deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] }).keys).toEqual([xFile.key]);
      expect(result.deleted).toBe(1);
    });

    it('a failed per-group re-list stops the sweep there, keeps earlier deletions and cap usage, and reports the identity as failed', async () => {
      pushRunLevel([destination]);
      pushIdentity({
        retirements: [
          { id: 'retirement-a', snapshotId: 'A1' },
          { id: 'retirement-b', snapshotId: 'B2' },
          { id: 'retirement-c', snapshotId: 'C3' },
        ],
      });
      const old = new Date(Date.now() - 30 * DAY_MS);
      const root = [
        { key: 'snapshots/A1/files/a.dat', lastModified: old },
        { key: 'snapshots/B2/files/b.dat', lastModified: old },
        { key: 'snapshots/C3/files/c.dat', lastModified: old },
      ];
      const relistPrefixes: string[] = [];
      iterateBackupObjectsMock.mockImplementation(async function* (input) {
        if (input.prefix === 'snapshots') {
          yield root;
          return;
        }
        relistPrefixes.push(input.prefix);
        if (input.prefix === 'snapshots/B2') throw new Error('SlowDown');
        yield root.filter((i) => i.key.startsWith(`${input.prefix}/`));
      });
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/A1/files/a.dat'], failedKeys: [] });

      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      let result;
      try {
        result = await sweepUnreferencedBackupObjects();
      } finally {
        error.mockRestore();
      }

      expect(relistPrefixes).toEqual(['snapshots/A1', 'snapshots/B2']); // C3 never touched
      expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      expect(result.deleted).toBe(1);
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
      expect(captureExceptionMock).toHaveBeenCalledWith(expect.objectContaining({ name: 'BackupGcGroupRelistError' }));
    });

    it.each([
      { cap: 1, pending: 1 },
      { cap: 2, pending: 0 },
    ])('reports only cleanup left after a cap of $cap', async ({ cap, pending }) => {
      process.env.BACKUP_GC_MAX_DELETES_PER_RUN = String(cap);
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-cap', snapshotId: 'CAP' }] });
      rootListingMock.mockResolvedValueOnce(['file', 'manifest.json'].map(name => ({
        key: 'snapshots/CAP/' + name, lastModified: new Date(Date.UTC(2026, 0, 1)),
      })));
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));
      const log = vi.spyOn(console, 'log');
      try {
        expect((await sweepUnreferencedBackupObjects()).deleted).toBe(cap);
        const summary = log.mock.calls.find(([line]) => String(line).includes('Run complete'))?.[0];
        expect(summary).toContain('Deletion cap reached');
        if (pending) expect(summary).toMatch(/1 object remains.*next run/);
        else expect(summary).not.toContain('next run');
      } finally {
        log.mockRestore();
      }
    });

    it('selects exactly the oldest `cap` candidates (ties in listing order) when a group has far more than 2x cap', async () => {
      process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '3';
      pushRunLevel([destination]);
      const log = vi.spyOn(console, 'log');
      pushIdentity({ retirements: [{ id: 'retirement-big', snapshotId: 'BIG' }] });
      const ageDays = [12, 40, 25, 40, 33, 18, 40, 29, 21, 15, 38, 40, 11, 27];
      const items = ageDays.map((d, i) => ({
        key: `snapshots/BIG/files/f${String(i).padStart(2, '0')}`,
        lastModified: new Date(Date.UTC(2026, 0, 1) - d * DAY_MS),
      }));
      rootListingMock.mockResolvedValueOnce([{ key: 'snapshots/BIG/manifest.json', lastModified: new Date(Date.UTC(2026, 0, 1)) }, ...items]);
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const result = await sweepUnreferencedBackupObjects();

      // Four entries share the oldest age (40 days): f01, f03, f06, f11 — the
      // first three in listing order win, as the old stable sort did.
      expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      expect((deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] }).keys)
        .toEqual(['snapshots/BIG/files/f01', 'snapshots/BIG/files/f03', 'snapshots/BIG/files/f06']);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/Run complete.*cap reached.*12 objects remain.*next run.*BACKUP_GC_MAX_DELETES_PER_RUN.*BACKUP_SNAPSHOT_CLEANUP_CRON/));
      log.mockRestore();
      expect(result.deleted).toBe(3); // manifest NOT deleted — 11 non-manifest keys remain
    });

    // #6843 review: the ORDINARY per-run cap truncating a group's candidates
    // (this test's cap=3 far below its 14 candidates) is pre-existing,
    // expected behavior — never worth a warning. Only the NEW hard per-group
    // buffer cap (BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP, see the dedicated
    // test below) gets one, since that one is otherwise invisible to an
    // operator watching GC logs.
    it('does not warn about the candidate buffer cap when the ordinary per-run cap is what truncated the group', async () => {
      process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '3';
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-big2', snapshotId: 'BIG2' }] });
      const items = Array.from({ length: 14 }, (_, i) => ({
        key: `snapshots/BIG2/files/f${String(i).padStart(2, '0')}`,
        lastModified: new Date(Date.UTC(2026, 0, 1) - (i + 1) * DAY_MS),
      }));
      rootListingMock.mockResolvedValueOnce([{ key: 'snapshots/BIG2/manifest.json', lastModified: new Date(Date.UTC(2026, 0, 1)) }, ...items]);
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await sweepUnreferencedBackupObjects();
      } finally {
        warn.mockRestore();
      }

      expect(warn.mock.calls.some(([msg]) => String(msg).includes('candidate buffer capped'))).toBe(false);
    });

    // #6843 gap 5: BACKUP_GC_MAX_DELETES_PER_RUN=0 ("unlimited") used to pass
    // Number.MAX_SAFE_INTEGER straight into OldestFirstCandidates as the
    // group's buffer cap, so a single snapshot's re-list buffered EVERY
    // non-live candidate before deleting any of them — unbounded memory for
    // one group, the same OOM class #6834 removed from the root listing.
    it('bounds one group\'s candidate buffer even when the per-run delete cap is unlimited (0)', async () => {
      process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '0';
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-huge', snapshotId: 'HUGE' }] });
      const TOTAL = BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP + 50;
      const items = Array.from({ length: TOTAL }, (_, i) => ({
        key: `snapshots/HUGE/files/f${String(i).padStart(7, '0')}`,
        lastModified: new Date(Date.UTC(2026, 0, 1) - (i + 1) * 1000),
      }));
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/HUGE/manifest.json', lastModified: new Date(Date.UTC(2026, 0, 1)) },
        ...items,
      ]);
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let result;
      let warnings: string[];
      try {
        result = await sweepUnreferencedBackupObjects();
        warnings = warn.mock.calls.map(([msg]) => String(msg));
      } finally {
        warn.mockRestore();
      }

      // Bounded to the hard per-group cap this run, not all TOTAL candidates —
      // the rest are picked up by a later run (the sweep is resumable by
      // construction either way).
      expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      const deletedKeys = (deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] }).keys;
      expect(deletedKeys.length).toBe(BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP);
      expect(result.deleted).toBe(BACKUP_GC_MAX_CANDIDATE_BUFFER_PER_GROUP);
      // #6843 review: this truncation is otherwise invisible to an operator —
      // it must be logged, naming the deferred count, so a group whose junk
      // grows faster than the cap doesn't silently plateau with no signal.
      expect(warnings.some((m) => m.includes('candidate buffer capped') && m.includes('snapshot HUGE') && m.includes('50 object'))).toBe(true);
    });
  });

  // #6840 review: a "bare" key sitting directly under the root with no path
  // after the id (`snapshots/X`) groups under X in the root pass exactly as
  // it did pre-#6834, but a `snapshots/X/`-scoped re-list can never return
  // it. It must still count as a member of X for every per-group rule.
  describe('bare keys directly under the snapshot root (#6840 review)', () => {
    it('a skip-set bare key blocks manifest deletion of its unrooted snapshot, exactly as before', async () => {
      redisSmembersMock.mockResolvedValueOnce(['snapshots/X']);
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-x', snapshotId: 'X' }] });
      const old = new Date(Date.now() - 30 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/X', lastModified: old },
        { key: 'snapshots/X/manifest.json', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.retiredSwept).toBe(0);
    });

    it('a bare key counts as a non-manifest member: it is deleted in phase 1, before the manifest', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-x', snapshotId: 'X' }] });
      const old = new Date(Date.now() - 30 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/X', lastModified: old },
        { key: 'snapshots/X/manifest.json', lastModified: old },
      ]);
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const result = await sweepUnreferencedBackupObjects();

      const calls = deleteBackupObjectKeysMock.mock.calls.map((c) => (c[0] as { keys: string[] }).keys);
      expect(calls).toEqual([['snapshots/X'], ['snapshots/X/manifest.json']]);
      expect(result.deleted).toBe(2);
    });

    it('s3: an aged bare-only manifest-less group is reclaimed without a re-list and without a spurious warning', async () => {
      pushRunLevel([destination]);
      pushIdentity();
      rootListingMock.mockResolvedValueOnce([{ key: 'snapshots/README', lastModified: JUST_PAST_MANIFESTLESS_THRESHOLD() }]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/README'], failedKeys: [] });

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let result;
      let warnings: string[];
      try {
        result = await sweepUnreferencedBackupObjects();
        warnings = warn.mock.calls.map(([msg]) => String(msg));
      } finally {
        warn.mockRestore();
      }

      expect((deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] }).keys).toEqual(['snapshots/README']);
      expect(result.deleted).toBe(1);
      expect(iterateBackupObjectsMock.mock.calls.map((c) => c[0].prefix)).toEqual(['snapshots']);
      expect(warnings.some((m) => m.includes('between listing passes'))).toBe(false);
    });

    it('s3: a retired bare-only remnant is reclaimed, then confirmed swept once a later root listing no longer shows it', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-rb', snapshotId: 'RB' }] });
      rootListingMock.mockResolvedValueOnce([{ key: 'snapshots/RB', lastModified: new Date() }]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/RB'], failedKeys: [] });
      const first = await sweepUnreferencedBackupObjects();
      expect(first.deleted).toBe(1);
      expect(first.retiredSwept).toBe(0);

      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-rb', snapshotId: 'RB' }] });
      rootListingMock.mockResolvedValueOnce([]);
      const second = await sweepUnreferencedBackupObjects();
      expect(second.retiredSwept).toBe(1);
    });

    it('local: a bare FILE under snapshots/ is reclaimed like before and never stalls later groups (no ENOTDIR re-list)', async () => {
      const actualStorage = await vi.importActual<typeof import('../services/backupSnapshotStorage')>('../services/backupSnapshotStorage');
      iterateBackupObjectsMock.mockImplementation(actualStorage.iterateBackupObjectsUnderPrefix);
      const operatorRoot = await mkdtemp(join(tmpdir(), 'breeze-gc-bare-'));
      const realDir = join(operatorRoot, 'org-local', 'cfg-bare');
      vi.stubEnv('BACKUP_LOCAL_ROOT', operatorRoot);
      await mkdir(join(realDir, 'snapshots', 'zpart', 'files'), { recursive: true });
      const bareFile = join(realDir, 'snapshots', 'README');
      const partFile = join(realDir, 'snapshots', 'zpart', 'files', 'a.dat');
      await writeFile(bareFile, 'x');
      await writeFile(partFile, 'x');
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      await utimes(bareFile, old, old);
      await utimes(partFile, old, old);

      pushRunLevel([{ id: 'cfg-bare', orgId: 'org-local', provider: 'local', providerConfig: { path: realDir } }]);
      pushIdentity();
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      let result;
      try {
        result = await sweepUnreferencedBackupObjects();
      } finally {
        error.mockRestore();
        vi.unstubAllEnvs();
      }

      const deletedKeys = deleteBackupObjectKeysMock.mock.calls.flatMap((c) => (c[0] as { keys: string[] }).keys).sort();
      expect(deletedKeys).toEqual(['snapshots/README', 'snapshots/zpart/files/a.dat']);
      expect(result.blockedIdentities).toBe(0);
      expect(result.skippedIdentities).toBe(0);
    });
  });

  // #6840 review: mutations of the two-pass logic that survived the suite.
  describe('two-pass sweep: manifest drift, cap carry-over, paging (#6840 review)', () => {
    const old = () => new Date(Date.now() - 30 * DAY_MS);

    // Serves the root pass from `root` and each re-list from `relist`,
    // optionally in several pages, optionally failing after some pages.
    function serve(root: ListingItem[][], relist: Record<string, { pages: ListingItem[][]; failAfter?: number }>) {
      iterateBackupObjectsMock.mockImplementation(async function* (input) {
        if (input.prefix === 'snapshots') {
          for (const page of root) yield page;
          return;
        }
        const spec = relist[input.prefix] ?? { pages: [] };
        for (let i = 0; i < spec.pages.length; i++) {
          if (spec.failAfter !== undefined && i >= spec.failAfter) throw new Error('SlowDown');
          yield spec.pages[i]!;
        }
        if (spec.failAfter !== undefined && spec.failAfter >= spec.pages.length) throw new Error('SlowDown');
      });
    }

    async function runQuietly() {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        return { result, warnings: warn.mock.calls.map(([m]) => String(m)) };
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    }

    it('rooted: skips a snapshot whose manifest was rewritten between the passes (no delete of its old loose object)', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }] });
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      const loose = { key: 'snapshots/R/files/loose.dat', lastModified: old() };
      serve(
        [[{ key: 'snapshots/R/manifest.json', lastModified: old() }, loose]],
        { 'snapshots/R': { pages: [[{ key: 'snapshots/R/manifest.json', lastModified: new Date() }, loose]] } },
      );

      const { result, warnings } = await runQuietly();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(warnings.some((m) => m.includes('snapshot R manifest changed'))).toBe(true);
    });

    it('rooted: skips a snapshot whose manifest disappeared between the passes', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }] });
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      const loose = { key: 'snapshots/R/files/loose.dat', lastModified: old() };
      serve(
        [[{ key: 'snapshots/R/manifest.json', lastModified: old() }, loose]],
        { 'snapshots/R': { pages: [[loose]] } },
      );

      const { result } = await runQuietly();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('unrooted: skips a retired snapshot whose manifest disappeared between the passes', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-gone', snapshotId: 'GONE' }] });
      const file = { key: 'snapshots/GONE/files/x.dat', lastModified: old() };
      serve(
        [[{ key: 'snapshots/GONE/manifest.json', lastModified: old() }, file]],
        { 'snapshots/GONE': { pages: [[file]] } },
      );

      const { result } = await runQuietly();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('carries the remaining cap from one group to the next', async () => {
      process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '3';
      pushRunLevel([destination]);
      pushIdentity({
        retirements: [
          { id: 'retirement-a', snapshotId: 'A' },
          { id: 'retirement-b', snapshotId: 'B' },
        ],
      });
      const a = [0, 1].map((i) => ({ key: `snapshots/A/files/${i}`, lastModified: old() }));
      const b = [0, 1, 2, 3, 4].map((i) => ({ key: `snapshots/B/files/${i}`, lastModified: old() }));
      serve([[...a, ...b]], { 'snapshots/A': { pages: [a] }, 'snapshots/B': { pages: [b] } });
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const { result } = await runQuietly();

      const calls = deleteBackupObjectKeysMock.mock.calls.map((c) => (c[0] as { keys: string[] }).keys);
      expect(calls).toEqual([['snapshots/A/files/0', 'snapshots/A/files/1'], ['snapshots/B/files/0']]);
      expect(result.deleted).toBe(3);
    });

    it('a re-list that fails after its first page deletes nothing from that group and blocks the identity', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-x', snapshotId: 'X' }] });
      const manifest = { key: 'snapshots/X/manifest.json', lastModified: old() };
      const f1 = { key: 'snapshots/X/files/1', lastModified: old() };
      serve([[manifest, f1]], { 'snapshots/X': { pages: [[manifest, f1]], failAfter: 1 } });

      const { result } = await runQuietly();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.blockedIdentities).toBe(1);
      expect(result.skippedIdentities).toBe(1);
    });

    it('a multi-page re-list deletes every data object before the manifest', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-x', snapshotId: 'X' }] });
      const manifest = { key: 'snapshots/X/manifest.json', lastModified: old() };
      const [f1, f2, f3] = [1, 2, 3].map((i) => ({ key: `snapshots/X/files/${i}`, lastModified: old() }));
      serve([[manifest, f1!, f2!, f3!]], { 'snapshots/X': { pages: [[manifest, f1!], [f2!, f3!]] } });
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const { result } = await runQuietly();

      const calls = deleteBackupObjectKeysMock.mock.calls.map((c) => (c[0] as { keys: string[] }).keys);
      expect(calls).toEqual([[f1!.key, f2!.key, f3!.key], [manifest.key]]);
      expect(result.deleted).toBe(4);
    });

    it('a multi-page re-list keeps the manifest when a data object on a later page fails to delete', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-x', snapshotId: 'X' }] });
      const manifest = { key: 'snapshots/X/manifest.json', lastModified: old() };
      const [f1, f2, f3] = [1, 2, 3].map((i) => ({ key: `snapshots/X/files/${i}`, lastModified: old() }));
      serve([[manifest, f1!, f2!, f3!]], { 'snapshots/X': { pages: [[manifest, f1!], [f2!, f3!]] } });
      deleteBackupObjectKeysMock.mockResolvedValueOnce({
        deletedKeys: [f1!.key, f3!.key],
        failedKeys: [{ key: f2!.key, error: 'AccessDenied' }],
      });

      const { result } = await runQuietly();

      expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      expect(result.deleted).toBe(2);
    });

    it('merges one snapshot whose keys (manifest included) are split across root pages', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-x', snapshotId: 'X' }] });
      const manifest = { key: 'snapshots/X/manifest.json', lastModified: old() };
      const f1 = { key: 'snapshots/X/files/1', lastModified: old() };
      const f2 = { key: 'snapshots/X/files/2', lastModified: old() };
      const other = { key: 'snapshots/Y/files/young', lastModified: new Date() };
      serve([[f1], [other, manifest], [f2]], { 'snapshots/X': { pages: [[manifest, f1, f2]] } });
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const { result } = await runQuietly();

      const calls = deleteBackupObjectKeysMock.mock.calls.map((c) => (c[0] as { keys: string[] }).keys);
      expect(calls).toEqual([[f1.key, f2.key], [manifest.key]]);
      expect(result.deleted).toBe(3);
      expect(iterateBackupObjectsMock.mock.calls.map((c) => c[0].prefix)).toEqual(['snapshots', 'snapshots/X']);
    });
  });

  it('keeps an object referenced by a retained snapshot even though it lives under an older, deleted snapshot prefix', async () => {
    pushRunLevel([destination]);
    pushIdentity({ retained: [{ snapshotId: 'B' }] });

    fetchBackupObjectTextMock.mockResolvedValueOnce(
      manifestJson([{ backupPath: 'snapshots/A/files/foo.dat' }]),
    );

    const old = new Date(Date.now() - 10 * DAY_MS);
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/B/manifest.json', lastModified: old },
      { key: 'snapshots/A/files/foo.dat', lastModified: old }, // referenced — must survive
      { key: 'snapshots/A/files/orphan.dat', lastModified: old }, // unreferenced + old — deleted
    ]);

    deleteBackupObjectKeysMock.mockResolvedValueOnce({
      deletedKeys: ['snapshots/A/files/orphan.dat'],
      failedKeys: [],
    });

    const result = await sweepUnreferencedBackupObjects();

    expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
    const deletedArg = deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] };
    expect(deletedArg.keys).toEqual(['snapshots/A/files/orphan.dat']);
    expect(deletedArg.keys).not.toContain('snapshots/A/files/foo.dat');
    expect(deletedArg.keys).not.toContain('snapshots/B/manifest.json');
    expect(result.deleted).toBe(1);
    expect(result.skippedIdentities).toBe(0);
    expect(result.blockedIdentities).toBe(0);
  });

  // #13226 (W05a Task 3): a Hyper-V checkpoint backup uploads every disk of
  // the chain, bases included, and lists each in manifest `files[]`; no
  // attachment names a base disk. GC must mark every `files[].backupPath`
  // live, ancestors included, or it sweeps the base of a differencing chain.
  // The expected keys are literals, not derived from the fixture, so a
  // manifest that drops an entry is caught rather than mirrored.
  describe('hyperv_checkpoint manifest (#13226)', () => {
    const CHECKPOINT_SNAPSHOT_ID = 'hyperv-app01-1764867000-a1b2c3d4';
    const EXPECTED_CHECKPOINT_KEYS = [
      'snapshots/hyperv-app01-1764867000-a1b2c3d4/files/Virtual Hard Disks/APP01.vhdx',
      'snapshots/hyperv-app01-1764867000-a1b2c3d4/files/Virtual Hard Disks/APP01_6E1D2C3B-4A59-4F68-9C7B-8D0E1F2A3B4C.avhdx',
      'snapshots/hyperv-app01-1764867000-a1b2c3d4/files/Virtual Hard Disks/data.vhdx',
      'snapshots/hyperv-app01-1764867000-a1b2c3d4/files/Virtual Hard Disks/data~3.vhdx',
      'snapshots/hyperv-app01-1764867000-a1b2c3d4/files/Virtual Machines/3F2504E0-4F89-41D3-9A0C-0305E82C3301.vmcx',
      'snapshots/hyperv-app01-1764867000-a1b2c3d4/files/Virtual Machines/3F2504E0-4F89-41D3-9A0C-0305E82C3301.vmgs',
      'snapshots/hyperv-app01-1764867000-a1b2c3d4/files/Virtual Machines/3F2504E0-4F89-41D3-9A0C-0305E82C3301.VMRS',
    ];
    const CHECKPOINT_MANIFEST_KEY = 'snapshots/hyperv-app01-1764867000-a1b2c3d4/manifest.json';
    const UNLISTED_KEY = 'snapshots/hyperv-app01-1764867000-a1b2c3d4/files/Virtual Hard Disks/stale-upload.vhdx';
    const checkpointFixtureText = readFileSync(
      new URL('../../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json', import.meta.url),
      'utf8',
    );

    it('marks every disk of a hyperv_checkpoint manifest live', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: CHECKPOINT_SNAPSHOT_ID }] });

      const served = checkpointFixtureText;
      fetchBackupObjectTextMock.mockImplementation(async ({ key }) => {
        if (key === CHECKPOINT_MANIFEST_KEY) return served;
        throw notFoundError();
      });

      const old = new Date(Date.now() - 72 * 60 * 60 * 1000); // past the 48h grace
      rootListingMock.mockResolvedValueOnce([
        { key: CHECKPOINT_MANIFEST_KEY, lastModified: old },
        ...EXPECTED_CHECKPOINT_KEYS.map((key) => ({ key, lastModified: old })),
        { key: UNLISTED_KEY, lastModified: old },
      ]);
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({
        deletedKeys: keys,
        failedKeys: [],
      }));

      const result = await sweepUnreferencedBackupObjects();

      const deleted = deleteBackupObjectKeysMock.mock.calls.flatMap((call) => (call[0] as { keys: string[] }).keys);
      for (const key of EXPECTED_CHECKPOINT_KEYS) expect(deleted).not.toContain(key);
      expect(deleted).not.toContain(CHECKPOINT_MANIFEST_KEY);
      expect(deleted).toEqual([UNLISTED_KEY]);
      expect(result.deleted).toBe(1);
      expect(result.skippedIdentities).toBe(0);
      expect(result.blockedIdentities).toBe(0);
    });
  });

  it('marks snapshots/<id>/layout.json live without fetching it, so the sweep never deletes a retained layout manifest', async () => {
    pushRunLevel([destination]);
    pushIdentity({ retained: [{ snapshotId: 'A' }] });

    fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

    // ORPHAN here has NO manifest.json at all (only a layout.json) — a
    // manifest-less prefix, past the (default 9-day) manifest-less-prefix
    // window, so it is reclaimed via that pre-existing rule regardless of
    // this wave's retired/orphan-window logic (which only applies to
    // manifest-BEARING prefixes).
    const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/A/manifest.json', lastModified: old },
      { key: 'snapshots/A/layout.json', lastModified: old },
      { key: 'snapshots/ORPHAN/layout.json', lastModified: old },
    ]);

    deleteBackupObjectKeysMock.mockResolvedValueOnce({
      deletedKeys: ['snapshots/ORPHAN/layout.json'],
      failedKeys: [],
    });

    const result = await sweepUnreferencedBackupObjects();

    // markLiveBackupObjects marks layout.json live unconditionally (no
    // round-trip fetch of it) — only the ordinary manifest and the
    // system-state manifest are ever fetched per snapshot.
    for (const call of fetchBackupObjectTextMock.mock.calls) {
      expect((call[0] as { key: string }).key).not.toBe('snapshots/A/layout.json');
    }
    expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
    const deletedArg = deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] };
    expect(deletedArg.keys).toEqual(['snapshots/ORPHAN/layout.json']);
    expect(deletedArg.keys).not.toContain('snapshots/A/layout.json');
    expect(result.deleted).toBe(1);
    expect(result.skippedIdentities).toBe(0);
    expect(result.blockedIdentities).toBe(0);
  });

  // D18 W02 addition (rooted-and-orphan protection, per #5523 follow-up):
  // layout.json must get the SAME unconditional-live treatment as
  // manifest.json in every root-set case this wave adds, not just the
  // pre-existing "retained row" case above — a rooted NULL-identity
  // self-heal root, a young (unaged) orphan manifest, and every listed
  // manifest under the deferred-identity algorithm.
  it('protects layout.json for a young orphan manifest (no row) and marks it live under the deferred (legacy-helper) algorithm too', async () => {
    // Part 1: young orphan — no DB row, no retirement, well within the
    // orphan window — its layout.json must survive alongside its manifest.
    pushRunLevel([destination]);
    pushIdentity();

    fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
    const recent = new Date(Date.now() - 1 * DAY_MS);
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/YOUNGORPHAN/manifest.json', lastModified: recent },
      { key: 'snapshots/YOUNGORPHAN/layout.json', lastModified: recent },
    ]);

    const result1 = await sweepUnreferencedBackupObjects();
    expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    expect(result1.deleted).toBe(0);

    // Part 2: deferred (legacy helper) — every listed manifest is a root
    // under today's algorithm, and layout.json must stay protected there
    // too, even though the snapshot is old enough it would otherwise be an
    // orphan-window candidate.
    pushRunLevel([destination]);
    pushIdentity({ capability: [{ deviceId: 'device-legacy', backupVersion: '0.109.0' }] });

    fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
    const old = new Date(Date.now() - 30 * DAY_MS);
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/DEFERREDOLD/manifest.json', lastModified: old },
      { key: 'snapshots/DEFERREDOLD/layout.json', lastModified: old },
    ]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result2 = await sweepUnreferencedBackupObjects();
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result2.deleted).toBe(0);
      expect(result2.deferredIdentities).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  // A retired (or old-orphan) prefix's layout.json is NOT special-cased —
  // it sweeps in the non-manifest phase exactly like any other non-manifest
  // key, subject to the same cap/skip-set rules, with manifest.json only
  // removed last/once nothing else remains.
  it('sweeps layout.json for a RETIRED snapshot in the non-manifest phase, alongside its other objects', async () => {
    pushRunLevel([destination]);
    pushIdentity({ retirements: [{ id: 'retirement-layout', snapshotId: 'RETIREDLAYOUT' }] });

    const t = new Date(Date.now() - 1000);
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/RETIREDLAYOUT/manifest.json', lastModified: t },
      { key: 'snapshots/RETIREDLAYOUT/layout.json', lastModified: t },
      { key: 'snapshots/RETIREDLAYOUT/files/x.dat', lastModified: t },
    ]);
    deleteBackupObjectKeysMock.mockResolvedValueOnce({
      deletedKeys: ['snapshots/RETIREDLAYOUT/layout.json', 'snapshots/RETIREDLAYOUT/files/x.dat'],
      failedKeys: [],
    });
    deleteBackupObjectKeysMock.mockResolvedValueOnce({
      deletedKeys: ['snapshots/RETIREDLAYOUT/manifest.json'],
      failedKeys: [],
    });

    const result = await sweepUnreferencedBackupObjects();

    expect(result.deleted).toBe(3);
    const firstCallKeys = (deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] }).keys;
    expect(firstCallKeys).toEqual(expect.arrayContaining(['snapshots/RETIREDLAYOUT/layout.json', 'snapshots/RETIREDLAYOUT/files/x.dat']));
    // Manifest deleted only in the SECOND (last) call, once nothing else remained.
    const secondCallKeys = (deleteBackupObjectKeysMock.mock.calls[1]![0] as { keys: string[] }).keys;
    expect(secondCallKeys).toEqual(['snapshots/RETIREDLAYOUT/manifest.json']);
  });

  it('keeps a loose unreferenced object under a manifest-bearing prefix that is still inside the 48h grace window', async () => {
    pushRunLevel([destination]);
    pushIdentity({ retained: [{ snapshotId: 'B' }] });

    fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

    const withinGrace = new Date(Date.now() - 1 * 60 * 60 * 1000); // 1h old, grace is 48h
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/B/manifest.json', lastModified: withinGrace },
      { key: 'snapshots/B/files/pending.dat', lastModified: withinGrace },
    ]);

    const result = await sweepUnreferencedBackupObjects();

    expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
  });

  it('never deletes an object with no last-modified data, even if otherwise unreferenced (fail-closed per-object)', async () => {
    pushRunLevel([destination]);
    pushIdentity({ retained: [{ snapshotId: 'B' }] });

    fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/B/manifest.json', lastModified: new Date(Date.now() - 10 * DAY_MS) },
      { key: 'snapshots/B/files/unknown-age.dat', lastModified: null },
    ]);

    const result = await sweepUnreferencedBackupObjects();

    expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
  });

  // #6843 gap 4: a rooted snapshot older than the grace window used to be
  // re-listed on EVERY run, even when every object under it is live. The
  // re-list is now skipped only when the root pass + mark phase PROVE the
  // group holds no non-live key at all (listed key set == live key set for
  // that group). Anything short of proof falls back to the re-list, so the
  // skip can only ever mean "delete nothing", never "delete something else".
  describe.each(['exact', 'hashed'])('rooted re-list skip when every listed key is provably live (#6843 gap 4) %s', mode => {
    beforeEach(() => { vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', mode); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it.runIf(mode === 'hashed')('re-lists when two live hashes collide and the counts differ', async () => {
      const live = await import('./backupGcLiveSet');
      const hash = vi.spyOn(live, 'createGcRunHasher').mockReturnValue(() => 1n);
      try {
        pushRunLevel([destination]);
        pushIdentity({ retained: [{ snapshotId: 'R' }] });
        const keys = ['snapshots/R/files/a', 'snapshots/R/files/b'];
        manifestsByKey({ 'snapshots/R/manifest.json': manifestJson(keys.map(backupPath => ({ backupPath }))) });
        rootListingMock.mockResolvedValueOnce([...keys, 'snapshots/R/manifest.json'].map(key => ({ key, lastModified: old() })));
        const result = await sweepUnreferencedBackupObjects();
        expect(relistPrefixes()).toEqual(['snapshots/R']);
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(result.blockedIdentities).toBe(0);
        expect(hash).toHaveBeenCalledOnce();
      } finally {
        hash.mockRestore();
      }
    });
    const old = () => new Date(Date.now() - 30 * DAY_MS);

    function relistPrefixes(): string[] {
      return iterateBackupObjectsMock.mock.calls
        .map((c) => (c[0] as { prefix: string }).prefix)
        .filter((p) => p !== 'snapshots');
    }

    function manifestsByKey(byKey: Record<string, string>) {
      fetchBackupObjectTextMock.mockImplementation(async (input: { key: string }) => {
        const body = byKey[input.key];
        if (body !== undefined) return body;
        if (input.key.endsWith('/system-state/manifest.json')) throw notFoundError();
        throw new Error(`unexpected manifest fetch: ${input.key}`);
      });
    }

    function deleteAll() {
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));
    }

    function deletedKeys(): string[] {
      return deleteBackupObjectKeysMock.mock.calls.flatMap((c) => (c[0] as { keys: string[] }).keys);
    }

    it('skips the re-list for an aged rooted snapshot whose every listed key is live (layout.json absent)', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }] });
      manifestsByKey({ 'snapshots/R/manifest.json': manifestJson([{ backupPath: 'snapshots/R/files/a' }, { backupPath: 'snapshots/R/files/b' }]) });
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/R/files/a', lastModified: old() },
        { key: 'snapshots/R/files/b', lastModified: old() },
        { key: 'snapshots/R/manifest.json', lastModified: old() },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(relistPrefixes()).toEqual([]);
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('skips the re-list when layout.json, system-state manifest and artifacts are all present and live', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }] });
      manifestsByKey({
        'snapshots/R/manifest.json': manifestJson([{ backupPath: 'snapshots/R/files/a' }]),
        'snapshots/R/system-state/manifest.json': JSON.stringify({ artifacts: [{ path: 'registry/SYSTEM' }] }),
      });
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/R/files/a', lastModified: old() },
        { key: 'snapshots/R/layout.json', lastModified: old() },
        { key: 'snapshots/R/manifest.json', lastModified: old() },
        { key: 'snapshots/R/system-state/manifest.json', lastModified: old() },
        { key: 'snapshots/R/system-state/registry/SYSTEM', lastModified: old() },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(relistPrefixes()).toEqual([]);
      expect(result.deleted).toBe(0);
    });

    it('skips a group whose keys are live only because ANOTHER rooted manifest references them', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }, { snapshotId: 'S' }] });
      manifestsByKey({
        'snapshots/R/manifest.json': manifestJson([]),
        'snapshots/S/manifest.json': manifestJson([{ backupPath: 'snapshots/R/files/shared' }]),
      });
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/R/files/shared', lastModified: old() },
        { key: 'snapshots/R/manifest.json', lastModified: old() },
        { key: 'snapshots/S/manifest.json', lastModified: old() },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(relistPrefixes()).toEqual([]);
      expect(result.deleted).toBe(0);
    });

    it('still re-lists and deletes an aged non-live key, and never deletes a live one', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }] });
      manifestsByKey({ 'snapshots/R/manifest.json': manifestJson([{ backupPath: 'snapshots/R/files/a' }]) });
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/R/files/a', lastModified: old() },
        { key: 'snapshots/R/files/junk', lastModified: old() },
        { key: 'snapshots/R/layout.json', lastModified: old() },
        { key: 'snapshots/R/manifest.json', lastModified: old() },
      ]);
      deleteAll();

      const result = await sweepUnreferencedBackupObjects();

      expect(relistPrefixes()).toEqual(['snapshots/R']);
      expect(deletedKeys()).toEqual(['snapshots/R/files/junk']);
      expect(result.deleted).toBe(1);
    });

    it('same key COUNT but different keys (a missing live file + an extra junk key) still re-lists and deletes the junk', async () => {
      // live_R = {manifest.json, files/a, files/missing} (layout.json absent, so not counted)
      // listed = {manifest.json, files/a, files/junk}: equal counts, different sets.
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }] });
      manifestsByKey({
        'snapshots/R/manifest.json': manifestJson([{ backupPath: 'snapshots/R/files/a' }, { backupPath: 'snapshots/R/files/missing' }]),
      });
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/R/files/a', lastModified: old() },
        { key: 'snapshots/R/files/junk', lastModified: old() },
        { key: 'snapshots/R/manifest.json', lastModified: old() },
      ]);
      deleteAll();

      const result = await sweepUnreferencedBackupObjects();

      expect(relistPrefixes()).toEqual(['snapshots/R']);
      expect(deletedKeys()).toEqual(['snapshots/R/files/junk']);
      expect(result.deleted).toBe(1);
    });

    it('a manifest that references a file missing from storage falls back to the re-list (no proof, no skip) and deletes nothing', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }] });
      manifestsByKey({
        'snapshots/R/manifest.json': manifestJson([{ backupPath: 'snapshots/R/files/a' }, { backupPath: 'snapshots/R/files/missing' }]),
      });
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/R/files/a', lastModified: old() },
        { key: 'snapshots/R/manifest.json', lastModified: old() },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(relistPrefixes()).toEqual(['snapshots/R']);
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('an aged non-live BARE key beside a fully-live rooted prefix is still reclaimed', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'R' }] });
      manifestsByKey({ 'snapshots/R/manifest.json': manifestJson([{ backupPath: 'snapshots/R/files/a' }]) });
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/R', lastModified: old() },
        { key: 'snapshots/R/files/a', lastModified: old() },
        { key: 'snapshots/R/manifest.json', lastModified: old() },
      ]);
      deleteAll();

      const result = await sweepUnreferencedBackupObjects();

      expect(deletedKeys()).toEqual(['snapshots/R']);
      expect(result.deleted).toBe(1);
    });

    it('deferred mode (every listed manifest is a root) skips a fully-live group too, and still sweeps its non-live sibling', async () => {
      pushRunLevel([destination]);
      // An unresolved NULL-identity row defers the identity to the pre-D18 algorithm.
      pushIdentity({ retained: [{ snapshotId: 'L' }, { snapshotId: 'M' }], nullRows: [{ id: 'row-null', snapshotId: 'NEVER-WRITTEN' }] });
      manifestsByKey({
        'snapshots/L/manifest.json': manifestJson([{ backupPath: 'snapshots/L/files/a' }]),
        'snapshots/M/manifest.json': manifestJson([]),
        'snapshots/N/manifest.json': manifestJson([]),
      });
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/L/files/a', lastModified: old() },
        { key: 'snapshots/L/manifest.json', lastModified: old() },
        { key: 'snapshots/M/files/junk', lastModified: old() },
        { key: 'snapshots/M/manifest.json', lastModified: old() },
        // Not in the database: kept whole, its unused file too.
        { key: 'snapshots/N/files/junk', lastModified: old() },
        { key: 'snapshots/N/manifest.json', lastModified: old() },
      ]);
      deleteAll();

      const result = await sweepUnreferencedBackupObjects();

      expect(relistPrefixes()).toEqual(['snapshots/M']);
      expect(deletedKeys()).toEqual(['snapshots/M/files/junk']);
      expect(result).toMatchObject({ deleted: 1, unrecordedKept: 1 });
    });
  });

  describe('manifest-less prefix protection', () => {
    it('leaves a manifest-less prefix entirely untouched while ANY of its objects is fresh (mixed-age)', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

      const veryOld = new Date(Date.now() - 20 * DAY_MS);
      const fresh = new Date(Date.now() - 1 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: veryOld },
        { key: 'snapshots/C/files/partial-old.dat', lastModified: veryOld },
        { key: 'snapshots/C/files/partial-fresh.dat', lastModified: fresh },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('sweeps a manifest-less prefix in full once its newest object clears the (9-day) window', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

      const allOld = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: allOld },
        { key: 'snapshots/C/files/partial-1.dat', lastModified: allOld },
        { key: 'snapshots/C/files/partial-2.dat', lastModified: allOld },
      ]);

      deleteBackupObjectKeysMock.mockResolvedValueOnce({
        deletedKeys: ['snapshots/C/files/partial-1.dat', 'snapshots/C/files/partial-2.dat'],
        failedKeys: [],
      });

      const result = await sweepUnreferencedBackupObjects();

      const deletedArg = deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] };
      expect(new Set(deletedArg.keys)).toEqual(
        new Set(['snapshots/C/files/partial-1.dat', 'snapshots/C/files/partial-2.dat']),
      );
      expect(result.deleted).toBe(2);
    });

    it('boundary regression: protects a resume opened just inside the agent journal window (day ~6.9) that legitimately runs past day 7', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

      const justPastOldSevenDayThreshold = new Date(Date.now() - AGENT_JOURNAL_MAX_AGE_MS - 6 * 60 * 60 * 1000);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: justPastOldSevenDayThreshold },
        { key: 'snapshots/D/files/resume-chunk.dat', lastModified: justPastOldSevenDayThreshold },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });
  });

  it('aborts the sweep for an identity whose manifest fetch fails, but still processes other identities', async () => {
    const destinationBroken = { id: 'cfg-broken', provider: 's3', providerConfig: { bucket: 'b1', region: 'us-east-1' } };
    const destinationOk = { id: 'cfg-ok', provider: 's3', providerConfig: { bucket: 'b2', region: 'us-east-1' } };

    pushRunLevel([destinationBroken, destinationOk]);
    pushIdentity({ retained: [{ snapshotId: 'X' }] }); // destinationBroken's identity
    pushIdentity({ retained: [{ snapshotId: 'Y' }] }); // destinationOk's identity

    fetchBackupObjectTextMock
      .mockRejectedValueOnce(new Error('network error fetching manifest'))
      .mockResolvedValueOnce(manifestJson([]));

    const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
    rootListingMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { key: 'snapshots/Y/manifest.json', lastModified: old },
        { key: 'snapshots/Z/files/orphan.dat', lastModified: old },
      ]);

    deleteBackupObjectKeysMock.mockResolvedValueOnce({
      deletedKeys: ['snapshots/Z/files/orphan.dat'],
      failedKeys: [],
    });

    const result = await sweepUnreferencedBackupObjects();

    expect(rootListingMock).toHaveBeenCalledTimes(2);
    expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
    expect(deleteBackupObjectKeysMock).toHaveBeenCalledWith(
      expect.objectContaining({ providerConfig: destinationOk.providerConfig }),
    );
    expect(result.deleted).toBe(1);
    expect(result.skippedIdentities).toBe(1);
    expect(result.blockedIdentities).toBe(1);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('honors the per-run deletion cap, leaving the rest for a later run', async () => {
    process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '1';

    pushRunLevel([destination]);
    pushIdentity({ retained: [{ snapshotId: 'B' }] });

    fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

    const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
    const older = EVEN_FURTHER_PAST_MANIFESTLESS_THRESHOLD();
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/B/manifest.json', lastModified: old },
      { key: 'snapshots/A/files/orphan-1.dat', lastModified: old },
      { key: 'snapshots/A/files/orphan-2.dat', lastModified: older },
    ]);

    deleteBackupObjectKeysMock.mockResolvedValueOnce({
      deletedKeys: ['snapshots/A/files/orphan-2.dat'],
      failedKeys: [],
    });

    const result = await sweepUnreferencedBackupObjects();

    expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
    const deletedArg = deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] };
    expect(deletedArg.keys).toEqual(['snapshots/A/files/orphan-2.dat']);
    expect(result.deleted).toBe(1);
  });

  it('#12061: a run stopped by the deletion cap names the next identity, so the next run resumes there', async () => {
    process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '1';
    const second = { id: 'cfg-2', provider: 's3', providerConfig: { bucket: 'other-backups', region: 'us-east-1' } };

    pushRunLevel([destination, second]);
    pushIdentity({ retained: [{ snapshotId: 'B' }] });

    fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
    const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/B/manifest.json', lastModified: old },
      { key: 'snapshots/A/files/orphan-1.dat', lastModified: old },
    ]);
    deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/A/files/orphan-1.dat'], failedKeys: [] });

    const result = await sweepUnreferencedBackupObjects();

    expect(result.deleted).toBe(1);
    // The second identity was not listed this run; it is where the next run starts.
    expect(rootListingMock).toHaveBeenCalledTimes(1);
    expect(result.resumeCursor).toBe(backupGcResumeCursorFor(identityKeyFor(second)));
  });

  it('grace window matches the default 48h', () => {
    expect(resolveBackupGcGraceMs()).toBe(48 * 60 * 60 * 1000);
  });

  it('skips an identity whose provider has no GC listing support, without touching storage', async () => {
    const unsupported = { id: 'cfg-azure', provider: 'azure_blob', providerConfig: {} };
    pushRunLevel([unsupported]);

    const result = await sweepUnreferencedBackupObjects();

    expect(fetchBackupObjectTextMock).not.toHaveBeenCalled();
    expect(rootListingMock).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
    expect(result.skippedIdentities).toBe(1);
    expect(result.blockedIdentities).toBe(0);
  });

  it('does not crash the sweep when a delete is rejected (e.g. object-lock) — counts it and moves on', async () => {
    pushRunLevel([destination]);
    pushIdentity({ retained: [{ snapshotId: 'B' }] });

    fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

    const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
    rootListingMock.mockResolvedValueOnce([
      { key: 'snapshots/B/manifest.json', lastModified: old },
      { key: 'snapshots/A/files/locked.dat', lastModified: old },
    ]);

    deleteBackupObjectKeysMock.mockResolvedValueOnce({
      deletedKeys: [],
      failedKeys: [{ key: 'snapshots/A/files/locked.dat', error: 'AccessDenied: object locked' }],
    });

    const result = await sweepUnreferencedBackupObjects();

    expect(result.deleted).toBe(0);
    expect(result.skippedIdentities).toBe(0);
    expect(result.blockedIdentities).toBe(0);
  });

  describe('storage identity grouping', () => {
    it('unions retained snapshots across two configs sharing one physical bucket, so neither can delete the other\'s live objects', async () => {
      const configA = { id: 'cfg-a', provider: 's3', providerConfig: { bucket: 'shared-bucket', region: 'us-east-1' } };
      const configB = { id: 'cfg-b', provider: 's3', providerConfig: { bucket: 'shared-bucket', region: 'us-east-1' } };

      pushRunLevel([configA, configB]);
      pushIdentity({ retained: [{ snapshotId: 'A' }, { snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockImplementation(async (input: { key: string }) => {
        if (input.key === 'snapshots/A/manifest.json') return manifestJson([]);
        if (input.key === 'snapshots/B/manifest.json') {
          return manifestJson([{ backupPath: 'snapshots/A/files/shared.dat' }]);
        }
        if (input.key.endsWith('/system-state/manifest.json')) throw notFoundError();
        throw new Error(`unexpected manifest fetch: ${input.key}`);
      });

      const old = new Date(Date.now() - 10 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/A/manifest.json', lastModified: old },
        { key: 'snapshots/A/files/shared.dat', lastModified: old },
        { key: 'snapshots/B/manifest.json', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    // Two DIFFERENT orgs (not two configs of the SAME
    // org, unlike the test above) sharing one physical bucket. Each gets its
    // own independent GC unit of work now, scoped by orgId at every read
    // (`loadIdentityGcState`, `identityHasLegacyHelper`) -- this proves two
    // things the mocked call-shape CAN prove (the SQL predicate itself needs
    // a real-Postgres proof, see the sibling integration test):
    //   1. a legacy-helper-triggering job that belongs to org B never defers
    //      org A's OWN identity group -- org A's own long-expired orphan
    //      manifest (no row anywhere) is reclaimed normally this run, which
    //      would NOT happen if B's device were counted in A's deferral check.
    //   2. org A's sweep never touches org B's live snapshot, even though
    //      both are listed in the SAME bucket -- proven via the ownership
    //      map (`foreignOwnedSnapshotIds`) excluding it from org A's group
    //      entirely, rather than any age/retained-set coincidence.
    it('a legacy-helper device on one org never defers another org\'s reclamation, and neither org\'s sweep ever deletes the other\'s live snapshot, on a shared bucket', async () => {
      const configA = { id: 'cfg-a', orgId: 'org-a', provider: 's3', providerConfig: { bucket: 'shared-bucket-2', region: 'us-east-1' } };
      const configB = { id: 'cfg-b', orgId: 'org-b', provider: 's3', providerConfig: { bucket: 'shared-bucket-2', region: 'us-east-1' } };
      const key = normalizeStorageIdentity('s3', configA.providerConfig);

      giveUp('a-orphan');
      pushRunLevel([configA, configB], [], {
        live: [{ storageIdentity: key, snapshotId: 'b-live', orgId: 'org-b' }],
      });
      // org A's group: nothing retained/retired of its own, no legacy helper.
      pushIdentity();
      pushIssuedUntil('a-orphan');
      // org B's group: a legacy-helper device/job defers B's OWN identity only.
      pushIdentity({ capability: [{ deviceId: 'dev-b', backupVersion: '0.1.0' }] });

      const old = new Date(Date.now() - 30 * DAY_MS); // well past every grace/orphan window
      rootListingMock.mockResolvedValue([
        { key: 'snapshots/a-orphan/manifest.json', lastModified: old },
        { key: 'snapshots/b-live/manifest.json', lastModified: old },
      ]);
      fetchBackupObjectTextMock.mockImplementation(async (input: { key: string }) => {
        if (input.key === 'snapshots/a-orphan/manifest.json') return manifestJson([]);
        if (input.key === 'snapshots/b-live/manifest.json') return manifestJson([]);
        if (input.key.endsWith('/system-state/manifest.json')) throw notFoundError();
        throw new Error(`unexpected manifest fetch: ${input.key}`);
      });
      deleteBackupObjectKeysMock.mockImplementation(async ({ keys }: { keys: string[] }) => ({ deletedKeys: keys, failedKeys: [] }));

      const result = await sweepUnreferencedBackupObjects();

      // org A's own old orphan is reclaimed -- proves org B's legacy-helper
      // device never deferred org A's identity.
      const deletedKeys = deleteBackupObjectKeysMock.mock.calls.flatMap((call) => (call[0] as { keys: string[] }).keys);
      expect(deletedKeys).toContain('snapshots/a-orphan/manifest.json');
      // org B's live snapshot is never a candidate on EITHER org's sweep.
      expect(deletedKeys).not.toContain('snapshots/b-live/manifest.json');
      expect(result.deferredIdentities).toBe(1); // only org B's group defers
      // The bucket is listed ONCE for this run, not once per org sharing it.
      expect(rootListingMock).toHaveBeenCalledTimes(1);
    });

    // A partner routinely points every one of its orgs' configs at one
    // shared bucket -- grouping GC work per (identity, org) must never turn
    // into one full bucket listing per org sharing it (2026-09-23 production
    // OOM/long-GC-run incident root cause). This is the listing-count
    // contract on its own, isolated from the cross-org deletion-safety
    // assertions above.
    it('lists a bucket shared by N orgs exactly ONCE per run, not once per org', async () => {
      const configs = ['org-1', 'org-2', 'org-3'].map((orgId, i) => ({
        id: `cfg-${i}`, orgId, provider: 's3', providerConfig: { bucket: 'shared-bucket-3', region: 'us-east-1' },
      }));

      pushRunLevel(configs);
      for (let i = 0; i < configs.length; i++) pushIdentity();

      rootListingMock.mockResolvedValue([]);

      await sweepUnreferencedBackupObjects();

      expect(rootListingMock).toHaveBeenCalledTimes(1);
    });

    it('blocks the entire run when any backup_snapshots row has a null config_id (cannot be attributed to a bucket)', async () => {
      pushRunLevel([destination], [{ id: 'orphan-snap-1' }]);

      const result = await sweepUnreferencedBackupObjects();

      expect(fetchBackupObjectTextMock).not.toHaveBeenCalled();
      expect(rootListingMock).not.toHaveBeenCalled();
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(0);
    });

    it('#12061: a run blocked by an unattributed row keeps the caller\'s resume cursor (nothing was visited)', async () => {
      pushRunLevel([destination], [{ id: 'orphan-snap-1' }]);
      const kept = await sweepUnreferencedBackupObjects({ resumeCursor: 'cursor-from-last-run' });
      expect(kept.resumeCursor).toBe('cursor-from-last-run');

      pushRunLevel([destination], [{ id: 'orphan-snap-1' }]);
      const none = await sweepUnreferencedBackupObjects();
      expect(none.resumeCursor).toBeUndefined();
    });

    it('belt-and-braces: fail-closed-skips every identity that coarsely collides on bucket+host despite normalizeStorageIdentity keeping them apart', async () => {
      const configWithPort = {
        id: 'cfg-port',
        provider: 's3',
        providerConfig: { bucket: 'collide-bucket', endpoint: 'https://minio.local:9000' },
      };
      const configWithoutPort = {
        id: 'cfg-noport',
        provider: 's3',
        providerConfig: { bucket: 'collide-bucket', endpoint: 'https://minio.local' },
      };

      expect(normalizeStorageIdentity('s3', configWithPort.providerConfig))
        .not.toBe(normalizeStorageIdentity('s3', configWithoutPort.providerConfig));

      pushRunLevel([configWithPort, configWithoutPort]);

      const result = await sweepUnreferencedBackupObjects();

      expect(fetchBackupObjectTextMock).not.toHaveBeenCalled();
      expect(rootListingMock).not.toHaveBeenCalled();
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.skippedIdentities).toBe(2);
      expect(result.blockedIdentities).toBe(0);
    });
  });

  // D18 W02: replaces the old "every listed manifest is live forever" rule.
  // An orphan manifest with no row and no retirement is a root only while
  // younger than the orphan window (default 9 days).
  describe('orphan manifest root set (age-windowed, no row required)', () => {
    it('protects a young orphan manifest (no row, no retirement) as a root', async () => {
      pushRunLevel([destination]);
      pushIdentity(); // no retained rows, no NULL rows, no retirements, no legacy helper

      fetchBackupObjectTextMock.mockResolvedValueOnce(
        manifestJson([{ backupPath: 'snapshots/OLD/files/base.dat' }]),
      );

      const recent = new Date(Date.now() - 1 * DAY_MS);
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/NEW/manifest.json', lastModified: recent },
        { key: 'snapshots/OLD/files/base.dat', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(fetchBackupObjectTextMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'snapshots/NEW/manifest.json' }));
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('keeps a finished backup that no record names, whatever its age, and reports it', async () => {
      pushRunLevel([destination]);
      pushIdentity();
      const old = new Date(Date.now() - 400 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/UNKNOWN/manifest.json', lastModified: old },
        { key: 'snapshots/UNKNOWN/files/x.dat', lastModified: old },
        { key: 'snapshots/UNKNOWN/files/not-in-its-manifest.dat', lastModified: old },
      ]);
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([{ backupPath: 'snapshots/UNKNOWN/files/x.dat' }]));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(result).toMatchObject({ deleted: 0, orphansSwept: 0, unrecordedKept: 1, blockedIdentities: 0, deferredIdentities: 0 });
        expect(warn.mock.calls.some(([m]) => String(m).includes('1 finished backup(s) have no record') && String(m).includes('UNKNOWN'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it('reclaims a manifest this server gave up once it clears the window (default 9 days), with no retirement row', async () => {
      giveUp('ABANDONED');
      pushRunLevel([destination]);
      pushIdentity();
      pushIssuedUntil('ABANDONED');

      const pastWindow = new Date(Date.now() - 10 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/ABANDONED/manifest.json', lastModified: pastWindow },
        { key: 'snapshots/ABANDONED/files/x.dat', lastModified: pastWindow },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/ABANDONED/files/x.dat'], failedKeys: [] });
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/ABANDONED/manifest.json'], failedKeys: [] });

      const result = await sweepUnreferencedBackupObjects();

      expect(fetchBackupObjectTextMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(2);
      expect(result.orphansSwept).toBe(1);
    });

    it('a manifest object with unknown last-modified is treated as young (fail-closed protect)', async () => {
      pushRunLevel([destination]);
      pushIdentity();

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/UNKNOWNAGE/manifest.json', lastModified: null },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(fetchBackupObjectTextMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'snapshots/UNKNOWNAGE/manifest.json' }));
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });
  });

  describe('all backup types share one retained set via storage_identity (no more backupType filter)', () => {
    it('includes a system_image row in the retained set alongside a file row on the same identity', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'FILE1' }, { snapshotId: 'IMG1' }] });

      fetchBackupObjectTextMock.mockImplementation(async (input: { key: string }) => {
        if (input.key === 'snapshots/FILE1/manifest.json') return manifestJson([]);
        if (input.key === 'snapshots/IMG1/manifest.json') return manifestJson([]);
        if (input.key.endsWith('/system-state/manifest.json')) throw notFoundError();
        throw new Error(`unexpected manifest fetch: ${input.key}`);
      });

      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/FILE1/manifest.json', lastModified: old },
        { key: 'snapshots/IMG1/manifest.json', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(fetchBackupObjectTextMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'snapshots/FILE1/manifest.json' }));
      expect(fetchBackupObjectTextMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'snapshots/IMG1/manifest.json' }));
      expect(result.blockedIdentities).toBe(0);
      expect(result.skippedIdentities).toBe(0);
    });

    it('still fail-closes AND increments blockedIdentities when ANY retained row\'s manifest is unfetchable', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'IMG1' }] });

      fetchBackupObjectTextMock.mockRejectedValueOnce(new Error('S3 500 fetching manifest'));

      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/IMG1/manifest.json', lastModified: old },
        { key: 'snapshots/ORPHAN/files/x.dat', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
    });
  });

  describe('corrupt manifest parse (fail-closed)', () => {
    async function runWithManifestBody(body: string) {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      fetchBackupObjectTextMock.mockResolvedValueOnce(body);
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: old },
        { key: 'snapshots/A/files/orphan.dat', lastModified: old },
      ]);
      return sweepUnreferencedBackupObjects();
    }

    it('aborts the identity when the manifest body is invalid JSON', async () => {
      const result = await runWithManifestBody('{ this is not json');
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    });

    it('aborts the identity when manifest.files is not an array', async () => {
      const result = await runWithManifestBody(JSON.stringify({ files: 'not-an-array' }));
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('manifest larger than the whole-object fetch cap (#11232)', () => {
    const MiB = 1024 * 1024;
    const MANIFEST_KEY = 'snapshots/B/manifest.json';

    // Serves MANIFEST_KEY as an object of `size` bytes with each storage entry
    // point's real size check: the whole-object text fetch refuses it over
    // its maxBytes (it never materializes the body here), the stream refuses
    // it over its own cap and otherwise yields `chunks`, lazily, so the test
    // never holds the manifest either.
    function serveManifest(size: number, chunks: () => Iterable<Buffer>) {
      fetchBackupObjectTextMock.mockImplementation(async (input) => {
        if (input.key === MANIFEST_KEY) throw new BackupObjectTooLargeError(input.key, size, input.maxBytes ?? 0);
        throw notFoundError();
      });
      openBackupObjectStreamMock.mockImplementation(async (input) => {
        if (input.key !== MANIFEST_KEY) return defaultOpenBackupObjectStream(input);
        if (size > input.maxBytes) throw new BackupObjectTooLargeError(input.key, size, input.maxBytes);
        return Readable.from(chunks());
      });
    }

    // A manifest of exactly `size` bytes: `head`, then whitespace, then `tail`.
    function* padded(size: number, head: string, tail: string): Generator<Buffer> {
      let left = size - Buffer.byteLength(head) - Buffer.byteLength(tail);
      yield Buffer.from(head);
      const block = Buffer.alloc(MiB, ' ');
      while (left > 0) {
        const piece = left >= MiB ? block : block.subarray(0, left);
        left -= piece.length;
        yield piece;
      }
      yield Buffer.from(tail);
    }

    function listing() {
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: MANIFEST_KEY, lastModified: old },
        { key: 'snapshots/A/files/first.dat', lastModified: old },
        { key: 'snapshots/A/files/last.dat', lastModified: old },
        { key: 'snapshots/A/files/orphan.dat', lastModified: old },
      ]);
    }

    it('marks every file of a retained manifest over 200 MiB, the last one listed past the old cap, and sweeps the rest', async () => {
      const size = MANIFEST_FETCH_MAX_BYTES + MiB;
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      serveManifest(size, () => padded(
        size,
        '{"id":"B","files":[{"sourcePath":"/first","backupPath":"snapshots/A/files/first.dat"}',
        ',{"sourcePath":"/last","backupPath":"snapshots/A/files/last.dat"}]}',
      ));
      listing();
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/A/files/orphan.dat'], failedKeys: [] });

      const result = await sweepUnreferencedBackupObjects();

      expect(result.skippedIdentities).toBe(0);
      expect(result.blockedIdentities).toBe(0);
      expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      expect((deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] }).keys).toEqual(['snapshots/A/files/orphan.dat']);
      expect(result.deleted).toBe(1);
      expect(openBackupObjectStreamMock).toHaveBeenCalledWith(expect.objectContaining({ key: MANIFEST_KEY, maxBytes: MANIFEST_STREAM_MAX_BYTES }));
    }, 60_000);

    it('deletes nothing when the manifest stream drops partway, after some entries were read', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      serveManifest(MANIFEST_FETCH_MAX_BYTES + MiB, function* () {
        yield Buffer.from('{"id":"B","files":[{"sourcePath":"/first","backupPath":"snapshots/A/files/first.dat"}');
        throw new Error('connection reset');
      });
      listing();

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
    });

    it('deletes nothing when the manifest ends before its document does', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      serveManifest(MANIFEST_FETCH_MAX_BYTES + MiB, function* () {
        yield Buffer.from('{"id":"B","files":[{"sourcePath":"/first","backupPath":"snapshots/A/files/first.dat"}');
      });
      listing();

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
    });

    it('deletes nothing when one entry is over the per-entry limit', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      const huge = 'x'.repeat(MiB + 1);
      serveManifest(MANIFEST_FETCH_MAX_BYTES + MiB, function* () {
        yield Buffer.from('{"id":"B","files":[{"sourcePath":"/first","backupPath":"snapshots/A/files/first.dat"},');
        yield Buffer.from(JSON.stringify({ sourcePath: huge, backupPath: 'snapshots/A/files/last.dat' }));
        yield Buffer.from(']}');
      });
      listing();

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
    });

    it('deletes nothing when a second retained manifest fails after the first one read cleanly', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'A' }, { snapshotId: 'B' }] });
      openBackupObjectStreamMock.mockImplementation(async (input) => {
        if (input.key === 'snapshots/A/manifest.json') {
          return Readable.from([Buffer.from('{"id":"A","files":[{"backupPath":"snapshots/A/files/kept.dat"}]}')]);
        }
        if (input.key === MANIFEST_KEY) {
          return Readable.from((function* () {
            yield Buffer.from('{"id":"B","files":[{"sourcePath":"/first","backupPath":"snapshots/A/files/first.dat"}');
            throw new Error('connection reset');
          })());
        }
        return defaultOpenBackupObjectStream(input);
      });
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/A/manifest.json', lastModified: old },
        { key: 'snapshots/A/files/kept.dat', lastModified: old },
        { key: MANIFEST_KEY, lastModified: old },
        { key: 'snapshots/A/files/first.dat', lastModified: old },
        { key: 'snapshots/A/files/orphan.dat', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
    });

    it('keeps escaped and non-ASCII keys exactly, read one byte at a time', async () => {
      const keys = [
        'snapshots/A/files/zo\u00eb/\u65e5\u672c\u8a9e/\ud83d\ude00.dat',
        'snapshots/A/files/quote"and\\back.dat',
        'snapshots/A/files/caf\u00e9.dat',
      ];
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      const body = Buffer.from(JSON.stringify({ id: 'B', files: keys.map((backupPath) => ({ backupPath })) }));
      openBackupObjectStreamMock.mockImplementation(async (input) => {
        if (input.key !== MANIFEST_KEY) return defaultOpenBackupObjectStream(input);
        return Readable.from(Array.from(body, (byte) => Buffer.from([byte])));
      });
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: MANIFEST_KEY, lastModified: old },
        ...keys.map((key) => ({ key, lastModified: old })),
        { key: 'snapshots/A/files/orphan.dat', lastModified: old },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/A/files/orphan.dat'], failedKeys: [] });

      const result = await sweepUnreferencedBackupObjects();

      expect(result.blockedIdentities).toBe(0);
      expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      expect((deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] }).keys).toEqual(['snapshots/A/files/orphan.dat']);
    });

    it('reads a null files key, which the agent writes for a snapshot with no files, as no references', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      fetchBackupObjectTextMock.mockResolvedValueOnce(JSON.stringify({ id: 'B', files: null }));
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: MANIFEST_KEY, lastModified: old },
        { key: 'snapshots/B/files/stale.dat', lastModified: old },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/B/files/stale.dat'], failedKeys: [] });

      const result = await sweepUnreferencedBackupObjects();

      expect(result.blockedIdentities).toBe(0);
      expect((deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] }).keys).toEqual(['snapshots/B/files/stale.dat']);
    });

    it.each([
      ['an entry that is not an object', JSON.stringify({ id: 'B', files: [{ backupPath: 'snapshots/A/files/first.dat' }, 7] })],
      ['a null entry', JSON.stringify({ id: 'B', files: [{ backupPath: 'snapshots/A/files/first.dat' }, null] })],
      ['no files key at all', JSON.stringify({ id: 'B' })],
      ['an id naming another snapshot', JSON.stringify({ id: 'C', files: [{ backupPath: 'snapshots/A/files/first.dat' }] })],
    ])('deletes nothing for a manifest with %s', async (_label, body) => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      fetchBackupObjectTextMock.mockResolvedValueOnce(body);
      listing();

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
    });

    it.each(['exact', 'hashed'])('deletes nothing when the live keys pass BACKUP_GC_LIVE_SET_MAX_BYTES, and sweeps once they fit (%s)', async mode => {
      vi.stubEnv('BACKUP_GC_LIVE_SET_MODE', mode);
      const files = Array.from({ length: 50 }, (_, i) => ({ backupPath: `snapshots/A/files/${'k'.repeat(100)}-${i}.dat` }));
      const run = async () => {
        pushRunLevel([destination]);
        pushIdentity({ retained: [{ snapshotId: 'B' }] });
        fetchBackupObjectTextMock.mockResolvedValueOnce(JSON.stringify({ id: 'B', files }));
        listing();
        return sweepUnreferencedBackupObjects();
      };
      try {
        // 50 keys of about 120 characters plus the per-key charge: well past 4,000 bytes.
        process.env.BACKUP_GC_LIVE_SET_MAX_BYTES = mode === 'exact' ? '4000' : '700';
        const over = await run();
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(over.blockedIdentities).toBe(1);

        process.env.BACKUP_GC_LIVE_SET_MAX_BYTES = String(mode === 'exact' ? 1024 * 1024 : 52 * 72);
        deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: [], failedKeys: [] });
        const fits = await run();
        expect(fits.blockedIdentities).toBe(0);
        expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllEnvs();
        delete process.env.BACKUP_GC_LIVE_SET_MAX_BYTES;
      }
    });

    it('deletes nothing when the manifest is over the stream cap too', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      serveManifest(MANIFEST_STREAM_MAX_BYTES + 1, () => []);
      listing();

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
    });
  });

  describe('timing-operator boundaries (strict >)', () => {
    const FIXED_NOW = 1_700_000_000_000;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(FIXED_NOW);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function sweepLooseObjectAtAge(ageMs: number) {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: new Date(FIXED_NOW - 30 * DAY_MS) },
        { key: 'snapshots/B/files/obj.dat', lastModified: new Date(FIXED_NOW - ageMs) },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({
        deletedKeys: ['snapshots/B/files/obj.dat'],
        failedKeys: [],
      });
      return sweepUnreferencedBackupObjects();
    }

    it('sweeps a loose object at EXACTLY 48h (not strictly inside the grace window)', async () => {
      const result = await sweepLooseObjectAtAge(48 * 60 * 60 * 1000);
      expect(result.deleted).toBe(1);
    });

    it('keeps a loose object 1ms short of 48h (still strictly inside the grace window)', async () => {
      const result = await sweepLooseObjectAtAge(48 * 60 * 60 * 1000 - 1);
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('sweeps a loose object 1ms past 48h', async () => {
      const result = await sweepLooseObjectAtAge(48 * 60 * 60 * 1000 + 1);
      expect(result.deleted).toBe(1);
    });

    async function sweepManifestlessPrefixAtNewestAge(ageMs: number) {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/C/files/partial.dat', lastModified: new Date(FIXED_NOW - ageMs) },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({
        deletedKeys: ['snapshots/C/files/partial.dat'],
        failedKeys: [],
      });
      return sweepUnreferencedBackupObjects();
    }

    it('sweeps a manifest-less prefix whose newest object is EXACTLY at the 9-day threshold', async () => {
      const result = await sweepManifestlessPrefixAtNewestAge(9 * DAY_MS);
      expect(result.deleted).toBe(1);
    });

    it('protects a manifest-less prefix whose newest object is 1ms short of the 9-day threshold', async () => {
      const result = await sweepManifestlessPrefixAtNewestAge(9 * DAY_MS - 1);
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('sweeps a manifest-less prefix whose newest object is 1ms past the 9-day threshold', async () => {
      const result = await sweepManifestlessPrefixAtNewestAge(9 * DAY_MS + 1);
      expect(result.deleted).toBe(1);
    });
  });

  describe('D15 system-state GC (Option A)', () => {
    it('keeps system-state objects live when referenced by system-state/manifest.json', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockImplementation(async (input: { key: string }) => {
        if (input.key === 'snapshots/B/manifest.json') return manifestJson([]);
        if (input.key === 'snapshots/B/system-state/manifest.json') {
          return JSON.stringify({ artifacts: [{ path: 'registry/SYSTEM' }, { path: 'boot/grub.cfg' }] });
        }
        throw new Error(`unexpected manifest fetch: ${input.key}`);
      });

      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: old },
        { key: 'snapshots/B/system-state/manifest.json', lastModified: old },
        { key: 'snapshots/B/system-state/registry/SYSTEM', lastModified: old },
        { key: 'snapshots/B/system-state/boot/grub.cfg', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
    });

    it('deletes system-state objects under an old orphan prefix the same way ordinary file objects are', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: old },
        { key: 'snapshots/EXPIRED/system-state/registry/SYSTEM', lastModified: old },
      ]);

      deleteBackupObjectKeysMock.mockResolvedValueOnce({
        deletedKeys: ['snapshots/EXPIRED/system-state/registry/SYSTEM'],
        failedKeys: [],
      });

      const result = await sweepUnreferencedBackupObjects();

      const deletedArg = deleteBackupObjectKeysMock.mock.calls[0]![0] as { keys: string[] };
      expect(deletedArg.keys).toEqual(['snapshots/EXPIRED/system-state/registry/SYSTEM']);
      expect(result.deleted).toBe(1);
    });

    it('does NOT sweep the group when the system-state manifest fetch fails with a non-404 error (fail-closed)', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockImplementation(async (input: { key: string }) => {
        if (input.key === 'snapshots/B/manifest.json') return manifestJson([]);
        if (input.key === 'snapshots/B/system-state/manifest.json') {
          throw new Error('S3 500 fetching system state manifest');
        }
        throw new Error(`unexpected manifest fetch: ${input.key}`);
      });

      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: old },
        { key: 'snapshots/B/system-state/registry/SYSTEM', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    });

    it('protects a retained system_image snapshot whose ordinary manifest object is absent from the bucket', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'IMG1' }] });

      const old = EVEN_FURTHER_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/IMG1/system-state/manifest.json', lastModified: old },
        { key: 'snapshots/IMG1/system-state/registry/SYSTEM', lastModified: old },
      ]);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.deleted).toBe(0);
      expect(result.skippedIdentities).toBe(1);
      expect(result.blockedIdentities).toBe(1);
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('§3.7 held-context tripwire', () => {
    it('calls assertOutsideHeldDbContext with the sweepStorageIdentity operation label before any storage call', async () => {
      pushRunLevel([destination]);
      pushIdentity();
      rootListingMock.mockResolvedValueOnce([]);

      await sweepUnreferencedBackupObjects();

      expect(assertOutsideHeldDbContextMock).toHaveBeenCalledWith('backupGC.sweepStorageIdentity');
    });
  });

  describe('a NULL-identity row becomes a root of I the moment it resolves; unresolved contributes only to deferral (§3.6 v3)', () => {
    it('fetches (and requires) the manifest of an UNRESOLVED NULL row too, and defers the whole identity if it is not found in the listing', async () => {
      pushRunLevel([destination]);
      pushIdentity({
        nullRows: [{ id: 'row-neverwritten', snapshotId: 'NEVERWRITTEN' }],
        retirements: [{ id: 'retirement-5', snapshotId: 'RETIRED5' }],
      });

      const t = new Date(Date.now() - 1000);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/RETIRED5/manifest.json', lastModified: t },
        { key: 'snapshots/RETIRED5/files/x.dat', lastModified: t },
      ]);
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(result.retiredSwept).toBe(0);
        expect(warn.mock.calls.some(([msg]) => String(msg).includes('deferred') && String(msg).includes('1 unresolved') && String(msg).includes('NEVERWRITTEN'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it('fetch failure for a RESOLVED NULL row (found in the listing) still aborts the identity fail-closed', async () => {
      pushRunLevel([destination]);
      pushIdentity({ nullRows: [{ id: 'row-badfetch', snapshotId: 'BADFETCH' }] });

      const t = new Date(Date.now() - 1000);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/BADFETCH/manifest.json', lastModified: t },
      ]);
      fetchBackupObjectTextMock.mockRejectedValueOnce(new Error('S3 500'));

      const result = await sweepUnreferencedBackupObjects();
      expect(result.blockedIdentities).toBe(1);
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    });
  });

  describe('deferral runs EXACTLY today\'s algorithm, not "rooted only" (§3.4 v3)', () => {
    it('legacy-helper deferral marks EVERY listed manifest live (including a retired one) and only reclaims loose/manifest-less objects', async () => {
      pushRunLevel([destination]);
      pushIdentity({
        retirements: [{ id: 'retirement-3', snapshotId: 'RETIRED3' }],
        capability: [{ deviceId: 'device-legacy', backupVersion: '0.109.0' }],
      });

      const t = new Date(Date.now() - 1000);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/RETIRED3/manifest.json', lastModified: t },
        { key: 'snapshots/RETIRED3/files/x.dat', lastModified: t },
      ]);
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(fetchBackupObjectTextMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'snapshots/RETIRED3/manifest.json' }));
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(result.deferredIdentities).toBe(1);
        expect(result.retiredSwept).toBe(0);
        expect(warn.mock.calls.some(([msg]) => String(msg).includes('reclamation deferred') && String(msg).includes('legacy helper device-legacy 0.109.0'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it('a deferred identity STILL reclaims a manifest-less prefix older than 9 days (that rule is unconditional)', async () => {
      pushRunLevel([destination]);
      pushIdentity({ capability: [{ deviceId: 'device-legacy', backupVersion: '0.109.0' }] });

      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/ORPHANPARTIAL/files/partial.dat', lastModified: old },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/ORPHANPARTIAL/files/partial.dat'], failedKeys: [] });

      const result = await sweepUnreferencedBackupObjects();
      expect(result.deleted).toBe(1);
      expect(result.deferredIdentities).toBe(1);
    });
  });

  describe('self-heal writes by row id, guarded by storage_identity IS NULL (§3.6 v3)', () => {
    it('resolves a NULL row (found in listing) and reclaims a co-located retirement in the SAME run once nothing is unresolved', async () => {
      pushRunLevel([destination]);
      pushIdentity({
        nullRows: [{ id: 'row-healme', snapshotId: 'HEALME' }],
        retirements: [{ id: 'retirement-6', snapshotId: 'RETIRED6' }],
      });

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      const t = new Date(Date.now() - 1000);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/HEALME/manifest.json', lastModified: t },
        { key: 'snapshots/RETIRED6/manifest.json', lastModified: t },
        { key: 'snapshots/RETIRED6/files/r.dat', lastModified: t },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/RETIRED6/files/r.dat'], failedKeys: [] });
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/RETIRED6/manifest.json'], failedKeys: [] });

      const result = await sweepUnreferencedBackupObjects();

      expect(result.deleted).toBe(2);
      expect(mockDb.update).toHaveBeenCalledWith(backupSnapshots);
      expect(result.retiredSwept).toBe(0); // not yet confirmed by a fresh listing
    });
  });

  describe('swept_at is set only once a FRESH listing confirms the prefix is gone (two-pass, §3.4 v3)', () => {
    it('reclaims v4 data then root, parts on run two, and confirms retirement on run three', async () => {
      const data = 'snapshots/OLD/files/a';
      const root = 'snapshots/OLD/manifest.json';
      const { segments } = v4Fixture('OLD', Buffer.from(JSON.stringify({ files: [{ backupPath: data }] })), 1);
      const parts = [...segments.keys()];
      const run = async (keys: string[]) => {
        pushRunLevel([destination]);
        pushIdentity({ retirements: [{ id: 'ret-v4', snapshotId: 'OLD' }] });
        rootListingMock.mockResolvedValueOnce(keys.map(key => ({ key, lastModified: new Date(0) })));
        deleteBackupObjectKeysMock.mockClear();
        deleteBackupObjectKeysMock.mockImplementation(async ({ keys }) => ({ deletedKeys: keys, failedKeys: [] }));
        return sweepUnreferencedBackupObjects();
      };
      expect(await run([data, root, ...parts])).toMatchObject({ deleted: 2, retiredSwept: 0 });
      expect(deleteBackupObjectKeysMock.mock.calls.map(([input]) => input.keys)).toEqual([[data], [root]]);
      expect(await run(parts)).toMatchObject({ deleted: 1, retiredSwept: 0 });
      expect(deleteBackupObjectKeysMock.mock.calls.map(([input]) => input.keys)).toEqual([parts]);
      expect(await run([])).toMatchObject({ deleted: 0, retiredSwept: 1 });
    });

    it('does not set swept_at in the same pass as the deletes, but does on a later run once the listing shows it gone', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-1', snapshotId: 'RETIRED1' }] });

      const t = new Date(Date.now() - 1000);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/RETIRED1/manifest.json', lastModified: t },
        { key: 'snapshots/RETIRED1/files/x.dat', lastModified: t },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/RETIRED1/files/x.dat'], failedKeys: [] });
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/RETIRED1/manifest.json'], failedKeys: [] });

      const firstRun = await sweepUnreferencedBackupObjects();
      expect(firstRun.deleted).toBe(2);
      expect(firstRun.retiredSwept).toBe(0);

      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-1', snapshotId: 'RETIRED1' }] });
      rootListingMock.mockResolvedValueOnce([]);

      const secondRun = await sweepUnreferencedBackupObjects();
      expect(secondRun.deleted).toBe(0);
      expect(secondRun.retiredSwept).toBe(1);
    });

    it('confirms swept_at IMMEDIATELY (first time it is ever swept) when a retirement is already fully absent from the listing', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-7', snapshotId: 'RETIRED7' }] });
      rootListingMock.mockResolvedValueOnce([]);

      const result = await sweepUnreferencedBackupObjects();
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
      expect(result.retiredSwept).toBe(1);
    });

    it('a manifest-less "retired remnant" (manifest already gone from a prior run) is reclaimed immediately, with no 9-day wait', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-8', snapshotId: 'RETIRED8' }] });

      const veryRecent = new Date(Date.now() - 1000);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/RETIRED8/files/remnant.dat', lastModified: veryRecent },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/RETIRED8/files/remnant.dat'], failedKeys: [] });

      const result = await sweepUnreferencedBackupObjects();
      expect(result.deleted).toBe(1);
    });
  });

  describe('Redis-backed skip set (delete-cap fairness) and cap accounting', () => {
    it('excludes a previously-failed key from candidates on a later run without re-attempting it', async () => {
      redisSmembersMock.mockResolvedValueOnce(['snapshots/ABANDONED/files/locked.dat']);
      giveUp('ABANDONED');
      pushRunLevel([destination]);
      pushIdentity();
      pushIssuedUntil('ABANDONED');

      const pastWindow = new Date(Date.now() - 10 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/ABANDONED/manifest.json', lastModified: pastWindow },
        { key: 'snapshots/ABANDONED/files/locked.dat', lastModified: pastWindow },
        { key: 'snapshots/ABANDONED/files/free.dat', lastModified: pastWindow },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/ABANDONED/files/free.dat'], failedKeys: [] });

      expect((await sweepUnreferencedBackupObjects()).deleted).toBe(1);

      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ keys: expect.arrayContaining(['snapshots/ABANDONED/files/locked.dat']) }),
      );
    });

    it('records a failed key with a 7-day TTL after deleteBackupObjectKeys reports it', async () => {
      giveUp('ABANDONED');
      pushRunLevel([destination]);
      pushIdentity();
      pushIssuedUntil('ABANDONED');

      const pastWindow = new Date(Date.now() - 10 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/ABANDONED/manifest.json', lastModified: pastWindow },
        { key: 'snapshots/ABANDONED/files/locked.dat', lastModified: pastWindow },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({
        deletedKeys: [],
        failedKeys: [{ key: 'snapshots/ABANDONED/files/locked.dat', error: 'object-lock' }],
      });

      await sweepUnreferencedBackupObjects();

      expect(redisSaddMock).toHaveBeenCalledWith(expect.stringMatching(/^backup-gc:failed:/), 'snapshots/ABANDONED/files/locked.dat');
      expect(redisExpireMock).toHaveBeenCalledWith(expect.stringMatching(/^backup-gc:failed:/), 7 * 24 * 60 * 60);
    });

    it('degrades to no skip set (proceeds normally) when Redis is unavailable', async () => {
      redisAvailableForTest = false;
      pushRunLevel([destination]);
      pushIdentity();
      rootListingMock.mockResolvedValueOnce([]);
      const result = await sweepUnreferencedBackupObjects();
      expect(result.deleted).toBe(0);
    });

    it('a FAILED delete attempt consumes the per-run cap, not just successful deletes', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '1';
      try {
        const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
        rootListingMock.mockResolvedValueOnce([
          { key: 'snapshots/B/manifest.json', lastModified: old },
          { key: 'snapshots/B/files/a.dat', lastModified: old },
          { key: 'snapshots/B/files/b.dat', lastModified: old },
        ]);
        deleteBackupObjectKeysMock.mockResolvedValueOnce({
          deletedKeys: [],
          failedKeys: [{ key: 'snapshots/B/files/a.dat', error: 'object-lock' }],
        });

        await sweepUnreferencedBackupObjects();
        expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
      } finally {
        delete process.env.BACKUP_GC_MAX_DELETES_PER_RUN;
      }
    });

    it('a rooted-branch delete failure is recorded into the Redis skip set too (not just the retired/orphan branch)', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retained: [{ snapshotId: 'B' }] });

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      const old = JUST_PAST_MANIFESTLESS_THRESHOLD();
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/B/manifest.json', lastModified: old },
        { key: 'snapshots/B/files/locked.dat', lastModified: old },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({
        deletedKeys: [],
        failedKeys: [{ key: 'snapshots/B/files/locked.dat', error: 'object-lock' }],
      });

      await sweepUnreferencedBackupObjects();
      expect(redisSaddMock).toHaveBeenCalledWith(expect.stringMatching(/^backup-gc:failed:/), 'snapshots/B/files/locked.dat');
    });
  });

  // Review round 1, finding 4 (pr-test-analyzer): every existing test proving
  // a retired group's manifest survives does so via a hard delete FAILURE.
  // These prove the OTHER two ways a non-manifest key can remain
  // undeletable this run — capped out, or skip-set-excluded — each of which
  // must ALSO block the manifest (the v3 rule is "no DELETABLE non-manifest
  // key remains", not "no FAILED non-manifest key remains").
  describe('manifest-last rule also holds when a non-manifest key is capped or skip-set-excluded, not just failed (review round 1, finding 4)', () => {
    it('does not delete the manifest when the per-run cap is exhausted before its non-manifest sibling is attempted', async () => {
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-cap', snapshotId: 'CAPPED' }] });

      process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '1';
      try {
        const t = new Date(Date.now() - 1000);
        rootListingMock.mockResolvedValueOnce([
          { key: 'snapshots/CAPPED/manifest.json', lastModified: t },
          { key: 'snapshots/CAPPED/files/a.dat', lastModified: t },
          { key: 'snapshots/CAPPED/files/b.dat', lastModified: t },
        ]);
        // Cap is 1: only ONE non-manifest delete attempt happens this run —
        // a.dat succeeds, b.dat is never even attempted (capped out).
        deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/CAPPED/files/a.dat'], failedKeys: [] });

        await sweepUnreferencedBackupObjects();

        // Only the one non-manifest delete call happened — the cap was
        // exhausted, so the manifest was never even considered for deletion.
        expect(deleteBackupObjectKeysMock).toHaveBeenCalledTimes(1);
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ keys: expect.arrayContaining(['snapshots/CAPPED/manifest.json']) }),
        );
      } finally {
        delete process.env.BACKUP_GC_MAX_DELETES_PER_RUN;
      }
    });

    it('does not delete the manifest when its only non-manifest sibling is skip-set-excluded, not failed', async () => {
      redisSmembersMock.mockResolvedValueOnce(['snapshots/SKIPPED/files/locked-forever.dat']);
      pushRunLevel([destination]);
      pushIdentity({ retirements: [{ id: 'retirement-skip', snapshotId: 'SKIPPED' }] });

      const t = new Date(Date.now() - 1000);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/SKIPPED/manifest.json', lastModified: t },
        { key: 'snapshots/SKIPPED/files/locked-forever.dat', lastModified: t }, // in the skip set — never attempted, not "failed"
      ]);

      await sweepUnreferencedBackupObjects();

      // No delete call at all: the only non-manifest candidate is skip-set
      // excluded before any attempt, and that alone must still block the
      // manifest.
      expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
    });
  });

  // Review round 1, finding 5 (silent-failure-hunter / pr-test-analyzer):
  // backup_snapshots.snapshot_id has no uniqueness constraint, so two
  // DIFFERENT identities can legitimately have a NULL-identity row sharing
  // the exact same snapshotId string. The self-heal write-back is scoped by
  // PRIMARY ROW ID (never snapshotId alone) specifically to prevent one
  // identity's resolution from mis-healing a different identity's
  // same-named, still-unresolved row.
  describe('cross-identity snapshotId collision guard on self-heal (review round 1, finding 5)', () => {
    it('heals only the identity whose OWN listing resolves the row, even though a different identity has an unresolved row with the identical snapshotId', async () => {
      const destinationB = { id: 'cfg-b', provider: 's3', providerConfig: { bucket: 'other-bucket', region: 'us-east-1' } };

      pushRunLevel([destination, destinationB]);
      pushIdentity({ nullRows: [{ id: 'row-A', snapshotId: 'DUPLICATE' }] }); // identity A (destination)
      pushIdentity({ nullRows: [{ id: 'row-B', snapshotId: 'DUPLICATE' }] }); // identity B (destinationB) — same snapshotId, different row

      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([])); // A's DUPLICATE manifest fetch (it resolves)
      const t = new Date(Date.now() - 1000);
      rootListingMock
        .mockResolvedValueOnce([{ key: 'snapshots/DUPLICATE/manifest.json', lastModified: t }]) // identity A's listing — resolves
        .mockResolvedValueOnce([]); // identity B's listing — DUPLICATE never appears here, stays unresolved

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await sweepUnreferencedBackupObjects();
      } finally {
        warn.mockRestore();
      }

      // Exactly ONE self-heal write happened this run (identity A's), scoped
      // to identity A's key — if the guard mismatched by bare snapshotId
      // instead of row id, identity B's unresolved row could have been
      // healed too (or healed with the wrong identity's key).
      const selfHealCalls = updateCalls.filter((c) => 'storageIdentity' in c.payload);
      expect(selfHealCalls).toHaveLength(1);
      expect(selfHealCalls[0]!.payload.storageIdentity).toBe(identityKeyFor(destination));
    });
  });

  describe('unreachable storage identities (no config points at them any more)', () => {
    it('logs and counts a storage_identity with rows but no matching current config, without touching it', async () => {
      selectQueue.push([]); // unattributedRows
      selectQueue.push([destination]); // destinations
      selectQueue.push([
        { storageIdentity: identityKeyFor(destination), count: 2 },
        { storageIdentity: 'local::/var/orphaned-bucket-nobody-points-at', count: 5 },
      ]); // identityUsage
      pushIdentity();

      rootListingMock.mockResolvedValueOnce([]);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        expect(result.unreachableIdentities).toBe(1);
        expect(warn.mock.calls.some(([msg]) => String(msg).includes('unreachable identity local::/var/orphaned-bucket-nobody-points-at: 5 rows'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });
  });

  // Review round 1 (CRITICAL): a config edit can change the NORMALIZED
  // identity string while still pointing at the SAME physical bucket/
  // directory. Rows recorded under the OLD string are unreachable (no
  // current config produces that key) but their objects physically sit in
  // the bucket the NEW identity is about to sweep — invisible to the NEW
  // identity's root query, and (once old enough) indistinguishable from
  // genuine orphan garbage. These prove the identity is deferred instead.
  describe('review round 1: coarse alias detection defers a physical-location alias instead of reclaiming it', () => {
    it('defers an S3 identity that coarsely aliases a stale/unreachable identity (a port-only difference normalizeStorageIdentity does not collapse)', async () => {
      const aliasedDestination = {
        id: 'cfg-alias',
        provider: 's3',
        providerConfig: { bucket: 'MyBucket', endpoint: 'nyc3.digitaloceanspaces.com' },
      };
      const newKey = normalizeStorageIdentity(aliasedDestination.provider, aliasedDestination.providerConfig);
      // A stale identity string (no current config produces it) that differs
      // from newKey only by an explicit port — same host+bucket physically.
      const staleKey = 's3::nyc3.digitaloceanspaces.com:9000::MyBucket';

      selectQueue.push([]); // unattributedRows
      selectQueue.push([aliasedDestination]); // destinations
      selectQueue.push([
        { storageIdentity: staleKey, count: 3 },
        { storageIdentity: newKey, count: 1 },
      ]); // identityUsage
      pushIdentity(); // retained/nullRows/retirements/capability all empty

      // A lone, manifest-only "snapshot" well past ORPHAN_WINDOW — under the
      // NORMAL (non-deferred) algorithm this would be reclaimed as abandoned
      // orphan garbage (no row, no retirement, too old to be a young orphan).
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      const old = new Date(Date.now() - 30 * DAY_MS);
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/OLDORPHAN/manifest.json', lastModified: old },
      ]);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await sweepUnreferencedBackupObjects();
        // Deferred -> today's algorithm marks EVERY listed manifest live ->
        // the lone manifest object is in the live set -> nothing deleted,
        // where the non-deferred algorithm would have reclaimed it.
        expect(fetchBackupObjectTextMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'snapshots/OLDORPHAN/manifest.json' }));
        expect(deleteBackupObjectKeysMock).not.toHaveBeenCalled();
        expect(result.deferredIdentities).toBe(1);
        expect(
          warn.mock.calls.some(([msg]) =>
            String(msg).includes(newKey) && String(msg).includes('aliases a stale/unreachable identity'),
          ),
        ).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it('does not defer a local destination because a stale identity\'s stored path resolves to the same directory (local destinations are swept per configuration)', async () => {
      const realDir = await mkdtemp(join(tmpdir(), 'breeze-gc-real-'));
      const linkPath = join(tmpdir(), `breeze-gc-link-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await symlink(realDir, linkPath, 'dir');

      const destinationViaSymlink = { id: 'cfg-link', provider: 'local', providerConfig: { path: linkPath } };
      const newKey = normalizeStorageIdentity('local', destinationViaSymlink.providerConfig);
      const staleKey = `local::${realDir}`;

      selectQueue.push([]); // unattributedRows
      selectQueue.push([destinationViaSymlink]); // destinations
      selectQueue.push([
        { storageIdentity: staleKey, count: 2 },
        { storageIdentity: newKey, count: 1 },
      ]); // identityUsage
      pushIdentity();
      rootListingMock.mockResolvedValueOnce([]);
      realpathCalls.length = 0;

      const result = await sweepUnreferencedBackupObjects();
      expect(result.deferredIdentities).toBe(0);
      expect(realpathCalls).not.toContain(linkPath);
      expect(realpathCalls).not.toContain(realDir);
    });

    it('does NOT defer an identity whose coarse signature does not match any unreachable identity', async () => {
      // Sanity control: the previous two tests' mechanism must not defer
      // EVERY identity — only ones that actually coarse-match something
      // unreachable. destination/identityKeyFor here shares nothing with the
      // 'local::/var/orphaned-bucket-nobody-points-at' unreachable key used
      // elsewhere in this file.
      selectQueue.push([]);
      selectQueue.push([destination]);
      selectQueue.push([
        { storageIdentity: identityKeyFor(destination), count: 1 },
        { storageIdentity: 'local::/var/totally-unrelated-stale-path', count: 4 },
      ]);
      pushIdentity();
      rootListingMock.mockResolvedValueOnce([]);

      const result = await sweepUnreferencedBackupObjects();
      expect(result.deferredIdentities).toBe(0);
      expect(result.unreachableIdentities).toBe(1);
    });

    it('escalates an alias deferral via captureException, not only console.warn (review round 2 follow-up 4)', async () => {
      const aliasedDestination = {
        id: 'cfg-alias',
        provider: 's3',
        providerConfig: { bucket: 'MyBucket', endpoint: 'nyc3.digitaloceanspaces.com' },
      };
      const newKey = normalizeStorageIdentity(aliasedDestination.provider, aliasedDestination.providerConfig);
      const staleKey = 's3::nyc3.digitaloceanspaces.com:9000::MyBucket';
      selectQueue.push([]);
      selectQueue.push([aliasedDestination]);
      selectQueue.push([{ storageIdentity: staleKey, count: 3 }, { storageIdentity: newKey, count: 1 }]);
      pushIdentity();
      rootListingMock.mockResolvedValueOnce([]);

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await sweepUnreferencedBackupObjects();
      } finally {
        warn.mockRestore();
      }
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
      const [err] = captureExceptionMock.mock.calls[0]!;
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain(newKey);
      expect(String((err as Error).message)).toContain('aliases a stale/unreachable identity');
    });
  });

  // A local destination's stored path is the agent's path on the device. The
  // sweep reads a local destination only from its own operator directory and
  // never resolves the stored path on the server, so that path can neither
  // defer nor block the sweep.
  describe('local destinations: the stored path is never resolved on the API server', () => {
    async function arrangeLocalIdentityWithReclaimableOrphan(storedPath: string) {
      const localDestination = { id: 'cfg-local', provider: 'local', providerConfig: { path: storedPath } };
      const key = normalizeStorageIdentity('local', localDestination.providerConfig);
      giveUp('OLDORPHAN');
      pushRunLevel([localDestination]);
      pushIdentity();
      selectQueue.push([], [], []); // no other destination's claims
      pushIssuedUntil('OLDORPHAN');
      fetchBackupObjectTextMock.mockResolvedValueOnce(manifestJson([]));
      rootListingMock.mockResolvedValueOnce([
        { key: 'snapshots/OLDORPHAN/manifest.json', lastModified: new Date(Date.now() - 30 * DAY_MS) },
      ]);
      deleteBackupObjectKeysMock.mockResolvedValueOnce({ deletedKeys: ['snapshots/OLDORPHAN/manifest.json'], failedKeys: [] });
      return key;
    }

    it('a realpath that fails for every path neither defers nor blocks a local destination', async () => {
      const storedPath = await mkdtemp(join(tmpdir(), 'breeze-gc-stored-'));
      await arrangeLocalIdentityWithReclaimableOrphan(storedPath);
      realpathFailWith = { code: 'EACCES' };
      realpathCalls.length = 0;

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).toHaveBeenCalled();
      expect(result.deferredIdentities).toBe(0);
      expect(result.blockedIdentities).toBe(0);
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(realpathCalls).not.toContain(storedPath);
    });

    it('a destination whose stored path does not exist on the API server is swept normally', async () => {
      const devicePath = join(tmpdir(), `breeze-gc-device-only-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await arrangeLocalIdentityWithReclaimableOrphan(devicePath);

      const result = await sweepUnreferencedBackupObjects();

      expect(deleteBackupObjectKeysMock).toHaveBeenCalled();
      expect(result.deferredIdentities).toBe(0);
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });

    it('a stale local identity string does not defer a current local destination', async () => {
      const storedPath = await mkdtemp(join(tmpdir(), 'breeze-gc-stored-'));
      const key = await arrangeLocalIdentityWithReclaimableOrphan(storedPath);
      const goneStaleKey = `local::${join(tmpdir(), `breeze-gc-gone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)}`;
      selectQueue[2] = [{ storageIdentity: key, count: 1 }, { storageIdentity: goneStaleKey, count: 4 }];
      realpathFailWith = { code: 'ELOOP' };

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let result;
      try {
        result = await sweepUnreferencedBackupObjects();
      } finally {
        warn.mockRestore();
      }

      expect(deleteBackupObjectKeysMock).toHaveBeenCalled();
      expect(result.deferredIdentities).toBe(0);
      expect(result.unreachableIdentities).toBe(1);
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });
  });

  // Review round 1: detectSuspiciousStorageIdentityCollisions previously
  // exempted 'local' entirely from its coarse-collision check, so two
  // CURRENT local configs whose paths are lexically different but resolve
  // (via a symlink) to the SAME physical directory were never caught —
  // each would see only its own retained snapshots and could delete the
  // other's live objects.
  describe('review round 1: local provider is now covered by the current-vs-current coarse collision check', () => {
    it('sweeps two current local configurations whose stored paths alias one directory each as its own destination', async () => {
      const realDir = await mkdtemp(join(tmpdir(), 'breeze-gc-real2-'));
      const linkPath = join(tmpdir(), `breeze-gc-link2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await symlink(realDir, linkPath, 'dir');

      const configReal = { id: 'cfg-real', provider: 'local', providerConfig: { path: realDir } };
      const configLink = { id: 'cfg-link', provider: 'local', providerConfig: { path: linkPath } };

      expect(normalizeStorageIdentity('local', configReal.providerConfig))
        .not.toBe(normalizeStorageIdentity('local', configLink.providerConfig));

      pushRunLevel([configReal, configLink]);
      rootListingMock.mockResolvedValue([]);
      realpathCalls.length = 0;

      const result = await sweepUnreferencedBackupObjects();

      // Each destination lists its own directory; neither stored path is resolved.
      expect(rootListingMock).toHaveBeenCalledTimes(2);
      expect(result.skippedIdentities).toBe(0);
      expect(realpathCalls).toEqual([]);
    });
  });
});

// normalizeStorageIdentity must collapse cosmetic differences between configs
// describing the SAME physical bucket, or two configs on one bucket split into
// two identities and cross-config deletion comes back via the back door.
describe('listedKeysProvablyAllLive layout-key guard (#6843 gap 4)', () => {
  function fingerprintLiveKeysBySnapshotId(keys: Set<string>) {
    const live = new ExactLiveKeySet(4096);
    for (const key of keys) live.add(key, key.endsWith('/layout.json') ? null : 'R');
    live.seal();
    return live.fingerprints;
  }
  // Unreachable through sweepUnreferencedBackupObjects today (every root's
  // layout key is marked live), so pinned directly: a LISTED layout.json that
  // is not live must defeat the skip even when the digests match.
  const manifestKey = 'snapshots/R/manifest.json';
  const layoutKey = 'snapshots/R/layout.json';
  const summaryWithLayout = () => ({
    manifestItem: null, newestMs: null, oldestMs: null, hasUnknownAge: false, bareItem: null, hasPathKeys: true,
    listedKeys: fingerprintLiveKeysBySnapshotId(new Set([manifestKey])).get('R')!,
    hasLayoutKey: true,
  });

  it('is false when layout.json was listed but is not in the live set', () => {
    const liveSet = new Set([manifestKey]);
    expect(listedKeysProvablyAllLive('R', summaryWithLayout(), liveSet, fingerprintLiveKeysBySnapshotId(liveSet))).toBe(false);
  });

  it('control: is true when the listed layout.json is live and the rest matches', () => {
    const liveSet = new Set([manifestKey, layoutKey]);
    expect(listedKeysProvablyAllLive('R', summaryWithLayout(), liveSet, fingerprintLiveKeysBySnapshotId(liveSet))).toBe(true);
  });
});

describe('normalizeStorageIdentity', () => {
  it('treats a blank S3 endpoint as identical to an explicit default AWS endpoint', () => {
    const blank = normalizeStorageIdentity('s3', { bucket: 'my-bucket' });
    const explicitGlobalDefault = normalizeStorageIdentity('s3', {
      bucket: 'my-bucket',
      endpoint: 'https://s3.amazonaws.com',
    });
    const explicitRegionalDefault = normalizeStorageIdentity('s3', {
      bucket: 'my-bucket',
      endpoint: 's3.us-west-2.amazonaws.com',
    });

    expect(blank).toBe(explicitGlobalDefault);
    expect(blank).toBe(explicitRegionalDefault);
  });

  it('treats an endpoint trailing slash and host case as cosmetic', () => {
    const withSlashAndMixedCase = normalizeStorageIdentity('s3', {
      bucket: 'my-bucket',
      endpoint: 'https://Minio.local:9000/',
    });
    const canonical = normalizeStorageIdentity('s3', {
      bucket: 'my-bucket',
      endpoint: 'https://minio.local:9000',
    });

    expect(withSlashAndMixedCase).toBe(canonical);
  });

  it('treats a scheme-less endpoint as identical to its https-schemed equivalent', () => {
    const schemeLess = normalizeStorageIdentity('s3', { bucket: 'my-bucket', endpoint: 'minio.local:9000' });
    const schemed = normalizeStorageIdentity('s3', { bucket: 'my-bucket', endpoint: 'https://minio.local:9000' });

    expect(schemeLess).toBe(schemed);
  });

  it('normalizes local provider paths (trailing slash, double slash, "." segments) via path.resolve', () => {
    const trailingSlash = normalizeStorageIdentity('local', { path: '/mnt/backups/' });
    const doubleSlash = normalizeStorageIdentity('local', { path: '/mnt//backups' });
    const dotSegment = normalizeStorageIdentity('local', { path: '/mnt/backups/./' });

    expect(trailingSlash).toBe(doubleSlash);
    expect(trailingSlash).toBe(dotSegment);
  });

  it('produces DIFFERENT identities for genuinely different buckets and hosts', () => {
    const bucketA = normalizeStorageIdentity('s3', { bucket: 'bucket-a', endpoint: 'https://minio.local:9000' });
    const bucketB = normalizeStorageIdentity('s3', { bucket: 'bucket-b', endpoint: 'https://minio.local:9000' });
    const differentHost = normalizeStorageIdentity('s3', { bucket: 'bucket-a', endpoint: 'https://other-host.local:9000' });
    const differentLocalPath = normalizeStorageIdentity('local', { path: '/mnt/backups' });

    expect(bucketA).not.toBe(bucketB);
    expect(bucketA).not.toBe(differentHost);
    expect(bucketA).not.toBe(differentLocalPath);
  });
});

// BACKUP_GC_MAX_DELETES_PER_RUN='' (unset-but-present, e.g. a templated .env)
// must behave as unset (default 2000), not as the explicit
// "0 = unlimited" convention: `Number('')` is 0 in JS, so without a trim+empty
// guard an accidentally-blank env var would silently disable the cap.
describe('resolveBackupGcMaxDeletesPerRun', () => {
  afterEach(() => {
    delete process.env.BACKUP_GC_MAX_DELETES_PER_RUN;
  });

  it('defaults to 2000 when unset', () => {
    delete process.env.BACKUP_GC_MAX_DELETES_PER_RUN;
    expect(resolveBackupGcMaxDeletesPerRun()).toBe(2000);
  });

  it('treats an empty string as unset, not as 0=unlimited', () => {
    process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '';
    expect(resolveBackupGcMaxDeletesPerRun()).toBe(2000);
  });

  it('treats a whitespace-only string as unset, not as 0=unlimited', () => {
    process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '   ';
    expect(resolveBackupGcMaxDeletesPerRun()).toBe(2000);
  });

  it('treats an explicit "0" as unlimited', () => {
    process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '0';
    expect(resolveBackupGcMaxDeletesPerRun()).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('parses a positive override', () => {
    process.env.BACKUP_GC_MAX_DELETES_PER_RUN = '500';
    expect(resolveBackupGcMaxDeletesPerRun()).toBe(500);
  });

  it('falls back to the default for a negative/NaN override', () => {
    process.env.BACKUP_GC_MAX_DELETES_PER_RUN = 'not-a-number';
    expect(resolveBackupGcMaxDeletesPerRun()).toBe(2000);
  });
});

describe('retention plan: the kept restore point and the version pass', () => {
  type Row = { id: string; expired: boolean; refused: boolean; readable: boolean };

  function seededRandom(seed: number): () => number {
    let x = seed >>> 0;
    return () => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return x / 4294967296;
    };
  }

  /** The earlier job: retire every expired row, then keep the newest maxVersions of the rest. */
  function referenceRetired(rows: Row[], maxVersions: number): Set<string> {
    const retired = new Set(rows.filter((r) => r.expired).map((r) => r.id));
    const left = rows.filter((r) => !r.expired);
    if (maxVersions >= 1 && left.length > maxVersions) for (const r of left.slice(maxVersions)) retired.add(r.id);
    return retired;
  }

  /**
   * Both passes as cleanupExpiredSnapshots plans them, with no hold, pin or
   * concurrent change: the age pass retires every expired row but the keeper;
   * the version pass runs over what is left, without a keeper the age pass
   * kept; a nominated keeper is refused by the per-row check.
   */
  function plannedRetired(rows: Row[], maxVersions: number): Set<string> {
    const keeper = retentionKeeperId(rows);
    const retired = new Set<string>();
    const keptAsLast = new Set<string>();
    for (const r of rows) {
      if (!r.expired || !r.readable) continue;
      if (r.id === keeper) keptAsLast.add(r.id);
      else retired.add(r.id);
    }
    const left = rows.filter((r) => !retired.has(r.id) && !keptAsLast.has(r.id));
    if (maxVersions >= 1 && left.length > maxVersions) {
      for (const r of versionPassCandidates(left, maxVersions)) {
        if (r.id !== keeper && r.readable) retired.add(r.id);
      }
    }
    return retired;
  }

  function generate(rand: () => number, opts: { refusedShare: number; unreadableShare: number }): { rows: Row[]; maxVersions: number } {
    const count = 1 + Math.floor(rand() * 10);
    const rows: Row[] = [];
    for (let i = 0; i < count; i++) {
      rows.push({
        id: `r${i}`,
        expired: rand() < 0.45,
        refused: rand() < opts.refusedShare,
        readable: rand() >= opts.unreadableShare,
      });
    }
    return { rows, maxVersions: Math.floor(rand() * 6) };
  }

  it('every row restorable: retires exactly what the earlier job retired, except an all-expired group keeps its newest row', () => {
    const rand = seededRandom(7);
    let allExpired = 0;
    let newestExpiredOlderLive = 0;
    for (let n = 0; n < 20_000; n++) {
      const { rows, maxVersions } = generate(rand, { refusedShare: 0, unreadableShare: 0 });
      const expected = referenceRetired(rows, maxVersions);
      if (rows.every((r) => r.expired)) {
        expected.delete(rows[0]!.id);
        allExpired++;
      } else if (rows[0]!.expired) {
        newestExpiredOlderLive++;
      }
      const actual = plannedRetired(rows, maxVersions);
      expect([...actual].sort(), JSON.stringify({ rows, maxVersions })).toEqual([...expected].sort());
    }
    expect(allExpired).toBeGreaterThan(100);
    expect(newestExpiredOlderLive).toBeGreaterThan(1000);
  });

  it('with failed and unreadable rows: a group that had a restorable row keeps one, and refused rows stay bounded', () => {
    const rand = seededRandom(11);
    for (let n = 0; n < 20_000; n++) {
      const { rows, maxVersions } = generate(rand, { refusedShare: 0.4, unreadableShare: 0.1 });
      const retired = plannedRetired(rows, maxVersions);
      const left = rows.filter((r) => !retired.has(r.id));
      const context = JSON.stringify({ rows, maxVersions });
      if (rows.some((r) => !r.refused && r.readable)) {
        expect(left.some((r) => !r.refused && r.readable), context).toBe(true);
      }
      // Readable refused rows left: at most maxVersions when a cap is set
      // (expired ones go with the age pass, the rest by position).
      if (maxVersions >= 1) {
        expect(left.filter((r) => r.refused && r.readable).length, context).toBeLessThanOrEqual(maxVersions);
      }
      // Unreadable rows are never retired.
      for (const r of rows) if (!r.readable) expect(retired.has(r.id), context).toBe(false);
    }
  });

  it('retentionKeeperId prefers the newest live restorable row, then the newest expired one, never a refused or unreadable row', () => {
    const row = (id: string, o: Partial<Row> = {}): Row => ({ id, expired: false, refused: false, readable: true, ...o });
    expect(retentionKeeperId([row('a', { expired: true }), row('b'), row('c')])).toBe('b');
    expect(retentionKeeperId([row('a', { expired: true }), row('b', { expired: true })])).toBe('a');
    expect(retentionKeeperId([row('a', { refused: true }), row('b', { readable: false }), row('c', { expired: true })])).toBe('c');
    expect(retentionKeeperId([row('a', { refused: true }), row('b', { readable: false })])).toBeNull();
    expect(retentionKeeperId([])).toBeNull();
  });

  it('versionPassCandidates: refused rows take no slot and are kept only inside the newest maxVersions rows', () => {
    const r = (id: string, refused = false) => ({ id, refused });
    const ids = (rows: { id: string }[]) => rows.map((x) => x.id);
    expect(ids(versionPassCandidates([r('a'), r('b'), r('c')], 2))).toEqual(['c']);
    expect(ids(versionPassCandidates([r('f1', true), r('f2', true), r('g3'), r('g4'), r('g5')], 2))).toEqual(['g5']);
    expect(ids(versionPassCandidates([r('g1'), r('f2', true), r('f3', true), r('f4', true)], 2))).toEqual(['f3', 'f4']);
    expect(ids(versionPassCandidates([r('f1', true), r('f2', true), r('f3', true), r('g4'), r('g5')], 2))).toEqual(['f3']);
  });
});

describe('snapshotsKeptPastExpiry for listed snapshots', () => {
  const dialect = new PgDialect();
  const ORG = 'org-1';
  const DAY = 24 * 60 * 60 * 1000;

  type Read = { innerJoined: boolean; where: unknown };
  let reads: Read[];
  let answers: unknown[][];

  beforeEach(() => {
    reads = [];
    answers = [];
    mockDb.select.mockImplementation(() => {
      const read: Read = { innerJoined: false, where: undefined };
      reads.push(read);
      const rows = answers.shift() ?? [];
      const obj: Record<string, unknown> = {
        from: () => obj,
        innerJoin: () => { read.innerJoined = true; return obj; },
        leftJoin: () => obj,
        where: (w: unknown) => { read.where = w; return obj; },
        orderBy: () => obj,
        limit: () => obj,
        then: (resolve: (v: unknown[]) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject),
      };
      return obj;
    });
  });

  afterEach(() => {
    mockDb.select.mockImplementation(() => chainable(selectQueue.shift() ?? []));
  });

  function historyRow(id: string, timestamp: Date, expiresAt: Date | null) {
    return {
      id, snapshotId: `${id}-provider`, timestamp, deviceId: 'd1', jobId: 'job-1', configId: 'c1',
      storageIdentity: 's3::e::b', keyLayout: 'legacy_flat', keyPrefix: null, backupType: 'file',
      integrityStatus: 'unattested_legacy', expiresAt, retention: null, attestation: null,
    };
  }

  function listedRow(id: string, timestamp: Date, expiresAt: Date | null) {
    return { id, deviceId: 'd1', configId: 'c1', timestamp, expiresAt };
  }

  it('reads no snapshot history when none of the listed snapshots has expired', async () => {
    const now = Date.now();

    const kept = await snapshotsKeptPastExpiry(ORG, ['d1'], [listedRow('s-live', new Date(now - DAY), new Date(now + DAY))]);

    expect(kept).toEqual({ restorePointIds: new Set(), completeIds: new Set() });
    expect(reads.some((r) => r.innerJoined)).toBe(false);
  });

  it('reads only the expired snapshot\'s device and configuration, and only rows that can decide its keeper', async () => {
    const now = Date.now();
    const listedAt = new Date(now - 40 * DAY);
    answers.push([historyRow('s-old', listedAt, new Date(now - DAY))]);

    const kept = await snapshotsKeptPastExpiry(ORG, ['d1'], [listedRow('s-old', listedAt, new Date(now - DAY))]);

    expect(kept).toEqual({ restorePointIds: new Set(['s-old']), completeIds: new Set() });
    const history = reads.find((r) => r.innerJoined)!;
    const query = dialect.sqlToQuery(history.where as never);
    expect(query.sql).toContain('"config_id"');
    expect(query.sql).toContain('"timestamp" >=');
    expect(query.params).toEqual(expect.arrayContaining(['c1']));
  });

  it('reports only a listed snapshot as kept', async () => {
    const now = Date.now();
    const listedAt = new Date(now - 40 * DAY);
    // A newer restorable snapshot that has also expired is the group's keeper.
    answers.push([
      historyRow('s-newer', new Date(now - 30 * DAY), new Date(now - DAY)),
      historyRow('s-old', listedAt, new Date(now - DAY)),
    ]);

    const kept = await snapshotsKeptPastExpiry(ORG, ['d1'], [listedRow('s-old', listedAt, new Date(now - DAY))]);

    expect(kept).toEqual({ restorePointIds: new Set(), completeIds: new Set() });
  });

  it('keeps every statement within the parameter limit for an organization with very many expired groups, and reports keepers from all of them', async () => {
    const now = Date.now();
    const GROUPS = 14_500;
    const listedAt = new Date(now - 40 * DAY);
    const expiredAt = new Date(now - DAY);
    const listed = Array.from({ length: GROUPS }, (_, i) => ({
      id: `s-${i}`, deviceId: `d-${i}`, configId: `c-${i}`, timestamp: listedAt, expiresAt: expiredAt,
    }));
    const deviceIds = listed.map((row) => row.deviceId);
    // Each statement answers with the history of the groups it names: the listed row, its keeper.
    mockDb.select.mockImplementation(() => {
      const read: Read = { innerJoined: false, where: undefined };
      reads.push(read);
      const obj: Record<string, unknown> = {
        from: () => obj,
        innerJoin: () => { read.innerJoined = true; return obj; },
        leftJoin: () => obj,
        where: (w: unknown) => { read.where = w; return obj; },
        orderBy: () => obj,
        limit: () => obj,
        then: (resolve: (v: unknown[]) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve().then(() => {
          const params = new Set(dialect.sqlToQuery(read.where as never).params);
          return listed.filter((row) => params.has(row.configId)).map((row) => ({
            ...historyRow(row.id, listedAt, expiredAt), deviceId: row.deviceId, configId: row.configId,
          }));
        }).then(resolve, reject),
      };
      return obj;
    });

    const kept = await snapshotsKeptPastExpiry(ORG, deviceIds, listed);

    const statements = reads.filter((r) => r.innerJoined).map((r) => dialect.sqlToQuery(r.where as never));
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) expect(statement.params.length).toBeLessThanOrEqual(65_535);
    expect(kept.restorePointIds.size).toBe(GROUPS);
  });
});
