import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authorized, connected, deepLink, fakeHost, nextSessionId, renderViewer, stubWebRTC, type FakePeer, type Log,
} from '../__tests__/viewerHarness';

// Behaviour of the reconnect limit, the switch between WebRTC and VNC, and the
// error card, driven through the rendered component.

const mocks = vi.hoisted(() => ({
  exchangeDesktop: vi.fn(),
  exchangeVnc: vi.fn(),
  endDesktopSession: vi.fn(),
  connectWebRTC: vi.fn(),
  connectWebSocket: vi.fn(),
  connectVnc: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
  exchangeVncConnectCode: mocks.exchangeVnc,
  endDesktopSession: mocks.endDesktopSession,
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
vi.mock('../transports/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/websocket')>()),
  connectWebSocket: mocks.connectWebSocket,
}));
vi.mock('../transports/vnc', () => ({ connectVnc: mocks.connectVnc }));

import DesktopViewer from './DesktopViewer';

let log: Log;

beforeEach(() => {
  log = [];
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.endDesktopSession.mockImplementation(async (_url, _token, id) => { log.push(`end ${id}`); return 'ended'; });
  mocks.connectWebSocket.mockResolvedValue(null);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NATIVE = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;

type Reply = { status?: number; body?: unknown };
type Route = Reply | Promise<Reply> | (() => Reply | Promise<Reply>);
/** Answers requests by a part of their URL and logs them; anything else is refused with 500. */
function serve(routes: Record<string, Route>) {
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+\/api\/v1/, '');
    log.push(`${init?.method ?? 'GET'} ${path}`);
    const key = Object.keys(routes).find((k) => path.includes(k));
    const route = key === undefined ? { status: 500 } : routes[key];
    const { status = 200, body = {} } = await (typeof route === 'function' ? route() : route);
    return new Response(JSON.stringify(body), { status });
  });
}
const requests = (part: string) => log.filter((l) => l.includes(part));
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function desktop(osType: 'macos' | 'windows', hostOverrides: Parameters<typeof fakeHost>[0] = NATIVE) {
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'desktop-token', hostname: 'PC-1', osType });
  const peers = stubWebRTC(mocks.connectWebRTC, log);
  const { host, closeWindow } = fakeHost(hostOverrides);
  const track = vi.fn();
  host.sessionEnd.track = (auth) => { track(auth); return auth; };
  const sessionId = nextSessionId();
  const view = await renderViewer(DesktopViewer, { connection: deepLink(sessionId), host });
  await connected(peers[0]);
  log.length = 0;
  return { ...view, peers, host, track, closeWindow, sessionId };
}

describe('one outage has one limit (#15056)', () => {
  const drop = (peer: FakePeer) => act(async () => { peer.callbacks.onDisconnected(); });
  /** Every offer is answered; its peer fails 19 s later. */
  async function blockedNetwork(peers: FakePeer[], seconds: number) {
    const failAt = new Map<FakePeer, number>();
    for (let s = 0; s < seconds; s++) {
      for (const peer of peers.slice(1)) {
        if (!failAt.has(peer)) failAt.set(peer, s + 19);
        if (failAt.get(peer) === s) await act(async () => { peer.callbacks.onFailed(); });
      }
      await wait(1000);
    }
  }

  it('ends after 30 s although every offer is answered, and says what to do', async () => {
    vi.useFakeTimers();
    const { peers } = await desktop('windows');
    serve({});
    await drop(peers[0]);
    await blockedNetwork(peers, 29);
    expect(screen.getByText('Reconnecting...')).toBeTruthy();
    expect(screen.getByText(/\(1s remaining\)|\(2s remaining\)|\(3s remaining\)/)).toBeTruthy();
    // An offer waits for its peer: the 3 s retry tick does not replace it.
    expect(peers).toHaveLength(3);

    await blockedNetwork(peers, 4);
    expect(screen.queryByText('Reconnecting...')).toBeNull();
    expect(screen.getByText('Session Ended')).toBeTruthy();
    expect(screen.getByText(/could not be restored within 30 seconds.*Breeze dashboard/)).toBeTruthy();
    expect(peers[2].close).toHaveBeenCalled();

    const offers = peers.length;
    await wait(220_000);
    expect(peers).toHaveLength(offers);
    // A peer that comes up after the limit does not bring the session back.
    await act(async () => { peers[2].callbacks.onConnected(); });
    expect(screen.getByText('Session Ended')).toBeTruthy();
  });

  it('a Mac changes to VNC at the limit', async () => {
    vi.useFakeTimers();
    const { peers } = await desktop('macos');
    serve({ 'downgrade-to-vnc': new Promise(() => {}) });
    await drop(peers[0]);
    await blockedNetwork(peers, 29);
    expect(requests('downgrade-to-vnc')).toHaveLength(0);
    await blockedNetwork(peers, 4);
    expect(requests('downgrade-to-vnc')).toHaveLength(1);
  });

  it('a connected peer ends the outage, and the next outage has a full limit', async () => {
    vi.useFakeTimers();
    const { peers } = await desktop('windows');
    serve({});
    await drop(peers[0]);
    await wait(20_000);
    await act(async () => { peers[1].callbacks.onConnected(); });
    expect(screen.queryByText('Reconnecting...')).toBeNull();
    await wait(60_000);
    expect(peers).toHaveLength(2);
    expect(peers[1].close).not.toHaveBeenCalled();

    await drop(peers[1]);
    await wait(25_000);
    expect(screen.getByText('Reconnecting...')).toBeTruthy();
  });

  it('ends an attempt that is still waiting for its answer at the limit', async () => {
    vi.useFakeTimers();
    const { peers } = await desktop('windows');
    serve({});
    mocks.connectWebRTC.mockReturnValue(new Promise(() => {}));
    await drop(peers[0]);
    await wait(33_000);
    expect(screen.getByText('Session Ended')).toBeTruthy();
  });

  it('time spent waiting for the person at the device does not count', async () => {
    vi.useFakeTimers();
    const { peers } = await desktop('windows');
    serve({});
    let answer!: () => void;
    const stubbed = mocks.connectWebRTC.getMockImplementation()!;
    mocks.connectWebRTC.mockImplementationOnce(async (auth, callbacks) => {
      callbacks.onAwaitingUserApproval();
      await new Promise<void>((r) => { answer = r; });
      return stubbed(auth, callbacks);
    });
    await drop(peers[0]);
    await wait(50_000);
    expect(screen.getByText('Reconnecting...')).toBeTruthy();
    await act(async () => { answer(); });
    await wait(10_000);
    expect(peers[1].close).not.toHaveBeenCalled();
    await act(async () => { peers[1].callbacks.onConnected(); });
    expect(screen.queryByText('Reconnecting...')).toBeNull();
  });

  it('a browser host has the same limit and never asks for VNC', async () => {
    vi.useFakeTimers();
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    await renderViewer(DesktopViewer, { connection: { ...authorized(), osType: 'macos' }, host: fakeHost().host });
    await connected(peers[0]);
    serve({});
    await drop(peers[0]);
    await blockedNetwork(peers, 33);
    expect(screen.getByText('Session Ended')).toBeTruthy();
    expect(requests('downgrade-to-vnc')).toHaveLength(0);
  });
});
