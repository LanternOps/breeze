import { describe, expect, it } from 'vitest';
import { metricsRegistry } from './metricsRegistry';
import {
  AGENT_RELAY_OUTCOMES_METRIC,
  AGENT_RELAY_QUEUE_AGE_METRIC,
  observeAgentRelayQueueAge,
  recordAgentRelayOutcome,
  type AgentRelayOutcome,
} from './agentRelayMetrics';

async function sample(metric: string, labels: Record<string, string> = {}, suffix = ''): Promise<number> {
  const found = (await metricsRegistry.getMetricsAsJSON()).find((m) => m.name === metric);
  const values = (found?.values ?? []) as Array<{ value: number; labels: Record<string, string | number>; metricName?: string }>;
  const row = values.find(
    (v) => (v.metricName ?? metric) === metric + suffix
      && Object.entries(labels).every(([k, val]) => String(v.labels[k]) === val),
  );
  return row?.value ?? 0;
}

describe('agent relay metrics', () => {
  it('counts each outcome under its own label', async () => {
    const outcomes: AgentRelayOutcome[] = [
      'sent', 'offline', 'expired', 'owner_mismatch', 'indeterminate', 'withdrawn', 'send_failed', 'local_write_failed', 'infrastructure_error',
    ];
    const before = await Promise.all(outcomes.map((outcome) => sample(AGENT_RELAY_OUTCOMES_METRIC, { outcome })));
    recordAgentRelayOutcome('owner_mismatch');
    recordAgentRelayOutcome('owner_mismatch');
    recordAgentRelayOutcome('sent');
    const after = await Promise.all(outcomes.map((outcome) => sample(AGENT_RELAY_OUTCOMES_METRIC, { outcome })));
    const delta = Object.fromEntries(outcomes.map((o, i) => [o, after[i]! - before[i]!]));
    expect(delta).toMatchObject({ owner_mismatch: 2, sent: 1, offline: 0, expired: 0 });
  });

  it('records queue age and clamps negative or non-finite values to the lowest bucket', async () => {
    const countBefore = await sample(AGENT_RELAY_QUEUE_AGE_METRIC, {}, '_count');
    const lowestBefore = await sample(AGENT_RELAY_QUEUE_AGE_METRIC, { le: '0.005' }, '_bucket');
    const sumBefore = await sample(AGENT_RELAY_QUEUE_AGE_METRIC, {}, '_sum');
    observeAgentRelayQueueAge(-3);
    observeAgentRelayQueueAge(Number.NaN);
    observeAgentRelayQueueAge(0.3);
    expect(await sample(AGENT_RELAY_QUEUE_AGE_METRIC, {}, '_count')).toBe(countBefore + 3);
    expect(await sample(AGENT_RELAY_QUEUE_AGE_METRIC, { le: '0.005' }, '_bucket')).toBe(lowestBefore + 2);
    expect(await sample(AGENT_RELAY_QUEUE_AGE_METRIC, {}, '_sum')).toBeCloseTo(sumBefore + 0.3, 6);
  });
});
