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
    case 'timed_out':
      return 'timeout';
    case undefined:
      break;
    default:
      return 'unknown';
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
    const same = known[at]!;
    return same.kind === 'user' && same.delivery ? { ...same, delivery: undefined } : same;
  });
}

function isSame(known: ThreadMessage, item: ThreadMessage): boolean {
  if (known.kind === 'tool')
    return item.kind === 'tool' && !!known.toolUseId && known.toolUseId === item.toolUseId && known.status !== 'open' && known.status !== 'not_done';
  if (known.kind === 'user') return item.kind === 'user' && (!known.delivery || known.delivery === 'unanswered') && known.text === item.text;
  return item.kind === 'assistant' && known.text === item.text;
}

/**
 * Questions marked "Not sent" that the history does not have. One that the
 * history does have arrived after all: only its confirmation was lost. It is
 * found by its words, or, when a data rule changed the stored words, by the
 * number of questions; `mayHaveArrived` says for which ones that is possible.
 */
export function stillUnsent(
  known: readonly ThreadMessage[],
  thread: readonly ThreadMessage[],
  mayHaveArrived: (id: number) => boolean,
): ThreadMessage[] {
  const sent = (items: readonly ThreadMessage[]) =>
    items.flatMap((m) => (m.kind === 'user' && m.delivery !== 'failed' ? [m.text] : []));
  const surplus = sent(thread);
  let extra = surplus.length;
  for (const text of sent(known)) {
    extra -= 1;
    const at = surplus.indexOf(text);
    if (at !== -1) surplus.splice(at, 1);
  }
  const left = known.filter((item) => {
    if (item.kind !== 'user' || item.delivery !== 'failed') return false;
    const at = surplus.indexOf(item.text);
    if (at === -1) return true;
    surplus.splice(at, 1);
    extra -= 1;
    return false;
  });
  return left.filter((item) => {
    if (extra <= 0 || !mayHaveArrived(item.id)) return true;
    extra -= 1;
    return false;
  });
}

/** For a turn that is over: marks the last question when no answer follows it. */
export function markUnanswered(thread: ThreadMessage[]): ThreadMessage[] {
  const last = thread.filter((m) => m.kind !== 'tool').at(-1);
  if (last?.kind !== 'user' || last.delivery) return thread;
  return thread.map((m) => (m === last ? { ...last, delivery: 'unanswered' as const } : m));
}

/**
 * Whether an answer is being written: what Breeze says, else what the last row
 * shows. 'unknown' when the rows end in the middle of a turn: it may still run,
 * or it may have ended without an answer.
 */
export function turnOf({ session, messages, running }: SessionHistory): 'done' | 'running' | 'unknown' {
  if (typeof running === 'boolean') return running ? 'running' : 'done';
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
