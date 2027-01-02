/**
 * W08 (spec W1c, #8147) — agent admission control at the front door.
 *
 * Mounted in index.ts directly after requestPathLogger: a refusal is still
 * counted and logged, and costs nothing else — no secure headers, no body-limit
 * gate, no Redis round trip (globalRateLimit), no partner guard, no agent auth
 * DB transaction, no body read. It reads the method, the path, the Host,
 * tunnel-assertion and Authorization headers (shape only) and in-process
 * counters, and never runs inside a DB context. Only agent-shaped requests on
 * an app host are accounted: see isAgentBearerShaped and the tunnel check.
 *
 * Refusals are TRUTHFUL: 503 + Retry-After. A refused agent WS upgrade is an
 * HTTP 503 BEFORE the upgrade — never an accepted socket closed with 1013:
 * agents (agent/internal/websocket `client.go` `reconnectLoop`) back off after a
 * failed connect but reconnect immediately after an accepted socket closes.
 *
 * W09 agent contract: the first reconnect waits a 30 s window; a loop-level
 * Retry-After is honoured, jittered x1.3 and capped at 300 s, so every
 * Retry-After sent here must stay <= AGENT_RETRY_AFTER_MAX_SECONDS (230 s,
 * agentRouteClasses.ts; pinned by retryAfterCeiling.contract.test.ts). The
 * mTLS cert-renew routes are exempt: the raw renewal client ignores the header.
 */
import type { MiddlewareHandler } from 'hono';
import { getTunnelOriginConfig, type TunnelOriginConfig } from '../config/tunnelOrigin';
import { getAdmissionRuntime, type AdmissionGate } from '../services/admission/admissionRuntime';
import { classifyAgentRequest } from '../services/admission/agentRouteClasses';
import { releaseSetupSlotOnClose, type UpgradeSocket, type WsSetupSlot } from '../services/admission/wsUpgradeGate';
import { noteAgentSignalRefused } from '../services/agentSignalRefusals';
import { TUNNEL_SITE_ASSERTION_HEADER, decideTunnelHost } from './tunnelHostDispatch';

declare module 'hono' {
  interface ContextVariableMap {
    /** W08: setup slot of an admitted agent WS upgrade; routes/agentWs.ts releases it when onOpen finishes. */
    admissionWsSetupSlot: WsSetupSlot;
  }
}

/**
 * The Node request under this one (@hono/node-server and @hono/node-ws put the
 * IncomingMessage on env.incoming). Node sets `upgrade` only on a request it
 * hands to the server's upgrade handler; one with an Upgrade header but no
 * Connection: Upgrade is served as plain HTTP and never opens a socket.
 */
function incomingOf(env: unknown): { upgrade?: boolean; socket?: UpgradeSocket } | undefined {
  return (env as { incoming?: { upgrade?: boolean; socket?: UpgradeSocket } } | undefined)?.incoming;
}

/**
 * Whether agent auth would look this credential up: `Bearer brz_…`, exactly the
 * prefix test agentAuthMiddleware (middleware/agentAuth.ts) and the WS route's
 * validateAgentToken (routes/agentWs.ts) apply before any DB work. A shape
 * check, no lookup. Anything else is refused by agent auth without a lookup, so
 * it is not agent traffic for admission; anything that passes is accounted,
 * whatever its length, because it costs the lookup admission protects. Keep it
 * in step with those two checks: a stricter test here would let requests that
 * still cost a lookup skip the caps.
 */
const AGENT_BEARER_PREFIX = 'Bearer brz_';

export function isAgentBearerShaped(header: string | undefined): boolean {
  return header !== undefined && header.startsWith(AGENT_BEARER_PREFIX);
}

export function agentAdmission(
  getGate: () => AdmissionGate | null = getAdmissionRuntime,
  getTunnelConfig: () => TunnelOriginConfig | null = getTunnelOriginConfig,
): MiddlewareHandler {
  return async (c, next) => {
    const gate = getGate();
    if (!gate || gate.mode === 'off') return next();
    const req = classifyAgentRequest(c.req.method, c.req.path);
    if (!req || req.cls === 'protected') return next();
    // Tunnel-host requests are device traffic, whatever their path: the tunnel
    // host classifier (mounted after this middleware) serves or refuses them,
    // and they never take agent capacity. Same pure decision, no I/O.
    if (decideTunnelHost(c.req.header('host'), c.req.header(TUNNEL_SITE_ASSERTION_HEADER), getTunnelConfig()).kind !== 'app') {
      return next();
    }
    // Junk GETs on the WS path (no Upgrade header) 401/404 without ever opening a
    // socket: they must not spend upgrade tokens or setup slots.
    if (req.cls === 'ws_upgrade' && c.req.header('upgrade')?.toLowerCase() !== 'websocket') return next();
    // Only agent-shaped requests are agent traffic. Without a well-formed agent
    // bearer header, agent auth refuses the request before any lookup, so it
    // must not take a bulk slot, a WS setup slot or an upgrade token meanwhile.
    if (!isAgentBearerShaped(c.req.header('authorization'))) return next();

    const decision = gate.decide(req);
    if (decision.action === 'shed') {
      // Backup progress travels on this connection (#15963).
      if (req.cls === 'ws_upgrade') noteAgentSignalRefused();
      c.set('admissionRouteLabel', req.label);
      c.set('rejectReason', req.cls === 'ws_upgrade' ? 'admission_ws_upgrade' : `admission_shed_${req.cls}`);
      c.header('Retry-After', String(decision.retryAfterSec));
      c.header('Cache-Control', 'no-store');
      return req.cls === 'ws_upgrade'
        ? c.json({ error: 'Too many agent connections right now; retry later', code: 'WS_UPGRADE_REFUSED', retryAfterSeconds: decision.retryAfterSec }, 503)
        : c.json({ error: 'Server busy; retry later', code: 'ADMISSION_SHED', retryAfterSeconds: decision.retryAfterSec }, 503);
    }

    if (decision.wsSlot) c.set('admissionWsSetupSlot', decision.wsSlot);
    try {
      await next();
    } finally {
      decision.release?.();
      // @hono/node-ws answers an accepted upgrade with a plain 200 Response;
      // anything else (401, 429, 404) never reaches onOpen, so return the slot now.
      // The token is refunded too: only completed upgrades consume rate budget.
      if (decision.wsSlot && c.res.status !== 200) {
        decision.wsSlot.release();
        decision.refund?.();
      } else if (decision.wsSlot) {
        const incoming = incomingOf(c.env);
        if (incoming && incoming.upgrade !== true) {
          // Answered as plain HTTP: no socket will open and no handler will run,
          // so the slot returns now. The token stays spent: auth work was done.
          decision.wsSlot.release();
        } else {
          // Accepted: the ws library may still abort the handshake without running
          // any handler, so the slot also returns when the upgrade socket closes.
          releaseSetupSlotOnClose(decision.wsSlot, incoming?.socket);
        }
      }
    }
  };
}
