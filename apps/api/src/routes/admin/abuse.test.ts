import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// We test the platform-admin gate, Zod validation, audit-log shape, and
// not-found path. The full suspend transaction (multi-statement Drizzle calls
// against a chain of tables) is exercised by integration tests with a real
// Postgres; mocking every chain accurately here would be brittle.

const txMockState = vi.hoisted(() => ({
  partner: null as null | {
    id: string;
    status: string;
    paymentMethodAttachedAt: Date | null;
    emailVerifiedAt: Date | null;
    billingSubscriptionStatus?: string | null;
  },
  partnerDevices: [] as Array<{ id: string }>,
  partnerOrgs: [] as Array<{ id: string }>,
  partnerUserRows: [] as Array<{ id: string; isPlatformAdmin: boolean }>,
  disabledUsers: [] as Array<{ id: string }>,
  revokedKeys: [] as Array<{ id: string }>,
  reEnabledUsers: [] as Array<{ id: string }>,
  insertedCommands: 0,
  insertedCommandRows: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ table: string; values: Record<string, unknown> }>,
  deletes: [] as Array<{ table: string }>,
  // Ordered log of the row sets the suspend locks or writes, for the lock
  // order assertions.
  lockLog: [] as string[],
}));

function makeTx() {
  // The suspend route's call sequence (from abuse.ts):
  //   1. select(partner).from(partners).where(...).limit(1)        → partner row
  //   2. update(partners).set(...).where(...)                       → status flip
  //   3. select(devices.id).from(devices).innerJoin(orgs).where(...) → device list
  //   4. insert(deviceCommands).values([...])                       → uninstall queue
  //   5. update(deviceCommands).set(...).where(...)                 → cancel others
  //   6. select(users).from(users).where(partnerId)                 → user list
  //   7. delete(sessions).where(...)                                → session purge
  //   8. update(users).set({status:'disabled'}).where(...).returning → disable
  //   9. select(orgs).from(orgs).where(partnerId)                   → orgs
  //  10. update(apiKeys).set({status:'revoked'}).where(...).returning → revoke
  //
  // Unsuspend is much simpler:
  //   1. select(partner).from(partners).where(...).limit(1)
  //   2. update(partners).set(...).where(...)
  //   3. update(users).set({status:'active'}).where(...).returning
  //
  // We route by select-call-index so each test can seed state and inspect the
  // captured `updates` / `insertedCommandRows` / `deletes` after the request.
  return {
    select: vi.fn(() => {
      return {
        from: (table: { id?: string } | undefined) => ({
          where: () => {
            // Routed by the table selected from (the users list, the orgs
            // list, otherwise the partner row); the partner-by-id select also
            // has .limit().
            const thenable: any = Promise.resolve(
              table?.id === 'users.id'
                ? txMockState.partnerUserRows
                : table?.id === 'organizations.id'
                ? txMockState.partnerOrgs
                : txMockState.partner
                ? [txMockState.partner]
                : [],
            );
            thenable.limit = () =>
              Promise.resolve(txMockState.partner ? [txMockState.partner] : []);
            return thenable;
          },
          innerJoin: () => ({
            where: () => Promise.resolve(txMockState.partnerDevices),
          }),
        }),
      };
    }),
    update: vi.fn((tableRef: any) => ({
      set: (values: any) => ({
        where: () => {
          txMockState.updates.push({
            table: tableRef === 'partners.id' || tableRef?._t === 'partners' ? 'partners' : 'unknown',
            values,
          });
          // returning() is called on user disable + api key revoke, and on
          // Task 9's advanceUserEpochs (SET shape carries `authEpoch`).
          const ret: any = Promise.resolve(undefined);
          ret.returning = () => {
            // Heuristic: route by which set() shape we're seeing.
            if (values?.status === 'disabled') {
              return Promise.resolve(txMockState.disabledUsers);
            }
            if (values?.status === 'revoked') {
              txMockState.lockLog.push('api keys');
              return Promise.resolve(txMockState.revokedKeys);
            }
            if (values?.status === 'active') {
              return Promise.resolve(txMockState.reEnabledUsers);
            }
            if (values && 'authEpoch' in values) {
              return Promise.resolve([{ authEpoch: 1, mfaEpoch: 0, emailEpoch: 0, passwordResetEpoch: 0 }]);
            }
            return Promise.resolve([]);
          };
          return ret;
        },
      }),
    })),
    insert: vi.fn(() => ({
      values: (rows: unknown) => {
        if (Array.isArray(rows)) {
          txMockState.lockLog.push('device commands');
          txMockState.insertedCommands += rows.length;
          txMockState.insertedCommandRows.push(...(rows as Array<Record<string, unknown>>));
        }
        return Promise.resolve();
      },
    })),
    delete: vi.fn(() => ({
      where: () => {
        txMockState.deletes.push({ table: 'sessions' });
        return Promise.resolve();
      },
    })),
    execute: vi.fn(() => Promise.resolve([])),
  };
}

vi.mock('../../db', () => ({
  db: {
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      return fn(makeTx());
    }),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
}));

// #9719: the bulk cancel must go through cancelDeviceCommands so the per-type
// cancellation hooks run for every command it flips.
const { cancelDeviceCommandsMock } = vi.hoisted(() => ({
  cancelDeviceCommandsMock: vi.fn(async (_params: Record<string, unknown>) => [] as unknown[]),
}));
vi.mock('../../services/commandCancelPropagation', () => ({
  cancelDeviceCommands: cancelDeviceCommandsMock,
}));

// The abuse suspension expires every org's installer tokens and enrollment
// keys through the same shared function as the org lifecycle suspension.
const { expireCredentialsMock } = vi.hoisted(() => ({
  expireCredentialsMock: vi.fn(async (_orgIds: readonly string[], _executor?: unknown) => ({
    enrollmentKeysExpired: 4,
    installerTokensExpired: 2,
  })),
}));
const lockCredentialsMock = vi.hoisted(() => vi.fn(async () => { txMockState.lockLog.push('enrollment key lock'); }));
vi.mock('../../services/enrollmentCredentialExpiry', () => ({
  expireEnrollmentCredentialsForOrgIds: expireCredentialsMock,
  lockEnrollmentCredentialsForOrgIds: lockCredentialsMock,
}));

vi.mock('../../db/schema', async (importOriginal) => ({
  // Spread the real schema so transitive imports (e.g. patchPolicies pulled in
  // via remoteSessionTeardown) resolve; override the tables this suite asserts
  // on with opaque tokens below.
  ...(await importOriginal<typeof import('../../db/schema')>()),
  partners: {
    id: 'partners.id',
    status: 'partners.status',
    paymentMethodAttachedAt: 'partners.pma',
    emailVerifiedAt: 'partners.emailVerifiedAt',
  },
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId' },
  devices: { id: 'devices.id', orgId: 'devices.orgId' },
  deviceCommands: {
    id: 'device_commands.id',
    deviceId: 'device_commands.deviceId',
    type: 'device_commands.type',
    status: 'device_commands.status',
  },
  users: {
    id: 'users.id',
    partnerId: 'users.partnerId',
    isPlatformAdmin: 'users.isPlatformAdmin',
    status: 'users.status',
  },
  sessions: { userId: 'sessions.userId' },
  apiKeys: { orgId: 'apiKeys.orgId', status: 'apiKeys.status' },
}));

vi.mock('../../services/auditService', () => ({
  createAuditLog: vi.fn(async () => undefined),
  createAuditLogAsync: vi.fn(),
}));

vi.mock('../../services/tokenRevocation', () => ({
  revokeAllUserTokens: vi.fn(async () => undefined),
}));

// Task 9: advanceUserEpochs/revokeAllRefreshFamilies stay REAL (they run
// against the `tx` stub above and are exercised via the epoch/family-revoke
// coverage below); runPostCommitCleanup is mocked so tests control the
// post-commit outcome (redisOk/permissionCacheOk/oauthOk) per user without
// exercising the real Redis/permission-cache/OAuth side effects it wraps.
vi.mock('../../services/authLifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/authLifecycle')>();
  return {
    ...actual,
    runPostCommitCleanup: vi.fn(async () => ({
      redisOk: true,
      permissionCacheOk: true,
      oauthOk: true,
      oauthResult: { grantsRevoked: 0, refreshTokensRevoked: 0, jtisRevoked: 0 },
    })),
  };
});

vi.mock('../../services/remoteSessionTeardown', () => ({
  terminateUserRemoteSessions: vi.fn(async () => 0),
  TEARDOWN_FAILED: -1,
}));

vi.mock('../../oauth/grantRevocation', () => ({
  revokeAllPartnerOauthArtifacts: vi.fn(async () => ({
    grantsRevoked: 0,
    refreshTokensRevoked: 0,
    jtisRevoked: 0,
  })),
}));

// Billing subscription cancel on suspend. vi.hoisted so the stable mock fn is
// referenceable inside the (hoisted) factory and assertable across calls.
const billingCancelMock = vi.hoisted(() => vi.fn());
const billingCloseCheckoutsMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/breezeBillingClient', () => ({
  getBreezeBillingClient: () => ({ cancelSubscription: billingCancelMock, closeOpenCheckouts: billingCloseCheckoutsMock }),
}));

// /unsuspend now restores the agent fleet that an orgs.ts-initiated suspend
// token-suspended. Mock it so the route test doesn't run the real DB-touching
// implementation (covered in tenantLifecycle.test.ts).
vi.mock('../../services/tenantLifecycle', () => ({
  restorePartnerTenantAccess: vi.fn(async () => ({ agentTokensRestored: 0 })),
  closeAgentConnectionsForInactivePartner: vi.fn(async () => undefined),
  revokePartnerTenantAccess: vi.fn(),
  disconnectLiveAgentSocketsForOrgIds: vi.fn(async () => undefined),
}));
vi.mock('../../services/tenantStatus', () => ({
  invalidateAgentTenantCache: vi.fn(async () => undefined),
}));
vi.mock('../../services/agentCommandRelayEvict', () => ({
  evictAgentSockets: vi.fn(async () => new Map()),
}));

vi.mock('../../services/clientIp', () => ({
  getTrustedClientIpOrUndefined: vi.fn(() => '127.0.0.1'),
}));

// Stub authMiddleware to short-circuit; the test injects its own auth context.
// `requireMfa` is used by both `/partners/:id/suspend-for-abuse` and
// `/partners/:id/unsuspend` (and by tenantErasureRoutes, mounted on
// adminRoutes). Mirror the REAL requireMfa() behavior so the MFA step-up
// gate is actually exercised: 401 when no auth, 403 when the token's
// `mfa` claim is unsatisfied, pass-through otherwise. (requireMfa() is a
// no-op when ENABLE_2FA is off, but our injected `auth.token.mfa` drives
// this mock regardless, so the gate is tested deterministically.)
vi.mock('../../middleware/auth', () => ({
  // Wave 4 added desktop-finalization routes to admin/index.ts, which pulls
  // routes/monitors.ts into this suite's import graph; it calls requireScope at
  // module scope, so the mock must provide it or the file fails to load.
  requireScope: vi.fn(() => async (_c: any, next: () => Promise<void>) => next()),
  authMiddleware: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
  requireMfa: vi.fn(() => async (c: any, next: () => Promise<void>) => {
    const auth = c.get('auth');
    if (!auth) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    if (auth.token?.mfa === false) {
      return c.json({ error: 'MFA required' }, 403);
    }
    await next();
  }),
  hasSatisfiedMfa: vi.fn(() => true),
  requirePermission: vi.fn(() => async (_c: any, next: () => Promise<void>) => next()),
}));

import { Hono } from 'hono';
import { adminRoutes } from './index';
import { createAuditLog } from '../../services/auditService';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { revokeAllUserTokens } from '../../services/tokenRevocation';
import { revokeAllPartnerOauthArtifacts } from '../../oauth/grantRevocation';
import { runPostCommitCleanup } from '../../services/authLifecycle';
import { terminateUserRemoteSessions } from '../../services/remoteSessionTeardown';
import {
  closeAgentConnectionsForInactivePartner,
  disconnectLiveAgentSocketsForOrgIds,
  restorePartnerTenantAccess,
  revokePartnerTenantAccess,
} from '../../services/tenantLifecycle';
import { invalidateAgentTenantCache } from '../../services/tenantStatus';
import { evictAgentSockets } from '../../services/agentCommandRelayEvict';

type FakeAuth = {
  user: { id: string; email: string; name: string; isPlatformAdmin: boolean };
  token: { mfa: boolean };
};

function buildApp(authToInject: FakeAuth | null) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (authToInject) {
      c.set('auth', authToInject as never);
    }
    await next();
  });
  app.route('/admin', adminRoutes);
  return app;
}

const platformAdminAuth: FakeAuth = {
  user: { id: 'admin-1', email: 'admin@breeze.test', name: 'PA', isPlatformAdmin: true },
  token: { mfa: true },
};

const platformAdminAuthNoMfa: FakeAuth = {
  user: { id: 'admin-1', email: 'admin@breeze.test', name: 'PA', isPlatformAdmin: true },
  token: { mfa: false },
};

const partnerAdminAuth: FakeAuth = {
  user: { id: 'pa-1', email: 'partner@x.com', name: 'PartnerAdmin', isPlatformAdmin: false },
  token: { mfa: true },
};

function resetState() {
  Object.assign(txMockState, {
    lockLog: [],
    partner: {
      id: 'partner-1',
      status: 'active',
      paymentMethodAttachedAt: new Date(),
      emailVerifiedAt: new Date(),
    },
    partnerDevices: [{ id: 'd-1' }, { id: 'd-2' }, { id: 'd-3' }],
    partnerOrgs: [{ id: 'org-1' }, { id: 'org-2' }],
    partnerUserRows: [
      { id: 'u-1', isPlatformAdmin: false },
      { id: 'u-2', isPlatformAdmin: false },
    ],
    disabledUsers: [{ id: 'u-1' }, { id: 'u-2' }],
    revokedKeys: [{ id: 'k-1' }, { id: 'k-2' }, { id: 'k-3' }],
    reEnabledUsers: [{ id: 'u-1' }],
    insertedCommands: 0,
    insertedCommandRows: [],
    updates: [],
    deletes: [],
  });
}

describe('admin/abuse — auth gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
    process.env.NODE_ENV = 'test';
  });

  it('rejects callers without a platform admin flag (403) on suspend', async () => {
    const app = buildApp(partnerAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'long enough reason here' }),
    });
    expect(res.status).toBe(403);
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(revokeAllUserTokens).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated callers (403)', async () => {
    const app = buildApp(null);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'long enough reason here' }),
    });
    expect(res.status).toBe(403);
  });

  it('400s when reason is too short', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'short' }),
    });
    expect(res.status).toBe(400);
  });

  it('400s when confirmEmail is missing (anti-typo gate)', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'cross-region account farming detected' }),
    });
    expect(res.status).toBe(400);
    expect(revokeAllUserTokens).not.toHaveBeenCalled();
  });

  it('400s when confirmEmail does not match the caller account', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        confirmEmail: 'someone-else@breeze.test',
        reason: 'cross-region account farming detected',
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('confirmEmail');
    expect(revokeAllUserTokens).not.toHaveBeenCalled();
  });

  it('platform admin gate is enforced on /unsuspend as well', async () => {
    const app = buildApp(partnerAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'restoring legit customer' }),
    });
    expect(res.status).toBe(403);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  // MFA step-up: re-enabling an abuse-suspended partner is privilege-restoring
  // (flips status back to active/pending + re-enables all its disabled users), so it
  // MUST require the same MFA step-up as suspend-for-abuse. requireMfa() is a
  // no-op when ENABLE_2FA is off, so this gate is free until 2FA is enabled.
  it('rejects /unsuspend when MFA is not satisfied (403)', async () => {
    const app = buildApp(platformAdminAuthNoMfa);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'restoring legit customer mid-incident' }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('MFA required');
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('allows /unsuspend when MFA IS satisfied (proceeds past the gate)', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'restoring legit customer after review' }),
    });
    expect(res.status).toBe(200);
    expect(createAuditLog).toHaveBeenCalledTimes(1);
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.action).toBe('partner.unsuspended');
  });

  // Parallel assertion for suspend-for-abuse — proves the MFA harness is wired
  // correctly and that the EXISTING requireMfa() on suspend is exercised.
  it('rejects /suspend-for-abuse when MFA is not satisfied (403)', async () => {
    const app = buildApp(platformAdminAuthNoMfa);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'mfa step-up gate on suspend' }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('MFA required');
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it('returns 404 for missing partner on suspend', async () => {
    txMockState.partner = null;
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/missing/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'this is a long enough reason' }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('partner not found');
    expect(revokeAllUserTokens).not.toHaveBeenCalled();
  });

  it('returns 404 for missing partner on unsuspend', async () => {
    txMockState.partner = null;
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/missing/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'this is a long enough reason' }),
    });
    expect(res.status).toBe(404);
  });
});

describe('admin/abuse — suspend mutation behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
    process.env.NODE_ENV = 'test';
  });

  it('suspend-for-abuse makes no agent connection-close or tenant cache call', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'cross-region account farming detected' }),
    });

    expect(res.status).toBe(200);
    expect(closeAgentConnectionsForInactivePartner).not.toHaveBeenCalled();
    expect(revokePartnerTenantAccess).not.toHaveBeenCalled();
    expect(disconnectLiveAgentSocketsForOrgIds).not.toHaveBeenCalled();
    expect(invalidateAgentTenantCache).not.toHaveBeenCalled();
    expect(evictAgentSockets).not.toHaveBeenCalled();
  });

  it('queues self_uninstall for every device, revokes JWTs for users, audits success', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'cross-region account farming detected' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      partnerId: string;
      status: string;
      deviceCount: number;
      userCount: number;
      apiKeyCount: number;
      queuedUninstalls: number;
    };
    expect(body).toMatchObject({
      partnerId: 'partner-1',
      status: 'suspended',
      deviceCount: 3,
      userCount: 2,
      apiKeyCount: 3,
      queuedUninstalls: 3,
    });

    // self_uninstall queued one row per device.
    expect(txMockState.insertedCommands).toBe(3);
    expect(txMockState.insertedCommandRows).toHaveLength(3);
    txMockState.insertedCommandRows.forEach((row) => {
      expect(row.type).toBe('self_uninstall');
      expect(row.status).toBe('pending');
      expect(row.targetRole).toBe('agent');
      expect(row.payload).toEqual({ removeConfig: true });
    });

    // #9719: other pending/sent commands are cancelled through the shared
    // helper (UPDATE + per-type hooks), inside the suspend transaction.
    // The second one runs after the commit, without the transaction, on the same commands.
    expect(cancelDeviceCommandsMock).toHaveBeenCalledTimes(2);
    const [inTransaction, afterCommit] = cancelDeviceCommandsMock.mock.calls.map(([params]) => params);
    expect(afterCommit).not.toHaveProperty('executor');
    expect(afterCommit).toEqual({ isolateFailures: true, result: { reason: 'partner_suspended_for_abuse' }, where: inTransaction!.where });
    expect(cancelDeviceCommandsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        result: { reason: 'partner_suspended_for_abuse' },
        executor: expect.anything(),
        // A failing hook must never roll back the suspension itself.
        isolateFailures: true,
      }),
    );

    // Sessions deleted (caller is not a member of partner here, so all users targeted).
    expect(txMockState.deletes).toContainEqual({ table: 'sessions' });

    // Captured updates include partner→suspended, users→disabled, apiKeys→revoked.
    const setStatusValues = txMockState.updates.map((u) => u.values?.status);
    expect(setStatusValues).toEqual(expect.arrayContaining(['suspended', 'disabled', 'revoked']));

    // Post-commit cleanup (Redis token cutoff, permission-cache clear,
    // OAuth-artifact revocation) called for each affected user.
    expect(runPostCommitCleanup).toHaveBeenCalledTimes(2);
    expect(runPostCommitCleanup).toHaveBeenCalledWith('u-1');
    expect(runPostCommitCleanup).toHaveBeenCalledWith('u-2');

    // Task 9: auth epoch advanced + refresh-token families revoked for each
    // disabled user, inside the SAME suspend transaction.
    const epochUpdates = txMockState.updates.filter((u) => u.values && 'authEpoch' in u.values);
    const familyUpdates = txMockState.updates.filter((u) => u.values && 'revokedReason' in u.values);
    expect(epochUpdates).toHaveLength(2);
    expect(familyUpdates).toHaveLength(2);
    // Each disabled user's pending email-address change is cancelled too.
    const pendingEmailCancels = txMockState.updates.filter(
      (u) => u.values && u.values.pendingEmail === null && u.values.pendingEmailRequestedAt === null,
    );
    expect(pendingEmailCancels).toHaveLength(2);

    // Audit log written with the right action + details.
    expect(createAuditLog).toHaveBeenCalledTimes(1);
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.action).toBe('partner.suspended_for_abuse');
    expect(auditCall.resourceId).toBe('partner-1');
    expect(auditCall.result).toBe('success');
    expect(auditCall.details).toMatchObject({
      reason: 'cross-region account farming detected',
      deviceCount: 3,
      userCount: 2,
      apiKeyCount: 3,
    });
  });

  it('stands when the second cancel fails, and says so in the response and the audit', async () => {
    cancelDeviceCommandsMock.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('cancel failed'));
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'cross-region account farming detected' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'suspended', commandCancelFailed: true });
    expect(runPostCommitCleanup).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createAuditLog).mock.calls[0]![0]!.details).toMatchObject({ commandCancelError: 'cancel failed' });
  });

  it('expires the installer tokens and enrollment keys of every org under the partner, inside the suspend transaction', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'cross-region account farming detected' }),
    });
    expect(res.status).toBe(200);

    expect(expireCredentialsMock).toHaveBeenCalledTimes(1);
    const [orgIds, executor] = expireCredentialsMock.mock.calls[0]!;
    expect(orgIds).toEqual(txMockState.partnerOrgs.map((o) => o.id));
    // The transaction handle, so a rollback undoes the expiry with the rest.
    expect(executor).toEqual(expect.objectContaining({ execute: expect.any(Function) }));

    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ enrollmentKeyCount: 4, installerTokenCount: 2 });
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.details).toMatchObject({ enrollmentKeyCount: 4, installerTokenCount: 2 });
  });

  it('locks the enrollment keys before it queues device commands, and revokes API keys last', async () => {
    // The org merge locks the loser's enrollment keys, then its devices, then
    // tokens and keys, then API keys; queueing a command locks its device.
    expireCredentialsMock.mockImplementationOnce(async () => {
      txMockState.lockLog.push('tokens and keys');
      return { enrollmentKeysExpired: 4, installerTokensExpired: 2 };
    });
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'cross-region account farming detected' }),
    });
    expect(res.status).toBe(200);
    expect(txMockState.lockLog).toEqual(['enrollment key lock', 'device commands', 'tokens and keys', 'api keys']);
    const [orgIds, executor] = lockCredentialsMock.mock.calls[0] as unknown as [string[], unknown];
    expect(orgIds).toEqual(txMockState.partnerOrgs.map((o) => o.id));
    expect(executor).toEqual(expect.objectContaining({ execute: expect.any(Function) }));
  });

  it('runs the whole suspend transaction again when Postgres aborts it for a lost lock race', async () => {
    const { db } = await import('../../db');
    vi.mocked(db.transaction).mockImplementationOnce(async () => {
      throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'cross-region account farming detected' }),
    });
    expect(res.status).toBe(200);
    expect(db.transaction).toHaveBeenCalledTimes(2);
  });

  it('expires nothing when the partner has no orgs', async () => {
    txMockState.partnerOrgs = [];
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'cross-region account farming detected' }),
    });
    expect(res.status).toBe(200);
    expect(expireCredentialsMock).not.toHaveBeenCalled();
  });

  it('does NOT disable, log out, or revoke tokens for the calling platform admin if they are a member of the partner', async () => {
    // Caller is admin-1, also a member of the partner being suspended.
    txMockState.partnerUserRows = [
      { id: 'admin-1', isPlatformAdmin: true },
      { id: 'u-2', isPlatformAdmin: false },
    ];
    txMockState.disabledUsers = [{ id: 'u-2' }]; // the SQL filter excludes the admin

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'self-suspend prevention test case' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { userCount: number };
    expect(body.userCount).toBe(1); // only u-2

    // Post-commit cleanup must NOT run for admin-1.
    const cleanedUpIds = vi.mocked(runPostCommitCleanup).mock.calls.map((call) => call[0]);
    expect(cleanedUpIds).not.toContain('admin-1');
    expect(cleanedUpIds).toContain('u-2');
  });

  it('returns 500 with tokenRevocationFailed when post-commit Redis cutoff reports failure (does NOT silently 200)', async () => {
    // Post-commit cleanup never throws (see authLifecycle.test.ts for that
    // contract); it reports the failure via `redisOk: false` instead. affectedUserIds
    // is [u-1, u-2] — fail only the first call.
    vi.mocked(runPostCommitCleanup).mockResolvedValueOnce({
      redisOk: false,
      permissionCacheOk: true,
      oauthOk: true,
    });

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'redis-down silent failure regression' }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      error: string;
      tokenRevocationFailed: boolean;
      tokenRevocationFailures: Array<{ userId: string; error: string }>;
    };
    expect(body.error).toBe('partial_suspend');
    expect(body.tokenRevocationFailed).toBe(true);
    expect(body.tokenRevocationFailures).toHaveLength(1);
    expect(body.tokenRevocationFailures[0]!.userId).toBe('u-1');
    expect(body.tokenRevocationFailures[0]!.error).toContain('Redis');

    // Audit log is still written, but with result='failure'.
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.result).toBe('failure');
    expect((auditCall.details as Record<string, unknown>).tokenRevocationFailures).toBeDefined();
  });

  it('suppresses raw tokenRevocationFailures and oauthRevocationError in production', async () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      vi.mocked(runPostCommitCleanup).mockResolvedValueOnce({
        redisOk: false,
        permissionCacheOk: true,
        oauthOk: true,
      });
      vi.mocked(revokeAllPartnerOauthArtifacts).mockRejectedValueOnce(new Error('oauth revocation cache write failed: postgres constraint xyz'));

      const app = buildApp(platformAdminAuth);
      const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'prod-mode-redaction-regression' }),
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as Record<string, unknown>;
      // Flags + counts still surface for triage.
      expect(body.tokenRevocationFailed).toBe(true);
      expect(body.tokenRevocationFailureCount).toBe(1);
      expect(body.oauthRevocationFailed).toBe(true);
      // Raw err.message strings are NOT in the response body.
      expect(body.tokenRevocationFailures).toBeUndefined();
      expect(body.oauthRevocationError).toBeUndefined();
    } finally {
      if (originalEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalEnv;
    }
  });

  it('still returns 200 (and writes audit) when createAuditLog itself throws', async () => {
    vi.mocked(createAuditLog).mockRejectedValueOnce(new Error('audit DB down'));

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'audit failure must not undo suspend' }),
    });
    // Suspend committed, JWTs revoked — losing the audit row is recoverable.
    // We still report success so the operator UI doesn't go red on something
    // that already happened.
    expect(res.status).toBe(200);
  });

  // Task 13 — MCP H-1: OAuth grants/refresh tokens must be revoked on
  // partner status transitions away from `active`. Without this, an active
  // OAuth bearer (Claude.ai, etc.) keeps working for up to 14 days after
  // a partner is suspended for abuse — silent compromise window.
  it('revokes all OAuth grants and refresh tokens for the suspended partner', async () => {
    vi.mocked(revokeAllPartnerOauthArtifacts).mockResolvedValueOnce({
      grantsRevoked: 2,
      refreshTokensRevoked: 5,
      jtisRevoked: 5,
    });

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'oauth revocation regression coverage' }),
    });
    expect(res.status).toBe(200);

    // Revoke must be called exactly once with the suspended partner id.
    expect(revokeAllPartnerOauthArtifacts).toHaveBeenCalledTimes(1);
    expect(revokeAllPartnerOauthArtifacts).toHaveBeenCalledWith('partner-1');

    // Audit log details surface the revoked counts so the operator sees
    // that OAuth artifacts were touched as part of the suspend.
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.details).toMatchObject({
      oauthGrantsRevoked: 2,
      oauthRefreshTokensRevoked: 5,
    });
  });

  it('returns 500 with partial_suspend when OAuth revocation cache fails', async () => {
    // If Redis is down, the OAuth revocation cache write throws. Treat the
    // same way as a JWT revocation failure: DB suspend committed but a
    // grant/refresh-token window remains open — operator MUST know.
    vi.mocked(revokeAllPartnerOauthArtifacts).mockRejectedValueOnce(
      new Error('redis revocation cache write failed'),
    );

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'redis-down oauth revocation regression' }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      error: string;
      oauthRevocationFailed?: boolean;
      oauthRevocationError?: string;
    };
    expect(body.error).toBe('partial_suspend');
    expect(body.oauthRevocationFailed).toBe(true);
    expect(body.oauthRevocationError).toContain('redis revocation cache write failed');

    // Audit log is still written, but with result='failure'.
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.result).toBe('failure');
  });

  it('still calls OAuth revocation even when there are no partner users to revoke JWTs for', async () => {
    // A partner that has issued OAuth grants but currently has no logged-in
    // first-party user sessions (or all users are platform admins skipped by
    // the self-suspend guard) must still get OAuth artifacts revoked.
    txMockState.partnerUserRows = [];
    txMockState.disabledUsers = [];

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'oauth-only revocation path coverage' }),
    });
    expect(res.status).toBe(200);

    // No user JWTs to revoke — but OAuth revocation MUST still run.
    expect(revokeAllUserTokens).not.toHaveBeenCalled();
    expect(revokeAllPartnerOauthArtifacts).toHaveBeenCalledWith('partner-1');
  });
});

describe('admin/abuse — remote session teardown on suspend', () => {
  const teardownMock = vi.mocked(terminateUserRemoteSessions);

  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
    process.env.NODE_ENV = 'test';
    teardownMock.mockResolvedValue(0);
    // clearAllMocks wipes the factory implementations; re-assert the revoke
    // mocks so the suspend path resolves cleanly (matches the defaults the
    // factory declared). Otherwise they return undefined and the route 500s.
    vi.mocked(revokeAllUserTokens).mockResolvedValue(undefined as never);
    vi.mocked(revokeAllPartnerOauthArtifacts).mockResolvedValue({
      grantsRevoked: 0,
      refreshTokensRevoked: 0,
      jtisRevoked: 0,
    } as never);
    vi.mocked(runPostCommitCleanup).mockResolvedValue({
      redisOk: true,
      permissionCacheOk: true,
      oauthOk: true,
      oauthResult: { grantsRevoked: 0, refreshTokensRevoked: 0, jtisRevoked: 0 },
    } as never);
  });

  it('tears down remote sessions for every affected suspended user', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'remote session teardown coverage' }),
    });
    expect(res.status).toBe(200);

    // resetState seeds two non-admin partner users (u-1, u-2) as affected.
    expect(teardownMock).toHaveBeenCalledTimes(2);
    expect(teardownMock).toHaveBeenCalledWith('u-1');
    expect(teardownMock).toHaveBeenCalledWith('u-2');
  });

  it('counts TEARDOWN_FAILED in the audit details + response without failing the suspend', async () => {
    // u-1 ok, u-2 fails — keyed on userId so call order is irrelevant.
    teardownMock.mockImplementation(async (id: string) => (id === 'u-2' ? -1 : 1));

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'teardown failure count coverage' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { remoteSessionTeardownFailures?: number };
    expect(body.remoteSessionTeardownFailures).toBe(1);

    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect((auditCall.details as Record<string, unknown>).remoteSessionTeardownFailures).toBe(1);
  });

  it('does NOT tear down sessions when the partner is not found (404)', async () => {
    txMockState.partner = null;

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/missing/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'not found teardown skip coverage' }),
    });
    expect(res.status).toBe(404);
    expect(teardownMock).not.toHaveBeenCalled();
  });

  it('does NOT tear down sessions on unsuspend (reactivation)', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'reactivation must not tear down sessions' }),
    });
    expect(res.status).toBe(200);
    expect(teardownMock).not.toHaveBeenCalled();
  });
});

describe('admin/abuse — unsuspend agent-fleet restore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
    process.env.NODE_ENV = 'test';
  });

  it('restores the agent fleet when the partner returns to active', async () => {
    // resetState seeds paymentMethodAttachedAt, so unsuspend → 'active'.
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'reinstating a legitimate customer' }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; agentTokensRestored: number };
    expect(body.status).toBe('active');
    expect(restorePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
    expect(body.agentTokensRestored).toBe(0);

    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.action).toBe('partner.unsuspended');
    expect(auditCall.result).toBe('success');
    expect(auditCall.details).toMatchObject({ newStatus: 'active', agentTokensRestored: 0 });
  });

  it('does NOT restore the fleet when the partner only returns to pending (no payment method)', async () => {
    // Without a payment method the unsuspend routes back to 'pending'; agents
    // stay gated off (and token-suspended) until full activation.
    txMockState.partner = {
      id: 'partner-1',
      status: 'suspended',
      paymentMethodAttachedAt: null,
      emailVerifiedAt: new Date(),
    };
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'reinstating but payment still pending' }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('pending');
    expect(restorePartnerTenantAccess).not.toHaveBeenCalled();
  });

  it('closes the agent connections of a partner it leaves pending', async () => {
    txMockState.partner = {
      id: 'partner-1',
      status: 'active',
      paymentMethodAttachedAt: null,
      emailVerifiedAt: new Date(),
    };
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'reinstating but payment still pending' }),
    });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('pending');
    expect(closeAgentConnectionsForInactivePartner).toHaveBeenCalledTimes(1);
    expect(closeAgentConnectionsForInactivePartner).toHaveBeenCalledWith('partner-1');
  });

  it('closes the connections in a system context of its own, after the status commit, even when the audit write then fails', async () => {
    txMockState.partner = {
      id: 'partner-1',
      status: 'suspended',
      paymentMethodAttachedAt: null,
      emailVerifiedAt: new Date(),
    };
    // A model of the request: the handler runs inside the request context;
    // leaving it and opening a system context are recorded, and a system
    // context that returns counts as committed.
    const events: string[] = [];
    let contexts: string[] = ['request'];
    vi.mocked(runOutsideDbContext).mockImplementation((async (fn: () => Promise<unknown>) => {
      const saved = contexts;
      contexts = [];
      try { return await fn(); } finally { contexts = saved; }
    }) as never);
    vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: () => Promise<unknown>, label?: string) => {
      const saved = contexts;
      contexts = [...contexts, String(label)];
      try {
        const value = await fn();
        events.push(`commit ${label}`);
        return value;
      } finally { contexts = saved; }
    }) as never);
    vi.mocked(closeAgentConnectionsForInactivePartner).mockImplementation(async (partnerId: string) => {
      events.push(`close ${partnerId} in ${contexts.join(' > ') || 'no context'}`);
    });
    vi.mocked(createAuditLog).mockImplementation(async () => {
      events.push('audit');
      throw new Error('audit write failed');
    });
    try {
      const app = buildApp(platformAdminAuth);
      const res = await app.request('/admin/partners/partner-1/unsuspend', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'reinstating but payment still pending' }),
      });

      expect(res.status).toBe(500);
      expect(events).toEqual([
        'commit admin.unsuspendPartner',
        'close partner-1 in admin.unsuspendPartner.closeAgentConnections',
        'commit admin.unsuspendPartner.closeAgentConnections',
        'audit',
      ]);
    } finally {
      vi.mocked(runOutsideDbContext).mockImplementation((async (fn: () => Promise<unknown>) => fn()) as never);
      vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: () => Promise<unknown>) => fn()) as never);
      vi.mocked(closeAgentConnectionsForInactivePartner).mockImplementation(async () => undefined);
      vi.mocked(createAuditLog).mockImplementation(async () => undefined);
    }
  });

  it('closes no agent connection when the partner returns to active', async () => {
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'reinstating a legitimate customer' }),
    });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('active');
    expect(closeAgentConnectionsForInactivePartner).not.toHaveBeenCalled();
  });

  // Regression coverage: unsuspend must preserve the FULL activation gate
  // (email verification AND payment method), not just payment. Before this
  // fix, unsuspend was the one activation write that ignored email
  // verification and could flip an unverified partner straight to 'active'
  // on payment alone.
  it('unsuspend falls back to pending when email is unverified, even with payment attached', async () => {
    txMockState.partner = {
      id: 'partner-1',
      status: 'suspended',
      paymentMethodAttachedAt: new Date(),
      emailVerifiedAt: null,
    };

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'reinstating but email still unverified' }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('pending');
    expect(restorePartnerTenantAccess).not.toHaveBeenCalled();

    // The partners UPDATE itself must have been issued with status 'pending',
    // not 'active' — distinguish it from the separate users re-enable update
    // (which always sets status 'active' + disabledReason) by shape.
    const capturedPartnerUpdate = txMockState.updates.find(
      (u) => u.values && 'status' in u.values && !('disabledReason' in u.values),
    )?.values;
    expect(capturedPartnerUpdate).toBeDefined();
    expect(capturedPartnerUpdate!.status).toBe('pending');
  });

  // Regression coverage for the billing-status veto: a card-testing partner
  // typically carries an incomplete_expired subscription alongside a falsely
  // written payment stamp (#718). Unsuspend must not trust the stamp when the
  // billing status contradicts it — the partner lands on 'pending' and has to
  // complete a real payment.
  it('unsuspend falls back to pending when billing status contradicts the payment stamp', async () => {
    txMockState.partner = {
      id: 'partner-1',
      status: 'suspended',
      paymentMethodAttachedAt: new Date(),
      emailVerifiedAt: new Date(),
      billingSubscriptionStatus: 'incomplete_expired',
    };

    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'reinstating but subscription never completed' }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('pending');
    expect(restorePartnerTenantAccess).not.toHaveBeenCalled();

    const capturedPartnerUpdate = txMockState.updates.find(
      (u) => u.values && 'status' in u.values && !('disabledReason' in u.values),
    )?.values;
    expect(capturedPartnerUpdate).toBeDefined();
    expect(capturedPartnerUpdate!.status).toBe('pending');
  });

  it('returns 500 (does NOT silently 200) when the agent-fleet restore throws', async () => {
    vi.mocked(restorePartnerTenantAccess).mockRejectedValueOnce(new Error('db unavailable'));
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/unsuspend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'reinstating a legitimate customer' }),
    });

    expect(res.status).toBe(500);
    const body = (await res.json()) as { agentRestoreFailed?: boolean };
    expect(body.agentRestoreFailed).toBe(true);
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.result).toBe('failure');
  });
});

describe('admin/abuse — billing subscription cancel on suspend', () => {
  const originalBillingUrl = process.env.BREEZE_BILLING_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
    process.env.NODE_ENV = 'test';
    billingCancelMock.mockResolvedValue({ canceled: true, immediate: true });
    billingCloseCheckoutsMock.mockResolvedValue({ status: 'closed', expiredCheckoutSessionIds: [], canceledSubscriptionIds: [] });
  });

  afterEach(() => {
    if (originalBillingUrl === undefined) delete process.env.BREEZE_BILLING_URL;
    else process.env.BREEZE_BILLING_URL = originalBillingUrl;
  });

  it('cancels the partner subscription immediately and records it in the audit', async () => {
    process.env.BREEZE_BILLING_URL = 'http://billing.test';
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'stolen-card mass enrollment ring' }),
    });
    expect(res.status).toBe(200);
    // immediate cancellation — the account is terminated for abuse, not downgraded.
    expect(billingCancelMock).toHaveBeenCalledWith({ partnerId: 'partner-1', immediate: true });
    const body = await res.json();
    expect(body.billingSubscriptionCanceled).toBe(true);
    expect(body.billingCancelFailed).toBeUndefined();
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.result).toBe('success');
    expect(auditCall.details).toMatchObject({ billingSubscriptionCanceled: true });
  });

  it('does NOT abort the suspend when billing cancel fails (best-effort) and records the error', async () => {
    process.env.BREEZE_BILLING_URL = 'http://billing.test';
    billingCancelMock.mockRejectedValue(new Error('billing 503'));
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'stolen-card mass enrollment ring' }),
    });
    // The DB suspend already committed; a billing hiccup must not turn it into a failure.
    expect(res.status).toBe(200);
    expect(billingCancelMock).toHaveBeenCalledTimes(1);
    // The operator must see the failed cancel in the response — the card is
    // still live and needs a manual cancel in Stripe.
    const body = await res.json();
    expect(body.billingSubscriptionCanceled).toBeNull();
    expect(body.billingCancelFailed).toBe(true);
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.result).toBe('success');
    expect(auditCall.details).toMatchObject({
      billingSubscriptionCanceled: null,
      billingCancelError: 'billing 503',
    });
  });

  // #11952: a session opened before the suspension stayed payable for 24 h, and
  // Stripe refuses to cancel an incomplete subscription while its session is open.
  it('expires open checkouts BEFORE cancelling the subscription, and records the outcome', async () => {
    process.env.BREEZE_BILLING_URL = 'http://billing.test';
    const order: string[] = [];
    billingCloseCheckoutsMock.mockImplementation(async () => {
      order.push('close');
      return { status: 'closed', expiredCheckoutSessionIds: ['cs_1'], canceledSubscriptionIds: ['sub_inc'] };
    });
    billingCancelMock.mockImplementation(async () => { order.push('cancel'); return { canceled: true, immediate: true }; });
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'stolen-card mass enrollment ring' }),
    });
    expect(res.status).toBe(200);
    expect(billingCloseCheckoutsMock).toHaveBeenCalledWith({ partnerId: 'partner-1', reason: 'admin:suspend_for_abuse' });
    expect(order).toEqual(['close', 'cancel']);
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.details).toMatchObject({
      billingCheckoutsClosed: { status: 'closed', expiredCheckoutSessionIds: ['cs_1'], canceledSubscriptionIds: ['sub_inc'] },
    });
  });

  it('a checkout close that does not happen never aborts the suspend or the subscription cancel', async () => {
    process.env.BREEZE_BILLING_URL = 'http://billing.test';
    billingCloseCheckoutsMock.mockResolvedValue({ status: 'failed', detail: 'Billing service returned 502' });
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'stolen-card mass enrollment ring' }),
    });
    expect(res.status).toBe(200);
    expect(billingCancelMock).toHaveBeenCalledTimes(1);
    const body = await res.json();
    // The operator sees it in the response: those sessions need a manual expire.
    expect(body.billingCheckoutsCloseFailed).toBe(true);
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.details).toMatchObject({ billingCheckoutsClosed: { status: 'failed', detail: 'Billing service returned 502' } });
  });

  it('skips billing entirely when no billing service is configured (self-hosted)', async () => {
    delete process.env.BREEZE_BILLING_URL;
    const app = buildApp(platformAdminAuth);
    const res = await app.request('/admin/partners/partner-1/suspend-for-abuse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail: 'admin@breeze.test', reason: 'stolen-card mass enrollment ring' }),
    });
    expect(res.status).toBe(200);
    expect(billingCancelMock).not.toHaveBeenCalled();
    expect(billingCloseCheckoutsMock).not.toHaveBeenCalled();
    const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0]!;
    expect(auditCall.details).toMatchObject({ billingSubscriptionCanceled: null });
  });
});
