/**
 * Time tracking widget (Task 24): always shows the technician's global
 * running timer (fetched on mount + polled every 30s), start/stop against the
 * linked ticket, and a manual log form for completed work.
 *
 * Starting a timer always auto-stops any prior running timer server-side
 * (`POST /office-addin/time/start`), so when one is already running on a
 * DIFFERENT ticket than `linkedTicket` we show an explicit warning
 * ("Starts here and stops the timer on <internalNumber>") and only call
 * `startTimer` on confirm. Starting with nothing running, or a timer already
 * running on this same ticket, proceeds directly.
 *
 * Work type (#4628 W04): one "Work type" select, shared by Start and the
 * manual log. Its blank "Default" option OMITS `workTypeId` from the request,
 * so the server applies the ticket category's default work type at stamp time
 * (§3.1). The select is hidden when the partner has no work types or the list
 * failed to load — logging time never depends on it.
 *
 * Billing has three answers. "Default" omits `isBillable` from the `logTime`
 * request, so the server's own default applies untouched (schema:
 * `isBillable?: boolean`); what it decided is in the result.
 *
 * A running timer that cannot be read is said once, in this widget: the 30s
 * poll repeats the read, and a banner would come back after every dismissal.
 *
 * The pane passes `draft`/`onDraftChange` to keep a half-written entry per
 * email; without them the widget keeps it itself.
 *
 * The suggested AI duration (`suggestedDurationMinutes`, from the last
 * `fetchDraft` response held by `TechPane`) prefills the manual form's
 * duration field, but — same dirty-tracking pattern as `CreateTicketForm` —
 * never clobbers a value the technician has already edited.
 *
 * `linkedTicket` takes `LinkableTicket` (the `{id, internalNumber}` shape
 * `LinkEmailAction` already defined) rather than the fuller
 * `AddinTicketSummary` — TechPane's `selectedTicket` state is
 * `AddinTicketSummary | MatchedTicket | null`, and this widget only needs the
 * id + display number, same reasoning `LinkEmailAction` used.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, AuthBlockedError } from '@breeze/office-addin-core';
import {
  fetchRunningTimer,
  fetchWorkTypes,
  startTimer,
  stopTimer,
  logTime,
  TechApiError,
  type AddinWorkType,
  type LogTimeRequest,
  type RunningTimerEntry,
  type StartTimerRequest,
  type TimeEntry,
} from './api';
import type { LinkableTicket } from './LinkEmailAction';
import { describeError, isOutcomeUnknown, ticketName } from './messages';
import { useSignedOutGone } from './useSignedOutGone';
import { EMPTY_TIME_DRAFT, timeWindow, type TimeDraft } from './timeDraft';

export interface TimeWidgetProps {
  linkedTicket: LinkableTicket | null;
  /** Last AI draft's `suggestedTimeMinutes`, if any — prefills the log form's duration. */
  suggestedDurationMinutes?: number;
  onBanner: (message: string | null) => void;
  /** What was logged, in the words of the server's answer. */
  onResult?: (text: string) => void;
  /** null = nothing kept yet. */
  draft?: TimeDraft | null;
  onDraftChange?: (change: (draft: TimeDraft | null) => TimeDraft) => void;
  /** The entry comes from an earlier visit to this email. */
  restored?: boolean;
}

const POLL_INTERVAL_MS = 30_000;

const NOT_ALLOWED = 'You may not record time. Ask your administrator for the right to edit time entries.';
/** On a timer start the billable flag only comes from the "non-billable" retry. */
const START_BILLING_REFUSED =
  'You do not have permission to log this as non-billable. Ask someone with billing permission, or have customer approval requested.';

function loggedText(entry: TimeEntry | undefined, ticket: string | null, minutesSent: number | null): string {
  const minutes = entry?.durationMinutes ?? minutesSent;
  const amount = minutes == null ? 'Time' : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const where = entry?.ticketNumber ?? ticket;
  const billing =
    entry?.isBillable === true ? ', billable' : entry?.isBillable === false ? ', not billable' : '';
  const hold = entry?.approvalHold ? ', held for customer approval' : '';
  return `${amount} logged${where ? ` on ${where}` : ''}${billing}${hold}.`;
}

const FIELD_LABEL = 'flex flex-col gap-1 text-xs text-gray-600';
const FIELD = 'w-full min-w-0 rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-900';

const HELD_NOTICE = 'Recorded; held pending customer approval. It will not be billed until the customer approves.';

export function TimeWidget({
  linkedTicket,
  suggestedDurationMinutes,
  onBanner,
  onResult,
  draft: keptDraft,
  onDraftChange,
  restored = false,
}: TimeWidgetProps) {
  const [running, setRunning] = useState<RunningTimerEntry | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  useSignedOutGone(setReadError);
  // Counts starts and stops, so that a read which began before one of them
  // cannot put the earlier timer back.
  const timerChanges = useRef(0);
  // 403 on the running-timer read = the technician lacks time-entry permission.
  // Not an error worth nagging about (the 30s poll would re-raise it forever):
  // hide the whole widget and stop polling instead.
  const [forbidden, setForbidden] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [pendingStart, setPendingStart] = useState(false);
  // 409 APPROVAL_REQUIRED on a start: offer the non-billable retry (#8196).
  const [approvalBlocked, setApprovalBlocked] = useState(false);
  // An entry the server recorded but is holding for customer approval (#8196).
  const [heldNotice, setHeldNotice] = useState(false);

  const [localDraft, setLocalDraft] = useState<TimeDraft | null>(null);
  const draft = (onDraftChange ? keptDraft : localDraft) ?? EMPTY_TIME_DRAFT;
  const edit = (fields: Partial<TimeDraft>): void =>
    (onDraftChange ?? setLocalDraft)((kept) => ({ ...(kept ?? EMPTY_TIME_DRAFT), ...fields }));
  const [workTypes, setWorkTypes] = useState<AddinWorkType[]>([]);

  // The non-billable prompt and held notice describe ONE ticket. Switching the
  // linked ticket must not let "Log as non-billable" start a timer on a ticket
  // the gate never refused.
  const linkedTicketId = linkedTicket?.id ?? null;
  const shownTicketId = useRef(linkedTicketId);
  shownTicketId.current = linkedTicketId;
  useEffect(() => {
    setPendingStart(false);
    setApprovalBlocked(false);
    setHeldNotice(false);
  }, [linkedTicketId]);
  // The question "stop the other timer?" has no point without another timer.
  useEffect(() => {
    if (!running) setPendingStart(false);
  }, [running]);

  useEffect(() => {
    let cancelled = false;
    fetchWorkTypes()
      .then((res) => {
        if (!cancelled) setWorkTypes(res.workTypes);
      })
      .catch((err: unknown) => {
        // Fail soft: the picker disappears and time is still logged at the
        // category default. A 403 (no billing_profiles:read) and a session
        // ending (apiFetch's 401 ApiError / AuthBlockedError — the shell
        // handles those) are expected; anything else is logged for support.
        if (cancelled) return;
        setWorkTypes([]);
        const expected =
          (err instanceof TechApiError && err.status === 403) ||
          (err instanceof ApiError && err.status === 401) ||
          err instanceof AuthBlockedError;
        if (!expected) console.error('[TimeWidget] work type list failed to load', err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refresh = useCallback(async () => {
    const changesBefore = timerChanges.current;
    try {
      const res = await fetchRunningTimer();
      if (changesBefore !== timerChanges.current) return;
      setRunning(res.running);
      setReadError(null);
      setLoaded(true);
    } catch (err) {
      if (err instanceof TechApiError && err.status === 403) {
        setForbidden(true);
        setLoaded(true);
        return;
      }
      if (changesBefore !== timerChanges.current) return;
      setReadError(describeError(err, { failed: 'Your timer could not be read.' }));
    }
  }, []);

  useEffect(() => {
    if (forbidden) return;
    void refresh();
    const interval = setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [refresh, forbidden]);

  useEffect(() => {
    if (!draft.durationTouched && suggestedDurationMinutes != null) {
      edit({ duration: String(suggestedDurationMinutes) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `edit` is new on every render
  }, [suggestedDurationMinutes, draft.durationTouched]);

  async function doStart(nonBillable = false): Promise<void> {
    if (!linkedTicket || starting) return;
    setStarting(true);
    onBanner(null);
    setHeldNotice(false);
    try {
      const body: StartTimerRequest = { ticketId: linkedTicket.id };
      if (draft.workTypeId) body.workTypeId = draft.workTypeId;
      if (nonBillable) body.isBillable = false;
      const res = await startTimer(body);
      timerChanges.current += 1;
      setLoaded(true);
      setReadError(null);
      setApprovalBlocked(false);
      if (res.entry.approvalHold) setHeldNotice(true);
      setRunning({
        id: res.entry.id,
        ticketId: res.entry.ticketId,
        ticketInternalNumber: linkedTicket.internalNumber,
        startedAt: res.entry.startedAt,
        description: res.entry.description,
      });
      setPendingStart(false);
    } catch (err) {
      if (err instanceof TechApiError && err.status === 409 && err.code === 'APPROVAL_REQUIRED' && !nonBillable) {
        setPendingStart(false);
        // The prompt retries on the ticket in the pane, so it may only show
        // while that is still the ticket that was refused.
        if (shownTicketId.current === linkedTicket.id) setApprovalBlocked(true);
      } else {
        // Also the non-billable retry being refused: say so instead of re-asking.
        if (nonBillable) setApprovalBlocked(false);
        const billingRefused = err instanceof TechApiError && err.code === 'MANAGE_BILLING_REQUIRED';
        onBanner(
          billingRefused
            ? START_BILLING_REFUSED
            : describeError(err, {
                failed: 'The timer could not be started.',
                unknown: 'It is not known whether the timer was started. Look at the timer before you try again.',
                forbidden: NOT_ALLOWED,
              }),
        );
        readAfterDoubt(err);
      }
    } finally {
      setStarting(false);
    }
  }

  /** The pane's picture of the timer may be wrong: read it again. */
  function readAfterDoubt(err: unknown): void {
    const changedElsewhere =
      err instanceof TechApiError && ['ENTRY_RUNNING', 'ENTRY_CHANGED', 'NO_RUNNING_TIMER'].includes(err.code);
    if (isOutcomeUnknown(err) || changedElsewhere) void refresh();
  }

  function handleStartClick(): void {
    if (!linkedTicket) return;
    if (running && running.ticketId !== linkedTicket.id) {
      setPendingStart(true);
      return;
    }
    void doStart();
  }

  async function handleStop(): Promise<void> {
    if (stopping) return;
    const stopped = running;
    setStopping(true);
    onBanner(null);
    setHeldNotice(false);
    try {
      const res = await stopTimer({});
      timerChanges.current += 1;
      setRunning(null);
      if (res.entry?.approvalHold) setHeldNotice(true);
      // Another timer may have been started elsewhere since the last read; then
      // the number shown here is not the one of the timer that was stopped.
      const shown = res.entry?.id === stopped?.id ? stopped : null;
      onResult?.(loggedText(res.entry, shown?.ticketInternalNumber ?? null, null));
    } catch (err) {
      onBanner(
        describeError(err, {
          failed: 'The timer could not be stopped.',
          unknown: 'It is not known whether the timer was stopped. Look at the timer before you try again.',
          forbidden: NOT_ALLOWED,
        }),
      );
      readAfterDoubt(err);
    } finally {
      setStopping(false);
    }
  }

  const logWindow = timeWindow(draft, new Date());
  const logProblem = 'problem' in logWindow ? logWindow.problem : null;
  const canSubmitLog = Boolean(linkedTicket && 'startedAt' in logWindow && draft.description.trim());

  async function handleLogSubmit(): Promise<void> {
    const span = timeWindow(draft, new Date());
    if (!linkedTicket || 'problem' in span || !draft.description.trim() || draft.submitting) return;
    edit({ submitting: true });
    onBanner(null);
    setHeldNotice(false);
    try {
      const body: LogTimeRequest = {
        ticketId: linkedTicket.id,
        startedAt: span.startedAt,
        endedAt: span.endedAt,
        description: draft.description.trim(),
      };
      if (draft.billing !== 'default') body.isBillable = draft.billing === 'billable';
      if (draft.workTypeId) body.workTypeId = draft.workTypeId;
      const res = await logTime(body);
      if (res.entry?.approvalHold) setHeldNotice(true);
      edit({ ...EMPTY_TIME_DRAFT, mode: draft.mode, workTypeId: draft.workTypeId });
      const minutes = Math.round((Date.parse(span.endedAt) - Date.parse(span.startedAt)) / 60_000);
      onResult?.(loggedText(res.entry, ticketName(linkedTicket), minutes));
    } catch (err) {
      edit({ submitting: false });
      onBanner(
        describeError(err, {
          failed: 'The time could not be logged.',
          unknown:
            'It is not known whether the time was logged. Look at the ticket in Breeze before you log it again.',
          forbidden: NOT_ALLOWED,
        }),
      );
    }
  }

  if (forbidden) return null;

  return (
    <div data-testid="time-widget" className="flex flex-col gap-2 rounded-md border border-gray-200 p-3">
      <span className="text-xs font-medium text-gray-600">Time tracking</span>

      {readError && (
        <div
          role="alert"
          data-testid="time-read-error"
          className="flex flex-col items-start gap-1 rounded-md border border-red-300 bg-red-50 p-2 text-xs text-red-700"
        >
          <span>{readError} A timer you start here stops one that runs on another ticket.</span>
          <button
            type="button"
            data-testid="time-read-retry"
            onClick={() => void refresh()}
            className="rounded-md border border-red-300 px-2 py-1 hover:bg-red-100"
          >
            Try again
          </button>
        </div>
      )}

      {loaded && running && (
        <div data-testid="time-running" className="flex items-center justify-between gap-2 text-sm text-gray-900">
          <span>
            Running on {running.ticketInternalNumber ?? 'an untracked ticket'} since{' '}
            {new Date(running.startedAt).toLocaleTimeString()}
          </span>
          <button
            type="button"
            data-testid="time-stop-button"
            onClick={() => void handleStop()}
            disabled={stopping}
            className="rounded-md border border-gray-300 px-2 py-1 text-xs hover:bg-gray-50 disabled:opacity-50"
          >
            Stop
          </button>
        </div>
      )}
      {loaded && !running && !readError && (
        <div data-testid="time-idle" className="text-xs text-gray-600">
          No timer running.
        </div>
      )}

      {workTypes.length > 0 && (
        <label className="flex items-center gap-2 text-xs text-gray-600">
          Work type
          <select
            data-testid="time-work-type"
            value={draft.workTypeId}
            onChange={(e) => edit({ workTypeId: e.target.value })}
            className="min-w-0 rounded-md border border-gray-300 px-2 py-1 text-xs"
          >
            <option value="">Default</option>
            {workTypes.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      )}

      {heldNotice && (
        <div role="status" data-testid="time-held-notice" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800">
          {HELD_NOTICE}
        </div>
      )}

      {approvalBlocked && (
        <div role="alert" data-testid="time-approval-required" className="flex flex-col gap-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800">
          <span>Approval required. Log as non-billable?</span>
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="time-approval-nonbillable"
              onClick={() => void doStart(true)}
              disabled={starting}
              className="rounded-md border border-amber-400 bg-amber-100 px-2 py-1 hover:bg-amber-200 disabled:opacity-50"
            >
              Log as non-billable
            </button>
            <button
              type="button"
              data-testid="time-approval-dismiss"
              onClick={() => setApprovalBlocked(false)}
              className="rounded-md border border-gray-300 px-2 py-1 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {!pendingStart && (
        <button
          type="button"
          data-testid="time-start-button"
          onClick={handleStartClick}
          disabled={!linkedTicket || starting}
          className="w-fit rounded-md border border-blue-300 bg-blue-50 px-2 py-1 text-xs hover:bg-blue-100 disabled:opacity-50"
        >
          Start on this ticket
        </button>
      )}

      {pendingStart && running && (
        <div role="alert" data-testid="time-start-warning" className="flex flex-col gap-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800">
          <span>
            Starts here and stops the timer on {running.ticketInternalNumber ?? 'the other ticket'}.
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="time-start-confirm"
              onClick={() => void doStart()}
              disabled={starting}
              className="rounded-md border border-amber-400 bg-amber-100 px-2 py-1 hover:bg-amber-200 disabled:opacity-50"
            >
              Start anyway
            </button>
            <button
              type="button"
              data-testid="time-start-cancel"
              onClick={() => setPendingStart(false)}
              className="rounded-md border border-gray-300 px-2 py-1 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div data-testid="time-log-form" className="flex flex-col gap-2 border-t border-gray-100 pt-2">
        <span className="text-xs font-medium text-gray-600">
          {linkedTicket ? `Log time on ${ticketName(linkedTicket)}` : 'Log time manually'}
        </span>
        {restored && (
          <span role="status" data-testid="time-restored" className="w-fit rounded-md bg-blue-50 px-2 py-1 text-xs text-blue-700">
            Draft restored
          </span>
        )}

        {/* Words typed while the entry is on its way would be in no entry. */}
        <fieldset disabled={draft.submitting} className="flex min-w-0 flex-col gap-2">
          <div role="radiogroup" aria-label="How to enter the time" className="flex gap-3 text-xs">
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name="time-log-mode"
                data-testid="time-log-mode-duration"
                checked={draft.mode === 'duration'}
                onChange={() => edit({ mode: 'duration' })}
              />
              Duration
            </label>
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name="time-log-mode"
                data-testid="time-log-mode-range"
                checked={draft.mode === 'range'}
                onChange={() => edit({ mode: 'range' })}
              />
              Start/end
            </label>
          </div>

          {draft.mode === 'duration' ? (
            <label className={FIELD_LABEL}>
              Minutes
              <input
                data-testid="time-log-duration"
                type="number"
                min={1}
                value={draft.duration}
                onChange={(e) => edit({ duration: e.target.value, durationTouched: true })}
                className={FIELD}
              />
            </label>
          ) : (
            // Below each other: two date fields do not fit beside each other in a
            // pane of 320 px.
            <div className="flex flex-col gap-2">
              <label className={FIELD_LABEL}>
                Start
                <input
                  data-testid="time-log-start"
                  type="datetime-local"
                  value={draft.rangeStart}
                  onChange={(e) => edit({ rangeStart: e.target.value })}
                  className={FIELD}
                />
              </label>
              <label className={FIELD_LABEL}>
                End
                <input
                  data-testid="time-log-end"
                  type="datetime-local"
                  value={draft.rangeEnd}
                  onChange={(e) => edit({ rangeEnd: e.target.value })}
                  className={FIELD}
                />
              </label>
            </div>
          )}
          {logProblem && (
            <span role="status" data-testid="time-log-problem" className="text-xs text-amber-800">
              {logProblem}
            </span>
          )}

          <label className={FIELD_LABEL}>
            What did you work on?
            <textarea
              data-testid="time-log-description"
              value={draft.description}
              maxLength={10_000}
              onChange={(e) => edit({ description: e.target.value })}
              rows={2}
              className={FIELD}
            />
          </label>

          <label className={FIELD_LABEL}>
            Billing
            <select
              data-testid="time-log-billable"
              value={draft.billing}
              onChange={(e) => edit({ billing: e.target.value as TimeDraft['billing'] })}
              className={FIELD}
            >
              <option value="default">Default (Breeze decides)</option>
              <option value="billable">Billable</option>
              <option value="non_billable">Not billable</option>
            </select>
          </label>
        </fieldset>

        {!linkedTicket && (
          <span data-testid="time-log-no-ticket" className="text-xs text-gray-600">
            Choose a ticket first. Time is logged on a ticket.
          </span>
        )}
        <button
          type="button"
          data-testid="time-log-submit"
          onClick={() => void handleLogSubmit()}
          disabled={!canSubmitLog || draft.submitting}
          className="w-fit rounded-md border border-gray-300 px-2 py-1 text-xs hover:bg-gray-50 disabled:opacity-50"
        >
          {draft.submitting ? 'Logging…' : 'Log time'}
        </button>
      </div>
    </div>
  );
}
