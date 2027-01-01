import { useEffect, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { cn } from '@/lib/utils';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { Sparkles, X } from 'lucide-react';
import { useStore, type StoreApi } from 'zustand';
import type { TicketTemplateVars } from '@breeze/shared';
import type { CannedResponse } from '../../lib/ticketResponseTemplatesApi';
import type { TicketConfig } from '../../lib/ticketConfigApi';
import { TicketProposalCard } from '../aiAgents/TicketProposalCard';
import { carriedFromTicket, useTicketSessionStore } from '../../stores/ticketSessionStore';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import MaturityBadge from '@/components/shared/MaturityBadge';
import { hashFor } from './ticketsPageHash';
import TicketComposer from './TicketComposer';
import TicketQuickTimeEntry from './TicketQuickTimeEntry';
import type { TicketDetail } from './ticketConfig';
import type { TicketAiAssist } from './useTicketAiAssist';
import type { AssistLive } from './useAssistLive';
import { draftDisplayText, translatedPriorityLabel } from './ticketWorkbenchTypes';
import { usePermissions } from '../../lib/permissions';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';

export interface ResolveFormState {
  open: boolean;
  note: StoreApi<string>;
  noteRef: RefObject<HTMLTextAreaElement | null>;
  onCancel: () => void;
  onSubmit: () => void;
}

export interface PendingFormState {
  open: 'pending' | 'on_hold' | null;
  reason: StoreApi<string>;
  onCancel: () => void;
  onSubmit: () => void;
}

interface Props {
  ticket: TicketDetail;
  merged: boolean;
  /** Without tickets:write nothing is written or decided here: only `toolbarExtra` stays. */
  canWrite: boolean;
  config: TicketConfig | null;
  categories: Array<{ id: string; name: string }>;
  ai: TicketAiAssist;
  resolve: ResolveFormState;
  pending: PendingFormState;
  checklistConfirm: (() => void) | null;
  checklistCounts: { done: number; total: number; known: boolean } | null;
  onChecklistConfirmCancel: () => void;
  onChecklistConfirmAccept: () => void;
  onSend: (content: string, isPublic: boolean, attachmentIds: string[]) => Promise<void>;
  onUploadAttachment: (file: File) => Promise<void | { id: string }>;
  templates: CannedResponse[];
  templateVars: TicketTemplateVars;
  toolbarExtra?: ReactNode;
  /** The page's r / n, routed through the workbench (see TicketComposer focusRequest). */
  composerFocus?: { mode: 'reply' | 'internal'; token: number } | null;
  /** Join live on an Assist ticket (#13240 W08); null when the user cannot
   *  write to the ticket, so the control is never offered. */
  live?: AssistLive | null;
  /** The zone's root: pinned to the bottom of the scrolling workbench on a phone. */
  zoneRef?: Ref<HTMLDivElement>;
}

const PANEL = 'rounded-md border bg-muted/30 p-2';

function ResolveForm({ note, noteRef, onCancel, onSubmit }: ResolveFormState) {
  const { t } = useTranslation('tickets');
  const value = useStore(note);
  return (
    <div className="rounded-md border p-3" data-testid="ticket-workbench-resolve-form">
      <label className="text-xs font-medium" htmlFor="resolve-note">{t('ticketWorkbench.resolve.noteLabel')}</label>
      <textarea
        ref={noteRef}
        id="resolve-note"
        value={value}
        onChange={(e) => note.setState(e.target.value)}
        rows={3}
        className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-sm"
        data-testid="ticket-workbench-resolve-note"
      />
      <div className="mt-1.5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="ticket-workbench-resolve-cancel">{t('common:actions.cancel')}</button>
        <button
          type="button"
          onClick={onSubmit}
          disabled={!value.trim()}
          className="rounded-md bg-success px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
          data-testid="ticket-workbench-resolve-submit"
        >
          {t('ticketWorkbench.resolve.submit')}
        </button>
      </div>
    </div>
  );
}

function PendingForm({ open, reason, onCancel, onSubmit }: PendingFormState) {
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
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white"
          data-testid="ticket-workbench-pending-submit"
        >
          {open === 'pending' ? t('ticketWorkbench.pending.setPending') : t('ticketWorkbench.pending.putOnHold')}
        </button>
      </div>
    </div>
  );
}

/**
 * Everything that is about to be said or decided sits with the composer,
 * pinned under the thread: AI suggestions and drafts, the checklist nudge,
 * and the resolve / pending forms, which take the composer's place while open
 * (the composer stays mounted, so a half-written reply survives).
 */
export default function TicketComposerZone({
  ticket, merged, canWrite, config, categories, ai, resolve, pending, checklistConfirm, checklistCounts,
  onChecklistConfirmCancel, onChecklistConfirmAccept, onSend, onUploadAttachment, templates, templateVars, toolbarExtra, composerFocus, live = null, zoneRef,
}: Props) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const { triageSuggestion, triageLoading, applyingTriage, rejectingTriage, aiDrafts, draftContent, setDraftContent, sendingDraftId, discardingDraftId } = ai;
  const suggestedCategoryName = triageSuggestion?.categoryId
    ? (categories.find((category) => category.id === triageSuggestion.categoryId)?.name ?? triageSuggestion.categoryName ?? t('ticketWorkbench.triage.suggestedCategory'))
    : null;
  const triageReasons = triageSuggestion?.reasons.filter((reason) => reason.trim().length > 0) ?? [];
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

  const panels = !merged && canWrite && (
    <>
      {(triageSuggestion || triageLoading) && (
        <div className={PANEL} data-testid="ticket-triage-suggestion">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                {t('ticketWorkbench.triage.title')}
              </div>
              {triageLoading ? (
                <p className="mt-1 text-xs text-muted-foreground">{t('ticketWorkbench.triage.checking')}</p>
              ) : triageSuggestion ? (
                <>
                  <div className="mt-1 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
                    {triageSuggestion.priority && <span>{t('ticketWorkbench.triage.priority', { priority: translatedPriorityLabel(config, triageSuggestion.priority, t) })}</span>}
                    {suggestedCategoryName && <span>{t('ticketWorkbench.triage.category', { category: suggestedCategoryName })}</span>}
                    <span>{t('ticketWorkbench.triage.confidence', { percent: Math.round(triageSuggestion.confidence * 100) })}</span>
                  </div>
                  {triageReasons.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5" data-testid="ticket-triage-reasons">
                      {triageReasons.map((reason) => (
                        <span key={reason} className="rounded border bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
                          {reason}
                        </span>
                      ))}
                    </div>
                  )}
                </>
              ) : null}
            </div>
            {triageSuggestion && (
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => void ai.rejectTriageSuggestion()}
                  disabled={applyingTriage || rejectingTriage}
                  className="inline-flex items-center justify-center rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                  data-testid="ticket-triage-reject"
                >
                  {rejectingTriage ? t('common:states.saving') : t('ticketWorkbench.triage.notRight')}
                </button>
                <button
                  type="button"
                  onClick={() => void ai.applyTriageSuggestion()}
                  disabled={applyingTriage || rejectingTriage}
                  className="inline-flex items-center justify-center rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                  data-testid="ticket-triage-apply"
                >
                  {applyingTriage ? t('ticketWorkbench.triage.applying') : t('common:actions.apply')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {ai.aiProposal && (
        <TicketProposalCard proposal={ai.aiProposal.proposal} t={t} onPostNote={ai.postAiProposalNote} posting={ai.postingProposal} />
      )}
      {aiDrafts.map((draft) => {
        const reviewState = draft.kind === 'reply' && draft.replyState?.mode === 'review' ? draft.replyState : null;
        const sendOutcome = ai.aiSendOutcome[draft.id];
        const heldCode = reviewState ? (sendOutcome?.kind === 'hold' ? sendOutcome.code : reviewState.lastHold) : null;
        const currentText = draftContent[draft.id] ?? draftDisplayText(draft);
        const sendingAsAi = ai.sendingAsAiId === draft.id;
        // #13580: canSendAsAi is also false once the reply is approved or sent.
        // The API's approvalStatus survives a reload; the in-page outcome does not.
        const aiReplySent = reviewState?.approvalStatus === 'sent';
        const aiReplyApproved = !aiReplySent && (sendOutcome?.kind === 'pending' || reviewState?.approvalStatus === 'approved_pending_send');
        return (
        // At most one `reply` + one `resolution_note` draft can be active at
        // once (ticket_drafts_active_uq) — testids are keyed per kind (not per
        // draft id) so both cards are independently addressable.
        <div key={draft.id} className={PANEL} data-testid={`ticket-ai-draft-${draft.kind}`}>
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            {draft.kind === 'reply' ? t('ticketWorkbench.aiDraft.kindReply') : t('ticketWorkbench.aiDraft.kindResolutionNote')}
            <MaturityBadge feature="ai_helpdesk" />
            {draft.kind === 'reply' && draft.replyClass && (
              <span className="font-normal text-muted-foreground" data-testid="ticket-ai-draft-reply-class">
                · {t(/* i18n-dynamic */ `ticketWorkbench.aiDraft.replyClass.${draft.replyClass}`)}
              </span>
            )}
          </div>
          <textarea
            value={currentText}
            onChange={(e) => setDraftContent((prev) => ({ ...prev, [draft.id]: e.target.value }))}
            rows={3}
            className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-sm"
            data-testid={`ticket-ai-draft-${draft.kind}-content`}
          />
          {reviewState && (
            <div className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
              {reviewState.recipient && (
                <p data-testid="ticket-ai-draft-reply-recipient">{t('ticketWorkbench.aiDraft.recipient', { recipient: reviewState.recipient })}</p>
              )}
              {reviewState.disclosureLine && (
                <p className="italic" data-testid="ticket-ai-draft-reply-disclosure">{reviewState.disclosureLine}</p>
              )}
              <p>{t('ticketWorkbench.aiDraft.reviewHint')}</p>
              {!reviewState.canSendAsAi && !aiReplyApproved && !aiReplySent && <p>{t('ticketWorkbench.aiDraft.notApprover')}</p>}
              {sendOutcome?.kind === 'confirming' && <p>{t('ticketWorkbench.aiDraft.stepUpHint')}</p>}
              {aiReplyApproved && <p>{t('ticketWorkbench.aiDraft.pendingSent')}</p>}
              {aiReplySent && <p>{t('ticketWorkbench.aiDraft.sentAsAi')}</p>}
              {sendOutcome?.kind === 'needs_device' && (
                <p className="text-warning-ink" data-testid="ticket-ai-draft-reply-step-up-needs-device">{t('ticketWorkbench.aiDraft.stepUpNeedsDevice')}</p>
              )}
              {heldCode && (
                <div className="rounded-md border border-warning/40 bg-warning/10 p-1.5 text-foreground" data-testid="ticket-ai-draft-reply-hold">
                  <p className="font-medium">{t('ticketWorkbench.aiDraft.heldTitle')}</p>
                  <p>{t(/* i18n-dynamic */ `ticketWorkbench.aiDraft.hold.${heldCode}`)}</p>
                </div>
              )}
            </div>
          )}
          <div className="mt-1.5 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => void ai.discardAiDraft(draft)}
              disabled={sendingDraftId === draft.id || discardingDraftId === draft.id}
              className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
              data-testid={`ticket-ai-draft-${draft.kind}-discard`}
            >
              {discardingDraftId === draft.id ? t('common:states.saving') : t('ticketWorkbench.aiDraft.discard')}
            </button>
            {draft.kind === 'reply' && (
              <button
                type="button"
                onClick={() => void ai.sendAiDraft(draft)}
                disabled={sendingDraftId === draft.id || discardingDraftId === draft.id || sendingAsAi || !currentText.trim()}
                className={reviewState
                  ? 'rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50'
                  : 'rounded-md bg-primary px-2 py-1 text-xs font-medium text-white disabled:opacity-50'}
                data-testid={`ticket-ai-draft-${draft.kind}-send`}
              >
                {sendingDraftId === draft.id ? t('ticketWorkbench.aiDraft.sending') : t('ticketWorkbench.aiDraft.sendAsMe')}
              </button>
            )}
            {reviewState && (
              <button
                type="button"
                onClick={() => void ai.sendAiDraftAsAi(draft, currentText)}
                disabled={!reviewState.canSendAsAi || sendingAsAi || sendingDraftId === draft.id || discardingDraftId === draft.id || !currentText.trim()}
                className="rounded-md bg-primary px-2 py-1 text-xs font-medium text-white disabled:opacity-50"
                data-testid="ticket-ai-draft-reply-send-as-ai"
              >
                {sendingAsAi ? t('ticketWorkbench.aiDraft.sendingAsAi') : t('ticketWorkbench.aiDraft.sendAsAi')}
              </button>
            )}
          </div>
        </div>
        );
      })}
      {checklistConfirm && checklistCounts && (
        <div className="rounded-md border border-warning/40 bg-warning/10 p-2" data-testid="ticket-checklist-resolve-confirm">
          <p className="text-xs font-medium">{t('checklists:resolveConfirm.title')}</p>
          <p className="mt-0.5 text-xs text-foreground/80">
            {checklistCounts.known
              ? t('checklists:resolveConfirm.body', {
                  count: checklistCounts.total - checklistCounts.done,
                  total: checklistCounts.total,
                })
              : /* The counts are unknown because the checklist failed to load —
                   say that rather than claiming "0 of 0 steps are unticked". */
                t('checklists:errors.loadFailed')}
          </p>
          <div className="mt-1.5 flex justify-end gap-2">
            <button
              type="button"
              onClick={onChecklistConfirmCancel}
              className="rounded-md border bg-background px-2 py-1 text-xs hover:bg-muted"
              data-testid="ticket-checklist-resolve-confirm-cancel"
            >
              {t('checklists:resolveConfirm.cancel')}
            </button>
            <button
              type="button"
              onClick={onChecklistConfirmAccept}
              className="rounded-md bg-warning px-2 py-1 text-xs font-medium text-warning-foreground"
              data-testid="ticket-checklist-resolve-confirm-accept"
            >
              {t('checklists:resolveConfirm.confirm')}
            </button>
          </div>
        </div>
      )}
      {logTimeOpen && canLogTime && (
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
      {resolve.open && <ResolveForm {...resolve} />}
      {pending.open && <PendingForm {...pending} />}
    </>
  );

  return (
    // Rules and the internal wash span the column; only what is written keeps
    // the thread's measure (the feed's right edge). On a phone the zone stays
    // pinned while the header scrolls away with the thread.
    <div ref={zoneRef} className="shrink-0 bg-background max-sm:sticky max-sm:bottom-0 max-sm:z-10" data-testid="ticket-composer-zone">
      <div className="max-h-[45vh] overflow-y-auto border-t pb-1 pt-3 [&:has(>div:empty)]:hidden">
        <div className="max-w-[78ch] space-y-2 px-4" data-testid="ticket-composer-panels">{panels}</div>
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
            toolbarExtra={toolbarExtra}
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
