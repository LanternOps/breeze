/**
 * Script Builder AI Routes
 *
 * REST + SSE endpoints for the inline script editor AI assistant.
 * Mounted at /api/v1/ai/script-builder
 */

import { aiSessionRecordOwner } from '../services/aiRecordOwner';
import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { streamSSE } from 'hono/streaming';
import {
  authMiddleware,
  requireMfa,
  requirePermission,
  requireScope,
  withAuthDbAccessContext,
} from '../middleware/auth';
import {
  createScriptBuilderSession,
  getScriptBuilderSession,
  getScriptBuilderMessages,
  updateEditorContext,
  closeScriptBuilderSession,
} from '../services/scriptBuilderService';
import { runPreFlightChecks, settleBlockedTurnForNewMessage } from '../services/aiAgentSdk';
import { turnBindingFrom } from '../services/aiModels/turnBinding';
import { streamingSessionManager } from '../services/streamingSessionManager';
import { decideChatToolExecution } from '../services/approvals/chatToolApproval';
import { writeRouteAudit } from '../services/auditEvents';
import {
  createScriptBuilderSessionSchema,
  sendAiMessageSchema,
  approveToolSchema,
  scriptBuilderContextSchema,
} from '@breeze/shared/validators/ai';
import {
  createScriptBuilderMcpServer,
  SCRIPT_BUILDER_MCP_SERVER_NAME,
  SCRIPT_BUILDER_MCP_TOOL_NAMES,
} from '../services/scriptBuilderTools';
import { captureException } from '../services/sentry';
import { persistAutoSessionTitle } from '../services/aiSessionTitle';
import { db } from '../db';
import { aiSessions, aiMessages } from '../db/schema';
import { eq } from 'drizzle-orm';
import { PERMISSIONS } from '../services/permissions';
import { LlmUnavailableError, llmUnavailableBody } from '../services/llm/llmUnavailableError';
import { toolExposureRefusal } from '../services/aiModels/sessionToolExposure';
import { AI_NOT_CONFIGURED_BODY, LlmNotConfiguredError } from '../services/llm/llmAvailability';
import { readOrgPartnerId } from '../services/aiModels/candidateLoader';
import { chooseSessionModel, type SessionModelChoice } from '../services/aiModels/sessionModel';
import {
  isAiBudgetLockTimeout,
  releaseUnusedAiBudgetReservation,
  reserveAiBudget,
} from '../services/aiBudgetReservations';
import { aiProcessPin } from '../middleware/aiProcessPin';

export const scriptAiRoutes = new Hono();
const requireScriptAiRead = requirePermission(
  PERMISSIONS.SCRIPTS_READ.resource,
  PERMISSIONS.SCRIPTS_READ.action,
);
const requireScriptAiWrite = requirePermission(
  PERMISSIONS.SCRIPTS_WRITE.resource,
  PERMISSIONS.SCRIPTS_WRITE.action,
);

scriptAiRoutes.use('*', authMiddleware);
// #13656 W4d: after authentication, the AI session routes run on the AI slot's process only (services/apiSlots.ts item 8).
scriptAiRoutes.use('*', aiProcessPin());

/**
 * Derive a short title from the user's first message.
 * Truncates at a word boundary to <=80 chars and adds ellipsis if needed.
 */
function generateSessionTitle(content: string): string {
  const cleaned = content.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= 80) return cleaned;
  const truncated = cleaned.slice(0, 80);
  const lastSpace = truncated.lastIndexOf(' ');
  return (lastSpace > 20 ? truncated.slice(0, lastSpace) : truncated) + '\u2026';
}

// ============================================
// Session CRUD
// ============================================

// POST /sessions - Create a new script builder session
scriptAiRoutes.post(
  '/sessions',
  requireScope('organization', 'partner', 'system'),
  requireScriptAiWrite,
  requireMfa(),
  zValidator('json', createScriptBuilderSessionSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    const orgId = auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
    if (!orgId) return c.json({ error: 'Organization context required' }, 400);

    // The builder's model is picked through the registry (W03 #7601) and runs
    // on the Agent SDK. An MCP_LLM_* OpenAI-compatible endpoint reaches it only
    // as a registry offering (env-managed gateway connection), never as a
    // separate provider branch. Refuse before a session exists: with no model
    // the builder's first message could only come back empty.
    let choice: SessionModelChoice;
    try {
      const partnerId = await readOrgPartnerId(orgId);
      if (!partnerId) return c.json({ error: 'ai_unavailable' }, 503);
      choice = await chooseSessionModel({ partnerId, orgId, userId: auth.user.id, surface: 'script_builder' });
    } catch (err) {
      if (err instanceof LlmNotConfiguredError) return c.json(AI_NOT_CONFIGURED_BODY, 503);
      if (err instanceof LlmUnavailableError) return c.json(llmUnavailableBody(err), 503);
      captureException(err, c);
      return c.json({ error: 'AI configuration could not be loaded. Try again.' }, 503);
    }

    try {
      const session = await createScriptBuilderSession(auth, body, choice);
      writeRouteAudit(c, {
        orgId: session.orgId,
        action: 'ai.script_builder.session.create',
        resourceType: 'ai_session',
        resourceId: session.id,
        // Free text, and the author may work on another organization: the session keeps it.
        resourceName: (aiSessionRecordOwner(auth).orgId && body.title) || 'Script Builder',
      });
      return c.json(session, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create session';
      if (message === 'Organization context required') return c.json({ error: message }, 400);
      captureException(err, c);
      return c.json({ error: message }, 500);
    }
  }
);

// GET /sessions/:id - Get session with messages
scriptAiRoutes.get(
  '/sessions/:id',
  requireScope('organization', 'partner', 'system'),
  requireScriptAiRead,
  async (c) => {
    const auth = c.get('auth');
    try {
      const session = await getScriptBuilderSession(c.req.param('id')!, auth);
      if (!session) return c.json({ error: 'Session not found' }, 404);

      const messages = await getScriptBuilderMessages(session.id);
      return c.json({ session, messages });
    } catch (err) {
      captureException(err, c);
      console.error('[ScriptAI] Failed to get session:', err);
      return c.json({ error: 'Failed to load session' }, 500);
    }
  }
);

// DELETE /sessions/:id - Close session
scriptAiRoutes.delete(
  '/sessions/:id',
  requireScope('organization', 'partner', 'system'),
  requireScriptAiWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const sessionId = c.req.param('id')!;

    try {
      await closeScriptBuilderSession(sessionId, auth);
      streamingSessionManager.remove(sessionId);

      writeRouteAudit(c, {
        orgId: auth.orgId ?? undefined,
        action: 'ai.script_builder.session.close',
        resourceType: 'ai_session',
        resourceId: sessionId,
      });

      return c.json({ success: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to close session';
      if (message === 'Session not found') return c.json({ error: message }, 404);
      captureException(err, c);
      return c.json({ error: message }, 500);
    }
  }
);

// ============================================
// Messaging (SSE streaming)
// ============================================

// POST /sessions/:id/messages - Send message, returns SSE stream
scriptAiRoutes.post(
  '/sessions/:id/messages',
  requireScope('organization', 'partner', 'system'),
  requireScriptAiWrite,
  requireMfa(),
  zValidator('json', sendAiMessageSchema.extend({
    editorContext: scriptBuilderContextSchema.optional(),
  })),
  async (c) => {
    const auth = c.get('auth');
    const sessionId = c.req.param('id')!;
    const { content, editorContext } = c.req.valid('json');

    // #3127: this route is registered in selfManagedDbContextRoutes, so no
    // request transaction is held across the handler. Each DB phase runs in its
    // own short context carrying the caller's exact scope, and the settle wait
    // and the budget reservation (which opens its own system transaction) run
    // between them with no connection checked out.
    const inRequestDb = <T>(fn: () => Promise<T>): Promise<T> => withAuthDbAccessContext(auth, fn);

    // Run pre-flight checks (rate limits, budget, session status). #10415: not
    // wrapped in inRequestDb — the pre-flight opens its own DB phases with it
    // and runs the Redis rate limit between them.
    const preflight = await runPreFlightChecks(sessionId, content, auth, undefined, c, undefined, inRequestDb);
    if (!preflight.ok) {
      const err = preflight.error;
      if (err === 'ai_not_configured') return c.json(AI_NOT_CONFIGURED_BODY, 503);
      if (err === 'ai_unavailable') return c.json({ error: 'ai_unavailable' }, 503);
      // W03: a stored model that went ineligible is recoverable (choose another).
      if (preflight.code) return c.json({ error: err, code: preflight.code, recoverable: true }, preflight.status === 503 ? 503 : 409);
      if (preflight.status === 503) return c.json({ error: err }, 503);
      // The credit / plan gate (and spend caps): 402, with a code the client can act on.
      if (preflight.status === 402) return c.json(preflight.billingCode ? { error: err, code: preflight.billingCode } : { error: err }, 402);
      if (err === 'Session not found') return c.json({ error: err }, 404);
      if (err.includes('rate limit') || err.includes('Rate limit')) return c.json({ error: err }, 429);
      if (err.includes('budget') || err.includes('Budget')) return c.json({ error: err }, 402);
      if (err.includes('expired')) return c.json({ error: err }, 410);
      return c.json({ error: err }, 400);
    }

    // Verify this is actually a script_builder session
    if (preflight.session.type !== 'script_builder') {
      return c.json({ error: 'Session not found' }, 404);
    }

    const { session: dbSession, sanitizedContent, systemPrompt, model: resolvedModel } = preflight;
    // A script-builder session always runs the Agent SDK, so preflight always resolves its model.
    if (!resolvedModel) throw new Error('script builder preflight returned no resolved model');
    const model = resolvedModel;
    const binding = turnBindingFrom(model);

    // Now safe to update editor context
    let updatedSystemPrompt: string | undefined;
    if (editorContext) {
      try {
        updatedSystemPrompt = await inRequestDb(() => updateEditorContext(sessionId, editorContext, auth));
      } catch (err) {
        captureException(err, c);
        console.error('[ScriptAI] Failed to update editor context:', err);
      }
    }
    const effectiveSystemPrompt = updatedSystemPrompt ?? systemPrompt;

    const priorSession = streamingSessionManager.get(sessionId);
    if (priorSession?.state === 'processing') {
      // #3127: runs with no DB context held (see inRequestDb above).
      const settle = await settleBlockedTurnForNewMessage(priorSession);
      if (settle !== 'concluded') {
        return c.json({
          error: settle === 'not_blocked_on_approvals'
            ? 'A message is already being processed for this session'
            : 'The assistant is wrapping up the previous turn — please try again in a moment',
        }, 409);
      }
    }
    if (streamingSessionManager.get(sessionId)) streamingSessionManager.remove(sessionId);

    // S8: no stable request identity reaches this surface — the client sends
    // no message/draft id — so the key is random per dispatch. The unique
    // (org_id, idempotency_key) index is therefore a structural guarantee
    // that two dispatches never share a reservation row, NOT a replay guard.
    // The one caller with a real identity uses it: `ai-agent-run:${run.id}`
    // in services/aiAgents/runLoop.ts. Give this one a stable key only when
    // the request schema starts carrying a client-generated id.
    let reservation;
    try {
      reservation = await reserveAiBudget({
        orgId: dbSession.orgId,
        billingSource: model.funding,
        sessionId,
        idempotencyKey: `script-chat:${sessionId}:${crypto.randomUUID()}`,
        binding,
      });
    } catch (err) {
      if (isAiBudgetLockTimeout(err)) return c.json({ error: 'AI_BUDGET_LOCK_TIMEOUT' }, 503);
      throw err;
    }
    if (reservation.kind === 'denied') return c.json({ error: reservation.message }, 402);
    const budgetReservationId = reservation.reservationId;
    const reservedMaxBudgetUsd = reservation.kind === 'reserved'
      ? reservation.reservedCostCents / 100
      : undefined;

    // Get or create streaming session with script builder MCP tools. The model
    // was resolved (wire id included) in preflight; the LlmUnavailableError
    // catch is a last-resort guard with ai.ts's shape, never a 500.
    type ActiveScriptSession = Awaited<ReturnType<typeof streamingSessionManager.getOrCreate>>;
    const subscriptionId = crypto.randomUUID();
    let subscribedSession: ActiveScriptSession | null = null;
    const dispatch = await inRequestDb(async (): Promise<
      | { kind: 'dispatched'; activeSession: ActiveScriptSession; events: ReturnType<ActiveScriptSession['eventBus']['subscribe']> }
      | { kind: 'refused'; response: Response }
      | { kind: 'failed'; error: unknown }
    > => {
      let activeSession: ActiveScriptSession;
      try {
        activeSession = await streamingSessionManager.getOrCreate(
          sessionId,
          {
            orgId: dbSession.orgId,
            sdkSessionId: dbSession.sdkSessionId,
            maxTurns: dbSession.maxTurns,
            turnCount: dbSession.turnCount,
            systemPrompt: dbSession.systemPrompt,
          },
          auth,
          c,
          effectiveSystemPrompt,
          reservedMaxBudgetUsd,
          model,
          SCRIPT_BUILDER_MCP_TOOL_NAMES,
          // Custom MCP server factory for script builder tools
          // #11395: getSession lets the server advertise only the session's tool exposure.
          (getAuth, onPreToolUse, onPostToolUse, getSession) => ({
            server: createScriptBuilderMcpServer(getAuth, onPreToolUse, onPostToolUse, getSession),
            name: SCRIPT_BUILDER_MCP_SERVER_NAME,
          }),
          { budgetReservationId, ledgerUserId: auth.user.id },
        );
      } catch (err) {
        if (err instanceof LlmUnavailableError) {
          return { kind: 'refused', response: c.json(llmUnavailableBody(err), 503) };
        }
        // #11393: the model's tool profile drops a tool the builder needs, or
        // (#11396) its known window is too small for any profile.
        const refusal = toolExposureRefusal(err);
        if (refusal) return { kind: 'refused', response: c.json(refusal, 409) };
        return { kind: 'failed', error: err };
      }

      // Concurrent message guard - atomic check-and-set. If the turn is blocked
      // only on pending approval waits, settle them so the assistant can
      // conclude and answer this message (#3089 — shared helper, see ai.ts).
      if (!streamingSessionManager.tryTransitionToProcessing(activeSession, budgetReservationId, { turnBinding: binding })) {
        return { kind: 'refused', response: c.json({ error: 'A message is already being processed for this session' }, 409) };
      }

      writeRouteAudit(c, {
        orgId: dbSession.orgId,
        action: 'ai.script_builder.message.send',
        resourceType: 'ai_session',
        resourceId: sessionId,
        details: { contentLength: content.length },
      });

      // Save user message to DB
      try {
        await db.insert(aiMessages).values({
          sessionId,
          role: 'user',
          content: sanitizedContent,
        });
      } catch (err) {
        captureException(err, c);
        console.error('[ScriptAI] Failed to save user message to DB:', err);
        activeSession.state = 'idle';
        return { kind: 'refused', response: c.json({ error: 'Failed to save message' }, 500) };
      }

      // Auto-generate title from first user message
      if (!dbSession.title) {
        const title = generateSessionTitle(sanitizedContent);
        try {
          await persistAutoSessionTitle(sessionId, title);
          activeSession.eventBus.publish({ type: 'title_updated', title });
        } catch (err) {
          captureException(err, c);
          console.error('[ScriptAI] Failed to auto-set session title:', err);
        }
      }

      // Push message to the streaming input and start turn timeout
      // Subscribe BEFORE the turn is pushed: the session event bus has no
      // replay, and a fast transport can publish the turn's events (even its
      // error and done) before the SSE callback below would run (#7783).
      const events = activeSession.eventBus.subscribe(subscriptionId);
      subscribedSession = activeSession;
      activeSession.inputController.pushMessage(sanitizedContent);
      streamingSessionManager.startTurnTimeout(activeSession);
      return { kind: 'dispatched', activeSession, events };
    }).catch((err: unknown) => {
      // The dispatch context failed after subscribing (e.g. its commit): drop
      // the subscription so the bus doesn't keep a dead queue.
      subscribedSession?.eventBus.unsubscribe(subscriptionId);
      throw err;
    });
    if (dispatch.kind !== 'dispatched') {
      // Released only after the dispatch context has closed, so the release's
      // own system transaction never runs beside a held request connection.
      await releaseUnusedAiBudgetReservation({ orgId: dbSession.orgId, reservationId: budgetReservationId });
      if (dispatch.kind === 'failed') throw dispatch.error;
      return dispatch.response;
    }
    const { activeSession, events } = dispatch;

    return streamSSE(c, async (stream) => {
      try {
        for await (const event of events) {
          await stream.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
          });
          if (event.type === 'done') break;
        }
      } catch (err) {
        captureException(err, c);
        console.error('[ScriptAI] Stream error:', err);
        try {
          await stream.writeSSE({
            event: 'error',
            data: JSON.stringify({
              type: 'error',
              message: err instanceof Error ? err.message : 'Stream failed',
            }),
          });
        } catch (writeErr) {
          console.warn('[ScriptAI] Could not write SSE error event (client likely disconnected):', writeErr);
        }
      } finally {
        activeSession.eventBus.unsubscribe(subscriptionId);
      }
    });
  }
);

// ============================================
// Interrupt
// ============================================

// POST /sessions/:id/interrupt - Interrupt active response
scriptAiRoutes.post(
  '/sessions/:id/interrupt',
  requireScope('organization', 'partner', 'system'),
  requireScriptAiWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const sessionId = c.req.param('id')!;

    // Verify session ownership
    const session = await getScriptBuilderSession(sessionId, auth);
    if (!session) {
      return c.json({ error: 'Session not found' }, 404);
    }

    let result: { interrupted: boolean; reason?: string };
    try {
      result = await streamingSessionManager.interrupt(sessionId);
    } catch (err) {
      captureException(err, c);
      console.error('[ScriptAI] Interrupt failed:', err);
      return c.json({ error: 'Failed to interrupt session' }, 500);
    }

    writeRouteAudit(c, {
      orgId: session.orgId,
      action: 'ai.script_builder.message.interrupt',
      resourceType: 'ai_session',
      resourceId: sessionId,
      details: { interrupted: result.interrupted, reason: result.reason },
    });

    if (!result.interrupted) {
      return c.json({ success: false, interrupted: false, reason: result.reason }, 409);
    }

    return c.json({ success: true, interrupted: true });
  }
);

// ============================================
// Tool Approval (for execute_script_on_device)
// ============================================

// POST /sessions/:id/approve/:executionId
scriptAiRoutes.post(
  '/sessions/:id/approve/:executionId',
  requireScope('organization', 'partner', 'system'),
  requireScriptAiWrite,
  requireMfa(),
  zValidator('json', approveToolSchema),
  async (c) => {
    const auth = c.get('auth');
    const sessionId = c.req.param('id')!;
    const executionId = c.req.param('executionId')!;
    const { approved } = c.req.valid('json');

    // Verify session ownership
    const session = await getScriptBuilderSession(sessionId, auth);
    if (!session) {
      return c.json({ error: 'Session not found' }, 404);
    }

    // An approve is decided by the decide core and meets the approval-security
    // policy the Approvals page applies; a refusal carries the core's own
    // status and error code, plus the approval request id to finish it on the
    // Approvals page. A deny is never gated.
    const decision = await decideChatToolExecution({ executionId, approved, auth, sessionId });
    if (decision.outcome === 'refused') {
      return c.json(decision.body, decision.httpStatus as 403);
    }
    if (decision.outcome === 'not_decidable') {
      return c.json({ error: 'Execution not found or already processed' }, 404);
    }

    writeRouteAudit(c, {
      orgId: session.orgId,
      action: 'ai.script_builder.tool_approval.update',
      resourceType: 'ai_execution',
      resourceId: executionId,
      details: { approved },
    });

    return c.json({ success: true, approved });
  }
);
