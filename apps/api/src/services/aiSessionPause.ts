/**
 * #11990 W01: Pause, stored. `ai_sessions.paused_at` is set while a person has
 * paused card-free approvals in a chat, so the pause outlives the in-memory
 * session: the web chat rebuilds that session on every message, and a restart
 * or a failover starts another process.
 *
 * Fail closed. When the stored state cannot be read, or an answer could be out
 * of date, the session is treated as paused: it asks at every step, and no
 * card-free path is open.
 */
import { and, eq } from 'drizzle-orm';
import { db, withSystemDbAccessContextIsolated } from '../db';
import { aiSessions } from '../db/schema';
import { captureException } from './sentry';

export type StoredPause = 'paused' | 'running' | 'unknown';

/** The two fields of an `ActiveSession` a pause lives in. */
export interface PausableSession {
  isPaused: boolean;
  /** Paused only because the stored state could not be read; nobody pressed Pause. */
  pauseStateUnknown?: boolean;
}

/** Counts the pauses and resumes made in this process; see `readStoredPause`. */
let madeHere = 0;
const MAX_READS = 3;

/**
 * The stored pause of a session. Never throws.
 *
 * A pause can commit while this reads the row before it. The pause route then
 * marks whatever session is live, which a session still being built is not
 * yet. So a read that a save in this process overlapped is repeated: apply the
 * answer with no `await` in between and one of the two always sees the pause.
 */
export async function readStoredPause(sessionId: string): Promise<StoredPause> {
  try {
    for (let read = 0; read < MAX_READS; read++) {
      const before = madeHere;
      const [row] = await withSystemDbAccessContextIsolated(async () => db
        .select({ pausedAt: aiSessions.pausedAt })
        .from(aiSessions)
        .where(eq(aiSessions.id, sessionId))
        .limit(1));
      if (madeHere !== before) continue;
      if (!row) break;
      return row.pausedAt ? 'paused' : 'running';
    }
    console.error('[AI] Stored pause has no usable answer; treating the chat as paused:', sessionId);
  } catch (err) {
    captureException(err);
    console.error('[AI] Failed to read the stored pause; treating the chat as paused:', sessionId, err);
  }
  return 'unknown';
}

/** Saves a pause or a resume in the caller's own database context. Throws when it was not saved. */
export async function storePause(sessionId: string, orgId: string, paused: boolean): Promise<void> {
  const rows = await db
    .update(aiSessions)
    .set({ pausedAt: paused ? new Date() : null })
    .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.orgId, orgId)))
    .returning({ id: aiSessions.id });
  if (rows.length === 0) throw new Error(`Pause state not saved for AI session ${sessionId}`);
}

/**
 * A person's own pause or resume, on the live sessions it applies to. Call it
 * after the save has committed; a pause may be called before the save too.
 */
export function setLivePause(sessions: Iterable<PausableSession>, paused: boolean): void {
  madeHere += 1;
  for (const session of sessions) {
    session.isPaused = paused;
    session.pauseStateUnknown = false;
  }
}

/**
 * The stored state onto a live session. It pauses one, and lifts only the
 * pause it set itself for an unreadable state. A pause a person set is lifted
 * by their resume alone: the live session can be paused a moment before its
 * row says so.
 */
export function applyStoredPause(session: PausableSession, stored: StoredPause): void {
  if (stored === 'paused') {
    session.isPaused = true;
    session.pauseStateUnknown = false;
  } else if (stored === 'unknown') {
    if (!session.isPaused) session.pauseStateUnknown = true;
    session.isPaused = true;
  } else if (session.pauseStateUnknown) {
    session.isPaused = false;
    session.pauseStateUnknown = false;
  }
}
