/**
 * Prometheus series of the operator drain (#14262, services/apiProcessDrain.ts).
 * Leaf: `prom-client`, the shared registry and the pure pacing module. Closed label sets.
 *
 * Registered on first use, which happens only with API slots configured: a
 * one-process install's /metrics carries none of them, not even their HELP.
 */
import { Counter, Gauge } from 'prom-client';
import { metricsRegistry } from './metricsRegistry';
import type { DrainCloseOutcome, DrainMode, DrainState } from './apiProcessDrain';
import { HOLD_REASONS, type HoldReason } from './apiProcessDrainPacing';

const CLOSED = 'breeze_api_drain_sockets_closed_total';
const STATE = 'breeze_api_drain_state';
const STATES: DrainState[] = ['idle', 'withdrawing', 'draining', 'drained', 'shedding', 'shutdown'];
const HOLD = 'breeze_api_drain_hold';
const HELD = 'breeze_api_drain_held_seconds_total';
const HOLD_LIMIT = 'breeze_api_drain_hold_limit_total';

function counter<L extends string>(name: string, help: string, labelNames: L[]): Counter<L> {
  return (metricsRegistry.getSingleMetric(name) as Counter<L> | undefined)
    ?? new Counter<L>({ name, help, labelNames, registers: [metricsRegistry] });
}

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

function holdGauge(): Gauge<'reason'> {
  return (metricsRegistry.getSingleMetric(HOLD) as Gauge<'reason'> | undefined)
    ?? new Gauge<'reason'>({
      name: HOLD,
      help: '1 for the reason this process\'s drain or shed holds its closes now (#14773): takers_overloaded (a taker reports admission level 1+), taker_load_unknown (a taker has no level record), no_taker, registry_unreadable, resume_dwell (the takers have read clear for less than a redial window); all 0 when not held',
      labelNames: ['reason'],
      registers: [metricsRegistry],
    });
}

export function recordDrainHold(_mode: 'drain' | 'shed', reason: HoldReason | null): void {
  const gauge = holdGauge();
  for (const r of HOLD_REASONS) gauge.set({ reason: r }, r === reason ? 1 : 0);
}

export function recordDrainHeld(mode: 'drain' | 'shed', seconds: number): void {
  counter(HELD, 'Seconds this process\'s drain (mode=drain) or shed (mode=shed) held its closes because the processes taking the agents could not (#14773)', ['mode']).inc({ mode }, seconds);
}

export function recordDrainHoldLimit(mode: 'drain' | 'shed'): void {
  counter(HOLD_LIMIT, 'Drains or sheds this process stopped because their closes were held past the bound (#14773); a stopped drain serves again unless the process is shutting down; a shed stops short', ['mode']).inc({ mode });
}
