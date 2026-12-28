/**
 * One save path for device groups, against real Postgres as `breeze_app`.
 *
 * The REST group routes (`routes/groups.ts`), the legacy `/devices/groups`
 * routes and the assistant's `manage_groups` create and update all save
 * through `services/deviceGroupSave.ts`. Proven here with the real filter
 * engine, real membership evaluation and forced RLS:
 *
 *   1. The assistant and the API store the same rule metadata (the field
 *      list) and the same members for the same input, on create and update.
 *   2. The two rule kinds the API refuses with 400 (an over-long text-match
 *      pattern, a software version value without a numeric start) are
 *      refused by the assistant too, and nothing is stored.
 *   3. Clearing a rule removes the members the rule added; pinned devices
 *      stay. Converting a dynamic group to static does the same. A static
 *      group keeps its hand-added members when its stored rule is cleared.
 *   4. A type change that puts a stored rule into effect checks that rule,
 *      stores its field list and evaluates it, through both route families.
 *   5. A caller bound to specific devices cannot create a group with a rule.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceGroups, devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import {
  BAD_VERSION_RULE, LONG_PATTERN_RULE, WEB_RULE, WINDOWS_RULE, call, groupByName, groupRow, memberOf, members, removals, HAS_DB, runTool, setup, sorted, toolAuth, unique, type Fixture,
} from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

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

/** Every fixture device runs windows; this makes the db host the one that does not, so a non-hostname rule can tell it from the web hosts. */
const NOT_LINUX_RULE = {
  operator: 'AND' as const,
  conditions: [{ field: 'osType', operator: 'notEquals', value: 'linux' }],
};
async function dbHostRunsLinux(f: Fixture) {
  await withSystemDbAccessContext(() => db.update(devices).set({ osType: 'linux' }).where(eq(devices.id, f.db1)));
}

describe('device group save path: assistant and API parity', () => {
  runDb('a create stores the same field list and members through the assistant as through the API', async () => {
    const f = await setup();
    const viaRoute = await call(f, 'POST', '/groups', { name: unique('route web'), type: 'dynamic', filterConditions: WEB_RULE });
    expect(viaRoute.status).toBe(201);
    // The signed-in creator reads it as theirs; the creator id is not on the wire (#13184 W3b).
    expect(viaRoute.body.data.createdByMe).toBe(true);
    expect(viaRoute.body.data).not.toHaveProperty('createdBy');

    const viaTool = await runTool(f.auth, { action: 'create', name: unique('tool web'), type: 'dynamic', filterConditions: WEB_RULE });
    expect(viaTool.error).toBeUndefined();

    const routeRow = await groupRow(viaRoute.body.data.id);
    const toolRow = await groupRow(viaTool.groupId);
    expect(routeRow!.filterFieldsUsed).toEqual(['hostname']);
    expect(toolRow!.filterFieldsUsed).toEqual(routeRow!.filterFieldsUsed);
    expect(await members(routeRow!.id)).toEqual(sorted([f.web1, f.web2]));
    expect(await members(toolRow!.id)).toEqual(await members(routeRow!.id));
  });

  runDb('an update stores the same field list and members through the assistant as through the API', async () => {
    const f = await setup();
    const a = await call(f, 'POST', '/groups', { name: unique('a'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const b = await call(f, 'POST', '/groups', { name: unique('b'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    expect(await members(a.body.data.id)).toEqual(sorted([f.web1, f.web2, f.db1]));

    // The assistant cannot confirm a review change (#13824 A5); this case uses a rule that stays out of review.
    await dbHostRunsLinux(f);

    const viaRoute = await call(f, 'PATCH', `/groups/${a.body.data.id}`, { filterConditions: NOT_LINUX_RULE });
    expect(viaRoute.status).toBe(200);
    const viaTool = await runTool(f.auth, { action: 'update', groupId: b.body.data.id, filterConditions: NOT_LINUX_RULE });
    expect(viaTool.error).toBeUndefined();

    const routeRow = await groupRow(a.body.data.id);
    const toolRow = await groupRow(b.body.data.id);
    expect(routeRow!.filterFieldsUsed).toEqual(['osType']);
    expect(toolRow!.filterFieldsUsed).toEqual(routeRow!.filterFieldsUsed);
    expect(toolRow!.filterConditions).toEqual(routeRow!.filterConditions);
    expect(await members(routeRow!.id)).toEqual(sorted([f.web1, f.web2]));
    expect(await members(toolRow!.id)).toEqual(await members(routeRow!.id));
  });
});

/**
 * The assistant refuses the rule either through the save path (the same
 * details as the API) or, when its own input schema refuses the value first,
 * with that schema's message; nothing is stored either way.
 */
function expectToolRefused(viaTool: Record<string, any>, message: RegExp, toolInputMessage: RegExp | null) {
  expect(viaTool.success).toBeUndefined();
  if (toolInputMessage) {
    expect(String(viaTool.error)).toMatch(toolInputMessage);
    return;
  }
  expect(viaTool.error).toBe('Invalid filter conditions');
  expect((viaTool.details as string[]).join(' ')).toMatch(message);
}

describe('device group save path: rules the API refuses', () => {
  for (const [label, rule, message, toolInputMessage] of [
    ['an over-long text-match pattern', LONG_PATTERN_RULE, /Regex pattern too long/, null],
    ['a software version value without a numeric start', BAD_VERSION_RULE, /software\.version version must start with a number/,
      /A software version must be numbers separated by dots/],
  ] as const) {
    runDb(`${label} is refused on create by the API and by the assistant`, async () => {
      const f = await setup();
      const routeName = unique('route bad');
      const viaRoute = await call(f, 'POST', '/groups', { name: routeName, type: 'dynamic', filterConditions: rule });
      expect(viaRoute.status).toBe(400);
      expect(viaRoute.body.error).toBe('Invalid filter conditions');
      expect(viaRoute.body.details.join(' ')).toMatch(message);

      const toolName = unique('tool bad');
      const viaTool = await runTool(f.auth, { action: 'create', name: toolName, type: 'dynamic', filterConditions: rule });
      expectToolRefused(viaTool, message, toolInputMessage);

      expect(await groupByName(f.env.organization.id, routeName)).toHaveLength(0);
      expect(await groupByName(f.env.organization.id, toolName)).toHaveLength(0);
    });

    runDb(`${label} is refused on update by the API and by the assistant`, async () => {
      const f = await setup();
      const group = await call(f, 'POST', '/groups', { name: unique('g'), type: 'dynamic', filterConditions: WEB_RULE });
      const id = group.body.data.id as string;

      const viaRoute = await call(f, 'PATCH', `/groups/${id}`, { filterConditions: rule });
      expect(viaRoute.status).toBe(400);
      const viaTool = await runTool(f.auth, { action: 'update', groupId: id, filterConditions: rule });
      expectToolRefused(viaTool, message, toolInputMessage);

      const row = await groupRow(id);
      expect(row!.filterConditions).toEqual(WEB_RULE);
      expect(row!.filterFieldsUsed).toEqual(['hostname']);
    });
  }
});

describe('device group save path: clearing a rule', () => {
  async function dynamicGroupWithPins(f: Fixture, rule: unknown = WEB_RULE, initial: (f: Fixture) => string[] = (x) => [x.web1, x.web2]): Promise<string> {
    const group = await call(f, 'POST', '/groups', { name: unique('pins'), type: 'dynamic', filterConditions: rule });
    const id = group.body.data.id as string;
    expect(await members(id)).toEqual(sorted(initial(f)));
    // web1 matched the rule and is now pinned; db1 never matched and is pinned.
    expect((await call(f, 'POST', `/groups/${id}/devices/${f.web1}/pin`)).status).toBe(201);
    expect((await call(f, 'POST', `/groups/${id}/devices/${f.db1}/pin`)).status).toBe(201);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2, f.db1]));
    return id;
  }

  runDb('through the API removes the members the rule added and keeps pinned devices', async () => {
    const f = await setup();
    const id = await dynamicGroupWithPins(f);

    const res = await patchConfirmingReview(f, `/groups/${id}`, { filterConditions: null });
    expect(res.status).toBe(200);
    expect(res.body.data.filterFieldsUsed).toEqual([]);
    expect(res.body.data.deviceCount).toBe(2);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
    expect(await removals(id)).toEqual([{ deviceId: f.web2, reason: 'filter_unmatch' }]);
  });

  runDb('through the assistant removes the members the rule added and keeps pinned devices', async () => {
    const f = await setup();
    // The assistant cannot confirm a review change (#13824 A5); this case uses a rule that stays out of review.
    // Every fixture device runs windows, so the rule adds all three; web1 and db1 are then pinned and web2 is the rule-added row.
    const id = await dynamicGroupWithPins(f, WINDOWS_RULE, (x) => [x.web1, x.web2, x.db1]);

    const res = await runTool(f.auth, { action: 'update', groupId: id, filterConditions: null });
    expect(res.error).toBeUndefined();
    const row = await groupRow(id);
    expect(row!.filterConditions).toBeNull();
    expect(row!.filterFieldsUsed).toEqual([]);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
    expect(await removals(id)).toEqual([{ deviceId: f.web2, reason: 'filter_unmatch' }]);
  });

  runDb('converting a dynamic group to static keeps only its pinned devices', async () => {
    const f = await setup();
    const id = await dynamicGroupWithPins(f);

    const res = await patchConfirmingReview(f, `/groups/${id}`, { type: 'static', filterConditions: null });
    expect(res.status).toBe(200);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
  });

  runDb('a static group keeps its hand-added members when its stored rule is cleared', async () => {
    const f = await setup();
    const group = await call(f, 'POST', '/groups', {
      name: unique('static'), type: 'static', filterConditions: WEB_RULE, deviceIds: [f.web1, f.db1],
    });
    expect(group.status).toBe(201);
    const id = group.body.data.id as string;

    const res = await call(f, 'PATCH', `/groups/${id}`, { filterConditions: null });
    expect(res.status).toBe(200);
    expect(await members(id)).toEqual(sorted([f.web1, f.db1]));
  });
});

describe('device group save path: type changes', () => {
  async function staticGroupWithStoredRule(f: Fixture, rule: unknown): Promise<string> {
    const group = await call(f, 'POST', '/groups', {
      name: unique('dormant'), type: 'static', filterConditions: rule, deviceIds: [f.db1],
    });
    expect(group.status).toBe(201);
    return group.body.data.id as string;
  }

  runDb('a static group made dynamic through the API evaluates its stored rule and stores its fields', async () => {
    const f = await setup();
    const id = await staticGroupWithStoredRule(f, WEB_RULE);

    const res = await patchConfirmingReview(f, `/groups/${id}`, { type: 'dynamic' });
    expect(res.status).toBe(200);
    expect(res.body.data.filterFieldsUsed).toEqual(['hostname']);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2]));
  });

  runDb('a type change refuses a stored rule the save path would refuse', async () => {
    const f = await setup();
    const id = await staticGroupWithStoredRule(f, LONG_PATTERN_RULE);

    const res = await call(f, 'PATCH', `/groups/${id}`, { type: 'dynamic' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid filter conditions');
    expect((await groupRow(id))!.type).toBe('static');
    expect(await members(id)).toEqual([f.db1]);
  });

  runDb('the legacy route keeps the same invariants for a type change', async () => {
    const f = await setup();
    const id = await staticGroupWithStoredRule(f, WEB_RULE);

    const toDynamic = await patchConfirmingReview(f, `/devices/groups/${id}`, { type: 'dynamic' });
    expect(toDynamic.status).toBe(200);
    expect(toDynamic.body.filterFieldsUsed).toEqual(['hostname']);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2]));

    expect((await call(f, 'POST', `/groups/${id}/devices/${f.db1}/pin`)).status).toBe(201);
    const toStatic = await patchConfirmingReview(f, `/devices/groups/${id}`, { type: 'static' });
    expect(toStatic.status).toBe(200);
    expect(await members(id)).toEqual([f.db1]);

    const refused = await staticGroupWithStoredRule(f, LONG_PATTERN_RULE);
    const res = await call(f, 'PATCH', `/devices/groups/${refused}`, { type: 'dynamic' });
    expect(res.status).toBe(400);
    expect((await groupRow(refused))!.type).toBe('static');
  });
});

describe('device group save path: caller scope', () => {
  runDb('a caller bound to specific devices cannot create a group with a rule', async () => {
    const f = await setup();
    const bound = toolAuth(f.env, { allowedDeviceIds: [f.web1] } as Partial<AuthContext>);
    const name = unique('bound');
    const res = await runTool(bound, { action: 'create', name, type: 'dynamic', filterConditions: WEB_RULE });
    expect(res.success).toBeUndefined();
    expect(typeof res.error).toBe('string');
    expect(await groupByName(f.env.organization.id, name)).toHaveLength(0);
  });
});

describe('device group save path: groups that reference the saved group', () => {
  runDb('a group whose rule is membership of another follows that group\'s rule change and rule clear', async () => {
    const f = await setup();
    const child = await call(f, 'POST', '/groups', { name: unique('child'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const parent = await call(f, 'POST', '/groups', { name: unique('parent'), type: 'dynamic', filterConditions: memberOf(child.body.data.id) });
    expect(await members(parent.body.data.id)).toEqual(sorted([f.web1, f.web2, f.db1]));

    // The assistant cannot confirm a review change (#13824 A5); this case uses a rule that stays out of review.
    await dbHostRunsLinux(f);
    expect((await call(f, 'PATCH', `/groups/${child.body.data.id}`, { filterConditions: NOT_LINUX_RULE })).status).toBe(200);
    expect(await members(parent.body.data.id)).toEqual(sorted([f.web1, f.web2]));

    const cleared = await runTool(f.auth, { action: 'update', groupId: child.body.data.id, filterConditions: null });
    expect(cleared.error).toBeUndefined();
    expect(await members(parent.body.data.id)).toEqual([]);
  });

  runDb('a two-level chain follows a change at the bottom', async () => {
    const f = await setup();
    const child = await call(f, 'POST', '/groups', { name: unique('child'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const parent = await call(f, 'POST', '/groups', { name: unique('parent'), type: 'dynamic', filterConditions: memberOf(child.body.data.id) });
    const grandparent = await call(f, 'POST', '/groups', { name: unique('grandparent'), type: 'dynamic', filterConditions: memberOf(parent.body.data.id) });
    expect(await members(grandparent.body.data.id)).toEqual(sorted([f.web1, f.web2, f.db1]));

    // The assistant cannot confirm a review change (#13824 A5); this case uses a rule that stays out of review.
    await dbHostRunsLinux(f);
    const viaTool = await runTool(f.auth, { action: 'update', groupId: child.body.data.id, filterConditions: NOT_LINUX_RULE });
    expect(viaTool.error).toBeUndefined();
    expect(await members(parent.body.data.id)).toEqual(sorted([f.web1, f.web2]));
    expect(await members(grandparent.body.data.id)).toEqual(sorted([f.web1, f.web2]));

    // A type change on the bottom group reaches the chain too.
    expect((await call(f, 'PATCH', `/devices/groups/${child.body.data.id}`, { type: 'static' })).status).toBe(200);
    expect(await members(grandparent.body.data.id)).toEqual([]);
  });

  runDb('a stored reference cycle among the referencing groups does not stop the save', async () => {
    const f = await setup();
    const child = await call(f, 'POST', '/groups', { name: unique('child'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const a = await call(f, 'POST', '/groups', { name: unique('a'), type: 'dynamic', filterConditions: memberOf(child.body.data.id) });
    const b = await call(f, 'POST', '/groups', { name: unique('b'), type: 'dynamic', filterConditions: memberOf(a.body.data.id) });
    // A cycle the save path refuses, written directly as older data may hold one.
    await withSystemDbAccessContext(() => db.update(deviceGroups).set({
      filterConditions: { operator: 'OR', conditions: [
        { field: 'groupId', operator: 'in', value: [child.body.data.id] },
        { field: 'groupId', operator: 'in', value: [b.body.data.id] },
      ] },
    }).where(eq(deviceGroups.id, a.body.data.id)));

    const res = await patchConfirmingReview(f, `/groups/${child.body.data.id}`, { filterConditions: WEB_RULE });
    expect(res.status).toBe(200);
    expect(await members(b.body.data.id)).toEqual(await members(a.body.data.id));
  }, 30_000);
});
