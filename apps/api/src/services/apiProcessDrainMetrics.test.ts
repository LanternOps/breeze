import { describe, expect, it } from 'vitest';
import { metricsRegistry } from './metricsRegistry';
import { recordDrainHeld, recordDrainHold, recordDrainHoldLimit, recordDrainSocketClosed, recordDrainState } from './apiProcessDrainMetrics';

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

describe('drain pacing metrics (#14773)', () => {
  it('exports the hold reason (one series at 1 while held, all 0 when not), the held seconds and the stops at the bound', async () => {
    recordDrainHold('drain', 'takers_overloaded');
    recordDrainHeld('drain', 1.5);
    recordDrainHeld('drain', 1);
    recordDrainHoldLimit('shed');
    let text = await metricsRegistry.metrics();
    expect(text).toContain('breeze_api_drain_hold{reason="takers_overloaded"} 1');
    expect(text).toContain('breeze_api_drain_hold{reason="registry_unreadable"} 0');
    expect(text).toContain('breeze_api_drain_held_seconds_total{mode="drain"} 2.5');
    expect(text).toContain('breeze_api_drain_hold_limit_total{mode="shed"} 1');
    recordDrainHold('drain', null);
    text = await metricsRegistry.metrics();
    expect(text).toContain('breeze_api_drain_hold{reason="takers_overloaded"} 0');
    expect(text).not.toMatch(/breeze_api_drain_hold\{[^}]*\} 1/);
  });
});
