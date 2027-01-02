import { act, cleanup, fireEvent, render as renderPlain, screen } from '@testing-library/react';
import type { ComponentProps, ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_URL, FakeChannel, authorized, connected, deepLink, fakeHost as harnessHost, fakeLifecycle, renderViewer, stubWebRTC, type FakePeer,
} from '../__tests__/viewerHarness';
import { renderedTexts } from '../__tests__/renderedTexts';

// #12357: every text the remote session shows, word for word. The snapshot was
// recorded before the texts moved into the catalog. A change of a text shows
// here; so does one that was lost on the way.

const mocks = vi.hoisted(() => ({
  exchangeDesktop: vi.fn(),
  exchangeVnc: vi.fn(),
  endDesktopSession: vi.fn(),
  connectWebRTC: vi.fn(),
  connectWebSocket: vi.fn(),
  connectVnc: vi.fn(),
  captureFramePng: vi.fn(),
  rfbs: [] as Array<EventTarget & { sendCredentials(creds: unknown): void }>,
}));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
  exchangeVncConnectCode: mocks.exchangeVnc,
  endDesktopSession: mocks.endDesktopSession,
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
vi.mock('../transports/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/websocket')>()),
  connectWebSocket: mocks.connectWebSocket,
}));
vi.mock('../transports/vnc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/vnc')>()),
  connectVnc: mocks.connectVnc,
}));
vi.mock('../screenshot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../screenshot')>()),
  captureFramePng: mocks.captureFramePng,
}));
/** noVNC itself: the wrapper around it is the real one. */
vi.mock('../novnc', () => ({
  RFB: class extends EventTarget {
    sendCredentials = vi.fn();
    disconnect() {}
    constructor() { super(); mocks.rfbs.push(this); }
  },
}));

import { FakeSocket } from '../__tests__/fakeSocket';
import {
  DEFAULT_ROUTES, DOWNGRADE_POLICY, GRANT_VNC, GRANT_WEBRTC, SESSION_ENDED, VNC_EXCHANGE, desktopAccess, sessionRow, type Reply,
} from '../__tests__/viewerApi';
import { ClipboardReadRefusedError } from '../clipboardSync';
import { keyboardModeSupport } from '../keyboardMode';
import { createFullscreen } from '../fullscreen';
import { en } from '../strings/en';
import { ViewerStringsProvider } from '../strings/StringsContext';
import type { ViewerStringKey } from '../strings/types';
import { capabilitiesFor } from '../transports/types';
import { ClipboardChip } from './ClipboardChip';
import CredentialsPromptModal from './CredentialsPromptModal';
import { AgentSessionError } from '../webrtc';
import DesktopViewer from './DesktopViewer';
import ViewerToolbar from './ViewerToolbar';

const NOW = new Date('2026-12-01T12:00:00Z');

beforeEach(() => {
  for (const m of Object.values(mocks)) if ('mockReset' in m) m.mockReset();
  mocks.rfbs.length = 0;
  mocks.endDesktopSession.mockResolvedValue('ended');
  mocks.connectWebSocket.mockResolvedValue(null);
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'desktop-token', hostname: 'PC-1', osType: 'windows' });
  mocks.exchangeVnc.mockResolvedValue(VNC_EXCHANGE);
  for (const level of ['debug', 'log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('RTCPeerConnection', class {});
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', Object.assign(FakeSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }));
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Driving the component ────────────────────────────────────────────

const NATIVE = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;
type HostOverrides = Parameters<typeof harnessHost>[0];

/** What the host passes as `strings`: nothing, or a key in place of every text. */
let strings: Record<ViewerStringKey, string> | undefined;
/** The texts on the screen, to find a control by. */
let catalog: Record<ViewerStringKey, string> = en;
const fakeHost = (over: HostOverrides = {}) => harnessHost(strings ? { strings, ...over } : over);
/** A component without the viewer around it, which passes the host's texts on. */
const render = (ui: ReactElement) => renderPlain(<ViewerStringsProvider host={{ strings }}>{ui}</ViewerStringsProvider>);

const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const realSetTimeout = globalThis.setTimeout;
/** Waits in real time, for work no fake timer drives: a hash, a module that loads. */
async function until(done: () => boolean) {
  for (let i = 0; i < 400 && !done(); i++) await act(async () => { await new Promise((r) => { realSetTimeout(r, 5); }); });
  if (!done()) throw new Error('This state was never reached');
}
const click = (el: Element) => act(async () => { fireEvent.click(el); });
const texts = () => renderedTexts(document.body);
/** The lines that are not there without the state a scenario is about. */
const added = (before: string[]) => {
  const left = [...before];
  return texts().filter((line) => {
    const at = left.indexOf(line);
    if (at !== -1) left.splice(at, 1);
    return at === -1;
  });
};

type Route = Reply | (() => Reply | Promise<Reply>);
function serve(routes: Record<string, Route>) {
  vi.mocked(fetch).mockImplementation(async (url) => {
    const all: Record<string, Route> = { ...routes, ...DEFAULT_ROUTES, ...routes };
    const key = Object.keys(all).find((k) => String(url).includes(k));
    if (key === undefined) throw new Error(`No answer for ${String(url)}`);
    const route = all[key];
    const { status = 200, body = {} } = await (typeof route === 'function' ? route() : route);
    return new Response(JSON.stringify(body), { status });
  });
}
const never = () => new Promise<Reply>(() => {});

async function desktop(osType: 'macos' | 'windows' = 'windows', over: HostOverrides = {}) {
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'desktop-token', hostname: 'PC-1', osType });
  const peers = stubWebRTC(mocks.connectWebRTC);
  const fake = fakeHost({ ...NATIVE, ...over });
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fake.host });
  await connected(peers[0]);
  return { ...view, ...fake, peers, before: texts() };
}
const receive = (peer: FakePeer, message: unknown) => act(async () => { peer.control.receive(message); });
const typesText = (peer: FakePeer) => receive(peer, { type: 'input_capabilities', typeText: true });

const VNC_LINK = {
  kind: 'deepLink', params: { mode: 'vnc', tunnelId: 'tun-1', deviceId: 'd1', apiUrl: API_URL, code: 'c' },
} as const;

/** A Mac opened over VNC, with the real wrapper around noVNC. */
async function vnc(tunnel: Record<string, unknown> = {}, over: HostOverrides = {}) {
  const { connectVnc } = await vi.importActual<typeof import('../transports/vnc')>('../transports/vnc');
  mocks.connectVnc.mockImplementation(connectVnc);
  mocks.exchangeVnc.mockResolvedValue({ ...VNC_EXCHANGE, ...tunnel });
  const view = await renderViewer(DesktopViewer, { connection: VNC_LINK, host: fakeHost({ ...NATIVE, ...over }).host });
  await until(() => mocks.connectVnc.mock.calls.length > 0);
  const rfb = () => mocks.rfbs[mocks.rfbs.length - 1];
  const fire = (type: string, detail: unknown = {}) => act(async () => { rfb().dispatchEvent(new CustomEvent(type, { detail })); });
  return { ...view, fire };
}

/** The WebSocket fallback, with the real transport over a fake socket. */
async function webSocket(over: Parameters<typeof fakeHost>[0] = {}) {
  const { connectWebSocket } = await vi.importActual<typeof import('../transports/websocket')>('../transports/websocket');
  mocks.connectWebSocket.mockImplementation(connectWebSocket);
  mocks.connectWebRTC.mockResolvedValue(null);
  serve({ 'viewer/ws-ticket': { body: { ticket: 't' } } });
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost({ ...NATIVE, ...over }).host });
  await wait();
  const socket = FakeSocket.all[0] as unknown as Record<'onopen' | 'onerror', () => void> & { onmessage(e: { data: string }): void };
  const message = (body: unknown) => act(async () => { socket.onmessage({ data: JSON.stringify(body) }); });
  return { ...view, socket, message, open: () => act(async () => { socket.onopen(); }) };
}

/** Enough of a peer connection for the real signalling to run up to the answer. */
class SignallingPeer extends EventTarget {
  iceGatheringState = 'complete';
  localDescription = { sdp: 'v=0' };
  addTransceiver() {}
  createDataChannel() { return new FakeChannel('any', []); }
  async createOffer() { return {}; }
  async setLocalDescription() {}
  close() {}
}

/** Connects with the real WebRTC signalling against the given answers of the API. */
async function signalling(routes: Record<string, Route>, Peer: unknown = SignallingPeer) {
  const { connectWebRTC } = await vi.importActual<typeof import('../transports/webrtc')>('../transports/webrtc');
  mocks.connectWebRTC.mockImplementation(connectWebRTC);
  vi.stubGlobal('RTCPeerConnection', Peer);
  serve({ 'viewer/offer': {}, ...routes });
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
  await wait(5_000);
  return view;
}

const errorsOf = (view: { onError: { mock: { calls: unknown[][] } } }) =>
  view.onError.mock.calls.map(([message]) => `onError: ${String(message)}`);

// ── The toolbar by itself ────────────────────────────────────────────

type ToolbarProps = ComponentProps<typeof ViewerToolbar>;
const noop = () => {};
const MONITORS = [
  { index: 0, name: 'Left', width: 1920, height: 1080, isPrimary: true },
  { index: 1, name: '', width: 2560, height: 1440, isPrimary: false },
  { index: 2, name: '', width: 800, height: 600, isPrimary: true },
];
const SESSIONS = [
  { sessionId: 1, username: 'olive', state: 'active', type: 'console', helperConnected: true },
  { sessionId: 2, username: 'max', state: 'disconnected', type: 'console', helperConnected: true },
  { sessionId: 3, username: '', state: 'active', type: 'rdp', helperConnected: true },
  { sessionId: 4, username: '', state: 'disconnected', type: 'rdp', helperConnected: true },
];
const WEBRTC_MODES = { applies: true, physical: true, physicalUnavailableReason: null, composition: true };

function toolbarProps(over: Partial<ToolbarProps> = {}): ToolbarProps {
  const transport = over.transport === undefined ? 'webrtc' : over.transport;
  return {
    fullscreen: createFullscreen(undefined),
    status: 'connected', hostname: 'PC-1', connectedAt: null, fps: 30, transport, quality: 60, scale: 1, maxFps: 30, bitrate: 2500,
    pasteProgress: null, pasteNotice: null, remapCmdCtrl: false, monitors: [], activeMonitor: 0, sessions: [], activeSessionId: null,
    audioEnabled: false, hasAudioTrack: true, showRemoteCursor: false, remoteOs: 'windows',
    capabilities: transport ? capabilitiesFor(transport) : null,
    keyboardModeSupport: WEBRTC_MODES,
    clipboardChip: { input: { kind: 'hidden' }, onCopyRemote: noop, onSendToRemote: noop },
    onSwitchSession: noop, onRemapCmdCtrlChange: noop, onReleaseAllKeys: noop, onShowRemoteCursorChange: noop, onConfigChange: noop,
    onBitrateChange: noop, onSwitchMonitor: noop, onToggleAudio: noop, onSendKeys: noop, onSendSAS: noop, onLockWorkstation: noop,
    onPasteAsKeystrokes: noop, onCancelPaste: noop, onSwitchTransport: noop, onViewOnlyChange: noop, onViewScalingChange: noop,
    onToggleBlockLocalInput: noop, onStatsOverlayChange: noop, onKeyboardModeChange: noop, onCopyScreenshot: noop, onSaveScreenshot: noop,
    ...over,
  };
}

/** The toolbar with every menu open that these props offer. */
async function toolbar(over: Partial<ToolbarProps> = {}, Toolbar: typeof ViewerToolbar = ViewerToolbar) {
  render(<Toolbar {...toolbarProps(over)} />);
  for (const button of document.querySelectorAll('button[aria-expanded="false"]:not([disabled])')) await click(button);
  return texts();
}

const POLICY = (hostToViewer: boolean, viewerToHost: boolean) => ({ hostToViewer, viewerToHost });
const STATUS = {
  chunked: true, suppressesBaseline: true, changeNotices: true, maxTextBytes: 1 << 20, maxImageBytes: 8 << 20,
};
async function chips(inputs: Array<ComponentProps<typeof ClipboardChip>['input']>) {
  render(<>{inputs.map((input, i) => <ClipboardChip key={i} input={input} onCopyRemote={noop} onSendToRemote={noop} />)}</>);
  for (const button of document.querySelectorAll('button[aria-expanded="false"]')) await click(button);
  return texts();
}
const TRANSFER = { direction: 'from-remote', type: 'text', bytes: 2150, at: NOW.getTime() } as const;
const OPEN = { open: true, status: null, lastTransfer: null, remoteItemAvailable: true, remoteHeld: null } as const;

// ── Every state with a text of its own ───────────────────────────────

type Scenario = () => Promise<string[]>;

const toolbarScenarios: Record<string, Scenario> = {
  'WebRTC to Windows, every menu open': () => toolbar({ monitors: MONITORS, sessions: SESSIONS }),
  'WebRTC to a Mac, every menu open': () => toolbar({ remoteOs: 'macos', bitrate: 750, audioEnabled: true, viewOnly: false }),
  'WebRTC to Linux, every menu open': () => toolbar({ remoteOs: 'linux', activeSessionId: 1, sessions: SESSIONS }),
  'WebSocket, every menu open': () => toolbar({ transport: 'websocket' }),
  'a Mac at the login window': () => toolbar({ transport: 'vnc', remoteOs: 'macos', desktopState: { state: 'loginwindow', username: null } }),
  'a viewer without WebRTC': () => toolbar({ transport: 'vnc', remoteOs: 'macos', webrtcSupported: false }),
  'a user logged in on the Mac': () => toolbar({ transport: 'vnc', remoteOs: 'macos', webRTCAvailable: true, remoteUserName: 'olive' }),
  'an unknown user logged in on the Mac': () => toolbar({ transport: 'vnc', remoteOs: 'macos', webRTCAvailable: true }),
  'before anything is connected': () => toolbar({ status: 'connecting', hostname: '', transport: null }),
  'reconnecting': () => toolbar({ status: 'reconnecting', reconnectSecondsLeft: 12 }),
  'pasting': () => toolbar({ pasteProgress: { current: 3, total: 40 } }),
  'view only': () => toolbar({ viewOnly: true }),
  'physical keys': () => toolbar({ keyboardMode: 'physical' }),
  'physical keys, an agent without them':
    () => toolbar({ keyboardModeSupport: keyboardModeSupport({ transport: 'webrtc', keyCodes: false, typeText: true }) }),
  'physical keys, not over WebSocket':
    () => toolbar({ keyboardModeSupport: keyboardModeSupport({ transport: 'websocket', keyCodes: false, typeText: false }) }),
  'block remote input under way': () => toolbar({ blockLocalInput: { supported: true, blocked: false, pending: true, error: null } }),
  'block remote input not supported': () => toolbar({ blockLocalInput: { supported: false, blocked: false, pending: false, error: null } }),
  'connected for 65 seconds': async () => {
    render(<ViewerToolbar {...toolbarProps({ connectedAt: NOW })} />);
    await wait(65_000);
    return texts();
  },
  'no limit chosen yet': async () => {
    const before = await toolbar();
    cleanup();
    await toolbar({ maxFps: null, bitrate: null });
    return added(before);
  },
  'End session': async () => {
    const before = await toolbar();
    cleanup();
    await toolbar({ onEndSession: noop });
    return added(before);
  },
  'Ctrl+Alt+Del was sent': async () => {
    const before = await toolbar();
    cleanup();
    await toolbar({ sasSent: true });
    return added(before);
  },
  'fullscreen': async () => {
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => document.body });
    try {
      return await toolbar();
    } finally {
      Reflect.deleteProperty(document, 'fullscreenElement');
    }
  },
};

const chipScenarios: Record<string, Scenario> = {
  'policy, one direction each': () => chips([
    { kind: 'webrtc', state: { ...OPEN, status: { ...STATUS, ...POLICY(true, true) } } },
    { kind: 'webrtc', state: { ...OPEN, status: { ...STATUS, ...POLICY(true, false) } } },
    { kind: 'webrtc', state: { ...OPEN, status: { ...STATUS, ...POLICY(false, true) } } },
    { kind: 'webrtc', state: { ...OPEN, status: { ...STATUS, ...POLICY(false, false) } } },
  ]),
  'an older agent, a closed channel, and VNC with and without a policy': () => chips([
    { kind: 'webrtc', state: OPEN },
    { kind: 'webrtc', state: { ...OPEN, open: false } },
    { kind: 'vnc', policy: null, lastTransfer: null, remoteItemAvailable: false },
    { kind: 'vnc', policy: POLICY(true, true), lastTransfer: null, remoteItemAvailable: true, remoteHeld: true },
  ]),
  'transfers in B, KB and MB, recent and old': () => chips([
    { kind: 'webrtc', state: { ...OPEN, lastTransfer: TRANSFER } },
    { kind: 'webrtc', state: { ...OPEN, lastTransfer: { ...TRANSFER, direction: 'to-remote', type: 'image', bytes: 3 << 20 } } },
    { kind: 'webrtc', state: { ...OPEN, lastTransfer: { ...TRANSFER, bytes: 12, at: 0 } } },
    { kind: 'webrtc', state: { ...OPEN, lastTransfer: { ...TRANSFER, direction: 'to-remote', at: 0 } } },
    { kind: 'webrtc', state: { ...OPEN, lastTransfer: { ...TRANSFER, type: 'image', at: 0 } } },
  ]),
  'a held remote change': () => chips([
    { kind: 'webrtc', state: { ...OPEN, remoteHeld: 'item' } },
    { kind: 'webrtc', state: { ...OPEN, remoteHeld: 'unsupported' } },
  ]),
};

const dialogScenarios: Record<string, Scenario> = Object.fromEntries(
  [[true, false], [true, true], [false, false], [false, true]].map(([requiresUsername, rejected]): [string, Scenario] => [
    `${requiresUsername ? 'macOS account' : 'VNC password'}${rejected ? ', refused before' : ''}`,
    async () => {
      render(<CredentialsPromptModal requiresUsername={requiresUsername} rejected={rejected} onSubmit={noop} onCancel={noop} />);
      return texts();
    },
  ]),
);

/** A notice in the toolbar of a connected session: `act` causes it. */
const notice = (cause: (s: Awaited<ReturnType<typeof desktop>>) => Promise<unknown>, over: HostOverrides = {}): Scenario => async () => {
  const s = await desktop('windows', over);
  await cause(s);
  return added(s.before);
};
const openMore = async (testId: string) => {
  if (!screen.queryByTestId(testId)) await click(screen.getByTitle(catalog.moreOptions));
  await click(screen.getByTestId(testId));
};
const hasNotice = () => !!screen.queryByTestId('viewer-warning')
  || [...document.querySelectorAll('span[role="status"]')].some((line) => line.textContent);
const sendClipboard = async () => {
  await click(screen.getByTestId('clipboard-chip'));
  await click(screen.getByTestId('clipboard-send-remote'));
  await until(hasNotice);
};
const paste = async () => { await click(screen.getByText(catalog.pasteText)); await wait(600); };
const releaseStuckKeys = async () => {
  await click(screen.getByTitle(catalog.moreOptions));
  await click(screen.getByText(catalog.releaseStuckKeys));
};
const pressKey = (s: { video(): HTMLElement }) => act(async () => { fireEvent.keyDown(s.video(), { key: 'a', code: 'KeyA' }); });
const CLIPBOARD_STATUS = { type: 'status', hostToViewer: true, viewerToHost: true, chunked: true, maxTextBytes: 10, maxImageBytes: 10 };
const clipboardReads = (text: string | null) => {
  const { clipboard } = fakeHost().host;
  return { clipboard: { ...clipboard, readText: async () => text } };
};
const pasteChord = (s: { video(): HTMLElement }) =>
  act(async () => { fireEvent.keyDown(s.video(), { key: 'v', code: 'KeyV', ctrlKey: true }); });
/** Ctrl+V on a session whose agent acknowledges, up to the notice that nothing was pasted. */
const pasteFails = (text: string | null, prepare: (peer: FakePeer) => void = noop) => notice(async (s) => {
  await act(async () => { s.peers[0].clipboard.receive({ ...CLIPBOARD_STATUS, maxTextBytes: 1000 }); });
  prepare(s.peers[0]);
  await pasteChord(s);
  await until(hasNotice);
}, clipboardReads(text));
/** A window that starts out of full screen, and goes there when asked. */
const fakeWindow = () => {
  let on = false;
  let changed = noop as () => void;
  return {
    isFullscreen: async () => on,
    setFullscreen: async (next: boolean) => { on = next; changed(); },
    onChange: (handler: () => void) => { changed = handler; return noop; },
  };
};
const PNG = { arrayBuffer: async () => new Uint8Array([1]).buffer };

const noticeScenarios: Record<string, Scenario> = {
  'paste: the remote takes no input': notice((s) => receive(s.peers[0], { type: 'type_text_result', ok: false, reason: 'input_unavailable' })),
  'paste: part of it rejected': notice((s) => receive(s.peers[0], { type: 'type_text_result', ok: false, reason: 'injection_failed' })),
  'paste: part of it rejected, with the reason of the agent':
    notice((s) => receive(s.peers[0], { type: 'type_text_result', ok: false, reason: 'injection_failed', error: 'E_AGENT 5' })),
  'paste: not accepted': notice((s) => receive(s.peers[0], { type: 'type_text_result', ok: false })),
  'paste: could not be sent': notice(async (s) => {
    await typesText(s.peers[0]);
    s.peers[0].control.send = () => { throw new Error('closed'); };
    await paste();
  }, { readPasteText: async () => 'hello' }),
  'paste under way': notice(async (s) => {
    await typesText(s.peers[0]);
    await click(screen.getByText(catalog.pasteText));
  }, { readPasteText: async () => 'x'.repeat(5000) }),
  'clipboard: empty': notice(sendClipboard),
  'clipboard: remote copy failed': notice(async (s) => {
    await act(async () => { s.peers[0].clipboard.receive({ type: 'text', text: 'hi' }); });
    await click(screen.getByTestId('clipboard-chip'));
    await until(() => !screen.getByTestId<HTMLButtonElement>('clipboard-copy-remote').disabled);
    await click(screen.getByTestId('clipboard-copy-remote'));
    await until(hasNotice);
  }, { clipboard: { ...fakeHost().host.clipboard, writeText: async () => { throw new Error('denied'); } } }),
  'clipboard: view only': notice(async () => {
    await openMore('toggle-view-only');
    await sendClipboard();
  }),
  'clipboard: too large': notice(async (s) => {
    await act(async () => { s.peers[0].clipboard.receive(CLIPBOARD_STATUS); });
    await sendClipboard();
  }, clipboardReads('more than ten bytes')),
  'clipboard: could not be sent': notice(async (s) => {
    s.peers[0].clipboard.send = () => { throw new Error('closed'); };
    await sendClipboard();
  }, clipboardReads('hello')),
  'clipboard: sending was disabled meanwhile': async () => {
    let read!: (text: null) => void;
    const { clipboard } = fakeHost().host;
    const s = await desktop('windows', { clipboard: { ...clipboard, readText: () => new Promise((r) => { read = r; }) } });
    for (let i = 0; i < 2; i++) {
      await click(screen.getByTestId('clipboard-chip'));
      await click(screen.getByTestId('clipboard-send-remote'));
    }
    await act(async () => { s.peers[0].clipboard.receive({ ...CLIPBOARD_STATUS, viewerToHost: false }); });
    await act(async () => { read(null); });
    await until(() => screen.queryAllByText(new RegExp(catalog.clipboardFailureDisabled)).length > 0);
    return added(s.before);
  },
  'Ctrl+V: the clipboard cannot be read': pasteFails(null),
  'paste: the browser does not allow a look at the clipboard': notice(async () => {
    await click(screen.getByText(catalog.pasteText));
  }, { readPasteText: async () => { throw new ClipboardReadRefusedError(); } }),
  'Ctrl+V: the clipboard is too large': pasteFails('x'.repeat(2000)),
  'Ctrl+V: the clipboard could not be sent': pasteFails('hello', (peer) => {
    peer.clipboard.send = () => { throw new Error('closed'); };
  }),
  'Ctrl+V: the clipboard connection is closed': pasteFails('hello', (peer) => { peer.clipboard.readyState = 'closed'; }),
  'Ctrl+V: the remote does not confirm': notice(async (s) => {
    await act(async () => { s.peers[0].clipboard.receive({ ...CLIPBOARD_STATUS, maxTextBytes: 1000 }); });
    await pasteChord(s);
    await until(() => s.peers[0].clipboard.sent.some((m) => m.type === 'text'));
    await wait(30_000);
    await until(hasNotice);
  }, { ...clipboardReads('hello') }),
  'keys released': notice(releaseStuckKeys),
  'keys released on request': notice(async (s) => {
    await receive(s.peers[0], { type: 'input_capabilities', releaseHeldOnRequest: true });
    await releaseStuckKeys();
  }),
  'keys released, the remote could not be asked': notice(async (s) => {
    await receive(s.peers[0], { type: 'input_capabilities', releaseHeldOnRequest: true });
    s.peers[0].control.send = () => { throw new Error('closed'); };
    await releaseStuckKeys();
  }),
  'keys released later': notice(async (s) => {
    s.peers[0].input.readyState = 'closed';
    await releaseStuckKeys();
  }),
  'input not delivered': notice(async (s) => {
    s.peers[0].input.readyState = 'closed';
    await pressKey(s);
  }),
  'typed text not delivered': notice(async (s) => {
    await typesText(s.peers[0]);
    s.peers[0].control.readyState = 'closed';
    const input = screen.getByTestId('ime-capture');
    await act(async () => {
      fireEvent.compositionStart(input);
      fireEvent.compositionEnd(input, { data: 'é' });
    });
  }),
  'typed text dropped by a change of the mode': notice(async (s) => {
    await typesText(s.peers[0]);
    await act(async () => { fireEvent.compositionStart(screen.getByTestId('ime-capture')); });
    await receive(s.peers[0], { type: 'input_capabilities', typeText: false });
  }),
  'block remote input: failed': notice((s) =>
    receive(s.peers[0], { type: 'block_local_input_result', supported: true, blocked: false, ok: false })),
  'block remote input: failed, with the reason of the agent': notice((s) =>
    receive(s.peers[0], { type: 'block_local_input_result', supported: true, blocked: false, ok: false, error: 'E_AGENT 7' })),
  'block remote input: no answer': notice(async () => {
    await openMore('toggle-block-local-input');
    await wait(5_000);
  }),
  'block remote input: not connected': notice(async (s) => {
    s.peers[0].control.readyState = 'closed';
    await openMore('toggle-block-local-input');
  }),
  'block remote input: could not be sent': notice(async (s) => {
    s.peers[0].control.send = () => { throw new Error('closed'); };
    await openMore('toggle-block-local-input');
  }),
  'fullscreen of the window': () => notice(async () => {
    await click(screen.getByTestId('toggle-fullscreen'));
  }, { windowFullscreen: fakeWindow() })(),
  'fullscreen of the window, over VNC': async () => {
    await vnc({}, { windowFullscreen: fakeWindow() });
    const before = texts();
    await click(screen.getByTestId('toggle-fullscreen'));
    return added(before);
  },
  'screenshot: copied': notice(async () => {
    mocks.captureFramePng.mockResolvedValue(PNG);
    await openMore('copy-screenshot');
  }),
  'screenshot: saved': notice(async () => {
    mocks.captureFramePng.mockResolvedValue(PNG);
    await openMore('save-screenshot');
  }, { saveScreenshot: async () => '/pictures/shot.png' }),
  'screenshot: no picture yet': notice(async () => {
    mocks.captureFramePng.mockResolvedValue(null);
    await openMore('copy-screenshot');
  }),
  ...Object.fromEntries((['copy', 'save'] as const).flatMap((what) => ['', 'disk full'].map((reason): [string, Scenario] => [
    `screenshot: ${what} failed${reason && ', with a reason'}`,
    notice(async () => {
      mocks.captureFramePng.mockResolvedValue(PNG);
      await openMore(`${what}-screenshot`);
    }, {
      saveScreenshot: async () => { throw new Error(reason); },
      clipboard: { ...fakeHost().host.clipboard, writeImage: async () => { throw new Error(reason); } },
    }),
  ]))),
  'nothing is sent before the picture': async () => {
    const peers = stubWebRTC(mocks.connectWebRTC);
    await renderViewer(DesktopViewer, { connection: { ...authorized(), osType: 'windows' }, host: fakeHost({ media: { attach: () => noop } }).host });
    await connected(peers[0]);
    const before = texts();
    await click(screen.getByText(catalog.pasteText));
    return added(before);
  },
};

/** A host that shows the picture itself; `picture()` is its first frame. */
async function beforeThePicture(over: HostOverrides = {}) {
  let picture = noop;
  const s = await desktop('windows', { media: { attach: (ctx) => { picture = ctx.markFirstFrame; return noop; } }, ...over });
  const track = () => act(async () => { s.peers[0].videoTrack(); });
  await track();
  return { ...s, track, picture: () => act(async () => { picture(); }) };
}
Object.assign(noticeScenarios, {
  'a click while the picture changes': notice(async (s) => {
    await receive(s.peers[0], { type: 'monitor_switched', index: 0, reason: 'resolution_change', width: 800, height: 600 });
    await act(async () => { fireEvent.mouseDown(s.video(), { button: 0 }); });
  }),
  'a monitor switch that shows no new picture': async () => {
    const s = await beforeThePicture();
    await s.picture();
    await receive(s.peers[0], { type: 'monitor_switched', index: 1, width: 800, height: 600 });
    await wait(5_000);
    return added(s.before);
  },
  'a mouse button the device does not take': notice((s) => act(async () => { fireEvent.mouseDown(s.video(), { button: 3 }); })),
  'a key the device does not take': notice((s) => act(async () => { fireEvent.keyDown(s.video(), { key: 'F13', code: 'F13' }); })),
  'a key held since before the picture': async () => {
    const s = await beforeThePicture();
    await act(async () => { fireEvent.keyDown(s.video(), { key: 'Alt', code: 'AltLeft', altKey: true }); });
    await s.picture();
    await act(async () => { fireEvent.keyDown(s.video(), { key: 'F4', code: 'F4', altKey: true }); });
    return added(s.before);
  },
  'text begun before the picture': async () => {
    const s = await beforeThePicture();
    await typesText(s.peers[0]);
    const input = screen.getByTestId('ime-capture');
    await act(async () => { fireEvent.compositionStart(input); });
    await s.picture();
    await act(async () => { fireEvent.compositionEnd(input, { data: 'é' }); });
    return added(s.before);
  },
  'paste: stopped by a new picture': async () => {
    let answer!: (text: string) => void;
    const s = await beforeThePicture({ readPasteText: () => new Promise((r) => { answer = r; }) });
    await s.picture();
    await click(screen.getByText(catalog.pasteText));
    await s.track();
    await act(async () => { answer('hello'); });
    await wait(600);
    return added(s.before);
  },
  'some input was refused by the server': async () => {
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'connected', device: { hostname: 'PC-1', osType: 'windows' } });
    const before = texts();
    await s.message({ type: 'notice', code: 'INPUT_OVERFLOW', message: 'too fast' });
    return added(before);
  },
  'the server skipped a late click': async () => {
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'connected', device: { hostname: 'PC-1', osType: 'windows' } });
    const before = texts();
    await s.message({ type: 'notice', code: 'INPUT_CLICK_LATE', message: 'late' });
    return added(before);
  },
  'a paste over the WebSocket was cut short': async () => {
    const s = await webSocket({ readPasteText: async () => 'x'.repeat(100) });
    await act(async () => { FakeSocket.all[0]!.open(); });
    await s.message({ type: 'connected', device: { hostname: 'PC-1', osType: 'windows' } });
    const before = texts();
    await click(screen.getByText(catalog.pasteText));
    await wait(100);
    await act(async () => { FakeSocket.all[0]!.drop(); });
    const shown = added(before);
    await wait(100); // the paste ends, or the next one waits for it
    return shown;
  },
  'Ctrl+Alt+Del did not happen': notice((s) => receive(s.peers[0], { type: 'sas_result', ok: false, error: 'E_AGENT 8' })),
  'Lock did not happen': notice((s) => receive(s.peers[0], { type: 'lock_result', ok: false, error: 'E_AGENT 8' })),
} satisfies Record<string, Scenario>);

const RELIABLE = { type: 'input_capabilities', reliableInput: true, releasesHeldInput: true, inputEpoch: 1, geoEpoch: 1 };
/** A session whose agent takes the reliable input channel. */
async function reliable() {
  const peers = stubWebRTC(mocks.connectWebRTC);
  const channel = new FakeChannel('input-r', []);
  const stubbed = mocks.connectWebRTC.getMockImplementation()!;
  mocks.connectWebRTC.mockImplementation(async (...args) => ({ ...(await stubbed(...args)), openReliableInput: () => channel }));
  const view = await renderViewer(DesktopViewer, { connection: { ...authorized(), osType: 'windows' }, host: fakeHost(NATIVE).host });
  await connected(peers[0]);
  await receive(peers[0], RELIABLE);
  return { ...view, peers, channel, before: texts() };
}
Object.assign(noticeScenarios, {
  'reliable input: held keys were released by the remote': async () => {
    const s = await reliable();
    await pressKey(s);
    await receive(s.peers[0], { type: 'input_epoch', epoch: 2, reason: 'desktop_switch' });
    return added(s.before);
  },
  'reliable input: the channel closed': async () => {
    const s = await reliable();
    await act(async () => { s.channel.readyState = 'closed'; s.channel.dispatchEvent(new Event('close')); });
    return added(s.before);
  },
  'reliable input: the connection is backed up': async () => {
    const s = await reliable();
    s.channel.bufferedAmount = 64 << 20;
    await pressKey(s);
    return added(s.before);
  },
} satisfies Record<string, Scenario>);

/** The first connection is lost; the next one is up, and says what it finds there. */
async function comesBack(before: (peer: FakePeer) => Promise<unknown>, found: object[]): Promise<string[]> {
  const peers = stubWebRTC(mocks.connectWebRTC);
  await renderViewer(DesktopViewer, { connection: { ...authorized(), osType: 'windows' }, host: fakeHost(NATIVE).host });
  await connected(peers[0]);
  await before(peers[0]);
  const shown = texts();
  await lineIsLost(peers[0]);
  await connected(peers[1]);
  for (const message of found) await receive(peers[1], message);
  await wait(5_100);
  return added(shown);
}
const USERS = (...ids: number[]) => ({
  type: 'sessions',
  sessions: ids.map((sessionId) => ({ sessionId, username: ['olive', 'max'][sessionId - 1] ?? 'olive', state: 'active', type: 'console', helperConnected: true })),
});
const chooseUser = async (peer: FakePeer, id: number) => {
  await receive(peer, USERS(1, 2));
  await act(async () => { fireEvent.change(screen.getByLabelText(catalog.session), { target: { value: String(id) } }); });
  await wait();
};
/** Each step to the next connection is answered by the API at once. */
const lineIsLost = async (peer: FakePeer) => {
  vi.mocked(fetch).mockResolvedValue(new Response('{}'));
  await act(async () => { peer.callbacks.onDisconnected(); });
  await wait();
};
const SCREENS = (...indexes: number[]) => ({ type: 'monitors', monitors: indexes.map((i) => MONITORS[i]) });

const chooseScreen = async (peer: FakePeer) => {
  await click(screen.getByText('2'));
  await receive(peer, { type: 'monitor_switched', index: 1, width: 10, height: 10 });
};
/** User 2 was chosen, the line was lost, and this is what the computer says then. */
async function comesBackAs(...found: object[]): Promise<string[]> {
  const peers = stubWebRTC(mocks.connectWebRTC);
  await renderViewer(DesktopViewer, { connection: { ...authorized(), osType: 'windows' }, host: fakeHost(NATIVE).host });
  await connected(peers[0]);
  await chooseUser(peers[0], 2);
  await connected(peers[1]);
  const before = texts();
  await lineIsLost(peers[1]);
  await connected(peers[2]);
  for (const message of found) await receive(peers[2], message);
  await wait(5_100);
  return added(before);
}

const sessionScenarios: Record<string, Scenario> = {
  'connecting': async () => {
    mocks.connectWebRTC.mockReturnValue(new Promise(() => {}));
    await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
    return texts();
  },
  'waiting for the person at the device': async () => {
    mocks.connectWebRTC.mockImplementation((_auth, deps) => { deps.onAwaitingUserApproval(); return new Promise(() => {}); });
    await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
    return texts();
  },
  'the person is asked again after a lost line': async () => {
    const s = await desktop();
    mocks.connectWebRTC.mockImplementation((_auth, deps) => { deps.onAwaitingUserApproval(); return new Promise(() => {}); });
    await lineIsLost(s.peers[0]);
    return added(s.before);
  },
  'the person of another user is asked': async () => {
    const s = await desktop();
    mocks.connectWebRTC.mockImplementation((_auth, deps) => { deps.onAwaitingUserApproval(); return new Promise(() => {}); });
    await chooseUser(s.peers[0], 2);
    return added(s.before);
  },
  'the user could not be changed, and the one before is back': async () => {
    const s = await desktop();
    mocks.connectWebRTC.mockRejectedValueOnce(new AgentSessionError('E_AGENT 2'));
    await chooseUser(s.peers[0], 2);
    await connected(s.peers[1]);
    return added(s.before);
  },
  'the user could not be changed, and the one before is not back': async () => {
    const s = await desktop();
    mocks.connectWebRTC.mockImplementation(async () => null);
    await chooseUser(s.peers[0], 2);
    return added(s.before);
  },
  'after a lost line: the user is gone, others are there': () => comesBackAs(USERS(1, 3)),
  'after a lost line: the user is gone, and it is one picture': () => comesBackAs(USERS(1)),
  'after two lost lines: the picture was only accepted': async () => {
    await comesBackAs(USERS(1));
    await click(screen.getByText(catalog.userAwayContinue));
    const before = texts();
    const peers = await Promise.all(mocks.connectWebRTC.mock.results.map(({ value }) => value as Promise<unknown>));
    await act(async () => { mocks.connectWebRTC.mock.calls[peers.length - 1][1].onDisconnected(); });
    await wait();
    await act(async () => { mocks.connectWebRTC.mock.calls[peers.length][1].onConnected(); });
    return added(before);
  },
  'after a lost line: the clipboard is not copied yet': async () => {
    await comesBackAs(USERS(1));
    const before = texts();
    const channel = new FakeChannel('clipboard', []);
    await act(async () => { mocks.connectWebRTC.mock.calls.slice(-1)[0][1].onClipboardChannel(channel); });
    await act(async () => { channel.receive({ type: 'text', text: 'hi' }); });
    await click(screen.getByTestId('clipboard-chip'));
    await until(() => !screen.getByTestId<HTMLButtonElement>('clipboard-copy-remote').disabled);
    await click(screen.getByTestId('clipboard-copy-remote'));
    return added(before);
  },
  'after a lost line: nobody says who it is, and a key is pressed': async () => {
    const lines = await comesBackAs();
    await act(async () => { fireEvent.keyDown(document.querySelector('video')!, { key: 'a', code: 'KeyA' }); });
    return [...lines, ...texts().filter((line) => !lines.includes(line))];
  },
  'after a lost line: the user is refused': async () => {
    const peers = stubWebRTC(mocks.connectWebRTC);
    await renderViewer(DesktopViewer, { connection: { ...authorized(), osType: 'windows' }, host: fakeHost(NATIVE).host });
    await connected(peers[0]);
    await chooseUser(peers[0], 2);
    await connected(peers[1]);
    const before = texts();
    mocks.connectWebRTC.mockRejectedValue(new AgentSessionError('E_AGENT 2'));
    await lineIsLost(peers[1]);
    return added(before);
  },
  'after a lost line: the screen is gone': () => comesBack(async (peer) => {
    await receive(peer, SCREENS(0, 1));
    await chooseScreen(peer);
  }, [SCREENS(0)]),
  'after a lost line: the screen cannot be shown': () => comesBack(async (peer) => {
    await receive(peer, SCREENS(0, 1));
    await chooseScreen(peer);
  }, [SCREENS(0, 1)]),
  'after a lost line: the block is off': () => comesBack(async (peer) => {
    await openMore('toggle-block-local-input');
    await receive(peer, { type: 'block_local_input_result', ok: true, blocked: true });
  }, []),
  'the session has ended': async () => {
    const s = await desktop();
    await receive(s.peers[0], { type: 'session_ending', reason: 'idle_timeout_exceeded' });
    return added(s.before);
  },
  '"End session" while a paste is running': async () => {
    const s = await desktop('windows', { readPasteText: async () => 'x'.repeat(5_000) });
    await click(screen.getByText(catalog.pasteText));
    await wait(520);
    await click(screen.getByTestId('end-session'));
    return added(s.before);
  },
  'connected, with the stats overlay, view only and typing': async () => {
    const s = await desktop();
    await typesText(s.peers[0]);
    await openMore('toggle-stats-overlay');
    if (!screen.queryByTestId('toggle-view-only')) await click(screen.getByTitle(catalog.moreOptions));
    await click(screen.getByTestId('toggle-view-only'));
    return texts();
  },
  'connected without a clipboard': async () => {
    const peers = stubWebRTC(mocks.connectWebRTC);
    await renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost(NATIVE).host });
    const before = texts();
    await act(async () => { peers[0].callbacks.onConnected(); });
    return added(before);
  },
  'the numbers of the stats overlay': async () => {
    const s = await desktop();
    const measure = (second: number, bytesReceived: number) => {
      const stats = new Map<string, object>(Object.entries({
        pair: { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.025, localCandidateId: 'l', remoteCandidateId: 'r' },
        l: { id: 'l', candidateType: 'host', protocol: 'udp' },
        r: { id: 'r', candidateType: 'relay' },
        codec: { id: 'codec', mimeType: 'video/H264' },
        video: {
          type: 'inbound-rtp', kind: 'video', bytesReceived, timestamp: second * 1000, codecId: 'codec',
          decoderImplementation: 'FFmpeg', packetsLost: second, packetsReceived: second * 49,
        },
      }));
      Object.assign(s.peers[0].pc, { getStats: async () => stats });
      return wait(1000);
    };
    await openStats();
    await measure(1, 0);
    await measure(2, 100_000);
    const slow = added(s.before);
    await measure(3, 700_000);
    return [...slow, ...added(s.before)];
  },
  'the display picker': async () => {
    const s = await desktop();
    await receive(s.peers[0], { type: 'monitors', monitors: MONITORS });
    return added(s.before);
  },
  'reconnecting': async () => {
    const s = await desktop();
    mocks.connectWebRTC.mockResolvedValue(null);
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    return added(s.before);
  },
  'reconnecting, past the limit, while the person at the device is asked': async () => {
    const s = await desktop();
    serve({});
    mocks.connectWebRTC.mockImplementation((_auth, deps) => { deps.onAwaitingUserApproval(); return new Promise(() => {}); });
    await act(async () => { s.peers[0].callbacks.onDisconnected(); });
    await wait(34_000);
    return added(s.before);
  },
  'switching to another user session, which fails': async () => {
    const s = await desktop();
    await receive(s.peers[0], { type: 'sessions', sessions: SESSIONS });
    const before = texts();
    let refuse!: (v: null) => void;
    mocks.connectWebRTC.mockReturnValue(new Promise((r) => { refuse = r; }));
    await act(async () => { fireEvent.change(screen.getByLabelText(catalog.session), { target: { value: '3' } }); });
    const during = added(before);
    await act(async () => { refuse(null); });
    return during;
  },
  'a switch of the transport under way': async () => {
    const s = await desktop('macos');
    serve({ 'downgrade-to-vnc': never });
    await switchTo('VNC');
    return added(s.before);
  },
  'without WebRTC in this viewer': async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'connected', device: { osType: 'windows' } });
    await openStats();
    return texts();
  },
  'VNC, with the stats overlay': async () => {
    const s = await vnc();
    serve({ 'desktop-access': desktopAccess('login_window') });
    await s.fire('connect');
    await openStats();
    return texts();
  },
};
const openStats = () => openMore('toggle-stats-overlay');
async function switchTo(name: 'WebRTC' | 'VNC') {
  await click(screen.getByTitle(catalog.switchTransport));
  const options = screen.getAllByText(name);
  await click(options[options.length - 1]);
  await wait();
}

/** The full-screen card (and what the host is told) after `cause`. */
const card = (cause: () => Promise<Parameters<typeof errorsOf>[0]>): Scenario => async () => {
  const view = await cause();
  await wait();
  // The card and its overlays come after the toolbar.
  const below = document.querySelector('.flex-1.overflow-hidden')!;
  return [...renderedTexts(below), ...errorsOf(view)];
};
const ending = (message: object) => card(async () => {
  const s = await desktop();
  await receive(s.peers[0], { type: 'session_ending', ...message });
  return s;
});
const REVOCATIONS = [
  'session_ended', 'hard_deadline', 'permissions_changed', 'membership_removed', 'site_scope_lost', 'user_inactive', 'mfa_required',
  'policy_denied', 'org_suspended', 'partner_suspended', 'something_new',
];

/** Candidate types on each side, per failure cause of `iceFailure.ts`. */
const ICE: Record<string, { local: string[]; remote: string[]; turn?: boolean }> = {
  device_network: { local: ['host', 'srflx'], remote: ['host'] },
  viewer_network: { local: ['host'], remote: ['host', 'srflx'] },
  no_turn: { local: ['srflx'], remote: ['srflx'], turn: false },
  no_relay: { local: ['srflx'], remote: ['srflx'], turn: true },
  no_path: { local: ['relay'], remote: ['srflx'] },
  unknown: { local: [], remote: [] },
};
function iceFails(peer: FakePeer, { local, remote, turn }: (typeof ICE)[string]) {
  const stats = new Map<string, object>();
  local.forEach((candidateType, i) => stats.set(`l${i}`, { type: 'local-candidate', candidateType }));
  remote.forEach((candidateType, i) => stats.set(`r${i}`, { type: 'remote-candidate', candidateType }));
  Object.assign(peer.pc, {
    getStats: async () => stats,
    getConfiguration: () => ({ iceServers: [{ urls: turn ? 'turn:turn.example.test' : 'stun:stun.example.test' }] }),
  });
  return act(async () => { peer.callbacks.onFailed(); });
}
async function neverConnects(cause: string, osType: 'macos' | 'windows' = 'windows', routes: Record<string, Route> = {}) {
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'desktop-token', hostname: 'PC-1', osType });
  const peers = stubWebRTC(mocks.connectWebRTC);
  serve(routes);
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
  for (let i = 0; i < 2; i++) {
    await iceFails(peers[i], ICE[cause]);
    await wait(100);
  }
  return view;
}
async function outageUntilTheLimit(osType: 'macos' | 'windows', routes: Record<string, Route> = {}) {
  const s = await desktop(osType);
  serve(routes);
  mocks.connectWebRTC.mockResolvedValue(null);
  await act(async () => { s.peers[0].callbacks.onDisconnected(); });
  await wait(34_000);
  return s;
}
async function signIn(s: Awaited<ReturnType<typeof vnc>>) {
  await s.fire('credentialsrequired', { types: ['password'] });
  await act(async () => { fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'pw' } }); });
  await act(async () => { fireEvent.submit(document.querySelector('form')!); });
}
async function refusedSwitch(osType: 'vnc' | 'webrtc', routes: Record<string, Route>, limit = 0) {
  if (osType === 'vnc') {
    const s = await desktop('macos');
    serve(routes);
    await switchTo('VNC');
    await wait(limit);
    return s;
  }
  const s = await vnc();
  serve(routes);
  await s.fire('connect');
  await switchTo('WebRTC');
  return s;
}
const ended = (reason: 'replaced' | 'signed-out') => card(async () => {
  const { lifecycle, emit } = fakeLifecycle();
  const s = await desktop('windows', { lifecycle });
  await emit({ kind: reason });
  return s;
});
const mediaFails = (kind: 'decode' | 'present' | 'stall') => card(async () => {
  let fail = noop;
  const s = await desktop('windows', { media: { attach: (ctx) => { fail = () => ctx.failTerminal(kind); return noop; } } });
  await act(async () => { s.peers[0].videoTrack(); });
  await act(async () => { fail(); });
  return s;
});

const cardScenarios: Record<string, Scenario> = {
  'connect code refused': card(async () => {
    mocks.exchangeDesktop.mockResolvedValue(null);
    return renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
  }),
  'VNC connect code refused': card(async () => {
    mocks.exchangeVnc.mockResolvedValue(null);
    return renderViewer(DesktopViewer, { connection: VNC_LINK, host: fakeHost(NATIVE).host });
  }),
  'VNC could not be started': card(async () => {
    mocks.connectVnc.mockRejectedValue('no text');
    return renderViewer(DesktopViewer, { connection: VNC_LINK, host: fakeHost(NATIVE).host });
  }),
  'a failure without a text': card(async () => {
    mocks.connectWebRTC.mockRejectedValue('no text');
    return renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
  }),
  'WebRTC only: failed': card(async () => {
    mocks.connectWebRTC.mockResolvedValue(null);
    return renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost().host });
  }),
  'WebRTC only: not available': card(async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    return renderViewer(DesktopViewer, { connection: authorized(), host: fakeHost().host });
  }),
  'isolated without a relay': card(() => signalling({ 'viewer/ice-servers': { body: { relayOnly: true, iceServers: [] } } })),
  'isolated, the relay is rejected': card(() => signalling(
    { 'viewer/ice-servers': { body: { relayOnly: true, iceServers: [{ urls: 'turn:x' }] } } },
    class { constructor() { throw new Error('E_PEER 1'); } },
  )),
  'isolated, with the reason of the API': card(() => signalling(
    { 'viewer/ice-servers': { status: 409, body: { code: 'isolation_relay_not_permitted', error: 'E_API 1' } } },
  )),
  'the agent could not start': card(() => signalling({ 'viewer/session': sessionRow('failed') })),
  'the agent could not start, with its reason': card(() => signalling({ 'viewer/session': sessionRow('failed', 'E_AGENT 2') })),
  'not approved on the device': card(() => signalling({ 'viewer/session': sessionRow('denied') })),
  'not approved, with the reason of the API': card(() => signalling({ 'viewer/session': sessionRow('denied', 'E_API 3.') })),
  'the agent could not start, with a blank reason': card(() => signalling({ 'viewer/session': sessionRow('failed', '  ') })),
  'not approved, with a blank reason': card(() => signalling({ 'viewer/session': sessionRow('denied', '  ') })),
  'already ended, with a blank reason': card(() => signalling({
    'viewer/ice-servers': SESSION_ENDED, 'viewer/session': sessionRow('disconnected', '  '),
  })),
  'isolated, with a blank reason': card(() => signalling(
    { 'viewer/ice-servers': { status: 409, body: { code: 'isolation_relay_not_permitted', error: '  ' } } },
  )),
  'WebSocket: an error of the API with a blank text': card(async () => {
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'error', message: '  ' });
    return s;
  }),
  'switch to VNC refused, with a blank reason':
    card(() => refusedSwitch('vnc', { 'downgrade-to-vnc': { status: 500, body: { error: '  ' } } })),
  'switch to WebRTC refused, with a blank reason':
    card(() => refusedSwitch('webrtc', { 'upgrade-to-webrtc': { status: 500, body: { error: '' } } })),
  'already ended': card(() => signalling({ 'viewer/ice-servers': SESSION_ENDED, 'viewer/session': SESSION_ENDED })),
  'already ended, with the code of the API': card(() => signalling({
    'viewer/ice-servers': SESSION_ENDED, 'viewer/session': sessionRow('disconnected', 'revoked:permissions_changed'),
  })),
  'the WebSocket handshake was refused': card(async () => {
    mocks.connectWebRTC.mockResolvedValue(null);
    return renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
  }),
  'WebSocket: an address it cannot use': card(async () => {
    const { connectWebSocket } = await vi.importActual<typeof import('../transports/websocket')>('../transports/websocket');
    mocks.connectWebSocket.mockImplementation(connectWebSocket);
    mocks.connectWebRTC.mockResolvedValue(null);
    serve({ 'viewer/ws-ticket': { body: { ticket: 't' } } });
    const { params } = deepLink();
    return renderViewer(DesktopViewer, {
      connection: { kind: 'deepLink', params: { ...params, apiUrl: 'ftp://api.example.test' } }, host: fakeHost(NATIVE).host,
    });
  }),
  'WebSocket: an error of the API without a text': card(async () => {
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'error' });
    return s;
  }),
  'WebSocket: an error of the API': card(async () => {
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'error', message: 'E_API 4' });
    return s;
  }),
  'WebSocket: the connection failed': card(async () => {
    const s = await webSocket();
    await s.open();
    await act(async () => { s.socket.onerror(); });
    return s;
  }),
  'WebSocket: the agent runs as a service': card(async () => {
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'error', message: 'desktop_stream_start unavailable in headless/service mode; use WebRTC instead' });
    return s;
  }),
  'WebSocket: the agent runs as a service, and no WebRTC here': card(async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'error', message: 'desktop_stream_start unavailable in headless/service mode; use WebRTC instead' });
    return s;
  }),
  'WebSocket: the agent moved': card(async () => {
    const s = await webSocket();
    await s.open();
    await s.message({ type: 'error', code: 'AGENT_MOVED' });
    return s;
  }),
  'VNC: refused before it opened': card(async () => {
    const s = await vnc();
    await act(async () => { mocks.connectVnc.mock.calls[0][1].onStatus('error'); });
    return s;
  }),
  'VNC: the connection was lost': card(async () => {
    const s = await vnc();
    await s.fire('connect');
    await s.fire('disconnect', { clean: false });
    return s;
  }),
  'VNC: dropped while signing in': card(async () => {
    const s = await vnc();
    await signIn(s);
    await act(async () => { mocks.connectVnc.mock.calls[0][1].onStatus('error'); });
    return s;
  }),
  'VNC: the login was refused': card(async () => {
    const s = await vnc();
    serve({});
    await signIn(s);
    await s.fire('securityfailure', { status: 1 });
    await wait(4_000);
    return s;
  }),
  'VNC: closed while signing in': card(async () => {
    const s = await vnc();
    serve({});
    await signIn(s);
    await s.fire('disconnect', { clean: true });
    await wait(4_000);
    return s;
  }),
  'VNC: closed': card(async () => {
    const s = await vnc();
    serve({});
    await s.fire('connect');
    await s.fire('disconnect', { clean: true });
    await wait(4_000);
    return s;
  }),
  ...Object.fromEntries([1, 2, 3].flatMap((status) => [undefined, 'Too many attempts'].map((reason): [string, Scenario] => [
    `VNC: security failure ${status}${reason ? ', with a known reason' : ''}`,
    card(async () => {
      const s = await vnc();
      await s.fire('securityfailure', { status, reason });
      return s;
    }),
  ]))),
  'the login window could not be left: VNC did not come up': card(async () => {
    const s = await desktop('macos');
    mocks.connectVnc.mockRejectedValue(new Error('E_VNC 1'));
    serve({ 'downgrade-to-vnc': GRANT_VNC });
    await switchTo('VNC');
    return s;
  }),
  'WebRTC did not come up after a switch': card(async () => {
    mocks.connectWebRTC.mockResolvedValue(null);
    return refusedSwitch('webrtc', { 'upgrade-to-webrtc': GRANT_WEBRTC });
  }),
  'switch to VNC refused, with the reason of the API': card(() => refusedSwitch('vnc', { 'downgrade-to-vnc': DOWNGRADE_POLICY })),
  'switch to VNC refused': card(() => refusedSwitch('vnc', { 'downgrade-to-vnc': { status: 500 } })),
  'switch to VNC not answered': card(() => refusedSwitch('vnc', { 'downgrade-to-vnc': never }, 31_000)),
  'switch to WebRTC refused': card(() => refusedSwitch('webrtc', { 'upgrade-to-webrtc': { status: 500 } })),
  'switch to VNC without a device': card(async () => {
    mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'desktop-token', hostname: 'PC-1', osType: 'macos' });
    const peers = stubWebRTC(mocks.connectWebRTC);
    const { params } = deepLink();
    const view = await renderViewer(DesktopViewer, {
      connection: { kind: 'deepLink', params: { ...params, deviceId: undefined } as typeof params }, host: fakeHost(NATIVE).host,
    });
    await connected(peers[0]);
    await switchTo('VNC');
    return view;
  }),
  ...Object.fromEntries(([['tunnel', { '/tunnels': { status: 502 } }], ['ticket', {
    '/ws-ticket': { status: 502 }, '/tunnels': { status: 201, body: { id: 'tun-9' } },
  }]] as Array<[string, Record<string, Route>]>).map(([what, routes]): [string, Scenario] => [
    `switch to VNC with an access token: no ${what}`,
    card(async () => {
      const peers = stubWebRTC(mocks.connectWebRTC);
      const connection = authorized('');
      const view = await renderViewer(DesktopViewer, { connection: { ...connection, osType: 'macos' }, host: fakeHost(NATIVE).host });
      await connected(peers[0]);
      serve(routes);
      await switchTo('VNC');
      return view;
    }),
  ])),
  ...Object.fromEntries(Object.keys(ICE).map((cause): [string, Scenario] => [
    `never connected: ${cause}`, card(() => neverConnects(cause)),
  ])),
  'never connected, and VNC is refused': card(() => neverConnects('no_turn', 'macos', { 'downgrade-to-vnc': DOWNGRADE_POLICY })),
  'the connection was not restored in time': card(() => outageUntilTheLimit('windows')),
  'the connection was not restored, and VNC is refused':
    card(() => outageUntilTheLimit('macos', { 'downgrade-to-vnc': DOWNGRADE_POLICY })),
  'the connection was closed': card(async () => {
    const s = await desktop();
    await act(async () => { s.peers[0].callbacks.onClosed(); });
    return s;
  }),
  ...Object.fromEntries(['E_AGENT 9', 'E_AGENT 9!', ''].map((message): [string, Scenario] => [
    `an error, and the session is over meanwhile: "${message}"`,
    card(async () => {
      mocks.connectWebRTC.mockRejectedValue(new Error(message));
      serve({ 'viewer/session': SESSION_ENDED });
      const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
      await wait(3_000);
      return view;
    }),
  ])),
  'ended: idle': ending({ reason: 'idle_timeout_exceeded' }),
  'ended: idle for 1 minute': ending({ reason: 'idle_timeout_exceeded', idleTimeoutMinutes: 1 }),
  'ended: idle for 15 minutes': ending({ reason: 'idle_timeout_exceeded', idleTimeoutMinutes: 15 }),
  'ended: maximum length': ending({ reason: 'max_session_duration_exceeded' }),
  'ended: maximum length of 1 minute': ending({ reason: 'max_session_duration_exceeded', maxDurationMinutes: 1 }),
  'ended: maximum length of 90 minutes': ending({ reason: 'max_session_duration_exceeded', maxDurationMinutes: 90 }),
  'ended: maximum length of 1 hour': ending({ reason: 'max_session_duration_exceeded', maxDurationMinutes: 60 }),
  'ended: maximum length of 8 hours': ending({ reason: 'max_session_duration_exceeded', maxDurationMinutes: 480 }),
  'ended: lease': ending({ reason: 'lease_expired' }),
  'ended: a reason this viewer does not know': ending({ reason: 'something_new' }),
  ...Object.fromEntries(REVOCATIONS.map((detail) => [`ended: revoked, ${detail}`, ending({ reason: 'revoked', detail })])),
  'ended: the lease could not be renewed': card(async () => {
    const s = await desktop();
    serve({ 'viewer/lease/renew': { status: 503 } });
    await wait(200_000);
    return s;
  }),
  'ended: opened in another tab': ended('replaced'),
  'ended: signed out': ended('signed-out'),
  'ended: the video is not decoded': mediaFails('decode'),
  'ended: the video is not shown': mediaFails('present'),
  'ended: the video stopped': mediaFails('stall'),
};

const SCENARIOS: Record<string, Record<string, Scenario>> = {
  'the toolbar': toolbarScenarios,
  'the clipboard chip': chipScenarios,
  'the password dialog': dialogScenarios,
  'notices': noticeScenarios,
  'the session': sessionScenarios,
  'cards': cardScenarios,
};

describe.each(Object.entries(SCENARIOS))('%s', (_group, scenarios) => {
  it.each(Object.entries(scenarios))('%s', async (_name, run) => {
    const lines = await run();
    // An empty record would say that nothing changed, whatever the text becomes.
    expect(lines).not.toEqual([]);
    expect(lines).toMatchSnapshot();
  });
});

it('host.strings overrides one key and leaves the rest English', async () => {
  const english = (await desktop()).before;
  cleanup();
  const { before } = await desktop('windows', { strings: { moreOptions: 'Weitere Optionen' } });
  expect(before).toContain('button[title]: Weitere Optionen');
  expect(before).toEqual(english.map((line) => line.replace('More options', 'Weitere Optionen')));
});

// ── No text beside the catalog ───────────────────────────────────────
// The same scenarios with a key in place of every text: what is still a word
// then is written in the code, not in the catalog.

/** `⟦key⟧`, then the placeholders. Ends like the English text, which decides whether a full stop is added. */
const keyInstead = (key: string, text: string) =>
  `⟦${key}⟧${(text.match(/\{\w+\}/g) ?? []).join(' ')}${/[.!?…]$/.test(text) ? '.' : ''}`;

/** What the API, the agent, the device or this file says, and names that are the same in every language. */
const NOT_OURS = [
  // Protocol, codec and network names.
  /\b(WebRTC|VNC|WebSocket \(JPEG\)|WS|H264|FFmpeg|host|udp|relay|ftp:)(?!\w)/g,
  // The key of a shortcut.
  /\b[VFR]\b/g,
  // Names and paths.
  /\b(PC-1|Left|olive|max)\b|\/pictures\/shot\.png/g,
  // Reasons of the API, the agent, the device and the program around the viewer.
  /\bE_[A-Z]+ \d+|disk full|too many attempts/g,
];
const wordsBesideTheCatalog = (line: string) => {
  const text = line.replace(/^(onError|[\w-]+(\[[\w-]+\])?): /, '').replace(/⟦\w+⟧/g, ' ')
    .replace(String((DOWNGRADE_POLICY.body as { error: string }).error), ' ');
  return NOT_OURS.reduce((left, known) => left.replace(known, ' '), text);
};

/** Keys that no scenario of this pass shows. */
const NEVER_SEEN: Partial<Record<ViewerStringKey, string>> = {
  shortcutOnMac: 'its test loads the toolbar anew, with a catalog of its own; the snapshot shows the text',
  physicalKeysNotConnected: 'the control is not there before a connection',
  physicalKeysNotOnVnc: 'the control is not there on VNC',
  reconnectingAttempt: 'only between the limit and the last failure of a first connection',
  startAgain: 'for an error card without a message, and every error has one',
};

describe('a key in place of every text', () => {
  const keys = Object.keys(en) as ViewerStringKey[];
  const seen = new Set<string>();
  // Through the host, with the English catalog as it is: a text taken from
  // there, such as the `message` of an error, shows up as English.
  beforeEach(() => {
    strings = Object.fromEntries(keys.map((key) => [key, keyInstead(key, en[key])])) as Record<ViewerStringKey, string>;
    catalog = strings;
  });
  afterEach(() => {
    strings = undefined;
    catalog = en;
  });

  const all = Object.values(SCENARIOS).flatMap((scenarios) => Object.entries(scenarios));
  it.each(all)('%s', async (_name, run) => {
    const lines = await run();
    for (const line of lines) for (const [, key] of line.matchAll(/⟦(\w+)⟧/g)) seen.add(key);
    expect(lines.filter((line) => /\{\w+\}/.test(line)), 'a placeholder without a value').toEqual([]);
    expect(lines.filter((line) => /\p{L}/u.test(wordsBesideTheCatalog(line))), 'a text that is not in the catalog').toEqual([]);
  });

  // Needs the scenarios above, so it fails when it runs alone.
  it('shows every text of the catalog', () => {
    expect(keys.filter((key) => !seen.has(key)).sort()).toEqual(Object.keys(NEVER_SEEN).sort());
  });
});

// Last: it loads the modules anew, and whatever loads after that has classes of
// its own, so that an error of one copy is not an error of the other.
it('the toolbar on a Mac, whose shortcuts have other names', async () => {
  vi.stubGlobal('navigator', Object.create(navigator, { userAgent: { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' } }));
  vi.resetModules();
  expect(await toolbar({}, (await import('./ViewerToolbar')).default)).toMatchSnapshot();
});
