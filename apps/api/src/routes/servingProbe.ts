import type { Context } from 'hono';

/**
 * What `GET /health/serving` reads, all of it process-local (#14533).
 */
export interface ServingState {
  /** Shutdown has begun (index.ts `shutdownInProgress`). */
  shuttingDown: boolean;
  /**
   * Boot has finished `initializeWorkers()`, whether or not the agent command
   * relay consumer started there. The server listens before that.
   */
  bootComplete: boolean;
  /**
   * An operator drain runs on this process (#14262, services/apiProcessDrain.ts).
   * Only with API slots configured; one process never drains.
   */
  draining?: boolean;
}

export type ServingStatus = 'ok' | 'starting' | 'draining' | 'shutting-down';

/**
 * - `shutting-down` from the moment shutdown begins.
 * - `starting` until boot is complete.
 * - `draining` while an operator drain runs (#14262): withdrawn before the
 *   drain closes its first socket, so the proxy has ejected the process by then.
 * - `ok` otherwise. Nothing else counts (round 3 of #14533): not Redis, not
 *   the relay consumer. Gating on the consumer ejected every process for good
 *   after a Redis outage they all shared at boot. With slots configured the
 *   consumer restarts on its own instead (jobs/agentCommandRelayWorker.ts
 *   `startAgentCommandRelayRecovery`).
 */
export function servingStatus(state: ServingState): ServingStatus {
  if (state.shuttingDown) return 'shutting-down';
  if (!state.bootComplete) return 'starting';
  if (state.draining) return 'draining';
  return 'ok';
}

/**
 * `GET /health/serving`: whether this process takes new requests. 200 once
 * boot is complete, 503 before that and from the moment it begins shutting
 * down (#14533; the decision on #14260).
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
 * Unauthenticated, so it says nothing beyond its one-word status.
 */
export function servingProbe(state: () => ServingState) {
  return (c: Context) => {
    const status = servingStatus(state());
    return status === 'ok' ? c.json({ status }) : c.json({ status }, 503);
  };
}
