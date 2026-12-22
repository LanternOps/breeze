import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connected, deepLink, fakeHost, press, renderViewer, stubWebRTC } from '../__tests__/viewerHarness';

const mocks = vi.hoisted(() => ({
  exchangeDesktop: vi.fn(), exchangeVnc: vi.fn(), connectWebRTC: vi.fn(), connectWebSocket: vi.fn(), connectVnc: vi.fn(),
}));
vi.mock('../transports/vnc', () => ({ connectVnc: mocks.connectVnc }));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
  exchangeVncConnectCode: mocks.exchangeVnc,
  endDesktopSession: vi.fn(async () => 'ended'),
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
vi.mock('../transports/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/websocket')>()),
  connectWebSocket: mocks.connectWebSocket,
}));

import DesktopViewer from './DesktopViewer';

type WsCallbacks = Parameters<typeof import('../transports/websocket').connectWebSocket>[1];

type VncDeps = Parameters<typeof import('../transports/vnc').connectVnc>[1];

const NATIVE = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A mouse click as a browser delivers it: the button takes the focus, and `detail` counts the clicks. */
const mouseClick = (el: HTMLElement) => act(async () => {
  fireEvent.pointerDown(el);
  fireEvent.mouseDown(el, { detail: 1 });
  (el.closest('button, select, input') as HTMLElement | null ?? document.body).focus();
  if (!el.closest('button, select, input')) (document.activeElement as HTMLElement | null)?.blur();
  fireEvent.pointerUp(el);
  fireEvent.mouseUp(el, { detail: 1 });
  fireEvent.click(el, { detail: 1 });
});
/** Space or Enter on a focused button: a click with `detail` 0. */
const keyboardClick = (el: HTMLElement) => act(async () => {
  el.focus();
  fireEvent.keyDown(el, { key: 'Enter', code: 'Enter' });
  fireEvent.click(el, { detail: 0 });
});

async function session(caps: Record<string, unknown> = { typeText: true, keyCodes: true }) {
  const peers = stubWebRTC(mocks.connectWebRTC);
  const readPasteText = vi.fn(async () => 'hello');
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost({ ...NATIVE, readPasteText }).host });
  await connected(peers[0]);
  await act(async () => { peers[0].control.receive({ type: 'input_capabilities', ...caps }); });
  return { ...view, peers, peer: peers[0], readPasteText };
}
const ime = () => screen.getByTestId('ime-capture');
const button = (text: string) => screen.getByText(text).closest('button')!;

describe('a click in the toolbar gives the keyboard back to the remote screen (#15023)', () => {
  it('Paste Text: the next letter reaches the remote', async () => {
    const s = await session();
    await mouseClick(button('Paste Text'));
    expect(document.activeElement).toBe(ime());
    press(document.activeElement!, 'a');
    expect(s.peer.input.sent.slice(-1)).toMatchObject([{ type: 'key_down', key: 'a' }]);
    expect(s.readPasteText).toHaveBeenCalledTimes(1);
  });

  it('without composition capture the focus goes to the picture', async () => {
    const s = await session({ typeText: false });
    await mouseClick(button('Paste Text'));
    expect(document.activeElement).toBe(s.video());
  });

  it('a menu keeps the focus while it is open, and gives it back with the choice', async () => {
    const s = await session();
    await mouseClick(button('Send Keys'));
    expect(document.activeElement).toBe(button('Send Keys'));
    await mouseClick(button('Alt+Tab'));
    expect(document.activeElement).toBe(ime());
    expect(s.peer.input.sent.slice(-1)).toMatchObject([{ type: 'key_press', key: 'tab' }]);
  });

  it('a second click that closes the menu, and Escape, give it back too', async () => {
    await session();
    await mouseClick(button('Send Keys'));
    await mouseClick(button('Send Keys'));
    expect(document.activeElement).toBe(ime());
    await mouseClick(screen.getByTitle('More options'));
    expect(document.activeElement).toBe(screen.getByTitle('More options'));
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
    expect(document.activeElement).toBe(ime());
  });

  it('a switch in an open menu leaves the menu open and the focus in it', async () => {
    await session();
    await mouseClick(screen.getByTitle('More options'));
    const stats = screen.getByTestId('toggle-stats-overlay');
    await mouseClick(stats);
    expect(document.activeElement).toBe(stats);
    await mouseClick(button('Release stuck keys'));
    expect(document.activeElement).toBe(ime());
  });

  it('the clipboard menu keeps the focus while it is open, and gives it back with the choice', async () => {
    await session();
    await mouseClick(screen.getByTestId('clipboard-chip'));
    expect(document.activeElement).toBe(screen.getByTestId('clipboard-chip'));
    await mouseClick(screen.getByTestId('clipboard-send-remote'));
    expect(document.activeElement).toBe(ime());
  });

  it('the keyboard mode menu gives it to the target of the chosen mode', async () => {
    const s = await session();
    await mouseClick(screen.getByTestId('keyboard-mode'));
    expect(document.activeElement).toBe(screen.getByTestId('keyboard-mode'));
    await mouseClick(screen.getByTestId('keyboard-mode-text'));
    expect(document.activeElement).toBe(ime());
    await mouseClick(screen.getByTestId('keyboard-mode'));
    await mouseClick(screen.getByTestId('keyboard-mode-physical'));
    expect(document.activeElement).toBe(s.video());
  });

  it.each([['Fullscreen'], ['Paste clipboard text']])('%s acts at once and gives it back', async (title) => {
    await session();
    document.documentElement.requestFullscreen = vi.fn(async () => {});
    await mouseClick(screen.getByTitle(new RegExp(`^${title}`)));
    expect(document.activeElement).toBe(ime());
  });

  it('the list of user sessions keeps the focus while in use; the new session takes it once connected', async () => {
    const s = await session();
    await act(async () => {
      s.peer.control.receive({
        type: 'sessions',
        sessions: [{ sessionId: 1, username: 'one' }, { sessionId: 2, username: 'two' }],
      });
    });
    const select = screen.getByLabelText('Session');
    await mouseClick(select);
    expect(document.activeElement).toBe(select);
    await act(async () => { fireEvent.keyDown(select, { key: 'ArrowDown' }); });
    expect(document.activeElement).toBe(select);
    await act(async () => { fireEvent.change(select, { target: { value: '2' } }); });
    await connected(s.peers[1]);
    expect(document.activeElement).toBe(s.video());
  });

  it('over the WebSocket, Paste Text and the notice about WebRTC give it back to the picture', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    mocks.connectWebRTC.mockResolvedValue(null);
    mocks.connectWebSocket.mockImplementation(async (_auth: unknown, cb: WsCallbacks) => {
      setTimeout(() => cb.onConnected({ hostname: 'PC-1', osType: 'windows' }), 0);
      return { kind: 'websocket', canvasElement: cb.canvasElement, inputChannel: { send: vi.fn() }, sendRaw: vi.fn(), close: vi.fn() };
    });
    const { container } = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    const picture = container.querySelector('canvas');
    await mouseClick(button('Paste Text'));
    expect(document.activeElement).toBe(picture);
    await mouseClick(screen.getByLabelText('Dismiss WebRTC compatibility notice'));
    expect(document.activeElement).toBe(picture);
  });

  /** A VNC session; noVNC puts its own canvas into the container. */
  async function vncSession() {
    mocks.exchangeVnc.mockResolvedValue({ accessToken: 'tok', deviceId: 'd1', tunnelId: 't1', wsUrl: 'wss://api.example.test/t1' });
    let deps!: VncDeps;
    const picture = document.createElement('canvas');
    picture.tabIndex = -1;
    mocks.connectVnc.mockImplementation(async (_tunnel: unknown, d: VncDeps) => {
      deps = d;
      d.container.appendChild(picture);
      return { kind: 'vnc', clipboard: null, setViewOnly: vi.fn(), setScaling: vi.fn(), captureFrame: vi.fn(), close: vi.fn() };
    });
    await renderViewer(DesktopViewer, {
      connection: { kind: 'deepLink', params: { mode: 'vnc', tunnelId: 't1', code: 'c', apiUrl: 'https://api.example.test', deviceId: 'd1' } },
      host: fakeHost(NATIVE).host,
    });
    await vi.waitFor(() => expect(mocks.connectVnc).toHaveBeenCalled());
    await act(async () => { deps.onStatus('connected'); });
    return { deps, picture };
  }

  it('over VNC it goes to the canvas noVNC draws on', async () => {
    const { picture } = await vncSession();
    await mouseClick(button('Paste Text'));
    expect(document.activeElement).toBe(picture);
  });

  it('an open credentials dialog: a click in the toolbar does not send the keyboard to the remote', async () => {
    const { deps, picture } = await vncSession();
    await act(async () => { deps.onCredentialsRequired(false, vi.fn()); });
    expect((document.activeElement as HTMLInputElement).type).toBe('password');
    await mouseClick(button('Paste Text'));
    expect(document.activeElement).not.toBe(picture);
  });

  it('an operator who works with the keyboard keeps the focus on the button they used', async () => {
    const s = await session();
    await keyboardClick(button('Paste Text'));
    expect(document.activeElement).toBe(button('Paste Text'));
    await keyboardClick(button('Send Keys'));
    expect(document.activeElement).toBe(button('Send Keys'));
    expect(button('Alt+Tab')).toBeTruthy();
    await keyboardClick(button('Send Keys'));
    expect(document.activeElement).toBe(button('Send Keys'));
    expect(s.readPasteText).toHaveBeenCalledTimes(1);
  });

  it('every toolbar button can be reached with Tab', async () => {
    const s = await session();
    for (const b of s.container.querySelectorAll<HTMLButtonElement>('.select-none button')) {
      expect(b.tabIndex).toBe(0);
    }
  });
});
