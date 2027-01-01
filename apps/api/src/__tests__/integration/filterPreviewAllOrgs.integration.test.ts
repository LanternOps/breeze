/**
 * POST /filters/preview over several organizations is one count and one sample
 * query instead of a pair per organization. These tests hold the answer to what
 * asking each organization in turn gives, through real row security.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import type { FilterCondition, FilterOperator } from '@breeze/shared';
import { withDbAccessContext } from '../../db';
import { devices, deviceHardware, organizationUsers, partnerUsers, users } from '../../db/schema';
import { filterRoutes } from '../../routes/filters';
import { evaluateFilter, evaluateFilterInOrgs, evaluateFilterWithPreview, evaluateFilterWithPreviewInOrgs, FilterQueryTimeoutError } from '../../services/filterEngine';
import { clearPermissionCache } from '../../services/permissions';
import { previewPartnerGroup } from '../../services/partnerGroupPreview';
import { createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient } from './db-utils';
import { getAppDb, getTestDb } from './setup';

// The real engine, counted. `atOnceTimesOut` answers as the engine does when
// one query for all organizations runs out of time.
const state = vi.hoisted(() => ({ atOnceTimesOut: false }));
vi.mock('../../services/filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/filterEngine')>();
  return {
    ...actual,
    evaluateFilter: vi.fn(actual.evaluateFilter),
    evaluateFilterWithPreview: vi.fn(actual.evaluateFilterWithPreview),
    evaluateFilterWithPreviewInOrgs: vi.fn(async (...args: Parameters<typeof actual.evaluateFilterWithPreviewInOrgs>) =>
      state.atOnceTimesOut ? null : actual.evaluateFilterWithPreviewInOrgs(...args)),
    evaluateFilterInOrgs: vi.fn(async (...args: Parameters<typeof actual.evaluateFilterInOrgs>) => {
      if (state.atOnceTimesOut) throw new actual.FilterQueryTimeoutError();
      return actual.evaluateFilterInOrgs(...args);
    }),
  };
});

const app = new Hono().route('/filters', filterRoutes);
const runDb = it.runIf(!!process.env.DATABASE_URL);
const rule = (field: string, operator: FilterOperator, value: FilterCondition['value']) => ({ operator: 'AND' as const, conditions: [{ field, operator, value }] });
const WINDOWS = rule('osType', 'equals', 'windows');
const SERIAL = rule('hardware.serialNumber', 'contains', 'MATCH');

async function insertDevice(orgId: string, siteId: string, over: Partial<typeof devices.$inferInsert> = {}) {
  const [row] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: randomUUID(), hostname: `pc-${randomUUID().slice(0, 8)}`, status: 'online',
    osType: 'windows', osVersion: 'test', architecture: 'x86_64', agentVersion: 'test', ...over,
  }).returning({ id: devices.id });
  await getTestDb().insert(deviceHardware).values({ deviceId: row!.id, orgId, serialNumber: `MATCH-${row!.id}` });
  return row!.id;
}

/** Three organizations of one partner (3, 0 and 2 matches) and one of another partner. */
async function fleet(client: IntegrationTestClient) {
  const { organization: a, site: siteA, partner } = client.env;
  const siteA2 = await createSite({ orgId: a.id });
  const b = await createOrganization({ partnerId: partner.id });
  const siteB = await createSite({ orgId: b.id });
  const c = await createOrganization({ partnerId: partner.id });
  const siteC = await createSite({ orgId: c.id });
  const foreign = (await createIntegrationTestClient(app, { scope: 'partner' })).env;
  const inA = [await insertDevice(a.id, siteA.id), await insertDevice(a.id, siteA.id)];
  const inA2 = await insertDevice(a.id, siteA2.id);
  const inC = [await insertDevice(c.id, siteC.id), await insertDevice(c.id, siteC.id, { status: 'offline' })];
  const retired = await insertDevice(c.id, siteC.id, { status: 'decommissioned' });
  await insertDevice(c.id, siteC.id, { isEphemeral: true });
  await insertDevice(b.id, siteB.id, { osType: 'linux' });
  const foreignId = await insertDevice(foreign.organization.id, foreign.site.id);
  return { a, b, c, siteA, foreignOrgId: foreign.organization.id, foreignId, inA, inA2, inC, retired };
}

type Answer = { totalCount: number; organizationCount?: number; devices?: Array<{ id: string }>; deviceIds?: string[] };
async function ask(client: IntegrationTestClient, body: Record<string, unknown>, query = '') {
  const response = await client.post(`/filters/preview${query}`, body);
  const { data } = await response.json() as { data: Answer };
  return { status: response.status, keys: Object.keys(data).sort(), total: data.totalCount, organizationCount: data.organizationCount,
    ids: (data.deviceIds ?? data.devices!.map((d) => d.id)).sort() };
}
/** The answer of the one query and of each organization in turn, which must be equal. */
async function askBothWays(client: IntegrationTestClient, body: Record<string, unknown>, query = '') {
  state.atOnceTimesOut = false;
  const once = await ask(client, body, query);
  expect(evaluateFilter).not.toHaveBeenCalled();
  expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
  state.atOnceTimesOut = true;
  const each = await ask(client, body, query);
  expect(vi.mocked(evaluateFilter).mock.calls.length + vi.mocked(evaluateFilterWithPreview).mock.calls.length).toBeGreaterThan(1);
  expect(once).toEqual(each);
  vi.clearAllMocks();
  return once;
}

beforeEach(() => { state.atOnceTimesOut = false; vi.clearAllMocks(); });

describe('POST /filters/preview over several organizations', () => {
  runDb('runs as the unprivileged application role', async () => {
    const roles = await getAppDb().execute(sql`SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(roles[0]).toMatchObject({ role: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  runDb.each([['a device column', WINDOWS], ['a hardware column', SERIAL]])('partner user: every match of their organizations and no other, by %s', async (_name, conditions) => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const f = await fleet(client);
    const linux = conditions === SERIAL ? 1 : 0;
    const expected = [...f.inA, f.inA2, ...f.inC];
    for (const idsOnly of [false, true]) {
      const all = await askBothWays(client, { conditions, limit: 100, idsOnly, owner: 'partner' });
      expect(all).toMatchObject({ status: 200, total: 6 + linux, organizationCount: 2 + linux });
      expect(all.ids).toEqual(expect.arrayContaining([...expected, f.retired]));
      expect(all.ids).not.toContain(f.foreignId);
      const inService = await askBothWays(client, { conditions, limit: 100, idsOnly, excludeDecommissioned: true });
      expect(inService.total).toBe(5 + linux);
      expect(inService.ids).not.toContain(f.retired);
    }
  });

  runDb('partner user limited to some organizations: only those', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const f = await fleet(client);
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [f.b.id, f.c.id] }).where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
    for (const idsOnly of [false, true]) {
      expect((await askBothWays(client, { conditions: WINDOWS, limit: 100, idsOnly, excludeDecommissioned: true })).ids).toEqual([...f.inC].sort());
    }
  });

  runDb('organization, site-limited and system users keep the query of one organization', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'organization' });
    const f = await fleet(client);
    const everything = [...f.inA, f.inA2].sort();
    for (const idsOnly of [false, true]) {
      expect((await ask(client, { conditions: WINDOWS, idsOnly })).ids).toEqual(everything);
    }
    await getTestDb().update(organizationUsers).set({ siteIds: [f.siteA.id] }).where(eq(organizationUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
    for (const idsOnly of [false, true]) {
      expect((await ask(client, { conditions: WINDOWS, idsOnly })).ids).toEqual([...f.inA].sort());
    }
    const system = await createIntegrationTestClient(app, { scope: 'system' });
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, system.env.user.id));
    for (const idsOnly of [false, true]) {
      expect((await ask(system, { conditions: WINDOWS, idsOnly })).total).toBe(0);
      expect((await ask(system, { conditions: WINDOWS, idsOnly }, `?orgId=${f.a.id}`)).ids).toEqual(everything);
    }
    expect(evaluateFilterInOrgs).not.toHaveBeenCalled();
    expect(evaluateFilterWithPreviewInOrgs).not.toHaveBeenCalled();
  });

  runDb('row security and the site list still apply when a caller passes too much', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const f = await fleet(client);
    const orgIds = [f.c.id, f.b.id, f.a.id];
    const asPartner = <T>(run: () => Promise<T>) => withDbAccessContext(
      { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [client.env.partner.id], userId: client.env.user.id } as Parameters<typeof withDbAccessContext>[0], run);
    const { all, sites, none, firstFour } = await asPartner(async () => ({
      all: await evaluateFilterWithPreviewInOrgs(WINDOWS, { orgIds: [f.foreignOrgId, ...orgIds], previewLimit: 100 }),
      sites: await evaluateFilterWithPreviewInOrgs(WINDOWS, { orgIds, previewLimit: 100, allowedSiteIds: [f.siteA.id] }),
      none: await evaluateFilterWithPreviewInOrgs(WINDOWS, { orgIds, previewLimit: 100, allowedSiteIds: [] }),
      firstFour: await evaluateFilterWithPreviewInOrgs(WINDOWS, { orgIds, previewLimit: 4 }),
    }));
    expect(all).toMatchObject({ totalCount: 6, organizationCount: 2 });
    expect(all!.devices.map((d) => d.id)).not.toContain(f.foreignId);
    expect(sites!.devices.map((d) => d.id).sort()).toEqual([...f.inA].sort());
    expect(none).toEqual({ totalCount: 0, organizationCount: 0, devices: [] });
    // Filled organization by organization, in the order given.
    expect(firstFour!.devices.map((d) => d.orgId)).toEqual([f.c.id, f.c.id, f.c.id, f.a.id]);
    // The preview of a partner-wide group gives the same, asked either way.
    const auth = { scope: 'partner' as const, accessibleOrgIds: orgIds };
    const group = { id: randomUUID(), partnerId: client.env.partner.id, filterConditions: WINDOWS };
    const once = await asPartner(() => previewPartnerGroup(group, auth, { limit: 100 }));
    state.atOnceTimesOut = true;
    const each = await asPartner(() => previewPartnerGroup(group, auth, { limit: 100 }));
    const sorted = (r: typeof once) => ({ ...r, devices: [...r.devices].sort((x, y) => x.id.localeCompare(y.id)) });
    expect(sorted(once)).toEqual(sorted(each));
    expect(once).toMatchObject({ total: 6, partial: false, evaluatedOrgs: 3, totalOrgs: 3 });
  });

  runDb('after the database cancels a query, the same request can still ask an organization', async () => {
    const client = await createIntegrationTestClient(app, { scope: 'partner' });
    const f = await fleet(client);
    // Cancelled by the database for real: the fallback relies on the request surviving it.
    const slow = await withDbAccessContext(
      { scope: 'partner', orgId: null, accessibleOrgIds: [f.a.id], accessiblePartnerIds: [client.env.partner.id], userId: client.env.user.id } as Parameters<typeof withDbAccessContext>[0],
      async () => {
        const real = await vi.importActual<typeof import('../../services/filterEngine')>('../../services/filterEngine');
        const cancelled = await real.withFilterStatementTimeout((tx) => tx.execute(sql`SELECT pg_sleep(1)`), { timeoutMs: 50 })
          .catch((error: unknown) => error);
        return { cancelled, after: await real.evaluateFilterWithPreview(WINDOWS, { orgId: f.a.id, previewLimit: 10 }) };
      });
    expect(slow.cancelled).toBeInstanceOf(FilterQueryTimeoutError);
    expect(slow.after.totalCount).toBe(3);
  });
});
