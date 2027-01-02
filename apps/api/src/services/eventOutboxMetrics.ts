/**
 * What becomes of event deliveries that did not succeed at once
 * (services/eventOutbox.ts).
 *
 * LEAF: `prom-client` and `metricsRegistry` are the only imports.
 */
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

export const EVENT_DELIVERY_RETRY_METRIC = 'breeze_event_delivery_retry_total';

/**
 * `stored`: a handler failed and will run again. `delivered`: a later run
 * succeeded. `failed`: a later run failed, another follows. `given_up`: no run
 * follows; the event never reached this subscriber.
 */
export type EventDeliveryRetryOutcome = 'stored' | 'delivered' | 'failed' | 'given_up';

const retryTotal: Counter<'subscriber' | 'outcome'> =
  (metricsRegistry.getSingleMetric(EVENT_DELIVERY_RETRY_METRIC) as Counter<'subscriber' | 'outcome'> | undefined)
  ?? new Counter({
    name: EVENT_DELIVERY_RETRY_METRIC,
    help: 'Event deliveries that did not succeed at once, by subscriber ("*": the whole event) and outcome; given_up means the event never reached the subscriber',
    labelNames: ['subscriber', 'outcome'],
    registers: [metricsRegistry],
  });

/** `subscriber` is a registered subscriber id or '*', so the series stay few. */
export function recordEventDeliveryRetry(subscriber: string, outcome: EventDeliveryRetryOutcome, count = 1): void {
  retryTotal.inc({ subscriber, outcome }, count);
}
