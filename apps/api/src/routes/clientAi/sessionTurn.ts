/**
 * AI for Office: the turn of a client session. Is one running, and how the
 * person ends it. Used by routes/clientAi/sessions.ts.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../../db';
import { aiSessions } from '../../db/schema';
import { noTurnInFlight } from '../../services/aiSessionExpiry';
import { captureException } from '../../services/sentry';
import { failPendingForSession } from '../../services/clientAiToolBridge';
import { streamingSessionManager, type ActiveSession } from '../../services/streamingSessionManager';
import { STOPPED_RESULT } from './stoppedChange';

/**
 * Is an answer being made? `true` and `false` are known, `null` is not.
 *
 * The turn lives in the memory of the API process that runs it, so only
 * "processing here" is proof that it runs. Every process shares one other sign:
 * a turn reserves budget when it starts and settles that when it ends
 * (noTurnInFlight). With nothing unsettled no turn runs anywhere. With something
 * unsettled and no turn here, another process may hold it, or the process that
 * held it is gone: then the answer is null, never a wrong `false`.
 *
 * Runs in the caller's DB context. Read it BEFORE the messages: the answer of a
 * turn that had ended by then is among messages read later.
 */
export async function readTurnRunning(session: { id: string; orgId: string }): Promise<boolean | null> {
  if (streamingSessionManager.get(session.id)?.state === 'processing') return true;
  // The shared condition goes in the WHERE: in the select list of a one-table
  // query Drizzle drops the table names, and its subquery would compare the
  // reservation with itself and always find none.
  const [settled] = await db
    .select({ id: aiSessions.id })
    .from(aiSessions)
    .where(and(eq(aiSessions.id, session.id), eq(aiSessions.orgId, session.orgId), noTurnInFlight()))
    .limit(1);
  return settled ? false : null;
}

/** The live session whose turn a stop would end, or undefined when none runs here. */
export function runningClientSession(sessionId: string): ActiveSession | undefined {
  const active = streamingSessionManager.get(sessionId);
  return active?.state === 'processing' ? active : undefined;
}

/**
 * The name of the turn that runs here, for a stop that must not end a later one:
 * every turn has a budget reservation of its own.
 */
export function runningTurnId(sessionId: string): string | undefined {
  return runningClientSession(sessionId)?.budgetReservationId;
}

/** How long a stop waits for the assistant to confirm. The request holds no database connection meanwhile. */
const INTERRUPT_WAIT_MS = 10_000;

/**
 * A stop in force on a live session: from the press until the next message
 * starts a turn (beginClientTurn) or the session goes away. It outlives the
 * manager's own `userInterrupted`, which is cleared as soon as the turn's result
 * is read, while a tool call of that turn can still be on its way.
 */
interface ActiveStop {
  /** The stopped turn has told its end; the manager may still be cleaning up. */
  ended: boolean;
  /** The assistant confirmed an interrupt of this turn. */
  confirmed: boolean;
  /** The interrupt under way; a second press waits for the same one. */
  interrupt: Promise<boolean> | null;
  release: () => void;
}
const stops = new WeakMap<ActiveSession, ActiveStop>();

/** True from the stop until the next message: no change of this session may reach the document. */
export function isClientTurnStopped(active: ActiveSession): boolean {
  return stops.has(active);
}

/** A new message took the turn slot: what it asks for is its own. Call it with the claim, before any await. */
export function beginClientTurn(active: ActiveSession): void {
  stops.get(active)?.release();
}

export type StopOutcome = 'stopped' | 'not_running' | 'failed';

/**
 * End the running turn of `active`. The change that waits for the person is
 * closed first: a parked tool call would otherwise hold the turn open, and the
 * add-in's answer to it would still be taken.
 */
export async function stopClientTurn(
  active: ActiveSession,
): Promise<{ outcome: StopOutcome; closedToolRequests: number }> {
  const sessionId = active.breezeSessionId;
  const stop = stops.get(active) ?? holdStop(active);
  if (stop.ended) return { outcome: 'not_running', closedToolRequests: 0 };

  const closedToolRequests = failPendingForSession(sessionId, STOPPED_RESULT);
  stop.interrupt ??= streamingSessionManager.interrupt(sessionId)
    .then(({ interrupted }) => interrupted)
    .finally(() => { stop.interrupt = null; });
  const confirmed = await within(stop.interrupt, INTERRUPT_WAIT_MS);

  if (confirmed === true) {
    stop.confirmed = true;
    return { outcome: 'stopped', closedToolRequests };
  }
  const stillRunning = !stop.ended && runningClientSession(sessionId) === active;
  if (confirmed === false) {
    // An earlier press was confirmed: the turn's end is still the person's stop,
    // not a failure (the manager drops that mark when an interrupt fails).
    if (stop.confirmed) active.userInterrupted = stillRunning;
    else stop.release();
  }
  return { outcome: stillRunning ? 'failed' : 'not_running', closedToolRequests };
}

/** `promise`, or undefined when it takes longer than `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Keep the stop in force. What was already on its way when it was pressed is
 * ended as it appears:
 *  - a change the assistant still asks for is closed (nobody will answer it, and
 *    GET /:id/events does not hand it to the pane);
 *  - an answer that only starts now is interrupted: a message the assistant had
 *    not begun when the interrupt reached it runs regardless of that interrupt.
 */
function holdStop(active: ActiveSession): ActiveStop {
  const id = `client-ai-stop:${crypto.randomUUID()}`;
  const events = active.eventBus.subscribe(id);
  const stop: ActiveStop = {
    ended: false,
    confirmed: false,
    interrupt: null,
    release: () => {
      if (stops.get(active) === stop) stops.delete(active);
      active.eventBus.unsubscribe(id);
    },
  };
  stops.set(active, stop);
  void (async () => {
    for await (const event of events) {
      if (stops.get(active) !== stop) return;
      if (event.type === 'done') stop.ended = true;
      else if (event.type === 'tool_request') failPendingForSession(active.breezeSessionId, STOPPED_RESULT);
      else if (event.type === 'message_start') {
        // Not through the manager: it refuses a session it already counts as idle.
        await active.query.interrupt().catch((err: unknown) => captureException(err));
      }
    }
    // The session went away. The stop stays: a pane that reads slowly may still
    // have a request of the stopped turn ahead of it.
  })();
  return stop;
}
