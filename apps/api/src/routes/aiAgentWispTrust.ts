/**
 * Wisp autonomy ladder W02 (#12956, R9; plan D8, D10; wave map C10) —
 * `/ai/agents/wisp-trust`: Wisp's trust report, its suspended operations, and
 * a person's acknowledgement of the failures that suspend one.
 *
 *  - `GET /?orgId&window=7|30|90&grantId` → `{ data: WispTrustReportResponse }`,
 *    read for the signed-in person (the pilot promotion's `requestRefusal` is
 *    theirs). W03b: the optional `grantId` selects the grant the pilot's acting
 *    line describes; it must be a grant of the org's partner that reaches the
 *    org, else 404 `grant_not_found`
 *  - `GET /canary?orgId&opKey&grantId&from&to` (W03b, B30) →
 *    `{ data: WispCanaryReportResponse }`: `from < to`, at most
 *    `WISP_CANARY_MAX_DAYS` days (else 400), the grant as above (else 404)
 *  - `GET /suspensions?orgId&cursor=<adverseAt>|<intentId>` →
 *    `{ data: WispSuspensionPageDto | { withheld: 'site_restricted' } }`
 *  - `POST /acknowledge` (`WispAcknowledgeRequest`) →
 *    `{ data: WispAcknowledgeResponse }`
 *
 * Mounted BEFORE `/ai/agents` in index.ts (as `/ai/agents/schedules` is):
 * `aiAgentsRoutes` owns `/:id`, which would otherwise take `wisp-trust` as an
 * agent id. Mounted on its own, so it installs `authMiddleware` itself.
 *
 * **Site rule.** Every GET answers a site-restricted caller
 * (`auth.allowedSiteIds !== undefined`) `{ withheld: 'site_restricted' }`
 * before anything is read — the same rule as the Impact page's measured band
 * (services/aiAgents/impactMeasured.ts): the report aggregates the whole org
 * and the suspensions name its devices.
 *
 * **Acknowledgement gates** (D8), in order: an interactive user session (a
 * personal API key or MCP token is refused), `ai_agents:write`, org access,
 * `assertAgentWriteAllowed` (automation principals and site- or
 * device-restricted callers cannot touch an org-wide suspension), at most
 * `WISP_ACKNOWLEDGE_MAX_ATTEMPTS` attempts, then a step-up grant for
 * `wisp_acknowledge_failures` bound by `wispAcknowledgeResourceDigest` to the
 * exact `{ orgId, opKey, attempts, reason }` in the body. `requireMfa()` is
 * NOT the gate: it follows the tenant's MFA setting, so on its own it does not
 * prove a second factor for this action. The grant does.
 *
 * Unlike `checkStepUp` (routes/preAssignmentShared.ts), there is no bypass when
 * two-factor authentication is off server-wide: without a grant nobody can
 * acknowledge, and the request gets the same 403. That fails closed on
 * purpose — in W02 a suspension gates nothing operational (W03 consumes it),
 * so an operation staying suspended costs nothing, while an acknowledgement
 * without a proven factor would clear the one record that a fix failed.
 *
 * Then ONE transaction (`withDbTransaction`, the catch outside it): the
 * acknowledgement on the request's own context (the lifecycle trigger accepts
 * it only from the signed-in person, never system scope), the grant consumed,
 * and the audit row. A refusal writes nothing and leaves the grant unspent; a
 * failed audit insert rolls the acknowledgement back.
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  AI_AGENT_IMPACT_WINDOWS,
  WISP_ACKNOWLEDGE_KINDS,
  WISP_ACKNOWLEDGE_MAX_ATTEMPTS,
  WISP_CANARY_MAX_DAYS,
  type AiAgentImpactWindow,
  type WispAcknowledgeResponse,
  type WispCanaryReportResponse,
  type WispSuspensionPageDto,
  type WispTrustReportResponse,
} from '@breeze/shared';
import { db, withDbTransaction } from '../db';
import { auditLogs } from '../db/schema';
import { zValidator } from '../lib/validation';
import {
  authMiddleware,
  requireInteractiveSession,
  requirePermission,
  requireScope,
  type AuthContext,
} from '../middleware/auth';
import { AgentAccessDeniedError, AgentSiteCeilingDeniedError, assertAgentWriteAllowed } from '../services/aiAgents/access';
import { buildAuditLogParams } from '../services/auditEvents';
import { markRequestAuditWritten } from '../services/auditRequestTracking';
import { getUserEpochs } from '../services/authEpochs';
import {
  consumeStepUpGrant,
  validateStepUpGrant,
  wispAcknowledgeResourceDigest,
  type StepUpGrantBinding,
} from '../services/mfaStepUpGrant';
import { PERMISSIONS } from '../services/permissions';
import { captureException } from '../services/sentry';
import {
  acknowledgeWispAttempts,
  normalizeWispAckReason,
  readWispOperationBlocked,
  WISP_ADVERSE_AT_PATTERN,
} from '../services/wisp/operationSuspension';
import { loadWispCanaryReport } from '../services/wisp/canaryReport';
import { WispReportGrantNotFoundError } from '../services/wisp/trustActing';
import { loadWispSuspensionPage, loadWispTrustReport, parseWispSuspensionCursor } from '../services/wisp/trustReport';
import { STEP_UP_REQUIRED_BODY } from './preAssignmentShared';

export const aiAgentWispTrustRoutes = new Hono();
aiAgentWispTrustRoutes.use('*', authMiddleware);

const requireAiRead = requirePermission(PERMISSIONS.AI_AGENTS_READ.resource, PERMISSIONS.AI_AGENTS_READ.action);
const requireAiWrite = requirePermission(PERMISSIONS.AI_AGENTS_WRITE.resource, PERMISSIONS.AI_AGENTS_WRITE.action);
const scopes = requireScope('organization', 'partner', 'system');

const WITHHELD = { withheld: 'site_restricted' } as const;

const [WINDOW_7, WINDOW_30, WINDOW_90] = AI_AGENT_IMPACT_WINDOWS;
const windowSchema: z.ZodType<AiAgentImpactWindow> = z.preprocess(
  (value) => (value === undefined ? WINDOW_30 : Number(value)),
  z.union([z.literal(WINDOW_7), z.literal(WINDOW_30), z.literal(WINDOW_90)]),
);

const reportQuerySchema = z.object({
  orgId: z.string().uuid().optional(),
  window: windowSchema,
  grantId: z.string().uuid().optional(),
});

const canaryQuerySchema = z.object({
  orgId: z.string().uuid().optional(),
  opKey: z.string().min(1).max(200),
  grantId: z.string().uuid(),
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
});

const CANARY_MAX_MS = WISP_CANARY_MAX_DAYS * 24 * 60 * 60 * 1000;

/** More than three fractional-second digits, of which one past the third is not zero: finer than a millisecond. */
const SUB_MILLISECOND = /\.\d{3}\d*[1-9]/;

/**
 * A canary window bound read at ONE precision (milliseconds): the same
 * instant is validated, filtered on and echoed. A bound finer than a
 * millisecond is refused (null), never rounded one way for the check and
 * another for the filter. Trailing zero digits are the same instant and pass.
 */
function canaryInstant(text: string): { ms: number; iso: string } | null {
  if (SUB_MILLISECOND.test(text)) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  return { ms, iso: new Date(ms).toISOString() };
}

const GRANT_NOT_FOUND = { error: 'Grant not found', code: 'grant_not_found' } as const;

const suspensionsQuerySchema = z.object({
  orgId: z.string().uuid().optional(),
  cursor: z.string().max(200).optional(),
});

/**
 * The attempts list is not capped at 50 here: more than
 * WISP_ACKNOWLEDGE_MAX_ATTEMPTS is answered `too_many` by the handler, so the
 * client can tell it apart from a malformed body. The upper bound only keeps
 * a hostile body small.
 */
const acknowledgeBodySchema = z.object({
  orgId: z.string().uuid(),
  opKey: z.string().min(1).max(200),
  attempts: z.array(z.object({
    intentId: z.string().uuid(),
    // W03b (B22): `unconfirmed` too, an attempt Wisp could not confirm.
    kind: z.enum(WISP_ACKNOWLEDGE_KINDS),
    // The wire text the GET returned, byte for byte (UTC, microseconds).
    adverseAt: z.string().regex(WISP_ADVERSE_AT_PATTERN),
  }).strict()).min(1).max(1000),
  // Trimmed 1..500 (code points) by the service; refused here when it would not fit.
  reason: z.string().max(4000).refine((reason) => normalizeWispAckReason(reason) !== null, {
    message: 'The reason is 1 to 500 characters',
  }),
  // Optional so a missing grant answers the same 403 as a stale one.
  stepUpGrantId: z.string().uuid().optional(),
}).strict();

/**
 * The org a request reads: the named one (lower-cased, the form ids are stored
 * and answered in), else an organization caller's own.
 */
function resolveOrgId(c: Context, auth: AuthContext, requested: string | undefined): { orgId: string } | { response: Response } {
  const orgId = requested?.toLowerCase() ?? (auth.scope === 'organization' ? auth.orgId ?? undefined : undefined);
  if (!orgId) return { response: c.json({ error: 'orgId is required', code: 'org_id_required' }, 400) };
  if (!auth.canAccessOrg(orgId)) return { response: c.json({ error: 'Access to this organization denied' }, 403) };
  return { orgId };
}

function isSiteRestricted(auth: AuthContext): boolean {
  return auth.allowedSiteIds !== undefined;
}

aiAgentWispTrustRoutes.get(
  '/',
  scopes,
  requireAiRead,
  zValidator('query', reportQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const org = resolveOrgId(c, auth, query.orgId);
    if ('response' in org) return org.response;
    // The site rule, before anything is read.
    if (isSiteRestricted(auth)) return c.json({ data: WITHHELD satisfies WispTrustReportResponse });
    // W03b: a selected grant must be one of the org's partner that reaches the
    // org; checked inside the report's own snapshot (this route is
    // self-managed: it holds no request transaction while the report reads).
    const grantId = query.grantId?.toLowerCase();
    // Whether a promotion can be requested is said for this person (wave map C10).
    let data: WispTrustReportResponse;
    try {
      data = await loadWispTrustReport(org.orgId, query.window, undefined, {
        reader: { userId: auth.user.id },
        ...(grantId !== undefined ? { grantId } : {}),
      });
    } catch (err) {
      if (err instanceof WispReportGrantNotFoundError) return c.json(GRANT_NOT_FOUND, 404);
      throw err;
    }
    return c.json({ data });
  },
);

aiAgentWispTrustRoutes.get(
  '/suspensions',
  scopes,
  requireAiRead,
  zValidator('query', suspensionsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const org = resolveOrgId(c, auth, query.orgId);
    if ('response' in org) return org.response;
    // The site rule, before any device name is read.
    if (isSiteRestricted(auth)) return c.json({ data: WITHHELD });
    let cursor = null;
    if (query.cursor !== undefined) {
      cursor = parseWispSuspensionCursor(query.cursor);
      if (!cursor) return c.json({ error: 'Malformed cursor', code: 'invalid_cursor' }, 400);
    }
    const data: WispSuspensionPageDto = await loadWispSuspensionPage(org.orgId, cursor);
    return c.json({ data });
  },
);

aiAgentWispTrustRoutes.get(
  '/canary',
  scopes,
  requireAiRead,
  zValidator('query', canaryQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const org = resolveOrgId(c, auth, query.orgId);
    if ('response' in org) return org.response;
    // The site rule, before anything is read: the report aggregates the whole org.
    if (isSiteRestricted(auth)) return c.json({ data: WITHHELD satisfies WispCanaryReportResponse });
    const from = canaryInstant(query.from);
    const to = canaryInstant(query.to);
    if (!from || !to) {
      return c.json({ error: 'The window\'s start and end are given to the millisecond at most', code: 'invalid_window' }, 400);
    }
    if (!(from.ms < to.ms)) return c.json({ error: 'The window must start before it ends', code: 'invalid_window' }, 400);
    if (to.ms - from.ms > CANARY_MAX_MS) {
      return c.json({ error: `The window is at most ${WISP_CANARY_MAX_DAYS} days`, code: 'window_too_long' }, 400);
    }
    const grantId = query.grantId.toLowerCase();
    let data: WispCanaryReportResponse;
    try {
      // The grant is checked inside the report's snapshot (this route is self-managed).
      data = await loadWispCanaryReport({ orgId: org.orgId, opKey: query.opKey, grantId, from: from.iso, to: to.iso });
    } catch (err) {
      if (err instanceof WispReportGrantNotFoundError) return c.json(GRANT_NOT_FOUND, 404);
      throw err;
    }
    return c.json({ data });
  },
);

/** Thrown inside the transaction when the grant cannot be spent: rolls the acknowledgement back. */
class StepUpGrantRefused extends Error {
  constructor() {
    super('wisp_acknowledge_failures step-up grant could not be consumed');
    this.name = 'StepUpGrantRefused';
  }
}

aiAgentWispTrustRoutes.post(
  '/acknowledge',
  scopes,
  requireInteractiveSession(),
  requireAiWrite,
  zValidator('json', acknowledgeBodySchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    // #12956 W02 review: an acknowledgement is written only by the signed-in
    // person outside system scope (acknowledgeWispAttempts and the lifecycle
    // trigger both refuse system scope), so a system-scope session could only
    // ever reach a 500. Refused here, before the step-up check, so nobody is
    // sent to prove a factor for a write that cannot happen.
    if (auth.scope === 'system') {
      return c.json({
        error: 'An acknowledgement is made by a person in an organization or partner session, not a system session.',
        code: 'system_scope_cannot_acknowledge',
      }, 403);
    }

    if (!auth.canAccessOrg(body.orgId)) return c.json({ error: 'Access to this organization denied' }, 403);
    try {
      assertAgentWriteAllowed(auth, { orgId: body.orgId, partnerId: null });
    } catch (err) {
      if (err instanceof AgentSiteCeilingDeniedError || err instanceof AgentAccessDeniedError) {
        return c.json({ error: err.message }, 403);
      }
      throw err;
    }

    // Before the grant: a grant can never be minted for more than this, so a
    // step-up answer here would send the person to prove a factor for nothing.
    if (body.attempts.length > WISP_ACKNOWLEDGE_MAX_ATTEMPTS) {
      return c.json({ error: `At most ${WISP_ACKNOWLEDGE_MAX_ATTEMPTS} attempts per acknowledgement`, code: 'too_many' }, 400);
    }

    // The step-up grant, ALWAYS (see the header: no 2FA-off bypass). Missing,
    // stale and mismatched grants are one response on purpose.
    if (!body.stepUpGrantId) return c.json(STEP_UP_REQUIRED_BODY, 403);
    const epochs = await getUserEpochs(auth.user.id);
    const sid = auth.token?.sid;
    if (!epochs || !sid) return c.json({ error: 'Service temporarily unavailable' }, 503);
    const grantId = body.stepUpGrantId;
    const binding: StepUpGrantBinding = {
      userId: auth.user.id,
      operation: 'wisp_acknowledge_failures',
      authEpoch: epochs.authEpoch,
      mfaEpoch: epochs.mfaEpoch,
      sid,
      resourceDigest: wispAcknowledgeResourceDigest({
        orgId: body.orgId,
        opKey: body.opKey,
        attempts: body.attempts,
        reason: body.reason,
      }),
    };
    if (!(await validateStepUpGrant(grantId, binding))) return c.json(STEP_UP_REQUIRED_BODY, 403);

    type Outcome = { refused: 'not_as_shown' | 'wrong_operation' | 'too_many' } | { done: WispAcknowledgeResponse };
    let outcome: Outcome;
    try {
      outcome = await withDbTransaction(async (): Promise<Outcome> => {
        const acknowledged = await acknowledgeWispAttempts({
          orgId: body.orgId,
          opKey: body.opKey,
          attempts: body.attempts,
          userId: auth.user.id,
          reason: body.reason,
        }, db);
        // A refusal wrote nothing; the grant stays unspent.
        if ('refused' in acknowledged) return { refused: acknowledged.refused };
        // Whether the operation is STILL held, by the full blocking rule (an
        // unacknowledged adverse attempt, or an unacknowledged attempt Wisp
        // could not confirm), read in this transaction under the operation
        // lock the acknowledgement took (held to commit), so no terminal
        // transition of the operation lands between the write and this read.
        const block = await readWispOperationBlocked(body.orgId.toLowerCase(), body.opKey, db);
        const result: WispAcknowledgeResponse = { ...acknowledged, stillSuspended: block.blocked };
        if (!(await consumeStepUpGrant(grantId, binding))) throw new StepUpGrantRefused();
        const { actorType = 'user', partnerId: _partnerId, trigger: _trigger, ...row } = buildAuditLogParams(c, {
          orgId: body.orgId,
          action: 'wisp.failures.acknowledged',
          resourceType: 'action_intent',
          resourceName: body.opKey,
          actorType: 'user',
          actorId: auth.user.id,
          actorEmail: auth.user.email,
          result: 'success',
          details: {
            opKey: body.opKey,
            reason: normalizeWispAckReason(body.reason),
            shown: body.attempts.map(({ intentId, kind, adverseAt }) => ({ intentId: intentId.toLowerCase(), kind, adverseAt })),
            acknowledged: result.acknowledged,
            alreadyAcknowledged: result.alreadyAcknowledged,
            stillSuspended: result.stillSuspended,
          },
        });
        await db.insert(auditLogs).values({ actorType, ...row, orgId: body.orgId, partnerId: null });
        return { done: result };
      });
    } catch (err) {
      if (err instanceof StepUpGrantRefused) return c.json(STEP_UP_REQUIRED_BODY, 403);
      console.error('[aiAgentWispTrust] acknowledgement failed', err);
      captureException(err, c);
      return c.json({ error: 'Failed to acknowledge the attempts' }, 500);
    }

    if ('refused' in outcome) {
      switch (outcome.refused) {
        case 'not_as_shown':
          return c.json({
            error: 'An attempt changed since the list was shown. Reload and review it again.',
            code: 'not_as_shown',
          }, 409);
        case 'too_many':
          return c.json({ error: `At most ${WISP_ACKNOWLEDGE_MAX_ATTEMPTS} attempts per acknowledgement`, code: 'too_many' }, 400);
        case 'wrong_operation':
          // 400, not 409: an attempt's org and operation never change, so this
          // is a request naming attempts of another operation, not a race.
          return c.json({ error: 'An attempt does not belong to this operation', code: 'wrong_operation' }, 400);
      }
    }
    markRequestAuditWritten();
    const data: WispAcknowledgeResponse = outcome.done;
    return c.json({ data });
  },
);
