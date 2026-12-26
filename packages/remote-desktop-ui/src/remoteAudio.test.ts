import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeChannel } from './__tests__/viewerHarness';
import { RemoteAudio } from './remoteAudio';

/** An audio element whose play() a test can refuse. */
function fakeElement() {
  const track = { stop: vi.fn() };
  let refuse!: (err: unknown) => void;
  const element = {
    muted: true,
    srcObject: { getTracks: () => [track] } as unknown,
    pause: vi.fn(),
    play: vi.fn(() => new Promise<void>((_, reject) => { refuse = reject; })),
  };
  const captureRefusal = () => {
    const mine = refuse;
    return async () => { mine(new DOMException('no', 'NotAllowedError')); await Promise.resolve(); await Promise.resolve(); };
  };
  return { element, track, captureRefusal, refusePlay: async (name = 'NotAllowedError') => { refuse(new DOMException('no', name)); await Promise.resolve(); await Promise.resolve(); } };
}

function setup() {
  let shown = { available: false, on: false };
  const io = {
    onChange: vi.fn((available: boolean, on: boolean) => { shown = { available, on }; }),
    remember: vi.fn(),
    onNoSound: vi.fn(),
  };
  const audio = new RemoteAudio(io);
  const connect = (state = 'open') => {
    const channel = new FakeChannel('control', []);
    channel.readyState = state;
    const fake = fakeElement();
    audio.attach(fake.element as unknown as HTMLAudioElement, channel as unknown as RTCDataChannel);
    const open = () => { channel.readyState = 'open'; channel.dispatchEvent(new Event('open')); };
    return { ...fake, channel, open, toggles: () => channel.sent.map((m) => (m.type === 'toggle_audio' ? m.value : m)) };
  };
  return { audio, io, connect, shown: () => shown };
}

const NO_SOUND = { type: 'audio_status', available: false };

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('RemoteAudio', () => {
  it('starts off: the entry is there, nothing is heard and the agent sends nothing', () => {
    const s = setup();
    const peer = s.connect();
    expect(s.shown()).toEqual({ available: true, on: false });
    expect(peer.element.muted).toBe(true);
    expect(peer.element.play).not.toHaveBeenCalled();
    expect(peer.toggles()).toEqual([]);
  });

  it('a click switches the element, the agent and the remembered choice, on and off', () => {
    const s = setup();
    const peer = s.connect();
    s.audio.toggle();
    expect(s.shown()).toEqual({ available: true, on: true });
    expect(peer.element.muted).toBe(false);
    expect(peer.element.play).toHaveBeenCalledTimes(1);
    s.audio.toggle();
    expect(s.shown()).toEqual({ available: true, on: false });
    expect(peer.element.muted).toBe(true);
    expect(peer.toggles()).toEqual([1, 0]);
    expect(s.io.remember.mock.calls).toEqual([[true], [false]]);
  });

  it('sound that was on is on again on the next connection, without a click', () => {
    const s = setup();
    const first = s.connect();
    s.audio.toggle();
    s.audio.detach();
    expect(s.shown()).toEqual({ available: false, on: false });
    expect(first.element.pause).toHaveBeenCalled();
    expect(first.track.stop).toHaveBeenCalled();
    expect(first.element.srcObject).toBeNull();
    const second = s.connect();
    expect(s.shown()).toEqual({ available: true, on: true });
    expect(second.element.muted).toBe(false);
    expect(second.toggles()).toEqual([1]);
    expect(s.io.remember).toHaveBeenCalledTimes(1);
  });

  it('sound that was switched off stays off on the next connection', () => {
    const s = setup();
    s.connect();
    s.audio.toggle();
    s.audio.toggle();
    s.audio.detach();
    const second = s.connect();
    expect(s.shown()).toEqual({ available: true, on: false });
    expect(second.element.muted).toBe(true);
    expect(second.toggles()).toEqual([]);
  });

  it('a new element stops the one before it', () => {
    const s = setup();
    const first = s.connect();
    s.connect();
    expect(first.element.pause).toHaveBeenCalledTimes(1);
    expect(first.track.stop).toHaveBeenCalledTimes(1);
  });

  it('the same element again changes nothing', () => {
    const s = setup();
    const peer = s.connect();
    s.audio.toggle();
    s.audio.attach(peer.element as unknown as HTMLAudioElement, peer.channel as unknown as RTCDataChannel);
    expect(peer.element.pause).not.toHaveBeenCalled();
    expect(peer.toggles()).toEqual([1]);
  });

  it('remembered sound is told to the agent when a channel that is still opening opens', () => {
    const s = setup();
    s.audio.restore(true);
    const peer = s.connect('connecting');
    expect(peer.toggles()).toEqual([]);
    peer.open();
    expect(peer.toggles()).toEqual([1]);
  });

  it('the channel gets the state at the time it opens, not that of the click', () => {
    const s = setup();
    const peer = s.connect('connecting');
    s.audio.toggle();
    s.audio.toggle();
    peer.open();
    expect(peer.toggles()).toEqual([]);
  });

  it('a message that could not be sent is not taken for sent', () => {
    const s = setup();
    const peer = s.connect();
    const send = vi.spyOn(peer.channel, 'send').mockImplementationOnce(() => { throw new Error('closing'); });
    s.audio.toggle();
    send.mockRestore();
    peer.channel.dispatchEvent(new Event('open'));
    expect(peer.toggles()).toEqual([1]);
  });

  it('the old channel is not listened to any more', () => {
    const s = setup();
    const first = s.connect('connecting');
    s.connect();
    s.audio.toggle();
    first.open();
    first.channel.receive(NO_SOUND);
    expect(first.toggles()).toEqual([]);
    expect(s.shown().on).toBe(true);
    expect(s.io.onNoSound).not.toHaveBeenCalled();
  });

  it('what was remembered comes back also when it is read after the track arrived', () => {
    const s = setup();
    const peer = s.connect();
    s.audio.restore(true);
    expect(s.shown().on).toBe(true);
    expect(peer.toggles()).toEqual([1]);
    expect(s.io.remember).not.toHaveBeenCalled();
  });

  it('what was remembered does not undo a click', () => {
    const s = setup();
    s.connect();
    s.audio.toggle();
    s.audio.toggle();
    s.audio.restore(true);
    expect(s.shown().on).toBe(false);
  });

  it('another device starts with its own choice', () => {
    const s = setup();
    s.connect();
    s.audio.toggle();
    s.audio.detach();
    s.audio.forget();
    s.connect();
    expect(s.shown().on).toBe(false);
    s.audio.restore(true);
    expect(s.shown().on).toBe(true);
  });

  it('a refused play() turns the button off, is not remembered and stops the agent', async () => {
    const s = setup();
    const peer = s.connect();
    s.audio.toggle();
    await peer.refusePlay();
    expect(s.shown()).toEqual({ available: true, on: false });
    expect(peer.element.muted).toBe(true);
    expect(peer.toggles()).toEqual([1, 0]);
    expect(s.io.remember.mock.calls).toEqual([[true], [false]]);
    s.connect();
    expect(s.shown().on).toBe(false);
  });

  it('a refused play() of remembered sound: the entry is off, the choice stays, the next click plays', async () => {
    const s = setup();
    s.audio.restore(true);
    const peer = s.connect();
    await peer.refusePlay();
    expect(s.shown()).toEqual({ available: true, on: false });
    expect(peer.element.muted).toBe(true);
    expect(peer.toggles()).toEqual([1, 0]);
    expect(s.io.remember).not.toHaveBeenCalled();
    s.audio.toggle();
    expect(s.shown().on).toBe(true);
    expect(peer.element.play).toHaveBeenCalledTimes(2);
    expect(peer.toggles()).toEqual([1, 0, 1]);
    expect(s.io.remember.mock.calls).toEqual([[true]]);
  });

  it('sound that comes back on a new connection and is refused there is no refused click', async () => {
    const s = setup();
    s.connect();
    s.audio.toggle();
    const second = s.connect();
    await second.refusePlay();
    expect(s.shown().on).toBe(false);
    expect(s.io.remember.mock.calls).toEqual([[true]]);
    s.connect();
    expect(s.shown().on).toBe(true);
  });

  it('a refusal that comes after the next click does not count for that click', async () => {
    const s = setup();
    s.audio.restore(true);
    const peer = s.connect();
    const refusal = peer.captureRefusal();
    s.audio.toggle();
    s.audio.toggle();
    await refusal();
    expect(s.shown().on).toBe(true);
  });

  it('a play() that ends because its connection was replaced is no refusal', async () => {
    const s = setup();
    const first = s.connect();
    s.audio.toggle();
    const second = s.connect();
    await first.refusePlay('AbortError');
    expect(s.shown()).toEqual({ available: true, on: true });
    expect(second.toggles()).toEqual([1]);
    expect(s.io.remember.mock.calls).toEqual([[true]]);
  });

  it('a device that answers a click with "no sound": a notice, and the choice is forgotten', () => {
    const s = setup();
    const peer = s.connect();
    s.audio.toggle();
    peer.channel.receive(NO_SOUND);
    expect(s.shown()).toEqual({ available: true, on: false });
    expect(peer.element.muted).toBe(true);
    expect(s.io.onNoSound).toHaveBeenCalledTimes(1);
    expect(s.io.remember.mock.calls).toEqual([[true], [false]]);
    // The agent switched itself off, so there is nothing to tell it.
    expect(peer.toggles()).toEqual([1]);
    s.audio.toggle();
    expect(s.shown().on).toBe(true);
    expect(peer.toggles()).toEqual([1, 1]);
    peer.channel.receive(NO_SOUND);
    expect(s.io.remember).toHaveBeenLastCalledWith(false);
    // So the next connection asks for nothing and gets no notice.
    expect(s.connect().toggles()).toEqual([]);
    expect(s.shown().on).toBe(false);
  });

  it('a device that answers remembered sound with "no sound": one notice for the connection, and the choice stays', () => {
    const s = setup();
    s.audio.restore(true);
    const peer = s.connect();
    peer.channel.receive(NO_SOUND);
    peer.channel.receive(NO_SOUND);
    expect(s.shown()).toEqual({ available: true, on: false });
    expect(s.io.onNoSound).toHaveBeenCalledTimes(1);
    expect(s.io.remember).not.toHaveBeenCalled();
    // The next connection may have a device again.
    const second = s.connect();
    expect(second.toggles()).toEqual([1]);
    second.channel.receive(NO_SOUND);
    expect(s.io.onNoSound).toHaveBeenCalledTimes(2);
    // One click ends the notices for good.
    s.audio.toggle();
    second.channel.receive(NO_SOUND);
    expect(s.io.remember.mock.calls).toEqual([[true], [false]]);
    expect(s.connect().toggles()).toEqual([]);
  });

  it('sound that ends long after the click is no answer to it, and the choice stays', () => {
    const s = setup();
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const peer = s.connect();
    s.audio.toggle();
    now.mockReturnValue(60_000);
    peer.channel.receive(NO_SOUND);
    expect(s.shown().on).toBe(false);
    expect(s.io.onNoSound).toHaveBeenCalledTimes(1);
    expect(s.io.remember.mock.calls).toEqual([[true]]);
    expect(s.connect().toggles()).toEqual([1]);
  });

  it('an answer that comes after the sound was switched off says nothing', () => {
    const s = setup();
    const peer = s.connect();
    s.audio.toggle();
    s.audio.toggle();
    peer.channel.receive(NO_SOUND);
    expect(s.io.onNoSound).not.toHaveBeenCalled();
  });

  it('other messages change nothing', () => {
    const s = setup();
    const peer = s.connect();
    s.audio.toggle();
    for (const data of ['{', 'null', '{"type":"audio_status"}', '{"type":"audio_status","available":true}', '{"type":"monitors","available":false}', new ArrayBuffer(1)]) {
      peer.channel.dispatchEvent(new MessageEvent('message', { data }));
    }
    expect(s.shown().on).toBe(true);
  });
});
