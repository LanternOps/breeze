import { describe, expect, it, vi } from 'vitest';

const { safeFetch } = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('../urlSafety', () => ({ safeFetch }));

import { checkTenantHost, createGuardedFetch, hostAllowed, validateVendorUrl } from './guardedFetch';
import { EMSISOFT_HOST_ALLOWLIST } from './emsisoft/client';
import { SOPHOS_HOST_ALLOWLIST, SOPHOS_TENANT_ORIGIN } from './sophos/client';

const GZ = ['.gravityzone.bitdefender.com'];

describe('validateVendorUrl (Review Focus 4)', () => {
  it.each([
    ['https://cloud.gravityzone.bitdefender.com/api', true],
    ['https://cloudrbx.ovh.gravityzone.bitdefender.com/api', true],
    ['http://cloud.gravityzone.bitdefender.com/api', false],
    ['https://cloud.gravityzone.bitdefender.com.evil.example/api', false],
    ['https://evil.example/api?x=.gravityzone.bitdefender.com', false],
    ['https://gravityzone.bitdefender.com.attacker.io/api', false],
    ['https://gravityzone.bitdefender.com/api', false],
    [`https://user:pw${'@'}cloud.gravityzone.bitdefender.com/api`, false],
    ['https://cloud.gravityzone.bitdefender.com/other', false],
    ['https://127.0.0.1/api', false],
    ['https://169.254.169.254/api', false],
    ['not a url', false],
  ])('validateVendorUrl(%s) ok=%s', (url, ok) => {
    expect(validateVendorUrl(url, GZ, { pathPrefix: '/api' }).ok).toBe(ok);
  });

  it('a bare allowlist entry is an exact host, not a suffix', () => {
    expect(hostAllowed('id.sophos.com', ['id.sophos.com'])).toBe(true);
    expect(hostAllowed('xid.sophos.com', ['id.sophos.com'])).toBe(false);
    expect(hostAllowed('CLOUD.GravityZone.Bitdefender.com.', GZ)).toBe(true);
  });
});

describe('createGuardedFetch', () => {
  it('refuses every disallowed URL before calling the fetch implementation', async () => {
    const fetchImpl = vi.fn();
    const f = createGuardedFetch(GZ, { fetchImpl: fetchImpl as never });
    for (const url of [
      'https://example.com/api/v1.0/jsonrpc/network',
      'https://evil.example/?x=.gravityzone.bitdefender.com',
      'https://cloud.gravityzone.bitdefender.com.evil.example/api',
      'http://cloud.gravityzone.bitdefender.com/api',
    ]) {
      await expect(f(url, { method: 'POST', headers: {} })).rejects.toMatchObject({
        code: 'host_not_allowed',
        scope: 'connection',
        reauth: false,
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('delegates an allowed URL with a body-size cap and timeout', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      status: 200,
      headers: new Headers(),
      text: async () => '{}',
    });
    const f = createGuardedFetch(GZ, { fetchImpl: fetchImpl as never, maxBytes: 1234 });
    const res = await f('https://cloud.gravityzone.bitdefender.com/api/v1.0/jsonrpc/network', {
      method: 'POST',
      headers: { a: 'b' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{}');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ method: 'POST', maxBytes: 1234, timeoutMs: 30_000, body: '{}' });
  });

  it('passes an overall deadlineMs through only when the caller sets one (#12788)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ status: 200, headers: new Headers(), text: async () => '{}' });
    const f = createGuardedFetch(GZ, { fetchImpl: fetchImpl as never });
    const url = 'https://cloud.gravityzone.bitdefender.com/api/v1.0/jsonrpc/network';
    await f(url, { method: 'POST', headers: {}, body: '{}', deadlineMs: 12_000 });
    await f(url, { method: 'POST', headers: {}, body: '{}' });
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ deadlineMs: 12_000 });
    expect(fetchImpl.mock.calls[1]![1]).not.toHaveProperty('deadlineMs');
  });

  it('defaults to safeFetch: one call with the allowed URL and a maxBytes cap', async () => {
    safeFetch.mockReset();
    safeFetch.mockResolvedValue({ status: 200, headers: new Headers(), text: async () => 'ok' });
    const f = createGuardedFetch(GZ);
    const res = await f('https://cloud.gravityzone.bitdefender.com/api/v1.0/jsonrpc/network', { method: 'POST', headers: {}, body: '{}' });
    expect(await res.text()).toBe('ok');
    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(safeFetch.mock.calls[0]![0]).toBe('https://cloud.gravityzone.bitdefender.com/api/v1.0/jsonrpc/network');
    expect(safeFetch.mock.calls[0]![1]).toMatchObject({ maxBytes: expect.any(Number) });
  });

  it('a safeFetch rejection propagates', async () => {
    safeFetch.mockReset();
    safeFetch.mockRejectedValue(new Error('dns refused'));
    const f = createGuardedFetch(GZ);
    await expect(f('https://cloud.gravityzone.bitdefender.com/api/x', { method: 'POST', headers: {} })).rejects.toThrow('dns refused');
  });
});

describe('Emsisoft host allowlist (exact host, no leading dot)', () => {
  it.each([
    ['api.emsisoft.com', true],
    ['xapi.emsisoft.com', false],
    ['api.emsisoft.com.evil.test', false],
    ['emsisoft.com', false],
  ])('hostAllowed(%s) -> %s', (host, ok) => {
    expect(hostAllowed(host, EMSISOFT_HOST_ALLOWLIST)).toBe(ok);
  });
});

describe('Sophos hosts (#8169)', () => {
  it.each([
    ['id.sophos.com', true],
    ['xid.sophos.com', false],
    ['api.central.sophos.com', true],
    ['api-eu01.central.sophos.com', true],
    ['central.sophos.com', false],
    ['api-eu01.central.sophos.com.evil.test', false],
    ['sophos.com', false],
  ])('hostAllowed(%s) -> %s', (host, ok) => {
    expect(hostAllowed(host, SOPHOS_HOST_ALLOWLIST)).toBe(ok);
  });

  it.each([
    ['https://api-us03.central.sophos.com', true],
    ['https://api-eu01.central.sophos.com', true],
    ['https://api.central.sophos.com', false],
    ['https://id.sophos.com', false],
    ['https://api-eu01.central.sophos.com/', false],
    ['https://api-eu01.central.sophos.com/endpoint', false],
    ['http://api-eu01.central.sophos.com', false],
    ['https://API-EU01.central.sophos.com', false],
    ['HTTPS://api-eu01.central.sophos.com', false],
    ['https://api-eu01.central.sophos.com:8443', false],
    ['https://api-eu01.central.sophos.com.evil.test', false],
    ['https://evil.test/https://api-eu01.central.sophos.com', false],
    [`https://user${'@'}api-eu01.central.sophos.com`, false],
    ['https://api-eu01.central.sophos.com\n', false],
    ['https://192.0.2.1', false],
  ])('SOPHOS_TENANT_ORIGIN %j -> %s', (origin, ok) => {
    expect(SOPHOS_TENANT_ORIGIN.test(origin)).toBe(ok);
  });
});

describe('checkTenantHost (#8169)', () => {
  const allow = ['.example.test'];
  it('passes an allowed host through unchanged and treats "no host" as fine', () => {
    expect(checkTenantHost('https://api-1.example.test', allow)).toEqual({ ok: true, apiHost: 'https://api-1.example.test' });
    expect(checkTenantHost(null, allow)).toEqual({ ok: true, apiHost: null });
    expect(checkTenantHost('', allow)).toEqual({ ok: true, apiHost: null });
  });
  it.each(['http://api-1.example.test', 'https://api-1.example.test.evil.example', 'https://127.0.0.1', 'not a url'])(
    'refuses %s without repeating it (the vendor chose the text)', (raw) => {
      const r = checkTenantHost(raw, allow);
      expect(r).toEqual({ ok: false, error: expect.stringMatching(/^api_host rejected: /) });
      expect(JSON.stringify(r)).not.toContain(raw);
    });
});
