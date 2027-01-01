import { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { createHash, timingSafeEqual } from 'crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { db, withDbAccessContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import { devices, organizations } from '../db/schema';
import { getRedis, rateLimiter, refundRateLimitEntries } from '../services';
import { AGENT_LANE_SOURCE_LIMIT, chargeCredentialLookupSource } from '../services/credentialLookupSourceLimit';
import { isolationBlocksTokenSuspension, type AgentTokenSuspendReason } from '../services/agentTokenSuspension';
import { assertNoUnresolvedIsolation, findUnresolvedIsolations, NetworkIsolationUnresolvedError, type UnresolvedIsolation } from '../services/networkIsolation/lifecycle';
import { captureMessage } from '../services/sentry';
import { enforceAgentCertificateBinding, readAgentCertificateAssertion } from '../services/agentCertificateBinding';
import { claimLastSeenIpWrite, recordAgentSourceAddressChange } from '../services/agentSourceAddressChange';
import { getTrustedClientIp, rateLimitIpKey } from '../services/clientIp';
import {
  checkDeviceStatus,
  checkDeviceTenantState,
  checkDeviceTokenSuspension,
} from './deviceCredentialLifecycle';
import { isDeviceUninstallDraining } from '../services/deviceUninstallDrain';
import { checkAgentStorageSessionRateLimit } from '../services/agentStorageSessionRateLimit';
import { checkAgentTunnelResultRateLimit } from '../services/agentTunnelResultRateLimit';
import { isTunnelHttpCommandId } from '../services/tunnelHttpCommandId';
import { DRAIN_CLAIM_TYPE_ALLOWLIST } from '../services/drainClaimAllowlist';
import { isUnassignedPoolOrgType } from '../services/unassignedPool/orgType';
import { CORE_AGENT_ACTION_INDEX, isCoreAgentPath } from './agentCorePath';
import { isParkedAllowedAgentPath, PARKED_DEVICE_REFUSAL } from './agentAuthParked';
import { agentAuthNegativeCache, type AgentAuthTerminalRejection } from './agentAuthNegativeCache';
import { staleAgentCredentialRejection, terminalAgentAuthRejection } from './agentAuthRejection';
import { withPoolLane } from './poolLane';

export { staleAgentCredentialRejection };
import { bufferAgentRequestBody } from './agentRequestBody';
import { agentOrgDbContext } from './agentOrgDbContext';
import {
  AGENT_ORG_RATE_WINDOW_SECONDS,
  computeReservedIngestLimit,
  isReservedIngestPath,
  resolveOrgRateLimit,
} from '../services/agentOrgRateLimit';
import { ownDeviceRowChangedHands, updateOwnDeviceRow, type OwnDeviceRowIdentity } from '../services/agentOwnDeviceRow';
import { recordAgentCredentialUse } from '../services/agentCredentialUse';

export interface AgentAuthContext {
  deviceId: string;
  agentId: string;
  orgId: string;
  siteId: string;
  /**
   * #8318 §6.4 — `devices.install_incarnation` as read by the row this
   * request authenticated against. Every command claim and result acceptance
   * on this request takes a row only when its stamp equals this value AND the
   * device's current incarnation, so a request the previous install
   * authenticated just before a reattach confirm never claims or completes
   * the new install's work.
   */
  installIncarnation: number;
  /**
   * #4673 W02 — the partner (MSP) that OWNS this device's organization,
   * resolved by the device auth select's join to `organizations`.
   * `organizations.partner_id` is NOT NULL, so this is always populated for an
   * authenticated agent.
   *
   * Its ONLY job is to feed `DbAccessContext.currentPartnerId`, which
   * `db/index.ts` SET LOCALs as the `breeze.current_partner_id` GUC. Wave 1 of
   * #4673 added SELECT-ONLY RLS branches
   * (`org_id IS NULL AND partner_id = public.breeze_current_partner_id()`)
   * across the configuration-policy chain, so this widens agent READS to its
   * own MSP's partner-wide config rows and nothing else.
   *
   * It is NOT a write capability and must never be spread into
   * `accessiblePartnerIds` — that array gates `breeze_has_partner_access`, the
   * partner-AXIS predicate that DOES admit writes. Agents stay `[]` there.
   */
  partnerId: string;
  role: AgentCredentialRole;
  /**
   * SHA-256 hex of the bearer token that actually authenticated this request —
   * i.e. the CURRENT-token hash the middleware matched (rotation-required
   * previous-token callers are still surfaced via `agentTokenRotationRequired`,
   * but must be rejected before any credential mint; see token.ts rotate-token).
   * Used by rotate-token to compare-and-swap the rotation against the exact
   * hash that authenticated, so a superseded/racing token cannot mint durable
   * credentials. Never log or return this value.
   *
   * Optional at the type level so existing callers that build a partial agent
   * context (tests, non-rotation routes) still typecheck; the real middleware
   * ALWAYS populates it, and rotate-token fails closed if it is ever absent.
   */
  authTokenHash?: string;
  /**
   * #2774 — true when the tenant is in the `offboarding` drain window. The
   * middleware has already restricted the route surface; handlers that claim
   * commands additionally narrow the claim to `self_uninstall` only.
   */
  tenantDraining?: boolean;
  /**
   * #3986 — true when THIS DEVICE (not its tenant) is inside the device-remove
   * uninstall drain window: `status='decommissioned'` AND a non-terminal
   * `self_uninstall` carrying the `device_remove` reason AND an unexpired
   * `device_remove_expires_at`. The single source of that predicate is
   * `services/deviceUninstallDrain.isDeviceUninstallDraining` — never re-derive
   * it, and never widen it to "decommissioned + any pending self_uninstall":
   * abuse-suspension queues `self_uninstall` onto already-decommissioned rows
   * with no reason and no deadline, and admitting those would resurrect a
   * suspended partner's agent channel.
   *
   * Distinct from `tenantDraining` on purpose. Both narrow the ROUTE surface
   * and the claim allowlist identically, but only this one means "the machine
   * itself is being removed", which is what the heartbeat's minimal drain
   * branch keys on.
   */
  deviceUninstallDraining?: boolean;
  /**
   * True when the device's org is its partner's holding org (a "parked"
   * device).
   * The middleware has already restricted the route surface to the positive
   * allowlist in ./agentAuthParked.ts, and narrowed `claimTypeAllowlist` to
   * `self_uninstall`; the heartbeat returns its minimal parked beat.
   *
   * Optional at the type level only so hand-built agent contexts in tests keep
   * typechecking; the real middleware always sets it.
   */
  isPreAssignment?: boolean;
  /**
   * The ONE derived command-type allowlist for every `device_commands` claim
   * site on this request. `undefined` means unrestricted — which is also
   * `claimPendingCommandsForDevice`'s default for a missing `typeAllowlist`,
   * so a claim site that forgets to consult a drain flag silently claims
   * EVERYTHING. Deriving the value once here and passing it through is what
   * removes that trap: the only thing a claim site has to remember is to pass
   * `agent.claimTypeAllowlist`.
   */
  claimTypeAllowlist?: readonly string[];
}

export type AgentCredentialRole = 'agent' | 'watchdog';

/**
 * #13615 — a read a caller asks agent auth to run inside the system
 * transaction it already opens for the device lookup, so a per-request read
 * the caller needs costs neither a transaction nor a pooled connection of its
 * own. The extension gateway uses it for `installed_extensions.enabled`.
 *
 * The middleware stays generic: it never interprets the value. It runs
 * `read` once, only when the device row was found, in a savepoint inside the
 * lookup transaction, and stores the outcome on `agentAuthLookupReadOutcome`.
 * A failed read is captured (the catch sits outside the savepoint, so the
 * lookup itself still commits) and is the caller's to act on after
 * authentication passes; it never changes what authentication answers. It
 * runs before the token is checked, so a caller that names an existing agent
 * ID with a wrong token also pays the savepoint and the read. Core agent
 * routes supply no read and pay nothing.
 */
export type AgentAuthLookupRead = () => Promise<unknown>;

export type AgentAuthLookupReadOutcome =
  | { ok: true; value: unknown }
  | { ok: false; error: unknown };

declare module 'hono' {
  interface ContextVariableMap {
    agent: AgentAuthContext;
    agentTokenRotationRequired: boolean;
    /** Issue #2621 — caller authenticated with a staged (pending) rotation credential. */
    agentPendingTokenPresented: boolean;
    /** #13615 — set by a caller BEFORE agent auth runs; see {@link AgentAuthLookupRead}. */
    agentAuthLookupRead: AgentAuthLookupRead;
    /** #13615 — written by agent auth; absent when no read was supplied or no device was found. */
    agentAuthLookupReadOutcome: AgentAuthLookupReadOutcome;
  }
}

// 120 requests per 60-second window per agent
const AGENT_RATE_LIMIT = 120;
export const AGENT_RATE_WINDOW_SECONDS = 60;
// Task 19: per-(agent, source-IP) bucket. A stolen token used from a second
// IP can no longer eat the legit agent's 120/min budget — it has its own
// smaller 30/min ceiling, and the legit agent keeps its own.
const AGENT_PER_IP_RATE_LIMIT = 30;
/** The per-(agent, source) bucket's source when the client address cannot be resolved. */
const UNRESOLVED_AGENT_SOURCE = 'unresolved';
export const AGENT_PER_IP_RATE_WINDOW_SECONDS = 60;
// Per-org budget. Previously a flat 600/min for every tenant regardless of
// fleet size, which silently dropped patch inventory on any org past ~100-300
// devices (#2728). Now scaled by enrolled device count between a floor and a
// hard ceiling — see services/agentOrgRateLimit.ts for the sizing rationale.
const DEFAULT_AGENT_TOKEN_ROTATION_MAX_AGE_DAYS = 30;

function tokenHashMatches(storedHash: string, tokenHash: string): boolean {
  const storedBuf = Buffer.from(storedHash, 'hex');
  const computedBuf = Buffer.from(tokenHash, 'hex');
  if (storedBuf.length !== computedBuf.length) {
    return false;
  }

  return timingSafeEqual(storedBuf, computedBuf);
}

export function matchAgentTokenHash(params: {
  agentTokenHash: string | null | undefined;
  previousTokenHash: string | null | undefined;
  previousTokenExpiresAt: Date | null | undefined;
  pendingTokenHash?: string | null | undefined;
  pendingTokenExpiresAt?: Date | null | undefined;
  tokenHash: string;
  now?: Date;
}): { tokenRotationRequired: boolean; pendingTokenPresented: boolean } | null {
  const {
    agentTokenHash,
    previousTokenHash,
    previousTokenExpiresAt,
    pendingTokenHash,
    pendingTokenExpiresAt,
    tokenHash,
    now = new Date(),
  } = params;

  if (agentTokenHash && tokenHashMatches(agentTokenHash, tokenHash)) {
    return { tokenRotationRequired: false, pendingTokenPresented: false };
  }

  // Issue #2621 — a staged (pending) credential authenticates for real while the
  // rotation is unconfirmed. This is what makes two-phase rotation crash-safe:
  // between the agent's durable disk write and its confirm call, EITHER
  // credential on disk is accepted, so a crash at any point in that window
  // cannot strand the endpoint. Presenting it is also proof the agent holds the
  // new token, which /rotate-token/confirm converts into a promotion.
  if (
    pendingTokenHash &&
    pendingTokenExpiresAt &&
    pendingTokenExpiresAt > now &&
    tokenHashMatches(pendingTokenHash, tokenHash)
  ) {
    return { tokenRotationRequired: false, pendingTokenPresented: true };
  }

  if (
    previousTokenHash &&
    previousTokenExpiresAt &&
    previousTokenExpiresAt > now &&
    tokenHashMatches(previousTokenHash, tokenHash)
  ) {
    return { tokenRotationRequired: true, pendingTokenPresented: false };
  }

  return null;
}

export function matchRoleScopedAgentTokenHash(params: {
  agentTokenHash: string | null | undefined;
  previousTokenHash: string | null | undefined;
  previousTokenExpiresAt: Date | null | undefined;
  watchdogTokenHash: string | null | undefined;
  previousWatchdogTokenHash: string | null | undefined;
  previousWatchdogTokenExpiresAt: Date | null | undefined;
  pendingTokenHash?: string | null | undefined;
  pendingWatchdogTokenHash?: string | null | undefined;
  pendingTokenExpiresAt?: Date | null | undefined;
  tokenHash: string;
  now?: Date;
}): ({ role: AgentCredentialRole; tokenRotationRequired: boolean; pendingTokenPresented: boolean }) | null {
  const {
    agentTokenHash,
    previousTokenHash,
    previousTokenExpiresAt,
    watchdogTokenHash,
    previousWatchdogTokenHash,
    previousWatchdogTokenExpiresAt,
    pendingTokenHash,
    pendingWatchdogTokenHash,
    pendingTokenExpiresAt,
    tokenHash,
    now = new Date(),
  } = params;

  const agentMatch = matchAgentTokenHash({
    agentTokenHash,
    previousTokenHash,
    previousTokenExpiresAt,
    pendingTokenHash,
    pendingTokenExpiresAt,
    tokenHash,
    now,
  });
  if (agentMatch) {
    return {
      role: 'agent',
      tokenRotationRequired: agentMatch.tokenRotationRequired,
      pendingTokenPresented: agentMatch.pendingTokenPresented,
    };
  }

  const watchdogMatch = matchAgentTokenHash({
    agentTokenHash: watchdogTokenHash,
    previousTokenHash: previousWatchdogTokenHash,
    previousTokenExpiresAt: previousWatchdogTokenExpiresAt,
    // The watchdog's staged credential shares the agent rotation's expiry —
    // both are minted and promoted by the same two-phase rotation.
    pendingTokenHash: pendingWatchdogTokenHash,
    pendingTokenExpiresAt,
    tokenHash,
    now,
  });
  if (watchdogMatch) {
    return {
      role: 'watchdog',
      tokenRotationRequired: watchdogMatch.tokenRotationRequired,
      pendingTokenPresented: watchdogMatch.pendingTokenPresented,
    };
  }

  return null;
}

function getAgentTokenRotationMaxAgeDays(): number {
  const raw = Number.parseInt(process.env.AGENT_TOKEN_ROTATION_MAX_AGE_DAYS ?? '', 10);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_AGENT_TOKEN_ROTATION_MAX_AGE_DAYS;
  }
  return Math.min(raw, 365);
}

export function isAgentTokenRotationDue(tokenIssuedAt: Date | null | undefined, now = new Date()): boolean {
  if (!tokenIssuedAt) {
    return true;
  }

  const maxAgeMs = getAgentTokenRotationMaxAgeDays() * 24 * 60 * 60 * 1000;
  return now.getTime() - tokenIssuedAt.getTime() >= maxAgeMs;
}

/**
 * What `suspendAgentToken` did:
 * - `suspended`: this call stamped the suspension;
 * - `unchanged`: nothing to write — already suspended (the write is
 *   idempotent), or the row is no longer visible;
 * - `stale_caller`: the row now carries another `agent_id` than the socket
 *   authenticated as (#8318 §6.4: a reattach confirm or an in-place re-enroll
 *   after the socket opened). Nothing was suspended, and the row belongs to a
 *   different install;
 * - `isolation_unresolved`: a non-forced suspension would cut off recovery;
 * - `failed`: the write threw (logged here).
 */
export type AgentTokenSuspendOutcome = 'suspended' | 'unchanged' | 'stale_caller' | 'isolation_unresolved' | 'failed';

/**
 * Task 18: Persistently suspend an agent token. Called when the WS layer
 * detects a cross-tenant probe pattern (token spraying foreign session IDs).
 * Idempotent — only writes on the first call per device. Never rejects.
 *
 * Unsuspending requires manual operator action (clear the columns directly
 * or via a future admin endpoint); the agent will retry forever and produce
 * a loud reconnect-loop signal that surfaces the suspension to ops.
 */
export async function suspendAgentToken(
  agent: OwnDeviceRowIdentity,
  reason: AgentTokenSuspendReason,
): Promise<AgentTokenSuspendOutcome> {
  const isolationBlocks = isolationBlocksTokenSuspension(reason);
  let forcedIsolations: UnresolvedIsolation[] = [];
  let outcome: AgentTokenSuspendOutcome;
  try {
    outcome = await withSystemDbAccessContext(async (): Promise<AgentTokenSuspendOutcome> => {
      if (isolationBlocks) {
        await assertNoUnresolvedIsolation(db, { deviceId: agent.deviceId }, 'suspend_agent_token');
      }
      // #8318 §6.4: bound to the identity the socket authenticated as, so a
      // probe from a superseded install cannot suspend the row's new owner.
      const suspended = await updateOwnDeviceRow(
        db,
        agent,
        {
          agentTokenSuspendedAt: new Date(),
          agentTokenSuspendedReason: reason.slice(0, 100),
        },
        { where: isNull(devices.agentTokenSuspendedAt) },
      );
      if (suspended.length > 0) {
        // The identity-bound UPDATE holds the device lock until this context
        // commits, serializing this lookup with isolation start.
        if (!isolationBlocks) {
          try {
            // A failed warning query must roll back only its savepoint, never the
            // security suspension already written in the outer transaction.
            forcedIsolations = await withDbTransaction(() => findUnresolvedIsolations(db, { deviceId: agent.deviceId }));
          } catch {
            console.warn('[agentAuth] Forced suspension isolation warning lookup failed', { deviceId: agent.deviceId });
          }
        }
        return 'suspended';
      }
      return (await ownDeviceRowChangedHands(db, agent)) ? 'stale_caller' : 'unchanged';
    });
  } catch (err) {
    if (err instanceof NetworkIsolationUnresolvedError) {
      console.warn('[agentAuth] Credential suspension refused: network isolation unresolved', {
        deviceId: agent.deviceId, isolationIds: err.isolations.map(row => row.isolationId),
      });
      return 'isolation_unresolved';
    }
    // Best-effort: the auth gate is the source of truth. A failed suspension
    // write just means the next probe will try again.
    console.error('[agentAuth] suspendAgentToken failed', {
      deviceId: agent.deviceId,
      reason,
      err: err instanceof Error ? err.message : String(err),
    });
    return 'failed';
  }
  if (forcedIsolations.length > 0) {
    console.warn('[agentAuth] Forced credential suspension: network isolation recovery is now bounded by expiry and the offline code', {
      deviceId: agent.deviceId, isolationIds: forcedIsolations.map(row => row.isolationId),
    });
    for (const row of forcedIsolations) {
      captureMessage('Forced credential suspension: network isolation recovery is now bounded by expiry and the offline code', {
        eventCode: 'network_isolation_forced_token_suspension', level: 'warning',
        tags: { deviceId: row.deviceId, isolationId: row.isolationId },
      });
    }
  }
  return outcome;
}

/**
 * #13612 — the agent report routes (inventory, state and posture uploads).
 * Each opens ONE short org-scoped context of its own (agentOrgDbContext) around
 * its database work only: body parsing and validation run before it, and
 * event publishing, audit writes and the response after it commits. Under the
 * request-long wrap each upload held a pooled connection idle-in-transaction
 * across all of that (#13031). Unlike the routes that were already
 * self-managed, these keep the #8839 body buffer: the middleware still reads
 * the whole body under its receive deadlines before the handler runs.
 *
 * Merged into SELF_MANAGED_DB_CONTEXT_ACTIONS /
 * SELF_MANAGED_DB_CONTEXT_TWO_SEGMENT_ACTIONS below, so the same absolute
 * anchoring applies.
 *
 * #13958 adds the patch, hardware, changes and peripheral-event routes on the
 * same terms. `changes`, `patches*` and `peripherals/events` also make Redis
 * calls (ingest quotas, the new-catalog-row allowance), which run while none
 * of their contexts is open.
 */
const SELF_MANAGED_REPORT_ACTIONS: ReadonlySet<string> = new Set([
  'process-sample',
  'sessions',
  'software',
  'disks',
  'network',
  'connections',
  'config-state',
  'registry-state',
  'hardware',
  'changes',
  'patches',
]);
const SELF_MANAGED_REPORT_TWO_SEGMENT_ACTIONS: ReadonlyArray<readonly [string, string]> = [
  ['security', 'status'],
  ['security', 'detections'],
  ['management', 'posture'],
  ['patches', 'pending'],
  ['patches', 'installed'],
  ['peripherals', 'events'],
];

/**
 * Action segment of the CORE `/api/v1/agents/<agentId>/<action>` routes that
 * open their own withDbAccessContext around their DB work instead of relying
 * on the request-long wrap in agentAuthMiddleware. Matched through
 * `isCoreAgentPath`, so a same-named segment anywhere else (an extension
 * gateway route, a nested sub-path) does NOT opt out. See the #1105 note at the wrap site. Auth still runs in
 * full for these routes — only the org-context transaction wrap is skipped.
 *
 * `commands` (the GET command poll) is here because its handler claims commands
 * inside its own `withSystemDbAccessContext` — the same claim+decrypt path the
 * self-managed heartbeat route already runs context-free. Keeping the
 * request-long org wrap on top made every poll hold TWO pooled connections at
 * once (`runOutsideDbContext` does not release the outer transaction), which
 * self-deadlocked the pool under load: all slots pinned by outer transactions
 * parked idle-in-transaction waiting for an inner connection, reaped at the
 * 60s idle_in_transaction_session_timeout as `500 @60s`, re-polled by agents,
 * repeat (US prod outage, 2026-07-24).
 *
 * `eventlogs` (#6097) is here because its BullMQ log-forwarding enqueue was
 * discovered running inside the request-long wrap, pinning a pooled
 * connection idle-in-transaction across the Redis round trip on every
 * forwarded event-log submit — the exact #1105 shape. `runOutsideDbContext`
 * alone does not fix this (see the note at the wrap site below): only an
 * opted-out route avoids ever opening the outer transaction. The handler now
 * self-manages two short org-scoped contexts of its own (one for the
 * device/settings read, one for the insert + forwarding-config read), with
 * the rate-limit check and the forwarding enqueue running genuinely outside
 * any open transaction in between.
 *
 * `elevation-requests` (#6130) is here for the same reason one step earlier in
 * the handler: its per-device `rateLimiter` Redis round-trip ran inside the
 * request-long wrap, pinning a pooled connection idle-in-transaction on every
 * UAC observation an agent reports — and a UAC-prompt storm on one machine is
 * exactly the moment Redis is slowest. `runOutsideDbContext` cannot release
 * that outer transaction, so the route opts out and the handler opens ONE
 * org-scoped context of its own around all of its DB work, after the limiter
 * has decided (see routes/agents/elevationRequests.ts).
 *
 * `pam/reconciliation-bindings` (#6260) is the SAME #1105 shape as
 * elevation-requests, split out of #6258 because it is a TWO-segment action
 * (`/api/v1/agents/<agentId>/pam/reconciliation-bindings`), which this single-
 * segment set cannot express — see SELF_MANAGED_DB_CONTEXT_TWO_SEGMENT_ACTIONS
 * below instead.
 *
 * `monitoring-results` is here because its per-result failure-counter loop
 * (one Redis round trip pair per reported watch, plus an event publish) ran
 * inside the request-long wrap, pinning a pooled connection idle-in-
 * transaction for the whole loop. The handler now opens ONE short org-scoped
 * context for the device read + insert and runs the Redis work after it has
 * been released (see routes/agents/heartbeat.ts).
 */
export const SELF_MANAGED_DB_CONTEXT_ACTIONS: ReadonlySet<string> = new Set([
  'assist-credentials',
  'heartbeat',
  'reliability',
  'commands',
  'eventlogs',
  'elevation-requests',
  // M2 #5998 review: the UniFi topology companion ingest (POST) and the
  // collector topology advertisement (GET) resolve topology flags — a
  // partner-axis read on a second pooled connection — BEFORE their own short
  // system transactions (routes/agents/unifiTelemetry.ts). Inside the
  // request-long org wrap the ingest held topology_site_state row locks while
  // reaching for that second connection: the #6671 wedge shape.
  'unifi-telemetry',
  'unifi-collectors',
  'monitoring-results',
  // #8318 wave 1b: phase 1 of the reattach rebind runs a per-agent rate
  // limit (Redis), the provider call for the target's next certificate, and
  // its own system transactions (routes/agents/rebind.ts); none of that may
  // run inside a request-long org transaction (#1105).
  'rebind',
  ...SELF_MANAGED_REPORT_ACTIONS,
]);

/**
 * The multi-segment counterpart to SELF_MANAGED_DB_CONTEXT_ACTIONS, for core
 * agent actions shaped `/api/v1/agents/<agentId>/<segment0>/<segment1>` that
 * self-manage their own DB context instead of relying on the request-long
 * wrap. Each entry is the ordered pair of segments after `<agentId>`.
 *
 * `pam/reconciliation-bindings` (#6260) — `consumePamReconciliationRateLimit`'s
 * per-device Redis round-trip (routes/agents/pamReconciliation.ts) ran inside
 * the request-long wrap, the same #1105 shape as elevation-requests. The
 * handler now opens its own org-scoped context after the limiter decides.
 */
export const SELF_MANAGED_DB_CONTEXT_TWO_SEGMENT_ACTIONS: ReadonlyArray<readonly [string, string]> = [
  ['assist-credentials', 'revoke'],
  ['pam', 'reconciliation-bindings'],
  // #9517: the elevation-unable report runs its per-device rate limit (a Redis
  // round-trip) before opening its own org-scoped context, and expires the
  // request's mobile approval rows in system scope after that context exits —
  // the same #1105 shape as reconciliation-bindings.
  ['pam', 'elevation-unable'],
  // M2 #5998 D14: parses a 4 MiB adjacency body and resolves topology flags
  // (a partner-axis read) BEFORE its own short org-scoped admission
  // transaction; a request-long wrap would hold a pooled connection across
  // both and re-open the #6671 two-connection shape.
  ['topology', 'adjacency'],
  // #10190 W03: the prompt logo. On a cache miss the handler may fetch the
  // MSP's https logo (routes/agents/promptIdentityLogo.ts), which must never
  // run inside the request-long org transaction (#1105); its DB read is one
  // short system context keyed by the authenticated device's org.
  ['prompt-identity', 'logo'],
  ['prompt-identity', 'tray-icon'],
  // #8318 T1: TPM attestation. The challenge runs a per-device rate limit
  // and stores the challenge in Redis; the completion consumes it (GETDEL)
  // before opening its own short org-scoped transaction for the baseline and
  // its audit row (routes/agents/attestation.ts, services/tpmAttestation). No
  // Redis round-trip may run inside the request-long wrap (#1105).
  ['attestation', 'challenge'],
  ['attestation', 'complete'],
  ...SELF_MANAGED_REPORT_TWO_SEGMENT_ACTIONS,
];

/**
 * Single-segment actions allowed during a TENANT (`offboarding`) drain:
 * `/api/v1/agents/<agentId>/<action>`. #2774's original set, minus the
 * credential MINT — see #3997 below.
 */
const TENANT_DRAIN_ALLOWED_ACTIONS = new Set(['heartbeat', 'commands', 'logs']);

/**
 * #3986 — the DEVICE-remove drain's set. `rotate-token` is dropped here too;
 * #3997 then dropped it from the tenant set above for the same reason, so the
 * two sets are currently identical. They stay SEPARATE declarations because
 * they answer different questions and either may be re-widened independently;
 * the intersection below is what guarantees a re-widening can never hand an
 * action back to a drain kind that had taken it away.
 *
 * `routes/agents/token.ts` has no independent `devices.status` guard, and the
 * credentials it mints OUTLIVE the drain window — nothing revokes a staged or
 * promoted rotation when the deadline passes, and `POST /devices/:id/restore`
 * does not touch a single token hash. So a stolen agent token on a removed
 * device could be rotated into a fresh agent + watchdog + helper credential
 * set that lies dormant through the 403 after expiry and becomes the LIVE
 * credential the moment an operator restores the device — which this very
 * feature supports. Rotation also DEMOTES the legitimate token, so a thief can
 * deny the real machine the uninstall the window exists to deliver.
 *
 * Dropping it costs nothing. A staged-but-unconfirmed rotation still
 * authenticates as `role: 'agent'` through `matchRoleScopedAgentTokenHash`, so
 * an agent mid-rotation passes the Layer 1b role gate and can heartbeat and
 * collect its uninstall without ever calling `rotate-token`. #2774's
 * "don't strand a mid-stage rotation" rationale covers the CONFIRM half (the
 * machines there are legitimately alive and must stay manageable); it never
 * justified the MINT half for a machine we are actively uninstalling.
 *
 * `rotate-token/confirm` is NOT in this set because it never was in either set
 * — it is matched by its own two-segment branch below, and stays allowed for
 * both drain kinds so an agent that already persisted a staged credential can
 * finish and avoid being locked out mid-drain.
 *
 * #3997 — the same reasoning applied to the TENANT axis, which #3986 left
 * alone on scope discipline. Nothing revokes what the mint produced:
 * `abortOrganizationOffboarding` / `abortPartnerOffboarding`
 * (services/tenantOffboarding.ts) call `cancelDrainUninstallsForOrgIds` and
 * NOT `severAgentCredentialsForOrgIds` — that runs only on the finalize paths.
 * So a rotation performed inside the window leaves the tenant fully active
 * again, with the rotated agent + watchdog + helper credentials as the CURRENT
 * ones and the legitimate machine's token DEMOTED. A routine, attacker-
 * independent administrative action (start offboarding, then abort it) is
 * enough to promote a stolen token into a durable credential set.
 *
 * Dropping the mint costs the tenant axis nothing either. Nothing in agent
 * auth ever REQUIRES a rotation to keep authenticating: a current token has no
 * expiry in `matchAgentTokenHash`, and `isAgentTokenRotationDue` only sets the
 * advisory `x-token-rotation-required` response header — it never refuses a
 * request. A staged-but-unconfirmed rotation authenticates on the pending hash
 * and can still reach `rotate-token/confirm`. And the drain window is
 * OFFBOARDING_DRAIN_WINDOW_HOURS (72h by default), two orders of magnitude
 * under the 30-day rotation max age. There is no legitimate flow that must
 * START a rotation inside the window.
 */
const DEVICE_UNINSTALL_DRAIN_ALLOWED_ACTIONS = new Set(['heartbeat', 'commands', 'logs']);

/**
 * Both drains at once (a removed device inside an offboarding tenant): the
 * INTERSECTION of the two sets, never either one whole. Since #3997 the two
 * sets are equal, so this is currently just that shared surface — the
 * intersection is kept so that re-widening ONE set can never leak an action
 * into a drain kind that excludes it.
 *
 * Two independent narrowing gates compose by intersection, full stop. The
 * earlier "whichever drain is the tenant one wins" form composed by union in
 * the only case that mattered: it handed `rotate-token` back to exactly the
 * device the DEVICE drain had just taken it away from, silently reopening
 * HIGH-1 (a stolen token on a removed machine minting a durable agent +
 * watchdog + helper credential set that outlives the window and goes live on
 * restore, while demoting the legitimate token and denying the real machine
 * its uninstall). A tenant drain is not evidence that a removed device is
 * safer; it is a second, independent reason to trust it less.
 *
 * Computed once at module load — this is a fixed set, not per-request state.
 */
const BOTH_DRAINS_ALLOWED_ACTIONS = new Set(
  [...DEVICE_UNINSTALL_DRAIN_ALLOWED_ACTIONS].filter((action) =>
    TENANT_DRAIN_ALLOWED_ACTIONS.has(action),
  ),
);

/**
 * The ONLY command type a drained (or parked) agent may claim, ack, or have
 * delivered. Defined in a dependency-free leaf so the command-insert
 * chokepoint can share it; re-exported here for the existing importers.
 */
export { DRAIN_CLAIM_TYPE_ALLOWLIST };

/**
 * #2774 / #3986 — the narrowed agent surface during a drain window.
 * Only what self_uninstall delivery needs survives:
 * - heartbeat: the primary command carrier (claims device_commands) + liveness
 * - commands / commands/:id/result: the poll + ack pair
 * - rotate-token/confirm: lets an agent that already persisted a staged
 *   credential finish, so a mid-stage rotation can't lock it out mid-drain.
 *   The MINT half (`rotate-token`) is allowed for NEITHER drain kind as of
 *   #3997 — see DEVICE_UNINSTALL_DRAIN_ALLOWED_ACTIONS for why neither a
 *   removed device nor an offboarding tenant may mint credentials that
 *   outlive the drain window.
 * - logs: post-mortem evidence for devices that never drain
 * Everything else (inventory, patches, WS-adjacent, extension gateway) is
 * refused with an explicit 403 so a departing customer's — or a removed
 * machine's — agent doesn't keep feeding a fully-capable RMM channel. The WS
 * upgrade is refused outright in agentWs.validateAgentToken; its push path
 * bypasses device_commands, so no type allowlist can see it.
 *
 * `allowedActions` is the drain-KIND-specific single-segment set. The two
 * multi-segment shapes below are identical for both kinds.
 */
function isDrainAllowedAgentPath(
  pathSegments: string[],
  agentId: string,
  allowedActions: ReadonlySet<string>,
): boolean {
  // /api/v1/agents/<agentId>/<action>
  if (
    isCoreAgentPath(pathSegments, agentId, CORE_AGENT_ACTION_INDEX + 1)
    && allowedActions.has(pathSegments[CORE_AGENT_ACTION_INDEX] ?? '')
  ) {
    return true;
  }
  // /api/v1/agents/<agentId>/rotate-token/confirm
  if (
    isCoreAgentPath(pathSegments, agentId, CORE_AGENT_ACTION_INDEX + 2)
    && pathSegments[CORE_AGENT_ACTION_INDEX] === 'rotate-token'
    && pathSegments[CORE_AGENT_ACTION_INDEX + 1] === 'confirm'
  ) {
    return true;
  }
  // /api/v1/agents/<agentId>/commands/<commandId>/result
  if (
    isCoreAgentPath(pathSegments, agentId, CORE_AGENT_ACTION_INDEX + 3)
    && pathSegments[CORE_AGENT_ACTION_INDEX] === 'commands'
    && pathSegments[CORE_AGENT_ACTION_INDEX + 2] === 'result'
  ) {
    return true;
  }
  return false;
}

/**
 * Middleware to authenticate agent requests via Bearer token.
 * Hashes the token and compares against the stored agentTokenHash.
 * Enforces per-agent rate limiting via Redis.
 * Sets agent context (deviceId, agentId, orgId, siteId) for route handlers.
 */
export async function agentAuthMiddleware(c: Context, next: Next) {
  return withPoolLane(c, 'agent', () => agentAuthMiddlewareOnPoolLane(c, next));
}

async function agentAuthMiddlewareOnPoolLane(c: Context, next: Next) {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing or invalid Authorization header' });
  }

  const token = authHeader.slice(7);
  if (!token.startsWith('brz_')) {
    throw new HTTPException(401, { message: 'Invalid agent token format' });
  }

  // Extract agentId from URL param
  const agentId = c.req.param('id');
  if (!agentId) {
    throw new HTTPException(400, { message: 'Missing agent ID' });
  }

  const tokenHash = createHash('sha256').update(token).digest('hex');

  // #8050 — a credential that was TERMINALLY rejected within the last TTL is
  // refused again here, before any DB/Redis work, with the identical response.
  // Keyed on (agentId, tokenHash): a forged token only ever caches the
  // forger's own key, so this can never lock a legitimate agent out. Only the
  // rejections passed to `rejectTerminally` below are ever stored — rate
  // limits, drain/parked refusals, quarantine, cert binding and errors are not.
  const cachedRejection = agentAuthNegativeCache.lookup('rest', agentId, tokenHash);
  if (cachedRejection) {
    throw terminalAgentAuthRejection(cachedRejection);
  }
  const rejectTerminally = (kind: AgentAuthTerminalRejection): HTTPException => {
    agentAuthNegativeCache.remember('rest', agentId, tokenHash, kind);
    return terminalAgentAuthRejection(kind);
  };

  // `/api/v1/agents/` is outside the global per-IP limiter and the per-device
  // buckets below run only after the lookup, so meter the source before the
  // system-context lookup a presented token triggers. A cached rejection above
  // costs neither. The slot is given back once every gate admits the request
  // (below), so the budget counts refused requests and agents behind one
  // address are not refused for their own traffic.
  const sourceCharge = await chargeCredentialLookupSource(c, 'agent-auth', AGENT_LANE_SOURCE_LIMIT);
  if (sourceCharge.refusal) return sourceCharge.refusal;

  // #13615 — a caller-supplied read that shares the lookup's transaction.
  const lookupRead = c.get('agentAuthLookupRead');

  // Authentication must work even when tenant RLS is deny-by-default.
  // Use system DB context for lookup, then scope all downstream queries to the device org.
  const device = await withSystemDbAccessContext(async () => {
    // #13884 — sent as a server-prepared statement: postgres.js parses it once
    // per pooled connection, and every later lookup on that connection is one
    // Bind + Execute exchange instead of Parse + Describe, wait, Bind + Execute.
    //
    // The query is built and prepared HERE, per request, on purpose: `db`
    // resolves to this context's transaction (AsyncLocalStorage), and a drizzle
    // prepared query keeps the session it was created from. One prepared once
    // from the root `db` and reused would run on a pooled connection outside
    // this transaction, with none of its RLS settings. The name is drizzle's
    // only: postgres.js names the server statement itself (`pg_prepared_statements`
    // will not show this string).
    //
    // The explicit column list keeps the result type fixed when a migration
    // adds a column, so a warm connection's statement stays valid. A migration
    // that changes the type of, or drops, a projected column makes the next
    // lookup on each warm connection fail once ("cached plan must not change
    // result type": the driver's retry cannot run inside this aborted
    // transaction, so that request is a 500); the driver drops the stale
    // statement, and the connection's next lookup prepares it again.
    const [row] = await db
      .select({
        id: devices.id,
        agentId: devices.agentId,
        orgId: devices.orgId,
        siteId: devices.siteId,
        agentTokenHash: devices.agentTokenHash,
        previousTokenHash: devices.previousTokenHash,
        previousTokenExpiresAt: devices.previousTokenExpiresAt,
        watchdogTokenHash: devices.watchdogTokenHash,
        previousWatchdogTokenHash: devices.previousWatchdogTokenHash,
        previousWatchdogTokenExpiresAt: devices.previousWatchdogTokenExpiresAt,
        pendingTokenHash: devices.pendingTokenHash,
        pendingWatchdogTokenHash: devices.pendingWatchdogTokenHash,
        pendingTokenExpiresAt: devices.pendingTokenExpiresAt,
        status: devices.status,
        agentTokenSuspendedAt: devices.agentTokenSuspendedAt,
        hostname: devices.hostname,
        lastSeenIp: devices.lastSeenIp,
        // #8318 §6.4: the incarnation this request authenticates under, read
        // with the row it authenticates against.
        installIncarnation: devices.installIncarnation,
        // #4673 W02 — the owning MSP, for `currentPartnerId`. An INNER join is
        // correct rather than a LEFT one: `devices.org_id` and
        // `organizations.partner_id` are both NOT NULL with an FK between them,
        // so a device whose org row is missing is not an agent we should
        // authenticate at all. A LEFT join would instead hand that device a
        // NULL partner and silently degrade it to the pre-W02 blind behaviour.
        partnerId: organizations.partnerId,
        // Pre-assignment admission: a device in its partner's holding org is
        // admitted to the parked allowlist only (see the gate below).
        organizationType: organizations.type,
      })
      .from(devices)
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .where(eq(devices.agentId, agentId))
      .limit(1)
      .prepare('agent_auth_device_lookup')
      .execute();
    if (row && lookupRead) {
      // The savepoint keeps a failed read from aborting the lookup
      // transaction; the catch must stay outside it (docs/agents/tenancy-rls.md).
      try {
        const value = await withDbTransaction(lookupRead);
        c.set('agentAuthLookupReadOutcome', { ok: true, value });
      } catch (error) {
        c.set('agentAuthLookupReadOutcome', { ok: false, error });
      }
    }
    return row ?? null;
  });

  if (!device) {
    throw rejectTerminally('device_not_found');
  }

  // Task 18: suspended tokens fail closed. We do NOT leak the suspension
  // reason in the response — a compromised agent should see the same 401
  // as a stale token.
  if (checkDeviceTokenSuspension(device)) {
    throw rejectTerminally('token_suspended');
  }

  // A device row exists but neither token hash is populated — this is the
  // pre-hashed-token migration state. Surface a distinct error so the agent
  // can prompt for re-enrollment instead of silently retrying forever.
  if (!device.agentTokenHash && !device.watchdogTokenHash) {
    throw rejectTerminally('re_enrollment_required');
  }

  const match = matchRoleScopedAgentTokenHash({
    agentTokenHash: device.agentTokenHash,
    previousTokenHash: device.previousTokenHash,
    previousTokenExpiresAt: device.previousTokenExpiresAt,
    watchdogTokenHash: device.watchdogTokenHash,
    previousWatchdogTokenHash: device.previousWatchdogTokenHash,
    previousWatchdogTokenExpiresAt: device.previousWatchdogTokenExpiresAt,
    pendingTokenHash: device.pendingTokenHash,
    pendingWatchdogTokenHash: device.pendingWatchdogTokenHash,
    pendingTokenExpiresAt: device.pendingTokenExpiresAt,
    tokenHash,
  });
  if (!match) {
    throw rejectTerminally('token_mismatch');
  }

  // #3986 Layer 1 — a removed device is STILL denied by default. The single
  // exception is the device-remove uninstall drain: `self_uninstall` was queued
  // by DELETE /devices/:id with `uninstallAgent:true`, the deadline has not
  // passed, and the agent has to be able to reach us to collect it. Without
  // this window that command is undeliverable by construction (no heartbeat, no
  // command poll, no result post), which is the whole reason the window exists.
  //
  // Everything else about `decommissioned` is unchanged, and deliberately so:
  //   - `uninstallAgent:false` (no queued uninstall)  -> today's 403
  //   - deadline expired                              -> today's 403
  //   - abuse-suspension's reason-less self_uninstall -> today's 403
  // The reason + deadline clauses live in `isDeviceUninstallDraining`; do not
  // re-derive or relax them here (see its module doc for the incident they
  // prevent).
  //
  // Layer 1b — ONLY the main-agent credential. The watchdog heartbeat branch
  // (routes/agents/heartbeat.ts) writes device state WITHOUT the terminal-status
  // guard the main branch has, and `self_uninstall` is `targetRole='agent'`
  // anyway, so a watchdog has nothing to collect here. Checked BEFORE the
  // predicate query so a watchdog credential costs no extra round trip.
  //
  // System DB context is REQUIRED, not decorative: the predicate joins `devices`,
  // which is RLS-scoped, and a contextless read defaults to scope 'none' — it
  // would return zero rows and silently report "not draining" for every device,
  // making the uninstall permanently undeliverable. No context is active here
  // (the request-long wrap is opened much further down), so this establishes
  // system scope rather than inheriting a narrower one.
  //
  // Runs before the rate limiters, exactly where the old unconditional throw
  // was, so a non-draining removed device sees byte-for-byte today's response.
  // The extra query is reached only by a VALID token on a decommissioned
  // device, and the unconditional device lookup above already costs one query
  // per request, so this adds no meaningful amplification.
  let deviceUninstallDraining = false;
  if (device.status === 'decommissioned') {
    deviceUninstallDraining =
      match.role === 'agent'
      && (await withSystemDbAccessContext(() => isDeviceUninstallDraining(device.id)));
  }

  // Shared predicates (middleware/deviceCredentialLifecycle.ts); the error
  // shapes below stay this ingress's own.
  const statusDenial = checkDeviceStatus(device, { allowDecommissioned: deviceUninstallDraining });
  if (statusDenial) {
    // #8050 — only `decommissioned` is terminal (and reaching it here already
    // means NOT draining: a draining device is allowed through above).
    // Quarantine is NOT cached: an admin approval must take effect at once.
    if (statusDenial.reason === 'decommissioned') {
      throw rejectTerminally('decommissioned');
    }
    throw new HTTPException(403, { message: 'Device is quarantined pending admin approval' });
  }

  const redis = getRedis();
  // The shared buckets this request was charged (per agent, org, reserved
  // lane, or the storage-session and proxy-result windows that meter their
  // paths instead), so a request the certificate binding gate refuses below gives them
  // back: a bearer holder that fails binding must not spend the budget the
  // device's own traffic and its org depend on. The per-(device, source)
  // bucket of a resolved address is the caller's own and stays charged, so a
  // refused caller is still held to its 30 a minute per address.
  const chargedBuckets: Array<{ key: string; entries: readonly string[] }> = [];
  const noteCharge = (key: string, result: { entries?: readonly string[] }): void => {
    if (result.entries && result.entries.length > 0) chargedBuckets.push({ key, entries: result.entries });
  };

  const pathSegments = (c.req.path ?? '').split('/').filter(Boolean);
  // Brokered storage sessions (`storage-sessions/<sessionId>/<op>` and the
  // `…/object` compatibility read). ABSOLUTELY anchored like every other
  // path-class decision here, so an extension route with the same tail does
  // not qualify.
  const isStorageSessionPath =
    isCoreAgentPath(pathSegments, agentId, CORE_AGENT_ACTION_INDEX + 3)
    && pathSegments[CORE_AGENT_ACTION_INDEX] === 'storage-sessions';

  // Storage-session calls are metered by their own per-session, per-device and
  // per-org windows (services/agentStorageSessionRateLimit.ts) INSTEAD of the general
  // per-(agent, source-IP), per-agent and per-org buckets below. A brokered
  // transfer makes one call per multipart part or small file; charged to the
  // general buckets it exhausted them within a minute and the agent's own
  // heartbeats were refused along with it, taking the device offline. Only the
  // rate accounting differs: the credential checks above and the session
  // token, device binding and budget checks in the handlers are unchanged.
  if (isStorageSessionPath) {
    const storageCheck = await checkAgentStorageSessionRateLimit(redis, {
      orgId: device.orgId,
      deviceId: device.id,
      sessionId: pathSegments[CORE_AGENT_ACTION_INDEX + 1] ?? '',
    });
    if (!storageCheck.allowed) {
      c.header('Retry-After', String(storageCheck.retryAfterSeconds));
      return c.json({ error: 'storage_session_rate_limit_exceeded' }, 429);
    }
    // Given back, like the general buckets below, if a later gate refuses the request.
    for (const bucket of storageCheck.charged ?? []) noteCharge(bucket.key, bucket);
  }

  // #11464 — an older agent's REST acknowledgement of a Network Proxy
  // `http_request` (`commands/http-req-…/result`, a no-op on the route) is
  // metered by its own bounded windows INSTEAD of the general buckets below,
  // so a proxied page load cannot get the agent's heartbeats refused. Why and
  // the bounds: services/agentTunnelResultRateLimit.ts. Anchored like the
  // storage path: exact core shape, POST only, proxy command id prefix only.
  const isTunnelResultPath =
    c.req.method === 'POST'
    && isCoreAgentPath(pathSegments, agentId, CORE_AGENT_ACTION_INDEX + 3)
    && pathSegments[CORE_AGENT_ACTION_INDEX] === 'commands'
    && pathSegments[CORE_AGENT_ACTION_INDEX + 2] === 'result'
    && isTunnelHttpCommandId(pathSegments[CORE_AGENT_ACTION_INDEX + 1] ?? '');
  if (isTunnelResultPath) {
    const tunnelResultCheck = await checkAgentTunnelResultRateLimit(redis, { orgId: device.orgId, deviceId: device.id });
    if (!tunnelResultCheck.allowed) {
      c.header('Retry-After', String(tunnelResultCheck.retryAfterSeconds));
      return c.json({ error: 'tunnel_result_rate_limit_exceeded' }, 429);
    }
    for (const bucket of tunnelResultCheck.charged ?? []) noteCharge(bucket.key, bucket);
  }
  /** Metered above by a dedicated limiter, so it skips the general agent buckets below. */
  const meteredSeparately = isStorageSessionPath || isTunnelResultPath;

  // Task 19: per-(agent, source-IP) rate limit. A stolen token used from a
  // second IP can't drain the legit agent's per-agent quota — each IP gets
  // its own 30/min bucket. Runs BEFORE the per-agent limit so a spraying
  // attacker doesn't also charge the per-agent bucket on rejected requests.
  const sourceIp = getTrustedClientIp(c);
  // Bucket identity, not the address: rateLimitIpKey folds IPv6 to its /64
  // so a token presented from elsewhere can't mint a fresh per-IP bucket per
  // request by walking the low 64 bits of a subnet its holder already owns. `sourceIp` below stays raw —
  // the IP-change audit signal needs the real address. A client address that
  // cannot be resolved (a proxy the deployment does not trust) is metered as
  // one fixed source per device rather than not at all: every caller of the
  // device then shares the one bucket its own traffic would use from one
  // address.
  const sourceResolved = Boolean(sourceIp) && sourceIp !== 'unknown';
  if (!meteredSeparately) {
    const perIpKey = `agent_rate_ip:${device.id}:${sourceResolved ? rateLimitIpKey(sourceIp) : UNRESOLVED_AGENT_SOURCE}`;
    // refundOnReject: a refused request is taken back out of the window, so
    // an agent that retries while throttled does not keep itself throttled
    // and the Retry-After below is when room actually returns. Admitted
    // volume per (agent, IP) is still capped at the limit.
    const perIpCheck = await rateLimiter(
      redis,
      perIpKey,
      AGENT_PER_IP_RATE_LIMIT,
      AGENT_PER_IP_RATE_WINDOW_SECONDS,
      1,
      { refundOnReject: true },
    );
    if (!perIpCheck.allowed) {
      c.header('Retry-After', String(Math.ceil((perIpCheck.resetAt.getTime() - Date.now()) / 1000)));
      throw new HTTPException(429, { message: 'Agent per-source-IP rate limit exceeded' });
    }
    // The fixed bucket is the one the device's own traffic uses too, so a
    // request the binding gate refuses gives it back like the shared buckets;
    // a resolved caller's own address bucket stays charged.
    if (!sourceResolved) noteCharge(perIpKey, perIpCheck);
  }

  // General agent buckets (per agent, then per org). Storage-session calls and
  // proxy result acknowledgements were already metered above and never draw
  // on these.
  if (!meteredSeparately) {
    // Rate limiting per agent
    const rateKey = `agent_rate:${agentId}`;
    // refundOnReject, as for the per-IP bucket above.
    const rateCheck = await rateLimiter(
      redis,
      rateKey,
      AGENT_RATE_LIMIT,
      AGENT_RATE_WINDOW_SECONDS,
      1,
      { refundOnReject: true },
    );

    if (!rateCheck.allowed) {
      c.header('Retry-After', String(Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000)));
      throw new HTTPException(429, { message: 'Agent rate limit exceeded' });
    }
    noteCharge(rateKey, rateCheck);

    // Rate limiting per org (applied AFTER per-agent so we don't bill the org bucket
    // for requests that already failed the per-agent check). Protects against a
    // large fleet on one MSP saturating shared resources via the per-agent budget.
    const orgRateKey = `agent_org_rate:${device.orgId}`;
    const orgLimit = await resolveOrgRateLimit(redis, device.orgId);
    const orgRateCheck = await rateLimiter(
      redis,
      orgRateKey,
      orgLimit,
      AGENT_ORG_RATE_WINDOW_SECONDS,
    );
    // Noted even when over the limit: the limiter still recorded this request
    // in the org bucket, so an upload the reserved lane admits and the
    // certificate binding then refuses gives that entry back too. A request
    // refused with 429 below never reaches the refund.
    noteCharge(orgRateKey, orgRateCheck);

    if (!orgRateCheck.allowed) {
      // #2728 — reserved lane. The org bucket is shared with no per-device
      // fairness, so a fleet of chatty heartbeats can drain it and starve the
      // once-per-24h patch/inventory uploads that carry operator-facing posture.
      // Those uploads are far too infrequent to be a load source themselves, so
      // when the main bucket is exhausted we still admit them from a smaller
      // reserved bucket. Only consulted on the overflow path, so the steady-state
      // request path pays no extra Redis round-trip.
      const reserved = isReservedIngestPath(c.req.path);
      const reservedKey = `agent_org_rate_reserved:${device.orgId}`;
      const reservedCheck = reserved
        ? await rateLimiter(
            redis,
            reservedKey,
            computeReservedIngestLimit(orgLimit),
            AGENT_ORG_RATE_WINDOW_SECONDS,
          )
        : null;
      if (reservedCheck?.allowed) noteCharge(reservedKey, reservedCheck);

      if (!reservedCheck?.allowed) {
        // Per-device detail so a stale-posture report is diagnosable from logs
        // without new tables: which device, which org, which endpoint, and
        // whether the reserved lane was also spent (#2728).
        console.warn('[agentAuth] org rate limit exceeded', {
          orgId: device.orgId,
          deviceId: device.id,
          path: c.req.path,
          orgLimit,
          reservedLane: reserved ? 'exhausted' : 'not-eligible',
        });
        // Advertise the full window. `orgRateCheck.resetAt` is when ONE slot
        // frees (oldest entry + window), which under sustained saturation is
        // ~now — advertising that would tell the whole fleet to come back in a
        // second and turn backoff into a hot loop, amplifying the very overload
        // that caused the rejection. De-synchronizing the herd is the agent's
        // job, via additive jitter on this value (httputil.applyPositiveJitter),
        // not the server's job via a varying header.
        c.header('Retry-After', String(AGENT_ORG_RATE_WINDOW_SECONDS));
        return c.json({ error: 'org_rate_limit_exceeded' }, 429);
      }

      console.warn('[agentAuth] org rate limit exceeded — admitted via reserved ingest lane', {
        orgId: device.orgId,
        deviceId: device.id,
        path: c.req.path,
        orgLimit,
      });
    }
  }

  // Tenant-status gate: a suspended/churned/soft-deleted org or partner must
  // not keep authenticating its agent fleet. The device-level checks above
  // (token suspension, decommission, quarantine) don't cover the org/partner
  // lifecycle; mirror the API-key path (apiKeyAuth → getActiveOrgTenant) and
  // fail closed. Runs after the rate limiters, and returns the same opaque 401
  // as a stale token so the agent cannot distinguish suspension from a bad
  // token. A denial here is negative-cached (#8050), so a repeat from the same
  // credential within the TTL is refused at the top of this middleware without
  // reaching the device lookup, the limiters or this gate again.
  //
  // #2774 — an `offboarding` tenant resolves to 'draining': still
  // authenticated (that's the whole point — self_uninstall must be
  // deliverable), but only on the narrowed drain surface. Blocked routes get
  // an explicit 403 (distinct from the opaque 401: the tenant state is not a
  // secret from its own fleet, and the agent must not treat this as an auth
  // failure and back off its heartbeat).
  const tenantVerdict = await checkDeviceTenantState(device.orgId, { allowDraining: true });
  if (tenantVerdict.denied) {
    // #8050 — cached: a suspended/churned/deleted tenant is durable state, and
    // reinstatement takes effect within the cache TTL. (A draining tenant is
    // NOT denied here — it resolves to the narrowed surface below, uncached.)
    throw rejectTerminally('tenant_denied');
  }
  const tenantState = tenantVerdict.tenantState;

  // #3986 Layer 2 — a DEVICE drain narrows the route surface exactly as a
  // TENANT drain does. This is the layer that does the real containment work:
  // Layer 1 only decided the credential still authenticates, and without this
  // a removed machine would keep the whole authenticated agent surface —
  // inventory push, BitLocker/FileVault recovery-key ingest
  // (PUT /:id/security/recovery-keys), PAM elevation requests
  // (POST /:id/elevation-requests), patch/event-log/peripheral ingest, and
  // every third-party extension's `<prefix>/agent/:id/*` namespace
  // (extensions/gateway.ts routes those through THIS middleware). A
  // command-type allowlist alone cannot see any of that.
  //
  // Distinct error codes so the agent (and an operator reading logs) can tell
  // "my tenant is leaving" from "this machine was removed"; tenant drain keeps
  // its established `tenant_offboarding` code when both apply.
  //
  // Each drain kind carries its own action set, resolved separately. Neither
  // set contains `rotate-token`: the credentials that route mints outlive the
  // drain window and nothing revokes them, so they go live again on a device
  // restore (#3986) or on an offboarding abort (#3997) — see
  // DEVICE_UNINSTALL_DRAIN_ALLOWED_ACTIONS for the full argument. When BOTH
  // apply they compose by INTERSECTION (BOTH_DRAINS_ALLOWED_ACTIONS) — two
  // narrowing gates can only ever narrow further. Letting the tenant set win
  // instead handed `rotate-token` straight back to a removed device, which is
  // the one case the device set exists to cover.
  //
  // The error CODE still reports the tenant drain when both apply: it is the
  // agent-visible, longer-lived condition, and #2774's clients already parse
  // it. Only the action SET intersects.
  const tenantDraining = tenantState === 'draining';
  const drainNarrowed = tenantDraining || deviceUninstallDraining;
  const drainAllowedActions = tenantDraining
    ? (deviceUninstallDraining ? BOTH_DRAINS_ALLOWED_ACTIONS : TENANT_DRAIN_ALLOWED_ACTIONS)
    : DEVICE_UNINSTALL_DRAIN_ALLOWED_ACTIONS;
  if (drainNarrowed && !isDrainAllowedAgentPath(pathSegments, agentId, drainAllowedActions)) {
    return c.json(
      { error: tenantState === 'draining' ? 'tenant_offboarding' : 'device_uninstall_draining' },
      403,
    );
  }

  // Pre-assignment: a device parked in its partner's
  // holding org is admitted to a positive allowlist only — credential rotation
  // and lifecycle removal. Applied AFTER the drain gate so the two compose by
  // intersection (a request must pass both); a route that does not exist yet
  // is refused by default. Distinct error code so the agent (and an operator
  // reading logs) can tell "waiting for assignment" from an auth failure.
  const isPreAssignment = isUnassignedPoolOrgType(device.organizationType);
  if (isPreAssignment && !isParkedAllowedAgentPath(pathSegments, agentId)) {
    return c.json(PARKED_DEVICE_REFUSAL, 403);
  }

  // Security remediation Wave 5, Task 6 — shared certificate/device binding
  // decision (services/agentCertificateBinding.ts). Runs AFTER bearer/token
  // auth and the tenant-status gate, BEFORE the request is granted access.
  // `device.id` here is the ALREADY-authenticated device row the bearer
  // token matched — never client-controlled input — so a stolen token can
  // never select a different device's certificate identity to bind against.
  // In the default `off` mode this never touches the DB (no perf cost for
  // the common case).
  const certAssertion = readAgentCertificateAssertion(c);
  const bindingDecision = await enforceAgentCertificateBinding({
    deviceId: device.id,
    assertion: certAssertion,
    pathClass: 'rest',
  });
  if (!bindingDecision.allowed) {
    await Promise.all(chargedBuckets.map(({ key, entries }) => refundRateLimitEntries(redis, key, entries)));
    throw new HTTPException(401, { message: 'Invalid agent credentials' });
  }
  // Admitted by every gate above: give the pre-lookup source slot back, so
  // the source budget counts only refused requests.
  await sourceCharge.refund();

  // Source-address bookkeeping runs only for a request every gate above
  // admitted (rate buckets, tenant, drain, parked, certificate binding), so a
  // refused request writes no change record, key or address update. The change
  // records themselves have a per-device daily ceiling
  // (services/agentSourceAddressChange.ts); `last_seen_ip` is updated so it
  // stays correct for a device that moves networks.
  if (sourceIp && sourceIp !== 'unknown') {
    // Detect source-address changes. An agent typically lives at one fairly
    // stable address, so a change is worth an audit row; repeats are grouped
    // the way the per-source bucket groups addresses.
    if (device.lastSeenIp && device.lastSeenIp !== sourceIp) {
      await recordAgentSourceAddressChange(redis, {
        id: device.id,
        orgId: device.orgId,
        hostname: device.hostname ?? null,
        lastSeenIp: device.lastSeenIp,
      }, sourceIp);
    }

    // Persist the new IP fire-and-forget so the request path is never
    // blocked on a write. The next authenticated request will see the
    // updated value. Note: we update even on the first request (when
    // lastSeenIp is NULL) so the first IP-change comparison has something
    // to compare to.
    //
    // #3986 — a device inside the device-remove uninstall drain still updates
    // `last_seen_ip` on the routes the drain admits. The column means "the
    // last source IP we saw this token used from", which stays literally true
    // (and forensically useful) for a machine collecting its own uninstall. It
    // is NOT a liveness signal — `last_seen_at` is, and that one is guarded on
    // terminal status in the heartbeat handler, so the device still reads as
    // Removed in the UI.
    //
    // Calls metered separately (storage sessions, proxy results) run at a far
    // higher rate than the general buckets admit, so there the update is
    // limited to one per device per LAST_SEEN_IP_WRITE_INTERVAL_SECONDS; a
    // later request writes the address once the interval has passed.
    //
    // #8318 §6.4: bound to the identity that authenticated (id + agent_id), so
    // a request the previous install authenticated just before a reattach
    // confirm matches 0 rows instead of stamping the new install's row.
    if (device.lastSeenIp !== sourceIp
      && (!meteredSeparately || await claimLastSeenIpWrite(redis, device.id))) {
      void withSystemDbAccessContext(async () => {
        await updateOwnDeviceRow(db, { deviceId: device.id, agentId: device.agentId }, { lastSeenIp: sourceIp });
      }).catch((err) => {
        console.error('[agentAuth] last_seen_ip update failed:', err);
      });
    }
  }

  if (match.tokenRotationRequired) {
    c.header('x-token-rotation-required', 'true');
  }
  c.set('agentTokenRotationRequired', match.tokenRotationRequired);
  // Issue #2621 — true when the caller authenticated with the STAGED credential
  // of an unconfirmed rotation. /rotate-token/confirm treats this as proof the
  // agent holds a durable copy of the new token and promotes pending->current.
  c.set('agentPendingTokenPresented', match.pendingTokenPresented);

  // #8318 §6.5: the liveness marker the reattach confirm reads. Every gate
  // above passed, so this credential was genuinely used. Throttled and
  // fire-and-forget inside; never throws into the request.
  recordAgentCredentialUse(device.id);

  c.set('agent', {
    deviceId: device.id,
    agentId: device.agentId,
    orgId: device.orgId,
    siteId: device.siteId,
    installIncarnation: device.installIncarnation,
    // #4673 W02 — surfaced here because the self-managed routes skip the
    // request-long wrap below and open their own org context; they read this
    // to populate `currentPartnerId` (the report routes through
    // agentOrgDbContext, the same builder the wrap uses).
    partnerId: device.partnerId,
    role: match.role,
    // The exact hash that authenticated this request (current token). For a
    // rotation-required previous-token match this is still the previous-token
    // hash, but rotate-token rejects those before reaching any CAS, so callers
    // that mint credentials only ever see the current-token hash here.
    authTokenHash: tokenHash,
    tenantDraining: tenantState === 'draining',
    deviceUninstallDraining,
    // #3986 Layer 3 — derived ONCE, here. Three handlers used to each restate
    // `agent.tenantDraining ? ['self_uninstall'] : undefined` at their claim
    // call; a fourth claim site that forgot would have silently claimed every
    // command type, because `claimPendingCommandsForDevice`'s `typeAllowlist`
    // defaults to unrestricted. `undefined` here still means unrestricted, but
    // now there is exactly one place that decides it.
    //
    // A parked device takes the same narrowing: lifecycle removal
    // (`self_uninstall`) is the only command type it may claim or ack.
    claimTypeAllowlist: drainNarrowed || isPreAssignment ? DRAIN_CLAIM_TYPE_ALLOWLIST : undefined,
    isPreAssignment,
  });

  // #1105 — high-frequency, high-concurrency routes that self-manage their DB
  // context to avoid holding ONE transaction across the whole request (which
  // pins a pooled connection idle-in-transaction across non-DB work and
  // self-deadlocks the pool under a mass agent reconnect). These routes MUST
  // open withDbAccessContext themselves around their DB work. Everything else
  // keeps the convenient request-long wrap below.
  //
  // ABSOLUTELY anchored, for the same reason as isDrainAllowedAgentPath above:
  // this used to match on the trailing segment alone, so ANY path ending in
  // `heartbeat` / `reliability` / `commands` — including an extension gateway
  // route at `<prefix>/agent/<id>/…` — silently opted out of the request-long
  // org context. Benign today (no shipped extension route does DB work that
  // depends on the ambient context), but it is the same shape as the real hole
  // fixed above, and the failure mode is the worse direction: a handler that
  // ASSUMED the ambient context would run contextless, which under RLS means a
  // silent zero-row read rather than an error. Now only the core routes listed
  // in SELF_MANAGED_DB_CONTEXT_ACTIONS / SELF_MANAGED_DB_CONTEXT_TWO_SEGMENT_ACTIONS
  // opt out; everything else, extension routes included, keeps the wrap.
  //
  // #6260 — the two-segment counterpart. Same ABSOLUTE anchoring: exact
  // length AND both segments must match, so a crafted extension tail
  // (`.../agents/<id>/pam/reconciliation-bindings`) does not opt out either.
  const isSelfManagedTwoSegmentAction = SELF_MANAGED_DB_CONTEXT_TWO_SEGMENT_ACTIONS.some(
    ([segment0, segment1]) =>
      isCoreAgentPath(pathSegments, agentId, CORE_AGENT_ACTION_INDEX + 2)
      && pathSegments[CORE_AGENT_ACTION_INDEX] === segment0
      && pathSegments[CORE_AGENT_ACTION_INDEX + 1] === segment1,
  );
  // Brokered storage sessions (isStorageSessionPath, above): write operations
  // call object storage over the network (multipart create/complete/abort,
  // list, delete), which must never run inside a held transaction — the
  // handlers open one short org-scoped context per database phase
  // (routes/agents/storageSessions.ts).
  // Proxy result acknowledgements (isTunnelResultPath, above): the result route
  // answers a non-UUID id from the id alone, before the body is parsed and with
  // no database access (routes/agents/commands.ts answerRowlessCommandResult),
  // so it needs no request-long transaction — otherwise one BEGIN/COMMIT per
  // proxied request from an older agent.
  const isSelfManagedSingleSegmentAction = isCoreAgentPath(pathSegments, agentId, CORE_AGENT_ACTION_INDEX + 1)
    && SELF_MANAGED_DB_CONTEXT_ACTIONS.has(pathSegments[CORE_AGENT_ACTION_INDEX] ?? '');
  const isSelfManaged = isSelfManagedSingleSegmentAction
    || isSelfManagedTwoSegmentAction
    || isStorageSessionPath
    || isTunnelResultPath;
  // #13612 — the report routes are self-managed but keep the #8839 body
  // buffer below (see SELF_MANAGED_REPORT_ACTIONS).
  const isSelfManagedReportAction = (
    isSelfManagedSingleSegmentAction
    && SELF_MANAGED_REPORT_ACTIONS.has(pathSegments[CORE_AGENT_ACTION_INDEX] ?? '')
  ) || SELF_MANAGED_REPORT_TWO_SEGMENT_ACTIONS.some(
    ([segment0, segment1]) =>
      isCoreAgentPath(pathSegments, agentId, CORE_AGENT_ACTION_INDEX + 2)
      && pathSegments[CORE_AGENT_ACTION_INDEX] === segment0
      && pathSegments[CORE_AGENT_ACTION_INDEX + 1] === segment1,
  );
  if (isSelfManaged && !isSelfManagedReportAction) {
    await next();
    return;
  }

  // #8839 — receive the WHOLE request body before the request-long org
  // transaction opens. Routes inside the wrap parse their body (`bodyLimit` →
  // `zValidator` → handler) after `next()`, so reading it inside the wrap held
  // a pooled connection idle-in-transaction for as long as a stalled upload
  // took to arrive — one tenant's misbehaving proxy drained the whole pool for
  // everyone (2026-10-15). The auth SELECT above stays first: it is short and
  // rejects unauthenticated uploads before any body is read. The self-managed
  // report routes (#13612) are buffered here too, so they keep the same
  // receive deadlines; every other self-managed and storage-session route
  // (returned above) reads its own body, unbuffered.
  const bodyRefusal = await bufferAgentRequestBody(c, { agentId: device.agentId, orgId: device.orgId });
  if (bodyRefusal) return bodyRefusal;

  if (isSelfManaged) {
    // A report route: its handler opens its own short org context.
    await next();
    return;
  }

  await withDbAccessContext(
    agentOrgDbContext({ orgId: device.orgId, partnerId: device.partnerId, isPreAssignment }),
    async () => {
      await next();
    }
  );
}
