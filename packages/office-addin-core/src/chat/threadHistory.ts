/** Turns the history that Breeze stores into the rows of the thread. */
import type { SessionHistory, SessionMessage } from '../api/types';
import type { ThreadMessage } from './chatController';
import { sentFromHistory } from './sentContext';

/** GET /client-ai/sessions/:id returns at most this many rows, the OLDEST ones. */
export const HISTORY_LIMIT = 500;

/**
 * A turn of the server ends after 6 to 7 minutes without a sign of life
 * (SDK_TURN_TIMEOUT_MS, streamingSessionManager.ts). Older rows are not from a
 * running answer; the rest is room for a clock that is a little off.
 */
const TURN_IS_OVER_MS = 10 * 60_000;

type ToolItem = Extract<ThreadMessage, { kind: 'tool' }>;

function resultStatus(row: SessionMessage): ToolItem['status'] {
  switch (row.toolStatus) {
    case 'completed':
      return 'success';
    case 'rejected':
      return 'rejected';
    case 'failed':
      return 'error';
  }
  // Without the field an error result does not say whether the person rejected
  // the change or the change failed. It was not made, that much is sure.
  const output = row.toolOutput;
  const failed = !!output && typeof output === 'object' && typeof (output as { error?: unknown }).error === 'string';
  return failed ? 'not_done' : 'success';
}

const isResult = (row: SessionMessage): boolean => row.role === 'tool_result';

/** The ids of the actions that have a result. */
export function answeredToolIds(messages: readonly SessionMessage[]): Set<string> {
  return new Set(messages.flatMap((m) => (isResult(m) && m.toolUseId ? [m.toolUseId] : [])));
}

/**
 * The thread of a stored chat. Breeze stores two rows for an action, request
 * and result; the thread shows one. An item that the pane already shows is kept
 * as it is, so that the page does not build it anew (a screen reader would read
 * the whole chat again).
 */
export function threadFromHistory(
  messages: readonly SessionMessage[],
  known: readonly ThreadMessage[],
  nextId: () => number,
): ThreadMessage[] {
  const thread: ThreadMessage[] = [];
  const rows = new Map<string, number>();
  for (const m of messages) {
    if (m.toolName) {
      const item: ToolItem = {
        kind: 'tool',
        id: nextId(),
        toolUseId: m.toolUseId,
        toolName: m.toolName,
        status: m.role === 'tool_use' ? 'open' : resultStatus(m),
        redactions: 0,
        blockReason: null,
      };
      const at = m.toolUseId ? rows.get(m.toolUseId) : undefined;
      if (at !== undefined) {
        if (isResult(m)) thread[at] = item;
        continue;
      }
      if (m.toolUseId) rows.set(m.toolUseId, thread.length);
      thread.push(item);
    } else if (m.role === 'user') {
      const sent = sentFromHistory(m.contentBlocks);
      thread.push({ kind: 'user', id: nextId(), text: m.content ?? '', ...(sent ? { sent } : {}) });
    } else if (m.content) {
      thread.push({ kind: 'assistant', id: nextId(), text: m.content });
    }
  }

  let from = 0;
  return thread.map((item) => {
    const at = known.findIndex((k, i) => i >= from && isSame(k, item));
    if (at === -1) return item;
    from = at + 1;
    return known[at]!;
  });
}

function isSame(known: ThreadMessage, item: ThreadMessage): boolean {
  if (known.kind === 'tool')
    return item.kind === 'tool' && !!known.toolUseId && known.toolUseId === item.toolUseId && known.status !== 'open' && known.status !== 'not_done';
  if (known.kind === 'user') return item.kind === 'user' && !known.delivery && known.text === item.text;
  return item.kind === 'assistant' && known.text === item.text;
}

/**
 * Questions marked "Not sent" that the history does not have. One that the
 * history does have arrived after all: only its confirmation was lost.
 */
export function stillUnsent(known: readonly ThreadMessage[], thread: readonly ThreadMessage[]): ThreadMessage[] {
  const count = (items: readonly ThreadMessage[], text: string) =>
    items.filter((m) => m.kind === 'user' && m.delivery !== 'failed' && m.text === text).length;
  const arrived = new Map<string, number>();
  return known.filter((item) => {
    if (item.kind !== 'user' || item.delivery !== 'failed') return false;
    const left = arrived.get(item.text) ?? count(thread, item.text) - count(known, item.text);
    arrived.set(item.text, left - 1);
    return left <= 0;
  });
}

/**
 * Whether an answer is being written: what Breeze says, else what the last row
 * shows. 'unknown' when the rows end in the middle of a turn: it may still run,
 * or it may have ended without an answer.
 */
export function turnOf({ session, messages, turnRunning }: SessionHistory): 'done' | 'running' | 'unknown' {
  if (turnRunning !== undefined) return turnRunning ? 'running' : 'done';
  if (session.status !== 'active') return 'done';
  const last = messages.at(-1);
  if (!last) return 'done';
  // A full page does not hold the newest row; the session's own time does for it.
  const isFull = messages.length >= HISTORY_LIMIT;
  const age = Date.now() - Date.parse((isFull ? session.lastActivityAt : last.createdAt) ?? '');
  if (age > TURN_IS_OVER_MS) return 'done';
  if (isFull) return 'unknown';
  const callsTool =
    Array.isArray(last.contentBlocks) &&
    last.contentBlocks.some((b: unknown) => !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_use');
  return last.role === 'assistant' && !callsTool ? 'done' : 'unknown';
}
