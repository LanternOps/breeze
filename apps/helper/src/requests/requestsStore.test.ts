// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/helperFetch', () => ({ helperRequest: vi.fn(), getTauriInvoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('./windowShowing', () => ({
  windowShowing: vi.fn(async () => true),
  windowFocused: vi.fn(async () => true),
  onWindowShown: vi.fn(() => () => {}),
}));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://api.example.test/', agent_id: 'a1' } };
  return { useChatStore: Object.assign(() => state, { getState: () => state }) };
});

import { listen } from '@tauri-apps/api/event';
import { getTauriInvoke, helperRequest } from '../lib/helperFetch';
import { windowFocused, windowShowing } from './windowShowing';
import { summary, thread } from './testFixtures';
import {
  listenForUnreadUpdates,
  REPLY_DRAFTS_KEY,
  REQUEST_DRAFT_KEY,
  REQUEST_TIMEOUT_MS,
  resetRequestsForTests,
  useRequestsStore,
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

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  resetRequestsForTests();
  vi.mocked(helperRequest).mockReset();
  vi.mocked(windowShowing).mockReset().mockResolvedValue(true);
  vi.mocked(windowFocused).mockReset().mockResolvedValue(true);
  vi.mocked(getTauriInvoke).mockReset().mockResolvedValue(null);
  vi.mocked(listen).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A response the test releases when it chooses. */
function deferred() {
  let release!: (v: unknown) => void;
  const promise = new Promise((r) => (release = r));
  return { promise, release };
}
const viewing = (id: string) => useRequestsStore.setState({ view: { kind: 'thread', id } });
const replyErr = (id: string) => useRequestsStore.getState().replyState[id]?.error ?? null;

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
    useRequestsStore.getState().show({ kind: 'form' });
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
    useRequestsStore.getState().show({ kind: 'form' });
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

  it('text typed while a send is in flight is kept with a new nonce', async () => {
    useRequestsStore.getState().setDraft({ text: 'Printer', blocking: true, contactHint: '' });
    const nonce = useRequestsStore.getState().draft.clientNonce;
    const d = deferred();
    vi.mocked(helperRequest).mockReturnValueOnce(d.promise as never).mockResolvedValueOnce(reply(200, thread()));
    const sending = useRequestsStore.getState().send();
    useRequestsStore.getState().setDraft({ text: 'Printer. Also the scanner.' });
    d.release(reply(201, summary()));
    await sending;
    const s = useRequestsStore.getState();
    expect(s.draft.text).toBe('Printer. Also the scanner.');
    expect(s.draft.clientNonce).not.toBe(nonce);
    expect(JSON.parse(sessionStorage.getItem(REQUEST_DRAFT_KEY)!).text).toBe('Printer. Also the scanner.');
  });

  it('a 200 replay of an earlier send lands in that thread like a 201', async () => {
    useRequestsStore.getState().show({ kind: 'form' });
    useRequestsStore.getState().setDraft({ text: 'Printer', blocking: true, contactHint: '' });
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(200, summary())).mockResolvedValueOnce(reply(200, thread()));
    await useRequestsStore.getState().send();
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: A });
    expect(sessionStorage.getItem(REQUEST_DRAFT_KEY)).toBeNull();
  });

  describe('an edit made after a send whose answer never came (#13460)', () => {
    const lost = new Error('connection reset');
    const filed = (body: string) => {
      const view = thread();
      view.messages[0]!.body = body;
      return reply(200, view);
    };
    const start = () => {
      useRequestsStore.getState().show({ kind: 'form' });
      useRequestsStore.getState().setDraft({ text: 'Printer', blocking: false, contactHint: '' });
    };
    const send = () => useRequestsStore.getState().send();
    const replyDraft = () => useRequestsStore.getState().replyDrafts[A];

    it('timeout, edit, Try again: the edited text is put in the reply box, marked as not sent', async () => {
      start();
      vi.mocked(helperRequest).mockRejectedValueOnce(lost).mockResolvedValueOnce(reply(200, summary())).mockResolvedValueOnce(filed('Printer'));
      await send();
      useRequestsStore.getState().setDraft({ text: 'Printer and scanner', blocking: true, contactHint: 'ext. 214' });
      // Also when the window was reloaded in between.
      resetRequestsForTests({ keepStorage: true });
      useRequestsStore.getState().show({ kind: 'form' });
      await send();
      const posts = calls().filter((c) => c.method === 'POST').map((c) => c.body as { clientNonce: string });
      expect(posts[1]!.clientNonce).toBe(posts[0]!.clientNonce);
      const s = useRequestsStore.getState();
      expect(s.view).toEqual({ kind: 'thread', id: A });
      expect(s.thread?.messages[0]?.body).toBe('Printer');
      expect(replyDraft()).toMatchObject({
        body: 'Printer and scanner\n\nThis is stopping me from working.\n\nBest way to reach me: ext. 214',
        earlierSent: true,
      });
      expect(JSON.parse(sessionStorage.getItem(REPLY_DRAFTS_KEY)!)[A].earlierSent).toBe(true);
      expect(s.draft.text).toBe('');
    });

    it('the first attempt never arrived: the edited text is filed and nothing is left over', async () => {
      start();
      vi.mocked(helperRequest).mockRejectedValueOnce(lost).mockResolvedValueOnce(reply(201, summary())).mockResolvedValueOnce(filed('Printer and scanner'));
      await send();
      useRequestsStore.getState().setDraft({ text: 'Printer and scanner' });
      await send();
      expect(calls()[1]!.body).toMatchObject({ text: 'Printer and scanner' });
      expect(replyDraft()).toBeUndefined();
    });

    it('sent again unedited, or after a clear refusal, leaves the reply box empty', async () => {
      start();
      vi.mocked(helperRequest).mockRejectedValueOnce(lost).mockResolvedValueOnce(reply(200, summary())).mockResolvedValueOnce(filed('Printer'));
      await send();
      await send();
      expect(replyDraft()).toBeUndefined();

      start();
      vi.mocked(helperRequest).mockResolvedValueOnce(reply(429));
      await send();
      expect(useRequestsStore.getState().draft.attempts).toBeUndefined();
    });

    it('after two versions without an answer, the thread shows which one was filed', async () => {
      for (const [body, left] of [['Printer', 'Scanner'], ['Scanner', undefined]] as const) {
        sessionStorage.clear();
        resetRequestsForTests();
        start();
        vi.mocked(helperRequest)
          .mockRejectedValueOnce(lost)
          .mockRejectedValueOnce(lost)
          .mockResolvedValueOnce(reply(200, summary()))
          .mockResolvedValueOnce(filed(body));
        await send();
        useRequestsStore.getState().setDraft({ text: 'Scanner' });
        await send();
        await send();
        expect(replyDraft()?.body).toBe(left);
      }
    });

    it('a reply already written on that request is kept', async () => {
      start();
      vi.mocked(helperRequest).mockRejectedValueOnce(lost).mockResolvedValueOnce(reply(200, summary())).mockResolvedValueOnce(filed('Printer'));
      await send();
      useRequestsStore.getState().setReplyDraft(A, 'Room 4');
      useRequestsStore.getState().setDraft({ text: 'Scanner' });
      await send();
      expect(replyDraft()?.body).toBe('Room 4\n\nScanner');
    });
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
    expect(replyErr(A)).toBe('rate_limited');
    expect(useRequestsStore.getState().replyDrafts[A]).toEqual({ body: 'Yes, orange light', clientNonce: nonce, sentWith: [] });
    await useRequestsStore.getState().reply(A);
    const posts = calls().filter((c) => c.method === 'POST');
    expect(posts.map((p) => p.url)).toEqual([`${API}/${A}/replies`, `${API}/${A}/replies`]);
    expect(posts[0]!.body).toEqual({ body: 'Yes, orange light', clientNonce: nonce });
    expect(posts[1]!.body).toEqual(posts[0]!.body);
    expect(useRequestsStore.getState().replyDrafts[A]).toBeUndefined();
    expect(replyErr(A)).toBeNull();
  });

  it('a folded reply preserves the draft and retries the same body and nonce on the head', async () => {
    viewing(A);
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
    viewing(A);
    useRequestsStore.getState().setReplyDraft(A, 'Still broken');
    const nonce = useRequestsStore.getState().replyDrafts[A]!.clientNonce;
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B }) }))
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: A }) }))
      .mockResolvedValueOnce(reply(200, thread({ id: B })));
    await useRequestsStore.getState().reply(A);
    expect(calls().filter((c) => c.method === 'POST')).toHaveLength(2);
    const s = useRequestsStore.getState();
    expect(replyErr(B)).toBe('moved');
    expect(s.replyDrafts[B]).toEqual({ body: 'Still broken', clientNonce: nonce, sentWith: [] });
    // The head is on screen, so the kept draft is where the person sees it.
    expect(s.view).toEqual({ kind: 'thread', id: B });
  });

  it('a reply on a closed request lands in the continuation thread', async () => {
    viewing(A);
    useRequestsStore.getState().setReplyDraft(A, 'It broke again');
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(201, { request: summary({ id: B }) }))
      .mockResolvedValueOnce(reply(200, thread({ id: B })));
    await useRequestsStore.getState().reply(A);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: B });
    expect(useRequestsStore.getState().replyDrafts[A]).toBeUndefined();
  });

  it('a nonce conflict keeps the text and the nonce, refetches the conversation and says it may already be sent', async () => {
    viewing(A);
    useRequestsStore.getState().setReplyDraft(A, 'Hello');
    const nonce = useRequestsStore.getState().replyDrafts[A]!.clientNonce;
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(409, { code: 'nonce_conflict' }))
      .mockResolvedValueOnce(reply(200, thread()));
    await useRequestsStore.getState().reply(A);
    expect(useRequestsStore.getState().replyDrafts[A]).toEqual({ body: 'Hello', clientNonce: nonce, sentWith: [] });
    expect(replyErr(A)).toBe('maybe_sent');
    expect(calls()[1]).toMatchObject({ method: 'GET', url: `${API}/${A}` });
  });

  it('text typed while a reply is in flight is kept with a new nonce', async () => {
    viewing(A);
    useRequestsStore.getState().setReplyDraft(A, 'First');
    const nonce = useRequestsStore.getState().replyDrafts[A]!.clientNonce;
    const d = deferred();
    vi.mocked(helperRequest).mockReturnValueOnce(d.promise as never).mockResolvedValueOnce(reply(200, thread()));
    const sending = useRequestsStore.getState().reply(A);
    useRequestsStore.getState().setReplyDraft(A, 'First and more');
    d.release(reply(201, { comment: { id: 'c2' } }));
    await sending;
    const kept = useRequestsStore.getState().replyDrafts[A]!;
    expect(kept.body).toBe('First and more');
    expect(kept.clientNonce).not.toBe(nonce);
  });

  it('leaving the thread during a reply keeps the new view', async () => {
    viewing(A);
    useRequestsStore.getState().setReplyDraft(A, 'Hi');
    const d = deferred();
    vi.mocked(helperRequest).mockReturnValueOnce(d.promise as never).mockResolvedValue(reply(200, thread()));
    const sending = useRequestsStore.getState().reply(A);
    useRequestsStore.getState().show({ kind: 'form' });
    d.release(reply(201, { comment: { id: 'c2' } }));
    await sending;
    expect(useRequestsStore.getState().view).toEqual({ kind: 'form' });
    expect(calls().filter((c) => c.method === 'GET')).toHaveLength(0);
  });

  it('a reply error on one request is not shown on another, and does not block it', async () => {
    viewing(A);
    useRequestsStore.getState().setReplyDraft(A, 'Hi');
    useRequestsStore.getState().setReplyDraft(B, 'Other');
    const d = deferred();
    vi.mocked(helperRequest).mockReturnValueOnce(d.promise as never);
    const sending = useRequestsStore.getState().reply(A);
    expect(useRequestsStore.getState().replyState[A]?.replying).toBe(true);
    expect(useRequestsStore.getState().replyState[B]?.replying ?? false).toBe(false);
    viewing(B);
    d.release(reply(429));
    await sending;
    expect(replyErr(A)).toBe('rate_limited');
    expect(replyErr(B)).toBeNull();
  });

  it('a moved reply draft is added to the head draft, not over it', async () => {
    viewing(A);
    useRequestsStore.getState().setReplyDraft(B, 'Head text');
    const headNonce = useRequestsStore.getState().replyDrafts[B]!.clientNonce;
    useRequestsStore.getState().setReplyDraft(A, 'Moved text');
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B }) }))
      .mockResolvedValueOnce(reply(500))
      .mockResolvedValueOnce(reply(200, thread({ id: B })));
    await useRequestsStore.getState().reply(A);
    expect(useRequestsStore.getState().replyDrafts[B]).toEqual({ body: 'Head text\n\nMoved text', clientNonce: headNonce });
    expect(useRequestsStore.getState().replyDrafts[A]).toBeUndefined();
  });

  it('a moved reply that is delivered leaves the head draft as it was', async () => {
    viewing(A);
    useRequestsStore.getState().setReplyDraft(B, 'Head text');
    useRequestsStore.getState().setReplyDraft(A, 'Moved text');
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B }) }))
      .mockResolvedValueOnce(reply(201, { comment: { id: 'c3' } }))
      .mockResolvedValueOnce(reply(200, thread({ id: B })));
    await useRequestsStore.getState().reply(A);
    expect(useRequestsStore.getState().replyDrafts[B]?.body).toBe('Head text');
    const posts = calls().filter((c) => c.method === 'POST');
    expect((posts[1]!.body as { body: string }).body).toBe('Moved text');
  });
});

describe('what the person is looking at', () => {
  it('out-of-order thread answers show the request opened last', async () => {
    const a = deferred();
    vi.mocked(helperRequest).mockImplementation(async (_c, url) =>
      url.endsWith(A) ? ((await a.promise) as never) : reply(200, thread({ id: B })),
    );
    const first = useRequestsStore.getState().open(A);
    await useRequestsStore.getState().open(B);
    a.release(reply(200, thread({ id: A })));
    await first;
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: B });
    expect(useRequestsStore.getState().thread?.request.id).toBe(B);
  });

  it('a request that is gone (404) says so', async () => {
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(404, { error: 'Request not found' }));
    await useRequestsStore.getState().open(A);
    expect(useRequestsStore.getState().threadError).toBe('gone');
  });
});

describe('timeouts', () => {
  it('a send with no answer times out to a network error, keeps the draft and nonce, and ignores a late answer', async () => {
    vi.useFakeTimers();
    useRequestsStore.getState().setDraft({ text: 'Help', blocking: true, contactHint: '' });
    const nonce = useRequestsStore.getState().draft.clientNonce;
    const d = deferred();
    vi.mocked(helperRequest).mockReturnValueOnce(d.promise as never);
    const sending = useRequestsStore.getState().send();
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await sending;
    let s = useRequestsStore.getState();
    expect(s.sending).toBe(false);
    expect(s.sendError).toBe('network');
    expect(s.draft).toMatchObject({ text: 'Help', clientNonce: nonce });
    d.release(reply(201, summary()));
    await vi.advanceTimersByTimeAsync(10);
    s = useRequestsStore.getState();
    expect(s.draft).toMatchObject({ text: 'Help', clientNonce: nonce });
    expect(s.view).toEqual({ kind: 'list' });
  });
});

describe('read state', () => {
  beforeEach(() => useRequestsStore.getState().setThreadOnScreen(true));

  it('marks read through the sequence given and clears the unread mark', async () => {
    vi.mocked(helperRequest)
      .mockResolvedValueOnce(reply(200, { requests: [summary({ unread: true })] }))
      .mockResolvedValueOnce(reply(200, { readSeq: '3' }));
    await useRequestsStore.getState().load();
    await useRequestsStore.getState().markRead(A, '3');
    expect(calls()[1]).toEqual({ url: `${API}/${A}/read`, method: 'POST', body: { throughSeq: '3' } });
    expect(useRequestsStore.getState().requests?.[0]?.unread).toBe(false);
  });

  it('a hidden or minimized window acknowledges nothing', async () => {
    useRequestsStore.getState().setThreadOnScreen(true);
    vi.mocked(windowShowing).mockResolvedValue(false);
    await useRequestsStore.getState().markRead(A, '3');
    expect(helperRequest).not.toHaveBeenCalled();
    vi.mocked(windowShowing).mockResolvedValue(true);
    vi.mocked(helperRequest).mockResolvedValue(reply(200, { readSeq: '3' }));
    await useRequestsStore.getState().markRead(A, '3');
    expect(calls()).toEqual([{ url: `${API}/${A}/read`, method: 'POST', body: { throughSeq: '3' } }]);
  });

  it('does not acknowledge the same sequence twice', async () => {
    vi.mocked(helperRequest).mockResolvedValue(reply(200, { readSeq: '3' }));
    await useRequestsStore.getState().markRead(A, '3');
    await useRequestsStore.getState().markRead(A, '3');
    expect(helperRequest).toHaveBeenCalledTimes(1);
  });

  it('a folded read displays the head before marking its returned activity sequence read', async () => {
    viewing(A);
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

  it('with no thread on screen nothing is acknowledged or displayed', async () => {
    useRequestsStore.getState().setThreadOnScreen(false);
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(409, { code: 'request_moved', request: summary({ id: B }) }));
    await useRequestsStore.getState().markRead(A, '3');
    expect(helperRequest).not.toHaveBeenCalled();
  });

  it('a second move on read is not followed', async () => {
    viewing(A);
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
  it('no request text, subject, number or id reaches a log line or localStorage, from any store action', async () => {
    const logged: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(...args));
    }
    const secretSummary = summary({ id: B, subject: 'SECRET-SUBJECT', number: 'T-SECRET' });
    vi.mocked(helperRequest)
      // send: refused, then a network failure
      .mockResolvedValueOnce(reply(500, { error: 'SECRET-TEXT' }))
      .mockRejectedValueOnce(new Error(`failed ${API}/${A} SECRET-TEXT`))
      // load
      .mockRejectedValueOnce(new Error(`failed ${API}`))
      // open: not found, then refused
      .mockResolvedValueOnce(reply(404, { error: 'Request not found' }))
      .mockResolvedValueOnce(reply(500, { error: 'SECRET-SUBJECT' }))
      // reply: moved, then refused on the head, then the head's thread
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: secretSummary }))
      .mockResolvedValueOnce(reply(500))
      .mockResolvedValueOnce(reply(500))
      // markRead: moved, the head's thread refused
      .mockResolvedValueOnce(reply(409, { code: 'request_moved', request: secretSummary }))
      .mockResolvedValueOnce(reply(500))
      // markRead: refused
      .mockResolvedValueOnce(reply(500));
    useRequestsStore.getState().setDraft({ text: 'SECRET-TEXT', blocking: true, contactHint: 'SECRET-HINT' });
    await useRequestsStore.getState().send();
    await useRequestsStore.getState().send();
    await useRequestsStore.getState().load();
    await useRequestsStore.getState().open(A);
    await useRequestsStore.getState().open(A);
    viewing(A);
    useRequestsStore.getState().setReplyDraft(A, 'SECRET-REPLY');
    await useRequestsStore.getState().reply(A);
    viewing(A);
    useRequestsStore.getState().setThreadOnScreen(true);
    await useRequestsStore.getState().markRead(A, '3');
    await useRequestsStore.getState().markRead(A, '4');
    expect(helperRequest).toHaveBeenCalledTimes(11);
    const text = JSON.stringify(logged.map((x) => (x instanceof Error ? x.message : x)));
    for (const secret of ['SECRET', A, B, 'T-1042']) expect(text).not.toContain(secret);
    expect(JSON.stringify({ ...localStorage })).not.toMatch(/SECRET|1111|2222/);
  });
});

describe('requests from the chat (#13240 W07)', () => {
  const S = '9b1d3c5e-7f21-4a63-8b45-c6d7e8f90a1b';
  const N = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f';
  const input = { subject: ' Printer offline ', text: ' It stopped. ', wantsPerson: true, sessionId: S, clientNonce: N };

  it('sends entryPoint chat with the subject, session and the caller nonce, writes no draft, and lists the request', async () => {
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(201, summary()));
    const outcome = await useRequestsStore.getState().sendFromChat(input);
    expect(outcome).toEqual({ ok: true, request: summary(), replayed: false });
    expect(calls()).toEqual([
      { url: API, method: 'POST', body: { entryPoint: 'chat', subject: 'Printer offline', text: 'It stopped.', wantsPerson: true, sessionId: S, clientNonce: N } },
    ]);
    expect(useRequestsStore.getState().requests?.[0]?.id).toBe(A);
    expect(sessionStorage.getItem(REQUEST_DRAFT_KEY)).toBeNull();
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
  });

  it('a nonce conflict reads as maybe sent, for the chat and the form alike', async () => {
    vi.mocked(helperRequest).mockResolvedValue(reply(409, { code: 'nonce_conflict' }));
    expect(await useRequestsStore.getState().sendFromChat(input)).toEqual({ ok: false, error: 'maybe_sent' });
    useRequestsStore.getState().setDraft({ text: 'Printer', blocking: false });
    await useRequestsStore.getState().send();
    expect(useRequestsStore.getState().sendError).toBe('maybe_sent');
    expect(useRequestsStore.getState().draft.text).toBe('Printer');
  });

  it('times out like the form: a network error after REQUEST_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    vi.mocked(helperRequest).mockImplementationOnce(() => new Promise(() => {}) as never);
    const pending = useRequestsStore.getState().sendFromChat(input);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(await pending).toEqual({ ok: false, error: 'network' });
  });
});

describe('a draft started from an assistant proposal', () => {
  it('keeps wantsPerson across a reload and sends it with the form', async () => {
    useRequestsStore.getState().setDraft({ text: 'Printer', blocking: false, wantsPerson: true });
    resetRequestsForTests({ keepStorage: true });
    expect(useRequestsStore.getState().draft.wantsPerson).toBe(true);
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(201, summary()));
    await useRequestsStore.getState().send();
    expect(calls()[0]!.body).toMatchObject({ entryPoint: 'form', text: 'Printer', wantsPerson: true });
    expect(useRequestsStore.getState().draft.wantsPerson).toBeUndefined();
  });

  it('a form draft without it sends no wantsPerson', async () => {
    useRequestsStore.getState().setDraft({ text: 'Printer', blocking: false });
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(201, summary()));
    await useRequestsStore.getState().send();
    expect(calls()[0]!.body).not.toHaveProperty('wantsPerson');
  });
});

describe('the unread count from Rust (#13240 W08)', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  type Handler = (ev: { payload: unknown }) => void;

  /** Inside Tauri: `invoke` is recorded and `listen` keeps the handler. */
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  function inTauri() {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const invoke = vi.fn(async () => undefined);
    vi.mocked(getTauriInvoke).mockResolvedValue(invoke as never);
    const handlers: Record<string, Handler> = {};
    const stop = vi.fn();
    vi.mocked(listen).mockImplementation((async (event: string, handler: Handler) => {
      handlers[event] = handler;
      return stop;
    }) as never);
    return { invoke, handlers, stop };
  }

  it('reloads the list when Rust says the count changed and the window is showing', async () => {
    const { handlers } = inTauri();
    const off = listenForUnreadUpdates();
    await flush();
    expect(Object.keys(handlers)).toEqual(['requests-unread-updated']);
    vi.mocked(helperRequest).mockResolvedValue(reply(200, { requests: [summary({ id: A, unread: true })] }));
    handlers['requests-unread-updated']!({ payload: { count: 1 } });
    await flush();
    await flush();
    expect(calls()).toEqual([{ url: API, method: 'GET', body: undefined }]);
    expect(useRequestsStore.getState().requests?.map((r) => r.id)).toEqual([A]);
    off();
  });

  it('does not reload while the window is hidden', async () => {
    const { handlers } = inTauri();
    const off = listenForUnreadUpdates();
    await flush();
    vi.mocked(windowShowing).mockResolvedValue(false);
    handlers['requests-unread-updated']!({ payload: { count: 3 } });
    await flush();
    await flush();
    expect(calls()).toEqual([]);
    off();
  });

  it('stops listening when unsubscribed, even before the listener is up', async () => {
    const { stop } = inTauri();
    const early = listenForUnreadUpdates();
    early();
    await flush();
    // Either never subscribed or subscribed and stopped: nothing stays live.
    expect(vi.mocked(listen).mock.calls.length).toBe(stop.mock.calls.length);
    const before = stop.mock.calls.length;
    const late = listenForUnreadUpdates();
    await flush();
    expect(stop.mock.calls.length).toBe(before);
    late();
    expect(stop.mock.calls.length).toBe(before + 1);
  });

  it('outside Tauri there is nothing to listen to', async () => {
    const off = listenForUnreadUpdates();
    await flush();
    expect(listen).not.toHaveBeenCalled();
    off();
  });

  it('one update on an open thread with a newer reply acknowledges once and refreshes once', async () => {
    const { handlers, invoke } = inTauri();
    useRequestsStore.setState({
      view: { kind: 'thread', id: A },
      threadOnScreen: true,
      thread: thread({ id: A, unread: false, activitySeq: '5' }),
    });
    vi.mocked(helperRequest).mockImplementation((async (_cfg: unknown, url: string, opts: { method?: string }) => {
      if (opts.method === 'POST') return reply(200, { readSeq: '7' });
      if (url === API) return reply(200, { requests: [summary({ id: A, unread: true })] });
      return reply(200, thread({ id: A, unread: true, activitySeq: '7' }));
    }) as never);
    const off = listenForUnreadUpdates();
    await flush();
    handlers['requests-unread-updated']!({ payload: { count: 1 } });
    for (let i = 0; i < 6; i++) await flush();
    // Rust answers the refresh with another update: no second round.
    handlers['requests-unread-updated']!({ payload: { count: 0 } });
    for (let i = 0; i < 6; i++) await flush();
    const posts = calls().filter((c) => c.method === 'POST');
    expect(posts).toEqual([{ url: `${API}/${A}/read`, method: 'POST', body: { throughSeq: '7' } }]);
    expect(invoke.mock.calls).toEqual([['requests_unread_refresh']]);
    expect(useRequestsStore.getState().thread?.request.activitySeq).toBe('7');
    off();
  });

  it('an update while the window shows but is not in front refreshes the thread and marks nothing read', async () => {
    const { handlers, invoke } = inTauri();
    vi.mocked(windowFocused).mockResolvedValue(false);
    useRequestsStore.setState({
      view: { kind: 'thread', id: A },
      threadOnScreen: true,
      thread: thread({ id: A, unread: false, activitySeq: '5' }),
    });
    vi.mocked(helperRequest).mockImplementation((async (_cfg: unknown, url: string, opts: { method?: string }) => {
      if (opts.method === 'POST') return reply(200, { readSeq: '7' });
      if (url === API) return reply(200, { requests: [summary({ id: A, unread: true })] });
      return reply(200, thread({ id: A, unread: true, activitySeq: '7' }));
    }) as never);
    const off = listenForUnreadUpdates();
    await flush();
    handlers['requests-unread-updated']!({ payload: { count: 1 } });
    for (let i = 0; i < 6; i++) await flush();
    expect(calls().map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${API}`, `GET ${API}/${A}`]);
    expect(invoke).not.toHaveBeenCalled();
    expect(useRequestsStore.getState().thread?.request).toMatchObject({ activitySeq: '7', unread: true });
    off();
  });

  it('an update on an open thread that is already read sends no read and asks for no refresh', async () => {
    const { handlers, invoke } = inTauri();
    useRequestsStore.setState({
      view: { kind: 'thread', id: A },
      threadOnScreen: true,
      thread: thread({ id: A, unread: false, activitySeq: '5' }),
    });
    vi.mocked(helperRequest).mockImplementation((async (_cfg: unknown, url: string, opts: { method?: string }) => {
      if (opts.method === 'POST') return reply(200, { readSeq: '5' });
      if (url === API) return reply(200, { requests: [summary({ id: A, unread: false })] });
      return reply(200, thread({ id: A, unread: false, activitySeq: '5' }));
    }) as never);
    const off = listenForUnreadUpdates();
    await flush();
    handlers['requests-unread-updated']!({ payload: { count: 0 } });
    for (let i = 0; i < 6; i++) await flush();
    expect(calls().filter((c) => c.method === 'POST')).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    off();
  });

  it('asks Rust to refresh the count after marking a thread read', async () => {
    const { invoke } = inTauri();
    useRequestsStore.setState({ threadOnScreen: true });
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(200, { readSeq: '7' }));
    await useRequestsStore.getState().markRead(A, '7');
    await flush();
    expect(invoke).toHaveBeenCalledWith('requests_unread_refresh');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('does not ask for a refresh when the read was not acknowledged', async () => {
    const { invoke } = inTauri();
    useRequestsStore.setState({ threadOnScreen: true });
    vi.mocked(helperRequest).mockResolvedValueOnce(reply(503));
    await useRequestsStore.getState().markRead(A, '7');
    await flush();
    expect(invoke).not.toHaveBeenCalled();
  });
});
