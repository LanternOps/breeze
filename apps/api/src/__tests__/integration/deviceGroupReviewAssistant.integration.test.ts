/**
 * The assistant's `manage_groups` and reviewed device groups (#13824 A5),
 * against real Postgres as `breeze_app`: `review_state` reads the review list
 * through the reader the review route uses, an update confirms entering
 * review with the confirmation it was approved with, and an update that
 * would leave review saves nothing and ends no admission.
 */
import './setup';

import { describe, expect, it, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { inArray } from 'drizzle-orm';
import { HAS_DB, groupRow, memberOf, runTool, seedDevice, setup, toolAuth, unique, type Fixture } from './deviceGroupSaveFixtures';
import { createOrganization, createSite } from './db-utils';
import type { AuthContext } from '../../middleware/auth';
import { getTestDb } from './setup';

const KIOSK_RULE = (prefix: string) => ({ operator: 'AND' as const, conditions: [{ field: 'hostname', operator: 'startsWith', value: prefix }] });
const WINDOWS_RULE = { operator: 'AND' as const, conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

async function decide(groupId: string, deviceId: string, orgId: string, state: 'admitted' | 'dismissed') {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}::device_group_admission_state, 1)
  `);
}

async function admissions(groupId: string): Promise<Array<{ device_id: string; state: string }>> {
  return Array.from(await getTestDb().execute<{ device_id: string; state: string }>(sql`
    SELECT device_id, state::text AS state FROM device_group_admissions WHERE group_id = ${groupId}::uuid ORDER BY device_id
  `));
}

async function createGroup(f: Fixture, filterConditions: unknown, auth: AuthContext = f.auth, siteId: string = f.env.site.id): Promise<string> {
  const created = await runTool(auth, { action: 'create', name: unique('Review'), type: 'dynamic', siteId, filterConditions });
  expect(created.success, JSON.stringify(created)).toBe(true);
  return created.groupId as string;
}

describe.runIf(HAS_DB)('manage_groups and reviewed groups (#13824 A5)', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await setup();
  });

  it('review_state answers the counts of every state and a page of each, through the review reader', async () => {
    const groupId = await createGroup(f, KIOSK_RULE('web-'));
    await decide(groupId, f.web1, f.env.organization.id, 'admitted');
    await decide(groupId, f.web2, f.env.organization.id, 'dismissed');

    const all = await runTool(f.auth, { action: 'review_state', groupId });
    expect(all.counts).toEqual({ admitted: 1, proposed: 0, removalProposed: 0, dismissed: 1, pinnedUnmatched: 0 });
    expect(all.groupRevision).toBe((await groupRow(groupId))!.filterRevision);

    const admitted = await runTool(f.auth, { action: 'review_state', groupId, admissionState: 'admitted' });
    expect(admitted.devices.map((d: { id: string; admission: { state: string } }) => [d.id, d.admission.state])).toEqual([[f.web1, 'admitted']]);
    const dismissed = await runTool(f.auth, { action: 'review_state', groupId, admissionState: 'dismissed' });
    expect(dismissed.devices.map((d: { id: string }) => d.id)).toEqual([f.web2]);

    // A device the rule proposes and nobody decided.
    await getTestDb().execute(sql`DELETE FROM device_group_admissions WHERE group_id = ${groupId}::uuid AND device_id = ${f.web2}::uuid`);
    const proposed = await runTool(f.auth, { action: 'review_state', groupId, admissionState: 'proposed', limit: 1 });
    expect(proposed.devices.map((d: { id: string }) => d.id)).toEqual([f.web2]);
    expect(proposed.counts.proposed).toBe(1);
  });

  it('review_state answers GROUP_NOT_REVIEWED for a group whose jobs run on its members', async () => {
    const groupId = await createGroup(f, WINDOWS_RULE);
    expect((await runTool(f.auth, { action: 'review_state', groupId })).code).toBe(ERROR_CODES.GROUP_NOT_REVIEWED);
  });

  it('an update that moves a group into review saves nothing until it is sent with the confirmation it answered', async () => {
    const groupId = await createGroup(f, WINDOWS_RULE);
    const before = (await groupRow(groupId))!;

    const first = await runTool(f.auth, { action: 'update', groupId, filterConditions: KIOSK_RULE('web-') });
    expect(first.code).toBe(ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED);
    expect(first.confirmReviewChange).toEqual([{ groupId, direction: 'enter', revision: before.filterRevision }]);
    expect((await groupRow(groupId))!.filterConditions).toEqual(before.filterConditions);

    const second = await runTool(f.auth, { action: 'update', groupId, filterConditions: KIOSK_RULE('web-'), confirmReviewChange: first.confirmReviewChange });
    expect(second.success, JSON.stringify(second)).toBe(true);
    expect((await runTool(f.auth, { action: 'review_state', groupId })).counts.admitted).toBe(0);
  });

  it('an update that would leave review is refused with REVIEW_EXIT_REQUIRES_PERSON: the rule and the admissions stay', async () => {
    const groupId = await createGroup(f, KIOSK_RULE('web-'));
    await decide(groupId, f.web1, f.env.organization.id, 'admitted');
    const before = (await groupRow(groupId))!;

    const refused = await runTool(f.auth, { action: 'update', groupId, filterConditions: WINDOWS_RULE });
    expect(refused.code, JSON.stringify(refused)).toBe(ERROR_CODES.REVIEW_EXIT_REQUIRES_PERSON);
    expect(refused.groupIds).toEqual([groupId]);

    // A confirmation of leaving is refused by the input check, before the handler runs.
    const forged = await runTool(f.auth, {
      action: 'update', groupId, filterConditions: WINDOWS_RULE,
      confirmReviewChange: [{ groupId, direction: 'exit', revision: before.filterRevision }],
    });
    expect(forged.error).toContain(ERROR_CODES.REVIEW_EXIT_REQUIRES_PERSON);

    const after = (await groupRow(groupId))!;
    expect(after.filterConditions).toEqual(before.filterConditions);
    expect(after.filterRevision).toBe(before.filterRevision);
    expect(await admissions(groupId)).toEqual([{ device_id: f.web1, state: 'admitted' }]);
  });

  it('a stale confirmation saves nothing and says to send the update again without it', async () => {
    const groupId = await createGroup(f, WINDOWS_RULE);
    const first = await runTool(f.auth, { action: 'update', groupId, filterConditions: KIOSK_RULE('web-') });
    expect(first.code).toBe(ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED);
    await getTestDb().execute(sql`UPDATE device_groups SET filter_revision = filter_revision + 1 WHERE id = ${groupId}::uuid`);

    const stale = await runTool(f.auth, { action: 'update', groupId, filterConditions: KIOSK_RULE('web-'), confirmReviewChange: first.confirmReviewChange });
    expect(stale.code, JSON.stringify(stale)).toBe(ERROR_CODES.GROUP_REVISION_CHANGED);
    expect(stale.next).toMatch(/no confirmReviewChange/);
    expect((await groupRow(groupId))!.filterConditions).toEqual(WINDOWS_RULE);
  });

  it('a group whose rule refers to the saved group moves into review only when its own entry is confirmed', async () => {
    const inner = await createGroup(f, WINDOWS_RULE);
    const outer = await createGroup(f, { operator: 'AND', conditions: [memberOf(inner).conditions[0]] });

    const first = await runTool(f.auth, { action: 'update', groupId: inner, filterConditions: KIOSK_RULE('web-') });
    expect(first.code).toBe(ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED);
    const listed = first.confirmReviewChange as Array<{ groupId: string; direction: string; revision: number }>;
    expect(listed.map((c) => [c.groupId, c.direction]).sort()).toEqual([[inner, 'enter'], [outer, 'enter']].sort());

    const innerOnly = await runTool(f.auth, { action: 'update', groupId: inner, filterConditions: KIOSK_RULE('web-'), confirmReviewChange: listed.filter((c) => c.groupId === inner) });
    expect(innerOnly.code).toBe(ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED);
    expect((await groupRow(inner))!.filterConditions).toEqual(WINDOWS_RULE);

    const both = await runTool(f.auth, { action: 'update', groupId: inner, filterConditions: KIOSK_RULE('web-'), confirmReviewChange: listed });
    expect(both.success, JSON.stringify(both)).toBe(true);
    expect([...both.enteredReview].sort()).toEqual([inner, outer].sort());
    expect((await runTool(f.auth, { action: 'review_state', groupId: outer })).counts).toBeDefined();
  });

  it('review_state follows the group read access: another organization\'s group and an org-wide group for a site-restricted caller are not found', async () => {
    const other = await createOrganization({ partnerId: f.env.partner.id });
    const otherSite = await createSite({ orgId: other.id });
    await seedDevice(other.id, otherSite.id, `web-${unique('x').slice(-8)}`);
    const otherAuth = toolAuth(f.env, {
      orgId: other.id, accessibleOrgIds: [other.id],
      orgCondition: (col: any) => inArray(col, [other.id]), canAccessOrg: (id: string) => id === other.id,
    } as Partial<AuthContext>);
    const foreign = await createGroup(f, KIOSK_RULE('web-'), otherAuth, otherSite.id);
    const denied = await runTool(f.auth, { action: 'review_state', groupId: foreign });
    expect(denied).toEqual({ error: 'Group not found or access denied' });

    const orgWide = await runTool(f.auth, { action: 'create', name: unique('Org wide'), type: 'dynamic', filterConditions: KIOSK_RULE('web-') });
    expect(orgWide.success, JSON.stringify(orgWide)).toBe(true);
    const siteRestricted = toolAuth(f.env, { allowedSiteIds: [f.env.site.id], canAccessSite: (s?: string | null) => s === f.env.site.id } as Partial<AuthContext>);
    expect(await runTool(siteRestricted, { action: 'review_state', groupId: orgWide.groupId })).toEqual({ error: 'Group not found or access denied' });

    const siteGroup = await createGroup(f, KIOSK_RULE('web-'));
    const inSite = await runTool(siteRestricted, { action: 'review_state', groupId: siteGroup });
    expect(inSite.counts.proposed).toBe(2);
  });
});
