import { and, asc, eq, inArray, isNull, lt, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { recoveryMediaArtifacts } from '../db/schema';
import { RECOVERY_MEDIA_BUILD_STALE_MS, RECOVERY_MEDIA_REQUEST_MAX_AGE_MS, recoveryMediaRequestedAt } from '../services/recoveryMediaService';
import { offerAfterCommit } from './offerEach';

/** A request this young still has the job its route queued. */
const SWEEP_MIN_AGE_MS = 2 * 60_000;
const SWEEP_LIMIT = 200;

export const RECOVERY_MEDIA_TOO_LATE_MESSAGE = 'The recovery media was not built within 24 hours. Request it again.';
export const RECOVERY_MEDIA_REFUSED_MESSAGE = 'The recovery media was not built: the person who asked for it may no longer do so. Request it again.';

async function endAsFailed(where: SQL | undefined, error: string): Promise<number> {
  const ended = await db.update(recoveryMediaArtifacts).set({
    status: 'failed',
    completedAt: new Date(),
    metadata: sql`coalesce(${recoveryMediaArtifacts.metadata}, '{}'::jsonb) || jsonb_build_object('error', ${error}::text)`,
  }).where(where).returning({ id: recoveryMediaArtifacts.id });
  return ended.length;
}

/**
 * Recovery media whose job was lost, or whose worker died while it built, is
 * offered to the queue again. What was refused, or waited for more than a day,
 * ends as failed with the reason, so that asking again starts a new build.
 *
 * Runs in the stale command reaper's tick. Returns how many requests it ended.
 */
export async function sweepRecoveryMedia(now = new Date()): Promise<number> {
  const buildLost = and(
    eq(recoveryMediaArtifacts.status, 'building'),
    or(
      isNull(recoveryMediaArtifacts.authorizationCheckedAt),
      lt(recoveryMediaArtifacts.authorizationCheckedAt, new Date(now.getTime() - RECOVERY_MEDIA_BUILD_STALE_MS)),
    ),
  );
  const notMoving = or(eq(recoveryMediaArtifacts.status, 'pending'), buildLost);
  // `building` too: a refusal at the takeover of a build whose worker died. The
  // refusal moved the claim time, so that worker can write no outcome any more.
  const refused = await endAsFailed(and(
    inArray(recoveryMediaArtifacts.status, ['pending', 'building']),
    inArray(recoveryMediaArtifacts.authorizationState, ['denied', 'quarantined_authorization_unknown']),
  ), RECOVERY_MEDIA_REFUSED_MESSAGE);
  const late = await endAsFailed(and(
    notMoving,
    sql`${recoveryMediaRequestedAt()} < ${new Date(now.getTime() - RECOVERY_MEDIA_REQUEST_MAX_AGE_MS).toISOString()}::timestamptz`,
  ), RECOVERY_MEDIA_TOO_LATE_MESSAGE);

  const waiting = await db.select({ id: recoveryMediaArtifacts.id }).from(recoveryMediaArtifacts).where(and(
    notMoving,
    notInArray(recoveryMediaArtifacts.authorizationState, ['denied', 'quarantined_authorization_unknown']),
    sql`${recoveryMediaRequestedAt()} < ${new Date(now.getTime() - SWEEP_MIN_AGE_MS).toISOString()}::timestamptz`,
  )).orderBy(asc(recoveryMediaArtifacts.createdAt)).limit(SWEEP_LIMIT);
  if (waiting.length > 0) {
    const { enqueueRecoveryMediaBuild } = await import('./recoveryMediaWorker');
    offerAfterCommit('RecoveryMediaSweep', waiting, ({ id }) => enqueueRecoveryMediaBuild(id));
  }
  return refused + late;
}
