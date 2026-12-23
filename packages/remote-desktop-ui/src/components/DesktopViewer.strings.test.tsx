import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_URL, connected, deepLink, fakeHost, press, renderViewer, stubWebRTC,
} from '../__tests__/viewerHarness';
import type { ConnectionInput } from '../connectionInput';

// Other texts on the same host, for example after a change of the language (#12357).

const mocks = vi.hoisted(() => ({
  connectWebRTC: vi.fn(),
  rfbs: [] as Array<EventTarget & { disconnect: ReturnType<typeof vi.fn> }>,
  closed: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: async () => ({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' }),
  exchangeVncConnectCode: async () => VNC_EXCHANGE,
  createDesktopWsTicket: async (apiUrl: string) => ({ ticket: 't', apiUrl }),
  endDesktopSession: mocks.closed,
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
/** noVNC itself: the wrapper around it is the real one. */
vi.mock('../novnc', () => ({
  RFB: class extends EventTarget {
    disconnect = vi.fn();
    constructor() { super(); mocks.rfbs.push(this); }
  },
}));

import { FakeSocket } from '../__tests__/fakeSocket';
import { DEFAULT_ROUTES, SESSION_ENDED, VNC_EXCHANGE, type Reply } from '../__tests__/viewerApi';
import DesktopViewer from './DesktopViewer';

let routes: Record<string, Reply>;

beforeEach(() => {
  vi.useFakeTimers();
  mocks.connectWebRTC.mockReset();
  mocks.closed.mockReset().mockResolvedValue('ended');
  mocks.rfbs.length = 0;
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  FakeSocket.all = [];
  routes = DEFAULT_ROUTES;
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const { status = 200, body = {} } = routes[Object.keys(routes).find((k) => url.includes(k))!] ?? {};
    return new Response(JSON.stringify(body), { status });
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const realSetTimeout = globalThis.setTimeout;
async function until(done: () => boolean) {
  for (let i = 0; i < 400 && !done(); i++) await act(async () => { await new Promise((r) => { realSetTimeout(r, 5); }); });
  if (!done()) throw new Error('This state was never reached');
}

const GERMAN = {
  moreOptions: 'Weitere Optionen', inputRefused: 'Eingaben kommen nicht an.', inputNotDelivered: 'Nicht zugestellt.',
  sessionEndedTitle: 'Sitzung beendet', endedAgentMoved: 'Verbindung unterbrochen.', reconnecting: 'Neu verbinden ...',
  vncConnectionLost: 'Verbindung verloren', endedRevoked: 'Zugriff entzogen.',
};

async function open(connection: ConnectionInput) {
  const fake = fakeHost({ kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } });
  const view = await renderViewer(DesktopViewer, { connection, host: fake.host });
  await advance(0);
  /** The host object stays the one it was; only its texts are new. */
  const speak = async (strings: Record<string, string>) => {
    fake.host.strings = strings;
    await view.rerender();
    await advance(5_000);
  };
  return { ...view, ...fake, speak };
}

const TRANSPORTS = {
  WebRTC: async () => {
    const peers = stubWebRTC(mocks.connectWebRTC);
    const s = await open(deepLink());
    await connected(peers[0]);
    return {
      ...s,
      expectUntouched: () => {
        expect(peers).toHaveLength(1);
        expect(peers[0].close).not.toHaveBeenCalled();
      },
      ends: async () => {
        await act(async () => { peers[0].input.readyState = 'closed'; press(s.video(), 'a'); });
        expect(screen.getByText(GERMAN.inputNotDelivered)).toBeTruthy();
        await act(async () => { peers[0].callbacks.onDisconnected(); });
        return GERMAN.reconnecting;
      },
    };
  },
  WebSocket: async () => {
    mocks.connectWebRTC.mockResolvedValue(null);
    const s = await open(deepLink());
    const socket = FakeSocket.all[0];
    const message = (body: object) => act(async () => { socket.receive(JSON.stringify(body)); });
    await act(async () => { socket.open(); });
    await message({ type: 'connected', device: { hostname: 'PC-1', osType: 'windows' } });
    return {
      ...s,
      expectUntouched: () => {
        expect(FakeSocket.all).toHaveLength(1);
        expect(socket.close).not.toHaveBeenCalled();
      },
      ends: async () => {
        await message({ type: 'notice', code: 'INPUT_OVERFLOW' });
        expect(screen.getByText(GERMAN.inputRefused)).toBeTruthy();
        await message({ type: 'error', code: 'AGENT_MOVED' });
        expect(document.body.textContent).toContain(GERMAN.endedAgentMoved);
        return GERMAN.sessionEndedTitle;
      },
    };
  },
  VNC: async () => {
    const s = await open({ kind: 'deepLink', params: { mode: 'vnc', tunnelId: 'tun-1', deviceId: 'd1', apiUrl: API_URL, code: 'c' } });
    await until(() => mocks.rfbs.length > 0);
    const [rfb] = mocks.rfbs;
    const fire = (type: string, detail: unknown) => act(async () => { rfb.dispatchEvent(new CustomEvent(type, { detail })); });
    await fire('connect', {});
    return {
      ...s,
      expectUntouched: () => {
        expect(mocks.rfbs).toHaveLength(1);
        expect(rfb.disconnect).not.toHaveBeenCalled();
        expect(FakeSocket.all).toHaveLength(1);
      },
      // The wrapper made this text with the strings it was given when it connected.
      ends: async () => {
        await fire('disconnect', { clean: false });
        return new RegExp(GERMAN.vncConnectionLost);
      },
    };
  },
};

describe.each(Object.entries(TRANSPORTS))('other texts on the same host over %s', (_name, connect) => {
  it('change the screen, also what comes later, and leave the session alone', async () => {
    const s = await connect();
    expect(screen.getByTitle('More options')).toBeTruthy();
    const sessionCalls = () => [
      vi.mocked(s.host.registerSession), vi.mocked(s.host.registerDevice), vi.mocked(s.host.unregisterSession),
    ].map((call) => call.mock.calls.length);
    const before = sessionCalls();

    await s.speak(GERMAN);
    expect(screen.queryByTitle('More options')).toBeNull();
    expect(screen.getByTitle(GERMAN.moreOptions)).toBeTruthy();
    s.expectUntouched();
    await s.speak({ ...GERMAN, moreOptions: 'Mehr' });
    expect(screen.getByTitle('Mehr')).toBeTruthy();
    s.expectUntouched();
    expect(sessionCalls()).toEqual(before);
    expect(mocks.closed).not.toHaveBeenCalled();
    expect(s.onError).not.toHaveBeenCalled();
    expect(s.onDisconnect).not.toHaveBeenCalled();

    expect(screen.getByText(await s.ends())).toBeTruthy();
  });
});

it('an open menu, a choice and the session renewal survive the change', async () => {
  const peers = stubWebRTC(mocks.connectWebRTC);
  const s = await open(deepLink());
  await connected(peers[0]);
  await act(async () => { fireEvent.click(screen.getByTitle('More options')); });
  await act(async () => { fireEvent.click(screen.getByTestId('view-scaling-actual')); });
  await s.speak(GERMAN);
  if (!screen.queryByTestId('view-scaling-actual')) await act(async () => { fireEvent.click(screen.getByTitle(GERMAN.moreOptions)); });
  expect(screen.getByTestId('view-scaling-actual').getAttribute('aria-checked')).toBe('true');

  // The renewal that began before the change says in the new words why the session is over.
  routes = { ...DEFAULT_ROUTES, 'viewer/lease/renew': { ...SESSION_ENDED, status: 403 } };
  await advance(30_000);
  expect(document.body.textContent).toContain(GERMAN.endedRevoked);
});
