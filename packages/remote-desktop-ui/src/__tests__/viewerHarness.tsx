import { act, configure, fireEvent, render } from '@testing-library/react';
import { vi, type Mock } from 'vitest';
import type { ComponentProps } from 'react';
import type DesktopViewerType from '../components/DesktopViewer';
import type { ConnectionInput } from '../connectionInput';
import type { RemoteDesktopHost } from '../host';

// The state is also in a hidden region for screen readers; `getByText` means what is seen.
configure({ defaultIgnore: 'script, style, [data-testid="viewer-state"]' });

type WebRTCCallbacks = Parameters<typeof import('../transports/webrtc').connectWebRTC>[1];

/** An open data channel: records what is sent, and can deliver a message. */
export class FakeChannel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  constructor(private readonly name: string, private readonly log: string[]) { super(); }
  send(data: string) {
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    this.log.push(`${this.name}:${String(message.type)}`);
  }
  close() { this.readyState = 'closed'; }
  receive(message: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}

/** One peer connection the component asked for. */
export interface FakePeer {
  callbacks: WebRTCCallbacks;
  control: FakeChannel;
  input: FakeChannel;
  clipboard: FakeChannel;
  pc: RTCPeerConnection;
  close: Mock;
  /** A video track arrives, as pc.ontrack reports it. */
  videoTrack(): void;
}

/** What happened, in order: `<channel>:<message type>`, `close`, and what a test adds. */
export type Log = string[];

export function stubWebRTC(connectWebRTC: Mock, log: Log = []): FakePeer[] {
  const peers: FakePeer[] = [];
  connectWebRTC.mockImplementation(async (_auth: unknown, callbacks: WebRTCCallbacks) => {
    const control = new FakeChannel('control', log);
    const input = new FakeChannel('input', log);
    const clipboard = new FakeChannel('clipboard', log);
    const close = vi.fn(() => { log.push('close'); });
    const pc = Object.assign(new EventTarget(), {
      getStats: async () => new Map(), signalingState: 'stable', connectionState: 'connected',
    }) as unknown as RTCPeerConnection;
    peers.push({
      callbacks, control, input, clipboard, pc, close,
      videoTrack: () => callbacks.onVideoTrack?.({ pc, controlChannel: control as unknown as RTCDataChannel }),
    });
    return {
      kind: 'webrtc', pc, videoElement: callbacks.videoElement,
      controlChannel: control, inputChannel: input, openReliableInput: () => null, close,
    };
  });
  return peers;
}

/** A host with only the members every host has; the hooks are added per test. */
export function fakeHost(overrides: Partial<RemoteDesktopHost> = {}) {
  let closing: (() => Promise<void>) | undefined;
  const host: RemoteDesktopHost = {
    kind: 'browser',
    transports: { websocketFallback: false, vncSwitch: false },
    clipboard: {
      readText: vi.fn(async () => null),
      readImagePng: vi.fn(async () => null),
      writeText: vi.fn(async () => {}),
      writeImage: vi.fn(async () => {}),
    },
    readPasteText: vi.fn(async () => null),
    prefs: { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) },
    setTitle: vi.fn(),
    registerSession: vi.fn(),
    unregisterSession: vi.fn(),
    registerDevice: vi.fn(),
    sessionEnd: { track: (auth) => auth, disarm: vi.fn(async () => {}) },
    onWindowClosing: vi.fn((handler) => { closing = handler; return () => { closing = undefined; }; }),
    saveScreenshot: vi.fn(async () => ''),
    openExternal: vi.fn(async () => {}),
    ...overrides,
  };
  return { host, closeWindow: () => act(async () => { await closing?.(); }) };
}

type LifecycleEvent = Parameters<Parameters<NonNullable<RemoteDesktopHost['lifecycle']>['subscribe']>[0]>[0];

export function fakeLifecycle() {
  const listeners = new Set<(e: LifecycleEvent) => void>();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((cb: (e: LifecycleEvent) => void) => {
    listeners.add(cb);
    return () => { unsubscribe(); listeners.delete(cb); };
  });
  return {
    lifecycle: { subscribe },
    unsubscribe,
    emit: (e: LifecycleEvent) => act(async () => { for (const cb of [...listeners]) cb(e); }),
  };
}

let session = 0;
/** The connect-code exchange is deduplicated per session, so every test needs its own. */
export const nextSessionId = () => `hooks-${++session}`;

export const API_URL = 'https://api.example.test';

export function authorized(sessionId = nextSessionId()): Extract<ConnectionInput, { kind: 'authorized' }> {
  return { kind: 'authorized', auth: { sessionId, apiUrl: API_URL, accessToken: 'viewer-token' }, deviceId: 'd1', hostname: 'PC-1' };
}

export function deepLink(sessionId = nextSessionId()): Extract<ConnectionInput, { kind: 'deepLink' }> {
  return { kind: 'deepLink', params: { mode: 'desktop', sessionId, connectCode: 'code', apiUrl: API_URL, deviceId: 'd1' } };
}

/** Renders the component. The callbacks keep their identity across re-renders. */
export async function renderViewer(
  DesktopViewer: typeof DesktopViewerType,
  props: Pick<ComponentProps<typeof DesktopViewerType>, 'connection' | 'host'>,
) {
  const spies = { onDisconnect: vi.fn(), onError: vi.fn(), onEnded: vi.fn() };
  const element = (over: Partial<typeof props> = {}) => <DesktopViewer {...props} {...over} {...spies} />;
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(element()); });
  return {
    ...spies,
    container: view.container,
    rerender: (over?: Partial<typeof props>) => act(async () => { view.rerender(element(over)); }),
    unmount: () => act(async () => { view.unmount(); }),
    video: () => view.container.querySelector('video')!,
  };
}

/** The peer connects and its clipboard channel opens. */
export const connected = (peer: FakePeer) => act(async () => {
  peer.callbacks.onConnected();
  peer.callbacks.onClipboardChannel(peer.clipboard as unknown as RTCDataChannel);
});

export const press = (el: Element, key: string) => fireEvent.keyDown(el, { key, code: `Key${key.toUpperCase()}` });
export const release = (el: Element, key: string) => fireEvent.keyUp(el, { key, code: `Key${key.toUpperCase()}` });

/** The input events that reached the remote. */
export const inputTypes = (peer: FakePeer) => peer.input.sent.map((m) => m.type);

/**
 * Keys as a person types them: to whatever has the focus at that moment, and
 * with what a browser does with a key that nobody took (Tab goes on, Enter and
 * Space press a button). Enough for "does a key for the remote press something here".
 */
export async function typeKeys(...keys: string[]) {
  for (const key of keys) {
    await act(async () => {
      const target = document.activeElement ?? document.body;
      const isOurs = fireEvent.keyDown(target, { key, code: { ' ': 'Space' }[key] ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key) });
      if (isOurs && key === 'Tab') {
        const stops = [...document.querySelectorAll<HTMLElement>('button, select, input, textarea, [tabindex="0"]')]
          .filter((el) => !(el as HTMLButtonElement).disabled && !el.classList.contains('hidden'));
        // From a place that is no stop itself, the next one in the document.
        const next = stops.find((el) => target !== document.body && target !== el
          && (target.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) ?? stops[0];
        next?.focus();
      }
      if (isOurs && (key === 'Enter' || key === ' ') && target instanceof HTMLButtonElement) fireEvent.click(target);
      fireEvent.keyUp(document.activeElement ?? document.body, { key });
    });
  }
}
/** A name, Tab, a password, Enter, and the other keys that press or close something. */
export const SIGN_IN_KEYS = ['m', 'a', 'x', 'Tab', 's', 'e', 'c', 'Enter', 'Tab', ' ', 'Tab', 'Enter', 'Escape'];
