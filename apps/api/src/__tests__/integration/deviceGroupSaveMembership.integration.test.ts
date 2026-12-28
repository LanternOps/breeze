/**
 * Device group save path: which members a save keeps, against real Postgres
 * as `breeze_app`.
 *
 *   1. A save removes only the rows a rule added (`added_by = 'dynamic_rule'`):
 *      on a rule clear, on dynamic -> static, and on every save that leaves a
 *      dynamic group with no rule, including a save that changes nothing.
 *      Pinned and hand-added rows stay. static -> dynamic with no rule
 *      removes nothing.
 *   2. Unpinning a device on a dynamic group with no rule removes its row; on
 *      a group with a rule, a device that still matches stays.
 *   3. A stored rule put into effect by a type change gets the checks a new
 *      rule gets (partner-wide group reference, membership cycle), through
 *      both route families.
 *   4. The assistant refuses a rule for a group that is static, and an
 *      update without filterConditions for a dynamic group that has no rule;
 *      with `filterConditions: null` it saves that group with no rule.
 *   5. Conditions with no value (isNull, isNotNull) are accepted.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices, groupMembershipLog } from '../../db/schema';
import {
  WEB_RULE, call, groupRow, memberOf, members, HAS_DB, runTool, setup, sorted, unique, type Fixture,
} from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

type Source = 'manual' | 'dynamic_rule';

/** Writes membership rows as older data or another writer may hold them. */
async function seedRows(f: Fixture, groupId: string, rows: Array<{ deviceId: string; addedBy: Source; isPinned?: boolean }>): Promise<void> {
  await withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values(rows.map((row) => ({
    groupId, deviceId: row.deviceId, orgId: f.env.organization.id, addedBy: row.addedBy, isPinned: row.isPinned ?? false,
  }))));
}

async function rows(groupId: string): Promise<Array<{ deviceId: string; addedBy: string; isPinned: boolean }>> {
  const found = await withSystemDbAccessContext(() => db
    .select({ deviceId: deviceGroupMemberships.deviceId, addedBy: deviceGroupMemberships.addedBy, isPinned: deviceGroupMemberships.isPinned })
    .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, groupId)));
  return found.sort((a, b) => a.deviceId.localeCompare(b.deviceId));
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

/** A dynamic group whose rule added web1 and web2, with web1 pinned and db1 added by hand. */
async function dynamicGroupWithMixedRows(f: Fixture, rule: unknown = WEB_RULE): Promise<string> {
  const group = await call(f, 'POST', '/groups', { name: unique('mixed'), type: 'dynamic', filterConditions: rule });
  expect(group.status).toBe(201);
  const id = group.body.data.id as string;
  expect((await call(f, 'POST', `/groups/${id}/devices/${f.web1}/pin`)).status).toBe(201);
  await seedRows(f, id, [{ deviceId: f.db1, addedBy: 'manual' }]);
  expect(await members(id)).toEqual(sorted([f.web1, f.web2, f.db1]));
  return id;
}

/** A dynamic group with no rule that still holds rows a former rule added. */
async function ruleLessGroupWithLeftovers(f: Fixture): Promise<string> {
  const group = await call(f, 'POST', '/groups', { name: unique('leftovers'), type: 'dynamic' });
  expect(group.status).toBe(201);
  const id = group.body.data.id as string;
  await seedRows(f, id, [
    { deviceId: f.web1, addedBy: 'dynamic_rule' },
    { deviceId: f.web2, addedBy: 'manual', isPinned: true },
    { deviceId: f.db1, addedBy: 'manual' },
  ]);
  return id;
}

const KEPT = (f: Fixture) => sorted([f.web1, f.db1]);

describe('device group save: only rows a rule added are removed', () => {
  runDb('a rule clear through the API keeps pinned and hand-added rows', async () => {
    const f = await setup();
    const id = await dynamicGroupWithMixedRows(f);
    const res = await patchConfirmingReview(f, `/groups/${id}`, { filterConditions: null });
    expect(res.status).toBe(200);
    expect(await members(id)).toEqual(KEPT(f));
  });

  runDb('a rule clear through the assistant keeps pinned and hand-added rows', async () => {
    const f = await setup();
    // The assistant cannot confirm a review change (#13824 A5); this case uses a rule that stays out of review.
    // The db host runs linux, so this rule adds web1 and web2 only, as the hostname rule does.
    await withSystemDbAccessContext(() => db.update(devices).set({ osType: 'linux' }).where(eq(devices.id, f.db1)));
    const id = await dynamicGroupWithMixedRows(f, {
      operator: 'AND' as const,
      conditions: [{ field: 'osType', operator: 'notEquals', value: 'linux' }],
    });
    const res = await runTool(f.auth, { action: 'update', groupId: id, filterConditions: null });
    expect(res.error).toBeUndefined();
    expect(await members(id)).toEqual(KEPT(f));
  });

  runDb('dynamic -> static keeps pinned and hand-added rows, through both route families', async () => {
    const f = await setup();
    const viaRoute = await dynamicGroupWithMixedRows(f);
    expect((await patchConfirmingReview(f, `/groups/${viaRoute}`, { type: 'static' })).status).toBe(200);
    expect(await members(viaRoute)).toEqual(KEPT(f));

    const viaLegacy = await dynamicGroupWithMixedRows(f);
    expect((await patchConfirmingReview(f, `/devices/groups/${viaLegacy}`, { type: 'static' })).status).toBe(200);
    expect(await members(viaLegacy)).toEqual(KEPT(f));
  });

  runDb('static -> dynamic with no rule removes nothing', async () => {
    const f = await setup();
    const group = await call(f, 'POST', '/groups', { name: unique('static'), type: 'static', deviceIds: [f.web1, f.db1] });
    expect(group.status).toBe(201);
    const id = group.body.data.id as string;
    const res = await call(f, 'PATCH', `/groups/${id}`, { type: 'dynamic' });
    expect(res.status).toBe(200);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
  });

  for (const [label, patch] of [
    ['a save that clears an already empty rule', () => ({ filterConditions: null })],
    ['a save that changes only the name', () => ({ name: unique('renamed') })],
    ['a save that sends the edit dialog\'s unchanged fields', () => ({ type: 'dynamic', filterConditions: null })],
  ] as const) {
    runDb(`${label} removes rows a former rule added from a dynamic group with no rule`, async () => {
      const f = await setup();
      const id = await ruleLessGroupWithLeftovers(f);
      const res = await call(f, 'PATCH', `/groups/${id}`, patch());
      expect(res.status).toBe(200);
      expect(await rows(id)).toEqual([
        { deviceId: f.web2, addedBy: 'manual', isPinned: true },
        { deviceId: f.db1, addedBy: 'manual', isPinned: false },
      ].sort((a, b) => a.deviceId.localeCompare(b.deviceId)));
      // Saving again is a no-op.
      expect((await call(f, 'PATCH', `/groups/${id}`, { filterConditions: null })).status).toBe(200);
      expect(await members(id)).toEqual(sorted([f.web2, f.db1]));
    });
  }

});

describe('device group save: the assistant and a dynamic group with no rule', () => {
  /** A dynamic group with no rule holding web1, added by a former rule, and db1, added by hand. */
  async function ruleLessGroup(f: Fixture): Promise<{ id: string; name: string }> {
    const name = unique('no rule');
    const group = await call(f, 'POST', '/groups', { name, type: 'dynamic' });
    expect(group.status).toBe(201);
    const id = group.body.data.id as string;
    await seedRows(f, id, [{ deviceId: f.web1, addedBy: 'dynamic_rule' }, { deviceId: f.db1, addedBy: 'manual' }]);
    return { id, name };
  }

  runDb('an update without filterConditions is refused and changes nothing', async () => {
    const f = await setup();
    const { id, name } = await ruleLessGroup(f);
    const res = await runTool(f.auth, { action: 'update', groupId: id, name: unique('renamed') });
    expect(res.success).toBeUndefined();
    expect(res.error).toMatch(/dynamic and has no rule/);
    expect((await groupRow(id))!.name).toBe(name);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
  });

  runDb('an update with filterConditions null removes the device a rule added and keeps the hand-added one', async () => {
    const f = await setup();
    const { id } = await ruleLessGroup(f);
    const res = await runTool(f.auth, { action: 'update', groupId: id, filterConditions: null });
    expect(res.error).toBeUndefined();
    expect(res.success).toBe(true);
    expect(await members(id)).toEqual([f.db1]);
  });
});

describe('device group unpin', () => {
  runDb('on a dynamic group with no rule removes the row, logged as unpinned', async () => {
    const f = await setup();
    const group = await call(f, 'POST', '/groups', { name: unique('no rule'), type: 'dynamic' });
    const id = group.body.data.id as string;
    expect((await call(f, 'POST', `/groups/${id}/devices/${f.db1}/pin`)).status).toBe(201);
    expect(await members(id)).toEqual([f.db1]);

    expect((await call(f, 'DELETE', `/groups/${id}/devices/${f.db1}/pin`)).status).toBe(200);
    expect(await members(id)).toEqual([]);
    const log = await withSystemDbAccessContext(() => db.select({ action: groupMembershipLog.action, reason: groupMembershipLog.reason })
      .from(groupMembershipLog)
      .where(and(eq(groupMembershipLog.groupId, id), eq(groupMembershipLog.deviceId, f.db1), eq(groupMembershipLog.action, 'removed'))));
    expect(log).toEqual([{ action: 'removed', reason: 'unpinned' }]);
  });

  runDb('on a dynamic group with a rule keeps a device that still matches and removes one that does not', async () => {
    const f = await setup();
    const group = await call(f, 'POST', '/groups', { name: unique('rule'), type: 'dynamic', filterConditions: WEB_RULE });
    const id = group.body.data.id as string;
    expect((await call(f, 'POST', `/groups/${id}/devices/${f.web1}/pin`)).status).toBe(201);
    expect((await call(f, 'POST', `/groups/${id}/devices/${f.db1}/pin`)).status).toBe(201);

    expect((await call(f, 'DELETE', `/groups/${id}/devices/${f.web1}/pin`)).status).toBe(200);
    expect((await call(f, 'DELETE', `/groups/${id}/devices/${f.db1}/pin`)).status).toBe(200);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2]));
  });
});

describe('device group save: a stored rule put into effect by a type change', () => {
  async function partnerOwnedGroup(f: Fixture): Promise<string> {
    return withSystemDbAccessContext(async () => {
      const [row] = await db.insert(deviceGroups).values({
        orgId: null, partnerId: f.env.partner.id, name: unique('partner wide'), type: 'dynamic',
        filterConditions: WEB_RULE, filterFieldsUsed: ['hostname'],
      }).returning({ id: deviceGroups.id });
      return row!.id;
    });
  }

  async function staticGroupStoring(f: Fixture, rule: unknown): Promise<string> {
    const group = await call(f, 'POST', '/groups', { name: unique('dormant'), type: 'static', deviceIds: [f.db1] });
    expect(group.status).toBe(201);
    const id = group.body.data.id as string;
    // Stored as older data may hold it; the save path refuses this rule on create.
    await withSystemDbAccessContext(() => db.update(deviceGroups).set({ filterConditions: rule }).where(eq(deviceGroups.id, id)));
    return id;
  }

  for (const path of ['/groups', '/devices/groups'] as const) {
    runDb(`${path}: a stored rule referencing a partner-wide group is refused`, async () => {
      const f = await setup();
      const partnerGroup = await partnerOwnedGroup(f);
      const id = await staticGroupStoring(f, memberOf(partnerGroup));
      const res = await call(f, 'PATCH', `${path}/${id}`, { type: 'dynamic' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(ERROR_CODES.PARTNER_GROUP_FILTER_UNSUPPORTED);
      expect((await groupRow(id))!.type).toBe('static');
      expect(await members(id)).toEqual([f.db1]);
    });

    runDb(`${path}: a stored rule that closes a membership cycle is refused`, async () => {
      const f = await setup();
      const id = await staticGroupStoring(f, { operator: 'AND', conditions: [] });
      const other = await call(f, 'POST', '/groups', { name: unique('other'), type: 'dynamic', filterConditions: memberOf(id) });
      expect(other.status).toBe(201);
      await withSystemDbAccessContext(() => db.update(deviceGroups)
        .set({ filterConditions: memberOf(other.body.data.id) }).where(eq(deviceGroups.id, id)));

      const res = await call(f, 'PATCH', `${path}/${id}`, { type: 'dynamic' });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toMatch(/membership cycle/);
      expect((await groupRow(id))!.type).toBe('static');
    });
  }
});

describe('device group save: the assistant and static groups', () => {
  runDb('refuses a rule for a static group, and stores nothing', async () => {
    const f = await setup();
    const group = await call(f, 'POST', '/groups', { name: unique('static'), type: 'static', deviceIds: [f.db1] });
    const id = group.body.data.id as string;
    const res = await runTool(f.auth, { action: 'update', groupId: id, filterConditions: WEB_RULE });
    expect(res.success).toBeUndefined();
    expect(res.error).toMatch(/static group has no rule/);
    expect((await groupRow(id))!.filterConditions).toBeNull();
    expect(await members(id)).toEqual([f.db1]);
  });

  runDb('refuses a rule on a static create, and stores nothing', async () => {
    const f = await setup();
    const name = unique('static create');
    const res = await runTool(f.auth, { action: 'create', name, type: 'static', filterConditions: WEB_RULE });
    expect(res.success).toBeUndefined();
    expect(String(res.error)).toMatch(/static group has no rule/);
    const found = await withSystemDbAccessContext(() => db.select({ id: deviceGroups.id }).from(deviceGroups)
      .where(and(eq(deviceGroups.orgId, f.env.organization.id), eq(deviceGroups.name, name))));
    expect(found).toHaveLength(0);
  });
});

describe('device group save: conditions with no value', () => {
  const VALUELESS = {
    operator: 'AND' as const,
    conditions: [{ field: 'hostname', operator: 'isNotNull' }, { field: 'lastUser', operator: 'isNull' }],
  };

  runDb('are accepted through the API and the assistant', async () => {
    const f = await setup();
    const viaRoute = await call(f, 'POST', '/groups', { name: unique('valueless'), type: 'dynamic', filterConditions: VALUELESS });
    expect(viaRoute.status).toBe(201);
    expect(await members(viaRoute.body.data.id)).toEqual(sorted([f.web1, f.web2, f.db1]));

    const viaTool = await runTool(f.auth, { action: 'create', name: unique('valueless tool'), type: 'dynamic', filterConditions: VALUELESS });
    expect(viaTool.error).toBeUndefined();
    expect(await members(viaTool.groupId)).toEqual(sorted([f.web1, f.web2, f.db1]));

    const patched = await call(f, 'PATCH', `/groups/${viaRoute.body.data.id}`, { filterConditions: { operator: 'AND', conditions: [{ field: 'lastUser', operator: 'isNotNull' }] } });
    expect(patched.status).toBe(200);
    expect(await members(viaRoute.body.data.id)).toEqual([]);
  });
});
