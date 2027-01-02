import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, type ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { useAuthStore, type User } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { LATE_CLAIM_MS } from '@/lib/remoteDesktop/browserHost';
import { SHARED_ACTIVITY_KEY } from '@/lib/sessionActivity';
import ToastContainer from '@/components/shared/Toast';
import en from '@/locales/en/remote.json';

const mocks = vi.hoisted(() => ({
  connectWebRTC: vi.fn(),
  runMediaPreflight: vi.fn(),
  stopReplay: vi.fn(async () => {}),
  captureException: vi.fn(),
  clearBreadcrumbs: vi.fn(),
  /** Makes a part of the component throw while it is set. */
  renderError: null as Error | null,
  effectError: null as Error | null,
  watchdogs: [] as { onTerminal(kind: 'decode' | 'present' | 'stall'): void }[],
}));
// The real component and the real host, down to the peer connection.
vi.mock('../../../../../../packages/remote-desktop-ui/src/transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  connectWebRTC: mocks.connectWebRTC,
}));
// The component drops scripted events, and every event of a test is one.
vi.mock('../../../../../../packages/remote-desktop-ui/src/trustedInput', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  dropUntrustedEvents: () => () => {},
}));
vi.mock('../../../../../../packages/remote-desktop-ui/src/components/ViewerToolbar', async (importOriginal) => {
  const { default: Real } = await importOriginal<{ default: ComponentType<object> }>();
  return {
    default: (props: object) => {
      if (mocks.renderError) throw mocks.renderError;
      useEffect(() => { if (mocks.effectError) throw mocks.effectError; }, []);
      return <Real {...props} />;
    },
  };
});
vi.mock('@/lib/remoteDesktop/mediaPreflight', () => ({ runMediaPreflight: mocks.runMediaPreflight }));
// The real watchdog; the test keeps what it reports to.
vi.mock('@/lib/remoteDesktop/mediaWatchdog', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/remoteDesktop/mediaWatchdog')>();
  return {
    ...real,
    createMediaWatchdog: (io: Parameters<typeof real.createMediaWatchdog>[0]) => {
      mocks.watchdogs.push(io);
      return real.createMediaWatchdog(io);
    },
  };
});
vi.mock('@sentry/astro', () => ({
  getReplay: () => ({ stop: mocks.stopReplay }),
  captureMessage: vi.fn(),
  captureException: mocks.captureException,
  getIsolationScope: () => ({ clearBreadcrumbs: mocks.clearBreadcrumbs }),
}));

import BrowserDesktopPage from './BrowserDesktopPage';
import { SETTLE_MS } from './StateCard';

const DEVICE = '11111111-2222-4333-8444-555555555555';
const CODE = 'CONNECT-CODE-SECRET';
const TOKEN = 'VIEWER-TOKEN-SECRET';
const text = en.browserDesktop;

class FakeBroadcast {
  static open: FakeBroadcast[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) { FakeBroadcast.open.push(this); }
  postMessage(data: unknown) {
    for (const other of [...FakeBroadcast.open]) if (other !== this && other.name === this.name) other.onmessage?.({ data });
  }
  close() { FakeBroadcast.open = FakeBroadcast.open.filter((channel) => channel !== this); }
}

type Step = 'config' | 'create' | 'mint' | 'exchange' | 'end' | 'viewer-end' | 'other';
type Reply = () => Response | Promise<Response>;
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let calls: { step: Step; url: string; init?: RequestInit }[];
let replies: Record<Step, Reply>;
let created: number;
let webrtc: Parameters<typeof import('@breeze/remote-desktop-ui').connectWebRTC>[1][];

function stepOf(url: string): Step {
  const { pathname } = new URL(url, 'http://localhost');
  if (pathname.endsWith('/config')) return 'config';
  if (pathname.endsWith('/remote/sessions')) return 'create';
  if (pathname.endsWith('/desktop-connect-code')) return 'mint';
  if (pathname.endsWith('/connect/exchange')) return 'exchange';
  if (pathname.endsWith('/viewer/end')) return 'viewer-end';
  if (pathname.endsWith('/end')) return 'end';
  return 'other';
}
const count = (step: Step) => calls.filter((call) => call.step === step).length;
/** End requests, whichever credential they carry. */
const ends = () => count('end') + count('viewer-end');

const flush = () => act(async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); });
/** Lets the card take clicks. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(SETTLE_MS); });
/** What the page announces. The viewer's toolbar has a place of its own for its notices. */
const announced = () => {
  const own = screen.getAllByRole('status').filter((el) => el.dataset.testid !== 'input-notice');
  expect(own).toHaveLength(1);
  return own[0]!;
};
const click = async (id: string) => { fireEvent.click(screen.getByTestId(id)); await flush(); };

/** A reply the test sends later. */
function held() {
  let send!: (response: Response) => void;
  const reply = new Promise<Response>((resolve) => { send = resolve; });
  return { reply: () => reply, send: async (response: Response) => { send(response); await flush(); } };
}

const flag = (browserDesktop: boolean) => { replies.config = () => json({ features: { browserDesktop } }); };

async function open() {
  const view = render(<BrowserDesktopPage deviceId={DEVICE} />);
  await flush();
  return view;
}
async function openReady() {
  const view = await open();
  screen.getByTestId('browser-desktop-ready');
  return view;
}
async function openConnected() {
  const view = await openReady();
  await click('browser-desktop-connect');
  screen.getByTestId('browser-desktop-connected');
  await act(async () => { webrtc.at(-1)!.onConnected(); });
  await flush();
  return view;
}
/** A video track arrives, and with it the host's watchdog. */
const videoTrack = (pc: RTCPeerConnection) => webrtc.at(-1)!.onVideoTrack?.({
  pc, controlChannel: Object.assign(new EventTarget(), { readyState: 'open', send: vi.fn() }) as unknown as RTCDataChannel,
});
const signOutElsewhere = () => window.dispatchEvent(new StorageEvent('storage', { key: 'breeze-auth', newValue: null }));
const otherTab = () => new FakeBroadcast(`breeze-remote-desktop:${DEVICE}`).postMessage({ type: 'claim', at: Date.now() + 1 });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  calls = [];
  created = 0;
  webrtc = [];
  FakeBroadcast.open = [];
  replies = {
    config: () => json({ features: { browserDesktop: true } }),
    create: () => json({ id: `s${(created += 1)}` }, 201),
    mint: () => json({ code: CODE }),
    exchange: () => json({ accessToken: TOKEN, expiresInSeconds: 900, hostname: 'PC-1', osType: 'windows' }),
    end: () => json({ ok: true }),
    'viewer-end': () => json({ ok: true }),
    other: () => json({}),
  };
  vi.stubGlobal('BroadcastChannel', FakeBroadcast);
  // Only its presence counts; connectWebRTC is the fake above.
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const step = stepOf(url);
    calls.push({ step, url, init });
    return replies[step]();
  }));
  mocks.renderError = null;
  mocks.effectError = null;
  mocks.stopReplay.mockImplementation(async () => {});
  mocks.runMediaPreflight.mockResolvedValue({ ok: true, engine: 'chromium' });
  mocks.connectWebRTC.mockImplementation(async (_auth: unknown, callbacks: (typeof webrtc)[number]) => {
    webrtc.push(callbacks);
    const channel = () => Object.assign(new EventTarget(), { readyState: 'open', bufferedAmount: 0, send: vi.fn(), close: vi.fn() });
    const pc = Object.assign(new EventTarget(), { getStats: async () => new Map(), signalingState: 'stable', connectionState: 'connected' });
    return {
      kind: 'webrtc', pc, videoElement: callbacks.videoElement, controlChannel: channel(), inputChannel: channel(),
      openReliableInput: () => null, close: vi.fn(),
    };
  });
  const initial = useFeaturesStore.getInitialState();
  useFeaturesStore.setState({ features: initial.features, loaded: false, configOk: false });
  useAuthStore.setState({
    user: { id: 'u1', email: 'a@example.test' } as User,
    tokens: { accessToken: 'dashboard-token', expiresInSeconds: 900 },
    isAuthenticated: true,
  });
  window.history.replaceState(null, '', `/remote/desktop/${DEVICE}`);
  document.title = 'Remote Desktop | Breeze RMM';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the flag', () => {
  const nothingStarted = () => {
    expect(calls.map(({ step }) => step).filter((step) => step !== 'config')).toEqual([]);
    expect(mocks.runMediaPreflight).not.toHaveBeenCalled();
  };

  it('off: disabled, with no media check and no session, code or exchange call', async () => {
    flag(false);
    await open();
    screen.getByTestId('browser-desktop-disabled');
    nothingStarted();
  });

  it('not known yet: only says it is checking', async () => {
    const config = held();
    replies.config = config.reply;
    await open();
    screen.getByTestId('browser-desktop-checking');
    nothingStarted();
    await config.send(json({ features: { browserDesktop: true } }));
    screen.getByTestId('browser-desktop-ready');
  });

  it.each<[string, Reply]>([
    ['an error answer', () => json({}, 500)],
    ['no answer', () => Promise.reject(new TypeError('offline'))],
    ['an answer without the flag', () => json({ features: {} })],
  ])('a failed read counts as off: %s', async (_name, reply) => {
    replies.config = reply;
    await open();
    screen.getByTestId('browser-desktop-disabled');
    nothingStarted();
  });
});

describe('before a session', () => {
  it.each([
    ['no-h264', text.unsupported.noH264],
    ['no-webrtc', text.unsupported.noWebrtc],
  ] as const)('a failed media check (%s) says why and makes no session call', async (reason, message) => {
    mocks.runMediaPreflight.mockResolvedValue({ ok: false, reason });
    await open();
    expect(screen.getByTestId('browser-desktop-unsupported')).toHaveAttribute('data-variant', reason);
    expect(screen.getByTestId('browser-desktop-unsupported')).toHaveTextContent(message);
    screen.getByTestId('browser-desktop-back');
    expect(calls.map(({ step }) => step)).toEqual(['config']);
  });

  it('never connects without a click', async () => {
    await openReady();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    screen.getByTestId('browser-desktop-ready');
    expect(calls.map(({ step }) => step)).toEqual(['config']);
  });

  it('a reload shows ready again and makes no session call', async () => {
    const { unmount } = await openConnected();
    unmount();
    await flush();
    const before = calls.length;
    await openReady();
    expect(calls.slice(before).filter(({ step }) => step !== 'config')).toEqual([]);
  });

  it('shows the notice only for an engine that is not officially supported', async () => {
    const { unmount } = await openReady();
    expect(screen.queryByTestId('browser-desktop-unofficial-notice')).toBeNull();
    unmount();
    mocks.runMediaPreflight.mockResolvedValue({ ok: true, engine: 'other' });
    await openReady();
    screen.getByTestId('browser-desktop-unofficial-notice');
  });

  it('does not fetch the installer because its link has the focus', async () => {
    vi.stubGlobal('navigator', Object.create(navigator, {
      userAgent: { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      platform: { value: 'Win32' },
    }));
    mocks.runMediaPreflight.mockResolvedValue({ ok: false, reason: 'no-h264' });
    await open();
    expect(screen.getByTestId('browser-desktop-download-viewer')).toHaveFocus();
    expect(screen.getByTestId('browser-desktop-download-viewer')).toHaveAttribute('data-astro-prefetch', 'false');
  });

  it('Copy link copies the address, which has no secret in it', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    window.history.replaceState(null, '', `/remote/desktop/${DEVICE}#ws=2`);
    mocks.runMediaPreflight.mockResolvedValue({ ok: false, reason: 'no-h264' });
    await open();
    await click('browser-desktop-copy-link');
    expect(writeText).toHaveBeenCalledWith(window.location.href);
    expect(screen.getByTestId('browser-desktop-copy-link')).toHaveTextContent(text.actions.linkCopied);
  });

  it('says so when the link could not be copied', async () => {
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: () => Promise.reject(new Error('no')) } }));
    mocks.runMediaPreflight.mockResolvedValue({ ok: false, reason: 'no-h264' });
    await open();
    await click('browser-desktop-copy-link');
    expect(screen.getByTestId('browser-desktop-copy-failed')).toHaveTextContent(text.actions.copyFailed);
  });

  it('Back to device is a full page load, so pagehide fires', async () => {
    await openReady();
    const back = screen.getByTestId('browser-desktop-back');
    expect(back).toHaveAttribute('href', `/devices/${DEVICE}`);
    expect(back).toHaveAttribute('data-astro-reload');
  });
});

describe('Connect', () => {
  it('creates one session, mints one code, exchanges it once', async () => {
    await openConnected();
    expect(calls.map(({ step }) => step)).toEqual(['config', 'create', 'mint', 'exchange']);
    expect(mocks.connectWebRTC).toHaveBeenCalledTimes(1);
    expect(mocks.connectWebRTC.mock.calls[0]![0]).toMatchObject({ sessionId: 's1', accessToken: TOKEN, deviceId: DEVICE });
    expect(ends()).toBe(0);
  });

  it('a second click while one runs does nothing', async () => {
    const mint = held();
    replies.mint = mint.reply;
    await openReady();
    const button = screen.getByTestId('browser-desktop-connect');
    const added = vi.spyOn(window, 'addEventListener');
    // Both before React draws the next state, as a fast double-click can be.
    act(() => { button.click(); button.click(); });
    await flush();
    expect(count('create')).toBe(1);
    expect(added.mock.calls.filter(([type]) => type === 'pageshow')).toHaveLength(1);
    // The second half of a slower double-click lands on what replaced the button.
    await click('browser-desktop-cancel');
    screen.getByTestId('browser-desktop-connecting');
    await mint.send(json({ code: CODE }));
    screen.getByTestId('browser-desktop-connected');
    expect(count('create')).toBe(1);
    expect(ends()).toBe(0);
  });

  it('hands the Windows session of the address to the component', async () => {
    window.history.replaceState(null, '', `/remote/desktop/${DEVICE}#ws=4`);
    await openConnected();
    expect(webrtc[0]!.targetSessionId).toBe(4);
  });

  it('Connect again makes a new session', async () => {
    await openConnected();
    act(() => { signOutElsewhere(); });
    await flush();
    cleanup();
    await openConnected();
    expect(created).toBe(2);
  });

  it('Cancel ends the session it made and says so', async () => {
    replies.mint = held().reply;
    await openReady();
    await click('browser-desktop-connect');
    await settle();
    await click('browser-desktop-cancel');
    expect(screen.getByTestId('browser-desktop-ended')).toHaveAttribute('data-reason', 'operator');
    expect(ends()).toBe(1);
  });
});

/** Every way out of a page that has a session, or is making one. */
const waysOut: [string, (unmount: () => void) => void | Promise<void>][] = [
  ['pagehide', () => { window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false })); }],
  ['unmount', (unmount) => unmount()],
  ['astro:before-swap', () => { document.dispatchEvent(new Event('astro:before-swap')); }],
  ['sign-out in this tab', () => runLogoutHooks()],
  ['sign-out in another tab', () => { signOutElsewhere(); }],
];

describe('no session stays behind', () => {
  it.each(waysOut)('%s while connected ends the session once', async (_name, leave) => {
    const { unmount } = await openConnected();
    await act(async () => { await leave(unmount); });
    await flush();
    expect(ends()).toBe(1);
    // Whatever follows does not end it again.
    unmount();
    window.dispatchEvent(new Event('pagehide'));
    await flush();
    expect(ends()).toBe(1);
  });

  describe.each(['create', 'mint', 'exchange'] as const)('while %s is on its way', (step) => {
    it.each(waysOut)('%s ends the session once', async (_name, leave) => {
      const answer = { create: () => json({ id: 's1' }, 201), mint: () => json({ code: CODE }), exchange: () => json({ accessToken: TOKEN }) }[step];
      const late = held();
      replies[step] = late.reply;
      const { unmount } = await openReady();
      await click('browser-desktop-connect');
      expect(count(step)).toBe(1);
      await act(async () => { await leave(unmount); });
      await late.send(answer());
      unmount();
      await flush();
      expect(ends()).toBe(1);
      // Aborted: the steps after this one never went out.
      expect(calls.at(-1)!.step).toMatch(/end$/);
      expect(calls.filter((call) => !call.step.endsWith('end')).at(-1)!.step).toBe(step);
      expect(mocks.connectWebRTC).not.toHaveBeenCalled();
    });
  });

  it.each(waysOut)('%s in the moment between the launch and the component ends the session once', async (_name, leave) => {
    // The last answer arrived; the outcome is on its way through the promises.
    replies.exchange = () => {
      const response = json({ accessToken: TOKEN });
      const read = response.json.bind(response);
      response.json = async () => {
        const body = await read();
        // Runs within the promise steps after this answer, one more each time.
        void (async () => { for (let i = 0; i < gap; i += 1) await Promise.resolve(); await leave(unmount); })();
        return body;
      };
      return response;
    };
    let gap = 0;
    let unmount!: () => void;
    for (gap = 0; gap < 14; gap += 1) {
      calls = [];
      ({ unmount } = await openReady());
      await click('browser-desktop-connect');
      await flush();
      expect(count('create'), `gap ${gap}`).toBe(1);
      expect(ends(), `gap ${gap}`).toBe(1);
      cleanup();
      await flush();
      expect(ends(), `gap ${gap}, unmounted`).toBe(1);
    }
  });

  it('"Opened in another tab" ends the session once', async () => {
    await openConnected();
    act(() => { otherTab(); });
    await flush();
    const ended = screen.getByTestId('browser-desktop-ended');
    expect(ended).toHaveAttribute('data-reason', 'replaced');
    expect(ended).toHaveTextContent(text.ended.replacedTitle);
    expect(ends()).toBe(1);
  });

  it.each([
    ['decode', 'browser-desktop-unsupported', text.unsupported.decodeTitle],
    ['present', 'browser-desktop-unsupported', text.unsupported.presentTitle],
    ['stall', 'browser-desktop-ended', text.ended.stallTitle],
  ] as const)('the media end (%s) ends the session once and says what happened', async (kind, testId, title) => {
    await openConnected();
    const pc = Object.assign(new EventTarget(), { getStats: async () => new Map() }) as unknown as RTCPeerConnection;
    act(() => { videoTrack(pc); });
    act(() => { mocks.watchdogs.at(-1)!.onTerminal(kind); });
    await flush();
    expect(screen.getByTestId(testId)).toHaveTextContent(title);
    expect(ends()).toBe(1);
    cleanup();
    await flush();
    expect(ends()).toBe(1);
  });

  it.each([
    ['other', 'decode', true],
    ['chromium', 'decode', false],
    ['other', 'present', false],
  ] as const)('engine %s, media end %s: the video plugin is mentioned: %s', async (engine, kind, mentioned) => {
    mocks.runMediaPreflight.mockResolvedValue({ ok: true, engine });
    await openConnected();
    act(() => { videoTrack(Object.assign(new EventTarget(), { getStats: async () => new Map() }) as unknown as RTCPeerConnection); });
    act(() => { mocks.watchdogs.at(-1)!.onTerminal(kind); });
    await flush();
    const card = screen.getByTestId('browser-desktop-unsupported');
    expect(text.unsupported.pluginLoading).toMatch(/video plugin/);
    expect(card.textContent!.includes(text.unsupported.pluginLoading)).toBe(mentioned);
    expect(card).toHaveTextContent(text.unsupported.afterSession);
  });

  it('End session ends it once, says so, and gives the tab its title back', async () => {
    await openConnected();
    expect(document.title).toBe('PC-1');
    await click('browser-desktop-end');
    expect(screen.getByTestId('browser-desktop-ended')).toHaveAttribute('data-reason', 'operator');
    expect(document.title).toBe('Remote Desktop | Breeze RMM');
    expect(ends()).toBe(1);
  });

  it('a lost connection stays the component\'s to show; closing its card ends the session once', async () => {
    mocks.connectWebRTC.mockRejectedValueOnce(new Error('RAW PROSE'));
    await openReady();
    await click('browser-desktop-connect');
    screen.getByTestId('browser-desktop-connected');
    expect(announced()).toHaveTextContent(text.connected.problem);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await flush();
    expect(screen.getByTestId('browser-desktop-ended')).toHaveAttribute('data-reason', 'lost');
    expect(ends()).toBe(1);
    // The other tab's claim can come after the server ended this session.
    act(() => { otherTab(); });
    expect(screen.getByTestId('browser-desktop-ended')).toHaveAttribute('data-reason', 'replaced');
  });
});

describe('an error while the component renders', () => {
  const SECRETS = `${CODE} ${TOKEN} PC-1`;
  const crash = () => Object.assign(new TypeError(`broke with ${SECRETS}`), { cause: SECRETS });

  const expectEndedOnce = async () => {
    await flush();
    expect(screen.getByTestId('browser-desktop-ended')).toHaveAttribute('data-reason', 'crashed');
    expect(screen.getByTestId('browser-desktop-connect-again')).toHaveFocus();
    expect(announced()).toHaveTextContent(text.ended.crashedTitle);
    expect(document.title).toBe('Remote Desktop | Breeze RMM');
    expect(ends()).toBe(1);
    // Whatever follows does not end it again.
    window.dispatchEvent(new Event('pagehide'));
    cleanup();
    await flush();
    expect(ends()).toBe(1);
  };

  it('at the first render: ends the session once and shows the card', async () => {
    mocks.renderError = crash();
    await openReady();
    await click('browser-desktop-connect');
    await expectEndedOnce();
    expect(mocks.connectWebRTC).not.toHaveBeenCalled();
  });

  it('right after the first render, when the component already holds the session: ends it once', async () => {
    mocks.effectError = crash();
    await openReady();
    await click('browser-desktop-connect');
    await expectEndedOnce();
  });

  it('at a later render: ends the session once and shows the card', async () => {
    await openConnected();
    mocks.renderError = crash();
    act(() => { webrtc.at(-1)!.onDisconnected(); });
    await expectEndedOnce();
  });

  it('Connect again works after it', async () => {
    mocks.renderError = crash();
    await openReady();
    await click('browser-desktop-connect');
    mocks.renderError = null;
    await settle();
    await click('browser-desktop-connect-again');
    screen.getByTestId('browser-desktop-connected');
    expect(created).toBe(2);
    expect(ends()).toBe(1);
  });

  it('is reported with where it happened, without the code, the token or the device name', async () => {
    mocks.captureException.mockClear();
    mocks.clearBreadcrumbs.mockClear();
    mocks.renderError = crash();
    const { stack } = mocks.renderError;
    await openReady();
    await click('browser-desktop-connect');
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
    const [reported, context] = mocks.captureException.mock.calls[0]! as [Error, unknown];
    expect(reported.name).toBe('TypeError');
    const frame = stack!.split('\n').find((line) => line.trim().startsWith('at '))!;
    expect(reported.stack).toContain(frame);
    const sent = [reported.name, reported.message, reported.stack, String(reported.cause), JSON.stringify(context)].join(' ');
    expect(sent).not.toMatch(new RegExp(SECRETS.split(' ').join('|')));
    // React has logged the raw error by now, and the console is a breadcrumb.
    expect(mocks.clearBreadcrumbs.mock.invocationCallOrder[0]).toBeLessThan(mocks.captureException.mock.invocationCallOrder[0]!);
  });
});

describe('an end request that the server refuses', () => {
  const expectQuiet = async () => {
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(ends()).toBe(1);
    expect(screen.getByTestId('browser-desktop-ended')).toHaveAttribute('data-reason', 'signed-out');
    // The toasts keep an empty alert on the page.
    expect(screen.queryAllByRole('alert').filter((alert) => alert.textContent !== '')).toEqual([]);
  };
  beforeEach(() => {
    replies['viewer-end'] = () => json({ error: 'PROSE' }, 401);
    replies.end = () => json({ error: 'PROSE' }, 401);
  });

  it('after a sign-out: no error, no second try, and the connection is closed', async () => {
    render(<ToastContainer />);
    await openConnected();
    const { close } = await mocks.connectWebRTC.mock.results.at(-1)!.value as { close: () => void };
    act(() => { runLogoutHooks(); });
    await flush();
    expect(count('viewer-end')).toBe(1);
    expect(close).toHaveBeenCalled();
    await expectQuiet();
  });

  it('for a session that no component took over: no error, no second try', async () => {
    render(<ToastContainer />);
    // Signed out between the last answer and the component.
    const { json: read } = Response.prototype;
    replies.exchange = () => Object.assign(json({ accessToken: TOKEN }), {
      async json(this: Response) {
        const body: unknown = await read.call(this);
        void (async () => { for (let i = 0; i < gap; i += 1) await Promise.resolve(); runLogoutHooks(); })();
        return body;
      },
    });
    let gap = 0;
    let unused = 0;
    for (gap = 0; gap < 14; gap += 1) {
      calls = [];
      mocks.connectWebRTC.mockClear();
      const { unmount } = await openReady();
      await click('browser-desktop-connect');
      await flush();
      if (count('viewer-end') === 1 && count('end') === 0 && mocks.connectWebRTC.mock.calls.length === 0) {
        unused += 1;
        await expectQuiet();
      }
      unmount();
    }
    expect(unused).toBeGreaterThan(0);
  });
});

describe('the host of a session', () => {
  /** How many hosts listen to the window. */
  const listening = () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const pageshow = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([type]) => type === 'pageshow').length;
    return () => pageshow(add) - pageshow(remove);
  };

  it('lets go of the page when it unmounts', async () => {
    const hosts = listening();
    const { unmount } = await openConnected();
    expect(hosts()).toBe(1);
    unmount();
    expect(hosts()).toBe(0);
  });

  it('lets go before the next session starts', async () => {
    const hosts = listening();
    await openConnected();
    await click('browser-desktop-end');
    await settle();
    await click('browser-desktop-connect-again');
    screen.getByTestId('browser-desktop-connected');
    expect(created).toBe(2);
    expect(hosts()).toBe(1);
  });

  it('leaving within the site is through before the router swaps the page', async () => {
    await openConnected();
    // Outside act, as the router does it: nothing may be left for later.
    document.dispatchEvent(new Event('astro:before-swap'));
    expect(screen.queryByTestId('browser-desktop-connected')).toBeNull();
    screen.getByTestId('browser-desktop-ended');
    await flush();
    expect(ends()).toBe(1);
  });
});

describe('an abandoned launch', () => {
  // The server ends the older session of a device when a new one is created, so
  // an abandoned create that arrives last would end the one in use.
  it('is through before the next one creates its session', async () => {
    const first = held();
    replies.create = first.reply;
    await openReady();
    await click('browser-desktop-connect');
    await settle();
    await click('browser-desktop-cancel');
    replies.create = () => json({ id: 's2' }, 201);
    await settle();
    await click('browser-desktop-connect-again');
    expect(count('create')).toBe(1);
    await first.send(json({ id: 's1' }, 201));
    screen.getByTestId('browser-desktop-connected');
    expect(count('create')).toBe(2);
    expect(calls.filter(({ step }) => step.endsWith('end')).map(({ url }) => url)).toEqual([expect.stringContaining('/s1/end')]);
    expect(mocks.connectWebRTC.mock.calls[0]![0]).toMatchObject({ sessionId: 's2' });
  });
});

describe('a connection that is lost for good', () => {
  it('is announced, and reads as lost when its card is closed', async () => {
    await openConnected();
    mocks.connectWebRTC.mockRejectedValue(new Error('RAW PROSE'));
    act(() => { webrtc.at(-1)!.onDisconnected(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(announced()).toHaveTextContent(text.connected.problem);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await flush();
    const card = screen.getByTestId('browser-desktop-ended');
    expect(card).toHaveAttribute('data-reason', 'lost');
    expect(card).toHaveTextContent('The session has ended or the connection was lost. If you did not expect this, check that the device is online.');
    expect(ends()).toBe(1);
  });

  it('stays the reason when another tab opens the device much later', async () => {
    mocks.connectWebRTC.mockRejectedValueOnce(new Error('RAW PROSE'));
    await openReady();
    await click('browser-desktop-connect');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(LATE_CLAIM_MS + 1_000); });
    act(() => { otherTab(); });
    expect(screen.getByTestId('browser-desktop-ended')).toHaveAttribute('data-reason', 'lost');
  });
});

describe('an error the component recovered from', () => {
  it('is not the reason shown when the operator ends the session later', async () => {
    mocks.connectWebRTC.mockRejectedValueOnce(new Error('RAW PROSE'));
    await openReady();
    await click('browser-desktop-connect');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await act(async () => { webrtc.at(-1)!.onConnected(); });
    await flush();
    expect(announced()).not.toHaveTextContent(text.connected.problem);
    act(() => { webrtc.at(-1)!.onDisconnected(); });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await flush();
    expect(screen.getByTestId('browser-desktop-ended')).toHaveAttribute('data-reason', 'operator');
    expect(ends()).toBe(1);
  });
});

describe('a failed launch', () => {
  const refusals: [string, Step, Reply, string][] = [
    ['offline device', 'create', () => json({ error: 'PROSE', deviceStatus: 'offline' }, 400), "This device can't start a session right now. It may be offline, updating or in maintenance. Check its status on the device page."],
    ['400 when the code is minted', 'mint', () => json({ error: 'PROSE' }, 400), text.failed.general],
    ['no remote access permission', 'create', () => json({ error: 'PROSE', code: 'REMOTE_ACCESS_PERMISSION_REQUIRED' }, 403), text.failed.permission],
    ['no access to the site', 'create', () => json({ error: 'PROSE', code: 'ACCESS_DENIED' }, 403), text.failed.noAccess],
    ['unknown device', 'create', () => json({ error: 'PROSE', code: 'NOT_FOUND' }, 404), text.failed.noAccess],
    ['policy', 'create', () => json({ error: 'PROSE', code: 'REMOTE_ACCESS_POLICY_DENIED' }, 403), 'Remote access to this device is not allowed right now. Try again in a moment. If it stays this way, ask an administrator to check the remote access policy.'],
    ['policy, when the code is minted', 'mint', () => json({ error: 'PROSE', code: 'REMOTE_ACCESS_POLICY_DENIED' }, 403), text.failed.policy],
    ['refused without a code', 'create', () => json({ error: 'TRUST_RESTRICTED' }, 403), text.failed.refused],
    ['parked device', 'create', () => json({ error: 'PROSE', code: 'DEVICE_PENDING_ASSIGNMENT' }, 403), text.failed.unassigned],
    ['MFA', 'create', () => json({ error: 'PROSE', code: 'MFA_REQUIRED' }, 403), text.failed.mfa],
    ['old agent', 'create', () => json({ error: 'PROSE', code: 'agent_upgrade_required' }, 503), text.failed.agentUpdate],
    ['too many sessions or requests', 'create', () => json({ error: 'PROSE' }, 429), 'Too many sessions or requests. Wait a moment, or end a session that is still open.'],
    ['server trouble', 'mint', () => json({ error: 'PROSE' }, 503), text.failed.server],
    ['lease unavailable', 'create', () => json({ error: 'PROSE', code: 'lease_unavailable' }, 503), text.failed.server],
    ['refused exchange', 'exchange', () => json({ error: 'PROSE' }, 401), text.failed.general],
    ['a code nobody knows', 'create', () => json({ error: 'PROSE', code: 'BRAND_NEW_CODE' }, 403), text.failed.general],
    ['no answer', 'mint', () => Promise.reject(new TypeError('PROSE')), text.failed.tooLate],
    ['an answer without an id', 'create', () => json({}), text.failed.general],
  ];

  it.each(refusals)('%s: one text that says what to do, nothing raw', async (_name, step, reply, message) => {
    replies[step] = reply;
    await openReady();
    await click('browser-desktop-connect');
    const card = screen.getByTestId('browser-desktop-ended');
    expect(card).toHaveAttribute('data-reason', 'failed');
    expect(card).toHaveTextContent(message);
    expect(document.body.innerHTML).not.toMatch(/PROSE|BRAND_NEW_CODE|TRUST_RESTRICTED/);
    expect(count('exchange')).toBeLessThanOrEqual(1);
    expect(ends()).toBe(step === 'create' ? 0 : 1);
  });

  it('an address without a real device id asks for nothing and does not blame the device', async () => {
    render(<BrowserDesktopPage deviceId="11111111-2222" />);
    await flush();
    await click('browser-desktop-connect');
    expect(screen.getByTestId('browser-desktop-ended')).toHaveTextContent(text.failed.noAccess);
    expect(count('create')).toBe(0);
  });

  it('an answer that comes too late reads as one', async () => {
    replies.create = held().reply;
    await openReady();
    await click('browser-desktop-connect');
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(screen.getByTestId('browser-desktop-ended')).toHaveTextContent(text.failed.tooLate);
  });

  it('shows no toast beside the card', async () => {
    render(<ToastContainer />);
    replies.create = () => json({ error: 'PROSE' }, 400);
    await openReady();
    await click('browser-desktop-connect');
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    // The toasts keep an empty alert on the page.
    expect(screen.queryAllByRole('alert').filter((alert) => alert.textContent !== '')).toEqual([]);
    expect(screen.queryAllByTestId('toast')).toHaveLength(0);
  });

  it('Connect again starts over after a failure', async () => {
    replies.mint = () => json({}, 503);
    await openReady();
    await click('browser-desktop-connect');
    replies.mint = () => json({ code: CODE });
    await settle();
    await click('browser-desktop-connect-again');
    screen.getByTestId('browser-desktop-connected');
    expect(created).toBe(2);
    expect(ends()).toBe(1);
  });
});

describe('secrets', () => {
  it('the code and the token reach no address, history, storage, cookie, message, log or element', async () => {
    const seen: unknown[] = [];
    for (const method of ['pushState', 'replaceState'] as const) vi.spyOn(window.history, method).mockImplementation((...args) => { seen.push(args); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation((...args) => { seen.push(args); });
    vi.spyOn(window, 'postMessage').mockImplementation(((...args: unknown[]) => { seen.push(args); }) as never);
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args) => { seen.push(args); });
    await openConnected();
    const secret = new RegExp(`${CODE}|${TOKEN}`);
    expect(document.documentElement.outerHTML).not.toMatch(secret);
    act(() => { otherTab(); });
    await flush();
    expect(document.documentElement.outerHTML + document.cookie + window.location.href).not.toMatch(secret);
    expect(JSON.stringify(seen)).not.toMatch(secret);
    expect(calls.map(({ url }) => url).join(' ')).not.toMatch(secret);
    expect(calls.filter(({ init }) => String(init?.body).includes(CODE)).map(({ step }) => step)).toEqual(['exchange']);
  });

  it('writes nothing to sessionStorage', async () => {
    const { length } = sessionStorage;
    await openConnected();
    cleanup();
    expect(sessionStorage.length).toBe(length);
  });
});

describe('telemetry', () => {
  it('stops the session replay when it opens, and blocks the picture from any other', async () => {
    await openConnected();
    expect(mocks.stopReplay).toHaveBeenCalled();
    expect(screen.getByTestId('browser-desktop-connected').querySelector('video')!.closest('.sentry-block')).not.toBeNull();
  });
});

describe('keyboard and screen reader', () => {
  const heading = () => screen.getByRole('heading', { level: 1 });

  it('each state has one heading, is announced, and focuses its main action', async () => {
    const mint = held();
    replies.mint = mint.reply;
    await openReady();
    expect(heading()).toHaveTextContent(text.ready.title);
    expect(screen.getByTestId('browser-desktop-connect')).toHaveFocus();

    await click('browser-desktop-connect');
    expect(heading()).toHaveTextContent(text.connecting.title);
    expect(announced()).toHaveTextContent(text.connecting.title);
    expect(screen.getByTestId('browser-desktop-cancel')).toHaveFocus();

    await mint.send(json({ code: CODE }));
    expect(heading()).toHaveTextContent('PC-1');
    expect(announced()).toHaveTextContent('PC-1');
    expect(heading()).toHaveFocus();

    act(() => { otherTab(); });
    await flush();
    expect(heading()).toHaveTextContent(text.ended.replacedTitle);
    expect(announced()).toHaveTextContent(text.ended.replacedTitle);
    expect(screen.getByTestId('browser-desktop-connect-again')).toHaveFocus();
  });

  it('focuses the main action of the states without a session', async () => {
    flag(false);
    const { unmount } = await open();
    expect(heading()).toHaveTextContent(text.disabled.title);
    expect(screen.getByTestId('browser-desktop-back')).toHaveFocus();
    unmount();
    useFeaturesStore.setState({ loaded: false });
    flag(true);
    mocks.runMediaPreflight.mockResolvedValue({ ok: false, reason: 'no-h264' });
    await open();
    expect(document.activeElement?.closest('[data-testid="browser-desktop-unsupported"]')).not.toBeNull();
  });

  it('typing meant for the remote does not start a session on the card that replaced it', async () => {
    await openConnected();
    act(() => { otherTab(); });
    await flush();
    await click('browser-desktop-connect-again');
    expect(count('create')).toBe(1);
    await settle();
    await click('browser-desktop-connect-again');
    expect(count('create')).toBe(2);
  });

  it('after a sign-out the way on is to sign in, back to this page', async () => {
    await openConnected();
    act(() => { signOutElsewhere(); });
    await flush();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('You were signed out');
    // Another tab or the inactivity limit can have done it.
    expect(screen.getByTestId('browser-desktop-ended')).not.toHaveTextContent(/you signed out/i);
    expect(screen.queryByTestId('browser-desktop-connect-again')).toBeNull();
    expect(screen.getByTestId('browser-desktop-sign-in')).toHaveAttribute('href', `/login?next=${encodeURIComponent(`/remote/desktop/${DEVICE}`)}`);
  });
});

describe('idle sign-out', () => {
  const recorded = () => localStorage.getItem(SHARED_ACTIVITY_KEY);

  it('a key the person presses on this page is recorded for every tab, until the page goes', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const { unmount } = await openConnected();
    // A test cannot make a trusted event, so it calls the page's listener with one.
    const listeners = add.mock.calls.filter(([type, , options]) => type === 'keydown' && (options as { passive?: boolean })?.passive);
    localStorage.removeItem(SHARED_ACTIVITY_KEY);
    for (const [, listener] of listeners) (listener as (event: unknown) => void)({ type: 'keydown', isTrusted: true });
    expect(recorded()).toBe(String(Date.now()));
    unmount();
    expect(remove.mock.calls.filter(([type, listener]) => type === 'keydown' && listener === listeners[0]![1])).toHaveLength(1);
  });

  it('input of the person counts for every tab; what a script or the session does never counts', async () => {
    await openConnected();
    const connected = screen.getByTestId('browser-desktop-connected');
    localStorage.removeItem(SHARED_ACTIVITY_KEY);

    fireEvent.keyDown(connected, { key: 'a' });
    fireEvent.mouseDown(connected);
    act(() => { videoTrack(Object.assign(new EventTarget(), { getStats: async () => new Map() }) as unknown as RTCPeerConnection); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(recorded()).toBeNull();
  });
});
