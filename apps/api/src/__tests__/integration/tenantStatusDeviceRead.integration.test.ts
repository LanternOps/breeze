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
import { beforeEach, describe, expect, it } from 'vitest';

import { withDbAccessContext, type DbAccessContext } from '../../db';
import { readAgentTenantStateForDevice } from '../../services/tenantStatus';
import { deviceTenantAcceptsCommand } from '../../services/tenantWorkEligibility';
import { createOrganization, createPartner, createSite } from './db-utils';
import { insertDevice } from './unassignedPoolFixtures';

type OrgStatus = 'active' | 'suspended' | 'trial' | 'churned' | 'offboarding';
type PartnerStatus = 'pending' | 'active' | 'suspended' | 'churned' | 'offboarding';

async function deviceIn(options: {
  partnerStatus?: PartnerStatus;
  orgStatus?: OrgStatus;
  orgDeletedAt?: Date;
}): Promise<{ deviceId: string; orgId: string }> {
  const partner = await createPartner({ status: options.partnerStatus ?? 'active' });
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

  it('answers not found for a device id with no row', async () => {
    await expect(asOtherOrg(() => readAgentTenantStateForDevice(randomUUID()))).resolves.toEqual({ found: false });
  });
});
