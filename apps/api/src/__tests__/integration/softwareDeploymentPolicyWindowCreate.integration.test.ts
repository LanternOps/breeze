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
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const pushes = vi.hoisted(() => ({ sent: [] as string[] }));
/** The devices of each read of the windows. */
const windowReads = vi.hoisted(() => ({ of: [] as Array<readonly string[]> }));
vi.mock('../../services/deviceWindows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceWindows')>();
  return {
    ...actual,
    readDeviceWindows: (...args: Parameters<typeof actual.readDeviceWindows>) => {
      windowReads.of.push(args[0]);
      return actual.readDeviceWindows(...args);
    },
  };
});
/** What the check of the running servers says. Null: the real check, on real Redis. */
const servers = vi.hoisted(() => ({ ready: { ok: true } as object | null }));
vi.mock('../../services/serverFeatures', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/serverFeatures')>();
  return { ...actual, serverFeatureReady: async (feature: 'policy_window') => servers.ready ?? actual.serverFeatureReady(feature) };
});
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  dispatchCommandToAgent: async (_agentId: string, frame: { id: string }) => {
    pushes.sent.push(frame.id);
    return { status: 'sent' };
  },
}));

import { Worker } from 'bullmq';
import type { PolicyWindowPreview } from '@breeze/shared';
import { withSystemDbAccessContext } from '../../db';
import {
  auditLogs, configPolicyFeatureLinks, configPolicyMaintenanceSettings, configurationPolicies, deploymentResults, deviceCommands, deviceGroupMemberships,
  deviceGroups, devices, maintenanceWindows, organizationUsers, softwareCatalog, softwareDeployments, softwareInstallMethods, softwareVersions,
} from '../../db/schema';
import { OUTCOME_UNKNOWN, sweepPolicyWindowRows } from '../../jobs/policyWindowRowSweep';
import { NO_WINDOW_REACHED, OPENS_AFTER_THE_WAIT, runPolicyWindowStep } from '../../jobs/policyWindowStarts';
import { reapStaleSoftwareInstallCommands } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { softwareRoutes } from '../../routes/software';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { encodeInstanceRecord, instanceOwnerKey, registerInstance } from '../../services/instanceRegistry';
import { createAccessToken } from '../../services/jwt';
import { getBullMQConnection, getRedis } from '../../services/redis';
import { FEATURE_QUEUES, featureWorkerName, noteFeatureSupport, readFeatureSupport } from '../../services/serverFeatures';
import { fingerprintSoftwareVersionDependency } from '../../services/softwareDependencyIdentity';
import {
  assignUserToOrganization, assignUserToPartner, createDevice, createRole, createUser, deviceAgentId, grantRolePermissions,
} from './db-utils';
import {
  createPolicyWindowDeployment, createWindowPolicy, openWindowSettings, seedWindowOrganizations, type WindowOrganization,
} from './policyWindowDeployment.fixtures';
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
  servers.ready = { ok: true };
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

// ── Windows, and what the servers and the devices do ────────────────────────

type Settings = NonNullable<Parameters<typeof createWindowPolicy>[0]['settings']>;
const ago = (ms: number) => new Date(Date.now() - ms);
const ahead = (ms: number) => new Date(Date.now() + ms);
/** `hours` from this moment on, which the settings keep in UTC and to the second. */
const daily = (from: Date, hours: number): Settings => ({ recurrence: 'daily', durationHours: hours, timezone: 'UTC', windowStart: from.toISOString().slice(0, 19) });
const once = (from: Date, hours = 4): Settings => ({ ...daily(from, hours), recurrence: 'once' });
/** The window of the whole first organization from now on. */
const setWindow = (settings: Settings) => getTestDb().update(configPolicyMaintenanceSettings).set(settings).where(inArray(
  configPolicyMaintenanceSettings.featureLinkId,
  getTestDb().select({ id: configPolicyFeatureLinks.id }).from(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.configPolicyId, first.policyId)),
));
const noWindow = () => getTestDb().update(configurationPolicies).set({ status: 'inactive' }).where(eq(configurationPolicies.id, first.policyId));
const setRows = (deploymentId: string, set: Partial<typeof deploymentResults.$inferInsert>, deviceId?: string) => getTestDb().update(deploymentResults).set(set)
  .where(and(eq(deploymentResults.deploymentId, deploymentId), deviceId ? eq(deploymentResults.deviceId, deviceId) : undefined));
/** The next minute of the scheduler, with every waiting device due. */
async function step(deploymentId: string) {
  await getTestDb().update(deploymentResults).set({ windowNextCheckAt: ago(1000) })
    .where(and(eq(deploymentResults.deploymentId, deploymentId), eq(deploymentResults.status, 'pending'), isNotNull(deploymentResults.windowNextCheckAt)));
  return runPolicyWindowStep();
}
const heartbeat = async (deviceId: string) => {
  const agentId = await deviceAgentId(deviceId);
  return withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }));
};
/** Every two minutes: what was not delivered in time is closed, and its device waits again. */
const reap = async () => {
  await withSystemDbAccessContext(() => reapStaleSoftwareInstallCommands());
  await sweepPolicyWindowRows();
};
async function answers(deviceId: string, commandId: string, frame: Json) {
  const agentId = await deviceAgentId(deviceId);
  const handlers = createAgentWsHandlers(agentId, { agentId, siteId: first.siteIds[0], installIncarnation: 1, deviceId, orgId: first.orgId, partnerId });
  const socket = { send: () => {} } as never;
  await handlers.onOpen({}, socket);
  try {
    await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...frame }) } as MessageEvent, socket);
  } finally {
    await handlers.onClose({}, socket);
  }
}

const waitForWindows = (over: Json) => install({ scheduleType: 'policy_window', ...over });
type Person = Awaited<ReturnType<typeof person>>;
async function made(who: Person, over: Json): Promise<Json> {
  const answer = await who.post('', waitForWindows(over));
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body;
}
async function resultsOf(who: Person, deploymentId: string, query = ''): Promise<{ data: Json[]; total: number }> {
  const answer = await who.get(`/${deploymentId}/results${query}`);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body as { data: Json[]; total: number };
}
/** The fields of this schedule in a row. */
const fields = (row: Json) => Object.fromEntries(
  ['status', 'waiting', 'windowOpensAt', 'windowClosesAt', 'windowTimezone', 'waitUntil', 'windowReason', 'missedWindow', 'cancelRequested', 'queuedOffline', 'sentAt']
    .map((name) => [name, row[name]]),
);
const NO_ROW = async () => {
  expect(await deploymentsOf(first.orgId)).toEqual([]);
  expect(await getTestDb().select().from(deploymentResults)).toEqual([]);
};

// ── The create ──────────────────────────────────────────────────────────────

describe('a create with policy_window', () => {
  runDb('makes one waiting row per device with a first check now and the end in 35 days, and queues no command', async () => {
    const who = await person();
    const online = await device(0, { status: 'online', lastSeenAt: new Date() });
    const offline = await device(1);
    const body = await made(who, { targetIds: [online, offline] });
    expect(Object.keys(body).sort()).toEqual(['data', 'windows']);
    expect(body.data).toMatchObject({
      name: 'Reader', scheduleType: 'policy_window', deploymentType: 'install', dispatchedAt: null, scheduledAt: null, maintenanceWindowId: null,
      targetType: 'devices', targetIds: [online, offline], createdBy: who.userId,
    });
    expect(body.windows).toEqual({
      devices: 2, withWindow: 2, openNow: 2, withoutWindow: { none: 0, opensTooLate: 0 }, suppressPatching: 0, nextOpening: null, lastDeviceOpening: null,
    });

    const rows = await rowsOf(body.data.id);
    expect(rows.map((row) => row.deviceId).sort()).toEqual([online, offline].sort());
    for (const row of rows) {
      expect(row).toMatchObject({
        status: 'pending', deviceCommandId: null, dispatchedAt: null, windowOpensAt: null, windowClosesAt: null, cancelRequestedAt: null, retryCount: 0,
      });
      expect(Math.abs(row.windowNextCheckAt!.getTime() - Date.now())).toBeLessThan(MINUTE);
      expect(row.windowWaitUntil!.getTime() - row.windowNextCheckAt!.getTime()).toBe(35 * DAY);
    }
    expect(await commandsOf([online, offline])).toEqual([]);
    expect(pushes.sent).toEqual([]);
    expect(await auditOf('software.deployment.create', body.data.id)).toEqual({
      deploymentType: 'install', targetType: 'devices', deviceCount: 2, scheduleType: 'policy_window', devicesWithWindow: 2, devicesWithoutWindow: 0,
    });
  });

  runDb('keeps the fingerprint of the package, so a device starts at its first check', async () => {
    const who = await person();
    const target = await device();
    const { data } = await made(who, { targetIds: [target] });
    const [found] = await getTestDb().select({ version: softwareVersions, catalog: softwareCatalog }).from(softwareVersions)
      .innerJoin(softwareCatalog, eq(softwareCatalog.id, softwareVersions.catalogId)).where(eq(softwareVersions.id, first.versionId));
    expect((await deploymentsOf(first.orgId))[0]!.dependencyFingerprint).toBe(fingerprintSoftwareVersionDependency(found!.version, found!.catalog));
    expect(await step(data.id)).toEqual({ read: 1, started: 1, ended: 0 });
  });

  runDb('Windows and macOS give two deployments, both waiting', async () => {
    const [found] = await getTestDb().select({ catalogId: softwareVersions.catalogId }).from(softwareVersions).where(eq(softwareVersions.id, first.versionId));
    await getTestDb().insert(softwareInstallMethods).values([
      { catalogId: found!.catalogId, platform: 'windows', kind: 'winget', packageId: 'Vendor.App' },
      { catalogId: found!.catalogId, platform: 'macos', kind: 'homebrew_cask', packageId: 'app' },
    ]);
    const [windows, mac] = [await device(), await device(1, { osType: 'macos' })];
    await createWindowPolicy({ owner: { orgId: first.orgId }, target: { level: 'device', id: mac }, settings: once(ahead(DAY)) });
    const who = await person();
    const body = await made(who, { softwareVersionId: undefined, catalogId: found!.catalogId, versionMode: 'exact', requestedVersion: '2.1', targetIds: [windows, mac] });
    expect(body.deployments.map((one: Json) => [one.name, one.scheduleType])).toEqual([['Reader (Windows)', 'policy_window'], ['Reader (macOS)', 'policy_window']]);
    expect(body.data).toEqual(body.deployments[0]);
    expect(body.windows).toMatchObject({ devices: 2, withWindow: 2, openNow: 1, nextOpening: { timezone: 'UTC' } });
    for (const [at, deviceId] of [windows, mac].entries()) {
      const { id } = body.deployments[at];
      expect(await rowsOf(id)).toMatchObject([{ deviceId, status: 'pending', windowNextCheckAt: expect.any(Date), windowWaitUntil: expect.any(Date) }]);
      expect(await auditOf('software.deployment.create', id)).toMatchObject({ scheduleType: 'policy_window', devicesWithWindow: 1, devicesWithoutWindow: 0 });
    }
    expect(await commandsOf([windows, mac])).toEqual([]);
    expect(await step(body.deployments[0].id)).toMatchObject({ started: 1 });
    expect((await commandsOf([windows]))[0]!.payload).toMatchObject({ versionMode: 'exact', requestedVersion: '2.1' });
  });

  runDb('the rows made are the devices that the preview counted, for each target and each caller', async () => {
    const late = await device(0);
    const none = await device(0);
    const other = await device(1);
    await noWindow();
    await createWindowPolicy({ owner: { orgId: first.orgId }, target: { level: 'device', id: late }, settings: once(ahead(40 * DAY)) });
    await createWindowPolicy({ owner: { orgId: first.orgId }, target: { level: 'device', id: other }, settings: once(ahead(5 * DAY)) });
    await createDevice({ orgId: second.orgId, siteId: second.siteIds[0] });
    const [group] = await getTestDb().insert(deviceGroups).values({ orgId: first.orgId, name: 'both sites', type: 'static' }).returning({ id: deviceGroups.id });
    await getTestDb().insert(deviceGroupMemberships).values([late, none, other].map((deviceId) => ({ deviceId, groupId: group!.id, orgId: first.orgId, addedBy: 'manual' as const })));

    const filter = { operator: 'AND', conditions: [{ field: 'status', operator: 'in', value: ['online', 'offline'] }] };
    for (const [who, seen, withWindow] of [[await person(), [late, none, other], 1], [await person({ siteIds: [first.siteIds[0]] }), [late, none], 0]] as const) {
      for (const target of [{ targetType: 'all' }, { targetType: 'groups', targetIds: [group!.id] }, { targetType: 'filter', targetFilter: filter }]) {
        const preview = (await who.post('/window-preview', target)).body as PolicyWindowPreview;
        const body = await made(who, target);
        expect(body.windows).toEqual(preview.organizations[0]!.counts);
        expect(body.windows).toMatchObject({ devices: seen.length, withWindow, withoutWindow: { none: 1, opensTooLate: 1 } });
        expect((await rowsOf(body.data.id)).map((row) => row.deviceId)).toEqual([...seen].sort());
      }
    }
  });

  runDb('is found by its schedule type in the list', async () => {
    const who = await person();
    const { data } = await made(who, { targetIds: [await device()] });
    await who.post('', install({ targetIds: [await device()] }));
    const list = await who.get('?scheduleType=policy_window');
    expect(list.body).toMatchObject({ pagination: { total: 1 }, data: [{ id: data.id, status: 'pending', counts: { pending: 1, waiting: 1, total: 1 } }] });
  });
});

describe('a refused create makes nothing', () => {
  runDb('a window id, a start time, or anything but an install', async () => {
    const who = await person();
    const targetIds = [await device()];
    for (const over of [
      { maintenanceWindowId: randomUUID() }, { scheduledAt: ahead(DAY).toISOString() }, { deploymentType: 'uninstall' }, { deploymentType: 'update' },
    ]) expect((await who.post('', waitForWindows({ targetIds, ...over }))).status, JSON.stringify(over)).toBe(400);
    await NO_ROW();
  });

  runDb('a person who may not do this gets the refusal of today, also while the servers are updated', async () => {
    servers.ready = { ok: false, reason: 'old_process' };
    const [own, elsewhere] = [await device(0), await device(1)];
    const stranger = (await createDevice({ orgId: second.orgId, siteId: second.siteIds[0] })).id;
    const siteA = await person({ siteIds: [first.siteIds[0]] });
    for (const [name, who, targetIds, status] of [
      ['may only read', await person({ permissions: [{ resource: 'devices', action: 'read' }] }), [own], 403],
      ['no second factor', await person({ mfa: false }), [own], 403],
      ['a device of another site', siteA, [own, elsewhere], 403],
      ['a device of another organization', siteA, [stranger], 400],
    ] as const) {
      const refused = await who.post('', waitForWindows({ targetIds }));
      expect(refused.status, name).toBe(status);
      expect(refused, name).toEqual(await who.post('', install({ targetIds, scheduleType: 'scheduled', scheduledAt: ahead(DAY).toISOString() })));
    }
    await NO_ROW();
  });

  runDb('while a server of another version runs, by the real workers and records', async () => {
    servers.ready = null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const who = await person();
    const body = waitForWindows({ targetIds: [await device()] });
    const refused = { status: 409, body: { code: 'SERVERS_UPDATING', error: 'The servers are being updated. Try again in a few minutes.' } };
    const workers: Worker[] = [];
    const startWorker = async (queue: string, name: string | undefined) => {
      const worker = new Worker(queue, async () => {}, { connection: getBullMQConnection(), name });
      worker.on('error', () => {});
      workers.push(worker);
      await worker.waitUntilReady();
      return worker;
    };
    const support = (expected: object) => vi.waitFor(async () => expect(await readFeatureSupport('policy_window')).toEqual(expected), { timeout: 5_000, interval: 50 });
    const older = (ms: number) => getRedis()!.hincrby('server-feature:policy_window', 'since', -ms);
    try {
      const process = randomUUID();
      await getRedis()!.set(instanceOwnerKey(process), encodeInstanceRecord('token'), 'PX', 60_000);
      await registerInstance(process);
      for (const queue of FEATURE_QUEUES.policy_window.atLeastOne) await startWorker(queue, featureWorkerName());
      await support({ ok: true });
      await noteFeatureSupport();

      expect(await who.post('', body), 'the note is not two minutes old').toEqual(refused);
      await older(130_000);
      const old = await startWorker('stale-command-reaper', undefined);
      await support({ ok: false, reason: 'old_process' });
      expect(await who.post('', body), 'an old worker').toEqual(refused);
      await NO_ROW();
      expect(warn.mock.calls.flat().join('\n')).toMatch(/too_soon[^]*old_process/);

      await old.close();
      await support({ ok: true });
      expect((await who.post('', body)).status).toBe(201);
    } finally {
      warn.mockRestore();
      await Promise.all(workers.map((worker) => worker.close(true)));
    }
  });
});

// ── The reads ───────────────────────────────────────────────────────────────

describe('the results of a deployment that waits', () => {
  runDb('a waiting device shows its window in the zone of the window, and is not queued offline', async () => {
    const who = await person();
    const target = await device();
    const { data } = await made(who, { targetIds: [target] });
    const waitUntil = (await rowsOf(data.id))[0]!.windowWaitUntil!.toISOString();
    const waiting = {
      status: 'pending', waiting: true, windowOpensAt: null, windowClosesAt: null, windowTimezone: 'UTC', waitUntil, windowReason: null,
      missedWindow: false, cancelRequested: false, queuedOffline: false, sentAt: null,
    };
    expect(fields((await resultsOf(who, data.id)).data[0]!), 'not looked up yet').toEqual(waiting);

    const from = new Date(Math.floor(Date.now() / 1000) * 1000 + DAY);
    await setWindow(once(from));
    await step(data.id);
    const window = { windowOpensAt: from.toISOString(), windowClosesAt: new Date(from.getTime() + 4 * HOUR).toISOString() };
    expect(fields((await resultsOf(who, data.id)).data[0]!)).toEqual({ ...waiting, ...window });

    await setWindow(once(ahead(60 * DAY)));
    await step(data.id);
    expect((await resultsOf(who, data.id)).data[0]).toMatchObject({ windowReason: 'opens_too_late', windowTimezone: 'UTC' });
    // No opening in reach: the stored time is a mark, and no date to show.
    await setWindow(once(ahead(500 * DAY)));
    await step(data.id);
    expect(fields((await resultsOf(who, data.id)).data[0]!)).toEqual({ ...waiting, windowReason: 'opens_too_late' });

    await noWindow();
    await step(data.id);
    expect((await rowsOf(data.id))[0]!.windowClosesAt, 'a mark').not.toBeNull();
    expect(fields((await resultsOf(who, data.id)).data[0]!)).toEqual({ ...waiting, windowReason: 'none', windowTimezone: null });
  });

  runDb('a failed device keeps the reason when no window came, and only then', async () => {
    const who = await person();
    const targets = [await device(), await device(), await device()];
    const [none, tooLate, refused] = targets as [string, string, string];
    await noWindow();
    await createWindowPolicy({ owner: { orgId: first.orgId }, target: { level: 'device', id: tooLate }, settings: once(ahead(60 * DAY)) });
    const { data } = await made(who, { targetIds: targets });
    await step(data.id);
    await setRows(data.id, { status: 'failed', windowNextCheckAt: null, completedAt: new Date(), errorMessage: 'refused' }, refused);
    await getTestDb().update(deploymentResults).set({ windowWaitUntil: ago(MINUTE) })
      .where(and(eq(deploymentResults.deploymentId, data.id), eq(deploymentResults.status, 'pending')));
    expect(await step(data.id)).toMatchObject({ ended: 2 });
    const byDevice = new Map((await resultsOf(who, data.id)).data.map((row) => [row.deviceId, row]));
    expect(byDevice.get(none)).toMatchObject({ status: 'failed', waiting: false, windowReason: 'none', errorMessage: NO_WINDOW_REACHED, windowOpensAt: null, windowClosesAt: null });
    expect(byDevice.get(tooLate)).toMatchObject({ status: 'failed', waiting: false, windowReason: 'opens_too_late', errorMessage: OPENS_AFTER_THE_WAIT });
    expect(byDevice.get(refused)).toMatchObject({ status: 'failed', waiting: false, windowReason: null });
  });

  runDb('what the sweep closes a day after the wait has no known outcome, and so no reason', async () => {
    const who = await person();
    await noWindow();
    const { data } = await made(who, { targetIds: [await device()] });
    await step(data.id);
    await setRows(data.id, { windowWaitUntil: ago(DAY + MINUTE) });
    await sweepPolicyWindowRows();
    expect((await resultsOf(who, data.id)).data[0]).toMatchObject({ status: 'failed', errorMessage: OUTCOME_UNKNOWN, windowReason: null });
  });

  runDb('waiting=true gives the waiting devices with a total of their own', async () => {
    const { deploymentId, rows } = await createPolicyWindowDeployment({
      org: first, rows: ['waiting', 'queued', 'handed_over', { state: 'waiting', site: 1 }, 'failed', 'waiting'],
    });
    const waiting = [rows[0]!, rows[5]!].map((row) => row.deviceId);
    const everyone = await person();
    const all = await resultsOf(everyone, deploymentId, '?waiting=true');
    expect(all.total).toBe(3);
    expect(all.data.map((row) => row.deviceId).sort()).toEqual([...waiting, rows[3]!.deviceId].sort());
    windowReads.of = [];
    const page = await resultsOf(everyone, deploymentId, '?waiting=true&limit=1&offset=1');
    expect(page).toEqual({ data: [all.data[1]], total: 3 });
    expect(windowReads.of, 'the windows of the page only').toEqual([[all.data[1]!.deviceId]]);
    windowReads.of = [];
    await resultsOf(everyone, deploymentId, '?status=failed');
    expect(windowReads.of, 'and none when no device waits').toEqual([]);
    expect(await resultsOf(everyone, deploymentId, '?waiting=true&status=failed')).toEqual({ data: [], total: 0 });
    expect((await resultsOf(everyone, deploymentId)).total).toBe(6);
    expect((await everyone.get(`/${deploymentId}/results?waiting=maybe`)).status).toBe(400);
    expect((await everyone.get(`/${deploymentId}`)).body.data.counts).toMatchObject({ pending: 5, waiting: 3, failed: 1, total: 6 });

    // One device of another site hides the whole deployment, as it always did.
    const ofOneSite = await person({ siteIds: [first.siteIds[0]] });
    expect((await ofOneSite.get(`/${deploymentId}/results?waiting=true`)).status).toBe(404);
    const own = await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'queued', 'waiting'] });
    const mine = await resultsOf(ofOneSite, own.deploymentId, '?waiting=true');
    expect(mine.total).toBe(2);
    expect(mine.data.map((row) => row.deviceId).sort()).toEqual([own.rows[0]!.deviceId, own.rows[2]!.deviceId].sort());
  });

  runDb('a device on its way is not waiting; a cancel that came too late is named until the outcome is known', async () => {
    const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'queued', 'handed_over', 'completed'] });
    const who = await person();
    const read = async () => {
      const { data } = await resultsOf(who, deploymentId);
      return rows.map(({ deviceId }) => data.find((row) => row.deviceId === deviceId)!);
    };
    const [, queued, handedOver, completed] = await read();
    for (const row of [queued, handedOver, completed]) {
      expect(row).toMatchObject({ waiting: false, missedWindow: false, cancelRequested: false, windowReason: null, windowTimezone: null, windowOpensAt: expect.any(String) });
    }
    expect(queued).toMatchObject({ queuedOffline: true, sentAt: null });
    expect(handedOver).toMatchObject({ queuedOffline: false, sentAt: expect.any(String) });

    const cancelled = await who.post(`/${deploymentId}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      cancelledWaiting: 1, cancelledQueued: 1, alreadyHandedOver: 1,
      data: { id: deploymentId, counts: { pending: 1, waiting: 0, completed: 1, cancelled: 2, total: 4 } },
    });
    const after = await read();
    expect(after.map((row) => [row.status, row.waiting, row.cancelRequested])).toEqual([
      ['cancelled', false, false], ['cancelled', false, false], ['pending', false, true], ['completed', false, false],
    ]);
    await answers(rows[2]!.deviceId, rows[2]!.commandId!, { status: 'completed', exitCode: 0, stdout: 'installed' });
    expect((await read())[2]).toMatchObject({ status: 'completed', cancelRequested: false });
    expect(await auditOf('software.deployment.cancel', deploymentId)).toMatchObject({ cancelledWaiting: 1, cancelledQueued: 1, alreadyHandedOver: 1 });
  });

  runDb('missed window is true after a return and false after a retry', async () => {
    const who = await person();
    const target = await device();
    const { data } = await made(who, { targetIds: [target] });
    await step(data.id);
    const read = async () => (await resultsOf(who, data.id)).data[0]!;
    expect(await read()).toMatchObject({ waiting: false, missedWindow: false, queuedOffline: true });
    await getTestDb().update(deviceCommands).set({ deliverBy: ago(MINUTE) }).where(eq(deviceCommands.deviceId, target));
    await reap();
    expect(await read()).toMatchObject({ waiting: true, missedWindow: true, queuedOffline: false, sentAt: null });

    await setRows(data.id, { windowWaitUntil: ago(MINUTE) });
    await step(data.id);
    expect(await read()).toMatchObject({ status: 'failed', waiting: false, missedWindow: false, windowReason: null });
    const other = await device();
    const retried = await who.post(`/${data.id}/retry`, { deviceIds: [target, other] });
    expect(retried).toEqual({ status: 200, body: { retriedDeviceIds: [target], skippedDeviceIds: [other] } });
    const waiting = await read();
    expect(waiting).toMatchObject({ status: 'pending', waiting: true, missedWindow: false, windowReason: null, errorMessage: null });
    expect(Date.parse(waiting.waitUntil) - Date.now()).toBeGreaterThan(35 * DAY - MINUTE);
    // Three numbers, and no list of devices.
    expect(await auditOf('software.deployment.retry', data.id)).toEqual({ requestedCount: 2, retriedCount: 1, skippedCount: 1 });
  });

  runDb('an install that may still run keeps the next one back, and says so', async () => {
    const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: ['handed_over'] });
    const who = await person();
    await getTestDb().update(deviceCommands).set({ status: 'failed', result: { status: 'timeout', timedOutBy: 'operator' } }).where(eq(deviceCommands.id, rows[0]!.commandId!));
    await setRows(deploymentId, { windowNextCheckAt: new Date() });
    expect((await resultsOf(who, deploymentId)).data[0]).toMatchObject({ waiting: true, windowReason: 'earlier_install_may_run', sentAt: null, windowTimezone: 'UTC' });
  });
});

describe('what the page of the deployment was written for', () => {
  // The JSON of the handoff of wave 4b (#15463), as it stands there.
  const DEPLOYMENT = {
    id: '…', orgId: '…', name: 'Reader for everyone', scheduleType: 'policy_window', scheduledAt: null, dispatchedAt: null,
    createdAt: '2027-01-01T10:00:00.000Z', status: 'pending',
    counts: { pending: 15, waiting: 12, inProgress: 0, completed: 0, failed: 0, cancelled: 0, total: 15 },
  };
  const RESULTS = {
    data: [{
      id: '…', deviceId: '…', status: 'pending', queuedOffline: false, sentAt: null,
      waiting: true, windowOpensAt: '2027-01-03T07:00:00.000Z', windowClosesAt: '2027-01-03T09:00:00.000Z', windowTimezone: 'America/New_York',
      waitUntil: '2027-02-05T10:00:00.000Z', windowReason: null, missedWindow: false, cancelRequested: false,
    }],
    total: 1,
  };
  const CANCEL = { data: DEPLOYMENT, cancelledQueuedCommands: 1, cancelledWaiting: 2, cancelledQueued: 1, alreadyHandedOver: 1 };
  const RETRY = { retriedDeviceIds: ['…'], skippedDeviceIds: ['…'] };

  const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
  /** Every field of the example, with the same kind of value. */
  function like(example: unknown): unknown {
    if (example === null) return null;
    if (Array.isArray(example)) return example.map(like);
    if (typeof example === 'object') return expect.objectContaining(Object.fromEntries(Object.entries(example).map(([key, value]) => [key, like(value)])));
    if (typeof example === 'string' && INSTANT.test(example)) return expect.stringMatching(INSTANT);
    return expect.any({ string: String, number: Number, boolean: Boolean }[typeof example as 'string']);
  }

  runDb('the deployment, its results, cancel and retry answer in that form', async () => {
    const zone = 'America/New_York';
    const wall = (at: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium' }).format(at).replace(' ', 'T');
    await setWindow({ ...once(ahead(2 * DAY), 2), timezone: zone, windowStart: wall(ahead(2 * DAY)) });
    const who = await person();
    const body = await made(who, { targetIds: [await device()] });
    await step(body.data.id);

    const one = (await who.get(`/${body.data.id}`)).body.data;
    expect(one).toEqual(like(DEPLOYMENT));
    expect((await who.get('')).body.data[0]).toEqual(like(DEPLOYMENT));
    expect(one.counts).toEqual({ pending: 1, waiting: 1, inProgress: 0, completed: 0, failed: 0, cancelled: 0, total: 1 });
    const results = await resultsOf(who, body.data.id, '?limit=200&waiting=true');
    expect(results).toEqual(like(RESULTS));
    expect(results.data[0]).toMatchObject({ status: 'pending', waiting: true, windowTimezone: zone, missedWindow: false, cancelRequested: false, queuedOffline: false });

    const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: ['failed', 'completed'] });
    expect((await who.post(`/${deploymentId}/retry`, { deviceIds: rows.map((row) => row.deviceId) })).body).toEqual(like(RETRY));
    // Its one install was queued before the cancel: no longer null.
    const cancelled = (await who.post(`/${deploymentId}/cancel`)).body;
    expect(cancelled).toEqual(like({ ...CANCEL, data: { ...DEPLOYMENT, dispatchedAt: '2027-01-01T10:00:00.000Z' } }));
  });
});

// ── A whole deployment ──────────────────────────────────────────────────────

runDb('a deployment made through the route runs over two windows, and each read says where it is', async () => {
  const who = await person();
  const [online, offline] = [await device(), await device()];
  await setWindow(daily(ahead(2 * HOUR), 3));
  const body = await made(who, { targetIds: [online, offline] });
  const { id } = body.data;
  expect(body.windows).toMatchObject({ devices: 2, withWindow: 2, openNow: 0, nextOpening: { timezone: 'UTC' } });
  const read = async () => {
    const [{ data }, one] = [await resultsOf(who, id), await who.get(`/${id}`)];
    const { status, counts } = one.body.data;
    return { one: data.find((row) => row.deviceId === online)!, two: data.find((row) => row.deviceId === offline)!, status, counts };
  };
  const commandOf = async (deviceId: string, retryCount = 0) =>
    (await commandsOf([deviceId])).find((command) => (command.payload as Json).retryCount === retryCount)!;

  // Both wait for the first window.
  await runPolicyWindowStep();
  expect(await commandsOf([online, offline])).toEqual([]);
  let now = await read();
  expect(now).toMatchObject({ status: 'pending', counts: { pending: 2, waiting: 2 } });
  for (const row of [now.one, now.two]) expect(row).toMatchObject({ waiting: true, windowOpensAt: body.windows.nextOpening.at, windowReason: null, missedWindow: false });

  // It opens. One device takes its install and answers, the other one is not there.
  await setWindow(daily(ago(HOUR), 3));
  expect(await step(id)).toEqual({ read: 2, started: 2, ended: 0 });
  now = await read();
  expect(now.counts).toMatchObject({ pending: 2, waiting: 0 });
  for (const row of [now.one, now.two]) expect(row).toMatchObject({ waiting: false, queuedOffline: true, sentAt: null, windowReason: null });
  expect((await heartbeat(online)).map((claimed) => claimed.id)).toEqual([(await commandOf(online)).id]);
  expect((await read()).one).toMatchObject({ waiting: false, queuedOffline: false, sentAt: expect.any(String) });
  await answers(online, (await commandOf(online)).id, { status: 'completed', exitCode: 0, stdout: 'installed' });
  expect((await read()).one).toMatchObject({ status: 'completed', waiting: false, windowReason: null, missedWindow: false });

  // It closes, and the device that was away waits for the next one.
  await setWindow(daily(ahead(20 * HOUR), 3));
  await getTestDb().update(deviceCommands).set({ deliverBy: ago(MINUTE) }).where(eq(deviceCommands.id, (await commandOf(offline)).id));
  await reap();
  await step(id);
  expect(await heartbeat(offline)).toEqual([]);
  now = await read();
  expect(now).toMatchObject({ status: 'in_progress', counts: { pending: 1, waiting: 1, completed: 1 } });
  expect(now.two).toMatchObject({ waiting: true, missedWindow: true, windowReason: null, retryCount: 1, windowOpensAt: expect.any(String), sentAt: null });
  expect(Date.parse(now.two.windowOpensAt)).toBeGreaterThan(Date.now() + 19 * HOUR);

  // The second window.
  await setWindow(daily(ago(HOUR), 3));
  await step(id);
  const second_ = await commandOf(offline, 1);
  expect((await read()).two).toMatchObject({ waiting: false, missedWindow: false, queuedOffline: true });
  expect((await heartbeat(offline)).map((claimed) => claimed.id)).toEqual([second_.id]);
  await answers(offline, second_.id, { status: 'completed', exitCode: 0, stdout: 'installed' });
  now = await read();
  expect(now).toMatchObject({ status: 'completed', counts: { pending: 0, waiting: 0, completed: 2, total: 2 } });
  expect(now.two).toMatchObject({ status: 'completed', waiting: false, retryCount: 1 });
  expect(await commandsOf([online, offline])).toHaveLength(3);
});
