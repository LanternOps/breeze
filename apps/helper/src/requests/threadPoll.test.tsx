// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/helperFetch', () => ({ helperRequest: vi.fn(), getTauriInvoke: vi.fn(async () => null) }));
vi.mock('../stores/chatStore', () => {
  const state = { agentConfig: { api_url: 'https://api.example.test', agent_id: 'a1' } };
  return { useChatStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), { getState: () => state }) };
});
const win = vi.hoisted(() => ({ showing: true, focused: true, shown: new Set<() => void>() }));
vi.mock('./windowShowing', () => ({
  windowShowing: vi.fn(async () => win.showing),
  windowFocused: vi.fn(async () => win.focused),
  onWindowShown: vi.fn((cb: () => void) => {
    win.shown.add(cb);
    return () => win.shown.delete(cb);
  }),
}));
vi.mock('../shell/usePrincipal', () => ({ usePrincipal: () => ({ status: 'ready', displayName: null }) }));
vi.mock('../computer/ContactCard', () => ({ useSupportContact: () => null }));

import { helperRequest } from '../lib/helperFetch';
import { windowShowing } from './windowShowing';
import { resetThreadPollForTests } from './threadPoll';
import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import { resetRequestsForTests, useRequestsStore, type RequestMessage, type RequestThreadView } from './requestsStore';
import { RequestsTab } from './RequestsTab';
import { summary, thread } from './testFixtures';

const API = 'https://api.example.test/api/v1/helper/requests';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SAM = { name: 'Sam Rivera' };

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const wrap = (node: ReactNode) => <ShellIdentityContext.Provider value={NORTHWIND}>{node}</ShellIdentityContext.Provider>;

type Answer = { ok: boolean; status: number; body: string; headers?: Record<string, string> };
const res = (status: number, body: unknown = {}, headers?: Record<string, string>): Answer => ({
  ok: status >= 200 && status < 300,
  status,
  body: JSON.stringify(body),
  ...(headers ? { headers } : {}),
});

/** A thread answer with `live` and a cursor; `messages` replaces the fixture's. */
function view(over: { live?: { name: string } | null; cursor?: string; messages?: RequestMessage[]; id?: string; unread?: boolean; activitySeq?: string; state?: 'open' | 'waiting' | 'done' } = {}): RequestThreadView {
  const t = thread({ id: over.id ?? A, unread: over.unread ?? false, activitySeq: over.activitySeq ?? '3', state: over.state ?? 'open' });
  return { ...t, live: over.live ?? null, cursor: over.cursor ?? 'c0', ...(over.messages ? { messages: over.messages } : {}) };
}
const msg = (id: string, body: string): RequestMessage => ({
  id,
  from: 'staff',
  authorName: 'Sam Rivera',
  body,
  createdAt: '2026-12-07T10:20:00.000Z',
  attachments: [],
});

/**
 * The API stub. Every thread GET (any id, with or without `since`) takes the
 * next answer from `threadAnswers`; with none queued it repeats the last
 * thread answered, with no new messages (a cursor that matched). An `Error`
 * is thrown (a transport failure); a promise is awaited (a slow answer).
 */
let threadAnswers: Array<Answer | Error | Promise<Answer>> = [];
let lastThread: RequestThreadView;
let replyAnswer: Answer;
let listAnswer: () => Answer;
function stub(first: RequestThreadView) {
  replyAnswer = res(404);
  listAnswer = () => res(200, { requests: [summary()] });
  threadAnswers = [res(200, first)];
  lastThread = first;
  vi.mocked(helperRequest).mockImplementation(async (_c, url, opts) => {
    const path = url.replace(API, '') || '/';
    const method = opts.method ?? 'GET';
    if (method === 'GET' && path === '/') return listAnswer();
    if (method === 'POST' && path.endsWith('/read')) return res(200, { readSeq: JSON.parse(opts.body!).throughSeq });
    if (method === 'POST' && path.endsWith('/replies')) return replyAnswer;
    if (method === 'GET') {
      const queued = threadAnswers.shift();
      if (queued instanceof Error) throw queued;
      const next = queued ? await queued : res(200, { ...lastThread, messages: [] });
      if (next.ok) lastThread = JSON.parse(next.body);
      return next;
    }
    return res(404);
  });
}

const gets = () =>
  vi.mocked(helperRequest).mock.calls
    .filter(([, url, o]) => (o.method ?? 'GET') === 'GET' && url.startsWith(`${API}/`))
    .map(([, url]) => url.replace(API, ''));
const listGets = () =>
  vi.mocked(helperRequest).mock.calls.filter(([, url, o]) => (o.method ?? 'GET') === 'GET' && url === API).length;
const reads = () =>
  vi.mocked(helperRequest).mock.calls
    .filter(([, url, o]) => o.method === 'POST' && url.endsWith('/read'))
    .map(([, url, o]) => ({ url: url.replace(API, ''), body: JSON.parse(o.body!) }));

const flush = () => act(async () => {
  await vi.advanceTimersByTimeAsync(0);
});
const advance = (ms: number) => act(async () => {
  await vi.advanceTimersByTimeAsync(ms);
});
const showWindow = () => act(async () => {
  win.showing = true;
  win.shown.forEach((cb) => cb());
  await vi.advanceTimersByTimeAsync(0);
});

async function openThread(first: RequestThreadView, id = A) {
  stub(first);
  const utils = render(wrap(<RequestsTab />));
  await flush();
  await act(async () => useRequestsStore.getState().show({ kind: 'thread', id }));
  await flush();
  vi.mocked(helperRequest).mockClear();
  return utils;
}
const polls = () => gets().filter((p) => p.includes('since='));

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  resetRequestsForTests();
  resetThreadPollForTests();
  vi.mocked(helperRequest).mockReset();
  vi.mocked(windowShowing).mockClear();
  act(() => setUiContext({ locale: 'en' }));
  win.showing = true;
  win.focused = true;
  win.shown.clear();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
afterEach(() => {
  cleanup();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('thread polling', () => {
  it('the thread polls every 3 seconds while live and every 20 otherwise', async () => {
    await openThread(view({ live: SAM, cursor: 'c1' }));
    await advance(2_999);
    expect(polls()).toEqual([]);
    await advance(1);
    expect(polls()).toEqual([`/${A}?since=c1`]);
    await advance(3_000);
    expect(polls()).toHaveLength(2);
    cleanup();

    vi.mocked(helperRequest).mockReset();
    resetRequestsForTests();
    await openThread(view({ live: null, cursor: 'c9' }));
    await advance(19_999);
    expect(polls()).toEqual([]);
    await advance(1);
    expect(polls()).toEqual([`/${A}?since=c9`]);
  });

  it('the cadence switches both ways within one tick', async () => {
    await openThread(view({ live: null }));
    threadAnswers = [res(200, view({ live: SAM, messages: [] }))];
    await advance(20_000);
    expect(polls()).toHaveLength(1);
    await advance(3_000);
    expect(polls()).toHaveLength(2); // live now: 3 s
    threadAnswers = [res(200, view({ live: null, messages: [] }))];
    await advance(3_000);
    expect(polls()).toHaveLength(3); // this answer says they left
    await advance(19_999);
    expect(polls()).toHaveLength(3);
    await advance(1);
    expect(polls()).toHaveLength(4);
  });

  it('live set by another refresh moves the next poll to 3 seconds at once', async () => {
    await openThread(view({ live: null }));
    await advance(5_000);
    act(() => {
      const t = useRequestsStore.getState().thread!;
      useRequestsStore.setState({ thread: { ...t, live: SAM } });
    });
    await advance(3_000);
    expect(polls()).toHaveLength(1);
  });

  it('does not poll while the window is hidden or minimized, and refreshes once at once when it is shown', async () => {
    await openThread(view({ live: SAM }));
    win.showing = false; // hidden to the tray, or minimized: windowShowing() answers false for both
    await advance(60_000);
    expect(polls()).toEqual([]);
    await showWindow();
    expect(polls()).toHaveLength(1);
    await advance(3_000);
    expect(polls()).toHaveLength(2);
  });

  it('does not poll while the page is hidden', async () => {
    await openThread(view({ live: SAM }));
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await advance(60_000);
    expect(polls()).toEqual([]);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await flush();
    expect(polls()).toHaveLength(1);
  });

  it('does not poll with no thread open or on another tab', async () => {
    stub(view({ live: SAM }));
    const { unmount } = render(wrap(<RequestsTab />));
    await flush();
    vi.mocked(helperRequest).mockClear();
    await advance(60_000);
    expect(gets()).toEqual([]);
    unmount();

    await openThread(view({ live: SAM }));
    cleanup(); // another tab: the Requests tab unmounts
    await advance(60_000);
    expect(gets()).toEqual([]);
  });

  it('sends one request at a time; a slow answer delays the next tick', async () => {
    await openThread(view({ live: SAM }));
    let release!: (a: Answer) => void;
    threadAnswers = [new Promise<Answer>((r) => (release = r))];
    await advance(3_000);
    expect(polls()).toHaveLength(1);
    await advance(30_000);
    await showWindow();
    expect(polls()).toHaveLength(1);
    await act(async () => release(res(200, view({ live: SAM, messages: [] }))));
    await flush();
    await advance(2_999);
    expect(polls()).toHaveLength(1);
    await advance(1);
    expect(polls()).toHaveLength(2);
  });

  it('a 429 waits for Retry-After, clamped to 60 seconds, and keeps what is shown', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [res(429, { error: 'Too many requests' }, { 'retry-after': '45' })];
    await advance(3_000);
    expect(polls()).toHaveLength(1);
    await advance(44_999);
    expect(polls()).toHaveLength(1);
    expect(screen.getByText('Are you near it?')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/is here now/)).toBeInTheDocument();
    threadAnswers = [res(429, {}, { 'Retry-After': '600' })];
    await advance(1);
    expect(polls()).toHaveLength(2);
    await advance(59_999);
    expect(polls()).toHaveLength(2);
    await advance(1);
    expect(polls()).toHaveLength(3);
    await advance(3_000);
    expect(polls()).toHaveLength(4); // resumed at the live cadence
  });

  it('after three failures in a row it falls back to 20 seconds until one succeeds', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [new Error('offline'), new Error('offline'), new Error('offline')];
    await advance(9_000);
    expect(polls()).toHaveLength(3);
    expect(screen.getByText('Are you near it?')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await advance(19_999);
    expect(polls()).toHaveLength(3);
    await advance(1);
    expect(polls()).toHaveLength(4); // succeeds
    await advance(3_000);
    expect(polls()).toHaveLength(5);
  });

  it.each([
    ['404', res(404, { error: 'Request not found' }), 'gone'],
    ['403 requests_unavailable', res(403, { code: 'requests_unavailable' }), 'unavailable'],
  ])('a %s stops polling and is handled as today', async (_n, answer, kind) => {
    await openThread(view({ live: SAM }));
    threadAnswers = [answer];
    await advance(3_000);
    expect(polls()).toHaveLength(1);
    expect(useRequestsStore.getState().threadError).toBe(kind);
    await advance(120_000);
    expect(polls()).toHaveLength(1);
  });

  it('timers are cleared on a thread switch: nothing is fetched for A after switching to B', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [res(200, view({ id: B, live: null, cursor: 'b0' }))];
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: B }));
    await flush();
    vi.mocked(helperRequest).mockClear();
    await advance(60_000);
    expect(gets().filter((p) => p.startsWith(`/${A}`))).toEqual([]);
    expect(polls()).toEqual([`/${B}?since=b0`, `/${B}?since=b0`, `/${B}?since=b0`]);
  });

  it('timers are cleared on unmount, even with a poll in flight', async () => {
    await openThread(view({ live: SAM }));
    let release!: (a: Answer) => void;
    threadAnswers = [new Promise<Answer>((r) => (release = r))];
    await advance(3_000);
    expect(polls()).toHaveLength(1);
    cleanup();
    await act(async () => release(res(200, view({ live: SAM, messages: [] }))));
    await advance(60_000);
    expect(polls()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an answer for A that arrives after switching to B is not shown', async () => {
    await openThread(view({ live: SAM }));
    let release!: (a: Answer) => void;
    threadAnswers = [new Promise<Answer>((r) => (release = r)), res(200, view({ id: B, live: null }))];
    await advance(3_000);
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: B }));
    await flush();
    await act(async () => release(res(200, view({ live: SAM, messages: [msg('late', 'Late for A')] }))));
    await flush();
    expect(useRequestsStore.getState().thread?.request.id).toBe(B);
    expect(screen.queryByText('Late for A')).toBeNull();
  });
});

describe('new messages while live', () => {
  it('a delta is appended in place; a full window replaces', async () => {
    await openThread(view({ live: SAM, cursor: 'c1' }));
    threadAnswers = [res(200, view({ live: SAM, cursor: 'c2', messages: [msg('c2', 'On my way to the printer')] }))];
    await advance(3_000);
    expect(screen.getByText('Are you near it?')).toBeInTheDocument();
    expect(screen.getByText('On my way to the printer')).toBeInTheDocument();
    expect(polls()).toEqual([`/${A}?since=c1`]);
    await advance(3_000);
    expect(polls()[1]).toBe(`/${A}?since=c2`);
    // The cursor no longer matched (an edit): the whole window comes back.
    const whole = view({ live: SAM, cursor: 'c3' });
    whole.messages[1]!.body = 'Are you near it? (edited)';
    threadAnswers = [res(200, whole)];
    await advance(3_000);
    expect(screen.getByText('Are you near it? (edited)')).toBeInTheDocument();
    expect(screen.queryByText('On my way to the printer')).toBeNull();
  });

  it('scroll follows only when the person was already at the bottom', async () => {
    await openThread(view({ live: SAM }));
    const log = screen.getByTestId('request-thread');
    let height = 1000;
    Object.defineProperty(log, 'scrollHeight', { get: () => height, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 100, configurable: true });
    log.scrollTop = 0;
    fireEvent.scroll(log);
    height = 1200;
    threadAnswers = [res(200, view({ live: SAM, cursor: 'c2', messages: [msg('c2', 'One')] }))];
    await advance(3_000);
    expect(log.scrollTop).toBe(0);

    log.scrollTop = 1100;
    fireEvent.scroll(log);
    height = 1400;
    threadAnswers = [res(200, view({ live: SAM, cursor: 'c3', messages: [msg('c3', 'Two')] }))];
    await advance(3_000);
    expect(log.scrollTop).toBe(1400);
  });

  it('typing in the reply box is never interrupted by a poll', async () => {
    await openThread(view({ live: SAM }));
    const box = screen.getByRole('textbox', { name: 'Your reply' }) as HTMLTextAreaElement;
    box.focus();
    fireEvent.change(box, { target: { value: 'It is on the second floor' } });
    box.setSelectionRange(5, 5);
    threadAnswers = [res(200, view({ live: SAM, cursor: 'c2', messages: [msg('c2', 'Which floor?')] }))];
    await advance(3_000);
    expect(screen.getByText('Which floor?')).toBeInTheDocument();
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe('It is on the second floor');
    expect(box.selectionStart).toBe(5);
  });
});

describe('the unread update while live', () => {
  it('does not fetch the thread the poll owns, and reloads the list at most once per 5 seconds', async () => {
    await openThread(view({ live: SAM }));
    await act(async () => {
      await useRequestsStore.getState().syncFromUnread();
      await useRequestsStore.getState().syncFromUnread();
      await useRequestsStore.getState().syncFromUnread();
    });
    await advance(1_000);
    expect(gets()).toEqual([]);
    expect(listGets()).toBe(1);
    await advance(4_000);
    // One trailing reload for the updates inside the window; the poll ran at 3 s.
    expect(listGets()).toBe(2);
    expect(gets().filter((p) => !p.includes('since='))).toEqual([]);
  });

  it('outside a live poll it still refreshes the thread as before', async () => {
    await openThread(view({ live: null }));
    await act(async () => useRequestsStore.getState().syncFromUnread());
    await flush();
    expect(gets()).toEqual([`/${A}`]);
    expect(listGets()).toBe(1);
  });
});

describe('read marks while live', () => {
  it('a polled message is marked read once per sequence while focused', async () => {
    await openThread(view({ live: SAM, activitySeq: '3' }));
    threadAnswers = [
      res(200, view({ live: SAM, unread: true, activitySeq: '5', cursor: 'c2', messages: [msg('c2', 'Hi')] })),
      res(200, view({ live: SAM, unread: true, activitySeq: '5', cursor: 'c2', messages: [] })),
    ];
    await advance(3_000);
    await advance(3_000);
    await advance(3_000);
    expect(reads()).toEqual([{ url: `/${A}/read`, body: { throughSeq: '5' } }]);
  });

  it('a message that arrives while the window is visible but not focused stays unread until focus', async () => {
    await openThread(view({ live: SAM, activitySeq: '3' }));
    win.focused = false;
    threadAnswers = [res(200, view({ live: SAM, unread: true, activitySeq: '6', cursor: 'c2', messages: [msg('c2', 'Hi')] }))];
    await advance(3_000);
    expect(screen.getByText('Hi')).toBeInTheDocument();
    expect(reads()).toEqual([]);
    win.focused = true;
    await showWindow();
    expect(reads()).toEqual([{ url: `/${A}/read`, body: { throughSeq: '6' } }]);
  });
});

describe('the live lines', () => {
  const status = () => screen.getByTestId('request-live');

  it('shows the here line once, with a decorative dot and the name isolated', async () => {
    await openThread(view({ live: SAM }));
    expect(status()).toHaveAttribute('role', 'status');
    expect(status()).toHaveTextContent('Sam Rivera is here now. Replies are live.');
    const dot = status().querySelector('[aria-hidden="true"]');
    expect(dot).not.toBeNull();
    expect(dot).toHaveTextContent('●');
    expect(status().querySelector('bdi')).toHaveTextContent('Sam Rivera');
    const line = status().firstElementChild;
    await advance(9_000); // three polls: the same line, the same node
    expect(polls()).toHaveLength(3);
    expect(status().firstElementChild).toBe(line);
  });

  it('renders a hostile name as text, isolated', async () => {
    await openThread(view({ live: { name: '<img src=x onerror=alert(1)>‮evil' } }));
    expect(status().querySelector('img')).toBeNull();
    expect(status().querySelector('bdi')?.textContent).toBe('<img src=x onerror=alert(1)>‮evil');
  });

  it('the left line appears when live goes from set to null', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [res(200, view({ live: null, messages: [] }))];
    await advance(3_000);
    expect(status()).toHaveTextContent('Sam Rivera has left. This request is still open.');
    expect(status().querySelector('bdi')).toHaveTextContent('Sam Rivera');
    await advance(40_000);
    expect(status()).toHaveTextContent('Sam Rivera has left. This request is still open.');
    // A new live session replaces it.
    threadAnswers = [res(200, view({ live: { name: 'Alex Chen' }, messages: [] }))];
    await advance(20_000);
    expect(status()).toHaveTextContent('Alex Chen is here now. Replies are live.');
    expect(status()).not.toHaveTextContent('has left');
  });

  it('on a closed request the left line omits the second sentence', async () => {
    await openThread(view({ live: SAM, state: 'done' }));
    threadAnswers = [res(200, view({ live: null, state: 'done', messages: [] }))];
    await advance(3_000);
    expect(status()).toHaveTextContent(/^Sam Rivera has left\.$/);
  });

  it('nothing is shown when no one has been here, and the left line goes with the thread', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [res(200, view({ live: null, messages: [] })), res(200, view({ id: B, live: null }))];
    await advance(3_000);
    expect(status()).toHaveTextContent('has left');
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: B }));
    await flush();
    expect(status()).toHaveTextContent('');
  });
});

const css = import.meta.glob('../styles/shell.css', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const shellCss = Object.values(css)[0] ?? '';

/** A thread whole window for B that holds A's history and the continuation's first row. */
function headWindow(cursor: string, extra: RequestMessage[] = []): RequestThreadView {
  const t = view({ id: B, live: SAM, cursor });
  return { ...t, messages: [...view().messages, ...extra] };
}

/** The log with a measurable size: `height` is read live. */
function measured(initial: number) {
  const log = screen.getByTestId('request-thread');
  const box = { height: initial };
  Object.defineProperty(log, 'scrollHeight', { get: () => box.height, configurable: true });
  Object.defineProperty(log, 'clientHeight', { value: 100, configurable: true });
  return { log, box };
}

describe('answers for another request', () => {
  it('an answer naming another request is loaded whole, never merged as a delta', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [
      res(200, view({ id: B, live: SAM, cursor: 'b1', messages: [msg('c-row', 'Continued here')] })),
      res(200, headWindow('b2', [msg('c-row', 'Continued here')])),
    ];
    await advance(3_000);
    await flush();
    const t = useRequestsStore.getState().thread!;
    expect(t.request.id).toBe(B);
    expect(t.messages.map((m) => m.id)).toEqual([A, 'c1', 'c-row']);
    expect(gets()).toEqual([`/${A}?since=c0`, `/${B}`]);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: B });
  });

  it('a reply on a closed request with a poll in flight keeps the history and lands on the new head', async () => {
    await openThread(view({ live: SAM, state: 'done' }));
    let release!: (a: Answer) => void;
    const mine: RequestMessage = { ...msg('c-row', 'My new reply'), from: 'you', authorName: 'Dana' };
    threadAnswers = [new Promise<Answer>((r) => (release = r)), res(200, headWindow('b2', [mine]))];
    replyAnswer = res(201, { comment: { id: 'c-row' }, request: summary({ id: B }) });
    await advance(3_000);
    expect(polls()).toHaveLength(1);
    await act(async () => {
      useRequestsStore.getState().setReplyDraft(A, 'My new reply');
      await useRequestsStore.getState().reply(A);
    });
    await act(async () => release(res(200, view({ id: B, live: SAM, cursor: 'b9', messages: [mine] }))));
    await flush();
    const t = useRequestsStore.getState().thread!;
    expect(t.request.id).toBe(B);
    expect(t.messages.map((m) => m.id)).toEqual([A, 'c1', 'c-row']);
    expect(screen.getAllByText('My new reply')).toHaveLength(1);
    expect(useRequestsStore.getState().view).toEqual({ kind: 'thread', id: B });
  });
});

describe('an older poll answer', () => {
  it('does not change live, state or unread after a whole-window refresh with the same cursor', async () => {
    await openThread(view({ live: null }));
    let release!: (a: Answer) => void;
    threadAnswers = [new Promise<Answer>((r) => (release = r)), res(200, view({ live: null, state: 'waiting', cursor: 'c0' }))];
    await advance(20_000);
    expect(polls()).toHaveLength(1);
    await act(async () => useRequestsStore.getState().open(A));
    await act(async () => release(res(200, view({ live: SAM, state: 'open', unread: true, activitySeq: '8', cursor: 'c0', messages: [] }))));
    await flush();
    const t = useRequestsStore.getState().thread!;
    expect(t.live).toBeNull();
    expect(t.request.state).toBe('waiting');
    expect(t.request.unread).toBe(false);
  });

  it('is not shown after going from A to B and back to A', async () => {
    await openThread(view({ live: null }));
    let release!: (a: Answer) => void;
    threadAnswers = [
      new Promise<Answer>((r) => (release = r)),
      res(200, view({ id: B, live: null, cursor: 'b0' })),
      res(200, view({ live: null, state: 'waiting', cursor: 'c0' })),
    ];
    await advance(20_000);
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: B }));
    await flush();
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: A }));
    await flush();
    await act(async () => release(res(200, view({ live: SAM, state: 'done', cursor: 'c0', messages: [] }))));
    await flush();
    const t = useRequestsStore.getState().thread!;
    expect(t.request.id).toBe(A);
    expect(t.live).toBeNull();
    expect(t.request.state).toBe('waiting');
  });
});

describe('the live region', () => {
  it('is never removed from the accessibility tree and has no box of its own', async () => {
    await openThread(view({ live: null }));
    const region = screen.getByTestId('request-live');
    expect(region).toBeEmptyDOMElement();
    expect(region).not.toHaveAttribute('hidden');
    const rules = [...shellCss.matchAll(/([^{}]*\.ws-request-live(?![-\w])[^{}]*)\{([^}]*)\}/g)];
    for (const [, , body] of rules) {
      expect(body).not.toMatch(/display\s*:\s*none|visibility\s*:\s*hidden|padding|border|min-height|(^|[;\s])height/);
    }
  });
});

describe('a show event during the window check', () => {
  it('is kept: the poll resumes when the check answers hidden', async () => {
    await openThread(view({ live: SAM }));
    let answer!: (v: boolean) => void;
    vi.mocked(windowShowing).mockImplementationOnce(() => new Promise<boolean>((r) => (answer = r)));
    await advance(3_000);
    expect(polls()).toEqual([]);
    await act(async () => win.shown.forEach((cb) => cb()));
    await act(async () => answer(false));
    await flush();
    expect(polls()).toHaveLength(1);
  });
});

describe('an unchanged tick', () => {
  it('writes nothing to the store', async () => {
    await openThread(view({ live: SAM }));
    const before = useRequestsStore.getState();
    const writes = vi.fn();
    const stop = useRequestsStore.subscribe(writes);
    await advance(3_000);
    stop();
    expect(polls()).toHaveLength(1);
    expect(writes).not.toHaveBeenCalled();
    expect(useRequestsStore.getState().thread).toBe(before.thread);
    expect(useRequestsStore.getState().requests).toBe(before.requests);
  });
});

describe('a 429 on an answer no longer shown', () => {
  it('still holds after a refresh', async () => {
    await openThread(view({ live: SAM }));
    let release!: (a: Answer) => void;
    threadAnswers = [new Promise<Answer>((r) => (release = r)), res(200, view({ live: SAM, cursor: 'c0' }))];
    await advance(3_000);
    await act(async () => useRequestsStore.getState().open(A));
    await act(async () => release(res(429, {}, { 'retry-after': '30' })));
    await flush();
    expect(polls()).toHaveLength(1);
    await advance(29_999);
    expect(polls()).toHaveLength(1);
    await advance(1);
    expect(polls()).toHaveLength(2);
  });

  it('still holds after moving to another request', async () => {
    await openThread(view({ live: SAM }));
    let release!: (a: Answer) => void;
    threadAnswers = [new Promise<Answer>((r) => (release = r)), res(200, view({ id: B, live: SAM, cursor: 'b0' }))];
    await advance(3_000);
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: B }));
    await flush();
    await act(async () => release(res(429, {}, { 'retry-after': '45' })));
    await flush();
    const forB = () => polls().filter((p) => p.startsWith(`/${B}`));
    await advance(44_999);
    expect(forB()).toEqual([]);
    await advance(1);
    expect(forB()).toHaveLength(1);
  });
});

describe('an unnamed technician', () => {
  it.each([[''], ['   ']])('a name of %j is live: the generic line and the 3 second cadence', async (name) => {
    await openThread(view({ live: { name } }));
    expect(screen.getByTestId('request-live')).toHaveTextContent(/^● A technician is here now\. Replies are live\.$/);
    expect(screen.getByTestId('request-live').querySelector('bdi')).toBeNull();
    await advance(2_999);
    expect(polls()).toEqual([]);
    await advance(1);
    expect(polls()).toHaveLength(1);
  });

  it('the poll owns the thread: an unread update reloads only the list', async () => {
    await openThread(view({ live: { name: '' } }));
    await act(async () => useRequestsStore.getState().syncFromUnread());
    await flush();
    expect(gets()).toEqual([]);
    expect(listGets()).toBe(1);
  });

  it.each([
    ['open', 'The technician has left. This request is still open.'],
    ['done', 'The technician has left.'],
  ] as const)('leaving an %s request shows the generic left line', async (state, text) => {
    await openThread(view({ live: { name: ' ' }, state }));
    threadAnswers = [res(200, view({ live: null, state, messages: [] }))];
    await advance(3_000);
    expect(screen.getByTestId('request-live')).toHaveTextContent(new RegExp(`^${text.replace(/\./g, '\\.')}$`));
  });

  it('unnamed then named (and back) is a new line each time', async () => {
    await openThread(view({ live: { name: '' } }));
    const status = () => screen.getByTestId('request-live');
    const first = status().firstElementChild;
    threadAnswers = [res(200, view({ live: SAM, messages: [] }))];
    await advance(3_000);
    expect(status()).toHaveTextContent('Sam Rivera is here now. Replies are live.');
    expect(status().firstElementChild).not.toBe(first);
    const named = status().firstElementChild;
    threadAnswers = [res(200, view({ live: { name: '' }, messages: [] }))];
    await advance(3_000);
    expect(status()).toHaveTextContent(/^● A technician is here now\. Replies are live\.$/);
    expect(status().firstElementChild).not.toBe(named);
    const unnamed = status().firstElementChild;
    await advance(6_000); // the same unnamed session: the same line
    expect(status().firstElementChild).toBe(unnamed);
  });
});

describe('scroll and the New message cue', () => {
  it('follows a full window whose message count stays the same', async () => {
    const first = view({ live: SAM, messages: [...view().messages, msg('c2', 'Two')] });
    await openThread({ ...first, truncated: true });
    const { log, box } = measured(1000);
    log.scrollTop = 900;
    fireEvent.scroll(log);
    box.height = 1200;
    const whole = view({ live: SAM, cursor: 'c3', messages: [view().messages[0]!, msg('c2', 'Two'), msg('c3', 'Three')] });
    threadAnswers = [res(200, { ...whole, truncated: true })];
    await advance(3_000);
    expect(screen.getByText('Three')).toBeInTheDocument();
    expect(log.scrollTop).toBe(1200);
  });

  it('shows New message when scrolled up; it scrolls to the bottom and goes away', async () => {
    await openThread(view({ live: SAM }));
    const { log, box } = measured(1000);
    log.scrollTop = 0;
    fireEvent.scroll(log);
    expect(screen.queryByRole('button', { name: 'New message' })).toBeNull();
    box.height = 1200;
    threadAnswers = [res(200, view({ live: SAM, cursor: 'c2', messages: [msg('c2', 'One')] }))];
    await advance(3_000);
    const cue = screen.getByRole('button', { name: 'New message' });
    expect(cue.tagName).toBe('BUTTON');
    expect(cue).not.toHaveAttribute('tabindex', '-1');
    expect(cue.closest('[aria-live],[role="status"],[role="log"],[role="alert"]')).toBeNull();
    expect(log.scrollTop).toBe(0);
    fireEvent.click(cue);
    expect(log.scrollTop).toBe(1200);
    expect(screen.queryByRole('button', { name: 'New message' })).toBeNull();
  });

  it('the cue goes away when the person scrolls to the bottom', async () => {
    await openThread(view({ live: SAM }));
    const { log, box } = measured(1000);
    log.scrollTop = 0;
    fireEvent.scroll(log);
    box.height = 1200;
    threadAnswers = [res(200, view({ live: SAM, cursor: 'c2', messages: [msg('c2', 'One')] }))];
    await advance(3_000);
    expect(screen.getByRole('button', { name: 'New message' })).toBeInTheDocument();
    log.scrollTop = 1100;
    fireEvent.scroll(log);
    expect(screen.queryByRole('button', { name: 'New message' })).toBeNull();
  });

  it('no cue when the person is at the bottom', async () => {
    await openThread(view({ live: SAM }));
    const { log, box } = measured(1000);
    log.scrollTop = 900;
    fireEvent.scroll(log);
    box.height = 1200;
    threadAnswers = [res(200, view({ live: SAM, cursor: 'c2', messages: [msg('c2', 'One')] }))];
    await advance(3_000);
    expect(screen.queryByRole('button', { name: 'New message' })).toBeNull();
  });
});

describe('the trailing list reload', () => {
  it('is cleared when the Requests tab unmounts', async () => {
    await openThread(view({ live: SAM }));
    await act(async () => {
      await useRequestsStore.getState().syncFromUnread();
      await useRequestsStore.getState().syncFromUnread();
    });
    expect(listGets()).toBe(1);
    cleanup();
    await advance(10_000);
    expect(listGets()).toBe(1);
  });

  it('is cleared when the poll stops', async () => {
    await openThread(view({ live: SAM }));
    await act(async () => {
      await useRequestsStore.getState().syncFromUnread();
      await useRequestsStore.getState().syncFromUnread();
    });
    threadAnswers = [res(404, { error: 'Request not found' })];
    await advance(10_000);
    expect(polls()).toHaveLength(1);
    expect(listGets()).toBe(1);
  });
});

describe('a whole window', () => {
  it('replaces the thread when a body was edited or a message removed', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [res(200, view({ live: SAM, cursor: 'c2', messages: [msg('c2', 'Will be removed')] }))];
    await advance(3_000);
    expect(screen.getByText('Will be removed')).toBeInTheDocument();
    const whole = view({ live: SAM, cursor: 'c3' });
    whole.messages[1]!.body = 'Are you near the printer?';
    threadAnswers = [res(200, whole)];
    await advance(3_000);
    expect(useRequestsStore.getState().thread!.messages).toEqual(whole.messages);
    expect(screen.queryByText('Will be removed')).toBeNull();
    expect(screen.getByText('Are you near the printer?')).toBeInTheDocument();
  });
});

describe('a conversation that can no longer be refreshed', () => {
  const live = () => screen.getByTestId('request-live');

  it('"is here now" goes with the first failed refresh, the conversation says so, and it comes back', async () => {
    await openThread(view({ live: SAM }));
    expect(live()).toHaveTextContent('Sam Rivera is here now.');
    threadAnswers = [new Error('offline'), new Error('offline')];
    await advance(3_000);
    expect(live()).not.toHaveTextContent('is here now');
    expect(live()).toHaveTextContent("Couldn't refresh this conversation.");
    await advance(3_000);
    expect(live()).toHaveTextContent("Couldn't refresh this conversation.");
    await advance(3_000); // the same answer as before, with nothing new
    expect(live()).toHaveTextContent('Sam Rivera is here now.');
    expect(live()).not.toHaveTextContent("Couldn't refresh");
  });

  it('says so with no technician here too, and never that someone left', async () => {
    await openThread(view());
    threadAnswers = [res(500)];
    await advance(20_000);
    expect(live()).toHaveTextContent("Couldn't refresh this conversation.");
    await advance(20_000);
    expect(live()).toBeEmptyDOMElement();
  });

  it('a technician who left while the connection was lost has left when it is back', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [new Error('offline'), res(200, view({ messages: [] }))];
    await advance(6_000);
    expect(live()).toHaveTextContent('Sam Rivera has left.');
  });

  it('a failed refresh after an unread update says so, and is not carried to another request', async () => {
    await openThread(view());
    threadAnswers = [new Error('offline')];
    await act(async () => useRequestsStore.getState().syncFromUnread());
    expect(live()).toHaveTextContent("Couldn't refresh this conversation.");
    threadAnswers = [res(200, view({ id: B }))];
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: B }));
    await flush();
    expect(live()).toBeEmptyDOMElement();
  });

  it.each([
    ['gone', res(404, { error: 'Request not found' }), 'This request is no longer available.'],
    ['off', res(403, { code: 'requests_unavailable' }), "Requests aren't available right now."],
  ])('a request that is %s is said once, with the way back; what was typed stays and cannot be sent', async (_n, answer, message) => {
    await openThread(view({ live: SAM }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Your reply' }), { target: { value: 'Orange light' } });
    threadAnswers = [answer];
    await advance(3_000);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText(/is here now/)).toBeNull();
    expect(screen.queryByText(/has left/)).toBeNull();
    expect(screen.getByText('Are you near it?')).toBeInTheDocument();
    const box = screen.getByRole('textbox', { name: 'Your reply' });
    expect(box).toHaveValue('Orange light');
    expect(box).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await flush();
    expect(vi.mocked(helperRequest).mock.calls.filter(([, u]) => u.endsWith('/replies'))).toHaveLength(0);

    const before = listGets();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Back to your requests' })));
    expect(useRequestsStore.getState().view).toEqual({ kind: 'list' });
    expect(listGets()).toBe(before + 1);
    expect(useRequestsStore.getState().replyDrafts[A]?.body).toBe('Orange light');
    expect(screen.getByRole('button', { name: 'New request' })).toHaveFocus();
  });

  it('with nothing typed there is no reply box, and focus is not lost', async () => {
    await openThread(view({ live: SAM }));
    screen.getByRole('textbox', { name: 'Your reply' }).focus();
    threadAnswers = [res(404)];
    await advance(3_000);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Printer offline' })).toHaveFocus();
  });

  it('when requests are turned on again the conversation opens up and is refreshed again', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [res(403, { code: 'requests_unavailable' })];
    await advance(3_000);
    // A failed try in between does not take the message away.
    threadAnswers = [new Error('offline')];
    await act(async () => useRequestsStore.getState().syncFromUnread());
    expect(screen.getByRole('alert')).toHaveTextContent("Requests aren't available right now.");
    threadAnswers = [res(200, view({ live: SAM }))];
    await act(async () => useRequestsStore.getState().syncFromUnread());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Your reply' })).not.toHaveAttribute('readonly');
    const n = polls().length;
    await advance(3_000);
    expect(polls()).toHaveLength(n + 1);
  });

  it('a request that opens as switched off says so, and is refreshed once Try again opens it', async () => {
    stub(view({ live: SAM }));
    threadAnswers = [res(403, { code: 'requests_unavailable' })];
    render(wrap(<RequestsTab />));
    await flush();
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: A }));
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent("Requests aren't available right now.");
    expect(screen.getByRole('button', { name: 'Back to your requests' })).toBeInTheDocument();
    await advance(60_000);
    threadAnswers = [res(200, view({ live: SAM }))];
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
    await flush();
    expect(live()).toHaveTextContent('Sam Rivera is here now.');
    const n = polls().length;
    await advance(3_000);
    expect(polls()).toHaveLength(n + 1);
  });

  it('choosing a request that is gone again never brings "is here now" back', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [res(404)];
    await advance(3_000);
    const hang = () => [new Promise<Answer>(() => {})];
    threadAnswers = hang();
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: A }));
    expect(screen.getByRole('alert')).toHaveTextContent('This request is no longer available.');
    await act(async () => useRequestsStore.getState().show({ kind: 'list' }));
    threadAnswers = hang();
    await act(async () => useRequestsStore.getState().show({ kind: 'thread', id: A }));
    expect(screen.queryByText(/is here now/)).toBeNull();
  });

  it('a screenshot left behind on a request that is gone can only be removed', async () => {
    await openThread(view());
    const shot = { image: {} as never, attachmentId: null, followUp: true, nonce: null, busy: false, error: 'network' as const, retryAt: null };
    act(() => useRequestsStore.setState({ shots: { [A]: shot } }));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    threadAnswers = [res(404)];
    await advance(20_000);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });
});

describe('a reply that was accepted while the refresh after it failed', () => {
  const SENT = 'Your reply was sent.';
  const sent = () => screen.getByTestId('request-reply-sent');
  async function sendReply(body = 'Orange light') {
    replyAnswer = res(201, { comment: { id: 'c9' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Your reply' }), { target: { value: body } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    await flush();
  }

  it('says that it was sent until a refresh works, in a region of its own', async () => {
    await openThread(view({ live: SAM }));
    expect(sent()).toBeEmptyDOMElement();
    expect(sent()).toHaveAttribute('role', 'status');
    threadAnswers = [new Error('offline'), new Error('offline'), res(200, view({ live: SAM, cursor: 'c9', messages: [{ ...msg('c9', 'Orange light'), from: 'you' }] }))];
    await sendReply();
    expect(screen.getByRole('textbox', { name: 'Your reply' })).toHaveValue('');
    expect(sent()).toHaveTextContent(SENT);
    const line = sent().firstElementChild;
    await advance(3_000); // fails again: the same line, so it is not read out again
    expect(sent().firstElementChild).toBe(line);
    await advance(3_000);
    expect(sent()).toBeEmptyDOMElement();
    expect(screen.getByText('Orange light')).toBeInTheDocument();
  });

  it('says nothing when the refresh works', async () => {
    await openThread(view());
    await sendReply();
    expect(sent()).toBeEmptyDOMElement();
  });

  it.each([
    ['asks for a pause', res(429)],
    ['says the request is gone', res(404)],
  ])('says so too when the server %s', async (_n, answer) => {
    await openThread(view());
    threadAnswers = [answer];
    await sendReply();
    expect(sent()).toHaveTextContent(SENT);
  });

  it('a reply that was refused is not called sent', async () => {
    await openThread(view());
    await sendReply();
    replyAnswer = res(500);
    threadAnswers = [new Error('offline')];
    fireEvent.change(screen.getByRole('textbox', { name: 'Your reply' }), { target: { value: 'Again' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    expect(sent()).toBeEmptyDOMElement();
  });
});

describe('the list when the connection returns', () => {
  const FAILED = 'Your requests could not be refreshed.';
  const note = () => screen.queryByText(FAILED, { exact: false });
  async function failList() {
    listAnswer = () => res(502);
    await act(async () => useRequestsStore.getState().load());
    expect(note()).toBeInTheDocument();
    listAnswer = () => res(200, { requests: [summary()] });
    vi.mocked(helperRequest).mockClear();
  }

  it('is read once when the open conversation can be refreshed again', async () => {
    await openThread(view({ live: SAM }));
    threadAnswers = [new Error('offline')];
    await advance(3_000);
    await failList();
    await advance(3_000);
    expect(note()).toBeNull();
    await advance(60_000);
    expect(listGets()).toBe(1);
  });

  it('is read when the network is back, and focus on Try again is not lost', async () => {
    stub(view());
    render(wrap(<RequestsTab />));
    await flush();
    await failList();
    screen.getByRole('button', { name: 'Try again' }).focus();
    await act(async () => void window.dispatchEvent(new Event('online')));
    await flush();
    expect(note()).toBeNull();
    expect(screen.getByRole('button', { name: 'New request' })).toHaveFocus();
    await advance(120_000);
    expect(listGets()).toBe(1);
  });

  it('is tried about every 30 seconds while the window shows, and at once when it is shown again', async () => {
    stub(view());
    render(wrap(<RequestsTab />));
    await flush();
    await failList();
    listAnswer = () => res(502);
    await advance(29_900);
    expect(listGets()).toBe(0);
    await advance(10_200);
    expect(listGets()).toBe(1);
    win.showing = false;
    await advance(300_000);
    expect(listGets()).toBe(1);
    listAnswer = () => res(200, { requests: [] });
    await showWindow();
    expect(listGets()).toBe(2);
    expect(note()).toBeNull();
  });
});

describe('a request that staff merge into another while the person types', () => {
  const OTHER = { ...view({ id: B }), request: { ...view({ id: B }).request, subject: 'Merged request' } };
  const box = () => screen.getByRole('textbox', { name: 'Your reply' });

  it('the typed text goes along, below what was already typed there', async () => {
    await openThread(view({ live: SAM }));
    act(() => useRequestsStore.getState().setReplyDraft(B, 'Earlier text'));
    fireEvent.change(box(), { target: { value: 'Orange light' } });
    threadAnswers = [res(200, OTHER), res(200, OTHER)];
    await advance(3_000);
    expect(screen.getByRole('heading', { name: 'Merged request' })).toBeInTheDocument();
    expect(box()).toHaveValue('Earlier text\n\nOrange light');
    expect(useRequestsStore.getState().replyDrafts[A]).toBeUndefined();
  });

  it.each([
    ['accepted', res(201, { comment: { id: 'c9' } }), ''],
    ['refused', res(500), 'Orange light'],
  ])('a reply on its way while it merges and %s leaves the right text', async (_n, answer, left) => {
    await openThread(view({ live: SAM }));
    fireEvent.change(box(), { target: { value: 'Orange light' } });
    let done!: (a: Answer) => void;
    replyAnswer = new Promise<Answer>((r) => (done = r)) as never;
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send' })));
    threadAnswers = [res(200, OTHER), res(200, OTHER)];
    await advance(3_000);
    expect(screen.getByRole('heading', { name: 'Merged request' })).toBeInTheDocument();
    await act(async () => done(answer));
    await flush();
    expect(box()).toHaveValue(left);
    expect(screen.queryAllByRole('alert')).toHaveLength(left ? 1 : 0);
  });
});
