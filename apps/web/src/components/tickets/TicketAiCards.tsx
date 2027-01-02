import { useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { ArrowDown, Sparkles } from 'lucide-react';
import MaturityBadge from '@/components/shared/MaturityBadge';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import type { TicketConfig } from '../../lib/ticketConfigApi';
import { TicketProposalCard } from '../aiAgents/TicketProposalCard';
import ReadFailedLine from '../shared/ReadFailedLine';
import { useKeptFocus } from '../backup/useKeptFocus';
import OutcomeNotice from '../shared/OutcomeNotice';
import { borrow } from '../shared/states/StateRegion';
import type { TicketAiAssist } from './useTicketAiAssist';
import { draftDisplayText, translatedPriorityLabel, type TicketAiDraft } from './ticketWorkbenchTypes';

interface Props {
  config: TicketConfig | null;
  categories: Array<{ id: string; name: string }>;
  ai: TicketAiAssist;
}

const PANEL = 'rounded-md border bg-muted/30 p-2';
const SWITCHED_OFF = 'disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

/** What was decided about a reply that the person reviews. The API's approvalStatus
 *  survives a reload, the in-page outcome does not (#13580). */
function replyDecision(draft: TicketAiDraft, ai: TicketAiAssist): 'approved' | 'sent' | null {
  const state = draft.kind === 'reply' && draft.replyState?.mode === 'review' ? draft.replyState : null;
  if (state?.approvalStatus === 'sent') return 'sent';
  return ai.aiSendOutcome[draft.id]?.kind === 'pending' || state?.approvalStatus === 'approved_pending_send' ? 'approved' : null;
}

/** A card of which less than this is in view does not show yet what it is. */
const CARD_HEAD_PX = 24;

const scrollsItself = (thread: HTMLElement) => getComputedStyle(thread).overflowY !== 'visible';

/** How far up the lower edge of what shows the thread is hidden by the composer, which comes
 *  after it and sticks to the bottom of the workbench wherever that scrolls. */
function coveredByComposer(thread: HTMLElement): number {
  const composer = thread.nextElementSibling?.getBoundingClientRect();
  if (!composer) return 0;
  return scrollsItself(thread) ? Math.max(0, thread.getBoundingClientRect().bottom - composer.top) : composer.height;
}

/**
 * Says that a draft waits further down, over the composer, until its card is in view.
 * It takes no height, so nothing moves when it comes or goes. Draw it last in the thread:
 * there it always sticks to the lower edge of what is visible, which is what it measures by.
 */
function DraftWaiting({ card }: { card: RefObject<HTMLElement | null> }) {
  const { t } = useTranslation('tickets');
  const edge = useRef<HTMLDivElement>(null);
  const [below, setBelow] = useState(false);
  useEffect(() => {
    const line = edge.current;
    const thread = line?.parentElement;
    if (!thread) return;
    const measure = () => {
      if (!card.current) return;
      line.style.bottom = `${coveredByComposer(thread)}px`;
      const rect = card.current.getBoundingClientRect();
      const bottom = line.getBoundingClientRect().bottom;
      setBelow(rect.bottom > bottom && rect.top > bottom - CARD_HEAD_PX);
    };
    measure();
    // The thread scrolls, the whole workbench, or both: heard for each.
    document.addEventListener('scroll', measure, { capture: true, passive: true });
    // The window, the composer and every part of the thread can change their height.
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    for (const node of [...thread.children, thread.nextElementSibling]) if (node) sizes?.observe(node);
    for (let box: HTMLElement | null = thread; box; box = box.parentElement) sizes?.observe(box);
    return () => {
      document.removeEventListener('scroll', measure, { capture: true });
      sizes?.disconnect();
    };
  });

  const go = () => {
    const target = card.current;
    const thread = edge.current?.parentElement;
    if (!target || !thread) return;
    target.focus({ preventScroll: true });
    scrollWithinNearest(target, { block: 'start' });
    // A thread that scrolls by itself can lie partly under the composer: then it comes out too.
    if (scrollsItself(thread) && coveredByComposer(thread) > 0) scrollWithinNearest(thread);
  };

  return (
    <div ref={edge} className="sticky z-10 h-0 max-w-[78ch]">
      {below && (
        <button
          type="button"
          onClick={go}
          className="absolute bottom-2 right-4 inline-flex min-h-8 items-center gap-1.5 rounded-full border bg-card px-3 text-xs font-medium text-primary-ink shadow-md hover:underline max-sm:min-h-9"
          data-testid="ticket-ai-draft-waiting"
        >
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          {t('ticketWorkbench.aiDraft.waiting')}
          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

const CARD = '[data-ai-card]';

/**
 * A press on a card can take the card or its button away, at once or when the drafts
 * are read again. Then the focus goes to the card that stands in that place, else to
 * the one before it, and with no card left to the ticket's heading.
 */
function useFocusAfterCard(cards: RefObject<HTMLElement | null>, posting: boolean) {
  const { hold, land } = useKeptFocus();
  const pressed = useRef<{ button: HTMLButtonElement; card: HTMLElement; index: number } | null>(null);
  const all = () => [...(cards.current?.querySelectorAll<HTMLElement>(CARD) ?? [])];
  useEffect(() => {
    const was = pressed.current;
    // The button of the proposal is switched off while its note is posted.
    if (!was || (was.button.isConnected && (posting || !was.button.disabled))) return;
    pressed.current = null;
    land(() => {
      if (was.card.isConnected) return was.card;
      const left = all();
      const next = left[Math.min(was.index, left.length - 1)];
      if (next) return next;
      const heading = (cards.current?.closest('main') ?? document).querySelector<HTMLElement>('h1:not([data-stand-in-heading])');
      if (heading) borrow(heading, { tabindex: '-1' });
      return heading;
    });
  });
  return (event: ReactMouseEvent) => {
    const button = (event.target as Element).closest('button');
    const card = button?.closest<HTMLElement>(CARD);
    if (!button || !card) return;
    pressed.current = { button, card, index: all().indexOf(card) };
    hold(button);
  };
}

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
  const waitingDraft = checking ? undefined : aiDrafts.find((draft) => replyDecision(draft, ai) === null);
  const waitingCard = useRef<HTMLDivElement>(null);
  const headId = useId();
  const cards = useRef<HTMLDivElement>(null);
  const keepFocus = useFocusAfterCard(cards, ai.postingProposal);
  const decidingTriage = applyingTriage || rejectingTriage;
  const triageReasons = triageSuggestion?.reasons.filter((reason) => reason.trim().length > 0) ?? [];

  return (
    <>
    <ReadFailedLine
      label={t('ticketWorkbench.aiCards.title')}
      message={t('ticketWorkbench.aiCards.notRead')}
      onReadAgain={ai.readFailedAgain}
      className="max-w-[78ch] px-4 [&:not(:empty)]:pb-4"
      testId="ticket-ai-read-failed"
    />
    <div ref={cards} onClickCapture={keepFocus} className="max-w-[78ch] space-y-2 px-4 pb-4 [overflow-wrap:anywhere] empty:hidden" data-testid="ticket-ai-cards">
      {(triageSuggestion || checking) && (
        <div className={PANEL} data-ai-card="" role="group" aria-labelledby={`${headId}-triage`} tabIndex={-1} data-testid="ticket-triage-suggestion">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                <span id={`${headId}-triage`}>{t('ticketWorkbench.triage.title')}</span>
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
                        <span key={reason} className="max-w-full [overflow-wrap:anywhere] rounded border bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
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
                  onClick={() => { if (!decidingTriage) void ai.rejectTriageSuggestion(); }}
                  aria-disabled={decidingTriage}
                  className="inline-flex items-center justify-center rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  data-testid="ticket-triage-reject"
                >
                  {rejectingTriage ? t('common:states.saving') : t('ticketWorkbench.triage.notRight')}
                </button>
                <button
                  type="button"
                  onClick={() => { if (!decidingTriage) void ai.applyTriageSuggestion(); }}
                  aria-disabled={decidingTriage}
                  className="inline-flex items-center justify-center rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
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
        <div data-ai-card="" role="group" aria-label={t('settings:aiAgentsPage.runs.triage.title')} tabIndex={-1}>
          <TicketProposalCard proposal={ai.aiProposal.proposal} t={t} onPostNote={ai.postAiProposalNote} posting={ai.postingProposal} />
        </div>
      )}
      {!checking && aiDrafts.map((draft) => {
        const reviewState = draft.kind === 'reply' && draft.replyState?.mode === 'review' ? draft.replyState : null;
        const sendOutcome = ai.aiSendOutcome[draft.id];
        const heldCode = reviewState ? (sendOutcome?.kind === 'hold' ? sendOutcome.code : reviewState.lastHold) : null;
        const currentText = draftContent[draft.id] ?? draftDisplayText(draft);
        const sendingAsAi = ai.sendingAsAiId === draft.id;
        // #13580: canSendAsAi is also false once the reply is approved or sent.
        const decision = replyDecision(draft, ai);
        // Not `disabled` while a request runs: a browser takes the focus from a button that is.
        const lookingState = ai.draftSendChecks?.[draft.id];
        const notKnownId = lookingState ? `${headId}-${draft.id}-not-known` : undefined;
        const sendingOrDiscarding = sendingDraftId === draft.id || discardingDraftId === draft.id || !!lookingState;
        const busy = sendingOrDiscarding || sendingAsAi;
        const aiReplySent = decision === 'sent';
        const aiReplyApproved = decision === 'approved';
        return (
        // At most one `reply` + one `resolution_note` draft can be active at
        // once (ticket_drafts_active_uq) — testids are keyed per kind (not per
        // draft id) so both cards are independently addressable.
        <div
          key={draft.id}
          ref={draft === waitingDraft ? waitingCard : undefined}
          className={`${PANEL} print:hidden`}
          data-ai-card=""
          role="group"
          aria-labelledby={`${headId}-${draft.kind}`}
          tabIndex={-1}
          data-testid={`ticket-ai-draft-${draft.kind}`}
        >
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span id={`${headId}-${draft.kind}`}>{draft.kind === 'reply' ? t('ticketWorkbench.aiDraft.kindReply') : t('ticketWorkbench.aiDraft.kindResolutionNote')}</span>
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
            // What is typed now would go with the card once the reply is found.
            readOnly={sendingOrDiscarding || sendingAsAi}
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
          {lookingState && (
            <OutcomeNotice
              id={notKnownId!}
              state={lookingState}
              message={t('ticketComposer.sendNotKnown')}
              onRetry={() => ai.checkDraftSendAgain(draft.id)}
              returnFocus={() => cards.current?.querySelector<HTMLElement>('[data-testid="ticket-ai-draft-reply-send"]')?.focus()}
              testId="ticket-ai-draft-not-known"
              retryTestId="ticket-ai-draft-check-again"
            />
          )}
          <div className="mt-1.5 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => { if (!sendingOrDiscarding) void ai.discardAiDraft(draft); }}
              aria-disabled={sendingOrDiscarding}
              aria-describedby={notKnownId}
              className={`rounded-md border px-2 py-1 text-xs hover:bg-muted ${SWITCHED_OFF}`}
              data-testid={`ticket-ai-draft-${draft.kind}-discard`}
            >
              {discardingDraftId === draft.id ? t('common:states.saving') : t('ticketWorkbench.aiDraft.discard')}
            </button>
            {draft.kind === 'reply' && (
              <button
                type="button"
                onClick={() => { if (!busy) void ai.sendAiDraft(draft); }}
                disabled={!currentText.trim()}
                aria-disabled={busy}
                aria-describedby={notKnownId}
                className={`rounded-md px-2 py-1 text-xs ${SWITCHED_OFF} ${reviewState ? 'border hover:bg-muted' : 'bg-primary font-medium text-primary-foreground'}`}
                data-testid={`ticket-ai-draft-${draft.kind}-send`}
              >
                {sendingDraftId === draft.id && !lookingState ? t('ticketWorkbench.aiDraft.sending') : t('ticketWorkbench.aiDraft.sendAsMe')}
              </button>
            )}
            {reviewState && (
              <button
                type="button"
                onClick={() => { if (!busy) void ai.sendAiDraftAsAi(draft, currentText); }}
                disabled={!reviewState.canSendAsAi || !currentText.trim()}
                aria-disabled={busy}
                aria-describedby={notKnownId}
                className={`rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground ${SWITCHED_OFF}`}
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
    {waitingDraft && <DraftWaiting card={waitingCard} />}
    </>
  );
}
