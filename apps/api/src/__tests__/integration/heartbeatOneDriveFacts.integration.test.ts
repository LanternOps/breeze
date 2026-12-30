/**
 * A heartbeat's OneDrive state announces the facts it changed (#15690). Real
 * Postgres under the heartbeat's own org-scoped RLS context, real Redis and
 * BullMQ queue, the real filter engine and the real job body
 * (`runDeviceGroupReevaluationJob`, what the worker runs):
 *
 *   1. a report that changes a fact queues a job naming it, and running the job
 *      moves the device into or out of a group on that fact; a report that
 *      changes none queues nothing;
 *   2. a report waits for the one before it (each heartbeat holds the device's
 *      row), and compares with what that one left, not with the state from
 *      before both; of two first reports at once, one announces the facts;
 *   3. a state that cannot be written is announced nowhere, and the heartbeat
 *      still answers; so it does when the job cannot be queued;
 *   4. a reinstall that removes the state announces every fact.
 */
import './setup';

// What was asked for, beside the queue: the queue merges two requests of one device into one job.
const requested = vi.hoisted(() => [] as Array<{ deviceId: string; changedFields?: string[]; reason: string }>);
vi.mock('../../jobs/deviceGroupJobs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../jobs/deviceGroupJobs')>();
  return {
    ...actual,
    requestDeviceGroupReevaluationAfterCommit: (...args: Parameters<typeof actual.requestDeviceGroupReevaluationAfterCommit>) => {
      requested.push(args[0]);
      return actual.requestDeviceGroupReevaluationAfterCommit(...args);
    },
  };
});

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS } from '@breeze/shared';

import { withSystemDbAccessContext } from '../../db';
import { devices, onedriveDeviceState } from '../../db/schema';
import { deviceGroupReevaluationJobId, getDeviceGroupReevaluationQueue, runDeviceGroupReevaluationJob } from '../../jobs/deviceGroupJobs';
import { heartbeatRoutes } from '../../routes/agents/heartbeat';
import { runInstallIncarnationBoundary } from '../../services/deviceInstallBoundary';
import { group } from './deviceGroupReview.fixtures';
import { members } from './deviceGroupSaveFixtures';
import { insertDevices, seedTwoPartners } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const FACT_KEYS = DEVICE_FACTS.onedrive.fields.map(({ key }) => key);

const REPORT = {
  signedIn: true, filesOnDemandOn: true, kfmFolderStates: { Desktop: 'redirected' }, mountedLibraries: ['a'],
  entitledLibraries: ['a'], driftEntries: [] as Array<Record<string, string>>,
};
const DRIFT = [{ reason: 'notMounted' }];

interface Device { id: string; agentId: string; orgId: string; siteId: string; partnerId: string }

async function seedDevice(): Promise<Device> {
  const { p1 } = await seedTwoPartners();
  const agentId = `agent-od-${randomUUID()}`;
  const [id] = await insertDevices([{ orgId: p1.orgA, siteId: p1.siteA1, agentId, osType: 'windows' }]) as [string];
  return { id, agentId, orgId: p1.orgA, siteId: p1.siteA1, partnerId: p1.id };
}

async function beat(device: Device, onedriveDeviceStateReport?: Record<string, unknown>) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      deviceId: device.id, agentId: device.agentId, orgId: device.orgId, siteId: device.siteId, partnerId: device.partnerId,
      role: 'agent', isPreAssignment: false, installIncarnation: 1,
    } as never);
    await next();
  });
  app.route('/agents', heartbeatRoutes);
  const res = await app.request(`/agents/${device.agentId}/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'ok', agentVersion: '1.0.0',
      metrics: { cpuPercent: 5, ramPercent: 10, ramUsedMb: 1024, diskPercent: 15, diskUsedGb: 30 },
      ...(onedriveDeviceStateReport ? { onedriveDeviceState: onedriveDeviceStateReport } : {}),
    }),
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(JSON.parse(text)).toHaveProperty('commands');
}

const queuedJob = (deviceId: string) => getDeviceGroupReevaluationQueue().getJob(deviceGroupReevaluationJobId(deviceId));
const onedriveFieldsOf = (job: Awaited<ReturnType<typeof queuedJob>>) =>
  (job?.data.changedFields ?? []).filter((field: string) => field.startsWith('onedrive.')).sort();

/** The queued job once it names a OneDrive fact, taken off the queue. */
async function announced(deviceId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const job = await queuedJob(deviceId);
    if (job && onedriveFieldsOf(job).length > 0) {
      await job.remove();
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no OneDrive fact was announced for device ${deviceId}`);
}

async function expectNothingAnnounced(deviceId: string) {
  // The request goes out after the heartbeat commits; give it time to have happened.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(onedriveFieldsOf(await queuedJob(deviceId))).toEqual([]);
}

/** Waits until `waiters` other transactions are held up, by this one or behind each other. */
async function untilWaiting(tx: Pick<ReturnType<typeof getTestDb>, 'execute'>, waiters: number) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await tx.execute<{ held: number; waiting: number }>(sql`
      SELECT count(DISTINCT pid)::int AS waiting,
             count(*) FILTER (WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid)))::int AS held
        FROM pg_locks WHERE NOT granted`);
    if (row!.held > 0 && row!.waiting >= waiters) return;
    if (Date.now() > deadline) throw new Error(`${row!.waiting} of ${waiters} heartbeats waited`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const driftRule = { operator: 'AND', conditions: [{ field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }] };

describe('a heartbeat announces the OneDrive facts it changed', () => {
  beforeEach(() => { requested.length = 0; });
  afterEach(async () => {
    await getDeviceGroupReevaluationQueue().obliterate({ force: true }).catch(() => {});
  });

  runDb('a report moves a device into and out of a group; an unchanged one queues nothing', async () => {
    const device = await seedDevice();
    const g = await group({ orgId: device.orgId }, driftRule, { fields: ['onedrive.driftCount'] });

    await beat(device, REPORT);
    const first = await announced(device.id);
    expect(onedriveFieldsOf(first)).toEqual([...FACT_KEYS].sort());
    expect(first.data).toMatchObject({ orgId: device.orgId, eventType: 'device.updated' });
    await runDeviceGroupReevaluationJob(first.data);
    expect(await members(g.id)).toEqual([]);

    await beat(device, { ...REPORT, driftEntries: DRIFT });
    const gained = await announced(device.id);
    expect(onedriveFieldsOf(gained)).toEqual(['onedrive.driftCount']);
    await runDeviceGroupReevaluationJob(gained.data);
    expect(await members(g.id)).toEqual([device.id]);

    // The same values, and other content behind the same counts: only the time of the report changed.
    await beat(device, { ...REPORT, driftEntries: [{ reason: 'other' }], mountedLibraries: ['b'] });
    await expectNothingAnnounced(device.id);

    // A list over its bound is stored as unknown, which "is more than 0" does not find.
    await beat(device, { ...REPORT, driftEntries: null });
    const lost = await announced(device.id);
    expect(onedriveFieldsOf(lost)).toEqual(['onedrive.driftCount']);
    await runDeviceGroupReevaluationJob(lost.data);
    expect(await members(g.id)).toEqual([]);

    await beat(device);
    await expectNothingAnnounced(device.id);
  }, 30_000);

  runDb('a report that waited for another compares with what that one left', async () => {
    const device = await seedDevice();
    await beat(device, REPORT);
    await announced(device.id);

    let second!: Promise<void>;
    await getTestDb().transaction(async (tx) => {
      // Another heartbeat of the device, not yet committed: it holds the device's row and brings a drift entry.
      await tx.execute(sql`SELECT id FROM devices WHERE id = ${device.id}::uuid FOR NO KEY UPDATE`);
      await tx.update(onedriveDeviceState).set({ driftEntries: DRIFT as never }).where(eq(onedriveDeviceState.deviceId, device.id));
      // This one has none, as the state before both.
      second = beat(device, REPORT);
      second.catch(() => {});
      await untilWaiting(tx, 1);
    });
    await second;
    expect(onedriveFieldsOf(await announced(device.id))).toEqual(['onedrive.driftCount']);
  }, 30_000);

  runDb('two first reports at once announce each fact once', async () => {
    const device = await seedDevice();
    let both!: Promise<unknown>;
    await getTestDb().transaction(async (tx) => {
      // Both heartbeats are under way before either can read the device.
      await tx.execute(sql`SELECT id FROM devices WHERE id = ${device.id}::uuid FOR NO KEY UPDATE`);
      both = Promise.all([beat(device, REPORT), beat(device, REPORT)]);
      both.catch(() => {});
      await untilWaiting(tx, 2);
    });
    await both;
    const named = requested.filter((r) => r.deviceId === device.id && r.reason === 'onedrive_state_change').map((r) => [...r.changedFields!].sort());
    expect(named).toEqual([[...FACT_KEYS].sort()]);
    expect(onedriveFieldsOf(await announced(device.id))).toEqual([...FACT_KEYS].sort());
  }, 30_000);

  runDb('a job that cannot be queued does not fail the heartbeat, and the next change is announced', async () => {
    const device = await seedDevice();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const add = vi.spyOn(getDeviceGroupReevaluationQueue(), 'add').mockRejectedValue(new Error('queue unavailable'));
    try {
      await beat(device, REPORT);
      await vi.waitFor(() => expect(JSON.stringify(log.mock.calls)).toContain(`Failed to enqueue group re-evaluation for device ${device.id}`), 5_000);
      expect(add).toHaveBeenCalled();
    } finally {
      add.mockRestore();
      log.mockRestore();
    }
    // The state itself was kept.
    const [row] = await getTestDb().select({ signedIn: onedriveDeviceState.signedIn }).from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, device.id));
    expect(row).toEqual({ signedIn: true });
    await beat(device, { ...REPORT, driftEntries: DRIFT });
    expect(onedriveFieldsOf(await announced(device.id))).toContain('onedrive.driftCount');
  }, 30_000);

  runDb('a state that cannot be written announces nothing, and the heartbeat still answers', async () => {
    const device = await seedDevice();
    const admin = getTestDb();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await admin.execute(sql`CREATE OR REPLACE FUNCTION test_refuse_onedrive() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`);
    await admin.execute(sql`CREATE TRIGGER test_refuse_onedrive AFTER INSERT ON onedrive_device_state FOR EACH ROW EXECUTE FUNCTION test_refuse_onedrive()`);
    try {
      await beat(device, REPORT);
      await expectNothingAnnounced(device.id);
      expect(JSON.stringify(log.mock.calls)).toContain('failed to upsert onedrive device state');
    } finally {
      await admin.execute(sql`DROP TRIGGER IF EXISTS test_refuse_onedrive ON onedrive_device_state`);
      await admin.execute(sql`DROP FUNCTION IF EXISTS test_refuse_onedrive()`);
      log.mockRestore();
    }
    expect(await admin.select().from(onedriveDeviceState).where(eq(onedriveDeviceState.deviceId, device.id))).toEqual([]);
    // The rest of the heartbeat was kept.
    const [row] = await admin.select({ seen: devices.lastSeenAt }).from(devices).where(eq(devices.id, device.id));
    expect(row!.seen).not.toBeNull();
  }, 30_000);

  runDb('a reinstall that removes the state announces every fact once it is committed, and nothing when it is undone', async () => {
    const device = await seedDevice();
    await beat(device, { ...REPORT, driftEntries: DRIFT });
    const g = await group({ orgId: device.orgId }, driftRule, { fields: ['onedrive.driftCount'] });
    await runDeviceGroupReevaluationJob((await announced(device.id)).data);
    expect(await members(g.id)).toEqual([device.id]);

    const boundary = () => runInstallIncarnationBoundary({ deviceId: device.id, expectedIncarnation: 1, actorUserId: null });
    await expect(withSystemDbAccessContext(async () => {
      await boundary();
      throw new Error('undone');
    })).rejects.toThrow('undone');
    await expectNothingAnnounced(device.id);

    await withSystemDbAccessContext(boundary);
    const removed = await announced(device.id);
    expect(onedriveFieldsOf(removed)).toEqual([...FACT_KEYS].sort());
    await runDeviceGroupReevaluationJob(removed.data);
    expect(await members(g.id)).toEqual([]);
  }, 30_000);
});
