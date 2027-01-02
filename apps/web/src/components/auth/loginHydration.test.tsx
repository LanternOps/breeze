import '@/lib/i18n';
import { act } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReactElement } from 'react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../lib/loginContext', () => ({ getLoginContext: vi.fn(async () => ({ branding: null, partnerSso: null })) }));

import AuthPanelBranding from './AuthPanelBranding';
import LoginPage from './LoginPage';

// The two islands of /login: the server writes the page, the browser takes it
// over. What they write must be the same, or React throws the server's part away.
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Renders on the server at one moment of its clock, takes over in a browser at another. */
async function takeOver(page: ReactElement, serverClock: Date, browserClock: Date) {
  const errors: unknown[] = [];
  const logged = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args); });
  const host = document.createElement('div');
  document.body.append(host);
  vi.useFakeTimers({ toFake: ['Date'], now: serverClock });
  // No `window` on the server, so that a branch on it is taken the server's way.
  const browserWindow = globalThis.window;
  // @ts-expect-error the server has none
  delete globalThis.window;
  try {
    host.innerHTML = renderToString(page);
  } finally {
    globalThis.window = browserWindow;
  }
  const sent = host.textContent;
  vi.setSystemTime(browserClock);
  await act(async () => { root = hydrateRoot(host, page, { onRecoverableError: (e) => errors.push(e) }); });
  logged.mockRestore();
  return { host, sent, errors };
}

// Local calendar parts: the year the page reads on each side, whatever zone the test runs in.
const NEW_YEAR = new Date(2027, 0, 1, 3);
const STILL_OLD_YEAR = new Date(2026, 11, 31, 20);

it.each([
  ['the stock panel', null],
  ['the panel of a partner', { logoUrl: 'https://example.com/logo.png', accentColor: '#112233', headline: 'Example IT' }],
  ['the panel the server could not look up', undefined],
])('takes over %s without an error when the browser is still in the old year', async (_name, branding) => {
  const { host, sent, errors } = await takeOver(
    <AuthPanelBranding tagline="t" year={2027} ssrBranding={branding} />, NEW_YEAR, STILL_OLD_YEAR);
  expect(errors).toEqual([]);
  expect(sent).toContain('2027');
  expect(host.textContent).toBe(sent);
});

it('takes over the sign-in island, which waits for its first check, without an error', async () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  const { host, errors } = await takeOver(<LoginPage />, NEW_YEAR, STILL_OLD_YEAR);
  expect(host.querySelector('[data-testid="login-cf-access-check"]')).not.toBeNull();
  expect(errors).toEqual([]);
});

it('the page gives the panel its year from the server', () => {
  const layout = readFileSync(resolve(__dirname, '../../layouts/AuthShellBranded.astro'), 'utf8');
  expect(layout).toMatch(/<AuthPanelBranding[^>]*\byear=\{/);
});
