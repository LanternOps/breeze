import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from './auth';
import { claimDock, useDockStore } from './dockStore';
import { runLogoutHooks } from './logoutHooks';
import { useOrgStore } from './orgStore';
import type { TicketComment, TicketDetail } from '../components/tickets/ticketConfig';
import { isCustomerReply, resetTicketSessionStoreForTests, useTicketSessionStore } from './ticketSessionStore';
import { getTicketComposerDraft, setTicketComposerDraft, clearTicketComposerDrafts } from '../lib/ticketComposerDrafts';
import { runAction } from '../lib/runAction';
import { showToast } from '../components/shared/Toast';
import { NOTIFICATIONS_CHANGED_EVENT } from '@/lib/notificationsChanged';

vi.mock('./auth', async () => {
  const { create } = await import('zustand');
  return {
    fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
    useAuthStore: create(() => ({ user: { id: 'u1' }, sessionGeneration: 1 })),
  };
});
vi.mock('../lib/runAction', { spy: true });
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../lib/navigation', () => ({ navigateTo: vi.fn() }));

const request = vi.mocked(fetchWithAuth);
const state = useTicketSessionStore.getState;
const t1 = { ticketId: 't1', orgId: 'o1', number: '1', subject: 'Help', deviceId: null, deviceHostname: null, osAccount: null };
const t2 = { ...t1, ticketId: 't2', number: '2' };
const claim = { claimId: 'c1', live: { name: 'Alex' }, previous: null, expiresInMs: 45000 };
const release = '/tickets/t1/assist-presence?claim=c1';
const deletes = () => request.mock.calls.filter(([, init]) => init?.method === 'DELETE');
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const thread = (fields = {}) => reply({ data: { id: 't1', comments: [], ...fields } });
const file = new File(['private bytes'], 'photo.png');
const storageKey = 'breeze.ticketSession.v1';

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  sessionStorage.clear();
  resetTicketSessionStoreForTests();
  useDockStore.setState({ active: null });
  useOrgStore.setState({ currentOrgId: null, allOrgs: false });
  useAuthStore.setState({ user: { id: 'u1' } as NonNullable<ReturnType<typeof useAuthStore.getState>['user']> });
  request.mockReset().mockImplementation(async (_, init) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    if (init?.method === 'PUT') return reply(claim);
    return thread();
  });
});

afterEach(() => {
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  vi.useRealTimers();
});

describe('ticket session', () => {
  it('shows the holder until an explicit takeover, ignoring duplicate joins', async () => {
    request.mockResolvedValueOnce(reply({ code: 'presence_held', live: { name: 'Sam' } }, 409));
    const joining = state().join('t1');
    expect(state().live.phase).toBe('joining');
    await Promise.all([joining, state().join('t1')]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(state().live).toMatchObject({ phase: 'held', holderName: 'Sam' });
    request.mockResolvedValueOnce(reply({ ...claim, previous: { name: 'Sam' } }));
    await state().join('t1', { takeover: true });
    expect(request).toHaveBeenLastCalledWith('/tickets/t1/assist-presence?client=web&takeover=1', { method: 'PUT' });
    expect(state().live).toMatchObject({ phase: 'live', tookOverFrom: 'Sam', claimId: 'c1', holderName: 'Alex' });
  });

  it.each([null, { id: 't1', number: '1' }])('keeps the old claim until a confirmed switch (%j)', async ticket => {
    await state().join('t1');
    request.mockResolvedValueOnce(reply({ code: 'live_elsewhere', ticket }, 409));
    await state().join('t2');
    expect(state().live).toMatchObject({ phase: 'elsewhere', elsewhere: ticket });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request).toHaveBeenCalledWith('/tickets/t1/assist-presence?renew=1&claim=c1', expect.anything());
    request.mockResolvedValueOnce(reply({ ...claim, claimId: 'c2' }));
    await state().join('t2', { switchTicket: true });
    expect(request).toHaveBeenLastCalledWith('/tickets/t2/assist-presence?client=web&switch=1', { method: 'PUT' });
    expect(state().live).toMatchObject({ phase: 'live', ticketId: 't2', claimId: 'c2' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request.mock.calls.filter(([url]) => String(url).includes('renew=1'))).toHaveLength(2);
    expect(deletes()).toEqual([]);
  });

  it('carries independently and waits for manual leave before putting away', async () => {
    await state().join('t1');
    state().carry(t2, { open: true });
    await state().refresh();
    expect(state().live.ticketId).toBe('t1');
    expect(deletes()).toEqual([]);
    const puttingAway = state().putAway();
    expect(state().carried).toEqual(t2);
    await puttingAway;
    expect(deletes()).toEqual([[release, { method: 'DELETE' }]]);
    expect(state().live.phase).toBe('idle');
    expect(state().carried).toBeNull();
    expect(useDockStore.getState().active).toBeNull();
  });

  it('puts away only for a resolved excluding org', async () => {
    state().carry(t1);
    await state().join('t1');
    for (const currentOrgId of ['o1', null]) useOrgStore.setState({ currentOrgId });
    useOrgStore.setState({ allOrgs: true });
    expect(state().carried).toEqual(t1);
    useOrgStore.setState({ currentOrgId: 'o2' });
    expect(deletes()).toEqual([[release, { method: 'DELETE' }]]);
    expect(state().carried).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['hook', 'expiry', 'replacement'])('clears memory, storage and live once on %s', async reason => {
    state().carry(t1);
    await state().join('t1');
    expect(sessionStorage.getItem(storageKey)).toBeTruthy();
    if (reason === 'hook') runLogoutHooks();
    useAuthStore.setState({ user: reason === 'replacement' ? { ...useAuthStore.getState().user!, id: 'u2' } : null });
    expect(deletes()).toEqual([[release, { method: 'DELETE', keepalive: true }]]);
    expect(state().live.phase).toBe('idle');
    expect(state().carried).toBeNull();
    expect(sessionStorage.getItem(storageKey)).toBeNull();
  });

  it('releases a join that resolves after logout without reviving live', async () => {
    const joining = state().join('t1');
    runLogoutHooks();
    await joining;
    expect(state().live.phase).toBe('idle');
    expect(deletes()).toEqual([[release, { method: 'DELETE', keepalive: true }]]);
  });

  it('counts unseen public messages without taking focus or the dock', async () => {
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    claimDock('help');
    const old = { id: 'a', isPublic: true, commentType: 'comment' };
    request.mockResolvedValueOnce(thread({ comments: [old] }));
    state().carry(t1);
    await state().refresh();
    expect(state().unread).toBe(0);
    const comments = [old, { ...old, id: 'b' }, { ...old, id: 'c', isPublic: false }, { ...old, id: 'd', commentType: 'system' }];
    request.mockResolvedValueOnce(thread({ comments }));
    await state().refresh();
    expect(state().unread).toBe(1);
    expect(useDockStore.getState().active).toBe('help');
    expect(document.activeElement).toBe(input);
    input.remove();
    claimDock('ticketReply');
    expect(state().unread).toBe(0);
    request.mockResolvedValueOnce(thread({ comments: [...comments, { ...old, id: 'e' }] }));
    await state().refresh();
    expect(state().unread).toBe(0);
  });

  it('delegates the read to the current page and ignores stale unregister', async () => {
    const unregister = state().registerPage('t2', vi.fn());
    const reload = vi.fn();
    const off = state().registerPage('t1', reload);
    unregister();
    state().carry(t1);
    expect(reload).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    off();
    await Promise.all([state().refresh(), state().refresh()]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ status: 'closed' }, 'ticket_closed'],
    [{ mergedIntoTicketId: 't2' }, 'ticket_merged'],
    [{ continuedAs: { ticketId: 't2' } }, 'ticket_continued'],
  ] as const)('ends live on %j', async (fields, end) => {
    await state().join('t1');
    request.mockResolvedValueOnce(thread(fields));
    state().carry(t1);
    await state().refresh();
    expect(state().live).toMatchObject({ phase: 'ended', claimId: null, end });
    expect(deletes()).toEqual([[release, { method: 'DELETE' }]]);
  });

  it('uses runAction, preserves the draft and attachment on failure and sends completed ids', async () => {
    setTicketComposerDraft('t1', { mode: 'reply', content: 'draft' });
    request.mockResolvedValueOnce(reply({ data: { id: 'a1' } }));
    await state().upload('t1', file);
    expect(request).toHaveBeenCalledWith('/tickets/t1/attachments', { method: 'POST', body: expect.any(FormData) });
    request.mockResolvedValueOnce(reply({ success: false, error: 'Failed' }));
    await expect(state().send('t1', 'draft', true)).rejects.toThrow('Failed');
    expect(runAction).toHaveBeenCalledTimes(2);
    expect(state().pendingSends.t1).toMatchObject([{ status: 'error', error: 'Failed', attachmentIds: ['a1'] }]);
    expect(getTicketComposerDraft('t1')?.content).toBe('draft');
    await state().send('t1', 'draft', true);
    expect(request).toHaveBeenLastCalledWith('/tickets/t1/comments', {
      method: 'POST', body: JSON.stringify({ content: 'draft', isPublic: true, attachmentIds: ['a1'] }),
    });
    expect(state().attachments.t1).toEqual([]);
    // The retry that went through replaces the failed entry.
    expect(state().pendingSends.t1).toEqual([]);
  });

  it('keeps a failed chip after a send that went through', async () => {
    request.mockResolvedValueOnce(reply({ data: { id: 'a1' } }));
    await state().upload('t1', file);
    const broken = new File(['x'], 'broken.png');
    request.mockResolvedValueOnce(reply({ error: 'down' }, 500));
    await expect(state().upload('t1', broken)).rejects.toBeTruthy();
    await state().send('t1', 'hello', true);
    expect(request).toHaveBeenCalledWith('/tickets/t1/comments', {
      method: 'POST', body: JSON.stringify({ content: 'hello', isPublic: true, attachmentIds: ['a1'] }),
    });
    expect(state().attachments.t1).toMatchObject([{ name: 'broken.png', status: 'error' }]);
  });

  it('keeps claimed on the live ticket while a refused join on another ticket shows its prompt', async () => {
    await state().join('t1');
    expect(state().claimed).toBe('t1');
    request.mockResolvedValueOnce(reply({ code: 'presence_held', live: { name: 'Sam' } }, 409));
    await state().join('t2');
    expect(state().live).toMatchObject({ ticketId: 't2', phase: 'held' });
    expect(state().claimed).toBe('t1');
    await state().leave();
    expect(state().claimed).toBeNull();
    expect(deletes()).toEqual([[release, { method: 'DELETE' }]]);
  });

  it('refreshes the live ticket on its page while another ticket is carried', async () => {
    const reload = vi.fn();
    state().registerPage('t1', reload);
    state().carry(t2);
    await vi.advanceTimersByTimeAsync(0);
    request.mockClear();
    await state().join('t1');
    reload.mockClear();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.filter(([url, init]) => !init?.method && String(url) === '/tickets/t2')).toHaveLength(0);
  });

  it('joins when asked even if the ticket is already carried', async () => {
    state().carry(t1);
    state().carry(t1, { joinLive: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledWith('/tickets/t1/assist-presence?client=web', { method: 'PUT' });
  });

  it('passes a permanent refusal to the composer without a toast', async () => {
    request.mockResolvedValueOnce(reply({ code: 'ATTACHMENT_TOO_LARGE' }, 413));
    await expect(state().upload('t1', file)).rejects.toMatchObject({ status: 413, code: 'ATTACHMENT_TOO_LARGE' });
    expect(state().attachments.t1?.[0]?.status).toBe('error');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('restores only done metadata, with a notice for interrupted uploads', async () => {
    state().carry(t1);
    await state().join('t1');
    request.mockResolvedValueOnce(reply({ data: { id: 'a1' } }));
    await state().upload('t1', file);
    const uploading = state().upload('t1', new File(['bytes'], 'lost.png'));
    expect(sessionStorage.getItem(storageKey)).not.toMatch(/private bytes|lost.png|claimId/);
    resetTicketSessionStoreForTests({ restore: true });
    await uploading.catch(() => undefined);
    expect(state().carried).toEqual(t1);
    expect(state().live.phase).toBe('idle');
    expect(state().attachments.t1).toMatchObject([{ status: 'done', id: 'a1' }]);
    expect(state().thread.notice).toBe('tickets:ticketReply.attachAgain');
  });
});

describe('ticket session races and read failures', () => {
  it('does not release a shared join answer adopted by a subsequent join', async () => {
    const first = state().join('t1');
    await state().leave();
    await Promise.all([first, state().join('t1')]);
    expect(state().live.claimId).toBe('c1');
    expect(deletes()).toEqual([]);
  });

  it('does not release the previous claim when the new ticket closes before a refused join', async () => {
    await state().join('t1');
    let refuse!: (response: Response) => void;
    request.mockReturnValueOnce(new Promise(resolve => { refuse = resolve; }))
      .mockResolvedValueOnce(thread({ id: 't2', status: 'closed' }));
    const joining = state().join('t2');
    state().carry(t2);
    await state().refresh();
    refuse(reply({ code: 'ticket_closed' }, 409));
    await joining;
    expect(deletes()).toEqual([]);
    await state().leave();
    expect(deletes()).toEqual([[release, { method: 'DELETE' }]]);
  });

  it('coalesces asynchronous page reads', async () => {
    const reload = vi.fn(async () => {});
    state().registerPage('t1', reload);
    state().carry(t1);
    await state().refresh();
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each([403, 404, 500])('handles a %i on refresh', async status => {
    state().carry(t1);
    await state().refresh();
    request.mockResolvedValueOnce(reply({}, status));
    await state().refresh();
    expect(state().thread.error).toBe(status === 500 ? 'load' : 'no_permission');
    expect(state().thread.ticket?.id).toBe(status === 500 ? 't1' : undefined);
  });

  it('drops an old thread read across a carry change and serializes the next read', async () => {
    let finish!: (response: Response) => void;
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(thread({ id: 't2' }));
    state().carry(t1);
    state().carry(t2);
    expect(request).toHaveBeenCalledTimes(1);
    finish(thread());
    await state().refresh();
    expect(state().thread.ticket?.id).toBe('t2');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('stops on a moved claim without sending a DELETE', async () => {
    await state().join('t1');
    request.mockResolvedValueOnce(reply({ code: 'presence_moved', live: { name: 'Sam' } }, 409));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state().live).toMatchObject({ phase: 'ended', claimId: null, holderName: 'Sam', end: 'presence_moved' });
    runLogoutHooks();
    expect(deletes()).toEqual([]);
  });

  it('keeps the creation state empty so a server-rendered island hydrates, then restores', async () => {
    sessionStorage.setItem(storageKey, JSON.stringify({ userId: 'u1', carried: t1, attachments: [], interrupted: [] }));
    vi.resetModules();
    const fresh = await import('./ticketSessionStore');
    // zustand hands getInitialState() to React as the server snapshot.
    expect(fresh.useTicketSessionStore.getInitialState().carried).toBeNull();
    expect(fresh.useTicketSessionStore.getState().carried).toEqual(t1);
    fresh.resetTicketSessionStoreForTests();
  });

  it('a join right after Leave live is not dropped', async () => {
    await state().join('t1');
    let finish!: (r: Response) => void;
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const leaving = state().leave();
    expect(state().live.phase).toBe('idle');
    request.mockResolvedValueOnce(reply({ ...claim, claimId: 'c2' }));
    const joining = state().join('t1');
    finish(new Response(null, { status: 204 }));
    await Promise.all([leaving, joining]);
    expect(state()).toMatchObject({ claimed: 't1', live: { phase: 'live', claimId: 'c2' } });
  });

  it('a claim ending on t1 keeps the prompt shown for t2', async () => {
    await state().join('t1');
    request.mockResolvedValueOnce(reply({ code: 'presence_held', live: { name: 'Sam' } }, 409));
    await state().join('t2');
    request.mockResolvedValueOnce(reply({ code: 'presence_moved', live: { name: 'Alex' } }, 409));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state().claimed).toBeNull();
    expect(state().live).toMatchObject({ ticketId: 't2', phase: 'held', holderName: 'Sam' });
  });

  it('clears the stored session instead of keeping a stale one when the carried ticket cannot be stored', () => {
    state().carry(t1);
    expect(JSON.parse(sessionStorage.getItem(storageKey)!).carried.ticketId).toBe('t1');
    state().carry({ ...t1, ticketId: 'bad id/with spaces' });
    expect(sessionStorage.getItem(storageKey)).toBeNull();
  });

  it('sends and uploads without crypto.randomUUID (plain-http self-hosts)', async () => {
    vi.stubGlobal('crypto', {});
    request.mockResolvedValueOnce(reply({ data: { id: 'a1' } }));
    await state().upload('t1', file);
    await state().send('t1', 'hello', true);
    expect(request).toHaveBeenCalledWith('/tickets/t1/comments', expect.objectContaining({ method: 'POST' }));
    vi.unstubAllGlobals();
  });

  it('a change of signed-in user empties the composer drafts', () => {
    setTicketComposerDraft('t1', { mode: 'internal', content: 'private' });
    expect(getTicketComposerDraft('t1')).toBeDefined();
    useAuthStore.setState({ user: { id: 'u2' } as NonNullable<ReturnType<typeof useAuthStore.getState>['user']> });
    expect(getTicketComposerDraft('t1')).toBeUndefined();
    expect(sessionStorage.getItem('breeze.ticketComposerDrafts.v2')).toBeNull();
  });
});

describe('reply notifications', () => {
  const comment: TicketComment = {
    id: 'a', commentType: 'comment', isPublic: true, authorRole: 'requester',
    authorType: 'portal', userId: null, portalUserId: null, authorName: null,
    createdAt: '2026-11-01T00:00:00Z', content: '', oldValue: null, newValue: null,
  };
  const newer = { ...comment, id: 'b', createdAt: '2026-11-02T00:00:00Z' };
  const detail = (comments = [comment]) => ({ id: 't1', comments } as TicketDetail);
  const read = '/tickets/t1/reply-notifications/read';
  const posts = () => request.mock.calls.filter(([, init]) => init?.method === 'POST');

  it('requires a public customer comment and trusts explicit roles over legacy fields', () => {
    for (const patch of [
      { deleted: true }, { isPublic: false }, { commentType: 'system' as const },
      { authorRole: 'technician' as const }, { authorRole: 'ai_assistant' as const },
      { authorRole: 'system' as const }, { authorRole: null, userId: 'tech' },
      { authorRole: null, authorType: 'console' },
    ]) expect(isCustomerReply({ ...comment, ...patch })).toBe(false);
    expect(isCustomerReply(comment)).toBe(true);
    expect(isCustomerReply({ ...comment, authorRole: 'participant', userId: 'u' })).toBe(true);
    expect(isCustomerReply({ ...comment, authorRole: null, authorType: null, portalUserId: 'p' })).toBe(true);
    for (const authorType of ['email', 'portal', 'assist']) {
      expect(isCustomerReply({ ...comment, authorRole: undefined, authorType })).toBe(true);
    }
  });

  it('marks once per newest customer reply even with concurrent shows and unsorted comments', async () => {
    state().registerPage('t1', vi.fn());
    useTicketSessionStore.setState({ carried: t1, unread: 2 });
    request.mockResolvedValue(reply({ marked: 1 }));
    const show = state().noteThreadShown;
    show('t1', detail());
    show('t1', detail());
    expect(posts()).toEqual([[read, { method: 'POST' }]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(state().repliesRead).toEqual({ ticketId: 't1', at: Date.now() });
    expect(state().unread).toBe(0);
    show('t1', detail([comment, { ...newer, deleted: true }]));
    expect(posts()).toHaveLength(1);
    show('t1', detail([newer, comment]));
    show('t1', detail([comment, newer]));
    expect(posts()).toHaveLength(2);
  });

  it('defers both the page and the active dock until visible, then marks new dock replies', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      state().registerPage('t2', vi.fn());
      state().noteThreadShown('t2', { ...detail(), id: 't2' });
      request.mockResolvedValueOnce(thread(detail())).mockResolvedValue(reply({ marked: 1 }));
      state().carry(t1, { open: true });
      await state().refresh();
      expect(posts()).toHaveLength(0);
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(posts().map(([url]) => url).sort()).toEqual([read, '/tickets/t2/reply-notifications/read']);
      request.mockResolvedValueOnce(thread(detail([newer])));
      await state().refresh();
      expect(posts()).toHaveLength(3);
    } finally {
      visibility.mockRestore();
    }
  });

  it('marks a cached thread when the dock opens', async () => {
    request.mockResolvedValueOnce(thread(detail()));
    state().carry(t1);
    await state().refresh();
    expect(posts()).toHaveLength(0);
    claimDock('ticketReply');
    expect(posts()).toEqual([[read, { method: 'POST' }]]);
  });

  it('ignores a mark-read response that arrives after a session reset', async () => {
    let finish!: (response: Response) => void;
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    state().noteThreadShown('t1', detail());
    expect(posts()).toEqual([[read, { method: 'POST' }]]);
    resetTicketSessionStoreForTests();
    finish(reply({ marked: 1 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(state().repliesRead).toBeNull();
  });

  it('tells the bell to refetch only when a mark actually read something', async () => {
    const changed = vi.fn();
    window.addEventListener(NOTIFICATIONS_CHANGED_EVENT, changed);
    try {
      request.mockResolvedValueOnce(reply({ marked: 0 })).mockResolvedValueOnce(reply({ marked: 2 }));
      state().noteThreadShown('t1', detail());
      await vi.advanceTimersByTimeAsync(0);
      expect(changed).not.toHaveBeenCalled();
      state().noteThreadShown('t1', detail([comment, newer]));
      await vi.advanceTimersByTimeAsync(0);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(NOTIFICATIONS_CHANGED_EVENT, changed);
    }
  });

  it('silently retries failed marks on the next show', async () => {
    request.mockResolvedValueOnce(reply({}, 404)).mockRejectedValueOnce(new Error()).mockResolvedValue(reply({ marked: 0 }));
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(state().repliesRead).toBeNull();
      state().noteThreadShown('t1', detail());
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(posts()).toHaveLength(3);
    expect(state().repliesRead?.ticketId).toBe('t1');
    expect(showToast).not.toHaveBeenCalled();
  });
});
