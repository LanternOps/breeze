import { beforeEach, describe, it, expect, vi } from 'vitest';

// ticketsSlice -> services/tickets -> services/api, whose RN-specific leaves are
// expo-secure-store and @sentry/react-native. Mock them so the reducer can be
// exercised in the node-only vitest environment (same approach as
// logoutResetContract.test.ts).
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

const api = vi.hoisted(() => ({ getTickets: vi.fn() }));
vi.mock('../services/tickets', async (original) => ({
  ...(await original<typeof import('../services/tickets')>()),
  getTickets: api.getTickets,
}));

import { configureStore } from '@reduxjs/toolkit';
import reducer, {
  applyStatusChange,
  fetchMoreTickets,
  fetchTickets,
  selectHasMoreTickets,
  setAssignee,
  setQueue,
  setReplies,
  markRepliesRead,
  selectTicketListParams,
  clearError,
  clearNewestFirst,
  showNewestTickets,
} from './ticketsSlice';
import type { TicketSummary } from '../services/tickets';

function ticket(over: Partial<TicketSummary> = {}): TicketSummary {
  return {
    id: 't1',
    internalNumber: 'TKT-1041',
    subject: 'Printer offline',
    status: 'open',
    priority: 'normal',
    orgId: 'o1',
    orgName: 'Example Org',
    deviceId: null,
    deviceHostname: null,
    assignedTo: null,
    assigneeName: null,
    dueDate: null,
    slaBreachedAt: null,
    firstResponseAt: null,
    createdAt: '2026-08-18T00:00:00Z',
    updatedAt: '2026-08-18T00:00:00Z',
    statusName: null,
    statusColor: null,
    ...over,
  };
}

const seeded = (over: Partial<ReturnType<typeof reducer>> = {}) => ({
  ...reducer(undefined, { type: '@@INIT' }),
  tickets: [ticket()],
  total: 1,
  ...over,
});

describe('ticketsSlice filters', () => {
  it('selects stable list params and omits a cleared reply filter', () => {
    const tickets = reducer(seeded(), setReplies('waiting'));
    const params = selectTicketListParams({ tickets });
    expect(params).toStrictEqual({ statusGroup: 'open', assignee: 'me', replies: 'waiting' });
    expect(selectTicketListParams({ tickets: { ...tickets, isLoading: true } })).toBe(params);
    expect(selectTicketListParams({ tickets: reducer(tickets, setReplies(null)) }))
      .toStrictEqual({ statusGroup: 'open', assignee: 'me' });
  });

  it('clears only the requested unread mark', () => {
    const state = seeded({ tickets: [ticket({ unreadReplies: 2 }), ticket({ id: 't2', unreadReplies: 1 })] });
    expect(reducer(state, markRepliesRead('t1')).tickets.map(t => t.unreadReplies)).toEqual([0, 1]);
  });

  it('sets queue and assignee independently', () => {
    let state = reducer(undefined, setQueue('closed'));
    expect(state.queue).toBe('closed');
    expect(state.assignee).toBe('me');
    state = reducer(state, setAssignee('all'));
    expect(state.queue).toBe('closed');
    expect(state.assignee).toBe('all');
  });

  it('clears the error without touching the list', () => {
    const state = reducer({ ...seeded(), error: 'boom' }, clearError());
    expect(state.error).toBeNull();
    expect(state.tickets).toHaveLength(1);
  });
});

describe('applyStatusChange', () => {
  it('updates in place when the ticket still belongs in the open queue', () => {
    const state = reducer(seeded({ queue: 'open' }), applyStatusChange({ id: 't1', status: 'pending' }));
    expect(state.tickets).toHaveLength(1);
    expect(state.tickets[0].status).toBe('pending');
    expect(state.total).toBe(1);
  });

  it('drops a resolved ticket out of the open queue and decrements the total', () => {
    const state = reducer(seeded({ queue: 'open' }), applyStatusChange({ id: 't1', status: 'resolved' }));
    expect(state.tickets).toHaveLength(0);
    expect(state.total).toBe(0);
  });

  it('keeps a resolved ticket when viewing the closed queue', () => {
    const state = reducer(
      seeded({ queue: 'closed', tickets: [ticket({ status: 'closed' })] }),
      applyStatusChange({ id: 't1', status: 'resolved' })
    );
    expect(state.tickets).toHaveLength(1);
    expect(state.tickets[0].status).toBe('resolved');
  });

  it('drops a reopened ticket out of the closed queue', () => {
    const state = reducer(
      seeded({ queue: 'closed', tickets: [ticket({ status: 'closed' })] }),
      applyStatusChange({ id: 't1', status: 'open' })
    );
    expect(state.tickets).toHaveLength(0);
  });

  it('is a no-op for an id that is not in the cached list', () => {
    const state = reducer(seeded(), applyStatusChange({ id: 'other', status: 'resolved' }));
    expect(state.tickets).toHaveLength(1);
    expect(state.total).toBe(1);
  });

  it('never drives the total negative', () => {
    const state = reducer(
      seeded({ queue: 'open', total: 0 }),
      applyStatusChange({ id: 't1', status: 'closed' })
    );
    expect(state.total).toBe(0);
  });
});

describe('fetchTickets filter guard', () => {
  // A fulfilled action only counts when it belongs to the newest started
  // request, so each case starts one first.
  const startedState = (over: Partial<ReturnType<typeof reducer>>) =>
    reducer({ ...seeded({ tickets: [], total: 0 }), ...over }, {
      type: 'tickets/fetchTickets/pending',
      meta: { requestId: 'R1' },
    });
  const fulfilled = (page: unknown, params: unknown) => ({
    type: 'tickets/fetchTickets/fulfilled',
    payload: { page, params },
    meta: { requestId: 'R1' },
  });

  it.each([null, 'unread', 'waiting'] as const)('guards responses when replies is %s', (replies) => {
    for (const fetched of [null, 'unread', 'waiting']) {
      const state = reducer(
        startedState({ replies }),
        fulfilled({ tickets: [ticket()], total: 1 }, fetched ? { replies: fetched } : {})
      );
      expect(state.total).toBe(fetched === replies ? 1 : 0);
    }
  });

  it('applies a response whose filters match the current selection', () => {
    const state = reducer(
      startedState({ queue: 'open', assignee: 'me' }),
      fulfilled({ tickets: [ticket()], total: 1 }, { statusGroup: 'open', assignee: 'me' })
    );
    expect(state.tickets).toHaveLength(1);
    expect(state.total).toBe(1);
  });

  it('discards a slow response for filters the user has already moved off', () => {
    // User was on open/me, switched to closed/me; the in-flight open response
    // lands last and must not clobber the newer list.
    const state = reducer(
      startedState({ queue: 'closed', assignee: 'me' }),
      fulfilled({ tickets: [ticket(), ticket()], total: 2 }, { statusGroup: 'open', assignee: 'me' })
    );
    expect(state.tickets).toHaveLength(0);
    expect(state.total).toBe(0);
  });

  it('discards a stale response when only the assignee changed', () => {
    const state = reducer(
      startedState({ queue: 'open', assignee: 'all' }),
      fulfilled({ tickets: [ticket()], total: 1 }, { statusGroup: 'open', assignee: 'me' })
    );
    expect(state.tickets).toHaveLength(0);
  });
});

describe('fetchTickets request-id ordering', () => {
  const pending = (requestId: string) => ({
    type: 'tickets/fetchTickets/pending',
    meta: { requestId },
  });
  const fulfilledWith = (requestId: string, page: unknown, params: unknown) => ({
    type: 'tickets/fetchTickets/fulfilled',
    payload: { page, params },
    meta: { requestId },
  });
  const rejectedWith = (requestId: string, message: string) => ({
    type: 'tickets/fetchTickets/rejected',
    payload: message,
    meta: { requestId },
  });
  const sameFilters = { statusGroup: 'open', assignee: 'me' };

  it('ignores an older same-filter response that lands after a newer one', () => {
    let state = reducer(seeded({ tickets: [], total: 0 }), pending('A'));
    state = reducer(state, pending('B'));
    // B is newest; it wins.
    state = reducer(state, fulfilledWith('B', { tickets: [ticket()], total: 1 }, sameFilters));
    expect(state.total).toBe(1);
    // A finishes last with two rows and must be discarded.
    state = reducer(
      state,
      fulfilledWith('A', { tickets: [ticket(), ticket()], total: 2 }, sameFilters)
    );
    expect(state.total).toBe(1);
    expect(state.tickets).toHaveLength(1);
  });

  it('ignores a rejection from an abandoned request', () => {
    let state = reducer(seeded(), pending('A'));
    state = reducer(state, pending('B'));
    state = reducer(state, rejectedWith('A', 'stale failure'));
    expect(state.error).toBeNull();
    // ...and it must not clear the spinner while B is still running.
    expect(state.isLoading).toBe(true);
  });

  it('surfaces a rejection from the current request', () => {
    let state = reducer(seeded(), pending('B'));
    state = reducer(state, rejectedWith('B', 'real failure'));
    expect(state.error).toBe('real failure');
    expect(state.isLoading).toBe(false);
  });
});

describe('applyStatusChange custom labels', () => {
  it('clears a stale custom status label when the status moves', () => {
    const state = reducer(
      seeded({ queue: 'open', tickets: [ticket({ statusName: 'Investigating' })] }),
      applyStatusChange({ id: 't1', status: 'pending' })
    );
    // statusLabel() prefers statusName, so keeping it would show
    // "Investigating" on a pending ticket.
    expect(state.tickets[0].statusName).toBeNull();
    expect(state.tickets[0].status).toBe('pending');
  });

  it('adopts a new custom label when one is supplied', () => {
    const state = reducer(
      seeded({ queue: 'open', tickets: [ticket({ statusName: 'Investigating' })] }),
      applyStatusChange({ id: 't1', status: 'pending', statusName: 'Awaiting parts' })
    );
    expect(state.tickets[0].statusName).toBe('Awaiting parts');
  });
});

describe('spinner ownership', () => {
  const pending = (requestId: string) => ({
    type: 'tickets/fetchTickets/pending',
    meta: { requestId },
  });
  const fulfilledWith = (requestId: string, params: unknown) => ({
    type: 'tickets/fetchTickets/fulfilled',
    payload: { page: { tickets: [ticket()], total: 1 }, params },
    meta: { requestId },
  });

  it('clears isLoading when the CURRENT request lands with filters the user moved off', () => {
    // The request is still the newest, so nobody else will clear the spinner.
    // Discard its data, but do not strand isLoading=true.
    let state = reducer(seeded({ queue: 'open', tickets: [], total: 0 }), pending('A'));
    state = reducer(state, setQueue('closed'));
    state = reducer(state, fulfilledWith('A', { statusGroup: 'open', assignee: 'me' }));
    expect(state.isLoading).toBe(false);
    expect(state.tickets).toHaveLength(0);
  });

  it('leaves isLoading true when an OLDER request lands and a newer one is running', () => {
    let state = reducer(seeded({ tickets: [], total: 0 }), pending('A'));
    state = reducer(state, pending('B'));
    state = reducer(state, fulfilledWith('A', { statusGroup: 'open', assignee: 'me' }));
    expect(state.isLoading).toBe(true);
  });
});

describe('a change of the filter', () => {
  it.each([
    ['queue', setQueue('closed')],
    ['assignee', setAssignee('all')],
    ['replies', setReplies('unread')],
  ])('clears the rows of the old filter at once (%s)', (_name, action) => {
    const state = reducer(seeded({ error: 'old', loaded: true, nextPage: 2 }), action);
    expect(state.tickets).toEqual([]);
    expect(state.total).toBe(0);
    expect(state.loaded).toBe(false);
    expect(state.nextPage).toBeNull();
    expect(state.error).toBeNull();
  });

  it('keeps the rows when the chosen filter is tapped again', () => {
    const state = reducer(seeded({ loaded: true }), setQueue('open'));
    expect(state.tickets).toHaveLength(1);
    expect(state.loaded).toBe(true);
  });
});

describe('pages', () => {
  const PAGE = 50;
  /** A server with `all` tickets, answering like GET /tickets. */
  const serve = (all: TicketSummary[]) =>
    api.getTickets.mockImplementation(async ({ page = 1, limit = PAGE }) => ({
      tickets: all.slice((page - 1) * limit, page * limit), total: all.length, page, limit,
    }));
  const many = (n: number) => Array.from({ length: n }, (_, i) => ticket({ id: `t${i}` }));
  const newStore = () => configureStore({ reducer: { tickets: reducer } });
  const filters = { statusGroup: 'open', assignee: 'me' } as const;
  beforeEach(() => { api.getTickets.mockReset(); });

  it('loads page after page until the list is whole', async () => {
    serve(many(120));
    const store = newStore();
    await store.dispatch(fetchTickets(filters));
    expect(selectHasMoreTickets(store.getState())).toBe(true);
    await store.dispatch(fetchMoreTickets());
    expect(store.getState().tickets.tickets).toHaveLength(100);
    await store.dispatch(fetchMoreTickets());
    expect(store.getState().tickets.tickets.map((t) => t.id)).toEqual(many(120).map((t) => t.id));
    expect(selectHasMoreTickets(store.getState())).toBe(false);
    await store.dispatch(fetchMoreTickets());
    expect(api.getTickets).toHaveBeenCalledTimes(3);
  });

  it('asks once for two quick requests', async () => {
    serve(many(120));
    const store = newStore();
    await store.dispatch(fetchTickets(filters));
    await Promise.all([store.dispatch(fetchMoreTickets()), store.dispatch(fetchMoreTickets())]);
    expect(api.getTickets).toHaveBeenCalledTimes(2);
  });

  it('shows a ticket once when the list moved between two pages', async () => {
    const all = many(60);
    serve(all);
    const store = newStore();
    await store.dispatch(fetchTickets(filters));
    serve([ticket({ id: 'new' }), ...all]);
    await store.dispatch(fetchMoreTickets());
    const ids = store.getState().tickets.tickets.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(60);
  });

  it('keeps the depth of the list when the screen comes back, and drops it on pull to refresh', async () => {
    serve(many(120));
    const store = newStore();
    await store.dispatch(fetchTickets(filters));
    await store.dispatch(fetchMoreTickets());
    await store.dispatch(fetchTickets(filters));
    expect(store.getState().tickets.tickets).toHaveLength(100);
    await store.dispatch(fetchTickets({ ...filters, page: 1 }));
    expect(store.getState().tickets.tickets).toHaveLength(50);
  });

  it('never adds a page of the old filter to the new one', async () => {
    serve(many(120));
    const store = newStore();
    await store.dispatch(fetchTickets(filters));
    let answer!: (v: unknown) => void;
    api.getTickets.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const more = store.dispatch(fetchMoreTickets());
    store.dispatch(setQueue('closed'));
    answer({ tickets: many(3), total: 120, page: 2, limit: PAGE });
    await more;
    expect(store.getState().tickets.tickets).toEqual([]);
    expect(store.getState().tickets.loadingMore).toBe(false);
  });

  it('keeps the rows and says so when a further page fails, then can try again', async () => {
    serve(many(60));
    const store = newStore();
    await store.dispatch(fetchTickets(filters));
    api.getTickets.mockRejectedValueOnce(new Error('down'));
    await store.dispatch(fetchMoreTickets());
    expect(store.getState().tickets.tickets).toHaveLength(50);
    expect(store.getState().tickets.moreFailed).toBe(true);
    await store.dispatch(fetchMoreTickets());
    expect(store.getState().tickets.moreFailed).toBe(false);
    expect(store.getState().tickets.tickets).toHaveLength(60);
  });
});

describe('a deliberate sign-out', () => {
  const pending = (arg: unknown) => ({ type: 'auth/logout/pending', meta: { arg, requestId: 'x' } });
  it('is flagged, so that the drafts on the phone can go; a lost session is not', () => {
    expect(reducer(seeded(), pending({ deliberate: true })).signingOut).toBe(true);
    expect(reducer(seeded(), pending(undefined)).signingOut).toBe(false);
  });
});

describe('newest first', () => {
  const at = (...actions: Parameters<typeof reducer>[1][]) =>
    actions.reduce((state, action) => reducer(state, action), reducer(undefined, { type: 'init' }));
  const params = (state: ReturnType<typeof reducer>) => selectTicketListParams({ tickets: state });

  it('shows every open ticket in that order, and forgets the rows of the other order', () => {
    const before = { ...at(setQueue('open'), setAssignee('all')), tickets: [ticket()], total: 1, loaded: true };
    const after = reducer(before, showNewestTickets());
    expect(params(after)).toEqual({ statusGroup: 'open', assignee: 'all', sort: 'newest' });
    expect(after).toMatchObject({ tickets: [], loaded: false });
  });

  it('ends with its own button or another queue', () => {
    expect(params(at(showNewestTickets(), clearNewestFirst()))).not.toHaveProperty('sort');
    expect(params(at(showNewestTickets(), setQueue('closed')))).not.toHaveProperty('sort');
  });

  it('asks for further pages in the same order', async () => {
    api.getTickets.mockResolvedValue({ tickets: [ticket()], total: 2, page: 1, limit: 1 });
    const store = configureStore({ reducer: { tickets: reducer } });
    store.dispatch(showNewestTickets());
    await store.dispatch(fetchTickets(selectTicketListParams(store.getState())));
    expect(store.getState().tickets.loaded).toBe(true);
    await store.dispatch(fetchMoreTickets());
    expect(api.getTickets).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, sort: 'newest' }));
  });
});
