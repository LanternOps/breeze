import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';

import { palette, radii, spacing, type } from '../theme';
import { useAppDispatch, useAppSelector } from '../store';
import {
  elapsedSeconds,
  needsAttentionChanged,
  pendingWritesChanged,
  runningTimerAdopted,
  stoppedTimer,
  timeAccessDenied,
} from '../store/timeSlice';
import {
  createTimeEntry,
  getRunningTimer,
  getTimesheet,
  stopTimer,
  updateTimeEntry,
  type RunningTimer,
} from '../services/timeEntries';
import {
  drain,
  enqueue,
  parkNeedsAttention,
  readNeedsAttention,
  readQueue,
  reconcileQueueOwner,
  type QueuedWrite,
} from '../services/timeEntryQueue';
import { makeReplaySender } from '../services/timeEntryReplay';
import { confirmSuggestion, dismissSuggestion } from '../services/timeSuggestions';
import { serverNowMs } from '../services/serverClock';
import {
  clearLocalTimer,
  readLocalTimer,
  stampNow,
  writeLocalTimer,
  localProvenance,
} from '../services/localTimer';
import {
  makeReconciledSender,
  needsReconciliation,
  planReconciliation,
  type ReconcilePlan,
} from '../services/timerReconcile';
import { weekStartFor } from '../screens/time/timesheetWeek';
import { classifyTimeEntryDenial, isAccountLevelDenial } from '../services/timeEntryAccess';
import { selectSigningOut } from '../store/ticketsSlice';
import { reportInternalError } from '../lib/errorReporting';
import { clearTicketDrafts } from '../screens/tickets/ticketDrafts';
import { stopRunningTimer } from '../screens/tickets/timerActions';
import {
  stopComposerTicketId,
  stopOutcomeEffects,
} from '../screens/tickets/timerOutcomeEffects';
import {
  createBacklogRetry,
  isQueueWedged,
  isRefusal,
  isRunningTimerLong,
  isStopWaiting,
  isTimerBarVisible,
  shouldShowWaitingToSync,
  WAITING_TO_SYNC_GRACE_MS,
  type BacklogRetry,
} from './timerBarLogic';
import { useNetworkConnected } from '../lib/useNetworkConnected';
import { formatElapsed, formatMinutes } from '../lib/timeFormat';
import { ticketRef } from '../screens/tickets/ticketCopy';
import { navigateToTicket } from '../navigation/navigationRef';
import { useToast } from './toast/ToastHost';

/** What the server answered; null when it did not. */
function errorStatus(error: unknown): number | null {
  const { status, statusCode } = (error ?? {}) as { status?: unknown; statusCode?: unknown };
  const value = status ?? statusCode;
  return typeof value === 'number' ? value : null;
}

interface Reconciled {
  plan: ReconcilePlan;
  /** The queued writes the server's answer covers. */
  checked: ReadonlySet<string>;
  /** What the question was refused with; null when it was answered, or not at all. */
  status: number | null;
}

interface ReplayResult {
  /** Nothing is left waiting. */
  allSent: boolean;
  /** The server said what is running, or refused to. */
  answered: boolean;
}

const NOTHING_DONE: ReplayResult = { allSent: false, answered: false };

/** Carries no status on purpose: the queue keeps such a write. */
class StartUnansweredError extends Error {}

const hasUnconfirmedStart = (write: QueuedWrite): boolean =>
  write.kind === 'create' && write.payload.unconfirmedStart === true;

/**
 * Persistent running-timer affordance, mounted above the tab bar.
 *
 * It is also the app's single queue-replay owner: it is the one component
 * alive for the whole signed-in session, so the backlog is sent no matter which
 * tab the technician is on. When it is sent is `createBacklogRetry`'s decision.
 */
export function TimerBar({ onOpenTimesheet }: { onOpenTimesheet?: () => void } = {}) {
  const dispatch = useAppDispatch();
  const connected = useNetworkConnected();
  const running = useAppSelector((state) => state.time.running);
  const pendingCount = useAppSelector((state) => state.time.pendingCount);
  const denial = useAppSelector((state) => state.time.denial);
  const tickets = useAppSelector((state) => state.tickets.tickets);
  const userId = useAppSelector((state) => state.auth.user?.id ?? null);
  /**
   * Standing count, not a toast. A toast for work that could not be saved is
   * gone in four seconds and takes the only notice of unbilled minutes with it.
   * It lives in the store because the ticket screen can park a row too.
   */
  const needsAttentionCount = useAppSelector((state) => state.time.needsAttentionCount);

  const [now, setNow] = useState(() => new Date());
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const { show: showToast } = useToast();
  /**
   * The head write keeps failing on a status the queue (correctly) retains —
   * usually a 403, which issue #4251 makes the ORDINARY state for a default
   * Partner Technician, not an exotic one. `headAttempts` was added as this
   * signal and had no consumer, so a wedged queue replayed silently forever.
   */
  const [wedged, setWedged] = useState(false);
  /** A local timer whose start request may also have landed on the server. */
  const [startUnconfirmed, setStartUnconfirmed] = useState(false);
  /**
   * "Time entries waiting to sync" only after `pendingCount` has stayed
   * positive for WAITING_TO_SYNC_GRACE_MS — see timerBarLogic.ts. The
   * ordinary stop-then-replay round trip clears well inside the grace
   * window, so without it the label flashed after every Stop and read like
   * an error for work that was about to sync fine.
   */
  const [waitingToSyncVisible, setWaitingToSyncVisible] = useState(false);
  const pendingSinceRef = useRef<number | null>(null);

  const mounted = useRef(true);
  const stopInFlight = useRef(false);
  const runningRef = useRef(running);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);
  /**
   * Settles when the cold start below is through; every replay waits for it.
   *
   * No drain may run before the queue's owner has been established. Otherwise
   * it would send the PREVIOUS technician's unsent writes under this session's
   * bearer token. And no drain may run beside the cold start's own question:
   * an answer from before the stored stop was sent would show the stopped
   * timer as running once the stop has left the queue.
   */
  const coldStart = useRef<Promise<void> | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Returns the depth, or null when storage could not be read. */
  const refreshQueueDepth = useCallback(async (): Promise<number | null> => {
    try {
      const queued = await readQueue();
      if (mounted.current) dispatch(pendingWritesChanged(queued.length));
      return queued.length;
    } catch {
      // QueueStorageError — keep the last known depth. Reporting zero would
      // tell the technician their unsent minutes are already saved.
      return null;
    }
  }, [dispatch]);

  // 1s tick, only while something is actually running.
  useEffect(() => {
    if (running === null) return;
    setNow(new Date());
    const interval = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(interval);
  }, [running]);

  // Arms the "waiting to sync" label after the grace period, and disarms it
  // immediately once the queue empties — a queue that drains inside the
  // window never shows it at all.
  useEffect(() => {
    if (pendingCount <= 0) {
      pendingSinceRef.current = null;
      setWaitingToSyncVisible(false);
      return;
    }
    if (pendingSinceRef.current === null) pendingSinceRef.current = Date.now();
    const elapsed = Date.now() - pendingSinceRef.current;
    if (shouldShowWaitingToSync({ pendingCount, elapsedMs: elapsed })) {
      setWaitingToSyncVisible(true);
      return;
    }
    const timeout = setTimeout(() => {
      setWaitingToSyncVisible(true);
    }, WAITING_TO_SYNC_GRACE_MS - elapsed);
    return () => clearTimeout(timeout);
  }, [pendingCount]);

  const refreshNeedsAttention = useCallback(async (): Promise<void> => {
    const rows = await readNeedsAttention().catch(() => null);
    if (rows !== null && mounted.current) dispatch(needsAttentionChanged(rows.length));
  }, [dispatch]);

  /**
   * Resolves what the server actually has before replaying anything that could
   * duplicate it.
   *
   * Only runs when this device is holding something ambiguous — an unconfirmed
   * local start, or a queued `create` flagged `unconfirmedStart` — so the
   * ordinary reconnect still costs exactly one drain.
   */
  const reconcile = useCallback(async (before: QueuedWrite[]): Promise<Reconciled> => {
    const empty: ReconcilePlan = { adopt: null, substitute: null };
    let localTimer = await readLocalTimer().catch(() => null);
    if (mounted.current) setStartUnconfirmed(localTimer !== null && !localTimer.startConfirmed);
    if (!needsReconciliation(localTimer, before)) return { plan: empty, checked: new Set(), status: null };

    let server;
    try {
      server = await getRunningTimer();
    } catch (error) {
      // Nobody has said whether the server has that timer. Posting its entry
      // now could record the work twice and leave the timer running.
      return { plan: empty, checked: new Set(), status: errorStatus(error) };
    }

    // Stop may have been tapped during the question. Then the timer must not
    // come back, and its entry is the one to compare.
    const queue = await readQueue().catch(() => before);
    localTimer = await readLocalTimer().catch(() => null);
    const start = localTimer?.startedAtWall;
    // Stop stores the entry first and removes the timer after it.
    if (queue.some((write) => write.kind === 'create' && write.payload.startedAt === start)) localTimer = null;
    const plan = planReconciliation({ localTimer, queue, server });
    if (plan.adopt !== null && localTimer !== null) {
      const adopted = {
        ...localTimer,
        serverEntryId: plan.adopt.serverEntryId,
        startedAtWall: plan.adopt.startedAt,
        startConfirmed: true,
      };
      await writeLocalTimer(adopted).catch(() => undefined);
      if (mounted.current) {
        setStartUnconfirmed(false);
        dispatch(
          runningTimerAdopted({
            id: plan.adopt.serverEntryId,
            localId: null,
            ticketId: adopted.ticketId,
            startedAt: plan.adopt.startedAt,
            description: adopted.description,
            ...localProvenance(adopted),
          })
        );
      }
    }
    return { plan, checked: new Set(queue.map((write) => write.id)), status: null };
  }, [dispatch]);

  /**
   * Show what the server says is running, except a timer the person has already
   * stopped here and whose stop is still waiting on this phone.
   */
  const adoptServerTimer = useCallback(
    async (timer: RunningTimer): Promise<void> => {
      // An unreadable queue may hold that stop, so it changes nothing.
      const queue = await readQueue().catch(() => null);
      if (queue === null || isStopWaiting(queue, timer)) return;
      if (mounted.current) dispatch(runningTimerAdopted(timer));
    },
    [dispatch]
  );

  const replay = useCallback(async (): Promise<ReplayResult> => {
    let gate: Promise<void> | null = null;
    // Again when another account's cold start has replaced the one waited for.
    while (coldStart.current !== null && gate !== coldStart.current) {
      gate = coldStart.current;
      await gate;
    }
    if (gate === null || !mounted.current) return NOTHING_DONE;
    let queue: QueuedWrite[];
    try {
      queue = await readQueue();
    } catch {
      // QueueStorageError: the queue is intact and untouched, so a later try
      // sends it rather than draining a view we could not read.
      return NOTHING_DONE;
    }
    const { plan, checked, status } = await reconcile(queue);

    let lastStatus: number | null = null;
    /** Entries whose work the server may already have, and nobody could say. */
    const unanswered = new Set<string>();
    const post = makeReplaySender({
      createTimeEntry,
      updateTimeEntry,
      // W06 (#3900). Both carry their own timestamps, so they satisfy the same
      // rule as the two above: nothing here defers a time stamp to drain.
      confirmSuggestion,
      dismissSuggestion,
      serverNow: () => serverNowMs().ms,
    });
    const send = makeReconciledSender({
      base: async (write) => {
        if (unanswered.has(write.id)) throw new StartUnansweredError();
        await post(write);
      },
      plan,
      updateTimeEntry,
      lookupWeekEntries: async (write) => {
        const startedAt = write.payload.startedAt;
        if (typeof startedAt !== 'string') return null;
        const week = await getTimesheet(weekStartFor(new Date(startedAt))).catch((error) => {
          // Its end may have been sent already, with the answer lost.
          if (hasUnconfirmedStart(write)) {
            unanswered.add(write.id);
            lastStatus = errorStatus(error);
          }
          return null;
        });
        return week === null ? null : week.days.flatMap((day) => day.entries);
      },
    });

    try {
      const result = await drain(async (write) => {
        lastStatus = null;
        if (hasUnconfirmedStart(write) && !checked.has(write.id)) {
          lastStatus = status;
          // Without a status the queue keeps it, and what is behind it, in order.
          throw new StartUnansweredError();
        }
        try {
          await send(write);
        } catch (error) {
          if (!(error instanceof StartUnansweredError)) lastStatus = errorStatus(error);
          throw error;
        }
      });
      const allSent = result.remaining === 0;
      if (!mounted.current) return { allSent, answered: true };
      dispatch(pendingWritesChanged(result.remaining));
      dispatch(needsAttentionChanged(result.needsAttentionTotal));
      // A retained failure that has burned several attempts is not "offline":
      // nothing behind it can move until somebody acts.
      setWedged(isQueueWedged({ ...result, lastStatus }));
      if (result.needsAttention.length > 0) {
        showToast({
          kind: 'error',
          text:
            result.needsAttention.length === 1
              ? '1 time entry needs attention. Re-enter it from the timesheet.'
              : `${result.needsAttention.length} time entries need attention. Re-enter them from the timesheet.`,
        });
      } else if (result.sent > 0) {
        // Only writes that actually reached the server are reported as synced —
        // never ones that merely moved to needs-attention.
        showToast({ kind: 'success', text: `Synced ${result.sent} offline time ${result.sent === 1 ? 'entry' : 'entries'}` });
      }
      // A reconciled or externally started entry can be running without the
      // store knowing, so the server stays the authority on what is live.
      try {
        const before = runningRef.current;
        const timer = await getRunningTimer();
        // Somebody started or stopped a timer meanwhile; this answer is older.
        if (runningRef.current !== before) return { allSent, answered: true };
        if (timer !== null) await adoptServerTimer(timer);
        else if (mounted.current && timer === null) {
          const stillLocal = await readLocalTimer().catch(() => null);
          // Do NOT clear a device-only timer just because the server has none:
          // it is not supposed to be there yet.
          if (stillLocal === null) dispatch(runningTimerAdopted(null));
        }
      } catch (error) {
        // Leave the local view alone rather than clearing a real timer.
        return { allSent, answered: isRefusal(errorStatus(error)) };
      }
      return { allSent, answered: true };
    } catch {
      await refreshQueueDepth();
      await refreshNeedsAttention();
      return NOTHING_DONE;
    }
  }, [adoptServerTimer, dispatch, reconcile, refreshQueueDepth, refreshNeedsAttention, showToast]);

  const replayRef = useRef(replay);
  const allSent = useRef(false);
  /** Null only before the first effect; created there so that it can be disposed. */
  const backlog = useRef<BacklogRetry | null>(null);

  useEffect(() => {
    replayRef.current = replay;
  }, [replay]);

  useEffect(() => {
    const retry = createBacklogRetry(async () => {
      if (mounted.current) setSending(true);
      try {
        const result = await replayRef.current();
        allSent.current = result.allSent;
        return result.allSent && result.answered;
      } finally {
        if (mounted.current) setSending(false);
      }
    });
    backlog.current = retry;
    // Timers stand still behind the lock screen.
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') retry.resume();
    });
    return () => {
      subscription.remove();
      retry.dispose();
      backlog.current = null;
    };
  }, []);

  const onSendNow = useCallback(async () => {
    allSent.current = false;
    await backlog.current?.sendNow();
    if (mounted.current && !allSent.current) {
      showToast({ kind: 'error', text: 'Could not be sent. It will be tried again.' });
    }
  }, [showToast]);

  useEffect(() => {
    backlog.current?.sync({ pending: pendingCount, connected });
  }, [connected, pendingCount]);

  const signingOut = useAppSelector(selectSigningOut);
  useEffect(() => {
    // The bar is there for the whole signed-in session, so it also takes the
    // typed ticket texts off the phone when the account leaves on purpose.
    if (signingOut) void clearTicketDrafts().catch((error) => reportInternalError(error, 'ticket-drafts-sign-out'));
  }, [signingOut]);

  // Cold start: the authority on "is a timer running" is the server, not this
  // process. A timer started from the web dashboard, or before a reinstall,
  // must appear here rather than being invisible until the next start 409s.
  //
  // Reading the depth here is also what sends a backlog from a PREVIOUS launch:
  // the effect above sees it and starts the retry.
  useEffect(() => {
    let cancelled = false;
    coldStart.current = (async () => {
      // Claim the queue for THIS account before anything can replay it. An
      // unowned queue is adopted; one left by a different technician is parked
      // and cleared. This — not the sign-out hook — is what makes a
      // cross-account replay impossible, because it runs on every path into a
      // session, including a re-login after a token expiry.
      if (userId !== null) await reconcileQueueOwner(userId).catch(() => null);
      await refreshQueueDepth();
      await refreshNeedsAttention();
      // A device-only timer survives a relaunch, and nothing on the server can
      // reveal it — without this the bar would be blank until the next tap.
      const localTimer = await readLocalTimer().catch(() => null);
      let before = runningRef.current;
      if (localTimer !== null && localTimer.serverEntryId === null && !cancelled && mounted.current) {
        setStartUnconfirmed(!localTimer.startConfirmed);
        before = {
          id: null,
          localId: localTimer.localId,
          ticketId: localTimer.ticketId,
          startedAt: localTimer.startedAtWall,
          description: localTimer.description,
          ...localProvenance(localTimer),
        };
        dispatch(runningTimerAdopted(before));
      }
      try {
        const timer = await getRunningTimer();
        // A null answer must not clear a device-only timer: the server is not
        // supposed to know about one yet. And no answer may replace a timer
        // that was started or stopped while it was on its way.
        if (!cancelled && mounted.current && runningRef.current === before) {
          if (timer !== null) await adoptServerTimer(timer);
          else if (localTimer === null) dispatch(runningTimerAdopted(null));
        }
      } catch (error) {
        const denied = classifyTimeEntryDenial(error);
        // Only an account-shaped verdict is a wall. Recording a per-row 403
        // here would withdraw time tracking app-wide until sign-out.
        if (denied !== null && isAccountLevelDenial(denied) && !cancelled && mounted.current) {
          // Record it once so every time surface reports the same explicit
          // reason instead of a blank screen.
          dispatch(timeAccessDenied(denied));
        }
        // Any other failure is transient: the bar stays hidden until the server
        // has been asked again.
        if (!cancelled && !isRefusal(errorStatus(error))) backlog.current?.askAgain();
      }
    })().catch((error) => reportInternalError(error, 'timer-bar-cold-start'));
    return () => {
      cancelled = true;
    };
  }, [adoptServerTimer, dispatch, refreshQueueDepth, refreshNeedsAttention, userId]);

  const onStop = useCallback(async () => {
    if (stopInFlight.current) return;
    stopInFlight.current = true;
    setBusy(true);
    try {
      const outcome = await stopRunningTimer(
        { running },
        {
          stopTimer,
          enqueue,
          readLocalTimer,
          clearLocalTimer,
          parkNeedsAttention,
          isConnected: () => connected,
          stamp: stampNow,
        }
      );
      if (!mounted.current) return;
      // One decision table, shared with TicketDetailScreen — see
      // screens/tickets/timerOutcomeEffects.ts.
      const effects = stopOutcomeEffects(outcome);
      if (effects.clearRunning) {
        dispatch(stoppedTimer());
        setStartUnconfirmed(false);
      }
      if (effects.accountDenial !== null) dispatch(timeAccessDenied(effects.accountDenial));
      if (effects.refreshQueueDepth) await refreshQueueDepth();
      if (effects.refreshNeedsAttention) await refreshNeedsAttention();
      if (mounted.current) showToast(effects.toast);
      /**
       * #5366. A stop that actually recorded a span opens the ticket with the
       * internal-note composer focused, so what was just done is written while
       * it is still in the technician's head — the entry used to land as
       * `No description` because the only way back to the ticket was to find
       * it again.
       *
       * `stopComposerTicketId` decides which ticket (or none) — shared with
       * TicketDetailScreen's own stop handler, see timerOutcomeEffects.ts.
       */
      const composerTicketId = stopComposerTicketId(outcome, running);
      if (mounted.current && composerTicketId !== null) {
        navigateToTicket(composerTicketId, { composeMode: 'internal', focusComposer: true });
      }
    } finally {
      stopInFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [connected, dispatch, refreshQueueDepth, refreshNeedsAttention, running]);

  // The bar no longer has to outlive the queue to report on it: replay toasts
  // go to the app-wide host (#5368), which is not a child of this bar.
  const visible = isTimerBarVisible({
    hasRunningTimer: running !== null,
    // A standing "needs attention" count keeps the bar mounted on its own: it
    // is the only place unbilled work is reported once the toast has gone.
    pendingCount: pendingCount + needsAttentionCount,
  });
  if (!visible) return null;

  // Runaway-timer guard (#5115): a timer nobody stopped showed up as a
  // 12h31m entry on the timesheet. Warns only — never auto-stops, since only
  // the technician knows when the work actually ended.
  const runningElapsedSeconds = running !== null ? elapsedSeconds(running, now) : 0;
  const showsLongRunningWarning = running !== null && isRunningTimerLong(runningElapsedSeconds);

  const ticket = running?.ticketId
    ? tickets.find((candidate) => candidate.id === running.ticketId)
    : undefined;
  const label = running?.ticketId
    ? (ticketRef({ internalNumber: running.ticketNumber ?? ticket?.internalNumber ?? null }) ??
      running.ticketSubject ??
      ticket?.subject ??
      'Ticket')
    : 'No ticket';

  // A line of its own, also while another timer runs: next to the clock there
  // is no room for it with large system text.
  const waitingLine = waitingToSyncVisible ? (
    <View style={styles.bar}>
      <Text style={styles.waiting}>
        {pendingCount === 1 ? '1 time entry waiting to sync' : `${pendingCount} time entries waiting to sync`}
      </Text>
      {/* Stays usable while the phone counts as offline, which can be wrong. */}
      <Pressable
        onPress={() => void onSendNow()}
        disabled={sending}
        accessibilityRole="button"
        accessibilityLabel={sending ? 'Sending waiting time entries' : 'Send now. Sends the waiting time entries.'}
        accessibilityState={{ disabled: sending, busy: sending }}
        style={[styles.sendNow, sending && styles.stopDisabled]}
      >
        <Text style={styles.sendNowText}>{sending ? 'Sending…' : 'Send now'}</Text>
      </Pressable>
    </View>
  ) : null;

  const bar = (
    <View style={styles.bar} accessibilityRole="summary">
      <View style={styles.left}>
        {running !== null ? (
          <>
            <Text style={styles.clock} accessibilityLabel="Elapsed time">
              {formatElapsed(elapsedSeconds(running, now))}
            </Text>
            <Text style={styles.ticket} numberOfLines={1}>
              {label}
            </Text>
            {running.id === null ? (
              <Text style={styles.chip} accessibilityLabel="Not yet synced">
                Not yet synced
              </Text>
            ) : null}
          </>
        ) : null}
      </View>

      {pendingCount > 0 && !waitingToSyncVisible ? (
        <View style={styles.badge} accessibilityLabel={`${pendingCount} unsent time entries`}>
          <Text style={styles.badgeText}>{pendingCount}</Text>
        </View>
      ) : null}

      {running !== null && denial === null ? (
        <Pressable
          onPress={() => void onStop()}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Stop timer"
          accessibilityState={{ disabled: busy }}
          style={[styles.stop, busy && styles.stopDisabled]}
        >
          <Text style={styles.stopText}>{busy ? '…' : 'Stop'}</Text>
        </Pressable>
      ) : null}
    </View>
  );

  const notices = (
    <>
      {showsLongRunningWarning ? (
        <Text style={styles.noticeAlarm} accessibilityLabel={`Still running — ${formatMinutes(runningElapsedSeconds / 60)}`}>
          Still running — {formatMinutes(runningElapsedSeconds / 60)}
        </Text>
      ) : null}
      {startUnconfirmed ? (
        <Text style={styles.notice}>
          Start not confirmed — a timer may also be running on the server.
        </Text>
      ) : null}
      {needsAttentionCount > 0 ? (
        <Pressable
          onPress={onOpenTimesheet}
          disabled={onOpenTimesheet === undefined}
          accessibilityRole="button"
          accessibilityLabel={`${needsAttentionCount} time ${needsAttentionCount === 1 ? 'entry needs' : 'entries need'} attention`}
        >
          <Text style={styles.noticeAlarm}>
            {needsAttentionCount === 1
              ? '1 time entry needs attention — open the timesheet'
              : `${needsAttentionCount} time entries need attention — open the timesheet`}
          </Text>
        </Pressable>
      ) : null}
      {wedged ? (
        <Text style={styles.noticeAlarm}>
          Time entries are not syncing. Your role may be missing the time-entries permission.
        </Text>
      ) : null}
    </>
  );

  return (
    <View>
      {notices}
      {waitingLine}
      {running !== null || !waitingToSyncVisible ? bar : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing['3'],
    paddingHorizontal: spacing['4'],
    paddingVertical: spacing['2'],
    backgroundColor: palette.dark.bg1,
    borderTopWidth: 1,
    borderTopColor: palette.dark.border,
  },
  left: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing['2'] },
  clock: { ...type.monoMd, color: palette.dark.textHi },
  ticket: { ...type.meta, color: palette.dark.textMd, flexShrink: 1 },
  waiting: { ...type.meta, color: palette.dark.textMd, flex: 1 },
  sendNow: {
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['2'],
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: palette.dark.border,
  },
  sendNowText: { ...type.meta, color: palette.dark.textHi },
  badge: {
    minWidth: 22,
    paddingHorizontal: spacing['2'],
    paddingVertical: 2,
    borderRadius: radii.full,
    backgroundColor: palette.warning.base,
    alignItems: 'center',
  },
  badgeText: { ...type.meta, color: palette.dark.bg0 },
  stop: {
    paddingHorizontal: spacing['3'],
    paddingVertical: spacing['2'],
    borderRadius: radii.md,
    backgroundColor: palette.deny.base,
  },
  stopDisabled: { opacity: 0.5 },
  chip: {
    ...type.meta,
    color: palette.warning.base,
    borderWidth: 1,
    borderColor: palette.warning.base,
    borderRadius: radii.full,
    paddingHorizontal: spacing['2'],
  },
  notice: {
    ...type.meta,
    color: palette.dark.textMd,
    backgroundColor: palette.dark.bg1,
    paddingHorizontal: spacing['4'],
    paddingVertical: spacing['1'],
  },
  noticeAlarm: {
    ...type.meta,
    color: palette.deny.base,
    backgroundColor: palette.dark.bg1,
    paddingHorizontal: spacing['4'],
    paddingVertical: spacing['1'],
  },
  stopText: { ...type.meta, color: palette.deny.onBase },
});
