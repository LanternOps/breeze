/** Consumers that need a device must make refused runs visible in worker scrapes. */
import { Counter } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';

// IDs and owner refs belong in logs, never in metric labels.
const skipped = new Counter({
  name: 'alert_device_consumer_skipped_total',
  help: 'Device-only alert consumers skipped because the alert has no device',
  labelNames: ['consumer'] as const,
  registers: [metricsRegistry],
});

export function recordAlertDeviceConsumerSkipped(consumer: 'automation' | 'flow'): void {
  skipped.inc({ consumer });
}

const eventSkipped = new Counter({
  name: 'event_device_consumer_skipped_total',
  help: 'Automation runs not started because a vendor event names no device',
  labelNames: ['event_type'] as const,
  registers: [metricsRegistry],
});

/** `eventType` is one of the fixed list in deviceSubjectEvents.ts. */
export function recordEventDeviceConsumerSkipped(eventType: string): void {
  eventSkipped.inc({ event_type: eventType });
}
