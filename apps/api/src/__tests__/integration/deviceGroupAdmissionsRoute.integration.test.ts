/**
 * A person's decisions about a reviewed group's members and the review list
 * (#13824 A3a, contract C6), against real Postgres as `breeze_app` with forced
 * RLS: per-device outcomes, the rows written, the audit rows written in the
 * same transaction, the revision and reviewability checks, a decision racing
 * a device org move, and the states and counts of the review list.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { requestLikeFromSnapshot } from '../../services/auditEvents';
import { decideGroupAdmissions, listGroupAdmissions, type AdmissionGroup } from '../../services/groupAdmissions';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const hostRule = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'kiosk' }] };
const osRule = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] };

function orgContext(orgId: string, userId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId };
}
function partnerContext(partnerId: string, orgIds: string[], userId: string): DbAccessContext {
  return { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId], userId } as DbAccessContext;
}

async function device(orgId: string, siteId: string, hostname: string): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`agent-${randomUUID()}`}, ${hostname}, 'linux', '22.04', 'x86_64', '0.0.0-test', 'online')
    RETURNING id
  `);
  return row!.id;
}

async function group(orgId: string, filter: unknown, fields: string[], siteId: string | null = null): Promise<{ id: string; revision: number }> {
  const [row] = await getTestDb().execute<{ id: string; filter_revision: number }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`review-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(filter)}::jsonb, ${`{${fields.join(',')}}`}::text[])
    RETURNING id, filter_revision
  `);
  return { id: row!.id, revision: row!.filter_revision };
}

async function member(groupId: string, deviceId: string, orgId: string, how: 'rule' | 'pinned' = 'rule') {
  await getTestDb().execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${how === 'rule' ? 'dynamic_rule' : 'manual'}, ${how === 'pinned'})
  `);
}

async function decision(groupId: string, deviceId: string, orgId: string, state: 'admitted' | 'dismissed', kept = false) {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision, kept_at)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1, ${kept ? sql`now()` : sql`NULL`})
  `);
}

async function rows(groupId: string) {
  return Array.from(await getTestDb().execute<{ device_id: string; state: string; decided_by: string | null; kept: boolean; group_revision: number }>(sql`
    SELECT device_id, state::text AS state, decided_by, kept_at IS NOT NULL AS kept, group_revision
      FROM device_group_admissions WHERE group_id = ${groupId}::uuid ORDER BY device_id
  `));
}

async function auditRows(groupId: string) {
  return Array.from(await getTestDb().execute<{ action: string; org_id: string; actor_id: string; details: Record<string, unknown> }>(sql`
    SELECT action, org_id, actor_id, details FROM audit_logs WHERE resource_id = ${groupId}::uuid AND action LIKE 'device_group.admission.%' ORDER BY timestamp
  `));
}

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const otherSite = (await createSite({ orgId: org.id }))!;
  const otherOrgSite = (await createSite({ orgId: otherOrg.id }))!;
  const user = await createUser({ partnerId: partner.id, orgId: org.id, name: 'Reviewer' });
  const orgId = org.id;

  const reviewed = await group(orgId, hostRule, ['hostname']);
  const ordinary = await group(orgId, osRule, ['osType']);
  const d = {
    rule: await device(orgId, site.id, 'kiosk-rule'),
    pinMatch: await device(orgId, site.id, 'kiosk-pinned'),
    pinNoMatch: await device(orgId, site.id, 'office-pinned'),
    admitted: await device(orgId, site.id, 'kiosk-admitted'),
    admittedGone: await device(orgId, site.id, 'office-gone'),
    admittedKept: await device(orgId, site.id, 'office-kept'),
    admittedPinNoMatch: await device(orgId, site.id, 'office-admitted-pinned'),
    dismissed: await device(orgId, site.id, 'kiosk-dismissed'),
    otherSite: await device(orgId, otherSite.id, 'kiosk-other-site'),
    notMember: await device(orgId, site.id, 'office-outside'),
    otherOrg: await device(otherOrg.id, otherOrgSite.id, 'kiosk-other-org'),
  };
  await member(reviewed.id, d.rule, orgId);
  await member(reviewed.id, d.pinMatch, orgId, 'pinned');
  await member(reviewed.id, d.pinNoMatch, orgId, 'pinned');
  await member(reviewed.id, d.admitted, orgId);
  await member(reviewed.id, d.admittedPinNoMatch, orgId, 'pinned');
  await member(reviewed.id, d.dismissed, orgId);
  await member(reviewed.id, d.otherSite, orgId);
  await member(ordinary.id, d.rule, orgId);
  await decision(reviewed.id, d.admitted, orgId, 'admitted');
  await decision(reviewed.id, d.admittedGone, orgId, 'admitted');
  await decision(reviewed.id, d.admittedKept, orgId, 'admitted', true);
  await decision(reviewed.id, d.admittedPinNoMatch, orgId, 'admitted');
  await decision(reviewed.id, d.dismissed, orgId, 'dismissed');

  const [g] = await getTestDb().execute<{ name: string }>(sql`SELECT name FROM device_groups WHERE id = ${reviewed.id}::uuid`);
  const reviewedGroup: AdmissionGroup = { id: reviewed.id, orgId, siteId: null, name: g!.name, type: 'dynamic', filterConditions: hostRule };
  const ordinaryGroup: AdmissionGroup = { id: ordinary.id, orgId, siteId: null, name: 'ordinary', type: 'dynamic', filterConditions: osRule };
  return { partnerId: partner.id, orgId, otherOrgId: otherOrg.id, site, otherSite, user, d, reviewed, reviewedGroup, ordinaryGroup };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

let f: Fixture;
beforeEach(async () => { f = await seed(); });

const caller = (extra: { allowedSiteIds?: string[] | null } = {}) => ({
  userId: f.user.id, userEmail: f.user.email, request: requestLikeFromSnapshot({}), requestId: 'req-test-1', ...extra,
});
const inOrg = <T>(fn: () => Promise<T>) => withDbAccessContext(orgContext(f.orgId, f.user.id), fn);

describe('POST /groups/:id/admissions decisions', () => {
  it('admit writes admitted rows for current members and audits device_group.admission.admitted per org', async () => {
    const result = await inOrg(() => decideGroupAdmissions(f.reviewedGroup,
      { action: 'admit', deviceIds: [f.d.rule, f.d.pinMatch], groupRevision: f.reviewed.revision }, caller()));
    expect(result).toEqual({ ok: true, groupRevision: f.reviewed.revision, results: [
      { deviceId: f.d.rule, outcome: 'ok' }, { deviceId: f.d.pinMatch, outcome: 'ok' },
    ] });
    const written = (await rows(f.reviewed.id)).filter((r) => [f.d.rule, f.d.pinMatch].includes(r.device_id));
    expect(written).toHaveLength(2);
    for (const row of written) expect(row).toMatchObject({ state: 'admitted', decided_by: f.user.id, group_revision: f.reviewed.revision });
    const audit = await auditRows(f.reviewed.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'device_group.admission.admitted', org_id: f.orgId, actor_id: f.user.id });
    expect(audit[0]!.details).toMatchObject({ count: 2, requestId: 'req-test-1', groupRevision: f.reviewed.revision });
    expect([...(audit[0]!.details.deviceIds as string[])].sort()).toEqual([f.d.rule, f.d.pinMatch].sort());
  });

  it('409 GROUP_REVISION_CHANGED when groupRevision is stale; nothing written', async () => {
    const before = await rows(f.reviewed.id);
    const result = await inOrg(() => decideGroupAdmissions(f.reviewedGroup,
      { action: 'admit', deviceIds: [f.d.rule], groupRevision: f.reviewed.revision + 1 }, caller()));
    expect(result).toEqual({ ok: false, refusal: { status: 409, body: expect.objectContaining({ code: 'GROUP_REVISION_CHANGED', currentRevision: f.reviewed.revision }) } });
    expect(await rows(f.reviewed.id)).toEqual(before);
    expect(await auditRows(f.reviewed.id)).toEqual([]);
  });

  it('409 GROUP_NOT_REVIEWED for a group that is not reviewable', async () => {
    const result = await inOrg(() => decideGroupAdmissions(f.ordinaryGroup,
      { action: 'admit', deviceIds: [f.d.rule], groupRevision: 1 }, caller()));
    expect(result).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_NOT_REVIEWED' } } });
    expect(await rows(f.ordinaryGroup.id)).toEqual([]);
  });

  it('answers per id: not_member for a device the group does not hold, no_access outside the caller\'s organizations or sites', async () => {
    const result = await inOrg(() => decideGroupAdmissions(f.reviewedGroup, {
      action: 'admit', deviceIds: [f.d.notMember, f.d.otherOrg, f.d.otherSite, f.d.rule], groupRevision: f.reviewed.revision,
    }, caller({ allowedSiteIds: [f.site.id] })));
    expect(result).toMatchObject({ ok: true, results: [
      { deviceId: f.d.notMember, outcome: 'not_member' },
      // Another organization's device is not visible to an organization session.
      { deviceId: f.d.otherOrg, outcome: 'no_access' },
      { deviceId: f.d.otherSite, outcome: 'no_access' },
      { deviceId: f.d.rule, outcome: 'ok' },
    ] });
    const admitted = (await rows(f.reviewed.id)).map((r) => r.device_id);
    expect(admitted).toContain(f.d.rule);
    expect(admitted).not.toContain(f.d.notMember);
    expect(admitted).not.toContain(f.d.otherSite);
    expect((await auditRows(f.reviewed.id))[0]!.details).toMatchObject({ count: 1 });
  });

  it('a device of another organization the caller can see is not a member of an organization\'s group', async () => {
    const result = await withDbAccessContext(partnerContext(f.partnerId, [f.orgId, f.otherOrgId], f.user.id), () =>
      decideGroupAdmissions(f.reviewedGroup, { action: 'admit', deviceIds: [f.d.otherOrg], groupRevision: f.reviewed.revision }, caller()));
    expect(result).toMatchObject({ ok: true, results: [{ deviceId: f.d.otherOrg, outcome: 'not_member' }] });
    expect(await auditRows(f.reviewed.id)).toEqual([]);
  });

  it('remove deletes the admitted row; dismiss and undismiss toggle dismissed; keep stops offering an unmatched admitted device for removal', async () => {
    const decide = (action: 'admit' | 'remove' | 'dismiss' | 'undismiss' | 'keep', deviceIds: string[]) =>
      inOrg(() => decideGroupAdmissions(f.reviewedGroup, { action, deviceIds, groupRevision: f.reviewed.revision }, caller()));
    const state = async (deviceId: string) => (await rows(f.reviewed.id)).find((r) => r.device_id === deviceId);

    expect(await decide('remove', [f.d.admitted, f.d.rule])).toMatchObject({ results: [
      { deviceId: f.d.admitted, outcome: 'ok' }, { deviceId: f.d.rule, outcome: 'not_admitted' },
    ] });
    expect(await state(f.d.admitted)).toBeUndefined();

    expect(await decide('dismiss', [f.d.rule])).toMatchObject({ results: [{ outcome: 'ok' }] });
    expect(await state(f.d.rule)).toMatchObject({ state: 'dismissed' });
    expect(await decide('undismiss', [f.d.rule, f.d.pinMatch])).toMatchObject({ results: [
      { deviceId: f.d.rule, outcome: 'ok' }, { deviceId: f.d.pinMatch, outcome: 'not_dismissed' },
    ] });
    expect(await state(f.d.rule)).toBeUndefined();

    expect((await inOrg(() => listGroupAdmissions(f.reviewedGroup, { state: 'removal_proposed', limit: 50 }, {}))).data.map((r) => r.id))
      .toContain(f.d.admittedGone);
    expect(await decide('keep', [f.d.admittedGone])).toMatchObject({ results: [{ outcome: 'ok' }] });
    expect(await state(f.d.admittedGone)).toMatchObject({ state: 'admitted', kept: true });
    const after = await inOrg(() => listGroupAdmissions(f.reviewedGroup, { limit: 50 }, {}));
    expect(after.data.find((r) => r.id === f.d.admittedGone)?.admission.state).toBe('admitted');

    // A new admission is no longer kept.
    await decide('admit', [f.d.admittedPinNoMatch]);
    expect(await state(f.d.admittedPinNoMatch)).toMatchObject({ kept: false });

    expect((await auditRows(f.reviewed.id)).map((r) => r.action)).toEqual([
      'device_group.admission.removed', 'device_group.admission.dismissed', 'device_group.admission.undismissed',
      'device_group.admission.kept', 'device_group.admission.admitted',
    ]);
  });

  it('the audit row and the decision commit together: a failed audit write leaves no admission', async () => {
    await getTestDb().execute(sql.raw(`
      CREATE OR REPLACE FUNCTION pg_temp_refuse_admission_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'device_group.admission.admitted' THEN RAISE EXCEPTION 'audit refused for test'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_admission_audit_for_test BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION pg_temp_refuse_admission_audit();
    `));
    try {
      await expect(inOrg(() => decideGroupAdmissions(f.reviewedGroup,
        { action: 'admit', deviceIds: [f.d.rule], groupRevision: f.reviewed.revision }, caller()))).rejects.toThrow();
      expect((await rows(f.reviewed.id)).map((r) => r.device_id)).not.toContain(f.d.rule);
    } finally {
      await getTestDb().execute(sql.raw(`
        DROP TRIGGER IF EXISTS refuse_admission_audit_for_test ON audit_logs;
        DROP FUNCTION IF EXISTS pg_temp_refuse_admission_audit();
      `));
    }
  });

  it('an admit racing a device org move leaves no admission', async () => {
    // A second connection moves the device to another organization and holds
    // its row lock; the decision waits on the device lock, then sees the move.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const mover = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('breeze.scope', 'system', true)`);
      await tx.execute(sql`UPDATE devices SET org_id = ${f.otherOrgId}::uuid, site_id = (SELECT id FROM sites WHERE org_id = ${f.otherOrgId}::uuid LIMIT 1) WHERE id = ${f.d.rule}::uuid`);
      locked();
      await held;
    });
    await isLocked;
    const deciding = inOrg(() => decideGroupAdmissions(f.reviewedGroup,
      { action: 'admit', deviceIds: [f.d.rule], groupRevision: f.reviewed.revision }, caller()));
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await mover;
    const result = await deciding;
    expect(result).toMatchObject({ ok: true, results: [{ deviceId: f.d.rule, outcome: 'no_access' }] });
    const [left] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM device_group_admissions WHERE device_id = ${f.d.rule}::uuid`);
    expect(left!.n).toBe(0);
  });
});

describe('GET /groups/:id/admissions review list', () => {
  it('lists each state with counts; ruleMatches distinguishes pinned_unmatched from removal_proposed', async () => {
    const page = await inOrg(() => listGroupAdmissions(f.reviewedGroup, { limit: 50 }, {}));
    const stateOf = (id: string) => page.data.find((row) => row.id === id)?.admission;
    expect(stateOf(f.d.rule)).toMatchObject({ state: 'proposed', ruleMatches: true, decidedBy: null });
    expect(stateOf(f.d.pinMatch)).toMatchObject({ state: 'proposed', ruleMatches: true });
    expect(stateOf(f.d.pinNoMatch)).toMatchObject({ state: 'pinned_unmatched', ruleMatches: false });
    expect(stateOf(f.d.admitted)).toMatchObject({ state: 'admitted', ruleMatches: true });
    expect(stateOf(f.d.admittedGone)).toMatchObject({ state: 'removal_proposed', ruleMatches: false });
    expect(stateOf(f.d.admittedPinNoMatch)).toMatchObject({ state: 'removal_proposed', ruleMatches: false });
    expect(stateOf(f.d.admittedKept)).toMatchObject({ state: 'admitted', ruleMatches: false });
    expect(stateOf(f.d.dismissed)).toMatchObject({ state: 'dismissed' });
    expect(stateOf(f.d.notMember)).toBeUndefined();
    expect(page.counts).toEqual({ admitted: 2, proposed: 3, removalProposed: 2, dismissed: 1, pinnedUnmatched: 1 });
    expect(page.data.find((row) => row.id === f.d.rule)).toMatchObject({ hostname: 'kiosk-rule', orgId: f.orgId, siteId: f.site.id });
  });

  it('a site-restricted caller sees and counts only devices in its sites', async () => {
    const page = await inOrg(() => listGroupAdmissions(f.reviewedGroup, { limit: 50 }, { allowedSiteIds: [f.site.id] }));
    expect(page.data.map((row) => row.id)).not.toContain(f.d.otherSite);
    expect(page.counts.proposed).toBe(2);
  });

  it('pages one state by device id with a cursor', async () => {
    const first = await inOrg(() => listGroupAdmissions(f.reviewedGroup, { state: 'proposed', limit: 2 }, {}));
    expect(first.data).toHaveLength(2);
    expect(first.nextCursor).toBe(first.data[1]!.id);
    const second = await inOrg(() => listGroupAdmissions(f.reviewedGroup, { state: 'proposed', limit: 2, cursor: first.nextCursor! }, {}));
    expect(second.data).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const all = [...first.data, ...second.data].map((row) => row.id);
    expect(all).toEqual([...all].sort());
    expect(new Set(all)).toEqual(new Set([f.d.rule, f.d.pinMatch, f.d.otherSite]));
  });
});
