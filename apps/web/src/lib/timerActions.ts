import { useCallback, useSyncExternalStore } from 'react';
import type { BillingOutcomeStamp } from '../components/time/BillingOutcome';
import { fetchWithAuth } from '../stores/auth';
import { runAction } from './runAction';
import { watchOutcome } from './watchOutcome';
import { ReadRefusedError, readUntilAnswered, type CheckState } from './outcomeCheck';
import { startUndoClock, type UndoClock } from './undoClock';
import { requireApiAnswer } from './unknownOutcome';
import { i18n } from './i18n';
import { useJwtClaims } from './authScope';
import { usePermissions } from './permissions';
import { pollWhileVisible } from './pollWhileVisible';
import { navigateTo } from './navigation';
import { formatMinutes } from './timeFormat';
import { showToast } from '../components/shared/Toast';
import { timesheetDayOf } from '../components/time/timeEntryDay';
import { timesheetEntryHref } from './timesheetEntryHref';

export const TIMER_CHANGED_EVENT = 'breeze:timer-changed';
export const BILLING_CHANGED_EVENT = 'breeze:billing-changed';

export function broadcastBillingChanged(): void {
  window.dispatchEvent(new CustomEvent(BILLING_CHANGED_EVENT));
}

/** Subscribe to billing-affecting changes (parts/time mutations); returns unsubscribe. */
export function onBillingChanged(cb: () => void): () => void {
  window.addEventListener(BILLING_CHANGED_EVENT, cb);
  return () => window.removeEventListener(BILLING_CHANGED_EVENT, cb);
}

export interface RunningTimer extends BillingOutcomeStamp {
  id: string;
  ticketId: string | null;
  startedAt: string;
  description: string | null;
  isBillable: boolean;
  ticketNumber: string | null;
  ticketSubject: string | null;
}

function broadcastTimerChanged(): void {
  window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT));
}

/** Null only when the server says that no timer runs; every other failure throws. */
export async function readRunningTimer(): Promise<RunningTimer | null> {
  const res = await fetchWithAuth('/time-entries/running');
  if (!res.ok) throw new (res.status === 403 ? ReadRefusedError : Error)(`The running timer answered ${res.status}`);
  const body = (await res.json()) as { data?: RunningTimer | null } | null;
  if (body?.data === undefined) throw new Error('The running timer answered without data');
  return body.data;
}

// Functions, so that each text is made in the language of the moment it is shown.
const FRIENDLY_MESSAGES: Record<string, () => string> = {
  NO_RUNNING_TIMER: () => i18n.t('tickets:timerActions.noRunningTimer'),
  TICKET_NOT_FOUND: () => i18n.t('tickets:timerActions.ticketNotFound'),
  APPROVED_IMMUTABLE: () => i18n.t('tickets:timerActions.approvedImmutable'),
  ENTRY_RUNNING: () => i18n.t('tickets:timerActions.entryRunning'),
  TICKET_WRONG_PARTNER: () => i18n.t('tickets:timerActions.ticketWrongPartner'),
};

const friendly = (code: string): string | undefined => FRIENDLY_MESSAGES[code]?.();

/** Subscribe to timer changes; returns an unsubscribe function for effect cleanup. */
export function onTimerChanged(cb: () => void): () => void {
  window.addEventListener(TIMER_CHANGED_EVENT, cb);
  return () => window.removeEventListener(TIMER_CHANGED_EVENT, cb);
}

const TIMER_POLL_MS = 60_000;

// The running timer of this person, read once for everything on the page that
// shows it: the header and a ticket never say different things.
let known: RunningTimer | null | undefined;
let asked = 0;
let answered = 0;
const watchers = new Set<() => void>();
let stopReading: (() => void) | null = null;

function setKnown(timer: RunningTimer | null | undefined): void {
  known = timer;
  watchers.forEach((watcher) => watcher());
}

/** What an answer has just said about the timer; the reads sent before it say nothing any more. */
export function noteRunningTimer(timer: RunningTimer | null): void {
  if (watchers.size === 0) return;
  answered = ++asked;
  setKnown(timer);
}

export function refreshRunningTimer(): void {
  const read = ++asked;
  void readRunningTimer().then((running) => {
    // An older answer that arrives late says nothing about now.
    if (read < answered) return;
    answered = read;
    setKnown(running);
  }).catch(() => {
    // Not known is not "no timer": what was read last stays, and the next poll asks again.
  });
}

function watchRunningTimer(watcher: () => void): () => void {
  watchers.add(watcher);
  if (!stopReading) {
    const stopPolling = pollWhileVisible(refreshRunningTimer, TIMER_POLL_MS);
    const unsubscribe = onTimerChanged(refreshRunningTimer);
    stopReading = () => { stopPolling(); unsubscribe(); };
    refreshRunningTimer();
  }
  return () => {
    watchers.delete(watcher);
    if (watchers.size > 0) return;
    stopReading?.();
    stopReading = null;
    // The next one to look may be another person; no answer still to come is for them.
    answered = ++asked;
    known = undefined;
  };
}

/**
 * The running timer of this person; `undefined` while it is not known.
 *
 * /time-entries/* is partner/system-scope only (#7498): an org-scoped user
 * (e.g. Org Viewer) would 403 on every page, so the request is not issued.
 * 'unresolved' (token not restored yet) also waits rather than guessing. It
 * needs time_entries:read too, which read-only partner roles such as Partner
 * Viewer lack (#10295); permissions still loading count as "not yet".
 */
export function useRunningTimer(): RunningTimer | null | undefined {
  const { can } = usePermissions();
  const jwt = useJwtClaims();
  const available =
    jwt.status === 'resolved' &&
    (jwt.claims.scope === 'partner' || jwt.claims.scope === 'system') &&
    can('time_entries', 'read');
  const subscribe = useCallback((watcher: () => void) => (available ? watchRunningTimer(watcher) : () => {}), [available]);
  return useSyncExternalStore(subscribe, () => (available ? known : undefined), () => undefined);
}

const STOP_ASKED_EVENT = 'breeze:timer-stop-asked';

/**
 * Opens the window "Stop timer" of the header, the one place where a timer is
 * stopped. `from` is the pressed control: it gets the focus back.
 */
export function askToStopTimer(from: HTMLElement): void {
  window.dispatchEvent(new CustomEvent(STOP_ASKED_EVENT, { detail: from }));
}

/** For the header: something on the page asks to stop the timer. */
export function onTimerStopAsked(cb: (from: HTMLElement) => void): () => void {
  const listener = (event: Event) => cb((event as CustomEvent<HTMLElement>).detail);
  window.addEventListener(STOP_ASKED_EVENT, listener);
  return () => window.removeEventListener(STOP_ASKED_EVENT, listener);
}

/** A message with Retry stays until an answer is there; a timer of the browser takes no longer time. */
const UNTIL_ANSWERED_MS = 2 ** 31 - 1;

/** The look for the timer after a lost start, for a page that shows it at its button (`OutcomeNotice`). */
export interface StartCheck {
  state: CheckState;
  retry(): void;
  /** The page goes: a message says it from now on. */
  sayInMessage(): void;
}

/**
 * Which timer runs, after a start whose answer was lost. Undefined: this person
 * may not read it. While no read works, one message says so and offers Retry,
 * unless `onPage` says it.
 */
async function runningAfterLostAnswer(
  text: (message: string) => string, isStarted: (timer: RunningTimer | null) => boolean, onPage?: (check: StartCheck) => boolean,
): Promise<RunningTimer | null | undefined> {
  let shown: UndoClock | undefined;
  const say = (state: CheckState) => {
    if (state !== 'unread' || shown) return;
    shown = startUndoClock(UNTIL_ANSWERED_MS);
    // Retry and closing it both end the message; the next failed read brings it again.
    shown.onEnd(() => { shown = undefined; });
    showToast({
      type: 'warning',
      message: text(i18n.t('tickets:timerActions.startNotKnown')),
      clock: shown,
      action: { label: i18n.t('common:actions.retry'), onClick: () => { shown?.cancel(); check.retry(); } },
    });
  };
  const check = readUntilAnswered(readRunningTimer, (state) => {
    if (!onPage?.({ state, retry: () => check.retry(), sayInMessage: () => say(state) })) say(state);
  }, isStarted);
  const answer = await check.answer;
  shown?.cancel();
  return answer?.value;
}

/**
 * After a lost answer the promise waits until it is known which timer runs, so
 * the caller's button waits too. `onPage` gets each state of that look; while it
 * answers true the page shows it, and no message does.
 * @throws {ActionError} Failures are already toasted — callers should swallow
 * ActionError (return early on 401) and only toast non-ActionError.
 */
export async function startTimerAction(
  input: { ticketId?: string; description?: string; workTypeId?: string | null; isBillable?: boolean } = {},
  friendlyOverride?: (code: string) => string | undefined,
  toastText?: (message: string) => string,
  onPage?: (check: StartCheck) => boolean,
): Promise<void> {
  const outcome = watchOutcome();
  // The timer that the page knows from before the press is not the one that was asked for.
  const before = known?.id;
  let answer: { data?: Partial<RunningTimer> | null } | null;
  try {
    answer = await runAction<{ data?: Partial<RunningTimer> | null }>({
      toastText,
      request: outcome.sent(() => fetchWithAuth('/time-entries/start', { method: 'POST', body: JSON.stringify(input) })),
      errorFallback: i18n.t('tickets:ticketTimeBilling.toast.startTimerFailed'),
      successMessage: i18n.t('tickets:timerActions.started'),
      friendly: (code) => friendlyOverride?.(code) ?? friendly(code),
      parseSuccess: requireApiAnswer,
      suppressErrorToast: outcome.suppressErrorToast,
    });
  } catch (err) {
    if (!outcome.isNotKnown()) throw err;
    const text = toastText ?? ((message: string) => message);
    const isStarted = (timer: RunningTimer | null | undefined) => !!timer && timer.id !== before && timer.ticketId === (input.ticketId ?? null);
    const running = await runningAfterLostAnswer(text, isStarted, onPage);
    if (running !== undefined) noteRunningTimer(running);
    if (!isStarted(running)) {
      showToast(running === undefined
        ? { type: 'warning', message: text(i18n.t('tickets:timerActions.startNotKnown')) }
        : { type: 'error', message: text(i18n.t('tickets:ticketTimeBilling.toast.startTimerFailed')) });
      // The start ends the timer that ran before: the header looks again.
      broadcastTimerChanged();
      throw err;
    }
    showToast({ type: 'success', message: text(i18n.t('tickets:timerActions.started')) });
    answer = null;
  }
  // Known at once, also when the read that follows fails. That read brings the number of the ticket.
  const { id, startedAt } = answer?.data ?? {};
  if (id && startedAt) {
    noteRunningTimer({ ticketId: null, description: null, isBillable: false, ticketNumber: null, ticketSubject: null, ...answer?.data, id, startedAt });
  }
  broadcastTimerChanged();
}

/**
 * `message`, and that the saved time waits for the approval of the customer
 * when the answer says so. An older API does not say: the message as it is.
 */
export function withApprovalHold(message: string, saved: { approvalHold?: unknown } | null | undefined): string {
  if (!saved?.approvalHold) return message;
  return `${message}${/[.!?]$/.test(message) ? '' : '.'} ${i18n.t('tickets:timerActions.heldForApproval')}`;
}

/** A timer that ran for longer than this was probably forgotten. */
const LONG_TIMER_MS = 8 * 60 * 60_000;

interface StoppedEntry { id?: string; startedAt?: string; endedAt?: string; approvalHold?: unknown }

/** The message for a timer that ran long, with a link to its entry. False for any other. */
function saidLongTimer(entry: StoppedEntry): boolean {
  const { id, startedAt, endedAt } = entry;
  if (!id || !startedAt || !endedAt) return false;
  const ran = Date.parse(endedAt) - Date.parse(startedAt);
  if (!(ran > LONG_TIMER_MS)) return false;
  showToast({
    type: 'warning',
    message: withApprovalHold(i18n.t('common:longTail.time.TimerWidget.longTimer', { duration: formatMinutes(Math.floor(ran / 60_000)) }), entry),
    // Until it is dismissed: the person may have to think about when they stopped working.
    duration: 0,
    action: {
      label: i18n.t('common:longTail.time.TimerWidget.openEntry'),
      onClick: () => void navigateTo(timesheetEntryHref(id, timesheetDayOf(startedAt))),
    },
  });
  return true;
}

/**
 * The stop request takes no end time. After a long run the message links to the
 * entry on the timesheet, where its end can be corrected.
 * @throws {ActionError} Failures are already toasted by runAction — callers should swallow
 * ActionError (return early on 401) and only toast non-ActionError.
 */
export async function stopTimerAction(input: { description?: string; isBillable?: boolean } = {}): Promise<void> {
  await runAction<{ data?: StoppedEntry | null } | null>({
    request: () => fetchWithAuth('/time-entries/stop', { method: 'POST', body: JSON.stringify(input) }),
    errorFallback: i18n.t('tickets:timerActions.stopFailed'),
    // Empty: `saidLongTimer` has said it already.
    successMessage: (body) => (saidLongTimer(body?.data ?? {}) ? '' : withApprovalHold(i18n.t('tickets:timerActions.entrySaved'), body?.data)),
    friendly,
  });
  noteRunningTimer(null);
  broadcastTimerChanged();
}

/**
 * #8133: delete one time entry. The server decides who may (the owner of an
 * unapproved entry, or a manage-all admin) and refuses an invoiced entry with
 * ENTRY_BILLED.
 *
 * Exactly ONE event fires. Deleting the running timer fires the timer event:
 * the header timer must clear, and the ticket rail and workbench already
 * reload on it. Any other entry fires the billing event. Firing both would
 * reload every listener subscribed to both (rail, workbench) twice.
 * @throws {ActionError} Failures are already toasted, "no answer came" as not
 * known. Callers read the entries again, and only toast a non-ActionError.
 */
export async function deleteTimeEntryAction(
  entry: { id: string; endedAt: string | null },
  messages: { errorFallback: string; successMessage: string },
  friendlyOverride?: (code: string) => string | undefined,
  toastText?: (message: string) => string,
): Promise<void> {
  const outcome = watchOutcome(toastText);
  try {
    await runAction({
      toastText,
      request: () => fetchWithAuth(`/time-entries/${encodeURIComponent(entry.id)}`, { method: 'DELETE' }),
      errorFallback: messages.errorFallback,
      successMessage: messages.successMessage,
      friendly: (code) => friendlyOverride?.(code) ?? friendly(code),
      parseSuccess: requireApiAnswer,
      suppressErrorToast: outcome.suppressErrorToast,
    });
  } catch (err) {
    // It may be gone: the header timer has to look again.
    if (outcome.saidNotKnown() && entry.endedAt == null) broadcastTimerChanged();
    throw err;
  }
  if (entry.endedAt == null) broadcastTimerChanged();
  else broadcastBillingChanged();
}
