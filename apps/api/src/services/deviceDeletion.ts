import { eq, sql } from 'drizzle-orm';
import type { db } from '../db';
// The wrapper, NOT raw `@sentry/node`: it carries the init guard and scrubEvent.
import { captureMessage } from './sentry';
import { tightenLockTimeout, lockTimeoutWasChanged } from '../db/lockTimeout';
import { devices } from '../db/schema';
import { assertNoUnresolvedIsolation } from './networkIsolation/lifecycle';
// Shared postgres-js/drizzle row-count reader. Imported rather than re-derived:
// this repo already has several copies of the same three-shape check, and
// getting it wrong here reports the opposite of the truth (see the lock check
// below). It lives in `db/` so this request-path service does not import from
// `jobs/`, which would drag BullMQ + ioredis into a plain DELETE's module graph.
import { extractRowCount } from '../db/rowCount';
import { resolveAlertsForRemovedComponents } from './hardwareHealth/retire';
import { detachOriginDeviceTopologyAlerts } from './siteOwnedAlerts';
import { lockLinkedDiscoveredAssets } from './deviceAssetLockOrder';
import { lockRowsOfDevice } from './softwareDeploymentDeviceExit';
import { deleteDeviceFixOutcomes } from './fixMemory/store';
import {
  DEVICE_DETACH_DEVICE_ID_TABLES,
  DEVICE_LINKED_DEVICE_ID_TABLES,
  DEVICE_LINK_DEPENDENT_COLUMNS,
  DEVICE_CASCADE_DELETE_PREDICATES,
  getDeviceCascadeDeleteTables,
  type DeviceCurrentOwnership,
} from './deviceCascadeTables';

/** postgres-js returns the row array itself; node-postgres wraps it in `.rows`. */
function asRows<T>(result: unknown): T[] {
  const value = (result as { rows?: T[] } | null)?.rows ?? result;
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * Device-cascade tables that are append-only evidence with DELETE fully
 * revoked from `breeze_app` (#4371 — see `ensureAppRole.ts`'s per-table
 * writer-path matrix). Permanent device deletion is an audited retention
 * boundary, so — matching the existing `breeze_audit_admin` pattern this
 * set generalizes from `peripheral_policy_delivery_events` — arm both the
 * role and the trigger's retention escape hatch (`breeze.allow_audit_retention`)
 * only for these statements, immediately restoring the caller's role
 * afterward, rather than weakening any table's revoke.
 *
 * `agent_rollback_events` and `pam_actuation_results` joined this set in
 * the #4371 fixup: both migrations revoke DELETE from `breeze_app`
 * entirely (only `breeze_audit_admin` has it), which the blanket per-boot
 * GRANT this issue fixes had been silently masking — this loop's plain
 * `DELETE FROM <table>` for them was never actually valid.
 */
const DEVICE_CASCADE_AUDIT_ADMIN_TABLES = new Set([
  'peripheral_policy_delivery_events',
  'agent_rollback_events',
  'pam_actuation_results',
]);

/**
 * Bound on how long the parent-row lock below may wait.
 *
 * Without it, converting a deadlock into a plain lock wait trades a fast 40P01
 * for a potentially unbounded block on a request-path DELETE — and a hung
 * transaction holds its pooled connection, which has been a recurring
 * production failure here rather than a hypothetical. A deadlock resolves in
 * milliseconds; a wait behind a long-running site move does not. Bounding it
 * turns that case into a fast 55P03 (lock_not_available), which the permanent
 * -delete route maps to a retryable 409 rather than a generic 500.
 *
 * The setting is RESTORED immediately after the lock is taken — see below. It
 * must not stay in force for the child deletes or for the caller's later work.
 */
const DEVICE_LOCK_TIMEOUT_MS = 3000;

/**
 * Minimal transaction surface this needs — satisfied by a Drizzle tx handle.
 * Typed structurally so callers need not drag Drizzle's full generic
 * transaction type through every signature.
 *
 * This MUST be a real transaction (or savepoint), never the raw `db` handle.
 * Under autocommit each statement commits on its own, which would (a) discard
 * the transaction-local lock_timeout before the lock is even attempted, (b)
 * release the parent row lock before the first child delete — defeating the
 * entire point of this function — and (c) allow a half-finished cascade to
 * persist. Both callers pass a transaction; keep it that way.
 */
export interface DeviceDeletionTx extends Pick<typeof db, 'select'> {
  execute(query: unknown): Promise<unknown>;
  delete(table: typeof devices): { where(condition: unknown): Promise<unknown> };
}

/**
 * Delete a device row and every record that references it.
 *
 * Extracted from DELETE /devices/:id/permanent so the Quick Support reaper
 * purges ephemeral devices through the SAME code path. Two hand-rolled cascade
 * implementations would drift the moment a table is added to one list and not
 * the other — the exact failure mode that has produced FK-violation and
 * orphaned-row bugs in this repo before.
 *
 * Order matters and is not alphabetical:
 *   0. bound the wait (transaction-local lock_timeout), then lock the devices
 *      row (SELECT ... FOR UPDATE) so this transaction takes the parent lock
 *      first, matching every other writer — see below
 *   1. transitive children (rows referencing alerts/ai_sessions, which
 *      themselves reference the device) — they have no device_id of their own
 *   2. linked_device_id and device_id detach targets set to NULL (business
 *      records like tickets and support_sessions outlive the device)
 *   3. topology detachment from the locked device scope, retaining graph history
 *   4. the device_id cascade tables
 *   5. the device row itself
 *
 * Caller supplies the transaction: the route pairs this with link-group
 * dissolution, and the reaper runs it standalone.
 *
 * Returns `detachedTopologyAlerts`: site-owned topology alerts (M3-D6) this
 * device originated, which may belong to ANOTHER org after a move-org — the
 * caller's audit row records the count.
 */
export async function deleteDeviceCascade(
  tx: DeviceDeletionTx,
  deviceId: string,
): Promise<{ detachedTopologyAlerts: number }> {
  // Take the PARENT lock first, before any child table is touched.
  //
  // FK constraints force children-before-parent for the DELETEs themselves, so
  // the delete order cannot be inverted to match the rest of the codebase. That
  // leaves this transaction acquiring child locks first while every other
  // writer spanning both levels — re-enrollment, site move, moveOrg, and
  // PUT /agents/:id/network since #3739 — takes the devices row first. A
  // permanent delete racing any of them on the same device is a textbook AB-BA
  // deadlock (Postgres 40P01, the class of failure #3739 fixed as BREEZE-1S).
  //
  // A SELECT ... FOR UPDATE restores devices-first ordering without violating
  // the FK delete order, and gives the cascade a serialization point against
  // concurrent agent writes. It must stay the FIRST statement here: this
  // function is the single choke point both the route and the Quick Support
  // reaper go through, so the lock cannot be forgotten by a new caller.
  //
  // IMPORTANT — the guarantee is conditional, and issuing this statement is NOT
  // the same as holding the lock. FOR UPDATE locks only rows the statement can
  // SEE, so it locks nothing when the device row is already gone (a re-run, or
  // two reapers racing). Historically it could ALSO lock nothing when RLS
  // filtered the row out — before #5023 wave 05, `DELETE /devices/:id/permanent`
  // ran this whole cascade under the CALLER's tenant-scoped request context,
  // and at least one table it touches (abuse_endpoint_fingerprints, see the
  // note below) is deliberately invisible under that policy. That branch no
  // longer applies: every caller of this function — the single-device route,
  // the bulk-purge worker's `purgeOne` (jobs/deviceBulkPurge.ts, always
  // system-scoped), and the Quick Support reaper — now runs it inside a
  // SYSTEM db context, so the devices row here is fully visible whenever it
  // exists. The re-run/racing-reaper case above is the only remaining reason
  // for a zero-row lock; the RLS-visibility hazard survives only as history.
  // If a future caller ever invokes this from a tenant-scoped context again,
  // the OLD child-first-ordering race this lock exists to close comes back.
  //
  // Deleting an absent device is legitimately idempotent, so a zero-row result
  // must NOT abort — two reapers racing would then error instead of one simply
  // finding nothing. Report it instead, so an unserialized cascade is visible
  // rather than silently assumed safe.
  //
  // Bound the wait, then put it back.
  //
  // `set_config(..., true)` is transaction-local, NOT statement-local: Postgres
  // applies lock_timeout to every subsequent lock acquisition until the
  // transaction ends. Both callers already run inside an outer transaction
  // (withDbAccessContext opens one — db/index.ts), and a nested
  // `db.transaction()` is only a SAVEPOINT, whose release does NOT undo a
  // SET LOCAL. So without an explicit restore this 3s bound would silently
  // govern every child DELETE below, the route's link-group dissolution, and —
  // in the reaper, which wraps its whole pass in one context — every device
  // purged after this one. Capture the caller's value and restore it as soon as
  // the row lock is held; the lock itself survives to transaction end, so the
  // timeout does not need to stay in force.
  // Tighten the lock bound and read the caller's prior value in ONE statement,
  // entirely in SQL.
  //
  // `pg_settings.setting` for `lock_timeout` is a plain INTEGER of milliseconds
  // (verified on Postgres 16: `0`, `250`, `7000`, always with unit `ms`),
  // unlike `current_setting`, which renders `250ms` / `3s` / `2min` and has to
  // be unit-parsed on the client. Doing the comparison here removes that parser
  // and, more importantly, removes the failure mode it created: an earlier
  // revision decided whether to bound the lock based on a value it had to
  // decode first, so an unreadable result meant choosing between aborting the
  // delete outright and proceeding on an UNBOUNDED wait that pins a pooled
  // connection. This statement always leaves the timeout bounded, so neither
  // branch can arise. (That "abort" horn used to be worse still, because the
  // route dispatched SELF_UNINSTALL before this transaction — #3817 moved the
  // dispatch after the commit, so nothing irreversible has happened by the
  // time this runs, for either caller.)
  //
  // `ms = 0` is Postgres's "disable the timeout", i.e. infinitely loose, so it
  // is always worth tightening. A caller already stricter than the bound keeps
  // its own value — this must never WIDEN a stricter caller, since SET LOCAL
  // lasts for the rest of the outer transaction.
  const priorMs = await tightenLockTimeout(tx, DEVICE_LOCK_TIMEOUT_MS);
  // Restore only if we both changed it and can name what it was. Skipping the
  // restore leaves the 3s bound in force for the caller's remaining work, which
  // is STRICTER than what they had — the safe direction. Reported with an
  // allowlisted tag because `scrubEvent` strips message/extra from every event,
  // so an unallowlisted warning arrives as a contentless blank.
  // Restore only if the statement above actually CHANGED the setting, which it
  // did exactly when the caller's value was 0 (disabled) or looser than the
  // bound. A stricter caller was left alone, so there is nothing to put back
  // and re-issuing its own value would just be a wasted round trip.
  const changed = lockTimeoutWasChanged(priorMs, DEVICE_LOCK_TIMEOUT_MS);
  const restoreTo = changed ? priorMs : null;
  if (priorMs === null) {
    captureMessage('device cascade could not read the prior lock_timeout', {
      eventCode: 'device_deletion_lock_timeout_unreadable',
      tags: { device_deletion_warning: 'lock-timeout-unreadable' },
    });
  }
  const locked = await tx.execute(
    sql`SELECT id FROM devices WHERE id = ${deviceId} FOR UPDATE`
  );
  // Restored only on the success path, deliberately. If the lock times out the
  // statement aborts the (sub)transaction, and any statement issued after that
  // fails with 25P02 — a `finally` here would mask the 55P03 the caller needs
  // to see. Nothing leaks on that path: rolling back to the savepoint that
  // precedes a SET LOCAL undoes it, which is exactly what Drizzle's nested
  // transaction does on error.
  if (restoreTo !== null) {
    await tx.execute(
      sql`select set_config('lock_timeout', ${`${restoreTo}ms`}, true)`
    );
  }
  // postgres-js resolves to an array-like carrying `.count` — NOT node-postgres'
  // `.rowCount`/`.rows`. Reading the wrong shape yields 0 on every call, which
  // would fire the warning below on every successful delete and bury the one
  // signal that the RLS/absent-row branch actually happened.
  const lockedRows = extractRowCount(locked);
  if (lockedRows === 0) {
    captureMessage('device cascade ran without holding the devices row lock', {
      eventCode: 'device_deletion_parent_lock_missing',
      tags: { device_deletion_warning: 'parent-lock-missing' },
    });
  }

  await assertNoUnresolvedIsolation(tx, { deviceId }, 'delete', { lockDevices: false });

  // The device's software deployment rows by id, before any command: the
  // cascade below deletes the commands first (softwareInstallRowLock.ts).
  await lockRowsOfDevice(tx, deviceId);

  // Keep the device's backup storage objects (#7982), exactly as org erasure
  // keeps an erased org's (#7980). The cascade below deletes the device's
  // backup_snapshots, backup_snapshot_retirements and
  // backup_snapshot_id_reservations rows, and recovery_tokens' ON DELETE
  // CASCADE takes its recovery-media rows. Storage GC (jobs/backupRetention.ts)
  // decides ownership of a shared storage identity from exactly those rows, so
  // without a record the device's `snapshots/<id>/` prefixes become unowned
  // orphans and are reclaimed once past the orphan window.
  //
  // Naming the device's org in `breeze.backup_erasure_org` arms the
  // `breeze_backup_erasure_fence_on_delete` trigger (migration
  // 2026-12-11-100000, services/backupErasureFence.ts): every one of those
  // rows deleted in this transaction, directly or through an FK cascade,
  // writes a `backup_erasure_targets` fence first, and GC never reclaims a
  // fenced prefix or key. This deletes no backup object; removing them stays
  // an explicit, separate decision. The trigger matches on the row's own
  // org_id, which the device-move trigger keeps equal to the device's.
  //
  // Armed only now, after the lock, so the org is read from the locked row,
  // and before any child statement. The caller's prior value is put back at
  // the end. No device row (a racing purge already ran) means '' — inert.
  const priorFenceResult = await tx.execute(
    sql`SELECT current_setting('breeze.backup_erasure_org', true) AS prior`
  );
  // postgres-js: a row array; node-postgres: `{ rows }`.
  const priorFenceRows = (Array.isArray(priorFenceResult)
    ? priorFenceResult
    : (priorFenceResult as { rows?: unknown } | null)?.rows) as Array<{ prior?: string | null }> | undefined;
  const priorFenceOrg = (Array.isArray(priorFenceRows) ? priorFenceRows[0]?.prior : null) ?? '';
  await tx.execute(sql`
    SELECT set_config(
      'breeze.backup_erasure_org',
      COALESCE((SELECT org_id::text FROM devices WHERE id = ${deviceId}), ''),
      true
    )
  `);

  const hardwareRows = await tx.execute(sql`SELECT component_key FROM device_hardware_components WHERE device_id = ${deviceId} ORDER BY component_key`);
  // postgres-js execute returns the row array, not a { rows } wrapper.
  const componentKeys = (hardwareRows as { component_key: string }[]).map(row => row.component_key);
  if (componentKeys.length) await resolveAlertsForRemovedComponents(deviceId, componentKeys);

  // Site-owned topology alerts keep their history when their provenance
  // device is deleted (#7269). Detach PSA mappings first as they can name
  // BOTH the surviving alert and this device; either device_id delete sweep
  // below would otherwise remove the mapping despite preserving the alert.
  await tx.execute(sql`UPDATE psa_ticket_mappings SET device_id = NULL
    WHERE device_id = ${deviceId}
      AND alert_id IN (SELECT id FROM alerts WHERE owner_kind = 'topology_site')`);
  const detachedTopologyAlerts = await detachOriginDeviceTopologyAlerts(tx, deviceId);

  // Only device-owned alerts go with the device. Topology alert children and
  // references stay attached to the site's surviving alert, even across orgs.
  const deviceAlertIds = sql`(SELECT id FROM alerts WHERE device_id = ${deviceId} AND owner_kind = 'device')`;
  const deviceAiSessionIds = sql`(SELECT id FROM ai_sessions WHERE device_id = ${deviceId})`;

  await tx.execute(sql`DELETE FROM ai_tool_executions WHERE session_id IN ${deviceAiSessionIds}`);
  await tx.execute(sql`DELETE FROM ai_messages WHERE session_id IN ${deviceAiSessionIds}`);
  await tx.execute(sql`DELETE FROM ai_action_plans WHERE session_id IN ${deviceAiSessionIds}`);
  await tx.execute(sql`DELETE FROM alert_correlations WHERE parent_alert_id IN ${deviceAlertIds} OR child_alert_id IN ${deviceAlertIds}`);
  await tx.execute(sql`DELETE FROM alert_notifications WHERE alert_id IN ${deviceAlertIds}`);
  // psa_ticket_mappings.device_id -> devices(id) has NO explicit ON DELETE (so
  // NO ACTION). Its alert_id FK is ON DELETE CASCADE since 2027-01-17-210000
  // (#10499 W2-A), but 'alerts' sits in the "Monitoring & logs" block of
  // CORE_DEVICE_CASCADE_DELETE_TABLES, ~30 entries AHEAD of
  // 'psa_ticket_mappings' in "Portal & integrations", and a mapping can name
  // this device without naming one of its alerts. Clear both arms here, with
  // the other transitive alert children. The list entry stays — this just
  // makes it a no-op.
  await tx.execute(sql`DELETE FROM psa_ticket_mappings WHERE alert_id IN ${deviceAlertIds} OR device_id = ${deviceId}`);
  await tx.execute(sql`UPDATE log_correlations SET alert_id = NULL WHERE alert_id IN ${deviceAlertIds}`);
  await tx.execute(sql`UPDATE network_change_events SET alert_id = NULL WHERE alert_id IN ${deviceAlertIds}`);

  // Detach, don't delete — and clear the whole link, not just the pointer.
  //
  // #3952: `discovered_assets.link_source` is constrained to be NULL whenever
  // `linked_device_id` is (`discovered_assets_link_source_requires_link`), so
  // nulling the pointer alone left every AUTO-linked asset in a state Postgres
  // rejects with 23514, aborting the cascade and surfacing as a 500. Both
  // columns go in ONE statement deliberately: a CHECK is evaluated per row at
  // the end of each statement, so splitting this into "null the pointer, then
  // null the source" would still transit the forbidden state and fail
  // identically. See DEVICE_LINK_DEPENDENT_COLUMNS for why the registry is
  // per-table rather than a flat column list.
  //
  // The discovered assets are locked first, in ascending id, so the detach
  // below takes them in the server's one device-then-assets order
  // (services/deviceAssetLockOrder.ts); the device row is already held.
  await lockLinkedDiscoveredAssets(tx, deviceId);
  for (const linkedTable of DEVICE_LINKED_DEVICE_ID_TABLES) {
    const cleared = ['linked_device_id', ...(DEVICE_LINK_DEPENDENT_COLUMNS[linkedTable] ?? [])];
    const assignments = sql.join(
      cleared.map((column) => sql`${sql.identifier(column)} = NULL`),
      sql`, `,
    );
    await tx.execute(sql`UPDATE ${sql.identifier(linkedTable)} SET ${assignments} WHERE linked_device_id = ${deviceId}`);
  }

  // Tenant business records (tickets, support_sessions): preserve history,
  // detach the device.
  //
  // abuse_endpoint_fingerprints is a system-only-RLS corpus table. Since
  // #5023 wave 05, every caller of this function runs in a SYSTEM db context
  // (see the FOR UPDATE comment above), so this UPDATE actually sees and
  // detaches its rows here — it is no longer the structural no-op it was
  // before that wave, when the single-device route ran this cascade under
  // the caller's tenant-scoped request context and the tenant policy filtered
  // every row out before the UPDATE ever saw one. Either way the detach was
  // never load-bearing for this table: the column's `device_id` FK is
  // declared ON DELETE SET NULL, which fires unconditionally at the DB layer
  // once the device row below is deleted, no RLS context involved. Listed
  // here anyway for the single detach-tables contract
  // (getDeviceCascadeDeleteTables et al.), not because this line is the only
  // thing that does the work for that table.
  // AI Operator tasks need more than the generic `device_id = NULL` below
  // (#5205 W03, #5208): a task whose target device is gone must also RECORD
  // that, or a detached task is indistinguishable from a task that never had a
  // target, and a live one must be fenced or the coordinator keeps trying to
  // act on a device that no longer exists. Runs first so the generic loop that
  // follows is a no-op for these rows rather than clobbering the stamp.
  // `stopping` is deliberately not terminal — an in-flight command may still
  // report, and its result belongs on the operation row (spec §6.3).
  await tx.execute(sql`
    UPDATE ai_operator_tasks
       SET device_id = NULL,
           target_detached_at = COALESCE(target_detached_at, now()),
           target_detached_reason = COALESCE(target_detached_reason, 'device_deleted'),
           state = CASE WHEN state IN ('queued', 'running', 'waiting', 'paused') THEN 'stopping' ELSE state END,
           updated_at = now()
     WHERE device_id = ${deviceId}`);

  // Recipe library E2 (#6167), same rule as the task statement above: a
  // target whose device is gone must RECORD that, or a detached target is
  // indistinguishable from a target whose pointer was never resolved. Runs
  // BEFORE the DEVICE_DETACH_DEVICE_ID_TABLES loop so the loop's generic
  // device_id = NULL is a no-op for these rows rather than the first writer.
  await tx.execute(sql`
    UPDATE ai_operator_task_targets
       SET device_id = NULL,
           detached_at = COALESCE(detached_at, now()),
           detached_reason = COALESCE(detached_reason, 'device_deleted'),
           state = 'detached',
           updated_at = now()
     WHERE device_id = ${deviceId}`);

  for (const detachTable of DEVICE_DETACH_DEVICE_ID_TABLES) {
    await tx.execute(sql`UPDATE ${sql.identifier(detachTable)} SET device_id = NULL WHERE device_id = ${deviceId}`);
  }

  // Run the same lifecycle function as the device BEFORE DELETE trigger
  // before the generic cascade removes its binding. Otherwise that trigger
  // sees no binding and cannot audit or invalidate the old graph/build fence.
  // Keep this AFTER linked-asset detachment: source writers hold their asset
  // row before capture takes site state. Taking site state here before that
  // UPDATE would invert their lock order and deadlock concurrent asset edits.
  // Read ownership from the parent row already locked in THIS transaction;
  // no caller-supplied org/site or second connection participates. An absent
  // device selects no row, preserving idempotent deletion.
  await tx.execute(sql`SELECT breeze_detach_topology_inventory_binding(
    'device', d.id, d.org_id, d.site_id) FROM devices d WHERE d.id = ${deviceId}`);

  // AI Suggested Fixes (#7278): fix_outcomes is fix_memory's proof. A bare
  // DELETE would leave the derived aggregates counting attempts that no longer
  // exist, so the store deletes them AND stale-marks every identity a counted
  // one fed, in this transaction; the sweeper rebuilds. fix_outcomes stays in
  // getDeviceCascadeDeleteTables() for the coverage contract; its generic
  // DELETE below then finds nothing.
  //
  // Bounded like the parent-row lock: the store's identity advisory locks can
  // queue behind a whole-partner fix-memory rebuild while this transaction
  // holds the devices row, which would pin the connection and every writer of
  // that row for as long as the rebuild runs. With the bound it fails fast
  // with a 55P03 instead, which the routes and purge jobs already treat as
  // retryable. Restored straight after, on the success path only, for the
  // same reason as the restore above.
  const fixMemoryPriorMs = await tightenLockTimeout(tx, DEVICE_LOCK_TIMEOUT_MS);
  await deleteDeviceFixOutcomes(tx, deviceId);
  if (lockTimeoutWasChanged(fixMemoryPriorMs, DEVICE_LOCK_TIMEOUT_MS)) {
    await tx.execute(sql`select set_config('lock_timeout', ${`${fixMemoryPriorMs}ms`}, true)`);
  }

  // PAM chain + ownership lineage delete by the device's EXACT current epoch
  // (W2, #8204): earlier epochs are another org's evidence and outlive the
  // device. Read once, under the row lock taken above. No device row means
  // there is no current epoch to delete, so those tables match nothing.
  const [ownershipRow] = asRows<{ org_id: string; ownership_epoch: number }>(await tx.execute(
    sql`SELECT org_id::text AS org_id, ownership_epoch FROM devices WHERE id = ${deviceId}`,
  ));
  const ownership: DeviceCurrentOwnership | null = ownershipRow
    ? { deviceId, orgId: ownershipRow.org_id, ownershipEpoch: Number(ownershipRow.ownership_epoch) }
    : null;

  for (const table of getDeviceCascadeDeleteTables()) {
    // Everything without a per-table predicate deletes by device_id.
    const epochPredicate = DEVICE_CASCADE_DELETE_PREDICATES.get(table);
    const predicate = epochPredicate
      ? (ownership ? epochPredicate(ownership) : sql`false`)
      : sql`device_id = ${deviceId}`;
    if (DEVICE_CASCADE_AUDIT_ADMIN_TABLES.has(table)) {
      // Append-only evidence: breeze_app has no DELETE grant (see
      // DEVICE_CASCADE_AUDIT_ADMIN_TABLES above). Arm both layers only for
      // this one statement and immediately restore the caller's role before
      // continuing through ordinary child tables.
      //
      // Deliberately NOT the dedicated AUDIT_ADMIN_DATABASE_URL connection,
      // even when it is configured (#11929). A second connection commits on
      // its own, before the caller's transaction, and the caller still has
      // refusals to run after this cascade (purgeRemovedDevice's link-group
      // site-access check): a refused delete would leave the device in place
      // with its evidence already destroyed. The delete must stay in this
      // transaction, so it needs breeze_app's membership; boot logs an error
      // when that is missing (databaseStartup.ts).
      await tx.execute(sql`SET LOCAL ROLE breeze_audit_admin`);
      await tx.execute(sql`SET LOCAL breeze.allow_audit_retention = '1'`);
      await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE ${predicate}`);
      await tx.execute(sql`RESET ROLE`);
      continue;
    }
    await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE ${predicate}`);
  }

  // #8165 (EDR provider framework W01, spec D14 applied to hard delete — plan
  // index correction 12). edr_detections' (breeze_device_id, org_id) FK is
  // ON DELETE SET NULL (breeze_device_id), so the DELETE below clears the link
  // itself; without this snapshot the finding would become a "never linked"
  // null-device row visible to every site-restricted technician in the org.
  // Snapshot only — the FK does the detach. Runs under the device-row lock
  // taken at the top, while the device row (and its site_id) still exists.
  await tx.execute(sql`UPDATE edr_detections
    SET device_detached_at = COALESCE(device_detached_at, now()),
        last_site_id = (SELECT site_id FROM devices WHERE id = ${deviceId})
    WHERE breeze_device_id = ${deviceId}`);
  // Clear the endpoint link WITH its provenance, as the org-move detach does:
  // the FK's SET NULL (breeze_device_id) alone would leave e.g. 'manual' on an
  // unlinked row, and manual links are never re-matched.
  await tx.execute(sql`UPDATE edr_endpoints
    SET breeze_device_id = NULL, device_match_source = NULL
    WHERE breeze_device_id = ${deviceId}`);

  // Configuration policies assigned directly to this device (#12293).
  // `config_policy_assignments` targets are polymorphic (`level` + `target_id`,
  // no FK and no device_id column), so neither the device_id cascade above nor
  // an FK reclaims them, and the `ab_config_policy_assignment_device_owner_delete`
  // statement trigger on `devices` refuses the row delete below with 23503
  // `config_policy_assignments_target_owner_fk` while one still names the
  // device. Same shape as the `device_group` clears in deviceGroupDelete.ts
  // and tenantCascade.ts: clear only the deleted target's own level, so a
  // group, site, organization or partner assignment is never matched here.
  // No new assignment for this device can commit before the row delete: an
  // assignment insert's integrity trigger takes FOR KEY SHARE on its target
  // device, which waits on the FOR UPDATE held since the top of this function.
  await tx.execute(sql`DELETE FROM config_policy_assignments
    WHERE level = 'device' AND target_id = ${deviceId}`);

  await tx.delete(devices).where(eq(devices.id, deviceId));

  // Disarm the backup fence (armed after the parent lock above) so later work
  // in the caller's transaction is not fenced on this device's behalf. Success
  // path only, like the lock_timeout restore: on error the rollback to the
  // enclosing savepoint undoes the SET LOCAL anyway.
  await tx.execute(sql`SELECT set_config('breeze.backup_erasure_org', ${priorFenceOrg}, true)`);
  return { detachedTopologyAlerts };
}
