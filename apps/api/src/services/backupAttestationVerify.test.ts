import * as presign from './backupStoragePresign';
import * as scanner from './backupManifestScanner';
import * as source from './backupManifestSource';
import { v4Fixture } from './backupManifestSource.testFixture';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {select: vi.fn(), update: vi.fn()},
  runOutsideDbContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
  runAfterDbContextExit: vi.fn(),
}));

const recordBackupAttestationMock = vi.hoisted(() => vi.fn());
vi.mock('./backupMetrics', () => ({ recordBackupAttestation: recordBackupAttestationMock }));

import { BackupObjectTooLargeError, MANIFEST_STREAM_MAX_BYTES } from './backupSnapshotStorage';
import { normalizeStorageIdentity } from '../jobs/backupRetention';
import { RESERVATION_CLEANUP_EVERY_MS } from './backupSnapshotIdReservations';
import {
  defaultVerifyDeps, MAX_VERIFY_ATTEMPTS, verifySnapshotAttestation,
  type AttestationUnderVerification,
  type AttestationVerifyDeps,
} from './backupAttestationVerify';

const SID = 'snapshot-20261108T101500Z-3f9a1c7e2b4d6a8c0e1f2a3b';
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const S3_CONFIG = { bucket: 'bkt', endpoint: 'https://s3.example.test' };
const IDENTITY = normalizeStorageIdentity('s3', S3_CONFIG);

const manifest = Buffer.from(JSON.stringify({ id: SID, files: [{ sourcePath: 'a', backupPath: `snapshots/${SID}/files/a`, size: 1 }] }));
const layout = Buffer.from('{"disks":[]}');

function attestation(overrides: Partial<AttestationUnderVerification> = {}): AttestationUnderVerification {
  return {
    id: 'att-1',
    snapshotDbId: 'snap-db-1',
    status: 'pending',
    verificationMode: 'server_fetched',
    deviceId: 'device-1',
    jobId: 'job-1',
    providerSnapshotId: SID,
    storageIdentity: IDENTITY,
    keyLayout: 'legacy_flat',
    parentProviderSnapshotId: null,
    objects: [
      { role: 'layout', key: `snapshots/${SID}/layout.json`, sha256: sha(layout), size: layout.byteLength },
      { role: 'manifest', key: `snapshots/${SID}/manifest.json`, sha256: sha(manifest), size: manifest.byteLength },
    ],
    ...overrides,
  };
}

function deps(opts: {
  attestation?: AttestationUnderVerification;
  snapshot?: Partial<{ coverageKind: string | null; deviceId: string; jobId: string; snapshotId: string; storageIdentity: string | null; keyLayout: string; keyPrefix: string | null }> | null;
  provider?: { type: string; config: Record<string, unknown> } | null;
  objects?: Record<string, Uint8Array>;
  fetchError?: Error;
  writeInFlight?: boolean;
  sealedUntil?: Date | null;
} = {}) {
  const objects: Record<string, Uint8Array> = opts.objects ?? {
    [`snapshots/${SID}/manifest.json`]: manifest,
    [`snapshots/${SID}/layout.json`]: layout,
  };
  const finish = vi.fn(async ({ status }: { status: 'verified' | 'mismatch' | 'pending' }) => status as typeof status | null);
  const defer = vi.fn(async (_args: Parameters<AttestationVerifyDeps['defer']>[0]): Promise<{ attemptCount: number } | null> => ({ attemptCount: 1 }));
  const fetchObject = vi.fn(async ({ key, maxBytes }: { key: string; maxBytes: number }) => {
    if (opts.fetchError) throw opts.fetchError;
    const bytes = objects[key];
    if (!bytes) throw new Error('NoSuchKey');
    if (bytes.byteLength > maxBytes) throw new BackupObjectTooLargeError(key, bytes.byteLength, maxBytes);
    return bytes;
  });
  // The manifest is read as a stream (#11026): same objects, same errors, the
  // declared length checked before anything is read.
  const openObject = vi.fn(async ({ key, maxBytes }: { key: string; maxBytes: number }): Promise<NodeJS.ReadableStream> => {
    if (opts.fetchError) throw opts.fetchError;
    const bytes = objects[key];
    if (!bytes) throw new Error('NoSuchKey');
    if (bytes.byteLength > maxBytes) throw new BackupObjectTooLargeError(key, bytes.byteLength, maxBytes);
    return Readable.from([Buffer.from(bytes)]);
  });
  const readKeys = () => [...fetchObject.mock.calls, ...openObject.mock.calls].map((c) => c[0].key);
  const partSize = vi.fn(async (key: string) => objects[key]?.byteLength ?? null);
  const d: AttestationVerifyDeps = {
    load: vi.fn(async () => ({
      attestation: opts.attestation ?? attestation(),
      snapshot: opts.snapshot === null ? null : {
        deviceId: 'device-1', jobId: 'job-1', snapshotId: SID, storageIdentity: IDENTITY, keyLayout: 'legacy_flat', keyPrefix: null, ...opts.snapshot,
      },
      provider: opts.provider === undefined ? { type: 's3', config: S3_CONFIG } : opts.provider,
      writeInFlight: opts.writeInFlight,
      sealedUntil: opts.sealedUntil,
    })),
    fetchObject,
    openObject,
    createPartSizeReader: () => partSize,
    finish,
    defer,
  };
  return { d, finish, fetchObject, openObject, readKeys, defer, partSize };
}

/** A manifest of exactly `size` bytes, streamed in 1 MiB chunks, and its digest. */
function paddedManifest(size: number, files: unknown[] = []) {
  const head = Buffer.from(`{"id":"${SID}","files":${JSON.stringify(files)},"pad":"`);
  const tail = Buffer.from('"}');
  const padBytes = size - head.length - tail.length;
  const chunk = Buffer.alloc(1024 * 1024, 'x');
  function* pieces() {
    yield head;
    for (let left = padBytes; left > 0; left -= chunk.length) yield left >= chunk.length ? chunk : chunk.subarray(0, left);
    yield tail;
  }
  const hash = createHash('sha256');
  for (const piece of pieces()) hash.update(piece);
  return { sha256: hash.digest('hex'), stream: () => Readable.from(pieces()) };
}

function manifestOnly(object: { sha256: string; size: number }, parentProviderSnapshotId: string | null = null) {
  return attestation({
    parentProviderSnapshotId,
    objects: [{ role: 'manifest', key: `snapshots/${SID}/manifest.json`, ...object }],
  });
}

describe('verifySnapshotAttestation of a large manifest (#11026)', () => {
  beforeEach(() => recordBackupAttestationMock.mockReset());

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(['size', 'digest'])('rejects a single-object replacement claiming v4 (%s)', async kind => {
    const replacement = Buffer.from('{"formatVersion":4}'.padEnd(kind === 'digest' ? manifest.length : 0));
    const { d, finish, defer } = deps({
      attestation: manifestOnly({ sha256: sha(manifest), size: manifest.length }),
      objects: { [`snapshots/${SID}/manifest.json`]: replacement },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: `manifest_${kind}_mismatch` });
    expect(finish).toHaveBeenCalledOnce();
    expect(defer).not.toHaveBeenCalled();
  });

  // The single-object column pins origin/main's byte checks, storage errors and scanner
  // verdicts. Part and budget errors are v4-only in production, injected here for parity.
  describe.each(['single', 'v4'] as const)('%s reader', format => {
    const sourceError = (kind: source.ManifestSourceError['kind'], segment = false) =>
      new source.ManifestSourceError(kind, undefined, segment);
    it.each([
      ['size', new source.ManifestBindingError('size'), 'manifest_size_mismatch', 0],
      ['digest', new source.ManifestBindingError('digest'), 'manifest_digest_mismatch', 0],
      ['too_large', sourceError('too_large'), 'manifest_size_mismatch', 0],
      ['root_invalid', sourceError('root_invalid'), 'manifest_root_invalid', 0],
      ['segment_size_mismatch', sourceError('segment_size_mismatch'), 'manifest_part_size_mismatch', 0],
      ['segment_digest_mismatch', sourceError('segment_digest_mismatch'), 'manifest_part_digest_mismatch', 0],
      ['segment_decode', sourceError('segment_decode'), 'manifest_part_invalid', 0],
      ['logical_mismatch', sourceError('logical_mismatch'), 'manifest_logical_mismatch', 0],
      ['malformed', new scanner.ManifestScanError('malformed', ''), 'manifest_unparseable', 0],
      ['not_found', sourceError('not_found'), 'object_missing:manifest', 1],
      ['transport', sourceError('transport'), 'fetch_failed:manifest', 1],
      ['segment_missing', sourceError('segment_missing'), 'object_missing:manifest_part', 1],
      ['segment transport', sourceError('transport', true), 'fetch_failed:manifest_part', 1],
      ['over_limit', sourceError('over_limit'), 'manifest_over_server_limit', 7],
      ['limit', new scanner.ManifestScanError('limit', ''), 'manifest_over_server_limit', format === 'single' ? 1 : 7],
      ['manifest_bytes', new source.ManifestBudgetError('manifest_bytes'), 'manifest_budget_exceeded:BACKUP_MANIFEST_MAX_DECODED_BYTES', 7],
      ['manifest_time', new source.ManifestBudgetError('manifest_time'), 'manifest_budget_exceeded:BACKUP_MANIFEST_TIME_BUDGET_MS', 7],
      ['run_deadline', new source.ManifestBudgetError('run_deadline'), 'manifest_budget_exceeded:BACKUP_ATTESTATION_TIME_BUDGET_MS', 7],
    ] as const)('%s', async (_, error, reason, charge) => {
      const { d, finish, defer } = deps();
      vi.spyOn(source, 'openManifestSource').mockResolvedValueOnce({
        format, rootKey: '', root: { size: manifest.length, sha256: sha(manifest) }, segmentKeys: [],
        stream: Readable.from([manifest]), verifyEntries() { throw error; },
      });
      expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: charge ? 'retry' : 'mismatch', reason });
      if (charge) {
        expect(defer.mock.calls[0]?.[0].charge ?? 1).toBe(charge);
        expect(finish).not.toHaveBeenCalled();
      } else {
        expect(finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'mismatch', verifyError: reason }));
        expect(defer).not.toHaveBeenCalled();
      }
    });
  });

  it.each(['success', 'failure'])('charges a slow v4 read three times (late part %s)', async response => {
    const { run, row, objects, openObject, finish, key: rootKey } = repeatedV4();
    vi.stubEnv('BACKUP_ATTESTATION_TIME_BUDGET_MS', '10');
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    openObject.mockImplementation(async ({ key }) => {
      if (key !== rootKey) {
        now += 11;
        if (response === 'failure') throw new Error('timeout');
      }
      return Readable.from([objects[key]!]);
    });
    const reason = 'manifest_budget_exceeded:BACKUP_ATTESTATION_TIME_BUDGET_MS';
    for (const count of [7, 14, MAX_VERIFY_ATTEMPTS]) {
      expect(await run()).toEqual({ outcome: 'retry', reason });
      expect(row.attemptCount).toBe(count);
    }
    expect(await run()).toEqual({ outcome: 'skipped', reason: 'parked' });
    expect(openObject).toHaveBeenCalledTimes(6);
    expect(finish).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending', verifyError: reason }));
    expect(recordBackupAttestationMock).toHaveBeenCalledWith('verify_parked');
  });

  function repeatedV4(logical = manifest, parent: string | null = null) {
    // Use a smaller format cut so two valid parts fit in a unit test.
    const cut = Math.ceil(logical.length / 2);
    const readOptions = source.manifestReadOptions;
    vi.spyOn(source, 'manifestReadOptions').mockImplementation(deadline => {
      const options = readOptions(deadline);
      return { ...options, limits: Object.assign({}, options.limits, { partDecodedBytes: cut }) };
    });
    const { root, segments } = v4Fixture(SID, logical, 1, cut);
    const key = `snapshots/${SID}/manifest.json`;
    const objects: Record<string, Buffer> = { [key]: root, ...Object.fromEntries(segments) };
    const row = { ...manifestOnly({ sha256: sha(root), size: root.length }, parent), attemptCount: 0 };
    const mocks = deps({ attestation: row, objects });
    mocks.defer.mockImplementation(async ({ charge = 1 }) => {
      if (row.attemptCount + charge >= MAX_VERIFY_ATTEMPTS) return null;
      row.attemptCount += charge;
      return { attemptCount: row.attemptCount };
    });
    mocks.finish.mockImplementation(async ({ status }) => {
      if (status === 'pending') row.attemptCount = MAX_VERIFY_ATTEMPTS;
      return status;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    return { ...mocks, row, objects, key, segments, cut, last: [...segments.keys()][1]!, run: () => verifySnapshotAttestation('snap-db-1', mocks.d) };
  }

  it.each(['verified', 'pending', 'mismatch'])('passes a bound v4 root to finish on %s', async status => {
    const { run, row, objects, last, finish } = repeatedV4();
    if (status === 'pending') {
      row.attemptCount = MAX_VERIFY_ATTEMPTS - 1;
      delete objects[last];
    } else if (status === 'mismatch') {
      objects[last] = Buffer.alloc(objects[last]!.length);
    }
    await run();
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ status, manifestFormatVersion: 4 }));
  });

  it('charges a drained v4 scanner limit', async () => {
    const logical = Buffer.from(JSON.stringify({ id: 'x'.repeat(4097), files: [{}] }));
    const { run, row, openObject, finish } = repeatedV4(logical);
    for (const count of [7, 14, MAX_VERIFY_ATTEMPTS]) {
      expect(await run()).toEqual({ outcome: 'retry', reason: 'manifest_over_server_limit' });
      expect(row.attemptCount).toBe(count);
    }
    expect(row.attemptCount).toBe(MAX_VERIFY_ATTEMPTS);
    expect(await run()).toEqual({ outcome: 'skipped', reason: 'parked' });
    expect(openObject).toHaveBeenCalledTimes(9);
    expect(finish).toHaveBeenCalledOnce();
  });

  it('allows all 20 cheap v4 preflight misses', async () => {
    const { run, row, objects, key, last, readKeys, defer } = repeatedV4();
    delete objects[last];
    for (let attempt = 1; attempt <= 20; attempt++) {
      expect(await run()).toEqual({ outcome: 'retry', reason: 'object_missing:manifest_part' });
      expect(row.attemptCount).toBe(attempt);
    }
    expect(await run()).toEqual({ outcome: 'skipped', reason: 'parked' });
    expect(readKeys()).toEqual(Array(20).fill(key));
    expect(defer).toHaveBeenCalledWith(expect.objectContaining({ charge: 1 }));
  });

  it.each([true, false])('bounds expensive second-part failures (recovery=%s)', async recover => {
    const { run, row, objects, openObject, last, finish, cut } = repeatedV4();
    let decodedBytes = 0;
    const createScanner = scanner.createManifestScanner;
    vi.spyOn(scanner, 'createManifestScanner').mockImplementation((...args) => {
      const scan = createScanner(...args);
      const write = scan.write.bind(scan);
      scan.write = chunk => {
        decodedBytes += Buffer.byteLength(chunk);
        return write(chunk);
      };
      return scan;
    });
    vi.stubEnv('BACKUP_ATTESTATION_TIME_BUDGET_MS', '1000');
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let failures = 0;
    openObject.mockImplementation(async ({ key }) => {
      if (key === last && (!recover || failures === 0)) {
        failures++;
        now += 900;
        throw new Error('connection reset');
      }
      return Readable.from([objects[key]!]);
    });
    const retry = { outcome: 'retry', reason: 'fetch_failed:manifest_part' };
    expect(await run()).toEqual(retry);
    expect.soft(row.attemptCount).toBe(7);
    if (recover) {
      expect(await run()).toEqual({ outcome: 'verified' });
      expect(openObject).toHaveBeenCalledTimes(6);
      return;
    }
    expect(await run()).toEqual(retry);
    expect(await run()).toEqual(retry);
    expect(await run()).toEqual({ outcome: 'skipped', reason: 'parked' });
    expect(row.attemptCount).toBe(MAX_VERIFY_ATTEMPTS);
    expect(openObject).toHaveBeenCalledTimes(9); // Three roots, three decoded first parts, three failed GETs.
    expect(decodedBytes).toBe(3 * cut);
    expect(finish).toHaveBeenCalledOnce();
  });

  it.each(['missing', 'unreadable'])('opens no part bodies when the last part is %s, then verifies after recovery', async failure => {
    const { d, finish, openObject, partSize, key, objects, segments, last } = repeatedV4(manifest, 'parent');
    const stored = objects[last]!;
    if (failure === 'missing') delete objects[last];
    else partSize.mockResolvedValueOnce([...segments.values()][0]!.length).mockRejectedValueOnce(new Error('offline'));
    const result = await verifySnapshotAttestation('snap-db-1', d);
    expect(openObject.mock.calls.map(([args]) => args.key)).toEqual([key]);
    expect(result).toEqual({ outcome: 'retry', reason: failure === 'missing' ? 'object_missing:manifest_part' : 'fetch_failed:manifest_part' });
    expect(finish).not.toHaveBeenCalled();
    objects[last] = stored;
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
    expect(partSize.mock.calls.flat()).toEqual([...segments.keys(), ...segments.keys()]);
  });

  it.each([null, 'parent'])('charges over-budget v4 (parent=%s)', async parent => {
    vi.stubEnv('BACKUP_MANIFEST_MAX_DECODED_BYTES', '1');
    const { root, segments } = v4Fixture(SID, manifest, 1);
    const { d, defer } = deps({
      attestation: manifestOnly({ sha256: sha(root), size: root.length }, parent),
      objects: { [`snapshots/${SID}/manifest.json`]: root, ...Object.fromEntries(segments) },
    });
    const result = await verifySnapshotAttestation('snap-db-1', d).finally(() => vi.unstubAllEnvs());
    const reason = 'manifest_budget_exceeded:BACKUP_MANIFEST_MAX_DECODED_BYTES';
    expect(result).toEqual({ outcome: 'retry', reason });
    expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason, charge: 7 });
  });

  it('keeps single-object reads and retries independent of the v4 deadline', async () => {
    vi.stubEnv('BACKUP_ATTESTATION_TIME_BUDGET_MS', '1');
    let now = 100;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { d, defer, openObject, partSize } = deps({
      attestation: manifestOnly({ sha256: sha(manifest), size: manifest.length }, null),
    });
    openObject.mockImplementationOnce(async () => {
      now += 10;
      throw new Error('timeout');
    }).mockImplementationOnce(async () => {
      now += 10;
      return Readable.from([manifest]);
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'fetch_failed:manifest' });
    expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason: 'fetch_failed:manifest' });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
    expect(partSize).not.toHaveBeenCalled();
  });

  it.each([null, 'parent'])('manifest characterization parent=%s', async parent => {
    const fixture = v4Fixture(SID, manifest, 1);
    for (const bytes of [manifest, fixture.root]) {
      const key = `snapshots/${SID}/manifest.json`;
      const { d, openObject, readKeys, partSize } = deps({
        attestation: manifestOnly({ sha256: sha(bytes), size: bytes.length }, parent),
        objects: { [key]: bytes, ...Object.fromEntries(fixture.segments) },
      });
      expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
      expect(partSize).toHaveBeenCalledTimes(bytes === fixture.root ? 1 : 0);
      expect(readKeys()).toEqual(bytes === fixture.root ? [key, ...fixture.segments.keys()] : [key]);
      expect(openObject).toHaveBeenCalledWith(expect.objectContaining({ key, maxBytes: bytes.length }));
    }
  });

  it.each([
    ['manifest_root_invalid', 'mismatch'],
    ['manifest_part_size_mismatch', 'mismatch'],
    ['manifest_part_digest_mismatch', 'mismatch'],
    ['manifest_part_invalid', 'mismatch'],
    ['manifest_logical_mismatch', 'mismatch'],
    ['object_missing:manifest_part', 'retry'],
    ['fetch_failed:manifest_part', 'retry'],
    ['manifest_over_server_limit', 'retry'],
  ])('v4 incremental reports %s', async (reason, outcome) => {
    const { files, segments } = v4Fixture(SID, manifest, 1);
    const [key, stored] = [...segments][0]!;
    if (reason === 'manifest_root_invalid') files.encoding = 'unknown';
    if (reason === 'manifest_logical_mismatch') files.entries++;
    if (reason === 'manifest_part_size_mismatch') segments.set(key, stored.subarray(1));
    if (reason === 'manifest_part_digest_mismatch') stored.fill(0);
    if (reason === 'manifest_part_invalid') {
      stored[4] = 1; // Nonzero MTIME, correctly bound to the root.
      const part = files.parts[0]!;
      segments.set(key.replace(part.sha256, sha(stored)), stored);
      part.sha256 = sha(stored);
    }
    const root = Buffer.from(JSON.stringify({ id: SID, formatVersion: 4, files }));
    const { d, finish, defer, openObject } = deps({
      attestation: manifestOnly({ sha256: sha(root), size: root.length }, 'parent'),
      objects: { [`snapshots/${SID}/manifest.json`]: root, ...Object.fromEntries(segments) },
    });
    if (outcome === 'retry') {
      const error = reason === 'manifest_over_server_limit' ? new source.ManifestSourceError('over_limit')
        : reason === 'object_missing:manifest_part' ? Object.assign(new Error('absent'), { name: 'NoSuchKey' })
        : new Error('connection reset');
      openObject.mockResolvedValueOnce(Readable.from([root])).mockRejectedValueOnce(error);
    }
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome, reason });
    if (outcome === 'retry') {
      expect(finish).not.toHaveBeenCalled();
      expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason, charge: reason === 'manifest_over_server_limit' ? 7 : 1 });
    } else {
      expect(finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'mismatch', verifyError: reason }));
      expect(defer).not.toHaveBeenCalled();
    }
  });

  it('binds the v4 root before opening any part', async () => {
    const { root } = v4Fixture(SID, manifest, 1);
    const { d, openObject } = deps({
      attestation: manifestOnly({ sha256: '0'.repeat(64), size: root.length }),
      objects: { [`snapshots/${SID}/manifest.json`]: root },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'manifest_digest_mismatch' });
    expect(openObject).toHaveBeenCalledOnce();
  });

  it.each([null, 'parent'])('checks v4 external references only on full runs under the recorded prefix (parent=%s)', async parent => {
    const logical = Buffer.from(JSON.stringify({ id: SID, files: [{ backupPath: 'snapshots/snapshot-older/files/a' }] }));
    const { root, segments } = v4Fixture(SID, logical, 1);
    const [part, stored] = [...segments][0]!;
    const { d, openObject } = deps({
      attestation: manifestOnly({ sha256: sha(root), size: root.length }, parent),
      snapshot: { keyLayout: 'prefixed_flat', keyPrefix: 'vault' },
      objects: { [`vault/snapshots/${SID}/manifest.json`]: root, [`vault/${part}`]: stored },
    });
    delete d.createPartSizeReader;
    const head = vi.fn(async () => ({ size: stored.length, etag: null, sha256: null }));
    vi.spyOn(presign, 'createHeadReader').mockReturnValue(head);
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual(parent
      ? { outcome: 'verified' } : { outcome: 'mismatch', reason: 'unexpected_references' });
    expect(head).toHaveBeenCalledWith(`vault/${part}`);
    expect(openObject).toHaveBeenCalledWith(expect.objectContaining({ key: `vault/${part}`, maxBytes: stored.length }));
  });

  it('verifies a 300 MiB attested manifest whose bytes match, read as a stream', async () => {
    const size = 300 * 1024 * 1024;
    const big = paddedManifest(size, [{ sourcePath: 'a', backupPath: `snapshots/${SID}/files/a` }]);
    const { d, openObject, fetchObject } = deps({ attestation: manifestOnly({ sha256: big.sha256, size }) });
    openObject.mockImplementation(async () => big.stream());
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
    expect(openObject).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: size }));
    expect(fetchObject).not.toHaveBeenCalled();
  }, 60_000);

  it('defers a manifest over the server stream limit, leaving the row pending, without reading it', async () => {
    const { d, finish, defer, openObject } = deps({
      attestation: manifestOnly({ sha256: 'a'.repeat(64), size: MANIFEST_STREAM_MAX_BYTES + 1 }),
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'manifest_over_server_limit' });
    expect(finish).not.toHaveBeenCalled();
    expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason: 'manifest_over_server_limit' });
    expect(openObject).not.toHaveBeenCalled();
  });

  it('defers an attested manifest with excessive nesting outside files', async () => {
    const bytes = Buffer.from(`{"id":"${SID}","files":[],"extra":${'['.repeat(32)}${']'.repeat(32)}}`);
    const { d, finish, defer } = deps({
      attestation: manifestOnly({ sha256: sha(bytes), size: bytes.length }),
      objects: { [`snapshots/${SID}/manifest.json`]: bytes },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'manifest_over_server_limit' });
    expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason: 'manifest_over_server_limit' });
    expect(finish).not.toHaveBeenCalled();
  });

  it('defers a full run whose manifest holds an entry larger than the scanner takes, rather than failing it', async () => {
    const huge = Buffer.from(JSON.stringify({ id: SID, files: [{ sourcePath: 'x'.repeat(1024 * 1024 + 1), backupPath: `snapshots/${SID}/files/a` }] }));
    const { d, finish, defer } = deps({
      attestation: manifestOnly({ sha256: sha(huge), size: huge.byteLength }),
      objects: { [`snapshots/${SID}/manifest.json`]: huge },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'manifest_over_server_limit' });
    expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason: 'manifest_over_server_limit' });
    expect(finish).not.toHaveBeenCalled();
  });

  it('still fails a stored manifest larger than attested, without reading past the attested size', async () => {
    const bigger = Buffer.concat([manifest, Buffer.from(' ')]);
    const { d, openObject } = deps({
      attestation: manifestOnly({ sha256: sha(manifest), size: manifest.byteLength }),
      objects: { [`snapshots/${SID}/manifest.json`]: bigger },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'manifest_size_mismatch' });
    expect(openObject).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: manifest.byteLength }));
  });

  it('fails a stored manifest that grows past the attested size mid-stream', async () => {
    const { d, openObject } = deps({ attestation: manifestOnly({ sha256: sha(manifest), size: manifest.byteLength }) });
    openObject.mockImplementation(async () => {
      async function* growing() {
        yield Buffer.from(manifest);
        throw new BackupObjectTooLargeError('k', manifest.byteLength + 1, manifest.byteLength);
      }
      return Readable.from(growing());
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'manifest_size_mismatch' });
  });

  it('fails a stored manifest shorter than attested', async () => {
    const { d } = deps({
      attestation: manifestOnly({ sha256: sha(manifest), size: manifest.byteLength + 10 }),
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'manifest_size_mismatch' });
  });

  it('reports a digest mismatch ahead of the references the altered bytes carry', async () => {
    const referencing = Buffer.from(JSON.stringify({ id: SID, files: [{ sourcePath: 'a', backupPath: 'snapshots/snapshot-older/files/a' }] }));
    const { d } = deps({
      attestation: manifestOnly({ sha256: 'b'.repeat(64), size: referencing.byteLength }),
      objects: { [`snapshots/${SID}/manifest.json`]: referencing },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'manifest_digest_mismatch' });
  });

  it('a full run with an external reference among many own ones still fails, with matching digest', async () => {
    const files = Array.from({ length: 5000 }, (_, i) => ({ sourcePath: `f${i}`, backupPath: `snapshots/${SID}/files/${i}` }));
    files[4321] = { sourcePath: 'x', backupPath: 'snapshots/snapshot-older/files/x' };
    const bytes = Buffer.from(JSON.stringify({ id: SID, files }));
    const { d } = deps({
      attestation: manifestOnly({ sha256: sha(bytes), size: bytes.byteLength }),
      objects: { [`snapshots/${SID}/manifest.json`]: bytes },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'unexpected_references' });
  });

  it.each([
    ['malformed JSON', '{"id":"x","files":[{"backupPath":"a"},,]}'],
    ['a non-string backupPath', JSON.stringify({ id: SID, files: [{ backupPath: 7 }] })],
    ['files that is not an array', JSON.stringify({ id: SID, files: { a: 1 } })],
  ])('a full run with %s finishes manifest_unparseable', async (_name, text) => {
    const bytes = Buffer.from(text);
    const { d } = deps({
      attestation: manifestOnly({ sha256: sha(bytes), size: bytes.byteLength }),
      objects: { [`snapshots/${SID}/manifest.json`]: bytes },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'manifest_unparseable' });
  });

  it('an opaque legacy incremental still checks only its bytes', async () => {
    const bytes = Buffer.from('not json at all');
    const { d } = deps({
      attestation: manifestOnly({ sha256: sha(bytes), size: bytes.byteLength }, 'snapshot-older'),
      objects: { [`snapshots/${SID}/manifest.json`]: bytes },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
  });

  it('a manifest with no files key still passes', async () => {
    const bytes = Buffer.from(JSON.stringify({ id: SID }));
    const { d } = deps({
      attestation: manifestOnly({ sha256: sha(bytes), size: bytes.byteLength }),
      objects: { [`snapshots/${SID}/manifest.json`]: bytes },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
  });

  it('a manifest read that breaks mid-stream leaves the row pending', async () => {
    const { d, openObject, finish } = deps({ attestation: manifestOnly({ sha256: sha(manifest), size: manifest.byteLength }) });
    openObject.mockImplementation(async () => {
      async function* broken() {
        yield Buffer.from(manifest.subarray(0, 4));
        throw new Error('connection reset');
      }
      return Readable.from(broken());
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'fetch_failed:manifest' });
    expect(finish).not.toHaveBeenCalled();
  });

  it('a missing manifest leaves the row pending with its own reason', async () => {
    const notFound = Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
    const { d, openObject } = deps({ attestation: manifestOnly({ sha256: sha(manifest), size: manifest.byteLength }) });
    openObject.mockRejectedValue(notFound);
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'object_missing:manifest' });
  });

  it('sidecar roles keep the buffered read and its cap', async () => {
    const { d, fetchObject, openObject } = deps();
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
    expect(fetchObject.mock.calls.map((c) => c[0].key)).toEqual([`snapshots/${SID}/layout.json`]);
    expect(openObject.mock.calls.map((c) => c[0].key)).toEqual([`snapshots/${SID}/manifest.json`]);
  });
});

describe('verifySnapshotAttestation', () => {
  beforeEach(() => recordBackupAttestationMock.mockReset());

  it('verifies when every attested object matches in digest and length', async () => {
    const { d, finish } = deps();
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
    expect(finish).toHaveBeenCalledWith({ attestationId: 'att-1', snapshotDbId: 'snap-db-1', status: 'verified', verifyError: null });
    expect(recordBackupAttestationMock).toHaveBeenCalledWith('verified');
  });

  it('fails when the manifest bytes differ from the attestation', async () => {
    const altered = Buffer.from(manifest);
    altered[5] = altered[5]! ^ 1;
    const { d, finish } = deps({ objects: { [`snapshots/${SID}/manifest.json`]: altered, [`snapshots/${SID}/layout.json`]: layout } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'manifest_digest_mismatch' });
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'mismatch', verifyError: 'manifest_digest_mismatch' }));
    expect(recordBackupAttestationMock).toHaveBeenCalledWith('mismatch');
  });

  it('fails when the layout manifest is shorter than attested', async () => {
    const { d } = deps({ objects: { [`snapshots/${SID}/manifest.json`]: manifest, [`snapshots/${SID}/layout.json`]: layout.subarray(1) } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'layout_size_mismatch' });
  });

  it('fails when a stored object is larger than attested, without reading past the attested size', async () => {
    const bigger = Buffer.concat([layout, Buffer.from(' ')]);
    const { d, fetchObject } = deps({ objects: { [`snapshots/${SID}/manifest.json`]: manifest, [`snapshots/${SID}/layout.json`]: bigger } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'layout_size_mismatch' });
    expect(fetchObject).toHaveBeenCalledWith(expect.objectContaining({ key: `snapshots/${SID}/layout.json`, maxBytes: layout.byteLength }));
  });

  it('fails a full-run attestation whose manifest references another snapshot', async () => {
    const referencing = Buffer.from(JSON.stringify({ id: SID, files: [{ sourcePath: 'a', backupPath: 'snapshots/snapshot-older/files/a', size: 1 }] }));
    const att = attestation({
      objects: [{ role: 'manifest', key: `snapshots/${SID}/manifest.json`, sha256: sha(referencing), size: referencing.byteLength }],
    });
    const { d } = deps({ attestation: att, objects: { [`snapshots/${SID}/manifest.json`]: referencing } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'unexpected_references' });
  });

  it('allows references to the dispatched base when the attestation names a parent', async () => {
    const referencing = Buffer.from(JSON.stringify({ id: SID, files: [{ sourcePath: 'a', backupPath: 'snapshots/snapshot-older/files/a', size: 1 }] }));
    const att = attestation({
      parentProviderSnapshotId: 'snapshot-older',
      objects: [{ role: 'manifest', key: `snapshots/${SID}/manifest.json`, sha256: sha(referencing), size: referencing.byteLength }],
    });
    const { d } = deps({ attestation: att, objects: { [`snapshots/${SID}/manifest.json`]: referencing } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
  });

  it('leaves the row pending when storage cannot be read, and schedules a later attempt', async () => {
    const { d, finish, defer } = deps({ fetchError: new Error('connect ETIMEDOUT') });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'fetch_failed:layout' });
    expect(finish).not.toHaveBeenCalled();
    expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason: 'fetch_failed:layout' });
    expect(recordBackupAttestationMock).toHaveBeenCalledWith('verify_unavailable');
  });

  it('reports a missing object with its own reason, still without deciding the row', async () => {
    const notFound = Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
    const { d, finish, defer } = deps({ fetchError: notFound });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'object_missing:layout' });
    expect(finish).not.toHaveBeenCalled();
    expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason: 'object_missing:layout' });
  });

  it('defers a sealing snapshot to when its reservation is published, not to the storage-failure backoff', async () => {
    const sealedUntil = new Date('2026-09-29T01:21:07.000Z');
    const { d, finish, fetchObject, defer } = deps({ writeInFlight: true, sealedUntil });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'snapshot_sealing' });
    expect(fetchObject).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    // The cleanup job publishes on its first run after sealed_until.
    expect(RESERVATION_CLEANUP_EVERY_MS).toBe(5 * 60_000);
    expect(defer).toHaveBeenCalledWith({
      attestationId: 'att-1',
      reason: 'snapshot_sealing',
      retryAt: new Date(sealedUntil.getTime() + RESERVATION_CLEANUP_EVERY_MS),
    });
  });

  it('backs off as usual when a write is in flight without a sealing bound', async () => {
    const { d, fetchObject, defer } = deps({ writeInFlight: true, sealedUntil: null });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'snapshot_sealing' });
    expect(fetchObject).not.toHaveBeenCalled();
    expect(defer).toHaveBeenCalledTimes(1);
    expect(defer.mock.calls[0]![0]).toEqual({ attestationId: 'att-1', reason: 'snapshot_sealing' });
    expect(defer.mock.calls[0]![0]).not.toHaveProperty('retryAt');
  });

  it('reports a deferral that found the row already decided as skipped, without counting it', async () => {
    // A second verification of the same snapshot decided it between this
    // one's read and its deferral.
    const { d, defer, finish } = deps({ writeInFlight: true, sealedUntil: new Date('2026-09-29T01:21:07.000Z') });
    defer.mockResolvedValueOnce(null);
    finish.mockResolvedValueOnce(null);
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'skipped', reason: 'already_decided' });
    expect(recordBackupAttestationMock).not.toHaveBeenCalled();
  });

  it('counts a retry that has used up its attempts as parked', async () => {
    const { d, defer } = deps({ fetchError: new Error('connect ETIMEDOUT') });
    defer.mockResolvedValueOnce(null);
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'fetch_failed:layout' });
    expect(recordBackupAttestationMock).toHaveBeenCalledWith('verify_parked');
  });

  it('fails with binding_changed when the snapshot row names another job', async () => {
    const { d, fetchObject } = deps({ snapshot: { jobId: 'job-2' } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'binding_changed' });
    expect(fetchObject).not.toHaveBeenCalled();
  });

  it('reports what the write-time binding re-check actually recorded', async () => {
    const { d, finish } = deps();
    finish.mockResolvedValueOnce('mismatch');
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'binding_changed' });
    expect(recordBackupAttestationMock).toHaveBeenCalledWith('mismatch');
  });

  it('leaves the row pending when the destination no longer resolves to the attested identity', async () => {
    const { d, finish, fetchObject, defer } = deps({ provider: { type: 's3', config: { bucket: 'other', endpoint: 'https://s3.example.test' } } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'storage_identity_changed' });
    expect(fetchObject).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    expect(defer).toHaveBeenCalledWith({ attestationId: 'att-1', reason: 'storage_identity_changed' });
  });

  it('leaves the row pending when the destination configuration is gone', async () => {
    const { d, finish } = deps({ provider: null });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'retry', reason: 'provider_unresolved' });
    expect(finish).not.toHaveBeenCalled();
  });

  it('fails with binding_changed when the snapshot row names another device', async () => {
    const { d, fetchObject } = deps({ snapshot: { deviceId: 'device-2' } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'binding_changed' });
    expect(fetchObject).not.toHaveBeenCalled();
  });

  it('fails with binding_changed when the snapshot row names another storage identity', async () => {
    const { d } = deps({ snapshot: { storageIdentity: normalizeStorageIdentity('s3', { ...S3_CONFIG, bucket: 'elsewhere' }) } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'binding_changed' });
  });

  it('never fetches for a producer_only row or an already-decided row', async () => {
    const local = deps({ attestation: attestation({ verificationMode: 'producer_only', status: 'producer_only' }) });
    expect(await verifySnapshotAttestation('snap-db-1', local.d)).toEqual({ outcome: 'skipped', reason: 'not_server_fetched' });
    expect(local.fetchObject).not.toHaveBeenCalled();

    const done = deps({ attestation: attestation({ status: 'verified' }) });
    expect(await verifySnapshotAttestation('snap-db-1', done.d)).toEqual({ outcome: 'skipped', reason: 'already_decided' });
    expect(done.fetchObject).not.toHaveBeenCalled();
    expect(done.finish).not.toHaveBeenCalled();
  });

  it('reports a lost race to a concurrent verifier as skipped, without counting it', async () => {
    const { d, finish } = deps();
    finish.mockResolvedValueOnce(null);
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'skipped', reason: 'already_decided' });
    expect(recordBackupAttestationMock).not.toHaveBeenCalled();
  });

  it('refuses an attested object larger than the fetch ceiling without fetching it', async () => {
    const att = attestation({
      objects: [
        { role: 'layout', key: `snapshots/${SID}/layout.json`, sha256: sha(layout), size: 17 * 1024 * 1024 },
        { role: 'manifest', key: `snapshots/${SID}/manifest.json`, sha256: sha(manifest), size: manifest.byteLength },
      ],
    });
    const { d, fetchObject } = deps({ attestation: att });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'layout_too_large' });
    expect(fetchObject).not.toHaveBeenCalled();
  });
});

// #7081: the helper attests LOGICAL keys (keyLayout legacy_flat); the server
// fetches the attested objects at their physical keys under the snapshot's
// recorded root.
describe('verifySnapshotAttestation key root (#7081)', () => {
  beforeEach(() => recordBackupAttestationMock.mockReset());
  const P = 'msp/acme';

  it('binds a prefixed snapshot to its logical attestation and fetches the physical control objects', async () => {
    const { d, readKeys } = deps({
      snapshot: { keyLayout: 'prefixed_flat', keyPrefix: P },
      objects: { [`${P}/snapshots/${SID}/manifest.json`]: manifest, [`${P}/snapshots/${SID}/layout.json`]: layout },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
    expect(readKeys().sort()).toEqual([
      `${P}/snapshots/${SID}/layout.json`,
      `${P}/snapshots/${SID}/manifest.json`,
    ]);
  });

  it('still fails a snapshot in a layout this server cannot read with binding_changed', async () => {
    const { d, fetchObject } = deps({ snapshot: { keyLayout: 'device_scoped' } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'binding_changed' });
    expect(fetchObject).not.toHaveBeenCalled();
  });

  it('fails a prefixed snapshot whose recorded root is unreadable, without fetching', async () => {
    const { d, fetchObject } = deps({ snapshot: { keyLayout: 'prefixed_flat', keyPrefix: 'x/snapshots' } });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'key_root_invalid' });
    expect(fetchObject).not.toHaveBeenCalled();
  });

  it('never binds an attestation that claims a physical layout', async () => {
    const { d, fetchObject } = deps({
      attestation: attestation({ keyLayout: 'prefixed_flat' }),
      snapshot: { keyLayout: 'prefixed_flat', keyPrefix: P },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'mismatch', reason: 'binding_changed' });
    expect(fetchObject).not.toHaveBeenCalled();
  });
});

it.each(['off', 'on'])('opaque incremental attestation only checks digest and length (%s)', async flag => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
  try {
    const bytes = Buffer.from('opaque incremental');
    const { d, finish } = deps({
      attestation: manifestOnly({ sha256: sha(bytes), size: bytes.length }, 'parent'),
      objects: { [`snapshots/${SID}/manifest.json`]: bytes },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({ outcome: 'verified' });
    expect(finish).toHaveBeenCalledWith({attestationId: 'att-1', snapshotDbId: 'snap-db-1', status: 'verified', verifyError: null});
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('seed incremental coverage', () => {
  const key = `snapshots/${SID}/manifest.json`;
  function logicalManifest(coverageKind: string) {
    // A carried file is valid here but would fail the full-run reference check.
    return Buffer.from(JSON.stringify({
      id: SID, files: [{ backupPath: 'snapshots/parent/files/a' }], coverageKind,
    }));
  }

  describe.each(['v4', 'single-object'])('%s ordinary snapshot', format => {
    it.each([null, 'parent'])('requires absent coverage for base %s', async parent => {
      for (const coverageKind of [undefined, 'seed_checkpoint', 'selection_complete']) {
        const logical = Buffer.from(JSON.stringify({id: SID, files: [{sourcePath: 'data'}], coverageKind}));
        const fixture = format === 'v4' ? v4Fixture(SID, logical, 1) : null;
        const bytes = fixture?.root ?? logical;
        const { d } = deps({
          snapshot: { coverageKind: null },
          attestation: manifestOnly({ sha256: sha(bytes), size: bytes.length }, parent),
          objects: { [key]: bytes, ...Object.fromEntries(fixture?.segments ?? []) },
        });
        expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual(coverageKind === undefined
          ? { outcome: 'verified' }
          : { outcome: 'mismatch', reason: 'seed_coverage_mismatch' });
      }
    });
  });

  it('checks coverage after leading whitespace across chunks and rejects duplicate keys', async () => {
    const chunks = [Buffer.from(' \n'), Buffer.from('\t {"coverageKind":"seed_checkpoint","coverageKind":"selection_complete"}')];
    const bytes = Buffer.concat(chunks);
    const {d, openObject} = deps({attestation: manifestOnly({sha256: sha(bytes), size: bytes.length}, 'parent')});
    openObject.mockResolvedValueOnce(Readable.from(chunks));
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({
      outcome: 'mismatch', reason: 'manifest_unparseable',
    });
  });

  it.each(['v4', 'single-object'])('%s checks logical coverage and permits parent references', async format => {
    for (const kind of ['seed_checkpoint', 'selection_complete']) {
      const logical = logicalManifest(kind);
      const fixture = format === 'v4' ? v4Fixture(SID, logical, 1) : null;
      const bytes = fixture?.root ?? logical;
      const { d } = deps({
        snapshot: { coverageKind: 'seed_checkpoint' },
        attestation: manifestOnly({ sha256: sha(bytes), size: bytes.length }, 'parent'),
        objects: { [key]: bytes, ...Object.fromEntries(fixture?.segments ?? []) },
      });
      expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual(kind === 'seed_checkpoint'
        ? { outcome: 'verified' }
        : { outcome: 'mismatch', reason: 'seed_coverage_mismatch' });
    }
  });

  it('rejects coverageKind on the v4 root even when it matches the snapshot', async () => {
    const fixture = v4Fixture(SID, logicalManifest('selection_complete'), 1);
    const root = Buffer.from(JSON.stringify({ ...JSON.parse(fixture.root.toString()), coverageKind: 'seed_checkpoint' }));
    const { d } = deps({
      snapshot: { coverageKind: 'seed_checkpoint' },
      attestation: manifestOnly({ sha256: sha(root), size: root.length }, 'parent'),
      objects: { [key]: root, ...Object.fromEntries(fixture.segments) },
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual({
      outcome: 'mismatch', reason: 'manifest_root_invalid',
    });
  });
});

it.each([null, 'parent'])('requires the attested coverage kind even for a base of %s', async parent => {
  for (const kind of [undefined, 'selection_complete', 'seed_checkpoint']) {
    const bytes = Buffer.from(JSON.stringify({id: SID, files: [], coverageKind: kind}));
    const {d} = deps({
      snapshot: {coverageKind: 'seed_checkpoint'},
      attestation: manifestOnly({sha256: sha(bytes), size: bytes.length}, parent),
      objects: {[`snapshots/${SID}/manifest.json`]: bytes},
    });
    expect(await verifySnapshotAttestation('snap-db-1', d)).toEqual(kind === 'seed_checkpoint'
      ? {outcome: 'verified'} : {outcome: 'mismatch', reason: 'seed_coverage_mismatch'});
  }
});

vi.mock('./backupSeedPromotion', () => ({settlePendingSeedSnapshot: vi.fn(), closeSeriesForOrdinaryBackup: vi.fn()}));

it.each(['seed_checkpoint', null])('commits verification with the seed still pending when settlement throws (coverage %s)', async coverageKind => {
  const {db, runOutsideDbContext, withSystemDbAccessContext} = await import('../db');
  const {settlePendingSeedSnapshot} = await import('./backupSeedPromotion');
  const binding = {jobId: 'job', deviceId: 'device', storageIdentity: IDENTITY, keyLayout: 'legacy_flat'};
  const rows = [
    {...binding, keyPrefix: null, snapshotId: SID, coverageKind, seedSeriesId: 'series'},
    {...binding, providerSnapshotId: SID},
  ];
  const state = {status: 'pending', integrityStatus: 'pending', pendingSnapshotDbId: 'snap'};
  const staged = {...state};
  vi.mocked(runOutsideDbContext).mockImplementation(fn => fn());
  vi.mocked(withSystemDbAccessContext).mockImplementation(async fn => {
    const result = await fn();
    Object.assign(state, staged);
    return result;
  });
  vi.mocked(db.select).mockImplementation(() => ({
    from: () => ({where: () => ({for: () => [rows.shift()]})}),
  }) as never);
  vi.mocked(db.update).mockImplementation(() => ({
    set: (values: object) => ({where: () => {
      Object.assign(staged, values);
      return {returning: () => [{id: 'att'}]};
    }}),
  }) as never);
  vi.mocked(settlePendingSeedSnapshot).mockClear().mockRejectedValueOnce(new Error('sensitive query'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await defaultVerifyDeps.finish({attestationId: 'att', snapshotDbId: 'snap', status: 'verified', verifyError: null}))
      .toBe('verified');
    expect(settlePendingSeedSnapshot).toHaveBeenCalledWith('series', 'snap');
    expect(state).toMatchObject({status: 'verified', integrityStatus: 'attested', pendingSnapshotDbId: 'snap'});
    expect(warn).toHaveBeenCalledWith('[BackupAttestation] Seed settlement deferred', {seriesId: 'series', snapshotDbId: 'snap', error: new Error('sensitive query')});
  } finally {
    warn.mockRestore();
  }
});

describe('manifest format at attestation settlement', () => {
  async function settle(status: 'verified' | 'pending', manifestFormatVersion?: 4, changed = false) {
    const { db, runOutsideDbContext, withSystemDbAccessContext } = await import('../db');
    const binding = { jobId: 'job', deviceId: 'device', storageIdentity: IDENTITY, keyLayout: 'legacy_flat' };
    const rows = [
      { ...binding, coverageKind: null, seedSeriesId: null, keyPrefix: null, snapshotId: changed ? 'changed' : SID },
      { ...binding, providerSnapshotId: SID, attemptCount: MAX_VERIFY_ATTEMPTS - 1 },
    ];
    const updates: Record<string, unknown>[] = [];
    vi.mocked(runOutsideDbContext).mockImplementation(fn => fn());
    vi.mocked(withSystemDbAccessContext).mockImplementation(fn => fn());
    vi.mocked(db.select).mockImplementation(() => ({
      from: () => ({ where: () => ({ for: () => [rows.shift()] }) }),
    }) as never);
    vi.mocked(db.update).mockImplementation(() => ({
      set: (values: Record<string, unknown>) => ({ where: () => {
        updates.push(values);
        return { returning: () => [{ id: 'att' }] };
      } }),
    }) as never);
    const ids = { attestationId: 'att', snapshotDbId: 'snap', manifestFormatVersion };
    expect(await defaultVerifyDeps.finish(status === 'pending'
      ? { ...ids, status, verifyError: 'error', charge: 1 }
      : { ...ids, status, verifyError: null })).toBe(changed && status === 'verified' ? 'mismatch' : status);
    return updates;
  }

  it('checks an ordinary complete backup for an open selection only once verified', async () => {
    const {closeSeriesForOrdinaryBackup} = await import('./backupSeedPromotion');
    vi.mocked(closeSeriesForOrdinaryBackup).mockClear();
    await settle('pending');
    await settle('verified', undefined, true);
    expect(closeSeriesForOrdinaryBackup).not.toHaveBeenCalled();
    await settle('verified');
    expect(closeSeriesForOrdinaryBackup).toHaveBeenCalledExactlyOnceWith('snap', 'device', IDENTITY);
  });

  it('preserves single-object settlement and index invalidation', async () => {
    expect(await settle('verified')).toEqual([
      { status: 'verified', verifyError: null, verifiedAt: expect.any(Date) },
      { integrityStatus: 'attested' },
      { fileIndexStatus: 'none', fileIndexError: null },
    ]);
    expect(await settle('pending')).toEqual([
      { attemptCount: MAX_VERIFY_ATTEMPTS, nextAttemptAt: null, verifyError: 'error' },
    ]);
  });

  it.each(['verified', 'pending'] as const)('merges the marker only into the bound snapshot on %s', async status => {
    const updates = await settle(status, 4);
    expect(updates.filter(update => update.metadata)).toHaveLength(1);
    expect((await settle(status, 4, true)).some(update => update.metadata)).toBe(false);
  });
});
