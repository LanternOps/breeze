import { describe, expect, it } from 'vitest';
import { metricsRegistry } from './metricsRegistry';
import { recordDrainSocketClosed, recordDrainState } from './apiProcessDrainMetrics';

describe('operator drain metrics (#14262)', () => {
  it('registers nothing until a drain records something, so one process exports none of them', async () => {
    expect(metricsRegistry.getSingleMetric('breeze_api_drain_state')).toBeUndefined();
    expect(metricsRegistry.getSingleMetric('breeze_api_drain_sockets_closed_total')).toBeUndefined();
    expect(await metricsRegistry.metrics()).not.toContain('breeze_api_drain_');
  });

  it('exports the state and the closes once a drain records them', async () => {
    recordDrainState('draining');
    recordDrainSocketClosed('drain', 'hinted');
    recordDrainSocketClosed('drain', 'hinted');
    recordDrainSocketClosed('shutdown', 'failed');
    const text = await metricsRegistry.metrics();
    expect(text).toContain('breeze_api_drain_state{state="draining"} 1');
    expect(text).toContain('breeze_api_drain_state{state="idle"} 0');
    expect(text).toContain('breeze_api_drain_sockets_closed_total{mode="drain",outcome="hinted"} 2');
    expect(text).toContain('breeze_api_drain_sockets_closed_total{mode="shutdown",outcome="failed"} 1');
  });
});
