// Pure state helpers for the Wisp thread screen. No React / react-native.
import type { WispThreadParams } from '../../navigation/navigationRef';
import { serverNowMs } from '../../services/serverClock';
import type { WispConcern, WispConcernSeverity } from '../../services/wisp';
import type { ChatMessage, ToolEvent, UnsentMessage } from '../../store/aiChatSlice';

export type ConcernSectionKey = 'needs_you' | 'open' | 'snoozed' | 'done';
export type ConcernSection = { key: ConcernSectionKey; title: string; concerns: WispConcern[] };

const SEVERITY_RANK: Record<WispConcernSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 };

const SECTION_TITLES: Record<ConcernSectionKey, string> = {
  needs_you: 'Needs you',
  open: 'Open',
  snoozed: 'Snoozed',
  done: 'Done',
};

const SECTION_ORDER: ConcernSectionKey[] = ['needs_you', 'open', 'snoozed', 'done'];

function sectionOf(c: WispConcern, nowMs: number): ConcernSectionKey {
  if (c.status === 'resolved' || c.status === 'dismissed') return 'done';
  if (c.status === 'snoozed') {
    const until = c.snoozedUntil ? Date.parse(c.snoozedUntil) : NaN;
    if (Number.isFinite(until) && until > nowMs) return 'snoozed';
  }
  return c.approvalIntentId ? 'needs_you' : 'open';
}

function compareConcerns(a: WispConcern, b: WispConcern): number {
  const sev = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (sev !== 0) return sev;
  const ta = Date.parse(a.updatedAt);
  const tb = Date.parse(b.updatedAt);
  const aOk = Number.isFinite(ta);
  const bOk = Number.isFinite(tb);
  if (aOk && bOk) return tb - ta;
  if (aOk) return -1;
  if (bOk) return 1;
  return 0;
}

export function concernSections(concerns: WispConcern[], now: Date): ConcernSection[] {
  const nowMs = now.getTime();
  const buckets: Record<ConcernSectionKey, WispConcern[]> = {
    needs_you: [],
    open: [],
    snoozed: [],
    done: [],
  };
  for (const c of concerns) buckets[sectionOf(c, nowMs)].push(c);
  return SECTION_ORDER.filter((key) => buckets[key].length > 0).map((key) => ({
    key,
    title: SECTION_TITLES[key],
    concerns: [...buckets[key]].sort(compareConcerns),
  }));
}

export function approvalOpenTarget(c: Pick<WispConcern, 'status' | 'approvalIntentId'>): string | null {
  return c.status === 'open' && typeof c.approvalIntentId === 'string' && c.approvalIntentId.length > 0
    ? c.approvalIntentId
    : null;
}

/**
 * A concern names its approval card by ACTION INTENT id, while the mobile
 * takeover (`setFocus` / `fetchOne`) is keyed by APPROVAL REQUEST id — an
 * intent fans out to one approval row per approver. Map the intent onto this
 * user's still-pending row; null means decided elsewhere (or not this user's
 * to decide), and the caller must not focus anything (Review Focus 4).
 */
type PendingApprovalRow = { id: string; status: string; intentId?: string | null; expiresAt?: string };

/** The approval page counts down by the server's clock; the phone's may run fast. */
const serverNow = (): Date => new Date(serverNowMs().ms);

export function approvalRequestIdForIntent(
  pending: ReadonlyArray<PendingApprovalRow>,
  intentId: string,
  now: Date = serverNow(),
): string | null {
  if (!intentId) return null;
  const row = pending.find(
    (a) =>
      a.intentId === intentId &&
      a.status === 'pending' &&
      // The approvals slice expires rows lazily; a row past `expiresAt` is a
      // dead card, and focusing it would flash the takeover (Review Focus 4).
      !(a.expiresAt && Date.parse(a.expiresAt) <= now.getTime()),
  );
  return row ? row.id : null;
}

export type ApprovalFocusResult =
  | { kind: 'focus'; approvalId: string }
  | { kind: 'decided' }
  | { kind: 'refresh_failed'; error: unknown };

/**
 * Store first; when the row is not there, refresh pending ONCE and look again.
 * "Decided" is only claimed after a refresh that succeeded — a failed refresh
 * (offline, 5xx) is its own outcome so the screen never tells the technician
 * an approval was decided when it simply could not check.
 */
export async function resolveApprovalFocus(input: {
  getPending: () => ReadonlyArray<PendingApprovalRow>;
  refresh: () => Promise<unknown>;
  intentId: string;
  now?: () => Date;
}): Promise<ApprovalFocusResult> {
  const now = input.now ?? serverNow;
  const found = approvalRequestIdForIntent(input.getPending(), input.intentId, now());
  if (found) return { kind: 'focus', approvalId: found };
  try {
    await input.refresh();
  } catch (error) {
    return { kind: 'refresh_failed', error };
  }
  const after = approvalRequestIdForIntent(input.getPending(), input.intentId, now());
  return after ? { kind: 'focus', approvalId: after } : { kind: 'decided' };
}

/**
 * Whether a nudge carrying an approval card should open it on arrival, and the
 * once-per-(thread, intent) key. A pushed concern that is no longer open never
 * opens its card; a pushed concern missing from the list still tries — the
 * pending-row lookup is the authority on whether the card is live.
 */
export function shouldAutoOpenApproval(
  params: WispThreadParams,
  concerns: ReadonlyArray<WispConcern>,
  lastKey: string | null,
): { open: boolean; key: string | null } {
  if (!params.approvalIntentId) return { open: false, key: null };
  const key = `${params.threadId}:${params.approvalIntentId}`;
  if (lastKey === key) return { open: false, key };
  const pushed = params.concernId ? concerns.find((c) => c.id === params.concernId) : undefined;
  if (pushed && approvalOpenTarget(pushed) === null) return { open: false, key };
  return { open: true, key };
}

/** HTTP status off an `ApiError` (`statusCode`) or a fetch-style error (`status`). */
export function errorStatus(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as { statusCode?: unknown; status?: unknown };
  if (typeof e.statusCode === 'number') return e.statusCode;
  if (typeof e.status === 'number') return e.status;
  return undefined;
}

export function initialExpandedConcern(params: WispThreadParams, concerns: WispConcern[]): string | null {
  const id = params.concernId;
  if (typeof id !== 'string' || id.length === 0) return null;
  return concerns.some((c) => c.id === id) ? id : null;
}

export type WispSessionStatus = 'idle' | 'creating' | 'streaming' | 'error';
export type WispSessionState = {
  sessionId: string | null;
  messages: ChatMessage[];
  /**
   * Where the open conversation starts in `messages`. The server ends a
   * conversation after some idle hours and the thread goes on in a new one, so
   * the rows before this belong to a conversation that is over.
   */
  sessionFrom: number;
  /** Replies that did not go out (see `UnsentMessage`). */
  unsent: UnsentMessage[];
  status: WispSessionStatus;
  error: string | null;
};

export const INITIAL_WISP_SESSION: WispSessionState = {
  sessionId: null,
  messages: [],
  sessionFrom: 0,
  unsent: [],
  status: 'idle',
  error: null,
};

export type WispSessionEvent =
  | { type: 'creating' }
  | { type: 'created'; sessionId: string }
  | { type: 'userSent'; id: string; content: string; sentAt: string; assistantId?: string }
  /** The server has the reply: its stream opened. */
  | { type: 'accepted'; id: string }
  /** The reply did not go out. `verify`: it may have arrived after all. */
  | { type: 'notSent'; id: string; content: string; sentAt: string; reason: string | null; verify?: boolean }
  | { type: 'unsentChanged'; id: string; state: UnsentMessage['state']; reason: string | null }
  | { type: 'unsentRemoved'; id: string }
  /** The text of a failed turn goes out as a new reply: its old answer offers no second retry. */
  | { type: 'resent'; userMessageId: string }
  /** The stored reply runs again under a new answer row. */
  | { type: 'rerun'; userMessageId: string; assistantId: string; sentAt: string }
  /** The open conversation as the server has it. Without `complete` Wisp may still be writing. */
  | { type: 'loaded'; messages: ChatMessage[]; complete: boolean }
  /** One turn of a conversation that is over, as the server has it: in place of ours, or before the open one. */
  | { type: 'earlierTurn'; userMessageId: string; messages: ChatMessage[] }
  | { type: 'delta'; id: string; delta: string; sentAt: string }
  | { type: 'toolEvent'; id: string; event: ToolEvent; sentAt: string }
  | { type: 'done' }
  | { type: 'failed'; error: string; code?: string; beforeRerun?: string }
  | { type: 'reset' };

type AssistantMessage = Extract<ChatMessage, { role: 'assistant' }>;

export const WISP_NO_ANSWER = 'Wisp did not answer. Tap to retry.';

function pendingAnswer(id: string, sentAt: string): AssistantMessage {
  return { id, role: 'assistant', content: '', toolEvents: [], sentAt, isStreaming: true };
}

/** End the turn on screen with a failure: on its answer row, or on a new one when it has none. */
function failLastAnswer(messages: ChatMessage[], code?: string, beforeRerun?: string): ChatMessage[] {
  const last = messages[messages.length - 1];
  if (!last) return messages;
  if (last.role === 'assistant') {
    return [...messages.slice(0, -1), { ...last, isStreaming: false, failed: true, failureCode: code, beforeRerun }];
  }
  return [
    ...messages,
    { ...pendingAnswer(`failed-${last.id}`, last.sentAt), isStreaming: false, failed: true, failureCode: code, beforeRerun },
  ];
}

/** `messages` with the failure of this user message's answers taken off, and empty answers taken out. */
function withoutFailure(messages: ChatMessage[], userMessageId: string): ChatMessage[] {
  const start = messages.findIndex((m) => m.id === userMessageId);
  if (start === -1) return messages;
  let inTurn = false;
  return messages.flatMap((m, i): ChatMessage[] => {
    if (m.role === 'user') inTurn = i === start;
    if (!inTurn || m.role !== 'assistant' || !m.failed) return [m];
    const { failed: _, failureCode: __, beforeRerun: ___, ...rest } = m;
    return m.content || m.toolEvents.length > 0 ? [rest] : [];
  });
}

/** `messages` without this user message and the answer after it. */
function withoutTurn(messages: ChatMessage[], userMessageId: string): ChatMessage[] {
  const start = messages.findIndex((m) => m.id === userMessageId);
  if (start === -1) return messages;
  let end = start + 1;
  while (messages[end]?.role === 'assistant') end++;
  return [...messages.slice(0, start), ...messages.slice(end)];
}

function updateAssistant(
  messages: ChatMessage[],
  id: string,
  sentAt: string,
  update: (m: AssistantMessage) => AssistantMessage,
): ChatMessage[] {
  const idx = messages.findIndex((m) => m.id === id && m.role === 'assistant');
  if (idx === -1) return [...messages, update(pendingAnswer(id, sentAt))];
  return messages.map((m, i) => (i === idx ? update(m as AssistantMessage) : m));
}

function mergeToolEvent(events: ToolEvent[], incoming: ToolEvent): ToolEvent[] {
  const idx = events.findIndex((e) => e.toolUseId === incoming.toolUseId);
  if (idx === -1) return [...events, incoming];
  const existing = events[idx];
  const merged: ToolEvent = { ...existing, ...incoming };
  if (incoming.toolName === 'tool') merged.toolName = existing.toolName;
  if (incoming.input === undefined && existing.input !== undefined) merged.input = existing.input;
  return events.map((e, i) => (i === idx ? merged : e));
}

export function wispSessionReducer(state: WispSessionState, event: WispSessionEvent): WispSessionState {
  switch (event.type) {
    case 'creating':
      return { ...state, status: 'creating', error: null };
    case 'created':
      return {
        ...state,
        sessionId: event.sessionId,
        sessionFrom: state.messages.length,
        status: state.status === 'creating' ? 'idle' : state.status,
      };
    case 'userSent':
      return {
        ...state,
        messages: [
          ...state.messages,
          { id: event.id, role: 'user', content: event.content, sentAt: event.sentAt, unconfirmed: true },
          // The pulse: Wisp has the reply and has not written a word yet.
          ...(event.assistantId ? [pendingAnswer(event.assistantId, event.sentAt)] : []),
        ],
        status: 'streaming',
        error: null,
      };
    case 'accepted':
      return {
        ...state,
        messages: state.messages.map((m) => {
          if (m.id !== event.id || m.role !== 'user') return m;
          const { unconfirmed: _, ...stored } = m;
          return stored;
        }),
      };
    case 'notSent':
      return {
        ...state,
        messages: withoutTurn(state.messages, event.id),
        unsent: [
          ...state.unsent,
          {
            id: event.id,
            content: event.content,
            sentAt: event.sentAt,
            sessionId: state.sessionId,
            state: event.verify ? 'unknown' : 'not_sent',
            reason: event.reason,
            verify: event.verify ?? false,
            seenUserRows: state.messages
              .slice(state.sessionFrom)
              .filter((m) => m.role === 'user' && !m.unconfirmed).length,
            needsNewChat: false,
          },
        ],
        status: 'idle',
        error: null,
      };
    case 'unsentChanged':
      return {
        ...state,
        unsent: state.unsent.map((m) => (m.id === event.id ? { ...m, state: event.state, reason: event.reason } : m)),
      };
    case 'unsentRemoved':
      return { ...state, unsent: state.unsent.filter((m) => m.id !== event.id) };
    case 'resent': {
      const messages = withoutFailure(state.messages, event.userMessageId);
      // Keep `sessionFrom` at the same row when an earlier conversation got shorter.
      const from = withoutFailure(state.messages.slice(0, state.sessionFrom), event.userMessageId).length;
      return { ...state, messages, sessionFrom: from, status: 'idle', error: null };
    }
    case 'rerun':
      return {
        ...state,
        messages: [
          ...withoutFailure(state.messages, event.userMessageId),
          pendingAnswer(event.assistantId, event.sentAt),
        ],
        status: 'streaming',
        error: null,
      };
    case 'loaded': {
      const messages = [...state.messages.slice(0, state.sessionFrom), ...event.messages];
      const last = messages[messages.length - 1];
      const unanswered = last?.role === 'user';
      if (!event.complete && last) {
        return {
          ...state,
          messages: last.role === 'user'
            ? [...messages, pendingAnswer(`pending-${last.id}`, last.sentAt)]
            : [...messages.slice(0, -1), { ...last, isStreaming: true }],
          status: 'streaming',
          error: null,
        };
      }
      return {
        ...state,
        messages: unanswered ? failLastAnswer(messages) : messages,
        status: unanswered ? 'error' : 'idle',
        error: unanswered ? WISP_NO_ANSWER : null,
      };
    }
    case 'earlierTurn': {
      const at = state.messages.findIndex((m) => m.id === event.userMessageId);
      const rest = withoutTurn(state.messages, event.userMessageId);
      const removed = state.messages.length - rest.length;
      const start = at === -1 ? state.sessionFrom : at;
      const turn = event.messages[event.messages.length - 1]?.role === 'user'
        ? failLastAnswer(event.messages, 'no_reply')
        : event.messages;
      return {
        ...state,
        messages: [...rest.slice(0, start), ...turn, ...rest.slice(start)],
        sessionFrom: state.sessionFrom - removed + turn.length,
        status: 'idle',
        error: null,
      };
    }
    case 'delta':
      return {
        ...state,
        messages: updateAssistant(state.messages, event.id, event.sentAt, (m) => ({
          ...m,
          content: m.content + event.delta,
        })),
        status: 'streaming',
      };
    case 'toolEvent':
      return {
        ...state,
        messages: updateAssistant(state.messages, event.id, event.sentAt, (m) => ({
          ...m,
          toolEvents: mergeToolEvent(m.toolEvents, event.event),
        })),
        status: 'streaming',
      };
    case 'done': {
      const last = state.messages[state.messages.length - 1];
      // The failure of this turn keeps its reason.
      if (last?.role === 'assistant' && last.failed) return state;
      if (last?.role === 'user' || (last && !last.content && last.toolEvents.length === 0)) {
        return {
          ...state,
          messages: failLastAnswer(state.messages, 'no_reply'),
          status: 'error',
          error: WISP_NO_ANSWER,
        };
      }
      return {
        ...state,
        messages: state.messages.map((m) => (m.role === 'assistant' && m.isStreaming ? { ...m, isStreaming: false } : m)),
        status: 'idle',
      };
    }
    case 'failed':
      return {
        ...state,
        messages: failLastAnswer(state.messages, event.code, event.beforeRerun),
        status: 'error',
        error: event.error,
      };
    case 'reset':
      return { ...INITIAL_WISP_SESSION, messages: [], unsent: [] };
  }
}
