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
import { Counter, Gauge } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

/**
 * `disconnect_broadcast`: the routing disconnect channel (disconnect,
 * disconnectWhere, eviction). `credential_revocation`: the credential
 * generation channel (disconnectGeneration).
 */
export type AgentRoutingFanoutOp = 'disconnect_broadcast' | 'credential_revocation';
/** `unavailable`: no Redis client (a single process without Redis); nothing was sent. */
export type AgentRoutingFanoutResult = 'published' | 'unavailable' | 'failed' | 'timeout';
/**
 * `self`: this process published it and closed its own sockets already.
 * `fenced`: one agent of an applied message whose socket here connected after
 * the message was sent, so it was left open.
 */
export type AgentRoutingDisconnectReceived = 'applied' | 'self' | 'malformed' | 'fenced';
/** `timeout`: no answer within the bound (the attempt may still land); `failed`: rejected. */
export type AgentRoutingSubscribeFailure = 'timeout' | 'failed';
/**
 * `alone`: no other socket owner is live, so nothing ran. `checked`: every
 * socket was decided. `partial`: a batch the DB did not answer. `failed`: the
 * re-check threw.
 */
export type AgentRoutingRevalidationResult = 'alone' | 'checked' | 'partial' | 'failed';

export const AGENT_ROUTING_FANOUT_METRIC = 'breeze_agent_routing_fanout_total';
export const AGENT_ROUTING_DISCONNECT_RECEIVED_METRIC = 'breeze_agent_routing_disconnect_received_total';
export const AGENT_ROUTING_SUBSCRIBER_UP_METRIC = 'breeze_agent_routing_disconnect_subscriber_up';
export const AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC = 'breeze_agent_routing_disconnect_subscribe_failures_total';
export const AGENT_ROUTING_REVALIDATIONS_METRIC = 'breeze_agent_routing_socket_revalidations_total';
export const AGENT_ROUTING_REVALIDATION_CLOSES_METRIC = 'breeze_agent_routing_socket_revalidation_closes_total';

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

const subscriberUp: Gauge =
  existing<Gauge>(AGENT_ROUTING_SUBSCRIBER_UP_METRIC)
  ?? new Gauge({
    name: AGENT_ROUTING_SUBSCRIBER_UP_METRIC,
    help: '1 while this socket-owning process holds a confirmed subscription to the agent disconnect fan-out, 0 while it is deaf (#13656 W2c)',
    registers: [metricsRegistry],
  });

const subscribeFailures: Counter<'reason'> =
  existing<Counter<'reason'>>(AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC)
  ?? new Counter({
    name: AGENT_ROUTING_SUBSCRIBE_FAILURES_METRIC,
    help: 'Agent disconnect fan-out SUBSCRIBE attempts that failed or timed out; each is retried with backoff (#13656 W2c)',
    labelNames: ['reason'],
    registers: [metricsRegistry],
  });

const revalidations: Counter<'trigger' | 'result'> =
  existing<Counter<'trigger' | 'result'>>(AGENT_ROUTING_REVALIDATIONS_METRIC)
  ?? new Counter({
    name: AGENT_ROUTING_REVALIDATIONS_METRIC,
    help: 'Batched agent socket re-checks, the backstop for a missed disconnect fan-out message, by trigger and result (#13656 W2c)',
    labelNames: ['trigger', 'result'],
    registers: [metricsRegistry],
  });

const revalidationCloses: Counter<'trigger'> =
  existing<Counter<'trigger'>>(AGENT_ROUTING_REVALIDATION_CLOSES_METRIC)
  ?? new Counter({
    name: AGENT_ROUTING_REVALIDATION_CLOSES_METRIC,
    help: 'Agent sockets the batched re-check closed: a disconnect this process did not receive (#13656 W2c)',
    labelNames: ['trigger'],
    registers: [metricsRegistry],
  });

export function setAgentRoutingSubscriberUp(up: boolean): void {
  subscriberUp.set(up ? 1 : 0);
}

export function recordAgentRoutingSubscribeFailure(reason: AgentRoutingSubscribeFailure): void {
  subscribeFailures.inc({ reason });
}

export function recordAgentRoutingRevalidation(
  trigger: string,
  result: AgentRoutingRevalidationResult,
  closed = 0,
): void {
  revalidations.inc({ trigger, result });
  if (closed > 0) revalidationCloses.inc({ trigger }, closed);
}
