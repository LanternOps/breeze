/**
 * What of an incident each kind of caller receives, at every door that returns
 * incident content, on real Postgres:
 *
 *   REST: list, feed, detail, report, and the incident returned by contain
 *   and close. Assistant (the same handlers serve MCP): list_incidents,
 *   get_incident_timeline, generate_incident_report.
 *
 * Callers: site (an org-A member restricted to site S1), org (an unrestricted
 * org-A member), partner (partner staff with access to every org), other (a
 * member of org B under another partner).
 *
 * Fixture: sites S1, S2 in org A; devices dA1@S1, dA2@S2, dB in org B. The
 * incident M names [dA2, dA1] (an out-of-site device first), carries actions
 * of every placement and a timeline whose entries refer to those actions, an
 * isolation episode, and an action that no longer exists.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/incidentContentScope.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { incidentRoutes } from '../../routes/incidents';
import {
  deviceCommands, deviceNetworkIsolations, devices, incidentActions, incidentEvidence, incidents, organizationUsers,
} from '../../db/schema';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { executeTool } from '../../services/aiTools';
import { clearPermissionCache } from '../../services/permissions';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createDevice, createOrganization, createPartner, createRole,
  createSite, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const RESPONDER = [
  { resource: 'alerts', action: 'read' },
  { resource: 'alerts', action: 'write' },
  { resource: 'devices', action: 'read' },
  { resource: 'tickets', action: 'read' },
];

/** Agent error text a containment on dA2 brought back; must not reach a site-1 reader. */
const AGENT_TEXT = 'Access denied: C:\\HOST2-PRIVATE\\tool.exe';

type Who = 'site' | 'org' | 'partner' | 'other';
type Actor = { token: string; orgQuery: string };

const app = new Hono();
app.route('/incidents', incidentRoutes);

function call(actor: Actor, method: string, path: string, body?: Record<string, unknown>) {
  const sep = path.includes('?') ? '&' : '?';
  return app.request(`/incidents${path}${actor.orgQuery ? `${sep}${actor.orgQuery}` : ''}`, {
    method,
    headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function mint(user: { id: string; email: string }, roleId: string, partnerId: string, orgId: string | null) {
  return createAccessToken({
    sub: user.id, email: user.email, roleId, orgId, partnerId,
    scope: orgId ? 'organization' : 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

function assistantAuth(
  user: { id: string; email: string }, roleId: string, partnerId: string, orgId: string,
  opts: { partner?: boolean; allowedSiteIds?: string[] } = {},
): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([orgId]);
  return {
    principal: { kind: 'user_session' },
    user: { id: user.id, email: user.email, name: 'Responder', isPlatformAdmin: false },
    token: { sub: user.id, email: user.email, roleId, orgId: opts.partner ? null : orgId, partnerId, scope: opts.partner ? 'partner' : 'organization', type: 'access', mfa: true },
    partnerId,
    orgId,
    scope: opts.partner ? 'partner' : 'organization',
    accessibleOrgIds: [orgId],
    partnerOrgAccess: opts.partner ? 'all' : undefined,
    orgCondition,
    canAccessOrg,
    allowedSiteIds: opts.allowedSiteIds,
    canAccessSite: (s: string | null | undefined) => (!opts.allowedSiteIds ? true : !!s && opts.allowedSiteIds.includes(s)),
    aiOrigin: { kind: 'ai_assistant', sessionId: 'incident-content-scope' },
  } as unknown as AuthContext;
}

async function seed() {
  clearPermissionCache();
  const u = randomUUID().slice(0, 8);
  const db = getTestDb() as any;
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const partnerB = await createPartner();
  const orgB = await createOrganization({ partnerId: partnerB.id });
  const s1 = await createSite({ orgId: orgA.id });
  const s2 = await createSite({ orgId: orgA.id });
  const sB = await createSite({ orgId: orgB.id });
  const dA1 = (await createDevice({ orgId: orgA.id, siteId: s1.id })).id;
  const dA2 = (await createDevice({ orgId: orgA.id, siteId: s2.id })).id;
  const dB = (await createDevice({ orgId: orgB.id, siteId: sB.id })).id;
  // A device that is removed again: an incident naming only it names no device.
  const dGone = (await createDevice({ orgId: orgA.id, siteId: s1.id })).id;
  await db.delete(devices).where(eq(devices.id, dGone));

  const orgRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id });
  await grantRolePermissions(orgRole.id, RESPONDER);
  const siteUser = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `ics-site-${u}@example.test` });
  await assignUserToOrganization(siteUser.id, orgA.id, orgRole.id);
  await db.update(organizationUsers).set({ siteIds: [s1.id] }).where(eq(organizationUsers.userId, siteUser.id));
  const orgUser = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `ics-org-${u}@example.test` });
  await assignUserToOrganization(orgUser.id, orgA.id, orgRole.id);
  const pRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(pRole.id, RESPONDER);
  const partnerStaff = await createUser({ partnerId: partner.id, email: `ics-p-${u}@example.test` });
  await assignUserToPartner(partnerStaff.id, partner.id, pRole.id, 'all');
  const bRole = await createRole({ scope: 'organization', orgId: orgB.id, partnerId: partnerB.id });
  await grantRolePermissions(bRole.id, RESPONDER);
  const otherUser = await createUser({ partnerId: partnerB.id, orgId: orgB.id, email: `ics-b-${u}@example.test` });
  await assignUserToOrganization(otherUser.id, orgB.id, bRole.id);

  const rest: Record<Who, Actor> = {
    site: { token: await mint(siteUser, orgRole.id, partner.id, orgA.id), orgQuery: '' },
    org: { token: await mint(orgUser, orgRole.id, partner.id, orgA.id), orgQuery: '' },
    partner: { token: await mint(partnerStaff, pRole.id, partner.id, null), orgQuery: `orgId=${orgA.id}` },
    other: { token: await mint(otherUser, bRole.id, partnerB.id, orgB.id), orgQuery: '' },
  };
  const assistant: Record<Who, AuthContext> = {
    site: assistantAuth(siteUser, orgRole.id, partner.id, orgA.id, { allowedSiteIds: [s1.id] }),
    org: assistantAuth(orgUser, orgRole.id, partner.id, orgA.id),
    partner: assistantAuth(partnerStaff, pRole.id, partner.id, orgA.id, { partner: true }),
    other: assistantAuth(otherUser, bRole.id, partnerB.id, orgB.id),
  };
  const dbContext: Record<Who, DbAccessContext> = {
    site: { scope: 'organization', orgId: orgA.id, accessibleOrgIds: [orgA.id], accessiblePartnerIds: [], userId: siteUser.id, currentPartnerId: partner.id },
    org: { scope: 'organization', orgId: orgA.id, accessibleOrgIds: [orgA.id], accessiblePartnerIds: [], userId: orgUser.id, currentPartnerId: partner.id },
    partner: { scope: 'partner', orgId: null, accessibleOrgIds: [orgA.id], accessiblePartnerIds: [partner.id], userId: partnerStaff.id, currentPartnerId: partner.id },
    other: { scope: 'organization', orgId: orgB.id, accessibleOrgIds: [orgB.id], accessiblePartnerIds: [], userId: otherUser.id, currentPartnerId: partnerB.id },
  };
  return { db, partner, orgA, orgB, s1, s2, dA1, dA2, dB, dGone, rest, assistant, dbContext };
}

type World = Awaited<ReturnType<typeof seed>>;

async function tool(w: World, who: Who, name: string, input: Record<string, unknown>) {
  const raw = await withDbAccessContext(w.dbContext[who], () => executeTool(name, input, w.assistant[who]));
  return { raw, body: JSON.parse(raw) as Record<string, any> };
}

/**
 * The incident M: names [dA2, dA1]; eight actions of every placement; a
 * timeline whose entries refer to them, to an isolation episode on dA2 and to
 * an action that no longer exists.
 */
async function seedIncidentM(w: World, title = 'M', status: 'detected' | 'contained' = 'detected') {
  const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString();
  const [incident] = await w.db.insert(incidents).values({
    orgId: w.orgA.id, title, classification: 'malware', severity: 'p2', status, detectedAt: new Date(),
    affectedDevices: [w.dA2, w.dA1],
  }).returning({ id: incidents.id });
  const id = incident.id as string;

  const cmd = async (deviceId: string) => {
    const [row] = await w.db.insert(deviceCommands).values({ deviceId, type: 'execute_containment' }).returning({ id: deviceCommands.id });
    return row.id as string;
  };
  const c1 = await cmd(w.dA1);
  const c2 = await cmd(w.dA2);
  const cLegacy = await cmd(w.dA1);
  const placedOn = (deviceId: string, siteId: string) => ({ deviceId, siteId });
  const actionRows: Record<string, Record<string, unknown> | null> = {
    'on dA1': { commandId: c1, ...placedOn(w.dA1, w.s1.id) },
    'on dA2': { commandId: c2, commandStatus: 'failed', error: AGENT_TEXT, ...placedOn(w.dA2, w.s2.id) },
    'recorded by hand': null,
    'in-site, never dispatched': { commandId: randomUUID(), commandStatus: 'not_dispatched', error: 'refused', ...placedOn(w.dA1, w.s1.id) },
    'in-site, command removed': { commandId: randomUUID(), commandStatus: 'completed', ...placedOn(w.dA1, w.s1.id) },
    'out-of-site, command removed': { commandId: randomUUID(), commandStatus: 'completed', ...placedOn(w.dA2, w.s2.id) },
    'older row, command removed': { commandId: randomUUID() },
    'older row, command on dA1': { commandId: cLegacy },
  };
  const ids: Record<string, string> = {};
  for (const [description, result] of Object.entries(actionRows)) {
    const [row] = await w.db.insert(incidentActions).values({
      incidentId: id, orgId: w.orgA.id, actionType: 'process_kill', description, result,
      status: 'completed', executedBy: 'brain', executedAt: new Date(),
    }).returning({ id: incidentActions.id });
    ids[description] = row.id;
  }
  const [episode] = await w.db.insert(deviceNetworkIsolations).values({
    orgId: w.orgA.id, deviceId: w.dA2, incidentId: id, incidentActionId: ids['on dA2'],
    breakGlassSecretEnc: '', requestedByKind: 'brain', reason: 'contain', expiresAt: new Date(Date.now() + 3_600_000),
    state: 'released', desiredState: 'released',
  }).returning({ id: deviceNetworkIsolations.id });
  await w.db.insert(incidentEvidence).values({
    incidentId: id, orgId: w.orgA.id, evidenceType: 'log', collectedAt: new Date(), storagePath: 's3://evidence/a.log',
  });

  const timeline = [
    { at: at(0), type: 'incident_created', actor: 'user', summary: 'Incident created', metadata: { affectedDevices: 2 } },
    {
      at: at(1), type: 'containment_failed', actor: 'brain',
      summary: `Containment: process_kill on device ${w.dA2} (failed)`,
      metadata: { actionId: ids['on dA2'], actionType: 'process_kill', actionStatus: 'failed', commandId: c2, error: AGENT_TEXT },
    },
    {
      at: at(2), type: 'containment_executed', actor: 'brain',
      summary: `Containment: process_kill on device ${w.dA1} (completed)`,
      metadata: { actionId: ids['on dA1'], actionType: 'process_kill', actionStatus: 'completed', commandId: c1 },
    },
    { at: at(3), type: 'isolation_policy_changed', actor: 'system', summary: 'isolation_policy_changed', metadata: { isolationId: episode.id, generation: 1 } },
    { at: at(4), type: 'evidence_collected', actor: 'user', summary: 'Collected log evidence', metadata: { evidenceType: 'log' } },
    { at: at(5), type: 'containment_executed', actor: 'brain', summary: `Containment on ${w.dA2} (completed)`, metadata: { actionId: randomUUID(), commandId: randomUUID() } },
    { at: at(6), type: 'containment_executed', actor: 'brain', summary: `Containment on ${w.dA2} (completed)`, metadata: { commandId: c2 } },
  ];
  await w.db.update(incidents).set({ timeline }).where(eq(incidents.id, id));
  return { id, ids, timeline, episodeId: episode.id as string, c2 };
}

const SITE_ACTIONS = ['in-site, command removed', 'in-site, never dispatched', 'older row, command on dA1', 'on dA1', 'recorded by hand'];
const ALL_ACTIONS = [
  'in-site, command removed', 'in-site, never dispatched', 'older row, command on dA1', 'older row, command removed',
  'on dA1', 'on dA2', 'out-of-site, command removed', 'recorded by hand',
];

/** Nothing about dA2, its command, its episode or its agent text. */
function expectNothingOutOfSite(w: World, m: { c2: string; episodeId: string }, value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain(w.dA2);
  expect(text).not.toContain(m.c2);
  expect(text).not.toContain(m.episodeId);
  expect(text).not.toContain('HOST2-PRIVATE');
}

/** The site reader's timeline: in-site and device-free entries whole, the others reduced to a bare line. */
function expectSiteTimeline(w: World, m: Awaited<ReturnType<typeof seedIncidentM>>, timeline: any[]) {
  expect(timeline).toHaveLength(m.timeline.length);
  expectNothingOutOfSite(w, m, timeline);
  const byAt = new Map(timeline.map((e) => [e.at, e]));
  for (const kept of [0, 2, 4]) expect(byAt.get(m.timeline[kept]!.at)).toEqual(m.timeline[kept]);
  for (const reduced of [1, 3, 5, 6]) {
    const entry = byAt.get(m.timeline[reduced]!.at);
    expect(entry.type).toBe(m.timeline[reduced]!.type);
    expect(entry.actor).toBe(m.timeline[reduced]!.actor);
    expect(entry.summary).not.toBe(m.timeline[reduced]!.summary);
    expect(Object.keys(entry.metadata ?? {})).not.toContain('actionId');
  }
}

function expectFullTimeline(m: Awaited<ReturnType<typeof seedIncidentM>>, timeline: any[]) {
  expect([...timeline].sort((a, b) => a.at.localeCompare(b.at))).toEqual(m.timeline);
}

describe('REST doors (real Postgres)', () => {
  runDb('list, feed, detail and report give each caller only what its sites allow', async () => {
    const w = await seed();
    const m = await seedIncidentM(w);

    // Site reader.
    const list = await (await call(w.rest.site, 'GET', '?limit=100')).json();
    const listRow = list.data.find((r: any) => r.id === m.id);
    expect(listRow.affectedDevices).toEqual([w.dA1]);
    expect(listRow).not.toHaveProperty('timeline');
    expectNothingOutOfSite(w, m, listRow);

    const feed = await (await call(w.rest.site, 'GET', '/feed?kind=tracked&limit=100')).json();
    expect(feed.data.find((r: any) => r.trackedIncidentId === m.id).deviceId).toBe(w.dA1);

    const detail = await (await call(w.rest.site, 'GET', `/${m.id}`)).json();
    expect(detail.incident.affectedDevices).toEqual([w.dA1]);
    expect(detail.incident).not.toHaveProperty('timeline');
    expectSiteTimeline(w, m, detail.timeline);
    expect(detail.actions.map((a: any) => a.description).sort()).toEqual(SITE_ACTIONS);
    expectNothingOutOfSite(w, m, detail);

    const report = await (await call(w.rest.site, 'GET', `/${m.id}/report`)).json();
    expectSiteTimeline(w, m, report.report.timeline);
    expect(report.report.actionSummary.total).toBe(SITE_ACTIONS.length);
    expectNothingOutOfSite(w, m, report);

    // Org-wide and partner readers: everything.
    for (const who of ['org', 'partner'] as const) {
      const all = await (await call(w.rest[who], 'GET', '?limit=100')).json();
      const row = all.data.find((r: any) => r.id === m.id);
      expect(row.affectedDevices).toEqual([w.dA2, w.dA1]);
      expect(row).not.toHaveProperty('timeline');
      const f = await (await call(w.rest[who], 'GET', '/feed?kind=tracked&limit=100')).json();
      expect(f.data.find((r: any) => r.trackedIncidentId === m.id).deviceId).toBe(w.dA2);
      const d = await (await call(w.rest[who], 'GET', `/${m.id}`)).json();
      expect(d.incident.affectedDevices).toEqual([w.dA2, w.dA1]);
      expectFullTimeline(m, d.timeline);
      expect(d.actions.map((a: any) => a.description).sort()).toEqual(ALL_ACTIONS);
      const r = await (await call(w.rest[who], 'GET', `/${m.id}/report`)).json();
      expectFullTimeline(m, r.report.timeline);
      expect(r.report.actionSummary.total).toBe(ALL_ACTIONS.length);
    }

    // Another org: nothing.
    const otherList = await (await call(w.rest.other, 'GET', '?limit=100')).json();
    expect(otherList.data.map((r: any) => r.id)).not.toContain(m.id);
    const otherFeed = await (await call(w.rest.other, 'GET', '/feed?kind=tracked&limit=100')).json();
    expect(otherFeed.data.map((r: any) => r.trackedIncidentId)).not.toContain(m.id);
    expect((await call(w.rest.other, 'GET', `/${m.id}`)).status).toBe(404);
    expect((await call(w.rest.other, 'GET', `/${m.id}/report`)).status).toBe(404);
  });

  runDb('the incident returned by contain and close is narrowed the same way', async () => {
    const w = await seed();
    for (const who of ['site', 'org', 'partner', 'other'] as const) {
      const contained = await seedIncidentM(w, `contain-${who}`);
      const res = await call(w.rest[who], 'POST', `/${contained.id}/contain`, {
        actionType: 'note', description: 'Stopped by hand', status: 'failed',
      });
      const closing = await seedIncidentM(w, `close-${who}`, 'contained');
      const closed = await call(w.rest[who], 'POST', `/${closing.id}/close`, { summary: 'Done' });
      if (who === 'other') {
        expect(res.status).toBe(404);
        expect(closed.status).toBe(404);
        continue;
      }
      expect(res.status).toBe(200);
      expect(closed.status).toBe(200);
      const containBody = await res.json();
      const closeBody = await closed.json();
      const handLine = (t: any[]) => t.filter((e) => !contained.timeline.some((s) => s.at === e.at));
      if (who === 'site') {
        expect(containBody.incident.affectedDevices).toEqual([w.dA1]);
        expectNothingOutOfSite(w, contained, containBody);
        expect(handLine(containBody.incident.timeline).map((e: any) => e.summary)).toEqual(['Stopped by hand']);
        expect(closeBody.affectedDevices).toEqual([w.dA1]);
        expectNothingOutOfSite(w, closing, closeBody);
      } else {
        expect(containBody.incident.affectedDevices).toEqual([w.dA2, w.dA1]);
        expect(JSON.stringify(containBody.incident.timeline)).toContain('HOST2-PRIVATE');
        expect(closeBody.affectedDevices).toEqual([w.dA2, w.dA1]);
        expect(JSON.stringify(closeBody.timeline)).toContain('HOST2-PRIVATE');
      }
    }
  });

  runDb('a hand-recorded action keeps none of the keys the server places actions by', async () => {
    const w = await seed();
    const m = await seedIncidentM(w, 'forged');
    // Another action's command, placed on the caller's own site: were these
    // kept, that command's outcome would land on a row the site can read.
    const res = await call(w.rest.site, 'POST', `/${m.id}/contain`, {
      actionType: 'note', description: 'by hand', status: 'pending',
      result: { commandId: m.c2, deviceId: w.dA1, siteId: w.s1.id, isolationId: m.episodeId, timedOutBy: 'server', note: 'kept' },
    });
    expect(res.status).toBe(200);
    const { action } = await res.json();
    const [stored] = await w.db.select({ result: incidentActions.result }).from(incidentActions).where(eq(incidentActions.id, action.id));
    expect(stored.result).toEqual({ note: 'kept' });
  });

  runDb('an action that names no device or command follows the incident; an older row whose command is gone is shown org-wide only', async () => {
    const w = await seed();
    const [row] = await w.db.insert(incidents).values({
      orgId: w.orgA.id, title: 'S1 only', classification: 'malware', severity: 'p2', detectedAt: new Date(), affectedDevices: [w.dA1],
    }).returning({ id: incidents.id });
    await w.db.insert(incidentActions).values([
      { incidentId: row.id, orgId: w.orgA.id, actionType: 'process_kill', description: 'older row, command removed', result: { commandId: randomUUID() }, executedAt: new Date() },
      { incidentId: row.id, orgId: w.orgA.id, actionType: 'note', description: 'recorded by hand', result: { outcome: 'ok' }, executedAt: new Date() },
    ]);
    // The incident's device list does not bound where containment ran, so an
    // older row with neither a stored device nor its command is unplaced.
    const detail = await (await call(w.rest.site, 'GET', `/${row.id}`)).json();
    expect(detail.actions.map((a: any) => a.description).sort()).toEqual(['recorded by hand']);
    const orgDetail = await (await call(w.rest.org, 'GET', `/${row.id}`)).json();
    expect(orgDetail.actions.map((a: any) => a.description).sort()).toEqual(['older row, command removed', 'recorded by hand']);
  });
});

describe('incidents whose devices no longer exist (real Postgres)', () => {
  runDb('are treated as incidents with no device on each door', async () => {
    const w = await seed();
    const ins = async (title: string, affectedDevices: string[]) => {
      const [row] = await w.db.insert(incidents).values({
        orgId: w.orgA.id, title, classification: 'malware', severity: 'p2', detectedAt: new Date(), affectedDevices,
      }).returning({ id: incidents.id });
      return row.id as string;
    };
    const gone = await ins('device removed', [w.dGone]);
    const none = await ins('no device', []);
    const site2 = await ins('site2', [w.dA2]);

    // REST: shown to the site reader as device-less incidents are, with no device id.
    for (const id of [gone, none]) {
      const res = await call(w.rest.site, 'GET', `/${id}`);
      expect(res.status).toBe(200);
      expect((await res.json()).incident.affectedDevices).toEqual([]);
    }
    expect((await call(w.rest.site, 'GET', `/${site2}`)).status).toBe(404);
    const siteList = await (await call(w.rest.site, 'GET', '?limit=100')).json();
    expect(siteList.data.map((r: any) => r.title).sort()).toEqual(['device removed', 'no device']);
    for (const who of ['org', 'partner'] as const) {
      expect((await call(w.rest[who], 'GET', `/${gone}`)).status).toBe(200);
    }
    expect((await call(w.rest.other, 'GET', `/${gone}`)).status).toBe(404);

    // Assistant: device-less incidents are not served to a site-restricted
    // session, and one whose devices are gone is device-less.
    for (const id of [gone, none]) {
      expect((await tool(w, 'site', 'get_incident_timeline', { incidentId: id })).body.error).toBeTruthy();
      expect((await tool(w, 'org', 'get_incident_timeline', { incidentId: id })).body.error).toBeUndefined();
      expect((await tool(w, 'partner', 'get_incident_timeline', { incidentId: id })).body.error).toBeUndefined();
      expect((await tool(w, 'other', 'get_incident_timeline', { incidentId: id })).body.error).toBeTruthy();
    }
    const siteTools = (await tool(w, 'site', 'list_incidents', {})).body;
    expect(siteTools.incidents.map((r: any) => r.title)).toEqual([]);
    const orgTools = (await tool(w, 'org', 'list_incidents', {})).body;
    expect(orgTools.incidents.map((r: any) => r.title).sort()).toEqual(['device removed', 'no device', 'site2']);
  });
});

describe('assistant doors (real Postgres)', () => {
  runDb('timeline and report give each caller only what its sites allow; the list carries no incident content', async () => {
    const w = await seed();
    const m = await seedIncidentM(w);

    const timeline = (await tool(w, 'site', 'get_incident_timeline', { incidentId: m.id, includeEvidenceMetadata: true })).body;
    expect(timeline.incident.affectedDevices).toEqual([w.dA1]);
    expectSiteTimeline(w, m, timeline.timeline);
    expect(timeline.actions.map((a: any) => a.description).sort()).toEqual(SITE_ACTIONS);
    expectNothingOutOfSite(w, m, timeline);

    const report = (await tool(w, 'site', 'generate_incident_report', { incidentId: m.id })).body;
    expect(report.report.affectedDevices).toEqual([w.dA1]);
    expectSiteTimeline(w, m, report.timeline);
    expect(report.actionsSummary.total).toBe(SITE_ACTIONS.length);
    expectNothingOutOfSite(w, m, report);

    for (const who of ['org', 'partner'] as const) {
      const t = (await tool(w, who, 'get_incident_timeline', { incidentId: m.id })).body;
      expect(t.incident.affectedDevices).toEqual([w.dA2, w.dA1]);
      expectFullTimeline(m, t.timeline);
      expect(t.actions).toHaveLength(ALL_ACTIONS.length);
      const r = (await tool(w, who, 'generate_incident_report', { incidentId: m.id })).body;
      expectFullTimeline(m, r.timeline);
      expect(r.actionsSummary.total).toBe(ALL_ACTIONS.length);
    }
    expect((await tool(w, 'other', 'get_incident_timeline', { incidentId: m.id })).body.error).toBeTruthy();
    expect((await tool(w, 'other', 'generate_incident_report', { incidentId: m.id })).body.error).toBeTruthy();

    for (const who of ['site', 'org', 'partner'] as const) {
      const list = (await tool(w, who, 'list_incidents', {})).body;
      const row = list.incidents.find((r: any) => r.id === m.id);
      expect(row).toBeTruthy();
      expect(row).not.toHaveProperty('affectedDevices');
      expect(row).not.toHaveProperty('timeline');
    }
    expect((await tool(w, 'other', 'list_incidents', {})).body.incidents.map((r: any) => r.id)).not.toContain(m.id);
  });
});
