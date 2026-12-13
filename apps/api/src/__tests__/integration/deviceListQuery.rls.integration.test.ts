/**
 * `POST /devices/query` (feature #13852 W1a) against real Postgres as
 * `breeze_app`, through the real auth middleware and request RLS context:
 * paging, blanks, totals, exclusions, and organization and site scoping.
 */
import './setup';
import { getAppDb, getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { inArray, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { DeviceListQueryInput } from '@breeze/shared';
import { db, runOutsideDbContext, withDbAccessContext } from '../../db';
import { customFieldDefinitions, deviceCustomFieldValues, devices } from '../../db/schema';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { idsOf, insertDevices, listQuery, orgCaller, partnerCaller, seedTwoPartners } from './deviceListQuery.fixtures';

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
