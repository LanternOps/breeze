// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { navigateTo } = vi.hoisted(() => ({ navigateTo: vi.fn() }));
vi.mock('./navigation', () => ({ navigateTo }));

import { portalApi } from './api';
import { withBase } from './basePath';
import { safeNextPath } from './nextPath';

/** Where the browser was sent, and what the sign-in page would make of it. */
function signInTarget() {
  expect(navigateTo).toHaveBeenCalledTimes(1);
  const [path, options] = navigateTo.mock.calls[0] as [string, unknown];
  expect(options).toEqual({ replace: true });
  const url = new URL(path, 'https://portal.example.com');
  return { path, next: safeNextPath(url.searchParams.get('next')) };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Invalid or expired session' }), { status: 401 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  navigateTo.mockReset();
  window.history.replaceState({}, '', '/');
});

describe('a 401 in the browser', () => {
  it.each(['/tickets/new', '/tickets/9', '/invoices/abc?paid=1'])('takes %s along to the sign-in page', async (place) => {
    window.history.replaceState({}, '', withBase(place));
    const res = await portalApi.createTicket({ subject: 's', description: 'd' });
    expect(res).toMatchObject({ error: 'Session expired', statusCode: 401 });
    expect(signInTarget().next).toBe(place);
  });

  it.each(['/invoices#page=3', '/tickets?status=open#page=2', '/quotes#page=2', '/devices#q=50%25&page=2'])(
    'takes the part after # along: %s',
    async (place) => {
      window.history.replaceState({}, '', withBase(place));
      await portalApi.getProfile();
      const { path, next } = signInTarget();
      // Built like the path and the query: encoded once, in `next` itself.
      expect(path).toBe(withBase(`/login?next=${encodeURIComponent(place)}`));
      expect(next).toBe(decodeURIComponent(place));
    }
  );

  it('leaves out a part after # that the sign-in page would refuse together with its page', async () => {
    window.history.replaceState({}, '', withBase('/invoices?paid=1#q=two%20words'));
    await portalApi.getProfile();
    expect(signInTarget().next).toBe('/invoices?paid=1');
  });

  it('goes to the plain sign-in page from the landing page', async () => {
    window.history.replaceState({}, '', withBase('/quotes'));
    await portalApi.getProfile();
    expect(signInTarget().path).toBe(withBase('/login'));
  });

  it('never carries a page that is not a signed-in one, whose address can be a secret', async () => {
    window.history.replaceState({}, '', withBase('/invoice/secret-token#autopay-released'));
    await portalApi.getProfile();
    expect(signInTarget().path).toBe('/login');
  });

  it('a late 401 that arrives on the sign-in page leaves it, and its destination, alone', async () => {
    window.history.replaceState({}, '', withBase('/login?next=%2Ftickets%2Fnew'));
    await portalApi.getProfile();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('stays put when the caller handles the 401 itself', async () => {
    window.history.replaceState({}, '', withBase('/tickets/new'));
    await portalApi.getProfile({ redirectOnUnauthorized: false });
    expect(navigateTo).not.toHaveBeenCalled();
  });
});
