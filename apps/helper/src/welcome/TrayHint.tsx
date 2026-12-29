import { useT } from '../i18n/uiContext';

/*
 * Where Assist's icon lives on this OS (spec §3.2): one small inline picture
 * per OS and a line of text. Inline SVG only; nothing is fetched.
 */

export type TrayOs = 'windows' | 'macos' | 'linux';

export function trayOsFor(platform: string, userAgent: string): TrayOs {
  if (platform.startsWith('Mac') || userAgent.includes('Macintosh')) return 'macos';
  if (platform.startsWith('Win') || userAgent.includes('Windows')) return 'windows';
  return 'linux';
}

const currentOs = (): TrayOs =>
  typeof navigator === 'undefined' ? 'windows' : trayOsFor(navigator.platform ?? '', navigator.userAgent ?? '');

/** Taskbar at the bottom, the icon beside the clock. */
const WindowsPicture = () => (
  <svg viewBox="0 0 120 40" width="120" height="40" aria-hidden="true">
    <rect className="ws-tray-bar" x="0" y="24" width="120" height="16" rx="3" />
    <rect className="ws-tray-other" x="8" y="29" width="6" height="6" rx="1" />
    <rect className="ws-tray-other" x="18" y="29" width="6" height="6" rx="1" />
    <rect className="ws-tray-me" x="80" y="28" width="8" height="8" rx="2" />
    <rect className="ws-tray-other" x="94" y="30" width="20" height="4" rx="1" />
  </svg>
);

/** Menu bar at the top, the icon at the right. */
const MacPicture = () => (
  <svg viewBox="0 0 120 40" width="120" height="40" aria-hidden="true">
    <rect className="ws-tray-bar" x="0" y="0" width="120" height="12" rx="3" />
    <rect className="ws-tray-other" x="6" y="3" width="6" height="6" rx="1" />
    <rect className="ws-tray-other" x="16" y="4" width="18" height="4" rx="1" />
    <rect className="ws-tray-me" x="84" y="2" width="8" height="8" rx="2" />
    <rect className="ws-tray-other" x="96" y="4" width="18" height="4" rx="1" />
  </svg>
);

/** A desktop panel, top or bottom depending on the desktop; drawn at the top right. */
const LinuxPicture = () => (
  <svg viewBox="0 0 120 40" width="120" height="40" aria-hidden="true">
    <rect className="ws-tray-bar" x="0" y="0" width="120" height="12" rx="0" />
    <rect className="ws-tray-other" x="6" y="3" width="22" height="6" rx="1" />
    <rect className="ws-tray-other" x="52" y="4" width="16" height="4" rx="1" />
    <rect className="ws-tray-me" x="94" y="2" width="8" height="8" rx="4" />
    <rect className="ws-tray-other" x="106" y="3" width="8" height="6" rx="1" />
  </svg>
);

const PICTURES = { windows: WindowsPicture, macos: MacPicture, linux: LinuxPicture } as const;
const TEXT = {
  windows: 'welcome.trayHint.windows',
  macos: 'welcome.trayHint.macos',
  linux: 'welcome.trayHint.linux',
} as const;

export function TrayHint({ os = currentOs() }: { os?: TrayOs }) {
  const t = useT();
  const Picture = PICTURES[os];
  return (
    <div className="ws-tray-hint" data-os={os}>
      <Picture />
      <p>{t(TEXT[os])}</p>
    </div>
  );
}
