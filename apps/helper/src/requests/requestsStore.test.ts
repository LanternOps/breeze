// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/helperFetch', () => ({ helperRequest: vi.fn() }));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://api.example.test/', agent_id: 'a1' } };
  return { useChatStore: Object.assign(() => state, { getState: () => state }) };
});

import { helperRequest } from '../lib/helperFetch';
import {
  REPLY_DRAFTS_KEY,
  REQUEST_DRAFT_KEY,
  resetRequestsForTests,
  useRequestsStore,
  type RequestSummary,
  type RequestThreadView,
} from './requestsStore';

const API = 'https://api.example.test/api/v1/helper/requests';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

type Call = { url: string; method: string; body: unknown };
const calls = (): Call[] =>
  vi.mocked(helperRequest).mock.calls.map(([, url, opts]) => ({
    url,
    method: opts.method ?? 'GET',
    body: opts.body ? JSON.parse(opts.body) : undefined,
  }));

const reply = (status: number, body: unknown = {}) => ({ ok: status >= 200 && status < 300, status, body: JSON.stringify(body) });

export function summary(over: Partial<RequestSummary> = {}): RequestSummary {
  return {
    id: A,
    number: 'T-1042',
    subject: 'Printer offline',
    state: 'open',
    createdAt: '2026-12-07T10:02:00.000Z',
    lastActivityAt: '2026-12-07T10:09:00.000Z',
    unread: false,
    lastReplyBy: null,
    ...over,
  };
}

export function thread(over: Partial<RequestSummary & { activitySeq: string }> = {}): RequestThreadView {
  return {
    request: { ...summary(over), activitySeq: over.activitySeq ?? '3' },
    messages: [
      { id: over.id ?? A, from: 'you', authorName: 'Dana', body: 'The printer is offline.', createdAt: '2026-12-07T10:02:00.000Z', attachments: [] },
      { id: 'c1', from: 'staff', authorName: 'Sam Rivera', body: 'Are you near it?', createdAt: '2026-12-07T10:09:00.000Z', attachments: [] },
    ],
    truncated: false,
    live: null,
    cursor: 'x',
  };
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  resetRequestsForTests();
  vi.mocked(helperRequest).mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('the request draft', () => {
  it('lives in sessionStorage with a nonce until a send succeeds', () => {
    useRequestsStore.getState().setDraft({ text: 'Printer', blocking: true, contactHint: 'ext. 214' });
    const stored = JSON.parse(sessionStorage.getItem(REQUEST_DRAFT_KEY)!);
    expect(stored).toMatchObject({ text: 'Printer', blocking: true, contactHint: 'ext. 214' });
    expect(stored.clientNonce).toMatch(/^[0-9a-f-]{36}$/);
    // A window reload reads it back.
    resetRequestsForTests({ keepStorage: true });
    expect(useRequestsStore.getState().draft).toEqual(stored);
  });

  it('the form sends text, blocking and contact hint with a nonce and lands in the new thread', async () => {
    useRequestsStore.getState().setDraft({ text: 'The printer is offline.', blocking: true, contactHint: ' ext. 214 ' });
    const nonce = useRequestsStore.getState().draft.clientNonce;
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(201, summary()))
      .mockResolvedValueOnce(reply(200, thread()));
    await useRequestsStore.getState().send();
    expect(calls()[0]).toEqual({
      url: API,
      method: 'POST',
      body: { entryPoint: 'form', text: 'The printer is offline.', blocking: true, contactHint: 'ext. 214', clientNonce: nonce },
    });
    expect(calls()[1]).toMatchObject({ url: `${API}/${A}`, method: 'GET' });
    const s = useRequestsStore.getState();
    expect(s.view).toEqual({ kind: 'thread', id: A });
    expect(s.thread?.request.id).toBe(A);
    expect(s.requests?.[0]?.id).toBe(A);
    expect(sessionStorage.getItem(REQUEST_DRAFT_KEY)).toBeNull();
    expect(s.draft.text).toBe('');
    expect(s.draft.clientNonce).not.toBe(nonce);
  });

  it('omits an empty contact hint', async () => {
    useRequestsStore.getState().setDraft({ text: 'Help', blocking: false, contactHint: '   ' });
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(201, summary())).mockResolvedValueOnce(reply(200, thread()));
    await useRequestsStore.getState().send();
    expect(calls()[0]!.body).not.toHaveProperty('contactHint');
    expect((calls()[0]!.body as { blocking: boolean }).blocking).toBe(false);
  });

  it('a failed send keeps the draft and the nonce', async () => {
    useRequestsStore.getState().setDraft({ text: 'The printer is offline.', blocking: false, contactHint: '' });
    vi.mocked(helperRequest)
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce(reply(201, summary()))
      .mockResolvedValueOnce(reply(200, thread()));
    await useRequestsStore.getState().send();
    let s = useRequestsStore.getState();
    expect(s.sendError).toBe('network');
    expect(s.draft.text).toBe('The printer is offline.');
    expect(JSON.parse(sessionStorage.getItem(REQUEST_DRAFT_KEY)!).text).toBe('The printer is offline.');
    await useRequestsStore.getState().send();
    const posts = calls().filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toEqual(posts[1]!.body);
    s = useRequestsStore.getState();
    expect(s.sendError).toBeNull();
    expect(s.view).toEqual({ kind: 'thread', id: A });
  });

  it.each([
    [reply(429, { error: 'Too many requests' }), 'rate_limited'],
    [reply(403, { code: 'requests_unavailable' }), 'unavailable'],
    [reply(409, { code: 'service_management_off' }), 'service_off'],
    [reply(401, { code: 'principal_required' }), 'reconnecting'],
    [reply(500, {}), 'failed'],
  ] as const)('a %o answer sets a specific error and keeps the draft', async (res, kind) => {
    useRequestsStore.getState().setDraft({ text: 'Help', blocking: true, contactHint: '' });
    const nonce = useRequestsStore.getState().draft.clientNonce;
    vi.mocked(helperRequest).mockResolvedValueOnce(res);
    await useRequestsStore.getState().send();
    const s = useRequestsStore.getState();
    expect(s.sendError).toBe(kind);
    expect(s.draft).toMatchObject({ text: 'Help', blocking: true, clientNonce: nonce });
  });

  it('a missing per-person credential (nothing sent) reads as reconnecting', async () => {
    useRequestsStore.getState().setDraft({ text: 'Help', blocking: true, contactHint: '' });
    vi.mocked(helperRequest).mockRejectedValueOnce('principal_unavailable');
    await useRequestsStore.getState().send();
    expect(useRequestsStore.getState().sendError).toBe('reconnecting');
    expect(useRequestsStore.getState().draft.text).toBe('Help');
  });

  it('does not send without text and a Yes or No', async () => {
    useRequestsStore.getState().setDraft({ text: 'Help', blocking: null, contactHint: '' });
    await useRequestsStore.getState().send();
    useRequestsStore.getState().setDraft({ text: '  ', blocking: true });
    await useRequestsStore.getState().send();
    expect(helperRequest).not.toHaveBeenCalled();
  });

  it('a second send while one is in flight sends nothing', async () => {
    useRequestsStore.getState().setDraft({ text: 'Help', blocking: true, contactHint: '' });
    let release!: (v: unknown) => void;
    vi.mocked(helperRequest).mockImplementationOnce(() => new Promise((r) => (release = r as (v: unknown) => void)));
    const first = useRequestsStore.getState().send();
    await useRequestsStore.getState().send();
    release(reply(500));
    await first;
    expect(helperRequest).toHaveBeenCalledTimes(1);
  });

  it('discardDraft clears the stored draft and starts a new nonce', () => {
    useRequestsStore.getState().setDraft({ text: 'Help', blocking: true });
    const nonce = useRequestsStore.getState().draft.clientNonce;
    useRequestsStore.getState().discardDraft();
    expect(sessionStorage.getItem(REQUEST_DRAFT_KEY)).toBeNull();
    expect(useRequestsStore.getState().draft).toMatchObject({ text: '', blocking: null, contactHint: '' });
    expect(useRequestsStore.getState().draft.clientNonce).not.toBe(nonce);
  });
});

describe('the list', () => {
  it('loads the summaries', async () => {
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(200, { requests: [summary(), summary({ id: B, state: 'done' })] }));
    await useRequestsStore.getState().load();
    expect(calls()[0]).toMatchObject({ url: API, method: 'GET' });
    expect(useRequestsStore.getState().requests?.map((r) => r.state)).toEqual(['open', 'done']);
    expect(useRequestsStore.getState().listError).toBeNull();
  });

  it('keeps the last list when a refresh fails', async () => {
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(200, { requests: [summary()] })).mockRejectedValueOnce(new Error('down'));
    await useRequestsStore.getState().load();
    await useRequestsStore.getState().load();
    expect(useRequestsStore.getState().requests).toHaveLength(1);
    expect(useRequestsStore.getState().listError).toBe('network');
  });
});

describe('replies', () => {
  it('a reply keeps its draft and nonce per request until it is accepted', async () => {
    useRequestsStore.getState().setReplyDraft(A, 'Yes, orange light');
    const nonce = useRequestsStore.getState().replyDrafts[A]!.clientNonce;
    expect(JSON.parse(sessionStorage.getItem(REPLY_DRAFTS_KEY)!)[A]).toEqual({ body: 'Yes, orange light', clientNonce: nonce });
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(429))
      .mockResolvedValueOnce(reply(201, { comment: { id: 'c2' } }))
      .mockResolvedValueOnce(reply(200, thread()));
    await useRequestsStore.getState().reply(A);
    expect(useRequestsStore.getState().replyError).toBe('rate_limited');
    expect(useRequestsStore.getState().replyDrafts[A]).toEqual({ body: 'Yes, orange light', clientNonce: nonce });
    await useRequestsStore.getState().reply(A);
    const posts = calls().filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.url)).toEqual([`${API}/${A}/replies`, `${API}/${A}/replies`]);
    expect(posts[0]!.body).toEqual({ body: 'Yes, orange light', clientNonce: nonce });
    expect(posts[1]!.body).toEqual(posts[0]!.body);
    expect(useRequestsStore.getState().replyDrafts[A]).toBeUndefined();
    expect(useRequestsStore.getState().replyError).toBeNull();
  });

  it('a folded reply preserves the draft and retries the same body and nonce on the head', async () => {
    useRequestsStore.getState().setReplyDraft(A, 'Still broken');
    const nonce = useRequestsStore.getState().replyDrafts[A]!.clientNonce;
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B }) }))
      .mockResolvedValueOnce(reply(201, { comment: { id: 'c9' } }))
      .mockResolvedValueOnce(reply(200, thread({ id: B })));
    await useRequestsStore.getState().reply(A);
    const posts = calls().filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.url)).toEqual([`${API}/${A}/replies`, `${API}/${B}/replies`]);
    expect(posts[1]!.body).toEqual({ body: 'Still broken', clientNonce: nonce });
    const s = useRequestsStore.getState();
    expect(s.view).toEqual({ kind: 'thread', id: B });
    expect(s.thread?.request.id).toBe(B);
    expect(s.replyDrafts[A]).toBeUndefined();
    expect(s.replyDrafts[B]).toBeUndefined();
  });

  it('a second move is not followed: the draft stays on the head and the person can retry', async () => {
    useRequestsStore.getState().setReplyDraft(A, 'Still broken');
    const nonce = useRequestsStore.getState().replyDrafts[A]!.clientNonce;
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B }) }))
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: A }) }));
    await useRequestsStore.getState().reply(A);
    expect(helperRequest).toHaveBeenCalledTimes(2);
    const s = useRequestsStore.getState();
    expect(s.replyError).toBe('moved');
    expect(s.replyDrafts[B]).toEqual({ body: 'Still broken', clientNonce: nonce });
  });

  it('a reply on a closed request lands in the continuation thread', async () => {
    useRequestsStore.getState().setReplyDraft(A, 'It broke again');
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(201, { request: summary({ id: B }) }))
      .mockResolvedValueOnce(reply(200, thread({ id: B })));
    await useRequestsStore.getState().reply(A);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: B });
    expect(useRequestsStore.getState().replyDrafts[A]).toBeUndefined();
  });

  it('a nonce conflict starts a new nonce and keeps the text', async () => {
    useRequestsStore.getState().setReplyDraft(A, 'Hello');
    const nonce = useRequestsStore.getState().replyDrafts[A]!.clientNonce;
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(409, { code: 'nonce_conflict' }));
    await useRequestsStore.getState().reply(A);
    const d = useRequestsStore.getState().replyDrafts[A]!;
    expect(d.body).toBe('Hello');
    expect(d.clientNonce).not.toBe(nonce);
    expect(useRequestsStore.getState().replyError).toBe('failed');
  });
});

describe('read state', () => {
  it('marks read through the sequence given and clears the unread mark', async () => {
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(200, { requests: [summary({ unread: true })] }))
      .mockResolvedValueOnce(reply(200, { readSeq: '3' }));
    await useRequestsStore.getState().load();
    await useRequestsStore.getState().markRead(A, '3');
    expect(calls()[1]).toEqual({ url: `${API}/${A}/read`, method: 'POST', body: { throughSeq: '3' } });
    expect(useRequestsStore.getState().requests?.[0]?.unread).toBe(false);
  });

  it('does not acknowledge the same sequence twice', async () => {
    vi.mocked(helperRequest).mockResolvedValue(reply(200, { readSeq: '3' }));
    await useRequestsStore.getState().markRead(A, '3');
    await useRequestsStore.getState().markRead(A, '3');
    expect(helperRequest).toHaveBeenCalledTimes(1);
  });

  it('a folded read displays the head before marking its returned activity sequence read', async () => {
    useRequestsStore.getState().setThreadOnScreen(true);
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B, unread: true }) }))
      .mockResolvedValueOnce(reply(200, thread({ id: B, activitySeq: '7', unread: true })))
      .mockResolvedValueOnce(reply(200, { readSeq: '7' }));
    const order: string[] = [];
    const stop = useRequestsStore.subscribe((s, prev) => {
      if (s.thread?.request.id === B && prev.thread?.request.id !== B) order.push('displayed');
    });
    vi.mocked(helperRequest).mockImplementation(async () => reply(500));
    await useRequestsStore.getState().markRead(A, '3');
    stop();
    const c = calls();
    expect(c.map((x) => `${x.method} ${x.url}`)).toEqual([
      `POST ${API}/${A}/read`,
      `GET ${API}/${B}`,
      `POST ${API}/${B}/read`,
    ]);
    expect(c[2]!.body).toEqual({ throughSeq: '7' });
    expect(order).toEqual(['displayed']);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: B });
  });

  it('a folded read with no thread on screen displays nothing and acknowledges nothing', async () => {
    useRequestsStore.getState().setThreadOnScreen(false);
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B }) }));
    await useRequestsStore.getState().markRead(A, '3');
    expect(helperRequest).toHaveBeenCalledTimes(1);
  });

  it('a second move on read is not followed', async () => {
    useRequestsStore.getState().setThreadOnScreen(true);
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B }) }))
      .mockResolvedValueOnce(reply(200, thread({ id: B, activitySeq: '7' })))
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: A }) }));
    await useRequestsStore.getState().markRead(A, '3');
    expect(helperRequest).toHaveBeenCalledTimes(3);
    expect(useRequestsStore.getState().threadError).toBe('moved');
  });
});

describe('privacy', () => {
  it('no request text, subject, number or id reaches a log line or localStorage', async () => {
    const logged: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(...args));
    }
    useRequestsStore.getState().setDraft({ text: 'SECRET-TEXT', blocking: true, contactHint: 'SECRET-HINT' });
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(500, { error: 'SECRET-TEXT' }))
      .mockRejectedValueOnce(new Error(`failed ${API}/${A}`))
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B, subject: 'SECRET-SUBJECT', number: 'T-SECRET' }) }))
      .mockResolvedValueOnce(reply(500));
    await useRequestsStore.getState().send();
    await useRequestsStore.getState().load();
    useRequestsStore.getState().setReplyDraft(A, 'SECRET-REPLY');
    await useRequestsStore.getState().reply(A);
    const text = JSON.stringify(logged.map((x) => (x instanceof Error ? x.message : x)));
    for (const secret of ['SECRET', A, B, 'T-1042']) expect(text).not.toContain(secret);
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/SECRET|1111|2222/);
  });
});
