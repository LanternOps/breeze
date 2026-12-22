import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, act as reactAct } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeChannel, authorized, connected, deepLink, fakeHost, fakeLifecycle, inputTypes, nextSessionId, press, renderViewer, stubWebRTC,
  type Log,
} from '../__tests__/viewerHarness';

const mocks = vi.hoisted(() => ({
  exchangeDesktop: vi.fn(),
  endDesktopSession: vi.fn(),
  connectWebRTC: vi.fn(),
  connectWebSocket: vi.fn(),
  connectVnc: vi.fn(),
  captureFramePng: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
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
vi.mock('../screenshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../screenshot')>()),
  captureFramePng: mocks.captureFramePng,
}));
vi.mock('../transports/vnc', () => ({ connectVnc: mocks.connectVnc }));

import DesktopViewer from './DesktopViewer';

let log: Log;

beforeEach(() => {
  log = [];
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
  mocks.endDesktopSession.mockImplementation(async () => { log.push('end'); return 'ended'; });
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

describe('connection input (#12358)', () => {
  it('authorized connection never calls exchangeDesktopConnectCode', async () => {
    const peers = stubWebRTC(mocks.connectWebRTC);
    const connection = authorized();
    const track = vi.fn();
    const { host } = fakeHost();
    host.sessionEnd.track = (auth) => { track(auth); return auth; };
    await renderViewer(DesktopViewer, { connection, host });
    await connected(peers[0]);

    expect(mocks.exchangeDesktop).not.toHaveBeenCalled();
    const auth = { ...connection.auth, deviceId: 'd1' };
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
    expect(mocks.connectWebRTC.mock.calls[0][0]).toEqual(auth);
    expect(track).toHaveBeenLastCalledWith(auth);
    expect(host.setTitle).toHaveBeenCalledWith('PC-1');
    expect(host.registerSession).toHaveBeenCalledWith(connection.auth.sessionId);
    expect(host.registerDevice).toHaveBeenCalledWith('d1');
  });

  it('authorized connection passes its target session to the transport', async () => {
    stubWebRTC(mocks.connectWebRTC);
    await renderViewer(DesktopViewer, { connection: { ...authorized(), targetSessionId: 3 }, host: fakeHost().host });
    expect(mocks.connectWebRTC.mock.calls[0][1].targetSessionId).toBe(3);
  });

  it.each([
    ['deepLink', () => {
      const { params } = deepLink();
      return () => ({ kind: 'deepLink' as const, params });
    }],
    ['authorized', () => {
      const { auth, deviceId } = authorized();
      return () => ({ kind: 'authorized' as const, auth: { ...auth }, deviceId, hostname: 'PC-1' });
    }],
  ])('a new %s object per render re-runs no effect', async (_kind, make) => {
    const peers = stubWebRTC(mocks.connectWebRTC);
    const connection = make();
    const { lifecycle, unsubscribe } = fakeLifecycle();
    const { host } = fakeHost({ lifecycle });
    const view = await renderViewer(DesktopViewer, { connection: connection(), host });
    await connected(peers[0]);
    const prefReads = vi.mocked(host.prefs.get).mock.calls.length;
    for (let i = 0; i < 3; i++) await view.rerender({ connection: connection() });

    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
    expect(mocks.exchangeDesktop.mock.calls.length).toBeLessThanOrEqual(1);
    expect(peers[0].close).not.toHaveBeenCalled();
    expect(host.registerSession).toHaveBeenCalledTimes(1);
    expect(host.unregisterSession).not.toHaveBeenCalled();
    expect(host.onWindowClosing).toHaveBeenCalledTimes(1);
    expect(host.prefs.get).toHaveBeenCalledTimes(prefReads);
    expect(lifecycle.subscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(mocks.endDesktopSession).not.toHaveBeenCalled();
  });
});

describe('host transport policy (#12358)', () => {
  it('websocketFallback false: WebRTC failure shows the error, never opens a WebSocket', async () => {
    mocks.connectWebRTC.mockResolvedValue(null);
    const view = await renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost().host });

    expect(mocks.connectWebSocket).not.toHaveBeenCalled();
    expect(screen.getByText('Connection Error')).toBeTruthy();
    expect(view.onError).toHaveBeenCalledTimes(1);
    expect(screen.getByText(view.onError.mock.calls[0][0])).toBeTruthy();

    // Retry stays on WebRTC too.
    await act(async () => { fireEvent.click(screen.getByText('Retry')); });
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(2);
    expect(mocks.connectWebSocket).not.toHaveBeenCalled();
  });

  it('websocketFallback false: a browser with no WebRTC gets the error, not a WebSocket on Retry', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    await renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost().host });
    expect(screen.getByText('Connection Error')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Retry')); });
    expect(mocks.connectWebSocket).not.toHaveBeenCalled();
  });

  it('websocketFallback true: WebRTC failure falls back to the WebSocket (native parity)', async () => {
    mocks.connectWebRTC.mockResolvedValue(null);
    await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
    expect(mocks.connectWebSocket).toHaveBeenCalledTimes(1);
  });

  const macSession = async (transports: { websocketFallback: boolean; vncSwitch: boolean }) => {
    mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'MAC-1', osType: 'macos' });
    const peers = stubWebRTC(mocks.connectWebRTC);
    const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost({ transports }).host });
    await connected(peers[0]);
    return { ...view, peer: peers[0] };
  };
  const downgrades = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('downgrade-to-vnc')).length;

  it('vncSwitch false hides the switch control', async () => {
    await macSession({ websocketFallback: false, vncSwitch: false });
    expect(screen.queryByTitle('Switch transport')).toBeNull();
    expect(screen.getByText('WebRTC')).toBeTruthy();
  });

  it('vncSwitch true shows the switch control (native parity)', async () => {
    await macSession({ websocketFallback: true, vncSwitch: true });
    expect(screen.getByTitle('Switch transport')).toBeTruthy();
  });

  it.each([[false, 0], [true, 1]])('login window with vncSwitch %s starts %i VNC handoffs', async (vncSwitch, expected) => {
    const { peer } = await macSession({ websocketFallback: false, vncSwitch });
    await act(async () => { peer.control.receive({ type: 'desktop_state', state: 'loginwindow' }); });
    expect(downgrades()).toBe(expected);
    if (!vncSwitch) expect(peer.close).not.toHaveBeenCalled();
  });

  it('vncSwitch false: a reconnect that times out says so instead of handing off to VNC', async () => {
    vi.useFakeTimers();
    const { peer } = await macSession({ websocketFallback: false, vncSwitch: false });
    vi.mocked(fetch).mockRejectedValue(new Error('offline'));
    mocks.connectWebRTC.mockResolvedValue(null);
    await act(async () => { peer.callbacks.onDisconnected(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(downgrades()).toBe(0);
    expect(screen.getByText('Session Ended')).toBeTruthy();
  });
});

describe('lifecycle teardown (#12358)', () => {
  async function live(sessionId = nextSessionId()) {
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    const { lifecycle, emit, unsubscribe } = fakeLifecycle();
    const { host, closeWindow } = fakeHost({
      lifecycle,
      sessionEnd: { track: (auth) => auth, disarm: vi.fn(async () => { log.push('disarm'); }) },
    });
    const connection = authorized(sessionId);
    const view = await renderViewer(DesktopViewer, { connection, host });
    await connected(peers[0]);
    log.length = 0;
    return { ...view, connection, peers, peer: peers[0], host, emit, unsubscribe, closeWindow, sessionId };
  }

  it('lifecycle replaced: releases keys, closes the peer, calls endDesktopSession once, shows ended(replaced)', async () => {
    const s = await live();
    press(s.video(), 'a');
    fireEvent.mouseDown(s.video(), { button: 0 });
    await s.emit({ kind: 'replaced' });

    expect(log).toEqual(['input:key_down', 'input:mouse_down', 'input:key_up', 'input:mouse_up', 'end', 'disarm', 'close']);
    expect(mocks.endDesktopSession).toHaveBeenCalledWith(s.connection.auth.apiUrl, 'viewer-token', s.sessionId);
    expect(s.onEnded.mock.calls).toEqual([[{ kind: 'replaced' }]]);
    expect(screen.getByText('This session was opened in another tab.')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(s.host.unregisterSession).toHaveBeenCalledTimes(1);
    expect(s.onError).not.toHaveBeenCalled();
    expect(s.onDisconnect).not.toHaveBeenCalled();
  });

  it('lifecycle signed-out: same teardown, ended(signed-out)', async () => {
    const s = await live();
    press(s.video(), 'a');
    await s.emit({ kind: 'signed-out' });
    expect(log).toEqual(['input:key_down', 'input:key_up', 'end', 'disarm', 'close']);
    expect(s.onEnded.mock.calls).toEqual([[{ kind: 'signed-out' }]]);
    expect(screen.getByText('You signed out, so the session ended.')).toBeTruthy();
  });

  it('teardown disarms host.sessionEnd after its own End', async () => {
    const s = await live();
    let settleEnd!: () => void;
    mocks.endDesktopSession.mockImplementation(() => new Promise((r) => { settleEnd = () => r('ended'); }));
    await s.emit({ kind: 'signed-out' });
    expect(s.host.sessionEnd.disarm).not.toHaveBeenCalled();
    // The session is over for the operator at once, whatever the API does.
    expect(s.onEnded).toHaveBeenCalledTimes(1);
    await act(async () => { settleEnd(); });
    expect(vi.mocked(s.host.sessionEnd.disarm).mock.calls).toEqual([[s.sessionId]]);
    expect(s.peer.close).toHaveBeenCalledTimes(1);
  });

  it('stops the tracks, the audio and the clipboard', async () => {
    const s = await live();
    const stop = { video: vi.fn(), audio: vi.fn() };
    const video = s.video();
    Object.defineProperty(video, 'srcObject', { writable: true, value: { getTracks: () => [{ stop: stop.video }] } });
    const audio = { pause: vi.fn(), srcObject: { getTracks: () => [{ stop: stop.audio }] } };
    await act(async () => { s.peer.callbacks.onAudioTrack(audio as unknown as HTMLAudioElement); });

    // A remote copy is being processed when the session is torn down.
    press(video, 'a');
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    s.peer.clipboard.receive({ type: 'text', text: 'baseline' });
    s.peer.clipboard.receive({ type: 'text', text: 'remote secret' });
    await s.emit({ kind: 'signed-out' });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(stop.video).toHaveBeenCalled();
    expect(video.srcObject).toBeNull();
    expect(stop.audio).toHaveBeenCalled();
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.srcObject).toBeNull();
    expect(s.host.clipboard.writeText).not.toHaveBeenCalled();
    expect(s.peer.clipboard.readyState).toBe('closed');
  });

  it('the teardown runs once, whatever follows it', async () => {
    const s = await live();
    await s.emit({ kind: 'replaced' });
    await s.emit({ kind: 'signed-out' });
    await s.closeWindow();
    await s.unmount();
    expect(mocks.endDesktopSession).toHaveBeenCalledTimes(1);
    expect(s.host.sessionEnd.disarm).toHaveBeenCalledTimes(1);
    expect(s.peer.close).toHaveBeenCalledTimes(1);
    expect(s.onEnded).toHaveBeenCalledTimes(1);
    expect(s.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('a closing window first: tears down once', async () => {
    const s = await live();
    press(s.video(), 'a');
    await s.closeWindow();
    await s.emit({ kind: 'replaced' });
    await s.unmount();
    expect(log).toEqual(['input:key_down', 'input:key_up', 'end', 'disarm', 'close']);
    expect(s.onEnded).not.toHaveBeenCalled();
  });

  it('an unmount first: ends the session once, before closing the peer', async () => {
    const s = await live();
    press(s.video(), 'a');
    await s.unmount();
    expect(log).toEqual(['input:key_down', 'input:key_up', 'end', 'disarm', 'close']);
    expect(s.onEnded).not.toHaveBeenCalled();
    expect(s.onDisconnect).not.toHaveBeenCalled();
  });

  it('Disconnect first: ends once, and an unmount while End is in flight does not report late', async () => {
    const s = await live();
    let settleEnd!: () => void;
    mocks.endDesktopSession.mockImplementation(() => new Promise((r) => { settleEnd = () => r('ended'); }));
    vi.mocked(fetch).mockRejectedValue(new Error('offline'));
    mocks.connectWebRTC.mockReturnValue(new Promise(() => {}));
    await act(async () => { s.peer.callbacks.onDisconnected(); });
    await act(async () => { fireEvent.click(screen.getByText('Cancel')); });
    await s.emit({ kind: 'signed-out' });
    await s.unmount();
    await act(async () => { settleEnd(); });
    expect(mocks.endDesktopSession).toHaveBeenCalledTimes(1);
    expect(s.host.sessionEnd.disarm).toHaveBeenCalledTimes(1);
    expect(s.onEnded).not.toHaveBeenCalled();
    expect(s.onDisconnect).not.toHaveBeenCalled();
  });

  it('nothing reconnects, no timer survives and no input is sent after it', async () => {
    vi.useFakeTimers();
    const s = await live();
    await s.emit({ kind: 'replaced' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(vi.getTimerCount()).toBe(0);
    log.length = 0;
    await act(async () => {
      s.peer.callbacks.onDisconnected();
      s.peer.callbacks.onFailed();
      s.peer.callbacks.onClosed();
    });
    press(s.video(), 'b');
    fireEvent.mouseDown(s.video(), { button: 0 });
    fireEvent.wheel(s.video(), { deltaY: 200 });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
    expect(log).toEqual([]);
    expect(screen.getByText('This session was opened in another tab.')).toBeTruthy();
  });

  it('a teardown while the peer is negotiating closes it on arrival and shows no error', async () => {
    const { lifecycle, emit } = fakeLifecycle();
    const { host } = fakeHost({ lifecycle });
    let arrive!: (w: unknown) => void;
    mocks.connectWebRTC.mockReturnValue(new Promise((r) => { arrive = r; }));
    const view = await renderViewer(DesktopViewer, { connection: authorized(), host });
    await emit({ kind: 'signed-out' });
    const close = vi.fn();
    await act(async () => { arrive({ kind: 'webrtc', close }); });
    expect(close).toHaveBeenCalledTimes(1);
    expect(view.onError).not.toHaveBeenCalled();
    expect(screen.getByText('You signed out, so the session ended.')).toBeTruthy();
    expect(mocks.connectWebSocket).not.toHaveBeenCalled();
  });

  it('a new session in the same component starts live again', async () => {
    const s = await live();
    await s.emit({ kind: 'replaced' });
    await s.rerender({ connection: authorized() });
    expect(s.peers).toHaveLength(2);
    await connected(s.peers[1]);
    expect(screen.queryByText('This session was opened in another tab.')).toBeNull();
    press(s.video(), 'a');
    expect(inputTypes(s.peers[1])).toEqual(['key_down']);
    await s.emit({ kind: 'replaced' });
    expect(mocks.endDesktopSession).toHaveBeenCalledTimes(2);
  });

  it('a parent re-render with new callbacks neither revives an ended session nor drops a live one', async () => {
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    const { lifecycle, emit } = fakeLifecycle();
    const { host } = fakeHost({ lifecycle });
    const connection = authorized();
    const errors: string[] = [];
    // An inline callback per render, as a page may well pass.
    const element = (n: number) => (
      <DesktopViewer connection={connection} host={host} onDisconnect={() => {}} onError={() => { errors.push(`render ${n}`); }} />
    );
    const view = render(element(1));
    await act(async () => {});
    await connected(peers[0]);
    await act(async () => { view.rerender(element(2)); });
    expect(peers).toHaveLength(1);
    expect(peers[0].close).not.toHaveBeenCalled();
    // The newest callback is the one called.
    await act(async () => { peers[0].control.receive({ type: 'session_ending', reason: 'idle_timeout' }); });
    expect(errors).toEqual(['render 2']);

    await emit({ kind: 'signed-out' });
    await act(async () => { view.rerender(element(3)); });
    expect(peers).toHaveLength(1);
    expect(screen.getByText('You signed out, so the session ended.')).toBeTruthy();
  });

  it('a clipboard channel or audio track that arrives while End is in flight is closed, not used', async () => {
    const s = await live();
    mocks.endDesktopSession.mockReturnValue(new Promise(() => {}));
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    press(s.video(), 'a');
    await s.emit({ kind: 'signed-out' });
    const late = new FakeChannel('clipboard', log);
    const stop = vi.fn();
    const audio = { pause: vi.fn(), srcObject: { getTracks: () => [{ stop }] } };
    await act(async () => {
      s.peer.callbacks.onClipboardChannel(late as unknown as RTCDataChannel);
      s.peer.callbacks.onAudioTrack(audio as unknown as HTMLAudioElement);
      late.receive({ type: 'text', text: 'baseline' });
      late.receive({ type: 'text', text: 'remote secret' });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(late.readyState).toBe('closed');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(audio.srcObject).toBeNull();
    expect(s.host.clipboard.writeText).not.toHaveBeenCalled();
  });

  it.each([
    ['Copy screenshot', 'writeImage'],
    ['Save screenshot', 'saveScreenshot'],
  ] as const)('%s still capturing at the teardown writes nothing', async (label, sink) => {
    const s = await live();
    let captured!: (b: Blob) => void;
    mocks.captureFramePng.mockReturnValue(new Promise((r) => { captured = r; }));
    await act(async () => { fireEvent.click(screen.getByTitle('More options')); });
    await act(async () => { fireEvent.click(screen.getByText(new RegExp(label, 'i'))); });
    expect(mocks.captureFramePng).toHaveBeenCalledTimes(1);
    await s.emit({ kind: 'signed-out' });
    await act(async () => {
      captured({ arrayBuffer: async () => new ArrayBuffer(1) } as Blob);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(sink === 'writeImage' ? s.host.clipboard.writeImage : s.host.saveScreenshot).not.toHaveBeenCalled();
  });

  it('a VNC switch still being granted at the teardown closes the tunnel it was given', async () => {
    mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'MAC-1', osType: 'macos' });
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    const { lifecycle, emit } = fakeLifecycle();
    const track = vi.fn();
    const { host } = fakeHost({ lifecycle, transports: { websocketFallback: false, vncSwitch: true } });
    host.sessionEnd.track = (auth) => { track(auth); return auth; };
    const view = await renderViewer(DesktopViewer, { connection: deepLink(), host });
    await connected(peers[0]);
    let grant!: (r: unknown) => void;
    vi.mocked(fetch).mockImplementation((url) => (
      String(url).includes('downgrade-to-vnc') ? new Promise((r) => { grant = r as typeof grant; }) : new Promise(() => {})
    ));
    await act(async () => { peers[0].control.receive({ type: 'desktop_state', state: 'loginwindow' }); });
    await emit({ kind: 'signed-out' });
    track.mockClear();
    await act(async () => {
      grant({ ok: true, status: 200, headers: new Headers(), json: async () => ({ tunnelId: 't1', wsUrl: 'wss://x', accessToken: 'vnc-token' }) });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(track).not.toHaveBeenCalled();
    expect(mocks.connectVnc).not.toHaveBeenCalled();
    const closes = vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url).includes('t1') && init?.method === 'DELETE');
    expect(closes).toHaveLength(1);
    expect(JSON.stringify(closes[0][1])).toContain('vnc-token');
    expect(view.onError).not.toHaveBeenCalled();
    expect(screen.getByText('You signed out, so the session ended.')).toBeTruthy();
  });

  it("StrictMode's extra mount does not end the session it is about to use", async () => {
    const peers = stubWebRTC(mocks.connectWebRTC);
    const { lifecycle } = fakeLifecycle();
    const { host } = fakeHost({ lifecycle });
    const root = createRoot(document.createElement('div'));
    const connection = authorized();
    const noop = () => {};
    await reactAct(async () => {
      root.render(<StrictMode><DesktopViewer connection={connection} host={host} onDisconnect={noop} onError={noop} /></StrictMode>);
    });
    expect(peers).toHaveLength(2);
    expect(mocks.endDesktopSession).not.toHaveBeenCalled();
    await reactAct(async () => { root.unmount(); });
    expect(mocks.endDesktopSession).toHaveBeenCalledTimes(1);
  });
});

// The native viewer passes none of the new members.
describe('no lifecycle on the host (native parity, #12358)', () => {
  async function native() {
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    const { host, closeWindow } = fakeHost(NATIVE);
    const view = await renderViewer(DesktopViewer, { connection: deepLink(), host });
    await connected(peers[0]);
    log.length = 0;
    return { ...view, host, peer: peers[0], closeWindow };
  }

  it('no lifecycle on the host: nothing subscribes', async () => {
    const s = await native();
    expect('lifecycle' in s.host).toBe(false);
    press(s.video(), 'a');
    await s.unmount();
    // The unmount closes the peer at once and leaves End to the native close hook.
    expect(log).toEqual(['input:key_down', 'input:key_up', 'close']);
    expect(mocks.endDesktopSession).not.toHaveBeenCalled();
    expect(s.host.sessionEnd.disarm).not.toHaveBeenCalled();
    expect(s.onEnded).not.toHaveBeenCalled();
  });

  it('a closing window only stops the reconnect: the session stays up and input still flows', async () => {
    const s = await native();
    await s.closeWindow();
    expect(mocks.endDesktopSession).not.toHaveBeenCalled();
    expect(s.peer.close).not.toHaveBeenCalled();
    press(s.video(), 'a');
    expect(inputTypes(s.peer)).toEqual(['key_down']);
    await act(async () => { s.peer.callbacks.onDisconnected(); });
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
  });

  it('Disconnect sends End, disarms, closes the peer and then reports, in that order', async () => {
    const s = await native();
    s.onDisconnect.mockImplementation(() => { log.push('onDisconnect'); });
    vi.mocked(s.host.sessionEnd.disarm).mockImplementation(async () => { log.push('disarm'); });
    mocks.connectWebRTC.mockReturnValue(new Promise(() => {}));
    vi.mocked(fetch).mockRejectedValue(new Error('offline'));
    await act(async () => { s.peer.callbacks.onDisconnected(); });
    expect(log).toEqual(['close']);
    await act(async () => { fireEvent.click(screen.getByText('Cancel')); });
    expect(log).toEqual(['close', 'end', 'disarm', 'onDisconnect']);
    expect(s.host.unregisterSession).toHaveBeenCalledWith('disconnect');
  });
});
