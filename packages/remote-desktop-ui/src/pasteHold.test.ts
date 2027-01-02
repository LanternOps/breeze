import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_HELD_KEY_EVENTS } from './pasteHold';
import { sendPasteText } from './pasteText';
import { connectWebSocket, type WebSocketSessionWrapper } from './transports/websocket';
import { ENGLISH } from './strings/types';

vi.mock('./api', () => ({
  createDesktopWsTicket: async (apiUrl: string) => ({ ticket: 't', apiUrl }),
}));

// #15000: while Paste Text types over the WebSocket, what the operator types
// waits, as it does over WebRTC, where the agent types the whole text first.
type Event = { type: string; key?: string; modifiers?: string[] };

class FakeSocket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static last: FakeSocket;
  readyState = 1;
  sent: Event[] = [];
  onopen: (() => void) | null = null;
  onclose: ((e: object) => void) | null = null;
  constructor() { FakeSocket.last = this; }
  send(data: string) {
    const message = JSON.parse(data) as { type: string; event: Event };
    if (message.type === 'input') this.sent.push(message.event);
  }
  close() { this.readyState = 3; }
}

async function open() {
  const pending = connectWebSocket(
    { sessionId: 's', apiUrl: 'https://api.example.test', accessToken: 'a', deviceId: 'd' },
    {
      strings: ENGLISH, canvasElement: document.createElement('canvas'), onConnected: vi.fn(), onDisconnected: vi.fn(),
      onError: vi.fn(), onAgentMoved: vi.fn(), onInputLost: vi.fn(), onInputRefused: vi.fn(), onClickLate: vi.fn(), onFrame: vi.fn(),
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  const socket = FakeSocket.last;
  socket.onopen!();
  const session = (await pending)!;
  let viewOnly = false;
  let cancelled = false;
  const send = (event: Event) => {
    if (viewOnly && event.type !== 'key_up') return false;
    return session.inputChannel.send(JSON.stringify(event));
  };
  return {
    session, socket, send,
    down: (key: string) => send({ type: 'key_down', key }),
    up: (key: string) => send({ type: 'key_up', key }),
    paste: (text: string) => sendPasteText({
      text, supportsTypeText: false, sendControl: null, sendInput: (e) => send({ ...e }),
      onProgress: () => {}, isCancelled: () => cancelled || viewOnly, yieldToUi: async () => {},
    }),
    cancel: () => { cancelled = true; },
    setViewOnly: () => { viewOnly = true; },
    /** What reached the socket: a pasted key as itself, others with their direction. */
    got: () => socket.sent.map((e) =>
      e.type === 'key_press' ? e.key : e.type === 'key_down' ? `+${e.key}` : e.type === 'key_up' ? `-${e.key}` : e.type).join(' '),
  };
}

let sessions: WebSocketSessionWrapper[] = [];
const opened = async () => { const v = await open(); sessions.push(v.session); return v; };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(async () => {
  // The next test starts with no paste under way.
  for (const session of sessions) session.close();
  sessions = [];
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('typing during a paced paste', () => {
  it('Enter right after the paste began comes after the text', async () => {
    const v = await opened();
    void v.paste('abc');
    await vi.advanceTimersByTimeAsync(0);
    expect(v.down('return')).toBe(true);
    v.up('return');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('a b c +return -return');
    // Afterwards keys go straight out again.
    v.down('x');
    expect(v.got()).toBe('a b c +return -return +x');
  });

  it('pointer events are not held', async () => {
    const v = await opened();
    void v.paste('abc');
    await vi.advanceTimersByTimeAsync(0);
    v.send({ type: 'mouse_down' });
    expect(v.got()).toBe('a mouse_down');
  });

  it('a chord typed during the paste keeps its order and balance', async () => {
    const v = await opened();
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    v.down('ctrl'); v.down('s'); v.up('s'); v.up('ctrl');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('a b +ctrl +s -s -ctrl');
  });

  it('a key that was down before the paste is released at once, and its repeats are not typed', async () => {
    const v = await opened();
    v.down('ctrl');
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    v.down('ctrl');
    v.up('ctrl');
    expect(v.got()).toBe('+ctrl a -ctrl');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('+ctrl a -ctrl b');
  });

  it('keys typed while the held ones go out stay behind them', async () => {
    const v = await opened();
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    for (const key of ['1', '2', '3']) { v.down(key); v.up(key); }
    await vi.advanceTimersByTimeAsync(60);
    v.down('4'); v.up('4');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('a b +1 -1 +2 -2 +3 -3 +4 -4');
  });

  it('a modifier stays down for the held keys it belongs to', async () => {
    const v = await opened();
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    v.down('ctrl'); v.down('a'); v.up('a'); v.down('c'); v.up('c');
    await vi.advanceTimersByTimeAsync(65); // ctrl has gone out, c has not
    expect(v.got()).toBe('a b +ctrl +a');
    v.up('ctrl');
    v.up('ctrl'); // a lost focus releases it once more
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('a b +ctrl +a -a +c -c -ctrl');
  });

  it('a letter typed twice arrives twice, also while the held keys go out', async () => {
    const v = await opened();
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    v.down('l'); v.up('l');
    await vi.advanceTimersByTimeAsync(45);
    expect(v.got()).toBe('a b +l');
    v.down('l'); v.up('l');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('a b +l -l +l -l');
  });

  it('a key held down while a second paste is asked for is released before that text', async () => {
    const v = await opened();
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    v.down('ctrl');
    void v.paste('cd');
    v.up('ctrl');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('a b +ctrl -ctrl c d');
  });

  it('a paste does not go on in the session that follows', async () => {
    let v = await opened();
    const { sendInput, ...rest } = {
      sendInput: (e: Event) => { v.send({ ...e }); return true; }, // the caller cannot tell
      supportsTypeText: false, sendControl: null, onProgress: () => {}, isCancelled: () => false, yieldToUi: async () => {},
    };
    const first = sendPasteText({ ...rest, sendInput, text: 'abc' });
    const queued = sendPasteText({ ...rest, sendInput, text: 'xyz' });
    await vi.advanceTimersByTimeAsync(0);
    v.session.close();
    v = await opened();
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([first, queued]);
    expect(v.got()).toBe('');
    v.down('q');
    expect(v.got()).toBe('+q');
  });

  it('a held key that cannot be sent does not hold up the keys after it', async () => {
    const v = await opened();
    let broken = false;
    void sendPasteText({
      text: 'a', supportsTypeText: false, sendControl: null, onProgress: () => {},
      isCancelled: () => false, yieldToUi: async () => {},
      sendInput: (e) => {
        if (broken) throw new Error('no');
        v.send({ ...e });
        broken = true;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    v.down('y');
    await vi.advanceTimersByTimeAsync(1_000);
    v.down('z');
    expect(v.got()).toMatch(/\+z$/);
  });

  it('keys typed before a second paste was asked for come between the two', async () => {
    const v = await opened();
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    v.down('return'); v.up('return');
    void v.paste('cd');
    v.down('x'); v.up('x');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(v.got()).toBe('a b +return -return c d +x -x');
  });

  it('after a cancel the held keys are sent, the rest of the text is not', async () => {
    const v = await opened();
    void v.paste('abcdefgh');
    await vi.advanceTimersByTimeAsync(0);
    v.down('escape'); v.up('escape');
    v.cancel();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('a +escape -escape');
  });

  it('view-only drops the held presses and still releases a key that went out', async () => {
    const v = await opened();
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    v.down('shift'); v.down('x'); v.up('x'); v.up('shift');
    await vi.advanceTimersByTimeAsync(45);
    expect(v.got()).toBe('a b +shift');
    v.setViewOnly();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).toBe('a b +shift -shift');
  });

  it('the end of the session drops what is held', async () => {
    const v = await opened();
    void v.paste('abc');
    await vi.advanceTimersByTimeAsync(0);
    v.down('return');
    v.session.close();
    v.socket.readyState = 1; // even if the socket would still take it
    await vi.advanceTimersByTimeAsync(1_000);
    expect(v.got()).not.toContain('return');
  });

  it('holds a bounded number of events and keeps them balanced', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const v = await opened();
    void v.paste('ab');
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < MAX_HELD_KEY_EVENTS; i++) { v.down(`k${i}`); v.up(`k${i}`); }
    await vi.advanceTimersByTimeAsync(200);
    v.down('late'); v.up('late');
    await vi.advanceTimersByTimeAsync(60_000);
    const typed = v.socket.sent.filter((e) => e.type === 'key_down').map((e) => e.key);
    expect(typed).toEqual(Array.from({ length: MAX_HELD_KEY_EVENTS / 2 }, (_, i) => `k${i}`));
    expect(warn).toHaveBeenCalledTimes(1);
    // Full until all of it is out: no press gets in between.
    const held = new Set<string>();
    for (const e of v.socket.sent) {
      if (e.type === 'key_down') held.add(e.key!);
      if (e.type === 'key_up') held.delete(e.key!);
    }
    expect(held.size).toBe(0);
  });

  it('another session of the same window is not held up', async () => {
    const v = await opened();
    const other = await opened();
    void v.paste('abc');
    await vi.advanceTimersByTimeAsync(0);
    other.down('x');
    expect(other.got()).toBe('+x');
  });
});
