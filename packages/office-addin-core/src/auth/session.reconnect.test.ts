/** A silent try that failed for lack of a connection is not a refusal: it goes on by itself. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetSessionForTests,
  getSessionToken,
  onSessionEvent,
  ReconnectingError,
  reExchange,
  signOut,
  type SessionEvent,
} from './session';
import type { EntraTokenDeps } from './entraToken';

const KEY = 'breeze-office-addin-session-v2';
const ANNA = { id: 'u-1', email: 'anna@example.com', name: 'Anna' };
const OK = { accessToken: 'new', expiresInSeconds: 3600, user: ANNA, org: { id: 'o-1' } };
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

let events: SessionEvent[];
let stop: () => void;
let answer: (url: string) => Response | Promise<Response>;
let token: () => Promise<string>;
const exchanges = () => fetchImpl.mock.calls.filter(([url]) => String(url).includes('/auth/exchange')).length;
const fetchImpl = vi.fn(async (url: string) => answer(String(url)));
const deps = () => ({
  entra: { getSsoToken: () => token(), getMsalToken: () => token() } satisfies EntraTokenDeps,
  fetchImpl: fetchImpl as unknown as typeof fetch,
});
const tryOnce = (opts?: { early?: boolean }) => reExchange(deps(), opts).catch((e: unknown) => e);
const types = () => events.map((e) => e.type);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  __resetSessionForTests();
  sessionStorage.clear();
  sessionStorage.setItem(
    KEY,
    JSON.stringify({ v: 2, persona: 'client', sessionToken: 'old', expiresAt: Date.now() - 1, user: ANNA, org: { id: 'o-1' }, branding: null }),
  );
  fetchImpl.mockClear();
  token = async () => 'entra';
  events = [];
  stop = onSessionEvent((e) => events.push(e));
});
afterEach(() => {
  stop();
  __resetSessionForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('no answer that refuses: no sign-in screen, and it tries again by itself', () => {
  it.each([
    ['no network', () => offline()],
    ['429', () => json(429, { error: 'rate_limited' })],
    ['503', () => json(503, { error: 'service_unavailable' })],
    ['502 from a proxy', () => new Response('<html>', { status: 502 })],
    ['200 that is not from Breeze', () => new Response('<html>', { status: 200 })],
  ])('%s', async (_name, respond) => {
    answer = respond;
    expect(await tryOnce()).toBeInstanceOf(ReconnectingError);
    expect(types()).toEqual(['reconnecting']);
    answer = () => json(200, OK);
    await wait(600_000);
    expect(types()).toEqual(['reconnecting', 'signed_in']);
    expect(getSessionToken()).toBe('new');
  });

  it('Office cannot sign in because the network is not there yet', async () => {
    token = () => Promise.reject({ code: 13001 });
    answer = offline;
    expect(await tryOnce()).toBeInstanceOf(ReconnectingError);
    token = async () => 'entra';
    answer = () => json(200, OK);
    await wait(5_000);
    expect(types()).toEqual(['reconnecting', 'signed_in']);
  });

  it('the network comes back while it asks: Microsoft is asked again before the screen comes', async () => {
    let asked = 0;
    token = async () => (++asked === 1 ? Promise.reject({ code: 13001 }) : 'entra');
    answer = () => json(200, OK);
    await tryOnce();
    expect(types()).toEqual(['signed_in']);
  });

  it.each(['network_error', 'no_network_connectivity', 'post_request_failed', 'timed_out'])(
    'Microsoft cannot be reached: %s',
    async (errorCode) => {
      token = () => Promise.reject(Object.assign(new Error('x'), { errorCode }));
      answer = () => json(200, {});
      await tryOnce();
      expect(types()).toEqual(['reconnecting']);
    },
  );

  it('an Office that never answers does not stop it', async () => {
    token = () => new Promise(() => {});
    answer = () => json(200, OK);
    const pending = tryOnce();
    await wait(45_000);
    expect(await pending).toBeInstanceOf(ReconnectingError);
    token = async () => 'entra';
    await wait(5_000);
    expect(types()).toEqual(['reconnecting', 'signed_in']);
  });

  it('online again right after a failed try: soon, not after the whole pause', async () => {
    answer = offline;
    await tryOnce();
    answer = () => json(200, OK);
    await wait(500);
    await tryOnce({ early: true });
    await wait(600); // 1.1 s after the failure; the pause would be 2 s
    expect(getSessionToken()).toBe('new');
  });

  it('the pause grows and is random', async () => {
    answer = offline;
    await tryOnce();
    const at: number[] = [];
    const start = Date.now();
    answer = () => {
      at.push(Date.now() - start);
      return offline();
    };
    await wait(20_000);
    expect(at).toEqual([2_000, 6_000, 14_000]);
    vi.mocked(Math.random).mockReturnValue(0);
    await wait(12_000); // the pause already running: 16 s
    const before = at.length;
    await wait(16_000); // 32 s at most, half of it with this number
    expect(at.length).toBe(before + 1);
  });

  it('requests do not add tries while it waits', async () => {
    answer = offline;
    await tryOnce();
    const before = exchanges();
    expect(await tryOnce()).toBeInstanceOf(ReconnectingError);
    expect(exchanges()).toBe(before);
    expect(types()).toEqual(['reconnecting']);
  });

  it('`early` — online again, or the focus — does not wait for the pause', async () => {
    answer = offline;
    for (let i = 0; i < 6; i++) await wait(i === 0 ? (await tryOnce(), 0) : 64_000);
    answer = () => json(200, OK);
    await wait(1_500);
    await tryOnce({ early: true });
    expect(getSessionToken()).toBe('new');
    const before = exchanges();
    await wait(600_000);
    expect(exchanges()).toBe(before); // the pause that was running is over too
  });

  it('two signals at once make one try', async () => {
    answer = offline;
    await tryOnce();
    await wait(1_500);
    const before = exchanges();
    await tryOnce({ early: true });
    await tryOnce({ early: true });
    expect(exchanges()).toBe(before + 1);
  });
});

describe('429 without Retry-After', () => {
  it('leaves the server alone for its window of 5 minutes, and longer each time', async () => {
    answer = () => json(429, { error: 'rate_limited' });
    vi.mocked(Math.random).mockReturnValue(0.5);
    await tryOnce();
    await wait(299_000);
    await tryOnce({ early: true });
    expect(exchanges()).toBe(1);
    await wait(151_500); // 300 s + half of 300 s
    expect(exchanges()).toBe(2);
    await wait(590_000); // now 300 s + half of 600 s
    expect(exchanges()).toBe(2);
    await wait(15_000);
    expect(exchanges()).toBe(3);
  });
});

describe('429 with Retry-After', () => {
  it.each([
    ['seconds', () => '90'],
    ['a date', () => new Date(Date.now() + 90_000).toUTCString()],
  ])('%s: nobody asks before that, the focus neither', async (_name, value) => {
    answer = () => json(429, { error: 'rate_limited' }, { 'Retry-After': value() });
    await tryOnce();
    answer = () => json(200, OK);
    await wait(88_000);
    await tryOnce({ early: true });
    expect(exchanges()).toBe(1);
    await wait(10_000);
    expect(exchanges()).toBe(2);
    expect(getSessionToken()).toBe('new');
  });

  it('nonsense in it is ignored', async () => {
    answer = () => json(429, { error: 'rate_limited' }, { 'Retry-After': 'soon' });
    await tryOnce();
    answer = () => json(200, OK);
    await wait(600_000);
    expect(getSessionToken()).toBe('new');
  });
});

describe('an answer that refuses puts the screen there', () => {
  it.each([
    [401, { error: 'invalid_token' }, null],
    [403, { error: 'disabled' }, 'disabled'],
    [403, { error: 'binding_denied', reason: 'tenant_inactive' }, 'retryable'],
    [404, { error: 'tenant_not_provisioned' }, 'not_provisioned'],
  ])('%s %o', async (status, body, kind) => {
    answer = () => json(status, body);
    await tryOnce();
    expect(events).toEqual([{ type: 'sign_in_needed', kind }]);
    const before = exchanges();
    await wait(600_000);
    await tryOnce({ early: true });
    expect(exchanges()).toBe(before);
  });

  it('also after tries without a connection', async () => {
    answer = offline;
    await tryOnce();
    answer = () => json(403, { error: 'disabled' });
    await wait(5_000);
    expect(types()).toEqual(['reconnecting', 'sign_in_needed']);
  });

  it('Microsoft asks for a person', async () => {
    token = () => Promise.reject(Object.assign(new Error('x'), { name: 'InteractionRequiredAuthError', errorCode: 'login_required' }));
    answer = offline;
    await tryOnce();
    expect(types()).toEqual(['sign_in_needed']);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('Office has nobody to sign in although the connection is there', async () => {
    token = () => Promise.reject({ code: 13001 });
    answer = () => json(200, {});
    await tryOnce();
    expect(types()).toEqual(['sign_in_needed']);
  });
});

it('a sign-out ends the tries', async () => {
  answer = offline;
  await tryOnce();
  signOut();
  answer = () => json(200, OK);
  const before = exchanges();
  await wait(600_000);
  expect(exchanges()).toBe(before);
  expect(getSessionToken()).toBeNull();
});

it('a sign-out while it looks for the connection wins', async () => {
  token = vi.fn(() => Promise.reject({ code: 13001 }));
  let found!: (r: Response) => void;
  answer = () => new Promise<Response>((r) => (found = r));
  const pending = tryOnce();
  await wait(0);
  signOut();
  found(json(200, {}));
  await pending;
  await wait(600_000);
  expect(token).toHaveBeenCalledTimes(1);
  expect(types()).toEqual([]);
});

it('a try that hung and answers after a later refusal opens nothing', async () => {
  let late!: (r: Response) => void;
  answer = () => new Promise<Response>((r) => (late = r));
  const pending = tryOnce();
  await wait(45_000);
  expect(await pending).toBeInstanceOf(ReconnectingError);
  answer = () => json(403, { error: 'disabled' });
  await wait(5_000);
  late(json(200, OK));
  await wait(0);
  expect(types()).toEqual(['reconnecting', 'sign_in_needed']);
  expect(getSessionToken()).toBeNull();
});
