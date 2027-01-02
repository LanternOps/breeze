import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from './auth';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from './ticketSessionStore';
import type { TicketDetail } from '../components/tickets/ticketConfig';
import { showToast } from '../components/shared/Toast';

// #14905: two people answer the same customer. What others did since this person began to write.

vi.mock('./auth', async () => {
  const { create } = await import('zustand');
  return {
    fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
    useAuthStore: create(() => ({ user: { id: 'u1' }, sessionGeneration: 1 })),
  };
});
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../lib/navigation', () => ({ navigateTo: vi.fn() }));

const request = vi.mocked(fetchWithAuth);
const state = useTicketSessionStore.getState;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const comment = (over = {}) => ({
  id: 'c-2', userId: 'u2', portalUserId: null, authorName: 'Sam', authorType: 'internal', authorRole: 'technician', commentType: 'comment',
  content: 'Done', isPublic: true, oldValue: null, newValue: null, createdAt: '2026-06-15T08:30:00.000Z', ...over,
});
const change = (over = {}) => comment({ id: 's-2', commentType: 'status_change', isPublic: false, oldValue: 'open', newValue: 'resolved', ...over });
const ticket = (comments: unknown[] = [], over = {}) => ({ id: 't1', status: 'open', statusName: null, comments, ...over }) as unknown as TicketDetail;
let read: () => Promise<Response>;
const answer = (...args: Parameters<typeof ticket>) => { read = async () => json({ data: ticket(...args) }); };
const posts = () => request.mock.calls.filter(([, init]) => init?.method === 'POST').length;
const reads = () => request.mock.calls.filter(([, init]) => !init?.method).length;
const reload = vi.fn();
let leave: () => void;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-06-15T08:00:00.000Z') });
  vi.clearAllMocks();
  sessionStorage.clear();
  resetTicketSessionStoreForTests();
  useAuthStore.setState({ user: { id: 'u1' } as never });
  answer();
  request.mockReset().mockImplementation(async (_url, init) => (init?.method === 'POST' ? json({ success: true }) : read()));
  leave = state().registerPage('t1', reload);
  state().noteThreadShown('t1', ticket([comment({ id: 'c-1' })]));
  state().beginWriting('t1');
});
afterEach(() => { leave(); resetTicketSessionStoreForTests(); vi.useRealTimers(); });

describe('readOthers()', () => {
  it('an answer of another person is news, with the name and the time; the conversation is read again', async () => {
    answer([comment({ id: 'c-1' }), comment()]);
    await state().readOthers('t1');
    expect(state().othersNews.t1).toEqual({ answer: { name: 'Sam', at: '2026-06-15T08:30:00.000Z' } });
    expect(reload).toHaveBeenCalledTimes(1);
    // The same news again is no news: nothing is drawn or read again.
    state().noteThreadShown('t1', ticket([comment({ id: 'c-1' }), comment()]));
    const said = state().othersNews.t1;
    await state().readOthers('t1');
    expect(state().othersNews.t1).toBe(said);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a status that another person changed is news', async () => {
    answer([change()], { status: 'resolved', statusName: 'Fixed' });
    await state().readOthers('t1');
    expect(state().othersNews.t1).toEqual({ status: { status: 'resolved', name: 'Fixed' } });
  });

  it('a message of the customer is news too, and with it the status that it changed', async () => {
    const wrote = comment({ userId: null, portalUserId: 'p1', authorName: 'Pat', authorRole: 'requester' });
    answer([wrote, change({ userId: null, oldValue: 'resolved', newValue: 'open', createdAt: '2026-06-15T08:30:01.000Z' })], { statusName: 'Reopened' });
    await state().readOthers('t1');
    expect(state().othersNews.t1).toEqual({ customer: { at: '2026-06-15T08:30:00.000Z' }, status: { status: 'open', name: 'Reopened' } });
  });

  it.each([
    ['a note of somebody else', comment({ id: 'n-1', commentType: 'internal', isPublic: false })],
    ['an own reply of another tab', comment({ id: 'r-1', userId: 'u1' })],
  ])('%s is no news, and the conversation takes it all the same', async (_name, item) => {
    answer([comment({ id: 'c-1' }), item]);
    await state().readOthers('t1');
    expect(state().othersNews.t1).toBeUndefined();
    expect(reload).toHaveBeenCalledTimes(1);
    // On the page now: not again.
    state().noteThreadShown('t1', ticket([comment({ id: 'c-1' }), item]));
    await state().readOthers('t1');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('nothing new: nothing is read again', async () => {
    answer([comment({ id: 'c-1' })]);
    await state().readOthers('t1');
    expect(reload).not.toHaveBeenCalled();
  });

  it.each([
    ['their own reply', [comment({ userId: 'u1' })], {}],
    ['their own status change', [change({ userId: 'u1' })], { status: 'resolved' }],
    ['an internal note', [comment({ commentType: 'internal', isPublic: false })], {}],
    ['a deleted reply', [comment({ deleted: true })], {}],
    ['a status that was changed and put back', [change(), change({ id: 's-3', oldValue: 'resolved', newValue: 'open' })], {}],
    ['what was there before', [comment({ id: 'c-1' })], {}],
  ])('%s is none', async (_name, comments, over) => {
    answer(comments, over);
    await state().readOthers('t1');
    expect(state().othersNews.t1).toBeUndefined();
  });

  it('ends with the text, and a late read says nothing any more', async () => {
    let come!: (r: Response) => void;
    read = () => new Promise((resolve) => { come = resolve; });
    const reading = state().readOthers('t1');
    state().endWriting('t1');
    come(json({ data: ticket([comment()]) }));
    await reading;
    expect(state().othersNews.t1).toBeUndefined();
  });
});

describe('send() after a while', () => {
  const later = () => vi.advanceTimersByTime(31_000);

  it('a ticket that was read just now is not read again', async () => {
    await state().send('t1', 'Hello', true);
    expect([reads(), posts()]).toEqual([0, 1]);
  });

  it('reads once when the last read is older; nothing new: the reply goes out', async () => {
    later();
    await state().send('t1', 'Hello', true);
    expect([reads(), posts()]).toEqual([1, 1]);
  });

  it('somebody answered meanwhile: this press does not send, the next one does', async () => {
    const gone = state().showReplyBox('t1');
    later();
    answer([comment()]);
    await expect(state().send('t1', 'Hello', true)).rejects.toBeTruthy();
    expect(posts()).toBe(0);
    expect(state().othersNews.t1).toMatchObject({ answer: { name: 'Sam' } });
    expect(state().pendingSends.t1).toMatchObject([{ status: 'error', held: true, content: 'Hello' }]);
    expect(showToast).not.toHaveBeenCalled();
    later();
    await state().send('t1', 'Hello', true);
    expect(posts()).toBe(1);
    // Answered knowingly: the line goes, and only what comes after this is news.
    expect(state().othersNews.t1).toBeUndefined();
    gone();
  });

  it('the customer writes again and again: only the first press is held', async () => {
    const wrote = (id: string) => comment({ id, userId: null, authorRole: 'requester', createdAt: new Date().toISOString() });
    later();
    answer([wrote('k-1')]);
    await expect(state().send('t1', 'Hello', true)).rejects.toBeTruthy();
    later();
    answer([wrote('k-1'), wrote('k-2')]);
    await state().send('t1', 'Hello', true);
    expect(posts()).toBe(1);
  });

  it('held while its reply box is not on screen: one message says so', async () => {
    later();
    answer([comment()]);
    await expect(state().send('t1', 'Hello', true, words => `T-1: ${words}`)).rejects.toBeTruthy();
    expect(vi.mocked(showToast).mock.calls).toEqual([[{ type: 'warning', message: 'T-1: The reply was not sent yet. Press Send again to send it.' }]]);
  });

  it('news that stood there already does not hold the press', async () => {
    answer([comment()]);
    await state().readOthers('t1');
    later();
    await state().send('t1', 'Hello', true);
    expect(posts()).toBe(1);
  });

  it('a slow read holds the press for three seconds at most, a failed one not at all', async () => {
    later();
    read = () => new Promise(() => {});
    const sending = state().send('t1', 'Hello', true);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(posts()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    await sending;
    expect(posts()).toBe(1);
    later();
    read = () => Promise.reject(new TypeError('Failed to fetch'));
    await state().send('t1', 'Again', true);
    expect(posts()).toBe(2);
  });

  it('an internal note is never held', async () => {
    later();
    answer([comment()]);
    await state().send('t1', 'Note', false);
    expect([reads(), posts()]).toEqual([0, 1]);
  });
});
