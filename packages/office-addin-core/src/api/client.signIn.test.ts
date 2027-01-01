/**
 * apiFetch and streamEvents against the REAL session store: what a request does
 * when the stored session has run out, and what it never does (retry for
 * somebody else, try again and again behind the sign-in screen).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch, listSessions, sendMessage, streamEvents } from './client';
import {
  __resetSessionForTests,
  getSessionToken,
  onSessionEvent,
  signIn,
  signOut,
  type SessionEvent,
} from '../auth/session';

const KEY = 'breeze-office-addin-session-v2';
const ANNA = { id: 'u-1', email: 'anna@example.com', name: 'Anna' };
const BEN = { id: 'u-2', email: 'ben@example.com', name: 'Ben' };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function seed(expiresAt: number, persona: 'client' | 'tech' = 'client'): void {
  sessionStorage.setItem(
    KEY,
    JSON.stringify({
      v: 2,
      persona,
      sessionToken: 'old-token',
      expiresAt,
      user: ANNA,
      ...(persona === 'tech' ? { partner: { id: 'p-1' } } : { org: { id: 'o-1' }, branding: null }),
    }),
  );
}

const exchangeBody = (user = ANNA, token = 'new-token') => ({
  accessToken: token,
  expiresInSeconds: 3600,
  user,
  org: { id: 'o-1' },
});

/** The exchange goes over the global fetch; the request itself over fetchImpl. */
function stubExchange(respond: () => Response | Promise<Response>) {
  const exchange = vi.fn(async (_url: string) => respond());
  vi.stubGlobal('fetch', exchange);
  return exchange;
}

function stubSso(getAccessToken: () => Promise<string> = async () => 'entra-token') {
  const sso = vi.fn(getAccessToken);
  vi.stubGlobal('OfficeRuntime', { auth: { getAccessToken: sso } });
  return sso;
}

const bearer = (call: unknown[]): string | null =>
  ((call[1] as RequestInit).headers as Headers).get('Authorization');

const asFetch = (f: unknown) => f as typeof fetch;

let events: SessionEvent[] = [];
let stopListening: () => void = () => {};

beforeEach(() => {
  __resetSessionForTests();
  sessionStorage.clear();
  stubExchange(() => json(200, {})); // the server can be reached
  events = [];
  stopListening = onSessionEvent((e) => events.push(e));
});
afterEach(() => {
  stopListening();
  __resetSessionForTests(); // no tries of one test in the next
  vi.unstubAllGlobals();
});

describe('a request with a session that ran out', () => {
  it('signs in silently first and then sends the request once, with the new token', async () => {
    seed(Date.now() - 1);
    stubSso();
    const exchange = stubExchange(() => json(200, exchangeBody()));
    const fetchImpl = vi.fn(async () => json(200, { sessions: [] }));
    await expect(listSessions('word', asFetch(fetchImpl))).resolves.toEqual([]);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(bearer(fetchImpl.mock.calls[0]!)).toBe('Bearer new-token');
  });

  it('several requests at once make one try', async () => {
    seed(Date.now() - 1);
    const sso = stubSso();
    const exchange = stubExchange(() => json(200, exchangeBody()));
    const fetchImpl = vi.fn(async () => json(200, { sessions: [] }));
    await Promise.all([1, 2, 3].map(() => listSessions(undefined, asFetch(fetchImpl))));
    expect(sso).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('a 401 that arrives after another request already renewed uses the new token, without a second try', async () => {
    seed(Date.now() + 60_000);
    stubSso();
    const exchange = stubExchange(() => json(200, exchangeBody()));
    let late!: (r: Response) => void;
    const slow = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Response>((r) => (late = r)))
      .mockResolvedValueOnce(json(200, { sessions: [] }));
    const quick = vi
      .fn()
      .mockResolvedValueOnce(json(401, { error: 'x' }))
      .mockResolvedValueOnce(json(200, { sessions: [] }));
    const first = listSessions(undefined, asFetch(slow));
    await listSessions(undefined, asFetch(quick));
    late(json(401, { error: 'x' }));
    await first;
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(bearer(slow.mock.calls[1]!)).toBe('Bearer new-token');
  });

  it('when the silent try fails: 401 no_session, the pane is told once, and later requests do not try again', async () => {
    seed(Date.now() - 1);
    const sso = stubSso(async () => Promise.reject(new Error('13001')));
    const fetchImpl = vi.fn();
    for (let i = 0; i < 3; i += 1) {
      const err = await listSessions(undefined, asFetch(fetchImpl)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 401, code: 'no_session' });
    }
    // Twice within the one try: the second time it is certain that the connection was there.
    expect(sso).toHaveBeenCalledTimes(2);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'sign_in_needed', kind: null }]);
  });

  it('without a connection: 401 reconnecting with a sentence, and no screen', async () => {
    seed(Date.now() - 1);
    stubSso();
    stubExchange(() => Promise.reject(new TypeError('Failed to fetch')));
    const fetchImpl = vi.fn();
    const err = await sendMessage('s-1', { content: 'hi' }, asFetch(fetchImpl)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, code: 'reconnecting', sentence: expect.stringMatching(/no connection/i) });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'reconnecting' }]);
  });

  it('a load that can wait goes on when the connection is back', async () => {
    seed(Date.now() - 1);
    stubSso();
    stubExchange(() => Promise.reject(new TypeError('Failed to fetch')));
    const fetchImpl = vi.fn(async () => json(200, {}));
    const load = apiFetch('/x', { signal: new AbortController().signal }, asFetch(fetchImpl));
    await vi.waitFor(() => expect(events).toEqual([{ type: 'reconnecting' }]));
    stubExchange(() => json(200, exchangeBody()));
    await signIn({ interactive: true });
    expect((await load).status).toBe(200);
    expect(bearer(fetchImpl.mock.calls[0]!)).toBe('Bearer new-token');
  });

  it('works again after somebody signed in', async () => {
    seed(Date.now() - 1);
    stubSso(async () => Promise.reject(new Error('13001')));
    const fetchImpl = vi.fn(async () => json(200, { sessions: [] }));
    await listSessions(undefined, asFetch(fetchImpl)).catch(() => {});
    stubSso();
    stubExchange(() => json(200, exchangeBody()));
    await signIn({ interactive: true });
    await expect(listSessions(undefined, asFetch(fetchImpl))).resolves.toEqual([]);
  });

  it('does not send the request for another person when the silent try signs in somebody else', async () => {
    seed(Date.now() - 1);
    stubSso();
    stubExchange(() => json(200, exchangeBody(BEN)));
    const fetchImpl = vi.fn();
    const err = await sendMessage('s-1', { content: 'hi' }, asFetch(fetchImpl)).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, code: 'no_session' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(getSessionToken()).toBe('new-token');
  });

  it('a request that was under way at sign-out is not sent again, and nobody is signed in again', async () => {
    seed(Date.now() + 60_000);
    const sso = stubSso();
    let late!: (r: Response) => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((r) => (late = r)));
    const pending = listSessions(undefined, asFetch(fetchImpl)).catch((e: unknown) => e);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    signOut();
    late(json(401, { error: 'x' }));
    expect(await pending).toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sso).not.toHaveBeenCalled();
    expect(getSessionToken()).toBeNull();
  });

  it('a token that is refused straight after the new sign-in asks for the sign-in screen', async () => {
    seed(Date.now() + 60_000);
    stubSso();
    stubExchange(() => json(200, exchangeBody()));
    const fetchImpl = vi.fn(async () => json(401, { error: 'x' }));
    const err = await apiFetch('/x', {}, asFetch(fetchImpl)).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, code: 'unauthorized' });
    expect(events.at(-1)).toEqual({ type: 'sign_in_needed', kind: null });
  });
});

describe('a load with an abort signal', () => {
  const lose = () => {
    seed(Date.now() - 1, 'tech');
    stubSso(async () => Promise.reject(new Error('13001')));
  };
  const back = async (user: typeof ANNA) => {
    stubSso();
    stubExchange(() => json(200, { persona: 'tech', accessToken: 'new-token', expiresInSeconds: 3600, user, partner: { id: 'p-1' } }));
    await signIn({ interactive: true });
  };

  it('waits for the same person and then goes on', async () => {
    lose();
    const fetchImpl = vi.fn(async () => json(200, {}));
    const load = apiFetch('/x', { signal: new AbortController().signal }, asFetch(fetchImpl));
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(fetchImpl).not.toHaveBeenCalled();
    await back(ANNA);
    expect((await load).status).toBe(200);
    expect(bearer(fetchImpl.mock.calls[0]!)).toBe('Bearer new-token');
  });

  it('is not sent for another person, nor after the caller took it back', async () => {
    lose();
    const fetchImpl = vi.fn(async () => json(200, {}));
    const controller = new AbortController();
    const other = apiFetch('/x', { signal: new AbortController().signal }, asFetch(fetchImpl)).catch((e: unknown) => e);
    const dropped = apiFetch('/x', { signal: controller.signal }, asFetch(fetchImpl)).catch((e: unknown) => e);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    controller.abort();
    expect(await dropped).toMatchObject({ name: 'AbortError' });
    await back(BEN);
    expect(await other).toMatchObject({ status: 401, code: 'no_session' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('a conversation belongs to one person', () => {
  it('a late answer of the former person is not sent with the token of the next', async () => {
    seed(Date.now() + 60_000);
    const fetchImpl = vi.fn(async () => json(202, { accepted: true }));
    await sendMessage('s-owned', { content: 'hi' }, asFetch(fetchImpl));
    signOut();
    stubSso();
    stubExchange(() => json(200, exchangeBody(BEN)));
    await signIn({ interactive: true });
    const err = await sendMessage('s-owned', { content: 'again' }, asFetch(fetchImpl)).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, code: 'no_session' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a stream opened after the sign-out never runs for the next person', async () => {
    seed(Date.now() + 60_000);
    signOut();
    const fetchImpl = vi.fn();
    const onPermanentError = vi.fn();
    streamEvents('s-late', { onEvent: () => {}, onPermanentError }, asFetch(fetchImpl), [1]);
    await new Promise((r) => setTimeout(r, 5));
    stubSso();
    stubExchange(() => json(200, exchangeBody(BEN)));
    await signIn({ interactive: true });
    await vi.waitFor(() => expect(onPermanentError).toHaveBeenCalledTimes(1));
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("the server's own sentence on an error", () => {
  const failWith = async (body: unknown): Promise<ApiError> =>
    (await sendMessage('s-1', { content: 'hi' }, asFetch(vi.fn(async () => json(400, body)))).catch(
      (e: unknown) => e,
    )) as ApiError;
  beforeEach(() => seed(Date.now() + 60_000));

  it('is `message` beside a code', async () => {
    const err = await failWith({ error: 'dlp_blocked', message: 'This message holds card numbers.' });
    expect(err.code).toBe('dlp_blocked');
    expect(err.sentence).toBe('This message holds card numbers.');
  });
  it('is `error` itself when the server wrote a sentence there; the code stays as it was', async () => {
    const err = await failWith({ error: 'Session is no longer active' });
    expect(err.code).toBe('Session is no longer active');
    expect(err.sentence).toBe('Session is no longer active');
  });
  it('is absent when there is only a code', async () => {
    expect((await failWith({ error: 'budget_exceeded' })).sentence).toBeUndefined();
    expect((await failWith({ error: 'x', message: '  ' })).sentence).toBeUndefined();
    expect((await failWith(null)).sentence).toBeUndefined();
  });
});

describe('the event stream after the session was lost', () => {
  const encoder = new TextEncoder();
  const sse = (frames: string, keepOpen = false): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(frames));
          if (!keepOpen) c.close();
        },
      }),
      { status: 200 },
    );

  function lostStream() {
    seed(Date.now() + 60_000);
    stubSso(async () => Promise.reject(new Error('13001')));
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(sse('event: ping\ndata: {}\n\n'))
      .mockResolvedValueOnce(json(401, { error: 'x' }))
      .mockImplementation(async () => sse('event: message_delta\ndata: {"text":"b"}\n\n', true));
    const seen: string[] = [];
    const onReconnect = vi.fn();
    const onPermanentError = vi.fn();
    const handle = streamEvents(
      's-1',
      { onEvent: (e) => seen.push(e.type), onReconnect, onPermanentError },
      asFetch(fetchImpl),
      [1],
    );
    return { fetchImpl, seen, onReconnect, onPermanentError, handle };
  }
  const signInAs = async (user: typeof ANNA) => {
    stubSso();
    stubExchange(() => json(200, exchangeBody(user)));
    await signIn({ interactive: true });
  };

  it('opens again once the same person signed in, and lets the history say what became of the answer', async () => {
    const s = lostStream();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(s.fetchImpl).toHaveBeenCalledTimes(2);
    await signInAs(ANNA);
    await vi.waitFor(() => expect(s.seen).toEqual(['ping', 'message_delta']));
    expect(s.onReconnect).toHaveBeenCalledTimes(1);
    expect(s.onPermanentError).not.toHaveBeenCalled();
    s.handle.stop();
  });

  it('takes the history also when the sign-in was lost before the stream was ever open', async () => {
    seed(Date.now() + 60_000);
    stubSso(async () => Promise.reject(new Error('13001')));
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(json(401, { error: 'x' }))
      .mockImplementation(async () => sse('event: ping\ndata: {}\n\n', true));
    const seen: string[] = [];
    const onReconnect = vi.fn();
    const handle = streamEvents('s-1', { onEvent: (e) => seen.push(e.type), onReconnect }, asFetch(fetchImpl), [1]);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await signInAs(ANNA);
    await vi.waitFor(() => expect(seen).toEqual(['ping']));
    expect(onReconnect).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it('takes the history again also when a question could not be sent', async () => {
    const s = lostStream();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await sendMessage('s-1', { content: 'hi' }, asFetch(vi.fn())).catch(() => {});
    await signInAs(ANNA);
    await vi.waitFor(() => expect(s.seen).toContain('message_delta'));
    expect(s.onReconnect).toHaveBeenCalledTimes(1);
    s.handle.stop();
  });

  it('ends for good when another person signed in', async () => {
    const s = lostStream();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await signInAs(BEN);
    await vi.waitFor(() => expect(s.onPermanentError).toHaveBeenCalledTimes(1));
    expect(s.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('a stopped stream does not open again after the sign-in', async () => {
    const s = lostStream();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    s.handle.stop();
    await signInAs(ANNA);
    await new Promise((r) => setTimeout(r, 10));
    expect(s.fetchImpl).toHaveBeenCalledTimes(2);
    expect(s.onPermanentError).not.toHaveBeenCalled();
  });
});
