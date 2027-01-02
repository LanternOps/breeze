import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_URL, FakeChannel, authorized, connected, deepLink, fakeHost, press, renderViewer, SIGN_IN_KEYS, stubWebRTC, typeKeys, type FakePeer,
} from '../__tests__/viewerHarness';
import type { RemoteDesktopHost } from '../host';

// The viewer says what it is doing, and every state has a way out (#14905).

const mocks = vi.hoisted(() => ({
  connectWebRTC: vi.fn(), connectWebSocket: vi.fn(), exchangeDesktop: vi.fn(), exchangeVnc: vi.fn(), end: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
  exchangeVncConnectCode: mocks.exchangeVnc,
  endDesktopSession: mocks.end,
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
vi.mock('../transports/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/websocket')>()),
  connectWebSocket: mocks.connectWebSocket,
}));

import { en } from '../strings/en';
import { AgentSessionError } from '../webrtc';
import DesktopViewer from './DesktopViewer';

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.end.mockResolvedValue('ended');
  mocks.connectWebSocket.mockResolvedValue(null);
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
  for (const level of ['warn', 'log', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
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
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = (el: Element) => act(async () => { fireEvent.click(el); });
const state = () => screen.getByTestId('viewer-state').textContent;

async function connecting(over: Partial<RemoteDesktopHost> = {}) {
  let refuse!: (err: Error) => void;
  let answer!: (session: unknown) => void;
  mocks.connectWebRTC.mockImplementation(() => new Promise((resolve, reject) => { answer = resolve; refuse = reject; }));
  const view = await renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost({ ...NATIVE, ...over }).host });
  const calls = mocks.connectWebRTC.mock.calls;
  return {
    ...view,
    ask: () => act(async () => { calls[calls.length - 1][1].onAwaitingUserApproval(); }),
    refuse: (err: Error) => act(async () => { refuse(err); }),
    answer: (value: unknown) => act(async () => { answer(value); }),
  };
}

async function open(over: Partial<RemoteDesktopHost> = {}) {
  const peers = stubWebRTC(mocks.connectWebRTC);
  const view = await renderViewer(DesktopViewer, {
    connection: { ...authorized(), osType: 'windows' }, host: fakeHost({ ...NATIVE, ...over }).host,
  });
  await connected(peers[0]);
  return { ...view, peers, peer: peers[0] };
}
const lose = async (peer: FakePeer) => {
  vi.mocked(fetch).mockResolvedValue(new Response('{}'));
  await act(async () => { peer.callbacks.onDisconnected(); });
  await advance(0);
};

describe('while it connects', () => {
  it('"Cancel" ends the session and closes the viewer, once', async () => {
    const s = await connecting();
    const cancel = screen.getByText(en.cancel);
    await click(cancel);
    await click(cancel);
    await advance(0);
    expect(mocks.end).toHaveBeenCalledTimes(1);
    expect(s.onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('an answer that comes after "Cancel" starts nothing and shows no error', async () => {
    const s = await connecting();
    await click(screen.getByText(en.cancel));
    await s.answer(null);
    await advance(0);
    expect(mocks.connectWebSocket).not.toHaveBeenCalled();
    expect(s.onError).not.toHaveBeenCalled();
    expect(screen.queryByText(en.errorTitle)).toBeNull();
  });

  it('nor does a refusal that comes after it', async () => {
    const s = await connecting();
    await click(screen.getByText(en.cancel));
    await s.refuse(new AgentSessionError('E_AGENT late'));
    expect(s.onError).not.toHaveBeenCalled();
    expect(screen.queryByText(en.errorTitle)).toBeNull();
  });

  it('"Cancel" before the code is exchanged: the session it gives is ended, and nothing connects', async () => {
    let give!: (exchange: unknown) => void;
    mocks.exchangeDesktop.mockImplementation(() => new Promise((r) => { give = r; }));
    const s = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
    await click(screen.getByText(en.cancel));
    await advance(0);
    expect(s.onDisconnect).toHaveBeenCalledTimes(1);
    await act(async () => { give({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' }); });
    await advance(0);
    expect(mocks.connectWebRTC).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledWith(API_URL, 'tok', expect.any(String));
  });

  it('says how long the person has been asked, from the moment they are', async () => {
    const s = await connecting();
    await advance(5_000);
    await s.ask();
    expect(screen.getByText(en.awaitingApproval)).toBeTruthy();
    expect(screen.getByText('Waiting for 0:00')).toBeTruthy();
    await advance(65_000);
    expect(screen.getByText('Waiting for 1:05')).toBeTruthy();
    expect(screen.getByText(en.cancel)).toBeTruthy();
  });

  it('says it while the person is asked again after a lost line', async () => {
    const s = await open();
    mocks.connectWebRTC.mockImplementation(async (_auth, deps) => {
      deps.onAwaitingUserApproval();
      return new Promise(() => {});
    });
    await lose(s.peer);
    await advance(10_000);
    expect(screen.getByText(en.awaitingApproval)).toBeTruthy();
    expect(screen.getByText('Waiting for 0:10')).toBeTruthy();
    // The countdown stands still meanwhile: it is not shown.
    expect(screen.queryByText(/remaining/)).toBeNull();
  });

  it('says it while the person of another session is asked, with a way out', async () => {
    const s = await open();
    await act(async () => {
      s.peer.control.receive({ type: 'sessions', sessions: [1, 2].map((sessionId) => ({
        sessionId, username: `user${sessionId}`, state: 'active', type: 'console', helperConnected: true,
      })) });
    });
    let answer!: (value: unknown) => void;
    mocks.connectWebRTC.mockImplementation(async (_auth, deps) => {
      deps.onAwaitingUserApproval();
      return new Promise((r) => { answer = r; });
    });
    await act(async () => { fireEvent.change(screen.getByLabelText(en.session), { target: { value: '2' } }); });
    await advance(3_000);
    expect(screen.getByText('Waiting for 0:03')).toBeTruthy();
    const attempts = mocks.connectWebRTC.mock.calls.length;
    await click(screen.getByTestId('end-session'));
    await act(async () => { answer(null); });
    await advance(0);
    expect(s.onDisconnect).toHaveBeenCalledTimes(1);
    expect(mocks.connectWebRTC.mock.calls).toHaveLength(attempts);
  });
});

describe('"End session" in the bar', () => {
  const button = () => screen.queryByTestId('end-session');

  it('ends the session at once, and once', async () => {
    const s = await open();
    const end = button()!;
    await click(end);
    await click(end);
    await advance(0);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.end).toHaveBeenCalledTimes(1);
    expect(s.onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('is not there on a page, which has its own, nor after the session', async () => {
    await open({ kind: 'browser' });
    expect(button()).toBeNull();
    cleanup();
    const s = await open();
    await act(async () => { s.peer.control.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' }); });
    expect(button()).toBeNull();
  });

  const pasting = async () => {
    const s = await open({ readPasteText: async () => 'x'.repeat(5_000) });
    await click(screen.getByText(en.pasteText));
    await advance(520);
    expect(screen.getByTitle(en.cancelPaste)).toBeTruthy();
    await click(button()!);
    return s;
  };

  it('asks first while a paste is running; "Keep" goes on', async () => {
    const s = await pasting();
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain(en.endQuestionText);
    const keep = screen.getByText(en.endQuestionKeep);
    expect(document.activeElement).toBe(keep);
    await click(keep);
    await advance(0);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(s.onDisconnect).not.toHaveBeenCalled();
    expect(screen.getByTitle(en.cancelPaste)).toBeTruthy();
  });

  it('Escape keeps the session, and Tab stays in the question', async () => {
    const s = await pasting();
    const dialog = screen.getByRole('dialog');
    const keep = screen.getByText(en.endQuestionKeep);
    fireEvent.keyDown(keep, { key: 'Tab', shiftKey: true });
    const end = document.activeElement!;
    expect(dialog.contains(end)).toBe(true);
    expect(end).not.toBe(keep);
    fireEvent.keyDown(end, { key: 'Tab' });
    expect(document.activeElement).toBe(keep);
    await act(async () => { fireEvent.keyDown(keep, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(s.onDisconnect).not.toHaveBeenCalled();
  });

  it('the question ends the session when it is answered so', async () => {
    const s = await pasting();
    await click(screen.getByTestId('end-session-confirm'));
    await advance(0);
    expect(s.onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('which stops the paste at once', async () => {
    const s = await open({ readPasteText: async () => 'x'.repeat(200_000) });
    await act(async () => { s.peer.control.receive({ type: 'input_capabilities', typeText: true }); });
    await click(screen.getByText(en.pasteText));
    await advance(20);
    expect(s.peer.control.sent.some((m) => m.type === 'type_text')).toBe(true);
    await click(button()!);
    mocks.end.mockReturnValue(new Promise(() => {}));
    await click(screen.getByTestId('end-session-confirm'));
    const count = () => s.peer.control.sent.length + (s.peer.input as FakeChannel).sent.length;
    await advance(50);
    const sent = count();
    await advance(500);
    expect(count()).toBe(sent);
  });

  it('the question keeps the focus when the line is lost and comes back', async () => {
    const s = await pasting();
    const keep = screen.getByText(en.endQuestionKeep);
    await lose(s.peer);
    expect(document.activeElement).toBe(keep);
    await connected(s.peers[1]);
    expect(document.activeElement).toBe(keep);
  });

  it('asks while the clipboard is on its way', async () => {
    const { clipboard } = fakeHost().host;
    const s = await open({ clipboard: { ...clipboard, readText: () => new Promise(() => {}) } });
    await act(async () => { s.peer.clipboard.receive({ type: 'status', hostToViewer: true, viewerToHost: true, chunked: true }); });
    await click(screen.getByTestId('clipboard-chip'));
    await click(screen.getByTestId('clipboard-send-remote'));
    await click(button()!);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(s.onDisconnect).not.toHaveBeenCalled();
  });

  it('the question goes when the session ends meanwhile', async () => {
    const s = await pasting();
    await act(async () => { s.peer.control.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

it('says on the screen that the VNC link is not valid any more', async () => {
  mocks.exchangeVnc.mockResolvedValue(null);
  const view = await renderViewer(DesktopViewer, {
    connection: { kind: 'deepLink', params: { mode: 'vnc', tunnelId: 't', deviceId: 'd', apiUrl: API_URL, code: 'c' } },
    host: fakeHost(NATIVE).host,
  });
  await advance(0);
  expect(screen.getByText(new RegExp(`^${en.vncConnectCodeInvalid}`))).toBeTruthy();
  expect(view.onError).toHaveBeenCalledWith(en.vncConnectCodeInvalid);
});

describe('keys typed for the remote while the line goes', () => {
  /** What a card that replaces the picture could do with them. */
  const nothingPressed = (s: { onDisconnect: unknown }) => {
    expect(s.onDisconnect).not.toHaveBeenCalled();
    expect(mocks.end).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  };

  it('stay with the picture while the viewer reconnects, also after a pause', async () => {
    const s = await open();
    s.video().focus();
    const picture = document.activeElement;
    await typeKeys('m', 'a');
    mocks.connectWebRTC.mockImplementation(() => new Promise(() => {}));
    await lose(s.peer);
    for (let i = 0; i < 2; i++) {
      await typeKeys(...SIGN_IN_KEYS);
      expect(document.activeElement).toBe(picture);
      await advance(5_000);
    }
    expect(screen.getByText(en.reconnecting)).toBeTruthy();
    expect(state()).toBe(en.stateReconnecting);
    nothingPressed(s);
  });

  it('press nothing when the picture that had them is gone, as on VNC', async () => {
    const s = await open();
    mocks.connectWebRTC.mockImplementation(() => new Promise(() => {}));
    await lose(s.peer);
    (document.activeElement as HTMLElement).blur();
    await typeKeys(...SIGN_IN_KEYS);
    expect(document.activeElement).toBe(document.body);
    nothingPressed(s);
    // The bar is still there for somebody who is in it.
    const more = screen.getByTitle(en.moreOptions);
    more.focus();
    await typeKeys('Tab');
    expect(document.activeElement).not.toBe(more);
  });

  it('"Cancel" can be reached by the keyboard after "Retry", when there is no picture to keep the focus', async () => {
    const s = await open();
    s.video().focus();
    mocks.connectWebRTC.mockRejectedValue(new AgentSessionError('No screen to show.'));
    await lose(s.peer);
    await advance(1_000);
    mocks.connectWebRTC.mockImplementation(() => new Promise(() => {}));
    await click(screen.getByText(en.retry));
    expect(screen.getByText(en.reconnecting)).toBeTruthy();
    await typeKeys(...SIGN_IN_KEYS);
    nothingPressed(s);
    await advance(2_000);
    await typeKeys('Tab');
    expect(document.activeElement).toBe(screen.getByText(en.cancel));
  });

  it('press nothing on the card of a session that has ended; after a pause its button can be reached', async () => {
    const s = await open();
    s.video().focus();
    await typeKeys('m', 'a');
    await act(async () => { s.peer.control.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' }); });
    const card = document.activeElement!;
    expect([card.tagName, card.getAttribute('role')]).toEqual(['DIV', 'group']);
    await typeKeys(...SIGN_IN_KEYS);
    expect(document.activeElement).toBe(card);
    nothingPressed(s);
    await advance(2_000);
    await typeKeys('Tab');
    expect(document.activeElement).toBe(screen.getByText(en.close));
    await typeKeys('Enter');
    expect(s.onDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('a screen reader', () => {
  it('hears each state from one place that is always there', async () => {
    const s = await connecting();
    const region = screen.getByTestId('viewer-state');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(state()).toBe(en.stateConnecting);
    await s.ask();
    expect(state()).toBe(en.stateAsking);
    // The time beside it is not read out every second.
    await advance(3_000);
    expect(state()).toBe(en.stateAsking);
    await s.refuse(new AgentSessionError('E_AGENT no'));
    expect(state()).toContain('E_AGENT no');
    expect(screen.getByTestId('viewer-state')).toBe(region);
  });

  it('hears that it is connected, that the line is lost, and that it is back', async () => {
    const s = await open();
    expect(state()).toBe(en.stateConnected);
    mocks.connectWebRTC.mockImplementation(() => new Promise(() => {}));
    await lose(s.peer);
    expect(state()).toBe(en.stateReconnecting);
    await advance(5_000);
    expect(state()).toBe(en.stateReconnecting);
  });

  it('on a page, which speaks too, hears only what the page does not know', async () => {
    const s = await open({ kind: 'browser' });
    expect(state()).toBe('');
    await lose(s.peer);
    expect(state()).toBe(en.stateReconnecting);
    await connected(s.peers[1]);
    expect(state()).toBe(en.stateConnected);
    await act(async () => { s.peers[1].control.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' }); });
    expect(state()).toBe('');
  });

  it('hears that the session is over, and why', async () => {
    const s = await open();
    await act(async () => { s.peer.control.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' }); });
    expect(state()).toContain(en.endedIdle);
  });

  it('gets the keyboard focus on the card when the picture had it', async () => {
    const s = await open();
    s.video().focus();
    await act(async () => { s.peer.control.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' }); });
    const card = document.activeElement!;
    expect(card.getAttribute('role')).toBe('group');
    expect(card.contains(screen.getByText(en.close))).toBe(true);
    // Not on the button: a key meant for the remote must not press it.
    expect(card.tagName).toBe('DIV');
  });

  it('keeps the focus where it is in the bar', async () => {
    const s = await open();
    const more = screen.getByTitle(en.moreOptions);
    more.focus();
    await lose(s.peer);
    expect(document.activeElement).toBe(more);
  });

  it('hears which screen is shown', async () => {
    const s = await open();
    await act(async () => {
      s.peer.control.receive({ type: 'monitors', monitors: [0, 1].map((index) => ({ index, name: `M${index}`, width: 10, height: 10, isPrimary: false })) });
    });
    expect(['M0 10x10', 'M1 10x10'].map((title) => screen.getByTitle(title).getAttribute('aria-pressed'))).toEqual(['true', 'false']);
  });
});

it('a key goes to the remote again after the question was closed', async () => {
  const s = await open({ readPasteText: async () => 'x'.repeat(5_000) });
  await click(screen.getByText(en.pasteText));
  await advance(520);
  s.video().focus();
  await click(screen.getByTestId('end-session'));
  await click(screen.getByText(en.endQuestionKeep));
  const active = document.activeElement!;
  press(active, 'q');
  await advance(50);
  expect((s.peer.input as FakeChannel).sent.some((m) => m.type === 'key_down' && m.key === 'q')).toBe(true);
});
