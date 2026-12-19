import type { Context } from 'hono';

/**
 * What `GET /health/serving` reads, all of it process-local (#14533).
 */
export interface ServingState {
  /** Shutdown has begun (index.ts `shutdownInProgress`). */
  shuttingDown: boolean;
  /**
   * Boot has run everything a routed request depends on in this process. The
   * last of it is the agent command relay consumer (index.ts
   * initializeWorkers()), which starts after the server already listens.
   */
  bootComplete: boolean;
  /** BREEZE_API_SLOTS is set: several API processes behind one proxy. */
  slotsConfigured: boolean;
  /** Not the worker role: this process runs a relay consumer. */
  relayRole: boolean;
  /**
   * Redis was unavailable when the workers started, so boot started no relay
   * consumer and will not retry (index.ts `workerInitPhase`
   * `skipped-no-redis`).
   */
  relaySkippedForRedis: boolean;
  /** This process's Redis connection is up now (services/redis.ts). */
  redisAvailable: boolean;
  /** The relay consumer runs now (jobs/agentCommandRelayWorker.ts). */
  relayConsuming: boolean;
}

export type ServingStatus = 'ok' | 'starting' | 'unavailable' | 'shutting-down';

/**
 * - `shutting-down` from the moment shutdown begins.
 * - `starting` until boot has started the relay consumer, slots or not.
 * - `unavailable` while slots are configured and the relay consumer that should
 *   run is not running: its start failed, another consumer took its shard, or
 *   boot skipped it because Redis was down and Redis is back now. Commands
 *   sent from another process to this process's agents would then fail
 *   (`offline`), so new agent sockets belong elsewhere. Read live, so a
 *   consumer that starts later makes the process serve again.
 * - Redis down now is a fault every process shares: it never takes one out.
 * - With no slots configured a failed relay start does not stop the process
 *   serving.
 */
export function servingStatus(state: ServingState): ServingStatus {
  if (state.shuttingDown) return 'shutting-down';
  if (!state.bootComplete) return 'starting';
  if (!state.slotsConfigured || !state.relayRole || state.relayConsuming) return 'ok';
  if (state.relaySkippedForRedis && !state.redisAvailable) return 'ok';
  return 'unavailable';
}

/**
 * `GET /health/serving`: whether this process takes new requests. 200 once
 * boot has started everything a routed request needs here, 503 before that,
 * while its relay consumer is down with slots configured, and from the moment
 * it begins shutting down (#14533; the decision on #14260).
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
