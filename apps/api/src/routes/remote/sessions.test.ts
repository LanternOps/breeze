import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';
import { Hono } from 'hono';

/**
 * Site-scope enforcement on remote-session mutation routes.
 *
 * Site-scope (`permissions.allowedSiteIds`) is an app-layer-only authz axis —
 * Postgres RLS does NOT defend it, and `allowedSiteIds` is only ever set for
 * org-scope users. Two mutations leaked across it:
 *
 *   1. DELETE /sessions/stale — when `deviceId` is OMITTED it fell through to
 *      org-only scoping and disconnected ALL stale sessions in the org,
 *      ignoring the caller's site allowlist.
 *   2. POST /sessions/:id/offer — `getSessionWithOrgCheck` only org-gates
 *      (unlike `getDeviceWithOrgCheck`), so a site-restricted caller could
 *      (re)start a live stream on a session whose device sits in another site.
 *
 * The mocked `requireScope` middleware seeds both `auth` and `permissions`;
 * an `x-restrict-site` header opts a request into a single-site allowlist.
 */

const {
  getDeviceWithOrgCheck,
  getSessionWithOrgCheck,
  revokeViewerSession,
  checkRemoteAccess,
  sendCommandToAgent,
  getPagination,
  teardownDisconnectedSessions,
  checkSessionRateLimit,
  checkUserSessionRateLimit,
  checkTurnCredentialMintRateLimit,
  evaluateCapability,
  partnerIdForDevice,
  partnerTrustMode,
  createDesktopConnectCode,
  createWsTicket,
  dispatchCommandToAgent,
  captureMessage,
  captureException,
} = vi.hoisted(() => ({
  getDeviceWithOrgCheck: vi.fn(),
  getSessionWithOrgCheck: vi.fn(),
  revokeViewerSession: vi.fn(() => Promise.resolve()),
  checkRemoteAccess: vi.fn(() => Promise.resolve({ allowed: true })),
  sendCommandToAgent: vi.fn(() => true),
  getPagination: vi.fn(() => ({ page: 1, limit: 50, offset: 0 })),
  teardownDisconnectedSessions: vi.fn(() => Promise.resolve(undefined)),
  checkSessionRateLimit: vi.fn(() => Promise.resolve({ allowed: true, currentCount: 0 })),
  checkUserSessionRateLimit: vi.fn(() => Promise.resolve({ allowed: true, currentCount: 0 })),
  checkTurnCredentialMintRateLimit: vi.fn(() => Promise.resolve({ allowed: true })),
  evaluateCapability: vi.fn(async (): Promise<any> => ({ allow: true })),
  partnerIdForDevice: vi.fn(() => Promise.resolve('partner-1')),
  partnerTrustMode: vi.fn(() => 'off'),
  createDesktopConnectCode: vi.fn(),
  createWsTicket: vi.fn(),
  dispatchCommandToAgent: vi.fn(
    async (): Promise<{ status: string; via?: string; message?: string }> => ({ status: 'sent', via: 'local' })
  ),
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

// `runOutsideDbContext` is synchronous (wraps AsyncLocalStorage.exit); the real
// impl just calls its argument outside the current context. `withSystemDbAccessContext`
// similarly just runs its callback. Both pass through so the org->partner lookup
// (which must escape the request's org-scoped RLS context to read `partners`) works
// under this file's plain db mock. See helpers.test.ts for the same convention.
// Existing route cases exercise the non-isolated ICE plan.
vi.mock('./desktopRelayPolicy', async () => {
  const { getIceServers } = await import('./helpers');
  return {
    resolveDesktopIcePlan: async (_deviceId: string, scope: import('./helpers').TurnCredentialScope) => ({
      ok: true,
      relayOnly: false,
      iceServers: getIceServers(scope),
    }),
  };
});

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
  runOutsideDbContext: vi.fn(<T>(fn: () => T): T => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  // runTerminalWrite (#11839) opens a savepoint only when a context is held.
  withDbTransactionIfHeld: (fn: () => Promise<unknown>) => fn(),
  // remoteDesktopStartIntent.ts (real impl, not mocked in this file) throws
  // unless this reports an open db access context.
  hasDbAccessContext: vi.fn(() => true),
}));

vi.mock('../../db/schema', () => ({
  remoteSessions: {
    id: 'remoteSessions.id',
    status: 'remoteSessions.status',
    deviceId: 'remoteSessions.deviceId',
    orgId: 'remoteSessions.orgId',
    userId: 'remoteSessions.userId',
    type: 'remoteSessions.type',
    webrtcOffer: 'remoteSessions.webrtcOffer',
    webrtcAnswer: 'remoteSessions.webrtcAnswer',
    startedAt: 'remoteSessions.startedAt',
    endedAt: 'remoteSessions.endedAt',
    durationSeconds: 'remoteSessions.durationSeconds',
    bytesTransferred: 'remoteSessions.bytesTransferred',
    recordingUrl: 'remoteSessions.recordingUrl',
    createdAt: 'remoteSessions.createdAt',
    desktopStartGeneration: 'remoteSessions.desktopStartGeneration',
    terminalGeneration: 'remoteSessions.terminalGeneration',
    terminationPhase: 'remoteSessions.terminationPhase',
    endReason: 'remoteSessions.endReason',
  },
  tunnelSessions: {},
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    agentId: 'devices.agentId',
    hostname: 'devices.hostname',
    displayName: 'devices.displayName',
    osType: 'devices.osType',
  },
  deviceHardware: { deviceId: 'deviceHardware.deviceId', gpuModel: 'deviceHardware.gpuModel' },
  users: { id: 'users.id', name: 'users.name', email: 'users.email' },
  organizations: { id: 'organizations.id', name: 'organizations.name', partnerId: 'organizations.partnerId' },
  partners: { id: 'partners.id', name: 'partners.name' },
}));

// requireScope seeds auth; requirePermission seeds permissions (mirrors prod — only
// requirePermission populates c.get('permissions'), which the site-scope gate reads).
// x-restrict-site opts into a single-site allowlist.
vi.mock('../../middleware/auth', () => ({
  requireScope: vi.fn(() => async (c: any, next: any) => {
    const restrict = c.req.header('x-restrict-site');
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      token: { sub: 'user-1', type: 'access', aep: 4, mep: 2 },
      scope: 'organization',
      partnerId: null,
      orgId: 'org-111',
      accessibleOrgIds: ['org-111'],
      canAccessOrg: (id: string) => id === 'org-111' || id === c.req.header('x-second-org'),
    });
    // The production parent router runs requirePermission(REMOTE_ACCESS)
    // before these child routes. Seed its resulting live permission context
    // here because this focused suite mounts sessionRoutes directly.
    c.set('permissions', {
      permissions: [],
      partnerId: null,
      orgId: 'org-111',
      roleId: 'role-1',
      scope: 'organization',
      ...(restrict ? { allowedSiteIds: [restrict] } : {}),
    });
    return next();
  }),
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    const restrict = c.req.header('x-restrict-site');
    c.set('permissions', {
      permissions: [],
      partnerId: null,
      orgId: 'org-111',
      roleId: 'role-1',
      scope: 'organization',
      ...(restrict ? { allowedSiteIds: [restrict] } : {}),
    });
    return next();
  }),
}));

// Faithful canAccessSite so the route's site gate behaves like production.
vi.mock('../../services/permissions', () => ({
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
    REMOTE_ACCESS: { resource: 'remote', action: 'access' },
  },
  canAccessSite: (perms: any, siteId: string) =>
    !perms?.allowedSiteIds || perms.allowedSiteIds.includes(siteId),
}));

vi.mock('./helpers', () => ({
  getPagination,
  getIceServers: vi.fn(() => []),
  getDeviceWithOrgCheck,
  getSessionWithOrgCheck,
  hasSessionOwnership: vi.fn(() => true),
  checkSessionRateLimit,
  checkUserSessionRateLimit,
  checkTurnCredentialMintRateLimit,
  logSessionAudit: vi.fn(),
  // Default to "no prompt" (mode 'off' equivalent) so the offer handler ships
  // no prompt block — keeps these site-scope tests focused. The prompt
  // construction itself (partner-name redaction etc.) is covered by the
  // buildRemoteSessionPromptPayload suite in helpers.test.ts.
  buildRemoteSessionPromptPayload: vi.fn(async () => undefined),
  createDesktopStartCommandId: vi.fn((sessionId: string) =>
    `desk-start-${sessionId}-22222222-2222-4222-8222-222222222222`
  ),
  MAX_ACTIVE_REMOTE_SESSIONS_PER_ORG: 10,
  MAX_ACTIVE_REMOTE_SESSIONS_PER_USER: 5,
}));

vi.mock('../../services/viewerTokenRevocation', () => ({ revokeViewerSession }));

// The stale-sweep (DELETE /sessions/stale) and the in-create sweep (POST
// /sessions) both push `teardownDisconnectedSessions(rows)` to stop the live
// agent stream after marking rows disconnected. Mock the service so we can
// assert the wiring (and so the real one doesn't fire its own extra db.select
// against this file's mock db).
vi.mock('../../services/remoteSessionTeardown', () => ({
  teardownDisconnectedSessions: teardownDisconnectedSessions,
  // Re-export the real value: both End guards are driven off it, so a mock
  // that dropped it would make the route compare against `undefined`.
  ACTIVE_REMOTE_SESSION_STATUSES: ['pending', 'connecting', 'active'] as const,
}));

vi.mock('../../services/sentry', () => ({ captureMessage, captureException }));

vi.mock('../../services/remoteAccessPolicy', () => ({
  checkRemoteAccess,
  resolveDesktopSessionPolicy: vi.fn(() =>
    Promise.resolve({ clipboard: 'both', idleTimeoutMinutes: 0, maxSessionDurationHours: 0 })
  ),
}));

vi.mock('../agentWs', () => ({ sendCommandToAgent, sendDesktopIceCandidateToAgent: vi.fn(() => true) }));

vi.mock('../../services/agentCommandRelay', () => ({ dispatchCommandToAgent }));

vi.mock('../../services/remoteSessionAuth', () => ({
  createDesktopConnectCode,
  createWsTicket,
}));

vi.mock('../../services/clientIp', () => ({
  getTrustedClientIp: vi.fn(() => '10.0.0.1'),
  getTrustedClientIpOrUndefined: vi.fn(() => '10.0.0.1'),
}));

vi.mock('../../config/partnerTrustMode', () => ({ partnerTrustMode }));
vi.mock('../../services/partnerTrust', () => ({
  evaluateCapability,
  partnerIdForDevice,
  trustDenyBody: (d: Record<string, unknown>, reviewRequested: boolean) => ({
    error: d.code,
    capability: d.capability,
    reason: d.reason,
    reviewRequested,
    meetingUrl: null,
  }),
}));

const isDesktopStartCapable = vi.fn<() => Promise<boolean>>(async () => true);
const LEASE_FIXTURE = {
  token: 'lease-token',
  expiresAt: 1_000_060_000,
  hardDeadline: 1_000_600_000,
  renewEverySec: 25,
  graceSec: 90,
};
const prepareRevocationLeaseForStart = vi.fn<() => Promise<
  { ok: true; lease: typeof LEASE_FIXTURE } | { ok: false; reason: string }
>>(async () => ({ ok: true, lease: LEASE_FIXTURE }));
const renewRevocationLease = vi.fn<() => Promise<Record<string, unknown>>>(async () => ({
  status: 'renewed', expiresAt: 1, hardDeadline: 2, renewEverySec: 25, graceSec: 90,
}));
vi.mock('../../services/remoteRevocationLease', () => ({
  AGENT_UPGRADE_REQUIRED_CODE: 'agent_upgrade_required',
  AGENT_UPGRADE_REQUIRED_MESSAGE: 'agent update required',
  isDesktopStartCapable: (...a: unknown[]) => isDesktopStartCapable(...(a as [])),
  prepareRevocationLeaseForStart: (...a: unknown[]) => prepareRevocationLeaseForStart(...(a as [])),
  renewRevocationLease: (...a: unknown[]) => renewRevocationLease(...(a as [])),
}));

vi.mock('./recordingUrl', () => ({ normalizeRecordingUrl: vi.fn((u: unknown) => u) }));

// #8947 in-flight marker: Redis-backed, so stubbed here; its own suite covers it.
const readDesktopStartInFlight = vi.fn<(sessionId: string) => Promise<string | null>>(async () => null);
const markDesktopStartInFlight = vi.fn(async () => undefined);
const releaseDesktopStartInFlight = vi.fn(async () => undefined);
vi.mock('../../services/desktopStartInFlight', () => ({
  readDesktopStartInFlight: (...a: unknown[]) => readDesktopStartInFlight(...(a as [string])),
  markDesktopStartInFlight: (...a: unknown[]) => markDesktopStartInFlight(...(a as [])),
  releaseDesktopStartInFlight: (...a: unknown[]) => releaseDesktopStartInFlight(...(a as [])),
}));

import { sessionRoutes } from './sessions';
import { db, runOutsideDbContext } from '../../db';
import { buildRemoteSessionPromptPayload, logSessionAudit } from './helpers';
import { REMOTE_PROMPT_POLICY_UNAVAILABLE_CODE, RemoteSessionPromptPolicyError } from './consentGate';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../../services/localAgentSockets';

const ORG_ID = 'org-111';
const ALLOWED_SITE = 'site-a';
const FORBIDDEN_SITE = 'site-b';
const DEVICE_IN_ALLOWED = '11111111-1111-4111-8111-111111111111';
const DEVICE_IN_FORBIDDEN = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';

function conditionContainsSiteScope(condition: unknown, siteId = ALLOWED_SITE): boolean {
  if (!condition || typeof condition !== 'object') return false;
  const chunks = (condition as { queryChunks?: unknown[] }).queryChunks;
  if (!Array.isArray(chunks)) return false;
  const hasSiteColumn = chunks.some((chunk) => chunk === 'devices.siteId' || conditionContainsSiteScope(chunk, siteId));
  const hasAllowedSites = chunks.some((chunk) => Array.isArray(chunk) && chunk.includes(siteId));
  return hasSiteColumn && (hasAllowedSites || chunks.some((chunk) => conditionContainsSiteScope(chunk, siteId)));
}

// Recursively walks a drizzle `and(...)`/`eq(...)` condition tree looking for
// an `eq(<columnLabel>, <value>)` leaf. Column mocks in this file are plain
// strings (e.g. 'remoteSessions.userId'), so the built SQL's queryChunks
// contain that label and the bound value as adjacent chunk entries.
function conditionContainsEquality(condition: unknown, columnLabel: string, value: string): boolean {
  if (!condition || typeof condition !== 'object') return false;
  const chunks = (condition as { queryChunks?: unknown[] }).queryChunks;
  if (!Array.isArray(chunks)) return false;
  const labelIndex = chunks.indexOf(columnLabel);
  if (labelIndex !== -1 && chunks[labelIndex + 2] === value) return true;
  return chunks.some((chunk) => conditionContainsEquality(chunk, columnLabel, value));
}

function makeRemoteSessionRow(deviceId: string) {
  return {
    id: SESSION_ID,
    deviceId,
    userId: 'user-1',
    type: 'desktop',
    status: 'active',
    terminationPhase: undefined as 'none' | 'pending' | 'confirmed' | undefined,
    endReason: null as 'ended_by_user' | null,
    startedAt: new Date('2026-01-01T00:00:00Z'),
    endedAt: null,
    durationSeconds: null,
    bytesTransferred: null,
    recordingUrl: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    deviceHostname: 'host-1',
    deviceOsType: 'linux',
    userName: 'Test User',
    userEmail: 'test@example.com',
  };
}

// DELETE /sessions/stale, no deviceId: the device/site subquery is embedded in
// the one atomic update().where().returning() claim.
// terminalSessionReturning's shape: every stale/teardown UPDATE
// runs through toTerminalSessionRow, which throws on a missing generation.
function staleTerminalRow(id: string) {
  return {
    id,
    type: 'desktop',
    deviceId: DEVICE_IN_ALLOWED,
    orgId: '',
    userId: '',
    status: 'disconnected',
    promptMode: null,
    terminalGeneration: 1n,
    terminationPhase: 'pending',
  };
}

function rigStaleNarrowing(staleIds: string[]) {
  const deviceWhere = vi.fn().mockReturnValue({ __siteScopedDeviceSubquery: true });
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({ where: deviceWhere }),
  } as never);
  const staleWhere = vi.fn();
  const returning = vi
    .fn()
    .mockResolvedValue(staleIds.map((id) => staleTerminalRow(id)));
  vi.mocked(db.update).mockReturnValueOnce({
    set: vi.fn().mockReturnValue({ where: staleWhere.mockReturnValue({ returning }) }),
  } as never);
  return { deviceWhere, staleWhere };
}

// DELETE /sessions/stale, unrestricted: one atomic update, no device query.
function rigStaleUnrestricted(staleIds: string[]) {
  const staleWhere = vi.fn();
  const returning = vi
    .fn()
    .mockResolvedValue(staleIds.map((id) => staleTerminalRow(id)));
  vi.mocked(db.update).mockReturnValueOnce({
    set: vi.fn().mockReturnValue({ where: staleWhere.mockReturnValue({ returning }) }),
  } as never);
  return { staleWhere };
}

// Rigs the full commitDesktopStartIntent / assertDesktopStartIntentCurrent DB
// sequence that a successful desktop offer now drives through
// remoteDesktopStartIntent.ts's real implementation (not mocked
// in this file): the row-locked read, the generation-bump update, and the
// pre-publication re-read. `includeHardwareLookup` covers the REST route's
// extra device-hardware gpu select that runs before the commit.
function rigDesktopStartIntent(options: {
  lockedStatus?: string;
  committedGeneration?: bigint;
  includeHardwareLookup?: boolean;
  /** Extra columns on the row-locked read (#8947: the current start's command id / answer). */
  lockedRow?: Record<string, unknown>;
  /** Generation the pre-send re-read sees; differs from committedGeneration to model supersession. */
  rereadGeneration?: bigint;
} = {}) {
  const {
    lockedStatus = 'pending',
    committedGeneration = 1n,
    includeHardwareLookup = true,
    lockedRow = {},
  } = options;
  const rereadGeneration = options.rereadGeneration ?? committedGeneration;

  // A prior test in a describe whose beforeEach only calls vi.clearAllMocks()
  // (not mockReset()) can leave an unconsumed mockReturnValueOnce queued on
  // these mocks — e.g. when a test exits the offer flow early (agent-upgrade
  // 503) after consuming only the hardware+lock selects, stranding the
  // pre-send-reread once-value for the NEXT test to dequeue out of order.
  // Reset before queuing this test's own sequence so it can never inherit one.
  vi.mocked(db.select).mockReset();
  vi.mocked(db.update).mockReset();

  if (includeHardwareLookup) {
    // (a) device hardware gpu lookup: select().from().where().limit() -> []
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
      }),
    } as never);
  }

  // (b) commit: row lock read — select().from().where().limit().for('update')
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue({
          for: vi.fn().mockResolvedValue([
            { status: lockedStatus, terminationPhase: 'none', generation: 0n, ...lockedRow },
          ]),
        }),
      }),
    }),
  } as never);

  // (c) commit: generation-bump update — update().set().where().returning()
  const returning = vi.fn().mockResolvedValue([{ generation: committedGeneration }]);
  const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning }) });
  vi.mocked(db.update).mockReturnValueOnce({ set } as never);

  // (d) pre-send re-read — select().from().where().limit()
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([
          { terminationPhase: 'none', generation: rereadGeneration },
        ]),
      }),
    }),
  } as never);

  return { returning, set };
}

function rigLockedCleanupDevice(siteId: string | null, orgId = ORG_ID) {
  const forUpdate = vi.fn().mockResolvedValue([{
    id: DEVICE_IN_ALLOWED,
    orgId,
    siteId,
  }]);
  const limit = vi.fn().mockReturnValue({ for: forUpdate });
  const where = vi.fn().mockReturnValue({ limit });
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({ where }),
  } as never);
  return { forUpdate, where };
}

describe('remote sessions — site-scope enforcement', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.update).mockReset();
    getDeviceWithOrgCheck.mockReset();
    getSessionWithOrgCheck.mockReset();
    getPagination.mockReturnValue({ page: 1, limit: 50, offset: 0 });
    checkRemoteAccess.mockReturnValue(Promise.resolve({ allowed: true }));
    sendCommandToAgent.mockReturnValue(true);
    teardownDisconnectedSessions.mockReset();
    teardownDisconnectedSessions.mockResolvedValue(undefined);
    checkSessionRateLimit.mockResolvedValue({ allowed: true, currentCount: 0 });
    checkUserSessionRateLimit.mockResolvedValue({ allowed: true, currentCount: 0 });
    checkTurnCredentialMintRateLimit.mockResolvedValue({ allowed: true });
    app = new Hono();
    app.route('/remote', sessionRoutes);
  });

  describe('GET /sessions', () => {
    function rigListSessions(
      orgDevices: Array<{ id: string; siteId: string | null }> | null,
      rows: Array<ReturnType<typeof makeRemoteSessionRow>>,
    ) {
      if (orgDevices) {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(orgDevices) }),
        } as never);
      }

      const countWhere = vi.fn((condition: unknown) => {
        expect(conditionContainsSiteScope(condition)).toBe(true);
        return Promise.resolve([{ count: rows.length }]);
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({ where: countWhere }),
        }),
      } as never);

      const listWhere = vi.fn((condition: unknown) => {
        expect(conditionContainsSiteScope(condition)).toBe(true);
        return {
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) }),
          }),
        };
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({ where: listWhere }),
          }),
        }),
      } as never);
      return { countWhere, listWhere };
    }

    function rigListSessionsUnrestricted(rows: Array<ReturnType<typeof makeRemoteSessionRow>>) {
      const countWhere = vi.fn().mockResolvedValue([{ count: rows.length }]);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({ where: countWhere }),
        }),
      } as never);

      const listWhere = vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) }),
        }),
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({ where: listWhere }),
          }),
        }),
      } as never);
      return { countWhere, listWhere };
    }

    it('returns 403 when a site-restricted caller filters by an out-of-scope deviceId', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_IN_ALLOWED, siteId: ALLOWED_SITE },
            { id: DEVICE_IN_FORBIDDEN, siteId: FORBIDDEN_SITE },
          ]),
        }),
      } as never);

      const res = await app.request(`/remote/sessions?deviceId=${DEVICE_IN_FORBIDDEN}`, {
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Device not found or access denied', code: ERROR_CODES.ACCESS_DENIED });
    });

    it('narrows the active session list to the caller allowed sites', async () => {
      const { countWhere, listWhere } = rigListSessions(
        [
          { id: DEVICE_IN_ALLOWED, siteId: ALLOWED_SITE },
          { id: DEVICE_IN_FORBIDDEN, siteId: FORBIDDEN_SITE },
        ],
        [makeRemoteSessionRow(DEVICE_IN_ALLOWED)]
      );

      const res = await app.request('/remote/sessions', {
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].deviceId).toBe(DEVICE_IN_ALLOWED);
      expect(body.pagination.total).toBe(1);
      expect(countWhere).toHaveBeenCalledTimes(1);
      expect(listWhere).toHaveBeenCalledTimes(1);
    });

    it('does not narrow the active session list for unrestricted callers', async () => {
      const { countWhere, listWhere } = rigListSessionsUnrestricted([
        makeRemoteSessionRow(DEVICE_IN_ALLOWED),
        makeRemoteSessionRow(DEVICE_IN_FORBIDDEN),
      ]);

      const res = await app.request('/remote/sessions', {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.pagination.total).toBe(2);
      expect(db.select).toHaveBeenCalledTimes(2);
      expect(countWhere).toHaveBeenCalledTimes(1);
      expect(listWhere).toHaveBeenCalledTimes(1);
    });

    // #5537 — the list serializer carries terminationPhase
    // through from the row and defaults a missing value to 'none'.
    it('serializes terminationPhase on every list row', async () => {
      rigListSessionsUnrestricted([
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), status: 'disconnected', terminationPhase: 'pending' },
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), id: 'sess-2' },
      ]);

      const res = await app.request('/remote/sessions', {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((s: { terminationPhase: string }) => s.terminationPhase)).toEqual(['pending', 'none']);
    });

    // #10190 W06: why the session ended, null when not known.
    it('serializes endReason on every list row', async () => {
      vi.mocked(db.select).mockClear();
      rigListSessionsUnrestricted([
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), status: 'disconnected', endReason: 'ended_by_user' },
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), id: 'sess-2' },
      ]);

      const res = await app.request('/remote/sessions', {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((s: { endReason: string | null }) => s.endReason)).toEqual(['ended_by_user', null]);
      // The mock ignores the projection, so pin that the column is selected.
      const projection = vi.mocked(db.select).mock.calls.map((c) => c[0]).find((arg) => arg && typeof arg === 'object' && 'endReason' in (arg as object));
      expect(projection).toMatchObject({ endReason: 'remoteSessions.endReason' });
    });
  });

  describe('GET /sessions/history', () => {
    function rigSessionHistory(
      orgDevices: Array<{ id: string; siteId: string | null }> | null,
      rows: Array<ReturnType<typeof makeRemoteSessionRow>>,
    ) {
      if (orgDevices) {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(orgDevices) }),
        } as never);
      }

      const statsWhere = vi.fn((condition: unknown) => {
        expect(conditionContainsSiteScope(condition)).toBe(true);
        return Promise.resolve([{ count: rows.length, totalDuration: 90, avgDuration: 45 }]);
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({ where: statsWhere }),
        }),
      } as never);

      const listWhere = vi.fn((condition: unknown) => {
        expect(conditionContainsSiteScope(condition)).toBe(true);
        return {
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) }),
          }),
        };
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({ where: listWhere }),
          }),
        }),
      } as never);
      return { statsWhere, listWhere };
    }

    function rigSessionHistoryUnrestricted(rows: Array<ReturnType<typeof makeRemoteSessionRow>>) {
      const statsWhere = vi.fn().mockResolvedValue([{ count: rows.length, totalDuration: 90, avgDuration: 45 }]);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({ where: statsWhere }),
        }),
      } as never);

      const listWhere = vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) }),
        }),
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({ where: listWhere }),
          }),
        }),
      } as never);
      return { statsWhere, listWhere };
    }

    it('returns 403 when a site-restricted caller filters history by an out-of-scope deviceId', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: DEVICE_IN_ALLOWED, siteId: ALLOWED_SITE },
            { id: DEVICE_IN_FORBIDDEN, siteId: FORBIDDEN_SITE },
          ]),
        }),
      } as never);

      const res = await app.request(`/remote/sessions/history?deviceId=${DEVICE_IN_FORBIDDEN}`, {
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Device not found or access denied', code: ERROR_CODES.ACCESS_DENIED });
    });

    it('lists one organization of the caller when it is named, in the rows and in the totals', async () => {
      const ORG = '11111111-1111-4111-8111-111111111111';
      const { statsWhere, listWhere } = rigSessionHistoryUnrestricted([]);
      const res = await app.request(`/remote/sessions/history?orgId=${ORG}`, {
        headers: { Authorization: 'Bearer t', 'x-second-org': ORG },
      });
      expect(res.status).toBe(200);
      expect(reads(statsWhere.mock.calls[0]![0], ORG)).toBe(true);
      expect(reads(listWhere.mock.calls[0]![0], ORG)).toBe(true);
    });

    it('answers 403 for an organization that the caller may not use', async () => {
      const res = await app.request('/remote/sessions/history?orgId=22222222-2222-4222-8222-222222222222', {
        headers: { Authorization: 'Bearer t' },
      });
      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('returns the device display name next to the hostname (#14589)', async () => {
      const row = { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), status: 'disconnected', deviceDisplayName: 'Front Desk PC' };
      rigSessionHistoryUnrestricted([row]);

      const res = await app.request('/remote/sessions/history', { headers: { Authorization: 'Bearer t' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].device).toMatchObject({ hostname: 'host-1', displayName: 'Front Desk PC' });
      const projection = vi.mocked(db.select).mock.calls.at(-1)![0] as Record<string, unknown>;
      expect(projection).toHaveProperty('deviceDisplayName');
    });

    it('returns a null display name for a device that has none (#14589)', async () => {
      const row = { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), status: 'disconnected', deviceDisplayName: null };
      rigSessionHistoryUnrestricted([row]);

      const res = await app.request('/remote/sessions/history', { headers: { Authorization: 'Bearer t' } });

      const body = await res.json();
      expect(body.data[0].device).toMatchObject({ hostname: 'host-1', displayName: null });
    });

    it('narrows session history and stats to the caller allowed sites', async () => {
      const row = { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), status: 'disconnected' };
      const { statsWhere, listWhere } = rigSessionHistory(
        [
          { id: DEVICE_IN_ALLOWED, siteId: ALLOWED_SITE },
          { id: DEVICE_IN_FORBIDDEN, siteId: FORBIDDEN_SITE },
        ],
        [row]
      );

      const res = await app.request('/remote/sessions/history', {
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].deviceId).toBe(DEVICE_IN_ALLOWED);
      expect(body.stats.totalSessions).toBe(1);
      expect(statsWhere).toHaveBeenCalledTimes(1);
      expect(listWhere).toHaveBeenCalledTimes(1);
    });

    it('does not narrow session history for unrestricted callers', async () => {
      const { statsWhere, listWhere } = rigSessionHistoryUnrestricted([
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), status: 'disconnected' },
        { ...makeRemoteSessionRow(DEVICE_IN_FORBIDDEN), status: 'failed' },
      ]);

      const res = await app.request('/remote/sessions/history', {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.stats.totalSessions).toBe(2);
      expect(db.select).toHaveBeenCalledTimes(2);
      expect(statsWhere).toHaveBeenCalledTimes(1);
      expect(listWhere).toHaveBeenCalledTimes(1);
    });

    const reads = (condition: unknown, needle: string): boolean => {
      const seen = new Set<unknown>();
      const walk = (node: unknown): boolean => {
        if (typeof node === 'string') return node === needle;
        if (!node || typeof node !== 'object' || seen.has(node)) return false;
        seen.add(node);
        return Object.values(node).some(walk);
      };
      return walk(condition);
    };

    it('searches the device name in the rows and in the totals, with the wildcards of the caller taken as text', async () => {
      const { statsWhere, listWhere } = rigSessionHistoryUnrestricted([]);

      const res = await app.request(`/remote/sessions/history?search=${encodeURIComponent(' desk_1 ')}`, {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      expect(reads(statsWhere.mock.calls[0]![0], '%desk\\_1%')).toBe(true);
      expect(reads(listWhere.mock.calls[0]![0], '%desk\\_1%')).toBe(true);
    });

    it('sends the bytes of all sessions that match, and null when no session reported any', async () => {
      const { statsWhere } = rigSessionHistoryUnrestricted([]);
      statsWhere.mockResolvedValue([{ count: 250, totalDuration: 90, avgDuration: 45, totalBytes: '9007199' }]);
      const get = async () => (await app.request('/remote/sessions/history', { headers: { Authorization: 'Bearer t' } })).json();
      expect((await get()).stats).toEqual({
        totalSessions: 250, totalDurationSeconds: 90, avgDurationSeconds: 45, totalBytesTransferred: 9007199,
      });

      rigSessionHistoryUnrestricted([]);
      expect((await get()).stats.totalBytesTransferred).toBeNull();
    });

    it.each(['startDate', 'endDate'])('refuses a %s it cannot read with 400', async (name) => {
      const res = await app.request(`/remote/sessions/history?${name}=soon`, { headers: { Authorization: 'Bearer t' } });
      expect(res.status).toBe(400);
    });

    it('reads an empty date as no date', async () => {
      rigSessionHistoryUnrestricted([]);
      const res = await app.request('/remote/sessions/history?startDate=&endDate=', { headers: { Authorization: 'Bearer t' } });
      expect(res.status).toBe(200);
    });

    // #5537 — this is the endpoint SessionHistory.tsx renders, so
    // a pending teardown must reach the wire distinctly from a confirmed end.
    it('serializes terminationPhase on every history row', async () => {
      rigSessionHistoryUnrestricted([
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), status: 'disconnected', terminationPhase: 'pending' },
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), id: 'sess-2', status: 'disconnected', terminationPhase: 'confirmed' },
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), id: 'sess-3', status: 'failed' },
      ]);

      const res = await app.request('/remote/sessions/history', {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((s: { terminationPhase: string }) => s.terminationPhase)).toEqual(['pending', 'confirmed', 'none']);
    });

    // #10190 W06: SessionHistory.tsx shows "Ended by the user" from this.
    it('serializes endReason on every history row', async () => {
      vi.mocked(db.select).mockClear();
      rigSessionHistoryUnrestricted([
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), status: 'disconnected', endReason: 'ended_by_user' },
        { ...makeRemoteSessionRow(DEVICE_IN_ALLOWED), id: 'sess-2', status: 'disconnected' },
      ]);

      const res = await app.request('/remote/sessions/history', {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((s: { endReason: string | null }) => s.endReason)).toEqual(['ended_by_user', null]);
      // The mock ignores the projection, so pin that the column is selected.
      const projection = vi.mocked(db.select).mock.calls.map((c) => c[0]).find((arg) => arg && typeof arg === 'object' && 'endReason' in (arg as object));
      expect(projection).toMatchObject({ endReason: 'remoteSessions.endReason' });
    });
  });

  describe('DELETE /sessions/stale', () => {
    it('narrows to allowed-site devices when caller is site-restricted and no deviceId is given', async () => {
      const { deviceWhere, staleWhere } = rigStaleNarrowing(['sess-allowed']);

      const res = await app.request('/remote/sessions/stale', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.cleaned).toBe(1);
      expect(deviceWhere).toHaveBeenCalledTimes(1);
      // Freshness, ownership, tenant and current-site scope are claimed in
      // one UPDATE predicate rather than a stale SELECT-id snapshot.
      expect(staleWhere).toHaveBeenCalledTimes(1);
      // Wiring: the disconnected rows must be handed to the agent-stop teardown,
      // shaped as the terminal-intent contract's returning projection
      // (id/type/deviceId/status/terminalGeneration/terminationPhase).
      // Dropping this call silently reintroduces the "live stream survives a
      // /stale sweep" vulnerability (PR #1283).
      expect(teardownDisconnectedSessions).toHaveBeenCalledTimes(1);
      expect(teardownDisconnectedSessions).toHaveBeenCalledWith([
        staleTerminalRow('sess-allowed'),
      ]);
    });

    it('returns {cleaned:0} without touching sessions when caller has no in-scope devices', async () => {
      rigStaleNarrowing([]);

      const res = await app.request('/remote/sessions/stale', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ cleaned: 0, ids: [] });
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('returns 403 when a site-restricted caller targets an out-of-scope deviceId (guard)', async () => {
      const { forUpdate } = rigLockedCleanupDevice(FORBIDDEN_SITE);

      const res = await app.request(`/remote/sessions/stale?deviceId=${DEVICE_IN_FORBIDDEN}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/site/i);
      expect(forUpdate).toHaveBeenCalledWith('update');
      expect(db.update).not.toHaveBeenCalled();
      expect(teardownDisconnectedSessions).not.toHaveBeenCalled();
    });

    it('fails closed before effects when an exact cleanup device has no site', async () => {
      rigLockedCleanupDevice(null);

      const res = await app.request(`/remote/sessions/stale?deviceId=${DEVICE_IN_ALLOWED}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(403);
      expect(db.update).not.toHaveBeenCalled();
      expect(teardownDisconnectedSessions).not.toHaveBeenCalled();
    });

    it('locks an allowed exact device before atomically claiming only its stale sessions', async () => {
      const { forUpdate } = rigLockedCleanupDevice(ALLOWED_SITE);
      const returning = vi.fn().mockResolvedValue([staleTerminalRow('sess-allowed')]);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning }),
        }),
      } as never);

      const res = await app.request(`/remote/sessions/stale?deviceId=${DEVICE_IN_ALLOWED}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ cleaned: 1, ids: ['sess-allowed'] });
      expect(forUpdate).toHaveBeenCalledWith('update');
      expect(teardownDisconnectedSessions).toHaveBeenCalledWith([
        staleTerminalRow('sess-allowed'),
      ]);
    });

    it('does not narrow for unrestricted callers (no behavior change)', async () => {
      const { staleWhere } = rigStaleUnrestricted(['sess-1', 'sess-2']);

      const res = await app.request('/remote/sessions/stale', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.cleaned).toBe(2);
      expect(db.select).not.toHaveBeenCalled();
      expect(staleWhere).toHaveBeenCalledTimes(1);
      // Wiring: even on the unrestricted path the disconnected rows are torn down.
      expect(teardownDisconnectedSessions).toHaveBeenCalledTimes(1);
      expect(teardownDisconnectedSessions).toHaveBeenCalledWith([
        staleTerminalRow('sess-1'),
        staleTerminalRow('sess-2'),
      ]);
    });

    it('does not call the agent-stop teardown when no in-scope devices exist', async () => {
      rigStaleNarrowing([]);

      const res = await app.request('/remote/sessions/stale', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ cleaned: 0, ids: [] });
      expect(teardownDisconnectedSessions).not.toHaveBeenCalled();
    });
  });

  describe('POST /sessions — in-create stale sweep', () => {
    // POST /sessions terminates lingering sessions for the device+type before
    // creating the new one. That sweep marks rows disconnected then must push
    // teardownDisconnectedSessions(rows) so a still-live desktop/terminal for a
    // stale row gets the agent stop — not just a DB flip. Wiring guard (PR #1283).
    function rigCreateSession(staleRows: Array<{
      id: string; type: string; deviceId: string;
      status?: string; terminalGeneration?: bigint; terminationPhase?: string;
    }>) {
      // 1. stale-terminate UPDATE: chain exposes a `.returning()` fn that the
      //    route detects (typeof === 'function') and awaits.
      const staleReturning = vi.fn().mockResolvedValue(staleRows);
      const staleWhere = vi.fn().mockReturnValue({ returning: staleReturning });
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({ where: staleWhere }),
      } as never);

      // 2. INSERT ... returning() → the created session row.
      const insertReturning = vi.fn().mockResolvedValue([
        {
          id: SESSION_ID,
          deviceId: DEVICE_IN_ALLOWED,
          userId: 'user-1',
          type: 'desktop',
          status: 'pending',
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ]);
      (db as any).insert = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({ returning: insertReturning }),
      });

      // 3. createRemoteSession reads users.permissions_epoch as the revocation-
      //    lease baseline; without it a desktop create 503s (an unrenewable
      //    session is refused rather than minted).
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            // A sign-out that committed after the request was admitted.
            limit: vi.fn().mockResolvedValue([{ permissionsEpoch: 1, authEpoch: 5, mfaEpoch: 2 }]),
          }),
        }),
      } as never);
      return { staleReturning };
    }

    it('tears down the swept stale sessions before creating the new one', async () => {
      getDeviceWithOrgCheck.mockResolvedValue({
        id: DEVICE_IN_ALLOWED,
        orgId: ORG_ID,
        siteId: ALLOWED_SITE,
        agentId: 'agent-1',
        hostname: 'host-1',
        osType: 'linux',
        status: 'online',
      });
      const staleRows = [staleTerminalRow('stale-1')];
      rigCreateSession(staleRows);

      const res = await app.request('/remote/sessions', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_IN_ALLOWED, type: 'desktop' }),
      });

      expect(res.status).toBe(201);
      // The row records the sign-in of the access token, not the newer live one.
      const { values } = vi.mocked(db.insert as any).mock.results[0]!.value as { values: ReturnType<typeof vi.fn> };
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ authEpochSnapshot: 4, mfaEpochSnapshot: 2 }));
      // Wiring: the swept terminal-intent rows must be handed to the
      // agent-stop teardown. Dropping this reintroduces the "stale row left a
      // live stream running" hole.
      expect(teardownDisconnectedSessions).toHaveBeenCalledTimes(1);
      expect(teardownDisconnectedSessions).toHaveBeenCalledWith(staleRows);
    });

    it('scopes the pre-create sweep to the caller\'s own sessions, not every session of that device+type', async () => {
      getDeviceWithOrgCheck.mockResolvedValue({
        id: DEVICE_IN_ALLOWED,
        orgId: ORG_ID,
        siteId: ALLOWED_SITE,
        agentId: 'agent-1',
        hostname: 'host-1',
        osType: 'linux',
        status: 'online',
      });
      const staleRows = [staleTerminalRow('stale-1')];
      const { staleReturning } = rigCreateSession(staleRows);
      void staleReturning;

      // db.update().set() returns the `.where(...)` mock this test inspects;
      // grab the actual where-fn from the queued mock implementation.
      const updateCall = vi.mocked(db.update).mock;
      const res = await app.request('/remote/sessions', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_IN_ALLOWED, type: 'desktop' }),
      });
      expect(res.status).toBe(201);

      // The sweep's set() mock is a fresh vi.fn per call; recover the
      // condition actually passed to where() via the `set` mock's own calls.
      const setMock = updateCall.results[0]!.value.set as ReturnType<typeof vi.fn>;
      const whereMock = setMock.mock.results[0]!.value.where as ReturnType<typeof vi.fn>;
      const condition = whereMock.mock.calls[0]![0];

      // Regression guard: a sweep with no userId predicate would tear down
      // every pending/connecting/active session of this device+type across
      // the whole org, including sessions owned by other users.
      expect(conditionContainsEquality(condition, 'remoteSessions.userId', 'user-1')).toBe(true);
    });

    it('refuses a device parked in a holding org with 403 before sweeping or inserting', async () => {
      getDeviceWithOrgCheck.mockResolvedValue({
        id: DEVICE_IN_ALLOWED,
        orgId: ORG_ID,
        siteId: ALLOWED_SITE,
        agentId: 'agent-1',
        hostname: 'host-1',
        osType: 'linux',
        status: 'online',
      });
      checkRemoteAccess.mockResolvedValueOnce({
        allowed: false,
        code: 'DEVICE_PENDING_ASSIGNMENT',
        reason: 'This device is waiting to be assigned to an organization; remote access is unavailable until then',
      } as never);

      for (const type of ['desktop', 'terminal'] as const) {
        if (type === 'terminal') {
          checkRemoteAccess.mockResolvedValueOnce({ allowed: false, code: 'DEVICE_PENDING_ASSIGNMENT' } as never);
        }
        const res = await app.request('/remote/sessions', {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: DEVICE_IN_ALLOWED, type }),
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual(expect.objectContaining({ code: 'DEVICE_PENDING_ASSIGNMENT' }));
      }
      expect(checkRemoteAccess).toHaveBeenCalledWith(DEVICE_IN_ALLOWED, 'webrtcDesktop');
      expect(checkRemoteAccess).toHaveBeenCalledWith(DEVICE_IN_ALLOWED, 'remoteTools');
      expect(db.update).not.toHaveBeenCalled();
      expect((db as any).insert).not.toHaveBeenCalled();
      expect(teardownDisconnectedSessions).not.toHaveBeenCalled();
    });

    it('maps partner-trust denial to a 403 without inserting', async () => {
      getDeviceWithOrgCheck.mockResolvedValue({
        id: DEVICE_IN_ALLOWED,
        orgId: ORG_ID,
        siteId: ALLOWED_SITE,
        agentId: 'agent-1',
        hostname: 'host-1',
        osType: 'linux',
        status: 'online',
      });
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
      } as never);
      partnerTrustMode.mockReturnValueOnce('enforce');
      evaluateCapability.mockResolvedValueOnce({
        allow: false,
        code: 'TRUST_PROBATION',
        capability: 'remote_control',
        reason: 'probation_default_deny',
      });

      const res = await app.request('/remote/sessions', {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_IN_ALLOWED, type: 'desktop' }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(expect.objectContaining({
        error: 'TRUST_PROBATION',
        capability: 'remote_control',
      }));
      expect((db as any).insert).not.toHaveBeenCalled();
    });
  });

  describe('GET /sessions/:id', () => {
    it('returns 403 when caller is site-restricted away from the session device site', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'active', deviceId: DEVICE_IN_FORBIDDEN },
        device: { id: DEVICE_IN_FORBIDDEN, orgId: ORG_ID, siteId: FORBIDDEN_SITE, agentId: 'agent-1', hostname: 'h', osType: 'linux', status: 'online' },
      });

      const res = await app.request(`/remote/sessions/${SESSION_ID}`, {
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/site/i);
      // Must not leak webrtc/ice payload.
      expect(body).not.toHaveProperty('webrtcOffer');
    });

    it('returns 403 when the session device has a null siteId and caller is site-restricted', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'active', deviceId: DEVICE_IN_ALLOWED },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: null, agentId: 'agent-1', hostname: 'h', osType: 'linux', status: 'online' },
      });

      const res = await app.request(`/remote/sessions/${SESSION_ID}`, {
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(403);
    });

    it('returns the session detail when caller is restricted to the session device site', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'active', deviceId: DEVICE_IN_ALLOWED, webrtcOffer: 'v=0', webrtcAnswer: null, iceCandidates: [], startedAt: null, endedAt: null, durationSeconds: null, bytesTransferred: null, recordingUrl: null, errorMessage: null, createdAt: new Date('2026-01-01T00:00:00Z') },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1', hostname: 'h', osType: 'linux', status: 'online' },
      });
      // user info lookup: select().from().where().limit()
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ name: 'Test User', email: 'test@example.com' }]) }),
        }),
      } as never);

      const res = await app.request(`/remote/sessions/${SESSION_ID}`, {
        headers: { Authorization: 'Bearer t', 'x-restrict-site': ALLOWED_SITE },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).id).toBe(SESSION_ID);
    });

    it('returns the session detail for an unrestricted caller regardless of device site', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'active', deviceId: DEVICE_IN_FORBIDDEN, webrtcOffer: 'v=0', webrtcAnswer: null, iceCandidates: [], startedAt: null, endedAt: null, durationSeconds: null, bytesTransferred: null, recordingUrl: null, errorMessage: null, createdAt: new Date('2026-01-01T00:00:00Z') },
        device: { id: DEVICE_IN_FORBIDDEN, orgId: ORG_ID, siteId: FORBIDDEN_SITE, agentId: 'agent-1', hostname: 'h', osType: 'linux', status: 'online' },
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ name: 'Test User', email: 'test@example.com' }]) }),
        }),
      } as never);

      const res = await app.request(`/remote/sessions/${SESSION_ID}`, {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).id).toBe(SESSION_ID);
    });

    // #5537 — the web ConnectDesktopButton polls this route and
    // must never read a session whose teardown is still pending at the
    // endpoint as "connected", so the phase has to be on the wire.
    it.each(['none', 'pending', 'confirmed'] as const)('surfaces terminationPhase=%s so the viewer/UI can tell a pending teardown from a live session', async (terminationPhase) => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: terminationPhase === 'none' ? 'active' : 'disconnected', deviceId: DEVICE_IN_ALLOWED, webrtcOffer: 'v=0', webrtcAnswer: null, iceCandidates: [], startedAt: null, endedAt: null, durationSeconds: null, bytesTransferred: null, recordingUrl: null, errorMessage: null, createdAt: new Date('2026-01-01T00:00:00Z'), terminationPhase },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1', hostname: 'h', osType: 'linux', status: 'online' },
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ name: 'Test User', email: 'test@example.com' }]) }),
        }),
      } as never);

      const res = await app.request(`/remote/sessions/${SESSION_ID}`, {
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).terminationPhase).toBe(terminationPhase);
    });

    it.each([['ended_by_user', 'ended_by_user'], [null, null], [undefined, null]] as const)(
      'surfaces endReason=%s as %s (#10190 W06)',
      async (endReason, expected) => {
        getSessionWithOrgCheck.mockResolvedValue({
          session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'disconnected', deviceId: DEVICE_IN_ALLOWED, webrtcOffer: 'v=0', webrtcAnswer: null, iceCandidates: [], startedAt: null, endedAt: null, durationSeconds: null, bytesTransferred: null, recordingUrl: null, errorMessage: null, createdAt: new Date('2026-01-01T00:00:00Z'), terminationPhase: 'confirmed', endReason },
          device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1', hostname: 'h', osType: 'linux', status: 'online' },
        });
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ name: 'Test User', email: 'test@example.com' }]) }),
          }),
        } as never);

        const res = await app.request(`/remote/sessions/${SESSION_ID}`, {
          headers: { Authorization: 'Bearer t' },
        });

        expect(res.status).toBe(200);
        expect((await res.json()).endReason).toBe(expected);
      },
    );
  });

  describe('POST /sessions/:id/offer', () => {
    const offerBody = JSON.stringify({ offer: 'v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\n' });

    function rigOfferUpdate() {
      // The route no longer issues its own db.update: the offer commit (row
      // lock + generation bump) plus the device-hardware gpu lookup and the
      // pre-send re-read all run through remoteDesktopStartIntent.ts's real
      // implementation. See rigDesktopStartIntent.
      return rigDesktopStartIntent({ lockedStatus: 'pending' });
    }

    it('returns 403 when caller is site-restricted away from the session device site', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_FORBIDDEN },
        device: { id: DEVICE_IN_FORBIDDEN, orgId: ORG_ID, siteId: FORBIDDEN_SITE, agentId: 'agent-1' },
      });

      const res = await app.request(`/remote/sessions/${SESSION_ID}/offer`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', 'x-restrict-site': ALLOWED_SITE },
        body: offerBody,
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/site/i);
      expect(db.update).not.toHaveBeenCalled();
    });

    // A WebRTC offer is a desktop-stream primitive. This route derived its
    // remote-access capability from `session.type` further down (desktop ->
    // webrtcDesktop, anything else -> remoteTools) with no explicit guard
    // rejecting a non-desktop session first — unlike its siblings (ws-ticket,
    // connect-code), which do refuse `session.type !== 'desktop'` outright.
    // On a policy that allows `remoteTools` but not `webrtcDesktop`, a
    // `type:'terminal'` session could still reach the desktop-capable /offer
    // path.
    it('rejects a WebRTC offer for a non-desktop (terminal) session before any policy/DB write', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'terminal', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1' },
      });

      const res = await app.request(`/remote/sessions/${SESSION_ID}/offer`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: offerBody,
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/desktop/i);
      // Refused before the policy check and before any session-state write —
      // never derives a capability from the non-desktop type at all.
      expect(checkRemoteAccess).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('returns 403 when the session device has a null siteId and caller is site-restricted', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: null, agentId: 'agent-1' },
      });

      const res = await app.request(`/remote/sessions/${SESSION_ID}/offer`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', 'x-restrict-site': ALLOWED_SITE },
        body: offerBody,
      });

      expect(res.status).toBe(403);
    });

    it('allows the offer when caller is restricted to the session device site', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1' },
      });
      rigOfferUpdate();

      const res = await app.request(`/remote/sessions/${SESSION_ID}/offer`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', 'x-restrict-site': ALLOWED_SITE },
        body: offerBody,
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('allows the offer for an unrestricted caller regardless of device site (no behavior change)', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_FORBIDDEN },
        device: { id: DEVICE_IN_FORBIDDEN, orgId: ORG_ID, siteId: FORBIDDEN_SITE, agentId: 'agent-1' },
      });
      rigOfferUpdate();

      const res = await app.request(`/remote/sessions/${SESSION_ID}/offer`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: offerBody,
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('ships the prompt block from buildRemoteSessionPromptPayload in the start_desktop payload', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1' },
      });
      rigOfferUpdate();

      const prompt = {
        mode: 'notify',
        technicianName: 'Billy Tech',
        technicianEmail: 'billy@example.com',
        orgName: 'Fabrikam MSP',
        consentUnavailableBehavior: 'proceed',
        consentTimeoutMs: 30000,
        notifyOnEnd: true,
        showIndicator: true,
      };
      vi.mocked(buildRemoteSessionPromptPayload).mockResolvedValueOnce(prompt);

      const res = await app.request(`/remote/sessions/${SESSION_ID}/offer`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', 'x-restrict-site': ALLOWED_SITE },
        body: offerBody,
      });

      expect(res.status).toBe(200);
      expect(vi.mocked(buildRemoteSessionPromptPayload)).toHaveBeenCalledWith(
        expect.objectContaining({ id: DEVICE_IN_ALLOWED, orgId: ORG_ID }),
        'user-1',
      );
      const call = vi.mocked(sendCommandToAgent).mock.calls.at(-1) as unknown as [string, { payload: Record<string, unknown> }];
      expect(call[1].payload.prompt).toEqual(prompt);
    });
    // #6819: the consent-unavailable fallback shipped to the agent is bound to
    // the start generation, so the answer path can refuse a helper_absent /
    // timeout activation the policy did not allow. Only consent mode binds it.
    it.each([
      { mode: 'consent', behavior: 'proceed', bound: 'proceed' },
      { mode: 'consent', behavior: 'block', bound: 'block' },
      { mode: 'notify', behavior: 'proceed', bound: null },
    ] as const)('binds consentUnavailableBehavior=$bound for a $mode/$behavior prompt', async ({ mode, behavior, bound }) => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1', consentPromptProtocolVersion: 1 },
      });
      const { set } = rigOfferUpdate();
      vi.mocked(buildRemoteSessionPromptPayload).mockResolvedValueOnce({
        mode,
        technicianName: null,
        technicianEmail: null,
        orgName: null,
        consentUnavailableBehavior: behavior,
        consentTimeoutMs: 30000,
        notifyOnEnd: true,
        showIndicator: true,
      } as never);

      const res = await app.request(`/remote/sessions/${SESSION_ID}/offer`, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', 'x-restrict-site': ALLOWED_SITE },
        body: offerBody,
      });

      expect(res.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({
        desktopPromptMode: mode,
        desktopConsentUnavailableBehavior: bound,
      }));
    });

    // #8947: a concurrent second offer for a start still waiting on its answer
    // is refused instead of superseding it (and orphaning the first peer).
    describe('concurrent second offer (#8947)', () => {
      const IN_FLIGHT_COMMAND = `desk-start-${SESSION_ID}-99999999-9999-4999-8999-999999999999`;

      function primeOffer(lockedStatus: string, lockedRow: Record<string, unknown> = {}) {
        getSessionWithOrgCheck.mockResolvedValue({
          session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: lockedStatus, deviceId: DEVICE_IN_ALLOWED },
          device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1' },
        });
        rigDesktopStartIntent({ lockedStatus, lockedRow });
      }

      function offer() {
        return app.request(`/remote/sessions/${SESSION_ID}/offer`, {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: offerBody,
        });
      }

      it('refuses with 409 START_IN_FLIGHT and dispatches nothing', async () => {
        primeOffer('connecting', { startCommandId: IN_FLIGHT_COMMAND, hasAnswer: false });
        readDesktopStartInFlight.mockResolvedValueOnce(IN_FLIGHT_COMMAND);

        const res = await offer();

        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('START_IN_FLIGHT');
        expect(db.update).not.toHaveBeenCalled();
        expect(vi.mocked(sendCommandToAgent)).not.toHaveBeenCalled();
      });

      it('with slots configured, refuses an agent that is not connected here before any side effect (#13656 W3a2)', async () => {
        vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
        try {
          primeOffer('pending');
          const res = await offer();
          expect(res.status).toBe(503);
          expect((await res.json()).code).toBe('DEVICE_UNREACHABLE');
          expect(db.update).not.toHaveBeenCalled();
          expect(vi.mocked(sendCommandToAgent)).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
        }
      });

      describe('with API slots configured (#13656 W3a2)', () => {
        const connectedHere = (here: boolean) =>
          registerLocalAgentSockets({ hasLiveSocket: () => here } as unknown as LocalAgentSockets);
        const submitIce = () => app.request(`/remote/sessions/${SESSION_ID}/ice`, {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: JSON.stringify({ candidate: { candidate: 'candidate:late' } }),
        });
        beforeEach(() => {
          vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
          vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-2');
          primeOffer('connecting');
        });
        afterEach(() => { vi.unstubAllEnvs(); connectedHere(false); });

        it('an accepted offer names the slot of the process that accepted it, and none without slots', async () => {
          connectedHere(true);
          primeOffer('pending');
          expect(await (await offer()).json()).toMatchObject({ status: 'connecting', slotUrl: '/i/api-2' });
          vi.stubEnv('BREEZE_API_SLOTS', '');
          primeOffer('pending');
          const main = await (await offer()).json();
          expect(Object.keys(main)).toEqual(['id', 'status', 'webrtcOffer']);
        });

        it('a consent refusal is the answer before the process is', async () => {
          vi.mocked(buildRemoteSessionPromptPayload).mockRejectedValueOnce(new RemoteSessionPromptPolicyError(DEVICE_IN_ALLOWED, 'down'));
          const res = await offer();
          expect({ status: res.status, code: (await res.json()).code }).toEqual({ status: 503, code: REMOTE_PROMPT_POLICY_UNAVAILABLE_CODE });
        });

        it('an agent that moves between the check and the start: the offer asks for its new owner (#13656 W3b)', async () => {
          let asked: unknown;
          const spied = new Hono();
          spied.use('*', async (c, next) => { await next(); asked = c.get('agentOwnerLookup'); });
          spied.route('/', app);
          connectedHere(true);
          primeOffer('pending');
          vi.mocked(sendCommandToAgent).mockImplementationOnce(() => { connectedHere(false); return false; });
          const res = await spied.request(`/remote/sessions/${SESSION_ID}/offer`, {
            method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: JSON.stringify({ offer: 'v=0' }),
          });
          expect(res.status).toBe(503);
          expect(asked).toMatchObject({ answer: 'refuse' });
        });

        it('refuses an ICE candidate for an agent that is not connected here before it is stored', async () => {
          const res = await submitIce();
          expect(res.status).toBe(503);
          expect((await res.json()).code).toBe('DEVICE_UNREACHABLE');
          expect(db.update).not.toHaveBeenCalled();
        });
      });

      it('accepts a reconnect offer on an active session', async () => {
        primeOffer('active', { startCommandId: IN_FLIGHT_COMMAND, hasAnswer: true });
        readDesktopStartInFlight.mockResolvedValueOnce(IN_FLIGHT_COMMAND);

        const res = await offer();

        expect(res.status).toBe(200);
        expect(vi.mocked(sendCommandToAgent)).toHaveBeenCalledTimes(1);
      });

      it('releases the marker when the agent is unreachable', async () => {
        primeOffer('pending');
        vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);

        const res = await offer();

        expect(res.status).toBe(503);
        const [, command] = vi.mocked(sendCommandToAgent).mock.calls.at(-1) as unknown as [string, { id: string }];
        expect(releaseDesktopStartInFlight).toHaveBeenCalledWith(SESSION_ID, command.id);
      });

      it('releases the marker when the revocation lease cannot be minted', async () => {
        primeOffer('pending');
        prepareRevocationLeaseForStart.mockResolvedValueOnce({ ok: false, reason: 'redis_unavailable' } as never);

        const res = await offer();

        expect(res.status).toBe(503);
        expect(vi.mocked(sendCommandToAgent)).not.toHaveBeenCalled();
        expect(releaseDesktopStartInFlight).toHaveBeenCalledWith(SESSION_ID, expect.stringMatching(/^desk-start-/));
      });

      it('releases the marker when the request throws after the commit', async () => {
        primeOffer('pending');
        prepareRevocationLeaseForStart.mockRejectedValueOnce(new Error('lease mint exploded'));

        const res = await offer();

        expect(res.status).toBe(500);
        expect(vi.mocked(sendCommandToAgent)).not.toHaveBeenCalled();
        expect(releaseDesktopStartInFlight).toHaveBeenCalledWith(SESSION_ID, expect.stringMatching(/^desk-start-/));
      });

      it('releases the marker when the start was superseded before dispatch', async () => {
        getSessionWithOrgCheck.mockResolvedValue({
          session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
          device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1' },
        });
        // Commit returns generation 1; the pre-send re-read sees 2.
        rigDesktopStartIntent({ lockedStatus: 'pending', committedGeneration: 1n, rereadGeneration: 2n });

        const res = await offer();

        expect(res.status).toBe(409);
        expect(vi.mocked(sendCommandToAgent)).not.toHaveBeenCalled();
        expect(releaseDesktopStartInFlight).toHaveBeenCalledWith(SESSION_ID, expect.stringMatching(/^desk-start-/));
      });

      it('keeps the marker once the start reached the agent', async () => {
        primeOffer('pending');

        const res = await offer();

        expect(res.status).toBe(200);
        expect(releaseDesktopStartInFlight).not.toHaveBeenCalled();
      });
    });

    describe('offer consent start gates', () => {
      const consentPrompt = {
        mode: 'consent',
        technicianName: null,
        technicianEmail: null,
        orgName: null,
        consentUnavailableBehavior: 'block',
        consentTimeoutMs: 30000,
        notifyOnEnd: true,
        showIndicator: true,
      };

      function offer() {
        return app.request(`/remote/sessions/${SESSION_ID}/offer`, {
          method: 'POST',
          headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
          body: offerBody,
        });
      }

      it.each([0, 3, undefined])('refuses a consent-mode start before dispatch when the agent reports consent prompt protocol %s', async (version) => {
        getSessionWithOrgCheck.mockResolvedValue({
          session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
          device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1', consentPromptProtocolVersion: version },
        });
        rigOfferUpdate();
        vi.mocked(buildRemoteSessionPromptPayload).mockResolvedValueOnce(consentPrompt as never);

        const res = await offer();

        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.code).toBe('CONSENT_UPGRADE_REQUIRED');
        expect(body.error).toMatch(/update the agent/i);
        // Refused before the start intent is committed and before any dispatch.
        expect(db.update).not.toHaveBeenCalled();
        expect(vi.mocked(sendCommandToAgent)).not.toHaveBeenCalled();
      });

      it.each([1, 2])('dispatches a consent-mode start to an agent on consent prompt protocol %s', async (version) => {
        getSessionWithOrgCheck.mockResolvedValue({
          session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
          device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1', consentPromptProtocolVersion: version },
        });
        rigOfferUpdate();
        vi.mocked(buildRemoteSessionPromptPayload).mockResolvedValueOnce(consentPrompt as never);

        const res = await offer();

        expect(res.status).toBe(200);
        expect(vi.mocked(sendCommandToAgent)).toHaveBeenCalled();
      });

      it('does not gate a notify-mode start on the consent prompt protocol', async () => {
        getSessionWithOrgCheck.mockResolvedValue({
          session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
          device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1', consentPromptProtocolVersion: 0 },
        });
        rigOfferUpdate();
        vi.mocked(buildRemoteSessionPromptPayload).mockResolvedValueOnce({ ...consentPrompt, mode: 'notify' } as never);

        const res = await offer();

        expect(res.status).toBe(200);
        expect(vi.mocked(sendCommandToAgent)).toHaveBeenCalled();
      });

      it('refuses the start when the prompt policy cannot be resolved', async () => {
        getSessionWithOrgCheck.mockResolvedValue({
          session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
          device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1', consentPromptProtocolVersion: 1 },
        });
        rigOfferUpdate();
        vi.mocked(buildRemoteSessionPromptPayload).mockRejectedValueOnce(
          new RemoteSessionPromptPolicyError(DEVICE_IN_ALLOWED, 'statement timeout'),
        );

        const res = await offer();

        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body.code).toBe('REMOTE_PROMPT_POLICY_UNAVAILABLE');
        expect(db.update).not.toHaveBeenCalled();
        expect(vi.mocked(sendCommandToAgent)).not.toHaveBeenCalled();
      });
    });
  });

  describe('existing-session capability reauthorization', () => {
    const forbidden = {
      session: {
        id: SESSION_ID,
        userId: 'user-1',
        type: 'desktop',
        status: 'connecting',
        deviceId: DEVICE_IN_FORBIDDEN,
        iceCandidates: [],
      },
      device: {
        id: DEVICE_IN_FORBIDDEN,
        orgId: ORG_ID,
        siteId: FORBIDDEN_SITE,
        agentId: 'agent-1',
      },
    };

    it.each([
      {
        label: 'WebSocket ticket',
        path: `/remote/sessions/${SESSION_ID}/ws-ticket`,
        method: 'POST',
        body: undefined,
      },
      {
        label: 'desktop connect code',
        path: `/remote/sessions/${SESSION_ID}/desktop-connect-code`,
        method: 'POST',
        body: undefined,
      },
      {
        label: 'ICE server credentials',
        path: `/remote/ice-servers?sessionId=${SESSION_ID}`,
        method: 'GET',
        body: undefined,
      },
      {
        label: 'WebRTC answer',
        path: `/remote/sessions/${SESSION_ID}/answer`,
        method: 'POST',
        body: JSON.stringify({ answer: 'v=0' }),
      },
      {
        label: 'ICE candidate',
        path: `/remote/sessions/${SESSION_ID}/ice`,
        method: 'POST',
        body: JSON.stringify({ candidate: { candidate: 'candidate:1' } }),
      },
    ])('denies $label after site access is revoked, before any side effect', async ({ path, method, body }) => {
      getSessionWithOrgCheck.mockResolvedValue(forbidden);

      const res = await app.request(path, {
        method,
        headers: {
          Authorization: 'Bearer t',
          'x-restrict-site': ALLOWED_SITE,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body,
      });

      if (path.endsWith('/answer')) {
        // The coordinated consent repair retires this user-authenticated sink.
        expect(res.status).toBe(404);
        expect(await res.text()).toBe('404 Not Found');
      } else {
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED });
      }
      expect(db.update).not.toHaveBeenCalled();
      expect(createWsTicket).not.toHaveBeenCalled();
      expect(createDesktopConnectCode).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'WebSocket ticket', path: `/remote/sessions/${SESSION_ID}/ws-ticket`, method: 'POST', body: undefined },
      { label: 'desktop connect code', path: `/remote/sessions/${SESSION_ID}/desktop-connect-code`, method: 'POST', body: undefined },
      { label: 'ICE server credentials', path: `/remote/ice-servers?sessionId=${SESSION_ID}`, method: 'GET', body: undefined },
      { label: 'ICE candidate', path: `/remote/sessions/${SESSION_ID}/ice`, method: 'POST', body: JSON.stringify({ candidate: { candidate: 'candidate:1' } }) },
    ])(
      'denies $label after the remote-access policy is disabled mid-session, before any side effect',
      async ({ path, method, body }) => {
        // Same device/site the caller IS allowed to reach: the only thing that
        // changed is the live policy, so this cannot pass on the site branch.
        getSessionWithOrgCheck.mockResolvedValue({
          ...forbidden,
          session: { ...forbidden.session, deviceId: DEVICE_IN_ALLOWED },
          device: { ...forbidden.device, id: DEVICE_IN_ALLOWED, siteId: ALLOWED_SITE },
        });
        // ...Once: the default `{allowed:true}` set in beforeEach must survive
        // for the suites that follow (vi.clearAllMocks does not restore
        // implementations, only call records).
        checkRemoteAccess.mockReturnValueOnce(
          Promise.resolve({ allowed: false, reason: 'Remote desktop is disabled by policy' })
        );

        const res = await app.request(path, {
          method,
          headers: {
            Authorization: 'Bearer t',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body,
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Remote desktop is disabled by policy' });
        expect(db.update).not.toHaveBeenCalled();
        expect(createWsTicket).not.toHaveBeenCalled();
        expect(createDesktopConnectCode).not.toHaveBeenCalled();
      }
    );
  });

  describe('POST /sessions/:id/desktop-connect-code: Cache-Control (#9557 W4)', () => {
    const connectCodeRequest = () => app.request(`/remote/sessions/${SESSION_ID}/desktop-connect-code`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });

    function rigAllowedSession() {
      getSessionWithOrgCheck.mockResolvedValue({
        session: { id: SESSION_ID, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_IN_ALLOWED },
        device: { id: DEVICE_IN_ALLOWED, orgId: ORG_ID, siteId: ALLOWED_SITE, agentId: 'agent-1' },
      });
    }

    it('marks the minted code no-store', async () => {
      rigAllowedSession();
      vi.mocked(createDesktopConnectCode).mockResolvedValueOnce({ code: 'one-time-code', expiresInSeconds: 60 } as never);

      const res = await connectCodeRequest();

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ code: 'one-time-code' });
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    });

    it('marks a missing session no-store', async () => {
      getSessionWithOrgCheck.mockResolvedValue(null);

      const res = await connectCodeRequest();

      expect(res.status).toBe(404);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    });

    it('marks a refused mint no-store', async () => {
      rigAllowedSession();
      checkRemoteAccess.mockReturnValueOnce(Promise.resolve({ allowed: false, reason: 'Remote desktop is disabled by policy' }));

      const res = await connectCodeRequest();

      expect(res.status).toBe(403);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    });

    it('marks a failed mint no-store', async () => {
      rigAllowedSession();
      vi.mocked(createDesktopConnectCode).mockRejectedValueOnce(new Error('redis down'));

      const res = await connectCodeRequest();

      expect(res.status).toBe(503);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    });
  });

  it('a WebSocket ticket names the agent and returns what the mint returned, slot URL included (#13656 W3a1)', async () => {
    getSessionWithOrgCheck.mockResolvedValue({
      session: { id: SESSION_ID, type: 'terminal', status: 'active', deviceId: DEVICE_IN_ALLOWED, userId: 'user-1' },
      device: { id: DEVICE_IN_ALLOWED, siteId: ALLOWED_SITE, orgId: ORG_ID, agentId: 'agent-1', status: 'online' },
    });
    const issued = { ticket: 'tkt', expiresInSeconds: 60, slotUrl: '/i/api-2' };
    vi.mocked(createWsTicket).mockResolvedValueOnce(issued);

    const res = await app.request(`/remote/sessions/${SESSION_ID}/ws-ticket`, {
      method: 'POST', headers: { Authorization: 'Bearer t' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(issued);
    expect(createWsTicket).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION_ID, agentId: 'agent-1' }));
  });

  it('passes the parked-device code through when a live session\'s device is parked', async () => {
    getSessionWithOrgCheck.mockResolvedValue({
      session: { id: SESSION_ID, type: 'desktop', status: 'active', deviceId: DEVICE_IN_ALLOWED, userId: 'user-1' },
      device: { id: DEVICE_IN_ALLOWED, siteId: ALLOWED_SITE, orgId: ORG_ID, agentId: 'agent-1', status: 'online' },
    });
    checkRemoteAccess.mockReturnValueOnce(Promise.resolve({
      allowed: false,
      code: 'DEVICE_PENDING_ASSIGNMENT',
      reason: 'This device is waiting to be assigned to an organization; remote access is unavailable until then',
    } as never));

    const res = await app.request(`/remote/sessions/${SESSION_ID}/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'DEVICE_PENDING_ASSIGNMENT' }));
    expect(createWsTicket).not.toHaveBeenCalled();
  });

  // TURN credential mint budget wiring. Sliding-window
  // mechanics live in the shared `rateLimiter` service and are covered there;
  // this just proves the route consults `checkTurnCredentialMintRateLimit`
  // for an otherwise-fully-authorized request, and mints nothing when it
  // reports the budget is exhausted.
  describe('GET /remote/ice-servers — mint rate limit', () => {
    it('returns 429 and does not mint credentials when the per-user mint budget is exhausted', async () => {
      getSessionWithOrgCheck.mockResolvedValue({
        session: {
          id: SESSION_ID,
          userId: 'user-1',
          type: 'desktop',
          status: 'active',
          deviceId: DEVICE_IN_ALLOWED,
          iceCandidates: [],
        },
        device: {
          id: DEVICE_IN_ALLOWED,
          orgId: ORG_ID,
          siteId: ALLOWED_SITE,
          agentId: 'agent-1',
        },
      });
      checkTurnCredentialMintRateLimit.mockResolvedValueOnce({ allowed: false });

      const res = await app.request(`/remote/ice-servers?sessionId=${SESSION_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer t' },
      });

      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({
        error: 'Too many ICE server requests. Please try again later.',
        code: ERROR_CODES.RATE_LIMITED,
      });
      expect(checkTurnCredentialMintRateLimit).toHaveBeenCalledWith('user-1');
    });
  });
});

// ---------------------------------------------------------------------------
// Revocation-lease capability gate (fail-closed desktop sessions)
// ---------------------------------------------------------------------------

describe('remote sessions — revocation-lease capability gate', () => {
  const SESSION_ID2 = '11111111-1111-4111-8111-111111111111';
  const DEVICE_ID2 = '22222222-2222-4222-8222-222222222222';
  const ORG_ID2 = '33333333-3333-4333-8333-333333333333';
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    isDesktopStartCapable.mockResolvedValue(true);
    prepareRevocationLeaseForStart.mockResolvedValue({
      ok: true,
      lease: LEASE_FIXTURE,
    });
    partnerTrustMode.mockReturnValue('off');
    app = new Hono();
    app.route('/remote', sessionRoutes);
  });

  function rigDeviceOnline() {
    getDeviceWithOrgCheck.mockResolvedValue({
      id: DEVICE_ID2,
      orgId: ORG_ID2,
      siteId: null,
      agentId: 'agent-1',
      hostname: 'host-1',
      osType: 'linux',
      status: 'online',
    });
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as never);
    (db as any).insert = vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([
          { id: SESSION_ID2, deviceId: DEVICE_ID2, userId: 'user-1', type: 'desktop', status: 'pending', createdAt: new Date() },
        ]),
      }),
    });
  }

  it('refuses to CREATE a desktop session against an agent with no lease support (503 agent_upgrade_required)', async () => {
    rigDeviceOnline();
    isDesktopStartCapable.mockResolvedValue(false);

    const res = await app.request('/remote/sessions', {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID2, type: 'desktop' }),
    });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('agent_upgrade_required');
    expect((db as any).insert).not.toHaveBeenCalled();
  });

  it('fails CLOSED when the capability probe itself throws', async () => {
    rigDeviceOnline();
    isDesktopStartCapable.mockRejectedValue(new Error('db down'));

    const res = await app.request('/remote/sessions', {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID2, type: 'desktop' }),
    });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('agent_upgrade_required');
  });

  // The 503 must carry a machine-readable `code`, like every sibling lease 503
  // on this route and in desktopWs.ts. Two renderers have to agree on that:
  // Hono's DEFAULT handler (which this bare test app uses) calls
  // `getResponse()`, while the real app installs its own `onError`. A body of
  // `{error, message}` alone leaves the client unable to tell this apart from
  // any other 503 and is what shipped first.
  it('refuses to CREATE a desktop session with 503 lease_unavailable when the epoch baseline cannot be read', async () => {
    rigDeviceOnline();
    // db.select is unrigged here, so readPermissionsEpoch throws and resolves
    // to a null baseline — the "DB blip at create time" case.
    vi.mocked(db.select).mockImplementation(() => {
      throw new Error('db down');
    });

    const res = await app.request('/remote/sessions', {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID2, type: 'desktop' }),
    });

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe('lease_unavailable');
    expect(body.error).toMatch(/temporarily unavailable/i);
    // Fail CLOSED: no unrenewable session row is minted.
    expect((db as any).insert).not.toHaveBeenCalled();
  });

  it('does NOT gate terminal sessions on the desktop lease capability', async () => {
    rigDeviceOnline();
    isDesktopStartCapable.mockResolvedValue(false);

    const res = await app.request('/remote/sessions', {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID2, type: 'terminal' }),
    });

    expect(res.status).toBe(201);
    expect(isDesktopStartCapable).not.toHaveBeenCalled();
  });

  function rigOffer() {
    getSessionWithOrgCheck.mockResolvedValue({
      session: { id: SESSION_ID2, userId: 'user-1', type: 'desktop', status: 'pending', deviceId: DEVICE_ID2 },
      device: { id: DEVICE_ID2, orgId: ORG_ID2, siteId: null, agentId: 'agent-1' },
    });
    rigDesktopStartIntent({ lockedStatus: 'pending' });
  }

  const offerBody = JSON.stringify({ offer: 'v=0\r\n' });

  it('refuses the OFFER with 503 agent_upgrade_required and sends NO start_desktop', async () => {
    rigOffer();
    prepareRevocationLeaseForStart.mockResolvedValue({ ok: false, reason: 'agent_upgrade_required' });

    const res = await app.request(`/remote/sessions/${SESSION_ID2}/offer`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: offerBody,
    });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('agent_upgrade_required');
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('refuses the OFFER with 503 lease_unavailable when the lease cannot be minted', async () => {
    rigOffer();
    prepareRevocationLeaseForStart.mockResolvedValue({ ok: false, reason: 'session_unavailable' });

    const res = await app.request(`/remote/sessions/${SESSION_ID2}/offer`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: offerBody,
    });

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('lease_unavailable');
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('carries the revocationLease block in the start_desktop payload', async () => {
    rigOffer();

    const res = await app.request(`/remote/sessions/${SESSION_ID2}/offer`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: offerBody,
    });

    expect(res.status).toBe(200);
    expect(sendCommandToAgent).toHaveBeenCalledWith('agent-1', expect.objectContaining({
      type: 'start_desktop',
      payload: expect.objectContaining({
        revocationLease: expect.objectContaining({ renewEverySec: 25, graceSec: 90 }),
      }),
    }));
  });
});

describe('POST /remote/sessions/:id/lease/renew', () => {
  const SESSION_ID3 = '44444444-4444-4444-8444-444444444444';
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/remote', sessionRoutes);
  });

  it('renews and returns the lease window', async () => {
    renewRevocationLease.mockResolvedValue({
      status: 'renewed', expiresAt: 111, hardDeadline: 222, renewEverySec: 25, graceSec: 90,
    });
    const res = await app.request(`/remote/sessions/${SESSION_ID3}/lease/renew`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'renewed', expiresAt: 111, hardDeadline: 222, renewEverySec: 25, graceSec: 90,
    });
    expect(renewRevocationLease).toHaveBeenCalledWith(SESSION_ID3, { expectUserId: 'user-1' });
  });

  it('answers 403 with the reason when the session is revoked', async () => {
    renewRevocationLease.mockResolvedValue({ status: 'revoked', reason: 'permissions_changed' });
    const res = await app.request(`/remote/sessions/${SESSION_ID3}/lease/renew`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ status: 'revoked', reason: 'permissions_changed' });
  });

  it('answers 503 lease_unavailable on an infrastructure failure — never a revocation', async () => {
    renewRevocationLease.mockResolvedValue({ status: 'unavailable' });
    const res = await app.request(`/remote/sessions/${SESSION_ID3}/lease/renew`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('lease_unavailable');
  });

  it('answers 403 for a caller who does not own the session', async () => {
    renewRevocationLease.mockResolvedValue({ status: 'forbidden' });
    const res = await app.request(`/remote/sessions/${SESSION_ID3}/lease/renew`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(403);
    expect((await res.json()).status).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// POST /remote/sessions/:id/end — transition reauthorization + terminal-write
// safety.
// ---------------------------------------------------------------------------

describe('POST /remote/sessions/:id/end', () => {
  let app: Hono;

  const liveSession = {
    session: {
      id: SESSION_ID,
      userId: 'user-1',
      type: 'desktop',
      status: 'active',
      deviceId: DEVICE_IN_FORBIDDEN,
      startedAt: new Date('2026-01-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      bytesTransferred: null,
      recordingUrl: null,
    },
    device: {
      id: DEVICE_IN_FORBIDDEN,
      orgId: ORG_ID,
      siteId: FORBIDDEN_SITE,
      agentId: 'agent-1',
      hostname: 'host-1',
    },
  };

  // db.update(...).set(...).where(...).returning()
  function rigEndUpdate(rows: unknown[]) {
    const where = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(rows) });
    vi.mocked(db.update).mockReturnValueOnce({
      set: vi.fn().mockReturnValue({ where }),
    } as never);
    return where;
  }

  // The post-race re-read: db.select(...).from(...).where(...).limit(1)
  function rigStatusReread(rows: unknown[]) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
      }),
    } as never);
  }

  function endRequest(headers: Record<string, string> = {}) {
    return app.request(`/remote/sessions/${SESSION_ID}/end`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({}),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.update).mockReset();
    getSessionWithOrgCheck.mockReset();
    getSessionWithOrgCheck.mockResolvedValue(liveSession);
    checkRemoteAccess.mockReturnValue(Promise.resolve({ allowed: true }));
    revokeViewerSession.mockResolvedValue(undefined);
    dispatchCommandToAgent.mockResolvedValue({ status: 'sent', via: 'local' });
    captureMessage.mockReset();
    captureException.mockReset();
    app = new Hono();
    app.route('/remote', sessionRoutes);
  });

  // The terminal-intent contract's returning() is unqualified on End (the
  // route calls toTerminalSessionRow(updated) on the full row), so the mocked
  // row must carry the generation/phase columns or that call throws.
  const endTerminalFields = { terminalGeneration: 1n, terminationPhase: 'pending' as const };

  // #4142: End runs inside the auth middleware's request transaction, and the
  // relay refuses to run inside a held DB context. The stop must be sent from
  // outside it, or a stream on another instance keeps running after End.
  it('sends stop_desktop outside the request DB context', async () => {
    rigEndUpdate([{ id: SESSION_ID, status: 'disconnected', endedAt: new Date(), durationSeconds: 1, bytesTransferred: null, ...endTerminalFields }]);
    let outsideDepth = 0;
    let depthAtSend = -1;
    vi.mocked(runOutsideDbContext).mockImplementation(((fn: () => unknown) => {
      outsideDepth += 1;
      try { return fn(); } finally { outsideDepth -= 1; }
    }) as never);
    dispatchCommandToAgent.mockImplementation(async () => {
      depthAtSend = outsideDepth;
      return { status: 'sent', via: 'relay' };
    });

    const res = await endRequest();

    expect(res.status).toBe(200);
    expect(dispatchCommandToAgent).toHaveBeenCalledTimes(1);
    expect(depthAtSend).toBeGreaterThan(0);
  });

  it('dispatches stop_desktop through the durable relay, never the socket-local send', async () => {
    rigEndUpdate([{ id: SESSION_ID, status: 'disconnected', endedAt: new Date(), durationSeconds: 1, bytesTransferred: null, ...endTerminalFields }]);

    const res = await endRequest();

    expect(res.status).toBe(200);
    // The agent's command socket routinely lives on another API replica, where
    // sendCommandToAgent silently returns false and the stream keeps running.
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    // The generation is bound into both the command id and the payload
    // so the agent's fence and the API's confirm can bind the
    // stop back to this exact terminal decision.
    expect(dispatchCommandToAgent).toHaveBeenCalledWith('agent-1', {
      id: `desk-stop-${SESSION_ID}-1`,
      type: 'stop_desktop',
      payload: { sessionId: SESSION_ID, terminalGeneration: '1' },
    });
  });

  it('does not await the relay ack — the response lands before the dispatch settles', async () => {
    rigEndUpdate([{ id: SESSION_ID, status: 'disconnected', endedAt: new Date(), durationSeconds: 1, bytesTransferred: null, ...endTerminalFields }]);
    // The relay branch polls Redis for up to 5s. Awaiting it inside the auth
    // middleware's ambient request transaction is the #1105 pool-poison
    // pattern, so the handler must return without it.
    let settle: (o: { status: string; via?: string }) => void = () => {};
    dispatchCommandToAgent.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));

    const res = await endRequest();

    expect(res.status).toBe(200);
    expect(dispatchCommandToAgent).toHaveBeenCalled();
    settle({ status: 'sent', via: 'relay' });
  });

  it('warns and reports to Sentry when the relay reports the stop was NOT delivered', async () => {
    rigEndUpdate([{ id: SESSION_ID, status: 'disconnected', endedAt: new Date(), durationSeconds: 1, bytesTransferred: null, ...endTerminalFields }]);
    // dispatchCommandToAgent RESOLVES with a status; it does not throw. A bare
    // try/catch around it would therefore be silent for every real
    // non-delivery — which is the case that leaves the peer-to-peer stream up.
    dispatchCommandToAgent.mockResolvedValueOnce({ status: 'offline' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await endRequest();
    expect(res.status).toBe(200);

    await vi.waitFor(() => expect(captureMessage).toHaveBeenCalled());
    expect(captureMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ eventCode: 'remote_desktop_stop_undelivered' })
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(SESSION_ID));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('offline'));
    warn.mockRestore();
  });

  it('distinguishes a faulted relay from an undelivered stop', async () => {
    rigEndUpdate([{ id: SESSION_ID, status: 'disconnected', endedAt: new Date(), durationSeconds: 1, bytesTransferred: null, ...endTerminalFields }]);
    dispatchCommandToAgent.mockResolvedValueOnce({ status: 'infrastructure_error', message: 'relay enqueue failed' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await endRequest();

    await vi.waitFor(() => expect(captureMessage).toHaveBeenCalled());
    expect(captureMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ eventCode: 'remote_desktop_stop_dispatch_failed' })
    );
    warn.mockRestore();
  });

  it('still answers 200 when the relay throws (teardown is best-effort, the row is already terminal)', async () => {
    rigEndUpdate([{ id: SESSION_ID, status: 'disconnected', endedAt: new Date(), durationSeconds: 1, bytesTransferred: null, ...endTerminalFields }]);
    dispatchCommandToAgent.mockRejectedValueOnce(new Error('relay down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await endRequest();

    expect(res.status).toBe(200);
    expect(revokeViewerSession).toHaveBeenCalledWith(SESSION_ID);
    await vi.waitFor(() => expect(captureException).toHaveBeenCalled());
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      undefined,
      { event_code: 'remote_desktop_stop_dispatch_failed' }
    );
    error.mockRestore();
  });

  // The viewer token must not stay replayable behind a 200: a failed
  // revocation is audited, the agent is still stopped, and End answers 500.
  it('fails (after audit and the agent stop) when the viewer token cannot be revoked', async () => {
    const update = rigEndUpdate([{ id: SESSION_ID, status: 'disconnected', endedAt: new Date(), durationSeconds: 1, bytesTransferred: null, ...endTerminalFields }]);
    revokeViewerSession.mockRejectedValueOnce(new Error('viewer session revocation unavailable'));

    const res = await endRequest();

    expect(res.status).toBe(500);
    expect(update).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logSessionAudit)).toHaveBeenCalledWith(
      'session_ended', 'user-1', ORG_ID, expect.objectContaining({ sessionId: SESSION_ID }), '10.0.0.1',
    );
    expect(dispatchCommandToAgent).toHaveBeenCalledWith('agent-1', expect.objectContaining({ type: 'stop_desktop' }));
  });

  it('refuses to overwrite a `denied` row — both End guards share one live-status list', async () => {
    getSessionWithOrgCheck.mockResolvedValue({
      ...liveSession,
      session: { ...liveSession.session, status: 'denied' },
    });

    const res = await endRequest();

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Session is already ended', status: 'denied' });
    expect(db.update).not.toHaveBeenCalled();
    expect(dispatchCommandToAgent).not.toHaveBeenCalled();
  });

  it('guards the UPDATE on the live statuses so a concurrently-failed row is not overwritten', async () => {
    const where = rigEndUpdate([]);      // lost the race: no live row matched
    rigStatusReread([{ status: 'failed' }]);

    const res = await endRequest();

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Session is already ended', status: 'failed' });
    // The predicate must actually carry the live-status allowlist, otherwise
    // the "no row matched" branch above could never be reached in production.
    const predicate = JSON.stringify(where.mock.calls[0]?.[0] ?? null);
    for (const live of ['pending', 'connecting', 'active']) {
      expect(predicate).toContain(live);
    }
    // A row that is already terminal must not be told to stop again, and above
    // all must not have its recorded failure rewritten as an operator End.
    expect(dispatchCommandToAgent).not.toHaveBeenCalled();
  });

  it('answers 404 when the session row is gone by the time the guarded UPDATE runs', async () => {
    rigEndUpdate([]);
    rigStatusReread([]);

    const res = await endRequest();

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Session not found', code: ERROR_CODES.NOT_FOUND });
  });

  it('denies a caller narrowed away from the device site, before any write or teardown', async () => {
    const res = await endRequest({ 'x-restrict-site': ALLOWED_SITE });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED });
    expect(db.update).not.toHaveBeenCalled();
    expect(dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(revokeViewerSession).not.toHaveBeenCalled();
  });

  it('does NOT gate End on the remote-access policy — a disabled policy must never strand a live stream', async () => {
    rigEndUpdate([{ id: SESSION_ID, status: 'disconnected', endedAt: new Date(), durationSeconds: 1, bytesTransferred: null, ...endTerminalFields }]);

    const res = await endRequest();

    expect(res.status).toBe(200);
    expect(checkRemoteAccess).not.toHaveBeenCalled();
    expect(dispatchCommandToAgent).toHaveBeenCalled();
  });
});
