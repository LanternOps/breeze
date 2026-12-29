import { useT } from '../i18n/uiContext';
import { useRequestsStore } from './requestsStore';
import { stateClass, stateLabelKey } from './stateLabel';

/**
 * The person's requests from this computer (spec §3.5, left): subject, one of
 * Open · Waiting on you · Done, and a mark for a reply not yet seen. The
 * server sends only this person's requests in this install, newest first.
 */
export function RequestList() {
  const t = useT();
  const requests = useRequestsStore((s) => s.requests);
  const view = useRequestsStore((s) => s.view);
  const listError = useRequestsStore((s) => s.listError);
  const listLoading = useRequestsStore((s) => s.listLoading);
  const { show, load } = useRequestsStore.getState();
  const selected = view.kind === 'thread' ? view.id : null;

  return (
    <nav className="ws-request-list" aria-label={t('requests.list.label')}>
      <div className="ws-request-list-bar">
        <button
          type="button"
          className="ws-button-primary ws-button-sm"
          aria-pressed={view.kind === 'form'}
          onClick={() => show({ kind: 'form' })}
        >
          {t('requests.list.new')}
        </button>
      </div>
      {requests === null && listError && listError !== 'reconnecting' && (
        <div className="ws-request-list-note">
          <p role="status">{t('requests.list.loadFailed')}</p>
          <button type="button" className="ws-link" onClick={() => void load()} disabled={listLoading}>
            {t('requests.error.retry')}
          </button>
        </div>
      )}
      {requests === null && !listError && <p className="ws-request-list-note">{t('shell.loading')}</p>}
      {requests?.length === 0 && <p className="ws-request-list-note">{t('requests.list.empty')}</p>}
      {requests && requests.length > 0 && (
        <ul className="ws-request-items">
          {requests.map((request) => (
            <li key={request.id}>
              <button
                type="button"
                className="ws-request-item"
                aria-current={selected === request.id ? 'true' : undefined}
                onClick={() => show({ kind: 'thread', id: request.id })}
              >
                <span className="ws-request-item-subject" dir="auto" title={request.subject}>
                  {request.subject}
                </span>
                <span className="ws-request-item-meta">
                  <span className={stateClass(request.state)}>{t(stateLabelKey(request.state))}</span>
                  {request.unread && (
                    <span className="ws-request-unread">
                      <span className="ws-request-unread-dot" aria-hidden="true" />
                      {t('requests.list.unread')}
                    </span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}
