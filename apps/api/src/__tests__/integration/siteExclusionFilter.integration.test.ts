/**
 * `siteId notEquals` / `siteId notIn` against real Postgres as `breeze_app`
 * (#8957): the device list, its counts and dynamic device group evaluation
 * share the filter compiler. `siteId notIn []` would compile to TRUE (every
 * device of the owner), so every route that takes a rule refuses it with a 400.
 */
import './setup';
import { getTestDb } from './setup';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups } from '../../db/schema';
import { evaluateGroupMembership, resolveEffectiveGroupMembers } from '../../services/groupMembership';
import { groupRoutes } from '../../routes/groups';
import { filterRoutes } from '../../routes/filters';
import { deviceRoutes } from '../../routes/devices';
import { createSite, setupTestEnvironment } from './db-utils';
import { groupByName, mfaToken, seedDevice, unique } from './deviceGroupSaveFixtures';
import {
  insertDevices,
  insertManualAssets,
  insertNetworkAssets,
  listQuery,
  orgCaller,
  rowsOf,
  seedTwoPartners,
  type TwoPartners,
} from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const EMPTY_EXCLUSION = 'Choose at least one site to exclude';

const rule = (operator: 'notEquals' | 'notIn', value: unknown) =>
  ({ operator: 'AND' as const, conditions: [{ field: 'siteId', operator, value }] });

interface Fleet {
  f: TwoPartners;
  siteA: string; siteB: string; siteC: string;
  atA: string[]; atB: string[]; atC: string[];
  netAtA: string; manAtC: string;
}

/** One organization with sites A, B and C, two devices each; org B of the same partner holds a decoy. */
async function seedFleet(): Promise<Fleet> {
  const f = await seedTwoPartners();
  const siteA = f.p1.siteA1;
  const siteB = f.p1.siteA2;
  const siteC = (await createSite({ orgId: f.p1.orgA }))!.id;
  const orgId = f.p1.orgA;
  const atA = await insertDevices([{ orgId, siteId: siteA }, { orgId, siteId: siteA }]);
  const atB = await insertDevices([{ orgId, siteId: siteB }, { orgId, siteId: siteB }]);
  const atC = await insertDevices([{ orgId, siteId: siteC }, { orgId, siteId: siteC }]);
  const [netAtA] = await insertNetworkAssets([{ orgId, siteId: siteA }]);
  const [manAtC] = await insertManualAssets([{ orgId, siteId: siteC }]);
  // Another organization of the same partner: never returned to an org A user.
  await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
  return { f, siteA, siteB, siteC, atA, atB, atC, netAtA: netAtA!, manAtC: manAtC! };
}

const agentRows = (ids: string[]) => ids.map((id) => `agent:${id}`);

describe('site exclusion (#8957)', () => {
  runDb('the device list with siteId notIn [A] returns the four B and C devices and total 4', async () => {
    const x = await seedFleet();
    const user = await orgCaller(x.f.p1.id, x.f.p1.orgA);

    const page = await rowsOf(await user.post(listQuery({ filter: rule('notIn', [x.siteA]) })));
    expect(new Set(page.rowIds)).toEqual(new Set(agentRows([...x.atB, ...x.atC])));
    expect(page.total).toBe(4);

    const notEquals = await rowsOf(await user.post(listQuery({ filter: rule('notEquals', x.siteA) })));
    expect(new Set(notEquals.rowIds)).toEqual(new Set(agentRows([...x.atB, ...x.atC])));

    const two = await rowsOf(await user.post(listQuery({ filter: rule('notIn', [x.siteA, x.siteB]) })));
    expect(new Set(two.rowIds)).toEqual(new Set(agentRows(x.atC)));
    expect(two.total).toBe(2);

    // Network and manual assets are excluded on their own site column.
    const all = await rowsOf(await user.post(listQuery({ class: 'all', filter: rule('notIn', [x.siteA]) })));
    expect(new Set(all.rowIds)).toEqual(new Set([...agentRows([...x.atB, ...x.atC]), `manual:${x.manAtC}`]));
    expect(all.rowIds).not.toContain(`network:${x.netAtA}`);
  });

  runDb('a dynamic org group with siteId notEquals A evaluates to the B and C devices', async () => {
    const x = await seedFleet();
    const [g] = await getTestDb().insert(deviceGroups).values({
      orgId: x.f.p1.orgA, name: unique('Not at A'), type: 'dynamic', filterConditions: rule('notEquals', x.siteA),
    }).returning();

    const resolved = await withSystemDbAccessContext(() => resolveEffectiveGroupMembers(g!, x.f.p1.orgA));
    expect(new Set(resolved.matched)).toEqual(new Set([...x.atB, ...x.atC]));

    await withSystemDbAccessContext(() => evaluateGroupMembership(g!.id));
    const rows = await getTestDb().select({ deviceId: deviceGroupMemberships.deviceId })
      .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, g!.id));
    expect(new Set(rows.map((r) => r.deviceId))).toEqual(new Set([...x.atB, ...x.atC]));

    const notIn = await withSystemDbAccessContext(() =>
      resolveEffectiveGroupMembers({ ...g!, filterConditions: rule('notIn', [x.siteA, x.siteC]) }, x.f.p1.orgA));
    expect(new Set(notIn.matched)).toEqual(new Set(x.atB));
  });

  runDb('a caller restricted to sites A and B counts only the two B devices for siteId notIn [A]', async () => {
    const x = await seedFleet();
    const user = await orgCaller(x.f.p1.id, x.f.p1.orgA, [x.siteA, x.siteB]);
    const res = await user.post({
      query: listQuery({ pageSize: 25 }),
      counts: [
        { key: 'notInA', filter: rule('notIn', [x.siteA]) },
        { key: 'notEqualsA', filter: rule('notEquals', x.siteA) },
        // Excluding a site outside the allowlist narrows nothing further.
        { key: 'notInC', filter: rule('notIn', [x.siteC]) },
      ],
    }, '/query/counts');
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
    const { counts } = await res.json() as { counts: Record<string, number> };
    expect(counts).toEqual({ notInA: 2, notEqualsA: 2, notInC: 4 });

    const page = await rowsOf(await user.post(listQuery({ filter: rule('notIn', [x.siteA]) })));
    expect(new Set(page.rowIds)).toEqual(new Set(agentRows(x.atB)));
  });

  runDb('a save with siteId notIn [] is 400 and writes no group row; the preview, list and counts refuse it too', async () => {
    const env = await setupTestEnvironment();
    await seedDevice(env.organization.id, env.site.id, `site-ex-${unique('d').slice(-8)}`);
    const app = new Hono();
    app.route('/groups', groupRoutes);
    app.route('/filters', filterRoutes);
    app.route('/devices', deviceRoutes);
    const token = await mfaToken(env);
    const post = async (path: string, body: unknown): Promise<Response> => app.request(path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const refusedName = unique('Every device');
    const save = await post('/groups', { name: refusedName, type: 'dynamic', filterConditions: rule('notIn', []) });
    expect(save.status).toBe(400);
    expect(JSON.stringify(await save.json())).toContain(EMPTY_EXCLUSION);
    expect(await groupByName(env.organization.id, refusedName)).toEqual([]);

    // A single id where a list belongs is a 400 too, not a compile failure.
    const scalarName = unique('Scalar exclusion');
    const scalar = await post('/groups', { name: scalarName, type: 'dynamic', filterConditions: rule('notIn', env.site.id) });
    expect(scalar.status).toBe(400);
    expect(await groupByName(env.organization.id, scalarName)).toEqual([]);

    const refusals: Array<[string, () => Promise<Response>]> = [
      ['POST /filters/preview', () => post('/filters/preview', { conditions: rule('notIn', []) })],
      ['POST /devices/query', () => post('/devices/query', listQuery({ class: 'all', filter: rule('notIn', []) }))],
      ['POST /devices/query/counts', () => post('/devices/query/counts', {
        query: listQuery({ class: 'all', pageSize: 25 }), counts: [{ key: 'c', filter: rule('notIn', []) }],
      })],
    ];
    for (const [name, send] of refusals) {
      const res = await send();
      expect(res.status, name).toBe(400);
      expect(JSON.stringify(await res.json()), name).toContain(EMPTY_EXCLUSION);
    }

    // The same save naming a site is stored.
    const acceptedName = unique('Not at the main site');
    const accepted = await post('/groups', { name: acceptedName, type: 'dynamic', filterConditions: rule('notIn', [env.site.id]) });
    expect(accepted.status).toBe(201);
    expect(await groupByName(env.organization.id, acceptedName)).toHaveLength(1);
  });
});
