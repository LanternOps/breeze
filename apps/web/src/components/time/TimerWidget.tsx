import { usePermissions } from '../../lib/permissions';
import { useJwtClaims } from '../../lib/authScope';
import BillingOutcome from './BillingOutcome';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, Square } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { stopTimerAction, onTimerChanged, type RunningTimer } from '../../lib/timerActions';
import { pollWhileVisible } from '../../lib/pollWhileVisible';
import { ActionError } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { formatElapsedSeconds } from '../../lib/timeFormat';
import { formatNumber } from '../../lib/i18n/format';
import { cn } from '@/lib/utils';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { showToast } from '../shared/Toast';

const POLL_MS = 60_000;

/** Null only when the server says that no timer runs; every other failure throws. */
async function readRunningTimer(): Promise<RunningTimer | null> {
  const res = await fetchWithAuth('/time-entries/running');
  if (!res.ok) throw new Error(`The running timer answered ${res.status}`);
  const body = (await res.json()) as { data?: RunningTimer | null } | null;
  if (body?.data === undefined) throw new Error('The running timer answered without data');
  return body.data;
}

/** "1 hour 12 minutes", in the reader's language. Without seconds: it is a name, and it changes each minute. */
function spokenDuration(totalSeconds: number): string {
  const minutes = Math.max(0, Math.floor(totalSeconds / 60));
  const part = (value: number, unit: 'hour' | 'minute') => formatNumber(value, { style: 'unit', unit, unitDisplay: 'long' });
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return part(minutes, 'minute');
  return minutes % 60 === 0 ? part(hours, 'hour') : `${part(hours, 'hour')} ${part(minutes % 60, 'minute')}`;
}

export default function TimerWidget() {
  const { t } = useTranslation('common');
  const { can } = usePermissions();
  const canManageBilling = can('time_entries', 'manage_billing');
  // /time-entries/* is partner/system-scope only (#7498): an org-scoped user
  // (e.g. Org Viewer) would 403 on every page, so don't issue the request.
  // 'unresolved' (token not restored yet) also waits rather than guessing.
  const jwt = useJwtClaims();
  // Below Tailwind's `md` the widget is one button with the clock: with the
  // ticket beside it, the header lay over its own menu button, organization and search.
  const compact = useMediaQuery('(max-width: 767.98px)');
  // It also needs time_entries:read, which read-only partner roles such as
  // Partner Viewer lack (#10295); permissions still loading count as "not yet".
  const timersAvailable =
    jwt.status === 'resolved' &&
    (jwt.claims.scope === 'partner' || jwt.claims.scope === 'system') &&
    can('time_entries', 'read');
  const [timer, setTimer] = useState<RunningTimer | null>(null);
  const [elapsed, setElapsed] = useState(0);
  // The timer that the window is for. It stays when that timer is gone, with the text.
  const [stopFor, setStopFor] = useState<RunningTimer | null>(null);
  const popoverOpen = stopFor !== null;
  const [description, setDescription] = useState('');
  const [billable, setBillable] = useState(false);
  const [stopping, setStopping] = useState(false);
  // A stop was sent and no answer came: the text may be saved.
  const [unanswered, setUnanswered] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const reads = useRef({ asked: 0, answered: 0 });
  const refresh = useCallback(() => {
    const read = ++reads.current.asked;
    readRunningTimer().then((running) => {
      // An older answer that arrives late says nothing about now.
      if (read < reads.current.answered) return;
      reads.current.answered = read;
      setTimer(running);
    }).catch(() => {
      // Not known is not "no timer": what was read last stays, and the next poll asks again.
    });
  }, []);

  // The window or the whole widget goes, and the pressed button with it.
  const page = useRef<HTMLElement | null>(null);
  const watchFocus = useFocusAfterAction(page);
  const headingAfterwards = useCallback(() => {
    page.current = document.querySelector('main') ?? document.body;
    watchFocus();
  }, [watchFocus]);

  const timerRuns = timer !== null;
  const closeStop = useCallback(() => {
    if (timerRuns) buttonRef.current?.focus();
    else headingAfterwards();
    setStopFor(null);
  }, [timerRuns, headingAfterwards]);

  useEffect(() => {
    if (!timersAvailable) return;
    refresh();
    const stopPolling = pollWhileVisible(refresh, POLL_MS);
    const unsubscribe = onTimerChanged(refresh);
    return () => { stopPolling(); unsubscribe(); };
  }, [refresh, timersAvailable]);

  useEffect(() => {
    if (!timer) return;
    const tick = () => setElapsed(Math.floor((Date.now() - new Date(timer.startedAt).getTime()) / 1000));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [timer]);

  // Only a window in which nothing was typed or changed closes by a press beside it, on
  // the clock or on its ticket: everything else would be lost without a word.
  const untouched = stopFor !== null && !stopping && description === (stopFor.description ?? '') && billable === stopFor.isBillable;
  useEffect(() => {
    if (!untouched) return;
    const onDown = (e: MouseEvent) => {
      const pressed = e.target as Node;
      // The clock closes it by its own click: closed here already, that click would open it again.
      if (!popoverRef.current?.contains(pressed) && !buttonRef.current?.contains(pressed)) setStopFor(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [untouched]);

  // Escape closes the popover and returns focus to the stop button. With something
  // typed or changed, an Escape for a menu or a search box of the page is not for it.
  useEffect(() => {
    if (!popoverOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const at = document.activeElement;
      const here = !at || at === document.body || popoverRef.current?.contains(at) || buttonRef.current?.contains(at);
      if (!untouched && !here) return;
      e.preventDefault();
      closeStop();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [popoverOpen, closeStop, untouched]);

  // Focus the description textarea when the popover opens.
  useEffect(() => {
    if (popoverOpen) textareaRef.current?.focus();
  }, [popoverOpen]);

  const shown = timer ?? stopFor;
  if (!shown) return null;
  // The stop request stops whichever timer runs: never send this text to another one.
  const gone = stopFor !== null && timer?.id !== stopFor.id && !stopping;
  const subject = stopFor !== null && timer?.id === stopFor.id ? timer : stopFor;

  const pressClock = () => {
    if (stopFor) {
      if (untouched) closeStop();
      return;
    }
    if (!timer) return;
    setDescription(timer.description ?? '');
    setBillable(timer.isBillable);
    setUnanswered(false);
    setStopFor(timer);
  };

  const submitStop = async () => {
    if (!subject || stopping || gone) return;
    headingAfterwards();
    setStopping(true);
    try {
      // The last poll may be a minute old, and the request names no timer.
      const running = await readRunningTimer().catch(() => subject);
      if (running?.id !== subject.id) {
        setTimer(running);
        return;
      }
      await stopTimerAction({ description: description || undefined, ...(canManageBilling && billable !== subject.isBillable ? { isBillable: billable } : {}) });
      setStopFor(null);
      setTimer(null);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('longTail.time.TimerWidget.errors.stopFailed') });
      if (!(err instanceof ActionError) || err.status === 0 || err.status >= 500) setUnanswered(true);
      // It may be refused because the timer is gone: then the window says so.
      refresh();
    } finally {
      setStopping(false);
    }
  };

  const clock = (
    <>
      <Clock className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
      <span className="font-mono text-xs tabular-nums" data-testid="timer-widget-elapsed">{formatElapsedSeconds(elapsed)}</span>
    </>
  );
  const ticketLink = (of: RunningTimer, className: string, onClick?: () => void) => of.ticketId && (
    <a href={`/tickets/${of.ticketId}`} onClick={onClick} className={cn('truncate hover:underline', className)} data-testid="timer-widget-ticket" title={of.ticketSubject ?? undefined}>
      {of.ticketNumber ?? t('longTail.time.TimerWidget.ticketFallback')}
    </a>
  );
  const buttonName = compact && timer
    ? t('longTail.time.TimerWidget.running', { duration: spokenDuration(elapsed) })
    : t('longTail.time.TimerWidget.stopTimer');

  return (
    // Compact, the window is placed from the edge of the header (`max-md:relative`), not from the button.
    <div className={compact ? 'shrink-0' : 'relative flex items-center gap-1 rounded-md border border-primary/40 bg-primary/5 px-2 py-1'} data-testid="timer-widget">
      {!compact && clock}
      {!compact && ticketLink(shown, 'max-w-32 text-xs text-primary')}
      <button
        type="button"
        ref={buttonRef}
        onClick={pressClock}
        className={compact
          ? 'flex h-9 items-center gap-1 rounded-md border border-primary/40 bg-primary/5 px-1.5 hover:bg-primary/10'
          : 'rounded p-0.5 text-muted-foreground hover:text-destructive'}
        title={buttonName}
        aria-label={buttonName}
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
        data-testid="timer-widget-stop"
      >
        {compact ? clock : <Square className="h-3.5 w-3.5" aria-hidden />}
      </button>
      {subject && (
        <div ref={popoverRef} role="dialog" aria-label={t('longTail.time.TimerWidget.stopTimer')} className={cn('absolute top-full z-50 rounded-lg border bg-popover p-3 shadow-lg', compact ? 'right-2 mt-1 w-[min(18rem,calc(100vw-1rem))]' : 'right-0 mt-2 w-72')} data-testid="timer-stop-popover">
          <p className="mb-2 text-sm font-medium">{t('longTail.time.TimerWidget.stopTimer')}</p>
          {compact && (
            <div className="mb-2 flex min-w-0 items-center gap-3 text-sm">
              {!gone && <span className="font-mono tabular-nums">{formatElapsedSeconds(elapsed)}</span>}
              {ticketLink(subject, 'leading-9 text-primary-ink', () => { if (untouched) setStopFor(null); })}
            </div>
          )}
          <BillingOutcome stamp={subject} overrides={canManageBilling && billable !== subject.isBillable ? { isBillable: billable } : undefined} testId="timer-stop-outcome" />
          <textarea ref={textareaRef} value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t('longTail.time.TimerWidget.descriptionPlaceholder')} rows={2} aria-label={t('common:labels.description')} className="mb-2 w-full rounded-md border bg-background px-2 py-1.5 text-sm" data-testid="timer-stop-description" />
          <label className="mb-3 flex items-center gap-2 text-sm">
            <input type="checkbox" disabled={!canManageBilling} checked={billable} onChange={(e) => setBillable(e.target.checked)} data-testid="timer-stop-billable" />
            {t('longTail.time.TimerWidget.billable')}
          </label>
          <p role="status" className={gone ? 'mb-3 text-sm text-destructive' : 'sr-only'} data-testid="timer-stop-gone">{gone && (unanswered ? t('longTail.time.TimerWidget.stoppedUnanswered') : t('longTail.time.TimerWidget.stoppedElsewhere'))}</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={closeStop} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="timer-stop-cancel">{gone ? t('common:actions.close') : t('common:actions.cancel')}</button>
            <button type="button" onClick={() => void submitStop()} aria-disabled={stopping || gone || undefined} className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50" data-testid="timer-stop-submit">
              {stopping ? t('common:states.saving') : t('longTail.time.TimerWidget.stopAndSave')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
