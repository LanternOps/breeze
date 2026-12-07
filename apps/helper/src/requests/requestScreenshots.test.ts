// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../lib/helperFetch', () => ({
  helperRequest: vi.fn(),
  getTauriInvoke: vi.fn(async () => bridge.invoke),
  requireDevBearerToken: vi.fn(() => 'dev'),
}));
vi.mock('./windowShowing', () => ({ windowShowing: vi.fn(async () => true), onWindowShown: vi.fn(() => () => {}) }));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://api.example.test/', agent_id: 'a1' } };
  return { useChatStore: Object.assign(() => state, { getState: () => state }) };
});

import { helperRequest } from '../lib/helperFetch';
import type { PreparedImage } from './imagePrep';
import { REPLY_DRAFTS_KEY, resetRequestsForTests, useRequestsStore } from './requestsStore';
import { summary, thread } from './testFixtures';

const API = 'https://api.example.test/api/v1/helper/requests';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const X = '33333333-3333-4333-8333-333333333333';
const Y = '44444444-4444-4444-8444-444444444444';

const image = (): PreparedImage => ({
  blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
  contentType: 'image/png',
  width: 3,
  height: 1,
});
const json = (status: number, body: unknown = {}) => ({ ok: status >= 200 && status < 300, status, body: JSON.stringify(body) });
const uploaded = (id: string) => ({ status: 201, headers: {}, body: JSON.stringify({ id, filename: 's.png', contentType: 'image/png', byteSize: 3 }) });
const refused = (status: number, code: string, headers: Record<string, string> = {}) => ({
  status,
  headers,
  body: JSON.stringify({ code, error: 'server words' }),
});

/** JSON calls (create, reply, thread) in order. */
const jsonCalls = () =>
  vi.mocked(helperRequest).mock.calls.map(([, url, o]) => ({
    url: url.replace(API, ''),
    method: o.method ?? 'GET',
    body: o.body ? JSON.parse(o.body) : undefined,
  }));
const replies = () => jsonCalls().filter((c) => c.method === 'POST' && c.url.endsWith('/replies'));
const uploads = () => bridge.invoke.mock.calls.filter(([, a]) => (a as { request: { method: string } }).request.method === 'POST');

/** Route JSON calls by `METHOD path`; each value is a list of answers used in turn (the last repeats). */
function api(routes: Record<string, Array<unknown>>) {
  const used: Record<string, number> = {};
  vi.mocked(helperRequest).mockImplementation(async (_c, url, opts) => {
    const key = `${opts.method ?? 'GET'} ${url.replace(API, '') || '/'}`;
    const list = routes[key];
    if (!list) return json(404);
    const i = Math.min(used[key] ?? 0, list.length - 1);
    used[key] = (used[key] ?? 0) + 1;
    const v = list[i];
    if (v instanceof Error) throw v;
    return v as ReturnType<typeof json>;
  });
}

const state = () => useRequestsStore.getState();
const shot = (id: string) => state().shots[id];

beforeEach(() => {
  sessionStorage.clear();
  resetRequestsForTests();
  vi.mocked(helperRequest).mockReset();
  bridge.invoke.mockReset();
  vi.useRealTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function sendWithImage() {
  state().show({ kind: 'form' });
  state().setDraft({ text: 'The printer is offline.', blocking: false, contactHint: '' });
  state().setDraftImage(image());
  await state().send();
}

describe('sending a request with a screenshot', () => {
  it('nothing is uploaded until a screenshot is attached', async () => {
    api({ 'POST /': [json(201, summary())], [`GET /${A}`]: [json(200, thread())] });
    state().show({ kind: 'form' });
    state().setDraft({ text: 'Help', blocking: false, contactHint: '' });
    await state().send();
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(replies()).toHaveLength(0);
  });

  it('creates the request once, uploads, then replies with the attachment on a fresh nonce', async () => {
    api({
      'POST /': [json(201, summary())],
      [`POST /${A}/replies`]: [json(201, { comment: { id: 'c9' } })],
      [`GET /${A}`]: [json(200, thread())],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    const createNonce = state().draft.clientNonce;
    await sendWithImage();
    const calls = jsonCalls();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST ', `POST /${A}/replies`, `GET /${A}`]);
    expect(uploads()).toHaveLength(1);
    expect((uploads()[0]![1] as { request: { url: string } }).request.url).toBe(`${API}/${A}/attachments`);
    const reply = replies()[0]!.body;
    expect(reply).toMatchObject({ body: '', attachmentIds: [X] });
    expect(reply.clientNonce).not.toBe(createNonce);
    expect(shot(A)).toBeUndefined();
    expect(state().draftImage).toBeNull();
    expect(state().view).toEqual({ kind: 'thread', id: A });
  });

  it('a failed screenshot upload still opens the sent request with the retry line', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-07T10:00:00Z'), toFake: ['Date'] });
    api({ 'POST /': [json(201, summary())], [`GET /${A}`]: [json(200, thread())] });
    bridge.invoke.mockResolvedValueOnce(refused(503, 'storage_unavailable', { 'Retry-After': '30' }));
    await sendWithImage();
    expect(state().view).toEqual({ kind: 'thread', id: A });
    expect(state().thread?.request.id).toBe(A);
    expect(replies()).toHaveLength(0);
    expect(shot(A)).toMatchObject({
      followUp: true,
      attachmentId: null,
      error: 'storage_unavailable',
      retryAt: Date.parse('2026-12-07T10:00:30Z'),
      busy: false,
    });
    // The draft was sent; the image is kept on the request, not the form.
    expect(state().draft.text).toBe('');
    expect(state().draftImage).toBeNull();
  });

  it('Try again waits for Retry-After, then uploads and replies', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-07T10:00:00Z'), toFake: ['Date'] });
    api({
      'POST /': [json(201, summary())],
      [`GET /${A}`]: [json(200, thread())],
      [`POST /${A}/replies`]: [json(201, { comment: { id: 'c9' } })],
    });
    bridge.invoke.mockResolvedValueOnce(refused(429, 'rate_limited', { 'retry-after': '120' })).mockResolvedValueOnce(uploaded(X));
    await sendWithImage();
    await state().retryShot(A);
    expect(uploads()).toHaveLength(1);
    vi.setSystemTime(Date.parse('2026-12-07T10:02:00Z'));
    await state().retryShot(A);
    expect(uploads()).toHaveLength(2);
    expect(replies()[0]!.body).toMatchObject({ body: '', attachmentIds: [X] });
    expect(shot(A)).toBeUndefined();
  });

  it.each([
    ['the reply is refused', json(500, { error: 'x' })],
    ['the reply outcome is unknown', new Error('connection reset')],
  ])('when %s, Try again sends only the reply, with the same attachment and nonce', async (_name, failure) => {
    api({
      'POST /': [json(201, summary())],
      [`GET /${A}`]: [json(200, thread())],
      [`POST /${A}/replies`]: [failure, json(200, { comment: { id: 'c9' } })],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    await sendWithImage();
    expect(shot(A)).toMatchObject({ followUp: true, attachmentId: X, error: expect.any(String) });
    const first = replies()[0]!.body;
    await state().retryShot(A);
    expect(uploads()).toHaveLength(1);
    const [, second] = replies();
    expect(second!.body).toEqual(first);
    expect(first).toMatchObject({ body: '', attachmentIds: [X] });
    expect(shot(A)).toBeUndefined();
  });

  it('a pending attachment the server no longer holds is uploaded again with a fresh nonce', async () => {
    api({
      'POST /': [json(201, summary())],
      [`GET /${A}`]: [json(200, thread())],
      [`POST /${A}/replies`]: [json(400, { code: 'attachments_unavailable' }), json(201, { comment: { id: 'c9' } })],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X)).mockResolvedValueOnce(uploaded(Y));
    await sendWithImage();
    expect(shot(A)).toMatchObject({ attachmentId: null, error: 'failed' });
    await state().retryShot(A);
    const [first, second] = replies();
    expect(second!.body.attachmentIds).toEqual([Y]);
    expect(second!.body.clientNonce).not.toBe(first!.body.clientNonce);
  });

  it('pending attachment IDs survive leaving and re-entering the thread', async () => {
    api({
      'POST /': [json(201, summary())],
      [`GET /${A}`]: [json(200, thread())],
      [`POST /${A}/replies`]: [new Error('connection reset')],
      [`GET /${B}`]: [json(200, thread({ id: B }))],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    await sendWithImage();
    const before = shot(A);
    state().show({ kind: 'list' });
    await state().open(B);
    await state().open(A);
    expect(shot(A)).toEqual(before);
    expect(shot(A)?.attachmentId).toBe(X);
  });

  it('a failed create keeps the attached screenshot on the form', async () => {
    api({ 'POST /': [new Error('connection reset')] });
    await sendWithImage();
    expect(state().draftImage).not.toBeNull();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });
});

describe('replying with a screenshot', () => {
  beforeEach(() => {
    useRequestsStore.setState({ view: { kind: 'thread', id: A }, thread: thread() });
  });

  it('uploads at Send and replies with the text and the attachment on the draft nonce', async () => {
    api({ [`POST /${A}/replies`]: [json(201, { comment: { id: 'c9' } })], [`GET /${A}`]: [json(200, thread())] });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    state().setReplyDraft(A, 'Here it is');
    state().setShot(A, image());
    expect(bridge.invoke).not.toHaveBeenCalled();
    const nonce = state().replyDrafts[A]!.clientNonce;
    await state().reply(A);
    expect(replies()[0]!.body).toEqual({ body: 'Here it is', attachmentIds: [X], clientNonce: nonce });
    expect(shot(A)).toBeUndefined();
    expect(state().replyDrafts[A]).toBeUndefined();
  });

  it('an attachment-only reply is sent with no text', async () => {
    api({ [`POST /${A}/replies`]: [json(201, { comment: { id: 'c9' } })], [`GET /${A}`]: [json(200, thread())] });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    state().setShot(A, image());
    await state().reply(A);
    expect(replies()[0]!.body).toMatchObject({ body: '', attachmentIds: [X] });
  });

  it('a failed upload sends no reply and keeps the text and the image', async () => {
    api({});
    bridge.invoke.mockResolvedValueOnce(refused(413, 'dimensions_too_large'));
    state().setReplyDraft(A, 'Here it is');
    state().setShot(A, image());
    await state().reply(A);
    expect(replies()).toHaveLength(0);
    expect(state().replyDrafts[A]?.body).toBe('Here it is');
    expect(shot(A)).toMatchObject({ followUp: false, error: 'dimensions_too_large', attachmentId: null });
    expect(state().replyState[A]).toMatchObject({ replying: false });
  });

  it('a reply that must attach a pending image uses a fresh nonce; the same payload keeps its nonce', async () => {
    api({
      [`POST /${A}/replies`]: [new Error('connection reset'), new Error('connection reset'), json(200, { comment: { id: 'c9' } })],
      [`GET /${A}`]: [json(200, thread())],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    state().setReplyDraft(A, 'Printer still off');
    await state().reply(A); // text only; the outcome is unknown
    state().setShot(A, image());
    await state().reply(A); // now with the image: a new reply
    await state().reply(A); // the same reply again
    const [textOnly, withImage, again] = replies().map((r) => r.body);
    expect(textOnly).toEqual({ body: 'Printer still off', clientNonce: textOnly!.clientNonce });
    expect(withImage).toMatchObject({ body: 'Printer still off', attachmentIds: [X] });
    expect(withImage!.clientNonce).not.toBe(textOnly!.clientNonce);
    expect(again).toEqual(withImage);
    expect(uploads()).toHaveLength(1);
    // The attachment set the nonce was used with is kept with the draft until it is delivered.
    expect(JSON.parse(sessionStorage.getItem(REPLY_DRAFTS_KEY) ?? 'null')).toBeNull();
  });

  it('editing the text keeps the record of what the nonce was sent with', async () => {
    api({
      [`POST /${A}/replies`]: [new Error('connection reset'), json(201, { comment: { id: 'c9' } })],
      [`GET /${A}`]: [json(200, thread())],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    state().setReplyDraft(A, 'Printer still off');
    await state().reply(A); // text only; the outcome is unknown
    state().setReplyDraft(A, 'Printer still off, see the picture');
    expect(state().replyDrafts[A]?.sentWith).toEqual([]);
    state().setShot(A, image());
    await state().reply(A);
    const [first, second] = replies().map((r) => r.body);
    expect(second).toMatchObject({ body: 'Printer still off, see the picture', attachmentIds: [X] });
    expect(second!.clientNonce).not.toBe(first!.clientNonce);
    expect(uploads()).toHaveLength(1);
    expect(shot(A)).toBeUndefined();
  });

  it('clearing the box after a text-only send leaves no stored draft, and the next reply is new', async () => {
    api({
      [`POST /${A}/replies`]: [new Error('connection reset'), json(201, { comment: { id: 'c9' } })],
      [`GET /${A}`]: [json(200, thread())],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    state().setReplyDraft(A, 'Hello');
    await state().reply(A);
    state().setReplyDraft(A, '');
    expect(state().replyDrafts[A]).toBeUndefined();
    expect(JSON.parse(sessionStorage.getItem(REPLY_DRAFTS_KEY) ?? 'null')?.[A]).toBeUndefined();
    state().setShot(A, image());
    await state().reply(A);
    const [first, second] = replies().map((r) => r.body);
    expect(second).toMatchObject({ body: '', attachmentIds: [X] });
    expect(second!.clientNonce).not.toBe(first!.clientNonce);
  });

  it('clearing the box after an attachment send keeps that nonce for the retry', async () => {
    api({
      [`POST /${A}/replies`]: [new Error('connection reset'), json(200, { comment: { id: 'c9' } })],
      [`GET /${A}`]: [json(200, thread())],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    state().setReplyDraft(A, 'Look');
    state().setShot(A, image());
    await state().reply(A);
    state().setReplyDraft(A, '');
    expect(state().replyDrafts[A]).toMatchObject({ body: '', sentWith: [X] });
  });

  it('on a closed request the new head is shown and the screenshot is done', async () => {
    const head = summary({ id: B, number: 'T-1043' });
    api({ [`POST /${A}/replies`]: [json(201, { request: head })], [`GET /${B}`]: [json(200, thread({ id: B }))] });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    state().setShot(A, image());
    await state().reply(A);
    expect(state().view).toEqual({ kind: 'thread', id: B });
    expect(state().thread?.request.id).toBe(B);
    expect(state().requests?.[0]?.id).toBe(B);
    expect(shot(A)).toBeUndefined();
  });

  it('a follow-up screenshot is not added to a typed reply', async () => {
    api({ [`POST /${A}/replies`]: [json(201, { comment: { id: 'c9' } })], [`GET /${A}`]: [json(200, thread())] });
    useRequestsStore.setState({
      shots: { [A]: { image: image(), attachmentId: X, followUp: true, nonce: 'n', busy: false, error: 'failed', retryAt: null } },
    });
    state().setReplyDraft(A, 'Text only');
    await state().reply(A);
    expect(replies()[0]!.body).not.toHaveProperty('attachmentIds');
    expect(shot(A)?.attachmentId).toBe(X);
  });
});

describe('a request that moves keeps the text and the screenshot together', () => {
  const head = summary({ id: B, number: 'T-1043' });
  const moved = json(409, { code: 'request_moved', request: head });
  const postsTo = (id: string) => replies().filter((r) => r.url === `/${id}/replies`);
  const uploadUrls = () => uploads().map(([, a]) => (a as { request: { url: string } }).request.url);

  beforeEach(() => {
    useRequestsStore.setState({ view: { kind: 'thread', id: A }, thread: thread() });
  });

  it('a reply with its own screenshot moves to the head and stops; Send there uploads to the head', async () => {
    api({
      [`POST /${A}/replies`]: [moved],
      [`GET /${B}`]: [json(200, thread({ id: B }))],
      [`POST /${B}/replies`]: [json(201, { comment: { id: 'c9' } })],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X)).mockResolvedValueOnce(uploaded(Y));
    state().setReplyDraft(A, 'Here it is');
    state().setShot(A, image());
    await state().reply(A);
    // X belongs to A: it is never posted to B.
    expect(postsTo(B)).toHaveLength(0);
    expect(shot(A)).toBeUndefined();
    expect(shot(B)).toMatchObject({ followUp: false, attachmentId: null, busy: false });
    expect(state().replyDrafts[B]?.body).toBe('Here it is');
    expect(state().replyDrafts[A]).toBeUndefined();
    expect(state().view).toEqual({ kind: 'thread', id: B });
    const firstNonce = replies()[0]!.body.clientNonce;
    await state().reply(B);
    expect(uploadUrls()).toEqual([`${API}/${A}/attachments`, `${API}/${B}/attachments`]);
    expect(postsTo(B)[0]!.body).toMatchObject({ body: 'Here it is', attachmentIds: [Y] });
    expect(postsTo(B)[0]!.body.clientNonce).not.toBe(firstNonce);
  });

  it('an upload refused because the request moved takes the text and the screenshot to the head', async () => {
    api({ [`GET /${B}`]: [json(200, thread({ id: B }))] });
    bridge.invoke.mockResolvedValueOnce({ status: 409, headers: {}, body: JSON.stringify({ code: 'request_moved', request: head }) });
    state().setReplyDraft(A, 'Here it is');
    state().setShot(A, image());
    await state().reply(A);
    expect(replies()).toHaveLength(0);
    expect(shot(B)).toMatchObject({ followUp: false, attachmentId: null });
    expect(state().replyDrafts[B]?.body).toBe('Here it is');
    expect(state().view).toEqual({ kind: 'thread', id: B });
  });

  it('a follow-up from the form moves to the head; Try again there uploads to the head', async () => {
    api({
      'POST /': [json(201, summary())],
      [`POST /${A}/replies`]: [moved],
      [`GET /${A}`]: [json(200, thread())],
      [`GET /${B}`]: [json(200, thread({ id: B }))],
      [`POST /${B}/replies`]: [json(201, { comment: { id: 'c9' } })],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X)).mockResolvedValueOnce(uploaded(Y));
    await sendWithImage();
    expect(postsTo(B)).toHaveLength(0);
    expect(shot(A)).toBeUndefined();
    expect(shot(B)).toMatchObject({ followUp: true, attachmentId: null, nonce: null });
    await state().retryShot(B);
    expect(uploadUrls()).toEqual([`${API}/${A}/attachments`, `${API}/${B}/attachments`]);
    expect(postsTo(B)[0]!.body).toMatchObject({ body: '', attachmentIds: [Y] });
    expect(shot(B)).toBeUndefined();
  });

  it('when the head already holds a screenshot, the moving one is dropped and the head says so once', async () => {
    api({
      [`POST /${A}/replies`]: [moved],
      [`GET /${B}`]: [json(200, thread({ id: B }))],
    });
    bridge.invoke.mockResolvedValueOnce(uploaded(X));
    const headsOwn = image();
    state().setShot(B, headsOwn);
    state().setReplyDraft(A, 'Here it is');
    state().setShot(A, image());
    await state().reply(A);
    expect(shot(A)).toBeUndefined();
    expect(shot(B)?.image).toBe(headsOwn);
    expect(shot(B)).toMatchObject({ attachmentId: null, error: null });
    expect(state().shotsNotMoved).toEqual({ [B]: true });
    expect(state().replyDrafts[B]?.body).toBe('Here it is');
    expect(postsTo(B)).toHaveLength(0);
    state().dismissShotNotMoved(B);
    expect(state().shotsNotMoved).toEqual({});
  });
});
