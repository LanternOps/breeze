import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { auditLogs, remoteSessions } from '../db/schema';
import { markRequestAuditWritten } from './auditRequestTracking';
import { captureException } from './sentry';

/**
 * Sound from the device in a remote-desktop session, switched on or off.
 *
 * The agent reports each switch as its own command result with the id
 * `desk-audio-<sessionId>-<segmentId>-<n>` (the `desk-clipsum-` precedent,
 * desktopClipboardAudit.ts). A segment is one agent Session; one server
 * session can span several (WebRTC reconnect, Retry, session switch). `n`
 * counts the reports inside a segment, from 1. Never any sound.
 */
export const desktopAudioReportSchema = z.object({
  segmentId: z.string().regex(/^[0-9a-f]{16,64}$/),
  n: z.number().int().min(1).max(10_000),
  enabled: z.boolean(),
}).strict();

export type DesktopAudioReport = z.infer<typeof desktopAudioReportSchema>;

export const DESKTOP_AUDIO_ENABLED_ACTION = 'session_audio_enabled';
export const DESKTOP_AUDIO_DISABLED_ACTION = 'session_audio_disabled';
export type DesktopAudioAction = typeof DESKTOP_AUDIO_ENABLED_ACTION | typeof DESKTOP_AUDIO_DISABLED_ACTION;

/**
 * Most rows one remote session can produce, so a reporter cannot write without
 * bound. One row more is kept free for a `disabled`: see decideAudioReport.
 */
export const MAX_AUDIO_ROWS_PER_SESSION = 60;

/** What identifies a recorded report; `n` as JSONB text. */
export interface RecordedAudioReport {
  segmentId: string | null;
  n: string | null;
}

/**
 * What to do with a report, given the session's existing rows.
 *
 * Audit rows cannot be changed later, so the limit must not leave a session
 * whose last row says that sound is on. Past the limit the first `disabled` is
 * therefore still written, as the session's final row (`write_last`), and
 * nothing after it.
 *
 * Reports are not processed one at a time, so two that arrive together can be
 * written in either order. `n` in the row's details is the order they happened.
 */
export function decideAudioReport(
  existing: RecordedAudioReport[],
  report: DesktopAudioReport,
): 'write' | 'write_last' | 'duplicate' | 'limit' {
  if (existing.some((row) => row.segmentId === report.segmentId && row.n === String(report.n))) return 'duplicate';
  if (existing.length < MAX_AUDIO_ROWS_PER_SESSION) return 'write';
  if (existing.length === MAX_AUDIO_ROWS_PER_SESSION && !report.enabled) return 'write_last';
  return 'limit';
}

type DesktopAudioAuditDetails = {
  sessionId: string;
  segmentId: string;
  n: number;
  sessionOwnerId: string;
  deviceId: string;
  reportedBy: 'authenticated_agent';
};

export interface DesktopAudioAuditDeps {
  /** The session, only if it ran on this device. */
  findSession(sessionId: string, deviceId: string): Promise<{ orgId: string; userId: string } | null>;
  /**
   * Inserts the row unless decideAudioReport refuses it, atomically: two
   * copies of one report can be in flight at once (WS messages are not
   * processed one at a time).
   */
  writeAuditOnce(
    actorId: string,
    orgId: string,
    action: DesktopAudioAction,
    details: DesktopAudioAuditDetails,
  ): Promise<'recorded' | 'duplicate' | 'limit'>;
}

export type DesktopAudioAuditOutcome = 'recorded' | 'unknown_session' | 'duplicate' | 'limit';

export async function recordDesktopAudioReport(
  input: { sessionId: string; deviceId: string; audio: DesktopAudioReport },
  deps: DesktopAudioAuditDeps = defaultDeps,
): Promise<DesktopAudioAuditOutcome> {
  const { sessionId, deviceId, audio } = input;
  // Bound to the reporting device: an agent cannot write audit rows about
  // another device's sessions.
  const session = await deps.findSession(sessionId, deviceId);
  if (!session) return 'unknown_session';

  return deps.writeAuditOnce(
    deviceId,
    session.orgId,
    audio.enabled ? DESKTOP_AUDIO_ENABLED_ACTION : DESKTOP_AUDIO_DISABLED_ACTION,
    {
      sessionId,
      segmentId: audio.segmentId,
      n: audio.n,
      sessionOwnerId: session.userId,
      deviceId,
      reportedBy: 'authenticated_agent',
    },
  );
}

/**
 * The agent WebSocket's entry point: `result` has passed
 * desktopCommandResultSchema. Never throws; a report that is not recorded is
 * logged, and a failed write also goes to error tracking.
 */
export async function handleDesktopAudioReport(
  commandId: string,
  deviceId: string,
  result: Record<string, unknown> | undefined,
  deps: DesktopAudioAuditDeps = defaultDeps,
): Promise<void> {
  const session = z.string().uuid().safeParse(result?.sessionId);
  const audio = desktopAudioReportSchema.safeParse(result?.audio);
  if (
    result?.event !== 'session_audio' ||
    !session.success ||
    !audio.success ||
    commandId !== `desk-audio-${session.data}-${audio.data.segmentId}-${audio.data.n}`
  ) {
    console.warn(`[DesktopAudioAudit] Ignoring a sound report from device ${deviceId}: its command id and result do not match`);
    return;
  }
  const sessionId = session.data;
  try {
    const outcome = await recordDesktopAudioReport({ sessionId, deviceId, audio: audio.data }, deps);
    if (outcome === 'unknown_session') {
      console.warn(`[DesktopAudioAudit] Sound report for session ${sessionId} names no session on this device; not recorded`);
    } else if (outcome === 'limit') {
      console.warn(`[DesktopAudioAudit] Session ${sessionId} is at its limit of sound entries; not recorded`);
    }
  } catch (err) {
    // The audit row is lost: report it, not just to stdout.
    console.error(`[DesktopAudioAudit] Failed to record a sound report for session ${sessionId}:`, err);
    captureException(err);
  }
}

const defaultDeps: DesktopAudioAuditDeps = {
  async findSession(sessionId, deviceId) {
    const rows = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({ orgId: remoteSessions.orgId, userId: remoteSessions.userId })
          .from(remoteSessions)
          .where(and(eq(remoteSessions.id, sessionId), eq(remoteSessions.deviceId, deviceId)))
          .limit(1),
      ),
    );
    return rows[0] ?? null;
  },
  async writeAuditOnce(actorId, orgId, action, details) {
    // Same shape as logSessionAudit's rows, written in one system-scope
    // transaction serialized per session so a duplicate report finds the row.
    return runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'session-audio:' + details.sessionId}, 0))`);
          const existing = await tx
            .select({
              segmentId: sql<string | null>`${auditLogs.details}->>'segmentId'`,
              n: sql<string | null>`${auditLogs.details}->>'n'`,
            })
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.resourceType, 'remote_session'),
                eq(auditLogs.resourceId, details.sessionId),
                inArray(auditLogs.action, [DESKTOP_AUDIO_ENABLED_ACTION, DESKTOP_AUDIO_DISABLED_ACTION]),
              ),
            )
            .limit(MAX_AUDIO_ROWS_PER_SESSION + 1);
          const decision = decideAudioReport(existing, {
            segmentId: details.segmentId,
            n: details.n,
            enabled: action === DESKTOP_AUDIO_ENABLED_ACTION,
          });
          if (decision === 'duplicate' || decision === 'limit') return decision;
          await tx.insert(auditLogs).values({
            orgId,
            actorType: 'agent',
            actorId,
            action,
            resourceType: 'remote_session',
            resourceId: details.sessionId,
            details: decision === 'write_last' ? { ...details, rowLimitReached: true } : details,
            result: 'success',
          });
          // No-op on the agent WS path (no request scope); keeps the generic
          // request-audit fallback from adding a second row on a request path.
          markRequestAuditWritten();
          return 'recorded';
        }),
      ),
    );
  },
};
