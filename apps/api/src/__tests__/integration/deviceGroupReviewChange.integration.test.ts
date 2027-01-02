/**
 * A group save that moves a group into or out of review (#13824 A3a, contract
 * C7), against real Postgres as `breeze_app`: the 409 that lists each change
 * with its effect, the confirmation bound to the group's revision, the person
 * a confirmed exit needs, the admissions a confirmed change ends, its audit
 * rows, and the consumers listed for a group.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql, type AnyColumn } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { configPolicyAssignments, configurationPolicies, deviceGroups } from '../../db/schema';
import { requestLikeFromSnapshot } from '../../services/auditEvents';
import { updateOrgDeviceGroup, updatePartnerDeviceGroup, type OrgDeviceGroupRow } from '../../services/deviceGroupSave';
import { listGroupExecutionConsumers, type ConsumerReader } from '../../services/groupConsumers';
import type { AuthContext } from '../../middleware/auth';
import type { ReviewChangeOptions } from '../../services/deviceGroupReviewChange';
import type { FilterConditionGroup } from '../../services/filterEngine';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { seedEnabledFlow } from './helpers/flowSeed';
import { getTestDb } from './setup';

const all = (...conditions: unknown[]) => ({ operator: 'AND' as const, conditions }) as unknown as FilterConditionGroup;
const osLinux = { field: 'osType', operator: 'equals', value: 'linux' };
const hostKiosk = { field: 'hostname', operator: 'contains', value: 'kiosk' };

async function device(orgId: string, siteId: string, hostname: string): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`agent-${randomUUID()}`}, ${hostname}, 'linux', '22.04', 'x86_64', '0.0.0-test', 'online')
    RETURNING id
  `);
  return row!.id;
}

async function admit(groupId: string, deviceId: string, orgId: string) {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', 1)
  `);
}

async function groupRow(id: string): Promise<OrgDeviceGroupRow> {
  const [row] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, id)));
  return row as OrgDeviceGroupRow;
}

async function admissionCount(groupId: string): Promise<number> {
  const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM device_group_admissions WHERE group_id = ${groupId}::uuid`);
  return row!.n;
}

/** The group's audit actions, once every `expected` one is written (they are written after commit, asynchronously). */
async function auditActions(groupId: string, expected: string[], attempts = 40): Promise<string[]> {
  let actions: string[] = [];
  for (let i = 0; i < attempts; i += 1) {
    actions = Array.from(await getTestDb().execute<{ action: string }>(sql`
      SELECT action FROM audit_logs WHERE resource_id = ${groupId}::uuid AND action LIKE 'device_group.%' ORDER BY action
    `)).map((row) => row.action);
    if (expected.every((action) => actions.includes(action))) return actions;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return actions;
}

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const user = await createUser({ partnerId: partner.id, orgId: org.id, name: 'Saver' });
  const orgId = org.id;
  const devices = [
    await device(orgId, site.id, 'kiosk-1'),
    await device(orgId, site.id, 'kiosk-2'),
    await device(orgId, site.id, 'office-1'),
  ];
  const ctx: DbAccessContext = { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: user.id };
  return { partnerId: partner.id, orgId, site, user, devices, ctx };
}

type Fixture = Awaited<ReturnType<typeof seed>>;
let f: Fixture;
beforeEach(async () => { f = await seed(); });

/** A caller who may read every consumer of the fixture's org (deviceGroupReviewChangeConsumers covers narrower grants). */
const fullReader = (): ConsumerReader => ({
  auth: {
    scope: 'organization', partnerId: f.partnerId, orgId: f.orgId, accessibleOrgIds: [f.orgId],
    canAccessOrg: (id: string) => id === f.orgId, orgCondition: (column: AnyColumn) => eq(column, f.orgId),
  } as unknown as AuthContext,
  permissions: async () => ({ permissions: [{ resource: '*', action: '*' }], partnerId: f.partnerId, orgId: f.orgId, roleId: 'test', scope: 'organization' }),
});
const person = (confirm: ReviewChangeOptions['confirm'] = []): ReviewChangeOptions => ({
  confirm, interactive: true, actor: { userId: f.user.id, email: f.user.email, request: requestLikeFromSnapshot({}), requestId: 'req-review-1' },
  consumerReader: fullReader(),
});
const automation = (confirm: ReviewChangeOptions['confirm'] = []): ReviewChangeOptions => ({ confirm, interactive: false });

/** Creates an org group through the save path, so its field list and members are current. */
async function orgGroup(filter: unknown): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${f.orgId}::uuid, ${`g-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, '{}'::text[])
    RETURNING id
  `);
  const id = row!.id;
  const saved = await save(id, { filterConditions: filter }, person(), true);
  expect(saved.ok).toBe(true);
  return id;
}

/** A save; `confirmAll` confirms whatever the first answer lists (to set up a fixture). */
async function save(groupId: string, patch: Record<string, unknown>, review: ReviewChangeOptions, confirmAll = false) {
  const run = (r: ReviewChangeOptions) => withDbAccessContext(f.ctx, async () => updateOrgDeviceGroup(await groupRow(groupId), patch as never, { review: r }));
  const first = await run(review);
  if (!confirmAll || first.ok || first.refusal.body.code !== 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED') return first;
  const changes = first.refusal.body.changes as Array<{ groupId: string; direction: 'enter' | 'exit'; revision: number }>;
  return run({ ...review, confirm: changes.map(({ groupId: id, direction, revision }) => ({ groupId: id, direction, revision })) });
}

async function revisionOf(groupId: string): Promise<number> {
  return (await groupRow(groupId)).filterRevision;
}

describe('a save that moves a group into or out of review', () => {
  it('adding a hostname condition answers 409 with one enter change and runsOnAfter 0; nothing is saved', async () => {
    const g = await orgGroup(all(osLinux));
    const revision = await revisionOf(g);
    const result = await save(g, { filterConditions: all(osLinux, hostKiosk) }, person());
    expect(result).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    if (result.ok) return;
    expect(result.refusal.body.changes).toEqual([{
      groupId: g, direction: 'enter', revision,
      effect: { runsOnBefore: 3, runsOnAfter: 0, consumers: [], consumersTotal: 0 },
    }]);
    const stored = await groupRow(g);
    expect(stored.filterConditions).toEqual(all(osLinux));
    expect(stored.filterRevision).toBe(revision);
  });

  it('re-entering review starts with no admissions; an AI caller may confirm entering', async () => {
    const g = await orgGroup(all(osLinux));
    await admit(g, f.devices[0]!, f.orgId); // left from an earlier review
    const revision = await revisionOf(g);
    const result = await save(g, { filterConditions: all(osLinux, hostKiosk) }, automation([{ groupId: g, direction: 'enter', revision }]));
    expect(result.ok).toBe(true);
    expect(await admissionCount(g)).toBe(0);
    expect(await auditActions(g, ['device_group.admission.cleared', 'device_group.review.entered'])).toEqual(expect.arrayContaining(['device_group.admission.cleared', 'device_group.review.entered']));
  });

  it('removing the last device-reported field answers 409 with one exit change, consumers and counts', async () => {
    const g = await orgGroup(all(hostKiosk));
    await admit(g, f.devices[0]!, f.orgId);
    const [policy] = await withSystemDbAccessContext(() => db.insert(configurationPolicies).values({ orgId: f.orgId, name: 'Kiosk policy', status: 'active' }).returning());
    await withSystemDbAccessContext(() => db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device_group', targetId: g, priority: 0 }));
    const result = await save(g, { filterConditions: all(osLinux) }, person());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal.status).toBe(409);
    expect(result.refusal.body.changes).toEqual([{
      groupId: g, direction: 'exit', revision: await revisionOf(g),
      effect: {
        runsOnBefore: 1, runsOnAfter: 3,
        consumers: [{ kind: 'policy_assignment', id: policy!.id, name: 'Kiosk policy', orgId: f.orgId }], consumersTotal: 1,
      },
    }]);
  });

  it('exit with confirmReviewChange from a non-interactive caller is 403 REVIEW_EXIT_REQUIRES_PERSON', async () => {
    const g = await orgGroup(all(hostKiosk));
    await admit(g, f.devices[0]!, f.orgId);
    const revision = await revisionOf(g);
    const result = await save(g, { filterConditions: all(osLinux) }, automation([{ groupId: g, direction: 'exit', revision }]));
    expect(result).toMatchObject({ ok: false, refusal: { status: 403, body: { code: 'REVIEW_EXIT_REQUIRES_PERSON' } } });
    expect(await admissionCount(g)).toBe(1);
    expect((await groupRow(g)).filterConditions).toEqual(all(hostKiosk));
  });

  it('exit confirmed deletes admissions and audits device_group.admission.cleared and device_group.review.left', async () => {
    const g = await orgGroup(all(hostKiosk));
    await admit(g, f.devices[0]!, f.orgId);
    await admit(g, f.devices[1]!, f.orgId);
    const revision = await revisionOf(g);
    const result = await save(g, { filterConditions: all(osLinux) }, person([{ groupId: g, direction: 'exit', revision }]));
    expect(result.ok).toBe(true);
    expect(await admissionCount(g)).toBe(0);
    expect(await auditActions(g, ['device_group.admission.cleared', 'device_group.review.left'])).toEqual(expect.arrayContaining(['device_group.admission.cleared', 'device_group.review.left']));
    const [cleared] = await getTestDb().execute<{ details: Record<string, unknown>; actor_id: string; org_id: string }>(sql`
      SELECT details, actor_id, org_id FROM audit_logs WHERE resource_id = ${g}::uuid AND action = 'device_group.admission.cleared'
    `);
    expect(cleared).toMatchObject({ actor_id: f.user.id, org_id: f.orgId, details: { count: 2, cause: 'review_left', requestId: 'req-review-1' } });
  });

  it('a stale revision in confirmReviewChange answers 409 GROUP_REVISION_CHANGED', async () => {
    const g = await orgGroup(all(hostKiosk));
    const revision = await revisionOf(g);
    const result = await save(g, { filterConditions: all(osLinux) }, person([{ groupId: g, direction: 'exit', revision: revision - 1 }]));
    expect(result).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVISION_CHANGED', groupId: g, currentRevision: revision } } });
  });

  it('editing an inner group lists every referencing group whose reviewability changes', async () => {
    const inner = await orgGroup(all(osLinux));
    const outer = await orgGroup(all({ field: 'groupId', operator: 'in', value: [inner] }));
    const result = await save(inner, { filterConditions: all(osLinux, hostKiosk) }, person());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const changes = result.refusal.body.changes as Array<{ groupId: string; direction: string }>;
    expect(changes.map((c) => [c.groupId, c.direction])).toEqual([[inner, 'enter'], [outer, 'enter']]);
    // Confirming only the saved group is not enough.
    const partial = await save(inner, { filterConditions: all(osLinux, hostKiosk) }, person([{ groupId: inner, direction: 'enter', revision: await revisionOf(inner) }]));
    expect(partial).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    const confirmed = await save(inner, { filterConditions: all(osLinux, hostKiosk) }, person(), true);
    expect(confirmed.ok).toBe(true);
  });

  it('changing a reviewed org group from dynamic to static bumps filter_revision and needs the exit confirmation', async () => {
    const g = await orgGroup(all(hostKiosk));
    const revision = await revisionOf(g);
    const refused = await save(g, { type: 'static' }, person());
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409 } });
    if (refused.ok) return;
    expect(refused.refusal.body.changes).toEqual([expect.objectContaining({ groupId: g, direction: 'exit', revision })]);
    const saved = await save(g, { type: 'static' }, person([{ groupId: g, direction: 'exit', revision }]));
    expect(saved.ok).toBe(true);
    expect(await revisionOf(g)).toBe(revision + 1);
  });

  it('narrowing a reviewed rule keeps admissions and needs no confirmation', async () => {
    const g = await orgGroup(all(hostKiosk));
    await admit(g, f.devices[0]!, f.orgId);
    await admit(g, f.devices[1]!, f.orgId);
    const result = await save(g, { filterConditions: all({ field: 'hostname', operator: 'contains', value: 'kiosk-1' }) }, person());
    expect(result.ok).toBe(true);
    expect(await admissionCount(g)).toBe(2);
  });

  it('a save that changes nothing about who is in the group needs no confirmation', async () => {
    const g = await orgGroup(all(hostKiosk));
    expect((await save(g, { name: 'renamed' }, automation())).ok).toBe(true);
  });

  it('a partner group\'s rule change out of review is confirmed in the save and ends its admissions; the union stays until evaluated', async () => {
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO device_groups (partner_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${f.partnerId}::uuid, ${`pg-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(all(hostKiosk))}::jsonb, '{hostname}'::text[])
      RETURNING id
    `);
    const g = row!.id;
    await admit(g, f.devices[0]!, f.orgId);
    const partnerCtx = { scope: 'partner', orgId: null, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [f.partnerId], userId: f.user.id } as DbAccessContext;
    const auth = { scope: 'partner' as const, partnerOrgAccess: 'all' as const, partnerId: f.partnerId };
    const run = (review: ReviewChangeOptions) => withDbAccessContext(partnerCtx, async () =>
      updatePartnerDeviceGroup(auth as never, await groupRow(g), { filterConditions: all(osLinux) }, {}, undefined, review));
    expect(await run(person())).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    expect(await admissionCount(g)).toBe(1);
    const revision = await revisionOf(g);
    expect((await run(person([{ groupId: g, direction: 'exit', revision }]))).ok).toBe(true);
    expect(await admissionCount(g)).toBe(0);
    expect((await groupRow(g)).filterFieldsUsed).toEqual(expect.arrayContaining(['hostname', 'osType']));
    expect(await auditActions(g, ['device_group.review.left'])).toContain('device_group.review.left');
  });

  it('a partner group entering review needs the confirmation', async () => {
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO device_groups (partner_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${f.partnerId}::uuid, ${`pg-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(all(osLinux))}::jsonb, '{osType}'::text[])
      RETURNING id
    `);
    const g = row!.id;
    const partnerCtx = { scope: 'partner', orgId: null, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [f.partnerId], userId: f.user.id } as DbAccessContext;
    const auth = { scope: 'partner' as const, partnerOrgAccess: 'all' as const, partnerId: f.partnerId };
    const run = (review: ReviewChangeOptions) => withDbAccessContext(partnerCtx, async () =>
      updatePartnerDeviceGroup(auth as never, await groupRow(g), { filterConditions: all(osLinux, hostKiosk) }, {}, undefined, review));
    const refused = await run(person());
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    expect((await groupRow(g)).filterConditions).toEqual(all(osLinux));
    const revision = await revisionOf(g);
    expect((await run(person([{ groupId: g, direction: 'enter', revision }]))).ok).toBe(true);
  });
});

describe('listGroupExecutionConsumers', () => {
  it('lists policy assignments, automations and flows that use the group', async () => {
    const g = await orgGroup(all(hostKiosk));
    const other = await orgGroup(all(osLinux));
    const [policy] = await withSystemDbAccessContext(() => db.insert(configurationPolicies).values({ orgId: f.orgId, name: 'A policy', status: 'active' }).returning());
    await withSystemDbAccessContext(() => db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device_group', targetId: g, priority: 0 }));
    const automationId = randomUUID();
    await getTestDb().execute(sql`
      INSERT INTO automations (id, org_id, name, trigger, conditions, actions)
      VALUES (${automationId}::uuid, ${f.orgId}::uuid, 'An automation', '{"type":"manual"}'::jsonb,
              ${JSON.stringify({ type: 'filter', filter: all({ field: 'groupId', operator: 'in', value: [g] }) })}::jsonb, '[]'::jsonb)
    `);
    await getTestDb().execute(sql`
      INSERT INTO automations (org_id, name, trigger, conditions, actions)
      VALUES (${f.orgId}::uuid, 'Another group', '{"type":"manual"}'::jsonb,
              ${JSON.stringify({ type: 'filter', filter: all({ field: 'groupId', operator: 'in', value: [other] }) })}::jsonb, '[]'::jsonb)
    `);
    const { flowId } = await seedEnabledFlow({
      partnerId: f.partnerId, orgId: f.orgId, delegatorUserId: f.user.id, pins: [],
      definition: { name: 'A flow', target: { kind: 'groups', groupIds: [g.toUpperCase()] } },
    });

    const listed = await withDbAccessContext(f.ctx, () => listGroupExecutionConsumers(g, fullReader()));
    expect(listed.total).toBe(3);
    expect(listed.hidden).toEqual({});
    expect(listed.consumers).toEqual([
      { kind: 'automation', id: automationId, name: 'An automation', orgId: f.orgId },
      { kind: 'flow', id: flowId, name: 'A flow', orgId: f.orgId },
      { kind: 'policy_assignment', id: policy!.id, name: 'A policy', orgId: f.orgId },
    ]);
    const limited = await withDbAccessContext(f.ctx, () => listGroupExecutionConsumers(g, fullReader(), 1));
    expect(limited).toEqual({ consumers: [listed.consumers[0]], total: 3, hidden: {} });
    // With no reader, nothing is named and every consumer is counted by kind.
    const unread = await withDbAccessContext(f.ctx, () => listGroupExecutionConsumers(g, undefined));
    expect(unread).toEqual({ consumers: [], total: 3, hidden: { automation: 1, flow: 1, policy_assignment: 1 } });
  });
});
