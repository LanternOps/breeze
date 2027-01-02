/**
 * Typed /client-ai API client. Every request carries the Breeze session token;
 * a session that ran out, or a 401, triggers ONE single-flight silent sign-in
 * (auth/session.ts) + retry. When that is refused the pane shows the sign-in
 * screen (components/App.tsx) and the request fails with 401 `no_session`;
 * without a connection it fails with 401 `reconnecting` and no screen comes.
 * Contracts: Contract reconciliation section of this plan (Plan 2 / Plan 4 pins).
 */
import { getApiBaseUrl } from '../config';
import {
  AuthBlockedError,
  endSession,
  getSessionToken,
  onSessionEvent,
  reExchange,
  ReconnectingError,
  sessionOwner,
} from '../auth/session';
import { parseSseStream } from './sse';
import {
  CLIENT_AI_SSE_EVENTS,
  type ClientAiStreamEvent,
  type ClientAiTemplate,
  type ClientHost,
  type CreateSessionBody,
  type SendMessageAccepted,
  type SendMessageBody,
  type SessionCreated,
  type SessionHistory,
  type SessionListItem,
  type SessionStopped,
  type ToolResultBody,
} from './types';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    /** The server's own sentence for the person, when it sent one beside or instead of a code. */
    public sentence?: string,
  ) {
    super(`client-ai request failed: ${status} ${code}`);
    this.name = 'ApiError';
  }
}

type FetchLike = typeof fetch;

/**
 * One request as the signed-in person. Fails with 401 `no_session` when nobody
 * is signed in and the silent sign-in does not help. Only a request with an
 * abort `signal` — a load the caller takes back when it is no longer wanted —
 * waits for the same person to sign in again and then goes on. The result of a
 * change is sent again after a sign-in (ResultSender); a question is not.
 */
export function apiFetch(
  path: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  return fetchAs(sessionOwner(), path, init, fetchImpl, !!init.signal);
}

/** `owner`: whose request this is. It never goes out with the token of anybody else. */
async function fetchAs(
  owner: string | null,
  path: string,
  init: RequestInit,
  fetchImpl: FetchLike,
  waitForSignIn = false,
): Promise<Response> {
  const ownToken = (): string => {
    const token = getSessionToken();
    if (!token || sessionOwner() !== owner) throw new ApiError(401, 'no_session');
    return token;
  };
  const renew = async (): Promise<string> => {
    try {
      await reExchange();
    } catch (err) {
      if (waitForSignIn && init.signal) {
        await nextSignIn(init.signal);
        init.signal.throwIfAborted();
      } else if (err instanceof AuthBlockedError) {
        throw err; // access was switched off or revoked
      } else if (err instanceof ReconnectingError) {
        throw new ApiError(401, 'reconnecting', 'There was no connection to Breeze. Try again.');
      } else {
        throw new ApiError(401, 'no_session');
      }
    }
    return ownToken();
  };
  const doFetch = async (token: string): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (init.body !== undefined && !headers.has('Content-Type'))
      headers.set('Content-Type', 'application/json');
    return fetchImpl(`${getApiBaseUrl()}${path}`, { ...init, headers });
  };
  const used = getSessionToken() ? ownToken() : await renew();
  let res = await doFetch(used);
  if (res.status === 401) {
    // Another request may have renewed the session while this one was under way.
    const renewed = getSessionToken();
    const token = renewed && renewed !== used ? ownToken() : await renew();
    res = await doFetch(token);
    if (res.status === 401) {
      if (getSessionToken() === token) endSession();
      throw new ApiError(401, 'unauthorized');
    }
  }
  return res;
}

/** Whose conversation it is. A pane that is being replaced can still have an
 *  answer or a tool result under way when another person is already signed in. */
const conversationOwners = new Map<string, string | null>();

function conversationFetch(
  sessionId: string,
  path: string,
  init: RequestInit,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  return fetchAs(conversationOwner(sessionId), `/client-ai/sessions/${sessionId}${path}`, init, fetchImpl);
}

function conversationOwner(sessionId: string): string | null {
  const known = conversationOwners.get(sessionId);
  if (known !== undefined) return known;
  const owner = sessionOwner();
  if (owner !== null) conversationOwners.set(sessionId, owner);
  return owner;
}

function isSignInLost(err: unknown): boolean {
  return err instanceof AuthBlockedError || (err instanceof ApiError && err.status === 401);
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** `message`, or an `error` that is a sentence and not a code such as `rate_limited`. */
function serverSentence(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const { message, error } = body as { message?: unknown; error?: unknown };
  if (typeof message === 'string' && message.trim()) return message.trim();
  if (typeof error === 'string' && /\s/.test(error.trim())) return error.trim();
  return undefined;
}

async function expectOk(res: Response): Promise<unknown> {
  const body = await readJson(res);
  if (!res.ok) {
    const code =
      body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `http_${res.status}`;
    throw new ApiError(res.status, code, serverSentence(body));
  }
  return body;
}

/**
 * POST /client-ai/sessions { workbookName? } → 201 { sessionId, writeMode, writeApproval }.
 * writeApproval is default-denied client-side too: any value other than the
 * explicit 'allow_auto' collapses to 'ask', so a malformed/legacy response can
 * never enable the pane's auto-apply toggle.
 */
export async function createSession(
  body: CreateSessionBody = {},
  fetchImpl?: FetchLike,
): Promise<SessionCreated> {
  const owner = sessionOwner();
  const res = (await expectOk(
    await apiFetch(
      '/client-ai/sessions',
      { method: 'POST', body: JSON.stringify(body) },
      fetchImpl,
    ),
  )) as Partial<SessionCreated> & { sessionId: string };
  if (owner !== null) conversationOwners.set(res.sessionId, owner);
  return {
    sessionId: res.sessionId,
    writeMode: res.writeMode === 'readonly' ? 'readonly' : 'readwrite',
    writeApproval: res.writeApproval === 'allow_auto' ? 'allow_auto' : 'ask',
  };
}

/**
 * GET /client-ai/sessions → { sessions: [...] } — THIS user's history
 * (workbook-tagged). The host is forwarded as `?host=<host>` so a non-Excel pane
 * lists only its own host's sessions.
 */
export async function listSessions(
  host?: ClientHost,
  fetchImpl?: FetchLike,
): Promise<SessionListItem[]> {
  const path = host ? `/client-ai/sessions?host=${encodeURIComponent(host)}` : '/client-ai/sessions';
  const body = await expectOk(await apiFetch(path, {}, fetchImpl));
  if (body && typeof body === 'object' && Array.isArray((body as { sessions?: unknown }).sessions))
    return (body as { sessions: SessionListItem[] }).sessions;
  return [];
}

/**
 * POST /client-ai/sessions/:id/messages → 202 { accepted: true, writeApproval?, turnId? };
 * the turn streams over GET /events.
 */
export async function sendMessage(
  sessionId: string,
  message: SendMessageBody,
  fetchImpl?: FetchLike,
): Promise<SendMessageAccepted> {
  const res = await conversationFetch(sessionId, '/messages', { method: 'POST', body: JSON.stringify(message) }, fetchImpl);
  const body = await expectOk(res);
  const { writeApproval, turnId } = (body ?? {}) as { writeApproval?: unknown; turnId?: unknown };
  return {
    accepted: true,
    ...(writeApproval === 'ask' || writeApproval === 'allow_auto' ? { writeApproval } : {}),
    ...(typeof turnId === 'string' ? { turnId } : {}),
  };
}

/** POST /client-ai/sessions/:id/tool-results — resolves a parked tool_request server-side. */
export async function postToolResult(
  sessionId: string,
  result: ToolResultBody,
  fetchImpl?: FetchLike,
): Promise<void> {
  await expectOk(
    await conversationFetch(sessionId, '/tool-results', { method: 'POST', body: JSON.stringify(result) }, fetchImpl),
  );
}

/**
 * POST /client-ai/sessions/:id/stop: ends the answer that is being written; the chat stays open.
 * `turnId` names the answer that is meant, so that a late request does not stop the next one.
 * `signal` takes the request back, also while it waits for the sign-in. It is not for
 * conversationFetch, where a signal says that the request waits until the person has signed in again.
 */
export async function stopSession(
  sessionId: string,
  { turnId, signal }: { turnId?: string; signal?: AbortSignal } = {},
  fetchImpl: FetchLike = fetch,
): Promise<SessionStopped> {
  const send: FetchLike = (url, init) => fetchImpl(url, signal ? { ...init, signal } : init);
  return (await expectOk(
    await conversationFetch(sessionId, '/stop', { method: 'POST', body: JSON.stringify({ turnId }) }, send),
  )) as SessionStopped;
}

/** POST /client-ai/sessions/:id/flag — the end user flags their own conversation for review. */
export async function flagSession(
  sessionId: string,
  reason?: string,
  fetchImpl?: FetchLike,
): Promise<void> {
  const trimmed = reason?.trim();
  await expectOk(
    await conversationFetch(sessionId, '/flag', { method: 'POST', body: JSON.stringify(trimmed ? { reason: trimmed } : {}) }, fetchImpl),
  );
}

/**
 * GET /client-ai/templates → bare array (Plan 4 pin); {data:[...]} tolerated
 * defensively. `host` narrows the list to templates targeting this pane's host
 * (server-side filter); omit it to get every template for the org.
 */
export async function getTemplates(
  host?: ClientHost,
  fetchImpl?: FetchLike,
): Promise<ClientAiTemplate[]> {
  const path = host
    ? `/client-ai/templates?host=${encodeURIComponent(host)}`
    : '/client-ai/templates';
  const body = await expectOk(await apiFetch(path, {}, fetchImpl));
  if (Array.isArray(body)) return body as ClientAiTemplate[];
  if (body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data))
    return (body as { data: ClientAiTemplate[] }).data;
  return [];
}

/** GET /client-ai/sessions/:id → { session, messages } (already-redacted history). */
export async function getSession(sessionId: string, fetchImpl?: FetchLike): Promise<SessionHistory> {
  return (await expectOk(await conversationFetch(sessionId, '', {}, fetchImpl))) as SessionHistory;
}

/** POST /client-ai/sessions/:id/close — best-effort teardown. */
export async function closeSession(sessionId: string, fetchImpl?: FetchLike): Promise<void> {
  await expectOk(
    await conversationFetch(sessionId, '/close', { method: 'POST', body: '{}' }, fetchImpl),
  );
}

const KNOWN_EVENTS = new Set<string>(CLIENT_AI_SSE_EVENTS);

/** SSE frame → typed event. Unknown event names → null (additive server events are safe). */
export function decodeStreamFrame(frame: { event: string; data: string }): ClientAiStreamEvent | null {
  if (!KNOWN_EVENTS.has(frame.event)) return null;
  if (frame.event === 'ping') return { type: 'ping' };
  let payload: unknown;
  try {
    payload = JSON.parse(frame.data);
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== 'object') return null;
  return { type: frame.event, ...(payload as object) } as ClientAiStreamEvent;
}

export type StreamHandle = { stop: () => void };

export type StreamCallbacks = {
  onEvent: (event: ClientAiStreamEvent) => void;
  /**
   * Fires ONCE when the stream is confirmed open — i.e. the first server frame
   * has arrived, which means the server has registered this subscriber on the
   * session event bus. The server writes an immediate `ping` on subscribe for
   * exactly this purpose. Lets the caller defer the first message until the
   * subscription exists, so the first turn never streams before anyone listens.
   */
  onOpen?: () => void;
  /** Fires after a successful REconnect, and after a lost sign-in — re-GET history and
   *  reconcile (the gap may have streamed events, the end of an answer among them). */
  onReconnect?: () => void | Promise<void>;
  /** The stream has ended for good: another person signed in, or Breeze does not keep this
   *  chat any more (CHAT_IS_GONE). A lost session alone does not end it — it opens again
   *  once the same person is back. */
  onPermanentError?: (err: unknown) => void;
};

/** Resolves when somebody signed in, or when the stream is stopped. */
function nextSignIn(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      stopListening();
      signal.removeEventListener('abort', done);
      resolve();
    };
    const stopListening = onSessionEvent((event) => {
      if (event.type === 'signed_in') done();
    });
    signal.addEventListener('abort', done);
  });
}

/** Closed (410), not there (404), or not for this program (400): asking again changes nothing. */
const CHAT_IS_GONE = new Set([400, 404, 410]);

export function isChatGone(err: unknown): boolean {
  return err instanceof ApiError && CHAT_IS_GONE.has(err.status);
}

const DEFAULT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];

/**
 * Persistent GET /events consumer. fetch + Authorization header (primary path;
 * the server's ?token= GET fallback is for EventSource clients only).
 * Reconnects forever with capped backoff until stop() — server pings (25s)
 * keep healthy connections alive, so a dropped read means real network loss.
 * When nobody is signed in any more it waits for the same person to come back.
 */
export function streamEvents(
  sessionId: string,
  callbacks: StreamCallbacks,
  fetchImpl: FetchLike = fetch,
  backoffMs: number[] = DEFAULT_BACKOFF_MS,
): StreamHandle {
  const controller = new AbortController();
  const owner = conversationOwner(sessionId);
  let signInLost = false;
  let attempt = 0;
  let connectedBefore = false;
  let openSignalled = false;

  const loop = async (): Promise<void> => {
    for (;;) {
      if (controller.signal.aborted) return;
      try {
        const res = await conversationFetch(
          sessionId,
          '/events',
          { signal: controller.signal, headers: { Accept: 'text/event-stream' } },
          fetchImpl,
        );
        if (!res.ok || !res.body) throw new ApiError(res.status, `http_${res.status}`);
        // The answer may have ended while nobody listened, or it may still run: the history says which.
        if (connectedBefore || signInLost) await callbacks.onReconnect?.();
        signInLost = false;
        connectedBefore = true;
        for await (const frame of parseSseStream(res.body)) {
          // First frame on the first connection = subscriber is registered.
          if (!openSignalled) {
            openSignalled = true;
            callbacks.onOpen?.();
          }
          attempt = 0; // healthy traffic resets the backoff
          const event = decodeStreamFrame(frame);
          if (event) callbacks.onEvent(event);
        }
        // server closed the stream — fall through and reconnect
      } catch (err) {
        if (controller.signal.aborted) return;
        if (isSignInLost(err)) {
          if (getSessionToken() === null) await nextSignIn(controller.signal);
          if (controller.signal.aborted) return;
          if (sessionOwner() !== owner) {
            callbacks.onPermanentError?.(err);
            return;
          }
          signInLost = true;
          continue;
        }
        if (isChatGone(err)) {
          callbacks.onPermanentError?.(err);
          return;
        }
        // transient (network drop, 5xx) — fall through to backoff
      }
      if (controller.signal.aborted) return;
      const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)]!;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  };

  void loop();
  return { stop: () => controller.abort() };
}
