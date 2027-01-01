/**
 * AI for Office: the turn of a client session. Is one running, and how the
 * person ends it. Used by routes/clientAi/sessions.ts.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../../db';
import { aiSessions } from '../../db/schema';
import { noTurnInFlight } from '../../services/aiSessionExpiry';
import { failPendingForSession } from '../../services/clientAiToolBridge';
import { streamingSessionManager, type ActiveSession } from '../../services/streamingSessionManager';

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
 * Runs in the caller's DB context. Read it BEFORE the messages: after a
 * `false`, messages read later are complete.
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

export type StopOutcome = 'stopped' | 'not_running' | 'failed';

/**
 * End the running turn of `active`. The change that waits for the person is
 * closed first: a parked tool call would otherwise hold the turn open, and the
 * add-in could still have it applied.
 */
export async function stopClientTurn(
  active: ActiveSession,
): Promise<{ outcome: StopOutcome; closedToolRequests: number }> {
  const sessionId = active.breezeSessionId;
  // A second press while the first still ends the turn. Interrupting again
  // would be harmless, but if it failed it would mark the stop as not asked for.
  if (active.userInterrupted) {
    return { outcome: 'stopped', closedToolRequests: failPendingForSession(sessionId, 'stopped') };
  }

  const lateRequests = closeRequestsUntilTurnEnds(active);
  const closedToolRequests = failPendingForSession(sessionId, 'stopped');
  const { interrupted } = await streamingSessionManager.interrupt(sessionId);
  if (interrupted) return { outcome: 'stopped', closedToolRequests };

  lateRequests.cancel();
  const stillRunning = runningClientSession(sessionId) === active;
  return { outcome: stillRunning ? 'failed' : 'not_running', closedToolRequests };
}

/**
 * The assistant may ask for a change between the stop and the end of its turn
 * (the call was already on its way). Nobody will answer it, so it is closed as
 * it appears, until the turn ends or the session goes away. GET /:id/events
 * does not hand such a request to the pane.
 */
function closeRequestsUntilTurnEnds(active: ActiveSession): { cancel: () => void } {
  const id = `client-ai-stop:${crypto.randomUUID()}`;
  const events = active.eventBus.subscribe(id);
  void (async () => {
    try {
      for await (const event of events) {
        if (event.type === 'done') return;
        if (event.type === 'tool_request') failPendingForSession(active.breezeSessionId, 'stopped');
      }
    } finally {
      active.eventBus.unsubscribe(id);
    }
  })();
  return { cancel: () => active.eventBus.unsubscribe(id) };
}
