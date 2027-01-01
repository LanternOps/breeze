import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  abortAiPlan,
  AiHttpError,
  continueAiSession,
  createAiSession,
  decideAiPlan,
  getAiApprovalMode,
  getChatModelChoices,
  interruptAiSession,
  listAiSessions,
  streamChat,
  StreamHttpError,
} from './aiChat';
import type { AiStreamEvent } from './aiChat';
import { refreshToken } from './api';
import { storeToken } from './auth';
import { fetchWithTimeout } from './fetchWithTimeout';
import { advanceSessionGeneration } from './sessionGeneration';

vi.mock('./serverConfig', () => ({
  getServerUrl: vi.fn().mockResolvedValue('https://api.test'),
}));

vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue('stale-token'),
}));

vi.mock('./fetchWithTimeout', () => ({
  fetchWithTimeout: vi.fn(),
}));

// api.ts pulls in Sentry/installation-id modules that don't exist in the node
// test environment — mock the whole module, we only need refreshToken.
vi.mock('./api', async () => {
  // Mock the low-level POST, but build the single-flight refresher from the
  // real factory around it, so these cases exercise the shared refresh logic
  // (persist, generation guard, null on failure) rather than a stand-in.
  const { createDetailedTokenRefresher } = await import('./tokenRefresh');
  const refreshToken = vi.fn();
  const refreshAccessTokenDetailed = createDetailedTokenRefresher(refreshToken);
  const refreshAccessToken = async () => {
    const r = await refreshAccessTokenDetailed();
    return r.kind === 'refreshed' ? r.token : null;
  };
  return { refreshToken, refreshAccessToken, refreshAccessTokenDetailed };
});

vi.mock('./auth', () => ({
  storeToken: vi.fn().mockResolvedValue(undefined),
}));

const fetchMock = vi.mocked(fetchWithTimeout);
const refreshMock = vi.mocked(refreshToken);
const storeTokenMock = vi.mocked(storeToken);

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** What refreshToken() throws on a definitive refusal: an ApiError with the 401. */
function refusal() {
  return Object.assign(new Error('Invalid refresh token'), { name: 'ApiError', statusCode: 401 });
}

const sessionsBody = { data: [{ id: 's1', title: 'hi', status: 'active', turnCount: 1, lastActivityAt: null, createdAt: 'now' }] };

beforeEach(() => {
  vi.clearAllMocks();
  storeTokenMock.mockResolvedValue(undefined);
});

describe('authedFetch 401 refresh-and-retry (via listAiSessions)', () => {
  it('does not refresh when the request succeeds', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(sessionsBody));

    const sessions = await listAiSessions();

    expect(sessions).toHaveLength(1);
    expect(refreshMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes on 401, persists the new token, and retries once with it', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse(sessionsBody));
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' });

    const sessions = await listAiSessions();

    expect(sessions).toHaveLength(1);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(storeTokenMock).toHaveBeenCalledWith('fresh-token');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    const retryHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBe('Bearer stale-token');
    expect(retryHeaders.Authorization).toBe('Bearer fresh-token');
  });

  it('surfaces the original 401 when the refresh itself fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));
    refreshMock.mockRejectedValueOnce(refusal());

    await expect(listAiSessions()).rejects.toThrow('listAiSessions failed: 401');
    expect(fetchMock).toHaveBeenCalledTimes(1); // no retry without a new token
  });

  it('retries only once — a second 401 is returned, not re-refreshed', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' });

    await expect(listAiSessions()).rejects.toThrow('listAiSessions failed: 401');
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('still retries with the refreshed token when persisting it fails', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse(sessionsBody));
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' });
    storeTokenMock.mockRejectedValueOnce(new Error('Failed to store authentication token'));

    const sessions = await listAiSessions();

    expect(sessions).toHaveLength(1);
    const retryHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(retryHeaders.Authorization).toBe('Bearer fresh-token');
  });

  it('replays a POST retry with the same method, body, and CSRF header', async () => {
    const created = { id: 's9', title: null, orgId: 'o1', createdAt: 'now' };
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse(created));
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' });

    const session = await createAiSession({ title: 'hello' });

    expect(session.id).toBe('s9');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [retryUrl, retryInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(retryUrl).toBe(firstUrl);
    expect(retryInit.method).toBe('POST');
    expect(retryInit.body).toBe(firstInit.body);
    expect(retryInit.body).toBe(JSON.stringify({ title: 'hello' }));
    const retryHeaders = retryInit.headers as Record<string, string>;
    expect(retryHeaders['x-breeze-csrf']).toBe('1');
    expect(retryHeaders.Authorization).toBe('Bearer fresh-token');
  });

  it('clears the single-flight guard after a failed refresh so a later 401 refreshes again', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));
    refreshMock.mockRejectedValueOnce(refusal());
    await expect(listAiSessions()).rejects.toThrow('listAiSessions failed: 401');

    // A transient failure must not poison the guard: the next 401 refreshes.
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse(sessionsBody));
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' });

    const sessions = await listAiSessions();

    expect(sessions).toHaveLength(1);
    expect(refreshMock).toHaveBeenCalledTimes(2);
  });

  it('single-flights concurrent 401s into one refresh call', async () => {
    // Both concurrent requests 401 first, then both retries succeed.
    fetchMock.mockImplementation(async (_url, init) => {
      const headers = (init as RequestInit).headers as Record<string, string>;
      return headers.Authorization === 'Bearer fresh-token'
        ? jsonResponse(sessionsBody)
        : jsonResponse({ error: 'Unauthorized' }, 401);
    });
    let resolveRefresh: (v: { token: string }) => void;
    refreshMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRefresh = resolve; }),
    );

    const p1 = listAiSessions();
    const p2 = listAiSessions();
    // Let both initial requests hit the 401 and enter the refresh path.
    await new Promise((r) => setTimeout(r, 0));
    resolveRefresh!({ token: 'fresh-token' });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry or accept bearer persistence superseded while storeToken is slow', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));
    refreshMock.mockResolvedValueOnce({ token: 'fresh-from-a' });
    let releaseStore!: () => void;
    let markStoreStarted!: () => void;
    const storeStarted = new Promise<void>((resolve) => { markStoreStarted = resolve; });
    const storeRelease = new Promise<void>((resolve) => { releaseStore = resolve; });
    storeTokenMock.mockImplementationOnce(async () => {
      markStoreStarted();
      await storeRelease;
    });

    const staleRequest = listAiSessions();
    await storeStarted;
    advanceSessionGeneration();
    releaseStore();

    await expect(staleRequest).rejects.toThrow('listAiSessions failed: 401');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// streamChat SSE 401 refresh-and-reopen (#3140)
// ---------------------------------------------------------------------------

class FakeXhr {
  static instances: FakeXhr[] = [];
  method = '';
  url = '';
  headers: Record<string, string> = {};
  withCredentials = false;
  readyState = 0;
  status = 0;
  responseText = '';
  sentBody: string | null = null;
  abortCalled = false;
  onreadystatechange: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    FakeXhr.instances.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
    this.readyState = 1;
  }

  setRequestHeader(key: string, value: string): void {
    this.headers[key] = value;
  }

  // When set, the next send() throws synchronously (simulates platform-level
  // XHR failures on RN/Hermes). One-shot: cleared on use.
  static throwOnNextSend: Error | null = null;

  send(body: string): void {
    if (FakeXhr.throwOnNextSend) {
      const err = FakeXhr.throwOnNextSend;
      FakeXhr.throwOnNextSend = null;
      throw err;
    }
    this.sentBody = body;
  }

  abort(): void {
    this.abortCalled = true;
  }

  // Test helpers — simulate server behavior.
  emitChunk(status: number, text: string): void {
    this.status = status;
    this.responseText += text;
    this.readyState = 3;
    this.onreadystatechange?.();
  }

  finish(status: number, text = ''): void {
    this.status = status;
    this.responseText += text;
    this.readyState = 4;
    this.onreadystatechange?.();
  }
}

const flushAsync = () => new Promise((r) => setTimeout(r, 0));

function startStream(extra: { model?: { offeringId: string; options?: Record<string, string> }; retry?: boolean } = {}) {
  const events: AiStreamEvent[] = [];
  const onError = vi.fn();
  const onDone = vi.fn();
  const handle = streamChat({
    sessionId: 'sess-1',
    content: 'hello there',
    ...extra,
    onEvent: (e) => events.push(e),
    onError,
    onDone,
  });
  return { events, onError, onDone, handle };
}

describe('streamChat 401 refresh-and-reopen', () => {
  beforeEach(() => {
    FakeXhr.instances = [];
    FakeXhr.throwOnNextSend = null;
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
  });

  it('streams without refreshing when the token is still valid', async () => {
    const { events, onError, onDone } = startStream();
    await flushAsync();

    expect(FakeXhr.instances).toHaveLength(1);
    const xhr = FakeXhr.instances[0];
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('https://api.test/api/v1/ai/sessions/sess-1/messages');
    expect(xhr.headers.Authorization).toBe('Bearer stale-token');
    expect(xhr.headers.Accept).toBe('text/event-stream');
    expect(xhr.headers['x-breeze-csrf']).toBe('1');
    expect(xhr.sentBody).toBe(JSON.stringify({ content: 'hello there' }));

    xhr.emitChunk(200, 'event: content_delta\ndata: {"type":"content_delta","delta":"hi"}\n\n');
    xhr.finish(200, 'event: done\ndata: {"type":"done"}\n\n');

    expect(events).toEqual([
      { type: 'content_delta', delta: 'hi' },
      { type: 'done' },
    ]);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('refreshes on 401 at stream open and reopens once with the fresh token', async () => {
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' } as Awaited<ReturnType<typeof refreshToken>>);
    const { events, onError, onDone } = startStream();
    await flushAsync();

    // Real RN XHR delivers the 401 body incrementally at readyState 3
    // (status is already set at HEADERS_RECEIVED) before DONE — mirror that
    // sequence so the parse-skip guard is exercised where it matters.
    FakeXhr.instances[0].emitChunk(401, '{"error":"Unauthorized"}');
    FakeXhr.instances[0].finish(401);
    await flushAsync();

    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(storeTokenMock).toHaveBeenCalledWith('fresh-token');
    expect(FakeXhr.instances).toHaveLength(2);
    const retry = FakeXhr.instances[1];
    expect(retry.url).toBe(FakeXhr.instances[0].url);
    expect(retry.headers.Authorization).toBe('Bearer fresh-token');
    expect(retry.sentBody).toBe(FakeXhr.instances[0].sentBody);

    retry.emitChunk(200, 'event: content_delta\ndata: {"type":"content_delta","delta":"hi"}\n\n');
    retry.finish(200, 'event: done\ndata: {"type":"done"}\n\n');

    // The 401 body never reached callbacks; the retried stream did.
    expect(events).toEqual([
      { type: 'content_delta', delta: 'hi' },
      { type: 'done' },
    ]);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('surfaces the original 401 when the refresh fails, without reopening', async () => {
    refreshMock.mockRejectedValueOnce(refusal());
    const { events, onError, onDone } = startStream();
    await flushAsync();

    FakeXhr.instances[0].finish(401, '{"error":"Unauthorized"}');
    await flushAsync();

    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(FakeXhr.instances).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe('Unauthorized');
    expect(onDone).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  // #13507: a refresh with no verdict surfaces as temporary, not as the 401.
  it('surfaces a temporary 503 when the refresh gives no verdict, without reopening', async () => {
    refreshMock.mockRejectedValueOnce(Object.assign(new Error('Service temporarily unavailable'), { name: 'ApiError', statusCode: 503 }));
    const { onError, onDone } = startStream();
    await flushAsync();

    FakeXhr.instances[0].finish(401, '{"error":"Unauthorized"}');
    await flushAsync();

    expect(FakeXhr.instances).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    const err = onError.mock.calls[0][0] as Error & { status?: number };
    expect(err.status).toBe(503);
    expect(err.message).toMatch(/still signed in/i);
    expect(onDone).not.toHaveBeenCalled();
    expect(storeTokenMock).not.toHaveBeenCalled();
  });

  it('reopens only once — a second 401 surfaces without another refresh', async () => {
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' } as Awaited<ReturnType<typeof refreshToken>>);
    const { onError } = startStream();
    await flushAsync();

    FakeXhr.instances[0].finish(401, '{"error":"Unauthorized"}');
    await flushAsync();
    expect(FakeXhr.instances).toHaveLength(2);

    FakeXhr.instances[1].finish(401, '{"error":"Unauthorized"}');
    await flushAsync();

    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(FakeXhr.instances).toHaveLength(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe('Unauthorized');
  });

  it('does not reopen when aborted while the refresh is in flight', async () => {
    let resolveRefresh: (v: { token: string }) => void;
    refreshMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRefresh = resolve; }) as ReturnType<typeof refreshToken>,
    );
    const { onError, onDone, handle } = startStream();
    await flushAsync();

    FakeXhr.instances[0].finish(401, '{"error":"Unauthorized"}');
    await flushAsync();

    handle.abort();
    resolveRefresh!({ token: 'fresh-token' });
    await flushAsync();

    expect(FakeXhr.instances).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('abort() aborts the retried stream, not the dead 401 attempt', async () => {
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' } as Awaited<ReturnType<typeof refreshToken>>);
    const { handle } = startStream();
    await flushAsync();

    FakeXhr.instances[0].finish(401, '{"error":"Unauthorized"}');
    await flushAsync();
    expect(FakeXhr.instances).toHaveLength(2);

    handle.abort();
    expect(FakeXhr.instances[1].abortCalled).toBe(true);
  });

  it('surfaces a throw from the retried open via onError instead of hanging', async () => {
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' } as Awaited<ReturnType<typeof refreshToken>>);
    const { onError, onDone } = startStream();
    await flushAsync();

    FakeXhr.throwOnNextSend = new Error('send exploded');
    FakeXhr.instances[0].finish(401, '{"error":"Unauthorized"}');
    await flushAsync();

    // The retry attempt threw synchronously — the caller must still get an
    // error callback rather than a permanently "streaming" chat.
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe('send exploded');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('shares one single-flight refresh between a streamChat 401 and a concurrent authedFetch 401', async () => {
    // Replaying a rotated refresh token revokes the whole token family, so a
    // chat send racing a REST call at token expiry MUST coalesce into ONE
    // /auth/refresh across both paths.
    let resolveRefresh: (v: { token: string }) => void;
    refreshMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRefresh = resolve; }) as ReturnType<typeof refreshToken>,
    );
    fetchMock.mockImplementation(async (_url, init) => {
      const headers = (init as RequestInit).headers as Record<string, string>;
      return headers.Authorization === 'Bearer fresh-token'
        ? jsonResponse(sessionsBody)
        : jsonResponse({ error: 'Unauthorized' }, 401);
    });

    const { events, onDone } = startStream();
    const listPromise = listAiSessions();
    await flushAsync();

    // Both paths hit their 401 and enter the shared refresh.
    FakeXhr.instances[0].finish(401, '{"error":"Unauthorized"}');
    await flushAsync();
    resolveRefresh!({ token: 'fresh-token' });
    await flushAsync();

    expect(refreshMock).toHaveBeenCalledTimes(1);

    // Both paths retried with the fresh token.
    const sessions = await listPromise;
    expect(sessions).toHaveLength(1);
    expect(FakeXhr.instances).toHaveLength(2);
    expect(FakeXhr.instances[1].headers.Authorization).toBe('Bearer fresh-token');

    FakeXhr.instances[1].finish(200, 'event: done\ndata: {"type":"done"}\n\n');
    expect(events).toEqual([{ type: 'done' }]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('non-401 HTTP failures surface immediately without refreshing', async () => {
    const { onError } = startStream();
    await flushAsync();

    FakeXhr.instances[0].finish(500, '{"error":"boom"}');
    await flushAsync();

    expect(refreshMock).not.toHaveBeenCalled();
    expect(FakeXhr.instances).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe('boom');
  });
});

describe('action plan endpoints', () => {
  it('decideAiPlan POSTs the decision with the CSRF header and reports success', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, approved: true }));

    await expect(decideAiPlan('sess-1', true)).resolves.toEqual({ ok: true });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/api/v1/ai/sessions/sess-1/approve-plan');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ approved: true }));
    expect((init.headers as Record<string, string>)['x-breeze-csrf']).toBe('1');
  });

  it('decideAiPlan returns the status and server error on failure instead of throwing', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'No pending plan approval' }, 400));

    await expect(decideAiPlan('sess-1', false)).resolves.toEqual({
      ok: false,
      status: 400,
      error: 'No pending plan approval',
    });
  });

  it('decideAiPlan maps a transport failure to status 0', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Network request failed'));

    await expect(decideAiPlan('sess-1', true)).resolves.toEqual({
      ok: false,
      status: 0,
      error: 'Network request failed',
    });
  });

  it('abortAiPlan POSTs to abort-plan', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true }));

    await expect(abortAiPlan('sess-1')).resolves.toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/api/v1/ai/sessions/sess-1/abort-plan');
    expect(init.method).toBe('POST');
  });
});

describe('getAiApprovalMode', () => {
  it('reads the effective mode from GET /ai/usage', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ budget: { approvalMode: 'hybrid_plan' } }));

    await expect(getAiApprovalMode()).resolves.toBe('hybrid_plan');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/api/v1/ai/usage');
    expect(init.method ?? 'GET').toBe('GET');
  });

  it("asks for the open chat's org, so a partner-scope token gets that org's mode", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ budget: { approvalMode: 'action_plan' } }));

    await expect(getAiApprovalMode('org 1')).resolves.toBe('action_plan');
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/api/v1/ai/usage?orgId=org%201');
  });

  it('is null when the caller has no org budget', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ budget: null }));
    await expect(getAiApprovalMode()).resolves.toBeNull();
  });

  it('throws on an HTTP failure so the caller can show it could not load', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, 403));
    await expect(getAiApprovalMode()).rejects.toThrow(/403/);
  });
});

describe('streamChat plan events', () => {
  beforeEach(() => {
    FakeXhr.instances = [];
    FakeXhr.throwOnNextSend = null;
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
  });

  it('passes plan events through as typed events, not unknown', async () => {
    const { events } = startStream();
    await flushAsync();
    const xhr = FakeXhr.instances[0];
    xhr.emitChunk(
      200,
      'event: plan_approval_required\ndata: {"type":"plan_approval_required","planId":"p1","steps":[]}\n\n'
        + 'event: plan_step_start\ndata: {"type":"plan_step_start","planId":"p1","stepIndex":0,"toolName":"x"}\n\n'
        + 'event: plan_step_complete\ndata: {"type":"plan_step_complete","planId":"p1","stepIndex":0,"toolName":"x","isError":false}\n\n'
        + 'event: plan_complete\ndata: {"type":"plan_complete","planId":"p1","status":"completed"}\n\n',
    );

    expect(events.map((e) => e.type)).toEqual([
      'plan_approval_required',
      'plan_step_start',
      'plan_step_complete',
      'plan_complete',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Model picker wire contract (AI model registry W05, mirrored from the web)
// ---------------------------------------------------------------------------

const OFFERING = '22222222-2222-4222-8222-222222222222';
const choicesBody = {
  data: {
    surface: 'chat',
    allowUserChoice: true,
    defaultOfferingId: OFFERING,
    choices: [{
      offeringId: OFFERING,
      displayName: 'Opus',
      contextTokens: 1000000,
      funding: 'platform',
      priceHint: { inputCentsPerM: 500, outputCentsPerM: 2500, fast: null },
      thinkingMode: 'adaptive',
      options: { effort: ['low', 'high'], speed: ['standard'], budgetThinking: false },
      defaults: {},
      disabled: null,
    }],
    current: null,
  },
};

describe('getChatModelChoices', () => {
  it('GETs the chat menu for a session (never with an orgId)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(choicesBody));
    await expect(getChatModelChoices({ sessionId: 'sess-1' })).resolves.toEqual({ ok: true, choices: choicesBody.data });
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/api/v1/ai/models/choices/chat?sessionId=sess-1');
  });

  it('GETs the caller-org menu when there is no session yet', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(choicesBody));
    await getChatModelChoices({});
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe('https://api.test/api/v1/ai/models/choices/chat');
  });

  it('reports registry_unavailable instead of throwing', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'x', code: 'registry_unavailable' }, 503));
    await expect(getChatModelChoices({})).resolves.toEqual({ ok: false, status: 503, code: 'registry_unavailable' });
  });

  it('maps a transport failure to status 0', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Network request failed'));
    await expect(getChatModelChoices({})).resolves.toEqual({ ok: false, status: 0, code: null });
  });
});

describe('createAiSession with a model', () => {
  it('sends offeringId + options flat, like the web create', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 's2', title: null, orgId: 'o', createdAt: 'now' }, 201));
    await createAiSession({ model: { offeringId: OFFERING, options: { effort: 'high' } } });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ offeringId: OFFERING, options: { effort: 'high' } });
  });

  it('a refused create rejects with the status and parsed body, so the caller can classify it', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Not on your plan', code: 'plan_required' }, 409));
    const err = await createAiSession({ model: { offeringId: OFFERING } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiHttpError);
    expect((err as AiHttpError).status).toBe(409);
    expect((err as AiHttpError).body).toEqual({ error: 'Not on your plan', code: 'plan_required' });
    expect((err as AiHttpError).message).toMatch(/createAiSession failed: 409/);
  });

  it('sends an empty body without a model', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 's2', title: null, orgId: 'o', createdAt: 'now' }, 201));
    await createAiSession({});
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({});
  });

  it('forwards wispGrantId + orgId flat (Wisp W06 thread reply)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 's2', title: null, orgId: 'o1', createdAt: 'now' }, 201));
    await createAiSession({ wispGrantId: 'g1', orgId: 'o1' });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ wispGrantId: 'g1', orgId: 'o1' });
  });

  it('drops an undefined orgId (a partner-wide grant) from the body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 's2', title: null, orgId: 'o1', createdAt: 'now' }, 201));
    await createAiSession({ wispGrantId: 'g1', orgId: undefined });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ wispGrantId: 'g1' });
  });
});

describe('continueAiSession', () => {
  it('POSTs the model choice and returns the new session id', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: { sessionId: 'new-1' } }, 201));
    await expect(continueAiSession('sess-1', { offeringId: OFFERING })).resolves.toEqual({ ok: true, sessionId: 'new-1' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/api/v1/ai/sessions/sess-1/continue');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ model: { offeringId: OFFERING } });
  });

  it('returns the server error instead of throwing', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Not enough AI budget' }, 402));
    await expect(continueAiSession('sess-1', { offeringId: OFFERING })).resolves.toEqual({ ok: false, status: 402, error: 'Not enough AI budget' });
  });
});

describe('streamChat has one outcome', () => {
  const delta = 'event: content_delta\ndata: {"type":"content_delta","delta":"hi"}\n\n';

  beforeEach(() => {
    FakeXhr.instances = [];
    FakeXhr.throwOnNextSend = null;
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
  });

  async function opened(extra: Parameters<typeof startStream>[0] = {}) {
    const stream = startStream(extra);
    await flushAsync();
    return { ...stream, xhr: FakeXhr.instances[0] };
  }

  it('a connection that breaks mid-answer ends once (React Native reports DONE, then error)', async () => {
    const { xhr, onDone, onError } = await opened();
    xhr.emitChunk(200, delta);
    xhr.finish(200);
    xhr.onerror?.();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith({ sawDone: false, stopped: false });
    expect(onError).not.toHaveBeenCalled();
  });

  it('a connection that was never made is a network error, not "HTTP 0", and is told once', async () => {
    const { xhr, onDone, onError } = await opened();
    xhr.finish(0);
    xhr.onerror?.();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toBe('Network error');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('says when the answer was stopped', async () => {
    const { xhr, onDone } = await opened();
    xhr.emitChunk(200, 'event: done\ndata: {"type":"done","stopped":true}\n\n');
    xhr.finish(200);
    expect(onDone.mock.calls).toEqual([[{ sawDone: true, stopped: true }]]);
  });

  it('a second run of a stored message says so to the server', async () => {
    const { xhr } = await opened({ retry: true });
    expect(JSON.parse(xhr.sentBody!)).toEqual({ content: 'hello there', retry: true });
  });
});

describe('interruptAiSession', () => {
  it('POSTs to the interrupt route', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true }));
    expect(await interruptAiSession('s1')).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.test/api/v1/ai/sessions/s1/interrupt');
    expect((init as RequestInit).method).toBe('POST');
  });

  it('reports "no answer is running" and a lost connection instead of throwing', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Nothing to stop' }, 409));
    expect(await interruptAiSession('s1')).toMatchObject({ ok: false, status: 409 });
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    expect(await interruptAiSession('s1')).toMatchObject({ ok: false, status: 0 });
  });
});

describe('streamChat model choice + provenance', () => {
  beforeEach(() => {
    FakeXhr.instances = [];
    FakeXhr.throwOnNextSend = null;
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
  });

  it('carries the pending model choice on the message body', async () => {
    startStream({ model: { offeringId: OFFERING, options: { effort: 'low' } } });
    await flushAsync();
    expect(JSON.parse(FakeXhr.instances[0].sentBody!)).toEqual({ content: 'hello there', model: { offeringId: OFFERING, options: { effort: 'low' } } });
  });

  it('passes turn_model and model_refusal through as typed events', async () => {
    const { events } = startStream();
    await flushAsync();
    const turnModel = { requestedModel: 'a', requestedDisplayName: 'A', servedModel: 'a', servedDisplayName: 'A', fallbackUsed: false, appliedOptions: {}, fastDowngraded: false };
    FakeXhr.instances[0].emitChunk(
      200,
      `event: turn_model\ndata: ${JSON.stringify({ type: 'turn_model', turnModel })}\n\n`
        + `event: model_refusal\ndata: ${JSON.stringify({ type: 'model_refusal', category: null, alternatives: [{ offeringId: OFFERING, displayName: 'Opus' }], docsUrl: 'x' })}\n\n`,
    );
    expect(events.map((e) => e.type)).toEqual(['turn_model', 'model_refusal']);
  });

  it('surfaces an HTTP failure as a StreamHttpError carrying status and body', async () => {
    const { onError } = startStream();
    await flushAsync();
    const body = { error: 'switch', code: 'continuation_required', reason: 'cross_connection', recoverable: true, target: { offeringId: OFFERING, displayName: 'Opus' } };
    FakeXhr.instances[0].finish(409, JSON.stringify(body));
    const err = onError.mock.calls[0][0] as StreamHttpError;
    expect(err).toBeInstanceOf(StreamHttpError);
    expect(err.message).toBe('switch');
    expect(err.status).toBe(409);
    expect(err.body).toEqual(body);
  });
});

// #13507: a refresh with no verdict (503, 429, nothing arrived) fails the call
// as temporary, not with the original 401, and keeps the stored token for the
// next attempt.
describe('authedFetch when refresh gives no verdict (#13507)', () => {
  it.each([
    ['503', () => Object.assign(new Error('Service temporarily unavailable'), { name: 'ApiError', statusCode: 503 })],
    ['429', () => Object.assign(new Error('Too many'), { name: 'ApiError', statusCode: 429 })],
    ['network failure', () => new TypeError('Network request failed')],
  ])('a %s fails as a temporary 503 and the next call recovers', async (_label, failure) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401));
    refreshMock.mockRejectedValueOnce(failure());
    await expect(listAiSessions()).rejects.toThrow('listAiSessions failed: 503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(storeTokenMock).not.toHaveBeenCalled();

    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse(sessionsBody));
    refreshMock.mockResolvedValueOnce({ token: 'fresh-token' });
    await expect(listAiSessions()).resolves.toHaveLength(1);
    // The later attempt presented the same stored token.
    const bearers = fetchMock.mock.calls.map(([, init]) => ((init as RequestInit).headers as Record<string, string>).Authorization);
    expect(bearers).toEqual(['Bearer stale-token', 'Bearer stale-token', 'Bearer fresh-token']);
  });
});
