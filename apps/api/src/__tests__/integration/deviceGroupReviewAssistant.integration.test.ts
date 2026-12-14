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
import { HAS_DB, groupRow, runTool, setup, unique, type Fixture } from './deviceGroupSaveFixtures';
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

async function createGroup(f: Fixture, filterConditions: unknown): Promise<string> {
  const created = await runTool(f.auth, { action: 'create', name: unique('Review'), type: 'dynamic', siteId: f.env.site.id, filterConditions });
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
});
