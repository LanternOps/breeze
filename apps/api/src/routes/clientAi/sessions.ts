/**
 * AI for Office — /client-ai/sessions/* (spec §4, §5, §8).
 *
 * All routes run behind Plan 1's clientAiAuthMiddleware (bearer session →
 * org-scoped DB context) + requireClientAiEnabledMiddleware (per-request
 * enabled/selected-user policy gate, policy on c.get('clientAiPolicy')).
 *
 * Access rule on every session route: the ai_sessions row must match BOTH
 * auth.clientUserId and auth.orgId (and type='excel_client') — enforced by
 * loadClientSession's WHERE in addition to RLS.
 *
 * Audit actor convention (Plan 1's exchange route): actorType 'user',
 * actorId = portal_users.id, details.principalType 'portal_user'.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { and, asc, count, desc, eq, inArray } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { aiMessages, aiSessions } from '../../db/schema';
import {
  clientAiAuthMiddleware,
  clientAiDbAccessContext,
  requireClientAiEnabledMiddleware,
} from '../../middleware/clientAiAuth';
import {
  streamingSessionManager,
  type ActiveSession,
} from '../../services/streamingSessionManager';
import { settleBlockedTurnForNewMessage } from '../../services/aiAgentSdk';
import { writeAuditEvent } from '../../services/auditEvents';
import { captureException } from '../../services/sentry';
import { persistAutoSessionTitle } from '../../services/aiSessionTitle';
import { checkBillingCredits } from '../../services/aiCostTracker';
import { getEffectiveAiBudget } from '../../services/effectiveSettings';
import {
  isAiBudgetLockTimeout,
  releaseUnusedAiBudgetReservation,
  reserveAiBudget,
  type ReserveAiBudgetResult,
} from '../../services/aiBudgetReservations';
import {
  checkClientBudget,
  getRemainingClientBudgetUsd,
  recordClientUsage,
} from '../../services/clientAiUsage';
import {
  buildClientAuthContext,
  buildClientSystemPrompt,
  checkClientRateLimits,
  checkClientStopRateLimit,
  generateClientSessionTitle,
} from '../../services/clientAiSessions';
import { LlmUnavailableError } from '../../services/llm/llmConfigResolver';
import type { AiBillingSource } from '../../services/aiCostTracker';
import type { ResolvedModel } from '../../services/aiModels/resolveModel';
import { chooseSessionModel, resolveSessionTurn, type SessionModelChoice } from '../../services/aiModels/sessionModel';
import { readOrgPartnerId } from '../../services/aiModels/candidateLoader';
import { toolExposureRefusal } from '../../services/aiModels/sessionToolExposure';
import { LlmNotConfiguredError } from '../../services/llm/llmAvailability';
import { turnBindingFrom } from '../../services/aiModels/turnBinding';
import {
  CLIENT_HOSTS,
  CLIENT_SESSION_TYPES,
  clientHostFromType,
  clientSessionType,
} from '../../services/clientAiHosts';
import { applyDlp, type DlpRedactionEvent } from '../../services/clientAiDlp';
import {
  clientMcpServerName,
  clientMcpToolNamesForWriteMode,
  createClientWorkbookMcpServer,
  isClientHostSupported,
} from '../../services/clientAiTools';
import { failPendingForSession, resolveClientToolResult } from '../../services/clientAiToolBridge';
import type { ClientAiOrgPolicy } from '../../services/clientAiPolicy';
import {
  clientToolResultSchema,
  createClientSessionSchema,
  flagSessionSchema,
  stopSessionSchema,
  sendClientMessageSchema,
  type ClientAiAuthContext,
} from './schemas';
import {
  beginClientTurn,
  isClientTurnStopped,
  readTurnRunning,
  runningClientSession,
  runningTurnId,
  stopClientTurn,
} from './sessionTurn';
import { CLIENT_AI_SSE_PING_INTERVAL_MS, toClientSseEvent } from './sse';
import { stoppedChangeNote } from './stoppedChange';
import { loadToolExecutions, withToolStatus } from './toolStatus';
import { aiProcessPin } from '../../middleware/aiProcessPin';

export const clientAiSessionRoutes = new Hono();

clientAiSessionRoutes.use('*', clientAiAuthMiddleware);
clientAiSessionRoutes.use('*', requireClientAiEnabledMiddleware);
// #13656 W4d: after authentication, the AI session routes run on the AI slot's process only (services/apiSlots.ts item 8).
clientAiSessionRoutes.use('*', aiProcessPin());

type ClientSessionRow = typeof aiSessions.$inferSelect;

/**
 * Thrown by ensureActiveClientSession when a stored session's host has no tool
 * registry / system prompt yet (e.g. a future `word_client` row in Phase 1).
 * The message/events handlers catch it and map it to 400 unsupported_host so we
 * never spin up a zero-tool MCP session. The create route already 400s such a
 * host up front; this is the symmetric use-path guard.
 */
class ClientHostUnsupportedError extends Error {
  constructor(public readonly sessionType: string) {
    super(`Unsupported client session host for type: ${sessionType}`);
    this.name = 'ClientHostUnsupportedError';
  }
}

/** The per-route access check: id + type + client principal + org, all in the WHERE. */
async function loadClientSession(
  sessionId: string,
  auth: ClientAiAuthContext,
): Promise<ClientSessionRow | null> {
  const [row] = await db
    .select()
    .from(aiSessions)
    .where(
      and(
        eq(aiSessions.id, sessionId),
        // Any of the user's client sessions (excel/word/…); tenancy is already
        // pinned by clientUserId + orgId (and forced RLS). The host is read back
        // from the row's `type` by ensureActiveClientSession.
        inArray(aiSessions.type, CLIENT_SESSION_TYPES),
        eq(aiSessions.clientUserId, auth.clientUserId),
        eq(aiSessions.orgId, auth.orgId),
      ),
    )
    .limit(1);
  return row ?? null;
}

function auditClient(
  c: Context,
  auth: ClientAiAuthContext,
  event: {
    action: string;
    resourceId?: string | null;
    result?: 'success' | 'denied' | 'failure';
    details?: Record<string, unknown>;
  },
): void {
  writeAuditEvent(c, {
    orgId: auth.orgId,
    action: event.action,
    resourceType: 'ai_session',
    resourceId: event.resourceId ?? null,
    actorType: 'user',
    actorId: auth.clientUserId,
    actorEmail: auth.email,
    result: event.result ?? 'success',
    details: { principalType: 'portal_user', ...(event.details ?? {}) },
  });
}

/**
 * Shared post-resolution preflight: org budget → partner credits. `funding`
 * is the resolved offering's (W03: decided before admission).
 */
async function runClientPreflight(
  c: Context,
  auth: ClientAiAuthContext,
  policy: ClientAiOrgPolicy,
  funding: AiBillingSource,
): Promise<Response | null> {
  const budgetError = await checkClientBudget(policy);
  if (budgetError) return c.json({ error: budgetError }, 402);

  const creditError = await checkBillingCredits(auth.orgId, funding);
  if (creditError) return c.json({ error: creditError }, 402);

  return null;
}

/**
 * Get-or-create the in-memory SDK session for a client DB session: synthetic
 * org-pinned auth, the workbook-only MCP server (scriptAi.ts:211-215 factory
 * pattern), write-mode-filtered SDK toolset, remaining-budget hard stop, no
 * technician approval-mode prompt injection — then refresh the per-message
 * client fields the tool handlers read.
 */
async function ensureActiveClientSession(
  c: Context,
  sessionRow: ClientSessionRow,
  auth: ClientAiAuthContext,
  policy: ClientAiOrgPolicy,
  /** The turn's resolved model; absent on the /events reattach path, which resolves its own. */
  turnModel?: ResolvedModel,
  /**
   * #5557: this turn's atomic budget hold. Absent on the /events reattach
   * path, which only materialises the session and dispatches nothing.
   */
  turnBudget?: { reservationId: string; maxBudgetUsd?: number },
): Promise<ActiveSession> {
  // With a reservation the ceiling comes from what was actually HELD, which is
  // already the tighter of the org cap and the client sub-cap. Falling back to
  // the advisory read-then-spend remainder is reserved for the no-dispatch
  // reattach path. NOTE: the SDK ceiling is immutable on a reused query, so it
  // binds the turn that created the session; the durable fence is the
  // reservation, not this number.
  const maxBudgetUsd = turnBudget
    ? turnBudget.maxBudgetUsd
    : await getRemainingClientBudgetUsd(policy);
  const resolved = turnModel ?? await (async () => {
    // Portal-user initiated: no Breeze users.id, so no permission gate.
    const turn = await resolveSessionTurn({ sessionId: sessionRow.id, surface: 'office_chat', userId: null });
    if (!turn.ok) throw new LlmUnavailableError(turn.message);
    return turn;
  })();

  // The session's host is encoded in its stored `type` (e.g. 'excel_client').
  const host = clientHostFromType(sessionRow.type);
  if (!host || !isClientHostSupported(host)) {
    // A stored session whose host has no tools (e.g. a future word_client row
    // in Phase 1) must not spin up an empty-tools session. The caller maps this
    // to a 400; never hand the model a zero-tool registry.
    throw new ClientHostUnsupportedError(sessionRow.type);
  }

  const active = await streamingSessionManager.getOrCreate(
    sessionRow.id,
    {
      orgId: sessionRow.orgId,
      sdkSessionId: sessionRow.sdkSessionId,
      maxTurns: sessionRow.maxTurns,
      turnCount: sessionRow.turnCount,
      systemPrompt: sessionRow.systemPrompt,
    },
    buildClientAuthContext({
      clientUserId: auth.clientUserId,
      orgId: auth.orgId,
      email: auth.email,
      name: auth.name,
    }),
    c,
    sessionRow.systemPrompt ?? buildClientSystemPrompt(host, policy.writeMode),
    maxBudgetUsd,
    resolved,
    clientMcpToolNamesForWriteMode(host, policy.writeMode),
    (_getAuth, _onPreToolUse, _onPostToolUse, getSession) => ({
      // The technician pre/post callbacks are deliberately unused: they reject
      // tools absent from TOOL_TIERS (aiAgentSdk.ts:222-225) and encode
      // technician persistence. Client handlers own their pipeline.
      server: createClientWorkbookMcpServer(host, getSession),
      name: clientMcpServerName(host),
    }),
    // The reservation is NOT handed to getOrCreate: it is attached atomically
    // with the turn-slot claim in tryTransitionToProcessing (see #5557 there).
    // Office is the one surface that KEEPS its live query across turns: the
    // manager reuses it only while the resolved live-query key is unchanged
    // (an idle session on a bumped config_version is recreated; a processing
    // one is left for the 409 path). Portal users are not Breeze users.
    { injectApprovalModeInstructions: false, ledgerUserId: null },
  );

  // Refresh per-message client state read by the tool handlers and the result hook.
  active.clientWriteMode = policy.writeMode;
  active.clientWriteApproval = policy.writeApproval;
  active.clientDlpConfig = policy.dlpConfig;
  const { orgId, clientUserId } = auth;
  active.recordExtraUsage = (usage) =>
    withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () =>
        recordClientUsage(orgId, clientUserId, {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costCents: usage.costCents,
          messageCount: 1,
        }),
    );

  return active;
}

// ============================================
// POST / — create a session (spec §4 pre-flight at create)
// ============================================

clientAiSessionRoutes.post('/', async (c) => {
  const auth = c.get('clientAiAuth');
  const policy = c.get('clientAiPolicy');

  // Body is optional (older clients / no-body POSTs are valid: workbookName is
  // the only field and it's optional). Parse leniently, then validate shape.
  let rawBody: unknown = {};
  try {
    const text = await c.req.text();
    if (text.trim().length > 0) rawBody = JSON.parse(text);
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const parsed = createClientSessionSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request', details: parsed.error.flatten() }, 400);
  }
  const { workbookName, host } = parsed.data;

  const rateError = await checkClientRateLimits(auth.clientUserId, auth.orgId, policy);
  if (rateError) return c.json({ error: rateError }, 429);

  // A host the server can't actually serve (no tool registry / system prompt
  // yet — e.g. word/powerpoint/outlook in Phase 1) is rejected up front so we
  // never persist a session that ensureActiveClientSession would refuse to run.
  if (!isClientHostSupported(host)) {
    return c.json({ error: 'unsupported_host', host }, 400);
  }

  // W03 (#7601): the session is created on the registry's `office_chat`
  // offering for the org's partner. Portal users are not Breeze users, so no
  // permission gate applies. `policy.allowedModels` is no longer read here:
  // W02 backfilled it into the office_chat assignment, and W04 replaces its
  // editor (an edit before then has no routing effect).
  const partnerId = await readOrgPartnerId(auth.orgId);
  if (!partnerId) return c.json({ error: 'ai_unavailable' }, 503);
  let choice: SessionModelChoice;
  try {
    choice = await chooseSessionModel({ partnerId, orgId: auth.orgId, userId: null, surface: 'office_chat' });
  } catch (err) {
    if (err instanceof LlmUnavailableError || err instanceof LlmNotConfiguredError) {
      return c.json({ error: 'ai_unavailable' }, 503);
    }
    throw err;
  }
  const rejection = await runClientPreflight(c, auth, policy, choice.billingSource);
  if (rejection) return rejection;
  const model = choice.model;
  const systemPrompt = buildClientSystemPrompt(host, policy.writeMode);

  // #6473 — mirrors createSession in services/aiAgent.ts: without this, every
  // client (Office add-in) session also fell back to the `ai_sessions` schema
  // column default (50) instead of the configured org/partner
  // maxTurnsPerSession. withSystemDbAccessContext matches every other
  // getEffectiveAiBudget caller (aiCostTracker.ts) — required for the
  // partner-axis `partners` read.
  const budget = await withSystemDbAccessContext(() => getEffectiveAiBudget(auth.orgId));

  const [session] = await db
    .insert(aiSessions)
    .values({
      orgId: auth.orgId,
      userId: null,
      clientUserId: auth.clientUserId,
      type: clientSessionType(host),
      model,
      offeringId: choice.offeringId,
      offeringPartnerId: choice.offeringPartnerId,
      options: choice.options,
      billingSource: choice.billingSource,
      maxTurns: budget.maxTurnsPerSession,
      systemPrompt,
      workbookName: workbookName ?? null,
    })
    .returning({ id: aiSessions.id });

  if (!session) {
    return c.json({ error: 'Failed to create session' }, 500);
  }

  await recordClientUsage(auth.orgId, auth.clientUserId, { sessionCount: 1 });

  auditClient(c, auth, {
    action: 'ai.client_session.create',
    resourceId: session.id,
    details: {
      host,
      model,
      writeMode: policy.writeMode,
      writeApproval: policy.writeApproval,
      workbookName: workbookName ?? null,
    },
  });

  // Expose the effective write governance so the pane can render the Auto/Ask
  // toggle. writeMode='readonly' is the SERVER-enforced gate (write tools are
  // stripped/rejected server-side). writeApproval is a CLIENT-enforced policy
  // hint: the server returns it but does not enforce 'ask' — the pane is
  // responsible for honouring it (showing the preview/approval card).
  return c.json(
    {
      sessionId: session.id,
      writeMode: policy.writeMode,
      writeApproval: policy.writeApproval,
    },
    201,
  );
});

// ============================================
// GET / — THIS user's conversation history (per-user, workbook-tagged).
//
// Strict tenancy: the WHERE pins clientUserId AND orgId AND the host's session
// type (mirrors loadClientSession), so the list can only ever contain the
// authenticated portal user's own sessions for that host — never another
// user's. RLS on ai_sessions is a second, independent guard. messageCount comes
// from a LEFT JOIN + COUNT so empty sessions still appear with 0.
//
// The ?host= query param scopes the list to one host's pane (default 'excel').
// It is validated through z.enum(CLIENT_HOSTS): an out-of-vocab value returns
// 400 (matching the create path) rather than silently returning an empty list.
// ============================================

const MAX_HISTORY_SESSIONS = 100;

const historyQuerySchema = z.object({
  host: z.enum(CLIENT_HOSTS).optional().default('excel'),
});

clientAiSessionRoutes.get('/', async (c) => {
  const auth = c.get('clientAiAuth');

  const parsedQuery = historyQuerySchema.safeParse({
    host: c.req.query('host'),
  });
  if (!parsedQuery.success) {
    return c.json({ error: 'unsupported_host', host: c.req.query('host') }, 400);
  }
  const { host } = parsedQuery.data;

  const rows = await db
    .select({
      id: aiSessions.id,
      title: aiSessions.title,
      workbookName: aiSessions.workbookName,
      status: aiSessions.status,
      createdAt: aiSessions.createdAt,
      lastActivityAt: aiSessions.lastActivityAt,
      updatedAt: aiSessions.updatedAt,
      messageCount: count(aiMessages.id),
    })
    .from(aiSessions)
    .leftJoin(aiMessages, eq(aiMessages.sessionId, aiSessions.id))
    .where(
      and(
        eq(aiSessions.type, clientSessionType(host)),
        eq(aiSessions.clientUserId, auth.clientUserId),
        eq(aiSessions.orgId, auth.orgId),
      ),
    )
    .groupBy(aiSessions.id)
    .orderBy(desc(aiSessions.lastActivityAt))
    .limit(MAX_HISTORY_SESSIONS);

  return c.json({ sessions: rows });
});

// ============================================
// GET /:id — session + (already-redacted) message history
// ============================================

clientAiSessionRoutes.get('/:id', async (c) => {
  const auth = c.get('clientAiAuth');
  const policy = c.get('clientAiPolicy');
  const sessionId = c.req.param('id')!;

  const session = await loadClientSession(sessionId, auth);
  if (!session) return c.json({ error: 'Session not found' }, 404);

  // Read before the messages, so that `false` never comes with an answer missing.
  const running = await readTurnRunning(session);
  const turnId = runningTurnId(sessionId);

  // Messages were persisted in redacted form (spec §6) — return them as-is.
  const messages = await db
    .select({
      id: aiMessages.id,
      role: aiMessages.role,
      content: aiMessages.content,
      contentBlocks: aiMessages.contentBlocks,
      toolName: aiMessages.toolName,
      toolInput: aiMessages.toolInput,
      toolOutput: aiMessages.toolOutput,
      toolUseId: aiMessages.toolUseId,
      createdAt: aiMessages.createdAt,
    })
    .from(aiMessages)
    .where(eq(aiMessages.sessionId, sessionId))
    .orderBy(asc(aiMessages.createdAt))
    .limit(500);
  const toolExecutions = await loadToolExecutions(sessionId);

  return c.json({
    session: {
      id: session.id,
      status: session.status,
      title: session.title,
      workbookName: session.workbookName,
      model: session.model,
      turnCount: session.turnCount,
      totalInputTokens: session.totalInputTokens,
      totalOutputTokens: session.totalOutputTokens,
      totalCostCents: session.totalCostCents,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
    },
    // Request and result of one tool call share `toolUseId` and `toolStatus`.
    messages: withToolStatus(messages, toolExecutions),
    // true / false, or null when this process cannot know (sessionTurn.ts).
    running,
    // Which answer runs, for POST /:id/stop.
    ...(running ? { turnId } : {}),
    // The org's CURRENT write-approval policy (not the one in force when the
    // session was created): a pane that resumes this session, or re-reads it
    // after a reconnect, switches Auto-apply off unless this is 'allow_auto'.
    writeApproval: policy.writeApproval,
  });
});

// ============================================
// POST /:id/stop — the person ends the answer that is being made.
//
// The chat stays open for the next message. The turn ends on its own path in
// the session manager, so the text so far is kept and the cost is booked as for
// any other turn; its end arrives on GET /:id/events as `turn_complete`.
// Pressed again, or with nothing running, it is no error.
// ============================================

clientAiSessionRoutes.post('/:id/stop', async (c) => {
  const auth = c.get('clientAiAuth');
  const sessionId = c.req.param('id')!;
  const body = stopSessionSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return c.json({ error: 'Invalid request body' }, 400);
  const { turnId } = body.data;

  // Registered in selfManagedDbContextRoutes, as POST /:id/messages is: this
  // read is the only database work here, in a short context of its own.
  const session = await runOutsideDbContext(() =>
    withDbAccessContext(clientAiDbAccessContext(auth.orgId), () => loadClientSession(sessionId, auth)));
  if (!session) return c.json({ error: 'Session not found' }, 404);

  const notRunning = () => c.json({ stopped: false, reason: 'not_running' });
  const active = runningClientSession(sessionId);
  if (!active) return notRunning();
  // A stop that was held up on its way: the answer it was meant for is over.
  if (turnId !== undefined && active.budgetReservationId !== turnId) return notRunning();

  // Only the first press of a turn counts: a second one is never refused.
  if (!isClientTurnStopped(active)) {
    const pressedFor = active.budgetReservationId;
    const rateError = await checkClientStopRateLimit(auth.clientUserId, c.get('clientAiPolicy'));
    if (rateError && !isClientTurnStopped(active)) return c.json({ error: rateError }, 429);
    // The turn may have ended meanwhile, and the next one is not to be stopped.
    if (runningClientSession(sessionId) !== active || active.budgetReservationId !== pressedFor) return notRunning();
  }

  const { outcome, closedToolRequests } = await stopClientTurn(active);
  // Also for a stop that failed: the change that waited for the person was closed all the same.
  auditClient(c, auth, {
    action: 'ai.client_session.stop',
    resourceId: sessionId,
    result: outcome === 'failed' ? 'failure' : 'success',
    details: { outcome, closedToolRequests },
  });
  if (outcome === 'failed') return c.json({ error: 'stop_failed' }, 500);
  return outcome === 'stopped' ? c.json({ stopped: true }) : notRunning();
});

// ============================================
// POST /:id/close
// ============================================

clientAiSessionRoutes.post('/:id/close', async (c) => {
  const auth = c.get('clientAiAuth');
  const sessionId = c.req.param('id')!;

  const session = await loadClientSession(sessionId, auth);
  if (!session) return c.json({ error: 'Session not found' }, 404);

  // Resolve any parked tool requests first so the SDK loop unblocks, then
  // tear down the in-memory session, then mark the row closed.
  failPendingForSession(sessionId, 'session_closed');
  streamingSessionManager.remove(sessionId);

  await db
    .update(aiSessions)
    .set({ status: 'closed', updatedAt: new Date() })
    .where(eq(aiSessions.id, sessionId));

  auditClient(c, auth, { action: 'ai.client_session.close', resourceId: sessionId });

  return c.json({ success: true });
});

// ============================================
// POST /:id/flag — the END USER flags their own conversation for review.
//
// Mirrors the admin flag (routes/clientAi/adminSessions.ts) but runs on the
// portal-session path: the actor is the portal user, so flagged_by (which FKs
// users.id) is left NULL; the flag_reason carries the end user's note. Admins
// see it via the SessionsTab "Flagged only" filter (already wired).
// ============================================

clientAiSessionRoutes.post('/:id/flag', async (c) => {
  const auth = c.get('clientAiAuth');
  const sessionId = c.req.param('id')!;

  const session = await loadClientSession(sessionId, auth);
  if (!session) return c.json({ error: 'Session not found' }, 404);

  // The body is optional (a flag may carry no reason at all). Parse defensively:
  // a missing/empty body must not 400, then validate the shape so the reason
  // length contract holds (mirrors the admin flag route).
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    raw = undefined;
  }
  const parsed = flagSessionSchema.safeParse(raw);
  if (!parsed.success) return c.json({ error: 'Invalid request body' }, 400);
  const reason = parsed.data?.reason ?? null;

  await db
    .update(aiSessions)
    .set({ flaggedAt: new Date(), flaggedBy: null, flagReason: reason })
    .where(eq(aiSessions.id, sessionId));

  auditClient(c, auth, {
    action: 'ai.client_session.flag',
    resourceId: sessionId,
    details: { reason },
  });

  return c.json({ success: true });
});

// ============================================
// POST /:id/messages — message ingress (spec §4 pre-flight per message;
// DLP chokepoint (a) + workbookContext cells; redact-before-log)
// ============================================

function dlpBlockedResponse(
  c: Context,
  auth: ClientAiAuthContext,
  sessionId: string,
  blockReason: string | undefined,
): Response {
  const reason = blockReason ?? 'dlp_blocked';
  const message = `Your message was blocked by your organization's data protection policy (${reason}).`;
  // Surface on the SSE channel too (pinned contract) when the session is live.
  const active = streamingSessionManager.get(sessionId);
  if (active) {
    active.eventBus.publish({ type: 'error', message });
  }
  auditClient(c, auth, {
    action: 'ai.client_session.message',
    resourceId: sessionId,
    result: 'denied',
    details: { reason },
  });
  return c.json({ error: 'dlp_blocked', reason, message }, 400);
}

clientAiSessionRoutes.post(
  '/:id/messages',
  zValidator('json', sendClientMessageSchema),
  async (c) => {
    const auth = c.get('clientAiAuth');
    const policy = c.get('clientAiPolicy');
    const sessionId = c.req.param('id')!;
    const body = c.req.valid('json');
    // #3127: this route is registered in selfManagedDbContextRoutes, so
    // clientAiAuthMiddleware holds no request transaction across the handler.
    // Each DB phase re-enters the exact client-ai org context in a short
    // transaction of its own; the budget reservation (its own system
    // transaction), the settle wait and the reservation release run between
    // them with no connection checked out.
    const inRequestDb = <T>(fn: () => Promise<T>): Promise<T> =>
      runOutsideDbContext(() => withDbAccessContext(clientAiDbAccessContext(auth.orgId), fn));

    // ── Phase 1: read + validate (one short context) ──────────────────────
    const prepared = await inRequestDb(async (): Promise<
      | { kind: 'response'; response: Response }
      | {
          kind: 'ready';
          session: ClientSessionRow;
          model: ResolvedModel;
          redactions: DlpRedactionEvent[];
          contextCells: unknown[][] | undefined;
          contextText: string | undefined;
          redactedContent: string;
          modelContent: string;
        }
    > => {
      const respond = (response: Response) => ({ kind: 'response' as const, response });

      const session = await loadClientSession(sessionId, auth);
      if (!session) return respond(c.json({ error: 'Session not found' }, 404));
      if (session.status !== 'active') {
        return respond(c.json({ error: 'Session is no longer active' }, 410));
      }

      const rateError = await checkClientRateLimits(auth.clientUserId, auth.orgId, policy);
      if (rateError) return respond(c.json({ error: rateError }, 429));

      // W03 Task 7: the office_chat turn, re-resolved from the session's
      // stored offering; an ineligible one is a recoverable 409 and takes no
      // reservation. Funding is the resolved offering's.
      let model: ResolvedModel;
      try {
        const turn = await resolveSessionTurn({ sessionId, surface: 'office_chat', userId: null });
        if (!turn.ok) {
          return respond(c.json({ error: turn.message, code: turn.reason, recoverable: true }, turn.reason === 'registry_unavailable' ? 503 : 409));
        }
        model = turn;
      } catch (err) {
        captureException(err);
        return respond(c.json({ error: 'AI configuration could not be loaded. Try again.' }, 503));
      }
      const rejection = await runClientPreflight(c, auth, policy, model.funding);
      if (rejection) return respond(rejection);

      // ── DLP chokepoint (a): the user prompt (templates ride inside it in v1) ──
      const textResult = await applyDlp({
        text: body.content,
        dlpConfig: policy.dlpConfig,
        orgId: auth.orgId,
      });
      if (textResult.action === 'block') {
        return respond(dlpBlockedResponse(c, auth, sessionId, textResult.blockReason));
      }

      // ── workbookContext leaves Breeze for the provider too — same chokepoint ──
      // Grid hosts (Excel) ship `cells`; grid-less hosts (Word/PowerPoint/Outlook)
      // ship linear `text`. Both must be DLP-scanned before egress.
      const redactions: DlpRedactionEvent[] = [...textResult.redactions];
      const wb = body.workbookContext;
      let contextCells: unknown[][] | undefined;
      let contextText: string | undefined;
      if (wb && wb.kind !== 'none' && wb.cells) {
        const cellsResult = await applyDlp({
          cells: wb.cells,
          dlpConfig: policy.dlpConfig,
          orgId: auth.orgId,
        });
        if (cellsResult.action === 'block') {
          return respond(dlpBlockedResponse(c, auth, sessionId, cellsResult.blockReason));
        }
        redactions.push(...cellsResult.redactions);
        contextCells = cellsResult.cells;
      } else if (wb && wb.kind !== 'none' && wb.text) {
        const wbTextResult = await applyDlp({
          text: wb.text,
          dlpConfig: policy.dlpConfig,
          orgId: auth.orgId,
        });
        if (wbTextResult.action === 'block') {
          return respond(dlpBlockedResponse(c, auth, sessionId, wbTextResult.blockReason));
        }
        redactions.push(...wbTextResult.redactions);
        contextText = wbTextResult.text ?? wb.text;
      }

      const redactedContent = textResult.text ?? body.content;
      let modelContent = redactedContent;
      if (wb && wb.kind !== 'none') {
        const label =
          wb.kind === 'selection'
            ? `Current selection${wb.address ? ` (${wb.address})` : ''}`
            : `Sheet "${wb.sheetName ?? 'unknown'}"`;
        const contextBody = contextCells
          ? JSON.stringify(contextCells)
          : (contextText ?? '(no cell data provided)');
        modelContent += `\n\n[Workbook context — ${label}]\n${contextBody}`;
      }

      return {
        kind: 'ready',
        session,
        model,
        redactions,
        contextCells,
        contextText,
        redactedContent,
        modelContent,
      };
    });
    if (prepared.kind === 'response') return prepared.response;
    const {
      session,
      model,
      redactions,
      contextCells,
      contextText,
      redactedContent,
      modelContent,
    } = prepared;
    const wb = body.workbookContext;

    // ── #5557: atomic admission, immediately before dispatch ──────────────
    // runClientPreflight above is a READ. Two concurrent add-in turns both pass
    // it and both reach the provider, so a capped org could overspend its
    // client budget by an unbounded multiple. Take the durable hold here —
    // after DLP (a blocked prompt must not burn capacity) and before the
    // session is materialised, so the reservation can be handed to the settle
    // path that already runs for client turns.
    //
    // No stable per-message identity reaches this route, so the idempotency key
    // is random per dispatch: the (org_id, idempotency_key) unique index is a
    // structural guarantee that two dispatches never share a row, NOT a replay
    // guard. Same convention as routes/ai.ts.
    let reservation: ReserveAiBudgetResult;
    try {
      reservation = await reserveAiBudget({
        orgId: auth.orgId,
        idempotencyKey: `client-ai:${sessionId}:${crypto.randomUUID()}`,
        billingSource: model.funding,
        sessionId,
        // Spec §9.2: the turn binding lands in the reservation transaction.
        binding: turnBindingFrom(model),
        namespace: 'client',
        clientBudget: {
          dailyBudgetCents: policy.dailyBudgetCents,
          monthlyBudgetCents: policy.monthlyBudgetCents,
        },
      });
    } catch (err) {
      // Contention on the org row is a retryable 503, not a 500 — same answer
      // every other admission site gives.
      if (isAiBudgetLockTimeout(err)) return c.json({ error: 'ai_budget_lock_timeout' }, 503);
      throw err;
    }
    if (reservation.kind === 'denied') {
      return c.json({ error: reservation.message }, 402);
    }
    const turnBudget = {
      reservationId: reservation.reservationId,
      ...(reservation.kind === 'reserved'
        ? { maxBudgetUsd: reservation.reservedCostCents / 100 }
        : {}),
    };
    // Proven pre-dispatch failure: nothing was sent to the provider, so the
    // hold is released rather than left to expire holding the org's cap.
    // Always called with no DB context held, so its own system transaction
    // never runs beside a held request connection (#3127).
    const releaseTurnBudget = () =>
      releaseUnusedAiBudgetReservation({
        orgId: auth.orgId,
        reservationId: turnBudget.reservationId,
      }).catch((err) => {
        // A failed release leaves the hold `active`, holding the org's cap
        // until the sweep — a tenant locked out of its own budget. Every
        // equivalent path in routes/ai.ts reports this, so this one does too:
        // console alone makes it invisible outside a stdout grep.
        captureException(err);
        console.error('[client-ai] Failed to release unused budget reservation:', err);
      });

    // ── Phase 2: materialise the session (short context) ──────────────────
    const materialised = await inRequestDb(async (): Promise<
      { kind: 'ok'; activeSession: ActiveSession } | { kind: 'failed'; error: unknown }
    > => {
      try {
        return {
          kind: 'ok',
          activeSession: await ensureActiveClientSession(c, session, auth, policy, model, turnBudget),
        };
      } catch (err) {
        return { kind: 'failed', error: err };
      }
    });
    if (materialised.kind === 'failed') {
      const err = materialised.error;
      await releaseTurnBudget();
      if (err instanceof ClientHostUnsupportedError) {
        return c.json({ error: 'unsupported_host' }, 400);
      }
      if (err instanceof LlmUnavailableError) {
        return c.json({ error: 'ai_unavailable' }, 503);
      }
      // #11396: same tool-exposure refusal mapping as the other getOrCreate callers.
      const refusal = toolExposureRefusal(err);
      if (refusal) return c.json(refusal, 409);
      throw err;
    }
    const { activeSession } = materialised;

    // Concurrent message guard — atomic check-and-set (ai.ts convention). If
    // the turn is blocked only on pending approval waits, settle them so the
    // assistant can conclude and answer this message (#3089 — shared helper).
    // #3127: the settle wait runs between the two contexts, with none held.
    const turn = { turnBinding: turnBindingFrom(model) };
    if (!streamingSessionManager.tryTransitionToProcessing(activeSession, turnBudget.reservationId, turn)) {
      const settle = await settleBlockedTurnForNewMessage(activeSession);
      if (settle !== 'concluded'
        || !streamingSessionManager.tryTransitionToProcessing(activeSession, turnBudget.reservationId, turn)) {
        // A turn is already in flight and owns the session's reservation slot;
        // ours was never attached, so release it.
        await releaseTurnBudget();
        return c.json({
          error: settle === 'not_blocked_on_approvals'
            ? 'A message is already being processed for this session'
            : 'The assistant is wrapping up the previous turn — please try again in a moment',
        }, 409);
      }
    }

    // This message owns the turn now: a stop of the previous one is over.
    beginClientTurn(activeSession);

    // Persist the REDACTED form only: result.text + result.redactions
    // (spec §6; Plan 3 Task 6 contract — the raw input is never stored).
    const contentBlocks: Record<string, unknown>[] = [];
    if (redactions.length > 0) {
      contentBlocks.push({ type: 'dlp_redactions', redactions });
    }
    if (wb && wb.kind !== 'none') {
      contentBlocks.push({
        type: 'workbook_context',
        kind: wb.kind,
        address: wb.address ?? null,
        sheetName: wb.sheetName ?? null,
        cells: contextCells ?? null,
        // Redacted linear-text form (grid-less hosts) — raw value never stored.
        text: contextText ?? null,
      });
    }

    // ── Phase 3: persist + dispatch (short context) ───────────────────────
    const saved = await inRequestDb(async (): Promise<'dispatched' | 'stopped' | 'failed'> => {
      let stoppedChange: string | null;
      try {
        stoppedChange = await stoppedChangeNote(sessionId);
        await db.insert(aiMessages).values({
          sessionId,
          role: 'user',
          content: redactedContent,
          contentBlocks: contentBlocks.length > 0 ? contentBlocks : null,
        });
      } catch (err) {
        console.error('[client-ai] Failed to save user message:', err);
        activeSession.state = 'idle';
        activeSession.budgetReservationId = undefined;
        return 'failed';
      }

      if (!session.title) {
        const title = generateClientSessionTitle(redactedContent);
        try {
          await persistAutoSessionTitle(sessionId, title);
        } catch (err) {
          captureException(err, c);
          console.error('[client-ai] Failed to auto-set session title:', err);
        }
      }

      // Stop was pressed while the message was being saved: there was nothing to
      // interrupt yet, so the message is kept and never handed to the model.
      const stoppedBeforeDispatch = activeSession.userInterrupted === true;
      if (stoppedBeforeDispatch) {
        activeSession.userInterrupted = false;
        activeSession.budgetReservationId = undefined;
        activeSession.eventBus.publish({ type: 'done', stopped: true });
        activeSession.state = 'idle';
      } else {
        activeSession.inputController.pushMessage(stoppedChange ? `${modelContent}\n\n${stoppedChange}` : modelContent);
        streamingSessionManager.startTurnTimeout(activeSession);
      }

      auditClient(c, auth, {
        action: 'ai.client_session.message',
        resourceId: sessionId,
        details: {
          contentLength: body.content.length,
          workbookContextKind: wb?.kind ?? 'none',
          redactionCount: redactions.length,
        },
      });
      return stoppedBeforeDispatch ? 'stopped' : 'dispatched';
    });
    if (saved !== 'dispatched') await releaseTurnBudget();
    if (saved === 'failed') return c.json({ error: 'Failed to save message' }, 500);

    // The turn streams over GET /:id/events — see sse.ts for the event names.
    // The org's current write approval rides along so an open pane switches
    // Auto-apply off as soon as the policy is no longer 'allow_auto'.
    // `turnId` names this answer for POST /:id/stop.
    return c.json({ accepted: true, writeApproval: policy.writeApproval, turnId: turnBudget.reservationId }, 202);
  },
);

// ============================================
// GET /:id/events — the persistent SSE channel (spec §4)
//
// Preferred client: fetch-based SSE with the Authorization header. EventSource
// fallback: ?token= (GET-only, clientAiAuthMiddleware). The stream does NOT
// end on turn_complete — it persists across turns until the client
// disconnects or the session is evicted/closed (the bus subscription closes).
//
// NOTE on DB access: loadClientSession runs inside the middleware's
// org-scoped request context; the streaming callback itself does NO DB work
// (it runs after the request transaction commits — the #1105 lesson).
// ============================================

clientAiSessionRoutes.get('/:id/events', async (c) => {
  const auth = c.get('clientAiAuth');
  const policy = c.get('clientAiPolicy');
  const sessionId = c.req.param('id')!;

  const session = await loadClientSession(sessionId, auth);
  if (!session) return c.json({ error: 'Session not found' }, 404);
  if (session.status !== 'active') {
    return c.json({ error: 'Session is no longer active' }, 410);
  }

  // Create the in-memory session if absent so the add-in can connect the
  // stream immediately after POST /sessions, before the first message.
  let activeSession: ActiveSession;
  try {
    activeSession =
      streamingSessionManager.get(sessionId) ??
      (await ensureActiveClientSession(c, session, auth, policy));
  } catch (err) {
    if (err instanceof ClientHostUnsupportedError) {
      return c.json({ error: 'unsupported_host' }, 400);
    }
    if (err instanceof LlmUnavailableError) {
      return c.json({ error: 'ai_unavailable' }, 503);
    }
    const refusal = toolExposureRefusal(err);
    if (refusal) return c.json(refusal, 409);
    throw err;
  }

  const subscriptionId = crypto.randomUUID();

  return streamSSE(c, async (stream) => {
    const events = activeSession.eventBus.subscribe(subscriptionId);

    // Immediate "subscriber registered" beacon. setInterval's first tick is one
    // full interval (25s) away, which is far too late for the client to know the
    // subscription is live — so the add-in would post its first message before
    // this subscriber exists and the turn's opening deltas would stream into the
    // void (the first-turn race). One eager ping closes that window: the client
    // waits for it (StreamCallbacks.onOpen) before sending the first message.
    await stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => {
      /* client already gone — the abort handler tears down */
    });

    const ping = setInterval(() => {
      stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => {
        /* client gone — the abort handler tears down */
      });
    }, CLIENT_AI_SSE_PING_INTERVAL_MS);

    stream.onAbort(() => {
      clearInterval(ping);
      activeSession.eventBus.unsubscribe(subscriptionId);
    });

    try {
      for await (const event of events) {
        // Asked for after the person pressed Stop: it is being closed on the
        // server (sessionTurn.ts), so the pane must not offer or apply it.
        if (event.type === 'tool_request' && isClientTurnStopped(activeSession)) continue;
        const sse = toClientSseEvent(event);
        if (sse) {
          await stream.writeSSE(sse);
        }
        // Deliberately NO break on 'done' — the channel persists across turns.
      }
    } catch (err) {
      console.error('[client-ai] SSE stream error:', err);
      await stream
        .writeSSE({ event: 'session_error', data: JSON.stringify({ message: 'Stream failed' }) })
        .catch(() => {});
    } finally {
      clearInterval(ping);
      activeSession.eventBus.unsubscribe(subscriptionId);
    }
  });
});

// ============================================
// POST /:id/tool-results — the add-in reports a tool outcome (spec §5 step 2)
//
// Execution/rejection audit + persistence + tool_completed publishing happen
// in the MCP handler (services/clientAiTools.ts) once this resolution lands —
// the route only authenticates, access-checks, and resolves the bridge.
// ============================================

clientAiSessionRoutes.post(
  '/:id/tool-results',
  zValidator('json', clientToolResultSchema),
  async (c) => {
    const auth = c.get('clientAiAuth');
    const sessionId = c.req.param('id')!;

    const session = await loadClientSession(sessionId, auth);
    if (!session) return c.json({ error: 'Session not found' }, 404);

    const { toolUseId, status, output } = c.req.valid('json');

    // Refresh the write approval the next tool request of this turn carries
    // (the policy was re-read by the client-AI middleware for this request).
    const live = streamingSessionManager.get(sessionId);
    if (live) live.clientWriteApproval = c.get('clientAiPolicy').writeApproval;

    const resolved = resolveClientToolResult(sessionId, toolUseId, {
      status,
      output: output ?? null,
    });
    if (!resolved) {
      // Unknown id, already resolved/timed out, or owned by another session.
      return c.json({ error: 'unknown_tool_request' }, 404);
    }

    return c.json({ ok: true });
  },
);

// Helpers shared with Tasks 11/12 (messages / events / tool-results routes).
export { ensureActiveClientSession, loadClientSession, auditClient, runClientPreflight };
