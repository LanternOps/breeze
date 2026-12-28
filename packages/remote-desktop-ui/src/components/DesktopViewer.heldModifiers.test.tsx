import { act, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connected, deepLink, fakeHost, renderViewer, stubWebRTC } from '../__tests__/viewerHarness';

const mocks = vi.hoisted(() => ({ exchangeDesktop: vi.fn(), connectWebRTC: vi.fn(), connectWebSocket: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  exchangeDesktopConnectCode: mocks.exchangeDesktop,
  endDesktopSession: vi.fn(async () => 'ended'),
}));
vi.mock('../transports/webrtc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/webrtc')>()),
  connectWebRTC: mocks.connectWebRTC,
}));
vi.mock('../transports/websocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transports/websocket')>()),
  connectWebSocket: mocks.connectWebSocket,
}));

import DesktopViewer from './DesktopViewer';

type Sent = Record<string, unknown>;
type WsCallbacks = Parameters<typeof import('../transports/websocket').connectWebSocket>[1];

const NATIVE = { kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true } } as const;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class {});
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A session over the WebSocket: WebRTC is refused, and nothing announces what the agent can do. */
async function overWebSocket(osType: string | null) {
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType });
  mocks.connectWebRTC.mockResolvedValue(null);
  const sent: Sent[] = [];
  mocks.connectWebSocket.mockImplementation(async (_auth: unknown, cb: WsCallbacks) => {
    setTimeout(() => cb.onConnected({ hostname: 'PC-1', osType }), 0);
    return {
      kind: 'websocket',
      canvasElement: cb.canvasElement,
      inputChannel: { send: (json: string) => { sent.push(JSON.parse(json) as Sent); } },
      sendRaw: vi.fn(),
      close: vi.fn(),
    };
  });
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  return { el: view.container.querySelector('canvas')!, sent };
}

/** A session over WebRTC, with the agent's input_capabilities reply when it has one. */
async function overWebRTC(osType: string, caps?: Sent) {
  mocks.exchangeDesktop.mockResolvedValue({ accessToken: 'tok', hostname: 'PC-1', osType });
  const peers = stubWebRTC(mocks.connectWebRTC);
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host: fakeHost(NATIVE).host });
  await connected(peers[0]);
  if (caps) await act(async () => { peers[0].control.receive({ type: 'input_capabilities', ...caps }); });
  return { el: view.video(), sent: peers[0].input.sent as Sent[] };
}

const down = (el: Element, key: string, code: string, init: object = {}) => fireEvent.keyDown(el, { key, code, ...init });
const up = (el: Element, key: string, code: string, init: object = {}) => fireEvent.keyUp(el, { key, code, ...init });
const brief = (sent: Sent[]) =>
  sent.map((m) => [m.type, m.key, ...((m.modifiers as string[] | undefined) ?? [])].join(' '));

const SHIFT = { shiftKey: true };
/** Shift+Q, then u without Shift. */
function typeQu(el: Element) {
  down(el, 'Shift', 'ShiftLeft', SHIFT);
  down(el, 'Q', 'KeyQ', SHIFT);
  up(el, 'Q', 'KeyQ', SHIFT);
  up(el, 'Shift', 'ShiftLeft');
  down(el, 'u', 'KeyU');
  up(el, 'u', 'KeyU');
}

/**
 * What the device types: a current agent leaves a modifier that is held by a
 * key_down out of a key_press, an older one presses and releases it.
 */
function typedOnDevice(sent: Sent[], agentKeepsHeld: boolean): string {
  let shift = false;
  let out = '';
  for (const m of sent) {
    if (m.key === 'shift') {
      if (m.type === 'key_down') shift = true;
      if (m.type === 'key_up') shift = false;
      continue;
    }
    if (m.type !== 'key_down' && m.type !== 'key_press') continue;
    const withShift = shift || ((m.modifiers as string[] | undefined) ?? []).includes('shift');
    out += withShift ? String(m.key).toUpperCase() : String(m.key);
    if (m.type === 'key_press' && withShift && !agentKeepsHeld) shift = false;
  }
  return shift ? `${out} (Shift still down)` : out;
}

describe('a modifier is released on the device when its key is released (#15001)', () => {
  it.each([['linux'], ['macos'], ['windows'], [null]])('Shift over the WebSocket, device OS %s', async (os) => {
    const { el, sent } = await overWebSocket(os);
    typeQu(el);
    expect(brief(sent)).toContain('key_up shift');
    expect(typedOnDevice(sent, true)).toBe('Qu');
    // An agent from before it kept held modifiers gets the same keys.
    expect(typedOnDevice(sent, false)).toBe('Qu');
  });

  it('two chords under one Shift: both reach an older agent shifted, and Shift is released once', async () => {
    const { el, sent } = await overWebSocket('linux');
    down(el, 'Shift', 'ShiftLeft', SHIFT);
    down(el, 'Q', 'KeyQ', SHIFT);
    up(el, 'Q', 'KeyQ', SHIFT);
    down(el, 'U', 'KeyU', SHIFT);
    up(el, 'U', 'KeyU', SHIFT);
    up(el, 'Shift', 'ShiftLeft');
    expect(brief(sent)).toEqual(['key_down shift', 'key_press q shift', 'key_press u shift', 'key_up shift']);
    expect(typedOnDevice(sent, false)).toBe('QU');
  });

  it('losing the focus after a chord releases the modifier too', async () => {
    const { el, sent } = await overWebSocket('linux');
    down(el, 'Shift', 'ShiftLeft', SHIFT);
    down(el, 'Q', 'KeyQ', SHIFT);
    fireEvent.blur(window);
    expect(brief(sent).slice(-1)).toEqual(['key_up shift']);
    up(el, 'Shift', 'ShiftLeft');
    expect(brief(sent).filter((m) => m === 'key_up shift')).toHaveLength(1);
  });

  it('an older agent over WebRTC gets the key-up as well', async () => {
    const { el, sent } = await overWebRTC('linux');
    typeQu(el);
    expect(brief(sent)).toEqual(['key_down shift', 'key_press q shift', 'key_up shift', 'key_down u', 'key_up u']);
  });

  it('an agent that announces releasesHeldInput still gets it (#9595)', async () => {
    const { el, sent } = await overWebRTC('linux', { releasesHeldInput: true });
    typeQu(el);
    expect(brief(sent)).toEqual(['key_down shift', 'key_press q shift', 'key_up shift', 'key_down u', 'key_up u']);
  });

  it('a modifier whose key-up was missed is pressed again after an older agent released it', async () => {
    const { el, sent } = await overWebSocket('linux');
    down(el, 'Shift', 'ShiftLeft', SHIFT);
    down(el, 'Q', 'KeyQ', SHIFT);
    down(el, 'Shift', 'ShiftLeft', SHIFT);
    expect(brief(sent)).toEqual(['key_down shift', 'key_press q shift', 'key_down shift']);
  });

  it('on Windows, a chord whose modifiers a key_press may have released is not sent as held', async () => {
    const { el, sent } = await overWebSocket('windows');
    down(el, 'Shift', 'ShiftLeft', SHIFT);
    // Ctrl went down before the viewer had the focus: the chord goes as key_press.
    down(el, 'Q', 'KeyQ', { shiftKey: true, ctrlKey: true });
    down(el, 'A', 'KeyA', SHIFT);
    up(el, 'Shift', 'ShiftLeft');
    expect(brief(sent)).toEqual(['key_down shift', 'key_press q ctrl shift', 'key_press a shift', 'key_up shift']);
  });

  it('on Windows, held modifiers stay out of the chord as before', async () => {
    const { el, sent } = await overWebSocket('windows');
    typeQu(el);
    expect(brief(sent)).toEqual(['key_down shift', 'key_down q', 'key_up q', 'key_up shift', 'key_down u', 'key_up u']);
  });
});
