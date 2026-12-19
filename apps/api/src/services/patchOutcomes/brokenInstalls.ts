import { and, eq, sql } from 'drizzle-orm';
import type { BrokenInstallRestoreResult } from '@breeze/shared';
import { db } from '../../db';
import { deviceBrokenInstalls } from '../../db/schema';
import type { PatchFinalizerExecutor } from '../patchJobFinalizer';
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
        openedOutcomeId: o.id,
        restoreResult,
        nextVerifyAt: restored ? null : new Date(now.getTime() + FIRST_VERIFY_DELAY_MS),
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

/**
 * A tech says the app was meant to go. Closes the record only while it is open; true when it did.
 * `deviceId`, when given, must be the record's device (the route passes the authorized device).
 * Runs in the caller's context; the caller resolves the alert (`resolveAppMissingAlert`).
 */
export async function dismissBrokenInstall(recordId: string, userId: string, opts: { deviceId?: string } = {}): Promise<boolean> {
  const rows = await db
    .update(deviceBrokenInstalls)
    .set({ status: 'dismissed', closedAt: new Date(), closedBy: userId, nextVerifyAt: null })
    .where(and(
      eq(deviceBrokenInstalls.id, recordId),
      eq(deviceBrokenInstalls.status, 'open'),
      ...(opts.deviceId ? [eq(deviceBrokenInstalls.deviceId, opts.deviceId)] : []),
    ))
    .returning({ id: deviceBrokenInstalls.id });
  return rows.length > 0;
}
