/**
 * A caught query failure in the playbook clean-up or in a playbook tool stays
 * with its own step: the statements after it work and the transaction around it
 * commits. Real PostgreSQL, because a mocked `db` cannot be aborted.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bull = vi.hoisted(() => ({ processor: undefined as undefined | ((job: unknown) => Promise<unknown>) }));
vi.mock('bullmq', async (importActual) => ({
  ...(await importActual<typeof import('bullmq')>()),
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) { bull.processor = processor; }
  },
}));
const recordRetentionRun = vi.hoisted(() => vi.fn());
vi.mock('../../services/retentionMetrics', async (importActual) => ({
  ...(await importActual<typeof import('../../services/retentionMetrics')>()),
  recordRetentionRun,
}));

import { db, withDbAccessContext } from '../../db';
import { devices, playbookDefinitions, playbookExecutions } from '../../db/schema';
import { createPlaybookRetentionWorker } from '../../jobs/playbookRetention';
import type { AuthContext } from '../../middleware/auth';
import { GENERIC_TOOL_ERROR_MESSAGE } from '../../services/aiToolErrors';
import type { AiTool } from '../../services/aiTools';
import { registerPlaybookTools } from '../../services/aiToolsPlaybooks';
import { clearStatementFaults, failStatementsOn, failWritesOn } from './caughtQueryFaults';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const SHOULD_RUN = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL_APP);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id });
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: 'host-1', osType: 'linux',
    osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
  }).returning({ id: devices.id });
  const [playbook] = await getTestDb().insert(playbookDefinitions).values({
    orgId: org.id, name: 'Free disk space', description: 'Synthetic', category: 'disk', steps: [], requiredPermissions: [],
  }).returning({ id: playbookDefinitions.id });
  return { orgId: org.id, userId: user.id, deviceId: device!.id, playbookId: playbook!.id };
}

beforeEach(() => {
  recordRetentionRun.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await clearStatementFaults();
});

describe.skipIf(!SHOULD_RUN)('clean-up of playbook runs when a step fails', () => {
  async function seedRuns() {
    const { orgId, deviceId, playbookId } = await seed();
    const base = { orgId, deviceId, playbookId, triggeredBy: 'alert' };
    const old = new Date(Date.now() - 100 * DAY);
    const stale = new Date(Date.now() - 3 * HOUR);
    const [oldRun, staleRun] = await getTestDb().insert(playbookExecutions).values([
      { ...base, status: 'completed', createdAt: old, updatedAt: old },
      { ...base, status: 'running', createdAt: stale, updatedAt: stale },
    ]).returning({ id: playbookExecutions.id });
    return async () => {
      const rows = await getTestDb().select({ id: playbookExecutions.id, status: playbookExecutions.status })
        .from(playbookExecutions).where(inArray(playbookExecutions.id, [oldRun!.id, staleRun!.id]));
      const statusOf = (id: string) => rows.find((row) => row.id === id)?.status ?? 'deleted';
      return { old: statusOf(oldRun!.id), stale: statusOf(staleRun!.id) };
    };
  }

  const runJob = () => {
    createPlaybookRetentionWorker();
    return bull.processor!({ id: 'job-1', name: 'cleanup', data: {} });
  };

  it('deletes the old runs and cancels the stale ones', async () => {
    const state = await seedRuns();
    await runJob();
    expect(await state()).toEqual({ old: 'deleted', stale: 'cancelled' });
    expect(recordRetentionRun).toHaveBeenCalledWith('playbook_retention', { incomplete: false });
  });

  it('still cancels the stale runs when the old ones cannot be deleted', async () => {
    const state = await seedRuns();
    await failWritesOn('playbook_executions', { ops: 'DELETE' });
    await expect(runJob()).resolves.toEqual({ durationMs: expect.any(Number) });
    expect(await state()).toEqual({ old: 'completed', stale: 'cancelled' });
    expect(recordRetentionRun).toHaveBeenCalledWith('playbook_retention', { incomplete: true });
  });

  it('keeps the old runs deleted when the stale ones cannot be cancelled', async () => {
    const state = await seedRuns();
    await failWritesOn('playbook_executions', { ops: 'UPDATE' });
    await expect(runJob()).resolves.toEqual({ durationMs: expect.any(Number) });
    expect(await state()).toEqual({ old: 'deleted', stale: 'running' });
    expect(recordRetentionRun).toHaveBeenCalledWith('playbook_retention', { incomplete: true });
  });

  it('fails the job, so that it is tried again, when both steps fail', async () => {
    const state = await seedRuns();
    await failWritesOn('playbook_executions', { ops: 'DELETE OR UPDATE' });
    await expect(runJob()).rejects.toThrow('[PlaybookRetention] Both prune and stale-cancel operations failed');
    expect(await state()).toEqual({ old: 'completed', stale: 'running' });
    expect(recordRetentionRun).not.toHaveBeenCalled();
  });
});

describe.skipIf(!SHOULD_RUN)('playbook tools when their query fails', () => {
  const tools = new Map<string, AiTool>();
  registerPlaybookTools(tools);

  it.each<[string, () => Promise<void>]>([
    ['list_playbooks', () => failStatementsOn('playbook_definitions')],
    ['execute_playbook', () => failWritesOn('playbook_executions', { ops: 'INSERT' })],
    ['get_playbook_history', () => failStatementsOn('playbook_executions')],
  ])('%s answers with its sentence and the request goes on', async (name, breakQuery) => {
    const { orgId, userId, deviceId, playbookId } = await seed();
    const auth = {
      principal: { kind: 'user_session' },
      user: { id: userId, email: 'operator@example.com', name: 'Operator', isPlatformAdmin: false },
      token: {} as AuthContext['token'],
      partnerId: null,
      orgId,
      scope: 'organization',
      accessibleOrgIds: [orgId],
      orgCondition: () => undefined,
      canAccessOrg: (candidate: string) => candidate === orgId,
    } as unknown as AuthContext;
    await breakQuery();

    const answer = await withDbAccessContext({ scope: 'organization', orgId, accessibleOrgIds: [orgId] }, async () => {
      const raw = await tools.get(name)!.handler({ deviceId, playbookId }, auth);
      await db.update(devices).set({ hostname: 'after-the-failure' }).where(eq(devices.id, deviceId));
      return JSON.parse(raw);
    });

    expect(answer).toEqual({ error: `${name} failed: ${GENERIC_TOOL_ERROR_MESSAGE}` });
    const [device] = await getTestDb().select({ hostname: devices.hostname }).from(devices).where(eq(devices.id, deviceId));
    expect(device!.hostname).toBe('after-the-failure');
  });
});
