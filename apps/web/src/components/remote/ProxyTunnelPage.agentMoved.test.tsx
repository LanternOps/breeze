import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ProxyTunnelPage from './ProxyTunnelPage';
import { fetchWithAuth } from '@/stores/auth';

// The agent of a proxied page's tunnel moved to another API process: the tunnel
// row ends `disconnected` with errorMessage 'agent_moved', which the page's own
// poll reads. The page opens a new tunnel by itself on the schedule of
// apps/web/src/lib/agentMoved.ts. Every other ending keeps its overlay.

// A partner's person with every right; what others see is in the *.readers.test.tsx files.
const signedIn = vi.hoisted(() => ({
  user: { permissions: [{ resource: '*', action: '*' }] },
  tokens: { accessToken: `x.${btoa('{"scope":"partner"}')}.x` },
}));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: (select: (state: unknown) => unknown) => select(signedIn) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeResponse = (payload: unknown = {}, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(payload),
    clone() {
      return makeResponse(payload, status);
    },
  }) as unknown as Response;

const TUNNEL_ID = 'tunnel-123';
const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
let hrefs: string[] = [];

const rowPayload = (extra: Record<string, unknown> = {}) => ({
  deviceId: 'device-abc',
  targetHost: '10.1.2.209',
  targetPort: 80,
  scheme: 'http',
  skipTlsVerify: false,
  status: 'disconnected',
  errorMessage: 'agent_moved',
  ...extra,
});

let row: () => Record<string, unknown>;
let createResponder: () => Response;

const creates = () =>
  fetchMock.mock.calls.filter(([u, o]) => u === '/tunnels' && (o as RequestInit | undefined)?.method === 'POST');
const polls = () => fetchMock.mock.calls.filter(([u, o]) => u === `/tunnels/${TUNNEL_ID}` && !(o as RequestInit | undefined)?.method);

const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

const renderPage = async () => {
  const view = render(<ProxyTunnelPage tunnelId={TUNNEL_ID} target="10.1.2.209:80" assetId="asset-789" />);
  await advance(0);
  await advance(0);
  return view;
};

const MOVED_TITLE = 'Connection interrupted';
const MOVED_BODY = 'Opening the page again...';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  hrefs = [];
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: {
      origin: 'http://localhost:3000',
      get href() {
        return 'http://localhost:3000/remote/proxy/tunnel-123';
      },
      set href(next: string) {
        hrefs.push(next);
      },
    },
  });
  row = () => rowPayload();
  createResponder = () => makeResponse({ id: 'tunnel-456' });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
    if (url.startsWith(`/tunnels/${TUNNEL_ID}/http-ticket`) && opts?.method === 'POST') {
      return makeResponse({ ticket: { ticket: 'TKT-abc', expiresInSeconds: 300 } });
    }
    if (url === `/tunnels/${TUNNEL_ID}` && !opts?.method) return makeResponse(row());
    if (url === '/tunnels' && opts?.method === 'POST') return createResponder();
    return makeResponse({});
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(window, 'location', originalLocation);
});

describe('ProxyTunnelPage: the agent moved (disconnected + agent_moved)', () => {
  it('shows the moved text instead of waiting for a click, and opens the new tunnel after the first wait', async () => {
    await renderPage();

    expect(screen.getByText(MOVED_TITLE)).toBeInTheDocument();
    expect(screen.getByText(MOVED_BODY)).toBeInTheDocument();
    expect(screen.queryByText('Session expired')).not.toBeInTheDocument();
    await advance(998);
    expect(creates()).toHaveLength(0);
    await advance(2);

    const posts = creates();
    expect(posts).toHaveLength(1);
    expect(JSON.parse((posts[0]![1] as RequestInit).body as string)).toEqual({
      deviceId: 'device-abc',
      type: 'proxy',
      targetHost: '10.1.2.209',
      targetPort: 80,
      scheme: 'http',
      skipTlsVerify: false,
    });
    // The existing path: assignment to href, target and asset carried forward.
    expect(hrefs).toEqual(['/remote/proxy/tunnel-456?target=10.1.2.209%3A80&asset=asset-789']);
  });

  it('the 5 s poll does not start a second restart', async () => {
    createResponder = () => makeResponse({ error: 'busy' }, 503);
    await renderPage();
    await advance(59_999);

    expect(polls().length).toBeGreaterThanOrEqual(10);
    // Attempts at 1, 3, 7, 15, 30 and 45 s: one schedule only.
    expect(creates()).toHaveLength(6);
  });

  it('waits and tries again after a failed create, then navigates', async () => {
    let n = 0;
    createResponder = () => (++n === 1 ? makeResponse({ error: 'busy' }, 503) : makeResponse({ id: 'tunnel-456' }));
    await renderPage();
    await advance(1000);
    expect(hrefs).toEqual([]);
    await advance(2000);
    expect(creates()).toHaveLength(2);
    expect(hrefs).toHaveLength(1);
  });

  it('after the 7 attempts it gives up and shows today\'s overlay with its Reconnect button and the error', async () => {
    createResponder = () => makeResponse({ error: 'Agent is offline' }, 409);
    await renderPage();
    await advance(60_000);

    expect(creates()).toHaveLength(7);
    expect(screen.getByText('Session expired')).toBeInTheDocument();
    expect(screen.getByText('Agent is offline')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: /^reconnect$/i });
    expect(button).not.toBeDisabled();
    await advance(120_000);
    expect(creates()).toHaveLength(7);

    // The button still works, as before.
    createResponder = () => makeResponse({ id: 'tunnel-789' });
    await act(async () => {
      button.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(creates()).toHaveLength(8);
    expect(hrefs).toEqual(['/remote/proxy/tunnel-789?target=10.1.2.209%3A80&asset=asset-789']);
  });

  it.each([401, 403, 404])('a %i stops at once and shows today\'s overlay', async (status) => {
    createResponder = () => makeResponse({ error: 'Not allowed' }, status);
    await renderPage();
    await advance(1000);

    expect(screen.getByText('Session expired')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^reconnect$/i })).toBeInTheDocument();
    await advance(120_000);
    expect(creates()).toHaveLength(1);
  });

  it('unmounting during the wait stops it: no create, no timer', async () => {
    const view = await renderPage();
    view.unmount();
    await advance(120_000);
    expect(creates()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ProxyTunnelPage: the page goes while the new tunnel is being created', () => {
  it('closes the tunnel that was created and does not navigate', async () => {
    let answer!: (res: Response) => void;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, opts) => (url === '/tunnels' && (opts as RequestInit | undefined)?.method === 'POST'
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : base(url, opts)));
    const view = await renderPage();
    await advance(1000);
    expect(creates()).toHaveLength(1);
    view.unmount();
    answer(makeResponse({ id: 'tunnel-late' }, 201));
    await advance(0);
    expect(hrefs).toEqual([]);
    expect(fetchMock.mock.calls.filter(([, o]) => (o as RequestInit | undefined)?.method === 'DELETE').map(([u]) => u)).toEqual(['/tunnels/tunnel-late']);
  });
});

describe('ProxyTunnelPage: Close beats the restart', () => {
  const deletes = () => fetchMock.mock.calls.filter(([, o]) => (o as RequestInit | undefined)?.method === 'DELETE');
  // One act per second: React flushes state and effects when an act ends.
  const stepThrough = async (ms: number) => {
    for (let t = 0; t < ms; t += 1000) await advance(1000);
  };
  const clickClose = async () => {
    await act(async () => {
      screen.getByTestId('proxy-close').click();
      await vi.advanceTimersByTimeAsync(0);
    });
  };

  it('a move seen by a poll that was already in flight at Close does not open a tunnel', async () => {
    row = () => rowPayload({ status: 'active', errorMessage: null });
    await renderPage();
    const base = fetchMock.getMockImplementation()!;
    let answer!: (res: Response) => void;
    fetchMock.mockImplementation((url, opts) => (url === `/tunnels/${TUNNEL_ID}` && !(opts as RequestInit | undefined)?.method
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : base(url, opts)));
    await advance(5000);
    await clickClose();
    expect(deletes()).toHaveLength(1);
    answer(makeResponse(rowPayload()));
    await stepThrough(120_000);
    expect(creates()).toHaveLength(0);
    expect(hrefs).toEqual([]);
  });

  it('a move that lands just before Close, seen by the next poll, does not open a tunnel', async () => {
    row = () => rowPayload({ status: 'active', errorMessage: null });
    await renderPage();
    await clickClose();
    // The DELETE left the row as the move wrote it.
    row = () => rowPayload();
    await stepThrough(120_000);
    expect(creates()).toHaveLength(0);
    expect(hrefs).toEqual([]);
  });

  it('a failed Close can be pressed again and never starts a restart', async () => {
    row = () => rowPayload({ status: 'active', errorMessage: null });
    await renderPage();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, opts) => (
      (opts as RequestInit | undefined)?.method === 'DELETE' ? makeResponse({ error: 'busy' }, 500) : base(url, opts)));
    await clickClose();
    expect(screen.getByTestId('proxy-close')).not.toBeDisabled();
    await clickClose();
    expect(deletes()).toHaveLength(2);
    row = () => rowPayload();
    await stepThrough(120_000);
    expect(creates()).toHaveLength(0);
  });
});

describe('ProxyTunnelPage: every other ending is unchanged and sends nothing new', () => {
  it.each([
    ['disconnected with another reason', { errorMessage: 'agent_offline' }],
    ['disconnected with no reason', { errorMessage: null }],
    ['failed with agent_moved', { status: 'failed' }],
    ['failed with a TLS error', { status: 'failed', errorMessage: 'tls_cert_untrusted' }],
  ])('%s keeps its screen and starts nothing', async (_name, extra) => {
    row = () => rowPayload(extra);
    await renderPage();
    await advance(120_000);

    expect(creates()).toHaveLength(0);
    expect(hrefs).toEqual([]);
    expect(screen.queryByText(MOVED_TITLE)).not.toBeInTheDocument();
  });

  it('a plain disconnect shows today\'s overlay and waits for the click', async () => {
    row = () => rowPayload({ errorMessage: null });
    await renderPage();
    expect(screen.getByText('Session expired')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^reconnect$/i })).not.toBeDisabled();
    await advance(120_000);
    expect(creates()).toHaveLength(0);
  });
});
