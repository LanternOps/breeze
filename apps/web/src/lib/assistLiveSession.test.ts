import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../stores/auth';
import { navigateTo } from './navigation';
import { createAssistLiveSession, joinAssistLive } from './assistLiveSession';

let sessionGeneration = 0;
vi.mock('../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: { getState: () => ({ sessionGeneration }) },
}));
vi.mock('./navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.fn();
vi.mock('../components/shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const base = '/tickets/t1/assist-presence';
const join = base + '?client=web';
const renew = base + '?renew=1&claim=c1';
const leave = base + '?claim=c1';
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const onEnd = vi.fn();
const onRefresh = vi.fn();
const sessions: ReturnType<typeof createAssistLiveSession>[] = [];

function start(ticketId = 't1', claimId = 'c1') {
  const session = createAssistLiveSession({ ticketId, claimId, onEnd, onRefresh });
  sessions.push(session);
  return session;
}

function res(status: number, body: unknown = null, retryAfter?: string) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status, headers: retryAfter ? { 'Retry-After': retryAfter } : {},
  });
}

function ok(expiresInMs = 45_000) {
  return res(200, { claimId: 'c1', live: { name: 'Sam' }, previous: null, expiresInMs });
}

function pending() {
  let resolve!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => { resolve = r; }));
  return (answer = ok()) => resolve(answer);
}

function hidden(value: boolean) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(value ? 'hidden' : 'visible');
  document.dispatchEvent(new Event('visibilitychange'));
}

const pagehide = () => window.dispatchEvent(new Event('pagehide'));
const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url]) => url);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  fetchMock.mockReset().mockImplementation(async (_, init) => init?.method === 'DELETE' ? res(204) : ok());
  hidden(false);
});

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('joinAssistLive', () => {
  it('joining says whom it took over from', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { claimId: 'c1', live: { name: 'Sam' }, previous: { name: ' Alex ' } }));
    expect(await joinAssistLive('t1', { takeover: true })).toEqual({
      ok: true, claimId: 'c1', holderName: 'Sam', tookOverFrom: 'Alex',
    });
    expect(puts()).toEqual([join + '&takeover=1']);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('joining is per ticket', async () => {
    const release = pending();
    const first = joinAssistLive('t1');
    expect(await joinAssistLive('t2', { switchTicket: true })).toMatchObject({ ok: true, tookOverFrom: null });
    expect(puts()).toEqual([join, '/tickets/t2/assist-presence?client=web&switch=1']);
    release();
    await first;
  });

  it('a double click joins once', async () => {
    const results = await Promise.all([joinAssistLive('t1'), joinAssistLive('t1')]);
    expect(puts()).toEqual([join]);
    expect(results[0]).toEqual(results[1]);
  });

  it('never shares an in-flight claim across sign-ins', async () => {
    const release = pending();
    const first = joinAssistLive('t1');
    sessionGeneration++;
    const second = joinAssistLive('t1');
    release();
    await Promise.all([first, second]);
    expect(puts()).toEqual([join, join]);
  });

  it('a late join returns the original claim for cleanup', async () => {
    const release = pending();
    const joining = joinAssistLive('t1');
    await joinAssistLive('t2');
    release();
    const result = await joining;
    if (!result.ok) throw new Error('Expected a successful join');
    await start('t1', result.claimId).leave();
    expect(deletes()).toEqual([[leave, { method: 'DELETE' }]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [{ code: 'presence_held', live: { name: 'Alex' } }, { code: 'presence_held', holderName: 'Alex' }],
    [{ code: 'presence_held' }, { code: 'presence_held', holderName: '' }],
    [{ code: 'live_elsewhere', ticket: { id: 't2', number: '2' } }, { code: 'live_elsewhere', ticket: { id: 't2', number: '2' } }],
    [{ code: 'live_elsewhere', ticket: { id: 't2', number: 2 } }, { code: 'live_elsewhere', ticket: null }],
    [{ code: 'live_elsewhere', ticket: null }, { code: 'live_elsewhere', ticket: null }],
  ])('returns inline conflict %o without a toast', async (body, expected) => {
    fetchMock.mockResolvedValueOnce(res(409, body));
    expect(await joinAssistLive('t1')).toEqual({ ok: false, ...expected });
    expect(showToast).not.toHaveBeenCalled();
    expect(puts()).toEqual([join]);
  });

  it.each([
    [403, {}, 'error'],
    [404, { code: 'not_found' }, 'error'],
    [409, { code: 'ticket_closed' }, 'ticket_closed'],
    [409, { code: 'not_assist_ticket' }, 'not_assist_ticket'],
    [409, { error: 'presence_held' }, 'error'],
    [429, {}, 'unavailable'],
    [503, { code: 'presence_unavailable' }, 'unavailable'],
    [500, {}, 'error'],
  ])('maps refused join %i %o', async (status, body, code) => {
    fetchMock.mockResolvedValueOnce(res(status, body));
    expect(await joinAssistLive('t1')).toEqual({ ok: false, code });
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('a refused join toasts once and stays out', async () => {
    fetchMock.mockResolvedValueOnce(res(409, { code: 'ticket_closed' }));
    expect(await joinAssistLive('t1')).toEqual({ ok: false, code: 'ticket_closed' });
    expect(showToast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'error', message: 'This ticket is closed, so it cannot be joined live.',
    }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('redirects on 401', async () => {
    fetchMock.mockResolvedValueOnce(res(401));
    expect(await joinAssistLive('t1')).toEqual({ ok: false, code: 'error' });
    expect(navigateTo).toHaveBeenCalledWith(expect.stringMatching(/^\/login/), { replace: true });
  });

  it('rejects success without a string claim', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { claimId: 4 }));
    expect(await joinAssistLive('t1')).toEqual({ ok: false, code: 'error' });
  });
});

describe('createAssistLiveSession', () => {
  it('joined sends presence every 20 seconds and reloads the feed every 3', async () => {
    start();
    await advance(2_999);
    expect(onRefresh).not.toHaveBeenCalled();
    await advance(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await advance(16_999);
    expect(onRefresh).toHaveBeenCalledTimes(6);
    expect(puts()).toEqual([]);
    await advance(20_001);
    expect(puts()).toEqual([renew, renew]);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('leaving clears presence once and stops every timer', async () => {
    const session = start();
    await session.leave();
    await session.leave();
    await advance(60_000);
    expect(deletes()).toEqual([[leave, { method: 'DELETE' }]]);
    expect(onEnd).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('toasts a failed manual leave once', async () => {
    fetchMock.mockResolvedValueOnce(res(500));
    await start().leave();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('dispose stops every timer without clearing presence', async () => {
    start().dispose();
    pagehide();
    hidden(true);
    await advance(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose after leave sends nothing', async () => {
    const session = start();
    await session.leave();
    session.dispose();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('switching disposes the first session during renewal', async () => {
    const release = pending();
    const first = start();
    await advance(20_000);
    first.dispose();
    expect(vi.getTimerCount()).toBe(0);
    start('t2', 'c2');
    release();
    await advance(20_000);
    expect(puts()).toEqual([renew, '/tickets/t2/assist-presence?renew=1&claim=c2']);
    expect(deletes()).toHaveLength(0);
  });

  it('never overlaps a heartbeat: a slow PUT delays the next one', async () => {
    const release = pending();
    start();
    await advance(50_000);
    expect(puts()).toHaveLength(1);
    release();
    await advance(20_000);
    expect(puts()).toHaveLength(2);
  });

  it('one failed heartbeat is retried silently on the next tick', async () => {
    fetchMock.mockResolvedValueOnce(res(500));
    start();
    await advance(40_000);
    expect(puts()).toHaveLength(2);
    expect(onEnd).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a network error counts as a failed heartbeat; two in a row end the joined state', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(res(502));
    start();
    await advance(39_999);
    expect(onEnd).not.toHaveBeenCalled();
    await advance(1);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith('connection');
    expect(deletes()).toEqual([[leave, { method: 'DELETE' }]]);
    expect(showToast).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [404, 'not_found'], [403, 'forbidden'], [409, 'not_assist_ticket'], [409, 'ticket_closed'],
  ] as const)('a %i heartbeat ends the joined state at once and says why (%o)', async (status, code) => {
    fetchMock.mockResolvedValueOnce(res(status, { code }));
    start();
    await advance(20_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(code);
    expect(deletes()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('503 with a Retry-After inside the 45 s window stays joined and retries then', async () => {
    fetchMock.mockResolvedValueOnce(res(503, {}, '10'));
    start();
    await advance(29_999);
    expect(puts()).toHaveLength(1);
    await advance(1);
    expect(puts()).toHaveLength(2);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('429 with a Retry-After past the 45 s window ends the joined state', async () => {
    fetchMock.mockResolvedValueOnce(res(429, {}, '30'));
    start();
    await advance(20_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith('unavailable');
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('while hidden only the heartbeat runs; back within 25 s stays joined', async () => {
    start();
    hidden(true);
    await advance(24_999);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(puts()).toEqual([renew]);
    hidden(false);
    await advance(3_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('a tab hidden for 25 s stops being live without waiting for it to come back', async () => {
    hidden(true);
    start();
    await advance(24_999);
    expect(onEnd).not.toHaveBeenCalled();
    await advance(1);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith('away');
    hidden(false);
    await advance(60_000);
    expect(deletes()).toEqual([[leave, { method: 'DELETE' }]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never overlaps feed reloads', async () => {
    let release!: () => void;
    onRefresh.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    start();
    await advance(3_000);
    hidden(true);
    hidden(false);
    await advance(9_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    release();
    await advance(3_000);
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('page unload clears presence with keepalive', () => {
    start();
    pagehide();
    expect(deletes()).toEqual([[leave, { method: 'DELETE', keepalive: true }]]);
  });

  it('a 503 then a 500 retries before the key expires and ends in time when the server stays down', async () => {
    fetchMock.mockResolvedValueOnce(res(503, {}, '10')).mockResolvedValueOnce(res(500)).mockResolvedValueOnce(res(500));
    start();
    await advance(39_999);
    expect(puts()).toHaveLength(2);
    expect(onEnd).not.toHaveBeenCalled();
    await advance(1);
    expect(puts()).toHaveLength(3);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith('connection');
    expect(deletes()).toHaveLength(1);
  });

  it('a 503 then a 500 then a success stays joined, every renew inside the window', async () => {
    fetchMock.mockResolvedValueOnce(res(503, {}, '10')).mockResolvedValueOnce(res(500));
    start();
    await advance(40_000);
    expect(puts()).toHaveLength(3);
    await advance(20_000);
    expect(puts()).toHaveLength(4);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('the window comes from expiresInMs of the last answer', async () => {
    fetchMock.mockResolvedValueOnce(ok(30_000)).mockResolvedValueOnce(res(500));
    start();
    await advance(44_999);
    expect(puts()).toHaveLength(2);
    await advance(1);
    expect(puts()).toHaveLength(3);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('a heartbeat that hangs is given up after 10 s and retried inside the window', async () => {
    fetchMock.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    start();
    await advance(30_000);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(puts()).toHaveLength(1);
    await advance(10_000);
    expect(puts()).toHaveLength(2);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('another technician joining ends this session without clearing their presence', async () => {
    fetchMock.mockResolvedValueOnce(res(409, { code: 'presence_taken', live: { name: 'Alex' } }));
    start();
    await advance(20_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith('presence_taken', 'Alex');
    expect(deletes()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('moving to another client ends without deleting its claim', async () => {
    fetchMock.mockResolvedValueOnce(res(409, { code: 'presence_moved', live: { name: 'Sam' } }));
    start();
    await advance(20_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith('presence_moved', 'Sam');
    expect(deletes()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leave waits for an in-flight heartbeat before clearing presence', async () => {
    const release = pending();
    const session = start();
    await advance(20_000);
    const leaving = session.leave();
    await advance(0);
    expect(deletes()).toHaveLength(0);
    release();
    await leaving;
    expect(deletes()).toEqual([[leave, { method: 'DELETE' }]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([[401, 'unauthorized'], [409, 'presence_taken'], [409, 'presence_moved']] as const)(
    'skips a pending leave if renewal returns %i %s',
    async (status, code) => {
      const release = pending();
      const session = start();
      await advance(20_000);
      const leaving = session.leave();
      release(res(status, { code }));
      await leaving;
      expect(deletes()).toHaveLength(0);
      expect(onEnd).not.toHaveBeenCalled();
    },
  );

  it('pagehide sends the keepalive DELETE at once, even with a renewal in flight', async () => {
    const release = pending();
    start();
    await advance(20_000);
    pagehide();
    await advance(0);
    // The page is going away: waiting for the renew would lose the DELETE.
    expect(deletes()).toEqual([[leave, { method: 'DELETE', keepalive: true }]]);
    release();
    await advance(0);
    expect(deletes()).toHaveLength(1);
  });

  it('away waits for the heartbeat before clearing presence', async () => {
    const release = pending();
    hidden(true);
    start();
    await advance(25_000);
    expect(deletes()).toHaveLength(0);
    release();
    await advance(0);
    expect(deletes()).toEqual([[leave, { method: 'DELETE' }]]);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith('away');
  });

  it('a 401 heartbeat ends live visibly, without a DELETE or a toast', async () => {
    fetchMock.mockResolvedValueOnce(res(401));
    start();
    await advance(20_000);
    // The claim cannot be renewed: the store must stop showing Live.
    expect(onEnd).toHaveBeenCalledExactlyOnceWith('connection');
    expect(deletes()).toHaveLength(0);
    expect(showToast).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('listeners are detached when the session ends', async () => {
    await start().leave();
    pagehide();
    hidden(true);
    await advance(60_000);
    expect(deletes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
