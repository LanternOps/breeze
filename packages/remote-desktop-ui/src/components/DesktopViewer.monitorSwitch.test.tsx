import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authorized, connected, fakeHost, press, release, renderViewer, stubWebRTC, type Log,
} from '../__tests__/viewerHarness';
import { ClipboardReadRefusedError } from '../clipboardSync';
import type { PeerMediaContext, RemoteDesktopHost } from '../host';
import { en } from '../strings/en';

const mocks = vi.hoisted(() => ({ endDesktopSession: vi.fn(), connectWebRTC: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  endDesktopSession: mocks.endDesktopSession,
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));

import DesktopViewer from './DesktopViewer';

let log: Log;
const realSetTimeout = setTimeout;

beforeEach(() => {
  vi.useFakeTimers();
  log = [];
  mocks.connectWebRTC.mockReset();
  mocks.endDesktopSession.mockReset().mockImplementation(async () => { log.push('end'); return 'ended'; });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  // A reconnect asks for the ICE servers first.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  // Mouse moves are coalesced per frame; run the frame at once.
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LEFT = { index: 0, name: 'Left', width: 1920, height: 1080, isPrimary: true };
/** The same size as LEFT: its frames cannot be told apart by their size. */
const TWIN = { index: 1, name: 'Twin', width: 1920, height: 1080, isPrimary: false };
const WIDE = { index: 2, name: 'Wide', width: 2560, height: 1440, isPrimary: false };
const WIDE_TWIN = { index: 3, name: 'Wide twin', width: 2560, height: 1440, isPrimary: false };
type Display = typeof LEFT;

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const line = () => [en.clickWaitsForPicture, en.monitorSwitchStalled, en.inputWaitsForPicture, en.pasteStopped]
  .find((text) => screen.queryByText(text)) ?? null;

async function session(overrides: Partial<RemoteDesktopHost> = {}, frameSeen = true) {
  const peers = stubWebRTC(mocks.connectWebRTC, log);
  const attached: PeerMediaContext[] = [];
  const { host } = fakeHost({
    media: { attach: (ctx) => { attached.push(ctx); return () => {}; } },
    readPasteText: vi.fn(async () => 'secret'),
    ...overrides,
  });
  const view = await renderViewer(DesktopViewer, { connection: authorized(), host });
  const s = {
    ...view,
    host,
    peers,
    attached,
    peer: peers[0],
    receive: (message: Record<string, unknown>) => act(async () => { s.peer.control.receive(message); }),
    /** The agent says which monitor the session is on. */
    answer: ({ index, width, height }: Display, reason?: string) =>
      s.receive({ type: 'monitor_switched', index, width, height, ...(reason && { reason }) }),
    /** A frame that is on the screen now and arrived `age` ms ago; null: the browser does not say. */
    frame: ({ width, height }: { width: number; height: number }, age: number | null = 0) => act(async () => {
      const now = performance.now();
      attached[attached.length - 1]!.framePresented({ width, height, presentedAt: now, ...(age !== null && { receivedAt: now - age }) });
    }),
    choose: ({ width, height }: Display, nth = 0) => act(async () => {
      fireEvent.click(view.container.querySelectorAll(`button[title*="${width}x${height}"]`)[nth]!);
    }),
    chooseTwin: () => s.choose(TWIN, 1),
    operate: () => operate(view.video()),
  };
  if (host.media) await act(async () => { peers[0].videoTrack(); });
  await connected(peers[0]);
  await s.receive({ type: 'monitors', monitors: [LEFT, TWIN, WIDE, WIDE_TWIN] });
  await s.receive({ type: 'input_capabilities', typeText: true, keyCodes: true });
  if (host.media) {
    await act(async () => { attached[0].markFirstFrame(); });
    if (frameSeen) await s.frame(LEFT);
  }
  await advance(100);
  log.length = 0;
  return s;
}

const click = (el: Element) => act(async () => { fireEvent.click(el); });
async function sendKeys(label: string) {
  await click(screen.getByText('Send Keys'));
  await click(screen.getByText(label));
}

/** Everything an operator can send: pointer, wheel, keys, both pastes, the special keys. */
async function operate(video: Element) {
  await act(async () => {
    fireEvent.mouseMove(video, { clientX: 5, clientY: 5 });
    fireEvent.mouseDown(video, { button: 0 });
    fireEvent.mouseUp(video, { button: 0 });
    fireEvent.wheel(video, { deltaY: 200 });
    press(video, 'a');
    release(video, 'a');
    fireEvent.keyDown(video, { key: 'v', code: 'KeyV', ctrlKey: true });
    fireEvent.keyUp(video, { key: 'v', code: 'KeyV', ctrlKey: true });
  });
  await click(screen.getByText('Paste Text'));
  await sendKeys('Ctrl+Alt+Del');
  await sendKeys('Win+L');
  await sendKeys('Alt+Tab');
}

const INPUT = /key_|mouse_|type_text|send_sas|lock_workstation|release_held_input|^clipboard:/;
const sent = () => log.filter((entry) => INPUT.test(entry));
const count = (entry: string) => log.filter((e) => e === entry).length;
/** Whether a click reaches the remote now. */
async function open(s: { video(): Element }) {
  const before = sent().length;
  await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); fireEvent.mouseUp(s.video(), { button: 0 }); });
  return sent().length > before;
}

describe('a monitor switch in a browser host', () => {
  it('sends 0 events between the request and the first new frame, whatever the operator does', async () => {
    const s = await session();
    await s.choose(WIDE);
    expect(log).toEqual(['control:switch_monitor']);
    await s.operate();
    await s.frame(LEFT);
    await s.operate();
    await s.answer(WIDE);
    await s.operate();
    await s.frame(LEFT);
    await s.operate();
    expect(sent()).toEqual([]);

    await s.frame(WIDE);
    expect(sent()).toEqual([]);
    await s.operate();
    await advance(400);
    for (const type of ['input:mouse_move', 'input:mouse_down', 'input:mouse_up', 'input:mouse_scroll', 'input:key_down', 'input:key_press', 'control:type_text', 'control:send_sas', 'control:lock_workstation']) {
      expect(sent(), type).toContain(type);
    }
  });

  it('releases what is held before it asks, and does not send its release again', async () => {
    const s = await session();
    press(s.video(), 'a');
    fireEvent.mouseDown(s.video(), { button: 0 });
    log.length = 0;
    await s.choose(WIDE);
    expect(log).toEqual(['input:key_up', 'input:mouse_up', 'control:switch_monitor']);
    await s.answer(WIDE);
    await s.frame(WIDE);
    release(s.video(), 'a');
    fireEvent.mouseUp(s.video(), { button: 0 });
    expect(sent()).toEqual(['input:key_up', 'input:mouse_up']);
  });

  it('a paste that is under way is cut off and says so', async () => {
    let read!: (text: string) => void;
    const s = await session({ readPasteText: () => new Promise((r) => { read = r; }) });
    await click(screen.getByText('Paste Text'));
    await s.choose(WIDE);
    await act(async () => { read('secret'); });
    await s.answer(WIDE);
    await s.frame(WIDE);
    await advance(100);
    expect(sent()).toEqual([]);
    expect(line()).toBe(en.pasteStopped);
  });

  it.each([
    ['Ctrl+V', async (s: { video(): Element }) => { fireEvent.keyDown(s.video(), { key: 'v', code: 'KeyV', ctrlKey: true }); }, en.pasteStopped],
    ['Send clipboard', async () => {
      await click(screen.getByTestId('clipboard-chip'));
      await click(screen.getByTestId('clipboard-send-remote'));
    }, en.clickWaitsForPicture],
  ])('%s does not send a clipboard that was read before the switch', async (_what, start, text) => {
    let read!: (text: string) => void;
    const { host } = fakeHost();
    const s = await session({ clipboard: { ...host.clipboard, readText: () => new Promise<string>((r) => { read = r; }) } });
    await start(s);
    await advance(10);
    await s.choose(WIDE);
    await act(async () => { read('secret'); });
    // The content is hashed off the main thread, which fake timers do not wait for.
    for (let i = 0; i < 100 && !line() && !sent().length; i++) {
      await act(async () => { await new Promise<void>((r) => realSetTimeout(r, 5)); });
    }
    expect(sent()).toEqual([]);
    expect(line()).toBe(text);
    await s.answer(WIDE);
    await s.frame(WIDE);
    await advance(1_000);
    expect(sent()).toEqual([]);
  });

  it('a frame of the new size that was shown before the answer opens it with the answer', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.frame(WIDE);
    expect(await open(s)).toBe(false);
    await s.answer(WIDE);
    expect(await open(s)).toBe(true);
  });

  it('takes the stream size rounded down to even as the announced one', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.answer({ ...WIDE, width: 1367, height: 769 });
    await s.frame({ width: 1366, height: 768 });
    expect(await open(s)).toBe(true);
  });

  describe('between monitors of one size', () => {
    it('a frame that arrived before the answer, or just after it, may be of the old monitor', async () => {
      const s = await session();
      await s.chooseTwin();
      await s.frame(TWIN);
      await s.answer(TWIN);
      await advance(100);
      await s.frame(TWIN); // arrived 100 ms after the answer
      expect(await open(s)).toBe(false);
      await advance(400);
      await s.frame(TWIN, 450); // shown late, arrived 50 ms after the answer
      expect(await open(s)).toBe(false);
      await s.frame(TWIN, 260); // 240 ms
      expect(await open(s)).toBe(false);
      await s.frame(TWIN, 240); // 260 ms
      expect(await open(s)).toBe(true);
    });

    it('without a time of arrival it waits until no old frame can still be shown', async () => {
      const s = await session();
      await s.chooseTwin();
      await s.answer(TWIN);
      await advance(990);
      await s.frame(TWIN, null);
      expect(await open(s)).toBe(false);
      await advance(20);
      await s.frame(TWIN, null);
      expect(await open(s)).toBe(true);
    });

    it('an arrival later than the frame was shown is no time of arrival', async () => {
      const s = await session();
      await s.chooseTwin();
      await s.answer(TWIN);
      await advance(100);
      await s.frame(TWIN, -5_000);
      expect(await open(s)).toBe(false);
    });

    it('a second switch that fails does not start the time anew', async () => {
      const s = await session();
      await s.chooseTwin();
      await s.choose(WIDE);
      await s.answer(TWIN);
      await advance(200);
      await s.answer(TWIN);
      await advance(100);
      await s.frame(TWIN);
      expect(await open(s)).toBe(true);
    });

    it('steady frames whose arrival is far too early count by when they were shown', async () => {
      const s = await session();
      await advance(20_000);
      await s.chooseTwin();
      await s.answer(TWIN);
      const steady = async (ms: number) => {
        for (let t = 0; t < ms; t += 100) {
          await advance(100);
          await s.frame(TWIN, performance.now()); // receivedAt: 0
        }
      };
      await steady(900);
      expect(await open(s)).toBe(false);
      await steady(200);
      expect(await open(s)).toBe(true);
    });

    it('a frame that was shown 9 s after it arrived still counts by its arrival', async () => {
      const s = await session();
      await advance(20_000);
      await s.chooseTwin();
      await s.answer(TWIN);
      await advance(9_000);
      await s.frame(TWIN, 9_000);
      expect(await open(s)).toBe(false);
    });
  });

  it('a frame of the size of the old monitor proves nothing when that size changed just before', async () => {
    const s = await session();
    // The old monitor takes the size of the wide one; its frames are still on their way.
    await s.receive({ type: 'monitor_switched', index: 0, reason: 'resolution_change', width: WIDE.width, height: WIDE.height });
    await s.choose(WIDE);
    await s.answer(WIDE);
    await s.frame(WIDE);
    expect(await open(s)).toBe(false);
    await advance(300);
    await s.frame(WIDE);
    expect(await open(s)).toBe(true);
  });

  it.each([
    ['a switch that failed', WIDE],
    ['the active monitor chosen again', LEFT],
  ])('%s opens with the answer, also when no frame ever comes', async (_what, chosen) => {
    const s = await session();
    await s.choose(chosen);
    expect(await open(s)).toBe(false);
    await s.answer(LEFT);
    expect(await open(s)).toBe(true);
    log.length = 0;
    await advance(60_000);
    expect(count('control:request_keyframe')).toBe(0);
    expect(line()).toBeNull();
    expect(await open(s)).toBe(true);
  });

  it('a switch that failed opens with an answer that gives no size, each time', async () => {
    const s = await session();
    const answerLeft = () => s.receive({ type: 'monitor_switched', index: LEFT.index });
    await s.choose(WIDE);
    await answerLeft();
    expect(await open(s)).toBe(true);
    await s.choose(WIDE);
    await s.answer(WIDE);
    await s.frame(WIDE);
    await s.choose(LEFT);
    await s.receive({ type: 'monitor_switched', index: WIDE.index });
    expect(await open(s)).toBe(true);
  });

  it.each([
    ['a size the old monitor had long ago proves nothing against the new one', [WIDE, LEFT], 'resolution_change', true],
    ['the size the agent gave last for the old monitor is an old one', [WIDE], undefined, false],
  ])('%s', async (_what, sizes, reason, opens) => {
    const s = await session();
    for (const { width, height } of sizes) await s.answer({ ...LEFT, width, height }, reason);
    Object.defineProperties(s.video(), { videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
    await s.choose(WIDE);
    await s.answer(WIDE);
    await s.frame(WIDE);
    expect(await open(s)).toBe(opens);
  });

  it('the active monitor chosen twice opens with the last answer only', async () => {
    const s = await session();
    await s.choose(LEFT);
    await s.choose(LEFT);
    await s.answer(LEFT);
    expect(await open(s)).toBe(false);
    await s.answer(LEFT);
    expect(await open(s)).toBe(true);
  });

  it('of two switches in quick succession only the last counts', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.chooseTwin();
    await s.answer(WIDE);
    await s.frame(WIDE);
    await advance(300);
    await s.frame(WIDE);
    expect(await open(s)).toBe(false);
    await s.answer(TWIN);
    await s.frame(TWIN); // the size of the first monitor too
    expect(await open(s)).toBe(false);
    await advance(300);
    await s.frame(TWIN);
    expect(await open(s)).toBe(true);
    expect(count('control:switch_monitor')).toBe(2);
  });

  it('of two switches a frame in the size of the second may be of the first', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.choose(WIDE_TWIN, 1);
    await s.frame(WIDE);
    await s.answer(WIDE);
    expect(await open(s)).toBe(false);
    await s.answer(WIDE_TWIN);
    await s.frame(WIDE);
    expect(await open(s)).toBe(false);
    await advance(300);
    await s.frame(WIDE_TWIN);
    expect(await open(s)).toBe(true);
  });

  it('a late frame in the size of the old monitor waits longer when another size was announced', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.answer(WIDE);
    await advance(900);
    await s.frame(LEFT);
    expect(await open(s)).toBe(false);
    // The stream may have another size than announced: no dead end.
    await advance(200);
    await s.frame(LEFT);
    expect(await open(s)).toBe(true);
  });

  it('there and back at once does not open between the answers, nor on a frame of the monitor in the middle', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.choose(LEFT);
    await s.answer(WIDE);
    await s.frame(WIDE);
    expect(await open(s)).toBe(false);
    await s.answer(LEFT);
    expect(await open(s)).toBe(false);
    await s.frame(LEFT);
    expect(await open(s)).toBe(false);
    await advance(300);
    await s.frame(WIDE);
    expect(await open(s)).toBe(false);
    await s.frame(LEFT);
    expect(await open(s)).toBe(true);
  });

  it('a second switch that fails leaves the monitor of the first', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.chooseTwin();
    await s.answer(WIDE);
    await s.answer(WIDE);
    await s.frame(LEFT);
    expect(await open(s)).toBe(false);
    await s.frame(WIDE);
    expect(await open(s)).toBe(true);
  });

  it('an answer that comes after input opened closes it again', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.answer(LEFT); // about the desktop, not about the switch
    expect(await open(s)).toBe(true);
    await s.answer(WIDE);
    await s.frame(LEFT);
    expect(await open(s)).toBe(false);
    await s.frame(WIDE);
    expect(await open(s)).toBe(true);
  });

  it('releases what is held when the agent moves to another monitor by itself', async () => {
    const s = await session();
    press(s.video(), 'a');
    log.length = 0;
    await s.answer(WIDE);
    expect(sent()).toEqual(['input:key_up']);
    expect(await open(s)).toBe(false);
  });

  it('the agent naming the monitor that is on the screen closes nothing', async () => {
    const s = await session();
    await s.answer(LEFT);
    expect(await open(s)).toBe(true);
  });

  it('the old monitor moving during the switch is no answer', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.answer(LEFT, 'origin_change');
    await s.frame(LEFT);
    expect(await open(s)).toBe(false);
    await s.answer(WIDE);
    await s.frame(WIDE);
    expect(await open(s)).toBe(true);
  });

  it('a resolution change during the switch is no answer, and both holds end', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.answer(LEFT, 'resolution_change');
    await s.frame(LEFT);
    expect(await open(s)).toBe(false);
    await s.answer(WIDE);
    const grown = { ...WIDE, width: 3840, height: 2160 };
    await s.answer(grown, 'resolution_change');
    await s.frame(LEFT);
    expect(await open(s)).toBe(false);
    Object.defineProperties(s.video(), { videoWidth: { value: 3840 }, videoHeight: { value: 2160 } });
    await s.frame(grown);
    expect(await open(s)).toBe(true);
  });

  it('a switch during a reconnect ends with the old connection; the new one opens as always', async () => {
    const s = await session();
    await s.choose(WIDE);
    await act(async () => { s.peer.callbacks.onDisconnected(); });
    await advance(3_000);
    expect(s.peers).toHaveLength(2);
    await act(async () => { s.peers[1].videoTrack(); });
    await connected(s.peers[1]);
    log.length = 0;
    expect(await open(s)).toBe(false);
    // The answer on the old connection is about nothing any more.
    await s.answer(WIDE);
    await act(async () => { s.attached[s.attached.length - 1]!.markFirstFrame(); });
    expect(await open(s)).toBe(true);
    await advance(7_000);
    expect(line()).toBeNull();
  });

  it('a late answer on the old connection does not close the new one', async () => {
    const s = await session();
    await act(async () => {
      // React does not render inside one act(), so the old channel is still listened to.
      s.peer.callbacks.onDisconnected();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(s.peers).toHaveLength(2);
      s.peers[1].videoTrack();
      const before = log.length;
      s.peer.control.receive({ type: 'monitor_switched', index: 2, width: WIDE.width, height: WIDE.height });
      // It did run: it still asks for a keyframe after a switch.
      expect(log.slice(before)).toContain('control:request_keyframe');
    });
    await connected(s.peers[1]);
    await act(async () => { s.attached[s.attached.length - 1]!.markFirstFrame(); });
    expect(await open(s)).toBe(true);
  });

  it('with the control channel down nothing is asked for and input stays as it was', async () => {
    const s = await session();
    s.peer.control.readyState = 'closed';
    await s.choose(WIDE);
    expect(count('control:switch_monitor')).toBe(0);
    expect(await open(s)).toBe(true);
  });

  it('a new track of the same connection does not end the wait', async () => {
    const s = await session();
    await s.choose(WIDE);
    await act(async () => { s.peer.videoTrack(); });
    await act(async () => { s.attached[s.attached.length - 1]!.markFirstFrame(); });
    expect(await open(s)).toBe(false);
    await s.answer(WIDE);
    await s.frame(WIDE);
    expect(await open(s)).toBe(true);
  });

  it('a track that is no longer the current one cannot open it', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.answer(WIDE);
    await act(async () => { s.peer.videoTrack(); });
    await act(async () => { s.attached[s.attached.length - 1]!.markFirstFrame(); });
    await act(async () => {
      s.attached[0].framePresented({ width: WIDE.width, height: WIDE.height, presentedAt: performance.now() });
    });
    expect(await open(s)).toBe(false);
  });

  it('view only: nothing is sent and a click says nothing; input opens as always after it', async () => {
    const s = await session();
    await click(screen.getByTitle('More options'));
    await click(screen.getByTestId('toggle-view-only'));
    log.length = 0;
    await s.choose(WIDE);
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
    expect(line()).toBeNull();
    await s.answer(WIDE);
    await s.frame(WIDE);
    expect(sent()).toEqual([]);
    await click(screen.getByTestId('toggle-view-only'));
    expect(await open(s)).toBe(true);
  });

  it('a hidden tab asks for nothing and does not count the time', async () => {
    const s = await session();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await s.choose(WIDE);
    await s.answer(WIDE);
    log.length = 0;
    await advance(60_000);
    expect(count('control:request_keyframe')).toBe(0);
    expect(line()).toBeNull();
    hidden.mockReturnValue(false);
    await advance(1_000);
    expect(count('control:request_keyframe')).toBe(1);
    await s.frame(WIDE);
    expect(await open(s)).toBe(true);
  });

  it('an agent that never answers: a keyframe a second, a line after 5 s, and a way out', async () => {
    const s = await session();
    await s.choose(WIDE);
    log.length = 0;
    await advance(4_999);
    expect(count('control:request_keyframe')).toBe(4);
    expect(line()).toBeNull();
    await advance(1);
    expect(line()).toBe(en.monitorSwitchStalled);
    await s.frame(LEFT);
    expect(await open(s)).toBe(false);
    // The line stays for as long as it is true, also over clicks.
    await advance(20_000);
    expect(line()).toBe(en.monitorSwitchStalled);

    // Choosing again works, though the first request never got its answer.
    await s.choose(WIDE);
    expect(line()).toBeNull();
    await s.answer(WIDE);
    await s.frame(WIDE);
    expect(await open(s)).toBe(true);
    log.length = 0;
    await advance(10_000);
    expect(count('control:request_keyframe')).toBe(0);
    expect(line()).toBeNull();
  });

  describe('after a wait that could not end', () => {
    /** Two monitors of one size, and the only frame came too early to prove anything. */
    async function stuck() {
      const s = await session();
      await s.chooseTwin();
      await s.answer(TWIN);
      await s.frame(TWIN);
      await advance(6_000);
      expect(line()).toBe(en.monitorSwitchStalled);
      return s;
    }

    it('a monitor of another size opens with its only frame', async () => {
      const s = await stuck();
      await s.choose(WIDE);
      await s.answer(WIDE);
      expect(await open(s)).toBe(false);
      await s.frame(WIDE);
      expect(await open(s)).toBe(true);
    });

    it('also when that frame came before the answer', async () => {
      const s = await stuck();
      await s.choose(WIDE);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
      await s.answer(WIDE);
      expect(await open(s)).toBe(true);
    });

    it('the same monitor again, or a switch that fails, does not open on the picture that proved nothing', async () => {
      const s = await stuck();
      await s.chooseTwin();
      await s.answer(TWIN);
      expect(await open(s)).toBe(false);
      await s.choose(WIDE);
      await s.answer(TWIN);
      expect(await open(s)).toBe(false);
      await s.frame(TWIN);
      expect(await open(s)).toBe(true);
    });

    it('a late frame of the monitor in the middle proves nothing', async () => {
      const s = await session();
      await s.choose(WIDE);
      await s.answer(WIDE);
      await advance(6_000);
      await s.choose(WIDE_TWIN, 1);
      await s.answer(WIDE_TWIN);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
    });

    it('nor does one whose size was not the announced one', async () => {
      const s = await session();
      await s.chooseTwin();
      await s.answer(TWIN);
      await s.frame(WIDE);
      await s.frame(TWIN);
      await s.choose(WIDE);
      await s.answer(WIDE);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
    });

    it('nor when its size changed after its answer', async () => {
      const s = await session();
      await s.chooseTwin();
      await s.answer(TWIN);
      await s.answer({ ...TWIN, width: WIDE.width, height: WIDE.height }, 'origin_change');
      await s.answer(TWIN, 'origin_change');
      await s.choose(WIDE);
      await s.answer(WIDE);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
    });

    it('nor when the agent did not say how large it is', async () => {
      const s = await session();
      await s.chooseTwin();
      await s.receive({ type: 'monitor_switched', index: TWIN.index });
      await s.choose(WIDE);
      await s.answer(WIDE);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
    });
  });

  it('a frame seen before the agent moved on by itself proves nothing', async () => {
    const s = await session();
    await s.chooseTwin();
    await s.answer(TWIN);
    await s.frame(WIDE);
    await s.answer(WIDE);
    expect(await open(s)).toBe(false);
  });

  it('there and back that proved nothing: the other monitor opens with its only frame', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.choose(LEFT);
    await s.answer(WIDE);
    await s.answer(LEFT);
    await s.frame(WIDE);
    await s.frame(LEFT);
    await advance(6_000);
    expect(await open(s)).toBe(false);
    await s.choose(WIDE);
    await s.answer(WIDE);
    expect(await open(s)).toBe(false);
    await s.frame(WIDE);
    expect(await open(s)).toBe(true);
  });

  it('a switch that fails after a frame of the first came early opens with its answer', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.frame(WIDE);
    await s.chooseTwin();
    await s.answer(WIDE);
    expect(await open(s)).toBe(false);
    await s.answer(WIDE);
    expect(await open(s)).toBe(true);
  });

  it('a switch before the first frame has a size is no dead end', async () => {
    const s = await session({}, false);
    await s.choose(WIDE);
    await s.answer(WIDE);
    await s.frame(WIDE); // the size of the first monitor is not known
    expect(await open(s)).toBe(false);
    await advance(6_000);
    await s.choose(LEFT);
    await s.answer(LEFT);
    await s.frame(LEFT);
    expect(await open(s)).toBe(true);
  });

  it('the size of a monitor in the middle that its second answer changed is old too', async () => {
    const s = await session();
    await s.chooseTwin();
    await s.answer(TWIN);
    await s.answer({ ...TWIN, width: WIDE.width, height: WIDE.height });
    await s.answer(TWIN);
    await s.choose(WIDE);
    await s.answer(WIDE);
    await s.frame(WIDE);
    expect(await open(s)).toBe(false);
  });

  it('a frame that arrived just after the old monitor was left is not new because it was shown late', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.answer(WIDE);
    await s.chooseTwin();
    await s.answer(TWIN);
    await advance(2_000);
    await s.frame(TWIN, 1_900);
    expect(await open(s)).toBe(false);
  });

  describe('a request that was given up', () => {
    it('its late answer is not taken for the answer to the next one', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.chooseTwin();
      await s.answer(WIDE);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
      await s.answer(TWIN);
      await s.frame(TWIN);
      expect(await open(s)).toBe(false);
      await advance(300);
      await s.frame(TWIN);
      expect(await open(s)).toBe(true);
    });

    it('its late failure does not open while the next one is on its way', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.chooseTwin();
      await s.answer(LEFT);
      expect(await open(s)).toBe(false);
      await s.frame(LEFT);
      expect(await open(s)).toBe(false);
    });

    it('of several, the way back is not over before the last', async () => {
      const s = await session();
      await s.choose(WIDE);
      await s.chooseTwin();
      await advance(5_000);
      await s.choose(LEFT);
      await s.answer(LEFT); // the first failed
      expect(await open(s)).toBe(false);
    });

    it('is no dead end when the agent dropped it and the next one failed', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.chooseTwin();
      await s.answer(LEFT);
      expect(await open(s)).toBe(false);
      await advance(10_000);
      expect(line()).toBe(en.monitorSwitchStalled);
      await s.chooseTwin();
      await s.answer(LEFT);
      expect(await open(s)).toBe(true);
    });

    it('its late answer opens nothing, however long the next one takes', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.chooseTwin();
      await s.answer(WIDE);
      await advance(3_000);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
    });

    it('its late answer leaves the later requests in their order', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.choose(WIDE);
      await s.chooseTwin();
      await s.choose(WIDE);
      for (const monitor of [WIDE, WIDE, TWIN]) {
        await s.answer(monitor);
        await advance(300);
        await s.frame(monitor);
        expect(await open(s)).toBe(false);
      }
      await s.answer(WIDE);
      await advance(300);
      await s.frame(WIDE);
      expect(await open(s)).toBe(true);
    });

    it('an answer just before the next choice does not mean that the rest was dropped', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.choose(WIDE_TWIN, 1);
      await s.answer(WIDE);
      await advance(9_900);
      expect(line()).toBe(en.monitorSwitchStalled);
      await s.chooseTwin();
      await s.answer(WIDE_TWIN);
      await advance(1_100);
      await s.frame(WIDE_TWIN);
      expect(await open(s)).toBe(false);
    });

    it('an answer from long before it does not mean that it was dropped', async () => {
      const s = await session();
      await s.choose(LEFT);
      await s.answer(LEFT);
      await advance(20_000);
      await s.choose(WIDE);
      await advance(5_000);
      await s.chooseTwin();
      await s.answer(WIDE);
      await advance(1_100);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
    });

    it('its answer after input opened is not taken for that to a later request', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.choose(WIDE);
      await s.answer(WIDE);
      await s.frame(WIDE);
      expect(await open(s)).toBe(true);
      await s.chooseTwin();
      await s.answer(WIDE); // the second of the two
      expect(await open(s)).toBe(false);
      await s.answer(TWIN);
      await s.frame(TWIN);
      expect(await open(s)).toBe(true);
    });

    it('its answer after input opened is used up when nothing was asked since', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.choose(WIDE);
      await s.answer(WIDE);
      await s.frame(WIDE);
      await s.answer(WIDE);
      await s.choose(LEFT);
      await s.answer(WIDE); // this one failed
      expect(await open(s)).toBe(true);
    });

    it('a monitor that was never answered for may still send a frame', async () => {
      const s = await session();
      await s.choose(WIDE);
      await advance(5_000);
      await s.choose(WIDE_TWIN, 1);
      await s.answer(WIDE_TWIN);
      await s.frame(WIDE);
      expect(await open(s)).toBe(false);
    });
  });

  it('a frame that comes after the 5 s still opens it and takes the line away', async () => {
    const s = await session();
    await s.choose(WIDE);
    await s.answer(WIDE);
    await advance(7_000);
    expect(line()).toBe(en.monitorSwitchStalled);
    await s.frame(WIDE);
    expect(line()).toBeNull();
    expect(await open(s)).toBe(true);
  });

  it('the session can be ended while it waits, and nothing goes on after it', async () => {
    const s = await session();
    await s.choose(WIDE);
    await advance(5_000);
    await s.unmount();
    await advance(10_000);
    expect(count('end')).toBe(1);
    expect(sent()).toEqual([]);
    const asked = count('control:request_keyframe');
    await advance(5_000);
    expect(count('control:request_keyframe')).toBe(asked);
  });

  describe('what the operator sees', () => {
    it('nothing without a click', async () => {
      const s = await session();
      await s.choose(WIDE);
      await s.answer(WIDE);
      await advance(299);
      expect(line()).toBeNull();
      await s.frame(WIDE);
      expect(line()).toBeNull();
    });

    it.each([
      ['a click', (video: Element) => { fireEvent.mouseDown(video, { button: 0 }); }],
      ['a key', (video: Element) => { press(video, 'a'); }],
    ])('%s gets the line, once per hold', async (_what, input) => {
      const s = await session();
      await s.choose(WIDE);
      await act(async () => { input(s.video()); });
      expect(line()).toBe(en.clickWaitsForPicture);
      await advance(1_000);
      await s.answer(WIDE); // the same hold
      await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
      // Not renewed by the second one: the next line can take its place.
      await advance(5_600);
      expect(line()).toBe(en.monitorSwitchStalled);
    });

    it('a toolbar action says it too', async () => {
      const s = await session();
      await s.choose(WIDE);
      await sendKeys('Ctrl+Alt+Del');
      expect(line()).toBe(en.clickWaitsForPicture);
      expect(sent()).toEqual([]);
    });
  });
});

it('the native viewer, a host without media, sends during a switch exactly what it sent before', async () => {
  const s = await session({ kind: 'tauri', media: undefined, transports: { websocketFallback: true, vncSwitch: true } });
  press(s.video(), 'b');
  log.length = 0;
  await s.choose(WIDE);
  await act(async () => {
    fireEvent.mouseMove(s.video(), { clientX: 5, clientY: 5 });
    fireEvent.mouseDown(s.video(), { button: 0 });
  });
  await s.answer(WIDE);
  await act(async () => {
    fireEvent.mouseUp(s.video(), { button: 0 });
    release(s.video(), 'b');
  });
  await sendKeys('Ctrl+Alt+Del');
  await advance(6_000);
  expect(log.filter((entry) => entry !== 'control:viewer_stats')).toEqual([
    'control:switch_monitor', 'input:mouse_move', 'input:mouse_down', 'control:request_keyframe',
    'input:mouse_up', 'input:key_up', 'control:send_sas',
  ]);
  expect(line()).toBeNull();
});

describe('a clipboard the browser does not let the page read', () => {
  const refused = async () => { throw new ClipboardReadRefusedError(); };
  const NOT_READ = `Nothing pasted — ${en.clipboardFailureRefused}`;

  it('Paste Text says so', async () => {
    const s = await session({ readPasteText: refused });
    await click(screen.getByText('Paste Text'));
    expect(screen.getByText(NOT_READ)).toBeTruthy();
    expect(sent()).toEqual([]);
    expect(await open(s)).toBe(true);
  });

  it('Paste Text with an empty clipboard stays as it was: no line', async () => {
    await session({ readPasteText: async () => null });
    await click(screen.getByText('Paste Text'));
    expect(screen.queryByText(/Nothing pasted/)).toBeNull();
  });

  it.each([
    ['refused', refused, NOT_READ],
    ['empty', async () => null, `Nothing pasted — ${en.clipboardFailureUnreadable}`],
  ])('Ctrl+V with a clipboard that is %s', async (_what, readText, text) => {
    const { host } = fakeHost();
    const s = await session({ clipboard: { ...host.clipboard, readText, readImagePng: readText as () => Promise<null> } });
    fireEvent.keyDown(s.video(), { key: 'v', code: 'KeyV', ctrlKey: true });
    await advance(50);
    expect(screen.getByText(text)).toBeTruthy();
    expect(sent()).toEqual([]);
  });
});
