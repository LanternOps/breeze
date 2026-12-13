import { useEffect, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { SegmentedControl } from '../components/ui/SegmentedControl';
import { productName, useT, useUiContext } from '../i18n/uiContext';
import { useBandStyle } from '../home/BrandBand';
import { useShellIdentity } from './identity';

const isMacOS =
  typeof navigator !== 'undefined' &&
  (navigator.platform.startsWith('Mac') || navigator.userAgent.includes('Macintosh'));

/**
 * The MSP logo from the synced bytes (a local `blob:` URL, never a remote
 * one), else the first letter of the partner name, else of the app name.
 */
export function ShellLogo() {
  const { identity, logoUrl } = useShellIdentity();
  const name = productName(useUiContext());
  const logo = identity && logoUrl && logoUrl.startsWith('blob:') ? logoUrl : null;
  const initial = [...(identity?.partnerName ?? name).trim()][0]?.toLocaleUpperCase() ?? '';
  return (
    <span className="ws-logo" data-testid="shell-logo" aria-hidden="true">
      {logo ? <img src={logo} alt="" draggable={false} /> : initial}
    </span>
  );
}

/** The window's title row: logo, app name, drag region and (not on macOS) the window buttons. */
export function ShellTitlebar() {
  const t = useT();
  const name = productName(useUiContext());
  return (
    <div className={`ws-shell-titlebar${isMacOS ? ' ws-shell-titlebar-macos' : ''}`} data-tauri-drag-region>
      {isMacOS && <div className="helper-traffic-light-spacer" />}
      <ShellLogo />
      <span className="ws-shell-name truncate" title={name}>
        {name}
      </span>
      <div className="helper-header-drag-spacer" data-tauri-drag-region />
      {!isMacOS && (
        <div className="helper-header-actions">
          <button
            type="button"
            onClick={() => invoke('minimize_window').catch(() => {})}
            className="helper-btn-window"
            title={t('shell.minimize')}
            aria-label={t('shell.minimize')}
          >
            &#8211;
          </button>
          <button
            type="button"
            onClick={() => invoke('hide_window').catch(() => {})}
            className="helper-btn-window helper-btn-window-close"
            title={t('shell.closeToTray')}
            aria-label={t('shell.closeToTray')}
          >
            &#10005;
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Which ends of the scrolling tab strip hide a tab. At 360 px five tabs are
 * wider than the window in every locale, so the strip scrolls and fades the
 * hidden end.
 */
function useScrollEdges() {
  const ref = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () =>
      setEdges({ start: el.scrollLeft > 0, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 });
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', update);
      ro?.disconnect();
    };
  }, []);
  return [ref, edges] as const;
}

/**
 * The one header of the main window: the title row (logo, app name, the
 * window's drag region) and the tabs, the same on every tab so the tabs never
 * move. Home passes its branded band (`band`), drawn below the tabs in the
 * band colours; the other tabs pass none. Welcome uses the same title row and
 * band and has no tabs.
 */
export function ShellHeader({
  tabs,
  value,
  onSelect,
  band,
}: {
  tabs: { key: string; label: string; badge?: { count: number; label: string } }[];
  value: string;
  onSelect: (key: string) => void;
  band?: ReactNode;
}) {
  const bandStyle = useBandStyle();
  const [tabsRef, edges] = useScrollEdges();
  // The selected tab, by click or arrow key, comes into view on the scrolling strip.
  useEffect(() => {
    tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [tabsRef, value]);
  return (
    <header className="ws-shell-header" data-testid="shell-header">
      <ShellTitlebar />
      <nav
        ref={tabsRef}
        className="ws-shell-tabs"
        data-testid="shell-tabs"
        data-fade-start={edges.start || undefined}
        data-fade-end={edges.end || undefined}
        // A mouse wheel scrolls the strip sideways.
        onWheel={(e) => {
          if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        <SegmentedControl options={tabs} value={value} onChange={onSelect} />
      </nav>
      {band && (
        <div className="ws-band" style={bandStyle} data-testid="shell-band">
          {band}
        </div>
      )}
    </header>
  );
}
