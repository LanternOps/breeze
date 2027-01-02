import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';

import { useT } from '../i18n/uiContext';
import { hasDraft, useRequestsStore, worthRetrying } from './requestsStore';
import { stateClass, stateLabelKey } from './stateLabel';
import { showingNow, tryLater } from './tryLater';
import { onWindowShown } from './windowShowing';
import './requests.css';

/**
 * While the list could not be read, read it when the network is back, and every
 * 30 to 40 seconds while the window shows; after a hidden window, when it is
 * shown. The first read that works ends it. (A conversation that can be
 * refreshed again reads the list too: `refreshed` in the store.)
 */
function useListRetry(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    let live = true;
    let waitsForWindow = false;
    let stopLater = () => {};
    const later = () => {
      stopLater();
      stopLater = tryLater(
        () => void read(),
        () => (waitsForWindow = true),
      );
    };
    const read = async () => {
      waitsForWindow = false;
      await useRequestsStore.getState().load();
      if (live) later();
    };
    const readIfShowing = () =>
      void showingNow().then((showing) => {
        if (live && showing) void read();
      });
    const shown = () => {
      if (waitsForWindow) readIfShowing();
    };
    later();
    window.addEventListener('online', readIfShowing);
    document.addEventListener('visibilitychange', shown);
    const stopShown = onWindowShown(shown);
    return () => {
      live = false;
      stopLater();
      window.removeEventListener('online', readIfShowing);
      document.removeEventListener('visibilitychange', shown);
      stopShown();
    };
  }, [active]);
}

/** The note above the lines. It can go by itself: `onFocusLeft` takes the keyboard focus it held. */
function Note({ children, onFocusLeft }: { children: ReactNode; onFocusLeft: () => void }) {
  const note = useRef<HTMLDivElement>(null);
  const left = useRef(onFocusLeft);
  useLayoutEffect(() => {
    const el = note.current;
    const leave = left.current;
    return () => {
      if (el?.contains(document.activeElement)) leave();
    };
  }, []);
  return (
    <div className="ws-request-list-note" ref={note}>
      {children}
    </div>
  );
}

/**
 * The person's requests from this computer (spec §3.5, left): subject, one of
 * Open · Waiting on you · Done, and a mark for a reply not yet seen. The
 * server sends only this person's requests in this install, newest first.
 * After a failed refresh the lines stay, and the list says they may be old.
 */
export function RequestList() {
  const t = useT();
  const requests = useRequestsStore((s) => s.requests);
  const view = useRequestsStore((s) => s.view);
  const listError = useRequestsStore((s) => s.listError);
  const listLoading = useRequestsStore((s) => s.listLoading);
  const { show, load } = useRequestsStore.getState();
  const drafted = useRequestsStore((s) => hasDraft(s.draft, s.draftImage));
  useListRetry(worthRetrying(listError));
  const newRequest = useRef<HTMLButtonElement>(null);
  const selected = view.kind === 'thread' ? view.id : null;

  return (
    <nav className="ws-request-list" aria-label={t('requests.list.label')}>
      <div className="ws-request-list-bar">
        <button
          ref={newRequest}
          type="button"
          className="ws-button-primary ws-button-sm"
          aria-pressed={view.kind === 'form'}
          onClick={() => show({ kind: 'form' })}
        >
          {t('requests.list.new')}
          {drafted && (
            <>
              {' '}
              <span className="ws-request-draft">{t('requests.list.draft')}</span>
            </>
          )}
        </button>
      </div>
      {listError && listError !== 'reconnecting' && (
        <Note onFocusLeft={() => newRequest.current?.focus()}>
          <p role="status">{t(requests === null ? 'requests.list.loadFailed' : 'requests.list.refreshFailed')}</p>
          {/* Not disabled while it loads (the store joins a second press to the
              first): that would drop the focus when the retry fails again. */}
          <button type="button" className="ws-link" onClick={() => void load()} aria-busy={listLoading || undefined}>
            {listLoading ? t('shell.loading') : t('requests.error.retry')}
          </button>
        </Note>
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
