/**
 * Cross-process agent command relay series (#13656 W2b, #4136).
 *
 * A command for an agent whose socket lives on another API process is relayed
 * through a per-shard queue. These series show how the producing process saw
 * each attempt answered, and how long a relay job waited before the consumer
 * took it.
 *
 * LEAF: `prom-client` and `metricsRegistry` are the only imports, matching
 * `services/agentRoutingMetrics.ts`.
 */
import { Counter, Histogram } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

/**
 * `send_failed`: the owner's socket write threw (the frame may be partly
 * written; never retried). `indeterminate`: no readable ack in time.
 */
export type AgentRelayOutcome =
  | 'sent'
  | 'offline'
  | 'expired'
  | 'owner_mismatch'
  | 'indeterminate'
  | 'send_failed'
  | 'infrastructure_error';

export const AGENT_RELAY_OUTCOMES_METRIC = 'breeze_agent_relay_outcomes_total';
export const AGENT_RELAY_QUEUE_AGE_METRIC = 'breeze_agent_relay_queue_age_seconds';

function existing<T>(name: string): T | undefined {
  return metricsRegistry.getSingleMetric(name) as T | undefined;
}

const outcomesTotal: Counter<'outcome'> =
  existing<Counter<'outcome'>>(AGENT_RELAY_OUTCOMES_METRIC)
  ?? new Counter({
    name: AGENT_RELAY_OUTCOMES_METRIC,
    help: 'Agent command relay attempts by outcome, as the producing process saw them; send_failed = the owner socket write threw (never retried), indeterminate = no readable ack in time (#13656 W2b, #4136)',
    labelNames: ['outcome'],
    registers: [metricsRegistry],
  });

// The relay delivery deadline is 5 s.
const queueAge: Histogram =
  existing<Histogram>(AGENT_RELAY_QUEUE_AGE_METRIC)
  ?? new Histogram({
    name: AGENT_RELAY_QUEUE_AGE_METRIC,
    help: 'Seconds an agent command relay job waited in its shard queue before the consumer took it (#13656 W2b, #4136)',
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
    registers: [metricsRegistry],
  });

/** One relay attempt's answer as the producer saw it (a retried attempt counts once per attempt). */
export function recordAgentRelayOutcome(outcome: AgentRelayOutcome): void {
  outcomesTotal.inc({ outcome });
}

/** Seconds a relay job waited in its shard queue before the consumer took it. Negative / non-finite values are clamped to 0. */
export function observeAgentRelayQueueAge(seconds: number): void {
  queueAge.observe(Number.isFinite(seconds) && seconds > 0 ? seconds : 0);
}
