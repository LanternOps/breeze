/**
 * Single source of truth for script-execution status presentation.
 *
 * Both ExecutionHistory and ExecutionDetails previously kept private 5-member
 * maps keyed on a private 5-member union, while the DB enum has 8 values. Both
 * indexed the map unguarded, so a `queued` or `cancelled` row crashed the whole
 * list render (#3525). Keying these maps on the SHARED union makes a missing
 * member a `tsc --noEmit` error, and executionStatus.test.tsx makes it a
 * runtime assertion too.
 */
import { AlertTriangle, Ban, CheckCircle, Clock, Loader2, XCircle } from 'lucide-react';
import { isCancelledBeforeDelivery, type ExecutionStatus, type CancelState } from '@breeze/shared';

type RowEntry = { label: string; color: string; icon: typeof CheckCircle };
type DetailEntry = { label: string; color: string; bgColor: string; icon: typeof CheckCircle };

export const executionRowStatusConfig: Record<ExecutionStatus, RowEntry> = {
  pending: { label: 'status.pending', color: 'bg-muted text-muted-foreground border-border', icon: Clock },
  // #5128 W2 replaced the bare "Queued" with "Queued — device offline", but a
  // queued execution only means its command did not reach a live agent
  // session — the device can still report Online (#9563). The base label is
  // the neutral "awaiting pickup"; resolveExecutionStatusLabel upgrades it to
  // "device offline" only when the device's own status says so.
  queued: { label: 'status.queuedAwaitingPickup', color: 'bg-muted text-muted-foreground border-border', icon: Clock },
  running: { label: 'status.running', color: 'bg-blue-500/20 text-blue-700 border-blue-500/40', icon: Loader2 },
  cancelling: { label: 'status.cancelling', color: 'bg-warning/15 text-warning border-warning/30', icon: Loader2 },
  completed: { label: 'status.completed', color: 'bg-success/15 text-success border-success/30', icon: CheckCircle },
  failed: { label: 'status.failed', color: 'bg-destructive/15 text-destructive border-destructive/30', icon: XCircle },
  timeout: { label: 'status.timeout', color: 'bg-warning/15 text-warning border-warning/30', icon: AlertTriangle },
  cancelled: { label: 'status.cancelled', color: 'bg-muted text-muted-foreground border-border', icon: Ban },
};

export const executionDetailStatusConfig: Record<ExecutionStatus, DetailEntry> = {
  pending: { label: 'status.pending', color: 'text-muted-foreground', bgColor: 'bg-muted', icon: Clock },
  queued: { label: 'status.queuedAwaitingPickup', color: 'text-muted-foreground', bgColor: 'bg-muted', icon: Clock },
  running: { label: 'status.running', color: 'text-blue-700 dark:text-blue-400', bgColor: 'bg-blue-500/10', icon: Loader2 },
  cancelling: { label: 'status.cancelling', color: 'text-warning', bgColor: 'bg-warning/10', icon: Loader2 },
  completed: { label: 'status.completed', color: 'text-success', bgColor: 'bg-success/10', icon: CheckCircle },
  failed: { label: 'status.failed', color: 'text-destructive', bgColor: 'bg-destructive/10', icon: XCircle },
  timeout: { label: 'status.timeout', color: 'text-warning', bgColor: 'bg-warning/10', icon: AlertTriangle },
  cancelled: { label: 'status.cancelled', color: 'text-muted-foreground', bgColor: 'bg-muted', icon: Ban },
};

/** Terminal execution statuses — the only ones a cancel_state can meaningfully
 * qualify. The API only ever sets cancel_state to 'requested' (or leaves it
 * null) while an execution is still in flight, but that's a server-side
 * invariant, not one this union enforces — so this guards it defensively
 * instead of trusting the caller. */
export const FINISHED_STATUSES = ['completed', 'failed', 'timeout', 'cancelled'] as const satisfies readonly ExecutionStatus[];
const TERMINAL_EXECUTION_STATUSES = new Set<ExecutionStatus>(FINISHED_STATUSES);

/** Whether the run has ended, so its output is all there. */
export function isExecutionFinished(status: ExecutionStatus): boolean {
  return TERMINAL_EXECUTION_STATUSES.has(status);
}

/**
 * Whether a run that waits for its device has passed its delivery deadline. The
 * one reading of it: for the status, for what the window says and for Stop.
 * The server settles the run a little later, and then its answer counts.
 */
export function isPastDeadline(status: ExecutionStatus, deliverBy?: string | null, now: number = Date.now()): boolean {
  if ((status !== 'queued' && status !== 'pending') || !deliverBy) return false;
  // Not a date: no comparison with it is true.
  return Date.parse(deliverBy) <= now;
}

/**
 * #14316 — a `queued`/`pending` run carries `deliverBy`. Once that deadline has
 * passed the stale-command reaper finalises it as `failed` (never delivered),
 * but it only runs every couple of minutes and the page does not refetch. This
 * returns the status the row will have after the reaper, so the badge, tone and
 * description do not change wording when it catches up. With no usable
 * deadline the status is returned unchanged.
 */
export function resolveEffectiveExecutionStatus(
  status: ExecutionStatus,
  deliverBy?: string | null,
  now: number = Date.now(),
): ExecutionStatus {
  return isPastDeadline(status, deliverBy, now) ? 'failed' : status;
}

/**
 * The status alone is not the whole truth once a cancel was requested. See the
 * OD8-C state table in the plan: (completed, unconfirmed) is "your stop request
 * arrived too late", (cancelled, confirmed) is a proven stop, and a terminal
 * status with cancel_state 'failed' means the device could not kill it. A
 * non-terminal status (pending/queued/running/cancelling) always resolves to
 * its own base label, regardless of cancel_state — there is no
 * "${status}CancelTooLate" i18n key for those, only for the three non-cancelled
 * terminal statuses (see the i18n step in the plan).
 */
export function resolveExecutionStatusLabel(
  status: ExecutionStatus,
  cancelState: CancelState | null | undefined,
  deviceStatus?: string | null,
  deliverBy?: string | null,
  now: number = Date.now(),
): string {
  // #14316 — past its delivery deadline the server fails the run on its next
  // reaper pass; read it as failed now so the label does not change then.
  if (isPastDeadline(status, deliverBy, now)) {
    return executionRowStatusConfig.failed.label;
  }
  if (status === 'queued' && deviceStatus === 'offline') return 'status.queuedOffline';
  if (!cancelState || cancelState === 'requested' || !TERMINAL_EXECUTION_STATUSES.has(status)) {
    return executionRowStatusConfig[status].label;
  }
  if (status === 'cancelled') return 'status.cancelled';
  if (cancelState === 'failed') return 'status.cancelFailed';
  return `status.${status}CancelTooLate`;
}

/**
 * #9563 — the sentence under the status in Execution Details. For a run that
 * has not reached the device yet (`pending`/`queued`), the device's own status
 * decides the copy: offline gets a distinct "the device is offline" message;
 * anything else (online, unknown, maintenance…) says the run is waiting for the
 * agent to pick it up, because an undelivered command does not prove the
 * device is offline. Returns a key under `executionDetails.`.
 */
export function resolveExecutionStatusDescription(
  status: ExecutionStatus,
  deviceStatus?: string | null,
  cancelPrevStatus?: ExecutionStatus | string | null,
  deliverBy?: string | null,
  now: number = Date.now(),
): string {
  // #14316 — an elapsed delivery deadline reads as the failed run it is about to be, with the reason.
  if (isPastDeadline(status, deliverBy, now)) {
    return 'statusDescription.notPickedUp';
  }
  // #13159 — stopped while still queued: it never reached the device.
  if (isCancelledBeforeDelivery(status, cancelPrevStatus)) {
    return 'statusDescription.cancelledBeforeDelivery';
  }
  if ((status === 'pending' || status === 'queued') && deviceStatus === 'offline') {
    return 'statusDescription.deviceOffline';
  }
  if (status === 'queued') return 'statusDescription.queuedAwaitingPickup';
  return `statusDescription.${status}`;
}
