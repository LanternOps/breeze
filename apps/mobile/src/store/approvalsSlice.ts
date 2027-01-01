import {
  createAsyncThunk,
  createSlice,
  type PayloadAction,
  type ThunkDispatch,
  type UnknownAction,
} from '@reduxjs/toolkit';
import {
  type ApprovalRequest,
  type ApprovalStatus,
  type ReauthFactor,
  approveRequest as apiApprove,
  denyRequest as apiDeny,
  fetchApproval as apiFetchOne,
  fetchPendingApprovals as apiFetchPending,
  reportSuspicious as apiReportSuspicious,
} from '../services/approvals';
import { readCachedApprovals, writeCachedApprovals, clearCachedApproval } from '../services/approvalCache';
import { gatherApprovalProof } from '../services/approverDevice';

/** How a request ended that the person was shown, or was about to be shown. */
export type NoticeOutcome = Exclude<ApprovalStatus, 'pending'> | 'decided' | 'removed' | 'gone' | OwnOutcome;

/** What this person just did, told on the page of the next request. `refused`: the server did not apply the approve. */
type OwnOutcome = 'confirmed' | 'refused' | 'declined' | 'flagged';

/** "That request was already …": the message about a request that is no longer on screen. */
export interface ApprovalNotice {
  approval: ApprovalRequest;
  /** `decided` and `gone`: the server does not say how it ended. `removed`: what it was for is gone. */
  outcome: NoticeOutcome;
  /** The request on screen while the message shows; null when there is none. */
  shownFor: string | null;
}

/**
 * The request a push (or a chat) asked to open. It is read first and shown
 * afterwards; until then the one on screen stays.
 */
export interface ApprovalOpening {
  id: string;
  /** `failed`: not opened, can be tried again. `gone`: the server does not have it (any more). */
  phase: 'loading' | 'failed' | 'gone';
  /**
   * `tapped`: the person asked for it. `raised`: a conversation did. Both come
   * on screen once read. `offered`: never over another request, only as a line
   * with "Show it".
   */
  how: 'tapped' | 'raised' | 'offered';
  /** The newest read for it. The failure of an older one says nothing. */
  readId?: string;
}

interface ApprovalsState {
  pending: ApprovalRequest[];
  focusId: string | null;
  opening: ApprovalOpening | null;
  notice: ApprovalNotice | null;
  /** The request whose prompt for the face or finger is open (whileConfirming.ts). */
  confirming: string | null;
  /**
   * Set while the page shows a request that took the place of another without
   * the person asking: its buttons wait a moment. Ended by `swapSettled`.
   */
  swap: number | null;
  swapCount: number;
  /**
   * Requests known to be decided. A request never returns to `pending` (see
   * decisionTarget.ts), so an answer that still has one of these is an old one.
   */
  settledIds: string[];
  /** Order in which the reads were sent, so that an older answer never replaces a newer one. */
  reads: {
    count: number;
    /** Reads on the way: request id of the thunk → its number. */
    sent: Record<string, number>;
    /** Number of the newest list in `pending`. */
    list: number;
    /** Number of the newest single read, for each approval. */
    row: Record<string, number>;
  };
  /**
   * Approvals the user set aside with "Later" (#6212). They stay in `pending`
   * (and the approvals list) but automatic refocus prefers any non-deferred
   * row, so a deferred one only takes over again when nothing else is left.
   */
  deferredIds: string[];
  loading: boolean;
  error: string | null;
  decisionInFlight: Record<string, 'approve' | 'deny' | undefined>;
  /** Confirmed approvals that left no other request on screen; the green flash plays when it grows. */
  approvedCount: number;
  /**
   * True once `/pending` has answered at least once this session.
   *
   * Before that, an empty `pending` means "haven't asked yet", not "nothing is
   * awaiting a decision" — and the two are not interchangeable. The
   * notification sweep keys off this so a cold start cannot clear the banner
   * for a request that is in fact still live.
   */
  hasSynced: boolean;
}

const initialState: ApprovalsState = {
  pending: [],
  focusId: null,
  opening: null,
  notice: null,
  confirming: null,
  swap: null,
  swapCount: 0,
  settledIds: [],
  reads: { count: 0, sent: {}, list: 0, row: {} },
  deferredIds: [],
  loading: false,
  error: null,
  decisionInFlight: {},
  approvedCount: 0,
  hasSynced: false,
};

export const hydrateFromCache = createAsyncThunk('approvals/hydrate', async () => {
  return await readCachedApprovals();
});

/** This slice's state inside a thunk, which cannot import the store's own type. */
function stateOf(getState: () => unknown): ApprovalsState {
  return (getState() as { approvals: ApprovalsState }).approvals;
}

export const refreshPending = createAsyncThunk('approvals/refresh', async (_: void, { getState }) => {
  const list = await apiFetchPending();
  // Asked for before a decision, this list can still have the decided request.
  const settled = stateOf(getState).settledIds;
  const open = list.filter((a) => !settled.includes(a.id));
  await writeCachedApprovals(open);
  return open;
});

/**
 * Reads one request. Only the list names the organization, so the list is read
 * beside it; it is not waited for, because a request that can be shown must not
 * be held back by a name.
 */
export const fetchOne = createAsyncThunk('approvals/fetchOne', async (id: string, { dispatch, getState }) => {
  const known = stateOf(getState).pending.some((a) => a.id === id && a.orgName);
  if (!known) void dispatch(refreshPending());
  return await apiFetchOne(id);
});

/**
 * Approve arg accepts either a bare id (legacy shape — every pre-existing
 * caller and test) or `{ id, acknowledgedPatterns }` when the approval is a
 * `script_proposal` carrying ticked STRICT patterns (#5612 W03). Kept a union
 * rather than widening every caller to the object form so the
 * `decisionInFlight`/error reducers (keyed by plain id) don't have to change
 * shape for every existing dispatch site and test fixture.
 */
export type ApproveArg =
  | string
  | {
      id: string;
      acknowledgedPatterns?: string[];
      /**
       * #4052: critical-tier re-auth, as a one-shot GETTER rather than the
       * value. RTK copies the thunk arg into every lifecycle action's
       * `meta.arg`, so a plain password here would ride through the dispatch
       * pipeline (middleware, devtools, crash breadcrumbs). A function
       * serialises to nothing. Called once, right before the POST.
       */
      takeReauth?: () => ReauthFactor | undefined;
    };

function approveArgId(arg: ApproveArg): string {
  return typeof arg === 'string' ? arg : arg.id;
}

export const approve = createAsyncThunk('approvals/approve', async (arg: ApproveArg) => {
  const id = approveArgId(arg);
  const acknowledgedPatterns = typeof arg === 'string' ? undefined : arg.acknowledgedPatterns;
  // Breeze Authenticator (Phase 3) — opt-in hardware step-up. Best-effort: a
  // signed proof upgrades the recorded decision to L2 (mobile_hw_key); a device
  // without a registered key yields null and approves at L1 (Phase 3 never
  // blocks — enforcement is Phase 4). A cancelled biometric prompt DOES throw,
  // aborting the approve rather than silently downgrading a deliberate cancel.
  const proof = await gatherApprovalProof(id);
  const reauth = typeof arg === 'string' ? undefined : arg.takeReauth?.();
  const stepUp = proof || reauth ? { ...(proof ? { proof } : {}), ...(reauth ? { reauth } : {}) } : undefined;
  const updated = await apiApprove(id, stepUp, acknowledgedPatterns);
  await clearCachedApproval(id);
  return updated;
});

export const deny = createAsyncThunk(
  'approvals/deny',
  async (args: { id: string; reason?: string }) => {
    const updated = await apiDeny(args.id, args.reason);
    await clearCachedApproval(args.id);
    return updated;
  }
);

// Server-side: denies the row, revokes the requesting OAuth client, writes
// audit. Locally: removes the approval from `pending`, clears in-flight,
// rolls focus forward. Mirrors the deny.fulfilled reducer shape so the
// takeover screen unmounts cleanly.
export const reportSuspicious = createAsyncThunk(
  'approvals/reportSuspicious',
  async (id: string) => {
    await apiReportSuspicious(id);
    await clearCachedApproval(id);
    return { id };
  }
);

function isLive(state: ApprovalsState, id: string | null): boolean {
  return state.pending.some((a) => a.id === id && a.status === 'pending');
}

/** The person is confirming `id`, or its decision is on the way to the server. */
function isBusy(state: ApprovalsState, id: string | null): boolean {
  return id !== null && (state.confirming === id || state.decisionInFlight[id] !== undefined);
}

/** The request on screen is being decided: no other one may take its page. */
function isHeld(state: ApprovalsState): boolean {
  return isLive(state, state.focusId) && isBusy(state, state.focusId);
}

/**
 * The only place that changes `focusId`: a message belongs to the page it was
 * shown on. `asked`: the person wanted exactly this request now.
 */
function moveFocus(state: ApprovalsState, id: string | null, asked = false): void {
  if (state.focusId !== id) {
    state.swap = state.focusId !== null && id !== null && !asked ? ++state.swapCount : null;
    // Said while no request was on screen: still owed to whoever sees the next one.
    if (state.notice?.shownFor === null && id !== null) state.notice.shownFor = id;
    else state.notice = null;
    if (state.focusId !== null && state.opening?.phase === 'gone') state.opening = null;
  }
  if (state.opening?.id === id && isLive(state, id)) state.opening = null;
  state.focusId = id;
}

/**
 * Drop `id` from the queue and roll focus onto the next still-pending request.
 *
 * Every removal path must go through here. Filtering `pending` without moving
 * `focusId` strands the rest of the queue: the takeover selector requires
 * `focusId` to name a row whose status is still `'pending'`, so a `focusId`
 * left pointing at a removed/decided row renders "No pending approvals" while
 * real requests sit behind it (#3026).
 */
function dropAndRefocus(state: ApprovalsState, id: string): void {
  state.pending = state.pending.filter((a) => a.id !== id);
  if (state.focusId === id) {
    moveFocus(state, pickRefocus(state));
  }
  pruneDeferred(state);
}

/** `id` is decided: drop it, and let no late answer bring it back. */
function settle(state: ApprovalsState, id: string): void {
  if (!state.settledIds.includes(id)) state.settledIds.push(id);
  if (state.opening?.id === id) state.opening = null;
  dropAndRefocus(state, id);
}

/**
 * The server answered a decision made here. With another request on screen
 * now, a message names the one it was for; otherwise ApprovalScreen's toast
 * says it.
 */
function settleDecision(state: ApprovalsState, id: string, outcome: NoticeOutcome): void {
  const decided = state.pending.find((a) => a.id === id);
  settle(state, id);
  if (!decided || state.focusId === null) return;
  state.notice = { approval: decided, outcome, shownFor: state.focusId };
}

/** The decision came too late. */
function settleTooLate(state: ApprovalsState, id: string, code: string | undefined): void {
  settleDecision(state, id, code === 'EXPIRED' ? 'expired' : code === 'TARGET_REMOVED' ? 'removed' : 'decided');
}

/**
 * Next focus when the current one is gone: the request the user asked to open,
 * else a pending row the user has not deferred, else (a deferred one is all
 * that is left) the first pending row — which is un-deferred so it is a normal
 * takeover again (#6212).
 */
function pickRefocus(state: ApprovalsState): string | null {
  const live = state.pending.filter((a) => a.status === 'pending');
  const deferred = state.deferredIds ?? [];
  const chosen =
    live.find((a) => a.id === state.opening?.id) ?? live.find((a) => !deferred.includes(a.id)) ?? live[0];
  if (!chosen) return null;
  state.deferredIds = deferred.filter((d) => d !== chosen.id);
  if (state.opening?.id === chosen.id) state.opening = null;
  return chosen.id;
}

/**
 * Show the request being opened, now that it is in the queue. Not over one
 * that is being confirmed or whose decision is on its way: that one's answer
 * must come back to the page it was given on, and the roll forward then picks
 * this one.
 */
function showOpened(state: ApprovalsState): void {
  const opening = state.opening;
  if (opening?.phase !== 'loading' || !isLive(state, opening.id)) return;
  if (opening.id !== state.focusId && isLive(state, state.focusId) && (opening.how === 'offered' || isHeld(state))) return;
  moveFocus(state, opening.id, opening.how === 'tapped');
  state.deferredIds = (state.deferredIds ?? []).filter((d) => d !== opening.id);
  state.opening = null;
}

/**
 * A decision failed, or its prompt ended without one, and its request is still
 * on screen. Do not put another one under a thumb that is about to try again,
 * also not when it is still loading; the line above offers it instead.
 */
function holdOpened(state: ApprovalsState): void {
  if (state.opening) state.opening.how = 'offered';
}

/** Number of the read an answer belongs to; null for a read sent before this state began. */
function takeRead(state: ApprovalsState, requestId: string | undefined): number | null {
  if (requestId === undefined) return ++state.reads.count;
  const sent = state.reads.sent[requestId] ?? null;
  delete state.reads.sent[requestId];
  return sent;
}

function noteRead(state: ApprovalsState, requestId: string | undefined): void {
  state.reads.count += 1;
  if (requestId !== undefined) state.reads.sent[requestId] = state.reads.count;
}

/** Drop deferrals that no longer name a pending row. */
function pruneDeferred(state: ApprovalsState): void {
  state.deferredIds = (state.deferredIds ?? []).filter((d) =>
    state.pending.some((a) => a.id === d && a.status === 'pending')
  );
}

/** Focus the pending row `step` places from the current one, wrapping. */
function stepFocus(state: ApprovalsState, step: 1 | -1): void {
  const live = state.pending.filter((a) => a.status === 'pending');
  if (live.length < 2) return;
  const i = live.findIndex((a) => a.id === state.focusId);
  const next = live[(i + step + live.length) % live.length];
  moveFocus(state, next.id, true);
  state.deferredIds = (state.deferredIds ?? []).filter((d) => d !== next.id);
}

/**
 * Decision-error codes that mean the request is settled server-side and will
 * never become actionable again. Surfaced by services/approvals.ts from the
 * 409/410 responses. On these the local row MUST go — leaving it pending is
 * what pinned the takeover screen open with a request the user could not
 * clear by any means (the classic "approved it in the browser, phone still
 * nags me" report).
 */
const TERMINAL_DECISION_ERRORS = new Set(['ALREADY_DECIDED', 'EXPIRED', 'TARGET_REMOVED']);

const slice = createSlice({
  name: 'approvals',
  initialState,
  reducers: {
    /** A conversation raised `id`. What the person asks for goes through the other actions. */
    setFocus(state, action: PayloadAction<string | null>) {
      const id = action.payload;
      // An explicit focus always wins over a deferral.
      state.deferredIds = (state.deferredIds ?? []).filter((d) => d !== id);
      if (id === null || (isLive(state, id) && (id === state.focusId || !isHeld(state)))) {
        state.opening = null;
        moveFocus(state, id);
        return;
      }
      // Not read yet, or the one on screen is being decided: that one stays.
      state.opening = { id, phase: 'loading', how: 'raised' };
      if (!isLive(state, state.focusId)) moveFocus(state, id);
    },
    /** A push asks for `id`: it comes on screen once it has been read. */
    openRequested(state, action: PayloadAction<{ id: string; tapped: boolean }>) {
      const { id, tapped } = action.payload;
      // A push nobody tapped does not take the place of a wish still loading.
      if (!tapped && state.opening?.phase === 'loading' && state.opening.how === 'tapped') return;
      if (state.focusId === id && isLive(state, id)) {
        if (tapped) state.opening = null;
        return;
      }
      state.opening = { id, phase: 'loading', how: tapped ? 'tapped' : 'offered' };
    },
    /** "Show it": the person goes to a request that is in the queue already. */
    showWaiting(state, action: PayloadAction<string>) {
      const id = action.payload;
      if (!isLive(state, id) || isHeld(state)) return;
      moveFocus(state, id, true);
      state.deferredIds = (state.deferredIds ?? []).filter((d) => d !== id);
    },
    confirmStarted(state, action: PayloadAction<string>) {
      state.confirming = action.payload;
    },
    confirmEnded(state, action: PayloadAction<string>) {
      if (state.confirming !== action.payload) return;
      state.confirming = null;
      // An approve it led to is on its way by now and holds the page itself.
      if (!isHeld(state)) holdOpened(state);
    },
    /** The pause of the buttons after swap number `payload` is over. */
    swapSettled(state, action: PayloadAction<number>) {
      if (state.swap === action.payload) state.swap = null;
    },
    dismissOpening(state) {
      state.opening = null;
    },
    dismissNotice(state) {
      state.notice = null;
    },
    focusNext(state) {
      stepFocus(state, 1);
    },
    focusPrev(state) {
      stepFocus(state, -1);
    },
    /**
     * "Later": set the focused approval aside and move to the next one the
     * user has not deferred. No-op when nothing else is available to show —
     * a lone approval keeps its takeover.
     */
    deferFocused(state) {
      const deferred = state.deferredIds ?? [];
      const live = state.pending.filter((a) => a.status === 'pending');
      const i = live.findIndex((a) => a.id === state.focusId);
      if (i < 0) return;
      const candidates = [...live.slice(i + 1), ...live.slice(0, i)];
      const next = candidates.find((a) => !deferred.includes(a.id));
      if (!next) return;
      state.deferredIds = [...deferred, live[i].id];
      moveFocus(state, next.id, true);
    },
    /**
     * Wall-clock sweep over the WHOLE queue.
     *
     * ApprovalScreen only ever ran an expiry timer against the focused
     * request, so anything queued behind it aged past `expiresAt` and stayed
     * `pending` forever. Callers pass the server's `now` explicitly so this
     * stays deterministic under test. A request that is being confirmed or whose
     * decision is on the way is left to the server's answer.
     */
    pruneExpired(state, action: PayloadAction<number>) {
      const now = action.payload;
      for (const a of state.pending) {
        if (a.status === 'pending' && !isBusy(state, a.id) && new Date(a.expiresAt).getTime() <= now) {
          a.status = 'expired';
        }
      }
      const shown = state.pending.find((a) => a.id === state.focusId);
      if (shown && shown.status !== 'pending') {
        moveFocus(state, pickRefocus(state));
        state.notice = { approval: shown, outcome: 'expired', shownFor: state.focusId };
      }
      pruneDeferred(state);
    },
    upsert(state, action: PayloadAction<ApprovalRequest>) {
      const i = state.pending.findIndex((a) => a.id === action.payload.id);
      if (i >= 0) state.pending[i] = action.payload;
      else state.pending.unshift(action.payload);
      if (!state.focusId) moveFocus(state, action.payload.id);
    },
    clearApprovalsError(state) {
      state.error = null;
    },
  },
  extraReducers: (b) => {
    b.addCase(hydrateFromCache.fulfilled, (s, a) => {
      // If a server refresh is already in flight or has populated pending,
      // don't let stale cache overwrite fresh data. Only seed an empty list.
      if (s.loading || s.pending.length > 0) return;
      s.pending = a.payload;
      if (a.payload.length > 0 && !s.focusId) moveFocus(s, a.payload[0].id);
    });

    b.addCase(refreshPending.pending, (s, a) => {
      noteRead(s, a.meta?.requestId);
      s.loading = true;
      s.error = null;
    });
    b.addCase(refreshPending.fulfilled, (s, a) => {
      const read = takeRead(s, a.meta?.requestId);
      if (read === null) return;
      s.loading = false;
      s.hasSynced = true;
      if (read < s.reads.list) return;
      s.reads.list = read;
      // The server list is authoritative. A request decided elsewhere (browser,
      // another approver device, server-side expiry) simply stops appearing
      // here, so focus must be re-derived from the new list rather than left
      // pointing at a row that no longer exists. Kept are only the rows this
      // list can say nothing about: read after it was asked for (a push), or
      // being confirmed or with a decision on the way whose own answer settles them.
      const listed = a.payload.filter((x) => !s.settledIds.includes(x.id));
      const kept = s.pending.filter(
        (x) =>
          !listed.some((l) => l.id === x.id) && ((s.reads.row[x.id] ?? 0) > read || isBusy(s, x.id))
      );
      const shown = s.pending.find((x) => x.id === s.focusId && x.status === 'pending');
      s.pending = [...kept, ...listed];
      s.reads.row = Object.fromEntries(kept.map((x) => [x.id, s.reads.row[x.id] ?? 0]));
      if (!isLive(s, s.focusId)) {
        moveFocus(s, pickRefocus(s));
        // Another request under the same thumb is said; a page that closes
        // because nothing waits any more speaks for itself.
        if (shown && s.focusId) s.notice = { approval: shown, outcome: 'gone', shownFor: s.focusId };
      }
      showOpened(s);
      pruneDeferred(s);
    });
    b.addCase(refreshPending.rejected, (s, a) => {
      const read = takeRead(s, a.meta?.requestId);
      if (read === null) return;
      s.loading = false;
      if (read < s.reads.list) return;
      s.error = a.error.message ?? 'Failed to load approvals';
    });

    b.addCase(fetchOne.pending, (s, a) => {
      noteRead(s, a.meta.requestId);
      if (s.opening?.id === a.meta.arg) s.opening = { ...s.opening, phase: 'loading', readId: a.meta.requestId };
    });
    b.addCase(fetchOne.fulfilled, (s, a) => {
      const read = takeRead(s, a.meta?.requestId);
      if (read === null) return;
      const row = a.payload;
      const asked = s.opening?.id === row.id;
      // Decided on this phone, or about to be: that answer says how it ended.
      if (isBusy(s, row.id)) {
        if (asked) s.opening = null;
        return;
      }
      // A push can land for a request that was already decided in the browser
      // between dispatch and delivery. Re-adding it to `pending` leaves a dead
      // row in the queue (and in the on-device cache) forever, so settle it —
      // and say so, or the request that stays on screen is taken for this one.
      if (row.status !== 'pending') {
        const shown = s.focusId === row.id && isLive(s, row.id);
        if (asked) s.opening = null;
        settle(s, row.id);
        if (!isLive(s, s.focusId)) moveFocus(s, pickRefocus(s));
        if (asked || shown) s.notice = { approval: row, outcome: row.status, shownFor: s.focusId };
        return;
      }
      if (s.settledIds.includes(row.id)) {
        if (asked) s.opening = null;
        return;
      }
      const i = s.pending.findIndex((x) => x.id === row.id);
      // The single read does not name the organization; keep the list's name.
      if (i >= 0) s.pending[i] = { ...row, orgName: row.orgName ?? s.pending[i].orgName };
      else s.pending.unshift(row);
      s.reads.row[row.id] = Math.max(s.reads.row[row.id] ?? 0, read);
      showOpened(s);
    });
    b.addCase(fetchOne.rejected, (s, a) => {
      if (takeRead(s, a.meta.requestId) === null) return;
      const id = a.meta.arg;
      const msg = a.error.message;
      const opening = s.opening?.id === id ? s.opening : null;
      if (opening?.readId !== undefined && opening.readId !== a.meta.requestId) return;
      if (msg === 'NOT_FOUND') {
        // Most settled requests answer this, so how it ended is not known. One
        // that was in the queue can still be named.
        const known = s.pending.find((x) => x.id === id && x.status === 'pending');
        if (known && isBusy(s, id)) return;
        if (known) {
          const shown = s.focusId === id;
          if (opening) s.opening = null;
          dropAndRefocus(s, id);
          if (opening || shown) s.notice = { approval: known, outcome: 'gone', shownFor: s.focusId };
          return;
        }
      } else if (isLive(s, id) && !opening) {
        // On screen or in the queue from another read; nothing is missing.
        return;
      }
      if (s.focusId === id && !isLive(s, id)) moveFocus(s, pickRefocus(s));
      if (opening) {
        opening.phase = msg === 'NOT_FOUND' ? 'gone' : 'failed';
      } else if (msg === 'NOT_FOUND') {
        s.error = 'That approval is no longer available.';
      } else if (!s.opening) {
        s.error = msg ?? "Couldn't load approval. Try again.";
      }
    });

    b.addCase(approve.pending, (s, a) => {
      s.decisionInFlight[approveArgId(a.meta.arg)] = 'approve';
    });
    b.addCase(approve.fulfilled, (s, a) => {
      delete s.decisionInFlight[approveArgId(a.meta.arg)];
      s.error = null;
      // An approve the server refused comes back `denied`.
      const approved = a.payload.status === 'approved';
      settleDecision(s, a.payload.id, approved ? 'confirmed' : 'refused');
      // Not over another request, which nobody has approved.
      if (approved && s.focusId === null) s.approvedCount += 1;
    });
    b.addCase(approve.rejected, (s, a) => {
      const id = approveArgId(a.meta.arg);
      delete s.decisionInFlight[id];
      if (TERMINAL_DECISION_ERRORS.has(a.error.message ?? '')) {
        settleTooLate(s, id, a.error.message);
        return;
      }
      holdOpened(s);
      s.error = a.error.message ?? 'Approve failed';
    });

    b.addCase(deny.pending, (s, a) => {
      s.decisionInFlight[a.meta.arg.id] = 'deny';
    });
    b.addCase(deny.fulfilled, (s, a) => {
      delete s.decisionInFlight[a.meta.arg.id];
      s.error = null;
      settleDecision(s, a.payload.id, 'declined');
    });
    b.addCase(deny.rejected, (s, a) => {
      delete s.decisionInFlight[a.meta.arg.id];
      if (TERMINAL_DECISION_ERRORS.has(a.error.message ?? '')) {
        settleTooLate(s, a.meta.arg.id, a.error.message);
        return;
      }
      holdOpened(s);
      s.error = a.error.message ?? 'Deny failed';
    });

    b.addCase(reportSuspicious.pending, (s, a) => {
      s.decisionInFlight[a.meta.arg] = 'deny';
    });
    b.addCase(reportSuspicious.fulfilled, (s, a) => {
      delete s.decisionInFlight[a.meta.arg];
      s.error = null;
      settleDecision(s, a.payload.id, 'flagged');
    });
    b.addCase(reportSuspicious.rejected, (s, a) => {
      delete s.decisionInFlight[a.meta.arg];
      holdOpened(s);
      s.error = a.error.message ?? 'Report failed';
    });
  },
});

export const {
  setFocus,
  openRequested,
  showWaiting,
  confirmStarted,
  confirmEnded,
  swapSettled,
  dismissOpening,
  dismissNotice,
  focusNext,
  focusPrev,
  deferFocused,
  pruneExpired,
  upsert,
  clearApprovalsError,
} = slice.actions;

/**
 * Open `id` from a push, or try again: read it, then show it. A push nobody
 * tapped (`tapped` false) is only offered while another request is on screen.
 * Never rejects.
 */
export function openApproval(id: string, tapped = true) {
  return (dispatch: ThunkDispatch<unknown, unknown, UnknownAction>) => {
    dispatch(openRequested({ id, tapped }));
    return dispatch(fetchOne(id));
  };
}

export default slice.reducer;
