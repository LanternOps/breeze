import type { Context } from 'hono';

/**
 * `GET /health/serving`: whether this process takes new requests. 200 while it
 * does, 503 from the moment it begins shutting down (#14533).
 *
 * The probe of a proxy with more than one API upstream. It is process-local on
 * purpose: no database, Redis or queue check. A fault every process shares
 * would fail every process's probe at once and the proxy would answer 503
 * itself; `/ready` measures those shared dependencies and keeps doing so for
 * the deploy admission gate and external load balancers.
 *
 * `/health` and `/health/live` cannot stand in for it: after `server.close()`
 * a connection the proxy already holds keeps being served through the drain,
 * and they answer 200 on it.
 *
 * Unauthenticated, so it says nothing beyond serving or shutting down.
 */
export function servingProbe(isShuttingDown: () => boolean) {
  return (c: Context) => (isShuttingDown()
    ? c.json({ status: 'shutting-down' }, 503)
    : c.json({ status: 'ok' }));
}
