import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authorized, connected, fakeHost, inputTypes, press, renderViewer, SIGN_IN_KEYS, stubWebRTC, typeKeys, type FakePeer,
} from '../__tests__/viewerHarness';
import type { PeerMediaContext, RemoteDesktopHost } from '../host';

// After a lost line the viewer comes back to the same user and the same screen,
// or says that it did not (#14905).

const mocks = vi.hoisted(() => ({ connectWebRTC: vi.fn(), connectVnc: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  createDesktopWsTicket: async (apiUrl: string) => ({ ticket: 't', apiUrl }),
  endDesktopSession: async () => 'ended',
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
vi.mock('../transports/vnc', () => ({ connectVnc: mocks.connectVnc }));

import { FakeSocket } from '../__tests__/fakeSocket';
import { DEFAULT_ROUTES, GRANT_VNC } from '../__tests__/viewerApi';
import { en } from '../strings/en';
import { formatViewerString, ENGLISH } from '../strings/types';
import { AgentSessionError, RelayRequiredError } from '../webrtc';
import DesktopViewer from './DesktopViewer';

beforeEach(() => {
  vi.useFakeTimers();
  mocks.connectWebRTC.mockReset();
  mocks.connectVnc.mockReset();
  for (const level of ['warn', 'log', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const routes: Record<string, { status?: number; body?: unknown }> = { 'downgrade-to-vnc': GRANT_VNC, ...(DEFAULT_ROUTES as object) };
    const route = Object.entries(routes).find(([part]) => String(url).includes(part))?.[1] ?? {};
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 });
  }));
});
afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NATIVE = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = (el: Element) => act(async () => { fireEvent.click(el); });

const session = (sessionId: number, username: string, more: object = {}) => (
  { sessionId, username, state: 'active', type: 'console', helperConnected: true, ...more }
);
const OLIVE = session(1, 'olive');
const MAX = session(2, 'max');
const realSetTimeout = globalThis.setTimeout;
const LEFT = { index: 0, name: 'Left', width: 1920, height: 1080, isPrimary: true };
const RIGHT = { index: 1, name: 'Right', width: 1280, height: 1024, isPrimary: false };

const receive = (peer: FakePeer, message: object) => act(async () => { peer.control.receive(message); });
const sessions = (peer: FakePeer, list: object[] = [OLIVE, MAX]) => receive(peer, { type: 'sessions', sessions: list });
const monitors = (peer: FakePeer, list: object[] = [LEFT, RIGHT]) => receive(peer, { type: 'monitors', monitors: list });
const switched = (peer: FakePeer, index: number) => receive(peer, { type: 'monitor_switched', index, width: 100, height: 100 });
const sent = (peer: FakePeer, type: string) => peer.control.sent.filter((m) => m.type === type);

const picker = () => screen.getByLabelText<HTMLSelectElement>(en.session);
const choose = (id: number) => act(async () => { fireEvent.change(picker(), { target: { value: String(id) } }); });
const card = () => screen.queryByTestId('user-away');
const warnings = () => within(screen.getByTestId('viewer-warnings')).queryAllByTestId('viewer-warning').map((w) => w.textContent);
const line = () => screen.getByTestId('input-notice').textContent || null;
const text = (key: 'userMissing' | 'userSilent' | 'switchRestored' | 'switchNotRestored', name: string) => formatViewerString(ENGLISH[key], { name });

async function viewer(over: Partial<RemoteDesktopHost> = {}, target?: number) {
  const peers = stubWebRTC(mocks.connectWebRTC);
  const { host } = fakeHost({ ...NATIVE, ...over });
  const connection = { ...authorized(), osType: 'windows', ...(target === undefined ? {} : { targetSessionId: target }) };
  const view = await renderViewer(DesktopViewer, { connection, host });
  await connected(peers[0]);
  /** The line is lost, and the next connection is up. */
  const lose = async () => {
    const before = peers.length;
    await act(async () => { peers[before - 1].callbacks.onDisconnected(); });
    await advance(0);
    expect(peers).toHaveLength(before + 1);
    await connected(peers[before]);
    return peers[before];
  };
  const asked = () => mocks.connectWebRTC.mock.calls.map(([, deps]) => deps.targetSessionId as number | undefined);
  return { ...view, peers, lose, asked };
}

/** The operator works in the session of max, on the second screen. */
async function withMax(over: Partial<RemoteDesktopHost> = {}) {
  const s = await viewer(over);
  await sessions(s.peers[0]);
  await choose(2);
  await connected(s.peers[1]);
  await sessions(s.peers[1]);
  return s;
}

const typeInto = async (s: { video(): Element }, key = 'a') => { await act(async () => { press(s.video(), key); }); };

describe('the user after a lost line', () => {
  it('asks for the chosen user again, also after the second loss, and input goes on', async () => {
    const s = await withMax();
    for (let i = 0; i < 2; i++) {
      const peer = await s.lose();
      await sessions(peer);
      await typeInto(s);
      expect(inputTypes(peer)).toContain('key_down');
      expect(picker().value).toBe('2');
      expect(card()).toBeNull();
    }
    expect(s.asked()).toEqual([undefined, 2, 2, 2]);
  });

  it('asks for the user of the link again', async () => {
    const s = await viewer({}, 2);
    await sessions(s.peers[0]);
    await s.lose();
    expect(s.asked()).toEqual([2, 2]);
  });

  it('sends nothing until the computer said who is there, and says why', async () => {
    const s = await withMax();
    const peer = await s.lose();
    await typeInto(s);
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    expect(inputTypes(peer)).toEqual([]);
    expect(line()).toBe(en.inputWaitsForUser);
    await sessions(peer);
    expect(line()).toBeNull();
    await typeInto(s, 'b');
    expect(inputTypes(peer)).toContain('key_down');
  });

  it('releases a key that was down when the line went, once the user is there', async () => {
    const s = await withMax();
    await typeInto(s);
    s.peers[1].input.readyState = 'closed';
    const peer = await s.lose();
    expect(inputTypes(peer)).toEqual([]);
    await sessions(peer);
    expect(peer.input.sent).toEqual([expect.objectContaining({ type: 'key_up', key: 'a' })]);
  });

  it('holds input, corrects the picker and says who is gone, until the operator accepts', async () => {
    const s = await withMax();
    const peer = await s.lose();
    await sessions(peer, [OLIVE, session(3, 'admin')]);
    expect(card()!.textContent).toContain(text('userMissing', 'max'));
    expect(card()!.getAttribute('role')).toBe('alert');
    expect(picker().value).toBe('');
    await typeInto(s);
    expect(inputTypes(peer)).toEqual([]);

    await click(screen.getByText(en.userAwayContinue));
    expect(card()).toBeNull();
    await typeInto(s, 'b');
    expect(inputTypes(peer)).toContain('key_down');
    await s.lose();
    expect(s.asked()).toEqual([undefined, 2, 2, undefined]);
  });

  it('asks again after the next loss when the operator only accepted the picture', async () => {
    const s = await withMax();
    await sessions(await s.lose(), [OLIVE]);
    await click(screen.getByText(en.userAwayContinue));
    for (let i = 0; i < 2; i++) {
      const peer = await s.lose();
      expect(card()!.textContent).toContain(en.userUnknown);
      await sessions(peer, [OLIVE]);
      await typeInto(s);
      expect(inputTypes(peer)).toEqual([]);
      await click(screen.getByText(en.userAwayContinue));
      await typeInto(s);
      expect(inputTypes(peer)).toContain('key_down');
    }
  });

  it('holds input on WebSocket, where no user can be asked for', async () => {
    mocks.connectWebRTC.mockResolvedValue(null);
    const view = await renderViewer(DesktopViewer, { connection: { ...authorized(), targetSessionId: 2 }, host: fakeHost(NATIVE).host });
    await advance(0);
    const [socket] = FakeSocket.all;
    await act(async () => { socket.open(); });
    await act(async () => { socket.receive(JSON.stringify({ type: 'connected', device: { hostname: 'PC-1', osType: 'windows' } })); });
    const input = () => socket.sent.filter((m) => m.type === 'input').length;
    const canvas = view.container.querySelector('canvas[tabindex]')!;
    await act(async () => { press(canvas, 'a'); });
    expect(card()).toBeTruthy();
    expect(input()).toBe(0);
    await click(screen.getByText(en.userAwayContinue));
    await act(async () => { press(canvas, 'a'); });
    expect(input()).toBeGreaterThan(0);
  });

  it('a name, Tab, a password and Enter answer no card about the user', async () => {
    const s = await withMax();
    s.video().focus();
    const picture = document.activeElement;
    for (const list of [[OLIVE], [OLIVE, session(2, 'admin')], null]) {
      const peer = await s.lose();
      await typeKeys('m', 'Tab');
      if (list) await sessions(peer, list);
      else await advance(5_100);
      expect(card()).toBeTruthy();
      await typeKeys(...SIGN_IN_KEYS);
      await advance(3_000);
      await typeKeys(...SIGN_IN_KEYS);
      expect(card()).toBeTruthy();
      expect(document.activeElement).toBe(picture);
      expect(inputTypes(peer)).toEqual([]);
    }
    expect(s.onDisconnect).not.toHaveBeenCalled();
  });

  it('does not copy the clipboard of somebody who is not confirmed, by itself or by a click', async () => {
    const { clipboard } = fakeHost().host;
    const writeText = vi.fn(async () => {});
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const s = await withMax({ clipboard: { ...clipboard, writeText } });
    const arrives = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0); await new Promise((r) => { realSetTimeout(r, 20); }); }); };
    const copy = async () => {
      await click(screen.getByTestId('clipboard-chip'));
      await click(screen.getByTestId('clipboard-copy-remote'));
      await arrives();
    };
    await act(async () => { press(s.video(), 'a'); fireEvent.keyDown(s.video(), { key: 'c', code: 'KeyC', ctrlKey: true }); });
    const peer = await s.lose();
    await act(async () => {
      peer.clipboard.receive({ type: 'status', hostToViewer: true, viewerToHost: true, chunked: true, suppressesBaseline: true });
      peer.clipboard.receive({ type: 'text', text: 'of somebody' });
    });
    await arrives();
    expect(writeText).not.toHaveBeenCalled();
    await copy();
    expect(writeText).not.toHaveBeenCalled();
    expect(line()).toBe(en.copyWaitsForUser);
    await sessions(peer);
    await copy();
    expect(writeText).toHaveBeenCalledWith('of somebody');
  });

  it('a paste from before the loss is not typed into the new connection, also beside a new one', async () => {
    const reads: Array<(text: string) => void> = [];
    const s = await withMax({ readPasteText: () => new Promise((r) => { reads.push(r); }) });
    await click(screen.getByText(en.pasteText));
    const peer = await s.lose();
    await sessions(peer);
    await click(screen.getByText(en.pasteText));
    await act(async () => { reads[0]('old'); });
    await advance(2_000);
    expect(JSON.stringify([...peer.control.sent, ...(peer.input as unknown as { sent: unknown[] }).sent])).not.toMatch(/old|"o"/);
  });

  it('gives the keyboard back to the picture after "Continue"', async () => {
    const s = await withMax();
    await sessions(await s.lose(), [OLIVE]);
    await click(screen.getByText(en.userAwayContinue));
    expect(document.activeElement).toBe(s.video());
  });

  it('holds input when the same number is somebody else now', async () => {
    const s = await withMax();
    const peer = await s.lose();
    await sessions(peer, [OLIVE, session(2, 'admin')]);
    expect(card()).toBeTruthy();
    await typeInto(s);
    expect(inputTypes(peer)).toEqual([]);
  });

  it('lets the operator choose another user instead', async () => {
    const s = await withMax();
    await sessions(await s.lose(), [OLIVE, session(3, 'admin')]);
    await choose(1);
    expect(s.asked()).toEqual([undefined, 2, 2, 1]);
    expect(card()).toBeNull();
    const peer = s.peers[3];
    await connected(peer);
    await sessions(peer, [OLIVE, session(3, 'admin')]);
    expect(picker().value).toBe('1');
    await typeInto(s);
    expect(inputTypes(peer)).toContain('key_down');
  });

  it('asks for the same user after a second loss while the card is there', async () => {
    const s = await withMax();
    await sessions(await s.lose(), [OLIVE]);
    const peer = await s.lose();
    expect(s.asked()).toEqual([undefined, 2, 2, 2]);
    await sessions(peer);
    expect(card()).toBeNull();
    expect(picker().value).toBe('2');
  });

  it('asks the operator when the computer does not say who is there, and a late list settles it', async () => {
    const s = await withMax();
    const peer = await s.lose();
    await advance(4_900);
    expect(card()).toBeNull();
    await advance(200);
    expect(card()!.textContent).toContain(text('userSilent', 'max'));
    await sessions(peer);
    expect(card()).toBeNull();
    await typeInto(s);
    expect(inputTypes(peer)).toContain('key_down');
  });

  it('does not take the list of the connection before for an answer', async () => {
    const s = await withMax();
    const old = s.peers[1];
    const peer = await s.lose();
    await sessions(old);
    await typeInto(s);
    expect(inputTypes(peer)).toEqual([]);
  });

  it('stops a paste that goes on into the next connection', async () => {
    const s = await withMax({ readPasteText: async () => 'x'.repeat(200) });
    await click(screen.getByText(en.pasteText));
    await advance(520);
    const peer = await s.lose();
    await sessions(peer);
    await advance(3_000);
    expect(inputTypes(peer).filter((type) => type === 'key_press')).toEqual([]);
    expect(warnings()).toContain(en.pasteStopped);
  });

  it('asks for nobody and holds nothing when no user was chosen', async () => {
    const s = await viewer();
    const peer = await s.lose();
    expect(s.asked()).toEqual([undefined, undefined]);
    await typeInto(s);
    expect(inputTypes(peer)).toContain('key_down');
  });

  it('a refusal names the user and the reason, and nobody is connected', async () => {
    const s = await withMax();
    mocks.connectWebRTC.mockRejectedValue(new AgentSessionError('E_AGENT no helper'));
    await act(async () => { s.peers[1].callbacks.onDisconnected(); });
    await advance(0);
    expect(screen.getByText(new RegExp('Could not go back to max: E_AGENT no helper'))).toBeTruthy();
    expect(s.onError).toHaveBeenCalledWith(expect.stringContaining('max'));
    expect(s.peers).toHaveLength(2);
    expect(s.asked()).toEqual([undefined, 2, 2]);
  });

  it('a refusal that has nothing to do with the user does not name one', async () => {
    const s = await withMax();
    mocks.connectWebRTC.mockRejectedValue(new RelayRequiredError());
    await act(async () => { s.peers[1].callbacks.onDisconnected(); });
    await advance(0);
    expect(screen.getByText(new RegExp(en.relayRequired))).toBeTruthy();
    expect(document.body.textContent).not.toContain('Could not go back');
  });

  it('a new session in the same window starts without the user of the last one', async () => {
    const s = await withMax();
    await s.rerender({ connection: { ...authorized(), osType: 'windows' } });
    await connected(s.peers[2]);
    await sessions(s.peers[2]);
    expect(s.asked()).toEqual([undefined, 2, undefined]);
    expect(picker().value).toBe('');
  });
});

describe('a change of the user that fails', () => {
  it('goes back to the user before, asks for that one after a loss too, and says it until it is closed', async () => {
    const s = await withMax();
    const stub = mocks.connectWebRTC.getMockImplementation()!;
    mocks.connectWebRTC.mockRejectedValueOnce(new Error('no')).mockImplementation(stub);
    await choose(1);
    await connected(s.peers[2]);
    await sessions(s.peers[2]);
    expect(s.asked()).toEqual([undefined, 2, 1, 2]);
    expect(picker().value).toBe('2');
    await advance(60_000);
    expect(warnings()).toEqual([text('switchRestored', 'olive')]);
    await s.lose();
    expect(s.asked().slice(-1)).toEqual([2]);
    await click(screen.getByLabelText(en.warningDismiss));
    expect(warnings()).toEqual([]);
  });

  it('says that it could not go back, and corrects that once it could', async () => {
    const s = await withMax();
    const stub = mocks.connectWebRTC.getMockImplementation()!;
    mocks.connectWebRTC.mockRejectedValue(new Error('no'));
    await choose(1);
    await advance(0);
    expect(warnings()).toEqual([text('switchNotRestored', 'olive')]);
    expect(screen.getByText(en.reconnecting)).toBeTruthy();
    mocks.connectWebRTC.mockImplementation(stub);
    await advance(3_000);
    await connected(s.peers[2]);
    expect(warnings()).toEqual([text('switchRestored', 'olive')]);
  });

  it('goes when the next change works', async () => {
    const s = await withMax();
    const stub = mocks.connectWebRTC.getMockImplementation()!;
    mocks.connectWebRTC.mockRejectedValueOnce(new Error('no')).mockImplementation(stub);
    await choose(1);
    await connected(s.peers[2]);
    await sessions(s.peers[2]);
    await choose(1);
    await connected(s.peers[3]);
    await sessions(s.peers[3]);
    expect(warnings()).toEqual([]);
    expect(picker().value).toBe('1');
  });
});

it('a change of the user that is still open does not reach into the next session of the window', async () => {
  const s = await withMax();
  const peers = mocks.connectWebRTC.getMockImplementation()!;
  let answer!: (value: null) => void;
  mocks.connectWebRTC.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
  await choose(1);
  mocks.connectWebRTC.mockImplementation(peers);
  await s.rerender({ connection: { ...authorized(), osType: 'windows' } });
  const attempts = mocks.connectWebRTC.mock.calls.length;
  await connected(s.peers[2]);
  await act(async () => { answer(null); });
  await advance(0);
  expect(mocks.connectWebRTC.mock.calls).toHaveLength(attempts);
  expect(screen.queryByText(/Switching to/)).toBeNull();
  await s.lose();
  expect(s.asked().slice(-1)).toEqual([undefined]);
});

describe('the screen after a lost line', () => {
  const onRight = async (over: Partial<RemoteDesktopHost> = {}) => {
    const s = await viewer(over);
    await monitors(s.peers[0]);
    await click(screen.getByTitle(/^Right/));
    await switched(s.peers[0], 1);
    return s;
  };
  const shown = () => screen.getAllByTitle(/1920x1080|1280x1024/).map((b) => b.getAttribute('aria-pressed'));

  it('is chosen again, also after the second loss', async () => {
    const s = await onRight();
    for (let i = 0; i < 2; i++) {
      const peer = await s.lose();
      await monitors(peer);
      expect(sent(peer, 'switch_monitor')).toEqual([{ type: 'switch_monitor', value: 1 }]);
      expect(shown()).toEqual(['true', 'false']);
      await switched(peer, 1);
      expect(shown()).toEqual(['false', 'true']);
      expect(warnings()).toEqual([]);
    }
  });

  it('closes input until its picture is there, on a host that shows the picture itself', async () => {
    const contexts: PeerMediaContext[] = [];
    const s = await onRight({ media: { attach: (given) => { contexts.push(given); return () => {}; } } });
    const peer = await s.lose();
    await act(async () => { peer.videoTrack(); });
    await monitors(peer);
    await act(async () => { contexts[contexts.length - 1].markFirstFrame(); });
    await typeInto(s);
    expect(inputTypes(peer)).toEqual([]);
  });

  it('that is gone: says so until it is closed', async () => {
    const s = await onRight();
    const peer = await s.lose();
    await monitors(peer, [LEFT]);
    expect(sent(peer, 'switch_monitor')).toEqual([]);
    await advance(60_000);
    expect(warnings()).toEqual([en.monitorGone]);
  });

  it('that the computer refuses: says so, and a click on a screen removes it', async () => {
    const s = await onRight();
    const peer = await s.lose();
    await monitors(peer);
    await switched(peer, 0);
    expect(warnings()).toEqual([en.monitorNotRestored]);
    await click(screen.getByTitle(/^Right/));
    expect(warnings()).toEqual([]);
  });

  it('that gets no answer: says so, and takes it back when it comes late', async () => {
    const s = await onRight();
    const peer = await s.lose();
    await monitors(peer);
    await advance(5_100);
    expect(warnings()).toEqual([en.monitorNotRestored]);
    await switched(peer, 1);
    expect(warnings()).toEqual([]);
  });

  it('is not asked for after the operator chose another one meanwhile', async () => {
    const s = await onRight();
    const peer = await s.lose();
    await monitors(peer);
    await click(screen.getByTitle(/^Left/));
    await switched(peer, 1);
    await switched(peer, 0);
    await advance(5_100);
    expect(warnings()).toEqual([]);
    const next = await s.lose();
    await monitors(next);
    expect(sent(next, 'switch_monitor')).toEqual([]);
  });
});

describe('the block of the remote keyboard and mouse', () => {
  const block = async (peer: FakePeer, blocked: boolean) => {
    if (!screen.queryByTestId('toggle-block-local-input')) await click(screen.getByTitle(en.moreOptions));
    await click(screen.getByTestId('toggle-block-local-input'));
    await receive(peer, { type: 'block_local_input_result', supported: true, blocked, ok: true });
  };

  it('stays off after a loss, which is said until it is closed or the block is back', async () => {
    const s = await viewer();
    await block(s.peers[0], true);
    const peer = await s.lose();
    expect(sent(peer, 'block_local_input')).toEqual([]);
    await advance(60_000);
    expect(warnings()).toEqual([en.blockEnded]);
    expect(screen.getByTestId('toggle-block-local-input').getAttribute('aria-checked')).toBe('false');
    await block(peer, true);
    expect(warnings()).toEqual([]);
  });

  it('is not spoken of when it was off', async () => {
    const s = await viewer();
    await block(s.peers[0], true);
    await block(s.peers[0], false);
    await s.lose();
    expect(warnings()).toEqual([]);
  });

  it('is off on VNC too', async () => {
    mocks.connectVnc.mockImplementation(async (_info, deps) => {
      deps.onStatus('connected');
      return { kind: 'vnc', close: () => {}, setViewOnly: () => {}, setScaling: () => {}, clipboard: null };
    });
    const s = await viewer();
    await s.rerender({ connection: { ...authorized(), osType: 'macos' } });
    await connected(s.peers[1]);
    await block(s.peers[1], true);
    await click(screen.getByTitle(en.switchTransport));
    await click(screen.getAllByText('VNC').slice(-1)[0]);
    await vi.waitFor(() => expect(mocks.connectVnc).toHaveBeenCalled());
    await advance(0);
    expect(warnings()).toEqual([en.blockEnded]);
  });

  it('cannot be turned on for somebody who was not chosen', async () => {
    const s = await withMax();
    const peer = await s.lose();
    await sessions(peer, [OLIVE]);
    await click(screen.getByTitle(en.moreOptions));
    await click(screen.getByTestId('toggle-block-local-input'));
    expect(sent(peer, 'block_local_input')).toEqual([]);
    expect(line()).toBe(en.inputWaitsForUser);
  });
});

describe('the limits of the stream', () => {
  const slider = () => document.querySelector<HTMLInputElement>('input[type="range"]')!;
  const openQuality = async () => { await click(screen.getByTitle(en.streamQuality)); };

  it('the bitrate is "Automatic" until one is chosen, and then goes to each new connection', async () => {
    const s = await viewer();
    await openQuality();
    expect(screen.getByText(en.automatic)).toBeTruthy();
    expect(slider().getAttribute('aria-valuetext')).toBe(en.automatic);
    await s.lose();
    expect(sent(s.peers[1], 'set_bitrate')).toEqual([]);
    await act(async () => { fireEvent.change(slider(), { target: { value: '4000' } }); });
    expect(screen.queryByText(en.automatic)).toBeNull();
    expect(screen.getByText('4.0 Mbps')).toBeTruthy();
    for (let i = 0; i < 2; i++) {
      expect(sent(await s.lose(), 'set_bitrate')).toEqual([{ type: 'set_bitrate', value: 4_000_000 }]);
    }
  });

  it('over WebSocket: the speed is "Automatic" until chosen, and the choice goes to each new connection', async () => {
    mocks.connectWebRTC.mockResolvedValue(null);
    await renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost(NATIVE).host });
    await advance(0);
    const up = async (socket: FakeSocket) => {
      await act(async () => { socket.open(); });
      await act(async () => { socket.receive(JSON.stringify({ type: 'connected', device: { hostname: 'PC-1', osType: 'windows' } })); });
      return socket.sent.filter((m) => m.type === 'config');
    };
    expect(await up(FakeSocket.all[0])).toEqual([]);
    await openQuality();
    const fps = screen.getByLabelText<HTMLSelectElement>(en.fpsLimit);
    expect(fps.selectedOptions[0].textContent).toBe(en.automatic);
    expect([...fps.options].map((o) => o.value)).not.toContain('60');
    await act(async () => { fireEvent.change(screen.getByLabelText(en.scale), { target: { value: '0.5' } }); });
    expect(FakeSocket.all[0].sent.filter((m) => m.type === 'config')).toEqual([{ type: 'config', quality: 60, scaleFactor: 0.5 }]);
    await act(async () => { fireEvent.change(fps, { target: { value: '10' } }); });
    const chosen = { type: 'config', quality: 60, scaleFactor: 0.5, maxFps: 10 };
    for (let i = 1; i < 3; i++) {
      await act(async () => { FakeSocket.all[i - 1].drop(); });
      await advance(0);
      expect(await up(FakeSocket.all[i])).toEqual([chosen]);
    }
  });
});

it('keys typed for the remote press nothing while the viewer changes to VNC', async () => {
  mocks.connectVnc.mockImplementation(() => new Promise(() => {}));
  const s = await viewer();
  await s.rerender({ connection: { ...authorized(), osType: 'macos' } });
  await connected(s.peers[1]);
  await click(screen.getByTitle(en.switchTransport));
  s.video().focus();
  await click(screen.getAllByText('VNC').slice(-1)[0]);
  await vi.waitFor(() => expect(mocks.connectVnc).toHaveBeenCalled());
  expect(screen.getByText(en.cancel)).toBeTruthy();
  for (let i = 0; i < 2; i++) {
    await typeKeys(...SIGN_IN_KEYS);
    await advance(5_000);
  }
  expect(screen.getByText(en.cancel)).toBeTruthy();
  expect(s.onDisconnect).not.toHaveBeenCalled();
});
