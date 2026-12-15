import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ViewerToolbar from './ViewerToolbar';
import { capabilitiesFor } from '@breeze/remote-desktop-ui';
// The viewer has no harness for DesktopViewer; its wiring is pinned from source (same approach as
// DesktopViewer.convenience.test.ts).
import viewerSource from './DesktopViewer.tsx?raw';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const MONITORS = [
  { index: 0, name: 'Left', width: 1920, height: 1080, isPrimary: true },
  { index: 1, name: 'Right', width: 2560, height: 1440, isPrimary: false },
];

function render(extra: { multiMonitorAvailable?: boolean; monitors?: typeof MONITORS; sessions?: typeof SESSIONS; activeSessionId?: number | null } = {}) {
  const onSwitchMonitor = vi.fn();
  const onSwitchSession = vi.fn();
  const noop = vi.fn();
  const props = {
    status: 'connected',
    hostname: 'host-1',
    connectedAt: new Date(),
    fps: 30,
    transport: 'webrtc',
    quality: 'auto',
    scale: 1,
    maxFps: 30,
    bitrate: 4000,
    pasteProgress: null,
    pasteNotice: null,
    remapCmdCtrl: false,
    monitors: extra.monitors ?? MONITORS,
    activeMonitor: 0,
    audioEnabled: false,
    hasAudioTrack: false,
    showRemoteCursor: true,
    remoteOs: 'windows',
    onRemapCmdCtrlChange: noop,
    onReleaseAllKeys: noop,
    onShowRemoteCursorChange: noop,
    onConfigChange: noop,
    onBitrateChange: noop,
    onSwitchMonitor,
    sessions: extra.sessions ?? [],
    activeSessionId: extra.activeSessionId ?? null,
    onSwitchSession,
    onToggleAudio: noop,
    onSendKeys: noop,
    onSendSAS: noop,
    onLockWorkstation: noop,
    onPasteAsKeystrokes: noop,
    onCancelPaste: noop,
    clipboardChip: { input: { kind: 'hidden' }, onCopyRemote: noop, onSendToRemote: noop },
    capabilities: capabilitiesFor('webrtc'),
    ...(extra.multiMonitorAvailable === undefined ? {} : { multiMonitorAvailable: extra.multiMonitorAvailable }),
  } as unknown as ComponentProps<typeof ViewerToolbar>;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<ViewerToolbar {...props} />);
  });
  return { onSwitchMonitor, onSwitchSession };
}

const SESSIONS = [
  { sessionId: 1, username: 'alice', state: 'active', type: 'console', helperConnected: true },
  { sessionId: 2, username: 'bob', state: 'disconnected', type: 'rdp', helperConnected: false },
];

const pickerButtons = () =>
  document.querySelectorAll<HTMLButtonElement>('button[title*="1920x1080"], button[title*="2560x1440"]');

describe('ViewerToolbar display picker', () => {
  it('shows one button per display when the server previews remote_multi_monitor', () => {
    const { onSwitchMonitor } = render({ multiMonitorAvailable: true });
    expect(pickerButtons()).toHaveLength(2);
    act(() => pickerButtons()[1]!.click());
    expect(onSwitchMonitor).toHaveBeenCalledWith(1);
  });

  it('hides the picker when the feature is not available', () => {
    render({ multiMonitorAvailable: false });
    expect(pickerButtons()).toHaveLength(0);
  });

  it('hides the picker when the flag is not passed (older API)', () => {
    render();
    expect(pickerButtons()).toHaveLength(0);
  });

  it('still hides the picker for a single display when the feature is available', () => {
    render({ multiMonitorAvailable: true, monitors: [MONITORS[0]!] });
    expect(pickerButtons()).toHaveLength(0);
  });
});

describe('DesktopViewer display list wiring', () => {
  it('reads previewFeatures from the connect exchange, defaulting to hidden', () => {
    expect(viewerSource).toContain("exchange.previewFeatures?.includes('remote_multi_monitor') ?? false");
  });

  it('requests list_monitors only when the picker is available', () => {
    const at = viewerSource.indexOf("type: 'list_monitors'");
    expect(at).toBeGreaterThan(-1);
    const line = viewerSource.slice(viewerSource.lastIndexOf('\n', at), viewerSource.indexOf('\n', at));
    expect(line).toContain('multiMonitorAvailableRef.current');
  });

  it('passes the flag to the toolbar', () => {
    expect(viewerSource).toContain('multiMonitorAvailable={multiMonitorAvailable}');
  });
});

describe('ViewerToolbar session picker (#13600)', () => {
  const select = () => document.querySelector<HTMLSelectElement>('select[aria-label="Session"]')!;

  it('shows no user as selected while the attached session is unknown, and any session can be picked', () => {
    const { onSwitchSession } = render({ sessions: SESSIONS, activeSessionId: null });
    expect(select().selectedOptions[0]!.textContent).not.toMatch(/alice|bob/);
    act(() => {
      select().value = '1';
      select().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onSwitchSession).toHaveBeenCalledWith(1);
  });

  it('shows the known session as selected', () => {
    render({ sessions: SESSIONS, activeSessionId: 2 });
    expect(select().selectedOptions[0]!.textContent).toContain('bob');
  });
});
