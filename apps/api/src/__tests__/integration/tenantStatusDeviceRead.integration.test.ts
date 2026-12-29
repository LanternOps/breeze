/**
 * The device-keyed tenant status read, against real Postgres.
 *
 * New commands are created only for a device whose organization and partner
 * are active (services/tenantWorkEligibility.ts). The unit suites replace the
 * read; this file runs the real one, from a request context scoped to a
 * different organization, so the answer does not depend on what the caller
 * can see.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/tenantStatusDeviceRead.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { organizations } from '../../db/schema';
import { orgAcceptsWorkOnHeldTransaction } from '../../services/heldTenantStatus';
import { readAgentTenantStateForDevice } from '../../services/tenantStatus';
import { deviceTenantAcceptsCommand } from '../../services/tenantWorkEligibility';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { insertDevice } from './unassignedPoolFixtures';

type OrgStatus = 'active' | 'suspended' | 'trial' | 'churned' | 'offboarding';
type PartnerStatus = 'pending' | 'active' | 'suspended' | 'churned' | 'offboarding';

async function deviceIn(options: {
  partnerStatus?: PartnerStatus;
  orgStatus?: OrgStatus;
  orgDeletedAt?: Date;
  partnerDeletedAt?: Date;
}): Promise<{ deviceId: string; orgId: string }> {
  const partner = await createPartner({
    status: options.partnerStatus ?? 'active',
    ...(options.partnerDeletedAt ? { deletedAt: options.partnerDeletedAt } : {}),
  });
  const org = await createOrganization({
    partnerId: partner.id,
    status: options.orgStatus ?? 'active',
    ...(options.orgDeletedAt ? { deletedAt: options.orgDeletedAt } : {}),
  });
  const site = await createSite({ orgId: org.id });
  const device = await insertDevice(org.id, site.id);
  return { deviceId: device.id, orgId: org.id };
}

describe('device-keyed tenant status read (real Postgres)', () => {
  let callerContext: DbAccessContext;

  beforeEach(async () => {
    const callerPartner = await createPartner();
    const callerOrg = await createOrganization({ partnerId: callerPartner.id });
    callerContext = {
      scope: 'organization',
      orgId: callerOrg.id,
      accessibleOrgIds: [callerOrg.id],
      accessiblePartnerIds: [],
      currentPartnerId: callerPartner.id,
    };
  });

  const asOtherOrg = <T>(fn: () => Promise<T>) => withDbAccessContext(callerContext, fn);

  it.each([
    ['an active organization of an active partner', {}, 'active', true],
    ['a trial organization of an active partner', { orgStatus: 'trial' as const }, 'active', true],
    ['a suspended organization', { orgStatus: 'suspended' as const }, null, false],
    ['a soft-deleted organization whose status is still active', { orgDeletedAt: new Date() }, null, false],
    ['an active organization of a pending partner', { partnerStatus: 'pending' as const }, null, false],
    ['an active organization of a suspended partner', { partnerStatus: 'suspended' as const }, null, false],
    ['an offboarding organization of an active partner', { orgStatus: 'offboarding' as const }, 'draining', false],
  ] as const)('answers for a device of %s', async (_label, options, state, accepted) => {
    const { deviceId, orgId } = await deviceIn(options);

    await expect(asOtherOrg(() => readAgentTenantStateForDevice(deviceId))).resolves.toEqual({
      found: true,
      orgId,
      state,
    });
    await expect(
      asOtherOrg(() => deviceTenantAcceptsCommand({ deviceId, commandType: 'script' })),
    ).resolves.toBe(accepted);
    await expect(
      asOtherOrg(() => deviceTenantAcceptsCommand({ deviceId, commandType: 'self_uninstall' })),
    ).resolves.toBe(true);
  });

  it.each([
    ['an active organization of an active partner', {}, true],
    ['a trial organization of an active partner', { orgStatus: 'trial' as const }, true],
    ['a suspended organization', { orgStatus: 'suspended' as const }, false],
    ['a soft-deleted organization whose status is still active', { orgDeletedAt: new Date() }, false],
    ['an active organization of a pending partner', { partnerStatus: 'pending' as const }, false],
    ['an active organization of a suspended partner', { partnerStatus: 'suspended' as const }, false],
    ['an active organization of a soft-deleted partner', { partnerDeletedAt: new Date() }, false],
    ['an offboarding organization of an active partner', { orgStatus: 'offboarding' as const }, false],
  ] as const)('answers the same on a held tenant-scoped transaction for %s', async (_label, options, accepted) => {
    const { deviceId, orgId } = await deviceIn(options);
    const own: DbAccessContext = { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [] };
    await expect(withDbAccessContext(own, async () => {
      const held = await orgAcceptsWorkOnHeldTransaction(orgId);
      // The read leaves the caller's scope as it was.
      expect(await db.execute(sql`SELECT current_setting('breeze.scope') AS scope`)).toMatchObject([{ scope: 'organization' }]);
      return held;
    })).resolves.toBe(accepted);
    await expect(deviceTenantAcceptsCommand({ deviceId, commandType: 'script' })).resolves.toBe(accepted);
  });

  it('reads on the held transaction, not on a second connection', async () => {
    const { orgId } = await deviceIn({});
    await expect(withSystemDbAccessContext(async () => {
      // Uncommitted, so only this connection sees it.
      await db.update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, orgId));
      return orgAcceptsWorkOnHeldTransaction(orgId);
    })).resolves.toBe(false);
  });

  it('refuses for an organization outside the caller\'s scope or with no row', async () => {
    const { orgId } = await deviceIn({});
    await expect(asOtherOrg(() => orgAcceptsWorkOnHeldTransaction(orgId))).resolves.toBe(false);
    await expect(withSystemDbAccessContext(() => orgAcceptsWorkOnHeldTransaction(randomUUID()))).resolves.toBe(false);
  });

  it('pins the resolver in the catalog: SECURITY DEFINER, fixed search_path, EXECUTE only for breeze_app', async () => {
    const rows = await getTestDb().execute(sql`
      SELECT p.prosecdef, p.proconfig, has_function_privilege('breeze_app', p.oid, 'EXECUTE') AS app_exec,
             EXISTS (
               SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
             ) AS public_exec
        FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'breeze_org_tenant_status'`);
    expect(Array.from(rows)).toEqual([
      { prosecdef: true, proconfig: ['search_path=pg_catalog, public'], app_exec: true, public_exec: false },
    ]);
  });

  it('answers not found for a device id with no row', async () => {
    await expect(asOtherOrg(() => readAgentTenantStateForDevice(randomUUID()))).resolves.toEqual({ found: false });
  });
});
