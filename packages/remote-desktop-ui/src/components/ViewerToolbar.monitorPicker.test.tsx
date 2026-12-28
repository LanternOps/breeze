import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createFullscreen } from '../fullscreen';
import ViewerToolbar from './ViewerToolbar';
import { capabilitiesFor, type TransportKind } from '../transports/types';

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

function render(extra: { transport?: TransportKind; monitors?: typeof MONITORS; sessions?: typeof SESSIONS; activeSessionId?: number | null } = {}) {
  const onSwitchMonitor = vi.fn();
  const onSwitchSession = vi.fn();
  const noop = vi.fn();
  const props = {
    fullscreen: createFullscreen(undefined),
    status: 'connected',
    hostname: 'host-1',
    connectedAt: new Date(),
    fps: 30,
    transport: extra.transport ?? 'webrtc',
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
    capabilities: capabilitiesFor(extra.transport ?? 'webrtc'),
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

// DesktopViewer's side (the list it asks for, the switch it sends) is in DesktopViewer.monitorPicker.test.tsx.
describe('ViewerToolbar display picker', () => {
  it('shows one button per display', () => {
    const { onSwitchMonitor } = render();
    expect(pickerButtons()).toHaveLength(2);
    act(() => pickerButtons()[1]!.click());
    expect(onSwitchMonitor).toHaveBeenCalledWith(1);
  });

  it('is absent for a single display', () => {
    render({ monitors: [MONITORS[0]!] });
    expect(pickerButtons()).toHaveLength(0);
  });

  it('is absent on a transport that cannot switch displays', () => {
    render({ transport: 'websocket' });
    expect(pickerButtons()).toHaveLength(0);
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

// #15300: the rest of the bar goes to a further row when the window is narrow. These two
// stay beside it, or the last controls leave the window and the menu cannot be reached.
describe('ViewerToolbar in a narrow window', () => {
  it('keeps More options and full screen out of the part that wraps', () => {
    render({ sessions: SESSIONS });
    const wrapping = document.querySelector('[data-testid="toolbar-controls"]')!;
    expect(wrapping.classList).toContain('flex-wrap');
    expect(wrapping.contains(pickerButtons()[1]!)).toBe(true);
    expect(wrapping.contains(document.querySelector('select[aria-label="Session"]'))).toBe(true);
    for (const kept of ['[title="More options"]', '[data-testid="toggle-fullscreen"]']) {
      const button = document.querySelector(kept)!;
      expect(button).not.toBeNull();
      expect(wrapping.contains(button)).toBe(false);
    }
  });
});
