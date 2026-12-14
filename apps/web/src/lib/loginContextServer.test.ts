import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// loadLoginContextForSsr keeps a per-process cache and back-off in module
// scope, so each test takes a fresh module instance.

function jsonResponse(body: unknown, init: { status?: number; cacheControl?: string } = {}) {
  const status = init.status ?? 200;
  return new Response(JSON.stringify(body), {
    status,
    headers: init.cacheControl ? { 'cache-control': init.cacheControl } : {},
  });
}

const BRANDED = {
  branding: { logoUrl: 'https://x/logo.png', accentColor: '#112233', headline: 'Acme IT' },
  partnerSso: null,
};

async function load() {
  return import('./loginContextServer');
}

describe('resolveServerApiBase', () => {
  it('prefers INTERNAL_API_URL, then API_URL, trimming trailing slashes', async () => {
    const { resolveServerApiBase } = await load();
    expect(resolveServerApiBase({ INTERNAL_API_URL: 'http://api:3001/', API_URL: 'http://other:1' }, false))
      .toBe('http://api:3001');
    expect(resolveServerApiBase({ API_URL: 'http://api:3001' }, false)).toBe('http://api:3001');
  });

  it('never falls back to PUBLIC_API_URL (a hairpin through the public edge)', async () => {
    const { resolveServerApiBase } = await load();
    expect(resolveServerApiBase({ PUBLIC_API_URL: 'https://rmm.example.com' }, false)).toBeNull();
  });

  it('uses the dev proxy default only in dev', async () => {
    const { resolveServerApiBase } = await load();
    expect(resolveServerApiBase({}, true)).toBe('http://localhost:3001');
    expect(resolveServerApiBase({}, false)).toBeNull();
  });

  it('rejects a non-http(s) value', async () => {
    const { resolveServerApiBase } = await load();
    expect(resolveServerApiBase({ INTERNAL_API_URL: 'file:///etc/passwd' }, false)).toBeNull();
  });
});

describe('loadLoginContextForSsr', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn());
    vi.stubEnv('INTERNAL_API_URL', 'http://api:3001');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('fetches the singleton context from the internal API and returns it', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(BRANDED, { cacheControl: 'public, max-age=60' }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr()).toEqual(BRANDED);
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toBe('http://api:3001/api/v1/auth/login-context');
  });

  it('fetches the slug-scoped context, URL-encoding the slug', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(BRANDED, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr('acme msp/x')).toEqual(BRANDED);
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0]))
      .toBe('http://api:3001/api/v1/auth/login-context/partner/acme%20msp%2Fx');
  });

  // The API's internal-hop exemption (#9700) requires the request to carry no
  // client-IP header; forwarding one would get the SSR call rejected under
  // FORCE_HTTPS. It must also never carry the visitor's cookies.
  it('sends no forwarded client-IP headers and no cookies', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(BRANDED, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr } = await load();
    await loadLoginContextForSsr('acme');

    const init = vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit | undefined;
    const headers = new Headers(init?.headers);
    for (const name of ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'cookie']) {
      expect(headers.has(name)).toBe(false);
    }
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('bounds the lookup with the short SSR timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    vi.mocked(fetch).mockResolvedValue(jsonResponse(BRANDED, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr, SSR_LOGIN_CONTEXT_TIMEOUT_MS } = await load();
    await loadLoginContextForSsr('acme');

    expect(SSR_LOGIN_CONTEXT_TIMEOUT_MS).toBeLessThanOrEqual(2000);
    expect(timeoutSpy).toHaveBeenCalledWith(SSR_LOGIN_CONTEXT_TIMEOUT_MS);
    const init = vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal).toBe(timeoutSpy.mock.results[0]?.value);
  });

  it('caches the singleton answer for the max-age the API sent, then refetches', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const refreshed = { branding: { ...BRANDED.branding, headline: 'Acme IT v2' }, partnerSso: null };
    vi.mocked(fetch)
      .mockImplementationOnce(async () => jsonResponse(BRANDED, { cacheControl: 'public, max-age=60' }))
      .mockImplementationOnce(async () => jsonResponse(refreshed, { cacheControl: 'public, max-age=60' }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr()).toEqual(BRANDED);
    expect(await loadLoginContextForSsr()).toEqual(BRANDED);
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 61_000);
    expect(await loadLoginContextForSsr()).toEqual(refreshed);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('caps a long max-age', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(fetch).mockImplementation(async () => jsonResponse(BRANDED, { cacheControl: 'public, max-age=86400' }));
    const { loadLoginContextForSsr, MAX_CACHE_TTL_MS } = await load();

    await loadLoginContextForSsr();
    vi.setSystemTime(Date.now() + MAX_CACHE_TTL_MS + 1);
    await loadLoginContextForSsr();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not cache a singleton answer with no max-age', async () => {
    vi.mocked(fetch).mockImplementation(async () => jsonResponse(BRANDED));
    const { loadLoginContextForSsr } = await load();

    await loadLoginContextForSsr();
    await loadLoginContextForSsr();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  // Tenant isolation: the module-level cache holds only the instance-wide
  // singleton answer. A partner's /login/<slug> must never be served it, and
  // a slug answer must never become the singleton answer.
  it('never serves the cached singleton answer to a slug lookup, or the reverse', async () => {
    const slugCtx = { branding: { logoUrl: null, accentColor: '#445566', headline: 'Other MSP' }, partnerSso: null };
    vi.mocked(fetch).mockImplementation(async (input) =>
      String(input).includes('/partner/')
        ? jsonResponse(slugCtx, { cacheControl: 'no-store' })
        : jsonResponse(BRANDED, { cacheControl: 'public, max-age=60' })
    );
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr()).toEqual(BRANDED);
    expect(await loadLoginContextForSsr('other')).toEqual(slugCtx);
    expect(await loadLoginContextForSsr()).toEqual(BRANDED);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent lookups: one fetch per singleton and per slug', async () => {
    vi.mocked(fetch).mockImplementation(async (input) =>
      jsonResponse(BRANDED, { cacheControl: String(input).includes('/partner/') ? 'no-store' : 'public, max-age=60' })
    );
    const { loadLoginContextForSsr } = await load();

    const results = await Promise.all([
      loadLoginContextForSsr(),
      loadLoginContextForSsr(),
      loadLoginContextForSsr('acme'),
      loadLoginContextForSsr('acme'),
      loadLoginContextForSsr('other'),
    ]);
    expect(results.every((r) => r?.branding?.headline === 'Acme IT')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);

    // In-flight entries are released once settled: the no-store slug asks again.
    await loadLoginContextForSsr('acme');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('does not cache a no-store answer (the slug route, or a degraded singleton)', async () => {
    vi.mocked(fetch).mockImplementation(async () => jsonResponse(BRANDED, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr } = await load();

    await loadLoginContextForSsr('acme');
    await loadLoginContextForSsr('acme');
    await loadLoginContextForSsr();
    await loadLoginContextForSsr();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each([429, 500, 503])('returns null on a %i and backs off that route', async (status) => {
    vi.mocked(fetch).mockImplementation(async () => jsonResponse({ error: 'x' }, { status }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr()).toBeNull();
    expect(await loadLoginContextForSsr()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`answered ${status}`));
  });

  // A 400 is about the one request (e.g. a slug longer than the API accepts).
  // It must not let any visitor switch SSR branding off for every partner.
  it('returns null on a 400 without backing off or logging', async () => {
    vi.mocked(fetch)
      .mockImplementationOnce(async () => jsonResponse({ error: 'bad slug' }, { status: 400 }))
      .mockImplementation(async () => jsonResponse(BRANDED, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr('x'.repeat(101))).toBeNull();
    expect(await loadLoginContextForSsr('acme')).toEqual(BRANDED);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('backs off the slug and singleton routes independently', async () => {
    vi.mocked(fetch).mockImplementation(async (input) =>
      String(input).includes('/partner/')
        ? jsonResponse({ error: 'x' }, { status: 429 })
        : jsonResponse(BRANDED, { cacheControl: 'no-store' })
    );
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr('acme')).toBeNull();
    expect(await loadLoginContextForSsr()).toEqual(BRANDED);
  });

  it.each([
    ['an empty object', {}],
    ['an unrelated object', { ok: true }],
    ['null', null],
    ['an array', []],
  ])('treats a 200 with %s as a failure, not as "no branding"', async (_label, body) => {
    vi.mocked(fetch).mockImplementation(async () => jsonResponse(body, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr('acme')).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('without a login context'));
  });

  it('treats a 200 with an unparseable body as a failure', async () => {
    vi.mocked(fetch).mockImplementation(async () => new Response('<html>', { status: 200 }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr()).toBeNull();
  });

  it('returns null (client fallback) when the fetch throws or times out', async () => {
    vi.mocked(fetch).mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr('acme')).toBeNull();
  });

  it('returns null without fetching when no server-side API base is configured', async () => {
    vi.stubEnv('INTERNAL_API_URL', '');
    vi.stubEnv('API_URL', '');
    vi.stubEnv('DEV', false);
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr()).toBeNull();
    expect(await loadLoginContextForSsr('acme')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    // A missing internal API URL brings the flash back; say so, once.
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('INTERNAL_API_URL'));
  });

  // A down or slow API must not cost every login page the full timeout:
  // after a failure, SSR skips the lookup for a while and the page renders at
  // once with the client-side lookup.
  it('backs off after a failure, then tries again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(fetch)
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(jsonResponse(BRANDED, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr, SSR_FAILURE_BACKOFF_MS } = await load();

    expect(await loadLoginContextForSsr('acme')).toBeNull();
    expect(await loadLoginContextForSsr('acme')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + SSR_FAILURE_BACKOFF_MS + 1);
    expect(await loadLoginContextForSsr('acme')).toEqual(BRANDED);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('coalesces a missing partnerSso to null', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ branding: null }, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr()).toEqual({ branding: null, partnerSso: null });
  });
});
