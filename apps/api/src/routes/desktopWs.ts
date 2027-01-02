import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import type { WSContext } from 'hono/ws';
import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { remoteSessions, devices, users } from '../db/schema';
import { captureException } from '../services/sentry';
import {
  createViewerAccessToken,
  verifyViewerAccessToken,
  type ViewerTokenPayload,
} from '../services/jwt';
import {
  createLegacyViewerCompatibilityWsTicket,
  createWsTicket,
  consumeDesktopConnectCode,
  consumeWsTicket,
  getViewerAccessTokenExpirySeconds,
} from '../services/remoteSessionAuth';
import {
  logSessionAudit,
  buildRemoteSessionPromptPayload,
  createDesktopStartCommandId,
} from './remote/helpers';
import {
  CONSENT_UPGRADE_REQUIRED_CODE,
  CONSENT_UPGRADE_REQUIRED_MESSAGE,
  REMOTE_PROMPT_POLICY_UNAVAILABLE_CODE,
  REMOTE_PROMPT_POLICY_UNAVAILABLE_MESSAGE,
  RemoteSessionPromptPolicyError,
  requiresConsentCapableAgent,
} from './remote/consentGate';
import {
  assertDesktopStartIntentCurrent,
  boundConsentUnavailableBehavior,
  commitDesktopStartIntent,
  commitDesktopStreamStartIntent,
  formatDesktopGeneration,
  startIntentDenialCode,
  startIntentDenialMessage,
} from '../services/remoteDesktopStartIntent';
import { releaseDesktopStartInFlight } from '../services/desktopStartInFlight';
import { webrtcOfferSchema } from './remote/schemas';
import { resolveDesktopIcePlan } from './remote/desktopRelayPolicy';
import { sendCommandToAgent, sendDesktopIceCandidateToAgent } from './agentWs';
import { holdsLiveAgentSocket } from './liveAgentSocket';
import { apiSlotsConfigured } from '../services/apiSlots';
import { DesktopInputQueue, type DesktopInputLink } from './desktopInputQueue';
import { closeViewerForMove } from '../services/remoteSessionMove';
import { agentOnAnotherProcess, servedBySlot } from '../middleware/apiSlotRouting';
import { holdsTicketSocket } from './remoteTicketSocket';
import { recordTicketRefusal, type RemoteTicketOwner } from '../services/remoteTicketOwner';
import {
  agentIceCandidatesForViewer,
  submitViewerIceCandidate,
  viewerIceCandidateBodySchema,
} from '../services/remoteDesktopIceTrickle';
import { checkRemoteAccess, resolveDesktopSessionPolicy } from '../services/remoteAccessPolicy';
import {
  AGENT_UPGRADE_REQUIRED_CODE,
  AGENT_UPGRADE_REQUIRED_MESSAGE,
  prepareRevocationLeaseForStart,
  renewRevocationLease,
} from '../services/remoteRevocationLease';
import { getRedis } from '../services/redis';
import { rateLimiter } from '../services/rate-limit';
import { getTrustedClientIp } from '../services/clientIp';
import { classifyExchangeOrigin } from '../services/exchangeOrigin';
import {
  isViewerJtiRevoked,
  isViewerSessionRevoked,
  lookupViewerSessionRevocation,
  revokeViewerSession,
} from '../services/viewerTokenRevocation';
import { judgeLiveCheck, warnUnanswered, withLiveCheckTimeout } from '../services/remoteLiveCheck';
import { enforceExpiredDesktopReconnectHold, markDesktopViewerReconnectIntent } from '../services/desktopReconnectGrace';
import { createAuditLogAsync } from '../services/auditService';
import {
  bindRemoteConnection,
  installLocalRemoteConnection,
  holdsRemoteConnection,
  ownsSafeRemoteConnection,
  pongOverdue,
  remoteCheckTick,
  removeExactLocalRemoteConnection,
  renewExactRemoteConnectionLease,
  type RemoteConnectionIdentity,
  type RemoteConnectionLease,
} from '../services/remoteWsOwnership';
import {
  getRemoteWsSharedLeaseManager,
  REMOTE_WS_SHARED_LEASE_RENEW_EVERY_MS,
  type RemoteWsSharedLeaseClaim,
  type RemoteWsSharedLeaseManager,
} from '../services/remoteWsSharedLease';
import {
  finalizeDesktopSessionOnce,
  persistDesktopFinalizationIntent,
  releaseDesktopFinalizationIntent,
  type DesktopSessionFinalizationInput,
  type PersistedDesktopFinalizationIntent,
} from '../services/desktopSessionFinalization';
import { enqueueDesktopSessionFinalization } from '../jobs/desktopSessionFinalizationWorker';
import { ensureDesktopStreamStopped } from '../services/desktopSessionStop';
import { endRemoteSessionAsOperator } from '../services/remoteSessionOperatorEnd';
import {
  authorizeConsumedRemoteWsTicket,
  revalidateRemoteWsAuthorityBounded,
  authorizeLiveRemoteSessionAccess,
  type LiveRemoteSessionAuthorizationResult,
} from '../services/remoteWsAuthorization';
import { isViewerFailureDiagnosticRow } from '../services/viewerFailureDiagnostics';
import { consentDeniedMessage, viewerAnswerTimeoutMs } from './remote/consentTiming';
import { resolveDesktopStreamPrompt, type DesktopStreamPromptDecision } from '../services/desktopStreamPromptGate';
import {
  assertRemoteWsUpgradeRuntimeReady,
  getRemoteWsUpgradeConnection,
  requireRemoteWsUpgrade,
  type RemoteWsUpgradeContext,
} from '../services/remoteWsUpgrade';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { previewKeysForDevice } from '../services/partnerFeaturePreviews';
import {
  evaluateCapability,
  partnerIdForDevice,
  trustDenyBody,
  unresolvedPartnerDecision,
} from '../services/partnerTrust';

// Listed in every connect exchange answer, whatever is previewed. The display picker is generally
// available and has no maturity registry entry, but the installed viewers 0.132.x and 0.133.0 show
// it, ask for the display list and switch displays only when the answer's previewFeatures names
// this key. Without it they hide the picker (#15033). Later viewers do not read it. Remove it only
// when viewers 0.132.x and 0.133.0 are no longer supported.
const ALWAYS_LISTED_VIEWER_FEATURES = ['remote_multi_monitor'] as const;

// Zod validation for desktop user messages.
// Exported for desktopWs_inputSchema.test.ts, which asserts this enum covers
// every input kind the Viewer's sendInputFn (packages/remote-desktop-ui/src/
// components/DesktopViewer.tsx) can emit. Note WebRTC sessions inject input via the
// user helper's data channel and never reach this schema at all (this route
// only carries the WebSocket *fallback* transport) — but the agent's own
// command-relay handler for that fallback path, handleDesktopInput /
// desktopInputTypes in agent/internal/heartbeat/handlers_desktop.go, accepts
// the same event kinds, so this enum should stay a superset of that map.
export const desktopInputEvent = z.object({
  type: z.enum(['mousemove', 'mousedown', 'mouseup', 'keydown', 'keyup', 'wheel', 'click', 'dblclick', 'mouse_move', 'mouse_down', 'mouse_up', 'mouse_scroll', 'key_down', 'key_up', 'key_press']),
  x: z.number().min(-10000).max(100000).optional(),
  y: z.number().min(-10000).max(100000).optional(),
  button: z.union([z.string().max(20), z.number().int().min(0).max(4)]).optional(),
  key: z.string().max(50).optional(),
  modifiers: z.union([
    z.array(z.string().max(20)).max(4),
    z.object({
      ctrl: z.boolean().optional(),
      alt: z.boolean().optional(),
      shift: z.boolean().optional(),
      meta: z.boolean().optional(),
    }),
  ]).optional(),
  delta: z.number().optional(),
  deltaX: z.number().optional(),
  deltaY: z.number().optional(),
  code: z.string().max(50).optional(),
  // Viewer's Caps Lock state at the moment the event was produced (issue
  // #3595). Zod strips undeclared keys, so omitting this would silently drop
  // the field on the WebSocket fallback transport and leave those sessions
  // with the desynced-AlphaShift bug that WebRTC sessions no longer have.
  // Optional, never defaulted: an older Viewer sends nothing and the agent
  // keeps its previous behaviour.
  capsLock: z.boolean().optional(),
});

type DesktopInputEvent = z.infer<typeof desktopInputEvent>;

const desktopMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('input'), event: desktopInputEvent }),
  z.object({
    type: z.literal('config'),
    quality: z.number().int().min(1).max(100).optional(),
    scaleFactor: z.number().min(0.1).max(2).optional(),
    maxFps: z.number().int().min(1).max(60).optional(),
  }),
  z.object({ type: z.literal('ping') }),
]);

// Store active desktop sessions
interface DesktopSession extends RemoteConnectionLease {
  sharedOwner: RemoteWsSharedLeaseClaim;
  sharedLeases: RemoteWsSharedLeaseManager;
  agentId: string;
  userId: string;
  deviceId: string;
  orgId: string;
  startedAt: Date;
  pingInterval?: ReturnType<typeof setInterval>;
  leaseRenewalInterval?: ReturnType<typeof setInterval>;
  cleanupRetryTimeout?: ReturnType<typeof setTimeout>;
  lastPongAt: number;
  /** When the last ping went out; absent until the first one. */
  lastPingAt?: number;
  /** Input on its way to the agent, under the rate ceiling (E2, #15000). Dies with the session. */
  inputQueue?: DesktopInputQueue<DesktopInputEvent>;
  // E2: audit summary counters
  inputEvents: number;
  frameBytes: number;
  continuationAuthorized: boolean;
  liveAuthorizationInFlight: boolean;
  /** When a periodic check last got a positive answer; the start until then. */
  authorityConfirmedAt?: number;
  detachComplete: boolean;
  stopCommandId?: string;
  stopConfirmed: boolean;
  intentAcknowledged: boolean;
  finalizationInput?: DesktopSessionFinalizationInput;
  persistedIntent?: PersistedDesktopFinalizationIntent;
  // WebSocket-fallback start handshake. The start is bound to a one-off
  // command identity; nothing is forwarded to or from the viewer until the
  // agent's result for exactly that command accepted it
  // (settleDesktopStreamStart).
  streamStartCommandId?: string;
  streamAccepted?: boolean;
  /** Latest frame seen before the accept, delivered on accept. */
  pendingFrame?: ArrayBuffer;
  streamStartDeadline?: ReturnType<typeof setTimeout>;
  connectedDevice?: { hostname: string; osType: string };
}

const activeDesktopSessions = new Map<string, DesktopSession>();

// Store frame callbacks — called by agentWs when binary frames arrive
type DesktopFrameCallback = (data: Uint8Array) => void;
const desktopFrameCallbacks = new Map<string, DesktopFrameCallback>();

/** How long one periodic check waits for the revocation-lease recheck. */
const LEASE_RECHECK_TIMEOUT_MS = 5_000;

// Server-side ping/pong constants for stale connection detection
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
// Margin past the viewer's answer budget (viewerAnswerTimeoutMs) before an
// unanswered stream start is abandoned: covers the agent's start-fence resync
// (bounded at 4 s) and capture setup.
const STREAM_START_MARGIN_MS = 10_000;
const DESKTOP_CLEANUP_RETRY_MS = 1_000;

// E1: Redis-backed sliding window rate limiter for user WS upgrades.
// Decision: fail closed on Redis outage (matches `rateLimiter` helper default).
// Rationale: viewer/operator-initiated WS — users can retry; an open door
// during a Redis blip is a bigger risk than a temporary 4029.
const USER_WS_RATE_LIMIT = 10;
const USER_WS_RATE_WINDOW_SECONDS = 60;

async function isUserDesktopWsRateLimited(userId: string): Promise<boolean> {
  const redis = getRedis();
  const result = await rateLimiter(
    redis,
    `desktopws:conn:${userId}`,
    USER_WS_RATE_LIMIT,
    USER_WS_RATE_WINDOW_SECONDS
  );
  return !result.allowed;
}

async function revokeDesktopViewerSession(sessionId: string): Promise<void> {
  try {
    await revokeViewerSession(sessionId);
  } catch (error) {
    console.error(`[DesktopWs] Failed to revoke viewer tokens for session ${sessionId}:`, error);
  }
}

const desktopConnectExchangeSchema = z.object({
  sessionId: z.string().min(1),
  code: z.string().min(1)
});

const desktopSessionIdParamSchema = z.object({
  id: z.string().guid()
});

type ViewerAccessResult =
  | {
      valid: true;
      session: typeof remoteSessions.$inferSelect;
      device: typeof devices.$inferSelect;
      user: Pick<typeof users.$inferSelect, 'id' | 'email' | 'status'>;
      viewerToken: ViewerTokenPayload;
    }
  | {
      valid: false;
      status: 400 | 401 | 403 | 404 | 503;
      error: string;
    };

function viewerAuthorizationDenial(
  denied: Extract<LiveRemoteSessionAuthorizationResult, { ok: false }>,
): Extract<ViewerAccessResult, { valid: false }> {
  switch (denied.reason) {
    case 'user_inactive':
      return { valid: false, status: 403, error: 'User not found or inactive' };
    case 'session_missing':
      return { valid: false, status: 404, error: 'Session not found' };
    case 'session_inactive':
      return { valid: false, status: 401, error: 'Session ended' };
    case 'session_not_owned':
      return { valid: false, status: 403, error: 'Viewer token does not match session owner' };
    case 'site_denied':
      return { valid: false, status: 403, error: 'Access to this site denied' };
    case 'permission_denied':
      return { valid: false, status: 403, error: 'Remote access permission denied' };
    case 'device_offline':
      return { valid: false, status: 503, error: 'Device is not online' };
    case 'policy_denied':
      return { valid: false, status: 403, error: 'Remote desktop is disabled by policy' };
    default:
      return { valid: false, status: 503, error: 'Unable to verify current remote access' };
  }
}

function connectExchangeAuthorizationDenial(
  denied: Extract<LiveRemoteSessionAuthorizationResult, { ok: false }>,
): { status: 400 | 401 | 403 | 503; error: string } {
  switch (denied.reason) {
    case 'session_missing':
    case 'session_not_owned':
    case 'user_inactive':
    case 'credential_revoked':
      return { status: 401, error: 'Invalid or expired connect code' };
    case 'session_inactive':
      return { status: 400, error: 'Session is not available for connection' };
    case 'site_denied':
      return { status: 403, error: 'Access to this site denied' };
    case 'permission_denied':
      return { status: 403, error: 'Remote access permission denied' };
    case 'policy_denied':
      return { status: 403, error: 'Remote desktop is disabled by policy' };
    default:
      return { status: 503, error: 'Unable to verify current remote access' };
  }
}

async function validateViewerSessionAccess(
  authorizationHeader: string | undefined,
  sessionId: string,
  prevalidatedViewerToken?: ViewerTokenPayload,
  accessMode: 'live' | 'failure-diagnostics' | 'end' = 'live',
): Promise<ViewerAccessResult> {
  if (!authorizationHeader?.startsWith('Bearer ')) {
    return { valid: false, status: 401, error: 'Missing viewer token' };
  }

  const token = authorizationHeader.slice(7);
  const payload = prevalidatedViewerToken ?? await verifyViewerAccessToken(token);
  if (!payload) {
    return { valid: false, status: 401, error: 'Invalid or expired viewer token' };
  }

  if (await isViewerJtiRevoked(payload.jti)) {
    return { valid: false, status: 401, error: 'Viewer token revoked' };
  }

  const sessionRevoked = await isViewerSessionRevoked(payload.sessionId);
  if (sessionRevoked && accessMode !== 'failure-diagnostics') {
    return { valid: false, status: 401, error: 'Session closed' };
  }

  if (payload.sessionId !== sessionId) {
    return { valid: false, status: 403, error: 'Viewer token does not match session' };
  }

  // Viewer auth bypasses JWT middleware. Reuse the same live authorization
  // primitive as direct WebSocket admission so membership, selected-org reach,
  // site scope, role grants, device state and remote policy are all refreshed.
  const live = await authorizeLiveRemoteSessionAccess({
    sessionId,
    sessionType: 'desktop',
    userId: payload.sub,
  }, accessMode);
  if (!live.ok) {
    if (sessionRevoked && live.reason === 'session_inactive') {
      return { valid: false, status: 401, error: 'Session closed' };
    }
    return viewerAuthorizationDenial(live);
  }
  const readingFailure = accessMode === 'failure-diagnostics' &&
    isViewerFailureDiagnosticRow(live.session.status, live.session.errorMessage);
  if (sessionRevoked && !readingFailure) {
    return { valid: false, status: 401, error: 'Session closed' };
  }
  if (live.user.email !== payload.email) {
    return { valid: false, status: 403, error: 'Viewer token does not match session owner' };
  }
  if (accessMode !== 'failure-diagnostics') {
    // #10542: a peer drop during a viewer reconnect holds the session's end
    // for a short grace. Once that deadline has passed, end the session here
    // before this token is served again, on whichever instance gets the
    // request, so a hold whose timer was lost cannot leave the token live.
    const session = live.session as typeof remoteSessions.$inferSelect;
    const hold = await enforceExpiredDesktopReconnectHold({
      id: session.id,
      deviceId: session.deviceId,
      desktopStartGeneration: BigInt(session.desktopStartGeneration ?? 0),
    });
    if (hold === 'ended') {
      return { valid: false, status: 401, error: 'Session closed' };
    }
    if (hold === 'unavailable') {
      return { valid: false, status: 503, error: 'Unable to verify current remote access' };
    }
  }
  return {
    valid: true,
    session: live.session as typeof remoteSessions.$inferSelect,
    device: live.device,
    user: live.user,
    viewerToken: payload,
  };
}

/**
 * Validate one-time WS ticket and desktop session access
 */
async function validateDesktopAccess(
  sessionId: string,
  ticket: string | undefined,
  caller: { ip: string; userAgent: string }
): Promise<{ valid: boolean; error?: string; session?: typeof remoteSessions.$inferSelect; device?: typeof devices.$inferSelect; userId?: string; owner?: RemoteTicketOwner }> {
  if (!ticket) {
    return { valid: false, error: 'Missing connection ticket' };
  }

  const consumed = await consumeWsTicket(ticket, caller);
  if (!consumed.ok) {
    void createAuditLogAsync({
      actorType: 'system',
      actorId: '00000000-0000-0000-0000-000000000000',
      action: 'ws.ticket.rejected',
      resourceType: 'ws_ticket',
      resourceName: ticket.slice(0, 8),
      details: { reason: consumed.reason, sessionType: 'desktop', sessionId },
      ipAddress: caller.ip,
      userAgent: caller.userAgent,
      result: 'denied',
    });
    return { valid: false, error: 'Invalid or expired connection ticket' };
  }

  if (consumed.sessionId !== sessionId || consumed.sessionType !== 'desktop') {
    return { valid: false, error: 'Connection ticket does not match desktop session' };
  }
  const ticketRecord = consumed;

  // WS ticket auth bypasses JWT middleware so no RLS context is set.
  // Use system scope — the ticket already verified ownership.
  return withSystemDbAccessContext(async () => {
    const [user] = await db
      .select({ id: users.id, status: users.status })
      .from(users)
      .where(eq(users.id, ticketRecord.userId))
      .limit(1);

    if (!user || user.status !== 'active') {
      return { valid: false, error: 'User not found or inactive' };
    }

    const [result] = await db
      .select({
        session: remoteSessions,
        device: devices
      })
      .from(remoteSessions)
      .innerJoin(devices, eq(remoteSessions.deviceId, devices.id))
      .where(eq(remoteSessions.id, sessionId))
      .limit(1);

    if (!result) {
      return { valid: false, error: 'Session not found' };
    }

    const { session, device } = result;

    if (session.type !== 'desktop') {
      return { valid: false, error: 'Session is not a desktop session' };
    }

    if (session.userId !== user.id) {
      return { valid: false, error: 'Session does not belong to this user' };
    }

    if (!['pending', 'connecting', 'active'].includes(session.status)) {
      return { valid: false, error: `Session is ${session.status}` };
    }

    if (device.status !== 'online') {
      return { valid: false, error: 'Device is not online' };
    }

    // Remote access policy enforcement (defense-in-depth)
    const policyCheck = await checkRemoteAccess(device.id, 'webrtcDesktop');
    if (!policyCheck.allowed) {
      return { valid: false, error: policyCheck.reason ?? 'Remote desktop disabled by policy' };
    }

    return { valid: true, session, device, userId: user.id, owner: ticketRecord.version === 3 ? ticketRecord.owner : undefined };
  });
}

/**
 * Handle a desktop frame from the agent (binary JPEG data).
 * Called by the agentWs binary fast-path.
 */
export function handleDesktopFrame(sessionId: string, data: Uint8Array): void {
  const callback = desktopFrameCallbacks.get(sessionId);
  if (callback) {
    callback(data);
  }
}

/**
 * Register a callback for desktop frames
 */
export function registerDesktopFrameCallback(sessionId: string, callback: DesktopFrameCallback): void {
  desktopFrameCallbacks.set(sessionId, callback);
}

/**
 * Unregister desktop frame callback
 */
export function unregisterDesktopFrameCallback(sessionId: string): void {
  desktopFrameCallbacks.delete(sessionId);
}

function exactDesktopIdentity(
  session: DesktopSession,
  identity: RemoteConnectionIdentity,
): boolean {
  return (
    session.connectionId === identity.connectionId
    && session.generation === identity.generation
    && session.instanceId === identity.instanceId
    && session.leaseToken === identity.leaseToken
  );
}

function detachExactDesktopSession(
  sessionId: string,
  session: DesktopSession,
  reason: 'client_close' | 'socket_error' | 'pong_timeout' | 'revoked' | 'setup_failed',
): void {
  if (session.detachComplete) return;
  if (session.pingInterval) clearInterval(session.pingInterval);
  if (session.leaseRenewalInterval) clearInterval(session.leaseRenewalInterval);
  if (session.streamStartDeadline) clearTimeout(session.streamStartDeadline);
  const current = activeDesktopSessions.get(sessionId);
  if (current !== session || !exactDesktopIdentity(current, session)) return;
  unregisterDesktopFrameCallback(sessionId);
  session.detachComplete = true;
  try {
    if (reason === 'revoked') {
      session.userWs?.close(4003, 'Session revoked');
    } else if (reason === 'pong_timeout') {
      session.userWs?.close(4008, 'Pong timeout');
    } else if (reason === 'socket_error') {
      session.userWs?.close(1011, 'Desktop session closing');
    }
  } catch {
    // The exact socket may already be closing. Forwarding and callbacks are
    // inert regardless, and durable stop/finalization must still continue.
  }
}

export function closeDesktopSessionLifecycle(
  sessionId: string,
  options: {
    expectedWs: WSContext;
    connection: RemoteConnectionIdentity;
    reason: 'client_close' | 'socket_error' | 'pong_timeout' | 'revoked' | 'setup_failed';
    terminalStatus: 'disconnected' | 'failed';
    notifyAgent: boolean;
  },
): Promise<void> {
  const session = activeDesktopSessions.get(sessionId);
  if (
    !session
    || session.userWs !== options.expectedWs
    || !exactDesktopIdentity(session, options.connection)
  ) {
    return Promise.resolve();
  }
  if (session.cleanupPromise) return session.cleanupPromise;
  if (session.cleanupRetryTimeout) {
    clearTimeout(session.cleanupRetryTimeout);
    session.cleanupRetryTimeout = undefined;
  }

  // Everything below this point is synchronous through promise publication.
  // No callback can forward after observing closing/deadline zero.
  session.state = 'closing';
  session.safeForwardingUntilMonotonicMs = 0;
  session.pendingFrame = undefined;
  session.inputQueue?.clear();
  if (session.pingInterval) clearInterval(session.pingInterval);
  if (session.leaseRenewalInterval) clearInterval(session.leaseRenewalInterval);
  if (session.streamStartDeadline) clearTimeout(session.streamStartDeadline);
  const endedAt = new Date();
  const finalizationInput: DesktopSessionFinalizationInput =
    session.finalizationInput ?? Object.freeze({
      version: 1,
      finalizationId: randomUUID(),
      sessionId,
      connection: Object.freeze({ ...options.connection }),
      orgId: session.orgId,
      userId: session.userId,
      deviceId: session.deviceId,
      reason: options.reason,
      terminalStatus: options.terminalStatus,
      endedAt: endedAt.toISOString(),
      startedAt: session.startedAt.toISOString(),
      inputEvents: Math.max(0, session.inputEvents),
      frameBytes: Math.max(0, session.frameBytes),
    });
  session.finalizationInput = finalizationInput;
  session.stopCommandId = finalizationInput.finalizationId;

  const cleanupAttempt = (async () => {
    const closeProof = await session.sharedLeases.beginClose(session.sharedOwner);
    if (!closeProof.ok && closeProof.reason === 'owner_mismatch') {
      // A replacement owns Redis. Only detach this exact stale local socket.
      detachExactDesktopSession(sessionId, session, options.reason);
      removeExactLocalRemoteConnection(activeDesktopSessions, sessionId, options.connection);
      return;
    }

    if (!closeProof.ok) {
      // Safety beats bookkeeping on coordination loss: detach and issue the
      // stable stop, but never finalize or release without persisted intent.
      detachExactDesktopSession(sessionId, session, options.reason);
      await ensureDesktopStreamStopped(finalizationInput).catch((error) => {
        console.error('[DesktopWs] safety stop attempt failed', {
          sessionId: sessionId.slice(0, 12),
          reason: error instanceof Error ? error.message : 'unknown',
        });
      });
      throw new Error('desktop close ownership proof unavailable');
    }

    let persisted: PersistedDesktopFinalizationIntent;
    try {
      persisted = await persistDesktopFinalizationIntent({
        finalization: finalizationInput,
        sharedOwner: session.sharedOwner,
        sharedLeases: session.sharedLeases,
      });
      session.persistedIntent = persisted;
      session.intentAcknowledged = true;
    } catch (error) {
      detachExactDesktopSession(sessionId, session, options.reason);
      await ensureDesktopStreamStopped(finalizationInput).catch(() => undefined);
      throw error;
    }

    // DELETE-LAST: callback/socket detachment follows acknowledged write-ahead.
    detachExactDesktopSession(sessionId, session, options.reason);

    try {
      const result = await finalizeDesktopSessionOnce(finalizationInput);
      if (result === 'finalized' || result === 'already_finalized') {
        session.stopConfirmed = true;
        const releasedIntent = await session.sharedLeases.releaseDesktopFinalizationIntent(
          sessionId,
          finalizationInput.finalizationId,
          persisted.canonicalPayload,
        );
        if (!releasedIntent) throw new Error('desktop finalization intent release failed');
        if (activeDesktopSessions.get(sessionId) === session) {
          removeExactLocalRemoteConnection(activeDesktopSessions, sessionId, options.connection);
        }
        await session.sharedLeases.release(session.sharedOwner);
        return;
      }
      throw new Error('desktop finalization stop pending');
    } catch (inlineError) {
      try {
        await enqueueDesktopSessionFinalization({
          sessionId,
          finalizationId: finalizationInput.finalizationId,
        });
      } catch {
        // Retain the exact inert owner + intent. A matching retry reuses this
        // cleanup promise/identity; no unconditional finally releases it.
        throw inlineError;
      }
      if (activeDesktopSessions.get(sessionId) === session) {
        removeExactLocalRemoteConnection(activeDesktopSessions, sessionId, options.connection);
      }
      await session.sharedLeases.release(session.sharedOwner);
    }
  })();
  const cleanup = cleanupAttempt.catch((error) => {
    // All concurrent callers shared this attempt. Once it fails, the same
    // inert owner can retry with the frozen payload and stable stop identity.
    if (activeDesktopSessions.get(sessionId) === session) {
      session.cleanupPromise = undefined;
      session.cleanupRetryTimeout = setTimeout(() => {
        session.cleanupRetryTimeout = undefined;
        void closeDesktopSessionLifecycle(sessionId, options).catch(() => {
          // The lifecycle schedules the next exact retry while the same inert
          // closing entry remains installed.
        });
      }, DESKTOP_CLEANUP_RETRY_MS);
    }
    throw error;
  });
  session.cleanupPromise = cleanup;
  return cleanup;
}

function reportRetainedDesktopCleanup(
  sessionId: string,
  trigger:
    | 'pong_timeout'
    | 'revoked'
    | 'revocation_check_failed'
    | 'lease_renewal'
    | 'start_not_streaming'
    | 'stop_requested'
    | 'agent_moved'
    | 'client_close'
    | 'socket_error',
  error?: unknown,
): void {
  console.error('[DesktopWs] cleanup retained for durable recovery', {
    sessionId: sessionId.slice(0, 12),
    trigger,
    ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
  });
  // Nobody awaits these: before they were caught, their rejection reached error
  // tracking as an unhandled one, and must still (#14399 item 8). Once per
  // failure: the move and both socket handlers share one cleanup and its
  // rejection (item 4).
  if (error !== undefined && UNAWAITED_CLEANUP_TRIGGERS.has(trigger) && firstReportOf(error)) {
    captureException(error instanceof Error ? error : new Error(String(error)));
  }
}

const UNAWAITED_CLEANUP_TRIGGERS: ReadonlySet<string> = new Set(['client_close', 'socket_error', 'agent_moved']);
/** Cleanup failures already sent to error tracking; a WeakSet, so it holds none of them. */
const reportedCleanupFailures = new WeakSet<object>();

/** True the first time a failure is seen. One that is not an object cannot be told apart, and is reported. */
function firstReportOf(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return true;
  if (reportedCleanupFailures.has(error)) return false;
  reportedCleanupFailures.add(error);
  return true;
}

async function validateDesktopUpgradeContext(
  context: RemoteWsUpgradeContext,
): Promise<Awaited<ReturnType<typeof validateDesktopAccess>>> {
  const result = context.authorizationPhase === 'complete'
    ? { ok: true as const, context: context.authorization }
    : await authorizeConsumedRemoteWsTicket(context.ticket);
  if (!result.ok) return { valid: false, error: result.reason };
  const authorization = result.context;
  return {
    valid: true,
    userId: authorization.userId,
    owner: authorization.owner,
    session: {
      id: authorization.sessionId,
      type: 'desktop',
      userId: authorization.userId,
      deviceId: authorization.deviceId,
      orgId: authorization.orgId,
      status: 'pending',
    } as typeof remoteSessions.$inferSelect,
    device: {
      id: authorization.deviceId,
      orgId: authorization.orgId,
      siteId: authorization.siteId,
      agentId: authorization.agentId,
      hostname: authorization.deviceHostname ?? '',
      osType: authorization.deviceOsType ?? '',
      status: 'online',
    } as typeof devices.$inferSelect,
  };
}

/**
 * Create WebSocket handlers for desktop session
 */
function createDesktopWsHandlers(
  sessionId: string,
  ticket: string | undefined,
  caller: { ip: string; userAgent: string },
  sharedLeases: RemoteWsSharedLeaseManager,
  upgradeContext?: RemoteWsUpgradeContext,
) {
  let validationResult: Awaited<ReturnType<typeof validateDesktopAccess>> | null = null;
  let connectionIdentity: RemoteConnectionIdentity | null = null;
  const validationPromise = (
    upgradeContext
      ? validateDesktopUpgradeContext(upgradeContext)
      : validateDesktopAccess(sessionId, ticket, caller)
  ).then(result => {
    validationResult = result;
  });
  const releaseOpeningReservation = async () => {
    if (!upgradeContext) return;
    removeExactLocalRemoteConnection(
      activeDesktopSessions,
      sessionId,
      getRemoteWsUpgradeConnection(upgradeContext),
    );
    upgradeContext.sharedClaim.safeForwardingUntilMonotonicMs = 0;
    await sharedLeases.release(upgradeContext.sharedClaim);
  };

  return {
    onOpen: async (_event: unknown, ws: WSContext) => {
      // E3: track validation/setup progress so the catch block can clean up
      // any partial state (session entry, frame callback, ping interval, DB row).
      let validated = false;
      let pingInterval: ReturnType<typeof setInterval> | null = null;
      let sessionStored = false;
      let frameCallbackRegistered = false;

      try {
        console.log(`Desktop WebSocket onOpen for session ${sessionId}`);
        await validationPromise;

        if (!validationResult || !validationResult.valid) {
          await releaseOpeningReservation();
          console.warn(`Desktop WebSocket rejected for session ${sessionId}: ${validationResult?.error}`);
          ws.send(JSON.stringify({
            type: 'error',
            code: 'AUTH_FAILED',
            message: validationResult?.error || 'Authentication failed'
          }));
          ws.close(4001, 'Authentication failed');
          return;
        }

        const { session, device, userId, owner } = validationResult;
        if (!session || !device || !userId) {
          await releaseOpeningReservation();
          ws.close(4001, 'Invalid session data');
          return;
        }

        // The agent may have reconnected since the ticket was redeemed. Answered
        // like any refused ticket: the viewer mints another (#13656 W3a1).
        if (owner && !holdsTicketSocket(owner, device.agentId)) {
          recordTicketRefusal('generation_mismatch');
          await releaseOpeningReservation();
          ws.send(JSON.stringify({
            type: 'error',
            code: 'AUTH_FAILED',
            message: 'Invalid or expired connection ticket'
          }));
          ws.close(4001, 'Authentication failed');
          return;
        }

        if (!holdsLiveAgentSocket(device.agentId, owner?.connectionToken)) {
          await releaseOpeningReservation();
          ws.send(JSON.stringify({
            type: 'error',
            code: 'AGENT_OFFLINE',
            message: 'Agent is not connected via WebSocket'
          }));
          ws.close(4002, 'Agent offline');
          return;
        }

        // E1: Redis-backed rate limit user WS connections (fail-closed)
        if (!upgradeContext && await isUserDesktopWsRateLimited(userId)) {
          console.warn(`Desktop WebSocket rate limited for user ${userId}`);
          ws.send(JSON.stringify({
            type: 'error',
            code: 'RATE_LIMITED',
            message: 'Too many connection attempts'
          }));
          ws.close(4029, 'Rate limited');
          return;
        }

        const acquired = upgradeContext
          ? { ok: true as const, claim: upgradeContext.sharedClaim }
          : await sharedLeases.acquire('desktop', sessionId);
        if (!acquired.ok) {
          ws.close(
            acquired.reason === 'already_owned'
              || acquired.reason === 'desktop_finalizing'
              || acquired.reason === 'desktop_orphan_recovery'
              ? 4009
              : 1011,
            'Desktop session unavailable',
          );
          return;
        }

        // All validation and shared acquisition passed — safe to touch DB
        // state for this exact connection generation.
        validated = true;

        const now = Date.now();
        const existingReservation = upgradeContext
          ? activeDesktopSessions.get(sessionId)
          : undefined;
        if (existingReservation && upgradeContext) {
          Object.assign(existingReservation, {
            agentId: device.agentId,
            userId,
            deviceId: device.id,
            orgId: device.orgId,
            startedAt: new Date(),
            lastPongAt: now,
            continuationAuthorized: true,
            liveAuthorizationInFlight: false,
          });
        }
        const installed = upgradeContext
          ? (
              existingReservation
              && existingReservation.connectionId === acquired.claim.connectionId
              && existingReservation.generation === acquired.claim.generation
              && existingReservation.instanceId === acquired.claim.instanceId
              && existingReservation.leaseToken === acquired.claim.leaseToken
                ? { ok: true as const }
                : { ok: false as const, reason: 'already_owned' as const }
            )
          : installLocalRemoteConnection(
              activeDesktopSessions,
              sessionId,
              acquired.claim,
              (claim): DesktopSession => ({
                ...claim,
                state: 'opening',
                userWs: null,
                sharedOwner: claim,
                sharedLeases,
                agentId: device.agentId,
                userId,
                deviceId: device.id,
                orgId: device.orgId,
                startedAt: new Date(),
                lastPongAt: now,
                inputEvents: 0,
                frameBytes: 0,
                continuationAuthorized: true,
                liveAuthorizationInFlight: false,
                detachComplete: false,
                stopConfirmed: false,
                intentAcknowledged: false,
              }),
            );
        if (!installed.ok) {
          await sharedLeases.release(acquired.claim);
          ws.close(4009, 'Desktop session already owned');
          return;
        }
        connectionIdentity = {
          connectionId: acquired.claim.connectionId,
          generation: acquired.claim.generation,
          instanceId: acquired.claim.instanceId,
          leaseToken: acquired.claim.leaseToken,
        };
        if (!bindRemoteConnection(
          activeDesktopSessions,
          sessionId,
          connectionIdentity,
          ws,
        )) {
          removeExactLocalRemoteConnection(activeDesktopSessions, sessionId, connectionIdentity);
          await sharedLeases.release(acquired.claim);
          ws.close(1011, 'Desktop session binding failed');
          return;
        }
        sessionStored = true;
        const boundSession = activeDesktopSessions.get(sessionId);
        if (!boundSession) {
          throw new Error('desktop connection missing after bind');
        }
        const boundIdentity = connectionIdentity;
        boundSession.leaseRenewalInterval = setInterval(() => {
          void renewExactRemoteConnectionLease(
            activeDesktopSessions,
            sessionId,
            boundIdentity,
            ws,
            () => sharedLeases.renew(boundSession.sharedOwner),
          ).then((renewed) => {
            if (!renewed) {
              void closeDesktopSessionLifecycle(sessionId, {
                expectedWs: ws,
                connection: boundIdentity,
                reason: 'socket_error',
                terminalStatus: 'failed',
                notifyAgent: true,
              }).catch(() => {
                reportRetainedDesktopCleanup(sessionId, 'lease_renewal');
              });
            }
          });
        }, REMOTE_WS_SHARED_LEASE_RENEW_EVERY_MS);

        // Register frame callback — relay binary JPEG frames directly to viewer
        registerDesktopFrameCallback(sessionId, (data: Uint8Array) => {
          try {
            // Copy into a fresh ArrayBuffer to satisfy WSContext.send() type
            const buf = new ArrayBuffer(data.byteLength);
            new Uint8Array(buf).set(data);
            const sess = activeDesktopSessions.get(sessionId);
            if (
              sess
              && sess.continuationAuthorized
              && connectionIdentity
              && ownsSafeRemoteConnection(
                activeDesktopSessions,
                sessionId,
                connectionIdentity,
                ws,
              )
            ) {
              if (!sess.streamAccepted) {
                // Not accepted yet: hold only the latest frame. Unchanged
                // frames are not re-sent by the agent, so dropping it would
                // leave a still desktop blank after the accept.
                sess.pendingFrame = buf;
                return;
              }
              sess.frameBytes += data.byteLength;
              ws.send(buf);
            }
          } catch (error) {
            console.error(`Failed to send desktop frame to session ${sessionId}:`, error);
          }
        });
        frameCallbackRegistered = true;

        if (!ownsSafeRemoteConnection(
          activeDesktopSessions,
          sessionId,
          boundIdentity,
          ws,
        )) {
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          return;
        }

        // Consent/notification prompt config, resolved exactly as the two
        // WebRTC start paths resolve it (buildRemoteSessionPromptPayload).
        // This transport previously started streaming with no prompt block
        // at all, so the agent's consent gate (which every start path relies
        // on — the viewer is untrusted) had nothing to gate on and streamed
        // unconditionally regardless of the device's consent/notify policy.
        // The capability is read from the device row by the gate: on the
        // upgrade path `device` is built from the authorization context and
        // carries identity only.
        let streamPromptDecision: DesktopStreamPromptDecision;
        try {
          streamPromptDecision = await resolveDesktopStreamPrompt(device, userId);
        } catch (error) {
          if (!(error instanceof RemoteSessionPromptPolicyError)) throw error;
          // An unreadable prompt policy refuses the start, exactly as the
          // WebRTC offer routes do.
          ws.send(JSON.stringify({
            type: 'error',
            code: REMOTE_PROMPT_POLICY_UNAVAILABLE_CODE,
            message: REMOTE_PROMPT_POLICY_UNAVAILABLE_MESSAGE,
          }));
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          ws.close(4003, 'Remote access prompt policy unavailable');
          return;
        }

        // Fail closed on capability, not silently on the wire: an agent build
        // that predates the consent-gate feature parses `cmd.Payload` into a
        // known struct and simply drops an unfamiliar `prompt` key (Go's JSON
        // unmarshal semantics), then streams unconditionally — so when the
        // resolved policy requires a consent dialog or an on-screen notice
        // (streamPrompt is set; `off` ships no prompt block and needs no
        // gate), refuse the start outright rather than dispatch a prompt the
        // agent will not honor. Unattended devices are unaffected.
        if (!streamPromptDecision.ok) {
          ws.send(JSON.stringify({
            type: 'error',
            code: CONSENT_UPGRADE_REQUIRED_CODE,
            message: 'This device\'s remote desktop policy requires an on-screen consent or '
              + 'notification prompt, but its agent build does not yet support it. Update the '
              + 'agent on this device, then try again.',
          }));
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          ws.close(4003, 'Agent update required for consent prompt');
          return;
        }
        const streamPrompt = streamPromptDecision.prompt;

        // The policy's wallpaper choice rides this start too.
        const { blankWallpaper } = await withSystemDbAccessContext(() =>
          resolveDesktopSessionPolicy(device.id)
        );

        // Update only a still-open row, under the same row-locked start-intent
        // commit the WebRTC paths use. A prior owner may have made
        // the row terminal after validation but before this exact lease was
        // bound, and the generation orders this start against that decision.
        const streamStartCommandId = createDesktopStartCommandId(sessionId);
        const streamPromptMode = streamPrompt?.mode === 'consent' || streamPrompt?.mode === 'notify'
          ? streamPrompt.mode
          : 'off';
        const streamIntent = await withSystemDbAccessContext(() =>
          commitDesktopStreamStartIntent({
            sessionId,
            startCommandId: streamStartCommandId,
            promptMode: streamPromptMode,
            // #6819: bound so an unsolicited-consent acceptance can be checked
            // against what this start allowed.
            consentUnavailableBehavior: boundConsentUnavailableBehavior(streamPrompt),
          })
        );
        // A denial is told to the viewer, with the reason, exactly as the lease
        // and re-read failures below are. Dropping the socket without a frame
        // is indistinguishable from a network blip, and the viewer then has
        // nothing to render and nothing to branch on.
        if (!streamIntent.ok) {
          ws.send(JSON.stringify({
            type: 'error',
            code: startIntentDenialCode(streamIntent.reason),
            message: startIntentDenialMessage(streamIntent.reason),
          }));
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          ws.close(4003, 'Session not startable');
          return;
        }

        if (!ownsSafeRemoteConnection(
          activeDesktopSessions,
          sessionId,
          boundIdentity,
          ws,
        )) {
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          return;
        }

        // Fail-closed revocation lease, exactly as on the two WebRTC start
        // paths. The WebSocket fallback transport streams frames and injects
        // input just as a WebRTC session does, so it must be just as revokable.
        const streamLease = await prepareRevocationLeaseForStart(sessionId);
        if (!streamLease.ok) {
          ws.send(JSON.stringify({
            type: 'error',
            code: streamLease.reason === 'agent_upgrade_required'
              ? 'AGENT_UPGRADE_REQUIRED'
              : 'LEASE_UNAVAILABLE',
            message: streamLease.reason === 'agent_upgrade_required'
              ? AGENT_UPGRADE_REQUIRED_MESSAGE
              : 'Unable to authorize this remote session right now. Please try again.',
          }));
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          ws.close(4003, streamLease.reason === 'agent_upgrade_required'
            ? 'Agent update required'
            : 'Lease unavailable');
          return;
        }

        // Send desktop_stream_start command to agent
        const startCommand = {
          id: streamStartCommandId,
          type: 'desktop_stream_start',
          payload: {
            sessionId,
            startGeneration: formatDesktopGeneration(streamIntent.generation),
            quality: 60,
            scaleFactor: 1.0,
            maxFps: 15,
            blankWallpaper,
            revocationLease: streamLease.lease,
            ...(streamPrompt ? { prompt: streamPrompt } : {})
          }
        };

        // Pre-publication re-read — the twin of the check on both /offer routes.
        const streamStillCurrent = await withSystemDbAccessContext(() =>
          assertDesktopStartIntentCurrent(sessionId, streamIntent.generation)
        );
        if (!streamStillCurrent.ok) {
          ws.send(JSON.stringify({
            type: 'error',
            code: startIntentDenialCode(streamStillCurrent.reason),
            message: startIntentDenialMessage(streamStillCurrent.reason),
          }));
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          ws.close(4003, 'Session superseded');
          return;
        }

        if (!ownsSafeRemoteConnection(
          activeDesktopSessions,
          sessionId,
          boundIdentity,
          ws,
        )) {
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          return;
        }
        boundSession.streamStartCommandId = streamStartCommandId;
        boundSession.streamAccepted = false;
        boundSession.connectedDevice = { hostname: device.hostname, osType: device.osType };
        const sent = sendCommandToAgent(device.agentId, startCommand);
        if (!sent && endedByMove(device.agentId, sessionId)) return;
        if (!sent) {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'AGENT_SEND_FAILED',
            message: 'Failed to send start command to agent'
          }));
          if (connectionIdentity) {
            await closeDesktopSessionLifecycle(sessionId, {
              expectedWs: ws,
              connection: connectionIdentity,
              reason: 'setup_failed',
              terminalStatus: 'failed',
              notifyAgent: true,
            });
          }
          ws.close(4003, 'Agent send failed');
          return;
        }

        if (!ownsSafeRemoteConnection(
          activeDesktopSessions,
          sessionId,
          boundIdentity,
          ws,
        )) {
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: boundIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          });
          return;
        }

        // The viewer is told 'connected' only when the agent accepts this
        // exact start (settleDesktopStreamStart) — after its consent prompt,
        // where one applies. Bound the wait: an answer that never comes (the
        // agent went away, or answered on another instance) must not leave the
        // viewer waiting forever.
        boundSession.streamStartDeadline = setTimeout(() => {
          const current = activeDesktopSessions.get(sessionId);
          if (!current || current !== boundSession || current.streamAccepted) return;
          failDesktopStreamStart(sessionId, current, {
            code: 'START_TIMEOUT',
            message: 'The remote device did not start the desktop stream in time. Please try again.',
            closeReason: 'Start timed out',
          });
        }, viewerAnswerTimeoutMs(streamPromptMode) + STREAM_START_MARGIN_MS);

        // Start server-side ping/pong for stale connection detection
        pingInterval = setInterval(() => {
          const deskSess = activeDesktopSessions.get(sessionId);
          const tick = connectionIdentity
            ? remoteCheckTick(activeDesktopSessions, sessionId, connectionIdentity, ws)
            : 'gone';
          if (!deskSess || !connectionIdentity || tick === 'gone') {
            if (pingInterval) clearInterval(pingInterval);
            return;
          }
          if (tick === 'skip') return;
          if (tick === 'lost') {
            // As after a renewal that failed.
            void closeDesktopSessionLifecycle(sessionId, {
              expectedWs: ws,
              connection: connectionIdentity,
              reason: 'socket_error',
              terminalStatus: 'failed',
              notifyAgent: true,
            }).catch(() => {
              reportRetainedDesktopCleanup(sessionId, 'lease_renewal');
            });
            return;
          }
          if (pongOverdue(deskSess, Date.now(), PING_INTERVAL_MS, PONG_TIMEOUT_MS)) {
            console.warn(`Desktop session ${sessionId} pong timeout (${Date.now() - deskSess.lastPongAt}ms), closing`);
            if (pingInterval) clearInterval(pingInterval);
            void closeDesktopSessionLifecycle(sessionId, {
              expectedWs: ws,
              connection: connectionIdentity,
              reason: 'pong_timeout',
              terminalStatus: 'failed',
              notifyAgent: true,
            }).catch(() => {
              reportRetainedDesktopCleanup(sessionId, 'pong_timeout');
            });
            return;
          }
          // Enforce mid-session revocation on the live socket. Nothing else
          // re-checks authorization once a Flow-A session is streaming, so a
          // revoke (operator suspended #3, policy disabled #1, session ended
          // elsewhere #2/#5) would otherwise keep frames + input flowing until
          // pong timeout — or indefinitely while the client answers pings.
          // A revoked socket closes within at most one ping interval
          // (`PING_INTERVAL_MS`, ~30s). Finding #4. A check that got no answer
          // ends the session only after the grace (services/remoteLiveCheck.ts).
          if (deskSess.liveAuthorizationInFlight || !deskSess.continuationAuthorized) return;
          deskSess.liveAuthorizationInFlight = true;
          void Promise.all([
            lookupViewerSessionRevocation(sessionId),
            revalidateRemoteWsAuthorityBounded({ sessionId, sessionType: 'desktop', userId: deskSess.userId }),
            // Revocation-lease recheck on the same tick, inside the SAME
            // in-flight guard. The teardown flag only shows an EXPLICIT
            // revoke flag; this is the live authorization recheck (membership,
            // role, site ceiling, epoch, MFA, hard deadline) that nothing else
            // performs for a streaming Flow-A socket.
            //
            // Only a definitive `revoked` closes. An `unavailable` (DB/Redis
            // blip) resolves inertly so an infrastructure hiccup cannot
            // disconnect the fleet — the agent's own grace window covers a
            // control plane that really is gone. That is also why a THROW is
            // mapped to `unavailable` here rather than falling through to the
            // fail-closed .catch() below: renewRevocationLease already converts
            // its own failures, so an escaping throw is an unknown, and an
            // unknown must not be stronger evidence than a known outage.
            // Bounded like the other two: a renewal that never answers would
            // hold the in-flight guard and with it every later check.
            withLiveCheckTimeout<Awaited<ReturnType<typeof renewRevocationLease>>>(
              renewRevocationLease(sessionId).catch((leaseErr) => {
                console.error(
                  `[DesktopWs] Revocation-lease renew threw for session ${sessionId}:`,
                  leaseErr
                );
                return { status: 'unavailable' as const };
              }),
              { status: 'unavailable' },
              LEASE_RECHECK_TIMEOUT_MS,
            ),
          ])
            .then(([teardownFlag, authority, lease]) => {
              const current = activeDesktopSessions.get(sessionId);
              const leaseRevoked = lease.status === 'revoked';
              const now = Date.now();
              const verdict = leaseRevoked ? 'end' : judgeLiveCheck({
                teardownFlag,
                authority,
                lastConfirmedAt: deskSess.authorityConfirmedAt ?? deskSess.startedAt.getTime(),
                now,
              });
              if (verdict === 'confirmed') {
                deskSess.authorityConfirmedAt = now;
                return;
              }
              if (verdict === 'unverified') {
                warnUnanswered('desktop', `desktop session ${sessionId}: access could not be verified, kept for now`);
                return;
              }
              const unverified = verdict === 'end_unverified';
              // Also while no forwarding deadline is in force: the close proves the
              // ownership itself.
              if (
                current
                && connectionIdentity
                && holdsRemoteConnection(
                  activeDesktopSessions,
                  sessionId,
                  connectionIdentity,
                  ws,
                )
              ) {
                current.continuationAuthorized = false;
                console.warn(unverified
                  ? `[DesktopWs] Session ${sessionId}: no access check got an answer for too long, closing socket`
                  : `[DesktopWs] Session ${sessionId} revoked mid-session, closing socket`
                    + (leaseRevoked ? ` (lease: ${lease.reason})` : '')
                );
                if (pingInterval) clearInterval(pingInterval);
                // 'socket_error' is recorded as a lost connection: access was not withdrawn.
                const reason = unverified ? 'socket_error' : 'revoked';
                void closeDesktopSessionLifecycle(sessionId, {
                  expectedWs: ws,
                  connection: connectionIdentity,
                  reason,
                  terminalStatus: 'failed',
                  notifyAgent: true,
                }).catch(() => {
                  reportRetainedDesktopCleanup(sessionId, reason);
                });
              }
            })
            .catch((revErr) => {
              // I3: a thrown rejection (not just Redis-down, which already
              // resolves `true`) must also fail CLOSED. Tear the socket down
              // this tick rather than leaving it streaming on an unhandled
              // rejection. Finding #4 / I3.
              console.error(
                `[DesktopWs] Revocation check failed for session ${sessionId}, closing socket (fail-closed):`,
                revErr
              );
              if (pingInterval) clearInterval(pingInterval);
              if (
                connectionIdentity
                && holdsRemoteConnection(
                  activeDesktopSessions,
                  sessionId,
                  connectionIdentity,
                  ws,
                )
              ) {
                const current = activeDesktopSessions.get(sessionId);
                if (current) current.continuationAuthorized = false;
                void closeDesktopSessionLifecycle(sessionId, {
                  expectedWs: ws,
                  connection: connectionIdentity,
                  reason: 'revoked',
                  terminalStatus: 'failed',
                  notifyAgent: true,
                }).then(() => {
                  try {
                    ws.close(4003, 'Session revocation check failed');
                  } catch {
                    // The lifecycle already closed the exact socket.
                  }
                }).catch(() => {
                  reportRetainedDesktopCleanup(
                    sessionId,
                    'revocation_check_failed',
                  );
                });
              }
            })
            .finally(() => {
              // Whatever happened to the connection meanwhile: the next tick may run.
              deskSess.liveAuthorizationInFlight = false;
              if (!deskSess.continuationAuthorized) return;
              if (!connectionIdentity || !ownsSafeRemoteConnection(activeDesktopSessions, sessionId, connectionIdentity, ws)) return;
              try {
                ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
                deskSess.lastPingAt = Date.now();
              }
              catch (err) {
                console.warn(`[DesktopWs] Ping send failed for session ${sessionId}, closing`, err);
                void closeDesktopSessionLifecycle(sessionId, {
                  expectedWs: ws,
                  connection: connectionIdentity,
                  reason: 'socket_error',
                  terminalStatus: 'failed',
                  notifyAgent: true,
                }).catch(() => {
                  reportRetainedDesktopCleanup(sessionId, 'socket_error');
                });
              }
            });
        }, PING_INTERVAL_MS);

        const currentSession = activeDesktopSessions.get(sessionId);
        if (currentSession && connectionIdentity) {
          currentSession.pingInterval = pingInterval;
        }

        console.log(`Desktop session ${sessionId} connected for device ${device.hostname}`);
      } catch (error) {
        // E3: mirror terminalWs.ts onOpen cleanup on early throw.
        console.error(`[DesktopWs] onOpen failed for session ${sessionId}:`, error);

        if (pingInterval) {
          clearInterval(pingInterval);
        }
        if (sessionStored && connectionIdentity) {
          await closeDesktopSessionLifecycle(sessionId, {
            expectedWs: ws,
            connection: connectionIdentity,
            reason: 'setup_failed',
            terminalStatus: 'failed',
            notifyAgent: true,
          }).catch((cleanupError) => {
            console.error(`[DesktopWs] setup cleanup retained for retry ${sessionId}:`, cleanupError);
          });
        } else if (frameCallbackRegistered) {
          unregisterDesktopFrameCallback(sessionId);
        } else {
          await releaseOpeningReservation();
        }

        try {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'INTERNAL_ERROR',
            message: 'Desktop session setup failed'
          }));
          ws.close(1011, 'internal_error');
        } catch (closeError) {
          console.error(`[DesktopWs] Failed to close WS after onOpen error for session ${sessionId}:`, closeError);
        }
      }
    },

    onMessage: async (event: MessageEvent, ws: WSContext) => {
      const desktopSession = activeDesktopSessions.get(sessionId);
      if (!desktopSession) {
        ws.send(JSON.stringify({
          type: 'error',
          code: 'SESSION_NOT_FOUND',
          message: 'Desktop session not found'
        }));
        return;
      }
      if (!connectionIdentity) return;
      const link = desktopRelayLink(sessionId, desktopSession, connectionIdentity, ws);
      if (link === 'gone') return;

      try {
        const data = typeof event.data === 'string' ? event.data : event.data.toString();
        const raw = JSON.parse(data);

        // Handle pong responses for server-initiated ping (not in discriminatedUnion).
        // Also during a renewal: it says that the client is alive, and nothing is
        // forwarded for it.
        if (raw?.type === 'pong') {
          desktopSession.lastPongAt = Date.now();
          return;
        }

        // While the ownership lease is being renewed nothing is forwarded, but
        // an input event of that moment waits for the end of it (#15000).
        if (link === 'paused' && raw?.type !== 'input') return;

        const parsed = desktopMessageSchema.safeParse(raw);
        if (!parsed.success) {
          console.warn(`Invalid desktop message from session ${sessionId}:`, parsed.error.issues);
          return;
        }
        const message = parsed.data;

        // Nothing reaches the agent before it accepted this start.
        if ((message.type === 'input' || message.type === 'config') && !desktopSession.streamAccepted) {
          return;
        }

        switch (message.type) {
          case 'input': {
            desktopSession.inputQueue ??= createDesktopInputQueue(sessionId, desktopSession, connectionIdentity, ws);
            if (desktopSession.inputQueue.offer(message.event) === 'flood') {
              endDesktopRelayForInputFlood(sessionId, desktopSession, connectionIdentity, ws);
            }
            break;
          }

          case 'config': {
            const sent = sendCommandToAgent(desktopSession.agentId, {
              id: `desk-config-${randomUUID()}`,
              type: 'desktop_config',
              payload: {
                sessionId,
                ...(message.quality !== undefined && { quality: message.quality }),
                ...(message.scaleFactor !== undefined && { scaleFactor: message.scaleFactor }),
                ...(message.maxFps !== undefined && { maxFps: message.maxFps })
              }
            });
            if (!sent && agentSocketGone(desktopSession.agentId)) return;
            if (!sent) {
              ws.send(JSON.stringify({
                type: 'error',
                code: 'AGENT_DISCONNECTED',
                message: 'Agent is no longer connected'
              }));
            }
            break;
          }

          case 'ping':
            // Client-initiated ping — respond with pong and update timestamp
            desktopSession.lastPongAt = Date.now();
            ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
            break;
        }
      } catch (error) {
        console.error(`Error processing desktop message for session ${sessionId}:`, error);
        ws.send(JSON.stringify({
          type: 'error',
          code: 'MESSAGE_ERROR',
          message: 'Failed to process message'
        }));
      }
    },

    onClose: async (_event: unknown, ws: WSContext) => {
      if (!connectionIdentity) return;
      await closeDesktopSessionLifecycle(sessionId, {
        expectedWs: ws,
        connection: connectionIdentity,
        reason: 'client_close',
        terminalStatus: 'disconnected',
        notifyAgent: true,
      }).catch((error: unknown) => {
        // Nobody awaits this handler.
        reportRetainedDesktopCleanup(sessionId, 'client_close', error);
      });
    },

    onError: async (event: unknown, ws: WSContext) => {
      console.error(`Desktop WebSocket error for session ${sessionId}:`, event);
      if (!connectionIdentity) return;
      await closeDesktopSessionLifecycle(sessionId, {
        expectedWs: ws,
        connection: connectionIdentity,
        reason: 'socket_error',
        terminalStatus: 'failed',
        notifyAgent: true,
      }).catch((error: unknown) => {
        reportRetainedDesktopCleanup(sessionId, 'socket_error', error);
      });
    }
  };
}

/** Whether this exact relay may forward now, later (its lease is being renewed) or never. */
function desktopRelayLink(
  sessionId: string,
  session: DesktopSession,
  connection: RemoteConnectionIdentity,
  ws: WSContext,
): DesktopInputLink {
  if (
    activeDesktopSessions.get(sessionId) !== session
    || !session.continuationAuthorized
    || session.state !== 'active'
    || session.userWs !== ws
    || !exactDesktopIdentity(session, connection)
  ) {
    return 'gone';
  }
  return ownsSafeRemoteConnection(activeDesktopSessions, sessionId, connection, ws) ? 'ready' : 'paused';
}

function createDesktopInputQueue(
  sessionId: string,
  session: DesktopSession,
  connection: RemoteConnectionIdentity,
  ws: WSContext,
): DesktopInputQueue<DesktopInputEvent> {
  const tellViewer = (frame: Record<string, unknown>) => {
    try {
      ws.send(JSON.stringify(frame));
    } catch (error) {
      console.warn(`[DesktopWs] Failed to send a frame to the viewer of session ${sessionId}:`, error);
    }
  };
  return new DesktopInputQueue<DesktopInputEvent>({
    link: () => {
      const link = desktopRelayLink(sessionId, session, connection, ws);
      // With slots the agent may be back in a moment; if not, the relay is ended.
      return link === 'ready' && agentSocketGone(session.agentId) ? 'paused' : link;
    },
    send: (event) => {
      const sent = sendCommandToAgent(session.agentId, {
        // Unique per event: the agent runs a command id once, so an id shared
        // by two events of one millisecond lost the second (#15000).
        id: `desk-input-${randomUUID()}`,
        type: 'desktop_input',
        payload: { sessionId, event },
      });
      if (sent) {
        session.inputEvents += 1;
      } else if (!agentSocketGone(session.agentId)) {
        tellViewer({ type: 'error', code: 'AGENT_DISCONNECTED', message: 'Agent is no longer connected' });
      }
      return sent;
    },
    onRefusing: (reason) => {
      console.warn(`[DesktopWs] Input of session ${sessionId} refused: ${reason}`);
      // Not an `error`: a viewer takes any error frame as the end of the session.
      tellViewer({
        type: 'notice',
        code: 'INPUT_OVERFLOW',
        message: reason === 'paused'
          ? 'The remote device cannot be reached at the moment. Some input was not delivered.'
          : 'Input is arriving faster than it can be sent to the remote device. Some of it was not delivered.',
      });
    },
    onLateClick: () => {
      tellViewer({
        type: 'notice',
        code: 'INPUT_CLICK_LATE',
        message: 'A click waited too long to be sent to the remote device and was skipped.',
      });
    },
    onError: (error) => {
      console.error(`Error sending desktop input for session ${sessionId}:`, error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      tellViewer({ type: 'error', code: 'MESSAGE_ERROR', message: 'Failed to process message' });
    },
  });
}

/** No keyboard sends this. A release may not be dropped, so the relay ends instead. */
function endDesktopRelayForInputFlood(
  sessionId: string,
  session: DesktopSession,
  connection: RemoteConnectionIdentity,
  ws: WSContext,
): void {
  console.warn(`[DesktopWs] Ending session ${sessionId}: input flood`);
  session.continuationAuthorized = false;
  try {
    ws.send(JSON.stringify({
      type: 'error',
      code: 'INPUT_FLOOD',
      message: 'This remote session was ended because it sent too much input.',
    }));
  } catch {
    // The durable close below still runs.
  }
  closeDesktopSessionLifecycle(sessionId, {
    expectedWs: ws,
    connection,
    reason: 'socket_error',
    terminalStatus: 'failed',
    notifyAgent: true,
  }).catch((error: unknown) => {
    reportRetainedDesktopCleanup(sessionId, 'socket_error', error);
  });
}

export type DesktopStreamStartSettlement =
  | { outcome: 'accepted' }
  | { outcome: 'denied'; reason: string; detail?: string }
  | { outcome: 'failed'; error: string }
  | { outcome: 'refused' };

function desktopConnectionIdentity(session: DesktopSession): RemoteConnectionIdentity {
  return {
    connectionId: session.connectionId,
    generation: session.generation,
    instanceId: session.instanceId,
    leaseToken: session.leaseToken,
  };
}

/**
 * End a WebSocket-fallback relay whose start will not stream: stop forwarding
 * at once, tell the viewer why, then run the durable close (stream stop to the
 * agent, session finalization).
 */
function failDesktopStreamStart(
  sessionId: string,
  session: DesktopSession,
  failure: { code: string; message: string; closeReason: string },
): void {
  const ws = session.userWs;
  if (!ws) return;
  session.continuationAuthorized = false;
  session.pendingFrame = undefined;
  if (session.streamStartDeadline) clearTimeout(session.streamStartDeadline);
  try {
    ws.send(JSON.stringify({ type: 'error', code: failure.code, message: failure.message }));
  } catch {
    // The socket may already be closing; the durable close below still runs.
  }
  // Escaped from any ambient request transaction: the durable close opens its
  // own system contexts and may enqueue a job.
  runOutsideDbContext(() => {
    void closeDesktopSessionLifecycle(sessionId, {
      expectedWs: ws,
      connection: desktopConnectionIdentity(session),
      reason: 'setup_failed',
      terminalStatus: 'failed',
      notifyAgent: true,
    }).catch((error) => {
      reportRetainedDesktopCleanup(sessionId, 'start_not_streaming', error);
    });
  });
  try {
    ws.close(4003, failure.closeReason);
  } catch {
    // Already closed.
  }
}

/**
 * The agent's answer to a WebSocket-fallback start, handed over by the agent
 * socket (routes/agentWs.ts) after the session row was updated. Acts only on
 * the relay that published exactly this start, for exactly this agent; any
 * other answer — a WebRTC start, a superseded relay, another agent — is
 * ignored.
 */
export function settleDesktopStreamStart(
  sessionId: string,
  agentId: string,
  commandId: string,
  settlement: DesktopStreamStartSettlement,
): void {
  const session = activeDesktopSessions.get(sessionId);
  if (
    !session
    || session.agentId !== agentId
    || !session.streamStartCommandId
    || session.streamStartCommandId !== commandId
    || session.detachComplete
    || session.state === 'closing'
    || !session.userWs
  ) {
    return;
  }
  const ws = session.userWs;

  if (settlement.outcome === 'accepted') {
    if (session.streamAccepted || !session.continuationAuthorized) return;
    if (session.streamStartDeadline) clearTimeout(session.streamStartDeadline);
    session.streamStartDeadline = undefined;
    session.streamAccepted = true;
    try {
      ws.send(JSON.stringify({
        type: 'connected',
        sessionId,
        device: session.connectedDevice ?? { hostname: '', osType: '' },
      }));
      const pending = session.pendingFrame;
      session.pendingFrame = undefined;
      if (pending && ownsSafeRemoteConnection(activeDesktopSessions, sessionId, desktopConnectionIdentity(session), ws)) {
        session.frameBytes += pending.byteLength;
        ws.send(pending);
      }
    } catch (error) {
      console.error(`[DesktopWs] Failed to notify viewer of accepted start for session ${sessionId}:`, error);
    }
    return;
  }

  if (settlement.outcome === 'denied') {
    failDesktopStreamStart(sessionId, session, {
      code: 'CONSENT_DENIED',
      message: consentDeniedMessage(settlement.reason, settlement.detail),
      closeReason: 'Consent denied',
    });
    return;
  }
  if (settlement.outcome === 'failed') {
    failDesktopStreamStart(sessionId, session, {
      code: 'AGENT_START_FAILED',
      message: `The remote device could not start the desktop stream: ${settlement.error}`,
      closeReason: 'Start failed',
    });
    return;
  }
  failDesktopStreamStart(sessionId, session, {
    code: 'START_REFUSED',
    message: 'This desktop session could not be started. Please try again.',
    closeReason: 'Start refused',
  });
}

/**
 * A stop_desktop for this session is being sent to its agent (End, teardown,
 * revocation — see sendCommandToAgent). Cut a local WebSocket-fallback relay
 * now rather than at its next revalidation tick: forwarding stops before this
 * returns, then the durable close runs. No-op when there is no such relay.
 */
export function closeDesktopRelayForStop(sessionId: string): void {
  const session = activeDesktopSessions.get(sessionId);
  if (!session || session.detachComplete || session.state === 'closing' || !session.userWs) return;
  const ws = session.userWs;
  session.continuationAuthorized = false;
  session.pendingFrame = undefined;
  if (session.streamStartDeadline) clearTimeout(session.streamStartDeadline);
  try {
    ws.send(JSON.stringify({
      type: 'error',
      code: 'SESSION_ENDED',
      message: 'This remote session was ended.',
    }));
  } catch {
    // The durable close below still runs.
  }
  // stop_desktop is usually dispatched from inside a request's db transaction
  // (End, teardown). The durable close must not inherit it: it opens its own
  // system contexts and may enqueue a job. runOutsideDbContext is synchronous,
  // so the closing state above and the lifecycle's own synchronous prologue
  // still land before this returns.
  runOutsideDbContext(() => {
    void closeDesktopSessionLifecycle(sessionId, {
      expectedWs: ws,
      connection: desktopConnectionIdentity(session),
      reason: 'revoked',
      terminalStatus: 'disconnected',
      notifyAgent: true,
    }).catch((error) => {
      reportRetainedDesktopCleanup(sessionId, 'stop_requested', error);
      // The close could not even begin (for example, shared-lease
      // coordination is unavailable), so nothing detached the viewer: close
      // it here. Forwarding already stopped above; the retained cleanup
      // retries the durable part.
      try {
        ws.close(4003, 'Session ended');
      } catch {
        // Already closed.
      }
    });
  });
}

/** Whether a WebSocket-fallback relay of the agent runs on this process. */
export function holdsDesktopRelays(agentId: string): boolean {
  for (const session of activeDesktopSessions.values()) if (session.agentId === agentId) return true;
  return false;
}

/**
 * The agent has left this process (#13656 W3b): end its WebSocket-fallback
 * relays, or the one given, and tell their viewers. The stream stop is a durable
 * command and reaches the agent on its new process. WebRTC sessions have no
 * relay here and go on. Called through routes/agentMoveTeardown.ts.
 */
export function endDesktopRelaysOnAgentMove(agentId: string, only?: string): void {
  for (const [sessionId, session] of activeDesktopSessions) {
    const ws = session.userWs;
    if (session.agentId !== agentId || !ws || session.detachComplete || session.state === 'closing') continue;
    if (only !== undefined && sessionId !== only) continue;
    session.continuationAuthorized = false;
    closeDesktopSessionLifecycle(sessionId, {
      expectedWs: ws,
      connection: desktopConnectionIdentity(session),
      reason: 'socket_error',
      terminalStatus: 'disconnected',
      notifyAgent: true,
    }).catch((error: unknown) => {
      reportRetainedDesktopCleanup(sessionId, 'agent_moved', error);
    });
    // Before the lifecycle's own close, which comes after its first await.
    closeViewerForMove(ws);
  }
}

/** The start could not be sent: with slots, whether that is because the agent's socket here is gone; then this relay ends now. */
function endedByMove(agentId: string, sessionId: string): boolean {
  if (!agentSocketGone(agentId)) return false;
  endDesktopRelaysOnAgentMove(agentId, sessionId);
  return true;
}

/**
 * With slots configured, whether the agent has no live socket here. It may be
 * back in a moment (routes/agentMoveTeardown.ts), so input waits and a config
 * change is dropped without a word: the viewer takes any error frame as the end of the session.
 */
function agentSocketGone(agentId: string): boolean {
  return apiSlotsConfigured() && !holdsLiveAgentSocket(agentId);
}

/**
 * Create desktop WebSocket routes
 */
export function createDesktopWsRoutes(
  upgradeWebSocket: Function,
  options: { sharedLeases?: RemoteWsSharedLeaseManager } = {},
): Hono {
  assertRemoteWsUpgradeRuntimeReady();
  const app = new Hono();

  // Health check for debugging route registration
  app.get('/health', (c) => c.json({ ok: true, route: 'desktop-ws' }));

  // Exchange one-time deep-link connect code for an access token.
  // This keeps long-lived bearer credentials out of deep-link URLs.
  //
  // The connect code is strictly single-use: `consumeDesktopConnectCode` is
  // atomic (Redis GETDEL / in-memory consume), so a second exchange attempt
  // returns 401 even within the original code TTL. Clients must guard against
  // React strict-mode double-fire on their side (e.g. a useRef one-shot guard).
  app.post(
    '/connect/exchange',
    zValidator('json', desktopConnectExchangeSchema),
    async (c) => {
      c.header('Cache-Control', 'no-store');
      const { sessionId, code } = c.req.valid('json');

      const codeRecord = await consumeDesktopConnectCode(code);

      if (!codeRecord || codeRecord.sessionId !== sessionId) {
        return c.json({ error: 'Invalid or expired connect code' }, 401);
      }

      if (!codeRecord.email) {
        return c.json({ error: 'Invalid or expired connect code' }, 401); // Reject pre-deployment codes missing email field
      }

      // The code proves possession, not continuing authority. Rebuild the live
      // user/membership/site/permission/policy decision before minting a bearer.
      const live = await authorizeLiveRemoteSessionAccess({
        sessionId,
        sessionType: 'desktop',
        userId: codeRecord.userId,
      });
      if (!live.ok) {
        const denial = connectExchangeAuthorizationDenial(live);
        return c.json({ error: denial.error }, denial.status);
      }
      if (live.user.email !== codeRecord.email) {
        return c.json({ error: 'Invalid or expired connect code' }, 401);
      }
      const session = live.session as typeof remoteSessions.$inferSelect;

      if (partnerTrustMode() !== 'off') {
        const partnerId = await partnerIdForDevice(session.deviceId);
        const decision = partnerId
          ? await evaluateCapability('remote_control', {
            partnerId,
            deviceId: session.deviceId,
            userId: codeRecord.userId,
            detail: { stage: 'ticket', kind: 'desktop' },
          })
          : await unresolvedPartnerDecision('remote_control');
        if (!decision.allow) {
          return c.json(trustDenyBody({
            allow: false,
            code: decision.code,
            capability: 'remote_control',
            reason: decision.reason,
          }, false), 403);
        }
      }

      const accessToken = await createViewerAccessToken({
        sub: codeRecord.userId,
        email: codeRecord.email,
        sessionId: session.id,
        mfaSatisfied: true,
        exchangeOrigin: classifyExchangeOrigin(c.req.header('Origin')),
      });
      const result = {
        accessToken,
        expiresInSeconds: getViewerAccessTokenExpirySeconds(),
        hostname: live.device.hostname ?? null,
        osType: live.device.osType ?? null,
        // Hidden features previewed for this device's partner: the server-wide list (as /config
        // publishes it) plus the preview features switched on for that partner, whatever the session's scope.
        // A failed lookup gives the server-wide list. ALWAYS_LISTED_VIEWER_FEATURES come first.
        previewFeatures: [...ALWAYS_LISTED_VIEWER_FEATURES, ...await previewKeysForDevice(session.deviceId)],
      };

      return c.json(result);
    }
  );

  app.get(
    '/:id/viewer/ice-servers',
    zValidator('param', desktopSessionIdParamSchema),
    async (c) => {
      const { id: sessionId } = c.req.valid('param');
      const access = await validateViewerSessionAccess(c.req.header('Authorization'), sessionId);
      if (!access.valid) {
        return c.json({ error: access.error }, access.status);
      }

      if (!['pending', 'connecting', 'active', 'disconnected'].includes(access.session.status)) {
        return c.json({
          error: 'Cannot fetch ICE servers for session in current state',
          status: access.session.status
        }, 400);
      }

      // #10542: on a live session this fetch is the start of a reconnect (the
      // first connect fetches while the row is still pending or connecting).
      // The viewer sends it before it closes its old peer (older viewers send
      // it just after), so the agent's peer-drop report for that peer follows
      // the mark, and the mark lets that drop wait for this viewer's new offer
      // instead of ending the session under it. Written before the ICE plan is
      // resolved, so it lands as early as possible.
      if (access.session.status === 'active') {
        await markDesktopViewerReconnectIntent(sessionId, BigInt(access.session.desktopStartGeneration ?? 0));
      }

      const icePlan = await withSystemDbAccessContext(() =>
        resolveDesktopIcePlan(access.device.id, {
          sessionId,
          userId: access.session.userId,
          deviceId: access.session.deviceId,
        })
      );
      if (!icePlan.ok) return c.json({ error: icePlan.error, code: icePlan.code }, 409);
      return c.json({
        iceServers: icePlan.iceServers,
        ...(icePlan.relayOnly ? { relayOnly: true } : {}),
      });
    }
  );

  app.post(
    '/:id/viewer/ws-ticket',
    zValidator('param', desktopSessionIdParamSchema),
    async (c) => {
      const { id: sessionId } = c.req.valid('param');
      const authorizationHeader = c.req.header('Authorization');
      if (!authorizationHeader?.startsWith('Bearer ')) {
        return c.json({ error: 'Missing viewer token' }, 401);
      }
      const viewerToken = await verifyViewerAccessToken(authorizationHeader.slice(7));
      if (!viewerToken) {
        return c.json({ error: 'Invalid or expired viewer token' }, 401);
      }
      const mode = process.env.REMOTE_WS_AUTH_MODE === 'pre_upgrade'
        ? 'pre_upgrade'
        : 'post_upgrade';
      if (viewerToken.mfaSatisfied !== true && mode === 'pre_upgrade') {
        return c.json({ error: 'mfa_unassured' }, 403);
      }

      const access = await validateViewerSessionAccess(
        authorizationHeader,
        sessionId,
        viewerToken,
      );
      if (!access.valid) {
        return c.json({ error: access.error }, access.status);
      }

      if (!['pending', 'connecting', 'active'].includes(access.session.status)) {
        return c.json({
          error: 'Cannot mint WebSocket ticket for session in current state',
          status: access.session.status
        }, 400);
      }

      try {
        const ticketInput = {
          sessionId: access.session.id,
          sessionType: 'desktop' as const,
          userId: access.user.id,
          agentId: access.device.agentId,
          ip: getTrustedClientIp(c),
          userAgent: c.req.header('user-agent') ?? '',
        };
        const ticket = access.viewerToken.mfaSatisfied === true
          ? await createWsTicket({ ...ticketInput, mfaSatisfied: true })
          : await createLegacyViewerCompatibilityWsTicket({ ...ticketInput, mode });
        return c.json(ticket);
      } catch (error) {
        console.error('[desktop-ws] Failed to create viewer WebSocket ticket:', error);
        return c.json({ error: 'Unable to create WebSocket ticket. Please try again later.' }, 503);
      }
    }
  );

  // #11931: the desktop viewer app's hang-up. The viewer holds a viewer token,
  // not a user session, so it cannot call POST /remote/sessions/:id/end. Without
  // this the hang-up only closed the peer, and the agent's peer-drop report
  // ended the row as `peer_disconnected` — indistinguishable from a network
  // drop. The same live authorization as every other viewer route: a token
  // that could no longer offer cannot end either, and in that case the peer
  // close still ends the session (as `peer_disconnected`). Only the device's
  // status is not checked (#14991): it may be offline, in maintenance or anything
  // else. The clean-up job, a new connection or the agent's own report can end
  // the session too, but later or with another reason. No body: the viewer does
  // not count bytes, so the row keeps what it has.
  app.post(
    '/:id/viewer/end',
    zValidator('param', desktopSessionIdParamSchema),
    async (c) => {
      const { id: sessionId } = c.req.valid('param');
      const access = await validateViewerSessionAccess(
        c.req.header('Authorization'), sessionId, undefined, 'end',
      );
      if (!access.valid) {
        return c.json({ error: access.error }, access.status);
      }

      const { session, device, user } = access;
      // Viewer-token routes run outside any request transaction.
      const result = await withSystemDbAccessContext(() => endRemoteSessionAsOperator({
        session,
        device,
        logTag: 'desktop-ws',
      }));
      if (!result.ok) {
        if (result.reason === 'not_found') {
          return c.json({ error: 'Session not found' }, 404);
        }
        return c.json({ error: 'Session is already ended', status: result.status }, 400);
      }

      await logSessionAudit(
        'session_ended',
        user.id,
        device.orgId,
        {
          sessionId,
          deviceId: device.id,
          deviceHostname: device.hostname,
          type: session.type,
          durationSeconds: result.durationSeconds,
          endedVia: 'viewer',
        },
        getTrustedClientIp(c),
      );

      if (result.viewerRevocationError) {
        throw result.viewerRevocationError;
      }

      return c.json({
        id: result.updated.id,
        status: result.updated.status,
        endedAt: result.updated.endedAt,
        durationSeconds: result.updated.durationSeconds,
        terminationPhase: result.updated.terminationPhase,
        terminalGeneration: formatDesktopGeneration(result.terminalGeneration),
      });
    }
  );

  app.post(
    '/:id/viewer/offer',
    zValidator('param', desktopSessionIdParamSchema),
    zValidator('json', webrtcOfferSchema),
    async (c) => {
      const { id: sessionId } = c.req.valid('param');
      const data = c.req.valid('json');
      const access = await validateViewerSessionAccess(c.req.header('Authorization'), sessionId);
      if (!access.valid) {
        return c.json({ error: access.error }, access.status);
      }

      // validateViewerSessionAccess already rejects ended sessions (#5); only
      // genuine in-flight reconnect states remain here. Never resurrect a
      // disconnected/failed row.
      if (!['pending', 'connecting', 'active'].includes(access.session.status)) {
        return c.json({
          error: 'Cannot submit offer for session in current state',
          status: access.session.status
        }, 400);
      }

      if (!access.device.agentId) {
        console.error(`[desktop-ws] Device ${access.device.id} has no agentId, cannot send start_desktop for session ${sessionId}`);
        return c.json({ error: 'Device has no agent connection identifier' }, 502);
      }

      // Ship the agent-enforced desktop policy (clipboard direction gates +
      // idle / max-duration limits) so the agent enforces it locally — the
      // viewer is untrusted. Findings #2 and #7.
      const desktopPolicy = await resolveDesktopSessionPolicy(access.device.id);
      // Consent/notification prompt + on-screen session banner config, same as
      // the REST offer route — without it the agent shows no "technician
      // connected" notice or indicator for viewer-token sessions.
      let prompt: Awaited<ReturnType<typeof buildRemoteSessionPromptPayload>>;
      try {
        prompt = await buildRemoteSessionPromptPayload(
          access.device,
          access.session.userId
        );
      } catch (error) {
        // Same refusal as the JWT offer route: an unreadable prompt policy
        // must not start a session that might have required consent.
        if (error instanceof RemoteSessionPromptPolicyError) {
          return c.json({
            error: REMOTE_PROMPT_POLICY_UNAVAILABLE_MESSAGE,
            code: REMOTE_PROMPT_POLICY_UNAVAILABLE_CODE,
          }, 503);
        }
        throw error;
      }
      // Consent-mode starts need a consent-capable agent (same gate as the JWT
      // offer route), refused before the lease, the start intent or dispatch.
      if (requiresConsentCapableAgent(prompt, access.device)) {
        return c.json({
          error: CONSENT_UPGRADE_REQUIRED_MESSAGE,
          code: CONSENT_UPGRADE_REQUIRED_CODE,
        }, 409);
      }
      // Refuse isolation policy conflicts before minting a lease or publishing a start intent.
      const icePlan = await withSystemDbAccessContext(() =>
        resolveDesktopIcePlan(access.device.id, {
          sessionId,
          userId: access.session.userId,
          deviceId: access.session.deviceId,
        })
      );
      if (!icePlan.ok) return c.json({ error: icePlan.error, code: icePlan.code }, 409);

      // Before any side effect, and after every policy that can refuse the
      // start: it must be sent by the process that holds the agent's socket
      // (#13656 W3a2).
      if (agentOnAnotherProcess(c, access.device.agentId)) {
        return c.json({ error: 'Agent is not currently connected. Please verify the device is online and try again.' }, 502);
      }

      // Fail-closed revocation lease (same gate as the JWT offer route).
      const offerLease = await prepareRevocationLeaseForStart(sessionId);
      if (!offerLease.ok) {
        if (offerLease.reason === 'agent_upgrade_required') {
          return c.json({
            error: AGENT_UPGRADE_REQUIRED_MESSAGE,
            code: AGENT_UPGRADE_REQUIRED_CODE,
          }, 503);
        }
        return c.json({
          error: 'Unable to authorize this remote session right now. Please try again.',
          code: 'lease_unavailable',
        }, 503);
      }

      const promptMode = prompt?.mode === 'consent' || prompt?.mode === 'notify' ? prompt.mode : 'off';
      const startCommandId = createDesktopStartCommandId(sessionId);
      // Row-locked start decision: refuses a session whose
      // terminal intent has already committed, and bumps the generation the
      // agent fences on.
      const startIntent = await withSystemDbAccessContext(() =>
        commitDesktopStartIntent({
          sessionId,
          startCommandId,
          promptMode,
          // Bound with the generation so the answer path can refuse an
          // unsolicited-consent start this policy did not allow (#6819).
          consentUnavailableBehavior: boundConsentUnavailableBehavior(prompt),
          offer: data.offer,
        })
      );

      if (!startIntent.ok) {
        if (startIntent.reason === 'not_found') {
          return c.json({ error: 'Session not found' }, 404);
        }
        if (startIntent.reason === 'terminal') {
          return c.json({
            error: 'This session has already been ended',
            code: 'SESSION_TERMINAL',
          }, 409);
        }
        if (startIntent.reason === 'start_in_flight') {
          // #8947: a concurrent second offer for a start still waiting on its
          // answer. Refused rather than superseding it: superseding orphaned
          // the first peer and started a second capture on the agent.
          return c.json({
            error: startIntentDenialMessage(startIntent.reason),
            code: startIntentDenialCode(startIntent.reason),
          }, 409);
        }
        return c.json({ error: 'Session state changed while submitting offer' }, 409);
      }

      // Every exit below that does not hand the start to the agent — a refusal,
      // an unreachable agent, or a throw — drops this start's in-flight marker,
      // so the viewer's retry is not refused as a duplicate of a start the
      // agent never received (#8947).
      let dispatched = false;
      try {
        const startGeneration = startIntent.generation;

        await logSessionAudit(
          'session_offer_submitted',
          access.user.id,
          access.device.orgId,
          {
            sessionId,
            type: access.session.type,
            via: 'viewer_token',
            exchangeOrigin: access.viewerToken.exchangeOrigin,
            startCommandId,
            promptMode,
            startGeneration: formatDesktopGeneration(startGeneration),
          },
          getTrustedClientIp(c, 'unknown')
        );

        // Pre-publication re-read — see the twin check on the JWT offer route.
        const stillCurrent = await withSystemDbAccessContext(() =>
          assertDesktopStartIntentCurrent(sessionId, startGeneration)
        );
        if (!stillCurrent.ok) {
          return c.json({
            error: 'This session was ended while the stream was starting',
            code: startIntentDenialCode(stillCurrent.reason),
          }, 409);
        }

        const agentReachable = sendCommandToAgent(access.device.agentId, {
          id: startCommandId,
          type: 'start_desktop',
          payload: {
            sessionId,
            startGeneration: formatDesktopGeneration(startGeneration),
            offer: data.offer,
            iceServers: icePlan.iceServers,
            ...(icePlan.relayOnly ? { relayOnly: true } : {}),
            clipboard: desktopPolicy.clipboard,
            blankWallpaper: desktopPolicy.blankWallpaper,
            idleTimeoutMinutes: desktopPolicy.idleTimeoutMinutes,
            maxSessionDurationHours: desktopPolicy.maxSessionDurationHours,
            revocationLease: offerLease.lease,
            ...(data.displayIndex != null ? { displayIndex: data.displayIndex } : {}),
            ...(data.targetSessionId != null ? { targetSessionId: data.targetSessionId } : {}),
            ...(prompt ? { prompt } : {})
          }
        });

        if (!agentReachable) {
          console.warn(`[desktop-ws] Agent ${access.device.agentId} not connected, cannot send start_desktop for session ${sessionId}`);
          // It may have moved since the check above; then the answer names where.
          agentOnAnotherProcess(c, access.device.agentId);
          return c.json({ error: 'Agent is not currently connected. Please verify the device is online and try again.' }, 502);
        }
        dispatched = true;

        return c.json({
          id: sessionId,
          status: 'connecting',
          webrtcOffer: data.offer,
          // Where the viewer posts the late ICE candidates of this offer.
          ...servedBySlot(),
        });
      } finally {
        if (!dispatched) await releaseDesktopStartInFlight(sessionId, startCommandId);
      }
    }
  );

  // POST /desktop-ws/:id/viewer/ice — trickle ICE (#9182).
  //
  // The viewer gathers for a few seconds before it sends its offer; a
  // candidate it gathers after that (typically a TURN relay) arrives here,
  // after the agent's answer, and is relayed to the agent. Same authorization
  // as the offer; the write is guarded to the session's current start and the
  // relay only follows a successful write.
  app.post(
    '/:id/viewer/ice',
    zValidator('param', desktopSessionIdParamSchema),
    zValidator('json', viewerIceCandidateBodySchema),
    async (c) => {
      const { id: sessionId } = c.req.valid('param');
      const { candidate } = c.req.valid('json');
      const access = await validateViewerSessionAccess(c.req.header('Authorization'), sessionId);
      if (!access.valid) {
        return c.json({ error: access.error }, access.status);
      }

      // Only the process that holds the agent's socket can pass it on; another
      // one must not accept it and drop it (#13656 W3a2).
      if (access.device.agentId && agentOnAnotherProcess(c, access.device.agentId)) {
        return c.json({ error: 'Agent is not currently connected. Please verify the device is online and try again.' }, 502);
      }

      const result = await withSystemDbAccessContext(() =>
        submitViewerIceCandidate({
          session: access.session,
          agentId: access.device.agentId ?? null,
          candidate,
          send: sendDesktopIceCandidateToAgent,
        })
      );
      if (!result.ok) {
        return c.json({
          error: 'Cannot add ICE candidate for session in current state',
          status: access.session.status,
        }, 409);
      }
      return c.json({ accepted: true, forwarded: result.forwarded });
    }
  );

  // POST /desktop-ws/:id/viewer/lease/renew
  //
  // The viewer-token twin of POST /remote/sessions/:id/lease/renew. apps/viewer
  // authenticates with a single-session VIEWER token (minted by the connect-code
  // exchange), not a user JWT, so it cannot reach the JWT route — but it is the
  // client that holds the live peer connection and must stop streaming the
  // instant authorization is withdrawn. Same recheck, same answers.
  app.post(
    '/:id/viewer/lease/renew',
    zValidator('param', desktopSessionIdParamSchema),
    async (c) => {
      const { id: sessionId } = c.req.valid('param');
      const payload = await verifyViewerAccessToken(
        (c.req.header('Authorization') ?? '').replace(/^Bearer /, '')
      );
      if (!payload || payload.sessionId !== sessionId) {
        return c.json({ error: 'Invalid or expired viewer token' }, 401);
      }
      if (await isViewerJtiRevoked(payload.jti)) {
        return c.json({ error: 'Viewer token revoked' }, 401);
      }

      const result = await renewRevocationLease(sessionId, { expectUserId: payload.sub });
      switch (result.status) {
        case 'renewed':
          return c.json({
            status: 'renewed',
            expiresAt: result.expiresAt,
            hardDeadline: result.hardDeadline,
            renewEverySec: result.renewEverySec,
            graceSec: result.graceSec,
          });
        case 'revoked':
          return c.json({ status: 'revoked', reason: result.reason }, 403);
        case 'forbidden':
          return c.json({ error: 'Viewer token does not match session owner' }, 403);
        default:
          return c.json({
            error: 'Unable to verify session authorization right now.',
            code: 'lease_unavailable',
          }, 503);
      }
    }
  );

  app.get(
    '/:id/viewer/session',
    zValidator('param', desktopSessionIdParamSchema),
    async (c) => {
      const { id: sessionId } = c.req.valid('param');
      const access = await validateViewerSessionAccess(
        c.req.header('Authorization'), sessionId, undefined, 'failure-diagnostics',
      );
      if (!access.valid) {
        return c.json({ error: access.error }, access.status);
      }

      // A terminal decision (server End, teardown, sweep, lease
      // revocation) commits before the agent acknowledges the stop, leaving
      // the row with terminationPhase='pending'. The viewer's answer poll
      // must never connect on a stale answer from such a row, so the answer
      // is withheld for any terminal phase as well as any terminal status.
      const terminationPhase = access.session.terminationPhase ?? 'none';
      const answerWithheld = access.session.status === 'failed'
        || access.session.status === 'disconnected'
        || access.session.status === 'denied'
        || terminationPhase !== 'none';
      return c.json({
        id: access.session.id,
        status: access.session.status,
        terminationPhase,
        webrtcAnswer: answerWithheld ? null : access.session.webrtcAnswer,
        // #9182: the agent's candidates gathered after its answer, for the
        // current start only, ordered by seq. Withheld exactly like the answer.
        agentIceCandidates: answerWithheld
          ? []
          : agentIceCandidatesForViewer(access.session.iceCandidates, access.session.desktopStartGeneration),
        errorMessage: access.session.errorMessage,
        // #6818: in consent mode the agent answers only after the end user
        // does, so the viewer extends its answer poll to this budget.
        promptMode: access.session.desktopPromptMode ?? 'off',
        answerTimeoutMs: viewerAnswerTimeoutMs(access.session.desktopPromptMode),
        startedAt: access.session.startedAt,
        endedAt: access.session.endedAt,
      });
    }
  );

  // WebSocket route for desktop sessions
  // GET /api/v1/desktop-ws/:id/ws?ticket=xxx
  app.get(
    '/:id/ws',
    async (c, next) => {
      const sharedLeases = options.sharedLeases ?? getRemoteWsSharedLeaseManager();
      if (!sharedLeases) {
        return c.json({ error: 'Remote ownership unavailable' }, 503);
      }
      return requireRemoteWsUpgrade({
        expectedType: 'desktop',
        sharedLeases,
        installLocal: (sessionId, claim) => {
          const now = Date.now();
          return installLocalRemoteConnection(
            activeDesktopSessions,
            sessionId,
            claim,
            (shared): DesktopSession => ({
              ...shared,
              state: 'opening',
              userWs: null,
              sharedOwner: shared,
              sharedLeases,
              agentId: '',
              userId: '',
              deviceId: '',
              orgId: '',
              startedAt: new Date(),
              lastPongAt: now,
              inputEvents: 0,
              frameBytes: 0,
              continuationAuthorized: true,
              liveAuthorizationInFlight: false,
              detachComplete: false,
              stopConfirmed: false,
              intentAcknowledged: false,
            }),
          );
        },
        removeLocal: (sessionId, claim) =>
          removeExactLocalRemoteConnection(activeDesktopSessions, sessionId, claim),
      })(c, next);
    },
    upgradeWebSocket((c: {
      get?: (key: string) => unknown;
      req: {
        param: (key: string) => string;
        query: (key: string) => string | undefined;
        header: (key: string) => string | undefined;
      };
    }) => {
      const sessionId = c.req.param('id');
      const ticket = c.req.query('ticket');
      // Task 16: bind ticket consumption to issuer IP + UA.
      const caller = {
        ip: getTrustedClientIp(c as Parameters<typeof getTrustedClientIp>[0]),
        userAgent: c.req.header('user-agent') ?? '',
      };
      const sharedLeases = options.sharedLeases ?? getRemoteWsSharedLeaseManager();
      if (!sharedLeases) {
        return {
          onOpen: (_event: unknown, ws: WSContext) => {
            ws.close(1011, 'Remote ownership unavailable');
          },
          onMessage: () => undefined,
          onClose: () => undefined,
          onError: () => undefined,
        };
      }
      const context = c.get?.('remoteWs') as RemoteWsUpgradeContext | undefined;
      return createDesktopWsHandlers(sessionId, ticket, caller, sharedLeases, context);
    })
  );

  return app;
}

/**
 * Check if an agent owns a given desktop session
 */
export function isDesktopSessionOwnedByAgent(sessionId: string, agentId: string): boolean {
  const session = activeDesktopSessions.get(sessionId);
  return session !== undefined && session.agentId === agentId;
}

/**
 * Get count of active desktop sessions
 */
export function getActiveDesktopSessionCount(): number {
  return activeDesktopSessions.size;
}

export function __resetDesktopWsForTest(): void {
  for (const session of activeDesktopSessions.values()) {
    session.inputQueue?.clear();
    if (session.pingInterval) clearInterval(session.pingInterval);
    if (session.leaseRenewalInterval) clearInterval(session.leaseRenewalInterval);
    if (session.cleanupRetryTimeout) clearTimeout(session.cleanupRetryTimeout);
    if (session.streamStartDeadline) clearTimeout(session.streamStartDeadline);
  }
  activeDesktopSessions.clear();
  desktopFrameCallbacks.clear();
}

/** The live relays, for tests that change one condition of the relay gate. */
export function __activeDesktopSessionsForTest(): Map<string, DesktopSession> {
  return activeDesktopSessions;
}

export function __createDesktopSharedLeasesForTest(): RemoteWsSharedLeaseManager {
  let generation = 0;
  return {
    acquire: async (kind, sessionId) => {
      generation += 1;
      const claim: RemoteWsSharedLeaseClaim = {
        kind,
        sessionId,
        connectionId: '33333333-3333-4333-8333-333333333333',
        generation,
        instanceId: '44444444-4444-4444-8444-444444444444',
        leaseToken: '55555555-5555-4555-8555-555555555555',
        ownerValue: `test-owner-${generation}`,
        safeForwardingUntilMonotonicMs: Number.MAX_SAFE_INTEGER,
      };
      return { ok: true, claim };
    },
    renew: async (claim) => claim,
    beginClose: async () => ({ ok: true, ownership: 'still_owner' }),
    release: async () => true,
    writeDesktopFinalizationIntent: async () => 'written',
    claimDesktopOrphan: async () => 'claimed',
    releaseDesktopFinalizationIntent: async () => true,
    observeDesktopFinalization: async () => ({
      ownerPresent: false,
      everOwned: false,
      finalizationId: null,
      canonicalPayload: null,
      consistent: true,
    }),
    topology: {} as RemoteWsSharedLeaseManager['topology'],
  };
}
