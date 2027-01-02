import { useCallback, useEffect, useMemo, useState } from 'react';
import { listen } from '@tauri-apps/api/event';

import { ChatDraftContext } from '../../assistant/draft';
import { useT, useUiContext } from '../../i18n/uiContext';
import { chromeString } from '../../prompt/chrome';
import { usePromptIdentity } from '../../prompt/identity';
import { NotificationsTab, useNotificationList } from '../../prompt/NotificationsTab';
import { HomeBand } from '../../home/BrandBand';
import { useChatStore } from '../../stores/chatStore';
import { useRequestsSync } from '../../requests/RequestsTab';
import { unreadCount, useRequestsStore } from '../../requests/requestsStore';
import { CapabilitiesContext, useAssistCapabilities } from '../../shell/capabilities';
import { startCapabilitiesRefresh, useCapabilitiesStore, waitForCapabilities } from '../../shell/capabilitiesStore';
import { ShellIdentityContext } from '../../shell/identity';
import { ShellNavContext, type ShellView } from '../../shell/nav';
import { ShellHeader } from '../../shell/ShellHeader';
import { availableTabs, firstTabFor } from '../../shell/tabs';
import { NotConnected } from './NotConnected';
import { showWelcome, useWelcome, Welcome } from '../../welcome/Welcome';

/**
 * The session prompt's locale and the remote session id in
 * `#request-support/<locale>/<sessionId>` (#10190 W06), or null. Both must
 * be of the shapes Rust checked before setting the hash
 * (`request_support_script`); anything else is ignored.
 */
export function parseRequestSupportHash(hash: string): { locale: string; sessionId: string } | null {
  const m = /^#request-support\/([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)\/([A-Za-z0-9._:-]{1,200})$/.exec(hash);
  return m ? { locale: m[1]!, sessionId: m[2]! } : null;
}

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const inTauri = () => '__TAURI_INTERNALS__' in window;

/**
 * The main window's frame (spec §3): one header with the tabs over the
 * active tab. The tabs come from the registry (`shell/tabs.ts`); this file
 * only owns navigation, the shared chat draft, the MSP identity and the
 * events that open a tab from outside (tray, remote-session pill).
 */
export default function AppShell() {
  const t = useT();
  const { locale } = useUiContext();
  const caps = useAssistCapabilities();
  const tabs = availableTabs(caps);
  const [view, setView] = useState<ShellView>(() => firstTabFor(caps));
  // Until the person (or a tray item) picks a tab, the window follows the
  // first-tab setting as it arrives (#13240 W02).
  const [navigated, setNavigated] = useState(false);
  const go = useCallback((next: ShellView) => {
    setNavigated(true);
    setView(next);
  }, []);
  const firstTab = firstTabFor(caps);
  useEffect(() => {
    if (!navigated) setView(firstTab);
  }, [firstTab, navigated]);

  // The shell is up before Assist has access to the server (and stays when it
  // gets none); what needs the server starts once there is a connection.
  const connectionState = useChatStore((s) => s.connectionState);
  const connected = connectionState === 'connected';
  const connectionSettled = connected || connectionState === 'error';

  // What Assist may offer. The policy on this computer holds without a
  // connection; the server is asked once connected, then every five minutes.
  useEffect(() => void useCapabilitiesStore.getState().loadLocal(), []);
  useEffect(() => (connected ? startCapabilitiesRefresh() : undefined), [connected]);

  // Requests (#13240 W05): the list for Home and the tab badge, and the send
  // form for the tray and the session pill when requests are on.
  const requestsOn = caps.requests === 'on';
  useRequestsSync(requestsOn && connected);
  // A request opened (from the tray or a notice) before there was a connection.
  useEffect(() => {
    const { view: shown, thread, open } = useRequestsStore.getState();
    if (connected && shown.kind === 'thread' && !thread) void open(shown.id);
  }, [connected]);
  const unreadRequests = useRequestsStore((s) => unreadCount(s.requests));
  /** The send form when requests are on; today's assistant when they are off (§3.3). */
  const openSendRequest = useCallback(
    (prefill?: string) => {
      // Read now, not from the last render: the hash may wait for the answer.
      if (useCapabilitiesStore.getState().server?.requests !== 'on') {
        go('assistant');
        if (prefill) setDraft((cur) => (cur.includes(prefill) ? cur : cur.trim() ? `${prefill}${cur}` : prefill));
        return;
      }
      go('requests');
      const requests = useRequestsStore.getState();
      requests.show({ kind: 'form' });
      // Cancel keeps the draft, so this text may be in it already.
      if (prefill && !requests.draft.text.includes(prefill)) {
        const cur = requests.draft.text;
        requests.setDraft({ text: cur.trim() ? `${prefill}${cur}` : prefill });
      }
    },
    [go],
  );
  const [draft, setDraft] = useState('');
  const welcome = useWelcome();
  const [welcomeBypassed, setWelcomeBypassed] = useState(false);

  // The one notification list (#10190: prompts and, since W04, message
  // cards), kept by Rust; empty outside Tauri.
  const prompts = useNotificationList();
  const shellIdentity = usePromptIdentity();
  const identity = useMemo(
    () => ({
      identity: shellIdentity.identity,
      logoUrl: shellIdentity.logoUrl,
      locale: shellIdentity.locale,
      cleared: shellIdentity.cleared,
    }),
    [shellIdentity.identity, shellIdentity.logoUrl, shellIdentity.locale, shellIdentity.cleared],
  );

  // A tab that stops being available (Files when the extension goes away)
  // falls back to Home rather than rendering nothing.
  const current: ShellView =
    view === 'notifications' || tabs.some((tab) => tab.id === view) ? view : 'home';

  // Tray "This computer", "Send a request" (the form, or the assistant when
  // requests are off), "My requests" and "Notifications (N)" (the tray shows the window),
  // a tray or notice click targeting a thread (`open-request`),
  // and a click on the first-run notice (`show-welcome`: Rust shows the
  // window on Welcome, notify.rs `register_notice_click`).
  // These events only exist inside Tauri.
  useEffect(() => {
    if (!inTauri()) return;
    const stops: (() => void)[] = [];
    let live = true;
    const keep = (p: Promise<() => void>) => p.then((stop) => (live ? stops.push(stop) : stop()));
    const on = (event: string, target: ShellView) => keep(listen(event, () => { setWelcomeBypassed(true); go(target); }));
    void on('show-device-info', 'computer');
    void on('show-assistant', 'assistant');
    void keep(listen('show-send-request', () => { setWelcomeBypassed(true); openSendRequest(); }));
    void on('show-notifications', 'notifications');
    // Tray "My requests ({open})" and a click on a reply notice (W08).
    void on('show-requests', 'requests');
    void keep(
      listen<{ requestId?: unknown }>('open-request', ({ payload }) => {
        const id = payload?.requestId;
        if (typeof id !== 'string' || !REQUEST_ID.test(id)) return;
        setWelcomeBypassed(true);
        go('requests');
        void useRequestsStore.getState().open(id.toLowerCase());
      }),
    );
    void keep(listen('show-welcome', () => showWelcome()));
    return () => {
      live = false;
      stops.forEach((stop) => stop());
    };
  }, [go, openSendRequest]);

  // "Report a problem" on the remote-session pill (#10190 W06, OD-6 (b)):
  // after the agent accepted it, Rust (lib.rs `open_request_support`) sets
  // `#request-support/<locale>/<sessionId>` and shows this window. Open the
  // assistant with a draft naming the session, in the session prompt's
  // locale (shared catalog), then clear the hash so a reload does not repeat
  // it. Read once the connection is settled, too: the hash may be set before.
  // With requests on (#13240 W05) the same draft pre-fills the send form instead.
  useEffect(() => {
    if (!connectionSettled) return;
    let live = true;
    const take = () => {
      const req = parseRequestSupportHash(window.location.hash);
      if (!req) return;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      const prefill = `${chromeString('chrome.remoteReportDraft', req.locale, { sessionId: req.sessionId })} `;
      // On a cold start the capabilities may not have answered yet: wait for
      // the first answer (bounded), so requests-on opens the form. With no
      // connection none comes, and what is known has to do.
      void (connected ? waitForCapabilities() : Promise.resolve()).then(() => {
        if (live) openSendRequest(prefill);
      });
    };
    take();
    window.addEventListener('hashchange', take);
    return () => {
      live = false;
      window.removeEventListener('hashchange', take);
    };
  }, [openSendRequest, connected, connectionSettled]);

  // Notifications is listed only while there is something in it (or the
  // person is on it), so a build that advertises no prompt kind looks
  // unchanged (#10190 W02).
  const showNotifications =
    prompts.entries.length > 0 || prompts.messages.length > 0 || current === 'notifications';
  const options = [
    ...tabs.map((tab) => {
      const count = tab.badge?.({ unreadRequests }) ?? 0;
      return {
        key: tab.id,
        label: t(tab.labelKey),
        ...(count > 0
          ? { badge: { count, label: t(count === 1 ? 'requests.badgeOne' : 'requests.badgeOther', { count }) } }
          : {}),
      };
    }),
    ...(showNotifications
      ? [{ key: 'notifications', label: chromeString('chrome.notifications', identity.locale ?? locale) }]
      : []),
  ];
  const active = tabs.find((tab) => tab.id === current);
  const nav = useMemo(() => ({ tab: current, go }), [current, go]);
  const draftCtx = useMemo(() => ({ draft, setDraft }), [draft]);

  return (
    <CapabilitiesContext.Provider value={caps}>
    <ShellIdentityContext.Provider value={identity}>
      <ShellNavContext.Provider value={nav}>
        <ChatDraftContext.Provider value={draftCtx}>
          {welcome.open && !welcomeBypassed ? (
            <Welcome onDone={welcome.dismiss} />
          ) : (
          <div className="helper-shell bg-ws-canvas">
            <ShellHeader
              tabs={options}
              value={current}
              onSelect={(key) => go(key as ShellView)}
              band={current === 'home' ? <HomeBand /> : undefined}
            />
            <main className="helper-shell-main">
              {current === 'notifications' ? (
                <NotificationsTab
                  entries={prompts.entries}
                  messages={prompts.messages}
                  onAction={prompts.act}
                  error={prompts.error}
                  locale={identity.locale}
                />
              ) : !connected && (current === 'assistant' || current === 'requests') ? (
                <NotConnected area={current} />
              ) : (
                active && <active.Component />
              )}
            </main>
          </div>
          )}
        </ChatDraftContext.Provider>
      </ShellNavContext.Provider>
    </ShellIdentityContext.Provider>
    </CapabilitiesContext.Provider>
  );
}
