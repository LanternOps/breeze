import { useEffect } from 'react';

import { useChatStore } from '../stores/chatStore';
import type { SessionSummary } from '../stores/chatStore';
import { useT, useUiContext } from '../i18n/uiContext';
import { formatRelativeTime } from '../i18n/relativeTime';

/** Past assistant conversations; picking one loads it and returns to the chat. */
export function SessionHistory({
  onClose,
  onSelectSession,
}: {
  onClose: () => void;
  onSelectSession: () => void;
}) {
  const { sessions, sessionsLoading, loadSession, loadSessions } = useChatStore();
  const t = useT();
  const { locale } = useUiContext();

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  const handleSelect = (session: SessionSummary) => {
    loadSession(session.id);
    onSelectSession();
  };

  return (
    <div className="helper-history">
      <div className="helper-history-header">
        <span className="helper-history-title">{t('history.title')}</span>
        <div className="helper-header-drag-spacer" />
        <button onClick={onClose} className="helper-btn helper-btn-sm">
          {t('shell.back')}
        </button>
      </div>
      <div className="helper-history-list">
        {sessionsLoading && (
          <div className="helper-history-loading">
            <span className="helper-spinner" />
            <span>{t('shell.loading')}</span>
          </div>
        )}
        {!sessionsLoading && sessions.length === 0 && (
          <div className="helper-history-empty">{t('history.empty')}</div>
        )}
        {sessions.map((s) => (
          <button key={s.id} className="helper-history-item" onClick={() => handleSelect(s)}>
            <span className="helper-history-item-title">{s.title || t('history.untitled')}</span>
            <span className="helper-history-item-meta">
              {formatRelativeTime(s.updatedAt, locale)}
              {s.turnCount > 0 &&
                ` · ${s.turnCount === 1 ? t('history.turnOne') : t('history.turns', { count: s.turnCount })}`}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
