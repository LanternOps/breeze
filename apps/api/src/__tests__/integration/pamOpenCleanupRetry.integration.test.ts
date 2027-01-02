/**
 * A cleanup is retried until the device confirms it, and an elevation whose
 * time is over is never handed to a device. Real PostgreSQL and Redis.
 *
 *  - jobs/pamActuationSweep.ts finds the open work in `pam_actuations`
 *    itself, so a lost or failed queue job, an expired command and a device
 *    that was away for days all end in another attempt.
 *  - jobs/pamActuationWorker.ts writes at most one live command per actuation,
 *    however often its job is delivered.
 *  - services/pamApplyRevalidation.ts is the last check before delivery.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { processPamActuationEvent } from '../../jobs/pamActuationWorker';
import { shutdownIntentOutboxPublisher } from '../../jobs/intentOutboxPublisher';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { runElevationEndTick } from '../../jobs/pamJobs';
import { pamReconciliationRoutes } from '../../routes/devices/pamReconciliation';
import { pamRoutes } from '../../routes/pam';
import { requestPamCleanup } from '../../services/pamActuationLifecycle';
import { PAM_ENDED_WITH_ANOTHER_REASON } from '../../services/pamOutcomeCodes';
import { recordPamActuationResult } from '../../services/pamActuationResult';
import { sweepOpenPamActuations } from '../../jobs/pamActuationSweep';
import { getBullMQConnection } from '../../services/redis';
import { createIntegrationTestClient, createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

type Fixture = { orgId: string; deviceId: string; agentId: string; requestId: string; actuationId: string };

const queue = new Queue('pam-actuation', { connection: getBullMQConnection() });
afterAll(async () => {
  await queue.close();
  await shutdownIntentOutboxPublisher();
});
beforeEach(async () => {
  await queue.obliterate({ force: true });
});

function rows<T>(result: unknown): T[] {
  return result as T[];
}

async function fixture(options: {
  state?: 'active' | 'cleanup';
  observed?: string;
  generation?: number;
  failureCode?: string | null;
  ageMinutes?: number;
  updatedMinutesAgo?: number;
  protocol?: number;
  expiresInMinutes?: number;
  owner?: { orgId: string; partnerId: string };
} = {}): Promise<Fixture> {
  const state = options.state ?? 'cleanup';
  const observed = options.observed ?? (state === 'cleanup' ? 'cleanup_pending' : 'pending_dispatch');
  const generation = options.generation ?? (state === 'cleanup' ? 2 : 1);
  const age = options.ageMinutes ?? 2;
  const updated = options.updatedMinutesAgo ?? age;
  const expiresIn = options.expiresInMinutes ?? (state === 'cleanup' ? -age : 15);
  const agentId = `agent-${randomUUID()}`;
  const partner = options.owner ? { id: options.owner.partnerId } : await createPartner();
  const org = options.owner ? { id: options.owner.orgId } : await createOrganization({ partnerId: partner.id });
  const [row] = rows<{ deviceId: string; requestId: string; actuationId: string }>(await getTestDb().execute(sql`
    WITH s AS (
      INSERT INTO sites (org_id, name) VALUES (${org.id}, ${`PAM retry ${randomUUID()}`}) RETURNING id
    ), d AS (
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture,
        agent_version, pam_lifetime_protocol_version, status)
      SELECT ${org.id}, id, ${agentId}, ${`host-${randomUUID()}`}, 'windows', '11', 'amd64', '2.0.0',
             ${options.protocol ?? 2}, 'online'
      FROM s RETURNING id, site_id
    ), r AS (
      INSERT INTO elevation_requests (org_id, site_id, partner_id, device_id, flow_type, subject_username,
        reason, target_executable_path, target_executable_hash, status, approved_at, expires_at, expired_at)
      SELECT ${org.id}, d.site_id, ${partner.id}, d.id, 'uac_intercept', 'CORP\\operator', 'retry',
             'C:\\Program Files\\Fixture\\fixture.exe', ${'a'.repeat(64)},
             ${state === 'cleanup' ? 'expired' : 'approved'}::elevation_status,
             now() - ${age} * interval '1 minute', now() + ${expiresIn} * interval '1 minute',
             CASE WHEN ${state} = 'cleanup' THEN now() ELSE NULL END
      FROM d RETURNING id, device_id
    ), a AS (
      INSERT INTO pam_actuations (org_id, device_id, elevation_request_id, request_revision, generation,
        desired_state, observed_state, failure_code, target_executable_path, target_executable_hash,
        subject_username, expires_at, cleanup_requested_at, created_at, updated_at)
      SELECT ${org.id}, r.device_id, r.id, 1, ${generation}, ${state}, ${observed}, ${options.failureCode ?? null},
             'C:\\Program Files\\Fixture\\fixture.exe', ${'a'.repeat(64)}, 'CORP\\operator',
             now() + ${expiresIn} * interval '1 minute',
             CASE WHEN ${state} = 'cleanup' THEN now() - ${age} * interval '1 minute' ELSE NULL END,
             now() - ${age} * interval '1 minute', now() - ${updated} * interval '1 minute'
      FROM r RETURNING id
    )
    SELECT d.id AS "deviceId", r.id AS "requestId", a.id AS "actuationId" FROM d, r, a
  `));
  return { orgId: org.id, agentId, ...row! };
}

type Actuation = {
  observedState: string; failureCode: string | null; commandId: string | null; generation: number; desiredState: string;
};
async function actuation(f: Fixture): Promise<Actuation> {
  return rows<Actuation>(await getTestDb().execute(sql`
    SELECT observed_state AS "observedState", failure_code AS "failureCode", current_command_id AS "commandId",
           generation, desired_state AS "desiredState"
    FROM pam_actuations WHERE id = ${f.actuationId}`))[0]!;
}

type Command = { id: string; type: string; status: string; result: { reason?: string } | null; deliverInMinutes: number | null };
async function commands(f: Fixture): Promise<Command[]> {
  return rows<Command>(await getTestDb().execute(sql`
    SELECT id, type, status, result,
           (extract(epoch FROM (deliver_by - now())) / 60)::float AS "deliverInMinutes"
    FROM device_commands WHERE device_id = ${f.deviceId} ORDER BY created_at, id`));
}

const jobId = (f: Fixture, generation = 2) => `pam-${f.actuationId}-${generation}`;
const queued = async (f: Fixture, generation = 2) => (await queue.getJob(jobId(f, generation))) !== undefined;
const work = (f: Fixture, generation = 2) => processPamActuationEvent({ actuationId: f.actuationId, generation });
const backdate = (f: Fixture, minutes: number) => getTestDb().execute(sql`
  UPDATE pam_actuations SET updated_at = now() - ${minutes} * interval '1 minute' WHERE id = ${f.actuationId}`);
const finishCommand = (id: string, status: string) => getTestDb().execute(sql`
  UPDATE device_commands SET status = ${status}, completed_at = now() WHERE id = ${id}`);

/**
 * Another elevation of the same device, in use for `minutes` more. The device
 * got its command `deliveredMinutesAgo`; null: it still waits in the queue.
 */
async function openElevation(
  f: Fixture, options: { minutes?: number; observed?: string; deliveredMinutesAgo?: number | null } = {},
): Promise<Fixture> {
  const deliveredMinutesAgo = options.deliveredMinutesAgo === undefined ? 24 * 60 : options.deliveredMinutesAgo;
  const observed = options.observed ?? (deliveredMinutesAgo === null ? 'dispatched' : 'verified_active');
  const [row] = rows<{ requestId: string; actuationId: string }>(await getTestDb().execute(sql`
    WITH r AS (
      INSERT INTO elevation_requests (org_id, site_id, partner_id, device_id, flow_type, subject_username,
        reason, target_executable_path, target_executable_hash, status, approved_at, expires_at)
      SELECT org_id, site_id, partner_id, device_id, flow_type, subject_username, reason, target_executable_path,
             target_executable_hash, 'approved', now(), now() + ${options.minutes ?? 600} * interval '1 minute'
      FROM elevation_requests WHERE id = ${f.requestId} RETURNING *
    ), a AS (
      SELECT gen_random_uuid() AS id
    ), c AS (
      INSERT INTO device_commands (device_id, type, target_role, payload, status, submitted_org_id, executed_at)
      SELECT r.device_id, 'pam_apply_v2', 'agent', jsonb_build_object('actuationId', a.id),
             ${deliveredMinutesAgo === null ? 'pending' : 'completed'}, r.org_id,
             now() AT TIME ZONE 'UTC' - ${deliveredMinutesAgo}::int * interval '1 minute'
      FROM r, a RETURNING id
    ), i AS (
      INSERT INTO pam_actuations (id, org_id, device_id, elevation_request_id, request_revision, generation, desired_state,
        observed_state, target_executable_path, target_executable_hash, subject_username, expires_at, current_command_id)
      SELECT a.id, r.org_id, r.device_id, r.id, 1, 1, 'active', ${observed}, r.target_executable_path,
             r.target_executable_hash, r.subject_username, r.expires_at, c.id
      FROM r, a, c RETURNING id, elevation_request_id
    )
    SELECT id AS "actuationId", elevation_request_id AS "requestId" FROM i`));
  return { ...f, ...row! };
}
/** Long enough ago for the device to have ended it. */
const endWindow = (f: Fixture, minutesAgo = 10) => getTestDb().execute(sql`
  UPDATE pam_actuations SET expires_at = now() - ${minutesAgo} * interval '1 minute' WHERE id = ${f.actuationId}`);
const asRevoked = (f: Fixture) => getTestDb().execute(sql`
  UPDATE elevation_requests SET status = 'revoked', revoked_at = now(), expired_at = NULL WHERE id = ${f.requestId}`);
const request = async (f: Fixture) => rows<{ status: string; revokedReason: string | null }>(await getTestDb().execute(sql`
  SELECT status, revoked_reason AS "revokedReason" FROM elevation_requests WHERE id = ${f.requestId}`))[0]!;
/** In the device's organization context, as the heartbeat route claims. */
const heartbeat = (f: Fixture) => withDbAccessContext(
  { scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [], userId: null, currentPartnerId: null },
  () => claimPendingCommandsForDevice(
    { deviceId: f.deviceId, agentId: f.agentId, installIncarnation: 1 }, 10, 'agent', undefined, { pamLifetimeProtocolVersion: 2 },
  ),
);
/** The device confirmed the end. */
const cleaned = (f: Fixture) => getTestDb().execute(sql`
  UPDATE pam_actuations SET observed_state = 'cleaned', cleaned_at = now() WHERE id = ${f.actuationId}`);
/** What the agent says when its own program is gone and another elevation's still runs. */
const ANOTHER_RUNS = 'privileged_token_verification_failed';
/** One attempt, `minutesAgo`: written, delivered, and answered with this code. `null`: it ran out without an answer. */
async function attempt(f: Fixture, minutesAgo: number, code: string | null): Promise<void> {
  await work(f);
  const commandId = (await actuation(f)).commandId!;
  if (code !== null) await answer(f, code);
  await finishCommand(commandId, code === null ? 'failed' : 'completed');
  await getTestDb().execute(sql`
    UPDATE device_commands SET created_at = created_at - ${minutesAgo} * interval '1 minute',
      executed_at = now() AT TIME ZONE 'UTC' - ${minutesAgo} * interval '1 minute' WHERE id = ${commandId}`);
  await backdate(f, minutesAgo);
}
/** The device's answer to the command it has now. */
const answer = async (f: Fixture, code: string) => {
  const { commandId, generation } = await actuation(f);
  await expect(withSystemDbAccessContext(() => recordPamActuationResult({
    agentId: f.agentId, deviceId: f.deviceId, commandId: commandId!,
    result: {
      protocolVersion: 2, observationId: randomUUID(), actuationId: f.actuationId, generation, state: 'failed',
      observedAt: new Date().toISOString(), failureCode: code, evidence: { bootId: 'boot' },
    },
  }))).resolves.toBe('applied');
};
/** A cleanup from `minutes` ago whose first attempt got no answer. */
async function unanswered(minutes: number, options: Parameters<typeof fixture>[0] = {}): Promise<Fixture> {
  const f = await fixture({ ageMinutes: minutes, ...options });
  await attempt(f, minutes, null);
  return f;
}
/** A cleanup from `minutes` ago whose first attempt the device answered with "another one runs". */
async function answeredAnotherRuns(minutes: number, options: Parameters<typeof fixture>[0] = {}): Promise<Fixture> {
  const f = await fixture({ ageMinutes: minutes, ...options });
  await attempt(f, minutes, ANOTHER_RUNS);
  return f;
}
const age = (f: Fixture, minutes: number) => getTestDb().execute(sql`
  UPDATE pam_actuations SET cleanup_requested_at = now() - ${minutes} * interval '1 minute' WHERE id = ${f.actuationId}`);

/** Ends an elevation that was never sent: by a person, or because its time is over. */
async function endUnsent(f: Fixture, cause: 'revoked' | 'expired'): Promise<void> {
  if (cause === 'expired') {
    await getTestDb().execute(sql`UPDATE elevation_requests SET expires_at = now() - interval '1 second' WHERE id = ${f.requestId}`);
    await runElevationEndTick();
    expect((await request(f)).status).toBe('expired');
  } else {
    await withSystemDbAccessContext(() => db.transaction((tx) => requestPamCleanup(tx, { elevationRequestId: f.requestId, cause })));
    await asRevoked(f);
  }
}
const evidence = async (f: Fixture) => rows<{ e: Record<string, unknown> }>(await getTestDb().execute(sql`
  SELECT latest_evidence AS e FROM pam_actuations WHERE id = ${f.actuationId}`))[0]!.e;
/** The device proves that nothing of the elevation is left. */
async function confirm(f: Fixture): Promise<void> {
  const { commandId, generation } = await actuation(f);
  await expect(withSystemDbAccessContext(() => recordPamActuationResult({
    agentId: f.agentId, deviceId: f.deviceId, commandId: commandId!,
    result: {
      protocolVersion: 2, observationId: randomUUID(), actuationId: f.actuationId, generation, state: 'cleaned',
      observedAt: new Date().toISOString(),
      evidence: { bootId: 'boot', jobMemberCount: 0, accountEnabled: false, accountInAdministrators: false, privilegedTokenPresent: false },
    },
  }))).resolves.toBe('applied');
}

describe('an open cleanup is retried until the device confirms it', () => {
  it('queues a cleanup whose job is gone, and two deliveries of that job write one command', async () => {
    const f = await fixture();
    await expect(sweepOpenPamActuations()).resolves.toMatchObject({ queued: 1 });
    expect(await queued(f)).toBe(true);

    expect(await Promise.all([work(f), work(f)])).toEqual(expect.arrayContaining(['dispatched', 'duplicate']));
    const [cleanup, ...more] = await commands(f);
    expect(more).toEqual([]);
    expect(cleanup).toMatchObject({ type: 'pam_cleanup_v2', status: 'pending' });
    // Waits a week for a device that is away, not the 30-minute default.
    expect(cleanup!.deliverInMinutes).toBeGreaterThan(6 * 24 * 60);
    expect(await actuation(f)).toMatchObject({ observedState: 'dispatched', commandId: cleanup!.id });
  });

  it('writes one command when two workers wait for the same row', async () => {
    const f = await fixture();
    let free!: () => void;
    const held = new Promise<void>((resolve) => { free = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM pam_actuations WHERE id = ${f.actuationId} FOR UPDATE`);
      locked();
      await held;
    });
    await isLocked;
    const both = Promise.all([work(f), work(f)]);
    await expect.poll(async () => rows<{ n: number }>(await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query LIKE '%FROM pam_actuations a%'`))[0]!.n, { timeout: 5_000 }).toBe(2);
    free();
    await holder;
    expect((await both).sort()).toEqual(['dispatched', 'duplicate']);
    expect(await commands(f)).toHaveLength(1);
  });

  it('ends at once for a platform that has no elevation', async () => {
    const f = await fixture();
    await getTestDb().execute(sql`UPDATE devices SET os_type = 'macos' WHERE id = ${f.deviceId}`);
    await expect(work(f)).resolves.toBe('unsupported');
    expect(await commands(f)).toEqual([]);
    expect(await actuation(f)).toMatchObject({ observedState: 'failed', failureCode: 'unsupported_platform' });
    await backdate(f, 600);
    await expect(sweepOpenPamActuations()).resolves.toMatchObject({ queued: 0 });
  });

  it('replaces a kept failed job under the same id', async () => {
    const f = await fixture();
    await queue.add('pam.desired_state_changed', { actuationId: f.actuationId, generation: 2 }, { jobId: jobId(f) });
    const token = randomUUID();
    const { Worker } = await import('bullmq');
    const puller = new Worker('pam-actuation', null, { connection: getBullMQConnection() });
    const job = await puller.getNextJob(token);
    await job!.moveToFailed(new Error('database went away'), token, false);
    await puller.close();
    expect(await (await queue.getJob(jobId(f)))!.getState()).toBe('failed');

    await sweepOpenPamActuations();
    expect(await (await queue.getJob(jobId(f)))!.getState()).toBe('waiting');
  });

  it('leaves a fresh cleanup to the outbox', async () => {
    const f = await fixture({ ageMinutes: 0 });
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(false);
  });

  it('sends a new command once the earlier one ran out, and only one', async () => {
    const f = await fixture();
    await work(f);
    const [first] = await commands(f);
    await backdate(f, 60);

    // Still on its way: nothing to do.
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(false);
    await expect(work(f)).resolves.toBe('duplicate');

    await finishCommand(first!.id, 'failed');
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(true);
    await expect(work(f)).resolves.toBe('dispatched');
    await expect(work(f)).resolves.toBe('duplicate');
    const all = await commands(f);
    expect(all.map((c) => c.status)).toEqual(['failed', 'pending']);
    expect((await actuation(f)).commandId).toBe(all[1]!.id);
  });

  it('tries again after the device could not finish, keeps the reason visible, and stops at "cleaned"', async () => {
    const f = await fixture();
    await work(f);
    const [first] = await commands(f);
    const answer = (commandId: string, state: 'failed' | 'cleaned') => withSystemDbAccessContext(() => recordPamActuationResult({
      agentId: f.agentId, deviceId: f.deviceId, commandId,
      result: {
        protocolVersion: 2, observationId: randomUUID(), actuationId: f.actuationId, generation: 2, state,
        observedAt: new Date().toISOString(),
        ...(state === 'failed' ? { failureCode: 'job_cleanup_failed' } : {}),
        evidence: state === 'cleaned'
          ? { bootId: 'boot', jobMemberCount: 0, accountEnabled: false, accountInAdministrators: false, privilegedTokenPresent: false }
          : { bootId: 'boot' },
      },
    }));
    await expect(answer(first!.id, 'failed')).resolves.toBe('applied');
    await finishCommand(first!.id, 'completed');

    // Not at once: the wait grows with the age of the cleanup.
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(false);
    await backdate(f, 2);
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(true);
    await expect(work(f)).resolves.toBe('dispatched');
    expect(await actuation(f)).toMatchObject({ observedState: 'dispatched', failureCode: 'job_cleanup_failed' });

    const second = (await commands(f))[1]!;
    await expect(answer(second.id, 'cleaned')).resolves.toBe('applied');
    await finishCommand(second.id, 'completed');
    await backdate(f, 600);
    await queue.obliterate({ force: true });
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(false);
    await expect(work(f)).resolves.toBe('duplicate');
    expect(await commands(f)).toHaveLength(2);
  });

  it('waits longer between attempts the older the cleanup is, at most six hours', async () => {
    const day = 24 * 60;
    const young = await fixture({ observed: 'failed', ageMinutes: 80, updatedMinutesAgo: 5 });
    const youngDue = await fixture({ observed: 'failed', ageMinutes: 80, updatedMinutesAgo: 11 });
    const old = await fixture({ observed: 'failed', ageMinutes: 30 * day, updatedMinutesAgo: 5 * 60 });
    const oldDue = await fixture({ observed: 'failed', ageMinutes: 30 * day, updatedMinutesAgo: 6 * 60 + 1 });
    await sweepOpenPamActuations();
    expect(await Promise.all([young, youngDue, old, oldDue].map((f) => queued(f)))).toEqual([false, true, false, true]);
  });

  it('keeps a cleanup for a device whose agent reports its elevation check as unavailable', async () => {
    const f = await fixture({ protocol: 0 });
    await expect(work(f)).resolves.toBe('dispatched');
    expect(await actuation(f)).toMatchObject({ observedState: 'dispatched', failureCode: null });
    expect(await commands(f)).toMatchObject([{ type: 'pam_cleanup_v2', status: 'pending' }]);
  });

  it('takes up an old cleanup that has failed', async () => {
    const f = await fixture({ observed: 'failed', failureCode: 'pam_protocol_v2_unsupported', ageMinutes: 90 * 24 * 60 });
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(true);
    await expect(work(f)).resolves.toBe('dispatched');
  });

  it.each(['cleanup', 'active'] as const)('writes nothing for a device that was installed again meanwhile (%s)', async (state) => {
    const f = await fixture({ state, ageMinutes: 5 });
    await getTestDb().execute(sql`
      UPDATE devices SET install_incarnation = 2, incarnation_started_at = now() - interval '1 minute' WHERE id = ${f.deviceId}`);
    await expect(work(f, state === 'cleanup' ? 2 : 1)).resolves.toBe('blocked');
    expect(await commands(f)).toEqual([]);
    expect(await actuation(f)).toMatchObject({ observedState: 'failed', failureCode: 'superseded_by_reinstall' });
  });

  it('leaves out what no attempt can change', async () => {
    const removed = await fixture();
    await getTestDb().execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${removed.deviceId}`);
    const reinstalled = await fixture({ observed: 'failed', failureCode: 'superseded_by_reinstall', generation: 3 });
    const earlierInstall = await fixture({ observed: 'failed', failureCode: 'job_cleanup_failed', ageMinutes: 600 });
    await getTestDb().execute(sql`
      UPDATE devices SET install_incarnation = 2, incarnation_started_at = now() - interval '5 minutes'
      WHERE id = ${earlierInstall.deviceId}`);
    const noElevation = await fixture({ observed: 'failed', failureCode: 'unsupported_platform' });
    // Refused at the decision: nothing was ever granted, so a day of trying is enough.
    const denied = await fixture({ generation: 1, ageMinutes: 25 * 60 });

    await expect(sweepOpenPamActuations()).resolves.toMatchObject({ queued: 0 });
    for (const [f, generation] of [[removed, 2], [reinstalled, 3], [earlierInstall, 2], [noElevation, 2], [denied, 1]] as const) {
      expect(await queued(f, generation)).toBe(false);
    }
  });
});

describe('a cleanup and another elevation of the same device', () => {
  it('a repeat waits until the other one ends, when the device said that this one is over', async () => {
    const f = await answeredAnotherRuns(600);
    const other = await openElevation(f);
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(false);
    await endWindow(other);
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(true);
  });

  it('so does an old one that was closed without a command', async () => {
    const f = await fixture({ observed: 'failed', failureCode: 'pam_protocol_v2_unsupported', ageMinutes: 25 * 60 });
    await openElevation(f);
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(false);
  });

  it('a first attempt does not wait, unless it is from more than a day ago', async () => {
    const fresh = await fixture({ ageMinutes: 5 });
    const old = await fixture({ ageMinutes: 25 * 60 });
    await openElevation(fresh);
    await openElevation(old);
    await sweepOpenPamActuations();
    expect(await queued(fresh)).toBe(true);
    expect(await queued(old)).toBe(false);
  });

  it('one that was never sent, or whose command ran out, is not in the way', async () => {
    const f = await answeredAnotherRuns(600);
    await openElevation(f, { observed: 'failed' });
    const ranOut = await openElevation(f, { observed: 'dispatched' });
    await finishCommand((await actuation(ranOut)).commandId!, 'failed');
    await openElevation(f, { deliveredMinutesAgo: null });
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(true);
  });

  it.each([
    { name: 'answered', first: () => answeredAnotherRuns(600) },
    { name: 'without an answer', first: () => unanswered(20) },
  ])('is held again when it would go out (first attempt $name)', async ({ first }) => {
    const f = await first();
    await work(f);
    const repeat = (await commands(f)).find((c) => c.status === 'pending')!;
    const other = await openElevation(f);
    await expect(claimPendingCommandForDelivery(repeat.id)).resolves.toMatchObject({ status: 'held', reason: 'held_other_elevation_open' });
    expect(await heartbeat(f)).toEqual([]);
    await endWindow(other);
    expect((await heartbeat(f)).map((c) => c.id)).toEqual([repeat.id]);
  });

  it('goes out at once as a first attempt', async () => {
    const f = await fixture({ ageMinutes: 5 });
    await work(f);
    await openElevation(f);
    expect(await heartbeat(f)).toHaveLength(1);
  });

  it('after a revoke waits 30 minutes, then ends the other one and says so there', async () => {
    const f = await answeredAnotherRuns(29);
    await asRevoked(f);
    const other = await openElevation(f);
    await runElevationEndTick();
    expect(await queued(f)).toBe(false);
    expect((await request(other)).status).toBe('approved');

    await age(f, 31);
    await runElevationEndTick();
    expect(await request(other)).toEqual({ status: 'revoked', revokedReason: PAM_ENDED_WITH_ANOTHER_REASON });
    expect(await actuation(other)).toMatchObject({ desiredState: 'cleanup', observedState: 'cleanup_pending', generation: 2 });
    const audit = rows<{ event_type: string; actor: string; details: unknown }>(await getTestDb().execute(sql`
      SELECT event_type, actor, details FROM elevation_audit WHERE elevation_request_id = ${other.requestId}`));
    expect(audit).toEqual([{ event_type: 'revoked', actor: 'system', details: { cause: 'shared_account_cleanup', prior_status: 'active' } }]);
    // The other one's process runs until the device has ended it, so the repeat still waits for that. Once.
    await runElevationEndTick();
    expect(await queued(f)).toBe(false);
    expect(await actuation(other)).toMatchObject({ generation: 2 });
    await cleaned(other);
    await runElevationEndTick();
    expect(await queued(f)).toBe(true);
  });

  it('waits only a few minutes for another one that is ending', async () => {
    const f = await unanswered(600);
    const other = await openElevation(f);
    await endWindow(other, 1);
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(false);
    await getTestDb().execute(sql`
      UPDATE pam_actuations SET desired_state = 'cleanup', observed_state = 'dispatched', generation = 2,
        cleanup_requested_at = now() - interval '4 minutes' WHERE id = ${other.actuationId}`);
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(false);
    // The device may be away: not for ever.
    await getTestDb().execute(sql`
      UPDATE pam_actuations SET cleanup_requested_at = now() - interval '6 minutes' WHERE id = ${other.actuationId}`);
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(true);
  });

  it('a revoke whose first attempt still waits for the device ends nothing', async () => {
    const f = await fixture({ ageMinutes: 45 });
    await asRevoked(f);
    await work(f);
    const other = await openElevation(f);
    await runElevationEndTick();
    expect((await request(other)).status).toBe('approved');
    // The same while the device has it and has not answered.
    await finishCommand((await commands(f))[0]!.id, 'sent');
    await runElevationEndTick();
    expect((await request(other)).status).toBe('approved');
  });

  it.each([
    { name: 'one that ended by its time and was answered', minutes: 60, revoked: false },
    { name: 'a revoke from more than a day ago', minutes: 25 * 60, revoked: true },
  ])('never ends the other one for $name', async ({ minutes, revoked }) => {
    const f = await answeredAnotherRuns(minutes);
    if (revoked) await asRevoked(f);
    const other = await openElevation(f);
    await runElevationEndTick();
    expect((await request(other)).status).toBe('approved');
    expect(await queued(f)).toBe(false);
  });

  it('a waiting repeat goes out once the wait after a revoke is over', async () => {
    const f = await unanswered(31);
    await asRevoked(f);
    await work(f);
    await openElevation(f);
    expect(await heartbeat(f)).toHaveLength(1);
  });

  it('a lost first attempt ends nothing while the device is away', async () => {
    const f = await unanswered(45);
    await asRevoked(f);
    // The repeat waits in the queue of a device that is away.
    await work(f);
    const inUse = await openElevation(f);
    const notDelivered = await openElevation(f, { deliveredMinutesAgo: null });
    await runElevationEndTick();
    expect((await request(inUse)).status).toBe('approved');
    expect((await request(notDelivered)).status).toBe('approved');
  });

  it('an answer from before the other one was delivered does not end that one', async () => {
    const f = await answeredAnotherRuns(45);
    await asRevoked(f);
    const later = await openElevation(f, { deliveredMinutesAgo: 5 });
    const notDelivered = await openElevation(f, { deliveredMinutesAgo: null });
    await runElevationEndTick();
    expect((await request(later)).status).toBe('approved');
    expect((await request(notDelivered)).status).toBe('approved');
    // It may be in the way or not: the device is asked again.
    expect(await queued(f)).toBe(true);
  });

  describe.each([
    { ended: 'a revoke', revoked: true },
    { ended: 'its own end', revoked: false },
  ])('without an answer after $ended', ({ revoked }) => {
    it('waits 30 minutes, is delivered, and only its answer ends the other one', async () => {
      const f = await unanswered(29);
      if (revoked) await asRevoked(f);
      const other = await openElevation(f);
      await runElevationEndTick();
      expect(await queued(f)).toBe(false);

      await age(f, 31);
      await runElevationEndTick();
      expect(await queued(f)).toBe(true);
      expect((await request(other)).status).toBe('approved');
      await work(f);
      expect((await heartbeat(f)).map((c) => c.type)).toEqual(['pam_cleanup_v2']);
      await runElevationEndTick();
      expect((await request(other)).status).toBe('approved');

      const { commandId } = await actuation(f);
      await answer(f, ANOTHER_RUNS);
      await finishCommand(commandId!, 'completed');
      await runElevationEndTick();
      expect(await request(other)).toEqual({ status: 'revoked', revokedReason: PAM_ENDED_WITH_ANOTHER_REASON });

      // Once the device has ended that one, nothing is in the way any more: at once, not after the usual wait.
      await queue.obliterate({ force: true });
      await runElevationEndTick();
      expect(await queued(f)).toBe(false);
      await cleaned(other);
      await runElevationEndTick();
      expect(await queued(f)).toBe(true);
    });
  });

  it('waits 30 minutes at most too when the device answered with another error', async () => {
    const f = await fixture({ ageMinutes: 31 });
    await attempt(f, 31, 'job_cleanup_failed');
    const other = await openElevation(f);
    await runElevationEndTick();
    expect(await queued(f)).toBe(true);
    expect((await request(other)).status).toBe('approved');
  });

  it('a first attempt answered late, after its own end, still waits for the other one', async () => {
    const f = await fixture({ ageMinutes: 120 });
    // Written in time, delivered when the device came back.
    await attempt(f, 120, ANOTHER_RUNS);
    await backdate(f, 60);
    const other = await openElevation(f);
    await runElevationEndTick();
    expect(await queued(f)).toBe(false);
    expect((await request(other)).status).toBe('approved');
  });

  it('one that ended by its time ends another one once at most: after that it is known to be over', async () => {
    const f = await fixture({ ageMinutes: 60 });
    await attempt(f, 60, null);
    await work(f);
    // The repeat from after the wait, answered, and what was in the way has ended.
    await answer(f, ANOTHER_RUNS);
    await finishCommand((await actuation(f)).commandId!, 'completed');
    await cleaned(await openElevation(f));
    await work(f);
    const next = await openElevation(f, { deliveredMinutesAgo: 1 });
    await expect(claimPendingCommandForDelivery((await actuation(f)).commandId!)).resolves.toMatchObject({ status: 'held' });
    await runElevationEndTick();
    expect((await request(next)).status).toBe('approved');
  });

  it('a repeat does not wait for an elevation the device does not have yet, and goes first', async () => {
    const f = await unanswered(5);
    const next = await openElevation(f, { deliveredMinutesAgo: null });
    await sweepOpenPamActuations();
    expect(await queued(f)).toBe(true);
    await work(f);
    const apply = (await actuation(next)).commandId!;
    await expect(claimPendingCommandForDelivery(apply)).resolves.toMatchObject({ status: 'held', reason: 'held_cleanup_first' });
    expect((await heartbeat(f)).map((c) => c.type)).toEqual(['pam_cleanup_v2']);
    // On its way: the device may be working on it.
    expect(await heartbeat(f)).toEqual([]);

    await cleaned(f);
    await finishCommand((await actuation(f)).commandId!, 'completed');
    expect((await heartbeat(f)).map((c) => c.id)).toEqual([apply]);
  });

  it('a cleanup nobody answers holds a new elevation for three minutes at most', async () => {
    const f = await fixture({ ageMinutes: 5 });
    await work(f);
    const next = await openElevation(f, { deliveredMinutesAgo: null });
    expect((await heartbeat(f)).map((c) => c.type)).toEqual(['pam_cleanup_v2']);
    expect(await heartbeat(f)).toEqual([]);
    await getTestDb().execute(sql`
      UPDATE device_commands SET executed_at = now() AT TIME ZONE 'UTC' - interval '4 minutes' WHERE id = ${(await actuation(f)).commandId}`);
    expect((await heartbeat(f)).map((c) => c.id)).toEqual([(await actuation(next)).commandId]);
  });

  it('a cleanup that itself waits for one in use holds no new elevation', async () => {
    const f = await answeredAnotherRuns(600);
    await work(f);
    await openElevation(f);
    const next = await openElevation(f, { deliveredMinutesAgo: null });
    expect((await heartbeat(f)).map((c) => c.id)).toEqual([(await actuation(next)).commandId]);
  });
});

describe('what the API says about an end that is not confirmed', () => {
  it('matches what the pass does', async () => {
    const client = await createIntegrationTestClient(new Hono().route('/pam', pamRoutes), { scope: 'organization' });
    const owner = { orgId: client.env.organization.id, partnerId: client.env.partner.id };
    const at = (options: Parameters<typeof fixture>[0] = {}) => fixture({ ageMinutes: 600, observed: 'failed', failureCode: 'job_cleanup_failed', ...options, owner });
    const change = (f: Fixture, set: ReturnType<typeof sql>) => getTestDb().execute(sql`UPDATE devices SET ${set} WHERE id = ${f.deviceId}`);

    const trying = await at();
    const waiting = await answeredAnotherRuns(600, { owner });
    await openElevation(waiting);
    const notAnswered = await unanswered(600, { owner });
    await openElevation(notAnswered);
    const removed = await at();
    await change(removed, sql`status = 'decommissioned'`);
    const beforeReinstall = await at();
    await change(beforeReinstall, sql`install_incarnation = 2, incarnation_started_at = now() - interval '5 minutes'`);
    const superseded = await at({ failureCode: 'superseded_by_reinstall' });
    const noElevation = await at({ failureCode: 'unsupported_platform' });
    const mac = await at();
    await change(mac, sql`os_type = 'macos'`);
    const done = await at({ observed: 'cleaned', failureCode: null });
    const refused = await at({ generation: 1, ageMinutes: 60 });
    // As a reinstall leaves an elevation that was never sent.
    const unsent = await at({ failureCode: 'not_dispatched_in_time' });
    await change(unsent, sql`install_incarnation = 2, incarnation_started_at = now() - interval '5 minutes'`);

    const res = await client.get('/pam/elevation-requests?limit=100');
    expect(res.status).toBe(200);
    const { requests } = await res.json() as { requests: Array<{ id: string; cleanupState: string | null; endedWithAnother: boolean }> };
    const stateOf = (f: Fixture) => requests.find((r) => r.id === f.requestId)!.cleanupState;
    expect({
      trying: stateOf(trying), waiting: stateOf(waiting), notAnswered: stateOf(notAnswered), removed: stateOf(removed), beforeReinstall: stateOf(beforeReinstall),
      superseded: stateOf(superseded), noElevation: stateOf(noElevation), mac: stateOf(mac), done: stateOf(done), refused: stateOf(refused), unsent: stateOf(unsent),
    }).toEqual({
      trying: 'trying', waiting: 'waiting', notAnswered: 'trying', removed: 'stopped', beforeReinstall: 'stopped', superseded: 'stopped',
      noElevation: null, mac: null, done: null, refused: null, unsent: null,
    });

    await sweepOpenPamActuations();
    for (const f of [trying, waiting, notAnswered, removed, beforeReinstall, superseded, noElevation, mac, done, unsent]) {
      expect(await queued(f), String(stateOf(f))).toBe(stateOf(f) === 'trying');
    }
  });

  it('says when an elevation was ended for another one', async () => {
    const client = await createIntegrationTestClient(new Hono().route('/pam', pamRoutes), { scope: 'organization' });
    const f = await fixture({ owner: { orgId: client.env.organization.id, partnerId: client.env.partner.id } });
    await asRevoked(f);
    const read = async () => {
      const body = await (await client.get('/pam/elevation-requests')).json() as { requests: Array<{ id: string; endedWithAnother: boolean }> };
      return body.requests.find((r) => r.id === f.requestId)!.endedWithAnother;
    };
    expect(await read()).toBe(false);
    await getTestDb().execute(sql`UPDATE elevation_requests SET revoked_reason = ${PAM_ENDED_WITH_ANOTHER_REASON} WHERE id = ${f.requestId}`);
    expect(await read()).toBe(true);
  });
});

describe('an approved elevation whose job is gone', () => {
  it('is queued again in its first ten minutes', async () => {
    const f = await fixture({ state: 'active', ageMinutes: 3 });
    await sweepOpenPamActuations();
    expect(await queued(f, 1)).toBe(true);
    await expect(work(f, 1)).resolves.toBe('dispatched');
  });

  it('is closed after that, visibly, and a late job starts nothing', async () => {
    const f = await fixture({ state: 'active', ageMinutes: 11 });
    await expect(sweepOpenPamActuations()).resolves.toMatchObject({ queued: 0, closed: 1 });
    // The new generation makes the job of the first one stale for every version of the worker.
    expect(await actuation(f)).toMatchObject({
      desiredState: 'active', observedState: 'failed', failureCode: 'not_dispatched_in_time', generation: 2, commandId: null,
    });
    await expect(work(f, 1)).resolves.toBe('stale');
    await expect(work(f, 2)).resolves.toBe('blocked');
    await expect(sweepOpenPamActuations()).resolves.toMatchObject({ closed: 0 });
    expect(await commands(f)).toEqual([]);
  });

  it.each([
    ['revoked', 'before the pass closed it', 3], ['expired', 'before the pass closed it', 3],
    ['revoked', 'after the pass closed it', 11], ['expired', 'after the pass closed it', 11],
  ] as const)('is closed by the device when it is %s %s, and the elevation check can be reset then', async (cause, _when, ageMinutes) => {
    const client = await createIntegrationTestClient(new Hono().route('/devices', pamReconciliationRoutes), { scope: 'organization', sessionWithSecondFactor: true });
    const f = await fixture({ state: 'active', ageMinutes, owner: { orgId: client.env.organization.id, partnerId: client.env.partner.id } });
    await getTestDb().execute(sql`UPDATE devices SET pam_reconciliation_reset_protocol_version = 1 WHERE id = ${f.deviceId}`);
    if (ageMinutes > 10) await sweepOpenPamActuations();
    const { generation } = await actuation(f);
    await endUnsent(f, cause);
    expect(await actuation(f)).toMatchObject({
      desiredState: 'cleanup', observedState: 'cleanup_pending', failureCode: null, generation: generation + 1, commandId: null,
    });
    // The record keeps that it never ran, whatever the device answers.
    expect(await evidence(f)).toMatchObject({ cleanupCause: cause, applyFailureCode: 'not_dispatched_in_time' });

    // The job of the elevation itself is left over, and does nothing.
    await expect(work(f, 1)).resolves.toBe('stale');
    await expect(work(f, generation + 1)).resolves.toBe('dispatched');
    expect((await heartbeat(f)).map((c) => c.type)).toEqual(['pam_cleanup_v2']);
    await confirm(f);
    expect(await actuation(f)).toMatchObject({ desiredState: 'cleanup', observedState: 'cleaned' });
    expect(await evidence(f)).toMatchObject({ applyFailureCode: 'not_dispatched_in_time' });
    expect(rows(await getTestDb().execute(sql`SELECT pam_actuation_is_closed(a) AS closed FROM pam_actuations a WHERE a.id = ${f.actuationId}`)))
      .toEqual([{ closed: true }]);
    const reset = await client.post(`/devices/${f.deviceId}/pam-reconciliation/reset`, { reason: 'after a broken check' });
    expect(reset.status, await reset.text()).toBe(202);
  });

  it('keeps the reason that it was not sent for', async () => {
    const f = await fixture({ state: 'active', observed: 'failed', failureCode: 'pam_protocol_v2_unsupported', ageMinutes: 3 });
    await endUnsent(f, 'revoked');
    expect(await evidence(f)).toMatchObject({ applyFailureCode: 'pam_protocol_v2_unsupported' });
  });

  it('that was sent is ended on the device', async () => {
    const f = await fixture({ state: 'active', ageMinutes: 3 });
    await expect(work(f, 1)).resolves.toBe('dispatched');
    await withSystemDbAccessContext(() => db.transaction((tx) => requestPamCleanup(tx, { elevationRequestId: f.requestId, cause: 'revoked' })));
    expect(await actuation(f)).toMatchObject({ desiredState: 'cleanup', observedState: 'cleanup_pending', generation: 2 });
    await expect(work(f, 2)).resolves.toBe('dispatched');
    expect((await commands(f)).map((c) => c.type)).toContain('pam_cleanup_v2');
  });

  it('is not started by a job that runs after the ten minutes and before the next pass', async () => {
    const f = await fixture({ state: 'active', ageMinutes: 11 });
    await expect(work(f, 1)).resolves.toBe('blocked');
    expect(await actuation(f)).toMatchObject({
      desiredState: 'active', observedState: 'failed', failureCode: 'not_dispatched_in_time', generation: 2, commandId: null,
    });
    expect(await commands(f)).toEqual([]);
  });

  it('that failed for another reason keeps that reason when a job runs late', async () => {
    const f = await fixture({ state: 'active', observed: 'failed', failureCode: 'pam_protocol_v2_unsupported', ageMinutes: 11 });
    await expect(work(f, 1)).resolves.toBe('blocked');
    expect(await actuation(f)).toMatchObject({ failureCode: 'pam_protocol_v2_unsupported' });
    expect(await commands(f)).toEqual([]);
  });

  it('has no such limit for a cleanup', async () => {
    const f = await fixture({ ageMinutes: 600 });
    await expect(work(f)).resolves.toBe('dispatched');
  });
});

describe('the end of an elevation that was never sent, beside another one', () => {
  /** Ended now, with its command waiting for the device. */
  async function endedUnsent(options: Parameters<typeof fixture>[0] = {}): Promise<Fixture> {
    const f = await fixture({ state: 'active', ageMinutes: 3, ...options });
    await endUnsent(f, 'revoked');
    return f;
  }

  it('waits for the one in use, for as long as that takes, and goes out after it', async () => {
    const f = await endedUnsent();
    const other = await openElevation(f);
    await work(f);
    for (const minutes of [0, 31, 25 * 60]) {
      await age(f, minutes);
      await runElevationEndTick();
      expect(await heartbeat(f), `${minutes} minutes`).toEqual([]);
      expect(await request(other)).toEqual({ status: 'approved', revokedReason: null });
      expect(await actuation(other)).toMatchObject({ desiredState: 'active', observedState: 'verified_active', generation: 1 });
    }
    await endWindow(other);
    expect((await heartbeat(f)).map((c) => c.type)).toEqual(['pam_cleanup_v2']);
  });

  it.each([
    { name: 'still waited for the device', cause: 'revoked', before: async () => {} },
    { name: 'ran out before the device was back', cause: 'revoked', before: (id: string) => finishCommand(id, 'failed') },
    { name: 'was cancelled at delivery', cause: 'expired', before: (id: string) => finishCommand(id, 'cancelled') },
  ] as const)('counts as never sent when its command $name', async ({ cause, before }) => {
    const f = await fixture({ state: 'active', ageMinutes: 3 });
    await expect(work(f, 1)).resolves.toBe('dispatched');
    const apply = (await actuation(f)).commandId!;
    await before(apply);
    await endUnsent(f, cause);
    expect((await commands(f)).find((c) => c.id === apply)!.status).not.toBe('pending');
    expect(await evidence(f)).toMatchObject({ cleanupCause: cause, applyFailureCode: 'not_dispatched_in_time' });

    const other = await openElevation(f);
    await work(f);
    for (const minutes of [0, 31]) {
      await age(f, minutes);
      await runElevationEndTick();
      expect(await heartbeat(f), `${minutes} minutes`).toEqual([]);
      expect((await request(other)).status, `${minutes} minutes`).toBe('approved');
    }
    await endWindow(other);
    expect((await heartbeat(f)).map((c) => c.type)).toEqual(['pam_cleanup_v2']);
  });

  it.each(['sent', 'completed', 'failed'])('does not count as never sent when the device got its command (%s)', async (status) => {
    const f = await fixture({ state: 'active', ageMinutes: 3 });
    await work(f, 1);
    const apply = (await actuation(f)).commandId!;
    await expect(claimPendingCommandForDelivery(apply)).resolves.toMatchObject({ status: 'claimed' });
    if (status !== 'sent') await finishCommand(apply, status);
    await endUnsent(f, 'revoked');
    expect(await evidence(f)).not.toHaveProperty('applyFailureCode');
  });

  it('ends no other one either when the device answers that a program still runs', async () => {
    const f = await endedUnsent();
    await work(f);
    expect(await heartbeat(f)).toHaveLength(1);
    const { commandId } = await actuation(f);
    const other = await openElevation(f);
    await answer(f, ANOTHER_RUNS);
    await finishCommand(commandId!, 'completed');
    for (const minutes of [5, 31, 25 * 60]) {
      await age(f, minutes);
      await runElevationEndTick();
      expect((await request(other)).status, `${minutes} minutes`).toBe('approved');
      expect(await queued(f)).toBe(false);
    }
    await cleaned(other);
    await runElevationEndTick();
    expect(await queued(f)).toBe(true);
  });

  it('lets one that is on its way to the device go first', async () => {
    const f = await endedUnsent();
    await work(f);
    const next = await openElevation(f, { deliveredMinutesAgo: null });
    expect((await heartbeat(f)).map((c) => c.id)).toEqual([(await actuation(next)).commandId]);
  });

  it('does not wait for another one that was never sent either', async () => {
    const f = await endedUnsent();
    const [second] = rows<{ requestId: string; actuationId: string }>(await getTestDb().execute(sql`
      WITH r AS (
        INSERT INTO elevation_requests (org_id, site_id, partner_id, device_id, flow_type, subject_username, reason,
          target_executable_path, target_executable_hash, status, approved_at, expires_at)
        SELECT org_id, site_id, partner_id, device_id, flow_type, subject_username, reason, target_executable_path,
               target_executable_hash, 'approved', now(), expires_at FROM elevation_requests WHERE id = ${f.requestId} RETURNING *
      )
      INSERT INTO pam_actuations (org_id, device_id, elevation_request_id, request_revision, generation, desired_state,
        observed_state, target_executable_path, target_executable_hash, subject_username, expires_at)
      SELECT org_id, device_id, id, 1, 1, 'active', 'pending_dispatch', target_executable_path, target_executable_hash,
             subject_username, expires_at FROM r RETURNING id AS "actuationId", elevation_request_id AS "requestId"`));
    const g = { ...f, ...second! };
    await endUnsent(g, 'revoked');
    await work(f);
    await work(g);
    expect((await heartbeat(f)).map((c) => c.type)).toEqual(['pam_cleanup_v2', 'pam_cleanup_v2']);
  });

  it('is shown as waiting meanwhile', async () => {
    const client = await createIntegrationTestClient(new Hono().route('/pam', pamRoutes), { scope: 'organization' });
    const f = await endedUnsent({ owner: { orgId: client.env.organization.id, partnerId: client.env.partner.id } });
    await asRevoked(f);
    const other = await openElevation(f);
    const read = async () => {
      const body = await (await client.get('/pam/elevation-requests')).json() as { requests: Array<{ id: string; cleanupState: string | null }> };
      return body.requests.find((r) => r.id === f.requestId)!.cleanupState;
    };
    expect(await read()).toBe('waiting');
    await endWindow(other);
    expect(await read()).toBe('trying');
  });
});

describe('an elevation whose time is over is never delivered', () => {
  it('gives an apply no longer to wait than its own window', async () => {
    const short = await fixture({ state: 'active', ageMinutes: 0, expiresInMinutes: 5 });
    await work(short, 1);
    expect((await commands(short))[0]!.deliverInMinutes).toBeGreaterThan(4);
    expect((await commands(short))[0]!.deliverInMinutes).toBeLessThanOrEqual(5);

    const long = await fixture({ state: 'active', ageMinutes: 0, expiresInMinutes: 600 });
    await work(long, 1);
    expect((await commands(long))[0]!.deliverInMinutes).toBeGreaterThan(29);
    expect((await commands(long))[0]!.deliverInMinutes).toBeLessThanOrEqual(30);
  });

  it('cancels a waiting apply together with the request for its cleanup', async () => {
    const f = await fixture({ state: 'active', ageMinutes: 0 });
    await work(f, 1);
    await withSystemDbAccessContext(() => db.transaction((tx) => requestPamCleanup(tx, {
      elevationRequestId: f.requestId, cause: 'revoked',
    })));
    expect(await commands(f)).toEqual([expect.objectContaining({
      type: 'pam_apply_v2', status: 'cancelled', result: expect.objectContaining({ reason: 'scope_changed' }),
    })]);
  });

  it('leaves an apply the device already has to its own answer', async () => {
    const f = await fixture({ state: 'active', ageMinutes: 0 });
    await work(f, 1);
    const [apply] = await commands(f);
    await claimPendingCommandForDelivery(apply!.id);
    await withSystemDbAccessContext(() => db.transaction((tx) => requestPamCleanup(tx, {
      elevationRequestId: f.requestId, cause: 'revoked',
    })));
    expect((await commands(f))[0]!.status).toBe('sent');
  });

  it.each(['push', 'heartbeat'] as const)('refuses an apply of an earlier generation at delivery (%s)', async (via) => {
    const f = await fixture({ state: 'active', ageMinutes: 0 });
    await work(f, 1);
    const [apply] = await commands(f);
    // The command is still there although its generation is over.
    await getTestDb().execute(sql`
      UPDATE pam_actuations SET generation = 2, desired_state = 'cleanup', observed_state = 'cleanup_pending',
        cleanup_requested_at = now(), current_command_id = NULL WHERE id = ${f.actuationId}`);

    if (via === 'push') {
      await expect(claimPendingCommandForDelivery(apply!.id)).resolves.toMatchObject({ status: 'cancelled' });
    } else {
      const claimed = await withSystemDbAccessContext(() => claimPendingCommandsForDevice(
        { deviceId: f.deviceId, agentId: f.agentId, installIncarnation: 1 }, 10, 'agent', undefined,
        { pamLifetimeProtocolVersion: 2 },
      ));
      expect(claimed).toEqual([]);
    }
    expect((await commands(f))[0]).toMatchObject({ type: 'pam_apply_v2', status: 'cancelled' });
  });

  it('cancels an apply whose window ran out while it waited', async () => {
    const f = await fixture({ state: 'active', ageMinutes: 0 });
    await work(f, 1);
    const [apply] = await commands(f);
    await getTestDb().execute(sql`UPDATE pam_actuations SET expires_at = now() - interval '1 second' WHERE id = ${f.actuationId}`);
    await expect(claimPendingCommandForDelivery(apply!.id)).resolves.toMatchObject({ status: 'cancelled', reason: 'expired' });
  });

  it('still delivers a live apply', async () => {
    const f = await fixture({ state: 'active', ageMinutes: 0 });
    await work(f, 1);
    const [apply] = await commands(f);
    await expect(claimPendingCommandForDelivery(apply!.id)).resolves.toMatchObject({ status: 'claimed' });
  });
});

describe('heartbeat delivery to an agent whose elevation check is unavailable', () => {
  const claim = (f: Fixture, reset: number) => withSystemDbAccessContext(() => claimPendingCommandsForDevice(
    { deviceId: f.deviceId, agentId: f.agentId, installIncarnation: 1 }, 10, 'agent', undefined,
    { pamLifetimeProtocolVersion: 0, pamReconciliationResetProtocolVersion: reset },
  ));

  it('hands over the cleanup to a build that knows it, and keeps the apply back', async () => {
    const cleanup = await fixture({ protocol: 0 });
    await work(cleanup);
    expect((await claim(cleanup, 1)).map((c) => c.type)).toEqual(['pam_cleanup_v2']);

    const apply = await fixture({ state: 'active', ageMinutes: 0 });
    await work(apply, 1);
    expect(await claim(apply, 1)).toEqual([]);
  });

  it('keeps the cleanup waiting for a build that does not know it', async () => {
    const f = await fixture({ protocol: 0 });
    await work(f);
    expect(await claim(f, 0)).toEqual([]);
    expect((await commands(f))[0]).toMatchObject({ status: 'pending' });
  });
});
