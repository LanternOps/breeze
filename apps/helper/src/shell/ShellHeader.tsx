import type { ReactNode } from 'react';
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
 * The one header of the main window. Home carries the branded band (`band`,
 * below the title row, in the band colours); every other tab has the slim
 * neutral header. Both have the logo, the app name and the tabs, and are the
 * window's drag region. Welcome uses the same title row and band.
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
  return (
    <header
      style={band ? bandStyle : undefined}
      className={`ws-shell-header${band ? ' ws-band' : ''}`}
      data-testid="shell-header"
      data-variant={band ? 'band' : 'slim'}
    >
      <ShellTitlebar />
      {band}
      <nav className="ws-shell-tabs">
        <SegmentedControl options={tabs} value={value} onChange={onSelect} />
      </nav>
    </header>
  );
}
