import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands, softwareComplianceStatus, softwareRemediationRequests } from '../db/schema';
import { CommandTypes } from './commandTypes';

/**
 * A compliance row says `pending` or `in_progress` while an uninstall is on its
 * way. When its job is gone and it left no command, nothing would ever settle
 * the row, and every later pass would read it as work in progress. The pass
 * looks for such rows and decides them again (jobs/softwareComplianceWorker.ts):
 *
 *  - the policy still orders the removal, and the wait cannot be older than
 *    LOST_UNINSTALL_MAX_AGE_HOURS: decided like any other violation, with every
 *    gate (arming, grace period, cooldown, attempts) read now;
 *  - it may be older: not sent, and reported as given up. A person can start
 *    it again;
 *  - only a person asked for it: their request is good for an hour
 *    (`software_remediation_requests.expires_at`); after that it is reported as
 *    failed.
 */
export const LOST_UNINSTALL_MAX_AGE_HOURS = 24;

export const LOST_UNINSTALL_MESSAGE =
  'The uninstall that was queued never reached the device and will not be sent. Start the removal again if it is still needed.';

const HOUR_MS = 3_600_000;
const CHUNK = 500;
/** The caller holds a transaction: the whole look at the queue takes no longer than this. */
const QUEUE_LOOK_MS = 5_000;

/**
 * Of the devices whose row waits for an uninstall of this policy, those that
 * nothing is on its way to. The rows are read before and after the queue: a job
 * that ended in between has committed its command, or settled the row, by the
 * second read. One statement each, because a job uses up its request, writes
 * its command and settles its row in one transaction. A device the queue does
 * not answer for in time is not lost: the next pass asks again.
 */
export async function findLostUninstalls(
  policyId: string,
  waitingDeviceIds: string[],
  isQueued: (deviceId: string) => Promise<boolean>,
  lookMs = QUEUE_LOOK_MS,
): Promise<Set<string>> {
  const waiting = await waitingForNothing(policyId, waitingDeviceIds);
  if (waiting.length === 0) return new Set();
  const unqueued: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  const outOfTime = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the queue did not answer within ${lookMs} ms`)), lookMs);
  });
  outOfTime.catch(() => {});
  try {
    for (const deviceId of waiting) {
      if (!await Promise.race([isQueued(deviceId), outOfTime])) unqueued.push(deviceId);
    }
  } catch (error) {
    console.warn(`[SoftwareUninstallRecovery] Not every waiting uninstall of policy ${policyId} was looked up; the next pass asks again:`, error instanceof Error ? error.message : error);
  } finally {
    clearTimeout(timer);
  }
  return new Set(await waitingForNothing(policyId, unqueued));
}

/**
 * When the last uninstall of the policy was sent to each of these devices, for
 * a device whose row stamp (`last_remediation_attempt`) is of a later moment at
 * which nothing was tried. Two write such a stamp:
 *
 *  - a result (routes/agents/helpers.ts), in the transaction that ends its
 *    command; also that of a person's removal that names the policy;
 *  - "remediate now", right after it wrote its request. Its job may never run.
 *
 * An automatic job dispatches no sooner than a minute after a stamp, the
 * shortest cooldown, so its own stamp is not taken for one of these. A device
 * that is not in the answer has the stamp of an attempt, also of one that failed
 * before it left a command, or no command that would tell more.
 */
export async function lastUninstallSentBeforeStamp(policyId: string, deviceIds: string[]): Promise<Map<string, Date>> {
  const sent = new Map<string, Date>();
  const ownCommand = sql`${deviceCommands.payload}->>'complianceStatusId' = ${softwareComplianceStatus.id}::text`;
  const stamp = softwareComplianceStatus.lastRemediationAttempt;
  for (let n = 0; n < deviceIds.length; n += CHUNK) {
    const rows = await db
      .select({
        deviceId: deviceCommands.deviceId,
        sentAt: sql<Date | null>`max(${deviceCommands.createdAt}) FILTER (WHERE ${ownCommand})`.mapWith(deviceCommands.createdAt),
      })
      .from(deviceCommands)
      .innerJoin(softwareComplianceStatus, and(
        eq(softwareComplianceStatus.policyId, policyId),
        eq(softwareComplianceStatus.deviceId, deviceCommands.deviceId),
      ))
      .where(and(
        inArray(deviceCommands.deviceId, deviceIds.slice(n, n + CHUNK)),
        eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
        sql`(${ownCommand} OR ${deviceCommands.payload}->>'policyId' = ${policyId})`,
      ))
      .groupBy(deviceCommands.deviceId, softwareComplianceStatus.id)
      .having(sql`bool_or(${deviceCommands.completedAt} BETWEEN ${stamp} - interval '1 minute' AND ${stamp})
        OR EXISTS (SELECT 1 FROM ${softwareRemediationRequests} WHERE ${softwareRemediationRequests.policyId} = ${softwareComplianceStatus.policyId}
          AND ${softwareRemediationRequests.deviceId} = ${softwareComplianceStatus.deviceId}
          AND ${softwareRemediationRequests.createdAt} AT TIME ZONE 'UTC' BETWEEN ${stamp} - interval '1 minute' AND ${stamp})`);
    for (const row of rows) if (row.sentAt) sent.set(row.deviceId, row.sentAt);
  }
  return sent;
}

/** Devices whose row still waits, with no uninstall underway that settles the row and no request that is still good. */
async function waitingForNothing(policyId: string, deviceIds: string[]): Promise<string[]> {
  const found: string[] = [];
  for (let n = 0; n < deviceIds.length; n += CHUNK) {
    const rows = await db
      .select({ deviceId: softwareComplianceStatus.deviceId })
      .from(softwareComplianceStatus)
      .where(and(
        eq(softwareComplianceStatus.policyId, policyId),
        inArray(softwareComplianceStatus.deviceId, deviceIds.slice(n, n + CHUNK)),
        inArray(softwareComplianceStatus.remediationStatus, ['pending', 'in_progress']),
        sql`NOT EXISTS (SELECT 1 FROM ${deviceCommands} WHERE ${and(
          eq(deviceCommands.deviceId, softwareComplianceStatus.deviceId),
          eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
          inArray(deviceCommands.status, ['pending', 'sent']),
          sql`${deviceCommands.payload}->>'complianceStatusId' = ${softwareComplianceStatus.id}::text`,
        )})`,
        sql`NOT EXISTS (SELECT 1 FROM ${softwareRemediationRequests} WHERE ${and(
          eq(softwareRemediationRequests.policyId, softwareComplianceStatus.policyId),
          eq(softwareRemediationRequests.deviceId, softwareComplianceStatus.deviceId),
          isNull(softwareRemediationRequests.consumedAt),
          gt(softwareRemediationRequests.expiresAt, sql`now()`),
        )})`,
      ));
    found.push(...rows.map((row) => row.deviceId));
  }
  return found;
}

/**
 * Whether a lost automatic uninstall is recent enough to be decided again. The
 * row does not say when it was queued. It cannot have been queued before the
 * grace period of its earliest violation was over, nor before the cooldown of
 * the last attempt was. And a policy that has just been armed owes the removal
 * only since then, however long ago the title was found; nothing records when
 * that was, so its last save counts. (Any save does: every gate is read again
 * before something is sent.) Counted from the latest of the three.
 */
export function lostUninstallIsRecent(input: {
  earliestDetectedAt: Date | null;
  gracePeriodHours: number;
  lastAttemptAt: Date | null;
  cooldownMinutes: number;
  policySavedAt: Date;
  now: Date;
}): boolean {
  const queuedAfter = Math.max(
    input.earliestDetectedAt ? input.earliestDetectedAt.getTime() + input.gracePeriodHours * HOUR_MS : 0,
    input.lastAttemptAt ? input.lastAttemptAt.getTime() + input.cooldownMinutes * 60_000 : 0,
    input.policySavedAt.getTime(),
  );
  return input.now.getTime() - queuedAfter <= LOST_UNINSTALL_MAX_AGE_HOURS * HOUR_MS;
}
