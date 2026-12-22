/**
 * Slot checks and owner discovery for requests that must run on the process
 * holding an agent's socket (#13656 W3a2; the contract is in
 * services/apiSlots.ts). Mounted on /api/v1 in index.ts. With BREEZE_API_SLOTS
 * unset it passes every request through and reads nothing.
 *
 * A route only says which agent it needs (`agentOnAnotherProcess`,
 * `nameOwnerSlot`) and returns its ordinary answer. The owner is looked up here,
 * once the route has returned and its DB transaction has ended, because a Redis
 * read must never wait inside one. When no owner can be named, the route's own
 * answer goes out unchanged.
 */
import { Counter } from 'prom-client';
import type { Context, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { breezeInstanceSlot } from '../config/env';
import {
  AGENT_ON_OTHER_SLOT,
  API_SLOT_HEADER,
  API_SLOT_MISMATCH,
  apiSlotsConfigured,
  apiSlotUrl,
} from '../services/apiSlots';
import { localAgentSockets } from '../services/localAgentSockets';
import { metricsRegistry } from '../services/metricsRegistry';
import { readOwnerSlotUrl } from '../services/remoteTicketOwner';

declare module 'hono' {
  interface ContextVariableMap {
    agentOwnerLookup: { agentId: string; answer: 'refuse' | 'name_slot' };
  }
}

export const SLOT_ROUTING_METRIC = 'breeze_api_slot_routing_total';

const slotRoutingTotal: Counter<'outcome'> =
  (metricsRegistry.getSingleMetric(SLOT_ROUTING_METRIC) as Counter<'outcome'> | undefined)
  ?? new Counter({
    name: SLOT_ROUTING_METRIC,
    help: 'Requests for another API process: sent to the wrong slot, for an agent not connected here by whether the answer could name its owner, or a tunnel close relayed to the owner by whether it confirmed the send (#13656 W3a2)',
    labelNames: ['outcome'],
    registers: [metricsRegistry],
  });
for (const outcome of ['slot_mismatch', 'owner_named', 'owner_unknown', 'close_relayed', 'close_unconfirmed'] as const) {
  slotRoutingTotal.inc({ outcome }, 0);
}

/** Count a tunnel close that was relayed to the agent's process (routes/tunnels.ts). */
export function countRelayedClose(confirmed: boolean): void {
  slotRoutingTotal.inc({ outcome: confirmed ? 'close_relayed' : 'close_unconfirmed' });
}

/** Whether the proxy routed this request to a slot this process does not hold. Counted. */
export function isForAnotherSlot(c: Context): boolean {
  const asserted = c.req.header(API_SLOT_HEADER);
  if (asserted === undefined || !apiSlotsConfigured() || asserted === breezeInstanceSlot()) return false;
  slotRoutingTotal.inc({ outcome: 'slot_mismatch' });
  return true;
}

/**
 * The public prefix of a request that came through this process's slot route
 * (`/i/<slot>`), else ''. For the few answers that tell a browser a path on
 * this API. Built from this process's configuration, never from the header.
 */
export function requestSlotPrefix(c: Context): string {
  if (c.req.header(API_SLOT_HEADER) === undefined) return '';
  return apiSlotUrl(breezeInstanceSlot()) ?? '';
}

/**
 * With slots configured, whether the agent has no live socket here (one that
 * is closing or superseded does not count, #13656 W3b). The caller then
 * returns its ordinary "not connected" refusal at once, before any side effect;
 * the answer the client gets names the owner's slot if there is one. Ask it
 * after every check that can deny the caller, so a denied caller never learns a
 * slot. Ask it again when the send to the agent failed: the agent may have moved
 * since, and the client's one repeat then goes to its new process. Always false
 * with no slots configured. Makes no Redis call.
 */
export function agentOnAnotherProcess(c: Context, agentId: string): boolean {
  if (!apiSlotsConfigured() || localAgentSockets()?.hasLiveSocket(agentId)) return false;
  c.set('agentOwnerLookup', { agentId, answer: 'refuse' });
  return true;
}

/**
 * For the answer of a request this process has just served for an agent
 * connected here: its slot, so what follows comes to the same process. Nothing
 * with no slots configured.
 */
export function servedBySlot(): { slotUrl?: string } {
  const slotUrl = apiSlotUrl(breezeInstanceSlot());
  return slotUrl ? { slotUrl } : {};
}

/** With slots configured, add the owner's `slotUrl` to this request's successful JSON answer. */
export function nameOwnerSlot(c: Context, agentId: string | null): void {
  if (agentId && apiSlotsConfigured()) c.set('agentOwnerLookup', { agentId, answer: 'name_slot' });
}

export function apiSlotRouting(): MiddlewareHandler {
  return async (c, next) => {
    if (!apiSlotsConfigured()) return next();
    if (isForAnotherSlot(c)) {
      return c.json({
        error: 'This request reached a different API process than the one it was sent to. Please try again.',
        code: API_SLOT_MISMATCH,
        retryable: true,
      }, 409);
    }
    await next();
    const lookup = c.get('agentOwnerLookup');
    if (!lookup || (lookup.answer === 'refuse') === c.res.ok) return;
    const slotUrl = await readOwnerSlotUrl(lookup.agentId);
    if (lookup.answer === 'name_slot') {
      if (slotUrl) c.res = c.json({ ...(await c.res.json() as object), slotUrl }, c.res.status as ContentfulStatusCode);
      return;
    }
    // The lease can name this very slot: the agent connected here meanwhile, or
    // two processes share the name. Sending the client back would gain nothing.
    const elsewhere = slotUrl !== null && slotUrl !== apiSlotUrl(breezeInstanceSlot());
    slotRoutingTotal.inc({ outcome: elsewhere ? 'owner_named' : 'owner_unknown' });
    if (!elsewhere) return;
    c.res = c.json({
      error: 'The agent is connected to another API process. Please try again.',
      code: AGENT_ON_OTHER_SLOT,
      retryable: true,
      slotUrl,
    }, 409);
  };
}
