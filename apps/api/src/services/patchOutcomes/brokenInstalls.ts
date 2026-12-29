import { and, desc, eq, gte, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { BrokenInstallRestoreResult } from '@breeze/shared';
import { db } from '../../db';
import { deviceBrokenInstalls, deviceCommands } from '../../db/schema';
import type { PatchFinalizerExecutor } from '../patchJobFinalizer';
import { brokenInstallDisplayNameSql } from './brokenInstallName';
import type { StoredOutcome } from './ingest';
import type { ProviderKey } from './providerKey';

/**
 * A device's broken-install records (#14129, plan W2a Task 5, spec §7.4): at most one `open` record
 * per device and package (partial unique index), opened only by a bound `install` row whose outcome
 * is `missing`. Runs inside the transaction that stored the outcomes; the result handlers pass its
 * return value to `afterOutcomesStored`, which raises and resolves the alert after commit.
 *
 *  - install `missing`, restore not `restored`: open a record (`restore_result` `failed` or
 *    `not_attempted`), first re-check in an hour. One already open for the package is kept as is.
 *  - install `missing`, restore `restored`: a record inserted already closed as `restored`. The
 *    device is fine; the version still counts as damaging.
 *  - verify `unchanged` (present), or repair / restore `updated`: an open record closes `recovered`.
 *  - Any other row opens nothing. A verify row stamps `last_verified_at` on an open record.
 */

export type BrokenInstallChange = {
  recordId: string;
  orgId: string;
  deviceId: string;
  key: ProviderKey;
  change: 'opened' | 'opened_restored' | 'recovered';
  fromVersion: string | null;
  failedVersion: string | null;
};

/** The first re-check of a freshly opened record (spec §6.6). */
export const FIRST_VERIFY_DELAY_MS = 60 * 60 * 1000;
/**
 * A new open record's alert is raised after commit. It also opens with `alert_deferred_until` this far
 * ahead, so the sweep raises it if that after-commit step never ran (a crash between commit and the
 * raise). The raise clears it.
 */
export const ALERT_BACKSTOP_MS = 15 * 60 * 1000;

const samePackage = (deviceId: string, key: ProviderKey) => and(
  eq(deviceBrokenInstalls.deviceId, deviceId),
  eq(deviceBrokenInstalls.source, key.provider),
  sql`lower(${deviceBrokenInstalls.packageId}) = lower(${key.packageId})`,
  eq(deviceBrokenInstalls.status, 'open'),
);

const isPresentAgain = (o: StoredOutcome) =>
  o.bound && ((o.kind === 'verify' && o.outcome === 'unchanged') ||
    ((o.kind === 'repair' || o.kind === 'restore') && o.outcome === 'updated'));

export async function applyOutcomesToBrokenInstalls(
  outcomes: readonly StoredOutcome[],
  ctx: { orgId: string; deviceId: string },
  executor: PatchFinalizerExecutor,
): Promise<BrokenInstallChange[]> {
  const changes: BrokenInstallChange[] = [];
  const now = new Date();

  // Opens first, closes second: a verify that settles a missing install AND reads the app present
  // in the same result ends with the record closed, which is what the machine shows now.
  for (const o of outcomes) {
    if (o.kind !== 'install' || !o.bound || o.outcome !== 'missing') continue;
    const restored = o.restore === 'restored';
    const restoreResult: BrokenInstallRestoreResult = o.restore ?? 'not_attempted';
    const failedVersion = o.actedVersion ?? o.expectedVersion;
    const [row] = await executor
      .insert(deviceBrokenInstalls)
      .values({
        orgId: ctx.orgId,
        deviceId: ctx.deviceId,
        source: o.key.provider,
        packageId: o.key.packageId,
        status: restored ? 'restored' : 'open',
        fromVersion: o.fromVersion,
        failedVersion,
        // Read now and kept: its sources do not last as long as the record (#14618).
        displayName: brokenInstallDisplayNameSql({
          orgId: ctx.orgId, deviceId: ctx.deviceId, patchId: o.patchId, packageId: o.key.packageId,
        }),
        openedOutcomeId: o.id,
        restoreResult,
        nextVerifyAt: restored ? null : new Date(now.getTime() + FIRST_VERIFY_DELAY_MS),
        alertDeferredUntil: restored ? null : new Date(now.getTime() + ALERT_BACKSTOP_MS),
        closedAt: restored ? now : null,
      })
      // Only the open-record index can conflict: one already open for the package is kept.
      .onConflictDoNothing()
      .returning({ id: deviceBrokenInstalls.id });
    if (!row) continue;
    changes.push({
      recordId: row.id, orgId: ctx.orgId, deviceId: ctx.deviceId, key: o.key,
      change: restored ? 'opened_restored' : 'opened', fromVersion: o.fromVersion, failedVersion,
    });
  }

  for (const o of outcomes) {
    if (!o.bound || o.kind === 'install') continue;
    if (isPresentAgain(o)) {
      const closed = await executor
        .update(deviceBrokenInstalls)
        .set({ status: 'recovered', closedAt: now, nextVerifyAt: null, ...(o.kind === 'verify' ? { lastVerifiedAt: now } : {}) })
        .where(samePackage(ctx.deviceId, o.key))
        .returning({
          id: deviceBrokenInstalls.id,
          fromVersion: deviceBrokenInstalls.fromVersion,
          failedVersion: deviceBrokenInstalls.failedVersion,
        });
      for (const row of closed) {
        changes.push({
          recordId: row.id, orgId: ctx.orgId, deviceId: ctx.deviceId, key: o.key, change: 'recovered',
          fromVersion: row.fromVersion, failedVersion: row.failedVersion,
        });
      }
    } else if (o.kind === 'verify') {
      await executor
        .update(deviceBrokenInstalls)
        .set({ lastVerifiedAt: now })
        .where(samePackage(ctx.deviceId, o.key));
    }
  }
  return changes;
}

export type BrokenInstallRecord = typeof deviceBrokenInstalls.$inferSelect;

/** How long a closed record stays in the device's list. */
export const BROKEN_INSTALL_RECENT_CLOSED_DAYS = 7;
const LIST_LIMIT = 200;

/**
 * The device's open records, and those closed in the last 7 days, newest first. Runs in the caller's
 * DB context (RLS applies); the caller has already authorized `deviceId`.
 */
export async function listBrokenInstallsForDevice(deviceId: string, now: Date = new Date()): Promise<BrokenInstallRecord[]> {
  const closedSince = new Date(now.getTime() - BROKEN_INSTALL_RECENT_CLOSED_DAYS * 24 * 60 * 60 * 1000);
  return db
    .select()
    .from(deviceBrokenInstalls)
    .where(and(
      eq(deviceBrokenInstalls.deviceId, deviceId),
      or(eq(deviceBrokenInstalls.status, 'open'), gte(deviceBrokenInstalls.closedAt, closedSince)),
    ))
    .orderBy(desc(deviceBrokenInstalls.openedAt))
    .limit(LIST_LIMIT);
}

/**
 * One record, only when it belongs to `deviceId`. The routes call this after authorizing the device:
 * a record id alone never selects a record (a caller limited to some sites must not reach another
 * site's record by id).
 */
export async function loadBrokenInstallForDevice(recordId: string, deviceId: string): Promise<BrokenInstallRecord | null> {
  const [row] = await db
    .select()
    .from(deviceBrokenInstalls)
    .where(and(eq(deviceBrokenInstalls.id, recordId), eq(deviceBrokenInstalls.deviceId, deviceId)))
    .limit(1);
  return row ?? null;
}

/**
 * The command on `deviceId` that a second repair or re-check of the app would run beside, or null.
 * Whoever asks a second time (the answer to the first was lost, the page was loaded again, or another
 * person did it) must not queue it twice. A repair waits for an earlier repair; a re-check waits for
 * an earlier check too, and for a repair, which reads the app again at its end. The queue is
 * read by device alone: the caller has already authorized `deviceId`.
 */
export async function findUnfinishedAppCommand(
  deviceId: string,
  key: ProviderKey,
  action: 'repair' | 'recheck',
): Promise<string | null> {
  const names = (app: SQL) => sql`(${app}->>'provider' = ${key.provider} AND lower(${app}->>'packageId') = lower(${key.packageId}))`;
  const repair = and(eq(deviceCommands.type, 'repair_package'), names(sql`${deviceCommands.payload}`));
  const packages = sql`${deviceCommands.payload}->'packages'`;
  const check = and(
    eq(deviceCommands.type, 'verify_packages'),
    sql`EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${packages}) = 'array' THEN ${packages} ELSE '[]'::jsonb END) app WHERE ${names(sql`app`)})`,
  );
  const [row] = await db
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, deviceId),
      inArray(deviceCommands.status, ['pending', 'sent']),
      action === 'repair' ? repair : or(repair, check),
    ))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Closes an open record of `deviceId` as `dismissed` by `userId` (the person decided the app is not
 * needed). False when there is no open record with that id on that device. Runs in the caller's DB
 * context.
 */
export async function dismissBrokenInstall(recordId: string, deviceId: string, userId: string): Promise<boolean> {
  const rows = await db
    .update(deviceBrokenInstalls)
    .set({ status: 'dismissed', closedAt: new Date(), closedBy: userId, nextVerifyAt: null })
    .where(and(
      eq(deviceBrokenInstalls.id, recordId),
      eq(deviceBrokenInstalls.deviceId, deviceId),
      eq(deviceBrokenInstalls.status, 'open'),
    ))
    .returning({ id: deviceBrokenInstalls.id });
  return rows.length > 0;
}
