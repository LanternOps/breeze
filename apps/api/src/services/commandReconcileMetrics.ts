/**
 * Command reconcile series (#14621, spec §9.4). LEAF: `prom-client` and
 * `metricsRegistry` are the only imports, like the other agent-socket metrics.
 */
import { Counter, Histogram } from 'prom-client';
import type { ReconcileState } from '@breeze/shared';
import { metricsRegistry } from './metricsRegistry';

function counter<L extends string>(name: string, help: string, labelNames: readonly L[], labels: ReadonlyArray<Record<L, string>>): Counter<L> {
  const series = (metricsRegistry.getSingleMetric(name) as Counter<L> | undefined)
    ?? new Counter<L>({ name, help, labelNames: [...labelNames], registers: [metricsRegistry] });
  for (const label of labels) series.inc(label as never, 0);
  return series;
}

const requests = counter('breeze_command_reconcile_requests_total',
  'Reconcile requests written to an agent (#14621)', [], []);
requests.inc(0);

const commandsAsked = counter('breeze_command_reconcile_commands_asked_total',
  'Commands named in those requests (#14621)', [], []);
commandsAsked.inc(0);

/** Why a connection's look at its open commands ended without an ask. A later one takes them up, if the socket lives. */
export type ReconcileDeferral = 'over_budget' | 'lease_moved' | 'lease_unavailable' | 'failed';
const deferrals = counter('breeze_command_reconcile_deferrals_total',
  'Reconcile asks put off: over the budget of the process or the agent, no presence lease to answer under, or a failed read or write (#14621)', ['reason'],
  (['over_budget', 'lease_moved', 'lease_unavailable', 'failed'] as const).map((reason) => ({ reason })));

const answers = counter('breeze_command_reconcile_answers_total',
  'What agents answered about a command (#14621)', ['state'],
  (['running', 'finished', 'never_accepted', 'indeterminate'] as const).map((state) => ({ state })));

/** Why a hello or a whole answer counted for nothing. */
export type ReconcileDropReason =
  | 'malformed' | 'other_session' | 'unknown_request' | 'other_store' | 'too_late' | 'not_current' | 'lease_moved' | 'lease_unavailable';
const dropped = counter('breeze_command_reconcile_frames_dropped_total',
  'Reconcile frames from an agent that were not acted on, by the rule they failed (#14621)', ['reason'],
  ([
    'malformed', 'other_session', 'unknown_request', 'other_store', 'too_late', 'not_current', 'lease_moved', 'lease_unavailable',
  ] as const).map((reason) => ({ reason })));

/**
 * What became of a command the agent says it never accepted: sent again
 * (`unconfirmed`: the write threw, so it may have been), or failed at once. The
 * others leave the row to end at its deadline: the records do not support it, or
 * could not be read, it waited too long for its turn, it may not be delivered any
 * more, something else happened to it first, or the write was not made.
 * `check_failed` is not the end of it: whether it may be delivered could not be
 * read, so it is tried again on the same connection and counted again then.
 */
const OUTCOMES = [
  'resent', 'unconfirmed', 'not_received',
  'not_believed', 'evidence_unavailable', 'over_budget', 'not_eligible', 'check_failed', 'changed', 'not_written',
] as const;
export type ReconcileOutcome = (typeof OUTCOMES)[number];
const outcomes = counter('breeze_command_reconcile_outcomes_total',
  'What the server did about a command the agent never accepted (#14621)', ['outcome'],
  OUTCOMES.map((outcome) => ({ outcome })));

const RESOLUTION = 'breeze_command_reconcile_resolution_seconds';
const resolution = (metricsRegistry.getSingleMetric(RESOLUTION) as Histogram | undefined) ?? new Histogram({
  name: RESOLUTION,
  help: 'From the agent\'s hello to a re-send or an early failure of one of its commands (#14621)',
  buckets: [0.1, 0.5, 1, 5, 15, 60, 120, 300, 900],
  registers: [metricsRegistry],
});

export const recordReconcileRequest = (commands: number): void => { requests.inc(); commandsAsked.inc(commands); };
export const recordReconcileDeferral = (reason: ReconcileDeferral): void => deferrals.inc({ reason });
export const recordReconcileAnswer = (state: ReconcileState): void => answers.inc({ state });
export const recordReconcileDrop = (reason: ReconcileDropReason): void => dropped.inc({ reason });
export const recordReconcileOutcome = (outcome: ReconcileOutcome): void => outcomes.inc({ outcome });
export const observeReconcileResolution = (seconds: number): void => resolution.observe(seconds);
