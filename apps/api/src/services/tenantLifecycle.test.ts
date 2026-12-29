import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';

const getCurrentDbAccessContextMock = vi.hoisted(() => vi.fn(() => undefined as { scope: string } | undefined));

// Post-commit work (#4142 W2). With `held` true, work registered with
// runAfterDbContextCommit waits for commit() and is dropped by rollback();
// runAfterDbContextExit work runs either way. With no context held, work
// starts at once, as in db/index.ts. `started` collects the promises so a test
// can await the fire-and-forget work.
const deferred = vi.hoisted(() => ({
  held: false,
  commitOnly: [] as Array<() => unknown>,
  onExit: [] as Array<() => unknown>,
  started: [] as Promise<unknown>[],
  start(work: () => unknown) { this.started.push(Promise.resolve().then(work)); },
  commit() { for (const w of [...this.commitOnly, ...this.onExit]) this.start(w); this.commitOnly = []; this.onExit = []; },
  rollback() { for (const w of this.onExit) this.start(w); this.commitOnly = []; this.onExit = []; },
  async settle() { while (this.started.length) await Promise.allSettled(this.started.splice(0)); },
  reset() { this.held = false; this.commitOnly = []; this.onExit = []; this.started = []; },
}));

vi.mock('../db', () => ({
  hasDbAccessContext: () => deferred.held,
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => {
    if (deferred.held) deferred.commitOnly.push(work);
    else deferred.start(work);
  }),
  runAfterDbContextExit: vi.fn((_label: string, work: () => unknown) => {
    if (deferred.held) deferred.onExit.push(work);
    else deferred.start(work);
  }),
  db: { select: vi.fn(), update: vi.fn() },
  getCurrentDbAccessContext: getCurrentDbAccessContextMock,
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

const tightenLockTimeoutMock = vi.hoisted(() => vi.fn(async (_tx: unknown, _ms: number) => 0));
vi.mock('../db/lockTimeout', () => ({ tightenLockTimeout: tightenLockTimeoutMock }));

vi.mock('../db/schema', () => ({
  apiKeys: { id: 'apiKeys.id', orgId: 'apiKeys.orgId', status: 'apiKeys.status', updatedAt: 'apiKeys.updatedAt' },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    agentId: 'devices.agentId',
    agentTokenSuspendedAt: 'devices.agentTokenSuspendedAt',
    agentTokenSuspendedReason: 'devices.agentTokenSuspendedReason',
  },
  enrollmentKeys: { id: 'enrollmentKeys.id', orgId: 'enrollmentKeys.orgId', expiresAt: 'enrollmentKeys.expiresAt' },
  installerBootstrapTokens: {
    id: 'installerBootstrapTokens.id',
    orgId: 'installerBootstrapTokens.orgId',
    expiresAt: 'installerBootstrapTokens.expiresAt',
    createdAt: 'installerBootstrapTokens.createdAt',
    consumedCount: 'installerBootstrapTokens.consumedCount',
    maxUsage: 'installerBootstrapTokens.maxUsage',
  },
  organizationUsers: { userId: 'organizationUsers.userId', orgId: 'organizationUsers.orgId' },
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId' },
  partnerUsers: { userId: 'partnerUsers.userId', partnerId: 'partnerUsers.partnerId' },
}));

vi.mock('../oauth/grantRevocation', () => ({
  revokeAllOrgOauthArtifacts: vi.fn(async () => { lockLog.push('oauth'); return { grantsRevoked: 0, refreshTokensRevoked: 0 }; }),
  revokeAllPartnerOauthArtifacts: vi.fn(async () => { lockLog.push('oauth'); return { grantsRevoked: 0, refreshTokensRevoked: 0 }; }),
}));

vi.mock('./permissions', () => ({ clearPermissionCache: vi.fn(async () => undefined) }));
vi.mock('./tokenRevocation', () => ({ revokeAllUserTokens: vi.fn(async () => undefined) }));
vi.mock('./tenantStatus', () => ({ invalidateAgentTenantCache: vi.fn(async () => undefined) }));

// Finding #3(b) / #4142 W2: the live-socket sever goes through the relay
// facade (every instance), never the socket-local map.
vi.mock('./agentCommandRelayEvict', () => ({
  evictAgentSockets: vi.fn(async (requests: Array<{ agentId: string }>) =>
    new Map(requests.map((r) => [r.agentId, { status: 'queued' }]))),
}));
vi.mock('../routes/agentWs', () => {
  throw new Error('tenantLifecycle must not load the socket-local agentWs module');
});
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

// The order of the token and key expiry and its row locks are SQL, tested in
// enrollmentCredentialExpiry.test.ts and against Postgres in
// installerRedemptionRevocationRace.integration.test.ts. Here the shared
// function records one entry per table it expires in updateLog (tokens, then
// keys), so the assertions below can say which paths expire credentials.
const expireCredentialsMock = vi.hoisted(() => vi.fn());
// One ordered log of the row sets a revocation touches, so a test can assert
// the lock order: the enrollment-key lock, devices, OAuth, tokens and keys,
// API keys.
const lockLog = vi.hoisted(() => [] as string[]);
const lockCredentialsMock = vi.hoisted(() => vi.fn(async () => { lockLog.push('enrollment key lock'); }));
vi.mock('./enrollmentCredentialExpiry', () => ({
  expireEnrollmentCredentialsForOrgIds: expireCredentialsMock,
  lockEnrollmentCredentialsForOrgIds: lockCredentialsMock,
}));

vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args) => ({ and: args })),
  eq: vi.fn((l, r) => ({ eq: [l, r] })),
  inArray: vi.fn((c, vals) => ({ inArray: [c, vals] })),
  isNull: vi.fn((c) => ({ isNull: c })),
  isNotNull: vi.fn((c) => ({ isNotNull: c })),
  gt: vi.fn((l, r) => ({ gt: [l, r] })),
  lt: vi.fn((l, r) => ({ lt: [l, r] })),
  or: vi.fn((...args) => ({ or: args })),
  sql: vi.fn(),
}));

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { apiKeys, devices, enrollmentKeys, installerBootstrapTokens } from '../db/schema';
import { invalidateAgentTenantCache } from './tenantStatus';
import { evictAgentSockets } from './agentCommandRelayEvict';
import { captureException } from './sentry';
import { revokeAllUserTokens } from './tokenRevocation';
import {
  ARCHIVE_SUSPENDED_TOKEN_REASON,
  closeAgentConnectionsForInactivePartner,
  disconnectLiveAgentSocketsForOrgIds,
  liftArchiveSuspension,
  liftSupersededTenantSuspensionsForDrain,
  prepareAgentDrainForOrgIds,
  revokeOrganizationTenantAccess,
  revokeOrganizationTenantAccessAroundStatusChange,
  revokePartnerTenantAccess,
  restoreOrganizationTenantAccess,
  restorePartnerTenantAccess,
  suspendOrganizationTenantAccessReversibly,
} from './tenantLifecycle';

const updateLog: { table: unknown; values: Record<string, unknown>; where: unknown }[] = [];
let returningByTable: Map<unknown, unknown[]>;

function setupUpdate() {
  updateLog.length = 0;
  lockLog.length = 0;
  returningByTable = new Map<unknown, unknown[]>([
    [apiKeys, [{ id: 'a1' }]],
    [devices, [{ id: 'd1' }, { id: 'd2' }]],
    [enrollmentKeys, [{ id: 'k1' }]],
  ]);
  expireCredentialsMock.mockImplementation(async (orgIds: string[]) => {
    lockLog.push('tokens and keys');
    updateLog.push({ table: installerBootstrapTokens, values: {}, where: { orgIds } });
    updateLog.push({ table: enrollmentKeys, values: {}, where: { orgIds } });
    return { enrollmentKeysExpired: (returningByTable.get(enrollmentKeys) ?? []).length, installerTokensExpired: 0 };
  });
  // Capture BOTH .set(values) and .where(predicate): the WHERE clause carries
  // the load-bearing security filters (restore reason-tag isolation, sever
  // idempotency) — tests must be able to assert on them, or a regression that
  // drops a predicate would pass silently.
  vi.mocked(db.update).mockImplementation(
    (table: any) =>
      ({
        set: vi.fn((values: any) => ({
          where: vi.fn((where: any) => {
            updateLog.push({ table, values, where });
            lockLog.push(table === devices ? 'devices' : table === apiKeys ? 'api keys' : String(table));
            return {
              returning: vi.fn().mockResolvedValue(returningByTable.get(table) ?? []),
            };
          }),
        })),
      }) as any
  );
}

function queueSelect(rows: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn(() => ({ where: vi.fn().mockResolvedValue(rows) })),
  } as any);
}

// The drizzle-orm mock renders predicates as plain objects:
//   and(...a) -> {and:a}, eq(l,r) -> {eq:[l,r]}, isNull(c) -> {isNull:c},
//   inArray(c,v) -> {inArray:[c,v]}, gt(l,r) -> {gt:[l,r]}, or(...a) -> {or:a}.
// Flatten an `and(...)` predicate's clauses so a specific one can be asserted.
function andClauses(where: any): any[] {
  return Array.isArray(where?.and) ? where.and : [where];
}

function evictRequestsOf(callIndex = 0) {
  return vi.mocked(evictAgentSockets).mock.calls[callIndex]![0];
}

describe('tenantLifecycle — agent fleet severance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deferred.reset();
    getCurrentDbAccessContextMock.mockReturnValue(undefined);
    setupUpdate();
    // Any SELECT not queued by a test (the sever's device read, mostly) finds no rows.
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })),
    } as any);
  });

  it('revokeOrganizationTenantAccess suspends agent tokens (reason-tagged) and invalidates enrollment keys', async () => {
    queueSelect([{ userId: 'u1' }]); // organizationUsers

    const result = await revokeOrganizationTenantAccess('org-1');

    const tables = updateLog.map((u) => u.table);
    expect(tables).toContain(devices);
    expect(tables).toContain(enrollmentKeys);

    const deviceUpdate = updateLog.find((u) => u.table === devices)!;
    expect(deviceUpdate.values.agentTokenSuspendedAt).toBeInstanceOf(Date);
    expect(deviceUpdate.values.agentTokenSuspendedReason).toBe('tenant_suspended');
    // C2: idempotency predicate — sever must only touch not-already-suspended
    // devices so it never clobbers a cross-tenant-probe suspension's reason.
    expect(andClauses(deviceUpdate.where)).toContainEqual({ isNull: 'devices.agentTokenSuspendedAt' });

    expect(expireCredentialsMock).toHaveBeenCalledWith(['org-1']);

    expect(invalidateAgentTenantCache).toHaveBeenCalledWith(['org-1']);
    expect(result.agentTokensSuspended).toBe(2);
    expect(result.enrollmentKeysInvalidated).toBe(1);
  });

  describe('installer bootstrap tokens follow the enrollment keys', () => {
    const expectTokenExpiry = (orgIds: string[]) => {
      expect(expireCredentialsMock, 'installer bootstrap tokens must expire with the keys').toHaveBeenCalledTimes(1);
      expect(expireCredentialsMock).toHaveBeenCalledWith(orgIds);
    };

    it('an org suspension or delete expires its unredeemed tokens', async () => {
      queueSelect([{ userId: 'u1' }]); // organizationUsers
      await revokeOrganizationTenantAccess('org-1');
      expectTokenExpiry(['org-1']);
    });

    it('a partner suspension expires the tokens of every org under it', async () => {
      queueSelect([{ id: 'org-1' }, { id: 'org-2' }]); // organizations under partner
      queueSelect([{ userId: 'pu1' }]); // partnerUsers
      queueSelect([{ userId: 'ou1' }]); // org memberships
      await revokePartnerTenantAccess('partner-1');
      expectTokenExpiry(['org-1', 'org-2']);
    });

    it('an offboarding drain expires them as it expires the keys', async () => {
      queueSelect([{ userId: 'u1' }]); // organizationUsers
      await revokeOrganizationTenantAccess('org-1', { agentChannel: 'drain' });
      expectTokenExpiry(['org-1']);
    });

    it('an archive drain that preserves enrollment keys preserves the tokens too', async () => {
      await prepareAgentDrainForOrgIds(['org-1'], { preserveEnrollmentKeys: true });
      expect(updateLog.some((u) => u.table === installerBootstrapTokens)).toBe(false);
      expect(updateLog.some((u) => u.table === enrollmentKeys)).toBe(false);
    });

    it('reactivation never revives them', async () => {
      returningByTable.set(devices, [{ id: 'd1' }]);
      await restoreOrganizationTenantAccess('org-1');
      expect(updateLog.some((u) => u.table === installerBootstrapTokens)).toBe(false);
    });
  });

  it('severs the live agent sockets of a suspended org on every instance (Finding #3b, #4142)', async () => {
    queueSelect([{ userId: 'u1' }]); // organizationUsers
    queueSelect([{ agentId: 'agent-a' }, { agentId: 'agent-b' }]); // devices in org

    await revokeOrganizationTenantAccess('org-1');
    await deferred.settle();

    expect(evictAgentSockets).toHaveBeenCalledTimes(1);
    expect(evictRequestsOf()).toEqual([
      { agentId: 'agent-a', code: 4001, reason: 'Tenant suspended' },
      { agentId: 'agent-b', code: 4001, reason: 'Tenant suspended' },
    ]);
  });

  it('an org with no enrolled agents evicts nothing', async () => {
    queueSelect([{ userId: 'u1' }]); // organizationUsers

    const result = await revokeOrganizationTenantAccess('org-1');
    await deferred.settle();

    expect(evictAgentSockets).not.toHaveBeenCalled();
    expect(result.agentTokensSuspended).toBe(2);
  });

  describe('disconnectLiveAgentSocketsForOrgIds (#4142 W2)', () => {
    it('enumerates every device agentId in the orgs (no local-connected filter) and evicts with code 4001 and awaitAck:false', async () => {
      queueSelect([{ agentId: 'a-1' }, { agentId: null }, { agentId: 'a-2' }, { agentId: 'a-1' }]);

      await disconnectLiveAgentSocketsForOrgIds(['org-1', 'org-2'], 'Tenant offboarding');
      await deferred.settle();

      expect(evictAgentSockets).toHaveBeenCalledWith(
        [
          { agentId: 'a-1', code: 4001, reason: 'Tenant offboarding' },
          { agentId: 'a-2', code: 4001, reason: 'Tenant offboarding' },
        ],
        { awaitAck: false },
      );
    });

    it('inside a held context nothing is evicted until the outer transaction commits', async () => {
      deferred.held = true;
      queueSelect([{ agentId: 'a-1' }]);

      await disconnectLiveAgentSocketsForOrgIds(['org-1'], 'Tenant suspended');
      await deferred.settle();
      expect(evictAgentSockets).not.toHaveBeenCalled();

      deferred.commit();
      await deferred.settle();
      expect(evictAgentSockets).toHaveBeenCalledTimes(1);
    });

    it('a rollback evicts nothing', async () => {
      deferred.held = true;
      queueSelect([{ agentId: 'a-1' }]);

      await disconnectLiveAgentSocketsForOrgIds(['org-1'], 'Tenant suspended');
      deferred.rollback();
      await deferred.settle();

      expect(evictAgentSockets).not.toHaveBeenCalled();
    });

    it('5,000 agents: evictAgentSockets receives all of them (batching is the facade\'s job)', async () => {
      const rows = Array.from({ length: 5_000 }, (_, i) => ({ agentId: `agent-${i}` }));
      queueSelect(rows);

      await disconnectLiveAgentSocketsForOrgIds(['org-big'], 'Tenant suspended');
      await deferred.settle();

      expect(evictAgentSockets).toHaveBeenCalledTimes(1);
      expect(evictRequestsOf()).toHaveLength(5_000);
    });

    it('an eviction that could not reach some sockets is captured, never thrown', async () => {
      queueSelect([{ agentId: 'a-1' }, { agentId: 'a-2' }, { agentId: 'a-3' }]);
      vi.mocked(evictAgentSockets).mockResolvedValueOnce(new Map([
        ['a-1', { status: 'queued' }],
        ['a-2', { status: 'unavailable', reason: 'presence_unavailable' }],
        ['a-3', { status: 'close_failed', via: 'local' }],
      ]) as never);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(disconnectLiveAgentSocketsForOrgIds(['org-1'], 'Tenant suspended')).resolves.toBeUndefined();
      await deferred.settle();

      expect(captureException).toHaveBeenCalledTimes(1);
      const reported = vi.mocked(captureException).mock.calls[0]![0] as Error;
      expect(reported.message).toContain('2 of 3');
      expect(reported.message).toContain('presence_unavailable');
      expect(reported.message).toContain('close_failed');
      error.mockRestore();
    });

    it('an eviction that rejects (a facade contract violation) is captured, never thrown', async () => {
      queueSelect([{ agentId: 'a-1' }]);
      vi.mocked(evictAgentSockets).mockRejectedValueOnce(new Error('boom'));
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      await disconnectLiveAgentSocketsForOrgIds(['org-1'], 'Tenant suspended');
      await deferred.settle();

      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
      error.mockRestore();
    });

    it('a failed device read is captured and never fails the caller', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({ where: vi.fn().mockRejectedValue(new Error('statement timeout')) })),
      } as any);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(disconnectLiveAgentSocketsForOrgIds(['org-1'], 'Tenant suspended')).resolves.toBeUndefined();
      await deferred.settle();

      expect(evictAgentSockets).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'statement timeout' }));
      error.mockRestore();
    });

    it('no org ids: no device read, no eviction', async () => {
      await disconnectLiveAgentSocketsForOrgIds([], 'Tenant suspended');
      await deferred.settle();
      expect(db.select).not.toHaveBeenCalled();
      expect(evictAgentSockets).not.toHaveBeenCalled();
    });
  });

  it('revokePartnerTenantAccess severs agents across every org under the partner', async () => {
    queueSelect([{ id: 'org-1' }, { id: 'org-2' }]); // organizations under partner
    queueSelect([{ userId: 'pu1' }]); // partnerUsers
    queueSelect([{ userId: 'ou1' }]); // org memberships

    const result = await revokePartnerTenantAccess('partner-1');

    const tables = updateLog.map((u) => u.table);
    expect(tables).toContain(devices);
    expect(tables).toContain(enrollmentKeys);
    expect(result.agentTokensSuspended).toBe(2);
    expect(result.enrollmentKeysInvalidated).toBe(1);
  });

  it('revokePartnerTenantAccess with no orgs does not touch devices or enrollment keys', async () => {
    queueSelect([]); // no organizations under the partner
    queueSelect([{ userId: 'pu1' }]); // partnerUsers

    const result = await revokePartnerTenantAccess('partner-1');

    const tables = updateLog.map((u) => u.table);
    expect(tables).not.toContain(devices);
    expect(tables).not.toContain(enrollmentKeys);
    expect(result.agentTokensSuspended).toBe(0);
    expect(result.enrollmentKeysInvalidated).toBe(0);
  });

  it('restoreOrganizationTenantAccess clears ONLY tenant-suspended tokens', async () => {
    returningByTable.set(devices, [{ id: 'd1' }]);

    const result = await restoreOrganizationTenantAccess('org-1');

    const deviceUpdate = updateLog.find((u) => u.table === devices)!;
    expect(deviceUpdate.values.agentTokenSuspendedAt).toBeNull();
    expect(deviceUpdate.values.agentTokenSuspendedReason).toBeNull();
    // C1: reason-tag isolation — restore must filter on reason='tenant_suspended'
    // so a 'cross-tenant-probe' suspension is never lifted by reactivation.
    // Without this assertion the test would pass even if the filter were dropped.
    expect(andClauses(deviceUpdate.where)).toContainEqual({
      eq: ['devices.agentTokenSuspendedReason', 'tenant_suspended'],
    });
    // Must NOT un-expire enrollment keys.
    expect(updateLog.some((u) => u.table === enrollmentKeys)).toBe(false);
    expect(result.agentTokensRestored).toBe(1);
  });

  it('restorePartnerTenantAccess clears tenant-suspended tokens across partner orgs', async () => {
    queueSelect([{ id: 'org-1' }, { id: 'org-2' }]);
    returningByTable.set(devices, [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }]);

    const result = await restorePartnerTenantAccess('partner-1');

    expect(updateLog.some((u) => u.table === devices)).toBe(true);
    expect(result.agentTokensRestored).toBe(3);
  });

  it('archive suspension and lift round-trip only the org_archived reason tag', async () => {
    returningByTable.set(devices, [{ id: 'd1' }]);

    const suspended = await suspendOrganizationTenantAccessReversibly('org-1');
    const lifted = await liftArchiveSuspension('org-1');

    const deviceUpdates = updateLog.filter((u) => u.table === devices);
    expect(deviceUpdates).toHaveLength(2);

    const [suspend, lift] = deviceUpdates;
    expect(suspend!.values.agentTokenSuspendedAt).toBeInstanceOf(Date);
    expect(suspend!.values.agentTokenSuspendedReason).toBe(ARCHIVE_SUSPENDED_TOKEN_REASON);
    expect(andClauses(suspend!.where)).toContainEqual({
      inArray: ['devices.orgId', ['org-1']],
    });
    expect(andClauses(suspend!.where)).toContainEqual({
      isNull: 'devices.agentTokenSuspendedAt',
    });

    expect(lift!.values).toEqual({
      agentTokenSuspendedAt: null,
      agentTokenSuspendedReason: null,
    });
    expect(andClauses(lift!.where)).toContainEqual({
      inArray: ['devices.orgId', ['org-1']],
    });
    expect(andClauses(lift!.where)).toContainEqual({
      eq: ['devices.agentTokenSuspendedReason', ARCHIVE_SUSPENDED_TOKEN_REASON],
    });

    expect(updateLog.some((u) => u.table === apiKeys)).toBe(false);
    expect(updateLog.some((u) => u.table === enrollmentKeys)).toBe(false);
    expect(suspended.agentTokensSuspended).toBe(1);
    expect(lifted.agentTokensRestored).toBe(1);
  });

  // Review fix I-3: archive must not take OWNERSHIP of a suspension it did not
  // create. It used to re-tag `tenant_suspended` rows to `org_archived`, and
  // `liftArchiveSuspension` then cleared them on restore — so archive→restore
  // was a two-call fleet un-suspension for an org suspended for non-payment or
  // abuse, with the status column overwritten too. Now it only claims devices
  // that nothing else has suspended.
  it('archive suspension claims ONLY unsuspended devices — no reason tag is re-tagged', async () => {
    await suspendOrganizationTenantAccessReversibly('org-1');

    const suspend = updateLog.find((u) => u.table === devices)!;
    const where = JSON.stringify(suspend.where);
    expect(where).toContain('agentTokenSuspendedAt');
    expect(where).not.toContain('tenant_suspended');
    expect(where).not.toContain('cross_tenant_probe');
    expect(where).not.toContain('cross-tenant-probe');
  });

  it('archive suspend/lift reuse an ambient system transaction instead of opening a second connection', async () => {
    getCurrentDbAccessContextMock.mockReturnValue({ scope: 'system' });

    await suspendOrganizationTenantAccessReversibly('org-1');
    await liftArchiveSuspension('org-1');

    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  // #2774 — the offboarding drain must lock users out WITHOUT suspending
  // agent tokens, or the queued self_uninstall is undeliverable by
  // construction (the exact bug the drain state exists to fix).
  describe('agentChannel: drain', () => {
    it('revokeOrganizationTenantAccess keeps agent tokens but expires enrollment keys', async () => {
      queueSelect([{ userId: 'u1' }]); // organizationUsers

      const result = await revokeOrganizationTenantAccess('org-1', { agentChannel: 'drain' });

      // No devices UPDATE at all: never a suspend (agent tokens must stay valid
      // for the drain window), and the #2785 unsuspend is the queue step's
      // (liftSupersededTenantSuspensionsForDrain), not the revocation's.
      expect(updateLog.filter((u) => u.table === devices)).toHaveLength(0);
      // Enrollment keys still expire — no NEW devices during a drain.
      expect(updateLog.some((u) => u.table === enrollmentKeys)).toBe(true);
      expect(invalidateAgentTenantCache).toHaveBeenCalledWith(['org-1']);
      expect(result.agentTokensSuspended).toBe(0);
      expect(result.enrollmentKeysInvalidated).toBe(1);
    });

    it('drain mode still severs live WS sockets (interactive channel must not survive)', async () => {
      queueSelect([{ userId: 'u1' }]); // organizationUsers
      queueSelect([{ agentId: 'agent-live' }]); // devices in org

      await revokeOrganizationTenantAccess('org-1', { agentChannel: 'drain' });
      await deferred.settle();

      expect(evictRequestsOf()).toEqual([{ agentId: 'agent-live', code: 4001, reason: 'Tenant offboarding' }]);
    });

    it('revokePartnerTenantAccess drain mode keeps agent tokens across partner orgs', async () => {
      queueSelect([{ id: 'org-1' }, { id: 'org-2' }]); // organizations under partner
      queueSelect([{ userId: 'pu1' }]); // partnerUsers
      queueSelect([{ userId: 'ou1' }]); // org memberships

      const result = await revokePartnerTenantAccess('partner-1', { agentChannel: 'drain' });

      expect(updateLog.filter((u) => u.table === devices)).toHaveLength(0);
      expect(updateLog.some((u) => u.table === enrollmentKeys)).toBe(true);
      expect(result.agentTokensSuspended).toBe(0);
    });

    // #2785 — entering the drain from suspended/churned. agentAuthMiddleware
    // 401s on devices.agentTokenSuspendedAt BEFORE it reaches the drain
    // narrowing, so a drain that leaves a prior sever's suspension in place
    // queues self_uninstalls that can never be delivered. The lift belongs to
    // the drain's queue step, which runs it only once the tenant is
    // offboarding; the revocation, which runs before the status write, lifts
    // nothing.
    describe('#2785 supersedes a prior token suspension', () => {
      it('the drain revocation lifts no suspension', async () => {
        queueSelect([{ userId: 'u1' }]); // organizationUsers
        returningByTable.set(devices, [{ id: 'd1' }]);

        await revokeOrganizationTenantAccess('org-1', { agentChannel: 'drain' });

        expect(updateLog.some((u) => u.table === devices)).toBe(false);
      });

      it('clears the tenant-suspension so the queued self_uninstall is deliverable', async () => {
        returningByTable.set(devices, [{ id: 'd1' }, { id: 'd2' }]);

        const result = await liftSupersededTenantSuspensionsForDrain(['org-1']);

        expect(result.agentTokensRestored).toBe(2);
        const deviceUpdate = updateLog.find((u) => u.table === devices)!;
        expect(deviceUpdate.values.agentTokenSuspendedAt).toBeNull();
        expect(deviceUpdate.values.agentTokenSuspendedReason).toBeNull();
      });

      it('scopes the unsuspend to the draining orgs AND the tenant_suspended reason tag', async () => {
        await liftSupersededTenantSuspensionsForDrain(['org-1']);

        const deviceUpdate = updateLog.find((u) => u.table === devices)!;
        const clauses = andClauses(deviceUpdate.where);
        // Tenant isolation: only the orgs being drained.
        expect(clauses).toContainEqual({ inArray: ['devices.orgId', ['org-1']] });
        // Reason-tag isolation: a cross-tenant-probe (or any other) suspension
        // must survive the transition. Dropping this predicate would turn the
        // drain into a fleet-wide unsuspend — assert it explicitly.
        expect(clauses).toContainEqual({
          eq: ['devices.agentTokenSuspendedReason', 'tenant_suspended'],
        });
        // ...and the UPDATE writes nothing beyond lifting the suspension.
        expect(Object.keys(deviceUpdate.values).sort()).toEqual([
          'agentTokenSuspendedAt',
          'agentTokenSuspendedReason',
        ]);
      });

      it('never writes a suspension timestamp in drain mode', async () => {
        await liftSupersededTenantSuspensionsForDrain(['org-1']);

        expect(updateLog.filter((u) => u.table === devices)).toHaveLength(1);
        for (const update of updateLog.filter((u) => u.table === devices)) {
          expect(update.values.agentTokenSuspendedAt).toBeNull();
          expect(update.values.agentTokenSuspendedReason).toBeNull();
        }
      });

      it('evicts after the unsuspend commits, then drops the tenant cache once more', async () => {
        const order: string[] = [];
        deferred.held = true;
        queueSelect([{ agentId: 'agent-live' }]); // devices in org (socket sweep)
        // ...Once variants so these implementations can't leak into later tests
        // (vi.clearAllMocks in beforeEach clears calls, not implementations).
        vi.mocked(evictAgentSockets).mockImplementationOnce(async (requests) => {
          order.push('evict');
          return new Map(requests.map((r) => [r.agentId, { status: 'queued' }]));
        });
        const recordInvalidate = async () => {
          order.push('invalidate');
        };
        vi.mocked(invalidateAgentTenantCache)
          .mockImplementationOnce(recordInvalidate)
          .mockImplementationOnce(recordInvalidate);
        const baseUpdate = vi.mocked(db.update).getMockImplementation()!;
        vi.mocked(db.update).mockImplementation((table: any) => {
          if (table === devices) order.push('unsuspend');
          return baseUpdate(table);
        });

        await liftSupersededTenantSuspensionsForDrain(['org-1']);
        order.push('commit');
        deferred.commit();
        await deferred.settle();

        // The sever reads leases only once the unsuspend (and whatever else the
        // transaction wrote: the status, the queued uninstalls) is committed,
        // so it closes every socket that exists by then, reconnects included.
        // The cache drop that follows it is the LAST write: in drain mode the
        // cache IS the narrowing gate.
        expect(order).toEqual(['invalidate', 'unsuspend', 'commit', 'evict', 'invalidate']);
      });

      it('partner drain lifts suspensions across every org under the partner', async () => {
        await liftSupersededTenantSuspensionsForDrain(['org-1', 'org-2']);

        const clauses = andClauses(updateLog.find((u) => u.table === devices)!.where);
        expect(clauses).toContainEqual({ inArray: ['devices.orgId', ['org-1', 'org-2']] });
        expect(clauses).toContainEqual({
          eq: ['devices.agentTokenSuspendedReason', 'tenant_suspended'],
        });
      });

      it('drain with no orgs under the partner touches no devices', async () => {
        queueSelect([]); // organizations under partner
        queueSelect([{ userId: 'pu1' }]); // partnerUsers

        await revokePartnerTenantAccess('partner-1', { agentChannel: 'drain' });
        await liftSupersededTenantSuspensionsForDrain([]);

        expect(updateLog.some((u) => u.table === devices)).toBe(false);
      });
    });
  });

  describe('closeAgentConnectionsForInactivePartner', () => {
    it('closes the connections of every organization under the partner and clears each cached tenant check', async () => {
      queueSelect([{ id: 'org-1' }, { id: 'org-2' }, { id: 'org-3' }]); // organizations under the partner
      queueSelect([{ agentId: 'a-1' }, { agentId: 'a-2' }, { agentId: null }]); // their devices

      await closeAgentConnectionsForInactivePartner('partner-1');
      await deferred.settle();

      expect(evictAgentSockets).toHaveBeenCalledTimes(1);
      expect(evictAgentSockets).toHaveBeenCalledWith(
        [
          { agentId: 'a-1', code: 4001, reason: 'Tenant suspended' },
          { agentId: 'a-2', code: 4001, reason: 'Tenant suspended' },
        ],
        { awaitAck: false },
      );
      // Before the eviction and once more after it.
      expect(invalidateAgentTenantCache).toHaveBeenCalledTimes(2);
      for (const [orgIds] of vi.mocked(invalidateAgentTenantCache).mock.calls) {
        expect(orgIds).toEqual(['org-1', 'org-2', 'org-3']);
      }
    });

    it('reads the devices of exactly the partner\'s organizations', async () => {
      queueSelect([{ id: 'org-1' }, { id: 'org-2' }]);
      const deviceWhere = vi.fn().mockResolvedValue([{ agentId: 'a-1' }]);
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn(() => ({ where: deviceWhere })) } as any);

      await closeAgentConnectionsForInactivePartner('partner-1');
      await deferred.settle();

      expect(andClauses(deviceWhere.mock.calls[0]![0])).toContainEqual({ inArray: ['devices.orgId', ['org-1', 'org-2']] });
    });

    it('changes no credential: agent tokens and enrollment keys are left alone', async () => {
      queueSelect([{ id: 'org-1' }]);
      queueSelect([{ agentId: 'a-1' }]);

      await closeAgentConnectionsForInactivePartner('partner-1');
      await deferred.settle();

      expect(db.update).not.toHaveBeenCalled();
      expect(updateLog).toHaveLength(0);
    });

    it('inside a held context the eviction and the second cache clear wait for the commit', async () => {
      deferred.held = true;
      getCurrentDbAccessContextMock.mockReturnValue({ scope: 'system' });
      queueSelect([{ id: 'org-1' }]);
      queueSelect([{ agentId: 'a-1' }]);

      await closeAgentConnectionsForInactivePartner('partner-1');
      await deferred.settle();
      expect(invalidateAgentTenantCache).toHaveBeenCalledTimes(1);
      expect(evictAgentSockets).not.toHaveBeenCalled();
      // The ambient system context is reused, not a second connection.
      expect(runOutsideDbContext).not.toHaveBeenCalled();

      deferred.commit();
      await deferred.settle();
      expect(evictAgentSockets).toHaveBeenCalledTimes(1);
      expect(invalidateAgentTenantCache).toHaveBeenCalledTimes(2);
    });

    it('a rollback closes nothing', async () => {
      deferred.held = true;
      getCurrentDbAccessContextMock.mockReturnValue({ scope: 'system' });
      queueSelect([{ id: 'org-1' }]);
      queueSelect([{ agentId: 'a-1' }]);

      await closeAgentConnectionsForInactivePartner('partner-1');
      deferred.rollback();
      await deferred.settle();

      expect(evictAgentSockets).not.toHaveBeenCalled();
    });

    it('a partner with no organizations: one read, no device read, no cache key, no eviction', async () => {
      queueSelect([]);

      await closeAgentConnectionsForInactivePartner('partner-empty');
      await deferred.settle();

      expect(db.select).toHaveBeenCalledTimes(1);
      expect(invalidateAgentTenantCache).not.toHaveBeenCalled();
      expect(evictAgentSockets).not.toHaveBeenCalled();
    });

    it('a partner with many organizations: two reads, one eviction call, one key per organization per clear', async () => {
      const orgs = Array.from({ length: 1_000 }, (_, i) => ({ id: `org-${i}` }));
      const agents = Array.from({ length: 5_000 }, (_, i) => ({ agentId: `agent-${i}` }));
      queueSelect(orgs);
      queueSelect(agents);

      await closeAgentConnectionsForInactivePartner('partner-big');
      await deferred.settle();

      expect(db.select).toHaveBeenCalledTimes(2);
      expect(evictAgentSockets).toHaveBeenCalledTimes(1);
      expect(evictRequestsOf()).toHaveLength(5_000);
      expect(invalidateAgentTenantCache).toHaveBeenCalledTimes(2);
      for (const [orgIds] of vi.mocked(invalidateAgentTenantCache).mock.calls) {
        expect(orgIds).toHaveLength(1_000);
      }
    });

    it('a failed organization read is reported and never fails the caller', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({ where: vi.fn().mockRejectedValue(new Error('statement timeout')) })),
      } as any);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(closeAgentConnectionsForInactivePartner('partner-1')).resolves.toBeUndefined();
      await deferred.settle();

      expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'statement timeout' }));
      expect(evictAgentSockets).not.toHaveBeenCalled();
      error.mockRestore();
    });
  });
});

describe('tenantLifecycle — one lock order with the org merge', () => {
  // The merge locks the loser's enrollment keys, then its devices, then walks
  // OAuth rows, installer tokens and enrollment keys, and API keys, in that
  // order (orgMerge.ts Phase B). A revocation that took any two of them the
  // other way round could deadlock with it.
  beforeEach(() => {
    vi.clearAllMocks();
    deferred.reset();
    getCurrentDbAccessContextMock.mockReturnValue(undefined);
    setupUpdate();
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })),
    } as any);
  });

  it('a partner suspension takes the enrollment-key lock, devices, OAuth, tokens and keys, then API keys', async () => {
    queueSelect([{ id: 'org-1' }, { id: 'org-2' }]);
    queueSelect([{ userId: 'pu1' }]);
    queueSelect([{ userId: 'ou1' }]);

    await revokePartnerTenantAccess('partner-1');

    expect(lockLog).toEqual(['enrollment key lock', 'devices', 'oauth', 'tokens and keys', 'api keys']);
  });

  it('an org suspension or delete takes them in the same order', async () => {
    queueSelect([{ userId: 'u1' }]);

    await revokeOrganizationTenantAccess('org-1');

    expect(lockLog).toEqual(['enrollment key lock', 'devices', 'oauth', 'tokens and keys', 'api keys']);
  });

  it('an offboarding drain takes them in the same order, and no device', async () => {
    queueSelect([{ userId: 'u1' }]);

    await revokeOrganizationTenantAccess('org-1', { agentChannel: 'drain' });

    expect(lockLog).toEqual(['enrollment key lock', 'oauth', 'tokens and keys', 'api keys']);
  });

  it('the deferred sever locks the keys before the devices; the drain entry locks no device', async () => {
    const { severAgentCredentialsForOrgIds } = await import('./tenantLifecycle');
    await severAgentCredentialsForOrgIds(['org-1']);
    expect(lockLog).toEqual(['enrollment key lock', 'devices', 'tokens and keys']);

    lockLog.length = 0;
    await prepareAgentDrainForOrgIds(['org-1']);
    expect(lockLog).toEqual(['enrollment key lock', 'tokens and keys']);
  });

  it('an archive drain that keeps the keys takes no key lock', async () => {
    await prepareAgentDrainForOrgIds(['org-1'], { preserveEnrollmentKeys: true });
    expect(lockLog).toEqual([]);
  });

  it('the drain\'s lift of superseded suspensions locks only devices', async () => {
    await liftSupersededTenantSuspensionsForDrain(['org-1']);
    expect(lockLog).toEqual(['devices']);
  });
});

describe('tenantLifecycle — an org status change revokes and writes the status in one transaction', () => {
  const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

  // A transaction double: post-commit work waits for the callback to return
  // and is dropped when it throws, as in db/index.ts.
  function transactional() {
    vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn: () => Promise<unknown>) => {
      deferred.held = true;
      lockLog.push('begin');
      try {
        const result = await fn();
        lockLog.push('commit');
        deferred.commit();
        return result;
      } catch (err) {
        lockLog.push('rollback');
        deferred.rollback();
        throw err;
      } finally {
        deferred.held = false;
      }
    });
  }

  // The org-row lock statement: select().from().where().limit().for(mode).
  function queueOrgRowLock() {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => ({
            for: vi.fn(async (mode: string) => { lockLog.push(`organization row ${mode}`); return [{ id: 'org-1' }]; }),
          })),
        })),
      })),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    deferred.reset();
    getCurrentDbAccessContextMock.mockReturnValue(undefined);
    setupUpdate();
    // The sever's device read finds one live agent.
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({ where: vi.fn().mockResolvedValue([{ agentId: 'agent-1' }]) })),
    } as any);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    transactional();
  });

  afterEach(() => {
    vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn: () => Promise<unknown>) => fn());
    // Drop any queued read a failed test left unconsumed.
    vi.mocked(db.select).mockReset();
  });

  it('locks the org row, revokes in lock order, then writes the status, before one commit', async () => {
    queueOrgRowLock();
    queueSelect([{ userId: 'u1' }]); // organizationUsers

    const result = await revokeOrganizationTenantAccessAroundStatusChange('org-1', async () => {
      lockLog.push('status write');
      return { id: 'org-1', status: 'suspended' };
    });

    expect(lockLog).toEqual([
      'begin',
      'organization row no key update',
      'enrollment key lock', 'devices', 'oauth', 'tokens and keys', 'api keys',
      'status write',
      'commit',
    ]);
    expect(result.statusChange).toEqual({ id: 'org-1', status: 'suspended' });
    expect(result.revocation).toMatchObject({ agentTokensSuspended: 2, apiKeysRevoked: 1 });
    // The live sockets are severed once the transaction has committed.
    await deferred.settle();
    expect(evictAgentSockets).toHaveBeenCalledTimes(1);
  });

  it('a status write that matches no row rolls the revocation back and severs nothing', async () => {
    queueOrgRowLock();
    queueSelect([{ userId: 'u1' }]);

    const result = await revokeOrganizationTenantAccessAroundStatusChange('org-1', async () => undefined);

    expect(result).toEqual({ statusChange: undefined, revocation: null });
    expect(lockLog.at(-1)).toBe('rollback');
    await deferred.settle();
    expect(evictAgentSockets).not.toHaveBeenCalled();
  });

  it('a status write that fails rolls the revocation back and fails the call', async () => {
    queueOrgRowLock();
    queueSelect([{ userId: 'u1' }]);

    await expect(revokeOrganizationTenantAccessAroundStatusChange('org-1', async () => {
      throw new Error('status write failed');
    })).rejects.toThrow('status write failed');

    expect(lockLog.at(-1)).toBe('rollback');
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
    await deferred.settle();
    expect(evictAgentSockets).not.toHaveBeenCalled();
  });

  // User sessions are revoked in Redis, which a rollback cannot undo: they
  // are revoked only once the status write has matched its row.
  it('revokes the members\' sessions after the status write, not before it', async () => {
    queueOrgRowLock();
    queueSelect([{ userId: 'u1' }]);
    vi.mocked(revokeAllUserTokens).mockImplementationOnce(async () => { lockLog.push('user sessions'); });

    const result = await revokeOrganizationTenantAccessAroundStatusChange('org-1', async () => {
      lockLog.push('status write');
      return { id: 'org-1', status: 'suspended' };
    });

    expect(revokeAllUserTokens).toHaveBeenCalledTimes(1);
    expect(revokeAllUserTokens).toHaveBeenCalledWith('u1');
    expect(lockLog.indexOf('user sessions')).toBeGreaterThan(lockLog.indexOf('status write'));
    expect(lockLog.indexOf('user sessions')).toBeLessThan(lockLog.indexOf('commit'));
    expect(result.revocation).toMatchObject({ userSessionsRevoked: 1 });
  });

  it('a status write that matches no row revokes no member session', async () => {
    queueOrgRowLock();
    queueSelect([{ userId: 'u1' }]);

    const result = await revokeOrganizationTenantAccessAroundStatusChange('org-1', async () => undefined);

    expect(result).toEqual({ statusChange: undefined, revocation: null });
    expect(revokeAllUserTokens).not.toHaveBeenCalled();
  });

  it('a status write that fails revokes no member session', async () => {
    queueOrgRowLock();
    queueSelect([{ userId: 'u1' }]);

    await expect(revokeOrganizationTenantAccessAroundStatusChange('org-1', async () => {
      throw new Error('status write failed');
    })).rejects.toThrow('status write failed');

    expect(revokeAllUserTokens).not.toHaveBeenCalled();
  });

  it('runs the whole transaction again, status write included, after a lost lock race', async () => {
    // Every read of both attempts: the org-row lock, the member read, the sever's device read.
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn(() => Object.assign(Promise.resolve([]), {
          limit: () => ({ for: async (mode: string) => { lockLog.push(`organization row ${mode}`); return [{ id: 'org-1' }]; } }),
        })),
      })),
    } as any);
    const statusWrite = vi.fn()
      .mockRejectedValueOnce(deadlock())
      .mockResolvedValueOnce({ id: 'org-1', status: 'suspended' });

    const result = await revokeOrganizationTenantAccessAroundStatusChange('org-1', statusWrite);

    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(2);
    expect(statusWrite).toHaveBeenCalledTimes(2);
    expect(result.statusChange).toEqual({ id: 'org-1', status: 'suspended' });
    expect(lockLog.filter((entry) => entry === 'rollback' || entry === 'commit')).toEqual(['rollback', 'commit']);
  });
});

describe('tenantLifecycle — a revocation that loses a lock race', () => {
  const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

  beforeEach(() => {
    vi.clearAllMocks();
    deferred.reset();
    getCurrentDbAccessContextMock.mockReturnValue(undefined);
    setupUpdate();
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({ where: vi.fn().mockResolvedValue([]) })),
    } as any);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('runs the whole revocation again in a new transaction', async () => {
    vi.mocked(withSystemDbAccessContext).mockImplementationOnce(async () => { throw deadlock(); });

    const result = await revokePartnerTenantAccess('partner-1');

    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ apiKeysRevoked: 0, agentTokensSuspended: 0 });
  });

  it('fails, never reports success, after three lost races', async () => {
    vi.mocked(withSystemDbAccessContext).mockImplementation(async () => { throw deadlock(); });

    await expect(revokeOrganizationTenantAccess('org-1')).rejects.toMatchObject({ code: '40P01' });
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(3);
    vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn: () => Promise<unknown>) => fn());
  });

  it('bounds every lock wait of an attempt before the attempt reads anything', async () => {
    tightenLockTimeoutMock.mockClear();
    const { db } = await import('../db');
    vi.mocked(db.select).mockClear();

    await revokePartnerTenantAccess('partner-1');

    expect(tightenLockTimeoutMock).toHaveBeenCalledTimes(1);
    expect(tightenLockTimeoutMock).toHaveBeenCalledWith(db, 5_000);
    expect(tightenLockTimeoutMock.mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(db.select).mock.invocationCallOrder[0]!);
  });

  it('bounds the lock waits of a reactivation restore and runs it again after a lost race', async () => {
    tightenLockTimeoutMock.mockClear();
    const { db } = await import('../db');
    vi.mocked(db.update).mockClear();
    vi.mocked(withSystemDbAccessContext).mockImplementationOnce(async () => { throw deadlock(); });

    await restoreOrganizationTenantAccess('org-1');

    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(2);
    expect(tightenLockTimeoutMock).toHaveBeenCalledTimes(1);
    expect(tightenLockTimeoutMock).toHaveBeenCalledWith(db, 5_000);
    expect(tightenLockTimeoutMock.mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(db.update).mock.invocationCallOrder[0]!);
  });

  it('fails a partner restore after three lost races', async () => {
    vi.mocked(withSystemDbAccessContext).mockImplementation(async () => { throw deadlock(); });

    await expect(restorePartnerTenantAccess('partner-1')).rejects.toMatchObject({ code: '40P01' });
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(3);
    vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn: () => Promise<unknown>) => fn());
  });

  it('does not retry an error that is not a lost lock race', async () => {
    vi.mocked(withSystemDbAccessContext).mockImplementationOnce(async () => { throw new Error('boom'); });

    await expect(revokePartnerTenantAccess('partner-1')).rejects.toThrow('boom');
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
  });
});
