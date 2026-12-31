/**
 * Fail-closed revocation lease for remote desktop sessions.
 *
 * A live WebRTC desktop session is peer-to-peer: once the answer is exchanged,
 * media, input and clipboard flow straight between viewer and agent with the
 * API server out of the loop. Nothing re-checked authorization for the life of
 * that session, so removing a technician's membership, changing their role,
 * narrowing their site scope or flipping their role's force_mfa left the live
 * screen/keyboard session running until the operator closed it.
 *
 * This module is the fix: the agent holds a short lease (60 s) that it renews
 * every 25 s over its command WebSocket, and every renew performs a LIVE
 * authorization recheck against Postgres. A definitive negative revokes the
 * session — the row goes `disconnected` with `errorMessage='revoked:<reason>'`
 * and the agent is told to stop the stream through the DURABLE relay. A
 * database failure is NOT a negative: it returns `unavailable`, the caller
 * answers 503 `lease_unavailable`, and the agent rides its 90 s grace window
 * before self-stopping. Redis only caches the hard deadline, so without Redis
 * the renewal is decided from Postgres and still granted.
 *
 * Naming: "revocation lease" throughout (`revocationLease*` / `RevocationLease`).
 * The agent already has an unrelated "desktop lease" (its helper-process
 * keepalive, `handlers_desktop_lease.go`), and the API already has a
 * "remote WS shared lease" (`remoteWsSharedLease.ts`, split-brain ownership for
 * the desktop AND terminal sockets). This module deliberately owns its OWN
 * constants and Redis keyspace so neither of those can be retuned by accident.
 */
import { and, eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  devices,
  organizations,
  organizationUsers,
  partners,
  partnerUsers,
  remoteSessions,
  userPasskeys,
  users,
} from '../db/schema';
import { getRedis } from './redis';
import { SIGNED_OUT_ERROR_MESSAGE } from './remoteSessionSignIn';
import { teardownDisconnectedSessions } from './remoteSessionTeardown';
import { commitDesktopTerminalIntent, type TerminalSessionRow } from './remoteDesktopTerminalIntent';
import { checkRemoteAccess, resolveDesktopSessionPolicy } from './remoteAccessPolicy';
import { getEffectiveMfaPolicy } from './mfaPolicy';
import { remoteDesktopFenceRequired } from '../config/env';

// ---------------------------------------------------------------------------
// Constants — owned here, never borrowed from remoteWsSharedLease.ts
// ---------------------------------------------------------------------------

/** How long a lease survives without a successful renew. */
export const REVOCATION_LEASE_TTL_MS = 60_000;
/** How often the agent / viewer is told to renew. */
export const REVOCATION_LEASE_RENEW_EVERY_MS = 25_000;
/**
 * Extra time past `expiresAt` the agent tolerates before self-stopping. This is
 * the outage budget: an API or Redis blip must not kill in-flight sessions, but
 * an agent that cannot reach the control plane at all must not hold control
 * indefinitely either.
 */
export const REVOCATION_LEASE_GRACE_MS = 90_000;
/**
 * Absolute ceiling on a desktop session, which policy can shorten but never
 * extend. `maxSessionDurationHours = 0` used to mean "unlimited"; it now
 * resolves to this cap, as does any stored value above it.
 */
export const REVOCATION_LEASE_HARD_CAP_MS = 12 * 60 * 60 * 1000;
/** The one agent protocol version this server implements. */
export const REVOCATION_LEASE_PROTOCOL_VERSION = 1;

export function revocationLeaseRedisKey(sessionId: string): string {
  return `remote:revocation-lease:${sessionId}`;
}

// Same acquire / renew / release shape as remoteWsSharedLease.ts, but over this
// module's own key. `renew` returns the stored value so the caller can read the
// hard deadline back without a second round trip.
export const REVOCATION_LEASE_SCRIPTS = {
  acquire: `
    redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
    return ARGV[1]
  `,
  renew: `
    local value = redis.call('GET', KEYS[1])
    if not value then return nil end
    redis.call('PEXPIRE', KEYS[1], ARGV[1])
    return value
  `,
  release: `
    return redis.call('DEL', KEYS[1])
  `,
} as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RevocationReason =
  | 'session_ended'
  | 'user_inactive'
  | 'credential_changed'
  | 'signed_out'
  | 'epoch_baseline_missing'
  | 'permissions_changed'
  | 'membership_removed'
  | 'site_scope_lost'
  | 'mfa_required'
  | 'hard_deadline'
  | 'org_suspended'
  | 'partner_suspended'
  | 'policy_denied';

/**
 * The lease deadlines, each sent twice (#11840):
 *
 * - `expiresAt` / `hardDeadline` are absolute epoch ms on THIS server's clock.
 *   Agents built before #11840 read only these, against their own wall clock,
 *   so a device clock running ~2 min fast lost every session within seconds
 *   and one running slow kept a silent session alive for the full lag.
 * - `expiresInMs` / `hardDeadlineInMs` are the same deadlines as time
 *   remaining as of the decision (`now`, taken before the recheck's queries).
 *   A current agent measures them on its monotonic clock from when it queued
 *   the renew request (the `renewAnchor` echoed by agentWs), which precedes
 *   the decision, so neither its wall clock nor any delay on the way can make
 *   the lease outlast what was granted. The start grant answers no request:
 *   the agent measures it from receipt until the first renewal lands.
 */
export interface RevocationLeaseDeadlines {
  expiresAt: number;
  expiresInMs: number;
  hardDeadline: number;
  hardDeadlineInMs: number;
}

/**
 * Builds both forms of the deadlines from one `now`. `hardDeadlineInMs` is
 * never below 1: the agent reads 0 as "field absent" and would fall back to
 * the absolute deadline, and so to its own clock; 1 ms ends the session at
 * once instead.
 */
export function revocationLeaseDeadlines(now: number, hardDeadline: number): RevocationLeaseDeadlines {
  return {
    expiresAt: now + REVOCATION_LEASE_TTL_MS,
    expiresInMs: REVOCATION_LEASE_TTL_MS,
    hardDeadline,
    hardDeadlineInMs: Math.max(1, hardDeadline - now),
  };
}

/** The lease block shipped to the agent inside the `start_desktop` payload. */
export interface RevocationLeaseGrant extends RevocationLeaseDeadlines {
  token: string;
  renewEverySec: number;
  graceSec: number;
}

export type RenewRevocationLeaseResult =
  | (RevocationLeaseDeadlines & {
      status: 'renewed';
      renewEverySec: number;
      graceSec: number;
      /**
       * The session's current `desktop_start_generation`, as a
       * canonical decimal string (it is a bigint — it must never pass through
       * a JS number). The agent's durable start fence resyncs from this, so a
       * renewal answer doubles as the fence's authority on what the server
       * currently considers the live start. Undefined only for a session row
       * that could not be read.
       */
      startGeneration?: string;
      /** The session's `termination_phase` at the same snapshot. */
      terminationPhase?: 'none' | 'pending' | 'confirmed';
    })
  | {
      status: 'revoked';
      reason: RevocationReason;
      /**
       * The generation at which the session was declared terminal, when it is
       * known. Deliberately optional: the row may be missing, or the terminal
       * bookkeeping may have failed while the revocation verdict still
       * stands. The agent tombstones on the revocation itself, not on this.
       */
      terminalGeneration?: string;
    }
  | { status: 'forbidden' }
  | { status: 'unavailable' };

/** Everything the recheck needs, read in ONE query. */
export interface RevocationRecheckRow {
  session: {
    id: string;
    type: string;
    status: string;
    userId: string;
    deviceId: string;
    orgId: string;
    startedAt: Date | null;
    createdAt: Date;
    errorMessage: string | null;
    permissionsEpochSnapshot: number | null;
    /** users.auth_epoch of the sign-in that opened the session; NULL = not recorded. */
    authEpochSnapshot: number | null;
    /** users.mfa_epoch of the sign-in that opened the session; NULL = not recorded. */
    mfaEpochSnapshot: number | null;
    /** monotonic start/terminal generation, bumped by both intents. */
    desktopStartGeneration: bigint;
    /** The generation at which the session was declared terminal. */
    terminalGeneration: bigint | null;
    terminationPhase: 'none' | 'pending' | 'confirmed';
  };
  device: {
    id: string;
    orgId: string;
    siteId: string | null;
    agentId: string | null;
    /** Agent-declared revocation-lease protocol version; 0 = not capable. */
    revocationLeaseProtocolVersion: number;
    /** agent-declared desktop start/terminal fence version; 0 = unfenced. */
    desktopFenceProtocolVersion: number;
  };
  user: {
    status: string;
    permissionsEpoch: number;
    mfaEpoch: number;
    /** The newest sign-in the person ended by signing out themselves; NULL = none recorded. */
    signedOutAuthEpoch: number | null;
    orgId: string | null;
    partnerId: string;
    mfaProtected: boolean;
  };
  orgMembership: { roleId: string; siteIds: string[] | null } | null;
  partnerMembership: {
    roleId: string;
    orgAccess: string;
    orgIds: string[] | null;
  } | null;
  /**
   * Whether the session's org is still a live org under the caller's partner.
   * Mirrors the partner-axis check in `resolveLiveEventAuthorization`: an
   * archived / soft-deleted / cross-partner org is not reachable any more.
   * Applies to every caller, org-scoped or partner-scoped — org lifecycle is
   * not conditional on which axis authorized the session.
   */
  sessionOrgUsable: boolean;
  /** The user's password was changed after the session was created. See passwordChangedAfterSession. */
  passwordChangedSince: boolean;
  /**
   * The session's owning organization's partner, read live. Matches
   * `resolveRemoteWsLiveAuthority`'s owning-partner check: a suspended,
   * churned or soft-deleted partner cannot retain remote-session authority
   * through an otherwise-active organization.
   */
  partner: {
    status: string;
    deletedAt: Date | null;
  };
}

/** Live statuses a lease may be renewed for. */
const RENEWABLE_STATUSES = new Set(['pending', 'connecting', 'active']);

// ---------------------------------------------------------------------------
// Hard deadline
// ---------------------------------------------------------------------------

/**
 * `startedAt + min(policy.maxSessionDurationHours || 12h, 12h)`.
 *
 * A policy value of 0 no longer means unlimited — it clamps UP to the cap, not
 * out of it. Anything above 12 h clamps DOWN. A non-finite or negative value is
 * treated as unset and gets the cap.
 */
export function clampHardDeadline(startMs: number, maxSessionDurationHours: number): number {
  const hours = Number.isFinite(maxSessionDurationHours)
    ? Math.trunc(maxSessionDurationHours)
    : 0;
  const requested = hours > 0 ? hours * 60 * 60 * 1000 : REVOCATION_LEASE_HARD_CAP_MS;
  return startMs + Math.min(requested, REVOCATION_LEASE_HARD_CAP_MS);
}

/**
 * When a session's clock starts: its original start (the first answer, or the
 * first WebSocket-fallback start) if it has one, else creation. A reconnect
 * does not move it (#11113).
 */
export function sessionStartMs(session: { startedAt: Date | null; createdAt: Date }): number {
  return (session.startedAt ?? session.createdAt).getTime();
}

// ---------------------------------------------------------------------------
// The recheck decision (pure — every branch is unit-tested)
// ---------------------------------------------------------------------------

export type RecheckVerdict = { ok: true } | { ok: false; reason: RevocationReason };

/**
 * Decide whether a live session may keep running.
 *
 * Ordering is deliberate: cheapest / most conclusive first, and the site-scope
 * check comes AFTER membership so a removed member is reported as
 * `membership_removed` rather than as a site problem.
 *
 * `mfaRequired` is the EFFECTIVE MFA policy verdict for the session's user
 * (`resolveLeaseMfaRequired`), never the role's raw `force_mfa` (#6107): login
 * and the lease must agree on the kill switch, the enrolment grace window and
 * org/partner `requireMfa`, or an admin who may sign in cannot hold a desktop.
 */
export function evaluateRevocationRecheck(
  row: RevocationRecheckRow | null,
  nowMs: number,
  hardDeadlineMs: number,
  mfaRequired = false,
  policyAllowed = true,
): RecheckVerdict {
  if (!row) return { ok: false, reason: 'session_ended' };

  const { session, device, user, orgMembership, partnerMembership } = row;

  if (!RENEWABLE_STATUSES.has(session.status)) {
    // The teardown after a sign-out may be ahead of this renewal; the viewer
    // still gets the reason, not "ended from the dashboard".
    return { ok: false, reason: session.errorMessage === SIGNED_OUT_ERROR_MESSAGE ? 'signed_out' : 'session_ended' };
  }
  if (user.status !== 'active') {
    return { ok: false, reason: 'user_inactive' };
  }
  // The password or a second factor changed since the session was opened. Both
  // changes also tear the user's sessions down directly; this holds when that
  // did not get through.
  if (
    (session.mfaEpochSnapshot !== null && session.mfaEpochSnapshot !== user.mfaEpoch)
    || row.passwordChangedSince
  ) {
    return { ok: false, reason: 'credential_changed' };
  }
  // The person signed out themselves. auth_epoch alone does not end a desktop:
  // it also advances when the console signs an idle technician out, who may be
  // working in this one. Compared when both values are recorded.
  if (
    session.authEpochSnapshot !== null
    && user.signedOutAuthEpoch !== null
    && session.authEpochSnapshot <= user.signedOutAuthEpoch
  ) {
    return { ok: false, reason: 'signed_out' };
  }
  // A lease-bearing session ALWAYS captured a baseline at creation. A missing
  // one means we cannot prove the caller's authority is unchanged, which is a
  // definitive negative, not an infrastructure blip.
  if (session.permissionsEpochSnapshot === null) {
    return { ok: false, reason: 'epoch_baseline_missing' };
  }
  if (user.permissionsEpoch !== session.permissionsEpochSnapshot) {
    return { ok: false, reason: 'permissions_changed' };
  }
  // The device must still belong to the org the session was authorized against
  // (a device moved between orgs takes a fresh authorization, not this one).
  if (device.orgId !== session.orgId) {
    return { ok: false, reason: 'membership_removed' };
  }
  // Org and partner lifecycle apply to EVERY caller, org-scoped or
  // partner-scoped alike — an admin suspending/deleting the org or
  // downgrading the owning partner must reach an already-running P2P
  // session, the same way it already reaches a fresh session start.
  if (!row.sessionOrgUsable) {
    return { ok: false, reason: 'org_suspended' };
  }
  if (row.partner.status !== 'active' || row.partner.deletedAt !== null) {
    return { ok: false, reason: 'partner_suspended' };
  }

  if (user.orgId !== null) {
    // Org-scoped user: the session's org must be their own org, and the
    // membership row (which carries role + site ceiling) must still exist.
    if (user.orgId !== session.orgId || !orgMembership?.roleId) {
      return { ok: false, reason: 'membership_removed' };
    }
    if (orgMembership.siteIds !== null) {
      if (typeof device.siteId !== 'string' || !orgMembership.siteIds.includes(device.siteId)) {
        return { ok: false, reason: 'site_scope_lost' };
      }
    }
  } else {
    // Partner-scoped user: partner membership must exist, still grant org
    // access, and still cover this org — and the org itself must be live.
    if (!partnerMembership?.roleId || partnerMembership.orgAccess === 'none') {
      return { ok: false, reason: 'membership_removed' };
    }
    if (
      partnerMembership.orgAccess === 'selected' &&
      !(partnerMembership.orgIds ?? []).includes(session.orgId)
    ) {
      return { ok: false, reason: 'membership_removed' };
    }
    // sessionOrgUsable is already checked above for every caller.
  }

  // MFA per CURRENT policy. The force_mfa flip itself already advances
  // permissions_epoch (2026-08-06-b-live-authorization.sql), so this catches the
  // other direction: policy requires MFA and the holder no longer has any
  // usable factor (e.g. every passkey deleted or disabled).
  if (mfaRequired && !user.mfaProtected) {
    return { ok: false, reason: 'mfa_required' };
  }

  // Live remote-access policy for the session's capability (webrtcDesktop /
  // remoteTools), same enforcement point a fresh session start already goes
  // through — an admin disabling the capability mid-session must end it, not
  // just block new starts.
  if (!policyAllowed) {
    return { ok: false, reason: 'policy_denied' };
  }

  if (nowMs >= hardDeadlineMs) {
    return { ok: false, reason: 'hard_deadline' };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// The recheck query — ONE round trip
// ---------------------------------------------------------------------------

/**
 * Compared in the database, because only it knows both sides: created_at holds
 * the connection's local time (its default is now(), the column has no zone),
 * password_changed_at the UTC time that the API wrote. Whole seconds, since two
 * clocks are involved, and strictly earlier, as for an access token
 * (isTokenIssuedBeforePasswordChange).
 */
export const passwordChangedAfterSession = () => sql<boolean>`COALESCE(
  date_trunc('second', ${remoteSessions.createdAt} AT TIME ZONE current_setting('TimeZone'))
    < date_trunc('second', ${users.passwordChangedAt} AT TIME ZONE 'UTC'),
  false
)`;

export async function loadRevocationRecheckRow(
  sessionId: string,
): Promise<RevocationRecheckRow | null> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [found] = await db
        .select({
          sessionId: remoteSessions.id,
          sessionType: remoteSessions.type,
          sessionStatus: remoteSessions.status,
          sessionUserId: remoteSessions.userId,
          sessionDeviceId: remoteSessions.deviceId,
          sessionOrgId: remoteSessions.orgId,
          sessionStartedAt: remoteSessions.startedAt,
          sessionCreatedAt: remoteSessions.createdAt,
          sessionErrorMessage: remoteSessions.errorMessage,
          permissionsEpochSnapshot: remoteSessions.permissionsEpochSnapshot,
          authEpochSnapshot: remoteSessions.authEpochSnapshot,
          mfaEpochSnapshot: remoteSessions.mfaEpochSnapshot,
          desktopStartGeneration: remoteSessions.desktopStartGeneration,
          terminalGeneration: remoteSessions.terminalGeneration,
          terminationPhase: remoteSessions.terminationPhase,
          deviceId: devices.id,
          deviceOrgId: devices.orgId,
          deviceSiteId: devices.siteId,
          deviceAgentId: devices.agentId,
          deviceLeaseVersion: devices.revocationLeaseProtocolVersion,
          deviceFenceVersion: devices.desktopFenceProtocolVersion,
          userStatus: users.status,
          userPermissionsEpoch: users.permissionsEpoch,
          userMfaEpoch: users.mfaEpoch,
          userSignedOutAuthEpoch: users.signedOutAuthEpoch,
          passwordChangedSince: passwordChangedAfterSession(),
          userOrgId: users.orgId,
          userPartnerId: users.partnerId,
          userMfaEnabled: users.mfaEnabled,
          // Usable passkeys only — same filter as login's userHasUsablePasskey.
          // A disabled passkey cannot satisfy MFA, so it must not count here.
          userHasPasskey: sql<boolean>`EXISTS (
            SELECT 1 FROM ${userPasskeys}
            WHERE ${userPasskeys.userId} = ${users.id}
              AND ${userPasskeys.disabledAt} IS NULL
          )`,
          orgRoleId: organizationUsers.roleId,
          orgSiteIds: organizationUsers.siteIds,
          partnerRoleId: partnerUsers.roleId,
          partnerOrgAccess: partnerUsers.orgAccess,
          partnerOrgIds: partnerUsers.orgIds,
          sessionOrgUsable: sql<boolean>`EXISTS (
            SELECT 1 FROM ${organizations}
            WHERE ${organizations.id} = ${remoteSessions.orgId}
              AND ${organizations.partnerId} = ${users.partnerId}
              AND ${organizations.status} IN ('active', 'trial')
              AND ${organizations.deletedAt} IS NULL
          )`,
          partnerStatus: partners.status,
          partnerDeletedAt: partners.deletedAt,
        })
        .from(remoteSessions)
        .innerJoin(devices, eq(remoteSessions.deviceId, devices.id))
        .innerJoin(users, eq(remoteSessions.userId, users.id))
        .innerJoin(partners, eq(partners.id, users.partnerId))
        .leftJoin(
          organizationUsers,
          and(
            eq(organizationUsers.userId, remoteSessions.userId),
            eq(organizationUsers.orgId, remoteSessions.orgId),
          ),
        )
        .leftJoin(
          partnerUsers,
          and(
            eq(partnerUsers.userId, remoteSessions.userId),
            eq(partnerUsers.partnerId, users.partnerId),
          ),
        )
        .where(eq(remoteSessions.id, sessionId))
        .limit(1);

      if (!found) return null;

      return {
        session: {
          id: found.sessionId,
          type: found.sessionType,
          status: found.sessionStatus,
          userId: found.sessionUserId,
          deviceId: found.sessionDeviceId,
          orgId: found.sessionOrgId,
          startedAt: found.sessionStartedAt ?? null,
          createdAt: found.sessionCreatedAt,
          errorMessage: found.sessionErrorMessage ?? null,
          permissionsEpochSnapshot:
            found.permissionsEpochSnapshot === null ||
            found.permissionsEpochSnapshot === undefined
              ? null
              : Number(found.permissionsEpochSnapshot),
          authEpochSnapshot: found.authEpochSnapshot ?? null,
          mfaEpochSnapshot: found.mfaEpochSnapshot ?? null,
          // Generations stay bigint end to end — see the constraint:
          // they are produced, transported and compared as canonical decimal
          // strings and never as a JS number.
          desktopStartGeneration: BigInt(found.desktopStartGeneration ?? 0n),
          terminalGeneration:
            found.terminalGeneration === null || found.terminalGeneration === undefined
              ? null
              : BigInt(found.terminalGeneration),
          terminationPhase: found.terminationPhase ?? 'none',
        },
        device: {
          id: found.deviceId,
          orgId: found.deviceOrgId,
          siteId: found.deviceSiteId ?? null,
          agentId: found.deviceAgentId ?? null,
          revocationLeaseProtocolVersion: Number(found.deviceLeaseVersion ?? 0),
          desktopFenceProtocolVersion: Number(found.deviceFenceVersion ?? 0),
        },
        user: {
          status: found.userStatus,
          permissionsEpoch: Number(found.userPermissionsEpoch),
          mfaEpoch: found.userMfaEpoch,
          signedOutAuthEpoch: found.userSignedOutAuthEpoch ?? null,
          orgId: found.userOrgId ?? null,
          partnerId: found.userPartnerId,
          mfaProtected: found.userMfaEnabled === true || found.userHasPasskey === true,
        },
        orgMembership: found.orgRoleId
          ? {
              roleId: found.orgRoleId,
              siteIds: found.orgSiteIds ?? null,
            }
          : null,
        partnerMembership: found.partnerRoleId
          ? {
              roleId: found.partnerRoleId,
              // A left-joined enum is nullable in the row type; a NULL org_access
              // is treated as 'none' (fail closed), never as blanket access.
              orgAccess: found.partnerOrgAccess ?? 'none',
              orgIds: found.partnerOrgIds ?? null,
            }
          : null,
        sessionOrgUsable: found.sessionOrgUsable === true,
        passwordChangedSince: found.passwordChangedSince === true,
        partner: {
          status: found.partnerStatus,
          deletedAt: found.partnerDeletedAt ?? null,
        },
      } satisfies RevocationRecheckRow;
    }),
  );
}

/**
 * Is MFA required for the session's user RIGHT NOW, per the same policy login
 * enforces (`getEffectiveMfaPolicy`: kill switch, enrolment grace, org/partner
 * `requireMfa`). Scope mirrors the recheck's own membership axis.
 *
 * `failClosed` is deliberately NOT passed: §6E says only a definitive negative
 * revokes, and a settings-read blip is not one. A role-join failure throws and
 * the caller answers `unavailable`.
 */
export async function resolveLeaseMfaRequired(row: RevocationRecheckRow): Promise<boolean> {
  const policy = await getEffectiveMfaPolicy(
    row.user.orgId !== null
      ? {
          scope: 'organization',
          userId: row.session.userId,
          orgId: row.session.orgId,
          partnerId: row.user.partnerId,
        }
      : {
          scope: 'partner',
          userId: row.session.userId,
          orgId: null,
          partnerId: row.user.partnerId,
        },
  );
  return policy.required;
}

/**
 * Mark a revoked session terminal. Teardown-sweep convention: `disconnected` +
 * `errorMessage='revoked:<reason>'` + `endedAt=now()`. Only a still-live row is
 * touched, so a racing teardown never has its history overwritten.
 */
export async function markSessionRevoked(
  sessionId: string,
  reason: RevocationReason,
): Promise<TerminalSessionRow | null> {
  // Through the terminal-intent contract: the revocation bumps
  // the same generation every start bumps, and the row it returns carries the
  // terminal generation the follow-up stop must name.
  const result = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      commitDesktopTerminalIntent({
        sessionId,
        write: {
          status: 'disconnected',
          endedAt: new Date(),
          errorMessage: `revoked:${reason}`,
          // #11839: the lease hard deadline is the policy's maximum session
          // duration, not an access change; every other negative recheck is.
          endReason: reason === 'hard_deadline' ? 'max_duration' : 'access_revoked',
        },
        phase: 'pending',
      }),
    ),
  );
  return result.ok ? result.row : null;
}

// ---------------------------------------------------------------------------
// Issue / renew / release
// ---------------------------------------------------------------------------

interface StoredLease {
  userId: string;
  deviceId: string;
  permissionsEpoch: number;
  issuedAt: number;
  hardDeadline: number;
}

function parseStoredLease(raw: unknown): StoredLease | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredLease>;
    if (typeof parsed?.hardDeadline !== 'number') return null;
    return parsed as StoredLease;
  } catch {
    return null;
  }
}

/**
 * Mint the lease that rides along in the `start_desktop` payload.
 *
 * Redis is a cache of the TTL, never the only baseline: the durable baseline is
 * `remote_sessions.permissions_epoch_snapshot`, so a renew after a Redis flush
 * still re-derives everything it needs from the row.
 */
export async function issueRevocationLease(input: {
  sessionId: string;
  userId: string;
  deviceId: string;
  permissionsEpoch: number;
  startMs: number;
  maxSessionDurationHours: number;
  now?: () => number;
  redis?: Redis | null;
}): Promise<RevocationLeaseGrant> {
  const now = (input.now ?? Date.now)();
  const hardDeadline = clampHardDeadline(input.startMs, input.maxSessionDurationHours);
  const token = `${input.sessionId}:${now}`;
  const stored: StoredLease = {
    userId: input.userId,
    deviceId: input.deviceId,
    permissionsEpoch: input.permissionsEpoch,
    issuedAt: now,
    hardDeadline,
  };
  const redis = input.redis === undefined ? getRedis() : input.redis;
  if (redis) {
    try {
      await redis.eval(
        REVOCATION_LEASE_SCRIPTS.acquire,
        1,
        revocationLeaseRedisKey(input.sessionId),
        JSON.stringify(stored),
        String(REVOCATION_LEASE_TTL_MS),
      );
    } catch (err) {
      // Non-fatal: the durable baseline is the session row, and the agent's
      // first renew re-derives the deadline. Never block a session start on it.
      console.warn(
        `[RevocationLease] Failed to cache lease for session ${input.sessionId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return {
    token,
    ...revocationLeaseDeadlines(now, hardDeadline),
    renewEverySec: REVOCATION_LEASE_RENEW_EVERY_MS / 1000,
    graceSec: REVOCATION_LEASE_GRACE_MS / 1000,
  };
}

export async function releaseRevocationLease(sessionId: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.eval(REVOCATION_LEASE_SCRIPTS.release, 1, revocationLeaseRedisKey(sessionId));
  } catch {
    // TTL expiry collects it anyway.
  }
}

export interface RenewRevocationLeaseOptions {
  /** Only renew when the session belongs to this user (viewer / JWT callers). */
  expectUserId?: string;
  /** Only renew when the session targets this device (agent WS callers). */
  expectDeviceId?: string;
  // Injection seams — production callers pass none of these.
  loadRow?: (sessionId: string) => Promise<RevocationRecheckRow | null>;
  markRevoked?: (
    sessionId: string,
    reason: RevocationReason,
  ) => Promise<TerminalSessionRow | null>;
  redis?: Redis | null;
  now?: () => number;
}

/**
 * The live authorization recheck plus a TTL bump. ONE query and one Redis
 * round trip — no per-session polling loop anywhere on the API.
 *
 * Failure semantics (§6E of the contract): only a DEFINITIVE negative revokes.
 * A DB error returns `unavailable` and leaves the session row alone; the caller
 * answers 503 `lease_unavailable` and the agent rides its grace window. A Redis
 * error costs only the cached deadline. Anything else would turn a blip into a
 * fleet-wide disconnect.
 */
export async function renewRevocationLease(
  sessionId: string,
  options: RenewRevocationLeaseOptions = {},
): Promise<RenewRevocationLeaseResult> {
  const now = (options.now ?? Date.now)();
  const loadRow = options.loadRow ?? loadRevocationRecheckRow;
  const markRevoked = options.markRevoked ?? markSessionRevoked;
  const redis = options.redis === undefined ? getRedis() : options.redis;

  let row: RevocationRecheckRow | null;
  try {
    row = await loadRow(sessionId);
  } catch (err) {
    console.error(
      `[RevocationLease] Recheck query failed for session ${sessionId} (returning lease_unavailable):`,
      err instanceof Error ? err.message : err,
    );
    return { status: 'unavailable' };
  }

  // Caller identity is an authorization question, not a revocation trigger: a
  // mismatched caller must never be able to end somebody else's session.
  if (row) {
    if (options.expectUserId && row.session.userId !== options.expectUserId) {
      return { status: 'forbidden' };
    }
    if (options.expectDeviceId && row.session.deviceId !== options.expectDeviceId) {
      return { status: 'forbidden' };
    }
  }

  // Bump the TTL and read the cached hard deadline back in one round trip.
  let cached: StoredLease | null = null;
  if (redis) {
    try {
      cached = parseStoredLease(
        await redis.eval(
          REVOCATION_LEASE_SCRIPTS.renew,
          1,
          revocationLeaseRedisKey(sessionId),
          String(REVOCATION_LEASE_TTL_MS),
        ),
      );
    } catch (err) {
      // Not a reason to withhold the renewal: the row just read decides, and
      // the hard deadline is derived from it below, as after a Redis flush.
      console.error(
        `[RevocationLease] Redis renew failed for session ${sessionId} (deciding from the session row):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  let hardDeadline: number;
  if (cached) {
    hardDeadline = cached.hardDeadline;
  } else if (row) {
    // Redis lost the lease (flush, failover, eviction) or is away. Re-derive from the
    // durable row + the device's current policy — never from a default that
    // could EXTEND the session past what policy allows.
    try {
      const policy = await resolveDesktopSessionPolicy(row.device.id);
      hardDeadline = clampHardDeadline(
        sessionStartMs(row.session),
        policy.maxSessionDurationHours,
      );
    } catch {
      hardDeadline = clampHardDeadline(sessionStartMs(row.session), 0);
    }
  } else {
    hardDeadline = now;
  }

  let verdict = evaluateRevocationRecheck(row, now, hardDeadline);
  // The MFA policy is consulted ONLY for a factorless user whose session would
  // otherwise renew: a user holding a factor pays no extra queries, and a
  // session that is ending anyway never triggers the enrolment-grace grant.
  let mfaRequired = false;
  if (verdict.ok && row && !row.user.mfaProtected) {
    try {
      mfaRequired = await resolveLeaseMfaRequired(row);
    } catch (err) {
      console.error(
        `[RevocationLease] MFA policy read failed for session ${sessionId} (returning lease_unavailable):`,
        err instanceof Error ? err.message : err,
      );
      return { status: 'unavailable' };
    }
    verdict = evaluateRevocationRecheck(row, now, hardDeadline, mfaRequired);
  }
  // Same reasoning: only re-check remote-access policy for a session that is
  // still otherwise renewable. `checkRemoteAccess` denies when the policy cannot
  // be read, which is right for a fresh start; here it is a missing answer like
  // any other database failure, bounded by the agent's grace window.
  if (verdict.ok && row) {
    const capability = row.session.type === 'desktop' ? 'webrtcDesktop' as const : 'remoteTools' as const;
    const policy = await checkRemoteAccess(row.device.id, capability, { bypassCache: true });
    if (policy.unverified) return { status: 'unavailable' };
    verdict = evaluateRevocationRecheck(row, now, hardDeadline, mfaRequired, policy.allowed);
  }
  if (verdict.ok) {
    return {
      status: 'renewed',
      ...revocationLeaseDeadlines(now, hardDeadline),
      renewEverySec: REVOCATION_LEASE_RENEW_EVERY_MS / 1000,
      graceSec: REVOCATION_LEASE_GRACE_MS / 1000,
      // Fence resync: this same row snapshot, not a second query.
      ...(row
        ? {
            startGeneration: row.session.desktopStartGeneration.toString(),
            terminationPhase: row.session.terminationPhase,
          }
        : {}),
    };
  }

  try {
    const disconnected = await markRevoked(sessionId, verdict.reason);
    if (disconnected) {
      // Revoke the viewer token AND push `stop_desktop` through the DURABLE
      // relay, so a session owned by another API instance still dies.
      await teardownDisconnectedSessions([disconnected]);
    }
    await releaseRevocationLease(sessionId).catch(() => {});
  } catch (err) {
    // The verdict stands even if the bookkeeping failed — the caller must still
    // be told the session is revoked, and the agent stops on that answer alone.
    console.error(
      `[RevocationLease] Failed to finalize revoked session ${sessionId}:`,
      err instanceof Error ? err.message : err,
    );
  }

  return {
    status: 'revoked',
    reason: verdict.reason,
    // Best effort: a revocation is authoritative with or without it. Reading
    // the pre-revocation snapshot is enough for the agent — its tombstone is
    // absolute, and the generation only raises its high-water mark.
    ...(row?.session.terminalGeneration !== null && row?.session.terminalGeneration !== undefined
      ? { terminalGeneration: row.session.terminalGeneration.toString() }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Desktop-start capability gate
// ---------------------------------------------------------------------------

/**
 * The only desktop start/terminal fence protocol version this server
 * speaks. An agent reporting exactly this value keeps the durable per-session
 * generation fence (W04/W05); anything else is unfenced. Enforced while
 * REMOTE_DESKTOP_FENCE_REQUIRED is on, which is the default; agents from
 * v0.114.0 on declare it.
 */
export const DESKTOP_FENCE_PROTOCOL_VERSION = 1;

/** Machine code every desktop-start dispatch site returns with its 503. */
export const AGENT_UPGRADE_REQUIRED_CODE = 'agent_upgrade_required';

/**
 * Operator-facing text for the 503. Deliberately explicit that this is a
 * pending agent update rather than an offline device: an online agent that has
 * not heartbeated since upgrading still reads as capability 0 for up to one
 * heartbeat interval (default 60 s).
 */
export const AGENT_UPGRADE_REQUIRED_MESSAGE =
  'Remote desktop needs an agent update on this device (session revocation lease and start fence support). '
  + 'The agent updates itself automatically — this usually clears within a minute. '
  + 'Terminal and file transfer are unaffected.';

export type PrepareRevocationLeaseResult =
  | { ok: true; lease: RevocationLeaseGrant }
  | { ok: false; reason: 'agent_upgrade_required' | 'session_unavailable' };

/**
 * Gate a desktop start on the agent's revocation-lease capability and mint the
 * lease block the `start_desktop` / `desktop_stream_start` payload carries.
 *
 * Fail-closed by construction: without a capable agent there is no mechanism to
 * end a live peer-to-peer session the server can no longer authorize, so the
 * session is refused outright rather than started unrevokable.
 */
export async function prepareRevocationLeaseForStart(
  sessionId: string,
  options: { loadRow?: (id: string) => Promise<RevocationRecheckRow | null>; now?: () => number } = {},
): Promise<PrepareRevocationLeaseResult> {
  const loadRow = options.loadRow ?? loadRevocationRecheckRow;
  let row: RevocationRecheckRow | null;
  try {
    row = await loadRow(sessionId);
  } catch (err) {
    console.error(
      `[RevocationLease] Failed to load session ${sessionId} for lease issue:`,
      err instanceof Error ? err.message : err,
    );
    return { ok: false, reason: 'session_unavailable' };
  }
  if (!row) return { ok: false, reason: 'session_unavailable' };

  if (row.device.revocationLeaseProtocolVersion !== REVOCATION_LEASE_PROTOCOL_VERSION) {
    return { ok: false, reason: 'agent_upgrade_required' };
  }
  // Start fence gate (on by default): an agent without the durable start fence
  // is refused with the same code — the generation in the start payload is
  // only meaningful when the endpoint honours it. Agents that declare the
  // fence honour it on start_desktop; builds from this release on also honour
  // it on the WebSocket fallback (desktop_stream_start). Older fence-capable
  // builds ignore it there, so on that path the server-side handshake in
  // routes/desktopWs.ts (no frames or input before the agent accepts, relay
  // closed as soon as a stop is sent) is what orders a late start.
  if (!isDesktopFenceCapable(row.device.desktopFenceProtocolVersion)) {
    return { ok: false, reason: 'agent_upgrade_required' };
  }
  if (row.session.permissionsEpochSnapshot === null) {
    // No durable baseline means no renew can ever prove authority — refusing
    // here is the same fail-closed answer the renew path would give anyway.
    return { ok: false, reason: 'session_unavailable' };
  }

  let maxSessionDurationHours: number;
  try {
    ({ maxSessionDurationHours } = await resolveDesktopSessionPolicy(row.device.id));
  } catch {
    maxSessionDurationHours = 0; // → the 12 h hard cap
  }

  const lease = await issueRevocationLease({
    sessionId,
    userId: row.session.userId,
    deviceId: row.session.deviceId,
    permissionsEpoch: row.session.permissionsEpochSnapshot,
    startMs: sessionStartMs(row.session),
    maxSessionDurationHours,
    now: options.now,
  });
  return { ok: true, lease };
}

/**
 * Start fence admission. Gate on (the default) admits only an agent declaring
 * exactly DESKTOP_FENCE_PROTOCOL_VERSION; REMOTE_DESKTOP_FENCE_REQUIRED=false
 * (explicit opt-out) admits every agent. Read at call time so the flag can be
 * flipped without a restart-sensitive module constant.
 */
export function isDesktopFenceCapable(desktopFenceProtocolVersion: number): boolean {
  if (!remoteDesktopFenceRequired()) return true;
  return desktopFenceProtocolVersion === DESKTOP_FENCE_PROTOCOL_VERSION;
}

/**
 * Cheap standalone capability probe for callers that only need to fail fast
 * (session creation) and have no session row yet. Covers both desktop-start
 * capability gates: the unconditional revocation lease (#5481) and the
 * flag-gated start fence.
 */
export async function isDesktopStartCapable(deviceId: string): Promise<boolean> {
  const [row] = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          leaseVersion: devices.revocationLeaseProtocolVersion,
          fenceVersion: devices.desktopFenceProtocolVersion,
        })
        .from(devices)
        .where(eq(devices.id, deviceId))
        .limit(1),
    ),
  );
  return Number(row?.leaseVersion ?? 0) === REVOCATION_LEASE_PROTOCOL_VERSION
    && isDesktopFenceCapable(Number(row?.fenceVersion ?? 0));
}
