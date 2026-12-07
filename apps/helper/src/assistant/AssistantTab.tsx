import { useState } from 'react';

import ChatView from '../components/shell/ChatView';
import { useT } from '../i18n/uiContext';
import { useCapabilities } from '../shell/capabilities';
import { useShellNav } from '../shell/nav';
import { useChatStore } from '../stores/chatStore';
import { useChatDraft } from './draft';
import { SessionHistory } from './SessionHistory';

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

function AssistantUnavailable() {
  const t = useT();
  const caps = useCapabilities();
  const { go } = useShellNav();
  return (
    <div className="ws-assistant ws-assistant-unavailable" data-testid="assistant-tab">
      <p role="status">{t('assistant.unavailable')}</p>
      {caps.requests === 'on' && (
        <button type="button" className="ws-button-primary" onClick={() => go('requests')}>
          {t('assistant.sendRequest')}
        </button>
      )}
    </div>
  );
}

function AssistantChat() {
  const t = useT();
  const { draft, setDraft } = useChatDraft();
  const { sessionId, error, isFlagged, clearMessages, flagSession } = useChatStore();
  const [showHistory, setShowHistory] = useState(false);

  if (showHistory) {
    return (
      <div className="ws-assistant" data-testid="assistant-tab">
        <SessionHistory onClose={() => setShowHistory(false)} onSelectSession={() => setShowHistory(false)} />
      </div>
    );
  }

  return (
    <div className="ws-assistant" data-testid="assistant-tab">
      <div className="ws-assistant-bar">
        <button type="button" className="helper-btn helper-btn-sm" onClick={() => setShowHistory(true)}>
          {t('assistant.pastConversations')}
        </button>
        <div className="ws-assistant-bar-spacer" />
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
        <div className="helper-error-banner">
          <span>{error}</span>
          <button onClick={() => useChatStore.setState({ error: null })} className="helper-btn-close">
            ×
          </button>
        </div>
      )}

      <ChatView draft={draft} setDraft={setDraft} />
    </div>
  );
}
