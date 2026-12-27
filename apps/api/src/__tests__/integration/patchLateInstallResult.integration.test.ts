/**
 * #15406: a patch job stays `running` after a late device's install command is final.
 *
 * A device that was offline when the job started gets its `install_patches` with a heartbeat after it
 * reconnects, and answers a heartbeat's command over HTTP. Real PostgreSQL, real agent auth, the real
 * routes and socket handler, `breeze_app` under RLS.
 */
import './setup';

import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { alerts, deviceCommands, devices, patches, patchJobResults, patchJobs } from '../../db/schema';
import { withSystemDbAccessContext } from '../../db';
import { reapStaleDeviceCommands, runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import { agentRoutes } from '../../routes/agents';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { closeSettledPatchInstalls } from '../../services/patchSettledInstalls';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ago = (ms: number) => new Date(Date.now() - ms);

const app = new Hono();
app.route('/api/v1/agents', agentRoutes);

type Seed = Awaited<ReturnType<typeof seed>>;

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = async () => {
    const { id } = await createDevice({ orgId: org.id, siteId: site.id });
    const token = `brz_${randomUUID().replaceAll('-', '')}`;
    const [row] = await getTestDb().update(devices)
      .set({ agentTokenHash: createHash('sha256').update(token).digest('hex'), status: 'online' })
      .where(eq(devices.id, id))
      .returning({ agentId: devices.agentId });
    return { id, agentId: row!.agentId!, token };
  };
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, onTime: await device(), late: await device() };
}

/** The job as it stands once every online device is done: one closed, one waiting, no completion check left. */
async function waitingJob(s: Seed, startedAt: Date) {
  const [patch] = await getTestDb().insert(patches).values({
    source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}`, title: 'Update',
  }).returning();
  const [job] = await getTestDb().insert(patchJobs).values({
    orgId: s.orgId, name: 'late device', patches: { patchIds: [patch!.id] },
    targets: { deviceIds: [s.onTime.id, s.late.id], deployment: { rebootPolicy: 'always' } },
    status: 'running', startedAt, createdAt: startedAt,
    devicesTotal: 2, devicesCompleted: 1, devicesPending: 0, devicesQueued: 1,
  }).returning();
  await getTestDb().insert(patchJobResults).values([
    { jobId: job!.id, deviceId: s.onTime.id, patchId: patch!.id, status: 'completed' as const, startedAt, completedAt: startedAt, createdAt: startedAt },
    { jobId: job!.id, deviceId: s.late.id, patchId: patch!.id, status: 'queued' as const, createdAt: startedAt },
  ]);
  return { jobId: job!.id, patchId: patch!.id };
}

async function installCommand(
  deviceId: string,
  j: { jobId: string; patchId: string },
  values: Partial<typeof deviceCommands.$inferInsert> = {},
) {
  const [row] = await getTestDb().insert(deviceCommands).values({
    deviceId, type: 'install_patches', payload: { patchJobId: j.jobId, patchIds: [j.patchId] },
    status: 'sent', executedAt: new Date(), ...values,
  }).returning();
  return row!.id;
}

const summary = (j: { patchId: string }, ok: boolean) => ({
  status: ok ? 'completed' : 'failed',
  exitCode: ok ? 0 : 1,
  stdout: JSON.stringify({
    success: ok, installedCount: ok ? 1 : 0, failedCount: ok ? 0 : 1, rebootRequired: ok,
    results: [{ id: j.patchId, status: ok ? 'installed' : 'failed', ...(ok ? {} : { error: 'install failed' }) }],
  }),
});

const post = (d: { agentId: string; token: string }, commandId: string, body: unknown) => app.request(
  `/api/v1/agents/${d.agentId}/commands/${commandId}/result`,
  { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${d.token}` }, body: JSON.stringify(body) },
);

async function overSocket(s: Seed, commandId: string, body: Record<string, unknown>) {
  const ws = { send: vi.fn() } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(s.late.agentId, {
    agentId: s.late.agentId, siteId: s.siteId, installIncarnation: 1, deviceId: s.late.id, orgId: s.orgId, partnerId: s.partnerId,
  });
  await handlers.onOpen({}, ws);
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, ws);
  await handlers.onClose({}, ws);
}

async function state(s: Seed, jobId: string) {
  const [job] = await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, jobId));
  const [row] = await getTestDb().select().from(patchJobResults)
    .where(and(eq(patchJobResults.jobId, jobId), eq(patchJobResults.deviceId, s.late.id)));
  return { job: job!, row: row! };
}

const sweep = () => withSystemDbAccessContext(() => closeSettledPatchInstalls());

const restarts = async (s: Seed) => (await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands)
  .where(and(eq(deviceCommands.deviceId, s.late.id), eq(deviceCommands.type, 'schedule_reboot')))).length;

const alertCount = async (s: Seed) =>
  (await getTestDb().select({ id: alerts.id }).from(alerts).where(eq(alerts.orgId, s.orgId))).length;

const commandStatus = async (id: string) =>
  (await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!.status;

afterEach(async () => {
  vi.restoreAllMocks();
  await clearStatementFaults();
});

describe('the result of a late device closes its rows and the job (#15406)', () => {
  for (const [late, lateBy] of [['minutes', 26 * MINUTE], ['days', 6 * DAY]] as const) {
    for (const ok of [true, false]) {
      runDb(`over HTTP, late by ${late}, install ${ok ? 'completed' : 'failed'}; a repeat changes nothing`, async () => {
        const s = await seed();
        const j = await waitingJob(s, ago(lateBy));
        const commandId = await installCommand(s.late.id, j, { createdAt: ago(lateBy) });

        expect((await post(s.late, commandId, summary(j, ok))).status).toBe(200);

        const first = await state(s, j.jobId);
        expect(first.row.status).toBe(ok ? 'completed' : 'failed');
        expect(first.job).toMatchObject({
          status: ok ? 'completed' : 'failed', devicesQueued: 0, devicesPending: 0,
          devicesCompleted: ok ? 2 : 1, devicesFailed: ok ? 0 : 1,
        });
        expect(first.job.completedAt).not.toBeNull();
        // What the periodic pass below must not do for history.
        expect(await restarts(s)).toBe(ok ? 1 : 0);
        expect(await alertCount(s)).toBe(ok ? 0 : 1);

        expect((await post(s.late, commandId, summary(j, !ok))).status).toBe(200);
        expect(await state(s, j.jobId)).toEqual(first);
      });
    }
  }

  runDb('over the socket, late by days', async () => {
    const s = await seed();
    const j = await waitingJob(s, ago(6 * DAY));
    const commandId = await installCommand(s.late.id, j, { createdAt: ago(6 * DAY) });
    await overSocket(s, commandId, summary(j, true));
    expect((await state(s, j.jobId)).job).toMatchObject({ status: 'completed', devicesQueued: 0, devicesCompleted: 2 });
  });
});

describe('the periodic pass closes rows whose command is already final (#15406)', () => {
  runDb('a job stuck for months closes with the times of its command, no restart and no alert', async () => {
    const s = await seed();
    const started = ago(100 * DAY);
    const j = await waitingJob(s, started);
    const endedAt = ago(97 * DAY);
    await installCommand(s.late.id, j, { status: 'completed', createdAt: started, completedAt: endedAt, result: summary(j, true) });

    const cycle = await runStaleCommandReaperCycle();
    expect(cycle.settledPatchInstalls).toBe(1);

    const after = await state(s, j.jobId);
    expect(after.row).toMatchObject({ status: 'completed', completedAt: endedAt });
    expect(after.job).toMatchObject({ status: 'completed', devicesCompleted: 2, devicesQueued: 0, completedAt: endedAt });
    // The job's policy restarts after every install that needs it; this one is history.
    expect(await restarts(s)).toBe(0);

    expect(await sweep()).toBe(0);
    expect(await state(s, j.jobId)).toEqual(after);
  });

  runDb('a failed install closes as failed, with its error and without an alert', async () => {
    const s = await seed();
    const j = await waitingJob(s, ago(30 * DAY));
    await installCommand(s.late.id, j, { status: 'failed', completedAt: ago(29 * DAY), result: summary(j, false) });
    expect(await sweep()).toBe(1);
    const after = await state(s, j.jobId);
    expect(after.row).toMatchObject({ status: 'failed', errorMessage: 'install failed' });
    expect(after.job).toMatchObject({ status: 'failed', devicesFailed: 1, devicesQueued: 0 });
    expect(await alertCount(s)).toBe(0);
  });

  runDb('leaves a command that is still open, or only just final', async () => {
    const s = await seed();
    const open = await waitingJob(s, ago(6 * DAY));
    await installCommand(s.late.id, open, { status: 'pending', executedAt: null });
    const fresh = await waitingJob(s, ago(6 * DAY));
    await installCommand(s.late.id, fresh, { status: 'completed', completedAt: ago(5 * MINUTE), result: summary(fresh, true) });
    expect(await sweep()).toBe(0);
    expect((await state(s, open.jobId)).row.status).toBe('queued');
    expect((await state(s, fresh.jobId)).row.status).toBe('queued');
  });

  runDb('the newest install of the job on the device decides', async () => {
    const s = await seed();
    const j = await waitingJob(s, ago(6 * DAY));
    await installCommand(s.late.id, j, { status: 'cancelled', createdAt: ago(6 * DAY), completedAt: ago(5 * DAY), result: { status: 'cancelled' } });
    const newer = await installCommand(s.late.id, j, { createdAt: ago(4 * DAY) });
    expect(await sweep()).toBe(0);
    await getTestDb().update(deviceCommands).set({ status: 'completed', completedAt: ago(DAY), result: summary(j, true) }).where(eq(deviceCommands.id, newer));
    expect(await sweep()).toBe(1);
    expect((await state(s, j.jobId)).row.status).toBe('completed');
  });

  runDb('an answer without rows warns only once the job\'s own task cannot be waiting for it', async () => {
    const s = await seed();
    const j = await waitingJob(s, ago(DAY));
    await getTestDb().delete(patchJobResults).where(eq(patchJobResults.deviceId, s.late.id));
    const warn = vi.spyOn(console, 'warn');
    const missed = () => warn.mock.calls.filter(([text]) => String(text).includes('closed no patch result row'));
    // Online device: no rows yet. The job's completion check has already cleared devices_pending.
    const online = await installCommand(s.late.id, j, { createdAt: ago(20 * MINUTE) });
    expect((await post(s.late, online, summary(j, true))).status).toBe(200);
    expect(missed()).toEqual([]);
    const old = await installCommand(s.late.id, j, { createdAt: ago(DAY) });
    expect((await post(s.late, old, summary(j, true))).status).toBe(200);
    expect(missed()).toEqual([[expect.any(String), expect.objectContaining({ commandId: old, reason: 'no_rows' })]]);
  });

  runDb('works in bounded batches, oldest first', async () => {
    const s = await seed();
    const jobs = [];
    for (const days of [30, 20, 10]) {
      const j = await waitingJob(s, ago(days * DAY));
      await installCommand(s.late.id, j, { status: 'completed', completedAt: ago((days - 1) * DAY), result: summary(j, true) });
      jobs.push(j);
    }
    const pass = () => withSystemDbAccessContext(() => closeSettledPatchInstalls({ limit: 2 }));
    expect(await pass()).toBe(2);
    expect((await state(s, jobs[2]!.jobId)).row.status).toBe('queued');
    expect(await pass()).toBe(1);
    expect(await pass()).toBe(0);
    for (const j of jobs) expect((await state(s, j.jobId)).job.status).toBe('completed');
  });

  runDb('a device that moved while installing: the result is logged, and the pass closes the old job', async () => {
    const s = await seed();
    const j = await waitingJob(s, ago(6 * DAY));
    const commandId = await installCommand(s.late.id, j);
    const org = await createOrganization({ partnerId: s.partnerId });
    const site = await createSite({ orgId: org.id });
    await getTestDb().update(devices).set({ orgId: org.id, siteId: site.id }).where(eq(devices.id, s.late.id));

    const warn = vi.spyOn(console, 'warn');
    expect((await post(s.late, commandId, summary(j, true))).status).toBe(200);
    expect(await commandStatus(commandId)).toBe('completed');
    expect(warn).toHaveBeenCalledWith(
      '[PatchJobFinalizer] a final install command closed no patch result row',
      expect.objectContaining({ patchJobId: j.jobId, deviceId: s.late.id, commandId, reason: 'job_not_found' }),
    );
    expect((await state(s, j.jobId)).row.status).toBe('queued');

    await getTestDb().update(deviceCommands).set({ completedAt: ago(2 * 60 * MINUTE) }).where(eq(deviceCommands.id, commandId));
    expect(await sweep()).toBe(1);
    expect((await state(s, j.jobId)).job).toMatchObject({ status: 'completed', devicesQueued: 0 });
  });
});

describe('a finalizer that fails leaves work the periodic pass can finish (#15406)', () => {
  const sweepIn = (ms: number) =>
    withSystemDbAccessContext(() => closeSettledPatchInstalls({ now: new Date(Date.now() + ms) }));

  runDb('delivery expiry: the command does not become final without its rows, and the next pass ends both', async () => {
    const s = await seed();
    const j = await waitingJob(s, ago(8 * DAY));
    const commandId = await installCommand(s.late.id, j, { status: 'pending', executedAt: null, createdAt: ago(8 * DAY), deliverBy: ago(DAY) });
    const reap = () => withSystemDbAccessContext(() => reapStaleDeviceCommands());

    await failWritesOn('patch_job_results', { ops: 'UPDATE' });
    await expect(reap()).rejects.toThrow();
    expect(await commandStatus(commandId)).toBe('pending');

    await clearStatementFaults();
    expect(await reap()).toBe(1);
    const after = await state(s, j.jobId);
    expect(after.row.errorMessage).toMatch(/did not reconnect/);
    expect(after.job).toMatchObject({ status: 'failed', devicesQueued: 0, devicesFailed: 1 });
  });

  runDb('a result that could not be recorded', async () => {
    const s = await seed();
    const j = await waitingJob(s, ago(DAY));
    const commandId = await installCommand(s.late.id, j);
    await failWritesOn('patch_job_results', { ops: 'UPDATE' });
    expect((await post(s.late, commandId, summary(j, true))).status).toBe(500);
    expect(await commandStatus(commandId)).toBe('failed');
    await clearStatementFaults();
    // The agent keeps an unrecorded result for seven days and may send it again.
    expect(await sweepIn(6 * DAY)).toBe(0);
    expect(await sweepIn(8 * DAY)).toBe(1);
    // The agent installed it; only the server failed to record that.
    expect((await state(s, j.jobId)).job).toMatchObject({ status: 'completed', devicesCompleted: 2, devicesFailed: 0 });
  });

  runDb('a cancel whose hook failed on its own', async () => {
    const s = await seed();
    const j = await waitingJob(s, ago(DAY));
    const commandId = await installCommand(s.late.id, j, { status: 'pending', executedAt: null });
    await failWritesOn('patch_job_results', { ops: 'UPDATE' });
    await withSystemDbAccessContext(() => cancelDeviceCommands({
      where: eq(deviceCommands.id, commandId), result: { status: 'cancelled', reason: 'tenant_offboarding' }, isolateFailures: true,
    }));
    expect(await commandStatus(commandId)).toBe('cancelled');
    await clearStatementFaults();
    expect(await sweepIn(2 * 60 * MINUTE)).toBe(1);
    const after = await state(s, j.jobId);
    expect(after.row).toMatchObject({ status: 'skipped', errorMessage: 'tenant_offboarding' });
    expect(after.job).toMatchObject({ status: 'completed', devicesQueued: 0 });
  });
});
