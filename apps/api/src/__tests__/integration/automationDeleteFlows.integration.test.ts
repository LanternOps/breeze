/**
 * Deleting a Job that was moved to Flows and moved back, on REAL Postgres
 * through the real DELETE /automations/:id.
 *
 * A moved-back Job leaves its flow `enabled`; only the conversion ledger row
 * keeps that flow from starting anything. The ledger row goes with the Job
 * (ON DELETE CASCADE), so the delete itself has to turn the flow off. What only
 * a database can show: the cascade, the admission of `createFlowRun` before and
 * after, and that the switched and the shadow states are left as they are.
 *
 * Mocked: BullMQ producers, the event bus and the flow-run slice enqueue. All
 * tenants are synthetic.
 */
import './setup';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { ConversionSwitchRequest } from '@breeze/shared';

vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (_name: string, _data: Record<string, unknown>, opts?: { jobId?: string }) => ({ id: opts?.jobId ?? randomUUID() });
    close = async () => undefined;
  },
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  isRedisAvailable: () => true,
  getBullMQConnection: () => ({}),
}));
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => randomUUID()),
}));
vi.mock('../../jobs/flowRunQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/flowRunQueue')>()),
  enqueueFlowRunSlice: vi.fn(async () => 'job'),
}));

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { auditLogs, automations, flowAutomationConversions, flowRuns, flows } from '../../db/schema';
import { automationRoutes } from '../../routes/automations';
import { deleteAutomation } from '../../services/automationDelete';
import { automationSourceDigest } from '../../services/flows/conversion/convertAutomation';
import { revertConversion } from '../../services/flows/conversion/revert';
import { createConversion } from '../../services/flows/conversion/service';
import { switchConversion } from '../../services/flows/conversion/switch';
import { createFlowRun, startManualRun } from '../../services/flows/runService';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { interactiveOrgAuth, interactivePartnerAuth, orgContext, partnerContext } from './helpers/flowRls';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const savedFlowsEnabled = process.env.FLOWS_ENABLED;
beforeAll(() => { process.env.FLOWS_ENABLED = 'true'; });
afterAll(() => {
  if (savedFlowsEnabled === undefined) delete process.env.FLOWS_ENABLED;
  else process.env.FLOWS_ENABLED = savedFlowsEnabled;
});

const system = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const PERMS = [
  { resource: 'automations', action: 'read' },
  { resource: 'automations', action: 'write' },
  { resource: 'scripts', action: 'read' },
  { resource: 'scripts', action: 'write' },
  { resource: 'scripts', action: 'execute' },
  { resource: 'devices', action: 'read' },
];

async function tenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const orgRole = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
  await grantRolePermissions(orgRole.id, PERMS);
  const partnerRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(partnerRole.id, PERMS);
  const orgUser = await createUser({ partnerId: partner.id, orgId: org.id, email: `df-org-${randomUUID()}@delete.test` });
  await assignUserToOrganization(orgUser.id, org.id, orgRole.id);
  const partnerUser = await createUser({ partnerId: partner.id, email: `df-partner-${randomUUID()}@delete.test` });
  await assignUserToPartner(partnerUser.id, partner.id, partnerRole.id, 'all');
  const device = await createDevice({ orgId: org.id, siteId: site!.id });

  const asOrg = <T>(fn: (auth: ReturnType<typeof interactiveOrgAuth>) => Promise<T>) =>
    withDbAccessContext(orgContext(org.id, partner.id, orgUser.id), () => fn(interactiveOrgAuth(org.id, partner.id, orgUser, orgRole.id)));
  const asPartner = <T>(fn: (auth: ReturnType<typeof interactivePartnerAuth>) => Promise<T>) =>
    withDbAccessContext(partnerContext(partner.id, [org.id], partnerUser.id), () =>
      fn(interactivePartnerAuth(partner.id, [org.id], partnerUser, 'all', partnerRole.id)));

  const claims = { mfa: true, aep: 1, mep: 1, partnerId: partner.id };
  const tokenOf = {
    organization: () => createAccessToken({ ...claims, sub: orgUser.id, email: orgUser.email, roleId: orgRole.id, orgId: org.id, scope: 'organization', sid: randomUUID() }),
    partner: () => createAccessToken({ ...claims, sub: partnerUser.id, email: partnerUser.email, roleId: partnerRole.id, orgId: null, scope: 'partner', sid: randomUUID() }),
  };
  return { partnerId: partner.id, orgId: org.id, deviceId: device.id, creatorId: orgUser.id, asOrg, asPartner, tokenOf };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;
type AutomationRow = typeof automations.$inferSelect;

async function job(t: Tenant, values: Partial<typeof automations.$inferInsert> = {}): Promise<AutomationRow> {
  const [row] = await system(() => db.insert(automations).values({
    orgId: t.orgId,
    name: `Delete ${randomUUID().slice(0, 6)}`,
    trigger: { type: 'schedule', cronExpression: '0 3 * * *', timezone: 'UTC' },
    conditions: { type: 'devices', deviceIds: [t.deviceId] },
    actions: [{ type: 'execute_command', command: 'Write-Output delete', shell: 'powershell', whenOffline: 'queue' }],
    onFailure: 'stop',
    createdBy: t.creatorId,
    ...values,
  } as typeof automations.$inferInsert).returning());
  return row!;
}

const SWITCH: ConversionSwitchRequest = {
  expectedFlowVersion: 1, preApprovals: [], acceptScopeWidening: true, acceptDelegatorLifecycle: true, acknowledgeDivergence: false,
};
const as = <T>(t: Tenant, row: AutomationRow, fn: Parameters<Tenant['asOrg']>[0]): Promise<T> =>
  (row.orgId ? t.asOrg(fn) : t.asPartner(fn as never)) as Promise<T>;

/** A Job moved to Flows as far as asked: compared only, live on the flow, or moved back. */
async function moved(t: Tenant, row: AutomationRow, to: 'shadow' | 'switched' | 'reverted') {
  const created = await as<Awaited<ReturnType<typeof createConversion>>>(t, row, (auth) =>
    createConversion(auth, row.id, { expectedSourceDigest: automationSourceDigest(row) }));
  if (!created.ok) throw new Error(`createConversion refused: ${JSON.stringify(created)}`);
  const c = { conversionId: created.conversion.id, flowId: created.conversion.flowId };
  if (to === 'shadow') return c;
  await system(() => db.update(flowAutomationConversions).set({
    shadowRuns: 5, shadowDivergences: 0, shadowStartedAt: new Date(Date.now() - 8 * 86_400_000),
  }).where(eq(flowAutomationConversions.id, c.conversionId)));
  const live = await as<Awaited<ReturnType<typeof switchConversion>>>(t, row, (auth) => switchConversion(auth, c.conversionId, SWITCH));
  if (!live.ok) throw new Error(`switchConversion refused: ${JSON.stringify(live)}`);
  if (to === 'reverted') await moveBack(t, row, c.conversionId);
  return c;
}
async function moveBack(t: Tenant, row: AutomationRow, conversionId: string) {
  const back = await as<Awaited<ReturnType<typeof revertConversion>>>(t, row, (auth) => revertConversion(auth, conversionId));
  if (!back.ok) throw new Error(`revertConversion refused: ${JSON.stringify(back)}`);
}

async function remove(t: Tenant, automationId: string, who: 'organization' | 'partner' = 'organization') {
  const app = new Hono();
  app.route('/automations', automationRoutes);
  const res = await app.request(`/automations/${automationId}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${await t.tokenOf[who]()}` },
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

const flowRow = (id: string) => system(async () => (await db.select().from(flows).where(eq(flows.id, id)))[0]!);
const runRow = (id: string) => system(async () => (await db.select().from(flowRuns).where(eq(flowRuns.id, id)))[0]!);
const jobRow = (id: string) => system(async () => (await db.select().from(automations).where(eq(automations.id, id)))[0]);
const ledgerOf = (automationId: string) => system(() =>
  db.select().from(flowAutomationConversions).where(eq(flowAutomationConversions.automationId, automationId)));

/** What the schedule of the flow would start next. */
const scheduledRun = (t: Tenant, flowId: string, day = '01') => createFlowRun({
  flowId, orgId: t.orgId, scope: { firedAt: new Date().toISOString() }, inputs: {},
  triggerKind: 'schedule', dedupeKey: `schedule:2027-02-${day}T03:00`,
});

async function disableAudits(flowId: string) {
  for (let i = 0; i < 40; i += 1) {
    const rows = await system(() => db.select().from(auditLogs).where(and(eq(auditLogs.resourceId, flowId), eq(auditLogs.action, 'flow.disable'))));
    if (rows.length > 0) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
  return [];
}

describe('deleting a Job that was moved to Flows (real Postgres)', () => {
  runDb('moved back, then deleted: its flow is turned off and starts nothing', async () => {
    const t = await tenant();
    const row = await job(t);
    const c = await moved(t, row, 'reverted');
    // Before the delete the ledger row alone keeps the flow from starting.
    expect(await flowRow(c.flowId)).toMatchObject({ status: 'enabled' });
    expect(await scheduledRun(t, c.flowId)).toEqual({ created: false, reason: 'flow_conversion_reverted' });

    const res = await remove(t, row.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await jobRow(row.id)).toBeUndefined();
    expect(await ledgerOf(row.id)).toEqual([]);

    expect(await scheduledRun(t, c.flowId)).toEqual({ created: false, reason: 'not_enabled' });
    const flow = await flowRow(c.flowId);
    expect(flow).toMatchObject({ status: 'disabled', enabledPublicationSeq: null });
    expect(res.body).toEqual({ success: true, disabledFlows: [{ id: c.flowId, name: flow.name }] });

    const audits = await disableAudits(c.flowId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      orgId: t.orgId, actorId: t.creatorId, resourceName: flow.name,
      details: { reason: 'job_deleted', automationId: row.id, conversionId: c.conversionId, previousStatus: 'enabled' },
    });
  }, 60_000);

  runDb('every flow the Job ever left behind is turned off, and no other flow', async () => {
    const t = await tenant();
    const row = await job(t);
    const first = await moved(t, row, 'reverted');
    const second = await moved(t, (await jobRow(row.id))!, 'reverted');
    const other = await moved(t, await job(t), 'switched');
    expect(second.flowId).not.toBe(first.flowId);

    const res = await remove(t, row.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body.disabledFlows as Array<{ id: string }>).map((f) => f.id).sort()).toEqual([first.flowId, second.flowId].sort());
    for (const flowId of [first.flowId, second.flowId]) expect(await flowRow(flowId)).toMatchObject({ status: 'disabled' });
    expect(await flowRow(other.flowId)).toMatchObject({ status: 'enabled' });
    expect(await scheduledRun(t, other.flowId)).toMatchObject({ created: true });
  }, 60_000);

  runDb('a Job for all organizations: its flow is turned off', async () => {
    const t = await tenant();
    const row = await job(t, { orgId: null, partnerId: t.partnerId, conditions: { type: 'all' } });
    const c = await moved(t, row, 'reverted');
    const res = await remove(t, row.id, 'partner');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await flowRow(c.flowId)).toMatchObject({ status: 'disabled' });
    expect(await scheduledRun(t, c.flowId)).toEqual({ created: false, reason: 'not_enabled' });
    expect((await disableAudits(c.flowId))[0]).toMatchObject({ orgId: null, partnerId: t.partnerId });
  }, 60_000);

  runDb('a run that is working goes on; one that had not started, or waits, ends', async () => {
    const t = await tenant();
    const row = await job(t, { trigger: { type: 'manual' } });
    const c = await moved(t, row, 'switched');
    const start = async (status: 'queued' | 'running' | 'waiting') => {
      const started = await t.asOrg((auth) => startManualRun(auth, c.flowId, { inputs: {} }, 'ui'));
      if (!started.ok) throw new Error(`startManualRun refused: ${JSON.stringify(started)}`);
      if (status !== 'queued') {
        await system(() => db.update(flowRuns).set({
          status, startedAt: new Date(),
          ...(status === 'running' ? { leaseToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 600_000) } : { wakeAt: new Date(Date.now() + 600_000) }),
        }).where(eq(flowRuns.id, started.runId)));
      }
      return started.runId;
    };
    const working = await start('running');
    const waiting = await start('waiting');
    const queued = await start('queued');
    await moveBack(t, row, c.conversionId);

    const res = await remove(t, row.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await runRow(working)).toMatchObject({ status: 'running', cancelRequestedAt: null });
    for (const id of [waiting, queued]) expect(await runRow(id)).toMatchObject({ status: 'cancelled', errorCode: 'flow_disabled' });
  }, 60_000);

  runDb('still running as a flow: the delete is refused and the flow goes on', async () => {
    const t = await tenant();
    const row = await job(t);
    const c = await moved(t, row, 'switched');
    expect(await remove(t, row.id)).toEqual({ status: 409, body: { error: 'automation_converted', flowId: c.flowId } });
    expect(await jobRow(row.id)).toBeDefined();
    expect(await flowRow(c.flowId)).toMatchObject({ status: 'enabled' });
    expect(await scheduledRun(t, c.flowId)).toMatchObject({ created: true });
  }, 60_000);

  runDb('moved to Flows after the caller read it: nothing is deleted and the flow goes on', async () => {
    const t = await tenant();
    const row = await job(t);
    const c = await moved(t, row, 'switched');
    // The route refuses a moved Job it reads; this is the check under the lock behind it.
    expect(await t.asOrg((auth) => deleteAutomation(auth, row.id))).toEqual({ deleted: false });
    expect(await jobRow(row.id)).toBeDefined();
    expect(await flowRow(c.flowId)).toMatchObject({ status: 'enabled' });
  }, 60_000);

  runDb('only compared so far: the draft stays a draft', async () => {
    const t = await tenant();
    const row = await job(t);
    const c = await moved(t, row, 'shadow');
    const before = await flowRow(c.flowId);
    expect(before.status).toBe('draft');
    expect(await remove(t, row.id)).toEqual({ status: 200, body: { success: true, disabledFlows: [] } });
    expect(await flowRow(c.flowId)).toEqual(before);
  }, 60_000);

  runDb('never moved to Flows: deleted as before', async () => {
    const t = await tenant();
    const row = await job(t);
    expect(await remove(t, row.id)).toEqual({ status: 200, body: { success: true, disabledFlows: [] } });
    expect(await jobRow(row.id)).toBeUndefined();
  }, 60_000);
});
