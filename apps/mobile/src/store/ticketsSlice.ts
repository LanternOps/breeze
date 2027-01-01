import { createSelector, createSlice, createAsyncThunk, type PayloadAction } from '@reduxjs/toolkit';

import {
  getTickets,
  readFailureText,
  type ListTicketsParams,
  type TicketAssigneeFilter,
  type TicketPage,
  type TicketSummary,
  type TicketReplyFilter,
} from '../services/tickets';

export type TicketQueueFilter = 'open' | 'closed';

interface TicketsState {
  tickets: TicketSummary[];
  total: number;
  isLoading: boolean;
  error: string | null;
  queue: TicketQueueFilter;
  replies: TicketReplyFilter | null;
  assignee: TicketAssigneeFilter;
  /** The open queue by creation instead of triage order, to look for a new ticket. */
  newestFirst: boolean;
  lastFetched: string | null;
  /**
   * requestId of the most recently STARTED fetch. Only that request may write
   * results or errors: two fetches with identical filters can still land out of
   * order, and a filter check alone cannot tell them apart.
   */
  currentRequestId: string | null;
  /**
   * The rows answer the filters now selected. False from the tap on a filter
   * until its first answer: an empty list then means "reading", not "none".
   */
  loaded: boolean;
  /** The next page to ask for, or null when the server has no more rows. */
  nextPage: number | null;
  loadingMore: boolean;
  moreFailed: boolean;
  moreRequestId: string | null;
  /** The person chose to sign out: what they typed on this phone has to go. */
  signingOut: boolean;
}

const initialState: TicketsState = {
  tickets: [],
  total: 0,
  isLoading: false,
  error: null,
  queue: 'open',
  replies: null,
  assignee: 'me',
  newestFirst: false,
  lastFetched: null,
  currentRequestId: null,
  loaded: false,
  nextPage: null,
  loadingMore: false,
  moreFailed: false,
  moreRequestId: null,
  signingOut: false,
};

const inTickets = (getState: () => unknown): TicketsState =>
  (getState() as { tickets: TicketsState }).tickets;

type ListFilters = Pick<TicketsState, 'queue' | 'assignee' | 'replies' | 'newestFirst'>;
const listParams = ({ queue, assignee, replies, newestFirst }: ListFilters) => ({
  statusGroup: queue,
  assignee,
  ...(replies ? { replies } : {}),
  ...(newestFirst ? { sort: 'newest' as const } : {}),
});

/** A short page is the last one, whatever the total says: the list may have moved. */
function pageAfter(answer: TicketPage): number | null {
  const whole = answer.tickets.length < answer.limit || answer.page * answer.limit >= answer.total;
  return whole ? null : answer.page + 1;
}

/** Rows can move between two pages, so a ticket may arrive twice. */
function appendNew(rows: TicketSummary[], more: readonly TicketSummary[]): TicketSummary[] {
  const known = new Set(rows.map((t) => t.id));
  return [...rows, ...more.filter((t) => !known.has(t.id))];
}

/**
 * Reads the list again. Without `page` it reads as many pages as are on the
 * screen, so coming back from a ticket does not throw the person back to the
 * first 50. `page: 1` (pull to refresh) starts over.
 */
export const fetchTickets = createAsyncThunk(
  'tickets/fetchTickets',
  async (params: ListTicketsParams, { rejectWithValue, getState }) => {
    try {
      const now = inTickets(getState);
      let page = await getTickets(params);
      const rows = now.loaded && matchesCurrentFilters(now, params) ? now.tickets.length : 0;
      const depth = params.page === undefined ? Math.ceil(rows / page.limit) : 1;
      let nextPage = pageAfter(page);
      while (nextPage !== null && nextPage <= depth) {
        const further = await getTickets({ ...params, page: nextPage });
        nextPage = pageAfter(further);
        page = { ...further, tickets: appendNew(page.tickets, further.tickets) };
      }
      // Echo the filters back so the reducer can drop a response that lost the
      // race: switching queue/assignee fires a new request while the previous
      // one is in flight, and the slower one must not overwrite the newer.
      return { page, params, nextPage };
    } catch (error: unknown) {
      return rejectWithValue(readFailureText(error, 'Failed to load tickets'));
    }
  }
);

/** The next page of the list now on the screen. Does nothing when there is none. */
export const fetchMoreTickets = createAsyncThunk(
  'tickets/fetchMoreTickets',
  async (_: void, { getState }) => {
    const state = inTickets(getState);
    const answer = await getTickets({
      ...listParams(state),
      page: state.nextPage ?? 1,
    });
    return { answer, nextPage: pageAfter(answer) };
  },
  {
    condition: (_, { getState }) => {
      const state = inTickets(getState);
      // A list being read again brings its own page numbers.
      return state.nextPage !== null && !state.loadingMore && !state.isLoading;
    },
  }
);

/** True when a response was produced by the filters currently selected. */
function matchesCurrentFilters(state: TicketsState, params: ListTicketsParams): boolean {
  const forQueue = params.statusGroup ?? state.queue;
  const forAssignee = params.assignee ?? state.assignee;
  return forQueue === state.queue && forAssignee === state.assignee
    && (params.replies ?? null) === state.replies
    && (params.sort === 'newest') === state.newestFirst;
}

/** Rows of another filter are wrong rows: they go with the tap, not with the answer. */
function forgetRows(state: TicketsState): void {
  state.tickets = [];
  state.total = 0;
  state.error = null;
  state.loaded = false;
  state.nextPage = null;
  state.loadingMore = false;
  state.moreFailed = false;
  state.moreRequestId = null;
}

/** True when this action belongs to the newest in-flight fetch. */
function isCurrentRequest(state: TicketsState, requestId: string | undefined): boolean {
  return state.currentRequestId === requestId;
}

const ticketsSlice = createSlice({
  name: 'tickets',
  initialState,
  reducers: {
    setQueue: (state, action: PayloadAction<TicketQueueFilter>) => {
      if (state.queue === action.payload) return;
      state.queue = action.payload;
      state.newestFirst = false;
      forgetRows(state);
    },
    setAssignee: (state, action: PayloadAction<TicketAssigneeFilter>) => {
      if (state.assignee === action.payload) return;
      state.assignee = action.payload;
      forgetRows(state);
    },
    setReplies: (state, action: PayloadAction<TicketReplyFilter | null>) => {
      if (state.replies === action.payload) return;
      state.replies = action.payload;
      forgetRows(state);
    },
    /** Every open ticket, newest first: a ticket that was just made is at the top. */
    showNewestTickets: (state) => {
      state.queue = 'open';
      state.assignee = 'all';
      state.replies = null;
      state.newestFirst = true;
      forgetRows(state);
    },
    clearNewestFirst: (state) => {
      if (!state.newestFirst) return;
      state.newestFirst = false;
      forgetRows(state);
    },
    markRepliesRead: (state, action: PayloadAction<string>) => {
      const ticket = state.tickets.find(t => t.id === action.payload);
      if (ticket) ticket.unreadReplies = 0;
    },
    clearError: (state) => {
      state.error = null;
    },
    /**
     * Reconcile the cached row with what the detail screen just READ. Updates in
     * place only: a passive refresh must never delete a row or move the total,
     * because merely opening a ticket somebody else resolved would then make it
     * vanish from the queue behind the user with no explanation.
     */
    syncTicketFromDetail: (
      state,
      action: PayloadAction<{
        id: string;
        status: TicketSummary['status'];
        statusName?: string | null;
        statusColor?: string | null;
      }>
    ) => {
      const index = state.tickets.findIndex((t) => t.id === action.payload.id);
      if (index === -1) return;
      state.tickets[index].status = action.payload.status;
      state.tickets[index].statusName = action.payload.statusName ?? null;
      state.tickets[index].statusColor = action.payload.statusColor ?? null;
    },
    /**
     * Fold a status change the USER just made back into the cached list. A
     * ticket that no longer belongs in the visible queue is dropped, which is
     * why this is reserved for deliberate actions — see `syncTicketFromDetail`
     * for the passive read path, which must not delete rows.
     */
    applyStatusChange: (
      state,
      action: PayloadAction<{
        id: string;
        status: TicketSummary['status'];
        statusName?: string | null;
        statusColor?: string | null;
      }>
    ) => {
      const index = state.tickets.findIndex((t) => t.id === action.payload.id);
      if (index === -1) return;
      const isClosed = action.payload.status === 'resolved' || action.payload.status === 'closed';
      const belongsInQueue = state.queue === 'closed' ? isClosed : !isClosed;
      if (belongsInQueue) {
        state.tickets[index].status = action.payload.status;
        // Drop the tenant's custom label: `statusLabel` prefers `statusName`,
        // so keeping the old one shows e.g. "Investigating" on a ticket that
        // has moved to pending. Null falls back to the canonical label until
        // the next list fetch supplies the new custom name.
        state.tickets[index].statusName = action.payload.statusName ?? null;
        state.tickets[index].statusColor = action.payload.statusColor ?? null;
      } else {
        state.tickets.splice(index, 1);
        state.total = Math.max(0, state.total - 1);
      }
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(fetchTickets.pending, (state, action) => {
        state.currentRequestId = action.meta.requestId;
        state.isLoading = true;
        state.error = null;
        // This read replaces the list, so a page on its way has nothing to join.
        state.loadingMore = false;
        state.moreFailed = false;
        state.moreRequestId = null;
      })
      .addCase(fetchTickets.fulfilled, (state, action) => {
        // An older request must not touch anything.
        if (!isCurrentRequest(state, action.meta.requestId)) return;
        // The newest request has finished, so the spinner is owned by nobody
        // else — clear it even when the payload is discarded below. Gating this
        // on the filter check too would strand isLoading=true whenever filters
        // changed before the in-flight response landed and no replacement
        // request had started yet.
        state.isLoading = false;
        if (!matchesCurrentFilters(state, action.payload.params)) {
          // Right request, filters the user has since moved off: drop the data
          // rather than rendering the previous queue.
          return;
        }
        state.tickets = action.payload.page.tickets;
        state.total = action.payload.page.total;
        state.nextPage = action.payload.nextPage ?? null;
        state.loaded = true;
        state.lastFetched = new Date().toISOString();
        state.error = null;
      })
      .addCase(fetchTickets.rejected, (state, action) => {
        // An abandoned request must not surface an error over a newer view, nor
        // clear the spinner while the current request is still running.
        if (!isCurrentRequest(state, action.meta.requestId)) return;
        state.isLoading = false;
        state.error = action.payload as string;
      })
      .addCase(fetchMoreTickets.pending, (state, action) => {
        state.moreRequestId = action.meta.requestId;
        state.loadingMore = true;
        state.moreFailed = false;
      })
      .addCase(fetchMoreTickets.fulfilled, (state, action) => {
        if (state.moreRequestId !== action.meta.requestId) return;
        state.moreRequestId = null;
        state.loadingMore = false;
        state.tickets = appendNew(state.tickets, action.payload.answer.tickets);
        state.total = action.payload.answer.total;
        state.nextPage = action.payload.nextPage;
      })
      .addCase(fetchMoreTickets.rejected, (state, action) => {
        if (state.moreRequestId !== action.meta.requestId) return;
        state.moreRequestId = null;
        state.loadingMore = false;
        state.moreFailed = true;
      })
      // By its string, as in ./resettable: importing the auth slice would close
      // an import cycle. Every end of a sign-out resets this slice anyway.
      .addMatcher(
        (action): action is { type: string; meta: { arg?: { deliberate?: boolean } } } =>
          action.type === 'auth/logout/pending',
        (state, action) => {
          state.signingOut = action.meta.arg?.deliberate === true;
        }
      );
  },
});

export const {
  setQueue, setAssignee, setReplies, showNewestTickets, clearNewestFirst, markRepliesRead, clearError, applyStatusChange, syncTicketFromDetail,
} = ticketsSlice.actions;

export default ticketsSlice.reducer;

// Selectors
export const selectTickets = (state: { tickets: TicketsState }) => state.tickets.tickets;
export const selectTicketsLoading = (state: { tickets: TicketsState }) => state.tickets.isLoading;
export const selectTicketsError = (state: { tickets: TicketsState }) => state.tickets.error;
export const selectTicketQueue = (state: { tickets: TicketsState }) => state.tickets.queue;
export const selectTicketAssignee = (state: { tickets: TicketsState }) => state.tickets.assignee;
export const selectTicketListParams = createSelector(
  [
    selectTicketQueue,
    selectTicketAssignee,
    (state: { tickets: TicketsState }) => state.tickets.replies,
    (state: { tickets: TicketsState }) => state.tickets.newestFirst,
  ],
  (queue, assignee, replies, newestFirst) => listParams({ queue, assignee, replies, newestFirst })
);
export const selectTicketsLoaded = (state: { tickets: TicketsState }) => state.tickets.loaded;
export const selectHasMoreTickets = (state: { tickets: TicketsState }) => state.tickets.nextPage !== null;
export const selectLoadingMoreTickets = (state: { tickets: TicketsState }) => state.tickets.loadingMore;
export const selectMoreTicketsFailed = (state: { tickets: TicketsState }) => state.tickets.moreFailed;
export const selectSigningOut = (state: { tickets: TicketsState }) => state.tickets.signingOut;
export const selectTicketTotal = (state: { tickets: TicketsState }) => state.tickets.total;
