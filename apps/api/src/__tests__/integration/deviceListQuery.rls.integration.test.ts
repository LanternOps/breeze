/**
 * `POST /devices/query` (feature #13852 W1a) against real Postgres as
 * `breeze_app`, through the real auth middleware and request RLS context:
 * paging, blanks, totals, exclusions, and organization and site scoping.
 */
import './setup';
import { getAppDb, getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, inArray, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { DeviceListQueryInput } from '@breeze/shared';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { customFieldDefinitions, deviceCustomFieldValues, deviceLinkGroups, devices } from '../../db/schema';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import { vmGuestTable } from '../../services/deviceListQuery/rows';
import { deviceListScopeConditions, type DeviceListAuth } from '../../services/deviceListQuery/scope';
import {
  idsOf, insertDevices, insertManualAssets, insertNetworkAssets, listQuery, orgCaller, partnerCaller, rowsOf, seedTwoPartners,
  type DeviceRow,
} from './deviceListQuery.fixtures';
import { deviceGroupMemberships, deviceGroups } from '../../db/schema';

const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('POST /devices/query: paging, totals and exclusions', () => {
  runDb('runs as breeze_app without BYPASSRLS', async () => {
    const roles = await getAppDb().execute(sql`SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(roles[0]).toMatchObject({ role: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  runDb('120 devices with equal lastSeen appear exactly once across pages 1-3 at size 50', async () => {
    const f = await seedTwoPartners();
    const at = new Date('2026-12-01T00:00:00Z');
    const ids = await insertDevices(Array.from({ length: 120 }, () => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, lastSeenAt: at })));
    const partner = await partnerCaller(f.p1.id);
    for (const dir of ['asc', 'desc'] as const) {
      const seen: string[] = [];
      for (const page of [1, 2, 3]) {
        const { ids: pageIds, total } = await idsOf(await partner.post(listQuery({ page, pageSize: 50, sort: { key: 'lastSeen', dir } })));
        expect(total).toBe(120);
        expect(pageIds).toHaveLength(page < 3 ? 50 : 20);
        seen.push(...pageIds);
      }
      expect(seen).toHaveLength(120);
      expect(new Set(seen)).toEqual(new Set(ids));
    }
  });

  runDb('null lastSeen sorts last in both directions', async () => {
    const f = await seedTwoPartners();
    const [older, newer, never] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, lastSeenAt: new Date('2026-01-01T00:00:00Z') },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, lastSeenAt: new Date('2026-06-01T00:00:00Z') },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, lastSeenAt: null },
    ]);
    const partner = await partnerCaller(f.p1.id);
    expect((await idsOf(await partner.post(listQuery({ sort: { key: 'lastSeen', dir: 'asc' } })))).ids).toEqual([older, newer, never]);
    expect((await idsOf(await partner.post(listQuery({ sort: { key: 'lastSeen', dir: 'desc' } })))).ids).toEqual([newer, older, never]);
  });

  runDb('total equals the filtered count, and the natural order is display name, else hostname', async () => {
    const f = await seedTwoPartners();
    const [b, a, c] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'zz-host', displayName: 'Bravo', osType: 'windows' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'alpha', osType: 'windows' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'charlie', osType: 'windows' },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'delta', osType: 'macos' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post(listQuery({
      pageSize: 10,
      filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
    }));
    expect(await idsOf(res)).toEqual({ ids: [a, b, c], total: 3 });
  });

  runDb('the row carries the organization and site names and the page metadata', async () => {
    const f = await seedTwoPartners();
    const [id] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'shape-host', lastSeenAt: new Date('2026-12-01T10:00:00Z') }]);
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post(listQuery({ pageSize: 10, fields: ['disks', 'warranty'] }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pagination).toEqual({ page: 1, pageSize: 10, total: 1 });
    expect(body.appliedSort).toBeNull();
    expect(typeof body.evaluatedAt).toBe('string');
    expect(body.data[0]).toMatchObject({
      rowId: `agent:${id}`, id, class: 'agent', orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'shape-host',
      disks: [], warrantyEndDate: null, warrantyStatus: null, lastSeenAt: '2026-12-01T10:00:00.000Z',
    });
    expect(body.data[0].orgName).toEqual(expect.any(String));
    expect(body.data[0].siteName).toEqual(expect.any(String));
  });

  runDb('a Quick Support device and a parked device are never listed', async () => {
    const f = await seedTwoPartners();
    const [managed] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [ephemeral] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, isEphemeral: true }]);
    // A device enters the holding organization only through enrollment admission.
    const parked = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
      await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'parked',
        status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
    });
    const partner = await partnerCaller(f.p1.id);
    const { ids, total } = await idsOf(await partner.post(listQuery({ includeDecommissioned: true })));
    expect(ids).toEqual([managed]);
    expect(total).toBe(1);
    expect(ids).not.toContain(ephemeral);
    expect(ids).not.toContain(parked);
  });

  runDb('a Quick Support or parked device stays out under an OR filter and a search that both match it', async () => {
    const f = await seedTwoPartners();
    const [managed, ephemeral] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'match-managed' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'match-ephemeral', isEphemeral: true },
    ]);
    const parked = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
      await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'match-parked',
        status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
    });
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post(listQuery({
      search: 'match',
      filter: { operator: 'OR', conditions: [
        { field: 'hostname', operator: 'contains', value: 'match' },
        { field: 'osType', operator: 'equals', value: 'linux' },
      ] },
    }));
    expect(await idsOf(res)).toEqual({ ids: [managed], total: 1 });
    expect(ephemeral).toBeDefined();
  });

  runDb('a filter value Postgres refuses for its field is 400, not 500', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    for (const condition of [
      { field: 'siteId', operator: 'equals', value: 'not-a-uuid' },
      { field: 'hostname', operator: 'matches', value: '(' },
    ]) {
      const res = await partner.post(listQuery({ filter: { operator: 'AND', conditions: [condition] } }));
      expect(res.status, JSON.stringify(condition)).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY' });
    }
  });

  runDb('decommissioned only with includeDecommissioned', async () => {
    const f = await seedTwoPartners();
    const [live, retired] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    expect((await idsOf(await partner.post(listQuery()))).ids).toEqual([live]);
    expect(new Set((await idsOf(await partner.post(listQuery({ includeDecommissioned: true })))).ids)).toEqual(new Set([live, retired]));
  });
});

describe('POST /devices/query: organization and site scoping', () => {
  runDb('a partner-1 user sees no partner-2 device through any filter, sort, search or include', async () => {
    const f = await seedTwoPartners();
    const own = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'web-own', lastUser: 'web-user' }]);
    const foreign = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'web-foreign', lastUser: 'web-user' }]);
    const partner = await partnerCaller(f.p1.id);
    const bodies = [
      listQuery(),
      listQuery({ search: 'web' }),
      listQuery({ sort: { key: 'organization', dir: 'desc' } }),
      listQuery({ sort: { key: 'lanIp', dir: 'asc' } }),
      listQuery({ filter: { operator: 'OR', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }, { field: 'lastUser', operator: 'equals', value: 'web-user' }] } }),
      listQuery({ includeDecommissioned: true, fields: ['disks', 'warranty'] }),
    ];
    for (const body of bodies) {
      const { ids, total } = await idsOf(await partner.post(body));
      expect(ids).toEqual(own);
      expect(total).toBe(1);
      expect(ids).not.toContain(foreign[0]);
    }
  });

  runDb('scope.orgIds naming a partner-2 org is 403', async () => {
    const f = await seedTwoPartners();
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post(listQuery({ scope: { orgIds: [f.p2.orgC] } }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ACCESS_DENIED' });
  });

  runDb('an org-scoped user naming a sibling org is 403', async () => {
    const f = await seedTwoPartners();
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    const res = await user.post(listQuery({ scope: { orgIds: [f.p1.orgB] } }));
    expect(res.status).toBe(403);
  });

  runDb('an org-scoped token sees only its org with no scope given', async () => {
    const f = await seedTwoPartners();
    const inA = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA);
    const { ids, total } = await idsOf(await user.post(listQuery()));
    expect(new Set(ids)).toEqual(new Set(inA));
    expect(total).toBe(2);
  });

  runDb('a site-restricted user sees only allowed sites, and a site outside the allowlist is 403', async () => {
    const f = await seedTwoPartners();
    const [allowed] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    expect(await idsOf(await user.post(listQuery({ search: 'list' })))).toEqual({ ids: [allowed], total: 1 });
    const denied = await user.post(listQuery({ scope: { siteIds: [f.p1.siteA2] } }));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'ACCESS_DENIED' });
  });

  runDb('an empty site allowlist returns zero rows and total 0', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    const user = await orgCaller(f.p1.id, f.p1.orgA, []);
    expect(await idsOf(await user.post(listQuery()))).toEqual({ ids: [], total: 0 });
  });

  runDb("an unrestricted caller's scope.siteIds narrows the result", async () => {
    const f = await seedTwoPartners();
    const [inA2] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const partner = await partnerCaller(f.p1.id);
    expect(await idsOf(await partner.post(listQuery({ scope: { siteIds: [f.p1.siteA2] } })))).toEqual({ ids: [inA2], total: 1 });
  });

  runDb('a partner user with organization access none lists nothing', async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id, 'none');
    expect(await idsOf(await partner.post(listQuery()))).toEqual({ ids: [], total: 0 });
  });
});

describe('POST /devices/query: custom field sort', () => {
  async function defineNumberField(orgId: string, fieldKey: string) {
    const [definition] = await getTestDb().insert(customFieldDefinitions)
      .values({ orgId, fieldKey, name: `Field ${fieldKey}`, type: 'number' })
      .returning();
    return definition!;
  }

  runDb('sorts by a number custom field; a device without a value, or valued only by another org\'s definition, sorts as blank', async () => {
    const f = await seedTwoPartners();
    const key = `cost_${randomUUID().slice(0, 6).replace(/-/g, '')}`;
    const [cheap, dear, none] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    const [otherOrgDevice] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const defA = await defineNumberField(f.p1.orgA, key);
    await getTestDb().insert(deviceCustomFieldValues).values([
      { orgId: f.p1.orgA, deviceId: cheap!, definitionId: defA.id, fieldKey: key, valueNumber: 9, source: 'manual' },
      { orgId: f.p1.orgA, deviceId: dear!, definitionId: defA.id, fieldKey: key, valueNumber: 100, source: 'manual' },
    ]);
    // A partner user lists both organizations; org B never defined the key.
    const partner = await partnerCaller(f.p1.id);
    for (const dir of ['desc', 'asc'] as const) {
      const { ids } = await idsOf(await partner.post(listQuery({ sort: { key: `custom.${key}`, dir } })));
      expect(ids.slice(0, 2)).toEqual(dir === 'desc' ? [dear, cheap] : [cheap, dear]);
      expect(new Set(ids.slice(2))).toEqual(new Set([none, otherOrgDevice]));
    }
  });
});

describe('POST /devices/query: JIT compilation never spends the statement budget', () => {
  // On a server with JIT support, a statement whose estimated cost passes
  // jit_above_cost is compiled before it runs, and that time counts toward the
  // 500 ms statement_timeout. The page statement with `disks` and `warranty`
  // was estimated at about 1.4M on tables without statistics (CI truncates
  // them between tests), so it was compiled with inlining and optimization:
  // 103 functions, 1.2 to 2.0 s, for a read that runs in under 1 ms. Setting
  // every JIT threshold to 0 puts any statement where that one was.
  runDb('the page and the total are read with JIT off, under every JIT threshold', async () => {
    const f = await seedTwoPartners();
    const [id] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'jit-host' }]);
    const orgIds = [f.p1.orgA, f.p1.orgB];
    const auth = {
      scope: 'partner',
      orgId: null,
      partnerId: f.p1.id,
      partnerOrgAccess: 'all',
      accessibleOrgIds: orgIds,
      canAccessOrg: (orgId: string) => orgIds.includes(orgId),
      orgCondition: (column: PgColumn) => inArray(column, orgIds),
    } as DeviceListAuth;
    const query = listQuery({ pageSize: 10, fields: ['disks', 'warranty'] }) as DeviceListQueryInput;

    const outcome = await runOutsideDbContext(() => withDbAccessContext(
      { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [f.p1.id], userId: null },
      async () => {
        await db.execute(sql`SELECT set_config('jit', 'on', true), set_config('jit_above_cost', '0', true),
          set_config('jit_inline_above_cost', '0', true), set_config('jit_optimize_above_cost', '0', true)`);
        const page = await runDeviceListQuery(auth, undefined, query).catch((error: unknown) => error);
        const [row] = await db.execute(sql`SELECT current_setting('jit') AS jit`) as unknown as Array<{ jit: string }>;
        return { page, jit: row!.jit };
      },
    ));

    expect(outcome.page).toMatchObject({ data: [{ id, disks: [], warrantyStatus: null }], pagination: { total: 1 } });
    expect(outcome.jit).toBe('off');
  });
});

describe('POST /devices/query: network and manual asset classes (W3a1)', () => {
  runDb("class 'all' pages agents, network assets and manual assets in one order with one total", async () => {
    const f = await seedTwoPartners();
    const agents = await insertDevices(Array.from({ length: 4 }, (_, i) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `mix-b${i}` })));
    const network = await insertNetworkAssets(Array.from({ length: 4 }, (_, i) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `mix-a${i}` })));
    const manual = await insertManualAssets(Array.from({ length: 4 }, (_, i) => ({ orgId: f.p1.orgB, siteId: f.p1.siteB1, name: `mix-c${i}` })));
    const partner = await partnerCaller(f.p1.id);

    const first = await rowsOf(await partner.post(listQuery({ class: 'all', pageSize: 10, page: 1 })));
    const second = await rowsOf(await partner.post(listQuery({ class: 'all', pageSize: 10, page: 2 })));
    expect(first.total).toBe(12);
    expect(second.total).toBe(12);
    expect(first.rowIds).toEqual([
      ...network.map((id) => `network:${id}`),
      ...agents.map((id) => `agent:${id}`),
      ...manual.slice(0, 2).map((id) => `manual:${id}`),
    ]);
    expect(second.rowIds).toEqual(manual.slice(2).map((id) => `manual:${id}`));
  });

  runDb('row ids are class:id and unique, also when two classes share an id', async () => {
    const f = await seedTwoPartners();
    const shared = randomUUID();
    await insertNetworkAssets([{ id: shared, orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertManualAssets([{ id: shared, orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post(listQuery({ class: 'all' }));
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<{ rowId: string; id: string; class: string }> };
    expect(body.data.map((row) => row.rowId).sort()).toEqual([`manual:${shared}`, `network:${shared}`]);
    for (const row of body.data) expect(row.rowId).toBe(`${row.class}:${row.id}`);
  });

  runDb('network branch lists only approved, unlinked assets', async () => {
    const f = await seedTwoPartners();
    const [agent] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [approved] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertNetworkAssets([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, approvalStatus: 'pending' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, approvalStatus: 'dismissed' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, linkedDeviceId: agent },
    ]);
    const partner = await partnerCaller(f.p1.id);
    expect(await rowsOf(await partner.post(listQuery({ class: 'network' })))).toMatchObject({ rowIds: [`network:${approved}`], total: 1 });
  });

  runDb('manual branch lists only non-retired, unlinked assets', async () => {
    const f = await seedTwoPartners();
    const [agent] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [asset] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, approvalStatus: 'pending' }]);
    const [active] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertManualAssets([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, retiredAt: new Date() },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, linkedDeviceId: agent },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, linkedDiscoveredAssetId: asset },
    ]);
    const partner = await partnerCaller(f.p1.id);
    expect(await rowsOf(await partner.post(listQuery({ class: 'manual' })))).toMatchObject({ rowIds: [`manual:${active}`], total: 1 });
  });

  runDb("classCounts are computed without the class and equal each branch's count", async () => {
    const f = await seedTwoPartners();
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    const counts = { agent: 2, network: 3, manual: 1 };
    for (const cls of ['agent', 'network', 'manual', 'all'] as const) {
      const page = await rowsOf(await partner.post(listQuery({ class: cls })));
      expect(page.classCounts, cls).toEqual(counts);
      expect(page.total, cls).toBe(cls === 'all' ? 6 : counts[cls]);
      expect(page.rowIds, cls).toHaveLength(page.total!);
    }
    // No total asked for, no counts.
    const noTotal = await rowsOf(await partner.post(listQuery({ class: 'all', includeTotal: false })));
    expect(noTotal).toMatchObject({ total: null, classCounts: undefined });
  });

  runDb("a condition on a field a class lacks fails that leaf, so an OR's other side still matches", async () => {
    const f = await seedTwoPartners();
    const [windows] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'plain-agent', osType: 'windows' }]);
    await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'plain-linux', osType: 'linux' }]);
    const [printer] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'lobby-printer' }]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'core-switch' }]);
    const [labelled] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'spare-printer' }]);
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post(listQuery({
      class: 'all',
      filter: { operator: 'OR', conditions: [
        { field: 'osType', operator: 'equals', value: 'windows' },
        { field: 'hostname', operator: 'contains', value: 'printer' },
      ] },
    }));
    const { rowIds, total } = await rowsOf(res);
    expect(new Set(rowIds)).toEqual(new Set([`agent:${windows}`, `network:${printer}`, `manual:${labelled}`]));
    expect(total).toBe(3);
  });

  runDb('a negated operator on a field a class lacks also fails (an absent field never matches)', async () => {
    const f = await seedTwoPartners();
    const [linux] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'linux' }]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    for (const condition of [
      { field: 'osType', operator: 'notEquals', value: 'macos' },
      { field: 'osType', operator: 'notIn', value: ['macos'] },
      { field: 'groupId', operator: 'notIn', value: [randomUUID()] },
    ]) {
      const res = await partner.post(listQuery({ class: 'all', filter: { operator: 'AND', conditions: [condition] } }));
      if (condition.field === 'groupId') {
        // A group id nobody can read is the 404 before any branch is read.
        expect(res.status).toBe(404);
        continue;
      }
      expect(await rowsOf(res), JSON.stringify(condition)).toMatchObject({ rowIds: [`agent:${linux}`], total: 1 });
    }
  });

  runDb('a device group in scope or in a condition lists agent members only', async () => {
    const f = await seedTwoPartners();
    const [member] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [outsider] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [man] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [group] = await getTestDb().insert(deviceGroups).values({ orgId: f.p1.orgA, name: 'Class group' }).returning({ id: deviceGroups.id });
    await getTestDb().insert(deviceGroupMemberships).values({ deviceId: member!, groupId: group!.id, orgId: f.p1.orgA });
    const partner = await partnerCaller(f.p1.id);
    expect((await rowsOf(await partner.post(listQuery({ class: 'all', scope: { groupIds: [group!.id] } })))).rowIds).toEqual([`agent:${member}`]);
    const excluded = await rowsOf(await partner.post(listQuery({
      class: 'all', filter: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notIn', value: [group!.id] }] },
    })));
    expect(new Set(excluded.rowIds)).toEqual(new Set([`agent:${outsider}`]));
    expect(excluded.rowIds).not.toContain(`network:${net}`);
    expect(excluded.rowIds).not.toContain(`manual:${man}`);
  });

  runDb('a single class queries only its branch', async () => {
    const f = await seedTwoPartners();
    const [agent] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [man] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    expect((await rowsOf(await partner.post(listQuery({ class: 'agent' })))).rowIds).toEqual([`agent:${agent}`]);
    expect((await rowsOf(await partner.post(listQuery({ class: 'network' })))).rowIds).toEqual([`network:${net}`]);
    expect((await rowsOf(await partner.post(listQuery({ class: 'manual' })))).rowIds).toEqual([`manual:${man}`]);
  });

  runDb("a sort key outside the common projection with class 'all' is 400; a class's own key sorts that class", async () => {
    const f = await seedTwoPartners();
    const [tagB, tagA] = await insertManualAssets([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, assetTag: 'B-2' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, assetTag: 'A-1' },
    ]);
    const partner = await partnerCaller(f.p1.id);
    for (const key of ['cpu', 'assetTag', 'type', 'agentVersion']) {
      const res = await partner.post(listQuery({ class: 'all', sort: { key, dir: 'asc' } }));
      expect(res.status, key).toBe(400);
      expect(await res.json(), key).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } });
    }
    expect((await partner.post(listQuery({ class: 'network', sort: { key: 'assetTag', dir: 'asc' } }))).status).toBe(400);
    expect((await rowsOf(await partner.post(listQuery({ class: 'manual', sort: { key: 'assetTag', dir: 'asc' } })))).rowIds)
      .toEqual([`manual:${tagA}`, `manual:${tagB}`]);
    for (const key of ['hostname', 'class', 'organization', 'site', 'status', 'lastSeen', 'lanIp']) {
      expect((await partner.post(listQuery({ class: 'all', sort: { key, dir: 'desc' } }))).status, key).toBe(200);
    }
  });

  runDb('lastSeen sorts across classes with blanks last in both directions; class ties break on class then id', async () => {
    const f = await seedTwoPartners();
    const [agent] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, lastSeenAt: new Date('2026-01-01T00:00:00Z') }]);
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, lastSeenAt: new Date('2026-06-01T00:00:00Z') }]);
    const [man] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    expect((await rowsOf(await partner.post(listQuery({ class: 'all', sort: { key: 'lastSeen', dir: 'asc' } })))).rowIds)
      .toEqual([`agent:${agent}`, `network:${net}`, `manual:${man}`]);
    expect((await rowsOf(await partner.post(listQuery({ class: 'all', sort: { key: 'lastSeen', dir: 'desc' } })))).rowIds)
      .toEqual([`network:${net}`, `agent:${agent}`, `manual:${man}`]);
    expect((await rowsOf(await partner.post(listQuery({ class: 'all', sort: { key: 'class', dir: 'asc' } })))).rowIds)
      .toEqual([`agent:${agent}`, `manual:${man}`, `network:${net}`]);
  });

  runDb('network and manual rows carry their own fields; network status is the asset reachability', async () => {
    const f = await seedTwoPartners();
    const observed = new Date(Date.now() - 60_000);
    const [net] = await insertNetworkAssets([{
      orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'printer-host', label: 'Lobby printer', ipAddress: '10.200.0.7',
      macAddress: 'aa:bb:cc:dd:ee:ff', manufacturer: 'Acme', model: 'P-1', source: 'scan', tags: ['floor-1'],
      isOnline: true, statusObservedAt: observed, statusSource: 'scan', lastSeenAt: observed,
      openPorts: [{ port: 9100, service: 'jetdirect' }, { port: 80, service: 'http' }],
    }]);
    const [man] = await insertManualAssets([{
      orgId: f.p1.orgB, siteId: f.p1.siteB1, name: 'Spare laptop', serialNumber: 'SN-1', assetTag: 'TAG-1', location: 'Store room',
      manufacturer: 'Acme', model: 'L-1', tags: ['spare'],
    }]);
    const partner = await partnerCaller(f.p1.id);
    const res = await partner.post(listQuery({ class: 'all' }));
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<Record<string, unknown>> };
    const network = body.data.find((row) => row.id === net)!;
    const manual = body.data.find((row) => row.id === man)!;
    expect(network).toMatchObject({
      rowId: `network:${net}`, class: 'network', orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'Lobby printer',
      displayName: 'Lobby printer', status: 'online', lanIp: '10.200.0.7', wanIp: null, macAddress: 'aa:bb:cc:dd:ee:ff',
      manufacturer: 'Acme', model: 'P-1', source: 'scan', assetType: 'printer', tags: ['floor-1'], agentId: null, os: null,
      webPages: [{ port: 80, scheme: 'http', confirmed: false }],
    });
    expect(network.orgName).toEqual(expect.any(String));
    expect(network.lastSeenAt).toBe(observed.toISOString());
    expect(manual).toMatchObject({
      rowId: `manual:${man}`, class: 'manual', hostname: 'Spare laptop', displayName: 'Spare laptop', status: 'unknown',
      serialNumber: 'SN-1', assetTag: 'TAG-1', location: 'Store room', manufacturer: 'Acme', model: 'L-1', tags: ['spare'],
      lastSeenAt: null, lanIp: null,
    });
    expect(manual.siteName).toEqual(expect.any(String));
  });

  runDb('search matches each class on its own identity fields', async () => {
    const f = await seedTwoPartners();
    const [agent] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'needle-agent' }]);
    const [net] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: null, label: 'Needle router', source: 'scan' }]);
    const [man] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'box', assetTag: 'NEEDLE-9' }]);
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'haystack' }]);
    await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, name: 'haystack' }]);
    const partner = await partnerCaller(f.p1.id);
    const { rowIds } = await rowsOf(await partner.post(listQuery({ class: 'all', search: 'needle' })));
    expect(new Set(rowIds)).toEqual(new Set([`agent:${agent}`, `network:${net}`, `manual:${man}`]));
    // `%` and `_` are literal.
    expect((await rowsOf(await partner.post(listQuery({ class: 'all', search: 'ne%le' })))).rowIds).toEqual([]);
  });

  runDb('organization and site scoping apply inside the network and manual branches', async () => {
    const f = await seedTwoPartners();
    const [netA1] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [netA2] = await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    const [manA1] = await insertManualAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [manB1] = await insertManualAssets([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const [foreignNet] = await insertNetworkAssets([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'web-foreign' }]);
    const [foreignMan] = await insertManualAssets([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, name: 'web-foreign' }]);

    const partner = await partnerCaller(f.p1.id);
    const all = await rowsOf(await partner.post(listQuery({ class: 'all' })));
    expect(new Set(all.rowIds)).toEqual(new Set([`network:${netA1}`, `network:${netA2}`, `manual:${manA1}`, `manual:${manB1}`]));
    expect(all.classCounts).toEqual({ agent: 0, network: 2, manual: 2 });
    for (const body of [listQuery({ class: 'all', search: 'web' }), listQuery({ class: 'all', sort: { key: 'organization', dir: 'desc' } })]) {
      const { rowIds } = await rowsOf(await partner.post(body));
      expect(rowIds).not.toContain(`network:${foreignNet}`);
      expect(rowIds).not.toContain(`manual:${foreignMan}`);
    }
    expect((await partner.post(listQuery({ class: 'network', scope: { orgIds: [f.p2.orgC] } }))).status).toBe(403);
    expect(new Set((await rowsOf(await partner.post(listQuery({ class: 'all', scope: { orgIds: [f.p1.orgB] } })))).rowIds))
      .toEqual(new Set([`manual:${manB1}`]));
    expect(new Set((await rowsOf(await partner.post(listQuery({ class: 'all', scope: { siteIds: [f.p1.siteA2] } })))).rowIds))
      .toEqual(new Set([`network:${netA2}`]));

    const orgUser = await orgCaller(f.p1.id, f.p1.orgA);
    expect(new Set((await rowsOf(await orgUser.post(listQuery({ class: 'all' })))).rowIds))
      .toEqual(new Set([`network:${netA1}`, `network:${netA2}`, `manual:${manA1}`]));

    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const restricted = await rowsOf(await siteUser.post(listQuery({ class: 'all' })));
    expect(new Set(restricted.rowIds)).toEqual(new Set([`network:${netA1}`, `manual:${manA1}`]));
    expect(restricted.classCounts).toEqual({ agent: 0, network: 1, manual: 1 });
    expect((await siteUser.post(listQuery({ class: 'manual', scope: { siteIds: [f.p1.siteA2] } }))).status).toBe(403);

    const noSites = await orgCaller(f.p1.id, f.p1.orgA, []);
    expect(await rowsOf(await noSites.post(listQuery({ class: 'all' })))).toMatchObject({ rowIds: [], total: 0, classCounts: { agent: 0, network: 0, manual: 0 } });
  });
});

describe("POST /devices/query: a VM host's guest total (#14585)", () => {
  type Row = { id: string; class: string; hostname: string; vmGuestTotal?: number | null };

  async function rows(res: Response): Promise<Row[]> {
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
    return ((await res.json()) as { data: Row[] }).data;
  }
  const totals = (list: Row[]) => Object.fromEntries(list.map((row) => [row.hostname, row.vmGuestTotal]));

  /** A host named `<name>` in `siteId` with one guest per entry of `guests`, named `zz-<name>-<n>` so it sorts last. */
  async function seedHost(orgId: string, siteId: string, name: string, guests: Array<Partial<DeviceRow> & Pick<DeviceRow, 'siteId'>>) {
    const [group] = await getTestDb().insert(deviceLinkGroups).values({ orgId, kind: 'vm_host' }).returning({ id: deviceLinkGroups.id });
    await insertDevices([
      { orgId, siteId, hostname: name, linkGroupId: group!.id, linkGroupRole: 'host' },
      ...guests.map((guest, i) => ({ orgId, hostname: `zz-${name}-${i}`, linkGroupId: group!.id, linkGroupRole: 'guest', ...guest })),
    ]);
  }

  runDb('is the full number when the guests are on another page, and leaves the order of the pages as it was', async () => {
    const f = await seedTwoPartners();
    const { orgA, siteA1 } = f.p1;
    await seedHost(orgA, siteA1, 'aa-host', Array.from({ length: 4 }, () => ({ siteId: siteA1 })));
    await insertDevices(Array.from({ length: 9 }, (_, i) => ({ orgId: orgA, siteId: siteA1, hostname: `mm-${i}` })));
    const partner = await partnerCaller(f.p1.id);
    const sort = { key: 'hostname', dir: 'asc' };
    for (const cls of ['agent', 'all']) {
      const first = await rows(await partner.post(listQuery({ class: cls, pageSize: 10, sort })));
      const second = await rows(await partner.post(listQuery({ class: cls, pageSize: 10, page: 2, sort })));
      expect(first.map((row) => row.hostname), cls).toEqual(['aa-host', ...Array.from({ length: 9 }, (_, i) => `mm-${i}`)]);
      expect(second.map((row) => row.hostname), cls).toEqual([0, 1, 2, 3].map((i) => `zz-aa-host-${i}`));
      expect(first[0]!.vmGuestTotal, cls).toBe(4);
    }
    // A sort read over the matching devices at once (the candidate path).
    for (const cls of ['agent', 'all']) {
      const candidates = await rows(await partner.post(listQuery({ class: cls, include: [{ name: 'securityStatus' }], sort: { key: 'securityStatus.status', dir: 'desc' } })));
      expect(candidates, cls).toHaveLength(14);
      expect(totals(candidates)['aa-host'], cls).toBe(4);
    }
  });

  runDb('counts only guests in the sites the caller may use, 0 when there are none', async () => {
    const f = await seedTwoPartners();
    const { id, orgA, siteA1, siteA2 } = f.p1;
    await seedHost(orgA, siteA1, 'mixed-host', [{ siteId: siteA1 }, { siteId: siteA2 }, { siteId: siteA2 }, { siteId: siteA2 }]);
    await seedHost(orgA, siteA1, 'apart-host', [{ siteId: siteA2 }, { siteId: siteA2 }]);
    const limited = await orgCaller(id, orgA, [siteA1]);
    const everywhere = await orgCaller(id, orgA);
    for (const cls of ['agent', 'all']) {
      expect(totals(await rows(await limited.post(listQuery({ class: cls })))), cls)
        .toEqual({ 'mixed-host': 1, 'apart-host': 0, 'zz-mixed-host-0': null });
      expect(totals(await rows(await everywhere.post(listQuery({ class: cls })))), cls)
        .toMatchObject({ 'mixed-host': 4, 'apart-host': 2 });
    }
  });

  runDb('does not change when a filter, a search or a chosen site leaves the guests out', async () => {
    const f = await seedTwoPartners();
    const { orgA, siteA1, siteA2 } = f.p1;
    await seedHost(orgA, siteA1, 'only-host', [{ siteId: siteA2 }, { siteId: siteA2 }]);
    const partner = await partnerCaller(f.p1.id);
    for (const narrowed of [
      { filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'only-host' }] } },
      { scope: { siteIds: [siteA1] } },
    ]) {
      expect(totals(await rows(await partner.post(listQuery(narrowed)))), JSON.stringify(narrowed)).toEqual({ 'only-host': 2 });
    }
    // The guests' names contain the host's, so the search needs a name of its own.
    await getTestDb().update(devices).set({ displayName: 'needle' }).where(sql`${devices.hostname} = 'only-host'`);
    expect(totals(await rows(await partner.post(listQuery({ search: 'needle' }))))).toEqual({ 'only-host': 2 });
  });

  runDb('leaves out Quick Support guests, and decommissioned ones unless the list includes them', async () => {
    const f = await seedTwoPartners();
    const { orgA, siteA1 } = f.p1;
    await seedHost(orgA, siteA1, 'rule-host', [{ siteId: siteA1 }, { siteId: siteA1, isEphemeral: true }, { siteId: siteA1, status: 'decommissioned' }]);
    const partner = await partnerCaller(f.p1.id);
    expect(totals(await rows(await partner.post(listQuery())))['rule-host']).toBe(1);
    expect(totals(await rows(await partner.post(listQuery({ includeDecommissioned: true }))))['rule-host']).toBe(2);
  });

  runDb('takes the rule that leaves parked devices out (read on the condition alone: a parked host is never listed)', async () => {
    const f = await seedTwoPartners();
    const [managed] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const parked = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
      await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'parked',
        status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
    });
    const auth = { scope: 'system', orgId: null, partnerId: null, canAccessOrg: () => true, orgCondition: () => undefined } as unknown as DeviceListAuth;
    const vmGuest = vmGuestTable();
    const found = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.select({ id: vmGuest.id }).from(vmGuest)
      .where(and(...deviceListScopeConditions(auth, undefined, { scope: {} }, vmGuest), inArray(vmGuest.id, [managed!, parked])))));
    expect(found).toEqual([{ id: managed }]);
  });

  runDb('is null for guests, multi-boot members and unlinked devices, and absent on network and manual rows', async () => {
    const f = await seedTwoPartners();
    const { orgA, siteA1 } = f.p1;
    await seedHost(orgA, siteA1, 'kind-host', [{ siteId: siteA1 }]);
    const [boot] = await getTestDb().insert(deviceLinkGroups).values({ orgId: orgA, kind: 'multiboot' }).returning({ id: deviceLinkGroups.id });
    await insertDevices([
      { orgId: orgA, siteId: siteA1, hostname: 'boot-1', linkGroupId: boot!.id },
      { orgId: orgA, siteId: siteA1, hostname: 'boot-2', linkGroupId: boot!.id },
      { orgId: orgA, siteId: siteA1, hostname: 'plain' },
    ]);
    await insertNetworkAssets([{ orgId: orgA, siteId: siteA1 }]);
    await insertManualAssets([{ orgId: orgA, siteId: siteA1 }]);
    const partner = await partnerCaller(f.p1.id);
    const list = await rows(await partner.post(listQuery({ class: 'all' })));
    expect(totals(list.filter((row) => row.class === 'agent')))
      .toEqual({ 'kind-host': 1, 'zz-kind-host-0': null, 'boot-1': null, 'boot-2': null, plain: null });
    const assets = list.filter((row) => row.class !== 'agent');
    expect(assets).toHaveLength(2);
    for (const row of assets) expect(row).not.toHaveProperty('vmGuestTotal');
  });
});
