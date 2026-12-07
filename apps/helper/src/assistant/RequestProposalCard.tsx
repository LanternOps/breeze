import { useCallback, useContext, useId } from 'react';

import { useT } from '../i18n/uiContext';
import { RequestError } from '../requests/RequestError';
import { REQUEST_TEXT_MAX, useRequestsStore } from '../requests/requestsStore';
import { usePartnerName } from '../shell/identity';
import { ShellNavContext } from '../shell/nav';
import { useChatStore } from '../stores/chatStore';
import { dismissProposal, editProposal, proposalReady, sendProposal, setProposalText } from './proposalActions';
import { PROPOSAL_SUBJECT_MAX } from './requestProposal';

/**
 * A request the assistant proposes (#13240 W07, spec §5): the subject, the
 * summary, what goes with it, and Send / Edit / Not now. Nothing is filed
 * until Send. Text from the model is shown as plain text only. Reused by
 * Talk to a person (Task 31) with a proposal drafted from the chat.
 */
export function RequestProposalCard({ proposalId }: { proposalId: string }) {
  const t = useT();
  const id = useId();
  const partner = usePartnerName();
  const nav = useContext(ShellNavContext);
  const card = useChatStore((s) => s.proposals[proposalId]);

  const openThread = useCallback(
    (requestId: string) => {
      useRequestsStore.getState().show({ kind: 'thread', id: requestId });
      nav?.go('requests');
    },
    [nav],
  );

  if (!card || card.status === 'dismissed') return null;

  // Named by the subject the person would send, so several cards on screen
  // give their buttons distinct names.
  const named = { subject: card.subject.trim() || card.proposal.subject };
  const label = t('requests.proposal.label', named);

  if (card.status === 'sent') {
    return (
      <div role="group" aria-label={label} className="ws-proposal ws-proposal-sent" data-testid="request-proposal">
        <p className="ws-proposal-sent-line" role="status">
          {t('requests.proposal.sent')}
        </p>
        <button
          type="button"
          className="ws-link"
          aria-label={t('requests.proposal.openNamed', named)}
          onClick={() => card.requestId && openThread(card.requestId)}
        >
          {t('requests.proposal.open')}
        </button>
      </div>
    );
  }

  const { sending, editing, error } = card;
  const ready = proposalReady(card) && !sending;
  const subjectOver = card.subject.length > PROPOSAL_SUBJECT_MAX;
  const summaryOver = card.summary.length > REQUEST_TEXT_MAX;
  const send = () => void sendProposal(proposalId, openThread);

  return (
    <div role="group" aria-label={label} className="ws-proposal" data-testid="request-proposal" aria-busy={sending || undefined}>
      {editing ? (
        <>
          <label className="ws-request-label" htmlFor={`${id}-subject`}>
            {t('requests.proposal.subject')}
          </label>
          <input
            id={`${id}-subject`}
            className="ws-request-input"
            type="text"
            value={card.subject}
            maxLength={PROPOSAL_SUBJECT_MAX}
            dir="auto"
            autoComplete="off"
            required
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

      <p className="ws-proposal-note">{t('requests.proposal.included')}</p>
      <p className="ws-proposal-note">
        {partner ? t('requests.proposal.reads', { partnerName: partner }) : t('requests.proposal.readsGeneric')}
      </p>

      <RequestError kind={error} />

      <div className="ws-request-actions">
        <button
          type="button"
          className="ws-button-primary"
          disabled={!ready}
          aria-busy={sending || undefined}
          aria-label={sending ? undefined : t(error ? 'requests.proposal.retryNamed' : 'requests.proposal.sendNamed', named)}
          onClick={send}
        >
          {sending ? t('requests.form.sending') : error ? t('requests.error.retry') : t('requests.proposal.send')}
        </button>
        {!editing && (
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
          onClick={() => dismissProposal(proposalId)}
        >
          {t('requests.proposal.notNow')}
        </button>
      </div>
    </div>
  );
}
