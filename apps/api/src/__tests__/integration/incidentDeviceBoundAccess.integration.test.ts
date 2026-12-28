/**
 * What a caller bound to an exact list of devices receives at every incident
 * door, on real Postgres.
 *
 *   REST: list (and its total), feed, detail, report, contain, close.
 *   Assistant (the same handlers serve MCP): list_incidents,
 *   get_incident_timeline, generate_incident_report, execute_containment,
 *   collect_evidence, create_incident.
 *
 * The two shapes of a device-bound caller (services/aiAgents/agentAuthContext.ts):
 *   - `run`: a run on one device, `allowedSiteIds` = that device's site plus
 *     `allowedDeviceIds` = that device;
 *   - `scoped`: a run over a list of devices, `allowedDeviceIds` only.
 * Both are bound to dL. Only agent runs carry `allowedDeviceIds`; no REST
 * session does. The REST doors are driven with the same shape set on the
 * request after sign-in, so the shared rules each door applies are pinned at
 * that door too.
 *
 * Fixture: org A with sites S1 and S2; dL and dU in S1 (dU is in the caller's
 * site but not on its list), dO in S2. Incidents: `listed` [dL], `unlisted`
 * [dU], `mixed` [dU, dO, dL], `no device` []. The mixed incident carries an
 * action of every placement on each device, an isolation episode with no
 * action on dU and on dO, and a timeline line about each.
 *
 * A device on the list's site but not on the list is held to exactly what an
 * out-of-site device is: neither its id, its actions nor its timeline text
 * reach the caller, and an incident naming only it is not found. An incident
 * naming no device is never shown to a device-bound caller.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/incidentDeviceBoundAccess.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queueCommandMock, publishEventMock } = vi.hoisted(() => ({
  queueCommandMock: vi.fn(async (..._args: unknown[]) => ({ command: { id: crypto.randomUUID(), status: 'pending' } })),
  publishEventMock: vi.fn(async (..._args: unknown[]) => 'test-event-id'),
}));

vi.mock('../../services/aiDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiDispatch')>();
  return { ...actual, aiQueueCommandForExecution: queueCommandMock };
});
vi.mock('../../services/eventBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/eventBus')>();
  return { ...actual, publishEvent: publishEventMock };
});

import { Hono, type Context, type Next } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { incidentRoutes } from '../../routes/incidents';
import {
  deviceCommands, deviceNetworkIsolations, devices, incidentActions, incidentEvidence, incidents, organizationUsers,
} from '../../db/schema';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { authMiddleware, buildDbAccessContext, buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { executeTool } from '../../services/aiTools';
import { OUTSIDE_ACCESS_SUMMARY } from '../../services/incidentAccess';
import { clearPermissionCache } from '../../services/permissions';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, createDevice, createOrganization, createPartner, createRole, createSite, createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const RESPONDER = [
  { resource: 'alerts', action: 'read' },
  { resource: 'alerts', action: 'write' },
  { resource: 'devices', action: 'read' },
  { resource: 'tickets', action: 'read' },
];

const TEXT_U = 'Access denied: C:\\UNLISTED-PRIVATE\\tool.exe';
const TEXT_O = 'Access denied: C:\\OTHER-SITE-PRIVATE\\tool.exe';
const INCIDENT_DENIED = 'Incident not found or access denied';
const DEVICE_DENIED = 'Device not found or access denied';
const DEVICE_LIST_HEADER = 'x-test-device-list';

type Bound = 'run' | 'scoped';
type Who = Bound | 'org';

/**
 * REST app: the real sign-in, then the device list a device-bound caller
 * carries, set on the signed-in context. The routes' own `authMiddleware`
 * sees the context already set and passes through.
 */
const app = new Hono();
app.use('/incidents/*', (c: Context, next: Next) => authMiddleware(c, async () => {
  const list = c.req.header(DEVICE_LIST_HEADER);
  if (list !== undefined) c.set('auth', { ...(c.get('auth') as AuthContext), allowedDeviceIds: list.split(',') });
  await next();
}));
app.route('/incidents', incidentRoutes);

type Actor = { token: string; deviceList?: string };

function call(actor: Actor, method: string, path: string, body?: Record<string, unknown>) {
  return app.request(`/incidents${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${actor.token}`,
      'Content-Type': 'application/json',
      ...(actor.deviceList !== undefined ? { [DEVICE_LIST_HEADER]: actor.deviceList } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function toolAuth(
  user: { id: string; email: string }, roleId: string, partnerId: string, orgId: string,
  opts: { allowedSiteIds?: string[]; allowedDeviceIds?: string[] } = {},
): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([orgId]);
  return {
    principal: { kind: 'user_session' },
    user: { id: user.id, email: user.email, name: 'Responder', isPlatformAdmin: false },
    token: { sub: user.id, email: user.email, roleId, orgId, partnerId, scope: 'organization', type: 'access', mfa: true },
    partnerId,
    orgId,
    scope: 'organization',
    accessibleOrgIds: [orgId],
    orgCondition,
    canAccessOrg,
    allowedSiteIds: opts.allowedSiteIds,
    allowedDeviceIds: opts.allowedDeviceIds,
    canAccessSite: (s: string | null | undefined) => (!opts.allowedSiteIds ? true : !!s && opts.allowedSiteIds.includes(s)),
    aiOrigin: { kind: 'ai_assistant', sessionId: 'incident-device-bound' },
  } as unknown as AuthContext;
}

async function seed() {
  clearPermissionCache();
  const u = randomUUID().slice(0, 8);
  const db = getTestDb() as any;
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const s1 = await createSite({ orgId: orgA.id });
  const s2 = await createSite({ orgId: orgA.id });
  const dL = (await createDevice({ orgId: orgA.id, siteId: s1.id })).id;
  const dU = (await createDevice({ orgId: orgA.id, siteId: s1.id })).id;
  const dO = (await createDevice({ orgId: orgA.id, siteId: s2.id })).id;
  await db.update(devices).set({ status: 'online' }).where(inArray(devices.id, [dL, dU, dO]));

  const role = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id });
  await grantRolePermissions(role.id, RESPONDER);
  const mint = (user: { id: string; email: string }) => createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: orgA.id, partnerId: partner.id,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  // `run` signs in as a member restricted to S1; `scoped` and `org` as org-wide members.
  const siteUser = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `idb-site-${u}@example.test` });
  await assignUserToOrganization(siteUser.id, orgA.id, role.id);
  await db.update(organizationUsers).set({ siteIds: [s1.id] }).where(eq(organizationUsers.userId, siteUser.id));
  const orgUser = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `idb-org-${u}@example.test` });
  await assignUserToOrganization(orgUser.id, orgA.id, role.id);

  const rest: Record<Who, Actor> = {
    run: { token: await mint(siteUser), deviceList: dL },
    scoped: { token: await mint(orgUser), deviceList: dL },
    org: { token: await mint(orgUser) },
  };
  const assistant: Record<Who, AuthContext> = {
    run: toolAuth(siteUser, role.id, partner.id, orgA.id, { allowedSiteIds: [s1.id], allowedDeviceIds: [dL] }),
    scoped: toolAuth(orgUser, role.id, partner.id, orgA.id, { allowedDeviceIds: [dL] }),
    org: toolAuth(orgUser, role.id, partner.id, orgA.id),
  };
  const dbContext = (who: Who): DbAccessContext => buildDbAccessContext({
    scope: 'organization', orgId: orgA.id, accessibleOrgIds: [orgA.id], partnerId: partner.id,
    userId: who === 'run' ? siteUser.id : orgUser.id,
  });
  return { db, orgA, s1, s2, dL, dU, dO, rest, assistant, dbContext };
}

type World = Awaited<ReturnType<typeof seed>>;

async function tool(w: World, who: Who, name: string, input: Record<string, unknown>) {
  const raw = await withDbAccessContext(w.dbContext(who), () => executeTool(name, input, w.assistant[who]));
  return JSON.parse(raw) as Record<string, any>;
}

async function insertIncident(w: World, title: string, affectedDevices: string[], status: 'detected' | 'contained' = 'detected') {
  const [row] = await w.db.insert(incidents).values({
    orgId: w.orgA.id, title, classification: 'malware', severity: 'p2', status, detectedAt: new Date(), affectedDevices,
  }).returning({ id: incidents.id });
  return row.id as string;
}

const LISTED_ACTIONS = ['older row, command on dL', 'on dL', 'recorded by hand'];
const ALL_ACTIONS = [
  'older row, command on dL', 'older row, command on dO', 'older row, command on dU', 'older row, command removed',
  'on dL', 'on dO', 'on dU', 'recorded by hand',
];

/**
 * The mixed incident [dU, dO, dL]: an action of every placement on each
 * device, an isolation episode with no action on dU and on dO, and a timeline
 * whose lines refer to each.
 */
async function seedMixed(w: World, title = 'mixed', status: 'detected' | 'contained' = 'detected') {
  const at = (n: number) => new Date(Date.UTC(2026, 10, 2, 0, n)).toISOString();
  const id = await insertIncident(w, title, [w.dU, w.dO, w.dL], status);
  const cmd = async (deviceId: string) => {
    const [row] = await w.db.insert(deviceCommands).values({ deviceId, type: 'execute_containment' }).returning({ id: deviceCommands.id });
    return row.id as string;
  };
  const c = { L: await cmd(w.dL), U: await cmd(w.dU), O: await cmd(w.dO) };
  const legacy = { L: await cmd(w.dL), U: await cmd(w.dU), O: await cmd(w.dO) };
  const actionRows: Record<string, Record<string, unknown> | null> = {
    'on dL': { commandId: c.L, deviceId: w.dL, siteId: w.s1.id },
    'on dU': { commandId: c.U, commandStatus: 'failed', error: TEXT_U, deviceId: w.dU, siteId: w.s1.id },
    'on dO': { commandId: c.O, commandStatus: 'failed', error: TEXT_O, deviceId: w.dO, siteId: w.s2.id },
    'older row, command on dL': { commandId: legacy.L },
    'older row, command on dU': { commandId: legacy.U },
    'older row, command on dO': { commandId: legacy.O },
    'older row, command removed': { commandId: randomUUID() },
    'recorded by hand': null,
  };
  const ids: Record<string, string> = {};
  for (const [description, result] of Object.entries(actionRows)) {
    const [row] = await w.db.insert(incidentActions).values({
      incidentId: id, orgId: w.orgA.id, actionType: 'process_kill', description, result,
      status: 'completed', executedBy: 'brain', executedAt: new Date(),
    }).returning({ id: incidentActions.id });
    ids[description] = row.id;
  }
  const episode = async (deviceId: string) => {
    const [row] = await w.db.insert(deviceNetworkIsolations).values({
      orgId: w.orgA.id, deviceId, incidentId: id, incidentActionId: null,
      breakGlassSecretEnc: '', requestedByKind: 'brain', reason: 'contain', expiresAt: new Date(Date.now() + 3_600_000),
      state: 'released', desiredState: 'released',
    }).returning({ id: deviceNetworkIsolations.id });
    return row.id as string;
  };
  const isoU = await episode(w.dU);
  const isoO = await episode(w.dO);
  await w.db.insert(incidentEvidence).values({
    incidentId: id, orgId: w.orgA.id, evidenceType: 'log', collectedAt: new Date(), storagePath: 's3://evidence/a.log',
  });
  const placed = (n: number, key: 'L' | 'U' | 'O', device: string, error?: string) => ({
    at: at(n), type: error ? 'containment_failed' : 'containment_executed', actor: 'brain',
    summary: `Containment: process_kill on device ${device} (${error ? 'failed' : 'completed'})`,
    metadata: { actionId: ids[`on d${key}`], commandId: c[key], ...(error ? { error } : {}) },
  });
  const legacyLine = (n: number, key: 'L' | 'U' | 'O', device: string) => ({
    at: at(n), type: 'containment_executed', actor: 'brain', summary: `Containment on ${device} (completed)`,
    metadata: { commandId: legacy[key] },
  });
  const isolationLine = (n: number, isolationId: string) => ({
    at: at(n), type: 'isolation_policy_changed', actor: 'system', summary: 'isolation_policy_changed', metadata: { isolationId, generation: 1 },
  });
  const timeline = [
    /* 0 */ { at: at(0), type: 'incident_created', actor: 'user', summary: 'Incident created', metadata: { affectedDevices: 3 } },
    /* 1 */ placed(1, 'L', w.dL),
    /* 2 */ placed(2, 'U', w.dU, TEXT_U),
    /* 3 */ placed(3, 'O', w.dO, TEXT_O),
    /* 4 */ legacyLine(4, 'L', w.dL),
    /* 5 */ legacyLine(5, 'U', w.dU),
    /* 6 */ legacyLine(6, 'O', w.dO),
    /* 7 */ isolationLine(7, isoU),
    /* 8 */ isolationLine(8, isoO),
    /* 9 */ { at: at(9), type: 'evidence_collected', actor: 'user', summary: 'Collected log evidence', metadata: { evidenceType: 'log' } },
  ];
  await w.db.update(incidents).set({ timeline }).where(eq(incidents.id, id));
  return { id, timeline, hidden: [w.dU, w.dO, c.U, c.O, legacy.U, legacy.O, isoU, isoO, 'UNLISTED-PRIVATE', 'OTHER-SITE-PRIVATE'] };
}

type Mixed = Awaited<ReturnType<typeof seedMixed>>;

const KEPT = [0, 1, 4, 9];
const ABOUT_UNLISTED = [2, 5, 7];
const ABOUT_OTHER_SITE = [3, 6, 8];

/** Nothing about dU or dO: no id, command, episode or agent text. */
function expectNothingUnlisted(m: Mixed, value: unknown) {
  const text = JSON.stringify(value);
  for (const hidden of m.hidden) expect(text).not.toContain(hidden);
}

/**
 * The device-bound caller's timeline: lines about dL and lines naming no
 * device whole; each line about dU reduced exactly as the matching line about
 * the out-of-site dO is.
 */
function expectBoundTimeline(m: Mixed, timeline: any[]) {
  expect(timeline).toHaveLength(m.timeline.length);
  expectNothingUnlisted(m, timeline);
  const byAt = new Map(timeline.map((e) => [e.at, e]));
  for (const kept of KEPT) expect(byAt.get(m.timeline[kept]!.at)).toEqual(m.timeline[kept]);
  const reduced = (n: number) => {
    const { at, ...rest } = byAt.get(m.timeline[n]!.at);
    expect(at).toBe(m.timeline[n]!.at);
    return rest;
  };
  ABOUT_UNLISTED.forEach((n, i) => {
    expect(reduced(n)).toEqual({
      type: m.timeline[n]!.type, actor: m.timeline[n]!.actor, summary: OUTSIDE_ACCESS_SUMMARY, metadata: { outsideAccess: true },
    });
    expect(reduced(n)).toEqual(reduced(ABOUT_OTHER_SITE[i]!));
  });
}

function expectFullTimeline(m: Mixed, timeline: any[]) {
  expect([...timeline].sort((a, b) => a.at.localeCompare(b.at))).toEqual(m.timeline);
}

describe('REST incident doors, device-bound caller (real Postgres)', () => {
  runDb('list, total, feed, detail and report hold a device off the caller\'s list to what an out-of-site device gets', async () => {
    const w = await seed();
    const listed = await insertIncident(w, 'listed', [w.dL]);
    const unlisted = await insertIncident(w, 'unlisted', [w.dU]);
    const none = await insertIncident(w, 'no device', []);
    const m = await seedMixed(w);

    for (const who of ['run', 'scoped'] as const) {
      const list = await (await call(w.rest[who], 'GET', '?limit=100')).json();
      expect(list.data.map((r: any) => r.title).sort()).toEqual(['listed', 'mixed']);
      expect(list.pagination.total).toBe(2);
      const row = list.data.find((r: any) => r.id === m.id);
      expect(row.affectedDevices).toEqual([w.dL]);
      expect(row).not.toHaveProperty('timeline');

      const feed = await (await call(w.rest[who], 'GET', '/feed?kind=tracked&limit=100')).json();
      expect(feed.data.map((r: any) => r.trackedIncidentId).sort()).toEqual([listed, m.id].sort());
      expect(feed.pagination.total).toBe(2);
      expect(feed.data.find((r: any) => r.trackedIncidentId === m.id).deviceId).toBe(w.dL);

      const detail = await (await call(w.rest[who], 'GET', `/${m.id}`)).json();
      expect(detail.incident.affectedDevices).toEqual([w.dL]);
      expect(detail.incident).not.toHaveProperty('timeline');
      expectBoundTimeline(m, detail.timeline);
      expect(detail.actions.map((a: any) => a.description).sort()).toEqual(LISTED_ACTIONS);
      expect(detail.evidence).toHaveLength(1);
      expectNothingUnlisted(m, detail);

      const report = await (await call(w.rest[who], 'GET', `/${m.id}/report`)).json();
      expectBoundTimeline(m, report.report.timeline);
      expect(report.report.actionSummary.total).toBe(LISTED_ACTIONS.length);
      expectNothingUnlisted(m, report);

      expect((await call(w.rest[who], 'GET', `/${listed}`)).status).toBe(200);
      for (const id of [unlisted, none]) {
        expect((await call(w.rest[who], 'GET', `/${id}`)).status).toBe(404);
        expect((await call(w.rest[who], 'GET', `/${id}/report`)).status).toBe(404);
      }
    }

    // The same requests without a device list see every incident in full.
    const all = await (await call(w.rest.org, 'GET', '?limit=100')).json();
    expect(all.data.map((r: any) => r.title).sort()).toEqual(['listed', 'mixed', 'no device', 'unlisted']);
    const full = await (await call(w.rest.org, 'GET', `/${m.id}`)).json();
    expect(full.incident.affectedDevices).toEqual([w.dU, w.dO, w.dL]);
    expectFullTimeline(m, full.timeline);
    expect(full.actions.map((a: any) => a.description).sort()).toEqual(ALL_ACTIONS);
  });

  runDb('contain and close return the incident narrowed the same way, and refuse an incident not in reach', async () => {
    const w = await seed();
    for (const who of ['run', 'scoped'] as const) {
      const contained = await seedMixed(w, `contain-${who}`);
      const res = await call(w.rest[who], 'POST', `/${contained.id}/contain`, {
        actionType: 'note', description: 'Stopped by hand', status: 'failed',
      });
      expect(res.status).toBe(200);
      const containBody = await res.json();
      expect(containBody.incident.affectedDevices).toEqual([w.dL]);
      expectNothingUnlisted(contained, containBody);
      const added = containBody.incident.timeline.filter((e: any) => !contained.timeline.some((s) => s.at === e.at));
      expect(added.map((e: any) => e.summary)).toEqual(['Stopped by hand']);

      const closing = await seedMixed(w, `close-${who}`, 'contained');
      const closed = await call(w.rest[who], 'POST', `/${closing.id}/close`, { summary: 'Done' });
      expect(closed.status).toBe(200);
      const closeBody = await closed.json();
      expect(closeBody.affectedDevices).toEqual([w.dL]);
      expectNothingUnlisted(closing, closeBody);

      const unlisted = await insertIncident(w, `unlisted-${who}`, [w.dU], 'contained');
      const none = await insertIncident(w, `none-${who}`, [], 'contained');
      for (const id of [unlisted, none]) {
        expect((await call(w.rest[who], 'POST', `/${id}/contain`, { actionType: 'note', description: 'Stopped by hand', status: 'failed' })).status).toBe(404);
        expect((await call(w.rest[who], 'POST', `/${id}/close`, { summary: 'Done' })).status).toBe(404);
        const [row] = await w.db.select({ status: incidents.status }).from(incidents).where(eq(incidents.id, id));
        expect(row.status).toBe('contained');
        expect(await w.db.select({ id: incidentActions.id }).from(incidentActions).where(eq(incidentActions.incidentId, id))).toHaveLength(0);
      }
    }
  });
});

describe('assistant incident tools, device-bound caller (real Postgres)', () => {
  beforeEach(() => {
    queueCommandMock.mockClear();
    publishEventMock.mockClear();
  });

  runDb('list, timeline and report hold a device off the caller\'s list to what an out-of-site device gets', async () => {
    const w = await seed();
    await insertIncident(w, 'listed', [w.dL]);
    const unlisted = await insertIncident(w, 'unlisted', [w.dU]);
    const none = await insertIncident(w, 'no device', []);
    const m = await seedMixed(w);

    for (const who of ['run', 'scoped'] as const) {
      const list = await tool(w, who, 'list_incidents', {});
      expect(list.incidents.map((r: any) => r.title).sort()).toEqual(['listed', 'mixed']);
      expect(list.total).toBe(2);

      const timeline = await tool(w, who, 'get_incident_timeline', { incidentId: m.id, includeEvidenceMetadata: true });
      expect(timeline.incident.affectedDevices).toEqual([w.dL]);
      expectBoundTimeline(m, timeline.timeline);
      expect(timeline.actions.map((a: any) => a.description).sort()).toEqual(LISTED_ACTIONS);
      expectNothingUnlisted(m, timeline);

      const report = await tool(w, who, 'generate_incident_report', { incidentId: m.id });
      expect(report.report.affectedDevices).toEqual([w.dL]);
      expectBoundTimeline(m, report.timeline);
      expect(report.actionsSummary.total).toBe(LISTED_ACTIONS.length);
      expectNothingUnlisted(m, report);

      for (const id of [unlisted, none]) {
        expect((await tool(w, who, 'get_incident_timeline', { incidentId: id })).error).toBeTruthy();
        expect((await tool(w, who, 'generate_incident_report', { incidentId: id })).error).toBeTruthy();
      }
    }

    const orgList = await tool(w, 'org', 'list_incidents', {});
    expect(orgList.incidents.map((r: any) => r.title).sort()).toEqual(['listed', 'mixed', 'no device', 'unlisted']);
    const orgTimeline = await tool(w, 'org', 'get_incident_timeline', { incidentId: m.id });
    expect(orgTimeline.incident.affectedDevices).toEqual([w.dU, w.dO, w.dL]);
    expectFullTimeline(m, orgTimeline.timeline);
  });

  runDb('containment and evidence collection refuse an incident naming only a device off the list, and the device itself', async () => {
    const w = await seed();
    const unlisted = await insertIncident(w, 'unlisted', [w.dU]);
    const none = await insertIncident(w, 'no device', []);
    const m = await seedMixed(w);
    const actionsOf = async (id: string) =>
      w.db.select({ id: incidentActions.id }).from(incidentActions).where(eq(incidentActions.incidentId, id));
    const extras = {
      execute_containment: { actionType: 'process_kill', parameters: { pid: 4242 }, approvalRef: 'device-bound-approval' },
      collect_evidence: { evidenceTypes: ['logs'] },
    } as const;

    for (const who of ['run', 'scoped'] as const) {
      for (const [name, extra] of Object.entries(extras)) {
        // The incident is the only thing out of reach: the device is on the list.
        for (const id of [unlisted, none]) {
          expect(await tool(w, who, name, { incidentId: id, deviceId: w.dL, ...extra })).toEqual({ error: INCIDENT_DENIED });
          expect(await actionsOf(id)).toHaveLength(0);
        }
        expect(await tool(w, who, name, { incidentId: m.id, deviceId: w.dU, ...extra })).toEqual({ error: DEVICE_DENIED });
        expect(queueCommandMock).not.toHaveBeenCalled();
      }
    }

    const before = (await actionsOf(m.id)).length;
    const ok = await tool(w, 'scoped', 'execute_containment', { incidentId: m.id, deviceId: w.dL, ...extras.execute_containment });
    expect(ok.success).toBe(true);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
    expect(queueCommandMock.mock.calls[0]![2]).toBe(w.dL);
    expect(await actionsOf(m.id)).toHaveLength(before + 1);
  });

  runDb('create_incident accepts the listed device and refuses one off the list', async () => {
    const w = await seed();
    const base = { title: 'bound create', classification: 'malware', severity: 'p3' };
    const count = async () => (await w.db.select({ id: incidents.id }).from(incidents).where(eq(incidents.orgId, w.orgA.id))).length;
    for (const who of ['run', 'scoped'] as const) {
      const start = await count();
      expect(await tool(w, who, 'create_incident', { ...base, affectedDeviceIds: [w.dU] })).toEqual({ error: DEVICE_DENIED });
      expect(await tool(w, who, 'create_incident', { ...base, affectedDeviceIds: [w.dL, w.dU] })).toEqual({ error: DEVICE_DENIED });
      expect(await count()).toBe(start);
      const ok = await tool(w, who, 'create_incident', { ...base, affectedDeviceIds: [w.dL] });
      expect(ok.error).toBeUndefined();
      expect(await count()).toBe(start + 1);
    }
  });
});
