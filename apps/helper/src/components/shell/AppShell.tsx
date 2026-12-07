import { useCallback, useEffect, useMemo, useState } from 'react';
import { listen } from '@tauri-apps/api/event';

import { ChatDraftContext } from '../../assistant/draft';
import { useT } from '../../i18n/uiContext';
import { chromeString } from '../../prompt/chrome';
import { usePromptIdentity } from '../../prompt/identity';
import { NotificationsTab, useNotificationList } from '../../prompt/NotificationsTab';
import { HomeBand } from '../../home/BrandBand';
import { CapabilitiesContext, useAssistCapabilities } from '../../shell/capabilities';
import { startCapabilitiesRefresh } from '../../shell/capabilitiesStore';
import { ShellIdentityContext } from '../../shell/identity';
import { ShellNavContext, type ShellView } from '../../shell/nav';
import { ShellHeader } from '../../shell/ShellHeader';
import { availableTabs, firstTabFor } from '../../shell/tabs';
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

const inTauri = () => '__TAURI_INTERNALS__' in window;

/**
 * The main window's frame (spec §3): one header with the tabs over the
 * active tab. The tabs come from the registry (`shell/tabs.ts`); this file
 * only owns navigation, the shared chat draft, the MSP identity and the
 * events that open a tab from outside (tray, remote-session pill).
 */
export default function AppShell() {
  const t = useT();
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

  // What Assist may offer: now, every five minutes and on reconnect.
  useEffect(() => startCapabilitiesRefresh(), []);
  const [draft, setDraft] = useState('');
  const welcome = useWelcome();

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

  // Tray "This computer", "Send a request" (the assistant until the
  // Requests tab exists) and "Notifications (N)" (the tray shows the window),
  // and a click on the first-run notice (`show-welcome`: Rust shows the
  // window on Welcome, notify.rs `register_notice_click`).
  // These events only exist inside Tauri.
  useEffect(() => {
    if (!inTauri()) return;
    const stops: (() => void)[] = [];
    let live = true;
    const keep = (p: Promise<() => void>) => p.then((stop) => (live ? stops.push(stop) : stop()));
    const on = (event: string, target: ShellView) => keep(listen(event, () => go(target)));
    void on('show-device-info', 'computer');
    void on('show-assistant', 'assistant');
    void on('show-notifications', 'notifications');
    void keep(listen('show-welcome', () => showWelcome()));
    return () => {
      live = false;
      stops.forEach((stop) => stop());
    };
  }, [go]);

  // "Report a problem" on the remote-session pill (#10190 W06, OD-6 (b)):
  // after the agent accepted it, Rust (lib.rs `open_request_support`) sets
  // `#request-support/<locale>/<sessionId>` and shows this window. Open the
  // assistant with a draft naming the session, in the session prompt's
  // locale (shared catalog), then clear the hash so a reload does not repeat
  // it. Read on mount too: the hash may be set before the shell is up.
  useEffect(() => {
    const take = () => {
      const req = parseRequestSupportHash(window.location.hash);
      if (!req) return;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      go('assistant');
      const prefill = `${chromeString('chrome.remoteReportDraft', req.locale, { sessionId: req.sessionId })} `;
      setDraft((cur) => (cur.trim() ? `${prefill}${cur}` : prefill));
    };
    take();
    window.addEventListener('hashchange', take);
    return () => window.removeEventListener('hashchange', take);
  }, [go]);

  // Notifications is listed only while there is something in it (or the
  // person is on it), so a build that advertises no prompt kind looks
  // unchanged (#10190 W02).
  const showNotifications =
    prompts.entries.length > 0 || prompts.messages.length > 0 || current === 'notifications';
  const options = [
    ...tabs.map((tab) => ({ key: tab.id, label: t(tab.labelKey) })),
    ...(showNotifications
      ? [{ key: 'notifications', label: chromeString('chrome.notifications', identity.locale) }]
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
          {welcome.open ? (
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
