import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from './auth';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from './ticketSessionStore';
import { clearTicketComposerDrafts } from '../lib/ticketComposerDrafts';
import { showToast } from '../components/shared/Toast';
import { secondLook } from '../lib/outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

// #14905: a reply whose answer was lost. The conversation says whether it was sent.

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
const json = (body: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers });
const NOW = Date.parse('2026-06-15T08:00:00.000Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();
const comment = (over = {}) => ({
  id: 'c-new', userId: 'u1', authorName: 'Alex', commentType: 'comment', content: 'On my way', isPublic: true,
  createdAt: at(300), deleted: false, attachments: [], ...over,
});

let post: () => Promise<Response>;
let read: () => Promise<Response>;
const lost = () => Promise.reject(new TypeError('Failed to fetch'));
const conversation = (...comments: unknown[]) => async () => json({ data: { id: 't1', comments } });
const posts = () => request.mock.calls.filter(([, init]) => init?.method === 'POST').length;
const reads = () => request.mock.calls.filter(([url, init]) => url === '/tickets/t1' && !init?.method).length;
const toasts = () => vi.mocked(showToast).mock.calls.map(([t]) => `${t.type}: ${t.message}`);
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  vi.clearAllMocks();
  sessionStorage.clear();
  clearTicketComposerDrafts();
  resetTicketSessionStoreForTests();
  useAuthStore.setState({ user: { id: 'u1' } as never });
  post = lost;
  read = conversation();
  request.mockReset().mockImplementation(async (_url, init) => (init?.method === 'POST' ? post() : read()));
});
afterEach(() => { resetTicketSessionStoreForTests(); vi.useRealTimers(); });

describe('send() without an answer', () => {
  it.each([
    ['no answer', lost],
    ['a gateway page', async () => new Response('<html>', { status: 504 })],
  ])('%s, and the reply is in the conversation: sent', async (_name, answer) => {
    post = answer;
    read = conversation(comment());
    useTicketSessionStore.setState({ attachments: { t1: [{ key: 'k', ticketId: 't1', name: 'a.png', size: 1, status: 'done', id: 'a1' }] } });
    read = conversation(comment({ attachments: [{ id: 'a1' }] }));
    await state().send('t1', 'On my way', true);
    expect(posts()).toBe(1);
    expect(state().pendingSends.t1).toEqual([]);
    expect(state().attachments.t1).toEqual([]);
    expect(toasts()).toEqual(['success: The reply was sent.']);
  });

  it('says it of an internal note, and names the ticket when the host does', async () => {
    read = conversation(comment({ isPublic: false, commentType: 'internal' }));
    await state().send('t1', 'On my way', false, (m) => `T-1: ${m}`);
    expect(toasts()).toEqual(['success: T-1: The internal note was added.']);
  });

  it.each([
    ['nothing new', []],
    ['the same words of another person', [comment({ userId: 'u2' })]],
    ['the same words of this person from before', [comment({ createdAt: at(-60_000) })]],
    ['the same words as an internal note', [comment({ isPublic: false, commentType: 'internal' })]],
    ['the same words, deleted', [comment({ deleted: true })]],
    ['other words', [comment({ content: 'On my' })]],
  ])('in the conversation is %s: not sent, said once', async (_name, comments) => {
    read = conversation(...comments);
    await expect(state().send('t1', 'On my way', true)).rejects.toMatchObject({ status: 0 });
    expect(toasts()).toEqual(['error: Not sent: The message is not in the conversation.']);
    expect(state().pendingSends.t1).toMatchObject([{ status: 'error', content: 'On my way', error: 'The message is not in the conversation.' }]);
    // Looked for twice: the server can still be at work at the first look.
    expect(reads()).toBe(2);
  });

  it('a reply without the files that went with it is another one', async () => {
    useTicketSessionStore.setState({ attachments: { t1: [{ key: 'k', ticketId: 't1', name: 'a.png', size: 1, status: 'done', id: 'a1' }] } });
    read = conversation(comment());
    await expect(state().send('t1', 'On my way', true)).rejects.toBeTruthy();
    expect(state().attachments.t1).toHaveLength(1);
  });

  it('measures with the clock of the server when that of this browser is wrong', async () => {
    const hour = 3_600_000;
    read = async () => json({ data: { id: 't1', comments: [comment({ createdAt: at(-hour - 30_000) })] } }, 200, { Date: new Date(NOW - hour).toUTCString() });
    await expect(state().send('t1', 'On my way', true)).rejects.toBeTruthy();
    read = async () => json({ data: { id: 't1', comments: [comment({ createdAt: at(-hour + 300) })] } }, 200, { Date: new Date(NOW - hour).toUTCString() });
    await state().send('t1', 'On my way', true);
  });

  it('a refusal is said with its reason, and nothing is read', async () => {
    post = async () => json({ error: 'The ticket is closed' }, 409);
    await expect(state().send('t1', 'On my way', true)).rejects.toMatchObject({ status: 409 });
    expect(toasts()).toEqual(['error: The ticket is closed']);
    expect(reads()).toBe(0);
  });

  it('while no read works the send waits; "online" reads again', async () => {
    read = lost;
    const done = state().send('t1', 'On my way', true);
    await flush();
    expect(state().pendingSends.t1).toMatchObject([{ status: 'sending', check: 'unread', content: 'On my way' }]);
    expect(toasts()).toEqual([]);
    read = conversation(comment());
    window.dispatchEvent(new Event('online'));
    await done;
    expect(posts()).toBe(1);
    expect(toasts()).toEqual(['success: The reply was sent.']);
  });

  it('Retry reads again; coming back to the window does too', async () => {
    read = lost;
    const done = state().send('t1', 'On my way', true).catch(() => 'not sent');
    await flush();
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(reads()).toBe(2);
    read = conversation();
    state().checkSendAgain('t1', state().pendingSends.t1![0]!.key);
    expect(await done).toBe('not sent');
    expect(reads()).toBe(4); // and the second look
  });

  describe('the server stored it after the last look', () => {
    const ok = async () => json({ success: true });
    /** Lost, looked for twice and not found. */
    const miss = (isPublic = true, text = 'On my way') => expect(state().send('t1', text, isPublic)).rejects.toBeTruthy();
    const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

    it.each([
      ['a reply', true, comment(), 'success: The reply was sent.'],
      ['a note', false, comment({ isPublic: false, commentType: 'internal' }), 'success: The internal note was added.'],
    ])('the next press with the same words finds %s and sends no second one', async (_name, isPublic, stored, said) => {
      await miss(isPublic);
      vi.mocked(showToast).mockClear();
      pass(60_000);
      post = ok;
      read = conversation({ ...stored, createdAt: at(40_000) });
      await state().send('t1', ' On my way', isPublic);
      expect(posts()).toBe(1);
      expect(toasts()).toEqual([said]);
      expect(state().pendingSends.t1).toEqual([]);
    });

    it('the files that went with it leave, a file added since stays', async () => {
      const file = (id: string) => ({ key: id, ticketId: 't1', name: `${id}.png`, size: 1, status: 'done' as const, id });
      useTicketSessionStore.setState({ attachments: { t1: [file('a1')] } });
      await miss();
      useTicketSessionStore.setState({ attachments: { t1: [file('a1'), file('a2')] } });
      read = conversation(comment({ attachments: [{ id: 'a1' }] }));
      await state().send('t1', 'On my way', true);
      expect(posts()).toBe(1);
      expect(state().attachments.t1).toMatchObject([{ id: 'a2' }]);
    });

    it('lost again, and only the first one was stored: the file added since stays', async () => {
      const file = (id: string) => ({ key: id, ticketId: 't1', name: `${id}.png`, size: 1, status: 'done' as const, id });
      useTicketSessionStore.setState({ attachments: { t1: [file('a1')] } });
      await miss();
      useTicketSessionStore.setState({ attachments: { t1: [file('a1'), file('a2')] } });
      let looks = 0;
      read = async () => (++looks === 1 ? conversation()() : conversation(comment({ attachments: [{ id: 'a1' }] }))());
      await state().send('t1', 'On my way', true);
      expect(posts()).toBe(2);
      expect(state().attachments.t1).toMatchObject([{ id: 'a2' }]);
    });

    it.each([
      ['it is not there either', conversation()],
      ['the ticket cannot be read', lost],
      ['there is only an older one', conversation(comment({ createdAt: at(-60_000) }))],
    ])('%s: the next press sends it', async (_name, answer) => {
      await miss();
      post = ok;
      read = answer;
      await state().send('t1', 'On my way', true);
      expect([posts(), reads()]).toEqual([2, 3]);
      // Settled: the same words again are a new message.
      await state().send('t1', 'On my way', true);
      expect([posts(), reads()]).toEqual([3, 3]);
    });

    it.each([['other words', 'Done', true], ['the other kind', 'On my way', false]])('%s are not held by it', async (_name, text, isPublic) => {
      await miss();
      post = ok;
      read = conversation(comment());
      await state().send('t1', text, isPublic);
      expect(posts()).toBe(2);
    });

    it('a slow read holds the press for three seconds at most', async () => {
      vi.useRealTimers();
      vi.useFakeTimers({ now: NOW });
      const first = miss();
      await vi.advanceTimersByTimeAsync(10);
      await first;
      read = () => new Promise(() => {});
      post = ok;
      const second = state().send('t1', 'On my way', true);
      await vi.advanceTimersByTimeAsync(2_900);
      expect(posts()).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      await second;
      expect(posts()).toBe(2);
    });

    it('lost a second time: the first one, stored meanwhile, counts', async () => {
      await miss();
      pass(60_000);
      let looks = 0;
      read = async () => (++looks === 1 ? conversation()() : conversation(comment({ createdAt: at(50_000) }))());
      await state().send('t1', 'On my way', true);
      expect(posts()).toBe(2);
      expect(state().pendingSends.t1).toEqual([]);
    });
  });

  it('a person who may not read the ticket any more decides: it stays not known', async () => {
    read = async () => json({ error: 'no' }, 404);
    await expect(state().send('t1', 'On my way', true)).rejects.toBeTruthy();
    expect(toasts()).toEqual(['warning: No answer came back, so it is not known whether this was sent.']);
    expect(state().pendingSends.t1).toMatchObject([{ status: 'error', notKnown: true }]);
  });

  it('signing out ends the check without a word', async () => {
    read = lost;
    const done = state().send('t1', 'On my way', true).catch(() => 'over');
    await flush();
    resetTicketSessionStoreForTests();
    expect(await done).toBe('over');
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(reads()).toBe(1);
    expect(toasts()).toEqual([]);
  });
});
