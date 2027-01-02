import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import VncViewerPage from './VncViewerPage';
import { fetchWithAuth } from '@/stores/auth';

// The agent of a VNC tunnel moved to another API process: the API closes the
// viewer socket with 4043 and the page opens a NEW tunnel by itself
// (apps/web/src/lib/agentMoved.ts). Every other ending is untouched.

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  protocols: unknown;
  readyState = 0;
  binaryType = 'blob';
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  constructor(url: string, protocols?: unknown) {
    this.url = url;
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
  }
  addEventListener(type: string, cb: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  removeEventListener(type: string, cb: (e: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((h) => h !== cb));
  }
  emit(type: string, event: Record<string, unknown> = {}) {
    for (const cb of [...(this.listeners.get(type) ?? [])]) cb({ type, ...event });
  }
  send() {}
  close() {
    this.readyState = 3;
  }
}

// Like noVNC: it listens on the channel and reports `disconnect` (no code) after the close.
class MockRfb {
  static instances: MockRfb[] = [];
  channel: unknown;
  options: unknown;
  scaleViewport = false;
  resizeSession = false;
  showDotCursor = false;
  _sock = {};
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  static failWith: Error | null = null;
  constructor(_target: HTMLElement, channel: unknown, options: unknown) {
    if (MockRfb.failWith) throw MockRfb.failWith;
    this.channel = channel;
    this.options = options;
    MockRfb.instances.push(this);
    if (channel instanceof MockWebSocket) {
      channel.addEventListener('close', (e) => {
        this.dispatch('disconnect', { clean: (e as { wasClean?: boolean }).wasClean === true });
      });
    }
  }
  addEventListener(type: string, cb: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  dispatch(type: string, detail?: unknown) {
    for (const cb of [...(this.listeners.get(type) ?? [])]) cb({ detail });
  }
  disconnect() {}
  sendCredentials() {}
  clipboardPasteFrom() {}
}

vi.mock('@/lib/novnc', () => ({ RFB: MockRfb }));
// A partner's person with every right; what others see is in the *.readers.test.tsx files.
const signedIn = vi.hoisted(() => ({
  user: { permissions: [{ resource: '*', action: '*' }] },
  tokens: { accessToken: `x.${btoa('{"scope":"partner"}')}.x` },
}));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: (select: (state: unknown) => unknown) => select(signedIn) }));

const fetchMock = vi.mocked(fetchWithAuth);
const TUNNEL_ID = 'tunnel-old';

const makeResponse = (payload: unknown = {}, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(payload),
    clone() {
      return makeResponse(payload, status);
    },
  }) as unknown as Response;

const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
let hrefs: string[] = [];
let replaces: string[] = [];

const calls = (method: string, path: string) =>
  fetchMock.mock.calls.filter(
    ([u, o]) => u === path && ((o as RequestInit | undefined)?.method ?? 'GET') === method,
  );

let createResponder: () => Response | Promise<Response>;
let getResponder: () => Response;

const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

/** Mount, mint the ticket, open the viewer. */
const mountOpened = async () => {
  const view = render(<VncViewerPage tunnelId={TUNNEL_ID} />);
  await advance(0);
  await advance(0);
  const rfb = MockRfb.instances[0]!;
  act(() => rfb.dispatch('connect'));
  return { view, rfb, channel: rfb.channel as MockWebSocket };
};

const closeWith = (channel: MockWebSocket, code: number) => act(() => channel.emit('close', { code, wasClean: false }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  MockWebSocket.instances = [];
  MockRfb.instances = [];
  hrefs = [];
  replaces = [];
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: {
      origin: 'http://localhost:3000',
      replace: (u: string) => replaces.push(u),
      get href() {
        return 'http://localhost:3000/remote/vnc/x';
      },
      set href(next: string) {
        hrefs.push(next);
      },
    },
  });
  vi.stubGlobal('WebSocket', MockWebSocket);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  createResponder = () => makeResponse({ id: 'tunnel-new' });
  getResponder = () => makeResponse({ deviceId: 'device-1', status: 'disconnected' });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
    if (/\/ws-ticket$/.test(url)) return makeResponse({ ticket: 'VTKT-1' });
    if (url === '/tunnels' && opts?.method === 'POST') return createResponder();
    if (url === `/tunnels/${TUNNEL_ID}` && !opts?.method) return getResponder();
    return makeResponse({});
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', originalLocation);
});

describe('VncViewer hands noVNC a socket it opened itself, so the close code is readable', () => {
  it('closes that socket when noVNC cannot start', async () => {
    const close = vi.spyOn(MockWebSocket.prototype, 'close');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    MockRfb.failWith = new Error('no canvas');
    try {
      render(<VncViewerPage tunnelId={TUNNEL_ID} />);
      await advance(0);
      await advance(0);
      await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      MockRfb.failWith = null;
      close.mockRestore();
      error.mockRestore();
    }
  });

  it('opens the tunnel URL with the same subprotocol as before and passes the socket to RFB', async () => {
    await mountOpened();
    const rfb = MockRfb.instances[0]!;
    const channel = rfb.channel as MockWebSocket;
    expect(channel).toBeInstanceOf(MockWebSocket);
    expect(channel.url).toContain(`/api/v1/tunnel-ws/${TUNNEL_ID}/ws?ticket=VTKT-1`);
    expect(channel.protocols).toEqual(['binary']);
    expect(rfb.options).toEqual({ wsProtocols: ['binary'] });
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});

describe('VncViewerPage: the agent moved (close 4043)', () => {
  it('keeps the tunnel and the page, and shows the text in place of the viewer', async () => {
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);

    expect(screen.getByText('The connection to the device was interrupted. Opening a new session...')).toBeInTheDocument();
    expect(calls('DELETE', `/tunnels/${TUNNEL_ID}`)).toHaveLength(0);
    expect(hrefs).toEqual([]);
    expect(replaces).toEqual([]);
  });

  it('after the first wait: GET the old tunnel once, POST a new vnc tunnel, replace-navigate to its page', async () => {
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(999);
    expect(calls('POST', '/tunnels')).toHaveLength(0);
    await advance(1);

    expect(calls('GET', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
    const posts = calls('POST', '/tunnels');
    expect(posts).toHaveLength(1);
    expect(JSON.parse((posts[0]![1] as RequestInit).body as string)).toEqual({ deviceId: 'device-1', type: 'vnc' });
    expect(replaces).toEqual(['/remote/vnc/tunnel-new']);
    expect(hrefs).toEqual([]);
    expect(calls('DELETE', `/tunnels/${TUNNEL_ID}`)).toHaveLength(0);
  });

  it('follows AGENT_ON_OTHER_SLOT once when creating the tunnel (fetchFromAgentOwner)', async () => {
    createResponder = () => makeResponse({ code: 'AGENT_ON_OTHER_SLOT', slotUrl: '/i/api-2' }, 409);
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (/\/ws-ticket$/.test(url)) return makeResponse({ ticket: 'VTKT-1' });
      if (url === '/tunnels' && opts?.method === 'POST') return createResponder();
      if (url === '/i/api-2/api/v1/tunnels') return makeResponse({ id: 'tunnel-new' });
      if (url === `/tunnels/${TUNNEL_ID}`) return getResponder();
      return makeResponse({});
    });
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(1000);
    expect(replaces).toEqual(['/remote/vnc/tunnel-new']);
  });

  it('a failed create waits for the next attempt without asking for the device again', async () => {
    let n = 0;
    createResponder = () => (++n === 1 ? makeResponse({ error: 'busy' }, 503) : makeResponse({ id: 'tunnel-new' }));
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(1000);
    expect(replaces).toEqual([]);
    await advance(2000);
    expect(calls('POST', '/tunnels')).toHaveLength(2);
    expect(calls('GET', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
    expect(replaces).toEqual(['/remote/vnc/tunnel-new']);
  });

  it('a failed lookup of the device is a failed attempt and is asked again', async () => {
    let n = 0;
    getResponder = () => (++n <= 2 ? makeResponse({}, 500) : makeResponse({ deviceId: 'device-1' }));
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(1000);
    expect(calls('POST', '/tunnels')).toHaveLength(0);
    await advance(2000);
    // The page's own read, the failed lookup and the one after it.
    expect(calls('GET', `/tunnels/${TUNNEL_ID}`)).toHaveLength(3);
    expect(replaces).toEqual(['/remote/vnc/tunnel-new']);
  });

  it.each([401, 403, 404])('stops at once on %i and shows the error, with the way back left in place', async (status) => {
    createResponder = () => makeResponse({ error: 'Not allowed' }, status);
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(1000);

    expect(screen.getByText('Not allowed')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /back/i })).toHaveAttribute('href', '/devices/device-1');
    await advance(120_000);
    expect(calls('POST', '/tunnels')).toHaveLength(1);
    expect(replaces).toEqual([]);
  });

  it('gives up with the error after the 7 attempts of the schedule', async () => {
    createResponder = () => makeResponse({ error: 'Agent is offline' }, 409);
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(59_999);
    expect(calls('POST', '/tunnels')).toHaveLength(6);
    await advance(1);
    expect(calls('POST', '/tunnels')).toHaveLength(7);
    expect(screen.getByText('Agent is offline')).toBeInTheDocument();
    await advance(120_000);
    expect(calls('POST', '/tunnels')).toHaveLength(7);
    expect(replaces).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('Disconnect during the wait cancels it: only the old tunnel is released, nothing is created', async () => {
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(120_000);

    expect(calls('POST', '/tunnels')).toHaveLength(0);
    // Only the page's own read, for the header and the way back.
    expect(calls('GET', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
    expect(calls('DELETE', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, o]) => (o as RequestInit | undefined)?.method === 'DELETE')).toHaveLength(1);
    expect(hrefs).toEqual(['/devices/device-1']);
    expect(replaces).toEqual([]);
  });

  it('a create that answers after Disconnect is closed, not leaked, and the page does not go there', async () => {
    let answer!: () => void;
    createResponder = () =>
      new Promise<Response>((resolve) => {
        answer = () => resolve(makeResponse({ id: 'tunnel-late' }));
      });
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(1000);
    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(calls('DELETE', '/tunnels/tunnel-late')).toHaveLength(1);
    expect(replaces).toEqual([]);
    expect(fetchMock.mock.calls.filter(([u, o]) => (o as RequestInit | undefined)?.method === 'DELETE' && u !== '/tunnels/tunnel-late' && u !== `/tunnels/${TUNNEL_ID}`)).toHaveLength(0);
  });

  it('a create that answers after unmount is closed, and unmounting during the wait leaves nothing running', async () => {
    let answer!: () => void;
    createResponder = () =>
      new Promise<Response>((resolve) => {
        answer = () => resolve(makeResponse({ id: 'tunnel-late' }));
      });
    const { view, channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(1000);
    view.unmount();
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls('DELETE', '/tunnels/tunnel-late')).toHaveLength(1);
    expect(replaces).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('Disconnect while the device lookup is in flight: no create is sent after the answer', async () => {
    let answer!: () => void;
    getResponder = () => new Promise<Response>((resolve) => {
      answer = () => resolve(makeResponse({ deviceId: 'device-1' }));
    }) as unknown as Response;
    const { channel } = await mountOpened();
    await closeWith(channel, 4043);
    await advance(1000);
    // The page's own read is still open as well.
    expect(calls('GET', `/tunnels/${TUNNEL_ID}`)).toHaveLength(2);
    await act(async () => {
      screen.getByRole('button', { name: /disconnect/i }).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(120_000);

    expect(calls('POST', '/tunnels')).toHaveLength(0);
    expect(replaces).toEqual([]);
  });

  it('a 4043 that arrives after the user pressed Disconnect starts nothing', async () => {
    const { channel } = await mountOpened();
    await act(async () => {
      // The first one is the page header's; the viewer has its own.
      screen.getAllByRole('button', { name: /disconnect/i })[0]!.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await closeWith(channel, 4043);
    await advance(120_000);

    // Only the page's own read, for the header and the way back.
    expect(calls('GET', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
    expect(calls('POST', '/tunnels')).toHaveLength(0);
    expect(replaces).toEqual([]);
    expect(calls('DELETE', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
  });

  it('unmounting during the wait sends nothing later', async () => {
    const { view, channel } = await mountOpened();
    await closeWith(channel, 4043);
    const before = fetchMock.mock.calls.length;
    view.unmount();
    await advance(120_000);
    expect(fetchMock.mock.calls.length).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('VncViewerPage: every other ending opens nothing by itself', () => {
  it.each([1006, 1000, 1011, 4001, 4002])('close %i after the session opened releases the tunnel, stays and says so', async (code) => {
    const { channel } = await mountOpened();
    await closeWith(channel, code);
    await advance(0);
    expect(calls('DELETE', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
    expect(hrefs).toEqual([]);
    expect(screen.getByTestId('vnc-session-ended')).toBeInTheDocument();
    await advance(120_000);
    // Only the page's own read, for the header and the way back.
    expect(calls('GET', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
    expect(calls('POST', '/tunnels')).toHaveLength(0);
    expect(replaces).toEqual([]);
    expect(screen.queryByText('The connection to the device was interrupted. Opening a new session...')).not.toBeInTheDocument();
  });

  it('close 4043 before the session opened (e.g. at the password prompt) is a move too', async () => {
    render(<VncViewerPage tunnelId={TUNNEL_ID} />);
    await advance(0);
    await advance(0);
    const channel = MockRfb.instances[0]!.channel as MockWebSocket;
    await closeWith(channel, 4043);
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument();
    expect(screen.getByText('The connection to the device was interrupted. Opening a new session...')).toBeInTheDocument();
    await advance(1000);
    expect(replaces).toEqual(['/remote/vnc/tunnel-new']);
    expect(calls('DELETE', `/tunnels/${TUNNEL_ID}`)).toHaveLength(0);
  });

  it('an unclean close with another code before the session opened is still a rejected handshake', async () => {
    render(<VncViewerPage tunnelId={TUNNEL_ID} />);
    await advance(0);
    await advance(0);
    const channel = MockRfb.instances[0]!.channel as MockWebSocket;
    await closeWith(channel, 1006);
    expect(screen.getByRole('button', { name: /^retry$/i })).toBeInTheDocument();
    await advance(120_000);
    expect(calls('POST', '/tunnels')).toHaveLength(0);
    // Only the page's own read, for the header and the way back.
    expect(calls('GET', `/tunnels/${TUNNEL_ID}`)).toHaveLength(1);
    expect(calls('DELETE', `/tunnels/${TUNNEL_ID}`)).toHaveLength(0);
  });
});
