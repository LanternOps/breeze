import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { useThisComputer } from '../computer/useThisComputer';
import { useOsAccount } from '../home/osAccount';
import { useT } from '../i18n/uiContext';
import { usePartnerName } from '../shell/identity';
import { RequestError } from './RequestError';
import { CONTACT_HINT_MAX, REQUEST_TEXT_MAX, canSend, useRequestsStore } from './requestsStore';
import { ScreenshotPicker } from './ScreenshotPicker';
import './requests.css';

/**
 * Send a request (spec §3.3): one text box, "Is this stopping you from
 * working?" as a Yes/No radio group, an optional contact line, and a strip
 * that says what goes with it. No subject or category: the server takes the
 * subject from the first line. The draft is the store's (sessionStorage), so
 * a failed send, a tab switch, a reload or Cancel keeps it; only Delete draft
 * removes it, after a question. While Send waits, a line says what for.
 */
export function SendRequestForm() {
  const t = useT();
  const id = useId();
  const partner = usePartnerName();
  const draft = useRequestsStore((s) => s.draft);
  const sending = useRequestsStore((s) => s.sending);
  const error = useRequestsStore((s) => s.sendError);
  const draftImage = useRequestsStore((s) => s.draftImage);
  const { setDraft, send, discardDraft, show, setDraftImage } = useRequestsStore.getState();
  const facts = useThisComputer();
  const account = useOsAccount();

  const sentWith = [facts.name, account.realName ?? (account.username || null), facts.system].filter(
    (part): part is string => !!part,
  );
  const ready = canSend(draft) && !sending;
  const missing = !draft.text.trim() ? 'requests.form.needText' : draft.blocking === null ? 'requests.form.needAnswer' : null;
  const hasDraft = !!draft.text || draft.blocking !== null || !!draft.contactHint || !!draftImage;

  const [asking, setAsking] = useState(false);
  const keepButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  // An emptied form takes the question back; typing again must not ask it.
  if (asking && !hasDraft) setAsking(false);
  useEffect(() => {
    if (asking) keepButton.current?.focus();
  }, [asking]);
  const keep = () => {
    setAsking(false);
    deleteButton.current?.focus();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setAsking(false);
    void send();
  };

  return (
    <form className="ws-request-form" onSubmit={submit} aria-label={t('requests.form.label')} data-testid="request-form">
      <label className="ws-request-label" htmlFor={`${id}-text`}>
        {t('requests.form.text')}
      </label>
      <textarea
        id={`${id}-text`}
        className="ws-request-input ws-request-text"
        value={draft.text}
        maxLength={REQUEST_TEXT_MAX}
        rows={5}
        dir="auto"
        required
        onChange={(e) => setDraft({ text: e.target.value })}
      />

      <div className="ws-request-row">
        <div className="ws-request-choice">
          <span className="ws-request-label" id={`${id}-blocking`}>
            {t('requests.form.blocking')}
          </span>
          <div className="ws-request-seg" role="radiogroup" aria-labelledby={`${id}-blocking`} aria-required="true">
            {([true, false] as const).map((value) => (
              <label key={String(value)} className="ws-request-seg-item">
                <input
                  type="radio"
                  name={`${id}-blocking`}
                  checked={draft.blocking === value}
                  onChange={() => setDraft({ blocking: value })}
                />
                <span>{value ? t('requests.form.yes') : t('requests.form.no')}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="ws-request-contact">
          <label className="ws-request-label" htmlFor={`${id}-contact`}>
            {t('requests.form.contact')}
          </label>
          <input
            id={`${id}-contact`}
            className="ws-request-input"
            type="text"
            value={draft.contactHint}
            maxLength={CONTACT_HINT_MAX}
            dir="auto"
            autoComplete="off"
            onChange={(e) => setDraft({ contactHint: e.target.value })}
          />
        </div>
      </div>

      <ScreenshotPicker
        attached={draftImage}
        onAttach={setDraftImage}
        onRemove={() => setDraftImage(null)}
        disabled={sending}
      />

      {sentWith.length > 0 && (
        <p className="ws-request-strip">
          <span className="ws-request-strip-label">{t('requests.form.sentWith')}</span>{' '}
          <span data-testid="request-sent-with">{sentWith.join(' · ')}</span>
        </p>
      )}

      <RequestError kind={error} />

      <p id={`${id}-missing`} className="ws-request-hint" role="status">
        {missing && t(missing)}
      </p>
      <div className="ws-request-actions">
        <button
          type="submit"
          className="ws-button-primary"
          disabled={!ready}
          aria-busy={sending || undefined}
          aria-describedby={missing ? `${id}-missing` : undefined}
        >
          {sending
            ? t('requests.form.sending')
            : partner
              ? t('requests.form.send', { partnerName: partner })
              : t('requests.form.sendGeneric')}
        </button>
        <button
          type="button"
          className="ws-button-ghost"
          onClick={() => {
            // An empty form can still carry "wants a person", which nothing shows: the next request starts without it.
            if (!hasDraft && !sending) discardDraft();
            show({ kind: 'list' });
          }}
        >
          {t('requests.form.cancel')}
        </button>
        {hasDraft && (
          <button
            ref={deleteButton}
            type="button"
            className="ws-button-ghost"
            aria-expanded={asking}
            disabled={sending}
            onClick={() => setAsking(true)}
          >
            {t('requests.form.deleteDraft')}
          </button>
        )}
      </div>
      {asking && (
        <div
          className="ws-request-delete"
          role="group"
          aria-labelledby={`${id}-delete`}
          onKeyDown={(e) => {
            if (e.key === 'Escape') keep();
          }}
        >
          <p id={`${id}-delete`}>{t('requests.form.deleteAsk')}</p>
          <button
            type="button"
            className="ws-button-ghost"
            onClick={() => {
              discardDraft();
              show({ kind: 'list' });
            }}
          >
            {t('requests.form.deleteDraft')}
          </button>
          <button ref={keepButton} type="button" className="ws-button-ghost" onClick={keep}>
            {t('requests.form.keepDraft')}
          </button>
        </div>
      )}
    </form>
  );
}
