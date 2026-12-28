import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionParams } from '../protocol';
import type { RemoteDesktopHost } from '../host';

const mocks = vi.hoisted(() => ({
  exchangeDesktop: vi.fn(),
  exchangeVnc: vi.fn(),
  connectWebSocket: vi.fn(),
  connectVnc: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
  exchangeVncConnectCode: mocks.exchangeVnc,
}));
vi.mock('../transports/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/websocket')>()),
  connectWebSocket: mocks.connectWebSocket,
}));
vi.mock('../transports/vnc', () => ({ connectVnc: mocks.connectVnc }));

import DesktopViewer from './DesktopViewer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PARAMS: ConnectionParams = {
  mode: 'desktop',
  sessionId: 's1',
  connectCode: 'code',
  apiUrl: 'https://api.example.test',
  deviceId: 'd1',
};

function fakeHost() {
  const unsubscribe = vi.fn();
  const track = vi.fn();
  /** Calls to the window's registration and title members, in order. */
  const calls: unknown[][] = [];
  const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const host: RemoteDesktopHost = {
    kind: 'tauri',
    transports: { websocketFallback: true, vncSwitch: true },
    clipboard: {
      readText: vi.fn(async () => null),
      readImagePng: vi.fn(async () => null),
      writeText: vi.fn(async () => {}),
      writeImage: vi.fn(async () => {}),
    },
    readPasteText: vi.fn(async () => null),
    prefs: { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) },
    setTitle: record('setTitle'),
    registerSession: record('registerSession'),
    unregisterSession: record('unregisterSession'),
    registerDevice: record('registerDevice'),
    sessionEnd: {
      track: (auth) => { track(auth); return auth; },
      disarm: vi.fn(async () => {}),
    },
    onWindowClosing: vi.fn(() => unsubscribe),
    saveScreenshot: vi.fn(async () => ''),
    openExternal: vi.fn(async () => {}),
  };
  return { host, unsubscribe, track, calls };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  // Nothing else may leave the test (the lease renewal, the tunnel close).
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('DesktopViewer and its host (#12355)', () => {
  it('subscribes and connects once across re-renders, and unsubscribes on unmount', async () => {
    // The exchange never answers: the viewer stays in `connecting`.
    mocks.exchangeDesktop.mockReturnValue(new Promise(() => {}));
    const { host, unsubscribe, track } = fakeHost();
    const onDisconnect = () => {};
    const onError = () => {};
    const render = () => act(async () => {
      root.render(<DesktopViewer connection={{ kind: 'deepLink', params: PARAMS }} host={host} onDisconnect={onDisconnect} onError={onError} />);
    });
    await render();
    await render();
    await render();

    expect(host.onWindowClosing).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(track.mock.calls).toEqual([[null]]);
    expect(mocks.exchangeDesktop).toHaveBeenCalledTimes(1);
    const prefReads = vi.mocked(host.prefs.get).mock.calls.map(([key]) => key);
    expect(prefReads).toEqual(['device:d1', 'device:d1', 'defaults']);

    act(() => root.render(null));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(host.onWindowClosing).toHaveBeenCalledTimes(1);
  });

  it('titles and registers a connected desktop session, and unregisters it once on unmount', async () => {
    mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
    // jsdom has no WebRTC, so the session runs on the WebSocket fallback.
    mocks.connectWebSocket.mockImplementation(async (_auth, { onConnected }) => {
      onConnected({ hostname: 'PC-1' });
      return { close: () => {} };
    });
    const { host, track, calls } = fakeHost();
    const params = { ...PARAMS, sessionId: 's2' }; // the exchange is deduped per session
    await act(async () => {
      root.render(<DesktopViewer connection={{ kind: 'deepLink', params }} host={host} onDisconnect={() => {}} onError={() => {}} />);
    });
    expect(calls).toEqual([
      ['setTitle', 'PC-1'],
      ['setTitle', 'PC-1'],
      ['registerSession', 's2'],
      ['registerDevice', 'd1'],
    ]);
    expect(track).toHaveBeenLastCalledWith({
      sessionId: 's2', apiUrl: PARAMS.apiUrl, accessToken: 'tok', deviceId: 'd1',
    });

    calls.length = 0;
    act(() => root.render(null));
    expect(calls).toEqual([['unregisterSession', 'unmount']]);
  });

  /** Renders a desktop session that runs on a stubbed WebSocket transport. */
  async function connected(sessionId: string) {
    mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
    const sent: unknown[] = [];
    let transport!: Parameters<typeof import('../transports/websocket').connectWebSocket>[1];
    mocks.connectWebSocket.mockImplementationOnce(async (_auth, callbacks) => {
      transport = callbacks;
      callbacks.onConnected({ hostname: 'PC-1' });
      return { close: () => {}, inputChannel: { send: (json: string) => { sent.push(JSON.parse(json)); } } };
    });
    // A reconnect never gets an answer.
    mocks.connectWebSocket.mockReturnValue(new Promise(() => {}));
    const fake = fakeHost();
    const params = { ...PARAMS, sessionId };
    await act(async () => {
      root.render(<DesktopViewer connection={{ kind: 'deepLink', params }} host={fake.host} onDisconnect={() => {}} onError={() => {}} />);
    });
    expect(fake.calls).toContainEqual(['registerSession', sessionId]);
    fake.calls.length = 0;
    return { ...fake, transport, sent };
  }

  const button = (text: string) => {
    const found = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
    if (!found) throw new Error(`no "${text}" button`);
    return found;
  };

  it('unregisters the session once when its status leaves connected', async () => {
    const { calls, transport } = await connected('s3');
    await act(async () => { transport.onError('relay lost'); });
    expect(calls).toEqual([['unregisterSession']]);

    act(() => root.render(null));
    expect(calls).toEqual([['unregisterSession']]);
  });

  it('keeps the session registered while reconnecting, and unregisters it once on disconnect', async () => {
    const { calls, transport } = await connected('s4');
    await act(async () => { transport.onDisconnected(); });
    expect(container.textContent).toContain('Reconnecting...');
    expect(calls).toEqual([]);

    await act(async () => { button('Cancel').click(); });
    expect(calls).toEqual([['unregisterSession', 'disconnect']]);

    act(() => root.render(null));
    expect(calls).toEqual([['unregisterSession', 'disconnect']]);
  });

  it('types the text the host read as keystrokes', async () => {
    const { host, sent } = await connected('s5');
    vi.mocked(host.readPasteText).mockResolvedValue('ab');
    await act(async () => { button('Paste Text').click(); });
    // The paste runs on after the click.
    await act(async () => {
      await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 3000 });
    });
    expect(sent).toEqual([
      expect.objectContaining({ type: 'key_press', key: 'a' }),
      expect.objectContaining({ type: 'key_press', key: 'b' }),
    ]);
    expect(host.readPasteText).toHaveBeenCalledTimes(1);
  });

  it('registers a VNC window by its device only', async () => {
    mocks.exchangeVnc.mockResolvedValue({ accessToken: 'tok', deviceId: 'd1', tunnelId: 't1', wsUrl: 'wss://api.example.test/t1' });
    mocks.connectVnc.mockImplementation(async (_tunnel, { onStatus }) => {
      onStatus('connected');
      return { close: () => {}, setScaling: () => {}, setViewOnly: () => {} };
    });
    const { host, calls } = fakeHost();
    const params: ConnectionParams = { mode: 'vnc', tunnelId: 't1', code: 'c', apiUrl: PARAMS.apiUrl, deviceId: 'd1' };
    await act(async () => {
      root.render(<DesktopViewer connection={{ kind: 'deepLink', params }} host={host} onDisconnect={() => {}} onError={() => {}} />);
    });
    await vi.waitFor(() => expect(calls).toEqual([['registerDevice', 'd1', 'vnc']]));
  });
});
