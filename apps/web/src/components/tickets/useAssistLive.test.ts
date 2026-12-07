import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAssistLive, ASSIST_LIVE_HEARTBEAT_MS, ASSIST_LIVE_FEED_MS, type AssistLiveTicket } from './useAssistLive';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

function res(status: number, body: unknown = null, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}
const okPut = (expiresInMs = 45_000, previous: { name: string } | null = null) => res(200, { live: { name: 'Sam' }, previous, expiresInMs });
const RENEW = '/tickets/tk-1/assist-presence?renew=1';
const JOIN = '/tickets/tk-1/assist-presence';
/** A PUT that never answers until its signal aborts it. */
const hang = (init?: RequestInit) => new Promise<Response>((_, reject) => {
  init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
});

const assistTicket = (id = 'tk-1', overrides: Partial<AssistLiveTicket> = {}): AssistLiveTicket => ({
  id,
  status: 'open',
  assist: { entryPoint: 'form', wantsPerson: false, blocking: false, ownerDisplayName: 'Pat', deviceHostname: null, contactHint: null, hasConversation: false },
  ...overrides,
});

type Call = { url: string; method: string; keepalive?: boolean };
let calls: Call[] = [];
/** Answers each PUT from `puts` in order (the last answer repeats); DELETE is 204. */
function mockPresence(puts: Array<Response | ((init?: RequestInit) => Promise<Response>)> = [okPut()]) {
  let i = 0;
  fetchMock.mockImplementation(async (input, init) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(input), method, keepalive: (init as RequestInit | undefined)?.keepalive });
    if (method === 'PUT') {
      const next = puts[Math.min(i, puts.length - 1)];
      i += 1;
      return typeof next === 'function' ? next(init as RequestInit | undefined) : next;
    }
    if (method === 'DELETE') return res(204);
    return res(200, {});
  });
}
const puts = () => calls.filter((c) => c.method === 'PUT');
const deletes = () => calls.filter((c) => c.method === 'DELETE');

function setup(ticket: AssistLiveTicket | null = assistTicket(), ticketId = ticket?.id ?? 'tk-1') {
  const reloadFeed = vi.fn().mockResolvedValue(undefined);
  const reloadTicket = vi.fn();
  const hook = renderHook(
    (props: { ticketId: string; ticket: AssistLiveTicket | null }) => useAssistLive({ ...props, reloadFeed, reloadTicket }),
    { initialProps: { ticketId, ticket } },
  );
  return { ...hook, reloadFeed, reloadTicket };
}

async function joinNow(result: { current: ReturnType<typeof useAssistLive> }) {
  await act(async () => { await result.current.join(); });
}
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  calls = [];
  setHidden(false);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useAssistLive', () => {
  it('is available only on an Assist ticket that is not closed', () => {
    expect(setup(assistTicket()).result.current.available).toBe(true);
    expect(setup(assistTicket('tk-1', { assist: null })).result.current.available).toBe(false);
    expect(setup(assistTicket('tk-1', { status: 'closed' })).result.current.available).toBe(false);
    // A ticket still showing while the next one loads is not the one asked about.
    expect(setup(assistTicket('tk-1'), 'tk-2').result.current.available).toBe(false);
  });

  it('joined sends presence every 20 seconds and reloads the feed every 3', async () => {
    mockPresence();
    const { result, reloadFeed } = setup();
    await joinNow(result);
    expect(result.current.joined).toBe(true);
    expect(puts()).toEqual([{ url: JOIN, method: 'PUT', keepalive: undefined }]);
    expect(showToast).not.toHaveBeenCalled();

    await advance(ASSIST_LIVE_FEED_MS);
    expect(reloadFeed).toHaveBeenCalledTimes(1);
    await advance(ASSIST_LIVE_FEED_MS * 5);
    expect(reloadFeed).toHaveBeenCalledTimes(6);

    await advance(ASSIST_LIVE_HEARTBEAT_MS - ASSIST_LIVE_FEED_MS * 6);
    expect(puts()).toHaveLength(2);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(puts()).toHaveLength(3);
    // Joining takes over; the heartbeat only renews.
    expect(puts().map((c) => c.url)).toEqual([JOIN, RENEW, RENEW]);
    // A heartbeat is not a user action: no success toast, ever.
    expect(showToast).not.toHaveBeenCalled();
    expect(result.current.joined).toBe(true);
  });

  it('leaving clears presence once and stops every timer', async () => {
    mockPresence();
    const { result, reloadFeed, unmount } = setup();
    await joinNow(result);
    await act(async () => { await result.current.leave(); });
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBeNull();
    expect(deletes()).toEqual([{ url: '/tickets/tk-1/assist-presence', method: 'DELETE', keepalive: undefined }]);
    await advance(ASSIST_LIVE_HEARTBEAT_MS * 3);
    expect(puts()).toHaveLength(1);
    expect(reloadFeed).not.toHaveBeenCalled();
    unmount();
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unmounting clears presence once and stops every timer', async () => {
    mockPresence();
    const { result, reloadFeed, unmount } = setup();
    await joinNow(result);
    unmount();
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await advance(ASSIST_LIVE_HEARTBEAT_MS * 3);
    expect(puts()).toHaveLength(1);
    expect(reloadFeed).not.toHaveBeenCalled();
  });

  it('unmounting while not joined sends nothing', () => {
    mockPresence();
    const { unmount } = setup();
    unmount();
    expect(calls).toHaveLength(0);
  });

  it('switching to another ticket leaves the first', async () => {
    mockPresence();
    const { result, rerender, reloadFeed } = setup();
    await joinNow(result);
    rerender({ ticketId: 'tk-2', ticket: assistTicket('tk-1') });
    expect(result.current.joined).toBe(false);
    expect(deletes()).toEqual([{ url: '/tickets/tk-1/assist-presence', method: 'DELETE', keepalive: undefined }]);
    await advance(ASSIST_LIVE_HEARTBEAT_MS * 2);
    expect(puts()).toHaveLength(1);
    expect(reloadFeed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a ticket switch while the join is in flight leaves the ticket it joined', async () => {
    let release!: (r: Response) => void;
    mockPresence([() => new Promise<Response>((r) => { release = r; })]);
    const { result, rerender } = setup();
    let joining!: Promise<void>;
    act(() => { joining = result.current.join(); });
    expect(result.current.joining).toBe(true);
    rerender({ ticketId: 'tk-2', ticket: assistTicket('tk-2') });
    await act(async () => { release(okPut()); await joining; });
    expect(result.current.joined).toBe(false);
    expect(deletes()).toEqual([{ url: '/tickets/tk-1/assist-presence', method: 'DELETE', keepalive: undefined }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the ticket closing while joined ends the joined state', async () => {
    mockPresence();
    const { result, rerender } = setup();
    await joinNow(result);
    rerender({ ticketId: 'tk-1', ticket: assistTicket('tk-1', { status: 'closed' }) });
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('ticket_closed');
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never overlaps a heartbeat: a slow PUT delays the next one', async () => {
    let release!: (r: Response) => void;
    mockPresence([okPut(), () => new Promise<Response>((r) => { release = r; }), okPut()]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(puts()).toHaveLength(2);
    // 30 s with the second PUT still out: no third request.
    await advance(ASSIST_LIVE_HEARTBEAT_MS + 10_000);
    expect(puts()).toHaveLength(2);
    await act(async () => { release(okPut()); });
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(puts()).toHaveLength(3);
    expect(result.current.joined).toBe(true);
  });

  it('a double click joins once', async () => {
    mockPresence();
    const { result } = setup();
    await act(async () => { await Promise.all([result.current.join(), result.current.join()]); });
    expect(puts()).toHaveLength(1);
  });

  it('one failed heartbeat is retried silently on the next tick', async () => {
    mockPresence([okPut(), res(500), okPut()]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(result.current.joined).toBe(true);
    expect(result.current.error).toBeNull();
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(puts()).toHaveLength(3);
    expect(result.current.joined).toBe(true);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a network error counts as a failed heartbeat; two in a row end the joined state', async () => {
    mockPresence([okPut(), () => Promise.reject(new TypeError('Failed to fetch')), res(502)]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(result.current.joined).toBe(true);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('connection');
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([
    [404, { code: 'not_found' }, 'not_found'],
    [403, { error: 'Forbidden' }, 'forbidden'],
    [409, { code: 'not_assist_ticket' }, 'not_assist_ticket'],
    [409, { code: 'ticket_closed' }, 'ticket_closed'],
  ])('a %i heartbeat ends the joined state at once and says why (%o)', async (status, body, reason) => {
    mockPresence([okPut(), res(status, body)]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe(reason);
    // The server refused: there is nothing of ours to clear.
    expect(deletes()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('503 with a Retry-After inside the 45 s window stays joined and retries then', async () => {
    mockPresence([okPut(), res(503, { code: 'presence_unavailable' }, { 'Retry-After': '10' }), okPut()]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS); // t=20 s: 503, retry at 30 s (< 45 s)
    expect(result.current.joined).toBe(true);
    await advance(9_000);
    expect(puts()).toHaveLength(2);
    await advance(1_000);
    expect(puts()).toHaveLength(3);
    expect(result.current.joined).toBe(true);
  });

  it('429 with a Retry-After past the 45 s window ends the joined state', async () => {
    mockPresence([okPut(), res(429, { error: 'Too many requests' }, { 'Retry-After': '30' })]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS); // t=20 s: retry at 50 s, after the key expires at 45 s
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('unavailable');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('while hidden only the heartbeat runs; back within 25 s stays joined', async () => {
    mockPresence();
    const { result, reloadFeed } = setup();
    await joinNow(result);
    await advance(5_000);
    reloadFeed.mockClear();
    setHidden(true);
    await advance(20_000); // t=25 s: the heartbeat at 20 s ran, no feed reload
    expect(reloadFeed).not.toHaveBeenCalled();
    expect(puts()).toHaveLength(2);
    setHidden(false);
    expect(result.current.joined).toBe(true);
    await advance(ASSIST_LIVE_FEED_MS);
    expect(reloadFeed).toHaveBeenCalled();
  });

  it('a tab hidden for 25 s stops being live without waiting for it to come back', async () => {
    mockPresence();
    const { result } = setup();
    await joinNow(result);
    setHidden(true);
    await advance(10 * 60_000);
    expect(puts().length - 1).toBeLessThanOrEqual(2);
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('away');
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    setHidden(false);
    expect(deletes()).toHaveLength(1);
  });

  it('never overlaps feed reloads', async () => {
    mockPresence();
    let release!: () => void;
    const { result, reloadFeed } = setup();
    reloadFeed.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    await joinNow(result);
    await advance(ASSIST_LIVE_FEED_MS * 4);
    expect(reloadFeed).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    await advance(ASSIST_LIVE_FEED_MS);
    expect(reloadFeed).toHaveBeenCalledTimes(2);
  });

  it('a refused join toasts once and stays out', async () => {
    mockPresence([res(409, { code: 'ticket_closed', error: 'Ticket is closed' })]);
    const { result } = setup();
    await joinNow(result);
    expect(result.current.joined).toBe(false);
    expect(result.current.joining).toBe(false);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][0]).toMatchObject({ type: 'error' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('page unload clears presence with keepalive', async () => {
    mockPresence();
    const { result } = setup();
    await joinNow(result);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(deletes()).toEqual([{ url: '/tickets/tk-1/assist-presence', method: 'DELETE', keepalive: true }]);
  });

  it('a 503 then a 500 retries before the key expires and ends in time when the server stays down', async () => {
    mockPresence([okPut(), res(503, { code: 'presence_unavailable' }, { 'Retry-After': '10' }), res(500), res(500)]);
    const { result } = setup();
    await joinNow(result);
    await advance(20_000); // t=20: 503, Retry-After 10 → t=30
    await advance(10_000); // t=30: 500 → retry at min(20, 45 − 30 − 5) = 10 → t=40
    expect(puts()).toHaveLength(3);
    expect(result.current.joined).toBe(true);
    await advance(9_999);
    expect(puts()).toHaveLength(3);
    await advance(1); // t=40: 500 again, nothing left of the window → end, before the key is gone
    expect(puts()).toHaveLength(4);
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('connection');
    expect(deletes()).toHaveLength(1);
  });

  it('a 503 then a 500 then a success stays joined, every renew inside the window', async () => {
    mockPresence([okPut(), res(503, null, { 'Retry-After': '10' }), res(500), okPut()]);
    const { result } = setup();
    await joinNow(result);
    await advance(40_000);
    expect(puts()).toHaveLength(4);
    expect(result.current.joined).toBe(true);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(puts()).toHaveLength(5);
  });

  it('the window comes from expiresInMs of the last answer', async () => {
    mockPresence([okPut(30_000), res(500), okPut()]);
    const { result } = setup();
    await joinNow(result);
    await advance(20_000); // t=20: 500 → retry at min(20, 30 − 20 − 5) = 5
    await advance(4_999);
    expect(puts()).toHaveLength(2);
    await advance(1);
    expect(puts()).toHaveLength(3);
    expect(result.current.joined).toBe(true);
  });

  it('a heartbeat that hangs is given up after 10 s and retried inside the window', async () => {
    mockPresence([okPut(), hang, okPut()]);
    const { result } = setup();
    await joinNow(result);
    await advance(20_000);
    await advance(10_000); // t=30: aborted → retry at min(20, 45 − 30 − 5) = 10
    expect(result.current.joined).toBe(true);
    expect(puts()).toHaveLength(2);
    await advance(10_000);
    expect(puts()).toHaveLength(3);
    expect(result.current.joined).toBe(true);
  });

  it('another technician joining ends this session without clearing their presence', async () => {
    mockPresence([okPut(), res(409, { code: 'presence_taken', live: { name: 'Alex' } })]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('presence_taken');
    expect(result.current.takenBy).toBe('Alex');
    expect(deletes()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('joining says whom it took over from', async () => {
    mockPresence([okPut(45_000, { name: 'Alex' })]);
    const { result } = setup();
    await joinNow(result);
    expect(result.current.tookOverFrom).toBe('Alex');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('leave waits for an in-flight heartbeat before clearing presence', async () => {
    let release!: (r: Response) => void;
    mockPresence([okPut(), () => new Promise<Response>((r) => { release = r; })]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(puts()).toHaveLength(2);
    let leaving!: Promise<void>;
    act(() => { leaving = result.current.leave(); });
    expect(result.current.joined).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(deletes()).toHaveLength(0);
    await act(async () => { release(okPut()); await leaving; });
    expect(deletes()).toHaveLength(1);
    expect(calls.at(-1)?.method).toBe('DELETE');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [404, { code: 'not_found' }],
    [403, { error: 'Forbidden' }],
    [409, { code: 'ticket_closed' }],
    [409, { code: 'not_assist_ticket' }],
    [503, { code: 'presence_unavailable' }],
  ])('a refused join (%i %o) reloads the ticket', async (status, body) => {
    mockPresence([res(status, body, status === 503 ? { 'Retry-After': '30' } : {})]);
    const { result, reloadTicket } = setup();
    await joinNow(result);
    expect(result.current.joined).toBe(false);
    expect(reloadTicket).toHaveBeenCalledTimes(1);
  });

  it('the ticket losing its Assist request while joined ends with one DELETE', async () => {
    mockPresence();
    const { result, rerender } = setup();
    await joinNow(result);
    rerender({ ticketId: 'tk-1', ticket: assistTicket('tk-1', { assist: null }) });
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBe('not_assist_ticket');
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a 401 heartbeat ends silently without a DELETE', async () => {
    mockPresence([okPut(), res(401)]);
    const { result } = setup();
    await joinNow(result);
    await advance(ASSIST_LIVE_HEARTBEAT_MS);
    expect(result.current.joined).toBe(false);
    expect(result.current.error).toBeNull();
    expect(deletes()).toHaveLength(0);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('listeners are detached when the session ends', async () => {
    mockPresence();
    const { result } = setup();
    await joinNow(result);
    await act(async () => { await result.current.leave(); });
    expect(deletes()).toHaveLength(1);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    setHidden(true);
    await advance(60_000);
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('joining is per ticket', async () => {
    mockPresence([() => new Promise<Response>(() => undefined)]);
    const { result, rerender } = setup();
    act(() => { void result.current.join(); });
    expect(result.current.joining).toBe(true);
    rerender({ ticketId: 'tk-2', ticket: assistTicket('tk-2') });
    expect(result.current.joining).toBe(false);
  });
});

