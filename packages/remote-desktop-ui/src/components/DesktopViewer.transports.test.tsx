import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_URL, authorized, connected, deepLink, fakeHost, fakeLifecycle, nextSessionId, press, renderViewer, stubWebRTC, type FakePeer, type Log,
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

import { FakeSocket } from '../__tests__/fakeSocket';
import {
  AGENT_NOT_CONNECTED, DEFAULT_ROUTES, DEVICE_OFFLINE, DOWNGRADE_FAILED, DOWNGRADE_POLICY, GRANT_VNC, GRANT_WEBRTC, ICE_SERVERS,
  SESSION_ENDED, UPGRADE_CLOSED, UPGRADE_FAILED, VNC_EXCHANGE, desktopAccess, sessionRow, type Reply,
} from '../__tests__/viewerApi';
import DesktopViewer from './DesktopViewer';

let log: Log;

beforeEach(() => {
  log = [];
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.endDesktopSession.mockImplementation(async (_url, _token, id) => { log.push(`end ${id}`); return 'ended'; });
  mocks.connectWebSocket.mockResolvedValue(null);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NATIVE = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;

type Route = Reply | Promise<Reply> | (() => Reply | Promise<Reply>);
/** Answers requests by a part of their URL as the API does, and logs them. `routes` go before the defaults. */
function serve(routes: Record<string, Route>) {
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+\/api\/v1/, '');
    log.push(`${init?.method ?? 'GET'} ${path}`);
    const all: Record<string, Route> = { ...routes, ...DEFAULT_ROUTES, ...routes };
    const key = Object.keys(all).find((k) => path.includes(k));
    if (key === undefined) throw new Error(`No answer for ${path}`);
    const route = all[key];
    const { status = 200, body = {} } = await (typeof route === 'function' ? route() : route);
    return new Response(JSON.stringify(body), { status });
  });
}
const requests = (part: string) => log.filter((l) => l.includes(part));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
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

type VncDeps = Parameters<typeof import('../transports/vnc').connectVnc>[1];

/** noVNC reports its own close as a clean disconnect, as the real wrapper does. */
function stubVnc() {
  const sessions: Array<{ url: string; deps: VncDeps; close: ReturnType<typeof vi.fn>; setViewOnly: ReturnType<typeof vi.fn> }> = [];
  mocks.connectVnc.mockImplementation(async (info: { wsUrl: string }, deps: VncDeps) => {
    const close = vi.fn(() => { log.push('vnc close'); deps.onStatus('disconnected'); });
    const session = { url: info.wsUrl, deps, close, setViewOnly: vi.fn() };
    sessions.push(session);
    return { kind: 'vnc', close, setViewOnly: session.setViewOnly, setScaling: vi.fn(), clipboard: null };
  });
  return sessions;
}

/** A Mac opened over VNC: the viewer holds a tunnel and its token, no desktop session. */
async function vnc(hostOverrides: Parameters<typeof fakeHost>[0] = NATIVE) {
  mocks.exchangeVnc.mockResolvedValue(VNC_EXCHANGE);
  const sessions = stubVnc();
  const peers = stubWebRTC(mocks.connectWebRTC, log);
  const { host, closeWindow } = fakeHost(hostOverrides);
  const track = vi.fn();
  host.sessionEnd.track = (auth) => { track(auth); if (auth) log.push(`track ${auth.sessionId || 'tunnel'}`); return auth; };
  const view = await renderViewer(DesktopViewer, {
    connection: { kind: 'deepLink', params: { mode: 'vnc', tunnelId: 'tun-1', deviceId: 'd1', apiUrl: API_URL, code: 'c' } },
    host,
  });
  await act(async () => { await vi.waitFor(() => expect(sessions).toHaveLength(1)); });
  await act(async () => { sessions[0].deps.onStatus('connected'); });
  log.length = 0;
  return { ...view, sessions, peers, host, track, closeWindow };
}

async function pick(name: 'WebRTC' | 'VNC') {
  await act(async () => { fireEvent.click(screen.getByTitle('Switch transport')); });
  await act(async () => { const options = screen.getAllByText(name); fireEvent.click(options[options.length - 1]); });
}
/** The granted tunnel is opened and, once the server has taken it up, closed: that ends it. */
function expectTunnelEnded(wsUrl = GRANT_VNC.body.wsUrl) {
  const sockets = FakeSocket.all.filter((w) => w.url === wsUrl);
  expect(sockets).toHaveLength(1);
  sockets[0].open();
  sockets[0].receive('{"type":"connected","tunnelId":"tun-2"}');
  expect(sockets[0].close).toHaveBeenCalledTimes(1);
}
const LOGIN_WINDOW = { type: 'desktop_state', state: 'loginwindow' };
/** What the server and the peers saw, without the polls. */
const steps = () => log.filter((l) => !/desktop-access|revocation-lease|lease|control:/.test(l));

function pending() {
  let resolve!: (r: Reply) => void;
  const promise = new Promise<Reply>((r) => { resolve = r; });
  return { promise, answer: async (r: Reply) => { await act(async () => { resolve(r); }); await settle(); } };
}

describe('a switch gets the new session before it closes the old one (#14990)', () => {
  it('VNC to WebRTC: upgrade, adopt, then close the tunnel', async () => {
    const s = await vnc();
    serve({ 'upgrade-to-webrtc': GRANT_WEBRTC });
    await pick('WebRTC');
    await settle();
    expect(steps()).toEqual(['POST /vnc-viewer/upgrade-to-webrtc', 'track desk-2', 'vnc close', 'DELETE /tunnels/tun-1']);
    expect(s.peers).toHaveLength(1);
    expect(mocks.connectWebRTC.mock.calls[0][0]).toMatchObject({ sessionId: 'desk-2', accessToken: 'desk-2-token' });
    const del = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'DELETE')!;
    expect(JSON.stringify(del[1])).toContain('vnc-token');
  });

  it('closing the old VNC does not start a reconnect under the new session', async () => {
    const s = await vnc();
    serve({ 'upgrade-to-webrtc': GRANT_WEBRTC });
    vi.useFakeTimers();
    await pick('WebRTC');
    await wait(100);
    await act(async () => { s.peers[0].callbacks.onConnected(); });
    await wait(60_000);
    expect(s.peers).toHaveLength(1);
    expect(s.peers[0].close).not.toHaveBeenCalled();
    expect(screen.queryByText('Reconnecting...')).toBeNull();
  });

  it('WebRTC to VNC: downgrade, adopt, then end and close the desktop session', async () => {
    const s = await desktop('macos');
    const sessions = stubVnc();
    serve({ 'downgrade-to-vnc': GRANT_VNC });
    await pick('VNC');
    await settle();
    expect(steps()).toEqual(['POST /vnc-viewer/downgrade-to-vnc', `end ${s.sessionId}`, 'close']);
    expect(mocks.endDesktopSession.mock.calls[0].slice(1, 3)).toEqual(['desktop-token', s.sessionId]);
    expect(sessions.map((v) => v.url)).toEqual([GRANT_VNC.body.wsUrl]);
    expect(s.track).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: '', accessToken: 'tun-2-token' }));
  });

  it('sound that was on stops with the switch to VNC and comes back with WebRTC (#12354)', async () => {
    const s = await desktop('macos');
    stubVnc();
    const sound = () => ({ muted: true, srcObject: { getTracks: () => [] } as unknown, pause: vi.fn(), play: vi.fn(async () => {}) });
    const arrives = (i: number, el: ReturnType<typeof sound>) => act(async () => {
      s.peers[i].callbacks.onAudioTrack(el as unknown as HTMLAudioElement);
    });
    const entry = () => {
      if (!screen.queryByText('Session options')) fireEvent.click(screen.getByTitle('More options'));
      return screen.queryByText('Remote audio')?.closest('button') ?? null;
    };
    const first = sound();
    await arrives(0, first);
    const item = entry()!;
    await act(async () => { fireEvent.click(item); });
    expect(first.muted).toBe(false);

    serve({ 'downgrade-to-vnc': GRANT_VNC, 'upgrade-to-webrtc': GRANT_WEBRTC });
    await pick('VNC');
    await settle();
    expect(first.pause).toHaveBeenCalled();
    expect(first.srcObject).toBeNull();
    expect(entry()).toBeNull();

    await pick('WebRTC');
    await settle();
    await connected(s.peers[1]);
    const second = sound();
    await arrives(1, second);
    expect(entry()!.getAttribute('aria-checked')).toBe('true');
    expect(second.muted).toBe(false);
    expect(s.peers[1].control.sent).toContainEqual({ type: 'toggle_audio', value: 1 });
  });

  it.each([
    ['Session closed', UPGRADE_CLOSED],
    ['Failed to create desktop session', UPGRADE_FAILED],
  ])('VNC to WebRTC refused (%s): VNC stays connected and usable', async (text, refusal) => {
    const s = await vnc();
    serve({ 'upgrade-to-webrtc': refusal });
    await pick('WebRTC');
    await settle();
    expect(s.sessions[0].close).not.toHaveBeenCalled();
    expect(requests('DELETE')).toHaveLength(0);
    expect(requests('track')).toHaveLength(0);
    expect(s.peers).toHaveLength(0);
    expect(screen.queryByText('Connection Error')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(text);

    // A second try is a real one, and its success clears the notice.
    serve({ 'upgrade-to-webrtc': GRANT_WEBRTC });
    await pick('WebRTC');
    await settle();
    expect(s.peers).toHaveLength(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('WebRTC to VNC refused: the desktop session stays connected and takes input', async () => {
    const s = await desktop('macos');
    s.track.mockClear();
    serve({ 'downgrade-to-vnc': DOWNGRADE_POLICY });
    await pick('VNC');
    await settle();
    expect(s.peers[0].close).not.toHaveBeenCalled();
    expect(mocks.endDesktopSession).not.toHaveBeenCalled();
    expect(s.track).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('VNC relay is disabled by configuration policy');
    press(s.video(), 'a');
    expect(s.peers[0].input.sent).toHaveLength(1);
  });

  it('a granted WebRTC session that does not come up is retried under its own id', async () => {
    const s = await vnc();
    serve({ 'upgrade-to-webrtc': GRANT_WEBRTC });
    mocks.connectWebRTC.mockResolvedValue(null);
    await pick('WebRTC');
    await settle();
    expect(screen.getByText('Connection Error')).toBeTruthy();
    expect(s.sessions[0].close).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByText('Retry')); });
    expect(mocks.connectWebRTC.mock.calls.map(([auth]) => auth.sessionId)).toEqual(['desk-2', 'desk-2']);
  });

  it('a granted tunnel that does not come up never leads to an offer without a session id', async () => {
    const s = await desktop('macos');
    mocks.connectVnc.mockRejectedValue(new Error('no VNC here'));
    serve({ 'downgrade-to-vnc': GRANT_VNC });
    await pick('VNC');
    await settle();
    expect(s.peers[0].close).toHaveBeenCalledTimes(1);
    expectTunnelEnded();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.getByText(/VNC connect failed\. Start the session again from the Breeze dashboard/)).toBeTruthy();
    await settle();
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
    expect(requests('desktop-ws//')).toHaveLength(0);
    expect(mocks.connectWebSocket).not.toHaveBeenCalled();
  });

  it('view-only stays on in both directions', async () => {
    const s = await desktop('macos');
    const sessions = stubVnc();
    await act(async () => { fireEvent.click(screen.getByTitle('More options')); });
    await act(async () => { fireEvent.click(screen.getByText(/^View only/i)); });
    expect(screen.getByTestId('view-only-indicator')).toBeTruthy();
    serve({ 'downgrade-to-vnc': GRANT_VNC, 'upgrade-to-webrtc': GRANT_WEBRTC });
    await pick('VNC');
    await settle();
    expect(sessions[0].setViewOnly).toHaveBeenLastCalledWith(true);
    await act(async () => { sessions[0].deps.onStatus('connected'); });
    await pick('WebRTC');
    await settle();
    await connected(s.peers[1]);
    press(s.video(), 'a');
    expect(s.peers[1].input.sent).toEqual([]);
    expect(screen.getByTestId('view-only-indicator')).toBeTruthy();
  });

  describe('while the request is under way', () => {
    it.each(['closes', 'unmounts'] as const)('the window %s, VNC to WebRTC: both sessions are ended', async (how) => {
      const s = await vnc();
      const grant = pending();
      serve({ 'upgrade-to-webrtc': grant.promise });
      await pick('WebRTC');
      expect(s.sessions[0].close).not.toHaveBeenCalled();
      if (how === 'closes') await s.closeWindow(); else await s.unmount();
      await grant.answer(GRANT_WEBRTC);
      expect(requests('end desk-2')).toHaveLength(1);
      expect(requests('track')).toHaveLength(0);
      expect(s.peers).toHaveLength(0);
      if (how === 'closes') await s.unmount();
      expect(s.sessions[0].close).toHaveBeenCalledTimes(1);
    });

    it.each(['closes', 'unmounts'] as const)('the window %s, WebRTC to VNC: both sessions are closed', async (how) => {
      const s = await desktop('macos');
      const grant = pending();
      serve({ 'downgrade-to-vnc': grant.promise });
      await pick('VNC');
      s.track.mockClear();
      if (how === 'closes') await s.closeWindow(); else await s.unmount();
      await grant.answer(GRANT_VNC);
      expectTunnelEnded();
      expect(mocks.connectVnc).not.toHaveBeenCalled();
      // The native close hook still holds the old session.
      expect(s.track).not.toHaveBeenCalled();
      if (how === 'closes') await s.unmount();
      expect(s.peers[0].close).toHaveBeenCalledTimes(1);
    });

    it('a window reused for another device is left alone', async () => {
      const s = await vnc();
      const grant = pending();
      serve({ 'upgrade-to-webrtc': grant.promise });
      await pick('WebRTC');
      mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-9', osType: 'windows' });
      await s.rerender({ connection: deepLink() });
      await connected(s.peers[0]);
      s.track.mockClear();
      await grant.answer(GRANT_WEBRTC);
      expect(requests('end desk-2')).toHaveLength(1);
      expect(s.track).not.toHaveBeenCalled();
      expect(s.peers).toHaveLength(1);
      expect(s.peers[0].close).not.toHaveBeenCalled();
      expect(screen.queryByText(/Switching to/)).toBeNull();
    });

    it('the old connection drops and the switch is refused: it reconnects', async () => {
      const s = await desktop('macos');
      const grant = pending();
      serve({ 'downgrade-to-vnc': grant.promise });
      await pick('VNC');
      await act(async () => { s.peers[0].callbacks.onDisconnected(); });
      expect(s.peers).toHaveLength(1);
      await grant.answer(AGENT_NOT_CONNECTED);
      expect(screen.getByText('Reconnecting...')).toBeTruthy();
      expect(s.peers).toHaveLength(2);
    });

    it('a switch refused during an outage goes on with the same limit', async () => {
      const s = await desktop('macos');
      serve({ 'downgrade-to-vnc': AGENT_NOT_CONNECTED });
      vi.useFakeTimers();
      await act(async () => { s.peers[0].callbacks.onDisconnected(); });
      await wait(20_000);
      await pick('VNC');
      await wait(100);
      expect(screen.getByText('Reconnecting...')).toBeTruthy();
      log.length = 0;
      await wait(14_000);
      expect(screen.queryByText('Reconnecting...')).toBeNull();
      // The operator's own choice is less than a minute old: no automatic change.
      expect(requests('downgrade')).toHaveLength(0);
    });
  });

  it('the limit is reached and VNC is refused: one card with both reasons', async () => {
    const s = await desktop('macos');
    serve({ 'downgrade-to-vnc': DOWNGRADE_POLICY });
    mocks.connectWebRTC.mockResolvedValue(null);
    vi.useFakeTimers();
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    await wait(40_000);
    expect(requests('downgrade')).toHaveLength(1);
    expect(screen.getByText('Connection Error')).toBeTruthy();
    expect(screen.getByText(/could not be restored within 30 seconds.*VNC relay is disabled by configuration policy/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('the peer fails while VNC is being refused at the limit: no reconnect behind the card', async () => {
    const s = await desktop('macos');
    let refuse!: (r: Reply) => void;
    serve({ 'downgrade-to-vnc': new Promise<Reply>((r) => { refuse = r; }) });
    vi.useFakeTimers();
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    await wait(33_000);
    expect(requests('downgrade')).toHaveLength(1);
    await act(async () => { s.peers[1].callbacks.onFailed(); });
    await act(async () => { refuse(DOWNGRADE_FAILED); await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByText('Connection Error')).toBeTruthy();
    const offers = s.peers.length;
    await wait(40_000);
    expect(s.peers).toHaveLength(offers);
    expect(requests('downgrade')).toHaveLength(1);
    expect(screen.getByText('Connection Error')).toBeTruthy();
  });

  it('the old session connects again while VNC is being refused: it stays', async () => {
    const s = await desktop('macos');
    const grant = pending();
    serve({ 'downgrade-to-vnc': grant.promise });
    vi.useFakeTimers();
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    await wait(33_000);
    expect(requests('downgrade')).toHaveLength(1);
    await act(async () => { s.peers[1].callbacks.onConnected(); });
    vi.useRealTimers();
    await grant.answer(DOWNGRADE_FAILED);
    expect(s.peers[1].close).not.toHaveBeenCalled();
    expect(screen.queryByText('Connection Error')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Failed to create tunnel');
  });

  it('a request nobody answers ends, and a grant after that is closed', async () => {
    const s = await desktop('macos');
    const grant = pending();
    serve({ 'downgrade-to-vnc': grant.promise });
    vi.useFakeTimers();
    await pick('VNC');
    expect(screen.getByText(/Switching to VNC/)).toBeTruthy();
    await wait(31_000);
    expect(screen.queryByText(/Switching to VNC/)).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('did not answer');
    vi.useRealTimers();
    await grant.answer(GRANT_VNC);
    expectTunnelEnded();
    expect(mocks.connectVnc).not.toHaveBeenCalled();
    expect(s.peers[0].close).not.toHaveBeenCalled();
  });

  it('the session ends while the request is under way: the card stays, the grant is closed', async () => {
    const s = await desktop('macos');
    const grant = pending();
    serve({ 'downgrade-to-vnc': grant.promise });
    await pick('VNC');
    await act(async () => { s.peers[0].control.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' }); });
    expect(screen.queryByText(/Switching to/)).toBeNull();
    await grant.answer(GRANT_VNC);
    expect(screen.getByText('Session ended')).toBeTruthy();
    expectTunnelEnded();
    expect(mocks.connectVnc).not.toHaveBeenCalled();
  });

  it('a browser host without VNC never asks for a switch', async () => {
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    await renderViewer(DesktopViewer, { connection: { ...authorized(), osType: 'macos' }, host: fakeHost().host });
    await connected(peers[0]);
    serve({});
    await act(async () => { peers[0].control.receive(LOGIN_WINDOW); });
    expect(log.filter((l) => l.startsWith('POST'))).toEqual([]);
    expect(peers[0].close).not.toHaveBeenCalled();
  });
});

describe('the login window hands a Mac off to VNC (#15058)', () => {
  it('the drop after the message: one switch, no reconnect', async () => {
    const s = await desktop('macos');
    const sessions = stubVnc();
    const grant = pending();
    serve({ 'downgrade-to-vnc': grant.promise, 'ice-servers': SESSION_ENDED, 'viewer/session': SESSION_ENDED });
    await act(async () => { s.peers[0].control.receive(LOGIN_WINDOW); });
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    await act(async () => { s.peers[0].callbacks.onFailed(); });
    await grant.answer(GRANT_VNC);
    expect(requests('downgrade')).toHaveLength(1);
    expect(requests('ice-servers')).toHaveLength(0);
    expect(sessions).toHaveLength(1);
    expect(s.peers).toHaveLength(1);
    await act(async () => { sessions[0].deps.onStatus('connected'); });
    expect(screen.queryByText('Reconnecting...')).toBeNull();
    expect(screen.queryByText('Session ended')).toBeNull();
  });

  it('the drop before the message: the reconnect stops and the switch goes on', async () => {
    const s = await desktop('macos');
    const sessions = stubVnc();
    const mark = pending();
    serve({ 'downgrade-to-vnc': GRANT_VNC, 'ice-servers': mark.promise });
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    expect(screen.getByText('Reconnecting...')).toBeTruthy();
    // The old channel still delivers what was sent before the drop.
    await act(async () => { s.peers[0].control.receive(LOGIN_WINDOW); });
    await mark.answer(ICE_SERVERS);
    expect(requests('downgrade')).toHaveLength(1);
    expect(sessions).toHaveLength(1);
    await act(async () => { sessions[0].deps.onStatus('connected'); });
    expect(s.peers).toHaveLength(1);
    expect(screen.queryByText('Reconnecting...')).toBeNull();
  });

  it('VNC is refused after the drop: the reconnect goes on within the limit it had', async () => {
    const s = await desktop('macos');
    const grant = pending();
    serve({ 'downgrade-to-vnc': grant.promise });
    mocks.connectWebRTC.mockResolvedValue(null);
    vi.useFakeTimers();
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    await wait(10_000);
    await act(async () => { s.peers[0].control.receive(LOGIN_WINDOW); });
    await act(async () => { grant.answer(AGENT_NOT_CONNECTED); await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByText('Reconnecting...')).toBeTruthy();
    expect(requests('downgrade')).toHaveLength(1);
    await wait(24_000);
    // The limit, not a second full one: VNC is asked once more.
    expect(requests('downgrade')).toHaveLength(2);
  });

  it('the login prompt of VNC is not taken down by a late message', async () => {
    const s = await desktop('macos');
    const sessions = stubVnc();
    serve({ 'downgrade-to-vnc': GRANT_VNC });
    await act(async () => { s.peers[0].control.receive(LOGIN_WINDOW); });
    await settle();
    await act(async () => { sessions[0].deps.onCredentialsRequired!(true, vi.fn()); });
    await act(async () => { s.peers[0].control.receive(LOGIN_WINDOW); });
    expect(document.querySelector('input[type="password"]')).toBeTruthy();
    expect(requests('downgrade')).toHaveLength(1);
  });

  it('a manual choice still blocks it for a minute', async () => {
    const s = await desktop('macos');
    serve({ 'downgrade-to-vnc': DOWNGRADE_FAILED });
    await pick('VNC');
    await settle();
    await act(async () => { s.peers[0].control.receive(LOGIN_WINDOW); });
    expect(requests('downgrade')).toHaveLength(1);
  });
});

describe('a tunnel of the first connection that is not used', () => {
  const open = (over = {}) => renderViewer(DesktopViewer, {
    connection: { kind: 'deepLink', params: { mode: 'vnc', tunnelId: 'tun-1', deviceId: 'd1', apiUrl: API_URL, code: 'c' } },
    host: fakeHost({ ...NATIVE, ...over }).host,
  });

  it('is ended when VNC cannot be started', async () => {
    mocks.exchangeVnc.mockResolvedValue(VNC_EXCHANGE);
    mocks.connectVnc.mockRejectedValue(new Error('no VNC here'));
    serve({});
    await open();
    await settle();
    expectTunnelEnded(VNC_EXCHANGE.wsUrl);
  });

  it('is ended when the viewer was torn down before the code was exchanged', async () => {
    let exchanged!: (e: typeof VNC_EXCHANGE) => void;
    mocks.exchangeVnc.mockReturnValue(new Promise((r) => { exchanged = r; }));
    serve({});
    const { lifecycle, emit } = fakeLifecycle();
    await open({ lifecycle });
    await emit({ kind: 'signed-out' });
    await act(async () => { exchanged(VNC_EXCHANGE); });
    await settle();
    expect(mocks.connectVnc).not.toHaveBeenCalled();
    expectTunnelEnded(VNC_EXCHANGE.wsUrl);
  });
});

describe('going back from VNC to WebRTC by itself (#14990)', () => {
  type Mode = 'user_session' | 'login_window';
  /** What the device record says: the agent's last heartbeat, so it can be a minute old. */
  let mode: Mode;
  const routes = { 'downgrade-to-vnc': GRANT_VNC, 'upgrade-to-webrtc': GRANT_WEBRTC, 'desktop-access': () => desktopAccess(mode) };
  beforeEach(() => { mode = 'user_session'; });

  async function atTheLoginWindow() {
    const s = await desktop('macos');
    const sessions = stubVnc();
    serve(routes);
    vi.useFakeTimers();
    await act(async () => { s.peers[0].control.receive(LOGIN_WINDOW); });
    await wait(10);
    await act(async () => { sessions[0].deps.onStatus('connected'); });
    return { ...s, sessions };
  }

  it('login window: an old "user_session" does not end VNC', async () => {
    const s = await atTheLoginWindow();
    await wait(90_000);
    expect(requests('desktop-access').length).toBeGreaterThan(10);
    expect(requests('upgrade')).toHaveLength(0);
    expect(s.sessions[0].close).not.toHaveBeenCalled();
    expect(s.peers).toHaveLength(1);
  });

  it('login window: a user who signs in while the poll looks on brings WebRTC back', async () => {
    const s = await atTheLoginWindow();
    await wait(5_000);
    mode = 'login_window';
    await wait(5_000);
    expect(requests('upgrade')).toHaveLength(0);
    mode = 'user_session';
    await wait(5_000);
    expect(requests('upgrade')).toHaveLength(1);
    expect(s.peers).toHaveLength(2);
  });

  it.each([
    ['a user is signed in from the start', ['user_session']],
    ['a user signs in later', ['login_window', 'user_session']],
  ] as Array<[string, Mode[]]>)('after the reconnect limit only the person goes back: %s', async (_name, modes) => {
    const s = await desktop('macos');
    const sessions = stubVnc();
    serve(routes);
    mocks.connectWebRTC.mockResolvedValue(null);
    vi.useFakeTimers();
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    await wait(33_000);
    expect(sessions).toHaveLength(1);
    mode = modes[0];
    await act(async () => { sessions[0].deps.onStatus('connected'); });
    for (mode of modes) await wait(70_000);
    expect(requests('upgrade')).toHaveLength(0);
    expect(sessions[0].close).not.toHaveBeenCalled();

    stubWebRTC(mocks.connectWebRTC, log);
    await pick('WebRTC');
    await wait(10);
    expect(requests('upgrade')).toHaveLength(1);
  });

  it('VNC refused at the limit does not hold back a later return from the login window', async () => {
    const s = await desktop('macos');
    serve({ ...routes, 'downgrade-to-vnc': AGENT_NOT_CONNECTED });
    mocks.connectWebRTC.mockResolvedValue(null);
    vi.useFakeTimers();
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    await wait(33_000);
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    await act(async () => { fireEvent.click(screen.getByText('Retry')); });
    await wait(10);
    await act(async () => { peers[0].callbacks.onConnected(); });
    const sessions = stubVnc();
    serve(routes);
    mode = 'login_window';
    await act(async () => { peers[0].control.receive(LOGIN_WINDOW); });
    await wait(10);
    await act(async () => { sessions[0].deps.onStatus('connected'); });
    await wait(3_000);
    mode = 'user_session';
    await wait(3_000);
    expect(requests('upgrade')).toHaveLength(1);
  });

  it('a viewer opened over VNC goes to WebRTC at the first answer, as before', async () => {
    mocks.exchangeVnc.mockResolvedValue(VNC_EXCHANGE);
    const sessions = stubVnc();
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    serve(routes);
    await renderViewer(DesktopViewer, {
      connection: { kind: 'deepLink', params: { mode: 'vnc', tunnelId: 'tun-1', deviceId: 'd1', apiUrl: API_URL, code: 'c' } },
      host: fakeHost(NATIVE).host,
    });
    await act(async () => { await vi.waitFor(() => expect(sessions).toHaveLength(1)); });
    await act(async () => { sessions[0].deps.onStatus('connected'); });
    await settle();
    expect(requests('upgrade')).toHaveLength(1);
    expect(peers).toHaveLength(1);
  });
});

describe('Retry is offered only while it can work (#15057)', () => {
  const LIVE = sessionRow('active');
  const OVER = 'The device refused. The session has ended. Start it again from the Breeze dashboard.';

  async function failed(session: Reply, connection = deepLink(), hostOverrides: Parameters<typeof fakeHost>[0] = NATIVE) {
    mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'desktop-token', hostname: 'PC-1', osType: 'windows' });
    mocks.connectWebRTC.mockRejectedValue(new Error('The device refused'));
    serve({ 'viewer/session': session });
    const view = await renderViewer(DesktopViewer, { connection, host: fakeHost(hostOverrides).host });
    await act(async () => { await vi.waitFor(() => expect(screen.getByText(/The device refused/)).toBeTruthy()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    return view;
  }
  const retry = () => screen.queryByText('Retry');
  beforeEach(() => { vi.useFakeTimers(); });

  it('before the end Retry is there and reconnects the session', async () => {
    await failed(LIVE);
    await wait(5_000);
    expect(screen.getByText('Connection Error')).toBeTruthy();
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(retry()!); });
    await wait(10);
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['refused', SESSION_ENDED],
    ['ended with a reason', sessionRow('disconnected', 'revoked:idle_timeout')],
    ['denied', sessionRow('denied', 'user_denied')],
    ['failed', sessionRow('failed', 'capture failed')],
  ] as Array<[string, Reply]>)('after the end (%s) the card says to start again, without Retry', async (_name, reply) => {
    await failed(LIVE);
    expect(retry()).toBeTruthy();
    serve({ 'viewer/session': reply });
    await wait(2_500);
    expect(retry()).toBeNull();
    expect(screen.getByText('Session ended')).toBeTruthy();
    expect(screen.getByText(OVER)).toBeTruthy();
    log.length = 0;
    await wait(60_000);
    expect(requests('viewer/')).toHaveLength(0);
  });

  it('keeps Retry when the answer says nothing about the session', async () => {
    await failed(DEVICE_OFFLINE);
    await wait(5_000);
    expect(retry()).toBeTruthy();
    vi.mocked(fetch).mockRejectedValue(new Error('offline'));
    await wait(30_000);
    expect(retry()).toBeTruthy();
  });

  it('only reads: it never marks a reconnect, and it slows down', async () => {
    await failed(LIVE);
    log.length = 0;
    await wait(60_000);
    expect(requests('ice-servers')).toHaveLength(0);
    log.length = 0;
    await wait(60_000);
    expect(requests('viewer/session').length).toBeLessThanOrEqual(7);
  });

  it('stops when the viewer is gone', async () => {
    const view = await failed(LIVE);
    await view.unmount();
    log.length = 0;
    await wait(20_000);
    expect(requests('viewer/session')).toHaveLength(0);
  });

  it('a browser host does not ask and keeps its card', async () => {
    await failed(SESSION_ENDED, authorized() as never, { transports: { websocketFallback: false, vncSwitch: false } });
    await wait(10_000);
    expect(requests('viewer/session')).toHaveLength(0);
    expect(retry()).toBeTruthy();
  });
});

describe('a refused macOS name or password (#15022)', () => {
  const password = () => document.querySelector<HTMLInputElement>('input[type="password"]');

  async function signIn(session: { deps: VncDeps }) {
    const submit = vi.fn();
    await act(async () => { session.deps.onCredentialsRequired(true, submit); });
    await act(async () => { fireEvent.change(screen.getByPlaceholderText('macOS username'), { target: { value: 'olive' } }); });
    await act(async () => { fireEvent.change(password()!, { target: { value: 'pw' } }); });
    await act(async () => { fireEvent.click(screen.getByText('Connect')); });
    return submit;
  }

  // Not what a viewer token gets today (the 401 below): for a new tunnel that is given.
  it('a new tunnel is given: asks again on it and says why', async () => {
    const s = await vnc();
    serve({ '/ws-ticket': { body: { ticket: 'tick' } }, '/tunnels': { status: 201, body: { id: 'tun-9' } } });
    const submit = await signIn(s.sessions[0]);
    expect(submit).toHaveBeenCalledWith({ username: 'olive', password: 'pw' });
    expect(screen.queryByText(/not accepted/)).toBeNull();
    await act(async () => { s.sessions[0].deps.onCredentialsRejected(); });
    await act(async () => { await vi.waitFor(() => expect(s.sessions).toHaveLength(2)); });
    expect(s.sessions[1].url).toContain('tun-9');
    await act(async () => { s.sessions[1].deps.onCredentialsRequired(true, vi.fn()); });
    expect(screen.getByRole('alert').textContent).toContain('name or password was not accepted');
    expect(password()!.value).toBe('');

    // Accepted now; a later prompt starts clean.
    await act(async () => { s.sessions[1].deps.onStatus('connected'); });
    await act(async () => { s.sessions[1].deps.onCredentialsRequired(true, vi.fn()); });
    expect(screen.queryByText(/not accepted/)).toBeNull();
  });

  it('no new tunnel for this viewer token (401): one request, and the card says why', async () => {
    const s = await vnc();
    serve({});
    await signIn(s.sessions[0]);
    vi.useFakeTimers();
    await act(async () => { s.sessions[0].deps.onCredentialsRejected(); });
    await wait(35_000);
    expect(log.filter((l) => l === 'POST /tunnels')).toHaveLength(1);
    expect(screen.getByText('Session ended')).toBeTruthy();
    expect(screen.getByText(/name or password was not accepted.*dashboard/)).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('a dropped connection stops at the 401 and says what to do', async () => {
    const s = await vnc();
    serve({});
    vi.useFakeTimers();
    await act(async () => { s.sessions[0].deps.onStatus('disconnected'); });
    await wait(35_000);
    expect(log.filter((l) => l === 'POST /tunnels')).toHaveLength(1);
    expect(screen.getByText('Session ended')).toBeTruthy();
    expect(screen.getByText(/dashboard/)).toBeTruthy();
    expect(screen.queryByText(/not accepted/)).toBeNull();
  });

  it('a request for a tunnel that gets no answer is tried again', async () => {
    const s = await vnc();
    serve({ '/tunnels': () => Promise.reject(new TypeError('Failed to fetch')) });
    vi.useFakeTimers();
    await act(async () => { s.sessions[0].deps.onStatus('disconnected'); });
    await wait(10_000);
    expect(log.filter((l) => l === 'POST /tunnels').length).toBeGreaterThan(2);
  });

  describe('before the first connection', () => {
    async function open() {
      mocks.exchangeVnc.mockResolvedValue(VNC_EXCHANGE);
      const sessions = stubVnc();
      await renderViewer(DesktopViewer, {
        connection: { kind: 'deepLink', params: { mode: 'vnc', tunnelId: 'tun-1', deviceId: 'd1', apiUrl: API_URL, code: 'c' } },
        host: fakeHost(NATIVE).host,
      });
      await act(async () => { await vi.waitFor(() => expect(sessions).toHaveLength(1)); });
      return sessions[0];
    }

    it('a refused connection: no Retry, and the card says to start again', async () => {
      const session = await open();
      await act(async () => { session.deps.onStatus('error'); });
      expect(screen.getByText('Connection Error')).toBeTruthy();
      expect(screen.queryByText('Retry')).toBeNull();
      expect(screen.queryByText(/Retry to reconnect/)).toBeNull();
      expect(screen.getByText(/refused before it opened.*Breeze dashboard/)).toBeTruthy();
      expect(screen.getByText('Close')).toBeTruthy();
    });

    it('a security error keeps its own text', async () => {
      const session = await open();
      await act(async () => {
        session.deps.onError('Security type not supported: unsupported security type');
        session.deps.onStatus('error');
      });
      expect(screen.getByText(/^Security type not supported: unsupported security type\. .*Breeze dashboard/)).toBeTruthy();
      expect(screen.queryByText('Retry')).toBeNull();
    });

    it('a drop right after the login was sent points at the login', async () => {
      const session = await open();
      await signIn(session);
      await act(async () => { session.deps.onStatus('error'); session.deps.onError('Connection lost unexpectedly'); });
      expect(screen.getByText(/closed while signing in.*Breeze dashboard/)).toBeTruthy();
      expect(screen.queryByText('Retry')).toBeNull();
    });
  });
});

describe('one outage has one limit (#15056)', () => {
  it('a consent prompt of the first connection does not hold up a later outage', async () => {
    mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'desktop-token', hostname: 'PC-1', osType: 'windows' });
    // Asked, never answered: the viewer falls back to the WebSocket.
    mocks.connectWebRTC.mockImplementation(async (_auth: unknown, hooks: { onAwaitingUserApproval: () => void }) => {
      hooks.onAwaitingUserApproval();
      return null;
    });
    let ws!: { onConnected: (i: object) => void; onDisconnected: () => void };
    mocks.connectWebSocket.mockImplementation(async (_auth: unknown, deps: typeof ws) => { ws = deps; return { close: vi.fn() }; });
    serve({});
    await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
    await act(async () => { ws.onConnected({ hostname: 'PC-1', osType: 'windows' }); });
    mocks.connectWebSocket.mockRejectedValue(new Error('offline'));
    vi.useFakeTimers();
    await act(async () => { ws.onDisconnected(); });
    await wait(40_000);
    expect(screen.queryByText('Reconnecting...')).toBeNull();
    expect(screen.getByText(/could not be restored within 30 seconds/)).toBeTruthy();
  });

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
