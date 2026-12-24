/**
 * The number of the target picker against real Postgres as `breeze_app`: all
 * devices (`GET /devices/options`) and a filter (`POST /filters/preview`), for
 * the owner of the target and with the caller's own rights.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { expect, it, describe } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { organizationUsers, partnerUsers } from '../../db/schema';
import { deviceRoutes } from '../../routes/devices';
import { filterRoutes } from '../../routes/filters';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { insertDevices, seedTwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/devices', deviceRoutes).route('/filters', filterRoutes);
const rule = (field: string, value: string) => ({ operator: 'AND', conditions: [{ field, operator: 'equals', value }] });

async function login(opts: { partnerId: string; orgId?: string; siteIds?: string[]; onlyOrgs?: string[] }) {
  const { partnerId, orgId } = opts;
  const scope = orgId ? 'organization' as const : 'partner' as const;
  const user = await createUser({ partnerId, ...(orgId ? { orgId } : {}), email: `count-${randomUUID()}@example.com` });
  const role = await createRole(orgId ? { scope, orgId } : { scope, partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  if (orgId) await assignUserToOrganization(user.id, orgId, role.id);
  else await assignUserToPartner(user.id, partnerId, role.id, opts.onlyOrgs ? 'selected' : 'all');
  if (opts.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: opts.siteIds }).where(eq(organizationUsers.userId, user.id));
  if (opts.onlyOrgs) await getTestDb().update(partnerUsers).set({ orgIds: opts.onlyOrgs }).where(eq(partnerUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: orgId ?? null, partnerId, scope, mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const read = async (res: Response) => {
    if (res.status !== 200) throw new Error(`${res.status}: ${await res.text()}`);
    return res.json();
  };
  return {
    all: async (query: string) => {
      const { page } = await read(await app.request(`/devices/options?limit=1&${query}`, { headers }));
      return [page.total, page.organizationCount, page.partial];
    },
    filter: async (owner: string, conditions: unknown, query = '') => {
      const { data } = await read(await app.request(`/filters/preview${query}`, {
        method: 'POST', headers, body: JSON.stringify({ conditions, owner, forRun: true, limit: 1 }),
      }));
      return [data.totalCount, data.organizationCount, data.partial, data.runRefused];
    },
  };
}

describe('the number of the target picker', () => {
  runDb('counts what a run of the owner reaches, and says when the caller sees only part of it', async () => {
    const { p1, p2 } = await seedTwoPartners();
    await insertDevices([
      { orgId: p1.orgA, siteId: p1.siteA1 },
      { orgId: p1.orgA, siteId: p1.siteA1, osType: 'windows' },
      { orgId: p1.orgA, siteId: p1.siteA2 },
      { orgId: p1.orgA, siteId: p1.siteA2, status: 'decommissioned' },
      { orgId: p1.orgB, siteId: p1.siteB1 },
      { orgId: p1.orgB, siteId: p1.siteB1, status: 'decommissioned' },
      { orgId: p1.orgB, siteId: p1.siteB1, status: 'quarantined' },
      { orgId: p2.orgC, siteId: p2.siteC1 },
    ]);
    const linux = rule('osType', 'linux');
    const orgA = `orgId=${p1.orgA}`;
    const reachable = 'excludeStatus=quarantined';

    const partner = await login({ partnerId: p1.id });
    expect(await partner.all(`owner=partner&${reachable}`)).toEqual([4, 2, false]);
    expect(await partner.all('owner=partner')).toEqual([5, 2, false]);
    expect(await partner.filter('partner', linux)).toEqual([3, 2, false, undefined]);
    expect(await partner.filter('partner', rule('osType', 'windows'))).toEqual([1, 1, false, undefined]);
    const linuxOrQuarantined = { operator: 'OR', conditions: [...linux.conditions, ...rule('status', 'quarantined').conditions] };
    expect(await partner.filter('partner', linuxOrQuarantined)).toEqual([3, 2, false, undefined]);
    expect(await partner.filter('partner', rule('status', 'quarantined'))).toEqual([0, 0, false, undefined]);
    expect(await partner.filter('partner', rule('hostname', 'x'))).toEqual([0, 0, false, { fields: ['hostname'] }]);
    expect(await partner.all(`owner=organization&${orgA}`)).toEqual([3, 1, false]);
    expect(await partner.filter('organization', linux, `?${orgA}`)).toEqual([2, 1, false, undefined]);

    const oneOrg = await login({ partnerId: p1.id, onlyOrgs: [p1.orgB] });
    expect(await oneOrg.all(`owner=partner&${reachable}`)).toEqual([1, 1, true]);
    expect(await oneOrg.filter('partner', linux)).toEqual([1, 1, true, undefined]);

    const orgUser = await login({ partnerId: p1.id, orgId: p1.orgA });
    expect(await orgUser.all(`owner=organization&${orgA}`)).toEqual([3, 1, false]);
    expect(await orgUser.all('owner=partner')).toEqual([3, 1, true]);

    const oneSite = await login({ partnerId: p1.id, orgId: p1.orgA, siteIds: [p1.siteA2] });
    expect(await oneSite.all(`owner=organization&${orgA}`)).toEqual([1, 1, true]);
    expect(await oneSite.filter('organization', linux, `?${orgA}`)).toEqual([1, 1, true, undefined]);

    // A group no run accepts: the reason is for who sees the whole target.
    const group = rule('groupId', randomUUID());
    expect(await partner.filter('organization', group, `?${orgA}`)).toEqual([0, 0, false, { fields: [] }]);
    expect(await oneSite.filter('organization', group, `?${orgA}`)).toEqual([0, 0, true, undefined]);
  });
});
