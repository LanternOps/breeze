/**
 * #3205 W06 mandatory anti-drift test. Two definitions of group membership now
 * exist — resolveEffectiveGroupMembers (whole group, billing + evaluator) and
 * groupIncludesDevice (one device, the device coverage panel). This file is the
 * reason they cannot drift: for EVERY group x EVERY billing-eligible device in
 * the fixture, groupIncludesDevice(group, device) ===
 * (matched ∪ pinned).has(device.id).
 *
 * The trailing site clause on groupIncludesDevice's filter branch is the one
 * place drift could hide: evaluateFilter narrows by allowedSiteIds inside its
 * SQL, deviceMatchesFilter (filterEngine.ts:668) takes no site argument.
 */
import { getTestDb } from './setup';
import { describe, it, expect, vi } from 'vitest';
import { inArray, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  partners, organizations, sites, devices, deviceGroups, deviceGroupMemberships, deviceHardware, deviceNetwork,
  deviceMetrics, softwareInventory, deviceWarranty, customFieldDefinitions, deviceCustomFieldValues, patches,
  devicePatches, alerts,
} from '../../db/schema';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared/types/filters';

const { deviceMatchesFilterSpy } = vi.hoisted(() => ({ deviceMatchesFilterSpy: vi.fn() }));
vi.mock('../../services/filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/filterEngine')>();
  deviceMatchesFilterSpy.mockImplementation(actual.deviceMatchesFilter);
  return { ...actual, deviceMatchesFilter: deviceMatchesFilterSpy };
});

import { groupIncludesDevice, resolveEffectiveGroupMembers } from '../../services/groupMembership';
import {
  DEVICE_FILTER_CHUNK_SIZE, FILTER_FIELDS, FILTER_QUERY_TIMEOUT_MS, FilterQueryTimeoutError, FilterValueError, buildGroupSQL, deviceFiltersChunkSQL,
  deviceMatchesFilter, deviceMatchesFilters,
} from '../../services/filterEngine';
import { planDeviceMembershipChanges, readEvaluationDevice, type DeviceMembershipPlan } from '../../services/deviceMembershipDiff';
import { sequentialDeviceMembershipPlan } from '../../testUtils/sequentialDeviceMembershipPlan';
import { pgErrorCode } from '../../utils/pgErrors';

const SERVER_FILTER = { operator: 'AND' as const, conditions: [{ field: 'deviceRole', operator: 'equals', value: 'server' }] };

async function seed() {
  return withSystemDbAccessContext(async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const [p] = await db.insert(partners)
      .values({ name: `PP ${sfx}`, slug: `pp-${sfx}`, type: 'msp', plan: 'pro', status: 'active' })
      .returning({ id: partners.id });
    const [oA, oB] = await db.insert(organizations).values([
      { currencyCode: 'USD', partnerId: p!.id, name: 'PA', slug: `pa-${sfx}` },
      { currencyCode: 'USD', partnerId: p!.id, name: 'PB', slug: `pb-${sfx}` },
    ]).returning({ id: organizations.id });
    const orgId = oA!.id;
    // devices.site_id is NOT NULL — every device needs a site in its OWN org.
    const [sA, sB] = await db.insert(sites).values([
      { orgId, name: `A-${sfx}` }, { orgId, name: `B-${sfx}` },
    ]).returning({ id: sites.id });
    const [sOther] = await db.insert(sites).values({ orgId: oB!.id, name: `O-${sfx}` }).returning({ id: sites.id });
    const dev = (agent: string, role: string, siteId: string) => ({
      orgId, siteId, agentId: `${agent}-${sfx}`, hostname: agent, status: 'online' as const, deviceRole: role,
      osType: 'linux' as const, osVersion: '22.04', architecture: 'x86_64', agentVersion: '1.0.0',
    });
    const [srvA, srvB, wsA, wsB, ephemeralDev] = await db.insert(devices).values([
      dev('srv-a', 'server', sA!.id), dev('srv-b', 'server', sB!.id),
      dev('ws-a', 'workstation', sA!.id), dev('ws-b', 'workstation', sB!.id),
      { ...dev('srv-ephemeral', 'server', sA!.id), isEphemeral: true },
    ]).returning({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId, isEphemeral: devices.isEphemeral });
    const [otherOrgDev] = await db.insert(devices)
      .values([{ ...dev('srv-other', 'server', sOther!.id), orgId: oB!.id, siteId: sOther!.id }])
      .returning({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId, isEphemeral: devices.isEphemeral });
    return {
      orgId, orgB: oB!.id, siteA: sA!.id, siteB: sB!.id,
      local: [srvA!, srvB!, wsA!, wsB!],
      all: [srvA!, srvB!, wsA!, wsB!, otherOrgDev!, ephemeralDev!],
      srvA: srvA!, srvB: srvB!, wsA: wsA!, wsB: wsB!, otherOrgDev: otherOrgDev!, ephemeralDev: ephemeralDev!,
    };
  });
}

async function group(orgId: string, values: Partial<typeof deviceGroups.$inferInsert>) {
  return withSystemDbAccessContext(async () => {
    const [g] = await db.insert(deviceGroups)
      .values({ orgId, name: `G ${Math.random().toString(36).slice(2, 6)}`, type: 'static', ...values })
      .returning();
    return g!;
  });
}

const member = (groupId: string, deviceId: string, orgId: string, isPinned = false) =>
  withSystemDbAccessContext(() => db.insert(deviceGroupMemberships).values({ groupId, deviceId, orgId, isPinned }));

const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('groupIncludesDevice parity with resolveEffectiveGroupMembers (real DB) #3205 W06', () => {
  runDb('every group x every billing-eligible device has one-device/whole-group parity', async () => {
    const f = await seed();
    const gStatic = await group(f.orgId, { type: 'static' });
    await member(gStatic.id, f.wsA.id, f.orgId);
    await member(gStatic.id, f.srvB.id, f.orgId);
    await member(gStatic.id, f.ephemeralDev.id, f.orgId);

    const gDynamic = await group(f.orgId, { type: 'dynamic', filterConditions: SERVER_FILTER });
    await member(gDynamic.id, f.wsB.id, f.orgId, true);
    await member(gDynamic.id, f.srvA.id, f.orgId);

    const gNullFilter = await group(f.orgId, { type: 'dynamic', filterConditions: null });
    await member(gNullFilter.id, f.wsA.id, f.orgId, true);
    await member(gNullFilter.id, f.srvA.id, f.orgId);

    const gSiteBound = await group(f.orgId, { type: 'dynamic', siteId: f.siteA, filterConditions: SERVER_FILTER });
    await member(gSiteBound.id, f.srvB.id, f.orgId, true);

    for (const g of [gStatic, gDynamic, gNullFilter, gSiteBound]) {
      const { matched, pinned } = await withSystemDbAccessContext(() => resolveEffectiveGroupMembers(g, f.orgId));
      const union = new Set([...matched, ...pinned]);
      for (const d of f.local) {
        const actual = await withSystemDbAccessContext(() => groupIncludesDevice(g, d));
        expect({ group: g.id, device: d.id, actual }).toEqual({ group: g.id, device: d.id, actual: union.has(d.id) });
      }
    }

    const { matched } = await withSystemDbAccessContext(() => resolveEffectiveGroupMembers(gStatic, f.orgId));
    // Deliberate divergence: the whole-group resolver includes real membership
    // rows, while billing eligibility refuses ephemeral devices up front.
    expect(matched.has(f.ephemeralDev.id)).toBe(true);
    expect(await withSystemDbAccessContext(() => groupIncludesDevice(gStatic, f.ephemeralDev))).toBe(false);
  });

  runDb('a malformed non-null filter throws for eligible devices and rejects ineligible devices first', async () => {
    const f = await seed();
    const g = await group(f.orgId, { type: 'dynamic', filterConditions: { nope: true } });
    await member(g.id, f.wsA.id, f.orgId, true);
    await expect(withSystemDbAccessContext(() => resolveEffectiveGroupMembers(g, f.orgId)))
      .rejects.toMatchObject({ name: 'GroupEvaluationError', groupId: g.id, reason: 'invalid_filter' });
    for (const d of f.local) {
      await expect(withSystemDbAccessContext(() => groupIncludesDevice(g, d)))
        .rejects.toMatchObject({ name: 'GroupEvaluationError', groupId: g.id, reason: 'invalid_filter' });
    }
    expect(await withSystemDbAccessContext(() => groupIncludesDevice(g, f.otherOrgDev))).toBe(false);
    expect(await withSystemDbAccessContext(() => groupIncludesDevice(g, f.ephemeralDev))).toBe(false);
  });

  // Was: 'a membership row forged with another org_id is invisible'. Since
  // #3182 it is refused rather than merely invisible — see the sibling
  // assertion in groupMembership.resolve.integration.test.ts.
  runDb('a membership row forged with another org_id is refused, and the device still does not match', async () => {
    const f = await seed();
    const g = await group(f.orgId, { type: 'static' });
    const forged = await withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id)
      VALUES (${f.otherOrgDev.id}::uuid, ${g.id}::uuid, ${f.orgB}::uuid)
    `)).then(() => null, (err: Error) => err);
    expect(forged, 'the forged membership must be rejected (#3182)').toBeInstanceOf(Error);
    expect(JSON.stringify(forged)).toContain('device_group_memberships_group_owner_check');

    expect(await withSystemDbAccessContext(() => groupIncludesDevice(g, f.otherOrgDev))).toBe(false);
  });

  runDb('a pinned device short-circuits: deviceMatchesFilter is never called', async () => {
    const f = await seed();
    const g = await group(f.orgId, { type: 'dynamic', filterConditions: SERVER_FILTER });
    await member(g.id, f.wsB.id, f.orgId, true);
    deviceMatchesFilterSpy.mockClear();
    expect(await withSystemDbAccessContext(() => groupIncludesDevice(g, f.wsB))).toBe(true);
    expect(deviceMatchesFilterSpy).not.toHaveBeenCalled();
    expect(await withSystemDbAccessContext(() => groupIncludesDevice(g, f.srvA))).toBe(true);
    expect(deviceMatchesFilterSpy).toHaveBeenCalledTimes(1);
  });

  runDb('a site-bound group does not match an off-site device through the filter branch', async () => {
    const f = await seed();
    const g = await group(f.orgId, { type: 'dynamic', siteId: f.siteA, filterConditions: SERVER_FILTER });
    expect(await withSystemDbAccessContext(() => groupIncludesDevice(g, f.srvA))).toBe(true);
    expect(await withSystemDbAccessContext(() => groupIncludesDevice(g, f.srvB))).toBe(false);
  });
});

/**
 * #13870: deviceMatchesFilters (one statement per chunk of a device's
 * filters) answers every filter exactly as deviceMatchesFilter does alone:
 * the same match, or the same error. The filters are generated from the whole
 * field catalog (every field x every operator it offers, plus wrong-typed
 * values), with nested groups, group references to pinned and dynamic rows,
 * custom fields, empty groups and filters the engine refuses.
 */
describe('deviceMatchesFilters parity with deviceMatchesFilter (real DB) #13870', () => {
  const day = 86_400_000;
  const iso = (days: number) => new Date(Date.now() + days * day).toISOString();

  async function seedParity() {
    const f = await seed();
    return withSystemDbAccessContext(async () => {
      const [decommissioned] = await db.insert(devices).values({
        orgId: f.orgId, siteId: f.siteA, agentId: `dc-${Math.random().toString(36).slice(2, 8)}`, hostname: 'srv-c',
        status: 'decommissioned', deviceRole: 'server', osType: 'linux', osVersion: '22.04', architecture: 'x86_64', agentVersion: '1.0.0',
      }).returning({ id: devices.id });
      await db.update(devices).set({
        displayName: 'Server A', tags: ['alpha', 'beta'], lastSeenAt: new Date(Date.now() - day), enrolledAt: new Date(Date.now() - 10 * day),
        uptimeSeconds: 3600, isHeadless: true, workloadRuntimes: ['docker'], pendingReboot: true, lastUser: 'admin',
      }).where(sql`${devices.id} = ${f.srvA.id}`);
      await db.update(devices).set({ status: 'offline', osType: 'windows', tags: [] }).where(sql`${devices.id} = ${f.wsB.id}`);
      await db.insert(deviceHardware).values({ deviceId: f.srvA.id, orgId: f.orgId, cpuCores: 4, ramTotalMb: 8192,
        manufacturer: 'Dell', model: 'R740', serialNumber: 'SN-1', cpuModel: 'Xeon Gold', diskTotalGb: 500 });
      await db.insert(deviceNetwork).values({ deviceId: f.srvA.id, orgId: f.orgId, interfaceName: 'eth0',
        ipAddress: '10.0.0.5', macAddress: 'aa:bb:cc:dd:ee:ff', publicIp: '203.0.113.9' });
      await db.insert(deviceMetrics).values({ deviceId: f.srvA.id, orgId: f.orgId, timestamp: new Date(),
        cpuPercent: 55, ramPercent: 40, ramUsedMb: 3000, diskPercent: 70, diskUsedGb: 350 });
      await db.insert(softwareInventory).values([
        { deviceId: f.srvA.id, orgId: f.orgId, name: 'Firefox', version: '120.0.1', vendor: 'Mozilla' },
        { deviceId: f.srvA.id, orgId: f.orgId, name: 'Chrome', version: '119.0', vendor: 'Google' },
      ]);
      await db.insert(deviceWarranty).values({ deviceId: f.srvA.id, orgId: f.orgId, status: 'active' });
      const [definition] = await db.insert(customFieldDefinitions).values({ orgId: f.orgId, name: 'Tier', fieldKey: 'cf_tier', type: 'text' })
        .returning({ id: customFieldDefinitions.id });
      await db.insert(deviceCustomFieldValues).values({ deviceId: f.srvA.id, orgId: f.orgId, definitionId: definition!.id, fieldKey: 'cf_tier', valueText: 'gold' });
      const [patch] = await db.insert(patches).values({ source: 'linux', externalId: `p-${f.orgId}`, title: 'Patch' }).returning({ id: patches.id });
      await db.insert(devicePatches).values({ deviceId: f.srvA.id, orgId: f.orgId, patchId: patch!.id, status: 'pending' });
      await db.insert(alerts).values({ deviceId: f.srvA.id, orgId: f.orgId, title: 'Down', severity: 'critical', status: 'active' });
      return { ...f, decommissioned: decommissioned! };
    });
  }

  /** Values for one field and operator: matching, missing and wrong-typed ones. */
  function valuesFor(def: FilterFieldDefinition, operator: string, ctx: { orgId: string; siteA: string; groups: string[] }): unknown[] {
    if (['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'].includes(operator)) return [null];
    if (def.key === 'software.version') return [{ name: 'Firefox', version: '120.0' }, { name: 'Chrome', version: '200' }, { name: 'x', version: 'abc' }];
    if (def.key === 'groupId') return operator === 'in' || operator === 'notIn' ? [ctx.groups, ['not-a-uuid'], []] : [ctx.groups[0], ctx.groups[1]];
    if (def.key === 'orgId') return operator === 'in' ? [[ctx.orgId], []] : [ctx.orgId, 'not-a-uuid'];
    if (def.key === 'siteId') return operator === 'in' || operator === 'notIn' ? [[ctx.siteA], []] : [ctx.siteA, 'not-a-uuid'];
    if (def.key.startsWith('software.')) return operator === 'hasAll' || operator === 'hasAny' || operator === 'in'
      ? [['Firefox', 'Chrome'], ['Firefox', 'Nope'], []] : ['Firefox', 'fire', 'Nope'];
    if (operator === 'between') return def.type === 'number' ? [{ from: 1, to: 8000 }, { from: 9000, to: 9999 }]
      : [{ from: iso(-30), to: iso(1) }, { from: iso(-900), to: iso(-800) }];
    if (operator === 'withinLast' || operator === 'notWithinLast') return [{ amount: 7, unit: 'days' }, { amount: 2, unit: 'hours' }, { amount: 1, unit: 'years' }];
    if (operator === 'in' || operator === 'notIn' || operator === 'hasAny' || operator === 'hasAll') {
      const pick = def.enumValues ?? ['alpha', 'srv-a', 'docker', '22.04'];
      return [[pick[0], pick[1]], [pick[pick.length - 1]], [], 'not-an-array'];
    }
    if (operator === 'matches') return ['^srv-[a-z]$', 'a|b', 'srv('];
    if (['contains', 'notContains', 'startsWith', 'endsWith'].includes(operator)) return ['srv', 'a', 'Z%_'];
    if (def.type === 'enum') return [def.enumValues![0], def.enumValues![def.enumValues!.length - 1], 'NotAValue'];
    if (def.type === 'boolean') return [true, 'no', 'yes'];
    if (def.type === 'number') return [4, 55, 1e9, 'abc'];
    if (def.type === 'date' || def.type === 'datetime') return [iso(-1), iso(1), 'not-a-date'];
    return ['srv-a', 'Server A', 'Dell', '10.0.0.5', 'zzz'];
  }

  function generatedFilters(ctx: { orgId: string; siteA: string; groups: string[] }) {
    const conditions: FilterCondition[] = [];
    for (const def of FILTER_FIELDS) {
      for (const operator of def.operators) {
        for (const value of valuesFor(def, operator, ctx)) {
          conditions.push({ field: def.key, operator, ...(value === null ? {} : { value }) } as FilterCondition);
        }
      }
    }
    conditions.push(
      { field: 'custom.cf_tier', operator: 'equals', value: 'gold' } as FilterCondition,
      { field: 'custom.cf_tier', operator: 'isNull' } as FilterCondition,
      { field: 'custom.cf_missing', operator: 'isNull' } as FilterCondition,
    );
    const single = (c: FilterCondition): FilterConditionGroup => ({ operator: 'AND', conditions: [c] });
    const filters: FilterConditionGroup[] = conditions.map(single);
    // Nested groups over a deterministic spread of the conditions.
    for (let i = 0; i + 7 < conditions.length; i += 7) {
      filters.push({ operator: 'OR', conditions: [conditions[i]!, { operator: 'AND', conditions: [conditions[i + 3]!, conditions[i + 5]!] }] });
      filters.push({ operator: 'AND', conditions: [conditions[i + 1]!, { operator: 'OR', conditions: [conditions[i + 2]!, conditions[i + 6]!] }] });
    }
    filters.push(
      { operator: 'AND', conditions: [] }, { operator: 'OR', conditions: [] },
      single({ field: 'nope', operator: 'equals', value: 'x' } as unknown as FilterCondition),
      single({ field: 'hostname', operator: 'bogus', value: 'x' } as unknown as FilterCondition),
      single({ field: 'custom.Bad-Key', operator: 'equals', value: 'x' } as unknown as FilterCondition),
      { nope: true } as unknown as FilterConditionGroup,
    );
    return filters.map((filter, i) => ({ key: `f${i}`, filter }));
  }

  const describeError = (error: unknown) =>
    `error:${(error as Error)?.name}|${pgErrorCode(error) ?? ''}|${(error as Error)?.message}`;

  async function perFilterOutcomes(deviceId: string, filters: ReturnType<typeof generatedFilters>, excludeDecommissioned: boolean) {
    const outcomes = new Map<string, string>();
    for (const { key, filter } of filters) {
      try {
        outcomes.set(key, await deviceMatchesFilter(deviceId, filter, { excludeDecommissioned }) ? 'match' : 'miss');
      } catch (error) {
        outcomes.set(key, describeError(error));
      }
    }
    return outcomes;
  }

  async function batchedOutcomes(deviceId: string, filters: ReturnType<typeof generatedFilters>, excludeDecommissioned: boolean) {
    const { matched, failed } = await deviceMatchesFilters(deviceId, filters, { excludeDecommissioned });
    return new Map(filters.map(({ key }) => [key,
      failed.has(key) ? describeError(failed.get(key)) : matched.has(key) ? 'match' : 'miss']));
  }

  runDb('every generated filter: the same answer or the same error, per device and scope', async () => {
    const f = await seedParity();
    const gStatic = await group(f.orgId, { type: 'static' });
    await member(gStatic.id, f.srvA.id, f.orgId, true);
    await member(gStatic.id, f.wsB.id, f.orgId);
    const gDynamic = await group(f.orgId, { type: 'dynamic', filterConditions: SERVER_FILTER });
    await member(gDynamic.id, f.srvA.id, f.orgId);
    const filters = generatedFilters({ orgId: f.orgId, siteA: f.siteA, groups: [gStatic.id, gDynamic.id] });
    expect(filters.length).toBeGreaterThan(DEVICE_FILTER_CHUNK_SIZE * 10);

    const missing = '00000000-0000-4000-8000-00000000abcd';
    const tally = { match: 0, miss: 0, error: 0 };
    const cases: Array<[string, boolean]> = [
      [f.srvA.id, true], [f.srvA.id, false], [f.wsB.id, true], [f.decommissioned.id, true], [f.decommissioned.id, false],
      [f.ephemeralDev.id, true], [f.otherOrgDev.id, true], [missing, true],
    ];
    for (const [deviceId, excludeDecommissioned] of cases) {
      {
        const [expected, actual] = await withSystemDbAccessContext(async () => [
          await perFilterOutcomes(deviceId, filters, excludeDecommissioned),
          await batchedOutcomes(deviceId, filters, excludeDecommissioned),
        ]);
        expect({ deviceId, excludeDecommissioned, outcomes: Object.fromEntries(actual) })
          .toEqual({ deviceId, excludeDecommissioned, outcomes: Object.fromEntries(expected) });
        if (deviceId === f.srvA.id) {
          for (const outcome of expected.values()) tally[outcome.startsWith('error:') ? 'error' : outcome as 'match' | 'miss']++;
        }
      }
    }
    // Not vacuous: the generated set has many answers of each kind.
    expect(tally.match).toBeGreaterThan(100);
    expect(tally.miss).toBeGreaterThan(100);
    expect(tally.error).toBeGreaterThan(20);
  }, 240_000);

  runDb('the filters that evaluate alone are answered by the chunk statements, with no fallback', async () => {
    const f = await seedParity();
    const gStatic = await group(f.orgId, { type: 'static' });
    await member(gStatic.id, f.srvA.id, f.orgId, true);
    const all = generatedFilters({ orgId: f.orgId, siteA: f.siteA, groups: [gStatic.id, gStatic.id] });
    const warn = vi.spyOn(console, 'warn');
    try {
      for (const [deviceId, excludeDecommissioned] of [[f.srvA.id, true], [f.srvA.id, false], [f.decommissioned.id, false]] as const) {
        const expected = await withSystemDbAccessContext(() => perFilterOutcomes(deviceId, all, excludeDecommissioned));
        const valid = all.filter(({ key }) => !expected.get(key)!.startsWith('error:'));
        expect(valid.length).toBeGreaterThan(DEVICE_FILTER_CHUNK_SIZE * 8);
        const actual = await withSystemDbAccessContext(() => batchedOutcomes(deviceId, valid, excludeDecommissioned));
        expect(warn.mock.calls.filter(([message]) => String(message).startsWith('[filterEngine]'))).toEqual([]);
        expect(Object.fromEntries(actual)).toEqual(Object.fromEntries(valid.map(({ key }) => [key, expected.get(key)])));
      }
    } finally {
      warn.mockRestore();
    }
  }, 120_000);

  runDb('a filter that errors inside a chunk is reported alone; the others in its chunk keep their answers', async () => {
    const f = await seedParity();
    const ok = (field: string, value: string): FilterConditionGroup => ({ operator: 'AND', conditions: [{ field, operator: 'equals', value } as FilterCondition] });
    const filters = [
      { key: 'host', filter: ok('hostname', 'srv-a') },
      { key: 'badRegex', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'matches', value: 'srv(' } as FilterCondition] } as FilterConditionGroup },
      { key: 'role', filter: ok('deviceRole', 'workstation') },
      // A number the engine reads that the real column cannot hold: Postgres
      // refuses it only once the statement runs (#14387).
      { key: 'badReal', filter: { operator: 'AND', conditions: [{ field: 'metrics.cpuPercent', operator: 'greaterThan', value: '1e39' } as FilterCondition] } as FilterConditionGroup },
      { key: 'os', filter: ok('osType', 'linux') },
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { matched, failed } = await withSystemDbAccessContext(() => deviceMatchesFilters(f.srvA.id, filters, { excludeDecommissioned: true }));
      expect([...matched].sort()).toEqual(['host', 'os']);
      expect([...failed.keys()].sort()).toEqual(['badReal', 'badRegex']);
      expect(pgErrorCode(failed.get('badRegex'))).toBe('2201B');
      expect(pgErrorCode(failed.get('badReal'))).toBe('22003');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  runDb('a value its column cannot read is refused before any statement; the others in its chunk run as one', async () => {
    const f = await seedParity();
    const ok = (field: string, value: string): FilterConditionGroup => ({ operator: 'AND', conditions: [{ field, operator: 'equals', value } as FilterCondition] });
    const filters = [
      { key: 'host', filter: ok('hostname', 'srv-a') },
      { key: 'badUuid', filter: ok('siteId', 'not-a-uuid') },
      { key: 'role', filter: ok('deviceRole', 'workstation') },
      { key: 'os', filter: ok('osType', 'linux') },
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { matched, failed } = await withSystemDbAccessContext(() => deviceMatchesFilters(f.srvA.id, filters, { excludeDecommissioned: true }));
      expect([...matched].sort()).toEqual(['host', 'os']);
      expect([...failed.keys()]).toEqual(['badUuid']);
      // Refused by the engine, with no Postgres error: no statement carried it.
      expect(failed.get('badUuid')).toBeInstanceOf(FilterValueError);
      expect(pgErrorCode(failed.get('badUuid'))).toBeUndefined();
      // The chunk of the other three ran as one statement and did not fail.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  runDb('under an organization context the chunk sees only what the single-filter statements see', async () => {
    const f = await seedParity();
    const gStatic = await group(f.orgId, { type: 'static' });
    await member(gStatic.id, f.srvA.id, f.orgId, true);
    const gDynamic = await group(f.orgId, { type: 'dynamic', filterConditions: SERVER_FILTER });
    await member(gDynamic.id, f.srvA.id, f.orgId);
    const filters = generatedFilters({ orgId: f.orgId, siteA: f.siteA, groups: [gStatic.id, gDynamic.id] });
    const cases = [
      { orgId: f.orgId, deviceId: f.srvA.id, visible: true },
      { orgId: f.orgB, deviceId: f.srvA.id, visible: false },
      { orgId: f.orgId, deviceId: f.otherOrgDev.id, visible: false },
    ];
    for (const { orgId, deviceId, visible } of cases) {
      const context = { scope: 'organization' as const, orgId, accessibleOrgIds: [orgId] };
      const [expected, actual] = await withDbAccessContext(context, async () => [
        await perFilterOutcomes(deviceId, filters, true),
        await batchedOutcomes(deviceId, filters, true),
      ]);
      expect({ orgId, deviceId, outcomes: Object.fromEntries(actual) }).toEqual({ orgId, deviceId, outcomes: Object.fromEntries(expected) });
      const matches = [...actual.values()].filter((o) => o === 'match').length;
      // A device outside the caller's organization matches nothing; the visible one matches many filters.
      if (visible) expect(matches).toBeGreaterThan(100);
      else expect(matches).toBe(0);
    }
  }, 240_000);

  runDb('a chunk held up past its limit is cancelled at the single-filter limit; only the blocked filter fails', async () => {
    const f = await seedParity();
    const eq = (field: string, value: string): FilterConditionGroup => ({ operator: 'AND', conditions: [{ field, operator: 'equals', value } as FilterCondition] });
    const filters = [
      ...['srv-a', 'srv-b', 'ws-a', 'nope', 'x', 'y', 'z', 'w', 'v'].map((host, i) => ({ key: `host${i}`, filter: eq('hostname', host) })),
      { key: 'alerts', filter: eq('alerts.critical', 'yes') },
    ];
    // Another session holds alerts exclusively, so any statement reading alerts waits on it.
    let releaseLock!: () => void;
    let lockHeld!: () => void;
    const held = new Promise<void>((resolve) => { lockHeld = resolve; });
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE alerts IN ACCESS EXCLUSIVE MODE`);
      lockHeld();
      await new Promise<void>((resolve) => { releaseLock = resolve; });
    });
    await held;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { result, elapsed, usable } = await withSystemDbAccessContext(async () => {
        const started = Date.now();
        const result = await deviceMatchesFilters(f.srvA.id, filters, { excludeDecommissioned: true });
        const elapsed = Date.now() - started;
        const [row] = [...await db.execute<{ ok: number }>(sql`select 1 as ok`)];
        return { result, elapsed, usable: row?.ok };
      });
      expect([...result.matched]).toEqual(['host0']);
      expect([...result.failed.keys()]).toEqual(['alerts']);
      expect(result.failed.get('alerts')).toBeInstanceOf(FilterQueryTimeoutError);
      expect(String(warn.mock.calls[0]?.[0])).toContain('57014');
      // The chunk limit plus the blocked filter's own limit: about 2 x 500 ms. Ten
      // filters at 500 ms each for the chunk would be over 5 s.
      expect(elapsed).toBeGreaterThanOrEqual(2 * FILTER_QUERY_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(5 * FILTER_QUERY_TIMEOUT_MS);
      expect(usable).toBe(1);
    } finally {
      warn.mockRestore();
      releaseLock();
      await holder;
    }
  }, 60_000);

  runDb('the read phase plans exactly as one group at a time, on real rows', async () => {
    const f = await seedParity();
    const rule = (field: string, operator: string, value: unknown) =>
      ({ operator: 'AND', conditions: [{ field, operator, value } as FilterCondition] }) as FilterConditionGroup;
    const a = await group(f.orgId, { type: 'dynamic', filterConditions: rule('hostname', 'equals', 'srv-a') });
    const b = await group(f.orgId, { type: 'dynamic', filterConditions: rule('groupId', 'in', [a.id]) });
    const c = await group(f.orgId, { type: 'dynamic', filterConditions: rule('deviceRole', 'equals', 'workstation') });
    await member(c.id, f.srvA.id, f.orgId, true);
    const d = await group(f.orgId, { type: 'dynamic', filterConditions: rule('groupId', 'notIn', [c.id]) });
    const e = await group(f.orgId, { type: 'dynamic', filterConditions: rule('osType', 'equals', 'linux') });
    await member(e.id, f.srvA.id, f.orgId);
    const offSite = await group(f.orgId, { type: 'dynamic', siteId: f.siteB, filterConditions: SERVER_FILTER });
    await member(offSite.id, f.srvA.id, f.orgId, true);
    const failing = await group(f.orgId, { type: 'dynamic', filterConditions: rule('hostname', 'matches', 'srv(') });
    const afterFailing = await group(f.orgId, { type: 'dynamic', filterConditions: rule('groupId', 'in', [failing.id]) });

    const columns = { id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId, type: deviceGroups.type,
      siteId: deviceGroups.siteId, filterConditions: deviceGroups.filterConditions, filterRevision: deviceGroups.filterRevision };
    const shape = async (run: () => Promise<DeviceMembershipPlan>) => {
      try {
        const plan = await run();
        return { desired: [...plan.desired], deferred: plan.deferred, differing: plan.differing, changed: plan.changed,
          evaluatedGroups: plan.evaluatedGroups };
      } catch (error) {
        return { error: error instanceof AggregateError ? { message: error.message, errors: error.errors.map(describeError) } : describeError(error) };
      }
    };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const withFailing of [false, true]) {
        const ids = [a, b, c, d, e, offSite, ...(withFailing ? [failing, afterFailing] : [])].map((g) => g.id);
        for (const collectFailures of [false, true]) {
          const [expected, actual] = await withSystemDbAccessContext(async () => {
            const device = (await readEvaluationDevice(f.srvA.id))!;
            const candidates = await db.select(columns).from(deviceGroups).where(inArray(deviceGroups.id, ids));
            const rows = await db.select({ groupId: deviceGroupMemberships.groupId, isPinned: deviceGroupMemberships.isPinned })
              .from(deviceGroupMemberships).where(sql`${deviceGroupMemberships.deviceId} = ${device.id}`);
            const current = new Map(rows.map((row) => [row.groupId, row]));
            return [
              await shape(() => sequentialDeviceMembershipPlan(device, candidates, current, { collectFailures },
                (deviceId, filter) => deviceMatchesFilter(deviceId, filter, { excludeDecommissioned: true }))),
              await shape(() => planDeviceMembershipChanges(device, candidates, { collectFailures })),
            ];
          });
          expect({ withFailing, collectFailures, ...actual }).toEqual({ withFailing, collectFailures, ...expected });
          if (!withFailing) {
            // Not vacuous: a deferred group, a change, a pinned keep and an off-site removal.
            expect(expected).toMatchObject({ deferred: [b.id], changed: true });
          } else {
            expect(expected).toHaveProperty('error');
          }
        }
      }
    } finally {
      consoleError.mockRestore();
    }
  }, 120_000);

  // A statement whose estimated cost passes jit_above_cost (default 100,000,
  // asserted below) is JIT-compiled, and compile time counts against the 500 ms
  // statement limit. The integration suite truncates its tables, so this plans
  // on tables without statistics, as a fresh install does. It guards against a
  // chunk size or plan shape that inflates the cost toward JIT (a 20x margin);
  // it does not bound the cost on analyzed production-size tables. Measured on
  // 2026-12-12: about 434.
  runDb('a chunk of the heaviest filter shapes stays far below the JIT cost threshold on unanalyzed tables', async () => {
    const f = await seedParity();
    const g = (c: object): FilterConditionGroup => ({ operator: 'AND', conditions: [c as FilterCondition] });
    const heavy = [
      g({ field: 'software.installed', operator: 'contains', value: 'fire' }),
      g({ field: 'software.installed', operator: 'hasAll', value: ['a', 'b', 'c'] }),
      g({ field: 'software.version', operator: 'atLeast', value: { name: 'Firefox', version: '120.0' } }),
      g({ field: 'software.vendor', operator: 'contains', value: 'moz' }),
      g({ field: 'software.notInstalled', operator: 'equals', value: 'Chrome' }),
      g({ field: 'hardware.cpuCores', operator: 'greaterThan', value: 2 }),
      g({ field: 'hardware.health', operator: 'equals', value: 'ok' }),
      g({ field: 'warranty.status', operator: 'notEquals', value: 'expired' }),
      g({ field: 'network.ipAddress', operator: 'startsWith', value: '10.' }),
      g({ field: 'metrics.cpuPercent', operator: 'greaterThan', value: 50 }),
      g({ field: 'custom.cf_tier', operator: 'equals', value: 'gold' }),
      g({ field: 'groupId', operator: 'notIn', value: [f.orgId] }),
      g({ field: 'patches.pending', operator: 'equals', value: 'yes' }),
      g({ field: 'alerts.critical', operator: 'equals', value: 'yes' }),
      g({ field: 'networkIsolation.active', operator: 'equals', value: 'no' }),
      g({ field: 'logShippingFailing', operator: 'equals', value: 'yes' }),
      g({ field: 'daysSinceLastSeen', operator: 'lessThan', value: 3 }),
    ];
    const wheres = Array.from({ length: DEVICE_FILTER_CHUNK_SIZE }, (_, i) => buildGroupSQL(heavy[i % heavy.length]!));
    const { cost, threshold } = await withSystemDbAccessContext(async () => {
      const [plan] = [...await db.execute<{ 'QUERY PLAN': Array<{ Plan: { 'Total Cost': number } }> }>(
        sql`explain (format json) ${deviceFiltersChunkSQL(f.srvA.id, wheres, { excludeDecommissioned: true })}`)];
      const [setting] = [...await db.execute<{ value: string }>(sql`select current_setting('jit_above_cost') as value`)];
      return { cost: plan!['QUERY PLAN'][0]!.Plan['Total Cost'], threshold: Number(setting!.value) };
    });
    expect(threshold).toBe(100_000);
    expect(cost).toBeGreaterThan(0);
    expect(cost * 20).toBeLessThan(threshold);
  });
});
