import { useCallback, useContext, useEffect, useId, useRef } from 'react';

import { useT } from '../i18n/uiContext';
import { RequestError } from '../requests/RequestError';
import { REQUEST_TEXT_MAX, useRequestsStore } from '../requests/requestsStore';
import { usePartnerName } from '../shell/identity';
import { ShellNavContext } from '../shell/nav';
import { useChatStore } from '../stores/chatStore';
import {
  dismissProposal,
  editProposal,
  proposalEditable,
  proposalFocused,
  proposalReady,
  proposalToSendForm,
  sendProposal,
  setProposalText,
} from './proposalActions';
import { PROPOSAL_SUBJECT_MAX } from './requestProposal';

/**
 * A request the assistant proposes (#13240 W07, spec §5). The model's
 * subject and summary sit in their own quoted block, as plain text; what goes
 * with the request, who can read the conversation and the buttons sit
 * outside it. Nothing is filed until Send. Reused by Talk to a person
 * (Task 31) with a proposal drafted from the chat, which opens in Edit and
 * takes focus (`focusRequest`).
 */
export function RequestProposalCard({ proposalId, onDismissed }: { proposalId: string; onDismissed?: () => void }) {
  const t = useT();
  const id = useId();
  const partner = usePartnerName();
  const nav = useContext(ShellNavContext);
  const card = useChatStore((s) => s.proposals[proposalId]);

  // Where the person is when a send finishes: the thread opens only while
  // this card is on screen in the Assistant tab.
  const navNow = useRef(nav);
  navNow.current = nav;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const openThread = useCallback((requestId: string) => {
    useRequestsStore.getState().show({ kind: 'thread', id: requestId });
    navNow.current?.go('requests');
  }, []);
  const afterSend = useCallback(
    (requestId: string) => {
      if (mounted.current && navNow.current?.tab === 'assistant') openThread(requestId);
    },
    [openThread],
  );

  // Edit moves focus to the subject field (not when a card mounts already open).
  const subjectField = useRef<HTMLInputElement>(null);
  const editing = card?.editing ?? false;
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (editing && !wasEditing.current) subjectField.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  // Talk to a person asks for focus once per press: the subject while
  // editing, else the card. The request is cleared, so a remount takes none.
  const group = useRef<HTMLDivElement>(null);
  const focusRequest = card?.focusRequest ?? 0;
  useEffect(() => {
    if (focusRequest === 0) return;
    const target = subjectField.current ?? group.current;
    target?.scrollIntoView?.({ block: 'nearest' });
    target?.focus({ preventScroll: true });
    proposalFocused(proposalId);
  }, [focusRequest, proposalId]);

  if (!card || card.status === 'dismissed') return null;

  // Named by the subject the person would send, so several cards on screen
  // give their buttons distinct names.
  const named = { subject: card.subject.trim() || card.proposal.subject };
  const sent = card.status === 'sent';
  const { sending, error, locked, detached } = card;
  const editable = proposalEditable(card);
  const ready = proposalReady(card) && !sending;
  const subjectOver = card.subject.length > PROPOSAL_SUBJECT_MAX;
  const summaryOver = card.summary.length > REQUEST_TEXT_MAX;
  const dismiss = () => {
    dismissProposal(proposalId);
    onDismissed?.();
  };

  return (
    <div
      ref={group}
      tabIndex={-1}
      role="group"
      aria-label={t('requests.proposal.label', named)}
      className={sent ? 'ws-proposal ws-proposal-sent' : 'ws-proposal'}
      data-testid="request-proposal"
      aria-busy={sending || undefined}
    >
      {/* Present from the start, so the sent line is announced when it arrives. */}
      <p role="status" className={sent ? 'ws-proposal-sent-line' : 'ws-sr-only'}>
        {sent ? t('requests.proposal.sent') : ''}
      </p>

      {sent ? (
        <button
          type="button"
          className="ws-link"
          aria-label={t('requests.proposal.openNamed', named)}
          onClick={() => card.requestId && openThread(card.requestId)}
        >
          {t('requests.proposal.open')}
        </button>
      ) : (
        <>
          <blockquote className="ws-proposal-quote" aria-label={t('requests.proposal.quote')}>
            {card.editing ? (
              <>
                <label className="ws-request-label" htmlFor={`${id}-subject`}>
                  {t('requests.proposal.subject')}
                </label>
                <input
                  ref={subjectField}
                  id={`${id}-subject`}
                  className="ws-request-input"
                  type="text"
                  value={card.subject}
                  maxLength={PROPOSAL_SUBJECT_MAX}
                  dir="auto"
                  autoComplete="off"
                  required
                  readOnly={!editable && !sending}
                  disabled={sending}
                  aria-invalid={subjectOver || undefined}
                  aria-describedby={subjectOver ? `${id}-subject-over` : undefined}
                  onChange={(e) => setProposalText(proposalId, { subject: e.target.value })}
                />
                {subjectOver && (
                  <p id={`${id}-subject-over`} className="ws-proposal-over" aria-live="polite">
                    {t('requests.proposal.tooLong', { count: card.subject.length, max: PROPOSAL_SUBJECT_MAX })}
                  </p>
                )}
                <label className="ws-request-label" htmlFor={`${id}-summary`}>
                  {t('requests.proposal.summary')}
                </label>
                <textarea
                  id={`${id}-summary`}
                  className="ws-request-input ws-request-text"
                  value={card.summary}
                  maxLength={REQUEST_TEXT_MAX}
                  rows={5}
                  dir="auto"
                  required
                  readOnly={!editable && !sending}
                  disabled={sending}
                  aria-invalid={summaryOver || undefined}
                  aria-describedby={summaryOver ? `${id}-summary-over` : undefined}
                  onChange={(e) => setProposalText(proposalId, { summary: e.target.value })}
                />
                {summaryOver && (
                  <p id={`${id}-summary-over`} className="ws-proposal-over" aria-live="polite">
                    {t('requests.proposal.tooLong', { count: card.summary.length, max: REQUEST_TEXT_MAX })}
                  </p>
                )}
              </>
            ) : (
              <>
                <h3 className="ws-proposal-subject" dir="auto">
                  {card.subject}
                </h3>
                <p className="ws-proposal-summary" dir="auto">
                  {card.summary}
                </p>
              </>
            )}
          </blockquote>

          <p className="ws-proposal-note">{t('requests.proposal.included')}</p>
          <p className="ws-proposal-note">
            {partner ? t('requests.proposal.reads', { partnerName: partner }) : t('requests.proposal.readsGeneric')}
          </p>

          {detached ? (
            <p className="ws-request-error" role="alert">
              {t('requests.proposal.detached')}
            </p>
          ) : (
            <RequestError kind={error} />
          )}

          <div className="ws-request-actions">
            {detached ? (
              <button
                type="button"
                className="ws-button-primary"
                aria-label={t('requests.proposal.useFormNamed', named)}
                onClick={() => {
                  proposalToSendForm(proposalId);
                  navNow.current?.go('requests');
                }}
              >
                {t('requests.proposal.useForm')}
              </button>
            ) : (
              <button
                type="button"
                className="ws-button-primary"
                disabled={!ready}
                aria-busy={sending || undefined}
                aria-label={
                  sending ? undefined : t(error ? 'requests.proposal.retryNamed' : 'requests.proposal.sendNamed', named)
                }
                onClick={() => void sendProposal(proposalId, afterSend)}
              >
                {sending ? t('requests.form.sending') : error ? t('requests.error.retry') : t('requests.proposal.send')}
              </button>
            )}
            {!card.editing && !locked && !detached && (
              <button
                type="button"
                className="ws-button-ghost"
                disabled={sending}
                aria-label={t('requests.proposal.editNamed', named)}
                onClick={() => editProposal(proposalId)}
              >
                {t('requests.proposal.edit')}
              </button>
            )}
            <button
              type="button"
              className="ws-button-ghost"
              disabled={sending}
              aria-label={t('requests.proposal.notNowNamed', named)}
              onClick={dismiss}
            >
              {t('requests.proposal.notNow')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
