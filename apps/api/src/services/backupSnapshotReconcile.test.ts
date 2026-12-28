import { v4Fixture } from './backupManifestSource.testFixture';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Observe actual inflater output before the reader checks its chunk budget.
let onDecoded: ((bytes: number) => void) | undefined;
vi.mock('node:zlib', async original => {
  const zlib = await original<typeof import('node:zlib')>();
  return { ...zlib, crc32(chunk: Buffer, seed: number) {
    onDecoded?.(chunk.length);
    return zlib.crc32(chunk, seed);
  } };
});

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_ORG_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CONFIG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/**
 * Every WHERE predicate the service builds, in issue order.
 *
 * Recorded because the drizzle operators are mocked into inert plain objects:
 * without capturing them, deleting `eq(backupConfigs.orgId, …)` — Defence 1 —
 * or the site-scope `inArray(backupJobs.deviceId, …)` changes nothing the
 * suite can see. Site scope in particular has NO RLS backstop (it is an
 * app-layer-only axis), so a test that cannot see the predicate cannot claim
 * the isolation holds.
 */
const whereArgs: unknown[] = [];

/** All recorded predicates, serialized — for substring assertions. */
function wherePredicates(): string[] {
  return whereArgs.map((arg) => JSON.stringify(arg));
}

/**
 * A drizzle chain stand-in: every builder method returns the same
 * promise-shaped object, so `.from(...).where(...).limit(1)` and a bare
 * `.from(...)` both await to the same rows.
 */
function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'orderBy', 'leftJoin']) {
    chain[method] = vi.fn((...args: unknown[]) => {
      if (method === 'where') whereArgs.push(args[0]);
      return Object.assign(Promise.resolve(resolvedValue), chain);
    });
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));

const snapshotIdClaims = vi.hoisted(() => ({
  foreign: new Set<string>(),
  live: new Set<string>(),
  currentJobs: new Map<string, string>(),
  // #7081: the key root recorded on each id's reservation.
  roots: new Map<string, { keyLayout: string; keyPrefix: string | null }>(),
}));
vi.mock('./backupSnapshotIdReservations', () => ({
  loadSnapshotIdClaims: vi.fn(async () => ({
    foreign: new Set(snapshotIdClaims.foreign),
    live: new Set(snapshotIdClaims.live),
    currentJobs: new Map(snapshotIdClaims.currentJobs),
    roots: new Map(snapshotIdClaims.roots),
  })),
}));

vi.mock('../db', () => ({
  db: { select: (...args: unknown[]) => selectMock(...(args as [])) },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../db/schema', () => ({
  backupConfigs: {
    id: 'backup_configs.id',
    orgId: 'backup_configs.org_id',
    provider: 'backup_configs.provider',
    providerConfig: 'backup_configs.provider_config',
  },
  backupJobs: {
    id: 'backup_jobs.id',
    orgId: 'backup_jobs.org_id',
    deviceId: 'backup_jobs.device_id',
    configId: 'backup_jobs.config_id',
    status: 'backup_jobs.status',
    snapshotId: 'backup_jobs.snapshot_id',
    startedAt: 'backup_jobs.started_at',
    completedAt: 'backup_jobs.completed_at',
    createdAt: 'backup_jobs.created_at',
    errorLog: 'backup_jobs.error_log',
  },
  backupSnapshots: {
    id: 'backup_snapshots.id',
    jobId: 'backup_snapshots.job_id',
    orgId: 'backup_snapshots.org_id',
    snapshotId: 'backup_snapshots.snapshot_id',
    storageIdentity: 'backup_snapshots.storage_identity',
    keyLayout: 'backup_snapshots.key_layout',
    keyPrefix: 'backup_snapshots.key_prefix',
  },
  backupSnapshotRetirements: {
    id: 'backup_snapshot_retirements.id',
    storageIdentity: 'backup_snapshot_retirements.storage_identity',
    snapshotId: 'backup_snapshot_retirements.snapshot_id',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ op: 'and', args }),
  eq: (a: unknown, b: unknown) => ({ op: 'eq', a, b }),
  inArray: (a: unknown, b: unknown) => ({ op: 'inArray', a, b }),
  isNull: (a: unknown) => ({ op: 'isNull', a }),
}));

vi.mock('../jobs/backupRetention', () => ({
  // Faithful enough for these tests: identity is provider + endpoint + bucket
  // (or local path), deliberately excluding any configured prefix.
  normalizeStorageIdentity: (provider: string, cfg: Record<string, unknown>) =>
    `${provider}::${cfg.endpoint ?? ''}::${cfg.bucket ?? cfg.path ?? ''}`,
}));

const listBackupObjectsUnderPrefixMock = vi.fn();
const fetchBackupObjectTextMock = vi.fn();
// #6843: reconcile must stream the destination listing (iterateBackupObjectsUnderPrefix)
// rather than collect it into one array (listBackupObjectsUnderPrefix) — the same
// full-bucket materialization #6834 removed from the GC sweep. By default this
// adapter delegates to listBackupObjectsUnderPrefixMock and re-yields its
// resolved array as a single page, so the large existing body of
// `listBackupObjectsUnderPrefixMock.mockResolvedValue([...])` fixtures below
// keeps working unchanged. Tests that need to prove genuine multi-page
// streaming set their own `iterateBackupObjectsUnderPrefixMock.mockImplementation`.
const iterateBackupObjectsUnderPrefixMock = vi.fn();
// #11233: reconcile reads each manifest as a stream. Unless a test sets its
// own implementation, the stream carries whatever fetchBackupObjectTextMock
// answers for the key, so the `fetchBackupObjectTextMock.mockResolvedValue(
// manifest(...))` fixtures below keep working unchanged.
const openBackupObjectStreamMock = vi.fn();
vi.mock('./backupSnapshotStorage', () => ({
  BACKUP_SNAPSHOT_ROOT_DIR: 'snapshots',
  BACKUP_SNAPSHOT_MANIFEST_KEY: 'manifest.json',
  backupSnapshotRootPrefix: () => 'snapshots',
  backupSnapshotManifestKey: (id: string) => `snapshots/${id}/manifest.json`,
  listBackupObjectsUnderPrefix: (...args: unknown[]) =>
    listBackupObjectsUnderPrefixMock(...(args as [])),
  iterateBackupObjectsUnderPrefix: (...args: unknown[]) => {
    const override = iterateBackupObjectsUnderPrefixMock.getMockImplementation();
    if (override) return override(...(args as []));
    return (async function* () {
      const items = await listBackupObjectsUnderPrefixMock(...(args as []));
      if (items && items.length > 0) yield items;
    })();
  },
  fetchBackupObjectText: (...args: unknown[]) => fetchBackupObjectTextMock(...(args as [])),
  openBackupObjectStream: async (...args: unknown[]) => {
    if (openBackupObjectStreamMock.getMockImplementation()) return openBackupObjectStreamMock(...(args as []));
    return Readable.from([Buffer.from(String(await fetchBackupObjectTextMock(...(args as []))))]);
  },
  MANIFEST_FETCH_MAX_BYTES: 200 * 1024 * 1024,
  MANIFEST_STREAM_MAX_BYTES: 2 * 1024 * 1024 * 1024,
  isBackupObjectNotFound: (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
  isBackupObjectTooLarge: (err: Error) => err.name === 'BackupObjectTooLargeError',
}));

vi.mock('./backupAutoSlice', () => ({ canReconcileSnapshotSql: () => 'can_reconcile' }));

const applyBackupCommandResultToJobMock = vi.fn();
vi.mock('./backupResultPersistence', () => ({
  applyBackupCommandResultToJob: (...args: unknown[]) =>
    applyBackupCommandResultToJobMock(...(args as [])),
  // D18 W01 review fix: reconcile's late-result-fenced check now imports
  // this shared pattern instead of a hand-copied regex.
  LATE_RESULT_FENCE_REASON_PATTERN: /publish_lease_expired|base_retired/,
}));

const recordSnapshotFileIndexMock = vi.fn();
vi.mock('./backupMetrics', () => ({
  recordSnapshotFileIndex: (...args: unknown[]) => recordSnapshotFileIndexMock(...(args as [])),
}));

const captureExceptionMock = vi.fn();
const captureMessageMock = vi.fn();
vi.mock('./sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
  captureMessage: (...args: unknown[]) => captureMessageMock(...(args as [])),
}));

import {
  BackupReconcileError,
  RECONCILE_INLINE_INDEX_MAX_CHARS,
  reconcileOrphanedBackupSnapshots,
} from './backupSnapshotReconcile';

const CONFIG_ROW = {
  id: CONFIG_ID,
  provider: 's3',
  providerConfig: { bucket: 'customer-bucket', endpoint: '', accessKey: 'AK', secretKey: 'SK' },
};

function manifest(snapshotId: string, files = 2) {
  return JSON.stringify({
    id: snapshotId,
    timestamp: '2026-08-01T10:15:00Z',
    size: 300,
    files: Array.from({ length: files }, (_, i) => ({
      sourcePath: `C:/data/file-${i}.txt`,
      backupPath: `snapshots/${snapshotId}/files/path_0/file-${i}.txt.gz`,
      size: 150,
      modTime: '2026-08-01T09:00:00-07:00',
    })),
  });
}

/**
 * Queue the `db.select()` results in the order the service issues them:
 *  1. the caller's backup_configs row
 *  2. backup_snapshots claim lookup   (system scope, skipped when no snapshots)
 *  3. backup_jobs claim lookup        (system scope, skipped when no snapshots)
 *  4. every backup_configs row        (system scope, shared-destination check)
 *  5. backup_snapshot_retirements lookup (D18 W01, skipped when no snapshots)
 *  6. unattributed backup_jobs        (lazy — only if a time-window candidate exists)
 *  7. backup_snapshots rows for those jobs
 */
function queueSelects(rowSets: unknown[][]) {
  selectMock.mockReset();
  whereArgs.length = 0;
  for (const rows of rowSets) {
    selectMock.mockReturnValueOnce(chainMock(rows) as any);
  }
  selectMock.mockImplementation(() => chainMock([]) as any);
}

/** The five selects a run issues before any time-window work. */
function baseSelects(claimJobs: unknown[] = [], restorable: unknown[] = [], otherConfigs?: unknown[], retirements: unknown[] = []) {
  return [
    [CONFIG_ROW],
    restorable,
    claimJobs,
    otherConfigs ?? [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    retirements,
  ];
}

function claimingJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    canReconcile: true,
    orgId: ORG_ID,
    deviceId: DEVICE_ID,
    configId: CONFIG_ID,
    status: 'failed',
    createdAt: new Date('2026-08-01T08:00:00Z'),
    snapshotId: 'snap-1',
    ...overrides,
  };
}

function oneManifest(snapshotId = 'snap-1', writtenAt = '2026-08-01T10:20:00Z') {
  listBackupObjectsUnderPrefixMock.mockResolvedValue([
    { key: `snapshots/${snapshotId}/manifest.json`, lastModified: new Date(writtenAt) },
  ]);
}

describe('reconcileOrphanedBackupSnapshots', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    whereArgs.length = 0;
    listBackupObjectsUnderPrefixMock.mockReset();
    iterateBackupObjectsUnderPrefixMock.mockReset();
    fetchBackupObjectTextMock.mockReset();
    openBackupObjectStreamMock.mockReset();
    applyBackupCommandResultToJobMock.mockReset();
    applyBackupCommandResultToJobMock.mockResolvedValue({
      applied: true,
      snapshotDbId: 'snap-db-1',
      providerSnapshotId: 'x',
    });
    // D18 W01 (§3.4): reconcile now refuses to adopt a manifest older than
    // half the (9-day default) orphan window. This suite's fixtures all use
    // manifest lastModified times around 2026-08-01 — pin "now" a couple
    // hours later so none of them spuriously trip that new refusal; the
    // dedicated orphan-window tests below set their own explicit ages.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['2026-08-01T06:59:59.999Z', false],
    ['2026-08-01T07:00:00Z', true],
    [null, true],
  ] as const)('checks an exact claim created at 08:00 against manifest write time %s', async (time, allowed) => {
    queueSelects(baseSelects([claimingJob()]));
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: time && new Date(time) },
    ]);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
    expect(result.candidates[0]).toMatchObject({ adopted: allowed, skipReason: allowed ? null : 'no-matching-job' });
    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it('refuses a config the caller org does not own', async () => {
    queueSelects([[]]);

    await expect(
      reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID })
    ).rejects.toMatchObject({ code: 'config_not_found' });
    expect(listBackupObjectsUnderPrefixMock).not.toHaveBeenCalled();
  });

  it('rejects a provider that cannot be enumerated', async () => {
    queueSelects([[{ ...CONFIG_ROW, provider: 'azure_blob' }]]);

    await expect(
      reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID })
    ).rejects.toBeInstanceOf(BackupReconcileError);
    expect(listBackupObjectsUnderPrefixMock).not.toHaveBeenCalled();
  });

  it('never adopts an id still reserved to a live backup, and refuses one reserved to another org', async () => {
    oneManifest('snap-1');
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects(baseSelects([claimingJob({ status: 'running' })]));
    snapshotIdClaims.live.add('snap-1');
    try {
      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
      expect(result.adopted).toBe(0);
      expect(result.candidates[0]).toMatchObject({ snapshotId: 'snap-1', skipReason: 'reserved-for-active-backup' });
    } finally {
      snapshotIdClaims.live.clear();
    }

    oneManifest('snap-1');
    queueSelects(baseSelects([claimingJob()]));
    snapshotIdClaims.foreign.add('snap-1');
    try {
      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
      expect(result.candidates[0]).toMatchObject({ skipReason: 'claimed-by-another-organization' });
    } finally {
      snapshotIdClaims.foreign.clear();
    }
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it('adopts a snapshot the job already recorded mid-run', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
      { key: 'snapshots/snap-1/files/a.gz', lastModified: new Date('2026-08-01T10:19:00Z') },
    ]);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects([
      [CONFIG_ROW],
      [], // no backup_snapshots row → not restorable yet
      [claimingJob()],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.snapshotsInStorage).toBe(1);
    expect(result.adopted).toBe(1);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      snapshotId: 'snap-1',
      matchedBy: 'job-snapshot-id',
      jobId: 'job-1',
      adopted: true,
      fileCount: 2,
      size: 300,
    });

    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledTimes(1);
    const call = applyBackupCommandResultToJobMock.mock.calls[0]![0];
    expect(call).toMatchObject({
      jobId: 'job-1',
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      resultStatus: 'completed',
      source: 'reconcile',
    });
    expect(call.result.snapshot.files).toHaveLength(2);
    expect(call.result.metadata.storagePrefix).toBe('snapshots/snap-1');
  });

  describe('manifest larger than the whole-object fetch cap (#11233)', () => {
    const MiB = 1024 * 1024;
    const MANIFEST_KEY = 'snapshots/snap-1/manifest.json';

    // Serves MANIFEST_KEY as an object of `size` bytes with each storage entry
    // point's real size check: the whole-object text fetch refuses it over its
    // maxBytes, the stream refuses it over its own cap and otherwise yields
    // `chunks` lazily, so the test never holds the manifest either.
    function serveManifest(size: number, chunks: () => Iterable<Buffer>) {
      fetchBackupObjectTextMock.mockImplementation(async (input: { key: string; maxBytes?: number }) => {
        throw Object.assign(new Error(`Object ${input.key} is ${size} bytes, exceeding the ${input.maxBytes}-byte fetch cap`), {
          name: 'BackupObjectTooLargeError',
        });
      });
      openBackupObjectStreamMock.mockImplementation(async (input: { key: string; maxBytes: number }) => {
        if (input.key !== MANIFEST_KEY) throw new Error(`unexpected stream of ${input.key}`);
        if (size > input.maxBytes) throw new Error(`Object ${input.key} is ${size} bytes, exceeding the ${input.maxBytes}-byte fetch cap`);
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

    const entry = (i: number) => JSON.stringify({
      sourcePath: `C:/data/file-${i}.txt`,
      backupPath: `snapshots/snap-1/files/path_0/file-${i}.txt.gz`,
      size: 150,
      modTime: '2026-08-01T09:00:00-07:00',
    });

    function adoptionSelects() {
      queueSelects([
        [CONFIG_ROW],
        [],
        [claimingJob()],
        [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
      ]);
    }

    it.each([false, true])('manifest characterization v4=%s', async segmented => {
      oneManifest('snap-1');
      adoptionSelects();
      const logical = Buffer.from(manifest('snap-1') + '\n');
      const fixture = v4Fixture('snap-1', logical, 2);
      const bytes = segmented ? fixture.root : logical;
      const seen: Buffer[] = [];
      openBackupObjectStreamMock.mockImplementation(async ({ key }) => Readable.from((function* () {
        const data = key === MANIFEST_KEY ? bytes : fixture.segments.get(key)!;
        seen.push(data);
        yield data;
      })()));
      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
      expect(result.candidates[0]).toMatchObject({ adopted: true, skipReason: null });
      const { result: adopted } = applyBackupCommandResultToJobMock.mock.calls[0]![0];
      expect(adopted.filesBackedUp).toBe(2);
      expect(adopted.snapshot.files).toHaveLength(2);
      expect(adopted.metadata.manifestFormatVersion).toBe(segmented ? 4 : undefined);
      expect(seen).toEqual(segmented ? [bytes, ...fixture.segments.values()] : [bytes]);
      expect(openBackupObjectStreamMock).toHaveBeenCalledWith(expect.objectContaining({ key: MANIFEST_KEY, maxBytes: 2 ** 31 }));
    });

    it.each([false, true])('reads coverage separately from the command result (v4=%s)', async segmented => {
      const { openManifestSource } = await import('./backupManifestSource');
      const { readReconcileManifest } = await import('./backupSnapshotReconcile');
      const logical = Buffer.from(JSON.stringify({ ...JSON.parse(manifest('snap-1')), coverageKind: 'seed_checkpoint' }));
      const fixture = v4Fixture('snap-1', logical, 2);
      const source = await openManifestSource({
        open: async key => Readable.from([key === MANIFEST_KEY ? (segmented ? fixture.root : logical) : fixture.segments.get(key)!]),
      }, 'snap-1');
      const parsed = await readReconcileManifest({ snapshotId: 'snap-1', manifest: source, matchedBy: 'job-snapshot-id' });
      expect(parsed.coverageKind).toBe('seed_checkpoint');
      expect(parsed.result).not.toHaveProperty('coverageKind');
      expect(parsed.result.snapshot).not.toHaveProperty('coverageKind');
    });

    it('never adopts an over-budget v4 manifest', async ({ onTestFinished }) => {
      onTestFinished(() => { vi.unstubAllEnvs(); });
      vi.stubEnv('BACKUP_MANIFEST_MAX_DECODED_BYTES', '1');
      oneManifest('snap-1');
      adoptionSelects();
      const { root, segments } = v4Fixture('snap-1', Buffer.from(manifest('snap-1')), 2);
      openBackupObjectStreamMock.mockImplementation(async ({ key }) =>
        Readable.from([key === MANIFEST_KEY ? root : segments.get(key)!]));
      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
      expect(result.candidates[0]).toMatchObject({ adopted: false, skipReason: 'manifest-unreadable' });
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    });

    it('reports a missing v4 segment as manifest-unreadable and adopts nothing', async () => {
      oneManifest('snap-1');
      adoptionSelects();
      const { root, segments } = v4Fixture('snap-1', Buffer.from(manifest('snap-1')), 2);
      openBackupObjectStreamMock.mockImplementation(async ({ key }) => {
        if (key === MANIFEST_KEY) return Readable.from([root]);
        throw Object.assign(new Error('missing segment'), { code: 'ENOENT' });
      });
      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
      expect(result.candidates[0]).toMatchObject({ adopted: false, skipReason: 'manifest-unreadable' });
      expect(openBackupObjectStreamMock.mock.calls.map(([input]) => input.key)).toEqual([MANIFEST_KEY, ...segments.keys()]);
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    });

    it('adopts a snapshot whose manifest is over 200 MiB, with the entry listed past the old cap', async () => {
      oneManifest('snap-1');
      adoptionSelects();
      const size = 200 * MiB + MiB;
      serveManifest(size, () => padded(
        size,
        `{"id":"snap-1","timestamp":"2026-08-01T10:15:00Z","size":300,"formatVersion":2,"files":[${entry(0)}`,
        `,${entry(1)}]}`,
      ));

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(result.candidates[0]).toMatchObject({ snapshotId: 'snap-1', adopted: true, fileCount: 2, size: 300, skipReason: null });
      expect(result.adopted).toBe(1);
      const call = applyBackupCommandResultToJobMock.mock.calls[0]![0];
      expect(call.result).toMatchObject({ filesBackedUp: 2, bytesBackedUp: 300 });
      expect(call.result.snapshot).toMatchObject({ id: 'snap-1', timestamp: '2026-08-01T10:15:00Z', formatVersion: 2 });
      expect(call.result.snapshot.files.map((f: { sourcePath: string }) => f.sourcePath)).toEqual(['C:/data/file-0.txt', 'C:/data/file-1.txt']);
      expect(call.result.metadata.fileIndexInlineDroppedEntries).toBeUndefined();
      expect(recordSnapshotFileIndexMock).not.toHaveBeenCalled();
      expect(openBackupObjectStreamMock).toHaveBeenCalledWith(expect.objectContaining({ key: MANIFEST_KEY, maxBytes: 2 * 1024 * MiB }));
    }, 60_000);

    it('declines adoption on excessive nesting outside files', async () => {
      oneManifest('snap-1');
      adoptionSelects();
      fetchBackupObjectTextMock.mockResolvedValue(
        `${manifest('snap-1').slice(0, -1)},"extra":${'['.repeat(32)}${']'.repeat(32)}}`,
      );
      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
      expect(result.candidates[0]).toMatchObject({ adopted: false, skipReason: 'manifest-unreadable' });
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    });

    it('reports a manifest whose stream drops partway as manifest-unreadable and adopts nothing', async () => {
      oneManifest('snap-1');
      adoptionSelects();
      serveManifest(200 * MiB + MiB, function* () {
        yield Buffer.from(`{"id":"snap-1","files":[${entry(0)}`);
        throw new Error('connection reset');
      });

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(result.candidates[0]).toMatchObject({ adopted: false, skipReason: 'manifest-unreadable' });
      expect(result.candidates[0]!.error).toContain('connection reset');
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    });

    it.each([false, true])('adopts a file list past the inline budget without the inline list, counting every entry, as an agent result that dropped it (v4=%s)', async segmented => {
      oneManifest('snap-1');
      adoptionSelects();
      const pad = 'x'.repeat(200);
      const own = 'snapshots/snap-1/files/';
      const files = Array.from({ length: Math.ceil(RECONCILE_INLINE_INDEX_MAX_CHARS / 200) + 1_000 }, (_, i) => ({
        sourcePath: `/data/${pad}/file-${i}`,
        backupPath: i % 3 === 0 ? `snapshots/snap-0/files/data/file-${i}.gz` : `${own}data/file-${i}.gz`,
        size: 10,
      }));
      const logical = JSON.stringify({ id: 'snap-1', size: 4_242, files });
      if (segmented) {
        const { root, segments } = v4Fixture('snap-1', Buffer.from(logical), files.length);
        openBackupObjectStreamMock.mockImplementation(async ({ key }) => Readable.from([key === MANIFEST_KEY ? root : segments.get(key)!]));
      } else {
        fetchBackupObjectTextMock.mockResolvedValue(logical);
      }

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(result.candidates[0]).toMatchObject({ adopted: true, fileCount: files.length, size: 4_242 });
      const call = applyBackupCommandResultToJobMock.mock.calls[0]![0];
      const referenced = files.filter((f) => !f.backupPath.startsWith(own)).length;
      expect(call.result).toMatchObject({
        filesBackedUp: files.length,
        bytesBackedUp: 4_242,
        referencedFiles: referenced,
        referencedBytes: referenced * 10,
      });
      expect(call.result.snapshot.files).toBeUndefined();
      expect(call.result.metadata.fileIndexInlineDroppedEntries).toBe(files.length);
      expect(call.result.metadata.manifestFormatVersion).toBe(segmented ? 4 : undefined);
      expect(recordSnapshotFileIndexMock).toHaveBeenCalledWith('inline_dropped', 'dropped');
    }, 60_000);
  });

  // #6843: reconcile must never materialize the whole destination listing —
  // it has to fold a MULTI-PAGE stream (as the real S3/local listers page)
  // directly into the manifest-bearing-snapshot map, never assuming a single
  // array. Before the fix, reconcile called listBackupObjectsUnderPrefix (the
  // array collector) and this test's second page would simply never be
  // fetched/considered by the production code path under test.
  it('folds a multi-page listing stream without materializing it as one array', async () => {
    listBackupObjectsUnderPrefixMock.mockRejectedValue(
      new Error('reconcile must not call the array-collecting listBackupObjectsUnderPrefix'),
    );
    iterateBackupObjectsUnderPrefixMock.mockImplementation(async function* () {
      yield [{ key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') }];
      yield [{ key: 'snapshots/snap-2/manifest.json', lastModified: new Date('2026-08-01T10:21:00Z') }];
    });
    fetchBackupObjectTextMock.mockImplementation((input: { key: string }) => {
      const id = input.key.includes('snap-1') ? 'snap-1' : 'snap-2';
      return Promise.resolve(manifest(id));
    });
    queueSelects(baseSelects());

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(listBackupObjectsUnderPrefixMock).not.toHaveBeenCalled();
    expect(result.snapshotsInStorage).toBe(2);
    expect(result.candidates.map((c) => c.snapshotId).sort()).toEqual(['snap-1', 'snap-2']);
  });

  // --- cross-tenant negatives ------------------------------------------------

  it('refuses to adopt a snapshot recorded by ANOTHER org\u2019s job', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    queueSelects([
      [CONFIG_ROW],
      [],
      // Visible only because the claim lookup runs in a system db context —
      // under the caller's own RLS this row would be invisible and the
      // snapshot would look unclaimed.
      [
        {
          id: 'job-other',
          orgId: OTHER_ORG_ID,
          deviceId: 'device-other',
          status: 'failed',
          snapshotId: 'snap-1',
        },
      ],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(0);
    expect(result.candidates[0]).toMatchObject({
      snapshotId: 'snap-1',
      skipReason: 'claimed-by-another-organization',
      jobId: null,
      adopted: false,
    });
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    expect(fetchBackupObjectTextMock).not.toHaveBeenCalled();
  });

  it('refuses to re-adopt a snapshot that is already ANOTHER org\u2019s restore point', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    queueSelects([
      [CONFIG_ROW],
      [{ snapshotId: 'snap-1', orgId: OTHER_ORG_ID }],
      [],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.candidates[0]).toMatchObject({
      skipReason: 'claimed-by-another-organization',
      adopted: false,
    });
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it('disables time-window matching when another org targets the same bucket', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    queueSelects([
      [CONFIG_ROW],
      [],
      [], // unclaimed by any job anywhere
      [
        { orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig },
        // Same bucket + endpoint, different tenant.
        {
          orgId: OTHER_ORG_ID,
          provider: 's3',
          providerConfig: { bucket: 'customer-bucket', endpoint: '', prefix: 'other' },
        },
      ],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.sharedDestination).toBe(true);
    expect(result.candidates[0]).toMatchObject({
      skipReason: 'shared-destination-ambiguous',
      adopted: false,
    });
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    // The unattributed-job lookup must not even run — nothing is attributable.
    expect(wherePredicates().some((p) => p.includes('backup_jobs.config_id'))).toBe(false);
  });

  it('treats a bucket shared via an equivalent-but-different endpoint as shared', async () => {
    // normalizeStorageIdentity only canonicalises the default AWS endpoint, so
    // two orgs on the same Wasabi bucket via different regional hostnames get
    // different identities. A coarse provider+bucket backstop must still catch
    // it — a false "not shared" is a cross-tenant adoption.
    oneManifest();
    queueSelects(
      baseSelects([], [], [
        { orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig },
        {
          orgId: OTHER_ORG_ID,
          provider: 's3',
          providerConfig: { bucket: 'Customer-Bucket', endpoint: 'https://s3.us-east-2.wasabisys.com' },
        },
      ])
    );

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.sharedDestination).toBe(true);
    expect(result.candidates[0]!.skipReason).toBe('shared-destination-ambiguous');
  });

  it('still adopts an EXACT snapshot-id match on a shared destination', async () => {
    // The doc promises exact matches keep working when the bucket is shared —
    // they are unambiguous. Without this, reconcile could be silently disabled
    // for every shared-bucket tenant and nothing would notice.
    oneManifest();
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects(
      baseSelects([claimingJob()], [], [
        { orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig },
        {
          orgId: OTHER_ORG_ID,
          provider: 's3',
          providerConfig: { bucket: 'customer-bucket', endpoint: '' },
        },
      ])
    );

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.sharedDestination).toBe(true);
    expect(result.adopted).toBe(1);
  });

  it('refuses a claiming job that belongs to a different destination', async () => {
    // The claim lookup is destination-blind (it must see other tenants), so the
    // config check is per-candidate. Adopting here would stamp the restore
    // point with a config whose bucket does not hold the objects.
    oneManifest();
    queueSelects(baseSelects([claimingJob({ configId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })]));

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.candidates[0]!.skipReason).toBe('job-on-another-config');
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it.each([
    ['first publisher', {}, '08:10', true],
    ['older than both', {}, '06:59', false],
    ['different device', {deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'}, '08:10', false],
    ['different config', {configId: 'ffffffff-ffff-4fff-8fff-ffffffffffff'}, '08:10', false],
  ] as const)('checks resumed ids against their earliest matching job (%s)', async (_, changes, time, allowed) => {
    oneManifest('snap-1', `2026-08-01T${time}:00Z`);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects(baseSelects([
      claimingJob({id: 'resume', createdAt: new Date('2026-08-01T11:00:00Z')}),
      claimingJob(changes),
    ]));
    const result = await reconcileOrphanedBackupSnapshots({orgId: ORG_ID, configId: CONFIG_ID});
    expect(result.candidates[0]).toMatchObject({adopted: allowed, skipReason: allowed ? null : 'no-matching-job'});
    if (allowed) expect(applyBackupCommandResultToJobMock.mock.calls[0]![0].jobId).toBe('resume');
    else expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it('prefers the newest job when a journal resume left two rows on one snapshot id', async () => {
    // A resumed run reuses the SAME snapshot id under a NEW backup_jobs row,
    // and mid-run registration records it on both — so duplicates are now a
    // normal outcome, not a corruption. Scan order must not decide the winner.
    oneManifest();
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects(
      baseSelects([
        claimingJob({ id: 'job-newer', createdAt: new Date('2026-08-01T09:00:00Z') }),
        claimingJob({ id: 'job-older', createdAt: new Date('2026-08-01T07:00:00Z') }),
      ])
    );

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(1);
    expect(applyBackupCommandResultToJobMock.mock.calls[0]![0].jobId).toBe('job-newer');
  });

  it('prefers the job a server-issued id is currently reserved to over a higher-ranked one', async () => {
    // After another job took an unfinished id over, the earlier job still
    // carries the id but may no longer publish it.
    oneManifest();
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    snapshotIdClaims.currentJobs.set('snap-1', 'job-older');
    try {
      queueSelects(
        baseSelects([
          claimingJob({ id: 'job-newer', createdAt: new Date('2026-08-01T09:00:00Z') }),
          claimingJob({ id: 'job-older', createdAt: new Date('2026-08-01T07:00:00Z') }),
        ])
      );
      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
      expect(result.adopted).toBe(1);
      expect(applyBackupCommandResultToJobMock.mock.calls[0]![0].jobId).toBe('job-older');
    } finally {
      snapshotIdClaims.currentJobs.clear();
    }
  });

  it('refuses a snapshot ANOTHER org also claims, even when one of our own jobs claims it too', async () => {
    // The dedupe keeps one winner per snapshot id. Consulting only the winner
    // would let a same-org job mask a foreign claim and hand another tenant's
    // snapshot to whoever happens to run reconcile.
    oneManifest();
    queueSelects(
      baseSelects([
        claimingJob({ id: 'job-ours', createdAt: new Date('2026-08-01T09:00:00Z') }),
        claimingJob({
          id: 'job-theirs',
          orgId: OTHER_ORG_ID,
          configId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          createdAt: new Date('2026-08-01T07:00:00Z'),
        }),
      ])
    );

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(0);
    expect(result.candidates[0]!.skipReason).toBe('claimed-by-another-organization');
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it('prefers a claim on THIS destination over a newer one on a sibling config', async () => {
    // A customer who deletes and recreates a config against the same bucket can
    // leave two same-org jobs on one snapshot id (a journal resume keys on
    // provider identity, not configId). Picking purely by recency would skip
    // the snapshot as job-on-another-config.
    oneManifest();
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects(
      baseSelects([
        claimingJob({
          id: 'job-other-config',
          configId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          createdAt: new Date('2026-08-01T10:00:00Z'),
        }),
        claimingJob({ id: 'job-this-config', createdAt: new Date('2026-08-01T07:00:00Z') }),
      ])
    );

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(1);
    expect(applyBackupCommandResultToJobMock.mock.calls[0]![0].jobId).toBe('job-this-config');
  });

  it('adopts a half-written completed job that never got its restore point', async () => {
    // Adoption is not atomic: the job UPDATE commits before the
    // backup_snapshots insert. A crash between them leaves a completed job with
    // no restore point, which must stay recoverable rather than being locked
    // out as "already completed" forever.
    oneManifest();
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects(baseSelects([claimingJob({ status: 'completed' })]));

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(1);
    expect(applyBackupCommandResultToJobMock.mock.calls[0]![0].source).toBe('reconcile');
  });

  it('adopts a half-written completed_with_errors job the same way (#5396)', async () => {
    oneManifest();
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects(baseSelects([claimingJob({ status: 'completed_with_errors' })]));

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(1);
    expect(applyBackupCommandResultToJobMock.mock.calls[0]![0].source).toBe('reconcile');
  });

  it('does not adopt onto a device outside a site-restricted caller\u2019s sites', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    queueSelects([
      [CONFIG_ROW],
      [],
      [claimingJob()],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({
      orgId: ORG_ID,
      configId: CONFIG_ID,
      allowedDeviceIds: ['some-other-device'],
    });

    expect(result.adopted).toBe(0);
    expect(result.candidates[0]!.skipReason).toBe('no-matching-job');
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  // --- time-window attribution ----------------------------------------------

  describe.each(['job-snapshot-id', 'time-window'])('seed refusals by %s', matchedBy => {
    describe.each([true, false])('lost auto-slice result (preview=%s)', dryRun => {
      it.each([
        ['seed_checkpoint', 'seed-checkpoint'],
        ['selection_complete', 'seed-series-job'],
        [undefined, null],
      ] as const)('only adopts an ordinary manifest (coverage %s)', async (coverageKind, skipReason) => {
        oneManifest();
        const job = claimingJob({
          snapshotId: matchedBy === 'job-snapshot-id' ? 'snap-1' : null,
          canReconcile: true, seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0, seedSliceKind: 'reconcile',
          startedAt: new Date('2026-08-01T08:00:00Z'), completedAt: new Date('2026-08-01T11:00:00Z'),
        });
        const claims = matchedBy === 'job-snapshot-id' ? baseSelects([job]) : [...baseSelects(), [job], []];
        queueSelects([...claims, [{ id: 'base', keyLayout: 'legacy_flat', keyPrefix: null }]]);
        fetchBackupObjectTextMock.mockResolvedValue(JSON.stringify({
          ...JSON.parse(manifest('snap-1')), baseSnapshotId: 'previous', coverageKind,
        }));
        const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID, dryRun });
        const adopted = !dryRun && skipReason === null;
        expect(result.candidates[0]).toMatchObject({ matchedBy, skipReason, adopted });
        expect(applyBackupCommandResultToJobMock).toHaveBeenCalledTimes(Number(adopted));
        if (adopted) {
          expect(applyBackupCommandResultToJobMock.mock.calls[0]![0]).toMatchObject({
            source: 'reconcile', result: { snapshot: { id: 'snap-1', baseSnapshotId: 'previous' } },
          });
        }
        expect(selectMock).toHaveBeenNthCalledWith(matchedBy === 'job-snapshot-id' ? 3 : 6,
          expect.objectContaining({ canReconcile: 'can_reconcile' }));
      });
    });

    it.each([
      [undefined, null, null],
      [undefined, 'series', 'job-not-adoptable'],
      ['seed_checkpoint', null, 'seed-checkpoint'],
      ['seed_checkpoint', 'series', 'seed-checkpoint'],
      ['selection_complete', 'series', 'seed-series-job'],
      ['selection_complete', null, 'seed-series-job'],
    ] as const)('%s, series=%s, reason=%s', async (coverageKind, seedSeriesId, skipReason) => {
      for (const dryRun of [true, false]) {
        oneManifest();
        const job = claimingJob({
          canReconcile: !seedSeriesId, seedSeriesId, startedAt: new Date('2026-08-01T08:00:00Z'), completedAt: new Date('2026-08-01T11:00:00Z'),
        });
        queueSelects(matchedBy === 'job-snapshot-id' ? baseSelects([job]) : [...baseSelects(), [job], []]);
        fetchBackupObjectTextMock.mockResolvedValue(JSON.stringify({ ...JSON.parse(manifest('snap-1')), coverageKind }));
        const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID, dryRun });
        const adopted = !dryRun && skipReason === null;
        expect(result.candidates[0]).toMatchObject({ matchedBy, skipReason, adopted });
        expect(applyBackupCommandResultToJobMock).toHaveBeenCalledTimes(Number(adopted));
      }
    });
  });

  it('adopts an unclaimed snapshot into the single job whose run window covers it', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-legacy/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-legacy', 3));
    queueSelects([
      [CONFIG_ROW],
      [],
      [],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
      [], // D18 W01: backup_snapshot_retirements lookup -- none retired
      [
        {
          id: 'job-legacy',
          canReconcile: true,
          deviceId: DEVICE_ID,
          startedAt: new Date('2026-08-01T08:00:00Z'),
          completedAt: new Date('2026-08-01T11:00:00Z'),
          createdAt: new Date('2026-08-01T08:00:00Z'),
        },
      ],
      [], // none of those jobs already own a restore point
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(1);
    expect(result.candidates[0]).toMatchObject({
      matchedBy: 'time-window',
      jobId: 'job-legacy',
      adopted: true,
      fileCount: 3,
    });
  });

  it('refuses to guess when two jobs could have produced the snapshot', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-legacy/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    queueSelects([
      [CONFIG_ROW],
      [],
      [],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
      [], // D18 W01: backup_snapshot_retirements lookup -- none retired
      [
        {
          id: 'job-a',
          deviceId: DEVICE_ID,
          startedAt: new Date('2026-08-01T08:00:00Z'),
          completedAt: new Date('2026-08-01T11:00:00Z'),
          createdAt: new Date('2026-08-01T08:00:00Z'),
        },
        {
          id: 'job-b',
          deviceId: 'device-2',
          startedAt: new Date('2026-08-01T09:00:00Z'),
          completedAt: new Date('2026-08-01T12:00:00Z'),
          createdAt: new Date('2026-08-01T09:00:00Z'),
        },
      ],
      [],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.candidates[0]!.skipReason).toBe('ambiguous-job-match');
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it('skips a snapshot written outside every job window', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-legacy/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    queueSelects([
      [CONFIG_ROW],
      [],
      [],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
      [
        {
          id: 'job-old',
          deviceId: DEVICE_ID,
          startedAt: new Date('2026-07-01T08:00:00Z'),
          completedAt: new Date('2026-07-01T09:00:00Z'),
          createdAt: new Date('2026-07-01T08:00:00Z'),
        },
      ],
      [],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.candidates[0]!.skipReason).toBe('no-matching-job');
  });

  describe('request work budget', () => {
    const ids = Array.from({ length: 8 }, (_, i) => `snap-${i}`);
    const request = { orgId: ORG_ID, configId: CONFIG_ID };

    function setup(count: number, segmented: boolean) {
      const objects = new Map<string, Buffer>();
      const snapshots = ids.slice(0, count);
      queueSelects(baseSelects(snapshots.map(snapshotId => claimingJob({ id: snapshotId, snapshotId }))));
      listBackupObjectsUnderPrefixMock.mockResolvedValue(snapshots.map(snapshotId => {
        const key = `snapshots/${snapshotId}/manifest.json`;
        if (segmented) {
          // Two inflater chunks (16 KiB and the tail) in one valid part.
          const { root, segments } = v4Fixture(snapshotId, Buffer.from(manifest(snapshotId).padEnd(20_000)), 2);
          objects.set(key, root);
          for (const [part, data] of segments) objects.set(part, data);
        } else {
          objects.set(key, snapshotId === 'snap-0'
            ? Buffer.from(JSON.stringify({ id: snapshotId, baseSnapshotId: 'gone', files: [] }))
            : Buffer.from(manifest(snapshotId)));
        }
        return { key, lastModified: new Date('2026-08-01T10:00:00Z') };
      }));
      openBackupObjectStreamMock.mockImplementation(async ({ key }) => Readable.from([objects.get(key)!]));
    }

    function opened() {
      return openBackupObjectStreamMock.mock.calls.filter(([{ key }]) => key.endsWith('/manifest.json')).length;
    }

    it.each([
      { name: 'unknown string', value: 'future_kind' },
      { name: 'number', value: 1 },
      { name: 'null', value: null },
      { name: 'object', value: {} },
      { name: 'oversized string', value: 'x'.repeat(4097) },
    ])('refuses coverageKind ($name) without spending the adoption limit', async ({ value }) => {
      for (const dryRun of [true, false]) {
        setup(2, false);
        openBackupObjectStreamMock.mockResolvedValueOnce(Readable.from([Buffer.from(JSON.stringify({
          ...JSON.parse(manifest('snap-0')), coverageKind: value,
        }))]));
        const result = await reconcileOrphanedBackupSnapshots({ ...request, dryRun, limit: 1 });
        expect(result).toMatchObject({
          skippedByReason: { 'invalid-coverage-kind': 1 },
          candidates: [
            { snapshotId: 'snap-0', adopted: false, skipReason: 'invalid-coverage-kind' },
            { snapshotId: 'snap-1', adopted: !dryRun, skipReason: null },
          ],
        });
        expect(applyBackupCommandResultToJobMock).toHaveBeenCalledTimes(Number(!dryRun));
      }
    });

    it.each([false, true])('single objects only spend the adoption limit on success (dryRun=%s)', async dryRun => {
      setup(3, false);
      const result = await reconcileOrphanedBackupSnapshots({ ...request, dryRun, limit: 1 });
      expect(opened()).toBe(dryRun ? 3 : 2);
      expect(result).not.toHaveProperty('budgetExhausted');
      expect(result).toMatchObject({
        adopted: dryRun ? 0 : 1, remaining: dryRun ? 0 : 1, skipped: 1, skippedByReason: { 'base-missing': 1 },
        candidates: [
          { snapshotId: 'snap-0', adopted: false, skipReason: 'base-missing', fileCount: null },
          { snapshotId: 'snap-1', adopted: !dryRun, skipReason: null, fileCount: 2, size: 300 },
          { snapshotId: 'snap-2', adopted: false, skipReason: dryRun ? null : 'limit-reached', fileCount: dryRun ? 2 : null },
        ],
      });
    });

    it.each([false, true])('cuts the second v4 read at the shared deadline (dryRun=%s)', async dryRun => {
      setup(ids.length, true);
      vi.stubEnv('BACKUP_RECONCILE_TIME_BUDGET_MS', '3');
      let decoded = 0;
      onDecoded = bytes => {
        decoded += bytes;
        vi.setSystemTime(Date.now() + 1);
      };
      const result = await reconcileOrphanedBackupSnapshots({ ...request, dryRun, limit: ids.length });
      expect({ opened: opened(), decoded }).toEqual({ opened: 2, decoded: 20_000 + 16_384 });
      expect(result).toMatchObject({
        budgetExhausted: true, remaining: 6, adopted: dryRun ? 0 : 1, skippedByReason: { 'manifest-unreadable': 1 },
      });
      expect(result.candidates[1]).toMatchObject({ snapshotId: 'snap-1', skipReason: 'manifest-unreadable', adopted: false });
      expect(applyBackupCommandResultToJobMock.mock.calls.map(([input]) => input.jobId)).toEqual(dryRun ? [] : ['snap-0']);
    });

    it('reports a deadline cut even on the last candidate', async () => {
      setup(1, true);
      vi.stubEnv('BACKUP_RECONCILE_TIME_BUDGET_MS', '1');
      onDecoded = () => vi.setSystemTime(Date.now() + 1);
      const result = await reconcileOrphanedBackupSnapshots(request);
      expect(result).toMatchObject({
        budgetExhausted: true, remaining: 0, adopted: 0, skippedByReason: { 'manifest-unreadable': 1 },
      });
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    });

    it.each([false, true])('charges v4 reads even without a successful write (dryRun=%s)', async dryRun => {
      setup(ids.length, true);
      applyBackupCommandResultToJobMock.mockResolvedValue({ applied: true, snapshotDbId: null });
      const result = await reconcileOrphanedBackupSnapshots({ ...request, dryRun, limit: 2 });
      expect(opened()).toBe(2);
      expect(result).toMatchObject({ budgetExhausted: true, remaining: 6, adopted: 0, skipped: dryRun ? 0 : 2 });
      if (!dryRun) expect(result.skippedByReason).toEqual({ 'adoption-failed': 2 });
      expect(applyBackupCommandResultToJobMock).toHaveBeenCalledTimes(dryRun ? 0 : 2);
    });

    afterEach(() => {
      onDecoded = undefined;
      vi.unstubAllEnvs();
    });
  });

  // --- listing hygiene, dry run, limits, manifest integrity -----------------

  it('ignores prefixes with no manifest and nested manifest.json objects', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      // In-flight/abandoned upload: no manifest yet.
      { key: 'snapshots/snap-partial/files/a.gz', lastModified: new Date('2026-08-01T10:00:00Z') },
      // Customer data that merely happens to be called manifest.json.
      {
        key: 'snapshots/snap-1/files/path_0/manifest.json',
        lastModified: new Date('2026-08-01T10:00:00Z'),
      },
    ]);
    queueSelects([[CONFIG_ROW], [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }]]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.snapshotsInStorage).toBe(0);
    expect(result.candidates).toEqual([]);
  });

  it('reports what a dry run would adopt without writing anything', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    queueSelects([
      [CONFIG_ROW],
      [],
      [claimingJob()],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({
      orgId: ORG_ID,
      configId: CONFIG_ID,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.adopted).toBe(0);
    expect(result.candidates[0]).toMatchObject({ jobId: 'job-1', fileCount: 2, adopted: false });
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it('caps adoptions at the per-call limit and reports the remainder', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:00:00Z') },
      { key: 'snapshots/snap-2/manifest.json', lastModified: new Date('2026-08-01T11:00:00Z') },
    ]);
    fetchBackupObjectTextMock.mockImplementation((input: any) =>
      Promise.resolve(manifest(input.key.split('/')[1]))
    );
    queueSelects([
      [CONFIG_ROW],
      [],
      [
        claimingJob(),
        claimingJob({ id: 'job-2', snapshotId: 'snap-2' }),
      ],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({
      orgId: ORG_ID,
      configId: CONFIG_ID,
      limit: 1,
    });

    expect(result.adopted).toBe(1);
    expect(result.remaining).toBe(1);
    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledTimes(1);
    // Oldest-written first, so snap-1 is the one adopted.
    expect(applyBackupCommandResultToJobMock.mock.calls[0]![0].jobId).toBe('job-1');
    expect(result.candidates.find((c) => c.snapshotId === 'snap-2')!.skipReason).toBe('limit-reached');
  });

  it('refuses a manifest that declares a different snapshot id', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-somewhere-else'));
    queueSelects([
      [CONFIG_ROW],
      [],
      [claimingJob()],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(0);
    expect(result.candidates[0]!.skipReason).toBe('manifest-unreadable');
    expect(result.candidates[0]!.error).toContain('snap-somewhere-else');
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it('drops an unparseable file mtime instead of failing the whole adoption', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    fetchBackupObjectTextMock.mockResolvedValue(
      JSON.stringify({
        id: 'snap-1',
        timestamp: '2026-08-01T10:15:00Z',
        files: [
          { sourcePath: 'C:/a.txt', backupPath: 'snapshots/snap-1/files/a.txt.gz', size: 1, modTime: 'garbage' },
          {
            sourcePath: 'C:/b.txt',
            backupPath: 'snapshots/snap-1/files/b.txt.gz',
            size: 2,
            modTime: '2026-08-01T09:00:00Z',
          },
        ],
      })
    );
    queueSelects([
      [CONFIG_ROW],
      [],
      [claimingJob()],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(1);
    const files = applyBackupCommandResultToJobMock.mock.calls[0]![0].result.snapshot.files;
    expect(files).toHaveLength(2);
    expect(files[0].modTime).toBeUndefined();
    expect(files[1].modTime).toBe('2026-08-01T09:00:00Z');
    // size falls back to the sum of the file sizes when the manifest omits it.
    expect(applyBackupCommandResultToJobMock.mock.calls[0]![0].result.bytesBackedUp).toBe(3);
  });

  it('reports a job that went terminal underneath the adoption instead of claiming success', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    applyBackupCommandResultToJobMock.mockResolvedValue({
      applied: false,
      snapshotDbId: null,
      providerSnapshotId: 'snap-1',
    });
    queueSelects([
      [CONFIG_ROW],
      [],
      [claimingJob({ status: 'running' })],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(0);
    expect(result.candidates[0]).toMatchObject({ adopted: false, skipReason: 'job-not-adoptable' });
  });

  it('skips a snapshot whose owning job is cancelled', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    queueSelects([
      [CONFIG_ROW],
      [],
      [claimingJob({ status: 'cancelled' })],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.candidates[0]!.skipReason).toBe('job-not-adoptable');
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  it('reports an already-restorable snapshot in the caller\u2019s own org as a no-op', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') },
    ]);
    queueSelects([
      [CONFIG_ROW],
      [{ snapshotId: 'snap-1', orgId: ORG_ID }],
      [],
      [{ orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig }],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.candidates[0]!.skipReason).toBe('already-restorable');
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
  });

  // --- the SQL-level filters the tenancy claims actually rest on -----------
  //
  // These predicates are the only thing standing between one tenant and
  // another's data on the site-scope axis (RLS does not defend site scope), so
  // they are asserted directly rather than inferred from returned rows — a
  // mock that ignores WHERE would otherwise pass with the filters deleted.

  it('scopes the destination lookup to the caller org', async () => {
    oneManifest();
    queueSelects(baseSelects([claimingJob()]));
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));

    await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    const configPredicate = wherePredicates()[0]!;
    expect(configPredicate).toContain('backup_configs.org_id');
    expect(configPredicate).toContain(ORG_ID);
    expect(configPredicate).toContain(CONFIG_ID);
  });

  it('scopes the time-window job lookup by org, config, site devices and status', async () => {
    oneManifest('snap-legacy');
    queueSelects([
      ...baseSelects(),
      [
        {
          id: 'job-legacy',
          deviceId: 'device-in',
          startedAt: new Date('2026-08-01T08:00:00Z'),
          completedAt: new Date('2026-08-01T11:00:00Z'),
          createdAt: new Date('2026-08-01T08:00:00Z'),
        },
      ],
      [],
    ]);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-legacy'));

    await reconcileOrphanedBackupSnapshots({
      orgId: ORG_ID,
      configId: CONFIG_ID,
      allowedDeviceIds: ['device-in'],
    });

    const jobPredicate = wherePredicates().find((p) => p.includes('backup_jobs.config_id'));
    expect(jobPredicate).toBeDefined();
    expect(jobPredicate).toContain('backup_jobs.org_id');
    expect(jobPredicate).toContain(ORG_ID);
    expect(jobPredicate).toContain(CONFIG_ID);
    // Site scope — no RLS backstop, so this predicate is load-bearing.
    expect(jobPredicate).toContain('backup_jobs.device_id');
    expect(jobPredicate).toContain('device-in');
    // Never attribute to a snapshot-bearing or non-dispatched job.
    expect(jobPredicate).toContain('isNull');
    expect(jobPredicate).toContain('running');
    expect(jobPredicate).toContain('failed');
    expect(jobPredicate).not.toContain('pending');
  });

  it('issues no job query at all when a site-restricted caller can see no devices', async () => {
    oneManifest('snap-legacy');
    queueSelects(baseSelects());

    const result = await reconcileOrphanedBackupSnapshots({
      orgId: ORG_ID,
      configId: CONFIG_ID,
      allowedDeviceIds: [],
    });

    expect(result.candidates[0]!.skipReason).toBe('no-matching-job');
    expect(wherePredicates().some((p) => p.includes('backup_jobs.config_id'))).toBe(false);
  });

  // --- time-window boundaries ----------------------------------------------

  it.each([
    ['before job creation despite an earlier start', '2026-08-01T08:30:00Z', false, '2026-08-01T10:00:00Z'],
    ['inside the leading skew', '2026-08-01T07:01:00Z', true],
    ['outside the leading skew', '2026-08-01T06:59:00Z', false],
    ['inside the trailing skew', '2026-08-01T11:59:00Z', true],
    ['outside the trailing skew', '2026-08-01T12:01:00Z', false],
  ])('write time %s is %s', async (_label, writtenAt, shouldAdopt, createdAt = '2026-08-01T08:00:00Z') => {
    oneManifest('snap-legacy', writtenAt);
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-legacy'));
    queueSelects([
      ...baseSelects(),
      [
        {
          id: 'job-legacy',
          canReconcile: true,
          deviceId: DEVICE_ID,
          startedAt: new Date('2026-08-01T08:00:00Z'),
          completedAt: new Date('2026-08-01T11:00:00Z'),
          createdAt: new Date(createdAt),
        },
      ],
      [],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(shouldAdopt ? 1 : 0);
  });

  it('caps an open-ended window so a long-hung job cannot claim a recent snapshot', async () => {
    // A `running` job has no completedAt. Treating "now" as the end would let a
    // job that hung months ago adopt anything written since.
    oneManifest('snap-legacy', new Date().toISOString());
    queueSelects([
      ...baseSelects(),
      [
        {
          id: 'job-hung',
          deviceId: DEVICE_ID,
          startedAt: new Date('2026-01-01T00:00:00Z'),
          completedAt: null,
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
      [],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.candidates[0]!.skipReason).toBe('no-matching-job');
  });

  it('never attributes two snapshots to the same job', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-a/manifest.json', lastModified: new Date('2026-08-01T09:00:00Z') },
      { key: 'snapshots/snap-b/manifest.json', lastModified: new Date('2026-08-01T09:10:00Z') },
    ]);
    fetchBackupObjectTextMock.mockImplementation((input: any) =>
      Promise.resolve(manifest(input.key.split('/')[1]))
    );
    queueSelects([
      ...baseSelects(),
      [
        {
          id: 'job-only',
          canReconcile: true,
          deviceId: DEVICE_ID,
          startedAt: new Date('2026-08-01T08:00:00Z'),
          completedAt: new Date('2026-08-01T11:00:00Z'),
          createdAt: new Date('2026-08-01T08:00:00Z'),
        },
      ],
      [],
    ]);

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(1);
    expect(result.candidates.find((c) => c.snapshotId === 'snap-b')!.skipReason).toBe(
      'no-matching-job'
    );
  });

  it('skips a snapshot whose manifest has no last-modified time', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-legacy/manifest.json', lastModified: null },
    ]);
    queueSelects(baseSelects());

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.candidates[0]!.skipReason).toBe('no-matching-job');
  });

  // --- failure reporting ----------------------------------------------------

  it('reports a failed adoption WRITE as adoption-failed, not manifest-unreadable, and escalates it', async () => {
    // The manifest read fine. Mislabelling a DB failure as a storage problem
    // sends the operator to inspect a bucket that is perfectly healthy — and
    // the job row may already be terminal with no restore point, which is
    // #3006 recurring inside its own fix.
    oneManifest();
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    applyBackupCommandResultToJobMock.mockRejectedValue(new Error('statement timeout'));
    queueSelects(baseSelects([claimingJob()]));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(0);
    expect(result.candidates[0]).toMatchObject({
      skipReason: 'adoption-failed',
      error: 'statement timeout',
      adopted: false,
    });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('does not count an adoption whose restore-point row never came back', async () => {
    oneManifest();
    fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
    applyBackupCommandResultToJobMock.mockResolvedValue({
      applied: true,
      snapshotDbId: null,
      providerSnapshotId: 'snap-1',
    });
    queueSelects(baseSelects([claimingJob()]));

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(0);
    expect(result.candidates[0]!.skipReason).toBe('adoption-failed');
  });

  it('counts skips by reason so a run that recovered nothing is visible', async () => {
    listBackupObjectsUnderPrefixMock.mockResolvedValue([
      { key: 'snapshots/snap-a/manifest.json', lastModified: new Date('2026-08-01T09:00:00Z') },
      { key: 'snapshots/snap-b/manifest.json', lastModified: new Date('2026-08-01T09:10:00Z') },
    ]);
    queueSelects(
      baseSelects([], [], [
        { orgId: ORG_ID, provider: 's3', providerConfig: CONFIG_ROW.providerConfig },
        { orgId: OTHER_ORG_ID, provider: 's3', providerConfig: { bucket: 'customer-bucket', endpoint: '' } },
      ])
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

    expect(result.adopted).toBe(0);
    expect(result.remaining).toBe(0);
    expect(result.skipped).toBe(2);
    expect(result.skippedByReason).toEqual({ 'shared-destination-ambiguous': 2 });
    // Unattributable customer data no rerun will ever clear — must be loud.
    expect(captureMessageMock).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('surfaces an unreadable destination as a typed error', async () => {
    listBackupObjectsUnderPrefixMock.mockRejectedValue(new Error('AccessDenied'));
    queueSelects([[CONFIG_ROW]]);

    await expect(
      reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID })
    ).rejects.toMatchObject({ code: 'destination_unreadable' });
  });

  // #6843: the listing is now a MULTI-PAGE stream — a failure partway
  // through (page 1 succeeds, page 2's continuation fetch/directory read
  // fails) must surface exactly like an immediate listing failure, not leak
  // a partial manifest-bearing-snapshot map forward into the DB comparison.
  it('surfaces a listing failure that occurs mid-stream (after an earlier page already yielded) as the same typed error', async () => {
    iterateBackupObjectsUnderPrefixMock.mockImplementation(async function* () {
      yield [{ key: 'snapshots/snap-1/manifest.json', lastModified: new Date('2026-08-01T10:20:00Z') }];
      throw new Error('connection reset mid-listing');
    });
    queueSelects([[CONFIG_ROW]]);

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID })
      ).rejects.toMatchObject({ code: 'destination_unreadable' });
    } finally {
      error.mockRestore();
    }
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'connection reset mid-listing' }),
    );
  });

  describe('D18 W01 -- retired/orphan-age/base-missing/late-result-fenced refusals', () => {
    it('refuses to adopt a retired snapshot id', async () => {
      oneManifest('RETIRED-1');
      queueSelects(baseSelects([], [], undefined, [{ snapshotId: 'RETIRED-1' }]));

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      const candidate = result.candidates.find((c) => c.snapshotId === 'RETIRED-1');
      expect(candidate?.skipReason).toBe('retired');
      expect(candidate?.adopted).toBe(false);
    });

    it('refuses to adopt a manifest older than half the orphan window', async () => {
      // Half the 9-day default is 4.5 days; system time is pinned at
      // 2026-08-01T12:00:00Z (this describe's beforeEach) -- a manifest from
      // 2026-07-25 is well past that.
      listBackupObjectsUnderPrefixMock.mockResolvedValue([
        { key: 'snapshots/OLD-ORPHAN/manifest.json', lastModified: new Date('2026-07-25T00:00:00Z') },
      ]);
      queueSelects(baseSelects());

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      const candidate = result.candidates.find((c) => c.snapshotId === 'OLD-ORPHAN');
      expect(candidate?.skipReason).toBe('orphan-too-old-for-adoption');
    });

    it('refuses to adopt a manifest whose declared base has no live, unretired row', async () => {
      oneManifest('HAS-MISSING-BASE');
      fetchBackupObjectTextMock.mockResolvedValue(
        JSON.stringify({ id: 'HAS-MISSING-BASE', baseSnapshotId: 'gone-base', files: [] })
      );
      queueSelects([
        ...baseSelects([claimingJob({ snapshotId: 'HAS-MISSING-BASE' })]),
        [], // base-existence lookup: no live row for 'gone-base'
      ]);

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      const candidate = result.candidates.find((c) => c.snapshotId === 'HAS-MISSING-BASE');
      expect(candidate?.skipReason).toBe('base-missing');
      expect(candidate?.adopted).toBe(false);
    });

    it('refuses to adopt a job whose late result was already fenced (publish_lease_expired/base_retired)', async () => {
      oneManifest('FENCED-JOB-SNAP');
      queueSelects(
        baseSelects([
          claimingJob({
            snapshotId: 'FENCED-JOB-SNAP',
            status: 'failed',
            errorLog: 'base_retired: late result rejected — its dedupe base was reclaimed before this result arrived',
          }),
        ])
      );

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      const candidate = result.candidates.find((c) => c.snapshotId === 'FENCED-JOB-SNAP');
      expect(candidate?.skipReason).toBe('late-result-fenced');
      expect(candidate?.adopted).toBe(false);
    });
  });

  describe('per key root (#7081)', () => {
    const PREFIXED_CONFIG_ROW = { ...CONFIG_ROW, providerConfig: { ...CONFIG_ROW.providerConfig, prefix: 'orgB' } };
    const P_ROOT = { keyLayout: 'prefixed_flat', keyPrefix: 'orgB' };
    const LEGACY_ROOT = { keyLayout: 'legacy_flat', keyPrefix: null };

    /** Every listing sees exactly the keys under its own `<prefix>/`; each listed prefix is recorded. */
    const listed: string[] = [];
    function bucket(keys: string[], writtenAt = '2026-08-01T10:20:00Z') {
      listed.length = 0;
      iterateBackupObjectsUnderPrefixMock.mockImplementation((input: { prefix: string }) => (async function* () {
        listed.push(input.prefix);
        const page = keys
          .filter((key) => key.startsWith(`${input.prefix}/`))
          .map((key) => ({ key, lastModified: new Date(writtenAt) }));
        if (page.length > 0) yield page;
      })());
    }
    const listedPrefixes = () => [...listed];
    function prefixedSelects(claimJobs: unknown[]) {
      return [
        [PREFIXED_CONFIG_ROW],
        [],
        claimJobs,
        [{ orgId: ORG_ID, provider: 's3', providerConfig: PREFIXED_CONFIG_ROW.providerConfig }],
        [],
      ];
    }

    afterEach(() => {
      snapshotIdClaims.roots.clear();
    });

    it('lists the prefixed root and the legacy root for a destination with a prefix', async () => {
      bucket([]);
      queueSelects([[PREFIXED_CONFIG_ROW]]);

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(listedPrefixes().sort()).toEqual(['orgB/snapshots', 'snapshots']);
      expect(result.snapshotsInStorage).toBe(0);
    });

    it('lists only the legacy root for a destination without a prefix', async () => {
      bucket([]);
      queueSelects([[CONFIG_ROW]]);

      await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(listedPrefixes()).toEqual(['snapshots']);
    });

    it('lists only the legacy root, and warns, when the stored prefix is invalid', async () => {
      bucket([]);
      queueSelects([[{ ...CONFIG_ROW, providerConfig: { ...CONFIG_ROW.providerConfig, prefix: 'a//b' } }]]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
        expect(listedPrefixes()).toEqual(['snapshots']);
        expect(warn.mock.calls.some(([msg]) => String(msg).includes('invalid key prefix'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it('adopts an orphan found under the prefixed root whose reservation records that root, reading it there', async () => {
      bucket(['orgB/snapshots/snap-1/manifest.json']);
      snapshotIdClaims.roots.set('snap-1', P_ROOT);
      fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
      queueSelects(prefixedSelects([claimingJob()]));

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(result.adopted).toBe(1);
      expect(fetchBackupObjectTextMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'orgB/snapshots/snap-1/manifest.json' }));
      const call = applyBackupCommandResultToJobMock.mock.calls[0]![0];
      // The row's columns carry the root; helper-style storagePrefix metadata is not set.
      expect(call.result.metadata.storagePrefix).toBeUndefined();
      expect(call.result.metadata.reconciledFromStorage).toBe(true);
    });

    it.each([
      ['no reservation', null],
      ['a reservation under the legacy root', LEGACY_ROOT],
      ['a reservation under another prefix', { keyLayout: 'prefixed_flat', keyPrefix: 'other' }],
    ])('refuses an orphan found under the prefixed root with %s', async (_name, root) => {
      bucket(['orgB/snapshots/snap-1/manifest.json']);
      if (root) snapshotIdClaims.roots.set('snap-1', root);
      fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
      queueSelects(prefixedSelects([claimingJob()]));

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(result.adopted).toBe(0);
      expect(result.candidates[0]).toMatchObject({ snapshotId: 'snap-1', skipReason: 'key-root-mismatch' });
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    });

    it('refuses an orphan found under the legacy root whose reservation records a prefixed root', async () => {
      bucket(['snapshots/snap-1/manifest.json']);
      snapshotIdClaims.roots.set('snap-1', P_ROOT);
      fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
      queueSelects(prefixedSelects([claimingJob()]));

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(result.candidates[0]).toMatchObject({ snapshotId: 'snap-1', skipReason: 'key-root-mismatch' });
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    });

    it('still adopts an orphan found under the legacy root of a prefixed destination as legacy', async () => {
      bucket(['snapshots/snap-1/manifest.json']);
      snapshotIdClaims.roots.set('snap-1', LEGACY_ROOT);
      fetchBackupObjectTextMock.mockResolvedValue(manifest('snap-1'));
      queueSelects(prefixedSelects([claimingJob()]));

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(result.adopted).toBe(1);
      expect(fetchBackupObjectTextMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'snapshots/snap-1/manifest.json' }));
      const call = applyBackupCommandResultToJobMock.mock.calls[0]![0];
      expect(call.result.metadata.storagePrefix).toBe('snapshots/snap-1');
    });

    it('refuses an orphan whose declared base is recorded under another root', async () => {
      bucket(['orgB/snapshots/snap-1/manifest.json']);
      snapshotIdClaims.roots.set('snap-1', P_ROOT);
      fetchBackupObjectTextMock.mockResolvedValue(JSON.stringify({ id: 'snap-1', baseSnapshotId: 'base-0', files: [] }));
      queueSelects([...prefixedSelects([claimingJob()]), [{ id: 'base-row', ...LEGACY_ROOT }]]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
        expect(result.candidates[0]).toMatchObject({ snapshotId: 'snap-1', skipReason: 'base-key-root-mismatch' });
        expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
        expect(warn.mock.calls.some(([msg]) => String(msg).includes('base_key_root_mismatch'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it('adopts an orphan whose declared base is recorded under the same root', async () => {
      bucket(['orgB/snapshots/snap-1/manifest.json']);
      snapshotIdClaims.roots.set('snap-1', P_ROOT);
      fetchBackupObjectTextMock.mockResolvedValue(JSON.stringify({ id: 'snap-1', baseSnapshotId: 'base-0', files: [] }));
      queueSelects([...prefixedSelects([claimingJob()]), [{ id: 'base-row', ...P_ROOT }]]);

      const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });

      expect(result.adopted).toBe(1);
    });

    it('refuses a legacy orphan whose declared base row records an unreadable root', async () => {
      oneManifest('snap-1');
      fetchBackupObjectTextMock.mockResolvedValue(JSON.stringify({ id: 'snap-1', baseSnapshotId: 'base-0', files: [] }));
      queueSelects([...baseSelects([claimingJob()]), [{ id: 'base-row', keyLayout: 'prefixed_flat', keyPrefix: null }]]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const result = await reconcileOrphanedBackupSnapshots({ orgId: ORG_ID, configId: CONFIG_ID });
        expect(result.candidates[0]).toMatchObject({ skipReason: 'base-key-root-mismatch' });
      } finally {
        warn.mockRestore();
      }
    });
  });
});

describe('manifestToCommandResult originalPath (D12 reconcile path)', () => {
  it('carries the stable originalPath through when re-adopting a VSS-backed snapshot', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const manifest = {
      id: 'snapshot-20260909T191735Z-9702e203',
      timestamp: '2026-09-09T19:17:35.000Z',
      size: 10,
      files: [{
        sourcePath: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1\\assure\\src\\x',
        originalPath: 'C:\\assure\\src\\x',
        backupPath: 'snapshots/snapshot-20260909T191735Z-9702e203/files/path_0/assure/src/x.gz',
        size: 10,
        modTime: '2026-09-09T19:17:35.000Z',
      }],
    };
    const result = await manifestToCommandResult({
      snapshotId: manifest.id,
      manifest: JSON.stringify(manifest),
      matchedBy: 'job-snapshot-id',
    });
    // Without this the orphan-reconcile path indexes the transient shadow-copy
    // device path (browse root "?", selective restore rejects real paths).
    expect(result.snapshot?.files?.[0]?.originalPath).toBe('C:\\assure\\src\\x');
  });

  it('derives referencedBytes/referencedFiles from backupPath ownership so an adopted incremental does not over-report transfer (#5410)', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const own = 'snapshots/snap-1/files/';
    const result = await manifestToCommandResult({
      snapshotId: 'snap-1',
      manifest: JSON.stringify({
        id: 'snap-1',
        baseSnapshotId: 'snap-0',
        files: [
          { sourcePath: '/a', backupPath: `${own}a.gz`, size: 100 },            // uploaded this run
          { sourcePath: '/b', backupPath: 'snapshots/snap-0/files/b.gz', size: 1_000 }, // referenced from the base
          { sourcePath: '/c', backupPath: 'snapshots/snap-0/files/c.gz', size: 10_000 },
          { sourcePath: '/d', backupPath: `${own}d.gz` },                       // uploaded, size unknown
        ],
      }),
      matchedBy: 'job-snapshot-id',
    });
    expect(result.referencedFiles).toBe(2);
    expect(result.referencedBytes).toBe(11_000);
  });

  it('omits the dedup fields, like the agent, for a manifest whose every object lives under its own snapshot prefix', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const result = await manifestToCommandResult({
      snapshotId: 'snap-1',
      manifest: JSON.stringify({ id: 'snap-1', files: [{ sourcePath: '/a', backupPath: 'snapshots/snap-1/files/a.gz', size: 5 }] }),
      matchedBy: 'time-window',
    });
    // A reconciled full backup must persist NULL, not 0, so the UI's dedup
    // breakdown is hidden exactly as it is for an agent-reported full backup.
    expect(result.referencedFiles).toBeUndefined();
    expect(result.referencedBytes).toBeUndefined();
  });

  it('parses a REAL agent manifest (D-W09-1 twin of the hydration fix, #6491): dir/symlink entries with backupPath "" are admitted and NOT counted as references', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const fixture = readFileSync(path.resolve(__dirname, '../../../../agent/internal/backup/bmr/testdata/real-manifest-shape.json'), 'utf8');
    const manifest = JSON.parse(fixture) as { id: string; files: Array<{ backupPath: string; size?: number }> };
    const contentless = manifest.files.filter((f) => f.backupPath === '');
    const external = manifest.files.filter((f) => f.backupPath && !f.backupPath.startsWith(`snapshots/${manifest.id}/`));
    expect(contentless.length).toBeGreaterThan(0);
    // Pre-fix: the blanket .min(1) threw here and adoption skipped the snapshot as manifest-unreadable.
    const result = await manifestToCommandResult({ snapshotId: manifest.id, manifest: fixture, matchedBy: 'job-snapshot-id' });
    expect(result.referencedFiles).toBe(external.length);
    expect(result.referencedBytes).toBe(external.reduce((n, f) => n + (f.size ?? 0), 0));
  });

  it('still rejects a CONTENT entry (no kind) with an empty backupPath', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    await expect(manifestToCommandResult({
      snapshotId: 'snap-1',
      manifest: JSON.stringify({ id: 'snap-1', files: [{ sourcePath: '/a', backupPath: '' }] }),
      matchedBy: 'job-snapshot-id',
    })).rejects.toThrow();
  });

  it('forwards baseSnapshotId and formatVersion (D18 W01)', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const result = await manifestToCommandResult({
      snapshotId: 'snap-1',
      manifest: JSON.stringify({ id: 'snap-1', baseSnapshotId: 'snap-0', formatVersion: 2, files: [] }),
      matchedBy: 'job-snapshot-id',
    });
    expect(result.snapshot?.baseSnapshotId).toBe('snap-0');
    expect(result.snapshot?.formatVersion).toBe(2);
  });

  it('reads a null files key, which the agent writes for a snapshot with no files, as no files (#11233)', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const result = await manifestToCommandResult({
      snapshotId: 'snap-1',
      manifest: JSON.stringify({ id: 'snap-1', size: 0, files: null }),
      matchedBy: 'job-snapshot-id',
    });
    expect(result).toMatchObject({ filesBackedUp: 0, bytesBackedUp: 0, snapshot: { files: [] } });
  });

  it('still refuses a manifest with no id, a mismatched id, or a top-level field of the wrong type', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const read = (doc: unknown) => manifestToCommandResult({ snapshotId: 'snap-1', manifest: JSON.stringify(doc), matchedBy: 'job-snapshot-id' });
    await expect(read({ files: [] })).rejects.toThrow(/no snapshot id/);
    await expect(read({ id: '', files: [] })).rejects.toThrow(/no snapshot id/);
    await expect(read({ id: 'snap-2', files: [] })).rejects.toThrow(/declares snapshot snap-2/);
    await expect(read({ id: 'snap-1', size: -1, files: [] })).rejects.toThrow();
    await expect(read({ id: 'snap-1', timestamp: 7, files: [] })).rejects.toThrow();
    await expect(read({ id: 'snap-1', files: [7] })).rejects.toThrow(/entry 0/);
  });
});

describe('manifestToCommandResult — Hyper-V kinds (#13125 W05a)', () => {
  const FIXTURE_TEXT = readFileSync(
    new URL('../../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json', import.meta.url),
    'utf8',
  );

  it('adopts a hyperv_checkpoint manifest with its kind, VM identity and vtpm', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const fixture = JSON.parse(FIXTURE_TEXT) as { id: string; files: unknown[]; vtpm: boolean };
    expect(fixture.vtpm).toBe(true);
    const result = await manifestToCommandResult({
      snapshotId: fixture.id,
      manifest: FIXTURE_TEXT,
      matchedBy: 'job-snapshot-id',
    });
    expect(result.backupType).toBe('application');
    expect(result.metadata).toMatchObject({
      backupKind: 'hyperv_checkpoint',
      vmName: 'APP01',
      vmId: '9c5b1f7a-2d3e-4b6c-8a9f-0e1d2c3b4a59',
      checkpointSchemaVersion: 1,
      vtpm: true,
      reconciledFromStorage: true,
    });
    // Every file of the graph is carried for the index, the extra keys aside.
    expect(result.snapshot?.files).toHaveLength(fixture.files.length);
  });

  it('keeps the fields through the projection', async () => {
    const { reconcileManifestFieldsSchema } = await import('./backupSnapshotReconcile');
    const all = {
      backupKind: 'hyperv_checkpoint',
      vmId: '9c5b1f7a-2d3e-4b6c-8a9f-0e1d2c3b4a59',
      vmName: 'APP01',
      exportRoot: 'APP01',
      checkpointSchemaVersion: 1,
      vtpm: false,
    };
    const parsed = reconcileManifestFieldsSchema.safeParse(all);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject(all);

    const malformed = reconcileManifestFieldsSchema.safeParse({ ...all, vtpm: 'yes', checkpointSchemaVersion: '1', vmId: 7 });
    expect(malformed.success).toBe(true);
    expect(malformed.data?.vtpm).toBeUndefined();
    expect(malformed.data?.checkpointSchemaVersion).toBeUndefined();
    expect(malformed.data?.vmId).toBeUndefined();
    expect(malformed.data).toMatchObject({ backupKind: 'hyperv_checkpoint', vmName: 'APP01' });
  });

  it('drops a malformed vtpm in a stored manifest instead of failing the adoption', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const fixture = JSON.parse(FIXTURE_TEXT) as Record<string, unknown>;
    const result = await manifestToCommandResult({
      snapshotId: fixture.id as string,
      manifest: JSON.stringify({ ...fixture, vtpm: 'yes' }),
      matchedBy: 'job-snapshot-id',
    });
    expect(result.metadata).toMatchObject({ backupKind: 'hyperv_checkpoint', vmName: 'APP01' });
    expect(result.metadata).not.toHaveProperty('vtpm');
  });

  it('infers hyperv_export from an export manifest', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const id = 'snapshot-20260909T191735Z-aaaaaaaa';
    const manifest = {
      id,
      vmName: 'APP02',
      timestamp: '2026-09-09T19:17:35Z',
      consistencyType: 'application',
      exportRoot: 'APP02',
      size: 10,
      files: [{
        sourcePath: 'APP02/Virtual Hard Disks/APP02.vhdx',
        backupPath: `snapshots/${id}/files/APP02/Virtual Hard Disks/APP02.vhdx`,
        size: 10,
        modTime: '2026-09-09T19:17:35Z',
      }],
    };
    const result = await manifestToCommandResult({ snapshotId: id, manifest: JSON.stringify(manifest), matchedBy: 'job-snapshot-id' });
    expect(result.backupType).toBe('application');
    expect(result.metadata).toMatchObject({ backupKind: 'hyperv_export', vmName: 'APP02' });
    expect(result.metadata).not.toHaveProperty('vtpm');
    expect(result.metadata).not.toHaveProperty('vmId');
  });

  it("leaves a file-backup manifest's metadata as before", async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const id = 'snapshot-20260909T191735Z-bbbbbbbb';
    const manifest = {
      id,
      timestamp: '2026-09-09T19:17:35Z',
      size: 10,
      files: [{ sourcePath: 'C:\\x', backupPath: `snapshots/${id}/files/path_0/x.gz`, size: 10, modTime: '2026-09-09T19:17:35Z' }],
    };
    const result = await manifestToCommandResult({ snapshotId: id, manifest: JSON.stringify(manifest), matchedBy: 'job-snapshot-id' });
    expect(result.backupType).toBeUndefined();
    expect(Object.keys(result.metadata ?? {}).sort()).toEqual(
      ['reconcileMatchedBy', 'reconciledAt', 'reconciledFromStorage', 'storagePrefix'].sort(),
    );
  });

  it('never reads a manifest with a malformed backupKind as an export', async () => {
    const { manifestToCommandResult } = await import('./backupSnapshotReconcile');
    const id = 'snapshot-20260909T191735Z-cccccccc';
    const manifest = {
      id,
      backupKind: 7,
      vmName: 'APP02',
      exportRoot: 'APP02',
      timestamp: '2026-09-09T19:17:35Z',
      size: 10,
      files: [{ sourcePath: 'APP02/a.vhdx', backupPath: `snapshots/${id}/files/APP02/a.vhdx`, size: 10, modTime: '2026-09-09T19:17:35Z' }],
    };
    const result = await manifestToCommandResult({ snapshotId: id, manifest: JSON.stringify(manifest), matchedBy: 'job-snapshot-id' });
    expect(result.backupType).toBeUndefined();
    expect(result.metadata).not.toHaveProperty('backupKind');
    expect(result.metadata).not.toHaveProperty('vmName');
  });

  it('does not take a vmName alone for a Hyper-V kind', async () => {
    const { reconciledHypervIdentity } = await import('./backupSnapshotReconcile');
    expect(reconciledHypervIdentity({ vmName: 'APP01' })).toBeNull();
    expect(reconciledHypervIdentity({ backupKind: 'hyperv_checkpoint' })).toBeNull();
    expect(reconciledHypervIdentity({ backupKind: 'mssql_database', vmName: 'APP01', exportRoot: 'x' })).toBeNull();
    expect(reconciledHypervIdentity({ exportRoot: 'APP01', vmName: 'APP01' })).toEqual({ backupKind: 'hyperv_export', vmName: 'APP01' });
  });
});
