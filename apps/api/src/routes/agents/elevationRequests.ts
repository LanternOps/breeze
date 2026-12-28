import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';

import { db, runOutsideDbContext, withDbAccessContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { captureException } from '../../services/sentry';
import {
  approvalRequests,
  devices,
  elevationAudit,
  elevationRequests,
  normalizeSignerGroupEntries,
  pamOrgConfig,
  pamRules,
  pamSignerGroups,
  type SignerGroupEntry,
} from '../../db/schema';
import { PAM_PROMPT_RENDERERS } from '../../db/schema/elevations';
import { pamPendingExpiresAt } from '../../jobs/pamPendingTtl';
import { writeAuditEvent } from '../../services/auditEvents';
import { getRedis } from '../../services/redis';
import { rateLimiter } from '../../services/rate-limit';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import { evaluatePamBridge, type PamBridgeVerdict } from '../../services/pamBridge';
import { evaluatePamRules, type PamRuleMatch } from '../../services/pamRuleEngine';
import { publishEvent, type EventType } from '../../services/eventBus';
import { resolveElevationApprovers } from '../../services/pamApprovers';
import { notifyPendingElevation } from '../../services/pamElevationNotify';
import {
  dispatchApprovalPushToTokens,
  getUserPushTokens,
  type TaggedPushToken,
} from '../../services/expoPush';
import type { RiskTier } from '@breeze/shared';
import { createPamDecisionIntent } from '../../services/pamActuationLifecycle';
import { buildPamConfigUpdate } from './helpers';
import { currentOwnershipEpochSql } from '../../services/deviceOwnershipEpoch';
import { resolveMessageBranding } from '../../services/endpointMessaging/brandingSnapshot';

// PAM Track 3: agent-side endpoint that records UAC consent.exe observations
// as `elevation_requests` rows with flow_type='uac_intercept'. Auth is the
// standard agent bearer token (agentAuthMiddleware, mounted in
// routes/agents/index.ts). The middleware attaches { deviceId, agentId,
// orgId, siteId, role } to ctx.var.agent.
//
// #1163: ingest now runs the decisioning chain before inserting —
//   1. software-policy bridge (services/pamBridge.ts): allowlist →
//      auto_approved, blocklist → denied;
//   2. PAM-native rules (services/pamRuleEngine.ts) when no policy binds:
//      auto_approve / auto_deny / require_approval / ignore;
//   3. otherwise the row stays 'pending' (manual approval queue).
// Every outcome writes elevation_audit + emits an elevation.* event.
// Decisioning errors fail SAFE to 'pending' — never auto-approve on error.

// Body cap: 32 KB. Agent CommandLine fields can be long (multi-arg installer
// invocations) but anything beyond 32 KB is almost certainly junk or abuse.
const ELEVATION_REQUEST_MAX_BODY_BYTES = 32 * 1024;

// Rate limit: 10 req/s per device. UAC prompts are rare in normal use; a
// machine emitting more than this is misbehaving or being flooded. 600 in a
// 60-second window approximates 10/s while smoothing over bursts.
const ELEVATION_REQUEST_RATE_LIMIT = 600;
const ELEVATION_REQUEST_RATE_WINDOW_SECONDS = 60;

// How long an auto-approved elevation stays valid when neither the matching
// pam_rule nor (future) org config specifies a duration. Conservative: the
// uac_intercept flow only needs the window in which consent.exe is satisfied.
const PAM_DEFAULT_AUTO_APPROVAL_DURATION_MINUTES = 15;

// #1254: how long a fanned-out mobile approval_request stays actionable. The
// technician has this long to tap approve/deny before it self-expires; the
// underlying elevation has its own (null-until-approved) expiry.
const PAM_MOBILE_APPROVAL_TTL_MINUTES = 15;

/**
 * Map a software-policy bridge verdict + signer presence to the mobile
 * approval risk tier shown on the technician's phone. Pure — unit-tested.
 *
 * At the pending insert site `verdict` is effectively null (an allowlist /
 * blocklist match would already have auto-decided the elevation, so the row
 * never reaches the mobile bridge). The signer signal still matters: an
 * UNSIGNED binary asking for admin is riskier than a signed one, so it tiers
 * up. A blocklist verdict (defensive — shouldn't reach here) is 'critical'; an
 * allowlist verdict is 'low'.
 */
export function elevationVerdictToRiskTier(
  verdict: PamBridgeVerdict | null,
  hasSigner: boolean,
): RiskTier {
  if (verdict?.match === 'blocklist') return 'critical';
  if (verdict?.match === 'allowlist') return 'low';
  return hasSigner ? 'medium' : 'high';
}

/**
 * Last path segment of a Windows or POSIX path. `node:path` basename only
 * splits on the host separator, but the agent always reports Windows-style
 * backslash paths, so split on both.
 */
function pathBasename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

export const elevationRequestSchema = z.object({
  subject_username: z.string().min(1).max(255),
  target_executable_path: z.string().min(1).max(4096),
  target_executable_hash: z.string().max(128).optional(),
  target_executable_signer: z.string().max(255).optional(),
  // STRONG signer signal (#1776): SHA-256 Authenticode leaf-cert thumbprint,
  // 64-hex. Optional — older agents and the current Windows extraction (which
  // still defers WinTrust, see agent/internal/etwlua) don't send it yet, so the
  // engine treats absence as "no thumbprint" (thumbprint-pinned rules fail
  // closed). Validated as exactly 64 hex chars when present.
  target_executable_signer_thumbprint: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .optional(),
  pid: z.number().int().min(0).max(2 ** 32 - 1).optional(),
  parent_image: z.string().max(4096).optional(),
  command_line: z.string().max(8192).optional(),
  observed_at: z.string().datetime({ offset: true }).optional(),
  // #10190 W07: the renderer the agent intends to ask the end user's first
  // question with (assist | native | headless). Audit only. An unknown value
  // is dropped rather than failing the submit.
  first_question_renderer: z.enum(PAM_PROMPT_RENDERERS).optional().catch(undefined),
});

export type ElevationRequestPayload = z.infer<typeof elevationRequestSchema>;

type IngestDecision =
  | { kind: 'pending' }
  | {
      kind: 'auto_approved';
      source: 'policy' | 'rule';
      policyId?: string;
      rule?: PamRuleMatch;
      durationMinutes: number;
    }
  | { kind: 'denied'; source: 'policy' | 'rule' | 'default'; policyId?: string; rule?: PamRuleMatch }
  | { kind: 'ignored'; rule: PamRuleMatch };

/** Event emission must never fail ingest — the row is already committed. */
async function safePublish(
  type: EventType,
  orgId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await publishEvent(type, orgId, payload, 'pam-ingest');
  } catch (err) {
    console.error(`[ElevationRequests] event publish failed (${type}):`, err);
  }
}

/** Longest support name sent to the agent, in code points (`NAME_MAX` in brandingSnapshot). */
const PAM_SUPPORT_NAME_MAX = 120;

/**
 * #8928: the partner's name as the end user's toasts show it ("Request
 * approved … by {s}"). Only a real partner name: the generic sender identity
 * ("Your IT support team") reads badly mid-sentence, so it is omitted and the
 * agent falls back to "IT". Runs after the org-scoped ingest transaction has
 * closed, in its own system context (partner branding is partner-axis data).
 */
async function resolvePamSupportName(orgId: string): Promise<string | null> {
  try {
    const resolved = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => resolveMessageBranding(orgId)),
    );
    if (!resolved || resolved.senderIdentity !== 'partner') return null;
    const name = resolved.branding.companyName.trim();
    if (!name) return null;
    return Array.from(name).slice(0, PAM_SUPPORT_NAME_MAX).join('');
  } catch (err) {
    console.warn(`[ElevationRequests] support-name lookup failed for org=${orgId}; the notices will say "IT":`, err);
    return null;
  }
}

/**
 * #1254 — mobile approval bridge. For a freshly-inserted PENDING uac_intercept
 * elevation, fan out one mobile approval_request per eligible technician
 * approver and push each to their phone. Whichever approver decides first on
 * mobile mirrors that decision back onto the elevation (see decideHandler in
 * routes/approvals.ts) and expires the siblings.
 *
 * BEST-EFFORT: the elevation row is already committed and the agent's 201 must
 * not depend on this. The whole body is wrapped in try/catch by the caller, and
 * each per-approver push is additionally swallowed so one bad token can't drop
 * the rest. No actuate command is enqueued (parity with pam.ts respond — that's
 * deferred to #1150).
 *
 * Returns the approver counts the resolver saw plus how many approval rows
 * were created, so the caller can record a request that asked nobody on
 * mobile: `asked === 0`, whether no approver resolved (#11231), every
 * resolved approver's insert failed (#12749), or the approver lookup itself
 * failed (#12889, counts null). Each failed insert is also logged per approver
 * below. A failed push-token lookup and push dispatch failures (after the DB
 * context closes) are logged per approver and not counted: the approval row
 * exists, so the request was asked.
 */
async function fanOutMobileApprovals(args: {
  elevationRequestId: string;
  device: { id: string; orgId: string; siteId: string | null; hostname: string };
  payload: ElevationRequestPayload;
  reason: string;
  bridgeVerdict: PamBridgeVerdict | null;
  expiresAt: Date;
}): Promise<ApproverReach> {
  const { elevationRequestId, device, payload, reason, bridgeVerdict, expiresAt } = args;

  const hasSigner = !!payload.target_executable_signer;
  const riskTier = elevationVerdictToRiskTier(bridgeVerdict, hasSigner);
  const exeName = pathBasename(payload.target_executable_path);
  const actionLabel = exeName ? `Elevate ${exeName}` : 'Run as administrator';
  const riskSummary = `${payload.subject_username} requested admin to run ${
    payload.target_executable_path
  }${hasSigner ? ` (signed by ${payload.target_executable_signer})` : ' (unsigned)'}.`;

  const actionArguments: Record<string, unknown> = {
    targetExecutablePath: payload.target_executable_path,
    targetExecutableSigner: payload.target_executable_signer ?? null,
    targetExecutableHash: payload.target_executable_hash ?? null,
    parentImage: payload.parent_image ?? null,
    commandLine: payload.command_line ?? null,
    reason,
    subjectUsername: payload.subject_username,
    deviceHostname: device.hostname,
  };

  // approval_requests is Shape-6 RLS (USING/WITH CHECK user_id = current_user
  // OR scope='system'). This ingest path runs in the agent's ORG-scoped DB
  // context, under which the INSERT is DENIED. withSystemDbAccessContext is a
  // no-op when a context is already open (db/index.ts), so we must FIRST escape
  // the request context with runOutsideDbContext, THEN open a system context —
  // exactly as routes/agents/commands.ts does. All DB reads/writes (resolve
  // approvers, the per-approver approval_requests insert, push-token lookup) run
  // inside this one system context; we then perform the Expo network calls
  // AFTER it closes so we never hold the DB transaction open across the network
  // round-trip (the held-context tripwire in db/index.ts).
  const { pushTargets, reach } = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      // A savepoint, so a caught lookup failure does not rethrow when this
      // context commits (#11203). Unknown counts are null, not 0 (#12889).
      const { approverIds, candidates, withDevice } = await withDbTransaction(() =>
        resolveElevationApprovers(device.orgId),
      ).catch((err: unknown) => {
        const { cause, name } = err as { cause?: { code?: unknown }; name?: unknown };
        console.error(
          `[ElevationRequests] approver lookup failed for elevation=${elevationRequestId}: ${String(cause?.code ?? name ?? 'unknown')}`,
        );
        return { approverIds: [], candidates: null, withDevice: null };
      });
      const reach: ApproverReach = { candidates, withDevice, asked: 0 };
      if (approverIds.length === 0) return { pushTargets: [], reach };

      const targets: Array<{ approvalId: string; actionLabel: string; tokens: TaggedPushToken[] }> = [];
      for (const userId of approverIds) {
        let approvalId: string;
        try {
          // A savepoint, so one approver's failed insert leaves the next approver's
          // insert and this context's commit intact (#11225).
          const [row] = await withDbTransaction(() => db
            .insert(approvalRequests)
            .values({
              userId,
              elevationRequestId,
              requestingClientLabel: 'Breeze Agent',
              requestingMachineLabel: device.hostname ?? null,
              actionLabel,
              actionToolName: 'uac_intercept',
              actionArguments,
              riskTier,
              riskSummary,
              status: 'pending',
              isRecursive: false,
              expiresAt,
            })
            .returning({ id: approvalRequests.id }));
          if (!row) continue;
          approvalId = row.id;
        } catch (err) {
          // The SQLSTATE or error name only: a Drizzle query error serializes its
          // bound parameters, which here include the elevated command line.
          const { cause, name } = err as { cause?: { code?: unknown }; name?: unknown };
          console.error(
            `[ElevationRequests] mobile approval insert failed for user=${userId} elevation=${elevationRequestId}: ${String(cause?.code ?? name ?? 'unknown')}`,
          );
          continue;
        }

        reach.asked += 1;
        // A savepoint too, so a failed lookup cannot roll back the approval rows
        // already inserted (#12889). The approver keeps the row, only the push is lost.
        const tokens = await withDbTransaction(() => getUserPushTokens(userId)).catch((err: unknown) => {
          const { cause, name } = err as { cause?: { code?: unknown }; name?: unknown };
          console.error(
            `[ElevationRequests] push-token lookup failed for user=${userId} elevation=${elevationRequestId}: ${String(cause?.code ?? name ?? 'unknown')}`,
          );
          return [];
        });
        targets.push({ approvalId, actionLabel, tokens });
      }
      return { pushTargets: targets, reach };
    }),
  );

  // Push network calls run OUTSIDE the system DB context (no open transaction
  // held across the HTTP round-trip). Push is best-effort per approver — a dead
  // token or provider outage must not block the remaining approvers or the 201.
  // dispatchApprovalPushToTokens fans each approver's pre-resolved tokens out
  // across every provider (Expo relay + native APNs) and never throws.
  for (const { approvalId, actionLabel: label, tokens } of pushTargets) {
    if (tokens.length === 0) continue;
    // dispatchApprovalPushToTokens is best-effort and does not throw, but keep
    // a defensive swallow so one unexpected failure can't drop the remaining
    // approvers.
    try {
      await dispatchApprovalPushToTokens(tokens, {
        approvalId,
        actionLabel: label,
        requestingClientLabel: 'Breeze Agent',
      });
    } catch (err) {
      console.error(
        `[ElevationRequests] mobile push failed for approval=${approvalId}:`,
        err,
      );
    }
  }
  return reach;
}

/** What the approver resolution found for one request: counts, never identities. */
interface ApproverReach {
  /** Active users holding pam:approve for the org; null when the lookup failed. */
  candidates: number | null;
  /** Of those, how many have an active, notifications-enabled mobile device; null likewise. */
  withDevice: number | null;
  /** Of those, how many got an approval_requests row (#12749). */
  asked: number;
}

/**
 * Why a pending request asked nobody on mobile. The first two mean no approver
 * resolved (#11231); `approval_insert_failed` means approvers with a notifying
 * device resolved but every one of their approval_requests inserts failed
 * (#12749), so `with_notifying_device` is also the number of failed inserts.
 * `approver_lookup_failed` means the approver lookup itself failed (#12889), so
 * both counts are unknown and recorded as null.
 */
type NoApproverReason =
  | 'no_permission_holder'
  | 'no_notifying_device'
  | 'approval_insert_failed'
  | 'approver_lookup_failed';

function noApproverReason(reach: ApproverReach): NoApproverReason {
  if (reach.candidates === null) return 'approver_lookup_failed';
  if (reach.candidates === 0) return 'no_permission_holder';
  if (reach.withDevice === 0) return 'no_notifying_device';
  return 'approval_insert_failed';
}

/**
 * #11231 / #12749: a pending request that asked no MOBILE approver: no
 * approval_requests row was created, so nobody was asked by push. Record it as
 * one warn line and one audit event, both carrying why as a reason and counts.
 * `no_permission_holder` means nobody can decide it at all, so it sits unseen
 * until the stale-pending expirer closes it. `no_notifying_device` means
 * holders exist but none has a notifying phone. `approval_insert_failed` means
 * holders with a notifying phone resolved but every approval insert for them
 * failed (each failure is also logged per approver). In the last two cases
 * those who can see the device's site are still told in-app and by email
 * (services/pamElevationNotify.ts, which logs its own warn line when nobody is
 * left to tell), so the event records a push gap. `approver_lookup_failed`
 * means the lookup of who can approve failed (#12889): both counts are unknown,
 * so they are null, never 0 (which would read as nobody holding pam:approve).
 *
 * Not in any transaction of the request: `writeAuditEvent` persists on its own
 * pooled connection in a fresh system context (`persistAuditLog`) and is
 * fire-and-forget. The write itself never rejects (a failed write goes to the
 * audit retry queue); a synchronous failure building the audit params would
 * throw, and the caller's bridge try/catch keeps that from failing the 201.
 * It runs after the fan-out's system context has closed, so it never holds a
 * second connection beside that one or rolls back anything the fan-out wrote.
 * The warn line is written first, so the condition is visible even if the
 * audit row is eventually dropped.
 *
 * Scope: only a request with no approval row. A request whose approval rows
 * were created but whose pushes all failed is not recorded here (see
 * fanOutMobileApprovals).
 */
function recordNoApproverReached(
  c: Parameters<typeof writeAuditEvent>[0],
  args: { orgId: string; actorId: string; elevationRequestId: string; reach: ApproverReach },
): void {
  const { orgId, actorId, elevationRequestId, reach } = args;
  const reason = noApproverReason(reach);
  console.warn('[ElevationRequests] pending elevation reached no approver', {
    elevationRequestId,
    orgId,
    reason,
    permissionHolders: reach.candidates,
    withNotifyingDevice: reach.withDevice,
  });
  writeAuditEvent(c, {
    orgId,
    actorType: 'agent',
    actorId,
    action: 'agent.elevation_request.no_approver',
    resourceType: 'elevation_request',
    resourceId: elevationRequestId,
    details: {
      flow_type: 'uac_intercept',
      reason,
      permission_holders: reach.candidates,
      with_notifying_device: reach.withDevice,
    },
  });
}

export const elevationRequestsRoutes = new Hono();
// Elevation-request ingest is the main agent's job; reject watchdog tokens.
elevationRequestsRoutes.use('*', requireAgentRole);

elevationRequestsRoutes.post(
  '/:id/elevation-requests',
  // Body-size check happens before zod parses, so a 32 MB payload doesn't
  // first consume zod CPU. Hono exposes the raw Request; we read the
  // Content-Length header (the body has not been buffered yet at this
  // point in the middleware chain).
  async (c, next) => {
    const lenHeader = c.req.header('content-length');
    if (lenHeader) {
      const len = Number.parseInt(lenHeader, 10);
      if (Number.isFinite(len) && len > ELEVATION_REQUEST_MAX_BODY_BYTES) {
        return c.json({ error: 'Body too large' }, 413);
      }
    }
    return next();
  },
  zValidator('json', elevationRequestSchema),
  async (c) => {
    const agentId = c.req.param('id');
    const payload = c.req.valid('json');
    const agent = c.get('agent') as
      | { deviceId?: string; orgId?: string; agentId?: string; siteId?: string; partnerId?: string }
      | undefined;

    // Fail fast on a token that authenticated but carries no org. This handler
    // now builds its own RLS context (see below); a vacuous one (orgId '',
    // accessibleOrgIds []) would make the device lookup RLS-deny and surface
    // as a 404 with no signal. Mirrors eventlogs.ts.
    if (!agent?.orgId) {
      console.error(`[ElevationRequests] ingest with no org context agent=${agentId}`);
      return c.json({ error: 'Agent context missing organization' }, 401);
    }
    const orgId = agent.orgId;

    // Rate limit per device. Keying on deviceId from the auth context
    // prevents a stolen token from inflating a different device's budget.
    // Fall back to agentId if the middleware didn't populate deviceId
    // (shouldn't happen, but defensive).
    const rateKey = agent?.deviceId ?? agentId;
    const redis = getRedis();
    const rateCheck = await rateLimiter(
      redis,
      `elevation:rate:device:${rateKey}`,
      ELEVATION_REQUEST_RATE_LIMIT,
      ELEVATION_REQUEST_RATE_WINDOW_SECONDS,
    );
    if (!rateCheck.allowed) {
      return c.json(
        {
          error: 'Rate limit exceeded',
          resetAt: rateCheck.resetAt.toISOString(),
        },
        429,
      );
    }

    // #6130 / #1105 — everything below touches the DB, so it runs inside a
    // context this handler opens ITSELF. `elevation-requests` is in
    // SELF_MANAGED_DB_CONTEXT_ACTIONS (middleware/agentAuth.ts), so
    // agentAuthMiddleware no longer wraps the whole request in a
    // request-long transaction — which is what let the Redis rate-limit
    // round-trip above run without pinning a pooled connection
    // idle-in-transaction. The context mirrors the one the middleware used
    // to build (see the wrap site there): org scope, no partner-AXIS write
    // access, and the device org's owning partner on the read-only
    // `currentPartnerId` axis.
    const ingest = await withDbAccessContext(
      {
        scope: 'organization' as const,
        orgId,
        accessibleOrgIds: [orgId],
        accessiblePartnerIds: [],
        currentPartnerId: agent?.partnerId ?? null,
      },
      async () => {
      const [device] = await db
        .select({
          id: devices.id,
          orgId: devices.orgId,
          siteId: devices.siteId,
          hostname: devices.hostname,
        })
        .from(devices)
        .where(eq(devices.agentId, agentId))
        .limit(1);

      if (!device) {
        return c.json({ error: 'Device not found' }, 404);
      }

      // Same resolution the agent's own heartbeat uses to decide whether it
      // should be capturing UAC events at all (config-policy hierarchy, org
      // grandfathering, then the opt-in-off default). A device with capture
      // disabled has no legitimate reason to post observations here; without
      // this gate a misbehaving agent can still insert
      // elevation_requests rows and fan out mobile approval pushes to every
      // PAM approver even though the org never turned PAM/UAC interception
      // on, which is unbounded table growth and push flooding with zero
      // product value. Mirrors the existing 'ignored' response shape (the
      // agent treats any 200/201 as success and ignores the body either way).
      const pamSettings = await buildPamConfigUpdate(device.id, { orgId: device.orgId });
      if (!pamSettings.uacInterceptionEnabled) {
        console.warn(
          `[ElevationRequests] ingest refused: PAM/UAC interception disabled for device=${device.id} org=${device.orgId}`,
        );
        return c.json({ id: null, status: 'ignored' }, 200);
      }

      const observedAt = payload.observed_at ? new Date(payload.observed_at) : new Date();
      if (Number.isNaN(observedAt.getTime())) {
        return c.json({ error: 'Invalid observed_at' }, 400);
      }

      const clientIp = getTrustedClientIpOrUndefined(c);
      const userAgent = c.req.header('user-agent') ?? null;

      // Reason: synthesized server-side. The agent only sends discovery data;
      // it doesn't get to write arbitrary reason text.
      const reason = `UAC consent UI observed for ${payload.target_executable_path}`;

      // ------------------------------------------------------------------
      // Decisioning (#1163). Both evaluators run inside the request's
      // org-scoped withDbAccessContext (opened by THIS handler since #6130), so
      // policy/rule lookups are RLS-scoped to the device's org. Any error
      // fails SAFE to 'pending' — an evaluator outage must never become an
      // auto-approval, and degrading a blocklist deny to a pending row is
      // preferable to dropping the observation entirely.
      // ------------------------------------------------------------------
      // Assigned inside the savepoint below, so these are cast rather than
      // annotated: an annotation narrows them to the initial value here.
      let bridgeVerdict = null as PamBridgeVerdict | null;
      let decided = { kind: 'pending' } as IngestDecision;
      try {
        // A savepoint, so a failed lookup fails safe to pending and the request
        // row below still commits (#11225).
        await withDbTransaction(async () => {
          bridgeVerdict = await evaluatePamBridge({
            orgId: device.orgId,
            deviceId: device.id,
            targetExecutablePath: payload.target_executable_path,
            targetExecutableHash: payload.target_executable_hash,
            targetExecutableSigner: payload.target_executable_signer,
          });

          if (bridgeVerdict.match === 'blocklist') {
            decided = { kind: 'denied', source: 'policy', policyId: bridgeVerdict.policyId };
          } else if (bridgeVerdict.match === 'allowlist') {
            decided = {
              kind: 'auto_approved',
              source: 'policy',
              policyId: bridgeVerdict.policyId,
              durationMinutes: PAM_DEFAULT_AUTO_APPROVAL_DURATION_MINUTES,
            };
          } else {
            // No software policy bound — fall through to PAM-native rules.
            const orgRules = await db
              .select()
              .from(pamRules)
              .where(
                and(
                  eq(pamRules.orgId, device.orgId),
                  eq(pamRules.enabled, true),
                  device.siteId
                    ? or(isNull(pamRules.siteId), eq(pamRules.siteId, device.siteId))
                    : isNull(pamRules.siteId),
                ),
              );
            // Resolve any signer groups referenced by the candidate rules so the
            // engine can match matchSignerGroupId against the group's members.
            const signerGroupIds = [
              ...new Set(
                orgRules
                  .map((r) => r.matchSignerGroupId)
                  .filter((x): x is string => x != null),
              ),
            ];
            let signerGroups: Map<string, SignerGroupEntry[]> | undefined;
            if (signerGroupIds.length > 0) {
              const groups = await db
                .select({ id: pamSignerGroups.id, signers: pamSignerGroups.signers })
                .from(pamSignerGroups)
                .where(
                  and(
                    eq(pamSignerGroups.orgId, device.orgId),
                    inArray(pamSignerGroups.id, signerGroupIds),
                  ),
                );
              // Normalize the stored jsonb (legacy bare CNs and/or new entry
              // objects) to canonical entries the engine matches against (#1776).
              signerGroups = new Map(groups.map((g) => [g.id, normalizeSignerGroupEntries(g.signers)]));
            }
            const ruleMatch = evaluatePamRules(
              orgRules,
              {
                targetExecutablePath: payload.target_executable_path,
                targetExecutableHash: payload.target_executable_hash,
                targetExecutableSigner: payload.target_executable_signer,
                targetExecutableSignerThumbprint: payload.target_executable_signer_thumbprint,
                subjectUsername: payload.subject_username,
                parentImage: payload.parent_image,
                commandLine: payload.command_line,
                at: observedAt,
              },
              signerGroups,
            );
            if (!ruleMatch) {
              // No software policy and no PAM rule matched — apply the org's
              // default verdict for unmatched elevations. The historical default
              // (and the default when no config row exists) is require_approval,
              // i.e. leave the request pending; an org can opt into auto_deny.
              const [cfg] = await db
                .select({ verdict: pamOrgConfig.defaultUnmatchedVerdict })
                .from(pamOrgConfig)
                .where(eq(pamOrgConfig.orgId, device.orgId))
                .limit(1);
              if (cfg?.verdict === 'auto_deny') {
                decided = { kind: 'denied', source: 'default' };
              }
            } else {
              switch (ruleMatch.verdict) {
                case 'auto_approve':
                  decided = {
                    kind: 'auto_approved',
                    source: 'rule',
                    rule: ruleMatch,
                    durationMinutes:
                      ruleMatch.approvalDurationMinutes ??
                      PAM_DEFAULT_AUTO_APPROVAL_DURATION_MINUTES,
                  };
                  break;
                case 'auto_deny':
                  decided = { kind: 'denied', source: 'rule', rule: ruleMatch };
                  break;
                case 'ignore':
                  decided = { kind: 'ignored', rule: ruleMatch };
                  break;
                case 'require_approval':
                default:
                  decided = { kind: 'pending' };
                  break;
              }
            }
          }
        });
      } catch (err) {
        console.error(
          `[ElevationRequests] decisioning failed for device=${device.id} org=${device.orgId} (failing safe to pending):`,
          err,
        );
        // A blocklist deny that cannot be evaluated becomes a pending request, so
        // an outage here has to reach someone.
        captureException(err instanceof Error ? err : new Error(String(err)));
        decided = { kind: 'pending' };
      }
      const decision = decided;

      // 'ignore' rules suppress the request entirely: no elevation_requests
      // row (the approval queue stays signal-only), but the observation is
      // still recorded in the general audit log for forensics.
      if (decision.kind === 'ignored') {
        writeAuditEvent(c, {
          orgId: agent?.orgId ?? device.orgId,
          actorType: 'agent',
          actorId: agent?.agentId ?? agentId,
          action: 'agent.elevation_request.ignored',
          resourceType: 'elevation_request',
          resourceId: decision.rule.ruleId,
          details: {
            flow_type: 'uac_intercept',
            subject_username: payload.subject_username,
            target_executable_path: payload.target_executable_path,
            pam_rule_id: decision.rule.ruleId,
            pam_rule_name: decision.rule.ruleName,
          },
        });
        // The agent treats any 200/201 as success and ignores the body.
        return c.json({ id: null, status: 'ignored' }, 200);
      }

      const now = new Date();
      const status =
        decision.kind === 'auto_approved'
          ? 'auto_approved'
          : decision.kind === 'denied'
            ? 'denied'
            : 'pending';

      try {
        const row = await db.transaction(async (tx) => {
          const expiresAt = decision.kind === 'auto_approved'
            ? new Date(now.getTime() + decision.durationMinutes * 60_000)
            : null;
          const inserted = await tx.insert(elevationRequests)
          .values({
            orgId: device.orgId,
            siteId: device.siteId ?? null,
            deviceId: device.id,
            deviceEpoch: currentOwnershipEpochSql(device.id),
            flowType: 'uac_intercept',
            subjectUserId: null,
            subjectUsername: payload.subject_username,
            reason,
            targetExecutablePath: payload.target_executable_path,
            targetExecutableHash: payload.target_executable_hash ?? null,
            targetExecutableSigner: payload.target_executable_signer ?? null,
            status,
            requestedAt: observedAt,
            approvedAt: decision.kind === 'auto_approved' ? now : null,
            expiresAt,
            denialReason:
              decision.kind === 'denied'
                ? decision.source === 'policy'
                  ? 'Blocked by software policy'
                  : decision.source === 'default'
                    ? 'Blocked by org default (no matching policy or rule)'
                    : `Blocked by PAM rule "${decision.rule?.ruleName ?? ''}"`
                : null,
            softwarePolicyMatchId:
              decision.kind !== 'pending' && decision.source === 'policy'
                ? (decision.policyId ?? null)
                : null,
            clientIp: clientIp ?? null,
            userAgent,
            metadata: {
              pid: payload.pid,
              parent_image: payload.parent_image,
              command_line: payload.command_line,
              ...(decision.kind !== 'pending' && decision.rule
                ? { pam_rule_id: decision.rule.ruleId, pam_rule_name: decision.rule.ruleName }
                : {}),
            },
          })
          .returning({
            id: elevationRequests.id,
            status: elevationRequests.status,
            revision: elevationRequests.revision,
          });

          const insertedRow = inserted[0];
          if (!insertedRow) throw new Error('Insert returned no row');

          // Request, audit chain, desired state, and outbox are one atomic write.
          const auditRows: (typeof elevationAudit.$inferInsert)[] = [
            {
              orgId: device.orgId,
              elevationRequestId: insertedRow.id,
              eventType: 'requested',
              actor: 'end_user',
              details: {
                subject_username: payload.subject_username,
                target_executable_path: payload.target_executable_path,
                ...(payload.first_question_renderer ? { first_question_renderer: payload.first_question_renderer } : {}),
              },
              occurredAt: observedAt,
            },
          ];
          if (decision.kind === 'auto_approved' || decision.kind === 'denied') {
            auditRows.push({
              orgId: device.orgId,
              elevationRequestId: insertedRow.id,
              eventType: decision.kind === 'auto_approved' ? 'auto_approved' : 'denied',
              actor: 'policy',
              details:
                decision.source === 'policy'
                  ? { software_policy_id: decision.policyId }
                  : decision.source === 'default'
                    ? { default_unmatched_verdict: 'auto_deny' }
                    : {
                        pam_rule_id: decision.rule?.ruleId,
                        pam_rule_name: decision.rule?.ruleName,
                      },
              occurredAt: now,
            });
          }
          for (const evidence of bridgeVerdict?.auditMatches ?? []) {
            auditRows.push({
              orgId: device.orgId,
              elevationRequestId: insertedRow.id,
              eventType: 'evidence_attached',
              actor: 'policy',
              details: {
                software_policy_id: evidence.policyId,
                rule_name: evidence.ruleName,
                matched_field: evidence.matchedField,
              },
              occurredAt: now,
            });
          }
          await tx.insert(elevationAudit).values(auditRows);

          let enforcementStatus: 'pending_dispatch' | 'cleanup_pending' | 'refused' | null = null;
          let refusalReason: string | null = null;
          let finalStatus: typeof insertedRow.status = insertedRow.status;
          if (decision.kind === 'auto_approved' || decision.kind === 'denied') {
            const actuation = await createPamDecisionIntent(tx, {
              request: {
                id: insertedRow.id,
                orgId: device.orgId,
                deviceId: device.id,
                targetExecutablePath: payload.target_executable_path,
                targetExecutableHash: payload.target_executable_hash ?? null,
                subjectUsername: payload.subject_username,
              },
              requestRevision: insertedRow.revision,
              decision: decision.kind,
              expiresAt,
            });
            if (actuation.refusalReason) {
              enforcementStatus = 'refused';
              refusalReason = actuation.refusalReason;
              finalStatus = 'denied';
            } else {
              enforcementStatus = actuation.desiredState === 'active'
                ? 'pending_dispatch'
                : 'cleanup_pending';
            }
          }
          return { ...insertedRow, status: finalStatus, enforcementStatus, refusalReason };
        });

        writeAuditEvent(c, {
          orgId: agent?.orgId ?? device.orgId,
          actorType: 'agent',
          actorId: agent?.agentId ?? agentId,
          action: 'agent.elevation_request.submit',
          resourceType: 'elevation_request',
          resourceId: row.id,
          details: {
            flow_type: 'uac_intercept',
            subject_username: payload.subject_username,
            target_executable_path: payload.target_executable_path,
            ingest_status: row.status,
            ...(payload.first_question_renderer ? { first_question_renderer: payload.first_question_renderer } : {}),
          },
        });

        // A refused auto-approval (see createPamDecisionIntent) left the row
        // denied, so it is published as a denial — never as auto_approved.
        const eventType: EventType =
          decision.kind === 'auto_approved' && !row.refusalReason
            ? 'elevation.auto_approved'
            : decision.kind === 'denied' || row.refusalReason
              ? 'elevation.denied'
              : 'elevation.requested';
        await safePublish(eventType, device.orgId, {
          elevationRequestId: row.id,
          deviceId: device.id,
          flowType: 'uac_intercept',
          status: row.status,
          ...(row.refusalReason ? { enforcementStatus: 'refused', reason: row.refusalReason } : {}),
          subjectUsername: payload.subject_username,
          targetExecutablePath: payload.target_executable_path,
          ...(decision.kind !== 'pending' && decision.source === 'policy'
            ? { softwarePolicyId: decision.policyId }
            : {}),
          ...(decision.kind !== 'pending' && 'rule' in decision && decision.rule
            ? { pamRuleId: decision.rule.ruleId }
            : {}),
        });

        // The 201 is built after this org-scoped transaction closes, so the
        // support-name lookup below never holds a second pooled connection.
        return {
          kind: 'created' as const,
          orgId: device.orgId,
          // auto_approved / denied rows skip the mobile bridge: no human
          // decision is needed.
          mobileFanOut: decision.kind === 'pending'
            ? {
                elevationRequestId: row.id,
                device: { id: device.id, orgId: device.orgId, siteId: device.siteId ?? null, hostname: device.hostname },
                payload,
                reason,
                bridgeVerdict,
                expiresAt: new Date(now.getTime() + PAM_MOBILE_APPROVAL_TTL_MINUTES * 60_000),
              }
            : null,
          body: {
            id: row.id,
            status: row.status,
            ...(row.enforcementStatus ? { enforcementStatus: row.enforcementStatus } : {}),
            // #10190 W07: when the stale-pending expirer may expire it (same
            // basis: requested_at + TTL), for the device's waiting card.
            // requested_at is the agent's observed_at, so a skewed agent
            // clock is clamped to [now, now + TTL] on the server clock.
            ...(row.status === 'pending' ? { pendingExpiresAt: pamPendingExpiresAt(observedAt, now).toISOString() } : {}),
          },
        };
      } catch (err) {
        console.error(
          `[ElevationRequests] Failed to insert for device=${device.id} org=${device.orgId}:`,
          err,
        );
        return c.json({ error: 'Failed to record elevation request' }, 500);
      }
      },
    );
    if (ingest instanceof Response) return ingest;

    // #1254: bridge a manually-pending uac_intercept to the mobile approval
    // surface (fan-out to eligible technicians). After the org transaction
    // commits, because the fan-out writes on its own connection and
    // approval_requests has a foreign key to the elevation row, which that
    // connection cannot see until then (#11225). Best-effort: the agent gets its
    // 201 even if the entire bridge fails.
    if (ingest.mobileFanOut) {
      try {
        const reach = await fanOutMobileApprovals(ingest.mobileFanOut);
        if (reach.asked === 0) {
          recordNoApproverReached(c, {
            orgId: ingest.orgId,
            actorId: agent?.agentId ?? agentId,
            elevationRequestId: ingest.mobileFanOut.elevationRequestId,
            reach,
          });
        }
      } catch (bridgeErr) {
        console.error(
          `[ElevationRequests] mobile bridge failed for request=${ingest.mobileFanOut.elevationRequestId}:`,
          bridgeErr,
        );
      }

      // #11231: every permission holder hears about the request in-app and by
      // email, phone or not. Separate from the mobile bridge above so neither
      // one's failure silences the other; it writes on its own system context,
      // so it can never roll back the approval rows. Not awaited: the 201 never
      // waits on the recipient writes or the emails, and a failure here is
      // logged, never returned to the agent. `emailDelivery` never rejects.
      const { elevationRequestId, device } = ingest.mobileFanOut;
      void notifyPendingElevation({
        elevationRequestId,
        orgId: device.orgId,
        siteId: device.siteId,
        deviceId: device.id,
        deviceHostname: device.hostname,
      }).catch((notifyErr: unknown) => {
        // The SQLSTATE or error name only: a query error carries bound values.
        const { cause, name } = (notifyErr ?? {}) as { cause?: { code?: unknown }; name?: unknown };
        console.error(
          `[ElevationRequests] approver notification failed for request=${elevationRequestId}: ${String(cause?.code ?? name ?? 'unknown')}`,
        );
        captureException(notifyErr instanceof Error ? notifyErr : new Error(String(notifyErr)));
      });
    }

    // #8928: the MSP's name, for the end-user notices. Best-effort: a failed
    // lookup never fails the submit; the agent then says "IT".
    const supportName = await resolvePamSupportName(ingest.orgId);
    return c.json({ ...ingest.body, ...(supportName ? { supportName } : {}) }, 201);
  },
);
