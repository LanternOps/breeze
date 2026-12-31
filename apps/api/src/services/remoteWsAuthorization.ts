import { and, eq, isNull } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  devices,
  organizationUsers,
  organizations,
  partners,
  partnerUsers,
  remoteSessions,
  tunnelSessions,
  users,
} from '../db/schema';
import { checkRemoteAccess } from './remoteAccessPolicy';
import { getRolePermissionGrants } from './roleInheritance';
import { checkVncConsentGate } from '../routes/remote/vncConsentGate';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { evaluateCapabilityContinuationForState } from './partnerTrust';
import {
  consumeWsTicket,
  type ConsumeWsTicketResult,
} from './remoteSessionAuth';
import type { RemoteTicketOwner } from './remoteTicketOwner';
import { getRedis } from './redis';
import { lookupTimestampRevocation, type RevocationLookup } from './tokenRevocation';
import { sessionSignInState, type SessionSignInState } from './remoteSessionSignIn';
import { warnUnanswered, withLiveCheckTimeout } from './remoteLiveCheck';
import { safeErrorMessage } from './aiModels/safeDbError';
import { rateLimiter } from './rate-limit';
import {
  PERMISSIONS,
  type Permission,
} from './permissions';
import type {
  RemoteConnectionIdentity,
  RemoteWsKind,
} from './remoteWsOwnership';
import { tightenStatementTimeout } from '../db/lockTimeout';
import { agentMayStillReturnHere } from './agentReconnectGrace';
import { AGENT_MOVED_REASON } from './remoteSessionMove';
import { isSignedOutDesktopRow, isViewerFailureDiagnosticRow } from './viewerFailureDiagnostics';

const ACTIVE_SESSION_STATES = ['pending', 'connecting', 'active'];
const REMOTE_WS_RATE_LIMIT = 10;
const REMOTE_WS_RATE_WINDOW_SECONDS = 60;

export type RemoteWsAuthMode = 'post_upgrade' | 'pre_upgrade';

export interface ValidatedRemoteWsContext {
  sessionId: string;
  sessionType: RemoteWsKind;
  userId: string;
  orgId: string;
  siteId: string | null;
  deviceId: string;
  agentId: string;
  deviceHostname?: string;
  deviceOsType?: string;
  tunnelType?: 'vnc' | 'proxy';
  permission: {
    resource: typeof PERMISSIONS.REMOTE_ACCESS.resource;
    action: typeof PERMISSIONS.REMOTE_ACCESS.action;
  };
  ticketAssurance:
    | { kind: 'mfa_v2'; mfaSatisfied: true }
    | { kind: 'legacy_viewer_compatibility'; mfaSatisfied?: never }
    | { kind: 'legacy_unversioned_v0'; mfaSatisfied?: never };
  ticketJti: string | null;
  /** The agent socket a V3 ticket names; the route re-proves it before using the local socket. */
  owner?: RemoteTicketOwner;
  connection: RemoteConnectionIdentity;
}

export interface ConsumedRemoteWsTicketContext {
  sessionId: string;
  sessionType: RemoteWsKind;
  userId: string;
  ticketAssurance: ValidatedRemoteWsContext['ticketAssurance'];
  ticketJti: string | null;
  owner?: RemoteTicketOwner;
}

export type RemoteWsTicketIntakeResult =
  | { ok: true; ticket: ConsumedRemoteWsTicketContext }
  | {
      ok: false;
      status: 401 | 403 | 503;
      reason:
        | 'ticket_missing'
        | 'ticket_invalid'
        | 'ticket_mismatch'
        | 'ticket_version_not_allowed'
        | 'mfa_unassured'
        | 'authorization_unavailable';
    };

export type RemoteWsAuthorizationResult =
  | { ok: true; context: Omit<ValidatedRemoteWsContext, 'connection'> }
  | {
      ok: false;
      status: 403 | 404 | 429 | 503;
      reason:
        | 'user_inactive'
        | 'session_missing'
        | 'session_inactive'
        | 'session_not_owned'
        | 'site_denied'
        | 'permission_denied'
        | 'device_offline'
        | 'policy_denied'
        | 'partner_trust_denied'
        | 'rate_limited'
        | 'authorization_unavailable'
        | 'credential_revoked'
        | 'consent_required'
        | 'prompt_policy_unavailable';
    };

export type RemoteWsLiveAuthorizationResult =
  | { ok: true }
  | {
      ok: false;
      status: 403 | 404 | 503;
      reason: Exclude<Extract<RemoteWsAuthorizationResult, { ok: false }>['reason'], 'rate_limited'>;
    };

export type LiveRemoteSessionAuthorizationResult =
  | {
      ok: true;
      user: Pick<typeof users.$inferSelect, 'id' | 'email' | 'status' | 'partnerId'>;
      session: typeof remoteSessions.$inferSelect | typeof tunnelSessions.$inferSelect;
      device: typeof devices.$inferSelect;
    }
  | Exclude<RemoteWsAuthorizationResult, { ok: true }>;

export const REMOTE_WS_LIVE_AUTHORIZATION_TIMEOUT_MS = 2_000;

export type RemoteSessionContinuationResult =
  | {
      ok: true;
      context: Omit<ValidatedRemoteWsContext, 'connection' | 'ticketAssurance' | 'ticketJti' | 'owner'>;
    }
  | Exclude<RemoteWsAuthorizationResult, { ok: true }>;

function ticketAssurance(
  result: Extract<ConsumeWsTicketResult, { ok: true }>,
  mode: RemoteWsAuthMode,
): RemoteWsTicketIntakeResult {
  const base = {
    sessionId: result.sessionId,
    sessionType: result.sessionType as RemoteWsKind,
    userId: result.userId,
  };
  if (result.version === 2 || result.version === 3) {
    if (result.mfaSatisfied !== true) {
      return { ok: false, status: 403, reason: 'mfa_unassured' };
    }
    return {
      ok: true,
      ticket: {
        ...base,
        ticketAssurance: { kind: 'mfa_v2', mfaSatisfied: true },
        ticketJti: result.ticketJti,
        ...(result.version === 3 ? { owner: result.owner } : {}),
      },
    };
  }
  if (result.version === 1) {
    if (mode !== 'post_upgrade') {
      return { ok: false, status: 403, reason: 'ticket_version_not_allowed' };
    }
    return {
      ok: true,
      ticket: {
        ...base,
        ticketAssurance: { kind: 'legacy_viewer_compatibility' },
        ticketJti: result.ticketJti,
      },
    };
  }
  if (mode !== 'post_upgrade') {
    return { ok: false, status: 403, reason: 'ticket_version_not_allowed' };
  }
  return {
    ok: true,
    ticket: {
      ...base,
      ticketAssurance: { kind: 'legacy_unversioned_v0' },
      ticketJti: null,
    },
  };
}

export async function consumeRemoteWsUpgradeTicket(input: {
  sessionId: string;
  expectedType: RemoteWsKind;
  ticket: string | undefined;
  mode: RemoteWsAuthMode;
  caller: { ip: string; userAgent: string };
}): Promise<RemoteWsTicketIntakeResult> {
  if (!input.ticket) {
    return { ok: false, status: 401, reason: 'ticket_missing' };
  }

  let consumed: ConsumeWsTicketResult;
  try {
    consumed = await consumeWsTicket(input.ticket, input.caller);
  } catch {
    return { ok: false, status: 503, reason: 'authorization_unavailable' };
  }
  if (!consumed.ok) {
    if (consumed.reason === 'owner_unavailable') {
      return { ok: false, status: 503, reason: 'authorization_unavailable' };
    }
    return { ok: false, status: 401, reason: 'ticket_invalid' };
  }
  if (
    consumed.sessionId !== input.sessionId
    || consumed.sessionType !== input.expectedType
  ) {
    return { ok: false, status: 401, reason: 'ticket_mismatch' };
  }

  return ticketAssurance(consumed, input.mode);
}

function hasPermission(grants: Permission[], required: Permission): boolean {
  return grants.some((grant) => (
    (grant.resource === required.resource || grant.resource === '*')
    && (grant.action === required.action || grant.action === '*')
  ));
}

function partnerCanAccessOrg(
  membership: {
    orgAccess: 'all' | 'selected' | 'none';
    orgIds: string[] | null;
  },
  orgId: string,
): boolean {
  if (membership.orgAccess === 'all') return true;
  if (membership.orgAccess === 'selected') {
    return membership.orgIds?.includes(orgId) ?? false;
  }
  return false;
}

/** How long a periodic check waits for the Redis cutoff once Postgres has already answered. */
const SIGN_OUT_CUTOFF_TIMEOUT_MS = 500;

/** The cause is not in the result; without this line it would be lost. */
function reportUnansweredCheck(error: unknown): void {
  warnUnanswered('authority', `live access check failed: ${safeErrorMessage(error)}`);
}

/**
 * The user-wide cutoff in Redis, asked after the database and outside its
 * transaction. It can only add a refusal to what the recorded sign-in says. For
 * a session without a record an unreadable cutoff leaves the whole check
 * unanswered.
 *
 * The session row's own `createdAt` is the issued-at bound. Without it the
 * blanket marker would deny every check for this user for its full TTL,
 * including a session created after the sign-out; with it, only sessions that
 * predate the cutoff are denied.
 */
async function signOutCutoffDenies(
  userId: string,
  session: { createdAt: Date },
  signIn: SessionSignInState,
  accessMode: LiveAccessMode,
): Promise<boolean> {
  const lookup = lookupTimestampRevocation(userId, session.createdAt.getTime());
  // Only the periodic check is in a hurry. An admission waits for Redis as long
  // as the client's own command deadline allows.
  const cutoff = accessMode === 'live-recheck'
    ? await withLiveCheckTimeout<RevocationLookup>(lookup, 'unavailable', SIGN_OUT_CUTOFF_TIMEOUT_MS)
    : await lookup;
  if (cutoff === 'unavailable') {
    if (signIn === 'not_recorded') {
      throw new Error('sign-out cutoff could not be read for a session without a recorded sign-in');
    }
    warnUnanswered('cutoff', 'the sign-out cutoff in Redis could not be read; decided from the database');
  }
  return cutoff === 'revoked';
}

async function resolveRemoteWsLiveAuthority(
  consumed: Pick<ConsumedRemoteWsTicketContext, 'sessionId' | 'sessionType' | 'userId'>,
  bypassPolicyCache: boolean,
  statementTimeoutMs?: number,
  requiredPermissions: Permission[] = [PERMISSIONS.REMOTE_ACCESS],
  accessMode: LiveAccessMode = 'live',
) {
  const live = await readRemoteWsLiveAuthority(
    consumed, bypassPolicyCache, statementTimeoutMs, requiredPermissions, accessMode,
  );
  if ('denied' in live && live.denied !== undefined) return live;
  if (readsSignOutReason(consumed.sessionType, live.session, accessMode)) return live;
  if (await signOutCutoffDenies(live.user.id, live.session, live.signIn, accessMode)) {
    return { denied: 'credential_revoked' as const };
  }
  return live;
}

/** Read-only, and only for the desktop that a sign-out ended. All other checks still apply. */
function readsSignOutReason(
  sessionType: RemoteWsKind,
  session: { status: string; errorMessage: string | null },
  accessMode: LiveAccessMode,
): boolean {
  return accessMode === 'failure-diagnostics' && sessionType === 'desktop'
    && isSignedOutDesktopRow(session.status, session.errorMessage);
}

type LiveAccessMode = 'live' | 'live-recheck' | 'failure-diagnostics' | 'ended-by-move' | 'end';

async function readRemoteWsLiveAuthority(
  consumed: Pick<ConsumedRemoteWsTicketContext, 'sessionId' | 'sessionType' | 'userId'>,
  bypassPolicyCache: boolean,
  statementTimeoutMs: number | undefined,
  requiredPermissions: Permission[],
  accessMode: LiveAccessMode,
) {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    if (statementTimeoutMs !== undefined) {
      await tightenStatementTimeout(db, statementTimeoutMs);
    }
    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        status: users.status,
        partnerId: users.partnerId,
        authEpoch: users.authEpoch,
        mfaEpoch: users.mfaEpoch,
      })
      .from(users).where(eq(users.id, consumed.userId)).limit(1);
    if (!user || user.status !== 'active') return { denied: 'user_inactive' as const };

    const sessionRows = consumed.sessionType === 'tunnel'
      ? await db.select({ session: tunnelSessions, device: devices }).from(tunnelSessions)
          .innerJoin(devices, and(eq(tunnelSessions.deviceId, devices.id), eq(tunnelSessions.orgId, devices.orgId)))
          .where(eq(tunnelSessions.id, consumed.sessionId)).limit(1)
      : await db.select({
          session: remoteSessions,
          device: devices,
          partner: {
            id: partners.id,
            trustState: partners.trustState,
            probationEnrollments: partners.probationEnrollments,
          },
        }).from(remoteSessions)
          .innerJoin(devices, and(eq(remoteSessions.deviceId, devices.id), eq(remoteSessions.orgId, devices.orgId)))
          .innerJoin(organizations, eq(devices.orgId, organizations.id))
          .innerJoin(partners, eq(organizations.partnerId, partners.id))
          .where(eq(remoteSessions.id, consumed.sessionId)).limit(1);
    const joined = sessionRows[0];
    if (!joined) return { denied: 'session_missing' as const };
    if (joined.session.orgId !== joined.device.orgId) return { denied: 'session_not_owned' as const };
    const expectedDatabaseType = consumed.sessionType === 'tunnel' ? null : consumed.sessionType;
    if (expectedDatabaseType !== null && joined.session.type !== expectedDatabaseType) return { denied: 'session_missing' as const };
    if (joined.session.userId !== user.id) return { denied: 'session_not_owned' as const };

    // The sign-in this session was opened from has ended: sign-out, password
    // change, factor change, suspension, removal. Decided from the two rows just
    // read, so it holds when Redis is empty, away or behind.
    const signIn = sessionSignInState(joined.session, user);
    // The viewer may still read why its desktop ended, when that is the reason.
    if (signIn === 'ended' && !readsSignOutReason(consumed.sessionType, joined.session, accessMode)) {
      return { denied: 'credential_revoked' as const };
    }

    // Preserve the viewer's read-only failure status exception. All lifecycle,
    // membership/site, role and policy checks below still apply; callers that
    // can mint credentials, signal or relay always use the default live mode.
    const readingFailure = accessMode === 'failure-diagnostics' &&
      consumed.sessionType === 'desktop' &&
      isViewerFailureDiagnosticRow(joined.session.status, joined.session.errorMessage);
    // #13656 W3b: a proxied page whose tunnel ended because the agent moved is
    // told so. All checks below still apply; the caller relays nothing.
    const readingMove = accessMode === 'ended-by-move' &&
      consumed.sessionType === 'tunnel' && joined.session.errorMessage === AGENT_MOVED_REASON;
    const readOnly = readingFailure || readingMove;
    if (!ACTIVE_SESSION_STATES.includes(joined.session.status) && !readOnly) return { denied: 'session_inactive' as const };
    // #14399 item 1: the periodic check of a live session leaves the offline
    // decision to the reconnect grace while its agent may be back on this
    // process (services/agentReconnectGrace.ts): the device was written offline
    // when the socket ended, and the grace ends the session itself, with a
    // retryable reason, if the agent does not come back. Only `offline`, only
    // for the periodic check, only with slots; every check below still applies.
    const offlineDeferred = accessMode === 'live-recheck' && joined.device.status === 'offline'
      && agentMayStillReturnHere(joined.device.agentId);
    // #14991: a session can be ended with its device in any status, not only
    // online: offline, maintenance and the rest. Every other check still applies.
    const ending = accessMode === 'end';
    if (joined.device.status !== 'online' && !readOnly && !offlineDeferred && !ending) return { denied: 'device_offline' as const };

    const [organization] = await db
      .select({
        id: organizations.id,
        partnerId: organizations.partnerId,
        status: organizations.status,
        deletedAt: organizations.deletedAt,
      })
      .from(organizations)
      .where(eq(organizations.id, joined.session.orgId))
      .limit(1);
    if (
      !organization
      || organization.deletedAt !== null
      || !['active', 'trial'].includes(organization.status)
    ) {
      return { denied: 'session_not_owned' as const };
    }

    // Organization usability is subordinate to its owning partner. Match
    // getActiveOrgTenant's strict lifecycle contract: suspended, churned or
    // soft-deleted partners cannot retain remote-session authority through
    // an otherwise active organization. Key this lookup from the live
    // organization row so a stale user/token partner claim cannot select a
    // different tenant owner.
    const [owningPartner] = await db
      .select({
        id: partners.id,
        status: partners.status,
        trustState: partners.trustState,
        probationEnrollments: partners.probationEnrollments,
        deletedAt: partners.deletedAt,
      })
      .from(partners)
      .where(and(
        eq(partners.id, organization.partnerId),
        isNull(partners.deletedAt),
      ))
      .limit(1);
    if (
      !owningPartner
      || owningPartner.status !== 'active'
      || owningPartner.deletedAt !== null
    ) {
      return { denied: 'session_not_owned' as const };
    }

    const [orgMembershipRows, partnerMembershipRows] = await Promise.all([
      db.select({ roleId: organizationUsers.roleId, siteIds: organizationUsers.siteIds })
        .from(organizationUsers).where(and(eq(organizationUsers.userId, user.id), eq(organizationUsers.orgId, joined.session.orgId))).limit(1),
      db.select({ roleId: partnerUsers.roleId, orgAccess: partnerUsers.orgAccess, orgIds: partnerUsers.orgIds })
        .from(partnerUsers).where(and(eq(partnerUsers.userId, user.id), eq(partnerUsers.partnerId, user.partnerId))).limit(1),
    ]);
    const orgMembership = orgMembershipRows[0];
    const partnerMembership = partnerMembershipRows[0];
    let roleId: string | null = null;
    if (orgMembership?.roleId) {
      roleId = orgMembership.roleId;
      if (orgMembership.siteIds !== null && !orgMembership.siteIds.includes(joined.device.siteId)) return { denied: 'site_denied' as const };
    } else if (partnerMembership?.roleId && organization.partnerId === user.partnerId && partnerCanAccessOrg(partnerMembership, joined.session.orgId)) {
      roleId = partnerMembership.roleId;
    } else return { denied: 'session_not_owned' as const };

    // #9600: the role's own grants plus its "Inherit From" ancestors', from
    // the same walk getUserPermissions uses, so a member the HTTP
    // requirePermission gate admits is not refused here. This runs in a
    // system transaction, so every permitted ancestor is visible.
    const grants = await getRolePermissionGrants(roleId);
    if (!requiredPermissions.every((required) => hasPermission(grants, required))) return { denied: 'permission_denied' as const };

    const capability = consumed.sessionType === 'terminal' ? 'remoteTools'
      : consumed.sessionType === 'desktop' ? 'webrtcDesktop'
        : joined.session.type === 'vnc' ? 'vncRelay' : 'proxy';
    const policy = bypassPolicyCache
      ? await checkRemoteAccess(joined.device.id, capability, { bypassCache: true })
      : await checkRemoteAccess(joined.device.id, capability);
    if (policy.unverified) throw new Error('remote access policy could not be read');
    if (!policy.allowed) return { denied: 'policy_denied' as const };

    // VNC has no end-user consent prompt, so a VNC tunnel is refused on a
    // device whose prompt mode is `consent`. Checked here, in the same system
    // transaction, so admission, every ticket/code mint and each live
    // revalidation of an open relay see a switch to consent.
    if (consumed.sessionType === 'tunnel' && joined.session.type === 'vnc') {
      const consentGate = await checkVncConsentGate(joined.device.id);
      if (!consentGate.ok) {
        return {
          denied: consentGate.status === 409
            ? 'consent_required' as const
            : 'prompt_policy_unavailable' as const,
        };
      }
    }

    // Partner trust is re-proved from the live owning-partner row. Tunnel
    // sessions re-prove it on every authorization (WebSocket admission, live
    // revalidation, per-request HTTP proxy continuation, ticket and code
    // mints, viewer polls), so a trust change ends an open tunnel on its next
    // check without each caller opting in. Desktop/terminal sessions re-prove
    // it on their live revalidation tick.
    const reprovePartnerTrust = consumed.sessionType === 'tunnel' || bypassPolicyCache;
    if (reprovePartnerTrust && partnerTrustMode() !== 'off') {
      const trustPartner = consumed.sessionType === 'tunnel'
        ? owningPartner
        : ('partner' in joined ? joined.partner : null);
      if (!trustPartner) return { denied: 'partner_trust_denied' as const };
      const trust = evaluateCapabilityContinuationForState(
        'remote_control',
        {
          partnerId: trustPartner.id,
          deviceId: joined.device.id,
          orgId: joined.session.orgId,
          userId: user.id,
          detail: { stage: 'live', kind: consumed.sessionType },
        },
        trustPartner,
      );
      if (!trust.allow) return { denied: 'partner_trust_denied' as const };
    }
    return { user, session: joined.session, device: joined.device, signIn };
  }));
}

export async function authorizeLiveRemoteSessionAccess(
  subject: Pick<ConsumedRemoteWsTicketContext, 'sessionId' | 'sessionType' | 'userId'>,
  accessMode: 'live' | 'failure-diagnostics' | 'end' = 'live',
): Promise<LiveRemoteSessionAuthorizationResult> {
  try {
    const live = await resolveRemoteWsLiveAuthority(
      subject, false, undefined, [PERMISSIONS.REMOTE_ACCESS], accessMode,
    );
    if ('denied' in live && live.denied !== undefined) {
      const status = live.denied === 'session_missing' ? 404
        : live.denied === 'device_offline' || live.denied === 'prompt_policy_unavailable' ? 503 : 403;
      return { ok: false, status, reason: live.denied };
    }
    return { ok: true, user: live.user, session: live.session, device: live.device };
  } catch (error) {
    reportUnansweredCheck(error);
    return { ok: false, status: 503, reason: 'authorization_unavailable' };
  }
}

export async function revalidateRemoteWsAuthority(
  subject: Pick<ConsumedRemoteWsTicketContext, 'sessionId' | 'sessionType' | 'userId'>,
  statementTimeoutMs = REMOTE_WS_LIVE_AUTHORIZATION_TIMEOUT_MS,
): Promise<RemoteWsLiveAuthorizationResult> {
  try {
    // The periodic check of a live terminal or desktop socket.
    const live = await resolveRemoteWsLiveAuthority(
      subject,
      true,
      statementTimeoutMs,
      [PERMISSIONS.REMOTE_ACCESS],
      'live-recheck',
    );
    if ('denied' in live && live.denied !== undefined) {
      const status = live.denied === 'session_missing' ? 404
        : live.denied === 'device_offline' || live.denied === 'prompt_policy_unavailable' ? 503 : 403;
      return { ok: false, status, reason: live.denied };
    }
    return { ok: true };
  } catch (error) {
    reportUnansweredCheck(error);
    return { ok: false, status: 503, reason: 'authorization_unavailable' };
  }
}

export async function revalidateRemoteWsAuthorityBounded(
  subject: Pick<ConsumedRemoteWsTicketContext, 'sessionId' | 'sessionType' | 'userId'>,
  timeoutMs = REMOTE_WS_LIVE_AUTHORIZATION_TIMEOUT_MS,
): Promise<RemoteWsLiveAuthorizationResult> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const unavailable = new Promise<RemoteWsLiveAuthorizationResult>((resolve) => {
    timeout = setTimeout(() => resolve({ ok: false, status: 503, reason: 'authorization_unavailable' }), timeoutMs);
  });
  try { return await Promise.race([revalidateRemoteWsAuthority(subject, timeoutMs), unavailable]); }
  finally { if (timeout) clearTimeout(timeout); }
}

export async function authorizeRemoteSessionContinuation(
  consumed: Pick<ConsumedRemoteWsTicketContext, 'sessionId' | 'sessionType' | 'userId'>,
  requiredPermissions: Permission[] = [PERMISSIONS.REMOTE_ACCESS],
  /** `live-recheck`: the periodic check of a live tunnel socket (#14399 item 1). */
  accessMode: 'live' | 'live-recheck' | 'ended-by-move' = 'live',
): Promise<RemoteSessionContinuationResult> {
  try {
    const live = await resolveRemoteWsLiveAuthority(consumed, false, undefined, requiredPermissions, accessMode);
    if ('denied' in live && live.denied !== undefined) {
      const status = live.denied === 'session_missing'
        ? 404
        : live.denied === 'device_offline' || live.denied === 'prompt_policy_unavailable'
          ? 503
          : 403;
      return { ok: false, status, reason: live.denied };
    }

    return {
      ok: true,
      context: {
        sessionId: consumed.sessionId,
        sessionType: consumed.sessionType,
        userId: consumed.userId,
        orgId: live.session.orgId,
        siteId: live.device.siteId ?? null,
        deviceId: live.device.id,
        agentId: live.device.agentId,
        deviceHostname: live.device.hostname,
        deviceOsType: live.device.osType,
        ...(consumed.sessionType === 'tunnel'
          ? { tunnelType: live.session.type as 'vnc' | 'proxy' }
          : {}),
        permission: PERMISSIONS.REMOTE_ACCESS,
      },
    };
  } catch (error) {
    reportUnansweredCheck(error);
    return { ok: false, status: 503, reason: 'authorization_unavailable' };
  }
}

export async function authorizeConsumedRemoteWsTicket(
  consumed: ConsumedRemoteWsTicketContext,
): Promise<RemoteWsAuthorizationResult> {
  const requiredPermissions = consumed.sessionType === 'tunnel'
    ? [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE]
    : [PERMISSIONS.REMOTE_ACCESS];
  const authorized = await authorizeRemoteSessionContinuation(consumed, requiredPermissions);
  if (!authorized.ok) return authorized;

  try {
    const limit = await rateLimiter(
      getRedis(),
      `${consumed.sessionType}ws:conn:${consumed.userId}`,
      REMOTE_WS_RATE_LIMIT,
      REMOTE_WS_RATE_WINDOW_SECONDS,
    );
    if (!limit.allowed) {
      return { ok: false, status: 429, reason: 'rate_limited' };
    }
  } catch {
    return { ok: false, status: 503, reason: 'authorization_unavailable' };
  }

  return {
    ok: true,
    context: {
      ...authorized.context,
      ticketAssurance: consumed.ticketAssurance,
      ticketJti: consumed.ticketJti,
      ...(consumed.owner ? { owner: consumed.owner } : {}),
    },
  };
}
