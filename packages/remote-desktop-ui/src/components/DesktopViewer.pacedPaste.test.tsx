import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deepLink, fakeHost, renderViewer } from '../__tests__/viewerHarness';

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

import DesktopViewer from './DesktopViewer';

/** A socket whose closing the page has not heard of yet. */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static last: FakeSocket;
  readyState = 1;
  events: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor() {
    FakeSocket.last = this;
    setTimeout(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: 'connected', device: { hostname: 'PC-1', osType: 'windows' } }) });
    }, 0);
  }
  send(data: string) {
    const message = JSON.parse(data) as { type: string; event: { type: string; key: string } };
    if (message.type === 'input') this.events.push(`${message.event.type}:${message.event.key}`);
  }
  close() { this.readyState = 3; }
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.connectWebRTC.mockResolvedValue(null);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});
afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function pasting(text: string) {
  const { host } = fakeHost({
    kind: 'tauri', transports: { websocketFallback: true, vncSwitch: true }, readPasteText: async () => text,
  });
  const view = await renderViewer(DesktopViewer, { connection: deepLink(), host });
  await advance(10);
  await act(async () => { fireEvent.click(screen.getAllByTitle(/paste/i)[0]!); });
  await advance(10);
  return { ...view, socket: FakeSocket.last };
}

it('a paste over a WebSocket that has closed stops instead of running to the end', async () => {
  const { socket } = await pasting('x'.repeat(100));
  await advance(200);
  const sent = socket.events.length;
  expect(sent).toBeGreaterThan(3);
  expect(sent).toBeLessThan(100);
  socket.readyState = 3;
  await advance(40);
  expect(screen.queryByTitle(/cancel/i)).toBeNull();
  expect(screen.getByText(/Input not delivered/)).toBeTruthy();
  expect(socket.events).toHaveLength(sent);
});

it('Enter typed during the paste reaches the remote after the text', async () => {
  const { socket, container } = await pasting('abc');
  const target = container.querySelector('canvas')!;
  fireEvent.keyDown(target, { key: 'Enter', code: 'Enter' });
  fireEvent.keyUp(target, { key: 'Enter', code: 'Enter' });
  await advance(1_000);
  expect(socket.events.map((e) => e.toLowerCase())).toEqual([
    'key_press:a', 'key_press:b', 'key_press:c', 'key_down:return', 'key_up:return',
  ]);
});
