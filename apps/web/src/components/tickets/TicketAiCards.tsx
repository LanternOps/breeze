import { useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';
import MaturityBadge from '@/components/shared/MaturityBadge';
import type { TicketConfig } from '../../lib/ticketConfigApi';
import { TicketProposalCard } from '../aiAgents/TicketProposalCard';
import type { TicketAiAssist } from './useTicketAiAssist';
import { draftDisplayText, translatedPriorityLabel } from './ticketWorkbenchTypes';

interface Props {
  config: TicketConfig | null;
  categories: Array<{ id: string; name: string }>;
  ai: TicketAiAssist;
}

const PANEL = 'rounded-md border bg-muted/30 p-2';

/**
 * What the AI proposes for a ticket: the triage suggestion, the proposal of the
 * newest run and the drafts. They end the conversation and scroll with it, so the
 * customer's text is read first, and one that arrives later moves nothing above it.
 * Draw it only for a person who may write to a ticket that is not merged.
 */
export default function TicketAiCards({ config, categories, ai }: Props) {
  const { t } = useTranslation('tickets');
  const { triageSuggestion, triageLoading, applyingTriage, rejectingTriage, aiDrafts, draftContent, setDraftContent, sendingDraftId, discardingDraftId } = ai;
  // The triage is read again after every change of the ticket. Only the first time
  // does a line stand for it, and the cards under it wait for the answer: later the
  // last answer stays until the new one, so that no card moves under the person's hands.
  const [answered, setAnswered] = useState(false);
  const asked = useRef(false);
  useEffect(() => {
    if (triageLoading) asked.current = true;
    else if (asked.current) setAnswered(true);
  }, [triageLoading]);
  const checking = triageLoading && !answered;
  const suggestedCategoryName = triageSuggestion?.categoryId
    ? (categories.find((category) => category.id === triageSuggestion.categoryId)?.name ?? triageSuggestion.categoryName ?? t('ticketWorkbench.triage.suggestedCategory'))
    : null;
  const triageReasons = triageSuggestion?.reasons.filter((reason) => reason.trim().length > 0) ?? [];

  return (
    <div className="max-w-[78ch] space-y-2 px-4 pb-4 empty:hidden" data-testid="ticket-ai-cards">
      {(triageSuggestion || checking) && (
        <div className={PANEL} data-testid="ticket-triage-suggestion">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                {t('ticketWorkbench.triage.title')}
              </div>
              {checking ? (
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
            {triageSuggestion && !checking && (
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
      {!checking && ai.aiProposal && (
        <TicketProposalCard proposal={ai.aiProposal.proposal} t={t} onPostNote={ai.postAiProposalNote} posting={ai.postingProposal} />
      )}
      {!checking && aiDrafts.map((draft) => {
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
    </div>
  );
}
