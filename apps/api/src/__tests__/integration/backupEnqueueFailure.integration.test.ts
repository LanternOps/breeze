// A backup job whose queue entry could not be made is failed only while it still
// waits. The regular pass can have dispatched it by then (jobs/backupDispatchSweep.ts),
// and that backup keeps its state. Real routes, scheduler and Postgres; the
// queue call is the only thing replaced.
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => ({ enqueue: vi.fn(async (_jobId: string) => undefined as unknown) }));
vi.mock('../../jobs/backupEnqueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/backupEnqueue')>()),
  enqueueBackupDispatch: queue.enqueue,
}));
vi.mock('../../services/featureConfigResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/featureConfigResolver')>()),
  resolveAllBackupAssignedDevices: vi.fn(),
  resolveBackupConfigForDevice: vi.fn(),
}));

import { backupConfigs, backupJobs, configPolicyBackupSettings, configPolicyFeatureLinks, configurationPolicies, devices } from '../../db/schema';
import { __testOnly } from '../../jobs/backupWorker';
import { backupRoutes } from '../../routes/backup';
import { registerBackupTools } from '../../services/aiToolsBackup';
import type { AiTool } from '../../services/aiTools';
import { resolveAllBackupAssignedDevices, resolveBackupConfigForDevice } from '../../services/featureConfigResolver';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const readJob = async (id: string) => (await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, id)))[0]!;
const patchJob = (id: string, row: Partial<typeof backupJobs.$inferInsert>) => getTestDb().update(backupJobs).set(row).where(eq(backupJobs.id, id));

describe('a backup job whose queue entry could not be made', () => {
  let env: TestEnvironment;
  let deviceId: string;
  let configId: string;

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization', sessionWithSecondFactor: true });
    const orgId = env.organization.id;
    deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId));
    configId = (await getTestDb().insert(backupConfigs).values({ orgId, name: 'Primary', type: 'file', provider: 'local', providerConfig: {} }).returning())[0]!.id;
    const [policy] = await getTestDb().insert(configurationPolicies).values({ orgId, name: 'Backup', status: 'active' }).returning();
    const [link] = await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'backup' }).returning();
    const schedule = { frequency: 'daily', time: new Date().toISOString().slice(11, 16) };
    await getTestDb().insert(configPolicyBackupSettings).values({ featureLinkId: link!.id, orgId, schedule });
    const assigned = {
      deviceId, configId, featureLinkId: link!.id, selectionSpecs: null, selectionError: null, resolvedTimezone: 'UTC',
      settings: { schedule, backupProfileId: null, backupMode: 'file' },
    };
    vi.mocked(resolveAllBackupAssignedDevices).mockReset().mockResolvedValue([assigned] as never);
    vi.mocked(resolveBackupConfigForDevice).mockReset().mockResolvedValue(assigned as never);
    queue.enqueue.mockReset();
  });

  const post = async (path: string) => {
    const app = new Hono();
    app.route('/api/v1/backup', backupRoutes);
    return app.request(`/api/v1/backup${path}`, { method: 'POST', headers: { Authorization: `Bearer ${env.token}` } });
  };
  const byTool = async () => {
    const tools = new Map<string, AiTool>();
    registerBackupTools(tools);
    const { withDbAccessContext } = await import('../../db');
    const orgId = env.organization.id;
    const auth = {
      scope: 'organization', orgId, accessibleOrgIds: [orgId], partnerId: env.partner.id, user: { id: env.user.id, email: env.user.email },
      orgCondition: (column: Parameters<typeof eq>[0]) => eq(column, orgId), canAccessOrg: (id: string) => id === orgId,
    };
    return withDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () => tools.get('trigger_backup')!.handler({ deviceId, configId }, auth as never));
  };
  const starts: Array<[string, () => Promise<unknown>]> = [
    ['run all', () => post('/jobs/run-all')],
    ['a run of one device', () => post(`/jobs/run/${deviceId}`)],
    ['the scheduler', () => __testOnly.processCheckSchedules()],
    ['the assistant', byTool],
  ];

  /** The queue refuses the entry; `meanwhile` happens to the job before that is written down. */
  async function refusedEntry(start: () => Promise<unknown>, meanwhile: Partial<typeof backupJobs.$inferInsert> | null) {
    let jobId = '';
    queue.enqueue.mockImplementation(async (id: string) => {
      jobId = id;
      if (meanwhile) await patchJob(id, meanwhile);
      throw new Error('Redis unavailable');
    });
    const answer = await start();
    expect(jobId, answer instanceof Response ? await answer.text() : JSON.stringify(answer)).not.toBe('');
    return readJob(jobId);
  }

  it.each(starts)('is failed while it still waits: %s', async (_name, start) => {
    expect(await refusedEntry(start, null)).toMatchObject({ status: 'failed', completedAt: expect.any(Date) });
  });

  describe.each([
    ['a worker has taken', { dispatchClaimedAt: new Date() }],
    ['runs', { status: 'running' as const, dispatchClaimedAt: new Date() }],
    ['has finished', { status: 'completed' as const, dispatchClaimedAt: new Date(), snapshotId: randomUUID() }],
  ])('keeps its state when it is one that %s by then', (_state, meanwhile) => {
    it.each(starts)('%s', async (_name, start) => {
      expect(await refusedEntry(start, meanwhile)).toMatchObject({ errorLog: null, completedAt: null, status: 'pending', ...meanwhile });
    });
  });
});
