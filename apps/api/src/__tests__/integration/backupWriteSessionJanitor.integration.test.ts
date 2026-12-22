/**
 * The brokered-write cleanup job against real Postgres (storage faked):
 *
 *  1. a recorded multipart upload whose session was revoked or whose job
 *     ended is aborted in storage and marked aborted;
 *  2. every stray multipart upload under a finished (sealing past its
 *     horizon, published, abandoned) prefix is aborted once — including one
 *     the database never recorded — except the completed ones;
 *  3. a sealing reservation is published once its horizon has passed;
 *  4. a reserved id whose job ended is abandoned once every issued URL has
 *     expired and no recorded upload is still open.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/backupWriteSessionJanitor.integration.test.ts
 */
import './setup';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { publishDueSnapshots, runBackupWriteSessionJanitor } from '../../jobs/backupWriteSessionJanitor';
import { WRITE_IDENTITY, reservationRow, seedWriteTenant, type WriteTenant } from './backupWriteFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function newId(): string {
  return `snapshot-20261108T120000Z-${randomBytes(12).toString('hex')}`;
}

async function reservation(t: WriteTenant, opts: {
  state: string;
  horizon?: Date | null;
  sealedUntil?: Date | null;
  revoked?: boolean;
  /** #7081: the reservation's key root (legacy by default). */
  keyPrefix?: string;
}) {
  const id = newId();
  await getTestDb().execute(sql`
    INSERT INTO backup_snapshot_id_reservations (snapshot_id, org_id, device_id, config_id, storage_identity, source, state, current_job_id, sealed_until,
      key_layout, key_prefix)
    VALUES (${id}, ${t.orgId}, ${t.deviceId}, ${t.configId}, ${WRITE_IDENTITY}, 'server_minted', ${opts.state}, ${t.jobId},
            ${opts.sealedUntil ? opts.sealedUntil.toISOString() : null},
            ${opts.keyPrefix ? 'prefixed_flat' : 'legacy_flat'}, ${opts.keyPrefix ?? null})
  `);
  const sessionId = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO backup_storage_sessions (id, org_id, device_id, source_device_id, config_id, storage_identity, scope,
      use_file_index, token_hash, generation, max_calls, max_resolved_objects, expires_at, deadline,
      rate_calls_available, rate_objects_available, rate_refilled_at, job_id, reservation_snapshot_id,
      reservation_generation, url_horizon_at, revoked_at)
    VALUES (${sessionId}, ${t.orgId}, ${t.deviceId}, ${t.deviceId}, ${t.configId}, ${WRITE_IDENTITY}, 'snapshot_write', false,
      ${createHash('sha256').update(sessionId).digest('hex')}, (SELECT coalesce(max(generation), 0) + 1 FROM backup_storage_sessions WHERE job_id = ${t.jobId}),
      10, 10, now() + interval '5 minutes', now() + interval '1 hour', 1, 1, now(), ${t.jobId}, ${id}, 1,
      ${opts.horizon ? opts.horizon.toISOString() : null}, ${opts.revoked ? sql`now()` : null})
  `);
  return { id, sessionId };
}

async function upload(t: WriteTenant, r: { id: string; sessionId: string }, state: string, uploadId: string | null) {
  await getTestDb().execute(sql`
    INSERT INTO backup_storage_session_uploads (org_id, device_id, session_id, reservation_snapshot_id, reservation_generation, object_key, upload_id, state)
    VALUES (${t.orgId}, ${t.deviceId}, ${r.sessionId}, ${r.id}, 1, ${`snapshots/${r.id}/files/${randomUUID()}.bin`}, ${uploadId}, ${state})
  `);
}

async function uploadStates(reservationId: string): Promise<string[]> {
  const rows = (await getTestDb().execute(sql`
    SELECT state FROM backup_storage_session_uploads WHERE reservation_snapshot_id = ${reservationId} ORDER BY upload_id
  `)) as unknown as Array<{ state: string }>;
  return rows.map((r) => r.state);
}

function storage(listed: Record<string, Array<{ key: string; uploadId: string }>> = {}) {
  return {
    abortMultipart: vi.fn(async () => undefined),
    listMultipart: vi.fn(async (_cfg: unknown, prefix: string) => listed[prefix] ?? []),
  };
}

describe('brokered write cleanup job', () => {
  runDb('aborts a recorded upload whose session was revoked (rule 1)', async () => {
    const t = await seedWriteTenant();
    const r = await reservation(t, { state: 'reserved', revoked: true });
    await upload(t, r, 'open', 'u-open');
    const s = storage();
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: s });
    expect(s.abortMultipart).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(`snapshots/${r.id}/`), 'u-open');
    expect(await uploadStates(r.id)).toEqual(['aborted']);
  });

  runDb('abandons a reserved id of an ended job only after its URLs expire (rule 4)', async () => {
    const t = await seedWriteTenant({ jobStatus: 'running' });
    const expired = await reservation(t, { state: 'reserved', horizon: new Date(Date.now() - 16 * 60_000) });
    const live = await reservation(t, { state: 'reserved', horizon: new Date(Date.now() + 120_000) });
    // Expired, but an upload started just before expiry may still be landing.
    const landing = await reservation(t, { state: 'reserved', horizon: new Date(Date.now() - 60_000) });
    await upload(t, expired, 'open', 'u-e');
    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'failed' WHERE id = ${t.jobId}`);
    const s = storage();
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: s });
    expect(await uploadStates(expired.id)).toEqual(['aborted']);
    expect((await reservationRow(expired.id))?.state).toBe('abandoned');
    expect((await reservationRow(live.id))?.state).toBe('reserved');
    expect((await reservationRow(landing.id))?.state).toBe('reserved');
  });

  runDb('publishes a sealing reservation once its horizon has passed (rule 3)', async () => {
    const t = await seedWriteTenant();
    const due = await reservation(t, { state: 'sealing', sealedUntil: new Date(Date.now() - 1000), revoked: true });
    const notYet = await reservation(t, { state: 'sealing', sealedUntil: new Date(Date.now() + 120_000), revoked: true });
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: storage() });
    expect((await reservationRow(due.id))?.state).toBe('published');
    expect((await reservationRow(notYet.id))?.state).toBe('sealing');
  });

  runDb('plans one publish run per due time before the next sweep, and that run publishes only (rule 3)', async () => {
    const t = await seedWriteTenant({ jobStatus: 'running' });
    const now = new Date(Math.floor(Date.now() / 10_000) * 10_000);
    const at = (ms: number) => new Date(now.getTime() + ms);
    const soon = await reservation(t, { state: 'sealing', sealedUntil: at(62_000), revoked: true });
    const sameTen = await reservation(t, { state: 'sealing', sealedUntil: at(65_000), revoked: true });
    await reservation(t, { state: 'sealing', sealedUntil: at(20 * 60_000), revoked: true }); // a later sweep plans it
    await reservation(t, { state: 'published', sealedUntil: at(90_000), revoked: true });
    const ended = await reservation(t, { state: 'reserved', horizon: at(-30 * 60_000) });
    const schedulePublish = vi.fn(async (_at: Date, _now: Date) => undefined);
    await runBackupWriteSessionJanitor({ now: () => now, storage: storage(), schedulePublish });
    expect(schedulePublish.mock.calls.map(([when]) => when.toISOString())).toEqual([at(70_000).toISOString()]);
    expect((await reservationRow(soon.id))?.state).toBe('sealing');

    await getTestDb().execute(sql`UPDATE backup_jobs SET status = 'failed' WHERE id = ${t.jobId}`);
    const s = storage();
    await publishDueSnapshots({ now: () => at(70_000), storage: s, schedulePublish });
    expect((await reservationRow(soon.id))?.state).toBe('published');
    expect((await reservationRow(sameTen.id))?.state).toBe('published');
    // The other rules wait for the full sweep.
    expect((await reservationRow(ended.id))?.state).toBe('reserved');
    expect(s.listMultipart).not.toHaveBeenCalled();
    expect(schedulePublish).toHaveBeenCalledTimes(1);
  });

  runDb('a publish-only run leaves a snapshot sealing while a completion or a delete is in flight', async () => {
    const t = await seedWriteTenant();
    const past = new Date(Date.now() - 1000);
    const completing = await reservation(t, { state: 'sealing', sealedUntil: past, revoked: true });
    await upload(t, completing, 'completing', 'u-completing');
    const deleting = await reservation(t, { state: 'sealing', sealedUntil: past, revoked: true });
    await getTestDb().execute(sql`UPDATE backup_storage_sessions SET deleting_since = now() WHERE id = ${deleting.sessionId}`);
    const clear = await reservation(t, { state: 'sealing', sealedUntil: past, revoked: true });
    const summary = await publishDueSnapshots({ now: () => new Date(), storage: storage() });
    expect(summary.published).toBe(1);
    expect((await reservationRow(clear.id))?.state).toBe('published');
    expect((await reservationRow(completing.id))?.state).toBe('sealing');
    expect((await reservationRow(deleting.id))?.state).toBe('sealing');
  });

  runDb('publishes or plans a reservation that falls due while the sweep runs', async () => {
    const t = await seedWriteTenant();
    const start = Date.now();
    let calls = 0;
    // Every read of the clock is 20 s later than the one before, with one
    // reservation due between each two reads: too far apart to share a run.
    const now = () => new Date(start + 20_000 * calls++);
    const dueAt = Array.from({ length: 12 }, (_, i) => new Date(start + 20_000 * i + 5_000));
    const ids = [];
    for (const sealedUntil of dueAt) ids.push((await reservation(t, { state: 'sealing', sealedUntil, revoked: true })).id);
    const schedulePublish = vi.fn(async (_at: Date, _now: Date) => undefined);
    await runBackupWriteSessionJanitor({ now, storage: storage(), schedulePublish });
    const planned = new Set(schedulePublish.mock.calls.map(([at]) => at.getTime()));
    for (const [i, id] of ids.entries()) {
      const published = (await reservationRow(id))?.state === 'published';
      const runAfter = [...planned].some((at) => at > dueAt[i]!.getTime() && at <= dueAt[i]!.getTime() + 11_000);
      expect(published || runAfter, `due ${i}`).toBe(true);
    }
  });

  runDb('still finishes the sweep when the publish run cannot be planned', async () => {
    const t = await seedWriteTenant();
    const now = new Date();
    await reservation(t, { state: 'sealing', sealedUntil: new Date(now.getTime() + 60_000), revoked: true });
    const due = await reservation(t, { state: 'sealing', sealedUntil: new Date(now.getTime() - 1000), revoked: true });
    const summary = await runBackupWriteSessionJanitor({
      now: () => now, storage: storage(), schedulePublish: vi.fn(async () => { throw new Error('queue down'); }),
    });
    expect((await reservationRow(due.id))?.state).toBe('published');
    expect(summary.failures).toBe(1);
    // Rule 2 comes after planning.
    expect(summary.sweptPrefixes).toBe(1);
  });

  runDb('sweeps stray uploads under a finished prefix once, sparing completed ones (rule 2)', async () => {
    const t = await seedWriteTenant();
    const r = await reservation(t, { state: 'abandoned', revoked: true });
    await upload(t, r, 'completed', 'u-done');
    const prefix = `snapshots/${r.id}/`;
    const doneKey = ((await getTestDb().execute(sql`
      SELECT object_key FROM backup_storage_session_uploads WHERE upload_id = 'u-done'
    `)) as unknown as Array<{ object_key: string }>)[0]!.object_key;
    const s = storage({ [prefix]: [{ key: doneKey, uploadId: 'u-done' }, { key: `${prefix}files/stray.bin`, uploadId: 'u-stray' }] });
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: s });
    expect(s.listMultipart).toHaveBeenCalledWith(expect.anything(), prefix);
    expect(s.abortMultipart).toHaveBeenCalledTimes(1);
    expect(s.abortMultipart).toHaveBeenCalledWith(expect.anything(), `${prefix}files/stray.bin`, 'u-stray');
    expect((await reservationRow(r.id))?.uploads_swept_at).not.toBeNull();

    s.listMultipart.mockClear();
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: s });
    expect(s.listMultipart).not.toHaveBeenCalledWith(expect.anything(), prefix);
  });
});

describe('brokered write cleanup after a device move', () => {
  runDb('still aborts and sweeps the moved device\'s uploads against the original destination', async () => {
    const t = await seedWriteTenant();
    const target = await seedWriteTenant();
    const r = await reservation(t, { state: 'reserved', revoked: true });
    await upload(t, r, 'open', 'u-moved');
    const abandoned = await reservation(t, { state: 'abandoned', revoked: true });
    await getTestDb().execute(sql`UPDATE devices SET org_id = ${target.orgId}, site_id = ${target.siteId} WHERE id = ${t.deviceId}`);

    const prefix = `snapshots/${abandoned.id}/`;
    const s = storage({ [prefix]: [{ key: `${prefix}files/stray.bin`, uploadId: 'u-stray' }] });
    const summary = await runBackupWriteSessionJanitor({ now: () => new Date(), storage: s });
    expect(summary.failures).toBe(0);
    expect(await uploadStates(r.id)).toEqual(['aborted']);
    expect(s.abortMultipart).toHaveBeenCalledWith(expect.anything(), `${prefix}files/stray.bin`, 'u-stray');
    expect((await reservationRow(abandoned.id))?.uploads_swept_at).not.toBeNull();
  });
});

// #7081 W02: the janitor composes every physical key from the reservation's
// recorded key root and never falls back to the bucket root.
describe('brokered write cleanup per key root', () => {
  const PREFIX = 'msp/acme';

  async function corruptRoot(snapshotId: string) {
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`UPDATE backup_snapshot_id_reservations SET key_layout = 'device_scoped', key_prefix = NULL WHERE snapshot_id = ${snapshotId}`);
    });
  }

  runDb('aborts a recorded upload of a prefixed reservation at its physical key (rule 1)', async () => {
    const t = await seedWriteTenant();
    const r = await reservation(t, { state: 'reserved', revoked: true, keyPrefix: PREFIX });
    await upload(t, r, 'open', 'u-p');
    const s = storage();
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: s });
    expect(s.abortMultipart).toHaveBeenCalledTimes(1);
    expect(s.abortMultipart).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(new RegExp(`^${PREFIX}/snapshots/${r.id}/files/`)), 'u-p');
    expect(await uploadStates(r.id)).toEqual(['aborted']);
  });

  runDb('sweeps a finished prefixed prefix under its root, sparing completed uploads (rule 2)', async () => {
    const t = await seedWriteTenant();
    const r = await reservation(t, { state: 'abandoned', revoked: true, keyPrefix: PREFIX });
    await upload(t, r, 'completed', 'u-done-p');
    const doneLogical = ((await getTestDb().execute(sql`
      SELECT object_key FROM backup_storage_session_uploads WHERE upload_id = 'u-done-p'
    `)) as unknown as Array<{ object_key: string }>)[0]!.object_key;
    const physicalPrefix = `${PREFIX}/snapshots/${r.id}/`;
    const s = storage({
      [physicalPrefix]: [
        { key: `${PREFIX}/${doneLogical}`, uploadId: 'u-done-p' },
        { key: `${physicalPrefix}files/stray.bin`, uploadId: 'u-stray-p' },
      ],
    });
    await runBackupWriteSessionJanitor({ now: () => new Date(), storage: s });
    expect(s.listMultipart).toHaveBeenCalledWith(expect.anything(), physicalPrefix);
    expect(s.listMultipart).not.toHaveBeenCalledWith(expect.anything(), `snapshots/${r.id}/`);
    expect(s.abortMultipart).toHaveBeenCalledTimes(1);
    expect(s.abortMultipart).toHaveBeenCalledWith(expect.anything(), `${physicalPrefix}files/stray.bin`, 'u-stray-p');
    expect((await reservationRow(r.id))?.uploads_swept_at).not.toBeNull();
  });

  runDb('skips, and logs, a reservation whose recorded root is unreadable — never touching the bucket root', async () => {
    const t = await seedWriteTenant();
    const open = await reservation(t, { state: 'reserved', revoked: true });
    await upload(t, open, 'open', 'u-bad');
    const finished = await reservation(t, { state: 'abandoned', revoked: true });
    await corruptRoot(open.id);
    await corruptRoot(finished.id);
    const s = storage({ [`snapshots/${finished.id}/`]: [{ key: `snapshots/${finished.id}/files/x.bin`, uploadId: 'u-x' }] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const summary = await runBackupWriteSessionJanitor({ now: () => new Date(), storage: s });
      expect(s.abortMultipart).not.toHaveBeenCalled();
      expect(s.listMultipart).not.toHaveBeenCalled();
      expect(await uploadStates(open.id)).toEqual(['open']);
      expect((await reservationRow(finished.id))?.uploads_swept_at).toBeNull();
      expect(summary.failures).toBeGreaterThanOrEqual(2);
      expect(warn.mock.calls.some(([msg]) => String(msg).includes('key root'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
