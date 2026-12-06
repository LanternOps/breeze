import { useState } from 'react';

import ChatView from '../components/shell/ChatView';
import { ToolApprovalPopup } from '../components/shell/ToolApprovalPopup';
import { useT } from '../i18n/uiContext';
import { useChatStore } from '../stores/chatStore';
import { useChatDraft } from './draft';
import { SessionHistory } from './SessionHistory';

/**
 * The Assistant tab: a slim bar (past conversations, flag, new) over the
 * chat, or the list of past conversations. The same component rides in the
 * side panel beside Files on wide windows; the draft is the shell's.
 */
export function AssistantTab() {
  const t = useT();
  const { draft, setDraft } = useChatDraft();
  const { sessionId, error, pendingApproval, isFlagged, clearMessages, approveExecution, flagSession } =
    useChatStore();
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

      {pendingApproval && (
        <ToolApprovalPopup
          approval={pendingApproval}
          onApprove={() => approveExecution(pendingApproval.executionId, true)}
          onDeny={() => approveExecution(pendingApproval.executionId, false)}
        />
      )}

      <ChatView draft={draft} setDraft={setDraft} />
    </div>
  );
}
