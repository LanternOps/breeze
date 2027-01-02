import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ProxyTunnelPage from './ProxyTunnelPage';
import { PROXY_TARGET_CODES } from './proxyTargetCodes';
import { fetchWithAuth } from '@/stores/auth';

// The session is open, but its page did not open: GET /tunnels/:id carries a
// `target_*` code in errorMessage (apps/api/src/routes/tunnelTargetFailure.ts).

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
    ok: status < 300, status, json: vi.fn().mockResolvedValue(payload),
    clone() { return makeResponse(payload, status); },
  }) as unknown as Response;

const TUNNEL_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const HOST_ORIGIN = `https://${TUNNEL_ID}.tunnel.example.net`;
const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
let hrefs: string[] = [];

let row: Record<string, unknown>;
/** Overrides one poll, for an answer that is held back. */
let nextPoll: (() => Promise<Response>) | null;
let device: () => Response;
let mint: () => Response;
let create: () => Response;

const calls = (path: string, method?: string) =>
  fetchMock.mock.calls.filter(([url, o]) => url === path && (o as RequestInit | undefined)?.method === method);
const mints = () => calls(`/tunnels/${TUNNEL_ID}/http-ticket`, 'POST');
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const frame = () => screen.queryByTestId('network-proxy-frame');
const failure = () => screen.queryByTestId('proxy-target-error');
const loadFrame = async () => { fireEvent.load(frame()!); await flush(); };

const open = async (props: { target?: string; assetId?: string } = {}) => {
  render(<ProxyTunnelPage tunnelId={TUNNEL_ID} target={props.target ?? '10.1.2.209:443'} assetId={props.assetId} />);
  await flush();
  await flush();
};
/** The page as it is after its first request failed. */
const openFailed = async (code: string, fields: Record<string, unknown> = {}, props?: { target?: string; assetId?: string }) => {
  row = { ...row, ...fields };
  await open(props);
  row = { ...row, errorMessage: code };
  await loadFrame();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  hrefs = [];
  Object.defineProperty(window, 'location', {
    configurable: true, writable: true,
    value: {
      origin: 'http://localhost:3000',
      get href() { return `http://localhost:3000/remote/proxy/${TUNNEL_ID}`; },
      set href(next: string) { hrefs.push(next); },
    },
  });
  row = {
    deviceId: 'device-abc', targetHost: '10.1.2.209', targetPort: 443, scheme: 'https', skipTlsVerify: false,
    status: 'active', errorMessage: null, idleSeconds: 0,
  };
  nextPoll = null;
  device = () => makeResponse({ id: 'device-abc', hostname: 'srv-01', status: 'online' });
  let n = 0;
  mint = () => makeResponse({ ticket: { ticket: `TKT-${++n}`, expiresInSeconds: 300 } });
  create = () => makeResponse({ id: 'tunnel-456' });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
    if (url.startsWith(`/tunnels/${TUNNEL_ID}/http-ticket`)) return mint();
    if (url === `/tunnels/${TUNNEL_ID}` && !opts?.method) {
      const held = nextPoll;
      nextPoll = null;
      return held ? held() : makeResponse({ ...row });
    }
    if (url === '/tunnels' && opts?.method === 'POST') return create();
    if (url === '/devices/device-abc') return device();
    return makeResponse({});
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(window, 'location', originalLocation);
});

describe('ProxyTunnelPage: the device did not serve its page', () => {
  it('says so in place of the frame, and does not say "Connected"', async () => {
    await open();
    expect(screen.getByTestId('proxy-status')).toHaveTextContent('Connected');
    row.errorMessage = 'target_timeout';
    await loadFrame();
    expect(failure()).toHaveTextContent('The device did not answer on port 443');
    expect(failure()).toHaveTextContent('The bridge computer srv-01 is online and tried to connect.');
    expect(frame()).toBeNull();
    expect(screen.queryByText('Connected')).toBeNull();
    expect(screen.queryByTestId('proxy-session-expired-overlay')).toBeNull();
  });

  it.each([
    ['is offline', () => makeResponse({ id: 'device-abc', hostname: 'srv-01', status: 'offline' })],
    ['could not be read', () => makeResponse({ error: 'no' }, 500)],
  ])('does not call the bridge computer online when it %s', async (_name, answer) => {
    device = answer;
    await openFailed('target_timeout');
    expect(failure()).toHaveTextContent('The bridge computer tried to connect.');
    expect(failure()).not.toHaveTextContent('online');
  });

  it('gives every code its own title and text', async () => {
    const texts = new Set<string>();
    for (const code of PROXY_TARGET_CODES) {
      await openFailed(code, { errorMessage: null });
      const text = failure()!.textContent!;
      expect(text, code).not.toMatch(/target_|targetError/);
      texts.add(text);
      cleanup();
    }
    expect(PROXY_TARGET_CODES).toHaveLength(7);
    expect(texts.size).toBe(7);
  });

  it('a code this page does not know keeps the frame and is not shown', async () => {
    await openFailed('target_something_new');
    expect(frame()).not.toBeNull();
    expect(document.body.textContent).not.toContain('target_something_new');
  });

  describe('Try again', () => {
    const retry = async () => {
      fireEvent.click(screen.getByTestId('proxy-target-error-retry'));
      await flush();
    };

    it('opens the page again with a new ticket in the same session', async () => {
      await openFailed('target_timeout');
      expect(screen.getByTestId('proxy-target-error-retry')).toHaveTextContent('Try again');
      expect(mints()).toHaveLength(1);
      await retry();
      expect(mints()).toHaveLength(2);
      expect(failure()).toBeNull();
      expect(frame()!.getAttribute('src')).toContain('__bzt=TKT-2');
      expect(calls('/tunnels', 'POST')).toHaveLength(0);
      expect(hrefs).toEqual([]);
    });

    it('a poll from before it does not bring the old error back', async () => {
      await openFailed('target_timeout');
      let answer!: (res: Response) => void;
      nextPoll = () => new Promise((resolve) => { answer = resolve; });
      await flush(5000);
      await retry();
      const old = makeResponse({ ...row });
      row.errorMessage = null;
      await loadFrame();
      await act(async () => answer(old));
      await flush();
      expect(failure()).toBeNull();
      expect(frame()).not.toBeNull();
      expect(screen.getByTestId('proxy-status')).toHaveTextContent('Connected');
    });

    it('while the new request runs, the row still holds the old code: no error, and no "Connected"', async () => {
      await openFailed('target_timeout');
      await retry();
      await flush(10_000);
      expect(failure()).toBeNull();
      expect(frame()).not.toBeNull();
      expect(screen.getByTestId('proxy-status')).toHaveTextContent('Connecting');
      // It failed as well, for another reason.
      row.errorMessage = 'target_refused';
      await loadFrame();
      expect(failure()).toHaveTextContent('The device refused the connection on port 443');
    });

    it('in host mode the first load is only the entry page', async () => {
      mint = () => makeResponse({
        ticket: { ticket: 'T', expiresInSeconds: 300 }, mode: 'host', url: `${HOST_ORIGIN}/__bz/enter?t=T`,
      });
      await openFailed('target_timeout');
      expect(failure()).toBeNull();
      await loadFrame();
      expect(failure()).not.toBeNull();
      await retry();
      expect(frame()).toHaveAttribute('data-proxy-mode', 'host');
      await loadFrame();
      expect(failure()).toBeNull();
      expect(frame()).not.toBeNull();
      await loadFrame();
      expect(failure()).not.toBeNull();
    });

    it('believes the row again when the frame never reports a load', async () => {
      await openFailed('target_timeout');
      await retry();
      await flush(45_000);
      expect(failure()).not.toBeNull();
    });

    it('says why when no ticket could be had, and can be pressed again', async () => {
      await openFailed('target_timeout');
      const working = mint;
      mint = () => makeResponse({ error: 'No proxy access' }, 403);
      await retry();
      expect(screen.getByTestId('proxy-open-error')).toHaveTextContent('No proxy access');
      mint = working;
      fireEvent.click(screen.getByTestId('proxy-open-error-retry'));
      await flush();
      expect(frame()).not.toBeNull();
    });
  });

  it('keeps the error until this page tries again, also when the code goes away elsewhere', async () => {
    await openFailed('target_timeout');
    row.errorMessage = null;
    await flush(10_000);
    expect(failure()).toHaveTextContent('The device did not answer on port 443');
    expect(frame()).toBeNull();
    expect(mints()).toHaveLength(1);
    fireEvent.click(screen.getByTestId('proxy-target-error-retry'));
    await flush();
    await loadFrame();
    expect(failure()).toBeNull();
    expect(frame()).not.toBeNull();
  });

  describe('keyboard focus after Try again', () => {
    const press = async (id: string) => {
      const button = screen.getByTestId(id);
      button.focus();
      fireEvent.click(button);
      await flush();
    };

    it('goes to the frame, and to Try again when the page fails again', async () => {
      await openFailed('target_timeout');
      await press('proxy-target-error-retry');
      expect(document.activeElement).toBe(frame());
      row.errorMessage = 'target_refused';
      await loadFrame();
      expect(document.activeElement).toBe(screen.getByTestId('proxy-target-error-retry'));
      await press('proxy-target-error-retry');
      expect(document.activeElement).toBe(frame());
    });

    it('goes to the next Retry when no ticket could be had, and from there to the frame', async () => {
      await openFailed('target_timeout');
      const working = mint;
      mint = () => makeResponse({ error: 'No proxy access' }, 403);
      await press('proxy-target-error-retry');
      expect(document.activeElement).toBe(screen.getByTestId('proxy-open-error-retry'));
      mint = working;
      await press('proxy-open-error-retry');
      expect(document.activeElement).toBe(frame());
    });

    it('stays where the person has put it meanwhile', async () => {
      await openFailed('target_timeout');
      await press('proxy-target-error-retry');
      screen.getByTestId('proxy-close').focus();
      await loadFrame();
      expect(failure()).not.toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('proxy-close'));
    });

    it('is not taken when the first page fails without a retry', async () => {
      await openFailed('target_timeout');
      expect(document.activeElement).toBe(document.body);
    });
  });

  it('a reload of this page asks the device again before it repeats the old code', async () => {
    row.errorMessage = 'target_timeout';
    await open();
    await flush(5000);
    expect(failure()).toBeNull();
    expect(frame()).not.toBeNull();
    expect(screen.getByTestId('proxy-status')).toHaveTextContent('Connecting');
    // The ticket's exchange dropped the old code, and the device answered.
    row.errorMessage = null;
    await loadFrame();
    expect(frame()!.getAttribute('src')).toContain('__bzt=TKT-1');
    expect(screen.getByTestId('proxy-status')).toHaveTextContent('Connected');
  });

  it('after Try again, a failure of the agent is not told as what the device did', async () => {
    await openFailed('target_refused');
    fireEvent.click(screen.getByTestId('proxy-target-error-retry'));
    await flush();
    // Dropped at the exchange; the agent failure stores no code. The frame says it.
    row.errorMessage = null;
    await loadFrame();
    await flush(10_000);
    expect(failure()).toBeNull();
    expect(frame()).not.toBeNull();
    expect(mints()).toHaveLength(2);
  });

  describe('a page that opened stays, whatever is stored later', () => {
    const kept = () => {
      expect(failure()).toBeNull();
      expect(frame()).not.toBeNull();
      expect(screen.getByTestId('proxy-status')).toHaveTextContent('Connected');
      expect(mints()).toHaveLength(1);
    };

    it('a second Breeze window of the same session fails a minute later', async () => {
      await open();
      await loadFrame();
      await flush(60_000);
      row.errorMessage = 'target_timeout';
      await flush(10_000);
      kept();
      // Also when the person follows a link in the frame.
      await loadFrame();
      kept();
    });

    it('an abandoned earlier load fails after this one was answered', async () => {
      await openFailed('target_refused');
      fireEvent.click(screen.getByTestId('proxy-target-error-retry'));
      await flush();
      row.errorMessage = null;
      await loadFrame();
      row.errorMessage = 'target_timeout';
      await flush(10_000);
      expect(failure()).toBeNull();
      expect(frame()!.getAttribute('src')).toContain('__bzt=TKT-2');
    });

    it('a poll that fails decides nothing: the next one does', async () => {
      await open();
      nextPoll = async () => makeResponse({ error: 'no' }, 500);
      row.errorMessage = 'target_timeout';
      await loadFrame();
      expect(failure()).toBeNull();
      await flush(5000);
      expect(failure()).not.toBeNull();
    });

    it('a new attempt decides again, and a session that ended is still shown', async () => {
      await open();
      await loadFrame();
      row = { ...row, idleSeconds: 400, errorMessage: 'target_timeout' };
      await flush(5000);
      expect(screen.getByTestId('proxy-session-expired-overlay')).toBeInTheDocument();
      row.idleSeconds = 0;
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      await flush();
      await loadFrame();
      expect(failure()).not.toBeNull();
      row = { ...row, status: 'disconnected', errorMessage: 'session_expired' };
      await flush(5000);
      expect(screen.getByTestId('proxy-session-expired-overlay')).toBeInTheDocument();
    });

    it('a working page whose session ends shows it', async () => {
      await open();
      await loadFrame();
      row = { ...row, status: 'disconnected', errorMessage: 'session_expired' };
      await flush(5000);
      expect(screen.getByTestId('proxy-session-expired-overlay')).toHaveTextContent('Session expired');
    });
  });

  describe('the other port', () => {
    const HTTP = 'proxy-target-error-port-80';
    const HTTPS = 'proxy-target-error-port-443';

    it.each([
      ['target_timeout', true], ['target_refused', true], ['target_tls_failed', true], ['target_not_http', true],
      ['target_unreachable', false], ['target_response_timeout', false], ['target_connection_closed', false],
    ])('%s on port 443: offers port 80: %s', async (code, offered) => {
      await openFailed(code);
      expect(screen.queryByTestId(HTTP) !== null).toBe(offered);
      expect(screen.queryByTestId(HTTPS)).toBeNull();
    });

    it('is not offered when the failed port is neither of the two', async () => {
      await openFailed('target_refused', { targetPort: 8443 }, { target: '10.1.2.209:8443' });
      expect(failure()).toHaveTextContent('port 8443');
      expect(screen.queryByTestId(HTTP)).toBeNull();
      expect(screen.queryByTestId(HTTPS)).toBeNull();
    });

    it('opens a new session on port 80, and the new page knows its target and its asset', async () => {
      await openFailed('target_refused', { skipTlsVerify: true }, { assetId: 'asset-789' });
      expect(screen.getByTestId(HTTP)).toHaveTextContent('Try port 80 (HTTP)');
      fireEvent.click(screen.getByTestId(HTTP));
      await flush();
      expect(calls('/tunnels', 'POST')).toHaveLength(1);
      expect(JSON.parse((calls('/tunnels', 'POST')[0]![1] as RequestInit).body as string)).toEqual({
        deviceId: 'device-abc', type: 'proxy', targetHost: '10.1.2.209', targetPort: 80, scheme: 'http', skipTlsVerify: false,
      });
      expect(hrefs).toEqual(['/remote/proxy/tunnel-456?target=10.1.2.209%3A80&asset=asset-789']);
    });

    it('opens port 443 as HTTPS with certificate checks on', async () => {
      await openFailed('target_refused', { targetPort: 80, scheme: 'http' }, { target: '10.1.2.209:80' });
      expect(screen.getByTestId(HTTPS)).toHaveTextContent('Try port 443 (HTTPS)');
      fireEvent.click(screen.getByTestId(HTTPS));
      await flush();
      expect(JSON.parse((calls('/tunnels', 'POST')[0]![1] as RequestInit).body as string))
        .toMatchObject({ targetPort: 443, scheme: 'https', skipTlsVerify: false });
      expect(hrefs).toEqual(['/remote/proxy/tunnel-456?target=10.1.2.209%3A443']);
    });

    const closes = () => calls(`/tunnels/${TUNNEL_ID}`, 'DELETE');

    it('closes the old session once the new one exists', async () => {
      await openFailed('target_refused');
      create = () => {
        expect(closes()).toHaveLength(0);
        return makeResponse({ id: 'tunnel-456' });
      };
      fireEvent.click(screen.getByTestId(HTTP));
      await flush();
      expect(closes()).toHaveLength(1);
      expect(hrefs).toHaveLength(1);
    });

    it.each([
      ['fails', () => Promise.reject(new Error('offline'))],
      ['does not end', () => new Promise<Response>(() => {})],
    ])('opens the new page also when that %s', async (_name, answer) => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      await openFailed('target_refused');
      const usual = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url, opts) => (opts?.method === 'DELETE' ? answer() : usual(url, opts)));
      fireEvent.click(screen.getByTestId(HTTP));
      await flush(3000);
      expect(hrefs).toEqual(['/remote/proxy/tunnel-456?target=10.1.2.209%3A80']);
      quiet.mockRestore();
    });

    describe('while the old session closes', () => {
      let closed!: (res: Response) => void;
      const press = async () => {
        await openFailed('target_refused');
        const usual = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation((url, opts) => (opts?.method === 'DELETE'
          ? new Promise<Response>((resolve) => { closed = resolve; }) : usual(url, opts)));
        // A poll that is on its way when the port is chosen.
        let answer!: (res: Response) => void;
        nextPoll = () => new Promise((resolve) => { answer = resolve; });
        await flush(4500);
        await flush(500);
        fireEvent.click(screen.getByTestId(HTTP));
        await flush();
        expect(closes()).toHaveLength(1);
        row = { ...row, status: 'disconnected', errorMessage: null };
        await act(async () => answer(makeResponse({ ...row })));
        await flush();
      };

      it('a poll that reads it as ended shows nothing of that', async () => {
        await press();
        expect(screen.queryByTestId('proxy-session-expired-overlay')).toBeNull();
        expect(failure()).not.toBeNull();
        await act(async () => closed(makeResponse({})));
        await flush();
        expect(hrefs).toHaveLength(1);
      });

      it('the page tells it again when the browser brings it back from its history', async () => {
        await press();
        await act(async () => closed(makeResponse({})));
        await flush(5000);
        expect(screen.queryByTestId('proxy-session-expired-overlay')).toBeNull();
        const back = Object.assign(new Event('pageshow'), { persisted: true });
        await act(async () => { window.dispatchEvent(back); });
        await flush();
        expect(screen.getByTestId('proxy-session-expired-overlay')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Reconnect' })).toBeEnabled();
      });
    });

    it('goes nowhere when the person has left the page meanwhile, and closes the new session too', async () => {
      await openFailed('target_refused');
      let answer!: (res: Response) => void;
      const usual = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url, opts) => (url === '/tunnels' && opts?.method === 'POST'
        ? new Promise<Response>((resolve) => { answer = resolve; }) : usual(url, opts)));
      fireEvent.click(screen.getByTestId(HTTP));
      await flush();
      cleanup();
      await act(async () => answer(makeResponse({ id: 'tunnel-456' })));
      await flush();
      expect(hrefs).toEqual([]);
      expect(calls('/tunnels/tunnel-456', 'DELETE')).toHaveLength(1);
    });

    it.each([['asset-789', '/devices/network/asset-789'], [undefined, null]])(
      'says that the port is not allowed yet, and where to allow it (asset %s)', async (assetId, href) => {
        create = () => makeResponse({ error: 'Target not permitted by allowlist. Add a destination rule first.' }, 403);
        await openFailed('target_refused', {}, { assetId });
        fireEvent.click(screen.getByTestId(HTTP));
        await flush();
        const said = screen.getByTestId('proxy-target-error-action');
        expect(said).toHaveTextContent('Port 80 of this device is not allowed yet.');
        expect(said).not.toHaveTextContent('allowlist');
        expect(said.querySelector('a')?.getAttribute('href') ?? null).toBe(href);
        // Nothing is allowed from here, and the session stays.
        expect(fetchMock.mock.calls.filter(([url]) => /allowlist|proxy-connect/.test(url))).toEqual([]);
        expect(closes()).toHaveLength(0);
        fireEvent.click(screen.getByTestId('proxy-target-error-retry'));
        await flush();
        await loadFrame();
        expect(failure()).not.toBeNull();
        expect(screen.queryByTestId('proxy-target-error-action')).toBeNull();
      });

    it('says why when the new session is refused for another reason, and keeps the choices', async () => {
      create = () => makeResponse({ error: 'Source IP not permitted' }, 403);
      await openFailed('target_refused');
      fireEvent.click(screen.getByTestId(HTTP));
      await flush();
      expect(screen.getByText('Source IP not permitted')).toBeInTheDocument();
      expect(hrefs).toEqual([]);
      expect(screen.getByTestId(HTTP)).not.toHaveAttribute('aria-disabled');
      fireEvent.click(screen.getByTestId('proxy-target-error-retry'));
      await flush();
      expect(screen.queryByText('Source IP not permitted')).toBeNull();
    });
  });

  describe('no ticket for the page', () => {
    const OFFLINE = 'The bridge computer is offline, so the page cannot be opened. Try again when the computer is back online.';

    it('says that the bridge computer is offline, without "Connected", and opens the page once it is back', async () => {
      const working = mint;
      mint = () => makeResponse({ error: 'Remote session access denied', reason: 'device_offline' }, 503);
      await open();
      expect(screen.getByTestId('proxy-open-error')).toHaveTextContent(OFFLINE);
      expect(document.body.textContent).not.toContain('access denied');
      expect(screen.queryByTestId('proxy-status')).toBeNull();
      mint = working;
      fireEvent.click(screen.getByTestId('proxy-open-error-retry'));
      await flush();
      await loadFrame();
      expect(screen.queryByTestId('proxy-open-error')).toBeNull();
      expect(frame()).not.toBeNull();
      expect(screen.getByTestId('proxy-status')).toHaveTextContent('Connected');
    });

    it('shows any other refusal as it came', async () => {
      mint = () => makeResponse({ error: 'Remote session access denied', reason: 'permission_denied' }, 403);
      await open();
      expect(screen.getByTestId('proxy-open-error')).toHaveTextContent('Remote session access denied');
      expect(document.body.textContent).not.toContain(OFFLINE);
      expect(screen.getByTestId('proxy-open-error-retry')).toBeInTheDocument();
    });
  });

  describe('which state is shown', () => {
    it('an untrusted certificate, over a code from before', async () => {
      await openFailed('target_timeout');
      row = { ...row, status: 'failed', errorMessage: 'tls_cert_untrusted' };
      await flush(5000);
      expect(screen.getByText('This device presented an untrusted or self-signed certificate.')).toBeInTheDocument();
      expect(failure()).toBeNull();
    });

    it('a moved agent, over a code from before', async () => {
      await openFailed('target_timeout');
      row = { ...row, status: 'disconnected', errorMessage: 'agent_moved' };
      await flush(5000);
      expect(screen.getByText('Connection interrupted')).toBeInTheDocument();
      expect(failure()).toBeNull();
      expect(frame()).toBeNull();
    });

    it('an idle session, over a code; Reconnect asks the device again', async () => {
      await openFailed('target_timeout');
      row.idleSeconds = 400;
      await flush(5000);
      expect(screen.getByTestId('proxy-session-expired-overlay')).toHaveTextContent('Session expired');
      expect(failure()).toBeNull();
      expect(frame()).toBeNull();
      row.idleSeconds = 0;
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      await flush(5000);
      expect(failure()).toBeNull();
      expect(frame()!.getAttribute('src')).toContain('__bzt=TKT-2');
    });

    it('a closed session, over a code, also when the ended row still holds it', async () => {
      await openFailed('target_timeout');
      fireEvent.click(screen.getByTestId('proxy-close'));
      await flush();
      row = { ...row, status: 'disconnected' };
      await flush(5000);
      expect(screen.getByTestId('proxy-session-expired-overlay')).toHaveTextContent('You closed this session');
      expect(failure()).toBeNull();
      expect(frame()).toBeNull();
      expect(document.body.textContent).not.toContain('target_');
    });

    it('a code on a failed session is not shown as text', async () => {
      row = { ...row, status: 'failed', errorMessage: 'target_timeout' };
      await open();
      expect(screen.getByTestId('proxy-open-error')).toHaveTextContent('Tunnel failed to open');
      expect(document.body.textContent).not.toContain('target_');
      expect(failure()).toBeNull();
    });
  });
});
