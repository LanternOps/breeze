/**
 * A save finds the groups whose rules reference the saved group the way the
 * execution judge reads those rules (#13824 A3a, contract C7), against real
 * Postgres as `breeze_app`.
 *
 * The judge and Postgres compare a stored group id case-insensitively and
 * follow every `groupId` operator at any depth. A referencing group the save
 * did not find would leave review with the saved group, unlisted and
 * unconfirmed, and keep its admissions. Each reference form below makes the
 * referencing group reviewed through the saved group; taking the saved group
 * out of review must list the referencing group in the 409 and need its
 * confirmation too.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import { requestLikeFromSnapshot } from '../../services/auditEvents';
import { updateOrgDeviceGroup, type OrgDeviceGroupRow } from '../../services/deviceGroupSave';
import type { ReviewChangeOptions } from '../../services/deviceGroupReviewChange';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const all = (...conditions: unknown[]) => ({ operator: 'AND' as const, conditions });
const any = (...conditions: unknown[]) => ({ operator: 'OR' as const, conditions });
const osLinux = { field: 'osType', operator: 'equals', value: 'linux' };
const osWindows = { field: 'osType', operator: 'equals', value: 'windows' };
const hostKiosk = { field: 'hostname', operator: 'contains', value: 'kiosk' };
const ref = (operator: 'equals' | 'notEquals' | 'in' | 'notIn', id: string) =>
  ({ field: 'groupId', operator, value: operator === 'in' || operator === 'notIn' ? [id] : id });
const upper = (id: string) => id.toUpperCase();
const mixed = (id: string) => [...id].map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch)).join('');

async function device(orgId: string, siteId: string, hostname: string): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`agent-${randomUUID()}`}, ${hostname}, 'linux', '22.04', 'x86_64', '0.0.0-test', 'online')
    RETURNING id
  `);
  return row!.id;
}

async function groupRow(id: string): Promise<OrgDeviceGroupRow> {
  const [row] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, id)));
  return row as OrgDeviceGroupRow;
}

async function admit(groupId: string, deviceId: string, orgId: string) {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', 1)
  `);
}

async function admissionCount(groupId: string): Promise<number> {
  const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM device_group_admissions WHERE group_id = ${groupId}::uuid`);
  return row!.n;
}

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const user = await createUser({ partnerId: partner.id, orgId: org.id, name: 'Saver' });
  const devices = [
    await device(org.id, site.id, 'kiosk-1'),
    await device(org.id, site.id, 'kiosk-2'),
    await device(org.id, site.id, 'office-1'),
  ];
  const ctx: DbAccessContext = { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], userId: user.id };
  return { orgId: org.id, user, devices, ctx };
}

let f: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => { f = await seed(); });

type Confirmation = NonNullable<ReviewChangeOptions['confirm']>[number];
const person = (confirm: Confirmation[] = []): ReviewChangeOptions => ({
  confirm, interactive: true, actor: { userId: f.user.id, email: f.user.email, request: requestLikeFromSnapshot({}) },
});
const automation = (confirm: Confirmation[] = []): ReviewChangeOptions => ({ confirm, interactive: false });

async function save(groupId: string, filterConditions: unknown, review: ReviewChangeOptions) {
  return withDbAccessContext(f.ctx, async () =>
    updateOrgDeviceGroup(await groupRow(groupId), { filterConditions } as never, { review }));
}

/** A dynamic group whose rule is saved through the save path, confirming whatever review change that causes. */
async function orgGroup(filter: unknown): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${f.orgId}::uuid, ${`g-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, '{}'::text[])
    RETURNING id
  `);
  const id = row!.id;
  let result = await save(id, filter, person());
  if (!result.ok && result.refusal.body.code === 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED') {
    const changes = result.refusal.body.changes as Confirmation[];
    result = await save(id, filter, person(changes.map(({ groupId, direction, revision }) => ({ groupId, direction, revision }))));
  }
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return id;
}

async function confirmations(groupIds: string[], direction: 'enter' | 'exit'): Promise<Confirmation[]> {
  return Promise.all(groupIds.map(async (groupId) => ({ groupId, direction, revision: (await groupRow(groupId)).filterRevision })));
}

/** Each way a rule can name the saved group that the judge follows, by the saved group's id. */
const FORMS: Array<[string, (innerId: string) => unknown]> = [
  ['equals, lower case (control)', (id) => all(ref('equals', id))],
  ['equals, upper case', (id) => all(ref('equals', upper(id)))],
  ['in, upper case', (id) => all(ref('in', upper(id)))],
  ['notEquals, upper case', (id) => all(osLinux, ref('notEquals', upper(id)))],
  ['notIn, upper case', (id) => all(osLinux, ref('notIn', upper(id)))],
  ['in, mixed case', (id) => all(ref('in', mixed(id)))],
  ['in a nested OR group, upper case', (id) => all(any(ref('in', upper(id)), osWindows))],
  ['two groups deep in the rule, upper case', (id) => all(osLinux, all(any(ref('equals', upper(id)), osWindows)))],
];

describe('a save takes every group that references it the way the judge does', () => {
  it.each(FORMS)('%s: leaving review lists the referencing group and needs its confirmation', async (_name, form) => {
    const inner = await orgGroup(all(hostKiosk));
    const outerRule = form(inner);
    const outer = await orgGroup(outerRule);
    // The rule is stored as written: nothing upstream rewrites the id.
    expect((await groupRow(outer)).filterConditions).toEqual(outerRule);
    await admit(outer, f.devices[2]!, f.orgId);
    const outerBefore = await groupRow(outer);

    const refused = await save(inner, all(osLinux), person());
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    if (refused.ok) return;
    const listed = (refused.refusal.body.changes as Confirmation[]).map((c) => [c.groupId, c.direction]);
    expect(listed).toEqual([[inner, 'exit'], [outer, 'exit']]);

    // Confirming the saved group alone is not enough: the referencing group stays in review.
    const partial = await save(inner, all(osLinux), person(await confirmations([inner], 'exit')));
    expect(partial).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    // A caller that is not a person may not take either out of review.
    const unattended = await save(inner, all(osLinux), automation(await confirmations([inner, outer], 'exit')));
    expect(unattended).toMatchObject({ ok: false, refusal: { status: 403, body: { code: 'REVIEW_EXIT_REQUIRES_PERSON' } } });

    expect(await admissionCount(outer)).toBe(1);
    expect(await groupRow(outer)).toEqual(outerBefore);
    expect((await groupRow(inner)).filterConditions).toEqual(all(hostKiosk));

    const confirmed = await save(inner, all(osLinux), person(await confirmations([inner, outer], 'exit')));
    expect(confirmed.ok, JSON.stringify(confirmed)).toBe(true);
    expect(await admissionCount(outer)).toBe(0);
  }, 60_000);

  it('a chain two groups long, each named in upper case, lists every group in it', async () => {
    const inner = await orgGroup(all(hostKiosk));
    const middle = await orgGroup(all(ref('in', upper(inner))));
    const outer = await orgGroup(all(osLinux, ref('notEquals', upper(middle))));
    await admit(outer, f.devices[2]!, f.orgId);

    const refused = await save(inner, all(osLinux), person());
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409 } });
    if (refused.ok) return;
    const listed = (refused.refusal.body.changes as Confirmation[]).map((c) => [c.groupId, c.direction]);
    expect(listed).toEqual([[inner, 'exit'], [middle, 'exit'], [outer, 'exit']]);

    const partial = await save(inner, all(osLinux), person(await confirmations([inner, middle], 'exit')));
    expect(partial).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    expect(await admissionCount(outer)).toBe(1);

    const confirmed = await save(inner, all(osLinux), person(await confirmations([inner, middle, outer], 'exit')));
    expect(confirmed.ok, JSON.stringify(confirmed)).toBe(true);
    expect(await admissionCount(outer)).toBe(0);
  }, 60_000);

  it('a rule naming its own group in upper case is refused as a self reference', async () => {
    const g = await orgGroup(all(osLinux));
    const result = await save(g, all(osLinux, ref('in', upper(g))), person());
    expect(result).toMatchObject({ ok: false, refusal: { status: 400 } });
    expect(JSON.stringify(result)).toContain('cannot reference itself');
  }, 60_000);

  it('a cycle closed through an upper-case reference is refused', async () => {
    const a = await orgGroup(all(osLinux));
    const b = await orgGroup(all(ref('in', upper(a))));
    const result = await save(a, all(osLinux, ref('in', upper(b))), person());
    expect(result).toMatchObject({ ok: false, refusal: { status: 400 } });
    expect(JSON.stringify(result)).toContain('membership cycle');
  }, 60_000);
});
