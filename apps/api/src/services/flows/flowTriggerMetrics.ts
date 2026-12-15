/**
 * Tool catalog W04 (#5219), plan Task A9 — the trigger refusals an operator
 * must be able to see (Review Focus "event storms and loops").
 *
 * A LEAF module (`prom-client` + `../metricsRegistry`), registered where the
 * work happens: the schedule tick and the event subscriber run in the worker
 * role, which never loads routes/metrics.ts (the aiOperatorOutboxMetrics.ts
 * rationale).
 */
import { Counter } from 'prom-client';
import type { FlowAdmissionRefusal } from '@breeze/shared';

import { metricsRegistry } from '../metricsRegistry';
import type { FleetSelectorName } from './builtins/runScriptOnTargets';

// `code` is one of FLOW_ADMISSION_REFUSALS (bounded cardinality): the active
// cap (W04) or a monthly cap (W05, #5220 Decision 15).
const scheduleAdmissionRefused = new Counter({
  name: 'flow_schedule_admission_refused_total',
  help: 'Scheduled flow fires refused at admission (active-run or monthly cap) for one org; the occurrence is not retried',
  labelNames: ['code'] as const,
  registers: [metricsRegistry],
});

const eventAdmissionRefused = new Counter({
  name: 'flow_event_admission_refused_total',
  help: 'Event-triggered flow runs refused at admission (active-run or monthly cap) for one org; the event is not retried for that flow',
  labelNames: ['code'] as const,
  registers: [metricsRegistry],
});

const eventCovered = new Counter({
  name: 'flow_event_covered_total',
  help: 'Events that started no run because another run of the flow has the device within its quiet period or is still active on it',
  registers: [metricsRegistry],
});

const eventRateLimited = new Counter({
  name: 'flow_event_rate_limited_total',
  help: 'Events dropped because a flow already started its limit of event runs in one org this minute; the event is not retried for that flow',
  registers: [metricsRegistry],
});

const chainDepthRefused = new Counter({
  name: 'flow_chain_depth_refused_total',
  help: 'Events that would have started a flow run past the maximum chain depth (loop guard)',
  registers: [metricsRegistry],
});

// #12418 W02: `selector` is the step input key that named the devices (bounded: FleetSelectorName).
const fleetStepAiCeilingRefused = new Counter({
  name: 'flow_fleet_step_ai_ceiling_refused_total',
  help: 'Fleet steps of AI-initiated flow runs refused because their selection was above the AI device ceiling',
  labelNames: ['selector'] as const,
  registers: [metricsRegistry],
});

export function recordFlowScheduleAdmissionRefused(code: FlowAdmissionRefusal): void {
  scheduleAdmissionRefused.inc({ code });
}

export function recordFlowEventAdmissionRefused(code: FlowAdmissionRefusal): void {
  eventAdmissionRefused.inc({ code });
}

export function recordFlowEventCovered(): void {
  eventCovered.inc();
}

export function recordFlowEventRateLimited(): void {
  eventRateLimited.inc();
}

export function recordFlowChainDepthRefused(): void {
  chainDepthRefused.inc();
}

export function recordFleetStepAiCeilingRefused(labels: { selector: FleetSelectorName }): void {
  fleetStepAiCeilingRefused.inc(labels);
}
