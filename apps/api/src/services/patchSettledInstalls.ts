/**
 * Closes patch job devices whose install command is final but whose rows still
 * wait for it (#15406).
 *
 * Every door that ends an `install_patches` command closes the device's rows
 * itself (`patchJobFinalizer.ts`). This is the backstop for a command that ended
 * without that: a result recorded by a release whose HTTP route did not call the
 * finalizer, a result whose processing failed, a hook that failed after its
 * command was cancelled, or a device that moved to another organization while it
 * was installing. Nothing else revisits a final command, so its `queued` rows
 * would keep `devices_queued` above zero and the job `running` for good.
 *
 * It only records: no command is sent, no restart is evaluated and no alert is
 * raised (`recordOnly`), and the times written are those of the command. It goes
 * through the finalizer, whose compare-and-set makes a repeat a no-op.
 *
 * Not covered: a device with no install command left (removed by retention, or
 * with the device). Nothing says how such an install ended.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { deviceCommands } from '../db/schema';
import { NOT_RECEIVED_RESULT_STATUS } from './commandReconcile';
import { RESULT_PROCESSING_FAILED_RESULT_STATUS, SERVER_TIMEOUT_RESULT_STATUS } from './commandResultAcceptance';
import { RESULT_PROCESSING_FAILED_MESSAGE } from './commandResultProcessingFailure';
import { finalizePatchJobDevice, type PatchDeviceTerminal } from './patchJobFinalizer';
import { captureException } from './sentry';

/** How long a command must have been final. The doors close the rows with the command, so this is only slack. */
export const SETTLED_INSTALL_GRACE_MS = 60 * 60 * 1000;

/**
 * The same for a command whose result could not be processed: as long as the agent
 * keeps an unacknowledged result (`resultOutboxMaxAge`, agent result_outbox.go).
 * It may send it again until then, and that one also decides the restart.
 */
export const PARKED_INSTALL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** Devices per pass. The reaper runs every two minutes, so a backlog clears without a long transaction. */
export const SETTLED_INSTALL_BATCH = 200;

const FINAL_COMMAND_STATUSES = ['completed', 'failed', 'cancelled'] as const;

type SettledCommand = { status: string; result: unknown };

/** What the stored command says happened. A cancel keeps the reason stored on the command. */
export function terminalOfSettledCommand({ status, result }: SettledCommand): PatchDeviceTerminal {
  const stored = (result && typeof result === 'object' && !Array.isArray(result) ? result : {}) as Record<string, unknown>;
  const text = (key: string): string | null => (typeof stored[key] === 'string' ? stored[key] : null);

  if (status === 'cancelled') return { kind: 'cancelled', reason: text('reason') ?? 'cancelled' };
  if (status === 'failed' && stored.status === SERVER_TIMEOUT_RESULT_STATUS) {
    return { kind: stored.clock === 'delivery' ? 'expired' : 'timeout', message: text('error') ?? 'Command timed out' };
  }
  if (status === 'failed' && stored.status === NOT_RECEIVED_RESULT_STATUS) {
    return { kind: 'expired', message: text('error') ?? 'The device never received the command' };
  }
  // The row of a result that could not be processed is `failed` whatever the agent said.
  const parked = stored.status === RESULT_PROCESSING_FAILED_RESULT_STATUS;
  const completed = parked
    ? stored.agentStatus === 'completed'
    : status === 'completed';
  return {
    kind: 'result',
    commandResult: {
      status: completed ? 'completed' : 'failed',
      exitCode: typeof stored.exitCode === 'number' ? stored.exitCode : null,
      stdout: text('stdout'),
      stderr: text('stderr'),
      // A parked row without an agent error holds the server's message there: not the install's.
      error: parked && stored.error === RESULT_PROCESSING_FAILED_MESSAGE ? null : text('error'),
    },
  };
}

type Candidate = { jobId: string; deviceId: string; commandId: string };

/** Oldest first. The newest install of the job on the device decides, as in `findEarlierPatchInstall`. */
async function findSettledInstalls(now: Date, limit: number): Promise<Candidate[]> {
  const before = (ageMs: number) => new Date(now.getTime() - ageMs).toISOString();
  const rows = await db.execute(sql`
    SELECT w.job_id AS "jobId", w.device_id AS "deviceId", c.id AS "commandId"
      FROM (
        SELECT r.job_id, r.device_id, min(r.created_at) AS since
          FROM patch_job_results r
          JOIN patch_jobs j ON j.id = r.job_id AND j.status = 'running'
         WHERE r.status = 'queued'
         GROUP BY r.job_id, r.device_id
      ) w
      CROSS JOIN LATERAL (
        SELECT dc.id, dc.status, dc.result->>'status' AS result_status, COALESCE(dc.completed_at, dc.created_at) AS ended_at
          FROM device_commands dc
         WHERE dc.device_id = w.device_id
           AND dc.type = 'install_patches'
           AND dc.payload->>'patchJobId' = w.job_id::text
         ORDER BY dc.created_at DESC
         LIMIT 1
      ) c
     WHERE c.status IN ('completed', 'failed', 'cancelled')
       AND c.ended_at < CASE WHEN c.result_status = ${RESULT_PROCESSING_FAILED_RESULT_STATUS}
             THEN ${before(PARKED_INSTALL_GRACE_MS)}::timestamp
             ELSE ${before(SETTLED_INSTALL_GRACE_MS)}::timestamp END
     ORDER BY w.since
     LIMIT ${limit}
  `);
  return rows as unknown as Candidate[];
}

/**
 * One pass, inside the caller's system context. Returns how many devices it
 * closed. Each device is its own savepoint, so one failure costs no other.
 */
export async function closeSettledPatchInstalls(
  { now = new Date(), limit = SETTLED_INSTALL_BATCH }: { now?: Date; limit?: number } = {},
): Promise<number> {
  const candidates = await findSettledInstalls(now, limit);
  // Closing locks the job's row until this pass commits; one order for everyone who closes
  // several jobs in one transaction (`byPatchJob` in commandCancelPropagation.ts).
  candidates.sort((a, b) => (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0));

  let closed = 0;
  for (const { jobId, deviceId, commandId } of candidates) {
    try {
      const applied = await withDbTransaction(async () => {
        // The command first, as a result does. Skipped when locked: its result is being
        // recorded, and waiting for it with job rows held could deadlock.
        const [command] = await db
          .select({
            status: deviceCommands.status,
            result: deviceCommands.result,
            payload: deviceCommands.payload,
            completedAt: deviceCommands.completedAt,
          })
          .from(deviceCommands)
          .where(and(eq(deviceCommands.id, commandId), inArray(deviceCommands.status, [...FINAL_COMMAND_STATUSES])))
          .for('update', { skipLocked: true })
          .limit(1);
        if (!command) return false;
        const outcome = await finalizePatchJobDevice({
          patchJobId: jobId,
          deviceId,
          commandId,
          commandPayload: command.payload,
          terminal: terminalOfSettledCommand(command),
          completedAt: command.completedAt ?? now,
          source: { kind: 'deferred' },
          executor: db,
          recordOnly: true,
        });
        return outcome.applied;
      });
      if (!applied) continue;
      closed += 1;
      console.warn('[PatchSettledInstalls] closed a patch job device whose install command was already final', {
        patchJobId: jobId, deviceId, commandId,
      });
    } catch (err) {
      console.error(`[PatchSettledInstalls] could not close device ${deviceId} of patch job ${jobId} (command ${commandId}):`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }
  return closed;
}
