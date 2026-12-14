/**
 * A group save's review changes stay inside the caller's sites (#13824 A3a,
 * contract C7), through `PATCH /groups/:id` against real Postgres as
 * `breeze_app`.
 *
 * A save re-judges the saved group and every group whose rule references it.
 * A site-restricted caller settles a review change only on groups it can read
 * and write through the groups API: when the save would move a referencing
 * group outside its sites into or out of review, the save is refused with
 * 403 GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS, names no group or consumer, and
 * leaves that group's rule, review state and admissions as they were. A
 * caller with access to every site confirms the same change as before.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';

import { db, withSystemDbAccessContext } from '../../db';
import { configPolicyAssignments, configurationPolicies, organizationUsers } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import { createSite } from './db-utils';
import { HAS_DB, call, groupRow, seedDevice, setup, unique, type Fixture } from './deviceGroupSaveFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(HAS_DB);

const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const osWindows = { field: 'osType', operator: 'equals', value: 'windows' };
const hostWeb = { field: 'hostname', operator: 'startsWith', value: 'web-' };
const memberOf = (groupId: string) => ({ field: 'groupId', operator: 'in', value: [groupId] });

async function restrictToSites(f: Fixture, siteIds: string[] | null): Promise<void> {
  await getTestDb().update(organizationUsers).set({ siteIds }).where(and(
    eq(organizationUsers.userId, f.env.user.id),
    eq(organizationUsers.orgId, f.env.organization.id),
  ));
  await clearPermissionCache(f.env.user.id);
}

/** A dynamic group created through the route by a caller with every site. */
async function createGroup(f: Fixture, siteId: string | null, rule: unknown): Promise<string> {
  const res = await call(f, 'POST', '/groups', { name: unique('g'), type: 'dynamic', filterConditions: rule, ...(siteId ? { siteId } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

async function admit(groupId: string, deviceId: string, orgId: string): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, 'admitted', 1)
  `);
}

async function admissionCount(groupId: string): Promise<number> {
  const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM device_group_admissions WHERE group_id = ${groupId}::uuid`);
  return row!.n;
}

async function reviewAudits(groupId: string): Promise<string[]> {
  return Array.from(await getTestDb().execute<{ action: string }>(sql`
    SELECT action FROM audit_logs WHERE resource_id = ${groupId}::uuid
       AND action IN ('device_group.review.entered', 'device_group.review.left', 'device_group.admission.cleared')
  `)).map((row) => row.action);
}

async function attachPolicy(f: Fixture, groupId: string, name: string): Promise<void> {
  const [policy] = await withSystemDbAccessContext(() => db.insert(configurationPolicies)
    .values({ orgId: f.env.organization.id, name, status: 'active' }).returning());
  await withSystemDbAccessContext(() => db.insert(configPolicyAssignments)
    .values({ configPolicyId: policy!.id, level: 'device_group', targetId: groupId, priority: 0 }));
}

type Confirmation = { groupId: string; direction: 'enter' | 'exit'; revision: number };

async function confirmationsFor(groupIds: string[], direction: 'enter' | 'exit'): Promise<Confirmation[]> {
  return Promise.all(groupIds.map(async (groupId) => ({ groupId, direction, revision: (await groupRow(groupId))!.filterRevision })));
}

/**
 * The caller's site holds the saved (inner) group; a second site of the same
 * organization holds a group whose rule references it (outer), with one
 * admitted device and a policy assigned to it.
 */
async function graph(f: Fixture, innerRule: unknown, outerSite: 'other' | 'org-wide' = 'other') {
  const otherSite = (await createSite({ orgId: f.env.organization.id }))!;
  const farDevice = await seedDevice(f.env.organization.id, otherSite.id, `web-far-${randomUUID().slice(0, 6)}`);
  const inner = await createGroup(f, f.env.site.id, innerRule);
  const outer = await createGroup(f, outerSite === 'other' ? otherSite.id : null, all(memberOf(inner)));
  await admit(outer, farDevice, f.env.organization.id);
  const policyName = `Other site policy ${randomUUID().slice(0, 8)}`;
  await attachPolicy(f, outer, policyName);
  return { otherSite, farDevice, inner, outer, policyName };
}

function expectOutsideAccessRefusal(res: { status: number; body: any }, hidden: string[]): void {
  expect(res.status, JSON.stringify(res.body)).toBe(403);
  expect(res.body.code).toBe(ERROR_CODES.GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS);
  expect(res.body.changes).toBeUndefined();
  const text = JSON.stringify(res.body);
  for (const value of hidden) expect(text).not.toContain(value);
}

describe('PATCH /groups/:id review changes and the caller\'s sites', () => {
  runDb('a site-restricted save that would take another site\'s group out of review is refused and keeps its admissions', async () => {
    const f = await setup();
    const g = await graph(f, all(hostWeb));
    const innerBefore = await groupRow(g.inner);
    const outerBefore = await groupRow(g.outer);
    await restrictToSites(f, [f.env.site.id]);

    const res = await call(f, 'PATCH', `/groups/${g.inner}`, { filterConditions: all(osWindows) });
    expectOutsideAccessRefusal(res, [g.outer, g.policyName, g.otherSite.id]);

    // Confirmations naming the other site's group change nothing either.
    const confirmed = await call(f, 'PATCH', `/groups/${g.inner}`, {
      filterConditions: all(osWindows),
      confirmReviewChange: await confirmationsFor([g.inner, g.outer], 'exit'),
    });
    expectOutsideAccessRefusal(confirmed, [g.outer, g.policyName, g.otherSite.id]);

    expect(await admissionCount(g.outer)).toBe(1);
    expect(await groupRow(g.inner)).toEqual(innerBefore);
    expect(await groupRow(g.outer)).toEqual(outerBefore);
    expect(await reviewAudits(g.outer)).toEqual([]);
  }, 60_000);

  runDb('a site-restricted save that would put another site\'s group into review is refused and names nothing', async () => {
    const f = await setup();
    const g = await graph(f, all(osWindows));
    const outerBefore = await groupRow(g.outer);
    await restrictToSites(f, [f.env.site.id]);

    const res = await call(f, 'PATCH', `/groups/${g.inner}`, { filterConditions: all(osWindows, hostWeb) });
    expectOutsideAccessRefusal(res, [g.outer, g.policyName, g.otherSite.id]);

    const confirmed = await call(f, 'PATCH', `/groups/${g.inner}`, {
      filterConditions: all(osWindows, hostWeb),
      confirmReviewChange: await confirmationsFor([g.inner, g.outer], 'enter'),
    });
    expectOutsideAccessRefusal(confirmed, [g.outer, g.policyName, g.otherSite.id]);

    expect(await admissionCount(g.outer)).toBe(1);
    expect(await groupRow(g.outer)).toEqual(outerBefore);
    expect((await groupRow(g.inner))!.filterConditions).toEqual(all(osWindows));
  }, 60_000);

  runDb('an org-wide referencing group is outside a site-restricted caller\'s access too', async () => {
    const f = await setup();
    const g = await graph(f, all(hostWeb), 'org-wide');
    await restrictToSites(f, [f.env.site.id]);

    const res = await call(f, 'PATCH', `/groups/${g.inner}`, {
      filterConditions: all(osWindows),
      confirmReviewChange: await confirmationsFor([g.inner, g.outer], 'exit'),
    });
    expectOutsideAccessRefusal(res, [g.outer, g.policyName]);
    expect(await admissionCount(g.outer)).toBe(1);
  }, 60_000);

  runDb('a site-restricted save whose review changes stay in its sites lists and settles only its own group', async () => {
    const f = await setup();
    // The other site's group uses a device-reported field of its own, so it is
    // reviewed before and after: only the saved group changes.
    const otherSite = (await createSite({ orgId: f.env.organization.id }))!;
    const inner = await createGroup(f, f.env.site.id, all(osWindows));
    const outer = await createGroup(f, otherSite.id, all(memberOf(inner), hostWeb));
    const farDevice = await seedDevice(f.env.organization.id, otherSite.id, `web-far-${randomUUID().slice(0, 6)}`);
    await admit(outer, farDevice, f.env.organization.id);
    const policyName = `Other site policy ${randomUUID().slice(0, 8)}`;
    await attachPolicy(f, outer, policyName);
    await restrictToSites(f, [f.env.site.id]);

    const res = await call(f, 'PATCH', `/groups/${inner}`, { filterConditions: all(osWindows, hostWeb) });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe(ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED);
    expect(res.body.changes.map((c: { groupId: string }) => c.groupId)).toEqual([inner]);
    expect(JSON.stringify(res.body)).not.toContain(outer);
    expect(JSON.stringify(res.body)).not.toContain(policyName);

    const saved = await call(f, 'PATCH', `/groups/${inner}`, {
      filterConditions: all(osWindows, hostWeb),
      confirmReviewChange: await confirmationsFor([inner], 'enter'),
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(await admissionCount(outer)).toBe(1);
  }, 60_000);

  runDb('a caller with every site lists both groups and settles both, as before', async () => {
    const f = await setup();
    const g = await graph(f, all(hostWeb));

    const res = await call(f, 'PATCH', `/groups/${g.inner}`, { filterConditions: all(osWindows) });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe(ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED);
    const changes = res.body.changes as Array<{ groupId: string; direction: string; effect: { consumers: Array<{ name: string }> } }>;
    expect(changes.map((c) => [c.groupId, c.direction])).toEqual([[g.inner, 'exit'], [g.outer, 'exit']]);
    expect(changes[1]!.effect.consumers.map((c) => c.name)).toEqual([g.policyName]);

    const saved = await call(f, 'PATCH', `/groups/${g.inner}`, {
      filterConditions: all(osWindows),
      confirmReviewChange: await confirmationsFor([g.inner, g.outer], 'exit'),
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(await admissionCount(g.outer)).toBe(0);
  }, 60_000);
});
