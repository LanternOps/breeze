/**
 * Status changes, notes and the close of an incident on real Postgres, through
 * the real routes (authMiddleware -> permissions -> handler) with minted tokens.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/incidentWorkflow.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { incidentRoutes } from '../../routes/incidents';
import { __testOnly } from '../../jobs/incidentJobs';
import { incidents, organizationUsers } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, createDevice, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono();
app.route('/incidents', incidentRoutes);

async function post(token: string, path: string, body: Record<string, unknown>) {
  return app.request(`/incidents${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function member(orgId: string, partnerId: string, name: string, grants: string[], siteId?: string) {
  const role = await createRole({ scope: 'organization', orgId, partnerId });
  await grantRolePermissions(role.id, grants.map((action) => ({ resource: 'alerts', action })));
  const user = await createUser({ partnerId, orgId, name, email: `inc-flow-${randomUUID().slice(0, 8)}@example.test` });
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteId) {
    await (getTestDb() as any).update(organizationUsers).set({ siteIds: [siteId] }).where(eq(organizationUsers.userId, user.id));
  }
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { id: user.id, token };
}

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const s1 = await createSite({ orgId: org.id });
  const s2 = await createSite({ orgId: org.id });
  const d1 = (await createDevice({ orgId: org.id, siteId: s1.id })).id;
  const d2 = (await createDevice({ orgId: org.id, siteId: s2.id })).id;
  const partnerB = await createPartner();
  const orgB = await createOrganization({ partnerId: partnerB.id });
  const write = ['read', 'write'];
  return {
    db: getTestDb() as any, org, d1, d2,
    first: await member(org.id, partner.id, 'First Responder', write),
    second: await member(org.id, partner.id, 'Second Responder', write),
    site: await member(org.id, partner.id, 'Site Responder', write, s1.id),
    reader: await member(org.id, partner.id, 'Reader', ['read']),
    other: await member(orgB.id, partnerB.id, 'Other Org', write),
  };
}
type World = Awaited<ReturnType<typeof seed>>;

async function insertIncident(w: World, values: Record<string, unknown> = {}): Promise<string> {
  const [row] = await w.db.insert(incidents).values({
    orgId: w.org.id, title: 'Incident', classification: 'malware', severity: 'p2', detectedAt: new Date(), ...values,
  }).returning({ id: incidents.id });
  return row.id;
}
const read = async (w: World, id: string) => (await w.db.select().from(incidents).where(eq(incidents.id, id)))[0];
const types = (row: { timeline: { type: string }[] }) => row.timeline.map((entry) => entry.type);

/**
 * Starts `writers` while another connection holds the row, lets them reach it,
 * and then lets go: every one of them has started before any can finish.
 */
async function whileRowIsHeld<T>(w: World, id: string, writers: () => Promise<T>[], hold?: (tx: any) => Promise<void>): Promise<T[]> {
  let started: Promise<T>[] = [];
  await w.db.transaction(async (tx: any) => {
    await tx.execute(sql`select id from incidents where id = ${id} for update`);
    started = writers();
    const deadline = Date.now() + 10_000;
    for (;;) {
      const rows = await w.db.execute(sql`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query ilike '%incident%'`);
      if (Number((rows.rows ?? rows)[0].n) >= started.length) break;
      if (Date.now() > deadline) throw new Error('the writers did not come to wait for the row');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await hold?.(tx);
  });
  return Promise.all(started);
}

describe('incident status (real Postgres)', () => {
  runDb('goes along the allowed steps, with one timeline entry each, and is closed at the end', async () => {
    const w = await seed();
    const id = await insertIncident(w);
    for (const status of ['analyzing', 'recovering', 'contained', 'recovering']) {
      const res = await post(w.first.token, `/${id}/status`, { status });
      expect(res.status).toBe(200);
      expect((await res.json()).status).toBe(status);
    }
    const row = await read(w, id);
    expect(row.status).toBe('recovering');
    expect(row.containedAt).not.toBeNull();
    expect(types(row)).toEqual(Array(4).fill('status_changed'));
    expect(row.timeline[0].metadata).toEqual({
      previousStatus: 'detected', status: 'analyzing', userId: w.first.id, userName: 'First Responder',
    });
    expect((await post(w.first.token, `/${id}/close`, { summary: 'Rebuilt' })).status).toBe(200);
    expect((await read(w, id)).status).toBe('closed');
  });

  runDb('refuses every other step and leaves the row as it was', async () => {
    const w = await seed();
    const refused: [string, string][] = [
      ['detected', 'recovering'], ['contained', 'analyzing'], ['recovering', 'analyzing'],
      ['closed', 'analyzing'], ['closed', 'contained'], ['closed', 'recovering'], ['contained', 'closed'],
    ];
    for (const [from, to] of refused) {
      const id = await insertIncident(w, { status: from });
      expect((await post(w.first.token, `/${id}/status`, { status: to })).status, `${from} to ${to}`).toBe(400);
      expect(await read(w, id)).toMatchObject({ status: from, timeline: [] });
    }
  });

  runDb('answers a repeated status with 200 twice and one entry, also when both come at once', async () => {
    const w = await seed();
    const id = await insertIncident(w);
    for (let i = 0; i < 2; i += 1) {
      const res = await post(w.first.token, `/${id}/status`, { status: 'analyzing' });
      expect(res.status).toBe(200);
      expect((await res.json()).status).toBe('analyzing');
    }
    expect(types(await read(w, id))).toEqual(['status_changed']);

    const answers = await whileRowIsHeld(w, id, () => [w.first, w.second].map(({ token }) => post(token, `/${id}/status`, { status: 'contained' })));
    expect(answers.map((res) => res.status)).toEqual([200, 200]);
    const row = await read(w, id);
    expect(types(row)).toEqual(['status_changed', 'status_changed']);
    // Whoever came second got the first one's step, and did not write another over it.
    for (const res of answers) expect((await res.json()).timeline).toEqual(row.timeline);
  });

  runDb('keeps the first containment time', async () => {
    const w = await seed();
    const containedAt = new Date('2026-12-01T10:00:00.000Z');
    const id = await insertIncident(w, { status: 'recovering', containedAt });
    expect((await post(w.first.token, `/${id}/status`, { status: 'contained' })).status).toBe(200);
    expect((await read(w, id)).containedAt).toEqual(containedAt);
  });
});

describe('incident writers at the same time (real Postgres)', () => {
  runDb('a note and a close keep both timeline entries', async () => {
    const w = await seed();
    const id = await insertIncident(w, { status: 'contained' });
    const answers = await whileRowIsHeld(w, id, () => [
      post(w.first.token, `/${id}/notes`, { text: 'Called the customer' }),
      post(w.second.token, `/${id}/close`, { summary: 'Rebuilt' }),
    ]);
    expect(answers.map((res) => res.status)).toEqual([200, 200]);
    const row = await read(w, id);
    expect(row.status).toBe('closed');
    expect(types(row).sort()).toEqual(['incident_closed', 'note']);
  });

  runDb('of two closes the first one stands', async () => {
    const w = await seed();
    const id = await insertIncident(w, { status: 'contained' });
    const answers = await whileRowIsHeld(w, id, () => [w.first, w.second].map(({ token }, i) => post(token, `/${id}/close`, { summary: `Summary ${i}` })));
    expect(answers.map((res) => res.status).sort()).toEqual([200, 400]);
    const row = await read(w, id);
    expect(types(row)).toEqual(['incident_closed']);
    expect(row.timeline[0].summary).toBe(row.summary);
  });

  runDb('a containment, evidence and a note keep all three entries', async () => {
    const w = await seed();
    const id = await insertIncident(w);
    const answers = await whileRowIsHeld(w, id, () => [
      post(w.first.token, `/${id}/contain`, { actionType: 'block_ip', description: 'Blocked at the firewall' }),
      post(w.second.token, `/${id}/evidence`, { evidenceType: 'log', storagePath: 's3://evidence/a.log', hash: 'a'.repeat(64) }),
      post(w.second.token, `/${id}/notes`, { text: 'Called the customer' }),
    ]);
    expect(answers.map((res) => res.status)).toEqual([200, 201, 200]);
    expect(types(await read(w, id)).sort()).toEqual(['containment_executed', 'evidence_collected', 'note']);
  });

  runDb('the escalation pass keeps a note written after its scan', async () => {
    const w = await seed();
    const id = await insertIncident(w, { severity: 'p1', detectedAt: new Date('2026-01-01T00:00:00.000Z') });
    const note = { at: new Date().toISOString(), type: 'note', actor: 'user', summary: 'Called the customer' };
    await whileRowIsHeld(w, id, () => [__testOnly.runIncidentSlaMonitorPass()], async (tx) => {
      await tx.update(incidents).set({ timeline: [note] }).where(eq(incidents.id, id));
    });
    expect(types(await read(w, id))).toEqual(['note', 'incident_escalated']);
  });
});

describe('incident notes and access (real Postgres)', () => {
  runDb('a closed incident takes a note, with who wrote it', async () => {
    const w = await seed();
    const id = await insertIncident(w, { status: 'closed' });
    expect((await post(w.second.token, `/${id}/notes`, { text: ' Insurer informed ' })).status).toBe(200);
    const row = await read(w, id);
    expect(row.status).toBe('closed');
    expect(row.timeline).toEqual([expect.objectContaining({
      type: 'note', actor: 'user', summary: 'Insurer informed', metadata: { userId: w.second.id, userName: 'Second Responder' },
    })]);
  });

  runDb('a caller without access gets 404, one without the grant 403, and nothing is written', async () => {
    const w = await seed();
    const id = await insertIncident(w, { status: 'contained', affectedDevices: [w.d2] });
    const bodies: [string, Record<string, unknown>][] = [['status', { status: 'recovering' }], ['notes', { text: 'Hello' }], ['close', { summary: 'Rebuilt' }]];
    for (const [path, body] of bodies) {
      expect((await post(w.other.token, `/${id}/${path}`, body)).status, `other org, ${path}`).toBe(404);
      expect((await post(w.site.token, `/${id}/${path}`, body)).status, `other site, ${path}`).toBe(404);
      expect((await post(w.reader.token, `/${id}/${path}`, body)).status, `read only, ${path}`).toBe(403);
    }
    expect(await read(w, id)).toMatchObject({ status: 'contained', timeline: [] });
  });

  runDb('a site-limited caller gets the answer for its site, and the stored row keeps the rest', async () => {
    const w = await seed();
    const outside = { at: new Date().toISOString(), type: 'containment_failed', actor: 'system', summary: 'Failed on the other site', metadata: { actionId: randomUUID() } };
    const id = await insertIncident(w, { affectedDevices: [w.d1, w.d2], timeline: [outside] });
    for (const [path, body] of [['status', { status: 'analyzing' }], ['notes', { text: 'Seen on site' }]] as const) {
      const res = await post(w.site.token, `/${id}/${path}`, body);
      expect(res.status).toBe(200);
      const answer = await res.json();
      expect(answer.affectedDevices).toEqual([w.d1]);
      expect(JSON.stringify(answer)).not.toContain('Failed on the other site');
    }
    const row = await read(w, id);
    expect(row.affectedDevices).toEqual([w.d1, w.d2]);
    expect(row.timeline[0]).toEqual(outside);
    expect(types(row)).toEqual(['containment_failed', 'status_changed', 'note']);
  });
});
