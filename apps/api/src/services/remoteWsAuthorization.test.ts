import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from './permissions';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const SITE_ID = '44444444-4444-4444-8444-444444444444';
const DEVICE_ID = '55555555-5555-4555-8555-555555555555';
const PARTNER_ID = '66666666-6666-4666-8666-666666666666';

const mocks = vi.hoisted(() => ({
  consumeWsTicket: vi.fn(),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  select: vi.fn(),
  checkRemoteAccess: vi.fn(async () => ({ allowed: true })),
  rateLimiter: vi.fn(async () => ({
    allowed: true,
    remaining: 9,
    resetAt: new Date(Date.now() + 60_000),
  })),
  getRedis: vi.fn((): unknown => ({ redis: true })),
  partnerTrustMode: vi.fn((): 'off' | 'enforce' => 'off'),
  evaluateCapability: vi.fn(async (): Promise<any> => ({ allow: true })),
  evaluateCapabilityContinuationForState: vi.fn((..._args: any[]): any => ({ allow: true })),
  unresolvedPartnerDecision: vi.fn(async () => ({ allow: false as const, code: 'TRUST_RESTRICTED' as const, capability: 'remote_control' as const, reason: 'unresolved' })),
  tightenStatementTimeout: vi.fn(async () => 0),
  checkVncConsentGate: vi.fn(async (): Promise<any> => ({ ok: true })),
  resolveRoleLineage: vi.fn(async (roleId: string): Promise<Array<{ id: string; name: string }>> => [{ id: roleId, name: 'role' }]),
  grantReadRoleIds: vi.fn<(roleIds: string[]) => void>(),
  agentMayStillReturnHere: vi.fn((_agentId: string) => false),
}));

vi.mock('./agentReconnectGrace', () => ({ agentMayStillReturnHere: mocks.agentMayStillReturnHere }));

// #9600: lineage-free by default; the grant read consumes the next queued
// select exactly as the old direct role_permissions read did.
vi.mock('./roleInheritance', () => ({
  resolveRoleLineage: (roleId: string) => mocks.resolveRoleLineage(roleId),
  // Mirrors the real fallback: no visible lineage reads the role's own rows.
  getRolePermissionGrants: async (roleId: string) => {
    const lineage = await mocks.resolveRoleLineage(roleId);
    mocks.grantReadRoleIds(lineage.length > 0 ? lineage.map((entry) => entry.id) : [roleId]);
    return mocks.select({}).from({}).innerJoin({}, {}).where({});
  },
}));

// `services/tokenRevocation` is intentionally left UNMOCKED (see below) so
// the credential-revocation tests exercise the real cutoff-comparison logic
// against a fake in-memory Redis, rather than a canned boolean that could
// mask a regression in what argument resolveRemoteWsLiveAuthority passes.
type FakeRevocationRedis = {
  get: (key: string) => Promise<string | null>;
  setex: (key: string, ttlSeconds: number, value: string) => Promise<'OK'>;
  multi: () => {
    setex: (key: string, ttlSeconds: number, value: string) => ReturnType<FakeRevocationRedis['multi']>;
    exec: () => Promise<unknown>;
  };
};

function createFakeRevocationRedis(): FakeRevocationRedis {
  const store = new Map<string, string>();
  const client: FakeRevocationRedis = {
    get: async (key) => (store.has(key) ? (store.get(key) as string) : null),
    setex: async (key, _ttlSeconds, value) => {
      store.set(key, value);
      return 'OK';
    },
    multi: () => {
      const pending: Array<() => void> = [];
      const chain = {
        setex: (key: string, _ttlSeconds: number, value: string) => {
          pending.push(() => store.set(key, value));
          return chain;
        },
        exec: async () => {
          pending.forEach((op) => op());
          return pending.map(() => [null, 'OK']);
        },
      };
      return chain;
    },
  };
  return client;
}

vi.mock('./remoteSessionAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./remoteSessionAuth')>();
  return { ...actual, consumeWsTicket: mocks.consumeWsTicket };
});

vi.mock('../db', () => ({
  db: { select: mocks.select },
  withSystemDbAccessContext: mocks.withSystemDbAccessContext,
  runOutsideDbContext: (fn: () => unknown) => fn(),
}));

vi.mock('./remoteAccessPolicy', () => ({
  checkRemoteAccess: mocks.checkRemoteAccess,
}));

vi.mock('./rate-limit', () => ({
  rateLimiter: mocks.rateLimiter,
}));

vi.mock('./redis', () => ({
  getRedis: mocks.getRedis,
}));

vi.mock('../config/partnerTrustMode', () => ({ partnerTrustMode: mocks.partnerTrustMode }));
vi.mock('./partnerTrust', () => ({
  evaluateCapability: mocks.evaluateCapability,
  evaluateCapabilityContinuationForState: mocks.evaluateCapabilityContinuationForState,
  unresolvedPartnerDecision: mocks.unresolvedPartnerDecision,
}));

vi.mock('../db/lockTimeout', () => ({
  tightenStatementTimeout: mocks.tightenStatementTimeout,
}));

vi.mock('../routes/remote/vncConsentGate', () => ({
  checkVncConsentGate: mocks.checkVncConsentGate,
}));

import {
  authorizeConsumedRemoteWsTicket,
  authorizeRemoteSessionContinuation,
  authorizeLiveRemoteSessionAccess,
  consumeRemoteWsUpgradeTicket,
  revalidateRemoteWsAuthority,
  revalidateRemoteWsAuthorityBounded,
  type ConsumedRemoteWsTicketContext,
} from './remoteWsAuthorization';
// Real implementation — see the FakeRevocationRedis note above.
import { revokeAllUserTokens } from './tokenRevocation';

function queryRows(rows: readonly unknown[]) {
  const whereResult = Promise.resolve(rows) as Promise<readonly unknown[]> & {
    limit: ReturnType<typeof vi.fn>;
  };
  whereResult.limit = vi.fn(async () => rows);
  const afterFrom: any = { where: vi.fn(() => whereResult) };
  afterFrom.innerJoin = vi.fn(() => afterFrom);
  return { from: vi.fn(() => afterFrom) };
}

function v2Ticket(kind: 'terminal' | 'desktop' | 'tunnel') {
  return {
    ok: true as const,
    sessionId: SESSION_ID,
    sessionType: kind,
    userId: USER_ID,
    expiresAt: Date.now() + 60_000,
    version: 2 as const,
    ticketJti: '77777777-7777-4777-8777-777777777777',
    mfaSatisfied: true,
  };
}

function consumed(kind: 'terminal' | 'desktop' | 'tunnel'): ConsumedRemoteWsTicketContext {
  return {
    sessionId: SESSION_ID,
    sessionType: kind,
    userId: USER_ID,
    ticketAssurance: { kind: 'mfa_v2', mfaSatisfied: true },
    ticketJti: '77777777-7777-4777-8777-777777777777',
  };
}

function installAuthorizationRows(input: {
  kind: 'terminal' | 'desktop' | 'tunnel';
  userId?: string;
  userStatus?: string;
  session?: null | Readonly<{
    userId?: string;
    status?: string;
    type?: string;
    errorMessage?: string | null;
    createdAt?: Date;
    /** `[auth_epoch, mfa_epoch]` recorded at creation; absent for a row without a record. */
    signIn?: readonly [number, number];
  }>;
  /** The live `[auth_epoch, mfa_epoch]` of the user. */
  epochs?: readonly [number, number];
  deviceStatus?: string;
  deviceOrgId?: string;
  siteIds?: readonly string[] | null;
  permissions?: ReadonlyArray<{ resource: string; action: string }>;
  orgMembership?: boolean;
  partnerOrgAccess?: 'all' | 'selected' | 'none';
  partnerOrgIds?: string[] | null;
  organizationPartnerId?: string;
  organizationStatus?: string;
  organizationDeletedAt?: Date | null;
  partnerStatus?: string;
  partnerDeletedAt?: Date | null;
  partnerTrustState?: 'trusted' | 'probation' | 'restricted';
}): void {
  const sessionType = input.kind === 'terminal'
    ? 'terminal'
    : input.kind === 'desktop'
      ? 'desktop'
      : 'vnc';
  const session = input.session === null
    ? null
    : {
        id: SESSION_ID,
        userId: input.session?.userId ?? input.userId ?? USER_ID,
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
        type: input.session?.type ?? sessionType,
        status: input.session?.status ?? 'active',
        errorMessage: input.session?.errorMessage ?? null,
        createdAt: input.session?.createdAt ?? new Date(),
        authEpochSnapshot: input.session?.signIn?.[0] ?? null,
        mfaEpochSnapshot: input.session?.signIn?.[1] ?? null,
      };
  const user = {
    id: input.userId ?? USER_ID,
    status: input.userStatus ?? 'active',
    partnerId: PARTNER_ID,
    authEpoch: input.epochs?.[0] ?? 1,
    mfaEpoch: input.epochs?.[1] ?? 1,
  };
  const sessionRows = session
    ? [{
        session,
        device: {
          id: DEVICE_ID,
          orgId: input.deviceOrgId ?? ORG_ID,
          siteId: SITE_ID,
          agentId: 'agent-1',
          status: input.deviceStatus ?? 'online',
        },
        // Only the desktop/terminal query joins the partner row; the tunnel
        // query selects the session and device alone.
        ...(input.kind === 'tunnel'
          ? {}
          : {
              partner: {
                id: PARTNER_ID,
                trustState: input.partnerTrustState ?? 'trusted',
                probationEnrollments: 0,
              },
            }),
      }]
    : [];
  const orgRows = input.orgMembership === false
    ? []
    : [{ roleId: 'org-role', siteIds: input.siteIds === undefined ? null : input.siteIds }];
  const partnerRows = [{
    roleId: 'partner-role',
    orgAccess: input.partnerOrgAccess ?? 'all',
    orgIds: input.partnerOrgIds ?? null,
  }];
  const permissions = input.permissions ?? [
    PERMISSIONS.REMOTE_ACCESS,
    ...(input.kind === 'tunnel' ? [PERMISSIONS.DEVICES_EXECUTE] : []),
  ];
  const owningPartnerRows = input.partnerDeletedAt
    ? []
    : [{
        id: input.organizationPartnerId ?? PARTNER_ID,
        status: input.partnerStatus ?? 'active',
        trustState: input.partnerTrustState ?? 'trusted',
        probationEnrollments: 0,
        deletedAt: null,
      }];

  mocks.select
    .mockReturnValueOnce(queryRows([user]))
    .mockReturnValueOnce(queryRows(sessionRows))
    .mockReturnValueOnce(queryRows([{
      id: ORG_ID,
      partnerId: input.organizationPartnerId ?? PARTNER_ID,
      status: input.organizationStatus ?? 'active',
      deletedAt: input.organizationDeletedAt ?? null,
    }]))
    .mockReturnValueOnce(queryRows(owningPartnerRows))
    .mockReturnValueOnce(queryRows(orgRows))
    .mockReturnValueOnce(queryRows(partnerRows))
    .mockReturnValueOnce(queryRows(permissions));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.select.mockReset();
  mocks.consumeWsTicket.mockResolvedValue(v2Ticket('terminal'));
  mocks.checkRemoteAccess.mockResolvedValue({ allowed: true });
  mocks.checkVncConsentGate.mockResolvedValue({ ok: true });
  mocks.rateLimiter.mockResolvedValue({
    allowed: true,
    remaining: 9,
    resetAt: new Date(Date.now() + 60_000),
  });
  // A fresh, empty fake store per test — the real isUserTokenRevoked reads
  // this and sees "nothing revoked" until a test calls revokeAllUserTokens
  // against it. All other tests in this file therefore run the REAL
  // revocation check on an empty store (equivalent to "not revoked"), not a
  // hardcoded mock.
  mocks.getRedis.mockReturnValue(createFakeRevocationRedis());
  mocks.partnerTrustMode.mockReturnValue('off');
  mocks.evaluateCapability.mockResolvedValue({ allow: true });
  mocks.evaluateCapabilityContinuationForState.mockReturnValue({ allow: true });
  mocks.tightenStatementTimeout.mockResolvedValue(0);
  mocks.agentMayStillReturnHere.mockReturnValue(false);
});

describe('V3 tickets (#13656 W3a1)', () => {
  const owner = { instanceId: 'i', connectionToken: 't', epoch: 7, slot: 'api-1' };

  it('carry the same MFA assurance as V2, refused when unassured', async () => {
    for (const mfaSatisfied of [true, false]) {
      mocks.consumeWsTicket.mockResolvedValueOnce({ ...v2Ticket('terminal'), version: 3, owner, mfaSatisfied });
      const result = await consumeRemoteWsUpgradeTicket({
        sessionId: SESSION_ID, expectedType: 'terminal', ticket: 'x', mode: 'pre_upgrade', caller: { ip: '', userAgent: '' },
      });
      expect(result).toEqual(mfaSatisfied
        ? { ok: true, ticket: { ...consumed('terminal'), owner } }
        : { ok: false, status: 403, reason: 'mfa_unassured' });
    }
  });

  it('answers 503, not 401, when the owner cannot prove itself yet: nothing is known to be wrong with the ticket', async () => {
    const intake = async (reason: string) => {
      mocks.consumeWsTicket.mockResolvedValueOnce({ ok: false, reason });
      return consumeRemoteWsUpgradeTicket({
        sessionId: SESSION_ID, expectedType: 'terminal', ticket: 'x', mode: 'pre_upgrade', caller: { ip: '', userAgent: '' },
      });
    };
    expect(await intake('owner_unavailable')).toEqual({ ok: false, status: 503, reason: 'authorization_unavailable' });
    for (const reason of ['owner_mismatch', 'generation_mismatch', 'not_sole_instance']) {
      expect(await intake(reason)).toEqual({ ok: false, status: 401, reason: 'ticket_invalid' });
    }
  });

  it('hand their owner through the live authorization to the route', async () => {
    installAuthorizationRows({ kind: 'terminal' });
    const result = await authorizeConsumedRemoteWsTicket({ ...consumed('terminal'), owner });
    expect(result).toMatchObject({ ok: true, context: { owner, agentId: expect.any(String) } });
  });
});

describe('consumeRemoteWsUpgradeTicket', () => {
  it('rejects missing and invalid tickets without entering system DB context', async () => {
    expect(await consumeRemoteWsUpgradeTicket({
      sessionId: SESSION_ID,
      expectedType: 'terminal',
      ticket: undefined,
      mode: 'pre_upgrade',
      caller: { ip: '203.0.113.1', userAgent: 'test' },
    })).toEqual({ ok: false, status: 401, reason: 'ticket_missing' });

    mocks.consumeWsTicket.mockResolvedValueOnce({ ok: false, reason: 'not_found' });
    expect(await consumeRemoteWsUpgradeTicket({
      sessionId: SESSION_ID,
      expectedType: 'terminal',
      ticket: 'invalid',
      mode: 'pre_upgrade',
      caller: { ip: '203.0.113.1', userAgent: 'test' },
    })).toEqual({ ok: false, status: 401, reason: 'ticket_invalid' });
    expect(mocks.withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  it('rejects ticket path, type, and session mismatches', async () => {
    for (const ticketResult of [
      { ...v2Ticket('desktop'), sessionType: 'tunnel-http' as const },
      { ...v2Ticket('desktop') },
      { ...v2Ticket('terminal'), sessionId: 'other-session' },
    ]) {
      mocks.consumeWsTicket.mockResolvedValueOnce(ticketResult);
      const result = await consumeRemoteWsUpgradeTicket({
        sessionId: SESSION_ID,
        expectedType: 'terminal',
        ticket: 'ticket',
        mode: 'pre_upgrade',
        caller: { ip: '203.0.113.1', userAgent: 'test' },
      });
      expect(result).toEqual({ ok: false, status: 401, reason: 'ticket_mismatch' });
    }
  });

  it('keeps V0/V1 distinct and accepts them only in post-upgrade', async () => {
    const compatibility = [
      {
        result: {
          ...v2Ticket('desktop'),
          version: 0 as const,
          ticketJti: null,
          mfaSatisfied: 'forged',
        },
        assurance: { kind: 'legacy_unversioned_v0' },
        jti: null,
      },
      {
        result: {
          ...v2Ticket('desktop'),
          version: 1 as const,
          ticketJti: 'legacy-jti',
          mfaSatisfied: undefined,
        },
        assurance: { kind: 'legacy_viewer_compatibility' },
        jti: 'legacy-jti',
      },
    ];

    for (const item of compatibility) {
      mocks.consumeWsTicket.mockResolvedValueOnce(item.result);
      const accepted = await consumeRemoteWsUpgradeTicket({
        sessionId: SESSION_ID,
        expectedType: 'desktop',
        ticket: 'ticket',
        mode: 'post_upgrade',
        caller: { ip: '203.0.113.1', userAgent: 'test' },
      });
      expect(accepted).toMatchObject({
        ok: true,
        ticket: {
          ticketAssurance: item.assurance,
          ticketJti: item.jti,
        },
      });
      if (accepted.ok) {
        expect(accepted.ticket.ticketAssurance).not.toHaveProperty('mfaSatisfied');
      }

      mocks.consumeWsTicket.mockResolvedValueOnce(item.result);
      expect(await consumeRemoteWsUpgradeTicket({
        sessionId: SESSION_ID,
        expectedType: 'desktop',
        ticket: 'ticket',
        mode: 'pre_upgrade',
        caller: { ip: '203.0.113.1', userAgent: 'test' },
      })).toEqual({
        ok: false,
        status: 403,
        reason: 'ticket_version_not_allowed',
      });
    }
  });

  it('requires true MFA on V2 and translates ticket-store failure to 503', async () => {
    mocks.consumeWsTicket.mockResolvedValueOnce({
      ...v2Ticket('terminal'),
      mfaSatisfied: false,
    });
    expect(await consumeRemoteWsUpgradeTicket({
      sessionId: SESSION_ID,
      expectedType: 'terminal',
      ticket: 'ticket',
      mode: 'post_upgrade',
      caller: { ip: '203.0.113.1', userAgent: 'test' },
    })).toEqual({ ok: false, status: 403, reason: 'mfa_unassured' });

    mocks.consumeWsTicket.mockRejectedValueOnce(new Error('redis down'));
    expect(await consumeRemoteWsUpgradeTicket({
      sessionId: SESSION_ID,
      expectedType: 'terminal',
      ticket: 'ticket',
      mode: 'pre_upgrade',
      caller: { ip: '203.0.113.1', userAgent: 'test' },
    })).toEqual({ ok: false, status: 503, reason: 'authorization_unavailable' });
  });
});

describe.each(['terminal', 'desktop', 'tunnel'] as const)(
  'authorizeConsumedRemoteWsTicket %s',
  (kind) => {
    it('returns the complete bounded live authorization context', async () => {
      installAuthorizationRows({ kind });
      const result = await authorizeConsumedRemoteWsTicket(consumed(kind));

      expect(result).toMatchObject({
        ok: true,
        context: {
          sessionId: SESSION_ID,
          sessionType: kind,
          userId: USER_ID,
          orgId: ORG_ID,
          siteId: SITE_ID,
          deviceId: DEVICE_ID,
          agentId: 'agent-1',
          permission: PERMISSIONS.REMOTE_ACCESS,
        },
      });
      expect(mocks.withSystemDbAccessContext).toHaveBeenCalledTimes(1);
      expect(mocks.rateLimiter).toHaveBeenCalledWith(
        mocks.getRedis.mock.results[0]?.value,
        `${kind}ws:conn:${USER_ID}`,
        10,
        60,
      );
    });

    it.each([
      ['user_inactive', { userStatus: 'disabled' }, 403],
      ['session_missing', { session: null }, 404],
      ['session_not_owned', { session: { userId: 'other-user' } }, 403],
      ['session_inactive', { session: { status: 'disconnected' } }, 403],
      ['site_denied', { siteIds: [] }, 403],
      ['permission_denied', { permissions: [] }, 403],
      ['device_offline', { deviceStatus: 'offline' }, 503],
    ] as const)('returns %s without side effects', async (reason, overrides, status) => {
      installAuthorizationRows({ kind, ...overrides });
      const result = await authorizeConsumedRemoteWsTicket(consumed(kind));
      expect(result).toEqual({ ok: false, reason, status });
      expect(mocks.rateLimiter).not.toHaveBeenCalled();
    });

    it('checks the grants of the member role\'s whole inheritance lineage (#9600)', async () => {
      mocks.resolveRoleLineage.mockResolvedValueOnce([
        { id: 'org-role', name: 'Child' },
        { id: 'org-parent-role', name: 'Parent' },
      ]);
      installAuthorizationRows({ kind });

      const result = await authorizeConsumedRemoteWsTicket(consumed(kind));

      expect(result).toMatchObject({ ok: true });
      expect(mocks.resolveRoleLineage).toHaveBeenCalledWith('org-role');
      expect(mocks.grantReadRoleIds).toHaveBeenCalledWith(['org-role', 'org-parent-role']);
    });

    it('rejects a session/device tenant mismatch from the system-scoped join', async () => {
      installAuthorizationRows({
        kind,
        deviceOrgId: '99999999-9999-4999-8999-999999999999',
      });

      expect(await authorizeConsumedRemoteWsTicket(consumed(kind))).toEqual({
        ok: false,
        status: 403,
        reason: 'session_not_owned',
      });
      expect(mocks.rateLimiter).not.toHaveBeenCalled();
    });

    it('fails closed for policy denial, rate limit, and database failure', async () => {
      installAuthorizationRows({ kind });
      mocks.checkRemoteAccess.mockResolvedValueOnce({ allowed: false });
      expect(await authorizeConsumedRemoteWsTicket(consumed(kind))).toEqual({
        ok: false,
        status: 403,
        reason: 'policy_denied',
      });

      installAuthorizationRows({ kind });
      mocks.rateLimiter.mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        resetAt: new Date(),
      });
      expect(await authorizeConsumedRemoteWsTicket(consumed(kind))).toEqual({
        ok: false,
        status: 429,
        reason: 'rate_limited',
      });

      mocks.select.mockImplementationOnce(() => {
        throw new Error('database down');
      });
      expect(await authorizeConsumedRemoteWsTicket(consumed(kind))).toEqual({
        ok: false,
        status: 503,
        reason: 'authorization_unavailable',
      });
    });
  },
);

describe('credential-change revocation (password reset/change, MFA factor change)', () => {
  it('denies a live session whose underlying session predates the revocation', async () => {
    const sessionCreatedAt = new Date(Date.now() - 60_000);
    installAuthorizationRows({ kind: 'desktop', session: { createdAt: sessionCreatedAt } });
    // Real revokeAllUserTokens, real fake-backed store: the revocation is
    // recorded as happening AFTER this session was created.
    await revokeAllUserTokens(USER_ID);

    const result = await authorizeConsumedRemoteWsTicket(consumed('desktop'));

    expect(result).toEqual({ ok: false, status: 403, reason: 'credential_revoked' });
    // No side effects past the credential check — matches every other
    // pre-rate-limit denial reason.
    expect(mocks.rateLimiter).not.toHaveBeenCalled();
  });

  it('allows a session created AFTER the revocation event — the 15-minute blanket marker must not over-block a brand-new legitimate session', async () => {
    // Revoke first, then "create" a session a moment later — exactly the
    // sequence a fresh login right after a password reset produces.
    await revokeAllUserTokens(USER_ID);
    const sessionCreatedAt = new Date(Date.now() + 2_000);
    installAuthorizationRows({ kind: 'desktop', session: { createdAt: sessionCreatedAt } });

    const result = await authorizeLiveRemoteSessionAccess({
      sessionId: SESSION_ID,
      sessionType: 'desktop',
      userId: USER_ID,
    });

    expect(result.ok).toBe(true);
  });

  it('denies a session created just before the revocation, in the same UTC second', async () => {
    // The revocation and the session creation land in the same wall-clock
    // second, with the session strictly earlier by 200ms. Second-truncated
    // comparisons collapse this ordering; the fix must not.
    vi.useFakeTimers();
    try {
      const revocationTime = new Date();
      revocationTime.setMilliseconds(900);
      const sessionCreatedAt = new Date(revocationTime.getTime() - 200);
      vi.setSystemTime(revocationTime);

      installAuthorizationRows({ kind: 'desktop', session: { createdAt: sessionCreatedAt } });
      await revokeAllUserTokens(USER_ID);

      const result = await authorizeConsumedRemoteWsTicket(consumed('desktop'));

      expect(result).toEqual({ ok: false, status: 403, reason: 'credential_revoked' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows a session created 1.5 seconds after the revocation', async () => {
    vi.useFakeTimers();
    try {
      const revocationTime = new Date();
      revocationTime.setMilliseconds(100);
      vi.setSystemTime(revocationTime);
      await revokeAllUserTokens(USER_ID);

      const sessionCreatedAt = new Date(revocationTime.getTime() + 1_500);
      installAuthorizationRows({ kind: 'desktop', session: { createdAt: sessionCreatedAt } });

      const result = await authorizeConsumedRemoteWsTicket(consumed('desktop'));

      expect(result.ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('denies the connect-code / continuation-mint boundary the same way as the periodic recheck', async () => {
    const sessionCreatedAt = new Date(Date.now() - 60_000);
    installAuthorizationRows({ kind: 'desktop', session: { createdAt: sessionCreatedAt } });
    await revokeAllUserTokens(USER_ID);

    const result = await authorizeLiveRemoteSessionAccess({
      sessionId: SESSION_ID,
      sessionType: 'desktop',
      userId: USER_ID,
    });

    expect(result).toEqual({ ok: false, status: 403, reason: 'credential_revoked' });
  });

  it('denies the periodic live-authority recheck once the marker is set for a pre-existing session', async () => {
    const sessionCreatedAt = new Date(Date.now() - 60_000);
    installAuthorizationRows({ kind: 'terminal', session: { createdAt: sessionCreatedAt } });
    await revokeAllUserTokens(USER_ID);

    await expect(revalidateRemoteWsAuthority(consumed('terminal'))).resolves.toEqual({
      ok: false,
      status: 403,
      reason: 'credential_revoked',
    });
  });

  it('control: an unrelated user whose credentials never changed keeps live authority', async () => {
    const OTHER_USER_ID = '88888888-8888-4888-8888-888888888888';
    const sessionCreatedAt = new Date(Date.now() - 60_000);
    // Revoke ONLY USER_ID against the shared fake store — OTHER_USER_ID's
    // key is never written.
    await revokeAllUserTokens(USER_ID);

    installAuthorizationRows({ kind: 'desktop', session: { createdAt: sessionCreatedAt } });
    const result = await authorizeLiveRemoteSessionAccess({
      sessionId: SESSION_ID,
      sessionType: 'desktop',
      userId: USER_ID,
    });
    expect(result).toEqual({ ok: false, status: 403, reason: 'credential_revoked' });

    mocks.select.mockReset();
    installAuthorizationRows({ kind: 'desktop', userId: OTHER_USER_ID, session: { createdAt: sessionCreatedAt } });
    const unaffected = await authorizeLiveRemoteSessionAccess({
      sessionId: SESSION_ID,
      sessionType: 'desktop',
      userId: OTHER_USER_ID,
    });
    expect(unaffected.ok).toBe(true);
  });
});

describe('the sign-in recorded on the session decides without Redis', () => {
  const redisAway = () => mocks.getRedis.mockReturnValue(null);
  const redisHangs = () => mocks.getRedis.mockReturnValue({ get: () => new Promise(() => undefined) });
  const live = (kind: 'terminal' | 'desktop') => revalidateRemoteWsAuthority(consumed(kind));
  const tunnel = () => authorizeRemoteSessionContinuation(
    consumed('tunnel'), [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE], 'live-recheck',
  );
  const ofKind = { terminal: () => live('terminal'), desktop: () => live('desktop'), tunnel };

  it.each(['terminal', 'desktop', 'tunnel'] as const)('%s: ends after a sign-out or a factor change although Redis has no record', async (kind) => {
    for (const epochs of [[6, 2], [5, 3]] as const) {
      mocks.select.mockReset();
      installAuthorizationRows({ kind, session: { signIn: [5, 2] }, epochs });
      await expect(ofKind[kind]()).resolves.toEqual({ ok: false, status: 403, reason: 'credential_revoked' });
    }
  });

  it.each(['terminal', 'desktop', 'tunnel'] as const)('%s: goes on while still signed in, with Redis away or not answering', async (kind) => {
    for (const outage of [redisAway, redisHangs]) {
      mocks.select.mockReset();
      outage();
      installAuthorizationRows({ kind, session: { signIn: [5, 2] }, epochs: [5, 2] });
      await expect(ofKind[kind]()).resolves.toMatchObject({ ok: true });
    }
  });

  it('still honours a cutoff that advanced no counter', async () => {
    installAuthorizationRows({
      kind: 'terminal', session: { signIn: [5, 2], createdAt: new Date(Date.now() - 60_000) }, epochs: [5, 2],
    });
    await revokeAllUserTokens(USER_ID);
    await expect(live('terminal')).resolves.toMatchObject({ ok: false, reason: 'credential_revoked' });
  });

  it('a session without a record gets no answer while the cutoff cannot be read', async () => {
    redisAway();
    installAuthorizationRows({ kind: 'terminal', epochs: [5, 2] });
    await expect(live('terminal')).resolves.toEqual({
      ok: false, status: 503, reason: 'authorization_unavailable',
    });
    // Admission refuses on the same missing answer.
    mocks.select.mockReset();
    installAuthorizationRows({ kind: 'terminal', epochs: [5, 2] });
    await expect(authorizeConsumedRemoteWsTicket(consumed('terminal'))).resolves.toMatchObject({ ok: false, status: 503 });
  });

  it('a policy that could not be read is a missing answer, not a refusal', async () => {
    installAuthorizationRows({ kind: 'terminal', session: { signIn: [5, 2] }, epochs: [5, 2] });
    mocks.checkRemoteAccess.mockResolvedValueOnce({ allowed: false, unverified: true } as never);
    await expect(live('terminal')).resolves.toEqual({
      ok: false, status: 503, reason: 'authorization_unavailable',
    });
  });
});

it('reuses the complete live boundary without charging a connection rate limit', async () => {
  installAuthorizationRows({ kind: 'desktop' });

  const result = await authorizeLiveRemoteSessionAccess({
    sessionId: SESSION_ID,
    sessionType: 'desktop',
    userId: USER_ID,
  });

  expect(result).toMatchObject({
    ok: true,
    user: { id: USER_ID, status: 'active' },
    session: { id: SESSION_ID, userId: USER_ID, deviceId: DEVICE_ID },
    device: { id: DEVICE_ID, orgId: ORG_ID, siteId: SITE_ID },
  });
  expect(mocks.rateLimiter).not.toHaveBeenCalled();
});

it('uses vncRelay for VNC tunnels and proxy for proxy tunnels', async () => {
  installAuthorizationRows({ kind: 'tunnel' });
  await authorizeConsumedRemoteWsTicket(consumed('tunnel'));
  expect(mocks.checkRemoteAccess).toHaveBeenLastCalledWith(DEVICE_ID, 'vncRelay');

  installAuthorizationRows({ kind: 'tunnel', session: { type: 'proxy' } });
  await authorizeConsumedRemoteWsTicket(consumed('tunnel'));
  expect(mocks.checkRemoteAccess).toHaveBeenLastCalledWith(DEVICE_ID, 'proxy');
});

describe('VNC tunnels on devices that require consent', () => {
  it('denies VNC admission, continuation and live revalidation when the prompt mode is consent', async () => {
    mocks.checkVncConsentGate.mockResolvedValue({
      ok: false, status: 409, body: { error: 'consent', code: 'CONSENT_REQUIRED_TRANSPORT_UNAVAILABLE' },
    });
    const denial = { ok: false, status: 403, reason: 'consent_required' };

    installAuthorizationRows({ kind: 'tunnel' });
    expect(await authorizeConsumedRemoteWsTicket(consumed('tunnel'))).toEqual(denial);
    installAuthorizationRows({ kind: 'tunnel' });
    expect(await authorizeRemoteSessionContinuation(consumed('tunnel'), [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE])).toEqual(denial);
    installAuthorizationRows({ kind: 'tunnel' });
    expect(await revalidateRemoteWsAuthority(consumed('tunnel'))).toEqual(denial);
    expect(mocks.checkVncConsentGate).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('denies with prompt_policy_unavailable when the prompt policy cannot be read', async () => {
    mocks.checkVncConsentGate.mockResolvedValue({
      ok: false, status: 503, body: { error: 'unavailable', code: 'REMOTE_PROMPT_POLICY_UNAVAILABLE' },
    });
    installAuthorizationRows({ kind: 'tunnel' });
    expect(await authorizeConsumedRemoteWsTicket(consumed('tunnel'))).toEqual({
      ok: false, status: 503, reason: 'prompt_policy_unavailable',
    });
  });

  it('does not consult the consent gate for proxy tunnels, desktop or terminal sessions', async () => {
    mocks.checkVncConsentGate.mockResolvedValue({
      ok: false, status: 409, body: { error: 'consent', code: 'CONSENT_REQUIRED_TRANSPORT_UNAVAILABLE' },
    });
    installAuthorizationRows({ kind: 'tunnel', session: { type: 'proxy' } });
    expect((await authorizeConsumedRemoteWsTicket(consumed('tunnel'))).ok).toBe(true);
    installAuthorizationRows({ kind: 'desktop' });
    expect((await authorizeConsumedRemoteWsTicket(consumed('desktop'))).ok).toBe(true);
    installAuthorizationRows({ kind: 'terminal' });
    expect((await authorizeConsumedRemoteWsTicket(consumed('terminal'))).ok).toBe(true);
    expect(mocks.checkVncConsentGate).not.toHaveBeenCalled();
  });
});

describe('live WebSocket authority', () => {
  it('allows the unchanged live subject without consuming admission rate limit', async () => {
    installAuthorizationRows({ kind: 'desktop' });
    await expect(revalidateRemoteWsAuthority(consumed('desktop'))).resolves.toEqual({ ok: true });
    expect(mocks.rateLimiter).not.toHaveBeenCalled();
  });

  it.each([
    ['user_inactive', { userStatus: 'disabled' }],
    ['session_not_owned', { orgMembership: false, partnerOrgAccess: 'none' }],
    ['site_denied', { siteIds: [] }],
    ['permission_denied', { permissions: [] }],
    ['device_offline', { deviceStatus: 'offline' }],
  ] as const)('denies %s without consuming admission rate limit', async (reason, overrides) => {
    installAuthorizationRows({ kind: 'terminal', ...overrides });
    await expect(revalidateRemoteWsAuthority(consumed('terminal'))).resolves.toMatchObject({ ok: false, reason });
    expect(mocks.rateLimiter).not.toHaveBeenCalled();
  });

  it('bypasses the policy cache and enforces current partner trust', async () => {
    installAuthorizationRows({ kind: 'desktop' });
    mocks.partnerTrustMode.mockReturnValue('enforce');
    mocks.evaluateCapabilityContinuationForState.mockReturnValueOnce({
      allow: false, code: 'TRUST_RESTRICTED', capability: 'remote_control', reason: 'restricted',
    });
    await expect(revalidateRemoteWsAuthority(consumed('desktop'))).resolves.toEqual({
      ok: false, status: 403, reason: 'partner_trust_denied',
    });
    expect(mocks.checkRemoteAccess).toHaveBeenCalledWith(DEVICE_ID, 'webrtcDesktop', { bypassCache: true });
    expect(mocks.rateLimiter).not.toHaveBeenCalled();
  });

  it('repeated continuation checks never replay admission trust side effects', async () => {
    installAuthorizationRows({ kind: 'desktop' });
    mocks.partnerTrustMode.mockReturnValue('enforce');
    await expect(revalidateRemoteWsAuthority(consumed('desktop'))).resolves.toEqual({ ok: true });
    installAuthorizationRows({ kind: 'desktop' });
    await expect(revalidateRemoteWsAuthority(consumed('desktop'))).resolves.toEqual({ ok: true });

    expect(mocks.evaluateCapabilityContinuationForState).toHaveBeenCalledTimes(2);
    expect(mocks.evaluateCapability).not.toHaveBeenCalled();
    expect(mocks.tightenStatementTimeout).toHaveBeenCalledTimes(2);
  });

  it('fails closed when the freshly resolved remote policy is disabled', async () => {
    installAuthorizationRows({ kind: 'terminal' });
    mocks.checkRemoteAccess.mockResolvedValueOnce({ allowed: false });
    await expect(revalidateRemoteWsAuthority(consumed('terminal'))).resolves.toEqual({
      ok: false, status: 403, reason: 'policy_denied',
    });
    expect(mocks.checkRemoteAccess).toHaveBeenCalledWith(DEVICE_ID, 'remoteTools', { bypassCache: true });
  });

  it('ends a live session once its device is parked in a holding org (the canonical check answers)', async () => {
    for (const kind of ['terminal', 'desktop'] as const) {
      installAuthorizationRows({ kind });
      mocks.checkRemoteAccess.mockResolvedValueOnce({
        allowed: false, code: 'DEVICE_PENDING_ASSIGNMENT', reason: 'waiting to be assigned',
      } as { allowed: boolean });
      await expect(revalidateRemoteWsAuthority(consumed(kind))).resolves.toEqual({
        ok: false, status: 403, reason: 'policy_denied',
      });
      expect(mocks.checkRemoteAccess).toHaveBeenLastCalledWith(
        DEVICE_ID, kind === 'terminal' ? 'remoteTools' : 'webrtcDesktop', { bypassCache: true },
      );
    }
  });

  it('fails closed within the configured bound when DB resolution never settles', async () => {
    vi.useFakeTimers();
    mocks.withSystemDbAccessContext.mockImplementationOnce(async () => new Promise(() => undefined));
    const pending = revalidateRemoteWsAuthorityBounded(consumed('terminal'), 25);
    await vi.advanceTimersByTimeAsync(25);
    await expect(pending).resolves.toEqual({ ok: false, status: 503, reason: 'authorization_unavailable' });
    vi.useRealTimers();
  });
});
it.each([
  ['transferred', { organizationPartnerId: '99999999-9999-4999-8999-999999999999' }],
  ['inactive', { organizationStatus: 'churned' }],
  ['deleted', { organizationDeletedAt: new Date() }],
] as const)('denies partner continuation when the organization is %s', async (_case, override) => {
  installAuthorizationRows({ kind: 'tunnel', orgMembership: false, ...override });
  expect(await authorizeConsumedRemoteWsTicket(consumed('tunnel'))).toEqual({
    ok: false,
    status: 403,
    reason: 'session_not_owned',
  });
});

it.each([
  ['suspended', { partnerStatus: 'suspended' }],
  ['churned', { partnerStatus: 'churned' }],
  ['deleted', { partnerDeletedAt: new Date() }],
] as const)('denies continuation when the owning partner is %s', async (_case, override) => {
  installAuthorizationRows({ kind: 'tunnel', ...override });
  expect(await authorizeConsumedRemoteWsTicket(consumed('tunnel'))).toEqual({
    ok: false,
    status: 403,
    reason: 'session_not_owned',
  });
  expect(mocks.checkRemoteAccess).not.toHaveBeenCalled();
  expect(mocks.rateLimiter).not.toHaveBeenCalled();
});

it('denies tunnel WS admission after DEVICES_EXECUTE is revoked while preserving the desktop/terminal contract', async () => {
  installAuthorizationRows({
    kind: 'tunnel',
    permissions: [PERMISSIONS.REMOTE_ACCESS],
  });
  expect(await authorizeConsumedRemoteWsTicket(consumed('tunnel'))).toEqual({
    ok: false,
    status: 403,
    reason: 'permission_denied',
  });

  for (const kind of ['desktop', 'terminal'] as const) {
    installAuthorizationRows({ kind, permissions: [PERMISSIONS.REMOTE_ACCESS] });
    expect(await authorizeConsumedRemoteWsTicket(consumed(kind))).toMatchObject({ ok: true });
  }
});

it('requires every requested continuation permission without consuming a connection rate-limit slot', async () => {
  installAuthorizationRows({
    kind: 'tunnel',
    permissions: [PERMISSIONS.REMOTE_ACCESS],
  });

  expect(await authorizeRemoteSessionContinuation(
    { sessionId: SESSION_ID, sessionType: 'tunnel', userId: USER_ID },
    [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE],
  )).toEqual({ ok: false, status: 403, reason: 'permission_denied' });
  expect(mocks.rateLimiter).not.toHaveBeenCalled();

  installAuthorizationRows({
    kind: 'tunnel',
    permissions: [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE],
  });
  expect(await authorizeRemoteSessionContinuation(
    { sessionId: SESSION_ID, sessionType: 'tunnel', userId: USER_ID },
    [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE],
  )).toMatchObject({ ok: true, context: { sessionId: SESSION_ID, userId: USER_ID } });
  expect(mocks.rateLimiter).not.toHaveBeenCalled();
});


describe('read-only viewer failure diagnostics preserve live authority', () => {
  it.each(['failed', 'disconnected'] as const)('allows an authorized offline %s diagnostic without admitting a live connection', async (status) => {
    installAuthorizationRows({ kind: 'desktop', deviceStatus: 'offline', session: { status, errorMessage: 'capture stopped' } });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'), 'failure-diagnostics')).toMatchObject({ ok: true });
    expect(mocks.rateLimiter).not.toHaveBeenCalled();
  });

  it('keeps terminal sessions denied on the default live path', async () => {
    installAuthorizationRows({ kind: 'desktop', session: { status: 'failed', errorMessage: 'capture stopped' } });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'))).toEqual({ ok: false, status: 403, reason: 'session_inactive' });
  });

  // #6818: a consent refusal is readable once, for its recorded reason only.
  it('allows a denied row carrying a consent reason on the diagnostic path only', async () => {
    const denied = { status: 'denied', errorMessage: 'The user on the remote device declined the connection.' };
    installAuthorizationRows({ kind: 'desktop', session: denied });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'), 'failure-diagnostics')).toMatchObject({ ok: true });
    installAuthorizationRows({ kind: 'desktop', session: denied });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'))).toEqual({ ok: false, status: 403, reason: 'session_inactive' });
  });

  it('does not turn a denied row with no recorded reason into a diagnostic exception', async () => {
    installAuthorizationRows({ kind: 'desktop', session: { status: 'denied' } });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'), 'failure-diagnostics')).toEqual({ ok: false, status: 403, reason: 'session_inactive' });
  });

  it('does not turn an ordinary disconnected row into a diagnostic exception', async () => {
    installAuthorizationRows({ kind: 'desktop', session: { status: 'disconnected' } });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'), 'failure-diagnostics')).toEqual({ ok: false, status: 403, reason: 'session_inactive' });
  });

  it('still denies diagnostic reads after site authority is revoked', async () => {
    installAuthorizationRows({ kind: 'desktop', siteIds: [], session: { status: 'failed' } });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'), 'failure-diagnostics')).toEqual({ ok: false, status: 403, reason: 'site_denied' });
    expect(mocks.checkRemoteAccess).not.toHaveBeenCalled();
  });
});

describe('ending a session (#14991)', () => {
  it('does not need the device to be online, unlike every other live use', async () => {
    installAuthorizationRows({ kind: 'desktop', deviceStatus: 'offline' });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'), 'end')).toMatchObject({ ok: true });
    installAuthorizationRows({ kind: 'desktop', deviceStatus: 'offline' });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'))).toEqual({ ok: false, status: 503, reason: 'device_offline' });
  });

  it.each([
    ['user_inactive', { userStatus: 'disabled' }],
    ['session_not_owned', { session: { userId: 'other-user' } }],
    ['session_inactive', { session: { status: 'disconnected' } }],
    ['site_denied', { siteIds: [] }],
    ['permission_denied', { permissions: [] }],
  ] as const)('still refuses with %s', async (reason, overrides) => {
    installAuthorizationRows({ kind: 'desktop', deviceStatus: 'offline', ...overrides });
    expect(await authorizeLiveRemoteSessionAccess(consumed('desktop'), 'end')).toEqual({ ok: false, status: 403, reason });
  });
});

describe('a proxied page whose tunnel ended because its agent moved (#13656 W3b)', () => {
  const moved = { type: 'proxy', status: 'disconnected', errorMessage: 'agent_moved' };
  const ask = (mode?: 'ended-by-move') => authorizeRemoteSessionContinuation(consumed('tunnel'), [PERMISSIONS.REMOTE_ACCESS], ...(mode ? [mode] : []));
  const denied = (reason: string) => ({ ok: false, status: 403, reason });

  it('is recognised for a user who could still use it, also while the device is offline', async () => {
    installAuthorizationRows({ kind: 'tunnel', session: moved, deviceStatus: 'offline' });
    expect(await ask('ended-by-move')).toMatchObject({ ok: true });
  });

  it('is an ended session like any other on the live path', async () => {
    installAuthorizationRows({ kind: 'tunnel', session: moved });
    expect(await ask()).toEqual(denied('session_inactive'));
  });

  it.each([
    ['another reason', { session: { ...moved, errorMessage: null } }, 'session_inactive'],
    ['another user\'s tunnel', { session: { ...moved, userId: 'someone-else' } }, 'session_not_owned'],
    ['no membership any more', { session: moved, orgMembership: false, partnerOrgAccess: 'none' as const }, 'session_not_owned'],
    ['no access to the site any more', { session: moved, siteIds: [] }, 'site_denied'],
    ['no permission any more', { session: moved, permissions: [] }, 'permission_denied'],
    ['a suspended organization', { session: moved, organizationStatus: 'suspended' }, 'session_not_owned'],
  ])('%s is refused', async (_name, rows, reason) => {
    installAuthorizationRows({ kind: 'tunnel', ...rows });
    expect(await ask('ended-by-move')).toEqual(denied(reason));
  });

  it('a policy that now refuses the proxy is a refusal', async () => {
    installAuthorizationRows({ kind: 'tunnel', session: moved });
    mocks.checkRemoteAccess.mockResolvedValueOnce({ allowed: false });
    expect(await ask('ended-by-move')).toEqual(denied('policy_denied'));
  });
});

describe('tunnel sessions re-prove partner trust on every authorization', () => {
  // Emulates the real decision so the test proves which trust row is read:
  // anything but a trusted owning partner is refused.
  function decideFromRow() {
    mocks.evaluateCapabilityContinuationForState.mockImplementation(
      (_cap: unknown, _ctx: unknown, row: { trustState?: string } | null) => (
        row?.trustState === 'trusted'
          ? { allow: true }
          : { allow: false, code: 'TRUST_RESTRICTED', capability: 'remote_control', reason: 'restricted' }
      ),
    );
  }

  const TUNNEL_PERMISSIONS = [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE];
  const entryPoints = [
    // Per-request HTTP proxy, ticket and code mints, and viewer polls.
    ['continuation', () => authorizeRemoteSessionContinuation(consumed('tunnel'), TUNNEL_PERMISSIONS)],
    // Tunnel WebSocket admission.
    ['WebSocket ticket admission', () => authorizeConsumedRemoteWsTicket(consumed('tunnel'))],
    // Live WebSocket revalidation.
    ['live revalidation', () => revalidateRemoteWsAuthority(consumed('tunnel'))],
  ] as const;

  it.each(entryPoints)('refuses a tunnel %s once the owning partner is restricted', async (_name, call) => {
    mocks.partnerTrustMode.mockReturnValue('enforce');
    decideFromRow();
    installAuthorizationRows({ kind: 'tunnel', partnerTrustState: 'restricted' });

    expect(await call()).toEqual({ ok: false, status: 403, reason: 'partner_trust_denied' });
    expect(mocks.evaluateCapabilityContinuationForState).toHaveBeenCalledWith(
      'remote_control',
      expect.objectContaining({ partnerId: PARTNER_ID, deviceId: DEVICE_ID, orgId: ORG_ID, userId: USER_ID }),
      expect.objectContaining({ id: PARTNER_ID, trustState: 'restricted' }),
    );
    expect(mocks.evaluateCapability).not.toHaveBeenCalled();
    expect(mocks.rateLimiter).not.toHaveBeenCalled();
  });

  it.each(entryPoints)('keeps a tunnel %s for a trusted owning partner', async (_name, call) => {
    mocks.partnerTrustMode.mockReturnValue('enforce');
    decideFromRow();
    installAuthorizationRows({ kind: 'tunnel' });

    expect((await call()).ok).toBe(true);
    expect(mocks.evaluateCapabilityContinuationForState).toHaveBeenCalledTimes(1);
  });

  it('refuses a probation partner the same way as admission does', async () => {
    mocks.partnerTrustMode.mockReturnValue('enforce');
    decideFromRow();
    installAuthorizationRows({ kind: 'tunnel', partnerTrustState: 'probation' });

    expect(await authorizeRemoteSessionContinuation(consumed('tunnel'), TUNNEL_PERMISSIONS)).toEqual({
      ok: false, status: 403, reason: 'partner_trust_denied',
    });
  });

  it('does not evaluate trust when partner trust is off', async () => {
    mocks.partnerTrustMode.mockReturnValue('off');
    decideFromRow();
    installAuthorizationRows({ kind: 'tunnel', partnerTrustState: 'restricted' });

    expect((await authorizeRemoteSessionContinuation(consumed('tunnel'), TUNNEL_PERMISSIONS)).ok).toBe(true);
    expect(mocks.evaluateCapabilityContinuationForState).not.toHaveBeenCalled();
  });

  it('leaves desktop and terminal continuation on their existing trust contract', async () => {
    mocks.partnerTrustMode.mockReturnValue('enforce');
    decideFromRow();
    for (const kind of ['desktop', 'terminal'] as const) {
      installAuthorizationRows({ kind, partnerTrustState: 'restricted' });
      expect((await authorizeRemoteSessionContinuation(consumed(kind))).ok).toBe(true);
      installAuthorizationRows({ kind, partnerTrustState: 'restricted' });
      expect(await revalidateRemoteWsAuthority(consumed(kind))).toEqual({
        ok: false, status: 403, reason: 'partner_trust_denied',
      });
    }
  });
});

describe('the periodic check of a live session while its agent may come back (#14399 item 1)', () => {
  const recheckTunnel = () => authorizeRemoteSessionContinuation(
    consumed('tunnel'), [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE], 'live-recheck',
  );
  beforeEach(() => { mocks.agentMayStillReturnHere.mockImplementation((agentId) => agentId === 'agent-1'); });

  it.each(['terminal', 'desktop'] as const)('does not end a %s session for an offline device during the grace', async (kind) => {
    installAuthorizationRows({ kind, deviceStatus: 'offline' });
    await expect(revalidateRemoteWsAuthority(consumed(kind))).resolves.toEqual({ ok: true });
    expect(mocks.agentMayStillReturnHere).toHaveBeenCalledWith('agent-1');
  });

  it('nor a tunnel', async () => {
    installAuthorizationRows({ kind: 'tunnel', deviceStatus: 'offline' });
    await expect(recheckTunnel()).resolves.toMatchObject({ ok: true });
  });

  it('an agent that is not waited for is offline as before', async () => {
    mocks.agentMayStillReturnHere.mockReturnValue(false);
    installAuthorizationRows({ kind: 'terminal', deviceStatus: 'offline' });
    await expect(revalidateRemoteWsAuthority(consumed('terminal'))).resolves.toMatchObject({ ok: false, reason: 'device_offline' });
  });

  it.each(['quarantined', 'decommissioned', 'maintenance', 'updating'])('a device that is %s, not offline, is refused as before', async (deviceStatus) => {
    installAuthorizationRows({ kind: 'terminal', deviceStatus });
    await expect(revalidateRemoteWsAuthority(consumed('terminal'))).resolves.toMatchObject({ ok: false, reason: 'device_offline' });
    expect(mocks.agentMayStillReturnHere).not.toHaveBeenCalled();
  });

  it.each([
    ['user_inactive', { userStatus: 'disabled' }],
    ['session_inactive', { session: { status: 'disconnected' } }],
    ['session_not_owned', { orgMembership: false, partnerOrgAccess: 'none' }],
    ['site_denied', { siteIds: [] }],
    ['permission_denied', { permissions: [] }],
  ] as const)('every other check still applies during the grace: %s', async (reason, overrides) => {
    installAuthorizationRows({ kind: 'terminal', deviceStatus: 'offline', ...overrides });
    await expect(revalidateRemoteWsAuthority(consumed('terminal'))).resolves.toMatchObject({ ok: false, reason });
  });

  it('a revoked credential still ends it', async () => {
    installAuthorizationRows({ kind: 'terminal', deviceStatus: 'offline', session: { createdAt: new Date(Date.now() - 60_000) } });
    await revokeAllUserTokens(USER_ID);
    await expect(revalidateRemoteWsAuthority(consumed('terminal'))).resolves.toMatchObject({ ok: false, reason: 'credential_revoked' });
  });

  it('a policy that now refuses still ends it', async () => {
    installAuthorizationRows({ kind: 'terminal', deviceStatus: 'offline' });
    mocks.checkRemoteAccess.mockResolvedValueOnce({ allowed: false });
    await expect(revalidateRemoteWsAuthority(consumed('terminal'))).resolves.toMatchObject({ ok: false, reason: 'policy_denied' });
  });

  it('setting up, continuing or minting is not a periodic check: an offline device is refused there', async () => {
    installAuthorizationRows({ kind: 'tunnel', deviceStatus: 'offline' });
    await expect(authorizeRemoteSessionContinuation(consumed('tunnel'), [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE]))
      .resolves.toMatchObject({ ok: false, reason: 'device_offline' });
    // A denial leaves the rows of the later checks unread.
    mocks.select.mockReset();
    installAuthorizationRows({ kind: 'desktop', deviceStatus: 'offline' });
    await expect(authorizeLiveRemoteSessionAccess(consumed('desktop'))).resolves.toMatchObject({ ok: false, reason: 'device_offline' });
    mocks.select.mockReset();
    installAuthorizationRows({ kind: 'terminal', deviceStatus: 'offline' });
    await expect(authorizeConsumedRemoteWsTicket(consumed('terminal'))).resolves.toMatchObject({ ok: false, reason: 'device_offline' });
    expect(mocks.agentMayStillReturnHere).not.toHaveBeenCalled();
  });
});

