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

  it('caches the singleton answer for the max-age the API sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(fetch).mockResolvedValue(jsonResponse(BRANDED, { cacheControl: 'public, max-age=60' }));
    const { loadLoginContextForSsr } = await load();

    await loadLoginContextForSsr();
    await loadLoginContextForSsr();
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 61_000);
    await loadLoginContextForSsr();
    expect(fetch).toHaveBeenCalledTimes(2);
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

  it('returns null (client fallback) on a non-ok answer such as a 429', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ error: 'Too many requests' }, { status: 429 }));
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
    expect(fetch).not.toHaveBeenCalled();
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

  it('coalesces missing body fields to null', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({}, { cacheControl: 'no-store' }));
    const { loadLoginContextForSsr } = await load();

    expect(await loadLoginContextForSsr()).toEqual({ branding: null, partnerSso: null });
  });
});
