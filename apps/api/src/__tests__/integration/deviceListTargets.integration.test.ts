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
import { eq } from 'drizzle-orm';
import { DEVICE_BULK_ACTIONS, LOCK_MIN_AGENT_VERSION, lockSkipReason } from '@breeze/shared';
import { deviceGroupMemberships, deviceGroups, softwareInventory } from '../../db/schema';
import { MAX_JUDGED_GROUPS } from '../../services/deviceGroupTargetJudge';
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

describe('POST /devices/query/targets: assets, skip order and preflight agreement', () => {
  runDb("network and manual rows of another partner or outside the site allowlist are never counted or resolved", async () => {
    const f = await seedTwoPartners();
    const [ownManual] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'shared-asset' }]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'shared-asset' }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA2, name: 'shared-asset' }]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'shared-asset' }]);
    await insertManualAssets([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, name: 'shared-asset' }]);
    await insertNetworkAssets([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'shared-asset' }]);
    const query = listQuery({ class: 'all', search: 'shared-asset' });

    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    expect(await resolve(siteUser, { query, action: 'delete-manual' }))
      .toMatchObject({ eligibleIds: [ownManual], eligibleCount: 1, skipped: { notManual: 1 } });
    expect(await resolve(siteUser, { query, action: 'run-script' }))
      .toMatchObject({ eligibleIds: [], eligibleCount: 0, skipped: { notAgent: 2 } });

    const partner = await partnerCaller(f.p1.id);
    const all = await resolve(partner, { query, action: 'delete-manual' });
    expect(all).toMatchObject({ eligibleCount: 2, skipped: { notManual: 2 } });
    expect(all.eligibleIds).toContain(ownManual);
  });

  runDb('a row is counted once, under the first reason that applies: excluded, class, then status', async () => {
    const f = await seedTwoPartners();
    const site = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
    const [excludedDecommissioned] = await insertDevices([{ ...site, status: 'decommissioned' }]);
    const [excludedNetwork] = await insertNetworkAssets([site]);
    await insertNetworkAssets([site]);
    await insertDevices([{ ...site, status: 'decommissioned' }]);
    const [live] = await insertDevices([site]);
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, {
      query: listQuery({ class: 'all', includeDecommissioned: true }),
      excluded: [`agent:${excludedDecommissioned}`, `network:${excludedNetwork}`],
      action: 'reboot',
    });
    expect(result).toMatchObject({ eligibleIds: [live], eligibleCount: 1, skipped: { excluded: 2, notAgent: 1, decommissioned: 1 } });
    const skippedTotal = Object.values(result.skipped).reduce((sum, n) => sum + n, 0);
    expect(skippedTotal + result.eligibleCount).toBe(5);
  });

  runDb('preflight and resolution agree for every action offered on a matching selection', async () => {
    const f = await seedTwoPartners();
    await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'online' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2, status: 'offline' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, status: 'decommissioned' },
    ]);
    const [excluded] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertManualAssets([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const partner = await partnerCaller(f.p1.id);
    // The group decisions are resolved against the group the admission projection names (here: none the caller reviews).
    const include = [{ name: 'admission', args: { groupId: randomUUID() } }];
    const body = { query: listQuery({ class: 'all', includeDecommissioned: true, include }), excluded: [`agent:${excluded}`] };
    const actions = Object.entries(DEVICE_BULK_ACTIONS).filter(([, limits]) => limits.matching).map(([id]) => id);
    expect(actions.length).toBeGreaterThan(5);

    const { counts } = await preflight(partner, { ...body, actions });
    for (const action of actions) {
      const resolved = await resolve(partner, { ...body, action });
      expect(counts[action], action).toEqual({ eligible: resolved.eligibleCount, overCap: resolved.overCap, blockReason: resolved.blockReason });
    }
    expect(counts['move-site']!.blockReason).toBe('mixedOrg');
  });
});

describe('POST /devices/query/targets: group references', () => {
  async function group(orgId: string, rules: unknown, fieldsUsed: string[]) {
    const [row] = await getTestDb().insert(deviceGroups)
      .values({ orgId, name: `G ${randomUUID().slice(0, 6)}`, type: 'dynamic', filterConditions: rules, filterFieldsUsed: fieldsUsed })
      .returning({ id: deviceGroups.id });
    return row!.id;
  }
  const leaf = (field: string, value: unknown = 'x') => ({ field, operator: field === 'groupId' ? 'in' : 'equals', value });
  const rules = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

  runDb('follows three levels and a reference cycle, returning the union of their fields', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const c = await group(f.p1.orgA, rules(leaf('agentVersion')), ['agentVersion']);
    const b = await group(f.p1.orgA, rules(leaf('lastUser'), leaf('groupId', [c])), ['lastUser', 'groupId']);
    const a = await group(f.p1.orgA, rules(leaf('software.installed'), leaf('groupId', [b])), ['software.installed', 'groupId']);
    // c references a: a cycle the walk must stop on.
    await getTestDb().update(deviceGroups)
      .set({ filterConditions: rules(leaf('agentVersion'), leaf('groupId', [a])), filterFieldsUsed: ['agentVersion', 'groupId'] })
      .where(eq(deviceGroups.id, c));
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, {
      query: listQuery({ filter: rules(leaf('groupId', [a]), leaf('osType', 'linux')) }),
      action: 'run-script',
    });
    expect(result.deviceReportedFields).toEqual(['agentVersion', 'lastUser', 'software.installed']);
  });

  runDb("a group outside a site-restricted caller's sites says nothing about itself on targets, query or export", async () => {
    const f = await seedTwoPartners();
    const [member] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'in-site' }]);
    const [offSiteMember] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'off-site' }]);
    const sited = async (siteId: string | null, conditions: unknown[], fieldsUsed: string[]) => {
      const [row] = await getTestDb().insert(deviceGroups)
        .values({ orgId: f.p1.orgA, siteId, name: `G ${randomUUID().slice(0, 6)}`, type: 'dynamic', filterConditions: rules(...conditions), filterFieldsUsed: fieldsUsed })
        .returning({ id: deviceGroups.id });
      return row!.id;
    };
    const offSite = await sited(f.p1.siteA2, [leaf('software.installed', 'Secret')], ['software.installed']);
    const orgWide = await sited(null, [leaf('custom.secret_flag', 'yes')], ['custom.secret_flag']);
    const allowedRef = await sited(f.p1.siteA1, [leaf('agentVersion')], ['agentVersion']);
    const readable = await sited(f.p1.siteA1, [leaf('lastUser'), leaf('groupId', [offSite, orgWide, allowedRef])], ['lastUser', 'groupId']);
    await getTestDb().insert(deviceGroupMemberships).values([
      { deviceId: member!, groupId: readable, orgId: f.p1.orgA },
      { deviceId: offSiteMember!, groupId: offSite, orgId: f.p1.orgA },
    ]);
    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const byReference = listQuery({ scope: { groupIds: [readable] } });

    // Targets: the generic note for the groups outside the caller's sites; exact fields for the rest.
    const viaReference = await resolve(siteUser, { query: byReference, action: 'run-script' });
    expect(viaReference).toMatchObject({ eligibleIds: [member], deviceReportedFields: ['agentVersion', 'group:hidden', 'lastUser'] });
    // The partner reads every rule: all of their fields.
    expect((await resolve(await partnerCaller(f.p1.id), { query: byReference, action: 'run-script' })).deviceReportedFields)
      .toEqual(['agentVersion', 'custom.secret_flag', 'lastUser', 'software.installed']);

    // Query and export: the rows the caller may see, and nothing about the referenced groups.
    const page = await siteUser.post(byReference);
    expect(page.status).toBe(200);
    const pageText = await page.text();
    expect((JSON.parse(pageText) as { data: Array<{ id: string }> }).data.map((row) => row.id)).toEqual([member]);
    const exported = await siteUser.post({ query: byReference, columns: ['hostname'] }, '/query/export');
    expect(exported.status).toBe(200);
    const exportText = await exported.text();
    expect(exportText.split('\n')).toEqual(['"Device","Hostname"', '"in-site","in-site"']);
    for (const text of [pageText, exportText]) {
      for (const secret of [offSite, orgWide, 'software.installed', 'custom.secret_flag', 'off-site']) expect(text).not.toContain(secret);
    }

    // Named directly, either group answers exactly as a group id that does not exist, on all three endpoints.
    const missing = randomUUID();
    for (const [path, extra] of [[undefined, {}], ['/query/export', { columns: ['hostname'] }], ['/query/targets', { action: 'run-script' }]] as const) {
      const send = (id: string) => path === undefined
        ? siteUser.post(listQuery({ scope: { groupIds: [id] } }))
        : siteUser.post({ query: listQuery({ scope: { groupIds: [id] } }), ...extra }, path);
      const absent = await send(missing);
      expect(absent.status).toBe(404);
      const absentBody = await absent.json();
      for (const id of [offSite, orgWide]) {
        const res = await send(id);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual(absentBody);
      }
    }
  });

  runDb(`more than ${MAX_JUDGED_GROUPS} referenced groups reports group:hidden`, async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const ids: string[] = [];
    for (let i = 0; i <= MAX_JUDGED_GROUPS; i++) ids.push(await group(f.p1.orgA, rules(leaf('osType', 'linux')), ['osType']));
    // One request group whose rule names the other 50: 51 groups in all.
    const root = await group(f.p1.orgA, rules(leaf('groupId', ids.slice(1))), ['groupId']);
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, { query: listQuery({ filter: rules(leaf('groupId', [root])) }), action: 'run-script' });
    expect(result.deviceReportedFields).toEqual(['group:hidden']);
  });
});

describe('POST /devices/query/targets: a projection in the query (W4a)', () => {
  const include = [{ name: 'software', args: { name: 'App' } }];
  const installed = { field: 'software.app.installed', operator: 'equals', value: true };

  runDb('a projection filter field chooses the set, assets never match it, and it is listed as device-reported', async () => {
    const f = await seedTwoPartners();
    const [withApp, without] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    await getTestDb().insert(softwareInventory).values({ deviceId: withApp!, orgId: f.p1.orgA, name: 'App', version: '1.0' });
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    const query = listQuery({ class: 'all', include, filter: { operator: 'AND', conditions: [installed] }, sort: { key: 'software.app.version', dir: 'desc' } });

    const result = await resolve(partner, { query, excluded: [], action: 'run-script' });
    expect(result).toMatchObject({ eligibleIds: [withApp], eligibleCount: 1, skipped: {}, deviceReportedFields: ['software.app.installed'] });
    expect(result.eligibleIds).not.toContain(without);
    expect((await preflight(partner, { query, excluded: [], actions: ['run-script', 'delete-manual'] })).counts)
      .toEqual({
        'run-script': { eligible: 1, overCap: false, blockReason: null },
        'delete-manual': { eligible: 0, overCap: false, blockReason: 'belowMin' },
      });
  });

  runDb('a projection field without its projection in include is 400', async () => {
    const f = await seedTwoPartners();
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post({
      query: listQuery({ filter: { operator: 'AND', conditions: [installed] } }), excluded: [], action: 'run-script',
    }, '/query/targets');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 0, 'field'] } });
  });
});

describe('POST /devices/query/targets: Lock counts only devices that can lock (#14375)', () => {
  runDb('a filter over lockable, macOS, old-agent and no-version devices counts and names each reason', async () => {
    const f = await seedTwoPartners();
    const at = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
    const lockable = await insertDevices([
      { ...at, osType: 'windows', agentVersion: LOCK_MIN_AGENT_VERSION },
      { ...at, osType: 'linux', agentVersion: '0.140.2' },
      // A prerelease of the minimum counts as the minimum; whitespace is trimmed.
      { ...at, osType: 'windows', agentVersion: `${LOCK_MIN_AGENT_VERSION}-rc.1` },
      { ...at, osType: 'linux', agentVersion: ` ${LOCK_MIN_AGENT_VERSION}\n` },
    ]);
    await insertDevices([
      { ...at, osType: 'macos', agentVersion: '0.140.0' },
      { ...at, osType: 'macos', agentVersion: '0.100.0' },
      { ...at, osType: 'windows', agentVersion: '0.133.0' },
      { ...at, osType: 'linux', agentVersion: '0.133.0-rc.3' },
      // agent_version is NOT NULL: an agent that reported none is stored empty.
      { ...at, osType: 'windows', agentVersion: '' },
      { ...at, osType: 'windows', agentVersion: 'dev' },
      { ...at, osType: 'linux', agentVersion: 'v0.140.0' },
      { ...at, osType: 'linux', agentVersion: '0.140' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, { query: listQuery(), action: 'lock' });
    expect(new Set(result.eligibleIds)).toEqual(new Set(lockable));
    expect(result).toMatchObject({
      eligibleCount: 4,
      overCap: false,
      skipped: { lockMacos: 2, lockAgentUpgrade: 6 },
    });
    expect(result.skipped.lockOsNotSupported).toBeUndefined();
    // The preflight counts the same devices.
    expect((await preflight(partner, { query: listQuery(), actions: ['lock', 'reboot'] })).counts)
      .toMatchObject({ lock: { eligible: 4 }, reboot: { eligible: 12 } });
  });

  runDb('the SQL rule agrees with the shared rule on every version string', async () => {
    const f = await seedTwoPartners();
    const at = { orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows' as const };
    const versions = [
      LOCK_MIN_AGENT_VERSION, `${LOCK_MIN_AGENT_VERSION}-dev`, `${LOCK_MIN_AGENT_VERSION}-rc.1+x`, '0.134.1', '0.135.0', '1.0.0',
      '00.134.000', '0.134.0.1', '0.133.99', '0.13.400', '10.0.0', '99999999999999999999.0.0', '0.134.0-', '0.134.0-rc 1',
      ' 0.134.0', '0.134.0\t', '\u00a00.134.0', '0.134.0\u00a0', '\ufeff0.134.0', '0.134.0\u2003', '', ' ', 'dev', 'v0.134.0', '0.134', 'O.134.0',
    ];
    const ids = await insertDevices(versions.map((agentVersion) => ({ ...at, agentVersion })));
    const partner = await partnerCaller(f.p1.id);
    const result = await resolve(partner, { query: listQuery(), action: 'lock' });
    const expected = ids.filter((_, i) => lockSkipReason('windows', versions[i]) === null);
    expect(new Set(result.eligibleIds)).toEqual(new Set(expected));
    expect(result.skipped.lockAgentUpgrade ?? 0).toBe(versions.length - expected.length);
  });

  runDb('other actions are not limited by the lock rule', async () => {
    const f = await seedTwoPartners();
    const at = { orgId: f.p1.orgA, siteId: f.p1.siteA1 };
    await insertDevices([{ ...at, osType: 'macos', agentVersion: '0.1.0' }, { ...at, osType: 'windows', agentVersion: '' }]);
    const partner = await partnerCaller(f.p1.id);
    expect(await resolve(partner, { query: listQuery(), action: 'reboot' })).toMatchObject({ eligibleCount: 2, skipped: {} });
  });
});
