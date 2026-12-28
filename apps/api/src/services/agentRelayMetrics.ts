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
import { Counter, Gauge, Histogram } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

/**
 * `send_failed`: the owner's socket write threw (the frame may be partly
 * written; never retried). `indeterminate`: no readable ack in time.
 * `withdrawn`: no ack in time either, but the owner had not taken it, so nothing
 * was written and the caller was answered `expired` (#15336).
 * `local_write_failed`: the same throw on this process's own socket, with no
 * relay involved (#14621 W2).
 */
export type AgentRelayOutcome =
  | 'sent'
  | 'offline'
  | 'expired'
  | 'owner_mismatch'
  | 'indeterminate'
  | 'withdrawn'
  | 'send_failed'
  | 'local_write_failed'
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
    help: 'Agent command relay attempts by outcome, as the producing process saw them; send_failed = the owner socket write threw (never retried), local_write_failed = this process socket write threw (no relay; never retried), indeterminate = no readable ack in time, withdrawn = no ack in time and the owner had not taken the relay, so nothing was sent (#13656 W2b, #4136, #15336)',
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

export const AGENT_COMMAND_RELAY_CONSUMER_RUNNING_METRIC = 'breeze_agent_command_relay_consumer_running';

/** Read at scrape time; jobs/agentCommandRelayWorker.ts installs it. */
let relayConsumerRunning: () => boolean = () => false;

/** Install the reader of whether this process's relay consumer runs now (#14533). */
export function observeAgentCommandRelayConsumer(read: () => boolean): void {
  relayConsumerRunning = read;
}

const existingRunningGauge = metricsRegistry.getSingleMetric(AGENT_COMMAND_RELAY_CONSUMER_RUNNING_METRIC);
if (!existingRunningGauge) {
  new Gauge({
    name: AGENT_COMMAND_RELAY_CONSUMER_RUNNING_METRIC,
    help: '1 while this process consumes its agent command relay shard, 0 while it does not (not started, start failed or skipped, shard lost, or a worker-role process, which runs none). With BREEZE_API_SLOTS set a consumer that is not running is restarted with backoff (#14533)',
    registers: [metricsRegistry],
    collect() {
      this.set(relayConsumerRunning() ? 1 : 0);
    },
  });
}
