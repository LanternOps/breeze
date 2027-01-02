import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands, devices, patchJobs } from '../db/schema';

/**
 * How many installs of patches run at one site at the same time. They share the
 * site's internet line. Counted from the install commands in Postgres, so it
 * holds for every worker process, and for installs that no patch run sent (they
 * take a place, but never wait for one).
 */
export const PATCH_INSTALLS_PER_SITE = 10;

/**
 * The longest a run goes on starting installs, from its own start: one night. A
 * run at 22:00 starts none after 04:00, one at 02:00 none after 08:00. With
 * installs of 20 minutes that is 180 devices at one site.
 */
export const PATCH_RUN_LONGEST_MS = 6 * 60 * 60 * 1000;

/**
 * The install of a device that was there when it was sent took its place with the
 * command. The device has it within a heartbeat or two. After this time the
 * place is free again, and the command needs a new one when it is claimed.
 */
const PLACE_KEPT_MINUTES = 5;

/**
 * On the command of an install that took its place when it was written. Only the
 * server reads it, like `patchJobId`.
 */
export const SITE_PLACE_KEY = 'sitePlace';

/** The command was sent just now, for a place that was taken with it. */
const keepsItsPlace = (): SQL => sql`(${deviceCommands.payload}->>${SITE_PLACE_KEY} = 'true'
  AND ${deviceCommands.createdAt} > now() - ${PLACE_KEPT_MINUTES} * interval '1 minute')`;

/**
 * An install that takes a place at its device's site: the device has it, or is
 * about to get it. One that waits for an offline device takes none. The place is
 * free as soon as the command is final: with the answer, or when the stale
 * command reaper ends it.
 */
export const installTakesPlace = (): SQL => sql`(${deviceCommands.type} = 'install_patches'
  AND ${deviceCommands.status} IN ('pending', 'sent')
  AND (${deviceCommands.status} = 'sent' OR ${keepsItsPlace()}))`;

const siteLock = (siteId: string): SQL => sql`hashtextextended(${`patch-site-installs:${siteId}`}, 0)`;

/** The caller holds the site's lock. */
async function placeIsFree(siteId: string, exceptCommandId?: string): Promise<boolean> {
  const [row] = await db
    .select({ taken: sql<number>`count(*)::int` })
    .from(deviceCommands)
    .innerJoin(devices, eq(devices.id, deviceCommands.deviceId))
    .where(and(
      eq(devices.siteId, siteId),
      // Named beside the condition below for the index on open commands.
      inArray(deviceCommands.status, ['pending', 'sent']),
      installTakesPlace(),
      exceptCommandId ? ne(deviceCommands.id, exceptCommandId) : undefined,
    ));
  return (row?.taken ?? 0) < PATCH_INSTALLS_PER_SITE;
}

/**
 * Takes a place for an install that the caller writes in the same transaction,
 * with {@link SITE_PLACE_KEY} on its command. One at a time per site, until that
 * transaction ends: the next caller counts the command. Taken after every other
 * lock of a device's preparation, and nothing that holds it waits for one of them.
 */
export async function takeInstallPlace(siteId: string): Promise<boolean> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(${siteLock(siteId)})`);
  return placeIsFree(siteId);
}

/**
 * Asked when a device claims an install of a run: whether its site has a place
 * for it. An install that was sent a moment ago has its place already; one that
 * waited, for an offline device or for the end of a maintenance window, takes
 * one now. The claim holds row locks, so it never waits for the site's lock: it
 * asks again with the next heartbeat. The lock is kept until the claim commits.
 */
export async function installHasPlaceAtClaim(commandId: string): Promise<boolean> {
  const [command] = await db
    .select({ siteId: devices.siteId, hasPlace: sql<boolean>`${installTakesPlace()}` })
    .from(deviceCommands)
    .innerJoin(devices, eq(devices.id, deviceCommands.deviceId))
    .where(eq(deviceCommands.id, commandId))
    .limit(1);
  // Not visible here: the claim itself decides about such a command.
  if (!command || command.hasPlace) return true;
  const [lock] = [...await db.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(${siteLock(command.siteId)}) AS locked`,
  )];
  return lock?.locked === true && placeIsFree(command.siteId, commandId);
}

/** `targets.scheduleNextOccurrenceAt`, stamped by the scheduler, or null. */
export function nextOccurrenceFromTargets(targets: unknown): Date | null {
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) return null;
  const raw = (targets as { scheduleNextOccurrenceAt?: unknown }).scheduleNextOccurrenceAt;
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * When a run stops starting installs: after {@link PATCH_RUN_LONGEST_MS}, or when
 * the next run of its schedule is due. An install already under way goes on, and
 * the run stays open for its result, as it does for a device that is offline.
 */
export function patchRunEndsAt(
  run: Pick<typeof patchJobs.$inferSelect, 'startedAt' | 'scheduledAt' | 'createdAt' | 'targets'>,
): Date {
  const startedAt = new Date(run.startedAt ?? run.scheduledAt ?? run.createdAt).getTime();
  const next = nextOccurrenceFromTargets(run.targets)?.getTime();
  const longest = startedAt + PATCH_RUN_LONGEST_MS;
  return new Date(next !== undefined && next > startedAt ? Math.min(longest, next) : longest);
}
