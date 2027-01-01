/**
 * Shared fixture of the `POST /devices/query` integration suites (feature
 * #13852 W1a): two partners, real access tokens, and the assembled device
 * routes, so every request goes through the real auth middleware, the request
 * RLS context and the unprivileged `breeze_app` role.
 */
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { devices, discoveredAssets, manualAssets, organizationUsers, users } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { deviceRoutes } from '../../routes/devices';

export type DeviceRow = typeof devices.$inferInsert;
export type NetworkAssetRow = typeof discoveredAssets.$inferInsert;
export type ManualAssetRow = typeof manualAssets.$inferInsert;

export interface Caller {
  token: string;
  /** POST to `/devices/query`, or to `path` under `/devices` (W3a1: `/query/targets`, `/query/export`). */
  post(body: unknown, path?: string): Promise<Response>;
}

export const app = new Hono().route('/devices', deviceRoutes);

async function tokenFor(opts: {
  userId: string; email: string; roleId: string; scope: 'system' | 'partner' | 'organization'; partnerId: string | null; orgId: string | null;
}): Promise<string> {
  return createAccessToken({
    sub: opts.userId,
    email: opts.email,
    roleId: opts.roleId,
    orgId: opts.orgId,
    partnerId: opts.partnerId,
    scope: opts.scope,
    mfa: false,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
}

function caller(token: string): Caller {
  return {
    token,
    post: async (body: unknown, path = '/query') => app.request(`/devices${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  };
}

/** A partner user; `orgAccess` as partner_users stores it. */
export async function partnerCaller(partnerId: string, orgAccess: 'all' | 'none' = 'all'): Promise<Caller> {
  const user = await createUser({ partnerId, email: `list-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partnerId, role.id, orgAccess);
  return caller(await tokenFor({ userId: user.id, email: user.email, roleId: role.id, scope: 'partner', partnerId, orgId: null }));
}

/** An organization user; `siteIds` restricts it to those sites (an empty list: to none). */
export async function orgCaller(partnerId: string, orgId: string, siteIds?: string[]): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `list-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) {
    await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  }
  return caller(await tokenFor({ userId: user.id, email: user.email, roleId: role.id, scope: 'organization', partnerId, orgId }));
}

/** A platform admin on a system-scope token; `homePartnerId` only satisfies `users.partner_id`. */
export async function systemCaller(homePartnerId: string): Promise<Caller> {
  const user = await createUser({ partnerId: homePartnerId, email: `list-system-${randomUUID()}@example.com` });
  await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  const role = await createRole({ scope: 'system' });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  return caller(await tokenFor({ userId: user.id, email: user.email, roleId: role.id, scope: 'system', partnerId: null, orgId: null }));
}

export async function insertDevices(rows: Array<Partial<DeviceRow> & Pick<DeviceRow, 'orgId' | 'siteId'>>): Promise<string[]> {
  const values = rows.map((row) => {
    const id = row.id ?? randomUUID();
    return {
      agentId: id,
      hostname: `list-${id.slice(0, 8)}`,
      status: 'online' as const,
      osType: 'linux' as const,
      osVersion: 'test',
      architecture: 'amd64',
      agentVersion: '1.0.0',
      ...row,
      id,
    };
  });
  if (values.length > 0) await getTestDb().insert(devices).values(values);
  return values.map((value) => value.id);
}

let nextIp = 1;
/** A unique private IPv4 address per call (an organization's scanned IPs are unique). */
function uniqueIp(): string {
  const n = nextIp++;
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
}

/** Network assets (`discovered_assets`): approved and unlinked unless the row says otherwise. */
export async function insertNetworkAssets(rows: Array<Partial<NetworkAssetRow> & Pick<NetworkAssetRow, 'orgId' | 'siteId'>>): Promise<string[]> {
  const values = rows.map((row) => ({
    ipAddress: uniqueIp(),
    hostname: `net-${randomUUID().slice(0, 8)}`,
    approvalStatus: 'approved' as const,
    assetType: 'printer' as const,
    ...row,
    id: row.id ?? randomUUID(),
  }));
  if (values.length > 0) await getTestDb().insert(discoveredAssets).values(values);
  return values.map((value) => value.id);
}

/** Manual assets (`manual_assets`): not retired and unlinked unless the row says otherwise. */
export async function insertManualAssets(rows: Array<Partial<ManualAssetRow> & Pick<ManualAssetRow, 'orgId' | 'siteId'>>): Promise<string[]> {
  const values = rows.map((row) => ({
    name: `manual-${randomUUID().slice(0, 8)}`,
    assetType: 'unknown' as const,
    ...row,
    id: row.id ?? randomUUID(),
  }));
  if (values.length > 0) await getTestDb().insert(manualAssets).values(values);
  return values.map((value) => value.id);
}

export interface TwoPartners {
  p1: { id: string; orgA: string; orgB: string; holding: string; siteA1: string; siteA2: string; siteB1: string; siteHolding: string };
  p2: { id: string; orgC: string; siteC1: string };
}

export async function seedTwoPartners(): Promise<TwoPartners> {
  const partner1 = await createPartner();
  const partner2 = await createPartner();
  const orgA = await createOrganization({ partnerId: partner1.id });
  const orgB = await createOrganization({ partnerId: partner1.id });
  const holding = await createOrganization({ partnerId: partner1.id, type: 'unassigned_pool', name: `Holding ${randomUUID().slice(0, 6)}` });
  const orgC = await createOrganization({ partnerId: partner2.id });
  const [siteA1, siteA2, siteB1, siteHolding, siteC1] = await Promise.all([
    createSite({ orgId: orgA.id }), createSite({ orgId: orgA.id }), createSite({ orgId: orgB.id }),
    createSite({ orgId: holding.id }), createSite({ orgId: orgC.id }),
  ]);
  return {
    p1: { id: partner1.id, orgA: orgA.id, orgB: orgB.id, holding: holding.id, siteA1: siteA1!.id, siteA2: siteA2!.id, siteB1: siteB1!.id, siteHolding: siteHolding!.id },
    p2: { id: partner2.id, orgC: orgC.id, siteC1: siteC1!.id },
  };
}

export const listQuery = (overrides: Record<string, unknown> = {}) => ({ scope: {}, class: 'agent', page: 1, pageSize: 200, ...overrides });

/** The row ids (`class:id`) of one page with the class counts, after asserting a 200. */
export async function rowsOf(res: Response): Promise<{ rowIds: string[]; total: number | null; classCounts?: Record<string, number> }> {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const body = await res.json() as { data: Array<{ rowId: string }>; pagination: { total: number | null }; classCounts?: Record<string, number> };
  return { rowIds: body.data.map((row) => row.rowId), total: body.pagination.total, classCounts: body.classCounts };
}

/** The ids of one page, after asserting a 200. */
export async function idsOf(res: Response): Promise<{ ids: string[]; total: number | null }> {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const body = await res.json() as { data: Array<{ id: string }>; pagination: { total: number | null } };
  return { ids: body.data.map((row) => row.id), total: body.pagination.total };
}
