/**
 * Write-scoped storage sessions against real Postgres, as the app role in
 * the agent's organization context (storage calls are faked):
 *
 *  - minting reserves a server-issued id to the job, records it on the job,
 *    reuses it on redelivery, and never mints for an incapable helper;
 *  - only keys under the reserved id resolve; base manifest via control key;
 *  - a multipart completion and the publication of the snapshot serialize on
 *    the reservation row: a completion either finishes before the seal or is
 *    refused after it, never after;
 *  - resume: exactly one of two concurrent resumes wins; another device or
 *    organization is refused; an unexpired URL of the previous writer
 *    refuses; a published id resumes read-only; a second resume is refused;
 *  - a result naming a snapshot other than the one the job was allowed to
 *    write is refused and audited; the right one publishes and seals.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/backupStorageWriteSessions.integration.test.ts
 */
import './setup';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runOutsideDbContext, withDbAccessContext } from '../../db';
import { runBackupWriteSessionJanitor } from '../../jobs/backupWriteSessionJanitor';
import { backupWriteCredentialPayload } from '../../services/backupCommandCredentials';
import { prepareClaimedCommandsForDelivery } from '../../services/commandDelivery';
import { applyBackupCommandResultToJob } from '../../services/backupResultPersistence';
import { verifySnapshotAttestation } from '../../services/backupAttestationVerify';
import { verifyDepsFromBytes } from '../helpers/verifyDepsFromBytes';
import { authenticateStorageSession, renewStorageSession, type StorageSessionRow } from '../../services/backupStorageSessions';
import {
  abortWriteSessionMultipart,
  completeWriteSessionMultipart,
  createWriteSessionMultipart,
  deleteWriteSessionKeys,
  ensureWriteSessionLive,
  headWriteSessionObjects,
  listWriteSessionPrefix,
  mintBackupWriteSession,
  resolveWriteSessionObjects,
  resumeWriteSession,
  type WriteSessionDeps,
} from '../../services/backupStorageWriteSessions';
import {
  WRITE_DESTINATION,
  WRITE_IDENTITY,
  insertSnapshotRow,
  orgContext,
  reservationRow,
  seedBackupJob,
  seedWriteDevice,
  seedWriteTenant,
  type WriteTenant,
} from './backupWriteFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function fakeDeps(overrides: Partial<WriteSessionDeps['storage']> = {}): WriteSessionDeps {
  return {
    now: () => new Date(),
    randomToken: () => randomBytes(32).toString('base64url'),
    random: (n) => randomBytes(n),
    publicOrigins: () => ['https://api.breeze.example'],
    scheduleProbe: vi.fn(),
    storage: {
      presignPut: async (_cfg, key, size, _sse, opts) => ({
        url: `https://storage.example/${key}?put`,
        headers: { 'content-length': String(size), ...(opts.ifNoneMatch ? { 'if-none-match': '*' } : {}) },
        expiresAt: new Date(Date.now() + opts.expiresInSeconds * 1000),
      }),
      presignPart: async (_cfg, key, uploadId, partNumber, size, ttl) => ({
        url: `https://storage.example/${key}?uploadId=${uploadId}&partNumber=${partNumber}`,
        headers: { 'content-length': String(size) },
        expiresAt: new Date(Date.now() + ttl * 1000),
      }),
      presignGet: async (_cfg, key) => `https://storage.example/${key}?get`,
      createMultipart: async () => ({ uploadId: `upload-${randomUUID()}`, encryption: { algorithm: null, kmsKeyId: null } }),
      completeMultipart: async () => undefined,
      abortMultipart: async () => undefined,
      listMultipart: async () => [],
      listKeys: async () => ({ keys: [], nextToken: null }),
      deleteKeys: async (_cfg, keys) => ({ deleted: keys, failed: [] }),
      ...overrides,
    },
  };
}

async function mint(t: WriteTenant, jobId = t.jobId, deps = fakeDeps(), baseManifestKey: string | null = null) {
  return withDbAccessContext(orgContext(t.orgId), () =>
    mintBackupWriteSession({
      orgId: t.orgId,
      jobId,
      deviceId: t.deviceId,
      configId: t.configId,
      provider: 's3',
      providerConfig: WRITE_DESTINATION,
      baseManifestKey,
    }, deps),
  );
}

async function authed(t: { orgId: string; deviceId: string }, envelope: Record<string, unknown>): Promise<StorageSessionRow> {
  const auth = await withDbAccessContext(orgContext(t.orgId), () =>
    authenticateStorageSession({
      sessionId: envelope.sessionId as string,
      token: envelope.token as string,
      agent: { deviceId: t.deviceId, orgId: t.orgId },
    }),
  );
  if (!auth.ok) throw new Error(`authentication failed: ${auth.error}`);
  return auth.session;
}

/** Runs `fn` as the device's agent request would: org context, live check first. */
async function asAgent<T>(t: { orgId: string }, session: StorageSessionRow, fn: (reservation: NonNullable<Awaited<ReturnType<typeof ensureWriteSessionLive>> & { ok: true }>['reservation']) => Promise<T>) {
  return withDbAccessContext(orgContext(t.orgId), async () => {
    const live = await ensureWriteSessionLive(session);
    if (!live.ok) return { status: live.status, code: 'not_live' } as unknown as T;
    return fn(live.reservation);
  });
}

/** The agent route's per-phase runner: a short org context per database phase. */
function runFor(t: { orgId: string }) {
  return <T,>(fn: () => Promise<T>) => withDbAccessContext(orgContext(t.orgId), fn);
}

async function sessionRow(id: string) {
  const rows = await getTestDb().execute(sql`SELECT * FROM backup_storage_sessions WHERE id = ${id}`);
  return rows[0] as Record<string, unknown>;
}

describe('write-scoped storage sessions', () => {
  runDb('mints a session bound to a server-issued id reserved to the job; redelivery reuses it', async () => {
    const t = await seedWriteTenant();
    const first = await mint(t);
    expect(first.mode).toBe('brokered');
    if (first.mode !== 'brokered') return;
    expect(first.snapshotId).toMatch(/^snapshot-\d{8}T\d{6}Z-[0-9a-f]{24}$/);
    expect(first.envelope).toMatchObject({ scope: 'snapshot_write', snapshotId: first.snapshotId, version: 1 });
    expect(await reservationRow(first.snapshotId)).toMatchObject({
      org_id: t.orgId, device_id: t.deviceId, source: 'server_minted', state: 'reserved', current_job_id: t.jobId,
    });
    const row = await sessionRow(first.sessionId);
    expect(row).toMatchObject({ scope: 'snapshot_write', job_id: t.jobId, reservation_snapshot_id: first.snapshotId, command_id: null, generation: 1 });
    expect(row.token_hash).not.toBe(first.envelope.token);
    const job = await getTestDb().execute(sql`SELECT snapshot_id FROM backup_jobs WHERE id = ${t.jobId}`);
    expect(job[0]).toMatchObject({ snapshot_id: first.snapshotId });

    const firstSession = await authed(t, first.envelope);
    const again = await mint(t);
    expect(again.mode === 'brokered' && again.snapshotId).toBe(first.snapshotId);
    expect(again.mode === 'brokered' && (await sessionRow(again.sessionId)).generation).toBe(2);
    // The redelivered session is the only writer: the earlier one is revoked
    // and the reservation moved to a new write generation.
    expect((await sessionRow(first.sessionId)).revoked_reason).toBe('superseded_by_redelivery');
    expect((await reservationRow(first.snapshotId))?.write_generation).toBe(2);
    const stale = await withDbAccessContext(orgContext(t.orgId), () => ensureWriteSessionLive(firstSession));
    expect(stale.ok).toBe(false);
  });

  runDb('an ordinary backup goes on after two million objects', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    await getTestDb().execute(sql`
      UPDATE backup_storage_sessions SET resolved_object_count = 2000000, call_count = 200000 WHERE id = ${minted.sessionId}
    `);
    const session = await authed(t, minted.envelope);
    const key = `snapshots/${minted.snapshotId}/files/a.bin`;
    const result = await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [{ method: 'PUT', key, size: 1 }], fakeDeps()));
    expect(result.status).toBe(200);
    expect(await sessionRow(minted.sessionId)).toMatchObject({ resolved_object_count: 2_000_001, call_count: 200_001, revoked_reason: null });
  });

  runDb('a redelivered session may not upload until every URL the earlier session issued has expired', async () => {
    const t = await seedWriteTenant();
    const first = await mint(t);
    if (first.mode !== 'brokered') throw new Error('expected brokered');
    const s1 = await authed(t, first.envelope);
    const key = `snapshots/${first.snapshotId}/files/a.bin`;
    const issued = await asAgent(t, s1, (r) => resolveWriteSessionObjects(s1, r, [{ method: 'PUT', key, size: 1 }], fakeDeps()));
    expect(issued.status).toBe(200);
    if (issued.status === 200) {
      // Remaining lifetime on the server clock, alongside the absolute expiry.
      const o = issued.body.objects[0]!;
      expect(o.expiresIn).toBeGreaterThan(290);
      expect(o.expiresIn).toBeLessThanOrEqual(300);
      expect(Math.abs(Date.parse(o.expiresAt) - Date.now() - o.expiresIn * 1000)).toBeLessThan(5_000);
    }

    const second = await mint(t);
    if (second.mode !== 'brokered') throw new Error('expected brokered');
    const s2 = await authed(t, second.envelope);
    const put = await asAgent(t, s2, (r) => resolveWriteSessionObjects(s2, r, [{ method: 'PUT', key, size: 1 }], fakeDeps()));
    expect(put).toMatchObject({ status: 409, code: 'previous_writer_active' });
    expect((put as { retryAfterSeconds?: number }).retryAfterSeconds).toBeGreaterThan(0);
    const create = await createWriteSessionMultipart(s2, key, runFor(t), fakeDeps());
    expect(create).toMatchObject({ status: 409, code: 'previous_writer_active' });
    const get = await asAgent(t, s2, (r) => resolveWriteSessionObjects(s2, r, [{ method: 'GET', key }], fakeDeps()));
    expect(get.status).toBe(200);

    // Expired, but an upload started just before expiry may still be landing.
    await getTestDb().execute(sql`UPDATE backup_storage_sessions SET url_horizon_at = now() - interval '1 second' WHERE id = ${s1.id}`);
    const landing = await asAgent(t, s2, (r) => resolveWriteSessionObjects(s2, r, [{ method: 'PUT', key, size: 1 }], fakeDeps()));
    expect(landing).toMatchObject({ status: 409, code: 'previous_writer_active' });

    await getTestDb().execute(sql`UPDATE backup_storage_sessions SET url_horizon_at = now() - interval '16 minutes' WHERE id = ${s1.id}`);
    const later = await asAgent(t, s2, (r) => resolveWriteSessionObjects(s2, r, [{ method: 'PUT', key, size: 1 }], fakeDeps()));
    expect(later.status).toBe(200);
  });

  runDb('does not mint for a helper that has not reported brokered writes', async () => {
    const t = await seedWriteTenant({ writeProtocol: 0 });
    await expect(mint(t)).resolves.toEqual({ mode: 'unbrokered', reason: 'helper_unsupported' });
    const rows = await getTestDb().execute(sql`SELECT 1 FROM backup_storage_sessions WHERE job_id = ${t.jobId}`);
    expect(rows.length).toBe(0);
  });

  runDb('resolves only keys under the reserved id (plus the server-selected base manifest)', async () => {
    const t = await seedWriteTenant();
    const base = 'snapshot-20261101T000000Z-aaaaaaaaaaaaaaaaaaaaaaaa';
    const minted = await mint(t, t.jobId, fakeDeps(), `snapshots/${base}/manifest.json`);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    const session = await authed(t, minted.envelope);
    const id = minted.snapshotId;
    const result = await asAgent(t, session, (reservation) =>
      resolveWriteSessionObjects(session, reservation, [
        { method: 'PUT', key: `snapshots/${id}/files/a.bin`, size: 10 },
        { method: 'PUT', key: `snapshots/${base}/files/a.bin`, size: 10 },
        { method: 'GET', key: `snapshots/${base}/manifest.json` },
        { method: 'GET', key: `snapshots/${base}/files/b.bin` },
        { method: 'UPLOAD_PART', key: `snapshots/${id}/files/big.bin`, uploadId: 'never-created', partNumber: 1, size: 10 },
      ], fakeDeps()),
    );
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body.objects.map((o) => `${o.method} ${o.key}`)).toEqual([
      `PUT snapshots/${id}/files/a.bin`,
      `GET snapshots/${base}/manifest.json`,
    ]);
    expect(result.body.denied.map((d) => d.code)).toEqual(['outside_reservation', 'outside_reservation', 'unknown_upload']);
    expect((await sessionRow(session.id)).url_horizon_at).not.toBeNull();
  });

  runDb('a completion in flight keeps a published snapshot sealing until it settles; none starts after publication', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    const session = await authed(t, minted.envelope);
    const key = `snapshots/${minted.snapshotId}/files/big.bin`;
    const created = await createWriteSessionMultipart(session, key, runFor(t), fakeDeps());
    expect(created.status).toBe(200);
    const uploadId = (created as { body: { uploadId: string } }).body.uploadId;

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const storageEntered = new Promise<void>((r) => { entered = r; });
    const completing = completeWriteSessionMultipart(session, key, uploadId, [{ partNumber: 1, etag: '"e"' }], runFor(t), fakeDeps({
      completeMultipart: async () => { entered(); await gate; },
    }));
    await storageEntered;
    // No transaction is held across the storage call: publication proceeds,
    // but cannot publish while the completion is in flight.
    await insertSnapshotRow(t, minted.snapshotId);
    expect((await reservationRow(minted.snapshotId))?.state).toBe('sealing');
    release();
    await expect(completing).resolves.toMatchObject({ status: 200 });
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: { abortMultipart: async () => undefined, listMultipart: async () => [] } });
    expect((await reservationRow(minted.snapshotId))?.state).toBe('published');

    // After publication a completion never starts.
    const after = await completeWriteSessionMultipart(session, key, uploadId, [{ partNumber: 1, etag: '"e"' }], runFor(t), fakeDeps());
    expect([409, 410]).toContain(after.status);
    const live = await withDbAccessContext(orgContext(t.orgId), () => ensureWriteSessionLive(session));
    expect(live.ok).toBe(false);
  });
});

describe('verifying the attestation of a brokered snapshot', () => {
  runDb('stays pending while the snapshot is sealing, and is verified once it is published', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    const session = await authed(t, minted.envelope);
    const manifestKey = `snapshots/${minted.snapshotId}/manifest.json`;
    // An upload URL still usable keeps the published snapshot sealing.
    await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [{ method: 'PUT', key: manifestKey, size: 8 }], fakeDeps()));
    const snapshotDbId = await insertSnapshotRow(t, minted.snapshotId);
    expect((await reservationRow(minted.snapshotId))?.state).toBe('sealing');

    const manifest = Buffer.from('{"files":[]}');
    const statement = `{"v":1,"snapshotId":"${minted.snapshotId}"}`;
    await getTestDb().execute(sql`
      INSERT INTO backup_snapshot_attestations (org_id, snapshot_db_id, job_id, device_id, provider_snapshot_id, storage_identity,
        key_layout, verification_mode, accepted_via, result_received_at, format_version, statement, statement_sha256,
        manifest_key, manifest_sha256, manifest_size, status)
      VALUES (${t.orgId}, ${snapshotDbId}, ${t.jobId}, ${t.deviceId}, ${minted.snapshotId}, ${WRITE_IDENTITY},
        'legacy_flat', 'server_fetched', 'agent_result', now(), 1, ${statement},
        ${createHash('sha256').update(statement).digest('hex')}, ${manifestKey},
        ${createHash('sha256').update(manifest).digest('hex')}, ${manifest.byteLength}, 'pending')
    `);
    const fetchObject = vi.fn(async () => new Uint8Array(manifest));
    const deps = verifyDepsFromBytes(fetchObject);

    const whileSealing = await verifySnapshotAttestation(snapshotDbId, deps);
    expect(whileSealing).toEqual({ outcome: 'retry', reason: 'snapshot_sealing' });
    expect(fetchObject).not.toHaveBeenCalled();
    const pending = await getTestDb().execute(sql`SELECT status FROM backup_snapshot_attestations WHERE snapshot_db_id = ${snapshotDbId}`);
    expect(pending[0]).toMatchObject({ status: 'pending' });

    await getTestDb().execute(sql`
      UPDATE backup_storage_sessions SET url_horizon_at = now() - interval '1 minute' WHERE reservation_snapshot_id = ${minted.snapshotId}
    `);
    await getTestDb().execute(sql`
      UPDATE backup_snapshot_id_reservations SET sealed_until = now() - interval '1 second' WHERE snapshot_id = ${minted.snapshotId}
    `);
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: { abortMultipart: async () => undefined, listMultipart: async () => [] } });
    expect((await reservationRow(minted.snapshotId))?.state).toBe('published');
    await expect(verifySnapshotAttestation(snapshotDbId, deps)).resolves.toEqual({ outcome: 'verified' });
  });
});

describe('deleting under a write session', () => {
  const janitorStorage = { abortMultipart: async () => undefined, listMultipart: async () => [] };

  runDb('holds no transaction across the storage delete; publication meanwhile stays sealing until it settles', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    const session = await authed(t, minted.envelope);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const storageEntered = new Promise<void>((r) => { entered = r; });
    const deleting = deleteWriteSessionKeys(session, [`snapshots/${minted.snapshotId}/files/tmp.bin`], runFor(t), fakeDeps({
      deleteKeys: async (_cfg, keys) => { entered(); await gate; return { deleted: keys, failed: [] }; },
    }));
    await storageEntered;
    // Not blocked by the delete: no reservation lock is held across it.
    await insertSnapshotRow(t, minted.snapshotId);
    expect((await reservationRow(minted.snapshotId))?.state).toBe('sealing');
    release();
    await expect(deleting).resolves.toMatchObject({ status: 200 });
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: janitorStorage });
    expect((await reservationRow(minted.snapshotId))?.state).toBe('published');
  });

  runDb('the cleanup job settles a delete that never finished', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    await getTestDb().execute(sql`
      UPDATE backup_storage_sessions SET deleting_since = now() - interval '10 minutes' WHERE id = ${minted.sessionId}
    `);
    await insertSnapshotRow(t, minted.snapshotId);
    expect((await reservationRow(minted.snapshotId))?.state).toBe('sealing');
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: janitorStorage });
    expect((await sessionRow(minted.sessionId)).deleting_since).toBeNull();
    expect((await reservationRow(minted.snapshotId))?.state).toBe('published');
  });
});

describe('resuming a journaled snapshot id', () => {
  async function journaledId(t: WriteTenant, opts: { horizon?: Date | null; state?: string } = {}) {
    // A previous job of the same device reserved J and has ended.
    const prevJob = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'failed');
    const j = `snapshot-20261107T000000Z-${randomBytes(12).toString('hex')}`;
    await getTestDb().execute(sql`
      INSERT INTO backup_snapshot_id_reservations (snapshot_id, org_id, device_id, config_id, storage_identity, source, state, current_job_id)
      VALUES (${j}, ${t.orgId}, ${t.deviceId}, ${t.configId}, ${WRITE_IDENTITY}, 'server_minted', ${opts.state ?? 'reserved'}, ${prevJob})
    `);
    await getTestDb().execute(sql`
      INSERT INTO backup_storage_sessions (org_id, device_id, source_device_id, config_id, storage_identity, scope,
        use_file_index, token_hash, generation, max_calls, max_resolved_objects, expires_at, deadline,
        rate_calls_available, rate_objects_available, rate_refilled_at, job_id, reservation_snapshot_id,
        reservation_generation, url_horizon_at, revoked_at)
      VALUES (${t.orgId}, ${t.deviceId}, ${t.deviceId}, ${t.configId}, ${WRITE_IDENTITY}, 'snapshot_write', false,
        ${randomBytes(32).toString('hex')}, 1, 10, 10, now() + interval '1 minute', now() + interval '1 hour', 1, 1, now(),
        ${prevJob}, ${j}, 1, ${(opts.horizon === undefined ? new Date(Date.now() - 16 * 60_000) : opts.horizon)?.toISOString() ?? null}, now())
    `);
    return j;
  }

  async function freshSession(t: WriteTenant) {
    const job = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    const minted = await mint(t, job);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    return { job, minted, session: await authed(t, minted.envelope) };
  }

  const resume = (t: { orgId: string }, session: StorageSessionRow, j: string) =>
    resumeWriteSession(session, j, runFor(t), fakeDeps());

  runDb('exactly one of two concurrent resumes wins; the loser is refused', async () => {
    const t = await seedWriteTenant();
    const j = await journaledId(t);
    const a = await freshSession(t);
    const b = await freshSession(t);
    const results = await Promise.all([resume(t, a.session, j), resume(t, b.session, j)]);
    const wins = results.filter((r) => r.status === 200);
    expect(wins).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(1);
    const winner = results[0]!.status === 200 ? a : b;
    expect(wins[0]).toMatchObject({ body: { mode: 'write', takeover: true } });
    expect(await reservationRow(j)).toMatchObject({ current_job_id: winner.job, write_generation: 2, state: 'reserved' });
    expect((await reservationRow(winner.minted.snapshotId))?.state).toBe('abandoned');
  });

  runDb('refuses another device, another organization, a live previous URL and a second resume', async () => {
    const t = await seedWriteTenant();
    const j = await journaledId(t);

    const siblingDevice = await seedWriteDevice(t.orgId, t.siteId, 1);
    const siblingJob = await seedBackupJob(t.orgId, t.configId, siblingDevice, 'running');
    const sibling = await withDbAccessContext(orgContext(t.orgId), () => mintBackupWriteSession({
      orgId: t.orgId, jobId: siblingJob, deviceId: siblingDevice, configId: t.configId, provider: 's3',
      providerConfig: WRITE_DESTINATION, baseManifestKey: null,
    }, fakeDeps()));
    if (sibling.mode !== 'brokered') throw new Error('expected brokered');
    const siblingSession = await authed({ orgId: t.orgId, deviceId: siblingDevice }, sibling.envelope);
    expect(await resume(t, siblingSession, j)).toMatchObject({ status: 409, code: 'not_resumable' });

    const other = await seedWriteTenant();
    const otherSession = (await freshSession(other)).session;
    expect(await resume(other, otherSession, j)).toMatchObject({ status: 409, code: 'not_resumable' });

    const busy = await journaledId(t, { horizon: new Date(Date.now() + 120_000) });
    const s1 = (await freshSession(t)).session;
    expect(await resume(t, s1, busy)).toMatchObject({ status: 409, code: 'previous_writer_active' });

    const s2 = (await freshSession(t)).session;
    expect(await resume(t, s2, j)).toMatchObject({ status: 200, body: { mode: 'write', snapshotId: j } });
    const row = await sessionRow(s2.id);
    expect(row.resumed_at).not.toBeNull();
    const second = await resume(t, { ...s2, resumedAt: row.resumed_at as Date, reservationSnapshotId: j, reservationGeneration: 2 }, await journaledId(t));
    expect(second).toMatchObject({ status: 409, code: 'not_resumable' });
  });

  runDb('refuses to resume an id recorded for an older helper\'s job', async () => {
    const t = await seedWriteTenant();
    const j = await journaledId(t);
    await getTestDb().execute(sql`UPDATE backup_snapshot_id_reservations SET source = 'legacy_job' WHERE snapshot_id = ${j}`);
    const { session } = await freshSession(t);
    expect(await resume(t, session, j)).toMatchObject({ status: 409, code: 'not_resumable' });
  });

  runDb('aborts the previous writer\'s open uploads before ownership moves', async () => {
    const t = await seedWriteTenant();
    const j = await journaledId(t);
    const prevSession = ((await getTestDb().execute(sql`
      SELECT id FROM backup_storage_sessions WHERE reservation_snapshot_id = ${j}
    `)) as unknown as Array<{ id: string }>)[0]!.id;
    await getTestDb().execute(sql`
      INSERT INTO backup_storage_session_uploads (org_id, device_id, session_id, reservation_snapshot_id, reservation_generation, object_key, upload_id, state)
      VALUES (${t.orgId}, ${t.deviceId}, ${prevSession}, ${j}, 1, ${`snapshots/${j}/files/big.bin`}, 'u-prev', 'open')
    `);
    const aborted: string[] = [];
    const { session } = await freshSession(t);
    const result = await resumeWriteSession(session, j, runFor(t), fakeDeps({
      abortMultipart: async (_cfg, _key, uploadId) => { aborted.push(uploadId); },
    }));
    expect(result).toMatchObject({ status: 200, body: { mode: 'write' } });
    expect(aborted).toEqual(['u-prev']);
    const states = await getTestDb().execute(sql`SELECT state FROM backup_storage_session_uploads WHERE upload_id = 'u-prev'`);
    expect(states[0]).toMatchObject({ state: 'aborted' });

    // A failed abort refuses the resume and moves nothing.
    const j2 = await journaledId(t);
    const prev2 = ((await getTestDb().execute(sql`
      SELECT id FROM backup_storage_sessions WHERE reservation_snapshot_id = ${j2}
    `)) as unknown as Array<{ id: string }>)[0]!.id;
    await getTestDb().execute(sql`
      INSERT INTO backup_storage_session_uploads (org_id, device_id, session_id, reservation_snapshot_id, reservation_generation, object_key, upload_id, state)
      VALUES (${t.orgId}, ${t.deviceId}, ${prev2}, ${j2}, 1, ${`snapshots/${j2}/files/big.bin`}, 'u-prev-2', 'open')
    `);
    const other = await freshSession(t);
    const refused = await resumeWriteSession(other.session, j2, runFor(t), fakeDeps({
      abortMultipart: async () => { throw new Error('storage unavailable'); },
    }));
    expect(refused).toMatchObject({ status: 409, code: 'previous_writer_active' });
    expect((await reservationRow(j2))?.write_generation).toBe(1);
  });

  runDb('a published id resumes read-only for the job that published it', async () => {
    const t = await seedWriteTenant();
    const j = await journaledId(t, { state: 'published' });
    const { session, job } = await freshSession(t);
    expect(await resume(t, session, j)).toMatchObject({ status: 409, code: 'not_resumable' });
    await getTestDb().execute(sql`UPDATE backup_snapshot_id_reservations SET current_job_id = ${job} WHERE snapshot_id = ${j}`);
    expect(await resume(t, session, j)).toMatchObject({ status: 200, body: { mode: 'read_only_completion', snapshotId: j } });
    const row = await sessionRow(session.id);
    expect(row).toMatchObject({ read_only: true, reservation_snapshot_id: j });
    const reloaded = { ...session, readOnly: true, reservationSnapshotId: j, reservationGeneration: 1, resumedAt: new Date() };
    const result = await asAgent(t, reloaded, (reservation) =>
      resolveWriteSessionObjects(reloaded, reservation, [
        { method: 'GET', key: `snapshots/${j}/manifest.json` },
        { method: 'PUT', key: `snapshots/${j}/manifest.json`, size: 1 },
      ], fakeDeps()),
    );
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(result.body.objects.map((o) => o.method)).toEqual(['GET']);
    expect(result.body.denied[0]).toMatchObject({ method: 'PUT', code: 'read_only' });
  });
});

describe('publishing a brokered snapshot', () => {
  runDb('refuses a result naming a snapshot the job was not allowed to write, and audits it', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    const wrong = `snapshot-20261108T000000Z-${randomBytes(12).toString('hex')}`;
    const outcome = await withDbAccessContext(orgContext(t.orgId), () =>
      applyBackupCommandResultToJob({
        jobId: t.jobId, orgId: t.orgId, deviceId: t.deviceId, resultStatus: 'completed',
        result: { snapshotId: wrong, filesBackedUp: 1, bytesBackedUp: 1 },
      }),
    );
    expect(outcome).toMatchObject({ applied: true, snapshotDbId: null });
    const job = await getTestDb().execute(sql`SELECT status, error_log FROM backup_jobs WHERE id = ${t.jobId}`);
    expect(job[0]).toMatchObject({ status: 'failed' });
    expect(String((job[0] as { error_log: string }).error_log)).toContain('different snapshot');
    expect((await getTestDb().execute(sql`SELECT 1 FROM backup_snapshots WHERE snapshot_id = ${wrong}`)).length).toBe(0);
    const audit = await getTestDb().execute(sql`
      SELECT 1 FROM audit_logs WHERE action = 'backup.result.reservation_mismatch' AND resource_id = ${t.jobId}
    `);
    expect(audit.length).toBe(1);
  });

  runDb('a lost result is still adopted after the cleanup job abandoned the id of the ended job', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'failed' WHERE id = ${t.jobId}`);
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: { abortMultipart: async () => undefined, listMultipart: async () => [] } });
    expect((await reservationRow(minted.snapshotId))?.state).toBe('abandoned');

    const outcome = await withDbAccessContext(orgContext(t.orgId), () =>
      applyBackupCommandResultToJob({
        jobId: t.jobId, orgId: t.orgId, deviceId: t.deviceId, resultStatus: 'completed', source: 'reconcile',
        result: { snapshotId: minted.snapshotId, filesBackedUp: 1, bytesBackedUp: 1 },
      }),
    );
    expect(outcome.snapshotDbId).not.toBeNull();
    expect((await reservationRow(minted.snapshotId))?.state).toBe('published');
  });

  runDb('publishing the issued id seals the reservation and ends the job\'s write sessions', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    const outcome = await withDbAccessContext(orgContext(t.orgId), () =>
      applyBackupCommandResultToJob({
        jobId: t.jobId, orgId: t.orgId, deviceId: t.deviceId, resultStatus: 'completed',
        result: { snapshotId: minted.snapshotId, filesBackedUp: 1, bytesBackedUp: 1 },
      }),
    );
    expect(outcome.snapshotDbId).not.toBeNull();
    expect((await reservationRow(minted.snapshotId))?.state).toBe('published');
    expect((await sessionRow(minted.sessionId)).revoked_at).not.toBeNull();
  });
});

describe('delivering a queued database backup', () => {
  const previous = process.env.PUBLIC_API_URL;
  beforeAll(() => { process.env.PUBLIC_API_URL = 'https://api.breeze.example'; });
  afterAll(() => {
    if (previous === undefined) delete process.env.PUBLIC_API_URL;
    else process.env.PUBLIC_API_URL = previous;
  });

  async function deliver(t: WriteTenant, reported: number) {
    const commandId = randomUUID();
    const payload = {
      jobId: t.jobId,
      configId: t.configId,
      ...backupWriteCredentialPayload(t.configId, t.orgId, { provider: 's3', storageEncryption: { required: false, mode: 'disabled' } }),
      instance: 'MSSQLSERVER',
      database: 'db1',
    };
    const executedAt = new Date();
    await getTestDb().execute(sql`
      INSERT INTO device_commands (id, device_id, type, status, payload, executed_at)
      VALUES (${commandId}, ${t.deviceId}, 'mssql_backup', 'sent', ${JSON.stringify(payload)}::jsonb, ${executedAt.toISOString()})
    `);
    const delivered = await runOutsideDbContext(() =>
      withDbAccessContext(orgContext(t.orgId), () =>
        prepareClaimedCommandsForDelivery(
          [{ id: commandId, type: 'mssql_backup', deviceId: t.deviceId, payload, executedAt }],
          { reportedBackupWriteProtocolVersion: reported },
        ),
      ),
    );
    return { commandId, delivered };
  }

  async function deliverOne(t: WriteTenant, reported: number) {
    const { delivered } = await deliver(t, reported);
    return (delivered[0] as unknown as { payload: Record<string, unknown> }).payload;
  }

  runDb('a helper reporting brokered writes gets a write session and no storage destination', async () => {
    const t = await seedWriteTenant({ jobStatus: 'pending' });
    const payload = await deliverOne(t, 1);
    expect(payload).not.toHaveProperty('providerConfig');
    expect(payload).not.toHaveProperty('providerConfigRef');
    expect(payload.storageSession).toMatchObject({ scope: 'snapshot_write', baseUrl: 'https://api.breeze.example' });
    const id = (payload.storageSession as { snapshotId: string }).snapshotId;
    expect(await reservationRow(id)).toMatchObject({ org_id: t.orgId, current_job_id: t.jobId, state: 'reserved' });
  });

  runDb('an older helper is refused: nothing is delivered and the command ends with the update message', async () => {
    const t = await seedWriteTenant({ jobStatus: 'pending', writeProtocol: 0 });
    const { commandId, delivered } = await deliver(t, 0);
    expect(delivered).toEqual([]);
    const [row] = (await getTestDb().execute(sql`
      SELECT status, payload, result FROM device_commands WHERE id = ${commandId}
    `)) as unknown as Array<{ status: string; payload: Record<string, unknown>; result: Record<string, unknown> | null }>;
    expect(row!.status).not.toBe('sent');
    expect(JSON.stringify(row)).not.toContain(WRITE_DESTINATION.secretKey);
    expect(JSON.stringify(row!.result)).toMatch(/Update the Breeze agent on this device, then try again\. Backups now require/);
  });
});

// #7081 / #8731: every write-session storage call composes its physical key
// from the reservation's recorded key root. Most tests pin the mint root
// through the injectable `resolveMintKeyRoot` dependency; (6a)/(6b) use the
// production one (the destination's prefix, W03).
describe('write sessions resolve physical keys from the reservation key root', () => {
  const PREFIX = 'msp/acme';
  const P_ROOT = { layout: 'prefixed_flat', prefix: PREFIX } as const;
  const LEGACY_ROOT = { layout: 'legacy_flat', prefix: null } as const;

  type Call = { op: string; key: string; uploadId?: string };

  function recordingDeps(
    calls: Call[],
    root: { layout: 'legacy_flat'; prefix: null } | { layout: 'prefixed_flat'; prefix: string } = P_ROOT,
    overrides: Partial<WriteSessionDeps['storage']> = {},
  ): WriteSessionDeps {
    const base = fakeDeps();
    return {
      ...base,
      resolveMintKeyRoot: () => ({ ok: true, root }),
      storage: {
        ...base.storage,
        presignPut: async (cfg, key, size, sse, opts) => {
          calls.push({ op: 'presignPut', key });
          return base.storage.presignPut(cfg, key, size, sse, opts);
        },
        presignPart: async (cfg, key, uploadId, partNumber, size, ttl) => {
          calls.push({ op: 'presignPart', key, uploadId });
          return base.storage.presignPart(cfg, key, uploadId, partNumber, size, ttl);
        },
        presignGet: async (cfg, key, ttl) => {
          calls.push({ op: 'presignGet', key });
          return base.storage.presignGet(cfg, key, ttl);
        },
        createMultipart: async (cfg, key, sse) => {
          calls.push({ op: 'createMultipart', key });
          return base.storage.createMultipart(cfg, key, sse);
        },
        completeMultipart: async (_cfg, key, uploadId) => { calls.push({ op: 'completeMultipart', key, uploadId }); },
        abortMultipart: async (_cfg, key, uploadId) => { calls.push({ op: 'abortMultipart', key, uploadId }); },
        listKeys: async (_cfg, prefix) => {
          calls.push({ op: 'listKeys', key: prefix });
          return { keys: [], nextToken: null };
        },
        deleteKeys: async (_cfg, keys) => {
          for (const key of keys) calls.push({ op: 'deleteKeys', key });
          return { deleted: keys, failed: [] };
        },
        ...overrides,
      },
    };
  }

  async function mintWith(t: WriteTenant, deps: WriteSessionDeps, jobId = t.jobId, baseManifestKey: string | null = null) {
    const minted = await mint(t, jobId, deps, baseManifestKey);
    if (minted.mode !== 'brokered') throw new Error(`expected brokered, got ${minted.reason}`);
    return { minted, session: await authed(t, minted.envelope) };
  }

  /** Rewrites a reservation's root behind the immutability trigger (test-only corruption). */
  async function corruptReservationRoot(snapshotId: string, layout: string, prefix: string | null) {
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        UPDATE backup_snapshot_id_reservations SET key_layout = ${layout}, key_prefix = ${prefix} WHERE snapshot_id = ${snapshotId}
      `);
    });
  }

  runDb('heads only reserved physical keys without spending the URL ceiling', async () => {
    const t = await seedWriteTenant();
    const { minted, session } = await mintWith(t, recordingDeps([]));
    const key = `snapshots/${minted.snapshotId}/files/a`;
    const other = 'snapshots/snapshot-20261108T120000Z-0123456789abcdef01234567/files/a';
    const reservation = await asAgent(t, session, async (r) => r);
    const metadata = { size: 4, sha256: null, etag: '"e"' };
    const head = vi.fn(async (k: string) => k.endsWith('/a') ? metadata : null);
    const result = await headWriteSessionObjects(session, reservation, [key, other, key + 'b'], runFor(t), () => head);
    expect(head.mock.calls.map(([k]) => k)).toEqual([`${PREFIX}/${key}`, `${PREFIX}/${key}b`]);
    expect(result).toEqual({ status: 200, body: {
      objects: [{ key, ...metadata }],
      denied: [{ key: other, code: 'outside_reservation' }, { key: key + 'b', code: 'not_found' }],
    } });
    expect(await sessionRow(session.id)).toMatchObject({ call_count: 1, resolved_object_count: 0 });
    await getTestDb().execute(sql`UPDATE backup_storage_sessions SET resolved_object_count = max_resolved_objects WHERE id = ${session.id}`);
    expect(await headWriteSessionObjects(session, reservation, [key], runFor(t), () => head))
      .toMatchObject({ status: 200, body: { objects: [{ key, ...metadata }] } });
    expect(head).toHaveBeenCalledTimes(3);
    await getTestDb().execute(sql`UPDATE backup_storage_sessions SET call_count = max_calls WHERE id = ${session.id}`);
    expect(await headWriteSessionObjects(session, reservation, [key], runFor(t), () => head))
      .toMatchObject({ status: 410, code: 'budget_exhausted' });
    expect(head).toHaveBeenCalledTimes(3);
    expect(await sessionRow(session.id)).toMatchObject({ revoked_reason: 'budget_exhausted' });
  });

  runDb('passes digests through reservation checks for PUT and open multipart uploads', async () => {
    const t = await seedWriteTenant();
    const deps = recordingDeps([]);
    const { minted, session } = await mintWith(t, deps);
    const key = `snapshots/${minted.snapshotId}/files/a`;
    const sha256 = Buffer.alloc(32).toString('base64');
    const md5 = Buffer.alloc(16).toString('base64');
    const put = vi.spyOn(deps.storage, 'presignPut');
    const part = vi.spyOn(deps.storage, 'presignPart');
    const create = vi.spyOn(deps.storage, 'createMultipart');
    const opened = await createWriteSessionMultipart(session, key, runFor(t), deps, 'SHA256');
    expect(opened.status).toBe(200);
    if (opened.status !== 200) return;
    expect(create.mock.calls[0]![3]).toBe('SHA256');
    const { uploadId } = opened.body;
    const result = await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [
      { method: 'PUT', key: key + '1', size: 1, sha256 },
      { method: 'PUT', key: key + '2', size: 1, md5 },
      { method: 'UPLOAD_PART', key, uploadId, partNumber: 1, size: 1, sha256 },
    ], deps));
    expect(result).toMatchObject({ status: 200, body: { denied: [] } });
    expect(put.mock.calls[0]![4]).toMatchObject({ sha256 });
    expect(put.mock.calls[1]![4]).toMatchObject({ md5 });
    expect(part.mock.calls[0]![6]).toBe(sha256);
  });

  runDb('(1) mint records the root on the reservation; PUT/PART presign the physical key, the answer keeps the logical key', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const deps = recordingDeps(calls);
    const { minted, session } = await mintWith(t, deps);
    const id = minted.snapshotId;
    expect(await reservationRow(id)).toMatchObject({ key_layout: 'prefixed_flat', key_prefix: PREFIX });

    const key = `snapshots/${id}/files/a`;
    const result = await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [
      { method: 'PUT', key, size: 1 },
      { method: 'GET', key },
    ], deps));
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(calls).toEqual([
      { op: 'presignPut', key: `${PREFIX}/${key}` },
      { op: 'presignGet', key: `${PREFIX}/${key}` },
    ]);
    expect(result.body.objects.map((o) => o.key)).toEqual([key, key]);
  });

  runDb('(1) a composed physical key over 1024 bytes is refused per key before any presign', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const deps = recordingDeps(calls);
    const { minted, session } = await mintWith(t, deps);
    // Under 1024 bytes as a logical key, over it once the prefix is added.
    const long = `snapshots/${minted.snapshotId}/files/${'a'.repeat(1020 - `snapshots/${minted.snapshotId}/files/`.length)}`;
    expect(Buffer.byteLength(long)).toBe(1020);
    const result = await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [
      { method: 'PUT', key: long, size: 1 },
    ], deps));
    expect(result).toMatchObject({ status: 200, body: { objects: [], denied: [{ key: long, code: 'key_too_long' }] } });
    expect(calls).toEqual([]);
    const create = await createWriteSessionMultipart(session, long, runFor(t), deps);
    expect(create).toMatchObject({ status: 400, code: 'key_too_long' });
    expect(calls).toEqual([]);
  });

  runDb('(2) multipart create/part/complete/abort use the physical key; the upload row keeps the logical key', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const deps = recordingDeps(calls);
    const { minted, session } = await mintWith(t, deps);
    const key = `snapshots/${minted.snapshotId}/files/big.bin`;
    const physical = `${PREFIX}/${key}`;

    const created = await createWriteSessionMultipart(session, key, runFor(t), deps);
    if (created.status !== 200) throw new Error(`create failed: ${JSON.stringify(created)}`);
    const uploadId = created.body.uploadId;
    const rows = (await getTestDb().execute(sql`
      SELECT object_key FROM backup_storage_session_uploads WHERE upload_id = ${uploadId}
    `)) as unknown as Array<{ object_key: string }>;
    expect(rows).toEqual([{ object_key: key }]);

    const part = await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [
      { method: 'UPLOAD_PART', key, uploadId, partNumber: 1, size: 5 },
    ], deps));
    expect(part).toMatchObject({ status: 200, body: { objects: [{ key, uploadId, partNumber: 1 }] } });

    expect(await completeWriteSessionMultipart(session, key, uploadId, [{ partNumber: 1, etag: '"e"' }], runFor(t), deps))
      .toMatchObject({ status: 200 });

    const second = await createWriteSessionMultipart(session, key, runFor(t), deps);
    if (second.status !== 200) throw new Error('second create failed');
    expect(await abortWriteSessionMultipart(session, key, second.body.uploadId, runFor(t), deps)).toMatchObject({ status: 200 });

    expect(calls.map((c) => `${c.op} ${c.key}`)).toEqual([
      `createMultipart ${physical}`,
      `presignPart ${physical}`,
      `completeMultipart ${physical}`,
      `createMultipart ${physical}`,
      `abortMultipart ${physical}`,
    ]);
  });

  runDb('(3) list lists under the physical root and answers logical keys, dropping any not under the root', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const base = recordingDeps(calls);
    const { minted, session } = await mintWith(t, base);
    const id = minted.snapshotId;
    const deps = recordingDeps(calls, P_ROOT, {
      listKeys: async (_cfg, prefix) => {
        calls.push({ op: 'listKeys', key: prefix });
        return { keys: [`${PREFIX}/snapshots/${id}/files/a`, `snapshots/${id}/x`], nextToken: 'next' };
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const listed = await listWriteSessionPrefix(session, `snapshots/${id}/`, null, runFor(t), deps);
      expect(listed).toEqual({ status: 200, body: { keys: [`snapshots/${id}/files/a`], nextToken: 'next' } });
      expect(calls).toEqual([{ op: 'listKeys', key: `${PREFIX}/snapshots/${id}/` }]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    // Authorization still runs on the logical prefix.
    expect(await listWriteSessionPrefix(session, `${PREFIX}/snapshots/${id}/`, null, runFor(t), deps))
      .toMatchObject({ status: 403, code: 'outside_reservation' });
  });

  runDb('(4) delete removes the physical keys and answers logical keys', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const deps = recordingDeps(calls, P_ROOT, {
      deleteKeys: async (_cfg, keys) => {
        for (const key of keys) calls.push({ op: 'deleteKeys', key });
        return { deleted: [keys[0]!], failed: keys.slice(1).map((key) => ({ key, code: 'AccessDenied' })) };
      },
    });
    const { minted, session } = await mintWith(t, deps);
    const a = `snapshots/${minted.snapshotId}/files/a`;
    const b = `snapshots/${minted.snapshotId}/files/b`;
    const result = await deleteWriteSessionKeys(session, [a, b], runFor(t), deps);
    expect(result).toEqual({
      status: 200,
      body: { deleted: [a], denied: [], failed: [{ key: b, code: 'AccessDenied' }] },
    });
    expect(calls).toEqual([
      { op: 'deleteKeys', key: `${PREFIX}/${a}` },
      { op: 'deleteKeys', key: `${PREFIX}/${b}` },
    ]);
  });

  runDb('(6) redelivery keeps the reservation root even when the mint root has changed', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const first = await mintWith(t, recordingDeps(calls, P_ROOT));
    await getTestDb().execute(sql`UPDATE backup_storage_sessions SET url_horizon_at = NULL WHERE id = ${first.session.id}`);

    const legacyDeps = recordingDeps(calls, LEGACY_ROOT);
    const second = await mintWith(t, legacyDeps);
    expect(second.minted.snapshotId).toBe(first.minted.snapshotId);
    expect(await reservationRow(second.minted.snapshotId)).toMatchObject({ key_layout: 'prefixed_flat', key_prefix: PREFIX });

    const key = `snapshots/${second.minted.snapshotId}/files/a`;
    const put = await asAgent(t, second.session, (r) => resolveWriteSessionObjects(second.session, r, [
      { method: 'PUT', key, size: 1 },
    ], legacyDeps));
    expect(put.status).toBe(200);
    expect(calls).toEqual([{ op: 'presignPut', key: `${PREFIX}/${key}` }]);
  });

  runDb('(6) a refused mint root reserves nothing and is reported as invalid_destination_prefix', async () => {
    const t = await seedWriteTenant();
    const deps: WriteSessionDeps = { ...fakeDeps(), resolveMintKeyRoot: () => ({ ok: false, reason: 'invalid_destination_prefix' }) };
    const result = await mint(t, t.jobId, deps);
    expect(result).toEqual({ mode: 'unbrokered', reason: 'invalid_destination_prefix' });
    const rows = await getTestDb().execute(sql`SELECT 1 FROM backup_snapshot_id_reservations WHERE current_job_id = ${t.jobId}`);
    expect(rows).toHaveLength(0);
    const sessions = await getTestDb().execute(sql`SELECT 1 FROM backup_storage_sessions WHERE job_id = ${t.jobId}`);
    expect(sessions).toHaveLength(0);
  });

  // W03: the writer is on — the default mint root follows the destination's prefix.
  runDb('(6a) default mint on a prefixed S3 destination records prefixed_flat and presigns under the prefix', async () => {
    const destination = { ...WRITE_DESTINATION, prefix: '/msp/acme/' };
    const t = await seedWriteTenant({ destination });
    const calls: Call[] = [];
    const recorded = recordingDeps(calls);
    const { resolveMintKeyRoot: _injected, ...deps } = recorded; // the production mint root, not an injected one
    const minted = await withDbAccessContext(orgContext(t.orgId), () => mintBackupWriteSession({
      orgId: t.orgId, jobId: t.jobId, deviceId: t.deviceId, configId: t.configId,
      provider: 's3', providerConfig: destination, baseManifestKey: null,
    }, deps));
    if (minted.mode !== 'brokered') throw new Error(`expected brokered, got ${minted.reason}`);
    expect(await reservationRow(minted.snapshotId)).toMatchObject({ key_layout: 'prefixed_flat', key_prefix: PREFIX });

    const session = await authed(t, minted.envelope);
    const key = `snapshots/${minted.snapshotId}/manifest.json`;
    const put = await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [{ method: 'PUT', key, size: 1 }], deps));
    expect(put.status).toBe(200);
    expect(calls).toEqual([{ op: 'presignPut', key: `${PREFIX}/${key}` }]);
  });

  runDb('(6b) default mint on an S3 destination with an invalid stored prefix refuses: nothing reserved, never the bucket root', async () => {
    const destination = { ...WRITE_DESTINATION, prefix: 'a//b' };
    const t = await seedWriteTenant({ destination });
    const result = await withDbAccessContext(orgContext(t.orgId), () => mintBackupWriteSession({
      orgId: t.orgId, jobId: t.jobId, deviceId: t.deviceId, configId: t.configId,
      provider: 's3', providerConfig: destination, baseManifestKey: null,
    }, fakeDeps()));
    expect(result).toEqual({ mode: 'unbrokered', reason: 'invalid_destination_prefix' });
    const rows = await getTestDb().execute(sql`SELECT 1 FROM backup_snapshot_id_reservations WHERE current_job_id = ${t.jobId}`);
    expect(rows).toHaveLength(0);
  });

  runDb('(7) resume onto an earlier prefixed reservation aborts and writes under ITS root, not the current mint root', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    // An earlier job reserved J under the prefixed root and has ended.
    const prevJob = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    const earlier = await mintWith(t, recordingDeps(calls, P_ROOT), prevJob);
    const j = earlier.minted.snapshotId;
    await getTestDb().execute(sql`
      INSERT INTO backup_storage_session_uploads (org_id, device_id, session_id, reservation_snapshot_id, reservation_generation, object_key, upload_id, state)
      VALUES (${t.orgId}, ${t.deviceId}, ${earlier.session.id}, ${j}, 1, ${`snapshots/${j}/files/big.bin`}, 'u-prev-root', 'open')
    `);
    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'failed' WHERE id = ${prevJob}`);

    // The new job's mint root is legacy (e.g. the prefix was removed since).
    const newJob = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    const legacyDeps = recordingDeps(calls, LEGACY_ROOT);
    const fresh = await mintWith(t, legacyDeps, newJob);
    expect(await reservationRow(fresh.minted.snapshotId)).toMatchObject({ key_layout: 'legacy_flat', key_prefix: null });

    const result = await resumeWriteSession(fresh.session, j, runFor(t), legacyDeps);
    expect(result).toMatchObject({ status: 200, body: { mode: 'write', takeover: true, snapshotId: j } });
    expect(calls).toContainEqual({ op: 'abortMultipart', key: `${PREFIX}/snapshots/${j}/files/big.bin`, uploadId: 'u-prev-root' });

    calls.length = 0;
    const resumed = await authed(t, fresh.minted.envelope);
    const key = `snapshots/${j}/files/a`;
    const put = await asAgent(t, resumed, (r) => resolveWriteSessionObjects(resumed, r, [{ method: 'PUT', key, size: 1 }], legacyDeps));
    expect(put.status).toBe(200);
    expect(calls).toEqual([{ op: 'presignPut', key: `${PREFIX}/${key}` }]);
  });

  runDb('(8) the base manifest GET resolves under the base snapshot row\'s root', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const base = `snapshot-20261101T000000Z-${randomBytes(12).toString('hex')}`;
    const baseJob = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'completed');
    await getTestDb().execute(sql`
      INSERT INTO backup_snapshots (org_id, job_id, device_id, config_id, snapshot_id, storage_identity, key_layout, key_prefix)
      VALUES (${t.orgId}, ${baseJob}, ${t.deviceId}, ${t.configId}, ${base}, ${WRITE_IDENTITY}, 'prefixed_flat', ${PREFIX})
    `);
    const deps = recordingDeps(calls, P_ROOT);
    const { session } = await mintWith(t, deps, t.jobId, `snapshots/${base}/manifest.json`);
    const result = await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [
      { method: 'GET', key: `snapshots/${base}/manifest.json` },
    ], deps));
    expect(result).toMatchObject({ status: 200, body: { objects: [{ key: `snapshots/${base}/manifest.json` }] } });
    expect(calls).toEqual([{ op: 'presignGet', key: `${PREFIX}/snapshots/${base}/manifest.json` }]);
  });

  const insertBase = async (t: WriteTenant, layout: string, prefix: string | null) => {
    const id = `snapshot-20261101T000000Z-${randomBytes(12).toString('hex')}`;
    const job = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'completed');
    await getTestDb().execute(sql`
      INSERT INTO backup_snapshots (org_id, job_id, device_id, config_id, snapshot_id, storage_identity, key_layout, key_prefix)
      VALUES (${t.orgId}, ${job}, ${t.deviceId}, ${t.configId}, ${id}, ${WRITE_IDENTITY}, ${layout}, ${prefix})
    `);
    return id;
  };

  runDb('(8) a base row whose root is unreadable, or differs from the run\'s root, refuses the call', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    // Mint accepts a base under the run's own root (W02 refuses any other at
    // mint); the base row is then corrupted behind the immutability trigger,
    // so this proves the read-time guard on its own.
    for (const [layout, prefix] of [['device_scoped', null], ['legacy_flat', null]] as const) {
      const base = await insertBase(t, 'prefixed_flat', PREFIX);
      const job = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
      const deps = recordingDeps(calls, P_ROOT);
      const { session } = await mintWith(t, deps, job, `snapshots/${base}/manifest.json`);
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`UPDATE backup_snapshots SET key_layout = ${layout}, key_prefix = ${prefix} WHERE snapshot_id = ${base}`);
      });
      const result = await asAgent(t, session, (r) => resolveWriteSessionObjects(session, r, [
        { method: 'GET', key: `snapshots/${base}/manifest.json` },
      ], deps));
      expect(result).toMatchObject({ status: 409, code: 'base_key_root_invalid' });
    }
    expect(calls).toEqual([]);
  });

  runDb('(8b) mint refuses a dispatch base recorded under another, or an unreadable, key root and reserves nothing (W02, I4)', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    for (const [runRoot, layout, prefix] of [
      [P_ROOT, 'legacy_flat', null],
      [P_ROOT, 'prefixed_flat', 'msp/other'],
      [P_ROOT, 'device_scoped', null],
      [LEGACY_ROOT, 'prefixed_flat', PREFIX],
    ] as const) {
      const base = await insertBase(t, layout, prefix);
      const job = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
      const result = await mint(t, job, recordingDeps(calls, runRoot), `snapshots/${base}/manifest.json`);
      expect(result, `${runRoot.layout} run, ${layout} base`).toEqual({ mode: 'unbrokered', reason: 'base_key_root_mismatch' });
      const reserved = await getTestDb().execute(sql`
        SELECT count(*)::int AS n FROM backup_snapshot_id_reservations WHERE current_job_id = ${job}
      `);
      expect((reserved as unknown as Array<{ n: number }>)[0]?.n).toBe(0);
    }
    expect(calls).toEqual([]);
  });

  runDb('(8c) mint accepts a dispatch base under the run\'s own root, and a legacy run a base with no row left', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const sameRoot = await insertBase(t, 'prefixed_flat', PREFIX);
    const job = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    expect((await mint(t, job, recordingDeps(calls, P_ROOT), `snapshots/${sameRoot}/manifest.json`)).mode).toBe('brokered');
    const gone = `snapshot-20261101T000000Z-${randomBytes(12).toString('hex')}`;
    const legacyJob = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    expect((await mint(t, legacyJob, recordingDeps(calls, LEGACY_ROOT), `snapshots/${gone}/manifest.json`)).mode).toBe('brokered');
    const prefixedJob = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    expect(await mint(t, prefixedJob, recordingDeps(calls, P_ROOT), `snapshots/${gone}/manifest.json`))
      .toEqual({ mode: 'unbrokered', reason: 'base_key_root_mismatch' });
  });

  runDb('a reservation whose recorded root is unreadable revokes the session (fail closed)', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const deps = recordingDeps(calls, P_ROOT);
    const { minted, session } = await mintWith(t, deps);
    // Structurally valid for the CHECK, but not a valid prefix (reserved segment).
    await corruptReservationRoot(minted.snapshotId, 'prefixed_flat', 'x/snapshots');

    // A storage call refuses on its own, without relying on the route's live check…
    expect(await listWriteSessionPrefix(session, `snapshots/${minted.snapshotId}/`, null, runFor(t), deps))
      .toMatchObject({ status: 410, code: 'key_root_invalid' });
    expect((await sessionRow(session.id)).revoked_reason).toBe('key_root_invalid');
    expect(calls).toEqual([]);

    // …and the live check refuses a session on such a reservation too.
    const second = await mintWith(t, recordingDeps(calls, P_ROOT), await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running'));
    await corruptReservationRoot(second.minted.snapshotId, 'prefixed_flat', 'x/snapshots');
    const live = await withDbAccessContext(orgContext(t.orgId), () => ensureWriteSessionLive(second.session));
    expect(live).toMatchObject({ ok: false, status: 410 });
    expect((await sessionRow(second.session.id)).revoked_reason).toBe('key_root_invalid');
    expect(calls).toEqual([]);
  });

  runDb('publishing a prefixed id copies the reservation root onto the row; a helper-reported root cannot override it', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const { minted } = await mintWith(t, recordingDeps(calls, P_ROOT));
    const outcome = await withDbAccessContext(orgContext(t.orgId), () =>
      applyBackupCommandResultToJob({
        jobId: t.jobId, orgId: t.orgId, deviceId: t.deviceId, resultStatus: 'completed',
        result: {
          snapshotId: minted.snapshotId, filesBackedUp: 1, bytesBackedUp: 1,
          metadata: { storagePrefix: `evil/snapshots/${minted.snapshotId}` },
          // Not part of the result contract; sent anyway to prove it is ignored.
          ...({ keyLayout: 'legacy_flat' } as Record<string, unknown>),
        },
      }),
    );
    expect(outcome.snapshotDbId).not.toBeNull();
    const rows = (await getTestDb().execute(sql`
      SELECT key_layout, key_prefix, location FROM backup_snapshots WHERE snapshot_id = ${minted.snapshotId}
    `)) as unknown as Array<Record<string, unknown>>;
    expect(rows).toEqual([{ key_layout: 'prefixed_flat', key_prefix: PREFIX, location: `${PREFIX}/snapshots/${minted.snapshotId}` }]);
    expect((await reservationRow(minted.snapshotId))?.state).toBe('published');

    // A second publish of the same id (a redelivered result) updates the row
    // without touching its root (the immutability trigger would refuse).
    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'running' WHERE id = ${t.jobId}`);
    const again = await withDbAccessContext(orgContext(t.orgId), () =>
      applyBackupCommandResultToJob({
        jobId: t.jobId, orgId: t.orgId, deviceId: t.deviceId, resultStatus: 'completed',
        result: { snapshotId: minted.snapshotId, filesBackedUp: 2, bytesBackedUp: 2 },
      }),
    );
    expect(again).toMatchObject({ applied: true, snapshotDbId: outcome.snapshotDbId });
    const after = (await getTestDb().execute(sql`
      SELECT key_layout, key_prefix, file_count FROM backup_snapshots WHERE snapshot_id = ${minted.snapshotId}
    `)) as unknown as Array<Record<string, unknown>>;
    expect(after).toEqual([{ key_layout: 'prefixed_flat', key_prefix: PREFIX, file_count: 2 }]);
  });

  runDb('a redelivery onto a reservation whose root became unreadable is refused and writes nothing', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const { minted } = await mintWith(t, recordingDeps(calls, P_ROOT));
    await corruptReservationRoot(minted.snapshotId, 'prefixed_flat', 'x/snapshots');
    const generation = (await reservationRow(minted.snapshotId))?.write_generation;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await mint(t, t.jobId, recordingDeps(calls, P_ROOT))).toEqual({ mode: 'unbrokered', reason: 'key_root_invalid' });
    } finally {
      error.mockRestore();
    }
    expect((await reservationRow(minted.snapshotId))?.write_generation).toBe(generation);
    expect((await sessionRow(minted.sessionId)).revoked_at).toBeNull();
  });

  runDb('a resume onto an id whose root is unreadable is refused; nothing moves', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const prevJob = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    const earlier = await mintWith(t, recordingDeps(calls, P_ROOT), prevJob);
    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'failed' WHERE id = ${prevJob}`);
    await corruptReservationRoot(earlier.minted.snapshotId, 'prefixed_flat', 'x/snapshots');
    const newJob = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    const fresh = await mintWith(t, recordingDeps(calls, P_ROOT), newJob);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await resumeWriteSession(fresh.session, earlier.minted.snapshotId, runFor(t), recordingDeps(calls, P_ROOT)))
        .toMatchObject({ status: 409, code: 'not_resumable' });
    } finally {
      warn.mockRestore();
    }
    expect(await reservationRow(earlier.minted.snapshotId)).toMatchObject({ current_job_id: prevJob, write_generation: 1 });
    expect(calls).toEqual([]);
  });

  runDb('delete never passes on a key storage answered with that was not requested', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const deps = recordingDeps(calls, P_ROOT, {
      deleteKeys: async (_cfg, keys) => ({
        deleted: [...keys, `${PREFIX}/snapshots/other/x`],
        failed: [{ key: 'unrelated', code: 'AccessDenied' }],
      }),
    });
    const { minted, session } = await mintWith(t, deps);
    const a = `snapshots/${minted.snapshotId}/files/a`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await deleteWriteSessionKeys(session, [a], runFor(t), deps))
        .toEqual({ status: 200, body: { deleted: [a], denied: [], failed: [] } });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  runDb('a base read resolves through a retired base\'s recorded root; a prefixed run refuses a base with no row left', async () => {
    const t = await seedWriteTenant();
    const calls: Call[] = [];
    const retired = `snapshot-20261101T000000Z-${randomBytes(12).toString('hex')}`;
    await getTestDb().execute(sql`
      INSERT INTO backup_snapshot_retirements (org_id, config_id, device_id, snapshot_id, storage_identity, reason, key_layout, key_prefix)
      VALUES (${t.orgId}, ${t.configId}, ${t.deviceId}, ${retired}, ${WRITE_IDENTITY}, 'manual', 'prefixed_flat', ${PREFIX})
    `);
    const deps = recordingDeps(calls, P_ROOT);
    const first = await mintWith(t, deps, t.jobId, `snapshots/${retired}/manifest.json`);
    expect(await asAgent(t, first.session, (r) => resolveWriteSessionObjects(first.session, r, [
      { method: 'GET', key: `snapshots/${retired}/manifest.json` },
    ], deps))).toMatchObject({ status: 200 });
    expect(calls).toEqual([{ op: 'presignGet', key: `${PREFIX}/snapshots/${retired}/manifest.json` }]);

    calls.length = 0;
    // Mint refuses a prefixed run whose base has no row left (8c); a base
    // whose row disappears after mint is refused at read time.
    const gone = await insertBase(t, 'prefixed_flat', PREFIX);
    const job = await seedBackupJob(t.orgId, t.configId, t.deviceId, 'running');
    const second = await mintWith(t, deps, job, `snapshots/${gone}/manifest.json`);
    await getTestDb().execute(sql`DELETE FROM backup_snapshots WHERE snapshot_id = ${gone}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await asAgent(t, second.session, (r) => resolveWriteSessionObjects(second.session, r, [
        { method: 'GET', key: `snapshots/${gone}/manifest.json` },
      ], deps))).toMatchObject({ status: 409, code: 'base_key_root_invalid' });
    } finally {
      warn.mockRestore();
    }
    expect(calls).toEqual([]);
  });
});

describe('a write session queued behind another backup of the same batch (#11012)', () => {
  /** The lease lapses while the job waits in the helper's queue; the deadline is far away. */
  async function lapseLease(sessionId: string) {
    await getTestDb().execute(sql`
      UPDATE backup_storage_sessions SET expires_at = now() - interval '3 hours' WHERE id = ${sessionId}
    `);
  }
  const authenticate = (t: WriteTenant, envelope: Record<string, unknown>) =>
    withDbAccessContext(orgContext(t.orgId), () =>
      authenticateStorageSession({
        sessionId: envelope.sessionId as string,
        token: envelope.token as string,
        agent: { deviceId: t.deviceId, orgId: t.orgId },
      }),
    );
  /** The agent route's renew: re-check the job and reservation, then renew. */
  const renewAsAgent = (t: WriteTenant, session: StorageSessionRow) =>
    withDbAccessContext(orgContext(t.orgId), async () => {
      const live = await ensureWriteSessionLive(session);
      if (!live.ok) return { status: live.status };
      return renewStorageSession(session);
    });

  runDb('an unused session with a lapsed lease is still usable while its job waits, and renew grants a lease from now', async () => {
    const t = await seedWriteTenant();
    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'pending' WHERE id = ${t.jobId}`);
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    await lapseLease(minted.sessionId);

    const auth = await authenticate(t, minted.envelope);
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    expect((await renewAsAgent(t, auth.session)).status).toBe(200);
    const row = await sessionRow(minted.sessionId);
    expect(new Date(row.expires_at as string).getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
    expect(row).toMatchObject({ call_count: 1, revoked_at: null });
    expect(row.last_used_at).not.toBeNull();

    // Used now: a lapsed lease ends it like any running session.
    await lapseLease(minted.sessionId);
    expect(await authenticate(t, minted.envelope)).toMatchObject({ ok: false, status: 410 });
  });

  runDb('a lapsed lease ends a session that has been used, even with its deadline far away', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    const session = await authed(t, minted.envelope);
    expect((await renewAsAgent(t, session)).status).toBe(200);
    await lapseLease(minted.sessionId);
    expect(await authenticate(t, minted.envelope)).toMatchObject({ ok: false, status: 410 });
  });

  runDb('an unused session whose job has ended is not revived', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    await lapseLease(minted.sessionId);
    // Ending the job revokes its write sessions (trigger in the write-session migration).
    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'failed' WHERE id = ${t.jobId}`);
    expect(await authenticate(t, minted.envelope)).toMatchObject({ ok: false, status: 410, error: 'Storage session has been revoked' });
    expect(await sessionRow(minted.sessionId)).toMatchObject({ revoked_reason: 'job_failed' });
  });

  runDb('an unused session whose job has ended is refused by the live check even if not yet revoked', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    await lapseLease(minted.sessionId);
    const auth = await authenticate(t, minted.envelope);
    if (!auth.ok) throw new Error(`authentication failed: ${auth.error}`);
    // The job ends between authentication and the call (the row read above predates it).
    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'failed' WHERE id = ${t.jobId}`);
    expect(await renewAsAgent(t, auth.session)).toMatchObject({ status: 410 });
    expect((await sessionRow(minted.sessionId)).call_count).toBe(0);
  });

  runDb('an unused session past its deadline stays expired', async () => {
    const t = await seedWriteTenant();
    const minted = await mint(t);
    if (minted.mode !== 'brokered') throw new Error('expected brokered');
    await getTestDb().execute(sql`
      UPDATE backup_storage_sessions
         SET expires_at = now() - interval '2 hours', deadline = now() - interval '1 hour'
       WHERE id = ${minted.sessionId}
    `);
    expect(await authenticate(t, minted.envelope)).toMatchObject({ ok: false, status: 410 });
  });
});
