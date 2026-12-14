/**
 * Device group save path: groups whose rules reference the saved group,
 * against real Postgres as `breeze_app`.
 *
 *   1. A referencing group that cannot be evaluated refuses the save with a
 *      409 and a stable code; nothing is written. The message names the
 *      group only for a caller who can see it.
 *   2. A save re-evaluates at most 50 referencing groups: 50 are re-evaluated,
 *      51 refuse the save with a 409 and a stable code; nothing is written.
 *   3. Concurrent saves that share a referencing group both finish (or one is
 *      refused cleanly) and leave the referencing group's members correct.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups } from '../../db/schema';
import {
  WEB_RULE, WINDOWS_RULE, call, groupRow, memberOf, members, HAS_DB, runTool, setup, sorted, toolAuth, unique, type Fixture,
} from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);
import type { AuthContext } from '../../middleware/auth';

const DB_RULE = { operator: 'AND' as const, conditions: [{ field: 'hostname', operator: 'startsWith', value: 'db-' }] };

async function dynamicGroup(f: Fixture, rule: unknown, name = unique('g')): Promise<string> {
  const res = await call(f, 'POST', '/groups', { name, type: 'dynamic', filterConditions: rule });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

/** A PATCH; a 409 asking to confirm a review change is answered once with that confirmation. */
async function patchConfirmingReview(f: Fixture, path: string, body: Record<string, unknown>) {
  const first = await call(f, 'PATCH', path, body);
  if (first.status !== 409 || first.body.code !== 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED') return first;
  const changes = first.body.changes as Array<{ groupId: string; direction: 'enter' | 'exit'; revision: number }>;
  expect(changes.length).toBeGreaterThan(0);
  return call(f, 'PATCH', path, {
    ...body,
    confirmReviewChange: changes.map(({ groupId, direction, revision }) => ({ groupId, direction, revision })),
  });
}

/** Inserts dynamic groups directly, with no evaluation, as many as a test needs. */
async function insertReferencingGroups(f: Fixture, groupId: string, count: number): Promise<string[]> {
  if (count === 0) return [];
  return withSystemDbAccessContext(async () => {
    const inserted = await db.insert(deviceGroups).values(Array.from({ length: count }, (_, i) => ({
      orgId: f.env.organization.id, name: unique(`ref ${i}`), type: 'dynamic' as const,
      filterConditions: memberOf(groupId), filterFieldsUsed: ['groupId'],
    }))).returning({ id: deviceGroups.id });
    return inserted.map((row) => row.id);
  });
}

describe('device group save: a referencing group that cannot be evaluated', () => {
  /** A group whose stored rule references `child` and fails evaluation (an unknown enum value). */
  async function brokenReferencingGroup(f: Fixture, child: string, siteId: string | null): Promise<{ id: string; name: string }> {
    const name = unique('broken ref');
    const id = await withSystemDbAccessContext(async () => {
      const [row] = await db.insert(deviceGroups).values({
        orgId: f.env.organization.id, siteId, name, type: 'dynamic',
        filterConditions: { operator: 'AND', conditions: [
          ...memberOf(child).conditions,
          { field: 'status', operator: 'equals', value: 'not-a-status' },
        ] },
        filterFieldsUsed: ['groupId', 'status'],
      }).returning({ id: deviceGroups.id });
      return row!.id;
    });
    return { id, name };
  }

  runDb('refuses the save through the API with a 409 naming the group, and writes nothing', async () => {
    const f = await setup();
    const child = await dynamicGroup(f, WINDOWS_RULE);
    const healthy = await dynamicGroup(f, memberOf(child));
    const broken = await brokenReferencingGroup(f, child, null);

    const res = await call(f, 'PATCH', `/groups/${child}`, { filterConditions: WEB_RULE });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(ERROR_CODES.GROUP_REFERENCE_EVALUATION_FAILED);
    expect(res.body.error).toContain(broken.name);
    expect(res.body.error).toMatch(/fix or delete/i);

    expect((await groupRow(child))!.filterConditions).toEqual(WINDOWS_RULE);
    expect(await members(child)).toEqual(sorted([f.web1, f.web2, f.db1]));
    expect(await members(healthy)).toEqual(sorted([f.web1, f.web2, f.db1]));
  });

  runDb('refuses the same save through the assistant with the same body', async () => {
    const f = await setup();
    const child = await dynamicGroup(f, WINDOWS_RULE);
    const broken = await brokenReferencingGroup(f, child, null);

    const res = await runTool(f.auth, { action: 'update', groupId: child, filterConditions: WEB_RULE });
    expect(res.success).toBeUndefined();
    expect(res.code).toBe(ERROR_CODES.GROUP_REFERENCE_EVALUATION_FAILED);
    expect(res.error).toContain(broken.name);
    expect((await groupRow(child))!.filterConditions).toEqual(WINDOWS_RULE);
  });

  runDb('does not name a group in a site the caller cannot see', async () => {
    const f = await setup();
    const child = await dynamicGroup(f, WINDOWS_RULE);
    const otherSite = await withSystemDbAccessContext(async () => {
      const { sites } = await import('../../db/schema');
      const [row] = await db.insert(sites).values({ orgId: f.env.organization.id, name: unique('hidden site') })
        .returning({ id: sites.id });
      return row!.id;
    });
    const broken = await brokenReferencingGroup(f, child, otherSite);
    const siteBound = toolAuth(f.env, { canAccessSite: (siteId: string) => siteId !== otherSite } as Partial<AuthContext>);

    const res = await runTool(siteBound, { action: 'update', groupId: child, filterConditions: WEB_RULE });
    expect(res.code).toBe(ERROR_CODES.GROUP_REFERENCE_EVALUATION_FAILED);
    expect(res.error).not.toContain(broken.name);
    expect(res.error).toMatch(/fix or delete/i);
    expect((await groupRow(child))!.filterConditions).toEqual(WINDOWS_RULE);
  });
});

describe('device group save: the referencing-group limit', () => {
  runDb('50 referencing groups are all re-evaluated', async () => {
    const f = await setup();
    const child = await dynamicGroup(f, WINDOWS_RULE);
    const refs = await insertReferencingGroups(f, child, 50);

    const res = await patchConfirmingReview(f, `/groups/${child}`, { filterConditions: WEB_RULE });
    expect(res.status).toBe(200);
    const rows = await withSystemDbAccessContext(() => db.select({ groupId: deviceGroupMemberships.groupId, deviceId: deviceGroupMemberships.deviceId })
      .from(deviceGroupMemberships).where(inArray(deviceGroupMemberships.groupId, refs)));
    expect(rows).toHaveLength(100);
    expect(new Set(rows.map((row) => row.deviceId))).toEqual(new Set([f.web1, f.web2]));
  }, 120_000);

  runDb('51 referencing groups refuse the save with a 409 that gives the limit and not the count', async () => {
    const f = await setup();
    const child = await dynamicGroup(f, WINDOWS_RULE);
    await insertReferencingGroups(f, child, 51);

    const res = await call(f, 'PATCH', `/groups/${child}`, { filterConditions: WEB_RULE });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'More groups reference this group in their rules than one save re-evaluates (limit 50). '
        + 'Remove this group from the rules of some of those groups, then save again.',
      code: ERROR_CODES.GROUP_REFERENCE_LIMIT,
      limit: 50,
    });
    expect(res.body.error).not.toContain('51');
    expect((await groupRow(child))!.filterConditions).toEqual(WINDOWS_RULE);
    expect(await members(child)).toEqual(sorted([f.web1, f.web2, f.db1]));

    const viaTool = await runTool(f.auth, { action: 'update', groupId: child, filterConditions: WEB_RULE });
    expect(viaTool.code).toBe(ERROR_CODES.GROUP_REFERENCE_LIMIT);
    expect(viaTool.limit).toBe(50);
    expect(viaTool).not.toHaveProperty('referencingGroups');
    expect(String(viaTool.error)).not.toContain('51');
  }, 120_000);
});

describe('device group save: concurrent saves sharing a referencing group', () => {
  runDb('both finish or one is refused cleanly, and the shared group ends with the right members', async () => {
    const f = await setup();
    for (let round = 0; round < 6; round++) {
      const a = await dynamicGroup(f, DB_RULE);
      const b = await dynamicGroup(f, DB_RULE);
      const shared = await dynamicGroup(f, { operator: 'OR', conditions: [...memberOf(a).conditions, ...memberOf(b).conditions] });
      // A stale field list and no members on the shared group, as older data may hold.
      await withSystemDbAccessContext(async () => {
        await db.update(deviceGroups).set({ filterFieldsUsed: [] }).where(eq(deviceGroups.id, shared));
        await db.delete(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, shared));
      });

      const [first, second] = await Promise.all([
        call(f, 'PATCH', `/groups/${a}`, { filterConditions: WEB_RULE }),
        call(f, 'PATCH', `/groups/${b}`, { filterConditions: DB_RULE, name: unique('b again') }),
      ]);
      for (const res of [first, second]) {
        expect(res.status === 200 || (res.status >= 400 && res.status < 500), JSON.stringify(res.body)).toBe(true);
        expect(JSON.stringify(res.body)).not.toMatch(/deadlock/i);
      }
      const expected = new Set([...(await members(a)), ...(await members(b))]);
      expect(new Set(await members(shared))).toEqual(expected);
    }
  }, 120_000);
});
