import { create } from 'zustand';

import { helperRequest } from '../lib/helperFetch';
import { useChatStore } from '../stores/chatStore';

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
 * Privacy: no request text, subject, number or id goes to a log line or to
 * localStorage. Log lines carry an error kind and an HTTP status only.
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
  lastReplyBy: string | null;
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
  | 'failed';

export type RequestsView = { kind: 'list' } | { kind: 'form' } | { kind: 'thread'; id: string };

/** What `helper_fetch` answers for a personal route it sent nothing on (Rust `PRINCIPAL_UNAVAILABLE`). */
const PRINCIPAL_UNAVAILABLE = 'principal_unavailable';

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

type Outcome<T> = { ok: true; status: number; body: T } | { ok: false; error: RequestErrorKind; body: unknown };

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
  if (status === 401) return 'reconnecting';
  if (status === 403 && codeOf(body) === 'requests_unavailable') return 'unavailable';
  if (status === 409 && codeOf(body) === 'service_management_off') return 'service_off';
  return 'failed';
}

async function call<T>(path: string, method: 'GET' | 'POST', payload?: unknown): Promise<Outcome<T>> {
  const base = baseUrl();
  const config = useChatStore.getState().agentConfig;
  if (!base || !config) return { ok: false, error: 'reconnecting', body: null };
  try {
    const res = await helperRequest(config, `${base}${path}`, {
      method,
      headers: payload === undefined ? {} : { 'Content-Type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const body = parse(res.body);
    if (res.ok) return { ok: true, status: res.status, body: body as T };
    const error = errorFor(res.status, body);
    // The status and the kind only: never the URL (it carries the id) or the body.
    console.warn(`[assist] requests: ${method} refused (${res.status}, ${error})`);
    return { ok: false, error, body };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const error: RequestErrorKind = message === PRINCIPAL_UNAVAILABLE ? 'reconnecting' : 'network';
    console.warn(`[assist] requests: ${method} not sent (${error})`);
    return { ok: false, error, body: null };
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

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface RequestsState {
  requests: RequestSummary[] | null;
  listLoading: boolean;
  listError: RequestErrorKind | null;
  view: RequestsView;
  thread: RequestThreadView | null;
  threadLoading: boolean;
  threadError: RequestErrorKind | null;
  /** The thread view is mounted in a visible window (set by RequestThread). */
  threadOnScreen: boolean;
  draft: RequestDraft;
  sending: boolean;
  sendError: RequestErrorKind | null;
  replyDrafts: Record<string, ReplyDraft>;
  replying: boolean;
  replyError: RequestErrorKind | null;

  load: () => Promise<void>;
  open: (id: string) => Promise<void>;
  show: (view: RequestsView) => void;
  setDraft: (patch: Partial<Omit<RequestDraft, 'clientNonce'>>) => void;
  discardDraft: () => void;
  send: () => Promise<void>;
  setReplyDraft: (id: string, body: string) => void;
  reply: (id: string) => Promise<void>;
  markRead: (id: string, throughSeq: string) => Promise<void>;
  setThreadOnScreen: (onScreen: boolean) => void;
}

/** The highest sequence acknowledged (or being acknowledged) per request in this window. */
let acknowledged = new Map<string, bigint>();
let loading: Promise<void> | null = null;

function seq(value: string): bigint | null {
  return /^\d{1,19}$/.test(value) ? BigInt(value) : null;
}

export const useRequestsStore = create<RequestsState>((set, get) => {
  /** Put a summary at the top of the list, replacing any older copy. */
  const upsert = (request: RequestSummary) => {
    const rest = (get().requests ?? []).filter((r) => r.id !== request.id);
    set({ requests: [request, ...rest] });
  };

  const putReplyDrafts = (replyDrafts: Record<string, ReplyDraft>) => {
    set({ replyDrafts });
    writeJson(REPLY_DRAFTS_KEY, Object.keys(replyDrafts).length ? replyDrafts : null);
  };

  /** Fetch a thread and display it; the shown request is the head the server returned. */
  const fetchThread = async (id: string): Promise<RequestThreadView | null> => {
    set({ threadLoading: true, threadError: null });
    const res = await call<unknown>(`/${encodeURIComponent(id)}`, 'GET');
    if (!res.ok || !isThread(res.body)) {
      set({ threadLoading: false, threadError: res.ok ? 'failed' : res.error });
      return null;
    }
    const thread = res.body;
    set({ thread, threadLoading: false, view: { kind: 'thread', id: thread.request.id } });
    const { activitySeq: _seq, ...summary } = thread.request;
    // Keep the list's line for this request in step without reordering it.
    const list = get().requests;
    if (list?.some((r) => r.id === summary.id)) {
      set({ requests: list.map((r) => (r.id === summary.id ? summary : r)) });
    }
    return thread;
  };

  const acknowledge = async (id: string, throughSeq: string, redirected: boolean): Promise<void> => {
    const through = seq(throughSeq);
    if (through === null) return;
    const done = acknowledged.get(id);
    if (done !== undefined && done >= through) return;
    acknowledged.set(id, through);
    const res = await call<{ readSeq?: unknown }>(`/${encodeURIComponent(id)}/read`, 'POST', { throughSeq });
    if (res.ok) {
      set({
        requests: get().requests?.map((r) => (r.id === id ? { ...r, unread: false } : r)) ?? null,
        thread: get().thread?.request.id === id
          ? { ...get().thread!, request: { ...get().thread!.request, unread: false } }
          : get().thread,
      });
      return;
    }
    // Not acknowledged: a later display may try again.
    if (acknowledged.get(id) === through) acknowledged.delete(id);
    const head = movedTo(res.body);
    if (!head) return;
    if (redirected) {
      set({ threadError: 'moved' });
      return;
    }
    // Display the head first, then acknowledge what is shown there, and only
    // while a thread is actually on screen.
    if (!get().threadOnScreen) return;
    const shown = await fetchThread(head.id);
    if (!shown || !get().threadOnScreen || get().thread?.request.id !== shown.request.id) return;
    await acknowledge(shown.request.id, shown.request.activitySeq, true);
  };

  const postReply = async (id: string, draft: ReplyDraft) =>
    call<{ comment?: unknown; request?: unknown }>(`/${encodeURIComponent(id)}/replies`, 'POST', {
      body: draft.body,
      clientNonce: draft.clientNonce,
    });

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
    sending: false,
    sendError: null,
    replyDrafts: readReplyDrafts(),
    replying: false,
    replyError: null,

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
      set({ view: { kind: 'thread', id }, replyError: null });
      if (get().thread?.request.id !== id) set({ thread: null });
      await fetchThread(id);
    },

    show: (view) => {
      set({ view, sendError: null, replyError: null, threadError: null });
      if (view.kind === 'thread') void get().open(view.id);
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
      const { draft, sending } = get();
      if (sending || !canSend(draft)) return;
      set({ sending: true, sendError: null });
      const hint = draft.contactHint.trim();
      const res = await call<unknown>('', 'POST', {
        entryPoint: 'form',
        text: draft.text.trim(),
        blocking: draft.blocking === true,
        ...(hint ? { contactHint: hint } : {}),
        clientNonce: draft.clientNonce,
      });
      if (!res.ok || !isSummary(res.body)) {
        // The draft and its nonce stay: sending again cannot make a second request.
        set({ sending: false, sendError: res.ok ? 'failed' : res.error });
        return;
      }
      const request = res.body;
      writeJson(REQUEST_DRAFT_KEY, null);
      set({ sending: false, draft: emptyDraft() });
      upsert(request);
      await get().open(request.id);
    },

    setReplyDraft: (id, body) => {
      const current = get().replyDrafts[id];
      const next = { ...get().replyDrafts };
      if (!body && current) delete next[id];
      else next[id] = { body: body.slice(0, REQUEST_TEXT_MAX), clientNonce: current?.clientNonce ?? newNonce() };
      putReplyDrafts(next);
    },

    reply: async (id) => {
      const draft = get().replyDrafts[id];
      if (get().replying || !draft || !draft.body.trim()) return;
      set({ replying: true, replyError: null });
      let target = id;
      let res = await postReply(target, draft);
      const head = res.ok ? null : movedTo(res.body);
      if (head) {
        // Folded into another request: keep the draft (same body, same nonce)
        // on the head and send it there, once.
        const moved = { ...get().replyDrafts };
        delete moved[id];
        moved[head.id] = draft;
        putReplyDrafts(moved);
        target = head.id;
        res = await postReply(target, draft);
        if (!res.ok && movedTo(res.body)) {
          set({ replying: false, replyError: 'moved' });
          return;
        }
      }
      if (!res.ok) {
        if (codeOf(res.body) === 'nonce_conflict') {
          // That nonce belongs to something else: the next try needs its own.
          putReplyDrafts({ ...get().replyDrafts, [target]: { body: draft.body, clientNonce: newNonce() } });
        }
        set({ replying: false, replyError: res.error });
        if (head) await fetchThread(target);
        return;
      }
      const drafts = { ...get().replyDrafts };
      delete drafts[target];
      delete drafts[id];
      putReplyDrafts(drafts);
      set({ replying: false });
      // A reply on a closed request starts a linked one: show that thread.
      const continuation = (res.body as { request?: unknown } | null)?.request;
      if (isSummary(continuation)) upsert(continuation);
      await fetchThread(isSummary(continuation) ? continuation.id : target);
    },

    markRead: (id, throughSeq) => acknowledge(id, throughSeq, false),

    setThreadOnScreen: (threadOnScreen) => set({ threadOnScreen }),
  };
});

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
    sending: false,
    sendError: null,
    replyDrafts: readReplyDrafts(),
    replying: false,
    replyError: null,
  });
}
