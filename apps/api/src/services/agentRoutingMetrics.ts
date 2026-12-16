/**
 * Agent routing fan-out series (#13656 W2c).
 *
 * A disconnect reaches the other API processes over Redis pub/sub, and its
 * callers never wait on that: a failed publish only leaves a socket on another
 * process open until its credential or org re-check closes it. These series are
 * how a publish that fails on every call, or a receiver that never applies one,
 * is noticed.
 *
 * LEAF: `prom-client` and `metricsRegistry` are the only imports, matching
 * `services/agentWsCredentialMetrics.ts`.
 */
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

/**
 * `disconnect_broadcast`: the routing disconnect channel (disconnect,
 * disconnectWhere, eviction). `credential_revocation`: the credential
 * generation channel (disconnectGeneration).
 */
export type AgentRoutingFanoutOp = 'disconnect_broadcast' | 'credential_revocation';
/** `unavailable`: no Redis client (a single process without Redis); nothing was sent. */
export type AgentRoutingFanoutResult = 'published' | 'unavailable' | 'failed' | 'timeout';
/** `self`: this process published it and closed its own sockets already. */
export type AgentRoutingDisconnectReceived = 'applied' | 'self' | 'malformed';

export const AGENT_ROUTING_FANOUT_METRIC = 'breeze_agent_routing_fanout_total';
export const AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC = 'breeze_agent_routing_disconnect_received_total';

function existing<T>(name: string): T | undefined {
  return metricsRegistry.getSingleMetric(name) as T | undefined;
}

const fanoutTotal: Counter<'op' | 'result'> =
  existing<Counter<'op' | 'result'>>(AGENT_ROUTING_FANOUT_METRIC)
  ?? new Counter({
    name: AGENT_ROUTING_FANOUT_METRIC,
    help: 'Agent disconnect fan-out publishes to the other API processes, by channel and result (#13656 W2c)',
    labelNames: ['op', 'result'],
    registers: [metricsRegistry],
  });

const receivedTotal: Counter<'result'> =
  existing<Counter<'result'>>(AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC)
  ?? new Counter({
    name: AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC,
    help: 'Agent disconnect fan-out messages this process received, by result (#13656 W2c)',
    labelNames: ['result'],
    registers: [metricsRegistry],
  });

export function recordAgentRoutingFanout(op: AgentRoutingFanoutOp, result: AgentRoutingFanoutResult): void {
  fanoutTotal.inc({ op, result });
}

export function recordAgentRoutingDisconnectReceived(result: AgentRoutingDisconnectReceived): void {
  receivedTotal.inc({ result });
}
