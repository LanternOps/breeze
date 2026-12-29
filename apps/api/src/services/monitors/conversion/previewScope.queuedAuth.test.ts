/**
 * A queued conversion preview re-derives the requester's authority from the
 * live user row and permission store; the queued snapshot can only narrow it,
 * never grant it. System scope is honoured only for a live platform admin.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../../../middleware/auth';
import type { UserPermissions } from '../../permissions';

const mocks = vi.hoisted(() => ({
  selectResults: [] as unknown[][],
  getUserPermissions: vi.fn(),
  computeAccessibleOrgIds: vi.fn(),
  assertActiveTenantContext: vi.fn(),
}));

vi.mock('../../../db', () => {
  const select = vi.fn(() => {
    const rows = mocks.selectResults.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'innerJoin']) chain[m] = vi.fn(() => chain);
    chain.limit = vi.fn(async () => rows);
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
    return chain;
  });
  return {
    db: { select },
    getCurrentDbAccessContext: () => undefined,
    runOutsideDbContext: <T>(fn: () => T): T => fn(),
    withSystemDbAccessContext: <T>(fn: () => T): T => fn(),
  };
});
vi.mock('../../permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../permissions')>()),
  getUserPermissions: mocks.getUserPermissions,
}));
// The request path's own org-reach resolver, so the live org list and the live
// partner-wide access value are the ones authMiddleware would compute now.
vi.mock('../../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../middleware/auth')>()),
  computeAccessibleOrgIds: mocks.computeAccessibleOrgIds,
}));
// The request path's live tenant-status check (authMiddleware calls the same function).
vi.mock('../../tenantStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tenantStatus')>()),
  assertActiveTenantContext: mocks.assertActiveTenantContext,
}));
vi.mock('../../configurationPolicy', () => ({ getConfigPolicy: vi.fn() }));
vi.mock('./loadSources', () => ({ loadPolicySources: vi.fn() }));
vi.mock('./legacyBaseline', () => ({ resolveDeviceIdsForPolicy: vi.fn() }));
vi.mock('./convert', () => ({ ConversionError: class extends Error { constructor(readonly code: string, message: string) { super(message); } } }));

const { authorizePreview, restoreQueuedPreviewAuth, snapshotPreviewAccess } = await import('./previewScope');
const { TenantInactiveError } = await import('../../tenantStatus');

const USER = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const ORG_A = '33333333-3333-4333-8333-333333333333';
const ORG_B = '44444444-4444-4444-8444-444444444444';
const ORG_OTHER = '55555555-5555-4555-8555-555555555555';
const SITE_1 = '66666666-6666-4666-8666-666666666666';
const SITE_2 = '77777777-7777-4777-8777-777777777777';
const ORG_QUICK = '88888888-8888-4888-8888-888888888888';
const PARTNER_OTHER = '99999999-9999-4999-8999-999999999999';
const DEVICE_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const READ = [{ resource: 'alerts', action: 'read' }];

function auth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: USER, email: 'u@example.com', name: 'User', isPlatformAdmin: false },
    token: null,
    partnerId: PARTNER,
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: [ORG_A, ORG_B],
    canAccessOrg: () => true,
    orgCondition: () => undefined,
    ...overrides,
  } as AuthContext;
}

function partnerPerms(overrides: Partial<UserPermissions> = {}): UserPermissions {
  return { permissions: READ, partnerId: PARTNER, orgId: null, roleId: 'r', scope: 'partner', orgAccess: 'all', ...overrides };
}

const liveUser = (overrides: Record<string, unknown> = {}) => ({ id: USER, status: 'active', isPlatformAdmin: false, ...overrides });

const liveReach = (orgIds: string[] | null, partnerOrgAccess: 'all' | 'selected' | 'none' | null) =>
  mocks.computeAccessibleOrgIds.mockResolvedValue({ orgIds, partnerOrgAccess });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selectResults = [];
  // Default live reach: a full-partner member of PARTNER who reaches ORG_A and ORG_B.
  liveReach([ORG_A, ORG_B], 'all');
  mocks.assertActiveTenantContext.mockResolvedValue(undefined);
});

describe('restoreQueuedPreviewAuth', () => {
  it('refuses a system-scope job whose user is not a live platform admin', async () => {
    mocks.selectResults = [[liveUser({ isPlatformAdmin: false })]];
    mocks.getUserPermissions.mockResolvedValue(null);
    const snapshot = snapshotPreviewAccess(auth({ scope: 'system', partnerId: null, accessibleOrgIds: null }));

    await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses a system-scope job with no live user behind it', async () => {
    mocks.selectResults = [[]];
    const snapshot = snapshotPreviewAccess(auth({ scope: 'system', partnerId: null, accessibleOrgIds: null }));

    await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('restores a system-scope job for a live platform admin', async () => {
    mocks.selectResults = [[liveUser({ isPlatformAdmin: true })]];
    mocks.getUserPermissions.mockResolvedValue({ permissions: [{ resource: '*', action: '*' }], partnerId: null, orgId: null, roleId: 'r', scope: 'system' });
    const snapshot = snapshotPreviewAccess(auth({ scope: 'system', partnerId: null, accessibleOrgIds: null }));

    const restored = await restoreQueuedPreviewAuth(snapshot);
    expect(restored.scope).toBe('system');
    expect(restored.canAccessOrg(ORG_OTHER)).toBe(true);
  });

  it('restores a partner job whose live authority still covers the snapshot', async () => {
    mocks.selectResults = [[liveUser()]];
    mocks.getUserPermissions.mockResolvedValue(partnerPerms());

    const restored = await restoreQueuedPreviewAuth(snapshotPreviewAccess(auth()));
    expect(restored.scope).toBe('partner');
    expect(restored.canAccessOrg(ORG_A)).toBe(true);
    expect(restored.canAccessOrg(ORG_OTHER)).toBe(false);
    expect(mocks.getUserPermissions).toHaveBeenCalledWith(USER, { partnerId: PARTNER }, { bypassCache: true });
  });

  it('refuses a disabled user', async () => {
    mocks.selectResults = [[liveUser({ status: 'disabled' })]];
    mocks.getUserPermissions.mockResolvedValue(partnerPerms());
    await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(auth()))).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses when the live permissions resolve to a different scope', async () => {
    mocks.selectResults = [[liveUser()]];
    mocks.getUserPermissions.mockResolvedValue(partnerPerms({ scope: 'organization', orgId: ORG_A }));
    await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(auth()))).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses a snapshot listing an org the live selected-org list no longer has', async () => {
    mocks.selectResults = [[liveUser()]];
    mocks.getUserPermissions.mockResolvedValue(partnerPerms({ orgAccess: 'selected', allowedOrgIds: [ORG_A] }));
    liveReach([ORG_A], 'selected');
    await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(auth()))).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses a snapshot listing an org outside the live partner', async () => {
    mocks.selectResults = [[liveUser()]];
    mocks.getUserPermissions.mockResolvedValue(partnerPerms());
    const snapshot = snapshotPreviewAccess(auth({ accessibleOrgIds: [ORG_A, ORG_OTHER] }));
    // The live reach of the partner never lists another partner's org.
    await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses an unrestricted org list outside system scope', async () => {
    mocks.selectResults = [[liveUser()]];
    mocks.getUserPermissions.mockResolvedValue(partnerPerms());
    await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(auth({ accessibleOrgIds: null })))).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses a snapshot whose site ceiling is wider than the live one', async () => {
    mocks.selectResults = [[liveUser()]];
    mocks.getUserPermissions.mockResolvedValue(partnerPerms({ allowedSiteIds: [SITE_1] }));
    const wider = snapshotPreviewAccess(auth({ allowedSiteIds: [SITE_1, SITE_2] }));
    await expect(restoreQueuedPreviewAuth(wider)).rejects.toMatchObject({ code: 'partner_wide_denied' });
    mocks.selectResults = [[liveUser()]];
    const none = snapshotPreviewAccess(auth({ allowedSiteIds: undefined }));
    await expect(restoreQueuedPreviewAuth(none)).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses when the live permissions no longer include the preview read permission', async () => {
    mocks.selectResults = [[liveUser()]];
    mocks.getUserPermissions.mockResolvedValue(partnerPerms({ permissions: [{ resource: 'devices', action: 'read' }] }));
    await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(auth()))).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('restores an organization job only for the same live org membership', async () => {
    const orgAuth = auth({ scope: 'organization', orgId: ORG_A, accessibleOrgIds: [ORG_A] });
    liveReach([ORG_A], null);
    mocks.selectResults = [[liveUser()], [{ partnerId: PARTNER }]];
    mocks.getUserPermissions.mockResolvedValue({ permissions: READ, partnerId: PARTNER, orgId: ORG_A, roleId: 'r', scope: 'organization' });
    const restored = await restoreQueuedPreviewAuth(snapshotPreviewAccess(orgAuth));
    expect(restored.orgId).toBe(ORG_A);
    expect(mocks.getUserPermissions).toHaveBeenCalledWith(USER, { partnerId: PARTNER, orgId: ORG_A }, { bypassCache: true });

    mocks.selectResults = [[liveUser()], [{ partnerId: PARTNER }]];
    mocks.getUserPermissions.mockResolvedValue({ permissions: READ, partnerId: PARTNER, orgId: ORG_B, roleId: 'r', scope: 'organization' });
    await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(orgAuth))).rejects.toMatchObject({ code: 'partner_wide_denied' });
  });

  it('refuses a malformed snapshot without reading the database', async () => {
    await expect(restoreQueuedPreviewAuth({ auth: { scope: 'system' }, dbContext: {} } as never)).rejects.toMatchObject({ code: 'partner_wide_denied' });
    await expect(restoreQueuedPreviewAuth(undefined as never)).rejects.toMatchObject({ code: 'partner_wide_denied' });
    expect(mocks.getUserPermissions).not.toHaveBeenCalled();
  });
  describe('the partner-wide access value', () => {
    it('refuses a snapshot claiming "all" for a user whose live access is "selected"', async () => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms({ orgAccess: 'selected', allowedOrgIds: [ORG_A, ORG_B] }));
      liveReach([ORG_A, ORG_B], 'selected');
      const snapshot = snapshotPreviewAccess(auth({ partnerOrgAccess: 'all', accessibleOrgIds: [ORG_A] }));
      await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });

    it('refuses a snapshot claiming "all" for a user whose live access is "none"', async () => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms({ orgAccess: 'none' }));
      liveReach([], 'none');
      const snapshot = snapshotPreviewAccess(auth({ partnerOrgAccess: 'all', accessibleOrgIds: [] }));
      await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });

    it('refuses a snapshot claiming a partner-wide value outside partner scope', async () => {
      const orgAuth = auth({ scope: 'organization', orgId: ORG_A, accessibleOrgIds: [ORG_A], partnerOrgAccess: 'all' });
      liveReach([ORG_A], null);
      mocks.selectResults = [[liveUser()], [{ partnerId: PARTNER }]];
      mocks.getUserPermissions.mockResolvedValue({ permissions: READ, partnerId: PARTNER, orgId: ORG_A, roleId: 'r', scope: 'organization' });
      await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(orgAuth))).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });

    it('restores "all" for a user whose live access is still "all"', async () => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms());
      const restored = await restoreQueuedPreviewAuth(snapshotPreviewAccess(auth({ partnerOrgAccess: 'all' })));
      expect(restored.partnerOrgAccess).toBe('all');
    });

    it('restores "selected" with the same org list the request path computes now', async () => {
      // The request path adds the partner's quick-support org to a selected list.
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms({ orgAccess: 'selected', allowedOrgIds: [ORG_A] }));
      liveReach([ORG_A, ORG_QUICK], 'selected');
      const snapshot = snapshotPreviewAccess(auth({ partnerOrgAccess: 'selected', accessibleOrgIds: [ORG_A, ORG_QUICK] }));
      const restored = await restoreQueuedPreviewAuth(snapshot);
      expect(restored.partnerOrgAccess).toBe('selected');
      expect(restored.accessibleOrgIds).toEqual([ORG_A, ORG_QUICK]);
    });

    it('restores "selected" with a narrower org list, and a narrower access value', async () => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms({ orgAccess: 'selected', allowedOrgIds: [ORG_A, ORG_B] }));
      liveReach([ORG_A, ORG_B], 'selected');
      const restored = await restoreQueuedPreviewAuth(snapshotPreviewAccess(auth({ partnerOrgAccess: 'selected', accessibleOrgIds: [ORG_A] })));
      expect(restored.accessibleOrgIds).toEqual([ORG_A]);

      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms());
      liveReach([ORG_A, ORG_B], 'all');
      const narrower = await restoreQueuedPreviewAuth(snapshotPreviewAccess(auth({ partnerOrgAccess: 'selected', accessibleOrgIds: [ORG_A] })));
      expect(narrower.partnerOrgAccess).toBe('selected');
    });

    it.each(['ALL', 'constructor', 'toString', '__proto__'])('refuses an unknown partner-wide access value (%s)', async (value) => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms());
      const snapshot = snapshotPreviewAccess(auth({ partnerOrgAccess: value as never }));
      await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });

    it('refuses an org list the live reach no longer has (an org that left the active statuses)', async () => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms());
      liveReach([ORG_A], 'all');
      await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(auth({ partnerOrgAccess: 'all' }))))
        .rejects.toMatchObject({ code: 'partner_wide_denied' });
    });
  });

  describe('the live tenant status', () => {
    const orgSnapshot = () => snapshotPreviewAccess(auth({ scope: 'organization', orgId: ORG_A, accessibleOrgIds: [ORG_A] }));
    const orgLive = () => {
      liveReach([ORG_A], null);
      mocks.selectResults = [[liveUser()], [{ partnerId: PARTNER }]];
      mocks.getUserPermissions.mockResolvedValue({ permissions: READ, partnerId: PARTNER, orgId: ORG_A, roleId: 'r', scope: 'organization' });
    };

    it('checks the snapshot\'s scope, partner and organization the way the request path does, and restores an active tenant', async () => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms());
      await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(auth({ partnerOrgAccess: 'all' })))).resolves.toMatchObject({ scope: 'partner' });
      expect(mocks.assertActiveTenantContext).toHaveBeenCalledWith({ scope: 'partner', partnerId: PARTNER, orgId: null });

      orgLive();
      await expect(restoreQueuedPreviewAuth(orgSnapshot())).resolves.toMatchObject({ orgId: ORG_A });
      expect(mocks.assertActiveTenantContext).toHaveBeenLastCalledWith({ scope: 'organization', partnerId: PARTNER, orgId: ORG_A });
    });

    it('refuses a queued preview for an organization that is no longer active', async () => {
      orgLive();
      mocks.assertActiveTenantContext.mockRejectedValue(new TenantInactiveError('Organization is not active'));
      await expect(restoreQueuedPreviewAuth(orgSnapshot())).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });

    it('refuses a queued preview for a partner that is no longer active', async () => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms());
      mocks.assertActiveTenantContext.mockRejectedValue(new TenantInactiveError('Partner is not active'));
      await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(auth({ partnerOrgAccess: 'all' })))).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });
  });

  describe('the other fields the preview reads', () => {
    it('refuses an organization snapshot whose partner is not the org\'s live partner', async () => {
      const orgAuth = auth({ scope: 'organization', orgId: ORG_A, accessibleOrgIds: [ORG_A], partnerId: PARTNER_OTHER });
      liveReach([ORG_A], null);
      mocks.selectResults = [[liveUser()], [{ partnerId: PARTNER }]];
      mocks.getUserPermissions.mockResolvedValue({ permissions: READ, partnerId: PARTNER_OTHER, orgId: ORG_A, roleId: 'r', scope: 'organization' });
      await expect(restoreQueuedPreviewAuth(snapshotPreviewAccess(orgAuth))).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });

    it('refuses a snapshot carrying a report-history grant, which the preview route never has', async () => {
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms());
      const snapshot = snapshotPreviewAccess(auth({ partnerOrgAccess: 'all', reportHistory: { orgIds: [ORG_OTHER] } as never }));
      await expect(restoreQueuedPreviewAuth(snapshot)).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });

    it('a snapshot carrying an exact-device ceiling can only narrow: the preview refuses it', async () => {
      // Live human permissions never carry a device ceiling, so no snapshot list
      // can be wider than live; its presence alone fails the governance gate.
      mocks.selectResults = [[liveUser()]];
      mocks.getUserPermissions.mockResolvedValue(partnerPerms());
      const restored = await restoreQueuedPreviewAuth(snapshotPreviewAccess(auth({ partnerOrgAccess: 'all', allowedDeviceIds: [DEVICE_1] })));
      await expect(authorizePreview('policy', restored)).rejects.toMatchObject({ code: 'partner_wide_denied' });
    });
  });
});
