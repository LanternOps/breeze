/**
 * Rules on device facts (#15690) against real Postgres as `breeze_app`.
 *
 *  - Every user of the engine's rule SQL reads the same devices: the engine's
 *    evaluations, group membership, the device list and its counts, the review
 *    of a group, and a contract's estimate. A flow never runs on such a rule.
 *  - Who asks decides the devices as for any other rule: the caller table for
 *    preview, group save and evaluation.
 *  - While groups are closed, every way to save or run a rule refuses a fact.
 *
 * The facts are compiled as the device list's projections compile them
 * (`deviceFactTestFamily.ts`), whether or not their family is ready.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceFactGroupSql.integration.test.ts
 */
import './setup';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { FilterConditionGroup } from '@breeze/shared';
import type { deviceFactTestRegistry } from '../../services/deviceFactTestFamily';

const state = vi.hoisted(() => ({ open: true, registry: undefined as unknown as ReturnType<typeof deviceFactTestRegistry> }));
vi.mock('../../services/deviceFacts', () => ({
  deviceFactCompiler: (key: string) => state.registry?.deviceFactCompiler(key),
  deviceFactRead: (family: 'security') => state.registry?.deviceFactRead(family),
}));
vi.mock('../../services/deviceFacts/ready', async () => ({ readyDeviceFactField: (await import('@breeze/shared')).deviceFactField }));
vi.mock('../../services/deviceFacts/open', () => ({
  get DEVICE_FACTS_GROUP_USE() { return state.open; },
  DEVICE_FACTS_WIDE_LIMITS: false,
}));

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { apiKeys, automations, contractLines, contracts, deployments, deviceGroups, devices, onedriveDeviceState, savedFilters, securityStatus, softwareCatalog, softwareDeployments, softwareVersions } from '../../db/schema';
import { alertRoutes } from '../../routes/alerts';
import { automationRoutes } from '../../routes/automations';
import { deploymentRoutes } from '../../routes/deployments';
import { deviceRoutes } from '../../routes/devices';
import { filterRoutes } from '../../routes/filters';
import { groupRoutes } from '../../routes/groups';
import { softwareRoutes } from '../../routes/software';
import { listContracts, type ContractActorT } from '../../services/contractService';
import { resolveDeploymentTargetsWithWarnings } from '../../services/deploymentTargetResolver';
import { deviceFactTestRegistry as createRegistry } from '../../services/deviceFactTestFamily';
import { DEVICE_LIST_PROJECTIONS } from '../../services/deviceListQuery/projections';
import { fleetConditions, queryFleetDeviceStats } from '../../services/deviceStats';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import {
  deviceMatchesFilter, deviceMatchesFilters, evaluateFilter, evaluateFilterInOrgs, evaluateFilterWithPreview,
  extractFieldsFromFilter, withFilterStatementTimeout,
} from '../../services/filterEngine';
import { GroupCheckBudget, judgeFleetFilterGroup, loadGatedGroups } from '../../services/flows/fleetFilterGroupGate';
import { evaluateGroupMembership } from '../../services/groupMembership';
import { createIntegrationTestClient, createSite, type IntegrationTestClient } from './db-utils';
import { group, orgActor, partnerActor, READ, type Actor } from './deviceGroupReview.fixtures';
import { members, runTool, setup, toolAuth, unique } from './deviceGroupSaveFixtures';
import { insertDevices, listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

state.registry = createRegistry();
state.registry.use(DEVICE_LIST_PROJECTIONS);

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Node = FilterConditionGroup['conditions'][number];
const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value }) as unknown as Node;
const all = (...conditions: Node[]) => ({ operator: 'AND', conditions }) as FilterConditionGroup;
const any = (...conditions: Node[]) => ({ operator: 'OR', conditions }) as FilterConditionGroup;

const WEAK = is('securityStatus.passwordPolicyCompliant', false);
const ADMINS = is('securityStatus.adminAccounts', 2, 'greaterThan');
const FIREWALL_OFF = is('securityStatus.firewallEnabled', false);
const WINDOWS = is('osType', 'windows');

interface Fleet { [name: string]: string }

/** Devices of the first partner's two organizations and of the other partner's one, each known by what it reported. */
async function seedFleet(f: TwoPartners): Promise<Fleet> {
  const rows = [
    { name: 'weakWindows', orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows', weak: true, admins: 1, firewall: true },
    { name: 'weakLinux', orgId: f.p1.orgA, siteId: f.p1.siteA2, osType: 'linux', weak: true, admins: 5, firewall: false },
    { name: 'adminsWindows', orgId: f.p1.orgA, siteId: f.p1.siteA2, osType: 'windows', weak: false, admins: 4, firewall: false },
    { name: 'goodWindows', orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows', weak: false, admins: 1, firewall: true },
    { name: 'silentWindows', orgId: f.p1.orgA, siteId: f.p1.siteA1, osType: 'windows' },
    { name: 'weakOrgB', orgId: f.p1.orgB, siteId: f.p1.siteB1, osType: 'windows', weak: true, admins: 5, firewall: false },
    { name: 'weakOrgC', orgId: f.p2.orgC, siteId: f.p2.siteC1, osType: 'windows', weak: true, admins: 5, firewall: false },
  ] as const;
  const ids = await insertDevices(rows.map(({ orgId, siteId, osType, name }) => ({ orgId, siteId, osType, hostname: name })));
  await getTestDb().insert(securityStatus).values(rows.flatMap((row, i) => ('weak' in row ? [{
    deviceId: ids[i]!, orgId: row.orgId, provider: 'windows_defender' as const, firewallEnabled: row.firewall,
    passwordPolicySummary: { checks: [{ key: 'length', pass: !row.weak }] },
    localAdminSummary: { adminCount: row.admins, localAccountCount: 6 },
  }] : [])));
  return Object.fromEntries(rows.map((row, i) => [row.name, ids[i]!]));
}

const RULES: Array<{ name: string; rule: FilterConditionGroup; expected: string[] }> = [
  { name: 'AND', rule: all(WEAK, ADMINS), expected: ['weakLinux'] },
  { name: 'AND with a plain field', rule: all(WINDOWS, WEAK), expected: ['weakWindows'] },
  { name: 'OR', rule: any(WEAK, ADMINS), expected: ['weakWindows', 'weakLinux', 'adminsWindows'] },
  { name: 'nested', rule: all(WINDOWS, any(WEAK, all(ADMINS, FIREWALL_OFF))), expected: ['weakWindows', 'adminsWindows'] },
  { name: 'nested in OR', rule: any(all(WEAK, FIREWALL_OFF), all(WINDOWS, is('securityStatus.reported', false))), expected: ['weakLinux', 'silentWindows'] },
];

const app = new Hono()
  .route('/devices', deviceRoutes).route('/groups', groupRoutes).route('/filters', filterRoutes)
  .route('/automations', automationRoutes).route('/deployments', deploymentRoutes).route('/software', softwareRoutes).route('/alerts', alertRoutes);

const call = async (actor: Actor, method: 'GET' | 'POST', path: string, body?: unknown) => app.request(path, {
  method,
  headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
async function json<T>(res: Response, status = 200): Promise<T> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text) as T;
}
const partnerContext = (f: TwoPartners): DbAccessContext => ({
  scope: 'partner', orgId: null, accessibleOrgIds: [f.p1.orgA, f.p1.orgB], accessiblePartnerIds: [f.p1.id], currentPartnerId: f.p1.id, userId: null,
});

beforeEach(() => { state.open = true; });
afterEach(() => { __setReviewedGroupsExecuteForTest(null); });

describe('each user of buildGroupSQL reads the same devices', () => {
  runDb.each(RULES)('$name', async ({ rule, expected }) => {
    const f = await seedTwoPartners();
    const fleet = await seedFleet(f);
    const { orgA, orgB } = f.p1;
    const want = expected.map((name) => fleet[name]!).sort();
    const inOrgA = Object.entries(fleet).filter(([name]) => !name.includes('Org')).map(([, id]) => id);
    const fields = extractFieldsFromFilter(rule);

    const engine = await withDbAccessContext(partnerContext(f), async () => {
      const one: string[] = [];
      const many: string[] = [];
      for (const id of inOrgA) {
        if (await deviceMatchesFilter(id, rule)) one.push(id);
        const answer = await deviceMatchesFilters(id, [{ key: 'rule', filter: rule }, { key: 'none', filter: all(is('hostname', 'no-such-host')) }]);
        expect([...answer.failed]).toEqual([]);
        expect(answer.matched.has('none')).toBe(false);
        if (answer.matched.has('rule')) many.push(id);
      }
      const preview = await evaluateFilterWithPreview(rule, { orgId: orgA });
      expect(preview.totalCount).toBe(want.length);
      return {
        evaluateFilter: (await evaluateFilter(rule, { orgId: orgA })).deviceIds,
        evaluateFilterInOrgs: (await evaluateFilterInOrgs(rule, { orgIds: [orgA] })).deviceIds,
        preview: preview.devices.map((d) => d.id),
        deviceMatchesFilter: one,
        deviceMatchesFilters: many,
      };
    });
    for (const [user, ids] of Object.entries(engine)) expect(ids.sort(), user).toEqual(want);

    const g = await group({ orgId: orgA }, rule, { fields });
    await withSystemDbAccessContext(() => evaluateGroupMembership(g.id));
    expect(await members(g.id), 'group membership').toEqual(want);

    // The device list, its counts, and the review of the group.
    const actor = await partnerActor(f.p1.id);
    const query = listQuery({ scope: { orgIds: [orgA] } });
    const listed = await json<{ data: Array<{ id: string }>; pagination: { total: number } }>(
      await call(actor, 'POST', '/devices/query', { ...query, filter: rule }));
    expect(listed.data.map((row) => row.id).sort(), 'device list').toEqual(want);
    expect(listed.pagination.total).toBe(want.length);
    const review = await json<{ data: Array<{ id: string; projections: { admission: { ruleMatches: boolean; state: string | null } } }> }>(
      await call(actor, 'POST', '/devices/query', { ...query, include: [{ name: 'admission', args: { groupId: g.id } }] }));
    expect(review.data).toHaveLength(inOrgA.length);
    expect(review.data.filter((row) => row.projections.admission.ruleMatches).map((row) => row.id).sort(), 'review of the group').toEqual(want);

    // A contract that bills the group: one unit of 1.00 per device.
    const actorOfContracts: ContractActorT = { userId: null as unknown as string, partnerId: f.p1.id, accessibleOrgIds: [orgA, orgB] };
    const contractId = await withSystemDbAccessContext(async () => {
      const [c] = await db.insert(contracts).values({
        partnerId: f.p1.id, orgId: orgA, name: 'By fact', status: 'active', intervalMonths: 1,
        startDate: '2026-07-01', nextBillingAt: '2026-07-01', currencyCode: 'USD', billingTiming: 'advance',
      }).returning({ id: contracts.id });
      await db.insert(contractLines).values({
        contractId: c!.id, orgId: orgA, lineType: 'per_device_group', description: 'Group', unitPrice: '1.00',
        taxable: false, deviceGroupId: g.id, deviceGroupName: 'By fact',
      });
      return c!.id;
    });
    const estimates = await withDbAccessContext(partnerContext(f), () => listContracts({ orgId: orgA }, actorOfContracts));
    expect(estimates.find((c) => c.id === contractId), 'contract estimate').toMatchObject({ estimatedPeriodValue: `${want.length}.00` });

    // A flow does not run on the rule: refused, or on the devices a person admitted (none here).
    const judge = () => withDbAccessContext(partnerContext(f), () => withFilterStatementTimeout(async (tx) => {
      const budget = new GroupCheckBudget(10_000);
      const verdict = await judgeFleetFilterGroup(orgA, g.id, { budget, load: (ids) => loadGatedGroups(tx, orgA, ids, budget) });
      const ids = verdict.verdict === 'ok'
        ? (await tx.select({ id: devices.id }).from(devices).where(and(eq(devices.orgId, orgA), verdict.members))).map((d) => d.id) : null;
      return { verdict: verdict.verdict, ids };
    }));
    __setReviewedGroupsExecuteForTest(false);
    expect(await judge()).toEqual({ verdict: 'refused', ids: null });
    __setReviewedGroupsExecuteForTest(true);
    expect(await judge()).toEqual({ verdict: 'ok', ids: [] });
  });

  // The typed fleet filter names no fact; a rule without one reads as before through both users.
  runDb('a rule without a fact, through the fleet statistics and a flow', async () => {
    const f = await seedTwoPartners();
    const fleet = await seedFleet(f);
    const want = ['weakWindows', 'adminsWindows', 'goodWindows', 'silentWindows'].map((name) => fleet[name]!).sort();
    const g = await group({ orgId: f.p1.orgA }, all(WINDOWS), { fields: ['osType'] });
    await withDbAccessContext(partnerContext(f), () => withFilterStatementTimeout(async (tx) => {
      const scope = eq(devices.orgId, f.p1.orgA);
      const typed = await tx.select({ id: devices.id }).from(devices).where(and(...fleetConditions(scope, { osType: 'windows' } as never)));
      expect(typed.map((d) => d.id).sort()).toEqual(want);
      expect((await queryFleetDeviceStats(tx, { scope, filter: { osType: 'windows' } as never } as never)).total).toBe(want.length);
      const budget = new GroupCheckBudget(10_000);
      const verdict = await judgeFleetFilterGroup(f.p1.orgA, g.id, { budget, load: (ids) => loadGatedGroups(tx, f.p1.orgA, ids, budget) });
      if (verdict.verdict !== 'ok') throw new Error(verdict.verdict);
      const run = await tx.select({ id: devices.id }).from(devices).where(and(scope, verdict.members));
      expect(run.map((d) => d.id).sort()).toEqual(want);
    }));
  });
});

// The assistant's words for these conditions (`deviceGroupRuleValues.ts`) say which devices they leave out.
runDb('a report without the value: "is not" on a yes/no finds it, on a number it does not', async () => {
  const f = await seedTwoPartners();
  const { orgA: orgId, siteA1: siteId } = f.p1;
  const [partial, silent] = await insertDevices([{ orgId, siteId }, { orgId, siteId }]) as [string, string];
  await getTestDb().insert(securityStatus).values({ deviceId: partial, orgId, provider: 'windows_defender' });
  await getTestDb().insert(onedriveDeviceState).values({ deviceId: partial, orgId, signedIn: true, kfmFolderStates: sql`'null'::jsonb` as never });
  const matches = async (field: string, value: unknown) => {
    const { deviceIds } = await withDbAccessContext(partnerContext(f), () => evaluateFilter(all(is(field, value, 'notEquals')), { orgId }));
    expect(deviceIds).not.toContain(silent);
    return deviceIds.includes(partial);
  };
  expect(await matches('securityStatus.passwordPolicyCompliant', true)).toBe(true);
  expect(await matches('securityStatus.firewallEnabled', true)).toBe(true);
  expect(await matches('securityStatus.adminAccounts', 3)).toBe(false);
  expect(await matches('onedrive.kfmProtected', true)).toBe(true);
  expect(await matches('onedrive.kfmProtected', false)).toBe(true);
  expect(await matches('onedrive.kfmFolders', 3)).toBe(false);
});

runDb('a device that never sent a state matches through the plain half of an OR, and not by the fact', async () => {
  const f = await seedTwoPartners();
  const { orgA: orgId, siteA1: siteId } = f.p1;
  const [silentWindows, silentLinux, drifted, inStep] = await insertDevices([
    { orgId, siteId, osType: 'windows' }, { orgId, siteId, osType: 'linux' }, { orgId, siteId, osType: 'linux' }, { orgId, siteId, osType: 'linux' },
  ]) as [string, string, string, string];
  await getTestDb().insert(onedriveDeviceState).values([
    { deviceId: drifted, orgId, signedIn: true, driftEntries: [{ libraryId: 'a' }] as never }, { deviceId: inStep, orgId, signedIn: true, driftEntries: [] as never },
  ]);
  const DRIFT = is('onedrive.driftCount', 0, 'notEquals');
  const actor = await partnerActor(f.p1.id);
  /** The devices of a rule: evaluated, as a group's members, on the list, and asked one by one. */
  const devicesOf = async (rule: FilterConditionGroup) => {
    const evaluated = await withDbAccessContext(partnerContext(f), async () => ({
      all: (await evaluateFilter(rule, { orgId })).deviceIds.sort(),
      silent: [await deviceMatchesFilter(silentWindows, rule), await deviceMatchesFilter(silentLinux, rule)],
    }));
    expect(evaluated.silent).toEqual([silentWindows, silentLinux].map((id) => evaluated.all.includes(id)));
    const g = await group({ orgId }, rule, { fields: extractFieldsFromFilter(rule) });
    await withSystemDbAccessContext(() => evaluateGroupMembership(g.id));
    expect(await members(g.id)).toEqual(evaluated.all);
    const listed = await json<{ data: Array<{ id: string }> }>(await call(actor, 'POST', '/devices/query', listQuery({ scope: { orgIds: [orgId] }, filter: rule })));
    expect(listed.data.map((row) => row.id).sort()).toEqual(evaluated.all);
    return evaluated.all;
  };
  expect(await devicesOf(any(WINDOWS, DRIFT))).toEqual([silentWindows, drifted].sort());
  expect(await devicesOf(all(DRIFT))).toEqual([drifted]);
});

describe('who asks decides the devices of a rule on facts', () => {
  const RULE = any(WEAK, ADMINS);
  const preview = (actor: Actor, orgId?: string) => call(actor, 'POST', `/filters/preview${orgId ? `?orgId=${orgId}` : ''}`, { conditions: RULE, idsOnly: true });
  const previewed = async (actor: Actor, orgId?: string) => {
    const { data } = await json<{ data: { totalCount: number; deviceIds: string[] } }>(await preview(actor, orgId));
    expect(data.totalCount).toBe(data.deviceIds.length);
    return data.deviceIds.sort();
  };
  const listed = async (actor: Actor) => {
    const body = await json<{ data: Array<{ id: string }>; pagination: { total: number } }>(await call(actor, 'POST', '/devices/query', listQuery({ filter: RULE })));
    expect(body.pagination.total).toBe(body.data.length);
    const { counts } = await json<{ counts: Record<string, number> }>(
      await call(actor, 'POST', '/devices/query/counts', { query: listQuery(), counts: [{ key: 'weak', filter: RULE }] }));
    expect(counts.weak).toBe(body.data.length);
    return body.data.map((row) => row.id).sort();
  };
  const create = (actor: Actor, body: Record<string, unknown>) => call(actor, 'POST', '/groups', { name: unique('Facts'), type: 'dynamic', filterConditions: RULE, ...body });
  const createdMembers = async (actor: Actor, body: Record<string, unknown>) => {
    const { data } = await json<{ data: { id: string } }>(await create(actor, body), 201);
    const stored = await members(data.id);
    const shown = await json<{ data: { totalCount: number; devices: Array<{ id: string }> } }>(await call(actor, 'POST', `/groups/${data.id}/preview`, {}));
    expect(shown.data.devices.map((d) => d.id).sort()).toEqual(stored);
    return stored;
  };

  runDb('preview, list, group save and evaluation', async () => {
    const f = await seedTwoPartners();
    const fleet = await seedFleet(f);
    const { orgA, orgB, siteA1, siteA2 } = f.p1;
    const ids = (...names: string[]) => names.map((name) => fleet[name]!).sort();
    const inA = ids('weakWindows', 'weakLinux', 'adminsWindows');

    // A partner user of every organization.
    const partner = await partnerActor(f.p1.id);
    expect(await previewed(partner)).toEqual(ids('weakWindows', 'weakLinux', 'adminsWindows', 'weakOrgB'));
    expect(await previewed(partner, orgA)).toEqual(inA);
    expect(await createdMembers(partner, { orgId: orgA })).toEqual(inA);

    // A partner user limited to one organization.
    const limited = await partnerActor(f.p1.id, { orgIds: [orgB] });
    expect(await previewed(limited)).toEqual(ids('weakOrgB'));
    expect(await listed(limited)).toEqual(ids('weakOrgB'));
    expect((await preview(limited, orgA)).status).toBe(403);
    expect((await create(limited, { orgId: orgA })).status).toBe(403);
    expect(await createdMembers(limited, { orgId: orgB })).toEqual(ids('weakOrgB'));

    // A user of another organization.
    const other = await orgActor(f.p2.id, f.p2.orgC);
    expect(await previewed(other)).toEqual(ids('weakOrgC'));
    expect(await listed(other)).toEqual(ids('weakOrgC'));
    expect((await preview(other, orgA)).status).toBe(403);
    // An organization user's groups are their own organization's, whatever the body names.
    expect(await createdMembers(other, { orgId: orgA })).toEqual(ids('weakOrgC'));

    // A user limited to one site.
    const site = await orgActor(f.p1.id, orgA, { siteIds: [siteA1] });
    expect(await previewed(site)).toEqual(ids('weakWindows'));
    expect(await listed(site)).toEqual(ids('weakWindows'));
    expect((await create(site, {})).status).toBe(403);
    expect((await create(site, { siteId: siteA2 })).status).toBe(403);
    expect(await createdMembers(site, { siteId: siteA1 })).toEqual(ids('weakWindows'));

    // A user limited to no site.
    const nowhere = await orgActor(f.p1.id, orgA, { siteIds: [] });
    expect(await previewed(nowhere)).toEqual([]);
    expect(await listed(nowhere)).toEqual([]);
    expect((await create(nowhere, { siteId: siteA1 })).status).toBe(403);

    // Users without the permission to read devices, or to write them.
    const blind = await orgActor(f.p1.id, orgA, { perms: [{ resource: 'alerts', action: 'read' }] });
    const reader = await orgActor(f.p1.id, orgA, { perms: [READ] });
    for (const res of [await preview(blind), await create(blind, {}), await create(reader, {}),
      await call(blind, 'POST', '/devices/query', listQuery({ filter: RULE }))]) {
      const text = await res.text();
      expect(res.status, text).toBe(403);
      for (const id of Object.values(fleet)) expect(text).not.toContain(id);
    }
    expect(await previewed(reader)).toEqual(inA);

    // A live API key is no sign-in for the device list, with a fact in the filter as without one.
    const rawKey = `brz_${randomBytes(24).toString('hex')}`;
    await getTestDb().insert(apiKeys).values({
      orgId: orgA, createdBy: partner.userId, name: unique('key'), keyHash: createHash('sha256').update(rawKey).digest('hex'),
      keyPrefix: rawKey.slice(0, 12), scopes: ['devices:read'], status: 'active',
    });
    for (const filter of [undefined, RULE]) {
      const res = await app.request('/devices/query', {
        method: 'POST', headers: { 'X-API-Key': rawKey, 'Content-Type': 'application/json' }, body: JSON.stringify(listQuery(filter ? { filter } : {})),
      });
      expect(res.status).toBe(401);
    }
  });

  runDb('"all matching" of a list filtered by a fact names it as reported by the device', async () => {
    const f = await seedTwoPartners();
    const fleet = await seedFleet(f);
    const actor = await partnerActor(f.p1.id);
    const targets = await json<{ eligibleIds: string[]; deviceReportedFields: string[] }>(await call(actor, 'POST', '/devices/query/targets',
      { query: listQuery({ scope: { orgIds: [f.p1.orgA] }, filter: all(WINDOWS, WEAK) }), action: 'reboot', excluded: [] }));
    expect(targets.eligibleIds).toEqual([fleet.weakWindows]);
    expect(targets.deviceReportedFields).toEqual(['securityStatus.passwordPolicyCompliant']);
  });

  runDb("the assistant's group tool keeps to its caller's organization and sites", async () => {
    const f = await setup();
    const { env } = f;
    const far = await createSite({ orgId: env.organization.id });
    const [near, away] = await insertDevices([
      { orgId: env.organization.id, siteId: env.site.id }, { orgId: env.organization.id, siteId: far.id },
    ]) as [string, string];
    await getTestDb().insert(securityStatus).values([near, away].map((deviceId) => ({
      deviceId, orgId: env.organization.id, provider: 'windows_defender' as const, passwordPolicySummary: { checks: [{ key: 'length', pass: false }] },
    })));
    const other = await seedTwoPartners();
    await seedFleet(other);
    const seen = async (auth: Parameters<typeof runTool>[0]) => {
      const out = await runTool(auth, { action: 'preview', filterConditions: all(WEAK) });
      expect(out.error, JSON.stringify(out)).toBeUndefined();
      return (out.preview.devices as Array<{ id: string }>).map((d) => d.id).sort();
    };
    const key = { principal: { kind: 'api_key', apiKeyId: randomUUID() } } as never as Partial<Parameters<typeof runTool>[0]>;
    const sites = (allowed: string[]) => ({ allowedSiteIds: allowed, canAccessSite: (id: string | null | undefined) => !!id && allowed.includes(id) }) as never as typeof key;
    expect(await seen(f.auth)).toEqual([near, away].sort());
    expect(await seen(toolAuth(env, key))).toEqual([near, away].sort());
    expect(await seen(toolAuth(env, { ...key, ...sites([env.site.id]) }))).toEqual([near]);
    expect(await seen(toolAuth(env, { ...key, ...sites([]) }))).toEqual([]);
  });
});

describe('while groups are closed, no rule may hold a fact', () => {
  const RULE = all(WINDOWS, WEAK);
  let client: IntegrationTestClient;
  let orgId: string;
  let device: string;

  beforeEach(async () => {
    if (!process.env.DATABASE_URL) return;
    client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
    orgId = client.env.organization.id;
    const site = await createSite({ orgId });
    [device] = await insertDevices([{ orgId, siteId: site.id, osType: 'windows' }]) as [string];
    await getTestDb().insert(securityStatus).values({ deviceId: device, orgId, provider: 'windows_defender', passwordPolicySummary: { checks: [{ key: 'length', pass: false }] } });
    state.open = false;
  });

  /** A 400 that says why, in the closed state; `opened` shows the same request passes once groups open. */
  const refused = async (label: string, send: () => Promise<Response>, opened = true) => {
    const res = await send();
    const text = await res.text();
    expect(res.status, `${label}: ${text}`).toBe(400);
    expect(text, label).toContain('yet. Remove it to save this filter.');
    if (!opened) return;
    state.open = true;
    const open = await send();
    expect(open.status, `${label}, open: ${await open.clone().text()}`).toBeLessThan(300);
    state.open = false;
  };

  runDb('groups: create, update and a static group made dynamic', async () => {
    await refused('create', () => client.post('/groups', { orgId, name: unique('Closed'), type: 'dynamic', filterConditions: RULE }));
    const plain = await group({ orgId }, all(WINDOWS), { fields: ['osType'] });
    await refused('update', () => client.patch(`/groups/${plain.id}`, { filterConditions: RULE }), false);
    const [kept] = await getTestDb().select({ rule: deviceGroups.filterConditions }).from(deviceGroups).where(eq(deviceGroups.id, plain.id));
    expect(kept!.rule).toEqual(all(WINDOWS));

    // A static group's stored rule goes into effect with the type.
    const [fixed] = await getTestDb().insert(deviceGroups).values({ orgId, name: unique('Static'), type: 'static', filterConditions: RULE }).returning({ id: deviceGroups.id });
    await refused('static to dynamic', () => client.patch(`/groups/${fixed!.id}`, { type: 'dynamic' }), false);
    const [still] = await getTestDb().select({ type: deviceGroups.type }).from(deviceGroups).where(eq(deviceGroups.id, fixed!.id));
    expect(still!.type).toBe('static');
    expect(await members(fixed!.id)).toEqual([]);

    // A stored rule still evaluates, as after a step back to this release.
    const stored = await group({ orgId }, RULE, { fields: extractFieldsFromFilter(RULE) });
    await withSystemDbAccessContext(() => evaluateGroupMembership(stored.id));
    expect(await members(stored.id)).toEqual([device]);
  });

  runDb('a static group sent with such a rule stores it without effect, and cannot be made dynamic', async () => {
    const { data } = await json<{ data: { id: string } }>(
      await client.post('/groups', { orgId, name: unique('Static'), type: 'static', filterConditions: RULE }), 201);
    const stored = async () => (await getTestDb().select({ type: deviceGroups.type, rule: deviceGroups.filterConditions })
      .from(deviceGroups).where(eq(deviceGroups.id, data.id)))[0];
    expect(await stored()).toEqual({ type: 'static', rule: RULE });
    // The device matches the rule and is no member, after an evaluation of the group too.
    await withSystemDbAccessContext(() => evaluateGroupMembership(data.id));
    expect(await members(data.id)).toEqual([]);

    const toDynamic = () => client.patch(`/groups/${data.id}`, { type: 'dynamic' });
    await refused('static to dynamic', toDynamic, false);
    expect(await stored()).toEqual({ type: 'static', rule: RULE });
    expect(await members(data.id)).toEqual([]);
    // The rule is what was refused: once groups open, the same request only asks to confirm the review such a rule needs.
    state.open = true;
    const asked = await json<{ code: string }>(await toDynamic(), 409);
    expect(asked.code).toBe('GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED');
  });

  runDb('partner-wide groups: create and update', async () => {
    const actor = await partnerActor(client.env.partner.id);
    await refused('partner create', () => call(actor, 'POST', '/groups', { ownerScope: 'partner', name: unique('Partner'), type: 'dynamic', filterConditions: RULE }));
    const wide = await group({ partnerId: client.env.partner.id }, all(WINDOWS), { fields: ['osType'] });
    await refused('partner update', async () => app.request(`/groups/${wide.id}`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ filterConditions: RULE }),
    }), false);
  });

  runDb('saved filters and the preview', async () => {
    await refused('preview', () => client.post(`/filters/preview?orgId=${orgId}`, { conditions: RULE }));
    await refused('create', () => client.post(`/filters?orgId=${orgId}`, { name: 'Closed', conditions: RULE }));
    const [saved] = await getTestDb().insert(savedFilters).values({ orgId, name: 'Plain', conditions: all(WINDOWS) }).returning({ id: savedFilters.id });
    await refused('update', () => client.patch(`/filters/${saved!.id}`, { conditions: RULE }), false);
  });

  runDb('automations, deployments and software deployments', async () => {
    const target = { type: 'filter', filter: RULE };
    await refused('automation', () => client.post('/automations', {
      orgId, name: 'Closed', trigger: { type: 'manual' }, actions: [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'x' }], conditions: target,
    }), false);
    await refused('deployment', () => client.post('/deployments', {
      orgId, name: 'Closed', type: 'agent_update', payload: { version: '2.5.0' }, targetType: 'filter', targetConfig: target,
      rolloutConfig: { type: 'immediate', respectMaintenanceWindows: false },
    }), false);
    const [catalog] = await getTestDb().insert(softwareCatalog).values({ orgId, name: 'closed fixture' }).returning({ id: softwareCatalog.id });
    const [version] = await getTestDb().insert(softwareVersions).values({ catalogId: catalog!.id, version: '1.0.0', downloadUrl: 'https://example.invalid/package.exe' }).returning({ id: softwareVersions.id });
    await refused('software deployment', () => client.post(`/software/deployments?orgId=${orgId}`, {
      name: 'Closed', softwareVersionId: version!.id, deploymentType: 'install', scheduleType: 'immediate', targetType: 'filter', targetFilter: RULE,
    }), false);
    expect(await getTestDb().select({ id: automations.id }).from(automations).where(eq(automations.orgId, orgId))).toEqual([]);
    expect(await getTestDb().select({ id: deployments.id }).from(deployments).where(eq(deployments.orgId, orgId))).toEqual([]);
    expect(await getTestDb().select({ id: softwareDeployments.id }).from(softwareDeployments).where(eq(softwareDeployments.orgId, orgId))).toEqual([]);

    // Once groups open the save is checked as any other, and the run still takes no fact.
    state.open = true;
    const resolved = await withSystemDbAccessContext(() => resolveDeploymentTargetsWithWarnings({ orgId, targetConfig: target as never }));
    expect(resolved).toMatchObject({ deviceIds: [], filterRefused: true });
    expect(resolved.warnings.join(' ')).toContain('securityStatus.passwordPolicyCompliant');
  });

  runDb('the alert list', async () => {
    await refused('alerts', () => client.get(`/alerts?orgId=${orgId}&deviceFilter=${encodeURIComponent(JSON.stringify(RULE))}`));
  });

  runDb("the assistant's group tool: preview, create and update", async () => {
    const f = await setup();
    const plain = await group({ orgId: f.env.organization.id }, all(WINDOWS), { fields: ['osType'] });
    for (const input of [
      { action: 'preview', filterConditions: RULE },
      { action: 'create', name: unique('Closed'), type: 'dynamic', filterConditions: RULE },
      { action: 'update', groupId: plain.id, filterConditions: RULE },
    ]) {
      const out = await runTool(f.auth, input);
      expect(JSON.stringify(out), input.action).toContain('yet. Remove it to save this filter.');
      expect(out.error, input.action).toBeTruthy();
    }
  });

  runDb('a device list may filter by a fact all the same', async () => {
    const actor = await partnerActor(client.env.partner.id);
    const body = await json<{ data: Array<{ id: string }> }>(await call(actor, 'POST', '/devices/query', listQuery({ filter: RULE })));
    expect(body.data.map((row) => row.id)).toEqual([device]);
  });
});
