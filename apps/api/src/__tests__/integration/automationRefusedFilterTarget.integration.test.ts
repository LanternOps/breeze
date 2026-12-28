/**
 * A Job or a flow whose target is a filter on fields the device reports about
 * itself (hostname, tags, installed software), on REAL Postgres.
 *
 * The run never uses such a filter: the device would decide by its own report
 * whether something is run on it. What is proven here, through the real routes
 * and services: the run ends `failed` with the reason (it used to end
 * `completed` with 0 devices), saving or enabling one is refused by the field
 * names, and everything else about a Job or flow that already has one can still
 * be edited.
 *
 * Mocked: BullMQ producers and the event bus. All tenants are synthetic.
 */
import './setup';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { FlowDocumentV1 } from '@breeze/shared';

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

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { automationRuns, automations, deviceGroupMemberships, deviceGroups, flows } from '../../db/schema';
import { automationRoutes } from '../../routes/automations';
import { createAutomationRunRecord } from '../../services/automationRuntime';
import { executeResolveTargets } from '../../services/flows/builtins/resolveTargets';
import type { BuiltinContext } from '../../services/flows/builtins/types';
import { automationSourceDigest } from '../../services/flows/conversion/convertAutomation';
import { createConversion } from '../../services/flows/conversion/service';
import { saveDraftFlow } from '../../services/flows/service';
import { enableFlow } from '../../services/flows/versions';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { interactiveOrgAuth, orgContext } from './helpers/flowRls';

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

type Condition = { field: string; operator: string; value: unknown };
const filterOf = (...conditions: Condition[]) => ({ type: 'filter', filter: { operator: 'AND', conditions } });
const byHostname = filterOf({ field: 'hostname', operator: 'contains', value: 'host' });
const byOs = filterOf({ field: 'osType', operator: 'equals', value: 'windows' });

async function tenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const role = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
  await grantRolePermissions(role.id, PERMS);
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `rf-${randomUUID()}@filter.test` });
  await assignUserToOrganization(user.id, org.id, role.id);
  const device = await createDevice({ orgId: org.id, siteId: site!.id, hostname: 'host-one' });
  const asOrg = <T>(fn: (auth: ReturnType<typeof interactiveOrgAuth>) => Promise<T>) =>
    withDbAccessContext(orgContext(org.id, partner.id, user.id), () => fn(interactiveOrgAuth(org.id, partner.id, user, role.id)));
  const token = () => createAccessToken({
    mfa: true, aep: 1, mep: 1, partnerId: partner.id, sub: user.id, email: user.email, roleId: role.id, orgId: org.id, scope: 'organization', sid: randomUUID(),
  });
  return { partnerId: partner.id, orgId: org.id, deviceId: device.id, creatorId: user.id, asOrg, token };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

async function job(t: Tenant, values: Partial<typeof automations.$inferInsert> = {}) {
  const [row] = await system(() => db.insert(automations).values({
    orgId: t.orgId,
    name: `Filter ${randomUUID().slice(0, 6)}`,
    trigger: { type: 'manual' },
    conditions: byHostname,
    actions: [{ type: 'execute_command', command: 'Write-Output filter', shell: 'powershell', whenOffline: 'queue' }],
    onFailure: 'stop',
    createdBy: t.creatorId,
    ...values,
  } as typeof automations.$inferInsert).returning());
  return row!;
}
const jobRow = (id: string) => system(async () => (await db.select().from(automations).where(eq(automations.id, id)))[0]!);
const lastRun = (automationId: string) => system(async () =>
  (await db.select().from(automationRuns).where(eq(automationRuns.automationId, automationId)).orderBy(desc(automationRuns.startedAt)).limit(1))[0]!);

async function call(t: Tenant, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.route('/automations', automationRoutes);
  const res = await app.request(`/automations${path}`, {
    method,
    headers: { Authorization: `Bearer ${await t.token()}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe('a Job whose filter uses fields the device reports about itself (real Postgres)', () => {
  runDb.each([
    ['hostname', byHostname],
    ['tags', filterOf({ field: 'tags', operator: 'contains', value: 'server' })],
    ['software.installed', filterOf({ field: 'software.installed', operator: 'contains', value: 'Zip' })],
    ['hostname', { type: 'filter', filter: { operator: 'OR', conditions: [byOs.filter, byHostname.filter] } }],
  ])('a run ends failed and names %s', async (field, conditions) => {
    const t = await tenant();
    const row = await job(t, { conditions });

    const res = await call(t, 'POST', `/${row.id}/trigger`);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);

    const run = await lastRun(row.id);
    expect(run).toMatchObject({ status: 'failed', devicesTargeted: 0, targetDeviceIds: [] });
    expect(run.completedAt).not.toBeNull();
    const errors = (run.logs as Array<{ level: string; message: string }>).filter((l) => l.level === 'error').map((l) => l.message);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`(${field})`);
    expect(errors[0]).toContain('device group');
  }, 60_000);

  runDb('a filter on other fields runs as before', async () => {
    const t = await tenant();
    const row = await job(t, { conditions: byOs });
    const created = await system(() => createAutomationRunRecord({ automation: row, triggeredBy: 'test' }));
    expect(created.targetDeviceIds).toEqual([t.deviceId]);
    expect(await lastRun(row.id)).toMatchObject({ status: 'running', devicesTargeted: 1 });
  }, 60_000);

  runDb('a Job for all organizations fails once, not once per organization', async () => {
    const t = await tenant();
    await createOrganization({ partnerId: t.partnerId });
    const row = await job(t, { orgId: null, partnerId: t.partnerId });
    await system(() => createAutomationRunRecord({ automation: row, triggeredBy: 'test' }));
    const run = await lastRun(row.id);
    expect(run).toMatchObject({ status: 'failed', devicesTargeted: 0 });
    expect((run.logs as Array<{ level: string }>).filter((l) => l.level === 'error')).toHaveLength(1);
  }, 60_000);

  runDb('a Job for all organizations whose filter names one organization\'s group runs there, with a warning', async () => {
    const t = await tenant();
    await createOrganization({ partnerId: t.partnerId });
    const [group] = await system(() => db.insert(deviceGroups).values({ orgId: t.orgId, name: `G ${randomUUID()}`, type: 'static' }).returning());
    await system(() => db.insert(deviceGroupMemberships).values({ groupId: group!.id, deviceId: t.deviceId, orgId: t.orgId, addedBy: 'manual' } as typeof deviceGroupMemberships.$inferInsert));
    const row = await job(t, { orgId: null, partnerId: t.partnerId, conditions: filterOf({ field: 'groupId', operator: 'equals', value: group!.id }) });
    const created = await system(() => createAutomationRunRecord({ automation: row, triggeredBy: 'test' }));
    expect(created.targetDeviceIds).toEqual([t.deviceId]);
    const run = await lastRun(row.id);
    expect(run).toMatchObject({ status: 'running', devicesTargeted: 1 });
    expect((run.logs as Array<{ level: string; message: string }>).filter((l) => l.level === 'warning').map((l) => l.message))
      .toEqual([expect.stringContaining(group!.id)]);
  }, 60_000);

  runDb('saving a new one is refused by the field names, and nothing is stored', async () => {
    const t = await tenant();
    const res = await call(t, 'POST', '', {
      name: 'New', orgId: t.orgId, trigger: { type: 'manual' }, enabled: false,
      conditions: filterOf({ field: 'hostname', operator: 'contains', value: 'h' }, { field: 'tags', operator: 'contains', value: 'x' }),
      actions: [{ type: 'execute_command', command: 'Write-Output x', shell: 'powershell' }],
    });
    expect(res).toMatchObject({ status: 400, body: { code: 'TARGET_FILTER_REFUSED', fields: ['hostname', 'tags'] } });
    expect(res.body.error).toContain('(hostname, tags)');
    expect(await system(() => db.select().from(automations).where(eq(automations.orgId, t.orgId)))).toEqual([]);
  }, 60_000);

  runDb('one that already has it can be renamed, turned off and deleted, but not turned on', async () => {
    const t = await tenant();
    const row = await job(t);

    expect((await call(t, 'PATCH', `/${row.id}`, { name: 'Renamed' })).status).toBe(200);
    // The web form sends the whole Job back.
    const whole = await call(t, 'PUT', `/${row.id}`, { name: 'Renamed again', enabled: true, conditions: byHostname });
    expect(whole).toMatchObject({ status: 200, body: { name: 'Renamed again', warnings: [expect.stringContaining('(hostname)')] } });
    expect((await call(t, 'PATCH', `/${row.id}`, { enabled: false })).status).toBe(200);

    expect(await call(t, 'PATCH', `/${row.id}`, { enabled: true })).toMatchObject({ status: 400, body: { code: 'TARGET_FILTER_REFUSED', fields: ['hostname'] } });
    expect(await jobRow(row.id)).toMatchObject({ enabled: false, name: 'Renamed again' });
    // With a filter the run can use it goes on again.
    expect(await call(t, 'PATCH', `/${row.id}`, { enabled: true, conditions: byOs })).toMatchObject({ status: 200, body: { enabled: true } });

    expect((await call(t, 'DELETE', `/${row.id}`)).status).toBe(200);
  }, 60_000);

  runDb('it cannot be moved to Flows, and the finding names the field', async () => {
    const t = await tenant();
    const row = await job(t);
    const moved = await t.asOrg((auth) => createConversion(auth, row.id, { expectedSourceDigest: automationSourceDigest(row) }));
    expect(moved).toMatchObject({ ok: false, error: 'unconvertible' });
    expect((moved as { findings: unknown[] }).findings).toContainEqual(expect.objectContaining({ code: 'target_filter_refused', severity: 'blocker', detail: expect.stringContaining('hostname') }));
  }, 60_000);
});

describe('a flow whose target filter uses fields the device reports about itself (real Postgres)', () => {
  const document = (target: unknown, name = 'Filter flow'): FlowDocumentV1 => ({
    version: 1, name, trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'targets', tool: 'resolve_targets', input: { target } }],
  } as unknown as FlowDocumentV1);
  const flowRow = (id: string) => system(async () => (await db.select().from(flows).where(eq(flows.id, id)))[0]!);

  /** A flow stored before such a filter was refused. */
  async function storedFlow(t: Tenant) {
    const saved = await t.asOrg((auth) => saveDraftFlow(auth, { document: document(byOs), orgId: t.orgId }));
    if (!saved.saved) throw new Error(`saveDraftFlow refused: ${JSON.stringify(saved)}`);
    await system(() => db.update(flows).set({ definition: document(byHostname) as unknown as Record<string, unknown> }).where(eq(flows.id, saved.flow.id)));
    return saved.flow.id;
  }

  runDb('the step fails with the reason, and a filter on other fields resolves its devices', async () => {
    const t = await tenant();
    const ctx = {
      run: { id: randomUUID(), orgId: t.orgId, flowId: randomUUID() }, owner: { orgId: t.orgId, partnerId: t.partnerId }, auth: { partnerId: t.partnerId }, step: { id: 'targets' },
    } as unknown as BuiltinContext;
    const failed = await executeResolveTargets({ target: byHostname } as never, ctx);
    expect(failed).toMatchObject({ kind: 'failed', code: 'targets_unresolvable', policy: true, message: expect.stringContaining('(hostname)') });
    expect(await executeResolveTargets({ target: byOs } as never, ctx)).toMatchObject({ kind: 'completed', output: { dispatchedDeviceIds: [t.deviceId], count: 1 } });
  }, 60_000);

  runDb('saving a new one is refused', async () => {
    const t = await tenant();
    const res = await t.asOrg((auth) => saveDraftFlow(auth, { document: document(byHostname), orgId: t.orgId }));
    expect(res).toMatchObject({ saved: false, validation: { valid: false } });
    expect((res as { validation: { issues: unknown[] } }).validation.issues).toEqual([expect.objectContaining({
      code: 'target_filter_refused', severity: 'error', stepId: 'targets', pointer: '/steps/0/input/target', fields: ['hostname'], message: expect.stringContaining('(hostname)'),
    })]);
  }, 60_000);

  runDb('one that already has it can be renamed, but not enabled, until the filter is changed', async () => {
    const t = await tenant();
    const flowId = await storedFlow(t);

    const renamed = await t.asOrg((auth) => saveDraftFlow(auth, { flowId, document: document(byHostname, 'Renamed') }));
    expect(renamed).toMatchObject({ saved: true, validation: { valid: true, issues: [expect.objectContaining({ code: 'target_filter_refused', severity: 'warning' })] } });
    expect(await flowRow(flowId)).toMatchObject({ name: 'Renamed' });

    const enable = async () => t.asOrg(async (auth) => enableFlow(auth, flowId, { expectedVersion: (await flowRow(flowId)).definitionVersion, preApprovals: [] } as never));
    expect(await enable()).toMatchObject({ ok: false, validation: { issues: [expect.objectContaining({ code: 'target_filter_refused', severity: 'error' })] } });

    // A different filter of the same kind is a new one.
    const other = filterOf({ field: 'hostname', operator: 'contains', value: 'other' });
    expect(await t.asOrg((auth) => saveDraftFlow(auth, { flowId, document: document(other) }))).toMatchObject({ saved: false });

    expect(await t.asOrg((auth) => saveDraftFlow(auth, { flowId, document: document(byOs) }))).toMatchObject({ saved: true, validation: { issues: [] } });
    expect(await enable()).toMatchObject({ ok: true });
  }, 60_000);
});
