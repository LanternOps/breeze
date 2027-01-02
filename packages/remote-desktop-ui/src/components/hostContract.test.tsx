import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopHost } from '../host';
import type { ConnectionParams } from '../protocol';

const mocks = vi.hoisted(() => ({
  exchangeDesktop: vi.fn(),
  connectWebRTC: vi.fn(),
  captureFramePng: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
// jsdom paints no video, so there is never a frame to encode.
vi.mock('../screenshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../screenshot')>()),
  captureFramePng: mocks.captureFramePng,
}));

import DesktopViewer from './DesktopViewer';

/** An open data channel: records what is sent, and can deliver a message. */
class FakeChannel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 'closed'; }
  receive(message: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
}

function fakeHost(overrides: Partial<RemoteDesktopHost> = {}): RemoteDesktopHost {
  return {
    kind: 'browser',
    transports: { websocketFallback: false, vncSwitch: false },
    clipboard: {
      readText: vi.fn(async () => null),
      readImagePng: vi.fn(async () => null),
      writeText: vi.fn(async () => {}),
      writeImage: vi.fn(async () => {}),
    },
    readPasteText: vi.fn(async () => null),
    prefs: { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) },
    setTitle: vi.fn(),
    registerSession: vi.fn(),
    unregisterSession: vi.fn(),
    registerDevice: vi.fn(),
    sessionEnd: { track: (auth) => auth, disarm: vi.fn(async () => {}) },
    onWindowClosing: vi.fn(() => () => {}),
    saveScreenshot: vi.fn(async () => '/pictures/shot.png'),
    openExternal: vi.fn(async () => {}),
    ...overrides,
  };
}

let session = 0;

/** Renders the component with a stubbed WebRTC transport that connects. */
async function connect(host: RemoteDesktopHost) {
  const channels = { control: new FakeChannel(), input: new FakeChannel(), clipboard: new FakeChannel() };
  const close = vi.fn();
  let callbacks!: Parameters<typeof import('../transports/webrtc').connectWebRTC>[1];
  mocks.connectWebRTC.mockImplementation(async (_auth, given) => {
    callbacks = given;
    return {
      kind: 'webrtc',
      pc: Object.assign(new EventTarget(), { getStats: async () => new Map(), signalingState: 'stable', connectionState: 'connected' }),
      videoElement: given.videoElement,
      controlChannel: channels.control,
      inputChannel: channels.input,
      openReliableInput: () => null,
      close,
    };
  });
  // The exchange is deduplicated per session, so every test needs its own.
  const params: ConnectionParams = {
    mode: 'desktop',
    sessionId: `contract-${++session}`,
    connectCode: 'code',
    apiUrl: 'https://api.example.test',
    deviceId: 'd1',
  };
  const onError = vi.fn();
  const onDisconnect = vi.fn();
  await act(async () => {
    render(<DesktopViewer connection={{ kind: 'deepLink', params }} host={host} onDisconnect={onDisconnect} onError={onError} />);
  });
  await act(async () => {
    callbacks.onConnected();
    callbacks.onClipboardChannel?.(channels.clipboard as unknown as RTCDataChannel);
  });

  const expectStillConnected = () => {
    expect(close).not.toHaveBeenCalled();
    expect(host.unregisterSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
    if (!screen.queryByTestId('save-screenshot')) fireEvent.click(screen.getByTitle('More options'));
    // Offered only while the session is connected.
    expect(screen.getByTestId<HTMLButtonElement>('save-screenshot').disabled).toBe(false);
  };
  expectStillConnected();
  return { channels, expectStillConnected };
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  // Enough for isWebRTCSupported(); the transport itself is a stub.
  vi.stubGlobal('RTCPeerConnection', class {});
  // Nothing may leave the test.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// What the component does when its host cannot deliver (#12356). The native
// host rarely fails; a browser tab refuses all of these in normal use.
describe('DesktopViewer with a host that fails', () => {
  it('clipboard read denied shows the clipboard chip error and keeps the session', async () => {
    const denied = async () => { throw new Error('denied'); };
    const host = fakeHost();
    vi.mocked(host.clipboard.readText).mockImplementation(denied);
    vi.mocked(host.clipboard.readImagePng).mockImplementation(denied);
    const { channels, expectStillConnected } = await connect(host);

    fireEvent.click(screen.getByTestId('clipboard-chip'));
    fireEvent.click(screen.getByTestId('clipboard-send-remote'));

    expect(await screen.findByText(/^Nothing sent — your clipboard is empty/)).toBeTruthy();
    expect(host.clipboard.readText).toHaveBeenCalled();
    expect(channels.clipboard.sent).toEqual([]);
    expectStillConnected();
  });

  it('prefs that throw fall back to in-memory defaults', async () => {
    const fails = async () => { throw new Error('storage blocked'); };
    const host = fakeHost({ prefs: { get: vi.fn(fails), set: vi.fn(fails) } });
    const { expectStillConnected } = await connect(host);

    const checked = (id: string) => screen.getByTestId(id).getAttribute('aria-checked');
    expect(screen.getByTestId('keyboard-mode').textContent).toBe('Type what I see');
    expect(checked('view-scaling-fit')).toBe('true');

    // A choice still counts for this session, although it cannot be kept.
    await act(async () => { fireEvent.click(screen.getByTestId('view-scaling-actual')); });
    if (!screen.queryByTestId('view-scaling-actual')) fireEvent.click(screen.getByTitle('More options'));
    expect(checked('view-scaling-actual')).toBe('true');
    await waitFor(() => expect(warn).toHaveBeenCalledWith('[devicePrefs]', 'write failed: storage blocked'));
    expectStillConnected();
  });

  describe('fullscreen', () => {
    let element: Element | null;
    const change = (to: Element | null) => async () => {
      element = to;
      document.dispatchEvent(new Event('fullscreenchange'));
    };
    beforeEach(() => {
      element = null;
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => element });
      Object.assign(document.documentElement, { requestFullscreen: vi.fn(change(document.documentElement)) });
      Object.assign(document, { exitFullscreen: vi.fn(change(null)) });
    });
    afterEach(() => {
      Reflect.deleteProperty(document, 'fullscreenElement');
      Reflect.deleteProperty(document, 'exitFullscreen');
      Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
      Reflect.deleteProperty(navigator, 'keyboard');
    });
    const toggle = (title: RegExp) => act(async () => { fireEvent.click(screen.getByTitle(title)); });

    it('navigator.keyboard missing leaves fullscreen working with no lock', async () => {
      expect('keyboard' in navigator).toBe(false);
      const { expectStillConnected } = await connect(fakeHost());
      await toggle(/^Fullscreen/);
      expect(document.fullscreenElement).toBe(document.documentElement);
      await toggle(/^Exit fullscreen/);
      expect(document.fullscreenElement).toBeNull();
      expect(warn).not.toHaveBeenCalled();
      expectStillConnected();
    });

    // Shows that the case above reaches the lock at all.
    it('navigator.keyboard present is locked in fullscreen and released after it', async () => {
      const keyboard = { lock: vi.fn(async () => {}), unlock: vi.fn() };
      Object.defineProperty(navigator, 'keyboard', { configurable: true, value: keyboard });
      await connect(fakeHost());
      await toggle(/^Fullscreen/);
      expect(keyboard.lock).toHaveBeenCalledTimes(1);
      keyboard.unlock.mockClear();
      await toggle(/^Exit fullscreen/);
      expect(keyboard.unlock).toHaveBeenCalled();
    });

    // Windows would never see these keys go up (#15227).
    it('entered by the shortcut, the lock waits until its keys are up', async () => {
      const keyboard = { lock: vi.fn(async () => {}), unlock: vi.fn() };
      Object.defineProperty(navigator, 'keyboard', { configurable: true, value: keyboard });
      await connect(fakeHost());
      const video = document.querySelector('video')!;
      const f = { key: 'F', code: 'KeyF', ctrlKey: true, altKey: true, shiftKey: true };
      await act(async () => { fireEvent.keyDown(video, f); });
      expect(document.fullscreenElement).toBe(document.documentElement);
      await act(async () => {
        fireEvent.keyUp(video, f);
        fireEvent.keyUp(video, { key: 'Control', code: 'ControlLeft', altKey: true, shiftKey: true });
      });
      expect(keyboard.lock).not.toHaveBeenCalled();
      await act(async () => { fireEvent.keyUp(video, { key: 'Alt', code: 'AltLeft', shiftKey: true }); });
      expect(keyboard.lock).toHaveBeenCalledTimes(1);
    });

    it('a release that was not seen does not hold the lock back after a click', async () => {
      const keyboard = { lock: vi.fn(async () => {}), unlock: vi.fn() };
      Object.defineProperty(navigator, 'keyboard', { configurable: true, value: keyboard });
      await connect(fakeHost());
      await act(async () => {
        fireEvent.keyDown(document.querySelector('video')!, { key: 'Alt', code: 'AltLeft', altKey: true });
        fireEvent.pointerDown(screen.getByTitle(/^Fullscreen/));
      });
      await toggle(/^Fullscreen/);
      expect(keyboard.lock).toHaveBeenCalledTimes(1);
    });

    // Windows key and a number: the page sees only the release (#15229).
    it('back in full screen with a key still down, the lock waits until it is up', async () => {
      const keyboard = { lock: vi.fn(async () => {}), unlock: vi.fn() };
      Object.defineProperty(navigator, 'keyboard', { configurable: true, value: keyboard });
      await connect(fakeHost());
      await toggle(/^Fullscreen/);
      expect(keyboard.lock).toHaveBeenCalledTimes(1);
      await act(async () => {
        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
      });
      expect(keyboard.lock).toHaveBeenCalledTimes(1);
      await act(async () => { fireEvent.keyUp(document.querySelector('video')!, { key: 'Meta', code: 'MetaLeft' }); });
      expect(keyboard.lock).toHaveBeenCalledTimes(2);
    });
  });

  it('saveScreenshot rejecting shows an error toast, session continues', async () => {
    mocks.captureFramePng.mockResolvedValue({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
    const host = fakeHost({ saveScreenshot: vi.fn(async () => { throw new Error('disk full'); }) });
    const { expectStillConnected } = await connect(host);

    fireEvent.click(screen.getByTestId('save-screenshot'));

    expect(await screen.findByText('Screenshot could not be saved: disk full')).toBeTruthy();
    expect(host.saveScreenshot).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), 'breeze-screenshot.png');
    expectStillConnected();
  });
});
