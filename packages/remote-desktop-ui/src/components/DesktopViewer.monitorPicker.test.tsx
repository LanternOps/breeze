import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionInput } from '../connectionInput';
import type { RemoteDesktopHost } from '../host';
import { capabilitiesFor } from '../transports/types';

// The display picker depends on the transport and on what the device reports, never on the server's
// `previewFeatures` (#15033). The connect exchange is the real one over a stubbed fetch, so the
// answers here are what a server sends; only the WebRTC transport is replaced.
const mocks = vi.hoisted(() => ({ connectWebRTC: vi.fn() }));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));

import DesktopViewer from './DesktopViewer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DISPLAYS = [
  { index: 0, name: 'Left', width: 1920, height: 1080, isPrimary: true },
  { index: 1, name: 'Right', width: 2560, height: 1440, isPrimary: false },
];

/** A data channel that records what the viewer sends. */
class FakeChannel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  sent: Array<{ type: string; value?: unknown }> = [];
  send(json: string) { this.sent.push(JSON.parse(json)); }
  close() {}
  /** A message from the agent. */
  receive(message: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}

function fakeHost(): RemoteDesktopHost {
  return {
    kind: 'tauri',
    transports: { websocketFallback: true, vncSwitch: true },
    clipboard: {
      readText: async () => null,
      readImagePng: async () => null,
      writeText: async () => {},
      writeImage: async () => {},
    },
    readPasteText: async () => null,
    prefs: { get: async () => undefined, set: async () => {} },
    setTitle: () => {},
    registerSession: () => {},
    unregisterSession: () => {},
    registerDevice: () => {},
    sessionEnd: { track: (auth) => auth, disarm: async () => {} },
    onWindowClosing: () => () => {},
    saveScreenshot: async () => '',
    openExternal: async () => {},
  };
}

let root: Root;
let container: HTMLDivElement;
let nextSession = 0;

beforeEach(() => {
  mocks.connectWebRTC.mockReset();
  // jsdom has no WebRTC; the viewer only checks that the constructor exists.
  vi.stubGlobal('RTCPeerConnection', class {});
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

/**
 * Connects a session whose server answers the exchange with `extra` beside the token.
 * `authorized`: the page already exchanged the code, so there is no exchange answer to read.
 */
async function connect(extra: Record<string, unknown>, kind: ConnectionInput['kind'] = 'deepLink') {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (!String(url).endsWith('/desktop-ws/connect/exchange')) return new Promise<Response>(() => {});
    return new Response(
      JSON.stringify({ accessToken: 'tok', expiresInSeconds: 900, hostname: 'PC-1', osType: 'windows', ...extra }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }));
  const control = new FakeChannel();
  mocks.connectWebRTC.mockImplementation(async (_auth, deps) => {
    // The transport reports the connection once the viewer has installed this session.
    setTimeout(() => deps.onConnected(), 0);
    return {
      kind: 'webrtc',
      capabilities: capabilitiesFor('webrtc'),
      pc: { getStats: async () => new Map(), getReceivers: () => [] },
      videoElement: deps.videoElement,
      controlChannel: control,
      inputChannel: new FakeChannel(),
      openReliableInput: () => null,
      close: () => {},
    };
  });
  // The exchange is deduped per session, so every case has its own.
  const session = { sessionId: `picker-${nextSession++}`, apiUrl: 'https://api.example.test' };
  const connection: ConnectionInput = kind === 'deepLink'
    ? { kind, params: { mode: 'desktop', ...session, connectCode: 'code', deviceId: 'd1' } }
    : { kind, auth: { ...session, accessToken: 'tok' }, deviceId: 'd1', osType: 'windows' };
  await act(async () => {
    root.render(<DesktopViewer connection={connection} host={fakeHost()} onDisconnect={() => {}} onError={() => {}} />);
  });
  await act(async () => {
    await vi.waitFor(() => expect(control.sent.map((m) => m.type)).toContain('list_sessions'));
  });
  return control;
}

const types = (control: FakeChannel) => control.sent.map((m) => m.type);
const pickerButtons = () =>
  container.querySelectorAll<HTMLButtonElement>('button[title*="1920x1080"], button[title*="2560x1440"]');

describe('DesktopViewer display picker (#15033)', () => {
  it.each([
    ['sends no previewFeatures (an older server)', {}],
    ['previews nothing (a 0.132.x or 0.133.0 server)', { previewFeatures: [] }],
    ['lists the key (a current server)', { previewFeatures: ['remote_multi_monitor'] }],
  ])('shows a picker for two displays and switches between them when the server %s', async (_name, answer) => {
    const control = await connect(answer);
    expect(types(control)).toContain('list_monitors');

    act(() => control.receive({ type: 'monitors', monitors: DISPLAYS }));
    expect(pickerButtons()).toHaveLength(2);

    act(() => pickerButtons()[1]!.click());
    expect(control.sent).toContainEqual({ type: 'switch_monitor', value: 1 });
  });

  it('shows the picker when the page already exchanged the code', async () => {
    const control = await connect({}, 'authorized');
    expect(types(control)).toContain('list_monitors');
    act(() => control.receive({ type: 'monitors', monitors: DISPLAYS }));
    expect(pickerButtons()).toHaveLength(2);
  });

  it('shows no picker when the device reports one display', async () => {
    const control = await connect({});
    expect(types(control)).toContain('list_monitors');
    act(() => control.receive({ type: 'monitors', monitors: [DISPLAYS[0]] }));
    expect(pickerButtons()).toHaveLength(0);
  });
});
