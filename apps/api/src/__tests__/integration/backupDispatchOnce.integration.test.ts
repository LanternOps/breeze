// One dispatch per backup job. A dispatch that is delivered again, also after
// the queue lost its counters, sends nothing and leaves the storage access of
// the running backup alone. A dispatch that was lost is offered again.
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Frame = { id: string; type: string; payload: Record<string, unknown> };
const relay = vi.hoisted(() => ({ frames: [] as Frame[] }));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  isAgentConnectedAnywhere: vi.fn(async () => true),
  dispatchCommandToAgent: vi.fn(async (_agentId: string, command: Frame) => {
    relay.frames.push(command);
    return { status: 'sent', via: 'local' };
  }),
}));

vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  return { ...actual, resolveBackupConfigForDevice: vi.fn(actual.resolveBackupConfigForDevice) };
});

import { backupConfigs, backupJobs, backupStorageSessions, configPolicyFeatureLinks, configurationPolicies, devices, hypervVms } from '../../db/schema';
import { withSystemDbAccessContext } from '../../db';
import { resetSignalRecordingWindowForTests } from '../../jobs/backupSignalRecording';
import { __testOnly, getBackupQueue } from '../../jobs/backupWorker';
import { reapStaleBackupJobs } from '../../jobs/staleCommandReaper';
import { isAgentConnectedAnywhere } from '../../services/agentCommandRelay';
import { resolveBackupConfigForDevice } from '../../services/featureConfigResolver';
import { WRITE_DESTINATION } from './backupWriteFixtures';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const TIMEOUT = 60_000;
const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

describe('the dispatch of a backup', () => {
  const previousOrigin = process.env.PUBLIC_API_URL;
  beforeAll(() => { process.env.PUBLIC_API_URL = 'https://api.breeze.example'; });
  afterAll(() => {
    if (previousOrigin === undefined) delete process.env.PUBLIC_API_URL;
    else process.env.PUBLIC_API_URL = previousOrigin;
  });
  let tenant: { orgId: string; deviceId: string; configId: string };

  beforeEach(async () => {
    relay.frames.length = 0;
    if (!process.env.DATABASE_URL) return;
    const testDb = getTestDb();
    const partner = await createPartner({ status: 'active' });
    const org = await createOrganization({ partnerId: partner.id, status: 'active' });
    const site = await createSite({ orgId: org.id });
    const [device] = await testDb.insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: `once-${randomUUID().slice(0, 8)}`, hostname: 'once', osType: 'windows', osVersion: '11',
      architecture: 'x86_64', agentVersion: '2.0.0', status: 'online', enrolledAt: new Date(),
      backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 1, backupWriteProtocolVersion: 1,
    }).returning({ id: devices.id });
    const [config] = await testDb.insert(backupConfigs).values({
      orgId: org.id, name: 'Primary', type: 'file', provider: 's3', providerConfig: WRITE_DESTINATION, createdAt: ago(24 * 60 * MINUTE), updatedAt: ago(24 * 60 * MINUTE),
    }).returning({ id: backupConfigs.id });
    tenant = { orgId: org.id, deviceId: device!.id, configId: config!.id };
    await getBackupQueue().obliterate({ force: true });
  });

  async function pendingJob(mode: 'file' | 'hyperv', row: Partial<typeof backupJobs.$inferInsert> = {}): Promise<string> {
    const [job] = await getTestDb().insert(backupJobs).values({
      ...tenant, status: 'pending', backupMode: mode,
      modeTargets: mode === 'file' ? { paths: ['C:\\Data'] } : { consistencyType: 'application' }, ...row,
    }).returning({ id: backupJobs.id });
    return job!.id;
  }
  const dispatch = (jobId: string) => __testOnly.processDispatchBackup({ type: 'dispatch-backup', jobId, ...tenant });
  const jobs = () => getTestDb().select().from(backupJobs).where(eq(backupJobs.orgId, tenant.orgId));
  const openSessions = () => getTestDb().select({ id: backupStorageSessions.id }).from(backupStorageSessions)
    .where(and(eq(backupStorageSessions.orgId, tenant.orgId), isNull(backupStorageSessions.revokedAt)));

  dbCase('that comes back leaves the running backup and its storage access alone', async () => {
    const id = await pendingJob('file');
    expect(await dispatch(id)).toEqual({ dispatched: true });
    const session = await openSessions();
    expect(session).toHaveLength(1);

    expect(await dispatch(id)).toEqual({ dispatched: false });
    // Also while the job still waits in the queue of the device.
    await getTestDb().update(backupJobs).set({ status: 'pending', lastKeepaliveAt: new Date() }).where(eq(backupJobs.id, id));
    expect(await dispatch(id)).toEqual({ dispatched: false });
    expect(relay.frames).toHaveLength(1);
    expect(await openSessions()).toEqual(session);
  }, TIMEOUT);

  dbCase('that comes back while the device is offline does not end the running backup', async () => {
    const id = await pendingJob('file');
    expect(await dispatch(id)).toEqual({ dispatched: true });
    const [sent] = await jobs();
    vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(false);
    try {
      expect(await dispatch(id)).toEqual({ dispatched: false });
      // Also when the claim lands after the first look at the job.
      const catchUpUntil = new Date(Date.now() + 60 * MINUTE).toISOString();
      expect(await __testOnly.processDispatchBackup({ type: 'dispatch-backup', jobId: id, ...tenant, catchUpUntil })).toEqual({ dispatched: false });
    } finally {
      vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(true);
    }
    expect(await jobs()).toMatchObject([{ status: sent!.status, errorLog: null, catchUpUntil: null }]);
  }, TIMEOUT);

  dbCase('that finds the device offline does not end a backup that another worker sent meanwhile', async () => {
    const id = await pendingJob('file');
    vi.mocked(isAgentConnectedAnywhere).mockImplementationOnce(async () => {
      expect(await dispatch(id)).toEqual({ dispatched: true });
      return false;
    });
    expect(await dispatch(id)).toEqual({ dispatched: false });
    const [job] = await jobs();
    expect(job).toMatchObject({ errorLog: null, completedAt: null });
    expect(job!.status).not.toBe('failed');
  }, TIMEOUT);

  dbCase('that comes back does not back up each virtual machine again', async () => {
    for (const vmName of ['vm-a', 'vm-b', 'vm-c']) {
      await getTestDb().insert(hypervVms).values({ orgId: tenant.orgId, deviceId: tenant.deviceId, vmId: randomUUID(), vmName });
    }
    const id = await pendingJob('hyperv');
    await dispatch(id);
    await dispatch(id);
    expect(relay.frames).toHaveLength(3);
    expect(await jobs()).toHaveLength(3);
  }, TIMEOUT);

  dbCase('that two workers take at the same time goes out once', async () => {
    const id = await pendingJob('file');
    const outcomes = await Promise.all([dispatch(id), dispatch(id), dispatch(id)]);
    expect(outcomes.filter((outcome) => outcome.dispatched)).toHaveLength(1);
    expect(relay.frames).toHaveLength(1);
    expect(await openSessions()).toHaveLength(1);
  }, TIMEOUT);

  describe('that was lost', () => {
    const offered = async (id: string) => !!(await getBackupQueue().getJob(`backup-dispatch-${id}`));
    const tick = () => __testOnly.processCheckSchedules();

    dbCase('is offered again, and still goes out once', async () => {
      const id = await pendingJob('file', { createdAt: ago(3 * MINUTE) });
      await tick();
      const entry = await getBackupQueue().getJob(`backup-dispatch-${id}`);
      expect(entry?.data).toMatchObject({ jobId: id, ...tenant, configGeneration: expect.any(Number) });
      await tick();
      expect(await dispatch(id)).toEqual({ dispatched: true });
      expect(await dispatch(id)).toEqual({ dispatched: false });
      expect(relay.frames).toHaveLength(1);
    }, TIMEOUT);

    dbCase.each([
      ['a job that was just created', { createdAt: ago(30_000) }],
      ['a job older than 45 minutes', { createdAt: ago(46 * MINUTE) }],
      ['a job that a worker has taken', { createdAt: ago(3 * MINUTE), dispatchClaimedAt: ago(2 * MINUTE) }],
      ['a job that waits for its device', { createdAt: ago(3 * MINUTE), catchUpUntil: new Date(Date.now() + 60 * MINUTE) }],
      ['a backup started by hand, which has its own command', { createdAt: ago(3 * MINUTE), publishLeaseExpiresAt: new Date(Date.now() + 60 * MINUTE) }],
      ['a running job', { createdAt: ago(3 * MINUTE), status: 'running' as const }],
    ])('is not offered for %s', async (_name, row) => {
      const id = await pendingJob('file', row);
      await tick();
      expect(await offered(id)).toBe(false);
    }, TIMEOUT);

    dbCase('is not offered when its destination was edited since', async () => {
      const id = await pendingJob('file', { createdAt: ago(3 * MINUTE) });
      await getTestDb().update(backupConfigs).set({ updatedAt: ago(MINUTE) }).where(eq(backupConfigs.id, tenant.configId));
      await tick();
      expect(await offered(id)).toBe(false);
    }, TIMEOUT);

    /** Runs `change` when the sweep asks the queue about the job: after its selection, before its offer. */
    const whileQueueAnswers = (change: () => Promise<unknown>) => {
      const queue = getBackupQueue();
      const getJob = queue.getJob.bind(queue);
      const asked = vi.spyOn(queue, 'getJob').mockImplementation(async (id: string) => {
        const entry = await getJob(id);
        asked.mockRestore();
        await change();
        return entry;
      });
    };

    dbCase('is not offered when its destination is edited while the sweep runs', async () => {
      const id = await pendingJob('file', { createdAt: ago(3 * MINUTE) });
      whileQueueAnswers(() => getTestDb().update(backupConfigs)
        .set({ approvalGeneration: sql`${backupConfigs.approvalGeneration} + 1`, updatedAt: new Date() }).where(eq(backupConfigs.id, tenant.configId)));
      await tick();
      expect(await offered(id)).toBe(false);
      expect(await jobs()).toMatchObject([{ status: 'pending', errorLog: null }]);
    }, TIMEOUT);

    dbCase('is not offered when a worker takes the job while the sweep runs', async () => {
      const id = await pendingJob('file', { createdAt: ago(3 * MINUTE) });
      whileQueueAnswers(() => dispatch(id));
      await tick();
      expect(relay.frames).toHaveLength(1);
      expect(await offered(id)).toBe(false);
    }, TIMEOUT);

    dbCase.each([
      ['a scheduled job waits for its device', 'scheduled' as const, true],
      ['a job by hand does not', 'manual' as const, false],
    ])('%s', async (_name, type, waits) => {
      const [policy] = await getTestDb().insert(configurationPolicies).values({ orgId: tenant.orgId, name: 'Backup', status: 'inactive' }).returning();
      const [link] = await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'backup' }).returning();
      const featureLinkId = link!.id;
      vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce({
        featureLinkId, configId: tenant.configId, resolvedTimezone: 'UTC',
        settings: { schedule: { frequency: 'daily', time: '03:00', runMissedBackupsOnConnect: true } },
      } as never);
      const id = await pendingJob('file', { createdAt: ago(3 * MINUTE), type, featureLinkId });
      await tick();
      const entry = await getBackupQueue().getJob(`backup-dispatch-${id}`);
      expect(entry?.data).toMatchObject({ jobId: id });
      expect(!!(entry?.data as { catchUpUntil?: string }).catchUpUntil).toBe(waits);
      vi.mocked(resolveBackupConfigForDevice).mockReset();
    }, TIMEOUT);

    dbCase('is found behind 500 others that only wait their turn, with about one question to the queue for each', async () => {
      const waiting = Array.from({ length: 500 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      await getTestDb().insert(backupJobs).values(waiting.map((id) => ({
        id, ...tenant, status: 'pending' as const, backupMode: 'file' as const, modeTargets: { paths: ['C:\\Data'] }, createdAt: ago(10 * MINUTE),
      })));
      await getBackupQueue().addBulk(waiting.map((id) => ({
        name: 'dispatch-backup', data: { type: 'dispatch-backup' as const, jobId: id, ...tenant }, opts: { jobId: `backup-dispatch-${id}` },
      })));
      const lost = await pendingJob('file', { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', createdAt: ago(10 * MINUTE) });
      const asked = vi.spyOn(getBackupQueue(), 'getJob');
      await tick();
      expect(await offered(lost)).toBe(false);
      expect(asked.mock.calls.length).toBeLessThan(510);
      asked.mockRestore();
      await tick();
      expect(await offered(lost)).toBe(true);
    }, TIMEOUT);

    dbCase('is not offered while another entry of the queue still has it', async () => {
      const id = await pendingJob('file', { createdAt: ago(3 * MINUTE) });
      await getBackupQueue().add('dispatch-backup', { type: 'dispatch-backup', jobId: id, ...tenant }, { jobId: `backup-dispatch-${id}-capability-wait-2`, delay: MINUTE });
      await tick();
      expect(await offered(id)).toBe(false);
    }, TIMEOUT);
  });

  dbCase('that never went out after it was taken ends through the limit for waiting jobs', async () => {
    const id = await pendingJob('file', { createdAt: ago(61 * MINUTE), dispatchClaimedAt: ago(61 * MINUTE) });
    resetSignalRecordingWindowForTests(0);
    await withSystemDbAccessContext(() => reapStaleBackupJobs());
    expect((await jobs()).find((job) => job.id === id)).toMatchObject({ status: 'failed' });
  }, TIMEOUT);
});
