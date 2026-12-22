import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { bindCheckoutReturnToBrowser, checkoutReturnFromBoundBrowser } from './checkoutReturnBinding';
import { _resetPortalCookieWarnStateForTests, setPortalSessionCookies } from '../routes/portal/helpers';

// The return cookie follows the portal session cookie's settings, so the two
// behave alike in every deployment the portal supports.
const ENV_KEYS = [
  'NODE_ENV', 'TRUST_PROXY_HEADERS', 'TRUSTED_PROXY_CIDRS',
  'PORTAL_COOKIE_SAME_SITE', 'COOKIE_SAME_SITE', 'PORTAL_COOKIE_FORCE_SECURE', 'COOKIE_FORCE_SECURE',
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.NODE_ENV = 'test';
  _resetPortalCookieWarnStateForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  vi.restoreAllMocks();
});

function app() {
  const a = new Hono();
  // One request sets both cookies, so their attributes can be compared.
  a.post('/pay', (c) => {
    setPortalSessionCookies(c, 'portal-session');
    return c.json({ hash: bindCheckoutReturnToBrowser(c) });
  });
  a.post('/return', async (c) => {
    const { storedHash } = await c.req.json<{ storedHash: string }>();
    return c.json({ bound: checkoutReturnFromBoundBrowser(c, storedHash) });
  });
  return a;
}

type ParsedCookie = { name: string; value: string; attrs: Map<string, string> };
function parse(header: string): ParsedCookie {
  const [pair, ...rest] = header.split(';').map((p) => p.trim());
  const eq = pair!.indexOf('=');
  const attrs = new Map<string, string>();
  for (const part of rest) {
    const i = part.indexOf('=');
    attrs.set((i < 0 ? part : part.slice(0, i)).toLowerCase(), i < 0 ? '' : part.slice(i + 1));
  }
  return { name: pair!.slice(0, eq), value: pair!.slice(eq + 1), attrs };
}

async function pay(url: string, headers: Record<string, string> = {}) {
  const res = await app().request(url, { method: 'POST', headers });
  const cookies = res.headers.getSetCookie().map(parse);
  const session = cookies.find((c) => c.name === 'breeze_portal_session');
  const binding = cookies.find((c) => c.name.endsWith('breeze_checkout_return'));
  expect(session).toBeDefined();
  expect(binding).toBeDefined();
  return { session: session!, binding: binding!, hash: ((await res.json()) as { hash: string }).hash };
}

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const PLANTED = 'a'.repeat(64);

describe('the Checkout return cookie follows the portal session cookie', () => {
  it.each([
    ['plain HTTP, development', 'http://portal.example.test/pay', {}, {}],
    ['HTTPS', 'https://portal.example.test/pay', {}, {}],
    ['production behind a proxy that is not trusted', 'http://portal.example.test/pay',
      { NODE_ENV: 'production' }, { 'x-forwarded-proto': 'https' }],
    ['portal calling the API on another site (SameSite=None)', 'http://portal.example.test/pay',
      { PORTAL_COOKIE_SAME_SITE: 'None' }, {}],
    ['force-secure override', 'http://portal.example.test/pay', { COOKIE_FORCE_SECURE: 'true' }, {}],
    ['SameSite=Strict', 'https://portal.example.test/pay', { COOKIE_SAME_SITE: 'Strict' }, {}],
  ] as const)('%s: same SameSite and Secure as the session cookie', async (_shape, url, env, headers) => {
    Object.assign(process.env, env);
    const { session, binding } = await pay(url, headers);
    expect(binding.attrs.get('samesite')).toBe(session.attrs.get('samesite'));
    expect(binding.attrs.has('secure')).toBe(session.attrs.has('secure'));
    // A Secure return cookie is always the host-only __Host- form.
    expect(binding.name).toBe(binding.attrs.has('secure') ? '__Host-breeze_checkout_return' : 'breeze_checkout_return');
    expect(binding.attrs.get('path')).toBe('/');
    expect(binding.attrs.has('httponly')).toBe(true);
    expect(binding.attrs.has('domain')).toBe(false);
  });

  it('behind a proxy that is not trusted, is never weaker than the session cookie and never adopts a presented value', async () => {
    process.env.NODE_ENV = 'production';
    const { session, binding, hash } = await pay('http://portal.example.test/pay', {
      'x-forwarded-proto': 'https',
      cookie: `breeze_checkout_return=${PLANTED}; __Host-breeze_checkout_return=${'b'.repeat(64)}x`,
    });
    expect(session.attrs.has('secure')).toBe(true);
    expect(binding.attrs.has('secure')).toBe(true);
    expect(binding.name).toBe('__Host-breeze_checkout_return');
    expect(binding.attrs.get('samesite')).toBe(session.attrs.get('samesite'));
    expect(binding.value).toMatch(/^[0-9a-f]{64}$/);
    expect(binding.value).not.toBe(PLANTED);
    expect(hash).toBe(sha256(binding.value));
    expect(hash).not.toBe(sha256(PLANTED));
  });

  it('over plain HTTP, generates a new value even when the browser presents a well-formed one', async () => {
    const { binding, hash } = await pay('http://portal.example.test/pay', { cookie: `breeze_checkout_return=${PLANTED}` });
    expect(binding.name).toBe('breeze_checkout_return');
    expect(binding.value).not.toBe(PLANTED);
    expect(hash).not.toBe(sha256(PLANTED));
  });

  it('with SameSite=None, the return reads the host-only cookie it set', async () => {
    process.env.PORTAL_COOKIE_SAME_SITE = 'None';
    const { binding, hash } = await pay('http://portal.example.test/pay');
    expect(binding.attrs.get('samesite')).toBe('None');
    const res = await app().request('http://portal.example.test/return', {
      method: 'POST', headers: { cookie: `${binding.name}=${binding.value}` }, body: JSON.stringify({ storedHash: hash }),
    });
    expect(((await res.json()) as { bound: boolean }).bound).toBe(true);
    const plain = await app().request('http://portal.example.test/return', {
      method: 'POST', headers: { cookie: `breeze_checkout_return=${binding.value}` }, body: JSON.stringify({ storedHash: hash }),
    });
    expect(((await plain.json()) as { bound: boolean }).bound).toBe(false);
  });
});
