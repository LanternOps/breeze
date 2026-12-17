/**
 * Slot URLs (#13656 W3a2): how a browser or a viewer reaches one given API
 * process through the proxy. This file is the only place that builds one.
 *
 * A remote session works only on the process that holds the agent's socket.
 * With several processes the proxy may pick another one, so every process has a
 * stable name, its slot (BREEZE_INSTANCE_SLOT), and the proxy has one route per
 * slot listed in BREEZE_API_SLOTS.
 *
 * The contract, shared by the API, the proxy and the clients:
 *
 *   1. Form. `/i/<slot>` goes in front of the whole API path, on the origin the
 *      client already uses: `/i/api-2/api/v1/tunnels`. The proxy removes it, so
 *      no API route ever sees it in its path. A host-mode tunnel owns the root
 *      of its own origin, so there the slot is in the leftmost DNS label:
 *      `<tunnel uuid>--<slot>.<suffix>`. `/i/<code>`, the invite landing page,
 *      is a different path and keeps its route: a slot route starts
 *      `/i/<slot>/api/`.
 *   2. What can be routed. Remote sessions and the live session list only:
 *      /remote/sessions, /desktop-ws, /tunnels, /tunnel-ws, /tunnel-http,
 *      /vnc-viewer and /devices/<id>/sessions/live, under /api/v1. Agent routes
 *      are left out on purpose: edge rules match them by their path. Anything
 *      else under `/i/<slot>/api/`, and any slot that is not configured, is a
 *      404 from the proxy and never falls through to the pool.
 *   3. Proxy. A slot route has one upstream and is otherwise the shipped API
 *      route: the same client-certificate header stages, the same remote-access
 *      barrier, WebSocket upgrades passed through and long-lived ones never cut
 *      by it. No routed family streams a response (SSE), so none sets a flush
 *      interval; one that does must. It asserts the slot it routed to in
 *      X-Breeze-Api-Slot and removes a client's own copy everywhere.
 *   4. A slot is routing, never authority. Every authentication, authorization,
 *      ticket and generation check runs on the receiving process as on any
 *      other route.
 *   5. The wrong process. A request whose asserted slot is not this process's is
 *      refused before any route runs: 409 `API_SLOT_MISMATCH`. A setup request
 *      for an agent whose socket another process holds is refused after its
 *      authorization and before any side effect: 409 `AGENT_ON_OTHER_SLOT`
 *      with `slotUrl`. When no other owner can be named, the route's ordinary
 *      refusal goes out. Both are `retryable`. A ticket for another socket
 *      generation is refused at the upgrade (401) and is spent; the client
 *      mints another, which names the current owner.
 *   6. Clients. They send each request as they always did. On
 *      `AGENT_ON_OTHER_SLOT` they repeat it once under `slotUrl`, and they open
 *      a ticket's URL under the `slotUrl` that came with the ticket. They never
 *      make a slot URL themselves, never keep one for a later connection (the
 *      viewer posts the late ICE candidates of one offer where that offer was
 *      accepted), and ignore one that is not exactly `/i/<slot>`.
 *
 * With BREEZE_API_SLOTS unset, which is every one-process install, none of this
 * exists: no answer carries a slot URL and nothing is asked of Redis.
 */
import { breezeApiSlots } from '../config/env';

/** Set by the proxy on a slot route, to the slot it routed to. Lowercase for `c.req.header`. */
export const API_SLOT_HEADER = 'x-breeze-api-slot';

const SLOT_URL_PREFIX = '/i/';

export const API_SLOT_MISMATCH = 'API_SLOT_MISMATCH';
export const AGENT_ON_OTHER_SLOT = 'AGENT_ON_OTHER_SLOT';

export function apiSlotsConfigured(): boolean {
  return breezeApiSlots().length > 0;
}

/**
 * `/i/<slot>`, or `undefined` for no slot and for one the proxy has no route
 * to. The name may come from a Redis record, so it is never used unless the
 * configuration lists it.
 */
export function apiSlotUrl(slot: string | null | undefined): string | undefined {
  return slot && breezeApiSlots().includes(slot) ? `${SLOT_URL_PREFIX}${slot}` : undefined;
}

/** The slot in a URL made by {@link apiSlotUrl}, for the host-mode form. */
export function slotOfUrl(slotUrl: string | undefined): string | null {
  return slotUrl ? slotUrl.slice(SLOT_URL_PREFIX.length) : null;
}
