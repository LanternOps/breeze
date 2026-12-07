import { create } from 'zustand';

import { getTauriInvoke, helperRequest } from '../lib/helperFetch';
import { useChatStore } from '../stores/chatStore';
import { windowFocused, windowShowing } from './windowShowing';

/*
 * Requests in Assist (#13240 W05, spec §3.3, §3.5, §5): the person's own
 * requests, one thread, the send form's draft and the reply drafts.
 *
 * Every call goes through `helperRequest`; Rust picks the per-person
 * credential from the path, so the webview never holds a token.
 *
 * The drafts live in sessionStorage until the server accepts them, each with
 * the client nonce that makes a retry safe: a send that failed, or that
 * reached the server while the connection dropped, is sent again with the
 * same nonce and the server returns the first result.
 *
 * Every action finishes into what the person is looking at now: only
 * opening a request (and following a move from the request on screen)
 * changes the view, an answer for a request no longer shown is not
 * displayed, and reply progress and errors belong to their own request.
 *
 * Privacy (this module and the Requests components): no request text,
 * subject, number or id is written to a console line or to localStorage.
 * Console lines carry the method, an HTTP status and an error kind only.
 * Transport logging in Rust (`helper_fetch`) is outside this module.
 */

/** Mirrors `AssistRequestSummary` in packages/shared/src/validators/assistRequests.ts. */
export interface RequestSummary {
  id: string;
  number: string;
  subject: string;
  state: 'open' | 'waiting' | 'done';
  createdAt: string;
  lastActivityAt: string;
  unread: boolean;
  /** The newest reply from the provider's side; may be absent from an older API. */
  lastReplyBy: string | null;
  /** When that reply was posted (ISO), when the API sends it. */
  lastReplyAt?: string | null;
}

/** Mirrors `AssistThreadMessage`. */
export interface RequestMessage {
  id: string;
  from: 'you' | 'staff';
  authorName: string | null;
  body: string;
  createdAt: string;
  attachments: Array<{ id: string; filename: string; contentType: string; byteSize: number }>;
}

/** Mirrors `AssistRequestThread`. */
export interface RequestThreadView {
  request: RequestSummary & { activitySeq: string };
  messages: RequestMessage[];
  truncated: boolean;
  live: { name: string } | null;
  cursor: string;
}

/** The send form (Task 26 `draft`). `blocking` is null until Yes or No is chosen. */
export interface RequestDraft {
  text: string;
  blocking: boolean | null;
  contactHint: string;
  clientNonce: string;
  /** The person asked for a person (a draft started from an assistant proposal). */
  wantsPerson?: boolean;
}

export interface ReplyDraft {
  body: string;
  clientNonce: string;
}

/** Limits from `assistRequestCreateSchema` / `assistReplySchema`. */
export const REQUEST_TEXT_MAX = 10_000;
export const CONTACT_HINT_MAX = 200;

export const REQUEST_DRAFT_KEY = 'breeze-assist-request-draft';
export const REPLY_DRAFTS_KEY = 'breeze-assist-reply-drafts';

/**
 * Why an action did not complete. Each has its own plain message
 * (`errorMessageKey` in RequestsTab); none clears a draft.
 */
export type RequestErrorKind =
  | 'rate_limited'
  | 'unavailable'
  | 'service_off'
  | 'reconnecting'
  | 'network'
  | 'moved'
  | 'maybe_sent'
  | 'gone'
  | 'failed';

/** How long a request may take before it counts as a network failure. */
export const REQUEST_TIMEOUT_MS = 30_000;

export type RequestsView = { kind: 'list' } | { kind: 'form' } | { kind: 'thread'; id: string };
/** `show`'s argument: a form opened from a button asks to take focus once (`focus`). */
export type ShowView = RequestsView | { kind: 'form'; focus: true };

/** A request the assistant proposed and the person sent from the chat (#13240 W07). */
export interface ChatRequestInput {
  subject: string;
  text: string;
  wantsPerson: boolean;
  /** The chat the request attaches; always the one that produced it. */
  sessionId: string;
  clientNonce: string;
}

export type CreateOutcome = { ok: true; request: RequestSummary } | { ok: false; error: RequestErrorKind };

/**
 * One poll of the thread on screen (#13240 W08, `threadPoll.ts`): `ok` also
 * covers an answer no longer wanted; `stop` means the request is gone or
 * requests are off (handled as `open` handles them).
 */
export type PollOutcome =
  | { kind: 'ok' }
  | { kind: 'rate_limited'; retryAfterMs: number | null }
  | { kind: 'failed' }
  | { kind: 'stop' };

/** What `helper_fetch` answers for a personal route it sent nothing on (Rust `PRINCIPAL_UNAVAILABLE`). */
const PRINCIPAL_UNAVAILABLE = 'principal_unavailable';

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

type Outcome<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; error: RequestErrorKind; body: unknown; headers?: Record<string, string> };

function baseUrl(): string | null {
  const config = useChatStore.getState().agentConfig;
  return config ? `${config.api_url.replace(/\/$/, '')}/api/v1/helper/requests` : null;
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function codeOf(body: unknown): unknown {
  return body && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
}

/** The error kind for a refused answer (the body is only inspected for its code). */
function errorFor(status: number, body: unknown): RequestErrorKind {
  if (status === 429) return 'rate_limited';
  if (status === 404) return 'gone';
  if (status === 401) return 'reconnecting';
  if (status === 403 && codeOf(body) === 'requests_unavailable') return 'unavailable';
  if (status === 409 && codeOf(body) === 'service_management_off') return 'service_off';
  return 'failed';
}

async function call<T>(path: string, method: 'GET' | 'POST', payload?: unknown): Promise<Outcome<T>> {
  const base = baseUrl();
  const config = useChatStore.getState().agentConfig;
  if (!base || !config) return { ok: false, error: 'reconnecting', body: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A stalled connection must not leave Send disabled for good. The answer
    // that arrives after the timeout is ignored; the nonce makes a retry safe.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), REQUEST_TIMEOUT_MS);
    });
    const res = await Promise.race([
      helperRequest(config, `${base}${path}`, {
        method,
        headers: payload === undefined ? {} : { 'Content-Type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
      timeout,
    ]);
    const body = parse(res.body);
    if (res.ok) return { ok: true, status: res.status, body: body as T };
    const error = errorFor(res.status, body);
    // The status and the kind only: never the URL (it carries the id) or the body.
    console.warn(`[assist] requests: ${method} refused (${res.status}, ${error})`);
    return { ok: false, error, body, headers: res.headers };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const error: RequestErrorKind = message === PRINCIPAL_UNAVAILABLE ? 'reconnecting' : 'network';
    console.warn(`[assist] requests: ${method} not sent (${error})`);
    return { ok: false, error, body: null };
  } finally {
    clearTimeout(timer);
  }
}

function movedTo(body: unknown): RequestSummary | null {
  if (codeOf(body) !== 'request_moved') return null;
  const request = (body as { request?: unknown }).request;
  return isSummary(request) ? request : null;
}

function isSummary(v: unknown): v is RequestSummary {
  const r = v as RequestSummary | null;
  return !!r && typeof r === 'object' && typeof r.id === 'string' && typeof r.subject === 'string';
}

function isThread(v: unknown): v is RequestThreadView {
  const t = v as RequestThreadView | null;
  return !!t && typeof t === 'object' && isSummary(t.request) && Array.isArray(t.messages);
}

// ---------------------------------------------------------------------------
// Drafts in sessionStorage
// ---------------------------------------------------------------------------

function newNonce(): string {
  return crypto.randomUUID();
}

function emptyDraft(): RequestDraft {
  return { text: '', blocking: null, contactHint: '', clientNonce: newNonce() };
}

function readJson(key: string): unknown {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    console.warn('[assist] requests: the draft could not be kept for this window');
  }
}

const NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readDraft(): RequestDraft {
  const raw = readJson(REQUEST_DRAFT_KEY) as Partial<RequestDraft> | null;
  if (!raw || typeof raw !== 'object' || typeof raw.clientNonce !== 'string' || !NONCE.test(raw.clientNonce)) {
    return emptyDraft();
  }
  return {
    text: typeof raw.text === 'string' ? raw.text.slice(0, REQUEST_TEXT_MAX) : '',
    blocking: typeof raw.blocking === 'boolean' ? raw.blocking : null,
    contactHint: typeof raw.contactHint === 'string' ? raw.contactHint.slice(0, CONTACT_HINT_MAX) : '',
    clientNonce: raw.clientNonce,
    ...(raw.wantsPerson === true ? { wantsPerson: true } : {}),
  };
}

function readReplyDrafts(): Record<string, ReplyDraft> {
  const raw = readJson(REPLY_DRAFTS_KEY);
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, ReplyDraft> = {};
  for (const [id, d] of Object.entries(raw as Record<string, Partial<ReplyDraft>>)) {
    if (d && typeof d.body === 'string' && typeof d.clientNonce === 'string' && NONCE.test(d.clientNonce)) {
      out[id] = { body: d.body.slice(0, REQUEST_TEXT_MAX), clientNonce: d.clientNonce };
    }
  }
  return out;
}

/** Text and a Yes or No: what the form needs before Send is enabled. */
export function canSend(draft: RequestDraft): boolean {
  return draft.text.trim().length > 0 && draft.blocking !== null;
}


function sameDraft(a: RequestDraft, b: RequestDraft): boolean {
  return (
    a.text === b.text &&
    a.blocking === b.blocking &&
    a.contactHint === b.contactHint &&
    a.clientNonce === b.clientNonce &&
    !!a.wantsPerson === !!b.wantsPerson
  );
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** A reply's progress and last error, per request. */
export interface ReplyState {
  replying: boolean;
  error: RequestErrorKind | null;
}

export interface RequestsState {
  requests: RequestSummary[] | null;
  listLoading: boolean;
  listError: RequestErrorKind | null;
  view: RequestsView;
  thread: RequestThreadView | null;
  threadLoading: boolean;
  threadError: RequestErrorKind | null;
  /** The thread view is mounted and the page is visible (set by RequestThread). */
  threadOnScreen: boolean;
  draft: RequestDraft;
  /** A button opened the form and asked for focus; the Requests tab uses it once. */
  formFocus: boolean;
  sending: boolean;
  sendError: RequestErrorKind | null;
  replyDrafts: Record<string, ReplyDraft>;
  replyState: Record<string, ReplyState>;

  load: () => Promise<void>;
  open: (id: string) => Promise<void>;
  show: (view: ShowView) => void;
  /** The Requests tab took the form focus request. */
  formFocused: () => void;
  setDraft: (patch: Partial<Omit<RequestDraft, 'clientNonce'>>) => void;
  discardDraft: () => void;
  send: () => Promise<void>;
  /**
   * Create a request from the chat with the caller's nonce. Same transport,
   * timeout and error rules as the form's Send; the caller keeps the text
   * and nonce on failure and decides what to show.
   */
  sendFromChat: (input: ChatRequestInput) => Promise<CreateOutcome>;
  setReplyDraft: (id: string, body: string) => void;
  reply: (id: string) => Promise<void>;
  markRead: (id: string, throughSeq: string) => Promise<void>;
  setThreadOnScreen: (onScreen: boolean) => void;
  /**
   * After Rust reports a new unread count (W08): reload the list and, when a
   * thread is on screen, show its newest state and acknowledge it once.
   */
  syncFromUnread: () => Promise<void>;
  /**
   * Fetch what changed in the thread on screen since its cursor and show it,
   * without touching the loading or error state unless the request is gone
   * or requests are off (#13240 W08, `threadPoll.ts`).
   */
  pollThread: (id: string) => Promise<PollOutcome>;
}

/** The highest sequence acknowledged (or being acknowledged) per request in this window. */
let acknowledged = new Map<string, bigint>();
let loading: Promise<void> | null = null;
/** Bumped by every navigation; a thread answer for an older one is not shown. */
let viewToken = 0;
/** The thread a running poll keeps fresh (`threadPoll.ts`), or null. */
let polledId: string | null = null;
/** While a live poll owns the thread, unread updates reload the list at most this often. */
export const LIVE_LIST_RELOAD_MS = 5_000;
let lastLiveListLoad = Number.NEGATIVE_INFINITY;
let trailingListLoad: ReturnType<typeof setTimeout> | null = null;

/** Called by the thread poll: it is (or no longer is) keeping `id` fresh. */
export function setPolledThread(id: string, active: boolean): void {
  if (active) polledId = id;
  else if (polledId === id) polledId = null;
}

/** Stop the pending trailing list reload (the poll stopped or the view went away). */
export function cancelLiveListReload(): void {
  if (trailingListLoad) clearTimeout(trailingListLoad);
  trailingListLoad = null;
}

/**
 * The one rule for "a technician is here": `live` is not null. The name may
 * be empty (a technician with no name to show). Used by the poll's cadence,
 * the poll owning the thread and the list throttle.
 */
export function isLive(live: { name: string } | null | undefined): boolean {
  return live !== null && live !== undefined && typeof live === 'object';
}

/** The technician's name for the wording: trimmed, or null when there is none to show. */
export function liveName(live: { name: string } | null | undefined): string | null {
  const name = typeof live?.name === 'string' ? live.name.trim() : '';
  return name || null;
}

function sameFields(a: object, b: object): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
}

/** A poll answer that adds no message and changes nothing shown. */
function unchanged(shown: RequestThreadView, next: RequestThreadView): boolean {
  return (
    next.messages.length === 0 &&
    next.cursor === shown.cursor &&
    next.truncated === shown.truncated &&
    isLive(next.live) === isLive(shown.live) &&
    liveName(next.live) === liveName(shown.live) &&
    sameFields(next.request, shown.request)
  );
}

/** Seconds or an HTTP date in `Retry-After`, as milliseconds; null when absent or unreadable. */
export function retryAfterMs(headers: Record<string, string> | undefined, now = Date.now()): number | null {
  const raw = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1]?.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * A poll answer onto the thread shown. A matching cursor returns only the
 * messages after it; anything else returns the whole window. The two are told
 * apart by identity: a whole window repeats messages already shown, a delta
 * never does.
 */
export function mergeThread(shown: RequestThreadView | null, next: RequestThreadView): RequestThreadView {
  if (!shown || shown.request.id !== next.request.id) return next;
  const known = new Set(shown.messages.map((m) => m.id));
  if (next.messages.some((m) => known.has(m.id))) return next;
  return { ...next, messages: next.messages.length ? [...shown.messages, ...next.messages] : shown.messages };
}

function seq(value: string): bigint | null {
  return /^\d{1,19}$/.test(value) ? BigInt(value) : null;
}

const IDLE: ReplyState = { replying: false, error: null };

export const useRequestsStore = create<RequestsState>((set, get) => {
  const viewingId = () => {
    const view = get().view;
    return view.kind === 'thread' ? view.id : null;
  };

  /** Put a summary at the top of the list, replacing any older copy. */
  const upsert = (request: RequestSummary) => {
    const rest = (get().requests ?? []).filter((r) => r.id !== request.id);
    set({ requests: [request, ...rest] });
  };

  const putReplyDrafts = (replyDrafts: Record<string, ReplyDraft>) => {
    set({ replyDrafts });
    writeJson(REPLY_DRAFTS_KEY, Object.keys(replyDrafts).length ? replyDrafts : null);
  };

  /**
   * The one create path (form and chat): POST, then put the new request at
   * the top of the list. A nonce the server has seen with other content
   * answers `nonce_conflict`: the request may already exist.
   */
  const create = async (payload: Record<string, unknown>): Promise<CreateOutcome> => {
    const res = await call<unknown>('', 'POST', payload);
    if (!res.ok) return { ok: false, error: codeOf(res.body) === 'nonce_conflict' ? 'maybe_sent' : res.error };
    if (!isSummary(res.body)) return { ok: false, error: 'failed' };
    upsert(res.body);
    return { ok: true, request: res.body };
  };

  const setReplyState = (id: string, state: ReplyState) =>
    set({ replyState: { ...get().replyState, [id]: state } });

  /**
   * Fetch a thread and, if `wanted()` still holds when it arrives, display
   * it. The view follows the request the server returned (the head of a
   * moved request).
   */
  const fetchThread = async (id: string, wanted: () => boolean): Promise<RequestThreadView | null> => {
    set({ threadLoading: true, threadError: null });
    const res = await call<unknown>(`/${encodeURIComponent(id)}`, 'GET');
    if (!wanted()) return null;
    if (!res.ok || !isThread(res.body)) {
      set({ threadLoading: false, threadError: res.ok ? 'failed' : res.error });
      return null;
    }
    const thread = res.body;
    set({ thread, threadLoading: false, view: { kind: 'thread', id: thread.request.id } });
    syncListLine(thread);
    return thread;
  };

  /** Keep the list's line for this request in step without reordering it. */
  const syncListLine = (thread: RequestThreadView) => {
    const { activitySeq: _seq, ...summary } = thread.request;
    const list = get().requests;
    const line = list?.find((r) => r.id === summary.id);
    if (list && line && !sameFields(line, summary)) {
      set({ requests: list.map((r) => (r.id === summary.id ? summary : r)) });
    }
  };

  /** The list reload for unread updates while a live poll owns the thread: at most once per window, the last one trailing. */
  const loadThrottled = async () => {
    const wait = lastLiveListLoad + LIVE_LIST_RELOAD_MS - Date.now();
    if (wait <= 0) {
      lastLiveListLoad = Date.now();
      await get().load();
      return;
    }
    trailingListLoad ??= setTimeout(() => {
      trailingListLoad = null;
      lastLiveListLoad = Date.now();
      void get().load();
    }, wait);
  };

  /**
   * Refresh what is on screen after an action on `shownId`: show `fetchId`
   * (the same request, its head or its continuation) only while the person
   * is still on `shownId`.
   */
  const refreshShown = (shownId: string, fetchId: string) => {
    if (viewingId() !== shownId) return Promise.resolve(null);
    const token = ++viewToken;
    return fetchThread(fetchId, () => token === viewToken && viewingId() === shownId);
  };

  /** Is the thread actually in front of the person: mounted, page visible, window showing. */
  const onScreenNow = async () => get().threadOnScreen && (await windowShowing()) && get().threadOnScreen;

  const acknowledge = async (id: string, throughSeq: string, redirected: boolean): Promise<void> => {
    const through = seq(throughSeq);
    if (through === null) return;
    const done = acknowledged.get(id);
    if (done !== undefined && done >= through) return;
    acknowledged.set(id, through);
    const release = () => {
      if (acknowledged.get(id) === through) acknowledged.delete(id);
    };
    if (!(await onScreenNow())) {
      release();
      return;
    }
    const res = await call<{ readSeq?: unknown }>(`/${encodeURIComponent(id)}/read`, 'POST', { throughSeq });
    if (res.ok) {
      // The badge and tray count are Rust's (W08): ask it to fetch them again.
      void refreshUnreadCount();
      const thread = get().thread;
      set({
        requests: get().requests?.map((r) => (r.id === id ? { ...r, unread: false } : r)) ?? null,
        thread: thread?.request.id === id ? { ...thread, request: { ...thread.request, unread: false } } : thread,
      });
      return;
    }
    // Not acknowledged: a later display may try again.
    release();
    const head = movedTo(res.body);
    if (!head) return;
    if (redirected) {
      set({ threadError: 'moved' });
      return;
    }
    // Display the head first, then acknowledge what is shown there, and only
    // while the moved request is the one on screen.
    if (!get().threadOnScreen || viewingId() !== id) return;
    const shown = await refreshShown(id, head.id);
    if (!shown || viewingId() !== shown.request.id) return;
    await acknowledge(shown.request.id, shown.request.activitySeq, true);
  };

  const postReply = async (id: string, draft: ReplyDraft) =>
    call<{ comment?: unknown; request?: unknown }>(`/${encodeURIComponent(id)}/replies`, 'POST', {
      body: draft.body,
      clientNonce: draft.clientNonce,
    });

  /**
   * After a reply of `sent` from `sourceId`, settle the drafts. Delivered:
   * the sent text is done; anything typed meanwhile stays, with a new nonce.
   * Not delivered: the text stays (its nonce too, unless it was edited).
   * When the reply moved to `destId`, what stays is added below the head's
   * own draft, so neither is lost.
   */
  const settleReplyDraft = (sourceId: string, sent: ReplyDraft, destId: string, delivered: boolean) => {
    const drafts = { ...get().replyDrafts };
    const current = drafts[sourceId];
    let left: ReplyDraft | null;
    if (delivered) {
      left = current && current.body !== sent.body && current.body.trim() ? { body: current.body, clientNonce: newNonce() } : null;
    } else {
      const now = current ?? sent;
      left = now.body === sent.body ? { body: now.body, clientNonce: sent.clientNonce } : { body: now.body, clientNonce: newNonce() };
    }
    if (sourceId === destId) {
      if (left) drafts[sourceId] = left;
      else delete drafts[sourceId];
    } else {
      delete drafts[sourceId];
      const own = drafts[destId];
      if (left) {
        drafts[destId] = own?.body.trim()
          ? { body: `${own.body}\n\n${left.body}`.slice(0, REQUEST_TEXT_MAX), clientNonce: own.clientNonce }
          : left;
      }
    }
    putReplyDrafts(drafts);
  };

  return {
    requests: null,
    listLoading: false,
    listError: null,
    view: { kind: 'list' },
    thread: null,
    threadLoading: false,
    threadError: null,
    threadOnScreen: false,
    draft: readDraft(),
    formFocus: false,
    sending: false,
    sendError: null,
    replyDrafts: readReplyDrafts(),
    replyState: {},

    load: () => {
      if (loading) return loading;
      loading = (async () => {
        set({ listLoading: true });
        const res = await call<{ requests?: unknown }>('', 'GET');
        if (res.ok && Array.isArray(res.body?.requests)) {
          set({ requests: res.body.requests.filter(isSummary), listLoading: false, listError: null });
        } else {
          // Keep the last list: a dropped connection must not empty it.
          set({ listLoading: false, listError: res.ok ? 'failed' : res.error });
        }
      })().finally(() => {
        loading = null;
      });
      return loading;
    },

    open: async (id) => {
      const token = ++viewToken;
      set({ view: { kind: 'thread', id } });
      if (get().thread?.request.id !== id) set({ thread: null });
      await fetchThread(id, () => token === viewToken && viewingId() === id);
    },

    show: (shown) => {
      viewToken++;
      const view: RequestsView = shown.kind === 'form' ? { kind: 'form' } : shown;
      const formFocus = shown.kind === 'form' && 'focus' in shown && shown.focus === true;
      set({ view, formFocus, sendError: null, threadError: null });
      if (view.kind === 'thread') void get().open(view.id);
    },

    formFocused: () => {
      if (get().formFocus) set({ formFocus: false });
    },

    setDraft: (patch) => {
      const draft = { ...get().draft, ...patch };
      draft.text = draft.text.slice(0, REQUEST_TEXT_MAX);
      draft.contactHint = draft.contactHint.slice(0, CONTACT_HINT_MAX);
      set({ draft });
      writeJson(REQUEST_DRAFT_KEY, draft);
    },

    discardDraft: () => {
      writeJson(REQUEST_DRAFT_KEY, null);
      set({ draft: emptyDraft(), sendError: null });
    },

    send: async () => {
      const { draft: sent, sending } = get();
      if (sending || !canSend(sent)) return;
      set({ sending: true, sendError: null });
      const hint = sent.contactHint.trim();
      const res = await create({
        entryPoint: 'form',
        text: sent.text.trim(),
        blocking: sent.blocking === true,
        ...(hint ? { contactHint: hint } : {}),
        ...(sent.wantsPerson ? { wantsPerson: true } : {}),
        clientNonce: sent.clientNonce,
      });
      const current = get().draft;
      const edited = !sameDraft(current, sent);
      if (!res.ok) {
        // The draft and its nonce stay, so sending again cannot make a second
        // request. Text changed meanwhile is new text and gets its own nonce.
        if (edited) {
          const kept = { ...current, clientNonce: newNonce() };
          set({ draft: kept });
          writeJson(REQUEST_DRAFT_KEY, kept);
        }
        set({ sending: false, sendError: res.error });
        return;
      }
      const request = res.request;
      if (edited) {
        // What was sent is done; what the person added meanwhile stays.
        const kept = { ...current, clientNonce: newNonce() };
        set({ draft: kept });
        writeJson(REQUEST_DRAFT_KEY, kept);
      } else {
        writeJson(REQUEST_DRAFT_KEY, null);
        set({ draft: emptyDraft() });
      }
      set({ sending: false });
      // Land in the new thread when the person is still on the form.
      if (get().view.kind === 'form') await get().open(request.id);
    },

    sendFromChat: (input) =>
      create({
        entryPoint: 'chat',
        subject: input.subject.trim(),
        text: input.text.trim(),
        wantsPerson: input.wantsPerson,
        sessionId: input.sessionId,
        clientNonce: input.clientNonce,
      }),

    setReplyDraft: (id, body) => {
      const current = get().replyDrafts[id];
      const next = { ...get().replyDrafts };
      if (!body && current) delete next[id];
      else next[id] = { body: body.slice(0, REQUEST_TEXT_MAX), clientNonce: current?.clientNonce ?? newNonce() };
      putReplyDrafts(next);
    },

    reply: async (id) => {
      const sent = get().replyDrafts[id];
      if (get().replyState[id]?.replying || !sent || !sent.body.trim()) return;
      setReplyState(id, { replying: true, error: null });
      let res = await postReply(id, sent);
      const head = res.ok ? null : movedTo(res.body);
      let target = id;
      if (head) {
        // Folded into another request: send the same body and nonce to the
        // head, once.
        target = head.id;
        setReplyState(id, IDLE);
        setReplyState(target, { replying: true, error: null });
        res = await postReply(target, sent);
      }
      const continuation = res.ok ? (res.body as { request?: unknown } | null)?.request : undefined;
      if (!res.ok) {
        const conflict = codeOf(res.body) === 'nonce_conflict';
        const error: RequestErrorKind = head && movedTo(res.body) ? 'moved' : conflict ? 'maybe_sent' : res.error;
        settleReplyDraft(id, sent, target, false);
        setReplyState(target, { replying: false, error });
        // Show the conversation the kept draft now belongs to, or the one
        // that may already hold this reply.
        if (head || conflict) await refreshShown(id, target);
        return;
      }
      settleReplyDraft(id, sent, target, true);
      setReplyState(target, IDLE);
      // A reply on a closed request starts a linked one: show that thread.
      if (isSummary(continuation)) upsert(continuation);
      await refreshShown(id, isSummary(continuation) ? continuation.id : target);
    },

    markRead: (id, throughSeq) => acknowledge(id, throughSeq, false),

    setThreadOnScreen: (threadOnScreen) => set({ threadOnScreen }),

    syncFromUnread: async () => {
      // A live poll already fetches the thread on screen every few seconds and
      // the thread view marks what it shows read; only the list is reloaded.
      const shownId = viewingId();
      const shownThread = get().thread;
      if (shownId && polledId === shownId && shownThread?.request.id === shownId && isLive(shownThread.live)) {
        await loadThrottled();
        return;
      }
      await get().load();
      const id = viewingId();
      if (!id || !get().threadOnScreen) return;
      const shown = await refreshShown(id, id);
      // Marked read only while the window is in front; otherwise the thread
      // view marks it read when the person brings the window forward.
      // `acknowledge` sends each sequence once, so a repeated update sends nothing.
      if (shown?.request.unread && (await windowFocused()))
        await acknowledge(shown.request.id, shown.request.activitySeq, false);
    },

    pollThread: async (id) => {
      if (viewingId() !== id || get().threadLoading) return { kind: 'ok' };
      const shown = get().thread?.request.id === id ? get().thread : null;
      const token = viewToken;
      const since = shown ? `?since=${encodeURIComponent(shown.cursor)}` : '';
      const res = await call<unknown>(`/${encodeURIComponent(id)}${since}`, 'GET');
      // The budget is shared, so a 429 holds every poll even when this answer
      // is no longer shown.
      if (!res.ok && res.error === 'rate_limited') return { kind: 'rate_limited', retryAfterMs: retryAfterMs(res.headers) };
      // Not shown when the person moved on, or when any other fetch started
      // after this one (`viewToken`: a whole-window refresh can come back with
      // the same cursor but newer live, state or unread), or when the thread
      // shown is no longer the one this answer's cursor follows.
      const now = get().thread;
      const stillShown = now?.request.id === shown?.request.id && now?.cursor === shown?.cursor;
      if (token !== viewToken || viewingId() !== id || !stillShown || get().threadLoading) return { kind: 'ok' };
      if (!res.ok) {
        if (res.error === 'gone' || res.error === 'unavailable') {
          set({ threadError: res.error });
          return { kind: 'stop' };
        }
        return { kind: 'failed' };
      }
      if (!isThread(res.body)) return { kind: 'failed' };
      // Another request answered (this one continues as a new request): its
      // messages follow another cursor, so show its whole window instead.
      if (res.body.request.id !== id) {
        await refreshShown(id, res.body.request.id);
        return { kind: 'ok' };
      }
      if (now && unchanged(now, res.body)) return { kind: 'ok' };
      const thread = mergeThread(now, res.body);
      set({ thread, ...(now ? {} : { threadError: null }) });
      syncListLine(thread);
      return { kind: 'ok' };
    },
  };
});

// ---------------------------------------------------------------------------
// The unread count kept by Rust (#13240 W08)
// ---------------------------------------------------------------------------

/** Rust's event after each change of the unread count (`requests_unread.rs`). */
export const UNREAD_UPDATED_EVENT = 'requests-unread-updated';

/** The list (and an open thread) follow the count, but only while the window is showing. */
async function reloadIfShowing(): Promise<void> {
  if (await windowShowing()) await useRequestsStore.getState().syncFromUnread();
}

/**
 * Reload the list when Rust reports a new unread count. Returns the stop
 * function. Outside Tauri there is no such event.
 */
export function listenForUnreadUpdates(): () => void {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return () => {};
  let live = true;
  let stop: (() => void) | null = null;
  void (async () => {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      const unlisten = await listen(UNREAD_UPDATED_EVENT, () => void reloadIfShowing());
      if (live) stop = unlisten;
      else unlisten();
    } catch {
      console.warn('[assist] requests: unread updates are unavailable');
    }
  })();
  return () => {
    live = false;
    stop?.();
  };
}

/** Ask Rust to fetch the unread count again (after a thread was read). */
async function refreshUnreadCount(): Promise<void> {
  const invoke = await getTauriInvoke();
  if (!invoke) return;
  try {
    await invoke('requests_unread_refresh');
  } catch {
    console.warn('[assist] requests: the unread count could not be refreshed');
  }
}

/** Requests with a reply the person has not seen: the Requests tab badge. */
export function unreadCount(requests: RequestSummary[] | null): number {
  return requests?.filter((r) => r.unread).length ?? 0;
}

/** Test seam: forget everything (and the stored drafts, unless `keepStorage`). */
export function resetRequestsForTests({ keepStorage = false }: { keepStorage?: boolean } = {}): void {
  if (!keepStorage) {
    try {
      sessionStorage.removeItem(REQUEST_DRAFT_KEY);
      sessionStorage.removeItem(REPLY_DRAFTS_KEY);
    } catch {
      /* storage unavailable */
    }
  }
  acknowledged = new Map();
  loading = null;
  viewToken = 0;
  polledId = null;
  lastLiveListLoad = Number.NEGATIVE_INFINITY;
  cancelLiveListReload();
  useRequestsStore.setState({
    requests: null,
    listLoading: false,
    listError: null,
    view: { kind: 'list' },
    thread: null,
    threadLoading: false,
    threadError: null,
    threadOnScreen: false,
    draft: readDraft(),
    formFocus: false,
    sending: false,
    sendError: null,
    replyDrafts: readReplyDrafts(),
    replyState: {},
  });
}
