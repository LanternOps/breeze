/**
 * Software deployments that wait for the maintenance window of each device
 * (`scheduleType: 'policy_window'`, #15460) through the routes: the create, the
 * reads, cancel and retry, as a person uses them. The first part holds what the
 * other schedules answer.
 *
 * Real Postgres (breeze_app, forced RLS), real Redis, the real auth middleware.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareDeploymentPolicyWindowCreate.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const pushes = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  dispatchCommandToAgent: async (_agentId: string, frame: { id: string }) => {
    pushes.sent.push(frame.id);
    return { status: 'sent' };
  },
}));

import { auditLogs, deploymentResults, deviceCommands, devices, maintenanceWindows, organizationUsers, softwareDeployments } from '../../db/schema';
import { softwareRoutes } from '../../routes/software';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, assignUserToPartner, createDevice, createRole, createUser, grantRolePermissions } from './db-utils';
import { createPolicyWindowDeployment, seedWindowOrganizations, type WindowOrganization } from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const app = new Hono().route('/software', softwareRoutes);

let partnerId: string;
let first: WindowOrganization;
let second: WindowOrganization;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first, second } = await seedWindowOrganizations());
  pushes.sent = [];
});

type Json = Record<string, any>;
type Answer = { status: number; body: Json };

/** A signed-in person: of the whole first organization, of some of its sites, or of the partner. */
async function person(over: { siteIds?: string[]; permissions?: Array<{ resource: string; action: string }>; mfa?: boolean; scope?: 'organization' | 'partner' } = {}) {
  const scope = over.scope ?? 'organization';
  const ofOrg = scope === 'organization';
  const user = await createUser({ partnerId, orgId: ofOrg ? first.orgId : null });
  const role = await createRole({ scope, ...(ofOrg ? { orgId: first.orgId } : { partnerId }) });
  await grantRolePermissions(role.id, over.permissions ?? [{ resource: '*', action: '*' }]);
  if (ofOrg) {
    await assignUserToOrganization(user.id, first.orgId, role.id);
    if (over.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: over.siteIds }).where(eq(organizationUsers.userId, user.id));
  } else {
    await assignUserToPartner(user.id, partnerId, role.id, 'all');
  }
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: ofOrg ? first.orgId : null, partnerId, scope,
    mfa: over.mfa ?? true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const send = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<Answer> => {
    const res = await app.request(`/software/deployments${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : { error: text } };
  };
  return { userId: user.id, get: (path: string) => send('GET', path), post: (path: string, body: unknown = {}) => send('POST', path, body) };
}

const device = async (site: 0 | 1 = 0, over: Partial<typeof devices.$inferInsert> = {}) => {
  const { id } = await createDevice({ orgId: first.orgId, siteId: first.siteIds[site] });
  if (Object.keys(over).length > 0) await getTestDb().update(devices).set(over).where(eq(devices.id, id));
  return id;
};
const rowsOf = (deploymentId: string) =>
  getTestDb().select().from(deploymentResults).where(eq(deploymentResults.deploymentId, deploymentId)).orderBy(asc(deploymentResults.deviceId));
const commandsOf = (deviceIds: string[]) => getTestDb().select().from(deviceCommands).where(inArray(deviceCommands.deviceId, deviceIds));
const deploymentsOf = (orgId: string) => getTestDb().select().from(softwareDeployments).where(eq(softwareDeployments.orgId, orgId));
/** The audit entry of a request is written after its answer. */
const auditOf = (action: string, resourceId: string) => vi.waitFor(async () => {
  const [entry] = await getTestDb().select().from(auditLogs).where(and(eq(auditLogs.action, action), eq(auditLogs.resourceId, resourceId)));
  expect(entry).toBeDefined();
  return entry!.details as Json;
}, { timeout: 5_000, interval: 50 });

const install = (over: Json): Json => ({
  name: 'Reader', softwareVersionId: first.versionId, deploymentType: 'install', targetType: 'devices', scheduleType: 'immediate', ...over,
});

// ── Today: the other schedules ──────────────────────────────────────────────

describe('the other schedules answer what they always did', () => {
  const ROW_KEYS = [
    'agentStage', 'agentStageAt', 'completedAt', 'deploymentId', 'deviceCommandId', 'deviceDisplayName', 'deviceId', 'errorMessage', 'exitCode',
    'hostname', 'id', 'output', 'queuedOffline', 'restorePoint', 'retryCount', 'sentAt', 'startedAt', 'status',
  ];
  const maintenanceWindow = async (over: Partial<typeof maintenanceWindows.$inferInsert> = {}) => (await getTestDb().insert(maintenanceWindows).values({
    orgId: first.orgId, name: 'Window', targetType: 'all', status: 'scheduled',
    startTime: new Date(Date.now() + HOUR), endTime: new Date(Date.now() + 3 * HOUR), ...over,
  }).returning({ id: maintenanceWindows.id }))[0]!.id;
  const noWindowColumns = { windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null, dispatchedAt: null, cancelRequestedAt: null };

  runDb('the results read: fields, order, totals, and a row in each state', async () => {
    const { deploymentId, rows } = await createPolicyWindowDeployment({
      org: first, rows: ['waiting', 'queued', 'handed_over', 'completed', 'failed', 'cancelled'],
    });
    await getTestDb().update(softwareDeployments).set({ scheduleType: 'immediate' }).where(eq(softwareDeployments.id, deploymentId));
    await getTestDb().update(deploymentResults).set(noWindowColumns).where(eq(deploymentResults.deploymentId, deploymentId));
    // The order is by name, not by creation.
    for (const [at, { deviceId }] of rows.entries()) await getTestDb().update(devices).set({ hostname: `pc-${9 - at}` }).where(eq(devices.id, deviceId));
    const handed = rows[2]!;
    await getTestDb().update(deviceCommands).set({ progressStage: 'installing', progressAt: new Date() }).where(eq(deviceCommands.id, handed.commandId!));

    const { get } = await person();
    const { status, body } = await get(`/${deploymentId}/results`);
    expect(status).toBe(200);
    expect(body.total).toBe(6);
    expect(body.data.map((row: Json) => row.hostname)).toEqual(['pc-4', 'pc-5', 'pc-6', 'pc-7', 'pc-8', 'pc-9']);
    for (const row of body.data) expect(Object.keys(row).sort()).toEqual(ROW_KEYS);
    const [cancelled, failed, completed, handedOver, queued, pending] = body.data;
    expect(cancelled).toMatchObject({ status: 'cancelled', queuedOffline: false, sentAt: null });
    expect(failed).toMatchObject({ status: 'failed', exitCode: 1, errorMessage: 'installer failed', sentAt: expect.any(String) });
    expect(completed).toMatchObject({ status: 'completed', exitCode: 0 });
    expect(handedOver).toMatchObject({ status: 'pending', queuedOffline: false, sentAt: expect.any(String), agentStage: 'installing', agentStageAt: expect.any(String) });
    expect(queued).toMatchObject({ status: 'pending', queuedOffline: true, sentAt: null, agentStage: null });
    expect(pending).toMatchObject({ status: 'pending', queuedOffline: false, deviceCommandId: null, restorePoint: null, retryCount: 0 });

    expect((await get(`/${deploymentId}/results?limit=2&offset=1`)).body).toEqual({ data: [failed, completed], total: 6 });
    expect((await get(`/${deploymentId}/results?status=pending`)).body).toEqual({ data: [handedOver, queued, pending], total: 3 });
    const counts = { pending: 3, inProgress: 0, completed: 1, failed: 1, cancelled: 1, total: 6 };
    expect((await get(`/${deploymentId}`)).body.data).toMatchObject({ status: 'completed_with_errors' });
    expect((await get(`/${deploymentId}`)).body.data.counts).toEqual(counts);
  });

  runDb('a create with a window id waits for that window, and its refusals stay', async () => {
    const { post, get } = await person();
    const target = await device();
    const windowId = await maintenanceWindow();
    const create = (over: Json) => post('', install({ scheduleType: 'maintenance', targetIds: [target], ...over }));

    const made = await create({ maintenanceWindowId: windowId });
    expect(made.status).toBe(201);
    expect(Object.keys(made.body)).toEqual(['data']);
    expect(made.body.data).toMatchObject({ scheduleType: 'maintenance', maintenanceWindowId: windowId, dispatchedAt: null, targetIds: [target] });
    expect(await rowsOf(made.body.data.id)).toMatchObject([{ deviceId: target, status: 'pending', deviceCommandId: null, ...noWindowColumns }]);
    expect(await commandsOf([target])).toEqual([]);
    expect(await auditOf('software.deployment.create', made.body.data.id)).toEqual({ deploymentType: 'install', targetType: 'devices', deviceCount: 1 });
    expect((await get('?scheduleType=maintenance')).body.data).toMatchObject([{ id: made.body.data.id }]);

    const before = (await deploymentsOf(first.orgId)).length;
    const [foreign] = await getTestDb().insert(maintenanceWindows).values({
      orgId: second.orgId, name: 'Window', targetType: 'all', status: 'scheduled', startTime: new Date(), endTime: new Date(Date.now() + HOUR),
    }).returning({ id: maintenanceWindows.id });
    expect((await create({})).status).toBe(400);
    expect(await create({ maintenanceWindowId: foreign!.id })).toEqual({ status: 400, body: { error: 'Maintenance window not found in this organization' } });
    expect(await create({ maintenanceWindowId: await maintenanceWindow({ status: 'cancelled' }) }))
      .toEqual({ status: 400, body: { error: 'Maintenance window is cancelled. Choose a window that is still scheduled.' } });
    expect(await create({ maintenanceWindowId: await maintenanceWindow({ startTime: new Date(Date.now() - 2 * HOUR), endTime: new Date(Date.now() - HOUR) }) }))
      .toEqual({ status: 400, body: { error: "Maintenance window has already ended. A deployment uses the window's own start and end time, not its later occurrences." } });
    expect((await deploymentsOf(first.orgId)).length).toBe(before);
  });

  runDb('an immediate create queues the install, a scheduled one waits for its time', async () => {
    const { post } = await person();
    const target = await device();
    const now = await post('', install({ targetIds: [target] }));
    expect(now.status).toBe(201);
    expect(Object.keys(now.body)).toEqual(['data']);
    const [command] = await commandsOf([target]);
    expect(command).toMatchObject({ type: 'software_install' });
    expect(await rowsOf(now.body.data.id)).toMatchObject([{ deviceCommandId: command!.id, ...noWindowColumns }]);

    const later = await post('', install({ targetIds: [target], scheduleType: 'scheduled', scheduledAt: new Date(Date.now() + DAY).toISOString() }));
    expect(later.status).toBe(201);
    expect(Object.keys(later.body)).toEqual(['data']);
    expect(await rowsOf(later.body.data.id)).toMatchObject([{ deviceCommandId: null, ...noWindowColumns }]);
    expect(await commandsOf([target])).toHaveLength(1);
  });
});
