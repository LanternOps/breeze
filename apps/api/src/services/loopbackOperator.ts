/**
 * A request from inside this container (#14262): its TCP peer is loopback and
 * it carries no forwarding header, so no proxy relayed it. The operator drain
 * routes (routes/apiProcessDrain.ts) accept only these, and the FORCE_HTTPS
 * redirect lets them through (middleware/security.ts): a deploy tool calls
 * http://127.0.0.1:3001 from `docker compose exec`. Leaf module.
 */
import type { Context } from 'hono';
import { directPeerAddress } from './metricsScrapeAuth';

export const OPERATOR_PATH_PREFIX = '/ops/api-process/';

const LOOPBACK = new Set(['127.0.0.1', '::1']);
/** Any one of these means a proxy (ours, a CDN or another) relayed the request. */
const FORWARDING_HEADERS = [
  'forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip',
  'cf-connecting-ip', 'true-client-ip',
];

/** The TCP peer of this request, IPv4-mapped addresses unmapped; never a forwarded one. */
export function socketPeer(c: Context): string | undefined {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const socket = env?.incoming?.socket;
  return socket ? directPeerAddress(socket) : undefined;
}

export function isLoopbackOperatorRequest(c: Context): boolean {
  const peer = socketPeer(c);
  if (!peer || !LOOPBACK.has(peer)) return false;
  return FORWARDING_HEADERS.every((name) => c.req.header(name) === undefined);
}
