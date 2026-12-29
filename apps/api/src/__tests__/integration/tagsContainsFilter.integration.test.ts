/**
 * `tags contains` against real Postgres as `breeze_app` (#14329): a row
 * matches when at least one of its tags contains the text, ignoring case, with
 * LIKE wildcards taken literally. No tags (empty or NULL) never matches. Run
 * through the device list (`POST /devices/query`, every class), its counts
 * (`POST /devices/query/counts`) and dynamic device group evaluation, which
 * share the filter compiler.
 */
import './setup';
import { getTestDb } from './setup';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import { evaluateGroupMembership, resolveEffectiveGroupMembers } from '../../services/groupMembership';
import { Hono } from 'hono';
import { groupRoutes } from '../../routes/groups';
import { filterRoutes } from '../../routes/filters';
import { deviceRoutes } from '../../routes/devices';
import { groupByName, mfaToken, seedDevice, unique } from './deviceGroupSaveFixtures';
import { setupTestEnvironment } from './db-utils';
import { TAGS_CONTAINS_ACCEPTED, TAGS_CONTAINS_REFUSED } from '../fixtures/tagsContainsValues.fixture';
import {
  insertDevices,
  insertManualAssets,
  insertNetworkAssets,
  listQuery,
  orgCaller,
  partnerCaller,
  rowsOf,
  seedTwoPartners,
  type TwoPartners,
} from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const tagsContains = (value: unknown) =>
  ({ operator: 'AND' as const, conditions: [{ field: 'tags', operator: 'contains', value }] });

type Cls = 'agent' | 'network' | 'manual';
const row = (cls: Cls, id: string) => `${cls}:${id}`;

interface Fleet {
  f: TwoPartners;
  // Agent devices of org A.
  front: string; promo: string; decoy: string; lab: string; empty: string; nullTags: string;
  // Network and manual assets of org A.
  netFront: string; netPromo: string; netDecoy: string; netEmpty: string; netNull: string;
  manFront: string; manPromo: string; manEmpty: string;
  // The same tags in org B (same partner).
  orgBAgent: string; orgBNet: string; orgBMan: string;
}

const SAME_TAGS = ['Front-POS', 'pos%promo', 'lab'];

async function seedFleet(): Promise<Fleet> {
  const f = await seedTwoPartners();
  const a = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
  const b = { orgId: f.p1.orgB, siteId: f.p1.siteB1 };
  const c = { orgId: f.p2.orgC, siteId: f.p2.siteC1 };
  const [front, promo, decoy, lab, empty, nullTags] = await insertDevices([
    { ...a, tags: ['Front-POS', 'lab'] },
    // A NULL element never matches and does not hide the other tags.
    { ...a, tags: [null as unknown as string, 'warehouse', 'pos%promo'] },
    // Matches `pos%p` only if `%` were a wildcard.
    { ...a, tags: ['posXpromo'] },
    { ...a, tags: ['Laptop-LAB'] },
    { ...a, tags: [] },
    { ...a, tags: null },
  ]);
  const [netFront, netPromo, netDecoy, netEmpty, netNull] = await insertNetworkAssets([
    { ...a, tags: ['Front-POS', 'Lab-1'] },
    { ...a, tags: ['pos%promo'] },
    { ...a, tags: ['posXpromo'] },
    { ...a, tags: [] },
    { ...a, tags: null },
  ]);
  // manual_assets.tags is NOT NULL: empty is its only "no tags".
  const [manFront, manPromo, manEmpty] = await insertManualAssets([
    { ...a, tags: ['FRONT-pos'] },
    { ...a, tags: ['POS%PROMO'] },
    { ...a, tags: [] },
  ]);
  const [orgBAgent] = await insertDevices([{ ...b, tags: SAME_TAGS }]);
  const [orgBNet] = await insertNetworkAssets([{ ...b, tags: SAME_TAGS }]);
  const [orgBMan] = await insertManualAssets([{ ...b, tags: SAME_TAGS }]);
  // Another partner's organization: never returned to either caller.
  await insertDevices([{ ...c, tags: SAME_TAGS }]);
  await insertNetworkAssets([{ ...c, tags: SAME_TAGS }]);
  await insertManualAssets([{ ...c, tags: SAME_TAGS }]);
  return {
    f, front: front!, promo: promo!, decoy: decoy!, lab: lab!, empty: empty!, nullTags: nullTags!,
    netFront: netFront!, netPromo: netPromo!, netDecoy: netDecoy!, netEmpty: netEmpty!, netNull: netNull!,
    manFront: manFront!, manPromo: manPromo!, manEmpty: manEmpty!,
    orgBAgent: orgBAgent!, orgBNet: orgBNet!, orgBMan: orgBMan!,
  };
}

/** What each value matches for an org A user, per class, as `class:id` row ids. */
function expectedForOrgA(x: Fleet): Array<{ value: unknown; rows: Record<Cls, string[]> }> {
  return [
    { value: 'pos', rows: { agent: [x.front, x.promo, x.decoy], network: [x.netFront, x.netPromo, x.netDecoy], manual: [x.manFront, x.manPromo] } },
    { value: 'POS%P', rows: { agent: [x.promo], network: [x.netPromo], manual: [x.manPromo] } },
    { value: ['LAB'], rows: { agent: [x.front, x.lab], network: [x.netFront], manual: [] } },
    { value: '', rows: { agent: [x.front, x.promo, x.decoy, x.lab], network: [x.netFront, x.netPromo, x.netDecoy], manual: [x.manFront, x.manPromo] } },
    { value: 'nothing-has-this', rows: { agent: [], network: [], manual: [] } },
  ];
}

const rowSet = (rows: Record<Cls, string[]>, classes: Cls[]) =>
  new Set(classes.flatMap((cls) => rows[cls].map((id) => row(cls, id))));

const CLASSES: Array<{ cls: Cls | 'all'; classes: Cls[] }> = [
  { cls: 'agent', classes: ['agent'] },
  { cls: 'network', classes: ['network'] },
  { cls: 'manual', classes: ['manual'] },
  { cls: 'all', classes: ['agent', 'network', 'manual'] },
];

describe('tags contains (#14329)', () => {
  runDb('device list, every class: any tag containing the text, ignoring case; % is literal; no tags never match; other orgs never returned', async () => {
    const x = await seedFleet();
    const user = await orgCaller(x.f.p1.id, x.f.p1.orgA);
    for (const { cls, classes } of CLASSES) {
      for (const { value, rows } of expectedForOrgA(x)) {
        const page = await rowsOf(await user.post(listQuery({ class: cls, filter: tagsContains(value) })));
        expect(new Set(page.rowIds), `${cls} ${JSON.stringify(value)}`).toEqual(rowSet(rows, classes));
        expect(page.total, `${cls} ${JSON.stringify(value)} total`).toBe(rowSet(rows, classes).size);
      }
    }

    // A partner user sees both of its organizations, never another partner's.
    const partner = await partnerCaller(x.f.p1.id);
    const page = await rowsOf(await partner.post(listQuery({ class: 'all', filter: tagsContains('Pos%') })));
    expect(new Set(page.rowIds)).toEqual(new Set([
      row('agent', x.promo), row('network', x.netPromo), row('manual', x.manPromo),
      row('agent', x.orgBAgent), row('network', x.orgBNet), row('manual', x.orgBMan),
    ]));
  });

  runDb('POST /devices/query/counts, every class: each count is what the list shows', async () => {
    const x = await seedFleet();
    const user = await orgCaller(x.f.p1.id, x.f.p1.orgA);
    const cases = expectedForOrgA(x);
    for (const { cls, classes } of CLASSES) {
      const res = await user.post({
        query: listQuery({ class: cls, pageSize: 25 }),
        counts: cases.map(({ value }, i) => ({ key: `c${i}`, filter: tagsContains(value) })),
      }, '/query/counts');
      if (res.status !== 200) throw new Error(`${cls}: expected 200, got ${res.status}: ${await res.text()}`);
      const { counts } = await res.json() as { counts: Record<string, number> };
      cases.forEach(({ value, rows }, i) => {
        expect(counts[`c${i}`], `${cls} ${JSON.stringify(value)}`).toBe(rowSet(rows, classes).size);
      });
    }

    // Another partner's rows never count; org B counts only for its own partner.
    const partner = await partnerCaller(x.f.p1.id);
    const res = await partner.post({
      query: listQuery({ class: 'all', pageSize: 25 }),
      counts: [{ key: 'promo', filter: tagsContains('POS%P') }],
    }, '/query/counts');
    expect(res.status).toBe(200);
    expect((await res.json() as { counts: Record<string, number> }).counts.promo).toBe(6);
  });

  runDb('device list: an array of several items is a 400, not a 500', async () => {
    const x = await seedFleet();
    const user = await orgCaller(x.f.p1.id, x.f.p1.orgA);
    for (const cls of ['agent', 'network', 'manual', 'all'] as const) {
      const res = await user.post(listQuery({ class: cls, filter: tagsContains(['pos', 'lab']) }));
      expect(res.status, cls).toBe(400);
    }
  });

  runDb('device group evaluation: resolves and materializes the matching devices of the group\'s organization only', async () => {
    const x = await seedFleet();
    const [g] = await getTestDb().insert(deviceGroups).values({
      orgId: x.f.p1.orgA, name: 'POS tagged', type: 'dynamic', filterConditions: tagsContains('pOs'),
    }).returning();

    const resolved = await withSystemDbAccessContext(() => resolveEffectiveGroupMembers(g!, x.f.p1.orgA));
    expect(new Set(resolved.matched)).toEqual(new Set([x.front, x.promo, x.decoy]));

    await withSystemDbAccessContext(() => evaluateGroupMembership(g!.id));
    const rows = await getTestDb().select({ deviceId: deviceGroupMemberships.deviceId })
      .from(deviceGroupMemberships).where(eq(deviceGroupMemberships.groupId, g!.id));
    expect(new Set(rows.map((r) => r.deviceId))).toEqual(new Set([x.front, x.promo, x.decoy]));

    // The literal % narrows to the one device whose tag has it; a one-item list reads as its value.
    for (const value of ['S%P', ['S%P']]) {
      const narrowed = await withSystemDbAccessContext(() => resolveEffectiveGroupMembers({ ...g!, filterConditions: tagsContains(value) }, x.f.p1.orgA));
      expect(new Set(narrowed.matched), JSON.stringify(value)).toEqual(new Set([x.promo]));
    }
    // Several items: the group cannot be evaluated (an error, never a silent empty set).
    await expect(withSystemDbAccessContext(() => resolveEffectiveGroupMembers({ ...g!, filterConditions: tagsContains(['a', 'b']) }, x.f.p1.orgA)))
      .rejects.toMatchObject({ name: 'GroupEvaluationError', reason: 'engine_error' });
  });

  // The value is one text: a string, or a list of exactly one string. Every
  // route that takes a filter refuses any other value with a 400, so none is
  // stored or compiled (one table, shared with filterEngine.tagsContains.test.ts).
  runDb('group save, filter preview, device list and counts: each refused value is a 400; each accepted value is served', async () => {
    const env = await setupTestEnvironment();
    await getTestDb().update(devices).set({ tags: ['Front-POS'] })
      .where(eq(devices.id, await seedDevice(env.organization.id, env.site.id, `pos-${unique('t').slice(-8)}`)));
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
    const routes: Array<{ name: string; send: (value: unknown, name: string) => Promise<Response> }> = [
      { name: 'POST /groups', send: (value, name) => post('/groups', { name, type: 'dynamic', filterConditions: tagsContains(value) }) },
      { name: 'POST /filters/preview', send: (value) => post('/filters/preview', { conditions: tagsContains(value) }) },
      ...(['agent', 'network', 'manual', 'all'] as const).map((cls) => ({
        name: `POST /devices/query (${cls})`, send: (value: unknown) => post('/devices/query', listQuery({ class: cls, filter: tagsContains(value) })),
      })),
      { name: 'POST /devices/query/counts', send: (value) => post('/devices/query/counts', {
        query: listQuery({ class: 'all', pageSize: 25 }), counts: [{ key: 'c', filter: tagsContains(value) }],
      }) },
    ];

    for (const { label, value } of TAGS_CONTAINS_REFUSED) {
      for (const route of routes) {
        const name = unique(`refused ${label}`);
        const res = await route.send(value, name);
        expect(res.status, `${route.name}: ${label}`).toBe(400);
        if (route.name === 'POST /groups') expect(await groupByName(env.organization.id, name), label).toEqual([]);
      }
    }
    for (const { label, value } of TAGS_CONTAINS_ACCEPTED) {
      for (const route of routes) {
        const res = await route.send(value, unique(`accepted ${label}`));
        expect([200, 201], `${route.name}: ${label}: ${res.status}`).toContain(res.status);
      }
    }
  });
});
