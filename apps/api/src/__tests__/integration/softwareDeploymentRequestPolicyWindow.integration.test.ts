/**
 * One software deployment request over several organizations
 * (`POST /software/deployment-requests`) in which each device waits for the
 * maintenance window of its own Configuration Policy
 * (`scheduleType: 'policy_window'`, #15464). The first part holds what the
 * other schedules answer.
 *
 * Real Postgres (breeze_app, forced RLS), real Redis, the real auth middleware.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareDeploymentRequestPolicyWindow.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));
// What the request pool sends; the fixtures use the superuser client.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});
/** The devices and the moment of each read of the windows. */
const windowReads = vi.hoisted(() => ({ of: [] as Array<{ ids: readonly string[]; at: number }> }));
vi.mock('../../services/deviceWindows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceWindows')>();
  return {
    ...actual,
    readDeviceWindows: (...args: Parameters<typeof actual.readDeviceWindows>) => {
      windowReads.of.push({ ids: args[0], at: args[1].getTime() });
      return actual.readDeviceWindows(...args);
    },
  };
});
/** What the check of the running servers says, one answer per question; then it is ready. */
const servers = vi.hoisted(() => ({ next: [] as object[], asked: 0, onAsk: undefined as ((asked: number) => Promise<void>) | undefined }));
vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/serverFeatures')>()),
  serverFeatureReady: async () => {
    servers.asked += 1;
    await servers.onAsk?.(servers.asked);
    return servers.next.shift() ?? { ok: true };
  },
}));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  dispatchCommandToAgent: async () => ({ status: 'sent' }),
}));

import { POLICY_WINDOW_WAIT_DAYS, type PolicyWindowCounts } from '@breeze/shared';
import { withSystemDbAccessContext } from '../../db';
import {
  configPolicyFeatureLinks, configPolicyMaintenanceSettings, configurationPolicies, deploymentResults, deviceCommands, deviceGroupMemberships, devices,
  softwareCatalog, softwareDeployments, softwareInstallMethods, softwareVersions,
} from '../../db/schema';
import { runPolicyWindowStep } from '../../jobs/policyWindowStarts';
import { withAuthDbAccessContext, type AuthContext } from '../../middleware/auth';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { softwareRoutes } from '../../routes/software';
import { softwareDeploymentRequestRoutes } from '../../routes/softwareDeploymentRequests';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { fleetRequestLockKey, getFleetDeploymentRequest, listFleetDeploymentRequests } from '../../services/fleetDeploymentRequests';
import { createAccessToken } from '../../services/jwt';
import { getRedis } from '../../services/redis';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import {
  assignUserToPartner, createDevice, createOrganization, createPartner, createRole, createSite, createUser, deviceAgentId, grantRolePermissions,
} from './db-utils';
import {
  createPolicyWindowDeployment, createWindowOrganization, createWindowPolicy, openWindowSettings, type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BASE = '/api/v1/software/deployment-requests';
const SINGLE = '/api/v1/software/deployments';
// At the production prefix: the auth middleware leaves the create its own transactions.
const app = new Hono().route(BASE, softwareDeploymentRequestRoutes).route('/api/v1/software', softwareRoutes);
const UPDATING = { code: 'SERVERS_UPDATING', error: 'The servers are being updated. Try again in a few minutes.' };
const OLD_SERVER = { ok: false, reason: 'old_process' };

type Json = Record<string, any>;
type Answer = { status: number; body: Json };
type Settings = NonNullable<Parameters<typeof createWindowPolicy>[0]['settings']>;

const ago = (ms: number) => new Date(Date.now() - ms);
const ahead = (ms: number) => new Date(Date.now() + ms);
const once = (from: Date, hours = 4): Settings => ({
  recurrence: 'once', durationHours: hours, timezone: 'UTC', windowStart: from.toISOString().slice(0, 19),
});

/** One partner: `open` has a window now, `later` next week, `none` has no policy. One device each. */
async function seed() {
  const partnerId = (await createPartner()).id;
  const nextWeek = once(ahead(7 * DAY));
  const named = async (name: string, settings?: Settings) => {
    const org = await createWindowOrganization(partnerId, settings);
    await getTestDb().execute(sql`UPDATE organizations SET name = ${name} WHERE id = ${org.orgId}`);
    return { ...org, deviceId: (await createDevice({ orgId: org.orgId, siteId: org.siteIds[0] })).id };
  };
  const open = await named('1 Open', openWindowSettings());
  const later = await named('2 Later', nextWeek);
  const none = await named('3 None');
  await getTestDb().update(configurationPolicies).set({ status: 'inactive' }).where(eq(configurationPolicies.id, none.policyId));

  const [catalog] = await getTestDb().insert(softwareCatalog).values({ orgId: null, partnerId, name: 'Reader' }).returning({ id: softwareCatalog.id });
  const [version] = await getTestDb().insert(softwareVersions)
    .values({ catalogId: catalog!.id, version: '1.0.0', downloadUrl: 'https://example.invalid/package.exe' }).returning({ id: softwareVersions.id });
  const groupId = await partnerGroup(partnerId);
  for (const { deviceId, orgId } of [open, later, none]) await join(groupId, [{ id: deviceId, orgId }]);

  const user = await createUser({ partnerId, orgId: null });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId, scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { partnerId, open, later, none, catalogId: catalog!.id, versionId: version!.id, groupId, userId: user.id, token, nextWeek: `${nextWeek.windowStart}.000Z` };
}

async function partnerGroup(partnerId: string): Promise<string> {
  const filter = { operator: 'AND', conditions: [{ field: 'osType', operator: 'in', value: ['windows', 'macos'] }] };
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, site_id, parent_id, filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (NULL, ${partnerId}, ${`everyone ${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, NULL, ${JSON.stringify(filter)}::jsonb, '{osType}'::text[], 1, 1)
    RETURNING id
  `);
  return group!.id;
}
const join = (groupId: string, members: Array<{ id: string; orgId: string }>) => getTestDb().insert(deviceGroupMemberships)
  .values(members.map(({ id, orgId }) => ({ deviceId: id, groupId, orgId, addedBy: 'dynamic_rule' as const })));

let f: Awaited<ReturnType<typeof seed>>;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  await clearStatementFaults();
  f = await seed();
  servers.next = [];
  servers.asked = 0;
  servers.onAsk = undefined;
  windowReads.of = [];
});

async function send(path: string, body?: unknown): Promise<Answer> {
  const res = await app.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : { error: text } };
}
const request = (over: Json = {}): Json => ({
  requestId: randomUUID(), name: 'Reader for everyone', softwareVersionId: f.versionId, deploymentType: 'install',
  partnerGroupIds: [f.groupId], scheduleType: 'policy_window', ...over,
});
const scheduled = (over: Json = {}) => request({ scheduleType: 'scheduled', scheduledAt: ahead(DAY).toISOString(), ...over });
const create = (body: Json) => send(BASE, body);
const preview = ({ requestId: _drop, ...body }: Json) => send(`${BASE}/preview`, body);
const listed = async (requestId: string, query = '') => (await send(`${BASE}?limit=100${query}`)).body.data.find((row: Json) => row.requestId === requestId);
const detail = async (requestId: string) => (await send(`${BASE}/${requestId}`)).body;
const outcomes = (answer: Answer) => answer.body.organizations.map((org: Json) => [org.orgId, org.outcome]);

const deploymentsOf = (requestId: string) => getTestDb().select().from(softwareDeployments).where(eq(softwareDeployments.requestId, requestId));
const rowsOf = async (requestId: string) => {
  const ids = (await deploymentsOf(requestId)).map(({ id }) => id);
  return ids.length === 0 ? [] : getTestDb().select().from(deploymentResults).where(inArray(deploymentResults.deploymentId, ids));
};
const commands = () => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.type, 'software_install'));
/** Audit entries are written after the answer. */
const auditOf = (action: string, requestId: string, count: number) => vi.waitFor(async () => {
  const entries = await getTestDb().execute<{ org_id: string; result: string; details: Json }>(sql`
    SELECT org_id, result, details FROM audit_logs WHERE action = ${action} AND details->>'requestId' = ${requestId}`);
  expect(entries).toHaveLength(count);
  return new Map(entries.map((entry) => [entry.org_id, entry]));
}, { timeout: 5_000, interval: 50 });
const NO_COLUMNS = { windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null };
const NO_OPENING = { nextOpening: null, lastDeviceOpening: null };
const counts = (over: Partial<PolicyWindowCounts>): PolicyWindowCounts => ({
  devices: 1, withWindow: 0, openNow: 0, withoutWindow: { none: 0, opensTooLate: 0 }, suppressPatching: 0, ...NO_OPENING, ...over,
});
const expected = () => {
  const nextWeek = { at: f.nextWeek, timezone: 'UTC' };
  return {
    open: counts({ withWindow: 1, openNow: 1 }),
    later: counts({ withWindow: 1, nextOpening: nextWeek, lastDeviceOpening: nextWeek }),
    none: counts({ withoutWindow: { none: 1, opensTooLate: 0 } }),
    all: counts({ devices: 3, withWindow: 2, openNow: 1, withoutWindow: { none: 1, opensTooLate: 0 }, nextOpening: nextWeek, lastDeviceOpening: nextWeek }),
  };
};

// ── Today: the other schedules ──────────────────────────────────────────────

describe('the other schedules answer what they always did', () => {
  runDb('preview, create, list and request: exactly these fields, counts and audit entries', async () => {
    const at = ahead(DAY).toISOString();
    for (const body of [request({ scheduleType: 'immediate' }), scheduled({ scheduledAt: at })]) {
      const orgs = [[f.open.orgId, '1 Open'], [f.later.orgId, '2 Later'], [f.none.orgId, '3 None']] as const;
      const before = (await commands()).length;
      expect(await preview(body)).toEqual({
        status: 200, body: { deviceCount: 3, warnings: [], organizations: orgs.map(([orgId, orgName]) => ({ orgId, orgName, deviceCount: 1 })) },
      });

      const made = await create(body);
      expect(made).toEqual({
        status: 201,
        body: {
          requestId: body.requestId, warnings: [],
          organizations: orgs.map(([orgId, orgName]) => ({ orgId, orgName, deviceCount: 1, outcome: 'created', deploymentIds: [expect.any(String)] })),
        },
      });
      const immediate = body.scheduleType === 'immediate';
      for (const row of await rowsOf(body.requestId)) expect(row).toMatchObject({ status: 'pending', deviceCommandId: immediate ? expect.any(String) : null, ...NO_COLUMNS });
      expect((await commands()).length - before).toBe(immediate ? 3 : 0);
      for (const { details } of (await auditOf('software.deployment.create', body.requestId, 3)).values()) {
        expect(details).toEqual({ deploymentType: 'install', targetType: 'devices', deviceCount: 1, requestId: body.requestId, partnerGroupIds: [f.groupId] });
      }

      expect(await listed(body.requestId)).toEqual({
        requestId: body.requestId, name: 'Reader for everyone', createdAt: expect.any(String), createdBy: f.userId, organizationCount: 3, deviceCount: 3, status: 'pending',
      });
      const one = await detail(body.requestId);
      expect(Object.keys(one).sort()).toEqual(['name', 'organizations', 'requestId']);
      for (const { deployments } of one.organizations) {
        expect(deployments).toMatchObject([{ scheduleType: body.scheduleType, status: 'pending' }]);
        expect(deployments[0].counts).toEqual({ pending: 1, inProgress: 0, completed: 0, failed: 0, cancelled: 0, total: 1 });
      }
    }
    expect(servers.asked).toBe(0);
    expect(windowReads.of).toEqual([]);
  });

  runDb('the same scheduled request with another time keeps the first time; a maintenance request is refused', async () => {
    const body = scheduled();
    expect((await create(body)).status).toBe(201);
    const again = await create({ ...body, scheduledAt: ahead(2 * DAY).toISOString() });
    expect(again.status).toBe(201);
    expect(outcomes(again).map(([, outcome]: string[]) => outcome)).toEqual(['existing', 'existing', 'existing']);
    expect((await deploymentsOf(body.requestId)).map((row) => row.scheduledAt?.toISOString())).toEqual([body.scheduledAt, body.scheduledAt, body.scheduledAt]);

    const maintenance = await create(request({ scheduleType: 'maintenance' }));
    expect(maintenance).toMatchObject({ status: 400, body: { code: 'FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED' } });
  });
});

// ── The preview ─────────────────────────────────────────────────────────────

describe('the preview of a request with policy_window', () => {
  runDb('counts the windows per organization and for the whole request, and writes nothing', async () => {
    const { open, later, none, all } = expected();
    const answer = await preview(request());
    expect(answer).toEqual({
      status: 200,
      body: {
        deviceCount: 3, warnings: [], asOf: expect.any(String), windows: all,
        organizations: [
          { orgId: f.open.orgId, orgName: '1 Open', deviceCount: 1, windows: open },
          { orgId: f.later.orgId, orgName: '2 Later', deviceCount: 1, windows: later },
          { orgId: f.none.orgId, orgName: '3 None', deviceCount: 1, windows: none },
        ],
      },
    });
    expect(Math.abs(Date.parse(answer.body.asOf) - Date.now())).toBeLessThan(MINUTE);
    expect(await getTestDb().select().from(softwareDeployments)).toEqual([]);
    expect(servers.asked).toBe(0);
  });

  runDb('reads the windows of 30 organizations with one device each at once, for one moment', async () => {
    const org = async (i: number) => {
      const orgId = (await createOrganization({ partnerId: f.partnerId, name: `Many ${i}` })).id;
      const { id } = await createDevice({ orgId, siteId: (await createSite({ orgId })).id });
      await createWindowPolicy({ owner: { orgId }, target: { level: 'organization', id: orgId }, settings: i % 2 === 0 ? openWindowSettings() : once(ahead(DAY)) });
      return { orgId, id };
    };
    const few = await partnerGroup(f.partnerId);
    await join(few, [await org(0), await org(1)]);
    const many = await partnerGroup(f.partnerId);
    const members: Array<{ orgId: string; id: string }> = [];
    for (let i = 0; i < 30; i += 1) members.push(await org(2 + i));
    await join(many, members);
    const recorded = async (groupId: string) => {
      recorder.statements = [];
      recorder.recording = true;
      const answer = await preview(request({ partnerGroupIds: [groupId] }));
      recorder.recording = false;
      expect(answer.status).toBe(200);
      return { answer, statements: recorder.statements.length };
    };

    // The first request of a person also reads what is cached afterwards.
    await recorded(few);
    const two = await recorded(few);
    windowReads.of = [];
    const thirty = await recorded(many);
    expect(windowReads.of).toHaveLength(1);
    expect([...windowReads.of[0]!.ids].sort()).toEqual(members.map(({ id }) => id).sort());
    expect(windowReads.of[0]!.at).toBe(Date.parse(thirty.answer.body.asOf));
    expect(thirty.answer.body.organizations).toHaveLength(30);
    expect(thirty.answer.body.windows).toMatchObject({ devices: 30, withWindow: 30, openNow: 15 });
    expect(thirty.statements, 'the same statements for 2 and for 30 organizations').toBe(two.statements);
  });

  runDb('a partner-wide policy reaches the devices of every organization, and an own policy goes before it', async () => {
    await createWindowPolicy({ owner: { partnerId: f.partnerId }, target: { level: 'partner', id: f.partnerId }, settings: once(ahead(40 * DAY)) });
    const { body } = await preview(request());
    const { open, later } = expected();
    expect(body.organizations.map((org: Json) => org.windows)).toEqual([open, later, counts({ withoutWindow: { none: 0, opensTooLate: 1 } })]);
  });
});

// ── The create ──────────────────────────────────────────────────────────────

describe('a create with policy_window', () => {
  runDb('makes one waiting deployment per organization, queues nothing, and answers with the numbers of the preview', async () => {
    const body = request();
    const previewed = (await preview(body)).body;
    const made = await create(body);
    expect(made.status).toBe(201);
    expect(made.body).toEqual({
      requestId: body.requestId, warnings: [],
      organizations: previewed.organizations.map((org: Json) => ({ ...org, outcome: 'created', deploymentIds: [expect.any(String)] })),
    });
    const rows = await rowsOf(body.requestId);
    expect(rows.map((row) => row.deviceId).sort()).toEqual([f.open.deviceId, f.later.deviceId, f.none.deviceId].sort());
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'pending', deviceCommandId: null, windowNextCheckAt: expect.any(Date) });
      expect(row.windowWaitUntil!.getTime() - row.windowNextCheckAt!.getTime()).toBe(POLICY_WINDOW_WAIT_DAYS * DAY);
    }
    for (const row of await deploymentsOf(body.requestId)) expect(row).toMatchObject({ scheduleType: 'policy_window', scheduledAt: null, maintenanceWindowId: null, dispatchedAt: null, createdBy: f.userId });
    expect(await commands()).toEqual([]);
    const audits = await auditOf('software.deployment.create', body.requestId, 3);
    for (const [org, withWindow] of [[f.open, 1], [f.later, 1], [f.none, 0]] as const) {
      expect(audits.get(org.orgId)!.details).toEqual({
        deploymentType: 'install', targetType: 'devices', deviceCount: 1, scheduleType: 'policy_window',
        devicesWithWindow: withWindow, devicesWithoutWindow: 1 - withWindow, requestId: body.requestId, partnerGroupIds: [f.groupId],
      });
    }
    // Once for the request, and once in the create of each organization.
    expect(servers.asked).toBe(4);
  });

  runDb('sent twice, one after the other or at the same time, it makes no second deployment', async () => {
    const body = request();
    const both = await Promise.all([create(body), create(body)]);
    expect(both.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(both.find(({ status }) => status === 409)!.body).toMatchObject({ code: 'DEPLOYMENT_REQUEST_IN_PROGRESS' });
    const before = (await rowsOf(body.requestId)).map(({ id }) => id).sort();
    expect(before).toHaveLength(3);
    // One device already has its install.
    expect(await runPolicyWindowStep()).toMatchObject({ started: 1 });

    const again = await create(body);
    expect(again.status).toBe(201);
    expect(outcomes(again)).toEqual([[f.open.orgId, 'existing'], [f.later.orgId, 'existing'], [f.none.orgId, 'existing']]);
    for (const org of again.body.organizations) expect(org).not.toHaveProperty('windows');
    expect((await rowsOf(body.requestId)).map(({ id }) => id).sort()).toEqual(before);
    await runPolicyWindowStep();
    expect(await commands()).toHaveLength(1);
  });

  runDb('the ids count as the same in capital letters: two sends at the same time install once, and a later one finds all', async () => {
    const body = request();
    const capitals = { ...body, requestId: body.requestId.toUpperCase(), softwareVersionId: body.softwareVersionId.toUpperCase() };
    const both = await Promise.all([create(body), create(capitals)]);
    expect(both.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await rowsOf(body.requestId)).toHaveLength(3);
    const again = await create(capitals);
    expect(again).toMatchObject({ status: 201, body: { requestId: body.requestId } });
    expect(outcomes(again).map(([, outcome]: string[]) => outcome)).toEqual(['existing', 'existing', 'existing']);
  });

  runDb('an organization that is refused does not stop the others, and the same request makes only that one', async () => {
    await failWritesOn('software_deployments', { ops: 'INSERT', when: `NEW.org_id = '${f.later.orgId}'::uuid` });
    const body = request();
    const first = await create(body);
    expect(first.status).toBe(201);
    expect(outcomes(first)).toEqual([[f.open.orgId, 'created'], [f.later.orgId, 'not_created'], [f.none.orgId, 'created']]);
    expect(first.body.organizations[1]).not.toHaveProperty('windows');
    await clearStatementFaults();
    const kept = (await deploymentsOf(body.requestId)).map(({ id }) => id);
    expect(kept).toHaveLength(2);

    const again = await create(body);
    expect(outcomes(again)).toEqual([[f.open.orgId, 'existing'], [f.later.orgId, 'created'], [f.none.orgId, 'existing']]);
    expect(again.body.organizations[1].windows).toEqual(expected().later);
    const after = (await deploymentsOf(body.requestId)).map(({ id }) => id);
    expect(after).toHaveLength(3);
    expect(after).toEqual(expect.arrayContaining(kept));
  });

  runDb('with a start time or a window id it is refused', async () => {
    const at = ahead(DAY).toISOString();
    for (const post of [create, preview]) {
      const refused = await post(request({ scheduledAt: at }));
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe("scheduledAt: scheduledAt applies only to scheduleType 'scheduled'");
      const withId = await post(request({ maintenanceWindowId: randomUUID() }));
      expect(withId.status).toBe(400);
      expect(withId.body.error).toContain('maintenanceWindowId');
      expect(withId.body.error).not.toContain('scheduleType');
    }
    expect(await getTestDb().select().from(softwareDeployments)).toEqual([]);
  });
});

describe('while the servers are being updated', () => {
  runDb('the whole request gets the 409 of a single create, no organization has a row, and it can be sent again at once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      servers.next = [OLD_SERVER];
      const body = request();
      const refused = await create(body);
      expect(refused).toEqual({ status: 409, body: UPDATING });
      expect(servers.asked, 'no organization is begun').toBe(1);
      expect(warn.mock.calls.flat().join('\n')).toContain('old_process');
      expect(await deploymentsOf(body.requestId)).toEqual([]);
      expect(await getRedis()!.exists(fleetRequestLockKey(f.partnerId, body.requestId))).toBe(0);

      servers.next = [OLD_SERVER];
      expect(await send(`${SINGLE}?orgId=${f.open.orgId}`, {
        name: 'Reader', softwareVersionId: f.open.versionId, deploymentType: 'install', targetType: 'devices', targetIds: [f.open.deviceId], scheduleType: 'policy_window',
      }), 'the same answer').toEqual(refused);

      const again = await create(body);
      expect(again.status).toBe(201);
      expect(outcomes(again).map(([, outcome]: string[]) => outcome)).toEqual(['created', 'created', 'created']);
    } finally {
      warn.mockRestore();
    }
  });

  runDb('what is wrong with the request is said first, and the servers are not asked', async () => {
    servers.next = [OLD_SERVER];
    const used = scheduled();
    expect((await create(used)).status).toBe(201);
    expect(await create(request({ softwareVersionId: randomUUID() }))).toMatchObject({ status: 404 });
    expect(await create(request({ softwareVersionId: f.open.versionId }))).toMatchObject({ status: 400, body: { code: 'FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED' } });
    expect(await create(request({ partnerGroupIds: [randomUUID()] }))).toMatchObject({ status: 404, body: { code: 'DEVICE_GROUP_NOT_FOUND' } });
    expect(await create(request({ partnerGroupIds: [await partnerGroup(f.partnerId)] }))).toMatchObject({ status: 400, body: { code: 'NO_TARGETS' } });
    expect(await create(request({ requestId: used.requestId }))).toMatchObject({ status: 409, body: { code: 'DEPLOYMENT_REQUEST_ID_REUSED' } });
    expect(servers.asked).toBe(0);
  });

  runDb('an old server that appears in the middle stops only the organizations after it, and the same request makes only those', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      servers.next = [{ ok: true }, { ok: true }, OLD_SERVER, OLD_SERVER];
      const body = request();
      const first = await create(body);
      expect(first.status).toBe(201);
      const made = first.body.organizations.filter((org: Json) => org.outcome === 'created');
      const missing = first.body.organizations.filter((org: Json) => org.outcome === 'not_created');
      expect([made.length, missing.length]).toEqual([1, 2]);
      for (const org of missing) expect(org).toEqual({ orgId: org.orgId, orgName: org.orgName, deviceCount: 1, outcome: 'not_created', deploymentIds: [], message: UPDATING.error });
      expect((await deploymentsOf(body.requestId)).map(({ orgId }) => orgId)).toEqual([made[0].orgId]);
      const failed = await auditOf('software.deployment_request.org_failed', body.requestId, 2);
      for (const { details, result } of failed.values()) expect({ details, result }).toMatchObject({ result: 'failure', details: { message: UPDATING.error } });

      const again = await create(body);
      expect(Object.fromEntries(outcomes(again))).toEqual({ [made[0].orgId]: 'existing', [missing[0].orgId]: 'created', [missing[1].orgId]: 'created' });
      expect(await deploymentsOf(body.requestId)).toHaveLength(3);
      expect(await rowsOf(body.requestId)).toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('the same request id with another schedule type', () => {
  const REUSED = { status: 409, body: { code: 'DEPLOYMENT_REQUEST_ID_REUSED' } };

  runDb('is refused in every direction, and nothing is made', async () => {
    const at = ahead(DAY).toISOString();
    const types: Json[] = [{ scheduleType: 'policy_window' }, { scheduleType: 'immediate' }, { scheduleType: 'scheduled', scheduledAt: at }];
    for (const first of types) {
      const { scheduleType: _drop, ...body } = request();
      expect((await create({ ...body, ...first })).status).toBe(201);
      const before = await deploymentsOf(body.requestId);
      for (const other of types.filter((type) => type !== first)) {
        expect(await create({ ...body, ...other }), `${first.scheduleType}, then ${other.scheduleType}`).toMatchObject(REUSED);
      }
      expect((await create({ ...body, ...first })).status, 'the same type again').toBe(201);
      expect(await deploymentsOf(body.requestId)).toEqual(before);
    }
  });

  runDb('also after a request that failed in some organizations, and for a split into two deployments', async () => {
    await getTestDb().insert(softwareInstallMethods).values([
      { catalogId: f.catalogId, platform: 'windows', kind: 'winget', packageId: 'Vendor.App' },
      { catalogId: f.catalogId, platform: 'macos', kind: 'homebrew_cask', packageId: 'app' },
    ]);
    const mac = (await createDevice({ orgId: f.open.orgId, siteId: f.open.siteIds[1] })).id;
    await getTestDb().update(devices).set({ osType: 'macos' }).where(eq(devices.id, mac));
    await join(f.groupId, [{ id: mac, orgId: f.open.orgId }]);
    await failWritesOn('software_deployments', { ops: 'INSERT', when: `NEW.org_id <> '${f.open.orgId}'::uuid` });
    const body = request({ softwareVersionId: undefined, catalogId: f.catalogId });
    const first = await create(body);
    await clearStatementFaults();
    expect(outcomes(first)).toEqual([[f.open.orgId, 'created'], [f.later.orgId, 'not_created'], [f.none.orgId, 'not_created']]);
    expect(first.body.organizations[0]).toMatchObject({ deviceCount: 2, deploymentIds: [expect.any(String), expect.any(String)], windows: { devices: 2, withWindow: 2, openNow: 2 } });

    expect(await create({ ...body, scheduleType: 'immediate' })).toMatchObject(REUSED);
    expect(await deploymentsOf(body.requestId)).toHaveLength(2);
    expect(await commands()).toEqual([]);
    expect(outcomes(await create(body))).toEqual([[f.open.orgId, 'existing'], [f.later.orgId, 'created'], [f.none.orgId, 'created']]);
    expect((await deploymentsOf(body.requestId)).map((row) => row.scheduleType)).toEqual(Array(4).fill('policy_window'));
  });

  runDb('a request that made nothing anywhere leaves its id free', async () => {
    await failWritesOn('software_deployments', { ops: 'INSERT' });
    const body = request();
    expect(await create(body)).toMatchObject({ status: 200, body: { success: false, code: 'FLEET_DEPLOYMENT_NOT_CREATED' } });
    await clearStatementFaults();
    expect((await create({ ...body, scheduleType: 'immediate' })).status).toBe(201);
  });
});

describe('when the request lock in Redis is lost before the request ends', () => {
  const OTHER_SCHEDULE = 'This request id was already used with another schedule type. Start a new request.';

  /** Until a statement of the API waits for such a lock. */
  const waitsFor = (what: 'advisory' | 'relation') => vi.waitFor(async () => {
    const waiting = await getTestDb().execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = ${what}`);
    expect(waiting.length, `a statement waits for a lock of the kind ${what}`).toBeGreaterThan(0);
  }, { timeout: 10_000, interval: 25 });

  /** `first` has written the deployment of its first organization and not committed it when its key goes away and `second` arrives. */
  async function sideBySide(first: Json, second: Json): Promise<[Answer, Answer]> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    // Reads go on; the first device row waits.
    const blocker = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE deployment_results IN SHARE MODE`);
      locked();
      await released;
    });
    const answers: Array<Promise<Answer>> = [];
    try {
      await isLocked;
      answers.push(create(first));
      await waitsFor('relation');
      expect(await getRedis()!.del(fleetRequestLockKey(f.partnerId, first.requestId))).toBe(1);
      answers.push(create(second));
      await waitsFor('advisory');
    } finally {
      release();
      await blocker;
      await Promise.allSettled(answers);
    }
    return Promise.all(answers) as Promise<[Answer, Answer]>;
  }

  for (const [from, to] of [['policy_window', 'immediate'], ['immediate', 'policy_window']] as const) {
    runDb(`a second call with the same id, ${to} after ${from}, is refused and one schedule type exists`, async () => {
      const body = request({ scheduleType: from });
      const [first, second] = await sideBySide(body, { ...body, scheduleType: to });
      expect(second).toEqual({ status: 409, body: { code: 'DEPLOYMENT_REQUEST_ID_REUSED', error: OTHER_SCHEDULE, requestId: body.requestId } });
      expect(first.status).toBe(201);
      expect(outcomes(first)).toEqual([[f.open.orgId, 'created'], [f.later.orgId, 'created'], [f.none.orgId, 'created']]);
      expect((await deploymentsOf(body.requestId)).map((row) => row.scheduleType)).toEqual([from, from, from]);
      expect(await rowsOf(body.requestId)).toHaveLength(3);
      expect(await commands()).toHaveLength(from === 'immediate' ? 3 : 0);
    });
  }

  runDb('two calls with the same body make each organization once, and both name the same deployments', async () => {
    const body = request();
    const [first, second] = await sideBySide(body, body);
    expect([first.status, second.status]).toEqual([201, 201]);
    const rows = await deploymentsOf(body.requestId);
    expect(rows.map((row) => row.orgId).sort()).toEqual([f.open.orgId, f.later.orgId, f.none.orgId].sort());
    expect(await rowsOf(body.requestId)).toHaveLength(3);
    for (const [i, org] of first.body.organizations.entries()) {
      const other = second.body.organizations[i];
      expect([org.outcome, other.outcome].sort()).toEqual(['created', 'existing']);
      expect(org.deploymentIds).toEqual(other.deploymentIds);
    }
  });

  const elsewhere = async () => (await createOrganization({ partnerId: f.partnerId, name: '4 Elsewhere' })).id;
  /** A deployment of this request id that another call made, in an organization this request does not reach. */
  async function madeByAnotherCall(orgId: string, requestId: string) {
    await getTestDb().insert(softwareDeployments).values({
      orgId, requestId, name: 'Reader for everyone', softwareVersionId: f.versionId, deploymentType: 'install', targetType: 'devices', scheduleType: 'immediate', createdBy: f.userId,
    });
  }

  runDb('another schedule type that appears after the check and before the first organization refuses the whole request', async () => {
    const body = request();
    const orgId = await elsewhere();
    servers.onAsk = async (asked) => { if (asked === 1) await madeByAnotherCall(orgId, body.requestId); };
    expect(await create(body)).toEqual({ status: 409, body: { code: 'DEPLOYMENT_REQUEST_ID_REUSED', error: OTHER_SCHEDULE, requestId: body.requestId } });
    expect((await deploymentsOf(body.requestId)).map((row) => row.scheduleType)).toEqual(['immediate']);
  });

  runDb('one that appears after an organization was made leaves the remaining ones not created, with the same text', async () => {
    const body = request();
    const orgId = await elsewhere();
    // 1: for the request. 2: in the create of the first organization.
    servers.onAsk = async (asked) => { if (asked === 2) await madeByAnotherCall(orgId, body.requestId); };
    const answer = await create(body);
    expect(answer.status).toBe(201);
    const [made, ...missing] = [...answer.body.organizations].sort((a: Json, b: Json) => (a.orgId < b.orgId ? -1 : 1));
    expect(made).toMatchObject({ outcome: 'created' });
    expect(missing).toHaveLength(2);
    for (const org of missing) expect(org).toEqual({ orgId: org.orgId, orgName: org.orgName, deviceCount: 1, outcome: 'not_created', deploymentIds: [], message: OTHER_SCHEDULE });
    expect((await deploymentsOf(body.requestId)).filter((row) => row.scheduleType === 'policy_window').map((row) => row.orgId)).toEqual([made.orgId]);
    const audits = await auditOf('software.deployment_request.org_failed', body.requestId, 2);
    for (const { details } of audits.values()) expect(details.message).toBe(OTHER_SCHEDULE);
  });
});

// ── The reads ───────────────────────────────────────────────────────────────

describe('the reads of a request with policy_window', () => {
  runDb('say how many devices wait, only for the organizations of the caller, and what the status is while some wait for weeks', async () => {
    const requestId = randomUUID();
    const make = (org: WindowOrganization, rows: Parameters<typeof createPolicyWindowDeployment>[0]['rows']) => createPolicyWindowDeployment({ org, rows, requestId });
    await make(f.open, ['completed', 'completed']);
    await make(f.later, ['waiting', 'waiting']);
    await make(f.none, ['failed', 'waiting', 'queued', 'cancelled']);

    const all = { pending: 4, waiting: 3, inProgress: 0, completed: 2, failed: 1, cancelled: 1, total: 8 };
    expect(await listed(requestId)).toMatchObject({ organizationCount: 3, deviceCount: 8, status: 'in_progress', counts: all });
    expect(await listed(requestId, '&status=in_progress')).toBeDefined();
    expect(await listed(requestId, '&status=completed')).toBeUndefined();
    const perOrg = new Map((await detail(requestId)).organizations.map((org: Json) => [org.orgId, org.deployments[0]]));
    expect(perOrg.get(f.open.orgId)).toMatchObject({ status: 'completed', counts: { pending: 0, waiting: 0, completed: 2, total: 2 } });
    expect(perOrg.get(f.later.orgId)).toMatchObject({ status: 'pending', counts: { pending: 2, waiting: 2, total: 2 } });
    expect(perOrg.get(f.none.orgId)).toMatchObject({ status: 'in_progress', counts: { pending: 2, waiting: 1, failed: 1, cancelled: 1, total: 4 } });

    // Row security lets this person see two organizations.
    const reach = async (...orgIds: string[]) => {
      const auth = {
        scope: 'partner', partnerId: f.partnerId, orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: orgIds, user: { id: f.userId },
        canAccessOrg: (orgId: string) => orgIds.includes(orgId), orgCondition: (column: never) => inArray(column, orgIds),
      } as unknown as AuthContext;
      return withAuthDbAccessContext(auth, async () => ({
        row: (await listFleetDeploymentRequests({ auth, page: 1, limit: 10 })).data[0],
        one: await getFleetDeploymentRequest({ auth, requestId }),
      }));
    };
    const two = await reach(f.open.orgId, f.later.orgId);
    expect(two.row).toMatchObject({ organizationCount: 2, deviceCount: 4, status: 'in_progress', counts: { pending: 2, waiting: 2, completed: 2, total: 4 } });
    expect(two.one!.organizations.map((org) => org.orgId).sort()).toEqual([f.open.orgId, f.later.orgId].sort());
    expect((await reach(f.open.orgId)).row).toMatchObject({ status: 'completed', counts: { pending: 0, waiting: 0, completed: 2, total: 2 } });
    expect((await reach(f.later.orgId)).row).toMatchObject({ status: 'pending', counts: { pending: 2, waiting: 2, total: 2 } });
  });
});

// ── A whole request ─────────────────────────────────────────────────────────

/** The next minute of the scheduler, with every waiting device due. */
async function step() {
  await getTestDb().update(deploymentResults).set({ windowNextCheckAt: ago(1000) })
    .where(and(eq(deploymentResults.status, 'pending'), isNotNull(deploymentResults.windowNextCheckAt)));
  return runPolicyWindowStep();
}
/** The heartbeat takes the install, and the agent answers over its socket. */
async function installs(org: WindowOrganization & { deviceId: string }) {
  const { deviceId } = org;
  const agentId = await deviceAgentId(deviceId);
  const [command, ...more] = await withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }));
  expect(command).toMatchObject({ type: 'software_install' });
  expect(more).toEqual([]);
  const handlers = createAgentWsHandlers(agentId, { agentId, siteId: org.siteIds[0], installIncarnation: 1, deviceId, orgId: org.orgId, partnerId: f.partnerId });
  const socket = { send: () => {} } as never;
  await handlers.onOpen({}, socket);
  try {
    await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId: command!.id, status: 'completed', exitCode: 0, stdout: 'installed' }) } as MessageEvent, socket);
  } finally {
    await handlers.onClose({}, socket);
  }
}

runDb('one request over three organizations: each device follows its own window, and the request ends as finished', async () => {
  const body = request();
  expect((await create(body)).status).toBe(201);
  const state = async () => {
    const { status, counts: all } = await listed(body.requestId);
    const { organizations } = await detail(body.requestId);
    return { status, waiting: all.waiting, orgs: organizations.map((org: Json) => org.deployments[0].status) };
  };
  expect(await state()).toEqual({ status: 'pending', waiting: 3, orgs: ['pending', 'pending', 'pending'] });

  // Only the first organization has a window now.
  expect(await step()).toEqual({ read: 3, started: 1, ended: 0 });
  expect((await commands()).map((command) => command.deviceId)).toEqual([f.open.deviceId]);
  expect(await state()).toEqual({ status: 'in_progress', waiting: 2, orgs: ['in_progress', 'pending', 'pending'] });
  await installs(f.open);
  expect(await state()).toEqual({ status: 'in_progress', waiting: 2, orgs: ['completed', 'pending', 'pending'] });

  // A week later the window of the second one opens. The first one gets nothing more.
  await getTestDb().update(configPolicyMaintenanceSettings).set(openWindowSettings()).where(inArray(
    configPolicyMaintenanceSettings.featureLinkId,
    getTestDb().select({ id: configPolicyFeatureLinks.id }).from(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.configPolicyId, f.later.policyId)),
  ));
  expect(await step()).toEqual({ read: 2, started: 1, ended: 0 });
  await installs(f.later);
  expect(await state()).toEqual({ status: 'in_progress', waiting: 1, orgs: ['completed', 'completed', 'pending'] });

  // No window came for the third one in 35 days.
  const third = (await deploymentsOf(body.requestId)).find((row) => row.orgId === f.none.orgId)!;
  await getTestDb().update(deploymentResults).set({ windowWaitUntil: ago(MINUTE) }).where(eq(deploymentResults.deploymentId, third.id));
  expect(await step()).toEqual({ read: 1, started: 0, ended: 1 });
  expect(await state()).toEqual({ status: 'completed_with_errors', waiting: 0, orgs: ['completed', 'completed', 'failed'] });
  expect(await commands()).toHaveLength(2);

  // Retried with a policy, it ends as completed.
  await getTestDb().update(configurationPolicies).set({ status: 'active' }).where(eq(configurationPolicies.id, f.none.policyId));
  expect((await send(`${SINGLE}/${third.id}/retry?orgId=${f.none.orgId}`, { deviceIds: [f.none.deviceId] })).status).toBe(200);
  expect(await state()).toMatchObject({ status: 'in_progress', waiting: 1 });
  expect(await step()).toMatchObject({ started: 1 });
  await installs(f.none);
  expect(await state()).toEqual({ status: 'completed', waiting: 0, orgs: ['completed', 'completed', 'completed'] });
});
