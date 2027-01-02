import { fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import VncViewerPage from './VncViewerPage';
import { fetchWithAuth } from '@/stores/auth';
import { showToast } from '@/components/shared/Toast';

vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

// A partner's person with every right; what others see is in the *.readers.test.tsx files.
const signedIn = vi.hoisted(() => ({
  user: { permissions: [{ resource: '*', action: '*' }] },
  tokens: { accessToken: `x.${btoa('{"scope":"partner"}')}.x` },
}));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(signedIn),
}));

// --- WebSocket mock ---------------------------------------------------------
// noVNC owns the socket, so the page can only observe the handshake through
// the RFB lifecycle. The socket double exists so the test can prove no tunnel
// byte was written and that a retry really built a *different* URL.
class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState: number = MockWebSocket.CONNECTING;
  sent: unknown[] = [];
  closeCalls = 0;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: unknown) {
    this.sent.push(data);
  }

  // The viewer listens for the close code; this double never closes by itself.
  addEventListener() {}
  removeEventListener() {}

  close() {
    this.closeCalls += 1;
    this.readyState = MockWebSocket.CLOSED;
  }
}

// --- noVNC RFB mock ---------------------------------------------------------
class MockRfb {
  static instances: MockRfb[] = [];

  url: string;
  socket: MockWebSocket;
  disconnectCalls = 0;
  scaleViewport = false;
  resizeSession = false;
  showDotCursor = false;
  _sock: { flush?: () => void; _websocket: MockWebSocket };
  private listeners = new Map<string, Array<(e: unknown) => void>>();

  // The viewer hands noVNC a socket it opened itself (so it can read the close
  // code); a plain URL still works as it did.
  constructor(_target: HTMLElement, urlOrChannel: string | MockWebSocket) {
    this.socket = typeof urlOrChannel === 'string' ? new MockWebSocket(urlOrChannel) : urlOrChannel;
    this.url = this.socket.url;
    this._sock = { _websocket: this.socket };
    MockRfb.instances.push(this);
  }

  addEventListener(type: string, cb: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, cb: (e: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((h) => h !== cb));
  }

  dispatch(type: string, detail?: unknown) {
    for (const cb of [...(this.listeners.get(type) ?? [])]) cb({ detail });
  }

  disconnect() {
    this.disconnectCalls += 1;
    this.socket.close();
    this.dispatch('disconnect', { clean: true });
  }

  sendCredentials() {}
  /** The remote side announced the extended clipboard: text (1) and notify (1 << 27), as noVNC keeps them. */
  static extended = false;
  _clipboardServerCapabilitiesFormats: Record<number, boolean> = MockRfb.extended ? { 1: true } : {};
  _clipboardServerCapabilitiesActions: Record<number, boolean> = MockRfb.extended ? { [1 << 27]: true } : {};
  pasted: string[] = [];
  clipboardPasteFrom(text: string) {
    this.pasted.push(text);
  }
}

vi.mock('@/lib/novnc', () => ({
  RFB: MockRfb,
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeResponse = (payload: unknown = {}, ok = true): Response =>
  ({
    ok,
    status: ok ? 200 : 500,
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response);

const TUNNEL_ID = 'tunnel-abcdef01';

const ticketPostCount = () =>
  fetchMock.mock.calls.filter(([url]) => /\/ws-ticket$/.test(url as string)).length;

const tunnelDeleteCount = () =>
  fetchMock.mock.calls.filter(
    ([url, opts]) =>
      url === `/tunnels/${TUNNEL_ID}` && (opts as RequestInit | undefined)?.method === 'DELETE',
  ).length;

let ticketSeq = 0;

// jsdom refuses real navigation, so swap `window.location` for a recorder. It
// is a configurable accessor property here, so it restores cleanly.
const originalLocationDescriptor = Object.getOwnPropertyDescriptor(window, 'location')!;
let navigations: string[] = [];

const installLocationRecorder = () => {
  navigations = [];
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: {
      origin: 'http://localhost:3000',
      _href: 'http://localhost:3000/remote/vnc',
      replace(next: string) {
        navigations.push(next);
      },
      get href() {
        return this._href;
      },
      set href(next: string) {
        navigations.push(next);
        this._href = next;
      },
    },
  });
};

beforeEach(() => {
  MockWebSocket.instances = [];
  MockRfb.instances = [];
  ticketSeq = 0;
  installLocationRecorder();
  vi.stubGlobal('WebSocket', MockWebSocket);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (/\/ws-ticket$/.test(url)) {
      // One-time tickets — every mint is a distinct value.
      return makeResponse({ ticket: `VTKT-${++ticketSeq}` });
    }
    return makeResponse({});
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'location', originalLocationDescriptor);
});

const renderPage = () => render(<VncViewerPage tunnelId={TUNNEL_ID} />);

const waitForRfb = async (count: number) =>
  waitFor(() => expect(MockRfb.instances).toHaveLength(count), { timeout: 2000 });

/**
 * The tunnel WebSocket is now rejected before the HTTP 101 upgrade
 * (401/403/409/429). noVNC reports that as a non-clean `disconnect` with no
 * preceding `connect`; the HTTP status is never visible to the page.
 */
const serveDevice = () => {
  const before = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
    if (url === `/tunnels/${TUNNEL_ID}` && !opts?.method) return makeResponse({ deviceId: 'device-1' });
    if (url === '/devices/device-1') {
      return makeResponse({ id: 'device-1', hostname: 'mac-07', displayName: 'Reception', orgId: 'org-1', orgName: 'Contoso' });
    }
    return before(url, opts);
  });
};

describe('VncViewerPage says which device it is', () => {
  it('names the device and its organization as links, and leads back to the device', async () => {
    serveDevice();
    renderPage();
    expect(await screen.findByRole('link', { name: 'Reception' })).toHaveAttribute('href', '/devices/device-1');
    expect(screen.getByRole('link', { name: 'Contoso' })).toHaveAttribute('href', '/organizations/org-1');
    expect(screen.getByText('mac-07')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /back/i })).toHaveAttribute('href', '/devices/device-1');
  });

  it('Disconnect leads back to the device', async () => {
    serveDevice();
    renderPage();
    await screen.findByRole('link', { name: 'Reception' });
    await userEvent.click(screen.getAllByRole('button', { name: /disconnect/i })[0]!);
    expect(navigations).toEqual(['/devices/device-1']);
    expect(tunnelDeleteCount()).toBe(1);
  });

  it('a device that is known late leaves the open session alone', async () => {
    let answer!: () => void;
    serveDevice();
    const before = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (url === `/tunnels/${TUNNEL_ID}` && !opts?.method) await new Promise<void>((resolve) => { answer = resolve; });
      return before(url, opts);
    });
    const disconnect = vi.spyOn(MockRfb.prototype, 'disconnect');
    renderPage();
    await waitForRfb(1);
    act(() => MockRfb.instances[0]!.dispatch('connect'));
    await act(async () => answer());
    await screen.findByRole('link', { name: 'Reception' });
    expect(disconnect).not.toHaveBeenCalled();
    expect(MockRfb.instances).toHaveLength(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    await userEvent.click(screen.getAllByRole('button', { name: /disconnect/i })[0]!);
    expect(navigations).toEqual(['/devices/device-1']);
  });

  it('Disconnect does not wait for a device that is not known', async () => {
    renderPage();
    await waitForRfb(1);
    await userEvent.click(screen.getAllByRole('button', { name: /disconnect/i })[0]!);
    expect(navigations).toEqual(['/remote']);
  });
});

describe('VncViewerPage rejected handshake', () => {
  it('mints one ticket and opens exactly one tunnel socket on mount', async () => {
    renderPage();
    await waitForRfb(1);

    expect(ticketPostCount()).toBe(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockRfb.instances[0]!.url).toContain('VTKT-1');
  });

  it('presents a retry state instead of silently tearing the tunnel down', async () => {
    renderPage();
    await waitForRfb(1);
    const rfb = MockRfb.instances[0]!;

    act(() => rfb.dispatch('disconnect', { clean: false }));

    expect(await screen.findByRole('button', { name: /^retry$/i })).toBeInTheDocument();
    // A rejected handshake must not delete the tunnel out from under the retry.
    expect(tunnelDeleteCount()).toBe(0);
    // And it must not navigate the operator away from the retry affordance.
    expect(navigations).toEqual([]);
    // No tunnel byte was ever written.
    expect(MockWebSocket.instances[0]!.sent).toEqual([]);
  });

  it('discards the burnt ticket url — the rejected viewer is unmounted', async () => {
    renderPage();
    await waitForRfb(1);
    const rejectedUrl = MockRfb.instances[0]!.url;

    act(() => MockRfb.instances[0]!.dispatch('disconnect', { clean: false }));
    await screen.findByRole('button', { name: /^retry$/i });

    // Nothing may reconnect on its own, and never with the consumed ticket.
    await new Promise((r) => setTimeout(r, 300));
    expect(MockRfb.instances).toHaveLength(1);
    expect(MockRfb.instances.filter((r) => r.url === rejectedUrl)).toHaveLength(1);
    expect(ticketPostCount()).toBe(1);
  });

  it('mints a fresh ticket before the retry socket and uses a different url', async () => {
    renderPage();
    await waitForRfb(1);
    const rejectedUrl = MockRfb.instances[0]!.url;

    act(() => MockRfb.instances[0]!.dispatch('disconnect', { clean: false }));
    await userEvent.click(await screen.findByRole('button', { name: /^retry$/i }));

    await waitForRfb(2);
    const retryRfb = MockRfb.instances[1]!;

    expect(ticketPostCount()).toBe(2);
    expect(retryRfb.url).not.toBe(rejectedUrl);
    expect(retryRfb.url).toContain('VTKT-2');
    // Same tunnel — only the one-time ticket is re-minted.
    expect(retryRfb.url).toContain(TUNNEL_ID);
    expect(tunnelDeleteCount()).toBe(0);
  });

  it('keeps a stale attempt inert once a retry is under way', async () => {
    renderPage();
    await waitForRfb(1);
    const stale = MockRfb.instances[0]!;

    act(() => stale.dispatch('disconnect', { clean: false }));
    await userEvent.click(await screen.findByRole('button', { name: /^retry$/i }));
    await waitForRfb(2);

    // The abandoned attempt reports again — it must not push the live attempt
    // back into the rejected state.
    act(() => stale.dispatch('disconnect', { clean: false }));

    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument();
    expect(MockRfb.instances).toHaveLength(2);
    expect(tunnelDeleteCount()).toBe(0);
  });

  /**
   * Once a session has opened, its end releases the tunnel at once: holding it
   * would leave a live network path into a customer device until the server-side
   * idle reaper closes it. The page stays and says what happened.
   */
  const lookup = { deviceId: 'device-1', status: 'disconnected' };
  const serveNewTunnel = (create: () => Response = () => makeResponse({ id: 'tunnel-new' })) =>
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (/\/ws-ticket$/.test(url)) return makeResponse({ ticket: `VTKT-${++ticketSeq}` });
      if (url === '/tunnels' && opts?.method === 'POST') return create();
      return makeResponse(url === `/tunnels/${TUNNEL_ID}` && !opts?.method ? lookup : {});
    });

  it.each([true, false])('a session that drops (clean: %s) releases the tunnel, says so and offers a new one', async (clean) => {
    serveNewTunnel();
    renderPage();
    await waitForRfb(1);
    const rfb = MockRfb.instances[0]!;
    act(() => rfb.dispatch('connect'));
    act(() => rfb.dispatch('disconnect', { clean }));

    const lost = await screen.findByTestId('vnc-session-ended');
    expect(lost).toHaveTextContent('The connection to the device was lost');
    expect(tunnelDeleteCount()).toBe(1);
    expect(navigations).toEqual([]);

    await userEvent.click(screen.getByTestId('vnc-session-ended-retry'));
    await waitFor(() => expect(navigations).toEqual(['/remote/vnc/tunnel-new']));
    expect(tunnelDeleteCount()).toBe(1);
  });

  it.each([
    [{ status: 1, reason: 'bad password' }, 'The device refused the password', 'bad password'],
    [{ status: 1 }, 'The device refused the password', 'type the password again'],
    [{ status: 2, reason: 'no matching type' }, 'The device refused the connection', 'no matching type'],
  ])('a refusal of the device (%j) is named, and the password can be typed again', async (detail, title, reason) => {
    serveNewTunnel();
    renderPage();
    await waitForRfb(1);
    const rfb = MockRfb.instances[0]!;
    act(() => rfb.dispatch('credentialsrequired', { types: ['password'] }));
    act(() => rfb.dispatch('securityfailure', detail));
    // noVNC then reports the socket it closes itself.
    act(() => rfb.dispatch('disconnect', { clean: false }));

    const refused = await screen.findByTestId('vnc-session-ended');
    expect(refused).toHaveTextContent(title);
    expect(refused).toHaveTextContent(reason);
    expect(screen.queryByText('Failed to connect')).toBeNull();
    expect(tunnelDeleteCount()).toBe(1);

    await userEvent.click(screen.getByTestId('vnc-session-ended-retry'));
    await waitFor(() => expect(navigations).toEqual(['/remote/vnc/tunnel-new']));
  });

  it('says why no new session could be opened, and lets the user try again', async () => {
    let answer = () => makeResponse({ error: 'Device is offline' }, false);
    serveNewTunnel(() => answer());
    renderPage();
    await waitForRfb(1);
    act(() => MockRfb.instances[0]!.dispatch('connect'));
    act(() => MockRfb.instances[0]!.dispatch('disconnect', { clean: false }));
    await userEvent.click(await screen.findByTestId('vnc-session-ended-retry'));
    expect(await screen.findByText('Device is offline')).toBeInTheDocument();
    expect(navigations).toEqual([]);
    answer = () => makeResponse({ id: 'tunnel-new' });
    await userEvent.click(screen.getByTestId('vnc-session-ended-retry'));
    await waitFor(() => expect(navigations).toEqual(['/remote/vnc/tunnel-new']));
  });

  it('Disconnect leaves the page after a dropped session, and releases nothing twice', async () => {
    renderPage();
    await waitForRfb(1);
    act(() => MockRfb.instances[0]!.dispatch('connect'));
    act(() => MockRfb.instances[0]!.dispatch('disconnect', { clean: false }));
    await screen.findByTestId('vnc-session-ended');
    await userEvent.click(screen.getByRole('button', { name: /disconnect/i }));
    expect(navigations).toEqual(['/remote']);
    expect(tunnelDeleteCount()).toBe(1);
  });

  it('releases the tunnel and navigates away when the operator disconnects the viewer itself', async () => {
    renderPage();
    await waitForRfb(1);
    const rfb = MockRfb.instances[0]!;
    act(() => rfb.dispatch('connect'));

    // The viewer's own Disconnect control (VncViewer's toolbar / credentials
    // Cancel) is a deliberate teardown, never a rejected handshake.
    const viewerDisconnect = screen.getAllByRole('button', { name: /disconnect/i }).at(-1)!;
    await userEvent.click(viewerDisconnect);

    await waitFor(() => expect(tunnelDeleteCount()).toBe(1), { timeout: 2000 });
    expect(navigations).toEqual(['/remote']);
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument();
  });

  it('surfaces a ticket-mint failure without opening a socket', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (/\/ws-ticket$/.test(url)) return makeResponse({ error: 'nope' }, false);
      return makeResponse({});
    });

    renderPage();

    expect(await screen.findByText(/nope/i)).toBeInTheDocument();
    expect(MockRfb.instances).toHaveLength(0);
    expect(MockWebSocket.instances).toHaveLength(0);
  });
});

describe('VncViewerPage ticket slot URL', () => {
  const withTicket = (ticket: unknown, extra: Record<string, unknown> = {}) => {
    fetchMock.mockImplementation(async (url: string) => {
      if (/\/ws-ticket$/.test(url)) return makeResponse({ ticket, ...extra });
      return makeResponse({});
    });
  };

  it('with a slot URL in the ticket object, opens the socket under that prefix', async () => {
    withTicket({ ticket: 'VTKT-9', expiresInSeconds: 60, slotUrl: '/i/api-2' });
    renderPage();
    await waitForRfb(1);
    const url = new URL(MockRfb.instances[0]!.url);
    expect(url.pathname).toBe(`/i/api-2/api/v1/tunnel-ws/${TUNNEL_ID}/ws`);
    expect(url.search).toBe('?ticket=VTKT-9');
  });

  it('ignores a slot URL that is not exactly /i/<slot>', async () => {
    withTicket({ ticket: 'VTKT-9', slotUrl: 'https://evil.example' });
    renderPage();
    await waitForRfb(1);
    expect(new URL(MockRfb.instances[0]!.url).pathname).toBe(`/api/v1/tunnel-ws/${TUNNEL_ID}/ws`);
  });

  it('without one (older string ticket shape), issues the same requests as before', async () => {
    withTicket('VTKT-9');
    renderPage();
    await waitForRfb(1);
    expect(MockRfb.instances[0]!.url).toBe(
      `ws://localhost:3000/api/v1/tunnel-ws/${TUNNEL_ID}/ws?ticket=VTKT-9`,
    );
    // Besides the page's read of its own tunnel.
    expect(fetchMock.mock.calls.filter(([url]) => url !== `/tunnels/${TUNNEL_ID}`)).toEqual([
      [`/tunnels/${TUNNEL_ID}/ws-ticket`, { method: 'POST' }],
    ]);
  });
});

describe('VncViewer clipboard', () => {
  const sync = async (readText: () => Promise<string>) => {
    vi.mocked(showToast).mockClear();
    vi.stubGlobal('navigator', { ...navigator, clipboard: { readText } });
    renderPage();
    await waitForRfb(1);
    act(() => MockRfb.instances[0]!.dispatch('connect'));
    fireEvent.click(await screen.findByTitle('Sync clipboard to remote'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    return vi.mocked(showToast).mock.calls[0]![0];
  };

  it('says that the text was sent', async () => {
    expect(await sync(async () => 'hello')).toMatchObject({ type: 'success' });
    expect(MockRfb.instances[0]!.pasted).toEqual(['hello']);
  });

  it.each(['Müller, 5 °C', 'a\nb'])('says so too for %j, which every connection carries', async (text) => {
    expect(await sync(async () => text)).toMatchObject({ type: 'success' });
  });

  it.each(['5 € für Łódź', '日本', '😀'])('says what happens to the characters of %j that the connection cannot carry', async (text) => {
    expect(await sync(async () => text)).toEqual({ type: 'warning', message: expect.stringMatching(/cannot carry.*“\?”/) });
    expect(MockRfb.instances[0]!.pasted).toEqual([text]);
  });

  it('says that they were sent when the remote side takes every character', async () => {
    MockRfb.extended = true;
    try {
      expect(await sync(async () => '日本 €')).toMatchObject({ type: 'success' });
    } finally {
      MockRfb.extended = false;
    }
  });

  it('says that the browser did not hand the text over', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const toast = await sync(async () => { throw new Error('denied'); });
    expect(toast).toEqual({ type: 'error', message: expect.stringContaining('could not be sent') });
    expect(MockRfb.instances[0]!.pasted).toEqual([]);
  });

  it.each([true, false])('does not say "sent" when the connection ended (clean: %s) while the browser asked for permission', async (clean) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const toast = await sync(async () => {
      act(() => MockRfb.instances[0]!.dispatch('disconnect', { clean }));
      return 'hello';
    });
    expect(toast).toMatchObject({ type: 'error' });
    expect(MockRfb.instances[0]!.pasted).toEqual([]);
  });

  it('says that there is no text to send', async () => {
    expect(await sync(async () => '')).toMatchObject({ type: 'warning' });
    expect(MockRfb.instances[0]!.pasted).toEqual([]);
  });
});
