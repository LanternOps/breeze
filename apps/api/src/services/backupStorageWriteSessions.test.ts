import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { ListPartsCommand, S3Client } from '@aws-sdk/client-s3';
import { Semaphore } from '../utils/semaphore';
import {
  HeadBucket,
  STORAGE_HEAD_CONCURRENCY,
  STORAGE_HEAD_OBJECTS_PER_SECOND,
  STORAGE_SESSION_OBJECT_BURST,
  STORAGE_SESSION_OBJECT_MAX_RATE,
  evaluateStorageSessionBudget,
  STORAGE_SESSION_CALLS_PER_MINUTE,
  STORAGE_SESSION_CALL_BURST,
} from './backupStorageSessionBudget';
import { join } from 'node:path';
import * as roots from './backupOriginKeyRoots';
import { manifestSegmentsEnabledForOrg } from './backupManifestSegmentsFlag';
import * as provider from './backupProviderConfig';
import * as snapshotStorage from './backupSnapshotStorage';
import * as dbModule from '../db';
import { normalizeStorageIdentity } from './backupStorageIdentity';
import { drizzleBrokeredReadStore } from './backupStorageSessionStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKUP_ORPHAN_MANIFEST_MAX_AGE_MS_DEFAULT } from './backupGcKnobs';
import { MAX_WRITE_URL_TTL_SECONDS } from './backupStoragePresign';
import { SNAPSHOT_TAKEOVER_MAX_AGE_MS } from './backupSnapshotIdReservations';
import {
  STORAGE_WRITE_SESSION_DEADLINE_MS,
  STORAGE_WRITE_SESSION_MAX_CALLS,
  STORAGE_WRITE_SESSION_MAX_OBJECTS,
  STORAGE_WRITE_CAPABILITIES,
  STORAGE_WRITE_PART_SIZE_BYTES,
  STORAGE_WRITE_TRANSFER_MARGIN_MS,
  appliedEncryptionOf,
  authorizeWriteKey,
  buildWriteEnvelope,
  defaultWriteSessionDeps,
  resolveWriteSessionObjects,
  decideResumeTarget,
  decideWriteBrokering,
  __writeSessionInternals,
  headWriteSessionObjects,
  helperStorageIdentity,
  isAllowedWriteListPrefix,
  logStorageFailure,
  resolveMintKeyRoot,
  urlExpiresIn,
  validateCompletedParts,
  writeDeleteDecision,
  type ResumeTargetView,
} from './backupStorageWriteSessions';

const ID = 'snapshot-20261108T120000Z-0123456789abcdef01234567';
const OTHER = 'snapshot-20261108T120000Z-fedcba9876543210fedcba98';

describe('headWriteSessionObjects', () => {
  const providerConfig = { bucket: 'tenant-bucket', region: 'us-east-1' };
  const session = {
    id: 'session-1', storageIdentity: normalizeStorageIdentity('s3', providerConfig),
  } as Parameters<typeof headWriteSessionObjects>[0];
  const reservation = {
    snapshotId: ID, keyLayout: 'prefixed_flat', keyPrefix: 'tenant',
  } as Parameters<typeof headWriteSessionObjects>[1];
  const key = `snapshots/${ID}/files/a`;
  const metadata = { size: 4, etag: '"e"', sha256: null };
  const head = vi.fn();
  const read = (keys: string[]) => headWriteSessionObjects(session, reservation, keys, fn => fn(), () => head);

  beforeEach(() => {
    session.id = crypto.randomUUID();
    head.mockReset().mockResolvedValue(metadata);
    vi.spyOn(provider, 'resolveBackupWriteCommandDestination').mockResolvedValue(
      provider.buildBackupWriteCommandDestination({ provider: 's3', providerConfig, encryption: false }),
    );
    vi.spyOn(drizzleBrokeredReadStore, 'consumeBudget').mockResolvedValue({
      kind: 'granted', next: { callCount: 1, resolvedObjectCount: 1, rateCallsAvailable: 1, rateObjectsAvailable: 1, rateRefilledAt: new Date() },
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it.each([
    { latency: 20, elapsed: 306_020 },
    { latency: 50, elapsed: 489_650 },
  ])('checks 244,722 objects at $latency ms with competing control calls', async ({ latency, elapsed }) => {
    vi.useFakeTimers({ now: 0 });
    // Warm session, HEAD rate learned and the initial call burst already spent.
    // One other control call per four-batch window. No DB, network or disk delay.
    let budget = {
      callCount: STORAGE_SESSION_CALL_BURST, resolvedObjectCount: 0, rateRefilledAt: new Date(),
      maxCalls: STORAGE_WRITE_SESSION_MAX_CALLS, maxResolvedObjects: STORAGE_WRITE_SESSION_MAX_OBJECTS,
      rateCallsAvailable: 0, rateObjectsAvailable: STORAGE_SESSION_OBJECT_BURST,
    };
    vi.mocked(drizzleBrokeredReadStore.consumeBudget).mockImplementation(async (_, request, now) => {
      const result = evaluateStorageSessionBudget(budget, request, now);
      if (result.kind === 'granted') budget = { ...budget, ...result.next };
      return result;
    });
    // Reads starting together share a completion timer. Each still takes its
    // own semaphore slots and runs under the service's own abort timer.
    let wave: Promise<typeof metadata> | undefined;
    const reader = () => async () => {
      wave ??= new Promise(resolve => setTimeout(() => {
        wave = undefined;
        resolve(metadata);
      }, latency));
      return wave;
    };
    const interval = 60_000 / STORAGE_SESSION_CALLS_PER_MINUTE;
    const allowance = (STORAGE_SESSION_CALL_BURST - 1) * interval;
    let callNext = STORAGE_SESSION_CALL_BURST * interval;
    let headNext = 0;
    const sleepUntil = async (time: number) => {
      if (time > Date.now()) await new Promise(resolve => setTimeout(resolve, time - Date.now()));
    };
    const pace = async () => {
      const start = Math.max(callNext, Date.now());
      callNext = start + interval;
      await sleepUntil(start - allowance);
    };
    let checked = 0;
    let issued = 0;
    const batch = async (size: number) => {
      const offset = issued;
      issued += size;
      const start = Math.max(headNext, Date.now());
      headNext = start + size * 1000 / STORAGE_HEAD_OBJECTS_PER_SECOND;
      await sleepUntil(start);
      await pace();
      const result = await headWriteSessionObjects(session, reservation,
        Array.from({ length: size }, (_, i) => key + (offset + i)), fn => fn(), reader);
      if (result.status !== 200) throw new Error('HEAD returned ' + result.status);
      checked += result.body.objects.length;
    };
    const otherCall = async () => {
      await pace();
      const result = await drizzleBrokeredReadStore.consumeBudget(session.id, { calls: 1, objects: 0 }, new Date());
      if (result?.kind !== 'granted') throw new Error('Competing call refused');
    };
    for (let remaining = 244_722; remaining > 0;) {
      const calls = [otherCall()];
      while (calls.length <= 4 && remaining > 0) {
        const size = Math.min(remaining, 100);
        calls.push(batch(size));
        remaining -= size;
      }
      let done = false;
      const window = Promise.all(calls);
      const finish = () => { done = true; };
      void window.then(finish, finish);
      while (!done) await vi.advanceTimersToNextTimerAsync();
      await window;
    }
    expect(budget.callCount).toBe(STORAGE_SESSION_CALL_BURST + 2448 + 612);
    expect(checked).toBe(244_722);
    expect(Date.now()).toBe(elapsed);
  }, 60_000);

  it('accepts a check just before five seconds', async () => {
    vi.useFakeTimers();
    head.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 4999));
      return metadata;
    });
    const pending = read([key]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(await pending).toMatchObject({ body: { denied: [] } });
  });

  it('closes the cached reader when the session is revoked', async () => {
    const destroy = vi.fn();
    const factory = () => Object.assign(vi.fn(async () => metadata), { destroy });
    await headWriteSessionObjects(session, reservation, [key], fn => fn(), factory);
    vi.mocked(drizzleBrokeredReadStore.consumeBudget).mockResolvedValueOnce(null);
    expect(await read([key])).toMatchObject({ status: 410 });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('shares a reader until credentials change and drops the idle entry', async () => {
    vi.useFakeTimers();
    const destroy = vi.fn();
    const factory = vi.fn(() => Object.assign(vi.fn(async () => metadata), { destroy }));
    const batch = () => headWriteSessionObjects(session, reservation, [key], fn => fn(), factory);
    await Promise.all([batch(), batch(), batch()]);
    expect(factory).toHaveBeenCalledTimes(1);
    vi.mocked(provider.resolveBackupWriteCommandDestination).mockResolvedValue(
      provider.buildBackupWriteCommandDestination({
        provider: 's3', providerConfig: { ...providerConfig, accessKeyId: 'rotated' }, encryption: false,
      }),
    );
    await batch();
    expect(factory).toHaveBeenCalledTimes(2);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(__writeSessionInternals.hasHeadSession(session.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(__writeSessionInternals.hasHeadSession(session.id)).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(2);
    await batch();
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('lets another organization proceed while the first has queued work', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    head.mockImplementation(async () => { await gate; return metadata; });
    const pending = Promise.all(Array.from({ length: 10 }, (_, i) => headWriteSessionObjects(
      { ...session, id: session.id + i, orgId: 'busy' }, reservation, Array(25).fill(key), fn => fn(), () => head,
    )));
    await vi.advanceTimersByTimeAsync(0);
    const fast = vi.fn(async () => metadata);
    const other = headWriteSessionObjects({ ...session, orgId: 'other' }, reservation, [key], fn => fn(), () => fast);
    await vi.advanceTimersByTimeAsync(0);
    const counts = [head.mock.calls.length, fast.mock.calls.length];
    release();
    await Promise.all([pending, other]);
    expect(counts).toEqual([60, 1]);
  });

  it('reports the refill time without charging a refused batch', async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 4; i++) await read(Array(100).fill(key));
    expect(await read(Array(80).fill(key))).toMatchObject({ status: 429, retryAfterSeconds: 1, retryAfterMs: 80 });
    expect(drizzleBrokeredReadStore.consumeBudget).toHaveBeenCalledTimes(4);
  });

  it('shares a burst across requests, while a second session proceeds and cancellation refunds unsent reads', async () => {
    vi.useFakeTimers();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    head.mockImplementation(async () => { await gate; return metadata; });
    const batch = () => headWriteSessionObjects(session, reservation, Array(100).fill(key), fn => fn(), () => head, controller.signal);
    const pending = Promise.all(Array.from({ length: 4 }, batch));
    await vi.advanceTimersByTimeAsync(0);
    const active = head.mock.calls.length;
    const blocked = read([key]);
    const fast = vi.fn(async () => metadata);
    const second = headWriteSessionObjects({ ...session, id: 'second' }, reservation, [key], fn => fn(),
      () => fast);
    await vi.advanceTimersByTimeAsync(0);
    const proceeded = fast.mock.calls.length;
    controller.abort();
    release();
    await pending;
    expect(active).toBe(25);
    expect((await blocked).status).toBe(429);
    expect(proceeded).toBe(1);
    expect((await second).status).toBe(200);
    expect(head).toHaveBeenCalledTimes(25);
    expect(warning).not.toHaveBeenCalled();
    expect((await read(Array(100).fill(key))).status).toBe(200);
  });

  it('denies a timed out read even if it finishes with metadata', async () => {
    vi.useFakeTimers();
    head.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 5100));
      return metadata;
    });
    const pending = read([key]);
    await vi.advanceTimersByTimeAsync(5100);
    expect(await pending).toMatchObject({ status: 200, body: { objects: [], denied: [{ key, code: 'timeout' }] } });
    expect(head.mock.calls[0]![1].aborted).toBe(true);
  });

  it('refuses a legacy-flat base segment when no row belongs to the session org', async () => {
    const key = `snapshots/${OTHER}/manifest-parts/000511-${'a'.repeat(64)}.bin`;
    vi.spyOn(roots, 'loadOriginKeyRootRows').mockResolvedValue(new Map());
    const presignGet = vi.fn().mockResolvedValue('signed');
    const result = await resolveWriteSessionObjects(
      { ...session, orgId: 'tenant', deadline: new Date(Date.now() + 60_000), controlKeys: [`snapshots/${OTHER}/manifest.json`] },
      { ...reservation, state: 'reserved', keyLayout: 'legacy_flat', keyPrefix: null },
      [{ method: 'GET', key }],
      { ...defaultWriteSessionDeps, storage: { ...defaultWriteSessionDeps.storage, presignGet } },
    );
    expect(result).toMatchObject({ status: 409, code: 'base_key_root_invalid' });
    expect(presignGet).not.toHaveBeenCalled();
  });

  it('grants only GETs of manifest segments for the pinned base under the same physical root', async () => {
    const key = `snapshots/${OTHER}/manifest-parts/000000-${'a'.repeat(64)}.bin`;
    const rejected = [
      key.replace(OTHER, 'another-base'), key.replace(OTHER, 'another-org'), key.replace('000000-', '00000-'),
      key.replace('000000-', '000512-'), key.replace('aa', 'AA'), key + '.gz', key.replace('manifest-parts', 'other'),
    ];
    const load = vi.spyOn(roots, 'loadOriginKeyRootRows').mockResolvedValue(new Map([[OTHER, reservation]]));
    const presignGet = vi.fn().mockResolvedValue('signed');
    const result = await resolveWriteSessionObjects(
      { ...session, orgId: 'tenant', deadline: new Date(Date.now() + 60_000), controlKeys: [`snapshots/${OTHER}/manifest.json`] },
      { ...reservation, state: 'reserved' },
      [{ method: 'GET', key }, ...rejected.map(k => ({ method: 'GET' as const, key: k })), { method: 'PUT', key, size: 5 }],
      { ...defaultWriteSessionDeps, storage: { ...defaultWriteSessionDeps.storage, presignGet } },
    );
    expect(result).toMatchObject({ status: 200, body: {
      objects: [{ method: 'GET', key }],
      denied: [...rejected.map(k => ({ method: 'GET', key: k })), { method: 'PUT', key }],
    } });
    expect(load).toHaveBeenCalledWith({ orgId: 'tenant', storageIdentity: session.storageIdentity, originSnapshotIds: [OTHER] });
    expect(presignGet).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'tenant/' + key, expect.any(Number), expect.anything());
  });

  it('signs a mixed batch with one upload client, whatever comes first, and closes it', async () => {
    const signing = { ...providerConfig, accessKey: 'AKIDEXAMPLE', secretKey: 'secret' };
    vi.mocked(provider.resolveBackupWriteCommandDestination).mockResolvedValue(
      provider.buildBackupWriteCommandDestination({ provider: 's3', providerConfig: signing, encryption: false }),
    );
    const answers = [[{ objectKey: key, uploadId: 'u-1' }], [{ h: null }]];
    vi.spyOn(dbModule.db, 'select').mockImplementation((() => ({ from: () => ({ where: async () => answers.shift() }) })) as never);
    vi.spyOn(dbModule.db, 'update').mockImplementation((() => ({ set: () => ({ where: async () => undefined }) })) as never);
    const build = vi.spyOn(snapshotStorage, 'buildS3StorageClient');
    const destroy = vi.spyOn(S3Client.prototype, 'destroy');
    const result = await resolveWriteSessionObjects(
      { ...session, orgId: 'tenant', deadline: new Date(Date.now() + 60_000), controlKeys: [], conditionalWrites: true,
        storageIdentity: normalizeStorageIdentity('s3', signing) } as typeof session,
      { ...reservation, state: 'reserved' },
      [{ method: 'GET', key }, { method: 'PUT', key, size: 5 }, { method: 'UPLOAD_PART', key, uploadId: 'u-1', partNumber: 1, size: 5 }],
    );
    if (result.status !== 200) throw new Error('Expected a resolved batch, got ' + JSON.stringify(result));
    expect(result.body.objects.map((o) => o.method)).toEqual(['GET', 'PUT', 'UPLOAD_PART']);
    for (const o of result.body.objects) {
      const url = new URL(o.url);
      expect(url.pathname).toBe('/tenant/' + key);
      // A checksum signed here would be that of an empty body, and storage
      // would refuse the real upload.
      if (o.method !== 'GET') expect([...url.searchParams.keys()].filter((name) => /checksum/i.test(name))).toEqual([]);
    }
    expect(build).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('rechecks 100 objects in a third of the time of the old 13 waves and preserves actual sizes and digests', async () => {
    const keys = Array.from({ length: 100 }, (_, i) => key + i);
    const store = new Map(keys.map((k, i) => ['tenant/' + k, {
      ...metadata, size: i === 1 ? 3 : 4, sha256: Buffer.alloc(32, i).toString('base64'),
    }]));
    store.delete('tenant/' + keys[2]);
    vi.useFakeTimers();
    try {
      let active = 0;
      let peak = 0;
      head.mockImplementation(async (physical: string) => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, physical.endsWith('/a0') ? 15 : 10));
        active--;
        return store.get(physical) ?? null;
      });
      const start = Date.now();
      const pending = read(keys);
      await vi.advanceTimersByTimeAsync(45);
      expect(await pending).toEqual({ status: 200, body: {
        objects: keys.filter(k => store.has('tenant/' + k)).map(k => ({ key: k, ...store.get('tenant/' + k) })),
        denied: [{ key: keys[2], code: 'not_found' }],
      } });
      expect(Date.now() - start).toBeLessThanOrEqual(45);
      expect(peak).toBeLessThanOrEqual(25);
      expect(head).toHaveBeenCalledTimes(100);
      expect(drizzleBrokeredReadStore.consumeBudget).toHaveBeenCalledExactlyOnceWith(
        session.id, { calls: 1, objects: 0 }, expect.any(Date));
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds simultaneous store reads across concurrent requests', async () => {
    let peak = 0;
    let active = 0;
    head.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return metadata;
    });
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      read(Array.from({ length: 100 }, (_, i) => key + i))));
    expect(results.every(result => result.status === 200)).toBe(true);
    expect(head).toHaveBeenCalledTimes(400);
    expect(peak).toBe(25);
  });

  it('bounds reads across nine busy sessions', async () => {
    let peak = 0;
    let active = 0;
    head.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return metadata;
    });
    await Promise.all(Array.from({ length: 9 }, (_, i) => headWriteSessionObjects(
      { ...session, id: session.id + i, orgId: String(i) }, reservation, Array(25).fill(key), fn => fn(), () => head,
    )));
    expect(head).toHaveBeenCalledTimes(225);
    expect(peak).toBe(200);
  });

  it('charges a provider 403 like a miss and returns forbidden alongside hits', async () => {
    head.mockRejectedValueOnce({ $metadata: { httpStatusCode: 403 } }).mockResolvedValueOnce(null);
    expect(await read([key, key + 'b', key + 'c'])).toEqual({ status: 200, body: {
      objects: [{ key: key + 'c', ...metadata }],
      denied: [{ key, code: 'forbidden' }, { key: key + 'b', code: 'not_found' }],
    } });
    expect(drizzleBrokeredReadStore.consumeBudget).toHaveBeenCalledExactlyOnceWith(
      session.id, { calls: 1, objects: 0 }, expect.any(Date));
  });

  it('discards earlier hits on provider failure after charging the call before I/O', async () => {
    const runs = vi.spyOn(Semaphore.prototype, 'run');
    const keys = Array.from({ length: 18 }, (_, i) => key + i);
    head.mockImplementation(async (physical: string) => {
      if (physical.endsWith('/a9')) throw { $metadata: { httpStatusCode: 503 } };
      return metadata;
    });
    expect(await read([...keys, 'invalid'])).toEqual({ status: 502, code: 'storage_error' });
    const permits = new Set(runs.mock.contexts as Semaphore[]);
    expect(permits.size).toBe(3);
    for (const permit of permits) {
      expect(permit.inUse).toBe(0);
      expect(permit.waiting).toBe(0);
    }
    expect(head).toHaveBeenCalledWith('tenant/' + keys[9], expect.any(AbortSignal));
    expect(drizzleBrokeredReadStore.consumeBudget).toHaveBeenCalledExactlyOnceWith(
      session.id, { calls: 1, objects: 0 }, expect.any(Date));
    expect(drizzleBrokeredReadStore.consumeBudget).toHaveBeenCalledBefore(head);
  });

  it('denies key_too_long when the reservation prefix pushes the physical key over 1024 bytes', async () => {
    const long = key.padEnd(1024, 'x');
    expect(await read([long])).toEqual({ status: 200, body: {
      objects: [], denied: [{ key: long, code: 'key_too_long' }],
    } });
    expect(head).not.toHaveBeenCalled();
    expect(drizzleBrokeredReadStore.consumeBudget).toHaveBeenCalledExactlyOnceWith(
      session.id, { calls: 1, objects: 0 }, expect.any(Date));
  });
});

describe('authorizeWriteKey (exact-key rule)', () => {
  it.each([
    [`snapshots/${ID}/manifest.json`, 'ok'],
    [`snapshots/${ID}/files/a/b.bin`, 'ok'],
    [`snapshots/${OTHER}/files/a.bin`, 'outside_reservation'],
    [`snapshots/${ID}/../${OTHER}/files/a.bin`, 'invalid_key'],
    [`snapshots/${ID}//files/a.bin`, 'invalid_key'],
    [`snapshots/${ID}/files/`, 'invalid_key'],
    [`snapshots/${ID}`, 'invalid_key'],
    [`other/${ID}/files/a.bin`, 'invalid_key'],
    [`snapshots/${ID}/files/a\u0000b`, 'invalid_key'],
    [`snapshots/${ID}/${'x'.repeat(1100)}`, 'invalid_key'],
  ])('%s → %s', (key, expected) => {
    expect(authorizeWriteKey(key, ID)).toBe(expected);
  });

  it('compares the id verbatim (no case folding)', () => {
    expect(authorizeWriteKey(`snapshots/${ID.toUpperCase()}/manifest.json`, ID)).toBe('outside_reservation');
  });
});

describe('isAllowedWriteListPrefix', () => {
  it.each([
    [`snapshots/${ID}/`, true],
    [`snapshots/${ID}/files/`, true],
    [`snapshots/${ID}`, false],
    [`snapshots/${ID}/files`, false],
    [`snapshots/`, false],
    [`snapshots/${OTHER}/`, false],
    [`snapshots/${ID}/../`, false],
    [`snapshots/${ID}//`, false],
    [`snapshots/${ID}/./`, false],
  ])('%s → %s', (prefix, expected) => {
    expect(isAllowedWriteListPrefix(prefix, ID)).toBe(expected);
  });
});

describe('writeDeleteDecision', () => {
  const lease = `snapshots/${ID}/upload.lease`;
  const manifest = `snapshots/${ID}/manifest.json`;
  it('allows any key under the prefix while reserved, except one being completed', () => {
    expect(writeDeleteDecision(manifest, ID, 'reserved', new Set())).toBe('ok');
    expect(writeDeleteDecision(manifest, ID, 'reserved', new Set([manifest]))).toBe('upload_completing');
  });
  it('allows only the upload lease once sealing or published', () => {
    expect(writeDeleteDecision(lease, ID, 'sealing', new Set())).toBe('ok');
    expect(writeDeleteDecision(lease, ID, 'published', new Set())).toBe('ok');
    expect(writeDeleteDecision(manifest, ID, 'sealing', new Set())).toBe('reservation_sealed');
    expect(writeDeleteDecision(manifest, ID, 'published', new Set())).toBe('reservation_sealed');
  });
  it('refuses everything for other states and keys outside the reservation', () => {
    expect(writeDeleteDecision(lease, ID, 'abandoned', new Set())).toBe('reservation_sealed');
    expect(writeDeleteDecision(`snapshots/${OTHER}/manifest.json`, ID, 'reserved', new Set())).toBe('outside_reservation');
  });
});

describe('decideWriteBrokering', () => {
  const base = {
    device: { orgId: 'org-1', backupWriteProtocolVersion: 1, agentServerUrl: 'https://api.breeze.example' },
    orgId: 'org-1',
    provider: 's3',
    providerConfig: { bucket: 'b', region: 'us-east-1', endpoint: 'https://storage.example' },
    publicOrigins: ['https://api.breeze.example'],
  };

  it('brokers a capable helper writing to S3 over https', () => {
    expect(decideWriteBrokering(base)).toEqual({ ok: true, baseUrl: 'https://api.breeze.example' });
  });

  it('prefers the protocol the heartbeat reported over the stored column', () => {
    expect(decideWriteBrokering({ ...base, reportedWriteProtocolVersion: 0 })).toEqual({ ok: false, reason: 'helper_unsupported' });
    expect(decideWriteBrokering({
      ...base,
      device: { ...base.device, backupWriteProtocolVersion: 0 },
      reportedWriteProtocolVersion: 1,
    }).ok).toBe(true);
  });

  it('waits for a device whose helper has not reported its protocol yet, whatever the destination', () => {
    const unreported = { ...base.device, backupWriteProtocolVersion: null };
    expect(decideWriteBrokering({ ...base, device: unreported })).toEqual({ ok: false, reason: 'helper_unreported' });
    // Not "unsupported": the legacy destination is never chosen for a helper
    // whose capability is simply not known yet.
    expect(decideWriteBrokering({ ...base, device: unreported, provider: 'b2' })).toEqual({ ok: false, reason: 'helper_unreported' });
  });

  it('decides an unreported device by the protocol this heartbeat reports', () => {
    const unreported = { ...base.device, backupWriteProtocolVersion: null };
    expect(decideWriteBrokering({ ...base, device: unreported, reportedWriteProtocolVersion: 0 }))
      .toEqual({ ok: false, reason: 'helper_unsupported' });
    expect(decideWriteBrokering({ ...base, device: unreported, reportedWriteProtocolVersion: 1 }))
      .toEqual({ ok: true, baseUrl: 'https://api.breeze.example' });
  });

  it.each([
    ['device_org_mismatch', { device: { ...base.device, orgId: 'org-2' } }],
    ['device_org_mismatch', { device: null }],
    ['helper_unsupported', { device: { ...base.device, backupWriteProtocolVersion: 0 } }],
    ['provider_not_s3', { provider: 'local' }],
    ['insecure_endpoint', { providerConfig: { ...base.providerConfig, endpoint: 'http://storage.example' } }],
    ['server_origin_mismatch', { device: { ...base.device, agentServerUrl: 'https://elsewhere.example' } }],
    ['server_origin_unavailable', { device: { ...base.device, agentServerUrl: null }, publicOrigins: [] }],
    ['insecure_server_origin', { device: { ...base.device, agentServerUrl: null }, publicOrigins: ['http://api.breeze.example'] }],
  ])('%s', (reason, patch) => {
    expect(decideWriteBrokering({ ...base, ...(patch as object) } as typeof base)).toEqual({ ok: false, reason });
  });
});

describe('buildWriteEnvelope', () => {
  it.each([
    [undefined, false], ['off', false], ['on', true], ['canary', true],
  ] as const)('offers manifest segments only when enabled for the job org (%s)', (setting, offered) => {
    const org = '11111111-1111-4111-8111-111111111111';
    vi.stubEnv('BACKUP_MANIFEST_SEGMENTS', setting);
    vi.stubEnv('BACKUP_MANIFEST_SEGMENTS_ORG_IDS', org);
    const envelope = (orgId: string) => buildWriteEnvelope({
      sessionId: ID, token: 'token', baseUrl: 'https://api.example', expiresAt: new Date(),
      deadline: new Date(), snapshotId: ID, conditionalWrites: true, storageIdentity: 's3', now: new Date(),
      manifestSegments: manifestSegmentsEnabledForOrg(orgId),
    });
    expect(envelope(org).capabilities).toEqual([...STORAGE_WRITE_CAPABILITIES, ...(offered ? ['manifest_segments_v1'] : [])]);
    expect(envelope('22222222-2222-4222-8222-222222222222').capabilities)
      .toEqual([...STORAGE_WRITE_CAPABILITIES, ...(setting === 'on' ? ['manifest_segments_v1'] : [])]);
    expect(STORAGE_WRITE_CAPABILITIES).not.toContain('manifest_segments_v1');
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(['off', 'on'])('matches the wire contract for an ordinary backup (flag %s)', (flag) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
    const envelope = buildWriteEnvelope({
      manifestSegments: false,
      sessionId: '11111111-1111-4111-8111-111111111111',
      token: 'T'.repeat(43),
      baseUrl: 'https://api.breeze.example',
      expiresAt: new Date('2026-11-08T12:15:00.900Z'),
      deadline: new Date('2026-11-09T12:00:00Z'),
      snapshotId: ID,
      conditionalWrites: true,
      storageIdentity: 's3|https://storage.example|us-east-1|bucket-a',
      now: new Date('2026-11-08T12:00:00Z'),
    });
    expect(envelope).toStrictEqual({
      version: 1,
      scope: 'snapshot_write',
      sessionId: '11111111-1111-4111-8111-111111111111',
      token: 'T'.repeat(43),
      baseUrl: 'https://api.breeze.example',
      expiresAt: '2026-11-08T12:15:00Z',
      expiresIn: 900,
      deadline: '2026-11-09T12:00:00Z',
      deadlineIn: 86400,
      snapshotId: ID,
      capabilities: ['resolve_batch', 'renew', 'put', 'multipart', 'list', 'delete', 'resume', 'digest_put', 'head'],
      maxBatch: 100,
      partSizeBytes: 64 * 1024 * 1024,
      conditionalWrites: true,
      storageIdentity: 's3|https://storage.example|us-east-1|bucket-a',
      controlRate: { perMinute: 600, burst: 600 },
    });
    expect(envelope.controlRate).toEqual({
      perMinute: STORAGE_SESSION_CALLS_PER_MINUTE,
      burst: STORAGE_SESSION_CALL_BURST,
    });
    expect(STORAGE_WRITE_CAPABILITIES).toContain('resume');
    expect(STORAGE_WRITE_PART_SIZE_BYTES).toBe(64 * 1024 * 1024);
  });

  it('tells a seed slice what it may spend', () => {
    const envelope = buildWriteEnvelope({
      manifestSegments: false,
      sessionId: '11111111-1111-4111-8111-111111111111',
      token: 'T'.repeat(43),
      baseUrl: 'https://api.breeze.example',
      expiresAt: new Date('2026-11-08T12:15:00Z'),
      deadline: new Date('2026-11-09T12:00:00Z'),
      snapshotId: ID,
      conditionalWrites: true,
      storageIdentity: 's3|https://storage.example|us-east-1|bucket-a',
      now: new Date('2026-11-08T12:00:00Z'),
      seedSlice: true,
    });
    expect(envelope.limits).toEqual({ maxCalls: 200_000, maxResolvedObjects: 2_000_000 });
  });

  it('never reports negative seconds remaining once now has passed the target', () => {
    const envelope = buildWriteEnvelope({
      manifestSegments: false,
      sessionId: '11111111-1111-4111-8111-111111111111',
      token: 'T'.repeat(43),
      baseUrl: 'https://api.breeze.example',
      expiresAt: new Date('2026-11-08T12:00:00Z'),
      deadline: new Date('2026-11-08T12:00:00Z'),
      snapshotId: ID,
      conditionalWrites: true,
      storageIdentity: 's3|https://storage.example|us-east-1|bucket-a',
      now: new Date('2026-11-08T12:05:00Z'),
    });
    expect(envelope.expiresIn).toBe(0);
    expect(envelope.deadlineIn).toBe(0);
  });
});

describe('delete settle window', () => {
  it('outlasts the longest a single delete call can run against storage', async () => {
    const { STORAGE_WRITE_DELETE_MAX_KEYS, STORAGE_DELETE_SETTLE_MS } = await import('./backupStorageWriteSessions');
    const { DELETE_OBJECTS_BATCH_KEYS, STORAGE_CALL_TIMEOUT_MS } = await import('./backupStoragePresign');
    // One delete request may send ceil(max keys / batch) storage calls, each
    // bounded by the per-call timeout. The cleanup job may only clear an
    // in-flight delete marker once every such call must have ended; raising
    // the key cap or the timeout without revisiting the window fails here.
    const worstCaseMs = Math.ceil(STORAGE_WRITE_DELETE_MAX_KEYS / DELETE_OBJECTS_BATCH_KEYS) * STORAGE_CALL_TIMEOUT_MS;
    expect(DELETE_OBJECTS_BATCH_KEYS).toBeGreaterThan(0);
    expect(worstCaseMs * 2).toBeLessThanOrEqual(STORAGE_DELETE_SETTLE_MS);
  });
});

describe('helperStorageIdentity', () => {
  it('is the identity the helper\'s own S3 provider reports for the same destination', () => {
    expect(helperStorageIdentity('s3', { endpoint: 'https://storage.example', region: 'us-east-1', bucket: 'b' }))
      .toBe('s3|https://storage.example|us-east-1|b');
  });
  it('keeps the configured spelling verbatim (no normalization) and blanks missing fields', () => {
    expect(helperStorageIdentity('s3', { endpoint: 'https://Storage.example/', bucket: 'B ' }))
      .toBe('s3|https://Storage.example/||B ');
    expect(helperStorageIdentity('s3', { endpoint: 42, region: null, bucket: 'b' })).toBe('s3|||b');
  });
});

describe('appliedEncryptionOf', () => {
  const ARN = 'arn:aws:kms:us-east-1:000000000000:key/1111-2222';
  const none = { algorithm: null, kmsKeyId: null };
  it('is null when nothing was requested and storage confirmed nothing', () => {
    expect(appliedEncryptionOf({ mode: 'disabled' }, none)).toBeNull();
  });
  it('reports what storage confirmed, what was requested, and whether they match', () => {
    expect(appliedEncryptionOf({ mode: 's3-sse-s3' }, { algorithm: 'AES256', kmsKeyId: null }))
      .toEqual({ algorithm: 'AES256', requested: { algorithm: 'AES256' }, matches: true });
    expect(appliedEncryptionOf({ mode: 'disabled' }, { algorithm: 'AES256', kmsKeyId: null }))
      .toEqual({ algorithm: 'AES256', requested: null, matches: true });
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: ARN }, { algorithm: 'aws:kms', kmsKeyId: ARN }))
      .toEqual({ algorithm: 'aws:kms', kmsKeyId: ARN, requested: { algorithm: 'aws:kms', kmsKeyId: ARN }, matches: true });
  });
  it('accepts a key id or alias request confirmed as the key ARN', () => {
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: '1111-2222' }, { algorithm: 'aws:kms', kmsKeyId: ARN })?.matches).toBe(true);
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: 'alias/backups' }, { algorithm: 'aws:kms', kmsKeyId: ARN })?.matches).toBe(true);
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: 'arn:aws:kms:us-east-1:000000000000:alias/backups' }, { algorithm: 'aws:kms', kmsKeyId: ARN })?.matches).toBe(true);
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: '1111-2222' }, { algorithm: 'aws:kms', kmsKeyId: null })?.matches).toBe(true);
  });
  it('fails closed on an explicit mismatch confirmed by a probe part after a silent create', () => {
    // createMultipartUpload reports the probe part's answer as-is.
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: 'backup-key' }, { algorithm: 'AES256', kmsKeyId: null }))
      .toEqual({ algorithm: 'AES256', requested: { algorithm: 'aws:kms', kmsKeyId: 'backup-key' }, matches: false });
    expect(appliedEncryptionOf({ mode: 's3-sse-s3' }, { algorithm: 'aws:kms', kmsKeyId: 'arn:aws:kms:k' })?.matches).toBe(false);
  });
  it('accepts a key name confirmed in the MinIO form arn:aws:kms:<name>, and only that exact name', () => {
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: 'backup-key' }, { algorithm: 'aws:kms', kmsKeyId: 'arn:aws:kms:backup-key' })?.matches).toBe(true);
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: 'backup-key' }, { algorithm: 'aws:kms', kmsKeyId: 'arn:aws:kms:other-key' })?.matches).toBe(false);
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: 'backup-key' }, { algorithm: 'aws:kms', kmsKeyId: 'arn:aws:kms:backup-key-2' })?.matches).toBe(false);
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: 'key' }, { algorithm: 'aws:kms', kmsKeyId: 'arn:aws:kms:other:key' })?.matches).toBe(false);
  });
  it('reports an explicit mismatch when storage confirms nothing, another algorithm or another key', () => {
    expect(appliedEncryptionOf({ mode: 's3-sse-s3' }, none))
      .toEqual({ algorithm: null, requested: { algorithm: 'AES256' }, matches: false });
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: ARN }, { algorithm: 'AES256', kmsKeyId: null })?.matches).toBe(false);
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: ARN }, { algorithm: 'aws:kms', kmsKeyId: `${ARN}-other` })?.matches).toBe(false);
    expect(appliedEncryptionOf({ mode: 's3-sse-kms', keyId: '1111' }, { algorithm: 'aws:kms', kmsKeyId: ARN })?.matches).toBe(false);
  });
});

describe('write URL transfer margin', () => {
  it('covers a maximum-size part on a slow link and is what sealing waits out', () => {
    // A 64 MiB part at 1 Mbit/s takes about 9 minutes.
    expect(STORAGE_WRITE_TRANSFER_MARGIN_MS).toBe(15 * 60 * 1000);
    expect((STORAGE_WRITE_PART_SIZE_BYTES * 8) / 1_000_000 / 60).toBeLessThan(STORAGE_WRITE_TRANSFER_MARGIN_MS / 60_000);
    const migration = readFileSync(
      join(__dirname, '../../migrations/2026-11-08-160000-backup-snapshot-reservation-current-job.sql'),
      'utf8',
    );
    expect(migration).toContain(`interval '${STORAGE_WRITE_TRANSFER_MARGIN_MS / 60_000} minutes'`);
    expect(MAX_WRITE_URL_TTL_SECONDS * 1000).toBeLessThan(STORAGE_WRITE_TRANSFER_MARGIN_MS);
  });
});

describe('decideResumeTarget', () => {
  const now = new Date('2026-11-10T00:00:00Z');
  const session = { orgId: 'org', deviceId: 'dev', configId: 'cfg', storageIdentity: 'ident', jobId: 'job-new' };
  const target: ResumeTargetView = {
    source: 'server_minted', orgId: 'org', deviceId: 'dev', configId: 'cfg', storageIdentity: 'ident',
    state: 'abandoned', currentJobId: 'job-old', publishedSnapshotDbId: null,
    uploadsSweptAt: new Date('2026-11-09T00:00:00Z'), createdAt: new Date('2026-11-08T00:00:00Z'),
  };
  const tooOld = { createdAt: new Date(now.getTime() - SNAPSHOT_TAKEOVER_MAX_AGE_MS - 1) };
  const prior: { status: string; baseSnapshotId: string | null } = { status: 'failed', baseSnapshotId: 'snapshot-base' };
  const own: { status: string; baseSnapshotId: string | null } = { status: 'running', baseSnapshotId: 'snapshot-base' };
  const decide = (t: Partial<ResumeTargetView> = {}, p: Partial<typeof prior> | null = {}, o: Partial<typeof own> = {}, s: Partial<typeof session> = {}) =>
    decideResumeTarget({ ...target, ...t }, { ...session, ...s }, p === null ? null : { ...prior, ...p }, { ...own, ...o }, now);

  it('lets a later job of the same device, configuration, destination and base take over an unfinished id', () => {
    expect(decide()).toEqual({ kind: 'write', takeover: true });
    expect(decide({ state: 'reserved', uploadsSweptAt: null })).toEqual({ kind: 'write', takeover: true });
    expect(decide({}, { baseSnapshotId: null }, { baseSnapshotId: '' })).toEqual({ kind: 'write', takeover: true });
  });

  it.each([
    ['another device', { deviceId: 'dev-2' }],
    ['another organization', { orgId: 'org-2' }],
    ['another configuration', { configId: 'cfg-2' }],
    ['a configuration that is gone', { configId: null }],
    ['another storage destination', { storageIdentity: 'ident-2' }],
    ['an id not issued by the server', { source: 'legacy_job' }],
    ['an id given up by a resume (no job)', { currentJobId: null }],
    ['an id that already has a snapshot row', { publishedSnapshotDbId: 'snap-row' }],
    ['a retired id', { state: 'retired' }],
  ])('refuses %s', (_label, patch) => {
    expect(decide(patch as Partial<ResumeTargetView>)).toEqual({ kind: 'refuse' });
    // Also when it is too old: only an id that age alone stops gets the reason.
    expect(decide({ ...tooOld, ...patch } as Partial<ResumeTargetView>)).toEqual({ kind: 'refuse' });
  });

  it('refuses an id older than the takeover limit, and says that its age is the reason', () => {
    expect(decide(tooOld)).toEqual({ kind: 'refuse', reason: 'too_old' });
    expect(decide({ ...tooOld, state: 'reserved' })).toEqual({ kind: 'refuse', reason: 'too_old' });
    expect(decide({ createdAt: new Date(now.getTime() - SNAPSHOT_TAKEOVER_MAX_AGE_MS) })).toEqual({ kind: 'write', takeover: true });
    expect(decide(tooOld, { baseSnapshotId: 'snapshot-other' })).toEqual({ kind: 'refuse' });
  });

  it('refuses another dispatched base, and an earlier job whose base cannot be read', () => {
    expect(decide({}, { baseSnapshotId: 'snapshot-other' })).toEqual({ kind: 'refuse' });
    expect(decide({}, { baseSnapshotId: null })).toEqual({ kind: 'refuse' });
    expect(decide({}, null)).toEqual({ kind: 'refuse' });
    expect(decide({ state: 'published' }, { baseSnapshotId: 'snapshot-other' })).toEqual({ kind: 'refuse' });
  });

  it('waits while the earlier job is still running, or while its unfinished uploads are still being swept', () => {
    expect(decide({ state: 'reserved' }, { status: 'running' })).toMatchObject({ kind: 'wait' });
    expect(decide({ uploadsSweptAt: null })).toMatchObject({ kind: 'wait' });
  });

  it('keeps same-job resume and read-only completion of a published id', () => {
    expect(decide({ state: 'reserved', currentJobId: 'job-new' }, { status: 'running' })).toEqual({ kind: 'write', takeover: false });
    for (const state of ['published', 'sealing'] as const) {
      expect(decide({ state, publishedSnapshotDbId: 'snap-row', currentJobId: 'job-new' })).toEqual({ kind: 'read_only' });
    }
  });

  it('refuses the finished snapshot of an earlier job, so that the later job backs up today\'s files', () => {
    for (const state of ['published', 'sealing'] as const) {
      expect(decide({ state, publishedSnapshotDbId: 'snap-row' })).toEqual({ kind: 'refuse' });
    }
  });

  it('keeps the takeover limit inside the window after which storage reclaim may remove an abandoned prefix', () => {
    expect(SNAPSHOT_TAKEOVER_MAX_AGE_MS).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000);
    // Reclaim never runs below the helper journal age (7 days); keep a full day of margin.
    expect(SNAPSHOT_TAKEOVER_MAX_AGE_MS + 24 * 60 * 60 * 1000).toBeLessThan(7 * 24 * 60 * 60 * 1000);
    expect(SNAPSHOT_TAKEOVER_MAX_AGE_MS).toBeLessThan(BACKUP_ORPHAN_MANIFEST_MAX_AGE_MS_DEFAULT);
  });
});

describe('urlExpiresIn', () => {
  it('is the whole seconds a URL has left on the server clock, never negative', () => {
    const now = new Date('2026-11-08T12:00:00.250Z');
    expect(urlExpiresIn(new Date('2026-11-08T12:05:00.250Z'), now)).toBe(300);
    expect(urlExpiresIn(new Date('2026-11-08T12:05:00.000Z'), now)).toBe(299);
    expect(urlExpiresIn(new Date('2026-11-08T11:59:00Z'), now)).toBe(0);
  });
});

// #7081 W03: a new snapshot id is reserved under the destination's key root —
// `<prefix>/snapshots/` for an S3 destination with a valid prefix, the bucket
// root otherwise. An invalid stored prefix refuses; it never falls back to the
// bucket root.
describe('resolveMintKeyRoot (writer on)', () => {
  it.each([
    ['s3', { bucket: 'b', prefix: 'msp/acme' }, { layout: 'prefixed_flat', prefix: 'msp/acme' }],
    ['s3', { bucket: 'b', prefix: '/msp/acme/' }, { layout: 'prefixed_flat', prefix: 'msp/acme' }],
    ['s3', { bucket: 'b' }, { layout: 'legacy_flat', prefix: null }],
    ['s3', { bucket: 'b', prefix: '' }, { layout: 'legacy_flat', prefix: null }],
    ['local', { path: '/x', prefix: 'msp/acme' }, { layout: 'legacy_flat', prefix: null }],
  ])('%s %j -> %j', (provider, config, root) => {
    expect(resolveMintKeyRoot(provider, config)).toEqual({ ok: true, root });
  });

  it.each([
    { bucket: 'b', prefix: 'a//b' },
    { bucket: 'b', prefix: 'snapshots' },
    { bucket: 'b', prefix: 'msp/Snapshots/x' },
    { bucket: 'b', prefix: 'has space' },
    { bucket: 'b', prefix: 42 },
  ])('s3 %j -> refused invalid_destination_prefix', (config) => {
    expect(resolveMintKeyRoot('s3', config)).toEqual({ ok: false, reason: 'invalid_destination_prefix' });
  });
});

// A storage failure the SDK raises while reading an answer (a deserialization
// error) says nothing about what the store sent. The log line carries the HTTP
// status and the response header NAMES so the next one is diagnosable without
// a packet capture; header values can carry request ids, tokens or signatures
// and are never logged.
describe('logStorageFailure', () => {
  const SECRET_HEADER_VALUE = 'header-value-that-must-not-be-logged';

  async function realDeserializationError(): Promise<unknown> {
    const client = new S3Client({
      region: 'us-east-1',
      endpoint: 'https://s3.storage.example.test',
      forcePathStyle: true,
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
    });
    (client.config as { requestHandler: unknown }).requestHandler = {
      handle: async () => ({
        response: {
          statusCode: 200,
          headers: { 'content-type': 'application/xml', 'x-amz-request-id': SECRET_HEADER_VALUE },
          // A Part timestamp the SDK cannot parse, so it throws while
          // deserializing a 200.
          body: Readable.from([Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<ListPartsResult><UploadId>u</UploadId><Part><PartNumber>1</PartNumber><LastModified>not a date</LastModified></Part></ListPartsResult>`)]),
        },
      }),
    };
    return client.send(new ListPartsCommand({ Bucket: 'b', Key: 'k', UploadId: 'u' })).then(
      () => { throw new Error('expected the SDK to reject'); },
      (err: unknown) => err,
    );
  }

  it('logs the response status and header names of a real SDK error, never a header value', async () => {
    const err = await realDeserializationError();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      logStorageFailure('multipart create failed', 'session-1', err);
      expect(warn).toHaveBeenCalledTimes(1);
      const [message, fields] = warn.mock.calls[0] as [string, Record<string, unknown>];
      expect(message).toBe('[backupStorageWriteSessions] multipart create failed');
      expect(fields).toMatchObject({ sessionId: 'session-1', statusCode: 200 });
      expect(fields.responseHeaderNames).toEqual(['content-type', 'x-amz-request-id']);
      expect(String(fields.error)).toContain('Deserialization error');
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET_HEADER_VALUE);
    } finally {
      warn.mockRestore();
    }
  });

  it('bounds the header names it logs', () => {
    const headers = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`x-${String(i).padStart(3, '0')}-${'n'.repeat(200)}`, 'v']));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      logStorageFailure('delete failed', 'session-1', Object.assign(new Error('boom'), { $response: { statusCode: 503, headers } }));
      const fields = warn.mock.calls[0]?.[1] as { statusCode: number; responseHeaderNames: string[] };
      expect(fields.statusCode).toBe(503);
      expect(fields.responseHeaderNames.length).toBeLessThanOrEqual(40);
      for (const name of fields.responseHeaderNames) expect(name.length).toBeLessThanOrEqual(64);
    } finally {
      warn.mockRestore();
    }
  });

  it('picks the names it keeps by sorted order, not arrival order', () => {
    const names = Array.from({ length: 50 }, (_, i) => `h-${String(49 - i).padStart(2, '0')}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      logStorageFailure('delete failed', 'session-1', Object.assign(new Error('boom'), {
        $response: { statusCode: 500, headers: Object.fromEntries(names.map((n) => [n, 'v'])) },
      }));
      const fields = warn.mock.calls[0]?.[1] as { responseHeaderNames: string[] };
      expect(fields.responseHeaderNames).toEqual([...names].sort().slice(0, 40));
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the old shape for an error with no response', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      logStorageFailure('delete failed', 'session-1', new Error('socket hang up'));
      expect(warn.mock.calls[0]?.[1]).toEqual({ sessionId: 'session-1', error: 'socket hang up' });
    } finally {
      warn.mockRestore();
    }
  });
});


describe('digest completion parts', () => {
  const first = { partNumber: 1, etag: 'a', sha256: Buffer.alloc(32).toString('base64') };
  it('retains each checksum for storage', () => {
    expect(validateCompletedParts([first])).toEqual([first]);
  });
  it('refuses gaps, partial evidence, malformed digests and multipart MD5', () => {
    for (const parts of [[{ ...first, partNumber: 2 }], [first, { partNumber: 2, etag: 'b' }],
      [{ ...first, sha256: 'bad' }], [{ partNumber: 1, etag: 'a', md5: Buffer.alloc(16).toString('base64') }]]) {
      expect(validateCompletedParts(parts)).toBeNull();
    }
  });
});

describe('pilot re-check capacity', () => {
  it('models 244,722 objects at 20ms per HEAD with both call and object budgets', () => {
    // Virtual time, immediate control responses and no other traffic.
    // The old agent joins four parallel batches before starting another window.
    const simulate = (paced: boolean) => {
      let budget = {
        callCount: 0, resolvedObjectCount: 0, rateRefilledAt: new Date(0),
        maxCalls: STORAGE_WRITE_SESSION_MAX_CALLS, maxResolvedObjects: STORAGE_WRITE_SESSION_MAX_OBJECTS,
        rateCallsAvailable: STORAGE_SESSION_CALL_BURST, rateObjectsAvailable: STORAGE_SESSION_OBJECT_BURST,
      };
      const heads = new HeadBucket(0);
      let remaining = 244_722;
      let now = 0;
      let complete = 0;
      while (remaining > 0) {
        const batch = Math.min(100, remaining);
        const result = evaluateStorageSessionBudget(budget, { calls: 1, objects: paced ? 0 : batch }, new Date(now));
        if (result.kind === 'exhausted') throw new Error('session ended');
        if (result.kind === 'throttled') {
          if (paced) throw new Error('paced request throttled');
          now += result.retryAfterSeconds * 1000;
          continue;
        }
        budget = { ...budget, ...result.next };
        if (paced && !heads.take(batch, now)) throw new Error('HEAD throttled');
        complete = Math.max(complete, now + Math.ceil(batch / STORAGE_HEAD_CONCURRENCY) * 20);
        remaining -= batch;
        if (paced) now += batch * 1000 / STORAGE_HEAD_OBJECTS_PER_SECOND;
        else if (budget.callCount % 4 === 0) now = complete;
      }
      return complete;
    };
    expect(simulate(false)).toBe(2_437_960);
    expect(simulate(true)).toBe(244_720);
  });
});

describe('lifetime ceilings of a write session', () => {
  it('lets the deadline end a session that spends everything the rate limit allows', () => {
    // An ordinary first backup of 2 million files used to end as failed here.
    let budget = {
      callCount: 0, resolvedObjectCount: 0, rateRefilledAt: new Date(0),
      maxCalls: STORAGE_WRITE_SESSION_MAX_CALLS, maxResolvedObjects: STORAGE_WRITE_SESSION_MAX_OBJECTS,
      rateCallsAvailable: STORAGE_SESSION_CALL_BURST, rateObjectsAvailable: STORAGE_SESSION_OBJECT_BURST,
    };
    const spend = (calls: number, objects: number, seconds: number) => {
      const result = evaluateStorageSessionBudget(budget, { calls, objects }, new Date(seconds * 1000), STORAGE_SESSION_OBJECT_MAX_RATE);
      if (result.kind !== 'granted') throw new Error(`${result.kind} after ${seconds} s, ${budget.resolvedObjectCount} objects`);
      budget = { ...budget, ...result.next };
    };
    spend(STORAGE_SESSION_CALL_BURST, STORAGE_SESSION_OBJECT_BURST, 0);
    for (let s = 1; s <= STORAGE_WRITE_SESSION_DEADLINE_MS / 1000; s++) {
      spend(STORAGE_SESSION_CALLS_PER_MINUTE / 60, STORAGE_SESSION_OBJECT_MAX_RATE, s);
    }
    expect(budget.resolvedObjectCount).toBeGreaterThan(86_000_000);
    expect(STORAGE_WRITE_SESSION_MAX_OBJECTS).toBeLessThan(2 ** 31); // integer columns
  });
});
