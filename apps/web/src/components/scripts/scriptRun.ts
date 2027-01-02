/** One run of a script, as the lists of runs, the details window and the stop question hold it. */
import type { TFunction } from 'i18next';
import type { AiInitiatorKind, CancelState, ExecutionStatus } from '@breeze/shared';
import type { RunContextValue } from '@/components/common/RunContext';
import { formatDateTime as formatUserDateTime, formatTime as formatUserTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import type { RestorePointBadgeOutcome } from '../restorePoints/RestorePointBadge';
import { isPastDeadline } from './executionStatus';
export type { ExecutionStatus } from '@breeze/shared';

// #4767 — the only statuses a Stop request is meaningful against. `cancelling`
// is offered no new stop: it gets the disabled "Stopping…" in its place.
const CANCELLABLE_STATUSES: ReadonlySet<ExecutionStatus> = new Set<ExecutionStatus>(['pending', 'queued', 'running']);
/** Not one that waited past its deadline either: its device will not get it any more. */
export const isStoppable = (run: Pick<ScriptExecution, 'status' | 'deliverBy'>): boolean =>
  CANCELLABLE_STATUSES.has(run.status) && !isPastDeadline(run.status, run.deliverBy);

// #2698: per-run summary of the script custom-field write-back. Mirrors
// `ScriptCustomFieldWriteSummary` in apps/api/src/db/schema/scripts.ts — kept
// as a local type rather than a cross-package import since apps/web does not
// depend on apps/api. `rejected.reason` is one of the
// CustomFieldWriteRejection values documented in
// apps/api/src/services/customFields/scriptWriteBack.ts.
export type ScriptCustomFieldWriteResult = {
  applied: string[];
  rejected: Array<{ key: string; reason: string }>;
};

export type ScriptRunParameters = Record<string, string | number | boolean>;

/**
 * Three routes send runs: the runs of a script, the runs of a device and one
 * run. What only some of them send is optional, and drawn only where it is there.
 */
export type ScriptExecution = {
  id: string;
  scriptId: string;
  scriptName: string;
  // #9935 — the script's ownership, so a catalog script and its imported copy
  // (same name) are told apart. All null when the script has since been
  // deleted. Only the runs of a device have it.
  scriptIsSystem?: boolean | null;
  scriptOrgId?: string | null;
  scriptPartnerId?: string | null;
  deviceId: string;
  deviceHostname: string;
  /** #14316: the device's display name, when set; the Device cell prefers it over the hostname. */
  deviceDisplayName?: string | null;
  /** A value outside the enum, which a newer server could send, is shown as it is. */
  status: ExecutionStatus;
  // NULL from the API for any execution the agent hasn't picked up yet
  // (`pending`) — `started_at` is only ever written once a run actually
  // starts.
  startedAt?: string | null;
  /** When the run was asked for: the only time a run that waits for its device has. */
  createdAt?: string | null;
  completedAt?: string | null;
  /** Null when the run ended without one (it never ran, or nothing came back). */
  exitCode?: number | null;
  /** Why the run did not end well, in the words of the server or the agent. */
  errorMessage?: string | null;
  /** The last line of the output. The runs of a device have it in place of stdout and stderr. */
  excerpt?: string;
  stdout?: string | null;
  stderr?: string | null;
  // #4342 W2 — set once the retention job removed stdout/stderr (ISO).
  outputPurgedAt?: string | null;
  duration?: number; // in seconds
  // NULL/absent for every run that emitted no `::breeze:custom-fields::`
  // marker. Only the record of one run has it.
  customFieldResult?: ScriptCustomFieldWriteResult | null;
  // #4759 W08 — the newest System Restore ledger row for this execution. Only
  // the record of one run has it. NULL/absent when Breeze never asked. status
  // 'requested' means the device has not reported.
  restorePoint?: RestorePointBadgeOutcome | null;
  // #4885 — the runtime values this execution was submitted with. Powers "Run again".
  parameters?: ScriptRunParameters | null;
  // #4888 — the run context this execution actually used. NULL/absent means
  // the row predates the column and is genuinely unknown; RunContextChip
  // renders that as "Not recorded" rather than guessing "System".
  runAs?: RunContextValue | null;
  targetSessionId?: number | null;
  // #4767 — set once a stop was requested; drives resolveExecutionStatusLabel's
  // "too late" / "stop failed" copy once the execution reaches a terminal
  // status. Absent/null means no cancel was ever requested.
  cancelState?: CancelState | null;
  // #13159 — status held when the stop was requested; pending/queued + cancelled = never delivered.
  cancelPrevStatus?: ExecutionStatus | null;
  // #13116 — when a run still waiting for delivery expires undelivered (ISO).
  // Only the runs of a device have it; null: delivered, finished, or no deadline recorded.
  deliverBy?: string | null;
  // #5022 W02 — who DECIDED this run. Only the runs of a device have it.
  // null/absent means "AI initiation not recorded", never "a human did this".
  aiInitiatorKind?: AiInitiatorKind | null;
  hasAiOrigin?: boolean;
  // #9563 — the device's own status (devices.status). Lets a `queued` run say
  // "device offline" only when the device really is offline, rather than
  // whenever no agent session took the command.
  deviceStatus?: string | null;
  /** The organization of the device. Only the record of one run has it. */
  deviceOrgId?: string | null;
};

/** Same rule as the device list: displayName || hostname (#14316). */
export function executionDeviceName(e: Pick<ScriptExecution, 'deviceHostname' | 'deviceDisplayName'>): string {
  return e.deviceDisplayName || e.deviceHostname || '';
}

/** The reason to show beside the status. A run that completed has none, whatever was left in its record. */
export function executionReason(e: Pick<ScriptExecution, 'status' | 'errorMessage'>): string | null {
  return e.status === 'completed' ? null : e.errorMessage?.trim() || null;
}

/** When a run that still waits for its device expires; null for one that does not wait, or whose deadline has passed (#14316). */
export function expiryOf({ status, deliverBy }: Pick<ScriptExecution, 'status' | 'deliverBy'>): Date | null {
  if (!deliverBy || (status !== 'queued' && status !== 'pending') || isPastDeadline(status, deliverBy)) return null;
  const when = new Date(deliverBy);
  return Number.isNaN(when.getTime()) ? null : when;
}

export function formatDuration(seconds?: number): string {
  if (seconds === undefined || seconds === null) return '—';
  const part = (value: number, unit: 'hour' | 'minute' | 'second') => formatNumber(value, { style: 'unit', unit, unitDisplay: 'narrow' });
  if (seconds < 1) return `<${part(1, 'second')}`;
  const whole = Math.round(seconds);
  if (whole < 60) return part(whole, 'second');
  if (whole < 3600) return `${part(Math.floor(whole / 60), 'minute')} ${part(whole % 60, 'second')}`;
  return `${part(Math.floor(whole / 3600), 'hour')} ${part(Math.floor((whole % 3600) / 60), 'minute')}`;
}

/**
 * No route returns `script_executions.duration` — only `startedAt`/`completedAt`
 * are on the wire. Prefer an explicit `duration` if a future payload ever
 * supplies one, else derive it from the two timestamps, else give up honestly.
 */
export function computeDurationSeconds(execution: Pick<ScriptExecution, 'duration' | 'startedAt' | 'completedAt'>): number | undefined {
  if (execution.duration !== undefined && execution.duration !== null) return execution.duration;
  if (!execution.startedAt || !execution.completedAt) return undefined;
  const start = new Date(execution.startedAt).getTime();
  const end = new Date(execution.completedAt).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return undefined;
  return Math.max(0, (end - start) / 1000);
}

/** The whole date and time, for the details window and for what a short time stands for. */
export function runDateTime(value: string, timezone?: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatUserDateTime(date, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: timezone,
  });
}

/** The time in a row: the clock alone for today, "Yesterday", else the date. The days are those of `timezone`. */
export function shortRunTime(value: string, t: TFunction<'scripts'>, timezone?: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const day = (of: Date) => formatUserDateTime(of, { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: timezone });
  const clock = { hour: '2-digit', minute: '2-digit', timeZone: timezone } as const;
  const now = Date.now();
  if (day(date) === day(new Date(now))) return formatUserTime(date, clock);
  if (day(date) === day(new Date(now - 86_400_000))) {
    return t('scripts:executionHistory.relativeTime.yesterday', { time: formatUserTime(date, clock) });
  }
  return formatUserDateTime(date, { month: 'short', day: 'numeric', ...clock });
}
