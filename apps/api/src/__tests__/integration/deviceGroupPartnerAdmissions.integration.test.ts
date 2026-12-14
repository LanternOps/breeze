/**
 * A partner-wide reviewed group's review list and a person's decisions about
 * its members (#13824 A4a, spec §8 ruling 3), through the real route
 * (`authMiddleware` → interactive session → MFA → permissions → handler) with
 * minted tokens, against real Postgres as `breeze_app` with forced RLS.
 *
 * Tenant shape: partner P with organizations A and B, a partner-wide group of
 * P whose rule keys on `hostname` (so a person reviews it), members a1 and a2
 * (A) and b1 (B); partner Q with organization C and device c1.
 *
 *  - Only a partner operator with access to every organization
 *    (`canManagePartnerWidePolicies`) decides; a partner user limited to
 *    selected organizations and an organization user are refused.
 *  - A decision covers devices of several organizations: one audit row per
 *    organization, and each decided device's peripheral rule is re-pushed.
 *  - A device of another partner's organization answers `not_member`, as an
 *    unknown id does.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';

const { queueAdds } = vi.hoisted(() => ({ queueAdds: [] as Array<{ name: string; data: Record<string, unknown> }> }));
// Queued jobs are recorded, not sent: the peripheral re-push and the partner
// group evaluation a rule save queues.
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
      queueAdds.push({ name, data });
      return { id: opts?.jobId ?? randomUUID() };
    };
    addBulk = async (jobs: Array<{ name: string; data: Record<string, unknown> }>) => {
      for (const job of jobs) queueAdds.push({ name: job.name, data: job.data });
      return jobs.map(() => ({ id: randomUUID() }));
    };
    close = async () => undefined;
  },
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  isRedisAvailable: () => true,
  getBullMQConnection: () => ({}),
}));

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups, partnerUsers, peripheralPolicies } from '../../db/schema';
import { buildDbAccessContext, type AuthContext } from '../../middleware/auth';
import { groupRoutes } from '../../routes/groups';
import { requestLikeFromSnapshot } from '../../services/auditEvents';
import { updatePartnerDeviceGroup } from '../../services/deviceGroupSave';
import { decideGroupAdmissions } from '../../services/groupAdmissions';
import type { ReviewChangeOptions } from '../../services/deviceGroupReviewChange';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import type { FilterConditionGroup } from '../../services/filterEngine';
import { createAccessToken } from '../../services/jwt';
import { closeRedis } from '../../services/redis';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const HOST_RULE: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'kiosk-' }] };
const OS_RULE: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] };
const DEVICE_PERMS = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
  { resource: 'devices', action: 'execute' },
];

type Actor = { id: string; email: string; token: string };

function app(): Hono {
  const a = new Hono();
  a.route('/groups', groupRoutes);
  return a;
}

async function token(user: { id: string; email: string }, roleId: string, scope: { scope: 'partner' | 'organization'; partnerId: string; orgId: string | null }) {
  return createAccessToken({
    sub: user.id, email: user.email, roleId, orgId: scope.orgId, partnerId: scope.partnerId, scope: scope.scope,
    mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function device(orgId: string, siteId: string, hostname: string): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`agent-${randomUUID()}`}, ${hostname}, 'linux', '22.04', 'x86_64', '0.0.0-test', 'online')
    RETURNING id
  `);
  return row!.id;
}

async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id, name: `Org A ${randomUUID().slice(0, 6)}` });
  const orgB = await createOrganization({ partnerId: partner.id, name: `Org B ${randomUUID().slice(0, 6)}` });
  const siteA = (await createSite({ orgId: orgA.id }))!;
  const siteB = (await createSite({ orgId: orgB.id }))!;
  const otherPartner = await createPartner();
  const orgC = await createOrganization({ partnerId: otherPartner.id });
  const siteC = (await createSite({ orgId: orgC.id }))!;

  const d = {
    a1: await device(orgA.id, siteA.id, 'kiosk-a1'),
    a2: await device(orgA.id, siteA.id, 'kiosk-a2'),
    b1: await device(orgB.id, siteB.id, 'kiosk-b1'),
    c1: await device(orgC.id, siteC.id, 'kiosk-c1'),
  };

  const [g] = await getTestDb().execute<{ id: string; filter_revision: number }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, filter_conditions, filter_fields_used)
    VALUES (NULL, ${partner.id}::uuid, ${`kiosks-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(HOST_RULE)}::jsonb, '{hostname}'::text[])
    RETURNING id, filter_revision
  `);
  const groupId = g!.id;
  for (const [deviceId, orgId] of [[d.a1, orgA.id], [d.a2, orgA.id], [d.b1, orgB.id]] as const) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, 'dynamic_rule')
    `);
  }

  const partnerRole = await createRole({ scope: 'partner', partnerId: partner.id, name: `Partner devices ${randomUUID().slice(0, 6)}` });
  await grantRolePermissions(partnerRole.id, DEVICE_PERMS);
  const orgRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id, name: `Org devices ${randomUUID().slice(0, 6)}` });
  await grantRolePermissions(orgRole.id, DEVICE_PERMS);

  const tag = randomUUID().slice(0, 8);
  const fullUser = await createUser({ partnerId: partner.id, email: `pga-full-${tag}@example.test`, name: 'Partner operator' });
  await assignUserToPartner(fullUser.id, partner.id, partnerRole.id, 'all');
  const selectedUser = await createUser({ partnerId: partner.id, email: `pga-selected-${tag}@example.test`, name: 'Selected tech' });
  await assignUserToPartner(selectedUser.id, partner.id, partnerRole.id, 'selected');
  await getTestDb().update(partnerUsers).set({ orgIds: [orgA.id] }).where(eq(partnerUsers.userId, selectedUser.id));
  const orgUser = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `pga-org-${tag}@example.test`, name: 'Org admin' });
  await assignUserToOrganization(orgUser.id, orgA.id, orgRole.id);

  const asPartner = { scope: 'partner' as const, partnerId: partner.id, orgId: null };
  const actors: Record<'full' | 'selected' | 'org', Actor> = {
    full: { id: fullUser.id, email: fullUser.email, token: await token(fullUser, partnerRole.id, asPartner) },
    selected: { id: selectedUser.id, email: selectedUser.email, token: await token(selectedUser, partnerRole.id, asPartner) },
    org: { id: orgUser.id, email: orgUser.email, token: await token(orgUser, orgRole.id, { scope: 'organization', partnerId: partner.id, orgId: orgA.id }) },
  };

  return {
    partnerId: partner.id,
    orgA: orgA.id, orgB: orgB.id, orgC: orgC.id,
    orgAName: orgA.name, orgBName: orgB.name,
    d, groupId, revision: g!.filter_revision, actors,
  };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

let f: Fixture;
beforeEach(async () => {
  __setReviewedGroupsExecuteForTest(true);
  queueAdds.length = 0;
  f = await seed();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));
afterAll(() => closeRedis());

function call(actor: Actor, method: 'GET' | 'POST', path: string, body?: unknown) {
  return app().request(path, {
    method,
    headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const decide = (actor: Actor, action: string, deviceIds: string[], groupRevision = f.revision) =>
  call(actor, 'POST', `/groups/${f.groupId}/admissions`, { action, deviceIds, groupRevision });

async function admissionRows() {
  return Array.from(await getTestDb().execute<{ device_id: string; org_id: string; state: string; decided_by: string | null }>(sql`
    SELECT device_id, org_id, state::text AS state, decided_by FROM device_group_admissions WHERE group_id = ${f.groupId}::uuid ORDER BY device_id
  `));
}
async function auditRows() {
  return Array.from(await getTestDb().execute<{ action: string; org_id: string; actor_id: string; details: Record<string, unknown> }>(sql`
    SELECT action, org_id, actor_id, details FROM audit_logs
     WHERE resource_id = ${f.groupId}::uuid AND action LIKE 'device_group.admission.%' ORDER BY org_id
  `));
}
const pushedDevices = () => queueAdds.filter((a) => a.name === 'policy-reconciliation').map((a) => a.data.deviceId as string).sort();

describe('POST /groups/:id/admissions on a partner-wide group', () => {
  it('a partner operator with canManagePartnerWidePolicies admits devices in two orgs; one audit row per org', async () => {
    const res = await decide(f.actors.full, 'admit', [f.d.a1, f.d.b1]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      groupRevision: f.revision,
      results: [{ deviceId: f.d.a1, outcome: 'ok' }, { deviceId: f.d.b1, outcome: 'ok' }],
    });
    const written = await admissionRows();
    expect(written.map((r) => [r.device_id, r.org_id, r.state, r.decided_by]).sort()).toEqual([
      [f.d.a1, f.orgA, 'admitted', f.actors.full.id],
      [f.d.b1, f.orgB, 'admitted', f.actors.full.id],
    ].sort());
    const audit = await auditRows();
    expect(audit).toHaveLength(2);
    const byOrg = new Map(audit.map((row) => [row.org_id, row]));
    for (const [orgId, deviceId] of [[f.orgA, f.d.a1], [f.orgB, f.d.b1]] as const) {
      expect(byOrg.get(orgId)).toMatchObject({ action: 'device_group.admission.admitted', actor_id: f.actors.full.id });
      expect(byOrg.get(orgId)!.details).toMatchObject({ count: 1, deviceIds: [deviceId], groupRevision: f.revision });
    }
  });

  it('a partner user with selected-org access gets 403; nothing written', async () => {
    const res = await decide(f.actors.selected, 'admit', [f.d.a1]);
    expect(res.status).toBe(403);
    // The partner-wide write refusal (`PARTNER_WIDE_WRITE_DENIED_MESSAGE`).
    expect(await res.json()).toEqual({ error: expect.stringContaining('full partner org access') });
    expect(await admissionRows()).toEqual([]);
    expect(await auditRows()).toEqual([]);
  });

  it('an org user gets 403 on a partner group; nothing written', async () => {
    const res = await decide(f.actors.org, 'admit', [f.d.a1]);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.stringContaining('reviewed by the partner') });
    expect(await admissionRows()).toEqual([]);
  });

  it('a device of another partner\'s org is not_member, as an unknown id is', async () => {
    const unknown = randomUUID();
    const res = await decide(f.actors.full, 'admit', [f.d.c1, unknown, f.d.a2]);
    expect(res.status).toBe(200);
    expect((await res.json()).results).toEqual([
      { deviceId: f.d.c1, outcome: 'not_member' },
      { deviceId: unknown, outcome: 'not_member' },
      { deviceId: f.d.a2, outcome: 'ok' },
    ]);
    expect((await admissionRows()).map((r) => r.device_id)).toEqual([f.d.a2]);
    // The same answer for every action: nothing tells the caller the device exists.
    for (const action of ['remove', 'keep', 'undismiss', 'dismiss']) {
      const other = await decide(f.actors.full, action, [f.d.c1, unknown]);
      expect((await other.json()).results, action).toEqual([
        { deviceId: f.d.c1, outcome: 'not_member' },
        { deviceId: unknown, outcome: 'not_member' },
      ]);
    }
  });

  it('remove, dismiss, undismiss and keep work across the partner\'s orgs', async () => {
    expect((await decide(f.actors.full, 'admit', [f.d.a1, f.d.b1])).status).toBe(200);
    expect((await (await decide(f.actors.full, 'keep', [f.d.b1])).json()).results).toEqual([{ deviceId: f.d.b1, outcome: 'ok' }]);
    expect((await (await decide(f.actors.full, 'remove', [f.d.a1, f.d.a2])).json()).results).toEqual([
      { deviceId: f.d.a1, outcome: 'ok' }, { deviceId: f.d.a2, outcome: 'not_admitted' },
    ]);
    expect((await (await decide(f.actors.full, 'dismiss', [f.d.a2])).json()).results).toEqual([{ deviceId: f.d.a2, outcome: 'ok' }]);
    expect((await admissionRows()).map((r) => [r.device_id, r.state]).sort()).toEqual([[f.d.a2, 'dismissed'], [f.d.b1, 'admitted']].sort());
    expect((await (await decide(f.actors.full, 'undismiss', [f.d.a2])).json()).results).toEqual([{ deviceId: f.d.a2, outcome: 'ok' }]);
    expect((await admissionRows()).map((r) => r.device_id)).toEqual([f.d.b1]);
  });

  it('admitting re-pushes the peripheral rule of each decided device, in each device\'s organization', async () => {
    await getTestDb().insert(peripheralPolicies).values({
      partnerId: f.partnerId, name: `pga-allow-${randomUUID().slice(0, 6)}`, deviceClass: 'storage', action: 'allow',
      targetType: 'group', targetIds: { groupIds: [f.groupId] }, exceptions: [], priority: 100,
    });
    expect((await decide(f.actors.full, 'admit', [f.d.a1, f.d.b1])).status).toBe(200);
    await vi.waitFor(() => expect(pushedDevices()).toEqual([f.d.a1, f.d.b1].sort()));
    queueAdds.length = 0;
    expect((await decide(f.actors.full, 'remove', [f.d.b1])).status).toBe(200);
    await vi.waitFor(() => expect(pushedDevices()).toEqual([f.d.b1]));
    queueAdds.length = 0;
    expect((await decide(f.actors.full, 'dismiss', [f.d.a2, f.d.b1])).status).toBe(200);
    await vi.waitFor(() => expect(pushedDevices()).toEqual([f.d.a2, f.d.b1].sort()));
  });

  it('in system scope, where every partner\'s devices are visible, a device of another partner\'s org is still not_member', async () => {
    const result = await withSystemDbAccessContext(() => decideGroupAdmissions(
      { id: f.groupId, orgId: null, partnerId: f.partnerId, siteId: null, name: 'kiosks', type: 'dynamic', filterConditions: HOST_RULE },
      { action: 'admit', deviceIds: [f.d.c1, f.d.b1], groupRevision: f.revision },
      { userId: f.actors.full.id, request: requestLikeFromSnapshot({}) },
    ));
    expect(result).toMatchObject({ ok: true, results: [{ deviceId: f.d.c1, outcome: 'not_member' }, { deviceId: f.d.b1, outcome: 'ok' }] });
    expect((await admissionRows()).map((r) => r.device_id)).toEqual([f.d.b1]);
  });

  it('between a confirmed exit and its finalize an admission answers the not-reviewed refusal', async () => {
    // The person saves a rule with no device-reported field and confirms the exit.
    const [row] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, f.groupId)));
    const auth = {
      scope: 'partner', partnerId: f.partnerId, partnerOrgAccess: 'all', orgId: null, accessibleOrgIds: [f.orgA, f.orgB],
      user: { id: f.actors.full.id, email: f.actors.full.email, name: 'P', isPlatformAdmin: false },
    } as unknown as AuthContext;
    const ctx = buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: [f.orgA, f.orgB], partnerId: f.partnerId, userId: f.actors.full.id });
    const person = (confirm: ReviewChangeOptions['confirm'] = []): ReviewChangeOptions => ({
      confirm, interactive: true,
      actor: { userId: f.actors.full.id, email: f.actors.full.email, request: requestLikeFromSnapshot({}) },
    });
    const save = (review: ReviewChangeOptions) => withDbAccessContext(ctx, () => updatePartnerDeviceGroup(auth, row!, { filterConditions: OS_RULE }, {}, undefined, review));
    const first = await save(person());
    expect(first).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    const changes = (first as unknown as { refusal: { body: { changes: NonNullable<ReviewChangeOptions['confirm']> } } }).refusal.body.changes;
    expect((await save(person(changes))).ok).toBe(true);

    // Until the evaluation narrows the stored fields, the group takes no admission.
    const [after] = await getTestDb().execute<{ filter_revision: number; fields: string[] }>(sql`
      SELECT filter_revision, filter_fields_used AS fields FROM device_groups WHERE id = ${f.groupId}::uuid
    `);
    expect(after!.fields).toContain('hostname');
    const res = await decide(f.actors.full, 'admit', [f.d.a1], after!.filter_revision);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'GROUP_NOT_REVIEWED' });
    expect(await admissionRows()).toEqual([]);
  });
});

describe('GET /groups/:id/admissions on a partner-wide group', () => {
  it('a pinned member is matched against the rule in its own organization; an admitted device the group no longer holds is proposed for removal', async () => {
    const [siteA] = await getTestDb().execute<{ id: string }>(sql`SELECT id FROM sites WHERE org_id = ${f.orgA}::uuid LIMIT 1`);
    const [siteB] = await getTestDb().execute<{ id: string }>(sql`SELECT id FROM sites WHERE org_id = ${f.orgB}::uuid LIMIT 1`);
    const pinnedNoMatch = await device(f.orgA, siteA!.id, 'office-a3');
    const pinnedMatch = await device(f.orgB, siteB!.id, 'kiosk-b2');
    const gone = await device(f.orgB, siteB!.id, 'office-b3');
    for (const [deviceId, orgId] of [[pinnedNoMatch, f.orgA], [pinnedMatch, f.orgB]] as const) {
      await getTestDb().execute(sql`
        INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
        VALUES (${deviceId}::uuid, ${f.groupId}::uuid, ${orgId}::uuid, 'manual', true)
      `);
    }
    await getTestDb().execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${f.groupId}::uuid, ${gone}::uuid, ${f.orgB}::uuid, 'admitted', ${f.revision})
    `);
    const res = await call(f.actors.full, 'GET', `/groups/${f.groupId}/admissions`);
    expect(res.status).toBe(200);
    const page = await res.json() as { data: Array<{ id: string; admission: { state: string; ruleMatches: boolean } }>; counts: Record<string, number> };
    const stateOf = (id: string) => page.data.find((row) => row.id === id)?.admission;
    expect(stateOf(pinnedNoMatch)).toEqual(expect.objectContaining({ state: 'pinned_unmatched', ruleMatches: false }));
    expect(stateOf(pinnedMatch)).toEqual(expect.objectContaining({ state: 'proposed', ruleMatches: true }));
    expect(stateOf(gone)).toEqual(expect.objectContaining({ state: 'removal_proposed', ruleMatches: false }));
    expect(page.counts).toEqual({ admitted: 0, proposed: 4, removalProposed: 1, dismissed: 0, pinnedUnmatched: 1 });
  });

  it('GET lists devices across the partner\'s orgs with an organization column', async () => {
    expect((await decide(f.actors.full, 'admit', [f.d.b1])).status).toBe(200);
    const res = await call(f.actors.full, 'GET', `/groups/${f.groupId}/admissions`);
    expect(res.status).toBe(200);
    const page = await res.json() as { data: Array<{ id: string; orgId: string; orgName: string; admission: { state: string } }>; counts: Record<string, number>; groupRevision: number };
    expect(page.groupRevision).toBe(f.revision);
    expect(page.counts).toEqual({ admitted: 1, proposed: 2, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0 });
    const byId = new Map(page.data.map((row) => [row.id, row]));
    expect(byId.get(f.d.a1)).toMatchObject({ orgId: f.orgA, orgName: f.orgAName, admission: { state: 'proposed' } });
    expect(byId.get(f.d.a2)).toMatchObject({ orgId: f.orgA, orgName: f.orgAName, admission: { state: 'proposed' } });
    expect(byId.get(f.d.b1)).toMatchObject({ orgId: f.orgB, orgName: f.orgBName, admission: { state: 'admitted' } });
    expect(byId.has(f.d.c1)).toBe(false);
  });

  it('a partner user with selected-org access reads the devices of its organizations only', async () => {
    const res = await call(f.actors.selected, 'GET', `/groups/${f.groupId}/admissions`);
    expect(res.status).toBe(200);
    const page = await res.json() as { data: Array<{ id: string }>; counts: Record<string, number> };
    expect(page.data.map((row) => row.id).sort()).toEqual([f.d.a1, f.d.a2].sort());
    expect(page.counts.proposed).toBe(2);
  });

  it('an org user gets 403 on a partner group\'s review list', async () => {
    const res = await call(f.actors.org, 'GET', `/groups/${f.groupId}/admissions`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.stringContaining('reviewed by the partner') });
  });
});
