/**
 * Cluster waiter series (#13656 W2d): the id-only signals that reach a waiter
 * on another API process (services/clusterWaiters.ts).
 *
 * A signal is at-most-once pub/sub. A waiter that misses one waits out its own
 * timeout, as it did before W2d, so nothing here pages: these series show how
 * often that happens, and whether a process is deaf.
 *
 * LEAF: `prom-client` and `metricsRegistry` are the only imports, matching
 * `services/agentRoutingMetrics.ts`.
 */
import { Counter, Gauge } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

/** `resolved`: the owner wrote the result where the waiter can read it. `cancel`: cancel by id prefix. */
export type ClusterWaiterOp = 'resolved' | 'cancel';
/**
 * `published`: Redis accepted it. `no_peer`: no other API process is known to
 * be running, so nothing was sent (one process: no Redis command).
 * `unavailable`: no usable Redis client. `failed` / `timeout`: the PUBLISH
 * failed, or had no answer within the deadline. `invalid`:
 * the signal could not be put on the wire (an id or code outside the wire's
 * rules, or a cancel its namespace takes from no other process); nothing was
 * sent.
 */
export type ClusterWaiterPublishResult = 'published' | 'no_peer' | 'unavailable' | 'failed' | 'timeout' | 'invalid';
/**
 * `resolved` / `cancelled`: a local waiter was settled. `no_waiter`: no local
 * waiter had that id (it timed out already, or is on another process).
 * `self`: this process sent it. `rejected`: not a well-formed signal (an
 * unknown or extra field among them), a resolve for a namespace that takes no
 * remote resolve, or a cancel whose prefix or code is not the shape its
 * namespace declares for a remote cancel. `unknown_namespace`: no waiter set of that name in this process.
 */
export type ClusterWaiterReceived = 'resolved' | 'cancelled' | 'no_waiter' | 'self' | 'rejected' | 'unknown_namespace';
/** Why the subscription is down, as for the agent disconnect subscriber. */
export type ClusterWaiterSubscribeFailure = 'unavailable' | 'timeout' | 'failed' | 'lost';

export const CLUSTER_WAITER_PUBLISHED_METRIC = 'breeze_cluster_waiter_signals_published_total';
export const CLUSTER_WAITER_RECEIVED_METRIC = 'breeze_cluster_waiter_signals_received_total';
export const CLUSTER_WAITER_SUBSCRIBER_UP_METRIC = 'breeze_cluster_waiter_subscriber_up';
export const CLUSTER_WAITER_SUBSCRIBE_FAILURES_METRIC = 'breeze_cluster_waiter_subscribe_failures_total';

function existing<T>(name: string): T | undefined {
  return metricsRegistry.getSingleMetric(name) as T | undefined;
}

const publishedTotal: Counter<'ns' | 'op' | 'result'> =
  existing<Counter<'ns' | 'op' | 'result'>>(CLUSTER_WAITER_PUBLISHED_METRIC)
  ?? new Counter({
    name: CLUSTER_WAITER_PUBLISHED_METRIC,
    help: 'Cluster waiter signals this process sent to the other API processes, by waiter set, op and result (#13656 W2d)',
    labelNames: ['ns', 'op', 'result'],
    registers: [metricsRegistry],
  });

const receivedTotal: Counter<'ns' | 'op' | 'result'> =
  existing<Counter<'ns' | 'op' | 'result'>>(CLUSTER_WAITER_RECEIVED_METRIC)
  ?? new Counter({
    name: CLUSTER_WAITER_RECEIVED_METRIC,
    help: 'Cluster waiter signals this process received, by waiter set, op and result; no_waiter: no matching waiter here (it already ended, or waits on another process) (#13656 W2d)',
    labelNames: ['ns', 'op', 'result'],
    registers: [metricsRegistry],
  });

const subscriberUp: Gauge =
  existing<Gauge>(CLUSTER_WAITER_SUBSCRIBER_UP_METRIC)
  ?? new Gauge({
    name: CLUSTER_WAITER_SUBSCRIBER_UP_METRIC,
    help: '1 while this API process holds a confirmed subscription to the cluster waiter signals, 0 while it is deaf (#13656 W2d)',
    registers: [metricsRegistry],
  });

const subscribeFailures: Counter<'reason'> =
  existing<Counter<'reason'>>(CLUSTER_WAITER_SUBSCRIBE_FAILURES_METRIC)
  ?? new Counter({
    name: CLUSTER_WAITER_SUBSCRIBE_FAILURES_METRIC,
    help: 'Cluster waiter subscription attempts that failed or were lost, by reason (#13656 W2d)',
    labelNames: ['reason'],
    registers: [metricsRegistry],
  });

export function recordClusterWaiterPublished(ns: string, op: ClusterWaiterOp, result: ClusterWaiterPublishResult): void {
  publishedTotal.inc({ ns, op, result });
}

/** `ns` is `unknown` for a message whose namespace is not one of this process's (bounded label set). */
export function recordClusterWaiterReceived(ns: string, op: ClusterWaiterOp | 'unknown', result: ClusterWaiterReceived): void {
  receivedTotal.inc({ ns, op, result });
}

export function setClusterWaiterSubscriberUp(up: boolean): void {
  subscriberUp.set(up ? 1 : 0);
}

export function recordClusterWaiterSubscribeFailure(reason: ClusterWaiterSubscribeFailure): void {
  subscribeFailures.inc({ reason });
}
