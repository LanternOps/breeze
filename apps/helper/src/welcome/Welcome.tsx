import { useSyncExternalStore, type ReactNode } from 'react';

import { useBandStyle } from '../home/BrandBand';
import { greetingName, useOsAccount } from '../home/osAccount';
import { TileIcons } from '../home/ActionTile';
import { useT, useUiContext } from '../i18n/uiContext';
import { useCapabilities } from '../shell/capabilities';
import { usePartnerName } from '../shell/identity';
import { ShellTitlebar } from '../shell/ShellHeader';
import { TrayHint } from './TrayHint';

/*
 * Welcome (spec §3.2): shown the first time this OS account opens the window,
 * and again from "What is this app?". Assist never opens itself to show it.
 * The privacy line under the button is not shipped yet: its wording needs
 * sign-off (§3.2), so that slot stays empty.
 */

export const WELCOME_SEEN_KEY = 'breeze-assist-welcome-seen';

function seen(): boolean {
  try {
    return localStorage.getItem(WELCOME_SEEN_KEY) === '1';
  } catch (err) {
    console.warn('[assist] could not read whether Welcome was seen', err);
    return false;
  }
}

// Storage is the source of truth. The override covers "What is this app?"
// (shown on demand) and a dismiss whose write failed (closed for this run).
let override: 'shown' | 'dismissed' | null = null;
const listeners = new Set<() => void>();
const setOverride = (next: typeof override) => {
  override = next;
  listeners.forEach((l) => l());
};
const isOpen = () => (override === 'shown' ? true : override === 'dismissed' ? false : !seen());
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/** Show Welcome now ("What is this app?", a click on the first-run notice). */
export function showWelcome(): void {
  setOverride('shown');
}

/** Test seam: forget an on-demand show or a failed dismiss. */
export function resetWelcomeForTests(): void {
  override = null;
}

export function useWelcome(): { open: boolean; show: () => void; dismiss: () => void } {
  const current = useSyncExternalStore(subscribe, isOpen, isOpen);
  return {
    open: current,
    show: showWelcome,
    dismiss: () => {
      try {
        localStorage.setItem(WELCOME_SEEN_KEY, '1');
        setOverride(null);
      } catch (err) {
        console.warn('[assist] could not remember that Welcome was seen', err);
        setOverride('dismissed');
      }
    },
  };
}

function Row({ icon, title, hint }: { icon: ReactNode; title: string; hint: string }) {
  return (
    <li className="ws-welcome-row">
      <span className="ws-tile-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="ws-tile-text">
        <span className="ws-tile-title">{title}</span>
        <span className="ws-tile-hint">{hint}</span>
      </span>
    </li>
  );
}

export function Welcome({ onDone }: { onDone: () => void }) {
  const t = useT();
  const { branding } = useUiContext();
  const caps = useCapabilities();
  const partner = usePartnerName();
  const supportName = branding.displayName ?? partner;
  const firstName = greetingName(useOsAccount());
  const bandStyle = useBandStyle();

  const title = branding.welcomeTitle ?? (firstName ? t('welcome.title', { firstName }) : t('welcome.titleNoName'));
  const body =
    branding.welcomeMessage ?? (supportName ? t('welcome.body', { partnerName: supportName }) : t('welcome.bodyGeneric'));

  return (
    <div className="ws-welcome" data-testid="welcome">
      <header className="ws-shell-header ws-band" style={bandStyle}>
        <ShellTitlebar />
        <div className="ws-band-body">
          <h1 className="ws-band-greeting">{title}</h1>
          <p className="ws-band-sub">{body}</p>
        </div>
      </header>
      <main className="ws-welcome-body">
        <ul className="ws-welcome-rows">
          {caps.assistant !== 'off' && (
            <Row icon={TileIcons.assistant} title={t('welcome.row.assistant')} hint={t('welcome.row.assistantHint')} />
          )}
          {caps.requests === 'on' && (
            <Row
              icon={TileIcons.list}
              title={t('welcome.row.person')}
              hint={supportName ? t('welcome.row.personHint', { partnerName: supportName }) : t('welcome.row.personHintGeneric')}
            />
          )}
          <Row
            icon={TileIcons.messages}
            title={supportName ? t('welcome.row.messages', { partnerName: supportName }) : t('welcome.row.messagesGeneric')}
            hint={supportName ? t('welcome.row.messagesHintNamed', { partnerName: supportName }) : t('welcome.row.messagesHint')}
          />
        </ul>
        <TrayHint />
        <div className="ws-welcome-actions">
          <button type="button" className="ws-button-primary" onClick={onDone} autoFocus>
            {t('welcome.getStarted')}
          </button>
        </div>
      </main>
    </div>
  );
}
