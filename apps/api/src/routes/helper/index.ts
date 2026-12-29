/**
 * Helper Chat Routes
 *
 * REST + SSE endpoints for the Breeze Helper (tray) AI chat.
 * Auth: Helper-scoped bearer token (brz_ prefix) via helperAuth middleware.
 * Sessions are scoped to the device (no user ID required).
 */

import type { HelperAiStreamEvent } from '@breeze/shared/types/ai';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { streamSSE } from 'hono/streaming';
import { eq, and, desc, sql, asc } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, withDbTransaction } from '../../db';
import { aiSessions, aiMessages, deviceHardware, devices } from '../../db/schema';
import { streamingSessionManager } from '../../services/streamingSessionManager';
import { createProposeRequestTool } from '../../services/assistRequests/proposeTool';
import { buildHelperSystemPrompt } from '../../services/helperAiAgent';
import {
  clientToolsSchema,
  createClientDeclaredMcpServer,
  clientDeclaredToolMcpNames,
  dispatchClientDeclaredTool,
  resolveClientDeclaredTool,
  peekClientDeclaredToolName,
  failPendingClientDeclaredForSession,
  CLIENT_DECLARED_MCP_SERVER_NAME,
  type ClientToolDeclaration,
} from '../../services/clientSessionTools';
import {
  getHelperAllowedMcpToolNames,
  getHelperAllowedTools,
  helperDisplayToolAllowed,
  helperSupportsRequestProposal,
  type HelperPermissionLevel,
} from '../../services/helperToolFilter';
import { createBreezeMcpServer } from '../../services/aiAgentSdkTools';
import { resolveHelperPermissionLevelForDevice } from '../../services/helperPermissions';
import { sanitizeUserMessage } from '../../services/aiInputSanitizer';
import { storeScreenshot, ScreenshotQuotaExceededError, ScreenshotTooLargeError } from '../../services/screenshotStorage';
import { envInt } from '../../utils/envInt';
import { checkBudgetDetailed, checkSystemAiRateLimit } from '../../services/aiCostTracker';
import { aiDenialClientCode, type AiDenialClientCode } from '../../services/aiDenialCode';
import { getEffectiveAiBudget } from '../../services/effectiveSettings';
import { getRedis, rateLimiter } from '../../services';
import { settleBlockedTurnForNewMessage } from '../../services/aiAgentSdk';
import { helperRequestRoutes } from './requests';
import { assistRequestsDiscovery } from '../../services/assistRequests/availability';
import { helperOwnedSessionConditions } from '../../services/assistRequests/access';
import { principalRateLimitSuffix } from '../../services/helperPrincipalTokens';
import { allowAssistPrincipal, requireAssistPrincipal } from '../../middleware/helperPrincipalAuth';
import { helperAuth, helperDbAccessContext } from '../../middleware/helperAuth';
import { toolExposureRefusal } from '../../services/aiModels/sessionToolExposure';
import type { ActiveSession } from '../../services/streamingSessionManager';
import { LlmUnavailableError } from '../../services/llm/llmConfigResolver';
import { LlmNotConfiguredError } from '../../services/llm/llmAvailability';
import type { ResolveFailureReason } from '../../services/aiModels/eligibility';
import type { ResolvedModel } from '../../services/aiModels/resolveModel';
import { chooseSessionModel, resolveSessionTurn, type SessionModelChoice } from '../../services/aiModels/sessionModel';
import { turnBindingFrom } from '../../services/aiModels/turnBinding';
import { captureException } from '../../services/sentry';
import { persistAutoSessionTitle } from '../../services/aiSessionTitle';
import { callerVerificationEnabled } from '../../config/env';
import { assistFirstTab, resolveAssistantState, type AssistCapabilitiesWire } from './assistCapabilities';
import {
  callerHelperBranding,
  callerHelperLogo,
  type CallerHelperBranding,
  type CallerHelperLogo,
} from '../../services/callerVerification/helperBranding';
import {
  isAiBudgetLockTimeout,
  releaseUnusedAiBudgetReservation,
  reserveAiBudget,
} from '../../services/aiBudgetReservations';
import { aiProcessPin } from '../../middleware/aiProcessPin';

const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const HELPER_RATE_LIMIT = 30;
const HELPER_RATE_WINDOW_SECONDS = 60;
const DEFAULT_PERMISSION_LEVEL: HelperPermissionLevel = 'basic';
// Upload rate is per authenticated owner on a device. Device credentials
// retain the device bucket. Storage enforces its own per-device quota.
const HELPER_SCREENSHOT_RATE_LIMIT = envInt('HELPER_SCREENSHOT_RATE_LIMIT', 12);
const HELPER_SCREENSHOT_RATE_WINDOW_SECONDS = envInt('HELPER_SCREENSHOT_RATE_WINDOW_SECONDS', 60);

export const helperRoutes = new Hono();

const personalPaths = ['/chat/*', '/screenshots'];
for (const path of personalPaths) helperRoutes.use(path, allowAssistPrincipal);
helperRoutes.use('/requests/*', allowAssistPrincipal);
helperRoutes.use('/config', allowAssistPrincipal);
helperRoutes.use('*', helperAuth);
for (const path of personalPaths) helperRoutes.use(path, requireAssistPrincipal);
// #13656 W4d: after authentication, the AI session routes run on the AI slot's process only (services/apiSlots.ts item 8).
helperRoutes.use('/chat/*', aiProcessPin());

helperRoutes.route('/requests', helperRequestRoutes);

// #13240: a policy that turns the assistant off is enforced here, not only by
// the tabs Assist shows. The routes that start or drive an assistant turn
// refuse (each lists it first in its own chain); Assist itself, the session
// list, history, close and flag still work.
const requireAssistant: MiddlewareHandler = async (c, next) => {
  if (c.get('helperSettings')?.assistantEnabled === false) {
    return c.json({ error: 'The assistant is turned off for this device.', code: 'assistant_off' }, 403);
  }
  await next();
};

// ============================================
// Helper Pre-flight Checks
// ============================================

/** Read persisted client-declared tools (stored in contextSnapshot at create). */
function clientToolsFromSession(session: typeof aiSessions.$inferSelect): ClientToolDeclaration[] {
  const snapshot = session.contextSnapshot as Record<string, unknown> | null;
  const raw = snapshot?.clientTools;
  return Array.isArray(raw) ? (raw as ClientToolDeclaration[]) : [];
}

/** Device and client-declared tools each keep their own server. Both bind the personal card to this turn. */
function helperMcpServerFactory(
  level: HelperPermissionLevel,
  clientTools: ClientToolDeclaration[],
  sessionId: string,
  canPropose: (() => Promise<boolean>) | undefined,
  capabilities: readonly string[] | undefined,
): NonNullable<Parameters<typeof streamingSessionManager.getOrCreate>[8]> {
  const onlyTools = new Set(getHelperAllowedTools(level));
  return (getAuth, onPreToolUse, onPostToolUse, getSession) => {
    const proposal = canPropose ? createProposeRequestTool(
      sessionId,
      async () => {
        const session = getSession();
        const permitted = await canPropose();
        return permitted && session.state === 'processing' && streamingSessionManager.get(sessionId) === session
          && helperDisplayToolAllowed('propose_request', session.allowedTools, capabilities);
      },
      event => getSession().eventBus.publish(event),
      () => getSession().eventBus.hasHelperSubscriber(),
    ) : undefined;
    if (clientTools.length) {
      return {
        name: CLIENT_DECLARED_MCP_SERVER_NAME,
        server: createClientDeclaredMcpServer(clientTools, (toolName, input, sdkToolUseId) =>
          dispatchClientDeclaredTool(getSession(), toolName, input, sdkToolUseId), proposal),
      };
    }
    return {
      name: 'breeze',
      server: createBreezeMcpServer(getAuth, onPreToolUse, onPostToolUse, getSession, [], {
        onlyTools, helperRequestProposal: proposal,
      }),
    };
  };
}

function helperChatPrompt(
  c: Context, permissionLevel: HelperPermissionLevel, hasClientTools: boolean, requestsAvailable = false,
) {
  const device = c.get('helperDevice');
  return buildHelperSystemPrompt({
    hostname: device.hostname, deviceId: device.id, orgId: device.orgId, permissionLevel,
    osType: device.osType, osVersion: device.osVersion, agentVersion: device.agentVersion,
    hasClientTools, partnerName: c.get('helperPromptPartnerName'), requestsAvailable,
    support: c.get('helperPromptSupport'),
  });
}

async function runHelperPreFlight(
  sessionId: string,
  content: string,
  c: Context,
  requestsAvailable: boolean,
): Promise<
  | { ok: true; session: typeof aiSessions.$inferSelect; sanitizedContent: string; systemPrompt: string; maxBudgetUsd: number | undefined; allowedTools: string[]; permissionLevel: HelperPermissionLevel; clientTools: ClientToolDeclaration[]; model: ResolvedModel }
  | { ok: false; error: string; status: number; code?: ResolveFailureReason; billingCode?: AiDenialClientCode }
> {
  const device = c.get('helperDevice');
  const principalKey = c.get('helperPrincipal')?.principalKey;
  // Fetch session
  const [session] = await db
    .select()
    .from(aiSessions)
    .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.deviceId, device.id), ...helperOwnedSessionConditions(principalKey)))
    .limit(1);

  if (!session) {
    return { ok: false, error: 'Session not found', status: 404 };
  }

  if (session.status !== 'active') {
    return { ok: false, error: 'Session is not active', status: 400 };
  }

  // Check session expiration
  const sessionAge = Date.now() - new Date(session.createdAt).getTime();
  if (sessionAge > SESSION_MAX_AGE_MS) {
    await db
      .update(aiSessions)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(eq(aiSessions.id, sessionId));
    return { ok: false, error: 'Session has expired. Please start a new session.', status: 410 };
  }

  if (session.turnCount >= session.maxTurns) {
    return { ok: false, error: `Session turn limit reached (${session.maxTurns})`, status: 400 };
  }

  // W03 Task 7: the helper surface's turn, re-resolved from the session's
  // stored offering (device-initiated: no Breeze user, no permission gate).
  // Funding comes from the resolved offering, before any admission check.
  let model: ResolvedModel;
  try {
    const turn = await resolveSessionTurn({ sessionId, surface: 'helper', userId: null });
    if (!turn.ok) {
      return { ok: false, error: turn.message, status: turn.reason === 'registry_unavailable' ? 503 : 409, code: turn.reason };
    }
    model = turn;
  } catch (error) {
    captureException(error, undefined, { service: 'helperRoutes', orgId: device.orgId });
    return { ok: false, error: 'AI configuration could not be loaded. Try again.', status: 503 };
  }

  // Rate limit per device
  const redis = getRedis();
  if (redis) {
    const rateKey = `helper_rate:${device.id}`;
    const rateCheck = await rateLimiter(redis, rateKey, HELPER_RATE_LIMIT, HELPER_RATE_WINDOW_SECONDS);
    if (!rateCheck.allowed) {
      return { ok: false, error: 'Rate limit exceeded. Please wait before sending another message.', status: 429 };
    }
  }

  // Org-axis AI rate limiter — the same ceiling technician chat enforces via
  // checkAiRateLimit (services/aiCostTracker.ts). Helper sessions are
  // device-scoped with no acting user id, so this uses the org-only variant
  // (checkSystemAiRateLimit) rather than the per-user+per-org pair; the
  // per-device 30/min limiter above bounds a single runaway device, this
  // bounds the whole org regardless of how many devices are spraying turns.
  try {
    const orgRateError = await checkSystemAiRateLimit(device.orgId);
    if (orgRateError) return { ok: false, error: orgRateError, status: 429 };
  } catch (err) {
    console.error('[Helper] Org rate limit check failed:', err);
    return { ok: false, error: 'Unable to verify rate limit.', status: 500 };
  }

  // Budget check
  try {
    const denial = await checkBudgetDetailed(device.orgId, model.funding);
    if (denial) {
      const billingCode = aiDenialClientCode(denial.reason);
      return { ok: false, error: denial.message, status: 402, ...(billingCode ? { billingCode } : {}) };
    }
  } catch (err) {
    console.error('[Helper] Budget check failed:', err);
    return { ok: false, error: 'Unable to verify budget.', status: 500 };
  }

  // Sanitize input
  const { sanitized: sanitizedContent, flags } = sanitizeUserMessage(content);
  if (flags.length > 0) {
    console.warn('[Helper] Input sanitization flags:', flags, 'session:', sessionId);
  }

  const permissionLevel = await resolveHelperPermissionLevelForDevice(device.id, DEFAULT_PERMISSION_LEVEL);

  // When the session declared its own tools, the model runs against THOSE
  // (client-declared MCP server + their allowlist) instead of the built-in
  // device toolset — the generic client-tools seam.
  const clientTools = clientToolsFromSession(session);
  const hasClientTools = clientTools.length > 0;

  const systemPrompt = helperChatPrompt(c, permissionLevel, hasClientTools, requestsAvailable);
  const allowedTools = hasClientTools
    ? clientDeclaredToolMcpNames(clientTools, requestsAvailable)
    : getHelperAllowedMcpToolNames(permissionLevel, requestsAvailable);

  return { ok: true, session, sanitizedContent, systemPrompt, maxBudgetUsd: undefined, allowedTools, permissionLevel, clientTools, model };
}

// ============================================
// Session Title Generator
// ============================================

function generateSessionTitle(content: string): string {
  const cleaned = content.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= 80) return cleaned;
  const truncated = cleaned.slice(0, 80);
  const lastSpace = truncated.lastIndexOf(' ');
  return (lastSpace > 20 ? truncated.slice(0, lastSpace) : truncated) + '…';
}

// ============================================
// POST /chat/sessions — Create helper AI session
// ============================================

helperRoutes.post(
  '/chat/sessions',
  requireAssistant,
  zValidator('json', z.object({
    helperUser: z.string().max(100).optional(),
    clientTools: clientToolsSchema.optional(),
  }).optional()),
  async (c) => {
    const device = c.get('helperDevice');
    const auth = c.get('auth');
    const body = c.req.valid('json') ?? {};
    const principal = c.get('helperPrincipal');
    // W03 (#7601): the session is created on the registry's `helper`
    // offering for the DEVICE's partner (never a body field). No user: the
    // helper is device-initiated, so no permission gate applies.
    const partnerId = auth.helperDevicePartnerId;
    if (!partnerId) return c.json({ error: 'ai_unavailable' }, 503);
    let choice: SessionModelChoice;
    try {
      choice = await chooseSessionModel({ partnerId, orgId: device.orgId, userId: null, surface: 'helper' });
    } catch (error) {
      if (error instanceof LlmUnavailableError || error instanceof LlmNotConfiguredError) {
        return c.json({ error: 'ai_unavailable' }, 503);
      }
      captureException(error, c, { service: 'helperRoutes', orgId: device.orgId });
      return c.json({ error: 'AI configuration could not be loaded. Try again.' }, 503);
    }
    const permissionLevel: HelperPermissionLevel = await resolveHelperPermissionLevelForDevice(
      device.id,
      DEFAULT_PERMISSION_LEVEL,
    );

    const clientTools = body.clientTools ?? [];
    const hasClientTools = clientTools.length > 0;

    const systemPrompt = helperChatPrompt(c, permissionLevel, hasClientTools);

    // #6473 — mirrors createSession in services/aiAgent.ts: without this,
    // Helper-originated sessions also fell back to the ai_sessions schema
    // column default (50) instead of the configured org/partner
    // maxTurnsPerSession. withSystemDbAccessContext matches every other
    // getEffectiveAiBudget caller (aiCostTracker.ts) — required for the
    // partner-axis `partners` read.
    const budget = await withSystemDbAccessContext(() => getEffectiveAiBudget(device.orgId));

    const [session] = await db
      .insert(aiSessions)
      .values({
        orgId: device.orgId,
        userId: null,
        deviceId: device.id,
        model: choice.model,
        offeringId: choice.offeringId,
        offeringPartnerId: choice.offeringPartnerId,
        options: choice.options,
        billingSource: choice.billingSource,
        systemPrompt,
        maxTurns: budget.maxTurnsPerSession,
        contextSnapshot: {
          permissionLevel,
          deviceId: device.id,
          hostname: device.hostname,
          osType: device.osType,
          source: 'helper',
          ...(principal
            ? { principalKey: principal.principalKey, helperUser: principal.displayUsername }
            : body.helperUser ? { helperUser: body.helperUser } : {}),
          ...(hasClientTools ? { clientTools } : {}),
        },
      })
      .returning();

    if (!session) {
      return c.json({ error: 'Failed to create session' }, 500);
    }

    return c.json({
      id: session.id, orgId: device.orgId,
      ...(principal ? { helperUser: principal.displayUsername } : {}),
    }, 201);
  },
);

// ============================================
// POST /chat/sessions/:id/messages — Send message + SSE stream
// ============================================

helperRoutes.post(
  '/chat/sessions/:id/messages',
  requireAssistant,
  zValidator('json', z.object({
    content: z.string().min(1).max(10000),
    capabilities: z.array(z.string().regex(/^[a-z_]{1,64}$/)).max(16).optional()
      .describe('Capabilities supported by the Assist client for this turn. Include request_proposal to display support request cards. Only recognized capabilities affect the turn.'),
  })),
  async (c) => {
    const device = c.get('helperDevice');
    const auth = c.get('auth');
    const sessionId = c.req.param('id');
    const { content, capabilities } = c.req.valid('json');
    const canPropose = helperSupportsRequestProposal(capabilities) ? c.get('helperCanProposeRequest') : undefined;

    // #3127: this route is registered in selfManagedDbContextRoutes, so
    // helperAuth holds no request transaction across the handler. Each DB phase
    // re-enters the exact helper context in a short transaction of its own, and
    // the settle wait and the budget reservation (which opens its own system
    // transaction) run between them with no connection checked out.
    const helperDbContext = helperDbAccessContext({
      orgId: device.orgId,
      partnerId: auth.helperDevicePartnerId,
    });
    const inRequestDb = <T>(fn: () => Promise<T>): Promise<T> =>
      runOutsideDbContext(() => withDbAccessContext(helperDbContext, fn));

    // Pre-flight checks
    const preflight = await inRequestDb(() => runHelperPreFlight(sessionId, content, c, Boolean(canPropose)));
    if (!preflight.ok) {
      if (preflight.code) {
        return c.json({ error: preflight.error, code: preflight.code, recoverable: true }, preflight.status as 409);
      }
      if (preflight.billingCode) {
        return c.json({ error: preflight.error, code: preflight.billingCode }, 402);
      }
      return c.json({ error: preflight.error }, preflight.status as 400);
    }

    const { session: dbSession, sanitizedContent, systemPrompt, allowedTools, permissionLevel, clientTools, model } = preflight;
    const binding = turnBindingFrom(model);

    const mcpServerFactory = helperMcpServerFactory(permissionLevel, clientTools, sessionId, canPropose, capabilities);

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
        idempotencyKey: `helper-chat:${sessionId}:${crypto.randomUUID()}`,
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

    // Get or create streaming session. The model was resolved (and its wire
    // id translated) in preflight; a LlmUnavailableError here is a
    // last-resort guard with the same catch shape as ai.ts, never a 500.
    const subscriptionId = crypto.randomUUID();
    let subscribedSession: ActiveSession | null = null;
    const dispatch = await inRequestDb(async (): Promise<
      | { kind: 'dispatched'; activeSession: ActiveSession; events: AsyncIterable<HelperAiStreamEvent> }
      | { kind: 'refused'; response: Response }
      | { kind: 'failed'; error: unknown }
    > => {
      let activeSession: ActiveSession;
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
          systemPrompt,
          reservedMaxBudgetUsd,
          model,
          allowedTools,
          mcpServerFactory,
          // Device-initiated: the ledger attributes no Breeze user. #11395: the
          // per-level factory registers the Breeze registry, so a tool profile
          // narrows it; client-declared tools are the client's own set.
          { budgetReservationId, ledgerUserId: null, ...(clientTools.length === 0 ? { registersBreezeServer: true } : {}) },
        );
      } catch (err) {
        if (err instanceof LlmUnavailableError) {
          return { kind: 'refused', response: c.json({ error: 'ai_unavailable' }, 503) };
        }
        // #11396: the model's tool profile cannot serve the helper (too small a window, or a dropped floor tool).
        const refusal = toolExposureRefusal(err);
        if (refusal) return { kind: 'refused', response: c.json(refusal, 409) };
        return { kind: 'failed', error: err };
      }

      // Concurrent message guard. If the turn is blocked only on pending
      // approval waits (PAM-gated helper tools), settle them so the assistant
      // can conclude and answer this message (#3089 — shared helper, see ai.ts).
      if (!streamingSessionManager.tryTransitionToProcessing(activeSession, budgetReservationId, { turnBinding: binding })) {
        return { kind: 'refused', response: c.json({ error: 'A message is already being processed for this session' }, 409) };
      }

      // Save user message
      try {
        await db.insert(aiMessages).values({
          sessionId,
          role: 'user',
          content: sanitizedContent,
        });
      } catch (err) {
        console.error('[Helper] Failed to save user message:', err);
        activeSession.state = 'idle';
        return { kind: 'refused', response: c.json({ error: 'Failed to save message' }, 500) };
      }

      // Auto-generate title from first message
      if (!dbSession.title) {
        const title = generateSessionTitle(sanitizedContent);
        try {
          await persistAutoSessionTitle(sessionId, title);
          activeSession.eventBus.publish({ type: 'title_updated', title });
        } catch (err) {
          captureException(err, c, { service: 'helperRoutes', orgId: dbSession.orgId });
          console.error('[Helper] Failed to auto-set session title:', err);
        }
      }

      // Push message and start timeout
      // Subscribe BEFORE the turn is pushed: the session event bus has no
      // replay, and a fast transport can publish the turn's events (even its
      // error and done) before the SSE callback below would run (#7783).
      const events = activeSession.eventBus.subscribe(subscriptionId, 'helper');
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
      stream.onAbort(() => activeSession.eventBus.unsubscribe(subscriptionId));
      try {
        for await (const event of events) {
          await stream.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
          });
          if (event.type === 'done') break;
        }
      } catch (err) {
        console.error('[Helper] Stream error:', err);
        await stream.writeSSE({
          event: 'error',
          data: JSON.stringify({
            type: 'error',
            message: err instanceof Error ? err.message : 'Stream failed',
          }),
        });
      } finally {
        activeSession.eventBus.unsubscribe(subscriptionId);
      }
    });
  },
);

// ============================================
// POST /chat/sessions/:id/tool-results — the helper reports a client-declared
// tool outcome. helperAuth (applied to all routes) + session-owner check pin it
// to the same device; the bridge resolves the parked SDK tool call.
// ============================================

helperRoutes.post(
  '/chat/sessions/:id/tool-results',
  requireAssistant,
  zValidator('json', z.object({
    toolUseId: z.string().min(1).max(200),
    output: z.unknown().optional(),
    error: z.string().max(10000).optional(),
  })),
  async (c) => {
    const device = c.get('helperDevice');
    const sessionId = c.req.param('id');
    const { toolUseId, output, error } = c.req.valid('json');

    // Session-owner check: the session must belong to this device.
    const [session] = await db
      .select({ id: aiSessions.id })
      .from(aiSessions)
      .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.deviceId, device.id), ...helperOwnedSessionConditions(c.get('helperPrincipal')?.principalKey)))
      .limit(1);

    if (!session) {
      return c.json({ error: 'Session not found' }, 404);
    }

    // Recover the parked call's tool name BEFORE resolving (which drains the
    // entry), so the persisted transcript row carries it. Generic: this route
    // has no knowledge of any specific tool.
    const toolName = peekClientDeclaredToolName(sessionId, toolUseId);

    const outcome = resolveClientDeclaredTool(sessionId, toolUseId, { output, error });
    if (outcome === 'duplicate') {
      return c.json({ error: 'Tool result already submitted' }, 409);
    }
    if (outcome === 'not_found') {
      return c.json({ error: 'unknown_tool_request' }, 404);
    }

    // Persist a tool_result row so reopening the session from History renders
    // the same cards/citations the live stream did. The SDK's post-tool-use
    // hook never runs for the bridged client-declared path, so this is the only
    // place a client tool's output is recorded. Generic: output = whatever the
    // client posted (its output, or an { error } payload).
    try {
      // Savepoint so a failed insert rolls back and the request transaction survives (#11203).
      await withDbTransaction(async () => db.insert(aiMessages).values({
        sessionId,
        role: 'tool_result',
        toolName: toolName ?? null,
        toolOutput: error !== undefined ? { error } : (output ?? null),
        toolUseId,
      }));
    } catch (err) {
      console.error('[Helper] Failed to persist tool_result message:', err);
    }

    return c.json({ ok: true });
  },
);

// ============================================
// GET /device-info — Return device details for the authenticated device
// ============================================

helperRoutes.get('/device-info', async (c) => {
  const device = c.get('helperDevice');

  const [row] = await db
    .select({
      hostname: devices.hostname,
      displayName: devices.displayName,
      osType: devices.osType,
      osVersion: devices.osVersion,
      status: devices.status,
      lastSeenAt: devices.lastSeenAt,
      agentVersion: devices.agentVersion,
      // #13240 W02: what the device page shows, for values the OS does not
      // let a normal account read (This computer keeps the local ones).
      serialNumber: deviceHardware.serialNumber,
      model: deviceHardware.model,
      manufacturer: deviceHardware.manufacturer,
    })
    .from(devices)
    .leftJoin(deviceHardware, eq(deviceHardware.deviceId, devices.id))
    .where(eq(devices.id, device.id))
    .limit(1);

  if (!row) {
    return c.json({ error: 'Device not found' }, 404);
  }

  return c.json({
    hostname: row.hostname,
    displayName: row.displayName,
    osType: row.osType,
    osVersion: row.osVersion,
    status: row.status,
    lastSeenAt: row.lastSeenAt,
    agentVersion: row.agentVersion,
    serialNumber: row.serialNumber ?? null,
    model: row.model ?? null,
    manufacturer: row.manufacturer ?? null,
  });
});

// ============================================
// GET /config — Return helper configuration
// ============================================

helperRoutes.get('/config', async (c) => {
  const device = c.get('helperDevice');
  const partnerId = c.get('auth').helperDevicePartnerId;

  // #10190 W04: this route is registered in selfManagedDbContextRoutes, so
  // helperAuth holds no request transaction across the handler. The reads run
  // in one short transaction under the device's own helper context; the logo
  // reference is resolved after it, with no connection held (it opens its own
  // short system read on a cache miss, as the heartbeat does).
  const { permissionLevel, baseBranding } = await runOutsideDbContext(() =>
    withDbAccessContext(helperDbAccessContext({ orgId: device.orgId, partnerId }), async () => {
      const level = await resolveHelperPermissionLevelForDevice(device.id, DEFAULT_PERMISSION_LEVEL);
      // Caller verification (#6354 W02): partner branding for the Assist card,
      // derived from the authenticated device's org (never a client value).
      // Null while the feature is dark or on any failure — branding must never
      // delay or break the card, and must never fail this config response.
      let base: Omit<CallerHelperBranding, 'logo'> | null = null;
      if (callerVerificationEnabled()) {
        try {
          base = await callerHelperBranding(device.orgId);
        } catch (err) {
          // Logged and reported, never swallowed: a DB failure here blanks the
          // card's branding for the whole org until it clears.
          // This catch sits INSIDE the transaction: if the failed statement
          // aborted it, any statement after this point in the callback would
          // fail too. Keep the catch last; add no statement after it.
          console.warn('[helper] caller verification branding unavailable', {
            deviceId: device.id,
            orgId: device.orgId,
            error: err instanceof Error ? err.message : String(err),
          });
          captureException(err, c, { service: 'helperRoutes', orgId: device.orgId });
        }
      }
      return { permissionLevel: level, baseBranding: base };
    }),
  );

  // The caller-verify logo (#10190 W04, decision 1): the sha the heartbeat's
  // promptIdentity block carries for this device, so Assist can draw the
  // bytes the agent synced. Every id is the helper-authenticated device's
  // (device → org → partner). Null on a cold https cache, an invalid logo or
  // any failure; never delays or fails this response.
  let branding: CallerHelperBranding | null = null;
  if (baseBranding) {
    let logo: CallerHelperLogo | null = null;
    try {
      logo = await callerHelperLogo({ deviceId: device.id, orgId: device.orgId, partnerId });
    } catch (err) {
      console.warn('[helper] caller verification logo unavailable', {
        deviceId: device.id,
        orgId: device.orgId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err, c, { service: 'helperRoutes', orgId: device.orgId });
    }
    branding = { ...baseBranding, logo };
  }

  // #13240 W02: what Assist may offer. Its own short reads, after the
  // transaction above; a failed check keeps the assistant on (never hides
  // the tab on a blip) and is reported.
  const settings = c.get('helperSettings');
  let assistantState: AssistCapabilitiesWire['assistant']['state'] = 'on';
  try {
    assistantState = await resolveAssistantState({
      settings,
      partnerId,
      orgId: device.orgId,
      inDeviceContext: (fn) =>
        runOutsideDbContext(() => withDbAccessContext(helperDbAccessContext({ orgId: device.orgId, partnerId }), fn)),
    });
  } catch (err) {
    console.warn('[helper] assistant availability unknown', {
      deviceId: device.id,
      orgId: device.orgId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err, c, { service: 'helperRoutes', orgId: device.orgId });
  }
  const capabilities: AssistCapabilitiesWire = {
    assistant: { state: assistantState },
    // Assist sends the device credential on /config, so this answers from the
    // device's per-person sign-in state too; the request routes still need
    // the per-person credential (routes/helper/requests.ts).
    requests: { state: assistRequestsDiscovery(device, partnerId, settings, c.get('helperPrincipal')) },
    firstTab: assistFirstTab(settings),
  };

  return c.json({
    ...capabilities,
    // Resolved by helperAuth (services/helperSettings — same resolver as the
    // agent heartbeat); helperAuth refuses a disabled device before this runs.
    enabled: c.get('helperEnabled') === true,
    permissionLevel,
    allowScreenCapture: true,
    sessionRetentionHours: 24,
    branding,
  });
});

// ============================================
// POST /screenshots — Upload helper screenshot
// ============================================

helperRoutes.post(
  '/screenshots',
  requireAssistant,
  zValidator('json', z.object({
    imageBase64: z.string().max(2_000_000),
    width: z.number().int().min(1).max(10000),
    height: z.number().int().min(1).max(10000),
    sessionId: z.string().guid().optional(),
    reason: z.string().max(200).optional(),
  })),
  async (c) => {
    const device = c.get('helperDevice');
    const { imageBase64, width, height, sessionId, reason } = c.req.valid('json');

    const redis = getRedis();
    if (redis) {
      const principal = c.get('helperPrincipal');
      const deviceKey = `helper_screenshot_rate:${device.id}`;
      const rateKey = principal ? `${deviceKey}:${principalRateLimitSuffix(principal.principalKey)}` : deviceKey;
      const rateCheck = await rateLimiter(
        redis,
        rateKey,
        HELPER_SCREENSHOT_RATE_LIMIT,
        HELPER_SCREENSHOT_RATE_WINDOW_SECONDS,
      );
      if (!rateCheck.allowed) {
        return c.json({ error: 'Rate limit exceeded. Please wait before uploading another screenshot.' }, 429);
      }
    }

    // An attached sessionId must be one the helper created; otherwise a local
    // user could plant images on a technician's device-bound session.
    if (sessionId) {
      const [session] = await db
        .select({ id: aiSessions.id })
        .from(aiSessions)
        .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.deviceId, device.id), ...helperOwnedSessionConditions(c.get('helperPrincipal')?.principalKey)))
        .limit(1);
      if (!session) {
        return c.json({ error: 'Session not found' }, 404);
      }
    }

    try {
      const stored = await storeScreenshot({
        deviceId: device.id,
        orgId: device.orgId,
        sessionId,
        imageBase64,
        width,
        height,
        capturedBy: 'helper',
        reason,
        retentionHours: 24,
      });

      return c.json({
        id: stored.id,
        storageKey: stored.storageKey,
        sizeBytes: stored.sizeBytes,
        expiresAt: stored.expiresAt,
      });
    } catch (err) {
      if (err instanceof ScreenshotTooLargeError) {
        return c.json({ error: 'Screenshot exceeds the maximum allowed size.' }, 413);
      }
      if (err instanceof ScreenshotQuotaExceededError) {
        return c.json({ error: 'Device screenshot storage quota exceeded. Wait for older screenshots to expire.' }, 429);
      }
      throw err;
    }
  },
);

// ============================================
// GET /chat/sessions — List sessions for this device
// ============================================

helperRoutes.get('/chat/sessions', async (c) => {
  const device = c.get('helperDevice');
  const principal = c.get('helperPrincipal');
  const helperUser = c.req.query('helperUser');

  const conditions = [eq(aiSessions.deviceId, device.id), ...helperOwnedSessionConditions(principal?.principalKey)];

  if (helperUser && !principal) {
    conditions.push(
      sql`${aiSessions.contextSnapshot}->>'helperUser' = ${helperUser}`,
    );
  }

  const sessions = await db
    .select({
      id: aiSessions.id,
      title: aiSessions.title,
      status: aiSessions.status,
      contextSnapshot: aiSessions.contextSnapshot,
      turnCount: aiSessions.turnCount,
      createdAt: aiSessions.createdAt,
      updatedAt: aiSessions.updatedAt,
    })
    .from(aiSessions)
    .where(and(...conditions))
    .orderBy(desc(aiSessions.updatedAt))
    .limit(50);

  return c.json(
    sessions.map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
      helperUser: principal ? principal.displayUsername : (s.contextSnapshot as Record<string, unknown> | null)?.helperUser ?? null,
      turnCount: s.turnCount,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    })),
  );
});

// ============================================
// GET /chat/sessions/:id/messages — Load messages for a session
// ============================================

helperRoutes.get('/chat/sessions/:id/messages', async (c) => {
  const device = c.get('helperDevice');
  const sessionId = c.req.param('id');

  // Verify the session belongs to this device
  const [session] = await db
    .select({ id: aiSessions.id })
    .from(aiSessions)
    .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.deviceId, device.id), ...helperOwnedSessionConditions(c.get('helperPrincipal')?.principalKey)))
    .limit(1);

  if (!session) {
    return c.json({ error: 'Session not found' }, 404);
  }

  const messages = await db
    .select({
      id: aiMessages.id,
      role: aiMessages.role,
      content: aiMessages.content,
      toolName: aiMessages.toolName,
      toolOutput: aiMessages.toolOutput,
      createdAt: aiMessages.createdAt,
    })
    .from(aiMessages)
    .where(eq(aiMessages.sessionId, sessionId))
    .orderBy(asc(aiMessages.createdAt));

  return c.json(messages);
});

// ============================================
// DELETE /chat/sessions/:id — Close session
// ============================================

helperRoutes.delete('/chat/sessions/:id', async (c) => {
  const device = c.get('helperDevice');
  const sessionId = c.req.param('id');

  const [session] = await db
    .select()
    .from(aiSessions)
    .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.deviceId, device.id), ...helperOwnedSessionConditions(c.get('helperPrincipal')?.principalKey)))
    .limit(1);

  if (!session) {
    return c.json({ error: 'Session not found' }, 404);
  }

  await db
    .update(aiSessions)
    .set({ status: 'closed', updatedAt: new Date() })
    .where(eq(aiSessions.id, sessionId));

  // Unblock and drain any parked client-declared tool calls before teardown.
  failPendingClientDeclaredForSession(sessionId);
  streamingSessionManager.remove(sessionId);

  return c.json({ success: true });
});

// ============================================
// POST /chat/sessions/:id/flag — Flag session for review
// ============================================

helperRoutes.post(
  '/chat/sessions/:id/flag',
  zValidator('json', z.object({ reason: z.string().max(1000).optional() })),
  async (c) => {
    const device = c.get('helperDevice');
    const sessionId = c.req.param('id');
    const { reason } = c.req.valid('json');

    const [session] = await db
      .select({ id: aiSessions.id })
      .from(aiSessions)
      .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.deviceId, device.id), ...helperOwnedSessionConditions(c.get('helperPrincipal')?.principalKey)))
      .limit(1);

    if (!session) {
      return c.json({ error: 'Session not found' }, 404);
    }

    await db
      .update(aiSessions)
      .set({ flaggedAt: new Date(), flagReason: reason ?? null, updatedAt: new Date() })
      .where(eq(aiSessions.id, sessionId));

    return c.json({ success: true });
  },
);
