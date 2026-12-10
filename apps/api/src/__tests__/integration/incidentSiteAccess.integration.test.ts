/**
 * Incident visibility and create checks on real Postgres, through the real
 * routes (authMiddleware -> permissions -> handler) with minted tokens, for
 * four kinds of caller:
 *
 *   - site: an org-A member restricted to site S1
 *   - org: an unrestricted org-A member
 *   - partner: a partner member with access to all orgs
 *   - other: a member of org B (another partner)
 *
 * Fixture: partner P with orgs A and A2, partner PB with org B; sites S1, S2
 * in A; devices dA1@S1, dA2@S2, dB in B.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/incidentSiteAccess.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { incidentRoutes } from '../../routes/incidents';
import { deviceCommands, incidentActions, incidentEvidence, incidents, organizationUsers } from '../../db/schema';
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
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const RESPONDER = [
  { resource: 'alerts', action: 'read' },
  { resource: 'alerts', action: 'write' },
  { resource: 'devices', action: 'read' },
  { resource: 'tickets', action: 'read' },
];

type Actor = { token: string; orgQuery: string };

async function mint(
  user: { id: string; email: string },
  roleId: string,
  scope: { partnerId: string; orgId: string | null; scope: 'partner' | 'organization' },
): Promise<string> {
  return createAccessToken({
    sub: user.id, email: user.email, roleId, orgId: scope.orgId, partnerId: scope.partnerId,
    scope: scope.scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

const app = new Hono();
app.route('/incidents', incidentRoutes);

/** `path` '' is the collection; a partner caller names the org in the query and the create body. */
function call(actor: Actor, method: string, path: string, body?: Record<string, unknown>) {
  const sep = path.includes('?') ? '&' : '?';
  const orgId = actor.orgQuery ? actor.orgQuery.slice('orgId='.length) : undefined;
  const payload = body && orgId && method === 'POST' && path === '' ? { orgId, ...body } : body;
  return app.request(`/incidents${path}${actor.orgQuery ? `${sep}${actor.orgQuery}` : ''}`, {
    method,
    headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

async function seed() {
  const u = randomUUID().slice(0, 8);
  const db = getTestDb() as any;
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgA2 = await createOrganization({ partnerId: partner.id });
  const partnerB = await createPartner();
  const orgB = await createOrganization({ partnerId: partnerB.id });
  const s1 = await createSite({ orgId: orgA.id });
  const s2 = await createSite({ orgId: orgA.id });
  const sB = await createSite({ orgId: orgB.id });
  const dA1 = (await createDevice({ orgId: orgA.id, siteId: s1.id })).id;
  const dA2 = (await createDevice({ orgId: orgA.id, siteId: s2.id })).id;
  const dB = (await createDevice({ orgId: orgB.id, siteId: sB.id })).id;

  const orgRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id });
  await grantRolePermissions(orgRole.id, RESPONDER);
  const siteUser = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `inc-site-${u}@example.test` });
  await assignUserToOrganization(siteUser.id, orgA.id, orgRole.id);
  await db.update(organizationUsers).set({ siteIds: [s1.id] }).where(eq(organizationUsers.userId, siteUser.id));
  const orgUser = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `inc-org-${u}@example.test` });
  await assignUserToOrganization(orgUser.id, orgA.id, orgRole.id);

  const pRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(pRole.id, RESPONDER);
  const partnerStaff = await createUser({ partnerId: partner.id, email: `inc-p-${u}@example.test` });
  await assignUserToPartner(partnerStaff.id, partner.id, pRole.id, 'all');

  const bRole = await createRole({ scope: 'organization', orgId: orgB.id, partnerId: partnerB.id });
  await grantRolePermissions(bRole.id, RESPONDER);
  const otherUser = await createUser({ partnerId: partnerB.id, orgId: orgB.id, email: `inc-b-${u}@example.test` });
  await assignUserToOrganization(otherUser.id, orgB.id, bRole.id);

  return {
    db, partner, orgA, orgA2, orgB, partnerB, dA1, dA2, dB, orgRole, pRole, bRole,
    users: { siteUser, orgUser, partnerStaff, otherUser },
    actors: {
      site: { token: await mint(siteUser, orgRole.id, { partnerId: partner.id, orgId: orgA.id, scope: 'organization' }), orgQuery: '' },
      org: { token: await mint(orgUser, orgRole.id, { partnerId: partner.id, orgId: orgA.id, scope: 'organization' }), orgQuery: '' },
      partner: { token: await mint(partnerStaff, pRole.id, { partnerId: partner.id, orgId: null, scope: 'partner' }), orgQuery: `orgId=${orgA.id}` },
      other: { token: await mint(otherUser, bRole.id, { partnerId: partnerB.id, orgId: orgB.id, scope: 'organization' }), orgQuery: '' },
    } satisfies Record<string, Actor>,
  };
}

type World = Awaited<ReturnType<typeof seed>>;

async function insertIncident(w: World, values: Record<string, unknown>) {
  const [row] = await w.db.insert(incidents).values({
    orgId: w.orgA.id,
    title: 'Incident',
    classification: 'malware',
    severity: 'p2',
    detectedAt: new Date(),
    ...values,
  }).returning({ id: incidents.id });
  return row.id as string;
}

async function listTitles(w: World, actor: Actor): Promise<string[]> {
  const res = await call(actor, 'GET', '?limit=100');
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.pagination.total).toBe(body.data.length);
  return (body.data as { title: string }[]).map((r) => r.title).sort();
}

describe('incident visibility by site (real Postgres)', () => {
  runDb('each kind of caller sees the incidents its access allows', async () => {
    const w = await seed();
    await insertIncident(w, { title: 'site1', affectedDevices: [w.dA1] });
    await insertIncident(w, { title: 'site2', affectedDevices: [w.dA2] });
    await insertIncident(w, { title: 'both', affectedDevices: [w.dA1, w.dA2] });
    await insertIncident(w, { title: 'none', affectedDevices: [] });
    await insertIncident(w, { title: 'upper', affectedDevices: [w.dA1.toUpperCase()] });
    await insertIncident(w, { title: 'foreignDev', affectedDevices: [w.dB] });
    await insertIncident(w, { title: 'orgB', orgId: w.orgB.id, affectedDevices: [w.dB] });

    const allA = ['both', 'foreignDev', 'none', 'site1', 'site2', 'upper'];
    // foreignDev names no device of org A, so it reads as an incident with no device.
    expect(await listTitles(w, w.actors.site)).toEqual(['both', 'foreignDev', 'none', 'site1', 'upper']);
    expect(await listTitles(w, w.actors.org)).toEqual(allA);
    expect(await listTitles(w, w.actors.partner)).toEqual(allA);
    expect(await listTitles(w, w.actors.other)).toEqual(['orgB']);
  });

  runDb('incidents that name no device stay visible to a site-restricted member of the org', async () => {
    const w = await seed();
    // The shapes the device-less producers write.
    const auditChain = await insertIncident(w, {
      title: 'Audit log chain divergence', classification: 'audit_integrity', severity: 'p1', affectedDevices: [],
    });
    const callerVerification = await insertIncident(w, {
      title: 'Caller denied an identity-change request', classification: 'social_engineering', severity: 'p3',
      affectedDevices: [], affectedUsers: [w.users.orgUser.id],
    });
    for (const id of [auditChain, callerVerification]) {
      for (const actor of [w.actors.site, w.actors.org, w.actors.partner]) {
        expect((await call(actor, 'GET', `/${id}`)).status).toBe(200);
      }
      expect((await call(w.actors.other, 'GET', `/${id}`)).status).toBe(404);
    }

    // A finding promoted with no linked device, then a manual create with no
    // device: the site-restricted creator reads each straight back.
    const promoted = await call(w.actors.site, 'POST', '', {
      title: 'Huntress: Bad login', classification: 'unauthorized_access', severity: 'p2',
      affectedDevices: [], sourceType: 'huntress_incident', sourceRef: `hunt-${randomUUID()}`,
    });
    expect(promoted.status).toBe(201);
    const manual = await call(w.actors.site, 'POST', '', { title: 'Phone call', classification: 'phishing', severity: 'p3' });
    expect(manual.status).toBe(201);
    for (const created of [promoted, manual]) {
      const { id } = await created.json();
      expect((await call(w.actors.site, 'GET', `/${id}`)).status).toBe(200);
      expect((await call(w.actors.site, 'GET', '?limit=100')).status).toBe(200);
    }
    expect(await listTitles(w, w.actors.site)).toEqual([
      'Audit log chain divergence', 'Caller denied an identity-change request', 'Huntress: Bad login', 'Phone call',
    ]);
  });

  runDb('an incident whose devices are all outside the caller sites stays hidden', async () => {
    const w = await seed();
    const id = await insertIncident(w, { title: 'site2', affectedDevices: [w.dA2] });
    expect((await call(w.actors.site, 'GET', `/${id}`)).status).toBe(404);
    expect((await call(w.actors.org, 'GET', `/${id}`)).status).toBe(200);
  });
});

describe('device ids are compared in one form (real Postgres)', () => {
  runDb('an uppercase device id given on create is stored lowercase and the incident is visible to its site', async () => {
    const w = await seed();
    const res = await call(w.actors.site, 'POST', '', {
      title: 'Upper', classification: 'malware', severity: 'p2', affectedDevices: [w.dA1.toUpperCase()],
    });
    expect(res.status).toBe(201);
    const { id } = await res.json();
    const [row] = await w.db.select({ affectedDevices: incidents.affectedDevices }).from(incidents).where(eq(incidents.id, id));
    expect(row.affectedDevices).toEqual([w.dA1]);
    expect((await call(w.actors.site, 'GET', `/${id}`)).status).toBe(200);
  });

  runDb('a row already stored with an uppercase id is matched by the site predicate', async () => {
    const w = await seed();
    const id = await insertIncident(w, { title: 'legacy', affectedDevices: [w.dA1.toUpperCase()] });
    expect((await call(w.actors.site, 'GET', `/${id}`)).status).toBe(200);
    const detail = await (await call(w.actors.site, 'GET', `/${id}`)).json();
    expect(detail.incident.affectedDevices).toEqual([w.dA1.toUpperCase()]);
  });
});

describe('the single-incident read is filtered to the caller sites (real Postgres)', () => {
  runDb('a site-restricted caller sees only in-site device ids and actions; others see all', async () => {
    const w = await seed();
    const id = await insertIncident(w, { title: 'both', affectedDevices: [w.dA1, w.dA2] });
    const [cmd1] = await w.db.insert(deviceCommands).values({ deviceId: w.dA1, type: 'execute_containment' }).returning({ id: deviceCommands.id });
    const [cmd2] = await w.db.insert(deviceCommands).values({ deviceId: w.dA2, type: 'execute_containment' }).returning({ id: deviceCommands.id });
    const action = (description: string, result: Record<string, unknown> | null) => ({
      incidentId: id, orgId: w.orgA.id, actionType: 'network_isolation', description, result, executedAt: new Date(),
    });
    await w.db.insert(incidentActions).values([
      action('on dA1', { commandId: cmd1.id }),
      action('on dA2', { commandId: cmd2.id }),
      action('recorded by hand', null),
      action('command no longer found', { commandId: randomUUID() }),
    ]);
    await w.db.insert(incidentEvidence).values({
      incidentId: id, orgId: w.orgA.id, evidenceType: 'log', collectedAt: new Date(), storagePath: 's3://evidence/a.log',
    });

    const siteView = await (await call(w.actors.site, 'GET', `/${id}`)).json();
    expect(siteView.incident.affectedDevices).toEqual([w.dA1]);
    expect(siteView.actions.map((a: { description: string }) => a.description).sort()).toEqual(['on dA1', 'recorded by hand']);
    expect(siteView.evidence).toHaveLength(1);

    for (const actor of [w.actors.org, w.actors.partner]) {
      const full = await (await call(actor, 'GET', `/${id}`)).json();
      expect(full.incident.affectedDevices).toEqual([w.dA1, w.dA2]);
      expect(full.actions).toHaveLength(4);
      expect(full.evidence).toHaveLength(1);
    }
    expect((await call(w.actors.other, 'GET', `/${id}`)).status).toBe(404);

    const report = await (await call(w.actors.site, 'GET', `/${id}/report`)).json();
    expect(JSON.stringify(report)).not.toContain(w.dA2);
    expect(JSON.stringify(report)).not.toContain('on dA2');
  });
});

describe('who may be assigned an incident (real Postgres)', () => {
  runDb('assignment follows the ticket assignment rule for every kind of caller', async () => {
    const w = await seed();
    const u = randomUUID().slice(0, 8);
    // Partner staff homed in another org of the same partner, with all-org access.
    const homedStaff = await createUser({ partnerId: w.partner.id, orgId: w.orgA2.id, email: `inc-homed-${u}@example.test` });
    await assignUserToPartner(homedStaff.id, w.partner.id, w.pRole.id, 'all');
    // A user of the partner's other org only.
    const a2Role = await createRole({ scope: 'organization', orgId: w.orgA2.id, partnerId: w.partner.id });
    await grantRolePermissions(a2Role.id, RESPONDER);
    const a2User = await createUser({ partnerId: w.partner.id, orgId: w.orgA2.id, email: `inc-a2-${u}@example.test` });
    await assignUserToOrganization(a2User.id, w.orgA2.id, a2Role.id);
    // A disabled org-A user.
    const disabled = await createUser({ partnerId: w.partner.id, orgId: w.orgA.id, status: 'disabled', email: `inc-off-${u}@example.test` });
    await assignUserToOrganization(disabled.id, w.orgA.id, w.orgRole.id);

    const cases: [string, string, number][] = [
      ['partner staff', w.users.partnerStaff.id, 201],
      ['org-A user', w.users.orgUser.id, 201],
      ['partner staff homed in A2', homedStaff.id, 201],
      ['user of org A2 only', a2User.id, 400],
      ['user of another partner', w.users.otherUser.id, 400],
      ['disabled org-A user', disabled.id, 400],
      ['nonexistent user', randomUUID(), 400],
    ];
    for (const actor of [w.actors.site, w.actors.org, w.actors.partner]) {
      for (const [label, assignedTo, status] of cases) {
        const res = await call(actor, 'POST', '', { title: `Assign ${label}`, classification: 'malware', severity: 'p3', assignedTo });
        expect(res.status, label).toBe(status);
      }
    }
    // The other org's member cannot create in org A at all.
    const otherRes = await call({ ...w.actors.other, orgQuery: `orgId=${w.orgA.id}` }, 'POST', '', {
      orgId: w.orgA.id, title: 'x', classification: 'malware', severity: 'p3', assignedTo: w.users.orgUser.id,
    });
    expect([400, 403]).toContain(otherRes.status);
  });
});
