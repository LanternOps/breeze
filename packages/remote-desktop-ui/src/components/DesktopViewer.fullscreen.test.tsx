import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_URL, authorized, connected, fakeHost, renderViewer, stubWebRTC } from '../__tests__/viewerHarness';
import { VNC_EXCHANGE } from '../__tests__/viewerApi';
import type { RemoteDesktopHost } from '../host';

// Full screen through the window (#15168): the page's own full screen has no part in it.

vi.hoisted(() => {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15' });
});
const mocks = vi.hoisted(() => ({ connectWebRTC: vi.fn(), connectVnc: vi.fn() }));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
vi.mock('../transports/vnc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/vnc')>()),
  connectVnc: mocks.connectVnc,
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeVncConnectCode: async () => VNC_EXCHANGE,
}));

import DesktopViewer from './DesktopViewer';
import { noticeTimeMs } from './ViewerWarnings';

const SHORTCUT = 'Ctrl+Alt+Shift+F';
const NOTICE = `Press ${SHORTCUT} to exit fullscreen.`;
const BUTTON_NOTICE = 'Exit fullscreen with the button in the toolbar.';
const requestFullscreen = vi.fn(async () => {});
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  requestFullscreen.mockClear();
  mocks.connectWebRTC.mockReset();
  Object.assign(document.documentElement, { requestFullscreen });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const realSetTimeout = globalThis.setTimeout;
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function fakeWindow(start = false) {
  let state = start;
  let handler: (() => void) | undefined;
  const become = (next: boolean) => act(async () => { state = next; handler?.(); });
  const windowFullscreen = {
    isFullscreen: vi.fn(async () => state),
    setFullscreen: vi.fn(async (on: boolean) => { state = on; handler?.(); }),
    onChange: vi.fn((h: () => void) => { handler = h; return () => { handler = undefined; }; }),
  };
  return { windowFullscreen, become, listening: () => !!handler };
}

async function open(start = false, over: Partial<RemoteDesktopHost> = {}, before?: () => Promise<void>) {
  const win = fakeWindow(start);
  const peers = stubWebRTC(mocks.connectWebRTC);
  if (before) {
    const connectNow = mocks.connectWebRTC.getMockImplementation()!;
    mocks.connectWebRTC.mockImplementation(async (...args) => { await before(); return connectNow(...args); });
  }
  const { host } = fakeHost({ kind: 'tauri', windowFullscreen: win.windowFullscreen, ...over });
  const view = await renderViewer(DesktopViewer, { connection: authorized(), host });
  const connect = () => connected(peers[0]);
  return { ...win, view, peers, connect };
}

async function connectedViewer() {
  const opened = await open();
  await opened.connect();
  opened.peers[0].input.sent.length = 0;
  return opened;
}

const button = (title: RegExp) => screen.getByTitle(title);
const click = (el: Element) => act(async () => { fireEvent.click(el, { detail: 1 }); });
const key = (el: Element, init: { key: string; code: string } & KeyboardEventInit) => act(async () => {
  fireEvent.keyDown(el, init);
  fireEvent.keyUp(el, init);
});
const chord = { key: 'F', code: 'KeyF', ctrlKey: true, altKey: true, shiftKey: true };
const status = () => screen.queryAllByRole('status').map((el) => el.textContent);

describe('window full screen', () => {
  it('the button turns the window on and off, and says which it does', async () => {
    const { windowFullscreen } = await connectedViewer();
    await click(button(/^Fullscreen \(/));
    expect(windowFullscreen.setFullscreen.mock.calls).toEqual([[true]]);
    await click(button(/^Exit fullscreen \(/));
    expect(windowFullscreen.setFullscreen.mock.calls).toEqual([[true], [false]]);
    button(/^Fullscreen \(/);
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('the shortcut turns the window on and off and does not reach the device', async () => {
    const { windowFullscreen, view, peers } = await connectedViewer();
    await key(view.video(), chord);
    await key(view.video(), chord);
    expect(windowFullscreen.setFullscreen.mock.calls).toEqual([[true], [false]]);
    expect(peers[0].input.sent.filter((m) => m.type === 'key_press' || m.type === 'key_down')).toEqual([]);
    expect(requestFullscreen).not.toHaveBeenCalled();
  });

  it('a held shortcut toggles once', async () => {
    const { windowFullscreen, view } = await connectedViewer();
    await act(async () => {
      fireEvent.keyDown(view.video(), chord);
      fireEvent.keyDown(view.video(), { ...chord, repeat: true });
      fireEvent.keyDown(view.video(), { ...chord, repeat: true });
    });
    expect(windowFullscreen.setFullscreen.mock.calls).toEqual([[true]]);
  });

  it('a toggle that fails is logged', async () => {
    const { windowFullscreen, view } = await connectedViewer();
    const err = new Error('not allowed');
    windowFullscreen.setFullscreen.mockRejectedValue(err);
    await key(view.video(), chord);
    expect(warn).toHaveBeenLastCalledWith('Fullscreen hotkey failed:', err);
    await click(button(/^Fullscreen \(/));
    expect(warn).toHaveBeenLastCalledWith('Fullscreen toggle failed:', err);
  });

  it('"f", Shift+F and Esc go to the device and leave full screen on', async () => {
    const { windowFullscreen, view, peers, become } = await connectedViewer();
    await become(true);
    await key(view.video(), { key: 'f', code: 'KeyF' });
    await act(async () => { fireEvent.keyDown(view.video(), { key: 'Shift', code: 'ShiftLeft', shiftKey: true }); });
    await key(view.video(), { key: 'F', code: 'KeyF', shiftKey: true });
    await act(async () => { fireEvent.keyUp(view.video(), { key: 'Shift', code: 'ShiftLeft' }); });
    await key(view.video(), { key: 'Escape', code: 'Escape' });
    const down = peers[0].input.sent.filter((m) => m.type === 'key_press' || m.type === 'key_down').map((m) => m.key);
    expect(down).toEqual(['f', 'shift', 'f', 'escape']);
    expect(windowFullscreen.setFullscreen).not.toHaveBeenCalled();
    button(/^Exit fullscreen \(/);
  });

  it('view only sends nothing, and the shortcut still works', async () => {
    const { windowFullscreen, view, peers, become } = await connectedViewer();
    await click(screen.getByTitle('More options'));
    await click(screen.getByTestId('toggle-view-only'));
    await become(true);
    peers[0].input.sent.length = 0;
    await key(view.video(), { key: 'f', code: 'KeyF' });
    await key(view.video(), { key: 'F', code: 'KeyF', shiftKey: true });
    await key(view.video(), { key: 'Escape', code: 'Escape' });
    expect(peers[0].input.sent).toEqual([]);
    expect(windowFullscreen.setFullscreen).not.toHaveBeenCalled();
    await key(view.video(), chord);
    expect(windowFullscreen.setFullscreen.mock.calls).toEqual([[false]]);
    expect(peers[0].input.sent).toEqual([]);
  });

  it('a change made by the window manager changes the button', async () => {
    const { become } = await connectedViewer();
    await become(true);
    button(/^Exit fullscreen \(/);
    await become(false);
    button(/^Fullscreen \(/);
  });

  it('says the way out once per full screen, for a short time', async () => {
    const { become } = await connectedViewer();
    expect(status()).not.toContain(NOTICE);
    await become(true);
    expect(status()).toContain(NOTICE);
    await wait(noticeTimeMs(NOTICE));
    expect(status()).not.toContain(NOTICE);
    await become(false);
    await become(true);
    expect(status()).toContain(NOTICE);
    await become(false);
    expect(status()).not.toContain(NOTICE);
  });

  it('names the toolbar button over VNC, which keeps every key', async () => {
    const { windowFullscreen, become } = fakeWindow();
    const { host } = fakeHost({ kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true }, windowFullscreen });
    mocks.connectVnc.mockReset().mockImplementation(() => new Promise(() => {}));
    await renderViewer(DesktopViewer, {
      connection: { kind: 'deepLink', params: { mode: 'vnc', tunnelId: 'tun-1', deviceId: 'd1', apiUrl: API_URL, code: 'c' } }, host,
    });
    // The transport is a module that loads on demand, which no fake timer drives.
    for (let i = 0; i < 400 && !mocks.connectVnc.mock.calls.length; i++) {
      await act(async () => { await new Promise((r) => { realSetTimeout(r, 5); }); });
    }
    expect(mocks.connectVnc).toHaveBeenCalled();
    await become(true);
    expect(status()).toContain(BUTTON_NOTICE);
    expect(status()).not.toContain(NOTICE);
    await click(button(/^Exit fullscreen \(/));
    expect(windowFullscreen.setFullscreen.mock.calls).toEqual([[false]]);
  });

  it('a window that starts in full screen gets the line and the button too', async () => {
    let arrive = () => {};
    const { peers } = await open(true, {}, () => new Promise<void>((resolve) => { arrive = resolve; }));
    // Still connecting: nothing on the screen takes the shortcut yet.
    expect(status()).toContain(BUTTON_NOTICE);
    await wait(noticeTimeMs(NOTICE));
    await act(async () => { arrive(); });
    await connected(peers[0]);
    expect(status()).toContain(NOTICE);
    button(/^Exit fullscreen \(/);
  });

  it('the viewer going away takes the window out of full screen and stops listening', async () => {
    const { windowFullscreen, view, become, listening } = await connectedViewer();
    await become(true);
    expect(listening()).toBe(true);
    await view.unmount();
    expect(windowFullscreen.setFullscreen.mock.calls).toEqual([[false]]);
    expect(listening()).toBe(false);
  });
});

describe('page full screen, for every other host', () => {
  it('shows no notice of ours and uses the page', async () => {
    let element: Element | null = null;
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => element });
    try {
      const { connect, view } = await open(false, { windowFullscreen: undefined });
      await connect();
      await click(button(/^Fullscreen \(/));
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      // As before: here a repeat is not held back.
      await act(async () => { fireEvent.keyDown(view.video(), { ...chord, repeat: true }); });
      expect(requestFullscreen).toHaveBeenCalledTimes(2);
      await act(async () => { element = document.documentElement; document.dispatchEvent(new Event('fullscreenchange')); });
      button(/^Exit fullscreen \(/);
      expect(status()).not.toContain(NOTICE);
      expect(status()).not.toContain(BUTTON_NOTICE);
    } finally {
      Reflect.deleteProperty(document, 'fullscreenElement');
    }
  });
});
