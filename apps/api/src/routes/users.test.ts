import { findPartnerOwnedGroupIds } from '../services/deviceGroupOwnership';
vi.mock('../services/deviceGroupOwnership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/deviceGroupOwnership')>()),
  findPartnerOwnedGroupIds: vi.fn(async () => [] as string[]),
}));
import { fakeMailLinks, fakeMailLinkStore, resetFakeMailLinks } from '../testUtils/fakeMailLinkStore';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';
import { Hono } from 'hono';

// Avatars are stored as a bytea blob on the user row via avatarStorage, which
// hits the DB. The DB is fully mocked here, so back the I/O functions with a
// tiny in-memory store that mimics the POST→GET round-trip. The pure helpers
// (sniffImageMime, weakEtagFor, MAX_AVATAR_SIZE_BYTES, …) stay real so upload
// validation is exercised for real.
const { avatarStore } = vi.hoisted(() => ({
  avatarStore: new Map<string, { mime: 'image/png' | 'image/jpeg' | 'image/webp'; data: Buffer }>(),
}));

vi.mock('../services/mailLinks/store', async () => (await import('../testUtils/fakeMailLinkStore')).fakeMailLinkStore);
vi.mock('../services/avatarStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/avatarStorage')>();
  const FIXED_MTIME = 1_700_000_000_000;
  return {
    ...actual,
    writeAvatar: vi.fn(async (userId: string, mime: 'image/png' | 'image/jpeg' | 'image/webp', data: Buffer) => {
      avatarStore.set(userId, { mime, data });
      return { ext: actual.extForMime(mime), size: data.length, avatarUrl: `/api/v1/users/${userId}/avatar?v=test-version`, updatedAt: new Date() };
    }),
    statAvatar: vi.fn(async (userId: string) => {
      const a = avatarStore.get(userId);
      return a ? { mime: a.mime, size: a.data.length, mtimeMs: FIXED_MTIME } : null;
    }),
    readAvatarBuffer: vi.fn(async (userId: string) => {
      const a = avatarStore.get(userId);
      return a ? { buffer: a.data, mime: a.mime, size: a.data.length, mtimeMs: FIXED_MTIME } : null;
    }),
    deleteAvatar: vi.fn(async (userId: string) => {
      avatarStore.delete(userId);
      return true;
    }),
  };
});

import { userRoutes } from './users';

const {
  sendInviteMock,
  sendEmailChangedMock,
  sendVerificationEmailMock,
  createAuditLogAsyncMock,
  resolveUserAuditOrgIdMock,
  requireCurrentPasswordStepUpMock,
  enforceExistingFactorStepUpMock,
  userIsMfaProtectedMock,
  getEffectiveMfaPolicyMock,
  getScopeSecuritySettingsMock,
  requestPendingEmailChangeMock,
  isPasswordAuthDisabledBySsoMock,
  hasSatisfiedMfaMock,
  captureExceptionMock,
  getEmailServiceMock
} = vi.hoisted(() => ({
  sendInviteMock: vi.fn().mockResolvedValue(undefined),
  sendEmailChangedMock: vi.fn().mockResolvedValue(undefined),
  sendVerificationEmailMock: vi.fn().mockResolvedValue(undefined),
  createAuditLogAsyncMock: vi.fn().mockResolvedValue(undefined),
  resolveUserAuditOrgIdMock: vi.fn().mockResolvedValue(null),
  captureExceptionMock: vi.fn(),
  getEmailServiceMock: vi.fn(),
  // Default: step-up succeeds (returns null). Tests override to return a
  // Response to simulate a wrong password / rate-limit / Redis-down outcome.
  requireCurrentPasswordStepUpMock: vi.fn().mockResolvedValue(null),
  // SR2-18: default fresh-factor step-up passes (returns null — no-op for an
  // account with no factor). Tests override to a 403 Response for a protected
  // account lacking a fresh grant.
  enforceExistingFactorStepUpMock: vi.fn().mockResolvedValue(null),
  // SR2-18: default the account is NOT MFA-protected. Tests override to true.
  userIsMfaProtectedMock: vi.fn().mockResolvedValue(false),
  // SR2-18: default MFA policy is NOT required. Tests override to required.
  getEffectiveMfaPolicyMock: vi.fn().mockResolvedValue({
    required: false,
    allowedMethods: { totp: true, sms: true, passkey: true },
    pendingEnrollment: null,
    source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const }
  }),
  // #5690: default no partner/org security settings configured (falls back to
  // the 14-day grace default). Tests override to exercise a configured window.
  getScopeSecuritySettingsMock: vi.fn().mockResolvedValue(undefined),
  // SR2-17: default the pending-email service succeeds and returns a raw token.
  requestPendingEmailChangeMock: vi.fn().mockResolvedValue({ rawToken: 'raw-token-mock', emailEpoch: 5 }),
  // Default: org does NOT enforce SSO.
  isPasswordAuthDisabledBySsoMock: vi.fn().mockResolvedValue(false),
  // Default: MFA is considered satisfied. Tests override to false.
  hasSatisfiedMfaMock: vi.fn().mockReturnValue(true)
}));

vi.mock('../services/permissions', () => ({
  clearPermissionCache: vi.fn(),
  getUserPermissions: vi.fn().mockResolvedValue({
    permissions: [{ resource: '*', action: '*' }],
    partnerId: 'partner-123',
    orgId: null,
    roleId: 'role-admin',
    scope: 'partner'
  }),
  hasPermission: vi.fn((userPerms: any, resource: string, action: string) =>
    userPerms.permissions.some((p: any) =>
      (p.resource === resource || p.resource === '*') &&
      (p.action === action || p.action === '*')
    )
  ),
  isAssignablePermission: vi.fn((permission: any) =>
    permission.resource !== '*' &&
    permission.action !== '*' &&
    ['users:read', 'users:invite', 'users:write', 'users:delete', 'devices:read', 'devices:write', 'devices:execute']
      .includes(`${permission.resource}:${permission.action}`)
  ),
  PERMISSIONS: {
    USERS_READ: { resource: 'users', action: 'read' },
    USERS_INVITE: { resource: 'users', action: 'invite' },
    USERS_WRITE: { resource: 'users', action: 'write' },
    USERS_DELETE: { resource: 'users', action: 'delete' },
    DEVICES_READ: { resource: 'devices', action: 'read' },
    DEVICES_WRITE: { resource: 'devices', action: 'write' },
    DEVICES_EXECUTE: { resource: 'devices', action: 'execute' },
    ADMIN_ALL: { resource: '*', action: '*' }
  }
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  // D12 (RMM-QA-166): the factor-reset service asserts it runs in system
  // context. Default to system so route tests exercise the real service.
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system', orgId: null, accessibleOrgIds: null })),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([]))
      }))
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([]))
      }))
    })),
    transaction: vi.fn()
  }
}));

vi.mock('../db/schema', () => ({
  users: {},
  emailVerificationTokens: {},
  userPasskeys: {
    id: { __column: 'user_passkeys.id' },
    userId: { __column: 'user_passkeys.user_id' },
    credentialId: { __column: 'user_passkeys.credential_id' },
    name: { __column: 'user_passkeys.name' },
    disabledAt: { __column: 'user_passkeys.disabled_at' },
  },
  partnerUsers: {},
  organizationUsers: {
    userId: { __column: 'organization_users.user_id' },
    orgId: { __column: 'organization_users.org_id' },
    siteIds: { __column: 'organization_users.site_ids' },
  },
  sites: {
    id: { __column: 'sites.id' },
    orgId: { __column: 'sites.org_id' },
  },
  roles: {},
  permissions: {},
  rolePermissions: {},
  partners: { id: { __column: 'partners.id' }, settings: { __column: 'partners.settings' } },
  organizations: {},
  patchPolicies: {},
  alertRules: {},
  backupConfigs: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {},
  discoveredAssetTypeEnum: { enumValues: ['workstation', 'server', 'printer', 'unknown'] },
  ticketPushPreferences: {
    userId: { __column: 'ticket_push_preferences.user_id' },
    repliesEnabled: { __column: 'ticket_push_preferences.replies_enabled' },
    assignedEnabled: { __column: 'ticket_push_preferences.assigned_enabled' },
    slaScope: { __column: 'ticket_push_preferences.sla_scope' },
    updatedAt: { __column: 'ticket_push_preferences.updated_at' },
  },
}));

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    eq: vi.fn(actual.eq),
    inArray: vi.fn(actual.inArray),
  };
});

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'partner',
      partnerId: 'partner-123',
      orgId: null,
      user: { id: 'user-123', email: 'test@example.com' }
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  hasSatisfiedMfa: hasSatisfiedMfaMock
}));

vi.mock('./auth/ssoPolicy', () => ({
  isPasswordAuthDisabledBySso: isPasswordAuthDisabledBySsoMock
}));

vi.mock('../services/email', () => ({
  getEmailService: getEmailServiceMock
}));

vi.mock('../services/sentry', () => ({
  captureException: captureExceptionMock
}));

vi.mock('../services/auditService', () => ({
  createAuditLogAsync: createAuditLogAsyncMock
}));

// W07 (#3901): the ticket push preference PATCH audits through writeRouteAudit.
const { writeRouteAuditMock } = vi.hoisted(() => ({ writeRouteAuditMock: vi.fn() }));
vi.mock('../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/auditEvents')>()),
  writeRouteAudit: writeRouteAuditMock,
}));

vi.mock('../services/clientIp', () => ({
  getTrustedClientIpOrUndefined: vi.fn(() => undefined)
}));

vi.mock('./auth/helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auth/helpers')>();
  return {
    ...actual,
    resolveUserAuditOrgId: resolveUserAuditOrgIdMock,
    requireCurrentPasswordStepUp: requireCurrentPasswordStepUpMock,
    enforceExistingFactorStepUp: enforceExistingFactorStepUpMock,
    userIsMfaProtected: userIsMfaProtectedMock
  };
});

vi.mock('../services/mfaPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/mfaPolicy')>();
  return {
    ...actual,
    // combineMfaPolicyFacts stays the REAL (pure) implementation — the
    // #5690 MFA status column reuses it so it can never disagree with live
    // enforcement about whether a user is actually gated right now.
    getEffectiveMfaPolicy: getEffectiveMfaPolicyMock,
    getScopeSecuritySettings: getScopeSecuritySettingsMock,
  };
});

// Rank + scope check for user-management mutations (role assign, MFA reset,
// delete) against an existing target. Default permissive (allowed) so
// pre-existing route tests, which don't exercise this axis, keep passing;
// tests below override with mockResolvedValueOnce to exercise the denial.
const { assertCanManageTargetMock } = vi.hoisted(() => ({
  assertCanManageTargetMock: vi.fn().mockResolvedValue(null),
}));
vi.mock('../services/roleAssignment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/roleAssignment')>();
  return { ...actual, assertCanManageTarget: assertCanManageTargetMock };
});

// Account-wide authority gate. Passes by default; tests reject it to exercise
// the refusal mapping and assert nothing after it was written.
const { assertNoMembershipOutsideScopeMock, listAccountMembershipsMock } = vi.hoisted(() => ({
  assertNoMembershipOutsideScopeMock: vi.fn().mockResolvedValue(undefined),
  // No membership anywhere by default: a disabled, passwordless account is a removed one.
  listAccountMembershipsMock: vi.fn(async () => ({ orgIds: [] as string[], partnerIds: [] as string[] })),
}));
vi.mock('../services/membershipOutsideScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/membershipOutsideScope')>();
  return {
    ...actual,
    assertNoMembershipOutsideScope: assertNoMembershipOutsideScopeMock,
    listAccountMemberships: listAccountMembershipsMock,
  };
});

vi.mock('../services/pendingEmail', () => ({
  requestPendingEmailChange: requestPendingEmailChangeMock
}));

// RMM-QA-166: spy on the admin composite so the invite pre-flight can be
// observed without stubbing the tx-level behavior the reset tests exercise.
const { resetAllFactorsAndInvalidateMock } = vi.hoisted(() => ({ resetAllFactorsAndInvalidateMock: vi.fn() }));
vi.mock('../services/mfaFactorReset', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/mfaFactorReset')>();
  resetAllFactorsAndInvalidateMock.mockImplementation(actual.resetAllFactorsAndInvalidate);
  return { ...actual, resetAllFactorsAndInvalidate: resetAllFactorsAndInvalidateMock };
});

vi.mock('../services/tokenRevocation', () => ({
  revokeAllUserTokens: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../services/remoteSessionTeardown', () => ({
  terminateUserRemoteSessions: vi.fn().mockResolvedValue(0),
  TEARDOWN_FAILED: -1,
}));

// advanceUserEpochs/revokeAllRefreshFamilies stay REAL so tests can assert on
// the tx-shaped `users`/`refresh_token_families` updates they issue.
// runPostCommitCleanup is mocked so tests control the post-commit outcome
// (redisOk/permissionCacheOk/oauthOk) without exercising the real Redis/OAuth
// side effects it wraps.
vi.mock('../services/authLifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/authLifecycle')>();
  return {
    ...actual,
    runPostCommitCleanup: vi.fn().mockResolvedValue({
      redisOk: true,
      permissionCacheOk: true,
      oauthOk: true,
      oauthResult: { grantsRevoked: 0, refreshTokensRevoked: 0, jtisRevoked: 0 },
    })
  };
});

import { MembershipOutsideScopeError } from '../services/membershipOutsideScope';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { eq } from 'drizzle-orm';
import { inArray } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { users, userPasskeys, organizations, partnerUsers } from '../db/schema';
import { getRedis } from '../services/redis';
import { clearPermissionCache, getUserPermissions } from '../services/permissions';
import { authMiddleware } from '../middleware/auth';
import { runPostCommitCleanup } from '../services/authLifecycle';
import { terminateUserRemoteSessions } from '../services/remoteSessionTeardown';
// Mocked above — imported to drive failure paths via mockResolvedValueOnce.
import { writeAvatar, deleteAvatar, readAvatarBuffer } from '../services/avatarStorage';

// A `.innerJoin()…where().limit()` builder that tolerates any number of joins.
function joinChain(rows: unknown[]): any {
  return {
    innerJoin: vi.fn(() => joinChain(rows)),
    where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve(rows)) }))
  };
}

// The preference patch a PATCH /me bound into its UPDATE (the last string
// parameter of the merge expression).
function boundPreferencePatch(setMock: { mock: { calls: any[][] } }): unknown {
  const { params } = new PgDialect().sqlToQuery(setMock.mock.calls[0]![0].preferences);
  return JSON.parse(params.filter((p): p is string => typeof p === 'string').at(-1)!);
}

describe('user routes', () => {
  it.each(['POST'])('refuses partner group user scope on invite without persisting (%s)', async (method) => {
    const groupId = '77777777-7777-4777-8777-777777777777';
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([groupId]);

    const res = await app.request('/users/invite', {
      method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({email:'tech@example.com',name:'Tech',roleId:groupId,deviceGroupIds:[groupId]}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [groupId] });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([groupId]);
  });

  let app: Hono;

  function authAsSystem() {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'system',
        partnerId: null,
        partnerOrgAccess: null,
        orgId: null,
        user: {
          id: 'platform-admin',
          email: 'platform@example.com',
          isPlatformAdmin: true,
        },
      });
      return next();
    });
  }

  beforeEach(() => {
    resetFakeMailLinks();
    vi.clearAllMocks();
    avatarStore.clear();
    // clearAllMocks only clears call history — it does NOT drain queued
    // mockReturnValueOnce implementations or reset mockReturnValue. Re-seed the
    // db builders to safe defaults so each test starts from a clean chain and is
    // order-independent (prevents leftover select/update mocks from one test
    // poisoning the next, e.g. POST /users/:id/role).
    vi.mocked(db.select).mockReset().mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([]))
        })),
        // Join chains (getScopedUser's two joins, the membership-only
        // target lookup's one) aren't exercised by most tests, but must not
        // throw when they are — tests that need a real target row queue an
        // explicit mockReturnValueOnce ahead of this default.
        innerJoin: vi.fn(() => joinChain([]))
      }))
    } as any);
    vi.mocked(db.update).mockReset().mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve([]))
        }))
      }))
    } as any);
    // Re-establish the step-up defaults each test: SSO off, MFA satisfied,
    // password step-up passes, fresh-factor step-up passes, account not
    // MFA-protected, MFA policy not required, pending-email service succeeds.
    requireCurrentPasswordStepUpMock.mockResolvedValue(null);
    enforceExistingFactorStepUpMock.mockResolvedValue(null);
    userIsMfaProtectedMock.mockResolvedValue(false);
    getEffectiveMfaPolicyMock.mockResolvedValue({
      required: false,
      allowedMethods: { totp: true, sms: true, passkey: true },
      pendingEnrollment: null,
      source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const }
    });
    getScopeSecuritySettingsMock.mockResolvedValue(undefined);
    requestPendingEmailChangeMock.mockResolvedValue({ rawToken: 'raw-token-mock', emailEpoch: 5 });
    isPasswordAuthDisabledBySsoMock.mockResolvedValue(false);
    hasSatisfiedMfaMock.mockReturnValue(true);
    sendEmailChangedMock.mockResolvedValue(undefined);
    sendVerificationEmailMock.mockResolvedValue(undefined);
    // Default: email service is configured. Tests override to null to exercise
    // the "not configured" warning path.
    getEmailServiceMock.mockReturnValue({
      sendInvite: sendInviteMock,
      sendEmailChanged: sendEmailChangedMock,
      sendVerificationEmail: sendVerificationEmailMock
    });
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner',
        partnerId: 'partner-123',
        partnerOrgAccess: 'all',
        orgId: null,
        user: { id: 'user-123', email: 'test@example.com' }
      });
      return next();
    });
    app = new Hono();
    app.route('/users', userRoutes);
  });

  // Queues one `db.select()` return value for a
  // `.from().innerJoin()…where().limit()` chain with any number of joins — used
  // to seed the rank/scope pre-check's target-membership fetch ahead of a
  // route's own select queue.
  function queueScopedUserRow(row: Record<string, unknown> | null) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue(joinChain(row ? [row] : []))
    } as any);
  }

  describe('GET /users', () => {
    const MEMBER = '11111111-1111-1111-1111-111111111111';
    function mockTenantList(rows: Array<Record<string, unknown>>) {
      return { from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) }) }) } as any;
    }
    function mockPasskeyProbe(rows: Array<{ userId: string }>) {
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) } as any;
    }

    it('should list partner users with mfaProtected derived from mfaEnabled when no passkeys exist', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockTenantList([{ id: MEMBER, email: 'user@example.com', name: 'Partner User', status: 'active', mfaEnabled: true, roleId: 'role-1', roleName: 'Admin', orgAccess: 'all', orgIds: null }]))
        .mockReturnValueOnce(mockPasskeyProbe([]));

      const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({ email: 'user@example.com', mfaEnabled: true, mfaProtected: true });
    });

    it('U-8: a passkey-only member (mfaEnabled=false) is reported mfaProtected=true; the probe runs under system context AFTER the tenant select and only over its ids', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockTenantList([
          { id: MEMBER, email: 'pk@example.com', name: 'Passkey Only', status: 'active', mfaEnabled: false, roleId: 'role-1', roleName: 'Tech', orgAccess: 'none', orgIds: null },
          { id: '22222222-2222-2222-2222-222222222222', email: 'plain@example.com', name: 'Plain', status: 'active', mfaEnabled: false, roleId: 'role-1', roleName: 'Tech', orgAccess: 'none', orgIds: null },
        ]))
        .mockReturnValueOnce(mockPasskeyProbe([{ userId: MEMBER }]));

      const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.find((u: any) => u.id === MEMBER)).toMatchObject({ mfaEnabled: false, mfaProtected: true });
      expect(body.data.find((u: any) => u.id !== MEMBER)).toMatchObject({ mfaEnabled: false, mfaProtected: false });
      // C4: the system-context read is keyed to the ids the tenant join returned.
      const selectOrder = vi.mocked(db.select).mock.invocationCallOrder;
      const sysOrder = vi.mocked(withSystemDbAccessContext).mock.invocationCallOrder[0];
      expect(sysOrder).toBeGreaterThan(selectOrder[0]!);
      expect(sysOrder).toBeLessThan(selectOrder[1]!);
      expect(vi.mocked(inArray)).toHaveBeenCalledWith(userPasskeys.userId, [MEMBER, '22222222-2222-2222-2222-222222222222']);
    });

    it('issues no passkey probe (no system-context read) when the tenant has no members', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockTenantList([]));

      const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual([]);
      expect(withSystemDbAccessContext).not.toHaveBeenCalled();
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
    });

    it('should reject missing partner/org context', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'system',
          partnerId: null,
          orgId: null,
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });

      const res = await app.request('/users', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer token'
        }
      });

      expect(res.status).toBe(403);
    });

    // #5690 — Admin → Users MFA status column: enrolled / pending / overdue /
    // not_required, derived from mfaProtected + roleForceMfa + the persisted
    // grace-grant columns, without any DB write from this GET.
    describe('mfaStatus column (#5690)', () => {
      const OVERDUE = '33333333-3333-3333-3333-333333333333';
      const PENDING = '44444444-4444-4444-4444-444444444444';
      const NOT_REQUIRED = '55555555-5555-5555-5555-555555555555';

      it('reports enrolled for an mfa-protected user regardless of role force', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockTenantList([{
            id: MEMBER, email: 'user@example.com', name: 'Partner User', status: 'active',
            mfaEnabled: true, mfaEpoch: 2, mfaEnrollmentDeadline: null, mfaEnrollmentGraceGrantedAt: null,
            roleId: 'role-1', roleName: 'Admin', roleForceMfa: true, orgAccess: 'all', orgIds: null,
          }]))
          .mockReturnValueOnce(mockPasskeyProbe([]));

        const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });
        const body = await res.json();

        expect(body.data[0]).toMatchObject({ mfaStatus: 'enrolled', mfaEnrollmentDeadline: null });
      });

      it('reports pending with the deadline date for a role-forced user inside an active grace window', async () => {
        vi.stubEnv('MFA_FORCE_FOR_PARTNER_ADMIN', 'true');
        const grantedAt = new Date('2026-10-01T00:00:00Z');
        const deadline = new Date('2026-10-15T00:00:00Z');
        vi.setSystemTime(new Date('2026-10-10T00:00:00Z'));
        vi.mocked(db.select)
          .mockReturnValueOnce(mockTenantList([{
            id: PENDING, email: 'pending@example.com', name: 'Pending User', status: 'active',
            mfaEnabled: false, mfaEpoch: 1, mfaEnrollmentDeadline: deadline, mfaEnrollmentGraceGrantedAt: grantedAt,
            roleId: 'role-1', roleName: 'Admin', roleForceMfa: true, orgAccess: 'all', orgIds: null,
          }]))
          .mockReturnValueOnce(mockPasskeyProbe([]));

        const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });
        const body = await res.json();

        expect(body.data[0]).toMatchObject({ mfaStatus: 'pending', mfaEnrollmentDeadline: deadline.toISOString() });
        vi.useRealTimers();
        vi.unstubAllEnvs();
      });

      it('reports overdue once the grace deadline has passed', async () => {
        vi.stubEnv('MFA_FORCE_FOR_PARTNER_ADMIN', 'true');
        const grantedAt = new Date('2026-09-01T00:00:00Z');
        const deadline = new Date('2026-09-15T00:00:00Z');
        vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
        vi.mocked(db.select)
          .mockReturnValueOnce(mockTenantList([{
            id: OVERDUE, email: 'overdue@example.com', name: 'Overdue User', status: 'active',
            mfaEnabled: false, mfaEpoch: 1, mfaEnrollmentDeadline: deadline, mfaEnrollmentGraceGrantedAt: grantedAt,
            roleId: 'role-1', roleName: 'Admin', roleForceMfa: true, orgAccess: 'all', orgIds: null,
          }]))
          .mockReturnValueOnce(mockPasskeyProbe([]));

        const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });
        const body = await res.json();

        expect(body.data[0]).toMatchObject({ mfaStatus: 'overdue', mfaEnrollmentDeadline: null });
        vi.useRealTimers();
        vi.unstubAllEnvs();
      });

      it('reports not_required for a user whose role does not force MFA and no settings require it', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockTenantList([{
            id: NOT_REQUIRED, email: 'plain@example.com', name: 'Plain User', status: 'active',
            mfaEnabled: false, mfaEpoch: 1, mfaEnrollmentDeadline: null, mfaEnrollmentGraceGrantedAt: null,
            roleId: 'role-1', roleName: 'Tech', roleForceMfa: false, orgAccess: 'none', orgIds: null,
          }]))
          .mockReturnValueOnce(mockPasskeyProbe([]));

        const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });
        const body = await res.json();

        expect(body.data[0]).toMatchObject({ mfaStatus: 'not_required', mfaEnrollmentDeadline: null });
      });

      it('reports overdue (never pending) once settings-level requireMfa also applies, even mid role-grace-window', async () => {
        vi.stubEnv('MFA_FORCE_FOR_PARTNER_ADMIN', 'true');
        getScopeSecuritySettingsMock.mockResolvedValueOnce({ requireMfa: true });
        const grantedAt = new Date('2026-10-01T00:00:00Z');
        const deadline = new Date('2026-10-15T00:00:00Z');
        vi.setSystemTime(new Date('2026-10-10T00:00:00Z'));
        vi.mocked(db.select)
          .mockReturnValueOnce(mockTenantList([{
            id: PENDING, email: 'pending@example.com', name: 'Pending User', status: 'active',
            mfaEnabled: false, mfaEpoch: 1, mfaEnrollmentDeadline: deadline, mfaEnrollmentGraceGrantedAt: grantedAt,
            roleId: 'role-1', roleName: 'Admin', roleForceMfa: true, orgAccess: 'all', orgIds: null,
          }]))
          .mockReturnValueOnce(mockPasskeyProbe([]));

        const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });
        const body = await res.json();

        // settingsRequireMfa short-circuits the grace window (mfaPolicy.ts:
        // grace only postpones the ROLE axis when it's the ONLY reason required).
        expect(body.data[0]).toMatchObject({ mfaStatus: 'overdue', mfaEnrollmentDeadline: null });
        vi.useRealTimers();
        vi.unstubAllEnvs();
      });

      it('reports not_required (never overdue) for a role-forced user when the kill switch is off (MFA_FORCE_FOR_PARTNER_ADMIN unset)', async () => {
        // No vi.stubEnv here — mfaForcePartnerAdmin() defaults to false, which
        // suppresses the ROLE axis entirely (mfaPolicy.ts: killSwitchOff).
        vi.mocked(db.select)
          .mockReturnValueOnce(mockTenantList([{
            id: OVERDUE, email: 'killswitch@example.com', name: 'Kill Switch User', status: 'active',
            mfaEnabled: false, mfaEpoch: 1, mfaEnrollmentDeadline: null, mfaEnrollmentGraceGrantedAt: null,
            roleId: 'role-1', roleName: 'Admin', roleForceMfa: true, orgAccess: 'all', orgIds: null,
          }]))
          .mockReturnValueOnce(mockPasskeyProbe([]));

        const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });
        const body = await res.json();

        expect(body.data[0]).toMatchObject({ mfaStatus: 'not_required', mfaEnrollmentDeadline: null });
      });

      it('org scope: reports overdue immediately for a role-forced, previously-enrolled user (mfa_epoch !== 1) with no persisted deadline', async () => {
        // Closes the #5690 review gap: the org-scope branch (different select
        // shape — siteIds/deviceGroupIds, orgId not partnerId) had no mfaStatus
        // coverage at all, and mfa_epoch !== 1 (ever held a factor) must show
        // overdue immediately rather than a preview window.
        vi.stubEnv('MFA_FORCE_FOR_PARTNER_ADMIN', 'true');
        vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
          c.set('auth', {
            scope: 'organization',
            partnerId: null,
            orgId: 'org-123',
            user: { id: 'user-123', email: 'test@example.com' }
          });
          return next();
        });
        vi.mocked(db.select)
          .mockReturnValueOnce(mockTenantList([{
            id: OVERDUE, email: 'org-overdue@example.com', name: 'Org Overdue', status: 'active',
            mfaEnabled: false, mfaEpoch: 3, mfaEnrollmentDeadline: null, mfaEnrollmentGraceGrantedAt: null,
            roleId: 'role-1', roleName: 'Admin', roleForceMfa: true, siteIds: null, deviceGroupIds: null,
          }]))
          .mockReturnValueOnce(mockPasskeyProbe([]));

        const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });
        const body = await res.json();

        expect(body.data[0]).toMatchObject({ mfaStatus: 'overdue', mfaEnrollmentDeadline: null });
        expect(getScopeSecuritySettingsMock).toHaveBeenCalledWith({ scope: 'organization', orgId: 'org-123', partnerId: null });
        vi.useRealTimers();
        vi.unstubAllEnvs();
      });
    });
  });

  describe('POST /users/invite', () => {
    it('returns CONFLICT when the user already belongs to the target scope', async () => {
      const ROLE_ID = '22222222-2222-4222-8222-222222222222';

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: ROLE_ID,
                scope: 'partner',
                name: 'Admin',
                description: null,
                isSystem: true,
                partnerId: null,
                orgId: null,
              }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        } as any);

      vi.mocked(db.transaction).mockResolvedValueOnce({
        user: {
          id: 'existing-user',
          email: 'existing@example.com',
          name: 'Existing User',
          status: 'active',
        },
        linkCreated: false,
        delegatedSiteIds: undefined,
      } as any);

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'existing@example.com',
          name: 'Existing User',
          roleId: ROLE_ID,
          orgAccess: 'none',
        }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'User already exists in this scope',
        code: ERROR_CODES.CONFLICT,
      });
    });

    it('does not let a site-restricted org inviter create an unrestricted sibling by omitting siteIds', async () => {
      const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const ROLE_ID = '22222222-2222-4222-8222-222222222222';
      const USER_ID = '11111111-1111-4111-8111-111111111111';
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: 'partner-123',
          orgId: '33333333-3333-4333-8333-333333333333',
          allowedSiteIds: [SITE_A],
          canAccessSite: (siteId: string | null | undefined) => siteId === SITE_A,
          user: { id: 'user-123', email: 'restricted@example.com' },
        });
        return next();
      });

      // Role, effective-role parent, effective permissions, tombstone preflight.
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: ROLE_ID, scope: 'organization', name: 'Technician', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) } as any)
        // Cross-tenant email-claimed pre-check (system-scoped probe): not claimed elsewhere.
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) } as any)
        // Post-commit organization-name lookup for the invite email.
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ name: 'Org A' }]) }) }) } as any);

      const insertedMemberships: Array<Record<string, unknown>> = [];
      const txSelect = vi.fn()
        // Locked live inviter membership.
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue([{ siteIds: [SITE_A] }]) }) }) }) })
        // Same-org validation of the normalized site set.
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue([{ id: SITE_A }]) }) }) })
        // Existing user, organization tenancy, existing membership.
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) })
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-123' }]) }) }) })
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) });
      const txInsert = vi.fn()
        .mockReturnValueOnce({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: USER_ID, email: 'invitee@example.com', name: 'Invitee', status: 'invited' }]) }) })
        .mockReturnValueOnce({ values: vi.fn((values: Record<string, unknown>) => {
          insertedMemberships.push(values);
          return { returning: vi.fn().mockResolvedValue([{ id: 'link-1' }]) };
        }) });
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn({ select: txSelect, insert: txInsert } as any));

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'invitee@example.com', name: 'Invitee', roleId: ROLE_ID }),
      });

      expect(res.status).toBe(201);
      expect(insertedMemberships).toHaveLength(1);
      expect(insertedMemberships[0]).toMatchObject({ siteIds: [SITE_A] });
      // #10315: device-group restriction is unenforced, so it is never stored.
      expect(insertedMemberships[0]!.deviceGroupIds).toBeNull();
    });

    it('rejects an explicit site outside the live inviter scope before creating the invitee', async () => {
      const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const ROLE_ID = '22222222-2222-4222-8222-222222222222';
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: 'partner-123',
          orgId: '33333333-3333-4333-8333-333333333333',
          allowedSiteIds: [SITE_A],
          canAccessSite: (siteId: string | null | undefined) => siteId === SITE_A,
          user: { id: 'user-123', email: 'restricted@example.com' },
        });
        return next();
      });

      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: ROLE_ID, scope: 'organization', name: 'Technician', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) } as any);

      const txInsert = vi.fn();
      const txSelect = vi.fn().mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              for: vi.fn().mockResolvedValue([{ siteIds: [SITE_A] }]),
            }),
          }),
        }),
      });
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn({ select: txSelect, insert: txInsert } as any));

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'invitee@example.com',
          name: 'Invitee',
          roleId: ROLE_ID,
          siteIds: [SITE_B],
        }),
      });

      expect(res.status).toBe(403);
      expect(txInsert).not.toHaveBeenCalled();
    });

    it('refuses a partner invite of an existing customer-organization member with 409, inserting nothing', async () => {
      const existing = {
        id: '11111111-1111-1111-1111-111111111111',
        email: 'member@example.com',
        name: 'Member',
        status: 'active',
        passwordHash: 'hash',
        partnerId: 'partner-123',
        orgId: '33333333-3333-3333-3333-333333333333'
      };
      const accountLock = vi.fn().mockResolvedValue([existing]);
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                { id: '22222222-2222-2222-2222-222222222222', scope: 'partner', name: 'Tech', description: null, isSystem: true, partnerId: null, orgId: null }
              ])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) })
        } as any)
        // Tombstone pre-read: the address is visible in the caller's tenant
        // and is a live account, not a tombstone.
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([existing]) }) })
        } as any);

      const txSelect = vi
        .fn()
        // existing user by email
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: existing.id }]) }) }) })
        // the account row, locked and read in full
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: accountLock }) }) }) })
        // no partner link yet
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) })
        // an organization membership exists
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'org-link' }]) }) }) });
      const txInsert = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'link-1' }]) })
      });
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn({ select: txSelect, insert: txInsert } as any));

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'member@example.com', name: 'Member', roleId: '22222222-2222-2222-2222-222222222222', orgAccess: 'none' })
      });

      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/customer organization/);
      expect(accountLock).toHaveBeenCalledWith('update');
      expect(txInsert).not.toHaveBeenCalled();
      expect(sendInviteMock).not.toHaveBeenCalled();
    });

    it('should invite a partner user with selected orgs', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: '22222222-2222-2222-2222-222222222222',
                scope: 'partner',
                name: 'Admin',
                description: null,
                isSystem: true,
                partnerId: null,
                orgId: null
              }
            ])
          })
        })
      } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ parentRoleId: null }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        // Partner-org ownership probe for the selected list (Finding 2).
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ id: '33333333-3333-3333-3333-333333333333' }])
          })
        } as any);

      const txSelect = vi
        .fn()
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        })
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        });

      const txInsert = vi
        .fn()
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([
              {
                id: '11111111-1111-1111-1111-111111111111',
                email: 'invitee@example.com',
                name: 'Invitee',
                status: 'invited'
              }
            ])
          })
        })
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'link-1' }])
          })
        });

      vi.mocked(db.transaction).mockImplementation(async (fn) => {
        return fn({ select: txSelect, insert: txInsert } as any);
      });

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'invitee@example.com',
          name: 'Invitee',
          roleId: '22222222-2222-2222-2222-222222222222',
          orgAccess: 'selected',
          orgIds: ['33333333-3333-3333-3333-333333333333']
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.email).toBe('invitee@example.com');
      expect(body.status).toBe('invited');
      expect(clearPermissionCache).toHaveBeenCalledWith('11111111-1111-1111-1111-111111111111');
    });


    it('staff invite email carries the partner name and saved staff_invite override (#7468)', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: '22222222-2222-2222-2222-222222222222',
                scope: 'partner',
                name: 'Admin',
                description: null,
                isSystem: true,
                partnerId: null,
                orgId: null
              }
            ])
          })
        })
      } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ parentRoleId: null }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        // Partner-org ownership probe for the selected list (Finding 2).
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ id: '33333333-3333-3333-3333-333333333333' }])
          })
        } as any)
        // Tombstone pre-flight lookup: same row shape the sibling test's queue hands it.
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ name: 'unused', settings: {} }]) })
          })
        } as any)
        // Post-commit partner lookup for the invite email (name + template overrides).
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                name: 'Fix-It MSP',
                settings: { emailTemplates: { staff_invite: { subject: 'Einladung', heading: null, buttonLabel: null, html: null } } },
              }])
            })
          })
        } as any);

      const txSelect = vi
        .fn()
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        })
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        });

      const txInsert = vi
        .fn()
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([
              {
                id: '11111111-1111-1111-1111-111111111111',
                email: 'invitee@example.com',
                name: 'Invitee',
                status: 'invited'
              }
            ])
          })
        })
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'link-1' }])
          })
        });

      vi.mocked(db.transaction).mockImplementation(async (fn) => {
        return fn({ select: txSelect, insert: txInsert } as any);
      });

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'invitee@example.com',
          name: 'Invitee',
          roleId: '22222222-2222-2222-2222-222222222222',
          orgAccess: 'selected',
          orgIds: ['33333333-3333-3333-3333-333333333333']
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.email).toBe('invitee@example.com');
      expect(body.status).toBe('invited');
      // partners is forced-RLS: the branding read must escalate to system context
      // (an org-scoped inviter has no accessible partners).
      expect(withSystemDbAccessContext).toHaveBeenCalled();
      expect(sendInviteMock).toHaveBeenCalledWith(expect.objectContaining({
        expiresDays: 7,
        partnerName: 'Fix-It MSP',
        custom: expect.objectContaining({ subject: 'Einladung' }),
      }));
    });

    // The response for an address claimed by a DIFFERENT
    // tenant (invisible to the caller's own ambient RLS context) must be
    // indistinguishable from a genuine new invite — no insert, no distinct
    // status code, no distinct body shape.
    it('reports the delivery fields a real invite would, without an email service, for an email another tenant holds', async () => {
      const ROLE_ID = '22222222-2222-2222-2222-222222222222';
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: ROLE_ID, scope: 'partner', name: 'Admin', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'foreign-user' }]) }) }) } as any);
      getEmailServiceMock.mockReturnValue(null);

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'foreign-tenant-user@example.com', name: 'Foreign Tenant User', roleId: ROLE_ID, orgAccess: 'none' }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.inviteEmailSent).toBe(false);
      expect(body.inviteUrl).toMatch(/\/accept-invite\?token=[A-Za-z0-9_-]{48}$/);
      expect(sendInviteMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });

    it('answers with the same 201 success shape when the email is claimed by a different tenant, without writing anything', async () => {
      const ROLE_ID = '22222222-2222-2222-2222-222222222222';
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: ROLE_ID, scope: 'partner', name: 'Admin', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        // Ambient tombstone pre-flight: the row is invisible to the caller's own RLS context.
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) } as any)
        // System-scoped cross-tenant probe: the email IS claimed, just not by this tenant.
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'foreign-user' }]) }) }) } as any);

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'foreign-tenant-user@example.com',
          name: 'Foreign Tenant User',
          roleId: ROLE_ID,
          orgAccess: 'none',
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.email).toBe('foreign-tenant-user@example.com');
      expect(body.status).toBe('invited');
      // What a real invite reports here (an email service is configured), with a UUID id.
      expect(body.inviteEmailSent).toBe(true);
      expect(body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });

    // Belt: a race between the pre-check above and the insert (a foreign
    // tenant's own invite lands in between) must map the resulting 23505 to
    // the SAME response, not an unmapped 500.
    it('maps a unique-violation race on the invite insert to the same success shape, not a 500', async () => {
      const ROLE_ID = '22222222-2222-2222-2222-222222222222';
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: ROLE_ID, scope: 'partner', name: 'Admin', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) } as any)
        // Pre-check misses (no race yet observed) — the transaction itself loses the race.
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }) } as any);

      vi.mocked(db.transaction).mockRejectedValueOnce({ code: '23505', constraint_name: 'users_email_unique' });

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'raced@example.com',
          name: 'Raced User',
          roleId: ROLE_ID,
          orgAccess: 'none',
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.inviteEmailSent).toBe(true);
    });

    it('rejects a selected-org invite naming an organization outside the caller partner before any write', async () => {
      const MINE = '33333333-3333-3333-3333-333333333333';
      const THEIRS = '66666666-6666-6666-6666-666666666666';
      // Selects before the transaction, in order: scoped role, parent role,
      // partner-wide gate membership, then the NEW partner-org ownership probe
      // (returns only the org that belongs to partner-123).
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '22222222-2222-2222-2222-222222222222', scope: 'partner', name: 'Admin', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: MINE }]) }) } as any);

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'invitee@example.com',
          name: 'Invitee',
          roleId: '22222222-2222-2222-2222-222222222222',
          orgAccess: 'selected',
          orgIds: [MINE, THEIRS]
        })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/organization/i);
      // The foreign id must never reach partner_users.org_ids: no transaction opened.
      expect(db.transaction).not.toHaveBeenCalled();
      // The probe is scoped to the caller's partner, not a bare id lookup.
      expect(vi.mocked(inArray)).toHaveBeenCalledWith(organizations.id, [MINE, THEIRS]);
      expect(vi.mocked(eq)).toHaveBeenCalledWith(organizations.partnerId, 'partner-123');
    });

    describe('scope restrictions the invite cannot honour are rejected, never dropped (#10315)', () => {
      const ROLE_ID = '22222222-2222-4222-8222-222222222222';
      const SITE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const GROUP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const ORG_ID = '33333333-3333-4333-8333-333333333333';

      function authAsOrgAdmin() {
        vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
          c.set('auth', {
            scope: 'organization',
            partnerId: 'partner-123',
            orgId: ORG_ID,
            allowedSiteIds: null,
            canAccessSite: () => true,
            user: { id: 'user-123', email: 'org-admin@example.com' },
          });
          return next();
        });
      }

      async function invite(extra: Record<string, unknown>) {
        return app.request('/users/invite', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'invitee@example.com', name: 'Invitee', roleId: ROLE_ID, ...extra }),
        });
      }

      function expectNoSideEffects() {
        // Rejected before any role lookup, tombstone sweep, or membership write.
        expect(db.select).not.toHaveBeenCalled();
        expect(db.transaction).not.toHaveBeenCalled();
        expect(resetAllFactorsAndInvalidateMock).not.toHaveBeenCalled();
      }

      it.each([
        ['siteIds', { siteIds: [SITE_ID] }],
        ['siteIds', { siteIds: [] }],
        ['deviceGroupIds', { deviceGroupIds: [GROUP_ID] }],
        ['deviceGroupIds', { deviceGroupIds: [] }],
      ])('partner scope: %s → 400 (partner_users has no site/group axis)', async (field, extra) => {
        const res = await invite({ orgAccess: 'all', ...extra });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error).toContain(field);
        expect(body.error).toMatch(/organization scope/i);
        expectNoSideEffects();
      });

      it.each([
        [{ deviceGroupIds: [GROUP_ID] }],
        [{ deviceGroupIds: [] }],
        [{ siteIds: [SITE_ID], deviceGroupIds: [GROUP_ID] }],
      ])('organization scope: deviceGroupIds %j → 400 (not enforced, would grant every group)', async (extra) => {
        authAsOrgAdmin();
        const res = await invite(extra);

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error).toContain('deviceGroupIds');
        expectNoSideEffects();
      });

      it('organization scope: orgIds → 400 (partner-only field)', async () => {
        authAsOrgAdmin();
        const res = await invite({ orgIds: [ORG_ID] });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error).toContain('orgIds');
        expectNoSideEffects();
      });
    });

    it('should require orgIds when orgAccess is selected', async () => {
      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'invitee@example.com',
          name: 'Invitee',
          roleId: '22222222-2222-2222-2222-222222222222',
          orgAccess: 'selected'
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('orgIds');
    });

    it('U-7: a tombstone email pre-flights the composite factor reset BEFORE the invite transaction', async () => {
      const TOMBSTONE = '44444444-4444-4444-4444-444444444444';
      // Selects before the transaction, in order: scoped role, parent role,
      // partner-wide gate membership, then the NEW tombstone pre-flight.
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '22222222-2222-2222-2222-222222222222', scope: 'partner', name: 'Admin', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: TOMBSTONE, status: 'disabled', passwordHash: null }]) }) }) } as any);
      resetAllFactorsAndInvalidateMock.mockResolvedValueOnce({
        mfaEpoch: 3, cleanup: { redisOk: true, permissionCacheOk: true, oauthOk: true }, remoteSessionsTerminated: 0, pendingSweepOk: true,
        inventory: { wasEnabled: false, previousMethod: null, hadTotp: false, hadSms: false, hadRecoveryCodes: false, hadPhone: true, passkeys: [{ id: 'pk', credentialId: 'c', name: null }], passkeysDeleted: 1 },
      });

      const capturedTxSets: Array<Record<string, unknown>> = [];
      // First in-tx select = the users-by-email lookup (the tombstone); every
      // later one is the partner_users existing-link probe, which must miss so
      // the invite creates a link (otherwise the route 409s before asserting).
      const txSelect = vi.fn()
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: TOMBSTONE, email: 'revive@example.com', status: 'disabled', passwordHash: null }]) }) }) })
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue([{ id: TOMBSTONE, email: 'revive@example.com', status: 'disabled', passwordHash: null }]) }) }) }) })
        .mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn(() => Object.assign(Promise.resolve([]), { for: vi.fn().mockResolvedValue([]) })) }) }) });
      const txUpdate = vi.fn(() => ({ set: (values: Record<string, unknown>) => { capturedTxSets.push(values); return { where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: TOMBSTONE, email: 'revive@example.com', name: 'Revived', status: 'invited' }]) }) }; } }));
      const txInsert = vi.fn().mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'link-1' }]) }) });
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn({ select: txSelect, update: txUpdate, insert: txInsert } as any));

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'revive@example.com', name: 'Revived', roleId: '22222222-2222-2222-2222-222222222222', orgAccess: 'none' })
      });

      expect(res.status).toBe(201);
      expect(resetAllFactorsAndInvalidateMock).toHaveBeenCalledWith(TOMBSTONE, 'invite-resurrect', { onlyIfTombstone: true });
      expect(resetAllFactorsAndInvalidateMock.mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(db.transaction).mock.invocationCallOrder[0]!);
      // Phone parity in the in-tx tombstone branch.
      expect(capturedTxSets.some((v) => v.status === 'invited' && v.phoneNumber === null && v.phoneVerified === false)).toBe(true);
    });

    it('U-7c: a re-invited removed account starts without platform-admin or a verified address', async () => {
      const TOMBSTONE = '46464646-4646-4646-4646-464646464646';
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '22222222-2222-2222-2222-222222222222', scope: 'partner', name: 'Admin', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: TOMBSTONE, status: 'disabled', passwordHash: null }]) }) }) } as any);
      resetAllFactorsAndInvalidateMock.mockResolvedValueOnce({
        mfaEpoch: 3, cleanup: { redisOk: true, permissionCacheOk: true, oauthOk: true }, remoteSessionsTerminated: 0, pendingSweepOk: true,
        inventory: { wasEnabled: false, previousMethod: null, hadTotp: false, hadSms: false, hadRecoveryCodes: false, hadPhone: false, passkeys: [], passkeysDeleted: 0 },
      });

      const capturedTxSets: Array<Record<string, unknown>> = [];
      const txSelect = vi.fn()
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: TOMBSTONE, email: 'returning@example.com', status: 'disabled', passwordHash: null, isPlatformAdmin: true, emailVerifiedAt: new Date('2026-01-01T00:00:00Z') }]) }) }) })
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue([{ id: TOMBSTONE, email: 'returning@example.com', status: 'disabled', passwordHash: null, isPlatformAdmin: true, emailVerifiedAt: new Date('2026-01-01T00:00:00Z') }]) }) }) }) })
        .mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn(() => Object.assign(Promise.resolve([]), { for: vi.fn().mockResolvedValue([]) })) }) }) });
      const txUpdate = vi.fn(() => ({ set: (values: Record<string, unknown>) => { capturedTxSets.push(values); return { where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: TOMBSTONE, email: 'returning@example.com', name: 'Returning', status: 'invited' }]) }) }; } }));
      const txInsert = vi.fn().mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'link-1' }]) }) });
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn({ select: txSelect, update: txUpdate, insert: txInsert } as any));

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'returning@example.com', name: 'Returning', roleId: '22222222-2222-2222-2222-222222222222', orgAccess: 'none' })
      });

      expect(res.status).toBe(201);
      const reset = capturedTxSets.find((v) => v.status === 'invited');
      expect(reset).toBeDefined();
      expect(reset).toMatchObject({ isPlatformAdmin: false, emailVerifiedAt: null });
    });

    it.each([
      ['U-7d: a member of a customer organization', { orgIds: ['33333333-3333-3333-3333-333333333333'], partnerIds: [] }, 409, /customer organization/],
      ['U-7e: a member of the partner itself', { orgIds: [], partnerIds: ['partner-123'] }, 409, /already exists in this scope/],
      ['U-7f: a member only of another partner', { orgIds: [], partnerIds: ['partner-456'] }, 201, undefined],
    ])('a partner invite leaves a disabled, passwordless account unchanged - %s', async (_label, memberships, status, error) => {
      const DISABLED = '47474747-4747-4747-4747-474747474747';
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '22222222-2222-2222-2222-222222222222', scope: 'partner', name: 'Admin', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: DISABLED, status: 'disabled', passwordHash: null }]) }) }) } as any);
      // Read before the factor sweep, and again under the account lock in the
      // transaction.
      listAccountMembershipsMock.mockResolvedValueOnce(memberships).mockResolvedValueOnce(memberships);

      // A disabled SSO account: no password, its membership kept.
      const accountLock = vi.fn().mockResolvedValue([{ id: DISABLED, email: 'sso@example.com', status: 'disabled', passwordHash: null, orgId: '33333333-3333-3333-3333-333333333333', partnerId: 'partner-123' }]);
      const txSelect = vi.fn()
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: DISABLED }]) }) }) })
        .mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn(() => Object.assign(Promise.resolve([]), { for: accountLock })) }) }) });
      const txUpdate = vi.fn(() => ({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: DISABLED, email: 'sso@example.com', name: 'SSO', status: 'invited', orgId: null }]) }) }) }));
      const txInsert = vi.fn().mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'link-1' }]) }) });
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn({ select: txSelect, update: txUpdate, insert: txInsert } as any));

      // The sweep is observed, not run: it would clear this account's factors.
      const realReset = (await vi.importActual<typeof import('../services/mfaFactorReset')>('../services/mfaFactorReset')).resetAllFactorsAndInvalidate;
      resetAllFactorsAndInvalidateMock.mockImplementation(async () => ({
        mfaEpoch: 3, cleanup: { redisOk: true, permissionCacheOk: true, oauthOk: true }, remoteSessionsTerminated: 0, pendingSweepOk: true,
        inventory: { wasEnabled: false, previousMethod: null, hadTotp: false, hadSms: false, hadRecoveryCodes: false, hadPhone: false, passkeys: [], passkeysDeleted: 0 },
      }));
      let res: Response;
      try {
        res = await app.request('/users/invite', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'sso@example.com', name: 'SSO', roleId: '22222222-2222-2222-2222-222222222222', orgAccess: 'none' })
        });
      } finally {
        resetAllFactorsAndInvalidateMock.mockImplementation(realReset);
      }

      expect(res.status).toBe(status);
      const body = await res.json();
      if (error) {
        expect(body.error).toMatch(error);
      } else {
        // The answer for an email another tenant holds.
        // Built like a real invite's body: a UUID id and the delivery fields
        // this deployment reports (an email service is configured here).
        expect(body).toEqual({
          id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
          email: 'sso@example.com', name: 'SSO', status: 'invited',
          roleId: '22222222-2222-2222-2222-222222222222', inviteEmailSent: true,
        });
        expect(body.id).not.toBe(DISABLED);
      }
      expect(resetAllFactorsAndInvalidateMock).not.toHaveBeenCalled();
      expect(accountLock).toHaveBeenCalledWith('update');
      expect(txUpdate).not.toHaveBeenCalled();
      expect(txInsert).not.toHaveBeenCalled();
      expect(sendInviteMock).not.toHaveBeenCalled();
    });

    it('U-7b: an existing ACTIVE user (multi-scope add) is not pre-flight reset', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '22222222-2222-2222-2222-222222222222', scope: 'partner', name: 'Admin', description: null, isSystem: true, partnerId: null, orgId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '55555555-5555-5555-5555-555555555555', status: 'active', passwordHash: 'hash' }]) }) }) } as any);
      const txSelect = vi.fn()
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '55555555-5555-5555-5555-555555555555', email: 'active@example.com', status: 'active', passwordHash: 'hash', orgId: null }]) }) }) })
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue([{ id: '55555555-5555-5555-5555-555555555555', email: 'active@example.com', status: 'active', passwordHash: 'hash', orgId: null }]) }) }) }) })
        .mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn(() => Object.assign(Promise.resolve([]), { for: vi.fn().mockResolvedValue([]) })) }) }) });
      const txInsert = vi.fn().mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'link-1' }]) }) });
      vi.mocked(db.transaction).mockImplementation(async (fn) => fn({ select: txSelect, insert: txInsert } as any));

      const res = await app.request('/users/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'active@example.com', name: 'Active', roleId: '22222222-2222-2222-2222-222222222222', orgAccess: 'none' })
      });

      expect(res.status).toBe(201);
      expect(resetAllFactorsAndInvalidateMock).not.toHaveBeenCalled();
    });
  });

  describe('POST /users/resend-invite', () => {
    const INVITEE = '11111111-1111-1111-1111-111111111111';
    const INVITE_ROLE = '44444444-4444-4444-4444-444444444444';
    const ORG = '33333333-3333-3333-3333-333333333333';
    const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    // These cases exercise the real rank + scope check rather than the
    // file-wide permissive stub, and restore the stub afterwards.
    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('../services/roleAssignment')>('../services/roleAssignment');
      assertCanManageTargetMock.mockImplementation(actual.assertCanManageTarget);
    });
    afterEach(() => {
      assertCanManageTargetMock.mockReset().mockResolvedValue(null);
    });

    // Select order in the handler: scoped invitee membership, the invite's
    // scoped role, then the role-ceiling reads (parent role, role permissions).
    function mockInvitee(row: Record<string, unknown> | null) {
      return { from: vi.fn().mockReturnValue(joinChain(row ? [row] : [])) } as any;
    }
    function mockInviteRole(role: Record<string, unknown> | null) {
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(role ? [role] : []) })
        })
      } as any;
    }
    const partnerRole = {
      id: INVITE_ROLE, scope: 'partner', name: 'Partner Admin', description: null,
      isSystem: false, parentRoleId: null, partnerId: 'partner-123', orgId: null
    };
    function mockParentRole() {
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any;
    }
    function mockRolePermissions(perms: Array<{ resource: string; action: string }>) {
      return { from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(perms) }) }) } as any;
    }
    const inviteeRow = {
      id: INVITEE, email: 'invitee@example.com', name: 'Invitee', status: 'invited',
      roleId: INVITE_ROLE, roleName: 'Partner Admin', roleIsSystem: false, orgAccess: 'all', orgIds: null
    };
    // The resend transaction locks the invitee's membership row; `lockedRoleId`
    // is the role that row carries at lock time.
    function mockResendTransaction(lockedRoleId: string | null, lockedSiteIds?: string[] | null) {
      const forUpdate = vi.fn().mockResolvedValue(
        lockedRoleId ? [{ roleId: lockedRoleId, siteIds: lockedSiteIds }] : []
      );
      const txSelect = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: forUpdate }) })
        })
      });
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ select: txSelect }));
      return forUpdate;
    }
    const inviteTokenWrites = () => fakeMailLinks;
    function resend() {
      return app.request('/users/resend-invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: INVITEE })
      });
    }

    it('refuses to resend when the invitee holds a membership outside the caller scope, issuing no token', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockInvitee(inviteeRow))
        .mockReturnValueOnce(mockInviteRole(partnerRole))
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([{ resource: 'users', action: 'read' }]));
      const forUpdate = mockResendTransaction(INVITE_ROLE);
      assertNoMembershipOutsideScopeMock.mockRejectedValueOnce(new MembershipOutsideScopeError('partner'));

      const res = await resend();

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/outside this partner/);
      expect(body.inviteUrl).toBeUndefined();
      expect(forUpdate).toHaveBeenCalled();
      expect(assertNoMembershipOutsideScopeMock).toHaveBeenCalledWith(
        expect.anything(), INVITEE, { scope: 'partner', partnerId: 'partner-123' }
      );
      expect(inviteTokenWrites()).toHaveLength(0);
      expect(sendInviteMock).not.toHaveBeenCalled();
    });

    it('resends an invite whose role the caller may assign', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockInvitee(inviteeRow))
        .mockReturnValueOnce(mockInviteRole(partnerRole))
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([{ resource: 'users', action: 'read' }]));
      const forUpdate = mockResendTransaction(INVITE_ROLE);

      const res = await resend();

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.inviteEmailSent).toBe(true);
      expect(assertCanManageTargetMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { scope: 'partner', partnerId: 'partner-123' },
        { roleId: INVITE_ROLE, isSystem: false, siteIds: undefined }
      );
            // One link, which names the invitee, and the outcome of its mail.
      expect(inviteTokenWrites()).toEqual([expect.objectContaining({
        purpose: 'staff_invite', claims: { userId: INVITEE }, outcome: { kind: 'sent' },
        mail: expect.objectContaining({ scope: { scope: 'partner', partnerId: 'partner-123' } }),
      })]);
      expect(sendInviteMock).toHaveBeenCalledTimes(1);
      // The membership row is locked (and its role re-read) before the new
      // token is written.
      expect(forUpdate).toHaveBeenCalledWith('update');
      expect(forUpdate.mock.invocationCallOrder[0]!).toBeLessThan(fakeMailLinkStore.createMailLink.mock.invocationCallOrder[0]!);
    });

    it('resend-invite applies the same role check as creating an invite', async () => {
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [{ resource: 'users', action: 'invite' }, { resource: 'users', action: 'read' }],
        partnerId: 'partner-123',
        orgId: null,
        roleId: 'role-user-manager',
        scope: 'partner'
      } as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(mockInvitee(inviteeRow))
        .mockReturnValueOnce(mockInviteRole(partnerRole))
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([{ resource: 'users', action: 'delete' }]));
      mockResendTransaction(INVITE_ROLE);

      const res = await resend();

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: 'Cannot assign a role with permission not held by caller: users:delete'
      });
      expect(inviteTokenWrites()).toHaveLength(0);
      expect(sendInviteMock).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(createAuditLogAsyncMock).not.toHaveBeenCalled();
    });

    it('refuses a site-restricted caller resending an invite outside its sites', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: 'partner-123',
          orgId: ORG,
          user: { id: 'user-123', email: 'restricted@example.com' }
        });
        return next();
      });
      vi.mocked(getUserPermissions).mockResolvedValue({
        permissions: [{ resource: '*', action: '*' }],
        partnerId: 'partner-123',
        orgId: ORG,
        roleId: 'role-site-admin',
        scope: 'organization',
        allowedSiteIds: [SITE_A]
      } as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(mockInvitee({
          id: INVITEE, email: 'invitee@example.com', name: 'Invitee', status: 'invited',
          roleId: INVITE_ROLE, roleName: 'Technician', roleIsSystem: false,
          siteIds: [SITE_B], deviceGroupIds: null
        }))
        .mockReturnValueOnce(mockInviteRole({ ...partnerRole, scope: 'organization', partnerId: null, orgId: ORG }))
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([]));
      mockResendTransaction(INVITE_ROLE, [SITE_B]);

      const res = await resend();

      try {
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Cannot manage a user outside your site access' });
        expect(inviteTokenWrites()).toHaveLength(0);
        expect(sendInviteMock).not.toHaveBeenCalled();
        expect(db.transaction).not.toHaveBeenCalled();
      } finally {
        vi.mocked(getUserPermissions).mockResolvedValue({
          permissions: [{ resource: '*', action: '*' }],
          partnerId: 'partner-123',
          orgId: null,
          roleId: 'role-admin',
          scope: 'partner'
        } as any);
      }
    });

    it('refuses when the invite role cannot be resolved in the caller scope', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockInvitee(inviteeRow))
        // A custom role owned by another partner does not resolve here.
        .mockReturnValueOnce(mockInviteRole({ ...partnerRole, partnerId: 'partner-other' }));
      mockResendTransaction(INVITE_ROLE);

      const res = await resend();

      expect(res.status).toBe(403);
      expect(inviteTokenWrites()).toHaveLength(0);
      expect(sendInviteMock).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('issues no token when the invite role changed after it was checked', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockInvitee(inviteeRow))
        .mockReturnValueOnce(mockInviteRole(partnerRole))
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([]));
      mockResendTransaction('55555555-5555-5555-5555-555555555555');

      const res = await resend();

      expect(res.status).toBe(409);
      expect(inviteTokenWrites()).toHaveLength(0);
      expect(sendInviteMock).not.toHaveBeenCalled();
    });

    it('issues no token when the invite membership was removed after it was checked', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockInvitee(inviteeRow))
        .mockReturnValueOnce(mockInviteRole(partnerRole))
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([]));
      mockResendTransaction(null);

      const res = await resend();

      expect(res.status).toBe(404);
      expect(inviteTokenWrites()).toHaveLength(0);
      expect(sendInviteMock).not.toHaveBeenCalled();
    });
  });

  describe('GET /users/me', () => {
    beforeEach(() => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'partner',
          partnerId: 'partner-123',
          orgId: null,
          user: { id: 'user-123', email: 'admin@example.com' }
        });
        return next();
      });
    });

    // The web sidebar gates platform-admin-only nav (account-deletion-requests)
    // and skips its badge fetch off this flag; if it ever stops being returned,
    // that fetch starts 403-spamming the console for every ordinary user again.
    it('returns isPlatformAdmin so the web can gate platform-admin-only nav', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'admin@example.com',
              name: 'Admin',
              avatarUrl: null,
              status: 'active',
              mfaEnabled: false,
              isPlatformAdmin: true,
              createdAt: new Date(),
              lastLoginAt: new Date(),
              setupCompletedAt: new Date(),
              passwordChangedAt: new Date(),
              preferences: {}
            }])
          })
        })
      } as any);

      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' }
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { isPlatformAdmin?: boolean };
      expect(body.isPlatformAdmin).toBe(true);
    });

    // #4018: this endpoint is what populates the WEB AUTH STORE's user object
    // (stores/auth.ts completeBootstrapLogin + fetchAndApplyPreferences), so
    // `hasPassword` here is the ONLY thing that makes
    // `useAuthStore(s => s.user?.hasPassword) === false` reachable in
    // production. Without it the SSO branches in the UI are dead code that
    // still passes a unit test which injects the store value directly.
    const meRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'user-123',
      email: 'admin@example.com',
      name: 'Admin',
      avatarUrl: null,
      status: 'active',
      mfaEnabled: false,
      isPlatformAdmin: false,
      createdAt: new Date(),
      lastLoginAt: new Date(),
      setupCompletedAt: new Date(),
      passwordChangedAt: new Date(),
      preferences: {},
      ...overrides,
    });

    const mockMeRow = (row: Record<string, unknown>) => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([row])
          })
        })
      } as any);
    };

    it('reports hasPassword false for an SSO-provisioned (passwordless) user', async () => {
      mockMeRow(meRow({ passwordHash: null }));

      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' }
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ hasPassword: false });
    });

    // #10650: the profile page decides whether to offer "Add backup" or
    // "Remove" for the authenticator app off this flag. It is computed in SQL
    // (the predicate's twin), so the secret column itself is never selected.
    it('reports totpEnrolled from the SQL predicate without ever selecting the secret', async () => {
      for (const totpEnrolled of [true, false]) {
        vi.mocked(db.select).mockClear();
        mockMeRow(meRow({ mfaEnabled: true, mfaMethod: 'passkey', passwordHash: 'hash', totpEnrolled }));

        const res = await app.request('/users/me', {
          headers: { Authorization: 'Bearer token' }
        });
        expect(res.status).toBe(200);
        const body = await res.json() as Record<string, unknown>;
        expect(body.totpEnrolled).toBe(totpEnrolled);
        expect(body).not.toHaveProperty('mfaSecret');

        const projection = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown> | undefined;
        expect(projection).toBeDefined();
        expect(projection).toHaveProperty('totpEnrolled');
        expect(projection).not.toHaveProperty('mfaSecret');
      }
    });

    it('reports totpEnrolled false when the row predicate is null', async () => {
      mockMeRow(meRow({ passwordHash: 'hash', totpEnrolled: null }));
      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' }
      });
      expect(res.status).toBe(200);
      expect((await res.json() as Record<string, unknown>).totpEnrolled).toBe(false);
    });

    it('reports hasPassword true for a password user and never leaks the hash', async () => {
      mockMeRow(meRow({ passwordHash: '$argon2id$v=19$m=65536$abc' }));

      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' }
      });
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body.hasPassword).toBe(true);
      expect(body).not.toHaveProperty('passwordHash');
      expect(JSON.stringify(body)).not.toContain('argon2id');
    });

    describe('pending email change', () => {
      const requestedAt = new Date('2026-12-01T10:00:00Z');
      // The account row, the partner row, then the lookup of the open link.
      const mockReads = (row: Record<string, unknown>, openLinks: unknown[]) => {
        const joined = vi.fn();
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([row]) }),
            innerJoin: joined.mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(openLinks) })
            })
          })
        } as any);
        return joined;
      };
      const readMe = async () => {
        const res = await app.request('/users/me', { headers: { Authorization: 'Bearer token' } });
        expect(res.status).toBe(200);
        return await res.json() as Record<string, unknown>;
      };

      it('answers the address that waits for its link, and since when', async () => {
        mockReads(meRow({ pendingEmail: 'new@example.com', pendingEmailRequestedAt: requestedAt }), [{ id: 'link-1' }]);
        expect(await readMe()).toMatchObject({
          email: 'admin@example.com',
          pendingEmail: 'new@example.com',
          pendingEmailRequestedAt: requestedAt.toISOString()
        });
      });

      it('answers null for both when the link can no longer be opened', async () => {
        mockReads(meRow({ pendingEmail: 'new@example.com', pendingEmailRequestedAt: requestedAt }), []);
        const body = await readMe();
        expect(body).toMatchObject({ pendingEmail: null, pendingEmailRequestedAt: null });
        expect(JSON.stringify(body)).not.toContain('new@example.com');
      });

      it('answers null for both, without looking for a link, when nothing is pending', async () => {
        const joined = mockReads(meRow({ pendingEmail: null, pendingEmailRequestedAt: null }), []);
        expect(await readMe()).toMatchObject({ pendingEmail: null, pendingEmailRequestedAt: null });
        expect(joined).not.toHaveBeenCalled();
      });
    });

    // #11621: the list /me returns must be resolved exactly as requirePermission
    // resolves it, or the web gates a control (Connect Desktop) differently from
    // the route behind it. requirePermission passes the token scope, which is
    // what lets a system-scope platform-admin session (no partner/org axis)
    // resolve at all; without it /me answered [] for that session.
    it.each([
      [{ scope: 'partner', partnerId: 'partner-123', orgId: null }, { partnerId: 'partner-123', orgId: undefined, scope: 'partner' }],
      [{ scope: 'organization', partnerId: null, orgId: 'org-9' }, { partnerId: undefined, orgId: 'org-9', scope: 'organization' }],
      [{ scope: 'system', partnerId: null, orgId: null }, { partnerId: undefined, orgId: undefined, scope: 'system' }],
    ])('resolves permissions on the same axis + scope as requirePermission (%o)', async (authShape, expected) => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', { ...authShape, user: { id: 'user-123', email: 'admin@example.com' } });
        return next();
      });
      mockMeRow(meRow());

      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' }
      });
      expect(res.status).toBe(200);
      expect(vi.mocked(getUserPermissions)).toHaveBeenCalledWith('user-123', expected);
    });

    describe('siteRestricted', () => {
      const SITE = '33333333-3333-4333-8333-333333333333';
      const perms = (overrides: Record<string, unknown>) => ({
        permissions: [{ resource: 'devices', action: 'read' }],
        partnerId: null,
        orgId: null,
        roleId: 'role-1',
        scope: 'organization',
        ...overrides,
      }) as any;
      const readMe = (query = '') =>
        app.request(`/users/me${query}`, { headers: { Authorization: 'Bearer token' } });

      it.each([
        ['a person limited to one site', perms({ orgId: 'org-9', allowedSiteIds: [SITE] }), true],
        ['a person limited to an empty set of sites', perms({ orgId: 'org-9', allowedSiteIds: [] }), true],
        ['a person of an organization without the limit', perms({ orgId: 'org-9' }), false],
        ['a person of the MSP with full access', perms({ scope: 'partner', partnerId: 'partner-123', orgAccess: 'all' }), false],
        ['a person of the MSP with selected organizations', perms({ scope: 'partner', partnerId: 'partner-123', orgAccess: 'selected', allowedOrgIds: ['org-9'] }), false],
        ['a platform administrator', perms({ scope: 'system', permissions: [{ resource: '*', action: '*' }] }), false],
        ['a person without a role', null, false],
      ])('%s', async (_who, resolved, expected) => {
        mockMeRow(meRow());
        vi.mocked(getUserPermissions).mockResolvedValueOnce(resolved);

        const res = await readMe();
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(JSON.parse(text).siteRestricted).toBe(expected);
        // The boolean only: neither the sites nor the field that holds them.
        expect(text).not.toContain(SITE);
        expect(text).not.toContain('allowedSiteIds');
      });

      it('takes nothing from the request', async () => {
        mockMeRow(meRow());
        vi.mocked(getUserPermissions).mockResolvedValueOnce(perms({ orgId: 'org-9', allowedSiteIds: [SITE] }));
        const res = await readMe('?siteRestricted=false');
        expect((await res.json() as { siteRestricted: boolean }).siteRestricted).toBe(true);
      });

      it('fails when the permissions cannot be read, and gives no answer about sites', async () => {
        mockMeRow(meRow());
        vi.mocked(getUserPermissions).mockRejectedValueOnce(new Error('permissions unavailable'));
        const res = await readMe();
        expect(res.status).toBe(500);
        expect(await res.text()).not.toContain('siteRestricted');
      });
    });

    // The web app hides billing nav and action buttons off this list. If /me
    // stops surfacing the user's grants, gated controls would render for users
    // who lack the permission (server still 403s, but it's a UX regression).
    it('returns the user permission grants for client-side UI gating', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'admin@example.com',
              name: 'Admin',
              avatarUrl: null,
              status: 'active',
              mfaEnabled: false,
              isPlatformAdmin: false,
              createdAt: new Date(),
              lastLoginAt: new Date(),
              setupCompletedAt: new Date(),
              passwordChangedAt: new Date(),
              preferences: {}
            }])
          })
        })
      } as any);

      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' }
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { permissions?: { resource: string; action: string }[] };
      // Mocked getUserPermissions returns the admin wildcard grant.
      expect(body.permissions).toEqual([{ resource: '*', action: '*' }]);
    });

    it('returns the authenticated partner default locale', async () => {
      const user = {
        id: 'user-123',
        email: 'admin@example.com',
        name: 'Admin',
        avatarUrl: null,
        status: 'active',
        mfaEnabled: false,
        isPlatformAdmin: false,
        createdAt: new Date(),
        lastLoginAt: new Date(),
        setupCompletedAt: new Date(),
        passwordChangedAt: new Date(),
        preferences: {},
      };
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([user]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ settings: { language: 'pt-BR' } }]),
            }),
          }),
        } as any);

      // A client-supplied selector must not influence which partner is read.
      const res = await app.request('/users/me?partnerId=other-partner', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ partnerDefaultLocale: 'pt-BR' });
      expect(vi.mocked(db.select).mock.calls[1]?.[0]).toEqual({
        settings: { __column: 'partners.settings' },
      });
      expect(eq).toHaveBeenCalledWith({ __column: 'partners.id' }, 'partner-123');
      expect(eq).not.toHaveBeenCalledWith({ __column: 'partners.id' }, 'other-partner');
    });

    // The web learns the partner's Service Management mode from here for
    // organization users: GET /orgs/partners/me is for partner users.
    describe('serviceManagementMode', () => {
      const selectAnswer = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
        }),
      }) as any;
      const as = (shape: Record<string, unknown>) =>
        vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
          c.set('auth', { ...shape, user: { id: 'user-123', email: 'admin@example.com' } });
          return next();
        });
      const readMe = async (partnerRow: Record<string, unknown> | null, query = '') => {
        vi.mocked(db.select).mockReset()
          .mockReturnValueOnce(selectAnswer([meRow()]))
          .mockReturnValue(selectAnswer(partnerRow ? [partnerRow] : []));
        const res = await app.request(`/users/me${query}`, { headers: { Authorization: 'Bearer token' } });
        expect(res.status).toBe(200);
        return await res.json() as Record<string, unknown>;
      };

      it.each(['native', 'external', 'off'])('answers %s to an organization user', async (mode) => {
        as({ scope: 'organization', partnerId: 'partner-123', orgId: 'org-9' });
        expect((await readMe({ serviceManagementMode: mode })).serviceManagementMode).toBe(mode);
      });

      it('answers it to a partner user too', async () => {
        expect((await readMe({ serviceManagementMode: 'off' })).serviceManagementMode).toBe('off');
      });

      it.each([
        ['a value it does not know', { serviceManagementMode: 'brand_new' }],
        ['no partner row', null],
      ])('answers native for %s', async (_case, row) => {
        as({ scope: 'organization', partnerId: 'partner-123', orgId: 'org-9' });
        expect((await readMe(row)).serviceManagementMode).toBe('native');
      });

      it('takes the partner from the session, never from the request, and answers nothing else of it', async () => {
        as({ scope: 'organization', partnerId: 'partner-123', orgId: 'org-9' });
        vi.mocked(eq).mockClear();
        const body = await readMe(
          { serviceManagementMode: 'off', serviceManagementPsaConnectionId: 'conn-1', name: 'Acme MSP' },
          '?partnerId=other-partner',
        );
        expect(body.serviceManagementMode).toBe('off');
        expect(vi.mocked(eq).mock.calls.flat()).toContain('partner-123');
        expect(vi.mocked(eq).mock.calls.flat()).not.toContain('other-partner');
        expect(JSON.stringify(body)).not.toMatch(/conn-1|Acme MSP/);
      });

      it('leaves the field out for a session without a partner', async () => {
        as({ scope: 'system', partnerId: null, orgId: null });
        expect(await readMe({ serviceManagementMode: 'off' })).not.toHaveProperty('serviceManagementMode');
      });
    });

    it.each([
      ['missing partner row', []],
      ['missing language', [{ settings: {} }]],
      ['unsupported stored language', [{ settings: { language: 'fr' } }]],
    ])('normalizes partner default locale to null for %s', async (_case, partnerRows) => {
      const user = {
        id: 'user-123',
        email: 'admin@example.com',
        name: 'Admin',
        avatarUrl: null,
        status: 'active',
        mfaEnabled: false,
        isPlatformAdmin: false,
        createdAt: new Date(),
        lastLoginAt: new Date(),
        setupCompletedAt: new Date(),
        passwordChangedAt: new Date(),
        preferences: {},
      };
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([user]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(partnerRows),
            }),
          }),
        } as any);

      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ partnerDefaultLocale: null });
    });

    it('does not query partner settings when the authenticated context has no partner', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          orgId: 'org-1',
          user: { id: 'user-123', email: 'admin@example.com' },
        });
        return next();
      });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'admin@example.com',
              preferences: {},
            }]),
          }),
        }),
      } as any);

      const res = await app.request('/users/me?partnerId=other-partner');

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ partnerDefaultLocale: null });
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('returns the partner default locale for an org-scoped session via a system DB context', async () => {
      // Regression test: org-scoped sessions get accessiblePartnerIds = []
      // (computeAccessiblePartnerIds in middleware/auth.ts), so reading
      // `partners` under the ambient (org-scoped) request context would be
      // filtered to zero rows by RLS. The handler must escalate to a system
      // context via runOutsideDbContext + withSystemDbAccessContext, exactly
      // like removeMembershipForScope elsewhere in this file.
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: 'partner-123',
          orgId: 'org-1',
          user: { id: 'user-123', email: 'admin@example.com' },
        });
        return next();
      });

      const user = {
        id: 'user-123',
        email: 'admin@example.com',
        name: 'Admin',
        avatarUrl: null,
        status: 'active',
        mfaEnabled: false,
        isPlatformAdmin: false,
        createdAt: new Date(),
        lastLoginAt: new Date(),
        setupCompletedAt: new Date(),
        passwordChangedAt: new Date(),
        preferences: {},
      };
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([user]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ settings: { language: 'pt-BR' } }]),
            }),
          }),
        } as any);

      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ partnerDefaultLocale: 'pt-BR' });
      expect(eq).toHaveBeenCalledWith({ __column: 'partners.id' }, 'partner-123');
      expect(runOutsideDbContext).toHaveBeenCalled();
      expect(withSystemDbAccessContext).toHaveBeenCalled();
    });

    it('includes mfaMethod so the web can pick the register re-auth tier (#2707)', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'admin@example.com',
              name: 'Admin',
              avatarUrl: null,
              status: 'active',
              mfaEnabled: true,
              mfaMethod: 'totp',
              isPlatformAdmin: false,
              createdAt: new Date(),
              lastLoginAt: new Date(),
              setupCompletedAt: new Date(),
              passwordChangedAt: new Date(),
              preferences: {}
            }])
          })
        })
      } as any);

      const res = await app.request('/users/me', {
        headers: { Authorization: 'Bearer token' }
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { mfaMethod?: unknown };
      expect(body.mfaMethod).toBe('totp');
    });
  });

  describe('PATCH /users/me validation', () => {
    beforeEach(() => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          orgId: 'org-1',
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });
      // The handler loads the caller's own row first; provide it so body-level
      // validation (e.g. the preferences-size guard) is reached. Zod-rejected
      // cases short-circuit before the handler and are unaffected.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ email: 'test@example.com', passwordHash: 'hash' }])
          })
        })
      } as any);
    });

    it('rejects invalid email format', async () => {
      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ email: 'not-an-email' })
      });
      expect(res.status).toBe(400);
    });

    it('rejects unknown top-level fields (strict schema)', async () => {
      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'ok', role: 'admin' })
      });
      expect(res.status).toBe(400);
    });

    it('rejects huge preferences payload (>64KB)', async () => {
      // build ~70KB blob
      const big = 'x'.repeat(70 * 1024);
      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ preferences: { blob: big } })
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('PREFERENCES_TOO_LARGE');
    });

    it.each([
      ['theme', 'sepia', /Invalid theme value/i],
      ['density', 'tiny', /Invalid density value/i],
      ['font', 'comic-sans', /Invalid font value/i],
      ['timeFormat', 'military-ish', /Invalid timeFormat value/i],
    ])('rejects invalid %s appearance preference', async (key, value, message) => {
      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ preferences: { [key]: value } })
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(message);
    });

    it.each(['off', 1, null])('rejects a non-boolean characterKeyShortcuts preference %s (#9348)', async (bad) => {
      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ preferences: { characterKeyShortcuts: bad } })
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/Invalid characterKeyShortcuts value/i);
    });

    it('rejects an invalid locale preference', async () => {
      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ preferences: { locale: 'klingon' } })
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe(
        'Invalid locale value. Must be en, pt-BR, es-419, fr-FR, fr-CA, de-DE, it-IT, or tr-TR.'
      );
    });

    it.each(['es-419', 'fr-FR', 'fr-CA', 'de-DE', 'it-IT', 'tr-TR'] as const)(
      'accepts and merges the %s locale preference',
      async (locale) => {
        const existingPreferences = { theme: 'dark' };
        const mergedPreferences = { ...existingPreferences, locale };
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                email: 'test@example.com',
                passwordHash: 'hash',
                preferences: existingPreferences,
              }]),
            }),
          }),
        } as any);
        const setMock = vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: 'user-123',
              email: 'test@example.com',
              name: 'Test User',
              avatarUrl: null,
              status: 'active',
              mfaEnabled: false,
              preferences: mergedPreferences,
            }]),
          }),
        });
        vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

        const res = await app.request('/users/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ preferences: { locale } }),
        });

        expect(res.status).toBe(200);
        expect(boundPreferencePatch(setMock)).toEqual({ locale });
        expect(await res.json()).toMatchObject({ preferences: { locale } });
      },
    );

    it('merges partial preference updates instead of clobbering existing keys', async () => {
      const existingPreferences = {
        theme: 'dark',
        density: 'compact',
        timeFormat: '12h',
        customKey: 'preserve-me'
      };
      const mergedPreferences = {
        ...existingPreferences,
        font: 'system',
        timeFormat: '24h'
      };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              email: 'test@example.com',
              passwordHash: 'hash',
              preferences: existingPreferences
            }])
          })
        })
      } as any);

      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: 'user-123',
            email: 'test@example.com',
            name: 'Test User',
            avatarUrl: null,
            status: 'active',
            mfaEnabled: false,
            preferences: mergedPreferences
          }])
        })
      });
      vi.mocked(db.update).mockReturnValue({
        set: setMock
      } as any);

      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ preferences: { font: 'system', timeFormat: '24h' } })
      });

      expect(res.status).toBe(200);
      expect(boundPreferencePatch(setMock)).toEqual({ font: 'system', timeFormat: '24h' });
      const body = await res.json();
      expect(body.preferences).toEqual(mergedPreferences);
    });

    it.each([
      ['lists', { devices: { v: 1 } }],
      ['dashboardGroups', { v: 1, groupIds: ['6f1c1d36-3a4b-4c55-9a51-111111111111'] }],
    ])('does not write the server-owned %s key sent in the body', async (key, value) => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ email: 'test@example.com', passwordHash: 'hash', preferences: {} }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'user-123', name: 'Test User' }]) })
      });
      vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ preferences: { theme: 'light', [key]: value } })
      });

      expect(res.status).toBe(200);
      expect(boundPreferencePatch(setMock)).toEqual({ theme: 'light' });
    });

    it('does not write the lists key sent in the body (both server-owned keys at once)', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ email: 'test@example.com', passwordHash: 'hash', preferences: {} }])
          })
        })
      } as any);
      const setMock = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'user-123', name: 'Test User' }]) })
      });
      vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ preferences: { theme: 'light', lists: { devices: { v: 1 } }, dashboardGroups: { v: 1, groupIds: [] } } })
      });

      expect(res.status).toBe(200);
      expect(boundPreferencePatch(setMock)).toEqual({ theme: 'light' });
    });
  });

  describe('PATCH /users/me audit coverage (SOC2)', () => {
    // Every successful self-profile change MUST produce an audit_logs row,
    // regardless of caller scope. Partner-scope callers have orgId === null,
    // so the audit must resolve an attribution org via resolveUserAuditOrgId
    // rather than being skipped entirely (the SOC2 coverage gap).

    // Builds a select(...) chain node that resolves to `rows`.
    const selectNode = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(rows)
        })
      })
    });

    function mockProfileUpdateReturning(
      row: Record<string, unknown>,
      self: { email: string; passwordHash: string | null } = {
        email: 'test@example.com',
        passwordHash: 'hash'
      }
    ) {
      // The handler now issues db.select twice when the email changes:
      //   1) load the caller's own row ({ email, passwordHash })
      //   2) email uniqueness check (no conflicting row → [])
      // Name-only changes only issue (1). Fall through default returns [] so the
      // uniqueness check (when reached) never reports a conflict.
      vi.mocked(db.select)
        .mockReturnValueOnce(selectNode([self]) as any)
        .mockReturnValue(selectNode([]) as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([row])
          })
        })
      } as any);
    }

    it('audits a partner-scope self-profile change (orgId resolved via resolveUserAuditOrgId)', async () => {
      // Partner-scope caller: auth.orgId === null. Pre-fix the handler skips
      // the audit because it is guarded by `if (auth.orgId)`. This asserts the
      // audit fires with an org resolved from the user's membership.
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'partner',
          partnerId: 'partner-123',
          orgId: null,
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });
      resolveUserAuditOrgIdMock.mockResolvedValueOnce('resolved-org-1');
      mockProfileUpdateReturning({
        id: 'user-123',
        email: 'test@example.com',
        name: 'New Partner Name',
        avatarUrl: null,
        status: 'active',
        mfaEnabled: false,
        preferences: null
      });

      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'New Partner Name' })
      });

      expect(res.status).toBe(200);
      expect(resolveUserAuditOrgIdMock).toHaveBeenCalledWith('user-123');
      expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(1);
      expect(createAuditLogAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'resolved-org-1',
          actorId: 'user-123',
          action: 'user.profile.update',
          resourceType: 'user',
          resourceId: 'user-123',
          result: 'success',
          details: expect.objectContaining({ changedFields: ['name'] })
        })
      );
    });

    it('audits a partner-scope self profile change (non-email, no step-up)', async () => {
      // Previously this test PATCHed { email } with no password. The email-change
      // step-up now requires currentPassword, so the email-change audit behavior
      // moved into the dedicated "email change step-up" describe below. This test
      // preserves the original INTENT — partner-scope self-changes are audited as
      // user.profile.update — by exercising a non-email field (name). (avatarUrl
      // is no longer a PATCH /me field; avatars are managed via /users/me/avatar.)
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'partner',
          partnerId: 'partner-123',
          orgId: null,
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });
      resolveUserAuditOrgIdMock.mockResolvedValueOnce('resolved-org-2');
      mockProfileUpdateReturning({
        id: 'user-123',
        email: 'test@example.com',
        name: 'Renamed User',
        avatarUrl: null,
        status: 'active',
        mfaEnabled: false,
        preferences: null
      });

      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Renamed User' })
      });

      expect(res.status).toBe(200);
      // No email change → no step-up of any kind.
      expect(requireCurrentPasswordStepUpMock).not.toHaveBeenCalled();
      expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(1);
      expect(createAuditLogAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'resolved-org-2',
          action: 'user.profile.update',
          details: expect.objectContaining({ changedFields: ['name'] })
        })
      );
    });

    it('still audits an org-scope self-profile change (no regression, no resolve needed)', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          orgId: 'org-1',
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });
      mockProfileUpdateReturning({
        id: 'user-123',
        email: 'test@example.com',
        name: 'New Org Name',
        avatarUrl: null,
        status: 'active',
        mfaEnabled: false,
        preferences: null
      });

      const res = await app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'New Org Name' })
      });

      expect(res.status).toBe(200);
      // Org context is present, so no fallback resolution is required.
      expect(resolveUserAuditOrgIdMock).not.toHaveBeenCalled();
      expect(createAuditLogAsyncMock).toHaveBeenCalledTimes(1);
      expect(createAuditLogAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-1',
          action: 'user.profile.update',
          details: expect.objectContaining({ changedFields: ['name'] })
        })
      );
    });
  });

  describe('PATCH /users/me email change → PENDING address (SR2-17, SR2-18)', () => {
    // SR2-17/18: an authenticated email change must NOT move the live identity
    // (users.email) until the new address is PROVEN. The request records a
    // pending address behind a recovery-grade step-up (password + a fresh
    // existing-factor grant for MFA-protected accounts) and mints an
    // email_change verification token. The commit (Task 8) does the swap +
    // sign-out. requestPendingEmailChange is mocked here (unit-tested in
    // services/pendingEmail.test.ts); these tests own the ROUTE contract.
    const GRANT = '11111111-1111-4111-8111-111111111111';

    const selectNode = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(rows)
        })
      })
    });

    // SET payloads passed to the single profile db.update. The killer assertion
    // for SR2-17 is that `email` is NEVER among them.
    let updateSetCalls: Array<Record<string, unknown>> = [];
    const mockUpdate = (row: Record<string, unknown>) => {
      updateSetCalls = [];
      vi.mocked(db.update).mockReturnValue({
        set: (values: Record<string, unknown>) => {
          updateSetCalls.push(values);
          return {
            where: () => ({ returning: () => Promise.resolve([row]) })
          };
        }
      } as any);
    };

    // The route selects the caller's own row exactly ONCE (self load). There is
    // deliberately no second uniqueness select — that would be an enumeration
    // oracle (SR2 property 3).
    const mockSelf = (self: { email: string; passwordHash: string | null; partnerId?: string }) => {
      vi.mocked(db.select).mockReturnValue(
        selectNode([{ preferences: null, partnerId: 'partner-abc', ...self }]) as any
      );
    };

    const orgScopeAuth = () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          orgId: 'org-1',
          user: { id: 'user-123', email: 'old@example.com' }
        });
        return next();
      });
    };

    // The row the profile write returns. `email` is the OLD (unchanged) address —
    // the write never touches it.
    const updatedRow = () => ({
      id: 'user-123',
      email: 'old@example.com',
      name: 'Test User',
      avatarUrl: null,
      status: 'active',
      mfaEnabled: false,
      preferences: null
    });

    const patchMe = (payload: Record<string, unknown>) =>
      app.request('/users/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(payload)
      });

    it('SR2-17: does NOT move users.email; records a pending address instead', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash', partnerId: 'p1' });
      mockUpdate(updatedRow());

      const res = await patchMe({ email: 'new@corp.com', currentPassword: 'pw' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.email).toBe('old@example.com'); // unchanged!
      expect(body.pendingEmail).toBe('new@corp.com');
      expect(body.verificationSent).toBe(true);
      // The killer assertion: no db.update ever set `email`.
      expect(updateSetCalls.length).toBeGreaterThan(0);
      expect(updateSetCalls.every((s) => !('email' in s))).toBe(true);
      // The pending write was delegated to the service, scoped to the user's
      // OWN partner (read off the row, not the null org-scope token).
      expect(requestPendingEmailChangeMock).toHaveBeenCalledWith({
        userId: 'user-123',
        partnerId: 'p1',
        newEmail: 'new@corp.com'
      });
    });

    it('SR2-17: does NOT sign the user out at initiation (no revoke, no post-commit cleanup)', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });

      expect(res.status).toBe(200);
      // The email_epoch bump lives inside the (mocked) pending-email service; the
      // ROUTE must not run the sign-out machinery: no transaction (families
      // revoke), no post-commit OAuth/Redis sweep.
      expect(requestPendingEmailChangeMock).toHaveBeenCalledTimes(1);
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
    });

    it('SR2-17: no enumeration oracle — the route makes NO cross-account uniqueness probe', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());

      const res = await patchMe({ email: 'someone-elses@corp.com', currentPassword: 'pw' });

      expect(res.status).toBe(200);
      // Exactly ONE select (the self load). A second select would be the
      // uniqueness probe whose 409 leaks that the address is taken — the
      // response must be uniform whether or not it collides (collision fails
      // closed at COMMIT as 23505, Task 8).
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
    });

    it('SR2-18: an MFA-protected user with NO fresh step-up grant is refused (nothing written)', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      userIsMfaProtectedMock.mockResolvedValue(true);
      enforceExistingFactorStepUpMock.mockImplementationOnce(async (c: any) =>
        c.json({ error: 'existing_factor_step_up_required', stepUpUrl: '/auth/mfa/step-up' }, 403)
      );

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' }); // no grant

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'existing_factor_step_up_required' });
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('SR2-18: an MFA-protected user WITH a valid fresh grant succeeds (grant consumed)', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      userIsMfaProtectedMock.mockResolvedValue(true);
      enforceExistingFactorStepUpMock.mockResolvedValue(null); // fresh grant validates + consumes

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw', stepUpGrantId: GRANT });

      expect(res.status).toBe(200);
      expect((await res.json()).pendingEmail).toBe('new@example.com');
      expect(enforceExistingFactorStepUpMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        GRANT,
        { consume: true }
      );
    });

    // #5306 — an OPEN grace window makes policy.required false everywhere else,
    // but this gate must still refuse: a session stolen before enrollment would
    // otherwise get 14 days in which to repoint the recovery address.
    it('SR2-18 + #5306: an unenrolled user inside the MFA grace window still cannot move the recovery address', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      getEffectiveMfaPolicyMock.mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: true, passkey: true },
        pendingEnrollment: { deadline: new Date(Date.now() + 10 * 86_400_000).toISOString() },
        source: { roleForceMfa: true, settingsRequireMfa: false, killSwitchOff: false, graceWindow: 'active' as const }
      });
      userIsMfaProtectedMock.mockResolvedValue(false);

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'mfa_enrollment_required' });
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('SR2-18: a forced-enrollment user (policy required, unenrolled) cannot move the recovery address', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      getEffectiveMfaPolicyMock.mockResolvedValue({
        required: true,
        allowedMethods: { totp: true, sms: true, passkey: true },
        pendingEnrollment: null,
        source: { roleForceMfa: true, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const }
      });
      userIsMfaProtectedMock.mockResolvedValue(false);

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'mfa_enrollment_required' });
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('SR2-18: a passwordless, factor-less account is refused outright (no vacuous mfa=true pass)', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: null });
      mockUpdate(updatedRow());
      userIsMfaProtectedMock.mockResolvedValue(false);
      getEffectiveMfaPolicyMock.mockResolvedValue({
        required: false,
        allowedMethods: { totp: true, sms: true, passkey: true },
        pendingEnrollment: null,
        source: { roleForceMfa: false, settingsRequireMfa: false, killSwitchOff: true, graceWindow: 'none' as const }
      });

      const res = await patchMe({ email: 'new@example.com' });

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/cannot change its email/i);
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('SR2-18: a passwordless MFA-PROTECTED account with a grant succeeds and audits stepUp=mfa', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: null });
      mockUpdate(updatedRow());
      userIsMfaProtectedMock.mockResolvedValue(true);
      enforceExistingFactorStepUpMock.mockResolvedValue(null);

      const res = await patchMe({ email: 'new@example.com', stepUpGrantId: GRANT });

      expect(res.status).toBe(200);
      const requested = createAuditLogAsyncMock.mock.calls
        .map((c: any[]) => c[0])
        .find((a: any) => a.action === 'user.email.change.requested');
      expect(requested.details).toMatchObject({ stepUp: 'mfa', pendingEmail: 'new@example.com' });
    });

    it('local-password user WITHOUT currentPassword ⇒ 400, nothing written', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());

      const res = await patchMe({ email: 'new@example.com' });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/current password is required/i);
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('local-password user with WRONG password ⇒ 401, nothing written', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      requireCurrentPasswordStepUpMock.mockImplementationOnce(async (c: any) =>
        c.json({ error: 'Invalid credentials' }, 401)
      );

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'wrong' });

      expect(res.status).toBe(401);
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('SSO-enforced org ⇒ 403, nothing written', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      isPasswordAuthDisabledBySsoMock.mockResolvedValue(true);

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/sso/i);
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('notifies the OLD address that a change was REQUESTED and sends verification to the NEW address', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });

      expect(res.status).toBe(200);
      // Security notice to the OLD (still-authoritative) address, pending:true.
      expect(sendEmailChangedMock).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'old@example.com', newEmail: 'new@example.com', pending: true })
      );
      // Verification link to the NEW address, carrying the minted token.
      expect(sendVerificationEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'new@example.com',
          verificationUrl: expect.stringContaining('raw-token-mock')
        })
      );
    });

    it('audits user.email.change.requested with {previousEmail, pendingEmail, stepUp} and NO revocation fields', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });

      expect(res.status).toBe(200);
      const calls = createAuditLogAsyncMock.mock.calls.map((c: any[]) => c[0]);
      const actions = calls.map((a) => a.action);
      expect(actions).toContain('user.profile.update');
      expect(actions).toContain('user.email.change.requested');
      // The old committed-change action must NOT fire at initiation.
      expect(actions).not.toContain('user.email.change');
      const requested = calls.find((a) => a.action === 'user.email.change.requested');
      expect(requested.details).toMatchObject({
        previousEmail: 'old@example.com',
        pendingEmail: 'new@example.com',
        stepUp: 'password'
      });
      // Nothing is revoked at initiation — those fields belong to the commit.
      expect(requested.details).not.toHaveProperty('sessionsRevoked');
      expect(requested.details).not.toHaveProperty('oauthGrantsRevokedOk');
    });

    it('PARTNER-scope request resolves an attribution org for the requested audit', async () => {
      // Partner-scope caller: auth.orgId === null → resolve via resolveUserAuditOrgId.
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'partner',
          partnerId: 'partner-123',
          orgId: null,
          user: { id: 'user-123', email: 'old@example.com' }
        });
        return next();
      });
      resolveUserAuditOrgIdMock.mockResolvedValue('resolved-org-x');
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());

      const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });

      expect(res.status).toBe(200);
      expect(resolveUserAuditOrgIdMock).toHaveBeenCalledWith('user-123');
      const requested = createAuditLogAsyncMock.mock.calls
        .map((c: any[]) => c[0])
        .find((a: any) => a.action === 'user.email.change.requested');
      expect(requested.orgId).toBe('resolved-org-x');
    });

    it('name-only PATCH still works and records NO pending change, NO step-up', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate({ ...updatedRow(), name: 'Renamed' });

      const res = await patchMe({ name: 'Renamed' });

      expect(res.status).toBe(200);
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(requireCurrentPasswordStepUpMock).not.toHaveBeenCalled();
      expect(getEffectiveMfaPolicyMock).not.toHaveBeenCalled();
      const actions = createAuditLogAsyncMock.mock.calls.map((c: any[]) => c[0].action);
      expect(actions).toContain('user.profile.update');
      expect(actions).not.toContain('user.email.change.requested');
    });

    it('same-address PATCH ⇒ 200, no pending change, no step-up gate', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());

      const res = await patchMe({ email: 'OLD@example.com' });

      expect(res.status).toBe(200);
      expect(requestPendingEmailChangeMock).not.toHaveBeenCalled();
      expect(getEffectiveMfaPolicyMock).not.toHaveBeenCalled();
      expect(isPasswordAuthDisabledBySsoMock).not.toHaveBeenCalled();
    });

    it('mixed name+email: profile.update lists only WRITTEN fields (name); the pending email is on the requested audit', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate({ ...updatedRow(), name: 'New' });

      const res = await patchMe({ name: 'New', email: 'new@example.com', currentPassword: 'pw' });

      expect(res.status).toBe(200);
      const calls = createAuditLogAsyncMock.mock.calls.map((c: any[]) => c[0]);
      const profileUpdate = calls.find((a) => a.action === 'user.profile.update');
      expect(profileUpdate.details.changedFields).toContain('name');
      // email is NOT a committed field change, so it must not appear here.
      expect(profileUpdate.details.changedFields).not.toContain('email');
      expect(calls.map((a) => a.action)).toContain('user.email.change.requested');
    });

    it('email service NOT configured ⇒ warns, records the pending change, still 200', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      getEmailServiceMock.mockReturnValue(null);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });
        expect(res.status).toBe(200);
        // The change is recorded, and the answer does not claim that a mail left.
        expect(await res.json()).toMatchObject({ pendingEmail: 'new@example.com', verificationSent: false });
        expect(sendVerificationEmailMock).not.toHaveBeenCalled();
        expect(sendEmailChangedMock).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Email service not configured')
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('says verificationSent false when the mail to the NEW address was refused, still 200 and pending', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      sendVerificationEmailMock.mockRejectedValueOnce(new Error('smtp down'));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ pendingEmail: 'new@example.com', verificationSent: false });
        // The old address is still told.
        expect(sendEmailChangedMock).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('says verificationSent true when only the notice to the OLD address failed', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      sendEmailChangedMock.mockRejectedValueOnce(new Error('mailbox full'));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });
        expect(res.status).toBe(200);
        expect((await res.json()).verificationSent).toBe(true);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('fails closed ⇒ 500 when the pending-email write throws (0-row / RLS), no verification sent', async () => {
      orgScopeAuth();
      mockSelf({ email: 'old@example.com', passwordHash: 'hash' });
      mockUpdate(updatedRow());
      requestPendingEmailChangeMock.mockRejectedValueOnce(
        new Error('requestPendingEmailChange: pending email write matched 0 rows for user-123')
      );
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const res = await patchMe({ email: 'new@example.com', currentPassword: 'pw' });
        expect(res.status).toBe(500);
        expect(sendVerificationEmailMock).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('PATCH /users/:id (admin update)', () => {
    it.each([
      { field: 'name', value: 'Cross-tenant rename' },
      { field: 'status', value: 'disabled' },
    ])('rejects organization-scoped global identity update for $field before lookup', async ({ field, value }) => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          partnerOrgAccess: null,
          orgId: 'org-a',
          user: { id: 'org-admin', email: 'admin-a@example.com' },
        });
        return next();
      });

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ [field]: value }),
      });

      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
    });

    it.each(['selected', 'all'] as const)(
      'rejects a partner admin with orgAccess=%s before any global identity lookup or side effect',
      async (partnerOrgAccess) => {
        vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
          c.set('auth', {
            scope: 'partner',
            partnerId: 'partner-123',
            partnerOrgAccess,
            orgId: null,
            user: { id: 'partner-admin', email: 'admin@example.com' },
          });
          return next();
        });

        const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ name: 'Cross-partner rename' }),
        });

        expect(res.status).toBe(403);
        expect(db.select).not.toHaveBeenCalled();
        expect(db.transaction).not.toHaveBeenCalled();
        expect(withSystemDbAccessContext).not.toHaveBeenCalled();
        expect(runPostCommitCleanup).not.toHaveBeenCalled();
      }
    );

    it('allows system authority to update a global identity', async () => {
      authAsSystem();
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '11111111-1111-1111-1111-111111111111',
              email: 'u@example.com',
              name: 'User',
              status: 'active',
            }]),
          }),
        }),
      } as any);
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({
        update: vi.fn(() => ({
          set: vi.fn(() => ({
            where: vi.fn(() => ({
              returning: vi.fn().mockResolvedValue([{
                id: '11111111-1111-1111-1111-111111111111',
                email: 'u@example.com',
                name: 'Renamed by platform admin',
                status: 'active',
              }]),
            })),
          })),
        })),
      }));

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Renamed by platform admin' }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        id: '11111111-1111-1111-1111-111111111111',
        name: 'Renamed by platform admin',
      });
      expect(db.select).toHaveBeenCalledTimes(1);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
    });

    it('rejects unknown top-level fields including roleId (strict schema)', async () => {
      // The Edit dialog historically sent { email, name, roleId } and roleId was
      // silently dropped because updateUserSchema lacked .strict(). After the
      // hardening, the extra field must surface as 400 instead of a no-op 200.
      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'New Name', roleId: '22222222-2222-2222-2222-222222222222' })
      });
      expect(res.status).toBe(400);
    });

    it('rejects an arbitrary extra field (strict schema, defense in depth)', async () => {
      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'New Name', mysteryField: 'oops' })
      });
      expect(res.status).toBe(400);
    });

    // Task 9: the status update, the auth-epoch advance, and the durable
    // refresh-family revoke must all land in the SAME db.transaction, with
    // the lifecycle service's post-commit cleanup running exactly once after
    // it commits (epoch).
    it('advances the auth epoch and revokes refresh-token families in the same transaction, then runs post-commit cleanup (epoch)', async () => {
      authAsSystem();
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: '11111111-1111-1111-1111-111111111111',
                email: 'u@example.com',
                name: 'User',
                status: 'active',
              },
            ]),
          }),
        }),
      } as any);

      // Minimal `tx` stub: routes .returning() by the SET shape.
      // advanceUserEpochs sets `authEpoch`; anything else is the main users
      // update. revokeAllRefreshFamilies never calls .returning().
      const capturedUpdates: Array<Record<string, unknown>> = [];
      const txUpdate = vi.fn((_table: any) => ({
        set: (values: Record<string, unknown>) => {
          capturedUpdates.push(values);
          return {
            where: () => ({
              returning: () =>
                'authEpoch' in values
                  ? Promise.resolve([{ authEpoch: 1, mfaEpoch: 0, emailEpoch: 0, passwordResetEpoch: 0 }])
                  : Promise.resolve([
                      {
                        id: '11111111-1111-1111-1111-111111111111',
                        email: 'u@example.com',
                        name: 'User',
                        status: 'disabled',
                      },
                    ])
            })
          };
        }
      }));
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({ update: txUpdate }));

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ status: 'disabled' })
      });

      expect(res.status).toBe(200);
      // A pending email-address change is cancelled in the same transaction.
      expect(capturedUpdates).toContainEqual(expect.objectContaining({ pendingEmail: null, pendingEmailRequestedAt: null }));
      // advanceUserEpochs-shaped update on `users` (auth_epoch increment).
      expect(capturedUpdates.some((v) => 'authEpoch' in v)).toBe(true);
      // revokeAllRefreshFamilies-shaped update on `refresh_token_families`
      // (revoked_at/revoked_reason via COALESCE).
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(runPostCommitCleanup).toHaveBeenCalledWith('11111111-1111-1111-1111-111111111111');
      expect(runPostCommitCleanup).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST /users/:id/role', () => {
    it('refuses when the target holds a membership outside the caller scope, writing no epoch or family revoke', async () => {
      queueScopedUserRow({
        id: '11111111-1111-1111-1111-111111111111',
        email: 'target@example.com',
        name: 'Target User',
        status: 'active',
        roleId: 'role-current',
        roleName: 'Viewer',
        roleIsSystem: false,
        orgAccess: 'all',
        orgIds: null
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                {
                  id: '44444444-4444-4444-4444-444444444444',
                  scope: 'partner',
                  name: 'Operator',
                  description: null,
                  isSystem: false,
                  parentRoleId: null,
                  partnerId: 'partner-123',
                  orgId: null
                }
              ])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ parentRoleId: null }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
      const capturedUpdates: Array<Record<string, unknown>> = [];
      const txUpdate = vi.fn((_table: any) => ({
        set: (values: Record<string, unknown>) => {
          capturedUpdates.push(values);
          return { where: () => ({ returning: () => Promise.resolve([{ id: 'link-1' }]) }) };
        }
      }));
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({ update: txUpdate }));
      assertNoMembershipOutsideScopeMock.mockRejectedValueOnce(new MembershipOutsideScopeError('partner'));

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111/role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId: '44444444-4444-4444-4444-444444444444' })
      });

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/outside this partner/);
      expect(assertNoMembershipOutsideScopeMock).toHaveBeenCalledWith(
        expect.anything(), '11111111-1111-1111-1111-111111111111', { scope: 'partner', partnerId: 'partner-123' }
      );
      expect(capturedUpdates.some((v) => 'authEpoch' in v)).toBe(false);
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(false);
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
    });

    it('should assign a partner role', async () => {
      queueScopedUserRow({
        id: '11111111-1111-1111-1111-111111111111',
        email: 'target@example.com',
        name: 'Target User',
        status: 'active',
        roleId: 'role-current',
        roleName: 'Viewer',
        roleIsSystem: false,
        orgAccess: 'all',
        orgIds: null
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                {
                  id: '44444444-4444-4444-4444-444444444444',
                  scope: 'partner',
                  name: 'Operator',
                  description: null,
                  isSystem: false,
                  parentRoleId: null,
                  partnerId: 'partner-123',
                  orgId: null
                }
              ])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ parentRoleId: null }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([])
            })
          })
        } as any);

      // The membership update, the auth-epoch advance, and the durable
      // refresh-family revoke must all land in the SAME db.transaction,
      // matching removeMembershipForScope/suspend/MFA-reset — a role change
      // must end an already-live MCP OAuth bearer, not just make it useless.
      const capturedUpdates: Array<Record<string, unknown>> = [];
      const txUpdate = vi.fn((_table: any) => ({
        set: (values: Record<string, unknown>) => {
          capturedUpdates.push(values);
          return {
            where: () => ({
              returning: () =>
                'authEpoch' in values
                  ? Promise.resolve([{ authEpoch: 1, mfaEpoch: 0, emailEpoch: 0, passwordResetEpoch: 0 }])
                  : Promise.resolve([{ id: 'link-1' }])
            })
          };
        }
      }));
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({ update: txUpdate }));

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111/role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roleId: '44444444-4444-4444-4444-444444444444'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      // A role change signs the user out but leaves a pending email change.
      expect(capturedUpdates.some((v) => 'pendingEmail' in v)).toBe(false);
      // advanceUserEpochs-shaped update on `users` (auth_epoch increment).
      expect(capturedUpdates.some((v) => 'authEpoch' in v)).toBe(true);
      // revokeAllRefreshFamilies-shaped update on `refresh_token_families`
      // (revoked_at/revoked_reason via COALESCE).
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(runPostCommitCleanup).toHaveBeenCalledWith('11111111-1111-1111-1111-111111111111');
      expect(runPostCommitCleanup).toHaveBeenCalledTimes(1);
      // Belt to the permissions-epoch braces: a role change must also END any
      // live remote session the target holds, not merely make the NEXT
      // revocation-lease renew fail ~25s later.
      expect(vi.mocked(terminateUserRemoteSessions)).toHaveBeenCalledWith(
        '11111111-1111-1111-1111-111111111111',
      );
    });

    it('does not tear down remote sessions when the role assignment is refused', async () => {
      const res = await app.request('/users/user-123/role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId: '44444444-4444-4444-4444-444444444444' }),
      });
      expect(res.status).toBe(403);
      expect(vi.mocked(terminateUserRemoteSessions)).not.toHaveBeenCalled();
    });

    it('rejects self role assignment', async () => {
      const res = await app.request('/users/user-123/role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roleId: '44444444-4444-4444-4444-444444444444'
        })
      });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('rejects assigning roles broader than the caller', async () => {
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [{ resource: 'users', action: 'write' }],
        partnerId: 'partner-123',
        orgId: null,
        roleId: 'role-user-manager',
        scope: 'partner'
      } as any);
      queueScopedUserRow({
        id: '11111111-1111-1111-1111-111111111111',
        email: 'target@example.com',
        name: 'Target User',
        status: 'active',
        roleId: 'role-current',
        roleName: 'Viewer',
        roleIsSystem: false,
        orgAccess: 'all',
        orgIds: null
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                {
                  id: '44444444-4444-4444-4444-444444444444',
                  scope: 'partner',
                  name: 'Operator',
                  description: null,
                  isSystem: false,
                  parentRoleId: null,
                  partnerId: 'partner-123',
                  orgId: null
                }
              ])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ parentRoleId: null }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ resource: 'devices', action: 'write' }])
            })
          })
        } as any);

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111/role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roleId: '44444444-4444-4444-4444-444444444444'
        })
      });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    // The target's CURRENT role/site access must be
    // checked against the caller, independent of whether the NEW role is
    // within the caller's ceiling.
    it('404s when the target has no membership in the caller scope', async () => {
      queueScopedUserRow(null);

      const res = await app.request('/users/99999999-9999-9999-9999-999999999999/role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId: '44444444-4444-4444-4444-444444444444' })
      });

      expect(res.status).toBe(404);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('rejects the mutation when the caller may not manage the target (rank/scope check)', async () => {
      queueScopedUserRow({
        id: '11111111-1111-1111-1111-111111111111',
        email: 'target@example.com',
        name: 'Target User',
        status: 'active',
        roleId: 'role-current',
        roleName: 'Admin',
        roleIsSystem: false,
        orgAccess: 'all',
        orgIds: null
      });
      assertCanManageTargetMock.mockResolvedValueOnce('Cannot manage a user outside your site access');

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111/role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId: '44444444-4444-4444-4444-444444444444' })
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Cannot manage a user outside your site access' });
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });
  });

  describe('POST /users/:id/org-access (#7034)', () => {
    const TARGET = '11111111-1111-1111-1111-111111111111';
    const ORG_A = '33333333-3333-3333-3333-333333333333';
    const ORG_B = '55555555-5555-5555-5555-555555555555';
    const FOREIGN = '66666666-6666-6666-6666-666666666666';
    const TARGET_ROLE = '44444444-4444-4444-4444-444444444444';

    // Select order in the handler: scoped target membership, the target's
    // scoped role, the role-ceiling reads (parent role, role permissions),
    // then — for 'selected' only — the partner-org ownership probe.
    function mockScopedTarget(row: Record<string, unknown> | null) {
      return {
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue(row ? [row] : [])
              })
            })
          })
        })
      } as any;
    }
    function mockTargetRole() {
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: TARGET_ROLE, scope: 'partner', name: 'Technician', description: null,
              isSystem: false, parentRoleId: null, partnerId: 'partner-123', orgId: null
            }])
          })
        })
      } as any;
    }
    function mockParentRole() {
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ parentRoleId: null }]) }) }) } as any;
    }
    function mockRolePermissions(perms: Array<{ resource: string; action: string }>) {
      return { from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(perms) }) }) } as any;
    }
    function mockOwnedOrgs(ids: string[]) {
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))) }) } as any;
    }
    const targetRow = (orgAccess: string, orgIds: string[] | null) => ({
      id: TARGET, email: 'tech@example.com', name: 'Tech', status: 'active',
      roleId: TARGET_ROLE, roleName: 'Technician', orgAccess, orgIds
    });
    function captureUpdate(returned: Array<{ id: string }> = [{ id: 'link-1' }]) {
      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(returned) })
      });
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);
      // The membership update runs in its own transaction; route it to the
      // same doubles.
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(db));
      return setSpy;
    }
    function post(body: unknown, id = TARGET) {
      return app.request(`/users/${id}/org-access`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }

    it('grants an additional organization to a selected-access partner user, audited, cache cleared, sessions ended', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockScopedTarget(targetRow('selected', [ORG_A])))
        .mockReturnValueOnce(mockTargetRole())
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([]))
        .mockReturnValueOnce(mockOwnedOrgs([ORG_A, ORG_B]));
      const setSpy = captureUpdate();

      const res = await post({ orgAccess: 'selected', orgIds: [ORG_A, ORG_B, ORG_B] });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ success: true, orgAccess: 'selected', orgIds: [ORG_A, ORG_B] });
      // Deduplicated, exactly like the invite path persists it.
      expect(setSpy).toHaveBeenCalledWith({ orgAccess: 'selected', orgIds: [ORG_A, ORG_B] });
      // The ownership probe is scoped to the caller's partner, not a bare id lookup.
      expect(vi.mocked(eq)).toHaveBeenCalledWith(organizations.partnerId, 'partner-123');
      expect(createAuditLogAsyncMock).toHaveBeenCalledWith(expect.objectContaining({
        action: 'user.org_access.update',
        partnerId: 'partner-123',
        orgId: undefined,
        resourceType: 'user',
        resourceId: TARGET,
        details: expect.objectContaining({
          scope: 'partner',
          previousOrgAccess: 'selected',
          previousOrgIds: [ORG_A],
          orgAccess: 'selected',
          orgIds: [ORG_A, ORG_B]
        })
      }));
      expect(clearPermissionCache).toHaveBeenCalledWith(TARGET);
      expect(vi.mocked(terminateUserRemoteSessions)).toHaveBeenCalledWith(TARGET);
    });

    it('refuses with 403, and ends no sessions, when the user also has access outside this partner', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockScopedTarget(targetRow('selected', [ORG_A])))
        .mockReturnValueOnce(mockTargetRole())
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([]));
      captureUpdate();
      assertNoMembershipOutsideScopeMock.mockImplementation(async () => {
        throw new MembershipOutsideScopeError('partner');
      });
      let res: Response;
      try {
        res = await post({ orgAccess: 'all' });
      } finally {
        assertNoMembershipOutsideScopeMock.mockImplementation(async () => undefined);
      }

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/outside this partner/);
      expect(assertNoMembershipOutsideScopeMock).toHaveBeenCalledWith(
        expect.anything(), TARGET, { scope: 'partner', partnerId: 'partner-123' }
      );
      expect(vi.mocked(terminateUserRemoteSessions)).not.toHaveBeenCalled();
      expect(clearPermissionCache).not.toHaveBeenCalled();
      expect(createAuditLogAsyncMock).not.toHaveBeenCalled();
    });

    it("switches to 'all' and stores org_ids as NULL", async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockScopedTarget(targetRow('selected', [ORG_A])))
        .mockReturnValueOnce(mockTargetRole())
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([]));
      const setSpy = captureUpdate();

      const res = await post({ orgAccess: 'all' });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalledWith({ orgAccess: 'all', orgIds: null });
    });

    it('rejects an organization outside the caller partner before any write', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockScopedTarget(targetRow('selected', [ORG_A])))
        .mockReturnValueOnce(mockTargetRole())
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([]))
        .mockReturnValueOnce(mockOwnedOrgs([ORG_A]));

      const res = await post({ orgAccess: 'selected', orgIds: [ORG_A, FOREIGN] });

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/organization/i);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
      expect(vi.mocked(inArray)).toHaveBeenCalledWith(organizations.id, [ORG_A, FOREIGN]);
      expect(createAuditLogAsyncMock).not.toHaveBeenCalled();
    });

    it("requires orgIds for 'selected' and refuses them otherwise", async () => {
      const missing = await post({ orgAccess: 'selected' });
      expect(missing.status).toBe(400);
      expect((await missing.json()).error).toContain('orgIds');

      const empty = await post({ orgAccess: 'selected', orgIds: [] });
      expect(empty.status).toBe(400);

      const stray = await post({ orgAccess: 'all', orgIds: [ORG_A] });
      expect(stray.status).toBe(400);
      expect((await stray.json()).error).toContain('orgIds');

      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('rejects unknown keys (strict schema)', async () => {
      const res = await post({ orgAccess: 'all', roleId: TARGET_ROLE });
      expect(res.status).toBe(400);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('refuses changing your own organization access', async () => {
      const res = await post({ orgAccess: 'all' }, 'user-123');
      expect(res.status).toBe(403);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('returns 404 when the target is not a member of the caller partner', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedTarget(null));
      const res = await post({ orgAccess: 'all' });
      expect(res.status).toBe(404);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('refuses a target whose role exceeds what the caller could assign', async () => {
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [{ resource: 'users', action: 'invite' }],
        partnerId: 'partner-123',
        orgId: null,
        roleId: 'role-user-manager',
        scope: 'partner'
      } as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(mockScopedTarget(targetRow('none', null)))
        .mockReturnValueOnce(mockTargetRole())
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([{ resource: 'devices', action: 'write' }]));

      const res = await post({ orgAccess: 'all' });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('is a no-op (no write, no audit, no teardown) when nothing changed', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockScopedTarget(targetRow('selected', [ORG_A, ORG_B])))
        .mockReturnValueOnce(mockTargetRole())
        .mockReturnValueOnce(mockParentRole())
        .mockReturnValueOnce(mockRolePermissions([]))
        .mockReturnValueOnce(mockOwnedOrgs([ORG_A, ORG_B]));

      const res = await post({ orgAccess: 'selected', orgIds: [ORG_B, ORG_A] });

      expect(res.status).toBe(200);
      expect((await res.json()).changed).toBe(false);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
      expect(createAuditLogAsyncMock).not.toHaveBeenCalled();
      expect(vi.mocked(terminateUserRemoteSessions)).not.toHaveBeenCalled();
    });

    it('is refused for an organization-scoped caller', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: 'partner-123',
          orgId: 'org-123',
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });

      const res = await post({ orgAccess: 'all' });

      expect(res.status).toBe(400);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /users/:id (Task 9/14: epoch bump + refresh-family revoke + post-commit cleanup on removal)', () => {
    // removeMembershipForScope now runs the membership delete + orphan
    // neutralization + advanceUserEpochs + revokeAllRefreshFamilies in ONE
    // db.transaction (system context). Build a minimal `tx` stub: `select`
    // backs the orphan check (hasOtherMembership controls whether it finds a
    // remaining link and short-circuits neutralize), `update` captures every
    // `.set()` call's values so tests can assert the epoch/family-revoke
    // shapes fired, and routes .returning() by whether the values look like
    // an epoch bump (mirrors advanceUserEpochs' real SET shape).
    function mockRemoveMembershipTx(opts: {
      deletedRows: Array<{ id: string }>;
      hasOtherMembership?: boolean;
      passkeyRows?: Array<{ id: string; credentialId: string; name: string | null }>;
      targetId?: string;
    }) {
      const { deletedRows, hasOtherMembership = true, passkeyRows = [], targetId = 'target' } = opts;
      // Rank/scope pre-check's target fetch always finds a manageable target
      // here — these tests exercise removeMembershipForScope's own behavior
      // (including the race where the row is gone by delete time), not the
      // pre-check itself. See the dedicated pre-check tests below.
      queueScopedUserRow({
        id: targetId,
        email: 'target@example.com',
        name: 'Target User',
        status: 'active',
        roleId: 'role-current',
        roleName: 'Viewer',
        roleIsSystem: false,
        orgAccess: 'all',
        orgIds: null,
        siteIds: null
      });
      const capturedUpdates: Array<Record<string, unknown>> = [];
      // Ordered trace of tx operations so tests can assert D3's order.
      const calls: string[] = [];
      const txDelete = vi.fn((table: unknown) => {
        calls.push(table === userPasskeys ? 'delete-passkeys' : 'delete-membership');
        return {
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue(table === userPasskeys ? passkeyRows : deletedRows)
          })
        };
      });
      // Orphan checks read partnerUsers/organizationUsers; the factor-reset
      // inventory snapshot reads `users` — route by table identity.
      const txSelect = vi.fn(() => ({
        from: vi.fn((table: unknown) => ({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(
              table === users
                ? [{ mfaEnabled: true, mfaMethod: 'totp', mfaSecret: 'enc', mfaRecoveryCodes: ['h1'], phoneNumber: '+15550100', phoneVerified: true }]
                : hasOtherMembership ? [{ id: 'other-link' }] : []
            )
          })
        }))
      }));
      const txUpdate = vi.fn((_table: any) => ({
        set: (values: Record<string, unknown>) => {
          capturedUpdates.push(values);
          calls.push(
            'pendingEmail' in values ? 'cancel-email-change'
              : 'authEpoch' in values ? 'epochs'
              : 'revokedReason' in values ? 'families'
              : 'mfaSecret' in values ? 'clear-factors'
              : values.status === 'disabled' ? 'neutralize'
              : 'update'
          );
          return {
            where: () => {
              const ret: any = Promise.resolve(undefined);
              ret.returning = () =>
                'authEpoch' in values
                  ? Promise.resolve([{ authEpoch: 2, mfaEpoch: 2, emailEpoch: 0, passwordResetEpoch: 0 }])
                  : 'mfaSecret' in values
                    ? Promise.resolve([{ id: targetId }])
                    : Promise.resolve([]);
              return ret;
            }
          };
        }
      }));
      vi.mocked(db.transaction).mockImplementation(async (fn: any) =>
        fn({ delete: txDelete, select: txSelect, update: txUpdate })
      );
      return { txDelete, txSelect, txUpdate, capturedUpdates, calls };
    }

    it('refuses removal when the target holds a membership outside the caller scope, writing nothing after the gate', async () => {
      const { calls } = mockRemoveMembershipTx({ deletedRows: [{ id: 'link-1' }] });
      assertNoMembershipOutsideScopeMock.mockRejectedValueOnce(new MembershipOutsideScopeError('partner'));

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/outside this partner/);
      expect(assertNoMembershipOutsideScopeMock).toHaveBeenCalledWith(
        expect.anything(), '11111111-1111-1111-1111-111111111111', { scope: 'partner', partnerId: 'partner-123' }
      );
      // The gate runs after the membership write in the same transaction and
      // aborts it: no epoch bump, family revoke or neutralize follows.
      expect(calls).toEqual(['delete-membership']);
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
      expect(terminateUserRemoteSessions).not.toHaveBeenCalled();
    });

    it('removes a partner user, advances their epoch + revokes refresh families in-tx, then runs post-commit cleanup', async () => {
      const { capturedUpdates } = mockRemoveMembershipTx({ deletedRows: [{ id: 'link-1' }] });

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      // advanceUserEpochs-shaped update (auth_epoch increment).
      expect(capturedUpdates.some((v) => 'authEpoch' in v)).toBe(true);
      // revokeAllRefreshFamilies-shaped update (revoked_at/revoked_reason).
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(runPostCommitCleanup).toHaveBeenCalledWith('11111111-1111-1111-1111-111111111111');
      expect(runPostCommitCleanup).toHaveBeenCalledTimes(1);
      // Belt: membership removal must also END any live remote session the
      // removed member holds, not only advance the permissions epoch that the
      // next revocation-lease renew will notice.
      expect(vi.mocked(terminateUserRemoteSessions)).toHaveBeenCalledWith(
        '11111111-1111-1111-1111-111111111111',
      );
    });

    it('does not tear down remote sessions when no membership row was deleted', async () => {
      mockRemoveMembershipTx({ deletedRows: [] });

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: 'User not found',
        code: ERROR_CODES.NOT_FOUND,
      });
      expect(vi.mocked(terminateUserRemoteSessions)).not.toHaveBeenCalled();
    });

    it('does not run post-commit cleanup when no row was deleted (404)', async () => {
      mockRemoveMembershipTx({ deletedRows: [] });

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
    });

    it('still 200s even when post-commit cleanup reports a partial failure (best-effort, never throws)', async () => {
      vi.mocked(runPostCommitCleanup).mockResolvedValueOnce({
        redisOk: false,
        permissionCacheOk: true,
        oauthOk: true
      });
      mockRemoveMembershipTx({ deletedRows: [{ id: 'link-1' }] });

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
    });

    it('removes an organization user, advances their epoch + revokes refresh families, then runs post-commit cleanup', async () => {
      // Same shape for organization-scope removals — org-scoped JWTs also
      // carry an accessibleOrgIds claim that must be invalidated.
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          orgId: 'org-456',
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });

      const { capturedUpdates } = mockRemoveMembershipTx({ deletedRows: [{ id: 'link-2' }] });

      const res = await app.request('/users/22222222-2222-2222-2222-222222222222', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(capturedUpdates.some((v) => 'authEpoch' in v)).toBe(true);
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(runPostCommitCleanup).toHaveBeenCalledWith('22222222-2222-2222-2222-222222222222');
      expect(runPostCommitCleanup).toHaveBeenCalledTimes(1);
    });

    it('U-5: advances {auth, mfa} epochs + revokes families BEFORE neutralizing, and deletes an orphan’s passkeys', async () => {
      const TARGET = '11111111-1111-1111-1111-111111111111';
      const { capturedUpdates, calls } = mockRemoveMembershipTx({
        deletedRows: [{ id: 'link-1' }], hasOtherMembership: false, targetId: TARGET,
        passkeyRows: [{ id: 'pk-1', credentialId: 'cred-1', name: null }],
      });

      const res = await app.request(`/users/${TARGET}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(calls).toEqual(['delete-membership', 'epochs', 'families', 'cancel-email-change', 'neutralize', 'clear-factors', 'delete-passkeys']);
      const epochs = capturedUpdates.find((v) => 'authEpoch' in v)!;
      expect(epochs).toHaveProperty('mfaEpoch'); // D3: neutralization bumps BOTH epochs
      expect(capturedUpdates.filter((v) => 'authEpoch' in v)).toHaveLength(1); // exactly one bump — no double-bump
      expect(capturedUpdates.some((v) => v.status === 'disabled' && v.passwordHash === null)).toBe(true);
      expect(capturedUpdates.some((v) => v.mfaEnabled === false && v.phoneNumber === null)).toBe(true);
      expect(runPostCommitCleanup).toHaveBeenCalledWith(TARGET);
    });

    it('U-6: a user with another membership is not neutralized and keeps their passkeys', async () => {
      const { capturedUpdates, calls } = mockRemoveMembershipTx({ deletedRows: [{ id: 'link-1' }], hasOtherMembership: true });

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', { method: 'DELETE', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(calls).toEqual(['delete-membership', 'epochs', 'families', 'cancel-email-change']);
      expect(capturedUpdates.some((v) => v.status === 'disabled')).toBe(false);
      expect(calls).not.toContain('delete-passkeys');
    });

    // Rank + scope pre-check runs BEFORE the membership
    // delete transaction — a denial must never reach db.transaction.
    it('404s when the target has no membership in the caller scope', async () => {
      queueScopedUserRow(null);

      const res = await app.request('/users/99999999-9999-9999-9999-999999999999', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });

    it('rejects the deletion when the caller may not manage the target (rank/scope check)', async () => {
      queueScopedUserRow({
        id: '11111111-1111-1111-1111-111111111111',
        email: 'target@example.com',
        name: 'Target User',
        status: 'active',
        roleId: 'role-current',
        roleName: 'Admin',
        roleIsSystem: false,
        orgAccess: 'all',
        orgIds: null
      });
      assertCanManageTargetMock.mockResolvedValueOnce('Cannot assign a role with permission not held by caller: users:delete');

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });
  });

  describe('POST /users/:id/mfa/reset (admin recovery: clear factor + invalidate assurance)', () => {
    const TARGET = '11111111-1111-1111-1111-111111111111';

    // getScopedMembership (partner scope) reads partnerUsers ⋈ roles only —
    // never `users`, which org-scoped RLS hides for a member homed elsewhere.
    function mockScopedUser(found: boolean) {
      return {
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(found ? [{ roleId: 'r1', roleIsSystem: false }] : [])
            })
          })
        })
      } as any;
    }

    // tx stub for resetAllFactorsAndInvalidate: advanceUserEpochs({mfa}) sets
    // `mfaEpoch` and RETURNs the epoch row; revokeAllRefreshFamilies sets
    // revoked_at/revoked_reason; resetAllFactors reads the inventory (select),
    // clears users columns (update … returning) and deletes passkeys
    // (delete … returning).
    function mockFactorChangeTx(opts: {
      inventory?: Partial<{ mfaEnabled: boolean; mfaMethod: string | null; mfaSecret: string | null; mfaRecoveryCodes: unknown; phoneNumber: string | null; phoneVerified: boolean }>;
      passkeyRows?: Array<{ id: string; credentialId: string; name: string | null }>;
      // The target's membership as re-read under the row lock inside the
      // reset transaction. Defaults to the row the rank check saw.
      lockedMembership?: Array<{ roleId: string; siteIds?: string[] | null }>;
    } = {}) {
      const inventoryRow = { email: 'target@example.com', mfaEnabled: false, mfaMethod: null, mfaSecret: null, mfaRecoveryCodes: null, phoneNumber: null, phoneVerified: false, ...opts.inventory };
      const lockedMembership = opts.lockedMembership ?? [{ roleId: 'r1' }];
      const passkeyRows = opts.passkeyRows ?? [];
      const capturedUpdates: Array<Record<string, unknown>> = [];
      const calls: string[] = [];
      const txSelect = vi.fn(() => ({
        from: vi.fn((table: unknown) => ({
          where: vi.fn().mockReturnValue({
            limit: vi.fn(() => {
              const rows = table === partnerUsers ? lockedMembership : [inventoryRow];
              const ret: any = Promise.resolve(rows);
              ret.for = vi.fn(() => {
                calls.push(table === partnerUsers ? 'lock-membership' : 'lock');
                return Promise.resolve(rows);
              });
              return ret;
            })
          })
        }))
      }));
      const txUpdate = vi.fn((_table: any) => ({
        set: (values: Record<string, unknown>) => {
          capturedUpdates.push(values);
          calls.push(
            'pendingEmail' in values
              ? 'cancel-email-change'
              : 'mfaEpoch' in values
              ? 'epochs'
              : 'revokedReason' in values
                ? 'families'
                : 'revokedAt' in values && 'revokedBy' in values
                  ? 'office-binding'
                  : 'mfaSecret' in values
                    ? 'clear-factors'
                    : 'update'
          );
          return {
            where: () => {
              const ret: any = Promise.resolve(undefined);
              ret.returning = () =>
                'mfaEpoch' in values
                  ? Promise.resolve([{ authEpoch: 0, mfaEpoch: 7, emailEpoch: 0, passwordResetEpoch: 0 }])
                  : 'mfaSecret' in values
                    ? Promise.resolve([{ id: TARGET }])
                    : Promise.resolve([]);
              return ret;
            }
          };
        }
      }));
      const txDelete = vi.fn((table: unknown) => {
        calls.push(table === userPasskeys ? 'delete-passkeys' : 'delete');
        return { where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(table === userPasskeys ? passkeyRows : []) }) };
      });
      vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn({ select: txSelect, update: txUpdate, delete: txDelete }));
      return { capturedUpdates, calls, txDelete };
    }

    it('refuses when the target holds a membership outside the caller scope, clearing nothing', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(true));
      userIsMfaProtectedMock.mockResolvedValue(true);
      const { calls, capturedUpdates } = mockFactorChangeTx({ inventory: { mfaEnabled: true, mfaMethod: 'totp', mfaSecret: 'enc' } });
      assertNoMembershipOutsideScopeMock.mockRejectedValueOnce(new MembershipOutsideScopeError('partner'));

      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/outside this partner/);
      expect(assertNoMembershipOutsideScopeMock).toHaveBeenCalledWith(
        expect.anything(), TARGET, { scope: 'partner', partnerId: 'partner-123' }
      );
      // Gate runs after the membership lock, before any epoch/factor write.
      expect(calls).toEqual(['lock-membership']);
      expect(capturedUpdates).toHaveLength(0);
    });

    it('U-1: resets a passkey-only target even when users.mfaEnabled is false (inventory gate, not the column)', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(true));
      userIsMfaProtectedMock.mockResolvedValue(true);
      const { capturedUpdates, calls } = mockFactorChangeTx({
        inventory: { mfaEnabled: false, mfaMethod: null },
        passkeyRows: [{ id: 'pk-1', credentialId: 'cred-1', name: 'Lost key' }],
      });

      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(userIsMfaProtectedMock).toHaveBeenCalledWith(TARGET);
      // Cross-user write went through the system-context escape.
      expect(runOutsideDbContext).toHaveBeenCalled();
      expect(withSystemDbAccessContext).toHaveBeenCalled();
      // One transaction: target membership locked FIRST (rank check made
      // atomic with the reset) → mfa_epoch bump → families → Office binding
      // revoke → users clear → passkey delete.
      expect(calls).toEqual(['lock-membership', 'epochs', 'families', 'office-binding', 'clear-factors', 'delete-passkeys', 'cancel-email-change']);
      expect(capturedUpdates.some((v) => v.mfaEnabled === false && v.mfaSecret === null && v.phoneNumber === null && v.phoneVerified === false)).toBe(true);
      expect(capturedUpdates.some((v) => 'mfaEpoch' in v)).toBe(true);
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(true);
      expect(runPostCommitCleanup).toHaveBeenCalledWith(TARGET);
      expect(createAuditLogAsyncMock).toHaveBeenCalledWith(expect.objectContaining({
        action: 'user.mfa_reset', resourceId: TARGET, actorId: 'user-123',
        details: expect.objectContaining({ method: 'passkey', passkeysDeleted: 1, mfaEpoch: 7, pendingSweepOk: true }),
      }));
    });

    it('U-2: resets every factor for a mixed TOTP+SMS+recovery+two-passkey target and audits each deleted credential', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(true));
      userIsMfaProtectedMock.mockResolvedValue(true);
      const { capturedUpdates } = mockFactorChangeTx({
        inventory: { mfaEnabled: true, mfaMethod: 'sms', mfaSecret: 'enc', mfaRecoveryCodes: ['h1'], phoneNumber: '+15550100', phoneVerified: true },
        passkeyRows: [{ id: 'pk-1', credentialId: 'cred-1', name: 'A' }, { id: 'pk-2', credentialId: 'cred-2', name: 'B' }],
      });

      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const clear = capturedUpdates.find((v) => 'mfaSecret' in v)!;
      expect(clear).toMatchObject({ mfaSecret: null, mfaEnabled: false, mfaMethod: null, mfaRecoveryCodes: null, phoneNumber: null, phoneVerified: false });
      const audit = createAuditLogAsyncMock.mock.calls.find(([p]) => p.action === 'user.mfa_reset')![0];
      expect(audit.details).toMatchObject({
        method: 'sms',
        factors: { totp: true, sms: true, recoveryCodes: true, phone: true, passkeys: [{ id: 'pk-1', credentialId: 'cred-1', name: 'A' }, { id: 'pk-2', credentialId: 'cred-2', name: 'B' }] },
        passkeysDeleted: 2,
        teardownFailed: false,
      });
    });

    it('U-3: sweeps mfa:setup and both passkey challenge keys after the transaction committed', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(true));
      userIsMfaProtectedMock.mockResolvedValue(true);
      mockFactorChangeTx({ inventory: { mfaEnabled: true, mfaMethod: 'totp', mfaSecret: 'enc' } });
      const redis = getRedis() as unknown as { del: ReturnType<typeof vi.fn> };

      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(redis.del).toHaveBeenCalledWith(`mfa:setup:${TARGET}`, `sms:phone-setup:${TARGET}`, `passkey:challenge:registration:${TARGET}`, `passkey:challenge:authentication:${TARGET}`);
      expect(redis.del.mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(db.transaction).mock.invocationCallOrder[0]!);
    });

    it('U-4: 400s when the inventory is empty (no enabled factor AND no live passkey) and opens no transaction', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(true));
      userIsMfaProtectedMock.mockResolvedValue(false);

      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'MFA is not enabled for this user' });
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });

    it('refuses to reset the caller’s own MFA (must use self-service disable)', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', { scope: 'partner', partnerId: 'partner-123', orgId: null, user: { id: TARGET, email: 'target@example.com' } });
        return next();
      });
      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(400);
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });

    it('404s for a target outside the caller’s tenant (no cross-tenant reset; no inventory probe)', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(false));
      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(404);
      expect(userIsMfaProtectedMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });

    // Rank + scope check runs BEFORE the factor-inventory
    // probe — a caller who may not manage the target must never learn whether
    // MFA is even enabled for them.
    it('aborts with 409 and writes nothing when the target membership changed after the rank check', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(true));
      userIsMfaProtectedMock.mockResolvedValue(true);
      const { calls } = mockFactorChangeTx({
        inventory: { mfaEnabled: true, mfaMethod: 'totp', mfaSecret: 'enc' },
        lockedMembership: [{ roleId: 'r-promoted' }],
      });

      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(409);
      expect(calls).toEqual(['lock-membership']);
      expect(createAuditLogAsyncMock).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'user.mfa_reset' }));
    });

    it('aborts with 404 when the target membership was removed after the rank check', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(true));
      userIsMfaProtectedMock.mockResolvedValue(true);
      const { calls } = mockFactorChangeTx({
        inventory: { mfaEnabled: true, mfaMethod: 'totp', mfaSecret: 'enc' },
        lockedMembership: [],
      });

      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(404);
      expect(calls).toEqual(['lock-membership']);
    });

    it('rejects the reset when the caller may not manage the target (rank/scope check)', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockScopedUser(true));
      assertCanManageTargetMock.mockResolvedValueOnce('Cannot manage a user outside your site access');

      const res = await app.request(`/users/${TARGET}/mfa/reset`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Cannot manage a user outside your site access' });
      expect(userIsMfaProtectedMock).not.toHaveBeenCalled();
      expect(vi.mocked(db.transaction)).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /users/:id remote session teardown on deactivation', () => {
    const teardownMock = vi.mocked(terminateUserRemoteSessions);

    beforeEach(() => authAsSystem());

    // The status PATCH mutation now runs update(users) + advanceUserEpochs +
    // revokeAllRefreshFamilies in ONE db.transaction. Build a minimal `tx`
    // stub whose `update` routes .returning() by the SET shape: an
    // advanceUserEpochs call sets `authEpoch`, so anything else is the main
    // users update and gets `updatedRow`. revokeAllRefreshFamilies never
    // calls .returning() so its result is unused.
    function mockPatchTx(updatedRow: { id: string; email: string; name: string; status: string } | null) {
      const capturedUpdates: Array<Record<string, unknown>> = [];
      const txUpdate = vi.fn((_table: any) => ({
        set: (values: Record<string, unknown>) => {
          capturedUpdates.push(values);
          return {
            where: () => ({
              returning: () =>
                'authEpoch' in values
                  ? Promise.resolve([{ authEpoch: 1, mfaEpoch: 0, emailEpoch: 0, passwordResetEpoch: 0 }])
                  : Promise.resolve(updatedRow ? [updatedRow] : [])
            })
          };
        }
      }));
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({ update: txUpdate }));
      return { txUpdate, capturedUpdates };
    }

    // The system-authority identity lookup returns the existing record.
    // seedPatch also wires the transaction to
    // return the post-mutation row so the becameInactive branch runs.
    function seedPatch(
      recordStatus: 'active' | 'invited' | 'disabled',
      updatedStatus: 'active' | 'invited' | 'disabled',
    ) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: '11111111-1111-1111-1111-111111111111',
                email: 'u@example.com',
                name: 'User',
                status: recordStatus,
              },
            ]),
          }),
        }),
      } as any);

      return mockPatchTx({
        id: '11111111-1111-1111-1111-111111111111',
        email: 'u@example.com',
        name: 'User',
        status: updatedStatus,
      });
    }

    function patchStatus(status: string) {
      return app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ status }),
      });
    }

    it('tears down remote sessions on the active→disabled transition', async () => {
      const { capturedUpdates } = seedPatch('active', 'disabled');

      const res = await patchStatus('disabled');

      expect(res.status).toBe(200);
      // A status change voids the user's API keys too (#7489): credential_epoch
      // advances with auth_epoch, so re-enabling cannot resurrect them.
      expect(capturedUpdates.some((v) => 'authEpoch' in v && 'credentialEpoch' in v)).toBe(true);
      expect(teardownMock).toHaveBeenCalledTimes(1);
      expect(teardownMock).toHaveBeenCalledWith('11111111-1111-1111-1111-111111111111');
    });

    it('returns 503 when teardown reports the failure sentinel', async () => {
      teardownMock.mockResolvedValueOnce(-1);
      seedPatch('active', 'disabled');

      const res = await patchStatus('disabled');

      expect(res.status).toBe(503);
      expect(teardownMock).toHaveBeenCalledTimes(1);
    });

    it('does NOT tear down sessions on a no-op update (name only, still active)', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: '11111111-1111-1111-1111-111111111111',
                email: 'u@example.com',
                name: 'User',
                status: 'active',
              },
            ]),
          }),
        }),
      } as any);
      const { capturedUpdates } = mockPatchTx({
        id: '11111111-1111-1111-1111-111111111111',
        email: 'u@example.com',
        name: 'Renamed',
        status: 'active',
      });

      const res = await app.request('/users/11111111-1111-1111-1111-111111111111', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Renamed' }),
      });

      expect(res.status).toBe(200);
      expect(teardownMock).not.toHaveBeenCalled();
      // A name-only edit is NOT an authentication-state change: it must not
      // advance epochs (that would sign the user out everywhere), revoke
      // refresh-token families, or run post-commit cleanup.
      expect(capturedUpdates.some((v) => 'authEpoch' in v)).toBe(false);
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(false);
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
    });

    it('does NOT tear down sessions on a reactivation (disabled→active)', async () => {
      seedPatch('disabled', 'active');

      const res = await patchStatus('active');

      expect(res.status).toBe(200);
      expect(teardownMock).not.toHaveBeenCalled();
    });
  });

  describe('avatar endpoints', () => {
    const ME_ID = 'user-123';

    // Minimal valid PNG bytes (1x1 transparent PNG)
    const PNG_BYTES = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
      0x54, 0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
      0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
      0x42, 0x60, 0x82,
    ]);

    // JPEG SOI + minimal junk (FF D8 FF E0 ...). Not a real image but the
    // magic-byte check only inspects the first three bytes.
    const JPEG_BYTES = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(64, 0),
    ]);

    // WebP RIFF header (12 bytes is enough for the sniff function).
    const WEBP_BYTES = Buffer.concat([
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, // RIFF
        0x10, 0x00, 0x00, 0x00, // size
        0x57, 0x45, 0x42, 0x50, // WEBP
      ]),
      Buffer.alloc(32, 0),
    ]);

    // SVG with a small XML preamble
    const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>', 'utf-8');

    function makeMultipart(field: string, bytes: Buffer, mime: string, filename: string): { body: BodyInit; headers: HeadersInit } {
      const formData = new FormData();
      // Buffer's polymorphic ArrayBufferLike confuses the Blob constructor type;
      // copy into a fresh Uint8Array (whose buffer is a plain ArrayBuffer).
      const view = new Uint8Array(bytes.byteLength);
      view.set(bytes);
      const blob = new Blob([view], { type: mime });
      formData.append(field, blob, filename);
      return {
        body: formData,
        // Browser/undici set Content-Type with boundary automatically when we
        // pass a FormData to Request, so do NOT supply Content-Type manually.
        headers: {}
      };
    }

    describe('POST /users/me/avatar', () => {
      it('accepts a PNG upload and writes /api/v1/users/<id>/avatar to users.avatar_url', async () => {

        const { body, headers } = makeMultipart('file', PNG_BYTES, 'image/png', 'a.png');
        const res = await app.request('/users/me/avatar', { method: 'POST', body, headers });

        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.avatarUrl).toBe(`/api/v1/users/${ME_ID}/avatar?v=test-version`);
        expect(data.mime).toBe('image/png');
        expect(data.size).toBe(PNG_BYTES.length);
      });

      it('accepts a JPEG upload', async () => {
        const { body, headers } = makeMultipart('file', JPEG_BYTES, 'image/jpeg', 'a.jpg');
        const res = await app.request('/users/me/avatar', { method: 'POST', body, headers });
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.mime).toBe('image/jpeg');
      });

      it('accepts a WebP upload', async () => {
        const { body, headers } = makeMultipart('file', WEBP_BYTES, 'image/webp', 'a.webp');
        const res = await app.request('/users/me/avatar', { method: 'POST', body, headers });
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.mime).toBe('image/webp');
      });

      it('rejects SVG (not in MIME allowlist and fails magic-byte sniff)', async () => {
        const { body, headers } = makeMultipart('file', SVG_BYTES, 'image/svg+xml', 'a.svg');
        const res = await app.request('/users/me/avatar', { method: 'POST', body, headers });
        expect(res.status).toBe(415);
      });

      it('rejects a file claiming image/png but containing JPEG bytes', async () => {
        const { body, headers } = makeMultipart('file', JPEG_BYTES, 'image/png', 'fake.png');
        const res = await app.request('/users/me/avatar', { method: 'POST', body, headers });
        // image/png claimed but JPEG magic → 400 content-type mismatch
        expect(res.status).toBe(400);
      });

      it('rejects empty file', async () => {
        const { body, headers } = makeMultipart('file', Buffer.alloc(0), 'image/png', 'a.png');
        const res = await app.request('/users/me/avatar', { method: 'POST', body, headers });
        expect(res.status).toBe(400);
      });

      it('rejects multipart without a file field', async () => {
        const fd = new FormData();
        fd.append('notfile', new Blob([PNG_BYTES], { type: 'image/png' }), 'a.png');
        const res = await app.request('/users/me/avatar', { method: 'POST', body: fd });
        expect(res.status).toBe(400);
      });
    });

    describe('DELETE /users/me/avatar', () => {
      it('clears avatar_url and returns avatarUrl: null', async () => {
        const res = await app.request('/users/me/avatar', { method: 'DELETE' });
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.avatarUrl).toBeNull();
      });
    });

    describe('POST then GET roundtrip', () => {
      it('uploads a PNG and serves it back from GET /users/:id/avatar with image/png + cache headers', async () => {

        const { body, headers } = makeMultipart('file', PNG_BYTES, 'image/png', 'a.png');
        const postRes = await app.request('/users/me/avatar', { method: 'POST', body, headers });
        expect(postRes.status).toBe(200);

        const getRes = await app.request(`/users/${ME_ID}/avatar`, { method: 'GET' });
        expect(getRes.status).toBe(200);
        expect(getRes.headers.get('content-type')).toBe('image/png');
        expect(getRes.headers.get('cache-control')).toBe('private, max-age=300');
        expect(getRes.headers.get('etag')).toMatch(/^W\//);
        const body2 = Buffer.from(await getRes.arrayBuffer());
        expect(body2.equals(PNG_BYTES)).toBe(true);
      });

      it('answers a conditional GET with 304 when If-None-Match matches, and 200 when it does not', async () => {
        const { body, headers } = makeMultipart('file', PNG_BYTES, 'image/png', 'a.png');
        await app.request('/users/me/avatar', { method: 'POST', body, headers });

        const first = await app.request(`/users/${ME_ID}/avatar`, { method: 'GET' });
        const etag = first.headers.get('etag')!;

        const hit = await app.request(`/users/${ME_ID}/avatar`, {
          method: 'GET',
          headers: { 'If-None-Match': etag },
        });
        expect(hit.status).toBe(304);
        expect(hit.headers.get('etag')).toBe(etag);
        expect((await hit.arrayBuffer()).byteLength).toBe(0);

        const miss = await app.request(`/users/${ME_ID}/avatar`, {
          method: 'GET',
          headers: { 'If-None-Match': 'W/"somethingelse"' },
        });
        expect(miss.status).toBe(200);
      });
    });

    describe('avatar storage failure paths', () => {
      it('POST returns 500 when the write matches no row (deleted/RLS-invisible user)', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(writeAvatar).mockResolvedValueOnce(null);

        const { body, headers } = makeMultipart('file', PNG_BYTES, 'image/png', 'a.png');
        const res = await app.request('/users/me/avatar', { method: 'POST', body, headers });
        expect(res.status).toBe(500);
      });

      it('DELETE returns 500 when the clear matches no row', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(deleteAvatar).mockResolvedValueOnce(false);

        const res = await app.request('/users/me/avatar', { method: 'DELETE' });
        expect(res.status).toBe(500);
      });

      it('GET returns 500 (not 404) when the read fails after a successful stat', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { body, headers } = makeMultipart('file', PNG_BYTES, 'image/png', 'a.png');
        await app.request('/users/me/avatar', { method: 'POST', body, headers });

        // statAvatar succeeds (avatar exists); the subsequent read races a
        // delete (or hits corrupted mime) and returns null.
        vi.mocked(readAvatarBuffer).mockResolvedValueOnce(null);

        const res = await app.request(`/users/${ME_ID}/avatar`, { method: 'GET' });
        expect(res.status).toBe(500);
      });
    });

    describe('GET /users/:id/avatar — cross-tenant authorization', () => {
      const OTHER_ID = 'other-456';

      function authAs(userId: string, partnerId: string) {
        vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
          c.set('auth', {
            scope: 'partner',
            partnerId,
            orgId: null,
            user: { id: userId, email: `${userId}@example.com` },
          });
          return next();
        });
      }

      // getScopedUser (partner scope) resolves :id via
      // select().from().innerJoin().innerJoin().where().limit(). Force the
      // resolved row so we control "in scope" vs "not in scope".
      function mockScopedUser(rows: unknown[]) {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue(rows),
                }),
              }),
            }),
          }),
        } as any);
      }

      async function uploadAvatarFor(userId: string, partnerId: string) {
        authAs(userId, partnerId);
        const { body, headers } = makeMultipart('file', PNG_BYTES, 'image/png', 'a.png');
        const res = await app.request('/users/me/avatar', { method: 'POST', body, headers });
        expect(res.status).toBe(200);
      }

      it('blocks a cross-tenant read — another user not in the caller\'s scope returns 404 even though the avatar exists', async () => {
        // An avatar is stored for other-456 (in the in-memory backing store).
        await uploadAvatarFor(OTHER_ID, 'partner-999');

        // Caller is in a DIFFERENT partner; getScopedUser resolves to nothing.
        authAs(ME_ID, 'partner-123');
        mockScopedUser([]);

        const res = await app.request(`/users/${OTHER_ID}/avatar`, { method: 'GET' });
        // Same 404 as "no avatar" — never reveals that other-456 exists.
        expect(res.status).toBe(404);
      });

      it('serves another user\'s avatar when getScopedUser resolves them within the caller\'s scope', async () => {
        await uploadAvatarFor(OTHER_ID, 'partner-123');

        authAs(ME_ID, 'partner-123');
        mockScopedUser([
          { id: OTHER_ID, email: 'other-456@example.com', name: 'Other', status: 'active', roleId: 'r1', roleName: 'Admin', orgAccess: 'all', orgIds: null },
        ]);

        const res = await app.request(`/users/${OTHER_ID}/avatar`, { method: 'GET' });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('image/png');
        const bytes = Buffer.from(await res.arrayBuffer());
        expect(bytes.equals(PNG_BYTES)).toBe(true);
      });

      it('serves the caller\'s OWN avatar without a scope lookup (top bar must work without USERS_READ)', async () => {
        await uploadAvatarFor(ME_ID, 'partner-123');

        authAs(ME_ID, 'partner-123');
        // Force getScopedUser to resolve to nothing — it must NOT be consulted
        // for a self read, so the avatar still serves.
        mockScopedUser([]);

        const res = await app.request(`/users/${ME_ID}/avatar`, { method: 'GET' });
        expect(res.status).toBe(200);
        const bytes = Buffer.from(await res.arrayBuffer());
        expect(bytes.equals(PNG_BYTES)).toBe(true);
      });
    });
  });

  // Regression: partner-wide user management must be gated on the caller's
  // partnerUsers.orgAccess === 'all'. Inferring it from accessibleOrgIds (which
  // is filtered to active/trial orgs, and narrowed by RLS when the org list is
  // read under the request context) both false-denies legit full-access admins
  // (any suspended/soft-deleted or zero orgs) and vacuously passes a
  // 'selected'/'none' admin. orgAccess is the authoritative, status-independent
  // signal.
  describe('full partner access gate (orgAccess===all)', () => {
    // The FIRST db.select() is the gate membership lookup (.from().where().limit());
    // later selects belong to the GET /users handler — back them with [].
    function seedMembership(orgAccess: 'all' | 'selected' | 'none' | null) {
      const gateLimit = vi.fn(() => Promise.resolve(orgAccess === null ? [] : [{ orgAccess }]));
      const gateWhere = vi.fn(() => ({ limit: gateLimit }));
      const handlerWhere = vi.fn(() => Promise.resolve([]));
      let firstCall = true;
      vi.mocked(db.select).mockReset().mockImplementation(() => {
        const isGate = firstCall;
        firstCall = false;
        return {
          from: vi.fn(() => ({
            where: isGate ? gateWhere : handlerWhere,
            innerJoin: vi.fn(() => ({
              innerJoin: vi.fn(() => ({ where: handlerWhere })),
              where: handlerWhere,
            })),
          })),
        } as any;
      });
    }

    function authAsPartner() {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'partner',
          partnerId: 'partner-123',
          orgId: null,
          accessibleOrgIds: [],
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });
    }

    it("denies a 'selected' partner-admin (403)", async () => {
      seedMembership('selected');
      authAsPartner();

      const res = await app.request('/users', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });

    it("denies a 'none' partner-admin (403)", async () => {
      seedMembership('none');
      authAsPartner();

      const res = await app.request('/users', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });

    it('denies when no partner membership row resolves (403)', async () => {
      seedMembership(null);
      authAsPartner();

      const res = await app.request('/users', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });

    it("allows an 'all' partner-admin regardless of suspended/zero active orgs (200)", async () => {
      // orgAccess==='all' is authoritative — no false denial when the partner
      // has suspended/soft-deleted orgs (or none yet), the bug the set-compare
      // approach introduced.
      seedMembership('all');
      authAsPartner();

      const res = await app.request('/users', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
    });

    // W07 (#3901): the ticket push preference routes are self-service — the
    // subject is always auth.user.id and the body schema is .strict(), so a
    // smuggled userId is a 400, never an escalation. They must therefore be
    // exempt from the partner-wide MANAGEMENT gate, exactly as /me is. The
    // technician this feature targets is a 'selected'-access partner user; if
    // the gate applies, the whole wave is unreachable for them.
    it('exempts GET /me/ticket-push-preferences for a non-all partner admin', async () => {
      seedMembership('selected');
      authAsPartner();
      // Only select is the preference lookup (no row) — the gate must NOT run
      // its partnerUsers membership query on a self-service path.
      vi.mocked(db.select).mockReset().mockReturnValue({
        from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })) })),
      } as any);

      const res = await app.request('/users/me/ticket-push-preferences', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ settings: { assignedEnabled: true, repliesEnabled: true, slaScope: 'owned' } });
    });

    it('exempts PATCH /me/ticket-push-preferences for a non-all partner admin', async () => {
      seedMembership('none');
      authAsPartner();
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(() => ({
            returning: vi.fn(() => Promise.resolve([{ assignedEnabled: true, repliesEnabled: true, slaScope: 'any' }])),
          })),
        })),
      } as never);

      const res = await app.request('/users/me/ticket-push-preferences', {
        method: 'PATCH',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ slaScope: 'any' }),
      });

      expect(res.status).toBe(200);
    });

    // Control: the gate itself must still bite on partner-wide MANAGEMENT.
    // Without this, widening the regex to something too broad passes silently.
    it("still denies a 'selected' partner-admin on partner-wide user management", async () => {
      seedMembership('selected');
      authAsPartner();
      const res = await app.request('/users', { method: 'GET', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(403);
    });

    it('exempts self-service GET /me from the management gate for non-all admins', async () => {
      // A 'selected'/'none' partner admin (accessibleOrgIds IS an array, so the
      // shape early-return does NOT fire) must still reach their own profile —
      // the gate governs partner-wide MANAGEMENT only. Without the self-service
      // exemption this route would 403 (regression the cross-org fix introduced).
      authAsPartner();
      const userRow = {
        id: 'user-123', email: 'test@example.com', name: 'Test', avatarUrl: null,
        status: 'active', mfaEnabled: false, isPlatformAdmin: false,
        createdAt: new Date(), lastLoginAt: null, setupCompletedAt: new Date(),
        passwordChangedAt: null, preferences: {},
      };
      // Gate must NOT issue a partnerUsers membership query for a self-service
      // path; the only select is the /me user lookup.
      vi.mocked(db.select).mockReset().mockReturnValue({
        from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([userRow])) })) })),
      } as any);

      const res = await app.request('/users/me', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
    });
  });
});


// ---------------------------------------------------------------------------
// W07 (#3901): /me/ticket-push-preferences
// ---------------------------------------------------------------------------

/**
 * Earlier describes in this file leave `authMiddleware` mocked as a partner
 * user WITH accessibleOrgIds (the gate suite). Reset it to the file's default
 * so these route tests are order-independent; the gate-exemption behaviour is
 * asserted separately inside `full partner access gate (orgAccess===all)`.
 */
function authAsDefaultPartner(): void {
  vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
    c.set('auth', {
      scope: 'partner',
      partnerId: 'partner-123',
      orgId: null,
      user: { id: 'user-123', email: 'test@example.com' }
    });
    return next();
  });
}

describe('GET /me/ticket-push-preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authAsDefaultPartner();
    vi.mocked(db.select).mockReset().mockReturnValue({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })) })),
    } as never);
  });

  it('returns defaults when no row exists and does not insert', async () => {
    const app = new Hono().route('/users', userRoutes);
    const res = await app.request('/users/me/ticket-push-preferences');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ settings: { assignedEnabled: true, repliesEnabled: true, slaScope: 'owned' } });
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('returns the stored row', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ assignedEnabled: false, repliesEnabled: false, slaScope: 'any' }]) }) }),
    } as never);
    const app = new Hono().route('/users', userRoutes);
    const res = await app.request('/users/me/ticket-push-preferences');
    expect(await res.json()).toEqual({ settings: { assignedEnabled: false, repliesEnabled: false, slaScope: 'any' } });
  });
});

describe('PATCH /me/ticket-push-preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authAsDefaultPartner();
  });

  const patch = (body: unknown) =>
    new Hono().route('/users', userRoutes).request('/users/me/ticket-push-preferences', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

  it('400 on empty body', async () => { expect((await patch({})).status).toBe(400); });
  it('400 on unknown key (strict) — userId can never come from the body', async () => {
    expect((await patch({ userId: 'someone-else', slaScope: 'off' })).status).toBe(400);
  });
  it('400 on invalid scope', async () => { expect((await patch({ slaScope: 'all' })).status).toBe(400); });

  it('disables replies alone on insert and conflict', async () => {
    const returning = vi.fn().mockResolvedValue([{ assignedEnabled: true, repliesEnabled: false, slaScope: 'owned' }]);
    const onConflictDoUpdate = vi.fn().mockReturnValue({ returning });
    const values = vi.fn().mockReturnValue({ onConflictDoUpdate });
    vi.mocked(db.insert).mockReturnValueOnce({ values } as never);
    const res = await patch({ repliesEnabled: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ settings: { assignedEnabled: true, repliesEnabled: false, slaScope: 'owned' } });
    const set = { repliesEnabled: false, updatedAt: expect.any(Date) };
    expect(values).toHaveBeenCalledWith({ userId: 'user-123', ...set });
    expect(onConflictDoUpdate).toHaveBeenCalledWith(expect.objectContaining({ set }));
    expect(returning).toHaveBeenCalledWith(expect.objectContaining({ repliesEnabled: expect.anything() }));
  });

  it('upserts only the provided fields for auth.user.id and audits', async () => {
    const valuesMock = vi.fn((_v: Record<string, unknown>) => ({
      onConflictDoUpdate: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ assignedEnabled: true, repliesEnabled: true, slaScope: 'any' }])) })),
    }));
    vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as never);
    const res = await patch({ slaScope: 'any' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ settings: { assignedEnabled: true, repliesEnabled: true, slaScope: 'any' } });
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-123', slaScope: 'any' }));
    expect(valuesMock.mock.calls[0]![0]).not.toHaveProperty('assignedEnabled');
    expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'user.ticket_push_preferences.update', resourceId: 'user-123',
    }));
  });
});

// ---------------------------------------------------------------------------
// Per-user Pushover key for ticket assignments: /me/ticket-pushover
// ---------------------------------------------------------------------------

describe('/me/ticket-pushover', () => {
  const KEY = 'u'.repeat(30);
  beforeEach(() => {
    vi.clearAllMocks();
    authAsDefaultPartner();
  });
  const call = (method: string, body?: unknown) =>
    new Hono().route('/users', userRoutes).request('/users/me/ticket-pushover', {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('GET reports only whether a key is set, never the key', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ pushoverUserKeyEncrypted: 'enc:v3:sealed' }]) }) }),
    } as never);
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userKeySet: true });
  });

  it('PUT rejects a malformed key and a smuggled userId', async () => {
    expect((await call('PUT', { userKey: 'short' })).status).toBe(400);
    expect((await call('PUT', { userKey: KEY, userId: 'someone-else' })).status).toBe(400);
  });

  it('PUT seals the key for auth.user.id, never echoes it, and keeps it out of the audit', async () => {
    const valuesMock = vi.fn((_v: Record<string, unknown>) => ({ onConflictDoUpdate: vi.fn(() => Promise.resolve()) }));
    vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as never);
    const res = await call('PUT', { userKey: KEY });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toEqual({ userKeySet: true });
    const stored = valuesMock.mock.calls[0]![0] as { userId: string; pushoverUserKeyEncrypted: string };
    expect(stored.userId).toBe('user-123');
    expect(stored.pushoverUserKeyEncrypted).not.toBe(KEY);
    expect(JSON.stringify(writeRouteAuditMock.mock.calls)).not.toContain(KEY);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'user.ticket_pushover.set', resourceId: 'user-123' }));
  });

  it('DELETE clears the key for auth.user.id', async () => {
    const setMock = vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) }));
    vi.mocked(db.update).mockReturnValueOnce({ set: setMock } as never);
    const res = await call('DELETE');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userKeySet: false });
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ pushoverUserKeyEncrypted: null }));
  });
});

// ---------------------------------------------------------------------------
// Connection health W3 (#8847): /me/email-preferences (My Account digest toggle)
// ---------------------------------------------------------------------------

const emailOptoutMocks = vi.hoisted(() => ({
  isOptedOut: vi.fn(),
  setEmailOptOut: vi.fn(),
  clearEmailOptOut: vi.fn(),
}));
vi.mock('../services/emailOptouts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/emailOptouts')>()),
  isOptedOut: (...a: unknown[]) => emailOptoutMocks.isOptedOut(...a),
  setEmailOptOut: (...a: unknown[]) => emailOptoutMocks.setEmailOptOut(...a),
  clearEmailOptOut: (...a: unknown[]) => emailOptoutMocks.clearEmailOptOut(...a),
}));

describe('/me/email-preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authAsDefaultPartner();
    emailOptoutMocks.isOptedOut.mockResolvedValue(false);
    emailOptoutMocks.setEmailOptOut.mockResolvedValue({ userExists: true });
    emailOptoutMocks.clearEmailOptOut.mockResolvedValue(undefined);
  });

  const app = () => new Hono().route('/users', userRoutes);
  const patch = (body: unknown) => app().request('/users/me/email-preferences', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('GET reports subscribed by default, for auth.user.id', async () => {
    const res = await app().request('/users/me/email-preferences');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connectionHealthDigest: true });
    expect(emailOptoutMocks.isOptedOut).toHaveBeenCalledWith('user-123', 'connection_health_digest');
  });

  it('GET reports unsubscribed when an opt-out exists', async () => {
    emailOptoutMocks.isOptedOut.mockResolvedValue(true);
    const res = await app().request('/users/me/email-preferences');
    expect(await res.json()).toEqual({ connectionHealthDigest: false });
  });

  it('PATCH false records a settings opt-out and audits', async () => {
    const res = await patch({ connectionHealthDigest: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connectionHealthDigest: false });
    expect(emailOptoutMocks.setEmailOptOut).toHaveBeenCalledWith('user-123', 'connection_health_digest', 'settings');
    expect(emailOptoutMocks.clearEmailOptOut).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'user.email_preferences.update', resourceType: 'user', resourceId: 'user-123',
      details: { connectionHealthDigest: false },
    }));
  });

  it('PATCH false is a 500, not a false success, when nothing could be written', async () => {
    emailOptoutMocks.setEmailOptOut.mockResolvedValue({ userExists: false });
    const res = await patch({ connectionHealthDigest: false });
    expect(res.status).toBe(500);
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('PATCH true re-subscribes (clears the opt-out)', async () => {
    const res = await patch({ connectionHealthDigest: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connectionHealthDigest: true });
    expect(emailOptoutMocks.clearEmailOptOut).toHaveBeenCalledWith('user-123', 'connection_health_digest');
    expect(emailOptoutMocks.setEmailOptOut).not.toHaveBeenCalled();
  });

  it('400 on empty body, a non-boolean, or a smuggled userId (strict)', async () => {
    expect((await patch({})).status).toBe(400);
    expect((await patch({ connectionHealthDigest: 'no' })).status).toBe(400);
    expect((await patch({ connectionHealthDigest: false, userId: 'someone-else' })).status).toBe(400);
    expect(emailOptoutMocks.setEmailOptOut).not.toHaveBeenCalled();
  });

  it("is exempt from the partner-wide management gate for a 'selected' partner user", async () => {
    // The gate's first select is the membership lookup; if the route were not
    // exempt, a 'selected' membership would 403 here.
    const gateLimit = vi.fn(() => Promise.resolve([{ orgAccess: 'selected' }]));
    vi.mocked(db.select).mockReset().mockReturnValue({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: gateLimit })) })),
    } as never);
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner', partnerId: 'partner-123', orgId: null, accessibleOrgIds: [],
        user: { id: 'user-123', email: 'test@example.com' },
      });
      return next();
    });
    expect((await app().request('/users/me/email-preferences')).status).toBe(200);
    expect((await patch({ connectionHealthDigest: false })).status).toBe(200);
    expect(gateLimit).not.toHaveBeenCalled();
  });
});
