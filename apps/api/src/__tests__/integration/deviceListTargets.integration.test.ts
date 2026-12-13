/**
 * `POST /devices/query/targets` (feature #13852 W3a1, contract C7) against
 * real Postgres as `breeze_app`, through the real auth middleware and request
 * RLS context: "select all matching" resolved to the device ids one bulk
 * action may run on, within its cap, with the skipped counts and the fields
 * devices report about themselves that chose the set.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deviceGroupMemberships, deviceGroups } from '../../db/schema';
import {
  insertDevices, insertManualAssets, insertNetworkAssets, listQuery, orgCaller, partnerCaller, seedTwoPartners, type Caller,
} from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface Resolution {
  eligibleIds: string[];
  eligibleCount: number;
  maxTargets: number;
  overCap: boolean;
  blockReason: string | null;
  skipped: Record<string, number>;
  moveFacts?: Array<{ id: string; siteId: string }>;
  deviceReportedFields: string[];
}

async function resolve(caller: Caller, body: Record<string, unknown>): Promise<Resolution> {
  const res = await caller.post(body, '/query/targets');
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return res.json() as Promise<Resolution>;
}

async function preflight(caller: Caller, body: Record<string, unknown>) {
  const res = await caller.post({ ...body, countOnly: true }, '/query/targets');
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return res.json() as Promise<{ counts: Record<string, { eligible: number; overCap: boolean; blockReason: string | null }> }>;
}

const many = (n: number, row: { orgId: string; siteId: string }) => Array.from({ length: n }, () => ({ ...row }));

describe('POST /devices/query/targets: resolution', () => {
  runDb('returns eligible ids for 40 matching agents', async () => {
    const f = await seedTwoPartners();
    const ids = await insertDevices(many(40, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, { query: listQuery(), excluded: [], action: 'run-script' });
    expect(new Set(result.eligibleIds)).toEqual(new Set(ids));
    expect(result).toMatchObject({ eligibleCount: 40, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
  });

  runDb('600 eligible is over the cap: no ids, eligibleCount 600', async () => {
    const f = await seedTwoPartners();
    await insertDevices(many(600, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, { query: listQuery(), action: 'reboot' });
    expect(result).toMatchObject({ eligibleIds: [], eligibleCount: 600, maxTargets: 500, overCap: true });
  });

  runDb('600 selected of which 150 network assets is 450 eligible, not over the cap', async () => {
    const f = await seedTwoPartners();
    const agents = await insertDevices(many(450, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    await insertNetworkAssets(many(150, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, { query: listQuery({ class: 'all' }), action: 'run-script' });
    expect(result).toMatchObject({ eligibleCount: 450, overCap: false, blockReason: null, skipped: { notAgent: 150 } });
    expect(new Set(result.eligibleIds)).toEqual(new Set(agents));
  });

  runDb('a set crossing 500 between preflight and resolution answers overCap at resolution', async () => {
    const f = await seedTwoPartners();
    await insertDevices(many(480, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    const partner = await partnerCaller(f.p1.id);
    const body = { query: listQuery(), excluded: [] };
    expect((await preflight(partner, { ...body, actions: ['reboot'] })).counts.reboot).toEqual({ eligible: 480, overCap: false, blockReason: null });
    await insertDevices(many(30, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    expect(await resolve(partner, { ...body, action: 'reboot' })).toMatchObject({ eligibleIds: [], eligibleCount: 510, overCap: true });
  });

  runDb('network and manual rows are counted under notAgent for run-script', async () => {
    const f = await seedTwoPartners();
    const [agent] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertNetworkAssets(many(2, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    await insertManualAssets(many(3, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    const partner = await partnerCaller(f.p1.id);
    expect(await resolve(partner, { query: listQuery({ class: 'all' }), action: 'run-script' }))
      .toMatchObject({ eligibleIds: [agent], eligibleCount: 1, skipped: { notAgent: 5 } });
  });

  runDb('a manual-only action counts the other classes under notManual', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [manual] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    expect(await resolve(partner, { query: listQuery({ class: 'all' }), action: 'delete-manual' }))
      .toMatchObject({ eligibleIds: [manual], eligibleCount: 1, skipped: { notManual: 1 } });
  });

  runDb('excluded rowIds are skipped and counted', async () => {
    const f = await seedTwoPartners();
    const [keep, drop] = await insertDevices(many(2, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }));
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, {
      query: listQuery({ class: 'all' }),
      // Upper case and a row outside the set are accepted; only matching rows count.
      excluded: [`agent:${drop!.toUpperCase()}`, `network:${net}`, `agent:${randomUUID()}`],
      action: 'reboot',
    });
    expect(result).toMatchObject({ eligibleIds: [keep], eligibleCount: 1, skipped: { excluded: 2 } });
  });

  runDb('decommissioned devices are skipped for reboot', async () => {
    const f = await seedTwoPartners();
    const [live] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertDevices(many(2, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }).map((row) => ({ ...row, status: 'decommissioned' as const })));
    const partner = await partnerCaller(f.p1.id);
    expect(await resolve(partner, { query: listQuery({ includeDecommissioned: true }), action: 'reboot' }))
      .toMatchObject({ eligibleIds: [live], skipped: { decommissioned: 2 } });
  });

  runDb("rows outside an action's statuses are counted under status", async () => {
    const f = await seedTwoPartners();
    const [removed] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' }]);
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'online' }, { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'offline' }]);
    const partner = await partnerCaller(f.p1.id);
    expect(await resolve(partner, { query: listQuery({ includeDecommissioned: true }), action: 'restore' }))
      .toMatchObject({ eligibleIds: [removed], eligibleCount: 1, skipped: { status: 2 } });
  });

  runDb('move-site across two organizations is blocked mixedOrg with no ids', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, { query: listQuery(), action: 'move-site' });
    expect(result).toMatchObject({ eligibleIds: [], eligibleCount: 2, maxTargets: 100, overCap: false, blockReason: 'mixedOrg' });
    expect(result.moveFacts ?? []).toEqual([]);
  });

  runDb("move-site returns moveFacts with each device's site", async () => {
    const f = await seedTwoPartners();
    const [a1] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [a2] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, { query: listQuery({ scope: { orgIds: [f.p1.orgA] } }), action: 'move-site' });
    expect(result.blockReason).toBeNull();
    expect(new Set(result.eligibleIds)).toEqual(new Set([a1, a2]));
    expect(new Set(result.moveFacts!.map((fact) => `${fact.id}@${fact.siteId}`))).toEqual(new Set([`${a1}@${f.p1.siteA1}`, `${a2}@${f.p1.siteA2}`]));
  });

  runDb('nothing eligible is belowMin with no ids', async () => {
    const f = await seedTwoPartners();
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    expect(await resolve(partner, { query: listQuery({ class: 'network' }), action: 'reboot' }))
      .toMatchObject({ eligibleIds: [], eligibleCount: 0, blockReason: 'belowMin', skipped: { notAgent: 1 } });
  });

  runDb("a site-restricted user's targets stay within the allowlist", async () => {
    const f = await seedTwoPartners();
    const [allowed] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA2 }, { orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1 }]);
    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    expect(await resolve(siteUser, { query: listQuery({ class: 'all' }), action: 'reboot' }))
      .toMatchObject({ eligibleIds: [allowed], eligibleCount: 1 });
    const res = await siteUser.post({ query: listQuery({ scope: { siteIds: [f.p1.siteA2] } }), action: 'reboot' }, '/query/targets');
    expect(res.status).toBe(403);
    const noSites = await orgCaller(f.p1.id, f.p1.orgA, []);
    expect(await resolve(noSites, { query: listQuery(), action: 'reboot' })).toMatchObject({ eligibleIds: [], eligibleCount: 0 });
  });

  runDb('a partner-1 user never resolves a partner-2 device', async () => {
    const f = await seedTwoPartners();
    const [own] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'shared-name' }]);
    await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'shared-name' }]);
    const partner = await partnerCaller(f.p1.id);
    expect(await resolve(partner, { query: listQuery({ search: 'shared-name' }), action: 'reboot' }))
      .toMatchObject({ eligibleIds: [own], eligibleCount: 1 });
    expect((await partner.post({ query: listQuery({ scope: { orgIds: [f.p2.orgC] } }), action: 'reboot' }, '/query/targets')).status).toBe(403);
  });
});

describe('POST /devices/query/targets: refusals and preflight', () => {
  runDb('compare is 400 in matching mode, and an unknown action is 400', async () => {
    const f = await seedTwoPartners();
    const partner = await partnerCaller(f.p1.id);
    for (const body of [
      { query: listQuery(), action: 'compare' },
      { query: listQuery(), action: 'link-vm-host' },
      { query: listQuery(), action: 'format-disk' },
      { query: listQuery(), countOnly: true, actions: ['reboot', 'compare'] },
    ]) {
      const res = await partner.post(body, '/query/targets');
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY' });
    }
  });

  runDb('preflight returns counts for every requested action from one read', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    const { counts } = await preflight(partner, { query: listQuery({ class: 'all' }), actions: ['reboot', 'move-site', 'delete-manual'] });
    expect(counts).toEqual({
      reboot: { eligible: 2, overCap: false, blockReason: null },
      'move-site': { eligible: 2, overCap: false, blockReason: 'mixedOrg' },
      'delete-manual': { eligible: 1, overCap: false, blockReason: null },
    });
  });
});

describe('POST /devices/query/targets: device-reported fields', () => {
  async function dynamicGroup(values: { orgId: string | null; partnerId?: string; filterConditions: unknown; filterFieldsUsed: string[] }) {
    const [row] = await getTestDb().insert(deviceGroups)
      .values({ name: `Dynamic ${randomUUID().slice(0, 6)}`, type: 'dynamic', ...values })
      .returning({ id: deviceGroups.id });
    return row!.id;
  }

  runDb('lists software.installed for a software filter and hostname for a search', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    const filtered = await resolve(partner, {
      query: listQuery({ filter: { operator: 'OR', conditions: [
        { field: 'software.installed', operator: 'contains', value: 'Chrome' },
        { field: 'osType', operator: 'equals', value: 'linux' },
      ] } }),
      action: 'run-script',
    });
    expect(filtered.deviceReportedFields).toEqual(['software.installed']);
    const searched = await resolve(partner, { query: listQuery({ search: 'list' }), action: 'run-script' });
    expect(searched.deviceReportedFields).toContain('hostname');
  });

  runDb("lists a referenced dynamic group's stored rule fields, also negated and nested", async () => {
    const f = await seedTwoPartners();
    const [member] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const inner = await dynamicGroup({
      orgId: f.p1.orgA,
      filterConditions: { operator: 'AND', conditions: [{ field: 'lastUser', operator: 'equals', value: 'someone' }] },
      filterFieldsUsed: ['lastUser'],
    });
    const outer = await dynamicGroup({
      orgId: f.p1.orgA,
      filterConditions: { operator: 'AND', conditions: [
        { field: 'software.installed', operator: 'contains', value: 'Agent' },
        { field: 'groupId', operator: 'notIn', value: [inner] },
      ] },
      filterFieldsUsed: ['software.installed', 'groupId'],
    });
    await getTestDb().insert(deviceGroupMemberships).values({ deviceId: member!, groupId: outer, orgId: f.p1.orgA });
    const partner = await partnerCaller(f.p1.id);

    const inScope = await resolve(partner, { query: listQuery({ scope: { groupIds: [outer] } }), action: 'run-script' });
    expect(inScope.eligibleIds).toEqual([member]);
    expect([...inScope.deviceReportedFields].sort()).toEqual(['lastUser', 'software.installed']);

    const negated = await resolve(partner, {
      query: listQuery({ filter: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notIn', value: [outer] }] } }),
      action: 'run-script',
    });
    expect([...negated.deviceReportedFields].sort()).toEqual(['lastUser', 'software.installed']);
  });

  runDb('a server-controlled filter and a static group report no device fields', async () => {
    const f = await seedTwoPartners();
    const [member] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [staticGroup] = await getTestDb().insert(deviceGroups).values({ orgId: f.p1.orgA, name: 'Static' }).returning({ id: deviceGroups.id });
    await getTestDb().insert(deviceGroupMemberships).values({ deviceId: member!, groupId: staticGroup!.id, orgId: f.p1.orgA });
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, {
      query: listQuery({ scope: { groupIds: [staticGroup!.id] }, filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: f.p1.siteA1 }] } }),
      action: 'run-script',
    });
    expect(result).toMatchObject({ eligibleIds: [member], deviceReportedFields: [] });
  });

  runDb('a partner group whose rule the caller may not read contributes group:hidden', async () => {
    const f = await seedTwoPartners();
    const [member] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const wide = await dynamicGroup({
      orgId: null,
      partnerId: f.p1.id,
      filterConditions: { operator: 'AND', conditions: [{ field: 'software.installed', operator: 'contains', value: 'Secret' }] },
      filterFieldsUsed: ['software.installed'],
    });
    await getTestDb().insert(deviceGroupMemberships).values({ deviceId: member!, groupId: wide, orgId: f.p1.orgA });

    const orgUser = await orgCaller(f.p1.id, f.p1.orgA);
    const hidden = await resolve(orgUser, { query: listQuery({ scope: { groupIds: [wide] } }), action: 'run-script' });
    expect(hidden).toMatchObject({ eligibleIds: [member], deviceReportedFields: ['group:hidden'] });

    // The partner reads the rule: its exact fields.
    const partner = await partnerCaller(f.p1.id);
    expect((await resolve(partner, { query: listQuery({ scope: { groupIds: [wide] } }), action: 'run-script' })).deviceReportedFields)
      .toEqual(['software.installed']);
  });
});
