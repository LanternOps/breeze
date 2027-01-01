/**
 * The start of the devices of a `policy_window` deployment (§2.3 of the spec):
 * one transaction that decides under its locks which devices may start now and
 * queues their installs. The scheduler's step (jobs/policyWindowStarts.ts) finds
 * the candidates and calls it; what the step read before is only a hint.
 *
 * Locks, in the order of every path: deployment, devices, result rows by id,
 * commands. The start waits for the deployment alone, and holds nothing then.
 * The organization, the person who made the deployment, the devices and the rows
 * are taken with skip, before the insert of a command needs them: what somebody
 * else holds is left for a later check. So no circle of waits can go through it.
 *
 * The fan-out asks some things on a second connection while the start holds its
 * locks. Those are reads, which wait for no row lock, and the audit of a refusal
 * by partner trust, whose foreign key takes a key share on the organization. That
 * goes together with the share lock here. The restore point is written in the
 * start's own transaction, the audit of a command after the commit.
 *
 * Every comparison of times here uses the clock of the database.
 */
import { and, asc, eq, isNotNull, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, withSystemDbAccessContext } from '../db';
import { tightenLockTimeout } from '../db/lockTimeout';
import {
  deploymentResults, deviceCommands, devices, organizations, softwareCatalog, softwareDeployments, softwareInstallMethods, softwareVersions, users,
} from '../db/schema';
import { readDeviceWindows, type DeviceWindow } from './deviceWindows';
import {
  dependencyFingerprintError, fingerprintSoftwareInstallMethodDependency, fingerprintSoftwareVersionDependency,
} from './softwareDependencyIdentity';
import {
  buildAndDispatchSoftwareInstalls, type BuildAndDispatchSoftwareInstallsInput, type SoftwareInstallFanoutResult,
} from './softwareDeployment';
import { earliestSafeStart } from './softwareDeploymentLifecycle';
import { isPolicyWindowScheduleType } from './softwareDeploymentScheduleTypes';
import { attemptOf } from './softwareDeploymentWaiting';
import { isOneOf, lockInstallRowsWhere, type InstallRow } from './softwareInstallRowLock';

const MINUTE = 60_000;
/** A start needs this much left, in the window and until the end of the wait. */
export const MIN_TIME_LEFT_MS = 15 * MINUTE;
/** An install is handed over at the latest this long before the open part ends. */
const DEADLINE_BEFORE_END_MS = 5 * MINUTE;
/** After an error, while the organization is being merged, and while somebody holds the person who made the deployment. */
const CHECK_AFTER_ERROR_MINUTES = 5;
const DEPLOYMENT_LOCK_WAIT_MS = 3000;
/** The last limit of the sweep (`LAST_LIMIT_MS` in jobs/policyWindowRowSweep.ts): what it ends has no known outcome. */
const SWEEP_LAST_LIMIT_MS = 24 * 60 * MINUTE;

/** A row as the scheduler read it. The times are text: a JavaScript date drops the microseconds that the guard compares. */
export interface DueRow {
  id: string;
  deploymentId: string;
  deviceId: string;
  attempt: number;
  nextCheck: string;
  waitUntil: string;
}

/** What the windows of a device say at one moment. */
export type WindowFinding =
  /** Open, with enough time left. */
  | { found: 'open'; opensAt: Date; closesAt: Date }
  /** The next opening; a window with less time left counts as over. */
  | { found: 'later'; opensAt: Date; closesAt: Date }
  /** A policy gives the device a window, but no opening is in reach. */
  | { found: 'out_of_reach' }
  /** No policy gives the device a window. */
  | { found: 'none' };

export function findingOf(window: DeviceWindow | null, now: Date): WindowFinding {
  if (window === null) return { found: 'none' };
  if (window.open && window.open.closesAt.getTime() - now.getTime() >= MIN_TIME_LEFT_MS) return { found: 'open', ...window.open };
  return window.next ? { found: 'later', ...window.next } : { found: 'out_of_reach' };
}

export const windowDeadline = (closesAt: Date, waitUntil: Date): Date =>
  new Date(Math.min(closesAt.getTime() - DEADLINE_BEFORE_END_MS, waitUntil.getTime()));

/** Why a device has no window to install in: one that waits, or one that failed for that. Null: it has one, or was not looked up yet. */
export type WindowReason = 'none' | 'opens_too_late' | 'earlier_install_may_run';

/**
 * Reads the reason from what {@link setNextChecks} stored:
 * - never looked up: `window_opens_at` and `window_closes_at` are both empty;
 * - no window: only `window_opens_at` is empty. `window_closes_at` is then the
 *   time of the check, and never a date to show;
 * - opens too late: `window_opens_at` is after `window_wait_until`. Without a
 *   `window_closes_at` it is a mark, and never a date to show.
 * A retry empties both, so the device counts as not looked up until its next
 * check, within a minute.
 *
 * The end of a row keeps both too, so they also answer for a row that failed
 * because no window came ({@link endedWithoutWindow}). `dispatchedAt` and
 * `completedAt` are for that, and any caller that can hold such a row gives them.
 *
 * `command` is the one that the row names, null when it is gone.
 */
export function windowReasonOf(
  row: Pick<InstallRow, 'status' | 'deviceCommandId' | 'windowNextCheckAt' | 'windowWaitUntil'>
    & { windowOpensAt: Date | null; windowClosesAt: Date | null; dispatchedAt?: Date | null; completedAt?: Date | null },
  command: Parameters<typeof earliestSafeStart>[1],
  now: Date,
): WindowReason | null {
  if (row.windowWaitUntil === null) return null;
  if (row.status === 'failed') {
    if (!endedWithoutWindow(row.windowWaitUntil, row.dispatchedAt, row.completedAt)) return null;
    // Never looked up is `none` here: its text says that no window reached the device.
    if (row.windowOpensAt === null) return 'none';
    return row.windowOpensAt > row.windowWaitUntil ? 'opens_too_late' : null;
  }
  if (row.status !== 'pending' || row.windowNextCheckAt === null) return null;
  if (row.windowOpensAt === null) return row.windowClosesAt === null ? null : 'none';
  if (row.windowOpensAt > row.windowWaitUntil) return 'opens_too_late';
  const safe = earliestSafeStart(row, command);
  const isOpen = row.windowOpensAt <= now && row.windowClosesAt !== null && row.windowClosesAt > now;
  return isOpen && safe !== null && safe > now ? 'earlier_install_may_run' : null;
}

/**
 * A row that failed because its wait was over (`endOfWait`), and with no install
 * queued for it. Every other failure comes before the end of the wait, except the
 * last limit of the sweep, a day after it: that one says "unknown".
 */
function endedWithoutWindow(waitUntil: Date, dispatchedAt: Date | null | undefined, completedAt: Date | null | undefined): boolean {
  if (dispatchedAt || !completedAt) return false;
  const after = completedAt.getTime() - waitUntil.getTime();
  return after >= 0 && after < SWEEP_LAST_LIMIT_MS;
}

// ── Rows that wait ──────────────────────────────────────────────────────────

type LockedRow = Awaited<ReturnType<typeof lockInstallRowsWhere>>[number];

/** Locks those of these rows that still are what the scheduler read, and that nobody else holds. */
export function lockDueRows(rows: readonly DueRow[]): Promise<LockedRow[]> {
  const read = JSON.stringify(rows.map(({ id, attempt, nextCheck, waitUntil }) => ({ id, attempt, next_check: nextCheck, wait_until: waitUntil })));
  return lockInstallRowsWhere(db, and(
    isOneOf(deploymentResults.id, rows.map(({ id }) => id)),
    eq(deploymentResults.status, 'pending'),
    sql`EXISTS (
      SELECT 1 FROM jsonb_to_recordset(${read}::jsonb) AS seen(id uuid, attempt int, next_check timestamptz, wait_until timestamptz)
      WHERE seen.id = ${deploymentResults.id} AND seen.attempt = ${deploymentResults.retryCount}
        AND seen.next_check = ${deploymentResults.windowNextCheckAt} AND seen.wait_until = ${deploymentResults.windowWaitUntil})`,
  ), { skipLocked: true });
}

export interface NextCheck {
  id: string;
  finding: WindowFinding;
  /**
   * Only with an open window: nothing may start before. The next check is then, or at the end of that
   * window when that is earlier, to find the next opening. Both can be more than 15 minutes away.
   */
  notBefore?: Date;
}

/**
 * Writes the window and the next check of these locked rows. The next check is
 * the earliest of the next opening, 10 to 15 minutes from now (for a row with
 * `notBefore` see there), and the end of the wait, and never in the past. Only
 * this function says in the two window columns of a waiting row what a check
 * found; a retry empties them, and {@link windowReasonOf} reads them.
 */
export async function setNextChecks(checks: readonly NextCheck[]): Promise<void> {
  if (checks.length === 0) return;
  const written = JSON.stringify(checks.map(({ id, finding, notBefore }) => ({
    id,
    found: finding.found,
    opens_at: 'opensAt' in finding ? finding.opensAt : null,
    closes_at: 'closesAt' in finding ? finding.closesAt : null,
    not_before: notBefore ?? null,
  })));
  await db.execute(sql`
    UPDATE deployment_results AS r
       SET window_opens_at = CASE c.found WHEN 'out_of_reach' THEN r.window_wait_until + interval '24 hours' ELSE c.opens_at END,
           window_closes_at = CASE c.found WHEN 'none' THEN clock_timestamp() ELSE c.closes_at END,
           window_next_check_at = GREATEST(clock_timestamp(), LEAST(
             r.window_wait_until,
             CASE WHEN c.not_before IS NULL THEN clock_timestamp() + make_interval(secs => 600 + random() * 300)
                  ELSE LEAST(c.not_before, c.closes_at) END,
             CASE WHEN c.found = 'later' THEN c.opens_at END))
      FROM jsonb_to_recordset(${written}::jsonb)
        AS c(id uuid, found text, opens_at timestamptz, closes_at timestamptz, not_before timestamptz)
     WHERE r.id = c.id`);
}

const inFiveMinutes = sql`clock_timestamp() + make_interval(mins => ${CHECK_AFTER_ERROR_MINUTES})`;

/** The next check of these rows, which the caller has locked, moves 5 minutes ahead. `onlyIf`: what must still be true of them. */
async function checkInFiveMinutes(ids: readonly string[], onlyIf?: SQL): Promise<void> {
  if (ids.length === 0) return;
  await db.update(deploymentResults).set({ windowNextCheckAt: inFiveMinutes })
    .where(and(isOneOf(deploymentResults.id, ids), eq(deploymentResults.status, 'pending'), onlyIf));
}

/** After an error: a transaction of its own, so that the next minute reads other rows first. */
export const postpone = (rows: readonly DueRow[]): Promise<void> =>
  withSystemDbAccessContext(async () => checkInFiveMinutes((await lockDueRows(rows)).map(({ id }) => id)), 'policyWindowStart.postpone');

/** The time of the database. */
export async function databaseNow(): Promise<Date> {
  const [row] = await db.execute<{ ms: number }>(sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`);
  return new Date(Math.floor(row!.ms));
}

// ── The package ─────────────────────────────────────────────────────────────

type Deployment = typeof softwareDeployments.$inferSelect;
type PackageOfFanout = Pick<BuildAndDispatchSoftwareInstallsInput, 'versionRecord' | 'installMethod' | 'versionMode' | 'requestedVersion' | 'catalogItem'>;

/** What the deployment installs, or why it is not the package that was chosen any more. The texts are those of the other schedules. */
async function packageOf(deployment: Deployment): Promise<{ toInstall: PackageOfFanout } | { changed: string }> {
  const catalogItemOf = async (catalogId: string) => (await db
    .select({ id: softwareCatalog.id, name: softwareCatalog.name, integrationProvider: softwareCatalog.integrationProvider })
    .from(softwareCatalog)
    .where(eq(softwareCatalog.id, catalogId)))[0];
  const catalogItemGone = { changed: 'Software catalog item no longer exists' };

  if (deployment.installMethodId) {
    const [method] = await db.select().from(softwareInstallMethods).where(eq(softwareInstallMethods.id, deployment.installMethodId));
    if (!method) return { changed: 'Install method no longer exists' };
    const catalogItem = await catalogItemOf(method.catalogId);
    if (!catalogItem) return catalogItemGone;
    const changed = dependencyFingerprintError(deployment.dependencyFingerprint, fingerprintSoftwareInstallMethodDependency(method, catalogItem));
    if (changed) return { changed };
    const options = deployment.options as Record<string, unknown> | null;
    return {
      toInstall: {
        installMethod: method,
        catalogItem,
        versionMode: options?.versionMode === 'exact' ? 'exact' : 'latest',
        requestedVersion: typeof options?.requestedVersion === 'string' ? options.requestedVersion : null,
      },
    };
  }

  const [versionRecord] = await db.select().from(softwareVersions).where(eq(softwareVersions.id, deployment.softwareVersionId!));
  if (!versionRecord) return { changed: 'Software version no longer exists' };
  const catalogItem = await catalogItemOf(versionRecord.catalogId);
  if (!catalogItem) return catalogItemGone;
  const changed = dependencyFingerprintError(deployment.dependencyFingerprint, fingerprintSoftwareVersionDependency(versionRecord, catalogItem));
  return changed ? { changed } : { toInstall: { versionRecord, catalogItem } };
}

// ── The last command of a row ───────────────────────────────────────────────

/** The commands that these locked rows name, by id. */
async function commandsOf(rows: readonly LockedRow[]) {
  const commands = await db
    .select({
      id: deviceCommands.id, status: deviceCommands.status, executedAt: deviceCommands.executedAt,
      deliverBy: deviceCommands.deliverBy, result: deviceCommands.result, payload: deviceCommands.payload,
    })
    .from(deviceCommands)
    .where(isOneOf(deviceCommands.id, rows.flatMap(({ deviceCommandId }) => deviceCommandId ?? [])));
  return new Map(commands.map((command) => [command.id, command]));
}

/** An earlier install of this row succeeded. The same test as that of the sweep, which completes the row and looks every two minutes. */
function succeededBefore(command: { status: string; result: unknown; payload: unknown } | undefined, row: LockedRow): boolean {
  const answer = command?.result as { status?: unknown; exitCode?: unknown } | null | undefined;
  return command?.status === 'completed' && answer?.status === 'completed' && (answer.exitCode ?? 0) === 0
    && attemptOf(command.payload) < row.retryCount;
}

/**
 * Ends every device of the deployment that waits. An install on its way goes on,
 * and a device that has the software from an earlier one is left to the sweep.
 * When somebody holds one of them, `due`, which the caller has locked, is left as
 * it is: the next minute finds it due and ends the rest.
 */
async function endWaitingDevices(deploymentId: string, due: string, errorMessage: string): Promise<Pick<StartReport, 'ended' | 'waiting'>> {
  const waits = and(
    eq(deploymentResults.deploymentId, deploymentId),
    eq(deploymentResults.status, 'pending'),
    isNotNull(deploymentResults.windowNextCheckAt),
  );
  const locked = await lockInstallRowsWhere(db, waits, { skipLocked: true });
  const isComplete = locked.length === await db.$count(deploymentResults, waits);
  const commands = await commandsOf(locked);
  const installed = new Set(locked.filter((row) => succeededBefore(commands.get(row.deviceCommandId ?? ''), row)).map(({ id }) => id));
  const ending = locked.filter(({ id }) => !installed.has(id) && (isComplete || id !== due));
  await db.update(deploymentResults)
    .set({ status: 'failed', errorMessage, windowNextCheckAt: null, completedAt: sql`clock_timestamp() AT TIME ZONE 'UTC'` })
    .where(isOneOf(deploymentResults.id, ending.map(({ id }) => id)));
  await checkInFiveMinutes([...installed]);
  return { ended: ending.length, waiting: installed.size };
}

// ── One start ───────────────────────────────────────────────────────────────

export interface StartReport {
  /** An install was queued. */
  started: number;
  /** Ended: refused, or the package is not the chosen one any more. */
  ended: number;
  /** Still waiting, with a new check. What is left was busy or has changed, and is due again. */
  waiting: number;
}

interface Startable {
  row: LockedRow;
  opensAt: Date;
  closesAt: Date;
}

/** Sorts the locked rows by what the windows say now, and writes the new checks of those that do not start. */
async function chooseStartable(rows: readonly LockedRow[]): Promise<Startable[]> {
  // Read once more, at this moment: the batch of the scheduler is older, and the deadline comes from this answer.
  const now = await databaseNow();
  const windows = await readDeviceWindows(rows.map(({ deviceId }) => deviceId), now);
  const commands = await commandsOf(rows);

  const startable: Startable[] = [];
  const checks: NextCheck[] = [];
  const later: string[] = [];
  for (const row of rows) {
    const window = windows.get(row.deviceId);
    const command = commands.get(row.deviceCommandId ?? '');
    // A device that the read leaves out was not answered for. An earlier install that succeeded
    // is taken by the sweep of the reaper, which completes the row.
    if (window === undefined || succeededBefore(command, row)) {
      later.push(row.id);
      continue;
    }
    const finding = findingOf(window, now);
    if (finding.found !== 'open' || row.windowWaitUntil!.getTime() - now.getTime() < MIN_TIME_LEFT_MS) {
      checks.push({ id: row.id, finding });
      continue;
    }
    // "At once" also when the last command was sent once and given back. In rare cases the device has
    // that install all the same and gets this one too; its detection rule decides then (§2.5).
    const safe = earliestSafeStart(row, command ?? null);
    if (safe !== null && safe > now) checks.push({ id: row.id, finding, notBefore: safe });
    else startable.push({ row, opensAt: finding.opensAt, closesAt: finding.closesAt });
  }
  await setNextChecks(checks);
  await checkInFiveMinutes(later);
  return startable;
}

async function queueInstalls(deployment: Deployment, toInstall: PackageOfFanout, startable: readonly Startable[]): Promise<SoftwareInstallFanoutResult> {
  const claimed = JSON.stringify(startable.map(({ row, opensAt, closesAt }) => ({ id: row.id, opens_at: opensAt, closes_at: closesAt })));
  await db.execute(sql`
    UPDATE deployment_results AS r
       SET window_next_check_at = NULL, window_opens_at = c.opens_at, window_closes_at = c.closes_at
      FROM jsonb_to_recordset(${claimed}::jsonb) AS c(id uuid, opens_at timestamptz, closes_at timestamptz)
     WHERE r.id = c.id`);

  const deviceIds = startable.map(({ row }) => row.deviceId);
  const queued = await buildAndDispatchSoftwareInstalls({
    ...toInstall,
    deploymentId: deployment.id,
    orgId: deployment.orgId,
    options: deployment.options as Record<string, unknown> | null,
    createdBy: deployment.createdBy,
    deviceIds,
    scopeToDeviceIds: deviceIds,
    deviceRetryCounts: Object.fromEntries(startable.map(({ row }) => [row.deviceId, row.retryCount])),
    deliverByForDevice: Object.fromEntries(startable.map(({ row, closesAt }) => [row.deviceId, windowDeadline(closesAt, row.windowWaitUntil!)])),
    onDeviceError: 'return_to_caller',
    deferDelivery: true,
    markDispatched: false,
  });

  // `dispatched_at` of a device that got no command keeps what it says of an earlier attempt.
  const rowOf = new Map(startable.map(({ row }) => [row.deviceId, row.id]));
  const started = queued.dispatchedDeviceIds.map((deviceId) => rowOf.get(deviceId)!);
  if (started.length > 0) {
    await db.update(deploymentResults).set({ dispatchedAt: sql`clock_timestamp()` }).where(isOneOf(deploymentResults.id, started));
    await db.update(softwareDeployments).set({ dispatchedAt: sql`clock_timestamp()` })
      .where(and(eq(softwareDeployments.id, deployment.id), isNull(softwareDeployments.dispatchedAt)));
  }
  await checkInFiveMinutes(
    (queued.deviceFailures ?? []).filter(({ kind }) => kind === 'error').map(({ deviceId }) => rowOf.get(deviceId)!),
    isNull(deploymentResults.windowNextCheckAt),
  );
  return queued;
}

type Admission = StartReport & Pick<SoftwareInstallFanoutResult, 'deliver'>;

async function admit(deploymentId: string, due: readonly DueRow[]): Promise<Admission> {
  // Bounds every wait of this transaction; only the next statement has one.
  await tightenLockTimeout(db, DEPLOYMENT_LOCK_WAIT_MS);
  const [deployment] = await db.select().from(softwareDeployments).where(eq(softwareDeployments.id, deploymentId)).for('no key update');
  if (!deployment || !isPolicyWindowScheduleType(deployment.scheduleType)) throw new Error('Not a deployment that waits for policy windows');

  // Held until the commit: no merge can fence the organization between this decision and the queue.
  // One that is held elsewhere counts as being merged.
  const [organization] = await db.select({ status: organizations.status }).from(organizations)
    .where(eq(organizations.id, deployment.orgId)).for('share', { skipLocked: true });
  // Each command names that person, so its insert takes a key share on them. A sign-out or a new
  // token holds the row, and the insert would wait for it with all the locks of the start.
  const isPersonHeld = deployment.createdBy !== null && (await db.select({ id: users.id }).from(users)
    .where(eq(users.id, deployment.createdBy)).for('key share', { skipLocked: true })).length === 0;
  if (!organization || organization.status === 'merging' || isPersonHeld) {
    const waiting = await lockDueRows(due);
    await checkInFiveMinutes(waiting.map(({ id }) => id));
    return { started: 0, ended: 0, waiting: waiting.length };
  }

  // A key share holds off a move, a deletion and a decommission until the commit, and no heartbeat.
  // A change of the status alone goes on beside it; the claim of the command looks at the status again.
  // Without the lock, the insert of the command would wait for such a path while it waits for the row.
  const present = new Set((await db.select({ id: devices.id }).from(devices)
    .where(and(
      isOneOf(devices.id, due.map(({ deviceId }) => deviceId)),
      eq(devices.orgId, deployment.orgId),
      ne(devices.status, 'decommissioned'),
    ))
    .orderBy(asc(devices.id)).for('key share', { skipLocked: true })).map(({ id }) => id));
  const rows = await lockDueRows(due.filter(({ deviceId }) => present.has(deviceId)));
  if (rows.length === 0) return { started: 0, ended: 0, waiting: 0 };

  const startable = await chooseStartable(rows);
  const waiting = rows.length - startable.length;
  if (startable.length === 0) return { started: 0, ended: 0, waiting };

  const chosen = await packageOf(deployment);
  if ('changed' in chosen) return { started: 0, ...await endWaitingDevices(deploymentId, startable[0]!.row.id, chosen.changed) };

  const queued = await queueInstalls(deployment, chosen.toInstall, startable);
  const failures = queued.deviceFailures ?? [];
  const ended = failures.filter(({ kind }) => kind === 'refusal').length;
  return { started: queued.dispatchedDeviceIds.length, ended, waiting: waiting + failures.length - ended, deliver: queued.deliver };
}

/**
 * Starts those of these devices of one deployment whose window is open now. Owns
 * its transaction, and pushes only after the commit and outside any database
 * context: until then nothing has left the server. Throws when nothing was
 * written; the caller then moves the next check ({@link postpone}).
 */
export async function startDueDevices(deploymentId: string, due: readonly DueRow[]): Promise<StartReport> {
  // Inside another transaction the push would go out before that one commits.
  if (getCurrentDbAccessContext()) throw new Error('startDueDevices requires no ambient database context');
  const { deliver, ...report } = await withSystemDbAccessContext(() => admit(deploymentId, due), 'policyWindowStart');
  // Never rejects: an install that is not pushed waits for the heartbeat.
  await deliver?.();
  return report;
}
