import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeChannel, authorized, connected, deepLink, fakeHost, fakeLifecycle, inputTypes, press, release, renderViewer, stubWebRTC,
} from '../__tests__/viewerHarness';
import type { PeerMediaContext, RemoteDesktopHost } from '../host';

// The viewer says it when a click, a key or a key combination did not arrive (#15000).

const mocks = vi.hoisted(() => ({ connectWebRTC: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: async () => ({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' }),
  createDesktopWsTicket: async (apiUrl: string) => ({ ticket: 't', apiUrl }),
  endDesktopSession: async () => 'ended',
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));

import { FakeSocket } from '../__tests__/fakeSocket';
import { en } from '../strings/en';
import DesktopViewer from './DesktopViewer';
import { noticeTimeMs } from './ViewerWarnings';

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  mocks.connectWebRTC.mockReset();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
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
const realSetTimeout = globalThis.setTimeout;
/** For what no fake timer drives: the clipboard makes a hash before it goes on. */
async function untilLine(text: string) {
  for (let i = 0; i < 400 && line() !== text; i++) {
    await act(async () => { await new Promise((r) => { realSetTimeout(r, 5); }); });
    await advance(1);
  }
  expect(line()).toBe(text);
}
const click = (el: Element) => act(async () => { fireEvent.click(el); });
/** The passing line, or else the newest message that stays until it is closed. */
const line = () => screen.getByTestId('input-notice').textContent || (warnings().slice(-1)[0] ?? null);
const warnings = () => screen.queryAllByTestId('viewer-warning').map((w) => w.textContent);
/** The time a passing line stays. */
const shownFor = (text: string, except = 0) => advance(noticeTimeMs(text) - except + 50);
const sendKeys = async (label: string) => {
  await click(screen.getByText('Send Keys'));
  await click(screen.getByText(label));
};
const more = async (testId: string) => {
  if (!screen.queryByTestId(testId)) await click(screen.getByTitle('More options'));
  await click(screen.getByTestId(testId));
};

async function webSocket(over: Partial<RemoteDesktopHost> = {}, osType = 'windows') {
  mocks.connectWebRTC.mockResolvedValue(null);
  const { host, closeWindow } = fakeHost({ ...NATIVE, ...over });
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host });
  await advance(0);
  const socket = FakeSocket.all[0];
  const message = (body: object) => act(async () => { socket.receive(JSON.stringify(body)); });
  await act(async () => { socket.open(); });
  await message({ type: 'connected', device: { hostname: 'PC-1', osType } });
  const events = () => socket.sent.filter((m) => m.type === 'input').map((m) => (m.event as { type: string }).type);
  return { ...view, closeWindow, socket, message, events, canvas: view.container.querySelector('canvas')! };
}

async function webRTC(over: Partial<RemoteDesktopHost> = {}) {
  const peers = stubWebRTC(mocks.connectWebRTC);
  const { host } = fakeHost({ ...NATIVE, ...over });
  const view = await renderViewer(DesktopViewer, { connection: { ...authorized(), osType: 'windows' }, host });
  await connected(peers[0]);
  const receive = (body: object) => act(async () => { peers[0].control.receive(body); });
  return { ...view, peers, peer: peers[0], receive };
}

/** A host that shows the picture itself: input waits for `picture()`. */
async function gated(over: Partial<RemoteDesktopHost> = {}) {
  let ctx!: PeerMediaContext;
  const s = await webRTC({ ...fakeHost().host, media: { attach: (given) => { ctx = given; return () => {}; } }, ...over });
  const track = () => act(async () => { s.peer.videoTrack(); });
  await track();
  return { ...s, track, picture: () => act(async () => { ctx.markFirstFrame(); }) };
}

const OVERFLOW = { type: 'notice', code: 'INPUT_OVERFLOW', message: 'E_SERVER too fast' };

describe('the server refused some input (WebSocket)', () => {
  it('says that a late click was skipped, but not over a line about lost input (#15126)', async () => {
    const late = { type: 'notice', code: 'INPUT_CLICK_LATE', message: 'E_SERVER late' };
    const s = await webSocket();
    await s.message(late);
    expect(line()).toBe(en.clickTooLate);
    expect(document.body.textContent).not.toContain('E_SERVER');
    expect(s.socket.close).not.toHaveBeenCalled();
    await s.message(OVERFLOW);
    await s.message(late);
    expect(line()).toBe(en.inputRefused);
  });

  it('says so in its own words, and the session goes on', async () => {
    const s = await webSocket();
    await s.message(OVERFLOW);
    expect(line()).toBe(en.inputRefused);
    expect(document.body.textContent).not.toContain('E_SERVER');
    expect(screen.queryByText(en.errorTitle)).toBeNull();
    expect(screen.queryByText(en.reconnecting)).toBeNull();
    expect(FakeSocket.all).toHaveLength(1);
    expect(s.socket.close).not.toHaveBeenCalled();
    expect(s.onError).not.toHaveBeenCalled();
    press(s.canvas, 'a');
    expect(s.events()).toEqual(['key_down']);
  });

  it('a code it does not know stays in the log', async () => {
    const s = await webSocket();
    await s.message({ type: 'notice', code: 'SOMETHING_NEW', message: 'E_SERVER new' });
    expect(line()).toBeNull();
    expect(warn).toHaveBeenCalledWith('Server notice:', 'SOMETHING_NEW', 'E_SERVER new');
  });

  it('the same notice again and again keeps one line on the screen, which goes 10 s after the last', async () => {
    const s = await webSocket();
    await s.message(OVERFLOW);
    // A screen reader reads a change of this element: there must be none.
    const region = screen.getByTestId('input-notice');
    const changed = vi.fn();
    new MutationObserver(changed).observe(region, { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 6; i++) {
      await advance(6_000);
      expect(line()).toBe(en.inputRefused);
      await s.message(OVERFLOW);
    }
    expect(changed).not.toHaveBeenCalled();
    await advance(9_900);
    expect(line()).toBe(en.inputRefused);
    await advance(200);
    expect(line()).toBeNull();
    expect(changed).toHaveBeenCalled();
  });

  it('a line about one button or key does not take its place; one that the connection is down does', async () => {
    const s = await webSocket();
    await s.message(OVERFLOW);
    await act(async () => {
      fireEvent.mouseDown(s.canvas, { button: 3 });
      fireEvent.keyDown(s.canvas, { key: 'F13', code: 'F13' });
    });
    expect(line()).toBe(en.inputRefused);
    s.socket.readyState = FakeSocket.CLOSED;
    await act(async () => { press(s.canvas, 'a'); });
    expect(line()).toBe(en.inputNotDelivered);
    await shownFor(en.inputNotDelivered);
    expect(line()).toBeNull();
  });

  it.each<[string, (s: Awaited<ReturnType<typeof webSocket>>) => Promise<void>]>([
    ['a new session begins', (s) => s.rerender({ connection: deepLink() })],
    ['the connection ends', (s) => act(async () => { s.socket.drop(); })],
    ['the session is over', (s) => s.message({ type: 'error', code: 'AGENT_MOVED' })],
    ['the operator switches to another transport', async () => {
      stubWebRTC(mocks.connectWebRTC);
      await click(screen.getByTitle(en.switchTransport));
      const options = screen.getAllByText('WebRTC');
      await click(options[options.length - 1]);
    }],
  ])('goes when %s: it was about that connection', async (_when, ends) => {
    const s = await webSocket({}, 'macos');
    await s.message(OVERFLOW);
    expect(line()).toBe(en.inputRefused);
    await ends(s);
    expect(line()).toBeNull();
  });

  it('says nothing when view only is on', async () => {
    const s = await webSocket();
    await more('toggle-view-only');
    await s.message(OVERFLOW);
    expect(line()).toBeNull();
  });
});

describe('a paste over the WebSocket', () => {
  const pasting = async (osType?: string) => {
    const s = await webSocket({ readPasteText: async () => 'x'.repeat(100) }, osType);
    await click(screen.getByText(en.pasteText));
    await advance(100);
    expect(s.events().length).toBeGreaterThan(2);
    return s;
  };

  it('says it when the connection ends in the middle', async () => {
    const s = await pasting();
    await act(async () => { s.socket.drop(); });
    expect(line()).toBe(en.inputLost);
    await advance(1_000);
    expect(line()).toBe(en.inputLost);
  });

  const KEYS = 'bcdefghijklmnopq';
  /** Keys typed during the paste: every press has gone out after it, and no release. */
  const onlyReleasesLeft = async () => {
    const s = await pasting();
    await act(async () => { for (const k of KEYS) press(s.canvas, k); for (const k of KEYS) release(s.canvas, k); });
    const keys = () => s.socket.sent.map((m) => m.event as { type: string; key: string } | undefined)
      .filter((e) => e && KEYS.includes(e.key)).map((e) => `${e!.type} ${e!.key}`);
    for (let i = 0; i < 10_000 && keys().length < KEYS.length; i++) await advance(1);
    expect(keys()).toEqual([...KEYS].map((k) => `key_down ${k}`));
    return s;
  };

  it('releases that cannot be sent after it are no loss', async () => {
    const s = await onlyReleasesLeft();
    s.socket.readyState = FakeSocket.CLOSED;
    await advance(200);
    expect(line()).toBeNull();
  });

  it('nor are they when the connection ends', async () => {
    const s = await onlyReleasesLeft();
    await act(async () => { s.socket.drop(); });
    expect(line()).toBeNull();
  });

  it('a second paste that waits behind them is a loss', async () => {
    const s = await onlyReleasesLeft();
    await click(screen.getByText(en.pasteText));
    await act(async () => { s.socket.drop(); });
    expect(line()).toBe(en.inputLost);
  });

  /** The socket takes nothing any more, and the page has not heard that it closed. */
  const stopsTaking = async (s: Awaited<ReturnType<typeof webSocket>>, keys: string[]) => {
    await act(async () => { for (const key of keys) { press(s.canvas, key); release(s.canvas, key); } });
    s.socket.readyState = FakeSocket.CLOSED;
    await advance(200);
  };

  it('says nothing when the operator closes the window in the middle', async () => {
    const s = await pasting();
    await s.closeWindow();
    await act(async () => { s.socket.drop(); });
    expect(line()).toBeNull();
  });

  it('says it when the operator switches to another transport in the middle', async () => {
    const s = await pasting('macos');
    const peers = stubWebRTC(mocks.connectWebRTC);
    await click(screen.getByTitle(en.switchTransport));
    const options = screen.getAllByText('WebRTC');
    await click(options[options.length - 1]);
    await advance(0);
    expect(peers).toHaveLength(1);
    expect(s.socket.close).toHaveBeenCalled();
    expect(line()).toBe(en.inputLost);
    // The old socket has nothing more to say.
    await s.message(OVERFLOW);
    expect(line()).toBe(en.inputLost);
    await click(screen.getByLabelText(en.warningDismiss));
    await s.message(OVERFLOW);
    expect(line()).toBeNull();
  });

  it('says nothing about the paste of a session that a new one replaced', async () => {
    const s = await pasting();
    await s.rerender({ connection: deepLink() });
    expect(s.socket.close).toHaveBeenCalled();
    expect(line()).toBeNull();
  });

  it('says it when keys typed meanwhile cannot be sent after it', async () => {
    const s = await pasting();
    await stopsTaking(s, ['b', 'c']);
    expect(warnings()).toEqual([en.inputLost]);
  });

  it('keys given up because view only was turned on get no line', async () => {
    const s = await pasting();
    await act(async () => { press(s.canvas, 'b'); press(s.canvas, 'c'); });
    await more('toggle-view-only');
    await advance(200);
    expect(line()).toBeNull();
  });

  it('says it when more keys are typed meanwhile than it keeps', async () => {
    const s = await pasting();
    for (let i = 0; i < 500; i++) { press(s.canvas, 'a'); release(s.canvas, 'a'); }
    expect(line()).toBeNull();
    await act(async () => { press(s.canvas, 'b'); });
    expect(line()).toBe(en.inputLost);
  });

  it('keys that only wait for the end of the paste get no line', async () => {
    const s = await pasting();
    await act(async () => { press(s.canvas, 'b'); release(s.canvas, 'b'); });
    await advance(10_000);
    expect(s.events().slice(-2)).toEqual(['key_down', 'key_up']);
    expect(line()).toBeNull();
  });

  it('a connection that ends after the paste says nothing about input', async () => {
    const s = await pasting();
    await advance(10_000);
    await act(async () => { s.socket.drop(); });
    expect(line()).toBeNull();
  });
});

describe('a click while the size of the picture changes', () => {
  const CHANGE = { type: 'monitor_switched', index: 0, reason: 'resolution_change', width: 800, height: 600 };
  const mouse = (el: Element) => act(async () => { fireEvent.mouseDown(el, { button: 0 }); fireEvent.mouseUp(el, { button: 0 }); });

  it('says to click again, once per change, and sends nothing', async () => {
    const s = await webRTC();
    await s.receive(CHANGE);
    await mouse(s.video());
    expect(line()).toBe(en.clickWaitsForPicture);
    await advance(1_000);
    await mouse(s.video());
    // The line is not renewed by the second click.
    await shownFor(en.clickWaitsForPicture, 1_000);
    expect(line()).toBeNull();
    expect(inputTypes(s.peer)).toEqual([]);

    await mouse(s.video());
    expect(inputTypes(s.peer)).toEqual(['mouse_down', 'mouse_up']);
    expect(line()).toBeNull();

    await s.receive(CHANGE);
    await mouse(s.video());
    expect(line()).toBe(en.clickWaitsForPicture);
  });

  it('a second change gives the line its full time again', async () => {
    const s = await webRTC();
    await s.receive(CHANGE);
    await mouse(s.video());
    await advance(3_000);
    await s.receive(CHANGE);
    await mouse(s.video());
    await shownFor(en.clickWaitsForPicture, 3_000);
    expect(line()).toBe(en.clickWaitsForPicture);
    await advance(3_000);
    expect(line()).toBeNull();
  });

  it('a move, a wheel step and a release get no line', async () => {
    const s = await webRTC();
    await s.receive(CHANGE);
    await act(async () => {
      fireEvent.mouseMove(s.video(), { clientX: 5, clientY: 5 });
      fireEvent.wheel(s.video(), { deltaY: 200 });
      fireEvent.mouseUp(s.video(), { button: 0 });
    });
    await advance(100);
    expect(inputTypes(s.peer)).toEqual([]);
    expect(line()).toBeNull();
  });
});

describe('input before the picture is there', () => {
  it('a click says that nothing is sent yet, one line at a time, and again when it has gone', async () => {
    const s = await gated();
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    expect(line()).toBe(en.inputWaitsForPicture);
    // The line that is there is not renewed.
    await advance(3_000);
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); press(s.video(), 'a'); });
    await shownFor(en.inputWaitsForPicture, 3_000);
    expect(line()).toBeNull();
    await act(async () => { press(s.video(), 'b'); });
    expect(line()).toBe(en.inputWaitsForPicture);
    expect(inputTypes(s.peer)).toEqual([]);
  });

  /** Clicks 3 s after the line came; a fresh hold gives it its full time again. */
  const isFresh = async (s: { video(): Element }) => {
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    await shownFor(en.inputWaitsForPicture, 3_000);
    expect(line()).toBe(en.inputWaitsForPicture);
    await advance(3_000);
    expect(line()).toBeNull();
  };

  it('a picture that is replaced starts a fresh hold', async () => {
    const s = await gated();
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    await advance(3_000);
    await s.picture();
    await s.track();
    await isFresh(s);
  });

  it('so does a new session', async () => {
    const s = await gated();
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    await advance(3_000);
    await s.rerender({ connection: { ...authorized(), osType: 'windows' } });
    await connected(s.peers[1]);
    await isFresh(s);
  });

  it('without a connection there is no line: the screen says why', async () => {
    mocks.connectWebRTC.mockImplementation(() => new Promise(() => {}));
    const view = await renderViewer(DesktopViewer, {
      connection: authorized(), host: fakeHost({ media: { attach: () => () => {} } }).host,
    });
    await act(async () => { fireEvent.mouseDown(view.video(), { button: 0 }); press(view.video(), 'a'); });
    expect(line()).toBeNull();
  });

  it('so does a key', async () => {
    const s = await gated();
    await act(async () => { press(s.video(), 'a'); });
    expect(line()).toBe(en.inputWaitsForPicture);
  });

  it('a move, a wheel step, a release, a repeat, a modifier alone and the fullscreen shortcut get no line', async () => {
    const s = await gated();
    Object.assign(document.documentElement, { requestFullscreen: vi.fn(async () => {}) });
    await act(async () => {
      const video = s.video();
      fireEvent.mouseMove(video, { clientX: 5, clientY: 5 });
      fireEvent.wheel(video, { deltaY: 200 });
      fireEvent.mouseUp(video, { button: 0 });
      release(video, 'a');
      fireEvent.keyDown(video, { key: 'a', code: 'KeyA', repeat: true });
      fireEvent.keyDown(video, { key: 'Shift', code: 'ShiftLeft', shiftKey: true });
      fireEvent.keyDown(video, { key: 'AudioVolumeUp', code: 'AudioVolumeUp' });
      fireEvent.keyDown(video, { key: 'F', code: 'KeyF', ctrlKey: true, altKey: true, shiftKey: true });
    });
    expect(document.documentElement.requestFullscreen).toHaveBeenCalled();
    Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
    expect(line()).toBeNull();
  });

  it('view only gets no line: the operator chose it', async () => {
    const s = await gated();
    await more('toggle-view-only');
    await act(async () => { press(s.video(), 'a'); fireEvent.mouseDown(s.video(), { button: 0 }); });
    expect(line()).toBeNull();
  });

  it('a session that is over gets no line', async () => {
    const { lifecycle, emit } = fakeLifecycle();
    const s = await gated({ lifecycle });
    await emit({ kind: 'replaced' });
    await act(async () => { press(s.video(), 'a'); });
    expect(line()).toBeNull();
  });

  it('nor does one that the device ended', async () => {
    const s = await gated();
    await s.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' });
    await act(async () => { press(s.video(), 'a'); });
    expect(screen.getByText(en.sessionEndedTitle)).toBeTruthy();
    expect(line()).toBeNull();
  });

  it('a chord with a modifier that is held since before the picture says how to go on', async () => {
    const s = await gated();
    const altF4 = (init = {}) => act(async () => { fireEvent.keyDown(s.video(), { key: 'F4', code: 'F4', altKey: true, ...init }); });
    await act(async () => { fireEvent.keyDown(s.video(), { key: 'Alt', code: 'AltLeft', altKey: true }); });
    await s.picture();
    await altF4({ repeat: true });
    expect(line()).toBeNull();
    await altF4();
    expect(line()).toBe(en.keyHeldTooEarly);
    expect(inputTypes(s.peer)).toEqual([]);
  });

  describe('typed as text', () => {
    const typing = async () => {
      const s = await gated();
      await s.receive({ type: 'input_capabilities', typeText: true });
      return { ...s, ime: screen.getByTestId('ime-capture') };
    };
    const insert = (el: Element, data: string | null) => act(async () => {
      fireEvent(el, new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true }));
    });

    it('a composition', async () => {
      const { ime } = await typing();
      await act(async () => { fireEvent.compositionStart(ime); fireEvent.compositionEnd(ime, { data: '' }); });
      expect(line()).toBeNull();
      await act(async () => { fireEvent.compositionStart(ime); fireEvent.compositionEnd(ime, { data: 'é' }); });
      expect(line()).toBe(en.inputWaitsForPicture);
    });

    it('a composition that ends only after the picture appeared', async () => {
      const s = await typing();
      await act(async () => { press(s.ime, 'x'); fireEvent.compositionStart(s.ime); });
      expect(line()).toBe(en.inputWaitsForPicture);
      await s.picture();
      await act(async () => { fireEvent.compositionEnd(s.ime, { data: 'é' }); });
      expect(line()).toBe(en.textTypedTooEarly);
      expect(s.peer.control.sent.some((m) => m.type === 'type_text')).toBe(false);
    });

    it('text without a composition', async () => {
      const { ime } = await typing();
      await insert(ime, null);
      expect(line()).toBeNull();
      await insert(ime, 'é');
      expect(line()).toBe(en.inputWaitsForPicture);
    });

    it('a composition that was open when the picture was replaced', async () => {
      const s = await typing();
      await s.picture();
      await act(async () => { fireEvent.compositionStart(s.ime); });
      await s.track();
      await act(async () => { fireEvent.compositionEnd(s.ime, { data: 'é' }); });
      expect(line()).toBe(en.inputWaitsForPicture);
      expect(s.peer.control.sent.some((m) => m.type === 'type_text')).toBe(false);
    });
  });
});

describe('a paste that the viewer stops itself', () => {
  it.each([['before', false], ['after', true]])('the picture was replaced while the clipboard was read, answered %s the next one', async (_when, shown) => {
    let answer!: (text: string) => void;
    const s = await gated({ readPasteText: () => new Promise((r) => { answer = r; }) });
    await s.receive({ type: 'input_capabilities', typeText: true });
    await s.picture();
    await click(screen.getByText(en.pasteText));
    await s.track();
    if (shown) await s.picture();
    await act(async () => { answer('secret'); });
    await advance(600);
    expect(line()).toBe(en.pasteStopped);
    expect(s.peer.control.sent.some((m) => m.type === 'type_text')).toBe(false);
  });

  it('Ctrl+V, still waiting for the clipboard when the picture was replaced', async () => {
    let read!: (text: string | null) => void;
    const { clipboard } = fakeHost().host;
    const s = await gated({ clipboard: { ...clipboard, readText: () => new Promise((r) => { read = r; }) } });
    await s.picture();
    await act(async () => { fireEvent.keyDown(s.video(), { key: 'v', code: 'KeyV', ctrlKey: true }); });
    await s.track();
    await act(async () => { read('copied here'); });
    await untilLine(en.pasteStopped);
    expect(inputTypes(s.peer)).toEqual([]);
  });

  it('its message stays beside one about a click, an unknown button or an unknown key, until it is closed', async () => {
    let answer!: (text: string) => void;
    const s = await gated({ readPasteText: () => new Promise((r) => { answer = r; }) });
    await s.picture();
    await click(screen.getByText(en.pasteText));
    await s.track();
    await act(async () => { answer('secret'); });
    await advance(600);
    expect(line()).toBe(en.pasteStopped);
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    await s.picture();
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 3 }); });
    expect(line()).toBe(en.mouseButtonNotSent);
    expect(warnings()).toEqual([en.pasteStopped]);
    await advance(60_000);
    expect(line()).toBe(en.pasteStopped);
    await click(screen.getByLabelText(en.warningDismiss));
    expect(line()).toBeNull();
  });

  it('its message goes when the text is pasted again', async () => {
    const s = await webRTC({ readPasteText: async () => 'again' });
    await s.receive({ type: 'input_capabilities', typeText: true });
    await s.receive({ type: 'type_text_result', ok: false });
    expect(warnings()).toHaveLength(1);
    await click(screen.getByText(en.pasteText));
    await advance(10);
    expect(warnings()).toEqual([]);
  });

  it('nor does an unknown button remove the line that the device did not take the text', async () => {
    const s = await webRTC();
    await s.receive({ type: 'type_text_result', ok: false });
    const shown = line();
    expect(shown).toBeTruthy();
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 3 }); });
    expect(warnings()).toEqual([shown]);
  });

  it('nor does "Send clipboard to remote" before the next picture', async () => {
    const s = await gated();
    await s.receive({ type: 'type_text_result', ok: false });
    const shown = line();
    expect(shown).toBeTruthy();
    await act(async () => { s.peer.clipboard.receive({ type: 'status', hostToViewer: true, viewerToHost: true, chunked: true }); });
    for (const button of document.querySelectorAll('button[aria-expanded="false"]')) {
      if (!screen.queryByText(en.clipboardSendToRemote)) await click(button);
    }
    await click(screen.getByText(en.clipboardSendToRemote));
    expect(warnings()).toEqual([shown]);
  });

  it('a new session does not begin with it', async () => {
    const s = await webRTC();
    await s.receive({ type: 'type_text_result', ok: false });
    expect(line()).toBeTruthy();
    await s.rerender({ connection: { ...authorized(), osType: 'windows' } });
    expect(line()).toBeNull();
    await connected(s.peers[1]);
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 3 }); });
    expect(line()).toBe(en.mouseButtonNotSent);
  });

  it('another line about the clipboard does make room', async () => {
    const s = await gated();
    await click(screen.getByText(en.pasteText));
    expect(line()).toBe(en.inputWaitsForPicture);
    await s.picture();
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 3 }); });
    expect(line()).toBe(en.mouseButtonNotSent);
  });

  it('Ctrl+Alt+Del that did not work is said too', async () => {
    const s = await webRTC();
    await s.receive({ type: 'type_text_result', ok: false });
    await s.receive({ type: 'sas_result', ok: false });
    expect(line()).toBe(en.sasFailed);
  });

  it.each<[string, (s: Awaited<ReturnType<typeof gated>>, emit: ReturnType<typeof fakeLifecycle>['emit']) => Promise<void>]>([
    ['the host', async (_s, emit) => { await emit({ kind: 'replaced' }); }],
    ['the device', async (s) => { await s.receive({ type: 'session_ending', reason: 'idle_timeout_exceeded' }); }],
  ])('Paste Text and Ctrl+V say nothing when %s ended the session meanwhile', async (_who, end) => {
    const { lifecycle, emit } = fakeLifecycle();
    let answer!: (text: string) => void;
    let read!: (text: string | null) => void;
    const { clipboard } = fakeHost().host;
    const s = await gated({
      lifecycle,
      readPasteText: () => new Promise((r) => { answer = r; }),
      clipboard: { ...clipboard, readText: () => new Promise((r) => { read = r; }) },
    });
    await s.picture();
    await click(screen.getByText(en.pasteText));
    await act(async () => { fireEvent.keyDown(s.video(), { key: 'v', code: 'KeyV', ctrlKey: true }); });
    await end(s, emit);
    await act(async () => { answer('secret'); read('copied here'); });
    for (let i = 0; i < 20; i++) {
      await act(async () => { await new Promise((r) => { realSetTimeout(r, 5); }); });
      await advance(50);
    }
    expect(line()).toBeNull();
    expect(inputTypes(s.peer)).toEqual([]);
  });

  it('a paste that the operator cancels gets no line', async () => {
    const s = await webRTC({ readPasteText: async () => 'x'.repeat(50_000) });
    await s.receive({ type: 'input_capabilities', typeText: true });
    await click(screen.getByText(en.pasteText));
    await click(screen.getByTitle(en.cancelPaste));
    await advance(1_000);
    expect(line()).toBeNull();
  });
});

describe('a connection that takes nothing', () => {
  it('closed: a click and a key say so; a move, a wheel step and a key-up do not', async () => {
    const s = await webRTC();
    const video = s.video();
    press(video, 'a');
    s.peer.input.readyState = 'closed';
    await act(async () => {
      fireEvent.mouseMove(video, { clientX: 5, clientY: 5 });
      fireEvent.wheel(video, { deltaY: 200 });
      release(video, 'a');
    });
    await advance(100);
    expect(line()).toBeNull();
    await act(async () => { fireEvent.mouseDown(video, { button: 0 }); });
    expect(line()).toBe(en.inputNotDelivered);
    await shownFor(en.inputNotDelivered);
    await act(async () => { press(video, 'b'); });
    expect(line()).toBe(en.inputNotDelivered);
  });

  it('closed: the release of a button that was down says so', async () => {
    const s = await webRTC();
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    s.peer.input.readyState = 'closed';
    expect(line()).toBeNull();
    await act(async () => { fireEvent.mouseUp(s.video(), { button: 0 }); });
    expect(line()).toBe(en.inputNotDelivered);
  });

  it('backed up: a key says so, a wheel step does not', async () => {
    const channel = new FakeChannel('input-r', []);
    const peers = stubWebRTC(mocks.connectWebRTC);
    const stubbed = mocks.connectWebRTC.getMockImplementation()!;
    mocks.connectWebRTC.mockImplementation(async (...args) => ({ ...(await stubbed(...args)), openReliableInput: () => channel }));
    const view = await renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost(NATIVE).host });
    await connected(peers[0]);
    await act(async () => { peers[0].control.receive({ type: 'input_capabilities', reliableInput: true, inputEpoch: 1, geoEpoch: 1 }); });
    channel.bufferedAmount = 64 << 20;
    await act(async () => { fireEvent.wheel(view.video(), { deltaY: 200 }); });
    expect(channel.sent.map((m) => m.type)).toEqual(['input_reset']);
    expect(line()).toBeNull();
    await act(async () => { press(view.video(), 'a'); });
    expect(line()).toBe(en.inputBackedUp);
  });

  it('a mouse button that the device does not take', async () => {
    const s = await webRTC();
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 3 }); });
    expect(line()).toBe(en.mouseButtonNotSent);
    expect(inputTypes(s.peer)).toEqual([]);
  });

  it.each([['ContextMenu'], ['F13'], ['BrowserBack']])('a key that the device does not take: %s', async (key) => {
    const s = await webRTC();
    await act(async () => { fireEvent.keyDown(s.video(), { key, code: key, repeat: true }); });
    expect(line()).toBeNull();
    await act(async () => { fireEvent.keyDown(s.video(), { key, code: key }); });
    expect(line()).toBe(en.keyNotSent);
    expect(inputTypes(s.peer)).toEqual([]);
  });

  it.each([['AudioVolumeUp'], ['AudioVolumeMute'], ['MediaPlayPause'], ['LaunchMediaPlayer'], ['Unidentified'], ['Fn'], ['Process'], [''], ['Compose'], ['ZenkakuHankaku'], ['BrightnessUp']])(
    'no line for a key that acts here or one without a name: "%s"',
    async (key) => {
      const s = await webRTC();
      await act(async () => { fireEvent.keyDown(s.video(), { key, code: '' }); });
      expect(line()).toBeNull();
      expect(inputTypes(s.peer)).toEqual([]);
    },
  );

  it('view only gets no line for either', async () => {
    const s = await webRTC();
    await more('toggle-view-only');
    await act(async () => {
      fireEvent.mouseDown(s.video(), { button: 3 });
      fireEvent.keyDown(s.video(), { key: 'F13', code: 'F13' });
    });
    expect(line()).toBeNull();
  });
});

describe('a screen reader', () => {
  it('finds one polite place, there before any text, and hears each line once', async () => {
    const s = await gated();
    const region = screen.getByTestId('input-notice');
    expect(region.getAttribute('role')).toBe('status');
    expect(region.textContent).toBe('');
    const heard: string[] = [];
    new MutationObserver(() => { heard.push(region.textContent ?? ''); })
      .observe(region, { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 5; i++) {
      await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    }
    expect(heard).toEqual([en.inputWaitsForPicture]);
    // An older text, from the toolbar.
    await s.picture();
    s.peer.input.readyState = 'closed';
    await act(async () => { press(s.video(), 'a'); });
    expect(heard).toEqual([en.inputWaitsForPicture, en.inputNotDelivered]);
    expect(screen.getByTestId('input-notice')).toBe(region);
  });
});

describe('Ctrl+Alt+Del and Lock', () => {
  it.each([
    ['sas_result', en.sasFailed],
    ['lock_result', en.lockFailed],
  ])('%s with ok: false says that it did not happen', async (type, text) => {
    const s = await webRTC();
    await s.receive({ type, ok: false, error: 'E_AGENT 1' });
    expect(line()).toBe(text);
    expect(document.body.textContent).not.toContain('E_AGENT');
    await shownFor(text);
    // That the computer is not locked stays on the screen.
    expect(line()).toBe(type === 'lock_result' ? text : null);
  });

  it('"could not be locked" goes when the lock is sent again', async () => {
    const s = await webRTC();
    await s.receive({ type: 'lock_result', ok: false });
    await sendKeys('Win+L');
    expect(line()).toBeNull();
  });

  it('ok: true says nothing, also when it could not be verified', async () => {
    const s = await webRTC();
    await s.receive({ type: 'lock_result', ok: true });
    await s.receive({ type: 'sas_result', ok: true, verificationSupported: true, verified: true });
    expect(warn).not.toHaveBeenCalled();
    await s.receive({ type: 'sas_result', ok: true, verificationSupported: true, verified: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(line()).toBeNull();
  });

  it('"sent" goes away when "did not work" comes, and the other way round', async () => {
    const s = await webRTC();
    await sendKeys('Ctrl+Alt+Del');
    expect(screen.getByText(en.sasSent)).toBeTruthy();
    await s.receive({ type: 'sas_result', ok: false });
    expect(line()).toBe(en.sasFailed);
    expect(screen.queryByText(en.sasSent)).toBeNull();
    await sendKeys('Ctrl+Alt+Del');
    expect(screen.getByText(en.sasSent)).toBeTruthy();
    expect(line()).toBeNull();
    await advance(2_100);
    expect(screen.queryByText(en.sasSent)).toBeNull();
  });

  it('nor do both stay when the picture is replaced in between', async () => {
    const s = await gated();
    await s.picture();
    await s.receive({ type: 'sas_result', ok: false });
    await s.track();
    await s.picture();
    await sendKeys('Ctrl+Alt+Del');
    expect(screen.getByText(en.sasSent)).toBeTruthy();
    expect(line()).toBeNull();
  });

  it('before the picture it is not sent, and not said to be', async () => {
    const s = await gated();
    await sendKeys('Ctrl+Alt+Del');
    expect(line()).toBe(en.inputWaitsForPicture);
    expect(screen.queryByText(en.sasSent)).toBeNull();
    expect(s.peer.control.sent.some((m) => m.type === 'send_sas')).toBe(false);
  });

  it('on a closed channel they say that it did not happen, and not that it was sent', async () => {
    const s = await webRTC();
    await sendKeys('Ctrl+Alt+Del');
    expect(screen.getByText(en.sasSent)).toBeTruthy();
    await advance(2_100);
    s.peer.control.readyState = 'closed';
    await sendKeys('Ctrl+Alt+Del');
    expect(line()).toBe(en.sasFailed);
    expect(screen.queryByText(en.sasSent)).toBeNull();
    await sendKeys('Win+L');
    expect(warnings()).toEqual([en.lockFailed]);
  });
});
