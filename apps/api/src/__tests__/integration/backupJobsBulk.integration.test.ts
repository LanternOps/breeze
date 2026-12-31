/**
 * #7947 W8a on real Postgres: POST /backup/jobs/bulk (cancel many backup jobs).
 *
 * The request runs through the production auth middleware (bearer tokens),
 * mounted at /api/v1/backup as in production so the route runs with no
 * ambient request transaction (middleware/selfManagedDbContextRoutes.ts), and
 * every job is cancelled in its own transaction as the unprivileged
 * application role under forced RLS. Fixture writes and checks use the
 * privileged integration connection.
 *
 * The queued-dispatch removal and the stop command reach Redis and the agent
 * socket; both are replaced here. What is under test is which jobs the caller
 * may cancel: another organization's job, a device in a site the caller
 * cannot reach (read from the device's current site), and the status checks.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sideEffects = vi.hoisted(() => ({
  removeQueuedBackupDispatch: vi.fn(),
  queueBackupStopCommand: vi.fn(),
}));

vi.mock('../../jobs/backupEnqueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/backupEnqueue')>()),
  removeQueuedBackupDispatch: sideEffects.removeQueuedBackupDispatch,
}));

vi.mock('../../services/commandQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/commandQueue')>()),
  queueBackupStopCommand: sideEffects.queueBackupStopCommand,
}));

import { getTestDb } from './setup';
import {
  createDevice,
  createOrganization,
  createSite,
  setupTestEnvironment,
  type TestEnvironment,
} from './db-utils';
import { auditLogs, backupConfigs, backupJobs, devices, organizationUsers } from '../../db/schema';
import { backupRoutes } from '../../routes/backup';
import type { BackupJobBulkResult } from '../../routes/backup/jobsBulk';
import { clearPermissionCache } from '../../services/permissions';
import { failItemAtCommit, holdItemMidway } from './helpers/bulkAuditTiming';

const EXECUTE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }];

function app(): Hono {
  const instance = new Hono();
  instance.route('/api/v1/backup', backupRoutes);
  return instance;
}

async function bulkCancel(token: string, ids: string[], query = ''): Promise<Response> {
  return app().request(`/api/v1/backup/jobs/bulk${query}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'cancel', ids }),
  });
}

async function okBody(res: Response): Promise<BackupJobBulkResult> {
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as BackupJobBulkResult;
}

async function createJob(orgId: string, deviceId: string, status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled') {
  const testDb = getTestDb();
  const [config] = await testDb.insert(backupConfigs)
    .values({ orgId, name: `Bulk cancel config ${randomUUID().slice(0, 8)}`, type: 'file', provider: 'local', providerConfig: {} })
    .returning({ id: backupConfigs.id });
  const [job] = await testDb.insert(backupJobs)
    .values({
      orgId,
      configId: config!.id,
      deviceId,
      status,
      type: 'manual',
      startedAt: status === 'pending' ? null : new Date(),
      completedAt: status === 'pending' || status === 'running' ? null : new Date(),
    })
    .returning({ id: backupJobs.id });
  return job!.id;
}

async function statuses(ids: string[]): Promise<Record<string, string>> {
  const rows = await getTestDb()
    .select({ id: backupJobs.id, status: backupJobs.status })
    .from(backupJobs)
    .where(inArray(backupJobs.id, ids));
  return Object.fromEntries(rows.map((row) => [row.id, row.status]));
}

/** Audit rows are written fire-and-forget on their own connection; wait for the expected count. */
async function cancelAudits(jobIds: string[], expected: number) {
  let rows: Array<{ resourceId: string | null; details: unknown }> = [];
  for (let attempt = 0; attempt < 50; attempt += 1) {
    rows = await getTestDb()
      .select({ resourceId: auditLogs.resourceId, details: auditLogs.details })
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'backup.job.cancel'), inArray(auditLogs.resourceId, jobIds)));
    if (rows.length >= expected) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return rows;
}

async function setSiteCeiling(env: TestEnvironment, siteIds: string[] | null): Promise<void> {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

beforeEach(() => {
  sideEffects.removeQueuedBackupDispatch.mockReset().mockResolvedValue(true);
  sideEffects.queueBackupStopCommand.mockReset().mockResolvedValue({ error: 'Backup stop could not be dispatched immediately' });
});

describe('backup jobs bulk cancel tenancy', () => {
  it('another organization\'s job is NOT_FOUND and stays as it was', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const other = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const ownDevice = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const otherDevice = await createDevice({ orgId: other.organization.id, siteId: other.site.id });
    const own = await createJob(env.organization.id, ownDevice.id, 'pending');
    const foreign = await createJob(other.organization.id, otherDevice.id, 'pending');

    const body = await okBody(await bulkCancel(env.token, [own, foreign]));

    expect(body).toMatchObject({
      total: 2, succeeded: 1, unchanged: 0, skipped: 1, failed: 0,
      skippedReasons: { NOT_FOUND: 1 },
      results: [{ id: own, outcome: 'succeeded' }, { id: foreign, outcome: 'skipped', code: 'NOT_FOUND' }],
    });
    expect(await statuses([own, foreign])).toEqual({ [own]: 'cancelled', [foreign]: 'pending' });

    // Naming the other organization explicitly is refused for the whole request.
    const refused = await bulkCancel(env.token, [foreign], `?orgId=${other.organization.id}`);
    expect(refused.status).toBe(400);
    expect(await statuses([foreign])).toEqual({ [foreign]: 'pending' });
    expect(sideEffects.removeQueuedBackupDispatch).toHaveBeenCalledTimes(1);
  });

  it('a partner user acts only in the organization it chose, and a partner-2 organization is refused', async () => {
    const p1 = await setupTestEnvironment({ scope: 'partner', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const p2 = await setupTestEnvironment({ scope: 'partner', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const orgA = p1.organization.id;
    const orgB = (await createOrganization({ partnerId: p1.partner.id })).id as string;
    const siteB = (await createSite({ orgId: orgB })).id as string;
    const jobA = await createJob(orgA, (await createDevice({ orgId: orgA, siteId: p1.site.id })).id, 'pending');
    const jobB = await createJob(orgB, (await createDevice({ orgId: orgB, siteId: siteB })).id, 'pending');
    const jobC = await createJob(p2.organization.id, (await createDevice({ orgId: p2.organization.id, siteId: p2.site.id })).id, 'pending');

    // Two organizations and no ?orgId=: the bulk action needs one organization chosen.
    expect((await bulkCancel(p1.token, [jobA])).status).toBe(400);

    const body = await okBody(await bulkCancel(p1.token, [jobA, jobB, jobC], `?orgId=${orgB}`));
    expect(body.results).toEqual([
      { id: jobA, outcome: 'skipped', code: 'NOT_FOUND' },
      { id: jobB, outcome: 'succeeded' },
      { id: jobC, outcome: 'skipped', code: 'NOT_FOUND' },
    ]);

    expect((await bulkCancel(p1.token, [jobC], `?orgId=${p2.organization.id}`)).status).toBe(400);
    expect(await statuses([jobA, jobB, jobC])).toEqual({ [jobA]: 'pending', [jobB]: 'cancelled', [jobC]: 'pending' });
  });

  it('a site-limited user is SITE_DENIED for a job whose device is now in a site it cannot reach', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const siteA = env.site.id;
    const siteB = (await createSite({ orgId: env.organization.id })).id as string;
    const inA = await createDevice({ orgId: env.organization.id, siteId: siteA });
    const inB = await createDevice({ orgId: env.organization.id, siteId: siteB });
    const movedOut = await createDevice({ orgId: env.organization.id, siteId: siteA });
    const jobA = await createJob(env.organization.id, inA.id, 'pending');
    const jobB = await createJob(env.organization.id, inB.id, 'pending');
    const jobMoved = await createJob(env.organization.id, movedOut.id, 'pending');
    await setSiteCeiling(env, [siteA]);
    // The job was created while its device was in site A; the device is in site B now.
    await getTestDb().update(devices).set({ siteId: siteB }).where(eq(devices.id, movedOut.id));

    const body = await okBody(await bulkCancel(env.token, [jobA, jobB, jobMoved]));

    expect(body).toMatchObject({
      total: 3, succeeded: 1, skipped: 2, failed: 0,
      skippedReasons: { SITE_DENIED: 2 },
      results: [
        { id: jobA, outcome: 'succeeded' },
        { id: jobB, outcome: 'skipped', code: 'SITE_DENIED' },
        { id: jobMoved, outcome: 'skipped', code: 'SITE_DENIED' },
      ],
    });
    expect(await statuses([jobA, jobB, jobMoved])).toEqual({ [jobA]: 'cancelled', [jobB]: 'pending', [jobMoved]: 'pending' });

    // The same user reaches the job once its device is in site A again.
    await getTestDb().update(devices).set({ siteId: siteA }).where(eq(devices.id, inB.id));
    const again = await okBody(await bulkCancel(env.token, [jobB]));
    expect(again.results).toEqual([{ id: jobB, outcome: 'succeeded' }]);
  });
});

describe('backup jobs bulk cancel outcomes', () => {
  it('cancels queued and running jobs, skips a finished one, and a repeated request is unchanged', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const queued = await createJob(env.organization.id, device.id, 'pending');
    const running = await createJob(env.organization.id, device.id, 'running');
    const finished = await createJob(env.organization.id, device.id, 'completed');
    const ids = [queued, running, finished];

    const first = await okBody(await bulkCancel(env.token, ids));

    expect(first).toMatchObject({
      total: 3, succeeded: 2, unchanged: 0, skipped: 1, failed: 0,
      skippedReasons: { NOT_CANCELABLE: 1 },
      results: [
        { id: queued, outcome: 'succeeded' },
        // The stop command did not reach the agent: cancelled, with the warning code.
        { id: running, outcome: 'succeeded', code: 'STOP_SIGNAL_NOT_SENT' },
        { id: finished, outcome: 'skipped', code: 'NOT_CANCELABLE' },
      ],
    });
    expect(await statuses(ids)).toEqual({ [queued]: 'cancelled', [running]: 'cancelled', [finished]: 'completed' });
    expect(sideEffects.queueBackupStopCommand).toHaveBeenCalledTimes(1);
    expect(sideEffects.queueBackupStopCommand).toHaveBeenCalledWith(device.id, { userId: env.user.id, jobId: running });

    const audits = await cancelAudits(ids, 2);
    expect(audits.map((row) => row.resourceId).sort()).toEqual([queued, running].sort());
    for (const row of audits) expect(row.details).toMatchObject({ batchId: first.batchId });

    const second = await okBody(await bulkCancel(env.token, ids));
    expect(second).toMatchObject({ succeeded: 0, unchanged: 2, skipped: 1, skippedReasons: { NOT_CANCELABLE: 1 } });
    expect(second.batchId).not.toBe(first.batchId);
    expect(await cancelAudits(ids, 3)).toHaveLength(2);
  });

  it('#14729: a job whose transaction fails at commit writes no success audit; the next one is audited', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const failing = await createJob(env.organization.id, device.id, 'pending');
    const next = await createJob(env.organization.id, device.id, 'pending');

    const body = await failItemAtCommit(
      { table: 'backup_jobs', event: 'UPDATE', failingId: failing },
      async () => okBody(await bulkCancel(env.token, [failing, next])),
    );

    expect(body.results).toEqual([{ id: failing, outcome: 'failed' }, { id: next, outcome: 'succeeded' }]);
    expect(await statuses([failing, next])).toEqual({ [failing]: 'pending', [next]: 'cancelled' });
    // The failing job's audit would have been started before the next job's.
    const audits = await cancelAudits([failing, next], 1);
    expect(audits.map((row) => row.resourceId)).toEqual([next]);
    // #14784: nothing left for the queue or the device on behalf of the job that stayed.
    expect(sideEffects.removeQueuedBackupDispatch.mock.calls).toEqual([[next]]);
  });

  describe('#14784: the device is told to stop only once the cancel is committed', () => {
    const cancelOne = (token: string, jobId: string) => app().request(`/api/v1/backup/jobs/${jobId}/cancel`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    const running = async () => {
      const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
      const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
      return { env, device, jobId: await createJob(env.organization.id, device.id, 'running') };
    };

    it.each(['one job', 'bulk'])('%s: the stop reads the job as cancelled on another connection', async (kind) => {
      const { env, device, jobId } = await running();
      const seen: string[] = [];
      sideEffects.queueBackupStopCommand.mockImplementation(async () => {
        seen.push((await statuses([jobId]))[jobId]!);
        return {};
      });
      const res = kind === 'bulk' ? await bulkCancel(env.token, [jobId]) : await cancelOne(env.token, jobId);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(seen).toEqual(['cancelled']);
      expect(sideEffects.queueBackupStopCommand).toHaveBeenCalledWith(device.id, { userId: env.user.id, jobId });
      expect(await cancelAudits([jobId], 1)).toMatchObject([{ resourceId: jobId, details: { stopQueued: true } }]);
    });

    it.each(['one job', 'bulk'])('%s: a cancel that fails at commit sends no stop and leaves the job and no audit row', async (kind) => {
      const { env, jobId } = await running();
      const res = await failItemAtCommit(
        { table: 'backup_jobs', event: 'UPDATE', failingId: jobId },
        async () => (kind === 'bulk' ? bulkCancel(env.token, [jobId]) : cancelOne(env.token, jobId)),
      );
      expect(res.status).toBe(kind === 'bulk' ? 200 : 500);
      expect(await statuses([jobId])).toEqual({ [jobId]: 'running' });
      expect(sideEffects.queueBackupStopCommand).not.toHaveBeenCalled();
      expect(sideEffects.removeQueuedBackupDispatch).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await cancelAudits([jobId], 0)).toEqual([]);
    });

    it('a stop that does not reach the device is said in both answers, and the job stays cancelled', async () => {
      const { env, device, jobId } = await running();
      const one = await cancelOne(env.token, jobId);
      expect(await one.json()).toMatchObject({ status: 'cancelled', warning: expect.stringContaining('could not be delivered') });
      const second = await createJob(env.organization.id, device.id, 'running');
      const body = await okBody(await bulkCancel(env.token, [second]));
      expect(body.results).toEqual([{ id: second, outcome: 'succeeded', code: 'STOP_SIGNAL_NOT_SENT' }]);
      expect(await statuses([jobId, second])).toEqual({ [jobId]: 'cancelled', [second]: 'cancelled' });
    });
  });

  it('#14729: while a later job is still running, the earlier committed job already has its audit row', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const first = await createJob(env.organization.id, device.id, 'pending');
    const held = await createJob(env.organization.id, device.id, 'pending');

    let auditedWhileHeld: Array<{ resourceId: string | null }> = [];
    const body = await holdItemMidway(
      { table: 'backup_jobs', event: 'UPDATE', blockedId: held },
      async () => okBody(await bulkCancel(env.token, [first, held])),
      async () => {
        // Read once, no polling.
        auditedWhileHeld = await getTestDb()
          .select({ resourceId: auditLogs.resourceId })
          .from(auditLogs)
          .where(and(eq(auditLogs.action, 'backup.job.cancel'), inArray(auditLogs.resourceId, [first, held])));
      },
    );

    expect(auditedWhileHeld).toEqual([{ resourceId: first }]);
    expect(body.results).toEqual([{ id: first, outcome: 'succeeded' }, { id: held, outcome: 'failed' }]);
    expect(await statuses([first, held])).toEqual({ [first]: 'cancelled', [held]: 'pending' });
    expect((await cancelAudits([first, held], 1)).map((row) => row.resourceId)).toEqual([first]);
  });
});
