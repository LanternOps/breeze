import { useEffect, useRef } from 'react';

import { useSupportContact } from '../computer/ContactCard';
import { useT } from '../i18n/uiContext';
import { usePartnerName } from '../shell/identity';
import { Reconnecting } from '../shell/Reconnecting';
import { usePrincipal } from '../shell/usePrincipal';
import { noteThumbnailOwner } from './attachments';
import { focusLost } from './focusLost';
import { RequestList } from './RequestList';
import { RequestThread } from './RequestThread';
import { listenForUnreadUpdates, useRequestsStore } from './requestsStore';
import { SendRequestForm } from './SendRequestForm';

/**
 * Keep the request list current while requests are on: at start, when they
 * are turned on, when the per-person credential becomes ready, and when Rust
 * reports a new unread count while the window is showing (W08). Called by
 * the shell, so Home and the tab badge have the list before the tab opens.
 */
export function useRequestsSync(enabled: boolean): void {
  const { status, displayName } = usePrincipal();
  // Screenshots fetched for one person or credential are not kept for the next.
  useEffect(() => noteThumbnailOwner(`${status}:${displayName ?? ''}`), [status, displayName]);
  useEffect(() => {
    if (enabled && status !== 'unavailable') void useRequestsStore.getState().load();
  }, [enabled, status]);
  useEffect(() => (enabled ? listenForUnreadUpdates() : undefined), [enabled]);
}

/**
 * The Requests tab (spec §3.5): the list beside the open request on a wide
 * window; on a narrow one, the list or the request with a way back. The send
 * form keeps working while the credential reconnects (its draft is kept and
 * Send says why it waits); the list and threads say they are reconnecting.
 */
export function RequestsTab() {
  const t = useT();
  const view = useRequestsStore((s) => s.view);
  const listError = useRequestsStore((s) => s.listError);
  const principal = usePrincipal();
  const partner = usePartnerName();
  const contact = useSupportContact();
  const reconnecting = principal.status === 'unavailable' || listError === 'reconnecting';
  const detail = useRef<HTMLDivElement>(null);
  const listPane = useRef<HTMLDivElement>(null);

  // Opening the form moves focus into its text box (a thread focuses its
  // title when it arrives, RequestThread), so keyboard and screen-reader
  // users land where the content changed. A button elsewhere that opened the
  // form asks once (`formFocus`); a tab opened on a remembered form does not.
  // Back on the list, the button that led there is gone: New request takes it.
  const viewKey = view.kind === 'thread' ? `thread:${view.id}` : view.kind;
  const formFocus = useRequestsStore((s) => s.formFocus);
  const first = useRef(true);
  useEffect(() => {
    const isFirst = first.current;
    first.current = false;
    if (view.kind === 'list' && !isFirst && focusLost()) {
      listPane.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    }
    if (view.kind !== 'form' || (isFirst && !formFocus)) return;
    const target = detail.current?.querySelector<HTMLElement>('textarea');
    target?.focus({ preventScroll: true });
    if (formFocus) useRequestsStore.getState().formFocused();
  }, [viewKey, view.kind, formFocus]);

  // Opening the tab refreshes the list (deduplicated with the shell's load).
  useEffect(() => {
    if (principal.status !== 'unavailable') void useRequestsStore.getState().load();
  }, [principal.status]);

  const reconnectingView = <Reconnecting partnerName={partner} phone={contact?.support.phone ?? null} />;

  return (
    <div className="ws-requests" data-testid="requests-tab" data-view={view.kind}>
      <div className="ws-requests-list-pane" ref={listPane}>{reconnecting ? reconnectingView : <RequestList />}</div>
      <div className="ws-requests-detail" ref={detail}>
        {view.kind !== 'list' && (
          <button
            type="button"
            className="ws-link ws-requests-back"
            onClick={() => useRequestsStore.getState().show({ kind: 'list' })}
          >
            {t('requests.thread.back')}
          </button>
        )}
        {view.kind === 'form' && <SendRequestForm />}
        {view.kind === 'thread' && (reconnecting ? reconnectingView : <RequestThread key={view.id} id={view.id} />)}
        {view.kind === 'list' && <p className="ws-requests-pick">{t('requests.list.pick')}</p>}
      </div>
    </div>
  );
}
