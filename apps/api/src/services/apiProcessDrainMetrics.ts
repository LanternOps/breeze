/**
 * Prometheus series of the operator drain (#14262, services/apiProcessDrain.ts).
 * Leaf: `prom-client` and the shared registry only. Closed label sets.
 *
 * Registered on first use, which happens only with API slots configured: a
 * one-process install's /metrics carries none of them, not even their HELP.
 */
import { Counter, Gauge } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';
import type { DrainCloseOutcome, DrainMode, DrainState } from './apiProcessDrain';

const CLOSED = 'breeze_api_drain_sockets_closed_total';
const STATE = 'breeze_api_drain_state';
const STATES: DrainState[] = ['idle', 'withdrawing', 'draining', 'drained', 'shedding', 'shutdown'];

function closedCounter(): Counter<'mode' | 'outcome'> {
  return (metricsRegistry.getSingleMetric(CLOSED) as Counter<'mode' | 'outcome'> | undefined)
    ?? new Counter<'mode' | 'outcome'>({
      name: CLOSED,
      help: 'Agent sockets this process closed to drain (mode=drain), rebalance (mode=shed) or shut down (mode=shutdown). outcome=hinted: the drain frame was written to an OPEN socket first; unhinted: closed without it; failed: the close threw and the socket is tried again',
      labelNames: ['mode', 'outcome'],
      registers: [metricsRegistry],
    });
}

function stateGauge(): Gauge<'state'> {
  return (metricsRegistry.getSingleMetric(STATE) as Gauge<'state'> | undefined)
    ?? new Gauge<'state'>({
      name: STATE,
      help: '1 for this process\'s operator drain state (idle, withdrawing, draining, drained, shedding, shutdown)',
      labelNames: ['state'],
      registers: [metricsRegistry],
    });
}

export function recordDrainSocketClosed(mode: DrainMode, outcome: DrainCloseOutcome): void {
  closedCounter().inc({ mode, outcome });
}

export function recordDrainState(current: DrainState): void {
  const gauge = stateGauge();
  for (const s of STATES) gauge.set({ state: s }, s === current ? 1 : 0);
}
