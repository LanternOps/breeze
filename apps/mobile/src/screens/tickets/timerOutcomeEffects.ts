import type { RunningTimer } from '../../services/timeEntries';
import { isAccountLevelDenial, type TimeEntryDenial } from '../../services/timeEntryAccess';

import type { StartOutcome, StopOutcome, SwitchOutcome } from './timerActions';

/**
 * What a screen must do with a timer outcome.
 *
 * The two surfaces that start and stop timers (TicketDetailScreen and the
 * TimerBar) were making these decisions independently, and drifted: neither
 * cleared the local running timer on a QUEUED stop, and both escalated every
 * classified 403 — including per-row verdicts — into the sticky account-level
 * wall. Deciding once, in a pure module, is also the only way this is testable:
 * the app has no React Native test runtime.
 */
export interface TimerEffects {
  /** Drop the local running timer. */
  clearRunning: boolean;
  /**
   * Adopt this as the running timer. `id === null` means it exists only on this
   * device (started offline) — it still ticks, and stopping it is what turns it
   * into a queued `create` carrying the real span.
   */
  startRunning: RunningTimer | null;
  /** Remember this denial for the session. Only account-level denials qualify. */
  accountDenial: TimeEntryDenial | null;
  /** Re-read the queue depth from storage. */
  refreshQueueDepth: boolean;
  /** Re-read the needs-attention list: something was parked for manual entry. */
  refreshNeedsAttention: boolean;
  /** Re-read the ticket: a completed stop writes a server-side activity comment. */
  reload: boolean;
  toast: { kind: 'success' | 'error'; text: string };
  /** Inline note next to the control, or null to clear it. */
  notice: string | null;
  /** #8196: the approval gate refused a billable start; offer "log as non-billable". */
  offerNonBillable: boolean;
}

const QUEUED_TOAST = 'Saved on this phone. It is sent as soon as there is a connection.';
const LOCAL_START_TOAST = 'Timer started — it will sync when you reconnect.';

function base(): TimerEffects {
  return {
    clearRunning: false,
    startRunning: null,
    accountDenial: null,
    refreshQueueDepth: false,
    refreshNeedsAttention: false,
    reload: false,
    toast: { kind: 'success', text: '' },
    notice: null,
    offerNonBillable: false,
  };
}

function failure(
  outcome: { reason: string; message: string; denial?: TimeEntryDenial },
  extra: Partial<TimerEffects> = {}
): TimerEffects {
  const denial = outcome.denial;
  return {
    ...base(),
    // A verdict about one entry (approved, billed, owned by someone else) is
    // NOT a reason to withdraw time tracking app-wide until sign-out.
    accountDenial: denial !== undefined && isAccountLevelDenial(denial) ? denial : null,
    toast: { kind: 'error', text: outcome.message },
    notice: outcome.message,
    ...extra,
  };
}

export function startOutcomeEffects(outcome: StartOutcome): TimerEffects {
  if (outcome.ok === true) {
    return {
      ...base(),
      startRunning: {
        id: outcome.entry.id,
        localId: null,
        ticketId: outcome.entry.ticketId,
        // The server joins these onto every entry (see RunningTimer's own
        // doc comment) specifically so a row can be labelled without a
        // round trip through the phone's own ticket list. Dropping them here
        // left `running` without a resolved label for one render, and
        // TimerBar's fallback literal "Ticket" showed before a later
        // reconciliation pass filled them in and the label visibly flipped.
        ticketNumber: outcome.entry.ticketNumber ?? null,
        ticketSubject: outcome.entry.ticketSubject ?? null,
        startedAt: outcome.entry.startedAt,
        description: outcome.entry.description,
        ...(outcome.entry.orgId !== undefined ? { orgId: outcome.entry.orgId } : {}),
        ...(outcome.entry.siteId !== undefined ? { siteId: outcome.entry.siteId } : {}),
        ...(outcome.entry.source !== undefined ? { source: outcome.entry.source } : {}),
      },
      toast: { kind: 'success', text: 'Timer started' },
    };
  }

  if (outcome.ok === 'local') {
    // A local timer DOES tick. Withholding it was the defect: with no running
    // timer in the store, no surface offered Stop, so a timer started offline
    // could never be stopped offline — and the span the whole offline design
    // exists to record was lost.
    //
    // No ticketNumber/ticketSubject here: this timer only exists on-device, so
    // there is no server-joined entry to read them from yet. TimerBar's label
    // falls back to its own ticket-list lookup for this case (unchanged by
    // #5105 — only the online-start path above needed the fix).
    return {
      ...base(),
      startRunning: {
        id: null,
        localId: outcome.timer.localId,
        ticketId: outcome.timer.ticketId,
        startedAt: outcome.timer.startedAtWall,
        description: outcome.timer.description,
        ...(outcome.timer.orgId !== undefined ? { orgId: outcome.timer.orgId } : {}),
        ...(outcome.timer.siteId !== undefined ? { siteId: outcome.timer.siteId } : {}),
        ...(outcome.timer.source !== undefined ? { source: outcome.timer.source } : {}),
      },
      toast: { kind: 'success', text: LOCAL_START_TOAST },
    };
  }

  if (outcome.reason === 'approval-required') {
    return failure(outcome, { offerNonBillable: true });
  }

  return failure(outcome);
}

export function stopOutcomeEffects(outcome: StopOutcome): TimerEffects {
  if (outcome.ok === true) {
    return {
      ...base(),
      clearRunning: true,
      reload: true,
      toast: { kind: 'success', text: 'Timer stopped' },
    };
  }

  if (outcome.ok === 'queued') {
    // Unlike a queued start, the local state here is unambiguous: the
    // technician has said the timer is over and the queued write is what makes
    // the server agree. Leaving `running` populated keeps the bar counting past
    // a stop that reported success, and invites a second tap whose duplicate
    // stop replays as a 404 — dropped, and reported as work that "could not be
    // saved" when it was.
    return {
      ...base(),
      clearRunning: true,
      refreshQueueDepth: true,
      toast: { kind: 'success', text: QUEUED_TOAST },
    };
  }

  if (outcome.reason === 'unusable-clock') {
    // The span could not be measured, so nothing was queued. The timer is gone
    // from the bar either way — it has no honest elapsed time left to show —
    // and the work is parked where the technician can re-enter it.
    return failure(outcome, { clearRunning: true, refreshNeedsAttention: true });
  }

  // The server is authoritative: nothing was running, so neither is the bar.
  return failure(outcome, { clearRunning: outcome.reason === 'not-running' });
}

/** Both halves of "Start timer here", as one set of effects. */
export function switchOutcomeEffects(outcome: SwitchOutcome): TimerEffects {
  const stop = outcome.stop === null ? null : stopOutcomeEffects(outcome.stop);
  const start = outcome.start === null ? null : startOutcomeEffects(outcome.start);
  // A problem with the old timer is about recorded work, so it is said first.
  const first = stop?.notice ? stop : (start ?? stop ?? base());
  const notices = [stop?.notice, start?.notice].filter((text): text is string => Boolean(text));
  return {
    clearRunning: stop?.clearRunning ?? false,
    startRunning: start?.startRunning ?? outcome.matched ?? null,
    accountDenial: start?.accountDenial ?? stop?.accountDenial ?? null,
    refreshQueueDepth: Boolean(stop?.refreshQueueDepth || start?.refreshQueueDepth),
    refreshNeedsAttention: Boolean(stop?.refreshNeedsAttention || start?.refreshNeedsAttention),
    reload: false,
    toast: first.toast,
    notice: notices.length > 0 ? notices.join(' ') : null,
    offerNonBillable: start?.offerNonBillable ?? false,
  };
}

/**
 * The ticket whose internal-note composer a finished stop should open, or
 * `null` for a stop that has nothing to annotate (#5366).
 *
 * Lives beside the effects table for the same reason that table exists: the
 * two surfaces that stop timers were deciding this independently — inline, in
 * `.tsx` files the node-only Vitest config can never import — which is exactly
 * how the earlier drift documented above went unnoticed.
 *
 * Deliberately NOT a field on `TimerEffects`: this answers "which ticket",
 * which `stopOutcomeEffects` cannot know on the queued path (that outcome
 * carries no entry), so it needs the pre-stop running timer as a second input.
 *
 * Gated on the OUTCOME rather than on `clearRunning`: an unusable-clock or
 * not-running stop clears the bar too, but nothing was recorded to annotate
 * and the error notice is what the technician needs to read.
 */
export function stopComposerTicketId(
  outcome: StopOutcome,
  running: Pick<RunningTimer, 'ticketId'> | null
): string | null {
  if (outcome.ok !== true && outcome.ok !== 'queued') return null;
  // The server is authoritative about the entry it just closed; the queued
  // path has no entry, so the pre-stop running timer is the only record.
  return (outcome.ok === true ? outcome.entry.ticketId : null) ?? running?.ticketId ?? null;
}
