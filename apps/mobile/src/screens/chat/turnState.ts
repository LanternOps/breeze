import type { ChatMessage, UnsentMessage } from '../../store/aiChatSlice';

/**
 * Whether the server-persisted transcript describes a FINISHED assistant turn.
 *
 * Used when the live SSE stream is gone (the app was suspended, or iOS killed
 * the XHR while an approval was being decided) and the phone has to catch up
 * from `GET /ai/sessions/:id` instead. The server writes assistant text and
 * tool rows as they happen, so a mid-turn fetch legitimately returns a partial
 * transcript: a trailing user row with no reply yet, or a tool_use row whose
 * tool_result has not landed. Both mean "keep polling".
 */
export function isTurnComplete(messages: ChatMessage[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') return false;
  if (last.toolEvents.some((t) => t.state === 'started')) return false;
  return last.content.length > 0 || last.toolEvents.length > 0;
}

/** The tool still running in a partial transcript, for the RUNNING caption. */
export function inFlightToolOf(
  messages: ChatMessage[],
): { toolUseId: string; toolName: string } | null {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') return null;
  const started = last.toolEvents.find((t) => t.state === 'started');
  return started ? { toolUseId: started.toolUseId, toolName: started.toolName } : null;
}

/**
 * The API answers 409 with this text while `settleBlockedTurnForNewMessage`
 * (apps/api/src/services/aiAgentSdk.ts) gives the previous turn up to 3s to
 * conclude. It is a transient race, not a failure — retry once, don't surface.
 */
export function isTurnSettlingError(message: string): boolean {
  return /wrapping up the previous turn/i.test(message);
}

/**
 * Transport failures where the SERVER-SIDE turn is still running and the right
 * move is to catch up from the transcript rather than mark the reply failed.
 * `Network error` is what streamChat's XHR `onerror` reports when iOS drops the
 * socket on suspend; a timeout at open means the same thing for a cold link.
 */
export function isStreamLostError(err: Error): boolean {
  // 502 / 504 come from a proxy in front of the API: the request may have
  // reached the server all the same.
  const status = (err as { status?: unknown }).status;
  return err.message === 'Network error' || err.name === 'FetchTimeoutError' || status === 502 || status === 504;
}

/**
 * A cheap fingerprint of the transcript, compared across consecutive catch-up
 * polls. The server writes rows incrementally, and "last row is a finished
 * assistant turn" is also what the transcript looks like for the instant
 * between a tool_result landing and the model's follow-up text being
 * persisted — so completeness is only trusted once the transcript has stopped
 * changing between two polls.
 */
export function transcriptSignature(messages: ChatMessage[]): string {
  const last = messages[messages.length - 1];
  if (!last) return '0';
  const tail = last.role === 'assistant'
    ? `${last.content.length}:${last.toolEvents.map((t) => `${t.toolUseId}=${t.state}`).join(',')}`
    : `u:${last.content.length}`;
  return `${messages.length}|${last.id}|${tail}`;
}

/**
 * Whether the reply turn holding `messages[index]` is still streaming (#8888).
 * A turn is one assistant row per model message, so the row that proposed a
 * plan stops streaming as soon as the next message starts — while the server
 * may still hold the plan open or be running its steps. The plan card's
 * controls follow the turn, not the row: this row and the assistant rows after
 * it, up to the next user row.
 */
export function turnIsLive(messages: ChatMessage[], index: number): boolean {
  for (let i = index; i >= 0 && i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'assistant') return false;
    if (m.isStreaming) return true;
  }
  return false;
}

// ---- What the server stored ------------------------------------------
//
// A message counts as sent only once the server has stored it. Every send
// starts `unconfirmed`; the first event of its stream confirms it, because the
// server stores the row before it opens the stream. After a broken connection
// the stored conversation decides instead, and the functions below read it.

/**
 * Characters the server strips from a message before storing it (NBSP,
 * zero-width, bidi and other ignorable characters; aiInputSanitizer.ts).
 */
const STRIPPED_BY_SERVER =
  /[\u00A0\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFF8]/gu;
const FILTERED = '[filtered]';

/** Whether `stored` is how the server keeps the text `sent`. */
export function isSameMessageText(sent: string, stored: string): boolean {
  const plain = (t: string) => t.replace(STRIPPED_BY_SERVER, '').replace(/\s+/g, '');
  const a = plain(sent);
  const b = plain(stored);
  if (a === b) return true;
  if (!b.includes(FILTERED)) return false;
  // The server replaced a phrase: the rest must still be there, in order.
  const parts = b.split(FILTERED);
  if (!a.startsWith(parts[0]) || !a.endsWith(parts[parts.length - 1])) return false;
  let at = 0;
  for (const part of parts) {
    const found = a.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return true;
}

/** A message whose fate is unknown. `from`: how many stored user messages are certainly older. */
export interface WaitingMessage {
  id: string;
  content: string;
  from: number;
}

/**
 * Match the phone's user messages to the stored ones. Returns, per local id,
 * the index in the stored conversation's USER messages; an id that is missing
 * was never stored. Each stored message answers for one local message only, so
 * an older "yes" never passes for the "yes" that was just lost.
 */
export function matchStored(
  local: ChatMessage[],
  waiting: WaitingMessage[],
  server: ChatMessage[],
): Map<string, number> {
  const stored = server.filter((m) => m.role === 'user');
  const matched = new Map<string, number>();
  const claimed = new Set<number>();
  const claim = (id: string, index: number) => {
    matched.set(id, index);
    claimed.add(index);
  };
  const confirmed = local.filter((m) => m.role === 'user' && !m.unconfirmed);
  for (const m of confirmed) {
    const index = stored.findIndex((row) => row.id === m.id);
    if (index !== -1) claim(m.id, index);
  }
  let after = -1;
  for (const m of confirmed) {
    const known = matched.get(m.id);
    if (known !== undefined) {
      after = known;
      continue;
    }
    const index = stored.findIndex((row, i) => i > after && !claimed.has(i) && isSameMessageText(m.content, row.content));
    if (index === -1) continue;
    claim(m.id, index);
    after = index;
  }
  for (const m of waiting) {
    const index = stored.findIndex((row, i) => i >= m.from && !claimed.has(i) && isSameMessageText(m.content, row.content));
    if (index !== -1) claim(m.id, index);
  }
  return matched;
}

/** The messages of one conversation whose fate the stored conversation must decide. */
export function waitingMessages(
  state: { sessionId: string | null; messages: ChatMessage[]; unsent: UnsentMessage[] },
  sessionId: string,
): WaitingMessage[] {
  const open = state.sessionId === sessionId
    ? state.messages.filter((m) => m.role === 'user' && m.unconfirmed).map((m) => ({ id: m.id, content: m.content, from: 0 }))
    : [];
  const unsent = state.unsent
    .filter((m) => m.sessionId === sessionId && m.verify)
    .map((m) => ({ id: m.id, content: m.content, from: m.seenUserRows }));
  return [...open, ...unsent];
}

/** Whether the stored conversation lacks a message that was just sent or is being checked. */
export function lacksSentMessage(
  state: { sessionId: string | null; messages: ChatMessage[]; unsent: UnsentMessage[] },
  sessionId: string,
  server: ChatMessage[],
): boolean {
  const stored = matchStored(state.messages, waitingMessages(state, sessionId), server);
  return state.messages.some((m) => m.role === 'user' && m.unconfirmed && !stored.has(m.id))
    || state.unsent.some((m) => m.sessionId === sessionId && m.state === 'checking' && !stored.has(m.id));
}

/**
 * Failures after which the turn is certainly over: the server itself said why
 * it stopped. Any other failure (the connection broke, no reply, no code) says
 * nothing about the turn, which may have finished or may still be running.
 */
const TURN_ENDED_CODES: ReadonlySet<string> = new Set([
  'timeout', 'rate_limited', 'provider_error', 'provider_auth', 'provider_quota', 'context_window_exceeded',
  'budget_exceeded', 'turn_limit_reached', 'config_changed', 'session_expired', 'session_evicted',
]);

/**
 * What "Tap to retry" on a failed answer does, decided against the stored
 * conversation that was read a moment ago (the web's `retryLastTurn`):
 * - `show`: follow the conversation as it is. Nothing is sent.
 * - `rerun`: run the stored message again (`retry: true`, no second copy).
 * - `resend`: later messages follow it, so its text goes out as a new message.
 *
 * After a broken connection any row of an answer means `show`, a finished one
 * or not: its steps may be done, and it may be waiting for an approval, which
 * a second run would end. Only a message without any such row runs again, or
 * one whose answer the server itself gave up (`TURN_ENDED_CODES`).
 */
export type RetryStep = 'show' | 'rerun' | 'resend';

export function retryStep(input: {
  local: ChatMessage[];
  server: ChatMessage[];
  userMessageId: string;
  code?: string;
  /** The stored conversation (`transcriptSignature`) before a second run that may have happened after all. */
  beforeRerun?: string;
}): RetryStep {
  const index = matchStored(input.local, [], input.server).get(input.userMessageId);
  if (index === undefined) return 'resend';
  const userRows = input.server.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  const isLast = index === userRows.length - 1;
  const turn = input.server.slice(userRows[index], isLast ? undefined : userRows[index + 1]);
  // A conversation that has changed since holds the work of the second run.
  const unchanged = input.beforeRerun === undefined || input.beforeRerun === transcriptSignature(input.server);
  const ended = unchanged && input.code !== undefined && TURN_ENDED_CODES.has(input.code);
  const answer = turn.filter((m) => m.role === 'assistant');
  // `no_reply`: the turn did end, so a row without anything in it is no answer.
  const followed = input.code === 'no_reply'
    ? answer.some((m) => m.content || m.toolEvents.length > 0)
    : answer.length > 0;
  if (!ended && followed) return 'show';
  return isLast ? 'rerun' : 'resend';
}

/** The user message a failed answer belongs to. */
export function questionOf(messages: ChatMessage[], answerId: string): Extract<ChatMessage, { role: 'user' }> | null {
  for (let i = messages.findIndex((m) => m.id === answerId); i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') return m;
  }
  return null;
}

// ---- Refusals --------------------------------------------------------

export type Refusal =
  /** Another answer is being written in this conversation. */
  | { kind: 'busy'; reason: string }
  /** This conversation takes no more messages; a new one can carry the text. */
  | { kind: 'conversation_over'; reason: string }
  | { kind: 'refused'; reason: string };

/**
 * The server refused a message before it ran, so nothing was stored. `reason`
 * is for people: an internal code or a bare status never reaches them.
 */
export function classifyRefusal(status: number, body: unknown): Refusal {
  const field = (key: string) => {
    const value = body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
    return typeof value === 'string' ? value : null;
  };
  const code = field('code');
  const error = field('error');
  const reason = error && /\s/.test(error.trim()) ? error : null;
  if (status === 410 || (status === 409 && code === 'turn_limit_reached')) {
    return { kind: 'conversation_over', reason: 'This conversation has ended.' };
  }
  if (status === 404) return { kind: 'conversation_over', reason: 'This conversation is no longer available.' };
  if (status === 409 && (code === null || code === 'turn_in_progress')) {
    return { kind: 'busy', reason: 'Another answer is still being written.' };
  }
  return {
    kind: 'refused',
    reason: reason ?? (status >= 500 ? 'The server could not answer right now.' : 'The server did not accept this message.'),
  };
}

/** What to read out when the conversation changes for the worse, or null. */
export function failureToAnnounce(
  before: { error: string | null; unsent: UnsentMessage[] },
  now: { error: string | null; unsent: UnsentMessage[] },
): string | null {
  const open = (m: UnsentMessage) => m.state !== 'checking';
  const known = new Set(before.unsent.filter(open).map((m) => m.id));
  const fresh = now.unsent.filter((m) => open(m) && !known.has(m.id)).pop();
  if (fresh) return unsentCopy(fresh);
  return now.error && now.error !== before.error ? now.error : null;
}

/** The line under a message that did not go out. */
export function unsentCopy(m: Pick<UnsentMessage, 'state' | 'reason'>): string {
  if (m.state === 'checking') return 'Checking whether this was sent…';
  const head = m.state === 'unknown' ? 'This may not have been sent.' : 'Not sent.';
  return m.reason ? `${head} ${m.reason}` : head;
}
