import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPermissions } from '../permissions';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    userRows: [] as Array<{ status: string; isPlatformAdmin: boolean }>,
    userLockModes: [] as string[],
    activeTenant: vi.fn(async (_orgId: string): Promise<{ orgId: string; partnerId: string } | null> => null),
    getUserPermissions: vi.fn(async (
      _userId: string,
      _context: { orgId?: string; partnerId?: string },
      _options?: { bypassCache?: boolean },
    ): Promise<UserPermissions | null> => null),
  },
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => {
            const rows = Promise.resolve(mocks.userRows) as Promise<unknown[]> & { for?: (mode: string) => Promise<unknown[]> };
            rows.for = (mode: string) => { mocks.userLockModes.push(mode); return Promise.resolve(mocks.userRows); };
            return rows;
          }),
        })),
      })),
    })),
  },
}));

vi.mock('../tenantStatus', () => ({ getActiveOrgTenant: mocks.activeTenant }));

const { partnerWide } = vi.hoisted(() => ({ partnerWide: { override: null as boolean | null } }));
vi.mock('../partnerWideAccess', async (importActual) => {
  const actual = await importActual<typeof import('../partnerWideAccess')>();
  return {
    ...actual,
    canManagePartnerWidePolicies: vi.fn((auth: Parameters<typeof actual.canManagePartnerWidePolicies>[0]) =>
      partnerWide.override ?? actual.canManagePartnerWidePolicies(auth)),
  };
});

vi.mock('../permissions', async (importActual) => ({
  ...(await importActual<typeof import('../permissions')>()),
  getUserPermissions: mocks.getUserPermissions,
}));

import { canManagePartnerWidePolicies } from '../partnerWideAccess';
import { consentInitiatorHoldsAuthorityInTransaction } from './consentInitiatorAuthority';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const ORGS_WRITE = { resource: 'organizations', action: 'write' };
const ORGS_READ = { resource: 'organizations', action: 'read' };

function orgMember(overrides: Partial<UserPermissions> = {}): UserPermissions {
  return {
    permissions: [ORGS_WRITE], partnerId: null, orgId: ORG_ID, roleId: 'role-org', scope: 'organization',
    ...overrides,
  };
}

function partnerMember(overrides: Partial<UserPermissions> = {}): UserPermissions {
  return {
    permissions: [ORGS_WRITE], partnerId: PARTNER_ID, orgId: null, roleId: 'role-partner', scope: 'partner',
    orgAccess: 'all', ...overrides,
  };
}

/** Resolves the org axis and the partner axis independently, as getUserPermissions does. */
function memberships(axes: { org?: UserPermissions | null; partner?: UserPermissions | null }) {
  mocks.getUserPermissions.mockImplementation(async (_userId, context) => {
    if (context.orgId) return axes.org ?? null;
    if (context.partnerId) return axes.partner ?? null;
    return null;
  });
}

const check = () => consentInitiatorHoldsAuthorityInTransaction({ userId: USER_ID, orgId: ORG_ID });

beforeEach(() => {
  vi.clearAllMocks();
  partnerWide.override = null;
  mocks.userRows = [{ status: 'active', isPlatformAdmin: false }];
  mocks.userLockModes = [];
  mocks.activeTenant.mockResolvedValue({ orgId: ORG_ID, partnerId: PARTNER_ID });
  memberships({});
});

describe('consent initiator authority', () => {
  it('reads the user row FOR SHARE, so a revocation updating it is ordered before or after the bind, never beside it', async () => {
    memberships({ org: orgMember() });
    await expect(check()).resolves.toBe(true);
    expect(mocks.userLockModes).toEqual(['share']);
  });

  it('admits an active org member whose role still grants organizations:write with no site restriction', async () => {
    memberships({ org: orgMember() });
    await expect(check()).resolves.toBe(true);
    expect(mocks.getUserPermissions).toHaveBeenCalledWith(USER_ID, { orgId: ORG_ID }, { bypassCache: true });
  });

  it('admits a partner member with access to every org whose role grants organizations:write', async () => {
    memberships({ partner: partnerMember() });
    await expect(check()).resolves.toBe(true);
    expect(mocks.getUserPermissions).toHaveBeenCalledWith(USER_ID, { partnerId: PARTNER_ID }, { bypassCache: true });
  });

  it('admits a platform administrator', async () => {
    mocks.userRows = [{ status: 'active', isPlatformAdmin: true }];
    await expect(check()).resolves.toBe(true);
  });

  it('refuses a user who is no longer active', async () => {
    mocks.userRows = [{ status: 'disabled', isPlatformAdmin: false }];
    memberships({ org: orgMember() });
    await expect(check()).resolves.toBe(false);
  });

  it('refuses a user that no longer exists', async () => {
    mocks.userRows = [];
    await expect(check()).resolves.toBe(false);
  });

  it('refuses when the organization or its partner is no longer active', async () => {
    mocks.activeTenant.mockResolvedValue(null);
    memberships({ org: orgMember(), partner: partnerMember() });
    await expect(check()).resolves.toBe(false);
  });

  it('refuses a user with no membership left', async () => {
    await expect(check()).resolves.toBe(false);
  });

  it('refuses an org member whose role lost organizations:write', async () => {
    memberships({ org: orgMember({ permissions: [ORGS_READ] }) });
    await expect(check()).resolves.toBe(false);
  });

  it('refuses an org member who is now restricted to some sites', async () => {
    memberships({ org: orgMember({ allowedSiteIds: ['55555555-5555-4555-8555-555555555555'] }) });
    await expect(check()).resolves.toBe(false);
    memberships({ org: orgMember({ allowedSiteIds: [] }) });
    await expect(check()).resolves.toBe(false);
  });

  it('refuses a partner member limited to selected orgs, even when this org is selected', async () => {
    memberships({ partner: partnerMember({ orgAccess: 'selected', allowedOrgIds: [ORG_ID] }) });
    await expect(check()).resolves.toBe(false);
  });

  it('refuses a partner member whose role lost organizations:write', async () => {
    memberships({ partner: partnerMember({ permissions: [ORGS_READ] }) });
    await expect(check()).resolves.toBe(false);
  });

  it('refuses an org-axis answer for a different organization', async () => {
    memberships({ org: orgMember({ orgId: OTHER_ORG_ID }) });
    await expect(check()).resolves.toBe(false);
  });

  it('admits through the partner axis when the org membership alone does not qualify', async () => {
    memberships({ org: orgMember({ permissions: [ORGS_READ] }), partner: partnerMember() });
    await expect(check()).resolves.toBe(true);
  });

  it('decides the partner axis with the server\'s partner-wide capability check, so the two cannot drift', async () => {
    memberships({ partner: partnerMember() });
    partnerWide.override = false;
    await expect(check()).resolves.toBe(false);
    expect(canManagePartnerWidePolicies).toHaveBeenCalledWith({ scope: 'partner', partnerOrgAccess: 'all' });
  });
});
