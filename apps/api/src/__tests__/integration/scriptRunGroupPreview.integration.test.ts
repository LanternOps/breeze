/**
 * `POST /scripts/group-target/preview` and the number a person confirms with
 * `POST /scripts/:id/execute`, against real PostgreSQL (breeze_app, forced
 * RLS) and the real auth middleware.
 *
 * Partner P has customer organizations A (two sites) and B. Proves:
 *  - the preview counts the devices the run would take, from the same
 *    resolution: a static, a dynamic, a reviewed, a refused and a partner-wide
 *    group, devices in several groups counted once, per group and per
 *    organization, with what is left out and why;
 *  - the preview and the run take the same people: permission, MFA, tenant,
 *    partner-wide groups and sites;
 *  - a run that carries the confirmed number and the preview's digest runs
 *    exactly those devices, and is answered 409 GROUP_TARGET_CHANGED with the
 *    present preview, with nothing queued, when the devices are others;
 *  - the group run is recorded, admitted or refused.
 */
import './setup';

import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT_RUN_MAX_GROUPS, type ScriptRunGroupPreview } from '@breeze/shared';

import { deviceCommands, devices, organizationUsers, scriptExecutions, scripts } from '../../db/schema';
import { scriptRoutes } from '../../routes/scripts';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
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
  setupTestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

/** How often the judge read groups from the database. */
const judge = vi.hoisted(() => ({ reads: 0 }));
vi.mock('../../services/executionTargetGating', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/executionTargetGating')>();
  const judgeExecutionTargetGroups: typeof actual.judgeExecutionTargetGroups = (groupIds, options) =>
    actual.judgeExecutionTargetGroups(groupIds, { ...options, onRead: () => { judge.reads += 1; options.onRead?.(); } });
  return { ...actual, judgeExecutionTargetGroups };
});

function buildApp(): Hono {
  const app = new Hono();
  app.route('/api/v1/scripts', scriptRoutes);
  return app;
}

const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const rule = (field: string, operator: string, value: unknown) => ({ field, operator, value });

type Owner = { orgId: string; siteId?: string } | { partnerId: string };
type Member = { deviceId: string; orgId: string; addedBy?: 'manual' | 'dynamic_rule' };

async function addMember(groupId: string, member: Member): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${member.deviceId}::uuid, ${groupId}::uuid, ${member.orgId}::uuid, ${member.addedBy ?? 'manual'})
  `);
}

async function removeMember(groupId: string, deviceId: string): Promise<void> {
  await getTestDb().execute(sql`
    DELETE FROM device_group_memberships WHERE group_id = ${groupId}::uuid AND device_id = ${deviceId}::uuid
  `);
}

async function group(owner: Owner, input: { filter?: unknown; fields?: string[]; members?: Member[] } = {}): Promise<string> {
  const orgId = 'orgId' in owner ? owner.orgId : null;
  const partnerId = 'partnerId' in owner ? owner.partnerId : null;
  const siteId = 'orgId' in owner ? owner.siteId ?? null : null;
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, site_id, filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (${orgId}::uuid, ${partnerId}::uuid, ${`group-${randomUUID().slice(0, 8)}`}, ${input.filter ? 'dynamic' : 'static'}, ${siteId}::uuid,
      ${input.filter ? JSON.stringify(input.filter) : null}::jsonb, ${`{${(input.fields ?? []).join(',')}}`}::text[], 1, 1)
    RETURNING id
  `);
  for (const member of input.members ?? []) await addMember(row!.id, member);
  return row!.id;
}

async function admit(groupId: string, deviceId: string, orgId: string): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', 1)
  `);
}

type Person = { userId: string; email: string; roleId: string; partnerId: string; orgId: string | null };

const tokenFor = (person: Person, mfa = true) => createAccessToken({
  sub: person.userId, email: person.email, roleId: person.roleId, orgId: person.orgId, partnerId: person.partnerId,
  scope: person.orgId ? 'organization' : 'partner', mfa, aep: 1, mep: 1, sid: randomUUID(),
});

const EXECUTE = [{ resource: 'scripts', action: 'execute' }];

async function seed() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const partnerId = env.partner.id;
  const orgA = env.organization.id;
  const orgB = (await createOrganization({ partnerId })).id;
  const siteA1 = env.site.id;
  const siteA2 = (await createSite({ orgId: orgA }))!.id;
  const siteB = (await createSite({ orgId: orgB }))!.id;
  const device = async (orgId: string, siteId: string, hostname: string) => (await createDevice({ orgId, siteId, hostname })).id;
  const a1 = await device(orgA, siteA1, 'pos-1');
  const a2 = await device(orgA, siteA2, 'pos-2');
  const a3 = await device(orgA, siteA1, 'pos-3');
  const b1 = await device(orgB, siteB, 'pos-4');
  const inA = (...ids: string[]) => ids.map((deviceId) => ({ deviceId, orgId: orgA }));

  const staticGroup = await group({ orgId: orgA }, { members: inA(a1, a2) });
  const dynamicGroup = await group({ orgId: orgB }, {
    filter: all(rule('osType', 'equals', 'windows')), fields: ['osType'], members: [{ deviceId: b1, orgId: orgB, addedBy: 'dynamic_rule' }],
  });
  // Its rule names a field the device reports about itself: it runs on the devices a person admitted.
  const reviewed = await group({ orgId: orgA }, {
    filter: all(rule('hostname', 'contains', 'pos')), fields: ['hostname'],
    members: inA(a1, a2, a3).map((member) => ({ ...member, addedBy: 'dynamic_rule' as const })),
  });
  await admit(reviewed, a3, orgA);
  // A static group that holds a member a rule added: the judge refuses it.
  const refused = await group({ orgId: orgA }, { members: [{ deviceId: a1, orgId: orgA, addedBy: 'dynamic_rule' }] });
  const empty = await group({ orgId: orgA });
  const partnerWide = await group({ partnerId }, {
    filter: all(rule('osType', 'equals', 'windows')), fields: ['osType'],
    members: [...inA(a1), { deviceId: b1, orgId: orgB }].map((member) => ({ ...member, addedBy: 'dynamic_rule' as const })),
  });

  const [script] = await getTestDb().insert(scripts).values({
    orgId: null, partnerId, name: 'Partner Script', osTypes: ['windows'], language: 'powershell', content: 'Write-Output ok',
  }).returning({ id: scripts.id });

  const partnerAll: Person = { userId: env.user.id, email: env.user.email, roleId: env.role.id, partnerId, orgId: null };
  return {
    partnerId, orgA, orgB, siteA1, siteA2, siteB, a1, a2, a3, b1,
    staticGroup, dynamicGroup, reviewed, refused, empty, partnerWide,
    scriptId: script!.id, partnerAll, token: await tokenFor(partnerAll),
  };
}

let f: Awaited<ReturnType<typeof seed>>;
let app: Hono;

beforeEach(async () => {
  resetRefusedExecutionGroupAuditThrottle();
  f = await seed();
  app = buildApp();
});

async function orgUser(orgId: string, options: { siteIds?: string[]; permissions?: { resource: string; action: string }[] } = {}): Promise<Person> {
  const role = (await createRole({ scope: 'organization', orgId, partnerId: f.partnerId }))!;
  await grantRolePermissions(role.id, options.permissions ?? EXECUTE);
  const user = (await createUser({ partnerId: f.partnerId, orgId, email: `org-${randomUUID()}@example.com` }))!;
  await assignUserToOrganization(user.id, orgId, role.id);
  if (options.siteIds) {
    await getTestDb().update(organizationUsers).set({ siteIds: options.siteIds })
      .where(and(eq(organizationUsers.userId, user.id), eq(organizationUsers.orgId, orgId)));
  }
  return { userId: user.id, email: user.email, roleId: role.id, partnerId: f.partnerId, orgId };
}

const post = (path: string, body: unknown, token: string) => Promise.resolve(app.request(`/api/v1/scripts${path}`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}));

const target = (...groupIds: string[]) => ({ target: { type: 'groups', groupIds } });
const askPreview = (groupIds: string[], token = f.token) => post('/group-target/preview', target(...groupIds), token);
const execute = (body: Record<string, unknown>, token = f.token) => post(`/${f.scriptId}/execute`, body, token);

async function preview(groupIds: string[], token = f.token): Promise<ScriptRunGroupPreview> {
  const res = await askPreview(groupIds, token);
  const body = await res.json() as { data: ScriptRunGroupPreview };
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.data;
}

const confirmed = (groupIds: string[], shown: ScriptRunGroupPreview) => ({
  ...target(...groupIds), confirmedCount: shown.count, previewDigest: shown.previewDigest!,
});

const executedDeviceIds = async () => (await getTestDb().select({ deviceId: scriptExecutions.deviceId }).from(scriptExecutions)
  .where(eq(scriptExecutions.scriptId, f.scriptId))).map((row) => row.deviceId).sort();
const queuedCommands = async () => (await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands)).length;

type AuditRow = { orgId: string | null; result: string; details: Record<string, unknown> };
/** The group run records, once `count` have landed and nothing more follows (fire-and-forget writes). */
async function groupRunRecords(count: number): Promise<AuditRow[]> {
  const read = async () => (await getTestDb().execute<{ org_id: string | null; result: string; details: Record<string, unknown> }>(sql`
    SELECT org_id, result, details FROM audit_logs
    WHERE action = 'script.execute_group_target' AND resource_id = ${f.scriptId}::uuid ORDER BY timestamp
  `)).map((row) => ({ orgId: row.org_id, result: row.result, details: row.details }));
  await vi.waitFor(async () => expect((await read()).length).toBeGreaterThanOrEqual(count), { timeout: 5_000, interval: 50 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return read();
}

describe('the preview of a script run on device groups', () => {
  it('counts the devices once, per group and per organization, over static, dynamic, reviewed and partner-wide groups', async () => {
    const ids = [f.staticGroup, f.dynamicGroup, f.reviewed, f.partnerWide, f.empty];
    const shown = await preview(ids);

    // a1 and b1 are in two of the groups; the reviewed group runs on a3 only.
    expect(shown).toMatchObject({ count: 4, maxTargets: 500, outsideSites: 0, osTypes: ['windows'] });
    expect(shown.previewDigest).toMatch(/^[0-9a-f]{64}$/);
    expect([...shown.organizations].sort((a, b) => a.count - b.count)).toEqual([{ orgId: f.orgB, count: 1 }, { orgId: f.orgA, count: 3 }]);
    expect(shown.groups.map((g) => [g.groupId, g.count, g.refused, g.execution.source])).toEqual([
      [f.staticGroup, 2, false, 'members'],
      [f.dynamicGroup, 1, false, 'members'],
      [f.reviewed, 1, false, 'admissions'],
      [f.partnerWide, 2, false, 'members'],
      [f.empty, 0, false, 'members'],
    ]);

    // The run takes exactly the previewed devices.
    const res = await execute(confirmed(ids, shown));
    expect(res.status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a1, f.a2, f.a3, f.b1].sort());
  });

  it('says how many devices of a reviewed group are not admitted, and leaves them out of the run', async () => {
    const shown = await preview([f.reviewed]);
    expect(shown.count).toBe(1);
    expect(shown.groups[0]).toMatchObject({
      count: 1, refused: false,
      execution: { source: 'admissions', memberCount: 3, admitted: 1, proposed: 2 },
    });

    const res = await execute(confirmed([f.reviewed], shown));
    expect(res.status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a3]);
  });

  it('names the operating systems of the devices in the run', async () => {
    await getTestDb().update(devices).set({ osType: 'macos' }).where(eq(devices.id, f.a3));
    expect((await preview([f.staticGroup])).osTypes).toEqual(['windows']);
    expect((await preview([f.staticGroup, f.reviewed])).osTypes).toEqual(['macos', 'windows']);
  });

  it('counts a decommissioned member, which the run answers with its own reason', async () => {
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, f.a2));
    const shown = await preview([f.staticGroup]);
    expect(shown.count).toBe(2);
    const res = await execute(confirmed([f.staticGroup], shown));
    expect(res.status).toBe(201);
    const { targets } = await res.json() as { targets: { requestedDeviceId: string; admission: string; reasonCode?: string }[] };
    expect(targets.find((t) => t.requestedDeviceId === f.a2)).toMatchObject({ admission: 'excluded', reasonCode: 'device_decommissioned' });
    expect(await executedDeviceIds()).toEqual([f.a1]);
  });

  it('judges each group once for its number and its reason', async () => {
    judge.reads = 0;
    await preview([f.staticGroup, f.reviewed, f.refused]);
    expect(judge.reads).toBe(1);

    // The groups of an organization and the partner's groups are resolved apart.
    judge.reads = 0;
    const shown = await preview([f.staticGroup, f.partnerWide]);
    expect(judge.reads).toBe(2);

    // As in a run that compares the confirmed number.
    await addMember(f.staticGroup, { deviceId: f.a3, orgId: f.orgA });
    judge.reads = 0;
    expect((await execute(confirmed([f.staticGroup, f.partnerWide], shown))).status).toBe(409);
    expect(judge.reads).toBe(2);
  });

  it('answers a count of 0 with the reason for a group that may not be used as a target', async () => {
    const shown = await preview([f.refused]);
    expect(shown).toMatchObject({ count: 0, previewDigest: null, organizations: [], osTypes: [] });
    expect(shown.groups).toEqual([expect.objectContaining({
      groupId: f.refused, count: 0, refused: true,
      execution: expect.objectContaining({ source: 'refused', reason: 'unexplained_members', memberCount: 1 }),
    })]);

    const res = await execute({ ...target(f.refused), confirmedCount: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'NO_TARGETS' });
    expect(await queuedCommands()).toBe(0);
  });

  it('beside a usable group, a refused group adds nothing and is named', async () => {
    const shown = await preview([f.staticGroup, f.refused]);
    expect(shown.count).toBe(2);
    expect(shown.groups.map((g) => [g.count, g.refused])).toEqual([[2, false], [0, true]]);
  });

  it('answers a count of 0 for an empty group', async () => {
    const shown = await preview([f.empty]);
    expect(shown).toMatchObject({ count: 0, previewDigest: null });
    expect(shown.groups[0]).toMatchObject({ count: 0, refused: false, execution: { source: 'members', memberCount: 0 } });
  });

  it('answers the number above the limit, per group, and the run refuses it', async () => {
    const bulk = await group({ orgId: f.orgA });
    await getTestDb().execute(sql`
      WITH added AS (
        INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
        SELECT ${f.orgA}::uuid, ${f.siteA1}::uuid, 'bulk-' || gen_random_uuid(), 'bulk-' || n, 'windows', '11', 'amd64', '2.0.0'
        FROM generate_series(1, 501) AS n RETURNING id
      )
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      SELECT id, ${bulk}::uuid, ${f.orgA}::uuid, 'manual' FROM added
    `);
    const shown = await preview([bulk]);
    expect(shown).toMatchObject({ count: 501, previewDigest: null, maxTargets: 500 });
    expect(shown.groups[0]).toMatchObject({ groupId: bulk, count: 501 });

    const res = await execute({ ...target(bulk), confirmedCount: 501 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'TOO_MANY_TARGETS', count: 501 });
    expect(await executedDeviceIds()).toEqual([]);
  });

  it('takes as many groups as the limit names, and no more', async () => {
    const rows = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, name, type)
      SELECT ${f.orgA}::uuid, 'many-' || n, 'static' FROM generate_series(1, 150) AS n RETURNING id
    `);
    const many = rows.map((row) => row.id);
    await addMember(many[149]!, { deviceId: f.a2, orgId: f.orgA });
    const shown = await preview(many);
    expect(shown.count).toBe(1);
    expect(shown.groups).toHaveLength(150);

    const tooMany = Array.from({ length: SCRIPT_RUN_MAX_GROUPS + 1 }, () => randomUUID());
    expect((await askPreview(tooMany)).status).toBe(400);
  });
});

describe('who gets a preview, and of what', () => {
  it('a person with one organization is told a partner-wide group is not theirs to use, in the preview and in the run', async () => {
    const token = await tokenFor(await orgUser(f.orgA));
    for (const res of [
      await askPreview([f.staticGroup, f.partnerWide], token),
      await execute({ ...target(f.staticGroup, f.partnerWide), confirmedCount: 2 }, token),
    ]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [f.partnerWide] });
    }
    expect(await queuedCommands()).toBe(0);
  });

  it('a partner user with selected organizations is told what a partner-wide group needs', async () => {
    const role = (await createRole({ scope: 'partner', partnerId: f.partnerId }))!;
    await grantRolePermissions(role.id, EXECUTE);
    const user = (await createUser({ partnerId: f.partnerId, email: `selected-${randomUUID()}@example.com` }))!;
    await assignUserToPartner(user.id, f.partnerId, role.id, 'selected');
    await getTestDb().execute(sql`UPDATE partner_users SET org_ids = ${`{${f.orgA}}`}::uuid[] WHERE user_id = ${user.id}::uuid`);
    const token = await tokenFor({ userId: user.id, email: user.email, roleId: role.id, partnerId: f.partnerId, orgId: null });

    const res = await askPreview([f.partnerWide], token);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [f.partnerWide] });
    // Their own organization's group still works; another organization's is not found.
    expect((await preview([f.staticGroup], token)).count).toBe(2);
    expect((await askPreview([f.dynamicGroup], token)).status).toBe(404);
  });

  it("another organization's group, another partner's group and an unknown id get the same answer", async () => {
    const otherPartner = (await createPartner()).id;
    const otherGroup = await group({ partnerId: otherPartner });
    const orgToken = await tokenFor(await orgUser(f.orgA));
    const unknown = randomUUID();
    const answers = [
      { res: await askPreview([unknown]), id: unknown },
      { res: await askPreview([otherGroup]), id: otherGroup },
      { res: await askPreview([f.dynamicGroup], orgToken), id: f.dynamicGroup },
    ];
    for (const { res, id } of answers) {
      expect(res.status).toBe(404);
      const body = await res.json() as { error: string; code: string; groupIds: string[] };
      expect({ ...body, error: body.error.replaceAll(id, 'ID') }).toEqual({
        error: 'Device group(s) not found or not accessible: ID', code: 'GROUP_NOT_FOUND', groupIds: [id],
      });
    }
  });

  it('a person limited to a site gets and runs the devices of that site, and is told how many are left out', async () => {
    const siteGroup = await group({ orgId: f.orgA, siteId: f.siteA1 }, { members: [{ deviceId: f.a1, orgId: f.orgA }, { deviceId: f.a2, orgId: f.orgA }] });
    const token = await tokenFor(await orgUser(f.orgA, { siteIds: [f.siteA1] }));

    const shown = await preview([siteGroup], token);
    expect(shown).toMatchObject({ count: 1, outsideSites: 1, organizations: [{ orgId: f.orgA, count: 1 }] });
    expect(shown.groups[0]!.count).toBe(1);
    // The organization-wide group carries no site of theirs.
    expect((await askPreview([f.staticGroup], token)).status).toBe(404);

    const res = await execute(confirmed([siteGroup], shown), token);
    expect(res.status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a1]);
  });

  it('a person limited to a site is told how many devices of that site wait in a reviewed group', async () => {
    const siteReviewed = await group({ orgId: f.orgA, siteId: f.siteA1 }, {
      filter: all(rule('hostname', 'contains', 'pos')), fields: ['hostname'],
      members: [f.a1, f.a2, f.a3].map((deviceId) => ({ deviceId, orgId: f.orgA, addedBy: 'dynamic_rule' as const })),
    });
    await admit(siteReviewed, f.a3, f.orgA);
    const token = await tokenFor(await orgUser(f.orgA, { siteIds: [f.siteA1] }));
    // a1 waits at the person's site, a2 at the other one.
    expect((await preview([siteReviewed], token)).groups[0]).toMatchObject({ count: 1, execution: { admitted: 1, proposed: 1 } });
  });

  it('needs the permission to run scripts, and MFA, as the run does', async () => {
    const reader = await tokenFor(await orgUser(f.orgA, { permissions: [{ resource: 'scripts', action: 'read' }, { resource: 'devices', action: 'read' }] }));
    expect((await askPreview([f.staticGroup], reader)).status).toBe(403);
    const noMfa = await tokenFor(f.partnerAll, false);
    const res = await askPreview([f.staticGroup], noMfa);
    expect(res.status).toBe((await execute(target(f.staticGroup), noMfa)).status);
    expect(res.status).toBe(403);
  });
});

describe('a run carries the number the person confirmed', () => {
  async function expectChanged(res: Response, now: { count: number }): Promise<ScriptRunGroupPreview> {
    const body = await res.json() as { code: string; count: number; preview: ScriptRunGroupPreview };
    expect(res.status, JSON.stringify(body)).toBe(409);
    expect(body).toMatchObject({ code: 'GROUP_TARGET_CHANGED', count: now.count, preview: { count: now.count } });
    expect(await executedDeviceIds()).toEqual([]);
    expect(await queuedCommands()).toBe(0);
    return body.preview;
  }

  it('answers 409 with the present number when a device joined, queues nothing, and runs once that number is confirmed', async () => {
    const shown = await preview([f.staticGroup]);
    await addMember(f.staticGroup, { deviceId: f.a3, orgId: f.orgA });

    const fresh = await expectChanged(await execute(confirmed([f.staticGroup], shown)), { count: 3 });
    expect(fresh.groups).toEqual([expect.objectContaining({ groupId: f.staticGroup, count: 3 })]);
    expect(fresh).toEqual(await preview([f.staticGroup]));

    const [record, ...more] = await groupRunRecords(1);
    expect(more).toEqual([]);
    expect(record).toMatchObject({
      orgId: f.orgA, result: 'failure',
      details: {
        outcome: 'rejected', code: 'GROUP_TARGET_CHANGED', count: 3, target: { type: 'groups', groupIds: [f.staticGroup] },
        resolvedGroups: [{ id: f.staticGroup, orgId: f.orgA, memberCount: 3, refused: false }],
      },
    });
    expect([...record!.details.deviceIds as string[]].sort()).toEqual([f.a1, f.a2, f.a3].sort());

    expect((await execute(confirmed([f.staticGroup], fresh))).status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a1, f.a2, f.a3].sort());
  });

  it('answers 409 when one device took the place of another and the number is the same', async () => {
    const shown = await preview([f.staticGroup]);
    await removeMember(f.staticGroup, f.a2);
    await addMember(f.staticGroup, { deviceId: f.a3, orgId: f.orgA });

    await expectChanged(await execute(confirmed([f.staticGroup], shown)), { count: 2 });
    // The number alone says nothing changed: a caller that sends no digest runs.
    expect((await execute({ ...target(f.staticGroup), confirmedCount: 2 })).status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a1, f.a3].sort());
  });

  it('answers 409 to a confirmed number without a digest', async () => {
    await addMember(f.staticGroup, { deviceId: f.a3, orgId: f.orgA });
    await expectChanged(await execute({ ...target(f.staticGroup), confirmedCount: 2 }), { count: 3 });
  });

  it('answers 409 when a person admitted another device of a reviewed group', async () => {
    const shown = await preview([f.reviewed]);
    await admit(f.reviewed, f.a1, f.orgA);
    await expectChanged(await execute(confirmed([f.reviewed], shown)), { count: 2 });
  });

  it('runs when only a device that waits for admission joined the reviewed group', async () => {
    const shown = await preview([f.reviewed]);
    const waiting = (await createDevice({ orgId: f.orgA, siteId: f.siteA1, hostname: 'pos-5' })).id;
    await addMember(f.reviewed, { deviceId: waiting, orgId: f.orgA, addedBy: 'dynamic_rule' });
    expect((await preview([f.reviewed])).groups[0]!.execution.proposed).toBe(3);

    expect((await execute(confirmed([f.reviewed], shown))).status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a3]);
  });

  it('answers 409 with 0 when the group is no longer a target, and with the reason', async () => {
    const shown = await preview([f.staticGroup]);
    await getTestDb().execute(sql`
      UPDATE device_group_memberships SET added_by = 'dynamic_rule' WHERE group_id = ${f.staticGroup}::uuid AND device_id = ${f.a1}::uuid
    `);
    const fresh = await expectChanged(await execute(confirmed([f.staticGroup], shown)), { count: 0 });
    expect(fresh.previewDigest).toBeNull();
    expect(fresh.groups[0]).toMatchObject({ refused: true, execution: { source: 'refused', reason: 'unexplained_members' } });
  });

  it('answers 404 when the group was deleted meanwhile', async () => {
    const shown = await preview([f.staticGroup]);
    await getTestDb().execute(sql`DELETE FROM device_group_memberships WHERE group_id = ${f.staticGroup}::uuid`);
    await getTestDb().execute(sql`DELETE FROM device_groups WHERE id = ${f.staticGroup}::uuid`);
    const res = await execute(confirmed([f.staticGroup], shown));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'GROUP_NOT_FOUND', groupIds: [f.staticGroup] });
    expect(await queuedCommands()).toBe(0);
  });

  it('records the run of a confirmed number per organization', async () => {
    const ids = [f.staticGroup, f.partnerWide];
    const res = await execute(confirmed(ids, await preview(ids)));
    expect(res.status).toBe(201);
    const records = await groupRunRecords(2);
    expect(records.map((row) => [row.orgId, row.details.outcome, row.details.count]).sort())
      .toEqual([[f.orgA, 'admitted', 2], [f.orgB, 'admitted', 1]].sort());
  });

  it('without a confirmed number takes the devices of the moment', async () => {
    await preview([f.staticGroup]);
    await addMember(f.staticGroup, { deviceId: f.a3, orgId: f.orgA });
    expect((await execute(target(f.staticGroup))).status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a1, f.a2, f.a3].sort());
  });
});
