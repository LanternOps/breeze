import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EdrProviderRequestError, type GuardedFetch } from '../../types';

/** Synthetic Sophos Central at the fetch layer. No test ever reaches a real host. */
export const FAKE_CREDS = { clientId: 'fake-client-id-0000', clientSecret: 'fake-client-secret-0000' };
export const FAKE_TOKEN = 'eyJ.fake.token';
export const PARTNER_ID = '00000000-0000-4000-8000-000000000001';
export const TENANT_A = '00000000-0000-4000-8000-0000000000a1';
export const TENANT_B = '00000000-0000-4000-8000-0000000000a2';
export const HOST_A = 'https://api-eu01.central.sophos.com';
export const HOST_B = 'https://api-us03.central.sophos.com';
export const GLOBAL = 'https://api.central.sophos.com';
export const TOKEN_ROUTE = 'POST https://id.sophos.com/api/v2/oauth2/token';
export const uid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const fixtureText = (name: string): string => readFileSync(join(__dirname, name), 'utf8');
export const fixture = (name: string): any => JSON.parse(fixtureText(name));

export interface FakeCall { method: string; url: URL; headers: Record<string, string>; body?: string; timeoutMs?: number; deadlineMs?: number }
export type FakeReply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;
export type FakeRoute = FakeReply | FakeReply[] | ((call: FakeCall, n: number) => FakeReply | Promise<FakeReply>);

export function fakeSophos(routes: Record<string, FakeRoute> = {}) {
  const calls: FakeCall[] = [];
  const counts = new Map<string, number>();
  const all: Record<string, FakeRoute> = { [TOKEN_ROUTE]: { body: fixture('token.json') }, ...routes };
  const fetch: GuardedFetch = async (raw, init) => {
    const url = new URL(raw);
    const call: FakeCall = { method: init.method, url, headers: init.headers, body: init.body, timeoutMs: init.timeoutMs, deadlineMs: init.deadlineMs };
    calls.push(call);
    const key = `${init.method} ${url.origin}${url.pathname}`;
    const route = all[key];
    // Typed so the client rethrows it: a test that forgets a route must not look like a flaky vendor.
    if (!route) throw new EdrProviderRequestError(`unrouted ${key}`, { code: 'unrouted', reauth: false, scope: 'connection' });
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    const r = typeof route === 'function' ? await route(call, n) : Array.isArray(route) ? route[Math.min(n, route.length - 1)]! : route;
    if (r instanceof Error) throw r;
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {});
    return { status: r.status ?? 200, headers: new Headers(r.headers), text: async () => text };
  };
  const to = (key: string) => calls.filter((c) => `${c.method} ${c.url.origin}${c.url.pathname}` === key);
  return { fetch, calls, routes: all, to, api: () => calls.filter((c) => c.url.hostname !== 'id.sophos.com') };
}

export const page = (items: unknown[], nextKey?: string, extra: Record<string, unknown> = {}) =>
  ({ body: { items, pages: { size: items.length, maxSize: 100, ...(nextKey ? { nextKey } : {}), ...extra } } });
