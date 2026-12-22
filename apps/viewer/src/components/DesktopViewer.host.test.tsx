import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionParams, RemoteDesktopHost } from '@breeze/remote-desktop-ui';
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
    setTitle: vi.fn(),
    registerSession: vi.fn(),
    unregisterSession: vi.fn(),
    registerDevice: vi.fn(),
    sessionEnd: {
      track: (auth) => { track(auth); return auth; },
      disarm: vi.fn(async () => {}),
    },
    onCloseRequested: vi.fn(() => unsubscribe),
    saveScreenshot: vi.fn(async () => ''),
    openExternal: vi.fn(async () => {}),
  };
  return { host, unsubscribe, track };
}

let root: Root;
let container: HTMLDivElement;
const fetchMock = vi.fn();

beforeEach(() => {
  // The exchange never answers: the viewer stays in `connecting`.
  fetchMock.mockReset().mockReturnValue(new Promise(() => {}));
  vi.stubGlobal('fetch', fetchMock);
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
    const { host, unsubscribe, track } = fakeHost();
    const onDisconnect = () => {};
    const onError = () => {};
    const render = () => act(async () => {
      root.render(<DesktopViewer params={PARAMS} host={host} onDisconnect={onDisconnect} onError={onError} />);
    });
    await render();
    await render();
    await render();

    expect(host.onCloseRequested).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(track.mock.calls).toEqual([[null]]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const prefReads = vi.mocked(host.prefs.get).mock.calls.map(([key]) => key);
    expect(prefReads).toEqual(['device:d1', 'device:d1', 'defaults']);

    act(() => root.render(null));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(host.onCloseRequested).toHaveBeenCalledTimes(1);
  });
});
