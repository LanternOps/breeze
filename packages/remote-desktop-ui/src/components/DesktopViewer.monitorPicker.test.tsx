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
/** Every WebRTC session the viewer opened, oldest first. */
let opened: Array<{ control: FakeChannel; drop: () => void; close: ReturnType<typeof vi.fn> }>;

beforeEach(() => {
  opened = [];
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
    // A reconnect announces itself here and waits for the answer.
    if (String(url).endsWith('/viewer/ice-servers')) return new Response('{}', { status: 200 });
    if (!String(url).endsWith('/desktop-ws/connect/exchange')) return new Promise<Response>(() => {});
    return new Response(
      JSON.stringify({ accessToken: 'tok', expiresInSeconds: 900, hostname: 'PC-1', osType: 'windows', ...extra }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }));
  mocks.connectWebRTC.mockImplementation(async (_auth, deps) => {
    const control = new FakeChannel();
    const close = vi.fn();
    opened.push({ control, drop: () => deps.onDisconnected(), close });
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
      close,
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
  return attached(0);
}

/** The control channel of the nth session, once the viewer listens on it. */
async function attached(n: number) {
  // act() renders when it ends, so every look at the channel comes after one of its own.
  await vi.waitFor(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(opened[n]?.control.sent.map((m) => m.type)).toContain('list_sessions');
  });
  return opened[n]!.control;
}

const types = (control: FakeChannel) => control.sent.map((m) => m.type);
const pickerButtons = () =>
  container.querySelectorAll<HTMLButtonElement>('button[title*="1920x1080"], button[title*="2560x1440"]');
/** The numbers on the highlighted buttons. */
const highlighted = () =>
  [...pickerButtons()].filter((b) => b.className.includes('bg-accent/20')).map((b) => b.textContent);

/** Connects, lists both displays and moves the session to display 2. */
async function connectOnDisplay2() {
  const control = await connect({});
  act(() => control.receive({ type: 'monitors', monitors: DISPLAYS }));
  act(() => control.receive({ type: 'monitor_switched', index: 1 }));
  expect(highlighted()).toEqual(['2']);
  return control;
}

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

describe('DesktopViewer display picker across WebRTC sessions (#15083)', () => {
  it('highlights display 1 on the first connect and follows monitor_switched', async () => {
    const control = await connect({});
    act(() => control.receive({ type: 'monitors', monitors: DISPLAYS }));
    expect(highlighted()).toEqual(['1']);
    act(() => control.receive({ type: 'monitor_switched', index: 1 }));
    expect(highlighted()).toEqual(['2']);
  });

  it('starts over after an automatic reconnect and fills from the new channel', async () => {
    await connectOnDisplay2();

    act(() => opened[0]!.drop());
    const control = await attached(1);
    expect(pickerButtons()).toHaveLength(0);
    expect(types(control)).toContain('list_monitors');
    // The earlier display is not selected again on the operator's behalf.
    expect(types(control)).not.toContain('switch_monitor');

    act(() => control.receive({ type: 'monitors', monitors: DISPLAYS }));
    expect(highlighted()).toEqual(['1']);
    act(() => control.receive({ type: 'monitor_switched', index: 1 }));
    expect(highlighted()).toEqual(['2']);
  });

  it.each([
    ['monitors', { type: 'monitors', monitors: DISPLAYS }, []],
    ['monitor_switched', { type: 'monitor_switched', index: 1 }, ['1']],
  ])('ignores a late %s message from the old channel', async (type, late, expected) => {
    const old = await connectOnDisplay2();

    // Inside one act() React does not render, so the old channel's listener is still attached
    // after the viewer has adopted the new session: the gap a late message can arrive in.
    await act(async () => {
      opened[0]!.drop();
      await vi.waitFor(() => expect(opened).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const before = old.sent.length;
      old.receive(late);
      // The old listener did run: it still asks for a keyframe after a switch.
      if (type === 'monitor_switched') expect(old.sent.length).toBe(before + 1);
    });
    const control = await attached(1);
    if (type === 'monitor_switched') act(() => control.receive({ type: 'monitors', monitors: DISPLAYS }));
    expect(highlighted()).toEqual(expected);
    expect(pickerButtons()).toHaveLength(type === 'monitors' ? 0 : 2);
  });

  it('starts over on a user-session switch', async () => {
    const old = await connectOnDisplay2();
    act(() => old.receive({
      type: 'sessions',
      sessions: [
        { sessionId: 1, username: 'one', state: 'active', type: 'console' },
        { sessionId: 2, username: 'two', state: 'active', type: 'rdp' },
      ],
    }));

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Session"]')!;
    act(() => {
      select.value = '2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const control = await attached(1);
    expect(pickerButtons()).toHaveLength(0);
    act(() => control.receive({ type: 'monitors', monitors: DISPLAYS }));
    expect(highlighted()).toEqual(['1']);
  });
});

describe('DesktopViewer session switch to a disconnected session (#2160)', () => {
  /** Connects, reports session 2 with `state` and asks for it, as a stale list would. */
  async function switchTo2(state: string | undefined) {
    const control = await connect({});
    act(() => control.receive({
      type: 'sessions',
      sessions: [
        { sessionId: 1, username: 'one', state: 'active', type: 'console' },
        { sessionId: 2, username: 'two', state, type: 'rdp' },
      ],
    }));
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Session"]')!;
    await act(async () => {
      select.value = '2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('keeps the current connection', async () => {
    await switchTo2('disconnected');
    expect(opened).toHaveLength(1);
    expect(opened[0]!.close).not.toHaveBeenCalled();
  });

  it('still switches when the agent reports no state', async () => {
    await switchTo2(undefined);
    await attached(1);
    expect(opened[0]!.close).toHaveBeenCalled();
    expect(mocks.connectWebRTC.mock.calls[1]![1].targetSessionId).toBe(2);
  });
});
