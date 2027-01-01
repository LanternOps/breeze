/** Answers of a mocked `fetchWithAuth` for the tests of failed reads. */
import { act } from '@testing-library/react';
import type { Mock } from 'vitest';

export const answer = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** The two faults every read must survive. */
export const FAULTS: ReadonlyArray<[string, Handler]> = [
  ['a 500', () => answer({}, 500)],
  ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
];
export const refuse: Handler = () => answer({ error: 'Forbidden' }, 403);

/**
 * Serves by the first route whose prefix fits the URL. `routes` is read at each
 * request, so a test can repair one before it presses Retry.
 */
export function serve(mock: Mock, routes: Record<string, Handler>): void {
  mock.mockReset();
  mock.mockImplementation(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const prefix = Object.keys(routes).find((key) => url.startsWith(key));
    return prefix ? routes[prefix]!(url, init) : answer({ data: [] });
  });
}

/** How often a URL with this prefix was read (not written). */
export const reads = (mock: Mock, prefix: string): number =>
  mock.mock.calls.filter(([url, init]) => String(url).startsWith(prefix) && ((init as RequestInit | undefined)?.method ?? 'GET') === 'GET').length;

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Lets every pending answer arrive, so that the absence of a text is an observation. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

/** Follows a link on the page that is open. */
export function follow(hash: string): void {
  act(() => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}
