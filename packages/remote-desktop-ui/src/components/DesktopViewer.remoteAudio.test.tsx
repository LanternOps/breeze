import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_URL, authorized, connected, deepLink, fakeHost, nextSessionId, renderViewer, stubWebRTC, type FakePeer,
} from '../__tests__/viewerHarness';
import type { ConnectionInput } from '../connectionInput';
import type { RemoteDesktopHost } from '../host';

// The "Remote audio" entry (#12354).

const mocks = vi.hoisted(() => ({ connectWebRTC: vi.fn(), connectWebSocket: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: async () => ({ accessToken: 'tok', hostname: 'PC-1', osType: 'windows' }),
  endDesktopSession: async () => 'ended',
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
import DesktopViewer from './DesktopViewer';

type Callbacks = FakePeer['callbacks'];
type Ending = 'connects' | 'returns null' | 'throws';

/** One attempt. Its sound arrives before the attempt is over, as in the browser. */
interface AttemptScript {
  sound?: boolean;
  channel?: 'open' | 'connecting';
  ends?: Ending;
  /** The attempt goes on only after this. */
  until?: Promise<void>;
}

class FakeAudio {
  muted = true;
  stop = vi.fn();
  srcObject: unknown = { getTracks: () => [{ stop: this.stop }] };
  pause = vi.fn();
  play = vi.fn(async () => {});
  stopped = () => this.srcObject === null && this.pause.mock.calls.length > 0 && this.stop.mock.calls.length > 0;
}

function script(...attempts: AttemptScript[]) {
  const peers = stubWebRTC(mocks.connectWebRTC);
  const connect = mocks.connectWebRTC.getMockImplementation()!;
  const sounds: FakeAudio[] = [];
  const callbacks: Callbacks[] = [];
  let n = 0;
  mocks.connectWebRTC.mockImplementation(async (auth: unknown, given: Callbacks) => {
    const mine = attempts[Math.min(n, attempts.length - 1)];
    const index = n++;
    callbacks.push(given);
    if (mine.sound !== false) {
      sounds[index] = new FakeAudio();
      given.onAudioTrack(sounds[index] as unknown as HTMLAudioElement);
    }
    await mine.until;
    if (mine.ends === 'throws') throw new Error('answer refused');
    if (mine.ends === 'returns null') return null;
    const session = await connect(auth, given);
    session.controlChannel.readyState = mine.channel ?? 'open';
    return session;
  });
  return { peers, sounds, callbacks };
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.connectWebSocket.mockResolvedValue(null);
  for (const level of ['warn', 'log', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const toggles = (peer: FakePeer) => peer.control.sent.filter((m) => m.type === 'toggle_audio').map((m) => m.value);

/** What the menu shows. */
function entry(): 'on' | 'off' | 'absent' {
  if (!screen.queryByText(en.sessionOptions)) fireEvent.click(screen.getByTitle(en.moreOptions));
  const item = screen.queryByText(en.remoteAudio)?.closest('button');
  if (!item) return 'absent';
  return item.getAttribute('aria-checked') === 'true' ? 'on' : 'off';
}
async function clickEntry() {
  entry();
  await act(async () => { fireEvent.click(screen.getByText(en.remoteAudio)); });
}

async function open(over: Partial<RemoteDesktopHost> = {}, connection: ConnectionInput = authorized()) {
  const { host } = fakeHost(over);
  const view = await renderViewer(DesktopViewer, { connection, host });
  await settle();
  return { ...view, host };
}
const rememberedOn = { get: vi.fn(async (key: string) => (key.startsWith('device:') ? { audio: true } : undefined)), set: vi.fn(async () => {}) };

async function reconnect(peer: FakePeer) {
  await act(async () => { peer.callbacks.onDisconnected(); });
  await settle();
}

describe('the entry is there only with sound', () => {
  it('sound that arrived before the attempt was adopted gives the entry, switched off', async () => {
    const s = script({});
    await open();
    await connected(s.peers[0]);
    expect(entry()).toBe('off');
    expect(s.sounds[0].muted).toBe(true);
    await clickEntry();
    expect(entry()).toBe('on');
    expect(s.sounds[0].muted).toBe(false);
    expect(toggles(s.peers[0])).toEqual([1]);
  });

  it('a device without an audio track has none', async () => {
    const s = script({ sound: false });
    await open();
    await connected(s.peers[0]);
    expect(entry()).toBe('absent');
  });

  it.each<Ending>(['returns null', 'throws'])('an attempt that %s stops its sound; the WebSocket transport has no entry', async (ends) => {
    const s = script({ ends });
    mocks.connectWebSocket.mockImplementation(async () => ({ kind: 'websocket', close: vi.fn() }));
    await open({ transports: { websocketFallback: true, vncSwitch: true } }, deepLink());
    expect(s.sounds[0].stopped()).toBe(true);
    expect(entry()).toBe('absent');
  });

  it('a failed attempt of a reconnect stops its sound, and the entry is gone', async () => {
    const s = script({}, { ends: 'returns null' });
    await open();
    await connected(s.peers[0]);
    await clickEntry();
    await reconnect(s.peers[0]);
    expect(s.sounds[1].stopped()).toBe(true);
    expect(entry()).toBe('absent');
  });
});

describe('an attempt that is over', () => {
  it('a stale attempt shows no entry, stops its sound and leaves that of the newer one alone', async () => {
    let finishFirst!: () => void;
    const s = script({ until: new Promise((r) => { finishFirst = r; }) }, {});
    const { host, rerender } = await open();
    expect(entry()).toBe('absent');

    await rerender({ connection: authorized(nextSessionId()), host });
    await settle();
    await connected(s.peers[0]);
    await clickEntry();
    expect(s.sounds[1].muted).toBe(false);

    finishFirst();
    await settle();
    expect(s.sounds[0].stopped()).toBe(true);
    expect(s.sounds[1].stopped()).toBe(false);
    expect(entry()).toBe('on');

    // Its track comes late, too.
    const late = new FakeAudio();
    await act(async () => { s.callbacks[0].onAudioTrack(late as unknown as HTMLAudioElement); });
    expect(late.stopped()).toBe(true);
    expect(s.sounds[1].stopped()).toBe(false);
  });

  it('of two tracks that arrive before the attempt is adopted, the first is stopped', async () => {
    let goOn = () => {};
    const s = script({ until: new Promise<void>((r) => { goOn = r; }) });
    await open();
    const second = new FakeAudio();
    s.callbacks[0].onAudioTrack(second as unknown as HTMLAudioElement);
    expect(s.sounds[0].stopped()).toBe(true);
    await act(async () => { goOn(); });
    await connected(s.peers[0]);
    await clickEntry();
    expect(second.muted).toBe(false);
  });

  it('a second track in one attempt takes the place of the first', async () => {
    const s = script({});
    const { host } = await open();
    expect(host).toBeTruthy();
    await connected(s.peers[0]);
    const second = new FakeAudio();
    await act(async () => { s.callbacks[0].onAudioTrack(second as unknown as HTMLAudioElement); });
    expect(s.sounds[0].stopped()).toBe(true);
    expect(entry()).toBe('off');
    await clickEntry();
    expect(second.muted).toBe(false);
  });
});

describe('after a new connection', () => {
  it('sound that was on is on again by itself', async () => {
    const s = script({});
    await open();
    await connected(s.peers[0]);
    await clickEntry();
    await reconnect(s.peers[0]);
    await connected(s.peers[1]);
    expect(s.sounds[0].stopped()).toBe(true);
    expect(entry()).toBe('on');
    expect(s.sounds[1].muted).toBe(false);
    expect(toggles(s.peers[1])).toEqual([1]);
  });

  it('sound that was off stays off', async () => {
    const s = script({});
    await open();
    await connected(s.peers[0]);
    await reconnect(s.peers[0]);
    await connected(s.peers[1]);
    expect(entry()).toBe('off');
    expect(s.sounds[1].muted).toBe(true);
    expect(toggles(s.peers[1])).toEqual([]);
  });

  it('a switch to another user session keeps the sound on', async () => {
    const s = script({});
    await open();
    await connected(s.peers[0]);
    await clickEntry();
    await act(async () => {
      s.peers[0].control.receive({
        type: 'sessions',
        sessions: [{ sessionId: 1, username: 'a', state: 'active', type: 'console' }, { sessionId: 2, username: 'b', state: 'active', type: 'rdp' }],
      });
    });
    const picker = [...document.querySelectorAll('select')].find((el) => [...el.options].some((o) => o.value === '2'))!;
    await act(async () => { fireEvent.change(picker, { target: { value: '2' } }); });
    await settle();
    await connected(s.peers[1]);
    expect(s.sounds[0].stopped()).toBe(true);
    expect(entry()).toBe('on');
    expect(toggles(s.peers[1])).toEqual([1]);
  });

  it('a monitor switch leaves the sound on, on the same element', async () => {
    const s = script({});
    await open();
    await connected(s.peers[0]);
    await clickEntry();
    const monitors = [{ index: 0, name: 'Left', width: 1920, height: 1080, isPrimary: true }, { index: 1, name: 'Right', width: 2560, height: 1440, isPrimary: false }];
    await act(async () => { s.peers[0].control.receive({ type: 'monitors', monitors }); });
    await act(async () => { fireEvent.click(screen.getByTitle(/2560x1440/)); });
    await act(async () => { s.peers[0].control.receive({ type: 'monitor_switched', index: 1 }); });
    expect(s.peers[0].control.sent).toContainEqual(expect.objectContaining({ type: 'switch_monitor', value: 1 }));
    expect(entry()).toBe('on');
    expect(s.sounds[0].stopped()).toBe(false);
    expect(s.sounds[0].muted).toBe(false);
    expect(toggles(s.peers[0])).toEqual([1]);
  });

  it('a session on another device does not take the sound over', async () => {
    const s = script({});
    const { host, rerender } = await open();
    await connected(s.peers[0]);
    await clickEntry();
    await rerender({ connection: { ...authorized(nextSessionId()), deviceId: 'd2' }, host });
    await settle();
    await connected(s.peers[1]);
    expect(entry()).toBe('off');
    expect(toggles(s.peers[1])).toEqual([]);
  });

  it('nor does one without a device id', async () => {
    const s = script({});
    const without = (): ConnectionInput => {
      const { deviceId: _, ...params } = deepLink().params as { deviceId?: string; sessionId: string; connectCode: string; mode: 'desktop'; apiUrl: string };
      return { kind: 'deepLink', params: { ...params, apiUrl: API_URL } };
    };
    const { host, rerender } = await open({}, without());
    await connected(s.peers[0]);
    await clickEntry();
    await rerender({ connection: without(), host });
    await settle();
    await connected(s.peers[1]);
    expect(entry()).toBe('off');
  });
});

describe('remembered sound', () => {
  it('is told to the agent once a control channel that is still opening opens', async () => {
    const s = script({ channel: 'connecting' });
    await open({ prefs: rememberedOn });
    await connected(s.peers[0]);
    expect(entry()).toBe('on');
    expect(toggles(s.peers[0])).toEqual([]);
    await act(async () => {
      s.peers[0].control.readyState = 'open';
      s.peers[0].control.dispatchEvent(new Event('open'));
    });
    expect(toggles(s.peers[0])).toEqual([1]);
  });

  it('stays remembered on a device that has no sound output; the button goes off and a line says why', async () => {
    const s = script({});
    rememberedOn.set.mockClear();
    await open({ prefs: rememberedOn });
    await connected(s.peers[0]);
    expect(entry()).toBe('on');
    await act(async () => { s.peers[0].control.receive({ type: 'audio_status', available: false }); });
    expect(entry()).toBe('off');
    expect(screen.getByTestId('input-notice').textContent).toBe('This device has no sound output that can be heard here.');
    expect(rememberedOn.set).not.toHaveBeenCalled();
  });

  it('is forgotten when the device answers a click with "no sound", so the next connection shows no line', async () => {
    const s = script({});
    const { host } = await open();
    await connected(s.peers[0]);
    await clickEntry();
    await act(async () => { s.peers[0].control.receive({ type: 'audio_status', available: false }); });
    await settle();
    expect(screen.getByTestId('input-notice').textContent).toBe(en.remoteAudioUnavailable);
    expect(host.prefs.set).toHaveBeenLastCalledWith('device:d1', { audio: false });
    await reconnect(s.peers[0]);
    await connected(s.peers[1]);
    expect(entry()).toBe('off');
    expect(toggles(s.peers[1])).toEqual([]);
  });

  it('is saved for the device when the operator clicks', async () => {
    const s = script({});
    const { host } = await open();
    await connected(s.peers[0]);
    await clickEntry();
    await settle();
    expect(host.prefs.set).toHaveBeenLastCalledWith('device:d1', { audio: true });
    await clickEntry();
    await settle();
    expect(host.prefs.set).toHaveBeenLastCalledWith('device:d1', { audio: false });
  });
});

it('an unmount stops the sound', async () => {
  const s = script({});
  const { unmount } = await open();
  await connected(s.peers[0]);
  await unmount();
  expect(s.sounds[0].stopped()).toBe(true);
});
