import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipboardReadRefusedError, type PeerMediaContext } from '@breeze/remote-desktop-ui';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { useAuthStore, type User } from '@/stores/auth';
import { LATE_CLAIM_MS, createBrowserHost, type BrowserHost } from './browserHost';
import { DEFAULT_THRESHOLDS } from './mediaWatchdog';

/** Same-name channels hear each other, at once, as in one browser. */
class FakeChannel {
  static open: FakeChannel[] = [];
  static posted: Array<{ name: string; data: unknown }> = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) { FakeChannel.open.push(this); }
  postMessage(data: unknown) {
    FakeChannel.posted.push({ name: this.name, data });
    for (const other of [...FakeChannel.open]) {
      if (other !== this && other.name === this.name) other.onmessage?.({ data });
    }
  }
  close() { FakeChannel.open = FakeChannel.open.filter((channel) => channel !== this); }
}

const AUTH = { sessionId: 's1', apiUrl: 'https://api.example.test', accessToken: 'SECRET', deviceId: 'd1' };
const hosts: BrowserHost[] = [];
const reload = vi.fn();
let userId: string | null = 'u1';
let userChanged: () => void = () => {};
const offUser = vi.fn(() => { userChanged = () => {}; });

function makeHost(deviceId = 'd1') {
  const host = createBrowserHost({
    deviceId,
    getUserId: () => userId,
    subscribeToUser: (cb) => { userChanged = cb; return offUser; },
    reload,
  });
  hosts.push(host);
  return host;
}

/** A host whose component is connected, as DesktopViewer drives it. */
function connect(host = makeHost(), auth = AUTH) {
  host.sessionEnd.track(auth);
  host.registerSession(auth.sessionId);
  host.registerDevice(auth.deviceId);
  const events = vi.fn();
  host.lifecycle!.subscribe(events);
  return { host, events };
}

const clipboard = { readText: vi.fn(), writeText: vi.fn(), read: vi.fn(), write: vi.fn() };
const focus = (focused: boolean) => vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
const beforeUnload = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
const transition = (type: 'pagehide' | 'pageshow', persisted: boolean) => {
  window.dispatchEvent(Object.assign(new Event(type), { persisted }));
};
const storage = (key: string | null, newValue: string | null) =>
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }));

beforeEach(() => {
  vi.useFakeTimers();
  userId = 'u1';
  localStorage.clear();
  FakeChannel.open = [];
  FakeChannel.posted = [];
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  focus(true);
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('allows WebRTC only and drops untrusted input', () => {
  const host = makeHost();
  expect(host.kind).toBe('browser');
  expect(host.transports).toEqual({ websocketFallback: false, vncSwitch: false });
  expect(host.dropUntrustedInput).toBe(true);
});

it('sets the title of the tab', () => {
  makeHost().setTitle('HOST-1');
  expect(document.title).toBe('HOST-1');
});

describe('clipboard', () => {
  it('read while unfocused returns null and does not call the API', async () => {
    const { host } = connect();
    focus(false);
    expect(await host.clipboard.readText()).toBeNull();
    expect(await host.clipboard.readImagePng()).toBeNull();
    await expect(host.clipboard.writeText('x')).rejects.toThrow();
    await expect(host.clipboard.writeImage(new Uint8Array([1]), 'png')).rejects.toThrow();
    for (const call of Object.values(clipboard)) expect(call).not.toHaveBeenCalled();
  });

  it('is off before the session connects and after it ended', async () => {
    clipboard.readText.mockResolvedValue('text');
    const host = makeHost();
    expect(await host.clipboard.readText()).toBeNull();
    connect(host);
    expect(await host.clipboard.readText()).toBe('text');
    host.unregisterSession();
    expect(await host.clipboard.readText()).toBeNull();
    expect(clipboard.readText).toHaveBeenCalledOnce();
  });

  it('drops a read that finishes after the session ended', async () => {
    let answer!: (text: string) => void;
    clipboard.readText.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const { host } = connect();
    const read = host.clipboard.readText();
    host.unregisterSession();
    answer('late');
    expect(await read).toBeNull();
  });

  describe('a read that fails', () => {
    const permission = (query: () => Promise<{ state: string }>) =>
      Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query } });
    const fail = (err: unknown) => { clipboard.readText.mockRejectedValue(err); clipboard.read.mockRejectedValue(err); };
    const reads = (host: BrowserHost) => [host.clipboard.readText(), host.clipboard.readImagePng(), host.readPasteText()];
    afterEach(() => { Reflect.deleteProperty(navigator, 'permissions'); });

    it('is a refusal when the browser does not allow it', async () => {
      fail(new DOMException('denied', 'NotAllowedError'));
      const { host } = connect();
      for (const read of reads(host)) await expect(read).rejects.toBeInstanceOf(ClipboardReadRefusedError);
    });

    it('is a refusal when the permission says denied, whatever the error', async () => {
      fail(new DOMException('no', 'DataError'));
      const query = vi.fn(async () => ({ state: 'denied' }));
      permission(query);
      const { host } = connect();
      for (const read of reads(host)) await expect(read).rejects.toBeInstanceOf(ClipboardReadRefusedError);
      expect(query).toHaveBeenCalledWith({ name: 'clipboard-read' });
    });

    it.each([
      ['the permission is granted', async () => ({ state: 'granted' })],
      ['the browser has no such permission', async () => { throw new TypeError('clipboard-read'); }],
    ])('is an empty clipboard when %s', async (_what, query) => {
      fail(new DOMException('no', 'DataError'));
      permission(query as () => Promise<{ state: string }>);
      const { host } = connect();
      expect(await Promise.all(reads(host))).toEqual([null, null, null]);
    });

    it('is an empty clipboard without the permissions API', async () => {
      fail(new TypeError('no'));
      expect(await Promise.all(reads(connect().host))).toEqual([null, null, null]);
    });

    it('is still a refusal when the prompt of the browser has the focus', async () => {
      const { host } = connect();
      clipboard.readText.mockImplementation(async () => { focus(false); throw new DOMException('denied', 'NotAllowedError'); });
      await expect(host.clipboard.readText()).rejects.toBeInstanceOf(ClipboardReadRefusedError);
    });
  });

  it('an empty text is null; an image is read as PNG', async () => {
    clipboard.readText.mockResolvedValue('');
    clipboard.read.mockResolvedValue([
      { types: ['text/plain'], getType: vi.fn() },
      { types: ['image/png'], getType: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2]).buffer }) },
    ]);
    const { host } = connect();
    expect(await host.clipboard.readText()).toBeNull();
    expect(await host.clipboard.readImagePng()).toEqual(new Uint8Array([1, 2]));
    clipboard.read.mockResolvedValue([{ types: ['text/plain'], getType: vi.fn() }]);
    expect(await host.clipboard.readImagePng()).toBeNull();
  });

  it('writes a PNG as it is, and a JPEG as PNG', async () => {
    vi.stubGlobal('ClipboardItem', class { constructor(readonly items: Record<string, Blob>) {} });
    const { host } = connect();
    await host.clipboard.writeImage(new Uint8Array([1, 2, 3]), 'png');
    const png = clipboard.write.mock.calls[0]![0][0].items['image/png'] as Blob;
    expect([png.type, png.size]).toEqual(['image/png', 3]);

    const bitmap = { width: 4, height: 2, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as never);
    const converted = new Blob(['converted'], { type: 'image/png' });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(converted));
    await host.clipboard.writeImage(new Uint8Array([9]), 'jpeg');
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0);
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(clipboard.write.mock.calls[1]![0][0].items['image/png']).toBe(converted);
  });
});

describe('prefs', () => {
  it('keeps each key in localStorage, also the default for new devices', async () => {
    const { prefs } = makeHost();
    await prefs.set('device:d1', { audio: true });
    await prefs.set('defaults', { keyboardMode: 'x' });
    expect(JSON.parse(localStorage.getItem('breeze-remote-desktop-prefs:d1')!)).toEqual({ audio: true });
    expect(await makeHost('d2').prefs.get('defaults')).toEqual({ keyboardMode: 'x' });
    expect(await prefs.get('device:unknown')).toBeUndefined();
  });

  it('survive a throwing localStorage', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const { prefs } = makeHost();
    expect(await prefs.get('device:d1')).toBeUndefined();
    await prefs.set('device:d1', { audio: true });
    expect(await prefs.get('device:d1')).toEqual({ audio: true });
  });

  it('a corrupt entry reads as none', async () => {
    localStorage.setItem('breeze-remote-desktop-prefs:d1', '{');
    expect(await makeHost().prefs.get('device:d1')).toBeUndefined();
  });
});

describe('one tab per device', () => {
  it('second host for the same device emits replaced on the first', () => {
    const first = connect();
    vi.advanceTimersByTime(1000);
    const second = connect();
    expect(first.events.mock.calls).toEqual([[{ kind: 'replaced' }]]);
    expect(second.events).not.toHaveBeenCalled();
  });

  it('tells nobody about the session: only that the device was claimed, and when', () => {
    connect();
    expect(FakeChannel.posted).toEqual([{ name: 'breeze-remote-desktop:d1', data: { type: 'claim', at: Date.now() } }]);
  });

  it('claims as soon as the session exists, before it connects', () => {
    const first = connect();
    vi.advanceTimersByTime(1000);
    makeHost().sessionEnd.track(AUTH);
    expect(first.events).toHaveBeenCalledOnce();
  });

  it('another device, an older claim and a foreign message change nothing', () => {
    const { events } = connect();
    vi.advanceTimersByTime(1000);
    connect(makeHost('d2'), { ...AUTH, deviceId: 'd2' });
    const stranger = new FakeChannel('breeze-remote-desktop:d1');
    stranger.postMessage({ type: 'claim', at: Date.now() - 60_000 });
    stranger.postMessage({ type: 'claim' });
    stranger.postMessage(null);
    stranger.postMessage({ type: 'other', at: Date.now() + 1 });
    expect(events).not.toHaveBeenCalled();
  });

  it('a claim just after the server ended the old session still says replaced; a much later one does not', () => {
    const early = connect();
    early.host.unregisterSession();
    vi.advanceTimersByTime(LATE_CLAIM_MS - 1);
    makeHost().sessionEnd.track(AUTH);
    expect(early.events).toHaveBeenCalledOnce();

    const late = connect(makeHost('d2'));
    late.host.unregisterSession();
    vi.advanceTimersByTime(LATE_CLAIM_MS + 1);
    makeHost('d2').sessionEnd.track(AUTH);
    expect(late.events).not.toHaveBeenCalled();
  });

  it('works without BroadcastChannel', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    expect(() => connect()).not.toThrow();
  });
});

describe('sign-out', () => {
  const signedOut = [[{ kind: 'signed-out' }]];
  const stored = (id: string | null) => JSON.stringify({ state: { user: id && { id }, isAuthenticated: !!id }, version: 2 });

  it('logout hook emits signed-out, once for the whole sign-out', () => {
    const { events } = connect();
    runLogoutHooks();
    userId = null;
    userChanged();
    expect(events.mock.calls).toEqual(signedOut);
  });

  it('storage removal of breeze-auth emits signed-out', () => {
    const { events } = connect();
    storage('breeze-org', null);
    expect(events).not.toHaveBeenCalled();
    storage('breeze-auth', null);
    expect(events.mock.calls).toEqual(signedOut);
  });

  it('another tab that stores no user and then removes the key signs out once', () => {
    const { events } = connect();
    storage('breeze-auth', stored(null));
    storage('breeze-auth', null);
    expect(events.mock.calls).toEqual(signedOut);
  });

  it('a cleared storage emits signed-out', () => {
    const { events } = connect();
    storage(null, null);
    expect(events.mock.calls).toEqual(signedOut);
  });

  it('another account stored by another tab emits signed-out; the same one does not', () => {
    const { events } = connect();
    storage('breeze-auth', stored('u1'));
    storage('breeze-auth', '{');
    expect(events).not.toHaveBeenCalled();
    storage('breeze-auth', stored('u2'));
    expect(events.mock.calls).toEqual(signedOut);
  });

  it('user id change emits signed-out', () => {
    const { events } = connect();
    userChanged();
    expect(events).not.toHaveBeenCalled();
    userId = 'u2';
    userChanged();
    expect(events.mock.calls).toEqual(signedOut);
  });

  it('takes the user at connect when none was known before', () => {
    userId = null;
    const host = makeHost();
    userId = 'u1';
    userChanged();
    const { events } = connect(host);
    userChanged();
    expect(events).not.toHaveBeenCalled();
    userId = null;
    userChanged();
    expect(events).toHaveBeenCalledOnce();
  });

  it('watches the auth store by default', () => {
    useAuthStore.setState({ user: { id: 'u1' } as User });
    const host = createBrowserHost({ deviceId: 'd1', reload });
    hosts.push(host);
    const { events } = connect(host);
    useAuthStore.setState({ user: { id: 'u2' } as User });
    expect(events.mock.calls).toEqual(signedOut);
    useAuthStore.setState({ user: null });
  });

  it('one listener that throws does not keep the event from the others', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = makeHost();
    host.lifecycle!.subscribe(() => { throw new Error('broken'); });
    const { events } = connect(host);
    runLogoutHooks();
    expect(events).toHaveBeenCalledOnce();
  });
});

describe('leaving the page', () => {
  it('beforeunload prevented only while connected, and never calls the onWindowClosing handler', () => {
    const host = makeHost();
    const closing = vi.fn(async () => {});
    host.onWindowClosing(closing);
    expect(beforeUnload()).toBe(false);
    connect(host);
    expect(beforeUnload()).toBe(true);
    host.unregisterSession();
    expect(beforeUnload()).toBe(false);
    expect(closing).not.toHaveBeenCalled();
  });

  it('pagehide calls the onWindowClosing handler, until it unsubscribes', () => {
    const { host } = connect();
    const closing = vi.fn(async () => {});
    const off = host.onWindowClosing(closing);
    transition('pagehide', false);
    expect(closing).toHaveBeenCalledOnce();
    off();
    transition('pagehide', false);
    expect(closing).toHaveBeenCalledOnce();
  });

  it('a handler that fails is contained', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { host } = connect();
    host.onWindowClosing(async () => { throw new Error('broken'); });
    transition('pagehide', false);
    await vi.advanceTimersByTimeAsync(0);
    expect(error).toHaveBeenCalledOnce();
  });

  it('the host itself sends no End', async () => {
    const fetchSpy = vi.fn();
    const sendBeacon = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: sendBeacon });
    const { host } = connect();
    expect(host.sessionEnd.track(AUTH)).toBe(AUTH);
    expect(host.sessionEnd.track(null)).toBeNull();
    transition('pagehide', false);
    runLogoutHooks();
    await host.sessionEnd.disarm('s1');
    host.dispose();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sendBeacon).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, 'sendBeacon');
  });

  it('a page restored from the back/forward cache is not connected and loads again', async () => {
    clipboard.readText.mockResolvedValue('text');
    const { host } = connect();
    transition('pageshow', false);
    expect(reload).not.toHaveBeenCalled();
    transition('pagehide', true);
    expect(FakeChannel.open).toEqual([]);
    transition('pageshow', true);
    expect(reload).toHaveBeenCalledOnce();
    expect(beforeUnload()).toBe(false);
    expect(await host.clipboard.readText()).toBeNull();
  });
});

describe('files and links', () => {
  it('saveScreenshot creates and revokes a blob URL, and says the file name', async () => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:x');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));
    let download = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      download = `${this.href} ${this.download}`;
      expect(revokeObjectURL).not.toHaveBeenCalled();
    });
    expect(await makeHost().saveScreenshot(new Uint8Array([1, 2]), 'shot.png')).toBe('shot.png');
    expect(download).toBe('blob:x shot.png');
    expect(createObjectURL.mock.calls[0]![0]).toMatchObject({ type: 'image/png', size: 2 });
    vi.advanceTimersByTime(60_000);
    expect(revokeObjectURL.mock.calls).toEqual([['blob:x']]);
  });

  it('openExternal opens a web page without an opener, and nothing else', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const host = makeHost();
    await host.openExternal('https://docs.example.test/x');
    expect(open.mock.calls).toEqual([['https://docs.example.test/x', '_blank', 'noopener,noreferrer']]);
    await expect(host.openExternal('javascript:alert(1)')).rejects.toThrow();
    await expect(host.openExternal('not a url')).rejects.toThrow();
    expect(open).toHaveBeenCalledOnce();
  });
});

describe('media.attach', () => {
  type FrameMeta = { width: number; height: number; receiveTime?: number; presentationTime?: number };
  type FrameCallback = (now: number, meta: FrameMeta) => void;

  function attach({ callbacks = true } = {}) {
    let stats: Array<Record<string, unknown>> = [];
    let frame: FrameCallback | null = null;
    const video = { videoWidth: 0, videoHeight: 1080, readyState: 0 } as Record<string, unknown>;
    if (callbacks) {
      video.requestVideoFrameCallback = vi.fn((cb: FrameCallback) => { frame = cb; return 7; });
      video.cancelVideoFrameCallback = vi.fn(() => { frame = null; });
    }
    const getStats = vi.fn(async () => new Map(stats.map((s, i) => [i, s])));
    const ctx = {
      pc: { getStats }, video,
      requestKeyframe: vi.fn(), markFirstFrame: vi.fn(), framePresented: vi.fn(), failTerminal: vi.fn(),
    };
    const detach = makeHost().media!.attach(ctx as unknown as PeerMediaContext);
    return {
      ctx, video, getStats, detach,
      present: (meta: Partial<FrameMeta> = {}) => { const cb = frame; frame = null; cb?.(0, { width: 1920, height: 1080, ...meta }); },
      waitingForFrame: () => frame !== null,
      run: async (seconds: number, next: (second: number) => Record<string, unknown>) => {
        for (let s = 1; s <= seconds; s += 1) {
          stats = [{ type: 'inbound-rtp', kind: 'video', ...next(s) }];
          await vi.advanceTimersByTimeAsync(1000);
        }
      },
    };
  }
  const undecoded = (s: number) => ({ packetsReceived: s, framesDecoded: 0 });
  const decodeSeconds = (DEFAULT_THRESHOLDS.decodeGraceMs * 2) / 1000 + 1;

  it('first presented frame calls markFirstFrame', () => {
    const { ctx, present, waitingForFrame } = attach();
    expect(ctx.markFirstFrame).not.toHaveBeenCalled();
    present();
    present();
    expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
    expect(waitingForFrame()).toBe(true);
  });

  it('a first frame of 2 x 2 pixels opens nothing; the next real one does', () => {
    const { ctx, present, waitingForFrame } = attach();
    present({ width: 2, height: 2 });
    present({ width: 1920, height: 2 });
    expect(ctx.markFirstFrame).not.toHaveBeenCalled();
    expect(ctx.framePresented).not.toHaveBeenCalled();
    expect(waitingForFrame()).toBe(true);
    present();
    expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
  });

  it('without frame callbacks a picture of 2 x 2 pixels opens nothing either', async () => {
    const { ctx, video, run } = attach({ callbacks: false });
    Object.assign(video, { videoWidth: 2, videoHeight: 2, readyState: 4 });
    await run(3, (s) => { video.currentTime = s; return { packetsReceived: s, framesDecoded: s }; });
    expect(ctx.markFirstFrame).not.toHaveBeenCalled();
    expect(ctx.framePresented).not.toHaveBeenCalled();
  });

  it('passes every frame on with its size and when it arrived', () => {
    const { ctx, present } = attach();
    const now = performance.now();
    present({ receiveTime: now - 40, presentationTime: now - 5 });
    present({ width: 2560, height: 1440 });
    expect(ctx.framePresented.mock.calls).toEqual([
      [{ width: 1920, height: 1080, presentedAt: now - 5, receivedAt: now - 40 }],
      [{ width: 2560, height: 1440, presentedAt: now, receivedAt: undefined }],
    ]);
  });

  it('without frame callbacks a frame is as old as the last look, and a still picture is no new frame', async () => {
    const { ctx, video, run } = attach({ callbacks: false });
    const start = performance.now();
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080, readyState: 4, currentTime: 0 });
    const sample = (s: number) => ({ packetsReceived: s, framesDecoded: s });
    await run(2, sample); // the first look finds the picture, the second one the same
    ctx.framePresented.mockClear();
    video.currentTime = 1;
    await run(3, sample);
    expect(ctx.framePresented.mock.calls).toEqual([[{ width: 1920, height: 1080, presentedAt: start + 2000 }]]);
  });

  it('where frame callbacks work, a picture that stands still is never passed on again', async () => {
    const { ctx, video, run, present } = attach();
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080, readyState: 4, currentTime: 0 });
    present();
    video.currentTime = 7; // moved by the frame above
    await run(10, () => ({ packetsReceived: 1, framesDecoded: 1 }));
    expect(ctx.framePresented).toHaveBeenCalledOnce();
  });

  it("decode failure calls failTerminal('decode'), after one keyframe request", async () => {
    const { ctx, run } = attach();
    await run(decodeSeconds, undecoded);
    expect(ctx.requestKeyframe).toHaveBeenCalledOnce();
    expect(ctx.failTerminal.mock.calls).toEqual([['decode']]);
  });

  it('no media at all is left to the component', async () => {
    const { ctx, run } = attach();
    await run(120, () => ({ packetsReceived: 0, framesDecoded: 0 }));
    expect(ctx.failTerminal).not.toHaveBeenCalled();
  });

  it('without frame callbacks, a picture with a size counts as presented', async () => {
    const { ctx, video, run } = attach({ callbacks: false });
    await run(1, (s) => ({ packetsReceived: s, framesDecoded: s }));
    video.videoWidth = 1920;
    await run(1, (s) => ({ packetsReceived: s, framesDecoded: s }));
    expect(ctx.markFirstFrame).not.toHaveBeenCalled();
    video.readyState = 2;
    await run(1, (s) => ({ packetsReceived: s, framesDecoded: s }));
    expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
  });

  it('a frame callback that exists but never fires does not end a working picture', async () => {
    const { ctx, video, run } = attach();
    Object.assign(video, { videoWidth: 1920, readyState: 4, currentTime: 0 });
    await run(60, (s) => { video.currentTime = s; return { packetsReceived: s, framesDecoded: s }; });
    expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
    expect(ctx.failTerminal).not.toHaveBeenCalled();
  });

  it('a frame callback that works is not second-guessed: nothing is presented before it says so', async () => {
    const { ctx, video, run, present } = attach();
    Object.assign(video, { videoWidth: 1920, readyState: 4 });
    await run(1, (s) => ({ packetsReceived: s, framesDecoded: s }));
    expect(ctx.markFirstFrame).not.toHaveBeenCalled();
    present();
    expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
  });

  describe('with frame callbacks, media that arrives late', () => {
    const decoded = (s: number) => ({ packetsReceived: s, framesDecoded: s });
    async function arriveAfterFiveSeconds() {
      const attached = attach();
      await attached.run(5, () => ({ packetsReceived: 0, framesDecoded: 0 }));
      Object.assign(attached.video, { videoWidth: 1920, readyState: 4 });
      await attached.run(1, decoded);
      expect(attached.ctx.markFirstFrame).not.toHaveBeenCalled();
      return attached;
    }

    it('gets the whole grace from the moment there is a picture', async () => {
      const { ctx, run } = await arriveAfterFiveSeconds();
      await run(1, decoded);
      expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
    });

    it('is opened by a frame callback within the grace', async () => {
      const { ctx, present, run } = await arriveAfterFiveSeconds();
      present();
      expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
      await run(5, decoded);
      expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
    });

    it.each([['data', { readyState: 1 }], ['size', { videoWidth: 0 }]])('starts the grace again when the picture loses its %s', async (_what, lost) => {
      const { ctx, video, run } = await arriveAfterFiveSeconds();
      Object.assign(video, lost);
      await run(1, decoded);
      Object.assign(video, { videoWidth: 1920, readyState: 4 });
      await run(1, decoded);
      expect(ctx.markFirstFrame).not.toHaveBeenCalled();
      await run(1, decoded);
      expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
    });
  });

  it.each([[{ framesDecoded: 5 }], [{}]])('without frame callbacks a frozen picture is still a stall (%o)', async (decoded) => {
    const { ctx, video, run } = attach({ callbacks: false });
    Object.assign(video, { videoWidth: 1920, readyState: 4, currentTime: 5 });
    await run(20, (s) => ({ packetsReceived: s, ...decoded }));
    expect(ctx.markFirstFrame).toHaveBeenCalledOnce();
    expect(ctx.requestKeyframe).toHaveBeenCalledOnce();
    expect(ctx.failTerminal.mock.calls).toEqual([['stall']]);
  });

  it('statistics that cannot be read, or never come, conclude nothing', async () => {
    const failing = attach();
    failing.getStats.mockRejectedValue(new Error('closed'));
    failing.present();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(failing.ctx.failTerminal).not.toHaveBeenCalled();

    const hanging = attach();
    hanging.getStats.mockReturnValue(new Promise(() => {}));
    hanging.present();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(hanging.getStats).toHaveBeenCalledOnce();
    expect(hanging.ctx.failTerminal).not.toHaveBeenCalled();
  });

  it('a hidden tab suspends the watchdog', async () => {
    const { ctx, run } = attach();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await run(60, undecoded);
    expect(ctx.failTerminal).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await run(decodeSeconds, undecoded);
    expect(ctx.failTerminal.mock.calls).toEqual([['decode']]);
  });

  it('a track attached in a hidden tab starts suspended', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const { ctx, run } = attach();
    await run(60, undecoded);
    expect(ctx.failTerminal).not.toHaveBeenCalled();
  });

  it('detach stops everything, also a reading on its way', async () => {
    const { ctx, video, getStats, detach, present } = attach();
    let answer!: (report: Map<number, unknown>) => void;
    getStats.mockReturnValue(new Promise((resolve) => { answer = resolve; }) as never);
    await vi.advanceTimersByTimeAsync(1000);
    detach();
    answer(new Map([[0, { type: 'inbound-rtp', kind: 'video', packetsReceived: 1, framesDecoded: 0 }]]));
    present();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(7);
    expect(getStats).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    for (const call of [ctx.markFirstFrame, ctx.failTerminal, ctx.requestKeyframe]) expect(call).not.toHaveBeenCalled();
  });
});

it('dispose unregisters every listener', () => {
  const targets = [window, document];
  const live = new Set<string>();
  targets.forEach((target, index) => {
    const { addEventListener, removeEventListener } = target;
    vi.spyOn(target, 'addEventListener').mockImplementation(function (this: EventTarget, ...args: unknown[]) {
      live.add(`${index}:${String(args[0])}`);
      return (addEventListener as (...a: unknown[]) => void).apply(target, args);
    });
    vi.spyOn(target, 'removeEventListener').mockImplementation(function (this: EventTarget, ...args: unknown[]) {
      live.delete(`${index}:${String(args[0])}`);
      return (removeEventListener as (...a: unknown[]) => void).apply(target, args);
    });
  });
  const logoutHooks = () => (globalThis as { __breezeLogoutHooks_v1?: Set<unknown> }).__breezeLogoutHooks_v1?.size ?? 0;
  const hooksBefore = logoutHooks();
  const { host, events } = connect();
  expect(logoutHooks()).toBe(hooksBefore + 1);
  const closing = vi.fn(async () => {});
  host.onWindowClosing(closing);
  const video = { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {} };
  host.media!.attach({ pc: { getStats: async () => new Map() }, video } as unknown as PeerMediaContext);
  expect([...live].sort()).toEqual(['0:beforeunload', '0:pagehide', '0:pageshow', '0:storage', '1:visibilitychange']);

  host.dispose();
  expect([...live]).toEqual([]);
  expect(FakeChannel.open).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  runLogoutHooks();
  transition('pagehide', false);
  expect(events).not.toHaveBeenCalled();
  expect(closing).not.toHaveBeenCalled();
  expect(logoutHooks()).toBe(hooksBefore);
  expect(offUser).toHaveBeenCalledOnce();
});
