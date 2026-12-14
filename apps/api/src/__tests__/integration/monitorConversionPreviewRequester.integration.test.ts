/**
 * Real-Postgres coverage for the queued conversion preview's requester check
 * (`restoreQueuedPreviewAuth`, services/monitors/conversion/previewScope.ts):
 * the restored authority is re-derived from the live membership rows, and the
 * queued snapshot can only be equal to it or narrower, on the org list, the
 * partner-wide access value and the organization's partner.
 */
import './setup';

import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { organizations, partners, partnerUsers } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { canManagePartnerWidePolicies } from '../../services/partnerWideAccess';
import { restoreQueuedPreviewAuth, snapshotPreviewAccess } from '../../services/monitors/conversion/previewScope';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const READ = [{ resource: 'alerts', action: 'read' }];

async function fixture() {
  const partner = await createPartner();
  const otherPartner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const quick = await createOrganization({ partnerId: partner.id, type: 'quick_support' });
  const partnerRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(partnerRole.id, READ);

  const partnerMember = async (orgAccess: 'all' | 'selected', orgIds?: string[]) => {
    const user = await createUser({ partnerId: partner.id });
    await assignUserToPartner(user.id, partner.id, partnerRole.id, orgAccess);
    if (orgIds) {
      await getTestDb().update(partnerUsers).set({ orgIds }).where(eq(partnerUsers.userId, user.id));
    }
    return user;
  };

  const orgRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id });
  await grantRolePermissions(orgRole.id, READ);
  const orgUser = await createUser({ partnerId: partner.id, orgId: orgA.id });
  await assignUserToOrganization(orgUser.id, orgA.id, orgRole.id);

  return { partner, otherPartner, orgA, orgB, quick, partnerMember, orgUser };
}

function authFor(user: { id: string; email: string; name: string }, fields: Partial<AuthContext>): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: user.id, email: user.email, name: user.name, isPlatformAdmin: false },
    token: null,
    partnerId: null,
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: [],
    canAccessOrg: () => false,
    orgCondition: () => undefined,
    ...fields,
  } as AuthContext;
}

describe('queued conversion preview requester (live rows)', () => {
  it('refuses a snapshot claiming "all" for a member whose live access is "selected"', async () => {
    const f = await fixture();
    const member = await f.partnerMember('selected', [f.orgA.id, f.orgB.id]);
    const snapshot = snapshotPreviewAccess(authFor(member, {
      partnerId: f.partner.id, partnerOrgAccess: 'all', accessibleOrgIds: [f.orgA.id],
    }));

    await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('restores "all" for a member whose live access is "all"', async () => {
    const f = await fixture();
    const member = await f.partnerMember('all');
    const snapshot = snapshotPreviewAccess(authFor(member, {
      partnerId: f.partner.id, partnerOrgAccess: 'all', accessibleOrgIds: [f.orgA.id, f.orgB.id, f.quick.id],
    }));

    const restored = await restoreQueuedPreviewAuth(snapshot);
    expect(canManagePartnerWidePolicies(restored)).toBe(true);
  });

  it('restores "selected" with the list the request path computes, and with a narrower one', async () => {
    const f = await fixture();
    const member = await f.partnerMember('selected', [f.orgA.id, f.orgB.id]);

    // The request path adds the partner's quick-support org to a selected list.
    const same = await restoreQueuedPreviewAuth(snapshotPreviewAccess(authFor(member, {
      partnerId: f.partner.id, partnerOrgAccess: 'selected', accessibleOrgIds: [f.orgA.id, f.orgB.id, f.quick.id],
    })));
    expect(canManagePartnerWidePolicies(same)).toBe(false);

    const narrower = await restoreQueuedPreviewAuth(snapshotPreviewAccess(authFor(member, {
      partnerId: f.partner.id, partnerOrgAccess: 'selected', accessibleOrgIds: [f.orgA.id],
    })));
    expect(narrower.accessibleOrgIds).toEqual([f.orgA.id]);
  });

  it('refuses a "selected" snapshot listing an org the live selection no longer has', async () => {
    const f = await fixture();
    const member = await f.partnerMember('selected', [f.orgA.id]);
    const snapshot = snapshotPreviewAccess(authFor(member, {
      partnerId: f.partner.id, partnerOrgAccess: 'selected', accessibleOrgIds: [f.orgA.id, f.orgB.id],
    }));

    await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('restores an organization snapshot only under the org\'s live partner', async () => {
    const f = await fixture();
    const base = { scope: 'organization' as const, orgId: f.orgA.id, accessibleOrgIds: [f.orgA.id] };

    const restored = await restoreQueuedPreviewAuth(snapshotPreviewAccess(authFor(f.orgUser, { ...base, partnerId: f.partner.id })));
    expect(restored.orgId).toBe(f.orgA.id);

    await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(authFor(f.orgUser, { ...base, partnerId: f.otherPartner.id }))))
      .rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses an organization snapshot once the organization is no longer active', async () => {
    const f = await fixture();
    const snapshot = snapshotPreviewAccess(authFor(f.orgUser, {
      scope: 'organization', orgId: f.orgA.id, partnerId: f.partner.id, accessibleOrgIds: [f.orgA.id],
    }));
    await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, f.orgA.id));

    await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses a partner snapshot once the partner is no longer active', async () => {
    const f = await fixture();
    const member = await f.partnerMember('all');
    const snapshot = snapshotPreviewAccess(authFor(member, {
      partnerId: f.partner.id, partnerOrgAccess: 'all', accessibleOrgIds: [f.orgA.id, f.orgB.id, f.quick.id],
    }));
    await getTestDb().update(partners).set({ status: 'suspended' }).where(eq(partners.id, f.partner.id));

    await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });
});
