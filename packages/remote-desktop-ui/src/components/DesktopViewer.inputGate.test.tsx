import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authorized, connected, deepLink, fakeHost, inputTypes, press, release, renderViewer, stubWebRTC,
  type FakePeer, type Log,
} from '../__tests__/viewerHarness';
import type { PeerMediaContext, RemoteDesktopHost } from '../host';

const mocks = vi.hoisted(() => ({
  exchangeDesktop: vi.fn(),
  endDesktopSession: vi.fn(),
  connectWebRTC: vi.fn(),
  isTrusted: vi.fn(),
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
// jsdom marks every script-made event untrusted, as a browser does, and offers no
// way to make a trusted one; the real check runs unless a test says otherwise.
vi.mock('../trustedInput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../trustedInput')>();
  return {
    dropUntrustedEvents: (root: HTMLElement) =>
      actual.dropUntrustedEvents(root, (e) => mocks.isTrusted(e) ?? e.isTrusted),
  };
});

import DesktopViewer from './DesktopViewer';

let log: Log;

beforeEach(() => {
  log = [];
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
  mocks.endDesktopSession.mockImplementation(async () => { log.push('end'); return 'ended'; });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  // Mouse moves are coalesced per frame; run the frame at once.
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NATIVE = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;
const WAITING = /until the picture appears/;

/** A media hook that records every attach. */
function fakeMedia() {
  const attached: Array<{ ctx: PeerMediaContext; detach: ReturnType<typeof vi.fn> }> = [];
  const media: NonNullable<RemoteDesktopHost['media']> = {
    attach: (ctx) => {
      const detach = vi.fn();
      attached.push({ ctx, detach });
      return detach;
    },
  };
  return { media, attached };
}

async function live(overrides: Partial<RemoteDesktopHost> = {}) {
  const peers = stubWebRTC(mocks.connectWebRTC, log);
  const { media, attached } = fakeMedia();
  const { host, closeWindow } = fakeHost({ media, ...overrides });
  const view = await renderViewer(DesktopViewer, { connection: authorized(), host });
  await act(async () => { peers[0].videoTrack(); });
  await connected(peers[0]);
  log.length = 0;
  const firstFrame = (i = attached.length - 1) => act(async () => { attached[i].ctx.markFirstFrame(); });
  return { ...view, host, closeWindow, peers, peer: peers[0], attached, firstFrame };
}

/** Types the agent sees as operator input, on either channel. */
const INPUT = /key_|mouse_|type_text|send_sas|lock_workstation|release_held_input|clipboard:/;
const sentInput = () => log.filter((entry) => INPUT.test(entry));

const capabilities = (peer: FakePeer) => act(async () => {
  peer.control.receive({ type: 'input_capabilities', typeText: true, keyCodes: true });
});
const click = (el: Element) => act(async () => { fireEvent.click(el); });
const sendKeys = async (label: string) => {
  await click(screen.getByText('Send Keys'));
  await click(screen.getByText(label));
};
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

describe('first-frame input gate (#12358)', () => {
  it('attaches the media hook once per video track, with the peer and the video element', async () => {
    const s = await live();
    expect(s.attached).toHaveLength(1);
    expect(s.attached[0].ctx.pc).toBe(s.peer.pc);
    expect(s.attached[0].ctx.video).toBe(s.video());
    s.attached[0].ctx.requestKeyframe();
    expect(s.peer.control.sent.slice(-1)).toEqual([{ type: 'request_keyframe' }]);
  });

  it('input stays closed until markFirstFrame', async () => {
    const s = await live();
    press(s.video(), 'a');
    release(s.video(), 'a');
    fireEvent.mouseMove(s.video(), { clientX: 5, clientY: 5 });
    fireEvent.mouseDown(s.video(), { button: 0 });
    fireEvent.mouseUp(s.video(), { button: 0 });
    fireEvent.wheel(s.video(), { deltaY: 200 });
    fireEvent.blur(window);
    expect(log).toEqual([]);
  });

  it('markFirstFrame opens input', async () => {
    const s = await live();
    await s.firstFrame();
    press(s.video(), 'a');
    release(s.video(), 'a');
    fireEvent.mouseMove(s.video(), { clientX: 5, clientY: 5 });
    fireEvent.mouseDown(s.video(), { button: 0 });
    fireEvent.mouseUp(s.video(), { button: 0 });
    fireEvent.wheel(s.video(), { deltaY: 200 });
    expect(inputTypes(s.peer)).toEqual([
      'key_down', 'key_up', 'mouse_move', 'mouse_down', 'mouse_up', 'mouse_scroll',
    ]);
  });

  it('what was pressed before the first frame is not sent when it opens', async () => {
    const s = await live();
    press(s.video(), 'a');
    fireEvent.mouseMove(s.video(), { clientX: 5, clientY: 5 });
    fireEvent.mouseDown(s.video(), { button: 0 });
    await s.firstFrame();
    release(s.video(), 'a');
    fireEvent.mouseUp(s.video(), { button: 0 });
    expect(sentInput()).toEqual([]);
  });

  const altF4 = (el: Element, init: object = {}) =>
    fireEvent.keyDown(el, { key: 'F4', code: 'F4', altKey: true, ...init });

  it('a chord held across the first frame stays unsent until it is released and pressed again', async () => {
    const s = await live();
    const video = s.video();
    fireEvent.keyDown(video, { key: 'Alt', code: 'AltLeft', altKey: true });
    altF4(video);
    await s.firstFrame();
    altF4(video, { repeat: true });
    altF4(video, { repeat: true });
    // F4 is pressed again, but Alt is still the press from before the frame.
    fireEvent.keyUp(video, { key: 'F4', code: 'F4', altKey: true });
    altF4(video);
    altF4(video, { repeat: true });
    fireEvent.keyUp(video, { key: 'Alt', code: 'AltLeft' });
    fireEvent.keyUp(video, { key: 'F4', code: 'F4' });
    expect(sentInput()).toEqual([]);

    fireEvent.keyDown(video, { key: 'Alt', code: 'AltLeft', altKey: true });
    altF4(video);
    expect(s.peer.input.sent.map((m) => m.key)).toEqual(['alt', 'f4']);
  });

  it('other keys work while such a key is still down, and a missed key-up does not block it for good', async () => {
    const s = await live();
    const video = s.video();
    altF4(video);
    await s.firstFrame();
    press(video, 'a');
    // The key-ups went to another window: these are new presses.
    altF4(video);
    expect(s.peer.input.sent.map((m) => m.key)).toEqual(['a', 'f4']);
  });

  it('Caps Lock pressed before the first frame sends no release after it', async () => {
    const s = await live();
    fireEvent.keyDown(s.video(), { key: 'CapsLock', code: 'CapsLock' });
    await s.firstFrame();
    fireEvent.keyUp(s.video(), { key: 'CapsLock', code: 'CapsLock' });
    expect(sentInput()).toEqual([]);
  });

  it('a modifier whose key-up was missed does not block later chords with the other one', async () => {
    const s = await live();
    const video = s.video();
    fireEvent.keyDown(video, { key: 'Alt', code: 'AltLeft', altKey: true });
    await s.firstFrame();
    press(video, 'a');
    fireEvent.keyDown(video, { key: 'Alt', code: 'AltRight', altKey: true });
    altF4(video);
    expect(s.peer.input.sent.map((m) => m.key)).toEqual(['a', 'alt', 'f4']);
  });

  it('Paste Text stays closed, by button and by shortcut, and says why', async () => {
    const readPasteText = vi.fn(async () => 'secret');
    const s = await live({ readPasteText });
    await capabilities(s.peer);
    await click(screen.getByText('Paste Text'));
    expect(screen.getByText(WAITING)).toBeTruthy();
    for (const mods of [{ ctrlKey: true, altKey: true, shiftKey: true }, { ctrlKey: true, altKey: true, metaKey: true }]) {
      fireEvent.keyDown(s.video(), { key: 'V', code: 'KeyV', ...mods });
    }
    fireEvent.keyDown(s.video(), { key: 'v', code: 'KeyV', ctrlKey: true });
    await settle();
    expect(readPasteText).not.toHaveBeenCalled();
    expect(sentInput()).toEqual([]);

    await s.firstFrame();
    await click(screen.getByText('Paste Text'));
    await settle();
    expect(s.peer.control.sent.slice(-1)).toEqual([{ type: 'type_text', text: 'secret' }]);
  });

  it('a paste that was waiting when the track was replaced is not sent', async () => {
    let answer!: (text: string) => void;
    const s = await live({ readPasteText: () => new Promise((r) => { answer = r; }) });
    await capabilities(s.peer);
    await s.firstFrame();
    await click(screen.getByText('Paste Text'));
    await act(async () => { s.peer.videoTrack(); });
    await s.firstFrame();
    await act(async () => { answer('secret'); });
    await settle();
    expect(sentInput()).toEqual([]);
  });

  it.each([
    ['is sent on the same track', false, ['key_press']],
    ['is not sent once the track was replaced', true, []],
  ])('a Ctrl+V still waiting on the clipboard %s', async (_what, replaced, sent) => {
    let read!: (text: string | null) => void;
    const readText = vi.fn(() => new Promise<string | null>((r) => { read = r; }));
    const { host } = fakeHost();
    const s = await live({ clipboard: { ...host.clipboard, readText } });
    await s.firstFrame();
    fireEvent.keyDown(s.video(), { key: 'v', code: 'KeyV', ctrlKey: true });
    await settle();
    expect(readText).toHaveBeenCalled();
    if (replaced) {
      await act(async () => { s.peer.videoTrack(); });
      await s.firstFrame();
    }
    await act(async () => { read('copied here'); });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    // Neither the clipboard nor the key: the paste was cancelled as a whole.
    expect(s.peer.clipboard.sent).toHaveLength(replaced ? 0 : 1);
    expect(inputTypes(s.peer)).toEqual(sent);
  });

  it('composed text stays closed, also when only its commit comes after the first frame', async () => {
    const prefs = { get: vi.fn(async () => ({ keyboardMode: 'text' })), set: vi.fn(async () => {}) };
    const s = await live({ prefs });
    await capabilities(s.peer);
    const ime = screen.getByTestId('ime-capture');
    fireEvent.compositionStart(ime);
    fireEvent.compositionEnd(ime, { data: 'one' });
    fireEvent.compositionStart(ime);
    await s.firstFrame();
    fireEvent.compositionEnd(ime, { data: 'two' });
    expect(sentInput()).toEqual([]);
    fireEvent.compositionStart(ime);
    fireEvent.compositionEnd(ime, { data: 'three' });
    expect(s.peer.control.sent.slice(-1)).toEqual([{ type: 'type_text', text: 'three' }]);
  });

  it("the toolbar's special keys, lock, release and clipboard send stay closed and say why", async () => {
    mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' });
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    const { media, attached } = fakeMedia();
    const { host } = fakeHost({ media });
    await renderViewer(DesktopViewer, { connection: deepLink(), host });
    await act(async () => { peers[0].videoTrack(); });
    await connected(peers[0]);
    log.length = 0;

    await sendKeys('Ctrl+Alt+Del');
    await sendKeys('Win+L');
    await sendKeys('Alt+Tab');
    expect(screen.getByText(WAITING)).toBeTruthy();
    peers[0].control.receive({ type: 'input_capabilities', releaseHeldOnRequest: true });
    const releaseStuckKeys = async () => {
      await click(screen.getByTitle('More options'));
      await click(screen.getByText('Release stuck keys'));
    };
    const sendClipboard = async () => {
      await click(screen.getByTestId('clipboard-chip'));
      await click(screen.getByTestId('clipboard-send-remote'));
      await settle();
    };
    await releaseStuckKeys();
    await sendClipboard();
    expect(host.clipboard.readText).not.toHaveBeenCalled();
    expect(sentInput()).toEqual([]);

    await act(async () => { attached[0].ctx.markFirstFrame(); });
    await sendKeys('Ctrl+Alt+Del');
    await sendKeys('Win+L');
    await sendKeys('Alt+Tab');
    await releaseStuckKeys();
    await sendClipboard();
    expect(host.clipboard.readText).toHaveBeenCalled();
    expect(sentInput()).toEqual([
      'control:send_sas', 'control:lock_workstation', 'input:key_press', 'control:release_held_input',
    ]);
  });

  it('a replaced track closes input until the next markFirstFrame', async () => {
    const s = await live();
    await s.firstFrame();
    press(s.video(), 'a');
    log.length = 0;
    await act(async () => { s.peer.videoTrack(); });
    // What was held is released first: its key-up would be dropped now.
    expect(log).toEqual(['input:key_up']);
    expect(s.attached).toHaveLength(2);
    expect(s.attached[0].detach).toHaveBeenCalledTimes(1);
    press(s.video(), 'b');
    // The old track's context no longer decides anything.
    s.attached[0].ctx.markFirstFrame();
    s.attached[0].ctx.failTerminal('stall');
    press(s.video(), 'c');
    expect(log).toEqual(['input:key_up']);
    expect(s.onEnded).not.toHaveBeenCalled();
    await s.firstFrame();
    press(s.video(), 'd');
    expect(log).toEqual(['input:key_up', 'input:key_down']);
  });

  it('a reconnect closes input until the new peer shows a frame', async () => {
    const s = await live();
    await s.firstFrame();
    await act(async () => { s.peer.callbacks.onDisconnected(); });
    expect(s.attached[0].detach).toHaveBeenCalledTimes(1);
    expect(s.peers).toHaveLength(2);
    await connected(s.peers[1]);
    press(s.video(), 'a');
    expect(inputTypes(s.peers[1])).toEqual([]);
    await act(async () => { s.peers[1].videoTrack(); });
    press(s.video(), 'b');
    expect(inputTypes(s.peers[1])).toEqual([]);
    await s.firstFrame();
    press(s.video(), 'c');
    expect(inputTypes(s.peers[1])).toEqual(['key_down']);
  });

  it('releases stranded by a dead channel reach the new peer when its first frame shows', async () => {
    const s = await live();
    await s.firstFrame();
    press(s.video(), 'a');
    s.peer.input.close();
    await act(async () => { s.peer.callbacks.onDisconnected(); });
    await act(async () => { s.peers[1].videoTrack(); });
    await connected(s.peers[1]);
    expect(inputTypes(s.peers[1])).toEqual([]);
    await s.firstFrame();
    expect(inputTypes(s.peers[1])).toEqual(['key_up']);
  });

  it.each([
    ['the peer closing', (p: FakePeer) => p.callbacks.onClosed()],
    ['the agent ending the session', (p: FakePeer) => p.control.receive({ type: 'session_ending', reason: 'idle_timeout' })],
  ])('%s detaches the media hook and closes input', async (_what, end) => {
    const s = await live();
    await s.firstFrame();
    await act(async () => { end(s.peer); });
    expect(s.attached[0].detach).toHaveBeenCalledTimes(1);
    log.length = 0;
    press(s.video(), 'a');
    expect(sentInput()).toEqual([]);
  });

  it('a failed connect detaches the media hook', async () => {
    const { media, attached } = fakeMedia();
    mocks.connectWebRTC.mockImplementation(async (_auth: unknown, callbacks: FakePeer['callbacks']) => {
      callbacks.onVideoTrack!({ pc: {} as RTCPeerConnection, controlChannel: {} as RTCDataChannel });
      return null;
    });
    await renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost({ media }).host });
    expect(attached).toHaveLength(1);
    expect(attached[0].detach).toHaveBeenCalledTimes(1);
  });
});

describe('terminal media failure (#12358)', () => {
  it('failTerminal releases held keys, sends no input after, calls endDesktopSession once, does not reconnect', async () => {
    vi.useFakeTimers();
    const s = await live();
    await s.firstFrame();
    press(s.video(), 'a');
    fireEvent.mouseDown(s.video(), { button: 0 });
    log.length = 0;
    const { ctx, detach } = s.attached[0];
    await act(async () => { ctx.failTerminal('stall'); });
    expect(log).toEqual(['input:key_up', 'input:mouse_up', 'end', 'close']);
    expect(s.host.sessionEnd.disarm).toHaveBeenCalledTimes(1);
    expect(s.onEnded.mock.calls).toEqual([[{ kind: 'media', detail: 'stall' }]]);
    expect(detach).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      ctx.failTerminal('decode');
      ctx.markFirstFrame();
      s.peer.videoTrack();
      s.peer.callbacks.onDisconnected();
      s.peer.callbacks.onFailed();
    });
    press(s.video(), 'b');
    fireEvent.mouseDown(s.video(), { button: 0 });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await s.closeWindow();
    await s.unmount();
    expect(log).toEqual(['input:key_up', 'input:mouse_up', 'end', 'close']);
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
    expect(mocks.endDesktopSession).toHaveBeenCalledTimes(1);
    expect(s.onEnded).toHaveBeenCalledTimes(1);
    expect(s.attached).toHaveLength(1);
  });

  it.each([
    ['decode', "This browser isn't decoding the remote video, so the session ended."],
    ['present', "This browser isn't showing the remote video, so the session ended."],
    ['stall', 'The remote video stopped, so the session ended.'],
  ] as const)('%s is shown on the ended card, with no Retry', async (kind, text) => {
    const s = await live();
    await act(async () => { s.attached[0].ctx.failTerminal(kind); });
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('a failure reported while attaching, before the peer is adopted, still ends the session once', async () => {
    const detach = vi.fn();
    const close = vi.fn();
    const media = { attach: (ctx: PeerMediaContext) => { ctx.failTerminal('decode'); return detach; } };
    mocks.connectWebRTC.mockImplementation(async (_auth: unknown, callbacks: FakePeer['callbacks']) => {
      callbacks.onVideoTrack!({ pc: {} as RTCPeerConnection, controlChannel: {} as RTCDataChannel });
      return { kind: 'webrtc', close };
    });
    const view = await renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost({ media }).host });
    expect(detach).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(mocks.endDesktopSession).toHaveBeenCalledTimes(1);
    expect(view.onEnded.mock.calls).toEqual([[{ kind: 'media', detail: 'decode' }]]);
  });

  it('a host with only the media hook gets the full teardown on unmount', async () => {
    const s = await live();
    await s.unmount();
    expect(log).toEqual(['end', 'close']);
    expect(s.attached[0].detach).toHaveBeenCalledTimes(1);
  });
});

describe('dropUntrustedInput (#12358)', () => {
  async function session(overrides: Partial<RemoteDesktopHost>) {
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    const prefs = { get: vi.fn(async () => ({ keyboardMode: 'text' })), set: vi.fn(async () => {}) };
    const readPasteText = vi.fn(async () => 'secret');
    const { host } = fakeHost({ prefs, readPasteText, ...overrides });
    const view = await renderViewer(DesktopViewer, { connection: authorized(), host });
    await connected(peers[0]);
    await capabilities(peers[0]);
    log.length = 0;
    const capture = vi.fn();
    view.video().setPointerCapture = capture;
    const everything = async () => {
      const video = view.video();
      press(video, 'a');
      release(video, 'a');
      fireEvent.pointerDown(video, { pointerId: 1 });
      fireEvent.mouseMove(video, { clientX: 5, clientY: 5 });
      fireEvent.mouseDown(video, { button: 0 });
      fireEvent.mouseUp(video, { button: 0 });
      fireEvent.wheel(video, { deltaY: 200 });
      const ime = screen.getByTestId('ime-capture');
      fireEvent.compositionStart(ime);
      fireEvent.compositionEnd(ime, { data: 'x' });
      await click(screen.getByText('Paste Text'));
      await settle();
    };
    return { ...view, everything, capture, readPasteText };
  }
  const ALL = [
    'input:key_down', 'input:key_up', 'input:mouse_move', 'input:mouse_down', 'input:mouse_up', 'input:mouse_scroll',
    'control:type_text', 'control:type_text',
  ];

  it('dropUntrustedInput drops an isTrusted=false keydown and pointerdown, and every other input event', async () => {
    const s = await session({ dropUntrustedInput: true });
    await s.everything();
    expect(sentInput()).toEqual([]);
    expect(s.capture).not.toHaveBeenCalled();
    expect(s.readPasteText).not.toHaveBeenCalled();
  });

  it("the operator's own events still arrive", async () => {
    const s = await session({ dropUntrustedInput: true });
    mocks.isTrusted.mockReturnValue(true);
    await s.everything();
    expect(sentInput()).toEqual(ALL);
    expect(s.capture).toHaveBeenCalledTimes(1);
  });

  it('absent: untrusted events are forwarded as today (native parity)', async () => {
    const s = await session(NATIVE);
    await s.everything();
    expect(sentInput()).toEqual(ALL);
    expect(s.capture).toHaveBeenCalledTimes(1);
  });
});

describe('no media hook on the host (native parity, #12358)', () => {
  it('no media hook: input opens on connect as today', async () => {
    const peers = stubWebRTC(mocks.connectWebRTC, log);
    const { host } = fakeHost(NATIVE);
    const view = await renderViewer(DesktopViewer, { connection: deepLink(), host });
    expect(peers[0].callbacks.onVideoTrack).toBeUndefined();
    await connected(peers[0]);
    press(view.video(), 'a');
    fireEvent.mouseDown(view.video(), { button: 0 });
    fireEvent.wheel(view.video(), { deltaY: 200 });
    await sendKeys('Alt+Tab');
    expect(inputTypes(peers[0])).toEqual(['key_down', 'mouse_down', 'mouse_scroll', 'key_press']);
    // A chord that was already down is sent on its repeat, as today.
    fireEvent.keyDown(view.video(), { key: 'F4', code: 'F4', altKey: true, repeat: true });
    expect(peers[0].input.sent.slice(-1)).toMatchObject([{ key: 'f4', modifiers: ['alt'] }]);
    expect(screen.queryByText(WAITING)).toBeNull();
    // The unmount leaves End to the native close hook.
    await view.unmount();
    expect(mocks.endDesktopSession).not.toHaveBeenCalled();
  });
});
