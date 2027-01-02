import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { cn } from '@/lib/utils';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, X } from 'lucide-react';
import { useStore, type StoreApi } from 'zustand';
import type { TicketTemplateVars } from '@breeze/shared';
import type { CannedResponse } from '../../lib/ticketResponseTemplatesApi';
import { carriedFromTicket, useTicketSessionStore } from '../../stores/ticketSessionStore';
import { ActionMenu } from '../shared/ActionMenu';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { hashFor } from './ticketsPageHash';
import OutcomeNotice from '../shared/OutcomeNotice';
import type { CheckState } from '../../lib/outcomeCheck';
import type { ResolveConflict } from './useResolveOutcome';
import TicketComposer from './TicketComposer';
import TicketQuickTimeEntry from './TicketQuickTimeEntry';
import type { TicketDetail } from './ticketConfig';
import type { AssistLive } from './useAssistLive';
import { usePermissions } from '../../lib/permissions';
import { askToStopTimer, useRunningTimer } from '../../lib/timerActions';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { scrollWithinNearest } from '../../lib/scrollWithin';

export interface ResolveFormState {
  open: boolean;
  note: StoreApi<string>;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  /** The change is on its way: the button says so and takes no second press. */
  saving?: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  /** No answer came: the ticket is read to see whether it was resolved. */
  checking?: CheckState | null;
  onCheckAgain?: () => void;
  /** Another person resolved it first: the note was not saved, and can be added as an internal one. */
  conflict?: ResolveConflict | null;
  onAddAsInternalNote?: () => void;
  /** Shows a linked alert where it can be worked on, beside or behind the form. */
  onShowAlert: (alertId: string) => void;
}

export interface PendingFormState {
  open: 'pending' | 'on_hold' | null;
  reason: StoreApi<string>;
  saving?: boolean;
  onCancel: () => void;
  onSubmit: () => void;
}

interface Props {
  ticket: TicketDetail;
  merged: boolean;
  /** Without tickets:write nothing is written or decided here: only `toolbarExtra` stays. */
  canWrite: boolean;
  resolve: ResolveFormState;
  pending: PendingFormState;
  checklistConfirm: (() => void) | null;
  checklistCounts: { done: number; total: number; known: boolean } | null;
  onChecklistConfirmCancel: () => void;
  onChecklistConfirmAccept: () => void;
  onSend: (content: string, isPublic: boolean, attachmentIds: string[]) => Promise<void>;
  onUploadAttachment: (file: File) => Promise<void | { id: string }>;
  templates: CannedResponse[];
  /** Given while the canned responses could not be read: reads them again. */
  onRetryTemplates?: () => void;
  templateVars: TicketTemplateVars;
  toolbarExtra?: ReactNode;
  /** The page's r / n, routed through the workbench (see TicketComposer focusRequest). */
  composerFocus?: { mode: 'reply' | 'internal'; token: number } | null;
  /** Join live on an Assist ticket (#13240 W08); null when the user cannot
   *  write to the ticket, so the control is never offered. */
  live?: AssistLive | null;
  /** The zone's root: pinned to the bottom of the workbench where that scrolls, unless a panel is open. */
  zoneRef?: Ref<HTMLDivElement>;
  /** The zone was pinned or unpinned: what it covers is another height now. */
  onPinnedChange?: () => void;
}

const OPEN_WORK_ID = 'resolve-open-work';
const RESOLVE_OUTCOME_ID = 'resolve-outcome';
/** In these an alert still waits for somebody; a suppressed one was silenced on purpose. */
const OPEN_ALERT = new Set(['active', 'acknowledged']);

function ResolveForm({ ticket, note, noteRef, saving, checking = null, onCheckAgain, conflict, onAddAsInternalNote, onCancel, onSubmit, onShowAlert }: ResolveFormState & { ticket: TicketDetail }) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const value = useStore(note);
  const timerHere = useRunningTimer()?.ticketId === ticket.id;
  const openAlerts = ticket.alertLinks.filter((link) => link.alertStatus && OPEN_ALERT.has(link.alertStatus));
  const firstAlert = openAlerts[0];
  // The note on its way as an internal one, whose answer was lost: the composer that would say it is hidden.
  const noteSend = useTicketSessionStore((s) => (conflict ? s.pendingSends[ticket.id]?.find((item) => item.check) : undefined));
  const waitsFor = checking ?? noteSend?.check;
  return (
    <div className="rounded-md border p-3" data-testid="ticket-workbench-resolve-form">
      <label className="text-xs font-medium" htmlFor="resolve-note">{t('ticketWorkbench.resolve.noteLabel')}</label>
      <textarea
        ref={noteRef}
        id="resolve-note"
        value={value}
        onChange={(e) => note.setState(e.target.value)}
        rows={3}
        aria-describedby={timerHere || firstAlert ? OPEN_WORK_ID : undefined}
        className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-sm"
        data-testid="ticket-workbench-resolve-note"
      />
      {/* What resolving leaves as it is. */}
      <div id={OPEN_WORK_ID} className="mt-1 space-y-1 text-xs empty:hidden">
        {timerHere && (
          <div className="flex flex-wrap items-center gap-x-2" data-testid="ticket-resolve-timer">
            <p>{t('ticketWorkbench.resolve.timerRunning')}</p>
            {can('time_entries', 'write') && (
              <button
                type="button"
                // The button goes with the timer: the note gets the focus back.
                onClick={(event) => askToStopTimer(noteRef.current ?? event.currentTarget)}
                aria-haspopup="dialog"
                className="rounded px-1 py-0.5 font-medium text-primary-ink hover:underline"
                data-testid="ticket-resolve-stop-timer"
              >
                {t('ticketTimeBilling.stopTimer')}
              </button>
            )}
          </div>
        )}
        {firstAlert && (
          <div className="flex flex-wrap items-center gap-x-2" data-testid="ticket-resolve-alerts">
            <p>{t('ticketWorkbench.resolve.alertsOpen', { count: openAlerts.length })}</p>
            <button
              type="button"
              onClick={() => onShowAlert(firstAlert.alertId)}
              className="rounded px-1 py-0.5 font-medium text-primary-ink hover:underline"
              data-testid="ticket-resolve-show-alerts"
            >
              {t('ticketWorkbench.resolve.showAlerts')}
            </button>
          </div>
        )}
      </div>
      {conflict && (
        <p role="alert" className="mt-1.5 text-sm text-warning-ink" data-testid="ticket-resolve-conflict">
          {conflict.name ? t('ticketWorkbench.resolve.alreadyBy', { name: conflict.name }) : t('ticketWorkbench.resolve.already')}
        </p>
      )}
      {waitsFor && (
        <OutcomeNotice
          id={RESOLVE_OUTCOME_ID}
          state={waitsFor}
          message={noteSend ? t('ticketComposer.sendNotKnown') : t('ticketWorkbench.resolve.notKnown')}
          onRetry={() => (noteSend ? useTicketSessionStore.getState().checkSendAgain(ticket.id, noteSend.key) : onCheckAgain?.())}
          returnFocus={() => noteRef.current?.focus()}
          testId="ticket-resolve-not-known"
          retryTestId="ticket-resolve-check-again"
        />
      )}
      <div className="mt-1.5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="ticket-workbench-resolve-cancel">{t('common:actions.cancel')}</button>
        <button
          type="button"
          onClick={conflict ? onAddAsInternalNote : onSubmit}
          disabled={!value.trim()}
          // Not `disabled`, which would drop the focus of whoever pressed it.
          aria-disabled={saving || undefined}
          aria-describedby={waitsFor ? RESOLVE_OUTCOME_ID : undefined}
          // The ink as the fill: on `bg-success` no label reaches 4.5:1 in the light mode.
          className="rounded-md bg-success-ink px-3 py-1.5 text-sm font-medium text-success-foreground disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="ticket-workbench-resolve-submit"
        >
          {saving && !waitsFor ? t('common:states.saving') : conflict ? t('ticketComposer.addInternalNote') : t('ticketWorkbench.resolve.submit')}
        </button>
      </div>
    </div>
  );
}

function PendingForm({ open, reason, saving, onCancel, onSubmit }: PendingFormState) {
  const { t } = useTranslation('tickets');
  const value = useStore(reason);
  return (
    <div className="rounded-md border p-3" data-testid="ticket-workbench-pending-form">
      <label className="text-xs font-medium" htmlFor="pending-reason">{t('ticketWorkbench.pending.reasonLabel')}</label>
      <textarea
        id="pending-reason"
        value={value}
        onChange={(e) => reason.setState(e.target.value)}
        rows={2}
        maxLength={500}
        className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-sm"
        data-testid="ticket-workbench-pending-reason"
      />
      <div className="mt-1.5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted">{t('common:actions.cancel')}</button>
        <button
          type="button"
          onClick={onSubmit}
          aria-disabled={saving || undefined}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="ticket-workbench-pending-submit"
        >
          {saving ? t('common:states.saving') : open === 'pending' ? t('ticketWorkbench.pending.setPending') : t('ticketWorkbench.pending.putOnHold')}
        </button>
      </div>
    </div>
  );
}

/** In the place of the canned responses' menu while they could not be read. */
function CannedResponsesFailed({ onRetry }: { onRetry?: () => void }) {
  const { t } = useTranslation('tickets');
  const menu = useRef<HTMLSpanElement>(null);
  // Where the menu stood when Retry was pressed. It goes with the focus in it,
  // which then belongs to what took its place.
  const pressedIn = useRef<HTMLElement | null>(null);
  const failed = onRetry !== undefined;
  useLayoutEffect(() => {
    if (failed || !pressedIn.current) return;
    if (document.activeElement === document.body) pressedIn.current.querySelector('button')?.focus();
    pressedIn.current = null;
  }, [failed]);
  if (!onRetry) return null;
  const label = t('cannedResponsePicker.button');
  return (
    <span ref={menu}>
      <ActionMenu
        label={`${label}: ${t('cannedResponsePicker.loadFailed')}`}
        trigger={<><AlertTriangle className="h-3.5 w-3.5 text-warning-ink" aria-hidden="true" />{label}</>}
        triggerClassName="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
        testId="canned-picker-failed"
        items={[{
          id: 'retry',
          label: t('common:actions.retry'),
          hint: t('cannedResponsePicker.loadFailed'),
          onSelect: () => { pressedIn.current = menu.current?.parentElement ?? null; onRetry(); },
        }]}
      />
    </span>
  );
}

/**
 * What is about to be said sits with the composer, pinned under the thread: the
 * time entry and the resolve / pending forms, which take the composer's place while open (the composer stays
 * mounted, so a half-written reply survives).
 */
export default function TicketComposerZone({
  ticket, merged, canWrite, resolve, pending, checklistConfirm, checklistCounts,
  onChecklistConfirmCancel, onChecklistConfirmAccept, onSend, onUploadAttachment, templates, onRetryTemplates, templateVars, toolbarExtra, composerFocus, live = null, zoneRef, onPinnedChange,
}: Props) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const formOpen = !merged && (resolve.open || pending.open !== null);
  // Log time from the composer: the same entry as Time & billing, one click
  // from the reply at every width.
  const [logTimeOpen, setLogTimeOpen] = useState(false);
  useEffect(() => { setLogTimeOpen(false); }, [ticket.id]);
  // The composer's mode, for the Join live line: only public replies reach Assist.
  const [composerMode, setComposerMode] = useState<'reply' | 'internal'>('reply');
  const liveRequester = ticket.assist?.ownerDisplayName?.trim() || ticket.submitterName?.trim() || null;
  const canLogTime = can('time_entries', 'write');
  const showLive = !merged && live !== null && (live.available || live.joined || live.error !== null);

  const carried = useTicketSessionStore(state => state.carried?.ticketId === ticket.id);
  const [confirming, setConfirming] = useState<{ ticketId: string; name: string } | null>(null);
  const elsewhere = live?.elsewhere || live?.elsewhereUnknown;
  const presence = ticket.assist?.live;
  const holder = live?.heldBy ?? live?.takenBy ?? (presence && !presence.self ? presence.name : null);
  const continueHere = live?.selfElsewhere || live?.error === 'presence_moved';

  function liveAction(state: AssistLive) {
    if (state.joined) return { label: t('ticketWorkbench.assistLive.leave'), run: state.leave };
    if (state.joining) return { label: t('ticketWorkbench.assistLive.joining'), run: undefined };
    if (elsewhere) return { label: t('ticketWorkbench.assistLive.switchHere'), run: state.switchHere };
    if (holder) return {
      label: t('ticketWorkbench.assistLive.takeOver'),
      run: () => setConfirming({ ticketId: ticket.id, name: holder }),
    };
    return {
      label: continueHere ? t('ticketWorkbench.assistLive.continueHere') : t('ticketWorkbench.assistLive.join'),
      run: state.join,
    };
  }
  const action = live?.available ? liveAction(live) : null;
  // Whether the status line below has a sentence (its branches, in order).
  const liveSentence = !!live && (live.joined || !!live.error || !!elsewhere || !!holder);

  const logTimeShown = logTimeOpen && canLogTime;
  const panelOpen = !merged && canWrite && (logTimeShown || resolve.open || pending.open !== null);
  // What opens is brought into view with its buttons, and its first field has the focus.
  const panelsRef = useRef<HTMLDivElement>(null);
  const openPanel = !panelOpen ? null : pending.open !== null ? 'pending' : resolve.open ? 'resolve' : 'time';
  const pinnedChanged = useRef(onPinnedChange);
  pinnedChanged.current = onPinnedChange;
  useEffect(() => {
    pinnedChanged.current?.();
    const panel = panelsRef.current?.lastElementChild;
    if (!openPanel || !(panel instanceof HTMLElement)) return;
    panel.querySelector<HTMLElement>('input, select, textarea')?.focus({ preventScroll: true });
    scrollWithinNearest(panel);
  }, [openPanel]);

  const panels = !merged && canWrite && (
    <>
      <ConfirmDialog
        open={checklistConfirm !== null && checklistCounts !== null}
        variant="warning"
        title={t('checklists:resolveConfirm.title')}
        message={checklistCounts?.known
          ? t('checklists:resolveConfirm.body', {
              count: checklistCounts.total - checklistCounts.done,
              total: checklistCounts.total,
            })
          : /* The counts are unknown because the checklist failed to load —
               say that rather than claiming "0 of 0 steps are unticked". */
            t('checklists:errors.loadFailed')}
        confirmLabel={t('checklists:resolveConfirm.confirm')}
        cancelLabel={t('checklists:resolveConfirm.cancel')}
        dialogTestId="ticket-checklist-resolve-confirm"
        confirmTestId="ticket-checklist-resolve-confirm-accept"
        onClose={onChecklistConfirmCancel}
        onConfirm={onChecklistConfirmAccept}
      />
      {logTimeShown && (
        <section className="rounded-md border p-3" data-testid="ticket-log-time-panel" aria-labelledby="ticket-log-time-heading">
          <div className="mb-2 flex items-center justify-between">
            <h3 id="ticket-log-time-heading" className="text-xs font-medium">{t('ticketTimeBilling.logTime')}</h3>
            <button
              type="button"
              onClick={() => setLogTimeOpen(false)}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label={t('common:actions.close')}
              data-testid="ticket-log-time-close"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          <TicketQuickTimeEntry key={ticket.id} ticketId={ticket.id} testIdPrefix="ticket-log-time" onLogged={(_logged, stillOpen) => { if (stillOpen) setLogTimeOpen(false); }} />
        </section>
      )}
      {resolve.open && <ResolveForm {...resolve} ticket={ticket} />}
      {pending.open && <PendingForm {...pending} />}
    </>
  );

  return (
    // Rules and the internal wash span the column; only what is written keeps
    // the thread's measure (the feed's right edge). Where the workbench scrolls
    // (a phone, a low window) the composer stays pinned at its bottom. With a panel
    // open it would cover the conversation: then the zone scrolls with the rest.
    <div ref={zoneRef} className={cn('shrink-0 bg-background print:hidden', !panelOpen && 'sticky bottom-0 z-10')} data-pinned={!panelOpen} data-testid="ticket-composer-zone">
      <div className="border-t pb-1 pt-3 [&:has(>div:empty)]:hidden">
        <div ref={panelsRef} className="max-w-[78ch] space-y-2 px-4" data-testid="ticket-composer-panels">{panels}</div>
      </div>
      {showLive && live && (
        // Join live (#13240 W08): the person in Assist sees the technician is
        // here, and the feed reloads every few seconds while joined.
        <div className="border-t px-4 py-2" data-testid="ticket-assist-live">
          <div className="flex max-w-[78ch] flex-wrap items-center gap-x-3 gap-y-1.5">
            {/* With nothing to say (Join live, Keep reply open), the sentence
                takes no basis, so the buttons share one row (#14081). */}
            <div
              className={cn('flex min-w-0 flex-1 items-start gap-1.5 text-xs text-muted-foreground', liveSentence ? 'basis-48' : 'basis-0')}
              data-testid="ticket-assist-live-text"
            >
              {live.joined && <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-success" aria-hidden="true" />}
              <p className="min-w-0 break-words [overflow-wrap:anywhere]">
                <span role="status" aria-live="polite" data-testid="ticket-assist-live-status">
                  {live.joined ? (
                    <>
                      {liveRequester
                        ? t('ticketWorkbench.assistLive.status', { name: liveRequester })
                        : t('ticketWorkbench.assistLive.statusUnnamed')}
                      {live.tookOverFrom && <> {t('ticketWorkbench.assistLive.tookOver', { name: live.tookOverFrom })}</>}
                    </>
                  ) : live.error === 'presence_taken' ? (
                    t('ticketWorkbench.assistLive.ended.presence_taken', { name: live.takenBy || t('ticketWorkbench.assistLive.anotherTechnician') })
                  ) : live.error ? (
                    t(/* i18n-dynamic */ `ticketWorkbench.assistLive.ended.${live.error}`)
                  ) : live.elsewhere ? (
                    <>
                      {t('ticketWorkbench.assistLive.elsewhereLink')}{' '}
                      <a
                        href={'/tickets' + hashFor({ selection: live.elsewhere.number })}
                        onClick={(event) => claimSamePageHashClick(event)}
                        className="font-medium text-primary-ink hover:underline"
                        data-testid="ticket-assist-live-elsewhere-link"
                      >{live.elsewhere.number}</a>.
                    </>
                  ) : live.elsewhereUnknown ? (
                    t('ticketWorkbench.assistLive.elsewhereUnknown')
                  ) : holder ? (
                    t('ticketWorkbench.assistLive.held', { name: holder })
                  ) : null}
                </span>
                {/* Its own region, so switching reply / internal announces only this sentence. */}
                <span role="status" aria-live="polite" data-testid="ticket-assist-live-internal">
                  {live.joined && composerMode === 'internal' && <> {t('ticketWorkbench.assistLive.internalNote')}</>}
                </span>
              </p>
            </div>
            {action && (
              <button
                type="button"
                onClick={() => void action.run?.()}
                disabled={live.joining}
                className="ml-auto inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                data-testid="ticket-assist-live-toggle"
                data-joined={live.joined ? 'true' : 'false'}
              >
                {action.label}
              </button>
            )}
            {live.available && ticket.assist && ticket.status !== 'closed' && !carried && (
              <button
                type="button"
                onClick={() => useTicketSessionStore.getState().carry(carriedFromTicket(ticket), { open: true })}
                className="shrink-0 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                data-testid="ticket-keep-reply-open"
              >
                {t('ticketWorkbench.assistLive.keepOpen')}
              </button>
            )}
          </div>
          {live.available && !live.joined && !live.joining && !elsewhere && holder &&
            confirming?.ticketId === ticket.id && confirming.name === holder && (
            <ConfirmDialog
              open
              variant="warning"
              title={t('ticketWorkbench.assistLive.takeOver')}
              message={t('ticketWorkbench.assistLive.confirmTakeOver', { name: holder })}
              confirmLabel={t('ticketWorkbench.assistLive.takeOver')}
              confirmTestId="ticket-assist-live-confirm-takeover"
              onClose={() => setConfirming(null)}
              onConfirm={() => {
                setConfirming(null);
                void live.takeOver();
              }}
            />
          )}
        </div>
      )}
      {merged ? (
        <p className="border-t bg-muted/30 px-4 py-3 text-sm text-muted-foreground" data-testid="ticket-merged-readonly">
          {t('ticketWorkbench.mergedBanner.readOnly')}
        </p>
      ) : !canWrite ? (
        <div className="border-t px-4 py-2 empty:hidden">{toolbarExtra}</div>
      ) : (
        <TicketComposer
            key={ticket.id}
            draftKey={ticket.id}
            hidden={formOpen}
            // On a Breeze Assist ticket the reply goes to the OS account: name it as the live line does.
            requesterName={ticket.assist ? liveRequester : ticket.submitterName}
            requesterEmail={ticket.submitterEmail ?? null}
            requesterHasPortalLogin={!!ticket.submittedBy}
            replyChannel={ticket.assist ? 'assist' : ticket.submitterEmail ? 'email' : null}
            onSend={onSend}
            onUploadAttachment={onUploadAttachment}
            templates={templates}
            templateVars={templateVars}
            toolbarExtra={<><CannedResponsesFailed onRetry={onRetryTemplates} />{toolbarExtra}</>}
            onLogTime={canLogTime ? () => setLogTimeOpen((open) => !open) : undefined}
            logTimeOpen={logTimeOpen}
            contentClassName="max-w-[78ch]"
            focusRequest={composerFocus}
            onModeChange={setComposerMode}
          />
      )}
    </div>
  );
}
