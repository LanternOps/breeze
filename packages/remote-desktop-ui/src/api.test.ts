import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  apiFetch,
  createDesktopWsTicket,
  endDesktopSession,
  exchangeDesktopConnectCode,
  fetchFromAgentOwner,
  slotApiUrl,
} from './api';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('api', () => {
  it('apiFetch joins base URL and path and sets auth headers', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    await apiFetch('https://example.com/base/', '/api/v1/remote/sessions', 'tok', { method: 'GET' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];

    expect(url).toBe('https://example.com/base/api/v1/remote/sessions');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer tok');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('exchangeDesktopConnectCode uses a normalized URL join', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(JSON.stringify({ accessToken: 't', expiresInSeconds: 60 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const resp = await exchangeDesktopConnectCode('https://example.com/base/', 's', 'c');

    expect(resp).toEqual({ accessToken: 't', expiresInSeconds: 60, previewFeatures: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://example.com/base/api/v1/desktop-ws/connect/exchange');
  });

  it('exchangeDesktopConnectCode returns the previewed features the server lists', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ accessToken: 't', expiresInSeconds: 60, previewFeatures: ['remote_multi_monitor'] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));
    const resp = await exchangeDesktopConnectCode('https://example.com', 's', 'c');
    expect(resp?.previewFeatures).toEqual(['remote_multi_monitor']);
  });

  it('exchangeDesktopConnectCode treats a malformed previewFeatures as none', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ accessToken: 't', expiresInSeconds: 60, previewFeatures: 'remote_multi_monitor' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )));
    const resp = await exchangeDesktopConnectCode('https://example.com', 's', 'c');
    expect(resp?.previewFeatures).toEqual([]);
  });
});


// #11931: the viewer's hang-up records operator_ended through the viewer-token
// End route. It must never throw and never hold the hang-up for long.
describe('endDesktopSession', () => {
  const SESSION = '11111111-1111-4111-8111-111111111111';

  function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
    const fetchMock = vi.fn(impl);
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('POSTs the viewer-token End route with the viewer token', async () => {
    const fetchMock = stubFetch(async () => new Response('{}', { status: 200 }));

    await expect(endDesktopSession('https://example.com/base/', 'viewer-tok', SESSION)).resolves.toBe('ended');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://example.com/base/api/v1/desktop-ws/${SESSION}/viewer/end`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer viewer-tok');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('asks for keepalive only when told to', async () => {
    const fetchMock = stubFetch(async () => new Response('{}', { status: 200 }));
    await endDesktopSession('https://example.com', 't', SESSION);
    await endDesktopSession('https://example.com', 't', SESSION, undefined, { keepalive: true });
    expect('keepalive' in fetchMock.mock.calls[0][1]!).toBe(false);
    expect(fetchMock.mock.calls[1][1]!.keepalive).toBe(true);
  });

  it('treats 400 (already ended) as done', async () => {
    stubFetch(async () => new Response('{"error":"Session is already ended"}', { status: 400 }));
    await expect(endDesktopSession('https://example.com', 't', SESSION)).resolves.toBe('already_ended');
  });

  it('reports other statuses as failed without throwing', async () => {
    stubFetch(async () => new Response('{}', { status: 401 }));
    await expect(endDesktopSession('https://example.com', 't', SESSION)).resolves.toBe('failed');
  });

  it('reports a network error as failed without throwing', async () => {
    stubFetch(async () => { throw new TypeError('Failed to fetch'); });
    await expect(endDesktopSession('https://example.com', 't', SESSION)).resolves.toBe('failed');
  });

  it('gives up after the timeout so a slow API never holds the hang-up', async () => {
    vi.useFakeTimers();
    stubFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));

    const result = endDesktopSession('https://example.com', 't', SESSION, 1500);
    await vi.advanceTimersByTimeAsync(1500);

    await expect(result).resolves.toBe('failed');
  });
});

describe('slotApiUrl', () => {
  it('adds the slot prefix to the path of the base url', () => {
    expect(slotApiUrl('https://example.com', '/i/api-2')).toBe('https://example.com/i/api-2');
    expect(slotApiUrl('https://example.com/base/', '/i/api-2')).toBe('https://example.com/base/i/api-2');
    expect(slotApiUrl('https://example.com/base', '/i/a')).toBe('https://example.com/base/i/a');
  });

  it('returns the same string when there is no slot url', () => {
    const base = 'https://example.com/base/';
    expect(slotApiUrl(base, undefined)).toBe(base);
    expect(slotApiUrl(base, null)).toBe(base);
    expect(slotApiUrl(base, 42)).toBe(base);
    expect(slotApiUrl(base, '')).toBe(base);
  });

  it.each([
    '//evil.example',
    'https://evil.example',
    '/i/a/b',
    '/i/API',
    '/i/../x',
    '/i/',
    '/i/-a',
    '/i/a-',
    '/i/a b',
    '/i/api-2?x=1',
    '/i/api-2#x',
    '/x/api-2',
    `/i/${'a'.repeat(33)}`,
    ' /i/api-2',
  ])('ignores the malformed slot url %s', (bad) => {
    const base = 'https://example.com/base';
    expect(slotApiUrl(base, bad)).toBe(base);
  });

  it('accepts the longest slot name', () => {
    expect(slotApiUrl('https://example.com', `/i/${'a'.repeat(32)}`)).toBe(`https://example.com/i/${'a'.repeat(32)}`);
  });
});

describe('fetchFromAgentOwner', () => {
  const OTHER = { error: 'Agent is on another process', code: 'AGENT_ON_OTHER_SLOT', retryable: true, slotUrl: '/i/api-2' };
  const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

  it('returns a non-409 answer untouched and sends once', async () => {
    const res = json({ ok: true }, 200);
    const send = vi.fn(async (_u: string) => res);
    const out = await fetchFromAgentOwner('https://example.com', send);
    expect(out.response).toBe(res);
    expect(out.apiUrl).toBe('https://example.com');
    expect(send.mock.calls).toEqual([['https://example.com']]);
  });

  it('repeats the request once under the slot and returns that answer', async () => {
    const second = json({ ok: true }, 200);
    const send = vi.fn(async (u: string) => (u === 'https://example.com/base' ? json(OTHER, 409) : second));
    const out = await fetchFromAgentOwner('https://example.com/base', send);
    expect(out.response).toBe(second);
    expect(out.apiUrl).toBe('https://example.com/base/i/api-2');
    expect(send.mock.calls).toEqual([['https://example.com/base'], ['https://example.com/base/i/api-2']]);
  });

  it('follows only once: a second slot answer is returned as is', async () => {
    const send = vi.fn(async (_u: string) => json({ ...OTHER, slotUrl: '/i/api-3' }, 409));
    const out = await fetchFromAgentOwner('https://example.com', send);
    expect(send.mock.calls).toEqual([['https://example.com'], ['https://example.com/i/api-3']]);
    expect(out.apiUrl).toBe('https://example.com/i/api-3');
    expect(out.response.status).toBe(409);
  });

  it('does not repeat other 409 answers and leaves their body unread', async () => {
    const res = json({ error: 'relay required', code: 'RELAY_REQUIRED', slotUrl: '/i/api-2' }, 409);
    const send = vi.fn(async (_u: string) => res);
    const out = await fetchFromAgentOwner('https://example.com', send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(out.response).toBe(res);
    expect(out.apiUrl).toBe('https://example.com');
    expect(out.response.bodyUsed).toBe(false);
  });

  it('does not repeat a 409 whose body is not JSON', async () => {
    const res = new Response('conflict', { status: 409 });
    const send = vi.fn(async (_u: string) => res);
    const out = await fetchFromAgentOwner('https://example.com', send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await out.response.text()).toBe('conflict');
  });

  it.each(['//evil.example', 'https://evil.example', '/i/a/b', '/i/API', '/i/../x'])(
    'does not repeat the request for the hostile slot url %s',
    async (bad) => {
      const res = json({ ...OTHER, slotUrl: bad }, 409);
      const send = vi.fn(async (_u: string) => res);
      const out = await fetchFromAgentOwner('https://example.com', send);
      expect(send).toHaveBeenCalledTimes(1);
      expect(out.apiUrl).toBe('https://example.com');
      expect(out.response).toBe(res);
    },
  );

  it('does not repeat an AGENT_ON_OTHER_SLOT answer without a slot url', async () => {
    const send = vi.fn(async (_u: string) => json({ code: 'AGENT_ON_OTHER_SLOT' }, 409));
    await fetchFromAgentOwner('https://example.com', send);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('createDesktopWsTicket', () => {
  const stub = (body: unknown, ok = true) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status: ok ? 200 : 500 }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('without a slot url returns the ticket with the same api url and one request', async () => {
    const fetchMock = stub({ ticket: 't-1' });
    await expect(createDesktopWsTicket('https://example.com/base', 'tok', 'sess')).resolves.toEqual({
      ticket: 't-1',
      apiUrl: 'https://example.com/base',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://example.com/base/api/v1/desktop-ws/sess/viewer/ws-ticket');
    expect(init).toEqual({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
    });
  });

  it('carries the slot of the answer', async () => {
    stub({ ticket: 't-2', slotUrl: '/i/api-2' });
    await expect(createDesktopWsTicket('https://example.com', 'tok', 'sess')).resolves.toEqual({
      ticket: 't-2',
      apiUrl: 'https://example.com/i/api-2',
    });
  });

  it('ignores a malformed slot of the answer', async () => {
    stub({ ticket: 't-3', slotUrl: 'https://evil.example' });
    await expect(createDesktopWsTicket('https://example.com', 'tok', 'sess')).resolves.toEqual({
      ticket: 't-3',
      apiUrl: 'https://example.com',
    });
  });

  it('returns null when the answer is refused or has no ticket', async () => {
    stub({}, false);
    await expect(createDesktopWsTicket('https://example.com', 'tok', 'sess')).resolves.toBeNull();
    stub({ slotUrl: '/i/api-2' });
    await expect(createDesktopWsTicket('https://example.com', 'tok', 'sess')).resolves.toBeNull();
  });
});
