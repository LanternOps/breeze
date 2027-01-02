import { useEffect, useRef, useState, type Ref } from 'react';

import ChatView from '../components/shell/ChatView';
import { useSupportContact } from '../computer/ContactCard';
import { useT, type TFunction } from '../i18n/uiContext';
import { useCapabilities } from '../shell/capabilities';
import { useCapabilitiesStore } from '../shell/capabilitiesStore';
import { useShellNav } from '../shell/nav';
import { usePartnerName } from '../shell/identity';
import { Reconnecting } from '../shell/Reconnecting';
import { usePrincipal } from '../shell/usePrincipal';
import { useRequestsStore } from '../requests/requestsStore';
import { isChatErrorKind } from '../stores/chatErrors';
import { useChatStore } from '../stores/chatStore';
import { useChatDraft } from './draft';
import { talkToPerson } from './proposalActions';
import { RequestProposalCard } from './RequestProposalCard';
import { SessionHistory } from './SessionHistory';

const RECONNECT_RETRY_MS = 30_000;

/**
 * The Assistant tab: a slim bar (past conversations, flag, new) over the
 * chat, or the list of past conversations. The same component rides in the
 * side panel beside Files on wide windows; the draft is the shell's.
 */
export function AssistantTab() {
  // A paused assistant keeps its tab and says so (#13240 W02, spec §3.1), as
  // does one the server has just refused as turned off (until the refreshed
  // capabilities remove the tab).
  const paused = useCapabilities().assistant === 'paused';
  const off = useChatStore((s) => s.assistantOff);
  if (paused || off) return <AssistantUnavailable />;
  return <AssistantChat />;
}

/**
 * Talk to a person (#13240 W07, Task 31): shown while requests are on for
 * this person (the proposal card's availability). It drafts a card from the
 * chat, or opens the send form wanting a person; it never asks the model, so
 * it works while the assistant is paused, streaming or refusing turns.
 */
function TalkToPersonButton({ className, ref }: { className: string; ref?: Ref<HTMLButtonElement> }) {
  const t = useT();
  const { go } = useShellNav();
  const requestsOn = useCapabilitiesStore((s) => s.server?.requests === 'on');
  if (!requestsOn) return null;
  return (
    <button
      ref={ref}
      type="button"
      className={className}
      onClick={() => {
        if (talkToPerson().kind === 'form') go('requests');
      }}
    >
      {t('assistant.talkToPerson')}
    </button>
  );
}

/** Opens an empty request form. */
function SendRequestButton({ className }: { className: string }) {
  const t = useT();
  const { go } = useShellNav();
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        useRequestsStore.getState().show({ kind: 'form', focus: true });
        go('requests');
      }}
    >
      {t('assistant.sendRequest')}
    </button>
  );
}

function AssistantUnavailable() {
  const t = useT();
  const caps = useCapabilities();
  const talk = useRef<HTMLButtonElement>(null);
  // Cards in this chat stay usable while the assistant cannot answer.
  const cards = useChatStore((s) => s.messages).filter((m) => m.role === 'request_proposal' && m.proposalId);
  return (
    <div className="ws-assistant ws-assistant-unavailable" data-testid="assistant-tab">
      <p role="status">{t('assistant.unavailable')}</p>
      {caps.requests === 'on' && (
        <>
          <div className="ws-request-actions">
            <SendRequestButton className="ws-button-primary" />
            <TalkToPersonButton ref={talk} className="ws-button-ghost" />
          </div>
          {cards.map((m) => (
            <RequestProposalCard key={m.id} proposalId={m.proposalId!} onDismissed={() => talk.current?.focus()} />
          ))}
        </>
      )}
    </div>
  );
}

/** The words for a kind of error; a sentence the server wrote is shown as it is. */
function errorWords(error: string, t: TFunction): string {
  // The server has no model to answer with: a code, not a sentence (#14420).
  if (error === 'ai_unavailable') return t('assistant.unavailable');
  return isChatErrorKind(error) ? t(`chat.error.${error}`) : error;
}

function AssistantChat() {
  const t = useT();
  const { draft, setDraft } = useChatDraft();
  const { sessionId, error, isFlagged, clearMessages, flagSession, reading, readAgain } = useChatStore();
  // A question that may have been sent has this button beside itself.
  const canReadAgain = useChatStore((s) => s.unread && !s.isStreaming && !s.messages.some((m) => m.uncertain));
  const requestsOn = useCapabilities().requests === 'on';
  // With no model on the server the chat stays, because the next message may well be answered.
  const noModel = error === 'ai_unavailable';
  const [showHistory, setShowHistory] = useState(false);
  const principal = usePrincipal();
  const principalBlocked = useChatStore((s) => s.principalBlocked);
  const partnerName = usePartnerName();
  // The partner's support phone (the last-known one when there is no connection).
  const contact = useSupportContact();

  // The store resumes the step that waited once the credential is ready.
  useEffect(() => {
    useChatStore.getState().principalChanged(principal.status);
  }, [principal.status]);

  // A credential the server refused is replaced by the agent; until a new
  // one arrives, try the waiting step again now and then.
  useEffect(() => {
    if (!principalBlocked || principal.status !== 'ready') return;
    const timer = setInterval(() => useChatStore.getState().retryPersonal(), RECONNECT_RETRY_MS);
    return () => clearInterval(timer);
  }, [principalBlocked, principal.status]);

  // Back from the past conversations, whose button had the focus: into the question box.
  const chat = useRef<HTMLDivElement>(null);
  const focusBox = () => chat.current?.querySelector<HTMLElement>('textarea')?.focus({ preventScroll: true });
  const historyWasOpen = useRef(false);
  useEffect(() => {
    if (historyWasOpen.current && !showHistory) focusBox();
    historyWasOpen.current = showHistory;
  }, [showHistory]);

  if (principal.status === 'unavailable' || principalBlocked) {
    return (
      <div className="ws-assistant" data-testid="assistant-tab">
        <Reconnecting partnerName={partnerName} phone={contact?.support.phone ?? null} />
      </div>
    );
  }

  if (showHistory) {
    return (
      <div className="ws-assistant" data-testid="assistant-tab">
        <SessionHistory onClose={() => setShowHistory(false)} onSelectSession={() => setShowHistory(false)} />
      </div>
    );
  }

  return (
    <div ref={chat} className="ws-assistant" data-testid="assistant-tab">
      <div className="ws-assistant-bar">
        <button type="button" className="helper-btn helper-btn-sm" onClick={() => setShowHistory(true)}>
          {t('assistant.pastConversations')}
        </button>
        <div className="ws-assistant-bar-spacer" />
        <TalkToPersonButton className="helper-btn helper-btn-sm" />
        {sessionId && (
          <button
            type="button"
            onClick={() => flagSession('User flagged from helper')}
            className={`helper-btn helper-btn-sm${isFlagged ? ' helper-btn-flagged' : ''}`}
            title={isFlagged ? t('shell.flaggedTitle') : t('shell.flagTitle')}
            disabled={isFlagged}
          >
            {isFlagged ? t('shell.flagged') : t('shell.flag')}
          </button>
        )}
        <button type="button" onClick={clearMessages} className="helper-btn helper-btn-sm" title={t('shell.newTitle')}>
          {t('shell.new')}
        </button>
      </div>

      {error && (
        <div className="helper-error-banner" role="alert">
          {/* The banner's own rule cuts a line off at the edge; a reason is read whole. */}
          <span style={{ whiteSpace: 'normal' }}>{errorWords(error, t)}</span>
          {canReadAgain && (
            <button
              type="button"
              className="helper-btn helper-btn-sm"
              aria-disabled={reading}
              onClick={() => {
                void readAgain();
                focusBox();
              }}
            >
              {t('chat.readAgain')}
            </button>
          )}
          {noModel && requestsOn && <SendRequestButton className="helper-btn helper-btn-sm" />}
          <button
            type="button"
            aria-label={t('message.close')}
            onClick={() => {
              // The button goes away: keep a keyboard user in the question box rather than on the page.
              focusBox();
              useChatStore.setState({ error: null });
            }}
            className="helper-btn-close"
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      )}

      <ChatView draft={draft} setDraft={setDraft} />
    </div>
  );
}
