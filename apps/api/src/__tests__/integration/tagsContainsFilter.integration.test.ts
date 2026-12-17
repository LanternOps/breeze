/**
 * `tags contains` against real Postgres as `breeze_app` (#14329): a device
 * matches when at least one of its tags contains the text, ignoring case, with
 * LIKE wildcards taken literally. No tags (empty or NULL) never matches. Run
 * through the device list (`POST /devices/query`) and through dynamic device
 * group evaluation, which share the filter compiler.
 */
import './setup';
import { getTestDb } from './setup';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { deviceGroupMemberships, deviceGroups } from '../../db/schema';
import { evaluateGroupMembership, resolveEffectiveGroupMembers } from '../../services/groupMembership';
import { insertDevices, listQuery, orgCaller, partnerCaller, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const tagsContains = (value: unknown) =>
  ({ operator: 'AND' as const, conditions: [{ field: 'tags', operator: 'contains', value }] });

interface Fleet {
  f: TwoPartners;
  front: string; promo: string; decoy: string; lab: string; empty: string; nullTags: string; orgB: string; foreign: string;
}

async function seedFleet(): Promise<Fleet> {
  const f = await seedTwoPartners();
  const a = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
  const [front, promo, decoy, lab, empty, nullTags] = await insertDevices([
    { ...a, tags: ['Front-POS', 'lab'] },
    { ...a, tags: ['warehouse', 'pos%promo'] },
    // Matches `pos%p` only if `%` were a wildcard.
    { ...a, tags: ['posXpromo'] },
    { ...a, tags: ['Laptop-LAB'] },
    { ...a, tags: [] },
    { ...a, tags: null },
  ]);
  // Same tags in another organization of the same partner, and in another partner's organization.
  const [orgB] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1, tags: ['Front-POS', 'pos%promo', 'lab'] }]);
  const [foreign] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, tags: ['Front-POS', 'pos%promo', 'lab'] }]);
  return { f, front: front!, promo: promo!, decoy: decoy!, lab: lab!, empty: empty!, nullTags: nullTags!, orgB: orgB!, foreign: foreign! };
}

async function listIds(res: Response): Promise<Set<string>> {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const body = await res.json() as { data: Array<{ id: string }> };
  return new Set(body.data.map((row) => row.id));
}

describe('tags contains (#14329)', () => {
  runDb('device list: any tag containing the text, ignoring case; % is literal; no tags never match; other orgs never returned', async () => {
    const x = await seedFleet();
    const user = await orgCaller(x.f.p1.id, x.f.p1.orgA);
    const list = async (value: unknown) => listIds(await user.post(listQuery({ filter: tagsContains(value) })));

    expect(await list('pos')).toEqual(new Set([x.front, x.promo, x.decoy]));
    expect(await list('POS%P')).toEqual(new Set([x.promo]));
    expect(await list(['LAB'])).toEqual(new Set([x.front, x.lab]));
    expect(await list('')).toEqual(new Set([x.front, x.promo, x.decoy, x.lab]));
    expect(await list('nothing-has-this')).toEqual(new Set());

    // A partner user sees its own organizations' devices, never another partner's.
    const partner = await partnerCaller(x.f.p1.id);
    expect(await listIds(await partner.post(listQuery({ filter: tagsContains('Pos%') }))))
      .toEqual(new Set([x.promo, x.orgB]));
  });

  runDb('device list: an array of other than one item is a 400, not a 500', async () => {
    const x = await seedFleet();
    const user = await orgCaller(x.f.p1.id, x.f.p1.orgA);
    for (const value of [[], ['pos', 'lab']]) {
      const res = await user.post(listQuery({ filter: tagsContains(value) }));
      expect(res.status).toBe(400);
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

    // The literal % narrows to the one device whose tag has it.
    const narrowed = await withSystemDbAccessContext(() => resolveEffectiveGroupMembers({ ...g!, filterConditions: tagsContains('S%P') }, x.f.p1.orgA));
    expect(new Set(narrowed.matched)).toEqual(new Set([x.promo]));
  });
});
