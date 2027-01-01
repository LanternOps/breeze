import { create } from 'zustand';

import { translate } from '../i18n';
import { getUiContext } from '../i18n/uiContext';
import { getTauriInvoke, helperRequest } from '../lib/helperFetch';
import { useChatStore } from '../stores/chatStore';
import { forgetFailedThumbnails, uploadScreenshot, type ShotErrorKind } from './attachments';
import type { PreparedImage } from './imagePrep';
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
  request: RequestSummary & { activitySeq: string; startedBy?: { name: string } | null };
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
  /**
   * What already went out under this nonce and may have been accepted: no
   * answer came, or an unclear one. The server files the first it accepts, so
   * an edit made since then may not be in the request (#13460).
   */
  attempts?: SentVersion[];
}

type SentVersion = Pick<RequestDraft, 'text' | 'blocking' | 'contactHint'>;

export interface ReplyDraft {
  body: string;
  clientNonce: string;
  /**
   * The attachment IDs this nonce was last sent with; absent until it is
   * sent. A reply whose attachments differ is a new reply with a new nonce
   * (a replayed nonce returns the accepted reply with its own attachments).
   */
  sentWith?: string[];
  /** The edited text of a request whose earlier version was filed; the reply box says so. */
  earlierSent?: true;
}

/**
 * A screenshot approved for a request (#13240 W06), kept in memory for the
 * session. Nothing is uploaded until Send or Try again.
 *
 * - `followUp`: attached on the send form; it goes as its own message
 *   after the request is created, and the thread offers Try again.
 * - otherwise: attached in the reply box; it goes with the next reply.
 *
 * Once an upload succeeds, `attachmentId` is kept, so a retry sends only
 * the reply. A follow-up's reply nonce is kept with it.
 */
export interface Shot {
  image: PreparedImage;
  attachmentId: string | null;
  followUp: boolean;
  nonce: string | null;
  busy: boolean;
  error: ShotErrorKind | null;
  /** Epoch ms before which Try again stays off (`Retry-After`). */
  retryAt: number | null;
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

/** `replayed`: the server had already accepted this nonce and returned that request. */
export type CreateOutcome = { ok: true; request: RequestSummary; replayed: boolean } | { ok: false; error: RequestErrorKind };

/**
 * One poll of the thread on screen (#13240 W08, `threadPoll.ts`): `ok` also
 * covers an answer no longer wanted; `stop` means the request is gone or
 * requests are off (handled as `open` handles them).
 */
export type PollOutcome =
  | { kind: 'ok' }
  /** `retryAfter`: the raw `Retry-After` value, read by `parseRetryAfter` (attachments.ts). */
  | { kind: 'rate_limited'; retryAfter: string | undefined }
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
    ...(Array.isArray(raw.attempts) && raw.attempts.length && raw.attempts.every(isSentVersion) ? { attempts: raw.attempts } : {}),
  };
}

function isSentVersion(v: unknown): v is SentVersion {
  const s = v as SentVersion | null;
  return !!s && typeof s === 'object' && typeof s.text === 'string' && typeof s.blocking === 'boolean' && typeof s.contactHint === 'string';
}

function readReplyDrafts(): Record<string, ReplyDraft> {
  const raw = readJson(REPLY_DRAFTS_KEY);
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, ReplyDraft> = {};
  for (const [id, d] of Object.entries(raw as Record<string, Partial<ReplyDraft>>)) {
    if (d && typeof d.body === 'string' && typeof d.clientNonce === 'string' && NONCE.test(d.clientNonce)) {
      out[id] = { body: d.body.slice(0, REQUEST_TEXT_MAX), clientNonce: d.clientNonce };
      if (Array.isArray(d.sentWith) && d.sentWith.every((v) => typeof v === 'string' && NONCE.test(v))) {
        out[id]!.sentWith = d.sentWith;
      }
      if (d.earlierSent === true) out[id]!.earlierSent = true;
    }
  }
  return out;
}

/** Text and a Yes or No: what the form needs before Send is enabled. */
export function canSend(draft: RequestDraft): boolean {
  return draft.text.trim().length > 0 && draft.blocking !== null;
}


/** The person put something in the form: what Delete draft deletes and the list marks as a draft. */
export function hasDraft(draft: RequestDraft, image: PreparedImage | null): boolean {
  return !!draft.text || draft.blocking !== null || !!draft.contactHint || !!image;
}

/** Errors that mean the server refused the request, or that it was never sent. */
const NOT_FILED = new Set<RequestErrorKind>(['rate_limited', 'unavailable', 'service_off', 'reconnecting', 'gone']);

/**
 * What the person changed since one of the versions sent before, as the text
 * of a reply: the edited text, then a line for a changed answer or contact.
 * Empty when nothing changed.
 */
function changesSince(attempts: SentVersion[], now: SentVersion, withText: boolean): string {
  const changed = (key: keyof SentVersion) => attempts.some((a) => a[key] !== now[key]);
  const { locale } = getUiContext();
  return [
    withText && changed('text') ? now.text : '',
    changed('blocking') ? translate(now.blocking ? 'requests.form.nowBlocking' : 'requests.form.nowNotBlocking', locale) : '',
    changed('contactHint') && now.contactHint ? translate('requests.form.nowContact', locale, { contact: now.contactHint }) : '',
  ]
    .filter(Boolean)
    .join('\n\n');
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
  /** The last refresh of the thread shown did not succeed: what is shown, `live` included, may be out of date. */
  threadStale: boolean;
  /** The thread view is mounted and the page is visible (set by RequestThread). */
  threadOnScreen: boolean;
  draft: RequestDraft;
  /** A button opened the form and asked for focus; the Requests tab uses it once. */
  formFocus: boolean;
  sending: boolean;
  sendError: RequestErrorKind | null;
  replyDrafts: Record<string, ReplyDraft>;
  replyState: Record<string, ReplyState>;
  /**
   * Requests with an accepted reply that no refresh has shown yet: `checking`
   * while the refresh after it runs, `unseen` once that did not bring it.
   */
  repliesUnseen: Record<string, 'checking' | 'unseen'>;
  /** The screenshot attached on the send form, not yet sent (memory only). */
  draftImage: PreparedImage | null;
  /** Screenshots per request: approved in a reply box, or waiting to be sent after the form. */
  shots: Record<string, Shot>;
  /** Heads that a moving screenshot could not join because they hold one already. */
  shotsNotMoved: Record<string, true>;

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
  setDraftImage: (image: PreparedImage | null) => void;
  /** Attach (or with null, remove) the reply box's screenshot for a request. */
  setShot: (id: string, image: PreparedImage | null) => void;
  /** Send a follow-up screenshot again: the upload when there is no ID yet, then the reply. */
  retryShot: (id: string) => Promise<void>;
  /** Close the "one screenshot was not moved" line on a request. */
  dismissShotNotMoved: (id: string) => void;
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
/** Where the view went when the server answered for another request, while a reply to the first was on its way. */
const followed = new Map<string, string>();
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

/** The request on screen is gone, or requests are turned off: nothing more arrives and nothing can be sent. */
export function threadEnded(error: RequestErrorKind | null): error is 'gone' | 'unavailable' {
  return error === 'gone' || error === 'unavailable';
}

/** A list error that the connection or the server coming back can end, so trying again by itself makes sense. */
export function worthRetrying(error: RequestErrorKind | null): boolean {
  return error === 'network' || error === 'failed';
}

function sameFields(a: object, b: object): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
}

/** A poll answer that adds no message and changes nothing shown. */
function unchanged(shown: RequestThreadView, next: RequestThreadView): boolean {
  const { startedBy: shownStarter, ...shownRequest } = shown.request;
  const { startedBy: nextStarter, ...nextRequest } = next.request;
  return (
    next.messages.length === 0 &&
    next.cursor === shown.cursor &&
    next.truncated === shown.truncated &&
    isLive(next.live) === isLive(shown.live) &&
    liveName(next.live) === liveName(shown.live) &&
    nextStarter?.name === shownStarter?.name &&
    sameFields(nextRequest, shownRequest)
  );
}

/** The `Retry-After` value, whatever the header name's case. */
function retryAfterHeader(headers: Record<string, string> | undefined): string | undefined {
  return Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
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

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** A reply's error kind as a screenshot's. */
function shotError(kind: RequestErrorKind): ShotErrorKind {
  return kind === 'rate_limited' || kind === 'reconnecting' || kind === 'network' ? kind : 'failed';
}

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
    return { ok: true, request: res.body, replayed: res.status === 200 };
  };

  const setReplyState = (id: string, state: ReplyState) =>
    set({ replyState: { ...get().replyState, [id]: state } });

  /**
   * Fetch a thread and, if `wanted()` still holds when it arrives, display
   * it. The view follows the request the server returned (the head of a
   * moved request). A thread already shown stays when the fetch fails, marked
   * stale; that it has ended stays said until an answer says otherwise.
   */
  const fetchThread = async (id: string, wanted: () => boolean): Promise<RequestThreadView | null> => {
    const shownError = () => {
      const { thread, threadError } = get();
      return thread && thread.request.id === viewingId() && threadEnded(threadError) ? threadError : null;
    };
    set({ threadLoading: true, threadError: shownError() });
    const res = await call<unknown>(`/${encodeURIComponent(id)}`, 'GET');
    if (!wanted()) return null;
    if (!res.ok || !isThread(res.body)) {
      const error = res.ok ? 'failed' : res.error;
      set({
        threadLoading: false,
        threadError: threadEnded(error) ? error : (shownError() ?? error),
        // A 429 is an answer: the server is there, and asks for a pause.
        ...(error === 'rate_limited' ? {} : { threadStale: true }),
      });
      return null;
    }
    const thread = res.body;
    const from = viewingId();
    if (from && from !== thread.request.id) carryUnsent(from, thread.request.id);
    refreshed(from, thread.request.id);
    set({ thread, threadLoading: false, threadError: null, threadStale: false, view: { kind: 'thread', id: thread.request.id } });
    syncListLine(thread);
    return thread;
  };

  /**
   * A refresh worked: what it shows holds every accepted reply. After one that
   * did not, the connection is back, so a list that could not be read is read,
   * once.
   */
  const refreshed = (...ids: Array<string | null>) => {
    const { repliesUnseen, threadStale, listError } = get();
    if (ids.some((id) => id && repliesUnseen[id])) {
      set({ repliesUnseen: Object.fromEntries(Object.entries(repliesUnseen).filter(([id]) => !ids.includes(id))) });
    }
    if (threadStale && worthRetrying(listError)) void get().load();
  };

  /**
   * The view goes from one request to the one it was merged into: what was
   * typed and attached but not sent goes along. While a reply is on its way
   * its text is not known to be unsent; `reply` carries the rest when it ends.
   */
  const carryUnsent = (from: string, to: string) => {
    if (get().replyState[from]?.replying) {
      followed.set(from, to);
      return;
    }
    const draft = get().replyDrafts[from];
    if (draft?.body.trim()) settleReplyDraft(from, draft, to, false);
    const shot = get().shots[from];
    if (shot && !shot.busy) moveShot(from, to, shot.error);
  };
  /** The reply to `id` ended: carry what it left, and why it was refused, to where the view went meanwhile. */
  const carryAfterReply = (id: string) => {
    const to = followed.get(id);
    if (!to) return;
    followed.delete(id);
    const error = get().replyState[id]?.error ?? null;
    carryUnsent(id, to);
    if (error) {
      setReplyState(id, IDLE);
      setReplyState(to, { replying: false, error });
    }
  };

  /** Written only when it changes: an unchanged tick writes nothing. */
  const setStale = (threadStale: boolean) => {
    if (get().threadStale !== threadStale) set({ threadStale });
  };

  /** Keep the list's line for this request in step without reordering it. */
  const syncListLine = (thread: RequestThreadView) => {
    const { activitySeq: _seq, startedBy: _startedBy, ...summary } = thread.request;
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
      ...(draft.sentWith?.length ? { attachmentIds: draft.sentWith } : {}),
      clientNonce: draft.clientNonce,
    });

  const patchShot = (id: string, patch: Partial<Shot> | null) => {
    const shots = { ...get().shots };
    if (patch === null) delete shots[id];
    else if (shots[id]) shots[id] = { ...shots[id]!, ...patch };
    set({ shots });
  };

  /**
   * Take a request's screenshot to the request it moved into. An attachment
   * ID belongs to the request it was uploaded to, so the screenshot arrives
   * with none and is uploaded to the head when it is next sent. A head
   * holds one screenshot: when it has its own, that one stays, the moving
   * one is let go, and the head shows a line saying so.
   */
  const moveShot = (from: string, to: string, error: ShotErrorKind | null) => {
    const shot = get().shots[from];
    if (!shot) return;
    const shots = { ...get().shots };
    delete shots[from];
    if (!shots[to]) {
      shots[to] = { ...shot, attachmentId: null, nonce: null, busy: false, error, retryAt: null };
      set({ shots });
    } else {
      set({ shots, shotsNotMoved: { ...get().shotsNotMoved, [to]: true } });
    }
  };

  /**
   * Upload a request's screenshot when it has no attachment ID yet. A
   * refusal stays on the shot with its wait; a moved request is returned
   * for the caller to follow.
   */
  const ensureUploaded = async (id: string): Promise<string | { moved: RequestSummary } | null> => {
    const shot = get().shots[id];
    if (!shot) return null;
    if (shot.attachmentId) return shot.attachmentId;
    const up = await uploadScreenshot(id, shot.image);
    if (up.ok) {
      patchShot(id, { attachmentId: up.attachment.id, nonce: null, error: null, retryAt: null });
      return up.attachment.id;
    }
    if (up.moved) return { moved: up.moved };
    patchShot(id, { busy: false, error: up.error, retryAt: up.retryAt });
    return null;
  };

  const waiting = (shot: Shot | undefined) => !!shot?.retryAt && Date.now() < shot.retryAt;

  /**
   * Send a follow-up screenshot (from the send form) as its own message:
   * upload when there is no ID, then a reply with no text, the ID and the
   * shot's own nonce. Returns the continuation when the request was closed.
   */
  const deliverFollowUp = async (id: string): Promise<{ sent: boolean; head: RequestSummary | null }> => {
    const shot = get().shots[id];
    if (!shot || !shot.followUp || shot.busy || waiting(shot)) return { sent: false, head: null };
    patchShot(id, { busy: true, error: null, retryAt: null });
    const uploaded = await ensureUploaded(id);
    if (uploaded && typeof uploaded === 'object') {
      moveShot(id, uploaded.moved.id, 'failed');
      await refreshShown(id, uploaded.moved.id);
      return { sent: false, head: null };
    }
    if (!uploaded) return { sent: false, head: null };
    const attachmentId = uploaded;
    let nonce = get().shots[id]?.nonce;
    if (!nonce) {
      nonce = newNonce();
      patchShot(id, { nonce });
    }
    const res = await postReply(id, { body: '', clientNonce: nonce, sentWith: [attachmentId] });
    if (res.ok) {
      patchShot(id, null);
      const head = (res.body as { request?: unknown } | null)?.request;
      if (isSummary(head)) upsert(head);
      return { sent: true, head: isSummary(head) ? head : null };
    }
    const head = movedTo(res.body);
    if (head) {
      // The request moved: the screenshot goes to the head, to be sent there.
      moveShot(id, head.id, 'failed');
      await refreshShown(id, head.id);
    } else if (codeOf(res.body) === 'attachments_unavailable') {
      // The server no longer holds it as pending: upload again, as a new reply.
      patchShot(id, { busy: false, attachmentId: null, nonce: null, error: 'failed' });
    } else {
      patchShot(id, { busy: false, error: shotError(res.error) });
    }
    return { sent: false, head: null };
  };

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
      left =
        now.body === sent.body
          ? { body: now.body, clientNonce: sent.clientNonce, ...(sent.sentWith ? { sentWith: sent.sentWith } : {}) }
          : { body: now.body, clientNonce: newNonce() };
      if (now.earlierSent) left.earlierSent = true;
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
    threadStale: false,
    threadOnScreen: false,
    draft: readDraft(),
    formFocus: false,
    sending: false,
    sendError: null,
    replyDrafts: readReplyDrafts(),
    replyState: {},
    repliesUnseen: {},
    draftImage: null,
    shots: {},
    shotsNotMoved: {},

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
      // Opening a thread is when screenshots that could not be shown are tried again.
      forgetFailedThumbnails();
      const token = ++viewToken;
      set({ view: { kind: 'thread', id } });
      if (get().thread?.request.id !== id) set({ thread: null, threadStale: false });
      await fetchThread(id, () => token === viewToken && viewingId() === id);
    },

    show: (shown) => {
      viewToken++;
      const view: RequestsView = shown.kind === 'form' ? { kind: 'form' } : shown;
      const formFocus = shown.kind === 'form' && 'focus' in shown && shown.focus === true;
      // Choosing the request on screen again does not take back that it has ended.
      const { view: before, thread, threadError } = get();
      const same = before.kind === 'thread' && view.kind === 'thread' && before.id === view.id && thread?.request.id === view.id;
      set({ view, formFocus, sendError: null, threadError: same && threadEnded(threadError) ? threadError : null });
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
      set({ draft: emptyDraft(), sendError: null, draftImage: null });
    },

    send: async () => {
      const { draft: sent, sending, draftImage: image } = get();
      if (sending || !canSend(sent)) return;
      set({ sending: true, sendError: null });
      const hint = sent.contactHint.trim();
      const version: SentVersion = { text: sent.text.trim(), blocking: sent.blocking, contactHint: hint };
      const earlier = sent.attempts ?? [];
      const setAttempts = (attempts: SentVersion[]) => {
        const { attempts: _, ...rest } = get().draft;
        const draft: RequestDraft = attempts.length ? { ...rest, attempts } : rest;
        set({ draft });
        writeJson(REQUEST_DRAFT_KEY, draft);
      };
      // Noted before it goes, so a window reload during the send keeps it.
      setAttempts([...earlier, version]);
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
          const kept = { ...current, clientNonce: newNonce(), attempts: undefined };
          set({ draft: kept });
          writeJson(REQUEST_DRAFT_KEY, kept);
        } else if (NOT_FILED.has(res.error)) setAttempts(earlier);
        set({ sending: false, sendError: res.error });
        return;
      }
      const request = res.request;
      if (edited) {
        // What was sent is done; what the person added meanwhile stays.
        const kept = { ...current, clientNonce: newNonce(), attempts: undefined };
        set({ draft: kept });
        writeJson(REQUEST_DRAFT_KEY, kept);
      } else {
        writeJson(REQUEST_DRAFT_KEY, null);
        set({ draft: emptyDraft() });
      }
      let shown = request.id;
      // The server returned the request it had accepted before. What was edited
      // since is not in it: keep that as a reply, for the person to send.
      const unsent = res.replayed ? changesSince(earlier, version, true) : '';
      if (unsent) {
        const own = get().replyDrafts[shown];
        const body = own?.body.trim() ? `${own.body}\n\n${unsent}` : unsent;
        putReplyDrafts({
          ...get().replyDrafts,
          [shown]: { ...own, body: body.slice(0, REQUEST_TEXT_MAX), clientNonce: own?.clientNonce ?? newNonce(), earlierSent: true },
        });
      }
      if (image) {
        // The screenshot goes as the request's first reply. A failure keeps
        // it on the request, where the thread offers Try again.
        if (get().draftImage === image) set({ draftImage: null });
        set({
          shots: {
            ...get().shots,
            [request.id]: { image, attachmentId: null, followUp: true, nonce: null, busy: false, error: null, retryAt: null },
          },
        });
        const delivered = await deliverFollowUp(request.id);
        if (delivered.head) shown = delivered.head.id;
      }
      set({ sending: false });
      // Land in the new thread when the person is still on the form.
      if (get().view.kind === 'form') await get().open(shown);
      // After several edits the filed version can be the last one: then its
      // text is not missing, and is taken out of the reply again.
      const thread = get().thread;
      const opening = thread?.request.id === shown && !thread.truncated ? thread.messages[0] : undefined;
      const put = get().replyDrafts[shown];
      if (unsent && put?.body === unsent && opening?.from === 'you' && opening.body.trim() === version.text) {
        const { [shown]: _, ...others } = get().replyDrafts;
        const rest = changesSince(earlier, version, false);
        putReplyDrafts(rest ? { ...others, [shown]: { ...put, body: rest } } : others);
      }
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
      // An emptied box is dropped, unless its nonce went out with attachments:
      // that reply may be retried. A kept nonce keeps its record of what it
      // was sent with, so a reply with other attachments gets a new nonce.
      if (!body && current && !current.sentWith?.length) delete next[id];
      else {
        next[id] = {
          body: body.slice(0, REQUEST_TEXT_MAX),
          clientNonce: current?.clientNonce ?? newNonce(),
          ...(current?.sentWith ? { sentWith: current.sentWith } : {}),
          ...(body && current?.earlierSent ? { earlierSent: true as const } : {}),
        };
      }
      putReplyDrafts(next);
    },

    reply: async (id) => {
      const shot = get().shots[id];
      const own = shot && !shot.followUp ? shot : null;
      const draft = get().replyDrafts[id];
      if (get().replyState[id]?.replying || own?.busy || waiting(own ?? undefined)) return;
      if (!draft?.body.trim() && !own) return;
      followed.delete(id);
      setReplyState(id, { replying: true, error: null });
      /** The request moved: the text and the screenshot go to the head together, and stop there. */
      const moveWithShot = async (to: RequestSummary, kept: ReplyDraft) => {
        moveShot(id, to.id, null);
        settleReplyDraft(id, kept, to.id, false);
        setReplyState(id, IDLE);
        setReplyState(to.id, { replying: false, error: 'moved' });
        await refreshShown(id, to.id);
      };
      let ids: string[] = [];
      if (own) {
        patchShot(id, { busy: true, error: null, retryAt: null });
        const attachmentId = await ensureUploaded(id);
        if (attachmentId && typeof attachmentId === 'object') {
          await moveWithShot(attachmentId.moved, draft ?? { body: '', clientNonce: newNonce() });
          return;
        }
        if (!attachmentId) {
          // Nothing is sent without the screenshot; the text and image stay.
          setReplyState(id, IDLE);
          carryAfterReply(id);
          return;
        }
        patchShot(id, { busy: false });
        ids = [attachmentId];
      }
      // The nonce belongs to this text with these attachments.
      const base = get().replyDrafts[id] ?? { body: '', clientNonce: newNonce() };
      const sent: ReplyDraft = {
        body: base.body,
        clientNonce: base.sentWith && !sameIds(base.sentWith, ids) ? newNonce() : base.clientNonce,
        sentWith: ids,
      };
      putReplyDrafts({ ...get().replyDrafts, [id]: sent });
      let res = await postReply(id, sent);
      const head = res.ok ? null : movedTo(res.body);
      if (head && ids.length) {
        await moveWithShot(head, sent);
        return;
      }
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
      if (!res.ok && own && codeOf(res.body) === 'attachments_unavailable') {
        // Not held as pending any more: the next Send uploads it again.
        patchShot(id, { attachmentId: null, error: 'failed' });
      }
      if (res.ok && own) patchShot(id, null);
      if (!res.ok) {
        const conflict = codeOf(res.body) === 'nonce_conflict';
        const error: RequestErrorKind = head && movedTo(res.body) ? 'moved' : conflict ? 'maybe_sent' : res.error;
        settleReplyDraft(id, sent, target, false);
        setReplyState(target, { replying: false, error });
        carryAfterReply(id);
        // Show the conversation the kept draft now belongs to, or the one
        // that may already hold this reply.
        if (head || conflict) await refreshShown(id, target);
        return;
      }
      settleReplyDraft(id, sent, target, true);
      setReplyState(target, IDLE);
      const shownId = followed.get(id) ?? id;
      carryAfterReply(id);
      // A reply on a closed request starts a linked one: show that thread.
      if (isSummary(continuation)) upsert(continuation);
      // The box is empty now: when the refresh does not bring the reply, the
      // thread says that it was sent, or it would be typed again.
      set({ repliesUnseen: { ...get().repliesUnseen, [shownId]: 'checking' } });
      await refreshShown(shownId, isSummary(continuation) ? continuation.id : target);
      const { repliesUnseen } = get();
      if (repliesUnseen[shownId]) set({ repliesUnseen: { ...repliesUnseen, [shownId]: 'unseen' } });
    },

    markRead: (id, throughSeq) => acknowledge(id, throughSeq, false),

    setThreadOnScreen: (threadOnScreen) => set({ threadOnScreen }),

    setDraftImage: (draftImage) => set({ draftImage }),

    setShot: (id, image) => {
      const current = get().shots[id];
      if (current?.busy) return;
      if (!image) {
        patchShot(id, null);
        return;
      }
      if (current?.followUp) return;
      set({
        shots: {
          ...get().shots,
          [id]: { image, attachmentId: null, followUp: false, nonce: null, busy: false, error: null, retryAt: null },
        },
      });
    },

    dismissShotNotMoved: (id) => {
      const shotsNotMoved = { ...get().shotsNotMoved };
      delete shotsNotMoved[id];
      set({ shotsNotMoved });
    },

    retryShot: async (id) => {
      const { sent, head } = await deliverFollowUp(id);
      if (sent) await refreshShown(id, head ? head.id : id);
    },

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
      if (!res.ok && res.error === 'rate_limited') return { kind: 'rate_limited', retryAfter: retryAfterHeader(res.headers) };
      // Not shown when the person moved on, or when any other fetch started
      // after this one (`viewToken`: a whole-window refresh can come back with
      // the same cursor but newer live, state or unread), or when the thread
      // shown is no longer the one this answer's cursor follows.
      const now = get().thread;
      const stillShown = now?.request.id === shown?.request.id && now?.cursor === shown?.cursor;
      if (token !== viewToken || viewingId() !== id || !stillShown || get().threadLoading) return { kind: 'ok' };
      if (!res.ok) {
        if (threadEnded(res.error)) {
          set({ threadError: res.error, threadStale: true });
          return { kind: 'stop' };
        }
        setStale(true);
        return { kind: 'failed' };
      }
      if (!isThread(res.body)) {
        setStale(true);
        return { kind: 'failed' };
      }
      // Another request answered (this one continues as a new request): its
      // messages follow another cursor, so show its whole window instead.
      if (res.body.request.id !== id) {
        await refreshShown(id, res.body.request.id);
        return { kind: 'ok' };
      }
      refreshed(id);
      setStale(false);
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
  followed.clear();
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
    threadStale: false,
    threadOnScreen: false,
    draft: readDraft(),
    formFocus: false,
    sending: false,
    sendError: null,
    replyDrafts: readReplyDrafts(),
    replyState: {},
    repliesUnseen: {},
    draftImage: null,
    shots: {},
    shotsNotMoved: {},
  });
}
